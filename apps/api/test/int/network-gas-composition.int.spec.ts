import { ActivityRecordStatus } from '@tonyai/db';
import { CalculationStaleError } from '../../src/activity-records/errors';
import type { RequestUser } from '../../src/auth/auth.types';
import { AuditService } from '../../src/audit/audit.service';
import { CalculationsController } from '../../src/calculations/calculations.controller';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { ResourceNotFoundError } from '../../src/common/api-error';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { NetworkGasCompositionsService } from '../../src/subsidiaries/network-gas-compositions.service';
import { compositionStillCurrent } from '../../src/calculations/network-gas-lock';
import { NETWORK_GAS_DENSITY_INPUT, type CalculationResultV3 } from '@tonyai/shared-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attachEvidence, connect, connectOwner, createRecord, createTenant, pricedCalculation, type Tenant } from './db';
import { INT_FACTOR_POLICY, lifecycleServices } from './services';
import { loadTrReleases } from './tr-releases';

/**
 * calc-engine-v2-1-conformance, task 3.5 (specification v2.1 §2.4): a
 * company's network gas composition against real PostgreSQL, with the TR
 * package erratum (which carries the default composition) loaded. A granted
 * super_admin's composition prices that company's 2025 leakage, not its
 * child's nor its 2024 leakage; changing it leaves an approved record as it
 * was and makes a draft priced with the earlier values stale at submit; a
 * second organisation can neither read nor write it.
 */

let runtime: PrismaService;
let owner: PrismaService;
let tenant: Tenant;
let foreign: Tenant;
let childId: string;
let compositions: NetworkGasCompositionsService;

/** 100 Sm³ × 273/288 × density × share × 29.8. */
const kgOf = (density: number, share: number) => 100 * (273 / 288) * density * share * 29.8;

beforeAll(async () => {
  await loadTrReleases();
  runtime = connect();
  owner = connectOwner();
  tenant = await createTenant();
  foreign = await createTenant();
  await owner.subsidiary.updateMany({
    where: { id: { in: [tenant.subsidiaryId, tenant.otherSubsidiaryId] } },
    data: { geographyCode: 'TR' },
  });
  const child = await owner.subsidiary.create({
    data: {
      // A company placed under the tenant's own (its holding): a child in the group tree.
      organisationId: tenant.organisationId, legalName: 'Int-test child company (gas composition)', geographyCode: 'TR',
      parentId: tenant.subsidiaryId, nodeType: 'company',
    },
  });
  childId = child.id;
  compositions = new NetworkGasCompositionsService(runtime, new CalculationsService(runtime, INT_FACTOR_POLICY), new AuditService(runtime));
}, 120_000);

afterAll(async () => {
  // The child goes with the organisation (its cleanup), records and all.
  await tenant?.cleanup();
  await foreign?.cleanup();
  await Promise.all([runtime.$disconnect(), owner.$disconnect()]);
});

/** The organisation's masterkey, reaching the child created after its fixture. */
const masterkey = (): RequestUser => ({
  ...tenant.users.masterkey,
  accessibleSubsidiaryIds: [...tenant.users.masterkey.accessibleSubsidiaryIds, childId],
});

async function leakageDraft(subsidiaryId: string, reportingYear: number, periodValue = 'January') {
  return lifecycleServices(runtime).records.create(masterkey(), {
    subsidiaryId, reportingYear, reportingPeriod: 'monthly', periodValue, category: 'Fugitive Gas',
    activityValue: 100, activityUnit: 'standard_cubic_metres',
  } as Parameters<ReturnType<typeof lifecycleServices>['records']['create']>[1]);
}

const snapshotOf = (record: { calculation: unknown }) => record.calculation as CalculationResultV3;

describe('a company\'s network gas composition (calc-engine-v2-1-conformance)', () => {
  it('prices the company\'s 2025 leakage with it, and not its child\'s nor its 2024 leakage', async () => {
    const written = await compositions.put(tenant.users.superAdmin, tenant.subsidiaryId, 2025, { densityKgPerSm3: 0.75, methaneShare: 0.96 });
    expect(written).toMatchObject({ reportingYear: 2025, densityKgPerSm3: 0.75, methaneShare: 0.96, updatedBy: tenant.users.superAdmin.id });
    const audit = await owner.auditLog.findMany({ where: { entity: 'network_gas_composition', userId: tenant.users.superAdmin.id } });
    expect(audit).toEqual([expect.objectContaining({ action: 'create', diff: expect.objectContaining({ reportingYear: 2025, before: null }) })]);

    const own = snapshotOf(await leakageDraft(tenant.subsidiaryId, 2025));
    expect(own.kgCo2e).toBeCloseTo(kgOf(0.75, 0.96), 9);
    expect(own.kgCo2e.toFixed(2)).toBe('2033.85');
    expect(own.parameters.find((p) => p.name === NETWORK_GAS_DENSITY_INPUT)).toEqual({ name: NETWORK_GAS_DENSITY_INPUT, value: 0.75, origin: 'company_profile' });

    for (const [subsidiaryId, year] of [[childId, 2025], [tenant.subsidiaryId, 2024]] as const) {
      const other = snapshotOf(await leakageDraft(subsidiaryId, year, 'February'));
      expect(other.kgCo2e).toBeCloseTo(kgOf(0.7409, 0.92), 9);
      expect(other.parameters.map((p) => p.origin)).toEqual(['default', 'default']);
    }
  });

  it('leaves an approved record byte-identical when it changes, and refuses the submit of a draft priced before', async () => {
    await compositions.put(tenant.users.superAdmin, tenant.otherSubsidiaryId, 2025, { densityKgPerSm3: 0.75, methaneShare: 0.96 })
      .then(() => { throw new Error('the super_admin is not granted the other company'); }, (e: unknown) => expect(e).toBeInstanceOf(ResourceNotFoundError));

    const base = { subsidiaryId: tenant.subsidiaryId, reportingYear: 2025, reportingPeriod: 'monthly', category: 'Fugitive Gas', scope: 1,
      activityValue: 100, activityUnit: 'standard_cubic_metres' } as const;
    const approved = await createRecord(owner, tenant, {
      ...base, periodValue: 'March', status: ActivityRecordStatus.approved,
      calculation: await pricedCalculation(owner, tenant, { ...base, periodValue: 'March' }),
    });
    expect(snapshotOf(approved).kgCo2e).toBeCloseTo(kgOf(0.75, 0.96), 9);
    const draft = await leakageDraft(tenant.subsidiaryId, 2025, 'April');
    await attachEvidence(runtime, tenant, [draft.id]);

    await compositions.put(tenant.users.superAdmin, tenant.subsidiaryId, 2025, { densityKgPerSm3: 0.73068, methaneShare: 0.92 });

    const after = await owner.activityRecord.findUniqueOrThrow({ where: { id: approved.id } });
    expect(after.calculation).toEqual(approved.calculation);
    expect(after.updatedAt).toEqual(approved.updatedAt);

    const { records } = lifecycleServices(runtime);
    await expect(records.submit(masterkey(), draft.id)).rejects.toBeInstanceOf(CalculationStaleError);
    const resaved = await records.update(masterkey(), draft.id, { activityValue: 100 });
    expect(snapshotOf(resaved).kgCo2e).toBeCloseTo(kgOf(0.73068, 0.92), 9);
    await expect(records.submit(masterkey(), draft.id)).resolves.toMatchObject({ status: 'submitted' });

    // Withdrawn, the year returns to the default.
    await compositions.remove(tenant.users.superAdmin, tenant.subsidiaryId, 2025);
    const withdrawn = await owner.auditLog.findFirst({ where: { entity: 'network_gas_composition', action: 'delete', userId: tenant.users.superAdmin.id } });
    expect(withdrawn?.diff).toMatchObject({ before: { densityKgPerSm3: 0.73068, methaneShare: 0.92 }, after: null });
    const fresh = snapshotOf(await leakageDraft(tenant.subsidiaryId, 2025, 'May'));
    expect(fresh.kgCo2e).toBeCloseTo(kgOf(0.7409, 0.92), 9);
  });

  // Review of 3547cd7e (P1): a figure recomputed before the record's lock is
  // checked again under the composition's lock, so one priced with values the
  // company no longer holds is never committed — a first write included.
  it('holds a recomputed figure current only while the company holds the values it was priced with', async () => {
    const engine = new CalculationsService(runtime, INT_FACTOR_POLICY);
    const price = () => engine.compute({
      category: 'Fugitive Gas', geographyCode: 'TR', reportingYear: 2024, value: 100, unit: 'standard_cubic_metres',
      subsidiaryId: tenant.subsidiaryId,
    } as never, { organisationId: tenant.organisationId });
    const current = (snapshot: unknown) =>
      runtime.$transaction((tx) => compositionStillCurrent(tx, tenant.subsidiaryId, 2024, snapshot as never));
    const atDefault = await price();
    expect(await current(atDefault)).toBe(true);
    await compositions.put(tenant.users.superAdmin, tenant.subsidiaryId, 2024, { densityKgPerSm3: 0.75, methaneShare: 0.96 });
    expect(await current(atDefault)).toBe(false);
    const atCompany = await price();
    expect(await current(atCompany)).toBe(true);
    await compositions.put(tenant.users.superAdmin, tenant.subsidiaryId, 2024, { densityKgPerSm3: 0.74, methaneShare: 0.96 });
    expect(await current(atCompany)).toBe(false);
    await compositions.remove(tenant.users.superAdmin, tenant.subsidiaryId, 2024);
    expect(await current(atDefault)).toBe(true);
  });

  it('lets no user of a second organisation read or write it, nor preview with it', async () => {
    await compositions.put(tenant.users.superAdmin, tenant.subsidiaryId, 2026, { densityKgPerSm3: 0.75, methaneShare: 0.96 });
    for (const user of [foreign.users.masterkey, foreign.users.auditor, foreign.users.superAdmin]) {
      await expect(compositions.list(user, tenant.subsidiaryId)).rejects.toBeInstanceOf(ResourceNotFoundError);
    }
    await expect(compositions.put(foreign.users.superAdmin, tenant.subsidiaryId, 2026, { densityKgPerSm3: 1, methaneShare: 1 }))
      .rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(compositions.remove(foreign.users.superAdmin, tenant.subsidiaryId, 2026)).rejects.toBeInstanceOf(ResourceNotFoundError);
    const preview = new CalculationsController(new CalculationsService(runtime, INT_FACTOR_POLICY));
    expect(() => preview.preview(foreign.users.masterkey, {
      category: 'Fugitive Gas', geographyCode: 'TR', reportingYear: 2026, value: 100, unit: 'standard_cubic_metres', subsidiaryId: tenant.subsidiaryId,
    } as never)).toThrow(ResourceNotFoundError);
    // Still the company's own, unchanged.
    const own = await compositions.list(tenant.users.auditor, tenant.subsidiaryId);
    expect(own.compositions).toEqual([expect.objectContaining({ reportingYear: 2026, densityKgPerSm3: 0.75, methaneShare: 0.96 })]);
    expect(own.defaults).toEqual(expect.arrayContaining([
      expect.objectContaining({ reportingYear: 2025, densityKgPerSm3: 0.7409, methaneShare: 0.92, edition: 'TONYAI-EF-TR-2026.11-AR6-V2.1' }),
    ]));
  });
});
