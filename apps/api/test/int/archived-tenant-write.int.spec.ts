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
