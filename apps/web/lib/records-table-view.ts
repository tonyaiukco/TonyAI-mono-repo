/**
 * The records table under the Data Entry form (UAT round 2, BUG-R2-05): which
 * records it asks the API for, and what a row's evidence cell says.
 *
 * Filters are applied by the API, never to the loaded page, so every page —
 * the first and each Load more — honours them (LP4-05's contract: no client
 * filtering of a partial list).
 */
import { needsEvidenceBeforeSubmit } from "@/lib/types";
import type { ActivityRecordPageFilters, ActivityRecordStatus, Category } from "@/lib/types";

export type YearFilter = number | "all";

/**
 * What the user picked in the table's filters, for one subsidiary. Until the
 * user picks a year, the year shown follows the form's reporting year
 * (`yearPinned` false); after it, the pick stays. Another subsidiary starts
 * from scratch.
 */
export interface RecordsFilterState {
  subsidiaryId: string;
  yearPinned: boolean;
  year: YearFilter;
  status: ActivityRecordStatus | "all";
  category: Category | "all";
}

/** The filters as the table shows and sends them. */
export interface RecordsFilter {
  year: YearFilter;
  status: ActivityRecordStatus | "all";
  category: Category | "all";
}

export function blankRecordsFilter(subsidiaryId: string): RecordsFilterState {
  return { subsidiaryId, yearPinned: false, year: "all", status: "all", category: "all" };
}

/**
 * The filters in force: a state saved for another subsidiary counts as none,
 * and an unpinned year is the form's.
 */
export function resolveRecordsFilter(
  state: RecordsFilterState,
  subsidiaryId: string,
  formYear: number,
): RecordsFilter {
  const own = state.subsidiaryId === subsidiaryId ? state : blankRecordsFilter(subsidiaryId);
  return {
    year: own.yearPinned ? own.year : formYear,
    status: own.status,
    category: own.category,
  };
}

/** One filter changed by the user. Any year pick, All years included, pins it. */
export function pickRecordsFilter(
  state: RecordsFilterState,
  subsidiaryId: string,
  change: Partial<RecordsFilter>,
): RecordsFilterState {
  const own = state.subsidiaryId === subsidiaryId ? state : blankRecordsFilter(subsidiaryId);
  return {
    ...own,
    ...(change.year !== undefined ? { year: change.year, yearPinned: true } : {}),
    ...(change.status !== undefined ? { status: change.status } : {}),
    ...(change.category !== undefined ? { category: change.category } : {}),
  };
}

/** The API filters for the table, without the subsidiary or a cursor. */
export function recordsQuery(filter: RecordsFilter): Omit<ActivityRecordPageFilters, "subsidiaryId"> {
  return {
    ...(filter.year !== "all" ? { year: filter.year } : {}),
    ...(filter.status !== "all" ? { status: [filter.status] } : {}),
    ...(filter.category !== "all" ? { category: filter.category } : {}),
  };
}

/**
 * The years the year filter offers: the form's range, plus a pinned year
 * outside it (a deep link may open, say, 2010). Without it the filter in force
 * would match no option and show blank while it still narrows the table.
 */
export function recordsYearOptions(base: readonly number[], filter: RecordsFilter): number[] {
  const years = [...base];
  if (filter.year !== "all" && !years.includes(filter.year)) years.push(filter.year);
  return years.sort((a, b) => b - a);
}

/** True when a filter narrows the list, so an empty table means "nothing matches". */
export function isNarrowed(filter: RecordsFilter): boolean {
  return filter.year !== "all" || filter.status !== "all" || filter.category !== "all";
}

export type EvidenceCell = { kind: "count"; count: number } | { kind: "missing" };

/**
 * A row's evidence: its file count, or "missing" where the category requires a
 * file and the record has none. The rule is the shared evidence-required list
 * (K3, BUG-R2-02), not a copy. A voided record's figure counts towards nothing,
 * so it is never shown as missing a file.
 */
export function evidenceCell(row: {
  category: string;
  evidenceCount: number;
  activityValue?: number;
  parameters?: unknown;
  status: ActivityRecordStatus;
}): EvidenceCell {
  if (row.status !== "voided" && needsEvidenceBeforeSubmit(row)) {
    return { kind: "missing" };
  }
  return { kind: "count", count: row.evidenceCount };
}

/**
 * The way to the records table from the top of Data Entry (UAT round 4,
 * BUG-15, screen part): the table sits under the form and Bulk upload, several
 * screens down, and users did not find what they had entered.
 */

/** The id of the records table's heading: where the control at the top lands. */
export const RECORDS_HEADING_ID = "records-table-heading";

/**
 * What the control says: the subsidiary's record count, that it has none yet,
 * or neither while the count is not known (still loading, or refused as too
 * broad). It leads to the table in all three.
 */
export function entriesJumpWording(total: number | null): { key: "jump.count"; count: number } | { key: "jump.none" } | { key: "jump.unknown" } {
  if (total === null) return { key: "jump.unknown" };
  return total > 0 ? { key: "jump.count", count: total } : { key: "jump.none" };
}

/** The part of a document `jumpToRecords` uses, so a test can stand in for it. */
export interface JumpTarget {
  scrollIntoView(options: { behavior: "auto" | "smooth"; block: "start" }): void;
  focus(options: { preventScroll: boolean }): void;
}

/**
 * Brings the records table into view and puts keyboard focus on its heading,
 * so a keyboard or screen-reader user lands there too. No animated scroll for
 * a user whose system asks for reduced motion. Returns whether there was a
 * table to go to.
 */
export function jumpToRecords(
  find: (id: string) => JumpTarget | null,
  reducedMotion: boolean,
): boolean {
  const heading = find(RECORDS_HEADING_ID);
  if (!heading) return false;
  heading.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
  // The scroll above places it; focus must not jump there first and cancel the animation.
  heading.focus({ preventScroll: true });
  return true;
}

/**
 * A fuel package's record in the entered-records table (inc28-fuel-bulk D16;
 * phase3 fuel-batch-review): marked, and opening its package's sheet in place
 * of the record's own edit, delete, submit, recall and file actions. The
 * package's id; null for any other record.
 */
export function fuelPackageOf(row: { fuelBatchId?: string | null }): string | null {
  return row.fuelBatchId ? row.fuelBatchId : null;
}
