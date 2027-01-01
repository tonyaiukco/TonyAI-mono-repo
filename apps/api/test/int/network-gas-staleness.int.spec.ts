import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityRecordCalculation } from '../../src/activity-records/activity-record-calculation';
import { DraftRepriceService } from '../../src/activity-records/draft-reprice.service';
import { AuditService } from '../../src/audit/audit.service';
import { CalculationsService } from '../../src/calculations/calculations.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { NetworkGasCompositionsService } from '../../src/subsidiaries/network-gas-compositions.service';
import { attachEvidence, connect, createTenant, type Tenant } from './db';
import { declareReporterBoundary } from './reporter-grant-fixture';
import { INT_FACTOR_POLICY, lifecycleServices } from './services';
import { loadTrReleases } from './tr-releases';

const year = 2025;
// Same numbers as the release: submit and approve must detect the change in origin alone.
const releaseValues = { densityKgPerSm3: 0.7409, methaneShare: 0.92 };
let db: PrismaService;
let tenant: Tenant;
let settings: NetworkGasCompositionsService;

beforeAll(async () => {
  await loadTrReleases();
  db = connect();
  settings = new NetworkGasCompositionsService(db, new CalculationsService(db, INT_FACTOR_POLICY), new AuditService(db));
});
beforeEach(async () => {
  tenant = await createTenant('TR');
  await declareReporterBoundary(db, tenant.users.masterkey, [{ subsidiaryId: tenant.subsidiaryId, categories: ['Fugitive Gas'] }], year);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await tenant?.cleanup();
});
afterAll(async () => { await db?.$disconnect(); });

async function draft() {
  return lifecycleServices(db).records.create(tenant.users.masterkey, {
    subsidiaryId: tenant.subsidiaryId, reportingYear: year, reportingPeriod: 'monthly', periodValue: 'January',
    category: 'Fugitive Gas', activityValue: 100, activityUnit: 'standard_cubic_metres',
  });
}

// Commit the settings change after the real engine has priced this record and before
// the lifecycle transaction starts. Changing it earlier would only test snapshot comparison.
function changeAfterPricing(recordId: string, change: () => Promise<unknown>) {
  const real = ActivityRecordCalculation.prototype.recompute;
  vi.spyOn(ActivityRecordCalculation.prototype, 'recompute').mockImplementationOnce(async function (
    this: ActivityRecordCalculation, scope, record,
  ) {
    expect(record.id).toBe(recordId);
    const priced = await real.call(this, scope, record);
    expect(priced.ok).toBe(true);
    await change();
    return priced;
  });
}

const stored = (id: string) => db.activityRecord.findUniqueOrThrow({ where: { id } });
const put = (values: typeof releaseValues) => settings.put(tenant.users.masterkey, tenant.subsidiaryId, year, values);
const withdraw = () => settings.remove(tenant.users.masterkey, tenant.subsidiaryId, year);

describe('network leakage composition changes between pricing and commit', () => {
  it('refuses submit when a masterkey selects company values after pricing with defaults', async () => {
    const record = await draft();
    await attachEvidence(db, tenant, [record.id]);
    const before = await stored(record.id);
    expect(before.calculation).toMatchObject({ parameters: [{ origin: 'default' }, { origin: 'default' }] });
    changeAfterPricing(record.id, () => put(releaseValues));

    await expect(lifecycleServices(db).records.submit(tenant.users.masterkey, record.id))
      .rejects.toMatchObject({ response: { code: 'calculation_stale' } });
    expect(await stored(record.id)).toEqual(before);
  });

  it('refuses approval when the masterkey returns to release defaults after pricing with company values', async () => {
    await put(releaseValues);
    const record = await draft();
    await attachEvidence(db, tenant, [record.id]);
    const { records } = lifecycleServices(db);
    await records.submit(tenant.users.masterkey, record.id);
    const before = await stored(record.id);
    expect(before).toMatchObject({ status: 'submitted', calculation: {
      parameters: [{ origin: 'company_profile' }, { origin: 'company_profile' }],
    } });
    changeAfterPricing(record.id, withdraw);

    await expect(records.approve(tenant.users.masterkey, record.id))
      .rejects.toMatchObject({ response: { code: 'calculation_stale' } });
    expect(await stored(record.id)).toEqual(before);
  });

  it('skips a draft reprice when the active methane share changes again before the write', async () => {
    const record = await draft();
    const before = await stored(record.id);
    await put({ densityKgPerSm3: 0.75, methaneShare: 0.96 });
    // Limit the operator scan to this fixture. Pricing and writes still use PostgreSQL.
    // On a connection of its own: it prices inside a transaction, and the change comes meanwhile.
    const own = connect();
    const scoped = own.$extends({ query: { activityRecord: {
      findMany({ args, query }) {
        return query({ ...args, where: { AND: [args.where ?? {}, { id: record.id }] } });
      },
    } } }) as unknown as PrismaService;
    const operator = new DraftRepriceService(scoped, new CalculationsService(scoped, INT_FACTOR_POLICY), new AuditService(scoped));
    changeAfterPricing(record.id, () => put({ densityKgPerSm3: 0.75, methaneShare: 0.95 }));

    const report = await operator.run(true).finally(() => own.$disconnect());
    expect(report.records).toEqual([expect.objectContaining({ id: record.id, outcome: 'skipped', reason: 'composition_changed' })]);
    expect(await stored(record.id)).toEqual(before);
    expect(await db.auditLog.count({ where: { entityId: record.id, action: 'reprice' } })).toBe(0);
  });
});
