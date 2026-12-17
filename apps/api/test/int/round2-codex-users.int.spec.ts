/**
 * phase3-round2-access-tree-and-upload (PR2): the Codex review's users
 * findings on the real database, the services on the RUNTIME role and the
 * routes through the real application:
 *  1. (item 22) a person whose company row was withdrawn while another
 *     company's stays is still listed — and restorable — by the reader who
 *     administers the withdrawn row; nobody else gains a row;
 *  2. (item 19) an identity created by another organisation's invitation
 *     that was cancelled or expired, never accepted anywhere, is handed off
 *     like a new account; an identity in use never is;
 *  3. (#7) the users lists are ordered and paged by this organisation's
 *     membership start, to the microsecond — never the identity's global
 *     creation;
 *  4. (re-review N2, N3, N6) only the latest withdrawal of a company and kind
 *     is restored; a super_admin restores only what the stored row lets it;
 *     the tree's people carry the kind of what they hold;
 *  5. (PR2 review, P1) a save based on a stale read of the access is refused
 *     `access_changed`, nothing written — also an empty save of a person made
 *     organisation-wide meanwhile; the access PUT reads a body at the
 *     contract's maximum; a masterkey with a company selected restores that
 *     company's withdrawals alone.
 * Synthetic tenants only, removed after each test. No Supabase Auth: the
 * handoff is a stub (the real token's minting is proven in
 * round2-identity.int.spec.ts).
 */
import { randomUUID } from 'node:crypto';
import { UserRole } from '@tonyai/db';
import { CATEGORIES, type ExpectedUserAccessRow, type UserAccessGrantDTO } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import { InvitationNoLongerValidError } from '../../src/auth/access-errors';
import { errorCodeOf } from '../../src/common/api-error';
import { USER_ACCESS_BODY_MAX_BYTES } from '../../src/common/runtime-limits';
import type { RequestUser } from '../../src/auth/auth.types';
import { activeMemberships } from '../../src/auth/organisation-membership';
import { PreferencesService } from '../../src/auth/preferences.service';
import { cursorBinding, encodeCursor, type KeysetSort } from '../../src/common/keyset-cursor';
import { MailService, type MailConfig, type MailTransport } from '../../src/mail/mail.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { InvitationAcceptanceService } from '../../src/users/invitation-acceptance.service';
import { InvitationDeliveryService } from '../../src/users/invitation-delivery.service';
import { UsersQueryService } from '../../src/users/users-query.service';
import { addMember, connect, connectOwner, createTenant, type Tenant } from './db';
import { startHttpApp, type HttpApp } from './http-app';

const MAIL: MailConfig = { host: '127.0.0.1', port: 2525, secure: false, from: 'TonyAI <int@tonyai.test>', appUrl: 'http://localhost:3000' };

let runtime: PrismaService;
let owner: PrismaService;
let http: HttpApp;
let A: Tenant;
let B: Tenant;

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
  A = await createTenant('UK', { siblingCompanies: true });
  B = await createTenant();
});

afterEach(async () => {
  const people = [...(A?.profileIds ?? []), ...(B?.profileIds ?? [])];
  if (people.length) await owner.auditLog.deleteMany({ where: { entityId: { in: people }, organisationId: null } });
  await Promise.all([A?.cleanup(), B?.cleanup()]);
}, 60_000);

const audit = () => new AuditService(runtime);
const access = () => new AccessAdminService(runtime, audit());
const query = () => new UsersQueryService(runtime);
const handoffStub = () => ({ handoffToken: vi.fn(async () => ({ tokenHash: 'stub-hash', type: 'invite' as const })) });
const acceptance = (authAdmin: ReturnType<typeof handoffStub> = handoffStub()) =>
  new InvitationAcceptanceService(runtime, authAdmin as never, audit());
const membership = (profileId: string, organisationId: string) =>
  owner.organisationMembership.findUnique({ where: { profileId_organisationId: { profileId, organisationId } } });
const electricity = (subsidiaryId: string): UserAccessGrantDTO => ({ subsidiaryId, categories: ['Electricity'] as never });

/** A generation delivered into memory — a new account's Auth step stubbed — and its link's secret. */
async function deliver(generationId: string): Promise<string> {
  const texts: string[] = [];
  const transport: MailTransport = { sendMail: vi.fn(async (m: { text: string }) => { texts.push(m.text); return {} as never; }) as never };
  const authAdmin = { isHeld: async () => false, ensureUser: vi.fn(async () => ({ banned: false })) };
  const outcome = await new InvitationDeliveryService(authAdmin as never, new MailService(transport, MAIL), {} as never).deliver(runtime, generationId);
  expect(outcome).toEqual({ delivered: true });
  return /\/invitation#token=([A-Za-z0-9_-]{43})/.exec(texts[0]!)![1]!;
}

async function invite(tenant: Tenant, email: string, role: UserRole, grants: UserAccessGrantDTO[] = []) {
  const outcome = await access().inviteMember(tenant.users.masterkey, { email, fullName: 'Typed Name', role, language: 'en', access: grants as never });
  if (outcome.kind !== 'invited') throw new Error(outcome.kind);
  return outcome;
}

/** The membership's start as the database holds it, to the microsecond. */
async function joinedAt(profileId: string, organisationId: string): Promise<string> {
  const [row] = await owner.$queryRaw<{ key: string }[]>`
    SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS key
      FROM organisation_memberships WHERE profile_id = ${profileId}::uuid AND organisation_id = ${organisationId}::uuid`;
  return row!.key;
}

// ── 1 ────────────────────────────────────────────────────────────────────────

describe('1. a withdrawal keeps the person listed by the reader who restores it (item 22)', () => {
  /** A standard user of both of A's companies, then the first withdrawn by the masterkey. */
  async function withdrawnFromFirst() {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId, A.otherSubsidiaryId], categories: ['Electricity'] });
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [electricity(A.otherSubsidiaryId)]);
    const [removal] = await owner.membershipAccessRemoval.findMany({ where: { profileId: person.id, organisationId: A.organisationId, restoredAt: null } });
    expect(removal).toMatchObject({ subsidiaryId: A.subsidiaryId, kind: 'assigned', role: UserRole.standard_user });
    return { person, removalId: removal!.id };
  }
  const rowsOf = (rows: { profileId: string; subsidiaryId: string | null; state: string }[], profileId: string) =>
    rows.filter((r) => r.profileId === profileId).map((r) => [r.subsidiaryId, r.state]);

  it("the first company's super_admin sees the withdrawn row (list, memberships, tree, by id) and restores it over HTTP", async () => {
    const { person, removalId } = await withdrawnFromFirst();
    const superAdmin = A.users.superAdmin; // granted A.subsidiaryId only
    expect((await query().list(superAdmin, { limit: 100 })).items.map((u) => u.id)).toContain(person.id);
    const page = await query().memberships(superAdmin, { limit: 100 });
    expect(rowsOf(page.items, person.id)).toEqual([[A.subsidiaryId, 'access_removed']]);
    expect(rowsOf(await query().treeRows(superAdmin), person.id)).toEqual([[A.subsidiaryId, 'access_removed']]);
    expect(rowsOf(await query().membershipsOf(superAdmin, person.id), person.id)).toEqual([[A.subsidiaryId, 'access_removed']]);

    const listed = await http.call(superAdmin.id, 'GET', '/users/memberships?limit=100');
    expect(listed.status, listed.text).toBe(200);
    expect(rowsOf(listed.json.items, person.id)).toEqual([[A.subsidiaryId, 'access_removed']]);
    const restored = await http.call(superAdmin.id, 'POST', `/users/${person.id}/access/restore`, { removalId });
    expect(restored.status, restored.text).toBe(200);
    expect(rowsOf(restored.json, person.id)).toEqual([[A.subsidiaryId, 'active']]);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, organisationId: A.organisationId } })).toBe(2);
  });

  it('a masterkey with the first company selected sees and restores it; the whole-organisation view lists it as before', async () => {
    const { person, removalId } = await withdrawnFromFirst();
    const viewing: RequestUser = { ...A.users.masterkey, viewSubsidiaryId: A.subsidiaryId };
    expect((await query().list(viewing, { limit: 100 })).items.map((u) => u.id)).toContain(person.id);
    expect(rowsOf((await query().memberships(viewing, { limit: 100 })).items, person.id)).toEqual([[A.subsidiaryId, 'access_removed']]);
    expect(rowsOf(await query().membershipsOf(viewing, person.id), person.id)).toEqual([[A.subsidiaryId, 'access_removed']]);
    await access().restoreAccess(viewing, person.id, { removalId });
    expect(rowsOf(await query().membershipsOf(viewing, person.id), person.id)).toEqual([[A.subsidiaryId, 'active']]);
    // Restored: listed through the row again, and the removal no longer admits anyone.
    expect(await owner.membershipAccessRemoval.count({ where: { id: removalId, restoredAt: { not: null } } })).toBe(1);
  });

  it("the other company's super_admin sees only its own row — nothing of the withdrawal; an unrelated super_admin, nothing", async () => {
    const { person } = await withdrawnFromFirst();
    const ofOther = await addMember(owner, A, UserRole.super_admin, { grants: [A.otherSubsidiaryId] });
    expect(rowsOf((await query().memberships(ofOther, { limit: 100 })).items, person.id)).toEqual([[A.otherSubsidiaryId, 'active']]);
    expect(rowsOf(await query().membershipsOf(ofOther, person.id), person.id)).toEqual([[A.otherSubsidiaryId, 'active']]);
    // B's super_admin: another organisation entirely.
    await expect(query().membershipsOf(B.users.superAdmin, person.id)).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    expect((await query().list(B.users.superAdmin, { limit: 100 })).items.map((u) => u.id)).not.toContain(person.id);
  });
});

// ── 2 ────────────────────────────────────────────────────────────────────────

describe("2. another organisation's closed invitation is no dead end (item 19)", () => {
  /** A fresh identity invited by A — its Auth step run — then A's generation closed by `close`. */
  async function closedAtA(close: (profileId: string) => Promise<void>) {
    const email = `int-fresh-${randomUUID().slice(0, 8)}@tonyai.test`;
    const invited = await invite(A, email, UserRole.auditor);
    A.profileIds.push(invited.profileId);
    const aSecret = await deliver(invited.generationId);
    await close(invited.profileId);
    await expect(acceptance().open(aSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    const bGeneration = (await invite(B, email, UserRole.standard_user, [electricity(B.subsidiaryId)])).generationId;
    // B issued it to an existing identity: what B's inviter sees stays that generation's.
    expect(await owner.invitationIssuance.findUniqueOrThrow({ where: { id: bGeneration }, select: { audience: true, profileId: true } }))
      .toEqual({ audience: 'existing_identity', profileId: invited.profileId });
    const person: RequestUser = { id: invited.profileId, email, fullName: 'Typed Name', role: UserRole.auditor, organisationId: null, accessibleSubsidiaryIds: [] };
    return { person, aSecret, bSecret: await deliver(bGeneration) };
  }

  /** B's link opened, handed off, accepted, the password recorded; A's stays pending and confers nothing. */
  async function acceptAtB(person: RequestUser, aSecret: string, bSecret: string) {
    const stub = handoffStub();
    expect(await acceptance(stub).open(bSecret)).toMatchObject({ audience: 'new_account', email: person.email, handoff: { tokenHash: 'stub-hash', type: 'invite' } });
    expect(stub.handoffToken).toHaveBeenCalledWith(person.id, person.email);
    // Opening consumed nothing; the handoff signs the recipient in, who accepts.
    expect(await acceptance().accept(person, bSecret)).toEqual({ organisationId: B.organisationId });
    // Then sets a password (Auth's step), recorded in B.
    await new PreferencesService(runtime, audit()).recordPasswordSet({ ...person, organisationId: B.organisationId }, 'invite', randomUUID());
    expect(await owner.auditLog.count({ where: { entityId: person.id, action: 'password_set', organisationId: B.organisationId } })).toBe(1);

    expect(await membership(person.id, B.organisationId)).toMatchObject({ acceptedAt: expect.any(Date) });
    expect(await membership(person.id, A.organisationId)).toMatchObject({ acceptedAt: null, removedAt: null });
    expect(await activeMemberships(runtime, person.id)).toEqual([{ organisationId: B.organisationId, role: UserRole.standard_user }]);
    // A's closed generation stays closed, opened or accepted.
    await expect(acceptance().open(aSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    await expect(acceptance().accept(person, aSecret)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    // The guard: B answers, A is no membership at all.
    const inB = await http.call(person.id, 'GET', '/me', undefined, undefined, B.organisationId);
    expect(inB.status, inB.text).toBe(200);
    const inA = await http.call(person.id, 'GET', '/me', undefined, undefined, A.organisationId);
    expect([inA.status, inA.json?.code], inA.text).toEqual([404, 'organisation_not_found']);
    // Now in use: a later link of any organisation answers existing_identity, no handoff.
    const again = handoffStub();
    const resent = await deliver(await access().resendInvitation(A.users.masterkey, person.id));
    expect(await acceptance(again).open(resent)).toMatchObject({ audience: 'existing_identity', handoff: null });
    expect(again.handoffToken).not.toHaveBeenCalled();
  }

  it('cancelled at A: B is accepted through a handoff', async () => {
    const { person, aSecret, bSecret } = await closedAtA((id) => access().cancelInvitation(A.users.masterkey, id));
    await acceptAtB(person, aSecret, bSecret);
  });

  it('expired at A: B is accepted through a handoff', async () => {
    const { person, aSecret, bSecret } = await closedAtA(async (id) => {
      await owner.$executeRaw`
        UPDATE invitation_issuances
           SET issued_at = now() - make_interval(secs => ${7 * 86_400 + 1}),
               expires_at = now() - make_interval(secs => ${7 * 86_400 + 1}) + interval '7 days'
         WHERE profile_id = ${id}::uuid AND organisation_id = ${A.organisationId}::uuid AND open_key IS NOT NULL`;
    });
    await acceptAtB(person, aSecret, bSecret);
  });

  it('an identity accepted in A opens B\'s link as an existing identity: no handoff is minted', async () => {
    const person = A.users.auditor;
    const secret = await deliver((await invite(B, person.email, UserRole.auditor)).generationId);
    const stub = handoffStub();
    expect(await acceptance(stub).open(secret)).toMatchObject({ audience: 'existing_identity', email: person.email, handoff: null });
    expect(stub.handoffToken).not.toHaveBeenCalled();
  });

  it("B's inviter-facing view is unchanged while pending: the typed name, the membership's start, nothing of A", async () => {
    const { person } = await closedAtA((id) => access().cancelInvitation(A.users.masterkey, id));
    const shown = await query().summary(B.users.masterkey, person.id);
    expect(shown).toMatchObject({ fullName: 'Typed Name', status: 'invited', disabledAt: null, createdAt: expect.any(String) });
    expect(shown.createdAt.slice(0, 23)).toBe((await joinedAt(person.id, B.organisationId)).slice(0, 23));
    expect(JSON.stringify(shown)).not.toMatch(/audience|new_account|existing_identity/);
  });
});

// ── 3 ────────────────────────────────────────────────────────────────────────

describe("3. the users lists follow this organisation's membership, to the microsecond (#7)", () => {
  /**
   * Six people of A whose A memberships start, newest first: one millisecond
   * on, a sub-millisecond neighbour, a microsecond tie of two, a neighbour
   * below, and a millisecond before — far in the future, so they lead the
   * list ahead of the tenant's own people.
   */
  async function sixAroundOneMillisecond() {
    const people: RequestUser[] = [];
    for (let i = 0; i < 6; i++) people.push(await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId] }));
    const starts = ['2100-01-01T00:00:00.124000Z', '2100-01-01T00:00:00.123999Z', '2100-01-01T00:00:00.123456Z', '2100-01-01T00:00:00.123456Z', '2100-01-01T00:00:00.123455Z', '2100-01-01T00:00:00.122999Z'];
    for (const [i, p] of people.entries()) {
      await owner.$executeRaw`UPDATE organisation_memberships SET created_at = ${starts[i]}::timestamptz
                               WHERE profile_id = ${p.id}::uuid AND organisation_id = ${A.organisationId}::uuid`;
    }
    // The tie breaks on the larger id first.
    const [t1, t2] = [people[2]!.id, people[3]!.id].sort().reverse();
    return [people[0]!.id, people[1]!.id, t1!, t2!, people[4]!.id, people[5]!.id];
  }

  it.each([1, 2, 3, 4, 5])('pages of %i walk every person once, in the membership order', async (limit) => {
    const order = await sixAroundOneMillisecond();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const page = await query().list(A.users.masterkey, { limit, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((u) => u.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen.slice(0, 6)).toEqual(order);
    expect(new Set(seen).size).toBe(seen.length);
    const whole = (await query().list(A.users.masterkey, { limit: 100 })).items.map((u) => u.id);
    expect(seen).toEqual(whole);
  });

  it('the memberships list pages the same way; the tree has the same order', async () => {
    const order = await sixAroundOneMillisecond();
    const people = (rows: { profileId: string }[]) => [...new Set(rows.map((r) => r.profileId))];
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const page = await query().memberships(A.users.masterkey, { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...people(page.items));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen.slice(0, 6)).toEqual(order);
    expect(people(await query().treeRows(A.users.masterkey)).slice(0, 6)).toEqual(order);
  });

  it("the cursor and the shown date are this organisation's membership start — never another organisation's identity creation", async () => {
    const order = await sixAroundOneMillisecond();
    // B's auditor invited into A: its A membership the newest of all.
    const visitor = B.users.auditor;
    await invite(A, visitor.email, UserRole.auditor);
    await owner.$executeRaw`UPDATE organisation_memberships SET created_at = '2100-01-02T00:00:00.000001Z'::timestamptz
                             WHERE profile_id = ${visitor.id}::uuid AND organisation_id = ${A.organisationId}::uuid`;
    const first = await query().list(A.users.masterkey, { limit: 1 });
    expect(first.items.map((u) => u.id)).toEqual([visitor.id]);
    expect(first.items[0]!.createdAt).toBe('2100-01-02T00:00:00.000Z');
    const decoded = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString()) as { s: [string, string] };
    expect(decoded.s).toEqual(['2100-01-02T00:00:00.000001Z', visitor.id]);
    const profileCreated = (await owner.profile.findUniqueOrThrow({ where: { id: visitor.id }, select: { createdAt: true } })).createdAt.toISOString();
    expect(Buffer.from(first.nextCursor!, 'base64url').toString()).not.toContain(profileCreated);
    const second = await query().list(A.users.masterkey, { limit: 1, cursor: first.nextCursor! });
    expect(second.items.map((u) => u.id)).toEqual([order[0]]);
  });

  it('a cursor of the profile-ordered sort is 400 validation_failed over HTTP', async () => {
    const old: KeysetSort = {
      endpoint: 'users', table: 'profiles', name: 'newest',
      keys: [{ field: 'createdAt', kind: 'timestamp3', direction: 'desc' }, { field: 'id', kind: 'uuid', direction: 'desc' }],
    };
    const cursor = encodeCursor(old, cursorBinding(old, {}), [new Date(), A.users.masterkey.id]);
    for (const path of ['/users', '/users/memberships']) {
      const answer = await http.call(A.users.masterkey.id, 'GET', `${path}?cursor=${cursor}`);
      expect([answer.status, answer.json?.code], path).toEqual([400, 'validation_failed']);
    }
  });
});

// ── 4 ────────────────────────────────────────────────────────────────────────

describe('4. restore follows the stored withdrawal; the tree names the kind (re-review N2, N3, N6)', () => {
  const codeOf = async (p: Promise<unknown>) => errorCodeOf(await p.then(() => null, (e: unknown) => e));
  const grant = (subsidiaryId: string, categories: string[]): UserAccessGrantDTO => ({ subsidiaryId, categories: categories as never });
  const removalsAt = (profileId: string, subsidiaryId: string) =>
    owner.membershipAccessRemoval.findMany({ where: { profileId, organisationId: A.organisationId, subsidiaryId }, orderBy: [{ removedAt: 'asc' }, { id: 'asc' }] });
  const restoreAudits = (profileId: string) => owner.auditLog.count({ where: { entityId: profileId, action: 'restore' } });

  it('N2: a stale form for an older, wider withdrawal is refused (409 access_restore_superseded) once a later one of the company and kind exists; nothing written; the latest restores', async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId, A.otherSubsidiaryId], categories: ['Electricity', 'Fuel'] });
    const other = grant(A.otherSubsidiaryId, ['Electricity', 'Fuel']);
    // R1: Electricity + Fuel at A withdrawn; then Fuel alone granted at A and withdrawn again (R2).
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [other]);
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [other, grant(A.subsidiaryId, ['Fuel'])]);
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [other]);
    const [r1, r2] = await removalsAt(person.id, A.subsidiaryId);
    expect(r1).toMatchObject({ kind: 'assigned', categories: ['Electricity', 'Fuel'], restoredAt: null });
    expect(r2).toMatchObject({ kind: 'assigned', categories: ['Fuel'], restoredAt: null });
    // The list offers only the latest.
    const offered = (await query().membershipsOf(A.users.masterkey, person.id)).filter((r) => r.state === 'access_removed').map((r) => r.removal!.id);
    expect(offered).toEqual([r2!.id]);

    const stale = await http.call(A.users.masterkey.id, 'POST', `/users/${person.id}/access/restore`, { removalId: r1!.id });
    expect([stale.status, stale.json?.code], stale.text).toEqual([409, 'access_restore_superseded']);
    expect(await codeOf(access().restoreAccess(A.users.masterkey, person.id, { removalId: r1!.id }))).toBe('access_restore_superseded');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, subsidiaryId: A.subsidiaryId } })).toBe(0);
    expect(await owner.membershipAccessRemoval.findUniqueOrThrow({ where: { id: r1!.id } })).toMatchObject({ restoredAt: null, restoredBy: null });
    expect(await restoreAudits(person.id)).toBe(0);

    await access().restoreAccess(A.users.masterkey, person.id, { removalId: r2!.id });
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id, subsidiaryId: A.subsidiaryId }, select: { kind: true, categories: true } }))
      .toEqual([{ kind: 'assigned', categories: ['Fuel'] }]);
    expect(await restoreAudits(person.id)).toBe(1);
    // R2 restored and withdrawn again: R1 stays superseded (a later row, restored or not, replaces it).
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [other]);
    expect(await codeOf(access().restoreAccess(A.users.masterkey, person.id, { removalId: r1!.id }))).toBe('access_restore_superseded');
    expect(await restoreAudits(person.id)).toBe(1);
  });

  it("N3: a super_admin may not restore a role-less legacy row, a super_admin's row or a reporter grant of its company, even asking for standard_user; nothing written", async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.otherSubsidiaryId], categories: ['Electricity'] });
    const actor = A.users.superAdmin; // granted A.subsidiaryId only
    /** A kept withdrawal at A's first company, as the trigger or the legacy back-fill keeps it. */
    const kept = async (row: { kind: string | null; role: UserRole | null; categories: string[] | null; minutesAgo: number }) => {
      const known = row.categories !== null;
      const complete = row.kind !== null && row.role !== null && known;
      const legacy = complete ? null : await owner.auditLog.create({ data: {
        userId: A.users.masterkey.id, role: 'masterkey', organisationId: A.organisationId, action: 'delete', entity: 'subsidiary_access',
        entityId: person.id, diff: { subsidiaryId: A.subsidiaryId }, createdAt: new Date(Date.now() - row.minutesAgo * 60_000 - 1_000),
      } });
      return owner.membershipAccessRemoval.create({ data: {
        profileId: person.id, organisationId: A.organisationId, subsidiaryId: A.subsidiaryId, kind: row.kind, role: row.role,
        categories: row.categories ?? [], categoriesKnown: known, source: complete ? 'removal' : 'audit_backfill',
        auditLogId: legacy?.id ?? null, removedAt: new Date(Date.now() - row.minutesAgo * 60_000),
      } });
    };
    const reporter = await kept({ kind: 'central_reporter', role: UserRole.standard_user, categories: ['Electricity'], minutesAgo: 1 });
    const superRole = await kept({ kind: 'assigned', role: UserRole.super_admin, categories: [], minutesAgo: 2 });
    const roleless = await kept({ kind: 'assigned', role: null, categories: null, minutesAgo: 3 });
    const kindless = await kept({ kind: null, role: UserRole.standard_user, categories: ['Electricity'], minutesAgo: 4 });

    for (const r of [superRole, roleless, kindless, reporter]) {
      expect(await codeOf(access().restoreAccess(actor, person.id, { removalId: r.id, kind: 'assigned', role: 'standard_user', categories: ['Electricity'] })), r.id)
        .toBe('user_not_found');
    }
    const answer = await http.call(actor.id, 'POST', `/users/${person.id}/access/restore`, { removalId: roleless.id, kind: 'assigned', role: 'standard_user', categories: ['Electricity'] });
    expect([answer.status, answer.json?.code], answer.text).toEqual([404, 'user_not_found']);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, subsidiaryId: A.subsidiaryId } })).toBe(0);
    expect(await owner.membershipAccessRemoval.count({ where: { profileId: person.id, restoredAt: { not: null } } })).toBe(0);
    expect(await restoreAudits(person.id)).toBe(0);
    // None of them is offered to the super_admin either: the person is not even listed to it.
    expect(await codeOf(query().membershipsOf(actor, person.id))).toBe('user_not_found');
    // The masterkey is unchanged: the latest assigned row (the super_admin role's) restores.
    await access().restoreAccess(A.users.masterkey, person.id, { removalId: superRole.id });
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id, subsidiaryId: A.subsidiaryId }, select: { kind: true, role: true } }))
      .toEqual([{ kind: 'assigned', role: 'super_admin' }]);
  });

  it("N6: the tree's people name the kind — a company role is assigned, a central reporter grant central_reporter, the organisation level assigned", async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId], categories: ['Electricity'] });
    await owner.userSubsidiaryAccess.create({ data: {
      userId: person.id, subsidiaryId: A.otherSubsidiaryId, organisationId: A.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: ['Electricity'],
    } });
    const answer = await http.call(A.users.masterkey.id, 'GET', '/company-tree');
    expect(answer.status, answer.text).toBe(200);
    const people = answer.json.people as { profileId: string; subsidiaryId: string | null; role: string; kind: string }[];
    expect(people.filter((p) => p.profileId === person.id).map((p) => [p.subsidiaryId, p.kind]).sort())
      .toEqual([[A.subsidiaryId, 'assigned'], [A.otherSubsidiaryId, 'central_reporter']].sort());
    expect(people.find((p) => p.profileId === A.users.masterkey.id)).toMatchObject({ subsidiaryId: null, role: 'masterkey', kind: 'assigned' });
    expect(people.every((p) => p.kind === 'assigned' || p.kind === 'central_reporter')).toBe(true);
  });
});

// ── 5 ────────────────────────────────────────────────────────────────────────

describe('5. a stale access save, and a restore outside the selected company (PR2 review)', () => {
  const codeOf = async (p: Promise<unknown>) => errorCodeOf(await p.then(() => null, (e: unknown) => e));
  const grant = (subsidiaryId: string, categories: string[]): UserAccessGrantDTO => ({ subsidiaryId, categories: categories as never });
  /** The person's assigned company rows as an access editor reads them. */
  const readAccess = async (profileId: string): Promise<ExpectedUserAccessRow[]> =>
    (await owner.userSubsidiaryAccess.findMany({ where: { userId: profileId, organisationId: A.organisationId, kind: 'assigned' }, select: { subsidiaryId: true, role: true, categories: true } }))
      .map((r) => ({ subsidiaryId: r.subsidiaryId, role: r.role as ExpectedUserAccessRow['role'], categories: r.categories as never }));
  const auditsBy = (actorId: string, profileId: string) => owner.auditLog.count({ where: { userId: actorId, entityId: profileId } });

  it('P1: two administrators read the same access; the first withdraws the second company; the second, saving the first company on its stale read, is refused 409 access_changed and the withdrawal stands', async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId, A.otherSubsidiaryId], categories: ['Electricity'] });
    const second = await addMember(owner, A, UserRole.masterkey);
    const firstRead = await readAccess(person.id);
    const secondRead = await readAccess(person.id);
    expect(secondRead).toHaveLength(2);

    // Administrator 1 withdraws the second company, its read still current.
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [grant(A.subsidiaryId, ['Electricity'])], firstRead);
    expect(await owner.membershipAccessRemoval.count({ where: { profileId: person.id, subsidiaryId: A.otherSubsidiaryId } })).toBe(1);

    // Administrator 2 changes the first company's categories on its read, which still holds the second company.
    const body = { access: [grant(A.subsidiaryId, ['Electricity', 'Fuel']), grant(A.otherSubsidiaryId, ['Electricity'])], expectedAccess: secondRead };
    const stale = await http.call(second.id, 'PUT', `/users/${person.id}/access`, body);
    expect([stale.status, stale.json?.code], stale.text).toEqual([409, 'access_changed']);
    expect(await codeOf(access().replaceSubsidiaryAccess(second, person.id, body.access, body.expectedAccess))).toBe('access_changed');
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id, organisationId: A.organisationId }, select: { subsidiaryId: true, categories: true } }))
      .toEqual([{ subsidiaryId: A.subsidiaryId, categories: ['Electricity'] }]);
    expect(await owner.membershipAccessRemoval.count({ where: { profileId: person.id } })).toBe(1);
    expect(await auditsBy(second.id, person.id)).toBe(0);

    // Reopened: the fresh read saves.
    const fresh = await http.call(second.id, 'PUT', `/users/${person.id}/access`, { access: [grant(A.subsidiaryId, ['Electricity', 'Fuel'])], expectedAccess: await readAccess(person.id) });
    expect(fresh.status, fresh.text).toBe(200);
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id, organisationId: A.organisationId }, select: { subsidiaryId: true, categories: true } }))
      .toEqual([{ subsidiaryId: A.subsidiaryId, categories: ['Electricity', 'Fuel'] }]);
  });

  it('a person made an auditor meanwhile: an empty save on the stale read is 409 access_changed, never a success; nothing written; the fresh (empty) read saves', async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId], categories: ['Electricity'] });
    const second = await addMember(owner, A, UserRole.masterkey);
    const staleRead = await readAccess(person.id);
    expect(staleRead).toHaveLength(1);

    // Administrator 1 makes the person an auditor: the company row goes.
    await access().setRole(A.users.masterkey, person.id, UserRole.auditor);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id } })).toBe(0);

    // Administrator 2 clears the companies on its read, which still holds one.
    const stale = await http.call(second.id, 'PUT', `/users/${person.id}/access`, { access: [], expectedAccess: staleRead });
    expect([stale.status, stale.json?.code], stale.text).toEqual([409, 'access_changed']);
    expect(await codeOf(access().replaceSubsidiaryAccess(second, person.id, [], staleRead))).toBe('access_changed');
    expect(await auditsBy(second.id, person.id)).toBe(0);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id } })).toBe(0);

    const fresh = await http.call(second.id, 'PUT', `/users/${person.id}/access`, { access: [], expectedAccess: await readAccess(person.id) });
    expect(fresh.status, fresh.text).toBe(200);
    expect(await auditsBy(second.id, person.id)).toBe(0);
  });

  it('the access PUT reads a body at the contract maximum (both lists at 500 rows, every category) and refuses one past its own cap with 413', async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId], categories: ['Electricity'] });
    const every = [...CATEGORIES];
    const rows = (n: number) => Array.from({ length: n }, () => ({ subsidiaryId: randomUUID(), role: 'standard_user', categories: every }));
    // Past the global 100 KiB (200 companies × 13 categories in both lists measured 109,631 bytes):
    // read, parsed and judged — the stale read is refused, not the body's size.
    const largest = { access: rows(500), expectedAccess: rows(500) };
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeGreaterThan(102_400);
    const judged = await http.call(A.users.masterkey.id, 'PUT', `/users/${person.id}/access`, largest);
    expect([judged.status, judged.json?.code], judged.text).toEqual([409, 'access_changed']);
    const tooLarge = await http.call(A.users.masterkey.id, 'PUT', `/users/${person.id}/access`, { access: [], expectedAccess: [], pad: 'x'.repeat(USER_ACCESS_BODY_MAX_BYTES) });
    expect(tooLarge.status, tooLarge.text).toBe(413);
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id }, select: { subsidiaryId: true } })).toEqual([{ subsidiaryId: A.subsidiaryId }]);
  });

  it("a masterkey with the second company selected may not restore the first company's withdrawal (404 user_not_found, nothing written); the whole-organisation view restores it", async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId, A.otherSubsidiaryId], categories: ['Electricity'] });
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, [grant(A.otherSubsidiaryId, ['Electricity'])]);
    const [removal] = await owner.membershipAccessRemoval.findMany({ where: { profileId: person.id, organisationId: A.organisationId, subsidiaryId: A.subsidiaryId } });
    const viewingOther: RequestUser = { ...A.users.masterkey, viewSubsidiaryId: A.otherSubsidiaryId };
    expect(await codeOf(access().restoreAccess(viewingOther, person.id, { removalId: removal!.id }))).toBe('user_not_found');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, subsidiaryId: A.subsidiaryId } })).toBe(0);
    expect(await owner.membershipAccessRemoval.findUniqueOrThrow({ where: { id: removal!.id } })).toMatchObject({ restoredAt: null, restoredBy: null });
    expect(await owner.auditLog.count({ where: { entityId: person.id, action: 'restore' } })).toBe(0);

    await access().restoreAccess({ ...A.users.masterkey, viewSubsidiaryId: null }, person.id, { removalId: removal!.id });
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, subsidiaryId: A.subsidiaryId, kind: 'assigned' } })).toBe(1);
  });
});
