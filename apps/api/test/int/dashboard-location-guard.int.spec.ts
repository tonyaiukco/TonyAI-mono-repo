import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { lockReportingYear } from '../../src/inventory-boundary/year-closure';
import { connectOwner, createTenant, type Tenant } from './db';
import { declareEntryCategories } from './entry-declaration-fixture';
import { startHttpApp, type Answer, type HttpApp } from './http-app';

let http: HttpApp;
let db: ReturnType<typeof connectOwner>;
let tenant: Tenant;
let admin: string;

beforeAll(async () => {
  http = await startHttpApp();
  db = connectOwner();
}, 90000);

beforeEach(async () => {
  tenant = await createTenant('UK', { siblingCompanies: true });
  admin = tenant.users.masterkey.id;
});

afterEach(async () => { await tenant.cleanup(); });

afterAll(async () => {
  await db.$disconnect();
  await http.close();
});

function closure(reportingYear: number, subsidiaryId: string | null = null) {
  const { organisationId } = tenant;
  return { reportingYear, organisationId, closedBy: admin, subsidiaryId, scope: subsidiaryId ? 'company' : 'organisation',
    openKey: organisationId + ':' + reportingYear + ':' + (subsidiaryId ?? 'organisation') };
}

async function create(name: string, subsidiaryId = tenant.subsidiaryId): Promise<string> {
  const result = await http.call(admin, 'POST', '/locations', { subsidiaryId, name, locationType: 'office' });
  expect(result.status, result.text).toBe(201);
  return result.json.id;
}

async function expectedYear(subsidiaryId = tenant.subsidiaryId) {
  const path = '/emissions/context/dashboard-completeness?year=2024&category=Electricity&subsidiaryId=' + subsidiaryId;
  const result = await http.call(admin, 'GET', path);
  expect(result.status, result.text).toBe(200);
  return result.json.data.totals.expectedYear;
}

function expectClosed(response: Answer) {
  expect(response.status, response.text).toBe(409);
  expect(response.json.code).toBe('reporting_year_closed');
}

it('includes newly registered sites in open years and preserves the site set at year closure', async () => {
  const { subsidiaryId, organisationId } = tenant;
  await declareEntryCategories(db, tenant, [2024], ['Electricity']);
  const existing = await create('Existing site');
  await create('Second site');
  expect(await db.boundaryDeclarationEntity.count({ where: { subsidiaryId, locationId: { not: null } } })).toBe(0);
  expect(await expectedYear()).toBe(24);
  const closed = await db.reportingYearClosure.create({ data: closure(2024) });
  const audits = () => db.auditLog.count({ where: { organisationId, entity: 'location' } });
  const before = await audits();
  const route = '/locations/' + existing;
  const preview = await http.call(admin, 'GET', route + '/deletion-preview');
  expect(preview.json.decision).toMatchObject({ allowed: false, protected: ['closedYear'] });
  expectClosed(await http.call(admin, 'DELETE', route));
  expect(await audits()).toBe(before);
  await create('Registered after closure');
  expect(await expectedYear()).toBe(24);
  const temporary = await create('Temporary site');
  expect((await http.call(admin, 'DELETE', '/locations/' + temporary)).status).toBe(200);
  expect(await expectedYear()).toBe(24);
  const reopen = await http.call(admin, 'POST', '/year-closures/' + closed.id + '/reopen', { reason: 'Correct site coverage' });
  expect(reopen.status, reopen.text).toBe(200);
  expect(await expectedYear()).toBe(36);
  expect((await http.call(admin, 'DELETE', route)).status).toBe(200);
  expect(await expectedYear()).toBe(24);
  expect(await audits()).toBe(before + 4);
});

it.each(['source', 'destination'])('blocks a pre-closure move when only the %s company is closed', async side => {
  const { subsidiaryId, otherSubsidiaryId } = tenant;
  await declareEntryCategories(db, tenant, [2024], ['Electricity']);
  const id = await create('Pre-closure site');
  await create('Source neighbour');
  await create('Destination neighbour', otherSubsidiaryId);
  const scope = side === 'source' ? subsidiaryId : otherSubsidiaryId;
  await db.reportingYearClosure.create({ data: closure(2024, scope) });
  const move = (siteId: string) => http.call(admin, 'POST', '/company-tree/move', {
    target: { kind: 'location', id: siteId }, newParentId: otherSubsidiaryId,
  });
  const before = await expectedYear(scope);
  expect(before).toBe(side === 'source' ? 24 : 12);
  expectClosed(await move(id));
  expect(await db.location.findUniqueOrThrow({ where: { id } })).toMatchObject({ subsidiaryId });
  expect(await db.auditLog.count({ where: { entityId: id, action: 'update' } })).toBe(0);
  const later = await create('Post-closure site');
  const result = await move(later);
  expect(result.status, result.text).toBe(200);
  expect(await expectedYear(scope)).toBe(before);
});

it('uses the earliest still-active closure for each company across overlapping scopes', async () => {
  const { subsidiaryId, otherSubsidiaryId } = tenant;
  await declareEntryCategories(db, tenant, [2024], ['Electricity']);
  await db.location.createMany({ data: [subsidiaryId, otherSubsidiaryId].flatMap(company =>
    ['2025-01-01', '2025-02-01', '2025-03-01', '2025-04-01'].map(date => ({
      subsidiaryId: company, geographyCode: 'UK', name: 'Site ' + date, createdAt: new Date(date),
    }))) });
  await db.reportingYearClosure.createMany({ data: [
    { ...closure(2024, subsidiaryId), closedAt: new Date('2025-02-01') },
    { ...closure(2024), closedAt: new Date('2025-03-01') },
    { ...closure(2024, otherSubsidiaryId), closedAt: new Date('2025-04-01') },
  ] });
  expect(await expectedYear(subsidiaryId)).toBe(24);
  expect(await expectedYear(otherSubsidiaryId)).toBe(36);
});

it.each([
  { kind: 'unconfirmed', cutoff: null, firstYear: 2026 },
  { kind: 'confirmed', cutoff: '2024-09', firstYear: 2024 },
])('locks from the first affected year and observes a concurrent closure on $kind reopen', async ({ cutoff, firstYear }) => {
  const { organisationId, subsidiaryId } = tenant;
  await declareEntryCategories(db, tenant, [firstYear], ['Electricity']);
  const site = await db.location.create({ data: {
    subsidiaryId, name: 'Retired', geographyCode: 'UK', createdAt: new Date('2023-01-01'),
    retiredAt: new Date('2024-12-31T21:00:00Z'), // 1 January 2025 in Istanbul.
    lastOperatingMonth: cutoff && new Date(cutoff + '-01'),
  } });
  let request: Promise<Answer> | undefined;
  try {
    await db.$transaction(async tx => {
      // Hold both keys so taking even one unnecessary earlier lock is observable.
      await lockReportingYear(tx, organisationId, firstYear - 1, firstYear);
      request = http.call(admin, 'POST', '/locations/' + site.id + '/reopen', { expectedLastOperatingMonth: cutoff });
      await vi.waitFor(async () => {
        const waits = await tx.$queryRaw<{ year: number; mode: string }[]>`
          SELECT objid::int AS year, mode FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND classid = hashtext('tonyai.year:' || ${organisationId}::text)::oid`;
        expect(waits).toEqual([{ year: firstYear, mode: 'ShareLock' }]);
      }, { timeout: 1500, interval: 20 });
      await tx.reportingYearClosure.create({ data: closure(firstYear) });
    });
    expectClosed(await request!);
    expect(await db.location.findUniqueOrThrow({ where: { id: site.id } })).toMatchObject({
      retiredAt: site.retiredAt, lastOperatingMonth: site.lastOperatingMonth,
    });
    expect(await db.auditLog.count({ where: { entityId: site.id } })).toBe(0);
  } finally {
    await request;
  }
});

it('dates a site after the year closure it waited for and excludes it from the closed count', async () => {
  const { organisationId, subsidiaryId } = tenant;
  await declareEntryCategories(db, tenant, [2024], ['Electricity']);
  await create('One');
  await create('Two');
  let pending: Promise<Answer> | undefined;
  try {
    const cutoff = await db.$transaction(async tx => {
      await lockReportingYear(tx, organisationId, 2024);
      pending = http.call(admin, 'POST', '/locations', { subsidiaryId, name: 'Waiting', locationType: 'office' });
      await vi.waitFor(async () => {
        const waits = await tx.$queryRaw`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND classid = hashtext('tonyai.year:' || ${organisationId}::text)::oid AND objid = 2024 AND mode = 'ShareLock'`;
        expect(waits).toHaveLength(1);
      }, { timeout: 1500, interval: 20 });
      const [now] = await tx.$queryRaw<{ instant: Date }[]>`SELECT clock_timestamp() AS instant`;
      await tx.reportingYearClosure.create({ data: { ...closure(2024), closedAt: now.instant } });
      return now.instant;
    });
    const result = await pending!;
    expect(result.status, result.text).toBe(201);
    const site = await db.location.findUniqueOrThrow({ where: { id: result.json.id } });
    expect(site.createdAt.getTime()).toBeGreaterThan(cutoff.getTime());
    expect(await expectedYear()).toBe(24);
  } finally {
    await pending;
  }
});

it('retries year closure when its database timestamp would hide a site committed during the wait', async () => {
  const { organisationId, subsidiaryId } = tenant;
  await declareEntryCategories(db, tenant, [2024]);
  await create('Initial');
  const close = () => http.call(admin, 'POST', '/year-closures', {
    reportingYear: 2024, scope: 'organisation', exclusions: [],
  });
  let pending: Promise<Answer> | undefined;
  try {
    await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || ${organisationId}::text), 2024)`;
      pending = close();
      await vi.waitFor(async () => {
        const waits = await tx.$queryRaw`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND classid = hashtext('tonyai.year:' || ${organisationId}::text)::oid AND objid = 2024 AND mode = 'ExclusiveLock'`;
        expect(waits).toHaveLength(1);
      }, { timeout: 1500, interval: 20 });
      const [now] = await tx.$queryRaw<{ instant: Date }[]>`SELECT clock_timestamp() AS instant`;
      await tx.location.create({ data: { subsidiaryId, name: 'Before close', geographyCode: 'UK', createdAt: now.instant } });
    });
    const refused = await pending!;
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.code).toBe('conflict');
    expect(await db.reportingYearClosure.count({ where: { organisationId } })).toBe(0);
    const retry = await close();
    expect(retry.status, retry.text).toBe(201);
    expect(await expectedYear()).toBe(24);
  } finally {
    await pending;
  }
});
