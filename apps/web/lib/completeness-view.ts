// The dashboard explains the completeness status returned by the API.
import type {
  CategoryCompleteness,
  CellCoverage,
  CompletenessSlot,
} from "@/lib/types";
import { formatNumber } from "@/lib/i18n/number";
import type { ViewCopy } from "@/lib/i18n/view-translator";
import type { RecordWords } from "@/lib/vocabulary";

/** The `completeness` catalogue keys this module words its sentences with. */
export type CompletenessKey =
  | "listAnd"
  | `slot.${SlotState}`
  | "theReportedYear"
  | "reason.unattributedOne"
  | "reason.unattributedMany"
  | "reason.outOfScopeOne"
  | "reason.outOfScopeMany"
  | "reason.nonMonthlyOne"
  | "reason.nonMonthlyMany"
  | "reason.missingEvidenceOne"
  | "reason.missingEvidenceMany"
  | "reviewNoteOne"
  | "reviewNoteMany"
  | "unreviewedOne"
  | "unreviewedMany"
  | "badge.invoicesOne"
  | "badge.invoicesMany"
  | "badge.entriesOne"
  | "badge.entriesMany"
  | "duplicateOne"
  | "duplicateMany";

/** The module's copy, and the words a record's values are shown by. */
export interface CompletenessCopy extends ViewCopy<CompletenessKey> {
  words: RecordWords;
}

/** `A, B and C` in the copy's language. */
export function joinList(items: readonly string[], { t }: Pick<CompletenessCopy, "t">): string {
  return items.length > 1
    ? t("listAnd", { head: items.slice(0, -1).join(", "), last: items[items.length - 1] })
    : (items[0] ?? "");
}

/**
 * What one `(location, month)` slot is, for a reader.
 *
 * Four states, from two booleans plus the company-level month list:
 * - `accepted`  — an invoice is in and a reviewer has accepted it
 * - `awaiting`  — an invoice is in and nobody has reviewed it yet (DE-2)
 * - `company`   — the month is recorded for the WHOLE COMPANY, so this site's
 *                 slot is still open, but keying it here would double-count
 * - `open`      — nothing recorded
 *
 * `awaiting` cannot occur where `covered` is false: the API derives it as a
 * subset of the covered set, so the fourth combination is unreachable rather
 * than merely unexpected.
 */
export type SlotState = "accepted" | "awaiting" | "company" | "open";

export function slotState(
  slot: CompletenessSlot,
  companyLevelMonths: readonly string[],
): SlotState {
  if (slot.covered) return slot.awaitingReview ? "awaiting" : "accepted";
  return companyLevelMonths.includes(slot.month.toLowerCase())
    ? "company"
    : "open";
}

/** Three letters is all a twelve-column strip has room for. */
export const SHORT_MONTH = (month: string) => month.slice(0, 3);

/** Never colour alone — at this size the panel must survive greyscale. */
export const SLOT_GLYPH: Record<SlotState, string> = {
  accepted: "✓",
  awaiting: "◐",
  company: "◆",
  open: "·",
};

export function slotDescription(state: SlotState, { t }: CompletenessCopy): string {
  return t(`slot.${state}`);
}

/**
 * Why `covered` falls short of `required` — the committed records that exist
 * but close no slot.
 *
 * Takes a `CellCoverage`, which `CategoryCompleteness` extends, so the cell
 * tooltip and the drill-down share these sentences instead of keeping two
 * near-identical copies that drifted in wording and in ordering.
 *
 * Each line names a real count from the response. Nothing here is inferred: a
 * shortfall the API cannot explain would be a shortfall the user cannot act on.
 */
export function shortfallReasons(
  coverage: CellCoverage,
  reportingYear: number | null,
  { t, locale }: CompletenessCopy,
): string[] {
  const reasons: string[] = [];
  const say = (one: CompletenessKey, many: CompletenessKey, c: number, values: Record<string, string | number> = {}) =>
    c === 1 ? t(one, values) : t(many, { count: formatNumber(c, locale), ...values });
  if (coverage.unattributedRecords > 0) {
    reasons.push(say("reason.unattributedOne", "reason.unattributedMany", coverage.unattributedRecords));
  }
  if (coverage.outOfScopeRecords > 0) {
    const year = reportingYear === null ? t("theReportedYear") : String(reportingYear);
    reasons.push(say("reason.outOfScopeOne", "reason.outOfScopeMany", coverage.outOfScopeRecords, { year }));
  }
  if (coverage.nonMonthlyRecords > 0) {
    reasons.push(say("reason.nonMonthlyOne", "reason.nonMonthlyMany", coverage.nonMonthlyRecords));
  }
  if (coverage.missingEvidenceRecords > 0) {
    reasons.push(say("reason.missingEvidenceOne", "reason.missingEvidenceMany", coverage.missingEvidenceRecords));
  }
  return reasons;
}

/**
 * Why a category with every slot closed still is not finished (round-1 DE-2).
 *
 * Without this a cell reads 24/24 and is still amber with nothing on screen
 * accounting for it — the exact "unexplained amber" the shortfall lines above
 * exist to prevent, reintroduced by the review gate.
 */
export function reviewNote(awaitingReviewSlots: number, { t, locale }: CompletenessCopy): string | null {
  if (awaitingReviewSlots <= 0) return null;
  return awaitingReviewSlots === 1
    ? t("reviewNoteOne")
    : t("reviewNoteMany", { count: formatNumber(awaitingReviewSlots, locale) });
}

/**
 * Why a cell with no invoice denominator is not finished (WP19).
 *
 * The counterpart to `reviewNote` for the branch that counts RECORDS instead of
 * slots — the eight yes/no categories, and every invoice category on a
 * subsidiary-measured row. That branch has no shortfall counters at all, so
 * without this line its amber has nothing on screen accounting for it.
 *
 * Also used on an invoice cell whose slots are all accepted while a record that
 * closed none of them still waits: the slot sentence is silent about exactly
 * that case, and it is the reason such a cell is amber.
 *
 * Counts committed records only. It is deliberately not comparable with the
 * cell's entry count, which includes drafts nobody has been asked to review.
 */
export function unreviewedRecordsNote(awaitingReviewRecords: number, { t, locale }: CompletenessCopy): string | null {
  if (awaitingReviewRecords <= 0) return null;
  return awaitingReviewRecords === 1
    ? t("unreviewedOne")
    : t("unreviewedMany", { count: formatNumber(awaitingReviewRecords, locale) });
}

/**
 * The review sentence for one cell, in whichever unit that cell can speak —
 * one decision, three surfaces.
 *
 * SLOTS when the cell has a denominator and months are waiting, because naming
 * months is more use than counting the rows behind them. RECORDS otherwise:
 * that is the only unit a cell without a denominator has, and the only one that
 * can see a record which closed no slot at all.
 *
 * Never both. They count different things, and a cell printing "3 invoices are
 * keyed in…" beside "4 awaiting review" invites a reader to find a discrepancy
 * that is not there — which is exactly what the dashboard cell did between the
 * tooltip and its own accessible name before this existed.
 */
export function reviewSentence(
  input: {
    awaitingReviewSlots?: number;
    awaitingReviewRecords: number;
  },
  copy: CompletenessCopy,
): string | null {
  const slots = input.awaitingReviewSlots ?? 0;
  return slots > 0
    ? reviewNote(slots, copy)
    : unreviewedRecordsNote(input.awaitingReviewRecords, copy);
}

/**
 * The same choice, compressed to a badge — for an accessible name or a corner
 * of a row, where the full sentence does not fit.
 *
 * Carries its unit. "1 awaiting review" beside a fraction counted in invoices
 * reads as one of those invoices, which is the confusion this whole pair of
 * counters exists to avoid.
 */
export function reviewBadge(
  input: {
    awaitingReviewSlots?: number;
    awaitingReviewRecords: number;
  },
  { t, locale }: CompletenessCopy,
): string | null {
  const slots = input.awaitingReviewSlots ?? 0;
  if (slots > 0) {
    const count = formatNumber(slots, locale);
    return slots === 1 ? t("badge.invoicesOne", { count }) : t("badge.invoicesMany", { count });
  }
  const records = input.awaitingReviewRecords;
  if (records <= 0) return null;
  const count = formatNumber(records, locale);
  return records === 1 ? t("badge.entriesOne", { count }) : t("badge.entriesMany", { count });
}

/**
 * Months recorded BOTH at a site and for the whole company.
 *
 * Both rows feed the emissions total and nothing downstream deduplicates, so
 * these months are already double-counted — as opposed to the `company` slot
 * state, which warns about one that *would* be. The distinction matters because
 * the grid stops rendering `company` for such a month the moment the site
 * record lands: the warning would otherwise disappear exactly when the harm
 * has occurred.
 */
export function duplicatedMonths(category: CategoryCompleteness): string[] {
  if (category.companyLevelMonths.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const loc of category.locations) {
    for (const m of loc.months) {
      const key = m.month.toLowerCase();
      if (!m.covered || seen.has(key)) continue;
      if (!category.companyLevelMonths.includes(key)) continue;
      seen.add(key);
      out.push(m.month);
    }
  }
  return out;
}

export function duplicateNote(months: readonly string[], copy: CompletenessCopy): string | null {
  if (months.length === 0) return null;
  const list = joinList(months.map(copy.words.period), copy);
  return months.length === 1 ? copy.t("duplicateOne", { list }) : copy.t("duplicateMany", { list });
}
