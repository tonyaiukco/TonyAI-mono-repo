import { selectsDecisionReceiver } from "./record-lifecycle-view";
import {
  fuelBatchCursor,
  FUEL_BATCH_OPEN_STATUSES,
  can,
  mayDecideRecord,
  type PackageSkipTotalDTO,
  type FuelBatchDTO,
  type FuelBatchStatus,
  type FuelPackageDTO,
  type FuelPackagePeriodDTO,
  type FuelPackageRowFilters,
  type FuelUsage,
  type ManualFuel,
  type RecordApprover,
} from "@/lib/types";

/**
 * A fuel batch's actions as the screens offer them (inc28-fuel-bulk D9, D11,
 * D13, D16). The batch is decided as one record of its author and owning
 * company is, so the review side reads the record rule (`mayDecideRecord`)
 * with the batch's approver. The server decides every step again.
 */

export interface Viewer {
  id: string;
  role: string;
  selectedMembership?: string | null;
  selectedAuthorityRoot?: string | null;
}

const isOpen = (status: FuelBatchStatus) => (FUEL_BATCH_OPEN_STATUSES as readonly string[]).includes(status);

export interface BatchActions {
  submit: boolean;
  recall: boolean;
  files: boolean;
  withdraw: boolean;
  /** Take into review, approve, return. */
  decide: boolean;
}

export function batchActions(batch: Pick<FuelBatchDTO, "status" | "createdBy" | "approver"> & Partial<Pick<FuelBatchDTO, "subsidiaryId" | "routing">>, viewer: Viewer | null | undefined): BatchActions {
  if (!viewer) return { submit: false, recall: false, files: false, withdraw: false, decide: false };
  const author = batch.createdBy === viewer.id;
  const open = isOpen(batch.status);
  return {
    submit: author && open,
    // Only a submitted batch nobody has opened; review closes recall (D9).
    recall: author && batch.status === "submitted",
    files: author && open,
    // The author, or a masterkey (C14): the batch and its records leave the inventory; its rows stay readable.
    withdraw: open && (author || can(viewer.role, "fuel_rows.take_over")),
    decide:
      (batch.status === "submitted" || batch.status === "under_review") &&
      can(viewer.role, "record.decide") &&
      selectsDecisionReceiver(viewer, batch) &&
      mayDecideRecord(viewer, batch, batch.approver),
  };
}

/** "Revised": a pending batch submitted more than once (as a record's mark). */
export function isRevised(batch: Pick<FuelBatchDTO, "status" | "submissionCount">): boolean {
  return (batch.status === "submitted" || batch.status === "under_review") && batch.submissionCount >= 2;
}

/** A batch's title: the invoice and, for a further batch of it, its sequence. */
export function batchTitle(batch: Pick<FuelBatchDTO, "invoiceRef" | "sequence">): string {
  // An upload's package has no invoice or sequence (phase3 D9).
  if (batch.invoiceRef === null || batch.sequence === null) return batch.invoiceRef ?? "";
  return batch.sequence > 1 ? `${batch.invoiceRef} · #${batch.sequence}` : batch.invoiceRef;
}

/** One submission of one batch: a resubmission is another (WP9 PR B review, P1). */
export function reviewKey(batch: Pick<FuelBatchDTO, "id" | "submittedAt">): string {
  return `${batch.id}@${batch.submittedAt ?? ""}`;
}

/**
 * Whether opening this batch from the review queue takes it into review: a
 * submitted batch the viewer decides, at a submission this sheet has not
 * taken already — so a batch returned and resubmitted is taken again, and
 * one reopened at the same submission is not.
 */
export function takesIntoReview(
  batch: Pick<FuelBatchDTO, "id" | "status" | "submittedAt" | "createdBy" | "approver"> & Partial<Pick<FuelBatchDTO, "subsidiaryId" | "routing">>,
  viewer: Viewer | null | undefined,
  taken: ReadonlySet<string>,
): boolean {
  return batch.status === "submitted" && batchActions(batch, viewer).decide && !taken.has(reviewKey(batch));
}

/**
 * A batch list loaded page by page, per filter (the review queue asks for
 * two statuses at once): each filter's batches so far and its total from
 * `/metadata` (WP9 PR B review, P2 — one upload can form hundreds).
 */
export interface PagedBatches {
  lists: FuelBatchDTO[][];
  totals: number[];
}

/** Each filter's cursor for its next page (its last batch's place), or null once its list is complete. */
export function nextCursors(paged: PagedBatches): Array<string | null> {
  return paged.lists.map((list, i) => (list.length > 0 && list.length < (paged.totals[i] ?? 0) ? fuelBatchCursor(list[list.length - 1]!) : null));
}

export function hasMoreBatches(paged: PagedBatches): boolean {
  return nextCursors(paged).some((cursor) => cursor !== null);
}

/**
 * A filter's next page added: appended, a batch already listed kept once, and
 * a page shorter than a full one ends the list (its total is what is listed),
 * so a batch that left the list meanwhile never leaves "Load more" stuck.
 */
export function withPage(paged: PagedBatches, index: number, page: readonly FuelBatchDTO[], pageSize: number): PagedBatches {
  const lists = paged.lists.map((list, i) => (i === index ? appendPage(list, page) : list));
  const totals = paged.totals.map((total, i) => (i === index && page.length < pageSize ? lists[i]!.length : total));
  return { lists, totals };
}

/** A page appended to a filter's list; a batch already listed (moved between pages) is kept once. */
export function appendPage(list: readonly FuelBatchDTO[], page: readonly FuelBatchDTO[]): FuelBatchDTO[] {
  const seen = new Set(list.map((b) => b.id));
  return [...list, ...page.filter((b) => !seen.has(b.id))];
}

/** How many batches are shown, and of how many. */
export function shownOf(paged: PagedBatches): { shown: number; total: number } {
  return {
    shown: paged.lists.reduce((n, l) => n + l.length, 0),
    total: paged.totals.reduce((n, t) => n + t, 0),
  };
}

/**
 * The months a batch covers, as the review queue names them (D10): each
 * "Mar 2025" in the reader's locale, oldest first (sixth review of WP9 PR B).
 */
export function periodsLabel(periods: ReadonlyArray<{ year: number; month: number }>, localeTag: string): string {
  const format = new Intl.DateTimeFormat(localeTag, { month: "short", year: "numeric", timeZone: "UTC" });
  return periods.map((p) => format.format(new Date(Date.UTC(p.year, p.month - 1, 1)))).join(", ");
}

// ── The package card and the package sheet's row table (phase3 fuel-batch-review) ──

/** An upload's package: a batch that carries `package` (D9). A provider batch formed before phase3 carries none. */
export type PackageBatch = FuelBatchDTO & { package: FuelPackageDTO };

export function isPackage(batch: FuelBatchDTO): batch is PackageBatch {
  return batch.package !== null && batch.package !== undefined;
}

/** A package's period as the card and the row table name it: "Mar 2025", or the year for a yearly period. */
export function packagePeriodLabel(period: FuelPackagePeriodDTO, localeTag: string): string {
  if (period.month === null) return String(period.year);
  return periodsLabel([{ year: period.year, month: period.month }], localeTag);
}

const samePeriod = (a: FuelPackagePeriodDTO, b: FuelPackagePeriodDTO) => a.year === b.year && a.month === b.month;

/**
 * What the review queue's card states of a package ("The package card states
 * what a reviewer needs"): its entity (and the company, when the entity is a
 * location), the first and last period, the row count, the totals by fuel,
 * tCO₂e, the evidence files, the uploader, whether a central reporter entered
 * it, and its upload's out-of-scope and skipped rows. No evidence-reading
 * mark: the card compares nothing ("A package shows no evidence-reading
 * indicator").
 */
export interface PackageCardFacts {
  kind: "package";
  id: string;
  entity: string;
  /** The company, named only when the entity is one of its locations. */
  company: string | null;
  /** The first and last period; `last` null when the package covers one period; null when it holds no row. */
  periods: { first: string; last: string | null } | null;
  rows: number | null;
  unit: string;
  totalsByFuel: Array<{ fuel: ManualFuel; rows: number; quantity: string | null }>;
  tCo2e: number | null;
  evidence: Array<{ id: string; fileName: string }>;
  uploader: string | null;
  centralReporter: boolean;
  outOfScope: PackageSkipTotalDTO;
  skipped: PackageSkipTotalDTO;
  fileName: string;
  status: FuelBatchStatus;
  revised: boolean;
  approver: RecordApprover | null;
}

export function packageCard(batch: PackageBatch, localeTag: string): PackageCardFacts {
  const pkg = batch.package;
  const range = pkg.periodRange;
  return {
    kind: "package",
    id: batch.id,
    entity: pkg.entityName,
    company: pkg.locationId === null ? null : batch.subsidiaryName,
    periods: range
      ? {
          first: packagePeriodLabel(range.first, localeTag),
          last: samePeriod(range.first, range.last) ? null : packagePeriodLabel(range.last, localeTag),
        }
      : null,
    rows: batch.rowCount,
    unit: pkg.unit,
    totalsByFuel: pkg.totalsByFuel,
    tCo2e: batch.tCo2e,
    evidence: pkg.evidence,
    uploader: pkg.uploader.name,
    centralReporter: pkg.enteredByCentralReporter,
    outOfScope: pkg.upload.outOfScope,
    skipped: pkg.upload.skipped,
    fileName: pkg.fileName,
    status: batch.status,
    revised: isRevised(batch),
    approver: batch.approver,
  };
}

/**
 * A provider batch formed before phase3 (no `package`): still listed and
 * decidable as before (D9 "Legacy"), shown by its invoice, account and usage.
 */
export interface LegacyCardFacts {
  kind: "legacy";
  id: string;
  company: string;
  title: string;
  account: string;
  usage: FuelUsage | null;
  /** The months its rows fall in, oldest first. */
  months: string;
  rows: number | null;
  litres: string | null;
  tCo2e: number | null;
  author: string | null;
  status: FuelBatchStatus;
  revised: boolean;
  approver: RecordApprover | null;
}

export function legacyCard(batch: FuelBatchDTO, localeTag: string): LegacyCardFacts {
  return {
    kind: "legacy",
    id: batch.id,
    company: batch.subsidiaryName,
    title: batchTitle(batch),
    // The account's code and name; a name equal to its code once.
    account: batch.accountName && batch.accountName !== batch.accountCode ? `${batch.accountCode} — ${batch.accountName}` : batch.accountCode,
    usage: batch.usage,
    months: periodsLabel(batch.periods, localeTag),
    rows: batch.rowCount,
    litres: batch.litres,
    tCo2e: batch.tCo2e,
    author: batch.createdByName,
    status: batch.status,
    revised: isRevised(batch),
    approver: batch.approver,
  };
}

export function cardFacts(batch: FuelBatchDTO, localeTag: string): PackageCardFacts | LegacyCardFacts {
  return isPackage(batch) ? packageCard(batch, localeTag) : legacyCard(batch, localeTag);
}

/** The row table's page (`GET /fuel-batches/:id/package-rows`). */
export const PACKAGE_ROW_PAGE = 50;

/**
 * The row table's filters as the screen holds them ("A package's rows are
 * shown in a table"): a fuel, a usage, a period (`""` all, `y:2025` the yearly
 * rows of 2025, `m:2025-03` March 2025) and text inside the plate.
 */
export interface PackageRowFilterState {
  fuel: ManualFuel | "";
  usage: FuelUsage | "";
  period: string;
  plate: string;
}

export const EMPTY_PACKAGE_ROW_FILTERS: PackageRowFilterState = Object.freeze({ fuel: "", usage: "", period: "", plate: "" }) as PackageRowFilterState;

export function hasRowFilters(state: PackageRowFilterState): boolean {
  return state.fuel !== "" || state.usage !== "" || state.period !== "" || state.plate.trim() !== "";
}

/** A period option's value: `y:2025` for a yearly period, `m:2025-03` for a month. */
export function periodValue(period: FuelPackagePeriodDTO): string {
  return period.month === null ? `y:${period.year}` : `m:${period.year}-${String(period.month).padStart(2, "0")}`;
}

/** The request for one page of the rows the filters keep. Nothing the user left empty is sent. */
export function packageRowQuery(state: PackageRowFilterState, offset = 0, limit = PACKAGE_ROW_PAGE): FuelPackageRowFilters {
  const query: FuelPackageRowFilters = { offset, limit };
  if (state.fuel) query.fuel = state.fuel;
  if (state.usage) query.usage = state.usage;
  const yearly = /^y:(\d{4})$/.exec(state.period);
  const monthly = /^m:(\d{4})-(\d{2})$/.exec(state.period);
  if (yearly) {
    query.year = Number(yearly[1]);
    query.annual = true;
  } else if (monthly) {
    query.year = Number(monthly[1]);
    query.month = Number(monthly[2]);
  }
  const plate = state.plate.trim();
  if (plate) query.plate = plate.slice(0, 64);
  return query;
}

/** At most this many period options: a package's range is a year or two of months. */
const MAX_PERIOD_OPTIONS = 240;

/**
 * The period filter's options, from the package's first to its last period:
 * each month between them, or each year for a package of yearly rows.
 */
export function periodOptions(range: FuelPackageDTO["periodRange"]): FuelPackagePeriodDTO[] {
  if (!range) return [];
  const { first, last } = range;
  if (first.month === null || last.month === null) {
    const out: FuelPackagePeriodDTO[] = [];
    for (let year = first.year; year <= last.year && out.length < MAX_PERIOD_OPTIONS; year += 1) out.push({ year, month: null });
    return out;
  }
  const out: FuelPackagePeriodDTO[] = [];
  let year = first.year;
  let month = first.month;
  while ((year < last.year || (year === last.year && month <= last.month)) && out.length < MAX_PERIOD_OPTIONS) {
    out.push({ year, month });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return out;
}

/** A row's time as the file wrote it (no zone), or its period when the period was given for the file. */
export function rowWhen(row: { at: string | null; period: FuelPackagePeriodDTO }, localeTag: string): string {
  return row.at ? row.at.replace("T", " ") : packagePeriodLabel(row.period, localeTag);
}

/**
 * A signed evidence URL that downloads the file under its name: Storage
 * answers `download=<name>` with an attachment, where the plain URL opens the
 * file in the browser. Anything that is not an absolute URL is left as is.
 */
export function evidenceDownloadUrl(signedUrl: string, fileName: string): string {
  try {
    const url = new URL(signedUrl);
    url.searchParams.set("download", fileName);
    return url.toString();
  } catch {
    return signedUrl;
  }
}

// ── Reading a page of rows ──────────────────────────────────────────────────

/**
 * One rows table's reads: each read carries a ticket (`ask`), and only the
 * answer to the latest ticket is kept, so an answer to an earlier filter or
 * page never overwrites a later one's.
 */
export interface RowsReadState<P> {
  /** The latest read's ticket. */
  asked: number;
  /** The page the screen shows, or null when there is none to show. */
  page: P | null;
  status: "loading" | "ready" | "failed";
}

export type RowsReadAction<P> =
  | { type: "ask"; ticket: number }
  | { type: "answered"; ticket: number; page: P }
  | { type: "failed"; ticket: number };

export function rowsReadStart<P>(): RowsReadState<P> {
  return { asked: 0, page: null, status: "loading" };
}

export function rowsReadReducer<P>(state: RowsReadState<P>, action: RowsReadAction<P>): RowsReadState<P> {
  switch (action.type) {
    case "ask":
      return { ...state, asked: action.ticket, status: "loading" };
    case "answered":
      return action.ticket === state.asked ? { ...state, page: action.page, status: "ready" } : state;
    case "failed":
      // A failed read clears what an earlier filter answered: its rows and total are not this filter's.
      return action.ticket === state.asked ? { ...state, page: null, status: "failed" } : state;
  }
}

/** What the table shows: a spinner, the failure with a retry, no row, or the rows (dimmed while the next read runs). */
export type RowsShown<P> =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "page"; page: P; stale: boolean };

export function rowsShown<P>(state: RowsReadState<P>): RowsShown<P> {
  if (state.status === "failed") return { kind: "failed" };
  if (state.page === null) return { kind: "loading" };
  return { kind: "page", page: state.page, stale: state.status === "loading" };
}
