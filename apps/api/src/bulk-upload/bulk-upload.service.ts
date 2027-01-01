import { CategoryOutsideBoundaryError } from '../inventory-boundary/entry-eligibility';
import { WorkDeadline, withParserDeadline } from '../common/work-deadline';
import { readRuntimeConfig } from '../common/runtime-config';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import { ActivityRecordStatus } from '@tonyai/db';
import {
  BULK_UPLOAD_ALLOWED_EXTENSIONS,
  BULK_UPLOAD_COLUMNS,
  ELECTRICITY_SUPPLIER_KEY,
  RECORD_INVOICE_NO_KEY,
  RECORD_INVOICE_NO_MAX_LENGTH,
  RECORD_SUPPLIER_KEY,
  RECORD_SUPPLIER_MAX_LENGTH,
  BULK_UPLOAD_MAX_ROWS,
  BULK_UPLOAD_MAX_SIZE_BYTES,
  BULK_UPLOAD_MESSAGE_MAX_LENGTH,
  CATEGORIES,
  EQUIPMENT_TYPES,
  canonicalPeriodValue,
  isCalculated,
  needsEvidenceBeforeSubmit,
  type ActivityCalculationSnapshot,
  type BulkImportAuditDiff,
  type BulkUploadAcceptedRow,
  type BulkUploadErrorCode,
  type BulkUploadColumn,
  type Category,
  type ReportingPeriod,
  type BulkUploadReportDTO,
  type BulkUploadRowIssue,
  type RecordParameters,
  isCeilingFlag,
  varianceBasisOf,
  isRecordActivityTypeAllowed,
  mayAuthorRecords,
  recordActivityTypesFor,
  type ApiErrorParams,
} from '@tonyai/shared-types';
import {
  ActivityRecordsService,
} from '../activity-records/activity-records.service';
import {
  CreateRoleRefusedError,
  ActivityTypeSlotConflictError,
  DuplicateActivityRecordError,
  PeriodLockedError,
  EntityClosedToDataEntryError,
  SLOT_HOLDS_TYPED_MESSAGE,
  SLOT_HOLDS_UNTYPED_MESSAGE,
} from '../activity-records/errors';
import { FactorLibraryConflictError, NoEmissionFactorError } from '../calculations/errors';
import { storedUnit } from '../calculations/storable-unit';
import { CreateActivityRecordDto } from '../activity-records/dto/create-activity-record.dto';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import { assertCategoryGranted, CategoryNotGrantedError } from '../activity-records/record-scope';
import { SingleEntryPeriodConflictError } from '../central-reporting/central-reporting-errors';
import { BatchFailureLog } from '../common/batch-failure-log';
import { quoteCallerText, sanitiseCallerText } from '../common/caller-text';
import { isFormulaLead } from '../common/csv-cell';
import { canonicalUuid } from '../common/parse-uuid-param.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { HOLDS_RECORDS_WHERE } from '../subsidiaries/reporting-set';
import { StorageService } from '../storage/storage.service';
import { StorageIntentsService, type ObjectRef } from '../storage/storage-intents.service';
import { IMPORT_SOURCES_BUCKET } from '../storage/buckets';
import { BulkUploadOptionsDto } from './dto/bulk-upload-options.dto';
import { InaccessibleEntityError } from './errors';
import { errorBody, QueryTooBroadError } from '../common/api-error';
import { failureCode } from '../common/coded-validation.pipe';
import {
  extensionOf,
  isCommaFigure,
  parseRows,
  strictNumber,
  type ParsedRow,
} from './parse-rows';
import { equipmentOf, gasParametersOf, groupEquipmentLines, type CellIssue, type RecordRow } from './record-inputs';
import { buildTemplateWorkbook } from './template-workbook';

/**
 * The options `main.ts` installs on the global ValidationPipe. Reproduced
 * because that pipe does not run inside a loop.
 *
 * Defence in depth: `mapRow` builds the object from a fixed key list and the
 * header check refuses an unrecognised column, so no unknown field reaches
 * here today — these options keep that true if `mapRow` ever passes cells
 * through. Untested on purpose; nothing can reach the branch.
 */
const PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true } as const;

/** The coded DTO constraints a row reports under their own code (LP4-04). */
const ROW_CODED_CONSTRAINTS = ['activity_value_too_large'] as const satisfies readonly BulkUploadErrorCode[];

/**
 * NUL rather than a printable separator, so that no value can contain the
 * separator and make one row's key collide with another's.
 *
 * A collision is not constructible today — four segments are closed
 * vocabularies, `subsidiaryId` passed the access check, and a `locationId`
 * that is not an id is refused by its row's DTO — so this is untested on
 * purpose. It keeps the property true if a free-text segment is ever added.
 */
const KEY_SEPARATOR = '\u0000';

/**
 * What the stored records hold, read once before the loop: their full keys
 * (the unique index's seven columns), and which slots — the six columns the
 * database's slot-kind rule locks on — hold typed records and which an untyped
 * one (TA002: a slot holds typed records or one untyped record, never both).
 */
interface StoredSlots {
  keys: Set<string>;
  typed: Set<string>;
  untyped: Set<string>;
}

/** A slot as the database stores it: the slot-kind rule's six columns. */
interface ClaimedSlot {
  subsidiaryId: string;
  locationId: string | null;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
  category: Category;
}

/**
 * How many stored records the slot check reads at most: a file claims at most
 * `BULK_UPLOAD_MAX_ROWS` slots, and through the API a slot holds one record
 * per activity type of its category (twelve refrigerants today) or one untyped
 * record — derived, so a longer list in the contract raises it. Past it the
 * file is refused, never checked in part.
 */
const STORED_RECORDS_CAP =
  BULK_UPLOAD_MAX_ROWS * (Math.max(...CATEGORIES.map((c) => recordActivityTypesFor(c).length)) + 1);

/** `a, b or c` — how a refusal lists the accepted values. */
function orList(values: readonly string[]): string {
  return values.length < 2
    ? values.join('')
    : `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]}`;
}

const COLUMN_NAMES = new Set<string>(BULK_UPLOAD_COLUMNS);

/**
 * How many entities the template's reference sheet will list, per table.
 *
 * Not a product rule — a bound on one synchronous request. Generous enough
 * that no realistic tenant meets it (the largest measured was 10,200 rows at
 * 274 KB), small enough that the route's own throttle (see
 * `bulk-upload.controller.ts`) cannot pin a replica with it.
 */
const TEMPLATE_ENTITY_LIMIT = 5000;

/** The private bucket an applied import's source file is kept in. */
export { IMPORT_SOURCES_BUCKET };

/**
 * How much of the caller's own text one audit row keeps. A refusal is quoted
 * so that the longest sentence it can build still fits `AUDIT_REASON_MAX_LENGTH`
 * (the bounds are in `parse-rows.ts`): a row cut here would store half a marker.
 */
const AUDIT_FILE_NAME_MAX_LENGTH = 255;
export const AUDIT_REASON_MAX_LENGTH = 500;

@Injectable()
export class BulkUploadService {
  private readonly logger = new Logger(BulkUploadService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly records: ActivityRecordsService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly intents: StorageIntentsService,
  ) {}

  /**
   * Import a CSV/XLSX of historical activity data.
   *
   * Synchronous and row-by-row through `ActivityRecordsService`, never a bulk
   * upsert: each row needs its own factor snapshot (immutable, and the reason
   * a historic figure can be reproduced years later), its own lifecycle gates
   * and its own audit row. A `createMany` would have none of those.
   *
   * **No transaction spans the batch**, deliberately — one could not, at this
   * row count — so a failure at row 400 leaves rows 1-399 written. That is why
   * the report lists accepted rows individually rather than counting them: a
   * partial import the caller cannot enumerate is a data-integrity incident.
   */
  async import(
    user: RequestUser,
    file: Express.Multer.File | undefined,
    options: BulkUploadOptionsDto,
  ): Promise<BulkUploadReportDTO> {
    const deadline = new WorkDeadline(readRuntimeConfig().BULK_DEADLINE_MS);
    const { dryRun } = options;
    // The DTO is what makes this a boolean over HTTP; this is what makes the
    // service refuse rather than guess for any other caller. The loop writes
    // records whenever `dryRun` is not truthy, so `''`, `0`, `null` or
    // `undefined` reaching it would mean an import nobody asked for.
    if (typeof dryRun !== 'boolean') {
      throw new BadRequestException('dryRun must be true or false.');
    }
    // Every refusal below this line is audited before it is thrown. The
    // batch row used to be written only after the loop, which meant the one
    // event most worth keeping — a user uploading a file naming another
    // tenant's subsidiaries, or a role that may not author records trying to
    // — left NO trace at all on an append-only compliance trail.
    const { rows, namedSubsidiaryIds } = await this.auditedRefusal(user, file, dryRun, async () => {
      // The role FIRST, before the file is parsed: enforced only inside the
      // loop, its 403 escaped the audited pre-flight, and a file whose every
      // row failed validation never reached it and got a 200 report back.
      // (Multer has already buffered the upload; its 413 fires before this.)
      this.assertMayImport(user);
      this.assertAcceptableFile(file);
      this.assertHasOrganisation(user);
      const upload = file as Express.Multer.File;
      const parsed = await withParserDeadline(() => parseRows(upload.buffer, upload.originalname));
      if (parsed.length === 0) {
        throw new BadRequestException(errorBody('bulk_no_rows', 'The file has no data rows.'));
      }
      // The row cap is `parseRows`'s: it counts populated rows and throws
      // before this line, so a second check here could never fire.
      const named = await this.assertEveryEntityAccessible(
        user.accessibleSubsidiaryIds,
        parsed,
      );
      return { rows: parsed, namedSubsidiaryIds: named };
    });
    const upload = file as Express.Multer.File;
    // A refrigerant's equipment lines become its one record (D7) before any
    // row is processed, so the duplicate check and the counts see records.
    const records = groupEquipmentLines(rows);

    const storedSlots = await this.loadStoredSlots(user, records);
    // The caller's companies that are closed to data entry (a sector group, an
    // associate): a row naming one is refused for that reason, before any slot
    // check — a repeat of it is not a `duplicate_in_file` (inc26-group-tree;
    // owner's fourth review of WP7, P2). The record path refuses it again, as
    // the single entry does.
    const closedIds = new Set(
      user.accessibleSubsidiaryIds.length === 0
        ? []
        : (await this.prisma.subsidiary.findMany({
            where: { id: { in: user.accessibleSubsidiaryIds }, NOT: HOLDS_RECORDS_WHERE },
            select: { id: true },
          })).map((r) => r.id),
    );
    // The named companies' organisation, read AFTER the slots and the closed
    // set (owner's fourth review of WP8, P2): a company moved to another
    // organisation since the request was authorised — before those reads, as
    // this later read shows — answers its rows as unknown, never with that
    // organisation's stored slots or closed state. A move after those reads
    // left them describing this organisation's data; the record path then
    // refuses the write.
    const movedIds = new Set(namedSubsidiaryIds);
    if (namedSubsidiaryIds.length > 0) {
      for (const company of await this.prisma.subsidiary.findMany({
        where: { id: { in: namedSubsidiaryIds } },
        select: { id: true, organisationId: true },
      })) {
        if (company.organisationId === user.organisationId) movedIds.delete(company.id);
      }
    }
    // An APPLY gets a batch, created BEFORE the loop so every record can carry
    // its id. A dry run gets none: it must provably write nothing.
    const batchId = dryRun
      ? null
      : await this.openBatch(user, upload, records.length, namedSubsidiaryIds);
    const seenInFile = new Set<string>();
    const accepted: BulkUploadAcceptedRow[] = [];
    const errors: BulkUploadRowIssue[] = [];
    const warnings: BulkUploadRowIssue[] = [];
    // Batch-scoped, never a field: see `BatchFailureLog`. It is what keeps the
    // unexpected branch to one log line per import instead of one per row.
    const unexpected = new BatchFailureLog('row');
    let notProcessedCount = 0;

    // The loop is wrapped so the batch's log line is written even when it
    // rethrows. The backstop below fires only while `accepted.length === 0`,
    // which is exactly the state a run of unexpected failures leaves behind —
    // so flushing on the way out rather than in a `finally` would drop the
    // incident most worth keeping, and silently.
    try {
      for (const parsed of records) {
        if (deadline.expired) {
          notProcessedCount += 1;
          errors.push({ row: parsed.row, column: null, code: 'not_processed_deadline', message: 'This row was not started before the deadline.' });
          this.nameEveryLine(parsed, errors, errors.length - 1);
          continue;
        }
        const refusedBefore = errors.length;
        try {
          await this.processRow(
            user,
            parsed,
            { dryRun, seenInFile, storedSlots, batchId, closedIds, movedIds },
            { accepted, errors, warnings },
          );
        } catch (error) {
          // A backstop now, not the gate: the role is refused in the audited
          // pre-flight above. One 403 beats a thousand identical "forbidden"
          // rows — but only while nothing has been accepted. After that it
          // would throw away the report of a partial import (no transaction
          // spans the batch) and skip the batch audit row below, so it is
          // reported on its own row like any other refusal.
          if (error instanceof CreateRoleRefusedError && accepted.length === 0) {
            throw error;
          }
          errors.push(this.toIssue(parsed.row, error, unexpected));
        } finally {
          // A record of several lines is written whole or not at all: its
          // refusal, on whichever line, says so for the rest.
          this.nameEveryLine(parsed, errors, refusedBefore);
        }
      }
    } catch (error) {
      // The loop aborted (the role backstop): the batch says so rather than
      // staying `processing`. Records it did create are still linked to it.
      if (batchId) {
        await this.closeBatch(batchId, 'failed', accepted.length, errors.length);
      }
      throw error;
    } finally {
      // ONE line for the whole import, and only when something was unexpected.
      const failures = unexpected.entry();
      if (failures) {
        this.logger.error(`bulk import: ${failures.message}`, failures.trace);
      }
    }
    const completion = notProcessedCount ? 'deadline_exceeded' : 'completed';
    const rejectedCount = errors.length - notProcessedCount;
    // Preserve the full settled response even if the database stays unavailable.
    // A finalization outage is logged; it is never represented as persisted success.
    try {
      await this.audit.finalize(user, {
        action: 'bulk_import',
        ...(batchId ? { entity: 'import_batch' as const, entityId: batchId }
          : { entity: 'activity_record' as const, entityId: null }),
        diff: this.batchDiff(upload, dryRun, {
          totalRows: records.length, acceptedCount: accepted.length, rejectedCount,
          completion, notProcessedCount, ...(batchId ? { batchId } : {}),
        }),
      }, batchId ? (tx) => tx.importBatch.update({
        where: { id: batchId },
        data: { status: notProcessedCount ? 'failed' : 'completed', acceptedCount: accepted.length,
          rejectedCount, completedAt: new Date() },
      }) : undefined);
    } catch (error) {
      this.logger.error(`bulk import finalization failed; persisted completion is unknown ${JSON.stringify({
        batchId, totalRows: records.length, acceptedCount: accepted.length, rejectedCount, notProcessedCount,
      })}`,
        error instanceof Error ? error.stack : String(error));
    }

    return {
      completion,
      dryRun,
      fileName: this.shownFileName(upload),
      sizeBytes: upload.size,
      totalRows: records.length,
      accepted,
      errors: errors.map((issue) => this.bounded(issue)),
      warnings: warnings.map((issue) => this.bounded(issue)),
      batchId,
    };
  }

  /**
   * The downloadable import template, built for what THIS caller can reach.
   *
   * Tenant-scoped like everything else: the reference sheet lists the
   * subsidiaries in `accessibleSubsidiaryIds` and their locations, and nothing
   * else — the template is how a user learns which entity ids exist, so
   * building it from an unscoped query would hand one tenant another's
   * register.
   *
   * No role gate. Downloading it writes nothing and discloses nothing a
   * `GET /subsidiaries` does not already return to every role — verified field
   * by field: both of those endpoints return a strict superset, and neither
   * carries a role gate.
   *
   * The `select` below is the load-bearing part of that claim. It deliberately
   * omits every personal-data column the two entities carry —
   * `designatedPerson`, `contactEmail`, `contactPhone`, `authorizedPerson`,
   * `address` — because this artifact is a file people email around, and
   * `audit_log` is not where a KVKK/GDPR erasure request can reach it. Adding
   * a reporting contact here for convenience would silently reclassify the
   * download; if that ever happens, this route needs a role gate and an audit
   * row, in the class `reports/` already sits in.
   */
  async template(user: RequestUser): Promise<Buffer> {
    const [subsidiaries, locations] = await Promise.all([
      // Only nodes that hold records (inc26-group-tree): never a sector group
      // or an associate, nor an associate's facilities — `holdsRecords` as a
      // query.
      this.prisma.subsidiary.findMany({
        where: { id: { in: user.accessibleSubsidiaryIds }, ...HOLDS_RECORDS_WHERE },
        select: {
          id: true,
          legalName: true,
          tradingName: true,
          geographyCode: true,
        },
        orderBy: { legalName: 'asc' },
        take: TEMPLATE_ENTITY_LIMIT,
      }),
      this.prisma.location.findMany({
        where: { subsidiaryId: { in: user.accessibleSubsidiaryIds }, subsidiary: HOLDS_RECORDS_WHERE },
        select: {
          id: true,
          subsidiaryId: true,
          name: true,
          geographyCode: true,
        },
        orderBy: { name: 'asc' },
        // Bounded: measured at 10,000 locations the build is 169 ms and 46 MB,
        // and this route is throttled per user (see the controller). The cap keeps the worst
        // case off a shared replica; the sheet says when it has bitten, which
        // is the part that must never be silent — a register that quietly
        // omits a site is worse than one that admits it is truncated.
        take: TEMPLATE_ENTITY_LIMIT,
      }),
    ]);
    return buildTemplateWorkbook({
      subsidiaries,
      locations,
      truncated:
        subsidiaries.length === TEMPLATE_ENTITY_LIMIT ||
        locations.length === TEMPLATE_ENTITY_LIMIT,
    }, this.records.gasRule);
  }

  // -- one row ---------------------------------------------------------------

  private async processRow(
    user: RequestUser,
    parsed: RecordRow,
    context: {
      dryRun: boolean;
      seenInFile: Set<string>;
      storedSlots: StoredSlots;
      batchId: string | null;
      closedIds: ReadonlySet<string>;
      movedIds: ReadonlySet<string>;
    },
    out: {
      accepted: BulkUploadAcceptedRow[];
      errors: BulkUploadRowIssue[];
      warnings: BulkUploadRowIssue[];
    },
  ): Promise<void> {
    const { row, cells } = parsed;
    // A row's warnings are published only together with the row itself: they
    // describe a row that is, or would be, imported — which is what the
    // contract's warning codes already say they are. Pushed eagerly, a refused
    // row carried "needs an evidence file before it can be submitted", and the
    // verdict told a user importing one row of ten that five rows needed
    // attention (measured).
    const rowWarnings: BulkUploadRowIssue[] = [];

    // FLAG, never neutralise and never refuse. Prefixing an apostrophe on the
    // way IN would store it, re-neutralise it on the next export and corrupt
    // the user's text permanently; refusing would reject "-15% after a line
    // shutdown", which leads with `-` and is an ordinary variance reason.
    // There is no rendering context on ingest, so the value is inert here.
    if (isFormulaLead(cells.varianceReason ?? '')) {
      rowWarnings.push({
        row,
        column: 'varianceReason',
        code: 'formula_lead',
        message:
          'This reason starts with a character a spreadsheet reads as a formula. It is stored exactly as written and neutralised on export.',
      });
    }

    const mapped = this.mapRow(parsed);
    if ('issue' in mapped) {
      out.errors.push({ row, ...mapped.issue });
      return;
    }

    const dto = plainToInstance(CreateActivityRecordDto, mapped.dto);
    const failures = validateSync(dto as object, PIPE_OPTIONS);
    if (failures.length > 0) {
      const first = failures[0];
      out.errors.push({
        row,
        column: this.asColumn(first.property),
        // Its own code only as the record API answers it: the row's one
        // failure. With two, the code would follow class-validator's order.
        code: failures.length === 1 ? this.rowCodeOf(first) : 'invalid',
        message:
          Object.values(first.constraints ?? {})[0] ??
          `${first.property} is not valid.`,
      });
      return;
    }

    // A typed category (Fuel, Mobile Combustion, Refrigerants) names its fuel
    // or gas in the activityType column (LP4-02, decision (b) of 2026-10-04);
    // any other category leaves it blank. Refused HERE, on the column, before
    // the duplicate check — which would otherwise answer for such a row
    // ("edit the existing record") about a row that could never be written —
    // and before the slot key, which a misnamed type must not claim.
    const activityType = dto.activityType ?? null;
    const types = recordActivityTypesFor(dto.category).map((t) => t.value);
    if (types.length > 0 && activityType === null) {
      out.errors.push({
        row,
        column: this.asColumn('activityType'),
        code: 'invalid',
        message:
          `A ${dto.category} record must name its activity type in the activityType column ` +
          `(download the current template if the file has none): ${orList(types)}.`,
      });
      return;
    }
    if (!isRecordActivityTypeAllowed(dto.category, activityType)) {
      out.errors.push({
        row,
        column: this.asColumn('activityType'),
        code: 'invalid',
        message:
          `"${quoteCallerText(activityType ?? '')}" is not an activity type of ${dto.category}. ` +
          (types.length > 0
            ? `Use one of: ${orList(types)}.`
            : `Leave the activityType column blank for ${dto.category}.`),
      });
      return;
    }

    // A standard user's row outside its categories is refused BEFORE the slot
    // checks: answering `duplicate_existing` for it would tell the user, slot
    // by slot, whether a record of a category it may not see exists (INC-2.6
    // §1, ruling R5). The same refusal `previewCreate` raises; a company the
    // caller cannot see is left to that path's own `not_found`.
    if (user.accessibleSubsidiaryIds.includes(dto.subsidiaryId)) {
      try {
        assertCategoryGranted(user, dto.subsidiaryId, dto.category);
      } catch (error) {
        if (!(error instanceof CategoryNotGrantedError)) throw error;
        out.errors.push({ row, column: 'category', code: 'category_not_granted', message: error.message });
        return;
      }
    }

    // A company no longer in the caller's organisation: unknown, before the
    // closed set and the slots are asked about it.
    if (context.movedIds.has(dto.subsidiaryId)) {
      out.errors.push({ row, column: null, code: 'not_found', message: 'The reporting entity on this row does not exist or is not yours.' });
      return;
    }

    // A company closed to data entry: the single entry's own refusal, before
    // any slot is counted.
    if (context.closedIds.has(dto.subsidiaryId)) {
      const closed = new EntityClosedToDataEntryError();
      out.errors.push({ row, column: null, code: 'entity_closed_to_data_entry', message: closed.message });
      return;
    }

    // The canonical spelling IS the slot's identity. When the value names no
    // period of this granularity the duplicate check is meaningless, so it is
    // skipped and the service raises the 400 it already raises for everyone.
    const canonical = canonicalPeriodValue(dto.reportingPeriod, dto.periodValue);
    if (canonical !== null) {
      const key = this.slotKey(
        dto.subsidiaryId,
        dto.locationId ?? null,
        dto.reportingYear,
        dto.reportingPeriod,
        canonical,
        dto.category,
        activityType,
      );
      if (context.seenInFile.has(key)) {
        out.errors.push({
          row,
          column: null,
          code: 'duplicate_in_file',
          message:
            'Another row in this file already reports this entity, period, category and activity type.',
        });
        return;
      }
      context.seenInFile.add(key);
      if (context.storedSlots.keys.has(key)) {
        out.errors.push({
          row,
          column: null,
          code: 'duplicate_existing',
          message:
            'A record already exists for this entity, period, category and activity type. Edit it instead of importing it again.',
        });
        return;
      }
      // TA002, which the insert raises and the preview cannot see: a typed
      // row in a slot a stored untyped record holds (a pre-LP3-03 Fuel
      // record), or the reverse — answered with the record service's own
      // sentence. Within one file the two kinds cannot meet: a typed category
      // refuses a row without a type above, and an untyped one a row with one.
      const slot = this.slotOf(
        dto.subsidiaryId,
        dto.locationId ?? null,
        dto.reportingYear,
        dto.reportingPeriod,
        canonical,
        dto.category,
      );
      const typed = activityType !== null;
      if ((typed ? context.storedSlots.untyped : context.storedSlots.typed).has(slot)) {
        out.errors.push({
          row,
          column: null,
          code: 'duplicate_existing',
          message: typed ? SLOT_HOLDS_UNTYPED_MESSAGE : SLOT_HOLDS_TYPED_MESSAGE,
        });
        return;
      }
    }

    // Free to know, and the other half of "can this row ever be submitted?".
    // `submit` refuses these categories without an attached file, and bulk
    // upload cannot attach one — so a user importing 500 electricity rows
    // would otherwise see no warnings at all and meet the wall later.
    if (needsEvidenceBeforeSubmit({ ...dto, evidenceCount: 0 })) {
      rowWarnings.push({
        row,
        column: 'category',
        code: 'evidence_required',
        message: `${dto.category} records need an evidence file before they can be submitted for review, and a bulk import cannot attach one.`,
      });
    }

    if (context.dryRun) {
      const preview = await this.records.previewCreate(user, dto, { dryRun: true });
      this.warnIfUnsubmittable(
        row,
        preview.verdict.anomalous,
        varianceBasisOf(preview.verdict) === 'ceiling',
        dto.varianceReason,
        rowWarnings,
      );
      out.accepted.push({
        row,
        ...this.linesOf(parsed),
        recordId: null,
        ...this.identityOf(dto, preview.periodValue),
        reportedBySubsidiaryId: preview.reportedBySubsidiaryId ?? dto.subsidiaryId,
        tCo2e: this.figureOf(preview.calculation),
        anomalous: preview.verdict.anomalous,
      });
      out.warnings.push(...rowWarnings);
      return;
    }

    const created = await this.records.create(
      user,
      dto,
      context.batchId ? { importBatchId: context.batchId } : undefined,
    );
    this.warnIfUnsubmittable(
      row,
      created.anomalyFlag,
      isCeilingFlag(created),
      created.varianceReason,
      rowWarnings,
    );
    out.accepted.push({
      row,
      ...this.linesOf(parsed),
      recordId: created.id,
      ...this.identityOf(dto, created.periodValue),
      reportedBySubsidiaryId: created.reportedBySubsidiaryId,
      // What the record holds, not what the row sent: the write stores a
      // double at 16 significant digits, so a formula cell's
      // 0.30000000000000004 lands as 0.3.
      activityValue: created.activityValue,
      activityUnit: created.activityUnit,
      parameters: created.parameters,
      tCo2e: this.figureOf(created.calculation),
      anomalous: created.anomalyFlag,
    });
    out.warnings.push(...rowWarnings);
  }

  /**
   * A DTO failure's row code: the code its constraint declares
   * (`codedConstraint`) when it is one of `ROW_CODED_CONSTRAINTS` — the record
   * API's `activity_value_too_large` — and `invalid` otherwise. An allow-list,
   * not "any name the bulk vocabulary shares": `period_locked`, `not_found`
   * and `no_factor` are in both, meaning different things.
   */
  private rowCodeOf(failure: ValidationError): BulkUploadErrorCode {
    const code = failureCode(failure);
    return code !== null && (ROW_CODED_CONSTRAINTS as readonly string[]).includes(code)
      ? (code as BulkUploadErrorCode)
      : 'invalid';
  }

  /**
   * The one thing a dry run can say that a validation pass cannot.
   *
   * An anomalous figure with no variance reason imports perfectly well and can
   * then never be submitted — `submit` requires the explanation and
   * re-evaluates the verdict. Without this warning a user imports a thousand
   * rows and finds out half are stuck only when they try to send them for
   * review.
   */
  private warnIfUnsubmittable(
    row: number,
    anomalous: boolean,
    aboveCeiling: boolean,
    varianceReason: string | null | undefined,
    warnings: BulkUploadRowIssue[],
  ): void {
    if (!anomalous || varianceReason?.trim()) return;
    warnings.push({
      row,
      column: 'varianceReason',
      code: 'would_block_submit',
      // A first period has no baseline to deviate from: its flag is the typo
      // ceiling (BUG-R2-07 tier 3), and the sentence must say which.
      message: aboveCeiling
        ? 'This figure has no usable history to compare with and is above the plausibility ceiling for its category; it carries no variance reason, so it cannot be submitted for review until one is added — check the unit and the amount first.'
        : 'This figure deviates from its baseline and carries no variance reason, so it cannot be submitted for review until one is added.',
    });
  }

  // -- batch pre-flight ------------------------------------------------------

  /**
   * The rule the record service applies to every write, thrown as the class
   * it throws — checked here as well so that the refusal happens inside
   * `auditedRefusal`, before the file is read, rather than from inside the
   * loop.
   */
  private assertMayImport(user: RequestUser): void {
    if (!mayAuthorRecords(user)) {
      throw new CreateRoleRefusedError();
    }
  }

  /**
   * A batch belongs to an organisation. A caller with none cannot author
   * records in the first place; refused here, as a role refusal, so the batch
   * never has to hold a null owner.
   */
  private assertHasOrganisation(user: RequestUser): void {
    if (!user.organisationId) throw new CreateRoleRefusedError();
  }

  private assertAcceptableFile(file: Express.Multer.File | undefined): void {
    if (!file) throw new BadRequestException(errorBody('bulk_file_missing', 'No file was uploaded.'));
    // Defence in depth, and unreachable over HTTP: multer's own
    // `limits.fileSize` fires first and Nest turns it into a 413. Kept because
    // this service is also called from the spec, and because a future caller
    // that skips the interceptor would otherwise have no size rule at all.
    if (file.size > BULK_UPLOAD_MAX_SIZE_BYTES) {
      throw new BadRequestException(
        `The file is larger than the ${Math.round(
          BULK_UPLOAD_MAX_SIZE_BYTES / 1024 / 1024,
        )} MB limit.`,
      );
    }
    const extension = extensionOf(file.originalname ?? '');
    const extensionOk =
      extension !== null &&
      (BULK_UPLOAD_ALLOWED_EXTENSIONS as readonly string[]).includes(extension);
    // The EXTENSION is the gate, and the declared MIME type is not consulted.
    // It is client-controlled, so it buys no security; and browsers disagree
    // about spreadsheets — Windows sends `.csv` as `application/vnd.ms-excel`
    // and sometimes `application/octet-stream` — so requiring an exact match
    // refuses an ordinary "Save as CSV". A renamed file gets as far as the
    // parser, which is what actually refuses something that is not a
    // spreadsheet.
    if (!extensionOk) {
      throw new BadRequestException(
        errorBody('bulk_file_type', `Upload a ${BULK_UPLOAD_ALLOWED_EXTENSIONS.join(' or ')} file.`),
      );
    }
  }

  /**
   * A file naming an entity this user cannot reach — a subsidiary, or a
   * location of a subsidiary they cannot reach — is refused WHOLE.
   *
   * Not a row error, deliberately: ids come from a generated template, so a
   * foreign id means the wrong file — the wrong tenant's export, or the wrong
   * template — and importing the 900 rows that happen to match would be a
   * worse outcome than refusing all 1,000. The offending ROW NUMBERS are named
   * because the user needs them; the ids disclose nothing a single create does
   * not, since an inaccessible id and a non-existent one are indistinguishable
   * here exactly as they are there.
   */
  private async assertEveryEntityAccessible(
    accessibleSubsidiaryIds: string[],
    rows: ParsedRow[],
  ): Promise<string[]> {
    // The guard's ids are what Prisma returned — lowercase — and
    // `canonicalUuid` lowercases the cell, so this compares like with like.
    // Only a cell that IS an id can name a foreign entity. A blank one is a
    // missing value, and one in any other spelling is refused as `invalid` on
    // its own row by the DTO — refusing the whole file for a typo told the
    // user their entity "does not exist or is not yours".
    const accessible = new Set(accessibleSubsidiaryIds);
    const locationIds = [
      ...new Set(
        rows
          .map((r) => canonicalUuid(r.cells.locationId.trim()))
          .filter((id): id is string => id !== null),
      ),
    ];
    // Scoped by the access set, so a location of another tenant and one that
    // does not exist are both simply absent — the same refusal, no oracle.
    const reachable =
      locationIds.length === 0
        ? []
        : await this.prisma.location.findMany({
            where: { id: { in: locationIds }, subsidiaryId: { in: accessibleSubsidiaryIds } },
            select: { id: true, subsidiaryId: true },
          });
    const locationOwner = new Map(reachable.map((l) => [l.id, l.subsidiaryId]));

    const offending: number[] = [];
    const named = new Set<string>();
    for (const r of rows) {
      const subsidiaryId = canonicalUuid(r.cells.subsidiaryId.trim());
      const locationId = canonicalUuid(r.cells.locationId.trim());
      const foreignSubsidiary = subsidiaryId !== null && !accessible.has(subsidiaryId);
      const foreignLocation = locationId !== null && !locationOwner.has(locationId);
      if (foreignSubsidiary || foreignLocation) {
        offending.push(r.row);
        continue;
      }
      if (subsidiaryId !== null) named.add(subsidiaryId);
      if (locationId !== null) named.add(locationOwner.get(locationId) as string);
    }
    if (offending.length === 0) return [...named].sort();
    const shown = offending.slice(0, 10).join(', ');
    const suffix =
      offending.length > 10 ? ` (+${offending.length - 10} more)` : '';
    // The reason only. The consequence is the client's to state: the panel
    // prints "Nothing was imported." under EVERY whole-file refusal.
    throw new InaccessibleEntityError(
      `Row(s) ${shown}${suffix} name a reporting entity that does not exist or is not yours.`,
    );
  }

  /**
   * The stored records in the slots this file claims — one query, not one per
   * row — read whole or not at all.
   *
   * Asked by the file's own slots, not by its entities × years: that
   * cross-product matched every record of an entity's year, a cap had to
   * bound it, and a record past the cap was simply missing — a legacy untyped
   * record holding a row's slot behind ten thousand others let the dry run
   * pass the row the insert then refused (TA002; Codex F1). Each slot is the
   * one the row loop below keys on (`claimedSlot`), so the two cannot spell it
   * differently: ids lowercase through the DTO, the period canonical, a blank
   * site NULL (`locationId: null` is `IS NULL`).
   *
   * `voided` is excluded because the uniqueness index and the slot-kind
   * trigger exclude it (`status <> 'voided'`): a withdrawn figure does not
   * hold its slot, and treating it as if it did would refuse the restatement
   * meant to replace it.
   *
   * This exists because the preview CANNOT see a conflict — Postgres raises it
   * on the insert — so without it a dry run reports a thousand clean rows and
   * the apply comes back with conflicts. Every entity id reaching here passed
   * the whole-file access check; the caller's accessible set is applied again
   * anyway, so a change to that order could not make this query say whether
   * another entity's slot is taken.
   */
  private async loadStoredSlots(user: RequestUser, rows: RecordRow[]): Promise<StoredSlots> {
    const slots: StoredSlots = { keys: new Set(), typed: new Set(), untyped: new Set() };
    const accessible = new Set(user.accessibleSubsidiaryIds);
    const claimed = new Map<string, ClaimedSlot>();
    for (const record of rows) {
      const slot = this.claimedSlot(record);
      if (slot && accessible.has(slot.subsidiaryId)) {
        claimed.set(
          this.slotOf(slot.subsidiaryId, slot.locationId, slot.reportingYear, slot.reportingPeriod, slot.periodValue, slot.category),
          slot,
        );
      }
    }
    if (claimed.size === 0) return slots;

    const branches = [...claimed.values()];
    const stored = await this.prisma.activityRecord.findMany({
      where: {
        // Redundant with the branches, and kept: it states the scope plainly
        // and lets the planner start from the entity.
        subsidiaryId: { in: [...new Set(branches.map((b) => b.subsidiaryId))] },
        status: { not: ActivityRecordStatus.voided },
        OR: branches,
      },
      select: {
        subsidiaryId: true,
        locationId: true,
        reportingYear: true,
        reportingPeriod: true,
        periodValue: true,
        category: true,
        activityType: true,
        fuelBatchId: true,
      },
      take: STORED_RECORDS_CAP + 1,
    });
    // More than the API can store in these slots means records written around
    // it; checking part of them would be a false clean dry run, so the file is
    // refused instead — and the operators told, since nothing else would show.
    if (stored.length > STORED_RECORDS_CAP) {
      this.logger.warn(
        `bulk import refused: the ${claimed.size} slot(s) of one file hold more than ${STORED_RECORDS_CAP} stored records — records written around the API`,
      );
      throw new QueryTooBroadError();
    }
    for (const r of stored) {
      // A template row is a manual record: the exact repeat is looked for among
      // manual records only, the slot kind over every record, a fuel batch's
      // included (inc28-fuel-bulk D2).
      if (!r.fuelBatchId) slots.keys.add(
        this.slotKey(
          r.subsidiaryId,
          r.locationId,
          r.reportingYear,
          r.reportingPeriod,
          r.periodValue,
          r.category,
          r.activityType,
        ),
      );
      const slot = this.slotOf(
        r.subsidiaryId,
        r.locationId,
        r.reportingYear,
        r.reportingPeriod,
        r.periodValue,
        r.category,
      );
      (r.activityType === null ? slots.untyped : slots.typed).add(slot);
    }
    return slots;
  }

  /**
   * The slot a row will claim in the loop below, by the same steps — the
   * strict parse, the DTO and its validation, the canonical period — or null
   * when the row is refused before it claims one. Pure: it writes nothing.
   */
  private claimedSlot(record: RecordRow): ClaimedSlot | null {
    const mapped = this.mapRow(record);
    if ('issue' in mapped) return null;
    const dto = plainToInstance(CreateActivityRecordDto, mapped.dto);
    if (validateSync(dto as object, PIPE_OPTIONS).length > 0) return null;
    const periodValue = canonicalPeriodValue(dto.reportingPeriod, dto.periodValue);
    if (periodValue === null) return null;
    return {
      subsidiaryId: dto.subsidiaryId,
      locationId: dto.locationId ?? null,
      reportingYear: dto.reportingYear,
      reportingPeriod: dto.reportingPeriod,
      periodValue,
      category: dto.category,
    };
  }

  // -- audit -----------------------------------------------------------------

  /**
   * Run the pre-flight, and if it refuses for a reason that says something
   * about the CALLER, write the refusal down before the exception leaves.
   *
   * `audit_log` is append-only and has no correction path, which is exactly why
   * the events worth keeping are the ones nobody chose to record: a file naming
   * another tenant's subsidiaries, a role that may not author records. Those
   * are written under `bulk_import` with `refused: true`. A malformed file — an
   * unrecognised header, a wrong extension, an empty one, too many rows, one
   * whose bytes are not UTF-8 (the byte cap is multer's, before any of this
   * runs) — is a 400 that touched
   * nothing and says nothing about the caller. Auditing those filled the
   * trail with caller-controlled text at the throttle's rate (measured: 37
   * audit rows for 5 records), so they are refused and not recorded.
   */
  private async auditedRefusal<T>(
    user: RequestUser,
    file: Express.Multer.File | undefined,
    dryRun: boolean,
    preflight: () => Promise<T>,
  ): Promise<T> {
    try {
      return await preflight();
    } catch (error) {
      if (!this.isAuditedRefusal(error)) throw error;
      try {
        await this.recordBatch(
          user,
          this.batchDiff(file, dryRun, {
            refused: true,
            // The two audited reasons are a constant and "Row(s) N, M …" —
            // no caller text today. Cleaned and bounded anyway, like the
            // filename, so a future refusal that quotes a cell cannot reach
            // the row raw.
            reason: sanitiseCallerText(
              error instanceof Error ? error.message : 'unknown',
              AUDIT_REASON_MAX_LENGTH,
            ),
          }),
        );
      } catch (auditError) {
        // Never let the bookkeeping replace the user's actual error.
        this.logger.error(
          'bulk import refusal could not be audited',
          auditError instanceof Error ? auditError.stack : String(auditError),
        );
      }
      throw error;
    }
  }

  /**
   * The two refusals that are about the caller rather than about the file.
   */
  private isAuditedRefusal(error: unknown): boolean {
    return (
      error instanceof CreateRoleRefusedError ||
      error instanceof InaccessibleEntityError
    );
  }

  /**
   * Write one batch row. No retry: both callers swallow a failed write by
   * design — the bookkeeping must never replace the user's answer — and log
   * it, so a write that fails is a bug to see there, not to write around.
   */
  private async recordBatch(
    user: RequestUser,
    diff: BulkImportAuditDiff,
    batchId: string | null = null,
  ): Promise<void> {
    await this.audit.record(user, {
      action: 'bulk_import',
      // An apply points at the batch it created; a dry run or a refusal has
      // no batch and no single entity (the `report` rows' precedent).
      ...(batchId
        ? { entity: 'import_batch', entityId: batchId }
        : { entity: 'activity_record', entityId: null }),
      diff,
    });
  }

  // -- batch -------------------------------------------------------------------

  /**
   * Keep the source file, then create the batch row — before any record, so
   * each can carry the id. The file goes first: if the row cannot be written
   * the object is removed and the request fails before a single record exists;
   * the other order could leave a batch claiming a file that is not there.
   * The key holds no part of the caller's file name (it can carry personal
   * data); the name lives on the row and rides on the download URL.
   *
   * The same recoverable protocol as an evidence upload (LP1-02): an `upload`
   * intent commits before the bytes go up and the batch row's transaction
   * adopts it, so a failure at any step leaves an intent the sweeper finishes
   * — never an unlogged object (the removal used to be a swallowed
   * `.catch(() => undefined)`). Retention is D21's: kept while the tenant is
   * active, no user delete; offboarding deletes it (LP4-01).
   */
  private async openBatch(
    user: RequestUser,
    upload: Express.Multer.File,
    totalRows: number,
    subsidiaryIds: string[],
  ): Promise<string> {
    const id = randomUUID();
    const format = extensionOf(upload.originalname ?? '') === '.xlsx' ? 'xlsx' : 'csv';
    const storagePath = `${user.organisationId}/${id}/source.${format}`;
    const ref: ObjectRef = { bucket: IMPORT_SOURCES_BUCKET, path: storagePath };
    const intentId = await this.intents.beginUpload(ref, {
      reason: 'import.source',
      organisationId: user.organisationId,
    });
    try {
      await this.storage.upload(
        IMPORT_SOURCES_BUCKET,
        storagePath,
        upload.buffer,
        format === 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'text/csv',
      );
    } catch (error) {
      // Before the batch's transaction: no row can own the bytes, even if the
      // sweeper took the intent while they were on their way ("LP3-04 PR D
      // follow-ups" (20)).
      await this.intents.abandonUnadoptedUpload(intentId, ref, { organisationId: user.organisationId });
      throw error;
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.intents.adoptUpload(tx, intentId);
        await tx.importBatch.create({
          data: {
            id,
            organisationId: user.organisationId as string,
            uploadedBy: user.id,
            subsidiaryIds,
            fileName: this.shownFileName(upload),
            fileFormat: format,
            sizeBytes: upload.size,
            sha256: createHash('sha256').update(upload.buffer).digest('hex'),
            storagePath,
            totalRows,
          },
        });
      });
    } catch (error) {
      await this.intents.abandonUpload(intentId, ref, error, { organisationId: user.organisationId });
      throw error;
    }
    return id;
  }

  /**
   * Record how the batch ended. A failure here is logged, never thrown: the
   * records are written, and the batch staying `processing` is the honest
   * "interrupted" state its readers already handle.
   */
  private async closeBatch(
    id: string,
    status: 'completed' | 'failed',
    acceptedCount: number,
    rejectedCount: number,
  ): Promise<void> {
    try {
      await this.prisma.importBatch.update({
        where: { id },
        data: { status, acceptedCount, rejectedCount, completedAt: new Date() },
      });
    } catch (error) {
      this.logger.error(
        `import batch ${id} could not be closed as ${status}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * What goes in the audit row's `diff`.
   *
   * The filename is bounded. It is caller-controlled (busboy allows ~16 KB in
   * a part header), it routinely carries a person's name, and `audit_log` has
   * no delete path — so an unbounded one is un-erasable personal data under
   * KVKK/GDPR, sized by the uploader.
   */
  private batchDiff(
    file: Express.Multer.File | undefined,
    dryRun: boolean,
    outcome:
      | { refused: true; reason: string }
      | {
          totalRows: number;
          acceptedCount: number;
          rejectedCount: number;
          batchId?: string;
          completion?: 'completed' | 'deadline_exceeded';
          notProcessedCount?: number;
        },
  ): BulkImportAuditDiff {
    return {
      bulk: true,
      dryRun,
      fileName: this.shownFileName(file),
      sizeBytes: file?.size ?? 0,
      ...outcome,
    };
  }

  /**
   * The upload's name as the API repeats it, by ONE rule for both of its
   * readers: the report the import panel renders, and the audit row.
   */
  private shownFileName(file: Express.Multer.File | undefined): string {
    return sanitiseCallerText(file?.originalname, AUDIT_FILE_NAME_MAX_LENGTH);
  }

  /**
   * An issue as the report carries it: its sentence cleaned and bounded by the
   * caller-text rule, whoever wrote the sentence. A sentence that quotes a
   * value quotes it at its source (`quoteCallerText`); this bounds the ones
   * other services wrote and `toIssue` passes through verbatim — the calc
   * engine's unit sentences among them. It runs on the finished lists, after
   * each failure has been classified. Warnings go through it too, though all
   * of them are fixed text today: untested on purpose, it keeps the property
   * true if a warning ever quotes a cell.
   */
  private bounded(issue: BulkUploadRowIssue): BulkUploadRowIssue {
    return {
      ...issue,
      message: sanitiseCallerText(
        issue.message,
        BULK_UPLOAD_MESSAGE_MAX_LENGTH,
        '…',
      ),
    };
  }

  // -- helpers ---------------------------------------------------------------

  /**
   * What the row IS, for a client that has to render a preview.
   *
   * `periodValue` is the server's canonical spelling rather than the file's, so
   * the preview shows what will actually be stored — a file writing
   * `" JANUARY "` lands as `January`, and a preview echoing the input would
   * quietly disagree with the record.
   *
   * The two ids are lowercase for the same reason — a file naming a site
   * `A0EE…` gets back the `a0ee…` the record holds.
   */
  private identityOf(
    dto: CreateActivityRecordDto,
    canonicalPeriod: string,
  ): {
    subsidiaryId: string;
    locationId: string | null;
    reportingYear: number;
    reportingPeriod: ReportingPeriod;
    periodValue: string;
    category: Category;
    activityType: string | null;
    activityValue: number;
    activityUnit: string;
    parameters: RecordParameters | null;
  } {
    return {
      subsidiaryId: dto.subsidiaryId,
      locationId: dto.locationId ?? null,
      reportingYear: dto.reportingYear,
      reportingPeriod: dto.reportingPeriod,
      periodValue: canonicalPeriod,
      category: dto.category,
      activityType: dto.activityType ?? null,
      // What the row will write (D15): a file's `1.234` reads as 1.234, and a
      // Turkish user who meant a thousand sees it before applying. An apply
      // reports the stored record's own value instead.
      activityValue: dto.activityValue,
      activityUnit: storedUnit(dto.activityUnit),
      // The inputs as read, beside the amount (D15).
      parameters: dto.parameters ?? null,
    };
  }

  /** The file rows a record of several equipment lines was built from. */
  private linesOf(record: RecordRow): { lineRows?: number[] } {
    return record.lines && record.lines.length > 1 ? { lineRows: record.lines.map((l) => l.row) } : {};
  }

  /**
   * Name every line of a refused record of several lines in its one issue:
   * none of them was imported, though the issue sits on one row. Said first,
   * so the message's bound never cuts it, and listed up to the number of
   * equipment types a record can hold (a longer group is refused for a
   * repeated type in any case).
   */
  private nameEveryLine(record: RecordRow, errors: BulkUploadRowIssue[], from: number): void {
    if (!record.lines || record.lines.length < 2) return;
    const rows = record.lines.map((l) => l.row);
    const shown = rows.slice(0, EQUIPMENT_TYPES.length).join(', ');
    const more = rows.length > EQUIPMENT_TYPES.length ? ` and ${rows.length - EQUIPMENT_TYPES.length} more` : '';
    for (let i = from; i < errors.length; i += 1) {
      errors[i] = {
        ...errors[i],
        lineRows: rows,
        message: `Rows ${shown}${more} are one gas's record, and none was imported. ${errors[i].message}`,
      };
    }
  }

  /**
   * The seven columns of the `NULLS NOT DISTINCT` uniqueness index, in order
   * — the activity type last (LP3-03), NULL as the empty segment, which no
   * activity type can be.
   *
   * A formatter, deliberately: every segment must arrive in the spelling the
   * database stores, because that is what the index compares. Both feeds
   * already do — the file's ids through the DTO's `lowercaseUuid` and its
   * `periodValue` through `canonicalPeriodValue`, the stored rows straight
   * from Prisma. Canonicalising again HERE would make the dedupe pass even
   * if the boundary regressed, which is exactly the coverage the specs would
   * then stop giving.
   */
  private slotKey(
    subsidiaryId: string,
    locationId: string | null,
    reportingYear: number,
    reportingPeriod: string,
    periodValue: string,
    category: string,
    activityType: string | null,
  ): string {
    return [
      this.slotOf(subsidiaryId, locationId, reportingYear, reportingPeriod, periodValue, category),
      activityType ?? '',
    ].join(KEY_SEPARATOR);
  }

  /** The slot alone — the key without its activity type, as TA002 reads it. */
  private slotOf(
    subsidiaryId: string,
    locationId: string | null,
    reportingYear: number,
    reportingPeriod: string,
    periodValue: string,
    category: string,
  ): string {
    return [
      subsidiaryId,
      locationId ?? '',
      String(reportingYear),
      reportingPeriod,
      periodValue,
      category,
    ].join(KEY_SEPARATOR);
  }

  /**
   * Cells to a DTO shape, with the numeric parse done HERE.
   *
   * Not via `@Type(() => Number)` on the DTO: that would fix the CSV case by
   * breaking the live HTTP one, where it turns `''`, `null` and `[]` into `0`
   * — a blank consumption cell silently becoming a reported zero.
   *
   * Both refusals quote the cell through `quoteCallerText`, never whole. One
   * XLSX shared string can back this cell on every row, and a blank entity id
   * does not stop a row getting this far: a thousand rows quoting one
   * 32,000-character string made a 32,092,008-byte report (measured).
   */
  private mapRow(
    record: RecordRow,
  ):
    | { dto: Record<string, unknown> }
    | { issue: CellIssue } {
    const { cells } = record;
    const reportingYear = strictNumber(cells.reportingYear);
    if (reportingYear === null) {
      return {
        issue: {
          column: 'reportingYear',
          code: 'invalid',
          message: `"${quoteCallerText(cells.reportingYear)}" is not a whole year.`,
        },
      };
    }
    const references = referenceIssue(cells);
    if (references) return { issue: references };
    if (record.lines) {
      // A refrigerant record (D7): its quantity is the sum of its lines'
      // capacities, and its lines are its parameters.
      const lines = equipmentOf(record.lines);
      if ('issue' in lines) return lines;
      return { dto: { ...this.recordFields(cells, reportingYear), activityValue: lines.total, parameters: { equipment: lines.equipment } } };
    }
    const gas = gasParametersOf(cells);
    if ('issue' in gas) return gas;
    const activityValue = strictNumber(cells.activityValue);
    if (activityValue === null && isCommaFigure(cells.activityValue)) {
      // Refused, never reinterpreted (D15): `1.234,5` and `1,200` are each a
      // real figure in one locale and a different one in another.
      return {
        issue: {
          column: 'activityValue',
          code: 'wrong_decimal_separator',
          message: `"${quoteCallerText(cells.activityValue)}" uses a comma. Write the figure with a point for decimals and no thousands separator, such as 1234.5.`,
        },
      };
    }
    if (activityValue === null) {
      return {
        issue: {
          column: 'activityValue',
          code: 'invalid',
          message: `"${quoteCallerText(cells.activityValue)}" is not a number. Use a plain figure with no thousands separator.`,
        },
      };
    }
    return {
      dto: {
        ...this.recordFields(cells, reportingYear),
        activityValue,
        ...(gas.parameters === null ? {} : { parameters: gas.parameters }),
      },
    };
  }

  /** A row's record fields other than its quantity and inputs. */
  private recordFields(cells: Record<BulkUploadColumn, string>, reportingYear: number): Record<string, unknown> {
    const locationId = cells.locationId.trim();
    const activityType = cells.activityType.trim();
    const varianceReason = cells.varianceReason.trim();
    return {
      subsidiaryId: cells.subsidiaryId.trim(),
      // Blank means the whole company, which is a real reporting entity —
      // not a missing value.
      ...(locationId === '' ? {} : { locationId }),
      reportingYear,
      reportingPeriod: cells.reportingPeriod.trim(),
      periodValue: cells.periodValue.trim(),
      category: cells.category.trim(),
      // Blank means none: an untyped category's record names no type, and a
      // typed one without it is refused on its own row.
      ...(activityType === '' ? {} : { activityType }),
      activityUnit: cells.activityUnit.trim(),
      ...(varianceReason === '' ? {} : { varianceReason }),
      ...referencesInput(cells),
    };
  }

  private figureOf(calculation: ActivityCalculationSnapshot): number | null {
    // `null`, never 0: a category tracked but not calculated (Water) has no
    // figure, and 0 is a reported quantity.
    return isCalculated(calculation) ? calculation.tCo2e : null;
  }

  private asColumn(property: string): BulkUploadColumn | null {
    return COLUMN_NAMES.has(property) ? (property as BulkUploadColumn) : null;
  }

  /**
   * One row issue per failure, classified by the exception's CLASS.
   *
   * The record service throws typed refusals (`activity-records/errors.ts`,
   * `calculations/errors.ts`); this reads none of their sentences, so a
   * reworded one cannot turn a duplicate into a locked period.
   */
  private toIssue(
    row: number,
    error: unknown,
    unexpected: BatchFailureLog,
  ): BulkUploadRowIssue {
    // By CLASS, never by sentence. A `ConflictException` that is neither a
    // duplicate nor a lock falls through to `unexpected` and is logged as
    // one; any other `NotFoundException` is the record service saying the
    // row's entity is not this caller's to name.
    // Every coverage refusal is a `NoEmissionFactorError`, whatever its code
    // (`placeholder_refused`, `no_conversion`, …): the issue codes are an
    // exhaustive map on the web, so the sentence says which. A factor library
    // contradicting itself (`ambiguous_factor`, `factor_scope_mismatch`) is the
    // same answer to the uploader — this row cannot be priced yet — and a known
    // refusal, not an unexpected failure.
    if (error instanceof NoEmissionFactorError || error instanceof FactorLibraryConflictError) {
      return { row, column: null, code: 'no_factor', message: error.message };
    }
    if (error instanceof NotFoundException) {
      return {
        row,
        column: null,
        code: 'not_found',
        message:
          'The reporting entity on this row does not exist or is not yours.',
      };
    }
    if (error instanceof DuplicateActivityRecordError || error instanceof ActivityTypeSlotConflictError) {
      return {
        row,
        column: null,
        code: 'duplicate_existing',
        message: error.message,
      };
    }
    if (error instanceof PeriodLockedError) {
      return { row, column: null, code: 'period_locked', message: error.message };
    }
    // The single-record refusal's own words (inc26-group-tree, D6).
    if (error instanceof EntityClosedToDataEntryError) {
      return { row, column: null, code: 'entity_closed_to_data_entry', message: error.message };
    }
    // The period half of single entry (inc26-central-reporter-onboarding D5),
    // in the dry run and the apply alike, with its params for the screen.
    if (error instanceof SingleEntryPeriodConflictError) {
      const body = error.getResponse() as { params?: ApiErrorParams };
      return { row, column: null, code: 'single_entry_period_conflict', message: error.message, ...(body.params ? { params: body.params } : {}) };
    }
    // Before the generic 403s: a standard user's row outside its categories
    // is that user's own answer, in the dry run and the apply alike.
    if (error instanceof CategoryOutsideBoundaryError) {
      return { row, column: 'category', code: 'category_outside_boundary', message: error.message };
    }
    if (error instanceof CategoryNotGrantedError) {
      return { row, column: 'category', code: 'category_not_granted', message: error.message };
    }
    if (error instanceof BadRequestException) {
      const response = error.getResponse();
      const message =
        typeof response === 'string'
          ? response
          : ((response as { message?: string | string[] }).message ??
            error.message);
      return {
        row,
        column: null,
        code: 'invalid',
        message: Array.isArray(message) ? message.join('; ') : String(message),
      };
    }
    // Never the raw error text — it can carry a query, a path or a column the
    // caller has no business seeing. Folded into the batch's one log line,
    // reported as a refusal.
    unexpected.add(row, error);
    return {
      row,
      column: null,
      code: 'unexpected',
      message: 'This row could not be imported. It was not written.',
    };
  }
}

/**
 * The invoice number and the supplier a row stores in `input`, as the form
 * stores them (inc28-fuel-bulk D18): trimmed, absent when blank, the supplier
 * under `utility_provider` on an Electricity row. No `input` key at all when
 * both are blank, so a file without the columns imports as before.
 */
function referencesInput(cells: Record<BulkUploadColumn, string>): { input?: Record<string, string> } {
  const invoiceNo = cells.invoiceNo.trim();
  const supplier = cells.supplier.trim();
  if (invoiceNo === '' && supplier === '') return {};
  const supplierKey = cells.category.trim() === 'Electricity' ? ELECTRICITY_SUPPLIER_KEY : RECORD_SUPPLIER_KEY;
  return {
    input: {
      ...(invoiceNo === '' ? {} : { [RECORD_INVOICE_NO_KEY]: invoiceNo }),
      ...(supplier === '' ? {} : { [supplierKey]: supplier }),
    },
  };
}

/** A row's invoice number or supplier over the form's limit: the row refusal `invalid` with its column, quoting nothing back. */
function referenceIssue(cells: Record<BulkUploadColumn, string>): CellIssue | null {
  if (cells.invoiceNo.trim().length > RECORD_INVOICE_NO_MAX_LENGTH) {
    return { column: 'invoiceNo', code: 'invalid', message: `The invoice number is longer than ${RECORD_INVOICE_NO_MAX_LENGTH} characters.` };
  }
  if (cells.supplier.trim().length > RECORD_SUPPLIER_MAX_LENGTH) {
    return { column: 'supplier', code: 'invalid', message: `The supplier is longer than ${RECORD_SUPPLIER_MAX_LENGTH} characters.` };
  }
  return null;
}
