import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { connectOwner, connect, createTenant, type Tenant } from './db';

const owner = connectOwner();
const runtime = connect();
let tenant: Tenant;
beforeAll(async () => { tenant = await createTenant(); });
afterAll(async () => {
  await tenant?.cleanup();
  await Promise.all([owner.$disconnect(), runtime.$disconnect()]);
});

it('isolates hidden selections, binds company to tenant and grants no staff authority by membership', async () => {
  const userId = tenant.users.masterkey.id;
  const organisationId = tenant.organisationId;
  const subsidiaryId = tenant.subsidiaryId;
  await runtime.hiddenOrganisation.create({ data: { userId, organisationId } });
  await runtime.hiddenCompany.create({ data: { userId, organisationId, subsidiaryId } });
  await expect(runtime.hiddenCompany.create({ data: { userId, organisationId, subsidiaryId } })).rejects.toMatchObject({ code: 'P2002' });
  await expect(runtime.hiddenCompany.create({ data: { userId: tenant.users.auditor.id, organisationId: randomUUID(), subsidiaryId } })).rejects.toMatchObject({ code: 'P2003' });
  for (const subject of [userId, tenant.users.auditor.id]) {
    await owner.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$queryRaw`SELECT set_config('request.jwt.claim.sub', ${subject}, true), set_config('request.jwt.claims', ${JSON.stringify({ sub: subject })}, true)`;
      const expected = subject === userId ? 1 : 0;
      expect(await tx.hiddenOrganisation.count({ where: { organisationId } })).toBe(expected);
      expect(await tx.hiddenCompany.count({ where: { subsidiaryId } })).toBe(expected);
    });
  }
  expect(await runtime.platformStaff.count({ where: { userId } })).toBe(0);
  const privileges = await owner.$queryRaw<{ staff: boolean; change: boolean; remove: boolean }[]>`
    SELECT has_table_privilege('authenticated','platform_staff','INSERT') AS staff,
           has_table_privilege('tonyai_runtime','platform_organisation_events','UPDATE') AS change,
           has_table_privilege('tonyai_runtime','platform_organisation_events','DELETE') AS remove`;
  expect(privileges).toEqual([{ staff: false, change: false, remove: false }]);
  expect(await owner.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { archivedAt: true } })).toEqual({ archivedAt: null });
  await expect(owner.organisation.update({ where: { id: organisationId }, data: { id: randomUUID() } })).rejects.toThrow(/TA035/);
});
