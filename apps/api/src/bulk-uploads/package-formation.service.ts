import { lockEntryYears } from '../inventory-boundary/entry-eligibility';
import { createHash, randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import {
  MOBILE_COMBUSTION_BULK_UNIT,
  isCalculated, type BulkFuelPricing, type ActivityCalculationSnapshot, type FuelPackageSummaryLineDTO,
  PERIOD_VALUES,
  bulkDefinitionFor,
  can,
  MANUAL_FUELS,
  mayAuthorRecords,
  mobileCombustionBulkTarget,
  type BulkPackageRefusalDTO,
  type BulkPackagesResultDTO,
  type BulkReasonTotalDTO,
  type BulkReleaseResultDTO,
  type BulkStagedGroupDTO,
  type BulkUploadPackageDTO,
  type FuelBatchStatus,
  type FuelUsage,
  type ManualFuel,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { AccessChangedError } from '../auth/access-errors';
import { lockHierarchy } from '../auth/company-branch';
import { AuditService } from '../audit/audit.service';
import { ResourceNotFoundError, errorCodeOf } from '../common/api-error';
import { readRuntimeConfig } from '../common/runtime-config';
import { WorkDeadline } from '../common/work-deadline';
import { ActivityRecordsService } from '../activity-records/activity-records.service';
import { CreateActivityRecordDto } from '../activity-records/dto/create-activity-record.dto';
import { declareFuelBatchStep, lockPeriodsShared, type PeriodKey } from '../activity-records/lifecycle-lock';
import { CategoryEnteredByCentralReporterError, CategoryNotGrantedError } from '../activity-records/record-scope';
import { lockSingleEntryYears } from '../central-reporting/record-entities';
import { sumPackageLines } from '../fuel-batches/package-summary';
import { NoEmissionFactorError, FactorLibraryConflictError } from '../calculations/errors';
import type { PlannedRow } from './plan';
import { assertStagedCovered } from './coverage';
import { currentReader, lockedReader } from './current-reader';
import { sumDecimals } from '../common/decimal';
import { settleUpload } from '../fuel-batches/settle-upload';
import { PrismaService } from '../prisma/prisma.service';
import { authorisedCompanies, loadRegister } from './entities';
import { BulkUploadNotFoundError } from './errors';
import { inFuelBatchScope } from '../fuel-batches/fuel-batch-scope';
import { assertUploadMembership } from './upload-membership';
import { stagedEntityGroups } from './package-seam';

/**
 * Package formation (phase3 design D9; task 9.6): an upload's staged rows
 * become one package per entity — a company, or one of its locations — and
 * inside it one activity record per fuel, usage and period (a month, or the
 * year a yearly file was given: a yearly record enters the year's total and is
 * never split into months).
 *
 * In bounded, resumable steps (the provider formation's pattern): one entity
 * is one transaction — its staged rows locked `FOR UPDATE`, the package
 * inserted and declared for TA029, every period it writes locked shared and
 * every single-entry year locked in one order, each record written through
 * the record service's own create core (so every gate a manual record meets
 * is met here, and TA025 stores the entry party under the uploader's
 * membership), the rows marked `packaged` with the package, one audit row.
 * A refusal rolls the entity back and leaves its rows staged for the next
 * step. A package is formed once per upload and entity (the partial unique
 * indexes, and the rows' own state under their row locks), so a step
 * repeated after a dropped connection forms nothing twice.
 *
 * The uploader's authority is judged again here (design D10): the caller is
 * re-read, and an entity whose company is no longer within it forms no
 * package — its rows are skipped as `outside_access`, decided once more in the
 * skip's own transaction under the locks an access change and a move take. An
 * uploader whose membership itself is gone is refused 403, its rows untouched.
 */

const GROUP_TX = { timeout: 60_000, maxWait: 10_000 } as const;
/** A release may first wait for a send of the same upload on another replica (`SEND_TX`, 120 s). */
const RELEASE_TX = { timeout: 180_000, maxWait: 10_000 } as const;
/** The refusal that ends a step: a company of the upload is the authority root's alone. */
const OUTSIDE_SELECTED = 'bulk_upload_outside_selected_company';
/** The answer of a formation step: reads alone, all of one moment. */
const RESULT_TX = { isolationLevel: 'RepeatableRead', timeout: 30_000, maxWait: 10_000 } as const;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

interface LockedRow {
  id: string;
  priceHash?: string;
  fuel: string | null;
  usage: string | null;
  period_kind: string;
  year: number;
  month: number | null;
  quantity: string;
}

/** One record of a package: a fuel, a usage and a period. */
interface RecordSum {
  fuel: ManualFuel;
  usage: FuelUsage;
  annual: boolean;
  year: number;
  month: number | null;
  quantities: string[];
  priceHash?: string;
}

const keyOf = (r: { fuel: string; usage: string; annual: boolean; year: number; month: number | null }) =>
  `${r.year}|${r.annual ? 'annual' : String(r.month).padStart(2, '0')}|${r.fuel}|${r.usage}`;

function recordInput(subsidiaryId: string, locationId: string | null, sum: RecordSum): CreateActivityRecordDto {
  const target = mobileCombustionBulkTarget(sum.fuel, sum.usage)!;
  return Object.assign(new CreateActivityRecordDto(), periodKeyOf(subsidiaryId, sum), {
    locationId, category: target.category, activityType: target.activityType,
    activityValue: Number(sumDecimals(sum.quantities)), activityUnit: MOBILE_COMBUSTION_BULK_UNIT,
  });
}

function priceHash(snapshot: ActivityCalculationSnapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

/** An entity's rows the step could not judge as formable; `code` the refusal's. */
class GroupRefused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * Whether a record core's refusal says the uploader no longer holds the
 * entity's company for the category (a grant withdrawn, a company role
 * removed, a category unticked or given to a central reporter since the step's
 * re-read): the rows are then outside the uploader's access, as at the send.
 */
export function isAuthorityLost(error: unknown): boolean {
  if (error instanceof CategoryNotGrantedError || error instanceof CategoryEnteredByCentralReporterError) return true;
  return error instanceof ResourceNotFoundError && errorCodeOf(error) === 'subsidiary_not_found';
}

/** Whether a refusal is of the caller, who may form nothing more, and not of one entity: it names no reason of its own. */
const isCallerRefused = (error: unknown) => error instanceof ForbiddenException && errorCodeOf(error) === undefined;

/** The record core's refusal, as the code a package refusal names. */
export function refusalCode(error: unknown): string {
  if (error instanceof GroupRefused) return error.code;
  return errorCodeOf(error) ?? 'unexpected';
}

@Injectable()
export class BulkPackageFormationService {
  private readonly logger = new Logger(BulkPackageFormationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly records: ActivityRecordsService,
  ) {}

  async priceAllocation(user: RequestUser, rows: PlannedRow[]): Promise<BulkFuelPricing> {
    if (rows.some(row => row.outcome === 'unanswered')) return { state: 'unresolved' };
    const entities = new Map<string, PlannedRow[]>();
    for (const row of rows) {
      if (row.outcome !== 'send') continue;
      const key = row.locationId ?? row.subsidiaryId!;
      if (!entities.has(key)) entities.set(key, []);
      entities.get(key)!.push(row);
    }
    const companies = new Map<string, Map<ManualFuel, FuelPackageSummaryLineDTO[]>>();
    for (const group of entities.values()) {
      const { subsidiaryId, locationId } = group[0]!;
      const inputs = group.map(row => ({
        fuel: row.fields.fuel!, usage: row.fields.usage!, period_kind: row.period!.kind,
        year: row.period!.year, month: row.period!.kind === 'monthly' ? row.period!.month : null, quantity: row.quantity!,
      }));
      const hashes = new Map<string, string>();
      const fuels = companies.get(subsidiaryId!) ?? new Map<ManualFuel, FuelPackageSummaryLineDTO[]>();
      for (const sum of recordSums(inputs)) {
        const dto = recordInput(subsidiaryId!, locationId, sum);
        let calculation: ActivityCalculationSnapshot;
        try {
          ({ calculation } = await this.records.pricePackageRecord(user, dto));
        } catch (error) {
          if (error instanceof NoEmissionFactorError || error instanceof FactorLibraryConflictError) return { state: 'unavailable' };
          throw error;
        }
        if (!isCalculated(calculation)) return { state: 'unavailable' };
        hashes.set(keyOf(sum), priceHash(calculation));
        const lines = fuels.get(sum.fuel) ?? [];
        lines.push({ rows: sum.quantities.length, litres: { unit: MOBILE_COMBUSTION_BULK_UNIT, quantity: sumDecimals(sum.quantities) }, tCo2e: calculation.tCo2e });
        fuels.set(sum.fuel, lines);
      }
      inputs.forEach((input, i) => {
        group[i]!.fields.priceHash = hashes.get(keyOf({ ...input, annual: input.period_kind === 'annual' }))!;
      });
      companies.set(subsidiaryId!, fuels);
    }
    return { state: 'settled', companies: [...companies].map(([subsidiaryId, lines]) => {
      const fuels = (['diesel', 'petrol', 'lpg'] as const).filter(fuel => fuel !== 'lpg' || lines.has(fuel)).map(fuel => {
        const total = sumPackageLines(lines.get(fuel) ?? []);
        return { fuel, litres: total.litres.quantity!, tCo2e: total.tCo2e! };
      });
      const total = sumPackageLines([...lines.values()].flat());
      return { subsidiaryId, fuels, litres: total.litres.quantity!, tCo2e: total.tCo2e! };
    }) };
  }

  /**
   * Forms the packages of upload `uploadId` from its staged rows, until every
   * entity is formed or refused, or the step's deadline. Only the uploader
   * forms (as the rows' holder formed provider batches); another reader of
   * the upload is refused. A draft or discarded upload has no staged row, so
   * its answer is empty.
   *
   * Each entity is a transaction of its own, so that a large upload stops at
   * the deadline with what it formed and resumes. Each judges the caller and
   * the WHOLE upload again under its locks: a company of it that is no longer
   * the selected one's to work on refuses the step while nothing of it is
   * written (409), and after that every entity left, its rows staged.
   */
  async formPackages(user: RequestUser, uploadId: string): Promise<BulkPackagesResultDTO> {
    const upload = await this.prisma.importBatch.findFirst({
      where: { id: uploadId, organisationId: user.organisationId ?? NIL_UUID, source: 'bulk' },
      select: { id: true, organisationId: true, uploadedBy: true, category: true, membershipKey: true },
    });
    if (!upload || (upload.uploadedBy !== user.id && !can(user.role, 'import_batch.read_all'))) throw new BulkUploadNotFoundError();
    if (upload.uploadedBy !== user.id || !mayAuthorRecords(user)) throw new ForbiddenException();
    // Under the membership the upload was made under only (review F2): under
    // another, its rows would be judged by another authority and skipped.
    assertUploadMembership(user, upload);
    const definition = bulkDefinitionFor(upload.category ?? '');
    if (!definition) throw new BulkUploadNotFoundError();

    // The uploader as it stands now (a membership withdrawn or a role changed
    // answers 403), and the entities it may still write (design D10).
    const reader = await currentReader(this.prisma, user);
    const register = await loadRegister(this.prisma, upload.organisationId);
    const authorised = authorisedCompanies(reader, definition.category, register);

    const deadline = new WorkDeadline(readRuntimeConfig().BULK_DEADLINE_MS);
    const groups = await stagedEntityGroups(this.prisma, upload.organisationId, upload.id);
    await assertStagedCovered(this.prisma, reader, upload);
    let formed = 0;
    let outsideRows = 0;
    const outsideQuantity: string[] = [];
    const refused: BulkPackageRefusalDTO[] = [];
    let ended = false;
    const refuse = (group: BulkStagedGroupDTO, error: unknown) => {
      const code = refusalCode(error);
      if (isCallerRefused(error) || (code === OUTSIDE_SELECTED && formed + outsideRows === 0)) throw error;
      if (code === 'unexpected') this.logger.warn(`Package of upload ${upload.id} not formed: ${error instanceof Error ? error.name : 'Error'}`);
      // An upload no longer the selected company's ends the step for every
      // entity left, whatever becomes of it next (D-20261230-08): `result`.
      if (code === OUTSIDE_SELECTED) ended = true;
      else refused.push({ subsidiaryId: group.subsidiaryId, locationId: group.locationId, rows: group.rows, code });
    };
    for (const group of groups) {
      if (ended || deadline.expired) break;
      const judged: { rowIds?: string[] } = {};
      if (authorised.has(group.subsidiaryId)) {
        try {
          if (await this.formGroup(reader, upload, definition.category, group, judged)) formed += 1;
          continue;
        } catch (error) {
          if (!isAuthorityLost(error)) {
            refuse(group, error);
            continue;
          }
        }
      }
      try {
        const skipped = await this.skipOutsideAccess(reader, upload, definition.category, group, judged.rowIds ?? null);
        outsideRows += skipped.rows;
        outsideQuantity.push(skipped.quantity);
      } catch (error) {
        // Within reach again, or the upload not covered: the rows wait.
        // Anything else — the uploader refused, a failed query — ends the
        // step, every row left as it was.
        if (!(error instanceof ConflictException)) throw error;
        refuse(group, error);
      }
    }

    // An upload whose every entity was skipped, with no package to submit, is finished here.
    await settleUpload(this.prisma, upload.id);
    return this.result(user, upload, {
      formed,
      outsideAccess: { rows: outsideRows, quantity: sumDecimals(outsideQuantity) },
      refused,
      ended,
    });
  }

  /**
   * The upload's packages and staged rows as they stand, with this step's own
   * counts. The caller is read again, in one snapshot with the packages: one
   * that left their reach during the step is not listed, nor is one another
   * request formed since (Codex review round 2, F16). An entity refused is
   * named while rows of it still wait, by that same snapshot: another step may
   * have formed or released them meanwhile. A step that ended on a company
   * outside the selected one names every entity that waits with that refusal,
   * one refused before for a reason of its own too: no step forms it until the
   * upload is covered (Codex review round 5, F39). 403 when the membership no
   * longer stands; what the step formed stays.
   */
  private async result(
    user: RequestUser,
    upload: { id: string; organisationId: string },
    step: { formed: number; outsideAccess: BulkReasonTotalDTO; refused: BulkPackageRefusalDTO[]; ended: boolean },
  ): Promise<BulkPackagesResultDTO> {
    const uploadId = upload.id;
    const { reader, packages, sums, waiting } = await this.prisma.$transaction(async (tx) => ({
      reader: await currentReader(tx, user),
      packages: await tx.fuelBatch.findMany({
        where: { importBatchId: uploadId },
        select: { id: true, subsidiaryId: true, locationId: true, status: true, submissionCount: true, category: true, createdBy: true },
        orderBy: [{ subsidiaryId: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
      sums: await tx.$queryRaw<Array<{ id: string; rows: number; quantity: string | null }>>`
        SELECT fuel_batch_id::text AS id, count(*)::int AS rows, sum(quantity)::text AS quantity FROM bulk_rows
        WHERE import_batch_id = ${uploadId}::uuid AND fuel_batch_id IS NOT NULL GROUP BY fuel_batch_id`,
      waiting: await stagedEntityGroups(tx, upload.organisationId, uploadId),
    }), RESULT_TX);
    const staged = waiting.reduce((rows, group) => rows + group.rows, 0);
    const entity = (g: { subsidiaryId: string; locationId: string | null }) => `${g.subsidiaryId}|${g.locationId ?? ''}`;
    const codes = new Map(step.refused.map((r) => [entity(r), r.code]));
    const refused = waiting.flatMap(({ subsidiaryId, locationId, rows }) => {
      const code = step.ended ? OUTSIDE_SELECTED : codes.get(entity({ subsidiaryId, locationId }));
      return code ? [{ subsidiaryId, locationId, rows, code }] : [];
    });
    const sumOf = new Map(sums.map((s) => [s.id, s]));
    const neverSubmitted = packages.some((p) => p.status === 'draft' && p.submissionCount === 0);
    const list: BulkUploadPackageDTO[] = packages.filter((p) => inFuelBatchScope(reader, p)).map((p) => {
      const sum = sumOf.get(p.id);
      return {
        fuelBatchId: p.id,
        subsidiaryId: p.subsidiaryId,
        locationId: p.locationId,
        status: p.status as FuelBatchStatus,
        rows: sum?.rows ?? 0,
        quantity: sum?.quantity ? sumDecimals([sum.quantity]) : '0',
      };
    });
    return {
      uploadId,
      packages: list,
      formed: step.formed,
      outsideAccess: step.outsideAccess,
      refused,
      stagedRows: staged,
      unfinished: staged > 0 || neverSubmitted,
    };
  }

  /**
   * The uploader gives up an entity's staged rows (owner decision 2026-12-01):
   * rows a formation step keeps refusing for a reason the uploader cannot or
   * will not fix become `skipped` (`skipped_by_user`), freeing their repeat
   * keys, in one transaction with the audit row; then the upload is settled.
   * Only the uploader, only a sent upload; a package already formed is not
   * touched (it is withdrawn on its own route).
   */
  async releaseStaged(user: RequestUser, uploadId: string, entity: { subsidiaryId: string; locationId: string | null }): Promise<BulkReleaseResultDTO> {
    const upload = await this.prisma.importBatch.findFirst({
      where: { id: uploadId, organisationId: user.organisationId ?? NIL_UUID, source: 'bulk' },
      select: { id: true, organisationId: true, uploadedBy: true, membershipKey: true },
    });
    if (!upload || (upload.uploadedBy !== user.id && !can(user.role, 'import_batch.read_all'))) throw new BulkUploadNotFoundError();
    if (upload.uploadedBy !== user.id) throw new ForbiddenException();
    assertUploadMembership(user, upload);
    const released = await this.prisma.$transaction(async (tx) => {
      // The upload before the uploader, as the send locks them: a send under
      // way on another replica ends first, so the rows judged are the rows
      // written. Not `FOR UPDATE`, for which a package being formed (its
      // foreign key) and this release would wait on each other.
      const [locked] = await tx.$queryRaw<{ state: string }[]>`
        SELECT state FROM import_batches WHERE id = ${upload.id}::uuid AND organisation_id = ${upload.organisationId}::uuid FOR NO KEY UPDATE`;
      // Only a sent upload holds staged rows.
      if (locked?.state !== 'sent') return { rows: 0, quantity: '0' };
      // A release is for good: the uploader and the tree may not change
      // between the check and the write.
      const reader = await lockedReader(tx, user);
      await assertStagedCovered(tx, reader, upload);
      const [out] = await tx.$queryRaw<Array<{ rows: number; quantity: string | null }>>`
        WITH held AS MATERIALIZED (
          SELECT id FROM bulk_rows
           WHERE import_batch_id = ${upload.id}::uuid AND state = 'staged'
             AND subsidiary_id = ${entity.subsidiaryId}::uuid AND location_id IS NOT DISTINCT FROM ${entity.locationId}::uuid
           ORDER BY id FOR UPDATE
        ), s AS (
          UPDATE bulk_rows r SET state = 'skipped', skip_reason = 'skipped_by_user', updated_at = now()
            FROM held WHERE r.id = held.id
          RETURNING r.quantity
        ) SELECT count(*)::int AS rows, sum(quantity)::text AS quantity FROM s`;
      const total = { rows: out?.rows ?? 0, quantity: out?.quantity ? sumDecimals([out.quantity]) : '0' };
      if (total.rows > 0) {
        await this.audit.record(
          user,
          {
            action: 'update',
            entity: 'import_batch',
            entityId: upload.id,
            diff: { bulk: { released: { subsidiaryId: entity.subsidiaryId, locationId: entity.locationId, rows: total.rows, quantity: total.quantity } } },
          },
          tx,
        );
      }
      return total;
    }, RELEASE_TX);
    await settleUpload(this.prisma, upload.id);
    const [staged, neverSubmitted, settled] = await Promise.all([
      this.prisma.bulkRow.count({ where: { importBatchId: upload.id, state: 'staged' } }),
      this.prisma.fuelBatch.count({ where: { importBatchId: upload.id, status: 'draft', submissionCount: 0 } }),
      this.prisma.importBatch.findUniqueOrThrow({ where: { id: upload.id }, select: { status: true } }),
    ]);
    return { uploadId: upload.id, released, unfinished: settled.status !== 'completed' && (staged > 0 || neverSubmitted > 0) };
  }

  /**
   * An entity's staged rows skipped as outside the uploader's access, in a
   * small transaction of their own: `rowIds` when a refused step judged them
   * (only those, still staged), else every staged row of the entity.
   *
   * The skip is for good, so it is decided here and not on what the step read
   * before: the uploader, and the tree for any role (a move or a retirement),
   * are held until the commit. Refused, nothing changed: 403 when the
   * uploader's membership no longer stands, 409 when the entity is within
   * reach after all (`access_changed`) or a company of the upload is within the
   * authority root's alone (`bulk_upload_outside_selected_company`).
   *
   * The rows are locked first and in the order of their ids, as a formation
   * locks them: two steps on one entity wait for each other, never both, and
   * what is decided is decided after that wait — a central reporter's grant
   * withdrawn during it opens the category again (Codex review round 3, F28).
   */
  private async skipOutsideAccess(
    user: RequestUser,
    upload: { id: string; organisationId: string },
    category: string,
    group: BulkStagedGroupDTO,
    rowIds: string[] | null,
  ): Promise<BulkReasonTotalDTO> {
    return this.prisma.$transaction(async (tx) => {
      const held = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM bulk_rows
         WHERE import_batch_id = ${upload.id}::uuid AND state = 'staged'
           AND subsidiary_id = ${group.subsidiaryId}::uuid AND location_id IS NOT DISTINCT FROM ${group.locationId}::uuid
           AND (${rowIds}::uuid[] IS NULL OR id = ANY(${rowIds}::uuid[]))
         ORDER BY id FOR UPDATE`;
      if (held.length === 0) return { rows: 0, quantity: '0' };
      const reader = await lockedReader(tx, user, category);
      await lockHierarchy(tx, upload.organisationId);
      await assertStagedCovered(tx, reader, upload);
      const register = await loadRegister(tx, upload.organisationId);
      if (authorisedCompanies(reader, category, register).has(group.subsidiaryId)) throw new AccessChangedError();
      const [out] = await tx.$queryRaw<Array<{ rows: number; quantity: string | null }>>`
        WITH s AS (
          UPDATE bulk_rows SET state = 'skipped', skip_reason = 'outside_access', updated_at = now()
           WHERE id = ANY(${held.map((r) => r.id)}::uuid[]) AND state = 'staged'
          RETURNING quantity
        ) SELECT count(*)::int AS rows, sum(quantity)::text AS quantity FROM s`;
      return { rows: out?.rows ?? 0, quantity: out?.quantity ? sumDecimals([out.quantity]) : '0' };
    }, GROUP_TX);
  }

  /**
   * One entity's package, whole or not at all. Answers whether a package was
   * formed (false: its rows were taken by a concurrent step). `judged` names
   * the rows the transaction read, for a refusal's skip. The wait for the rows
   * may outlast what the step read before it: the caller and every staged
   * company of the upload are judged after it, and held until the commit.
   */
  private async formGroup(
    caller: RequestUser,
    upload: { id: string; organisationId: string },
    category: string,
    group: BulkStagedGroupDTO,
    judged: { rowIds?: string[] },
  ): Promise<boolean> {
    const uploadId = upload.id;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<LockedRow[]>`
          SELECT id::text, fields->>'priceHash' AS "priceHash", fields->>'fuel' AS fuel, fields->>'usage' AS usage, period_kind, year, month, quantity::text AS quantity
            FROM bulk_rows
           WHERE import_batch_id = ${uploadId}::uuid AND state = 'staged'
             AND subsidiary_id = ${group.subsidiaryId}::uuid AND location_id IS NOT DISTINCT FROM ${group.locationId}::uuid
           ORDER BY id FOR UPDATE`;
        if (rows.length === 0) return false;
        judged.rowIds = rows.map((r) => r.id);
        const user = await lockedReader(tx, caller, category);
        await assertStagedCovered(tx, user, upload);
        const sums = recordSums(rows);

        const batchId = randomUUID();
        await declareFuelBatchStep(tx, batchId);
        await tx.fuelBatch.create({
          data: {
            id: batchId,
            organisationId: user.organisationId!,
            subsidiaryId: group.subsidiaryId,
            locationId: group.locationId,
            importBatchId: uploadId,
            source: 'bulk',
            category,
            createdBy: user.id,
          },
        });

        // Every period this package writes, locked shared and in sorted order
        // BEFORE any record row (lifecycle-lock.ts); then single entry's year
        // locks (TA026), once each in one order, before the first insert.
        await lockPeriodsShared(tx, sums.map((s) => periodKeyOf(group.subsidiaryId, s)));
        await lockEntryYears(tx, user.organisationId!, sums.map(s => s.year));
        await lockSingleEntryYears(tx, sums.map((s) => ({ subsidiaryId: group.subsidiaryId, category, reportingYear: s.year })));

        if (sums.some(sum => sum.priceHash)) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.approval.release_standing'), 0)`;
        }
        for (const sum of sums) {
          const dto = recordInput(group.subsidiaryId, group.locationId, sum);
          const prepared = await this.records.previewCreate(user, dto, { fuelBatchId: batchId });
          if (sum.priceHash && sum.priceHash !== priceHash(prepared.calculation)) throw new GroupRefused('bulk_staged_pricing_changed');
          try {
            await this.records.createInTransaction(tx, user, dto, prepared, { fuelBatchId: batchId });
          } catch (error) {
            throw this.records.createRefusal(error, dto, prepared);
          }
        }

        await tx.$executeRaw`
          UPDATE bulk_rows SET state = 'packaged', fuel_batch_id = ${batchId}::uuid, updated_at = now()
           WHERE id = ANY(${judged.rowIds}::uuid[]) AND state = 'staged'`;
        // Counts and totals only: never a plate, a name or a cell (D11).
        await this.audit.record(
          user,
          {
            action: 'create',
            entity: 'fuel_batch',
            entityId: batchId,
            diff: {
              fuelPackage: {
                importId: uploadId,
                subsidiaryId: group.subsidiaryId,
                locationId: group.locationId,
                rows: rows.length,
                quantity: sumDecimals(rows.map((r) => r.quantity)),
                records: sums.length,
              },
            },
          },
          tx,
        );
        return true;
      }, GROUP_TX);
    } catch (error) {
      // A concurrent step formed this entity's package first (the partial
      // unique index): nothing of this one was kept, and nothing is refused.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && isPackageKey(error)) return false;
      throw error;
    }
  }
}

/** The (fuel, usage, period) sums of an entity's rows, in one fixed order (year, period, fuel, usage). */
export function recordSums(rows: readonly LockedRowLike[]): RecordSum[] {
  const sums = new Map<string, RecordSum>();
  for (const row of rows) {
    const fuel = (MANUAL_FUELS as readonly string[]).includes(row.fuel ?? '') ? (row.fuel as ManualFuel) : null;
    const usage = row.usage as FuelUsage | null;
    if (fuel === null || usage === null || mobileCombustionBulkTarget(fuel, usage) === null) {
      // A staged row is a sendable row (the plan's own test): one that is not
      // is a defect, refused rather than formed with a guess.
      throw new GroupRefused('unexpected');
    }
    const annual = row.period_kind === 'annual';
    if (!annual && (row.month === null || row.month < 1 || row.month > 12)) throw new GroupRefused('unexpected');
    const entry = { fuel, usage, annual, ...(row.priceHash && { priceHash: row.priceHash }), year: row.year, month: annual ? null : row.month };
    const key = keyOf(entry);
    const sum = sums.get(key) ?? { ...entry, quantities: [] };
    sums.set(key, sum);
    sum.quantities.push(row.quantity);
  }
  return [...sums.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, s]) => s);
}

export type LockedRowLike = Pick<LockedRow, 'priceHash' | 'fuel' | 'usage' | 'period_kind' | 'year' | 'month' | 'quantity'>;

/** A record's period: the month's name, or the year (`Annual`). */
function periodKeyOf(subsidiaryId: string, sum: Pick<RecordSum, 'annual' | 'year' | 'month'>): PeriodKey {
  return sum.annual
    ? { subsidiaryId, reportingYear: sum.year, reportingPeriod: 'annual', periodValue: PERIOD_VALUES.annual[0]! }
    : { subsidiaryId, reportingYear: sum.year, reportingPeriod: 'monthly', periodValue: PERIOD_VALUES.monthly[sum.month! - 1]! };
}

/** Whether a unique violation is the one-package-per-upload-and-entity key. */
function isPackageKey(error: Prisma.PrismaClientKnownRequestError): boolean {
  const target = JSON.stringify(error.meta ?? {});
  return target.includes('fuel_batches_upload_company_key') || target.includes('fuel_batches_upload_location_key') || target.includes('import_batch_id');
}
