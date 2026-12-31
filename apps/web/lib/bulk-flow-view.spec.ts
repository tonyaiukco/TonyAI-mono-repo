import { describe, expect, it, vi } from 'vitest';
import { copyFor } from '@/lib/i18n/testing';
import { MESSAGES } from '@/messages';
import {
  FUEL_BULK_SUBMIT_MAX,
  MOBILE_COMBUSTION_BULK_DEFINITION,
  type BulkColumnsDTO,
  type BulkPackagesResultDTO,
  type BulkPeriodOverlapDTO,
  type BulkRecentUploadDTO,
  type BulkUploadDTO,
  type BulkUploadPackageDTO,
  type BulkValuesDTO,
  type FuelBatchStatus,
  type UserAccessRowDTO,
  type UserRole,
} from '@/lib/types';
import { grantEntryBoxes } from './entry-categories-view';
import {
  INITIAL_BULK_FLOW,
  bulkFlowReducer,
  bulkSelection,
  canSendPreview,
  choicesRequest,
  columnIssues,
  continueBulkUpload,
  effectiveEntryMode,
  emptyHeldEvidence,
  entityOptionsFor,
  entryModesFor,
  formUntilSettled,
  formatDecimalText,
  inGroups,
  isAnswered,
  managedBulkCategories,
  savesRowHidingAnswers,
  mayManageBulkMappings,
  mergeFormation,
  allFileTargets,
  sendResultKey,
  newerWins,
  heldAfterSend,
  heldForOpenPackages,
  sendWaits,
  openQuestions,
  overlapNotes,
  uploadedBeforeNote,
  packageStatusCounts,
  recentUploadActions,
  recentUploadsInOrder,
  withOpenUploadsPage,
  INITIAL_RECENT_UPLOADS,
  recentUploadsRefreshStarted,
  withOpenUploadsAnswer,
  withRecentUploadsAnswer,
  withRecentUploadsFailure,
  type RecentUploadsList,
  sendBulkUpload,
  sheetChoice,
  stepReachable,
  valueQuestions,
  valuesRequest,
  type BulkFlowAction,
  type BulkFlowState,
  type BulkSendDeps,
  type HeldPackageEvidence,
} from './bulk-flow-view';

/**
 * The bulk upload's screen logic (phase3 design D12; spec `bulk-upload`,
 * `fuel-batch-review` "A package is sent only with evidence"). One case per
 * scenario the screen carries, then the edges it relies on.
 */

const UPLOAD = 'a0000000-0000-4000-8000-000000000001';

const upload = (id = UPLOAD): BulkUploadDTO => ({
  id,
  category: 'Mobile Combustion',
  state: 'draft',
  fileName: 'sales.xlsx',
  fileType: 'xlsx',
  sizeBytes: 1234,
  uploadedBy: 'u1',
  createdAt: '2026-12-01T09:00:00.000Z',
  mine: true,
  existingDraft: false,
  file: {
    sheets: [{ name: 'Sheet1', index: 0, worksheet: true }],
    sheet: { name: 'Sheet1', index: 0, worksheet: true },
    detectedHeaderRow: 3,
    headerRow: 3,
    headerCandidates: [{ row: 3, cells: [{ column: 1, value: 'Filo' }] }],
    columns: [],
    dataRows: 52,
  },
});

/** "Filo", "Tarih", "Miktar", "Plaka", "Tip", and an extra column the file carries. */
const columnsInfo: BulkColumnsDTO = {
  uploadId: UPLOAD,
  savedColumnSet: false,
  columns: [
    { index: 1, header: 'Filo', empty: false },
    { index: 2, header: 'Tarih', empty: false },
    { index: 3, header: 'Miktar', empty: false },
    { index: 4, header: 'Plaka', empty: false },
    { index: 5, header: 'Tip', empty: false },
    { index: 6, header: 'Litre (net)', empty: false },
  ],
  fields: [
    { key: 'entity', kind: 'required', type: 'entity', fileValue: true, column: 1, source: 'known_header' },
    { key: 'plate', kind: 'required', type: 'text', fileValue: true, column: 4, source: 'known_header' },
    { key: 'fuel', kind: 'required', type: 'enum', fileValue: true, column: 5, source: 'known_header' },
    { key: 'quantity', kind: 'required', type: 'number', fileValue: false, column: 3, source: 'known_header' },
    { key: 'period', kind: 'required', type: 'period', fileValue: true, column: 2, source: 'known_header' },
    { key: 'usage', kind: 'automatic', type: 'enum', fileValue: false, column: null, source: null },
    { key: 'recordNo', kind: 'optional', type: 'text', fileValue: false, column: null, source: null },
    { key: 'invoiceNo', kind: 'optional', type: 'text', fileValue: false, column: null, source: null },
  ],
};

const ENTITY_A = 'b0000000-0000-4000-8000-00000000000a';
const ENTITY_B = 'b0000000-0000-4000-8000-00000000000b';
const ENTITY_C = 'b0000000-0000-4000-8000-00000000000c';

const values: BulkValuesDTO = {
  uploadId: UPLOAD,
  entities: [
    { key: ENTITY_A, subsidiaryId: ENTITY_A, locationId: null, name: 'Ornega Kuzey', companyName: 'Ornega Kuzey' },
    { key: ENTITY_B, subsidiaryId: ENTITY_B, locationId: null, name: 'Acme Gaz', companyName: 'Acme Gaz' },
    { key: ENTITY_C, subsidiaryId: ENTITY_A, locationId: ENTITY_C, name: 'Merkez Ofis', companyName: 'Ornega Kuzey' },
  ],
  entityValues: [
    // An unrecognised company name in three rows: asked once.
    { key: 'ORNEGA', name: 'Ornega', rows: 3, mark: 'unknown', reason: 'no_match', target: null, suggestions: [ENTITY_C, ENTITY_A] },
    { key: 'ACME GAZ', name: 'ACME GAZ', rows: 40, mark: 'recognised', reason: null, target: { subsidiaryId: ENTITY_B, locationId: null }, suggestions: [] },
  ],
  fuelValues: [
    { key: 'V-POWER', name: 'V-Power', rows: 5, mark: 'unknown', answer: null },
    { key: 'MOTORIN', name: 'Motorin', rows: 38, mark: 'recognised', answer: 'diesel' },
  ],
  usageValues: [
    { key: '01000001', rows: 47, roadPlate: false, mark: 'unknown', usage: null },
    { key: '06ABC123', rows: 10, roadPlate: true, mark: 'recognised', usage: 'on_road' },
    { key: 'DEPO1', rows: 2, roadPlate: false, mark: 'saved', usage: 'off_road' },
  ],
  allowed: { fuels: ['diesel', 'petrol', 'lpg'], usages: ['on_road', 'off_road'] },
};

const previewOf = (overrides: Partial<import('@/lib/types').BulkPreviewDTO> = {}): import('@/lib/types').BulkPreviewDTO => ({
  uploadId: UPLOAD,
  uploadedBefore: false,
  periodOverlaps: [],
  unit: 'litres',
  numberFormat: { format: 'tr', basis: 'values' },
  rowsRead: 52,
  rowsToSend: 51,
  rowsSkipped: 1,
  unanswered: { entities: 0, fuels: 0, usages: 0 },
  rowsUnanswered: 0,
  fileTotal: '1234567.28',
  totalToSend: '987654.46',
  byReason: { total_row: { rows: 1, quantity: '1234567.28' } },
  skipped: [{ row: 54, reason: 'total_row', field: null }],
  packages: [
    { subsidiaryId: ENTITY_A, locationId: null, name: 'Ornega Kuzey', rows: 30, quantity: '1000' },
    { subsidiaryId: ENTITY_B, locationId: null, name: 'Acme Gaz', rows: 21, quantity: '486654.46' },
  ],
  ...overrides,
});

/** An action, or one built from the state it is dispatched on (a response for the selection on screen). */
type FlowStep = BulkFlowAction | ((state: BulkFlowState) => BulkFlowAction);

function run(state: BulkFlowState, ...actions: FlowStep[]): BulkFlowState {
  return actions.reduce((s, a) => bulkFlowReducer(s, typeof a === 'function' ? a(s) : a), state);
}

/** The responses, each read for the selection on screen when it is applied. */
const columnsLoaded = (info: BulkColumnsDTO = columnsInfo): FlowStep => (s) => ({ type: 'columnsLoaded', selection: bulkSelection(s)!, info });
const valuesLoaded = (v: BulkValuesDTO = values): FlowStep => (s) => ({ type: 'valuesLoaded', selection: bulkSelection(s)!, values: v });
const previewLoaded = (preview = previewOf()): FlowStep => (s) => ({ type: 'previewLoaded', selection: bulkSelection(s)!, preview });

/** A flow at the preview: the file stored once, the columns suggested, every value answered. */
function atPreview(): BulkFlowState {
  return run(
    INITIAL_BULK_FLOW,
    { type: 'uploaded', upload: upload() },
    columnsLoaded(),
    { type: 'goTo', step: 'columns' },
    valuesLoaded(),
    { type: 'goTo', step: 'values' },
    { type: 'answerEntity', key: 'ORNEGA', answer: { answer: 'entity', entityKey: ENTITY_A } },
    { type: 'answerFuel', key: 'V-POWER', answer: 'diesel' },
    { type: 'answerUsage', key: '01000001', usage: 'off_road' },
    previewLoaded(),
    { type: 'goTo', step: 'preview' },
  );
}

describe('spec "An upload has four steps": going back without choosing the file again', () => {
  it('scenario "Going back": the preview goes back to the columns, one column changes, the values and preview follow it, the file is not chosen again', () => {
    const preview = atPreview();
    expect(preview.step).toBe('preview');
    const stored = preview.upload;

    const back = run(preview, { type: 'goTo', step: 'columns' });
    expect(back.step).toBe('columns');
    // Going back keeps everything: a step forward needs no request.
    expect(stepReachable(back, 'preview')).toBe(true);

    const changed = run(back, { type: 'setColumn', field: 'quantity', column: 6 });
    // The values and the preview follow the changed column: read again before going on.
    expect(changed.values).toBeNull();
    expect(changed.preview).toBeNull();
    expect(stepReachable(changed, 'values')).toBe(false);
    expect(run(changed, { type: 'goTo', step: 'preview' }).step).toBe('columns');
    // The draft is the same: the next request names it, with the new column.
    expect(changed.uploadId).toBe(UPLOAD);
    expect(changed.upload).toBe(stored);
    expect(valuesRequest(changed).columns.quantity).toBe(6);

    // Forward again: the values for the new column, the answers given before still held.
    const forward = run(changed, valuesLoaded(), { type: 'goTo', step: 'values' });
    expect(forward.step).toBe('values');
    expect(choicesRequest(forward).answers?.entities).toEqual([{ key: 'ORNEGA', answer: 'entity', entityKey: ENTITY_A }]);
  });

  it('values read for an upload left while its request was in flight are not applied to the draft opened since', () => {
    const OTHER = 'a0000000-0000-4000-8000-000000000002';
    // Upload A's values request is in flight; draft B is opened from Recent uploads.
    const onA = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, columnsLoaded(), { type: 'goTo', step: 'columns' });
    const forA = bulkSelection(onA)!;
    const onB = run(onA, { type: 'uploaded', upload: upload(OTHER) }, columnsLoaded({ ...columnsInfo, uploadId: OTHER }));
    // A's answer returns: B's values stay unread, so B's own read still happens.
    const late = run(onB, { type: 'valuesLoaded', selection: forA, values });
    expect(late).toBe(onB);
    expect(late.values).toBeNull();
    expect(stepReachable(late, 'values')).toBe(false);
    // B's own answer is applied.
    const own = run(late, valuesLoaded({ ...values, uploadId: OTHER }));
    expect(own.values?.uploadId).toBe(OTHER);
  });

  it('review of PR #412: upload A’s late columns and preview do not fill or advance draft B opened meanwhile, and B still reads its own', () => {
    const OTHER = 'a0000000-0000-4000-8000-000000000002';
    // A's columns read is in flight; draft B is opened from Recent uploads.
    const onA = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() });
    const forA = bulkSelection(onA)!;
    const onB = run(onA, { type: 'uploaded', upload: upload(OTHER) });
    expect(bulkSelection(onB)).not.toBe(forA);
    // A's columns return, then the step A's read leads to.
    const late = run(onB, { type: 'columnsLoaded', selection: forA, info: columnsInfo }, { type: 'goTo', step: 'columns', selection: forA });
    expect(late).toBe(onB);
    // B's columns are still unread, so its own Next reads them (the box reads when `columnsInfo` is null).
    expect(late.columnsInfo).toBeNull();
    expect(late.step).toBe('file');
    const ownColumns = run(late, columnsLoaded({ ...columnsInfo, uploadId: OTHER }), (s) => ({ type: 'goTo', step: 'columns', selection: bulkSelection(s)! }));
    expect(ownColumns.columnsInfo?.uploadId).toBe(OTHER);
    expect(ownColumns.step).toBe('columns');

    // The same for a preview: A's preview read is in flight, B is opened and reaches its values.
    const aValues = atPreview();
    const forAValues = bulkSelection(aValues)!;
    const bValues = run(aValues, { type: 'uploaded', upload: upload(OTHER) }, columnsLoaded({ ...columnsInfo, uploadId: OTHER }), valuesLoaded({ ...values, uploadId: OTHER }), { type: 'goTo', step: 'values' });
    expect(bValues.step).toBe('values');
    const latePreview = run(bValues, { type: 'previewLoaded', selection: forAValues, preview: previewOf() }, { type: 'goTo', step: 'preview', selection: forAValues });
    expect(latePreview).toBe(bValues);
    expect(latePreview.preview).toBeNull();
    expect(stepReachable(latePreview, 'preview')).toBe(false);
    // B's own preview is applied.
    expect(run(latePreview, previewLoaded(previewOf({ uploadId: OTHER }))).preview?.uploadId).toBe(OTHER);
  });

  it('review of PR #412: sheet 1’s late values do not fill sheet 2 of the same draft; the same draft opened again is a new selection', () => {
    const sheet2 = { name: 'Sheet2', index: 1, worksheet: true };
    const onSheet1 = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, columnsLoaded(), { type: 'goTo', step: 'columns' });
    const forSheet1 = bulkSelection(onSheet1)!;
    const u = upload();
    const onSheet2 = run(onSheet1, { type: 'goTo', step: 'file' }, { type: 'fileChanged', upload: { ...u, file: { ...u.file!, sheet: sheet2 } } });
    // Same upload, another selection.
    expect(onSheet2.uploadId).toBe(onSheet1.uploadId);
    expect(bulkSelection(onSheet2)).not.toBe(forSheet1);
    // Sheet 1's delayed 11-row values return: refused, so sheet 2's own read still happens.
    const elevenRows = { ...values, entityValues: [{ ...values.entityValues[0], rows: 11 }] };
    const late = run(onSheet2, { type: 'columnsLoaded', selection: forSheet1, info: columnsInfo }, { type: 'valuesLoaded', selection: forSheet1, values: elevenRows });
    expect(late).toBe(onSheet2);
    expect(late.values).toBeNull();
    expect(late.columnsInfo).toBeNull();
    // Only another header row changes the selection as well.
    const header4 = run(onSheet2, { type: 'fileChanged', upload: { ...u, file: { ...u.file!, sheet: sheet2, headerRow: 4 } } });
    expect(bulkSelection(header4)).not.toBe(bulkSelection(onSheet2));
    // Back to sheet 1: still a fresh selection, so sheet 1's earlier read is not taken for it.
    const backToSheet1 = run(onSheet2, { type: 'fileChanged', upload: u });
    expect(bulkSelection(backToSheet1)).not.toBe(forSheet1);
    expect(run(backToSheet1, { type: 'valuesLoaded', selection: forSheet1, values }).values).toBeNull();
    // The same draft reopened after a reset is a new selection too.
    const reopened = run(onSheet1, { type: 'reset' }, { type: 'uploaded', upload: upload() });
    expect(bulkSelection(reopened)).not.toBe(forSheet1);
  });

  it('the same draft read back with another sheet than the one on screen drops the choices made for the earlier sheet', () => {
    const preview = atPreview();
    const u = upload();
    const moved = run(preview, { type: 'uploaded', upload: { ...u, file: { ...u.file!, headerRow: u.file!.headerRow + 1 } } });
    expect(moved.uploadId).toBe(UPLOAD);
    expect(moved.columnsInfo).toBeNull();
    expect(moved.values).toBeNull();
    expect(bulkSelection(moved)).not.toBe(bulkSelection(preview));
  });

  it('a draft resumed from Recent uploads keeps the choices made on screen; another draft starts afresh', () => {
    const preview = atPreview();
    const same = run(preview, { type: 'uploaded', upload: upload() });
    expect(same.step).toBe('file');
    expect(same.columns).toEqual(preview.columns);
    expect(same.answers).toBe(preview.answers);
    const other = run(preview, { type: 'uploaded', upload: upload('a0000000-0000-4000-8000-000000000002') });
    expect(other.columns).toBeNull();
    expect(other.answers.entities).toEqual({});
  });

  it('another sheet or header row reads the columns again from the stored draft', () => {
    const changed = run(atPreview(), { type: 'goTo', step: 'file' }, { type: 'fileChanged', upload: { ...upload(), file: { ...upload().file!, headerRow: 4 } } });
    expect(changed.uploadId).toBe(UPLOAD);
    expect(changed.columnsInfo).toBeNull();
    expect(stepReachable(changed, 'columns')).toBe(false);
  });

  it('the columns step starts from the suggestions; an automatic field takes no column', () => {
    const state = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, columnsLoaded());
    expect(state.columns).toEqual({ entity: 1, plate: 4, fuel: 5, quantity: 3, period: 2, recordNo: null, invoiceNo: null });
    expect(valuesRequest(state)).toEqual({ columns: { entity: 1, plate: 4, fuel: 5, quantity: 3, period: 2 } });
  });
});

describe('owner review P2: a workbook whose first sheet is a cover', () => {
  const cover = { name: 'Kapak', index: 0, worksheet: true };
  const data = { name: 'Satislar', index: 1, worksheet: true };
  const twoSheets = (): BulkUploadDTO => {
    const u = upload();
    // As the API now stores the draft: read from the first sheet with data.
    return { ...u, file: { ...u.file!, sheets: [cover, data], sheet: data } };
  };

  it('a two-sheet workbook whose first sheet is a cover offers the picker with the data sheet selected', () => {
    const state = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: twoSheets() });
    expect(state.step).toBe('file');
    const choice = sheetChoice(state.upload!.file);
    expect(choice).toEqual({
      selected: '1',
      several: true,
      options: [
        { value: '0', name: 'Kapak', selectable: true },
        { value: '1', name: 'Satislar', selectable: true },
      ],
    });
  });

  it('the user switches to any sheet: the cover chosen is read again, and the columns wait for it', () => {
    const atColumns = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: twoSheets() }, columnsLoaded());
    const u = twoSheets();
    const switched = run(atColumns, { type: 'fileChanged', upload: { ...u, file: { ...u.file!, sheet: cover } } });
    expect(sheetChoice(switched.upload!.file)!.selected).toBe('0');
    expect(switched.columnsInfo).toBeNull();
    expect(switched.step).toBe('file');
  });

  it('a chart sheet is listed but cannot be chosen; a one-sheet file is not "several"', () => {
    const chart = { name: 'Grafik', index: 2, worksheet: false };
    expect(sheetChoice({ sheets: [cover, data, chart], sheet: data })!.options[2]).toEqual({ value: '2', name: 'Grafik', selectable: false });
    expect(sheetChoice(upload().file)!.several).toBe(false);
    expect(sheetChoice(null)).toBeNull();
  });
});

describe('the columns step: a field the file lacks takes one value for the whole file', () => {
  const def = MOBILE_COMBUSTION_BULK_DEFINITION;
  const all = { entity: 1, plate: 4, fuel: 5, quantity: 3, period: 2 };

  it('the quantity needs a column; a missing period or plate needs a column or a value', () => {
    expect(columnIssues(def, { ...all, quantity: null }, {})).toEqual([{ field: 'quantity', issue: 'needs_column' }]);
    expect(columnIssues(def, { ...all, period: null }, {})).toEqual([{ field: 'period', issue: 'needs_column_or_value' }]);
    expect(columnIssues(def, { ...all, plate: null }, { plate: '  ' })).toEqual([{ field: 'plate', issue: 'needs_column_or_value' }]);
  });

  it('scenario "A period for the file": the year 2025 stands for every row; a month needs its month', () => {
    expect(columnIssues(def, { ...all, period: null }, { period: { kind: 'annual', year: 2025 } })).toEqual([]);
    expect(columnIssues(def, { ...all, period: null }, { period: { kind: 'monthly', year: 2025 } })).toHaveLength(1);
    const state = { columns: { ...all, period: null }, fileValues: { period: { kind: 'annual' as const, year: 2025, month: 3 } } };
    expect(valuesRequest(state).fileValues).toEqual({ period: { kind: 'annual', year: 2025 } });
  });

  it('a file value is never sent beside a column for the same field', () => {
    expect(valuesRequest({ columns: all, fileValues: { plate: 'DEPO-SERVİS', period: { kind: 'annual', year: 2025 } } })).toEqual({ columns: all });
    expect(valuesRequest({ columns: { ...all, plate: null }, fileValues: { plate: ' DEPO-SERVİS ' } }).fileValues).toEqual({ plate: 'DEPO-SERVİS' });
  });

  it('one column for two fields is refused; the entity is asked in the values step, never here', () => {
    expect(columnIssues(def, { ...all, plate: 1 }, {})).toEqual([{ field: 'plate', issue: 'same_column' }]);
    expect(columnIssues(def, { ...all, entity: null }, {})).toEqual([]);
  });
});

describe('spec "Each distinct value is settled once"', () => {
  it('scenario "A value in three rows": asked once, and one answer applies to all three', () => {
    const repeated = { ...values, entityValues: [...values.entityValues, values.entityValues[0]!] };
    const questions = valueQuestions(repeated);
    expect(questions.map((q) => `${q.kind}:${q.key}`)).toEqual(['entity:ORNEGA', 'fuel:V-POWER', 'usage:01000001']);
    expect(questions[0]!.value.rows).toBe(3);

    const answered = run(atPreview());
    expect(choicesRequest(answered).answers).toEqual({
      entities: [{ key: 'ORNEGA', answer: 'entity', entityKey: ENTITY_A }],
      fuels: [{ key: 'V-POWER', answer: 'diesel' }],
      usages: [{ key: '01000001', usage: 'off_road' }],
    });
  });

  it('a recognised or saved value is not asked; an entity answer needs its entity', () => {
    const state = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, columnsLoaded(), valuesLoaded());
    expect(openQuestions(state)).toBe(3);
    const q = valueQuestions(values)[0]!;
    expect(isAnswered(q, { entities: { ORNEGA: { answer: 'entity' } }, fuels: {}, usages: {} })).toBe(false);
    expect(isAnswered(q, { entities: { ORNEGA: { answer: 'skip' } }, fuels: {}, usages: {} })).toBe(true);
  });

  it('scenario "Skip the row" and out of scope are answers too', () => {
    const state = run(atPreview(), { type: 'answerEntity', key: 'ORNEGA', answer: { answer: 'out_of_scope' } });
    expect(choicesRequest(state).answers?.entities).toEqual([{ key: 'ORNEGA', answer: 'out_of_scope' }]);
  });

  it('an answer to a value the file no longer has is not sent; a saved usage is never overridden; a road plate may be changed', () => {
    const state = run(
      atPreview(),
      { type: 'answerEntity', key: 'GONE', answer: { answer: 'skip' } },
      { type: 'answerUsage', key: 'DEPO1', usage: 'on_road' },
      { type: 'answerUsage', key: '06ABC123', usage: 'off_road' },
    );
    const answers = choicesRequest(state).answers!;
    expect(answers.entities.map((a) => a.key)).toEqual(['ORNEGA']);
    expect(answers.usages).toEqual([
      { key: '01000001', usage: 'off_road' },
      { key: '06ABC123', usage: 'off_road' },
    ]);
  });

  it('a file with no company column asks one entity for every row, and the values stay', () => {
    const noEntity = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, columnsLoaded(), { type: 'setColumn', field: 'entity', column: null }, valuesLoaded({ ...values, entityValues: [] }));
    expect(openQuestions(noEntity)).toBe(3);
    const chosen = run(noEntity, { type: 'setFileEntity', entityKey: ENTITY_C });
    expect(chosen.values).not.toBeNull();
    expect(openQuestions(chosen)).toBe(2);
    expect(valuesRequest(chosen).fileValues).toEqual({ entity: { entityKey: ENTITY_C } });
  });

  it('scenario "Suggestions decide nothing": the three most similar on top, the rest after, none chosen', () => {
    const { suggested, others } = entityOptionsFor(values.entityValues[0]!, values.entities);
    expect(suggested.map((e) => e.key)).toEqual([ENTITY_C, ENTITY_A]);
    expect(others.map((e) => e.key)).toEqual([ENTITY_B]);
    expect(atPreview().answers.entities.ORNEGA).toBeDefined();
    expect(run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }).answers.entities).toEqual({});
  });
});

describe('the preview: the overlap note is shown and never blocks', () => {
  const overlap = (usage: 'on_road' | 'off_road', year = 2025): BulkPeriodOverlapDTO => ({
    subsidiaryId: ENTITY_A,
    fuel: 'diesel',
    usage,
    year,
    uploaded: 'annual',
    foundIn: 'records',
  });
  const names = { company: () => 'Ornega Kuzey', fuel: (f: string) => (f === 'diesel' ? 'Diesel' : f) };

  it('one line per company, fuel and year, naming them; the send stays open', () => {
    const notes = overlapNotes([overlap('on_road'), overlap('off_road'), overlap('on_road', 2024)], names, copyFor('bulkFlow', 'en'));
    expect(notes).toEqual([
      'Ornega Kuzey · Diesel · 2025: This company, fuel and year already have monthly/yearly records; make sure you are not sending the same fuel twice.',
      'Ornega Kuzey · Diesel · 2024: This company, fuel and year already have monthly/yearly records; make sure you are not sending the same fuel twice.',
    ]);
    expect(canSendPreview(previewOf({ periodOverlaps: [overlap('on_road')] }))).toBe(true);
  });

  it('in Turkish, the owner-approved sentence', () => {
    const [note] = overlapNotes([overlap('on_road')], { company: () => 'Ornega Kuzey', fuel: () => 'Dizel' }, copyFor('bulkFlow', 'tr'));
    expect(note).toBe('Ornega Kuzey · Dizel · 2025: Bu şirket, yakıt ve yılda zaten aylık/yıllık kayıt var; aynı yakıtı iki kez göndermediğinizden emin olun.');
  });

  it('notes a file uploaded before without closing the send (owner decision 2026-12-01, option C)', () => {
    expect(uploadedBeforeNote(previewOf(), copyFor('bulkFlow', 'en'))).toBeNull();
    const sentBefore = previewOf({ uploadedBefore: true });
    expect(uploadedBeforeNote(sentBefore, copyFor('bulkFlow', 'en'))).toBe(
      'This file was uploaded before; only rows not sent before, or withdrawn since, will be sent.',
    );
    expect(uploadedBeforeNote(sentBefore, copyFor('bulkFlow', 'tr'))).toBe(
      'Bu dosya daha önce yüklendi; yalnızca daha önce gönderilmemiş ya da geri çekilmiş satırlar gönderilecek.',
    );
    expect(canSendPreview(sentBefore)).toBe(true);
    // Nothing new to send: closed, as any preview with no row to send.
    expect(canSendPreview(previewOf({ uploadedBefore: true, rowsToSend: 0 }))).toBe(false);
  });

  it('a value still unanswered, or nothing to send, keeps the send closed', () => {
    expect(canSendPreview(previewOf({ unanswered: { entities: 1, fuels: 0, usages: 0 } }))).toBe(false);
    expect(canSendPreview(previewOf({ rowsToSend: 0 }))).toBe(false);
  });

  it('scenario "Totals side by side": every digit, the locale\'s separators', () => {
    expect(formatDecimalText('1234567.28', 'en')).toBe('1,234,567.28');
    expect(formatDecimalText('987654.46', 'tr')).toBe('987.654,46');
    expect(formatDecimalText('246912.820', 'en')).toBe('246,912.82');
    expect(formatDecimalText('9007199254740993', 'en')).toBe('9,007,199,254,740,993');
    expect(copyFor('bulkFlow', 'en').t('units.litres', { value: formatDecimalText('1234567.28', 'en') })).toBe('1,234,567.28 L');
  });
});

// ── Sending ─────────────────────────────────────────────────────────────────

interface FakeFile {
  name: string;
}

const pkg = (id: string, subsidiaryId: string, status: FuelBatchStatus = 'draft'): BulkUploadPackageDTO => ({
  fuelBatchId: id,
  subsidiaryId,
  locationId: null,
  status,
  rows: 10,
  quantity: '100',
});

const formation = (packages: BulkUploadPackageDTO[], extra: Partial<BulkPackagesResultDTO> = {}): BulkPackagesResultDTO => ({
  uploadId: UPLOAD,
  packages,
  formed: packages.length,
  outsideAccess: { rows: 0, quantity: '0' },
  refused: [],
  stagedRows: 0,
  unfinished: true,
  ...extra,
});

function fakeDeps(overrides: Partial<BulkSendDeps<FakeFile>> = {}) {
  const deps = {
    send: vi.fn(async () => ({
      uploadId: UPLOAD,
      state: 'sent' as const,
      rowsRead: 52,
      rowsStaged: 51,
      rowsSkipped: 1,
      byReason: {},
      savedChoices: { columnSet: true, entities: 1, values: 1, usages: 1 },
      groups: [],
      formation: formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B)]),
    })),
    formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B)])),
    uploadToPackage: vi.fn(async () => ({})),
    uploadToPackages: vi.fn(async (ids: string[]) => ({ attached: ids.map((fuelBatchId) => ({ fuelBatchId, evidenceId: `E-${fuelBatchId}` })), failed: [] })),
    submitPackages: vi.fn(async (ids: string[]) => ({ submitted: ids, failed: [] })),
    ...overrides,
  };
  return deps;
}

/** As the API answers: once a submission left nothing behind, the packages step says that the upload is finished. */
function finishing<D extends Pick<BulkSendDeps<FakeFile>, 'formPackages' | 'submitPackages'>>(deps: D): D {
  let finished = false;
  return {
    ...deps,
    submitPackages: vi.fn(async (ids: string[]) => {
      const answer = await deps.submitPackages(ids);
      finished = answer.failed.length === 0;
      return answer;
    }),
    formPackages: vi.fn(async (id: string) => ({ ...(await deps.formPackages(id)), ...(finished ? { unfinished: false } : {}) })),
  };
}

const held = (byPackage: Record<string, FakeFile[]>, all: FakeFile[] = []): HeldPackageEvidence<FakeFile> => ({ byPackage, all });

describe('spec "A package is sent only with evidence"', () => {
  it('scenario "A package without evidence": of two packages, the one without evidence is not submitted and says so', async () => {
    const deps = fakeDeps();
    const outcome = await sendBulkUpload(deps, UPLOAD, { columns: {} }, held({ [ENTITY_A]: [{ name: 'invoice.pdf' }] }));
    expect(deps.uploadToPackage).toHaveBeenCalledTimes(1);
    expect(deps.uploadToPackage).toHaveBeenCalledWith('P-A', { name: 'invoice.pdf' });
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-A']);
    expect(outcome.packages.map((p) => [p.fuelBatchId, p.outcome.kind])).toEqual([
      ['P-A', 'submitted'],
      ['P-B', 'needs_evidence'],
    ]);
    expect(outcome.unfinished).toBe(true);
    // The message the package shows, in both languages.
    expect(copyFor('bulkFlow', 'en').t('preview.needsEvidence')).toBe('Add evidence for this package.');
    expect(MESSAGES.tr.bulkFlow.preview.needsEvidence).toBe('Bu paket için kanıt ekleyin.');
  });

  it('scenario "A group-wide statement": "Add to all packages" attaches one document to every package, once', async () => {
    const deps = finishing(fakeDeps());
    const outcome = await sendBulkUpload(deps, UPLOAD, { columns: {} }, held({}, [{ name: 'statement.pdf' }]));
    expect(deps.uploadToPackages).toHaveBeenCalledTimes(1);
    expect(deps.uploadToPackages).toHaveBeenCalledWith(['P-A', 'P-B'], { name: 'statement.pdf' });
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-A', 'P-B']);
    expect(outcome.unfinished).toBe(false);
    expect(MESSAGES.tr.bulkFlow.preview.addToAll).toBe('Tüm paketlere ekle');
  });

  it('a file that fails on one package leaves it waiting, with the failure named', async () => {
    const deps = fakeDeps({
      uploadToPackages: vi.fn(async () => ({ attached: [{ fuelBatchId: 'P-A', evidenceId: 'E1' }], failed: [{ fuelBatchId: 'P-B', code: 'storage_unavailable' }] })),
    });
    const outcome = await sendBulkUpload(deps, UPLOAD, { columns: {} }, held({}, [{ name: 'statement.pdf' }]));
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-A']);
    const b = outcome.packages.find((p) => p.fuelBatchId === 'P-B')!;
    expect(b.outcome).toEqual({ kind: 'failed', code: 'storage_unavailable' });
    expect(b.evidenceFailures).toEqual([{ fileName: 'statement.pdf', code: 'storage_unavailable' }]);
  });

  it('a submit the server refuses for another reason keeps its code', async () => {
    const deps = fakeDeps({ submitPackages: vi.fn(async () => ({ submitted: [], failed: [{ batchId: 'P-A', code: 'period_locked' }] })) });
    const outcome = await sendBulkUpload(deps, UPLOAD, { columns: {} }, held({ [ENTITY_A]: [{ name: 'a.pdf' }] }));
    expect(outcome.packages[0]!.outcome).toEqual({ kind: 'failed', code: 'period_locked' });
  });
});

describe('spec "An interrupted send is resumed and stores nothing twice"', () => {
  it('scenario "The connection drops": the send stops before its packages; the resume forms them and submits those with evidence, the first untouched', async () => {
    const formPackages = vi
      .fn<(id: string) => Promise<BulkPackagesResultDTO>>()
      // The send's own formation stopped, then the connection dropped.
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      // Resumed: the first package was submitted before the drop.
      .mockResolvedValue(formation([pkg('P-A', ENTITY_A, 'submitted'), pkg('P-B', ENTITY_B), pkg('P-C', ENTITY_C)], { formed: 0 }));
    const deps = finishing(fakeDeps({
      send: vi.fn(async () => ({ ...(await fakeDeps().send(UPLOAD, { columns: {} })), formation: null })),
      formPackages,
    }));

    const stopped = await sendBulkUpload(deps, UPLOAD, { columns: {} }, emptyHeldEvidence<FakeFile>());
    expect(stopped.formation).toBeNull();
    expect(stopped.unfinished).toBe(true);
    expect(stopped.packages).toEqual([]);
    expect(deps.submitPackages).not.toHaveBeenCalled();

    const resumed = await continueBulkUpload(deps, UPLOAD, held({ [ENTITY_B]: [{ name: 'b.pdf' }], [ENTITY_C]: [{ name: 'c.pdf' }] }), { submitUnheld: true });
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(deps.uploadToPackage).not.toHaveBeenCalledWith('P-A', expect.anything());
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-B', 'P-C']);
    expect(resumed.packages.map((p) => [p.fuelBatchId, p.outcome.kind])).toEqual([
      ['P-A', 'not_open'],
      ['P-B', 'submitted'],
      ['P-C', 'submitted'],
    ]);
    expect(resumed.unfinished).toBe(false);
  });

  // Codex round 5, F40: a package outside the selected company is not listed, but the upload waits for it.
  describe('whether the whole upload is finished is the API\'s answer, read once the packages shown are submitted', () => {
    const shown = (unfinished: boolean, status: 'draft' | 'submitted') => formation([pkg('P-A', ENTITY_A, status)], { formed: 0, unfinished });
    const forms = (...answers: (BulkPackagesResultDTO | Error)[]) => {
      const step = vi.fn<(id: string) => Promise<BulkPackagesResultDTO>>();
      for (const answer of answers) if (answer instanceof Error) step.mockRejectedValueOnce(answer); else step.mockResolvedValueOnce(answer);
      return step.mockRejectedValue(new Error('one read too many'));
    };

    it.each([[true, 'unfinishedElsewhere'], [false, 'done']] as const)('on a resume and on a send: unfinished %s reads %s, and nothing is attached or submitted again', async (unfinished, key) => {
      for (const start of ['resume', 'send'] as const) {
        const first = shown(true, 'draft');
        const deps = fakeDeps({
          send: vi.fn(async () => ({ ...(await fakeDeps().send(UPLOAD, { columns: {} })), formation: first })),
          formPackages: start === 'send' ? forms(shown(unfinished, 'submitted')) : forms(first, shown(unfinished, 'submitted')),
        });
        const files = held({ [ENTITY_A]: [{ name: 'a.pdf' }] });
        const outcome = start === 'send' ? await sendBulkUpload(deps, UPLOAD, { columns: {} }, files) : await continueBulkUpload(deps, UPLOAD, files, { submitUnheld: true });
        expect([start, outcome.unfinished, sendResultKey(outcome), outcome.formationError]).toEqual([start, unfinished, key, null]);
        expect(outcome.packages.map((p) => p.outcome.kind)).toEqual(['submitted']);
        expect([deps.uploadToPackage, deps.submitPackages].map((f) => vi.mocked(f).mock.calls.length)).toEqual([1, 1]);
        expect(deps.formPackages).toHaveBeenCalledTimes(start === 'send' ? 1 : 2);
      }
    });

    it('a read that fails says nothing is finished, and names its error beside the packages submitted', async () => {
      const down = new Error('down');
      const outcome = await continueBulkUpload(fakeDeps({ formPackages: forms(shown(true, 'draft'), down) }), UPLOAD, held({ [ENTITY_A]: [{ name: 'a.pdf' }] }), { submitUnheld: true });
      expect([outcome.unfinished, sendResultKey(outcome), outcome.formationError]).toEqual([true, 'unfinished', down]);
      expect(outcome.packages.map((p) => p.outcome.kind)).toEqual(['submitted']);
    });

    it('not read while rows wait or a package shown does: a step more could form, and the answer is known', async () => {
      const rowsWait = forms(formation([pkg('P-A', ENTITY_A)], { formed: 0, stagedRows: 4 }));
      expect(await continueBulkUpload(fakeDeps({ formPackages: rowsWait }), UPLOAD, held({ [ENTITY_A]: [{ name: 'a.pdf' }] }), { submitUnheld: true })).toMatchObject({ unfinished: true, formationError: null });
      const packageWaits = forms(formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B)], { formed: 0 }));
      const deps = fakeDeps({ formPackages: packageWaits, submitPackages: vi.fn(async () => ({ submitted: ['P-A'], failed: [{ batchId: 'P-B', code: 'evidence_required' }] })) });
      expect(await continueBulkUpload(deps, UPLOAD, held({}), { submitUnheld: true })).toMatchObject({ unfinished: true, formationError: null });
      expect([rowsWait.mock.calls.length, packageWaits.mock.calls.length]).toEqual([1, 1]);
      // Rows that wait here are resumed here, whatever waits elsewhere.
      expect(sendResultKey({ formation: formation([], { stagedRows: 4 }), packages: [], unfinished: true })).toBe('unfinished');
    });
  });

  it('formation is called again while a step forms packages and rows wait; a step that forms nothing stops it', async () => {
    const step = vi
      .fn<(id: string) => Promise<BulkPackagesResultDTO>>()
      .mockResolvedValueOnce(formation([pkg('P-A', ENTITY_A)], { formed: 1, stagedRows: 20 }))
      .mockResolvedValueOnce(formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B)], { formed: 1, stagedRows: 7 }))
      .mockResolvedValueOnce(
        formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B)], {
          formed: 0,
          stagedRows: 7,
          refused: [{ subsidiaryId: ENTITY_C, locationId: null, rows: 7, code: 'period_locked' }],
        }),
      );
    const { formation: result, formationError } = await formUntilSettled(step, UPLOAD, null);
    expect(step).toHaveBeenCalledTimes(3);
    expect(result.refused).toHaveLength(1);
    expect(formationError).toBeNull();
  });

  it('a step that ends on a company outside the selected one is the answer: what it formed is finished, and nothing more is asked (D-20261230-08; review of F24)', async () => {
    const ended = formation([pkg('P-A', ENTITY_A)], {
      formed: 1,
      stagedRows: 7,
      refused: [{ subsidiaryId: ENTITY_B, locationId: null, rows: 7, code: 'bulk_upload_outside_selected_company' }],
    });
    const formPackages = vi.fn(async () => { throw new Error('the next step is refused whole'); });
    const deps = fakeDeps({ formPackages, submitPackages: vi.fn(async (ids: string[]) => ({ submitted: ids, failed: [] })) });
    const sent = await continueBulkUpload(deps, UPLOAD, emptyHeldEvidence<FakeFile>(), { first: ended, submitUnheld: true });
    expect(formPackages).not.toHaveBeenCalled();
    expect(sent).toMatchObject({ formationError: null, unfinished: true, formation: { refused: ended.refused } });
    expect(sent.packages.map((p) => p.outcome.kind)).toEqual(['submitted']);
  });

  it('a company that leaves between two steps loses nothing the first formed; any other failure is still told', async () => {
    const first = formation([pkg('P-A', ENTITY_A)], { formed: 1, stagedRows: 7 });
    const refuse = (code: string) => vi.fn(async () => { throw Object.assign(new Error(code), { code }); });
    const deps = (code: string) => fakeDeps({ formPackages: refuse(code), submitPackages: vi.fn(async (ids: string[]) => ({ submitted: ids, failed: [] })) });
    const held = emptyHeldEvidence<FakeFile>();
    const kept = await continueBulkUpload(deps('bulk_upload_outside_selected_company'), UPLOAD, held, { first, submitUnheld: true });
    // Codex round 4, F36: what stopped it is said beside what was formed.
    expect(kept).toMatchObject({ formationError: { code: 'bulk_upload_outside_selected_company' }, unfinished: true, formation: { stagedRows: 7 } });
    expect(kept.packages.map((p) => p.outcome.kind)).toEqual(['submitted']);
    expect(await continueBulkUpload(deps('internal_error'), UPLOAD, held, { first, submitUnheld: true })).toMatchObject({ formation: null, formationError: { code: 'internal_error' } });
    // The first step of a resume has nothing before it, but the packages on screen are still formed.
    const [shown] = kept.packages;
    expect(await continueBulkUpload(deps('bulk_upload_outside_selected_company'), UPLOAD, held, { submitUnheld: true, previous: [shown!] })).toMatchObject({ formation: null, packages: [shown] });
    expect(await continueBulkUpload(deps('bulk_upload_outside_selected_company'), UPLOAD, held, { submitUnheld: true })).toMatchObject({ formation: null, formationError: { code: 'bulk_upload_outside_selected_company' } });
  });

  it('on a resume a package with no held file is still tried: evidence attached before is enough, and the server\'s refusal reads as the evidence message', async () => {
    const deps = fakeDeps({ submitPackages: vi.fn(async () => ({ submitted: ['P-A'], failed: [{ batchId: 'P-B', code: 'evidence_required' }] })) });
    const resumed = await continueBulkUpload(deps, UPLOAD, emptyHeldEvidence<FakeFile>(), { submitUnheld: true });
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-A', 'P-B']);
    expect(resumed.packages.map((p) => p.outcome.kind)).toEqual(['submitted', 'needs_evidence']);
  });

  // phase3-follow-ups-group-a, item 11c (design D9).
  it('scenario "A resume beside a returned package": the draft is sent, the returned one is not and is shown returned', async () => {
    const deps = finishing(fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A, 'rejected'), pkg('P-B', ENTITY_B)], { formed: 0 })),
      submitPackages: vi.fn(async (ids: string[]) => ({ submitted: ids, failed: [] })),
    }));
    const resumed = await continueBulkUpload(deps, UPLOAD, emptyHeldEvidence<FakeFile>(), { submitUnheld: true });
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-B']);
    expect(resumed.packages.map((p) => [p.fuelBatchId, p.outcome.kind])).toEqual([['P-A', 'returned'], ['P-B', 'submitted']]);
    // A returned package is a decision, not unfinished work.
    expect(resumed.unfinished).toBe(false);
  });

  it('scenario "A document is added to the returned package": its own held file is attached and the package is sent again', async () => {
    const deps = fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A, 'rejected'), pkg('P-B', ENTITY_B)], { formed: 0 })),
      submitPackages: vi.fn(async (ids: string[]) => ({ submitted: ids, failed: [] })),
    });
    const resumed = await continueBulkUpload(deps, UPLOAD, held({ [ENTITY_A]: [{ name: 'a.pdf' }] }), { submitUnheld: true });
    expect(deps.uploadToPackage).toHaveBeenCalledWith('P-A', { name: 'a.pdf' });
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-A', 'P-B']);
    expect(resumed.packages.map((p) => p.outcome.kind)).toEqual(['submitted', 'submitted']);
  });

  it('a file for every waiting package is not added to a returned one, which stays returned', async () => {
    const deps = fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A, 'rejected'), pkg('P-B', ENTITY_B)], { formed: 0 })),
      submitPackages: vi.fn(async (ids: string[]) => ({ submitted: ids, failed: [] })),
    });
    const resumed = await continueBulkUpload(deps, UPLOAD, { all: [{ name: 'all.pdf' }], byPackage: {} }, { submitUnheld: true });
    expect(deps.uploadToPackages).toHaveBeenCalledWith(['P-B'], { name: 'all.pdf' });
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-B']);
    expect(resumed.packages.map((p) => p.outcome.kind)).toEqual(['returned', 'submitted']);
  });

  // QA review P3-1: the "add to all" file goes to draft packages only, so the
  // panel offers it, and the send, only for them — never for returned ones.
  it('the file for every package is offered for waiting drafts only, never for returned packages, whatever their outcome', () => {
    const returnedFailed = (id: string, entity: string) => ({
      ...mergeFormation([], formation([pkg(id, entity, 'rejected')]))[0]!, outcome: { kind: 'failed' as const, code: 'evidence_file_type' },
    });
    const twoReturned = [returnedFailed('P-A', ENTITY_A), returnedFailed('P-B', ENTITY_B)];
    expect(allFileTargets(twoReturned)).toEqual([]);
    // Nothing waits for that file: the send is not offered for it alone.
    expect(sendWaits(twoReturned, { all: [{ name: 'all.pdf' }], byPackage: {} })).toBe(false);
    const draft = mergeFormation([], formation([pkg('P-C', ENTITY_C)]))[0]!;
    expect(allFileTargets([draft, ...twoReturned]).map((p) => p.fuelBatchId)).toEqual(['P-C']);
    expect(sendWaits([draft, ...twoReturned], emptyHeldEvidence<FakeFile>())).toBe(true);
    // A returned package with its own document added is sent.
    expect(sendWaits(twoReturned, held({ [ENTITY_A]: [{ name: 'a.pdf' }] }))).toBe(true);
  });

  // External review of group A, P2: the failure is listed under the package,
  // which stays returned with its link to the approver's note (was QA B4/B7).
  it('a returned package whose own document failed to attach stays returned, the failure listed under it', async () => {
    const deps = fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A, 'rejected')], { formed: 0 })),
      uploadToPackage: vi.fn(async () => { throw Object.assign(new Error('bad type'), { code: 'evidence_file_type' }); }),
    });
    const resumed = await continueBulkUpload(deps, UPLOAD, held({ [ENTITY_A]: [{ name: 'a.exe' }] }), { submitUnheld: true });
    expect(deps.submitPackages).not.toHaveBeenCalled();
    expect(resumed.packages[0]!.outcome).toEqual({ kind: 'returned' });
    expect(resumed.packages[0]!.evidenceFailures).toEqual([{ fileName: 'a.exe', code: 'evidence_file_type' }]);
  });

  it('a formation read again shows a returned package returned, keeping the failures this screen met', () => {
    const before = { ...mergeFormation([], formation([pkg('P-A', ENTITY_A, 'rejected')]))[0]!, evidenceFailures: [{ fileName: 'a.exe', code: 'evidence_file_type' }] };
    const merged = mergeFormation([before], formation([pkg('P-A', ENTITY_A, 'rejected')]))[0]!;
    expect(merged.outcome).toEqual({ kind: 'returned' });
    expect(merged.evidenceFailures).toEqual([{ fileName: 'a.exe', code: 'evidence_file_type' }]);
  });

  it('a returned package given back a file it already holds is not sent again (external review P2)', async () => {
    const deps = fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A, 'rejected')], { formed: 0 })),
      uploadToPackage: vi.fn(async () => ({ id: 'ev-old', reused: true })),
      submitPackages: vi.fn(async (ids: string[]) => ({ submitted: ids, failed: [] })),
    });
    const resumed = await continueBulkUpload(deps, UPLOAD, held({ [ENTITY_A]: [{ name: 'same.pdf' }] }), { submitUnheld: true });
    expect(deps.submitPackages).not.toHaveBeenCalled();
    expect(resumed.packages[0]!.outcome.kind).toBe('returned');
  });

  it('after a refresh, a file held for a package that is no longer open is dropped (external review P2)', () => {
    // P-A was sent again from its package sheet meanwhile; P-B still waits.
    const now = mergeFormation([], formation([pkg('P-A', ENTITY_A, 'submitted'), pkg('P-B', ENTITY_B)]));
    const kept = heldForOpenPackages(held({ [ENTITY_A]: [{ name: 'a.pdf' }], [ENTITY_B]: [{ name: 'b.pdf' }] }), now);
    expect(Object.values(kept.byPackage).flat()).toEqual([{ name: 'b.pdf' }]);
    expect(sendWaits(now, kept)).toBe(true);
  });

  it('what a send leaves held: every file when no package was read, else those a package is still to come for (Codex round 5, F41)', () => {
    const files = held({ [ENTITY_A]: [{ name: 'a.pdf' }], [ENTITY_B]: [{ name: 'b.pdf' }] }, [{ name: 'all.pdf' }]);
    const after = (now: BulkPackagesResultDTO) => heldAfterSend(files, { formation: now, packages: mergeFormation([], now) });
    expect(heldAfterSend(files, { formation: null, packages: [] })).toEqual(files);
    // Every package was there, and took both.
    expect(after(formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B)]))).toEqual(held({}));
    // B has no package yet: its file and the shared one wait, through a refresh too.
    const now = formation([pkg('P-A', ENTITY_A)], { stagedRows: 4 });
    const left = after(now);
    expect([left.byPackage, left.all]).toEqual([{ [ENTITY_B]: [{ name: 'b.pdf' }] }, files.all]);
    expect(heldForOpenPackages(left, now.packages)).toEqual(left);
    // No draft was there to take the shared one.
    for (const none of [[], [pkg('P-A', ENTITY_A, 'rejected')]]) expect(after(formation(none)).all).toEqual(files.all);
  });

  it('the file for every package goes once to each: not again to a draft that took it, again to one that could not, and to one formed later', async () => {
    const photo = { name: 'statement.jpg' };
    const first = fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B)], { formed: 0, stagedRows: 4 })),
      uploadToPackages: vi.fn(async () => ({ attached: [{ fuelBatchId: 'P-A', evidenceId: 'E' }], failed: [{ fuelBatchId: 'P-B', code: 'storage_unavailable' }] })),
      submitPackages: vi.fn(async () => ({ submitted: [], failed: [{ batchId: 'P-A', code: 'variance_reason_required' }] })),
    });
    const outcome = await continueBulkUpload(first, UPLOAD, held({}, [photo]), { submitUnheld: false });
    const later = fakeDeps({ formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A), pkg('P-B', ENTITY_B), pkg('P-C', ENTITY_C)], { formed: 0 })) });
    const kept = heldAfterSend(held({}, [photo]), outcome);
    await continueBulkUpload(later, UPLOAD, { ...kept, all: [...kept.all, { name: 'new.jpg' }] }, { submitUnheld: true });
    expect(vi.mocked(later.uploadToPackages).mock.calls).toEqual([[['P-B', 'P-C'], photo], [['P-A', 'P-B', 'P-C'], { name: 'new.jpg' }]]);
  });

  // External review 2 of group A (D9).
  it('says every package was submitted only when every package was: a returned one left is said so (P2)', async () => {
    const deps = fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A, 'rejected')], { formed: 0, unfinished: false })),
      uploadToPackage: vi.fn(async () => ({ id: 'ev-old', reused: true })),
    });
    const resumed = await continueBulkUpload(deps, UPLOAD, held({ [ENTITY_A]: [{ name: 'same.pdf' }] }), { submitUnheld: true });
    expect(resumed.unfinished).toBe(false);
    expect(sendResultKey(resumed)).toBe('returnedLeft');
    const sent = await continueBulkUpload(finishing(fakeDeps()), UPLOAD, emptyHeldEvidence<FakeFile>(), { submitUnheld: true });
    expect(sendResultKey(sent)).toBe('done');
    expect(sendResultKey({ ...sent, formation: null })).toBe('interrupted');
  });

  it('a returned package whose submit is refused after a new document stays returned with the refusal, and the next send tries it again (P2)', async () => {
    const deps = fakeDeps({
      formPackages: vi.fn(async () => formation([pkg('P-A', ENTITY_A, 'rejected')], { formed: 0 })),
      uploadToPackage: vi.fn(async () => ({ id: 'ev-new' })),
      submitPackages: vi.fn(async () => ({ submitted: [], failed: [{ batchId: 'P-A', code: 'variance_reason_required' }] })),
    });
    const first = await continueBulkUpload(deps, UPLOAD, held({ [ENTITY_A]: [{ name: 'new.pdf' }] }), { submitUnheld: true });
    expect(first.packages[0]).toMatchObject({ outcome: { kind: 'returned' }, submitRefusal: 'variance_reason_required', documentAdded: true });
    // The reason is given on the package sheet; sent again with no file picked anew, it is tried.
    vi.mocked(deps.submitPackages).mockResolvedValueOnce({ submitted: ['P-A'], failed: [] });
    const second = await continueBulkUpload(deps, UPLOAD, emptyHeldEvidence<FakeFile>(), { submitUnheld: true, previous: first.packages });
    expect(deps.submitPackages).toHaveBeenLastCalledWith(['P-A']);
    expect(second.packages[0]!.outcome.kind).toBe('submitted');
    // A formation read again (after a step on the package sheet, which may
    // have removed that document) keeps the refusal but not the right to
    // send again without a new file (external review 3, P2).
    const merged = mergeFormation(first.packages, formation([pkg('P-A', ENTITY_A, 'rejected')]))[0]!;
    expect(merged).toMatchObject({ outcome: { kind: 'returned' }, submitRefusal: 'variance_reason_required' });
    expect(merged.documentAdded).toBeUndefined();
    expect(sendWaits([merged], emptyHeldEvidence<FakeFile>())).toBe(false);
    const third = await continueBulkUpload(deps, UPLOAD, emptyHeldEvidence<FakeFile>(), { submitUnheld: true, previous: [merged] });
    expect(third.packages[0]!.outcome.kind).toBe('returned');
    expect(deps.submitPackages).toHaveBeenCalledTimes(2);
  });

  it('names the send result for what is there: no package, only withdrawn, a recalled draft (external review 3, P3)', () => {
    const at = (packages: Parameters<typeof mergeFormation>[1]['packages'], unfinished = false) => ({
      formation: formation(packages), unfinished, packages: mergeFormation([], formation(packages)),
    });
    expect(sendResultKey(at([]))).toBe('nothingSent');
    expect(sendResultKey(at([pkg('P-A', ENTITY_A, 'withdrawn')]))).toBe('nothingSent');
    // Sent before and recalled: a draft again, waiting for its uploader — not a returned package.
    expect(sendResultKey(at([pkg('P-A', ENTITY_A, 'draft')]))).toBe('unfinished');
    expect(sendResultKey(at([pkg('P-A', ENTITY_A, 'rejected')]))).toBe('returnedLeft');
    expect(sendResultKey(at([pkg('P-A', ENTITY_A, 'approved'), pkg('P-B', ENTITY_B, 'withdrawn')]))).toBe('done');
  });

  it('of two refreshes, only the later one is applied, whatever order they answer in (P2)', () => {
    const runs = newerWins();
    const first = runs.begin();
    const second = runs.begin();
    expect(runs.isLatest(second)).toBe(true);
    expect(runs.isLatest(first)).toBe(false);
  });

  it('a formation read again labels a returned package returned, not waiting for evidence', () => {
    const merged = mergeFormation([], formation([pkg('P-A', ENTITY_A, 'rejected'), pkg('P-B', ENTITY_B)]));
    expect(merged.map((p) => p.outcome.kind)).toEqual(['returned', 'needs_evidence']);
  });
});

describe('owner review P2: more packages than one request takes are sent in groups of FUEL_BULK_SUBMIT_MAX', () => {
  // 201 entities: one package each, a little over what one call may carry.
  const many = Array.from({ length: FUEL_BULK_SUBMIT_MAX + 1 }, (_, i) =>
    pkg(`P-${String(i).padStart(3, '0')}`, `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`),
  );
  const ids = many.map((p) => p.fuelBatchId);
  /** Stubs that refuse a call over the cap, as the API's DTOs do. */
  function cappedDeps(overrides: Partial<BulkSendDeps<FakeFile>> = {}) {
    const refuseOverCap = (n: number) => {
      if (n > FUEL_BULK_SUBMIT_MAX) throw Object.assign(new Error('validation'), { code: 'validation_failed' });
    };
    return fakeDeps({
      send: vi.fn(async () => ({ ...(await fakeDeps().send(UPLOAD, { columns: {} })), formation: formation(many) })),
      formPackages: vi.fn(async () => formation(many, { formed: 0 })),
      uploadToPackages: vi.fn(async (batchIds: string[]) => {
        refuseOverCap(batchIds.length);
        return { attached: batchIds.map((fuelBatchId) => ({ fuelBatchId, evidenceId: `E-${fuelBatchId}` })), failed: [] };
      }),
      submitPackages: vi.fn(async (batchIds: string[]) => {
        refuseOverCap(batchIds.length);
        return { submitted: batchIds, failed: [] };
      }),
      ...overrides,
    });
  }

  it('a send of 201 packages with "Add to all packages": evidence and submit each go in two calls (200 + 1), and every package is submitted', async () => {
    const deps = finishing(cappedDeps());
    const outcome = await sendBulkUpload(deps, UPLOAD, { columns: {} }, held({}, [{ name: 'statement.pdf' }]));
    expect(vi.mocked(deps.uploadToPackages).mock.calls.map(([batch]) => batch.length)).toEqual([FUEL_BULK_SUBMIT_MAX, 1]);
    expect(vi.mocked(deps.uploadToPackages).mock.calls.flatMap(([batch]) => batch)).toEqual(ids);
    expect(vi.mocked(deps.submitPackages).mock.calls.map(([batch]) => batch.length)).toEqual([FUEL_BULK_SUBMIT_MAX, 1]);
    expect(vi.mocked(deps.submitPackages).mock.calls.flatMap(([batch]) => batch)).toEqual(ids);
    expect(outcome.packages.every((p) => p.outcome.kind === 'submitted')).toBe(true);
    expect(outcome.unfinished).toBe(false);
  });

  it('the groups: none for no id, one for exactly the cap, the cap then the rest above it', () => {
    expect(inGroups([])).toEqual([]);
    expect(inGroups(ids.slice(0, FUEL_BULK_SUBMIT_MAX))).toHaveLength(1);
    expect(inGroups(ids).map((g) => g.length)).toEqual([FUEL_BULK_SUBMIT_MAX, 1]);
    expect(FUEL_BULK_SUBMIT_MAX).toBe(200);
  });

  it('the resume splits the same way, and the answers of the groups are merged', async () => {
    const deps = cappedDeps({
      submitPackages: vi.fn(async (batchIds: string[]) => {
        if (batchIds.length > FUEL_BULK_SUBMIT_MAX) throw Object.assign(new Error('validation'), { code: 'validation_failed' });
        // The second group's only package has no evidence attached before.
        return batchIds.length === 1
          ? { submitted: [], failed: [{ batchId: batchIds[0]!, code: 'evidence_required' }] }
          : { submitted: batchIds, failed: [] };
      }),
    });
    const resumed = await continueBulkUpload(deps, UPLOAD, emptyHeldEvidence<FakeFile>(), { submitUnheld: true });
    expect(vi.mocked(deps.submitPackages).mock.calls.map(([batch]) => batch.length)).toEqual([FUEL_BULK_SUBMIT_MAX, 1]);
    expect(resumed.packages.filter((p) => p.outcome.kind === 'submitted')).toHaveLength(FUEL_BULK_SUBMIT_MAX);
    expect(resumed.packages.at(-1)!.outcome).toEqual({ kind: 'needs_evidence' });
    expect(resumed.unfinished).toBe(true);
  });

  it('a group that fails as a whole marks only its own packages; the other group keeps its answer', async () => {
    const deps = cappedDeps({
      uploadToPackages: vi.fn(async (batchIds: string[]) => {
        if (batchIds.length === 1) throw Object.assign(new Error('down'), { code: 'storage_unavailable' });
        return { attached: batchIds.map((fuelBatchId) => ({ fuelBatchId, evidenceId: `E-${fuelBatchId}` })), failed: [] };
      }),
    });
    const outcome = await sendBulkUpload(deps, UPLOAD, { columns: {} }, held({}, [{ name: 'statement.pdf' }]));
    expect(vi.mocked(deps.submitPackages).mock.calls.flatMap(([batch]) => batch)).toEqual(ids.slice(0, FUEL_BULK_SUBMIT_MAX));
    expect(outcome.packages.at(-1)!.outcome).toEqual({ kind: 'failed', code: 'storage_unavailable' });
    expect(outcome.packages.at(-1)!.evidenceFailures).toEqual([{ fileName: 'statement.pdf', code: 'storage_unavailable' }]);
    expect(outcome.packages.slice(0, FUEL_BULK_SUBMIT_MAX).every((p) => p.outcome.kind === 'submitted')).toBe(true);
  });
});

describe('a refused entity released', () => {
  it('the formation read after the release keeps what the screen knew of each package', () => {
    const before = [
      { ...pkg('P-A', ENTITY_A, 'submitted'), outcome: { kind: 'submitted' as const }, evidenceFailures: [] },
      { ...pkg('P-B', ENTITY_B), outcome: { kind: 'failed' as const, code: 'storage_unavailable' }, evidenceFailures: [{ fileName: 'b.pdf', code: 'storage_unavailable' }] },
    ];
    const after = formation([pkg('P-A', ENTITY_A, 'under_review'), pkg('P-B', ENTITY_B), pkg('P-D', ENTITY_C)], { refused: [], stagedRows: 0 });
    const merged = mergeFormation(before, after);
    expect(merged.map((p) => [p.fuelBatchId, p.outcome.kind])).toEqual([
      ['P-A', 'submitted'],
      ['P-B', 'failed'],
      ['P-D', 'needs_evidence'],
    ]);
    expect(merged[1]!.evidenceFailures).toHaveLength(1);
  });

  it('a package decided elsewhere shows its status', () => {
    const merged = mergeFormation([], formation([pkg('P-A', ENTITY_A, 'approved')]));
    expect(merged[0]!.outcome).toEqual({ kind: 'not_open', status: 'approved' });
  });
});

describe('spec "Recent uploads are listed under the box"', () => {
  const recent = (status: BulkRecentUploadDTO['status'], mine: boolean, statuses: FuelBatchStatus[] = []): BulkRecentUploadDTO => ({
    id: UPLOAD,
    category: 'Mobile Combustion',
    fileName: 'sales.xlsx',
    createdAt: '2026-12-01T09:00:00.000Z',
    uploadedBy: 'u1',
    uploaderName: 'Entry User',
    mine,
    status,
    stagedRows: 0,
    packages: statuses.map((s, i) => ({ fuelBatchId: `P${i}`, subsidiaryId: ENTITY_A, locationId: null, status: s })),
  });

  it('its uploader continues or discards a draft and resumes an unfinished send; a reader downloads a sent one', () => {
    expect(recentUploadActions(recent('draft', true))).toEqual(['continue', 'discard']);
    expect(recentUploadActions(recent('draft', false))).toEqual([]);
    expect(recentUploadActions(recent('unfinished', true))).toEqual(['resume', 'download']);
    expect(recentUploadActions(recent('unfinished', false))).toEqual(['download']);
    expect(recentUploadActions(recent('completed', true))).toEqual(['download']);
  });

  it('scenario "After a send": three packages counted by status, in the lifecycle\'s order', () => {
    expect(packageStatusCounts(recent('unfinished', true, ['submitted', 'draft', 'submitted']))).toEqual([
      { status: 'draft', count: 1 },
      { status: 'submitted', count: 2 },
    ]);
  });

  it('owner review P2: past the latest 20, the caller\'s draft and unfinished uploads are listed first, every one once, whatever the length', () => {
    const sent = Array.from({ length: 20 }, (_, i) => ({ ...recent('completed', i % 2 === 0), id: `C-${i}` }));
    const mineUnfinished = { ...recent('unfinished', true), id: 'U-old' };
    const mineDraft = { ...recent('draft', true), id: 'D-old' };
    const othersUnfinished = { ...recent('unfinished', false), id: 'U-other' };
    // The API's answer: the latest 20, then the caller's own open work older than them (one repeated by the union).
    const answer = [sent[0]!, othersUnfinished, ...sent.slice(1), mineUnfinished, mineDraft, { ...mineUnfinished }];
    const shown = recentUploadsInOrder(answer);
    expect(shown.map((u) => u.id).slice(0, 2)).toEqual(['U-old', 'D-old']);
    expect(shown).toHaveLength(23);
    expect(new Set(shown.map((u) => u.id)).size).toBe(23);
    // The rest keep the API's order (newest first).
    expect(shown.slice(2).map((u) => u.id)).toEqual(['C-0', 'U-other', ...sent.slice(1).map((u) => u.id)]);
    expect(recentUploadsInOrder([])).toEqual([]);
  });

  it('"Load more open uploads": a further page of the caller\'s open uploads joins the list, each once, open work first', () => {
    const shown = recentUploadsInOrder([
      { ...recent('draft', true), id: 'D-1' },
      { ...recent('completed', false), id: 'C-1' },
      { ...recent('unfinished', true), id: 'U-1' },
    ]);
    // The next page repeats the boundary's upload and carries older open work.
    const page = [{ ...recent('unfinished', true), id: 'U-1' }, { ...recent('draft', true), id: 'D-2' }, { ...recent('unfinished', true), id: 'U-2' }];
    const merged = withOpenUploadsPage(shown, page);
    expect(merged.map((u) => u.id)).toEqual(['D-1', 'U-1', 'D-2', 'U-2', 'C-1']);
    expect(withOpenUploadsPage(merged, [])).toEqual(merged);
  });

  describe('the list\'s version (owner review 3, P2): an answer for an older list changes nothing', () => {
    const open = (id: string) => ({ ...recent('draft', true), id });
    const ids = (list: RecentUploadsList<BulkRecentUploadDTO>) => list.uploads?.map((u) => u.id) ?? null;
    // Pages 1 and 2 of the caller's open uploads are shown; page 3 continues at C2.
    const shownTwoPages = (): RecentUploadsList<BulkRecentUploadDTO> => {
      let list: RecentUploadsList<BulkRecentUploadDTO> = recentUploadsRefreshStarted(INITIAL_RECENT_UPLOADS);
      list = withRecentUploadsAnswer(list, list.version, { items: [open('D1'), open('D2')], openNextCursor: 'C1' });
      list = withOpenUploadsAnswer(list, list.version, { items: [open('D3'), open('D4')], nextCursor: 'C2' });
      return list;
    };

    it('pages load in order while nothing else happens', () => {
      const list = shownTwoPages();
      expect(ids(list)).toEqual(['D1', 'D2', 'D3', 'D4']);
      expect(list.openCursor).toBe('C2');
      const next = withOpenUploadsAnswer(list, list.version, { items: [open('D5')], nextCursor: null });
      expect(ids(next)).toEqual(['D1', 'D2', 'D3', 'D4', 'D5']);
      expect(next.openCursor).toBeNull();
    });

    it('page 3 answered after a discard\'s refresh is dropped: page 2\'s open work stays reachable', () => {
      let list = shownTwoPages();
      const page3 = list.version; // "Load more" asked for page 3
      list = recentUploadsRefreshStarted(list); // D2 discarded: the first page again
      const refresh = list.version;
      list = withRecentUploadsAnswer(list, refresh, { items: [open('D1'), open('D3')], openNextCursor: 'C1b' });
      list = withOpenUploadsAnswer(list, page3, { items: [open('D5'), open('D6')], nextCursor: null });
      expect(ids(list)).toEqual(['D1', 'D3']);
      expect(list.openCursor).toBe('C1b');
    });

    it('page 3 answered while the refresh is still running is dropped too', () => {
      let list = shownTwoPages();
      const page3 = list.version;
      list = recentUploadsRefreshStarted(list);
      const refresh = list.version;
      list = withOpenUploadsAnswer(list, page3, { items: [open('D5')], nextCursor: null });
      expect(ids(list)).toEqual(['D1', 'D2', 'D3', 'D4']);
      expect(list.openCursor).toBe('C2');
      list = withRecentUploadsAnswer(list, refresh, { items: [open('D1'), open('D3')], openNextCursor: 'C1b' });
      expect(ids(list)).toEqual(['D1', 'D3']);
      expect(list.openCursor).toBe('C1b');
    });

    it('a page asked with the old list\'s cursor while the refresh ran is dropped once the refresh lands', () => {
      let list = recentUploadsRefreshStarted(shownTwoPages());
      const refresh = list.version;
      const page3 = list.version; // asked with C2, the old list's cursor
      list = withRecentUploadsAnswer(list, refresh, { items: [open('D1'), open('D3')], openNextCursor: 'C1b' });
      list = withOpenUploadsAnswer(list, page3, { items: [open('D5')], nextCursor: null });
      expect(ids(list)).toEqual(['D1', 'D3']);
      expect(list.openCursor).toBe('C1b');
    });

    it('of two refreshes, only the newer one\'s answer lands, whatever the order', () => {
      let list = shownTwoPages();
      list = recentUploadsRefreshStarted(list);
      const older = list.version;
      list = recentUploadsRefreshStarted(list);
      const newer = list.version;
      list = withRecentUploadsAnswer(list, newer, { items: [open('N1')], openNextCursor: null });
      list = withRecentUploadsAnswer(list, older, { items: [open('O1')], openNextCursor: 'C-old' });
      expect(ids(list)).toEqual(['N1']);
      expect(list.openCursor).toBeNull();
      // An older refresh's failure does not touch it either.
      expect(withRecentUploadsFailure(list, older)).toBe(list);
    });

    it('a failed first load shows an empty list, never the skeleton forever; a failed refresh keeps what is shown', () => {
      const first = recentUploadsRefreshStarted(INITIAL_RECENT_UPLOADS);
      expect(withRecentUploadsFailure(first, first.version).uploads).toEqual([]);
      const shown = recentUploadsRefreshStarted(shownTwoPages());
      expect(ids(withRecentUploadsFailure(shown, shown.version))).toEqual(['D1', 'D2', 'D3', 'D4']);
    });
  });

  it('the statuses read in both languages', () => {
    expect(MESSAGES.en.bulkFlow.recent.statuses).toEqual({ draft: 'Draft', unfinished: 'Unfinished', completed: 'Completed' });
    expect(MESSAGES.tr.bulkFlow.recent.title).toBe('Son yüklemeler');
  });
});

describe('spec "Bulk upload is offered where its category opens it"', () => {
  it('scenario "Mobile Combustion": Manual entry and Bulk upload', () => {
    expect(entryModesFor('Mobile Combustion', true)).toEqual(['manual', 'bulk']);
    expect(MESSAGES.tr.dataEntry.entryMode.manual).toBe('Manuel giriş');
    expect(MESSAGES.tr.dataEntry.entryMode.bulk).toBe('Toplu yükleme');
  });

  it('scenario "Electricity": no bulk upload box, nor for any other category', () => {
    expect(entryModesFor('Electricity', true)).toEqual(['manual']);
    for (const category of ['Natural Gas', 'Fuel', 'Refrigerants', 'Water']) expect(entryModesFor(category, true)).toEqual(['manual']);
    // A chosen bulk mode falls back to manual where bulk is not offered.
    expect(effectiveEntryMode('bulk', entryModesFor('Electricity', true))).toBe('manual');
  });

  it('a role that authors nothing is offered manual entry alone', () => {
    expect(entryModesFor('Mobile Combustion', false)).toEqual(['manual']);
  });

  it('the central reporter membership: Bulk upload beside Manual entry for Mobile Combustion only', () => {
    const user = {
      access: [
        { subsidiaryId: ENTITY_A, categories: ['Mobile Combustion', 'Electricity'], kind: 'central_reporter' },
      ] satisfies UserAccessRowDTO[],
      selectedMembership: 'central_reporter',
    };
    expect(grantEntryBoxes(user)).toEqual([
      { category: 'Electricity', bulk: false },
      { category: 'Mobile Combustion', bulk: true },
    ]);
  });
});

describe('spec "A masterkey and a central reporter manage the saved choices": who is offered the screen', () => {
  const as = (role: UserRole, extra: { access?: UserAccessRowDTO[]; selectedMembership?: string | null } = {}) => ({
    role,
    access: extra.access ?? [],
    selectedMembership: extra.selectedMembership ?? null,
  });
  const grant = (categories: UserAccessRowDTO['categories']): UserAccessRowDTO[] => [{ subsidiaryId: ENTITY_A, categories, kind: 'central_reporter' }];

  it('a masterkey: every bulk category', () => {
    expect(mayManageBulkMappings(as('masterkey'))).toBe(true);
    expect(managedBulkCategories(as('masterkey'))).toEqual(['Mobile Combustion']);
  });

  it('the central reporter membership, when its grant ticks Mobile Combustion', () => {
    const reporter = as('standard_user', { access: grant(['Mobile Combustion']), selectedMembership: 'central_reporter' });
    expect(mayManageBulkMappings(reporter)).toBe(true);
    expect(managedBulkCategories(reporter)).toEqual(['Mobile Combustion']);
    expect(mayManageBulkMappings(as('standard_user', { access: grant(['Electricity']), selectedMembership: 'central_reporter' }))).toBe(false);
  });

  it('scenario "A standard user": not offered — nor a super_admin, an auditor, or the reporter under a company membership', () => {
    expect(mayManageBulkMappings(as('standard_user', { access: [{ subsidiaryId: ENTITY_A, categories: ['Mobile Combustion'], kind: 'assigned' }] }))).toBe(false);
    expect(mayManageBulkMappings(as('super_admin'))).toBe(false);
    expect(mayManageBulkMappings(as('auditor'))).toBe(false);
    expect(mayManageBulkMappings(as('standard_user', { access: grant(['Mobile Combustion']), selectedMembership: ENTITY_B }))).toBe(false);
    expect(mayManageBulkMappings(null)).toBe(false);
    expect(managedBulkCategories(as('standard_user'))).toEqual([]);
  });
});

describe('spec "Only a manager of saved choices saves an answer that leaves rows out": who is told the answer applies to this upload only', () => {
  const MC = 'Mobile Combustion';
  const as = (role: UserRole, extra: { access?: UserAccessRowDTO[]; selectedMembership?: string | null } = {}) => ({
    role,
    access: extra.access ?? [],
    selectedMembership: extra.selectedMembership ?? null,
  });
  const grant = (categories: UserAccessRowDTO['categories']): UserAccessRowDTO[] => [{ subsidiaryId: ENTITY_A, categories, kind: 'central_reporter' }];

  it('saves for a masterkey and for the central reporter of the category: no hint', () => {
    expect(savesRowHidingAnswers(as('masterkey'), MC)).toBe(true);
    expect(savesRowHidingAnswers(as('standard_user', { access: grant([MC]), selectedMembership: 'central_reporter' }), MC)).toBe(true);
  });

  it('applies to this upload only for a standard user, a super_admin, a reporter under a company membership or without the category: the hint', () => {
    expect(savesRowHidingAnswers(as('standard_user', { access: [{ subsidiaryId: ENTITY_A, categories: [MC], kind: 'assigned' }], selectedMembership: ENTITY_A }), MC)).toBe(false);
    expect(savesRowHidingAnswers(as('super_admin', { access: [{ subsidiaryId: ENTITY_A, categories: [], kind: 'assigned' }], selectedMembership: ENTITY_A }), MC)).toBe(false);
    expect(savesRowHidingAnswers(as('standard_user', { access: grant([MC]), selectedMembership: ENTITY_B }), MC)).toBe(false);
    expect(savesRowHidingAnswers(as('standard_user', { access: grant(['Electricity']), selectedMembership: 'central_reporter' }), MC)).toBe(false);
    expect(savesRowHidingAnswers(null, MC)).toBe(false);
  });
});
