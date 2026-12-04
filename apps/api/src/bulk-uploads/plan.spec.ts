import { BULK_OUT_OF_SCOPE, bulkProductKey, foldCompanyName } from '@tonyai/shared-types';
import { describe, expect, it } from 'vitest';
import type { BulkFileRow } from '../bulk-upload/bulk-file-reader';
import { nameIndex, type EntityRegister, type RegisterEntity } from './entities';
import {
  BULK_KEY_MAX,
  NO_ANSWERS,
  boundedBulkKey,
  canonicalDecimal,
  markStoredRepeats,
  planRows,
  fillRepeatKey,
  summarise,
  type Answers,
  type ColumnChoice,
  type PlanInput,
} from './plan';

/**
 * A mobile combustion file planned against the choices (bulk-upload and
 * bulk-upload-mobile-combustion specs): reasons per skipped row, the file
 * total beside the total to send, the repeat rules, the usage and fuel orders.
 */

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const C = 'cccccccc-0000-4000-8000-00000000000c';

const company = (id: string, legal: string, short: string): RegisterEntity => ({
  key: id,
  subsidiaryId: id,
  locationId: null,
  names: [legal, short],
  label: short,
  companyLabel: short,
});
const entities = [company(A, 'Alpha Enerji A.Ş.', 'Alpha'), company(B, 'Beta Lojistik A.Ş.', 'Beta'), company(C, 'Gamma Gıda A.Ş.', 'Gamma')];
const register: EntityRegister = { entities, byKey: new Map(entities.map((e) => [e.key, e])) };

/** Columns: 1 Filo, 2 Plaka, 3 Tip, 4 Miktar, 5 Tarih, 6 Satış ID. */
const COLUMNS: ColumnChoice = { entity: 1, plate: 2, fuel: 3, quantity: 4, period: 5, recordNo: 6 };

function rows(table: (string | null)[][]): BulkFileRow[] {
  return table.map((values, i) => ({
    row: i + 2,
    cells: values.flatMap((value, c) => (value === null || value === '' ? [] : [{ column: c + 1, value, kind: 'text' as const }])),
  }));
}

function plan(table: (string | null)[][], overrides: Partial<PlanInput> = {}) {
  const input: PlanInput = {
    rows: rows(table),
    headers: [{ index: 6, header: 'Satış ID' }],
    date1904: false,
    columns: COLUMNS,
    fileValues: {},
    register,
    index: nameIndex(register),
    authorised: new Set([A, B]),
    saved: { entities: new Map(), fuels: new Map(), usages: new Map() },
    answers: NO_ANSWERS,
    ...overrides,
  };
  const p = planRows(input);
  return { plan: p, summary: summarise(p, input.answers) };
}

const reasons = (p: ReturnType<typeof plan>['plan']) => p.rows.map((r) => (r.outcome === 'send' ? 'send' : r.outcome === 'unanswered' ? 'ask' : r.reason));

describe('planRows — reasons per skipped row', () => {
  it('lists a missing field, an invalid number and a repeat each with its own reason; the rest are sent', () => {
    const { plan: p, summary } = plan([
      ['Alpha', '34 ABC 123', 'MOTORİN', '1.234,56', '14.03.2025 08:41', '1'],
      ['Alpha', '', 'MOTORİN', '10,5', '14.03.2025 08:42', '2'],
      ['Alpha', '34 ABC 123', 'MOTORİN', 'abc', '14.03.2025 08:43', '3'],
      ['Alpha', '34 ABC 123', 'MOTORİN', '987,5', '2025-03-15', '1'],
      ['Beta', '06 XY 42', 'Kurşunsuz Benzin 95', '20', '15.03.2025', '4'],
    ]);
    expect(reasons(p)).toEqual(['send', 'missing_field', 'invalid_number', 'repeat', 'send']);
    expect(p.rows[1]!.field).toBe('plate');
    expect(p.numberFormat).toMatchObject({ format: 'tr', basis: 'values' });
    expect(p.rows[0]).toMatchObject({ quantity: '1234.56', period: { kind: 'monthly', year: 2025, month: 3 }, fields: { at: '2025-03-14T08:41:00', usage: 'on_road', fuel: 'diesel' } });
    expect(summary).toMatchObject({ rowsRead: 5, rowsToSend: 2, rowsSkipped: 3, rowsUnanswered: 0 });
  });

  it('shows the file total beside the total to send, out-of-scope litres apart', () => {
    const { summary } = plan(
      [
        ['Alpha', '34 ABC 11', 'Motorin', '100,25', '01.01.2025', '1'],
        ['Delta Taşımacılık', '34 ABC 12', 'Motorin', '50', '02.01.2025', '2'],
        ['Delta Taşımacılık', '34 ABC 13', 'Motorin', '25,5', '03.01.2025', '3'],
      ],
      { answers: { ...NO_ANSWERS, entities: new Map([[foldCompanyName('Delta Taşımacılık'), BULK_OUT_OF_SCOPE]]) } },
    );
    expect(summary.fileTotal).toBe('175.75');
    expect(summary.totalToSend).toBe('100.25');
    expect(summary.byReason.out_of_scope).toEqual({ rows: 2, quantity: '75.5' });
  });

  it('skips a last row equal to the sum of the rows before it as a total row', () => {
    const { plan: p, summary } = plan([
      ['Alpha', '34 ABC 11', 'Motorin', '10', '01.01.2025', '1'],
      ['Alpha', '34 ABC 12', 'Motorin', '20,5', '02.01.2025', '2'],
      [null, null, null, '30,5', null, null],
    ]);
    expect(reasons(p)).toEqual(['send', 'send', 'total_row']);
    expect(summary.fileTotal).toBe('30.5');
  });

  it('skips rows naming a company outside the access, and shows nothing of it but the name', () => {
    const { plan: p, summary } = plan([
      ['Alpha', '34 ABC 11', 'Motorin', '10', '01.01.2025', '1'],
      ['Gamma Gıda A.Ş.', '34 ABC 12', 'Motorin', '20', '02.01.2025', '2'],
    ]);
    expect(reasons(p)).toEqual(['send', 'outside_access']);
    expect(p.rows[1]).toMatchObject({ subsidiaryId: null, locationId: null });
    expect(p.entityValues.get(foldCompanyName('Gamma Gıda A.Ş.'))!.decision).toEqual({ mark: 'outside_access' });
    expect([...summary.groups.keys()]).toEqual([A]);
  });

  it('takes not-fuel names out first, and asks a brand alone once', () => {
    const { plan: p, summary } = plan([
      ['Alpha', '34 ABC 11', 'Dizel Motor Yağı', '4', '01.01.2025', '1'],
      ['Alpha', '34 ABC 11', 'V-Power', '40', '02.01.2025', '2'],
      ['Alpha', '34 ABC 12', 'V-Power', '41', '03.01.2025', '3'],
    ]);
    expect(reasons(p)).toEqual(['not_fuel', 'ask', 'ask']);
    expect(summary.unanswered).toEqual({ entities: 0, fuels: 1, usages: 0 });
    const answered = plan(
      [
        ['Alpha', '34 ABC 11', 'V-Power', '40', '02.01.2025', '2'],
        ['Alpha', '34 ABC 12', 'V-Power', '41', '03.01.2025', '3'],
      ],
      { answers: { ...NO_ANSWERS, fuels: new Map([[bulkProductKey('V-Power'), 'diesel']]) } },
    );
    expect(reasons(answered.plan)).toEqual(['send', 'send']);
    expect([...answered.plan.applied.fuels]).toEqual([[bulkProductKey('V-Power'), 'diesel']]);
  });

  it('asks a unit number\'s usage once, takes a saved one, and lets the preview change a road plate\'s', () => {
    const table = [
      ['Alpha', '01006128', 'Motorin', '10', '01.01.2025', '1'],
      ['Alpha', '01006128', 'Motorin', '11', '02.01.2025', '2'],
      ['Alpha', '06 ABC 123', 'Motorin', '12', '03.01.2025', '3'],
    ];
    const asked = plan(table);
    expect(reasons(asked.plan)).toEqual(['ask', 'ask', 'send']);
    expect(asked.summary.unanswered.usages).toBe(1);
    const saved = plan(table, { saved: { entities: new Map(), fuels: new Map(), usages: new Map([['01006128', 'off_road']]) } });
    expect(saved.plan.rows.map((r) => r.fields.usage)).toEqual(['off_road', 'off_road', 'on_road']);
    const changed = plan(table, {
      answers: { ...NO_ANSWERS, usages: new Map<string, 'on_road' | 'off_road'>([['01006128', 'off_road'], ['06ABC123', 'off_road']]) },
    });
    expect(changed.plan.rows.map((r) => r.fields.usage)).toEqual(['off_road', 'off_road', 'off_road']);
    // Only the unit number's answer is saved; the plate's change is this upload's.
    expect([...changed.plan.applied.usages]).toEqual([['01006128', 'off_road']]);
  });

  it('keeps a saved usage over an answer given now: a saved unit number changes only on the saved mappings screen (qa review F5, L1)', () => {
    const table = [['Alpha', '01006128', 'Motorin', '10', '01.01.2025', '1']];
    const p = plan(table, {
      saved: { entities: new Map(), fuels: new Map(), usages: new Map([['01006128', 'off_road']]) },
      answers: { ...NO_ANSWERS, usages: new Map<string, 'on_road' | 'off_road'>([['01006128', 'on_road']]) },
    });
    expect(p.plan.rows[0]!.fields.usage).toBe('off_road');
    expect([...p.plan.applied.usages]).toEqual([]);
  });

  it('skips the rows of a file-level entity outside the uploader\'s authority (qa review F5, L9)', () => {
    const table = [['34 ABC 123', 'Motorin', '10', '01.01.2025']];
    const columns: ColumnChoice = { plate: 1, fuel: 2, quantity: 3, period: 4 };
    expect(reasons(plan(table, { columns, fileValues: { entity: { entityKey: C } } }).plan)).toEqual(['outside_access']);
    expect(reasons(plan(table, { columns, fileValues: { entity: { entityKey: A } } }).plan)).toEqual(['send']);
  });

  it('skips a row whose invoice number is longer than the manual form takes (qa review F5, L11)', () => {
    const columns: ColumnChoice = { ...COLUMNS, invoiceNo: 7 };
    const long = 'F'.repeat(1_000);
    const p = plan([
      ['Alpha', '34 ABC 123', 'Motorin', '10', '01.01.2025', '1', long],
      ['Alpha', '34 ABC 123', 'Motorin', '11', '02.01.2025', '2', 'FT-2025-1'],
    ], { columns });
    expect(reasons(p.plan)).toEqual(['not_valid_for_category', 'send']);
    expect(p.plan.rows[0]!.field).toBe('invoiceNo');
    expect(p.plan.rows[1]!.fields.invoiceNo).toBe('FT-2025-1');
  });

  it('gives a file with no date or plate column its period and unit number from the file', () => {
    const { plan: p } = plan(
      [
        ['Alpha', 'Motorin', '100'],
        ['Alpha', 'Motorin', '200'],
      ],
      {
        columns: { entity: 1, fuel: 2, quantity: 3 },
        fileValues: { plate: 'DEPO-OTOMOTİV', period: { kind: 'annual', year: 2025 } },
        answers: { ...NO_ANSWERS, usages: new Map([['DEPOOTOMOTIV', 'off_road']]) },
      },
    );
    expect(reasons(p)).toEqual(['send', 'send']);
    expect(p.rows[0]).toMatchObject({ period: { kind: 'annual', year: 2025 }, fields: { plate: 'DEPOOTOMOTIV', usage: 'off_road' } });
  });

  it('refuses LPG off-road as not valid for the category', () => {
    const { plan: p } = plan([['Alpha', '01006128', 'LPG', '10', '01.01.2025', '1']], {
      answers: { ...NO_ANSWERS, usages: new Map([['01006128', 'off_road']]) },
    });
    expect(reasons(p)).toEqual(['not_valid_for_category']);
  });
});

describe('repeats — the record number, else entity, vehicle, time and quantity', () => {
  it('uses canonical decimal quantities in the fill key', () => {
    const base = { subsidiaryId: A, locationId: null, quantity: '10.50', period: { kind: 'monthly' as const, year: 2025, month: 1 } };
    expect(fillRepeatKey({ ...base, fields: { plate: '34ABC1' } }, '2025-01-01T08:00:00')).toBe(
      fillRepeatKey({ ...base, quantity: '10.5', fields: { plate: '34ABC1' } }, '2025-01-01T08:00:00'),
    );
    expect(canonicalDecimal('10.500')).toBe('10.5');
    expect(canonicalDecimal('10.0')).toBe('10');
  });

  it('keys numbered rows by the folded mapped header across companies', () => {
    const rows = [
      ['Alpha', '34 ABC 11', 'Motorin', '10', '01.01.2025', '77'],
      ['Beta', '35 XYZ 12', 'Motorin', '20', '02.01.2025', '77'],
    ];
    const first = plan(rows).plan;
    expect(reasons(first)).toEqual(['send', 'repeat']);
    const stored = first.rows[0]!.repeatKey;
    for (const [header, expected] of [['  SATIŞ ID  ', 'repeat'], ['EVRAK NO', 'send']] as const) {
      const next = plan([rows[1]!], { headers: [{ index: 6, header }] }).plan;
      markStoredRepeats(next.rows, row => row.repeatKey === stored);
      expect(reasons(next)).toEqual([expected]);
    }
  });

  it('marks a row already stored as a repeat, so overlapping files add only their new rows', () => {
    const table = [
      ['Alpha', '34 ABC 11', 'Motorin', '10', '01.02.2025 08:00', null],
      ['Alpha', '34 ABC 11', 'Motorin', '11', '01.03.2025 08:00', null],
      ['Alpha', '34 ABC 11', 'Motorin', '12', '01.03.2025 09:00', null],
    ];
    const first = plan(table);
    const februaryKey = first.plan.rows[0]!.repeatKey!;
    const { plan: p } = plan(table);
    markStoredRepeats(p.rows, (row) => row.repeatKey === februaryKey);
    expect(reasons(p)).toEqual(['repeat', 'send', 'send']);
  });
});

describe('repeats — a row with no record number and no time (owner decision 2026-12-01, option A)', () => {
  const depotInput: Partial<PlanInput> = {
    columns: { entity: 1, fuel: 2, quantity: 3 },
    fileValues: { plate: 'DEPO', period: { kind: 'annual', year: 2025 } },
    answers: { ...NO_ANSWERS, usages: new Map([['DEPO', 'off_road']]) },
  };
  const depot = (quantities: string[]) => plan(quantities.map((q) => ['Alpha', 'Motorin', q]), depotInput);

  it('sends every row of a depot file with no date column: 5000, 5000 and 3000 send 13000', () => {
    const { plan: p, summary } = depot(['5000', '5000', '3000']);
    expect(reasons(p)).toEqual(['send', 'send', 'send']);
    expect(summary.totalToSend).toBe('13000');
    expect(new Set(p.rows.map((r) => r.repeatKey)).size).toBe(3);
  });

  it('sends two equal fills of one plate on a date-only day', () => {
    const { plan: p, summary } = plan([
      ['Alpha', '34 ABC 11', 'Motorin', '50', '14.03.2025', null],
      ['Alpha', '34 ABC 11', 'Motorin', '50', '14.03.2025', null],
    ]);
    expect(reasons(p)).toEqual(['send', 'send']);
    expect(summary.totalToSend).toBe('100');
  });

  it('keeps the first occurrence in the earlier key form, so rows stored before the rule still match it', () => {
    const { plan: p } = depot(['5000', '5000']);
    const first = JSON.parse(p.rows[0]!.repeatKey!) as unknown[];
    const second = JSON.parse(p.rows[1]!.repeatKey!) as unknown[];
    expect(first).toHaveLength(6);
    expect(second).toEqual([...first, 2]);
  });

  it('finds every row of the same rows sent again stored, and adds only the third of three equal rows later', () => {
    const sent = depot(['5000', '5000', '3000']);
    const stored = new Set(sent.plan.rows.map((r) => r.repeatKey));
    const again = depot(['5000', '5000', '3000']);
    markStoredRepeats(again.plan.rows, (row) => stored.has(row.repeatKey));
    expect(reasons(again.plan)).toEqual(['repeat', 'repeat', 'repeat']);
    const later = depot(['5000', '5000', '5000']);
    markStoredRepeats(later.plan.rows, (row) => stored.has(row.repeatKey));
    expect(reasons(later.plan)).toEqual(['repeat', 'repeat', 'send']);
    expect(summarise(later.plan, depotInput.answers!).totalToSend).toBe('5000');
  });

  it('still takes the second of two equal rows with a time as a repeat', () => {
    const { plan: p } = plan([
      ['Alpha', '34 ABC 11', 'Motorin', '50', '14.03.2025 08:41', null],
      ['Alpha', '34 ABC 11', 'Motorin', '50', '14.03.2025 08:41', null],
    ]);
    expect(reasons(p)).toEqual(['send', 'repeat']);
  });

  it('still takes the second row with the same record number as a repeat, with or without a time', () => {
    const { plan: p } = plan([
      ['Alpha', '34 ABC 11', 'Motorin', '50', '14.03.2025', '9'],
      ['Alpha', '34 ABC 11', 'Motorin', '50', '14.03.2025', '9'],
    ]);
    expect(reasons(p)).toEqual(['send', 'repeat']);
  });
});

describe('planRows — values', () => {
  it('lists each distinct name once with its rows, and assigns it once for every row', () => {
    const name = 'Unknown Fleet Ltd';
    const answers: Answers = { ...NO_ANSWERS, entities: new Map([[foldCompanyName(name), { entityKey: B }]]) };
    const table = [
      [name, '34 ABC 11', 'Motorin', '1', '01.01.2025', '1'],
      [name, '34 ABC 12', 'Motorin', '2', '01.01.2025', '2'],
      [name, '34 ABC 13', 'Motorin', '7', '01.01.2025', '3'],
    ];
    const asked = plan(table);
    expect(asked.plan.entityValues.get(foldCompanyName(name))).toMatchObject({ rows: 3, decision: { mark: 'unknown', reason: 'no_match' } });
    const { plan: p } = plan(table, { answers });
    expect(p.rows.every((r) => r.subsidiaryId === B && r.outcome === 'send')).toBe(true);
    expect([...p.applied.entities]).toEqual([[foldCompanyName(name), { entityKey: B }]]);
    // An answer naming an entity outside the authority skips the rows instead.
    const outside = plan(table, { answers: { ...NO_ANSWERS, entities: new Map([[foldCompanyName(name), { entityKey: C }]]) } });
    expect(reasons(outside.plan)).toEqual(['outside_access', 'outside_access', 'outside_access']);
  });
});

describe('repeats — a long record number (owner review P2)', () => {
  it('keys a record number by its whole text: two that share their first 256 characters are two rows', () => {
    const shared = 'R'.repeat(256);
    const { plan: p, summary } = plan([
      ['Alpha', '34 ABC 11', 'Motorin', '10', '01.01.2025', `${shared}1`],
      ['Alpha', '34 ABC 12', 'Motorin', '15', '01.01.2025', `${shared}2`],
    ]);
    expect(reasons(p)).toEqual(['send', 'send']);
    expect(p.rows[0]!.repeatKey).not.toBe(p.rows[1]!.repeatKey);
    expect(summary).toMatchObject({ fileTotal: '25', totalToSend: '25' });
    // The same long record number twice is still one row and a repeat.
    const again = plan([
      ['Alpha', '34 ABC 11', 'Motorin', '10', '01.01.2025', `${shared}1`],
      ['Alpha', '34 ABC 12', 'Motorin', '15', '01.01.2025', `${shared}1`],
    ]);
    expect(reasons(again.plan)).toEqual(['send', 'repeat']);
  });
});

describe('planRows — a value longer than an answer key (owner review P2)', () => {
  const codePoints = (s: string) => [...s].length;
  const long = (tail: string) => `${'Kartlı Akaryakıt Ürünü '.repeat(30)}${tail}`;

  it('returns every key within BULK_KEY_MAX, two long values never folded into one key, and settles them by that key', () => {
    const table = [
      [long('Fleet A'), '34 ABC 11', long('X'), '10', '01.01.2025', '1'],
      [long('Fleet B'), '34 ABC 12', long('Y'), '15', '01.01.2025', '2'],
      ['Alpha', `UNIT${'9'.repeat(600)}`, 'Motorin', '5', '01.01.2025', '3'],
      ['Alpha', `UNIT${'9'.repeat(599)}8`, 'Motorin', '7', '01.01.2025', '4'],
    ];
    const asked = plan(table);
    const entityKeys = [...asked.plan.entityValues.keys()];
    const fuelKeys = [...asked.plan.fuelValues.keys()];
    const usageKeys = [...asked.plan.usageValues.keys()];
    expect(entityKeys).toHaveLength(3);
    expect(fuelKeys).toHaveLength(3);
    expect(usageKeys).toHaveLength(4);
    for (const key of [...entityKeys, ...fuelKeys, ...usageKeys]) expect(codePoints(key)).toBeLessThanOrEqual(BULK_KEY_MAX);
    // Every long value is waiting, and counted as waiting (the summary reads the plan's own keys).
    expect(asked.summary.unanswered).toEqual({ entities: 2, fuels: 2, usages: 2 });

    // Answered by the keys the values step returned: every row settles.
    const longEntity = entityKeys.filter((k) => codePoints(k) === BULK_KEY_MAX);
    const longFuel = fuelKeys.filter((k) => codePoints(k) === BULK_KEY_MAX);
    const longUnit = usageKeys.filter((k) => codePoints(k) === BULK_KEY_MAX);
    const answers: Answers = {
      entities: new Map(longEntity.map((k) => [k, { entityKey: B }])),
      fuels: new Map(longFuel.map((k) => [k, 'diesel'])),
      usages: new Map(longUnit.map((k) => [k, 'off_road'])),
    };
    const { plan: p, summary } = plan(table, { answers });
    expect(reasons(p)).toEqual(['send', 'send', 'send', 'send']);
    expect(summary.unanswered).toEqual({ entities: 0, fuels: 0, usages: 0 });
    // What a send saves is keyed as asked, and a saved answer is found again by that key.
    expect([...p.applied.fuels.keys()].sort()).toEqual([...longFuel].sort());
    expect([...p.applied.usages.keys()].sort()).toEqual([...longUnit].sort());
    const saved = plan(table, {
      saved: { entities: new Map(longEntity.map((k) => [k, { entityKey: B }])), fuels: new Map(longFuel.map((k) => [k, 'diesel'])), usages: new Map(longUnit.map((k) => [k, 'off_road'])) },
    });
    expect(reasons(saved.plan)).toEqual(['send', 'send', 'send', 'send']);
    // The stored plate stays whole: the key is only the question's name.
    expect(p.rows[2]!.fields.plate).toBe(`UNIT${'9'.repeat(600)}`);
  });

  it('leaves a value within the bound as its own key', () => {
    expect(boundedBulkKey('motorin')).toBe('motorin');
    const exact = 'a'.repeat(BULK_KEY_MAX);
    expect(boundedBulkKey(exact)).toBe(exact);
    expect(codePoints(boundedBulkKey(`${exact}b`))).toBe(BULK_KEY_MAX);
    expect(boundedBulkKey(`${exact}b`)).not.toBe(boundedBulkKey(`${exact}c`));
    // Counted in code points, as the DTO's `MaxLength` and `varchar(512)` count.
    const astral = String.fromCodePoint(0x1f697).repeat(BULK_KEY_MAX);
    expect(boundedBulkKey(astral)).toBe(astral);
  });
});
