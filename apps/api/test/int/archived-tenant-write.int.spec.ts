import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import {
  addMember, backendPid, connect, connectOwner, createTenant, deferred, recordInput, refusal,
  serviceRest, settledOrBlocked, withRollback, type Tenant,
} from './db';

const owner = connectOwner();
const staff = connect();
const worker = connect();
let tenant: Tenant;
let other: Tenant;
let pending: string;
let actor: string;
let workerPid: number;

beforeAll(async () => {
  tenant = await createTenant();
  other = await createTenant();
  actor = other.users.masterkey.id;
  await owner.platformStaff.create({ data: { userId: actor } });
  pending = (await addMember(owner, tenant, 'masterkey', { invitation: 'pending' })).id;
  workerPid = await backendPid(worker);
});

function archive(value: boolean) {
  return staff.$executeRaw`SELECT public.set_organisation_archive(${actor}::uuid, ${tenant.organisationId}::uuid, ${value})`;
}

afterEach(async () => {
  if (actor) await archive(false);
});

afterAll(async () => {
  try {
    await tenant?.cleanup();
    await other?.cleanup();
  } finally {
    await Promise.all([owner.$disconnect(), staff.$disconnect(), worker.$disconnect()]);
  }
});

it('blocks tenant mutations from existing runtime and direct sessions, including pending invitations and company-linked rows', async () => {
  const id = tenant.organisationId;
  await archive(true);
  expect(await worker.subsidiary.count({ where: { organisationId: id } })).toBe(2);
  await expect(worker.activityRecord.create({ data: recordInput(tenant) })).rejects.toThrow(/TA036|organisation_archived/);
  expect(await refusal(await serviceRest('PATCH', `subsidiaries?id=eq.${tenant.subsidiaryId}`, {
    legal_name: 'Archived mutation',
  }))).toEqual({ ok: false, code: 'TA036' });
  await expect(worker.organisationMembership.update({
    where: { profileId_organisationId: { profileId: pending, organisationId: id } },
    data: { acceptedAt: new Date(), acceptance: 'invitation' },
  })).rejects.toThrow(/TA036|organisation_archived/);
  expect(await owner.organisationMembership.findUniqueOrThrow({
    where: { profileId_organisationId: { profileId: pending, organisationId: id } },
    select: { acceptedAt: true },
  })).toEqual({ acceptedAt: null });
  await expect(worker.storageIntent.create({ data: {
    kind: 'upload', bucket: 'company-logos', objectPath: `${id}/archived-upload`, reason: 'logo.upload', organisationId: id,
  } })).rejects.toThrow(/TA036|organisation_archived/);
  // An old session may still carry an unrelated, writable membership.
  await withRollback(worker, tx => tx.activityRecord.create({ data: recordInput(other) }));
  await archive(false);
  await withRollback(worker, tx => tx.activityRecord.create({ data: recordInput(tenant) }));
});

it('returns the ordinary direct-client refusal for an inaccessible company whether active or archived', async () => {
  async function directWrite() {
    return owner.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      const subject = other.users.masterkey.id;
      await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${subject}, true),
        set_config('request.jwt.claims', ${JSON.stringify({ sub: subject, role: 'authenticated' })}, true)`;
      await tx.$executeRaw`INSERT INTO public.targets
        (id, subsidiary_id, name, basis, scope, baseline_year, baseline_tco2e, target_year, target_tco2e, created_by, updated_at)
        VALUES (gen_random_uuid(), ${tenant.subsidiaryId}::uuid, 'Direct target', 'internal_annual', 'all',
          2025, 100, 2026, 90, ${subject}::uuid, now())`;
    });
  }
  await expect(directWrite()).rejects.toThrow(/row-level security policy/i);
  await archive(true);
  await expect(directWrite()).rejects.toThrow(/row-level security policy/i);
});

it('keeps identity preferences, notice/read audit and pending object cleanup available', async () => {
  const id = tenant.organisationId;
  const userId = tenant.users.masterkey.id;
  const intent = await owner.storageIntent.create({ data: {
    kind: 'upload', bucket: 'company-logos', objectPath: `${id}/before-archive`, reason: 'logo.upload', organisationId: id,
  } });
  await archive(true);
  await withRollback(worker, async tx => {
    await tx.profile.update({ where: { id: userId }, data: { language: 'tr' } });
    await tx.auditLog.createMany({ data: [
      { userId, organisationId: id, entity: 'profile', entityId: userId, action: 'update',
        diff: { before: { language: 'en' }, after: { language: 'tr' } } },
      { userId, organisationId: id, entity: 'consent', entityId: userId, action: 'create' },
      { userId, organisationId: id, entity: 'report', action: 'generate' },
    ] });
    await tx.storageIntent.update({ where: { id: intent.id }, data: { kind: 'delete' } });
  });
});

it('serializes a previously opened writer with a concurrent archive and reads the committed archive state', async () => {
  const acquired = deferred();
  const release = deferred();
  const id = tenant.organisationId;
  const archiving = staff.$transaction(async tx => {
    await tx.$executeRaw`SELECT public.set_organisation_archive(${actor}::uuid, ${id}::uuid, true)`;
    acquired.resolve();
    await release.promise;
  }, { timeout: 15_000 });
  await Promise.race([acquired.promise, archiving]);
  const writing = worker.activityRecord.create({ data: recordInput(tenant) }).then(row => row.id);
  try {
    expect(await settledOrBlocked(writing, workerPid, owner)).toBe('blocked');
  } finally {
    release.resolve();
    await archiving;
  }
  await expect(writing).rejects.toThrow(/TA036|organisation_archived/);
  expect(await owner.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(0);
});

it('rejects a repeatable-read write whose snapshot predates an archive', async () => {
  const organisationId = tenant.organisationId;
  const where = { organisationId, entity: 'organisation', entityId: organisationId, action: 'update' };
  const before = await owner.auditLog.count({ where });
  await expect(worker.$transaction(async tx => {
    const state = await tx.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { archivedAt: true } });
    expect(state.archivedAt).toBeNull();
    await archive(true);
    // This audit has no tenant FK. Only the archive lifecycle lock can
    // reject a write made against the now-stale, still-active snapshot.
    await tx.auditLog.create({ data: { ...where, userId: tenant.users.masterkey.id } });
  }, { isolationLevel: 'RepeatableRead' })).rejects.toMatchObject({ code: 'P2034' });
  expect(await owner.auditLog.count({ where })).toBe(before);
});

it('checks both old and new owning companies when a row changes parent', async () => {
  const makeTarget = (t: Tenant) => owner.target.create({ data: {
    subsidiaryId: t.subsidiaryId, name: 'Archive guard fixture', scope: 'all', basis: 'internal_annual',
    baselineYear: 2025, baselineTCo2e: 100, targetYear: 2026, targetTCo2e: 90, createdBy: t.users.masterkey.id,
  } });
  const [inside, outside] = await Promise.all([makeTarget(tenant), makeTarget(other)]);
  await archive(true);
  for (const [row, company] of [[inside, other.subsidiaryId], [outside, tenant.subsidiaryId]] as const) {
    await expect(worker.target.update({ where: { id: row.id }, data: { subsidiaryId: company } })).rejects.toThrow(/TA036|organisation_archived/);
    expect((await owner.target.findUniqueOrThrow({ where: { id: row.id } })).subsidiaryId).toBe(row.subsidiaryId);
  }
});

it('waits for a write already admitted before committing archive', async () => {
  const acquired = deferred();
  const release = deferred();
  const staffPid = await backendPid(staff);
  const name = 'Writer committed before archive';
  const writing = worker.$transaction(async tx => {
    await tx.subsidiary.update({ where: { id: tenant.subsidiaryId }, data: { legalName: name } });
    acquired.resolve();
    await release.promise;
    // The archive is waiting. An already-admitted transaction can still
    // acquire the tenant FK lock it needs for its next write.
    await tx.subsidiary.create({ data: {
      organisationId: tenant.organisationId, legalName: 'Second admitted write', geographyCode: 'TR',
    } });
  }, { timeout: 15_000 });
  await Promise.race([acquired.promise, writing]);
  const archiving = archive(true).then(result => result);
  try {
    expect(await settledOrBlocked(archiving, staffPid, owner)).toBe('blocked');
  } finally {
    release.resolve();
    await Promise.all([writing, archiving]);
  }
  expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: tenant.subsidiaryId } })).legalName).toBe(name);
});

it.each([
  { label: 'approval', action: 'approve', diff: {} },
  { label: 'review transition', action: 'update', diff: { transition: { from: 'submitted', to: 'rejected' } } },
  { label: 'stored result', action: 'update', diff: { after: { calculation: { factorId: 'fixture-factor', tCo2e: 0 } } } },
])('waits for admitted $label evidence before staff deletion', async ({ action, diff }) => {
  const id = tenant.organisationId;
  const acquired = deferred();
  const release = deferred();
  const staffPid = await backendPid(staff);
  const decision = worker.$transaction(async tx => {
    const row = await tx.auditLog.create({ data: {
      organisationId: id, userId: actor, entity: 'activity_record', entityId: id, action, diff,
    } });
    acquired.resolve();
    await release.promise;
    return row.id;
  }, { timeout: 15_000 });
  await Promise.race([acquired.promise, decision]);
  const deleting = staff.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${id}::uuid)`;
  try {
    expect(await settledOrBlocked(deleting, staffPid, owner)).toBe('blocked');
  } finally {
    release.resolve();
  }
  const auditId = await decision;
  try {
    await expect(deleting).rejects.toThrow(/deletion_has_inventory/);
    expect(await owner.organisation.count({ where: { id } })).toBe(1);
  } finally {
    await owner.auditLog.delete({ where: { id: auditId } });
  }
});

it('returns a retryable delete conflict if an in-flight writer already holds the company row', async () => {
  const id = tenant.organisationId;
  await owner.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM public.subsidiaries WHERE id = ${tenant.subsidiaryId}::uuid FOR UPDATE`;
    await expect(staff.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${id}::uuid)`)
      .rejects.toThrow(/40001|write conflict/);
  });
  expect(await owner.organisation.count({ where: { id } })).toBe(1);
});

it.each(['ReadCommitted', 'RepeatableRead'] as const)('refuses a pending upload when deletion wins under %s', async isolationLevel => {
  const { id } = await owner.organisation.create({ data: { legalName: 'Retiring upload tenant', country: 'TR', geographyCode: 'TR' } });
  const snapshot = deferred();
  const deleted = deferred();
  const release = deferred();
  const upload = worker.$transaction(async tx => {
    await tx.organisation.findUniqueOrThrow({ where: { id } });
    snapshot.resolve();
    await deleted.promise;
    await tx.storageIntent.create({ data: {
      kind: 'upload', bucket: 'company-logos', objectPath: `${id}/late-upload`, reason: 'logo.upload', organisationId: id,
    } });
  }, { isolationLevel, timeout: 15_000 });
  await Promise.race([snapshot.promise, upload]);
  const deleting = staff.$transaction(async tx => {
    await tx.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${id}::uuid)`;
    deleted.resolve();
    await release.promise;
  }, { timeout: 15_000 });
  try {
    await Promise.race([deleted.promise, deleting]);
    expect(await settledOrBlocked(upload, workerPid, owner)).toBe('blocked');
  } finally {
    release.resolve();
    await deleting;
  }
  await expect(upload).rejects.toMatchObject({ code: isolationLevel === 'ReadCommitted' ? 'P2003' : 'P2034' });
  expect(await owner.storageIntent.count({ where: { organisationId: id } })).toBe(0);
});

it('returns a retryable archive conflict while a tenant transaction updates onboarding', async () => {
  const id = tenant.organisationId;
  await withRollback(worker, async tx => {
    await tx.organisation.update({ where: { id }, data: { onboardingCompletedAt: new Date() } });
    await expect(archive(true)).rejects.toThrow(/40001|write conflict/);
    await tx.auditLog.create({ data: { organisationId: id, userId: actor, entity: 'organisation', action: 'update', entityId: id } });
  });
  expect((await owner.organisation.findUniqueOrThrow({ where: { id } })).archivedAt).toBeNull();
});

it('permits authorised deletion of an archived setup-only tenant without recording a restore', async () => {
  const id = tenant.organisationId;
  await archive(true);
  const restores = await owner.platformOrganisationEvent.count({ where: { organisationId: id, action: 'restore' } });
  await withRollback(staff, async tx => {
    await tx.$executeRaw`SELECT public.delete_setup_organisation(${actor}::uuid, ${id}::uuid)`;
    expect(await tx.organisation.count({ where: { id } })).toBe(0);
    expect(await tx.platformOrganisationEvent.count({ where: { organisationId: id, action: 'restore' } })).toBe(restores);
  });
  expect((await owner.organisation.findUniqueOrThrow({ where: { id } })).archivedAt).toBeInstanceOf(Date);
});
