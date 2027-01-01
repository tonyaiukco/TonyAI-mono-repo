import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ActivityRecordStatus, Prisma, type ActivityRecord } from '@tonyai/db';
import {
  EDITABLE_RECORD_STATUSES, NORMALISED_VOLUME_INPUT, isCalculated, usesTrCalculationRules,
  type ActivityCalculationSnapshot, type CalculationResultV3, type NaturalGasRule,
} from '@tonyai/shared-types';
import { triggerRaise } from '../common/trigger-raise';
import { AuditService } from '../audit/audit.service';
import { CalculationsService } from '../calculations/calculations.service';
import { compareSnapshots } from '../calculations/snapshot-staleness';
import { compositionStillCurrent } from '../calculations/network-gas-lock';
import { lockEntryYears } from '../inventory-boundary/entry-eligibility';
import { PrismaService } from '../prisma/prisma.service';
import {
  boundLockWaits, declareFuelBatchStep, LIFECYCLE_TX, lockActivityRecordRow, lockGivenUp, lockPeriodsShared, periodOf, samePeriod, unanswered,
} from './lifecycle-lock';
import { ActivityRecordCalculation, sameEngineInputs } from './activity-record-calculation';
import { boundedReads } from './bounded-reads';

/** The record was not read, or its write undone: nothing stands, and the run is to be repeated. */
const BUSY = 'busy';
/** How long one lock is waited for. A write asks for four, all within `LIFECYCLE_TX`. */
const LOCK_WAIT_MS = 3_000;
/** One record's reads, or the scan: as long as a slow line may need, for no lock is waited for that long. */
const READS = { lockWaitMs: LOCK_WAIT_MS, timeout: 120_000 } as const;

/** The open records could not be read at all: no record was looked at, and nothing was written. */
export class DraftRepriceUnread extends Error {
  constructor() {
    super('The open records could not be read: a lock was kept, or the database did not answer. Nothing was written; run the command again.');
  }
}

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
  /** The natural gas rule this process priced by: its own ENABLED_CAPABILITIES, not the deployed API's. */
  gasRule: NaturalGasRule;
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

/**
 * Priced by v3.1 while this process holds the former rule: a shell without the
 * environment's capability, which would write the old formula back.
 */
const NEWER_GAS_RULE = 'newer_gas_rule';
function pricedByV31(value: ActivityRecord['calculation']): boolean {
  const inputs = (value as unknown as Partial<CalculationResultV3> | null)?.parameters;
  return Array.isArray(inputs) && inputs.some((p) => p.name === NORMALISED_VOLUME_INPUT);
}

/** An open record and the tenant whose reporting years decide for it. */
type Row = Prisma.ActivityRecordGetPayload<{ include: typeof WITH_ORGANISATION }>;
const WITH_ORGANISATION = { subsidiary: { select: { organisationId: true } } } as const satisfies Prisma.ActivityRecordInclude;

/** Operator-only service. It has no HTTP route and boots without the API's storage sweeper. */
@Injectable()
export class DraftRepriceService {
  private readonly recordCalculation: ActivityRecordCalculation;

  constructor(
    private readonly prisma: PrismaService,
    private readonly calculations: CalculationsService,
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
    const rows = await boundedReads(this.prisma, this.calculations, READS, (db) => db.activityRecord.findMany({
      where: { status: { in: [...OPEN, ...REVIEW] }, subsidiary: { organisation: { archivedAt: null } } },
      orderBy: { id: 'asc' },
      include: WITH_ORGANISATION,
    })).catch((error: unknown) => {
      if (unanswered(error) || lockGivenUp(error)) throw new DraftRepriceUnread();
      throw error;
    });
    const report: DraftRepriceReport = {
      mode: apply ? 'apply' : 'dry_run',
      gasRule: this.calculations.gasRule,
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
    if (this.newerGasRule(row)) return { list: 'uncomparable', record: { ...base, reason: NEWER_GAS_RULE } };
    const priced = await this.read((_db, pricing) => pricing.recompute([row.subsidiaryId], row));
    if (priced === null) return { list: 'uncomparable', record: { ...base, reason: BUSY } };
    if (!priced.ok) return { list: 'uncomparable', record: { ...base, reason: priced.refusal } };
    const comparison = compareSnapshots(row.calculation, priced.calculation);
    if (comparison.legacy) return { list: 'uncomparable', record: { ...base, reason: 'legacy_snapshot' } };
    return comparison.stale ? { list: 'stale', record: base } : null;
  }

  private async reprice(row: Row, apply: boolean): Promise<RepriceRecord> {
    const read = await this.read(async (db, pricing) => {
      if (await this.yearClosed(row, db)) return result(row, 'skipped', undefined, 'closed_year');
      if (await this.periodLocked(row, db)) return result(row, 'skipped', undefined, 'locked_period');
      if (this.newerGasRule(row)) return result(row, 'refused', undefined, NEWER_GAS_RULE);
      // A record can use only the calculation geography of its own subsidiary or location.
      return { priced: await pricing.recompute([row.subsidiaryId], row) };
    });
    if (read === null) return result(row, 'skipped', undefined, BUSY);
    if (!('priced' in read)) return read;
    const { priced } = read;
    if (!priced.ok) return result(row, 'refused', undefined, priced.refusal);
    if (!compareSnapshots(row.calculation, priced.calculation).stale) return result(row, 'up_to_date');
    if (!apply) return result(row, 'would_reprice', priced.calculation);
    // The write's audit row, named before it: only this attempt can leave it.
    const attempt = randomUUID();
    try {
      return await this.write(row, priced.calculation, attempt);
    } catch (error) {
      // One tenant's record never ends the run for the others, nor loses its report.
      if (triggerRaise(error, ['TA036'])) return result(row, 'skipped', undefined, 'organisation_archived');
      if (triggerRaise(error, ['TA033'])) return result(row, 'skipped', undefined, 'closed_year');
      if (unanswered(error)) return this.afterNoAnswer(row, priced.calculation, attempt);
      if (lockGivenUp(error)) return result(row, 'skipped', undefined, BUSY);
      throw error;
    }
  }

  /** One record's reads, or null when the database gives no answer now: nothing was written for it, and the run goes on. */
  private async read<T>(work: Parameters<typeof boundedReads<T>>[3]): Promise<T | null> {
    try {
      return await boundedReads(this.prisma, this.calculations, READS, work);
    } catch (error) {
      if (unanswered(error) || lockGivenUp(error)) return null;
      throw error;
    }
  }

  /**
   * A write that ran out of time (P2028) or lost its connection (P1017) may stand
   * all the same: the driver says so also when the COMMIT succeeded. What tells
   * is the attempt's own audit row, written in that transaction and never
   * changed or removed; the record says only what it holds now, whoever wrote
   * it since. A commit still under way holds the record's row, so the row's lock
   * is taken first; the reads after it see what that commit left.
   */
  private async afterNoAnswer(seen: Row, calculation: ActivityCalculationSnapshot, attempt: string): Promise<RepriceRecord> {
    try {
      const written = await this.prisma.$transaction(async (tx) => {
        await boundLockWaits(tx, LOCK_WAIT_MS);
        await lockActivityRecordRow(tx, seen.id);
        return tx.auditLog.findFirst({
          where: { id: attempt, action: 'reprice', entity: 'activity_record', entityId: seen.id, organisationId: seen.subsidiary.organisationId },
          select: { id: true },
        });
      }, LIFECYCLE_TX);
      return written ? result(seen, 'repriced', calculation) : result(seen, 'skipped', undefined, BUSY);
    } catch (error) {
      // The look failed, not the write: the command does not know, says so, and goes on.
      if (unanswered(error) || lockGivenUp(error)) return result(seen, 'skipped', undefined, 'write_unconfirmed');
      throw error;
    }
  }

  private newerGasRule(row: ActivityRecord): boolean {
    return this.calculations.gasRule === 'v2.1' && pricedByV31(row.calculation);
  }

  private async periodLocked(row: ActivityRecord, client: Pick<Prisma.TransactionClient, 'periodLock'>): Promise<boolean> {
    return Boolean(await client.periodLock.findFirst({ where: periodOf(row) }));
  }

  /** The closure the database refuses a write for (TA033). */
  private async yearClosed(row: Row, client: Pick<Prisma.TransactionClient, 'reportingYearClosure'>): Promise<boolean> {
    return Boolean(await client.reportingYearClosure.findFirst({
      where: { organisationId: row.subsidiary.organisationId, reportingYear: row.reportingYear, scope: 'organisation', reopenedAt: null },
      select: { id: true },
    }));
  }

  private async write(seen: Row, calculation: ActivityCalculationSnapshot, attempt: string): Promise<RepriceRecord> {
    return this.prisma.$transaction(async (tx) => {
      await boundLockWaits(tx, LOCK_WAIT_MS);
      // The year first, so a closing waits or is seen before anything else is held.
      // Other writers take it later; all of them take it shared.
      await lockEntryYears(tx, seen.subsidiary.organisationId, [seen.reportingYear]);
      if (await this.yearClosed(seen, tx)) return result(seen, 'skipped', undefined, 'closed_year');
      await lockPeriodsShared(tx, [periodOf(seen)]);
      if (!(await lockActivityRecordRow(tx, seen.id))) return result(seen, 'skipped', undefined, 'no_longer_open');
      const current = await tx.activityRecord.findUnique({
        where: { id: seen.id },
        include: WITH_ORGANISATION,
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
      }, tx, attempt);
      return outcome;
    }, LIFECYCLE_TX);
  }
}
