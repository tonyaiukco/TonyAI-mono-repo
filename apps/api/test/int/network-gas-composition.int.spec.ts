import { declareEntryCategories } from './entry-declaration-fixture';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { lockNetworkGasComposition } from '../../src/calculations/network-gas-lock';
import { AuditService } from '../../src/audit/audit.service';
import { DeclarationCellsController } from '../../src/inventory-boundary/declaration-cells';
import type { RequestUser } from '../../src/auth/auth.types';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { ResourceNotFoundError } from '../../src/common/api-error';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { NetworkGasCompositionsService } from '../../src/subsidiaries/network-gas-compositions.service';
import { type CalculationResultV3 } from '@tonyai/shared-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backendPid, connect, connectOwner, createTenant, settledOrBlocked, type Tenant } from './db';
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

describe('retained company gas composition', () => {
  it('reads scoped history while new drafts use the release for both companies', async () => {
    await owner.networkGasComposition.create({ data: {
      organisationId: tenant.organisationId, subsidiaryId: tenant.subsidiaryId, reportingYear: 2025,
      densityKgPerSm3: 0.75, methaneShare: 0.96, createdBy: tenant.users.superAdmin.id, updatedBy: tenant.users.superAdmin.id,
    } });
    const history = await compositions.list(tenant.users.auditor, tenant.subsidiaryId);
    expect(history.compositions).toEqual([expect.objectContaining({ densityKgPerSm3: 0.75, methaneShare: 0.96 })]);
    await expect(compositions.list(foreign.users.masterkey, tenant.subsidiaryId)).rejects.toBeInstanceOf(ResourceNotFoundError);
    await declareEntryCategories(owner, { ...tenant, otherSubsidiaryId: childId }, [2025], ['Fugitive Gas']);
    for (const id of [tenant.subsidiaryId, childId]) {
      const priced = snapshotOf(await leakageDraft(id, 2025));
      expect(priced.kgCo2e).toBeCloseTo(kgOf(0.7409, 0.92), 9);
      expect(priced.parameters.map((p) => p.origin)).toEqual(['default', 'default']);
    }
  });

  it('honours site-level inclusion and an explicit company exclusion that overrides it', async () => {
    const id = tenant.subsidiaryId;
    const year = 2024;
    const values = { densityKgPerSm3: 0.75, methaneShare: 0.96 };
    const declaration = await owner.boundaryDeclaration.create({ data: { organisationId: tenant.organisationId, reportingYear: year } });
    const site = await owner.location.create({ data: { subsidiaryId: id, name: 'Gas fixture site', geographyCode: 'TR' } });
    await owner.boundaryDeclarationCell.create({ data: { declarationId: declaration.id, organisationId: tenant.organisationId,
      subsidiaryId: id, locationId: site.id, locationKey: site.id, category: 'Fugitive Gas', applicability: 'included' } });
    expect(await compositions.put(masterkey(), id, year, values)).toMatchObject({ active: true });
    const cells = new DeclarationCellsController(runtime, new AuditService(runtime));
    await cells.put(masterkey(), year, { subsidiaryId: id, locationId: null, category: 'Fugitive Gas', applicability: 'excluded' });
    await expect(compositions.put(masterkey(), id, year, values)).rejects.toBeInstanceOf(ConflictException);
    await expect(compositions.remove(masterkey(), id, year)).rejects.toBeInstanceOf(ConflictException);
  });

  it('enables an annual value only after explicit masterkey selection in an included, open company year', async () => {
    const id = tenant.otherSubsidiaryId;
    const year = 2025;
    const values = { densityKgPerSm3: 0.75, methaneShare: 0.96 };
    for (const user of [tenant.users.standardUser, tenant.users.superAdmin, tenant.users.auditor]) {
      await expect(compositions.put(user, id, year, values)).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(compositions.put(foreign.users.masterkey, id, year, values)).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(compositions.put(masterkey(), id, year, values)).rejects.toBeInstanceOf(ConflictException);
    const cells = new DeclarationCellsController(runtime, new AuditService(runtime));
    const key = { subsidiaryId: id, locationId: null, category: 'Fugitive Gas' } as const;
    await cells.put(masterkey(), year, { ...key, applicability: 'included' });
    // A decision that already read the gas key can still take the shared reporting year
    // needed by its record write while a settings change is waiting for this decision.
    const writerPid = await backendPid(runtime);
    const observer = connectOwner();
    let pending: ReturnType<typeof compositions.put> | undefined;
    try {
      await owner.$transaction(async tx => {
        await lockNetworkGasComposition(tx, id, year, 'shared');
        pending = compositions.put(masterkey(), id, year, values);
        expect(await settledOrBlocked(pending, writerPid, observer)).toBe('blocked');
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || ${tenant.organisationId}::text), ${year}::integer)`;
      });
      expect(await pending).toMatchObject({ active: true, ...values });
    } finally {
      await pending?.catch(() => undefined);
      await observer.$disconnect();
    }
    await compositions.put(masterkey(), id, year, values);
    const priced = snapshotOf(await leakageDraft(id, year, 'February'));
    expect(priced.kgCo2e).toBeCloseTo(kgOf(0.75, 0.96), 9);
    expect(priced.parameters.map(p => p.origin)).toEqual(['company_profile', 'company_profile']);
    const row = await owner.networkGasComposition.findUniqueOrThrow({ where: { subsidiaryId_reportingYear: { subsidiaryId: id, reportingYear: year } } });
    const closure = await owner.reportingYearClosure.create({ data: { organisationId: tenant.organisationId, reportingYear: year,
      scope: 'organisation', closedBy: masterkey().id, openKey: tenant.organisationId + ':' + year + ':organisation' } });
    await expect(compositions.remove(masterkey(), id, year)).rejects.toBeInstanceOf(ConflictException);
    await owner.reportingYearClosure.update({ where: { id: closure.id }, data: { reopenedAt: new Date(Math.max(Date.now(), closure.closedAt.getTime() + 1)), reopenedBy: masterkey().id, reopenReason: 'Fixture reopened', openKey: null } });
    await compositions.remove(masterkey(), id, year);
    expect(await owner.networkGasComposition.findUnique({ where: { id: row.id } })).toMatchObject({ active: false, ...values });
    expect(snapshotOf(await leakageDraft(id, year, 'March')).kgCo2e).toBeCloseTo(kgOf(0.7409, 0.92), 9);
    expect(await owner.auditLog.count({ where: { entityId: row.id, entity: 'network_gas_composition' } })).toBe(2);
  });
});
