import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma, type ActivityRecordStatus } from '@tonyai/db';
import {
  gasConfirmationShape,
  isCalculated,
  SM3_NCV_KCAL,
  usesTrCalculationRules,
  type ActivityCalculationSnapshot,
  type CalculationResultV3,
  type NaturalGasRecordParameters,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockReleaseStanding } from '../calculations/approval-standing';
import { CalculationsService } from '../calculations/calculations.service';
import { storedUnit } from '../calculations/storable-unit';
import { compareSnapshots, NUMBER_TOLERANCE } from '../calculations/snapshot-staleness';
import { csvField } from '../common/csv-cell';
import { lockEntryYears } from '../inventory-boundary/entry-eligibility';
import { PrismaService } from '../prisma/prisma.service';
import { canonicalJson } from '../report-datasets/dataset-fingerprint';
import { boundedReads } from './bounded-reads';
import { boundLockWaits, lockActivityRecordRows, lockGivenUp, lockPeriodsShared, periodOf } from './lifecycle-lock';

/** The one reporting year the correction covers; the database's exception holds the same bound. */
export const GAS_RECALCULATION_YEAR = 2026;
/** The stable reason of the history entry; the web catalogues word it. */
export const GAS_RECALCULATION_REASON = 'natural_gas_v31';

/**
 * Where a Türkiye natural gas record stands towards the v3.1 formula. A record
 * falls into the first group that applies, in this order. Only `will_change`
 * is ever written.
 */
export const GAS_RECALCULATION_GROUPS = [
  /** No figure, or a snapshot of an older shape. */
  'legacy_or_uncalculated',
  /** Two meanings (`note` names the shape): the owner's list, and the authors'. */
  'two_meanings_decided',
  'two_meanings_open',
  /** A billed value of exactly 8,250, probably the net value in the gross field. */
  'billed_8250_decided',
  'billed_8250_open',
  'other_year',
  'locked',
  'closed_year',
  'archived_organisation',
  /** Something beside the formula differs: the factor, its release, or a stored figure the former rule does not give. */
  'factor_differs',
  'unchanged',
  /** An open record v3.1 would refuse as stale: the re-pricing or its author settles it. */
  'open_changes',
  'will_change',
] as const;
export type GasRecalculationGroup = (typeof GAS_RECALCULATION_GROUPS)[number];

export interface GasRecalculationEntry {
  id: string;
  organisationId: string;
  subsidiaryId: string;
  reportingYear: number;
  reportingPeriod: string;
  periodValue: string;
  status: ActivityRecordStatus;
  activityUnit: string;
  oldTCo2e: number | null;
  /** Null when no figure can be given: two meanings, or a refusal. */
  newTCo2e: number | null;
  /** The shape with two meanings, the refusal, or which parts beside the formula differ. */
  note: string | null;
  /** SHA-256 of the stored and of the corrected calculation, for `will_change` alone. */
  oldHash: string | null;
  newHash: string | null;
}

/** A dataset captured but not issued: it keeps the old figure of the records it names. */
export interface AffectedDataset {
  id: string;
  organisationId: string;
  recordIds: string[];
}

export interface GasRecalculationList {
  counts: Record<GasRecalculationGroup, number>;
  /** `will_change` by input: a volume in m³, and gross energy in kWh or MWh. */
  willChangeByInput: { volume: number; grossEnergy: number };
  /** Voided records are out of every total and are only counted. */
  voided: number;
  groups: Record<GasRecalculationGroup, GasRecalculationEntry[]>;
  /** The records every run so far corrected, by their history, whatever became of them since. */
  corrected: number;
  /** The unissued datasets that hold another figure of a record that will change or was ever corrected. */
  datasets: AffectedDataset[];
}

export interface GasRecalculationManifest {
  kind: 'tonyai-gas-recalculation';
  version: 1;
  records: { id: string; oldHash: string; newHash: string }[];
}

interface FigureChange {
  id: string;
  oldTCo2e: number | null;
  newTCo2e: number | null;
}

export interface GasRecalculationRun {
  mode: 'dry_run' | 'apply';
  expected: number;
  /** Written by this run, or what a run would write. */
  changed: FigureChange[];
  /** Corrected by an earlier run of this file, by the record's history: a repeat. */
  alreadyDone: string[];
  /** The unissued datasets that hold another figure of a listed record, those captured since the list included. */
  datasets: AffectedDataset[];
}

/** The run is not the list it was given. Nothing was written; each problem names a record id or a condition. */
export class GasRecalculationRefused extends Error {
  constructor(readonly problems: readonly string[]) {
    super('Refused: nothing was written.');
    this.name = 'GasRecalculationRefused';
  }
}

/** The database gave the transaction up, so nothing of it stands. A P2028 or a lost connection may follow a commit: it passes. */
function refuseKeptLock(error: unknown): never {
  if (lockGivenUp(error)) throw new GasRecalculationRefused([LOCK_KEPT]);
  throw error;
}

const OPEN: ReadonlySet<ActivityRecordStatus> = new Set(['draft', 'rejected', 'submitted', 'under_review']);
/** Every listed record is recomputed inside the transaction, after its locks. */
const RUN_TX = { timeout: 120_000, maxWait: 15_000 } as const;
/** How long one lock is waited for, on the write's connection and on the reads': as long as a dataset capture may take. */
const LOCK_WAIT_MS = 30_000;
/** A list or a comparison that holds nothing: as long as its records and the line need. */
const READ_TIMEOUT_MS = 1_800_000;
const LOCK_KEPT = 'another writer kept a lock that this command needs: run the same command again';

/** The snapshot fields the formula writes. Every other one names the factor, its release or the input, and stays. */
const FORMULA_FIELDS = [
  'normalizedValue', 'normalizedUnit', 'conversionApplied', 'conversionFactor', 'conversionBasis',
  'kgCo2e', 'tCo2e', 'parameters', 'parameterRows',
] as const satisfies readonly (keyof CalculationResultV3)[];

const WITH_PLACE = {
  subsidiary: { select: { legalName: true, geographyCode: true, organisationId: true, organisation: { select: { legalName: true, archivedAt: true } } } },
  location: { select: { name: true, geographyCode: true } },
} as const satisfies Prisma.ActivityRecordInclude;
type Row = Prisma.ActivityRecordGetPayload<{ include: typeof WITH_PLACE }>;

type Pricing = Parameters<Parameters<typeof boundedReads>[3]>[1];

interface Classified {
  row: Row;
  entry: GasRecalculationEntry;
  group: GasRecalculationGroup;
  /** The stored calculation, read as text: exact to the last digit. */
  stored: unknown;
  /** The corrected calculation, for `will_change` alone. */
  corrected: ActivityCalculationSnapshot | null;
}

export function calculationHash(calculation: unknown): string {
  return createHash('sha256').update(canonicalJson(calculation)).digest('hex');
}

/** `target` with the formula's fields taken from `source`: absent there means absent here. */
function withFormulaOf(target: ActivityCalculationSnapshot, source: ActivityCalculationSnapshot): ActivityCalculationSnapshot {
  const from = source as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = { ...target };
  for (const field of FORMULA_FIELDS) {
    if (from[field] === undefined) delete result[field];
    else result[field] = from[field];
  }
  return result as unknown as ActivityCalculationSnapshot;
}

/**
 * Plain JSON whose numbers carry 16 significant digits, as Prisma writes them.
 * The column is written raw here and must equal its image in the history.
 */
function asStored(calculation: ActivityCalculationSnapshot): ActivityCalculationSnapshot {
  return JSON.parse(
    JSON.stringify(calculation, (_key, value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) ? Number(value.toPrecision(16)) : value,
    ),
  ) as ActivityCalculationSnapshot;
}

const tonnes = (snapshot: ActivityCalculationSnapshot | null) => (isCalculated(snapshot) ? snapshot.tCo2e : null);

const sameFigure = (a: number | null, b: number | null) =>
  a !== null && b !== null && Math.abs(a - b) <= NUMBER_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));

const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The file a list wrote, or null when it is anything else. */
export function parseManifest(text: string): GasRecalculationManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const file = value as Partial<GasRecalculationManifest> | null;
  if (file?.kind !== 'tonyai-gas-recalculation' || file.version !== 1 || !Array.isArray(file.records)) return null;
  const sound = file.records.every(
    (r) => typeof r === 'object' && r !== null && UUID.test(r.id) && HASH.test(r.oldHash) && HASH.test(r.newHash) && r.oldHash !== r.newHash,
  );
  return sound && new Set(file.records.map((r) => r.id)).size === file.records.length ? (file as GasRecalculationManifest) : null;
}

export function manifestOf(list: GasRecalculationList): GasRecalculationManifest {
  return {
    kind: 'tonyai-gas-recalculation',
    version: 1,
    records: list.groups.will_change
      .map((e) => ({ id: e.id, oldHash: e.oldHash!, newHash: e.newHash! }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
}

/**
 * The one-time correction of approved 2026 Türkiye natural gas records under
 * specification v3.1. Operator-only: it has no HTTP route. The list only reads.
 * A run writes exactly the list it is given, or nothing.
 */
@Injectable()
export class GasRecalculationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calculations: CalculationsService,
    private readonly audit: AuditService,
  ) {}

  private reads<T>(work: Parameters<typeof boundedReads<T>>[3], timeout = READ_TIMEOUT_MS): Promise<T> {
    return boundedReads(this.prisma, this.calculations, { lockWaitMs: LOCK_WAIT_MS, timeout }, work);
  }

  /** Every Türkiye natural gas record in its group. It works with the capability off. */
  async list(): Promise<GasRecalculationList> {
    return (await this.listWithRows()).list;
  }

  /** The list, and the same rows as CSV with company and site names: private, for the product manager. */
  async listWithNames(): Promise<{ list: GasRecalculationList; csv: string }> {
    const { list, classified } = await this.listWithRows();
    const header = ['group', 'record', 'organisation', 'company', 'location', 'year', 'period', 'status', 'quantity', 'unit', 'old_tco2e', 'new_tco2e', 'note'];
    const lines = classified.map(({ row, entry, group }) => [
      group, entry.id, row.subsidiary.organisation.legalName, row.subsidiary.legalName, row.location?.name ?? null, entry.reportingYear,
      entry.periodValue, entry.status, row.activityValue, entry.activityUnit, entry.oldTCo2e, entry.newTCo2e, entry.note,
    ]);
    return { list, csv: [header, ...lines].map((line) => line.map((cell) => csvField(cell ?? '')).join(',')).join('\r\n') + '\r\n' };
  }

  private async listWithRows(): Promise<{ list: GasRecalculationList; classified: Classified[] }> {
    return this.reads((db, pricing) => this.listThrough(db, pricing)).catch(refuseKeptLock);
  }

  private async listThrough(db: PrismaService, pricing: Pricing): Promise<{ list: GasRecalculationList; classified: Classified[] }> {
    const { classified, voided } = await this.classify(db, pricing);
    const corrected = await this.correctedSoFar(db);
    const groups = Object.fromEntries(GAS_RECALCULATION_GROUPS.map((g) => [g, []])) as unknown as GasRecalculationList['groups'];
    for (const { group, entry } of classified) groups[group].push(entry);
    const changing = groups.will_change;
    const grossEnergy = changing.filter((e) => e.activityUnit === 'kWh' || e.activityUnit === 'MWh').length;
    const list: GasRecalculationList = {
      counts: Object.fromEntries(GAS_RECALCULATION_GROUPS.map((g) => [g, groups[g].length])) as GasRecalculationList['counts'],
      willChangeByInput: { volume: changing.length - grossEnergy, grossEnergy },
      voided: voided.length,
      groups,
      corrected: corrected.size,
      datasets: await this.affectedDatasets(db, new Map([...corrected, ...changing.map((e) => [e.id, e.newTCo2e] as const)])),
    };
    return { list, classified };
  }

  /** Without `apply` the file is compared with the records and nothing is written. */
  async run(
    manifest: GasRecalculationManifest,
    expectedCount: number,
    options: { apply: false } | { apply: true; operator: string },
  ): Promise<GasRecalculationRun> {
    const expected = manifest.records.length;
    if (expected !== expectedCount) {
      throw new GasRecalculationRefused([`the file holds ${expected} records, not the expected ${expectedCount}`]);
    }
    if (!options.apply) {
      return this.reads(async (db, pricing) => this.report(db, 'dry_run', await this.compareNow(db, pricing, manifest))).catch(refuseKeptLock);
    }
    // With the former rule in force the next recompute would call every corrected figure stale.
    if (this.calculations.gasRule !== 'v3.1') throw new GasRecalculationRefused(['the capability natural_gas_v31 is off']);

    const written = await this.prisma.$transaction(async (tx) => {
      const endsAt = Date.now() + RUN_TX.timeout;
      await boundLockWaits(tx, LOCK_WAIT_MS);
      // The database's guard decides; this only says it in words, before any lock.
      const [login] = await tx.$queryRaw<{ owner: boolean }[]>`
        SELECT session_user = pg_get_userbyid(relowner) AND current_user = session_user AS owner
        FROM pg_class WHERE oid = 'public.activity_records'::regclass`;
      if (!login?.owner) throw new GasRecalculationRefused(["the write needs the database owner's login"]);

      // First, while nothing else is held. A dataset capture takes the conflicting
      // lock before its snapshot, so none that read an old figure is still open
      // when this commits, and the report below finds them all.
      await tx.$executeRaw`LOCK TABLE "public"."report_datasets" IN SHARE MODE`;
      const ids = manifest.records.map((r) => r.id);
      const listed = await tx.activityRecord.findMany({ where: { id: { in: ids } }, include: WITH_PLACE });
      // Years, periods, rows, then the releases' standing, always last. A lifecycle write
      // takes the year after its row; both take it shared, so neither waits for the other.
      const organisations = [...new Set(listed.map((r) => r.subsidiary.organisationId))].sort();
      for (const id of organisations) await lockEntryYears(tx, id, [GAS_RECALCULATION_YEAR]);
      await lockPeriodsShared(tx, listed.map(periodOf));
      await lockActivityRecordRows(tx, ids);
      await lockReleaseStanding(tx);
      // Read and priced again now that no other writer can move them, nor a release
      // change its standing, on a second connection: the engine reads one snapshot of
      // its library, which this READ COMMITTED transaction is not. Those reads take
      // table locks, so they are bounded too, and get what is left of this
      // transaction's time: the command would outlive it otherwise.
      const compared = await this.reads((db, pricing) => this.compareNow(db, pricing, manifest), Math.max(1, endsAt - Date.now()));

      // Read by the exception in `activity_records_snapshot_immutable`: this transaction alone.
      await tx.$executeRaw`SELECT set_config('tonyai.gas_recalculation', pg_current_xact_id()::text, true)`;
      for (const { row, stored, corrected, entry } of compared.due) {
        const rows = await tx.$executeRaw`
          UPDATE "activity_records" SET "calculation" = ${JSON.stringify(corrected)}::jsonb
          WHERE "id" = ${row.id}::uuid AND "status" = 'approved'`;
        if (rows !== 1) throw new GasRecalculationRefused([`${row.id}: could not be written`]);
        // Whole calculations, as the column keeps no history of its own. The
        // place is what the deletion guards find a retained figure by.
        const place = { subsidiaryId: row.subsidiaryId, reportedBySubsidiaryId: row.reportedBySubsidiaryId, locationId: row.locationId };
        await this.audit.recordSystem(
          {
            organisationId: row.subsidiary.organisationId,
            action: 'recalculate',
            entity: 'activity_record',
            entityId: row.id,
            diff: {
              reason: GAS_RECALCULATION_REASON,
              operator: options.operator,
              // What a repeat of this file proves the correction by.
              hashes: { before: entry.oldHash, after: entry.newHash },
              before: { ...place, calculation: stored },
              after: { ...place, calculation: corrected },
            },
          },
          tx,
        );
      }
      return compared;
    }, RUN_TX).catch(refuseKeptLock);
    // Committed: a failure from here on is never a refusal. The dry run of the file shows what stands.
    return this.reads((db) => this.report(db, 'apply', written));
  }

  /** The file against the records and the corrections already made, as they stand now. */
  private async compareNow(db: PrismaService, pricing: Pricing, manifest: GasRecalculationManifest): Promise<Compared> {
    const [{ classified, voided }, entries] = await Promise.all([
      this.classify(db, pricing),
      db.auditLog.findMany({
        where: { action: 'recalculate', entity: 'activity_record', userId: null, entityId: { in: manifest.records.map((r) => r.id) } },
        select: { entityId: true, diff: true },
      }),
    ]);
    const corrections = new Set(
      entries.flatMap(({ entityId, diff }) => {
        const { reason, hashes } = (diff ?? {}) as { reason?: unknown; hashes?: { before?: unknown; after?: unknown } };
        return entityId !== null && reason === GAS_RECALCULATION_REASON ? [correctionKey(entityId, String(hashes?.before), String(hashes?.after))] : [];
      }),
    );
    // Voided after its correction, a record keeps the corrected figure, and a
    // dataset the former one: it still counts as done.
    const listed = new Set(manifest.records.map((r) => r.id));
    const stored = await this.storedCalculations(db, voided.map((r) => r.id).filter((id) => listed.has(id)));
    return compare(manifest, classified, corrections, stored);
  }

  /**
   * Every record a run corrected and the figure it left, read from the
   * append-only history. One run's file cannot answer this: its answer may have
   * been lost, a later file does not name the earlier one's records, and a
   * record may have been locked or voided since.
   */
  private async correctedSoFar(db: PrismaService): Promise<Map<string, number | null>> {
    const entries = await db.auditLog.findMany({
      where: { action: 'recalculate', entity: 'activity_record', userId: null, diff: { path: ['reason'], equals: GAS_RECALCULATION_REASON } },
      select: { entityId: true, diff: true },
      orderBy: { createdAt: 'asc' },
    });
    return new Map(
      entries.flatMap(({ entityId, diff }) => {
        const { after } = diff as { after?: { calculation?: ActivityCalculationSnapshot } };
        return entityId === null ? [] : [[entityId, tonnes(after?.calculation ?? null)] as const];
      }),
    );
  }

  private async report(db: PrismaService, mode: GasRecalculationRun['mode'], { due, alreadyDone }: Compared): Promise<GasRecalculationRun> {
    const now = new Map([
      ...due.map((c) => [c.row.id, c.entry.newTCo2e] as const),
      ...alreadyDone.map((c) => [c.id, c.tCo2e] as const),
    ]);
    return {
      mode,
      expected: due.length + alreadyDone.length,
      changed: due.map(figures),
      alreadyDone: alreadyDone.map((c) => c.id),
      datasets: await this.affectedDatasets(db, now),
    };
  }

  /** As text: Prisma's own JSON reader may move a number's last digit. */
  private async storedCalculations(db: PrismaService, ids: string[]): Promise<Map<string, string | null>> {
    const rows = await db.$queryRaw<{ id: string; calculation: string | null }[]>`
      SELECT id::text AS id, calculation::text AS calculation FROM activity_records WHERE id = ANY(${ids}::uuid[])`;
    return new Map(rows.map((r) => [r.id, r.calculation]));
  }

  private async classify(db: PrismaService, pricing: Pricing): Promise<{ classified: Classified[]; voided: Row[] }> {
    const found = await db.activityRecord.findMany({
      where: {
        category: 'Natural Gas',
        OR: [
          { location: { geographyCode: 'TR' } },
          { subsidiary: { geographyCode: 'TR' } },
          { calculation: { path: ['geographyCode'], equals: 'TR' } },
        ],
      },
      include: WITH_PLACE,
      orderBy: { id: 'asc' },
    });
    // The site decides where there is one. A record priced under the rules stays
    // listed even if its place has moved since.
    const all = found.filter(
      (r) =>
        usesTrCalculationRules((r.location ?? r.subsidiary).geographyCode) ||
        usesTrCalculationRules((r.calculation as { geographyCode?: string } | null)?.geographyCode ?? ''),
    );
    const rows = all.filter((r) => r.status !== 'voided');
    const ids = rows.map((r) => r.id);
    const organisationIds = [...new Set(rows.map((r) => r.subsidiary.organisationId))];
    const [textById, closures, locks] = await Promise.all([
      this.storedCalculations(db, ids),
      db.reportingYearClosure.findMany({
        where: { organisationId: { in: organisationIds }, reopenedAt: null },
        select: { organisationId: true, reportingYear: true, scope: true, subsidiaryId: true },
      }),
      db.periodLock.findMany({
        where: { subsidiaryId: { in: [...new Set(rows.map((r) => r.subsidiaryId))] } },
        select: { subsidiaryId: true, reportingYear: true, reportingPeriod: true, periodValue: true },
      }),
    ]);
    const periodKey = (p: Parameters<typeof periodOf>[0]) => Object.values(periodOf(p)).join('|');
    const locked = new Set(locks.map(periodKey));

    const classified: Classified[] = [];
    for (const row of rows) {
      const text = textById.get(row.id) ?? null;
      const stored = text === null ? null : (JSON.parse(text) as unknown);
      classified.push(
        await this.classifyOne(pricing, row, stored, {
          locked: row.status === 'locked' || locked.has(periodKey(row)),
          closed: closures.some(
            (c) =>
              c.organisationId === row.subsidiary.organisationId &&
              c.reportingYear === row.reportingYear &&
              (c.scope === 'organisation' || c.subsidiaryId === row.subsidiaryId),
          ),
        }),
      );
    }
    return { classified, voided: all.filter((r) => r.status === 'voided') };
  }

  private async classifyOne(pricing: Pricing, row: Row, stored: unknown, held: { locked: boolean; closed: boolean }): Promise<Classified> {
    const before = stored as ActivityCalculationSnapshot | null;
    const open = OPEN.has(row.status);
    const unit = storedUnit(row.activityUnit);
    const inputs = row.parameters as NaturalGasRecordParameters | null;
    const shape = gasConfirmationShape(unit, inputs);
    const fresh = shape === null ? await pricing.recompute([row.subsidiaryId], row, 'v3.1') : null;
    const priced = fresh?.ok ? fresh.calculation : null;

    // Only the formula's fields are replaced: everything that names the factor is the approved one.
    const corrected = before !== null && isCalculated(before) && priced !== null ? asStored(withFormulaOf(before, priced)) : null;
    const others = before !== null && priced !== null ? compareSnapshots(before, withFormulaOf(priced, before)) : null;

    // A run explains its change by the formula alone, so an approved figure must be the former rule's to begin with.
    const former =
      !open && before !== null && priced !== null && !sameFigure(tonnes(before), tonnes(priced))
        ? await pricing.recompute([row.subsidiaryId], row, 'v2.1')
        : null;
    const unexplained = former === null ? null : former.ok ? compareSnapshots(before, former.calculation) : { stale: true, classes: [former.refusal] };

    const [group, note] = ((): [GasRecalculationGroup, string | null] => {
      if (!isCalculated(before) || (before as CalculationResultV3).snapshotSchema !== 3) return ['legacy_or_uncalculated', null];
      if (shape !== null) return [open ? 'two_meanings_open' : 'two_meanings_decided', shape];
      if (inputs?.billedGcvKcalPerSm3 === SM3_NCV_KCAL) return [open ? 'billed_8250_open' : 'billed_8250_decided', null];
      if (row.reportingYear !== GAS_RECALCULATION_YEAR) return ['other_year', null];
      if (held.locked) return ['locked', null];
      if (held.closed) return ['closed_year', null];
      if (row.subsidiary.organisation.archivedAt !== null) return ['archived_organisation', null];
      if (fresh !== null && !fresh.ok) return ['factor_differs', fresh.refusal];
      if (others === null || others.stale) return ['factor_differs', others?.classes.join(', ') ?? null];
      // The submission and the approval compare the whole snapshot, not the figure alone.
      if (open) return [compareSnapshots(before, priced!).stale ? 'open_changes' : 'unchanged', null];
      if (sameFigure(tonnes(before), tonnes(priced))) return ['unchanged', null];
      if (unexplained?.stale) return ['factor_differs', `not the former rule's: ${unexplained.classes.join(', ')}`];
      return ['will_change', null];
    })();
    const changes = group === 'will_change' && corrected !== null;
    return {
      row,
      group,
      stored,
      corrected: changes ? corrected : null,
      entry: {
        id: row.id,
        organisationId: row.subsidiary.organisationId,
        subsidiaryId: row.subsidiaryId,
        reportingYear: row.reportingYear,
        reportingPeriod: row.reportingPeriod,
        periodValue: row.periodValue,
        status: row.status,
        activityUnit: unit,
        oldTCo2e: tonnes(before),
        newTCo2e: tonnes(changes ? corrected : priced),
        note,
        oldHash: changes ? calculationHash(stored) : null,
        newHash: changes ? calculationHash(corrected) : null,
      },
    };
  }

  /** The year's unissued datasets that hold another figure than `corrected` gives a record; their content stays in the database. */
  private async affectedDatasets(db: PrismaService, corrected: ReadonlyMap<string, number | null>): Promise<AffectedDataset[]> {
    if (corrected.size === 0) return [];
    const held = await db.$queryRaw<{ id: string; organisationId: string; recordId: string; tCo2e: number | null }[]>`
      SELECT d.id::text AS id, d.organisation_id::text AS "organisationId", r.value->>'id' AS "recordId",
        (r.value #>> '{calculation,tCo2e}')::float8 AS "tCo2e"
      FROM report_datasets d CROSS JOIN LATERAL jsonb_array_elements(d.content::jsonb->'records') r
      WHERE d.reporting_year = ${GAS_RECALCULATION_YEAR} AND r.value->>'id' = ANY(${[...corrected.keys()]}::text[])
        AND NOT EXISTS (SELECT FROM report_issuances i WHERE i.dataset_id = d.id)
      ORDER BY 1, 3`;
    const datasets = new Map<string, AffectedDataset>();
    for (const { id, organisationId, recordId, tCo2e } of held) {
      if (sameFigure(tCo2e, corrected.get(recordId) ?? null)) continue;
      const dataset = datasets.get(id) ?? { id, organisationId, recordIds: [] };
      dataset.recordIds.push(recordId);
      datasets.set(id, dataset);
    }
    return [...datasets.values()];
  }
}

const figures = ({ entry }: Classified): FigureChange => ({ id: entry.id, oldTCo2e: entry.oldTCo2e, newTCo2e: entry.newTCo2e });

interface Compared {
  due: Classified[];
  alreadyDone: { id: string; tCo2e: number | null }[];
}

const correctionKey = (id: string, oldHash: string, newHash: string) => [id, oldHash, newHash].join('|');

/**
 * The file against what stands now: one difference refuses the whole run. A
 * record is already done only by its history entry, which names both hashes of
 * the file; holding the new calculation proves nothing by itself.
 */
function compare(manifest: GasRecalculationManifest, now: readonly Classified[], corrections: ReadonlySet<string>, voided: ReadonlyMap<string, string | null>): Compared {
  const byId = new Map(now.map((c) => [c.row.id, c]));
  const listed = new Set(manifest.records.map((r) => r.id));
  const problems: string[] = [];
  const due: Classified[] = [];
  const alreadyDone: Compared['alreadyDone'] = [];
  const done = (item: GasRecalculationManifest['records'][number], stored: unknown): boolean => {
    if (!corrections.has(correctionKey(item.id, item.oldHash, item.newHash)) || calculationHash(stored) !== item.newHash) return false;
    alreadyDone.push({ id: item.id, tCo2e: tonnes(stored as ActivityCalculationSnapshot) });
    return true;
  };
  for (const item of manifest.records) {
    const found = byId.get(item.id);
    if (!found) {
      const text = voided.get(item.id) ?? null;
      if (text === null || !done(item, JSON.parse(text))) problems.push(`${item.id}: not a natural gas record of Türkiye, or voided`);
    } else if (found.group !== 'will_change') {
      if (!done(item, found.stored)) problems.push(`${item.id}: may not be recalculated (${found.group})`);
    }
    else if (found.entry.oldHash !== item.oldHash) problems.push(`${item.id}: its calculation changed after the list`);
    else if (found.entry.newHash !== item.newHash) problems.push(`${item.id}: its corrected calculation is not the listed one`);
    else due.push(found);
  }
  for (const { row, group } of now) {
    if (group === 'will_change' && !listed.has(row.id)) problems.push(`${row.id}: would change and is not in the file`);
  }
  if (problems.length > 0) throw new GasRecalculationRefused(problems);
  return { due, alreadyDone };
}
