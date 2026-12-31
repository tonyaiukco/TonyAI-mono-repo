import { createApprovalTenant } from './tr-releases';
/**
 * phase3-round2-access-tree-and-upload, PR2 groups 2–5 on the real database,
 * the services on the RUNTIME role and the routes through the real
 * application:
 *  - 2.2 restoring a kept withdrawal, and the memberships rows that offer it;
 *  - 3.2 personnel open an independent organisation (POST /organisations);
 *  - 3.3/3.4 the company tree: who reads it, moves and retirement;
 *  - 4.2 stored review routes drive the queues; 4.3 the operator's routing
 *    reconciliation of legacy pending items;
 *  - 5.1/5.2 the bulk upload intake and its eligibility verdict.
 * Synthetic tenants only, removed after each test with their Storage objects.
 */
import { randomUUID } from 'node:crypto';
import { ActivityRecordStatus, UserRole } from '@tonyai/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { BulkUploadsService } from '../../src/bulk-uploads/bulk-uploads.service';
import { MailService } from '../../src/mail/mail.service';
import { AuthAdminService } from '../../src/users/auth-admin.service';
import { PasswordResetService } from '../../src/users/password-reset.service';
import { InvitationAcceptanceService } from '../../src/users/invitation-acceptance.service';
import { invitationDigest, newInvitationSecret } from '../../src/users/invitation-issuances';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { errorCodeOf } from '../../src/common/api-error';
import { CompanyTreeService } from '../../src/company-tree/company-tree.service';
import { OnboardingOperator } from '../../src/onboarding/onboarding-operator';
import type { PrismaService } from '../../src/prisma/prisma.service';
import type { StorageService } from '../../src/storage/storage.service';
import { UsersQueryService } from '../../src/users/users-query.service';
import { at, CARD_COLUMN, cardWorkbook, type CardRow } from '../fixtures/bulk/mobile-combustion';
import {
  addMember, attachEvidence, connect, connectOwner, createRecord, deferred, holdBefore, recordInput, TENANT_ORG_PREFIX, type Tenant,
} from './db';
import { formedBatchRecord } from './fuel-batch-fixture';
import { startHttpApp, XLSX, type Answer, type HttpApp } from './http-app';
import { failingAuditClient, lifecycleServices } from './services';
import { localStorage, objectExists, removeTenantObjects } from './storage';
import { loadTrReleases } from './tr-releases';

let runtime: PrismaService;
let owner: PrismaService;
let http: HttpApp;
let storage: StorageService;
let A: Tenant;
let B: Tenant;
/** Organisations a test opened through POST /organisations, removed after it. */
const opened: string[] = [];
const authUsers: string[] = [];
function localAuthAdmin() {
  const url = new URL(process.env.SUPABASE_URL ?? '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Expected local Auth');
  return createClient(url.toString(), process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  }).auth.admin;
}

beforeAll(async () => {
  await loadTrReleases();
  runtime = connect(4);
  owner = connectOwner(2);
  storage = localStorage();
  // Model two admitted writes as on separate replicas, so the create test
  // reaches the database's idempotence check with both requests.
  vi.stubEnv('MUTATION_USER_CONCURRENCY', '2');
  try {
    http = await startHttpApp();
  } finally {
    vi.unstubAllEnvs();
  }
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
  for (const id of authUsers.splice(0)) await localAuthAdmin().deleteUser(id);
  for (const id of opened.splice(0)) {
    await owner.auditLog.deleteMany({ where: { organisationId: id } });
    await owner.organisation.delete({ where: { id } }).catch(() => undefined);
  }
  for (const t of [A, B]) {
    if (!t) continue;
    for (const subsidiaryId of [t.subsidiaryId, t.otherSubsidiaryId]) {
      await removeTenantObjects(runtime, storage, { subsidiaryId, organisationId: t.organisationId });
    }
  }
  await Promise.all([A?.cleanup(), B?.cleanup()]);
}, 60_000);

const access = (db: PrismaService = runtime) => new AccessAdminService(db, new AuditService(db));
const query = () => new UsersQueryService(runtime);
const ok = (answer: Answer, status = 200): any => {
  if (answer.status !== status) throw new Error(`expected ${status}, got ${answer.status}: ${answer.text}`);
  return answer.json;
};
const codeOf = async (p: Promise<unknown>) => errorCodeOf(await p.then(() => null, (e: unknown) => e));

// ── 2.2 Restore ──────────────────────────────────────────────────────────────

describe('2.2 restoring a kept withdrawal', () => {
  /**
   * A kept withdrawal written by the owner: a complete one as the access
   * trigger keeps it (`removal`); one missing a fact as the legacy back-fill
   * keeps it (`audit_backfill`, naming its legacy delete row).
   */
  const removal = async (profileId: string, subsidiaryId: string, row: { kind?: string | null; role?: UserRole | null; categories?: string[] | null }) => {
    const kind = row.kind === undefined ? 'assigned' : row.kind;
    const role = row.role === undefined ? UserRole.standard_user : row.role;
    const known = row.categories !== null && row.categories !== undefined;
    const complete = kind !== null && role !== null && known;
    const legacyRow = complete ? null : await owner.auditLog.create({ data: {
      userId: A.users.masterkey.id, role: 'masterkey', organisationId: A.organisationId, action: 'delete', entity: 'subsidiary_access',
      entityId: profileId, diff: { subsidiaryId }, createdAt: new Date(Date.now() - 120_000),
    } });
    return owner.membershipAccessRemoval.create({
      data: {
        profileId, organisationId: A.organisationId, subsidiaryId, kind, role, categories: row.categories ?? [], categoriesKnown: known,
        source: complete ? 'removal' : 'audit_backfill', auditLogId: legacyRow?.id ?? null, removedAt: new Date(Date.now() - 60_000),
      },
    });
  };

  it('restores a known row exactly — a recorded empty category list included — with its audit and restoredAt in one transaction; a replay is membership_exists', async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.otherSubsidiaryId], categories: [] });
    await access().replaceSubsidiaryAccess(A.users.masterkey, person.id, []);
    const [kept] = await owner.membershipAccessRemoval.findMany({ where: { profileId: person.id } });
    expect(kept).toMatchObject({ subsidiaryId: A.otherSubsidiaryId, kind: 'assigned', role: 'standard_user', categories: [], categoriesKnown: true, restoredAt: null });
    const row = (await query().membershipsOf(A.users.masterkey, person.id)).find((r) => r.state === 'access_removed');
    expect(row?.removal?.plan).toEqual({ ready: true, grant: { subsidiaryId: A.otherSubsidiaryId, kind: 'assigned', role: 'standard_user', categories: [] } });

    // An audit that fails takes the restore with it.
    await expect(access(failingAuditClient(runtime)).restoreAccess(A.users.masterkey, person.id, { removalId: kept!.id })).rejects.toThrow();
    expect(await owner.membershipAccessRemoval.findUniqueOrThrow({ where: { id: kept!.id } })).toMatchObject({ restoredAt: null, restoredBy: null });
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id } })).toBe(0);

    await access().restoreAccess(A.users.masterkey, person.id, { removalId: kept!.id });
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id }, select: { subsidiaryId: true, kind: true, role: true, categories: true } }))
      .toEqual([{ subsidiaryId: A.otherSubsidiaryId, kind: 'assigned', role: 'standard_user', categories: [] }]);
    expect(await owner.membershipAccessRemoval.findUniqueOrThrow({ where: { id: kept!.id } })).toMatchObject({ restoredAt: expect.any(Date), restoredBy: A.users.masterkey.id });
    const rows = await owner.auditLog.findMany({ where: { entityId: person.id, action: 'restore' } });
    expect(rows).toEqual([expect.objectContaining({
      entity: 'subsidiary_access', userId: A.users.masterkey.id, organisationId: A.organisationId,
      diff: { removalId: kept!.id, subsidiaryId: A.otherSubsidiaryId, kind: 'assigned', role: 'standard_user', categories: [] },
    })]);
    // Restored: no longer offered; a replay is refused and writes nothing.
    expect((await query().membershipsOf(A.users.masterkey, person.id)).filter((r) => r.state === 'access_removed')).toEqual([]);
    expect(await codeOf(access().restoreAccess(A.users.masterkey, person.id, { removalId: kept!.id }))).toBe('membership_exists');
    expect(await owner.auditLog.count({ where: { entityId: person.id, action: 'restore' } })).toBe(1);
  });

  it('a legacy row with no role asks for one (access_restore_incomplete), then restores with the explicit choice', async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId] });
    const legacy = await removal(person.id, A.otherSubsidiaryId, { role: null, categories: null });
    const row = (await query().membershipsOf(A.users.masterkey, person.id)).find((r) => r.removal?.id === legacy.id);
    expect(row).toMatchObject({ state: 'access_removed', role: null, removal: { plan: { ready: false, missing: ['role', 'categories'] } } });
    expect(await codeOf(access().restoreAccess(A.users.masterkey, person.id, { removalId: legacy.id }))).toBe('access_restore_incomplete');
    expect(await codeOf(access().restoreAccess(A.users.masterkey, person.id, { removalId: legacy.id, role: 'standard_user' }))).toBe('access_restore_incomplete');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, subsidiaryId: A.otherSubsidiaryId } })).toBe(0);
    await access().restoreAccess(A.users.masterkey, person.id, { removalId: legacy.id, role: 'standard_user', categories: ['Electricity'] });
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id, subsidiaryId: A.otherSubsidiaryId }, select: { role: true, categories: true } }))
      .toEqual([{ role: 'standard_user', categories: ['Electricity'] }]);
  });

  it("a super_admin restores only a standard user's company row inside its companies; never a reporter grant or a super_admin's role", async () => {
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId] });
    // Withdrawn by any writer: the access trigger keeps it (a standard user's row of the super_admin's company).
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: person.id } });
    const [kept] = await owner.membershipAccessRemoval.findMany({ where: { profileId: person.id } });
    const outside = await removal(person.id, A.otherSubsidiaryId, { categories: ['Electricity'] });
    const reporter = await removal(person.id, A.subsidiaryId, { kind: 'central_reporter', categories: ['Electricity'] });
    const superRole = await removal(person.id, A.subsidiaryId, { role: UserRole.super_admin, categories: [] });
    const actor = A.users.superAdmin;
    expect(await codeOf(access().restoreAccess(actor, person.id, { removalId: outside.id }))).toBe('user_not_found');
    expect(await codeOf(access().restoreAccess(actor, person.id, { removalId: reporter.id }))).toBe('user_not_found');
    // PR2 review (N3): the stored row decides — a super_admin's role is not the super_admin's to know of.
    expect(await codeOf(access().restoreAccess(actor, person.id, { removalId: superRole.id }))).toBe('user_not_found');
    expect(await codeOf(access().restoreAccess(actor, person.id, { removalId: superRole.id, role: 'standard_user', categories: ['Electricity'] }))).toBe('user_not_found');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id } })).toBe(0);
    // Only the standard user's own company row is offered to the super_admin. The masterkey is offered the
    // latest withdrawal of each company and kind (the kept one is later than the super_admin role's).
    const mine = (await query().membershipsOf(actor, person.id)).filter((r) => r.state === 'access_removed').map((r) => r.removal!.id);
    expect(mine).toEqual([kept!.id]);
    const all = (await query().membershipsOf(A.users.masterkey, person.id)).filter((r) => r.state === 'access_removed').map((r) => r.removal!.id);
    expect(all.sort()).toEqual([outside.id, kept!.id, reporter.id].sort());
    // PR2 review (N2): the super_admin role's withdrawal is older than the kept one of the same company and
    // kind, so even the masterkey cannot restore it; it names the role on the latest one instead.
    expect(await codeOf(access().restoreAccess(A.users.masterkey, person.id, { removalId: superRole.id }))).toBe('access_restore_superseded');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id } })).toBe(0);
    await access().restoreAccess(A.users.masterkey, person.id, { removalId: kept!.id, role: 'super_admin' });
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: person.id }, select: { role: true, subsidiaryId: true } }))
      .toEqual([{ role: 'super_admin', subsidiaryId: A.subsidiaryId }]);
  });

  it('the runtime role may set only restored_at and restored_by on a kept withdrawal', async () => {
    const attempt = (sql: string) => runtime.$executeRawUnsafe(sql).then(() => null, (e: unknown) => String(e));
    expect(await attempt('UPDATE membership_access_removals SET restored_at = now(), restored_by = NULL WHERE false')).toBeNull();
    for (const column of ['role = role', 'kind = kind', 'categories = categories', 'removed_at = removed_at', 'subsidiary_id = subsidiary_id']) {
      expect(await attempt(`UPDATE membership_access_removals SET ${column} WHERE false`), column).toMatch(/permission denied/);
    }
    expect(await attempt('DELETE FROM membership_access_removals WHERE false')).toMatch(/permission denied/);
  });
});

describe('2.1/2.2 the memberships rows', () => {
  it('shows a pending, an expired and a removed membership with its plan; a super_admin sees only its standard users there', async () => {
    const pendingPerson = B.users.auditor;
    const invited = await access().inviteMember(A.users.masterkey, {
      email: pendingPerson.email, fullName: 'X', role: UserRole.standard_user, language: 'en', access: [{ subsidiaryId: A.subsidiaryId, categories: ['Electricity'] as never }],
    });
    const expiredPerson = B.users.standardUser;
    await access().inviteMember(A.users.masterkey, {
      email: expiredPerson.email, fullName: 'X', role: UserRole.standard_user, language: 'en', access: [{ subsidiaryId: A.otherSubsidiaryId, categories: ['Electricity'] as never }],
    });
    await owner.$executeRaw`UPDATE invitation_issuances SET issued_at = now() - interval '8 days', expires_at = now() - interval '1 day'
                             WHERE profile_id = ${expiredPerson.id}::uuid AND organisation_id = ${A.organisationId}::uuid`;
    const removed = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId], categories: ['Electricity'] });
    await access().replaceSubsidiaryAccess(A.users.masterkey, removed.id, []);

    const rows = (await query().memberships(A.users.masterkey, { limit: 100 })).items;
    const of = (id: string) => rows.filter((r) => r.profileId === id);
    expect(of(pendingPerson.id)).toEqual([expect.objectContaining({
      subsidiaryId: A.subsidiaryId, role: 'standard_user', kind: 'assigned', state: 'invitation_pending',
      invitation: expect.objectContaining({ state: 'open', expiryBasis: 'issuance', issuedBy: A.users.masterkey.id }), removal: null,
    })]);
    expect(invited.kind).toBe('invited');
    expect(of(expiredPerson.id)).toEqual([expect.objectContaining({ state: 'invitation_expired', invitation: expect.objectContaining({ state: 'expired' }) })]);
    expect(of(removed.id)).toEqual([
      expect.objectContaining({
        subsidiaryId: A.subsidiaryId, state: 'access_removed', invitation: null,
        removal: expect.objectContaining({ plan: { ready: true, grant: { subsidiaryId: A.subsidiaryId, kind: 'assigned', role: 'standard_user', categories: ['Electricity'] } } }),
      }),
    ]);
    const people = (await query().list(A.users.masterkey, { limit: 100 })).items;
    expect(people.find((person) => person.id === removed.id)).toMatchObject({
      status: 'active', accessState: 'access_removed', access: [],
      withdrawals: [of(removed.id)[0]!.removal],
    });
    expect(of(A.users.masterkey.id)).toEqual([expect.objectContaining({ subsidiaryId: null, role: 'masterkey', state: 'active' })]);

    // The super_admin of A's first company: standard users' rows of that company only.
    const narrowed = (await query().memberships(A.users.superAdmin, { limit: 100 })).items;
    expect(narrowed.length).toBeGreaterThan(0);
    for (const r of narrowed) {
      expect(r.subsidiaryId === A.subsidiaryId || r.subsidiaryId === null, JSON.stringify(r)).toBe(true);
      expect(r.role === 'standard_user', JSON.stringify(r)).toBe(true);
    }
    const ids = new Set(narrowed.map((r) => r.profileId));
    for (const hidden of [A.users.masterkey.id, A.users.auditor.id, A.users.superAdmin.id, expiredPerson.id]) expect(ids.has(hidden)).toBe(false);
    expect(ids.has(pendingPerson.id)).toBe(true);
    expect(ids.has(removed.id)).toBe(true);
  });
});

// ── 3.2 New organisation ─────────────────────────────────────────────────────

describe('independent organisation creation and customer handover', () => {
  it('recovers an existing customer with only an open bootstrap invitation; acceptance remains separate', async () => {
    const person = A.users.standardUser;
    const staff = B.users.masterkey;
    const id = randomUUID();
    await owner.platformStaff.create({ data: { userId: staff.id } });
    const legalName = `${TENANT_ORG_PREFIX}recovery ${id}`;
    const customer = { email: person.email, fullName: 'Returning customer', language: 'tr' };
    ok(await http.call(staff.id, 'POST', '/organisations', { requestId: id, legalName, country: 'TR', geographyCode: 'TR', firstCustomer: customer }), 201);
    opened.push(id);
    // The previous customer's organisation is gone. Their profile and the
    // invitation from the new organisation survive.
    await owner.organisationMembership.deleteMany({ where: { profileId: person.id, organisationId: A.organisationId } });
    await owner.profile.update({ where: { id: person.id }, data: { organisationId: null } });
    const issuance = await owner.invitationIssuance.findFirstOrThrow({ where: { profileId: person.id, organisationId: id, isBootstrap: true } });
    const { secret } = newInvitationSecret();
    await owner.invitationIssuance.update({ where: { id: issuance.id }, data: { verifierDigest: invitationDigest(secret) } });
    const auth = new AuthAdminService();
    const recoveryToken = vi.spyOn(auth, 'recoveryToken');
    authUsers.push(person.id);
    const mail = { config: {}, confirmLink: () => 'https://example.test/recover', send: vi.fn().mockResolvedValue({ ok: true }) };
    const audit = new AuditService(runtime);
    const reset = new PasswordResetService(runtime, auth as never, mail as never, audit, {} as never);
    expect(await reset.run(person.email)).toBe('skipped');
    expect(recoveryToken).not.toHaveBeenCalled();
    // The post-commit invitation delivery provisioned the exact Auth UUID.
    const confirmed = await localAuthAdmin().updateUserById(person.id, { email_confirm: true });
    expect(confirmed.error).toBeNull();
    expect(await reset.run(person.email)).toBe('sent');
    expect(recoveryToken).toHaveBeenCalledWith(person.id, person.email);
    expect(mail.send).toHaveBeenCalledTimes(1);
    const token = await recoveryToken.mock.results[0]!.value;
    const browser = createClient(process.env.SUPABASE_URL!, process.env.E2E_SUPABASE_ANON_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const recovery = await browser.auth.verifyOtp({ type: 'recovery', token_hash: token });
    expect(recovery.error).toBeNull();
    expect(recovery.data.user?.id).toBe(person.id);
    expect((await browser.auth.updateUser({ password: randomUUID() + 'Aa1!' })).error).toBeNull();
    const accept = new InvitationAcceptanceService(runtime, auth as never, audit);
    expect(await accept.open(secret)).toMatchObject({ audience: 'existing_identity', handoff: null });
    expect((await http.call(person.id, 'GET', '/subsidiaries', undefined, undefined, id)).status).toBe(404);
    expect(await accept.accept(person, secret)).toEqual({ organisationId: id });
    expect((await http.call(person.id, 'GET', '/subsidiaries', undefined, undefined, id)).status).toBe(200);
  });

  it('refuses every customer role and personnel recipient, and preserves the original customer on a staff retry', async () => {
    const id = randomUUID();
    const customer = A.users.masterkey;
    const recipient = await owner.profile.findUniqueOrThrow({ where: { id: customer.id } });
    const body = { requestId: id, legalName: `${TENANT_ORG_PREFIX}opened ${id}`, country: 'tr', geographyCode: 'TR',
      firstCustomer: { email: recipient.email, fullName: recipient.fullName, language: 'tr' } };
    for (const who of Object.values(A.users)) {
      expect((await http.call(who.id, 'POST', '/organisations', body)).json?.code).toBe('staff_required');
    }
    const staffId = randomUUID();
    const otherStaffId = randomUUID();
    const personnel = [staffId, otherStaffId];
    const mail = http.app.get(MailService);
    const links = vi.spyOn(mail, 'invitationLink').mockImplementation(secret => 'https://example.test/invitation#' + secret);
    const send = vi.spyOn(mail, 'send').mockResolvedValueOnce({ ok: false, code: 'smtp_failed' }).mockResolvedValue({ ok: true });
    try {
      for (const userId of personnel) {
        await owner.profile.create({ data: { id: userId, email: `int-${userId}@tonyai.test`, fullName: 'Personnel fixture' } });
        await owner.platformStaff.create({ data: { userId } });
      }
      for (const userId of personnel) {
        const response = await http.call(staffId, 'POST', '/organisations', {
          ...body, firstCustomer: { ...body.firstCustomer, email: `INT-${userId}@tonyai.test` },
        });
        expect([response.status, response.json?.code]).toEqual(userId === staffId
          ? [403, 'first_customer_self_invitation_forbidden'] : [409, 'email_unavailable']);
      }
      expect(await owner.organisation.count({ where: { id } })).toBe(0);
      authUsers.push(customer.id);
      const [first, duplicate] = await Promise.all([
        http.call(staffId, 'POST', '/organisations', body),
        http.call(staffId, 'POST', '/organisations', body),
      ]);
      opened.push(id);
      const created = ok(first, 201);
      expect(ok(duplicate, 201)).toEqual(created);
      expect(created).toEqual({ organisationId: id, rootSubsidiaryId: expect.any(String) });
      expect(await owner.organisationMembership.findMany({ where: { organisationId: id } })).toEqual([
        expect.objectContaining({ profileId: customer.id, role: 'masterkey', acceptedAt: null }),
      ]);
      expect((await http.call(customer.id, 'GET', '/subsidiaries', undefined, undefined, id)).status).toBe(404);
      expect(ok(await http.call(staffId, 'POST', '/organisations', {
        ...body, firstCustomer: { ...body.firstCustomer, email: 'changed@example.test' },
      }), 201)).toEqual(created);
      expect(await owner.invitationIssuance.count({ where: { organisationId: id } })).toBe(1);
      expect((await http.call(otherStaffId, 'POST', '/organisations', body)).status).toBe(404);
      const routes: [string, string, unknown?][] = [
        ['GET', '/staff/organisations'], ['POST', '/organisations', body],
        ['GET', `/staff/organisations/${id}/deletion-preview`], ['DELETE', `/staff/organisations/${id}`],
        ['PUT', `/staff/organisations/${id}/archive`, { archived: true }],
        ['PUT', `/staff/organisations/${id}/archive`, { archived: false }],
        ['POST', `/staff/organisations/${id}/first-customer-invitation/resend`],
      ];
      for (const [method, path, payload] of routes) {
        expect((await fetch(http.base + path, { method, headers: { 'content-type': 'application/json' },
          body: payload === undefined ? undefined : JSON.stringify(payload) })).status).toBe(401);
        for (const who of Object.values(A.users)) {
          expect((await http.call(who.id, method, path, payload)).json?.code).toBe('staff_required');
        }
      }
      await owner.profile.update({ where: { id: otherStaffId }, data: { disabledAt: new Date() } });
      for (const [method, path, payload] of routes) {
        expect((await http.call(otherStaffId, method, path, payload)).json?.code).toBe('account_disabled');
      }
      await owner.profile.update({ where: { id: otherStaffId }, data: { disabledAt: null } });
      await owner.platformStaff.delete({ where: { userId: otherStaffId } });
      for (const [method, path, payload] of routes) {
        expect((await http.call(otherStaffId, method, path, payload)).json?.code).toBe('staff_required');
      }
      await owner.platformStaff.create({ data: { userId: otherStaffId } });
      const preview = ok(await http.call(staffId, 'GET', `/staff/organisations/${id}/deletion-preview`));
      expect(preview).toMatchObject({ decision: { allowed: true }, creatorId: staffId,
        counts: { companies: 1, locations: 0, invitations: 1, reductionTargets: 0, intensityDenominators: 0, periodLocks: 0 } });
      const listed = ok(await http.call(staffId, 'GET', '/staff/organisations'));
      // As the web sends it: the company and the organisation the person has selected are not this route's.
      expect(ok(await http.call(staffId, 'GET', '/staff/organisations', undefined, randomUUID(), randomUUID()))).toEqual(listed);
      expect(listed).toContainEqual(expect.objectContaining({ id, firstCustomerInvitation: expect.objectContaining({ attempts: 1, lastErrorCode: 'smtp_failed', lastErrorStep: 'email' }) }));
      const archiveName = 'Persisted archive name';
      await owner.organisation.update({ where: { id }, data: { legalName: archiveName } });
      const archived = ok(await http.call(staffId, 'PUT', `/staff/organisations/${id}/archive`, { archived: true }));
      expect(archived.archivedAt).toEqual(expect.any(String));
      expect(ok(await http.call(staffId, 'PUT', `/staff/organisations/${id}/archive`, { archived: true })).archivedAt).toBe(archived.archivedAt);
      expect((await http.call(staffId, 'POST', `/staff/organisations/${id}/first-customer-invitation/resend`)).json?.code).toBe('organisation_archived');
      expect(ok(await http.call(staffId, 'PUT', `/staff/organisations/${id}/archive`, { archived: false })).archivedAt).toBeNull();
      expect(ok(await http.call(staffId, 'PUT', `/staff/organisations/${id}/archive`, { archived: false })).archivedAt).toBeNull();
      expect(ok(await http.call(staffId, 'POST', `/staff/organisations/${id}/first-customer-invitation/resend`)).firstCustomerInvitation.attempts).toBe(1);
      expect(await owner.invitationIssuance.count({ where: { organisationId: id, openKey: { not: null } } })).toBe(1);
      expect(send).toHaveBeenCalledTimes(2);
      const token = links.mock.calls[1]![0];
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(ok(await http.call(customer.id, 'POST', '/invitations/accept', { token }))).toEqual({ organisationId: id });
      }
      expect(await owner.auditLog.count({ where: { organisationId: id, entity: 'invitation', action: 'accept' } })).toBe(1);
      const closed = await http.call(staffId, 'POST', `/staff/organisations/${id}/first-customer-invitation/resend`);
      expect([closed.status, closed.json?.code]).toEqual([409, 'invitation_closed']);
      expect(await owner.invitationIssuance.count({ where: { organisationId: id } })).toBe(2);
      const renamed = 'Changed legal name';
      await owner.organisation.update({ where: { id }, data: { legalName: renamed } });
      expect(ok(await http.call(staffId, 'DELETE', `/staff/organisations/${id}`))).toEqual({ id, deleted: true });
      expect((await http.call(staffId, 'POST', '/organisations', body)).json?.code).toBe('organisation_id_retired');
      expect((await http.call(otherStaffId, 'POST', '/organisations', body)).status).toBe(404);
      expect(await owner.platformOrganisationEvent.findMany({
        where: { organisationId: id }, select: { action: true, organisationName: true }, orderBy: { action: 'asc' },
      })).toEqual([{ action: 'archive', organisationName: archiveName }, { action: 'create', organisationName: body.legalName },
        { action: 'delete', organisationName: renamed }, { action: 'restore', organisationName: archiveName }]);
    } finally {
      send.mockRestore();
      links.mockRestore();
      await owner.profile.deleteMany({ where: { id: { in: personnel } } });
    }
  });
});

// ── 3.3/3.4 The company tree ─────────────────────────────────────────────────

it('keeps selector preferences personal, revocable and separate from tenant access and audit', async () => {
  const endpoint = '/me/selector-preferences';
  const person = A.users.standardUser.id;
  const other = A.users.masterkey.id;
  const organisationId = A.organisationId;
  const subsidiaryId = A.subsidiaryId;
  const company = { kind: 'company', organisationId, subsidiaryId };
  const set = (target: object, hidden: boolean) => http.call(person, 'PUT', endpoint, { target, hidden }, undefined, organisationId);
  const grant = await owner.userSubsidiaryAccess.findFirstOrThrow({ where: { userId: person, subsidiaryId } });
  const countAudit = () => owner.auditLog.count({ where: { organisationId } });
  const before = await countAudit();
  try {
    expect((await set({ kind: 'organisation', organisationId }, true)).json.code).toBe('current_organisation_hide_forbidden');
    expect((await set({ ...company, subsidiaryId: B.subsidiaryId }, true)).status).toBe(404);
    for (let n = 0; n < 2; n++) expect(ok(await set(company, true)).hidden).toEqual([company]);
    expect(ok(await http.call(other, 'GET', endpoint)).hidden).toEqual([]);
    expect(await owner.userSubsidiaryAccess.findFirst({ where: { userId: person, subsidiaryId } })).toEqual(grant);
    expect(await countAudit()).toBe(before);
    expect(ok(await set(company, false)).hidden).toEqual([]);
    ok(await set(company, true));
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: person, subsidiaryId } });
    expect(ok(await http.call(person, 'GET', endpoint)).hidden).toEqual([]);
    expect((await set(company, true)).status).toBe(404);
  } finally {
    await owner.hiddenCompany.deleteMany({ where: { userId: person, subsidiaryId } });
    await owner.userSubsidiaryAccess.createMany({ data: [grant], skipDuplicates: true });
  }
});

it('requires current scope and unambiguous creator evidence for a super admin deleting a location', async () => {
  const { organisationId, subsidiaryId, users } = A;
  const who = users.superAdmin.id;
  const create = (name: string, creatorId: string | null) => owner.location.create({ data: {
    name, subsidiaryId, creatorId, geographyCode: 'UK',
  } });
  const gone = await create('Proven author', null);
  const other = await create('Different author', users.masterkey.id);
  const unknown = await create('Conflicting legacy author', null);
  const missing = await create('Missing legacy author', null);
  const system = await create('System creation', null);
  const foreign = await create('Foreign tenant creation evidence', null);
  await owner.auditLog.create({ data: { organisationId, userId: null, action: 'create', entity: 'location', entityId: system.id } });
  await owner.auditLog.create({ data: { organisationId: B.organisationId, userId: who, action: 'create', entity: 'location', entityId: foreign.id } });
  for (const [id, actor] of [[gone.id, who], [unknown.id, who], [unknown.id, users.masterkey.id]] as const) {
    await owner.auditLog.create({ data: { organisationId, userId: actor, action: 'create', entity: 'location', entityId: id } });
  }
  const remove = (actor: string, id: string) => http.call(actor, 'DELETE', `/locations/${id}`, undefined, subsidiaryId);
  for (const id of [other.id, unknown.id, missing.id, system.id, foreign.id]) expect((await remove(who, id)).json?.code).toBe('deletion_forbidden');
  expect((await http.call(users.auditor.id, 'DELETE', `/locations/${gone.id}`)).json?.code).toBe('deletion_forbidden');
  expect((await remove(users.standardUser.id, gone.id)).json?.code).toBe('deletion_forbidden');
  expect(ok(await remove(who, gone.id))).toEqual({ id: gone.id, deleted: true });
  expect(ok(await http.call(users.masterkey.id, 'DELETE', `/locations/${unknown.id}`)).deleted).toBe(true);
});

it('uses closed-year participation for both the node preview and the actual deletion', async () => {
  const { organisationId, subsidiaryId } = A;
  const actor = A.users.masterkey.id;
  const year = 2042;
  const site = await owner.location.create({ data: { subsidiaryId, name: 'Declared site', geographyCode: 'UK' } });
  const declaration = await owner.boundaryDeclaration.create({ data: { organisationId, reportingYear: year } });
  await owner.boundaryDeclarationEntity.create({ data: { organisationId, declarationId: declaration.id, subsidiaryId,
    locationId: site.id, locationKey: site.id, firstMonth: 1, lastMonth: 12 } });
  const closure = await owner.reportingYearClosure.create({ data: { organisationId, scope: 'organisation', reportingYear: year,
    closedBy: actor, openKey: `${organisationId}:${year}:organisation` } });
  try {
    const newCompany = await owner.subsidiary.create({ data: { organisationId, parentId: subsidiaryId, legalName: 'Empty company', geographyCode: 'UK' } });
    const newSite = await owner.location.create({ data: { subsidiaryId: newCompany.id, name: 'New site', geographyCode: 'UK' } });
    const blocked = ok(await http.call(actor, 'GET', `/locations/${site.id}/deletion-preview`));
    expect(blocked.decision).toEqual({ allowed: false, reason: 'deletion_has_inventory', protected: ['closedYear'] });
    expect((await http.call(actor, 'DELETE', `/locations/${site.id}`)).json?.code).toBe('deletion_has_inventory');
    expect(ok(await http.call(actor, 'GET', `/subsidiaries/${newCompany.id}/deletion-preview`)).decision.reason).toBe('deletion_has_children');
    for (const path of [`/locations/${newSite.id}`, `/subsidiaries/${newCompany.id}`]) {
      expect(ok(await http.call(actor, 'GET', `${path}/deletion-preview`)).decision).toEqual({ allowed: true });
      expect(ok(await http.call(actor, 'DELETE', path)).deleted).toBe(true);
    }
    expect(await owner.reportingYearClosure.count({ where: { id: closure.id, reopenedAt: null } })).toBe(1);
    expect(await owner.location.count({ where: { id: site.id } })).toBe(1);
  } finally {
    await owner.reportingYearClosure.update({ where: { id: closure.id }, data: { reopenedAt: new Date(), reopenedBy: actor, reopenReason: 'Test cleanup', openKey: null } });
    await owner.boundaryDeclaration.delete({ where: { id: declaration.id } });
  }
});

describe('3.3/3.4 the company tree', () => {
  /** A company node of A, written by the owner (A's first company is the holding). */
  const node = async (nodeType: 'company' | 'sub_holding' | 'child_company', parentId: string, name: string) =>
    (await owner.subsidiary.create({ data: { organisationId: A.organisationId, legalName: `Int-test ${name}`, geographyCode: 'UK', nodeType, parentId }, select: { id: true } })).id;
  const H = () => A.subsidiaryId;
  const O = () => A.otherSubsidiaryId;
  const tree = async (user: RequestUser, membership?: string) => http.call(user.id, 'GET', '/company-tree', undefined, membership);
  const move = (user: RequestUser, target: { kind: 'company' | 'location'; id: string }, newParentId: string) =>
    http.call(user.id, 'POST', '/company-tree/move', { target, newParentId });

  it('only a masterkey, an auditor or a super_admin reads the tree; a standard user and a central reporter are refused', async () => {
    expect((await tree(A.users.standardUser)).status).toBe(403);
    const reporter = await addMember(owner, A, UserRole.standard_user);
    await owner.userSubsidiaryAccess.create({ data: { userId: reporter.id, subsidiaryId: A.otherSubsidiaryId, organisationId: A.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: ['Electricity'] } });
    expect((await tree(reporter, 'central_reporter')).status).toBe(403);
  });

  it('a super_admin reads its companies with the chain above them; an auditor reads with no actions or people; a retired company shows inactive', async () => {
    const X = await node('company', H(), 'X');
    const Y = await node('child_company', O(), 'Y');
    await owner.userSubsidiaryAccess.create({ data: { userId: A.users.superAdmin.id, subsidiaryId: Y, organisationId: A.organisationId, role: UserRole.super_admin } });
    const full = ok(await tree(A.users.masterkey));
    expect(full.nodes.map((n: { id: string }) => n.id)).toEqual(expect.arrayContaining([A.organisationId, H(), O(), X, Y]));
    expect(full.people.length).toBeGreaterThan(0);

    const scoped = ok(await tree(A.users.superAdmin, Y));
    const byId = new Map<string, any>(scoped.nodes.map((n: any) => [n.id, n]));
    expect([...byId.keys()].sort()).toEqual([A.organisationId, H(), O(), Y].sort());
    expect(byId.get(O()).actions).toEqual([]);
    expect(byId.get(H()).actions).toEqual([]);
    expect(byId.has(X)).toBe(false);

    const read = ok(await tree(A.users.auditor));
    expect(read.nodes.map((n: { id: string }) => n.id)).toEqual(expect.arrayContaining([H(), O(), X, Y]));
    expect(read.nodes.every((n: { actions: unknown[] }) => n.actions.length === 0)).toBe(true);
    expect(read.people).toEqual([]);
    await createRecord(runtime, A, { subsidiaryId: Y, createdBy: A.users.masterkey.id });
    ok(await http.call(A.users.masterkey.id, 'POST', '/company-tree/retire', { target: { kind: 'company', id: Y } }));
    expect(ok(await tree(A.users.masterkey)).nodes.find((n: { id: string }) => n.id === Y)).toMatchObject({ active: false, holdsRecords: true, actions: [] });
  });

  it('keeps chart sectors stable across scoped reads, concurrent introductions, edits and palette wrap', async () => {
    const group = await owner.subsidiary.create({ data: {
      organisationId: A.organisationId, legalName: 'Energy', geographyCode: 'UK', nodeType: 'sector_group', parentId: H(),
    } });
    const parent = await node('company', group.id, 'Parent');
    const child = await node('child_company', parent, 'Child');
    await owner.subsidiary.update({ where: { id: child }, data: { sector: 'Unused fallback' } });
    await owner.userSubsidiaryAccess.create({ data: {
      userId: A.users.superAdmin.id, subsidiaryId: child, organisationId: A.organisationId, role: UserRole.super_admin,
    } });
    const create = (name: string, sector: string) => runtime.subsidiary.create({ data: {
      organisationId: A.organisationId, parentId: H(), legalName: name, geographyCode: 'UK', sector,
    } });
    await Promise.all([create('One', 'Private A'), create('Two', 'Private B'), create('Three', 'PRIVATE A')]);
    const edit = (sector: string) => runtime.subsidiary.update({ where: { id: O() }, data: { sector } });
    for (let i = 3; i <= 12; i++) await edit('Sector ' + i);

    const full = ok(await tree(A.users.auditor));
    const scoped = ok(await tree(A.users.superAdmin, child));
    expect(full.chartRootIds).toEqual([H()]);
    expect(scoped.chartRootIds).toEqual([child]);
    const inherited = { label: 'Energy', paletteSlot: 0 };
    for (const result of [full, scoped]) {
      expect(result.nodes.find((n: { id: string }) => n.id === child).chartSector).toEqual(inherited);
    }
    expect(full.nodes.find((n: { id: string }) => n.id === H()).chartSector).toBeNull();
    expect(full.nodes.find((n: { id: string }) => n.id === O()).chartSector).toEqual({ label: 'Sector 12', paletteSlot: 3 });
    expect(scoped.nodes.find((n: { id: string }) => n.id === parent)).not.toHaveProperty('chartSector');
    expect(JSON.stringify(scoped)).not.toMatch(/Private [AB]|Sector 12|Unused fallback/);
    const slots = await runtime.chartSectorColour.findMany({ where: { organisationId: A.organisationId } });
    expect(slots.map(s => s.label).sort()).toEqual(['energy', 'private a', 'private b', 'sector 12']);
    const audit = await owner.auditLog.findMany({ where: { organisationId: A.organisationId, entity: 'organisation' } });
    expect(audit.map(row => row.diff)).toContainEqual({ chartSectorColour: 'released', label: 'sector 11', paletteSlot: 3, active: true });
    const alias = await create('Case variant', 'energy');
    await runtime.subsidiary.update({ where: { id: group.id }, data: { tradingName: 'ENERGY' } });
    const upper = ok(await tree(A.users.auditor));
    expect(upper.nodes.find((n: { id: string }) => n.id === child).chartSector).toEqual({ label: 'ENERGY', paletteSlot: 0 });
    expect(upper.nodes.find((n: { id: string }) => n.id === alias.id).chartSector).toEqual({ label: 'energy', paletteSlot: 0 });
    await runtime.subsidiary.update({ where: { id: alias.id }, data: { sector: 'Private A' } });
    await runtime.subsidiary.update({ where: { id: group.id }, data: { tradingName: 'Renamed group' } });
    const renamed = ok(await tree(A.users.superAdmin, child));
    expect(renamed.nodes.find((n: { id: string }) => n.id === child).chartSector)
      .toEqual({ label: 'Renamed group', paletteSlot: 0 });
    ok(await move(A.users.masterkey, { kind: 'company', id: parent }, H()));
    const moved = ok(await tree(A.users.superAdmin, child));
    expect(moved.nodes.find((n: { id: string }) => n.id === child).chartSector)
      .toEqual({ label: 'Unused fallback', paletteSlot: 0 });
    const member = await node('company', group.id, 'Merge and split');
    const sectorOf = async (id: string) => ok(await tree(A.users.auditor)).nodes.find((n: { id: string }) => n.id === id).chartSector;
    const privateSlot = (await sectorOf(alias.id)).paletteSlot;
    await runtime.subsidiary.update({ where: { id: group.id }, data: { tradingName: 'PRIVATE A' } });
    expect(await sectorOf(member)).toEqual({ label: 'PRIVATE A', paletteSlot: privateSlot });
    await runtime.subsidiary.update({ where: { id: group.id }, data: { tradingName: 'A separate sector' } });
    expect((await sectorOf(member)).paletteSlot).not.toBe(privateSlot);
    expect((await sectorOf(alias.id)).paletteSlot).toBe(privateSlot);
    const title = await create('Case in Turkish', 'Işık');
    const caps = await create('Uppercase in Turkish', 'IŞIK');
    expect(await sectorOf(caps.id)).toEqual({ label: 'IŞIK', paletteSlot: (await sectorOf(title.id)).paletteSlot });
    const dotted = await create('Dotted capital', 'İNŞAAT');
    const lower = await create('Lowercase spelling', 'inşaat');
    expect((await sectorOf(dotted.id)).paletteSlot).toBe((await sectorOf(lower.id)).paletteSlot);
  });

  it('uses every colour before repeating, and removes active collisions when sectors retire or disappear', async () => {
    await owner.subsidiary.create({ data: {
      organisationId: A.organisationId, legalName: 'Empty group', geographyCode: 'UK', nodeType: 'sector_group', parentId: H(),
    } });
    const companies: { id: string }[] = [];
    for (let i = 0; i < 13; i++) {
      companies.push(await runtime.subsidiary.create({ data: {
        organisationId: A.organisationId, parentId: H(), legalName: 'Business ' + i,
        sector: 'Sector ' + i, geographyCode: 'UK',
      } }));
    }
    const colours = async () => {
      const response = ok(await tree(A.users.auditor));
      return new Map<string, number>(response.nodes.filter((n: { active: boolean; chartSector?: unknown }) => n.active && n.chartSector)
        .map((n: { id: string; chartSector: { paletteSlot: number } }) => [n.id, n.chartSector.paletteSlot]));
    };
    // The over-capacity tree has two companies on slot 0. Reactivating
    // the earlier one must not recolour its surviving peer when slot 5 is free.
    const setActive = (index: number, active: boolean) => runtime.subsidiary.update({
      where: { id: companies[index].id }, data: { reportingStatus: active ? 'active' : 'inactive' },
    });
    const original = await colours();
    expect(companies.map(c => original.get(c.id))).toEqual([...Array.from({ length: 12 }, (_, i) => i), 0]);
    await setActive(0, false);
    await setActive(5, false);
    const incumbents = await colours();
    await setActive(0, true);
    const reactivated = await colours();
    for (const [id, slot] of incumbents) expect(reactivated.get(id)).toBe(slot);
    expect(reactivated.get(companies[0].id)).toBe(5);
    await setActive(5, true);
    const before = await colours();
    expect(before.size).toBe(13);
    expect(new Set(before.values()).size).toBe(12);
    await runtime.subsidiary.update({ where: { id: companies[6].id }, data: { retiredAt: new Date() } });
    const after = await colours();
    expect(after.size).toBe(12);
    expect(new Set(after.values()).size).toBe(12);
    expect([...after].filter(([id, slot]) => before.get(id) !== slot)).toHaveLength(1);
    await owner.subsidiary.delete({ where: { id: companies[7].id } });
    const next = await runtime.subsidiary.create({ data: {
      organisationId: A.organisationId, parentId: H(), legalName: 'New business', sector: 'New sector', geographyCode: 'UK',
    } });
    expect((await colours()).get(next.id)).toBe(7);
  });

  it('serialises two sector edits before assigning the next colour', async () => {
    const sibling = await node('company', H(), 'Concurrent edit');
    const held = deferred();
    const release = deferred();
    const first = runtime.$transaction(async tx => {
      await tx.subsidiary.update({ where: { id: sibling }, data: { sector: 'First' } });
      held.resolve();
      await release.promise;
    }, { timeout: 20_000 });
    await held.promise;
    const second = runtime.subsidiary.update({ where: { id: O() }, data: { sector: 'Second' } }).then(row => row.id);
    try {
      await vi.waitFor(async () => {
        const [wait] = await owner.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND classid = hashtext('tonyai.chart_sector_colours')::oid
            AND objid = hashtext(${A.organisationId})::oid) AS waiting`;
        expect(wait.waiting).toBe(true);
      }, { timeout: 5000 });
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    const rows = await runtime.chartSectorColour.findMany({ where: { organisationId: A.organisationId },
      select: { label: true, paletteSlot: true }, orderBy: { paletteSlot: 'asc' } });
    expect(rows).toEqual([{ label: 'first', paletteSlot: 0 }, { label: 'second', paletteSlot: 1 }]);
  });

  const waitQueued = async () => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [{ n }] = await owner.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`;
      if (n > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('nothing queued on a row lock');
  };


  it('moves a record-free company and a reference-free location keeping their ids, audited before and after; refuses records below, a cycle and a foreign parent', async () => {
    const X = await node('company', H(), 'X');
    const Z = await node('sub_holding', H(), 'Z');
    const Z2 = await node('sub_holding', Z, 'Z2');
    const Y = await node('child_company', O(), 'Y');
    const site = (await owner.location.create({ data: { subsidiaryId: O(), name: 'Int-test site', geographyCode: 'UK' }, select: { id: true } })).id;

    ok(await move(A.users.masterkey, { kind: 'company', id: X }, Z));
    expect(await owner.subsidiary.findUniqueOrThrow({ where: { id: X }, select: { id: true, parentId: true } })).toEqual({ id: X, parentId: Z });
    const moved = await owner.auditLog.findMany({ where: { entityId: X, entity: 'subsidiary', action: 'update' } });
    expect(JSON.stringify(moved.map((r) => r.diff))).toContain(H());
    expect(JSON.stringify(moved.map((r) => r.diff))).toContain(Z);

    // (A location's move: the test below.)

    // Records anywhere below: refused; a cycle, a foreign parent and a type the parent does not admit: refused —
    // each with its own code, and none writes an audit row.
    await createRecord(runtime, A, { subsidiaryId: Y, createdBy: A.users.masterkey.id });
    const trail = () => owner.auditLog.count({ where: { organisationId: A.organisationId, entity: { in: ['subsidiary', 'location'] } } });
    const auditsBefore = await trail();
    const refusedWith = async (target: { kind: 'company' | 'location'; id: string }, parent: string, status: number, code: string) => {
      const answer = await move(A.users.masterkey, target, parent);
      expect([answer.status, answer.json?.code], `${target.id} → ${parent}: ${answer.text}`).toEqual([status, code]);
    };
    await refusedWith({ kind: 'company', id: O() }, Z, 409, 'node_move_blocked');
    await refusedWith({ kind: 'company', id: Z }, Z2, 409, 'tree_cycle');
    await refusedWith({ kind: 'company', id: Z }, Z, 409, 'tree_cycle');
    await refusedWith({ kind: 'company', id: X }, B.subsidiaryId, 404, 'subsidiary_not_found');
    await refusedWith({ kind: 'company', id: X }, Y, 400, 'node_placement_invalid');
    await refusedWith({ kind: 'company', id: H() }, Z, 400, 'node_placement_invalid');
    await refusedWith({ kind: 'location', id: site }, B.subsidiaryId, 404, 'subsidiary_not_found');
    // A location under records is refused before any write.
    await createRecord(runtime, A, { subsidiaryId: O(), locationId: site, createdBy: A.users.masterkey.id, periodValue: 'May' });
    await refusedWith({ kind: 'location', id: site }, X, 409, 'node_move_blocked');
    expect(await trail()).toBe(auditsBefore);
    expect(await owner.subsidiary.findMany({ where: { id: { in: [O(), Z, X] } }, select: { id: true, parentId: true }, orderBy: { id: 'asc' } }))
      .toEqual([{ id: O(), parentId: H() }, { id: Z, parentId: H() }, { id: X, parentId: Z }].sort((a, b) => a.id.localeCompare(b.id)));
    // Only a masterkey moves: an auditor and a super_admin are refused, nothing written.
    expect((await move(A.users.auditor, { kind: 'location', id: site }, O())).status).toBe(403);
    expect((await move(A.users.superAdmin, { kind: 'company', id: X }, H())).status).toBe(403);
    expect((await http.call(A.users.superAdmin.id, 'POST', '/company-tree/retire', { target: { kind: 'company', id: X } })).status).toBe(403);
    expect(await owner.subsidiary.findUniqueOrThrow({ where: { id: X }, select: { parentId: true, retiredAt: true } })).toEqual({ parentId: Z, retiredAt: null });
    expect(await trail()).toBe(auditsBefore);
  });

  it('two moves at once: of two nodes under each other one wins and the other is a cycle; the same move twice writes one audit row', async () => {
    // Two masterkeys: one person holds one mutation permit at a time (a second request of theirs is 429).
    const second = await addMember(owner, A, UserRole.masterkey);
    const P = await node('sub_holding', H(), 'P');
    const Q = await node('sub_holding', H(), 'Q');
    const [one, two] = await Promise.all([
      move(A.users.masterkey, { kind: 'company', id: P }, Q),
      move(second, { kind: 'company', id: Q }, P),
    ]);
    const answers = [one, two].map((a) => [a.status, a.json?.code ?? null]).sort((x, y) => Number(x[0]) - Number(y[0]));
    expect(answers).toEqual([[200, null], [409, 'tree_cycle']]);
    const parents = await owner.subsidiary.findMany({ where: { id: { in: [P, Q] } }, select: { id: true, parentId: true } });
    expect(parents.filter((p) => p.parentId === H())).toHaveLength(1);
    expect(await owner.auditLog.count({ where: { entityId: { in: [P, Q] }, entity: 'subsidiary', action: 'update' } })).toBe(1);

    const R = await node('company', H(), 'R');
    const S2 = await node('sub_holding', H(), 'S2');
    const both = await Promise.all([move(A.users.masterkey, { kind: 'company', id: R }, S2), move(second, { kind: 'company', id: R }, S2)]);
    expect(both.map((a) => a.status)).toEqual([200, 200]);
    expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: R } })).parentId).toBe(S2);
    // Exactly one row records the parent change (the other request found R already there: see the skipped test below).
    const rows = await owner.auditLog.findMany({ where: { entityId: R, entity: 'subsidiary', action: 'update' }, select: { diff: true } });
    const parentOf = (side: unknown) => (side as { parentId?: string | null } | undefined)?.parentId ?? null;
    expect(rows.filter((r) => parentOf((r.diff as { before?: unknown }).before) !== parentOf((r.diff as { after?: unknown }).after))).toHaveLength(1);
  });

  it('a move to the current parent writes no audit row', async () => {
    const R = await node('company', H(), 'R');
    ok(await move(A.users.masterkey, { kind: 'company', id: R }, H()));
    expect(await owner.auditLog.count({ where: { entityId: R, entity: 'subsidiary', action: 'update' } })).toBe(0);
  });

  it('moves a reference-free location keeping its id, audited before and after', async () => {
    const X = await node('company', H(), 'X');
    const site = (await owner.location.create({ data: { subsidiaryId: O(), name: 'Int-test site', geographyCode: 'UK' }, select: { id: true } })).id;
    ok(await move(A.users.masterkey, { kind: 'location', id: site }, X));
    expect(await owner.location.findUniqueOrThrow({ where: { id: site }, select: { id: true, subsidiaryId: true } })).toEqual({ id: site, subsidiaryId: X });
    expect((await owner.auditLog.findMany({ where: { entityId: site, entity: 'location', action: 'update' } })).map((r) => r.diff))
      .toEqual([{ before: { subsidiaryId: O() }, after: { subsidiaryId: X } }]);
  });

  it('the move first: it holds the location; a record on it waits and meets the moved location', async () => {
    const X = await node('company', H(), 'X');
    const second = (await owner.location.create({ data: { subsidiaryId: H(), name: 'Int-test site 2', geographyCode: 'UK' }, select: { id: true } })).id;
    const hold = holdBefore(runtime, 'Location', 'update');
    const service = new CompanyTreeService(hold.client, {} as never, new UsersQueryService(runtime), new AuditService(hold.client));
    vi.spyOn(service, 'read').mockResolvedValue({ organisationId: A.organisationId, nodes: [], people: [] }); // the read defect above
    const movingFirst = service.move(A.users.masterkey, { target: { kind: 'location', id: second }, newParentId: X });
    await hold.reached();
    const inserting = runtime.activityRecord.create({ data: recordInput(A, { locationId: second, createdBy: A.users.masterkey.id, periodValue: 'April' }) })
      .then(() => 'stored' as const, (e: unknown) => e);
    await waitQueued();
    hold.release();
    await movingFirst;
    expect(await inserting).not.toBe('stored');
    expect((await owner.location.findUniqueOrThrow({ where: { id: second } })).subsidiaryId).toBe(X);
    expect(await owner.activityRecord.count({ where: { locationId: second } })).toBe(0);
  });

  it('a record first: its transaction holds the location; the move waits, then finds the record and is refused', async () => {
    const X = await node('company', H(), 'X');
    const site = async () => (await owner.location.create({ data: { subsidiaryId: H(), name: `Int-test site ${randomUUID().slice(0, 6)}`, geographyCode: 'UK' }, select: { id: true } })).id;

    // The record first: its transaction holds the site's key; the move waits, then finds it.
    const first = await site();
    const held = deferred();
    const release = deferred();
    const writing = runtime.$transaction(async (tx) => {
      await tx.activityRecord.create({ data: recordInput(A, { locationId: first, createdBy: A.users.masterkey.id, periodValue: 'March' }) });
      held.resolve();
      await release.promise;
    }, { timeout: 20_000 });
    await held.promise;
    const moving = move(A.users.masterkey, { kind: 'location', id: first }, X);
    await waitQueued();
    release.resolve();
    await writing;
    const refused = await moving;
    expect([refused.status, refused.json?.code]).toEqual([409, 'node_move_blocked']);
    expect((await owner.location.findUniqueOrThrow({ where: { id: first } })).subsidiaryId).toBe(H());
    expect(await owner.activityRecord.count({ where: { locationId: first } })).toBe(1);

  });

  it('retiring a company with records keeps its history and refuses its next record (TA019, runtime role); the holding is not retired', async () => {
    const Y = await node('child_company', O(), 'Y');
    const organisationId = A.organisationId;
    const { id: declarationId } = await owner.boundaryDeclaration.findFirstOrThrow({ where: { organisationId, reportingYear: 2026 } });
    const entity = { organisationId, declarationId, subsidiaryId: Y, locationKey: '00000000-0000-0000-0000-000000000000' };
    await owner.boundaryDeclarationEntity.create({ data: { ...entity, firstMonth: 1, lastMonth: 12, waterSelected: true } });
    const lastOperatingMonth = new Date('2026-03-01');
    const site = await owner.location.create({ data: { subsidiaryId: Y, name: 'Closed site', geographyCode: 'UK',
      retiredAt: new Date(), retiredBy: A.users.masterkey.id, lastOperatingMonth } });
    const kept = await createRecord(runtime, A, { subsidiaryId: Y, createdBy: A.users.masterkey.id });
    const retire = (id: string) => http.call(A.users.masterkey.id, 'POST', '/company-tree/retire', { target: { kind: 'company', id } });
    expect((await http.call(A.users.superAdmin.id, 'POST', '/company-tree/retire', { target: { kind: 'company', id: Y } })).status).toBe(403);
    ok(await retire(Y));
    expect(await owner.boundaryDeclarationEntity.findFirstOrThrow({ where: entity })).toMatchObject({ waterSelected: true });
    expect(await owner.location.findUniqueOrThrow({ where: { id: site.id } })).toMatchObject({ lastOperatingMonth });
    expect(await owner.subsidiary.findUniqueOrThrow({ where: { id: Y } })).toMatchObject({ retiredAt: expect.any(Date), retiredBy: A.users.masterkey.id });
    expect(await owner.activityRecord.findUniqueOrThrow({ where: { id: kept.id } })).toMatchObject({ subsidiaryId: Y });
    expect(await owner.auditLog.count({ where: { entityId: Y, action: 'retire' } })).toBe(1);
    const next = await createRecord(runtime, A, { subsidiaryId: Y, createdBy: A.users.masterkey.id, periodValue: 'February' }).then(() => null, (e: unknown) => String(e));
    expect(next).toMatch(/TA019|entity_closed_to_data_entry/);
    // Retired again: nothing more written. The holding: refused.
    ok(await retire(Y));
    expect(await owner.auditLog.count({ where: { entityId: Y, action: 'retire' } })).toBe(1);
    const holding = await retire(H());
    expect([holding.status, holding.json?.code]).toEqual([400, 'node_placement_invalid']);
    expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: H() } })).retiredAt).toBeNull();
  });
});

// ── 4.2 Stored routes ────────────────────────────────────────────────────────

describe('4.2 stored review routes drive the queues', () => {
  const s = () => lifecycleServices(runtime);
  let month = 0;
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  async function submitted(author: RequestUser) {
    const record = await createRecord(runtime, A, { createdBy: author.id, periodValue: MONTHS[month++ % 12] }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    const dto = await s().records.submit(author, record.id);
    return { id: record.id, submittedAt: dto.submittedAt ?? null };
  }
  const queueOf = async (id: string) => (await owner.reviewAssignment.findMany({ where: { activityRecordId: id }, orderBy: { submissionCount: 'asc' }, select: { queue: true, submissionCount: true } }));
  const awaiting = async (user: RequestUser) => {
    const page = await s().records.listPage(user, { awaitingMyDecision: true, limit: 100 } as never);
    const meta = await s().records.metadata(user, { awaitingMyDecision: true } as never);
    expect(meta.total).toBe(page.items.length);
    return page.items.map((r) => r.id).sort();
  };

  it("routes by the author at submission; a staffing change later keeps the route, the masterkey falls back; the lists agree with the decision check; a resubmission routes anew", async () => {
    month = 0;
    const byReporter = await submitted(A.users.standardUser);
    const bySuperAdmin = await submitted(A.users.superAdmin);
    expect(await queueOf(byReporter.id)).toEqual([{ queue: 'company_super_admins', submissionCount: 1 }]);
    expect(await queueOf(bySuperAdmin.id)).toEqual([{ queue: 'organisation_masterkeys', submissionCount: 1 }]);
    expect(await awaiting(A.users.superAdmin)).toEqual([byReporter.id]);
    expect(await awaiting(A.users.masterkey)).toEqual([bySuperAdmin.id]);
    // The decision check agrees with the lists.
    expect(await codeOf(s().records.approve(A.users.masterkey, byReporter.id, byReporter.submittedAt))).toBe('not_record_approver');
    expect(await codeOf(s().records.approve(A.users.superAdmin, bySuperAdmin.id, bySuperAdmin.submittedAt))).toBe('self_approval_forbidden');
    const colleague = await addMember(owner, A, UserRole.super_admin, { grants: [A.subsidiaryId] });
    expect(await codeOf(s().records.approve(colleague, bySuperAdmin.id, bySuperAdmin.submittedAt))).toBe('not_record_approver');
    expect(await awaiting(colleague)).toEqual([byReporter.id]);
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: colleague.id } });

    // The company's super_admin is withdrawn: the route stays; the masterkey decides as the fallback.
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: A.users.superAdmin.id } });
    expect(await queueOf(byReporter.id)).toEqual([{ queue: 'company_super_admins', submissionCount: 1 }]);
    expect(await awaiting(A.users.superAdmin)).toEqual([]);
    expect(await awaiting(A.users.masterkey)).toEqual([byReporter.id, bySuperAdmin.id].sort());
    await expect(s().records.approve(A.users.superAdmin, byReporter.id, byReporter.submittedAt)).rejects.toThrow();
    expect((await s().records.approve(A.users.masterkey, byReporter.id, byReporter.submittedAt)).status).toBe(ActivityRecordStatus.approved);

    // Returned and resubmitted: the new attempt has its own route; the first stays.
    await s().records.reject(A.users.masterkey, bySuperAdmin.id, 'Please recheck', bySuperAdmin.submittedAt);
    await s().records.submit(A.users.superAdmin, bySuperAdmin.id);
    expect((await queueOf(bySuperAdmin.id)).map((a) => a.submissionCount)).toEqual([1, 2]);
    expect(await awaiting(A.users.masterkey)).toEqual([bySuperAdmin.id]);
  });

  it("a package and its records share its route: each record's routing names the package's assignment", async () => {
    await owner.subsidiary.update({ where: { id: A.subsidiaryId }, data: { geographyCode: 'TR' } });
    const { batchId, recordId } = await formedBatchRecord(owner, A);
    await attachEvidence(runtime, A, [recordId]);
    const { FuelBatchesService } = await import('../../src/fuel-batches/fuel-batches.service');
    const services = lifecycleServices(runtime);
    const batches = new FuelBatchesService(runtime, new AuditService(runtime), services.records, services.evidence);
    const author = { ...A.users.masterkey, accessibleSubsidiaryIds: [A.subsidiaryId, A.otherSubsidiaryId] };
    await batches.submit(author, batchId, undefined);
    const pkg = await owner.reviewAssignment.findFirstOrThrow({ where: { fuelBatchId: batchId, subject: 'package' } });
    const [record] = (await services.records.listPage(A.users.masterkey, { limit: 100 } as never)).items.filter((r) => r.id === recordId);
    expect((record as { routing?: unknown }).routing).toMatchObject({ kind: 'assigned', assignment: { queue: pkg.queue, packageAssignmentId: pkg.id, subject: 'record' } });
  });
});

// ── 4.3 Operator routing ─────────────────────────────────────────────────────

describe('4.3 the operator routes legacy pending items', () => {
  const operator = () => new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply: async () => false } as never);
  /** A pending record with no stored route, as the previous revision left it, and its submission's audit row. */
  async function legacy(periodValue: string, submittedAt: Date, status: ActivityRecordStatus = ActivityRecordStatus.submitted) {
    const record = await createRecord(owner, A, { createdBy: A.users.standardUser.id, status, submittedAt, submissionCount: 1, periodValue }, { priced: true });
    await owner.auditLog.create({ data: {
      userId: A.users.standardUser.id, role: 'standard_user', organisationId: A.organisationId,
      action: 'submit', entity: 'activity_record', entityId: record.id, createdAt: submittedAt,
    } });
    return record;
  }

  it('writes a proven route once, audited; a second run writes nothing; a decided item is never touched', async () => {
    const submittedAt = new Date(Date.now() - 3_600_000);
    const pending = await legacy('May', submittedAt);
    const decided = await legacy('June', submittedAt, ActivityRecordStatus.approved);
    const dry = await operator().routing(A.organisationId, false);
    expect(dry).toMatchObject({ applied: false, legacy: 1, resolved: 1, unresolved: 0, written: 0 });
    expect(dry.items).toEqual([expect.objectContaining({ subject: 'record', id: pending.id, queue: 'company_super_admins', unresolved: null })]);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: pending.id } })).toBe(0);

    expect(await operator().routing(A.organisationId, true)).toMatchObject({ applied: true, written: 1 });
    expect(await owner.reviewAssignment.findMany({ where: { activityRecordId: pending.id }, select: { queue: true, submissionCount: true, submittedBy: true } }))
      .toEqual([{ queue: 'company_super_admins', submissionCount: 1, submittedBy: A.users.standardUser.id }]);
    expect(await owner.auditLog.findMany({ where: { entityId: pending.id, action: 'reconcile' }, select: { userId: true, organisationId: true, entity: true } }))
      .toEqual([{ userId: null, organisationId: A.organisationId, entity: 'review_assignment' }]);
    expect(await operator().routing(A.organisationId, true)).toMatchObject({ legacy: 0, written: 0 });
    expect(await owner.auditLog.count({ where: { entityId: pending.id, action: 'reconcile' } })).toBe(1);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: decided.id } })).toBe(0);
    // Another organisation's run sees none of A's.
    expect(await operator().routing(B.organisationId, true)).toMatchObject({ legacy: 0, written: 0 });
  });

  it('a staffing change after the submission leaves the item unresolved on its existing path', async () => {
    const pending = await legacy('July', new Date(Date.now() - 3_600_000));
    await access().replaceSubsidiaryAccess(A.users.masterkey, A.users.superAdmin.id, [{ subsidiaryId: A.otherSubsidiaryId, categories: [] }]);
    const report = await operator().routing(A.organisationId, true);
    expect(report).toMatchObject({ legacy: 1, resolved: 0, unresolved: 1, written: 0 });
    expect(report.items).toEqual([expect.objectContaining({ id: pending.id, queue: null, unresolved: 'staffing_changed' })]);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: pending.id } })).toBe(0);
  });
});

// ── 5.1/5.2 The upload intake ────────────────────────────────────────────────

describe('5.1/5.2 the bulk upload intake', () => {
  const MC = 'Mobile Combustion';
  const LOJISTIK = 'Örnek Lojistik';
  const ENERJI = 'Örnek Enerji';
  const COLUMNS = {
    entity: CARD_COLUMN['Şirket'], plate: CARD_COLUMN['Plaka'], fuel: CARD_COLUMN['Ürün'],
    quantity: CARD_COLUMN['Miktar (LT)'], period: CARD_COLUMN['Tarih'], recordNo: CARD_COLUMN['Satış ID'],
  };
  const row = (company: string, plate: string, when: Date, quantity: string, saleId?: string): CardRow => ({ company, plate, product: 'MOTORİN', at: when, quantity, ...(saleId ? { saleId } : {}) });
  const upload = async (user: RequestUser, bytes: Buffer, membership?: string) =>
    ok(await http.upload(user.id, '/bulk-uploads', { bytes, name: 'kart.xlsx', type: XLSX }, { category: MC }, membership), 201);
  const values = async (user: RequestUser, id: string, answers?: unknown) =>
    ok(await http.call(user.id, 'POST', `/bulk-uploads/${id}/values`, { columns: COLUMNS, ...(answers ? { answers } : {}) }));
  const recent = async (user: RequestUser) =>
    (ok(await http.call(user.id, 'GET', `/bulk-uploads?category=${encodeURIComponent(MC)}`)).items as { id: string }[]).map((u) => u.id);
  const promotions = (id: string) => owner.auditLog.count({ where: { entityId: id, entity: 'import_batch', action: 'update' } });

  beforeEach(async () => {
    await owner.subsidiary.update({ where: { id: A.subsidiaryId }, data: { geographyCode: 'TR', tradingName: LOJISTIK } });
    await owner.subsidiary.update({ where: { id: A.otherSubsidiaryId }, data: { geographyCode: 'TR', tradingName: ENERJI } });
  });

  it('an intake is not listed; a final zero (1,871 rows, none enterable) opens no preview and makes no draft or package', async () => {
    const rows = Array.from({ length: 1871 }, (_, i) => row(ENERJI, `34 ZZ ${1000 + i}`, at(2025, 1 + (i % 12), 1 + (i % 28), 8, 0), '10,00'));
    const bytes = await cardWorkbook(rows);
    const user = A.users.standardUser; // granted the first company only
    const created = await upload(user, bytes);
    expect(created.state).toBe('intake');
    expect(await recent(user)).toEqual([]);
    const answer = await values(user, created.id);
    expect(answer.eligibility).toMatchObject({ state: 'eligible', sourceRows: 1871, rows: 0, notTaken: [{ reason: 'outside_access', rows: 1871 }] });
    expect(answer.eligibility.values).toEqual([expect.objectContaining({ name: ENERJI, mark: 'outside_access', target: null, label: null })]);
    const preview = await http.call(user.id, 'POST', `/bulk-uploads/${created.id}/preview`, { columns: COLUMNS });
    expect([preview.status, preview.json?.code]).toEqual([409, 'bulk_upload_not_eligible']);
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: created.id }, select: { state: true } })).toEqual({ state: 'intake' });
    expect(await owner.bulkRow.count({ where: { importBatchId: created.id } })).toBe(0);
    expect(await owner.fuelBatch.count({ where: { importBatchId: created.id } })).toBe(0);
    expect(await promotions(created.id)).toBe(0);
    expect(await recent(user)).toEqual([]);
  }, 120_000);

  it('unresolved, then answered positive: one draft, one promotion; a retry of the same file resumes it', async () => {
    const bytes = await cardWorkbook([row(LOJISTIK, '34 ABC 101', at(2025, 4, 2, 8, 0), '10,00'), row('Bilinmeyen Ltd', '34 ABC 102', at(2025, 4, 3, 8, 0), '11,00')]);
    const user = A.users.standardUser;
    const created = await upload(user, bytes);
    const first = await values(user, created.id);
    expect(first.eligibility).toMatchObject({ state: 'unresolved', sourceRows: 2, pendingValues: 1 });
    expect((await owner.importBatch.findUniqueOrThrow({ where: { id: created.id } })).state).toBe('intake');
    // The same file again resumes the intake: no second copy.
    expect(await upload(user, bytes)).toMatchObject({ id: created.id, existingDraft: true, state: 'intake' });
    expect(await owner.importBatch.count({ where: { organisationId: A.organisationId, source: 'bulk', state: { not: 'discarded' } } })).toBe(1);
    const unknown = (first.entityValues as { name: string; key: string }[]).find((v) => v.name === 'Bilinmeyen Ltd')!;
    const answers = { entities: [{ key: unknown.key, answer: 'entity', entityKey: A.subsidiaryId }], fuels: [], usages: [] };
    const answered = await values(user, created.id, answers);
    expect(answered.eligibility).toMatchObject({ state: 'eligible', rows: 2 });
    expect((await owner.importBatch.findUniqueOrThrow({ where: { id: created.id } })).state).toBe('draft');
    await values(user, created.id, answers);
    expect(await promotions(created.id)).toBe(1);
    expect(await recent(user)).toEqual([created.id]);
    expect(ok(await http.call(user.id, 'POST', `/bulk-uploads/${created.id}/preview`, { columns: COLUMNS, answers }))).toMatchObject({ rowsToSend: 2 });
  });

  it("another organisation's same file is its own: no uploadedBefore, none of A's saved answers, and A's company names are unknown there", async () => {
    const bytes = await cardWorkbook([row(LOJISTIK, '34 ABC 201', at(2025, 5, 2, 8, 0), '10,00'), row('Yabancı Ltd', '34 ABC 202', at(2025, 5, 3, 8, 0), '11,00')]);
    // A's masterkey sends it, saving "out of scope" for the unknown name.
    const inA = await upload(A.users.masterkey, bytes);
    const vA = await values(A.users.masterkey, inA.id);
    const yA = (vA.entityValues as { name: string; key: string }[]).find((v) => v.name === 'Yabancı Ltd')!;
    const answersA = { entities: [{ key: yA.key, answer: 'out_of_scope' }], fuels: [], usages: [] };
    const previewA = ok(await http.call(A.users.masterkey.id, 'POST', `/bulk-uploads/${inA.id}/preview`, { columns: COLUMNS, answers: answersA }));
    ok(await http.call(A.users.masterkey.id, 'POST', `/bulk-uploads/${inA.id}/send`, { columns: COLUMNS, answers: answersA, previewToken: previewA.previewToken }));

    const inB = await upload(B.users.masterkey, bytes);
    expect(inB.id).not.toBe(inA.id);
    const vB = await values(B.users.masterkey, inB.id);
    const marks = Object.fromEntries((vB.eligibility.values as { name: string; mark: string; label: string | null; target: unknown }[]).map((v) => [v.name, v]));
    expect(marks[LOJISTIK]).toMatchObject({ mark: 'unknown', label: null, target: null });
    expect(marks['Yabancı Ltd']).toMatchObject({ mark: 'unknown', label: null, target: null });
    expect(JSON.stringify(vB)).not.toContain(A.subsidiaryId);
    const keyOf = (name: string) => (vB.entityValues as { name: string; key: string }[]).find((v) => v.name === name)!.key;
    const answersB = { entities: [{ key: keyOf(LOJISTIK), answer: 'entity', entityKey: B.subsidiaryId }, { key: keyOf('Yabancı Ltd'), answer: 'entity', entityKey: B.subsidiaryId }], fuels: [], usages: [] };
    const previewB = ok(await http.call(B.users.masterkey.id, 'POST', `/bulk-uploads/${inB.id}/preview`, { columns: COLUMNS, answers: answersB }));
    expect(previewB).toMatchObject({ uploadedBefore: false, rowsToSend: 2 });
  });

  it('an inaccessible exact match is labelled only for a reader of that company', async () => {
    const bytes = await cardWorkbook([row(ENERJI, '34 ABC 301', at(2025, 6, 2, 8, 0), '10,00'), row(LOJISTIK, '34 ABC 302', at(2025, 6, 3, 8, 0), '11,00')]);
    const stranger = A.users.standardUser; // the first company only
    const labelOf = async (user: RequestUser, membership?: string) => {
      const created = await upload(user, bytes, membership);
      const v = ok(await http.call(user.id, 'POST', `/bulk-uploads/${created.id}/values`, { columns: COLUMNS }, membership));
      return (v.eligibility.values as { name: string; mark: string; label: string | null; target: unknown }[]).find((x) => x.name === ENERJI);
    };
    expect(await labelOf(stranger)).toMatchObject({ mark: 'outside_access', label: null, target: null });
    // (A reporter grant of Mobile Combustion at the first company closes it to that company's own users, so it comes after.)
    // A central reporter reading both companies, granted Mobile Combustion at the first only.
    const reader = await addMember(owner, A, UserRole.standard_user);
    await owner.userSubsidiaryAccess.createMany({ data: [
      { userId: reader.id, subsidiaryId: A.subsidiaryId, organisationId: A.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC] },
      { userId: reader.id, subsidiaryId: A.otherSubsidiaryId, organisationId: A.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: ['Electricity'] },
    ] });
    expect(await labelOf(reader, 'central_reporter')).toMatchObject({ mark: 'outside_access', label: expect.stringContaining(ENERJI), target: null });
  });

  it("an intake older than a day is discarded on the next upload, its file removal enqueued and run; a fresh one and another organisation's stale one are not", async () => {
    const user = A.users.standardUser;
    const stale = await upload(user, await cardWorkbook([row(LOJISTIK, '34 ABC 401', at(2025, 7, 2, 8, 0), '10,00')]));
    const fresh = await upload(user, await cardWorkbook([row(LOJISTIK, '34 ABC 403', at(2025, 7, 4, 8, 0), '12,00')]));
    const elsewhere = await upload(B.users.masterkey, await cardWorkbook([row('Başka Ltd', '34 ABC 404', at(2025, 7, 5, 8, 0), '13,00')]));
    await owner.$executeRaw`UPDATE import_batches SET created_at = now() - interval '25 hours', updated_at = now() - interval '25 hours' WHERE id = ${elsewhere.id}::uuid`;
    const path = (await owner.importBatch.findUniqueOrThrow({ where: { id: stale.id } })).storagePath!;
    expect(await objectExists(runtime, 'import-sources', path)).toBe(true);
    await owner.$executeRaw`UPDATE import_batches SET created_at = now() - interval '25 hours', updated_at = now() - interval '25 hours' WHERE id = ${stale.id}::uuid`;
    await upload(user, await cardWorkbook([row(LOJISTIK, '34 ABC 402', at(2025, 7, 3, 8, 0), '11,00')]));
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: stale.id }, select: { state: true, storagePath: true } })).toEqual({ state: 'discarded', storagePath: null });
    expect(await owner.auditLog.findMany({ where: { entityId: stale.id, action: 'delete' }, select: { userId: true, diff: true } }))
      .toEqual([{ userId: null, diff: { bulk: { state: { before: 'intake', after: 'discarded' }, fileRemoved: true, reason: 'intake_expired' } } }]);
    expect(await objectExists(runtime, 'import-sources', path)).toBe(false);
    // A's fresh intake and B's stale one are untouched by A's upload.
    for (const id of [fresh.id, elsewhere.id]) {
      const kept = await owner.importBatch.findUniqueOrThrow({ where: { id }, select: { state: true, storagePath: true } });
      expect(kept.state, id).toBe('intake');
      expect(await objectExists(runtime, 'import-sources', kept.storagePath!)).toBe(true);
    }
    // With no upload in either tenant, the hourly pass keeps archived B's file,
    // still cleans active A, and resumes B on the first pass after restore.
    const staff = A.users.masterkey.id;
    await owner.platformStaff.create({ data: { userId: staff } });
    const archive = (value: boolean) => runtime.$executeRaw`SELECT public.set_organisation_archive(${staff}::uuid, ${B.organisationId}::uuid, ${value})`;
    const sweep = http.app.get(BulkUploadsService);
    try {
      await archive(true);
      await owner.$executeRaw`UPDATE import_batches SET created_at = now() - interval '25 hours', updated_at = now() - interval '25 hours' WHERE id = ${fresh.id}::uuid`;
      await sweep.expireIntakes();
      expect((await owner.importBatch.findUniqueOrThrow({ where: { id: fresh.id } })).state).toBe('discarded');
      const kept = await owner.importBatch.findUniqueOrThrow({ where: { id: elsewhere.id } });
      expect(await objectExists(runtime, 'import-sources', kept.storagePath!)).toBe(true);
      await archive(false);
      await sweep.expireIntakes();
      expect((await owner.importBatch.findUniqueOrThrow({ where: { id: elsewhere.id } })).state).toBe('discarded');
      expect(await objectExists(runtime, 'import-sources', kept.storagePath!)).toBe(false);
    } finally {
      await archive(false);
      await owner.platformStaff.delete({ where: { userId: staff } });
    }
  });
});
