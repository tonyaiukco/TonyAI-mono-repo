import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachableRecords as attachableRecordsIn,
  attachBlockReason as attachBlockReasonIn,
  attachButtonLabel as attachButtonLabelIn,
  attachConfirmation as attachConfirmationIn,
  attachErrorMessage as attachErrorMessageIn,
  attachSuccessMessage as attachSuccessMessageIn,
  detachSuccessMessage as detachSuccessMessageIn,
  EVIDENCE_FALLBACK_PAGE,
  readEvidencePage,
  recordLabel as recordLabelIn,
  removeFileLabel as removeFileLabelIn,
  sharedWithNote as sharedWithNoteIn,
  toggleAttach,
  refrigerantShortcut,
  applyAttachPreselect,
  mergeArrivedPreselect,
} from './evidence-view';
import { selectableDrafts as selectableDraftsIn, type SubmittableRow, type SubmittingUser } from './bulk-submit-view';
import { api, ApiError, SESSION_EXPIRED_MESSAGE } from './api';
import { EVIDENCE_MAX_LINKED_RECORDS, type EvidenceLinkedRecordDTO } from './types';
import { copyFor, describeFor, recordWordsFor } from '@/lib/i18n/testing';
import type { Locale } from '@/lib/types';

const selectableDrafts = (rows: SubmittableRow[], user: SubmittingUser | null) =>
  selectableDraftsIn(rows, user, copyFor('bulkSubmit'), recordWordsFor());

// English unless a test says otherwise: the text the screens showed before LP4-04.
const ev = (locale: Locale = 'en') => ({ ...copyFor('evidence', locale), words: recordWordsFor(locale) });
const attachableRecords = (rows: SubmittableRow[], user: SubmittingUser | null) => attachableRecordsIn(rows, user, ev());
const attachBlockReason = (row: SubmittableRow, user: SubmittingUser) => attachBlockReasonIn(row, user, ev());
const attachButtonLabel = (n: number) => attachButtonLabelIn(n, ev());
const attachConfirmation = (name: string, rows: Parameters<typeof attachConfirmationIn>[1]) => attachConfirmationIn(name, rows, ev());
const attachErrorMessage = (e: unknown) => attachErrorMessageIn(e, ev(), describeFor()).title;
const attachSuccessMessage = (f: Parameters<typeof attachSuccessMessageIn>[0]) => attachSuccessMessageIn(f, ev());
const detachSuccessMessage = (r: Parameters<typeof detachSuccessMessageIn>[0], f: Parameters<typeof detachSuccessMessageIn>[1]) =>
  detachSuccessMessageIn(r, f, ev());
const recordLabel = (r: Parameters<typeof recordLabelIn>[0]) => recordLabelIn(r, recordWordsFor());
const removeFileLabel = (f: Parameters<typeof removeFileLabelIn>[0]) => removeFileLabelIn(f, ev());
const sharedWithNote = (f: Parameters<typeof sharedWithNoteIn>[0], id: string) => sharedWithNoteIn(f, id, ev());

const ME: SubmittingUser = { id: 'user-me', role: 'standard_user' };
const ADMIN: SubmittingUser = { id: 'user-admin', role: 'masterkey' };

function draft(over: Partial<SubmittableRow> = {}): SubmittableRow {
  return {
    id: 'rec-1',
    subsidiaryId: 'sub-1',
    status: 'draft',
    category: 'Electricity',
    evidenceCount: 0,
    createdBy: ME.id,
    reportingYear: 2026,
    reportingPeriod: 'quarterly',
    periodValue: 'Q1',
    periodLocked: false,
    ...over,
  };
}

function linked(over: Partial<EvidenceLinkedRecordDTO> = {}): EvidenceLinkedRecordDTO {
  return {
    id: 'rec-1',
    category: 'Electricity',
    reportingYear: 2026,
    periodValue: 'January',
    locationName: null,
    status: 'draft',
    ...over,
  };
}

describe('attachBlockReason — the upload’s refusals, in the evidence API’s order', () => {
  it('refuses a fuel batch\'s record: its files go on the batch (inc28-fuel-bulk)', () => {
    expect(attachBlockReason({ ...draft(), fuelBatchId: 'b-1' }, ME)).toMatch(/fuel package/i);
  });

  it('lets an own draft or rejected record in an open period take a file', () => {
    expect(attachBlockReason(draft(), ME)).toBeNull();
    expect(attachBlockReason(draft({ status: 'rejected' }), ME)).toBeNull();
  });

  it('refuses a non-authoring role (the auditor) before anything else', () => {
    expect(attachBlockReason(draft(), { id: ME.id, role: 'auditor' })).toBe(
      'Your role cannot attach evidence.',
    );
  });

  it('refuses a record that can no longer change', () => {
    expect(attachBlockReason(draft({ status: 'submitted' }), ME)).toBe('Already submitted.');
    expect(attachBlockReason(draft({ status: 'under_review' }), ME)).toBe('Already under review.');
  });

  it('refuses a colleague’s record, a masterkey included (Decisions 2026-11-12)', () => {
    const theirs = draft({ createdBy: 'user-them' });
    expect(attachBlockReason(theirs, ME)).toBe('Entered by someone else.');
    expect(attachBlockReason(theirs, ADMIN)).toBe('Entered by someone else.');
    expect(attachBlockReason(draft({ createdBy: ADMIN.id }), ADMIN)).toBeNull();
    // Authorship before status, as the API checks it.
    expect(attachBlockReason({ ...theirs, status: 'submitted' }, ME)).toBe('Entered by someone else.');
  });

  it('offers a masterkey only their own records in the attach step (Decisions 2026-11-12)', () => {
    const own = draft({ id: 'own', createdBy: ADMIN.id });
    const theirs = draft({ id: 'theirs', createdBy: 'user-them' });
    expect(attachableRecords([own, theirs], ADMIN)).toEqual({
      attachableIds: ['own'],
      reasonById: { theirs: 'Entered by someone else.' },
    });
  });

  it('refuses a record whose own period the server reports locked', () => {
    expect(attachBlockReason(draft({ periodLocked: true }), ME)).toBe('Q1 2026 is locked.');
    expect(attachBlockReason(draft({ periodLocked: false }), ME)).toBeNull();
  });
});

describe('attachableRecords', () => {
  it('offers exactly the drafts the submit selection leaves out for want of a file', () => {
    // The reason this selection exists at all: an evidence-required draft
    // with no file has no submit checkbox, and it is the one that needs this.
    const waiting = draft({ id: 'rec-waiting', category: 'Electricity', evidenceCount: 0 });
    expect(selectableDrafts([waiting], ME).selectableIds).toEqual([]);
    expect(attachableRecords([waiting], ME).attachableIds).toEqual(['rec-waiting']);
  });

  it('explains only rows that look editable, and offers nothing without a user', () => {
    const rows = [
      draft({ id: 'a' }),
      draft({ id: 'b', createdBy: 'user-them' }),
      draft({ id: 'c', status: 'approved' }),
    ];
    expect(attachableRecords(rows, ME)).toEqual({
      attachableIds: ['a'],
      reasonById: { b: 'Entered by someone else.' },
    });
    expect(attachableRecords(rows, null)).toEqual({ attachableIds: [], reasonById: {} });
  });
});

describe('toggleAttach', () => {
  it('ticks and unticks', () => {
    expect(toggleAttach([], 'a')).toEqual({ selected: ['a'], refusedByCap: false });
    expect(toggleAttach(['a', 'b'], 'a')).toEqual({ selected: ['b'], refusedByCap: false });
  });

  it('refuses to grow past what one upload may carry, but still unticks at the cap', () => {
    const full = Array.from({ length: EVIDENCE_MAX_LINKED_RECORDS }, (_, i) => `r${i}`);
    expect(toggleAttach(full, 'one-more')).toEqual({ selected: full, refusedByCap: true });
    expect(toggleAttach(full, 'r0').selected).toHaveLength(EVIDENCE_MAX_LINKED_RECORDS - 1);
  });
});

describe('the words around one file for several records', () => {
  it('names a record the way the list does, with its site when it has one', () => {
    expect(recordLabel(linked())).toBe('Electricity · January 2026');
    expect(recordLabel(linked({ locationName: 'Izmir Plant' }))).toBe(
      'Electricity · January 2026 · Izmir Plant',
    );
  });

  it('labels the button by count', () => {
    expect(attachButtonLabel(0)).toBe('Attach one file');
    expect(attachButtonLabel(1)).toBe('Attach one file to 1 record');
    expect(attachButtonLabel(1200)).toBe('Attach one file to 1,200 records');
  });

  it('confirms by naming every record, and says the reviewer will see them', () => {
    const rows = [
      { category: 'Electricity' as const, periodValue: 'January', reportingYear: 2026, locationName: null },
      { category: 'Electricity' as const, periodValue: 'February', reportingYear: 2026, locationName: 'Izmir Plant' },
    ];
    expect(attachConfirmation('q1.pdf', rows)).toEqual({
      lead: '“q1.pdf” will be attached, as one file, to these 2 records. Reviewers see every record it backs.',
      records: ['Electricity · January 2026', 'Electricity · February 2026 · Izmir Plant'],
    });
    expect(attachConfirmation('jan.pdf', rows.slice(0, 1)).lead).toBe(
      '“jan.pdf” will be attached to this record:',
    );
  });

  it('names EVERY record in the confirmation, however many', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      category: 'Electricity' as const,
      periodValue: `M${i + 1}`,
      reportingYear: 2026,
      locationName: null,
    }));
    expect(attachConfirmation('year.pdf', many).records).toHaveLength(7);
  });

  it('reports the outcome by how many records the file now backs', () => {
    expect(attachSuccessMessage({ fileName: 'q1.pdf', linkedRecords: [linked(), linked({ id: 'r2' })] })).toBe(
      'q1.pdf now backs 2 records.',
    );
  });

  it('passes the server’s refusal through, and names an expired session', () => {
    expect(attachErrorMessage(new ApiError('1 of the 2 records cannot take this file…', 400))).toBe(
      '1 of the 2 records cannot take this file…',
    );
    expect(attachErrorMessage(new ApiError('Unauthorized', 401))).toBe(SESSION_EXPIRED_MESSAGE);
    expect(attachErrorMessage('boom')).toBe('The file could not be attached.');
  });
});

describe('a file shared with other records, where it is shown', () => {
  it('says nothing for a file that backs this record alone', () => {
    expect(sharedWithNote({ linkedRecords: [linked()] }, 'rec-1')).toBeNull();
    expect(removeFileLabel({ linkedRecords: [linked()] })).toBe('Remove');
  });

  it('names the OTHER records, three at most, and counts the rest', () => {
    const file = {
      linkedRecords: [
        linked({ id: 'rec-1' }),
        linked({ id: 'rec-2', periodValue: 'February' }),
        linked({ id: 'rec-3', periodValue: 'March' }),
        linked({ id: 'rec-4', periodValue: 'April' }),
        linked({ id: 'rec-5', periodValue: 'May' }),
      ],
    };
    expect(sharedWithNote(file, 'rec-1')).toBe(
      'Also backs 4 other records: Electricity · February 2026; Electricity · March 2026; Electricity · April 2026; +1 more',
    );
    expect(sharedWithNote({ linkedRecords: file.linkedRecords.slice(0, 2) }, 'rec-2')).toBe(
      'Also backs 1 other record: Electricity · January 2026',
    );
    // Taking a shared file off one record is not deleting it.
    expect(removeFileLabel(file)).toBe('Remove from this record');
  });

  it('after a remove, says whether the file is gone or still backs others', () => {
    const file = { fileName: 'q1.pdf', linkedRecords: [linked(), linked({ id: 'r2' }), linked({ id: 'r3' })] };
    expect(detachSuccessMessage({ fileDeleted: false }, file)).toBe(
      'Removed from this record — q1.pdf still backs 2 other records.',
    );
    expect(detachSuccessMessage({ fileDeleted: true }, { ...file, linkedRecords: [linked()] })).toBe(
      'Evidence removed',
    );
  });
});

describe('readEvidencePage — a page past the link budget is read again at the size that fits', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks again at EVIDENCE_FALLBACK_PAGE files, keeping the cursor', async () => {
    const page = { items: [], limit: EVIDENCE_FALLBACK_PAGE, nextCursor: null };
    const list = vi
      .spyOn(api, 'listEvidencePage')
      .mockRejectedValueOnce(new ApiError('too broad', 422, 'query_too_broad'))
      .mockResolvedValueOnce(page);
    await expect(readEvidencePage('rec-1', 'cur')).resolves.toBe(page);
    expect(list.mock.calls).toEqual([['rec-1', { cursor: 'cur' }], ['rec-1', { cursor: 'cur', limit: 10 }]]);
  });

  it('passes every other refusal through', async () => {
    vi.spyOn(api, 'listEvidencePage').mockRejectedValueOnce(new ApiError('gone', 404, 'record_not_found'));
    await expect(readEvidencePage('rec-1')).rejects.toMatchObject({ status: 404 });
  });
});

describe('the refrigerant shortcut (UAT round 2, K5 option A)', () => {
  const gas = (id: string, over: Partial<SubmittableRow> = {}): SubmittableRow => ({
    id,
    status: 'draft',
    category: 'Refrigerants',
    evidenceCount: 0,
    createdBy: 'me',
    subsidiaryId: 'sub-1',
    reportingYear: 2025,
    reportingPeriod: 'annual',
    periodValue: 'FY',
    periodLocked: false,
    ...over,
  }) as SubmittableRow;

  it('is offered for two or more attachable gas records of the year, ticking those without a file', () => {
    const rows = [gas('r410a', { evidenceCount: 1 }), gas('r32'), gas('fm200')];
    expect(refrigerantShortcut(rows, ['r410a', 'r32', 'fm200'], 2025, 'Refrigerants')).toEqual({ offered: true, preselect: ['r32', 'fm200'] });
  });

  it('is not offered when the year holds only one attachable gas record', () => {
    const rows = [gas('r410a'), gas('r32', { reportingYear: 2024 }), gas('gas', { category: 'Natural Gas' })];
    expect(refrigerantShortcut(rows, ['r410a', 'r32', 'gas'], 2025, 'Refrigerants')).toEqual({ offered: false, preselect: [] });
  });

  // UAT round 4, BUG-12: the shortcut serves Fire Suppression, inside its category.
  const fire = (id: string, over: Partial<SubmittableRow> = {}) => gas(id, { category: 'Fire Suppression', ...over });

  it('ticks three fire suppression records of the year from a fire suppression record', () => {
    const rows = [fire('co2'), fire('fm200'), fire('dry')];
    expect(refrigerantShortcut(rows, ['co2', 'fm200', 'dry'], 2025, 'Fire Suppression'))
      .toEqual({ offered: true, preselect: ['co2', 'fm200', 'dry'] });
  });

  it('never crosses the two categories: a same-year refrigerant record is not listed, nor the reverse', () => {
    const rows = [fire('co2'), fire('fm200'), gas('r410a')];
    expect(refrigerantShortcut(rows, ['co2', 'fm200', 'r410a'], 2025, 'Fire Suppression').preselect).toEqual(['co2', 'fm200']);
    expect(refrigerantShortcut(rows, ['co2', 'fm200', 'r410a'], 2025, 'Refrigerants')).toEqual({ offered: false, preselect: [] });
  });

  it('is not offered for one fire suppression record, nor for a category with no gas records', () => {
    expect(refrigerantShortcut([fire('co2'), gas('r410a')], ['co2', 'r410a'], 2025, 'Fire Suppression').offered).toBe(false);
    const rows = [gas('a', { category: 'Natural Gas' }), gas('b', { category: 'Natural Gas' })];
    expect(refrigerantShortcut(rows, ['a', 'b'], 2025, 'Natural Gas').offered).toBe(false);
  });

  it('never counts or ticks a record the user may not attach to', () => {
    const rows = [gas('r410a'), gas('r32'), gas('locked')];
    const shortcut = refrigerantShortcut(rows, ['r410a', 'r32'], 2025, 'Refrigerants');
    expect(shortcut.preselect).not.toContain('locked');
    expect(applyAttachPreselect(['r410a', 'locked'], ['r410a', 'r32'])).toEqual(['r410a']);
  });
});

describe('mergeArrivedPreselect (a requested record on a later page)', () => {
  it('ticks requested ids once their page arrives, and keeps waiting for the rest', () => {
    expect(mergeArrivedPreselect(['a'], ['b', 'c'], ['a', 'b'])).toEqual({ selected: ['a', 'b'], pending: ['c'] });
  });

  it('never ticks an id the table may not tick, and changes nothing when none arrived', () => {
    expect(mergeArrivedPreselect(['a'], ['c'], ['a', 'b'])).toEqual({ selected: ['a'], pending: ['c'] });
  });

  it('does not tick an id twice', () => {
    expect(mergeArrivedPreselect(['a', 'b'], ['b'], ['a', 'b'])).toEqual({ selected: ['a', 'b'], pending: [] });
  });
});
