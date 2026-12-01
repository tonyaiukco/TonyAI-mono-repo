import { describe, expect, it, vi } from 'vitest';
import { copyFor } from '@/lib/i18n/testing';
import { MESSAGES } from '@/messages';
import {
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
  isAnswered,
  managedBulkCategories,
  mayManageBulkMappings,
  mergeFormation,
  openQuestions,
  overlapNotes,
  uploadedBeforeNote,
  packageStatusCounts,
  recentUploadActions,
  sendBulkUpload,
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
    { key: ENTITY_A, subsidiaryId: ENTITY_A, locationId: null, name: 'Enerya Konya', companyName: 'Enerya Konya' },
    { key: ENTITY_B, subsidiaryId: ENTITY_B, locationId: null, name: 'Acme Gaz', companyName: 'Acme Gaz' },
    { key: ENTITY_C, subsidiaryId: ENTITY_A, locationId: ENTITY_C, name: 'Merkez Ofis', companyName: 'Enerya Konya' },
  ],
  entityValues: [
    // An unrecognised company name in three rows: asked once.
    { key: 'ENERYA', name: 'Enerya', rows: 3, mark: 'unknown', reason: 'no_match', target: null, suggestions: [ENTITY_C, ENTITY_A] },
    { key: 'ACME GAZ', name: 'ACME GAZ', rows: 40, mark: 'recognised', reason: null, target: { subsidiaryId: ENTITY_B, locationId: null }, suggestions: [] },
  ],
  fuelValues: [
    { key: 'V-POWER', name: 'V-Power', rows: 5, mark: 'unknown', answer: null },
    { key: 'MOTORIN', name: 'Motorin', rows: 38, mark: 'recognised', answer: 'diesel' },
  ],
  usageValues: [
    { key: '01006128', rows: 474, roadPlate: false, mark: 'unknown', usage: null },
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
  fileTotal: '1793572.28',
  totalToSend: '1521036.46',
  byReason: { total_row: { rows: 1, quantity: '1793572.28' } },
  skipped: [{ row: 54, reason: 'total_row', field: null }],
  packages: [
    { subsidiaryId: ENTITY_A, locationId: null, name: 'Enerya Konya', rows: 30, quantity: '1000' },
    { subsidiaryId: ENTITY_B, locationId: null, name: 'Acme Gaz', rows: 21, quantity: '521036.46' },
  ],
  ...overrides,
});

function run(state: BulkFlowState, ...actions: BulkFlowAction[]): BulkFlowState {
  return actions.reduce(bulkFlowReducer, state);
}

/** A flow at the preview: the file stored once, the columns suggested, every value answered. */
function atPreview(): BulkFlowState {
  return run(
    INITIAL_BULK_FLOW,
    { type: 'uploaded', upload: upload() },
    { type: 'columnsLoaded', info: columnsInfo },
    { type: 'goTo', step: 'columns' },
    { type: 'valuesLoaded', values },
    { type: 'goTo', step: 'values' },
    { type: 'answerEntity', key: 'ENERYA', answer: { answer: 'entity', entityKey: ENTITY_A } },
    { type: 'answerFuel', key: 'V-POWER', answer: 'diesel' },
    { type: 'answerUsage', key: '01006128', usage: 'off_road' },
    { type: 'previewLoaded', preview: previewOf() },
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
    const forward = run(changed, { type: 'valuesLoaded', values }, { type: 'goTo', step: 'values' });
    expect(forward.step).toBe('values');
    expect(choicesRequest(forward).answers?.entities).toEqual([{ key: 'ENERYA', answer: 'entity', entityKey: ENTITY_A }]);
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
    const state = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, { type: 'columnsLoaded', info: columnsInfo });
    expect(state.columns).toEqual({ entity: 1, plate: 4, fuel: 5, quantity: 3, period: 2, recordNo: null, invoiceNo: null });
    expect(valuesRequest(state)).toEqual({ columns: { entity: 1, plate: 4, fuel: 5, quantity: 3, period: 2 } });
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
    expect(valuesRequest({ columns: all, fileValues: { plate: 'DEPO-OTOMOTİV', period: { kind: 'annual', year: 2025 } } })).toEqual({ columns: all });
    expect(valuesRequest({ columns: { ...all, plate: null }, fileValues: { plate: ' DEPO-OTOMOTİV ' } }).fileValues).toEqual({ plate: 'DEPO-OTOMOTİV' });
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
    expect(questions.map((q) => `${q.kind}:${q.key}`)).toEqual(['entity:ENERYA', 'fuel:V-POWER', 'usage:01006128']);
    expect(questions[0]!.value.rows).toBe(3);

    const answered = run(atPreview());
    expect(choicesRequest(answered).answers).toEqual({
      entities: [{ key: 'ENERYA', answer: 'entity', entityKey: ENTITY_A }],
      fuels: [{ key: 'V-POWER', answer: 'diesel' }],
      usages: [{ key: '01006128', usage: 'off_road' }],
    });
  });

  it('a recognised or saved value is not asked; an entity answer needs its entity', () => {
    const state = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, { type: 'columnsLoaded', info: columnsInfo }, { type: 'valuesLoaded', values });
    expect(openQuestions(state)).toBe(3);
    const q = valueQuestions(values)[0]!;
    expect(isAnswered(q, { entities: { ENERYA: { answer: 'entity' } }, fuels: {}, usages: {} })).toBe(false);
    expect(isAnswered(q, { entities: { ENERYA: { answer: 'skip' } }, fuels: {}, usages: {} })).toBe(true);
  });

  it('scenario "Skip the row" and out of scope are answers too', () => {
    const state = run(atPreview(), { type: 'answerEntity', key: 'ENERYA', answer: { answer: 'out_of_scope' } });
    expect(choicesRequest(state).answers?.entities).toEqual([{ key: 'ENERYA', answer: 'out_of_scope' }]);
  });

  it('an answer to a value the file no longer has is not sent; a saved usage is never overridden; a road plate may be changed', () => {
    const state = run(
      atPreview(),
      { type: 'answerEntity', key: 'GONE', answer: { answer: 'skip' } },
      { type: 'answerUsage', key: 'DEPO1', usage: 'on_road' },
      { type: 'answerUsage', key: '06ABC123', usage: 'off_road' },
    );
    const answers = choicesRequest(state).answers!;
    expect(answers.entities.map((a) => a.key)).toEqual(['ENERYA']);
    expect(answers.usages).toEqual([
      { key: '01006128', usage: 'off_road' },
      { key: '06ABC123', usage: 'off_road' },
    ]);
  });

  it('a file with no company column asks one entity for every row, and the values stay', () => {
    const noEntity = run(INITIAL_BULK_FLOW, { type: 'uploaded', upload: upload() }, { type: 'columnsLoaded', info: columnsInfo }, { type: 'setColumn', field: 'entity', column: null }, { type: 'valuesLoaded', values: { ...values, entityValues: [] } });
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
    expect(atPreview().answers.entities.ENERYA).toBeDefined();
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
  const names = { company: () => 'Enerya Konya', fuel: (f: string) => (f === 'diesel' ? 'Diesel' : f) };

  it('one line per company, fuel and year, naming them; the send stays open', () => {
    const notes = overlapNotes([overlap('on_road'), overlap('off_road'), overlap('on_road', 2024)], names, copyFor('bulkFlow', 'en'));
    expect(notes).toEqual([
      'Enerya Konya · Diesel · 2025: This company, fuel and year already have monthly/yearly records; make sure you are not sending the same fuel twice.',
      'Enerya Konya · Diesel · 2024: This company, fuel and year already have monthly/yearly records; make sure you are not sending the same fuel twice.',
    ]);
    expect(canSendPreview(previewOf({ periodOverlaps: [overlap('on_road')] }))).toBe(true);
  });

  it('in Turkish, the owner-approved sentence', () => {
    const [note] = overlapNotes([overlap('on_road')], { company: () => 'Enerya Konya', fuel: () => 'Dizel' }, copyFor('bulkFlow', 'tr'));
    expect(note).toBe('Enerya Konya · Dizel · 2025: Bu şirket, yakıt ve yılda zaten aylık/yıllık kayıt var; aynı yakıtı iki kez göndermediğinizden emin olun.');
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
    expect(formatDecimalText('1793572.28', 'en')).toBe('1,793,572.28');
    expect(formatDecimalText('1521036.46', 'tr')).toBe('1.521.036,46');
    expect(formatDecimalText('272535.820', 'en')).toBe('272,535.82');
    expect(formatDecimalText('9007199254740993', 'en')).toBe('9,007,199,254,740,993');
    expect(copyFor('bulkFlow', 'en').t('units.litres', { value: formatDecimalText('1793572.28', 'en') })).toBe('1,793,572.28 L');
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
    const deps = fakeDeps();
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
    const deps = fakeDeps({
      send: vi.fn(async () => ({ ...(await fakeDeps().send(UPLOAD, { columns: {} })), formation: null })),
      formPackages,
    });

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
    const result = await formUntilSettled(step, UPLOAD, null);
    expect(step).toHaveBeenCalledTimes(3);
    expect(result.refused).toHaveLength(1);
  });

  it('on a resume a package with no held file is still tried: evidence attached before is enough, and the server\'s refusal reads as the evidence message', async () => {
    const deps = fakeDeps({ submitPackages: vi.fn(async () => ({ submitted: ['P-A'], failed: [{ batchId: 'P-B', code: 'evidence_required' }] })) });
    const resumed = await continueBulkUpload(deps, UPLOAD, emptyHeldEvidence<FakeFile>(), { submitUnheld: true });
    expect(deps.submitPackages).toHaveBeenCalledWith(['P-A', 'P-B']);
    expect(resumed.packages.map((p) => p.outcome.kind)).toEqual(['submitted', 'needs_evidence']);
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
