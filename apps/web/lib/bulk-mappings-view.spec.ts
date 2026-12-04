import { describe, expect, it } from 'vitest';
import type { BulkMappingDTO } from '@/lib/types';
import {
  columnSetOf,
  columnSetUpdate,
  groupMappings,
  mappingAnswerValue,
  mappingAnswers,
  mappingEntityOptions,
  mappingUpdateFor,
} from './bulk-mappings-view';

/**
 * "Kayıtlı eşleştirmeler" (spec `bulk-upload` "A masterkey and a central
 * reporter manage the saved choices"): the saved choices grouped, and the
 * correction each select turns into. Who is offered the screen is pinned in
 * `bulk-flow-view.spec.ts`.
 */

const A = 'c0000000-0000-4000-8000-00000000000a';
const B = 'c0000000-0000-4000-8000-00000000000b';
const LOC = 'c0000000-0000-4000-8000-0000000000l1';

const mapping = (over: Partial<BulkMappingDTO>): BulkMappingDTO => ({
  id: 'm1',
  category: 'Mobile Combustion',
  kind: 'entity',
  fieldKey: null,
  key: 'ENERYA',
  value: null,
  target: { subsidiaryId: A, locationId: null },
  targetName: 'Enerya Konya',
  savedBy: 'u1',
  savedAt: '2026-12-01T09:00:00.000Z',
  updatedBy: null,
  updatedAt: null,
  ...over,
});

describe('the saved choices, grouped', () => {
  it('names first, column sets last, each group by key', () => {
    const groups = groupMappings([
      mapping({ id: 'c', kind: 'column_set', key: 'ffff', value: { quantity: 3 }, target: null }),
      mapping({ id: 'u', kind: 'usage', key: '01006128', value: 'off_road', target: null }),
      mapping({ id: 'e2', key: 'ZETA' }),
      mapping({ id: 'e1', key: 'ALFA' }),
      mapping({ id: 'v', kind: 'value', fieldKey: 'fuel', key: 'V-POWER', value: 'diesel', target: null }),
    ]);
    expect(groups.map((g) => [g.kind, g.items.map((m) => m.id)])).toEqual([
      ['entity', ['e1', 'e2']],
      ['value', ['v']],
      ['usage', ['u']],
      ['column_set', ['c']],
    ]);
  });
});

describe('scenario "A wrong answer is corrected"', () => {
  it('a saved company name moved to another company, or a location, or out of scope', () => {
    const m = mapping({});
    expect(mappingAnswerValue(m)).toBe(`entity:${A}`);
    expect(mappingUpdateFor(m, `entity:${B}`)).toEqual({ entityKey: B });
    expect(mappingUpdateFor(m, `entity:${LOC}`)).toEqual({ entityKey: LOC });
    expect(mappingUpdateFor(m, 'out_of_scope')).toEqual({ outOfScope: true });
    // No change, nothing chosen, or not an answer of the kind: nothing is sent.
    expect(mappingUpdateFor(m, `entity:${A}`)).toBeNull();
    expect(mappingUpdateFor(m, '')).toBeNull();
    expect(mappingUpdateFor(m, 'diesel')).toBeNull();
  });

  it('an out-of-scope name back to a company', () => {
    const m = mapping({ target: 'out_of_scope', targetName: null });
    expect(mappingAnswerValue(m)).toBe('out_of_scope');
    expect(mappingUpdateFor(m, `entity:${B}`)).toEqual({ entityKey: B });
  });

  it('a product name: a fuel, not fuel, or skip; a unit number: a usage', () => {
    const fuel = mapping({ kind: 'value', fieldKey: 'fuel', key: 'V-POWER', value: 'petrol', target: null });
    expect(mappingAnswers(fuel)).toEqual(['diesel', 'petrol', 'lpg', 'not_fuel', 'skip']);
    expect(mappingUpdateFor(fuel, 'diesel')).toEqual({ value: 'diesel' });
    expect(mappingUpdateFor(fuel, 'off_road')).toBeNull();
    const usage = mapping({ kind: 'usage', key: '01006128', value: 'off_road', target: null });
    expect(mappingAnswers(usage)).toEqual(['on_road', 'off_road']);
    expect(mappingUpdateFor(usage, 'on_road')).toEqual({ value: 'on_road' });
    expect(mappingUpdateFor(usage, 'stationary')).toBeNull();
  });

  it('a column set: whole column numbers, each once', () => {
    const m = mapping({ kind: 'column_set', key: 'abc', value: { entity: 1, quantity: 3 }, target: null });
    expect(columnSetOf(m)).toEqual({ entity: 1, quantity: 3 });
    expect(columnSetUpdate({ entity: 2, quantity: 3, plate: null })).toEqual({ columns: { entity: 2, quantity: 3 } });
    expect(columnSetUpdate({ entity: 3, quantity: 3 })).toBeNull();
    expect(columnSetUpdate({ entity: Number.NaN })).toBeNull();
    expect(columnSetUpdate({ entity: 0 })).toBeNull();
    expect(columnSetUpdate({ entity: null })).toBeNull();
  });
});

describe('the entities a saved name may point to', () => {
  it('each company, then its locations under it, by name', () => {
    const options = mappingEntityOptions(
      [
        { id: B, legalName: 'Zeta Anonim Şirketi', tradingName: null },
        { id: A, legalName: 'Enerya Konya Gaz Dağıtım A.Ş.', tradingName: 'Enerya Konya' },
      ],
      [{ id: LOC, subsidiaryId: A, name: 'Merkez Ofis' }],
      null,
      'Mobile Combustion',
    );
    expect(options.map((o) => [o.key, o.label])).toEqual([
      [A, 'Enerya Konya'],
      [LOC, 'Enerya Konya / Merkez Ofis'],
      [B, 'Zeta Anonim Şirketi'],
    ]);
  });
});
