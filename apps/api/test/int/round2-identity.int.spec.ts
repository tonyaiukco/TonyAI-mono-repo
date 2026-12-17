/**
 * phase3-round2-access-tree-and-upload, PR2 group 1 ("identity") on the real
 * database, the services on the RUNTIME role and the guard through the real
 * application:
 *  - 1.1 the membership is the administrative key: a person is administered by
 *    the organisation whose membership is active, whatever their home;
 *  - 1.2 the membership owns the role; the home membership's is mirrored onto
 *    `profiles.role`, and a disagreeing direct write is refused;
 *  - 1.3 the API is the one writer of invitation generations; the bridge is
 *    gone and the legacy `invitations` table frozen;
 *  - 1.4 a pending membership confers nothing until its link is accepted;
 *  - 1.5 the operator re-enables a shared identity; a tenant may not;
 *  - 1.6 password reset and acceptance do not depend on the home organisation;
 *  - 1.7 identity events with no organisation selected are in no tenant's trail;
 *  - 2.1 (subset) the seven-day invitation lifecycle.
 * Invitations here go to existing identities (no Auth step), except where an
 * Auth user is the point; email goes to an in-memory transport.
 */
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { UserRole } from '@tonyai/db';
import type { UserAccessGrantDTO } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { companiesWithActiveSuperAdmin } from '../../src/activity-records/record-approver';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import { InvitationNoLongerValidError } from '../../src/auth/access-errors';
import type { RequestUser } from '../../src/auth/auth.types';
import { activeMemberships } from '../../src/auth/organisation-membership';
import { PreferencesService } from '../../src/auth/preferences.service';
import { MailService, type MailConfig, type MailTransport } from '../../src/mail/mail.service';
import { OnboardingOperator } from '../../src/onboarding/onboarding-operator';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { AuthAdminService } from '../../src/users/auth-admin.service';
import { InvitationAcceptanceService } from '../../src/users/invitation-acceptance.service';
import { InvitationDeliveryService } from '../../src/users/invitation-delivery.service';
import { PasswordResetService } from '../../src/users/password-reset.service';
import { UsersQueryService } from '../../src/users/users-query.service';
import { addMember, connect, connectOwner, createTenant, withRollback, type Tenant } from './db';
import { startHttpApp, type HttpApp } from './http-app';
import { declareReporterBoundary, reviewedGrant } from './reporter-grant-fixture';

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  throw new Error('The identity tests need the local Supabase Auth: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. CI exports both.');
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('refusing a non-local SUPABASE_URL');
const authAdmin = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } }).auth.admin;

const MAIL: MailConfig = { host: '127.0.0.1', port: 2525, secure: false, from: 'TonyAI <int@tonyai.test>', appUrl: 'http://localhost:3000' };

let runtime: PrismaService;
let owner: PrismaService;
let http: HttpApp;
let A: Tenant;
let B: Tenant;
/** Auth users a test created, removed after it. */
const authUsers: string[] = [];

beforeAll(async () => {
  runtime = connect(4);
  owner = connectOwner(2);
  http = await startHttpApp();
  const [{ user }] = await runtime.$queryRaw<{ user: string }[]>`SELECT current_user AS "user"`;
  expect(user).toBe('tonyai_runtime');
}, 120_000);

afterAll(async () => {
  await http?.close();
  await Promise.all([runtime?.$disconnect(), owner?.$disconnect()]);
});

beforeEach(async () => {
  A = await createTenant();
  B = await createTenant();
});

afterEach(async () => {
  for (const id of authUsers.splice(0)) await authAdmin.deleteUser(id).catch(() => undefined);
  // Identity events (no organisation, no actor) name the person only: removed with them.
  const people = [...(A?.profileIds ?? []), ...(B?.profileIds ?? [])];
  await owner.auditLog.deleteMany({ where: { entityId: { in: people }, organisationId: null } });
  await Promise.all([A?.cleanup(), B?.cleanup()]);
});

const audit = () => new AuditService(runtime);
const access = () => new AccessAdminService(runtime, audit());
const acceptance = () => new InvitationAcceptanceService(runtime, new AuthAdminService(), audit());
const query = () => new UsersQueryService(runtime);
/** The operator CLI on the owner login; Auth sync stubbed (`apply` answers whether it reached Auth). */
const operator = (apply = async () => false) => new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply } as never);

/** A delivery with no Auth step (an existing identity's generation) into an in-memory inbox: the link's secret. */
async function deliver(generationId: string): Promise<string> {
  const texts: string[] = [];
  const transport: MailTransport = { sendMail: vi.fn(async (m: { text: string }) => { texts.push(m.text); return {} as never; }) as never };
  const outcome = await new InvitationDeliveryService({ isHeld: async () => false } as never, new MailService(transport, MAIL), {} as never).deliver(runtime, generationId);
  expect(outcome).toEqual({ delivered: true });
  return secretIn(texts[0]!);
}
const secretIn = (text: string): string => {
  const link = /http:\/\/localhost:3000\/invitation#token=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(text);
  expect(link, text).not.toBeNull();
  return link![1]!;
};

/** `person` (an identity of another organisation) invited into `tenant` by its masterkey; the generation. */
async function inviteInto(tenant: Tenant, person: { email: string }, role: UserRole, grants: UserAccessGrantDTO[] = []): Promise<string> {
  const outcome = await access().inviteMember(tenant.users.masterkey, { email: person.email, fullName: 'Typed Name', role, language: 'en', access: grants });
  if (outcome.kind !== 'invited') throw new Error(`expected an invitation, got ${outcome.kind}`);
  return outcome.generationId;
}
/** …and delivered: the link's secret. */
const inviteAndDeliver = async (tenant: Tenant, person: { email: string }, role: UserRole, grants: UserAccessGrantDTO[] = []) =>
  deliver(await inviteInto(tenant, person, role, grants));

const membership = (profileId: string, organisationId: string) =>
  owner.organisationMembership.findUnique({ where: { profileId_organisationId: { profileId, organisationId } } });
const generations = (profileId: string, organisationId: string) =>
  owner.invitationIssuance.findMany({ where: { profileId, organisationId }, orderBy: [{ issuedAt: 'asc' }, { createdAt: 'asc' }] });
/** An accepted membership of `tenant` for `person`, as a seeded one is. */
async function join(person: RequestUser, tenant: Tenant, role: UserRole) {
  await owner.organisationMembership.create({ data: { profileId: person.id, organisationId: tenant.organisationId, role, acceptedAt: new Date(), acceptance: 'direct' } });
}
const electricity = (subsidiaryId: string): UserAccessGrantDTO => ({ subsidiaryId, categories: ['Electricity'] as never });
const notFound = { response: { code: 'user_not_found' } };
/** A raw statement's SQLSTATE and message, from Prisma's error. */
async function failure(statement: Promise<unknown>): Promise<{ state: string | undefined; message: string }> {
  const error = await statement.then(() => null, (e: unknown) => e);
  expect(error, 'the statement was expected to fail').not.toBeNull();
  const known = error as { meta?: { code?: string; message?: string }; message?: string };
  return { state: known.meta?.code, message: `${known.meta?.message ?? ''} ${known.message ?? ''}` };
}

describe('1.1 the membership is the administrative key', () => {
  it("a person homed in A whose only active membership is B's is B's to list, change and offboard — never A's", async () => {
    const person = A.users.auditor;
    // A's membership ended; the person then joined B by invitation.
    await owner.organisationMembership.update({
      where: { profileId_organisationId: { profileId: person.id, organisationId: A.organisationId } }, data: { removedAt: new Date() },
    });
    const secret = await inviteAndDeliver(B, person, UserRole.standard_user, [electricity(B.subsidiaryId)]);
    expect(await acceptance().accept(person, secret)).toEqual({ organisationId: B.organisationId });
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).organisationId).toBe(A.organisationId);

    // B lists and reads them in B's role.
    expect((await query().list(B.users.masterkey, { limit: 100 })).items.map((u) => u.id)).toContain(person.id);
    expect(await query().summary(B.users.masterkey, person.id)).toMatchObject({ id: person.id, role: 'standard_user', status: 'active' });
    // A's masterkey neither lists nor changes them: one answer, as for no one.
    expect((await query().list(A.users.masterkey, { limit: 100 })).items.map((u) => u.id)).not.toContain(person.id);
    await expect(query().summary(A.users.masterkey, person.id)).rejects.toMatchObject(notFound);
    await expect(access().setRole(A.users.masterkey, person.id, UserRole.super_admin)).rejects.toMatchObject(notFound);
    await expect(access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [])).rejects.toMatchObject(notFound);
    await expect(access().disableMember(A.users.masterkey, person.id)).rejects.toMatchObject(notFound);

    // B changes their access, then their role; the home (A) role on the profile is not B's to change.
    await access().replaceSubsidiaryAccess(B.users.masterkey, person.id, [electricity(B.subsidiaryId), electricity(B.otherSubsidiaryId)]);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, organisationId: B.organisationId } })).toBe(2);
    await access().setRole(B.users.masterkey, person.id, UserRole.masterkey);
    expect(await membership(person.id, B.organisationId)).toMatchObject({ role: 'masterkey' });
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, organisationId: B.organisationId } })).toBe(0);
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).role).toBe('auditor');
    expect((await owner.auditLog.findMany({ where: { entityId: person.id, entity: 'profile', action: 'update' } })).map((r) => r.organisationId))
      .toEqual([B.organisationId]);

    // The operator's reconcile is B's for them, never A's.
    await owner.profile.update({ where: { id: person.id }, data: { authSyncPendingSince: new Date() } });
    expect((await operator().reconcile(B.organisationId, false)).authPending).toContain(person.id);
    expect((await operator().reconcile(A.organisationId, false)).authPending).not.toContain(person.id);

    // A pending invitation into B (never delivered) is B's to report, never A's.
    const invitee = A.users.standardUser;
    await inviteInto(B, invitee, UserRole.standard_user, [electricity(B.subsidiaryId)]);
    const undelivered = async (organisationId: string) =>
      (await operator().reconcile(organisationId, false)).undeliveredInvitations.filter((i) => i.profileId === invitee.id);
    expect(await undelivered(B.organisationId)).toEqual([expect.objectContaining({ organisationId: B.organisationId, attempts: 0 })]);
    expect(await undelivered(A.organisationId)).toEqual([]);

    // Offboarding B finds them: no accepted membership elsewhere, so the account is disabled;
    // the invitee keeps A (accepted) and only its B membership ends, its generation cancelled.
    const report = await operator().offboard(B.organisationId, true);
    expect(report.authPending).toContain(person.id);
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).not.toBeNull();
    expect((await owner.profile.findUniqueOrThrow({ where: { id: invitee.id } })).disabledAt).toBeNull();
    expect(await membership(invitee.id, B.organisationId)).toMatchObject({ removedAt: expect.any(Date), acceptedAt: null });
    expect(await generations(invitee.id, B.organisationId)).toEqual([expect.objectContaining({ openKey: null, cancelledAt: expect.any(Date) })]);
  });
});

describe('1.2 the membership owns the role', () => {
  it("one ordinary role per company; TA030 per organisation: A's masterkey is a standard user of B", async () => {
    const person = A.users.masterkey;
    const secret = await inviteAndDeliver(B, person, UserRole.standard_user, [electricity(B.subsidiaryId)]);
    await acceptance().accept(person, secret);
    expect(await membership(person.id, A.organisationId)).toMatchObject({ role: 'masterkey', acceptedAt: expect.any(Date) });
    expect(await membership(person.id, B.organisationId)).toMatchObject({ role: 'standard_user', acceptance: 'invitation' });
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id }, select: { organisationId: true, role: true } }))
      .toEqual([{ organisationId: B.organisationId, role: 'standard_user' }]);
    // A second role in the same company is a replacement to confirm, never a second row.
    await expect(access().inviteMember(B.users.masterkey, {
      email: person.email, fullName: 'X', role: UserRole.super_admin, language: 'en', access: [{ subsidiaryId: B.subsidiaryId, categories: [] }],
    })).rejects.toMatchObject({ response: { code: 'membership_role_conflict' } });
    await expect(owner.userSubsidiaryAccess.create({
      data: { userId: person.id, subsidiaryId: B.subsidiaryId, organisationId: B.organisationId, role: UserRole.super_admin, categories: [] },
    })).rejects.toMatchObject({ code: 'P2002' });
    // Made B's auditor: B's rows go, A's masterkey role (and the profile's) stays.
    await access().setRole(B.users.masterkey, person.id, UserRole.auditor);
    expect(await membership(person.id, B.organisationId)).toMatchObject({ role: 'auditor' });
    expect(await membership(person.id, A.organisationId)).toMatchObject({ role: 'masterkey' });
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).role).toBe('masterkey');
  });

  it('a home role change through the API is mirrored onto the profile; a direct write is refused, the home stays fixed', async () => {
    const person = A.users.auditor;
    await access().setRole(A.users.masterkey, person.id, UserRole.super_admin);
    expect(await membership(person.id, A.organisationId)).toMatchObject({ role: 'super_admin' });
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).role).toBe('super_admin');

    // The runtime role holds no UPDATE on profiles.role.
    const direct = await failure(runtime.$executeRaw`UPDATE profiles SET role = 'auditor' WHERE id = ${person.id}::uuid`);
    expect(direct.state).toBe('42501');
    expect(direct.message).toMatch(/permission denied/);
    // The owner may restate the home role, never contradict it.
    const contradicting = await failure(owner.$executeRaw`UPDATE profiles SET role = 'auditor' WHERE id = ${person.id}::uuid`);
    expect(contradicting.state).toBe('23514');
    expect(contradicting.message).toMatch(/home_role_write_refused/);
    await owner.$executeRaw`UPDATE profiles SET role = 'super_admin' WHERE id = ${person.id}::uuid`;
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).role).toBe('super_admin');
    // The home organisation is fixed.
    const move = await failure(owner.$executeRaw`UPDATE profiles SET organisation_id = ${B.organisationId}::uuid WHERE id = ${person.id}::uuid`);
    expect(move.state).toBe('23503');
    expect(move.message).toMatch(/home organisation is fixed/);
  });

  it('two concurrent demotions of the last two masterkeys leave one; a pending masterkey keeps nobody', async () => {
    const second = await addMember(owner, A, UserRole.masterkey);
    const results = await Promise.allSettled([
      access().setRole(A.users.masterkey, second.id, UserRole.auditor),
      access().setRole(second, A.users.masterkey.id, UserRole.auditor),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [refused] = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    // The later one either finds its actor demoted (403) or the target the last masterkey.
    expect([403, 'last_masterkey']).toContain(refused!.reason?.response?.code ?? refused!.reason?.status);
    const masterkeys = await owner.organisationMembership.findMany({
      where: { organisationId: A.organisationId, role: 'masterkey', removedAt: null, acceptedAt: { not: null } }, select: { profileId: true },
    });
    expect(masterkeys).toHaveLength(1);
    const survivor = masterkeys[0]!.profileId === second.id ? second : A.users.masterkey;

    // A pending masterkey (invited, not accepted) does not count.
    const pending = await access().inviteMember(survivor, {
      email: `int-pendingmk-${randomUUID().slice(0, 8)}@tonyai.test`, fullName: 'Pending', role: UserRole.masterkey, language: 'en', access: [],
    });
    A.profileIds.push(pending.profileId);
    expect(await membership(pending.profileId, A.organisationId)).toMatchObject({ role: 'masterkey', acceptedAt: null });
    await expect(access().setRole(survivor, survivor.id, UserRole.auditor)).rejects.toMatchObject({ response: { code: 'last_masterkey' } });
    await expect(access().disableMember(survivor, survivor.id)).rejects.toMatchObject({ response: { code: 'last_masterkey' } });
  });
});

describe('1.3 the API is the one writer of invitation generations', () => {
  it('the bridge is gone and the legacy table is frozen to every writer, the owner included', async () => {
    const [{ bridges }] = await owner.$queryRaw<{ bridges: number }[]>`
      SELECT (SELECT count(*) FROM pg_trigger WHERE tgname = 'invitations_issuance_bridge')::int
           + (SELECT count(*) FROM pg_proc WHERE proname = 'invitations_issuance_bridge')::int AS bridges`;
    expect(bridges).toBe(0);
    const [retired] = await owner.$queryRaw<{ enabled: string }[]>`
      SELECT tgenabled::text AS enabled FROM pg_trigger WHERE tgname = 'invitations_retired' AND tgrelid = 'public.invitations'::regclass`;
    expect(retired).toEqual({ enabled: 'A' });

    const person = A.users.standardUser;
    const insert = await failure(owner.$executeRaw`INSERT INTO invitations (profile_id, language) VALUES (${person.id}::uuid, 'en')`);
    expect([insert.state, insert.message]).toEqual(['55000', expect.stringMatching(/invitations_retired/)]);
    // An existing legacy row (written as a restore would) cannot be updated either.
    const update = await failure(withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRaw`INSERT INTO invitations (profile_id, language, updated_at) VALUES (${person.id}::uuid, 'en', now())`;
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      await tx.$executeRaw`UPDATE invitations SET status = 'accepted' WHERE profile_id = ${person.id}::uuid`;
    }));
    expect([update.state, update.message]).toEqual(['55000', expect.stringMatching(/invitations_retired/)]);
    expect(await owner.invitation.count({ where: { profileId: person.id } })).toBe(0);
    // The runtime role reads it only.
    const runtimeInsert = await failure(runtime.$executeRaw`INSERT INTO invitations (profile_id, language) VALUES (${person.id}::uuid, 'en')`);
    expect(runtimeInsert.state).toBe('42501');
    const runtimeUpdate = await failure(runtime.$executeRaw`UPDATE invitations SET language = 'tr' WHERE profile_id = ${person.id}::uuid`);
    expect(runtimeUpdate.state).toBe('42501');
    // An invitation through the API writes a generation and no legacy row.
    await inviteInto(A, B.users.auditor, UserRole.auditor);
    expect(await owner.invitation.count({ where: { profileId: B.users.auditor.id } })).toBe(0);
    expect(await generations(B.users.auditor.id, A.organisationId)).toHaveLength(1);
  });

  it('parallel resends of one membership leave exactly one open generation', async () => {
    const person = B.users.standardUser;
    await inviteInto(A, person, UserRole.standard_user, [electricity(A.subsidiaryId)]);
    const results = await Promise.allSettled([1, 2, 3].map(() => access().resendInvitation(A.users.masterkey, person.id)));
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    const all = await generations(person.id, A.organisationId);
    expect(all).toHaveLength(4);
    expect(all.filter((g) => g.openKey !== null)).toHaveLength(1);
    // Each closed one names its successor's chain: every resend supersedes exactly the one before it.
    expect(new Set(all.map((g) => g.supersedesId).filter(Boolean)).size).toBe(3);
  });

  it("a delivered generation's last attempt is the delivering attempt's, before its sending; a failed one keeps no link", async () => {
    const person = B.users.auditor;
    const generationId = await inviteInto(A, person, UserRole.auditor);
    const failing: MailTransport = { sendMail: vi.fn(async () => { throw Object.assign(new Error('boom'), { responseCode: 554 }); }) as never };
    expect(await new InvitationDeliveryService({ isHeld: async () => false } as never, new MailService(failing, MAIL), {} as never).deliver(runtime, generationId))
      .toEqual({ delivered: false, step: 'email', code: 'smtp_failed' });
    const [failed] = await generations(person.id, A.organisationId);
    expect(failed).toMatchObject({ attempts: 1, sentAt: null, verifierDigest: null, lastErrorStep: 'email', lastErrorCode: 'smtp_failed' });
    await deliver(generationId);
    const [delivered] = await generations(person.id, A.organisationId);
    expect(delivered).toMatchObject({ attempts: 2, lastErrorStep: null, lastErrorCode: null, verifierDigest: expect.any(String) });
    expect(delivered!.lastAttemptAt!.getTime()).toBeGreaterThan(failed!.lastAttemptAt!.getTime());
    expect(delivered!.sentAt!.getTime()).toBeGreaterThanOrEqual(delivered!.lastAttemptAt!.getTime());
    expect(delivered!.issuedAt).toEqual(failed!.issuedAt);
  });

  it('a legacy Auth-link generation keeps expires_at NULL and never gains a link; a resend replaces it with a dated one', async () => {
    const [{ dated }] = await owner.$queryRaw<{ dated: number }[]>`
      SELECT count(*)::int AS dated FROM invitation_issuances WHERE expiry_basis = 'auth_link' AND (expires_at IS NOT NULL OR verifier_digest IS NOT NULL)`;
    expect(dated).toBe(0);
    // A legacy pending membership with its open Auth-link generation.
    const id = randomUUID();
    const email = `int-legacy-${id.slice(0, 8)}@tonyai.test`;
    await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('tonyai.membership_pending', 'on', true)`;
      await tx.profile.create({ data: { id, email, fullName: 'Legacy', role: UserRole.auditor, organisationId: A.organisationId } });
    });
    A.profileIds.push(id);
    const legacy = await owner.invitationIssuance.create({ data: {
      profileId: id, organisationId: A.organisationId, recipientEmail: email, issuedBy: A.users.masterkey.id, issuedAt: new Date(),
      expiryBasis: 'auth_link', origin: 'migration', audience: 'new_account', openKey: `${id}:${A.organisationId}`,
    } });
    await expect(owner.invitationIssuance.update({ where: { id: legacy.id }, data: { expiresAt: new Date(Date.now() + 86_400_000) } })).rejects.toThrow(/expiry_check/);
    await expect(owner.invitationIssuance.update({ where: { id: legacy.id }, data: { verifierDigest: 'f'.repeat(64) } })).rejects.toThrow(/verifier_check/);
    const next = await access().resendInvitation(A.users.masterkey, id);
    expect(await generations(id, A.organisationId)).toEqual([
      expect.objectContaining({ id: legacy.id, expiryBasis: 'auth_link', expiresAt: null, openKey: null, supersededAt: expect.any(Date) }),
      expect.objectContaining({ id: next, expiryBasis: 'issuance', expiresAt: expect.any(Date), supersedesId: legacy.id, audience: 'new_account', openKey: expect.any(String) }),
    ]);
  });
});

describe('1.4 a pending membership confers nothing', () => {
  it('never staffs B nor admits a request in B, while A stays usable; accepting its link makes B active', async () => {
    const person = A.users.superAdmin;
    // B's second company has no super_admin of its own.
    const secret = await inviteAndDeliver(B, person, UserRole.super_admin, [{ subsidiaryId: B.otherSubsidiaryId, categories: [] }]);
    expect(await membership(person.id, B.organisationId)).toMatchObject({ acceptedAt: null });
    expect(await companiesWithActiveSuperAdmin(runtime, [B.otherSubsidiaryId])).toEqual(new Set());
    expect(await activeMemberships(runtime, person.id)).toEqual([{ organisationId: A.organisationId, role: 'super_admin' }]);
    const inB = await http.call(person.id, 'GET', '/me', undefined, undefined, B.organisationId);
    expect([inB.status, inB.json?.code]).toEqual([404, 'organisation_not_found']);
    const inA = await http.call(person.id, 'GET', '/me');
    expect(inA.status, inA.text).toBe(200);
    expect(inA.json).toMatchObject({ organisationId: A.organisationId });
    // (GET /me's `organisations` list is covered by the test below: it offers A alone.)

    expect(await acceptance().accept(person, secret)).toEqual({ organisationId: B.organisationId });
    expect(await companiesWithActiveSuperAdmin(runtime, [B.otherSubsidiaryId])).toEqual(new Set([B.otherSubsidiaryId]));
    expect((await activeMemberships(runtime, person.id)).map((m) => m.organisationId).sort()).toEqual([A.organisationId, B.organisationId].sort());
    const unselected = await http.call(person.id, 'GET', '/subsidiaries');
    expect([unselected.status, unselected.json?.code]).toEqual([409, 'organisation_selection_required']);
    const nowInB = await http.call(person.id, 'GET', '/me', undefined, undefined, B.organisationId);
    expect(nowInB.status, nowInB.text).toBe(200);
    expect(nowInB.json).toMatchObject({ organisationId: B.organisationId });
  });

  // PRODUCTION DEFECT (reported, not fixed here): GET /me's `organisations`
  // reads every standing membership, the pending one included
  // (apps/api/src/auth/auth.controller.ts, the `contexts` query has no
  // `acceptedAt: { not: null }`), so a pending invitee is offered B, whose
  // selection the guard then answers 404 organisation_not_found.
  it('GET /me offers only the active organisations: a pending membership is not selectable', async () => {
    const person = A.users.superAdmin;
    await inviteAndDeliver(B, person, UserRole.super_admin, [{ subsidiaryId: B.otherSubsidiaryId, categories: [] }]);
    const me = await http.call(person.id, 'GET', '/me');
    expect(me.status, me.text).toBe(200);
    expect(me.json.organisations.map((o: { organisationId: string }) => o.organisationId)).toEqual([A.organisationId]);
  });

  it('two independent invitations (A and B) are accepted independently: accepting B leaves A pending', async () => {
    const C = await createTenant();
    try {
      const person = C.users.standardUser;
      const intoA = await inviteAndDeliver(A, person, UserRole.standard_user, [electricity(A.subsidiaryId)]);
      const intoB = await inviteAndDeliver(B, person, UserRole.auditor);
      // One link is never the other's.
      await expect(acceptance().accept(person, `${intoB.slice(0, -1)}${intoB.endsWith('A') ? 'B' : 'A'}`)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
      expect(await acceptance().accept(person, intoB)).toEqual({ organisationId: B.organisationId });
      expect(await membership(person.id, B.organisationId)).toMatchObject({ acceptedAt: expect.any(Date) });
      expect(await membership(person.id, A.organisationId)).toMatchObject({ acceptedAt: null });
      expect(await generations(person.id, A.organisationId)).toEqual([expect.objectContaining({ openKey: expect.any(String), usedAt: null })]);
      expect((await activeMemberships(runtime, person.id)).map((m) => m.organisationId).sort()).toEqual([B.organisationId, C.organisationId].sort());
      expect(await acceptance().accept(person, intoA)).toEqual({ organisationId: A.organisationId });
      expect(await membership(person.id, A.organisationId)).toMatchObject({ acceptedAt: expect.any(Date), acceptance: 'invitation' });
      // One acceptance row in each organisation's own trail.
      const rows = await owner.auditLog.findMany({ where: { entityId: person.id, action: 'accept' }, select: { organisationId: true, userId: true } });
      expect(rows.map((r) => r.organisationId).sort()).toEqual([A.organisationId, B.organisationId].sort());
      expect(rows.every((r) => r.userId === person.id)).toBe(true);
    } finally {
      await C.cleanup();
    }
  });
});

describe('1.5 a shared identity is re-enabled by the operator only', () => {
  it('a tenant enable answers 409; the operator re-enables once, in no tenant trail; withdrawn reporter grants stay withdrawn', async () => {
    const person = await addMember(owner, A, UserRole.standard_user);
    await declareReporterBoundary(runtime, A.users.masterkey, [{ subsidiaryId: A.otherSubsidiaryId, categories: ['Electricity'] }]);
    await access().setCentralReporterGrant(A.users.masterkey, person.id, reviewedGrant(A.otherSubsidiaryId, ['Electricity']));
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, kind: 'central_reporter' } })).toBe(1);
    // Disabled while A was its only organisation: the grant is withdrawn with it.
    await access().disableMember(A.users.masterkey, person.id);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, kind: 'central_reporter' } })).toBe(0);
    // Then a second accepted membership (B): a globally disabled identity with two.
    await join(person, B, UserRole.auditor);

    for (const admin of [A.users.masterkey, B.users.masterkey]) {
      await expect(access().enableMember(admin, person.id)).rejects.toMatchObject({ status: 409, response: { code: 'account_in_another_organisation' } });
    }
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).not.toBeNull();

    const apply = vi.fn(async () => true);
    expect(await operator(apply).reenable(person.id, false)).toMatchObject({ applied: false, eligibleMemberships: 2, changed: false });
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).not.toBeNull();
    expect(await operator(apply).reenable(person.id, true)).toMatchObject({ applied: true, eligibleMemberships: 2, changed: true });
    const profile = await owner.profile.findUniqueOrThrow({ where: { id: person.id } });
    expect(profile).toMatchObject({ disabledAt: null, sessionsRevokedAt: expect.any(Date), authSyncPendingSince: expect.any(Date) });
    expect(apply).toHaveBeenCalled();
    const enables = () => owner.auditLog.findMany({ where: { entityId: person.id, action: 'enable' }, select: { organisationId: true, userId: true, diff: true } });
    expect(await enables()).toEqual([{ organisationId: null, userId: null, diff: expect.objectContaining({ operator: 'ops@tonyai.test' }) }]);
    // A retry changes nothing and audits nothing.
    expect(await operator(apply).reenable(person.id, true)).toMatchObject({ applied: true, changed: false });
    expect(await enables()).toHaveLength(1);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, kind: 'central_reporter' } })).toBe(0);
  });
});

describe('1.6 reset and acceptance do not depend on the home organisation', () => {
  it('a person whose home is offboarded accepts B and is sent a reset; a wrong recipient and a disabled identity get 410; no eligible membership, no email', async () => {
    const person = A.users.auditor;
    const created = await authAdmin.createUser({ id: person.id, email: person.email, email_confirm: true });
    expect(created.error).toBeNull();
    authUsers.push(person.id);
    const secret = await inviteAndDeliver(B, person, UserRole.auditor);
    const other = A.users.standardUser;
    const otherSecret = await inviteAndDeliver(B, other, UserRole.standard_user, [electricity(B.subsidiaryId)]);
    await owner.organisation.update({ where: { id: A.organisationId }, data: { offboardedAt: new Date() } });

    // Another identity's link is no link at all — and that refusal consumes nothing.
    await expect(acceptance().accept(B.users.auditor, secret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    expect(await acceptance().open(secret)).toMatchObject({ audience: 'existing_identity', email: person.email, handoff: null });
    expect(await acceptance().accept(person, secret)).toEqual({ organisationId: B.organisationId });

    const texts: string[] = [];
    const transport: MailTransport = { sendMail: vi.fn(async (m: { text: string }) => { texts.push(m.text); return {} as never; }) as never };
    const resets = new PasswordResetService(runtime, new AuthAdminService(), new MailService(transport, MAIL), audit(), {} as never);
    expect(await resets.run(person.email)).toBe('sent');
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/\/auth\/confirm\?token_hash=[A-Za-z0-9_-]+&type=recovery/);
    const rows = await owner.auditLog.findMany({ where: { entityId: person.id, action: 'password_reset' } });
    expect(rows.map((r) => [r.userId, r.role, r.organisationId])).toEqual([[null, null, null]]);

    // Only the offboarded home: nothing sent, nothing written — the same 'skipped' as no account.
    expect(await resets.run(A.users.masterkey.email)).toBe('skipped');
    expect(await resets.run(`int-nobody-${randomUUID().slice(0, 8)}@tonyai.test`)).toBe('skipped');
    expect(texts).toHaveLength(1);
    expect(await owner.auditLog.count({ where: { entityId: A.users.masterkey.id, action: 'password_reset' } })).toBe(0);

    // A disabled identity opens and accepts nothing.
    await owner.profile.update({ where: { id: other.id }, data: { disabledAt: new Date() } });
    await expect(acceptance().open(otherSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    await expect(acceptance().accept(other, otherSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    expect(await membership(other.id, B.organisationId)).toMatchObject({ acceptedAt: null });
  });
});

describe('1.7 identity events are recorded where they were made', () => {
  it('with an organisation selected one row there; with none, one row in no trail; no organisation reads another\'s', async () => {
    const person = A.users.standardUser;
    await join(person, B, UserRole.auditor);
    const prefs = new PreferencesService(runtime, audit());
    const inB = { ...person, organisationId: B.organisationId };
    const inNone = { ...person, organisationId: null };
    await prefs.setLanguage(inB, 'tr');
    await prefs.setLanguage(inNone, 'en');
    await prefs.recordPasswordSet(inB, 'recovery', randomUUID());
    await prefs.recordPasswordSet(inNone, 'invite', randomUUID());
    await prefs.setLanguage({ ...person, organisationId: A.organisationId }, 'tr');
    const rows = await owner.auditLog.findMany({ where: { entityId: person.id, action: { in: ['update', 'password_set'] } }, select: { action: true, organisationId: true } });
    const key = (r: { action: string; organisationId: string | null }) => `${r.action}:${r.organisationId ?? 'none'}`;
    expect(rows.map(key).sort()).toEqual([
      `password_set:${B.organisationId}`, 'password_set:none',
      `update:${A.organisationId}`, `update:${B.organisationId}`, 'update:none',
    ].sort());

    const reader = new AuditService(runtime);
    const seen = async (admin: RequestUser) => (await reader.list(admin, { entityId: person.id } as never)).items.map((r) => r.action).sort();
    expect(await seen(B.users.masterkey)).toEqual(['password_set', 'update']);
    expect(await seen(A.users.masterkey)).toEqual(['update']);
  });
});

describe('2.1 the seven-day invitation (subset)', () => {
  it('opening consumes nothing: two opens, then one acceptance; a repeat answers the same and writes nothing', async () => {
    const person = B.users.auditor;
    const secret = await inviteAndDeliver(A, person, UserRole.auditor);
    const [before] = await generations(person.id, A.organisationId);
    const first = await acceptance().open(secret);
    const second = await acceptance().open(secret);
    expect(second).toEqual(first);
    expect(first).toMatchObject({ audience: 'existing_identity', email: person.email, handoff: null, expiresAt: before!.expiresAt!.toISOString() });
    expect(await generations(person.id, A.organisationId)).toEqual([before]);
    expect(await acceptance().accept(person, secret)).toEqual({ organisationId: A.organisationId });
    expect(await acceptance().accept(person, secret)).toEqual({ organisationId: A.organisationId });
    await expect(acceptance().open(secret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    expect(await owner.auditLog.count({ where: { entityId: person.id, action: 'accept' } })).toBe(1);
  });

  it('accepted on day six; refused once seven days have passed, shown expired, and a resend opens a new week', async () => {
    const dayOf = async (profileId: string, ageSeconds: number) => {
      await owner.$executeRaw`
        UPDATE invitation_issuances
           SET issued_at = now() - make_interval(secs => ${ageSeconds}),
               expires_at = now() - make_interval(secs => ${ageSeconds}) + interval '7 days'
         WHERE profile_id = ${profileId}::uuid AND organisation_id = ${A.organisationId}::uuid AND open_key IS NOT NULL`;
    };
    const sixDays = B.users.auditor;
    const sixSecret = await inviteAndDeliver(A, sixDays, UserRole.auditor);
    await dayOf(sixDays.id, 6 * 86_400);
    expect(await acceptance().accept(sixDays, sixSecret)).toEqual({ organisationId: A.organisationId });

    const late = B.users.standardUser;
    const lateSecret = await inviteAndDeliver(A, late, UserRole.auditor);
    await dayOf(late.id, 7 * 86_400 + 1);
    await expect(acceptance().open(lateSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    await expect(acceptance().accept(late, lateSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    expect(await membership(late.id, A.organisationId)).toMatchObject({ acceptedAt: null });
    expect((await query().summary(A.users.masterkey, late.id)).invitation).toMatchObject({ issuanceState: 'expired' });
    const next = await access().resendInvitation(A.users.masterkey, late.id);
    const fresh = await deliver(next);
    expect(await acceptance().accept(late, fresh)).toEqual({ organisationId: A.organisationId });
    await expect(acceptance().accept(late, lateSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
  });

  it('a cancellation racing an acceptance commits exactly one outcome', async () => {
    for (const person of [B.users.auditor, B.users.standardUser, B.users.superAdmin]) {
      const secret = await inviteAndDeliver(A, person, UserRole.auditor);
      const [cancel, accept] = await Promise.allSettled([
        access().cancelInvitation(A.users.masterkey, person.id),
        acceptance().accept(person, secret),
      ]);
      expect([cancel.status, accept.status].filter((s) => s === 'fulfilled'), person.id).toHaveLength(1);
      const [g] = await generations(person.id, A.organisationId);
      const m = await membership(person.id, A.organisationId);
      if (accept.status === 'fulfilled') {
        expect((cancel as PromiseRejectedResult).reason).toMatchObject({ response: { code: 'invitation_closed' } });
        expect(g).toMatchObject({ usedAt: expect.any(Date), cancelledAt: null });
        expect(m).toMatchObject({ acceptedAt: expect.any(Date) });
      } else {
        expect(accept.reason).toBeInstanceOf(InvitationNoLongerValidError);
        expect(g).toMatchObject({ usedAt: null, cancelledAt: expect.any(Date) });
        expect(m).toMatchObject({ acceptedAt: null });
      }
    }
  });
});

