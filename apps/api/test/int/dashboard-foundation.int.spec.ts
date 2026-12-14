import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { connect, connectOwner, createRecord, createTenant, type Tenant } from './db';

const owner = connectOwner();
const runtime = connect();
let tenant: Tenant;
beforeEach(async () => { tenant = await createTenant(); });
afterEach(async () => { await tenant?.cleanup(); });
afterAll(async () => { await Promise.all([owner.$disconnect(), runtime.$disconnect()]); });

it('supports old retirement, confirmation and reopen without changing priced history', async () => {
  const { subsidiaryId, users } = tenant;
  const { id } = await owner.location.create({ data: { subsidiaryId, geographyCode: 'UK', name: 'Operating site' } });
  const record = await createRecord(owner, tenant, { locationId: id }, { priced: true });
  expect(record.calculation).toBeTruthy();
  const where = { id };
  const month = (date: string) => runtime.location.update({ where, data: { lastOperatingMonth: new Date(date) } });
  const invalid = /locations_last_operating_month_check/;
  await expect(month('2026-03-01')).rejects.toThrow(invalid);
  const legacy = { retiredAt: new Date(), retiredBy: null };
  await runtime.location.update({ where, data: legacy });
  expect(await month('2026-03-01')).toMatchObject({ ...legacy, lastOperatingMonth: new Date('2026-03-01') });
  await runtime.location.update({ where, data: { retiredAt: null, lastOperatingMonth: null } });
  const retired = { retiredAt: new Date(), retiredBy: users.masterkey.id };
  expect(await runtime.location.update({ where, data: retired })).toMatchObject({ ...retired, lastOperatingMonth: null });
  for (const date of ['1999-12-01', '2026-03-02', '2101-01-01']) await expect(month(date)).rejects.toThrow(invalid);
  for (const date of ['2000-01-01', '2100-12-01', '2026-03-01']) {
    expect(await month(date)).toMatchObject({ ...retired, lastOperatingMonth: new Date(date) });
  }
  const enter = () => createRecord(runtime, tenant, { locationId: id, periodValue: 'February' });
  await expect(enter()).rejects.toThrow(/TA019|entity_closed_to_data_entry/);
  await expect(runtime.location.update({ where, data: { retiredAt: null, retiredBy: null } })).rejects.toThrow(invalid);
  const cleared = { retiredAt: null, retiredBy: null, lastOperatingMonth: null };
  expect(await runtime.location.update({ where, data: cleared })).toMatchObject(cleared);
  await enter();
  expect(await owner.activityRecord.findUniqueOrThrow({ where: { id: record.id } })).toEqual(record);
  expect(await owner.subsidiary.findUniqueOrThrow({ where: { id: subsidiaryId } })).toMatchObject({ retiredAt: null, retiredBy: null });
});

it('isolates annual Water choices and applies declaration guards to runtime writes', async () => {
  const { organisationId, subsidiaryId, otherSubsidiaryId, users } = tenant;
  const staff = users.masterkey.id;
  const entity = runtime.boundaryDeclarationEntity;
  const header = (reportingYear: number) => runtime.boundaryDeclaration.create({ data: { organisationId, reportingYear } });
  const first = await header(2025);
  const second = await header(2026);
  const company = { declarationId: first.id, organisationId, subsidiaryId,
    locationKey: '00000000-0000-0000-0000-000000000000', firstMonth: 1, lastMonth: 12 };
  expect((await entity.create({ data: company })).waterSelected).toBeNull();
  const choose = (waterSelected: boolean) => entity.updateMany({ where: company, data: { waterSelected } });
  expect(await choose(true)).toEqual({ count: 1 });
  const sibling = { ...company, subsidiaryId: otherSubsidiaryId };
  const next = { ...company, declarationId: second.id };
  for (const data of [sibling, next]) await entity.create({ data: { ...data, waterSelected: false } });
  await expect(entity.create({ data: company })).rejects.toMatchObject({ code: 'P2002' });
  const site = await owner.location.create({ data: { subsidiaryId, name: 'Closed', geographyCode: 'UK',
    retiredBy: staff, retiredAt: new Date(), lastOperatingMonth: new Date('2025-03-01') } });
  for (const waterSelected of [false, true]) {
    await expect(entity.create({ data: { ...company, locationKey: site.id, locationId: site.id, waterSelected } }))
      .rejects.toThrow(/water_company_check/);
  }
  const associate = await owner.subsidiary.create({ data: { organisationId, parentId: subsidiaryId,
    legalName: 'Associate', geographyCode: 'UK', control: 'associate' } });
  await expect(entity.create({ data: { ...company, subsidiaryId: associate.id, waterSelected: true } })).rejects.toThrow(/TA022/);
  const makeCompany = (legalName: string) => owner.subsidiary.create({ data: {
    organisationId, parentId: subsidiaryId, legalName, geographyCode: 'UK', nodeType: 'company',
  } });
  const declared = await makeCompany('Declared');
  const undeclared = await makeCompany('Undeclared');
  const declaredKey = { ...company, subsidiaryId: declared.id };
  await entity.create({ data: { ...declaredKey, waterSelected: true } });
  const changeControl = (id: string) => owner.subsidiary.update({ where: { id }, data: { control: 'associate' } });
  expect(await changeControl(undeclared.id)).toMatchObject({ control: 'associate' });
  await expect(changeControl(declared.id)).rejects.toThrow(/control_change_blocked/);
  await expect(owner.subsidiary.update({ where: { id: declared.id }, data: { nodeType: 'sector_group' } }))
    .rejects.toThrow(/node_type_fixed/);
  await expect(runtime.$executeRaw`UPDATE boundary_declaration_entities SET subsidiary_id = subsidiary_id WHERE false`)
    .rejects.toThrow(/42501|permission denied/i);
  // Use the owner to reach the UPDATE trigger. The runtime cannot update subsidiary_id.
  await expect(owner.boundaryDeclarationEntity.updateMany({ where: declaredKey, data: { subsidiaryId: associate.id } }))
    .rejects.toThrow(/TA022/);
  expect(await entity.findFirstOrThrow({ where: declaredKey })).toMatchObject({ waterSelected: true });
  const outside = await createTenant();
  try {
    await expect(entity.create({ data: { ...company, subsidiaryId: outside.subsidiaryId, waterSelected: true } })).rejects.toThrow(/TA022/);
    await expect(entity.create({ data: { ...company, organisationId: outside.organisationId,
      subsidiaryId: outside.subsidiaryId, waterSelected: true } })).rejects.toMatchObject({ code: 'P2003' });
  } finally { await outside.cleanup(); }

  await owner.platformStaff.create({ data: { userId: staff } });
  const archive = (value: boolean) => runtime.$executeRaw`SELECT public.set_organisation_archive(${staff}::uuid, ${organisationId}::uuid, ${value})`;
  try {
    await archive(true);
    await expect(choose(false)).rejects.toThrow(/TA036/);
  } finally {
    await archive(false);
    await owner.platformStaff.delete({ where: { userId: staff } });
  }
  await owner.reportingYearClosure.create({ data: { organisationId, scope: 'organisation', reportingYear: 2025,
    closedBy: staff, openKey: organisationId + ':2025:organisation' } });
  await expect(choose(false)).rejects.toThrow(/TA033/);
  expect(await entity.updateMany({ where: next, data: { waterSelected: true } })).toEqual({ count: 1 });
  for (const where of [company, sibling, next]) {
    expect((await entity.findFirstOrThrow({ where })).waterSelected).toBe(where !== sibling);
  }
});
