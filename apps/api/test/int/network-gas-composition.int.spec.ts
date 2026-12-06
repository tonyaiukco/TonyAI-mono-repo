import { GoneException } from '@nestjs/common';
import { NetworkGasCompositionsController } from '../../src/subsidiaries/network-gas-compositions.controller';
import type { RequestUser } from '../../src/auth/auth.types';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { ResourceNotFoundError } from '../../src/common/api-error';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { NetworkGasCompositionsService } from '../../src/subsidiaries/network-gas-compositions.service';
import { type CalculationResultV3 } from '@tonyai/shared-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, connectOwner, createTenant, type Tenant } from './db';
import { INT_FACTOR_POLICY, lifecycleServices } from './services';
import { loadTrReleases } from './tr-releases';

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
  compositions = new NetworkGasCompositionsService(runtime, new CalculationsService(runtime, INT_FACTOR_POLICY));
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

describe('retained company gas composition', () => {
  it('reads scoped history while new drafts use the release for both companies', async () => {
    await owner.networkGasComposition.create({ data: {
      organisationId: tenant.organisationId, subsidiaryId: tenant.subsidiaryId, reportingYear: 2025,
      densityKgPerSm3: 0.75, methaneShare: 0.96, createdBy: tenant.users.superAdmin.id, updatedBy: tenant.users.superAdmin.id,
    } });
    const history = await compositions.list(tenant.users.auditor, tenant.subsidiaryId);
    expect(history.compositions).toEqual([expect.objectContaining({ densityKgPerSm3: 0.75, methaneShare: 0.96 })]);
    await expect(compositions.list(foreign.users.masterkey, tenant.subsidiaryId)).rejects.toBeInstanceOf(ResourceNotFoundError);
    for (const id of [tenant.subsidiaryId, childId]) {
      const priced = snapshotOf(await leakageDraft(id, 2025));
      expect(priced.kgCo2e).toBeCloseTo(kgOf(0.7409, 0.92), 9);
      expect(priced.parameters.map((p) => p.origin)).toEqual(['default', 'default']);
    }
  });

  it('refuses retired writes before reading the company or touching its history', () => {
    const controller = new NetworkGasCompositionsController(compositions);
    expect(() => controller.put()).toThrow(GoneException);
    expect(() => controller.remove()).toThrow(GoneException);
  });
});
