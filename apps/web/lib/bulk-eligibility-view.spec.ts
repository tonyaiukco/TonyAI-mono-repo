import { describe, expect, it } from 'vitest';
import type { BulkEligibilityDTO, BulkEligibilityValueDTO, BulkUploadDTO } from '@/lib/types';
import { EMPTY_ANSWERS, bulkFlowReducer, bulkSelection, choicesRequest, INITIAL_BULK_FLOW } from './bulk-flow-view';
import {
  afterVerdict,
  eligibilityPanel,
  hasOutsideAccess,
  notTakenReasons,
  notTakenValues,
  recentUploadsChanged,
  valuesNextEnabled,
  valuesProgress,
  verdictMakesDraft,
  parseVerdictRequestKey,
  verdictRequestKey,
} from './bulk-eligibility-view';

/**
 * The values step's verdict (phase3-round2 PR2, tasks 5.1/5.2): unresolved is
 * shown apart from a final zero, a final zero names the reasons and the
 * values not taken, and Next opens the preview only on a fresh, final,
 * positive count.
 */

const value = (over: Partial<BulkEligibilityValueDTO>): BulkEligibilityValueDTO => ({
  key: 'k',
  name: 'Name',
  rows: 1,
  mark: 'recognised',
  target: null,
  label: null,
  ...over,
});

const unresolved: BulkEligibilityDTO = { state: 'unresolved', sourceRows: 1871, pendingValues: 3, values: [] };
const zero: BulkEligibilityDTO = {
  state: 'eligible',
  sourceRows: 1871,
  rows: 0,
  notTaken: [
    { reason: 'outside_access', rows: 1800 },
    { reason: 'total_row', rows: 71 },
    { reason: 'repeat', rows: 0 },
  ],
  values: [
    value({ key: 'acme', name: 'ACME LTD', rows: 1200, mark: 'outside_access', label: 'Acme Holding' }),
    value({ key: 'beta', name: 'beta depot', rows: 600, mark: 'outside_access', label: null }),
    value({ key: 'gamma', name: 'Gamma', rows: 5, mark: 'unknown' }),
    value({ key: 'own', name: 'Own Co', rows: 0, mark: 'recognised', target: { subsidiaryId: 'S', locationId: null }, label: 'Own Co' }),
  ],
};
const positive: BulkEligibilityDTO = { state: 'eligible', sourceRows: 10, rows: 8, notTaken: [{ reason: 'total_row', rows: 2 }], values: [] };

describe('the verdict panel', () => {
  it('no verdict from an earlier API: the step behaves as before', () => {
    expect(eligibilityPanel(undefined, true, EMPTY_ANSWERS)).toEqual({ kind: 'none' });
  });

  it('answers changed since the verdict: it is being checked, never shown stale', () => {
    expect(eligibilityPanel(positive, false, EMPTY_ANSWERS)).toEqual({ kind: 'checking' });
  });

  it('unresolved says how many values are still to answer, apart from a final zero', () => {
    expect(eligibilityPanel(unresolved, true, EMPTY_ANSWERS)).toEqual({ kind: 'unresolved', pendingValues: 3, sourceRows: 1871 });
  });

  it('a final zero: reasons with counts (none of zero rows) and the values not taken', () => {
    const panel = eligibilityPanel(zero, true, EMPTY_ANSWERS);
    expect(panel.kind).toBe('zero');
    if (panel.kind !== 'zero') return;
    expect(panel.sourceRows).toBe(1871);
    expect(panel.reasons).toEqual([
      { reason: 'outside_access', rows: 1800 },
      { reason: 'total_row', rows: 71 },
    ]);
    expect(panel.values.map((v) => [v.shown, v.fileSpelling, v.rows, v.mark])).toEqual([
      ['Acme Holding', 'ACME LTD', 1200, 'outside_access'],
      ['beta depot', null, 600, 'outside_access'],
      ['Gamma', null, 5, 'unknown'],
    ]);
  });

  it('a positive count', () => {
    expect(eligibilityPanel(positive, true, EMPTY_ANSWERS)).toMatchObject({ kind: 'positive', rows: 8, sourceRows: 10, outsideAccess: false });
  });

  it('a final zero always carries the masterkey guidance when a value is outside access', () => {
    expect(eligibilityPanel(zero, true, EMPTY_ANSWERS)).toMatchObject({ kind: 'zero', outsideAccess: true });
  });

  it('a positive count explains the rows outside access too: reasons, label and file spelling, rows, guidance (item 29)', () => {
    const mixed: BulkEligibilityDTO = {
      state: 'eligible',
      sourceRows: 1871,
      rows: 71,
      notTaken: [{ reason: 'outside_access', rows: 1800 }],
      values: [
        value({ key: 'acme', name: 'ACME LTD', rows: 1200, mark: 'outside_access', label: 'Acme Holding' }),
        value({ key: 'beta', name: 'beta depot', rows: 600, mark: 'outside_access', label: null }),
        value({ key: 'own', name: 'Own Co', rows: 71, mark: 'recognised', target: { subsidiaryId: 'S', locationId: null }, label: 'Own Co' }),
      ],
    };
    const panel = eligibilityPanel(mixed, true, EMPTY_ANSWERS);
    expect(panel.kind).toBe('positive');
    if (panel.kind !== 'positive') return;
    expect(panel.reasons).toEqual([{ reason: 'outside_access', rows: 1800 }]);
    expect(panel.values.map((v) => [v.shown, v.fileSpelling, v.rows, v.mark])).toEqual([
      ['Acme Holding', 'ACME LTD', 1200, 'outside_access'],
      ['beta depot', null, 600, 'outside_access'],
    ]);
    expect(panel.outsideAccess).toBe(true);
  });

  it('a positive count whose only rows not taken were answered out of scope needs no masterkey', () => {
    const skipped: BulkEligibilityDTO = {
      state: 'eligible',
      sourceRows: 10,
      rows: 5,
      notTaken: [{ reason: 'out_of_scope', rows: 5 }],
      values: [value({ key: 'gamma', name: 'Gamma', rows: 5, mark: 'unknown' })],
    };
    const panel = eligibilityPanel(skipped, true, { entities: { gamma: { answer: 'out_of_scope' } } });
    expect(panel).toMatchObject({ kind: 'positive', outsideAccess: false });
    if (panel.kind !== 'positive') return;
    expect(panel.values.map((v) => [v.shown, v.mark])).toEqual([['Gamma', 'unknown']]);
  });

  it('nothing is called outside access before the verdict is final', () => {
    const pending: BulkEligibilityDTO = {
      state: 'unresolved',
      sourceRows: 10,
      pendingValues: 1,
      values: [value({ key: 'acme', name: 'ACME LTD', rows: 4, mark: 'outside_access' })],
    };
    expect(eligibilityPanel(pending, true, EMPTY_ANSWERS)).toEqual({ kind: 'unresolved', pendingValues: 1, sourceRows: 10 });
    expect(eligibilityPanel(zero, false, EMPTY_ANSWERS)).toEqual({ kind: 'checking' });
  });
});

describe('the masterkey guidance', () => {
  it('follows a value outside access or rows counted under that reason', () => {
    expect(hasOutsideAccess([], [])).toBe(false);
    expect(hasOutsideAccess([{ reason: 'outside_access', rows: 3 }], [])).toBe(true);
    expect(hasOutsideAccess([{ reason: 'outside_access', rows: 0 }], [])).toBe(false);
    expect(hasOutsideAccess([], [{ key: 'a', shown: 'A', fileSpelling: null, rows: 1, mark: 'outside_access' }])).toBe(true);
    expect(hasOutsideAccess([], [{ key: 'a', shown: 'A', fileSpelling: null, rows: 1, mark: 'unknown' }])).toBe(false);
  });
});

describe('the recent uploads after a verdict', () => {
  it('only a final, positive count leaves a draft', () => {
    expect(verdictMakesDraft(positive)).toBe(true);
    expect(verdictMakesDraft(zero)).toBe(false);
    expect(verdictMakesDraft(unresolved)).toBe(false);
    expect(verdictMakesDraft(undefined)).toBe(false);
  });

  it('are read again when a draft is made or kept, and when a zero or unresolved verdict retires or demotes one', () => {
    expect(recentUploadsChanged(false, positive)).toBe(true);
    expect(recentUploadsChanged(true, zero)).toBe(true);
    expect(recentUploadsChanged(true, unresolved)).toBe(true);
    expect(recentUploadsChanged(false, zero)).toBe(false);
    expect(recentUploadsChanged(false, unresolved)).toBe(false);
  });

  it('the first verdict of an upload, read on entering the values step, reads them again too (review N5)', () => {
    // A first check that already makes the intake a draft.
    expect(afterVerdict(null, 'u1', positive)).toEqual({ last: { uploadId: 'u1', draft: true }, refreshRecent: true });
    // Not yet checked here: it may be a resumed draft that a zero retires.
    expect(afterVerdict(null, 'u1', zero)).toEqual({ last: { uploadId: 'u1', draft: false }, refreshRecent: true });
    // Another upload's memory does not count for this one.
    expect(afterVerdict({ uploadId: 'u0', draft: false }, 'u1', zero).refreshRecent).toBe(true);
  });

  it('a later verdict of the same upload follows what the last one left', () => {
    expect(afterVerdict({ uploadId: 'u1', draft: false }, 'u1', zero)).toEqual({ last: { uploadId: 'u1', draft: false }, refreshRecent: false });
    expect(afterVerdict({ uploadId: 'u1', draft: false }, 'u1', positive)).toEqual({ last: { uploadId: 'u1', draft: true }, refreshRecent: true });
    expect(afterVerdict({ uploadId: 'u1', draft: true }, 'u1', unresolved)).toEqual({ last: { uploadId: 'u1', draft: true }, refreshRecent: true });
  });

  it('an unresolved verdict keeps what may be a draft, so a later zero still reads them again (review fix 4)', () => {
    let last = afterVerdict(null, 'u1', positive).last;
    const pending = afterVerdict(last, 'u1', unresolved);
    expect(pending.refreshRecent).toBe(true);
    expect(pending.last).toEqual({ uploadId: 'u1', draft: true });
    last = afterVerdict(pending.last, 'u1', unresolved).last;
    expect(last).toEqual({ uploadId: 'u1', draft: true });
    const retired = afterVerdict(last, 'u1', zero);
    expect(retired).toEqual({ last: { uploadId: 'u1', draft: false }, refreshRecent: true });
    // Once retired, a further zero or unresolved verdict changes nothing there.
    expect(afterVerdict(retired.last, 'u1', zero).refreshRecent).toBe(false);
    expect(afterVerdict(retired.last, 'u1', unresolved)).toEqual({ last: { uploadId: 'u1', draft: false }, refreshRecent: false });
  });

  it('a resumed upload first read as unresolved may still be a draft', () => {
    const first = afterVerdict(null, 'u1', unresolved);
    expect(first).toEqual({ last: { uploadId: 'u1', draft: true }, refreshRecent: true });
    expect(afterVerdict(first.last, 'u1', zero).refreshRecent).toBe(true);
  });
});

describe('the values not taken', () => {
  it('an unknown name answered with an entity is taken; one answered out of scope or skipped is not', () => {
    const answers = { entities: { gamma: { answer: 'entity' as const, entityKey: 'S' } } };
    expect(notTakenValues(zero, answers).map((v) => v.key)).toEqual(['acme', 'beta']);
    const skipped = { entities: { gamma: { answer: 'skip' as const } } };
    expect(notTakenValues(zero, skipped).map((v) => v.key)).toEqual(['acme', 'beta', 'gamma']);
  });

  it('a label is shown only where the API gives one; an outside value never shows a target', () => {
    const values = notTakenValues(zero, EMPTY_ANSWERS);
    expect(values.find((v) => v.key === 'beta')?.shown).toBe('beta depot');
    expect(values.some((v) => v.key === 'own')).toBe(false);
  });

  it('reasons: most rows first, zero-row reasons dropped', () => {
    expect(notTakenReasons([{ reason: 'repeat', rows: 2 }, { reason: 'no_date', rows: 9 }, { reason: 'not_fuel', rows: 0 }])).toEqual([
      { reason: 'no_date', rows: 9 },
      { reason: 'repeat', rows: 2 },
    ]);
  });
});

describe('Next', () => {
  const base = { fresh: true, answered: 2, total: 2, busy: false };

  it('opens the preview only on a fresh, final, positive count', () => {
    expect(valuesNextEnabled({ ...base, eligibility: positive })).toBe(true);
    expect(valuesNextEnabled({ ...base, eligibility: zero })).toBe(false);
    expect(valuesNextEnabled({ ...base, eligibility: unresolved })).toBe(false);
    expect(valuesNextEnabled({ ...base, eligibility: positive, fresh: false })).toBe(false);
    expect(valuesNextEnabled({ ...base, eligibility: positive, busy: true })).toBe(false);
    expect(valuesNextEnabled({ ...base, eligibility: positive, answered: 1 })).toBe(false);
  });

  it('with no verdict (an earlier API), every question answered is enough', () => {
    expect(valuesNextEnabled({ ...base, eligibility: undefined })).toBe(true);
    expect(valuesNextEnabled({ ...base, eligibility: undefined, answered: 1 })).toBe(false);
  });
});

describe('the progress Next waits for', () => {
  const values = {
    uploadId: 'u',
    entities: [],
    entityValues: [{ key: 'gamma', name: 'Gamma', rows: 5, mark: 'unknown' as const, reason: 'no_match' as const, target: null, suggestions: [] }],
    fuelValues: [],
    usageValues: [],
    allowed: { fuels: [], usages: [] },
  };

  it('counts each value to answer, and the file entity when the file has no company column', () => {
    expect(valuesProgress({ ...INITIAL_BULK_FLOW, columns: { entity: 1 }, values })).toEqual({ answered: 0, total: 1 });
    const answered = { ...EMPTY_ANSWERS, entities: { gamma: { answer: 'skip' as const } } };
    expect(valuesProgress({ ...INITIAL_BULK_FLOW, columns: { entity: 1 }, values, answers: answered })).toEqual({ answered: 1, total: 1 });
    const noColumn = { ...INITIAL_BULK_FLOW, columns: {}, values: { ...values, entityValues: [] } };
    expect(valuesProgress(noColumn)).toEqual({ answered: 0, total: 1 });
    expect(valuesProgress({ ...noColumn, fileValues: { entity: { entityKey: 'S' } } })).toEqual({ answered: 1, total: 1 });
  });
});

describe('the verdict request', () => {
  it('the answers are part of the request, so a changed answer asks for the verdict again', () => {
    const values = {
      uploadId: 'u',
      entities: [],
      entityValues: [{ key: 'gamma', name: 'Gamma', rows: 5, mark: 'unknown' as const, reason: 'no_match' as const, target: null, suggestions: [] }],
      fuelValues: [],
      usageValues: [],
      allowed: { fuels: [], usages: [] },
    };
    const state = { ...INITIAL_BULK_FLOW, columns: { entity: 1 }, values };
    const before = verdictRequestKey('u', choicesRequest(state));
    const after = verdictRequestKey('u', choicesRequest({ ...state, answers: { ...EMPTY_ANSWERS, entities: { gamma: { answer: 'skip' } } } }));
    expect(after).not.toBe(before);
    expect(parseVerdictRequestKey(after)).toMatchObject({ selection: 'u', request: { answers: { entities: [{ key: 'gamma', answer: 'skip' }] } } });
  });

  it('the selection is part of the key: another draft with the same choices is asked for its own verdict', () => {
    const request = choicesRequest({ ...INITIAL_BULK_FLOW, columns: { entity: 1 } });
    const a = verdictRequestKey('A', request);
    const b = verdictRequestKey('B', request);
    expect(b).not.toBe(a);
    expect(parseVerdictRequestKey(b)).toEqual({ selection: 'B', request });
  });

  it('review of PR #412: the same draft’s other sheet, with identical column positions and answers, is asked for its own verdict', () => {
    const u = { id: 'u', file: { sheet: { name: 'S1', index: 0, worksheet: true }, headerRow: 1 } } as unknown as BulkUploadDTO;
    const onSheet1 = { ...INITIAL_BULK_FLOW, uploadId: 'u', upload: u, columns: { entity: 1 }, selections: 1 };
    const onSheet2 = bulkFlowReducer(onSheet1, { type: 'fileChanged', upload: { ...u, file: { ...u.file!, sheet: { name: 'S2', index: 1, worksheet: true } } } });
    const request = choicesRequest(onSheet1);
    expect(choicesRequest({ ...onSheet2, columns: onSheet1.columns })).toEqual(request);
    const sheet1Key = verdictRequestKey(bulkSelection(onSheet1)!, request);
    const sheet2Key = verdictRequestKey(bulkSelection(onSheet2)!, request);
    expect(sheet2Key).not.toBe(sheet1Key);
    expect(parseVerdictRequestKey(sheet2Key).selection).toBe(bulkSelection(onSheet2));
  });
});
