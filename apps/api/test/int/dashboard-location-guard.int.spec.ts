import { expect, it } from 'vitest';
import { istanbulMonth } from '../../src/locations/location-closure';
import { connectOwner, createTenant } from './db';
import { declareEntryCategories } from './entry-declaration-fixture';
import { startHttpApp } from './http-app';

it('keeps inherited site expectations fixed across creation and deletion until the year reopens', async () => {
  const http = await startHttpApp();
  const db = connectOwner();
  const tenant = await createTenant();
  const { subsidiaryId, organisationId, users } = tenant;
  const admin = users.masterkey.id;
  const create = (name: string) => http.call(admin, 'POST', '/locations', { subsidiaryId, name, locationType: 'office' });
  try {
    const site = await create('Existing site');
    expect(site.status, site.text).toBe(201);
    const reportingYear = Number(istanbulMonth(new Date(site.json.createdAt)).slice(0, 4));
    const route = '/locations/' + site.json.id;
    await declareEntryCategories(db, tenant, [reportingYear - 1, reportingYear], ['Electricity']);
    const close = (year: number) => db.reportingYearClosure.create({ data: {
      organisationId, scope: 'organisation', reportingYear: year, closedBy: admin, openKey: organisationId + ':' + year + ':organisation',
    } });
    await close(reportingYear - 1);
    // Both sites postdate the earlier declaration and cannot affect that year.
    const other = await create('Temporary site');
    expect(other.status, other.text).toBe(201);
    expect((await http.call(admin, 'DELETE', '/locations/' + other.json.id)).status).toBe(200);
    expect(await db.boundaryDeclarationEntity.count({ where: { subsidiaryId, locationId: { not: null } } })).toBe(0);
    const closure = await close(reportingYear);
    const audits = () => db.auditLog.count({ where: { organisationId, entity: 'location' } });
    const before = await audits();
    const preview = await http.call(admin, 'GET', route + '/deletion-preview');
    expect(preview.json.decision).toMatchObject({ allowed: false, protected: ['closedYear'] });
    const move = await http.call(admin, 'POST', '/company-tree/move', {
      target: { kind: 'location', id: site.json.id }, newParentId: tenant.otherSubsidiaryId,
    });
    for (const response of [move, await create('Blocked site'), await http.call(admin, 'DELETE', route)]) {
      expect(response.status, response.text).toBe(409);
      expect(response.json.code).toBe('reporting_year_closed');
    }
    expect(await db.location.findMany({ where: { subsidiaryId }, select: { id: true } })).toEqual([{ id: site.json.id }]);
    expect(await audits()).toBe(before);
    const reopen = await http.call(admin, 'POST', '/year-closures/' + closure.id + '/reopen', { reason: 'Correct site coverage' });
    expect(reopen.status, reopen.text).toBe(200);
    expect((await http.call(admin, 'DELETE', route)).status).toBe(200);
    expect((await create('Replacement site')).status).toBe(201);
    expect(await audits()).toBe(before + 2);
  } finally {
    await tenant.cleanup();
    await db.$disconnect();
    await http.close();
  }
}, 90000);
