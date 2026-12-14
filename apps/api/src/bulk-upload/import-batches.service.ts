import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ImportBatch } from '@tonyai/db';
import {
  EVIDENCE_REQUIRED_CATEGORIES,
  mayAuthorRecords,
  type BulkSubmitReportDTO,
  type EvidenceUrlDTO,
  type ImportBatchDetailDTO,
  type ImportBatchDTO,
  type ImportBatchRecordRef,
  can,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { trueZero } from '../activity-records/true-zero.sql';
import { recordScopeSql, recordScopeWhere } from '../activity-records/record-scope';
import { actorDisplayName, resolveProfiles } from '../common/resolve-profiles';
import { evidenceReady } from '../activity-records/activity-records.service';
import { PrismaService } from '../prisma/prisma.service';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { StorageObjectMissingError, StorageService } from '../storage/storage.service';
import { IMPORT_SOURCES_BUCKET } from '../storage/buckets';
import { captureException } from '../observability/sentry';
import { downloadName } from '../evidence/file-content';
import { BulkSubmitService } from './bulk-submit.service';

const DEFAULT_LIST_LIMIT = 20;
/** Seconds a source-file download link stays valid — the evidence module's. */
const SIGNED_URL_TTL_SECONDS = 60;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
// Roles that read every batch of their organisation, as they read its
// records: `can(role, 'import_batch.read_all')`. The granted roles see their
// own uploads within their scope.

/**
 * Applied bulk imports: list, read, download the source file, submit the
 * drafts one produced. The rule for who may see a batch is the RLS policy's
 * (`import_batches_select_scoped`), applied here because the API reads as the
 * runtime role (`tonyai_runtime`, LP1-03), which bypasses RLS:
 *
 *   - masterkey, consultant, executive_viewer: every batch of their
 *     organisation;
 *   - data_entry: a batch THEY uploaded, and only while they can still reach
 *     every subsidiary it names — the source file holds every row, refused
 *     ones included, so reading it requires reaching all of them.
 *
 * A batch the caller cannot see is a 404, never a 403: no existence oracle.
 */
@Injectable()
export class ImportBatchesService {
  private readonly logger = new Logger(ImportBatchesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly bulkSubmit: BulkSubmitService,
  ) {}

  async list(user: RequestUser, limit = DEFAULT_LIST_LIMIT): Promise<ImportBatchDTO[]> {
    if (!user.organisationId) return [];
    const organisationReader = can(user.role, 'import_batch.read_all');
    const rows = await this.prisma.importBatch.findMany({
      where: {
        organisationId: user.organisationId,
        // A fuel or bulk upload is not a template import: its rows are read
        // through its batches and packages (`/fuel-batches`, phase3 task 9.8).
        source: 'template',
        ...(organisationReader ? {} : { uploadedBy: user.id }),
      },
      orderBy: { createdAt: 'desc' },
      // A data_entry reader's own batches are filtered by subsidiary below, so
      // read a margin past the limit; the list is a recent-activity view.
      take: organisationReader ? limit : limit * 4,
    });
    const visible = rows.filter((b) => this.canSee(user, b)).slice(0, limit);
    return this.toDtos(user, visible);
  }

  async detail(user: RequestUser, id: string): Promise<ImportBatchDetailDTO> {
    const batch = await this.visibleBatch(user, id);
    const [dto] = await this.toDtos(user, [batch]);
    const records = await this.prisma.activityRecord.findMany({
      // Scoped like every record read (`recordScopeWhere`): an organisation
      // reader sees them all, a standard user who can see the batch only the
      // records of its ticked categories and its own.
      where: { importBatchId: id, AND: [recordScopeWhere(user)] },
      orderBy: [{ reportingYear: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        status: true,
        subsidiaryId: true,
        locationId: true,
        reportingYear: true,
        reportingPeriod: true,
        periodValue: true,
        category: true,
        createdBy: true,
      },
    });
    return { ...dto, records: records as ImportBatchRecordRef[] };
  }

  async sourceUrl(user: RequestUser, id: string): Promise<EvidenceUrlDTO> {
    const batch = await this.visibleBatch(user, id);
    if (!batch.storagePath) {
      throw new NotFoundException(errorBody('import_source_not_retained', 'This import has no source file.'));
    }
    let url: string;
    try {
      url = await this.storage.createSignedUrl(
        IMPORT_SOURCES_BUCKET,
        batch.storagePath,
        SIGNED_URL_TTL_SECONDS,
        // Saved under its own format's extension: a name cut at 255 code
        // points can end in `.html`, and a download is opened by its name.
        downloadName(batch.fileName, batch.fileFormat === 'xlsx' ? XLSX_MIME : 'text/csv'),
      );
    } catch (error) {
      if (!(error instanceof StorageObjectMissingError)) throw error;
      // The row says the file was kept and Storage has no bytes: an integrity
      // incident, reported — `storage:reconcile` lists every such row.
      this.logger.error(
        `Import batch ${batch.id} has no source object in Storage (${IMPORT_SOURCES_BUCKET}/${batch.storagePath})`,
      );
      captureException(new Error(`Import batch ${batch.id} has no source object in Storage`), {
        userId: user.id,
      });
      throw new NotFoundException(
        errorBody(
          'import_source_missing',
          "This import's source file is missing from storage. The problem has been reported to the administrators.",
        ),
      );
    }
    return { url, expiresIn: SIGNED_URL_TTL_SECONDS };
  }

  /**
   * Send for review every draft of this batch the caller authored — a
   * masterkey too, since only the author submits (decision D02). The ids are
   * handed to the ordinary bulk submit,
   * whose pre-flight re-checks role, author, status and tenant for each — the
   * batch only names them. A role that may not submit is refused there, with
   * its audit row, before anything is looked up.
   */
  async submit(user: RequestUser, id: string): Promise<BulkSubmitReportDTO> {
    if (!mayAuthorRecords(user)) {
      // Refused before the batch is looked up, so the refusal says nothing
      // about whether it exists. The id on the audit row is therefore the
      // caller's (uuid-shaped, by the route pipe), not a verified batch.
      return this.bulkSubmit.submitIds(user, [], { batchId: id });
    }
    await this.visibleBatch(user, id);
    // Only drafts that are not waiting for an evidence file: the button said
    // how many would go, and sending the others would only report them back.
    const ids: string[] = [];
    for await (const draft of this.drafts(user, [id])) {
      if (draft.ready) ids.push(draft.id);
    }
    return this.bulkSubmit.submitIds(user, ids, { batchId: id });
  }

  /** Page one batch's drafts for submission without loading files or calculations. */
  private async *drafts(user: RequestUser, batchIds: string[]) {
    const take = 500;
    let after: string | undefined;
    for (;;) {
      const rows = await this.prisma.activityRecord.findMany({
        where: { ...this.submittableWhere(user, batchIds), ...(after ? { id: { gt: after } } : {}) },
        select: { id: true, category: true, activityValue: true, parameters: true,
          _count: { select: { evidenceLinks: true } } },
        orderBy: { id: 'asc' },
        take,
      });
      for (const row of rows) {
        yield { id: row.id, ready: evidenceReady(row, row._count.evidenceLinks) };
      }
      if (rows.length < take) return;
      after = rows[rows.length - 1].id;
    }
  }

  // -- helpers -----------------------------------------------------------------

  private async visibleBatch(user: RequestUser, id: string): Promise<ImportBatch> {
    const batch = await this.prisma.importBatch.findUnique({ where: { id } });
    if (!batch || !this.canSee(user, batch)) {
      throw new ResourceNotFoundError('import_batch_not_found');
    }
    return batch;
  }

  private canSee(user: RequestUser, batch: ImportBatch): boolean {
    if (!user.organisationId || batch.organisationId !== user.organisationId) return false;
    // The template import's endpoints serve template imports only (inc28-fuel-bulk D14).
    if (batch.source !== 'template') return false;
    if (can(user.role, 'import_batch.read_all')) return true;
    const accessible = new Set(user.accessibleSubsidiaryIds);
    return (
      batch.uploadedBy === user.id &&
      // `subsidiary_ids` is a nullable column (Prisma cannot mark a list NOT
      // NULL); the API always writes it, and a null reads as "names nothing",
      // which no data_entry reader may see — the RLS policy's rule.
      (batch.subsidiaryIds ?? []).length > 0 &&
      (batch.subsidiaryIds ?? []).every((sid) => accessible.has(sid))
    );
  }

  /**
   * Drafts the caller could send for review now: their own, whatever the role
   * — only the author submits (decision D02), so counting a colleague's drafts
   * would offer a "Send N" whose N the submit then refuses as `not_author`.
   */
  private submittableWhere(user: RequestUser, batchIds: string[]) {
    return {
      importBatchId: { in: batchIds },
      status: 'draft' as const,
      subsidiaryId: { in: user.accessibleSubsidiaryIds },
      createdBy: user.id,
    };
  }

  private async toDtos(user: RequestUser, batches: ImportBatch[]): Promise<ImportBatchDTO[]> {
    if (batches.length === 0) return [];
    const ids = batches.map((b) => b.id);
    const actors = await resolveProfiles(this.prisma, batches.map((b) => b.uploadedBy));
    // One row per visible batch. Match the author and company restrictions of
    // submittableWhere and the submit gate without transferring draft JSON.
    const counts = mayAuthorRecords(user) ? await this.prisma.$queryRaw<{
      batchId: string; draftCount: number; submittableDraftCount: number;
    }[]>`
      SELECT a.import_batch_id AS "batchId", count(*)::int AS "draftCount",
        count(*) FILTER (WHERE a.category <> ALL(${EVIDENCE_REQUIRED_CATEGORIES}::text[])
          OR EXISTS (SELECT FROM activity_record_evidence e
            WHERE e.activity_record_id = a.id AND e.subsidiary_id = a.subsidiary_id)
          OR ${trueZero})::int AS "submittableDraftCount"
      FROM activity_records a
      JOIN subsidiaries s ON s.id = a.subsidiary_id AND s.organisation_id = ${user.organisationId}::uuid
      WHERE a.import_batch_id = ANY(${ids}::uuid[]) AND a.status = 'draft'
        AND ${recordScopeSql(user, 'a')} AND a.created_by = ${user.id}::uuid
      GROUP BY a.import_batch_id` : [];
    const byBatch = new Map(counts.map(row => [row.batchId, row]));
    return batches.map((b) => ({
      id: b.id,
      fileName: b.fileName,
      fileFormat: b.fileFormat === 'xlsx' ? 'xlsx' : 'csv',
      sizeBytes: b.sizeBytes,
      sha256: b.sha256,
      status: b.status,
      totalRows: b.totalRows,
      acceptedCount: b.acceptedCount,
      rejectedCount: b.rejectedCount,
      subsidiaryIds: b.subsidiaryIds ?? [],
      uploadedBy: b.uploadedBy,
      uploadedByName: actorDisplayName(b.uploadedBy, actors),
      hasSourceFile: b.storagePath !== null,
      draftCount: byBatch.get(b.id)?.draftCount ?? 0,
      submittableDraftCount: byBatch.get(b.id)?.submittableDraftCount ?? 0,
      createdAt: b.createdAt.toISOString(),
      completedAt: b.completedAt ? b.completedAt.toISOString() : null,
    }));
  }
}
