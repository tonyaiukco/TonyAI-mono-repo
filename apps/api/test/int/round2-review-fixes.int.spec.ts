import { createApprovalTenant } from './tr-releases';
/**
 * phase3-round2-access-tree-and-upload (PR2): the independent reviews'
 * findings (security-rls, architect, qa-auditor; commit 84515994 and
 * migration 20261206150000_phase3_round2_review_fixes) on the real database,
 * the services on the RUNTIME role and the routes through the real
 * application:
 *  1. tenant_principal() reads accepted memberships only;
 *  2. a cancelled pre-PR2 invitation is never accepted or reopened;
 *  3. final states (TA032) for generations, acceptance and restores;
 *  4. a retired company takes no child company and no facility;
 *  5. an identity invited from another organisation discloses nothing;
 *  6. acceptance against cancel/resend under concurrency;
 *  7. an operator re-enable after a submission leaves its route unproven;
 *  8. stored routes where today's live rule would route elsewhere.
 * Synthetic tenants only, removed after each test.
 */
import { randomUUID } from 'node:crypto';
import { ActivityRecordStatus, Prisma, UserRole } from '@tonyai/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService, INVITE_REFUSALS_PER_HOUR } from '../../src/auth/access-admin.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { errorCodeOf } from '../../src/common/api-error';
import { MailService, type MailConfig, type MailTransport } from '../../src/mail/mail.service';
import { OnboardingOperator } from '../../src/onboarding/onboarding-operator';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { AuthAdminService } from '../../src/users/auth-admin.service';
import { InvitationAcceptanceService } from '../../src/users/invitation-acceptance.service';
import { InvitationDeliveryService } from '../../src/users/invitation-delivery.service';
import { PasswordResetService } from '../../src/users/password-reset.service';
import { UsersQueryService } from '../../src/users/users-query.service';
import { addMember, attachEvidence, connect, connectOwner, createRecord, withRollback, type Tenant } from './db';
import { startHttpApp, type HttpApp } from './http-app';
import { lifecycleServices } from './services';

const MAIL: MailConfig = { host: '127.0.0.1', port: 2525, secure: false, from: 'TonyAI <int@tonyai.test>', appUrl: 'http://localhost:3000' };

let runtime: PrismaService;
let owner: PrismaService;
let http: HttpApp;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  runtime = connect(6);
  owner = connectOwner(2);
  http = await startHttpApp();
}, 120_000);

afterAll(async () => {
  await http?.close();
  await Promise.all([runtime?.$disconnect(), owner?.$disconnect()]);
});

beforeEach(async () => {
  A = await createApprovalTenant();
  B = await createApprovalTenant();
});

afterEach(async () => {
  const people = [...(A?.profileIds ?? []), ...(B?.profileIds ?? [])];
  await owner.auditLog.deleteMany({ where: { entityId: { in: people }, organisationId: null } });
  await Promise.all([A?.cleanup(), B?.cleanup()]);
}, 60_000);

const access = () => new AccessAdminService(runtime, new AuditService(runtime));
const acceptance = () => new InvitationAcceptanceService(runtime, new AuthAdminService(), new AuditService(runtime));
const query = () => new UsersQueryService(runtime);
const codeOf = async (p: Promise<unknown>) => errorCodeOf(await p.then(() => null, (e: unknown) => e));
const membership = (profileId: string, organisationId: string) =>
  owner.organisationMembership.findUnique({ where: { profileId_organisationId: { profileId, organisationId } } });

/** A raw statement's SQLSTATE and message (null when it succeeded). */
async function refusal(statement: Promise<unknown>): Promise<{ state: string | undefined; message: string } | null> {
  const error = await statement.then(() => null, (e: unknown) => e);
  if (!error) return null;
  const known = error as { meta?: { code?: string; message?: string }; message?: string };
  return { state: known.meta?.code, message: `${known.meta?.message ?? ''} ${known.message ?? ''}` };
}

/** An existing identity's generation delivered (no Auth step) into memory: the link's secret. */
async function deliver(generationId: string): Promise<string> {
  const texts: string[] = [];
  const transport: MailTransport = { sendMail: vi.fn(async (m: { text: string }) => { texts.push(m.text); return {} as never; }) as never };
  const outcome = await new InvitationDeliveryService({ isHeld: async () => false } as never, new MailService(transport, MAIL), {} as never).deliver(runtime, generationId);
  expect(outcome).toEqual({ delivered: true });
  return /\/invitation#token=([A-Za-z0-9_-]{43})/.exec(texts[0]!)![1]!;
}
/** `person` (an identity of another organisation) invited into `tenant`; its generation. */
async function inviteInto(tenant: Tenant, person: { email: string }, role: UserRole, grants: { subsidiaryId: string; categories: string[] }[] = [], over: { fullName?: string; language?: 'en' | 'tr' } = {}) {
  const outcome = await access().inviteMember(tenant.users.masterkey, {
    email: person.email, fullName: over.fullName ?? 'Typed Name', role, language: over.language ?? 'en', access: grants as never,
  });
  if (outcome.kind !== 'invited') throw new Error(outcome.kind);
  return outcome.generationId;
}
/** A profile homed in `tenant` with a PENDING home membership (as an invitation leaves it), and optionally a legacy generation. */
async function pendingProfile(tenant: Tenant, legacy?: { open: boolean }) {
  const id = randomUUID();
  const email = `int-pending-${id.slice(0, 8)}@tonyai.test`;
  await owner.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('tonyai.membership_pending', 'on', true)`;
    await tx.profile.create({ data: { id, email, fullName: 'Pending', role: UserRole.auditor, organisationId: tenant.organisationId } });
  });
  tenant.profileIds.push(id);
  if (legacy) {
    await owner.invitationIssuance.create({ data: {
      profileId: id, organisationId: tenant.organisationId, recipientEmail: email, issuedBy: tenant.users.masterkey.id,
      issuedAt: new Date(Date.now() - 3_600_000), expiryBasis: 'auth_link', origin: 'migration', audience: 'new_account',
      ...(legacy.open ? { openKey: `${id}:${tenant.organisationId}` } : { cancelledAt: new Date(Date.now() - 1_800_000) }),
    } });
  }
  const user: RequestUser = { id, email, fullName: 'Pending', role: UserRole.auditor, organisationId: tenant.organisationId, accessibleSubsidiaryIds: [] };
  return user;
}

// ── 1 ────────────────────────────────────────────────────────────────────────

describe('1. tenant_principal() reads accepted memberships only', () => {
  /** `fn` as `authenticated` for `userId` (PostgREST's role), always rolled back. */
  const asClient = <T>(userId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) => withRollback(owner, async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
    await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${userId}, true),
                                set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: 'authenticated' })}, true)`;
    return fn(tx);
  });
  const read = (userId: string) => asClient(userId, async (tx) => ({
    principal: await tx.$queryRawUnsafe<{ organisation_id: string }[]>('SELECT organisation_id::text FROM tenant_principal()'),
    subsidiaries: (await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id::text FROM subsidiaries ORDER BY id')).map((r) => r.id),
    organisations: (await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id::text FROM organisations ORDER BY id')).map((r) => r.id),
  }));

  it('a person whose only membership is pending reads nothing; one accepted in A and pending in B still reads A', async () => {
    const pending = await pendingProfile(A);
    expect(await read(pending.id)).toEqual({ principal: [], subsidiaries: [], organisations: [] });

    const person = A.users.masterkey;
    const before = await read(person.id);
    expect(before.principal).toEqual([{ organisation_id: A.organisationId }]);
    expect(before.subsidiaries).toEqual(expect.arrayContaining([A.subsidiaryId, A.otherSubsidiaryId]));
    await inviteInto(B, person, UserRole.auditor);
    expect(await membership(person.id, B.organisationId)).toMatchObject({ acceptedAt: null });
    const after = await read(person.id);
    expect(after).toEqual(before);
    expect(after.subsidiaries).not.toContain(B.subsidiaryId);
    expect(after.organisations).toEqual([A.organisationId]);
  });
});

// ── 2 ────────────────────────────────────────────────────────────────────────

describe('2. a cancelled pre-PR2 invitation', () => {
  it('is accepted by nothing and reopened by no reset; an open legacy generation is still accepted on the legacy path', async () => {
    const cancelled = await pendingProfile(A, { open: false });
    const answer = await http.call(cancelled.id, 'POST', '/invitations/accept', {});
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toEqual({ organisationId: null });
    expect(await membership(cancelled.id, A.organisationId)).toMatchObject({ acceptedAt: null });
    expect(await owner.invitationIssuance.count({ where: { profileId: cancelled.id } })).toBe(1);
    expect(await owner.auditLog.count({ where: { entityId: cancelled.id, action: 'accept' } })).toBe(0);

    const sent: unknown[] = [];
    const transport: MailTransport = { sendMail: vi.fn(async (m: unknown) => { sent.push(m); return {} as never; }) as never };
    const resets = new PasswordResetService(runtime, new AuthAdminService(), new MailService(transport, MAIL), new AuditService(runtime), {} as never);
    expect(await resets.run(cancelled.email)).toBe('skipped');
    expect(sent).toEqual([]);
    expect(await owner.auditLog.count({ where: { entityId: cancelled.id, action: 'password_reset' } })).toBe(0);
    expect((await owner.profile.findUniqueOrThrow({ where: { id: cancelled.id } })).recoverySentAt).toBeNull();

    const open = await pendingProfile(A, { open: true });
    // The same recipient also holds an open legacy invitation in an archived tenant.
    await owner.organisationMembership.create({ data: { profileId: open.id, organisationId: B.organisationId, role: 'auditor' } });
    await owner.invitationIssuance.create({ data: { profileId: open.id, organisationId: B.organisationId, recipientEmail: open.email,
      issuedAt: new Date(), issuedBy: B.users.masterkey.id, expiryBasis: 'auth_link', origin: 'migration', audience: 'existing_identity', openKey: `${open.id}:${B.organisationId}` } });
    const staff = B.users.masterkey.id;
    await owner.platformStaff.create({ data: { userId: staff } });
    const archive = (value: boolean) => runtime.$executeRaw`SELECT public.set_organisation_archive(${staff}::uuid, ${B.organisationId}::uuid, ${value})`;
    try {
      await archive(true);
      const accepted = await http.call(open.id, 'POST', '/invitations/accept', {});
      expect([accepted.status, accepted.json]).toEqual([200, { organisationId: A.organisationId }]);
      expect(await membership(open.id, A.organisationId)).toMatchObject({ acceptedAt: expect.any(Date), acceptance: 'invitation' });
      expect(await owner.invitationIssuance.findMany({ where: { profileId: open.id, organisationId: A.organisationId }, select: { openKey: true, usedAt: true } }))
        .toEqual([{ openKey: null, usedAt: expect.any(Date) }]);
      expect(await membership(open.id, B.organisationId)).toMatchObject({ acceptedAt: null });
    } finally {
      await archive(false);
      await owner.platformStaff.delete({ where: { userId: staff } });
    }
  });
});

// ── 3 ────────────────────────────────────────────────────────────────────────

describe('3. final states (TA032)', () => {
  it('a closed generation, an acceptance and a restore stay as they ended — for the runtime role and the owner — while the writers still work', async () => {
    // The normal writers: an invitation, a resend (supersedes), a cancel, a resend, an acceptance.
    const person = B.users.auditor;
    const first = await inviteInto(A, person, UserRole.auditor);
    const second = await access().resendInvitation(A.users.masterkey, person.id);
    await access().cancelInvitation(A.users.masterkey, person.id);
    const third = await access().resendInvitation(A.users.masterkey, person.id);
    const secret = await deliver(third);
    expect(await acceptance().accept(person, secret)).toEqual({ organisationId: A.organisationId });
    const state = async () => owner.invitationIssuance.findMany({ where: { profileId: person.id, organisationId: A.organisationId }, orderBy: { issuedAt: 'asc' } });
    const ended = await state();
    expect(ended.map((g) => [g.id, g.supersededAt !== null, g.cancelledAt !== null, g.usedAt !== null, g.openKey])).toEqual([
      [first, true, false, false, null], [second, false, true, false, null], [third, false, false, true, null],
    ]);
    const accepted = await membership(person.id, A.organisationId);

    // A withdrawal restored by the access writer.
    const kept = await addMember(owner, A, UserRole.standard_user, { grants: [A.otherSubsidiaryId], categories: ['Electricity'] });
    await access().replaceSubsidiaryAccess(A.users.masterkey, kept.id, []);
    const [removal] = await owner.membershipAccessRemoval.findMany({ where: { profileId: kept.id } });
    await access().restoreAccess(A.users.masterkey, kept.id, { removalId: removal!.id });
    const restored = await owner.membershipAccessRemoval.findUniqueOrThrow({ where: { id: removal!.id } });

    const openKey = `${person.id}:${A.organisationId}`;
    for (const [who, db] of [['runtime', runtime], ['owner', owner]] as const) {
      const attempts: Array<[string, Promise<unknown>]> = [
        ['reopen the used one', db.$executeRaw`UPDATE invitation_issuances SET used_at = NULL, open_key = ${openKey} WHERE id = ${third}::uuid`],
        ['reopen the cancelled one', db.$executeRaw`UPDATE invitation_issuances SET cancelled_at = NULL, open_key = ${openKey} WHERE id = ${second}::uuid`],
        ['reopen the superseded one', db.$executeRaw`UPDATE invitation_issuances SET superseded_at = NULL, open_key = ${openKey} WHERE id = ${first}::uuid`],
        ['re-date a use', db.$executeRaw`UPDATE invitation_issuances SET used_at = used_at - interval '1 day' WHERE id = ${third}::uuid`],
        ["change a closed generation's verifier", db.$executeRaw`UPDATE invitation_issuances SET verifier_digest = ${'e'.repeat(64)} WHERE id = ${third}::uuid`],
        ["clear a closed generation's verifier", db.$executeRaw`UPDATE invitation_issuances SET verifier_digest = NULL WHERE id = ${third}::uuid`],
        ['re-date the acceptance', db.$executeRaw`UPDATE organisation_memberships SET accepted_at = accepted_at - interval '1 day' WHERE profile_id = ${person.id}::uuid AND organisation_id = ${A.organisationId}::uuid`],
        ['clear the acceptance', db.$executeRaw`UPDATE organisation_memberships SET accepted_at = NULL, acceptance = NULL WHERE profile_id = ${person.id}::uuid AND organisation_id = ${A.organisationId}::uuid`],
        ['change how it was accepted', db.$executeRaw`UPDATE organisation_memberships SET acceptance = 'direct' WHERE profile_id = ${person.id}::uuid AND organisation_id = ${A.organisationId}::uuid`],
        ['undo the restore', db.$executeRaw`UPDATE membership_access_removals SET restored_at = NULL, restored_by = NULL WHERE id = ${removal!.id}::uuid`],
        ['re-date the restore', db.$executeRaw`UPDATE membership_access_removals SET restored_at = restored_at - interval '1 day' WHERE id = ${removal!.id}::uuid`],
        ['name another restorer', db.$executeRaw`UPDATE membership_access_removals SET restored_by = ${A.users.auditor.id}::uuid WHERE id = ${removal!.id}::uuid`],
      ];
      for (const [what, write] of attempts) {
        const r = await refusal(write);
        expect(r?.state, `${who}: ${what}`).toBe('TA032');
      }
    }
    // Nothing moved.
    expect(await state()).toEqual(ended);
    expect(await membership(person.id, A.organisationId)).toEqual(accepted);
    expect(await owner.membershipAccessRemoval.findUniqueOrThrow({ where: { id: removal!.id } })).toEqual(restored);
    // An open generation's verifier still changes (each delivery replaces its link).
    const other = A.users.standardUser;
    const fresh = await inviteInto(B, other, UserRole.auditor);
    await deliver(fresh);
    expect(await refusal(runtime.$executeRaw`UPDATE invitation_issuances SET verifier_digest = ${'d'.repeat(64)} WHERE id = ${fresh}::uuid`)).toBeNull();
  });
});

// ── 4 ────────────────────────────────────────────────────────────────────────

describe('4. a retired company takes no child and no facility', () => {
  it('a child company (API and owner), a move under it and a new facility (owner and API) are refused, nothing written', async () => {
    const H = A.subsidiaryId;
    const retired = (await owner.subsidiary.create({ data: { organisationId: A.organisationId, legalName: 'Int-test retired co', geographyCode: 'UK', nodeType: 'company', parentId: H }, select: { id: true } })).id;
    const mover = (await owner.subsidiary.create({ data: { organisationId: A.organisationId, legalName: 'Int-test mover', geographyCode: 'UK', nodeType: 'child_company', parentId: A.otherSubsidiaryId }, select: { id: true } })).id;
    const retire = await http.call(A.users.masterkey.id, 'POST', '/company-tree/retire', { target: { kind: 'company', id: retired } });
    expect(retire.status, retire.text).toBe(200);
    const companies = () => owner.subsidiary.count({ where: { organisationId: A.organisationId } });
    const sites = () => owner.location.count({ where: { subsidiaryId: retired } });
    const trail = () => owner.auditLog.count({ where: { organisationId: A.organisationId } });
    const [companiesBefore, trailBefore] = [await companies(), await trail()];

    const viaApi = await http.call(A.users.masterkey.id, 'POST', '/subsidiaries', {
      legalName: 'Int-test child of retired', tradingName: 'Child of retired', geographyCode: 'UK', sector: 'Int', parentId: retired, nodeType: 'child_company',
    });
    expect([viaApi.status, viaApi.json?.code], viaApi.text).toEqual([400, 'node_placement_invalid']);
    const viaOwner = await refusal(owner.subsidiary.create({ data: { organisationId: A.organisationId, legalName: 'Int-test owner child', geographyCode: 'UK', nodeType: 'child_company', parentId: retired } }));
    expect(viaOwner?.message).toMatch(/TA021|node_placement_invalid.*retired/);
    const moved = await http.call(A.users.masterkey.id, 'POST', '/company-tree/move', { target: { kind: 'company', id: mover }, newParentId: retired });
    expect([moved.status, moved.json?.code], moved.text).toEqual([400, 'node_placement_invalid']);
    const ownerMove = await refusal(owner.subsidiary.update({ where: { id: mover }, data: { parentId: retired } }));
    expect(ownerMove?.message).toMatch(/TA021|retired/);

    const siteByOwner = await refusal(owner.location.create({ data: { subsidiaryId: retired, name: 'Int-test site', geographyCode: 'UK' } }));
    expect(siteByOwner?.message).toMatch(/TA021|retired and takes no facility/);
    const siteByApi = await http.call(A.users.masterkey.id, 'POST', '/locations', { subsidiaryId: retired, name: 'Int-test site', geographyCode: 'UK', locationType: 'office' });
    expect([siteByApi.status, siteByApi.json?.code], siteByApi.text).toEqual([400, 'node_placement_invalid']);

    expect(await companies()).toBe(companiesBefore);
    expect(await sites()).toBe(0);
    expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: mover } })).parentId).toBe(A.otherSubsidiaryId);
    expect(await trail()).toBe(trailBefore);
  });
});

// ── 5 ────────────────────────────────────────────────────────────────────────

describe('5. an identity invited from another organisation discloses nothing', () => {
  it("answers the inviter's name and language, the membership's start, invited, nothing pending or disabled — even disabled and flagged elsewhere", async () => {
    const person = B.users.auditor;
    const elsewhere = new Date(Date.now() - 86_400_000);
    await owner.profile.update({ where: { id: person.id }, data: { disabledAt: elsewhere, authSyncPendingSince: elsewhere } });
    await inviteInto(A, person, UserRole.auditor, [], { fullName: 'Typed By A', language: 'tr' });
    const joined = (await membership(person.id, A.organisationId))!;
    const profile = await owner.profile.findUniqueOrThrow({ where: { id: person.id } });
    expect(joined.createdAt.getTime()).not.toBe(profile.createdAt.getTime());
    const summary = await query().summary(A.users.masterkey, person.id);
    expect(summary).toMatchObject({
      fullName: 'Typed By A', language: 'tr', status: 'invited', authSyncPending: false, disabledAt: null, createdAt: joined.createdAt.toISOString(),
    });
    const listed = (await query().list(A.users.masterkey, { limit: 100 })).items.find((u) => u.id === person.id);
    expect(listed).toEqual({ ...summary, accessState: 'invited', withdrawals: [] });
    expect(JSON.stringify(summary)).not.toContain(profile.fullName);
  });

  it("its invitation reads like a healthy identity's — a disabled one is not told apart by delivery", async () => {
    const disabled = B.users.auditor;
    const healthy = B.users.standardUser;
    await owner.profile.update({ where: { id: disabled.id }, data: { disabledAt: new Date() } });
    const transport: MailTransport = { sendMail: vi.fn(async () => ({}) as never) as never };
    const delivery = new InvitationDeliveryService({ isHeld: async () => false } as never, new MailService(transport, MAIL), {} as never);
    for (const person of [disabled, healthy]) await delivery.deliver(runtime, await inviteInto(A, person, UserRole.auditor));
    const [a, b] = [await query().summary(A.users.masterkey, disabled.id), await query().summary(A.users.masterkey, healthy.id)];
    const shape = (u: typeof a) => ({ status: u.status, invitation: { status: u.invitation?.status, attempts: u.invitation?.attempts, lastErrorStep: u.invitation?.lastErrorStep } });
    expect(shape(a)).toEqual(shape(b));
  });

  it('disable and enable of that pending membership are refused and counted toward the hourly bound; a resend reads like any other; past the bound, 429', async () => {
    const person = B.users.auditor;
    await inviteInto(A, person, UserRole.auditor);
    const refusals = () => owner.auditLog.findMany({ where: { organisationId: A.organisationId, action: 'invite_refused' }, select: { userId: true, entityId: true, diff: true } });
    expect(await codeOf(access().disableMember(A.users.masterkey, person.id))).toBe('account_in_another_organisation');
    expect((await refusals())).toHaveLength(1);
    expect(await codeOf(access().enableMember(A.users.masterkey, person.id))).toBe('account_in_another_organisation');
    expect((await refusals())).toHaveLength(2);
    // Disabled elsewhere: the resend answers a new generation like any other
    // (security re-review) — nothing refused, nothing counted.
    await owner.profile.update({ where: { id: person.id }, data: { disabledAt: new Date() } });
    expect(typeof (await access().resendInvitation(A.users.masterkey, person.id))).toBe('string');
    const rows = await refusals();
    expect(rows).toHaveLength(2);
    // The inviting organisation's audit rows never say whether the address had an account.
    const invites = await owner.auditLog.findMany({ where: { organisationId: A.organisationId, action: { in: ['invite', 'resend'] }, entityId: person.id }, select: { diff: true } });
    expect(invites.length).toBeGreaterThan(0);
    for (const r of invites) expect(JSON.stringify(r.diff)).not.toMatch(/audience|existing_identity|new_account/);
    for (const r of rows) {
      expect(r).toMatchObject({ userId: A.users.masterkey.id, entityId: null });
      expect(JSON.stringify(r.diff)).not.toMatch(/@|tonyai\.test/);
    }
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).not.toBeNull();
    // Fill the hour's bound; the next probe of any kind is 429.
    for (let i = rows.length; i < INVITE_REFUSALS_PER_HOUR; i += 1) {
      await owner.auditLog.create({ data: { userId: A.users.masterkey.id, role: 'masterkey', organisationId: A.organisationId, action: 'invite_refused', entity: 'invitation', entityId: null, diff: { reason: 'email_unavailable' } } });
    }
    const limited = await access().enableMember(A.users.masterkey, person.id).then(() => null, (e: unknown) => e as { status?: number });
    expect(limited?.status).toBe(429);
    expect(errorCodeOf(limited)).toBe('invite_refusals_exhausted');
    expect(await refusals()).toHaveLength(INVITE_REFUSALS_PER_HOUR);
  });

  it('a disable of a pending identity disabled elsewhere answers the same 409 and is counted', async () => {
    const person = B.users.auditor;
    await inviteInto(A, person, UserRole.auditor);
    await owner.profile.update({ where: { id: person.id }, data: { disabledAt: new Date() } });
    expect(await codeOf(access().disableMember(A.users.masterkey, person.id))).toBe('account_in_another_organisation');
    expect(await owner.auditLog.count({ where: { organisationId: A.organisationId, action: 'invite_refused' } })).toBe(1);
  });
});

// ── 6 ────────────────────────────────────────────────────────────────────────

describe('6. acceptance against cancel and resend, at once', () => {
  it('ten rounds: no deadlock and no server error, exactly one outcome each', async () => {
    for (let round = 0; round < 10; round += 1) {
      const person = await addMember(owner, B, UserRole.standard_user);
      const secret = await deliver(await inviteInto(A, person, UserRole.auditor));
      const rival = round % 2 === 0
        ? access().cancelInvitation(A.users.masterkey, person.id)
        : access().resendInvitation(A.users.masterkey, person.id);
      const [accept, other] = await Promise.allSettled([acceptance().accept(person, secret), rival]);
      for (const r of [accept, other]) {
        if (r.status === 'rejected') {
          const e = r.reason as { status?: number; meta?: { code?: string } };
          expect(e.status, `round ${round}: ${String(r.reason)}`).toBeDefined();
          expect(e.status! < 500, `round ${round}`).toBe(true);
        }
      }
      expect([accept.status, other.status].filter((s) => s === 'fulfilled'), `round ${round}`).toHaveLength(1);
      const m = await membership(person.id, A.organisationId);
      const gens = await owner.invitationIssuance.findMany({ where: { profileId: person.id, organisationId: A.organisationId }, orderBy: { issuedAt: 'asc' } });
      if (accept.status === 'fulfilled') {
        expect(errorCodeOf((other as PromiseRejectedResult).reason)).toBe('invitation_closed');
        expect(m).toMatchObject({ acceptedAt: expect.any(Date) });
        expect(gens).toEqual([expect.objectContaining({ usedAt: expect.any(Date), openKey: null })]);
      } else {
        expect(errorCodeOf(accept.reason)).toBe('invitation_no_longer_valid');
        expect(m).toMatchObject({ acceptedAt: null });
        expect(gens[0]).toMatchObject({ usedAt: null, openKey: null });
      }
    }
  }, 120_000);
});

// ── 7 ────────────────────────────────────────────────────────────────────────

describe('7. an operator re-enable after a submission', () => {
  it("makes the legacy item's route unproven (staffing_changed)", async () => {
    const submittedAt = new Date(Date.now() - 3_600_000);
    const record = await createRecord(owner, A, {
      createdBy: A.users.standardUser.id, status: ActivityRecordStatus.submitted, submittedAt, submissionCount: 1, periodValue: 'August',
    }, { priced: true });
    await owner.auditLog.create({ data: {
      userId: A.users.standardUser.id, role: 'standard_user', organisationId: A.organisationId, action: 'submit', entity: 'activity_record', entityId: record.id, createdAt: submittedAt,
    } });
    const member = await addMember(owner, A, UserRole.standard_user);
    await owner.profile.update({ where: { id: member.id }, data: { disabledAt: new Date(submittedAt.getTime() - 60_000) } });
    const operator = new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply: async () => false } as never);
    expect((await operator.routing(A.organisationId, false)).items).toEqual([expect.objectContaining({ id: record.id, unresolved: null, queue: 'company_super_admins' })]);
    expect(await operator.reenable(member.id, true)).toMatchObject({ changed: true });
    expect(await owner.auditLog.count({ where: { entityId: member.id, action: 'enable', organisationId: null } })).toBe(1);
    const report = await operator.routing(A.organisationId, true);
    expect(report).toMatchObject({ legacy: 1, resolved: 0, unresolved: 1, written: 0 });
    expect(report.items).toEqual([expect.objectContaining({ id: record.id, queue: null, unresolved: 'staffing_changed' })]);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: record.id } })).toBe(0);
  });
});

// ── 8 ────────────────────────────────────────────────────────────────────────

describe('8. stored routes where the live rule would route elsewhere', () => {
  const s = () => lifecycleServices(runtime);
  async function submitted(author: RequestUser, periodValue: string) {
    const record = await createRecord(runtime, A, { createdBy: author.id, periodValue }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    const dto = await s().records.submit(author, record.id);
    return { id: record.id, submittedAt: dto.submittedAt ?? null };
  }
  const awaiting = async (user: RequestUser) => {
    const page = await s().records.listPage(user, { awaitingMyDecision: true, limit: 100 } as never);
    const meta = await s().records.metadata(user, { awaitingMyDecision: true } as never);
    expect(meta.total).toBe(page.items.length);
    return page.items.map((r) => r.id);
  };
  const queueOf = async (id: string) => (await owner.reviewAssignment.findMany({ where: { activityRecordId: id }, select: { queue: true } })).map((a) => a.queue);

  it("(a) the reporter made the company's super_admin after submitting: the company's other super_admin still decides, the masterkey does not", async () => {
    const reporter = A.users.standardUser;
    const item = await submitted(reporter, 'September');
    expect(await queueOf(item.id)).toEqual(['company_super_admins']);
    // Today's rule would route a super_admin's own submission to the masterkeys.
    await access().replaceSubsidiaryAccess(A.users.masterkey, reporter.id, [{ subsidiaryId: A.subsidiaryId, categories: [], role: 'super_admin' } as never]);
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: reporter.id }, select: { role: true } })).toEqual([{ role: 'super_admin' }]);
    expect(await queueOf(item.id)).toEqual(['company_super_admins']);
    expect(await awaiting(A.users.superAdmin)).toEqual([item.id]);
    expect(await awaiting(A.users.masterkey)).toEqual([]);
    expect(await codeOf(s().records.approve(A.users.masterkey, item.id, item.submittedAt))).toBe('not_record_approver');
    const promoted = { ...reporter, role: UserRole.super_admin };
    expect(await awaiting(promoted)).toEqual([]);
    await expect(s().records.approve(promoted, item.id, item.submittedAt)).rejects.toThrow();
    expect((await s().records.approve(A.users.superAdmin, item.id, item.submittedAt)).status).toBe(ActivityRecordStatus.approved);
  });

  it('(b) no active super_admin at submission, one appointed and accepted later: the masterkeys still decide, the new super_admin does not', async () => {
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: A.users.superAdmin.id } });
    const item = await submitted(A.users.standardUser, 'October');
    expect(await queueOf(item.id)).toEqual(['organisation_masterkeys']);
    // Appointed by invitation and accepted: today's rule would route to them.
    const appointee = B.users.auditor;
    const secret = await deliver(await inviteInto(A, appointee, UserRole.super_admin, [{ subsidiaryId: A.subsidiaryId, categories: [] }]));
    expect(await acceptance().accept(appointee, secret)).toEqual({ organisationId: A.organisationId });
    const inA: RequestUser = { ...appointee, organisationId: A.organisationId, role: UserRole.super_admin, accessibleSubsidiaryIds: [A.subsidiaryId] };
    expect(await queueOf(item.id)).toEqual(['organisation_masterkeys']);
    expect(await awaiting(inA)).toEqual([]);
    expect(await awaiting(A.users.masterkey)).toEqual([item.id]);
    expect(await codeOf(s().records.approve(inA, item.id, item.submittedAt))).toBe('not_record_approver');
    expect((await s().records.approve(A.users.masterkey, item.id, item.submittedAt)).status).toBe(ActivityRecordStatus.approved);
  });
});
