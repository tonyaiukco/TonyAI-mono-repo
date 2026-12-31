import { lockEntryYears, readEntryDeclarations, recordIncluded } from '../inventory-boundary/entry-eligibility';
import { readPackageSummary, sumPackageLines } from '../fuel-batches/package-summary';
import { fuelBatchScopeWhere } from '../fuel-batches/fuel-batch-scope';
import type { BulkUploadSummaryDTO, BulkSkipReason, FuelPackageSummaryLineDTO } from '@tonyai/shared-types';
import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { ForbiddenException, Injectable, Logger, NotFoundException, type HttpException, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { ImportBatch, Prisma } from '@tonyai/db';
import {
  BULK_FILE_MAX_SIZE_BYTES,
  PERIOD_VALUES,
  type BulkBoundaryExclusion,
  MOBILE_COMBUSTION_BULK_FUELS,
  MOBILE_COMBUSTION_BULK_USAGES,
  bulkDefinitionFor,
  bulkFilePeriod,
  can,
  mobileCombustionBulkTarget,
  suggestBulkColumns,
  type BulkCategoryDefinition,
  type BulkColumnsDTO,
  type BulkEligibilityDTO,
  type BulkFileKind,
  type BulkPeriodOverlapDTO,
  type BulkPreviewDTO,
  type BulkSendResultDTO,
  type BulkUploadDTO,
  type BulkUploadFileDTO,
  type BulkValuesDTO,
  type EvidenceUrlDTO,
  type FuelUsage,
  type ManualFuel,
  mayProceedToPreview,
} from '@tonyai/shared-types';
import { inRecordScope } from '../activity-records/record-scope';
import { AccessChangedError } from '../auth/access-errors';
import type { RequestUser } from '../auth/auth.types';
import { AuditService } from '../audit/audit.service';
import { errorBody } from '../common/api-error';
import { sanitiseCallerText } from '../common/caller-text';
import { BULK_FILE_LIMITS, bulkKnownHeaders, readBulkFile, readTooSlow, type BulkFileRead, type BulkFileType } from '../bulk-upload/bulk-file-reader';
import { assertPlanCovered, uncoveredCompanies, uncoveredEntities } from './coverage';
import { currentReader, lockedReader, type ReaderClient } from './current-reader';
import { captureException } from '../observability/sentry';
import { PrismaService } from '../prisma/prisma.service';
import { IMPORT_SOURCES_BUCKET } from '../storage/buckets';
import { StorageIntentsService, type ObjectRef } from '../storage/storage-intents.service';
import { StorageObjectMissingError, StorageService, uploadRefusal } from '../storage/storage.service';
import { bulkDigest, dedupeKeyInTransaction, readDedupeKey } from './digest';
import { overlapSlots, periodOverlaps, type ExistingSlot } from './period-overlaps';
import {
  assertMayUpload,
  authorisedCompanies,
  authorisedEntities,
  entityOption,
  loadRegister,
  nameIndex,
  suggestEntities,
} from './entities';
import { BulkUploadNotFoundError, bulkErrors } from './errors';
import { BULK_INTAKE_TTL_MS, eligibilityOf } from './eligibility';
import { assertUploadMembership, uploadMembershipKey } from './upload-membership';
import { stagedEntityGroups } from './package-seam';
import { BulkPackageFormationService } from './package-formation.service';
import {
  MOBILE_COMBUSTION_COLUMN_FIELDS,
  NO_ANSWERS,
  markStoredRepeats,
  planRows,
  summarise,
  type Answers,
  type ColumnChoice,
  type EntityAnswer,
  type FileValues,
  type FuelAnswer,
  type Plan,
  type PlanInput,
  type PlannedRow,
} from './plan';
import { managesSavedChoices } from './bulk-mappings.service';
import { choicesToSave, headerSequenceHash, loadSavedChoices } from './saved-choices';
import type { BulkChoicesDto, BulkSendDto, BulkValuesRequestDto, CreateBulkUploadFieldsDto, UpdateBulkUploadDto } from './dto/bulk-upload.dto';

/** The file names an audit row and the upload keep, in code points (the template import's bound). */
const FILE_NAME_MAX = 255;
/** Seconds a download link of the original stays valid (the evidence module's). */
const SIGNED_URL_TTL_SECONDS = 60;
/** Rows per INSERT and per stored-key query (the fuel upload's chunk). */
const CHUNK = 1_000;
/** Compare individual source rows, including equal-quantity rows exchanged between packages. */
function allocationToken(uploadId: string, read: BulkFileRead, plan: Plan): string {
  const hash = createHash('sha256').update(JSON.stringify([uploadId, read.sheet.index, read.headerRow]));
  for (const r of plan.rows) {
    hash.update(JSON.stringify([r.row, r.outcome, r.reason, r.field, r.quantity,
      r.subsidiaryId, r.locationId, r.period, r.fields]));
  }
  return hash.digest('hex');
}

/** Access filtering happens while planning. Only resolved, authorised targets reach this lookup. */
async function applyBoundaries(tx: Pick<Prisma.TransactionClient, 'boundaryDeclaration'>, organisationId: string, plan: Plan) {
  const candidates = plan.rows.filter(r => r.outcome === 'send');
  if (!candidates.length) return [];
  const companies = [...new Set(candidates.map(r => r.subsidiaryId!))];
  const years = [...new Set(candidates.map(r => r.period!.year))];
  const declarations = new Map((await readEntryDeclarations(tx, organisationId, companies, years)).map(d => [d.reportingYear, d]));
  const counts = new Map<string, BulkBoundaryExclusion>();
  const eligibility = new Map<string, boolean>();
  for (const row of candidates) {
    const { year, kind } = row.period!;
    const subsidiaryId = row.subsidiaryId!;
    const target = mobileCombustionBulkTarget(row.fields.fuel!, row.fields.usage!)!;
    const periodValue = row.period!.kind === 'monthly' ? PERIOD_VALUES.monthly[row.period!.month - 1]! : PERIOD_VALUES.annual[0]!;
    const selection = JSON.stringify([year, subsidiaryId, row.locationId, target.activityType, kind, periodValue]);
    let included = eligibility.get(selection);
    if (included === undefined) {
      included = recordIncluded(declarations.get(year), { subsidiaryId, reportingYear: year, locationId: row.locationId,
        activityType: target.activityType, category: target.category, reportingPeriod: kind, periodValue });
      eligibility.set(selection, included);
    }
    if (included) continue;
    const key = subsidiaryId + ':' + year;
    const count = counts.get(key) ?? { subsidiaryId, reportingYear: year, rows: 0 };
    count.rows++;
    counts.set(key, count);
    row.outcome = 'skipped';
    row.reason = 'out_of_scope';
    row.repeatKey = null;
  }
  return [...counts.values()];
}

/**
 * The send's transaction: the rows of a file of the documented scale (44,902)
 * applied in one go, as the fuel upload's apply (`APPLY_TX`).
 */
const SEND_TX = { timeout: 120_000, maxWait: 10_000 } as const;
/** A few reads, all of one moment, waiting for a connection as long as the step's own transactions do. */
const CONFIRM_TX = { isolationLevel: 'RepeatableRead', timeout: 30_000, maxWait: 10_000 } as const;

/** A final count: some row can be entered, or none. Null while an answer is still missing. */
type Verdict = 'positive' | 'zero';
function verdictOf(eligibility: BulkEligibilityDTO): Verdict | null {
  if (mayProceedToPreview(eligibility)) return 'positive';
  return eligibility.state === 'eligible' && eligibility.rows === 0 ? 'zero' : null;
}
/** What a plan takes from the file and its answers; the rest is the organisation's and the uploader's. */
type FileInput = Omit<PlanInput, 'authorised' | 'index' | 'register' | 'saved'>;

/** The organisation's side of a plan, and the entities only the authority root reaches (`uncoveredEntities`). */
type Context = Omit<PlanInput, keyof FileInput> & { uncovered: ReadonlySet<string> };
type JudgeClient = ReaderClient & Pick<Prisma.TransactionClient, 'subsidiary' | 'location' | 'bulkMapping' | 'boundaryDeclaration'>;
/** A file judged once, with the reader and the readings it was judged by. */
interface Judged {
  reader: RequestUser;
  context: Context;
  plan: Plan;
  boundaryExclusions: BulkBoundaryExclusion[];
  eligibility: BulkEligibilityDTO;
}

const MIME: Readonly<Record<BulkFileType, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
};

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/** A read that found a header and at least one data row below it. */
const hasDataRows = (read: BulkFileRead): boolean => read.headerRow !== null && read.rows.length > 0;

/**
 * The bulk upload's steps over a stored draft (phase3 design D9, D10, D11;
 * tasks 9.2–9.5). The file is uploaded once and kept privately with an
 * `import_batches` row in state `draft` (storage intents: the row and the
 * object together, or neither); the columns, values and preview steps read it
 * again and store nothing; the send re-checks the uploader's authority,
 * applies every row to `bulk_rows` in one transaction with its keyed repeat
 * digest, marks the upload `sent` and saves the choices. Packages are formed
 * next, from the staged rows (`package-formation.service.ts`, task 9.6).
 *
 * A plate or unit number is read here and stored only in `bulk_rows.fields`;
 * it is returned only by this upload's own reads, never audited or logged.
 */
@Injectable()
export class BulkUploadsService implements OnApplicationBootstrap, OnModuleDestroy {
  /** PR2 (item 29; qa-auditor review): the intake expiry's timer. */
  private intakeSweep?: ReturnType<typeof setInterval>;

  private readonly logger = new Logger(BulkUploadsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly intents: StorageIntentsService,
    private readonly packages: BulkPackageFormationService,
  ) {}

  // ── 9.2 The draft ─────────────────────────────────────────────────────────

  /**
   * Stores a file as a draft upload of `category` and answers what was read.
   * Refused, storing nothing: a role that authors no record (403), a category
   * that does not open bulk upload, one the caller may not enter, a file that
   * cannot be read or holds no row. A file equal to one already sent for the
   * organisation and category is stored as a draft like any other (owner
   * decision 2026-12-01, option C): its preview notes it (`uploadedBefore`)
   * and its send is refused only when it would add no new row. The same file
   * uploaded again by the same person while its draft stands answers that
   * draft (`existingDraft`), storing no second copy.
   */
  async create(user: RequestUser, file: Express.Multer.File | undefined, fields: CreateBulkUploadFieldsDto): Promise<BulkUploadDTO> {
    // The role first, then the category, then the file (bulk-ingest: role first).
    if (!can(user.role, 'record.author')) throw new ForbiddenException();
    const definition = this.definitionOf(fields.category);
    assertMayUpload(user, definition.category);
    if (!file || !Buffer.isBuffer(file.buffer)) throw bulkErrors.fileMissing();
    if (file.buffer.length > BULK_FILE_MAX_SIZE_BYTES) {
      // readBulkFile refuses it too; refused here before a hash is taken.
      throw bulkErrors.fileTooLarge();
    }
    const organisationId = this.organisationOf(user);
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');

    // The caller's own draft of this file under the same membership (F2): the
    // same file under another membership is another upload.
    const membershipKey = uploadMembershipKey(user);
    // PR2 (item 29): an intake of this file counts too — the retry of an
    // upload whose values are still being answered resumes it, storing no
    // second copy.
    const existing = await this.prisma.importBatch.findFirst({
      where: { organisationId, source: 'bulk', category: definition.category, uploadedBy: user.id, sha256, state: { in: ['intake', 'draft'] }, membershipKey },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) return this.toDTO(user, existing, await this.readStored(existing), true);

    const read = await this.readNewFile(file, fields, definition);
    if (!hasDataRows(read)) throw bulkErrors.noRows();
    await this.expireIntakes(organisationId);

    const id = randomUUID();
    const storagePath = `${organisationId}/${id}/source.${read.type}`;
    const ref: ObjectRef = { bucket: IMPORT_SOURCES_BUCKET, path: storagePath };
    const origin = { reason: 'bulk_upload.source', organisationId };
    const intentId = await this.intents.beginUpload(ref, origin);
    try {
      await this.storage.upload(IMPORT_SOURCES_BUCKET, storagePath, file.buffer, MIME[read.type]);
    } catch (error) {
      // Before the row's transaction: no row can own the bytes.
      await this.intents.abandonUnadoptedUpload(intentId, ref, { organisationId });
      throw uploadRefusal(error, this.logger);
    }
    let created: ImportBatch;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        // Reading a large file takes a while: the uploader as it stands now.
        assertMayUpload(await lockedReader(tx, user, definition.category), definition.category);
        await this.intents.adoptUpload(tx, intentId);
        const row = await tx.importBatch.create({
          data: {
            id,
            organisationId,
            uploadedBy: user.id,
            subsidiaryIds: [],
            fileName: sanitiseCallerText(file.originalname, FILE_NAME_MAX) || `upload.${read.type}`,
            fileFormat: read.type,
            sizeBytes: file.buffer.length,
            sha256,
            storagePath,
            totalRows: read.rows.length,
            source: 'bulk',
            // PR2 (item 29): an intake until its values give a positive count.
            state: 'intake',
            category: definition.category,
            sheetName: read.sheet.name,
            headerRow: read.headerRow,
            membershipKey,
          },
        });
        // No file name (it can carry personal data), no cell: what, how big, how read.
        await this.audit.record(
          user,
          {
            action: 'create',
            entity: 'import_batch',
            entityId: id,
            diff: { bulk: { state: 'intake', category: definition.category, fileFormat: read.type, sizeBytes: file.buffer.length, rows: read.rows.length } },
          },
          tx,
        );
        return row;
      });
    } catch (error) {
      await this.intents.abandonUpload(intentId, ref, error, { organisationId });
      throw error;
    }
    return this.toDTO(user, created, read, false);
  }

  /**
   * A new file read for its draft. With no sheet and no header row named, a
   * workbook whose first worksheet holds no data row — a cover page — is
   * stored on the first worksheet after it that does, in tab order (owner
   * review P2): the answer lists every tab, so the screen's sheet picker can
   * move the draft to another. The search shares the one read's time budget
   * (`BULK_FILE_LIMITS.timeoutMs`), so a workbook of many empty tabs is
   * refused as too slow, never read for longer. A sheet or header row the
   * caller names is read as named.
   */
  private async readNewFile(file: Express.Multer.File, fields: CreateBulkUploadFieldsDto, definition: BulkCategoryDefinition): Promise<BulkFileRead> {
    const knownHeaders = bulkKnownHeaders(definition);
    const started = performance.now();
    const first = await readBulkFile(file.buffer, file.originalname ?? '', {
      ...(fields.sheetIndex === undefined ? {} : { sheetIndex: Number(fields.sheetIndex) }),
      ...(fields.headerRow === undefined ? {} : { headerRow: Number(fields.headerRow) }),
      knownHeaders,
    });
    if (hasDataRows(first) || fields.sheetIndex !== undefined || fields.headerRow !== undefined) return first;
    for (const sheet of first.sheets) {
      if (!sheet.worksheet || sheet.index <= first.sheet.index) continue;
      const remaining = BULK_FILE_LIMITS.timeoutMs - (performance.now() - started);
      if (remaining <= 0) throw readTooSlow(BULK_FILE_LIMITS.timeoutMs);
      const next = await readBulkFile(file.buffer, file.originalname ?? '', { sheetIndex: sheet.index, knownHeaders, limits: { timeoutMs: remaining } });
      if (hasDataRows(next)) return next;
    }
    return first;
  }

  async summary(user: RequestUser, id: string): Promise<BulkUploadSummaryDTO> {
    return this.prisma.$transaction(async tx => {
      const upload = await tx.importBatch.findFirst({
        where: { id, organisationId: user.organisationId ?? NIL_UUID, source: 'bulk' },
        select: { uploadedBy: true, membershipKey: true, category: true },
      });
      if (!upload) throw new BulkUploadNotFoundError();
      if (upload.uploadedBy === user.id) assertUploadMembership(user, upload);
      const scope = fuelBatchScopeWhere(user);
      const batches = await tx.fuelBatch.findMany({
        where: { AND: [scope, { importBatchId: id, subsidiaryId: user.viewSubsidiaryId ?? undefined }] },
        orderBy: [{ subsidiaryId: 'asc' }, { id: 'asc' }],
      });
      if (!batches.length && upload.uploadedBy !== user.id && !can(user.role, 'import_batch.read_all')) {
        throw new BulkUploadNotFoundError();
      }
      const companyLines = new Map<string, FuelPackageSummaryLineDTO[]>();
      let allPackageSourcesKnown = true;
      const submitted: FuelPackageSummaryLineDTO[] = [];
      for (const batch of batches) {
        const summary = await readPackageSummary(tx, batch);
        if (summary.sourceVersusSent.source.quantity === null) allPackageSourcesKnown = false;
        submitted.push({ ...summary.total, litres: summary.sourceVersusSent.sent });
        const lines = companyLines.get(batch.subsidiaryId) ?? [];
        if (batch.status !== 'withdrawn') lines.push(summary.total);
        companyLines.set(batch.subsidiaryId, lines);
      }
      const companies = [...companyLines].map(([subsidiaryId, lines]) => ({
        subsidiaryId, packages: batches.filter(b => b.subsidiaryId === subsidiaryId).length, total: sumPackageLines(lines),
      }));
      const allCompanies = await tx.fuelBatch.findMany({
        where: { importBatchId: id }, distinct: ['subsidiaryId'], select: { subsidiaryId: true },
      });
      const wholeUpload = can(user.role, 'scope.organisation') && !user.viewSubsidiaryId;
      const exclusions = wholeUpload ? await tx.bulkRow.groupBy({
        by: ['skipReason'], where: { importBatchId: id, state: 'skipped' }, _count: { _all: true }, orderBy: { skipReason: 'asc' },
      }) : [];
      const [source] = wholeUpload && allPackageSourcesKnown ? await tx.$queryRaw<Array<{ quantity: string | null }>>`
        SELECT CASE WHEN count(*) > 0 AND count(quantity) = count(*) THEN trim_scale(sum(quantity))::text END AS quantity
        FROM bulk_rows WHERE import_batch_id = ${id}::uuid AND skip_reason IS DISTINCT FROM 'total_row'` : [];
      // The send audit preserves the reviewed company/year counts even after boundary decisions change.
      const sendAudit = await tx.auditLog.findFirst({
        where: { organisationId: user.organisationId ?? NIL_UUID, entity: 'import_batch', entityId: id,
          action: 'bulk_import', diff: { path: ['bulk', 'state', 'after'], equals: 'sent' } },
        orderBy: { createdAt: 'desc' }, select: { diff: true },
      });
      const bulk = (sendAudit?.diff as Prisma.JsonObject | null)?.bulk as Prisma.JsonObject | undefined;
      const boundaryExclusions = Array.isArray(bulk?.boundaryExclusions)
        ? bulk.boundaryExclusions.flatMap(item => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const { subsidiaryId, reportingYear, rows } = item;
          if (typeof subsidiaryId !== 'string' || typeof reportingYear !== 'number' || typeof rows !== 'number') return [];
          if (user.viewSubsidiaryId && user.viewSubsidiaryId !== subsidiaryId) return [];
          // A company-wide count has no creator-specific grant.
          if (!can(user.role, 'scope.organisation') &&
            !inRecordScope(user, { subsidiaryId, category: upload.category ?? '', createdBy: null })) return [];
          return [{ subsidiaryId, reportingYear, rows }];
        }) : undefined;
      const uploadTotal = wholeUpload ? sumPackageLines(companies.map(c => c.total)) : null;
      return { uploadId: id, unit: 'litres', companies, ...(boundaryExclusions && { boundaryExclusions }),
        excluded: exclusions.map(row => ({ reason: row.skipReason as BulkSkipReason, rows: row._count._all })),
        withheld: allCompanies.length - companies.length,
        sourceVersusSent: uploadTotal ? { source: { unit: 'litres', quantity: source?.quantity ?? null }, sent: sumPackageLines(submitted).litres } : null,
        uploadTotal };
    }, { isolationLevel: 'RepeatableRead', timeout: 30_000 });
  }

  /** An upload, to its uploader or a reader of every import (`import_batch.read_all`); the file step re-read for a draft. */
  async get(user: RequestUser, id: string): Promise<BulkUploadDTO> {
    const upload = await this.visible(user, id);
    const read = (upload.state === 'draft' || upload.state === 'intake') && upload.uploadedBy === user.id ? await this.readStored(upload) : null;
    return this.toDTO(user, upload, read, false);
  }

  /** Another sheet or header row for a draft: read again, stored on the draft, audited. */
  async update(user: RequestUser, id: string, dto: UpdateBulkUploadDto): Promise<BulkUploadDTO> {
    const upload = await this.draftOf(user, id);
    const sheetChanged = dto.sheetIndex !== undefined;
    const read = await this.readStored(upload, {
      ...(sheetChanged ? { sheetIndex: dto.sheetIndex } : {}),
      // A new sheet finds its own header unless one is named.
      ...(dto.headerRow !== undefined ? { headerRow: dto.headerRow } : sheetChanged ? { headerRow: null } : {}),
    });
    if (!hasDataRows(read)) throw bulkErrors.noRows();
    const updated = await this.prisma.$transaction(async (tx) => {
      // The upload before its uploader, as every step here locks them.
      await tx.$queryRaw`SELECT 1 FROM import_batches WHERE id = ${upload.id}::uuid FOR UPDATE`;
      assertMayUpload(await lockedReader(tx, user, upload.category!), upload.category!);
      const changed = await tx.importBatch.updateMany({
        where: { id: upload.id, state: { in: ['intake', 'draft'] } },
        data: { sheetName: read.sheet.name, headerRow: read.headerRow, totalRows: read.rows.length },
      });
      if (changed.count === 0) throw bulkErrors.notDraft();
      await this.audit.record(
        user,
        {
          action: 'update',
          entity: 'import_batch',
          entityId: upload.id,
          diff: { bulk: { before: { headerRow: upload.headerRow }, after: { headerRow: read.headerRow, sheetChanged } } },
        },
        tx,
      );
      return tx.importBatch.findUniqueOrThrow({ where: { id: upload.id } });
    });
    return this.toDTO(user, updated, read, false);
  }

  /**
   * Discards a draft: its uploader only; the file is removed, the row kept as
   * `discarded`. Under any membership of the uploader, since nothing is
   * entered or judged by it — but one that still stands at the write.
   */
  async discard(user: RequestUser, id: string): Promise<BulkUploadDTO> {
    const upload = await this.visible(user, id);
    if (upload.uploadedBy !== user.id) throw new ForbiddenException();
    if ((upload.state !== 'draft' && upload.state !== 'intake') || !upload.storagePath) throw bulkErrors.notDraft();
    const ref: ObjectRef = { bucket: IMPORT_SOURCES_BUCKET, path: upload.storagePath };
    const discarded = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM import_batches WHERE id = ${upload.id}::uuid FOR UPDATE`;
      await lockedReader(tx, user);
      const changed = await tx.importBatch.updateMany({
        where: { id: upload.id, state: upload.state },
        data: { state: 'discarded', storagePath: null },
      });
      if (changed.count === 0) throw bulkErrors.notDraft();
      await this.audit.record(
        user,
        { action: 'delete', entity: 'import_batch', entityId: upload.id, diff: { bulk: { state: { before: upload.state, after: 'discarded' }, fileRemoved: true } } },
        tx,
      );
      await this.intents.enqueueDeletes(tx, [ref], { reason: 'bulk_upload.discard', organisationId: upload.organisationId });
      return tx.importBatch.findUniqueOrThrow({ where: { id: upload.id } });
    });
    // After the commit; the sweeper retries a removal that fails here.
    await this.intents.runNow([ref]);
    return this.toDTO(user, discarded, null, false);
  }

  /** A short-lived download link of the original file, byte for byte, to a reader of the upload. */
  async fileUrl(user: RequestUser, id: string): Promise<EvidenceUrlDTO> {
    const upload = await this.visible(user, id);
    if (!upload.storagePath) throw new NotFoundException(errorBody('import_source_not_retained', 'This import has no source file.'));
    const type = upload.fileFormat as BulkFileType;
    const name = extname(upload.fileName).toLowerCase() === `.${type}` ? upload.fileName : `${upload.fileName}.${type}`;
    try {
      const url = await this.storage.createSignedUrl(IMPORT_SOURCES_BUCKET, upload.storagePath, SIGNED_URL_TTL_SECONDS, name);
      return { url, expiresIn: SIGNED_URL_TTL_SECONDS };
    } catch (error) {
      if (error instanceof StorageObjectMissingError) throw this.sourceMissing(user, upload);
      throw error;
    }
  }

  // ── 9.3 Columns and values ────────────────────────────────────────────────

  /**
   * The column suggested for each field: the column set saved for this exact
   * header sequence when there is one, else an exact known header (never a
   * resemblance, never an empty column, never one column for two fields).
   */
  async columns(user: RequestUser, id: string): Promise<BulkColumnsDTO> {
    const upload = await this.draftOf(user, id);
    const definition = this.definitionOf(upload.category!);
    const read = await this.readStored(upload);
    const saved = await loadSavedChoices(this.prisma, upload.organisationId, definition.category);
    const savedSet = saved.columnSets.get(headerSequenceHash(read.columns));
    const usable = savedSet && this.validColumns(savedSet, read) ? savedSet : null;
    const suggested = suggestBulkColumns(definition, read.columns);
    return {
      uploadId: upload.id,
      columns: read.columns.map((c) => ({ index: c.index, header: c.header, empty: c.empty === true })),
      savedColumnSet: usable !== null,
      fields: definition.fields.map((f) => {
        const fromSaved = usable ? (usable as Record<string, number | null | undefined>)[f.key] : undefined;
        const column = f.kind === 'automatic' ? null : usable ? (fromSaved ?? null) : ((suggested as Record<string, number | null>)[f.key] ?? null);
        return {
          key: f.key,
          kind: f.kind,
          type: f.type,
          fileValue: f.fileValue,
          column,
          source: column === null ? null : usable ? 'saved' : 'known_header',
        };
      }),
    };
  }

  /**
   * Each distinct value of the fields with a list, for the column choice
   * given (nothing stored): a company or unit name settled by equality within
   * the uploader's authority or by a saved answer, else asked with the three
   * most similar entities on top; a product name in the fixed order; a plate
   * or unit number's usage.
   */
  async values(user: RequestUser, id: string, body: BulkValuesRequestDto): Promise<BulkValuesDTO> {
    let upload = await this.draftOf(user, id);
    const { read, columns } = await this.readWithColumns(upload, body.columns);
    const answers = this.answersOf(body);
    const file: FileInput = { rows: read.rows, headers: read.columns, date1904: read.date1904, columns, fileValues: this.fileValuesOf(body), answers };
    // Reading a large file takes a while: the uploader as it stands now, in one
    // snapshot with the companies it is offered (Codex review round 3, F26).
    let judged = await this.prisma.$transaction(async (tx) => this.judge(tx, await currentReader(tx, user), upload, file), { ...SEND_TX, isolationLevel: 'RepeatableRead' });
    // PR2 (item 29): the verdict with the answers given so far. A final,
    // positive count makes an intake a resumable draft (once per promotion); a
    // final zero leaves none — an intake stays unlisted until it expires, a
    // draft this step promoted goes back to an intake (its file kept, so a
    // changed answer promotes the same upload again: never a data loss), and
    // only a draft stored before PR2 — never promoted — that holds nothing
    // (no package, no record: it was never sent) is discarded.
    // Decided on the upload, the uploader and the companies as they stand
    // under its row lock, not as read at the start of this request, and
    // answered from that same reading (PR2 review; Codex review round 2, F15).
    const verdict = verdictOf(judged.eligibility);
    if (verdict) ({ upload, judged } = await this.settleVerdict(user, upload, verdict, file));
    const { reader, context, plan: answered, eligibility, boundaryExclusions } = judged;
    const plan = answers.entities.size + answers.fuels.size + answers.usages.size > 0 ? planRows({ ...context, ...file, answers: NO_ANSWERS }) : answered;
    const mine = authorisedEntities(context.register, context.authorised);
    const pricing = await this.whilePlanStands(user, upload, answered, async () => {
      const dedupeKey = await readDedupeKey(this.prisma, upload.organisationId);
      if (dedupeKey) await this.markRepeats(this.prisma, upload, answered, dedupeKey);
      return this.packages.priceAllocation(reader, answered.rows);
    });
    return {
      eligibility, boundaryExclusions, pricing,
      uploadId: upload.id,
      entities: mine.map(entityOption),
      entityValues: [...plan.entityValues].map(([key, v]) => ({
        key,
        name: v.name,
        rows: v.rows,
        mark: v.decision.mark,
        reason: v.decision.mark === 'unknown' ? v.decision.reason : null,
        target: v.decision.mark === 'saved' || v.decision.mark === 'recognised' ? v.decision.target : null,
        suggestions: v.decision.mark === 'unknown' ? suggestEntities(key, mine) : [],
      })),
      fuelValues: [...plan.fuelValues].map(([key, v]) => ({ key, name: v.name, rows: v.rows, mark: v.mark, answer: v.answer })),
      usageValues: [...plan.usageValues].map(([key, v]) => ({ key, rows: v.rows, roadPlate: v.roadPlate, mark: v.mark, usage: v.usage })),
      allowed: { fuels: [...MOBILE_COMBUSTION_BULK_FUELS], usages: [...MOBILE_COMBUSTION_BULK_USAGES] },
    };
  }

  // ── 9.4 Preview and send ──────────────────────────────────────────────────

  /**
   * What a send would do, storing nothing: rows read, to send and skipped
   * with a reason each, the file total beside the total to send, and the
   * packages (one per entity). A row equal to one already stored is a repeat.
   * `uploadedBefore` notes a file already sent for the organisation and
   * category — a note, never a refusal: only the rows not stored are sent.
   */
  async preview(user: RequestUser, id: string, body: BulkChoicesDto): Promise<BulkPreviewDTO> {
    let upload = await this.draftOf(user, id);
    const { read, columns } = await this.readWithColumns(upload, body.columns);
    const answers = this.answersOf(body);
    const file: FileInput = { rows: read.rows, headers: read.columns, date1904: read.date1904, columns, fileValues: this.fileValuesOf(body), answers };
    // PR2 (item 29): only a final, positive count opens the preview, whatever
    // the client shows; an intake becomes the draft here if the values step
    // did not already make it one — under the upload's row lock and only on
    // the sheet and header row this count was computed on, as at the values
    // step (`bulk_preview_required`, nothing changed, when another tab has
    // switched them since this request read the upload). A draft is judged
    // there too: the preview is of the companies as they stand then.
    const settled = await this.settleVerdict(user, upload, 'positive', file, bulkErrors.notEligible);
    upload = settled.upload;
    const { reader, context, plan, boundaryExclusions } = settled.judged;
    const definition = this.definitionOf(upload.category!);
    const { pricing, uploadedBefore, overlaps } = await this.whilePlanStands(user, upload, plan, async () => {
      // An organisation with no key has stored no keyed row: nothing to repeat.
      const key = await readDedupeKey(this.prisma, upload.organisationId);
      if (key) await this.markRepeats(this.prisma, upload, plan, key);
      return {
        pricing: await this.packages.priceAllocation(reader, plan.rows),
        uploadedBefore: (await this.sentBefore(this.prisma, upload)) !== null,
        overlaps: await this.periodOverlapsOf(definition.category, plan.rows),
      };
    });
    const summary = summarise(plan, answers);
    const labels = context.register.byKey;
    return {
      uploadId: upload.id,
      boundaryExclusions, pricing,
      previewToken: allocationToken(upload.id, read, plan),
      uploadedBefore,
      periodOverlaps: overlaps,
      unit: definition.unit,
      numberFormat: plan.numberFormat ? { format: plan.numberFormat.format, basis: plan.numberFormat.basis } : null,
      rowsRead: summary.rowsRead,
      rowsToSend: summary.rowsToSend,
      rowsSkipped: summary.rowsSkipped,
      rowsUnanswered: summary.rowsUnanswered,
      unanswered: summary.unanswered,
      fileTotal: summary.fileTotal,
      totalToSend: summary.totalToSend,
      byReason: summary.byReason,
      skipped: plan.rows.filter((r) => r.outcome === 'skipped').map((r) => ({ row: r.row, reason: r.reason!, field: r.field })),
      packages: [...summary.groups].map(([entityKey, g]) => ({
        subsidiaryId: g.subsidiaryId,
        locationId: g.locationId,
        name: labels.get(entityKey)?.label ?? '',
        rows: g.rows,
        quantity: g.quantity,
      })),
    };
  }

  /**
   * What the values and the preview read once the file is judged (the prices,
   * the overlap notes), after that judgement's locks are gone: a company that
   * left the uploader's reach since would be answered with what it holds now
   * (Codex review round 4, F33). So the companies the plan names are confirmed
   * when `read` is over, one that failed too (a company deleted meanwhile has
   * no price), not held while it runs. Refused as the next step would be: 403 when the uploader or its category no longer stands,
   * `bulk_upload_outside_selected_company` for a company only the authority
   * root still reaches; `access_changed` for one that left it too.
   */
  private async whilePlanStands<T>(user: RequestUser, upload: ImportBatch, plan: Plan, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } finally {
      await this.assertPlanStands(user, upload, plan);
    }
  }

  /** `whilePlanStands`' confirmation: the uploader and the plan's companies, read at one moment. */
  private async assertPlanStands(user: RequestUser, upload: ImportBatch, plan: Plan): Promise<void> {
    const named = new Set(plan.rows.flatMap((row) => row.subsidiaryId ?? []));
    await this.prisma.$transaction(async (tx) => {
      const reader = await currentReader(tx, user);
      assertMayUpload(reader, upload.category!);
      const authorised = authorisedCompanies(reader, upload.category!, await loadRegister(tx, upload.organisationId));
      const gone = [...named].filter((id) => !authorised.has(id));
      if (gone.length === 0) return;
      const uncovered = await uncoveredCompanies(tx, reader);
      throw gone.some((id) => uncovered.has(id)) ? bulkErrors.outsideSelectedCompany() : new AccessChangedError();
    }, CONFIRM_TX);
  }

  /**
   * The preview's yearly-beside-monthly notes (owner decision 2026-12-01: a
   * note, never a refusal): the rows to send against live records (any status
   * but voided) of the same company, category, fuel, usage and year, and
   * against the file's own rows. Only entities the uploader may write carry a
   * row to send, so the note names nothing outside its authority as judged;
   * `whilePlanStands` confirms it.
   */
  private async periodOverlapsOf(category: string, rows: PlannedRow[]): Promise<BulkPeriodOverlapDTO[]> {
    const slots = overlapSlots(rows);
    if (slots.length === 0) return periodOverlaps(slots, []);
    const pairsByType = new Map<string, { fuel: ManualFuel; usage: FuelUsage }[]>();
    for (const slot of slots) {
      const type = mobileCombustionBulkTarget(slot.fuel, slot.usage)?.activityType;
      if (!type) continue;
      const pairs = pairsByType.get(type) ?? [];
      if (!pairs.some((p) => p.fuel === slot.fuel && p.usage === slot.usage)) pairs.push({ fuel: slot.fuel, usage: slot.usage });
      pairsByType.set(type, pairs);
    }
    const records = await this.prisma.activityRecord.findMany({
      where: {
        category,
        subsidiaryId: { in: [...new Set(slots.map((s) => s.subsidiaryId))] },
        reportingYear: { in: [...new Set(slots.map((s) => s.year))] },
        activityType: { in: [...pairsByType.keys()] },
        reportingPeriod: { in: ['monthly', 'annual'] },
        status: { not: 'voided' },
      },
      select: { subsidiaryId: true, activityType: true, reportingYear: true, reportingPeriod: true },
      distinct: ['subsidiaryId', 'activityType', 'reportingYear', 'reportingPeriod'],
    });
    const existing: ExistingSlot[] = records.flatMap((r) =>
      (pairsByType.get(r.activityType ?? '') ?? []).map((pair) => ({
        subsidiaryId: r.subsidiaryId,
        ...pair,
        year: r.reportingYear,
        kind: r.reportingPeriod as 'monthly' | 'annual',
      })),
    );
    return periodOverlaps(slots, existing);
  }

  /**
   * Sends the upload: the caller re-read (a withdrawn grant counts now), the
   * rows planned again under that authority, every row stored in ONE
   * transaction — to send as `staged` with its keyed digest, the rest
   * `skipped` with the reason — the upload marked `sent`, the choices saved.
   * A row another upload stored meanwhile is a repeat (the live-row index).
   * Refused while a value is unanswered, and — storing nothing — when the same
   * file was sent before and would add no new row (`bulk_file_uploaded_before`;
   * owner decision 2026-12-01, option C). Sends of one file serialise on an
   * advisory lock, so the second of two concurrent sends sees the first's rows.
   */
  async send(user: RequestUser, id: string, body: BulkSendDto): Promise<BulkSendResultDTO> {
    const upload = await this.draftOf(user, id);
    const definition = this.definitionOf(upload.category!);
    const { read, columns } = await this.readWithColumns(upload, body.columns);
    const answers = this.answersOf(body);
    const fileValues = this.fileValuesOf(body);

    const result = await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<Pick<ImportBatch, 'state' | 'sheetName' | 'headerRow'>[]>`
        SELECT state, sheet_name AS "sheetName", header_row AS "headerRow" FROM import_batches WHERE id = ${upload.id}::uuid AND organisation_id = ${upload.organisationId}::uuid FOR UPDATE`;
      // PR2: an intake has no final, positive count yet — not "already sent".
      if (locked?.state === 'intake') throw bulkErrors.notEligible();
      if (locked?.state !== 'draft') throw bulkErrors.notDraft();
      if (locked.sheetName !== upload.sheetName || locked.headerRow !== upload.headerRow) throw bulkErrors.previewRequired();
      // One send of a file at a time per organisation and category: a send of
      // the same file waits here until the other commits, then plans against
      // the rows it stored (read committed: each statement sees them).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.bulk_upload_file'), hashtext(${`${upload.organisationId}|${definition.category}|${upload.sha256}`}))`;
      const sentBefore = await this.sentBefore(tx, upload);
      // The caller as it stands, under its profile's and its organisation
      // membership's share locks (the profile first, as every access write
      // takes them): an access change or an end of this organisation's
      // membership committed before this point is the one the rows are
      // judged by (phase3-round2-foundation), and so is a central reporter's
      // grant of the category.
      const reader = await lockedReader(tx, user, definition.category);
      assertMayUpload(reader, definition.category);

      const context = await this.context(tx, reader, upload);
      const input: PlanInput = { ...context, rows: read.rows, headers: read.columns, date1904: read.date1904, columns, fileValues, answers };
      const plan = planRows(input);
      assertPlanCovered(plan, input, context.uncovered);
      await lockEntryYears(tx, upload.organisationId, plan.rows.flatMap(r => r.outcome === 'send' && r.period ? [r.period.year] : []));
      const boundaryExclusions = await applyBoundaries(tx, upload.organisationId, plan);
      const before = summarise(plan, answers);
      const asked = before.unanswered.entities + before.unanswered.fuels + before.unanswered.usages;
      if (before.rowsUnanswered > 0 && !body.previewToken) throw bulkErrors.valuesUnanswered(Math.max(asked, 1));

      const key = await dedupeKeyInTransaction(tx, this.audit, reader);
      await this.markRepeats(tx, upload, plan, key);
      // The same file sent before that adds no new row: refused, and the
      // transaction rolls back (nothing stored, the draft stays a draft).
      if (sentBefore && plan.rows.every((row) => row.outcome !== 'send')) throw bulkErrors.uploadedBefore();

      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.approval.release_standing'), 0)`;
      const pricing = await this.packages.priceAllocation(reader, plan.rows);
      if (body.previewToken !== allocationToken(upload.id, read, plan)) throw bulkErrors.previewRequired();
      if (pricing.state === 'unavailable') throw bulkErrors.pricingUnavailable();
      if (before.rowsUnanswered > 0) throw bulkErrors.valuesUnanswered(Math.max(asked, 1));

      await tx.importBatch.update({ where: { id: upload.id }, data: { state: 'sent', headerRow: read.headerRow, sheetName: read.sheet.name, totalRows: read.rows.length } });
      await this.insertRows(tx, reader, upload, plan, key);
      const summary = summarise(plan, answers);

      const toSave = choicesToSave(plan, {
        organisationId: upload.organisationId,
        category: definition.category,
        userId: user.id,
        headerHash: headerSequenceHash(read.columns),
        columns,
        register: context.register,
        // Judged on the caller as it stands (`reader`), as the rows are.
        savesRowHidingAnswers: managesSavedChoices(reader, definition.category),
      });
      // What was stored, never what was offered: a key already saved (a header
      // sequence's column set, or an answer another send stored meanwhile) is
      // skipped by the insert and not counted (design D1 of group B).
      const saved = toSave.length
        ? await tx.bulkMapping.createManyAndReturn({ data: toSave, skipDuplicates: true, select: { kind: true } })
        : [];
      const savedChoices = {
        columnSet: saved.some((c) => c.kind === 'column_set'),
        entities: saved.filter((c) => c.kind === 'entity').length,
        values: saved.filter((c) => c.kind === 'value').length,
        usages: saved.filter((c) => c.kind === 'usage').length,
      };

      // Counts and reasons only: never a plate, a name or a cell.
      await this.audit.record(
        reader,
        {
          action: 'bulk_import',
          entity: 'import_batch',
          entityId: upload.id,
          diff: {
            bulk: {
              state: { before: 'draft', after: 'sent' },
              category: definition.category,
              rowsRead: summary.rowsRead,
              rowsStaged: summary.rowsToSend,
              rowsSkipped: summary.rowsSkipped,
              boundaryExclusions,
              skippedByReason: Object.fromEntries(Object.entries(summary.byReason).map(([reason, t]) => [reason, t!.rows])),
              entities: summary.groups.size,
              savedChoices: saved.length,
            },
          },
        },
        tx,
      );
      return { summary, savedChoices, boundaryExclusions };
    }, SEND_TX);

    // The rows are applied whatever follows: their packages are formed next,
    // in bounded steps of their own (task 9.6). A step that stops — its
    // deadline, a refusal, a failure — leaves the rest staged, and
    // `POST /bulk-uploads/:id/packages` resumes it; the send itself has succeeded.
    const groups = await stagedEntityGroups(this.prisma, upload.organisationId, upload.id);
    let formation: BulkSendResultDTO['formation'] = null;
    try {
      formation = await this.packages.formPackages(user, upload.id);
    } catch (error) {
      this.logger.warn(`Bulk upload ${upload.id}: package formation stopped after the send (${error instanceof Error ? error.name : 'Error'}); resumable`);
    }
    return {
      uploadId: upload.id,
      state: 'sent',
      rowsRead: result.summary.rowsRead,
      rowsStaged: result.summary.rowsToSend,
      rowsSkipped: result.summary.rowsSkipped,
      byReason: result.summary.byReason,
      boundaryExclusions: result.boundaryExclusions,
      savedChoices: result.savedChoices,
      groups,
      formation,
    };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private organisationOf(user: RequestUser): string {
    if (!user.organisationId) throw new ForbiddenException();
    return user.organisationId;
  }

  private definitionOf(category: string): BulkCategoryDefinition {
    const definition = bulkDefinitionFor(category);
    if (!definition) throw bulkErrors.categoryClosed(category);
    return definition;
  }

  /**
   * An upload the caller may read: its own, or any of the organisation's for
   * a reader of every import. Another organisation's, and one the caller may
   * not read, answer as unknown.
   */
  private async visible(user: RequestUser, id: string): Promise<ImportBatch> {
    const upload = await this.prisma.importBatch.findFirst({
      where: { id, organisationId: user.organisationId ?? NIL_UUID, source: 'bulk' },
    });
    if (!upload || (upload.uploadedBy !== user.id && !can(user.role, 'import_batch.read_all'))) throw new BulkUploadNotFoundError();
    return upload;
  }

  /**
   * A draft the caller works on: its uploader's, under the membership it was
   * made under (`bulk_upload_other_membership`), still a draft, a category the
   * caller may still enter.
   */
  private async draftOf(user: RequestUser, id: string): Promise<ImportBatch> {
    const upload = await this.visible(user, id);
    if (upload.uploadedBy !== user.id) throw new ForbiddenException();
    assertUploadMembership(user, upload);
    // PR2: an intake is worked on like a draft until it is one or expires.
    if (upload.state !== 'draft' && upload.state !== 'intake') throw bulkErrors.notDraft();
    assertMayUpload(user, this.definitionOf(upload.category!).category);
    return upload;
  }

  /**
   * PR2 (item 29): the values step's final verdict — or the preview's positive
   * one on an intake — applied to the upload, in one transaction under the
   * upload's row lock and on the state read there
   * (PR2 review: never on the state read at the start of the request, which a
   * concurrent values step may have changed). A positive verdict makes an
   * intake the draft (audited once). A final zero leaves no draft: a draft
   * this step promoted (its promotion's audit row says so) is demoted back to
   * an intake — the same id, its file kept, out of the recent list until a
   * positive verdict promotes it again or the intake expiry removes it — and
   * only a legacy draft (stored before PR2, never promoted) that holds no
   * package, record or upload row is retired: its file removed, the row kept
   * as `discarded`. One sent or discarded meanwhile is refused with
   * `bulk_upload_not_draft`, as at the start of the step. Refused with
   * `bulk_preview_required` (nothing changed) when the locked upload's sheet
   * or header row is no longer the one the verdict was computed on. Answers
   * the upload as this request leaves it.
   *
   * The file is judged again under the locks an access change and a company
   * move take (`lockedReader`), whether or not the upload then changes: the
   * wait for its row may outlast the authority the first count was made under.
   * 403 or 404 then, `bulk_upload_outside_selected_company` when a row's
   * company left the selected one, `otherwise` when the verdict itself is
   * another — nothing changed in each. The step answers from this
   * judgement alone, never from the first.
   */
  private async settleVerdict(
    user: RequestUser,
    upload: ImportBatch,
    verdict: Verdict,
    file: FileInput,
    otherwise: () => HttpException = bulkErrors.previewRequired,
  ): Promise<{ upload: ImportBatch; judged: Judged }> {
    const [fresh, judged, removed] = await this.prisma.$transaction(async (tx): Promise<[ImportBatch, Judged, ObjectRef | null]> => {
      const [locked] = await tx.$queryRaw<Pick<ImportBatch, 'state' | 'storagePath' | 'sheetName' | 'headerRow'>[]>`
        SELECT state, storage_path AS "storagePath", sheet_name AS "sheetName", header_row AS "headerRow" FROM import_batches WHERE id = ${upload.id}::uuid AND organisation_id = ${upload.organisationId}::uuid FOR UPDATE`;
      if (locked?.state !== 'draft' && locked?.state !== 'intake') throw bulkErrors.notDraft();
      // The verdict was computed on the sheet and header row this request read
      // at its start; a sheet or header change committed since then makes it
      // a verdict on other rows — nothing changes, as at the send (PR2 review).
      if (locked.sheetName !== upload.sheetName || locked.headerRow !== upload.headerRow) throw bulkErrors.previewRequired();
      const reader = await lockedReader(tx, user, upload.category!);
      assertMayUpload(reader, upload.category!);
      const judged = await this.judge(tx, reader, upload, file);
      if (verdictOf(judged.eligibility) !== verdict) throw otherwise();
      let ref: ObjectRef | null = null;
      if (verdict === 'positive' && locked.state === 'intake') {
        await tx.importBatch.update({ where: { id: upload.id }, data: { state: 'draft' } });
        await this.audit.record(
          user,
          { action: 'update', entity: 'import_batch', entityId: upload.id, diff: { bulk: { state: { before: 'intake', after: 'draft' } } } },
          tx,
        );
      } else if (verdict === 'zero' && locked.state === 'draft') {
        if (await this.wasPromoted(tx, upload)) {
          await tx.importBatch.update({ where: { id: upload.id }, data: { state: 'intake' } });
          await this.audit.record(
            user,
            { action: 'update', entity: 'import_batch', entityId: upload.id, diff: { bulk: { state: { before: 'draft', after: 'intake' }, reason: 'final_zero' } } },
            tx,
          );
        } else if (locked.storagePath) {
          ref = await this.retireEmptyDraft(tx, user, upload, locked.storagePath);
        }
      }
      return [await tx.importBatch.findUniqueOrThrow({ where: { id: upload.id } }), judged, ref];
    }, SEND_TX);
    if (removed) await this.intents.runNow([removed]);
    return { upload: fresh, judged };
  }

  /** Whether an upload was ever promoted from an intake (PR2): its promotion's audit row. */
  private async wasPromoted(db: Pick<Prisma.TransactionClient, 'auditLog'>, upload: ImportBatch): Promise<boolean> {
    const row = await db.auditLog.findFirst({
      where: {
        organisationId: upload.organisationId,
        entity: 'import_batch',
        entityId: upload.id,
        action: 'update',
        diff: { path: ['bulk', 'state', 'after'], equals: 'draft' },
      },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * PR2 (item 29): a draft stored before PR2 (never promoted) whose verdict
   * is a final zero is retired — its file removed, the row kept as `discarded` — only while it
   * holds no package, record or upload row (a draft never sent holds none).
   * Runs inside the caller's transaction, under the upload's row lock; answers
   * the file to remove once it commits, or null when nothing was retired.
   */
  private async retireEmptyDraft(tx: Prisma.TransactionClient, user: RequestUser, upload: ImportBatch, storagePath: string): Promise<ObjectRef | null> {
    const ref: ObjectRef = { bucket: IMPORT_SOURCES_BUCKET, path: storagePath };
    const [held] = await tx.$queryRaw<{ held: boolean }[]>`
      SELECT (EXISTS (SELECT 1 FROM fuel_batches WHERE import_batch_id = ${upload.id}::uuid)
           OR EXISTS (SELECT 1 FROM activity_records WHERE import_batch_id = ${upload.id}::uuid)
           OR EXISTS (SELECT 1 FROM bulk_rows WHERE import_batch_id = ${upload.id}::uuid)) AS held`;
    if (held?.held) return null;
    await tx.importBatch.update({ where: { id: upload.id }, data: { state: 'discarded', storagePath: null } });
    await this.audit.record(
      user,
      { action: 'delete', entity: 'import_batch', entityId: upload.id, diff: { bulk: { state: { before: 'draft', after: 'discarded' }, fileRemoved: true, reason: 'final_zero' } } },
      tx,
    );
    await this.intents.enqueueDeletes(tx, [ref], { reason: 'bulk_upload.discard', organisationId: upload.organisationId });
    return ref;
  }

  /**
   * PR2 (item 29): intakes of the organisation older than `BULK_INTAKE_TTL_MS`
   * are discarded — their files removed through storage intents (the sweeper
   * retries a removal that fails), the rows kept as `discarded`, audited with
   * no actor. Bounded per call; run before a new intake is stored.
   */
  async expireIntakes(organisationId?: string, now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - BULK_INTAKE_TTL_MS);
    // Idle for the whole lifetime: a draft demoted back to an intake (a
    // changed answer left a final zero) is kept a day from its demotion,
    // not from its first upload (security-rls re-review S1).
    const idle = { createdAt: { lt: cutoff }, updatedAt: { lt: cutoff } };
    const stale = await this.prisma.importBatch.findMany({
      where: {
        ...(organisationId ? { organisationId } : {}),
        organisation: { archivedAt: null },
        storagePath: { not: null },
        source: 'bulk',
        state: 'intake',
        ...idle,
      },
      select: { id: true, organisationId: true, storagePath: true },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    let expired = 0;
    for (const s of stale) {
      if (!s.storagePath) continue;
      const ref: ObjectRef = { bucket: IMPORT_SOURCES_BUCKET, path: s.storagePath };
      try {
        const done = await this.prisma.$transaction(async (tx) => {
          // The age is asked again at the discard (PR2 review, N4): a promotion
          // and demotion between the read and here renews `updatedAt`, and that
          // intake — and its file — stays; so does one whose file changed.
          const { count } = await tx.importBatch.updateMany({
            where: { id: s.id, state: 'intake', storagePath: s.storagePath, organisation: { archivedAt: null }, ...idle },
            data: { state: 'discarded', storagePath: null },
          });
          if (count !== 1) return false;
          await this.audit.recordSystem(
            { organisationId: s.organisationId, action: 'delete', entity: 'import_batch', entityId: s.id, diff: { bulk: { state: { before: 'intake', after: 'discarded' }, fileRemoved: true, reason: 'intake_expired' } } },
            tx,
          );
          await this.intents.enqueueDeletes(tx, [ref], { reason: 'bulk_upload.discard', organisationId: s.organisationId });
          return true;
        });
        if (done) {
          expired += 1;
          await this.intents.runNow([ref]);
        }
      } catch (error) {
        this.logger.warn(`Intake expiry failed for ${s.id}: ${(error as Error).name}`);
      }
    }
    return expired;
  }

  /**
   * PR2 (item 29): every organisation's stale intakes are also expired hourly
   * in-process — a final zero's file is removed within a day even when nobody
   * uploads again. Off with the storage sweeper (`STORAGE_SWEEP_INTERVAL_SECONDS=0`).
   */
  onApplicationBootstrap(): void {
    if (process.env.STORAGE_SWEEP_INTERVAL_SECONDS?.trim() === '0') return;
    this.intakeSweep = setInterval(() => {
      this.expireIntakes().catch((error: unknown) => this.logger.error(`Intake expiry failed: ${(error as Error).name}`));
    }, 60 * 60 * 1000);
    this.intakeSweep.unref();
  }

  onModuleDestroy(): void {
    if (this.intakeSweep) clearInterval(this.intakeSweep);
  }

  /** A sent upload of the same file for the organisation and category (the plain sha256 index), or null. */
  private async sentBefore(client: Pick<Prisma.TransactionClient, 'importBatch'>, upload: ImportBatch): Promise<{ id: string } | null> {
    return client.importBatch.findFirst({
      where: { organisationId: upload.organisationId, source: 'bulk', category: upload.category, sha256: upload.sha256, state: 'sent', id: { not: upload.id } },
      select: { id: true },
    });
  }

  /** The stored file read again, with the draft's sheet and header row unless others are given. */
  private async readStored(
    upload: ImportBatch,
    choice: { sheetIndex?: number; headerRow?: number | null } = {},
  ): Promise<BulkFileRead> {
    if (!upload.storagePath) throw bulkErrors.notDraft();
    let buffer: Buffer;
    try {
      buffer = await this.storage.download(IMPORT_SOURCES_BUCKET, upload.storagePath);
    } catch (error) {
      if (error instanceof StorageObjectMissingError) throw this.sourceMissing(null, upload);
      throw error;
    }
    const headerRow = choice.headerRow === undefined ? upload.headerRow : choice.headerRow;
    return readBulkFile(buffer, `source.${upload.fileFormat}`, {
      ...(choice.sheetIndex !== undefined ? { sheetIndex: choice.sheetIndex } : upload.sheetName ? { sheetName: upload.sheetName } : {}),
      ...(headerRow === null || headerRow === undefined ? {} : { headerRow }),
      // The header is found by the category's known names, as on upload.
      knownHeaders: bulkKnownHeaders(upload.category ? bulkDefinitionFor(upload.category) : null),
    });
  }

  private sourceMissing(user: RequestUser | null, upload: ImportBatch): NotFoundException {
    // The row says the file was kept and Storage has no bytes: an integrity
    // incident, reported by id — never the object key.
    this.logger.error(`Bulk upload ${upload.id} has no source object in Storage`);
    captureException(new Error(`Bulk upload ${upload.id} has no source object in Storage`), user ? { userId: user.id } : {});
    return new NotFoundException(
      errorBody('import_source_missing', "This import's source file is missing from storage. The problem has been reported to the administrators."),
    );
  }

  private async readWithColumns(upload: ImportBatch, choice: BulkValuesRequestDto['columns']): Promise<{ read: BulkFileRead; columns: ColumnChoice }> {
    const columns: ColumnChoice = {};
    for (const field of MOBILE_COMBUSTION_COLUMN_FIELDS) {
      const column = choice?.[field];
      if (typeof column === 'number') columns[field] = column;
    }
    const read = await this.readStored(upload);
    if (!this.validColumns(columns, read)) throw bulkErrors.columnsInvalid();
    return { read, columns };
  }

  /** Every chosen column is a column of the file, and no column serves two fields. */
  private validColumns(columns: ColumnChoice, read: BulkFileRead): boolean {
    const present = new Set(read.columns.map((c) => c.index));
    const chosen = Object.values(columns).filter((c): c is number => typeof c === 'number');
    return chosen.every((c) => present.has(c)) && new Set(chosen).size === chosen.length;
  }

  private fileValuesOf(body: BulkValuesRequestDto): FileValues {
    const v = body.fileValues;
    if (!v) return {};
    const out: FileValues = {};
    if (v.entity) out.entity = { entityKey: v.entity.entityKey };
    if (v.plate !== undefined) out.plate = v.plate;
    if (v.fuel !== undefined) out.fuel = v.fuel as ManualFuel;
    if (v.period) {
      const period = bulkFilePeriod(v.period.kind, v.period.year, v.period.month ?? null);
      if (!period) throw bulkErrors.periodInvalid();
      out.period = period;
    }
    return out;
  }

  private answersOf(body: BulkValuesRequestDto): Answers {
    const entities = new Map<string, EntityAnswer>();
    for (const a of body.answers?.entities ?? []) {
      if (a.answer === 'entity') {
        if (!a.entityKey) throw bulkErrors.answerInvalid();
        entities.set(a.key, { entityKey: a.entityKey });
      } else entities.set(a.key, a.answer);
    }
    const fuels = new Map<string, FuelAnswer>();
    for (const a of body.answers?.fuels ?? []) fuels.set(a.key, a.answer as FuelAnswer);
    const usages = new Map<string, FuelUsage>();
    for (const a of body.answers?.usages ?? []) usages.set(a.key, a.usage as FuelUsage);
    return { entities, fuels, usages };
  }

  /**
   * What `reader` may enter of the file, by the companies, the saved choices
   * and the boundaries `client` reads now. Refused when a row is of a company
   * the selected one does not cover, before any count is made: a zero counted
   * under a narrower company would retire the draft. A row stored already is
   * counted, so that it reaches the uploaded-before preview (owner option C).
   */
  private async judge(client: JudgeClient, reader: RequestUser, upload: ImportBatch, file: FileInput): Promise<Judged> {
    const context = await this.context(client, reader, upload);
    const input: PlanInput = { ...context, ...file };
    const plan = planRows(input);
    assertPlanCovered(plan, input, context.uncovered);
    const boundaryExclusions = await applyBoundaries(client, upload.organisationId, plan);
    return { reader, context, plan, boundaryExclusions, eligibility: eligibilityOf(plan, file.answers, context, reader, file.rows.length) };
  }

  /** The register, the authority and the saved choices, read with `client` (the send's transaction). */
  private async context(
    client: Omit<JudgeClient, 'boundaryDeclaration'>,
    user: RequestUser,
    upload: ImportBatch,
  ): Promise<Context> {
    const register = await loadRegister(client, upload.organisationId);
    const authorised = authorisedCompanies(user, upload.category!, register);
    const saved = await loadSavedChoices(client, upload.organisationId, upload.category!);
    const uncovered = await uncoveredEntities(client, user);
    return { register, index: nameIndex(register), authorised, saved, uncovered };
  }

  /** Rows to send whose keyed digest a counted row of the organisation and category already holds. */
  private async markRepeats(client: Pick<Prisma.TransactionClient, '$queryRaw'>, upload: ImportBatch, plan: Plan, key: Buffer): Promise<void> {
    const candidates = new Map<number, string[]>();
    for (const row of plan.rows) {
      if (row.outcome !== 'send') continue;
      const digests = [bulkDigest(key, upload.category!, row.repeatKey!)];
      if (row.legacyRecordKey) digests.push(bulkDigest(key, upload.category!, row.legacyRecordKey));
      candidates.set(row.row, digests);
    }
    const digests = [...new Set([...candidates.values()].flat())];
    const stored = new Set<string>();
    for (let i = 0; i < digests.length; i += CHUNK) {
      const chunk = digests.slice(i, i + CHUNK);
      const rows = await client.$queryRaw<{ dedupe_digest: string }[]>`
        SELECT dedupe_digest FROM bulk_rows
        WHERE organisation_id = ${upload.organisationId}::uuid AND category = ${upload.category}
          AND state IN ('staged', 'packaged') AND dedupe_digest = ANY(${chunk}::text[])`;
      for (const r of rows) stored.add(r.dedupe_digest);
    }
    markStoredRepeats(plan.rows, (row) => candidates.get(row.row)!.some(digest => stored.has(digest)));
  }

  /**
   * Every row read, in chunks: a row to send `staged` with its digest (one
   * another writer stored first invalidates the allocation), the others `skipped` with their reason. A row skipped as out
   * of scope or outside the uploader's access names no entity.
   */
  private async insertRows(tx: Prisma.TransactionClient, user: RequestUser, upload: ImportBatch, plan: Plan, key: Buffer): Promise<void> {
    const records = plan.rows.map((row) => {
      const send = row.outcome === 'send';
      const named = row.reason !== 'out_of_scope' && row.reason !== 'outside_access';
      return {
        row_number: row.row,
        subsidiary_id: named ? row.subsidiaryId : null,
        location_id: named ? row.locationId : null,
        state: send ? 'staged' : 'skipped',
        skip_reason: send ? null : row.reason,
        period_kind: row.period?.kind ?? null,
        year: row.period?.year ?? null,
        month: row.period?.kind === 'monthly' ? row.period.month : null,
        quantity: row.quantity,
        fields: row.fields,
        digest: send ? bulkDigest(key, upload.category!, row.repeatKey!) : null,
      };
    });
    for (let i = 0; i < records.length; i += CHUNK) {
      const chunk = records.slice(i, i + CHUNK);
      const back = await tx.$queryRaw<{ row_number: number }[]>`
        INSERT INTO bulk_rows (id, organisation_id, import_batch_id, category, uploaded_by, row_number, subsidiary_id, location_id,
          state, skip_reason, period_kind, year, month, quantity, fields, dedupe_digest, created_at, updated_at)
        SELECT gen_random_uuid(), ${upload.organisationId}::uuid, ${upload.id}::uuid, ${upload.category}, ${user.id}::uuid,
          r.row_number, r.subsidiary_id, r.location_id, r.state, r.skip_reason, r.period_kind, r.year, r.month,
          r.quantity::numeric, r.fields, r.digest, now(), now()
        FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) AS r(row_number int, subsidiary_id uuid, location_id uuid,
          state text, skip_reason text, period_kind text, year int, month int, quantity text, fields jsonb, digest text)
        ON CONFLICT (organisation_id, category, dedupe_digest) WHERE state IN ('staged', 'packaged') DO NOTHING
        RETURNING row_number`;
      // A concurrent uploader committed a repeat after the preview comparison.
      // Refusing here rolls back every chunk as well as the draft state.
      if (back.length !== chunk.length) throw bulkErrors.previewRequired();
    }
  }

  private toDTO(user: RequestUser, upload: ImportBatch, read: BulkFileRead | null, existingDraft: boolean): BulkUploadDTO {
    return {
      id: upload.id,
      category: upload.category ?? '',
      state: upload.state as BulkUploadDTO['state'],
      fileName: upload.fileName,
      fileType: upload.fileFormat as BulkFileKind,
      sizeBytes: upload.sizeBytes,
      uploadedBy: upload.uploadedBy,
      createdAt: upload.createdAt.toISOString(),
      mine: upload.uploadedBy === user.id,
      file: read && read.headerRow !== null ? fileDTO(read) : null,
      existingDraft,
    };
  }
}

function fileDTO(read: BulkFileRead): BulkUploadFileDTO {
  return {
    sheets: read.sheets.map((s) => ({ name: s.name, index: s.index, worksheet: s.worksheet })),
    sheet: { name: read.sheet.name, index: read.sheet.index, worksheet: read.sheet.worksheet },
    detectedHeaderRow: read.detectedHeaderRow,
    headerRow: read.headerRow!,
    headerCandidates: read.headerCandidates.map((r) => ({ row: r.row, cells: r.cells.map((c) => ({ column: c.column, value: c.value })) })),
    columns: read.columns.map((c) => ({ index: c.index, header: c.header, empty: c.empty === true })),
    dataRows: read.rows.length,
  };
}

