import { expect, expectTypeOf, it } from 'vitest';
import {
  validDashboardCell, type DashboardCell, type DashboardObligation, INVENTORY_CATEGORIES, REPORTING_CONTEXT_KEYS, type DashboardDetailResponse, type DashboardResponse, type DataStatus,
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
const company = { subsidiaryId: 'a', subsidiaryName: 'Plant', reportingYear: 2026,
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
    '2026-12-31': { ...november, completedYear: 12, state: 'complete' },
    '2027-01-01': november, '2027-01-14': november,
    '2027-01-15': { ...november, due: 12, rate: 11 / 12, state: 'incomplete' },
  };
  for (const [date, cell] of Object.entries(examples)) expect(validDashboardCell(cell), date).toBe(true);
  expect(validDashboardCell({ ...partial, ...zero, state: 'not_applicable' })).toBe(true);
  expect(validDashboardCell(partial)).toBe(true);
  for (const bad of [{ due: -1 }, { completedDue: 2 }, { completedYear: 28 }, { expectedYear: 129 },
    { completedDue: 0.5 }, { rate: 1 }, { due: 0, completedDue: 0, rate: 0 }]) {
    expect(validDashboardCell({ ...partial, ...bad })).toBe(false);
  }
  expectTypeOf<typeof mobile>().not.toMatchTypeOf<{ period: 'Annual' }>();
  expectTypeOf<typeof leakage>().not.toMatchTypeOf<{ period: 'January' }>();
});

it('represents company fallback, one mobile credit and separate leakage inside combined gas', () => {
  for (const category of ['Electricity', 'Natural Gas', 'Water'] as const) {
    const fallback: DashboardObligation = { ...company, kind: 'location_month', category, period: 'January' };
    expect(fallback.locationId).toBeNull();
  }
  const mobileExample = { packageMonths: [mobile.period, mobile.period, null],
    cell: { ...annual, displayCategory: 'Mobile Combustion', expectedYear: 12 } satisfies DashboardCell };
  expect(validDashboardCell(mobileExample.cell)).toBe(true);
  const gas: DashboardCell = { ...partial, displayCategory: 'Natural Gas', due: 13, completedDue: 12,
    completedYear: 12, expectedYear: 13, rate: 12 / 13 };
  expect(validDashboardCell(gas)).toBe(true);
  expect(leakage.activityType).toBe('gas_network_leakage');
});

it('records annual evidence examples without multiplying repeated approved credits', () => {
  const missing: DashboardCell = { ...annual, completedDue: 0, completedYear: 0, state: 'missing', rate: 0 };
  for (const displayCategory of ['Fuel', 'Refrigerants', 'Fire Suppression'] as const) {
    const repeated = { entries: ['approved', 'locked'], beforeYearEnd: { ...annual, displayCategory },
      afterYearEnd: { ...annual, displayCategory, state: 'complete' } as const };
    expect(validDashboardCell(repeated.beforeYearEnd) && validDashboardCell(repeated.afterYearEnd)).toBe(true);
  }
  const examples = [
    { status: 'approved', capacity: 0, refill: 0, evidence: false, cell: annual },
    { status: 'approved', capacity: 0, refill: 2, evidence: false, cell: missing },
    { status: 'locked', capacity: 0, refill: 2, evidence: true, cell: annual },
    { status: 'pending', capacity: 0, refill: 0, evidence: true, cell: missing },
  ];
  for (const { cell } of examples) expect(validDashboardCell({ ...cell, displayCategory: 'Refrigerants' })).toBe(true);
  expect(examples.map(e => e.cell.completedDue)).toEqual([1, 0, 1, 0]);
});

it('counts the parent and child once across a nested group and preserves an empty selection', () => {
  const child: DashboardCell = { ...annual, displayCategory: 'Mobile Combustion', expectedYear: 12,
    due: 3, rate: 1 / 3, state: 'incomplete' };
  const weighted = { completedDue: 2, due: 4, rate: 0.5, completedYear: 2, expectedYear: 13 };
  const branch: DashboardResponse = {
    context: { year: 2026, subsidiaryId: 'a' },
    data: { ...empty.data, asOf: '2026-04-15', totals: weighted, rows: [
      { rowKind: 'group', rowId: 'a', name: 'Parent', parentId: null, cells: [annual, child], totals: weighted },
      { rowKind: 'company', rowId: 'a', name: 'Parent', parentId: null, cells: [annual], totals: annual },
      { rowKind: 'group', rowId: 'b', name: 'Branch', parentId: 'a', cells: [child], totals: child },
      { rowKind: 'company', rowId: 'c', name: 'Child', parentId: 'b', cells: [child], totals: child },
    ] },
  };
  const own = branch.data.rows.filter(row => row.rowKind === 'company');
  expect(own.reduce((sum, row) => sum + row.totals.due, 0)).toBe(4);
  expect(branch.data.totals.rate).toBe(0.5);
  const central: DashboardResponse = { context: { year: 2026, category: 'Mobile Combustion' },
    data: { ...branch.data, rows: [own[1]], totals: child } };
  expect(central.data.rows.flatMap(row => row.cells.map(cell => cell.displayCategory))).toEqual(['Mobile Combustion']);
  const inaccessible: DashboardResponse = { ...empty, context: { year: 2026, subsidiaryId: 'hidden' } };
  expect(inaccessible.data.rows).toEqual([]);
});

it('keeps ordered real targets, pending periods and continuation through JSON', () => {
  const site = { ...company, subsidiaryId: 'c', subsidiaryName: 'Child', kind: 'location_month',
    category: 'Electricity', locationId: 's', locationName: 'Closed site', entry: 'reopen_required' } as const;
  const page: DashboardDetailResponse = {
    context: { year: 2026, category: 'Electricity' },
    data: { reportingYear: 2026, rowKind: 'group', rowId: 'a', displayCategory: 'Electricity',
      missing: [{ ...site, period: 'January' }, { ...site, period: 'March' }],
      pending: [{ ...site, period: 'February', entry: 'read_only' }], nextCursor: 'page/2+' },
  };
  const decoded: DashboardDetailResponse = JSON.parse(JSON.stringify(page));
  expect(decoded).toEqual(page);
  expect(decoded.data.missing.map(item => item.period)).toEqual(['January', 'March']);
  expect(decoded.data.pending.map(item => item.period)).toEqual(['February']);
  const auditor: DashboardDetailResponse = { ...page, data: { ...page.data,
    missing: page.data.missing.map(item => ({ ...item, entry: 'read_only' })) } };
  expect([...auditor.data.missing, ...auditor.data.pending].every(item => item.entry === 'read_only')).toBe(true);
});
