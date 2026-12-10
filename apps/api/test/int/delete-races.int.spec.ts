import { randomUUID } from 'node:crypto';
import type { StorageIntentsService } from '../../src/storage/storage-intents.service';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import type { RequestUser } from '../../src/auth/auth.types';
import type { CalculationsService } from '../../src/calculations/calculations.service';
import { LocationsService } from '../../src/locations/locations.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { SubsidiariesService } from '../../src/subsidiaries/subsidiaries.service';
import { connect, connectOwner, createTenant, holdBefore, recordInput, type Tenant } from './db';

/**
 * A company with a facility is not deleted (inc26-group-tree, RD9): the delete
 * no longer sweeps record-free facilities, so the race it once had with a
 * `DELETE /locations/:id` (Codex review of #350) is gone, and the one left is
 * a facility ADDED while the company is being deleted. Against real
 * PostgreSQL: the delete's row lock (FOR UPDATE) makes the insert's key check
 * wait, so the facility is refused rather than cascaded away unaudited.
 */

/** Every geography priced: the geography rule is not what these cases test. */
const pricesAll = {
  coverage: async () => ({ entries: ['UK', 'TR', 'EU'].map((geographyCode) => ({ geographyCode, reportingYear: 2026, statuses: ['authoritative'] })) }),
} as unknown as CalculationsService;

function services(client: PrismaService) {
  const audit = new AuditService(client);
  const locations = new LocationsService(client, audit, pricesAll);
  return {
    locations,
    subsidiaries: new SubsidiariesService(client, audit, locations, new AccessAdminService(client, audit), pricesAll, { enqueueDeletes: async () => {}, runNow: async () => {} } as unknown as StorageIntentsService),
  };
}

// Two runtime clients of one connection each: the held request keeps its
// connection inside its transaction, and the other request needs its own.
let runtime: PrismaService;
let other: PrismaService;
let owner: PrismaService;
let tenant: Tenant;
let subsidiaryId: string;
let sites: string[];
let admin: RequestUser;

beforeAll(() => {
  runtime = connect();
  other = connect();
  owner = connectOwner();
});

afterAll(async () => {
  await runtime.$disconnect();
  await other.$disconnect();
  await owner.$disconnect();
});

beforeEach(async () => {
  tenant = await createTenant();
  subsidiaryId = (
    await owner.subsidiary.create({ data: { organisationId: tenant.organisationId, legalName: 'Int delete-race subsidiary', geographyCode: 'UK' } })
  ).id;
  sites = [];
  for (const name of ['Int race site 1', 'Int race site 2']) {
    sites.push((await owner.location.create({ data: { subsidiaryId, name, geographyCode: 'UK' } })).id);
  }
  admin = { ...tenant.users.masterkey, accessibleSubsidiaryIds: [...tenant.users.masterkey.accessibleSubsidiaryIds, subsidiaryId] };
});

afterEach(async () => {
  await tenant?.cleanup();
});

const auditRows = (entityId: string) => owner.auditLog.findMany({ where: { entityId, action: 'delete' }, select: { entity: true } });

describe('a company with facilities (RD9)', () => {
  it('refuses deletion with the child-node code and keeps the company and both facilities', async () => {
    await expect(services(runtime).subsidiaries.remove(admin, subsidiaryId)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'deletion_has_children' }),
    });
    expect(await owner.subsidiary.count({ where: { id: subsidiaryId } })).toBe(1);
    expect(await owner.location.count({ where: { id: { in: sites } } })).toBe(2);
    expect(await auditRows(subsidiaryId)).toEqual([]);
  });

  it('goes once its facilities are deleted, each with its own audit row', async () => {
    for (const site of sites) await services(runtime).locations.remove(admin, site);
    await expect(services(runtime).subsidiaries.remove(admin, subsidiaryId)).resolves.toEqual({ id: subsidiaryId, deleted: true });
    for (const site of sites) expect(await auditRows(site), site).toEqual([{ entity: 'location' }]);
    expect(await auditRows(subsidiaryId)).toEqual([{ entity: 'subsidiary' }]);
  });
});

describe('a facility added while its company is being deleted', () => {
  it('waits for the delete, then finds no company: nothing is cascaded away unaudited', async () => {
    for (const site of sites) await services(runtime).locations.remove(admin, site);
    // Held after the guard counted no facility, the company's row locked.
    const hold = holdBefore(runtime, 'Subsidiary', 'delete');
    const deleting = services(hold.client).subsidiaries.remove(admin, subsidiaryId);
    await hold.reached();
    const adding = services(other).locations.create(admin, { subsidiaryId, name: 'Int late site', geographyCode: 'UK', locationType: 'office' });
    adding.catch(() => undefined);
    hold.release();

    await expect(deleting).resolves.toEqual({ id: subsidiaryId, deleted: true });
    await expect(adding).rejects.toBeDefined();
    expect(await owner.location.count({ where: { subsidiaryId } })).toBe(0);
    expect(await owner.auditLog.count({ where: { entity: 'location', action: 'create', diff: { path: ['after', 'name'], equals: 'Int late site' } } })).toBe(0);
  });
});

describe('facility deletion rechecks data and access after the request starts', () => {
  for (const change of ['record', 'withdrawal'] as const) {
    it(`preserves the site after a concurrent ${change}`, async () => {
      const actor = tenant.users.superAdmin;
      const site = await owner.location.create({ data: {
        subsidiaryId: tenant.subsidiaryId, creatorId: actor.id, name: 'Concurrent edit', geographyCode: 'UK',
      } });
      const hold = holdBefore(runtime, 'Location', 'findUnique');
      const deleting = services(hold.client).locations.remove(actor, site.id);
      const result = expect(deleting).rejects.toMatchObject({
        response: expect.objectContaining({ code: change === 'record' ? 'deletion_has_inventory' : 'location_not_found' }),
      });
      try {
        await hold.reached();
        if (change === 'record') {
          await owner.activityRecord.create({ data: recordInput(tenant, { locationId: site.id }) });
        } else {
          await owner.userSubsidiaryAccess.deleteMany({ where: { userId: actor.id, subsidiaryId: tenant.subsidiaryId } });
        }
      } finally {
        hold.release();
      }
      await result;
      expect(await owner.location.count({ where: { id: site.id } })).toBe(1);
      expect(await auditRows(site.id)).toEqual([]);
    });
  }
});

it('counts and audits each removed setup row in the company deletion transaction', async () => {
  for (const site of sites) await services(runtime).locations.remove(admin, site);
  const { organisationId } = tenant;
  const by = admin.id;
  const company = { subsidiaryId, organisationId };
  await owner.periodLock.create({ data: { subsidiaryId, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'January', lockedBy: by } });
  await owner.target.create({ data: { subsidiaryId, name: 'Reduction', basis: 'science_based', scope: 'all', baselineYear: 2025, targetYear: 2026, targetTCo2e: 0, baselineTCo2e: 10, createdBy: by } });
  await owner.subsidiaryDenominator.create({ data: { subsidiaryId, year: 2026, metric: 'revenue', value: 10, unit: 'TRY', createdBy: by } });
  await owner.networkGasComposition.create({ data: { ...company, reportingYear: 2026, densityKgPerSm3: 0.8, methaneShare: 0.9, createdBy: by, updatedBy: by } });
  await owner.bulkMapping.create({ data: { ...company, category: 'Mobile Combustion', kind: 'entity', foldedKey: 'depot', savedBy: by } });
  const { id: declarationId } = await owner.boundaryDeclaration.create({ data: { organisationId, reportingYear: 2026 } });
  const row = { ...company, declarationId };
  const locationKey = '00000000-0000-0000-0000-000000000000';
  await owner.boundaryDeclarationEntity.create({ data: { ...row, locationKey, firstMonth: 1, lastMonth: 12 } });
  await owner.boundaryDeclarationPolicy.create({ data: { ...row, category: 'fuel', level: 'company', reportingPeriod: 'monthly' } });
  await owner.boundaryDeclarationCell.create({ data: { ...row, locationKey, category: 'fuel', applicability: 'included' } });
  await owner.boundaryDeclarationSource.create({ data: { ...row, locationKey, sourceKey: randomUUID(), name: 'Fixture', scope: 1, category: 'fuel', mapping: 'mapped', applicability: 'included' } });
  for (const [idx, frozen] of [false, true].entries()) {
    const version = await owner.inventoryBoundary.create({ data: { organisationId, reportingYear: 2026, version: idx + 1, createdBy: by } });
    await owner.inventoryBoundarySubsidiary.create({ data: { boundaryId: version.id, ...company, firstMonth: 1, lastMonth: 12 } });
    if (frozen) await owner.inventoryBoundary.update({ where: { id: version.id }, data: { frozenAt: new Date() } });
  }
  const svc = services(runtime).subsidiaries;
  expect(await svc.deletionPreview(admin, subsidiaryId)).toMatchObject({ decision: { allowed: true }, counts: {
    boundaryRows: 5, bulkMappings: 1, networkGasCompositions: 1, reductionTargets: 1, intensityDenominators: 1, periodLocks: 1,
  } });
  await expect(runtime.subsidiary.delete({ where: { id: subsidiaryId } })).rejects.toThrow();
  await svc.remove(admin, subsidiaryId);
  expect(await owner.inventoryBoundarySubsidiary.count({ where: { subsidiaryId, boundary: { frozenAt: { not: null } } } })).toBe(1);
  const audit = await owner.auditLog.findMany({ where: { organisationId, userId: by, role: 'masterkey', diff: { path: ['reason'], equals: 'company deleted' } } });
  expect(audit.map(r => [r.entity, r.action]).sort()).toEqual([
    ['period_lock', 'unlock'], ['target', 'delete'], ['denominator', 'delete'], ['network_gas_composition', 'delete'], ['bulk_mapping', 'delete'],
    ...Array.from({ length: 5 }, () => ['inventory_boundary', 'delete']),
  ].sort());
  for (const event of audit) expect(event.diff).toMatchObject({ before: { subsidiary_id: subsidiaryId } });
});
