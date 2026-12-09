/**
 * The owner's review of phase3 (2026-12-01), on the real database and, where
 * the guard decides, through the REAL API on the runtime role:
 *
 *  - P1: a super_admin whose last company role was withdrawn holds no
 *    administrative power — the users list and an invitation with no company
 *    are refused, nothing written.
 *  - P2: the users list tells the role held in the reader's companies (a
 *    super_admin's) or in the selected company (a masterkey's), never the role
 *    derived from rows the reader is not shown, and shows only those rows.
 *  - P2: a saved choice's correction or deletion is judged — authority and the
 *    audit's "before" — on the row as it stands under its lock, not on a read
 *    another manager's change has overtaken.
 */
import { declareReporterBoundary, reviewedGrant } from './reporter-grant-fixture';
import { randomUUID } from 'node:crypto';
import { Prisma, UserRole } from '@tonyai/db';
import type { UserSummaryDTO } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { BulkMappingsService } from '../../src/bulk-uploads/bulk-mappings.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { addMember, connect, connectOwner, createTenant, deferred, type Tenant } from './db';
import { startHttpApp, type HttpApp } from './http-app';

let http: HttpApp;
let owner: PrismaService;
let runtime: PrismaService;
let tenant: Tenant;
/** Addresses an invitation under test may have created, removed after each test. */
const invited: string[] = [];

beforeAll(async () => {
  http = await startHttpApp();
  owner = connectOwner(2);
  runtime = connect();
});

afterAll(async () => {
  await http?.close();
  await owner?.$disconnect();
  await runtime?.$disconnect();
});

beforeEach(async () => {
  tenant = await createTenant('UK', { siblingCompanies: true });
});

afterEach(async () => {
  // An invitation the old code let through: its account goes before the tenant.
  const strays = await owner.profile.findMany({ where: { email: { in: invited.splice(0) } }, select: { id: true } });
  if (strays.length) {
    const ids = strays.map((p) => p.id);
    await owner.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await owner.invitation.deleteMany({ where: { profileId: { in: ids } } });
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: { in: ids } } });
    await owner.profile.deleteMany({ where: { id: { in: ids } } });
  }
  await tenant?.cleanup();
});

const accessAdmin = (client: PrismaService) => new AccessAdminService(client, new AuditService(client));

describe('P1: a company role with no company row holds no power', () => {
  it("a super_admin whose last company role was withdrawn acts as a standard user with no company: the users list and an invitation with no company are refused, nothing written", async () => {
    const sa = tenant.users.superAdmin.id;
    // Allowed before: its one company.
    expect((await http.call(sa, 'GET', '/users')).status).toBe(200);
    await accessAdmin(runtime).replaceSubsidiaryAccess(tenant.users.masterkey, sa, []);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: sa } })).toBe(0);

    const me = await http.call(sa, 'GET', '/me');
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], memberships: [], selectedMembership: null });

    expect((await http.call(sa, 'GET', '/users')).status).toBe(403);
    const email = `int-noadmin-${randomUUID().slice(0, 8)}@tonyai.test`;
    invited.push(email);
    const invite = await http.call(sa, 'POST', '/users/invitations', { email, fullName: 'Int no admin', role: 'standard_user', language: 'en', access: [] });
    expect(invite.status).toBe(403);
    expect(await owner.profile.count({ where: { email } })).toBe(0);
    expect(await owner.auditLog.count({ where: { userId: sa, action: 'invite' } })).toBe(0);
  });
});

describe('P2: the users list tells the role held where the reader looks', () => {
  /** A child company of the tenant's first company: one a masterkey's picker offers. */
  async function childCompany(): Promise<string> {
    const row = await owner.subsidiary.create({
      data: { organisationId: tenant.organisationId, parentId: tenant.subsidiaryId, nodeType: 'child_company', legalName: `Int-test child ${randomUUID().slice(0, 8)}`, geographyCode: 'UK' },
      select: { id: true },
    });
    return row.id;
  }
  /** A person who is a super_admin in `elsewhere` and a standard user (Electricity) in the tenant's first company. */
  async function twoRoles(elsewhere: string): Promise<string> {
    const person = await addMember(owner, tenant, UserRole.super_admin, { grants: [elsewhere] });
    await owner.userSubsidiaryAccess.create({
      data: { userId: person.id, subsidiaryId: tenant.subsidiaryId, organisationId: tenant.organisationId, role: UserRole.standard_user, categories: ['Electricity'] },
    });
    return person.id;
  }
  const listed = async (reader: string, id: string, membership?: string): Promise<UserSummaryDTO> => {
    const res = await http.call(reader, 'GET', '/users?limit=100', undefined, membership);
    expect(res.status).toBe(200);
    const found = (res.json.items as UserSummaryDTO[]).find((u) => u.id === id);
    expect(found).toBeDefined();
    return found!;
  };

  it("a super_admin of A reading a person who is a standard user in A and a super_admin in B is told standard_user, with A's row alone", async () => {
    const person = await twoRoles(tenant.otherSubsidiaryId);
    const seen = await listed(tenant.users.superAdmin.id, person);
    expect(seen.role).toBe('standard_user');
    expect(seen.access).toEqual([{ subsidiaryId: tenant.subsidiaryId, categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }]);
  });

  it("a masterkey with a company selected sees that company's row and role alone; with none, every row and the account's role", async () => {
    const child = await childCompany();
    const person = await twoRoles(child);
    const inChild = await listed(tenant.users.masterkey.id, person, child);
    expect(inChild.role).toBe('super_admin');
    expect(inChild.access).toEqual([{ subsidiaryId: child, categories: [], kind: 'assigned', role: 'super_admin' }]);
    const whole = await listed(tenant.users.masterkey.id, person);
    expect(whole.role).toBe('super_admin');
    expect(whole.access.map((g) => g.subsidiaryId).sort()).toEqual([tenant.subsidiaryId, child].sort());
  });

  it("a masterkey with a company selected saving that company's row keeps the person's row elsewhere", async () => {
    const child = await childCompany();
    const person = await twoRoles(child);
    const res = await http.call(tenant.users.masterkey.id, 'PUT', `/users/${person}/access`, { access: [{ subsidiaryId: child, role: 'super_admin', categories: [] }] }, child);
    expect(res.status).toBe(200);
    const rows = await owner.userSubsidiaryAccess.findMany({ where: { userId: person }, select: { subsidiaryId: true, role: true }, orderBy: { subsidiaryId: 'asc' } });
    expect(rows).toEqual([{ subsidiaryId: tenant.subsidiaryId, role: 'standard_user' }, { subsidiaryId: child, role: 'super_admin' }].sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId)));
  });

  // Second owner review of phase3 (P2): the editor opened in one company
  // writes that company alone. A body naming another — a company the person
  // holds a role in, or a new one — is refused 404 `subsidiary_not_found`
  // through the real API, and nothing is written.
  it.each([
    ['a company the person holds another role in', (child: string) => [
      { subsidiaryId: child, role: 'super_admin', categories: [] },
      { subsidiaryId: tenant.subsidiaryId, role: 'super_admin', categories: [] },
    ]],
    ['a new company', (child: string) => [
      { subsidiaryId: child, role: 'super_admin', categories: [] },
      { subsidiaryId: tenant.otherSubsidiaryId, role: 'standard_user', categories: ['Electricity'] },
    ]],
  ])("a masterkey with a company selected naming %s in an access save is refused subsidiary_not_found: nothing written, no audit row", async (_label, body) => {
    const child = await childCompany();
    const person = await twoRoles(child);
    const rowsNow = () => owner.userSubsidiaryAccess.findMany({ where: { userId: person }, select: { subsidiaryId: true, role: true, categories: true, kind: true }, orderBy: { subsidiaryId: 'asc' } });
    const before = await rowsNow();
    const res = await http.call(tenant.users.masterkey.id, 'PUT', `/users/${person}/access`, { access: body(child) }, child);
    expect(res.status).toBe(404);
    expect(res.json).toMatchObject({ code: 'subsidiary_not_found' });
    expect(await rowsNow()).toEqual(before);
    expect(await owner.auditLog.count({ where: { entityId: person, userId: tenant.users.masterkey.id } })).toBe(0);
  });
});

/**
 * A client that lets the FIRST `bulkMapping.findFirst` run, then holds its
 * answer until `release()`: the service's read outside its transaction is
 * taken, and nothing after it has run.
 */
function holdAfterFirstMappingRead(base: PrismaService) {
  const arrived = deferred();
  const gate = deferred();
  let armed = true;
  const client = base.$extends({
    query: {
      bulkMapping: {
        async findFirst({ args, query }) {
          const answer = await query(args);
          if (armed) {
            armed = false;
            arrived.resolve();
            await gate.promise;
          }
          return answer;
        },
      },
    },
  }) as unknown as PrismaService;
  return { client, reached: () => arrived.promise, release: () => gate.resolve() };
}

describe('P2: a saved choice is corrected or deleted on the row as it stands', () => {
  const MC = 'Mobile Combustion';
  const mappings = (client: PrismaService) => new BulkMappingsService(client, new AuditService(client));
  /** A central reporter of the tenant's first company (Mobile Combustion), as the guard builds it. */
  async function reporter(): Promise<RequestUser> {
    const person = await addMember(owner, tenant, UserRole.standard_user);
    await owner.userSubsidiaryAccess.create({
      data: { userId: person.id, subsidiaryId: tenant.subsidiaryId, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC] },
    });
    return {
      ...person, role: 'standard_user', accessibleSubsidiaryIds: [tenant.subsidiaryId],
      categoryGrants: { [tenant.subsidiaryId]: [MC] }, grantKinds: { [tenant.subsidiaryId]: 'central_reporter' }, membership: { kind: 'central_reporter' },
    };
  }
  /** An entity answer pointing at the tenant's first company. */
  const entityChoice = () => owner.bulkMapping.create({
    data: {
      organisationId: tenant.organisationId, category: MC, kind: 'entity', fieldKey: null, foldedKey: `int depot ${randomUUID().slice(0, 6)}`,
      value: Prisma.DbNull, subsidiaryId: tenant.subsidiaryId, savedBy: tenant.users.masterkey.id,
    },
  });

  it.each(['delete', 'correct'] as const)(
    "a central reporter's %s held after its read, while a masterkey moves the answer out of the grant, is refused record_changed: nothing changed, no audit row",
    async (action) => {
      const user = await reporter();
      const choice = await entityChoice();
      const hold = holdAfterFirstMappingRead(runtime);
      const pending = action === 'delete'
        ? mappings(hold.client).remove(user, choice.id)
        : mappings(hold.client).update(user, choice.id, { outOfScope: true });
      await hold.reached();
      // Another manager moves the answer to a company outside the reporter's grant.
      await mappings(runtime).update(tenant.users.masterkey, choice.id, { entityKey: tenant.otherSubsidiaryId });
      hold.release();
      await expect(pending).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'record_changed' }) });
      expect(await owner.bulkMapping.findUniqueOrThrow({ where: { id: choice.id } })).toMatchObject({ subsidiaryId: tenant.otherSubsidiaryId });
      expect(await owner.auditLog.count({ where: { entityId: choice.id, userId: user.id } })).toBe(0);
    },
  );

  it("a masterkey's deletion overtaken by another's correction is refused record_changed; sent again, its audit row holds the answer it deleted", async () => {
    const choice = await entityChoice();
    const second = await addMember(owner, tenant, UserRole.masterkey);
    const hold = holdAfterFirstMappingRead(runtime);
    const pending = mappings(hold.client).remove(tenant.users.masterkey, choice.id);
    await hold.reached();
    await mappings(runtime).update(second, choice.id, { entityKey: tenant.otherSubsidiaryId });
    hold.release();
    await expect(pending).rejects.toMatchObject({ status: 409 });
    await mappings(runtime).remove(tenant.users.masterkey, choice.id);
    const [row] = await owner.auditLog.findMany({ where: { entityId: choice.id, userId: tenant.users.masterkey.id, action: 'delete' } });
    expect(row?.diff).toMatchObject({ before: { subsidiaryId: tenant.otherSubsidiaryId } });
  });

  // Second owner review of phase3 (P2): the ACTING reporter's authority is
  // judged inside the transaction too, on its profile and grant as they stand
  // — not on the scope the request was authenticated with.
  const withdrawals: [string, (user: RequestUser) => Promise<void>][] = [
    ['its grant withdrawn whole', async (user) => {
      await accessAdmin(runtime).setCentralReporterGrant(tenant.users.masterkey, user.id, { subsidiaryIds: [], categories: [], role: 'standard_user' });
    }],
    ['the bulk category taken off its grant', async (user) => {
      await declareReporterBoundary(runtime, tenant.users.masterkey, [{ subsidiaryId: tenant.subsidiaryId, categories: ['Electricity'] }]);
      await accessAdmin(runtime).setCentralReporterGrant(tenant.users.masterkey, user.id, reviewedGrant(tenant.subsidiaryId, ['Electricity']));
    }],
    ["the answer's company taken off its grant", async (user) => {
      await declareReporterBoundary(runtime, tenant.users.masterkey, [{ subsidiaryId: tenant.otherSubsidiaryId, categories: [MC] }]);
      await accessAdmin(runtime).setCentralReporterGrant(tenant.users.masterkey, user.id, reviewedGrant(tenant.otherSubsidiaryId, [MC]));
    }],
  ];
  for (const action of ['delete', 'correct'] as const) {
    it.each(withdrawals)(
      `a central reporter's ${action} held after its read, with %s meanwhile, is refused: nothing changed, no audit row`,
      async (_label, withdraw) => {
        const user = await reporter();
        const choice = await entityChoice();
        const hold = holdAfterFirstMappingRead(runtime);
        const pending = action === 'delete'
          ? mappings(hold.client).remove(user, choice.id)
          : mappings(hold.client).update(user, choice.id, { outOfScope: true });
        await hold.reached();
        await withdraw(user);
        hold.release();
        await expect(pending).rejects.toMatchObject({ status: 403 });
        expect(await owner.bulkMapping.findUniqueOrThrow({ where: { id: choice.id } })).toMatchObject({ subsidiaryId: tenant.subsidiaryId, value: null, updatedAt: null });
        expect(await owner.auditLog.count({ where: { entityId: choice.id } })).toBe(0);
      },
    );
  }

  it("a masterkey demoted after its read corrects nothing", async () => {
    const choice = await entityChoice();
    const second = await addMember(owner, tenant, UserRole.masterkey);
    const hold = holdAfterFirstMappingRead(runtime);
    const pending = mappings(hold.client).update(second, choice.id, { outOfScope: true });
    await hold.reached();
    await accessAdmin(runtime).setRole(tenant.users.masterkey, second.id, 'auditor');
    hold.release();
    await expect(pending).rejects.toMatchObject({ status: 403 });
    expect(await owner.bulkMapping.findUniqueOrThrow({ where: { id: choice.id } })).toMatchObject({ subsidiaryId: tenant.subsidiaryId, updatedAt: null });
    expect(await owner.auditLog.count({ where: { entityId: choice.id } })).toBe(0);
  });
});
