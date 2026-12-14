import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { dashboardObligationKey, validDashboardDetails, validDashboardSummary, type DashboardObligation } from '@tonyai/shared-types';
import { declareFuelBatchStep } from '../../src/activity-records/lifecycle-lock';
import { DashboardClock } from '../../src/emissions/dashboard-evaluation';
import { startHttpApp, type HttpApp } from './http-app';
import { addMember, attachEvidence, connectOwner, createRecord, createTenant, recordInput, type Tenant } from './db';
import { declareEntryCategories } from './entry-declaration-fixture';

let http: HttpApp;
let db: ReturnType<typeof connectOwner>;
let tenant: Tenant;
let foreign: Tenant;
let id: string;
let admin: string;
const path = '/emissions/context/dashboard-completeness';
const summary = path + '?year=2025';
const details = (rowId: string, category = 'Electricity') =>
  path + '/details?year=2025&rowKind=company&rowId=' + rowId + '&displayCategory=' + encodeURIComponent(category);
let today = '2025-12-14';

beforeAll(async () => {
  http = await startHttpApp();
  vi.spyOn(http.app.get(DashboardClock), 'today').mockImplementation(() => today);
  db = connectOwner();
  tenant = await createTenant('UK', { siblingCompanies: true });
  foreign = await createTenant();
  id = tenant.subsidiaryId;
  admin = tenant.users.masterkey.id;
  await declareEntryCategories(db, tenant, [2025]);
}, 90000);

afterAll(async () => {
  vi.restoreAllMocks();
  await foreign?.cleanup();
  await tenant?.cleanup();
  await db?.$disconnect();
  await http?.close();
});

it('validates both reads with the global pipe and echoes only the context', async () => {
  for (const route of [summary, details(id)]) {
    expect((await fetch(http.base + route)).status).toBe(401);
    for (const invalid of [route.replace('year=2025', ''), route.replace('2025', '1999'), route.replace('2025', '2101'),
      route + '&year=2025', route + '&clock=2026-01-01', route + '&scope=1&scope=2', route + '&category=Water&scope=2']) {
      expect((await http.call(admin, 'GET', invalid)).status, invalid).toBe(400);
    }
    const response = await http.call(admin, 'GET', route + '&category=Electricity&scope=2&subsidiaryId=' + id);
    expect(response.status, response.text).toBe(200);
    expect(response.json.context).toEqual({ year: 2025, subsidiaryId: id, category: 'Electricity', scope: 2 });
  }
  for (const route of [details('bad'), details(id, 'Waste'), details(id) + '&rowKind=group', details(id) + '&category=Water']) {
    expect((await http.call(admin, 'GET', route)).status).toBe(400);
  }
});

it('does not disclose an unknown, foreign or inaccessible selection', async () => {
  const user = tenant.users.superAdmin.id;
  for (const other of [randomUUID(), foreign.subsidiaryId, tenant.otherSubsidiaryId]) {
    const a = await http.call(user, 'GET', summary + '&subsidiaryId=' + other);
    expect(a.json.data).toMatchObject({ rows: [], unconfirmedLocations: [], totals: { expectedYear: 0, rate: null } });
    const b = await http.call(user, 'GET', details(other));
    expect(b.json.data).toEqual({ reportingYear: 2025, rowId: other, rowKind: 'company', displayCategory: 'Electricity',
      missing: [], pending: [], nextCursor: null });
  }
});

// reads 13 sites under one snapshot and pages 129 distinct outstanding keys.
async function pageSites() {
  const organisationId = tenant.organisationId;
  const declaration = await db.boundaryDeclaration.findUniqueOrThrow({ where: { organisationId_reportingYear: { organisationId, reportingYear: 2025 } } });
  const key = { declarationId: declaration.id, subsidiaryId: id, organisationId };
  // Explicit site declarations also cover locations entered after the historic year.
  const sites = Array.from({ length: 13 }, (_, i) => ({ id: randomUUID(), name: 'Site ' + i, geographyCode: 'UK',
    subsidiaryId: id, createdAt: new Date(i === 0 ? '2025-01-01' : '2026-01-01') }));
  await db.subsidiary.update({ where: { id }, data: { trackingGranularity: 'location' } });
  await db.location.createMany({ data: sites });
  await db.boundaryDeclarationEntity.createMany({ data: sites.map(s => ({
    ...key, locationId: s.id, locationKey: s.id, firstMonth: 1, lastMonth: 12,
  })) });
  await createRecord(db, tenant, { reportingYear: 2025, locationId: sites[0].id, activityValue: 0, status: 'approved' });
  const auditor = tenant.users.auditor.id;
  const url = summary + '&category=Electricity&subsidiaryId=' + id;
  const first = await http.call(auditor, 'GET', url);
  expect(first.status, first.text).toBe(200);
  expect(validDashboardSummary(first.json.data, first.json.context)).toBe(true);
  expect(first.json.data.totals).toEqual({ expectedYear: 156, completedYear: 1, due: 130, completedDue: 1, rate: 1 / 130 });
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const response = await http.call(auditor, 'GET', details(id) + (cursor ? '&cursor=' + cursor : ''));
    const { context, data } = response.json;
    expect(validDashboardDetails(data, context, data)).toBe(true);
    expect(data.missing.length).toBeLessThanOrEqual(50);
    for (const item of data.missing as DashboardObligation[]) {
      expect(item.entry).toBe('read_only');
      const identity = dashboardObligationKey(item);
      expect(seen.has(identity)).toBe(false);
      seen.add(identity);
    }
    cursor = data.nextCursor;
    if (cursor) {
      const stale = await http.call(admin, 'GET', details(id) + '&cursor=' + cursor);
      expect(stale.status).toBe(400);
      expect(stale.json.code).toBe('dashboard_cursor_stale');
    }
  } while (cursor);
  expect(seen.size).toBe(129);
  expect((await http.call(auditor, 'GET', url)).json).toEqual(first.json);
  for (const display of ['Mobile Combustion', 'Fuel']) {
    const { json } = await http.call(admin, 'GET', details(id, display));
    expect(validDashboardDetails(json.data, json.context, json.data)).toBe(true);
    expect(json.data.missing).toHaveLength(display === 'Fuel' ? 1 : 10);
    for (const row of json.data.missing) expect(row).toMatchObject({ locationId: null, locationName: null });
  }
  today = '2025-12-15';
  expect((await http.call(auditor, 'GET', url)).json.data.totals.due).toBe(143);
}

// The dashboard counts all declared site months and accepts a true zero. The existing
// invoice views count contemporaneous sites and require a file. Reports assess a single tick.
async function checkExistingCoverage() {
  const query = '?year=2025&subsidiaryId=' + id;
  const selection = query + '&category=Electricity';
  const coverage = { required: 12, covered: 0, missingEvidenceRecords: 1 };
  const matrix = await http.call(admin, 'GET', '/emissions/context/tracking-matrix' + selection);
  expect(matrix.json.data.rows).toMatchObject([{ cells: [{ category: 'Electricity', status: 'incomplete', coverage }] }]);
  const invoices = await http.call(admin, 'GET', '/emissions/completeness' + query);
  expect(invoices.json.locationCount).toBe(1);
  expect(invoices.json.categories).toContainEqual(expect.objectContaining({ category: 'Electricity', status: 'incomplete', ...coverage }));
  const report = await http.call(admin, 'GET', '/reports/context/meta' + selection);
  expect(report.json.data.coverage).toMatchObject({ state: 'assessed', obligationCount: 1, satisfiedObligationCount: 1 });
}

// A materialised batch record is a company-month, even when the company has sites.
async function checkMobilePackage() {
  const { organisationId, subsidiaryId } = tenant;
  const source = 'petrol_ofisi';
  const account = await db.fuelAccount.create({ data: { organisationId, subsidiaryId, source, code: 'PO-1',
    name: 'Fleet', state: 'confirmed', confirmedBy: admin, confirmedAt: new Date(), createdBy: admin } });
  const category = 'Mobile Combustion';
  const batch = await db.fuelBatch.create({ data: { organisationId, subsidiaryId, source, category, fuelAccountId: account.id,
    invoiceRef: 'INV-1', sequence: 1, usage: 'on_road', createdBy: admin } });
  const record = await db.$transaction(async tx => {
    await declareFuelBatchStep(tx, batch.id);
    return tx.activityRecord.create({ data: recordInput(tenant, { category, activityType: 'on_road_diesel', activityUnit: 'litres',
      reportingYear: 2025, periodValue: 'March', fuelBatchId: batch.id, createdBy: admin }) });
  });
  await attachEvidence(db, tenant, [record.id]);
  await db.$transaction(async tx => {
    await declareFuelBatchStep(tx, batch.id);
    for (const status of ['submitted', 'approved'] as const) {
      await tx.activityRecord.update({ where: { id: record.id }, data: { status } });
      await tx.fuelBatch.update({ where: { id: batch.id }, data: status === 'submitted'
        ? { status, submittedAt: new Date(), submissionCount: 1 }
        : { status, reviewedAt: new Date(), reviewedBy: tenant.users.superAdmin.id } });
    }
  });
  const data = (await http.call(admin, 'GET', summary + '&category=Mobile%20Combustion&subsidiaryId=' + id)).json.data;
  expect(data.totals).toMatchObject({ expectedYear: 12, completedYear: 1, due: 11, completedDue: 1 });
  const gaps = (await http.call(admin, 'GET', details(id, category))).json.data.missing;
  expect(gaps).toHaveLength(10);
  expect(gaps).not.toContainEqual(expect.objectContaining({ period: 'March' }));
}

// keeps own ungranted and centrally assigned sources outside the company membership.
async function switchMembership() {
  const userId = tenant.users.standardUser.id;
  const organisationId = tenant.organisationId;
  await db.userSubsidiaryAccess.updateMany({ where: { userId, subsidiaryId: id }, data: { categories: ['Fuel', 'Natural Gas'] } });
  const leakage = await createRecord(db, tenant, { category: 'Fugitive Gas', activityUnit: 'standard_cubic_metres',
    reportingPeriod: 'annual', periodValue: 'Annual', reportingYear: 2025, status: 'submitted' });
  const gas = details(id, 'Natural Gas') + '&category=Natural%20Gas';
  const read = (url: string, membership = id) => http.call(userId, 'GET', url, undefined, membership);
  const own = await read(gas);
  expect(own.status, own.text).toBe(200);
  expect(own.text).not.toContain(leakage.id);
  expect(own.json.data.missing).toHaveLength(50);
  expect(own.json.data.nextCursor).toBeTruthy();
  expect((await read(summary + '&category=Natural%20Gas')).json.data.totals).toMatchObject({ due: 143, expectedYear: 156 });
  const combined = await http.call(admin, 'GET', gas);
  expect(combined.json.data.pending).toMatchObject([{ recordId: leakage.id, activityType: 'gas_network_leakage' }]);
  const narrow = await http.call(admin, 'GET', details(id, 'Natural Gas') + '&category=Fugitive%20Gas');
  expect(narrow.json.data.missing).toEqual([]);
  expect(narrow.json.data.pending).toHaveLength(1);
  await db.userSubsidiaryAccess.create({ data: { userId, subsidiaryId: id, organisationId,
    kind: 'central_reporter', role: 'standard_user', categories: ['Fuel', 'Fugitive Gas'] } });
  const central = await read(gas, 'central_reporter');
  expect(central.status, central.text).toBe(200);
  expect(central.json.data.pending).toMatchObject([{ recordId: leakage.id }]);
  expect(central.json.data.missing).toEqual([]);
  expect((await read(details(id, 'Fuel'))).json.data.missing).toEqual([]);
  expect((await read(details(id, 'Fuel'), 'central_reporter')).json.data.missing).toHaveLength(1);
  expect((await read(summary)).json.data.rows[0].cells.map((c: { displayCategory: string }) => c.displayCategory)).toEqual(['Natural Gas']);
  expect((await read(summary, 'central_reporter')).json.data.totals.expectedYear).toBe(2);
}

// keeps visible hierarchy totals weighted and hidden ancestors out of branch reads.
async function checkHierarchy() {
  const response = await http.call(admin, 'GET', summary + '&category=Electricity');
  const { data, context } = response.json;
  expect(validDashboardSummary(data, context)).toBe(true);
  expect(data.totals).toMatchObject({ completedDue: 1, due: 154, rate: 1 / 154 });
  const parent = data.rows.find((r: { rowKind: string }) => r.rowKind === 'group');
  expect(parent.totals).toEqual(data.totals);
  const own = await http.call(admin, 'GET', summary + '&category=Electricity&subsidiaryId=' + parent.rowId);
  expect(own.json.data.rows.map((row: { rowId: string }) => row.rowId)).toEqual([parent.rowId]);
  expect(own.json.data.totals.expectedYear).toBe(0);
  const branch = await http.call(tenant.users.superAdmin.id, 'GET', summary);
  expect(branch.text).not.toContain(parent.rowId);
  expect(branch.json.data.rows).toHaveLength(1);
  expect(branch.json.data.rows[0].parent).toBeNull();
  const group = details(parent.rowId).replace('rowKind=company', 'rowKind=group');
  expect((await http.call(tenant.users.superAdmin.id, 'GET', group)).json.data.missing).toEqual([]);
  expect((await http.call(admin, 'GET', group)).json.data.missing).toHaveLength(50);
}

// applies early pending, prior-year grace, scoped site closures and period locks over HTTP.
async function advanceCalendar() {
  const site = await db.location.findFirstOrThrow({ where: { subsidiaryId: id } });
  const [draftId, pendingId] = [randomUUID(), randomUUID()].sort();
  const december = { reportingYear: 2025, category: 'Mobile Combustion', activityUnit: 'litres', periodValue: 'December' };
  await createRecord(db, tenant, { ...december, id: draftId, activityType: 'on_road_petrol' });
  await attachEvidence(db, tenant, [draftId]);
  const mobile = await createRecord(db, tenant, { ...december, id: pendingId, activityType: 'on_road_diesel', status: 'under_review' });
  today = '2025-01-01';
  const url = details(id, 'Mobile Combustion');
  const early = (await http.call(admin, 'GET', url)).json.data;
  expect(early.missing).toEqual([]);
  expect(early.pending).toMatchObject([{ recordId: mobile.id, locationId: null, reason: 'evidence_missing', period: 'December' }]);
  await db.periodLock.create({ data: { subsidiaryId: id, reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'January', lockedBy: admin } });
  await db.location.update({ where: { id: site.id }, data: { retiredAt: new Date('2026-01-15') } });
  const other = await db.location.findFirstOrThrow({ where: { subsidiaryId: id, id: { not: site.id } } });
  await db.location.update({ where: { id: other.id }, data: { retiredAt: new Date('2026-01-15'), lastOperatingMonth: new Date('2025-03-01') } });
  const electricity = summary + '&subsidiaryId=' + id + '&category=Electricity';
  for (const [day, due] of [['2025-02-14', 0], ['2025-02-15', 13], ['2026-01-14', 135], ['2026-01-15', 147]] as const) {
    today = day;
    const { data } = (await http.call(admin, 'GET', electricity)).json;
    expect(data.totals).toMatchObject({ due, expectedYear: 147 });
    expect(data.unconfirmedLocations).toMatchObject([{ locationId: site.id }]);
  }
  const late = (await http.call(admin, 'GET', details(id))).json.data;
  expect(late.missing.filter((r: DashboardObligation) => r.period === 'January')).toHaveLength(12);
  expect(late.missing.filter((r: DashboardObligation) => r.period === 'January').every((r: DashboardObligation) => r.entry === 'read_only')).toBe(true);
  expect(late.missing.find((r: DashboardObligation) => r.period === 'February' && r.locationId === site.id)?.entry).toBe('reopen_required');
  expect((await http.call(admin, 'GET', path + '?year=2024')).json.data.unconfirmedLocations).toEqual([]);
}

// serialises site transitions, preserves legacy actors and enforces observed null via the real pipe.
async function checkLocationTransitions() {
  const site = await db.location.create({ data: { subsidiaryId: id, name: 'Closing', geographyCode: 'UK',
    createdAt: new Date('2025-02-28T21:00:00Z') } });
  const post = (action: string, body: object, user = admin, locationId = site.id) =>
    http.call(user, 'POST', '/locations/' + locationId + '/' + action, body);
  const body = { lastOperatingMonth: '2025-03' };
  const observed = { expectedLastOperatingMonth: '2025-03' };
  const legacy = { expectedLastOperatingMonth: null };
  const count = () => db.auditLog.count({ where: { entityId: site.id } });
  for (const lastOperatingMonth of [null, undefined, '2000-00', '1999-12', '2025-02', '2025-3', '2100-12', '2101-01']) {
    const result = await post('close', { lastOperatingMonth });
    expect(result.status, result.text).toBe(400);
    expect(result.json.code).toBe('location_operating_month_invalid');
  }
  for (const value of [undefined, 'invalid', '2025-13', 0]) {
    const result = await post('reopen', { expectedLastOperatingMonth: value });
    expect(result.json.code).toBe('location_operating_month_invalid');
  }
  expect((await post('close', body, tenant.users.superAdmin.id)).status).toBe(403);
  const other = await db.location.create({ data: { subsidiaryId: foreign.subsidiaryId, name: 'Foreign', geographyCode: 'UK' } });
  for (const key of [randomUUID(), other.id]) {
    const response = await post('close', body, admin, key);
    expect(response.status).toBe(404);
    expect(response.json.code).toBe('location_not_found');
  }
  expect((await http.call(admin, 'POST', '/company-tree/retire', { target: { kind: 'location', id: site.id } })).json.code)
    .toBe('location_operating_month_invalid');
  const second = await addMember(db, tenant, 'masterkey');
  const closes = await Promise.all([post('close', body), post('close', body, second.id)]);
  expect(closes.map(r => r.status).sort(), closes.map(r => r.text).join()).toEqual([200, 409]);
  expect(await count()).toBe(1);
  expect((await post('reopen', legacy)).json.code).toBe('location_closure_conflict');
  const read = await http.call(tenant.users.auditor.id, 'GET', '/locations/' + site.id);
  expect(read.json.closure).toMatchObject({ state: 'closed', ...body, retiredBy: null, actions: [] });
  expect((await post('reopen', observed)).json.closure).toMatchObject({ state: 'open', retiredBy: null, retiredAt: null, lastOperatingMonth: null });
  const retiredAt = new Date('2025-04-01T12:00:00Z');
  await db.location.update({ where: { id: site.id }, data: { retiredAt } });
  expect((await post('confirm-closure', { lastOperatingMonth: '2025-05' })).status).toBe(400);
  const confirmed = await post('confirm-closure', body);
  expect(confirmed.json.closure).toMatchObject({ ...body, retiredAt: retiredAt.toISOString(), retiredBy: null });
  expect((await post('reopen', legacy)).status).toBe(409);
  expect(await count()).toBe(3);
  await post('reopen', observed);
  await db.location.update({ where: { id: site.id }, data: { retiredAt } });
  expect((await post('reopen', legacy)).json.closure).toMatchObject({ state: 'open', lastOperatingMonth: null });
  await db.location.update({ where: { id: site.id }, data: { retiredAt } });
  const race = await Promise.all([post('confirm-closure', body), post('reopen', legacy, second.id)]);
  expect(race.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await count()).toBe(6);
  // Leave the same site population for the Water scenario whichever request won.
  if (race[0].status === 200) expect((await post('reopen', observed)).status).toBe(200);
}

// rolls back a failed audit and serialises site entry and later-year closure.
async function closeReportingYear() {
  const { AuditService } = await import('../../src/audit/audit.service');
  const { lockReportingYear } = await import('../../src/inventory-boundary/year-closure');
  const { organisationId, subsidiaryId } = tenant;
  const site = await db.location.create({ data: { subsidiaryId, name: 'Year race', geographyCode: 'UK',
    createdAt: new Date('2024-01-01') } });
  const record = await createRecord(db, tenant, { locationId: site.id, reportingYear: 2025, periodValue: 'March' });
  // No site entity. The closed year's company tick must still protect this window.
  expect(await db.boundaryDeclarationEntity.count({ where: { locationId: site.id } })).toBe(0);
  const route = '/locations/' + site.id;
  const close = (lastOperatingMonth: string) => http.call(admin, 'POST', route + '/close', { lastOperatingMonth });
  const count = async () => (await http.call(admin, 'GET', summary + '&category=Electricity&subsidiaryId=' + id)).json.data.totals.expectedYear;
  const before = await count();
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM locations WHERE id = ${site.id}::uuid FOR SHARE`;
    const busy = await close('2025-03');
    expect(busy.json.code).toBe('location_closure_conflict');
  });
  const audit = vi.spyOn(http.app.get(AuditService), 'record').mockRejectedValueOnce(new Error('test rollback'));
  expect((await close('2025-03')).status).toBe(500);
  audit.mockRestore();
  expect(await count()).toBe(before);
  expect(await db.auditLog.count({ where: { entityId: site.id } })).toBe(0);
  const [response, entry] = await Promise.all([close('2025-03'),
    createRecord(db, tenant, { locationId: site.id, reportingYear: 2025, periodValue: 'April' }).catch((e: Error) => e)]);
  if (response.status === 409) {
    expect(response.json.code).toBe('location_closure_conflict');
    expect(entry).not.toBeInstanceOf(Error);
    expect(await count()).toBe(before);
    expect(await db.auditLog.count({ where: { entityId: site.id } })).toBe(0);
    expect((await close('2025-03')).status).toBe(200);
  } else {
    expect(response.status, response.text).toBe(200);
  }
  if (entry instanceof Error) expect(entry.message).toMatch(/TA019/);
  expect(await count()).toBe(before - 9);
  expect((await http.call(admin, 'GET', '/company-tree')).json.nodes.find((n: { id: string }) => n.id === site.id).closure)
    .toMatchObject({ state: 'closed', actions: ['reopen'] });
  const reopen = await http.call(admin, 'POST', route + '/reopen', { expectedLastOperatingMonth: '2025-03' });
  expect(reopen.status).toBe(200);
  expect(await count()).toBe(before);
  expect(await db.activityRecord.findUnique({ where: { id: record.id } })).toEqual(record);
  const mobile = async () => (await http.call(admin, 'GET', details(id, 'Mobile Combustion'))).json.data;
  expect((await mobile()).missing).toContainEqual(expect.objectContaining({ period: 'February', entry: 'eligible' }));
  let inFlight!: ReturnType<typeof close>;
  await db.$transaction(async tx => {
    await lockReportingYear(tx, organisationId, 2025);
    inFlight = close('2024-12');
    await tx.reportingYearClosure.create({ data: { organisationId, scope: 'organisation', reportingYear: 2025,
      closedBy: admin, openKey: organisationId + ':2025:organisation' } });
  });
  expect((await inFlight).json.code).toBe('reporting_year_closed');
  const closed = await mobile();
  expect(closed.missing).toContainEqual(expect.objectContaining({ period: 'February', entry: 'read_only' }));
  expect(closed.pending).toMatchObject([{ period: 'December', entry: 'read_only' }]);
  expect((await close('2025-03')).json.code).toBe('reporting_year_closed');
  expect(await count()).toBe(before);
}

// limits direct authenticated site reads to the granted branch, including history.
async function checkDirectScope() {
  const userId = tenant.users.superAdmin.id;
  const rows = await db.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
    await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${userId}, true),
      set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: 'authenticated' })}, true)`;
    return tx.location.findMany({ select: { subsidiaryId: true, retiredAt: true } });
  });
  expect(rows.every(row => row.subsidiaryId === id)).toBe(true);
  expect(rows.some(row => row.retiredAt === null)).toBe(true);
  expect(rows.some(row => row.retiredAt !== null)).toBe(true);
}

// updates only existing company Water choices with a scoped recount and one audit.
async function selectWater() {
  const { organisationId, subsidiaryId } = tenant;
  await declareEntryCategories(db, tenant, [2026, 2027]);
  const route = (company = id, year = 2026) => '/boundary-declarations/' + year + '/companies/' + company + '/water';
  const include = { selected: true, expectedSelected: null };
  const exclude = { selected: false, expectedSelected: true };
  const put = (body: object, actor = admin) => http.call(actor, 'PUT', route(), body);
  const declaration = await db.boundaryDeclaration.findFirstOrThrow({ where: { organisationId, reportingYear: 2026 } });
  const events = () => db.auditLog.count({ where: { entityId: declaration.id } });
  const water = async () => (await http.call(admin, 'GET', path + '?year=2026&category=Water&subsidiaryId=' + id)).json.data.totals.expectedYear;
  for (const body of [{ selected: true }, { ...include, expectedSelected: 0 }, { ...include, selected: null },
    { ...include, confirmAffectedRecords: 1 }, ...[null, '1', 0, 1.2, 2 ** 53].map(confirmAffectedRecords => ({ ...exclude, confirmAffectedRecords }))]) {
    expect((await put(body)).status).toBe(400);
  }
  expect((await put(include, tenant.users.auditor.id)).status).toBe(403);
  for (const membership of [id, 'central_reporter']) {
    expect((await http.call(tenant.users.standardUser.id, 'PUT', route(), include, membership)).status).toBe(403);
  }
  for (const year of [2026, 2028]) {
    const results = await Promise.all([tenant.otherSubsidiaryId, foreign.subsidiaryId].map(company =>
      http.call(tenant.users.superAdmin.id, 'PUT', route(company, year), include)));
    expect(results.map(r => r.status)).toEqual([404, 404]);
    expect(results[0].json).toEqual(results[1].json);
  }
  const restricted = await http.call(admin, 'PUT', route(tenant.otherSubsidiaryId), include, id);
  expect(restricted.status, restricted.text).toBe(404);
  const missing = await db.subsidiary.create({ data: { organisationId, legalName: 'Missing', geographyCode: 'UK' } });
  const snapshot = () => db.boundaryDeclaration.findMany({ where: { organisationId }, orderBy: { reportingYear: 'asc' },
    include: { entities: { orderBy: [{ subsidiaryId: 'asc' }, { locationKey: 'asc' }] } } });
  const original = await snapshot();
  for (const year of [2026, 2028]) {
    const result = await http.call(admin, 'PUT', route(missing.id, year), include);
    expect(result.status, result.text).toBe(404);
    expect(result.json.code).toBe('boundary_not_found');
  }
  expect(await snapshot()).toEqual(original);
  expect(await water()).toBe(0);
  const applied = await put(include, tenant.users.superAdmin.id);
  expect(applied.status, applied.text).toBe(200);
  // The 13 original sites plus two new sites, less one that closed in 2025.
  expect(await water()).toBe(14 * 12);
  expect((await put(include)).status).toBe(409);
  expect((await put({ ...include, expectedSelected: true })).status).toBe(200);
  const input = { reportingYear: 2026, category: 'Water', activityUnit: 'm3' };
  await createRecord(db, tenant, input);
  expect((await put(exclude)).json).toMatchObject({ status: 'confirmation_required', affectedRecords: 1 });
  const site = await db.location.create({ data: { subsidiaryId, name: 'Water', geographyCode: 'UK', createdAt: new Date('2026-01-01') } });
  await createRecord(db, tenant, { ...input, locationId: site.id, periodValue: 'February' });
  expect((await put({ ...exclude, confirmAffectedRecords: 1 })).json).toMatchObject({ status: 'confirmation_required', affectedRecords: 2 });
  expect(await events()).toBe(1);
  const confirmed = { ...exclude, confirmAffectedRecords: 2 };
  const { AuditService } = await import('../../src/audit/audit.service');
  const audit = vi.spyOn(http.app.get(AuditService), 'record').mockRejectedValueOnce(new Error('test rollback'));
  expect((await put(confirmed)).status).toBe(500);
  audit.mockRestore();
  expect(await water()).toBe(15 * 12);
  const race = await Promise.all([put(confirmed), put(confirmed, tenant.users.superAdmin.id)]);
  expect(race.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await events()).toBe(2);
  expect(await water()).toBe(0);
  expect(await db.activityRecord.count({ where: { subsidiaryId, reportingYear: 2026, category: 'Water' } })).toBe(2);
  const choice = original.find(d => d.id === declaration.id)!.entities.find(e => e.subsidiaryId === id)!;
  choice.waterSelected = false;
  expect(await snapshot()).toEqual(original);
  const read = (await http.call(admin, 'GET', '/boundary-declarations/2026')).json;
  expect(read.entities.find((e: { subsidiaryId: string }) => e.subsidiaryId === id).waterSelected).toBe(false);
  const previous = (await http.call(admin, 'GET', '/boundary-declarations/2025')).json;
  expect(previous.entities.filter((e: { locationId: string | null }) => e.locationId).every((e: object) => !('waterSelected' in e))).toBe(true);
  expect((await http.call(admin, 'PUT', route(id, 2027), { selected: false, expectedSelected: null })).json.status).toBe('applied');
  expect((await http.call(admin, 'PUT', route(id, 2025), include)).json.code).toBe('reporting_year_closed');
}


// One ordered scenario. Each step depends on the declaration, grants and locks established before it.
it('follows a scoped dashboard through membership changes, site retirement, year close and Water selection', async () => {
  await pageSites();
  await checkExistingCoverage();
  await checkMobilePackage();
  await switchMembership();
  await checkHierarchy();
  await advanceCalendar();
  await checkLocationTransitions();
  await closeReportingYear();
  await checkDirectScope();
  await selectWater();
}, 60_000);
