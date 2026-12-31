import { declareEntryCategories } from './entry-declaration-fixture';
import { inheritDeclaration } from './inherited-declaration-fixture';
/**
 * phase3-round2-foundation (PR1 of Phase 3 Round 2) on the real database, as
 * the runtime role where the API writes and as `authenticated` where a direct
 * client reads:
 *  - one identity in two organisations acts in one per request, with that
 *    organisation's role; none of A's authority reaches B, through the API or
 *    PostgREST's policies (tasks 2.1–2.4);
 *  - withdrawn access is kept apart from the effective grants (2.5);
 *  - invitation generations are written by the API alone (2.6; PR2 retired the bridge from the legacy row);
 *  - one receipt per person, kind and notice version (2.7);
 *  - each submission attempt stores its queue in its own transaction (3.1, 3.2);
 *  - the current boundary declaration follows its year's highest version (4.1);
 *  - the closure and retirement storage refuse what they must (4.3, 4.4).
 * The upgrade of legacy data is proven separately
 * (`packages/db/scripts/round2-upgrade.mjs`, docs/development/testing.md).
 */
import { randomUUID } from 'node:crypto';
import { ActivityRecordStatus, Prisma, UserRole } from '@tonyai/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { errorCodeOf } from '../../src/common/api-error';
import { InventoryBoundariesService } from '../../src/inventory-boundary/inventory-boundaries.service';
import { MailService, type MailConfig, type MailTransport } from '../../src/mail/mail.service';
import { OnboardingOperator } from '../../src/onboarding/onboarding-operator';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { addMember, attachEvidence, connect, connectOwner, createBoundary, createRecord, createTenant, deferred, withRollback, type Tenant } from './db';
import { formedBatchRecord } from './fuel-batch-fixture';
import { startHttpApp, type HttpApp } from './http-app';
import { failingAuditClient, lifecycleServices } from './services';
import { loadTrReleases } from './tr-releases';
import { currentReader } from '../../src/bulk-uploads/current-reader';
import { InvitationAcceptanceService } from '../../src/users/invitation-acceptance.service';
import { InvitationDeliveryService } from '../../src/users/invitation-delivery.service';
import { backfillStatements } from '../../../../packages/db/scripts/round2-upgrade.checks.mjs';
import { checkTenantInvariants } from '../../../../packages/db/scripts/runtime-role.mjs';

let runtime: PrismaService;
let owner: PrismaService;
let http: HttpApp;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  runtime = connect(4);
  owner = connectOwner(2);
  http = await startHttpApp();
  // A package is priced on the real TR releases (fuel-batch-fixture).
  await loadTrReleases();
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
  await Promise.all([A?.cleanup(), B?.cleanup()]);
});

/** `user` joins `tenant`'s organisation, accepted (PR2: as a seeded membership is), with company rows there. */
async function join(user: RequestUser, tenant: Tenant, role: UserRole, companies: Array<{ subsidiaryId: string; role: UserRole; categories?: string[] }> = []) {
  await owner.organisationMembership.create({ data: { profileId: user.id, organisationId: tenant.organisationId, role, acceptedAt: new Date(), acceptance: 'direct' } });
  if (companies.length) {
    await owner.userSubsidiaryAccess.createMany({
      data: companies.map((c) => ({ userId: user.id, subsidiaryId: c.subsidiaryId, organisationId: tenant.organisationId, role: c.role, categories: c.categories ?? [] })),
    });
  }
}

/** Ids the caller reads directly, as `authenticated` through the policies (PostgREST's role). */
async function directlyVisible(userId: string, table: 'subsidiaries' | 'organisations' | 'activity_records') {
  return asClient(userId, async (tx) => (await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text FROM "${table}" ORDER BY id`)).map((r) => r.id));
}

/** `fn` run as `authenticated` for `userId` (PostgREST's role), always rolled back. */
async function asClient<T>(userId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return withRollback(owner, async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
    await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${userId}, true),
                                set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: 'authenticated' })}, true)`;
    return fn(tx);
  });
}

async function companiesOf(tenant: Tenant) {
  return (await owner.subsidiary.findMany({ where: { organisationId: tenant.organisationId }, select: { id: true }, orderBy: { id: 'asc' } })).map((s) => s.id);
}

describe('memberships: the bridge and the back-fill invariant (task 2.1)', () => {
  it("every profile written holds its home membership in its role, and a role change follows it there", async () => {
    for (const user of Object.values(A.users)) {
      const m = await owner.organisationMembership.findUniqueOrThrow({ where: { profileId_organisationId: { profileId: user.id, organisationId: A.organisationId } } });
      expect(m).toMatchObject({ role: user.role, removedAt: null });
    }
    // PR2: the membership owns the role; the home membership's is mirrored onto the profile.
    await owner.organisationMembership.update({
      where: { profileId_organisationId: { profileId: A.users.auditor.id, organisationId: A.organisationId } }, data: { role: UserRole.masterkey },
    });
    expect((await owner.profile.findUniqueOrThrow({ where: { id: A.users.auditor.id } })).role).toBe(UserRole.masterkey);
  });

  it("a profile's home organisation is fixed: a move is refused, and never hands the target membership the home role", async () => {
    // A's auditor, with no company row, moved to B: refused.
    await expect(owner.profile.update({ where: { id: A.users.auditor.id }, data: { organisationId: B.organisationId } })).rejects.toThrow(/home organisation is fixed/);
    // A's masterkey, a standard user of B too: moving its home to B would have made it B's masterkey.
    await join(A.users.masterkey, B, UserRole.standard_user);
    await expect(owner.profile.update({ where: { id: A.users.masterkey.id }, data: { organisationId: B.organisationId } })).rejects.toThrow(/home organisation is fixed/);
    expect(await owner.organisationMembership.findMany({ where: { profileId: A.users.masterkey.id }, select: { organisationId: true, role: true, removedAt: true }, orderBy: { role: 'asc' } }))
      .toEqual(expect.arrayContaining([
        { organisationId: A.organisationId, role: UserRole.masterkey, removedAt: null },
        { organisationId: B.organisationId, role: UserRole.standard_user, removedAt: null },
      ]));
  });

  it('a profile of no organisation holds no membership', async () => {
    const id = randomUUID();
    await owner.profile.create({ data: { id, email: `int-tenantless-${id.slice(0, 8)}@tonyai.test`, fullName: 'Tenantless' } });
    A.profileIds.push(id);
    expect(await owner.organisationMembership.count({ where: { profileId: id } })).toBe(0);
  });

  it("TA030 holds in each organisation: an organisation-wide role there refuses that organisation's company rows only", async () => {
    const person = A.users.masterkey;
    await join(person, B, UserRole.standard_user, [{ subsidiaryId: B.subsidiaryId, role: UserRole.standard_user, categories: ['Electricity'] }]);
    // A's masterkey holds a company row in B without being refused for being A's masterkey.
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, organisationId: B.organisationId } })).toBe(1);
    // Made B's masterkey while holding B's row: refused.
    await expect(owner.organisationMembership.update({
      where: { profileId_organisationId: { profileId: person.id, organisationId: B.organisationId } }, data: { role: UserRole.masterkey },
    })).rejects.toThrow(/access_role_mismatch/);
  });
});

describe('one identity in two organisations (tasks 2.2–2.4)', () => {
  /** A's masterkey, also a standard user of B's first company. */
  async function twoOrganisations() {
    const person = A.users.masterkey;
    await join(person, B, UserRole.standard_user, [{ subsidiaryId: B.subsidiaryId, role: UserRole.standard_user, categories: ['Electricity'] }]);
    return person;
  }

  it('names its organisation on every tenant request: none named is refused, GET /me lists both and reads none', async () => {
    const person = await twoOrganisations();
    const refused = await http.call(person.id, 'GET', '/subsidiaries');
    expect([refused.status, refused.json?.code]).toEqual([409, 'organisation_selection_required']);
    const me = await http.call(person.id, 'GET', '/me');
    expect(me.status, me.text).toBe(200);
    expect(me.json.organisations.map((o: { organisationId: string }) => o.organisationId).sort()).toEqual([A.organisationId, B.organisationId].sort());
    expect(me.json).toMatchObject({ selectedOrganisationId: null, organisationId: null, accessibleSubsidiaryIds: [], memberships: [] });
  });

  it("in B it acts with B's role alone: A's masterkey powers and A's companies are not there", async () => {
    const person = await twoOrganisations();
    const inB = await http.call(person.id, 'GET', '/me', undefined, undefined, B.organisationId);
    expect(inB.json).toMatchObject({ role: 'standard_user', organisationId: B.organisationId, accessibleSubsidiaryIds: [B.subsidiaryId] });
    const companies = await http.call(person.id, 'GET', '/subsidiaries', undefined, undefined, B.organisationId);
    expect(companies.status, companies.text).toBe(200);
    expect(JSON.stringify(companies.json)).not.toContain(A.subsidiaryId);
    // A's masterkey's administration, attempted in B: the role gate of a standard user.
    const invite = await http.call(person.id, 'POST', '/users/invitations', {
      email: `int-crossorg-${randomUUID().slice(0, 8)}@tonyai.test`, fullName: 'Cross', role: 'standard_user', language: 'en',
      access: [{ subsidiaryId: B.subsidiaryId, categories: ['Electricity'] }],
    }, undefined, B.organisationId);
    expect(invite.status).toBe(403);
    // B selected with A's company as the membership: answered as an unknown company.
    const mixed = await http.call(person.id, 'GET', '/subsidiaries', undefined, A.subsidiaryId, B.organisationId);
    expect([mixed.status, mixed.json?.code]).toEqual([404, 'subsidiary_not_found']);
    // In A it is still A's masterkey.
    const inA = await http.call(person.id, 'GET', '/me', undefined, undefined, A.organisationId);
    expect(inA.json).toMatchObject({ role: 'masterkey', organisationId: A.organisationId });
  });

  it('an unrelated or malformed organisation is not found — the same answer, disclosing nothing', async () => {
    const person = await twoOrganisations();
    const unrelated = await http.call(A.users.superAdmin.id, 'GET', '/me', undefined, undefined, B.organisationId);
    const malformed = await http.call(person.id, 'GET', '/me', undefined, undefined, 'b');
    expect([unrelated.status, unrelated.json?.code, malformed.status, malformed.json?.code]).toEqual([404, 'organisation_not_found', 404, 'organisation_not_found']);
    expect(unrelated.text).toBe(malformed.text);
  });

  it('a single-organisation account keeps working with no organisation named (an old client)', async () => {
    const res = await http.call(A.users.superAdmin.id, 'GET', '/me');
    expect(res.json).toMatchObject({ role: 'super_admin', organisationId: A.organisationId, selectedOrganisationId: A.organisationId });
    expect(res.json.organisations).toHaveLength(1);
  });

  it("a removed B membership leaves A alone: B is not found, A needs no selection again", async () => {
    const person = await twoOrganisations();
    await owner.organisationMembership.update({
      where: { profileId_organisationId: { profileId: person.id, organisationId: B.organisationId } }, data: { removedAt: new Date() },
    });
    const inB = await http.call(person.id, 'GET', '/me', undefined, undefined, B.organisationId);
    expect([inB.status, inB.json?.code]).toEqual([404, 'organisation_not_found']);
    const plain = await http.call(person.id, 'GET', '/subsidiaries');
    expect(plain.status, plain.text).toBe(200);
    const me = await http.call(person.id, 'GET', '/me');
    expect(me.json.organisations.map((o: { organisationId: string }) => o.organisationId)).toEqual([A.organisationId]);
  });

  it("A's masterkey, a standard user in B, submits in B into B's company queue and decides nothing there as a masterkey", async () => {
    const person = await twoOrganisations();
    const inB: RequestUser = {
      ...person, role: UserRole.standard_user, organisationId: B.organisationId, accessibleSubsidiaryIds: [B.subsidiaryId],
      categoryGrants: { [B.subsidiaryId]: ['Electricity'] }, grantKinds: { [B.subsidiaryId]: 'assigned' }, membership: { kind: 'company', subsidiaryId: B.subsidiaryId, authorityRootId: B.subsidiaryId },
    };
    await declareEntryCategories(owner, B, [2026], ['Electricity']);
    const record = await createRecord(runtime, B, { createdBy: person.id }, { priced: true });
    await attachEvidence(runtime, B, [record.id]);
    const submitted = await lifecycleServices(runtime).records.submit(inB, record.id);
    expect(await owner.reviewAssignment.findMany({ where: { activityRecordId: record.id }, select: { queue: true, reason: true, organisationId: true } }))
      .toEqual([{ queue: 'company_super_admins', reason: 'company_super_admin', organisationId: B.organisationId }]);
    // Claiming A's masterkey role while acting in B decides nothing: the decider's role is B's.
    const answer = await lifecycleServices(runtime).records.approve({ ...inB, role: UserRole.masterkey }, record.id, submitted.submittedAt).catch((e: unknown) => e);
    expect(answer).toBeInstanceOf(Error);
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: record.id } })).status).toBe(ActivityRecordStatus.submitted);
  });

  it('a membership ended after the guard admitted the request acts with nothing at the write: a decision, an author lock, a bulk re-read and an administrator', async () => {
    await declareEntryCategories(owner, A, [2026], ['Electricity']);
    const services = lifecycleServices(runtime);
    const record = await createRecord(runtime, A, { createdBy: A.users.standardUser.id }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    const submitted = await services.records.submit(A.users.standardUser, record.id);
    const end = (profileId: string) => owner.organisationMembership.update({
      where: { profileId_organisationId: { profileId, organisationId: A.organisationId } }, data: { removedAt: new Date() },
    });
    // The super_admin, admitted, then ended: its decision is refused.
    await end(A.users.superAdmin.id);
    await expect(services.records.approve(A.users.superAdmin, record.id, submitted.submittedAt)).rejects.toThrow();
    // The author, ended: its write is refused at the author lock, and its bulk re-read too.
    await end(A.users.standardUser.id);
    await expect(services.records.create(A.users.standardUser, {
      subsidiaryId: A.subsidiaryId, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'June', category: 'Electricity', activityValue: 10, activityUnit: 'kWh',
    } as never)).rejects.toThrow();
    await expect(currentReader(runtime, A.users.standardUser)).rejects.toThrow();
    // The masterkey, ended: its administration is refused.
    await end(A.users.masterkey.id);
    const admin = new AccessAdminService(runtime, new AuditService(runtime));
    await expect(admin.replaceSubsidiaryAccess(A.users.masterkey, A.users.standardUser.id, [])).rejects.toThrow();
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: A.users.standardUser.id } })).toBe(1);
  });

  it("offboarding B ends the shared membership and B's grants, keeps a removal of each, and leaves the account enabled for A", async () => {
    const person = await twoOrganisations();
    const operator = new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply: async () => false } as never);
    const report = await operator.offboard(B.organisationId, true);
    expect(report).toMatchObject({ applied: true, membershipsEnded: 1 });
    const profile = await owner.profile.findUniqueOrThrow({ where: { id: person.id } });
    expect(profile.disabledAt).toBeNull();
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, organisationId: B.organisationId } })).toBe(0);
    expect(await owner.membershipAccessRemoval.findMany({ where: { profileId: person.id, organisationId: B.organisationId }, select: { kind: true, role: true, categories: true, categoriesKnown: true, source: true } }))
      .toEqual([{ kind: 'assigned', role: 'standard_user', categories: ['Electricity'], categoriesKnown: true, source: 'removal' }]);
    const ended = await owner.auditLog.findFirstOrThrow({ where: { organisationId: B.organisationId, entity: 'profile', entityId: person.id } });
    expect(ended.diff).toMatchObject({ membershipEnded: true, invitationRevoked: false });
    // B's own members (no other organisation) are disabled as before; A works without selecting.
    expect((await owner.profile.findUniqueOrThrow({ where: { id: B.users.masterkey.id } })).disabledAt).not.toBeNull();
    expect((await http.call(person.id, 'GET', '/subsidiaries')).status).toBe(200);
    // A repeat ends nothing more and writes no audit row.
    const audits = await owner.auditLog.count({ where: { organisationId: B.organisationId } });
    expect(await operator.offboard(B.organisationId, true)).toMatchObject({ membershipsEnded: 0, disabled: 0 });
    expect(await owner.auditLog.count({ where: { organisationId: B.organisationId } })).toBe(audits);
  });

  it("offboarding a person's last active organisation disables them and follows their Auth sync, whatever their home", async () => {
    const person = await twoOrganisations();
    // Their home membership (A) already ended: B is their only active organisation.
    await owner.organisationMembership.update({
      where: { profileId_organisationId: { profileId: person.id, organisationId: A.organisationId } }, data: { removedAt: new Date() },
    });
    const apply = vi.fn(async (_db: unknown, _id: string) => false);
    const report = await new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply } as never).offboard(B.organisationId, true);
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).not.toBeNull();
    expect(apply.mock.calls.map((c) => c[1])).toContain(person.id);
    expect(report.authPending).toContain(person.id);
    // The Auth work B's offboarding left is B's to reconcile, never A's (whose membership ended; A is still their home).
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).organisationId).toBe(A.organisationId);
    const operator = new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply: async () => false } as never);
    expect((await operator.reconcile(B.organisationId, false)).authPending).toContain(person.id);
    expect((await operator.reconcile(A.organisationId, false)).authPending).not.toContain(person.id);
  });

  it('two organisations a person shares offboarded at once leave the account disabled, never enabled with no organisation', async () => {
    const person = await twoOrganisations();
    const operator = () => new OnboardingOperator(connectOwner(1), 'ops@tonyai.test', {} as never, { apply: async () => false } as never);
    await Promise.all([operator().offboard(A.organisationId, true), operator().offboard(B.organisationId, true)]);
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).not.toBeNull();
  });

  it("an ended membership leaves the organisation's Auth reconciliation: its later work is the other organisation's", async () => {
    const person = await twoOrganisations();
    await owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: person.id, organisationId: B.organisationId } }, data: { removedAt: new Date() } });
    await owner.profile.update({ where: { id: person.id }, data: { authSyncPendingSince: new Date() } });
    const operator = new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply: async () => false } as never);
    expect((await operator.reconcile(B.organisationId, false)).authPending).not.toContain(person.id);
    expect((await operator.reconcile(A.organisationId, false)).authPending).toContain(person.id);
  });

  it('a global disable refuses both organisations', async () => {
    const person = await twoOrganisations();
    await owner.profile.update({ where: { id: person.id }, data: { disabledAt: new Date() } });
    for (const organisation of [A.organisationId, B.organisationId]) {
      const res = await http.call(person.id, 'GET', '/me', undefined, undefined, organisation);
      expect([res.status, res.json?.code]).toEqual([401, 'account_disabled']);
    }
  });

  it("one organisation's administrator may not disable — or enable — an account that belongs to another; nothing changes", async () => {
    const person = A.users.standardUser;
    await join(person, B, UserRole.standard_user);
    const admin = new AccessAdminService(runtime, new AuditService(runtime));
    const answer = await admin.disableMember(B.users.masterkey, person.id).catch((e: unknown) => e);
    // Not B's member to find by home organisation (fail closed), or refused as shared: never disabled.
    expect(['user_not_found', 'account_in_another_organisation']).toContain(errorCodeOf(answer));
    const fromA = await admin.disableMember(A.users.masterkey, person.id).catch((e: unknown) => e);
    expect(errorCodeOf(fromA)).toBe('account_in_another_organisation');
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).toBeNull();
    // Disabled (by the operator, say): A's administrator may not enable it either.
    await owner.profile.update({ where: { id: person.id }, data: { disabledAt: new Date() } });
    const enable = await admin.enableMember(A.users.masterkey, person.id).catch((e: unknown) => e);
    expect(errorCodeOf(enable)).toBe('account_in_another_organisation');
    expect((await owner.profile.findUniqueOrThrow({ where: { id: person.id } })).disabledAt).not.toBeNull();
  });

  it("the last-masterkey rule counts the organisation's own masterkeys: A's masterkey in B is not B's", async () => {
    await twoOrganisations();
    const admin = new AccessAdminService(runtime, new AuditService(runtime));
    const answer = await admin.setRole(B.users.masterkey, B.users.masterkey.id, UserRole.auditor).catch((e: unknown) => e);
    expect(errorCodeOf(answer)).toBe('last_masterkey');
  });

  it("a direct client's own access rows and the closed-category mask answer the one active membership only", async () => {
    const person = A.users.standardUser;
    // A central reporter's grant closes Electricity at A's company for its own standard users.
    const reporter = await addMember(owner, A, UserRole.standard_user);
    await owner.userSubsidiaryAccess.create({ data: {
      userId: reporter.id, subsidiaryId: A.subsidiaryId, organisationId: A.organisationId, role: UserRole.standard_user, kind: 'central_reporter', categories: ['Electricity'],
    } });
    const own = (userId: string) => asClient(userId, async (tx) => (await tx.$queryRawUnsafe<{ organisation_id: string }[]>('SELECT organisation_id::text FROM user_subsidiary_access ORDER BY 1')).map((r) => r.organisation_id));
    const masked = (userId: string) => asClient(userId, async (tx) => (await tx.$queryRaw<{ m: boolean }[]>`SELECT public.category_entered_by_central_reporter(${A.subsidiaryId}::uuid, 'Electricity') AS m`)[0].m);
    expect(new Set(await own(person.id))).toEqual(new Set([A.organisationId]));
    expect(await masked(person.id)).toBe(true);
    // A second active membership with a row in B: a direct client sees no row of either, and no mask.
    await join(person, B, UserRole.standard_user, [{ subsidiaryId: B.subsidiaryId, role: UserRole.standard_user, categories: ['Fuel'] }]);
    expect(await own(person.id)).toEqual([]);
    expect(await masked(person.id)).toBe(false);
    // B ended (its row left behind): A's rows again, never B's.
    await owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: person.id, organisationId: B.organisationId } }, data: { removedAt: new Date() } });
    expect(new Set(await own(person.id))).toEqual(new Set([A.organisationId]));
    // A ended instead (the row in A kept): the mask answers nothing for A's company.
    await owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: person.id, organisationId: B.organisationId } }, data: { removedAt: null } });
    await owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: person.id, organisationId: A.organisationId } }, data: { removedAt: new Date() } });
    expect(await masked(person.id)).toBe(false);
    expect(new Set(await own(person.id))).toEqual(new Set([B.organisationId]));
  });

  it("the tenant invariant check passes a valid second organisation's grant and still finds one that crosses", async () => {
    const query = (sql: string) => owner.$queryRawUnsafe<Record<string, number>[]>(sql);
    await join(A.users.standardUser, B, UserRole.standard_user, [{ subsidiaryId: B.subsidiaryId, role: UserRole.standard_user, categories: ['Fuel'] }]);
    expect(await checkTenantInvariants(query)).toEqual([]);
    const crossing = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRaw`INSERT INTO user_subsidiary_access (user_id, subsidiary_id, organisation_id, role, kind) VALUES (${A.users.auditor.id}::uuid, ${B.otherSubsidiaryId}::uuid, ${B.organisationId}::uuid, 'standard_user', 'assigned')`;
      return checkTenantInvariants((sql: string) => tx.$queryRawUnsafe<Record<string, number>[]>(sql));
    });
    expect(crossing.join()).toMatch(/cross an organisation/);
  });

  it('direct clients read their one organisation, and nothing at all with two active memberships, a removed one or a disabled account (fail closed)', async () => {
    expect(await directlyVisible(A.users.masterkey.id, 'subsidiaries')).toEqual(await companiesOf(A));
    expect(await directlyVisible(A.users.masterkey.id, 'organisations')).toEqual([A.organisationId]);
    const person = await twoOrganisations();
    expect(await directlyVisible(person.id, 'subsidiaries')).toEqual([]);
    expect(await directlyVisible(person.id, 'organisations')).toEqual([]);
    await owner.organisationMembership.update({
      where: { profileId_organisationId: { profileId: person.id, organisationId: B.organisationId } }, data: { removedAt: new Date() },
    });
    expect(await directlyVisible(person.id, 'subsidiaries')).toEqual(await companiesOf(A));
    expect(await directlyVisible(B.users.standardUser.id, 'subsidiaries')).toEqual([B.subsidiaryId]);
    await owner.profile.update({ where: { id: B.users.standardUser.id }, data: { disabledAt: new Date() } });
    expect(await directlyVisible(B.users.standardUser.id, 'subsidiaries')).toEqual([]);
  });
});

describe('withdrawn access is kept apart from the effective grants (task 2.5)', () => {
  it('a withdrawal through the access writer keeps its role, kind, categories and actor; a repeat keeps nothing more', async () => {
    const user = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId, A.otherSubsidiaryId], categories: ['Electricity', 'Fuel'] });
    const admin = new AccessAdminService(runtime, new AuditService(runtime));
    const keep = [{ subsidiaryId: A.subsidiaryId, categories: ['Electricity', 'Fuel'] as never }];
    await admin.replaceSubsidiaryAccess(A.users.masterkey, user.id, keep);
    const removals = await owner.membershipAccessRemoval.findMany({ where: { profileId: user.id } });
    expect(removals).toEqual([expect.objectContaining({
      organisationId: A.organisationId, subsidiaryId: A.otherSubsidiaryId, kind: 'assigned', role: 'standard_user',
      categories: ['Electricity', 'Fuel'], categoriesKnown: true, source: 'removal', removedBy: A.users.masterkey.id, auditLogId: null, restoredAt: null,
    })]);
    await admin.replaceSubsidiaryAccess(A.users.masterkey, user.id, keep);
    expect(await owner.membershipAccessRemoval.count({ where: { profileId: user.id } })).toBe(1);
    // Only that company's authority went: the other grant stands.
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: user.id }, select: { subsidiaryId: true } })).toEqual([{ subsidiaryId: A.subsidiaryId }]);
  });

  it('a removal record never grants: the runtime role cannot write one, and an audit failure rolls the withdrawal back with it', async () => {
    await expect(runtime.$executeRaw`INSERT INTO membership_access_removals (profile_id, organisation_id, subsidiary_id, kind, role, categories_known, source, removed_at)
      VALUES (${A.users.standardUser.id}::uuid, ${A.organisationId}::uuid, ${A.subsidiaryId}::uuid, 'assigned', 'standard_user', true, 'removal', now())`).rejects.toThrow(/permission denied/);
    const user = await addMember(owner, A, UserRole.standard_user, { grants: [A.subsidiaryId, A.otherSubsidiaryId] });
    const failing = new AccessAdminService(failingAuditClient(runtime), new AuditService(failingAuditClient(runtime)));
    await expect(failing.replaceSubsidiaryAccess(A.users.masterkey, user.id, [{ subsidiaryId: A.subsidiaryId, categories: ['Electricity'] as never }])).rejects.toThrow();
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: user.id } })).toBe(2);
    expect(await owner.membershipAccessRemoval.count({ where: { profileId: user.id } })).toBe(0);
  });
});

describe('invitation generations are written by the API alone (task 2.6; PR2 retired the bridge)', () => {
  const MAIL: MailConfig = { host: '127.0.0.1', port: 2525, secure: false, from: 'TonyAI <int@tonyai.test>', appUrl: 'http://localhost:3000' };
  const access = () => new AccessAdminService(runtime, new AuditService(runtime));
  const acceptance = () => new InvitationAcceptanceService(runtime, {} as never, new AuditService(runtime));
  /** A delivery with no Auth step (an existing identity's generation) through `transport`. */
  const delivery = (transport: MailTransport) => new InvitationDeliveryService({ isHeld: async () => false } as never, new MailService(transport, MAIL), {} as never);
  const generations = (profileId: string, organisationId = A.organisationId) =>
    owner.invitationIssuance.findMany({ where: { profileId, organisationId }, orderBy: [{ issuedAt: 'asc' }, { createdAt: 'asc' }] });

  /** B's standard user invited into A: an existing identity, so no Auth step and no new profile. */
  async function invitedFromB(): Promise<{ person: RequestUser; generationId: string }> {
    const person = B.users.standardUser;
    const outcome = await access().inviteMember(A.users.masterkey, {
      email: person.email, fullName: 'X', role: UserRole.standard_user, language: 'en', access: [{ subsidiaryId: A.subsidiaryId, categories: ['Electricity'] as never }],
    });
    if (outcome.kind !== 'invited') throw new Error(outcome.kind);
    return { person, generationId: outcome.generationId };
  }

  it('an invitation opens one generation; a resend supersedes it with the next; a cancel closes it; a resend after it opens one on its own', async () => {
    const { person, generationId } = await invitedFromB();
    const [first] = await generations(person.id);
    expect(first).toMatchObject({
      id: generationId, origin: 'invitation', audience: 'existing_identity', openKey: `${person.id}:${A.organisationId}`,
      expiryBasis: 'issuance', issuedBy: A.users.masterkey.id, attempts: 0, verifierDigest: null,
    });
    expect(first.expiresAt!.getTime() - first.issuedAt.getTime()).toBe(7 * 86_400_000);
    const second = await access().resendInvitation(A.users.masterkey, person.id);
    await access().cancelInvitation(A.users.masterkey, person.id);
    const third = await access().resendInvitation(A.users.masterkey, person.id);
    expect((await generations(person.id)).map((g) => [g.id, g.origin, g.supersedesId, g.openKey !== null, g.supersededAt !== null, g.cancelledAt !== null, g.audience])).toEqual([
      [generationId, 'invitation', null, false, true, false, 'existing_identity'],
      [second, 'resend', generationId, false, false, true, 'existing_identity'],
      [third, 'resend', null, true, false, false, 'existing_identity'],
    ]);
    const rows = await owner.auditLog.findMany({ where: { organisationId: A.organisationId, entity: 'invitation', entityId: person.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => r.action).sort()).toEqual(['cancel', 'invite', 'invite', 'invite']);
  });

  it("a delivery's last attempt is the delivering attempt's own time, never an overlapping later one's; the link's digest is kept only once sent", async () => {
    const { person, generationId } = await invitedFromB();
    const [issued] = await generations(person.id);
    const reached = deferred();
    const release = deferred();
    const sent: string[] = [];
    const slow: MailTransport = { sendMail: vi.fn(async (m: { text: string }) => { reached.resolve(); await release.promise; sent.push(m.text); return {} as never; }) as never };
    const failing: MailTransport = { sendMail: vi.fn(async () => { throw Object.assign(new Error('boom'), { responseCode: 554 }); }) as never };
    const delivering = delivery(slow).deliver(runtime, generationId);
    await reached.promise;
    const [during] = await generations(person.id);
    // A second attempt overlaps it, later, and fails.
    await new Promise((r) => setTimeout(r, 20));
    expect(await delivery(failing).deliver(runtime, generationId)).toMatchObject({ delivered: false, step: 'email' });
    const [afterFailure] = await generations(person.id);
    expect(afterFailure.lastAttemptAt!.getTime()).toBeGreaterThan(during.lastAttemptAt!.getTime());
    expect(afterFailure).toMatchObject({ verifierDigest: null, sentAt: null, lastErrorStep: 'email' });
    release.resolve();
    expect(await delivering).toEqual({ delivered: true });
    const [delivered] = await generations(person.id);
    expect(delivered).toMatchObject({ attempts: 2, lastErrorStep: null, lastErrorCode: null, verifierDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(delivered.lastAttemptAt).toEqual(during.lastAttemptAt);
    expect(delivered.sentAt!.getTime()).toBeGreaterThanOrEqual(delivered.lastAttemptAt!.getTime());
    // Issued once, by the invitation, and dated by it.
    expect(delivered.issuedAt).toEqual(issued.issuedAt);
    expect(sent).toHaveLength(1);
  });

  it('two resends at once leave exactly one open generation', async () => {
    const { person } = await invitedFromB();
    const results = await Promise.allSettled([
      access().resendInvitation(A.users.masterkey, person.id),
      access().resendInvitation(A.users.masterkey, person.id),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const all = await generations(person.id);
    expect(all).toHaveLength(3);
    expect(all.filter((g) => g.openKey !== null)).toHaveLength(1);
  });

  it('acceptance uses it and cancellation cancels it; either is terminal', async () => {
    const { person, generationId } = await invitedFromB();
    // Accepted through its delivered link: used, the membership accepted.
    const links: string[] = [];
    const inbox: MailTransport = { sendMail: vi.fn(async (m: { text: string }) => { links.push(m.text); return {} as never; }) as never };
    expect(await delivery(inbox).deliver(runtime, generationId)).toEqual({ delivered: true });
    const secret = /\/invitation#token=([A-Za-z0-9_-]{43})/.exec(links[0]!)![1]!;
    expect(await acceptance().accept(person, secret)).toEqual({ organisationId: A.organisationId });
    expect((await generations(person.id))[0]).toMatchObject({ openKey: null, usedAt: expect.any(Date), cancelledAt: null });
    await expect(access().resendInvitation(A.users.masterkey, person.id)).rejects.toMatchObject({ response: { code: 'invitation_closed' } });
    await expect(access().cancelInvitation(A.users.masterkey, person.id)).rejects.toMatchObject({ response: { code: 'invitation_closed' } });
    // A used generation never becomes another state (CHECK).
    await expect(owner.invitationIssuance.update({ where: { id: generationId }, data: { cancelledAt: new Date() } })).rejects.toThrow(/terminal_check/);

    const other = await invitedFromC();
    await access().cancelInvitation(A.users.masterkey, other.person.id);
    expect((await generations(other.person.id))[0]).toMatchObject({ openKey: null, cancelledAt: expect.any(Date), usedAt: null });
    await expect(access().cancelInvitation(A.users.masterkey, other.person.id)).rejects.toMatchObject({ response: { code: 'invitation_closed' } });
    await expect(owner.invitationIssuance.update({ where: { id: other.generationId }, data: { usedAt: new Date() } })).rejects.toThrow(/terminal_check/);
  });

  /** A second existing identity (B's auditor), invited into A as a standard user. */
  async function invitedFromC(): Promise<{ person: RequestUser; generationId: string }> {
    const person = B.users.auditor;
    const outcome = await access().inviteMember(A.users.masterkey, {
      email: person.email, fullName: 'X', role: UserRole.standard_user, language: 'en', access: [{ subsidiaryId: A.subsidiaryId, categories: ['Electricity'] as never }],
    });
    if (outcome.kind !== 'invited') throw new Error(outcome.kind);
    return { person, generationId: outcome.generationId };
  }

  it("a resend in one organisation supersedes that organisation's generation only", async () => {
    const { person } = await invitedFromB();
    // The same identity invited into a third organisation too.
    const C = await createTenant();
    try {
      const inC = await new AccessAdminService(runtime, new AuditService(runtime)).inviteMember(C.users.masterkey, {
        email: person.email, fullName: 'X', role: UserRole.auditor, language: 'en', access: [],
      });
      if (inC.kind !== 'invited') throw new Error(inC.kind);
      await access().resendInvitation(A.users.masterkey, person.id);
      expect(await owner.invitationIssuance.findUniqueOrThrow({ where: { id: inC.generationId } })).toMatchObject({ openKey: `${person.id}:${C.organisationId}`, supersededAt: null });
      expect(await owner.invitationIssuance.count({ where: { profileId: person.id, organisationId: A.organisationId, openKey: { not: null } } })).toBe(1);
      expect(await owner.invitationIssuance.count({ where: { profileId: person.id, organisationId: A.organisationId } })).toBe(2);
    } finally {
      await owner.auditLog.deleteMany({ where: { organisationId: C.organisationId } });
      await C.cleanup();
    }
  });

  // Re-meant by security-rls review P1-2 (commit 84515994): a cancelled legacy generation is no longer
  // accepted beside itself on the legacy path; an administrator resends instead.
  it('a legacy invitation cancelled (a disable) is never accepted on the legacy path: nothing written, still pending', async () => {
    // A legacy (pre-PR2) pending membership: an Auth-link generation, cancelled by a disable.
    const id = randomUUID();
    await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('tonyai.membership_pending', 'on', true)`;
      await tx.profile.create({ data: { id, email: `int-legacy-${id.slice(0, 8)}@tonyai.test`, fullName: 'Legacy', role: UserRole.auditor, organisationId: A.organisationId } });
    });
    A.profileIds.push(id);
    await owner.invitationIssuance.create({ data: {
      profileId: id, organisationId: A.organisationId, recipientEmail: `int-legacy-${id.slice(0, 8)}@tonyai.test`, issuedBy: A.users.masterkey.id,
      // An hour back: the acceptance's row is dated on the database's clock, which may differ from this process's.
      issuedAt: new Date(Date.now() - 3_600_000), expiryBasis: 'auth_link', origin: 'migration', audience: 'new_account', cancelledAt: new Date(Date.now() - 3_000_000),
    } });
    const user: RequestUser = { id, email: `int-legacy-${id.slice(0, 8)}@tonyai.test`, fullName: 'Legacy', role: UserRole.auditor, organisationId: A.organisationId, accessibleSubsidiaryIds: [] };
    const before = await generations(id);
    expect(await acceptance().accept(user, undefined)).toEqual({ organisationId: null });
    expect(await generations(id)).toEqual(before);
    expect(before).toEqual([expect.objectContaining({ openKey: null, cancelledAt: expect.any(Date), usedAt: null })]);
    expect(await owner.organisationMembership.findUniqueOrThrow({ where: { profileId_organisationId: { profileId: id, organisationId: A.organisationId } } }))
      .toMatchObject({ acceptedAt: null, acceptance: null });
    expect(await owner.auditLog.count({ where: { entityId: id, action: 'accept' } })).toBe(0);
  });

  it('one identity holds an open generation in each organisation, never two in one', async () => {
    const person = A.users.standardUser;
    await join(person, B, UserRole.standard_user);
    const open = (organisationId: string) => owner.invitationIssuance.create({ data: {
      profileId: person.id, organisationId, recipientEmail: person.email, issuedAt: new Date(), expiryBasis: 'issuance', audience: 'existing_identity',
      expiresAt: new Date(Date.now() + 7 * 86_400_000), origin: 'invitation', openKey: `${person.id}:${organisationId}`,
    } });
    await open(A.organisationId);
    await open(B.organisationId);
    await expect(open(B.organisationId)).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('the legacy invitation back-fill (task 2.6)', () => {
  it("dates a legacy generation from the invitation's creation — never from a later attempt or the provider's answer", async () => {
    const person = A.users.standardUser;
    const created = new Date('2026-12-01T09:00:00.000Z');
    const issued = await withRollback(owner, async (tx) => {
      // A legacy row as the previous revision leaves it: delivered, with an overlapping attempt's later stamp.
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRaw`DELETE FROM invitation_issuances WHERE profile_id = ${person.id}::uuid`;
      await tx.$executeRaw`DELETE FROM invitations WHERE profile_id = ${person.id}::uuid`;
      await tx.$executeRaw`INSERT INTO invitations (profile_id, language, status, attempts, created_at, updated_at, last_attempt_at, sent_at)
        VALUES (${person.id}::uuid, 'en', 'sent', 2, ${created}, ${new Date('2026-12-01T09:31:00.000Z')},
                ${new Date('2026-12-01T09:30:00.000Z')}, ${new Date('2026-12-01T09:31:00.000Z')})`;
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = origin');
      // PR1's statement predates PR2's `audience`, which its migration added
      // with this default for every row PR1 had written (rolled back below).
      await tx.$executeRawUnsafe(`ALTER TABLE invitation_issuances ALTER COLUMN audience SET DEFAULT 'new_account'`);
      await tx.$executeRawUnsafe(backfillStatements()[2]);
      return tx.invitationIssuance.findMany({ where: { profileId: person.id }, select: { issuedAt: true, openKey: true, origin: true } });
    });
    expect(issued).toEqual([{ issuedAt: created, openKey: `${person.id}:${A.organisationId}`, origin: 'migration' }]);
  });
});

describe('the legacy removal back-fill (task 2.5)', () => {
  it('keeps what a legacy delete row states and no more: an unnamed category list stays unknown, a named one is kept', async () => {
    const result = await withRollback(owner, async (tx) => {
      const user = await addMember(tx as never, A, UserRole.standard_user, { grants: [] });
      const row = (diff: object) => tx.auditLog.create({ data: { action: 'delete', entity: 'subsidiary_access', entityId: user.id, organisationId: A.organisationId, userId: A.users.masterkey.id, diff } });
      const bare = await row({ subsidiaryId: A.subsidiaryId, role: 'standard_user' });
      const listed = await row({ subsidiaryId: A.otherSubsidiaryId, kind: 'assigned', role: 'standard_user', categories: ['Fuel', 'Electricity'] });
      const removalBackfill = backfillStatements()[1];
      await tx.$executeRawUnsafe(removalBackfill);
      await tx.$executeRawUnsafe(removalBackfill); // a repeat adds nothing
      return tx.membershipAccessRemoval.findMany({
        where: { profileId: user.id }, orderBy: { subsidiaryId: 'asc' },
        select: { auditLogId: true, kind: true, role: true, categories: true, categoriesKnown: true, source: true, removedBy: true },
      }).then((rows) => ({ rows, bare: bare.id, listed: listed.id }));
    });
    const byRow = Object.fromEntries(result.rows.map((r) => [r.auditLogId, r]));
    expect(result.rows).toHaveLength(2);
    expect(byRow[result.bare]).toEqual({ auditLogId: result.bare, kind: null, role: 'standard_user', categories: [], categoriesKnown: false, source: 'audit_backfill', removedBy: A.users.masterkey.id });
    expect(byRow[result.listed]).toEqual({ auditLogId: result.listed, kind: 'assigned', role: 'standard_user', categories: ['Electricity', 'Fuel'], categoriesKnown: true, source: 'audit_backfill', removedBy: A.users.masterkey.id });
  });
});

describe('notice receipts (task 2.7)', () => {
  it('a second acceptance of the same kind and version is the same receipt', async () => {
    const data = { profileId: A.users.masterkey.id, kind: 'kvkk_registration', textVersion: 'placeholder-1', language: 'tr' };
    await owner.consent.create({ data });
    await expect(owner.consent.create({ data })).rejects.toMatchObject({ code: 'P2002' });
    await owner.consent.create({ data: { ...data, textVersion: 'v1' } });
    expect(await owner.consent.count({ where: { profileId: A.users.masterkey.id } })).toBe(2);
  });
});

describe('review assignments of each submission attempt (tasks 3.1, 3.2)', () => {
  beforeEach(() => declareEntryCategories(owner, A, [2025, 2026], ['Electricity', 'Mobile Combustion']));
  const s = () => lifecycleServices(runtime);
  const assignments = (where: Prisma.ReviewAssignmentWhereInput) =>
    owner.reviewAssignment.findMany({ where, orderBy: { submissionCount: 'asc' }, select: { subject: true, queue: true, reason: true, submissionCount: true, packageAssignmentId: true, subsidiaryId: true, organisationId: true } });

  async function submittedBy(author: RequestUser, data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {}) {
    const record = await createRecord(runtime, A, { createdBy: author.id, ...data }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    return { record, submitted: await s().records.submit(author, record.id) };
  }

  it('accepts a distinct same-organisation receiver only on a company queue', async () => {
    const record = await createRecord(runtime, A, { subsidiaryId: A.otherSubsidiaryId, createdBy: A.users.standardUser.id });
    const attempt = {
      organisationId: A.organisationId, subsidiaryId: A.otherSubsidiaryId, subject: 'record',
      activityRecordId: record.id, submissionCount: 1, submittedBy: A.users.standardUser.id,
      submittedAt: new Date(), queue: 'company_super_admins', reason: 'company_super_admin',
    };
    await expect(runtime.reviewAssignment.create({ data: {
      ...attempt, receivingSubsidiaryId: B.subsidiaryId,
    } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(runtime.reviewAssignment.create({ data: {
      ...attempt, receivingSubsidiaryId: A.subsidiaryId,
      queue: 'organisation_masterkeys', reason: 'no_active_company_super_admin',
    } })).rejects.toThrow(/review_assignments_receiver_queue_check/);
    const stored = await runtime.reviewAssignment.create({ data: {
      ...attempt, receivingSubsidiaryId: A.subsidiaryId,
    } });
    expect(stored).toMatchObject({ subsidiaryId: A.otherSubsidiaryId, receivingSubsidiaryId: A.subsidiaryId });
  });

  it("routes a standard user's record to its company's super_admins and a masterkey's to the masterkeys", async () => {
    const { record: own } = await submittedBy(A.users.standardUser);
    expect((await s().records.get(A.users.masterkey, own.id)).routing).toMatchObject({ assignment: { receivingSubsidiaryId: A.subsidiaryId } });
    expect(await assignments({ activityRecordId: own.id })).toEqual([{
      subject: 'record', queue: 'company_super_admins', reason: 'company_super_admin', submissionCount: 1, packageAssignmentId: null,
      subsidiaryId: A.subsidiaryId, organisationId: A.organisationId,
    }]);
    const { record: mk } = await submittedBy(A.users.masterkey, { periodValue: 'February' });
    expect(await assignments({ activityRecordId: mk.id })).toMatchObject([{ queue: 'organisation_masterkeys', reason: 'author_is_organisation_reviewer' }]);
  });

  it('a later role change leaves the stored attempt as it was; a resubmission gets its own; the first stays', async () => {
    const { record, submitted } = await submittedBy(A.users.standardUser);
    // The company's super_admin leaves: the stored queue does not move.
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: A.users.superAdmin.id } });
    expect(await assignments({ activityRecordId: record.id })).toMatchObject([{ queue: 'company_super_admins', submissionCount: 1 }]);
    // The former reviewer, its row gone, cannot use the stored queue to decide.
    await expect(s().records.approve(A.users.superAdmin, record.id, submitted.submittedAt)).rejects.toThrow();
    // A masterkey decides the now unstaffed company's record and returns it.
    await s().records.reject(A.users.masterkey, record.id, 'Please recheck', submitted.submittedAt);
    await s().records.submit(A.users.standardUser, record.id);
    expect(await assignments({ activityRecordId: record.id })).toMatchObject([
      { queue: 'company_super_admins', submissionCount: 1 },
      { queue: 'organisation_masterkeys', reason: 'no_active_company_super_admin', submissionCount: 2 },
    ]);
  });

  it('a submit whose audit fails rolls its assignment back with it', async () => {
    const record = await createRecord(runtime, A, { createdBy: A.users.standardUser.id }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    await expect(lifecycleServices(failingAuditClient(runtime)).records.submit(A.users.standardUser, record.id)).rejects.toThrow();
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: record.id } })).toBe(0);
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: record.id } })).status).toBe(ActivityRecordStatus.draft);
  });

  it('two submits at once store one attempt', async () => {
    const record = await createRecord(runtime, A, { createdBy: A.users.standardUser.id }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    await Promise.allSettled([s().records.submit(A.users.standardUser, record.id), s().records.submit(A.users.standardUser, record.id)]);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: record.id } })).toBe(1);
  });

  /** A's formed package (one on-road diesel record, by A's masterkey), with its evidence, and the batch service. */
  async function formedPackage() {
    await owner.subsidiary.update({ where: { id: A.subsidiaryId }, data: { geographyCode: 'TR' } });
    const { batchId, recordId } = await formedBatchRecord(owner, A);
    await attachEvidence(runtime, A, [recordId]);
    const { FuelBatchesService } = await import('../../src/fuel-batches/fuel-batches.service');
    const services = lifecycleServices(runtime);
    const batches = new FuelBatchesService(runtime, new AuditService(runtime), services.records, services.evidence);
    const author = { ...A.users.masterkey, accessibleSubsidiaryIds: await companiesOf(A) };
    return { batchId, recordId, batches, author, FuelBatchesService };
  }

  it("a package and its records share one attempt's routing: the records point at the package's row", async () => {
    const { batchId, recordId, batches, author } = await formedPackage();
    await batches.submit(author, batchId, undefined);
    expect((await batches.detail(author, batchId)).routing).toMatchObject({ assignment: { receivingSubsidiaryId: null } });
    expect((await s().records.get(author, recordId)).routing).toMatchObject({ assignment: { receivingSubsidiaryId: null } });
    const [pkg] = await assignments({ fuelBatchId: batchId });
    expect(pkg).toMatchObject({ subject: 'package', queue: 'organisation_masterkeys', reason: 'author_is_organisation_reviewer', submissionCount: 1 });
    const recs = await owner.reviewAssignment.findMany({ where: { activityRecordId: recordId } });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ subject: 'record', queue: pkg.queue, subsidiaryId: A.subsidiaryId, packageAssignmentId: expect.any(String) });
    expect((await owner.reviewAssignment.findUniqueOrThrow({ where: { id: recs[0].packageAssignmentId! } })).fuelBatchId).toBe(batchId);
  });

  it('a package submit that fails leaves no assignment, for the package or its records', async () => {
    const { batchId, recordId, author, FuelBatchesService } = await formedPackage();
    const failing = failingAuditClient(runtime);
    const services = lifecycleServices(failing);
    await expect(new FuelBatchesService(failing, new AuditService(failing), services.records, services.evidence).submit(author, batchId, undefined)).rejects.toThrow();
    expect(await owner.reviewAssignment.count({ where: { OR: [{ fuelBatchId: batchId }, { activityRecordId: recordId }] } })).toBe(0);
  });

  it('two package submits at once store one attempt; a return and a resubmission store the second', async () => {
    const { batchId, recordId, batches, author } = await formedPackage();
    await Promise.allSettled([batches.submit(author, batchId, undefined), batches.submit(author, batchId, undefined)]);
    expect(await owner.reviewAssignment.count({ where: { fuelBatchId: batchId } })).toBe(1);
    const batch = await owner.fuelBatch.findUniqueOrThrow({ where: { id: batchId } });
    const colleague = { ...(await addMember(owner, A, UserRole.masterkey)), accessibleSubsidiaryIds: await companiesOf(A) };
    await batches.reject(colleague, batchId, 'Wrong month', batch.submittedAt!.toISOString());
    await batches.submit(author, batchId, undefined);
    expect((await assignments({ fuelBatchId: batchId })).map((a) => a.submissionCount)).toEqual([1, 2]);
    const recs = await owner.reviewAssignment.findMany({ where: { activityRecordId: recordId }, orderBy: { submissionCount: 'asc' } });
    expect(recs.map((r) => r.submissionCount)).toEqual([1, 2]);
    expect(new Set(recs.map((r) => r.packageAssignmentId)).size).toBe(2);
  });

  it('a legacy pending item has no assignment and is still decided on today\'s path', async () => {
    await loadTrReleases();
    await owner.subsidiary.update({ where: { id: A.subsidiaryId }, data: { geographyCode: 'TR' } });
    const record = await createRecord(owner, A, {
      createdBy: A.users.standardUser.id, status: ActivityRecordStatus.submitted, submittedAt: new Date(), submissionCount: 1,
    }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: record.id } })).toBe(0);
    const stored = await owner.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    const approved = await s().records.approve(A.users.superAdmin, record.id, stored.submittedAt?.toISOString() ?? null);
    expect(approved.status).toBe(ActivityRecordStatus.approved);
  });

  it('the runtime role inserts an assignment and never changes one', async () => {
    const { record } = await submittedBy(A.users.standardUser);
    await expect(runtime.$executeRaw`UPDATE review_assignments SET queue = 'organisation_masterkeys' WHERE activity_record_id = ${record.id}::uuid`).rejects.toThrow(/permission denied/);
    await expect(runtime.$executeRaw`DELETE FROM review_assignments WHERE activity_record_id = ${record.id}::uuid`).rejects.toThrow(/permission denied/);
  });
});

describe('the current boundary declaration (task 4.1)', () => {
  const declaration = (tenant: Tenant, year: number) => owner.boundaryDeclaration.findUnique({
    where: { organisationId_reportingYear: { organisationId: tenant.organisationId, reportingYear: year } },
    include: { cells: { orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }] }, sources: true, entities: true, policies: true },
  });

  it('retains its migrated source when an archived version is read and refuses the old app writer', async () => {
    const location = await owner.location.create({ data: { subsidiaryId: A.subsidiaryId, name: 'Archive meter', geographyCode: 'UK' } });
    const v1 = await createBoundary(owner, A, { locationId: location.id, reportingYear: 2075, frozen: true });
    await inheritDeclaration(owner, A.organisationId, 2075);
    const before = await declaration(A, 2075);
    expect(before).toMatchObject({ sourceBoundaryId: v1.boundaryId, sourceVersion: 1, sourceDecision: 'unconfirmed' });
    expect(before!.sources).toMatchObject([{ sourceKey: v1.sourceId }]);
    const legacy = new InventoryBoundariesService(runtime, new AuditService(runtime));
    await expect(legacy.create(A.users.masterkey, { reportingYear: 2075 })).rejects.toThrow(/TA034/);
    expect(await declaration(A, 2075)).toEqual(before);
    expect(await declaration(A, 2076)).toBeNull();
    expect(await declaration(B, 2075)).toBeNull();
  });

  it('the runtime role cannot delete the declaration', async () => {
    await expect(runtime.$executeRaw`DELETE FROM boundary_declarations WHERE organisation_id = ${A.organisationId}::uuid`).rejects.toThrow(/permission denied/);
  });
});

describe('closure and retirement storage (tasks 4.3, 4.4)', () => {
  it("refuses an exclusion naming another organisation's company, and a company scope without its company", async () => {
    const orgKey = `${A.organisationId}:2025:organisation`;
    const closure = await owner.reportingYearClosure.create({ data: { organisationId: A.organisationId, reportingYear: 2025, scope: 'organisation', closedBy: A.users.masterkey.id, openKey: orgKey } });
    // One closure in force per year and scope.
    await expect(owner.reportingYearClosure.create({ data: { organisationId: A.organisationId, reportingYear: 2025, scope: 'organisation', closedBy: A.users.masterkey.id, openKey: orgKey } }))
      .rejects.toMatchObject({ code: 'P2002' });
    await expect(owner.reportingYearClosure.create({ data: { organisationId: A.organisationId, reportingYear: 2025, scope: 'organisation', closedBy: A.users.masterkey.id } }))
      .rejects.toThrow(/reporting_year_closures_open_check/);
    await expect(owner.reportingYearClosureExclusion.create({ data: {
      closureId: closure.id, organisationId: A.organisationId, subsidiaryId: B.subsidiaryId, category: 'Refrigerants', reason: 'No equipment',
    } })).rejects.toThrow(/recorded together|outside_scope|foreign key/);
    await expect(owner.reportingYearClosure.create({ data: { organisationId: A.organisationId, reportingYear: 2025, scope: 'company', closedBy: A.users.masterkey.id, openKey: `${A.organisationId}:2025:organisation` } }))
      .rejects.toThrow(/reporting_year_closures_(scope|open)_check/);
    // A reopening states its reason, and frees the year's key for a new closure.
    await expect(owner.reportingYearClosure.update({ where: { id: closure.id }, data: { reopenedAt: new Date(), reopenedBy: A.users.masterkey.id, openKey: null } }))
      .rejects.toThrow(/reporting_year_closures_reopen_check/);
    await owner.reportingYearClosure.update({ where: { id: closure.id }, data: { reopenedAt: new Date(), reopenedBy: A.users.masterkey.id, reopenReason: 'A late invoice', openKey: null } });
    await owner.reportingYearClosure.create({ data: { organisationId: A.organisationId, reportingYear: 2025, scope: 'organisation', closedBy: A.users.masterkey.id, openKey: orgKey } });
  });

  it("a company's closure excludes that company only, and a closure's scope never changes", async () => {
    const closure = await owner.reportingYearClosure.create({ data: {
      organisationId: A.organisationId, reportingYear: 2024, scope: 'company', subsidiaryId: A.subsidiaryId, closedBy: A.users.masterkey.id,
      openKey: `${A.organisationId}:2024:${A.subsidiaryId}`,
    } });
    const exclusion = (subsidiaryId: string) => owner.reportingYearClosureExclusion.create({ data: {
      closureId: closure.id, organisationId: A.organisationId, subsidiaryId, category: 'Refrigerants', reason: 'No cooling equipment',
    } });
    await expect(exclusion(A.subsidiaryId)).rejects.toThrow(/recorded together/);
    await expect(exclusion(A.otherSubsidiaryId)).rejects.toThrow(/recorded together|outside_scope/);
    await expect(owner.reportingYearClosure.update({ where: { id: closure.id }, data: { subsidiaryId: A.otherSubsidiaryId, openKey: `${A.organisationId}:2024:${A.otherSubsidiaryId}` } }))
      .rejects.toThrow(/closure_scope_fixed|only be updated once/);
  });

  it('an exact annual lock is not a closure of its year', async () => {
    await owner.periodLock.create({ data: { subsidiaryId: A.subsidiaryId, reportingYear: 2074, reportingPeriod: 'annual', periodValue: 'Annual', lockedBy: A.users.masterkey.id } });
    expect(await owner.reportingYearClosure.count({ where: { organisationId: A.organisationId } })).toBe(0);
  });

  it('a retirement names its time before its actor, and a closure requires its annual key', async () => {
    const location = await owner.location.create({ data: { subsidiaryId: A.subsidiaryId, name: 'Int-test retire', geographyCode: 'UK' } });
    await expect(owner.location.update({ where: { id: location.id }, data: { retiredBy: A.users.masterkey.id } })).rejects.toThrow(/locations_retired_check/);
    await expect(runtime.$executeRaw`INSERT INTO reporting_year_closures (organisation_id, reporting_year, scope, closed_by)
      VALUES (${A.organisationId}::uuid, 2025, 'organisation', ${A.users.masterkey.id}::uuid)`).rejects.toThrow(/reporting_year_closures_open_check/);
  });
});
