import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { connect, connectOwner, createTenant, withRollback, type Tenant } from './db';

const owner = connectOwner();
const runtime = connect(2);
const staff = randomUUID();
let tenant: Tenant;

beforeAll(async () => {
  tenant = await createTenant();
  await owner.profile.create({ data: { id: staff, email: `int-staff-${staff}@tonyai.test`, fullName: 'Staff fixture' } });
  await owner.platformStaff.create({ data: { userId: staff } });
});

afterAll(async () => {
  try {
    if (tenant) {
      await owner.$executeRaw`SELECT public.set_organisation_archive(${staff}::uuid, ${tenant.organisationId}::uuid, false)`;
      await tenant.cleanup();
    }
    await owner.profile.deleteMany({ where: { id: staff } });
  } finally {
    await Promise.all([owner.$disconnect(), runtime.$disconnect()]);
  }
});

it('records one persisted name per staff transition, including for a staff identity with no memberships', async () => {
  const id = tenant.organisationId;
  const original = await owner.organisation.findUniqueOrThrow({ where: { id } });
  const setArchive = (value: boolean) => runtime.$executeRaw`SELECT public.set_organisation_archive(${staff}::uuid, ${id}::uuid, ${value})`;
  await Promise.all([setArchive(true), setArchive(true)]);
  expect((await owner.organisation.findUniqueOrThrow({ where: { id } })).archivedAt).toBeInstanceOf(Date);
  await setArchive(false);
  await setArchive(false);
  await owner.organisation.update({ where: { id }, data: { legalName: 'Renamed staff fixture' } });
  await setArchive(true);
  await setArchive(false);
  const events = await owner.platformOrganisationEvent.findMany({ where: { organisationId: id }, orderBy: { createdAt: 'asc' },
    select: { actorId: true, action: true, organisationName: true } });
  expect(events).toEqual([original.legalName, 'Renamed staff fixture'].flatMap(organisationName =>
    ['archive', 'restore'].map(action => ({ actorId: staff, action, organisationName }))));
});

it('refuses customer authority, disabled staff and direct archive-state writes', async () => {
  const id = tenant.organisationId;
  for (const user of Object.values(tenant.users)) {
    await expect(runtime.$executeRaw`SELECT public.set_organisation_archive(${user.id}::uuid, ${id}::uuid, true)`).rejects.toThrow(/staff_required/);
  }
  await withRollback(owner, async tx => {
    await tx.profile.update({ where: { id: staff }, data: { disabledAt: new Date() } });
    await expect(tx.$executeRaw`SELECT public.require_enabled_staff(${staff}::uuid)`).rejects.toThrow(/staff_required/);
  });
  await expect(runtime.$executeRaw`UPDATE public.organisations SET archived_at = now() WHERE id = ${id}::uuid`).rejects.toThrow(/42501/);
  await expect(runtime.$executeRaw`SELECT public.set_organisation_archive(${staff}::uuid, ${randomUUID()}::uuid, true)`).rejects.toThrow(/organisation_not_found/);
});

it('holds authority through the write and observes staff revocation on the next transaction', async () => {
  await runtime.$transaction(async tx => {
    await tx.$executeRaw`SELECT public.require_enabled_staff(${staff}::uuid)`;
    await expect(owner.$transaction(async revoke => {
      await revoke.$executeRawUnsafe("SET LOCAL lock_timeout = '300ms'");
      await revoke.platformStaff.delete({ where: { userId: staff } });
    })).rejects.toThrow(/lock timeout|55P03/i);
  });
  await owner.platformStaff.delete({ where: { userId: staff } });
  try {
    await expect(runtime.$executeRaw`SELECT public.require_enabled_staff(${staff}::uuid)`).rejects.toThrow(/staff_required/);
  } finally {
    await owner.platformStaff.create({ data: { userId: staff } });
  }
});
