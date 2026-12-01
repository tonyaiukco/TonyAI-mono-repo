import type { BulkPeriodOverlapDTO, FuelUsage, ManualFuel } from '@tonyai/shared-types';
import type { PlannedRow } from './plan';

/** One (company, fuel, usage, year) the upload sends rows for, by period kind. */
export interface OverlapSlot {
  subsidiaryId: string;
  fuel: ManualFuel;
  usage: FuelUsage;
  year: number;
  kinds: Set<'monthly' | 'annual'>;
}

const slotKey = (s: { subsidiaryId: string; fuel: string; usage: string; year: number }) =>
  `${s.subsidiaryId}|${s.fuel}|${s.usage}|${s.year}`;

/** The slots of the rows to send, with the period kinds the file gives each. */
export function overlapSlots(rows: readonly PlannedRow[]): OverlapSlot[] {
  const slots = new Map<string, OverlapSlot>();
  for (const row of rows) {
    if (row.outcome !== 'send' || !row.subsidiaryId || !row.period || !row.fields.fuel || !row.fields.usage) continue;
    const entry = { subsidiaryId: row.subsidiaryId, fuel: row.fields.fuel, usage: row.fields.usage, year: row.period.year };
    const key = slotKey(entry);
    const slot = slots.get(key) ?? { ...entry, kinds: new Set<'monthly' | 'annual'>() };
    slot.kinds.add(row.period.kind);
    slots.set(key, slot);
  }
  return [...slots.values()];
}

/** A live record's slot: its company, the (fuel, usage) its activity type stands for, year and period kind. */
export interface ExistingSlot {
  subsidiaryId: string;
  fuel: ManualFuel;
  usage: FuelUsage;
  year: number;
  kind: 'monthly' | 'annual';
}

/**
 * The notes: a slot the file gives both kinds (`file`), or one kind the
 * records hold the other of (`records`). One note per slot and uploaded kind;
 * a slot found both ways is named once, by the records.
 */
export function periodOverlaps(slots: readonly OverlapSlot[], existing: readonly ExistingSlot[]): BulkPeriodOverlapDTO[] {
  const held = new Map<string, Set<'monthly' | 'annual'>>();
  for (const e of existing) {
    const key = slotKey(e);
    const kinds = held.get(key) ?? new Set();
    kinds.add(e.kind);
    held.set(key, kinds);
  }
  const notes: BulkPeriodOverlapDTO[] = [];
  for (const slot of slots) {
    const inRecords = held.get(slotKey(slot));
    for (const uploaded of [...slot.kinds].sort()) {
      const other = uploaded === 'annual' ? 'monthly' : 'annual';
      const foundIn = inRecords?.has(other) ? 'records' : slot.kinds.has(other) ? 'file' : null;
      if (foundIn) notes.push({ subsidiaryId: slot.subsidiaryId, fuel: slot.fuel, usage: slot.usage, year: slot.year, uploaded, foundIn });
    }
  }
  return notes.sort((a, b) => slotKey(a).localeCompare(slotKey(b)) || a.uploaded.localeCompare(b.uploaded));
}
