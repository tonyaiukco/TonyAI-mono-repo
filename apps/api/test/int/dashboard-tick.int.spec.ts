import { MONTH_NAMES } from '@tonyai/shared-types';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { DashboardClock } from '../../src/emissions/dashboard-evaluation';
import { DashboardService } from '../../src/emissions/dashboard.service';
import { declareEntryCategories } from './entry-declaration-fixture';
import { startHttpApp } from './http-app';
import { attachEvidence, connect, connectOwner, createRecord, createTenant } from './db';

it('counts all thirteen physical sites after a company tick and credits only the evidenced site-month', async () => {
  const http = await startHttpApp();
  const clock = vi.spyOn(http.app.get(DashboardClock), 'today').mockReturnValue('2025-12-14');
  const db = connectOwner();
  const tenant = await createTenant();
  const { subsidiaryId, users } = tenant;
  try {
    const sites = await db.location.createManyAndReturn({
      data: Array.from({ length: 13 }, (_, i) => ({ name: 'Site ' + i, subsidiaryId, geographyCode: 'UK',
        createdAt: new Date('2025-01-01') })),
    });
    const category = 'Electricity';
    const tick = await http.call(users.masterkey.id, 'PUT', '/boundary-declarations/2025/cells',
      { subsidiaryId, locationId: null, category, applicability: 'included' });
    expect(tick.status, tick.text).toBe(200);
    expect(await db.boundaryDeclarationEntity.count({ where: { subsidiaryId, locationId: { not: null } } })).toBe(0);
    const row = await createRecord(db, tenant, { category, reportingYear: 2025, locationId: sites[0].id,
      periodValue: 'January', status: 'approved', activityValue: 10 });
    const unattributed = await createRecord(db, tenant, { category, reportingYear: 2025, status: 'approved',
      periodValue: 'January', locationId: null });
    const quarter = await createRecord(db, tenant, { category, reportingYear: 2025, status: 'approved',
      locationId: sites[1].id, reportingPeriod: 'quarterly', periodValue: 'Q1' });
    await attachEvidence(db, tenant, [row.id, unattributed.id, quarter.id]);
    const path = '/emissions/context/dashboard-completeness?year=2025&category=Electricity&subsidiaryId=' + subsidiaryId;
    const expected = { state: 'incomplete', due: 130, completedDue: 1, expectedYear: 156, rate: 1 / 130 };
    for (const reportingPeriod of ['monthly', 'quarterly', 'annual'] as const) {
      await db.boundaryDeclarationPolicy.updateMany({ where: { subsidiaryId, category }, data: { reportingPeriod } });
      const response = await http.call(users.masterkey.id, 'GET', path);
      expect(response.status, response.text).toBe(200);
      expect(response.json.data.rows.find((r: { rowKind: string }) => r.rowKind === 'company').cells[0]).toMatchObject(expected);
    }
    const details = await http.call(users.masterkey.id, 'GET',
      '/emissions/context/dashboard-completeness/details?year=2025&rowKind=company&rowId=' + subsidiaryId + '&displayCategory=Electricity');
    expect(details.status, details.text).toBe(200);
    expect(details.json.data.missing).toContainEqual(expect.objectContaining({
      locationId: sites[1].id, period: 'January', reason: 'no_record', requiredInput: 'site_month',
    }));
  } finally {
    clock.mockRestore();
    await tenant.cleanup();
    await db.$disconnect();
    await http.close();
  }
}, 90000);

it('keeps inherited sites added after year end in open years and respects explicit windows', async () => {
  const tenant = await createTenant();
  const owner = connectOwner();
  const runtime = connect();
  const { subsidiaryId, organisationId, users } = tenant;
  try {
    const service = new DashboardService(runtime, { today: () => '2026-01-15' });
    await declareEntryCategories(owner, tenant, [2025], ['Electricity']);
    const declaration = await owner.boundaryDeclaration.findFirstOrThrow({ where: { organisationId, reportingYear: 2025 } });
    const key = { declarationId: declaration.id, organisationId, subsidiaryId };
    const site = (name: string, createdAt: string) => ({
      id: randomUUID(), name, geographyCode: 'UK', subsidiaryId, createdAt: new Date(createdAt),
    });
    const last = site('Last second of 2025', '2025-12-31T20:59:59Z');
    const future = site('First second of 2026', '2025-12-31T21:00:00Z');
    const historic = site('Historic declaration', '2026-02-01');
    const retired = { ...site('Already retired', '2024-01-01'), retiredAt: new Date('2024-12-31T20:59:59Z') };
    await owner.location.createMany({ data: [last, future, historic, retired] });
    await owner.boundaryDeclarationEntity.create({ data: {
      ...key, locationId: historic.id, locationKey: historic.id, firstMonth: 7, lastMonth: 12,
    } });
    const context = { subsidiaryId, year: 2025, category: 'Electricity' } as const;
    const { summary } = await service.read(users.masterkey, context);
    expect(summary.totals).toMatchObject({ expectedYear: 30, due: 30 });
    expect(summary.unconfirmedLocations).toEqual([]);
    const { details } = await service.read(users.masterkey, context,
      { rowId: subsidiaryId, rowKind: 'company', displayCategory: context.category });
    expect(details!.missing.filter(r => r.locationId === last.id)).toHaveLength(12);
    expect(details!.missing.filter(r => r.locationId === historic.id).map(r => r.period))
      .toEqual(['July', 'August', 'September', 'October', 'November', 'December']);
    expect(details!.missing.filter(r => r.locationId === future.id)).toHaveLength(12);
    expect(details!.missing).toHaveLength(30);
  } finally {
    await tenant.cleanup();
    await Promise.all([owner.$disconnect(), runtime.$disconnect()]);
  }
});

it('counts only included Natural Gas sites in the denominator and gaps', async () => {
  const tenant = await createTenant();
  const owner = connectOwner();
  const runtime = connect();
  const { subsidiaryId, organisationId, users } = tenant;
  try {
    const service = new DashboardService(runtime, { today: () => '2026-01-15' });
    const category = 'Natural Gas';
    await declareEntryCategories(owner, tenant, [2025], [category]);
    const declaration = await owner.boundaryDeclaration.findFirstOrThrow({ where: { organisationId, reportingYear: 2025 } });
    const key = { declarationId: declaration.id, organisationId, subsidiaryId };
    const sites = ['Included', 'Excluded'].map(name => ({
      id: randomUUID(), name, subsidiaryId, geographyCode: 'UK', createdAt: new Date('2025-01-01'),
    }));
    await owner.location.createMany({ data: sites });
    const entities = sites.map(s => ({ ...key, locationKey: s.id, locationId: s.id }));
    await owner.boundaryDeclarationEntity.createMany({ data: entities.map(e => ({ ...e, firstMonth: 1, lastMonth: 12 })) });
    await owner.boundaryDeclarationCell.createMany({ data: [
      { ...entities[0], category, applicability: 'included' },
      { ...entities[1], category, applicability: 'excluded', reason: 'No gas supply' },
    ] });
    const context = { subsidiaryId, year: 2025, category } as const;
    const { summary } = await service.read(users.masterkey, context);
    expect(summary.totals).toMatchObject({ expectedYear: 12, due: 12 });
    const { details } = await service.read(users.masterkey, context,
      { rowId: subsidiaryId, rowKind: 'company', displayCategory: category });
    expect(details!.missing).toHaveLength(12);
    expect(details!.missing.every(row => row.locationId === sites[0].id)).toBe(true);
  } finally {
    await tenant.cleanup();
    await Promise.all([owner.$disconnect(), runtime.$disconnect()]);
  }
});

it('ranks annual Fuel candidates only after restricting credits to the declared July–December window', async () => {
  const tenant = await createTenant();
  const owner = connectOwner();
  const runtime = connect();
  const { subsidiaryId, users } = tenant;
  try {
    const service = new DashboardService(runtime, { today: () => '2026-01-15' });
    const category = 'Fuel';
    await declareEntryCategories(owner, tenant, [2025], [category]);
    await owner.boundaryDeclarationEntity.updateMany({ where: { subsidiaryId, locationId: null }, data: { firstMonth: 7 } });
    const [draftId, approvedId, pendingId] = [randomUUID(), randomUUID(), randomUUID()].sort();
    const fuel = { category, reportingYear: 2025, activityType: 'diesel', activityUnit: 'litres', reportingPeriod: 'quarterly' };
    await createRecord(owner, tenant, { ...fuel, id: approvedId, periodValue: 'Q1', status: 'approved' });
    await createRecord(owner, tenant, { ...fuel, id: draftId, periodValue: 'Q3' });
    await attachEvidence(owner, tenant, [approvedId, draftId]);
    const context = { subsidiaryId, year: 2025, category } as const;
    const selection = { rowId: subsidiaryId, rowKind: 'company', displayCategory: category } as const;
    const { summary } = await service.read(users.masterkey, context);
    expect(summary.totals).toMatchObject({ expectedYear: 1, completedYear: 0, due: 1, completedDue: 0 });
    const gaps = async () => (await service.read(users.masterkey, context, selection)).details!;
    expect(await gaps()).toMatchObject({ pending: [], missing: [{ period: 'Annual', reason: 'draft', recordId: draftId }] });
    await createRecord(owner, tenant, { ...fuel, id: pendingId, periodValue: 'Q4', status: 'submitted' });
    expect(await gaps()).toMatchObject({ pending: [{ period: 'Annual', recordId: pendingId }], missing: [] });
  } finally {
    await tenant.cleanup();
    await Promise.all([owner.$disconnect(), runtime.$disconnect()]);
  }
});

it('credits a historic company tick at both physical sites and preserves it after closure', async () => {
  const http = await startHttpApp();
  const clock = vi.spyOn(http.app.get(DashboardClock), 'today').mockReturnValue('2026-12-14');
  const db = connectOwner();
  const tenant = await createTenant();
  const { subsidiaryId, organisationId, users } = tenant;
  const admin = users.masterkey.id;
  try {
    const sites = await db.location.createManyAndReturn({ data: [1, 2].map(i => ({
      name: 'Historic ' + i, subsidiaryId, geographyCode: 'UK', createdAt: new Date('2026-03-01'),
    })) });
    const category = 'Electricity';
    const tick = await http.call(admin, 'PUT', '/boundary-declarations/2025/cells',
      { subsidiaryId, locationId: null, category, applicability: 'included' });
    expect(tick.status, tick.text).toBe(200);
    const path = '/emissions/context/dashboard-completeness';
    const details = async () => (await http.call(admin, 'GET',
      path + '/details?year=2025&rowKind=company&rowId=' + subsidiaryId + '&displayCategory=Electricity')).json.data;
    const cell = async () => {
      const response = await http.call(admin, 'GET', path + '?year=2025&category=Electricity&subsidiaryId=' + subsidiaryId);
      expect(response.status, response.text).toBe(200);
      return response.json.data.rows.find((row: { rowKind: string }) => row.rowKind === 'company').cells[0];
    };
    const missing = (await details()).missing;
    expect(missing).toHaveLength(24);
    for (const site of sites) {
      expect(missing.filter((item: { locationId: string }) => item.locationId === site.id))
        .toEqual(MONTH_NAMES.map(period => expect.objectContaining({ period, requiredInput: 'site_month' })));
    }
    const ids: string[] = [];
    for (const { id: locationId } of sites) for (const periodValue of MONTH_NAMES) {
      const record = await createRecord(db, tenant, { category, reportingYear: 2025, locationId,
        periodValue, status: 'approved', activityValue: 10 });
      ids.push(record.id);
    }
    await attachEvidence(db, tenant, ids);
    const complete = await cell();
    expect(complete).toMatchObject({ expectedYear: 24, completedYear: 24, due: 24, completedDue: 24, state: 'complete' });
    expect(await details()).toMatchObject({ missing: [], pending: [] });
    await db.reportingYearClosure.create({ data: { organisationId, reportingYear: 2025, scope: 'organisation',
      closedAt: new Date('2026-04-01'), closedBy: admin, openKey: organisationId + ':2025:organisation' } });
    const added = await http.call(admin, 'POST', '/locations', { subsidiaryId, name: 'After closure', locationType: 'office' });
    expect(added.status, added.text).toBe(201);
    expect(await cell()).toEqual(complete);
    expect((await details()).missing).toEqual([]);
  } finally {
    clock.mockRestore();
    await tenant.cleanup();
    await db.$disconnect();
    await http.close();
  }
}, 90000);
