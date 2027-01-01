import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { connect, connectOwner, createTenant, withRollback, type Tenant } from './db';

const owner = connectOwner();
const runtime = connect();
let home: Tenant;
let target: string;
let actor: string;
let customer: string;
let setupEvent: string;
const resident = randomUUID();
let logoPath: string;
const name = 'Int-test org staff deletion';

beforeAll(async () => {
  home = await createTenant();
  actor = home.users.masterkey.id;
  customer = home.users.standardUser.id;
  const organisation = await owner.organisation.create({ data: { legalName: name, country: 'GB', geographyCode: 'UK' } });
  target = organisation.id;
  await owner.platformStaff.create({ data: { userId: actor } });
  await owner.organisationMembership.create({
    data: { profileId: customer, organisationId: target, role: 'masterkey', acceptedAt: new Date(), acceptance: 'direct' },
  });
  const root = await owner.subsidiary.create({ data: { organisationId: target, legalName: name, geographyCode: 'UK' } });
  await owner.hiddenCompany.create({ data: { userId: customer, organisationId: target, subsidiaryId: root.id } });
  const email = `int-resident-${resident}@tonyai.test`;
  await owner.$transaction(async tx => {
    await tx.$executeRaw`SELECT set_config('tonyai.membership_pending', 'on', true)`;
    await tx.profile.create({ data: { id: resident, organisationId: target, email, fullName: 'Invited resident', role: 'super_admin' } });
  });
  await owner.organisationMembership.create({
    data: { profileId: resident, organisationId: home.organisationId, role: 'auditor', acceptedAt: new Date(), acceptance: 'direct' },
  });
  await owner.userSubsidiaryAccess.create({ data: { userId: resident, organisationId: target, subsidiaryId: root.id, role: 'super_admin' } });
  await owner.invitationIssuance.create({
    data: { profileId: resident, organisationId: target, recipientEmail: email, issuedBy: actor, issuedAt: new Date(),
      expiryBasis: 'auth_link', origin: 'invitation', audience: 'new_account', language: 'en', openKey: `${resident}:${target}`, isBootstrap: true },
  });
  logoPath = `${target}/${root.id}/${randomUUID()}.png`;
  await owner.subsidiaryLogo.create({ data: { subsidiaryId: root.id, storagePath: logoPath, fileName: 'logo.png',
    mimeType: 'image/png', sizeBytes: 1, sha256: '0'.repeat(64), uploadedBy: actor } });
  await owner.storageIntent.create({ data: {
    kind: 'delete', bucket: 'company-logos', objectPath: logoPath, reason: 'logo.company_deleted',
    organisationId: target, subsidiaryId: root.id, claimedUntil: new Date(Date.now() + 60_000),
  } });
  await owner.boundaryDeclaration.create({ data: { organisationId: target, reportingYear: 2026 } });
  const audit = await owner.auditLog.create({
    data: { organisationId: target, userId: actor, entity: 'subsidiary', action: 'create', entityId: root.id },
  });
  setupEvent = audit.id;
});

afterAll(async () => {
  try {
    if (target) {
      await owner.reportingYearClosure.deleteMany({ where: { organisationId: target } });
      await owner.auditLog.deleteMany({ where: { organisationId: target } });
      await owner.storageIntent.deleteMany({ where: { organisationId: target } });
      await owner.profile.deleteMany({ where: { id: resident } });
      await owner.organisation.deleteMany({ where: { id: target } });
    }
    await home?.cleanup();
  } finally {
    await Promise.all([runtime.$disconnect(), owner.$disconnect()]);
  }
});

it('grants execution to the API login and keeps direct deletion and the dedicated role unavailable to it', async () => {
  const privileges = await owner.$queryRaw<{ role: string; execute: boolean; member: boolean }[]>`
    SELECT rolname::text AS role,
           has_function_privilege(oid, 'public.delete_setup_organisation(uuid,uuid)', 'EXECUTE') AS execute,
           pg_has_role(oid, 'tonyai_organisation_deleter', 'MEMBER') AS member
      FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role', 'tonyai_runtime') ORDER BY rolname`;
  expect(privileges).toEqual(['anon', 'authenticated', 'service_role', 'tonyai_runtime'].map(role => ({
    role, execute: role === 'tonyai_runtime', member: false,
  })));
  await expect(runtime.$executeRaw`DELETE FROM public.organisations WHERE id = ${target}::uuid`).rejects.toThrow(/42501|TA004/);
  await expect(runtime.$executeRaw`SELECT public.delete_setup_organisation(${customer}::uuid, ${target}::uuid)`).rejects.toThrow(/staff_required/);
});

it('preserves a tenant with a closed year and permits deletion after reopening', async () => {
  const closure = await owner.reportingYearClosure.create({
    data: { organisationId: target, scope: 'organisation', reportingYear: 2026, closedBy: actor, openKey: `${target}:2026:organisation` },
  });
  try {
    await expect(runtime.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`).rejects.toThrow(/deletion_has_inventory/);
    expect(await owner.organisation.count({ where: { id: target } })).toBe(1);
    expect(await owner.platformOrganisationEvent.count({ where: { organisationId: target } })).toBe(0);
    await owner.reportingYearClosure.update({
      where: { id: closure.id },
      data: { reopenedAt: new Date(), reopenedBy: actor, reopenReason: 'Fixture reopened', openKey: null },
    });
    await withRollback(runtime, async tx => {
      await tx.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`;
      expect(await tx.organisation.count({ where: { id: target } })).toBe(0);
    });
  } finally {
    await owner.reportingYearClosure.delete({ where: { id: closure.id } });
  }
});

it.each(['before', 'after'])('retains a calculation stored only in the %s audit image', async image => {
  const result = await owner.auditLog.create({ data: {
    organisationId: target, userId: actor, entity: 'activity_record', entityId: randomUUID(), action: 'update',
    diff: { [image]: { calculation: { factorId: 'fixture-factor', tCo2e: 0 } } },
  } });
  try {
    await expect(runtime.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`).rejects.toThrow(/deletion_has_inventory/);
    expect(await owner.organisation.count({ where: { id: target } })).toBe(1);
    expect(await owner.platformOrganisationEvent.count({ where: { organisationId: target } })).toBe(0);
  } finally {
    await owner.auditLog.delete({ where: { id: result.id } });
  }
});

it('protects a numeric repricing result after the original record disappears', async () => {
  const result = await owner.auditLog.create({ data: {
    organisationId: target, entity: 'activity_record', entityId: randomUUID(), action: 'reprice',
    diff: { before: { tCo2e: 0 }, after: { tCo2e: null } },
  } });
  try {
    await expect(runtime.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`).rejects.toThrow(/deletion_has_inventory/);
  } finally {
    await owner.auditLog.delete({ where: { id: result.id } });
  }
});

it('protects a corrected approved figure (`gas-recalculation`) after the original record disappears', async () => {
  const image = (tCo2e: number) => ({ subsidiaryId: randomUUID(), calculation: { factorId: 'fixture-factor', tCo2e } });
  const result = await owner.auditLog.create({ data: {
    organisationId: target, entity: 'activity_record', entityId: randomUUID(), action: 'recalculate',
    diff: { reason: 'natural_gas_v31', operator: 'operator', before: image(2.3), after: image(2.4) },
  } });
  try {
    await expect(runtime.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`).rejects.toThrow(/deletion_has_inventory/);
  } finally {
    await owner.auditLog.delete({ where: { id: result.id } });
  }
});

it.each(['approved', 'rejected'])('preserves a legacy %s decision after its record disappeared', async status => {
  const decision = await owner.auditLog.create({
    data: { organisationId: target, userId: actor, entity: 'activity_record', entityId: randomUUID(),
      action: 'update', diff: { transition: { from: 'submitted', to: status } } },
  });
  try {
    await expect(runtime.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`).rejects.toThrow(/deletion_has_inventory/);
    expect(await owner.organisation.count({ where: { id: target } })).toBe(1);
    expect(await owner.hiddenCompany.count({ where: { organisationId: target } })).toBe(1);
    expect(await owner.platformOrganisationEvent.count({ where: { organisationId: target } })).toBe(0);
  } finally {
    await owner.auditLog.delete({ where: { id: decision.id } });
  }
});

it('does not block setup deletion for a submission or a decision of another tenant', async () => {
  await withRollback(runtime, async tx => {
    await tx.auditLog.createMany({ data: [
      { organisationId: target, userId: actor, entity: 'activity_record', entityId: randomUUID(), action: 'delete',
        diff: { before: { calculation: { factorId: null, tCo2e: null } } } },
      { organisationId: target, userId: actor, entity: 'activity_record', entityId: randomUUID(), action: 'update', diff: { transition: { to: 'submitted' } } },
      { organisationId: home.organisationId, userId: actor, entity: 'activity_record', entityId: randomUUID(), action: 'update', diff: { transition: { to: 'rejected' } } },
    ] });
    await tx.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`;
    expect(await tx.organisation.count({ where: { id: target } })).toBe(0);
  });
});

it('rolls back a completed deletion together with its history, then commits it once', async () => {
  await withRollback(runtime, async tx => {
    await tx.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`;
    expect(await tx.organisation.count({ where: { id: target } })).toBe(0);
    expect(await tx.platformOrganisationEvent.count({ where: { organisationId: target } })).toBe(1);
  });
  expect(await owner.hiddenCompany.count({ where: { organisationId: target } })).toBe(1);
  expect(await owner.platformOrganisationEvent.count({ where: { organisationId: target } })).toBe(0);
  await runtime.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${target}::uuid)`;
  expect(await owner.organisation.count({ where: { id: target } })).toBe(0);
  expect(await owner.organisationMembership.count({ where: { organisationId: target } })).toBe(0);
  expect(await owner.hiddenCompany.count({ where: { organisationId: target } })).toBe(0);
  expect(await owner.profile.findUniqueOrThrow({ where: { id: resident }, select: { organisationId: true } })).toEqual({ organisationId: null });
  expect(await owner.organisationMembership.count({ where: { profileId: resident, organisationId: home.organisationId, role: 'auditor' } })).toBe(1);
  expect(await owner.invitationIssuance.count({ where: { organisationId: target } })).toBe(0);
  expect(await owner.boundaryDeclaration.count({ where: { organisationId: target } })).toBe(0);
  expect(await owner.storageIntent.count({ where: { organisationId: target, objectPath: logoPath, kind: 'delete', claimedUntil: null } })).toBe(1);
  expect(await owner.profile.count({ where: { id: customer } })).toBe(1);
  expect(await owner.organisationMembership.count({ where: { profileId: customer, organisationId: home.organisationId } })).toBe(1);
  expect(await owner.issuedOrganisationId.count({ where: { id: target } })).toBe(1);
  expect(await owner.auditLog.count({ where: { id: setupEvent, organisationId: target } })).toBe(1);
  expect(await owner.auditLog.count({ where: {
    organisationId: target, userId: actor, entityId: resident, entity: 'subsidiary_access', action: 'delete',
  } })).toBe(1);
  expect(await owner.platformOrganisationEvent.findMany({ where: { organisationId: target } })).toMatchObject([
    { actorId: actor, organisationName: name, action: 'delete' },
  ]);
  await expect(runtime.auditLog.create({ data: {
    organisationId: target, userId: actor, entity: 'activity_record', entityId: randomUUID(), action: 'update',
    diff: { transition: { from: 'submitted', to: 'rejected' } },
  } })).rejects.toThrow(/23503|foreign key/i);
  await expect(runtime.auditLog.create({ data: {
    organisationId: target, userId: actor, entity: 'activity_record', entityId: randomUUID(), action: 'update',
    diff: { after: { calculation: { factorId: 'fixture-factor', tCo2e: 0 } } },
  } })).rejects.toThrow(/23503|foreign key/i);

});
