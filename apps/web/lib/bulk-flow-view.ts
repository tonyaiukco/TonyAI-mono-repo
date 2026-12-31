/**
 * The bulk upload's screen logic (phase3 design D9, D12; spec `bulk-upload`,
 * `fuel-batch-review` "A package is sent only with evidence"), kept out of
 * React so a spec can pin it:
 *
 * - the four steps and the choices held between them (`bulkFlowReducer`):
 *   the file is stored once as a draft, and every later step names the draft
 *   by id, so going back never asks for the file again;
 * - the requests built from those choices (`valuesRequest`, `choicesRequest`),
 *   which keep an answer only while its value is still in the file;
 * - one question per distinct value (`valueQuestions`);
 * - the send: packages formed (resumed while a step stops), the evidence held
 *   in the browser uploaded to each package, and only a package with evidence
 *   submitted (`sendBulkUpload`, `finishPackages`);
 * - "Son yüklemeler", the overlap notes, the entry boxes and who sees
 *   "Kayıtlı eşleştirmeler".
 *
 * No English here: sentences come from the `bulkFlow` catalogue the screen
 * passes (`ViewCopy`).
 */
import {
  BULK_OUT_OF_SCOPE,
  BULK_SKIP_ANSWER,
  CATEGORIES,
  FUEL_BULK_SUBMIT_MAX,
  centralReporterGrantOf,
  can,
  opensBulkUpload,
  type AuthUser,
  type BulkCategoryDefinition,
  type BulkColumnsDTO,
  type BulkEntityOptionDTO,
  type BulkEntityValueDTO,
  type BulkFieldValueDTO,
  type BulkPackagesResultDTO,
  type BulkPeriodOverlapDTO,
  type BulkPreviewDTO,
  type BulkRecentUploadDTO,
  type BulkSendResultDTO,
  type BulkSubmitFuelBatchesResultDTO,
  type BulkUploadDTO,
  type BulkUploadFileDTO,
  type BulkUploadPackageDTO,
  type BulkUsageValueDTO,
  type BulkValuesDTO,
  type FuelBatchStatus,
  type FuelPackagesEvidenceUploadDTO,
  type Locale,
} from "@/lib/types";
import { grantEntryBoxes, isCentralReporterSession } from "@/lib/entry-categories-view";
import { NUMBER_SEPARATORS, formatNumber } from "@/lib/i18n/number";
import type { ViewCopy } from "@/lib/i18n/view-translator";
import type {
  BulkAnswersChoice,
  BulkChoicesRequest,
  BulkSendRequest,
  BulkColumnChoice,
  BulkEntityAnswer,
  BulkFileValuesChoice,
  BulkValuesRequest,
} from "@/lib/bulk-requests";

// ── The entry boxes ─────────────────────────────────────────────────────────

/** "Manuel giriş" and "Toplu yükleme" (spec "Bulk upload is offered where its category opens it"). */
export type EntryMode = "manual" | "bulk";

/**
 * The boxes a category's data entry offers: manual entry, and bulk upload as
 * well where the category opens it and the person may author records. Every
 * other category — Electricity among them — offers manual entry alone.
 */
export function entryModesFor(category: string, mayAuthor: boolean): EntryMode[] {
  return mayAuthor && opensBulkUpload(category) ? ["manual", "bulk"] : ["manual"];
}

/**
 * The boxes offered under the session's membership: as `entryModesFor`, and
 * under the central reporter membership (item 27; spec `central-reporting`
 * "Two categories") Bulk upload only where the SELECTED company grants the
 * category (Mobile Combustion) — none before a company is chosen.
 */
export function entryModesForSession(
  category: string,
  mayAuthor: boolean,
  user: Pick<AuthUser, "access" | "selectedMembership"> | null | undefined,
  subsidiaryId: string,
): EntryMode[] {
  const modes = entryModesFor(category, mayAuthor);
  if (!isCentralReporterSession(user) || modes.length === 1) return modes;
  const box = subsidiaryId ? grantEntryBoxes(user, subsidiaryId).find((b) => b.category === category) : undefined;
  return box?.bulk ? modes : ["manual"];
}

/** The mode shown: bulk only while the category still offers it. */
export function effectiveEntryMode(chosen: EntryMode, offered: readonly EntryMode[]): EntryMode {
  return offered.includes(chosen) ? chosen : "manual";
}

// ── Who manages the saved choices ───────────────────────────────────────────

/**
 * Whether "Kayıtlı eşleştirmeler" is offered: a masterkey (`bulk_mapping.manage`),
 * or the central reporter membership when its grant ticks a category that
 * opens bulk upload. Anyone else — a company role, an auditor — is not
 * offered it (the API refuses them too).
 */
export function mayManageBulkMappings(
  user: Pick<AuthUser, "role" | "access" | "selectedMembership"> | null | undefined,
): boolean {
  if (!user) return false;
  if (can(user.role, "bulk_mapping.manage")) return true;
  if (!isCentralReporterSession(user)) return false;
  const grant = centralReporterGrantOf(user.access ?? []);
  return grant !== null && grant.categories.some((c) => opensBulkUpload(c));
}

/** The bulk categories a mappings reader manages, in the product's order. */
export function managedBulkCategories(user: Pick<AuthUser, "role" | "access" | "selectedMembership"> | null | undefined): string[] {
  if (!mayManageBulkMappings(user)) return [];
  const bulk = CATEGORIES.filter((c) => opensBulkUpload(c));
  if (can(user!.role, "bulk_mapping.manage")) return [...bulk];
  const grant = centralReporterGrantOf(user!.access ?? []);
  return bulk.filter((c) => grant?.categories.includes(c));
}

/**
 * Whether the uploader's "out of scope", "skip the row" and "not fuel" answers
 * are saved for later uploads (spec "Only a manager of saved choices saves an
 * answer that leaves rows out"): only for a manager of the category's saved
 * choices, as the API's `managesSavedChoices` judges it. For anyone else they
 * apply to this upload only, and the values step says so.
 */
export function savesRowHidingAnswers(user: Pick<AuthUser, "role" | "access" | "selectedMembership"> | null | undefined, category: string): boolean {
  return managedBulkCategories(user).includes(category);
}

// ── The four steps ──────────────────────────────────────────────────────────

export const BULK_STEPS = ["file", "columns", "values", "preview"] as const;
export type BulkStep = (typeof BULK_STEPS)[number];

export interface BulkAnswersState {
  /** Folded name → the answer. */
  entities: Record<string, Omit<BulkEntityAnswer, "key">>;
  /** Folded product name → a fuel, `not_fuel` or `skip`. */
  fuels: Record<string, string>;
  /** Normalised plate or unit number → a usage. */
  usages: Record<string, string>;
}

/**
 * What the screen holds between the steps. The file is not among it: once
 * stored as a draft, `uploadId` names it, and nothing later needs it again.
 */
export interface BulkFlowState {
  uploadId: string | null;
  upload: BulkUploadDTO | null;
  step: BulkStep;
  /** Loaded with the columns step; null until then (and after the sheet or header row changes). */
  columnsInfo: BulkColumnsDTO | null;
  /** Field → 1-based column; null until the columns step's suggestions are taken. */
  columns: BulkColumnChoice | null;
  fileValues: BulkFileValuesChoice;
  answers: BulkAnswersState;
  /** The values step's answer for the current columns; null when they changed since. */
  values: BulkValuesDTO | null;
  /** The preview for the current choices; null when any changed since. */
  preview: BulkPreviewDTO | null;
  /**
   * How many selections (an upload opened, another sheet or header row, a
   * reset) this screen has made: part of `bulkSelection`, so a selection made
   * again (back to sheet 1, the same draft reopened) is still a fresh read.
   */
  selections: number;
}

export const EMPTY_ANSWERS: BulkAnswersState = Object.freeze({ entities: {}, fuels: {}, usages: {} }) as BulkAnswersState;

export const INITIAL_BULK_FLOW: BulkFlowState = Object.freeze({
  uploadId: null,
  upload: null,
  step: "file",
  columnsInfo: null,
  columns: null,
  fileValues: {},
  answers: EMPTY_ANSWERS,
  values: null,
  preview: null,
  selections: 0,
}) as BulkFlowState;

/**
 * The identity of what the screen reads for (review of PR #412): the upload,
 * its sheet and header row, and the selection that made them current. Every
 * response (columns, values, verdict, preview) carries the selection it was
 * asked for and is applied only while it is still the one on screen, so a
 * late answer for another upload, or for the same file's earlier sheet or
 * header row, never fills this one. Null with no upload on screen.
 */
export function bulkSelection(state: Pick<BulkFlowState, "uploadId" | "upload" | "selections">): string | null {
  if (!state.uploadId) return null;
  const file = state.upload?.file ?? null;
  return JSON.stringify({ uploadId: state.uploadId, sheet: file?.sheet.index ?? null, headerRow: file?.headerRow ?? null, n: state.selections });
}

function sameSheetAndHeader(a: BulkUploadDTO | null, b: BulkUploadDTO): boolean {
  return (a?.file?.sheet.index ?? null) === (b.file?.sheet.index ?? null) && (a?.file?.headerRow ?? null) === (b.file?.headerRow ?? null);
}

export type BulkFlowAction =
  /** A file stored as a draft, or a draft resumed from the recent uploads. */
  | { type: "uploaded"; upload: BulkUploadDTO }
  /** Another sheet or header row: the columns are read again. */
  | { type: "fileChanged"; upload: BulkUploadDTO }
  /** The columns read for `selection` (`bulkSelection`): applied only while it is the one on screen. */
  | { type: "columnsLoaded"; selection: string; info: BulkColumnsDTO }
  | { type: "setColumn"; field: string; column: number | null }
  | { type: "setFileValue"; patch: Partial<BulkFileValuesChoice>; clear?: (keyof BulkFileValuesChoice)[] }
  /** The entity of every row, for a file with no company column: asked in the values step, so the values stay. */
  | { type: "setFileEntity"; entityKey: string }
  /** The values (and verdict) read for `selection`: applied only while it is the one on screen. */
  | { type: "valuesLoaded"; selection: string; values: BulkValuesDTO }
  | { type: "answerEntity"; key: string; answer: Omit<BulkEntityAnswer, "key"> | null }
  | { type: "answerFuel"; key: string; answer: string | null }
  | { type: "answerUsage"; key: string; usage: string | null }
  | { type: "previewExpired" }
  /** The preview read for `selection`: applied only while it is the one on screen. */
  | { type: "previewLoaded"; selection: string; preview: BulkPreviewDTO }
  /** A step chosen; with `selection` (a step a response leads to), only while that selection is on screen. */
  | { type: "goTo"; step: BulkStep; selection?: string }
  | { type: "reset" };

/** Whether the screen may show a step with what it holds: an earlier step always; a later one once its data is loaded for the current choices. */
export function stepReachable(state: BulkFlowState, step: BulkStep): boolean {
  switch (step) {
    case "file":
      return true;
    case "columns":
      return state.uploadId !== null && state.columnsInfo !== null && state.columns !== null;
    case "values":
      return stepReachable(state, "columns") && state.values !== null;
    case "preview":
      return stepReachable(state, "values") && state.preview !== null;
  }
}

function withAnswer<V>(map: Record<string, V>, key: string, value: V | null): Record<string, V> {
  const next = { ...map };
  if (value === null) delete next[key];
  else next[key] = value;
  return next;
}

export function bulkFlowReducer(state: BulkFlowState, action: BulkFlowAction): BulkFlowState {
  switch (action.type) {
    case "uploaded":
      // A draft already on screen keeps its choices (unless its sheet or header row is no longer the one they were made for); another starts afresh.
      if (state.uploadId === action.upload.id) {
        if (sameSheetAndHeader(state.upload, action.upload)) return { ...state, upload: action.upload, step: "file" };
        return bulkFlowReducer(state, { type: "fileChanged", upload: action.upload });
      }
      return { ...INITIAL_BULK_FLOW, uploadId: action.upload.id, upload: action.upload, selections: state.selections + 1 };
    case "fileChanged":
      // A new selection: what was read for the earlier sheet or header row, or is still in flight for it, is not this one's.
      return { ...state, upload: action.upload, columnsInfo: null, columns: null, values: null, preview: null, step: "file", selections: state.selections + 1 };
    case "columnsLoaded": {
      if (action.selection !== bulkSelection(state)) return state;
      const suggested: BulkColumnChoice = {};
      for (const f of action.info.fields) if (f.kind !== "automatic") suggested[f.key] = f.column;
      return { ...state, columnsInfo: action.info, columns: state.columns ?? suggested };
    }
    case "setColumn":
      if (state.columns === null) return state;
      return { ...state, columns: { ...state.columns, [action.field]: action.column }, values: null, preview: null };
    case "setFileValue": {
      const fileValues: BulkFileValuesChoice = { ...state.fileValues, ...action.patch };
      for (const key of action.clear ?? []) delete fileValues[key];
      return { ...state, fileValues, values: null, preview: null };
    }
    case "setFileEntity":
      return { ...state, fileValues: { ...state.fileValues, entity: { entityKey: action.entityKey } }, preview: null };
    case "valuesLoaded":
      // An answer for another upload, sheet or header row (one left while its request was in flight) is not this one's.
      if (action.selection !== bulkSelection(state)) return state;
      return { ...state, values: action.values, preview: null };
    case "answerEntity":
      return { ...state, answers: { ...state.answers, entities: withAnswer(state.answers.entities, action.key, action.answer) }, preview: null };
    case "answerFuel":
      return { ...state, answers: { ...state.answers, fuels: withAnswer(state.answers.fuels, action.key, action.answer) }, preview: null };
    case "answerUsage":
      return { ...state, answers: { ...state.answers, usages: withAnswer(state.answers.usages, action.key, action.usage) }, preview: null };
    case "previewExpired":
      return { ...state, step: "columns", values: null, preview: null };
    case "previewLoaded":
      if (action.selection !== bulkSelection(state)) return state;
      return { ...state, preview: action.preview };
    case "goTo":
      if (action.selection !== undefined && action.selection !== bulkSelection(state)) return state;
      return stepReachable(state, action.step) ? { ...state, step: action.step } : state;
    case "reset":
      return { ...INITIAL_BULK_FLOW, selections: state.selections + 1 };
  }
}

// ── The file step ───────────────────────────────────────────────────────────

/** The sheet picker of step 1: one option per tab, a chart sheet listed but not choosable. */
export interface SheetChoice {
  /** The tab the draft was read from (the API's first sheet with data), as the Select's value. */
  selected: string;
  options: { value: string; name: string; selectable: boolean }[];
  /** More than one tab: the user may switch, and is shown the picker. */
  several: boolean;
}

/**
 * The sheet picker as the draft answers it (owner review P2: a workbook whose
 * first sheet is a cover): the picker follows `file.sheet`, so the data sheet
 * the API chose is selected right after the upload, and every worksheet,
 * the cover included, can be chosen.
 */
export function sheetChoice(file: Pick<BulkUploadFileDTO, "sheets" | "sheet"> | null): SheetChoice | null {
  if (!file) return null;
  return {
    selected: String(file.sheet.index),
    options: file.sheets.map((s) => ({ value: String(s.index), name: s.name, selectable: s.worksheet })),
    several: file.sheets.length > 1,
  };
}

// ── The columns step ────────────────────────────────────────────────────────

export type ColumnIssue =
  /** A required field with no column that takes no value for the file (the quantity). */
  | { field: string; issue: "needs_column" }
  /** A required field with neither a column nor a value for the whole file. */
  | { field: string; issue: "needs_column_or_value" }
  /** One column chosen for two fields. */
  | { field: string; issue: "same_column" };

/** Whether a file value stands for the field (the entity is chosen in the values step, never here). */
export function hasFileValue(field: string, fileValues: BulkFileValuesChoice): boolean {
  switch (field) {
    case "plate":
      return (fileValues.plate ?? "").trim() !== "";
    case "fuel":
      return Boolean(fileValues.fuel);
    case "period": {
      const p = fileValues.period;
      if (!p || !Number.isInteger(p.year) || p.year < 2000 || p.year > 2100) return false;
      return p.kind === "annual" || (Number.isInteger(p.month) && p.month! >= 1 && p.month! <= 12);
    }
    case "entity":
      return Boolean(fileValues.entity?.entityKey);
    default:
      return false;
  }
}

/**
 * What stops the columns step going on. A required field the file lacks
 * takes one value for the whole file (a period, a unit number, a fuel); the
 * entity is asked in the values step, from the entities the uploader may write.
 */
export function columnIssues(
  definition: Pick<BulkCategoryDefinition, "fields">,
  columns: BulkColumnChoice,
  fileValues: BulkFileValuesChoice,
): ColumnIssue[] {
  const issues: ColumnIssue[] = [];
  const seen = new Map<number, string>();
  for (const f of definition.fields) {
    if (f.kind === "automatic") continue;
    const column = columns[f.key] ?? null;
    if (column !== null) {
      if (seen.has(column)) issues.push({ field: f.key, issue: "same_column" });
      else seen.set(column, f.key);
      continue;
    }
    if (f.kind !== "required" || f.key === "entity") continue;
    if (!f.fileValue) issues.push({ field: f.key, issue: "needs_column" });
    else if (!hasFileValue(f.key, fileValues)) issues.push({ field: f.key, issue: "needs_column_or_value" });
  }
  return issues;
}

/** Only the file values of fields with no column: a value is never sent beside a column. */
function fileValuesFor(columns: BulkColumnChoice, fileValues: BulkFileValuesChoice): BulkFileValuesChoice | undefined {
  const out: BulkFileValuesChoice = {};
  if ((columns.entity ?? null) === null && fileValues.entity?.entityKey) out.entity = { entityKey: fileValues.entity.entityKey };
  if ((columns.plate ?? null) === null && hasFileValue("plate", fileValues)) out.plate = fileValues.plate!.trim();
  if ((columns.fuel ?? null) === null && hasFileValue("fuel", fileValues)) out.fuel = fileValues.fuel;
  if ((columns.period ?? null) === null && hasFileValue("period", fileValues)) {
    const p = fileValues.period!;
    out.period = p.kind === "annual" ? { kind: "annual", year: p.year } : { kind: "monthly", year: p.year, month: p.month };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The columns the request names: those chosen, none for an automatic field. */
function chosenColumns(columns: BulkColumnChoice): BulkColumnChoice {
  const out: BulkColumnChoice = {};
  for (const [field, column] of Object.entries(columns)) if (column !== null) out[field] = column;
  return out;
}

/** `POST /bulk-uploads/:id/values`. */
export function valuesRequest(state: Pick<BulkFlowState, "columns" | "fileValues">): BulkValuesRequest {
  const columns = state.columns ?? {};
  const fileValues = fileValuesFor(columns, state.fileValues);
  return fileValues ? { columns: chosenColumns(columns), fileValues } : { columns: chosenColumns(columns) };
}

/**
 * `POST /bulk-uploads/:id/preview` and `/send`: every choice the screen holds.
 * An answer is sent only while its value is still among the file's values for
 * the current columns — an answer to a value a changed column took away is
 * kept on screen but not sent. A usage may be given for a recognised road
 * plate (changed in the preview), never for a saved one (changed only on the
 * saved mappings screen).
 */
export function choicesRequest(state: Pick<BulkFlowState, "columns" | "fileValues" | "answers" | "values">): BulkChoicesRequest {
  const base = valuesRequest(state);
  const values = state.values;
  if (!values) return base;
  const entityKeys = new Set(values.entityValues.filter((v) => v.mark === "unknown").map((v) => v.key));
  const fuelKeys = new Set(values.fuelValues.filter((v) => v.mark === "unknown").map((v) => v.key));
  const usageKeys = new Set(values.usageValues.filter((v) => v.mark !== "saved").map((v) => v.key));
  const answers: BulkAnswersChoice = {
    entities: Object.entries(state.answers.entities)
      .filter(([key]) => entityKeys.has(key))
      .map(([key, a]) => (a.answer === "entity" ? { key, answer: "entity" as const, entityKey: a.entityKey } : { key, answer: a.answer })),
    fuels: Object.entries(state.answers.fuels).filter(([key]) => fuelKeys.has(key)).map(([key, answer]) => ({ key, answer })),
    usages: Object.entries(state.answers.usages).filter(([key]) => usageKeys.has(key)).map(([key, usage]) => ({ key, usage })),
  };
  if (answers.entities.length + answers.fuels.length + answers.usages.length === 0) return base;
  return { ...base, answers };
}

// ── The values step ─────────────────────────────────────────────────────────

export type ValueQuestion =
  | { kind: "entity"; key: string; value: BulkEntityValueDTO }
  | { kind: "fuel"; key: string; value: BulkFieldValueDTO }
  | { kind: "usage"; key: string; value: BulkUsageValueDTO };

/**
 * One question per distinct value the product could not settle, whatever
 * the number of rows that carry it: a company or unit name, a product name,
 * a unit number's usage. A value the API lists twice is still asked once.
 */
export function valueQuestions(values: BulkValuesDTO): ValueQuestion[] {
  const out: ValueQuestion[] = [];
  const asked = new Set<string>();
  const ask = (q: ValueQuestion) => {
    const id = `${q.kind}:${q.key}`;
    if (asked.has(id)) return;
    asked.add(id);
    out.push(q);
  };
  for (const v of values.entityValues) if (v.mark === "unknown") ask({ kind: "entity", key: v.key, value: v });
  for (const v of values.fuelValues) if (v.mark === "unknown") ask({ kind: "fuel", key: v.key, value: v });
  for (const v of values.usageValues) if (v.mark === "unknown") ask({ kind: "usage", key: v.key, value: v });
  return out;
}

export function isAnswered(q: ValueQuestion, answers: BulkAnswersState): boolean {
  switch (q.kind) {
    case "entity": {
      const a = answers.entities[q.key];
      return a !== undefined && (a.answer !== "entity" || Boolean(a.entityKey));
    }
    case "fuel":
      return answers.fuels[q.key] !== undefined;
    case "usage":
      return answers.usages[q.key] !== undefined;
  }
}

/** Whether every row needs one entity chosen for the whole file: no entity column, none chosen yet. */
export function needsFileEntity(state: Pick<BulkFlowState, "columns" | "fileValues">): boolean {
  return (state.columns?.entity ?? null) === null && !state.fileValues.entity?.entityKey;
}

/** Questions still open in the values step, the file's entity among them. */
export function openQuestions(state: Pick<BulkFlowState, "columns" | "fileValues" | "answers" | "values">): number {
  if (!state.values) return 0;
  const open = valueQuestions(state.values).filter((q) => !isAnswered(q, state.answers)).length;
  return open + (needsFileEntity(state) ? 1 : 0);
}

/**
 * An entity question's options: the three most similar on top as suggestions
 * (a display order only — nothing is chosen for the user), then every other
 * entity the uploader may write, by name.
 */
export function entityOptionsFor(
  value: Pick<BulkEntityValueDTO, "suggestions">,
  entities: readonly BulkEntityOptionDTO[],
): { suggested: BulkEntityOptionDTO[]; others: BulkEntityOptionDTO[] } {
  const byKey = new Map(entities.map((e) => [e.key, e]));
  const suggested = value.suggestions.map((k) => byKey.get(k)).filter((e): e is BulkEntityOptionDTO => e !== undefined);
  const taken = new Set(suggested.map((e) => e.key));
  const others = entities.filter((e) => !taken.has(e.key)).sort((a, b) => entityLabel(a).localeCompare(entityLabel(b)));
  return { suggested, others };
}

/** An entity's label: a location with its company. */
export function entityLabel(e: Pick<BulkEntityOptionDTO, "name" | "companyName" | "locationId">): string {
  return e.locationId ? `${e.companyName} / ${e.name}` : e.name;
}

/** The select value of an entity answer (`entity:<key>`, `out_of_scope`, `skip`), "" when none. */
export function entityAnswerValue(answer: Omit<BulkEntityAnswer, "key"> | undefined): string {
  if (!answer) return "";
  return answer.answer === "entity" ? `entity:${answer.entityKey ?? ""}` : answer.answer;
}

export function entityAnswerOf(value: string): Omit<BulkEntityAnswer, "key"> | null {
  if (value.startsWith("entity:")) {
    const entityKey = value.slice("entity:".length);
    return entityKey ? { answer: "entity", entityKey } : null;
  }
  if (value === BULK_OUT_OF_SCOPE) return { answer: BULK_OUT_OF_SCOPE };
  if (value === BULK_SKIP_ANSWER) return { answer: BULK_SKIP_ANSWER };
  return null;
}

// ── The preview ─────────────────────────────────────────────────────────────

/** Whether the preview may be sent: nothing left to answer and something to send. Overlap notes never block. */
export function canSendPreview(preview: Pick<BulkPreviewDTO, "unanswered" | "rowsToSend">): boolean {
  const open = preview.unanswered.entities + preview.unanswered.fuels + preview.unanswered.usages;
  return open === 0 && preview.rowsToSend > 0;
}

export type UploadedBeforeKey = "preview.uploadedBefore";

/**
 * The same file sent before (owner decision 2026-12-01, option C): a note,
 * never a refusal — only rows not stored now are sent. A send that would add
 * no row is refused by the API (`bulk_file_uploaded_before`), shown as its
 * error toast.
 */
export function uploadedBeforeNote(preview: Pick<BulkPreviewDTO, "uploadedBefore">, { t }: ViewCopy<UploadedBeforeKey>): string | null {
  return preview.uploadedBefore ? t("preview.uploadedBefore") : null;
}

export type OverlapKey = "overlap.note";

/**
 * The yearly-beside-monthly notes (owner decision 2026-12-01): one line per
 * company, fuel and year, never a refusal. Several usages of one fuel read
 * as one line.
 */
export function overlapNotes(
  overlaps: readonly BulkPeriodOverlapDTO[],
  names: { company: (subsidiaryId: string) => string; fuel: (fuel: string) => string },
  { t }: ViewCopy<OverlapKey>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const o of overlaps) {
    const id = `${o.subsidiaryId}|${o.fuel}|${o.year}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(t("overlap.note", { company: names.company(o.subsidiaryId), fuel: names.fuel(o.fuel), year: String(o.year) }));
  }
  return out;
}

/** An entity's key, as a package and the preview's plan name it: the location's id, else the company's. */
export function packageKey(entity: { subsidiaryId: string; locationId: string | null }): string {
  return entity.locationId ?? entity.subsidiaryId;
}

/**
 * A decimal text as the screens print it, never through a float: the integer
 * part grouped as the locale groups it, every decimal the text holds after
 * the locale's separator. Anything that is not a plain decimal is shown as sent.
 */
export function formatDecimalText(text: string, locale: Locale): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return text;
  const whole = formatNumber(BigInt(m[2]!), locale);
  const fraction = (m[3] ?? "").replace(/0+$/, "");
  return `${m[1]}${whole}${fraction ? `${NUMBER_SEPARATORS[locale].decimal}${fraction}` : ""}`;
}

// ── Evidence held for the packages ──────────────────────────────────────────

/** Files chosen in the preview, held in the browser until the packages exist. */
export interface HeldPackageEvidence<F> {
  /** Entity key (`packageKey`) → files for that package. */
  byPackage: Record<string, F[]>;
  /** "Tüm paketlere ekle": files for every package of the upload. */
  all: F[];
  /** The packages (`packageKey`) that took a file of `all` already: it does not go to them again. */
  taken?: ReadonlyMap<F, ReadonlySet<string>>;
}

export function emptyHeldEvidence<F>(): HeldPackageEvidence<F> {
  return { byPackage: {}, all: [] };
}

/** Whether a package will take evidence on send: a file of its own, or one for every package. */
export function holdsEvidence<F>(held: HeldPackageEvidence<F>, key: string): boolean {
  return held.all.length > 0 || (held.byPackage[key]?.length ?? 0) > 0;
}

// ── Sending ─────────────────────────────────────────────────────────────────

/** A package's state after a send or a resume. */
export type PackageOutcome =
  | { kind: "submitted" }
  /** Not sent: no evidence ("Bu paket için kanıt ekleyin."). */
  | { kind: "needs_evidence" }
  /** The submit was refused for another reason (its code), or an evidence file failed. */
  | { kind: "failed"; code: string }
  /** Already past draft (submitted before, under review, decided). */
  | { kind: "not_open"; status: FuelBatchStatus }
  /**
   * Returned by its approver and not sent again: no document was added to it
   * in this send (phase3-follow-ups-group-a, D9). Opened from its package sheet,
   * where the approver's note is read.
   */
  | { kind: "returned" };

export interface PackageResult extends BulkUploadPackageDTO {
  outcome: PackageOutcome;
  /** Files that could not be attached, each with the refusal's code. */
  evidenceFailures: { fileName: string; code: string }[];
  /**
   * A returned package given a document new to it on this screen: a later send
   * tries it again without the file picked anew (external review 2, D9).
   */
  documentAdded?: boolean;
  /** A returned package's submit refused (its code): shown beside its state, which stays returned. */
  submitRefusal?: string;
}

export interface BulkSendOutcome {
  uploadId: string;
  /** The formation as last read; null when it could not be read (the connection dropped). */
  formation: BulkPackagesResultDTO | null;
  /**
   * The error that stopped formation, when it did, beside what was formed before
   * it or beside none; or the one that kept the whole upload's state from being
   * read after the submission. A resume answers either.
   */
  formationError: unknown;
  packages: PackageResult[];
  /** Rows waiting for a package, or a package not submitted, one the caller may not read too: resumed from "Son yüklemeler". */
  unfinished: boolean;
}

export interface BulkSendDeps<F extends { name: string }> {
  send(uploadId: string, body: BulkSendRequest): Promise<BulkSendResultDTO>;
  formPackages(uploadId: string): Promise<BulkPackagesResultDTO>;
  uploadToPackage(batchId: string, file: F): Promise<unknown>;
  uploadToPackages(batchIds: string[], file: F): Promise<FuelPackagesEvidenceUploadDTO>;
  submitPackages(batchIds: string[]): Promise<BulkSubmitFuelBatchesResultDTO>;
}

/** How many formation steps one send or resume takes before it leaves the rest to "Son yüklemeler". */
export const MAX_FORMATION_STEPS = 50;

const OUTSIDE_SELECTED = "bulk_upload_outside_selected_company";
/** The step ended on a company outside the selected one (D-20261230-08): the next is refused whole, and its answer lost. */
const outsideSelected = (result: BulkPackagesResultDTO) => result.refused.some((r) => r.code === OUTSIDE_SELECTED);

/**
 * Forms the upload's packages until no row waits, a step forms nothing (an
 * entity the record path keeps refusing) or one ends outside the selected
 * company: `first` is the send's own
 * formation, or null when it stopped and must be resumed. Idempotent on the
 * server, so calling again stores nothing twice.
 *
 * A company that left the selected one between two steps has the next refused
 * whole: `formationError` is that refusal, the one answer that says what to do,
 * beside what the steps before it formed (Codex review round 4, F36).
 */
export async function formUntilSettled(
  formPackages: (uploadId: string) => Promise<BulkPackagesResultDTO>,
  uploadId: string,
  first: BulkPackagesResultDTO | null,
): Promise<{ formation: BulkPackagesResultDTO; formationError: unknown }> {
  let formation = first ?? (await formPackages(uploadId));
  for (let step = 1; step < MAX_FORMATION_STEPS && formation.stagedRows > 0 && formation.formed > 0 && !outsideSelected(formation); step += 1) {
    try {
      formation = await formPackages(uploadId);
    } catch (formationError) {
      if (codeOf(formationError) !== OUTSIDE_SELECTED) throw formationError;
      return { formation, formationError };
    }
  }
  return { formation, formationError: null };
}

const OPEN_PACKAGE: readonly FuelBatchStatus[] = ["draft", "rejected"];

/** A package's outcome before anything is sent: a draft waits for evidence, a returned one is returned. */
function initialOutcome(status: FuelBatchStatus): PackageOutcome {
  if (status === "rejected") return { kind: "returned" };
  return OPEN_PACKAGE.includes(status) ? { kind: "needs_evidence" } : { kind: "not_open", status };
}

/**
 * Package ids in groups of at most FUEL_BULK_SUBMIT_MAX, in order: the most
 * `POST /evidence` (`fuelBatchIds`) and `POST /fuel-batches/bulk-submit` take
 * a call (owner review P2: an upload of 201 packages was refused whole).
 */
export function inGroups(ids: readonly string[], size: number = FUEL_BULK_SUBMIT_MAX): string[][] {
  const groups: string[][] = [];
  for (let i = 0; i < ids.length; i += size) groups.push(ids.slice(i, i + size));
  return groups;
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "internal_error";
}

/**
 * The packages' last step: the held evidence uploaded to each open package
 * (the files for every package once, to all of them; each package's own to
 * it), then every open package that has evidence submitted — both calls in
 * groups of FUEL_BULK_SUBMIT_MAX (`inGroups`), their answers merged. A package with
 * none is not submitted and says so. On a resume (`submitUnheld`) a draft
 * package may hold evidence attached before, so it is submitted and the
 * server's `evidence_required` read as the same message. A package its
 * approver returned is sent again only when a held file was attached to it in
 * this send; otherwise it stays returned (phase3-follow-ups-group-a, D9).
 */
export async function finishPackages<F extends { name: string }>(
  deps: Pick<BulkSendDeps<F>, "uploadToPackage" | "uploadToPackages" | "submitPackages">,
  formation: BulkPackagesResultDTO,
  held: HeldPackageEvidence<F>,
  options: { submitUnheld: boolean; previous?: readonly PackageResult[] },
): Promise<PackageResult[]> {
  const before = new Map((options.previous ?? []).map((p) => [p.fuelBatchId, p]));
  const results = new Map<string, PackageResult>();
  for (const p of formation.packages) {
    // A returned package given a new document earlier on this screen keeps that.
    const added = p.status === "rejected" && before.get(p.fuelBatchId)?.documentAdded === true;
    results.set(p.fuelBatchId, {
      ...p,
      outcome: initialOutcome(p.status),
      evidenceFailures: [],
      ...(added ? { documentAdded: true } : {}),
    });
  }
  const open = formation.packages.filter((p) => OPEN_PACKAGE.includes(p.status));
  const attached = new Set<string>();

  // A file for every package goes to those waiting for evidence, never to a
  // returned one: only a document added to that package sends it again (D9).
  const waiting = open.filter((p) => p.status === "draft");
  for (const file of held.all) {
    // One call carries at most FUEL_BULK_SUBMIT_MAX packages: a larger upload goes in groups.
    for (const group of inGroups(waiting.filter((p) => !held.taken?.get(file)?.has(packageKey(p))).map((p) => p.fuelBatchId))) {
      try {
        const answer = await deps.uploadToPackages(group, file);
        for (const a of answer.attached) attached.add(a.fuelBatchId);
        for (const f of answer.failed) results.get(f.fuelBatchId)?.evidenceFailures.push({ fileName: file.name, code: f.code });
      } catch (error) {
        for (const id of group) results.get(id)!.evidenceFailures.push({ fileName: file.name, code: codeOf(error) });
      }
    }
  }
  for (const p of open) {
    for (const file of held.byPackage[packageKey(p)] ?? []) {
      try {
        const answer = await deps.uploadToPackage(p.fuelBatchId, file);
        // A returned package goes again only with a document new to it: a
        // file it already held is no addition (D9; external review P2).
        if (p.status === "rejected" && (answer as { reused?: unknown } | null)?.reused === true) continue;
        attached.add(p.fuelBatchId);
        if (p.status === "rejected") results.get(p.fuelBatchId)!.documentAdded = true;
      } catch (error) {
        results.get(p.fuelBatchId)!.evidenceFailures.push({ fileName: file.name, code: codeOf(error) });
      }
    }
  }

  const toSubmit = open
    .filter((p) => attached.has(p.fuelBatchId) || results.get(p.fuelBatchId)!.documentAdded === true || (options.submitUnheld && p.status === "draft"))
    .map((p) => p.fuelBatchId);
  // A returned package's refusal is shown beside its state, which stays
  // returned with its link to the approver's note (external review 2, D9).
  const refuse = (id: string, code: string) => {
    const r = results.get(id);
    if (!r) return;
    if (r.status === "rejected") r.submitRefusal = code;
    else r.outcome = code === "evidence_required" ? { kind: "needs_evidence" } : { kind: "failed", code };
  };
  for (const group of inGroups(toSubmit)) {
    try {
      const answer = await deps.submitPackages(group);
      for (const id of answer.submitted) {
        const r = results.get(id);
        if (r) {
          r.outcome = { kind: "submitted" };
          r.status = "submitted";
          delete r.submitRefusal;
          delete r.documentAdded;
        }
      }
      for (const f of answer.failed) refuse(f.batchId, f.code);
    } catch (error) {
      for (const id of group) refuse(id, codeOf(error));
    }
  }
  // An evidence file that failed on a package waiting for evidence: the
  // refusal is its state. A returned package stays returned, its link to the
  // approver's note kept, the failure listed under it (external review P2).
  for (const r of results.values()) {
    if (r.outcome.kind === "needs_evidence" && r.evidenceFailures.length > 0) r.outcome = { kind: "failed", code: r.evidenceFailures[0]!.code };
  }
  return formation.packages.map((p) => results.get(p.fuelBatchId)!);
}

/**
 * The packages a file "for every package" goes to (QA review P3-1): drafts
 * still waiting for evidence (or whose evidence was refused). A returned
 * package never takes it — only a document added to that package sends it
 * again (D9) — so the panel offers the shared file for these alone, as
 * `finishPackages` sends it.
 */
export function allFileTargets<P extends Pick<PackageResult, "status" | "outcome">>(packages: readonly P[]): P[] {
  return packages.filter((p) => p.status === "draft" && (p.outcome.kind === "needs_evidence" || p.outcome.kind === "failed"));
}

/**
 * Whether the panel's send has anything to do: a draft waiting for evidence
 * (evidence attached before may be enough), or a returned package its uploader
 * added a document to. A file held for every package alone, with no draft
 * waiting, sends nothing, so it never makes the send look done (QA review P3-1).
 */
export function sendWaits<F>(
  packages: readonly Pick<PackageResult, "status" | "outcome" | "subsidiaryId" | "locationId" | "documentAdded">[],
  held: HeldPackageEvidence<F>,
): boolean {
  if (allFileTargets(packages).length > 0) return true;
  return packages.some((p) => p.status === "rejected" && (p.documentAdded === true || (held.byPackage[packageKey(p)]?.length ?? 0) > 0));
}

/**
 * The held evidence still meant for a package the panel may send: files held
 * for a package no longer open (sent again from its package sheet meanwhile,
 * or decided) are dropped when the panel reads its packages again (external
 * review P2), so they are neither offered nor sent. Files for an entity with
 * no package yet wait for it.
 */
export function heldForOpenPackages<F>(
  held: HeldPackageEvidence<F>,
  packages: readonly Pick<PackageResult, "status" | "subsidiaryId" | "locationId">[],
): HeldPackageEvidence<F> {
  const open = new Set(packages.filter((p) => OPEN_PACKAGE.includes(p.status)).map((p) => packageKey(p)));
  const known = new Set(packages.map((p) => packageKey(p)));
  return { ...held, byPackage: Object.fromEntries(Object.entries(held.byPackage).filter(([key]) => open.has(key) || !known.has(key))) };
}

/**
 * What a send or a submission leaves held (Codex review round 5, F41): the
 * files a package is still to come for. All of them when formation stopped
 * before the packages were read; else those of an entity with no package yet,
 * and the files for every package while rows wait or when no draft was there to
 * take them, each with the packages that took it: the API stores a photo or a
 * sheet attached twice as two documents.
 */
export function heldAfterSend<F extends { name: string }>(
  held: HeldPackageEvidence<F>,
  { formation, packages }: Pick<BulkSendOutcome, "formation" | "packages">,
): HeldPackageEvidence<F> {
  if (formation === null) return held;
  const known = new Set(formation.packages.map((p) => packageKey(p)));
  const byPackage = Object.fromEntries(Object.entries(held.byPackage).filter(([key]) => !known.has(key)));
  const drafts = new Set(formation.packages.filter((p) => p.status === "draft").map((p) => p.fuelBatchId));
  if (drafts.size > 0 && formation.stagedRows === 0) return { byPackage, all: [] };
  const took = (file: F) =>
    packages.filter((p) => drafts.has(p.fuelBatchId) && !p.evidenceFailures.some((f) => f.fileName === file.name)).map((p) => packageKey(p));
  return { byPackage, all: held.all, taken: new Map(held.all.map((file) => [file, new Set([...(held.taken?.get(file) ?? []), ...took(file)])])) };
}

/**
 * The panel's line after a send (external reviews 2 and 3, D9), naming what is
 * there: a returned package left — not sent, its document or its submit
 * refused — is `returnedLeft`; a draft still waiting (a recalled one too) is
 * `unfinished`, and one the caller may not read `unfinishedElsewhere`, where
 * the screen has nothing to resume; `done` only when some package was submitted or is past draft
 * and none waits; no package, or only withdrawn ones, is `nothingSent`.
 */
export type SendResultKey = "interrupted" | "unfinished" | "unfinishedElsewhere" | "done" | "returnedLeft" | "nothingSent";

export function sendResultKey(outcome: Pick<BulkSendOutcome, "formation" | "unfinished" | "packages"> & { formationError?: unknown }): SendResultKey {
  if (outcome.formation === null) return "interrupted";
  if (outcome.packages.some((p) => p.outcome.kind === "returned")) return "returnedLeft";
  if (outcome.packages.some((p) => p.outcome.kind === "needs_evidence" || p.outcome.kind === "failed")) return "unfinished";
  if (outcome.unfinished) return outcome.formationError == null && outcome.formation.stagedRows === 0 ? "unfinishedElsewhere" : "unfinished";
  const sent = outcome.packages.some((p) => p.outcome.kind === "submitted" || (p.outcome.kind === "not_open" && p.status !== "withdrawn"));
  return sent ? "done" : "nothingSent";
}

/**
 * Only the latest of overlapping reads is applied (external review 2, D9): a
 * refresh started earlier but answered later never overwrites a newer state.
 */
export function newerWins(): { begin(): number; isLatest(run: number): boolean } {
  let latest = 0;
  return { begin: () => ++latest, isLatest: (run) => run === latest };
}

/** Whether something the screen shows still waits. That nothing does is no word on the packages it does not show. */
function waitsOnScreen(formation: BulkPackagesResultDTO, packages: readonly PackageResult[]): boolean {
  // A returned package is its approver's decision, not unfinished work (D9).
  return formation.stagedRows > 0 || packages.some((p) => p.outcome.kind !== "submitted" && p.outcome.kind !== "not_open" && p.outcome.kind !== "returned");
}

/**
 * The send (spec "Nothing enters the inventory before sending and approval",
 * "An interrupted send is resumed"): the rows applied, the packages formed —
 * resumed when the send's own formation stopped (`formation: null`) — then
 * evidence and submission per package. A formation that cannot be read
 * leaves the upload unfinished; its uploader resumes it from "Son yüklemeler".
 * The send's own refusal (a value unanswered, the file sent before) is thrown.
 */
export async function sendBulkUpload<F extends { name: string }>(
  deps: BulkSendDeps<F>,
  uploadId: string,
  body: BulkSendRequest,
  held: HeldPackageEvidence<F>,
): Promise<BulkSendOutcome> {
  const sent = await deps.send(uploadId, body);
  return continueBulkUpload(deps, uploadId, held, { first: sent.formation, submitUnheld: false });
}

/**
 * Resuming an unfinished upload, or the send's own second half: forms what
 * remains, attaches the held evidence and submits each package that has it.
 * Stopped while forming, it attaches and submits nothing: the packages are
 * those the screen already showed.
 *
 * Whether the upload is then finished is the API's to say: a package of a
 * company outside the selected one waits unlisted (Codex review round 5, F40).
 * It is asked with the packages step, whose answer counts the whole upload and
 * which every API version has. That forms nothing: it is asked only when no row
 * waits, and rows are staged by the send alone.
 */
export async function continueBulkUpload<F extends { name: string }>(
  deps: Pick<BulkSendDeps<F>, "formPackages" | "uploadToPackage" | "uploadToPackages" | "submitPackages">,
  uploadId: string,
  held: HeldPackageEvidence<F>,
  options: { first?: BulkPackagesResultDTO | null; submitUnheld: boolean; previous?: readonly PackageResult[] },
): Promise<BulkSendOutcome> {
  let settled: Awaited<ReturnType<typeof formUntilSettled>>;
  try {
    settled = await formUntilSettled(deps.formPackages, uploadId, options.first ?? null);
  } catch (formationError) {
    return { uploadId, formation: null, formationError, packages: [...(options.previous ?? [])], unfinished: true };
  }
  const { formation, formationError } = settled;
  const packages = await finishPackages(deps, formation, held, { submitUnheld: options.submitUnheld, previous: options.previous });
  const outcome = { uploadId, formation, formationError, packages, unfinished: true };
  if (waitsOnScreen(formation, packages)) return outcome;
  if (!formation.unfinished) return { ...outcome, unfinished: false };
  try {
    return { ...outcome, unfinished: (await deps.formPackages(uploadId)).unfinished };
  } catch (error) {
    return { ...outcome, formationError: error };
  }
}

/**
 * A formation read again (a resume, or after an entity's rows were released),
 * with the outcomes the screen already knows kept: a package past draft is
 * shown by its status (or as submitted, when this screen submitted it); an
 * open one keeps its known wait (no evidence, a refusal), else waits for evidence.
 */
export function mergeFormation(previous: readonly PackageResult[], formation: BulkPackagesResultDTO): PackageResult[] {
  const before = new Map(previous.map((p) => [p.fuelBatchId, p]));
  return formation.packages.map((p) => {
    const known = before.get(p.fuelBatchId);
    const evidenceFailures = known?.evidenceFailures ?? [];
    if (!OPEN_PACKAGE.includes(p.status)) {
      const outcome: PackageOutcome = known?.outcome.kind === "submitted" ? known.outcome : { kind: "not_open", status: p.status };
      return { ...p, outcome, evidenceFailures };
    }
    const waits = known && (known.outcome.kind === "needs_evidence" || known.outcome.kind === "failed");
    if (p.status === "rejected") {
      // Returned by its approver: shown as returned, with its link, and any
      // failure or refusal this screen met listed beside it (D9; external reviews).
      // Not the right to send again without a new file: a step on the
      // package sheet (which reads the packages again) may have removed the
      // document added here (external review 3, P2).
      return { ...p, outcome: { kind: "returned" }, evidenceFailures, ...(known?.submitRefusal ? { submitRefusal: known.submitRefusal } : {}) };
    }
    return { ...p, outcome: waits ? known.outcome : { kind: "needs_evidence" }, evidenceFailures };
  });
}

// ── "Son yüklemeler" ────────────────────────────────────────────────────────

export type RecentUploadAction = "continue" | "discard" | "resume" | "download";

/**
 * What a recent upload offers its reader: its uploader continues or discards
 * a draft and resumes an unfinished send; anyone who reads it downloads the
 * original of a sent one.
 */
export function recentUploadActions(upload: Pick<BulkRecentUploadDTO, "status" | "mine">): RecentUploadAction[] {
  switch (upload.status) {
    case "draft":
      return upload.mine ? ["continue", "discard"] : [];
    case "unfinished":
      return upload.mine ? ["resume", "download"] : ["download"];
    case "completed":
      return ["download"];
  }
}

/** A recent upload's packages, counted by status, in the lifecycle's order. */
export function packageStatusCounts(upload: Pick<BulkRecentUploadDTO, "packages">): { status: FuelBatchStatus; count: number }[] {
  const order: FuelBatchStatus[] = ["draft", "rejected", "submitted", "under_review", "approved", "withdrawn"];
  const counts = new Map<FuelBatchStatus, number>();
  for (const p of upload.packages) counts.set(p.status, (counts.get(p.status) ?? 0) + 1);
  return order.filter((s) => counts.has(s)).map((status) => ({ status, count: counts.get(status)! }));
}

/**
 * "Son yüklemeler" in the order shown (owner review P2): the API answers the
 * latest uploads and, beyond them, the caller's own draft and unfinished
 * ones, so the list has no fixed length. The caller's open work (what it may
 * continue or resume) comes first, then everything else; each part keeps the
 * API's order (newest first), and an upload the answer repeats is shown once.
 */
export function recentUploadsInOrder<U extends Pick<BulkRecentUploadDTO, "id" | "status" | "mine">>(uploads: readonly U[]): U[] {
  const once = [...new Map(uploads.map((u) => [u.id, u] as const)).values()];
  const open = (u: U) => u.mine && (u.status === "draft" || u.status === "unfinished");
  return [...once.filter(open), ...once.filter((u) => !open(u))];
}

/**
 * "Load more open uploads": a further page of the caller's own open uploads
 * (`GET /bulk-uploads?open=true`, older than those shown) joined to the list,
 * each upload once (a page boundary may repeat one; the page's copy is the
 * fresher), the caller's open work still first (`recentUploadsInOrder`).
 */
export function withOpenUploadsPage<U extends Pick<BulkRecentUploadDTO, "id" | "status" | "mine">>(
  shown: readonly U[],
  page: readonly U[],
): U[] {
  return recentUploadsInOrder([...shown, ...page]);
}

/**
 * "Son yüklemeler" as the screen holds it (owner review 3, P2): the uploads
 * shown (null until the first answer), where the caller's open uploads
 * continue, and the list's version. Every request records the version it
 * started under; an answer for an older version changes nothing. A refresh
 * (the first page again: on load, after a discard, after a stale cursor)
 * moves the version when it starts and again when its answer lands, so
 * neither a "Load more open uploads" page asked before the refresh nor one
 * asked with the old list's cursor while it ran is appended to the new list
 * or moves its cursor.
 */
export interface RecentUploadsList<U> {
  version: number;
  uploads: U[] | null;
  openCursor: string | null;
}

export const INITIAL_RECENT_UPLOADS: RecentUploadsList<never> = { version: 0, uploads: null, openCursor: null };

/** Whether an answer for a request started under `startedUnder` still belongs to the list. */
export function isCurrentRecentUploads(list: Pick<RecentUploadsList<unknown>, "version">, startedUnder: number): boolean {
  return list.version === startedUnder;
}

/** A refresh starts: what is shown stays until its answer, but no earlier request may land. */
export function recentUploadsRefreshStarted<U>(list: RecentUploadsList<U>): RecentUploadsList<U> {
  return { ...list, version: list.version + 1 };
}

/** The first page's answer: the list starts again from it, unless a newer request has started since. */
export function withRecentUploadsAnswer<U extends Pick<BulkRecentUploadDTO, "id" | "status" | "mine">>(
  list: RecentUploadsList<U>,
  startedUnder: number,
  answer: { items: readonly U[]; openNextCursor: string | null },
): RecentUploadsList<U> {
  if (!isCurrentRecentUploads(list, startedUnder)) return list;
  return { version: list.version + 1, uploads: recentUploadsInOrder(answer.items), openCursor: answer.openNextCursor };
}

/** A refresh that failed: an empty list rather than the skeleton forever, if nothing was shown. */
export function withRecentUploadsFailure<U>(list: RecentUploadsList<U>, startedUnder: number): RecentUploadsList<U> {
  if (!isCurrentRecentUploads(list, startedUnder)) return list;
  return { ...list, uploads: list.uploads ?? [] };
}

/** A "Load more open uploads" page: joined and the cursor moved, only for the list it was asked for. */
export function withOpenUploadsAnswer<U extends Pick<BulkRecentUploadDTO, "id" | "status" | "mine">>(
  list: RecentUploadsList<U>,
  startedUnder: number,
  page: { items: readonly U[]; nextCursor: string | null },
): RecentUploadsList<U> {
  if (!isCurrentRecentUploads(list, startedUnder)) return list;
  return { ...list, uploads: withOpenUploadsPage(list.uploads ?? [], page.items), openCursor: page.nextCursor };
}
