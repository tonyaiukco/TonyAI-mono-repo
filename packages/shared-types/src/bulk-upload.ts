/**
 * Bulk upload's stored vocabularies (Phase 3, design D9, D10, D11): the
 * states of an upload, of its rows and of the organisation's saved choices.
 * `packages/db` migration `20261201170000_phase3_bulk_upload` spells each out
 * in a CHECK; `fuel-vocabulary.spec.ts` compares the two list by list.
 */

import type { CursorPage, CursorPageParams } from './bounded-access';
import type { FuelBatchStatus, FuelUsage, ManualFuel } from './fuel';

export const PACKAGE_EVIDENCE_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;

/**
 * An upload's state (`import_batches.state`): stored once as a `draft`
 * holding its file and no row, then `sent` (its rows applied) or `discarded`
 * by its uploader, which removes the file. Every import that is not a bulk
 * upload is `sent`.
 */
// PR2 (item 29): `intake` — an upload whose values are still being answered:
// it holds its file, is never listed, resumed, matched as a repeat or formed
// into packages, and becomes a `draft` on a final, positive count.
export const IMPORT_UPLOAD_STATES = ['intake', 'draft', 'sent', 'discarded'] as const;
export type ImportUploadState = (typeof IMPORT_UPLOAD_STATES)[number];

/**
 * A stored row's state (`bulk_rows.state`). `staged`: applied when the upload
 * was sent, waiting for its package; `packaged`: in its entity's package;
 * `withdrawn`: with its package, its repeat key free again; `skipped`: not
 * sent, with its reason. Staged and packaged rows hold their repeat key.
 */
export const BULK_ROW_STATES = ['staged', 'packaged', 'withdrawn', 'skipped'] as const;
export type BulkRowState = (typeof BULK_ROW_STATES)[number];

/** The row states that hold a row's repeat key ("a row stored before"). */
export const BULK_KEYED_ROW_STATES = ['staged', 'packaged'] as const satisfies readonly BulkRowState[];

/**
 * Why a row is not sent (`bulk_rows.skip_reason`), the preview's reasons: a
 * missing field, an invalid number, no date, a repeat, a total row, out of
 * scope (its name answered so; it names no entity), not valid for the
 * category, outside the uploader's access, not fuel, and the user's "Skip the
 * row" answer for one of its values.
 */
export const BULK_SKIP_REASONS = [
  'missing_field',
  'invalid_number',
  'no_date',
  'repeat',
  'total_row',
  'out_of_scope',
  'not_valid_for_category',
  'outside_access',
  'not_fuel',
  'skipped_by_user',
] as const;
export type BulkSkipReason = (typeof BULK_SKIP_REASONS)[number];

/**
 * A saved choice's kind (`bulk_mappings.kind`), one per organisation,
 * category, field and folded key. `column_set`: the column map of a header
 * sequence, keyed by the sequence's sha256 hex; `entity`: a company or unit
 * name's entity, or out of scope; `value`: a field's value; `usage`: a unit
 * number's usage.
 */
export const BULK_MAPPING_KINDS = ['column_set', 'entity', 'value', 'usage'] as const;
export type BulkMappingKind = (typeof BULK_MAPPING_KINDS)[number];

/** The saved answer of an entity name marked "Out of scope (not counted)". */
export const BULK_OUT_OF_SCOPE = 'out_of_scope' as const;

/** The "Skip the row" answer for a value; saved for a field's value, never for an entity. */
export const BULK_SKIP_ANSWER = 'skip' as const;

// ── Limits ──────────────────────────────────────────────────────────────────

/**
 * The published limits of a bulk upload file, the same for every type
 * (`.xlsx`, `.xls`, `.csv`): the fuel upload's, set by the measurement of a
 * file of the documented scale (44,902 rows, 57 columns; `FUEL_UPLOAD_MAX_*`
 * in `fuel.ts`, `apps/api/src/fuel-files/limits.ts`). A screen states them;
 * the API's reader (`bulk-file-reader.ts`) enforces them.
 */
export const BULK_FILE_MAX_SIZE_BYTES = 32 * 1024 * 1024;
/** Populated rows below the header row. */
export const BULK_FILE_MAX_ROWS = 60_000;
/** The whole read of one file, every type. */
export const BULK_FILE_READ_TIMEOUT_MS = 30_000;
/** The header is chosen among this many populated rows at the top of the sheet. */
export const BULK_HEADER_SEARCH_ROWS = 20;
/** The file extensions a bulk upload takes. */
export const BULK_FILE_EXTENSIONS = Object.freeze(['.xlsx', '.xls', '.csv'] as const);

// ── API contract (`/api/v1/bulk-uploads`, `/api/v1/bulk-mappings`) ──────────

export type BulkFileKind = 'xlsx' | 'xls' | 'csv';

/** One tab of the file (a CSV is one, named after the file). */
export interface BulkSheetDTO {
  name: string;
  /** 0-based, in tab order. */
  index: number;
  /** Whether it holds cells (a chart sheet does not, and cannot be chosen). */
  worksheet: boolean;
}

/** One filled row near the top of the sheet, offered as a header row. */
export interface BulkHeaderCandidateDTO {
  /** 1-based, as the user's editor numbers it. */
  row: number;
  cells: { column: number; value: string }[];
}

/** One column of the file under the chosen header row. */
export interface BulkColumnDTO {
  /** 1-based column number. */
  index: number;
  header: string;
  /** No value below the header: never suggested. */
  empty: boolean;
}

/** The file step's answer: what was read and how (a draft upload). */
export interface BulkUploadFileDTO {
  sheets: BulkSheetDTO[];
  sheet: BulkSheetDTO;
  /** The row the reader found as the header; null when none looks like one. */
  detectedHeaderRow: number | null;
  /** The header row used. */
  headerRow: number;
  headerCandidates: BulkHeaderCandidateDTO[];
  columns: BulkColumnDTO[];
  /** Populated rows below the header row. */
  dataRows: number;
}

export interface BulkUploadDTO {
  id: string;
  category: string;
  state: ImportUploadState;
  fileName: string;
  fileType: BulkFileKind;
  sizeBytes: number;
  uploadedBy: string;
  createdAt: string;
  /** Whether the caller is the uploader (only the uploader works on or discards a draft). */
  mine: boolean;
  /** The file step, re-read; present for a draft only. */
  file: BulkUploadFileDTO | null;
  /** True when this answered an upload of the same file the caller already holds as a draft. */
  existingDraft: boolean;
}

/**
 * `POST /bulk-uploads/:id/release` (owner decision 2026-12-01): the uploader
 * gives up an entity's rows a formation step keeps refusing (a locked period,
 * a single entry conflict, no factor): its staged rows become `skipped` with
 * `skipped_by_user`, so the upload can complete. Audited; no record moves.
 */
export interface BulkReleaseResultDTO {
  uploadId: string;
  released: BulkReasonTotalDTO;
  /** Whether work remains (rows staged, or a package never submitted). */
  unfinished: boolean;
}

/** A recent upload's status: a draft still being prepared, sent with work left (rows staged or a package never submitted), or completed. */
export type BulkRecentUploadStatus = 'draft' | 'unfinished' | 'completed';

/** One package of a recent upload. */
export interface BulkRecentPackageDTO {
  fuelBatchId: string;
  subsidiaryId: string;
  locationId: string | null;
  status: FuelBatchStatus;
}

/**
 * `GET /bulk-uploads?category=` — "Son yüklemeler" (Recent uploads): the
 * uploads its reader may read (their own; every upload of the organisation
 * for `import_batch.read_all`), newest first, discarded ones left out. An
 * `unfinished` upload is resumed by its uploader (`POST /bulk-uploads/:id/packages`).
 */
export interface BulkRecentUploadDTO {
  id: string;
  category: string;
  fileName: string;
  createdAt: string;
  uploadedBy: string;
  uploaderName: string;
  mine: boolean;
  status: BulkRecentUploadStatus;
  /** Rows sent but not yet in a package (a refused or interrupted formation). */
  stagedRows: number;
  packages: BulkRecentPackageDTO[];
}

/**
 * `GET /bulk-uploads?category=` (owner review 2, P2): the latest
 * `BULK_RECENT_UPLOADS_LIMIT` uploads and the first page
 * (`BULK_OPEN_UPLOADS_FIRST_PAGE`) of the caller's own open uploads — its
 * drafts and unfinished sends under its current membership — in one list,
 * newest first (`createdAt` desc, then `id` desc), each once.
 * `openNextCursor` continues the open uploads with `open=true` (below); null
 * when the first page held them all.
 */
export interface BulkRecentUploadsDTO {
  items: BulkRecentUploadDTO[];
  openNextCursor: string | null;
}

/**
 * `GET /bulk-uploads?category=&open=true[&cursor=][&limit=]`: the caller's own
 * open uploads under its current membership, a keyset page at a time, newest
 * first (`createdAt` desc, then `id` desc) — so an interrupted send is never
 * out of reach of "Resume", however many newer drafts there are. `cursor` and
 * `limit` are refused without `open=true`.
 */
export interface BulkOpenUploadsParams extends CursorPageParams {
  category: string;
  open: 'true';
}
export type BulkOpenUploadsPage = CursorPage<BulkRecentUploadDTO>;

/** How many uploads the recent list carries, newest first, beside the caller's open ones. */
export const BULK_RECENT_UPLOADS_LIMIT = 20;
/** How many of the caller's open uploads the recent list carries before `openNextCursor`. */
export const BULK_OPEN_UPLOADS_FIRST_PAGE = 50;

/** Where a suggestion for a field's column comes from. */
export type BulkColumnSuggestionSource = 'saved' | 'known_header';

export interface BulkColumnsDTO {
  uploadId: string;
  columns: BulkColumnDTO[];
  /** Whether a column set saved for this header sequence was found and applied. */
  savedColumnSet: boolean;
  fields: {
    key: string;
    kind: 'required' | 'optional' | 'automatic';
    type: 'entity' | 'text' | 'number' | 'period' | 'enum';
    fileValue: boolean;
    /** The suggested 1-based column, or null for the user to choose. Absent for an automatic field. */
    column: number | null;
    source: BulkColumnSuggestionSource | null;
  }[];
}

/** An entity the uploader may write: a company, or one of its locations. */
export interface BulkEntityOptionDTO {
  /** The location's id for a location, else the company's. */
  key: string;
  subsidiaryId: string;
  locationId: string | null;
  /** The location's name, or the company's short name (its legal name when it has none). */
  name: string;
  /** The company's short name, for a location's label. */
  companyName: string;
}

export type BulkEntityTarget = { subsidiaryId: string; locationId: string | null } | typeof BULK_OUT_OF_SCOPE;

/**
 * How a distinct value was settled: `recognised` by the product's own rule
 * (an exact name, a fuel or not-fuel word, a road plate), `saved` by an
 * earlier answer, `outside_access` (an entity name equal to, or saved for, an
 * entity outside the uploader's authority: its rows are skipped), or `unknown`
 * — to be answered.
 */
export type BulkValueMark = 'recognised' | 'saved' | 'outside_access' | 'unknown';

export interface BulkEntityValueDTO {
  /** The folded name (`foldCompanyName`): what an answer names. */
  key: string;
  /** The name as the file first writes it. */
  name: string;
  rows: number;
  mark: BulkValueMark;
  /** For `unknown`: no entity has the name, or several the uploader may write share it. */
  reason: 'no_match' | 'ambiguous' | null;
  /** The settled entity or out of scope; null when unknown or outside access. */
  target: BulkEntityTarget | null;
  /** For `unknown`: up to three entity keys most like the name — a display order only, never chosen. */
  suggestions: string[];
}

export interface BulkFieldValueDTO {
  /** The folded value (`bulkProductKey` for a fuel): what an answer names. */
  key: string;
  name: string;
  rows: number;
  mark: Exclude<BulkValueMark, 'outside_access'>;
  /** An allowed value, `not_fuel`, `skip`, or null when unknown. */
  answer: string | null;
}

export interface BulkUsageValueDTO {
  /** The plate or unit number, normalised. Shown only on the upload's own reads. */
  key: string;
  rows: number;
  roadPlate: boolean;
  mark: Exclude<BulkValueMark, 'outside_access'>;
  usage: string | null;
}

/** Boundary exclusions are also counted in the existing out_of_scope reason. */
export interface BulkBoundaryExclusion {
  subsidiaryId: string;
  reportingYear: number;
  rows: number;
}

export type BulkFuelPricing =
  | { state: 'unresolved' | 'unavailable' }
  | { state: 'settled'; companies: Array<{
      subsidiaryId: string;
      fuels: Array<{ fuel: ManualFuel; litres: string; tCo2e: number }>;
      litres: string;
      tCo2e: number;
    }> };

interface BulkPricedAllocation {
  boundaryExclusions?: BulkBoundaryExclusion[];
  pricing?: BulkFuelPricing;
}

export interface BulkValuesDTO extends BulkPricedAllocation {
  uploadId: string;
  /** The entities the uploader may write, for every entity question. */
  entities: BulkEntityOptionDTO[];
  entityValues: BulkEntityValueDTO[];
  fuelValues: BulkFieldValueDTO[];
  usageValues: BulkUsageValueDTO[];
  allowed: { fuels: string[]; usages: string[] };
  /** phase3-round2-foundation: the file's verdict (`BulkEligibilityDTO`), sent by PR2's values step; absent before it. */
  eligibility?: BulkEligibilityDTO;
}

export interface BulkSkippedRowDTO {
  row: number;
  reason: BulkSkipReason;
  /** For `missing_field` and a value the category refuses: the field at fault. */
  field: string | null;
}

export interface BulkReasonTotalDTO {
  rows: number;
  /** Plain decimal text, in the category's unit. */
  quantity: string;
}

/** One package the send will form: an entity's rows. */
export interface BulkPackagePlanDTO {
  subsidiaryId: string;
  locationId: string | null;
  name: string;
  rows: number;
  quantity: string;
}

/**
 * A note, never a refusal (owner decision 2026-12-01): the upload's rows of
 * one period kind meet the other kind for the same company, fuel, usage and
 * year — in live records (any status but voided) or within the file itself.
 * A yearly depot file beside monthly card files can be right (different
 * purchases) or count the same fuel twice; only the uploader can tell.
 */
export interface BulkPeriodOverlapDTO {
  subsidiaryId: string;
  fuel: ManualFuel;
  usage: FuelUsage;
  year: number;
  /** The period kind of the upload's rows. */
  uploaded: 'monthly' | 'annual';
  /** Where the other kind was found. */
  foundIn: 'records' | 'file';
}

/** The preview identifier echoed on send. Optional on the wire during rollout. */
export interface BulkReviewedAllocation {
  previewToken?: string;
}

export interface BulkPreviewDTO extends BulkReviewedAllocation, BulkPricedAllocation {
  uploadId: string;
  /**
   * The same file (its SHA-256) was already sent for the organisation and
   * category (owner decision 2026-12-01, option C): a note, never blocking.
   * Only rows not stored now are sent; a send that would add no new row is
   * refused (`bulk_file_uploaded_before`).
   */
  uploadedBefore: boolean;
  /** Yearly beside monthly figures for the same company, fuel and year: shown, never blocking. */
  periodOverlaps: BulkPeriodOverlapDTO[];
  unit: string;
  /** How the quantity column's text numbers were read, and why (`values` or the Turkish `fallback`). */
  numberFormat: { format: 'tr' | 'en'; basis: 'values' | 'fallback' } | null;
  rowsRead: number;
  rowsToSend: number;
  rowsSkipped: number;
  /** Distinct values still to be answered; a send is refused while any remains. */
  unanswered: { entities: number; fuels: number; usages: number };
  /** Rows whose values are still to be answered (neither sent nor skipped yet). */
  rowsUnanswered: number;
  /** Every non-total row's readable quantity, and the rows to send's. */
  fileTotal: string;
  totalToSend: string;
  byReason: Partial<Record<BulkSkipReason, BulkReasonTotalDTO>>;
  skipped: BulkSkippedRowDTO[];
  packages: BulkPackagePlanDTO[];
}

/** One entity's rows staged by a send: the input of package formation (task 9.6). */
export interface BulkStagedGroupDTO {
  subsidiaryId: string;
  locationId: string | null;
  rows: number;
  quantity: string;
}

export interface BulkSendResultDTO {
  boundaryExclusions?: BulkBoundaryExclusion[];
  uploadId: string;
  state: ImportUploadState;
  rowsRead: number;
  rowsStaged: number;
  rowsSkipped: number;
  byReason: Partial<Record<BulkSkipReason, BulkReasonTotalDTO>>;
  savedChoices: { columnSet: boolean; entities: number; values: number; usages: number };
  /** Staged rows by entity; packages are formed from them next. */
  groups: BulkStagedGroupDTO[];
  /**
   * The packages formed right after the rows were applied; null when that
   * step stopped (the rows stay staged): `POST /bulk-uploads/:id/packages`
   * resumes it.
   */
  formation: BulkPackagesResultDTO | null;
}

/** One package of an upload, formed now or by an earlier step. */
export interface BulkUploadPackageDTO {
  fuelBatchId: string;
  subsidiaryId: string;
  locationId: string | null;
  status: FuelBatchStatus;
  rows: number;
  /** Plain decimal text, in the category's unit. */
  quantity: string;
}

/** An entity whose package a step could not form: its rows stay staged for the next step. */
export interface BulkPackageRefusalDTO {
  subsidiaryId: string;
  locationId: string | null;
  rows: number;
  /** The record path's refusal code (a locked period, a single entry conflict, no factor, …), or a
   *  formation step's own (`bulk_upload_outside_selected_company`, `access_changed`). */
  code: string;
}

/**
 * `POST /bulk-uploads/:id/packages` (and the send's own first step):
 * package formation over the upload's staged rows (phase3 D9; task 9.6).
 * Idempotent — a package is formed once per upload and entity, with its rows
 * in the same transaction — so a step stopped by its deadline, a refusal or a
 * dropped connection is resumed by calling again.
 */
export interface BulkPackagesResultDTO {
  uploadId: string;
  /** The upload's packages the caller may read, formed now or before. */
  packages: BulkUploadPackageDTO[];
  /** Packages this step formed. */
  formed: number;
  /** Rows of entities no longer within the uploader's authority, skipped as `outside_access` by this step. */
  outsideAccess: BulkReasonTotalDTO;
  /** Entities this step refused whose rows still wait; every waiting one when a company outside the selected one ended the step.
   *  An entity it did not reach before its deadline is in `stagedRows` alone. */
  refused: BulkPackageRefusalDTO[];
  /** Rows still staged (waiting for a package). */
  stagedRows: number;
  /** True while rows are staged or a package has not been submitted yet, one the caller may not read included: the send is not finished. */
  unfinished: boolean;
}

/** A package's period: a month of a year, or the year (`month` null). */
export interface FuelPackagePeriodDTO {
  year: number;
  month: number | null;
}

/**
 * An upload's package as its card reads it (phase3 D9; fuel-batch-review
 * "The package card states what a reviewer needs"): the entity, the range of
 * periods, totals by fuel, the evidence files, the uploader, and the entity's
 * out-of-scope and skipped counts. The row count, the quantity total, tCO₂e
 * and the status are the batch's own fields.
 */
export interface FuelPackageDTO {
  uploadId: string;
  fileName: string;
  /** The location when the entity is one; null for the company's own package. */
  locationId: string | null;
  locationName: string | null;
  /** The entity's name: the location's, else the company's. */
  entityName: string;
  uploader: { id: string; name: string | null };
  /** Whether its records were entered under a central reporter grant (TA025's entry party). */
  enteredByCentralReporter: boolean;
  /** First and last period of its rows; null when it holds none. */
  periodRange: { first: FuelPackagePeriodDTO; last: FuelPackagePeriodDTO } | null;
  /** The category's unit (`litres` for mobile combustion). */
  unit: string;
  totalsByFuel: Array<{ fuel: ManualFuel; rows: number; quantity: string | null }>;
  evidence: Array<{ id: string; fileName: string }>;
  /** Skipped rows attributed to this package’s company and location within its upload. */
  upload: { outOfScope: PackageSkipTotalDTO; skipped: PackageSkipTotalDTO };
}

/** An attributed skip count; the quantity is unknown if any contributor lacks a quantity. */
export interface PackageSkipTotalDTO {
  rows: number | null;
  quantity: string | null;
}

/** One row of a package (`GET /fuel-batches/:id/package-rows`): the plate is shown here and in the upload's rows only (D11). */
export interface FuelPackageRowDTO {
  id: string;
  /** The file row number. */
  row: number;
  /** As the file wrote it, no zone; null when the period was given for the file. */
  at: string | null;
  plate: string | null;
  product: string | null;
  fuel: ManualFuel | null;
  usage: FuelUsage | null;
  period: FuelPackagePeriodDTO;
  quantity: string;
  recordNo: string | null;
  invoiceNo: string | null;
  state: BulkRowState;
}

/** `GET /fuel-batches/:id/package-rows` filters. */
export interface FuelPackageRowFilters {
  fuel?: ManualFuel;
  usage?: FuelUsage;
  year?: number;
  /** 1–12; with `year`. */
  month?: number;
  /** Only the yearly rows. */
  annual?: boolean;
  /** Text matched inside the normalised plate or unit number. */
  plate?: string;
  offset?: number;
  limit?: number;
}

/** `GET /fuel-batches/:id/package-rows`: a page of rows and the total of every row the filter keeps. */
export interface FuelPackageRowsDTO {
  rows: FuelPackageRowDTO[];
  /** Rows the filter keeps. */
  total: number;
  /** Their quantity, plain decimal text. */
  quantity: string;
  unit: string;
}

/**
 * `POST /evidence` with `fuelBatchIds` ("Tüm paketlere ekle"): one document
 * for several packages, stored once per package under the package's company,
 * so each package's approver opens it from that package and nothing else.
 */
export interface FuelPackagesEvidenceUploadDTO {
  attached: Array<{ fuelBatchId: string; evidenceId: string }>;
  /** A package whose copy failed after every package was checked: retry it alone. */
  failed: Array<{ fuelBatchId: string; code: string }>;
}

export interface BulkMappingDTO {
  id: string;
  category: string;
  kind: BulkMappingKind;
  fieldKey: string | null;
  /** The folded name, value or unit number; a header sequence's sha256 for a column set. */
  key: string;
  /** A column set's map, a field value's answer or a unit's usage; null for an entity. */
  value: string | Record<string, number> | null;
  /** An entity answer's target. */
  target: BulkEntityTarget | null;
  targetName: string | null;
  savedBy: string;
  savedAt: string;
  updatedBy: string | null;
  updatedAt: string | null;
}

// ---------------------------------------------------------------------------
// phase3-round2-foundation: eligibility of an upload's rows (Round 2 item 29)
// and the package summary (item 25). Contracts only: PR2 produces the
// eligibility on the values step, PR3 the summary, its rows and its XLSX.
// docs/api/endpoints.md "Bulk eligibility and package summary".
// ---------------------------------------------------------------------------

/**
 * How an entity name of the file was settled for the CURRENT upload,
 * membership and organisation. The match only ever looks inside the open
 * organisation (item 29.1): a name that exists only in another organisation is
 * `unknown` here — asked once, never matched, never shown.
 *  - `recognised`: an exact name of an entity the uploader may write;
 *  - `saved`: an earlier answer of this organisation for an entity the uploader may write;
 *  - `ambiguous`: several entities the uploader may write share the name;
 *  - `outside_access`: an exact name (or a saved answer) of this
 *    organisation's entity the uploader may NOT write — rows not taken;
 *  - `unknown`: no entity of the open organisation has the name.
 */
export const BULK_ELIGIBILITY_MARKS = ['recognised', 'saved', 'ambiguous', 'outside_access', 'unknown'] as const;
export type BulkEligibilityMark = (typeof BULK_ELIGIBILITY_MARKS)[number];

export interface BulkEligibilityValueDTO {
  /** The folded name: what an answer names. */
  key: string;
  /** As the file first wrote it. */
  name: string;
  rows: number;
  mark: BulkEligibilityMark;
  /**
   * The entity it settled on, for `recognised` and `saved` only. For
   * `outside_access` it is withheld by default (an inaccessible identity is
   * not disclosed); `label` may name it once a visibility decision allows.
   */
  target: { subsidiaryId: string; locationId: string | null } | null;
  /** A display label, only where disclosure is allowed (null by default for `outside_access`). */
  label: string | null;
}

/** Rows not taken, by reason, as the values step counts them (PR2: every skip reason). */
export interface BulkEligibilityReasonDTO {
  reason: BulkSkipReason;
  rows: number;
}

/**
 * The values step's verdict on the whole file. `unresolved`: a value is still
 * to be answered — no count is final; `eligible` with `rows > 0`: that many
 * rows may be sent; `eligible` with `rows === 0`: a FINAL zero — nothing in
 * the file may be entered by this uploader (item 29.4's sentence instead of
 * "every value recognised"): the next step closes and no draft is made (the
 * producer's duty, PR2).
 */
export type BulkEligibilityDTO =
  | { state: 'unresolved'; sourceRows: number; pendingValues: number; values: BulkEligibilityValueDTO[] }
  | { state: 'eligible'; sourceRows: number; rows: number; notTaken: BulkEligibilityReasonDTO[]; values: BulkEligibilityValueDTO[] };

/** Whether the uploader may go on to the preview: only on a final, positive count. */
export function mayProceedToPreview(eligibility: BulkEligibilityDTO): boolean {
  return eligibility.state === 'eligible' && eligibility.rows > 0;
}

/** A quantity in a unit; `null` quantity = not available (a legacy package), never a measured zero. */
export interface BulkQuantityDTO {
  /** Plain decimal text, or null when unavailable. */
  quantity: string | null;
  unit: string;
}

/** tCO₂e as stored on the package's records, or null when a historical figure is unavailable. */
export type StoredEmissionsTCo2e = number | null;

/** One line of a package summary: a period × fuel cell, a usage, a location, the unit-number rows. */
export interface FuelPackageSummaryLineDTO {
  rows: number | null;
  litres: BulkQuantityDTO;
  tCo2e: StoredEmissionsTCo2e;
}

/**
 * `GET /fuel-batches/:id/summary` (PR3): what a reviewer reads first (item
 * 25), with no source-row array — a 6,000-row package is a few dozen lines.
 * Every figure is within the package (its company and its rows); emissions
 * come from the stored record figures, never recomputed. Annual-only rows stay
 * in their own bucket (`month` null). `sourceVersusSent` sets the file's total
 * beside what the package sent.
 */
export interface FuelPackageSummaryDTO {
  fuelBatchId: string;
  unit: string;
  byPeriodAndFuel: Array<FuelPackageSummaryLineDTO & { year: number; month: number | null; fuel: ManualFuel }>;
  byUsage: Array<FuelPackageSummaryLineDTO & { usage: FuelUsage }>;
  /** Empty when the entity has no locations. */
  byLocation: Array<FuelPackageSummaryLineDTO & { locationId: string; locationName: string }>;
  /** Rows identified by a unit number rather than a road plate. */
  unitNumberRows: FuelPackageSummaryLineDTO;
  /** Rows not taken, by reason, within this package's company. */
  notTaken: Array<{ reason: BulkSkipReason; rows: number }>;
  sourceVersusSent: { source: BulkQuantityDTO; sent: BulkQuantityDTO };
  total: FuelPackageSummaryLineDTO;
}

/**
 * `GET /bulk-uploads/:id/summary` (PR3): the upload's packages, each
 * company's total, and its excluded rows once — upload-wide figures only for
 * a caller who may read every company of the upload; a restricted reviewer
 * gets only its companies (`withheld` counts the others, no names).
 */
export interface BulkUploadSummaryDTO {
  /** Send-time counts within the current reader’s scope; absent for uploads predating the breakdown. */
  boundaryExclusions?: BulkBoundaryExclusion[];
  uploadId: string;
  unit: string;
  companies: Array<{ subsidiaryId: string; packages: number; total: FuelPackageSummaryLineDTO }>;
  /** Rows excluded for the whole upload (a total row, a repeat…), counted once. */
  excluded: Array<{ reason: BulkSkipReason; rows: number }>;
  /** Null for a restricted caller: the upload-wide total is not theirs to see. */
  uploadTotal: FuelPackageSummaryLineDTO | null;
  sourceVersusSent?: { source: BulkQuantityDTO; sent: BulkQuantityDTO } | null;
  /** Companies of the upload outside the caller's scope. */
  withheld: number;
}

/**
 * `GET /fuel-batches/:id/package-rows` keeps its filters and paging
 * (`FuelPackageRowFilters`); `GET /fuel-batches/:id/package-rows.xlsx` (PR3)
 * exports every row the same filters keep, in the same package scope.
 */
export type FuelPackageRowsExportQuery = Omit<FuelPackageRowFilters, 'offset' | 'limit'>;
