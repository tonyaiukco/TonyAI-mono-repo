import { mayProceedToPreview, type BulkEligibilityDTO, type BulkEligibilityMark, type BulkEligibilityReasonDTO } from "@/lib/types";
import { isAnswered, valueQuestions, type BulkAnswersState, type BulkFlowState } from "@/lib/bulk-flow-view";
import type { BulkValuesRequest } from "@/lib/bulk-requests";

/**
 * The values step's verdict (phase3-round2 PR2, tasks 5.1/5.2; spec
 * `bulk-upload` "Final eligibility determines whether a draft exists"): the
 * current answers are sent with the values request whenever they change, and
 * the step shows what the API answers — still to answer, a final zero, or a
 * positive count. Only a final, positive count opens the preview
 * (`mayProceedToPreview`). Keys are in the `bulkFlow` namespace. Tested in
 * `bulk-eligibility-view.spec.ts`.
 */

/** How long the step waits after the last answer before asking for the verdict. */
export const VERDICT_DEBOUNCE_MS = 400;

/**
 * The identity of a values request: the verdict on screen answers the request
 * with this key; a different key means the answers changed since and the
 * verdict is asked again. The selection (`bulkSelection`: the upload, its
 * sheet and header row) is part of it, so another draft, or the same file's
 * other sheet or header row, with the same column positions and answers is
 * never taken for one already answered (review of PR #412).
 */
export function verdictRequestKey(selection: string, request: BulkValuesRequest): string {
  return JSON.stringify({ selection, request });
}

/** The selection and the body a request key names (`verdictRequestKey`'s inverse). */
export function parseVerdictRequestKey(key: string): { selection: string; request: BulkValuesRequest } {
  return JSON.parse(key) as { selection: string; request: BulkValuesRequest };
}

/** A file value whose rows are not taken: the file's spelling, and a label only where the API discloses one. */
export interface NotTakenValue {
  key: string;
  /** What the screen names it: the disclosed label, else the file's spelling. */
  shown: string;
  /** The file's spelling, beside a label that differs from it; null otherwise. */
  fileSpelling: string | null;
  rows: number;
  mark: Extract<BulkEligibilityMark, "outside_access" | "unknown" | "ambiguous">;
}

export type EligibilityPanel =
  /** The API sent no verdict (an API from before PR2): the step behaves as before. */
  | { kind: "none" }
  /** The answers changed and the verdict is being asked again. */
  | { kind: "checking" }
  /** Values still to answer: no count is final. */
  | { kind: "unresolved"; pendingValues: number; sourceRows: number }
  /** A final zero: nothing in the file may be entered by this uploader. */
  | { kind: "zero"; sourceRows: number; reasons: BulkEligibilityReasonDTO[]; values: NotTakenValue[]; outsideAccess: boolean }
  /**
   * A positive count: that many rows may be previewed and sent. The rows not
   * taken are explained as for a zero (item 29), and `outsideAccess` asks for
   * the masterkey guidance.
   */
  | { kind: "positive"; rows: number; sourceRows: number; reasons: BulkEligibilityReasonDTO[]; values: NotTakenValue[]; outsideAccess: boolean };

/**
 * The values whose rows are not taken: an entity outside the uploader's
 * access, and an unknown or ambiguous name the user did not answer with an
 * entity (out of scope or skipped). Most rows first.
 */
export function notTakenValues(eligibility: BulkEligibilityDTO, answers: Pick<BulkAnswersState, "entities">): NotTakenValue[] {
  const out: NotTakenValue[] = [];
  for (const v of eligibility.values) {
    if (v.mark !== "outside_access" && v.mark !== "unknown" && v.mark !== "ambiguous") continue;
    if (v.mark !== "outside_access" && answers.entities[v.key]?.answer === "entity") continue;
    const label = v.label?.trim() || null;
    out.push({
      key: v.key,
      shown: label ?? v.name,
      fileSpelling: label !== null && label !== v.name ? v.name : null,
      rows: v.rows,
      mark: v.mark,
    });
  }
  return out.sort((a, b) => b.rows - a.rows || a.shown.localeCompare(b.shown));
}

/** The reasons rows are not taken, with their counts; most rows first, none with zero rows. */
export function notTakenReasons(reasons: readonly BulkEligibilityReasonDTO[]): BulkEligibilityReasonDTO[] {
  return reasons.filter((r) => r.rows > 0).sort((a, b) => b.rows - a.rows || a.reason.localeCompare(b.reason));
}

/**
 * Whether a final verdict leaves rows outside the uploader's access: a value
 * marked `outside_access`, or rows counted under that reason. The step then
 * points to the masterkey.
 */
export function hasOutsideAccess(reasons: readonly BulkEligibilityReasonDTO[], values: readonly NotTakenValue[]): boolean {
  return values.some((v) => v.mark === "outside_access") || reasons.some((r) => r.reason === "outside_access" && r.rows > 0);
}

/**
 * What the values step shows of the verdict. `fresh`: it answers the answers
 * on screen. Nothing is called outside access before the verdict is final:
 * `checking` and `unresolved` carry no value list.
 */
export function eligibilityPanel(
  eligibility: BulkEligibilityDTO | undefined,
  fresh: boolean,
  answers: Pick<BulkAnswersState, "entities">,
): EligibilityPanel {
  if (!eligibility) return { kind: "none" };
  if (!fresh) return { kind: "checking" };
  if (eligibility.state === "unresolved") {
    return { kind: "unresolved", pendingValues: eligibility.pendingValues, sourceRows: eligibility.sourceRows };
  }
  const reasons = notTakenReasons(eligibility.notTaken);
  const values = notTakenValues(eligibility, answers);
  const outsideAccess = hasOutsideAccess(reasons, values);
  if (eligibility.rows === 0) return { kind: "zero", sourceRows: eligibility.sourceRows, reasons, values, outsideAccess };
  return { kind: "positive", rows: eligibility.rows, sourceRows: eligibility.sourceRows, reasons, values, outsideAccess };
}

/**
 * Whether a verdict leaves a resumable draft (a final, positive count). A
 * change either way (a draft made, or retired by a later zero or unresolved
 * verdict) changes the recent uploads, which are read again.
 */
export function verdictMakesDraft(eligibility: BulkEligibilityDTO | undefined): boolean {
  return eligibility !== undefined && mayProceedToPreview(eligibility);
}

/** Whether the recent uploads are read again after a verdict: a draft was made or kept, or one was retired. */
export function recentUploadsChanged(previousDraft: boolean, eligibility: BulkEligibilityDTO | undefined): boolean {
  return previousDraft || verdictMakesDraft(eligibility);
}

/** Whether the last verdict read on screen for an upload left a draft. */
export interface LastVerdictDraft {
  uploadId: string;
  draft: boolean;
}

/**
 * Every verdict the values step reads — the first one, read on entering the
 * step, as much as each one after an answer changed (review N5) — goes
 * through here: it answers what to remember for the upload and whether the
 * recent uploads are read again. An upload not yet checked here may be a
 * resumed draft, so its first verdict counts as following a draft.
 *
 * `draft` means "may be a draft": a positive count makes it so and a final
 * zero ends it, but an unresolved verdict only demotes a draft, which a later
 * zero still retires — so it keeps what was remembered (review fix 4: positive
 * → unresolved → zero reads the recent uploads again at the zero).
 */
export function afterVerdict(
  last: LastVerdictDraft | null,
  uploadId: string,
  eligibility: BulkEligibilityDTO | undefined,
): { last: LastVerdictDraft; refreshRecent: boolean } {
  const previous = last?.uploadId === uploadId ? last.draft : true;
  const draft = eligibility?.state === "unresolved" ? previous : verdictMakesDraft(eligibility);
  return { last: { uploadId, draft }, refreshRecent: recentUploadsChanged(previous, eligibility) };
}

/**
 * Whether Next opens the preview: every question answered, nothing busy, and
 * — with a verdict — a fresh, final, positive count. An API from before PR2
 * (no verdict) keeps the earlier rule (every question answered).
 */
export function valuesNextEnabled(input: {
  eligibility: BulkEligibilityDTO | undefined;
  fresh: boolean;
  answered: number;
  total: number;
  busy: boolean;
}): boolean {
  if (input.busy || input.answered < input.total) return false;
  if (!input.eligibility) return true;
  return input.fresh && mayProceedToPreview(input.eligibility);
}

/**
 * The values step's questions answered and asked: each value to answer, and
 * for a file with no company column the one entity of every row.
 */
export function valuesProgress(state: Pick<BulkFlowState, "values" | "answers" | "columns" | "fileValues">): { answered: number; total: number } {
  if (!state.values) return { answered: 0, total: 0 };
  const questions = valueQuestions(state.values);
  const fileEntity = (state.columns?.entity ?? null) === null;
  const answered = questions.filter((q) => isAnswered(q, state.answers)).length + (fileEntity && state.fileValues.entity?.entityKey ? 1 : 0);
  return { answered, total: questions.length + (fileEntity ? 1 : 0) };
}
