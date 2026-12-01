import { describe, expect, it } from 'vitest';
import type { PlannedRow } from './plan';
import { overlapSlots, periodOverlaps } from './period-overlaps';

const row = (over: Partial<PlannedRow> & { kind: 'monthly' | 'annual'; sub?: string }): PlannedRow => ({
  row: 2,
  outcome: 'send',
  reason: null,
  field: null,
  subsidiaryId: over.sub ?? 'A',
  locationId: null,
  period: over.kind === 'annual' ? { kind: 'annual', year: 2025 } : { kind: 'monthly', year: 2025, month: 1 },
  quantity: '10',
  fields: { fuel: 'diesel', usage: 'on_road' },
  repeatKey: null,
  valueKeys: { entity: null, fuel: null, usage: null },
  ...over,
});

describe('period overlaps (owner decision 2026-12-01: a note, never a refusal)', () => {
  it('notes a file holding both kinds for one company, fuel, usage and year', () => {
    const notes = periodOverlaps(overlapSlots([row({ kind: 'annual' }), row({ kind: 'monthly' })]), []);
    expect(notes).toEqual([
      { subsidiaryId: 'A', fuel: 'diesel', usage: 'on_road', year: 2025, uploaded: 'annual', foundIn: 'file' },
      { subsidiaryId: 'A', fuel: 'diesel', usage: 'on_road', year: 2025, uploaded: 'monthly', foundIn: 'file' },
    ]);
  });

  it('names records over the file when both hold the other kind', () => {
    const slots = overlapSlots([row({ kind: 'annual' }), row({ kind: 'monthly' })]);
    const notes = periodOverlaps(slots, [{ subsidiaryId: 'A', fuel: 'diesel', usage: 'on_road', year: 2025, kind: 'monthly' }]);
    expect(notes.map((n) => [n.uploaded, n.foundIn])).toEqual([
      ['annual', 'records'],
      ['monthly', 'file'],
    ]);
  });

  it('notes nothing for another company, usage or year, or the same kind', () => {
    const slots = overlapSlots([row({ kind: 'annual' })]);
    expect(
      periodOverlaps(slots, [
        { subsidiaryId: 'B', fuel: 'diesel', usage: 'on_road', year: 2025, kind: 'monthly' },
        { subsidiaryId: 'A', fuel: 'diesel', usage: 'off_road', year: 2025, kind: 'monthly' },
        { subsidiaryId: 'A', fuel: 'diesel', usage: 'on_road', year: 2024, kind: 'monthly' },
        { subsidiaryId: 'A', fuel: 'diesel', usage: 'on_road', year: 2025, kind: 'annual' },
      ]),
    ).toEqual([]);
  });

  it('ignores rows not sent', () => {
    expect(overlapSlots([row({ kind: 'annual', outcome: 'skipped' }), row({ kind: 'monthly', outcome: 'unanswered' })])).toEqual([]);
  });
});
