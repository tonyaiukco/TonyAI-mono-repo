import { BULK_NOT_FUEL, BULK_OUT_OF_SCOPE, BULK_SKIP_ANSWER } from '@tonyai/shared-types';
import { describe, expect, it } from 'vitest';
import type { Plan } from './plan';
import { choicesToSave } from './saved-choices';

/**
 * What a send saves (group B of the phase3 follow-ups, item 14; owner
 * decision 2026-12-02): an answer that leaves rows out — out of scope, a
 * fuel's skip or not fuel — only from an uploader who manages the category's
 * saved choices; an answer that assigns a value from every uploader.
 */

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const LOC = 'aaaaaaaa-1111-4000-8000-00000000000a';

const plan = {
  applied: {
    entities: new Map<string, unknown>([
      ['delta', { entityKey: A }],
      ['depo', { entityKey: LOC }],
      ['epsilon', BULK_OUT_OF_SCOPE],
    ]),
    fuels: new Map<string, unknown>([
      ['vpower', 'diesel'],
      ['ultimate', BULK_SKIP_ANSWER],
      ['kahve', BULK_NOT_FUEL],
    ]),
    usages: new Map<string, unknown>([['01006128', 'off_road']]),
  },
} as unknown as Plan;

const input = (savesRowHidingAnswers: boolean) => ({
  organisationId: 'org',
  category: 'Mobile Combustion',
  userId: 'user',
  headerHash: 'hash',
  columns: { entity: 1, fuel: 3, quantity: 4 },
  register: {
    byKey: new Map([
      [A, { subsidiaryId: A, locationId: null }],
      [LOC, { subsidiaryId: A, locationId: LOC }],
    ]),
  },
  savesRowHidingAnswers,
});

const keysOf = (rows: ReturnType<typeof choicesToSave>) => rows.map((r) => `${r.kind}:${r.foldedKey}`).sort();

describe('choicesToSave', () => {
  it("saves a manager's every answer", () => {
    expect(keysOf(choicesToSave(plan, input(true)))).toEqual(
      ['column_set:hash', 'entity:delta', 'entity:depo', 'entity:epsilon', 'usage:01006128', 'value:kahve', 'value:ultimate', 'value:vpower'].sort(),
    );
  });

  it("saves another uploader's assignments only: never out of scope, skip or not fuel", () => {
    const rows = choicesToSave(plan, input(false));
    expect(keysOf(rows)).toEqual(['column_set:hash', 'entity:delta', 'entity:depo', 'usage:01006128', 'value:vpower'].sort());
    expect(rows.find((r) => r.foldedKey === 'depo')).toMatchObject({ subsidiaryId: A, locationId: LOC });
    expect(rows.some((r) => r.value === BULK_OUT_OF_SCOPE || r.value === BULK_SKIP_ANSWER || r.value === BULK_NOT_FUEL)).toBe(false);
  });
});
