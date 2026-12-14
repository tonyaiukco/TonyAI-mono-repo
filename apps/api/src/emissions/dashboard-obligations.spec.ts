import { outstanding } from './dashboard-details';
import { DashboardClock, evaluateCell } from './dashboard-evaluation';
import { indexDashboardRecords, type DashboardRecord } from './dashboard-credit';
import { expect, it, vi } from 'vitest';
import { generateObligations, readDashboardDeclaration, type DashboardDeclaration } from './dashboard-obligations';

const company = { id: 'a', name: 'Plant' };
const own = { subsidiaryId: 'a', location: null, locationId: null, firstMonth: 1, lastMonth: 12, waterSelected: true };
const site = (locationId: string, month?: string | null) => ({
  ...own, locationId, waterSelected: null, location: { name: locationId,
    retiredAt: month === undefined ? null : new Date('2026-02-01'), lastOperatingMonth: month ? new Date(month + '-01') : null },
});
const policy = { subsidiaryId: 'a', category: 'Electricity', level: 'sites' };
const cell = { subsidiaryId: 'a', category: 'Electricity', locationId: null, applicability: 'included' };
const base: NonNullable<DashboardDeclaration> & { policies: typeof policy[] } = {
  reportingYear: 2025, closedCompanies: new Set(), inactiveSites: new Set(), entities: [own, site('s'), site('t')], cells: [cell], policies: [policy], sources: [],
};
const read = (change: Partial<typeof base>) => generateObligations({ ...base, ...change }, company, ['Electricity'], true).obligations;

it('uses company overrides, mapped sources and undetermined legacy cells', () => {
  const sources = [{ ...cell, mapping: 'mapped' }];
  expect(read({ cells: [], sources })).toHaveLength(24);
  expect(read({ cells: [{ ...cell, locationId: 's' }] })).toHaveLength(24);
  expect(read({ cells: [], sources: [{ ...sources[0], mapping: 'unsupported' }] })).toHaveLength(0);
  for (const applicability of ['undetermined', 'excluded']) {
    expect(read({ cells: [{ ...cell, applicability }], sources })).toHaveLength(0);
  }
  expect(read({ policies: [] })).toHaveLength(24);
  expect(read({ entities: [own] })).toHaveLength(12);
  expect(read({ entities: [{ ...site('s'), firstMonth: 7 }, { ...site('t'), lastMonth: 2 }] })).toHaveLength(8);
});

it('uses the declared months regardless of creation or declaration timestamps', () => {
  const late = { ...site('s'), createdAt: new Date('2025-10-01') };
  expect(read({ entities: [own, late, site('t')] })).toHaveLength(24);
  const policies = [{ ...policy, level: 'company' }];
  const rows = read({ policies, entities: [own, { ...site('s'), firstMonth: 7 }] });
  expect(rows).toHaveLength(6);
  expect(rows.every(r => r.target.locationId === 's')).toBe(true);
  expect(read({ policies, entities: [{ ...own, firstMonth: 7 }] }).map(r => r.target.period))
    .toEqual(['July', 'August', 'September', 'October', 'November', 'December']);
});

it('clips inclusively and retains unconfirmed sites for the declared year only', () => {
  const entities = [own, site('s', '2025-03'), site('t', null), site('old', '2024-12'), site('later', '2026-01')];
  const result = generateObligations({ ...base, entities }, company, ['Electricity', 'Water'], true, true);
  expect(result.obligations).toHaveLength(2 * (3 + 12 + 12));
  expect(read({ entities }).filter(r => r.target.locationId === 't').every(r => r.target.entry === 'read_only')).toBe(true);
  expect([...result.unconfirmed.keys()]).toEqual(['t']);
  expect(result.obligations.every(r => r.target.entry === 'reopen_required')).toBe(true);
  expect(read({ entities: [own, site('old', '2024-12')] })).toHaveLength(0);
  expect(generateObligations(null, company, ['Electricity'], true).unconfirmed.size).toBe(0);
});

it('requires explicit Water inclusion and chooses the fallback before clipping', () => {
  const water = (entities: typeof base.entities) => generateObligations({ ...base, entities }, company, ['Water'], false).obligations;
  for (const waterSelected of [false, null]) expect(water([{ ...own, waterSelected }, site('s')])).toHaveLength(0);
  expect(water([{ ...own, firstMonth: 7 }])).toHaveLength(6);
  expect(water([own, { ...site('s'), firstMonth: 7 }, site('t', '2025-02')])).toHaveLength(8);
  expect(water([own, site('s', '2024-12')])).toHaveLength(0);
  expect(generateObligations(null, company, ['Electricity', 'Water'], true).obligations).toEqual([]);
});

const record: DashboardRecord = {
  id: 'r', category: 'Electricity', subsidiaryId: 'a', reportingYear: 2025, locationId: 's',
  reportingPeriod: 'monthly', periodValue: 'July', activityType: null, activityValue: 5, parameters: null,
  status: 'approved', _count: { evidenceLinks: 1 },
};

it('never transfers credit between sites, companies or levels or outside declared months', () => {
  const bySite = read({});
  const byCompany = read({ policies: [{ ...policy, level: 'company' }], entities: [{ ...own, firstMonth: 7 }] });
  const match = indexDashboardRecords([record]);
  expect(bySite.filter(row => match(row).length).map(row => row.target.locationId)).toEqual(['s']);
  expect(byCompany.flatMap(match)).toEqual([]);
  const companyMatch = indexDashboardRecords([{ ...record, locationId: null }]);
  expect(bySite.flatMap(companyMatch)).toEqual([]);
  expect(byCompany.flatMap(companyMatch)).toHaveLength(1);
  for (const change of [{ periodValue: 'June' }, { reportingYear: 2024 }, { subsidiaryId: 'b' }, { category: 'Water' }]) {
    expect(byCompany.flatMap(indexDashboardRecords([{ ...record, locationId: null, ...change }]))).toEqual([]);
  }
  expect(read({ entities: [own, site('s', '2025-03')] }).flatMap(match)).toEqual([]);
});

it.each(['Electricity', 'Natural Gas', 'Water', 'Mobile Combustion'] as const)(
  'keeps %s monthly even when the declaration or activity has a different cadence', category => {
    for (const reportingPeriod of ['quarterly', 'annual']) {
      const declaration = { ...base, cells: [{ ...cell, category }], policies: [{ ...policy, category, reportingPeriod }] };
      const rows = generateObligations(declaration, company, [category], true).obligations;
      expect(rows).toHaveLength(category === 'Mobile Combustion' ? 12 : 24);
      const periodValue = reportingPeriod === 'quarterly' ? 'Q3' : 'Annual';
      expect(rows.flatMap(indexDashboardRecords([{ ...record, category, reportingPeriod, periodValue }]))).toEqual([]);
      expect(rows.flatMap(indexDashboardRecords([{ ...record, category }]))).toHaveLength(1);
    }
  });

it('gives excluded categories and undeclared years no denominator', () => {
  for (const rows of [read({ cells: [{ ...cell, applicability: 'excluded' }] }),
    generateObligations(null, company, ['Electricity'], true).obligations]) {
    expect(evaluateCell('Electricity', 2025, '2026-02-01', rows, indexDashboardRecords([record])))
      .toMatchObject({ state: 'not_applicable', rate: null, expectedYear: 0 });
  }
});

it.each(['Fuel', 'Refrigerants', 'Fire Suppression', 'Fugitive Gas', 'Mobile Combustion'] as const)(
  'matches %s by entity and cadence and counts repeated candidates once', category => {
    const declaration = { ...base, policies: [{ ...policy, category }], cells: [{ ...cell, category }] };
    const display = category === 'Fugitive Gas' ? 'Natural Gas' : category;
    const mobile = category === 'Mobile Combustion';
    const targets = generateObligations(declaration, company, [category], true).obligations;
    const count = (rows: DashboardRecord[], date = '2025-01-01') =>
      evaluateCell(display, 2025, date, targets, indexDashboardRecords(rows));
    const monthly = { ...record, category };
    const annual = { ...monthly, reportingPeriod: 'annual', periodValue: 'Annual' };
    expect(count([])).toMatchObject({ expectedYear: mobile ? 12 : 1, due: mobile ? 0 : 1, state: 'missing' });
    expect(count([annual, { ...annual, id: 'r2' }]).completedYear).toBe(mobile ? 0 : 1);
    expect(count([monthly, { ...monthly, id: 'r2' }, { ...monthly, periodValue: 'August' }]).completedYear).toBe(mobile ? 2 : 1);
    expect(count([{ ...monthly, periodValue: 'unknown' }]).completedYear).toBe(0);
    expect(count([{ ...monthly, reportingPeriod: 'quarterly', periodValue: 'Q3' }]).completedYear).toBe(mobile ? 0 : 1);
    expect(targets.every(r => r.target.locationId === null)).toBe(true);
    expect(count([monthly, { ...monthly, locationId: 't' }, { ...monthly, locationId: null }]).completedYear).toBe(1);
    for (const change of [{ subsidiaryId: 'b' }, { reportingYear: 2024 }, { category: 'Water' }]) {
      expect(count([{ ...monthly, ...change }]).completedYear).toBe(0);
    }
    const both = [annual, { ...annual, locationId: 't' }];
    if (!mobile) {
      expect(count(both, '2025-12-31').state).toBe('current');
      expect(count(both, '2026-01-01').state).toBe('complete');
    }
  });

it('changes the calendar at Istanbul midnight, independent of the host', () => {
  const clock = new DashboardClock();
  for (const [before, after] of [['2025-12-14', '2025-12-15'], ['2025-12-30', '2025-12-31'], ['2025-12-31', '2026-01-01']]) {
    expect(clock.today(new Date(before + 'T20:59:59.999Z'))).toBe(before);
    expect(clock.today(new Date(before + 'T21:00:00Z'))).toBe(after);
  }
});

it('separates early credit, due periods, December grace and annual completion', () => {
  const rows = read({ entities: Array.from({ length: 13 }, (_, i) => site(String(i))) });
  const records = rows.map(({ target }) => ({ ...record, locationId: target.locationId, periodValue: target.period }));
  function check(asOf: string, months: number, extra: DashboardRecord[] = []) {
    const included = records.filter((_, i) => i % 12 < months);
    return evaluateCell('Electricity', 2025, asOf, rows, indexDashboardRecords([...included, ...extra]));
  }
  expect(check('2025-01-01', 0)).toMatchObject({ state: 'missing', due: 0, rate: null });
  expect(check('2025-01-01', 1)).toMatchObject({ state: 'current', due: 0, rate: null });
  expect(evaluateCell('Electricity', 2025, '2025-03-10', rows.slice(0, 12), indexDashboardRecords([records[1]])))
    .toMatchObject({ state: 'missing', due: 1, completedYear: 1, completedDue: 0 });
  expect(check('2025-12-14', 0, [records[0], records[0]])).toMatchObject({
    state: 'incomplete', due: 130, completedDue: 1, rate: 1 / 130, expectedYear: 156,
  });
  expect(check('2025-12-14', 10)).toMatchObject({ state: 'current', due: 130, completedDue: 130 });
  expect(check('2025-12-15', 10).state).toBe('incomplete');
  expect(check('2025-12-15', 11).state).toBe('current');
  expect(check('2025-12-31', 12).state).toBe('current');
  expect(check('2026-01-01', 12).state).toBe('complete');
  expect(check('2026-01-01', 11).state).toBe('current');
  expect(check('2026-01-14', 11).state).toBe('current');
  expect(check('2026-01-15', 11).state).toBe('incomplete');
});

it('keeps uncovered annual leakage in a cell with fully covered consumption', () => {
  const categories = ['Natural Gas', 'Fugitive Gas'] as const;
  const declaration = { ...base, entities: [own], policies: categories.map(category => ({ ...policy, category, level: 'company' })),
    cells: categories.map(category => ({ ...cell, category })) };
  const rows = generateObligations(declaration, company, categories, true).obligations;
  const gas = rows.filter(r => r.target.category === 'Natural Gas').map(({ target }) => ({
    ...record, category: 'Natural Gas', locationId: null, periodValue: target.period,
  }));
  expect(evaluateCell('Natural Gas', 2025, '2026-01-15', rows, indexDashboardRecords(gas))).toEqual({
    displayCategory: 'Natural Gas', completedDue: 12, due: 13, completedYear: 12, expectedYear: 13,
    rate: 12 / 13, state: 'incomplete',
  });
  expect(rows.at(-1)?.target).toMatchObject({ category: 'Fugitive Gas', activityType: 'gas_network_leakage', period: 'Annual' });
});

it('chooses credit before pending, then one due gap with only its own metadata', () => {
  const row = read({})[0];
  const draft = { ...record, status: 'draft' as const, id: 'a' };
  const waiting = { ...record, status: 'submitted' as const, id: 'pending' };
  const missing = { ...record, _count: { evidenceLinks: 0 } };
  const resolve = (rows: DashboardRecord[], date = '2025-02-15') => outstanding(row, rows, date, () => false);
  expect(resolve([], '2025-02-14')).toBeNull();
  expect(resolve([{ ...record, status: 'voided' }])?.item).not.toHaveProperty('recordId');
  for (const status of ['draft', 'rejected'] as const) {
    expect(resolve([{ ...record, status }])?.item).toMatchObject({ reason: status, recordId: 'r' });
  }
  expect(resolve([missing])?.item).toMatchObject({ reason: 'evidence_missing', recordId: 'r' });
  for (const status of ['submitted', 'under_review'] as const) {
    const pending = { ...waiting, status };
    expect(resolve([pending], '2025-01-01')).toMatchObject({ pending: true, item: { recordId: 'pending' } });
    expect(resolve([pending])?.item.reason).toBeUndefined();
    expect(resolve([{ ...missing, status }])?.item.reason).toBe('evidence_missing');
    for (const credit of ['approved', 'locked'] as const) expect(resolve([draft, pending, { ...record, status: credit }])).toBeNull();
  }
  expect(outstanding(row, [{ ...draft, activityType: 'unknown' }], '2025-02-15', () => true)?.item)
    .toMatchObject({ entry: 'read_only', activityType: null });
});

it('respects a linked monthly Fuel record lock on an annual target', () => {
  const declaration = { ...base, policies: [{ ...policy, category: 'Fuel' }], cells: [{ ...cell, category: 'Fuel' }] };
  const [fuel] = generateObligations(declaration, company, ['Fuel'], true).obligations;
  const draft = { ...record, category: 'Fuel', status: 'draft' as const };
  expect(outstanding(fuel, [draft], '2025-03-01', period => period === 'July')?.item.entry).toBe('read_only');
});

it('makes a locked quarter or year read-only for the corresponding site months', () => {
  const rows = read({});
  for (const [period, entry] of [['Q1', 'read_only'], ['Annual', 'read_only'], ['Q2', 'eligible']]) {
    expect(outstanding(rows[0], [], '2025-12-01', value => value === period)?.item.entry).toBe(entry);
  }
});

async function readSites(closures: { subsidiaryId: string | null; closedAt: Date }[], retiredAt: Date | null = null) {
  const tx = {
    boundaryDeclaration: { findUnique: vi.fn().mockResolvedValue({ ...base, entities: [own] }) },
    reportingYearClosure: { findMany: vi.fn().mockResolvedValue(closures) },
    location: { findMany: vi.fn().mockResolvedValue([1, 2, 3].map(day => ({
      id: String(day), subsidiaryId: 'a', name: 'Site ' + day, createdAt: new Date(Date.UTC(2026, 2, day)),
      retiredAt, lastOperatingMonth: null,
    }))) },
  };
  const declaration = await readDashboardDeclaration(tx as unknown as Parameters<typeof readDashboardDeclaration>[0], 'org', 2025, ['a']);
  expect(tx.reportingYearClosure.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { organisationId: 'org', reportingYear: 2025, reopenedAt: null,
      OR: [{ subsidiaryId: null }, { subsidiaryId: { in: ['a'] } }] },
  }));
  return generateObligations(declaration, company, ['Electricity'], true);
}

it.each([null, 'a'])('uses the earliest active closure (%s), including sites created exactly at the cutoff', async scope => {
  const later = { subsidiaryId: scope === null ? 'a' : null, closedAt: new Date('2026-03-03') };
  const first = { subsidiaryId: scope, closedAt: new Date('2026-03-02') };
  for (const closures of [[later, first], [first, later]]) {
    const { obligations } = await readSites(closures);
    expect(obligations).toHaveLength(24);
    expect(new Set(obligations.map(row => row.target.locationId))).toEqual(new Set(['1', '2']));
  }
  expect((await readSites([])).obligations).toHaveLength(36);
});

it('reports legacy sites when they are the only sites without generating a company fallback', async () => {
  const result = await readSites([], new Date('2024-11-01'));
  expect(result.obligations).toEqual([]);
  expect([...result.unconfirmed.keys()]).toEqual(['1', '2', '3']);
});

it('explains missing site and company months but never requests monthly input for an annual obligation', () => {
  const gap = (row: ReturnType<typeof read>[number]) => outstanding(row, [], '2026-02-01', () => false)?.item;
  expect(gap(read({})[0])).toMatchObject({ requiredInput: 'site_month', locationId: 's' });
  expect(gap(read({ entities: [own] })[0])).toMatchObject({ requiredInput: 'month', locationId: null });
  const fuel = generateObligations({ ...base, cells: [{ ...cell, category: 'Fuel' }] }, company, ['Fuel'], true);
  expect(gap(fuel.obligations[0])).not.toHaveProperty('requiredInput');
});

it('keeps a legacy warning when all other sites closed before the year', () => {
  const legacy = site('legacy', null);
  legacy.location.retiredAt = new Date('2024-11-01');
  const result = generateObligations({ ...base, inactiveSites: new Set(['legacy']),
    entities: [own, legacy, site('confirmed', '2024-12')] }, company, ['Electricity'], true);
  expect(result.obligations).toEqual([]);
  expect([...result.unconfirmed.keys()]).toEqual(['legacy']);
});
