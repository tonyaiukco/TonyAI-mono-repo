import { describe, expect, it } from 'vitest';
import { buildFuelBatchTrail, type FuelBatchTrailLookups } from './fuel-batch-trail';
import type { TrailAuditRow } from '../activity-records/record-trail';

const EVIDENCE = '9b0f5a52-1d1e-4c39-9a51-2b7c3f0d8e11';

const lookups: FuelBatchTrailLookups = {
  names: new Map([
    ['u-entry', 'Entry User'],
    ['u-sa', 'Approver User'],
  ]),
  files: new Map([[EVIDENCE, 'opet-2026-03.pdf']]),
  cutOver: null,
};

let n = 0;
function row(action: string, diff: unknown, over: Partial<TrailAuditRow> = {}): TrailAuditRow {
  n += 1;
  return {
    id: `audit-${n}`,
    action,
    userId: 'u-entry',
    role: 'standard_user',
    diff,
    createdAt: new Date(Date.UTC(2026, 10, 28, 9, 0, n)),
    ...over,
  };
}

const transition = (from: string, to: string) => ({ transition: { from, to }, records: 3 });

describe('buildFuelBatchTrail — a fuel batch\'s audit rows as one history (INC-2.6 §1.2)', () => {
  it('names a bulk upload\'s package formation "created", with its rows and quantity and no plate (phase3 D9, D11)', () => {
    const events = buildFuelBatchTrail(
      [row('create', { fuelPackage: { importId: 'imp-1', subsidiaryId: 'sub-1', locationId: null, rows: 4, quantity: '180.50', records: 2 } })],
      lookups,
    );
    expect(events.map((e) => e.kind)).toEqual(['created']);
    expect(events[0].changes).toEqual([
      { field: 'rows', before: null, after: 4 },
      { field: 'litres', before: null, after: '180.50' },
    ]);
  });

  it('tells a batch\'s whole story in order: formed, rows joined, declarations, files, submits, review, return, approval', () => {
    const decider = { userId: 'u-sa', role: 'super_admin' };
    const events = buildFuelBatchTrail(
      [
        row('create', { fuelBatch: { importId: 'imp-1', accountId: 'acc-1', invoiceRef: 'F-1', usage: 'on_road', rowsAdded: 2, litresAdded: '120.50' } }),
        row('update', { fuelBatch: { importId: 'imp-2', accountId: 'acc-1', invoiceRef: 'F-1', usage: 'on_road', rowsAdded: 1, litresAdded: '30' } }),
        row('update', { declarations: { before: { usage: 'on_road' }, after: { usage: 'off_road' } } }),
        row('attach', { evidenceId: EVIDENCE, records: 3 }),
        row('submit', { ...transition('draft', 'submitted'), varianceReason: 'New generator' }),
        row('recall', transition('submitted', 'draft')),
        row('submit', transition('draft', 'submitted')),
        row('review', transition('submitted', 'under_review'), decider),
        row('reject', { ...transition('under_review', 'rejected'), reviewNote: 'Invoice is for another month' }, decider),
        row('detach', { evidenceId: EVIDENCE.toUpperCase(), records: 3 }),
        row('submit', transition('rejected', 'submitted')),
        row('approve', transition('under_review', 'approved'), decider),
      ],
      lookups,
    );

    expect(events.map((e) => e.kind)).toEqual([
      'created',
      'rows_added',
      'edited',
      'evidence_attached',
      'submitted',
      'recalled',
      'resubmitted',
      'review_started',
      'returned',
      'evidence_detached',
      'resubmitted',
      'approved',
    ]);
    expect(events[0].changes).toEqual([
      { field: 'rows', before: null, after: 2 },
      { field: 'litres', before: null, after: '120.50' },
    ]);
    expect(events[1].changes).toEqual([
      { field: 'rows', before: null, after: 1 },
      { field: 'litres', before: null, after: '30' },
    ]);
    expect(events[2].changes).toEqual([{ field: 'usage', before: 'on_road', after: 'off_road' }]);
    expect(events[3].changes).toEqual([{ field: 'file', before: null, after: 'opet-2026-03.pdf' }]);
    // The id's spelling does not matter; the file is named, never shown by id.
    expect(events[9].changes).toEqual([{ field: 'file', before: 'opet-2026-03.pdf', after: null }]);
    expect(events[4]).toMatchObject({ submission: 1, reason: 'New generator' });
    expect(events[5]).toMatchObject({ submission: null, reason: null, changes: [] });
    expect(events[6]).toMatchObject({ submission: 2, reason: null });
    expect(events[8]).toMatchObject({ reason: 'Invoice is for another month', actor: { name: 'Approver User', role: 'super_admin' } });
    // A submit row written before the reason was recorded names none.
    expect(events[10]).toMatchObject({ submission: 3, reason: null });
    expect(events[11]).toMatchObject({ submission: null, reason: null, changes: [] });
  });

  it('numbers a submit by its stored number, never lower than its order: a trail cut at the cap stays right', () => {
    const events = buildFuelBatchTrail(
      [
        row('submit', { ...transition('rejected', 'submitted'), submission: 3 }),
        row('submit', { ...transition('rejected', 'submitted'), submission: 2 }),
        row('submit', { ...transition('rejected', 'submitted'), submission: 'x' }),
      ],
      lookups,
    );
    expect(events.map((e) => [e.kind, e.submission])).toEqual([
      ['resubmitted', 3],
      ['resubmitted', 4],
      ['resubmitted', 5],
    ]);
  });

  it('numbers unnumbered submits after the ones counted before a cut trail\'s window', () => {
    // Two submit rows written before the number was stored; one submit lies outside the window.
    const events = buildFuelBatchTrail(
      [row('submit', transition('rejected', 'submitted')), row('submit', transition('rejected', 'submitted'))],
      { ...lookups, priorSubmissions: 1 },
    );
    expect(events.map((e) => [e.kind, e.submission])).toEqual([
      ['resubmitted', 2],
      ['resubmitted', 3],
    ]);
  });

  it('litres stay the stored decimal\'s text: no digit lost to a float', () => {
    const [created, joined] = buildFuelBatchTrail(
      [
        row('create', { fuelBatch: { rowsAdded: 2, litresAdded: '50.0000001' } }),
        row('update', { fuelBatch: { rowsAdded: 1, litresAdded: '9007199254740993.123456789012345678' } }),
      ],
      lookups,
    );
    expect(created.changes).toEqual([
      { field: 'rows', before: null, after: 2 },
      { field: 'litres', before: null, after: '50.0000001' },
    ]);
    expect(joined.changes[1]).toEqual({ field: 'litres', before: null, after: '9007199254740993.123456789012345678' });
  });

  it('a tanker batch\'s declarations: every one that changed, none that did not', () => {
    const [event] = buildFuelBatchTrail(
      [
        row('update', {
          declarations: {
            before: { usage: 'stationary', fuel: 'diesel', year: 2026, month: 3 },
            after: { usage: 'stationary', fuel: 'petrol', year: 2025, month: 4 },
          },
        }),
      ],
      lookups,
    );
    expect(event).toMatchObject({
      kind: 'edited',
      changes: [
        { field: 'fuel', before: 'diesel', after: 'petrol' },
        { field: 'year', before: 2026, after: 2025 },
        { field: 'month', before: 3, after: 4 },
      ],
    });
  });

  it('a self-approval and a withdrawal are told apart, the withdrawal with its reason', () => {
    const events = buildFuelBatchTrail(
      [
        row('self_approve', transition('under_review', 'approved'), { role: 'masterkey' }),
        row('retract', { reason: 'Uploaded twice', rows: 4, litres: '200', records: 2 }),
      ],
      lookups,
    );
    expect(events.map((e) => [e.kind, e.reason])).toEqual([
      ['self_approved', null],
      ['withdrawn', 'Uploaded twice'],
    ]);
  });

  it('returns only the allow-list: no import, account or evidence id, no stored diff', () => {
    const [created, attached] = buildFuelBatchTrail(
      [
        row('create', { fuelBatch: { importId: 'imp-secret', accountId: 'acc-secret', invoiceRef: 'F-1', usage: 'on_road', rowsAdded: 1, litresAdded: '1' } }),
        row('attach', { evidenceId: '00000000-0000-0000-0000-00000000dead', records: 1 }),
      ],
      lookups,
    );
    const text = JSON.stringify([created, attached]);
    for (const leaked of ['imp-secret', 'acc-secret', '0000dead', 'u-entry']) expect(text).not.toContain(leaked);
    // A file the lookup cannot name is left out rather than shown by its id.
    expect(attached.changes).toEqual([]);
  });

  it('an unknown action, a prototype name and a malformed diff fall to `other` without throwing', () => {
    const events = buildFuelBatchTrail(
      [
        row('constructor', null),
        row('update', { declarations: 'not an object' }),
        row('create', null),
        row('update', { fuelBatch: { rowsAdded: '1e3', litresAdded: 'many' } }),
      ],
      lookups,
    );
    expect(events.map((e) => e.kind)).toEqual(['other', 'other', 'other', 'rows_added']);
    expect(events[3].changes).toEqual([]);
  });

  it('a row with no actor is the system\'s; a removed profile has no name', () => {
    const events = buildFuelBatchTrail(
      [row('review', transition('submitted', 'under_review'), { userId: null }), row('approve', {}, { userId: 'u-gone', role: 'super_admin' })],
      lookups,
    );
    expect(events[0].actor).toBeNull();
    expect(events[1].actor).toEqual({ name: null, role: 'super_admin' });
  });

  it('shows a super_admin stored before the role-model cut-over as the earlier role', () => {
    const [event] = buildFuelBatchTrail([row('approve', {}, { userId: 'u-sa', role: 'super_admin', createdAt: new Date('2026-01-01T00:00:00Z') })], {
      ...lookups,
      cutOver: new Date('2026-06-01T00:00:00Z'),
    });
    expect(event.actor).toEqual({ name: 'Approver User', role: 'legacy_super_admin' });
  });
});
