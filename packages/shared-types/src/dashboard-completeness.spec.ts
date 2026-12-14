import { expect, expectTypeOf, it } from 'vitest';
import {
  dashboardObligationKey, validDashboardDetails, validDashboardDisplay, validDashboardRollup,
  type DashboardCounts, type DashboardDetails, type DashboardRow, type DashboardCategory,
  validDashboardCounts, validDashboardSummary, validDashboardTarget, validDashboardCell, type DashboardCell, type DashboardObligation, INVENTORY_CATEGORIES, REPORTING_CONTEXT_KEYS, type DashboardDetailResponse, type DashboardResponse, type DataStatus,
  type SubsidiaryCompletenessDTO, type TrackingMatrixDTO,
} from './index';

const zero = { completedDue: 0, due: 0, completedYear: 0, expectedYear: 0, rate: null };
const empty: DashboardResponse = {
  context: { year: 2026 },
  data: { reportingYear: 2026, asOf: '2026-12-14', rows: [], totals: zero, unconfirmedLocations: [] },
};

it('keeps historic matrix, context, invoice and inventory contracts independent', () => {
  const matrix: TrackingMatrixDTO = { reportingYear: 2026, rows: [], totals: { complete: 0, incomplete: 0, missing: 0 } };
  expectTypeOf<DataStatus>().toEqualTypeOf<'complete' | 'incomplete' | 'missing'>();
  expectTypeOf<keyof SubsidiaryCompletenessDTO>().toEqualTypeOf<
    'subsidiaryId' | 'reportingYear' | 'trackingGranularity' | 'locationCount' | 'categories'
  >();
  expect(matrix.reportingYear).toBe(empty.data.reportingYear);
  expect(REPORTING_CONTEXT_KEYS).toEqual(['year', 'subsidiaryId', 'scope', 'category']);
  expect(INVENTORY_CATEGORIES).toEqual(['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion',
    'Refrigerants', 'Fire Suppression', 'Fugitive Gas']);
});

const partial: DashboardCell = {
  displayCategory: 'Electricity', state: 'incomplete', completedDue: 1, due: 130,
  completedYear: 1, expectedYear: 156, rate: 1 / 130,
};
const annual: DashboardCell = {
  displayCategory: 'Fuel', state: 'current', completedDue: 1, due: 1, completedYear: 1, expectedYear: 1, rate: 1,
};
const company = { reason: 'no_record', subsidiaryId: 'a', subsidiaryName: 'Plant', reportingYear: 2026,
  locationId: null, locationName: null, entry: 'eligible', activityType: null } as const;
const mobile: DashboardObligation = { ...company, kind: 'company_month', category: 'Mobile Combustion', period: 'January' };
const leakage: DashboardObligation = { ...company, kind: 'company_year', period: 'Annual',
  category: 'Fugitive Gas', activityType: 'gas_network_leakage' };

it('represents the monthly deadlines and year-end credit independently of the clock', () => {
  const october: DashboardCell = { ...partial, state: 'current', completedDue: 10, due: 10, completedYear: 10, expectedYear: 12, rate: 1 };
  const november: DashboardCell = { ...october, completedDue: 11, due: 11, completedYear: 11 };
  const examples: Record<string, DashboardCell> = {
    '2026-01-01': { ...partial, ...zero, expectedYear: 12, state: 'missing' },
    '2026-12-14': october,
    '2026-12-15': { ...october, due: 11, rate: 10 / 11, state: 'incomplete' },
    '2026-12-31': { ...november, completedYear: 12, state: 'current' },
    '2027-01-01': november, '2027-01-14': november,
    '2027-01-15': { ...november, due: 12, rate: 11 / 12, state: 'incomplete' },
  };
  for (const [date, cell] of Object.entries(examples)) expect(validDashboardCell(cell, date, 2026), date).toBe(true);
  expect(validDashboardCell(partial, '2026-12-14', 2026)).toBe(true);
  expectTypeOf<typeof mobile>().not.toMatchTypeOf<{ period: 'Annual' }>();
  expectTypeOf<typeof leakage>().not.toMatchTypeOf<{ period: 'January' }>();
});

it('accepts exactly one state for each count and date combination', () => {
  const states = ['missing', 'incomplete', 'not_applicable', 'current', 'complete'] as const;
  const cases: [string, DashboardCell][] = [
    ['2026-01-01', { ...partial, ...zero, state: 'not_applicable' }],
    ['2026-01-01', { ...partial, ...zero, expectedYear: 12, state: 'missing' }],
    ['2026-01-10', { ...partial, ...zero, completedYear: 1, expectedYear: 12, state: 'current' }],
    ['2026-03-10', { ...partial, expectedYear: 12, due: 1, completedDue: 0, rate: 0, state: 'missing' }],
    ['2026-12-14', partial], ['2026-12-31', annual],
    ['2027-01-01', { ...annual, state: 'complete' }],
    ['2027-01-15', { ...partial, displayCategory: 'Natural Gas', expectedYear: 13,
      completedYear: 12, due: 13, completedDue: 12, rate: 12 / 13 }],
  ];
  for (const [date, cell] of cases) {
    expect(states.filter(state => validDashboardCell({ ...cell, state }, date, 2026))).toEqual([cell.state]);
  }
  expect(validDashboardCell({ ...partial, state: 'unexpected' } as unknown as DashboardCell, '2026-03-10', 2026)).toBe(false);
});

it.each([
  [-1, 1, 0, 2, -1], [0, -1, 0, 2, 0], [0, 1, -1, 2, 0],
  [0.5, 1, 1, 2, 0.5], [1, 1.5, 1, 2, 1 / 1.5], [1, 1, 1.5, 2, 1], [1, 1, 1, 1.5, 1],
  [2, 1, 2, 3, 2], [1, 2, 0, 2, 0.5], [1, 3, 1, 2, 1 / 3], [1, 2, 3, 3, 0.5],
  [1, 2, 1, 2, 1], [0, 0, 0, 0, 0], [0, 1, 0, 1, null], [0, 0, 0, 2 ** 53, null],
])('rejects impossible counts %s/%s and %s/%s at rate %s', (completedDue, due, completedYear, expectedYear, rate) => {
  expect(validDashboardCounts({ completedDue, due, completedYear, expectedYear, rate })).toBe(false);
});

it('checks source and period on company fallback, mobile and annual targets', () => {
  const key = { rowKind: 'company', rowId: 'a' } as const;
  for (const category of ['Electricity', 'Natural Gas', 'Water'] as const) {
    const fallback: DashboardObligation = { ...company, kind: 'location_month', category, period: 'January' };
    const selector = { ...key, displayCategory: category };
    expect(validDashboardTarget({ ...fallback, requiredInput: 'month' as const }, { year: 2026 }, selector)).toBe(true);
    expect(validDashboardTarget({ ...fallback, requiredInput: 'site_month' as const }, { year: 2026 }, selector)).toBe(false);
    const site = { ...fallback, locationId: 'plant', locationName: 'Plant' };
    expect(validDashboardTarget({ ...site, requiredInput: 'site_month' as const }, { year: 2026 }, selector)).toBe(true);
    expect(validDashboardTarget({ ...site, requiredInput: 'month' as const }, { year: 2026 }, selector)).toBe(false);
    expect(validDashboardTarget(fallback, { year: 2026 }, { ...key, displayCategory: category })).toBe(true);
  }
  for (const category of ['Fuel', 'Refrigerants', 'Fire Suppression'] as const) {
    const target: DashboardObligation = { ...company, kind: 'company_year', category, period: 'Annual' };
    expect(validDashboardTarget(target, { year: 2026 }, { ...key, displayCategory: category })).toBe(true);
  }
  expect(validDashboardTarget(mobile, { year: 2026 }, { ...key, displayCategory: 'Mobile Combustion' })).toBe(true);
  expect(validDashboardTarget(leakage, { year: 2026 }, { ...key, displayCategory: 'Natural Gas' })).toBe(true);
});

// Expected wire shapes only. The API suite in PR 2 must produce these from records.
it('checks the response shapes for zero, evidence and repeated-entry scenarios', () => {
  const noCredit: DashboardCell = { ...annual, displayCategory: 'Refrigerants',
    completedDue: 0, completedYear: 0, rate: 0, state: 'missing' };
  const examples: Record<string, DashboardCell> = {
    'approved zero without evidence': { ...annual, displayCategory: 'Refrigerants' },
    'zero capacity with positive refill and no evidence': noCredit,
    'pending approval with evidence': noCredit,
    'multiple qualifying fuel entries in one year': annual,
    'two mobile entries for January and one unknown month': {
      ...annual, displayCategory: 'Mobile Combustion', expectedYear: 12,
    },
    'annual package without known mobile months': {
      ...noCredit, displayCategory: 'Mobile Combustion', expectedYear: 12,
    },
  };
  for (const [scenario, cell] of Object.entries(examples)) {
    expect(validDashboardCell(cell, '2026-02-15', 2026), scenario).toBe(true);
    expect(validDashboardCell({ ...cell, state: 'complete' }, '2026-02-15', 2026), scenario).toBe(false);
  }
});

it('counts the parent and child once across a nested group and preserves an empty selection', () => {
  const child: DashboardCell = { ...annual, displayCategory: 'Mobile Combustion', expectedYear: 12,
    due: 3, rate: 1 / 3, state: 'incomplete' };
  const weighted = { completedDue: 2, due: 4, rate: 0.5, completedYear: 2, expectedYear: 13 };
  const branch: DashboardResponse = {
    context: { year: 2026 },
    data: { ...empty.data, asOf: '2026-04-15', totals: weighted, rows: [
      { rowKind: 'group', rowId: 'a', name: 'Parent', parent: null, cells: [annual, child], totals: weighted },
      { rowKind: 'company', rowId: 'a', name: 'Parent', parent: { rowKind: 'group', rowId: 'a' }, cells: [annual], totals: annual },
      { rowKind: 'group', rowId: 'b', name: 'Branch', parent: { rowKind: 'group', rowId: 'a' }, cells: [child], totals: child },
      { rowKind: 'company', rowId: 'c', name: 'Child', parent: { rowKind: 'group', rowId: 'b' }, cells: [child], totals: child },
    ] },
  };
  const own = branch.data.rows.filter(row => row.rowKind === 'company');
  const check = (data: DashboardResponse['data']) => validDashboardSummary(data, branch.context);
  expect(check(branch.data)).toBe(true);
  expect(validDashboardSummary(branch.data, { ...branch.context, subsidiaryId: 'a' })).toBe(false);
  expect(check({ ...branch.data, totals: child })).toBe(false);
  const central: DashboardResponse = { context: { year: 2026, category: 'Mobile Combustion' },
    data: { ...branch.data, rows: [{ ...own[1], parent: null }], totals: child } };
  expect(validDashboardSummary(central.data, central.context)).toBe(true);
  expect(validDashboardSummary(branch.data, central.context)).toBe(false);
  const inaccessible: DashboardResponse = { ...empty, context: { year: 2026, subsidiaryId: 'hidden' } };
  expect(validDashboardSummary(inaccessible.data, inaccessible.context)).toBe(true);
});

it('keeps ordered real targets, pending periods and continuation through JSON', () => {
  const site = { ...company, subsidiaryId: 'c', subsidiaryName: 'Child', kind: 'location_month',
    category: 'Electricity', locationId: 's', locationName: 'Closed site', entry: 'reopen_required' } as const;
  const page: DashboardDetailResponse = {
    context: { year: 2026, category: 'Electricity' },
    data: { reportingYear: 2026, rowKind: 'group', rowId: 'a', displayCategory: 'Electricity',
      missing: [{ ...site, period: 'January' }, { ...site, period: 'March' }],
      pending: [{ ...site, period: 'February', entry: 'read_only', reason: undefined, recordId: 'r' }], nextCursor: 'page/2+' },
  };
  const decoded: DashboardDetailResponse = JSON.parse(JSON.stringify(page));
  expect(decoded).toEqual(page);
  expect(decoded.data.missing.map(item => item.period)).toEqual(['January', 'March']);
  expect(decoded.data.pending.map(item => item.period)).toEqual(['February']);
  const auditor: DashboardDetailResponse = { ...page, data: { ...page.data,
    missing: page.data.missing.map(item => ({ ...item, entry: 'read_only' })) } };
  for (const target of [...auditor.data.missing, ...auditor.data.pending]) {
    expect(validDashboardTarget(target, auditor.context, auditor.data)).toBe(true);
  }
});

const baseCounts = { completedDue: 2, due: 4, completedYear: 3, expectedYear: 8, rate: 0.5 };
const doubled = { completedDue: 4, due: 8, completedYear: 6, expectedYear: 16, rate: 0.5 };
const parentKey = { rowKind: 'group', rowId: 'a' } as const;
function rollupRow(rowKind: DashboardRow['rowKind'], rowId: string, totals: DashboardCounts,
  parent: DashboardRow['parent'] = null): DashboardRow {
  return { rowKind, rowId, parent, name: rowId, totals,
    cells: [{ ...totals, displayCategory: 'Electricity', state: 'incomplete' }] };
}

it.each(['completedDue', 'due', 'completedYear', 'expectedYear'] as const)(
  'rejects a group cell one above its child on %s even when row totals and rates agree', key => {
    const child = rollupRow('company', 'b', baseCounts, parentKey);
    const changed = { ...baseCounts, [key]: baseCounts[key] + 1 };
    changed.rate = changed.completedDue / changed.due;
    const group = rollupRow('group', 'a', changed);
    expect(validDashboardCounts(changed)).toBe(true);
    expect(validDashboardRollup([group, child], baseCounts)).toBe(false);
    expect(validDashboardRollup([rollupRow('group', 'a', baseCounts), child], baseCounts)).toBe(true);
  });

it('requires every direct child category on its group even with no expectations', () => {
  for (const totals of [baseCounts, zero]) {
    const child = rollupRow('company', 'b', totals, parentKey);
    if (!totals.expectedYear) child.cells[0].state = 'not_applicable';
    const group: DashboardRow = { ...child, rowKind: 'group', rowId: 'a', parent: null };
    expect(validDashboardRollup([group, child], totals)).toBe(true);
    expect(validDashboardRollup([{ ...group, cells: [], totals: zero }, child], totals)).toBe(false);
  }
});

it('isolates duplicate group keys and unreachable groups without changing any sums', () => {
  const group: DashboardRow = { rowKind: 'group', rowId: 'a', parent: null, name: 'A', totals: zero, cells: [] };
  expect(validDashboardRollup([group, { ...group, rowId: 'b' }], zero)).toBe(true);
  expect(validDashboardRollup([group, { ...group }], zero)).toBe(false);
  expect(validDashboardRollup([group], zero)).toBe(true);
  expect(validDashboardRollup([{ ...group, parent: parentKey }], zero)).toBe(false);
});

it('isolates hierarchy and uniqueness errors with matching company and overall counts', () => {
  const group = rollupRow('group', 'a', baseCounts);
  const child = rollupRow('company', 'b', baseCounts, parentKey);
  const own = rollupRow('company', 'a', baseCounts);
  const doubleGroup = rollupRow('group', 'a', doubled);
  const cases: [string, DashboardRow[], DashboardCounts][] = [
    ['hidden parent', [{ ...child, parent: { rowKind: 'group', rowId: 'hidden' } }], baseCounts],
    ['own company beside its group', [group, child, own], doubled],
    ['duplicate company with doubled subtotal', [doubleGroup, child, { ...child }], doubled],
    ['parent kind is company', [group, { ...child, parent: { rowKind: 'company', rowId: 'a' } }], baseCounts],
    ['row totals differ from cells', [{ ...own, totals: doubled }], doubled],
    ['duplicate display category', [{ ...own, cells: [...own.cells, ...own.cells], totals: doubled }], doubled],
    ['wrong row rate', [{ ...own, totals: { ...baseCounts, rate: 0.75 } }], baseCounts],
    ['wrong overall rate', [own], { ...baseCounts, rate: 0.75 }],
  ];
  for (const [rule, rows, totals] of cases) expect(validDashboardRollup(rows, totals), rule).toBe(false);
  expect(validDashboardRollup([doubleGroup, child, { ...own, parent: parentKey }], doubled)).toBe(true);
});

it('rejects non-display categories independently of scope and checks category-only filters', () => {
  for (const display of ['Fugitive Gas', 'unknown']) {
    expect(validDashboardDisplay(display as DashboardCategory, { year: 2026 })).toBe(false);
    expect(validDashboardDisplay(display as DashboardCategory, { year: 2026, category: 'Electricity' })).toBe(false);
  }
  expect(validDashboardDisplay('Natural Gas', { year: 2026, category: 'Electricity' })).toBe(false);
});

it('distinguishes source identities and rejects malformed pages', () => {
  const item = { ...company, kind: 'location_month', category: 'Electricity', period: 'January',
    locationId: 's', locationName: 'Site' } as const;
  const selector = { rowKind: 'group', rowId: 'g', displayCategory: 'Electricity' } as const;
  const page: DashboardDetails = { ...selector, reportingYear: 2026, missing: [item], pending: [], nextCursor: null };
  const valid = (data: DashboardDetails) => validDashboardDetails(data, { year: 2026 }, selector);
  expect(valid(page)).toBe(true);
  expect(valid({ ...page, missing: [{ ...item, subsidiaryId: ' ' }] })).toBe(false);
  for (const change of [{ subsidiaryId: 'b' }, { locationId: 't' }, { period: 'February' }] as const) {
    expect(valid({ ...page, missing: [item, { ...item, ...change }] })).toBe(true);
  }
  const draft = { ...item, reason: 'draft', recordId: 'r' } as const;
  for (const change of [{ recordId: 'other' }, { entry: 'read_only' }, { activityType: 'other' }] as const) {
    expect(dashboardObligationKey(draft)).toBe(dashboardObligationKey({ ...draft, ...change }));
  }
  for (const delimiter of ['|', ':', ',', '/', '']) {
    const left = { ...item, subsidiaryId: 'a' + delimiter + 'b', locationId: 'c' };
    const right = { ...item, subsidiaryId: 'a', locationId: 'b' + delimiter + 'c' };
    expect(valid({ ...page, missing: [left, right] })).toBe(true);
  }
  expect(valid({ ...page, missing: [null as never] })).toBe(false);
  expect(valid({ ...page, pending: [null as never] })).toBe(false);
  expect(valid(null as never)).toBe(false);
  // Changing only the category changes the display cell. Test the key independently of the page selector.
  expect(dashboardObligationKey(item)).not.toBe(dashboardObligationKey({ ...item, category: 'Water' }));
  const gas = { ...page, displayCategory: 'Natural Gas', missing: [{ ...item, category: 'Natural Gas' }, leakage] } satisfies DashboardDetails;
  expect(validDashboardDetails(gas, { year: 2026 }, gas)).toBe(true);
  for (const invalid of [{ nextCursor: ' ' }, { missing: {} }, { pending: 'pending' }, { missing: null }, { pending: null }]) {
    expect(valid({ ...page, ...invalid } as DashboardDetails)).toBe(false);
  }
  for (const target of [mobile, leakage, { ...company, category: 'Fuel', kind: 'company_year', period: 'Annual' } as const]) {
    const atSite = { ...target, locationId: 's', locationName: 'Site' } as unknown as DashboardObligation;
    const displayCategory = target.category === 'Fugitive Gas' ? 'Natural Gas' : target.category;
    expect(validDashboardTarget(atSite, { year: 2026 }, { ...selector, displayCategory })).toBe(false);
  }
});

it('accepts not_applicable and rejects missing for a site category with zero expectations', () => {
  const cell: DashboardCell = { ...zero, displayCategory: 'Electricity', state: 'not_applicable' };
  const row: DashboardRow = { rowKind: 'company', rowId: 'a', name: 'Plant', parent: null, cells: [cell], totals: zero };
  expect(validDashboardSummary({ ...empty.data, rows: [row] }, empty.context)).toBe(true);
  expect(validDashboardCell({ ...cell, state: 'missing' }, empty.data.asOf, 2026)).toBe(false);
});

it('checks the date on empty summaries and row kind even when all totals are zero', () => {
  const valid = (data: DashboardResponse['data']) => validDashboardSummary(data, empty.context);
  expect(valid(empty.data)).toBe(true);
  expect(valid({ ...empty.data, asOf: '2026-02-29' })).toBe(false);
  const row: DashboardRow = { rowKind: 'company', rowId: 'a', name: 'Plant', parent: null, cells: [], totals: zero };
  expect(valid({ ...empty.data, rows: [row] })).toBe(true);
  expect(valid({ ...empty.data, rows: [{ ...row, rowKind: 'other' as never }] })).toBe(false);
  expect(validDashboardRollup([row], zero)).toBe(true);
  expect(validDashboardRollup([{ ...row, cells: null as never }], zero)).toBe(false);
});

it('rejects null summary structures without throwing', () => {
  const row = rollupRow('company', 'a', baseCounts);
  expect(validDashboardCell(null as never, '2026-01-01', 2026)).toBe(false);
  expect(validDashboardSummary(null as never, empty.context)).toBe(false);
  for (const rows of [null, [null], [{ ...row, cells: [null] }]]) {
    expect(validDashboardRollup(rows as never, baseCounts)).toBe(false);
    expect(validDashboardSummary({ ...empty.data, rows: rows as never, totals: baseCounts }, empty.context)).toBe(false);
  }
});
