import { lockHandoverWriter } from '../auth/tenant-admin-lock';
import { workOperator } from '../central-reporting/work-operator';
import {
  BadRequestException,
  ConflictException,
  Optional,
  ForbiddenException,
  type HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { errorBody, errorCodeOf, QueryTooBroadError, ResourceNotFoundError } from '../common/api-error';
import { readRuntimeConfig } from '../common/runtime-config';
import { randomUUID } from 'node:crypto';
import { ActivityRecordStatus, Prisma, type ActivityRecord } from '@tonyai/db';
import {
  EVIDENCE_MAX_LINKED_RECORDS,
  type Category,
  type CursorPage,
  type EvidenceDTO,
  type EvidenceDetachDTO,
  type EvidenceSourceDTO,
  type EvidenceSplitDTO,
  type FuelBatchEvidenceUploadDTO,
  type FuelPackagesEvidenceUploadDTO,
  FUEL_BATCH_OPEN_STATUSES,
  type EvidenceLinkRefusal,
  type EvidenceLinkRefusedDTO,
  mayAuthorRecords,
  EDITABLE_RECORD_STATUSES,
  can,
} from '@tonyai/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { StorageObjectMissingError, StorageService, uploadRefusal } from '../storage/storage.service';
import { StorageIntentsService, type ObjectRef } from '../storage/storage-intents.service';
import { EVIDENCE_BUCKET } from '../storage/buckets';
import { captureException } from '../observability/sentry';
import type { RequestUser } from '../auth/auth.types';
import { inRecordScope } from '../activity-records/record-scope';
import { AuditService } from '../audit/audit.service';
import { PeriodLockedError, RecordChangedError, RecordInBatchError } from '../activity-records/errors';
import { lockAuthorAccess } from '../central-reporting/record-entities';
import { fuelBatchScopeWhere } from '../fuel-batches/fuel-batch-scope';
import { isProviderBatch } from '../fuel-batches/provider-batch';
import {
  LIFECYCLE_TX,
  asLostRace,
  changedSince,
  lockActivityRecordRows,
  lockEvidenceRows,
  lockPeriodsShared,
  type PeriodKey,
} from '../activity-records/lifecycle-lock';
import { closedRecordIds, lockKey } from '../activity-records/closed-periods';
import type { CursorPageQueryDto } from '../common/cursor-page-query.dto';
import {
  cursorBinding,
  decodeCursor,
  keysetOrderBy,
  keysetWhere,
  pageLimit,
  toCursorPage,
  type KeysetSort,
} from '../common/keyset-cursor';
import { canonicalUuid } from '../common/parse-uuid-param.pipe';
import { type CheckedEvidenceFile, checkEvidenceFile, downloadName } from './file-content';
import { UploadReadingService, readingSummary, type InvoicePart, type ReadingRow } from '../evidence-assistant/upload-reading';

export { EVIDENCE_BUCKET };
const SIGNED_URL_TTL_SECONDS = 60;

// Mirrors activity-records: who may attach/remove evidence, and while the parent
// record is still editable (evidence is frozen once a record is committed).
// Mirrors activity-records: a consultant does not author records (decision
// 2026-07-30; they review, reject and approve), so manages no evidence.
// The contract's list, as the record edit gate reads it (BUG-R2-03 review).
const EDITABLE_STATUSES = new Set<ActivityRecordStatus>(
  EDITABLE_RECORD_STATUSES.map((status) => ActivityRecordStatus[status]),
);

const ROLE_REFUSAL = 'Your role may not modify evidence';
const RECORD_NOT_FOUND = 'Activity record not found';

/** GET /activity-records/:id/evidence: newest first, the id breaking ties. */
export const EVIDENCE_SORT: KeysetSort = {
  endpoint: 'evidence',
  table: 'evidence',
  name: 'newest',
  keys: [
    { field: 'createdAt', kind: 'timestamp3', direction: 'desc' },
    { field: 'id', kind: 'uuid', direction: 'desc' },
  ],
};

/** Every record a file backs, with what a reviewer needs to judge the link. */
const WITH_LINKED_RECORDS = {
  links: {
    orderBy: [{ linkedAt: 'asc' }, { activityRecordId: 'asc' }],
    select: {
      activityRecord: {
        select: {
          id: true,
          // For the reader's record scope (a standard user's categories).
          subsidiaryId: true,
          createdBy: true,
          category: true,
          reportingYear: true,
          periodValue: true,
          status: true,
          location: { select: { name: true } },
        },
      },
    },
  },
} satisfies Prisma.EvidenceInclude;

type EvidenceWithLinks = Prisma.EvidenceGetPayload<{
  include: typeof WITH_LINKED_RECORDS;
}>;

/** How a record is named in a refusal — the caller picked it from a list showing exactly this. */
function recordLabel(r: ActivityRecord): string {
  return `${r.category} · ${r.periodValue} ${r.reportingYear}`;
}

function periodOf(r: PeriodKey): PeriodKey {
  return {
    subsidiaryId: r.subsidiaryId,
    reportingYear: r.reportingYear,
    reportingPeriod: r.reportingPeriod,
    periodValue: r.periodValue,
  };
}

/** Whether a locked re-read is still the record read before the locks: same subsidiary, same period. */
function sameRead(current: ActivityRecord, seen: ActivityRecord | undefined, subsidiaryId: string): boolean {
  return !!seen && current.subsidiaryId === subsidiaryId && lockKey(current) === lockKey(seen);
}

/**
 * A refusal raised against a LOCKED record (the lifecycle protocol's step 4,
 * `lifecycle-lock.ts`) that the caller's own read did not raise: the record
 * changed in between, so it is a lost race (409) — unless it is the period
 * lock, whose own sentence says what happened.
 */
function lockedRefusal(refusal: HttpException, seen: ActivityRecord | undefined, current: ActivityRecord): HttpException {
  if (refusal instanceof PeriodLockedError) return refusal;
  if (seen && !changedSince(seen, current)) return refusal;
  return new RecordChangedError();
}

/**
 * Evidence files and the records they back.
 *
 * A file belongs to a subsidiary and backs one or more of its records through
 * `activity_record_evidence` (WP8 decision 3a). What follows from that:
 *  - a file is uploaded together with every record it backs — there is no way
 *    to link an existing file later — so a file with no links never gains one
 *    again, and deleting it then is safe;
 *  - taking a file off one record (`detach`) needs only THAT record to be
 *    editable, and deletes the file only when it was the last link — so a
 *    file backing an approved record can never vanish from it through another
 *    record's screen;
 *  - deleting the file outright (`remove`) needs EVERY record it backs to be
 *    editable.
 */
/** Rolls back an attach whose part the batch already holds (inc29 D5): the existing file is the answer. */
class PartAlreadyAttached extends Error {
  constructor(readonly existing: EvidenceWithLinks) {
    super('part already attached');
    this.name = 'PartAlreadyAttached';
  }
}

@Injectable()
export class EvidenceService {
  private readonly logger = new Logger(EvidenceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly intents: StorageIntentsService,
    // inc29-evidence-assistant: reads and splits a batch's PDF; absent, files are stored unread.
    @Optional() private readonly uploadReading?: UploadReadingService,
  ) {}

  private async assertOpenBatchOperator(
    db: Prisma.TransactionClient, user: RequestUser, batch: { id: string; status: string; createdBy: string },
    records: ActivityRecord[], lock = false,
  ): Promise<void> {
    if (batch.createdBy !== user.id && !records.some(r => r.entryParty === 'central_reporter')) {
      throw new ForbiddenException(errorBody('record_author_forbidden', 'Only the package creator can change its files.'));
    }
    for (const record of records) {
      if (!inRecordScope(user, record) || !(await workOperator(db, user, record, lock)).authorised) {
        throw new ForbiddenException(errorBody('record_author_forbidden', 'Only the authorised package operator can change its files.'));
      }
    }
    if (batch.status !== 'draft' && batch.status !== 'rejected') {
      throw new ConflictException(errorBody('fuel_batch_not_open', 'This package is no longer editable.'));
    }
  }

  private readonly limits = readRuntimeConfig();

  private toDTO(e: EvidenceWithLinks): EvidenceDTO {
    return {
      id: e.id,
      subsidiaryId: e.subsidiaryId,
      fileName: e.fileName,
      mimeType: e.mimeType,
      sizeBytes: e.sizeBytes,
      uploadedBy: e.uploadedBy,
      createdAt: e.createdAt.toISOString(),
      ...(e.sourceSha256 !== null && e.sourcePageFrom !== null && e.sourcePageTo !== null
        ? { source: { sha256: e.sourceSha256, pageFrom: e.sourcePageFrom, pageTo: e.sourcePageTo } }
        : {}),
      linkedRecords: e.links.map(({ activityRecord: r }) => ({
        id: r.id,
        // The column is TEXT; the vocabulary is enforced on write, as
        // `ActivityRecordsService.toAuditSnapshot` relies on too.
        category: r.category as Category,
        reportingYear: r.reportingYear,
        periodValue: r.periodValue,
        locationName: r.location?.name ?? null,
        status: r.status,
      })),
    };
  }

  /**
   * The audit trail's picture of a file: its metadata, its content hash (null
   * before LP1-02) and the ids it backs — not the record details.
   */
  private auditSnapshot(e: EvidenceWithLinks) {
    const { linkedRecords, ...file } = this.toDTO(e);
    return { ...file, sha256: e.sha256, recordIds: linkedRecords.map((r) => r.id) };
  }

  /** Load an activity record and enforce tenant isolation (out-of-set → 404). */
  private async loadRecordScoped(
    user: RequestUser,
    recordId: string,
  ): Promise<ActivityRecord> {
    const record = await this.prisma.activityRecord.findUnique({
      where: { id: recordId },
    });
    // The record scope: a standard user reads evidence only through a record
    // of a ticked category, or one it created (INC-2.6 §1, ruling R5).
    if (!record || !inRecordScope(user, record)) {
      throw new ResourceNotFoundError('record_not_found');
    }
    return record;
  }

  /**
   * Load a file through its own subsidiary (out-of-set → 404, the same as a
   * missing id). A standard user reads a file only as the evidence of a
   * record it reads — or one it uploaded itself (an upload not yet linked).
   */
  private async loadEvidenceScoped(
    user: RequestUser,
    id: string,
  ): Promise<EvidenceWithLinks> {
    const evidence = await this.prisma.evidence.findUnique({
      where: { id },
      include: WITH_LINKED_RECORDS,
    });
    if (!evidence || !user.accessibleSubsidiaryIds.includes(evidence.subsidiaryId)) {
      throw new ResourceNotFoundError('evidence_not_found');
    }
    if (
      can(user.role, 'scope.categories') &&
      evidence.uploadedBy !== user.id &&
      !evidence.links.some((l) => inRecordScope(user, l.activityRecord))
    ) {
      throw new ResourceNotFoundError('evidence_not_found');
    }
    return evidence;
  }

  private assertRole(user: RequestUser): void {
    if (!mayAuthorRecords(user)) throw new ForbiddenException(ROLE_REFUSAL);
  }

  /** The ids of `records` whose reporting period is closed — one query for all of them. */
  private lockedRecordIds(
    records: ActivityRecord[],
    client: Pick<Prisma.TransactionClient, 'periodLock'> = this.prisma,
  ): Promise<Set<string>> {
    return closedRecordIds(client, records);
  }

  /**
   * Why this caller may not change the evidence on `record`, or null.
   *
   * The record's author only — `masterkey` included — on a still-editable
   * record, in an open period: the same three rules a record's own edit obeys
   * since BUG-R2-03. Author-only since Decisions 2026-11-12 (option A): with a
   * `masterkey` exception, a `masterkey` could change a colleague's draft's
   * evidence and then approve it, which D01 (`createdBy` only) cannot see.
   * Deleting a whole draft stays author-or-`masterkey` (the record service).
   * The period lock is new here (WP8 PR7): until then a rejected record inside
   * a locked period could still gain or lose a file.
   */
  private async refusalFor(
    user: RequestUser,
    record: ActivityRecord,
    locked: boolean,
    /** The batch whose own step this is: its records are not refused as a batch's. */
    batchStep: string | null = null,
    tx?: Prisma.TransactionClient,
  ): Promise<HttpException | null> {
    // A fuel batch's record takes and loses files through its batch (inc28-fuel-bulk D11).
    if (record.fuelBatchId && record.fuelBatchId !== batchStep) return new RecordInBatchError();
    const operator = await workOperator(tx ?? this.prisma, user, record, !!tx);
    if (!operator.authorised) {
      return new ForbiddenException(
        errorBody('record_author_forbidden', operator.revision === null
          ? 'You may only modify evidence on records you created'
          : 'Only the assigned operator may modify this evidence.'),
      );
    }
    if (!EDITABLE_STATUSES.has(record.status)) {
      return new BadRequestException(
        errorBody(
          'evidence_record_not_editable',
          `Cannot modify evidence on a record in status "${record.status}"`,
          { status: record.status },
        ),
      );
    }
    if (locked) {
      return new PeriodLockedError(
        `Reporting period ${record.periodValue} ${record.reportingYear} is locked — a masterkey must unlock it before its evidence can change.`,
        record,
      );
    }
    return null;
  }

  /** The single-record gate: role, then the record's own refusal as its own status. */
  private async assertCanMutate(
    user: RequestUser,
    record: ActivityRecord,
  ): Promise<void> {
    this.assertRole(user);
    const locked = await this.lockedRecordIds([record]);
    const refusal = await this.refusalFor(user, record, locked.has(record.id));
    if (refusal) throw refusal;
  }

  /**
   * One `CursorPage` of the files backing a record, newest first (LP4-05 PR C).
   * The record is resolved in the caller's scope first — another tenant's is
   * 404, as before. Each file's linked-record list stays complete: it is read
   * up to one past EVIDENCE_MAX_LINKED_RECORDS, and a file over the cap is an
   * integrity failure, never a silently shortened "also backs N records".
   */
  async listPage(user: RequestUser, recordId: string, query: CursorPageQueryDto): Promise<CursorPage<EvidenceDTO>> {
    const limit = pageLimit(query.limit);
    // The record id in the database's spelling, so either spelling of the path binds alike.
    const binding = cursorBinding(EVIDENCE_SORT, { recordId: recordId.toLowerCase() });
    const after = query.cursor !== undefined ? decodeCursor(EVIDENCE_SORT, binding, query.cursor) : null;
    await this.loadRecordScoped(user, recordId);
    const where: Prisma.EvidenceWhereInput = { links: { some: { activityRecordId: recordId } } };
    const rows = await this.prisma.evidence.findMany({
      where: after ? { AND: [where, keysetWhere(EVIDENCE_SORT, after) as Prisma.EvidenceWhereInput] } : where,
      include: { links: { ...WITH_LINKED_RECORDS.links, take: EVIDENCE_MAX_LINKED_RECORDS + 1 } },
      orderBy: keysetOrderBy(EVIDENCE_SORT) as Prisma.EvidenceOrderByWithRelationInput[],
      take: limit + 1,
    });
    if (rows.some((e) => e.links.length > EVIDENCE_MAX_LINKED_RECORDS)) {
      throw new InternalServerErrorException('An evidence file backs more records than the system allows.');
    }
    // The page's whole nested payload is bounded too, by the export budget for
    // evidence links: a page of widely shared files is refused whole, never cut.
    if (rows.slice(0, limit).reduce((n, e) => n + e.links.length, 0) > this.limits.REPORT_EVIDENCE_LINK_LIMIT) {
      throw new QueryTooBroadError();
    }
    // A file may back records the reader does not see (another category):
    // those are left out of its list, never named.
    return toCursorPage(rows, limit, EVIDENCE_SORT, binding, (e) => [e.createdAt, e.id], (e) =>
      this.toDTO({ ...e, links: e.links.filter((l) => inRecordScope(user, l.activityRecord)) }),
    );
  }

  /** `POST /activity-records/:recordId/evidence` — one file for one record, with that record's own refusals. */
  async upload(
    user: RequestUser,
    recordId: string,
    file: Express.Multer.File,
  ): Promise<EvidenceDTO> {
    const record = await this.loadRecordScoped(user, recordId);
    await this.assertCanMutate(user, record);
    const checked = checkEvidenceFile(file);
    return this.store(user, [record], file.buffer, checked);
  }

  /**
   * `POST /evidence` — one file for several records of one subsidiary, all or
   * nothing.
   *
   * Every named record is checked before anything is stored, and one refused
   * record refuses the whole upload, naming each refused record and why: a
   * file that silently backed eight of the ten records the user picked would
   * leave them believing the other two were covered. A record the caller
   * cannot reach is refused with the same sentence as one that does not exist.
   */
  async uploadForRecords(
    user: RequestUser,
    recordIds: string[],
    file: Express.Multer.File,
  ): Promise<EvidenceDTO> {
    this.assertRole(user);
    const ids = [...new Set(recordIds.map((id) => canonicalUuid(id) ?? id))];
    const found = await this.prisma.activityRecord.findMany({
      where: { id: { in: ids }, subsidiaryId: { in: user.accessibleSubsidiaryIds } },
    });
    // A record outside the caller's record scope answers as one that does not exist.
    const byId = new Map(found.filter((r) => inRecordScope(user, r)).map((r) => [r.id, r]));

    const refused: EvidenceLinkRefusal[] = ids
      .filter((id) => !byId.has(id))
      .map((recordId) => ({ recordId, reason: RECORD_NOT_FOUND }));

    const subsidiaries = new Set(found.map((r) => r.subsidiaryId));
    if (refused.length === 0 && subsidiaries.size > 1) {
      throw new BadRequestException(
        errorBody(
          'evidence_records_mixed_subsidiaries',
          'These records belong to more than one subsidiary. One file evidences records of one subsidiary — upload it once per subsidiary.',
        ),
      );
    }

    const locked = await this.lockedRecordIds(found);
    const labels: string[] = refused.map((r) => `${r.recordId} — ${r.reason}`);
    for (const id of ids) {
      const record = byId.get(id);
      if (!record) continue;
      const refusal = await this.refusalFor(user, record, locked.has(id));
      if (!refusal) continue;
      refused.push({ recordId: id, reason: refusal.message });
      labels.push(`${recordLabel(record)} — ${refusal.message}`);
    }
    if (refused.length > 0) {
      const message = `${refused.length} of the ${ids.length} records cannot take this file, so nothing was uploaded: ${labels.join('; ')}`;
      const body: EvidenceLinkRefusedDTO = {
        ...errorBody('evidence_records_refused', message, { refused: refused.length, total: ids.length }),
        code: 'evidence_records_refused',
        message,
        refused,
      };
      throw new BadRequestException(body);
    }

    const checked = checkEvidenceFile(file);
    return this.store(user, ids.map((id) => byId.get(id)!), file.buffer, checked);
  }

  /**
   * `POST /evidence` with `fuelBatchId` (inc28-fuel-bulk D11, C12): one file
   * for every live record of a fuel batch, by its author, while the batch is
   * a draft or returned — under the batch's row lock, audited on the batch.
   */
  async uploadForFuelBatch(user: RequestUser, fuelBatchId: string, file: Express.Multer.File): Promise<FuelBatchEvidenceUploadDTO> {
    this.assertRole(user);
    const batch = await this.prisma.fuelBatch.findFirst({ where: { AND: [{ id: fuelBatchId }, fuelBatchScopeWhere(user)] } });
    if (!batch) throw new ResourceNotFoundError('fuel_batch_not_found');
    const records = await this.liveBatchRecords(batch.id);
    await this.assertOpenBatchOperator(this.prisma, user, batch, records);
    if (records.length === 0) throw new ResourceNotFoundError('fuel_batch_not_found');
    const checked = checkEvidenceFile(file);
    // inc29 (D4, D5): read before anything is stored, with no lock or
    // transaction open; whatever the reader answers, the upload goes on.
    // An upload's package has no invoice to split a file by: stored whole.
    const plan = this.uploadReading && isProviderBatch(batch)
      ? await this.uploadReading.plan(batch, checked.mimeType, file.buffer, checked.sha256)
      : ({ kind: 'whole', reading: null } as const);
    if (plan.kind === 'whole') {
      const stored = await this.storeFile(user, records, file.buffer, checked, { fuelBatchId: batch.id, reading: plan.reading });
      // Said when nothing new was stored (phase3-follow-ups-group-a, D9).
      return stored.reused ? { ...stored.dto, reused: true } : stored.dto;
    }
    // The selected batch's own invoice first; its failure fails the upload as any upload's would.
    const primary = await this.storePart(user, records, batch.id, plan.primary, checked.fileName, plan.sourceSha256);
    // The batch already held the uploaded PDF whole: it keeps that file, which
    // the answer names (no `source`), and it is not reported as receiving a
    // part (review of PR B, second round, P2).
    const keptWhole = primary.source === undefined;
    const split: EvidenceSplitDTO = {
      invoices: plan.invoices,
      attached: keptWhole ? [] : [{ invoiceNo: plan.primary.invoiceNo, fuelBatchId: batch.id }],
      notAttached: [...plan.notAttached],
      failedTargets: [],
    };
    // Every OZK part, the selected invoice's included, to the uploader's other
    // open batches that bear its number (D5 step 3): one stored file each,
    // through the same write path. Only eligible batches the uploader can read
    // are named; one that fails is reported for a retry.
    for (const part of [plan.primary, ...plan.others]) {
      if (part.series !== 'OZK') continue;
      const targets = await this.prisma.fuelBatch.findMany({
        where: {
          AND: [
            fuelBatchScopeWhere(user),
            { source: 'petrol_ofisi', invoiceRef: { equals: part.invoiceNo, mode: 'insensitive' } },
            { createdBy: user.id, status: { in: [...FUEL_BATCH_OPEN_STATUSES] }, id: { not: batch.id } },
          ],
        },
        orderBy: { id: 'asc' },
      });
      let attached = part === plan.primary;
      let failed = false;
      for (const target of targets) {
        try {
          const targetRecords = await this.liveBatchRecords(target.id);
          if (targetRecords.length === 0) continue;
          const stored = await this.storePart(user, targetRecords, target.id, part, checked.fileName, plan.sourceSha256);
          // A batch that already held the uploaded PDF whole keeps it: its invoice
          // is there, but it received no part (review of PR B, third round).
          if (stored.source !== undefined) split.attached.push({ invoiceNo: part.invoiceNo, fuelBatchId: target.id });
          attached = true;
        } catch (error) {
          failed = true;
          this.logger.warn(`Split part not attached to a batch: ${error instanceof Error ? error.name : 'Error'}`);
          split.failedTargets.push({ invoiceNo: part.invoiceNo, fuelBatchId: target.id, reason: 'attachment_failed' });
        }
      }
      if (!attached) split.notAttached.push({ invoiceNo: part.invoiceNo, reason: failed ? 'attachment_failed' : 'no_eligible_batch' });
    }
    // The batch kept the PDF it already held whole: nothing new was stored for it (D9).
    return keptWhole ? { ...primary, split, reused: true } : { ...primary, split };
  }

  /**
   * `POST /evidence` with `fuelBatchIds` — "Tüm paketlere ekle" (phase3 D9;
   * bulk-upload spec "One document can be added to several packages"). An
   * evidence row belongs to one company, so the file is stored once per
   * package, under the package's company, through the one-batch path
   * (`storeFile`, as the split invoice's parts are): each package's approver
   * opens it from that package and is shown nothing of the others.
   *
   * Every package is checked first — readable, open, the caller's, holding
   * live records — and one that is not refuses the whole request, storing
   * nothing. A copy that fails afterwards (its package changed meanwhile) is
   * named in `failed`, the others stay; repeating the request for a PDF
   * already stored whole on a package stores no second copy there.
   */
  async uploadForFuelBatches(user: RequestUser, fuelBatchIds: string[], file: Express.Multer.File): Promise<FuelPackagesEvidenceUploadDTO> {
    this.assertRole(user);
    const ids = [...new Set(fuelBatchIds.map((id) => canonicalUuid(id) ?? id))].sort();
    const batches = await this.prisma.fuelBatch.findMany({ where: { AND: [{ id: { in: ids } }, fuelBatchScopeWhere(user)] }, orderBy: { id: 'asc' } });
    if (batches.length !== ids.length) throw new ResourceNotFoundError('fuel_batch_not_found');
    const records = new Map<string, ActivityRecord[]>();
    for (const batch of batches) {
      const live = await this.liveBatchRecords(batch.id);
      await this.assertOpenBatchOperator(this.prisma, user, batch, live);
      if (live.length === 0) throw new ResourceNotFoundError('fuel_batch_not_found');
      records.set(batch.id, live);
    }
    const checked = checkEvidenceFile(file);
    const out: FuelPackagesEvidenceUploadDTO = { attached: [], failed: [] };
    // Copies this request wrote: a package that already held the file is none.
    let written = 0;
    for (const [i, batch] of batches.entries()) {
      try {
        const { dto, reused } = await this.storeFile(user, records.get(batch.id)!, file.buffer, checked, { fuelBatchId: batch.id });
        if (!reused) written += 1;
        out.attached.push({ fuelBatchId: batch.id, evidenceId: dto.id });
      } catch (error) {
        // Storage's size refusal is the bucket's, the same for every copy
        // (phase3-follow-ups-group-a, D5): one 413 when this request wrote no
        // copy, else the rest named, never the same file tried and logged again.
        if (error instanceof PayloadTooLargeException) {
          if (written === 0) throw error;
          for (const rest of batches.slice(i)) out.failed.push({ fuelBatchId: rest.id, code: 'payload_too_large' });
          break;
        }
        this.logger.warn(`Evidence not attached to a package: ${error instanceof Error ? error.name : 'Error'}`);
        out.failed.push({ fuelBatchId: batch.id, code: errorCodeOf(error) ?? 'unexpected' });
      }
    }
    return out;
  }

  private liveBatchRecords(fuelBatchId: string): Promise<ActivityRecord[]> {
    return this.prisma.activityRecord.findMany({ where: { fuelBatchId, status: { not: 'voided' } }, orderBy: { id: 'asc' } });
  }

  /** One invoice's part on one batch: a file of the batch's company, naming its source (D5 step 2). */
  private async storePart(
    user: RequestUser,
    records: ActivityRecord[],
    fuelBatchId: string,
    part: InvoicePart,
    fileName: string,
    sourceSha256: string,
  ): Promise<EvidenceDTO> {
    const checked: CheckedEvidenceFile = { mimeType: 'application/pdf', fileName, sha256: part.sha256 };
    const source: EvidenceSourceDTO = { sha256: sourceSha256, pageFrom: part.pageFrom, pageTo: part.pageTo };
    return (await this.storeFile(user, records, part.bytes, checked, { fuelBatchId, reading: part.reading, source })).dto;
  }

  /**
   * `DELETE /fuel-batches/:id/evidence/:evidenceId` (D11): the file's links to
   * this batch's records go; a file that still backs another record stays,
   * and one left with no link is deleted, as a record's detach does.
   */
  async detachFromFuelBatch(user: RequestUser, fuelBatchId: string, evidenceId: string): Promise<{ fileDeleted: boolean }> {
    this.assertRole(user);
    const batch = await this.prisma.fuelBatch.findFirst({ where: { AND: [{ id: fuelBatchId }, fuelBatchScopeWhere(user)] } });
    if (!batch) throw new ResourceNotFoundError('fuel_batch_not_found');
    const records = await this.prisma.activityRecord.findMany({ where: { fuelBatchId: batch.id, status: { not: 'voided' } } });
    await this.assertOpenBatchOperator(this.prisma, user, batch, records);
    const ids = records.map((r) => r.id).sort();
    const gone = await this.prisma.$transaction(async (tx) => {
      if (records.some(r => r.entryParty === 'central_reporter')) await lockHandoverWriter(tx, user.organisationId);
      const openBatch = await this.lockOpenBatch(tx, user, batch.id, ids);
      await lockPeriodsShared(tx, records.map(periodOf));
      await this.lockBatchAuthorAccess(tx, user, openBatch);
      await lockActivityRecordRows(tx, ids);
      // Every record's own refusal, as the upload's: a locked period (a draft
      // batch's records may sit in one) keeps its evidence (security review of PR B).
      const current = await tx.activityRecord.findMany({ where: { id: { in: ids } } });
      const locked = await this.lockedRecordIds(current, tx);
      const seen = new Map(records.map((r) => [r.id, r]));
      for (const record of current) {
        const refusal = await this.refusalFor(user, record, locked.has(record.id), batch.id, tx);
        if (refusal) throw lockedRefusal(refusal, seen.get(record.id), record);
      }
      await lockEvidenceRows(tx, [evidenceId]);
      const before = await tx.evidence.findUnique({ where: { id: evidenceId }, include: WITH_LINKED_RECORDS });
      const { count } = await tx.activityRecordEvidence.deleteMany({ where: { evidenceId, activityRecordId: { in: ids } } });
      if (!before || count === 0) throw new ResourceNotFoundError('evidence_not_found');
      const deleted = await this.deleteUnlinkedRows([evidenceId], tx);
      await this.audit.record(
        user,
        { action: deleted.length ? 'delete' : 'detach', entity: 'evidence', entityId: evidenceId, diff: { before: { ...this.auditSnapshot(before), fuelBatchId: batch.id } } },
        tx,
      );
      await this.audit.record(user, { action: 'detach', entity: 'fuel_batch', entityId: batch.id, diff: { evidenceId, records: count } }, tx);
      return deleted;
    }, LIFECYCLE_TX);
    await this.removeBlobs(gone.map((f) => f.storagePath));
    return { fileDeleted: gone.length > 0 };
  }

  /** The batch row locked; still open, still the caller's (its access re-read), still holding exactly the records read. */
  private async lockOpenBatch(
    tx: Prisma.TransactionClient,
    user: RequestUser,
    fuelBatchId: string,
    recordIds: readonly string[],
  ): Promise<{ subsidiaryId: string; category: string }> {
    const [row] = await tx.$queryRaw<Array<{ status: string; created_by: string; subsidiary_id: string; category: string }>>`
      SELECT status, created_by::text, subsidiary_id::text, category FROM fuel_batches WHERE id = ${fuelBatchId}::uuid FOR UPDATE`;
    if (!row) throw new ResourceNotFoundError('fuel_batch_not_found');
    const now = await tx.activityRecord.findMany({ where: { fuelBatchId, status: { not: 'voided' } }, orderBy: { id: 'asc' } });
    await this.assertOpenBatchOperator(tx, user, { id: fuelBatchId, status: row.status, createdBy: row.created_by }, now);
    if (now.map((r) => r.id).join() !== [...recordIds].sort().join()) throw new RecordChangedError();
    return { subsidiaryId: row.subsidiary_id, category: row.category };
  }

  /**
   * The batch author's role and access to the batch's company and category,
   * re-read at the write — after the periods, as the record cores do — so a
   * grant withdrawn while a file was uploading attaches or detaches nothing
   * (D14; WP9 PR B review, P1).
   */
  private async lockBatchAuthorAccess(tx: Prisma.TransactionClient, user: RequestUser, batch: { subsidiaryId: string; category: string }): Promise<void> {
    await lockAuthorAccess(tx, user, batch.subsidiaryId, batch.category, 'edit');
  }

  /**
   * Upload the blob, then write the file row, its links and its audit row in
   * one transaction. The caller has already checked every record; the
   * transaction checks them again under the lifecycle protocol — their
   * periods shared, their rows locked — so a record submitted, or a period
   * locked, while the blob was uploading does not gain the file.
   *
   * Storage is not in that transaction, so the object is named first: an
   * `upload` intent commits before the bytes go up, and the row's transaction
   * adopts (deletes) it. If anything fails before the commit, the intent is
   * abandoned and the object removed — and only then: a transaction that
   * committed although its acknowledgement was lost has already adopted the
   * intent, so its object stays with its row (this method used to delete the
   * bytes of a committed row in that case). A crash anywhere leaves the
   * intent for the sweeper (`StorageIntentsService`).
   */
  private async store(user: RequestUser, records: ActivityRecord[], bytes: Buffer, checked: CheckedEvidenceFile): Promise<EvidenceDTO> {
    return (await this.storeFile(user, records, bytes, checked, {})).dto;
  }

  /**
   * `store()` with a batch upload's extras (inc29-evidence-assistant, D4, D5):
   * the file's first reading, inserted in the same transaction so a file and
   * its reading commit together; a part's source (the uploaded PDF's digest and
   * pages); and idempotence per uploaded PDF on a batch — a batch already
   * holding the same part, or the uploaded PDF itself whole, gains no part of
   * it, and one holding a part cut from a PDF, or that PDF whole, gains no
   * whole copy of it (identical uploads, one split while another found the
   * reader busy, or both busy; review of PR B, two rounds). It is checked before the upload, and again under the batch lock,
   * where a concurrent attach is decided; the staged object goes.
   */
  private async storeFile(
    user: RequestUser,
    records: ActivityRecord[],
    bytes: Buffer,
    checked: CheckedEvidenceFile,
    extra: { fuelBatchId?: string; reading?: ReadingRow | null; source?: EvidenceSourceDTO },
  ): Promise<{ dto: EvidenceDTO; reused: boolean }> {
    const fuelBatchId = extra.fuelBatchId ?? null;
    const subsidiaryId = records[0].subsidiaryId;
    const onRecords = { links: { some: { activityRecordId: { in: records.map((r) => r.id) } } } };
    const sameSource: Prisma.EvidenceWhereInput | null = extra.source
      ? {
          subsidiaryId,
          ...onRecords,
          OR: [
            { sourceSha256: extra.source.sha256, sourcePageFrom: extra.source.pageFrom, sourcePageTo: extra.source.pageTo },
            { sha256: extra.source.sha256, sourceSha256: null },
          ],
        }
      : fuelBatchId !== null && checked.mimeType === 'application/pdf'
        ? // The same PDF stored whole twice — two uploads that both found the
          // reader busy — is one file too (review of PR B, second round, P2).
          // PDFs only, the files the reader splits (D5): a photo or a sheet
          // attached twice is stored twice, as before (fourth round).
          { subsidiaryId, ...onRecords, OR: [{ sourceSha256: checked.sha256 }, { sha256: checked.sha256, sourceSha256: null }] }
        : null;
    if (sameSource) {
      const existing = await this.prisma.evidence.findFirst({ where: sameSource, include: WITH_LINKED_RECORDS });
      if (existing) return { dto: this.toDTO(existing), reused: true };
    }
    // Opaque object key: <subsidiaryId>/<uuid>-<sanitised name>.
    //
    // `\w` is ASCII-only, so Turkish letters collapse to `_` here. That is fine
    // and deliberate: the key is opaque, never displayed, and made unique by the
    // uuid — the user's real name lives in `fileName` and now also rides on the
    // signed URL's download parameter. Transliterating instead would buy nothing
    // and risk collisions. Files uploaded before WP8 PR7 keep their
    // <recordId>/… keys; keys are matched exactly, never parsed.
    const safeName = checked.fileName.replace(/[^\w.-]+/g, '_').slice(0, 120);
    const storagePath = `${subsidiaryId}/${randomUUID()}-${safeName}`;
    const ref: ObjectRef = { bucket: EVIDENCE_BUCKET, path: storagePath };
    const intentId = await this.intents.beginUpload(ref, {
      reason: 'evidence.upload',
      subsidiaryId,
      organisationId: user.organisationId,
    });
    try {
      await this.storage.upload(EVIDENCE_BUCKET, storagePath, bytes, checked.mimeType);
    } catch (error) {
      // Before the row's transaction: no row can own the bytes, even if the
      // sweeper took the intent while they were on their way ("LP3-04 PR D
      // follow-ups" (20)).
      await this.intents.abandonUnadoptedUpload(intentId, ref, { subsidiaryId, organisationId: user.organisationId });
      throw uploadRefusal(error, this.logger);
    }

    const seen = new Map(records.map((r) => [r.id, r]));
    const ids = [...seen.keys()];
    let created: EvidenceWithLinks;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        // The row takes the object over FIRST — refused if the sweeper
        // abandoned it during a slow upload — so whatever fails after this
        // point rolls the adoption back and leaves the intent to abandon:
        // late bytes are never left unnamed (`qa-auditor`, measured).
        await this.intents.adoptUpload(tx, intentId);
        // A batch's file: the batch row first, then periods and records (D9's lock order).
        if (records.some(r => r.entryParty === 'central_reporter')) await lockHandoverWriter(tx, user.organisationId);
        const batchLocked = fuelBatchId !== null ? await this.lockOpenBatch(tx, user, fuelBatchId, ids) : null;
        await lockPeriodsShared(tx, records.map(periodOf));
        if (batchLocked) await this.lockBatchAuthorAccess(tx, user, batchLocked);
        const present = await lockActivityRecordRows(tx, ids);
        if (present.size !== ids.length) throw new ResourceNotFoundError('record_not_found');
        const current = await tx.activityRecord.findMany({ where: { id: { in: ids } } });
        const locked = await this.lockedRecordIds(current, tx);
        for (const record of current) {
          // The period locks above are the ones the records were in when read;
          // a record moved since is guarded by a lock this upload never took.
          if (!sameRead(record, seen.get(record.id), subsidiaryId)) throw new RecordChangedError();
          const refusal = await this.refusalFor(user, record, locked.has(record.id), fuelBatchId, tx);
          if (refusal) throw lockedRefusal(refusal, seen.get(record.id), record);
        }
        // Under the batch lock: a concurrent attach of the same part has committed or not.
        if (sameSource) {
          const existing = await tx.evidence.findFirst({ where: sameSource, include: WITH_LINKED_RECORDS });
          if (existing) throw new PartAlreadyAttached(existing);
        }
        const row = await tx.evidence.create({
          data: {
            subsidiaryId,
            storagePath,
            fileName: checked.fileName,
            mimeType: checked.mimeType,
            sizeBytes: bytes.length,
            sha256: checked.sha256,
            uploadedBy: user.id,
            ...(extra.source
              ? { sourceSha256: extra.source.sha256, sourcePageFrom: extra.source.pageFrom, sourcePageTo: extra.source.pageTo }
              : {}),
          },
        });
        if (extra.reading) {
          await tx.evidenceReading.create({
            data: {
              evidenceId: row.id,
              subsidiaryId,
              readerVersion: extra.reading.readerVersion,
              status: extra.reading.status,
              pageCount: extra.reading.pageCount,
              invoices: extra.reading.invoices as unknown as Prisma.InputJsonValue,
            },
          });
        }
        await tx.activityRecordEvidence.createMany({
          data: records.map((r) => ({
            activityRecordId: r.id,
            evidenceId: row.id,
            subsidiaryId,
            linkedBy: user.id,
          })),
        });
        const stored = await tx.evidence.findUniqueOrThrow({
          where: { id: row.id },
          include: WITH_LINKED_RECORDS,
        });
        await this.audit.record(
          user,
          {
            action: 'create',
            entity: 'evidence',
            entityId: stored.id,
            // The reading's outcome only: what it read (numbers, figures, the
            // buyer) stays in `evidence_readings`, never in the trail (C7, D9).
            diff: {
              after: {
                ...this.auditSnapshot(stored),
                ...(extra.reading ? { reading: readingSummary(extra.reading) } : {}),
              },
            },
          },
          tx,
        );
        if (fuelBatchId !== null) {
          await this.audit.record(
            user,
            { action: 'attach', entity: 'fuel_batch', entityId: fuelBatchId, diff: { evidenceId: stored.id, records: ids.length } },
            tx,
          );
        }
        return stored;
      }, LIFECYCLE_TX);
    } catch (error) {
      await this.intents.abandonUpload(intentId, ref, error, { subsidiaryId, organisationId: user.organisationId });
      if (error instanceof PartAlreadyAttached) return { dto: this.toDTO(error.existing), reused: true };
      // A record deleted between the checks and the link: the link's foreign
      // key refuses it (P2003). That is the same answer as a record that was
      // never there, not a server error.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ResourceNotFoundError('record_not_found');
      }
      throw asLostRace(error);
    }
    return { dto: this.toDTO(created), reused: false };
  }

  async signedUrl(
    user: RequestUser,
    id: string,
  ): Promise<{ url: string; expiresIn: number }> {
    const evidence = await this.loadEvidenceScoped(user, id);
    let url: string;
    try {
      url = await this.storage.createSignedUrl(
        EVIDENCE_BUCKET,
        evidence.storagePath,
        SIGNED_URL_TTL_SECONDS,
        downloadName(evidence.fileName, evidence.mimeType),
      );
    } catch (error) {
      if (!(error instanceof StorageObjectMissingError)) throw error;
      // A row whose bytes are gone: never answered as a server fault, never
      // silent. `storage:reconcile` lists every such row.
      this.logger.error(
        `Evidence ${evidence.id} has no object in Storage (${EVIDENCE_BUCKET}/${evidence.storagePath})`,
      );
      // The key carries a cleaned file name, which can be personal data: the
      // Sentry event names the row, not the key.
      captureException(new Error(`Evidence ${evidence.id} has no object in Storage`), { userId: user.id });
      throw new NotFoundException(
        errorBody(
          'evidence_content_missing',
          "This file's contents are missing from storage. The problem has been reported to the administrators.",
        ),
      );
    }
    return { url, expiresIn: SIGNED_URL_TTL_SECONDS };
  }

  /**
   * `DELETE /activity-records/:recordId/evidence/:evidenceId` — take a file off
   * one record. Only that record has to be editable; the file's other records
   * keep it. When this was the last link the file is deleted, and the audit row
   * says `delete` rather than `detach`.
   */
  async detach(
    user: RequestUser,
    recordId: string,
    evidenceId: string,
  ): Promise<EvidenceDetachDTO> {
    const record = await this.loadRecordScoped(user, recordId);
    await this.assertCanMutate(user, record);
    const evidence = await this.prisma.evidence.findFirst({
      where: { id: evidenceId, links: { some: { activityRecordId: record.id } } },
      include: WITH_LINKED_RECORDS,
    });
    if (!evidence) throw new ResourceNotFoundError('evidence_not_found');

    // The lifecycle protocol: the record's period shared, its row locked, then
    // the file's row. A submit counts this record's files under the same row
    // lock, so a detach either lands first (and the submit counts one file
    // fewer) or waits and then finds the record no longer editable — never a
    // submitted record that lost the file it was counted with (F03). The file
    // lock serialises two detaches of one shared file's last two links, or
    // each would see the other's link still there and neither would delete it.
    let gone: { id: string; storagePath: string }[];
    try {
      gone = await this.prisma.$transaction(async (tx) => {
        if (record.entryParty === 'central_reporter') await lockHandoverWriter(tx, user.organisationId);
        await lockPeriodsShared(tx, [periodOf(record)]);
        if ((await lockActivityRecordRows(tx, [record.id])).size === 0) {
          throw new ResourceNotFoundError('record_not_found');
        }
        const current = await tx.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
        if (lockKey(current) !== lockKey(record)) throw new RecordChangedError();
        const locked = await this.lockedRecordIds([current], tx);
        const refusal = await this.refusalFor(user, current, locked.has(current.id), null, tx);
        if (refusal) throw lockedRefusal(refusal, record, current);
        return this.detachLinksInTx(tx, user, current.id, [evidence.id]);
      }, LIFECYCLE_TX);
    } catch (error) {
      throw asLostRace(error);
    }
    await this.removeBlobs(gone.map((f) => f.storagePath));
    return { evidenceId: evidence.id, recordId: record.id, fileDeleted: gone.length > 0 };
  }

  /**
   * `DELETE /evidence/:id` — delete the file from every record it backs.
   *
   * A file backing one record answers with that record's own refusal (403 not
   * the author, 400 no longer editable, 409 period locked), as it always has.
   * A SHARED file is deleted only while every record it backs is editable by
   * the caller; otherwise 409, naming the records that hold it — the way to
   * take it off the editable ones is `detach`.
   */
  async remove(
    user: RequestUser,
    id: string,
  ): Promise<{ id: string; deleted: true }> {
    const evidence = await this.loadEvidenceScoped(user, id);
    this.assertRole(user);
    const records = await this.prisma.activityRecord.findMany({
      where: { evidenceLinks: { some: { evidenceId: evidence.id } } },
    });
    const locked = await this.lockedRecordIds(records);
    const checked = await Promise.all(records.map(async (r) => ({
      record: r, refusal: await this.refusalFor(user, r, locked.has(r.id)),
    })));
    const refusals = checked
      .filter((x): x is { record: ActivityRecord; refusal: HttpException } => x.refusal !== null);
    if (refusals.length > 0) {
      if (records.length === 1) throw refusals[0].refusal;
      // The decision reads every record the file backs; the answer names only
      // those the caller may see (owner's review: a shared file must not
      // reveal a hidden record's category, period or count).
      const visible = refusals.filter(({ record }) => inRecordScope(user, record));
      const hidden = refusals.length - visible.length;
      const named = visible.map(({ record, refusal }) => `${recordLabel(record)} — ${refusal.message}`);
      if (hidden > 0) named.push('records outside your access');
      throw new ConflictException(
        errorBody(
          'evidence_backs_locked_records',
          `This file also backs records that can no longer change, so it cannot be deleted: ${named.join('; ')}. Remove it from each editable record instead.`,
          { count: visible.length, reach: hidden > 0 ? 'hidden' : 'visible' },
        ),
      );
    }

    // The checks above are an early answer. The lifecycle protocol asks them
    // again with every record the file backs locked — periods shared, then
    // rows, then the file — so a record submitted meanwhile keeps its file
    // and this delete answers 409 (F03: a shared file deleted under a record
    // on its way to approval). A file never gains a record after its upload,
    // so the records read above are every record it can back now.
    //
    // The row, its links, the audit row and a `delete` intent for the blob
    // commit together; the blob goes AFTER the commit — the reverse of this
    // method's old order, which removed the blob first and so could leave a
    // record pointing at bytes that were gone if the row delete then lost a
    // race. A storage failure after the commit leaves the intent, retried by
    // the sweeper until Storage confirms.
    const seen = new Map(records.map((r) => [r.id, r]));
    let file: EvidenceWithLinks;
    try {
      file = await this.prisma.$transaction(async (tx) => {
        if (records.some(r => r.entryParty === 'central_reporter')) await lockHandoverWriter(tx, user.organisationId);
        await lockPeriodsShared(tx, records.map(periodOf));
        await lockActivityRecordRows(tx, [...seen.keys()]);
        // Deleted meanwhile by another request, which audited it.
        if ((await lockEvidenceRows(tx, [evidence.id])).size === 0) {
          throw new ResourceNotFoundError('evidence_not_found');
        }
        const current = await tx.activityRecord.findMany({
          where: { evidenceLinks: { some: { evidenceId: evidence.id } } },
        });
        // A record that is not one read above, or that moved to another period
        // since, is guarded by a lock this delete never took.
        if (current.some((r) => !sameRead(r, seen.get(r.id), evidence.subsidiaryId))) {
          throw new RecordChangedError();
        }
        const locked = await this.lockedRecordIds(current, tx);
        for (const record of current) {
          const refusal = await this.refusalFor(user, record, locked.has(record.id), null, tx);
          if (refusal) throw lockedRefusal(refusal, seen.get(record.id), record);
        }
        const before = await tx.evidence.findUniqueOrThrow({
          where: { id: evidence.id },
          include: WITH_LINKED_RECORDS,
        });
        await tx.evidence.delete({ where: { id: evidence.id } });
        await this.intents.enqueueDeletes(
          tx,
          [{ bucket: EVIDENCE_BUCKET, path: before.storagePath }],
          { reason: 'evidence.delete', subsidiaryId: before.subsidiaryId, organisationId: user.organisationId },
        );
        await this.audit.record(
          user,
          {
            action: 'delete',
            entity: 'evidence',
            entityId: evidence.id,
            diff: { before: this.auditSnapshot(before) },
          },
          tx,
        );
        return before;
      }, LIFECYCLE_TX);
    } catch (error) {
      throw asLostRace(error);
    }
    await this.removeBlobs([file.storagePath]);
    return { id: evidence.id, deleted: true };
  }

  /**
   * Take `fileIds` off one record inside the caller's transaction — the core
   * of `detach`, shared with the record edit that re-files a record
   * (BUG-R2-03). The caller has locked the record's period and row and
   * re-checked that the record is editable; this locks the files (records
   * before files, the protocol's order, in key order), removes each link,
   * deletes the files left with no link, and writes each file's audit row:
   * `delete` when the file went, `detach` when it still backs another record.
   * Returns the deleted files, whose blobs the caller removes after commit.
   *
   * A named file that is not linked to the record — never was, or a
   * concurrent detach got there first — is `evidence_not_found`, and the
   * caller's transaction rolls back with it.
   */
  async detachLinksInTx(
    tx: Prisma.TransactionClient,
    user: RequestUser,
    recordId: string,
    fileIds: string[],
  ): Promise<{ id: string; storagePath: string }[]> {
    const ids = [...new Set(fileIds)].sort();
    if (ids.length === 0) return [];
    await lockEvidenceRows(tx, ids);
    // Each file as it is now, under its lock — the audit row's "before".
    const files: EvidenceWithLinks[] = [];
    for (const fileId of ids) {
      const file = await tx.evidence.findUnique({ where: { id: fileId }, include: WITH_LINKED_RECORDS });
      if (!file) throw new ResourceNotFoundError('evidence_not_found');
      files.push(file);
    }
    for (const file of files) {
      // From here on the DATABASE's ids, never the caller's: the route accepts
      // either case, and an uppercase id once made a deleted file answer
      // `fileDeleted: false` and audit as a `detach` under an id no lookup finds.
      const { count } = await tx.activityRecordEvidence.deleteMany({
        where: { activityRecordId: recordId, evidenceId: file.id },
      });
      // Not linked to this record, or a concurrent detach of the same link got
      // there first: it answers and audits the change; this request changes nothing.
      if (count === 0) throw new ResourceNotFoundError('evidence_not_found');
    }
    const deleted = await this.deleteUnlinkedRows(files.map((f) => f.id), tx);
    const gone = new Set(deleted.map((f) => f.id));
    for (const file of files) {
      await this.audit.record(
        user,
        {
          action: gone.has(file.id) ? 'delete' : 'detach',
          entity: 'evidence',
          entityId: file.id,
          diff: { before: { ...this.auditSnapshot(file), recordId } },
        },
        tx,
      );
    }
    return deleted;
  }

  /**
   * The files linked to a record — read BEFORE the record is deleted, for
   * `deleteUnlinkedRows` after. Takes the caller's transaction: the record delete
   * reads these under its row lock, so an upload cannot link a file in between.
   */
  async fileIdsFor(
    activityRecordId: string,
    client: Pick<Prisma.TransactionClient, 'activityRecordEvidence'> = this.prisma,
  ): Promise<string[]> {
    const links = await client.activityRecordEvidence.findMany({
      where: { activityRecordId },
      select: { evidenceId: true },
    });
    return links.map((l) => l.evidenceId);
  }

  /**
   * Delete the rows of those `evidenceIds` that no record links to any more,
   * through the caller's transaction, record a `delete` intent for each of
   * their blobs in it, and return them — for `removeBlobs` once that
   * transaction has committed.
   *
   * Called after links go — a detach, or a record delete whose links went by
   * cascade — by a caller holding these files' row locks (`lockEvidenceRows`).
   * Nothing can link an existing file (a file is uploaded with every record it
   * backs), and every other unlink takes the same lock, so "no links" read
   * here is final.
   *
   * Rows and intents in the transaction, blobs after it: the rows commit
   * with the change that unlinked them, its audit row and the intents to
   * remove their blobs, or none of it does; a storage failure afterwards
   * leaves the intents, retried by the sweeper.
   */
  async deleteUnlinkedRows(
    evidenceIds: string[],
    tx: Pick<Prisma.TransactionClient, 'evidence' | '$executeRaw'>,
  ): Promise<{ id: string; storagePath: string }[]> {
    if (evidenceIds.length === 0) return [];
    const unlinked = await tx.evidence.findMany({
      where: { id: { in: evidenceIds }, links: { none: {} } },
      select: { id: true, storagePath: true, subsidiaryId: true, subsidiary: { select: { organisationId: true } } },
    });
    if (unlinked.length === 0) return [];
    await tx.evidence.deleteMany({ where: { id: { in: unlinked.map((f) => f.id) } } });
    await this.intents.enqueueDeletes(
      tx,
      unlinked.map((f) => ({ bucket: EVIDENCE_BUCKET, path: f.storagePath })),
      // One subsidiary per file; a record delete's files share its subsidiary.
      {
        reason: 'evidence.unlinked',
        subsidiaryId: unlinked[0].subsidiaryId,
        organisationId: unlinked[0].subsidiary.organisationId,
      },
    );
    return unlinked.map(({ id, storagePath }) => ({ id, storagePath }));
  }

  /**
   * After the commit: remove the blobs whose rows (and `delete` intents)
   * committed. Never throws — the row's change has already happened; a
   * failure leaves the intents to the sweeper.
   */
  async removeBlobs(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.intents.runNow(paths.map((path) => ({ bucket: EVIDENCE_BUCKET, path })));
  }
}
