import { Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { ActivityRecordStatus, Prisma, type ActivityRecord } from '@tonyai/db';
import { EDITABLE_RECORD_STATUSES, isCalculated, usesTrCalculationRules, type ActivityCalculationSnapshot } from '@tonyai/shared-types';
import { triggerRaise } from '../common/trigger-raise';
import { AuditService } from '../audit/audit.service';
import { CalculationsService } from '../calculations/calculations.service';
import { compareSnapshots } from '../calculations/snapshot-staleness';
import { compositionStillCurrent } from '../calculations/network-gas-lock';
import { PrismaService } from '../prisma/prisma.service';
import { declareFuelBatchStep, LIFECYCLE_TX, lockActivityRecordRow, lockPeriodsShared, periodOf, samePeriod } from './lifecycle-lock';
import { ActivityRecordCalculation, sameEngineInputs } from './activity-record-calculation';

type Outcome = 'would_reprice' | 'repriced' | 'up_to_date' | 'skipped' | 'refused';

interface RepriceRecord {
  id: string;
  status: ActivityRecordStatus;
  beforeTCo2e: number | null;
  afterTCo2e: number | null;
  outcome: Outcome;
  reason?: string;
}

interface ReviewRecord {
  id: string;
  status: ActivityRecordStatus;
  tCo2e: number | null;
  /** Why it cannot be compared: the engine's refusal, or a snapshot from before provenance. */
  reason?: string;
}

export interface DraftRepriceReport {
  mode: 'dry_run' | 'apply';
  counts: Record<Outcome | 'stale_review' | 'uncomparable_review', number>;
  records: RepriceRecord[];
  /**
   * Records in review the command never writes: those whose figure is stale
   * (refused `calculation_stale` at approval, returned to their authors), and
   * apart those it cannot compare or recalculate.
   */
  reviewQueue: { stale: ReviewRecord[]; uncomparable: ReviewRecord[] };
}

const OPEN: readonly ActivityRecordStatus[] = EDITABLE_RECORD_STATUSES;
const REVIEW: ActivityRecordStatus[] = ['submitted', 'under_review'];

function tonnes(value: unknown): number | null {
  const snapshot = value as ActivityCalculationSnapshot | null;
  return isCalculated(snapshot) ? snapshot.tCo2e : null;
}

function result(row: ActivityRecord, outcome: Outcome, calculation?: ActivityCalculationSnapshot, reason?: string): RepriceRecord {
  const beforeTCo2e = tonnes(row.calculation);
  return {
    id: row.id,
    status: row.status,
    beforeTCo2e,
    afterTCo2e: calculation === undefined ? beforeTCo2e : tonnes(calculation),
    outcome,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** A record priced under the Türkiye rules, by the geography its snapshot was priced in. */
function pricedInTurkiye(value: ActivityRecord['calculation']): boolean {
  const snapshot = value as unknown as ActivityCalculationSnapshot | null;
  return isCalculated(snapshot) && usesTrCalculationRules(snapshot.geographyCode);
}

/** Operator-only service. It has no HTTP route and boots without the API's storage sweeper. */
@Injectable()
export class DraftRepriceService {
  private readonly recordCalculation: ActivityRecordCalculation;

  constructor(
    private readonly prisma: PrismaService,
    calculations: CalculationsService,
    private readonly audit: AuditService,
  ) {
    this.recordCalculation = new ActivityRecordCalculation(prisma, calculations);
  }

  /**
   * Every Türkiye record in an open or review status whose snapshot is
   * calculated (calc-engine-v2-1-conformance, design decision 7): the errata
   * of specification v2.1 withdraw the edition behind every TR Scope 1
   * factor, and the refrigerant sum returned, so the recalculation decides
   * what is stale — never a marker read from the snapshot.
   */
  async run(apply: boolean): Promise<DraftRepriceReport> {
    const rows = await this.prisma.activityRecord.findMany({
      where: { status: { in: [...OPEN, ...REVIEW] }, subsidiary: { organisation: { archivedAt: null } } },
      orderBy: { id: 'asc' },
    });
    const report: DraftRepriceReport = {
      mode: apply ? 'apply' : 'dry_run',
      counts: { would_reprice: 0, repriced: 0, up_to_date: 0, skipped: 0, refused: 0, stale_review: 0, uncomparable_review: 0 },
      records: [],
      reviewQueue: { stale: [], uncomparable: [] },
    };
    for (const row of rows) {
      if (!pricedInTurkiye(row.calculation)) continue;
      if (REVIEW.includes(row.status)) {
        const review = await this.reviewed(row);
        if (review) {
          report.reviewQueue[review.list].push(review.record);
          report.counts[review.list === 'stale' ? 'stale_review' : 'uncomparable_review']++;
        }
        continue;
      }
      // Approved, locked and voided records are never written, nor read here.
      if (!OPEN.includes(row.status)) continue;
      const outcome = await this.reprice(row, apply);
      report.records.push(outcome);
      report.counts[outcome.outcome]++;
    }
    return report;
  }

  /** A record in review is read, never written: stale, apart when it cannot be compared, or nothing. */
  private async reviewed(row: ActivityRecord): Promise<{ list: 'stale' | 'uncomparable'; record: ReviewRecord } | null> {
    const base = { id: row.id, status: row.status, tCo2e: tonnes(row.calculation) };
    const priced = await this.recordCalculation.recompute([row.subsidiaryId], row);
    if (!priced.ok) return { list: 'uncomparable', record: { ...base, reason: priced.refusal } };
    const comparison = compareSnapshots(row.calculation, priced.calculation);
    if (comparison.legacy) return { list: 'uncomparable', record: { ...base, reason: 'legacy_snapshot' } };
    return comparison.stale ? { list: 'stale', record: base } : null;
  }

  private async reprice(row: ActivityRecord, apply: boolean): Promise<RepriceRecord> {
    if (await this.periodLocked(row, this.prisma)) return result(row, 'skipped', undefined, 'locked_period');
    // A record can use only the calculation geography of its own subsidiary or location.
    const priced = await this.recordCalculation.recompute([row.subsidiaryId], row);
    if (!priced.ok) return result(row, 'refused', undefined, priced.refusal);
    if (!compareSnapshots(row.calculation, priced.calculation).stale) return result(row, 'up_to_date');
    if (!apply) return result(row, 'would_reprice', priced.calculation);
    try {
      return await this.write(row, priced.calculation);
    } catch (error) {
      if (triggerRaise(error, ['TA036'])) return result(row, 'skipped', undefined, 'organisation_archived');
      throw error;
    }
  }

  private async periodLocked(row: ActivityRecord, client: Pick<Prisma.TransactionClient, 'periodLock'>): Promise<boolean> {
    return Boolean(await client.periodLock.findFirst({ where: periodOf(row) }));
  }

  private async write(seen: ActivityRecord, calculation: ActivityCalculationSnapshot): Promise<RepriceRecord> {
    return this.prisma.$transaction(async (tx) => {
      await lockPeriodsShared(tx, [periodOf(seen)]);
      if (!(await lockActivityRecordRow(tx, seen.id))) return result(seen, 'skipped', undefined, 'no_longer_open');
      const current = await tx.activityRecord.findUnique({
        where: { id: seen.id },
        include: { subsidiary: { select: { organisationId: true } } },
      });
      if (!current || !OPEN.includes(current.status)) {
        return result(current ?? seen, 'skipped', undefined, 'no_longer_open');
      }
      if (!samePeriod(seen, current) || !sameEngineInputs(seen, current)) {
        return result(current, 'skipped', undefined, 'inputs_changed');
      }
      if (await this.periodLocked(current, tx)) return result(current, 'skipped', undefined, 'locked_period');
      if (!compareSnapshots(current.calculation, calculation).stale) return result(current, 'up_to_date');
      if (!isDeepStrictEqual(current.calculation, seen.calculation)) {
        return result(current, 'skipped', undefined, 'snapshot_changed');
      }
      // The figure was recalculated before this transaction: a composition
      // written since would be written over by the earlier values (review of
      // 75f16994). Read again under its shared key, as a submit does.
      if (!(await compositionStillCurrent(tx, current.subsidiaryId, current.reportingYear, calculation))) {
        return result(current, 'skipped', undefined, 'composition_changed');
      }

      const outcome = result(current, 'repriced', calculation);
      if (current.fuelBatchId) {
        // A fuel batch's record is written only by a step of its batch (TA029),
        // and its batch stores no figure of its own: re-priced as the batch's
        // own rebuild re-prices it (`updateBatchQuantityLocked`), the figure
        // alone; the batch judges its anomaly per invoice at submit (D12).
        await declareFuelBatchStep(tx, current.fuelBatchId);
        await tx.activityRecord.update({
          where: { id: current.id, status: current.status },
          data: { calculation: calculation as unknown as Prisma.InputJsonValue },
        });
      } else {
        const anomaly = await this.recordCalculation.detectAnomalyFor(
          calculation,
          { ...current, excludeId: current.id },
          current,
          tx,
        );
        await tx.activityRecord.update({
          where: { id: current.id, status: current.status },
          data: {
            calculation: calculation as unknown as Prisma.InputJsonValue,
            anomalyFlag: anomaly.anomalous,
            anomalyBaselinePriorCount: anomaly.priorCount,
            anomalyBaselineTCo2e: anomaly.baseline,
          },
        });
      }
      await this.audit.recordSystem({
        organisationId: current.subsidiary.organisationId,
        action: 'reprice',
        entity: 'activity_record',
        entityId: current.id,
        diff: { before: { tCo2e: outcome.beforeTCo2e }, after: { tCo2e: outcome.afterTCo2e } },
      }, tx);
      return outcome;
    }, LIFECYCLE_TX);
  }
}
