/**
 * Fuel bulk upload (inc28-fuel-bulk, INC-2.8, INC-2.9 §3): the three provider
 * sources, the fuel-name rule, the one fuel × usage → record map, the Shell
 * half-month, the invoice reference a batch is keyed by, the row states and
 * the function that decides them, and the fuel upload's limits. The API, the
 * adapters, the database and the web read these, so a preview, a stored row
 * and a screen agree.
 *
 * No runtime import from `./index`: `index.ts` re-exports this module.
 */
import type { ActivityRecordStatus, Category, RecordApprover } from './index';
import type { FuelPackageDTO } from './bulk-upload';
import type { PendingRouting } from './review-assignment';
import { RECORD_INVOICE_NO_MAX_LENGTH } from './record-references';

// ── Sources ─────────────────────────────────────────────────────────────────

/**
 * The provider files a fuel upload reads (INC-2.8 §1): a Shell fuel-card
 * export, a Petrol Ofisi `SatisListesi`, a tanker deliveries file.
 */
export const FUEL_SOURCES = ['shell', 'petrol_ofisi', 'tanker'] as const;
export type FuelSource = (typeof FUEL_SOURCES)[number];

/** The card sources: one usage per upload, on-road preselected on the screen (C3). */
export const FUEL_CARD_SOURCES = ['shell', 'petrol_ofisi'] as const satisfies readonly FuelSource[];
export type FuelCardSource = (typeof FUEL_CARD_SOURCES)[number];

export function isFuelCardSource(value: unknown): value is FuelCardSource {
  return typeof value === 'string' && (FUEL_CARD_SOURCES as readonly string[]).includes(value);
}

/**
 * What an import (`import_batches.source`) is: the TonyAI template, one of
 * the fuel sources, or a bulk upload (phase3 D9). The template import's
 * endpoints list and serve only `template` (D14).
 */
export const BULK_IMPORT_SOURCE = 'bulk' as const;
export const IMPORT_SOURCES = ['template', ...FUEL_SOURCES, BULK_IMPORT_SOURCE] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

/**
 * What a fuel batch (`fuel_batches.source`) is: a provider batch of a fuel
 * source, or an upload's package (`bulk`, phase3 D9), which has no account,
 * invoice, sequence or single usage.
 */
export const FUEL_BATCH_SOURCES = [...FUEL_SOURCES, BULK_IMPORT_SOURCE] as const;
export type FuelBatchSource = (typeof FUEL_BATCH_SOURCES)[number];

// ── Fuels and usages ────────────────────────────────────────────────────────

/** The fuels a provider file's rows are recognised as (INC-2.8 §2; LPG and MGO "ileride"). */
export const FILE_FUELS = ['diesel', 'petrol'] as const;
export type FileFuel = (typeof FILE_FUELS)[number];

export function isFileFuel(value: unknown): value is FileFuel {
  return typeof value === 'string' && (FILE_FUELS as readonly string[]).includes(value);
}

/** The fuels the manual entry offers on the Türkiye set (INC-2.8 §8, the v2.4 variants). */
export const MANUAL_FUELS = ['diesel', 'petrol', 'lpg', 'marine_gas_oil'] as const;
export type ManualFuel = (typeof MANUAL_FUELS)[number];

/**
 * The usages a person declares (INC-2.8 §5, §8): on-road and off-road are
 * Mobile Combustion; stationary or generator is the `Fuel` category. A card
 * upload carries one; a tanker delivery and a batch carry one each.
 */
export const FUEL_USAGES = ['on_road', 'off_road', 'stationary'] as const;
export type FuelUsage = (typeof FUEL_USAGES)[number];

export function isFuelUsage(value: unknown): value is FuelUsage {
  return typeof value === 'string' && (FUEL_USAGES as readonly string[]).includes(value);
}

/** The usage the card upload's screen preselects (INC-2.8 §5). Never assumed by the API. */
export const FUEL_CARD_DEFAULT_USAGE: FuelUsage = 'on_road';

/**
 * Marine gas oil's one usage (C15): shown fixed, "Marine (vessel)", never a
 * choice, and never a usage a file or a batch declares.
 */
export const FUEL_MARINE_USAGE = 'marine' as const;
export type FuelEntryUsage = FuelUsage | typeof FUEL_MARINE_USAGE;

const foldFuelName = (raw: string): string =>
  raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ı/g, 'i')
    .toLowerCase();

const DIESEL_MARKERS = ['motorin', 'diesel', 'dizel'] as const;
const PETROL_MARKERS = ['kursunsuz', 'benzin'] as const;

/**
 * The fuel a provider's product name is (INC-2.8 §2): by rule, not by list,
 * whatever the case and the Turkish characters. A name containing MOTORİN,
 * DIESEL or DİZEL is diesel; KURŞUNSUZ or BENZİN petrol. A name matching
 * neither rule, or both, is nothing (B11): its rows wait in the tray and are
 * never guessed.
 */
export function recogniseFuel(raw: string | null | undefined): FileFuel | null {
  if (typeof raw !== 'string') return null;
  const name = foldFuelName(raw);
  const diesel = DIESEL_MARKERS.some((marker) => name.includes(marker));
  const petrol = PETROL_MARKERS.some((marker) => name.includes(marker));
  if (diesel === petrol) return null;
  return diesel ? 'diesel' : 'petrol';
}

/** Where one fuel and usage is recorded, and the units it is priced in (D6). */
export interface FuelRecordTarget {
  category: Extract<Category, 'Mobile Combustion' | 'Fuel'>;
  activityType: string;
  /** The units the pair is priced in, the first the one a new record starts on. No unit is converted. */
  units: readonly string[];
  /** Whether a card or tanker file may produce this pair: files hold litres of diesel and petrol only. */
  fromFiles: boolean;
}

const LITRES = Object.freeze(['litres'] as const);

const target = (
  category: FuelRecordTarget['category'],
  activityType: string,
  units: readonly string[],
  fromFiles: boolean,
): FuelRecordTarget => Object.freeze({ category, activityType, units, fromFiles });

/**
 * D6's table, the one map the API, the form and the adapters read. A pair
 * absent here has no factor and is never offered or estimated: LPG off-road,
 * and marine gas oil with any usage but its fixed one. No stored activity type
 * is renamed.
 */
const FUEL_RECORD_TARGETS: Readonly<Record<ManualFuel, Partial<Record<FuelEntryUsage, FuelRecordTarget>>>> =
  Object.freeze({
    diesel: {
      on_road: target('Mobile Combustion', 'on_road_diesel', LITRES, true),
      off_road: target('Mobile Combustion', 'off_road_diesel', LITRES, true),
      stationary: target('Fuel', 'diesel', LITRES, true),
    },
    petrol: {
      on_road: target('Mobile Combustion', 'on_road_petrol', LITRES, true),
      off_road: target('Mobile Combustion', 'off_road_petrol', LITRES, true),
      stationary: target('Fuel', 'petrol', LITRES, true),
    },
    lpg: {
      on_road: target('Mobile Combustion', 'on_road_lpg', LITRES, false),
      stationary: target('Fuel', 'lpg', Object.freeze(['kg'] as const), false),
    },
    // `MARINE_GAS_OIL_UNITS`, spelled out: no runtime import from `./index` (a spec pins them equal).
    marine_gas_oil: {
      marine: target('Mobile Combustion', 'marine_gas_oil', Object.freeze(['kg', 'tonnes'] as const), false),
    },
  });

const own = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

/** The pairs of a fuel, or none for a name this build does not know (never an inherited key). */
const pairsOf = (fuel: string): Partial<Record<FuelEntryUsage, FuelRecordTarget>> =>
  own(FUEL_RECORD_TARGETS, fuel) ? FUEL_RECORD_TARGETS[fuel as ManualFuel] : {};

/** The record a fuel and usage become, or null for a pair the library does not price (D6). */
export function fuelRecordTarget(fuel: ManualFuel, usage: FuelEntryUsage): FuelRecordTarget | null {
  const pairs = pairsOf(fuel);
  return own(pairs, usage) ? pairs[usage]! : null;
}

/** The usages offered for a fuel, in D6's order (C15). Marine gas oil answers its one fixed usage. */
export function fuelUsagesFor(fuel: ManualFuel): readonly FuelEntryUsage[] {
  const pairs = pairsOf(fuel);
  return ([...FUEL_USAGES, FUEL_MARINE_USAGE] as const).filter((usage) => own(pairs, usage));
}

/**
 * A manual record's fuel when it is entered in litres (inc29-evidence-assistant C6, INC-2.8 §6; the API's record comparison and the review sheet's panel read this one rule): the
 * fuel whose D6 pair is the record's category and activity type, priced in
 * litres. Null for any other record — LPG in kilograms, marine gas oil, another
 * category.
 */
export function manualLitresFuel(record: { category: string; activityType: string | null; activityUnit: string }): ManualFuel | null {
  if (record.activityUnit !== 'litres' || record.activityType === null) return null;
  for (const fuel of MANUAL_FUELS) {
    for (const usage of fuelUsagesFor(fuel)) {
      const target = fuelRecordTarget(fuel, usage);
      if (target && target.category === record.category && target.activityType === record.activityType && target.units.includes('litres')) return fuel;
    }
  }
  return null;
}

/**
 * The fuel the evidence assistant compares a manual record on (C6): its litres
 * fuel, when the reader can name that fuel on an invoice — diesel or petrol, the
 * fuel-name rule's two (INC-2.8 §2). On-road LPG in litres has no invoice rule,
 * so an LPG figure would be unread, not missing: no comparison rather than a
 * false "possible difference" (review of PR B, third round). Null otherwise.
 */
export function assistantRecordFuel(record: { fuelBatchId?: string | null; category: string; activityType: string | null; activityUnit: string }): FileFuel | null {
  if (record.fuelBatchId) return null;
  const fuel = manualLitresFuel(record);
  return fuel !== null && isFileFuel(fuel) ? fuel : null;
}

// ── Periods and invoices ────────────────────────────────────────────────────

/** A transaction date as the file writes it, with no time-zone shift (D4). */
export interface FuelLocalDate {
  year: number;
  /** 1–12. */
  month: number;
  /** 1–31. */
  day: number;
}

/** Shell's half-month (C2): days 1–15 are the first, 16 to the month's end the second. */
export function shellHalfMonth(day: number): 1 | 2 {
  return day <= 15 ? 1 : 2;
}

/** The longest invoice reference stored: a batch's records carry it as `input.invoice_no` (C17). */
export const FUEL_INVOICE_REF_MAX_LENGTH = RECORD_INVOICE_NO_MAX_LENGTH;

/**
 * A Shell invoice's reference within its account (D1): the half-month of the
 * transaction date, `2025-03-1` or `2025-03-2`. Shell rows carry no invoice
 * number (INC-2.8 §1); Duman invoices each account per half-month (§6).
 */
export function shellInvoiceRef(date: FuelLocalDate): string {
  return `${date.year}-${String(date.month).padStart(2, '0')}-${shellHalfMonth(date.day)}`;
}

const SHELL_INVOICE_REF = /^(\d{4})-(0[1-9]|1[0-2])-([12])$/;

/** The year, month and half of a Shell invoice reference, or null when it is not one. */
export function parseShellInvoiceRef(ref: string): { year: number; month: number; half: 1 | 2 } | null {
  const match = SHELL_INVOICE_REF.exec(ref);
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]), half: match[3] === '1' ? 1 : 2 };
}

// ── Row states ──────────────────────────────────────────────────────────────

/**
 * A stored fuel row's state (D8). `assigned` rows are in a batch; `excluded`
 * rows are an associate's, outside Scope 1 and in their invoice's rows only;
 * `withdrawn` rows are kept and count nowhere.
 */
export const FUEL_ROW_STATES = [
  'waiting_account',
  'excluded',
  'waiting_fuel',
  'ready',
  'held',
  'assigned',
  'withdrawn',
] as const;
export type FuelRowState = (typeof FUEL_ROW_STATES)[number];

/** The live rows of an invoice: what its stored litres add up (D13). */
export const FUEL_INVOICE_ROW_STATES = ['assigned', 'excluded'] as const satisfies readonly FuelRowState[];

// ── Accounts and batches ────────────────────────────────────────────────────

/** A fuel account's mapping (D1): never seen mapped, proposed by the tool (C4), confirmed by a person. */
export const FUEL_ACCOUNT_STATES = ['unmatched', 'proposed', 'confirmed'] as const;
export type FuelAccountState = (typeof FUEL_ACCOUNT_STATES)[number];

/** A batch's lifecycle (D9): a record's statuses, and `withdrawn` for a draft or returned batch taken back (C14). */
export const FUEL_BATCH_STATUSES = ['draft', 'submitted', 'under_review', 'approved', 'rejected', 'withdrawn'] as const;
export type FuelBatchStatus = (typeof FUEL_BATCH_STATUSES)[number];

/** The statuses in which a batch's author changes it (C9, C14): its rows may join it, its files and declarations change. */
export const FUEL_BATCH_OPEN_STATUSES = ['draft', 'rejected'] as const satisfies readonly FuelBatchStatus[];

// ── Row codes ───────────────────────────────────────────────────────────────

/**
 * Why a formation step held a row (D8 row 6), stored in `fuel_rows.hold_reason`
 * (the column and its CHECK stay with the legacy rows; no screen words them
 * since the Fuel files page went, phase3 task 10.5):
 * outside the holder's scope (B4), or the record service's own refusal under
 * the bulk import's name. `unexpected` is a refusal the server did not
 * anticipate, as for the template import.
 */
export const FUEL_HOLD_REASONS = [
  'fuel_out_of_scope',
  'period_locked',
  'category_not_granted',
  'single_entry_period_conflict',
  'no_factor',
  'entity_closed_to_data_entry',
  'slot_holds_untyped',
  'unexpected',
] as const;
export type FuelHoldReason = (typeof FUEL_HOLD_REASONS)[number];

// ── Limits ──────────────────────────────────────────────────────────────────

/**
 * The retired fuel upload's limits (C18), confirmed by inc28 task 10.4's
 * measurement of a file of the documented scale (44,902 rows, 3.2 MB: read in
 * 2.0 s, stored in 4.5 s, 560 batches formed in one 17.2 s step); the bulk
 * upload's file limits equal them (`BULK_FILE_MAX_SIZE_BYTES`,
 * `BULK_FILE_MAX_ROWS`). The template import keeps its own
 * (`BULK_UPLOAD_MAX_ROWS`, `BULK_UPLOAD_MAX_SIZE_BYTES`).
 */
export const FUEL_UPLOAD_MAX_ROWS = 60_000;
export const FUEL_UPLOAD_MAX_SIZE_BYTES = 32 * 1024 * 1024;

// ── DTOs ────────────────────────────────────────────────────────────────────
//
// Litres travel as decimal text (`"669.38"`), with the precision the file gave
// (the column is an unconstrained `numeric`): a sum of 45,000 rows is never a
// float, and no digit is rounded away. The Fuel files page's DTOs (accounts,
// previews, uploads, the tray, take-over) went with the page (phase3 task 10.5).

/** Rows and litres of one group of rows. */
export interface FuelRowCountDTO {
  rows: number;
  litres: string;
}

/**
 * A batch as the lists and its sheet read it (D10): a provider batch formed
 * before phase3, or an upload's package (`source` `bulk`, phase3 D9), which
 * has no account, invoice, sequence or single usage and carries `package`.
 */
export interface FuelBatchDTO {
  id: string;
  source: FuelBatchSource;
  subsidiaryId: string;
  subsidiaryName: string;
  /** A provider batch's account; null for a package. */
  accountId: string | null;
  /** '' for a package. */
  accountCode: string;
  /** '' for a package. */
  accountName: string;
  /** `Fatura Numarası`, the Shell half-month (`2025-03-1`) or `EVRAK NO`; null for a package. */
  invoiceRef: string | null;
  /** 1 for an invoice's first batch; a further batch of it counts on (C9); null for a package. */
  sequence: number | null;
  /** Whether the invoice has another live batch (C9, "this invoice has other batches"); false for a package. */
  hasSiblings: boolean;
  /** A provider batch's one usage; null for a package, whose records each name theirs. */
  usage: FuelUsage | null;
  category: Extract<Category, 'Mobile Combustion' | 'Fuel'>;
  status: FuelBatchStatus;
  /** Actual sender when recorded. Historical responses may omit this field. */
  submittedBy?: string | null;
  submittedByName?: string | null;
  canCompleteHandover?: boolean;
  /** The holder who formed it: its records' author (C8). */
  createdBy: string;
  createdByName: string | null;
  /** The uploaders of the imports its rows came from (C8), read apart from the author. */
  uploaders: Array<{ id: string; name: string | null }>;
  /** The reporting company TA025 derived from the author; null when it is the batch's own company (C11). */
  reportingSubsidiaryId: string | null;
  reportingSubsidiaryName: string | null;
  /** Who decides it (D10); null unless submitted or under review. */
  approver: RecordApprover | null;
  /** PR2 (item 27): a pending package's routing (its current attempt's stored queue, or `unassigned`). */
  routing?: PendingRouting;
  submittedAt: string | null;
  submissionCount: number;
  reviewedBy: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  varianceReason: string | null;
  withdrawnBy: string | null;
  withdrawnAt: string | null;
  withdrawnReason: string | null;
  rowCount: number | null;
  litres: string | null;
  /** Sum of its live records' figures; null when none is calculated. */
  tCo2e: number | null;
  evidenceCount: number;
  /**
   * The months its rows fall in, oldest first: what the review queue shows a
   * batch covers without opening it (opening takes it into review; D10, sixth
   * review of WP9 PR B). For a package, its monthly periods only; a yearly
   * period is in `package.periodRange`.
   */
  periods: Array<{ year: number; month: number }>;
  /** An upload's package's own facts (phase3 D9, fuel-batch-review); null for a provider batch. */
  package: FuelPackageDTO | null;
  createdAt: string;
  updatedAt: string;
}

/** One record of a batch on its sheet: each keeps its own status after a void or a lock. */
export interface FuelBatchRecordDTO {
  id: string;
  reportingYear: number;
  /** `monthly`, or `annual` for a package's yearly record (phase3 D9). */
  reportingPeriod: 'monthly' | 'annual';
  /** 1–12; null for a yearly record. */
  month: number | null;
  /** A package's records name their usage through it (`on_road_diesel`, …). */
  activityType: string;
  status: ActivityRecordStatus;
  litres: string;
  tCo2e: number | null;
}

/** `GET /fuel-batches/:id`. */
export interface FuelBatchDetailDTO extends FuelBatchDTO {
  records: FuelBatchRecordDTO[];
  evidence: Array<{ id: string; fileName: string }>;
}

/** A row of a batch (`GET /fuel-batches/:id/rows`, paged). No card number, station or plate is stored. */
export interface FuelBatchRowDTO {
  id: string;
  /** The import it was first stored by. */
  importId: string;
  row: number;
  /** As the file wrote it, no time zone (`2025-03-31T23:50:00`); null for a tanker delivery. */
  transactionAt: string | null;
  year: number;
  month: number;
  rawFuel: string | null;
  fuel: FileFuel | null;
  litres: string;
  state: FuelRowState;
}

/** `GET /fuel-batches` and `/metadata` filters (D10). */
export interface FuelBatchFilters {
  status?: FuelBatchStatus;
  subsidiaryId?: string;
  /** The batches the caller decides (the review queue's default). */
  awaitingMyDecision?: boolean;
  /** phase3 (design D6): the company queue (default) or a masterkey's queue. */
  queue?: 'company' | 'masterkey';
  /** The caller's own batches. */
  mine?: boolean;
  /**
   * Every batch awaiting a decision — submitted or under review — as one list
   * in submission order (the review queue's "show all"; one cursor, so its
   * pages follow the oldest submission first; sixth review of WP9 PR B).
   */
  inReview?: boolean;
  /**
   * `GET /fuel-batches` only: `fuelBatchCursor` of the last batch already
   * loaded; the next page starts right after it in the list's order
   * (`FUEL_BATCH_PAGE` a page; `/metadata` answers the total). It carries
   * that batch's sort values as the page showed them, so a batch that leaves
   * an earlier page, or is recalled, never makes a later page skip one or end
   * early (WP9 PR B review, P2: one upload can form hundreds).
   */
  after?: string;
}

/** `GET /fuel-batches` answers at most this many batches a call. */
export const FUEL_BATCH_PAGE = 200;

const ISO_MS = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';
const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** An ISO instant as the API writes it, and only a real one: 2025-02-30 is no instant (third review, P2). */
function instantOf(text: string): Date | null {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text ? date : null;
}

/** `POST /fuel-batches/bulk-submit` takes at most this many batches a call; the screen sends more in parts. */
export const FUEL_BULK_SUBMIT_MAX = 200;

/** A batch's place in either list order: its creation, its submission and its id, as the list answered them. */
export function fuelBatchCursor(batch: { id: string; createdAt: string; submittedAt: string | null }): string {
  return `${batch.createdAt}~${batch.submittedAt ?? ''}~${batch.id}`;
}

/** A cursor's shape: two ISO instants (the second may be empty) and an id. */
export const FUEL_BATCH_CURSOR_SHAPE = new RegExp(`^${ISO_MS}~(?:${ISO_MS})?~${UUID_TEXT}$`, 'i');

/** A cursor as `fuelBatchCursor` writes it; null for anything else (the API answers 400). */
export function parseFuelBatchCursor(cursor: string): { createdAt: Date; submittedAt: Date | null; id: string } | null {
  if (!FUEL_BATCH_CURSOR_SHAPE.test(cursor)) return null;
  const [createdText, submittedText, id] = cursor.split('~') as [string, string, string];
  const createdAt = instantOf(createdText);
  const submittedAt = submittedText === '' ? null : instantOf(submittedText);
  if (!createdAt || (submittedText !== '' && !submittedAt)) return null;
  return { createdAt, submittedAt, id: id.toLowerCase() };
}

export interface FuelBatchMetadataDTO {
  total: number;
}

/**
 * `PATCH /fuel-batches/:id/declarations` (author; draft or returned; D13):
 * the usage, and for a tanker batch its fuel, year and month.
 */
export interface UpdateFuelBatchDeclarationsRequest {
  usage: FuelUsage;
  fuel?: FileFuel;
  year?: number;
  month?: number;
}

/** `POST /fuel-batches/:id/submit`: the flagged fuels' one reason (D12). */
export interface SubmitFuelBatchRequest {
  varianceReason?: string;
}

/** `POST /fuel-batches/:id/withdraw` (C14). */
export interface WithdrawFuelBatchRequest {
  reason: string;
}

/**
 * `POST /fuel-batches/bulk-submit`: several batches, each its own step; the
 * answer names each refusal. A batch's review, approval and return take the
 * record's bodies (`StartReviewInput`, `ApproveInput`, `RejectInput`), naming
 * the batch's submission.
 */
export interface BulkSubmitFuelBatchesRequest {
  batchIds: string[];
}

export interface BulkSubmitFuelBatchesResultDTO {
  submitted: string[];
  failed: Array<{ batchId: string; code: string }>;
}
