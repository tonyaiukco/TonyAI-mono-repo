/**
 * LP4-10, change 01 (company selection): a super admin assigned to company A
 * works in a company below it. Every request names the selected company, and
 * the authority is the stored row at A — the authority root. Proven through
 * the real API on the runtime role:
 *
 *  - the selected company is the scope: B under A writes, reads, exports and
 *    administers B's branch, never A itself, B's sibling or an outside company;
 *  - records routed to A are decided from B, and the queue, its count and the
 *    decision agree;
 *  - hidden inherited companies are kept by the API and omitted by a direct
 *    client;
 *  - an assignment withdrawn, B moved out of A, or the target moved out of B
 *    while a write waits refuses that write and leaves nothing behind.
 *
 * The tree: Holding > { A > { B > D, C }, Outside }.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, UserRole } from '@tonyai/db';
import { HttpException, type ExecutionContext, type Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { INHERITED_COMPANIES_HEADER, MEMBERSHIP_HEADER, holdsRecords } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityRecordsService } from '../../src/activity-records/activity-records.service';
import { AuthController } from '../../src/auth/auth.controller';
import { SupabaseAuthGuard, readAccess } from '../../src/auth/auth.guard';
import type { RequestUser } from '../../src/auth/auth.types';
import { readAuthoritySnapshot } from '../../src/auth/company-authority';
import type { PreferencesService } from '../../src/auth/preferences.service';
import { errorCodeOf } from '../../src/common/api-error';
import { tenantAdminLockKey } from '../../src/auth/access-admin.service';
import { EmissionsService } from '../../src/emissions/emissions.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { ReportsService } from '../../src/reports/reports.service';
import type { StorageService } from '../../src/storage/storage.service';
import { SubsidiariesService } from '../../src/subsidiaries/subsidiaries.service';
import { addMember, attachEvidence, backendPid, connect, connectOwner, createRecord, createTenant, pausing, type Tenant } from './db';
import { declareEntryCategories } from './entry-declaration-fixture';
import { startHttpApp, type Answer, type HttpApp } from './http-app';
import { localStorage, removeTenantObjects } from './storage';
import { loadTrReleases } from './tr-releases';

const PDF = { bytes: Buffer.from('%PDF-1.4\n% synthetic evidence for the int suite\n'), name: 'invoice.pdf', type: 'application/pdf' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

let http: HttpApp;
let owner: PrismaService;
/** One session, so the barrier names the backend a waiting request is behind. */
let blocker: PrismaService;
let storage: StorageService;
let tenant: Tenant;
let A: string;
let B: string;
let C: string;
let D: string;
let outside: string;
/** The super admin assigned to A alone. */
let admin: RequestUser;
/** A standard user of B. */
let reporter: RequestUser;
const invited: string[] = [];
const others: Tenant[] = [];

beforeAll(async () => {
  // Approvals need published factors: the tenant is in Türkiye.
  await loadTrReleases();
  http = await startHttpApp();
  owner = connectOwner(3);
  blocker = connectOwner(1);
  storage = localStorage();
}, 120_000);

afterAll(async () => {
  await http?.close();
  await Promise.all([owner?.$disconnect(), blocker?.$disconnect()]);
});

const child = async (parentId: string, legalName: string) =>
  (await owner.subsidiary.create({
    data: { organisationId: tenant.organisationId, parentId, nodeType: 'child_company', legalName, tradingName: legalName, geographyCode: 'TR' },
    select: { id: true },
  })).id;

beforeEach(async () => {
  tenant = await createTenant('TR', { siblingCompanies: true });
  A = tenant.subsidiaryId;
  outside = tenant.otherSubsidiaryId;
  B = await child(A, 'Branch B');
  C = await child(A, 'Branch C');
  D = await child(B, 'Branch D');
  for (const [subsidiaryId, otherSubsidiaryId] of [[A, outside], [B, C], [D, D]] as const) {
    await declareEntryCategories(owner, { ...tenant, subsidiaryId, otherSubsidiaryId }, [2026], ['Electricity']);
  }
  admin = tenant.users.superAdmin;
  reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [B], categories: ['Electricity'] });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const strays = await owner.profile.findMany({ where: { email: { in: invited.splice(0) } }, select: { id: true } });
  if (strays.length) {
    const ids = strays.map((p) => p.id);
    await owner.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: { in: ids } } });
    await owner.profile.deleteMany({ where: { id: { in: ids } } });
  }
  for (const subsidiaryId of [A, B, C, D, outside]) {
    if (subsidiaryId) await removeTenantObjects(owner, storage, { subsidiaryId, organisationId: tenant.organisationId });
  }
  for (const t of [tenant, ...others.splice(0)]) await t?.cleanup();
}, 60_000);

// ── Helpers ─────────────────────────────────────────────────────────────────

const ok = (answer: Answer, status?: number): any => {
  if (status === undefined ? answer.status >= 300 : answer.status !== status) {
    throw new Error(`expected ${status ?? '2xx'}, got ${answer.status}: ${answer.text}`);
  }
  return answer.json;
};
/** A request as the super admin with `selected` chosen. */
const as = (selected: string | undefined, method: string, path: string, body?: unknown) => http.call(admin.id, method, path, body, selected);
const refusal = (answer: Answer) => [answer.status, answer.json?.code];

let month = 0;
const entry = (subsidiaryId: string, extra: object = {}) => ({
  subsidiaryId, locationId: null, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: MONTHS[month++ % 12],
  category: 'Electricity', activityType: null, activityValue: 100, activityUnit: 'kWh', varianceReason: null, input: null, ...extra,
});
/** A draft of `author` in `subsidiaryId`, written through the API. */
const draftOf = async (author: string, subsidiaryId: string, membership: string) =>
  ok(await http.call(author, 'POST', '/activity-records', entry(subsidiaryId), membership), 201);
/** A record of the reporter, or of `author`, submitted with its evidence. */
async function submitted(subsidiaryId = B, author = reporter.id, membership = subsidiaryId) {
  const record = await draftOf(author, subsidiaryId, membership);
  await attachEvidence(owner, { ...tenant, subsidiaryId }, [record.id]);
  return ok(await http.call(author, 'POST', `/activity-records/${record.id}/submit`, undefined, membership));
}
/** Everything a refused write must leave as it was. */
async function state() {
  const where = { organisationId: tenant.organisationId };
  return {
    audit: await owner.auditLog.count({ where }),
    records: await owner.activityRecord.findMany({ where: { subsidiary: where }, orderBy: { id: 'asc' }, select: { id: true, status: true, activityValue: true, updatedAt: true } }),
    links: await owner.activityRecordEvidence.count({ where: { subsidiaryId: { in: [A, B, C, D, outside] } } }),
    companies: await owner.subsidiary.count({ where }),
    locations: await owner.location.findMany({ where: { subsidiary: where }, orderBy: { id: 'asc' }, select: { id: true, name: true, city: true } }),
    access: await owner.userSubsidiaryAccess.findMany({ where: { ...where, userId: { not: admin.id } }, orderBy: [{ userId: 'asc' }, { subsidiaryId: 'asc' }], select: { userId: true, subsidiaryId: true, role: true, categories: true } }),
    members: await owner.organisationMembership.count({ where }),
    cells: await owner.boundaryDeclarationCell.findMany({ where, orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }], select: { subsidiaryId: true, category: true, applicability: true } }),
  };
}
const invitation = (subsidiaryId: string) => {
  const email = `int-inherited-${randomUUID().slice(0, 8)}@tonyai.test`;
  invited.push(email);
  return { email, fullName: 'Invited reporter', role: 'standard_user', language: 'en', access: [{ subsidiaryId, role: 'standard_user', categories: ['Electricity'] }] };
};
const newCompany = (parentId: string) => ({
  parentId, nodeType: 'child_company', legalName: `Created ${randomUUID().slice(0, 8)}`, tradingName: 'Created', geographyCode: 'UK', sector: 'Services',
});
const move = (id: string, parentId: string, db: Pick<PrismaService, 'subsidiary'> = owner) => db.subsidiary.update({ where: { id }, data: { parentId } });

// ── The selection ───────────────────────────────────────────────────────────

/** `GET /me` as the current web asks it: with the inherited companies. */
const meOf = (userId: string, selected?: string) =>
  http.call(userId, 'GET', '/me', undefined, selected, undefined, { [INHERITED_COMPANIES_HEADER]: 'true' });
const companiesOf = (me: any): string[] => me.memberships.map((t: any) => t.subsidiaryId);

describe('GET /me and the selected company', () => {
  it('offers the current branch, follows a company added, moved and closed, and names the authority root', async () => {
    const me = ok(await meOf(admin.id));
    const tiles = (m: any) => m.memberships.map((t: any) => [t.subsidiaryId, t.role, t.authorityRootId]).sort();
    const below = (...ids: string[]) => ids.map((id) => [id, 'super_admin', A]).sort();
    expect(tiles(me)).toEqual(below(A, B, C, D));
    // One assignment: selected without asking, whatever is below it.
    expect([me.selectedMembership, me.selectedAuthorityRoot]).toEqual([A, A]);

    const added = await child(A, 'Added later');
    const inB = ok(await meOf(admin.id, B));
    expect(tiles(inB)).toEqual(below(A, B, C, D, added));
    expect([inB.role, inB.selectedMembership, inB.selectedAuthorityRoot, [...inB.accessibleSubsidiaryIds].sort()]).toEqual(['super_admin', B, A, [B, D].sort()]);

    await move(added, outside);
    expect(tiles(ok(await meOf(admin.id, B)))).toEqual(below(A, B, C, D));
    expect(refusal(await meOf(admin.id, added))).toEqual([404, 'subsidiary_not_found']);
    expect(refusal(await meOf(admin.id, outside))).toEqual([404, 'subsidiary_not_found']);
  });

  it('a web from before the change is offered the stored company and the one it is in, on both account answers', async () => {
    const plain = async (selected?: string) => companiesOf(ok(await as(selected, 'GET', '/me'))).sort();
    expect(await plain()).toEqual([A]);
    expect(await plain(B)).toEqual([A, B].sort());
    expect(companiesOf(ok(await as(B, 'PATCH', '/me/preferences', { language: 'en' }))).sort()).toEqual([A, B].sort());
    const asking = await http.call(admin.id, 'PATCH', '/me/preferences', { language: 'en' }, B, undefined, { [INHERITED_COMPANIES_HEADER]: 'true' });
    expect(companiesOf(ok(asking)).sort()).toEqual([A, B, C, D].sort());
  });

  it('the selection and the record-holding companies of the tree and of the register that are not retired are one set', async () => {
    const add = async (parentId: string, name: string, data: object) =>
      (await owner.subsidiary.create({ data: { organisationId: tenant.organisationId, parentId, nodeType: 'child_company', legalName: name, tradingName: name, geographyCode: 'TR', ...data }, select: { id: true } })).id;
    const { id: holding } = await owner.subsidiary.findFirstOrThrow({ where: { organisationId: tenant.organisationId, nodeType: 'holding' }, select: { id: true } });
    const top = await addMember(owner, tenant, UserRole.super_admin, { grants: [holding] });
    const group = await add(holding, 'Sector group', { nodeType: 'sector_group' });
    const E = await add(group, 'Branch E', { nodeType: 'company' });
    const associate = await add(holding, 'Associate', { nodeType: 'company', control: 'associate' });
    const retired = await add(A, 'Retired', { retiredAt: new Date() });

    const read = (user: string, selected: string, path: string) => http.call(user, 'GET', path, undefined, selected);
    for (const [user, selected, expected] of [
      [top.id, holding, [holding, A, B, C, D, E, outside]], [admin.id, A, [A, B, C, D]], [admin.id, B, [B, D]],
    ] as const) {
      const me = ok(await meOf(user, selected));
      const scope = new Set<string>(me.accessibleSubsidiaryIds);
      const offered = companiesOf(me).filter((id) => scope.has(id)).sort();
      // The tree also carries the organisation, the locations and the companies above for context.
      const controls = new Map((await owner.subsidiary.findMany({ where: { organisationId: tenant.organisationId } })).map((s) => [s.id, s.control]));
      const tree = ok(await read(user, selected, '/company-tree')).nodes
        .filter((n: any) => n.kind === 'company' && n.active && scope.has(n.id) && holdsRecords({ nodeType: n.nodeType, control: controls.get(n.id)! }))
        .map((n: any) => n.id).sort();
      // The register Data Entry reads; its own filter is `entryNodes(entryCompanies(…))`, covered in the web and in e2e/inherited-company.spec.ts.
      const entry = ok(await read(user, selected, '/subsidiaries')).filter((s: any) => holdsRecords(s) && s.retiredAt === null).map((s: any) => s.id).sort();
      expect(offered).toEqual([...expected].sort());
      expect(tree).toEqual(offered);
      expect(entry).toEqual(offered);
    }
    // D-20261230-07: a company marked inactive but not retired shows as
    // inactive in the tree, and is still offered and answered for entry.
    await owner.subsidiary.update({ where: { id: C }, data: { reportingStatus: 'inactive' } });
    expect(ok(await read(top.id, holding, '/company-tree')).nodes.find((n: any) => n.id === C).active).toBe(false);
    expect(companiesOf(ok(await meOf(top.id)))).toContain(C);
    expect(ok(await read(top.id, holding, '/subsidiaries')).find((s: any) => s.id === C)).toMatchObject({ reportingStatus: 'inactive', retiredAt: null });
    const all = companiesOf(ok(await meOf(top.id)));
    for (const id of [group, associate, retired, tenant.organisationId]) expect(all).not.toContain(id);
  });

  it('masterkey and auditor see a new company at once; a standard user and a central reporter inherit nothing', async () => {
    const added = await child(A, 'Added for all');
    for (const user of [tenant.users.masterkey, tenant.users.auditor]) {
      expect(companiesOf(ok(await meOf(user.id)))).toContain(added);
    }
    const central = await addMember(owner, tenant, UserRole.standard_user);
    await owner.userSubsidiaryAccess.create({ data: {
      userId: central.id, organisationId: tenant.organisationId, subsidiaryId: A, kind: 'central_reporter', role: 'standard_user', categories: ['Water'],
    } });
    for (const [user, own] of [[tenant.users.standardUser, [A]], [reporter, [B]], [central, [null]]] as const) {
      expect(companiesOf(ok(await meOf(user.id)))).toEqual(own);
      for (const id of [C, D, added]) expect(refusal(await http.call(user.id, 'GET', '/activity-records', undefined, id))).toEqual([404, 'subsidiary_not_found']);
    }
  });

  /**
   * Codex review, F5. The guard judges a request on the person's rows and the
   * tree; the tree changes, by moves each allowed on its own, between any two
   * of its reads. Whatever the pause, the scope is one the person had at some
   * moment: Y is outside A throughout, and B leaves A before it takes Y in.
   */
  it('never joins an assignment, a path and a scope of different moments', async () => {
    const Y = await child(outside, 'Never under A');
    const reset = async () => { await move(Y, outside); await move(B, A); };
    const change = async () => { await move(B, outside); await move(Y, B); };
    const runtime = connect(1);
    const judge = async (after: number, between: () => Promise<void>) => {
      const paused = pausing(runtime, after, between);
      const access = await readAccess(paused.client, admin, B, { allowUnselected: false })
        .then((a) => [...a.accessibleSubsidiaryIds].sort(), (e: unknown) => errorCodeOf(e));
      return { access, reads: paused.reads() };
    };
    try {
      const { access: whole, reads: count } = await judge(-1, async () => undefined);
      expect(whole).toEqual([B, D].sort());
      for (let after = 0; after <= count; after += 1) {
        const { access } = await judge(after, change);
        expect([[B, D].sort(), 'subsidiary_not_found'], `paused after read ${after}`).toContainEqual(access);
        await reset();
      }
      // The assignment is withdrawn before the first read: the row the request came with opens nothing.
      const { access } = await judge(0, async () => {
        await owner.userSubsidiaryAccess.deleteMany({ where: { userId: admin.id } });
      });
      expect(access).toBe('subsidiary_not_found');
      await owner.userSubsidiaryAccess.create({ data: { userId: admin.id, organisationId: tenant.organisationId, subsidiaryId: A, role: 'super_admin' } });
      // The snapshot itself holds nothing for a person or an organisation that no longer stands.
      const member = { profileId_organisationId: { profileId: admin.id, organisationId: tenant.organisationId } };
      const held = async (userId = admin.id) => (await readAuthoritySnapshot(runtime, userId, tenant.organisationId)).access.map((a) => a.subsidiaryId);
      expect(await held()).toEqual([A]);
      const pending = await addMember(owner, tenant, UserRole.super_admin, { grants: [A], invitation: 'pending' });
      expect(await owner.userSubsidiaryAccess.count({ where: { userId: pending.id } })).toBe(1);
      expect(await held(pending.id), 'not accepted').toEqual([]);
      const now = new Date();
      const account = (disabledAt: Date | null) => owner.profile.update({ where: { id: admin.id }, data: { disabledAt } });
      const organisation = (offboardedAt: Date | null) => owner.organisation.update({ where: { id: tenant.organisationId }, data: { offboardedAt } });
      for (const [name, set] of [['disabled', account], ['offboarded', organisation]] as const) {
        await set(now);
        expect(await held(), name).toEqual([]);
        await set(null);
        expect(await held(), name).toEqual([A]);
      }
      await owner.organisationMembership.update({ where: member, data: { removedAt: now } });
      expect(await owner.userSubsidiaryAccess.count({ where: { userId: admin.id } })).toBe(1);
      expect(await held(), 'removed').toEqual([]);
    } finally {
      await runtime.$disconnect();
    }
  });

  /**
   * Codex review round 2, F17: Y is renamed and moved under A in one step. Its
   * former name was never readable from A, so no answer of `GET /me` holds it —
   * nor when the person is then assigned to the company Y was below before.
   */
  it.each(['moved in', 'moved in before the person is assigned to its former parent'] as const)('never shows a company under the name it had outside the branch: %s', async (kind) => {
    const former = { userId_subsidiaryId_kind: { userId: admin.id, subsidiaryId: outside, kind: 'assigned' } };
    const FORMER = 'Former name outside A';
    const Y = await child(outside, FORMER);
    const runtime = connect(2);
    const answer = async (after: number) => {
      const paused = pausing(runtime, after, async () => {
        await owner.subsidiary.update({ where: { id: Y }, data: { legalName: 'Name under A', tradingName: 'Name under A', parentId: A } });
        if (kind !== 'moved in') await owner.userSubsidiaryAccess.create({ data: { userId: admin.id, organisationId: tenant.organisationId, subsidiaryId: outside, role: 'super_admin' } });
      });
      const me = await new AuthController(paused.client, {} as PreferencesService)
        .me({ ...admin, membership: { kind: 'company', subsidiaryId: A, authorityRootId: A } }, 'true');
      return { reads: paused.reads(), names: me.memberships.map((m) => m.shortName) };
    };
    try {
      const { reads, names } = await answer(-1);
      expect(names).toHaveLength(4);
      for (let after = 0; after <= reads; after += 1) {
        expect((await answer(after)).names, `paused after read ${after}`).not.toContain(FORMER);
        await owner.subsidiary.update({ where: { id: Y }, data: { legalName: FORMER, tradingName: FORMER, parentId: outside } });
        if (kind !== 'moved in') await owner.userSubsidiaryAccess.delete({ where: former });
      }
    } finally {
      await runtime.$disconnect();
    }
  });

  /**
   * Codex review round 2, F18: Electricity is ticked on the person's row and
   * entered by a central reporter, so it is closed for them. The tick is
   * withdrawn, and then the grant. At no moment did they read it.
   */
  it.each(['a standard user', 'a standard user who is a super admin elsewhere'] as const)('%s never reads a category by a tick and a central grant of different moments', async (kind) => {
    const person = await addMember(owner, tenant, UserRole.standard_user, { grants: [B], categories: ['Electricity', 'Water'] });
    if (kind !== 'a standard user') {
      await owner.userSubsidiaryAccess.create({ data: { userId: person.id, organisationId: tenant.organisationId, subsidiaryId: outside, role: 'super_admin' } });
    }
    const central = await addMember(owner, tenant, UserRole.standard_user);
    const grant = { userId_subsidiaryId_kind: { userId: central.id, subsidiaryId: B, kind: 'central_reporter' } };
    await owner.userSubsidiaryAccess.create({ data: {
      userId: central.id, organisationId: tenant.organisationId, subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: ['Electricity'],
    } });
    const row = { userId_subsidiaryId_kind: { userId: person.id, subsidiaryId: B, kind: 'assigned' } };
    const runtime = connect(1);
    const judge = async (after: number) => {
      const paused = pausing(runtime, after, async () => {
        await owner.userSubsidiaryAccess.update({ where: row, data: { categories: ['Water'] } });
        await owner.userSubsidiaryAccess.update({ where: grant, data: { categories: ['Business Travel'] } });
      });
      const access = await readAccess(paused.client, person, B, { allowUnselected: false });
      return { reads: paused.reads(), open: access.categoryGrants?.[B], closed: access.closedCategories };
    };
    try {
      const { reads, open, closed } = await judge(-1);
      expect([open, closed]).toEqual([['Water'], { [B]: ['Electricity'] }]);
      for (let after = 0; after <= reads; after += 1) {
        expect((await judge(after)).open, `paused after read ${after}`).toEqual(['Water']);
        await owner.userSubsidiaryAccess.update({ where: row, data: { categories: ['Electricity', 'Water'] } });
        await owner.userSubsidiaryAccess.update({ where: grant, data: { categories: ['Electricity'] } });
      }
    } finally {
      await runtime.$disconnect();
    }
  });

  // ── Codex review round 3 ──────────────────────────────────────────────────

  /** The guard alone, over `client`: what a request of `userId` under `selected` is given. */
  const guarded = async (client: PrismaService, userId: string, selected?: string): Promise<RequestUser> => {
    const request: { headers: Record<string, string>; user?: RequestUser } = {
      headers: { authorization: `Bearer ${await http.token(userId)}`, ...(selected ? { [MEMBERSHIP_HEADER.toLowerCase()]: selected } : {}) },
    };
    await new SupabaseAuthGuard(new Reflector(), client).canActivate({
      getHandler: () => () => undefined, getClass: () => class {}, switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext);
    return request.user!;
  };
  const lost = {
    'the role is lowered': [
      (id: string) => owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: id, organisationId: tenant.organisationId } }, data: { role: 'standard_user' } }),
      (id: string) => owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: id, organisationId: tenant.organisationId } }, data: { role: 'auditor' } }),
    ],
    'the account is disabled': [
      (id: string) => owner.profile.update({ where: { id }, data: { disabledAt: new Date() } }),
      (id: string) => owner.profile.update({ where: { id }, data: { disabledAt: null } }),
    ],
    'the membership is withdrawn': [
      (id: string) => owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: id, organisationId: tenant.organisationId } }, data: { removedAt: new Date() } }),
      (id: string) => owner.organisationMembership.update({ where: { profileId_organisationId: { profileId: id, organisationId: tenant.organisationId } }, data: { removedAt: null } }),
    ],
  } as const;

  /** How each change may refuse a read it overtakes; an answer without the company is the other outcome. */
  const refusals: Record<keyof typeof lost, string[]> = { 'the role is lowered': [], 'the account is disabled': ['401 account_disabled'], 'the membership is withdrawn': [] };

  /**
   * F25: an auditor loses the organisation, and a company is created after
   * that. They never had it, so neither the account nor the scope a request is
   * given ever holds it, whichever two reads the changes fall between.
   */
  it.each(Object.keys(lost) as (keyof typeof lost)[])('an auditor is never shown a company created after %s (Codex round 3, F25)', async (change) => {
    const { auditor } = tenant.users;
    const [take, give] = lost[change];
    const runtime = connect(2);
    let created: string | null = null;
    const during = async <T>(after: number, run: (client: PrismaService) => Promise<T>) => {
      const paused = pausing(runtime, after, async () => { await take(auditor.id); created = await child(outside, 'Never theirs'); });
      const answer = await run(paused.client).catch((error: unknown) => {
        // A person refused is one of these; anything else is a fault.
        if (!(error instanceof HttpException) || !refusals[change].includes(`${error.getStatus()} ${errorCodeOf(error)}`)) throw error;
        return null;
      });
      return { answer, reads: paused.reads() };
    };
    const back = async () => { await give(auditor.id); if (created) await owner.subsidiary.delete({ where: { id: created } }); created = null; };
    const account = (client: PrismaService) => new AuthController(client, {} as PreferencesService).me(auditor, 'true');
    const scope = (client: PrismaService) => guarded(client, auditor.id);
    try {
      const [{ answer: me, reads: ofAccount }, { answer: user, reads: ofScope }] = [await during(-1, account), await during(-1, scope)];
      expect([me!.memberships.length, user!.accessibleSubsidiaryIds.length]).toEqual([6, 6]);
      for (let after = 0; after <= ofAccount; after += 1) {
        const { answer } = await during(after, account);
        expect(JSON.stringify(answer), `the account, paused after read ${after}`).not.toContain(created);
        await back();
      }
      for (let after = 0; after <= ofScope; after += 1) {
        const { answer } = await during(after, scope);
        expect(answer?.accessibleSubsidiaryIds ?? [], `the scope, paused after read ${after}`).not.toContain(created);
        await back();
      }
    } finally {
      await runtime.$disconnect();
    }
  }, 60_000);

  /** A membership that does not stand gives neither a role nor a company, whatever the rows and the tree hold. */
  it('reads no role and no company once the invitation is pending, the membership removed, the account disabled or the organisation offboarded', async () => {
    const { auditor } = tenant.users;
    const { organisationId } = tenant;
    const membership = { profileId_organisationId: { profileId: auditor.id, organisationId } };
    const seen = async (id = auditor.id) => {
      const { role, nodes, access } = await readAuthoritySnapshot(owner, id, organisationId);
      return [role, nodes.length, access.length];
    };
    expect(await seen((await addMember(owner, tenant, UserRole.auditor, { invitation: 'pending' })).id)).toEqual([null, 0, 0]);
    const standing = await seen();
    expect(standing).toEqual(['auditor', expect.any(Number), 0]);
    for (const [take, give] of [
      [() => owner.organisationMembership.update({ where: membership, data: { removedAt: new Date() } }), () => owner.organisationMembership.update({ where: membership, data: { removedAt: null } })],
      [() => owner.profile.update({ where: { id: auditor.id }, data: { disabledAt: new Date() } }), () => owner.profile.update({ where: { id: auditor.id }, data: { disabledAt: null } })],
      [() => owner.organisation.update({ where: { id: organisationId }, data: { offboardedAt: new Date() } }), () => owner.organisation.update({ where: { id: organisationId }, data: { offboardedAt: null } })],
    ] as const) {
      await take();
      try { expect(await seen()).toEqual([null, 0, 0]); } finally { await give(); }
      expect(await seen()).toEqual(standing);
    }
  });

  it('an archived organisation is still the one a person reads, though it is listed no more (review of F25)', async () => {
    const { masterkey } = tenant.users;
    const { organisationId } = tenant;
    const me = async () => ok(await http.call(masterkey.id, 'GET', '/me', undefined, undefined, organisationId));
    const before = await me();
    await owner.organisation.update({ where: { id: organisationId }, data: { archivedAt: new Date() } });
    try {
      expect(await me()).toMatchObject({ role: 'masterkey', organisationId, selectedOrganisationId: organisationId, organisations: [], accessibleSubsidiaryIds: before.accessibleSubsidiaryIds });
    } finally {
      await owner.organisation.update({ where: { id: organisationId }, data: { archivedAt: null } });
    }
  });

  /** F27: the role a request acts with, and how much of the tree it reaches, are of one moment. */
  it.each([['standard_user', 'super_admin'], ['super_admin', 'standard_user']] as const)('a person made from %s to %s while a request is let in has the one scope or the other (Codex round 3, F27)', async (from, to) => {
    const row = { userId_subsidiaryId_kind: { userId: admin.id, subsidiaryId: A, kind: 'assigned' } };
    const make = (role: 'standard_user' | 'super_admin') => owner.userSubsidiaryAccess.update({ where: row, data: { role, categories: role === 'standard_user' ? ['Electricity'] : [] } });
    const scopes = { standard_user: [A], super_admin: [A, B, C, D].sort() };
    await make(from);
    const runtime = connect(2);
    const judge = async (after: number) => {
      const paused = pausing(runtime, after, async () => { await make(to); });
      const user = await guarded(paused.client, admin.id, A);
      return { reads: paused.reads(), given: [user.role, [...user.accessibleSubsidiaryIds].sort()] };
    };
    try {
      const { reads, given } = await judge(-1);
      expect(given).toEqual([from, scopes[from]]);
      for (let after = 0; after <= reads; after += 1) {
        expect([[from, scopes[from]], [to, scopes[to]]], `paused after read ${after}`).toContainEqual((await judge(after)).given);
        await make(from);
      }
    } finally {
      await runtime.$disconnect();
    }
  }, 60_000);
});

/**
 * Codex review round 3, F26: a request is let in on the scope of its start,
 * and its reads come later. What a company was renamed to, or recorded, after
 * it left that scope was never the person's to read.
 */
describe('a company leaves the scope while a read is under way', () => {
  const NEW_NAME = 'Renamed after it left';
  /** `change`, run between the guard and the handler of the next request to `service.method`. */
  function beforeHandler(service: object, method: string, change: () => Promise<unknown>) {
    const original = Reflect.get(service, method) as (...args: unknown[]) => Promise<unknown>;
    return vi.spyOn(service as Record<string, (...args: unknown[]) => Promise<unknown>>, method).mockImplementationOnce(async (...args) => {
      await change();
      return original.apply(service, args);
    });
  }
  const leave = async () => {
    await owner.subsidiary.update({ where: { id: D }, data: { parentId: outside, legalName: NEW_NAME, tradingName: NEW_NAME } });
    await createRecord(owner, { ...tenant, subsidiaryId: D }, { status: 'approved', periodValue: 'May', calculation: { tCo2e: 5, factorId: 'int-test-placeholder' } });
  };
  const service = (type: Type<object>) => http.app.get(type, { strict: false });

  it.each([
    ['the companies', () => [SubsidiariesService, 'list', '/subsidiaries']],
    ['the company', () => [SubsidiariesService, 'get', `/subsidiaries/${D}`]],
    ['the records', () => [ActivityRecordsService, 'listPage', '/activity-records?limit=100']],
    ['the size of the records', () => [ActivityRecordsService, 'metadata', '/activity-records/metadata']],
    ['a dashboard figure', () => [EmissionsService, 'summary', '/emissions/summary?year=2026']],
    ['an export', () => [ReportsService, 'generateCsv', '/reports/csv?template=ghg_protocol_detail&year=2026']],
  ] as [string, () => [Type<object>, string, string]][])('%s: refused, naming nothing the company became since', async (_what, route) => {
    const [type, method, path] = route();
    const spy = beforeHandler(service(type), method, leave);
    const answer = await as(B, 'GET', path);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(refusal(answer), answer.text.slice(0, 300)).toEqual(method === 'get' && answer.status === 404 ? [404, 'subsidiary_not_found'] : [409, 'access_changed']);
    expect(answer.text).not.toContain(NEW_NAME);
    // Asked again, the same read is of the scope that is left.
    const again = await as(B, 'GET', path);
    expect([again.status, again.text.includes(NEW_NAME)]).toEqual([method === 'get' ? 404 : 200, false]);
  });

  it.each([
    ['the assignment is withdrawn', () => owner.userSubsidiaryAccess.deleteMany({ where: { userId: admin.id } })],
    ['the role is lowered', () => owner.userSubsidiaryAccess.updateMany({ where: { userId: admin.id }, data: { role: 'standard_user', categories: ['Electricity'] } })],
    ['the account is disabled', () => owner.profile.update({ where: { id: admin.id }, data: { disabledAt: new Date() } })],
  ] as const)('%s: the read under way is refused', async (_what, change) => {
    beforeHandler(service(ActivityRecordsService), 'listPage', change);
    expect(refusal(await as(B, 'GET', '/activity-records'))).toEqual([409, 'access_changed']);
  });

  it('a category closed for a standard user: the read under way is refused; the tick back, it is answered', async () => {
    const row = { userId_subsidiaryId_kind: { userId: reporter.id, subsidiaryId: B, kind: 'assigned' } };
    beforeHandler(service(ActivityRecordsService), 'listPage', () => owner.userSubsidiaryAccess.update({ where: row, data: { categories: ['Water'] } }));
    expect(refusal(await http.call(reporter.id, 'GET', '/activity-records'))).toEqual([409, 'access_changed']);
    expect((await http.call(reporter.id, 'GET', '/activity-records')).status).toBe(200);
  });

  it('a scope that only grows, or does not change, is answered', async () => {
    beforeHandler(service(SubsidiariesService), 'list', () => child(B, 'Added meanwhile'));
    expect((await as(B, 'GET', '/subsidiaries')).status).toBe(200);
    // Work of another branch, and a company of the organisation deleted under an auditor's read.
    const spare = await child(outside, 'Spare');
    beforeHandler(service(SubsidiariesService), 'list', () => move(C, outside));
    expect((await as(B, 'GET', '/subsidiaries')).status).toBe(200);
    beforeHandler(service(SubsidiariesService), 'list', () => owner.subsidiary.delete({ where: { id: spare } }));
    expect((await http.call(tenant.users.auditor.id, 'GET', '/subsidiaries')).status).toBe(200);
  });
});

// ── Hidden companies ────────────────────────────────────────────────────────

describe('hidden inherited companies', () => {
  const target = (subsidiaryId: string, organisationId = tenant.organisationId) => ({ kind: 'company', organisationId, subsidiaryId });
  const put = (subsidiaryId: string, hidden: boolean, user = admin.id, organisationId?: string) =>
    http.call(user, 'PUT', '/me/selector-preferences', { target: target(subsidiaryId, organisationId), hidden });
  const hiddenOf = async (user = admin.id): Promise<string[]> =>
    ok(await http.call(user, 'GET', '/me/selector-preferences')).hidden.map((h: any) => h.subsidiaryId).sort();

  it('are hidden and restored, kept while the company is out of reach, and kept when it becomes an assignment', async () => {
    ok(await put(B, true));
    expect(await hiddenOf()).toEqual([B]);
    await move(B, outside);
    expect(await hiddenOf()).toEqual([]);
    expect(refusal(await put(B, false))).toEqual([404, 'subsidiary_not_found']);
    await move(B, A);
    expect(await hiddenOf()).toEqual([B]);
    await owner.userSubsidiaryAccess.create({ data: { userId: admin.id, organisationId: tenant.organisationId, subsidiaryId: B, role: 'super_admin' } });
    expect(await hiddenOf()).toEqual([B]);
    ok(await put(B, false));
    expect(await hiddenOf()).toEqual([]);
    for (const id of [outside, randomUUID()]) expect((await put(id, true)).status).toBe(404);
  });

  it('are resolved in the organisation they are in, and are unchanged for a masterkey and an auditor', async () => {
    const second = await createTenant('UK', { siblingCompanies: true });
    others.push(second);
    const below = (await owner.subsidiary.create({ data: {
      organisationId: second.organisationId, parentId: second.subsidiaryId, nodeType: 'child_company', legalName: 'Second branch', geographyCode: 'UK',
    } })).id;
    await owner.organisationMembership.create({ data: {
      profileId: admin.id, organisationId: second.organisationId, role: 'super_admin', acceptedAt: new Date(), acceptance: 'direct',
    } });
    await owner.userSubsidiaryAccess.create({ data: { userId: admin.id, organisationId: second.organisationId, subsidiaryId: second.subsidiaryId, role: 'super_admin' } });
    ok(await put(B, true));
    ok(await put(below, true, admin.id, second.organisationId));
    expect(await hiddenOf()).toEqual([B, below].sort());
    // A company named under the other organisation is not found.
    expect((await put(B, true, admin.id, second.organisationId)).status).toBe(404);
    for (const user of [tenant.users.masterkey, tenant.users.auditor]) {
      ok(await put(outside, true, user.id));
      expect(await hiddenOf(user.id)).toEqual([outside]);
    }
  });

  it('are read through the API alone: a direct client reads its assigned hidden company and never the inherited one', async () => {
    ok(await put(A, true));
    ok(await put(B, true));
    expect(await hiddenOf()).toEqual([A, B].sort());
    const direct = await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: admin.id, role: 'authenticated' })}, true)`;
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      return tx.$queryRaw<{ id: string }[]>`SELECT subsidiary_id::text AS id FROM hidden_companies ORDER BY 1`;
    });
    expect(direct.map((r) => r.id)).toEqual([A]);
  });
});

// ── Writing ─────────────────────────────────────────────────────────────────

describe('records and evidence under an inherited company', () => {
  it.each([['the selected company', () => B], ['a company below it', () => D]] as const)('writes the whole life of a record in %s', async (_, company) => {
    const record = await draftOf(admin.id, company(), B);
    const path = `/activity-records/${record.id}`;
    expect(ok(await as(B, 'PATCH', path, { activityValue: 120 })).activityValue).toBe(120);
    const file = ok(await http.upload(admin.id, `${path}/evidence`, PDF, {}, B), 201);
    expect(ok(await as(B, 'POST', `${path}/submit`)).status).toBe('submitted');
    expect(ok(await as(B, 'POST', `${path}/recall`)).status).toBe('draft');
    ok(await as(B, 'DELETE', `${path}/evidence/${file.id}`));
    expect(await owner.activityRecordEvidence.count({ where: { activityRecordId: record.id } })).toBe(0);
    ok(await as(B, 'DELETE', path));
    expect(await owner.activityRecord.count({ where: { id: record.id } })).toBe(0);
  });

  it('refuses every step on the sibling, the authority root and the outside company, and A selected takes the same target', async () => {
    const mine = await draftOf(admin.id, C, A);
    const file = ok(await http.upload(admin.id, `/activity-records/${mine.id}/evidence`, PDF, {}, A), 201);
    const before = await state();
    for (const target of [C, A, outside]) {
      expect(refusal(await as(B, 'POST', '/activity-records', entry(target)))).toEqual([404, 'subsidiary_not_found']);
    }
    const path = `/activity-records/${mine.id}`;
    for (const [method, route, body] of [
      ['PATCH', path, { activityValue: 5 }], ['DELETE', path, undefined], ['POST', `${path}/submit`, undefined], ['DELETE', `${path}/evidence/${file.id}`, undefined],
    ] as const) {
      expect([method, route, (await as(B, method, route, body)).status]).toEqual([method, route, 404]);
    }
    expect((await http.upload(admin.id, `${path}/evidence`, PDF, {}, B)).status).toBe(404);
    expect(await state()).toEqual(before);

    ok(await as(A, 'PATCH', path, { activityValue: 130 }));
    expect(ok(await as(A, 'POST', `${path}/submit`)).status).toBe('submitted');
  });
});

describe('administration under an inherited company', () => {
  it('opens a company, edits a location, invites and edits a standard user, and writes a declaration cell in its branch', async () => {
    const created = ok(await as(B, 'POST', '/subsidiaries', newCompany(B)), 201);
    expect(await owner.subsidiary.findUniqueOrThrow({ where: { id: created.id }, select: { parentId: true } })).toEqual({ parentId: B });
    const site = ok(await as(B, 'POST', '/locations', { subsidiaryId: B, name: 'Depot', locationType: 'office' }), 201);
    expect(ok(await as(B, 'PATCH', `/locations/${site.id}`, { city: 'Exampleton' })).city).toBe('Exampleton');
    const person = ok(await as(B, 'POST', '/users/invitations', invitation(B)), 201);
    ok(await as(B, 'PUT', `/users/${reporter.id}/access`, { access: [{ subsidiaryId: B, role: 'standard_user', categories: ['Electricity', 'Water'] }] }));
    expect(await owner.userSubsidiaryAccess.findMany({ where: { userId: { in: [reporter.id, person.id] } }, select: { subsidiaryId: true, categories: true }, orderBy: { categories: 'asc' } }))
      .toEqual([{ subsidiaryId: B, categories: ['Electricity'] }, { subsidiaryId: B, categories: ['Electricity', 'Water'] }]);
    const cell = { subsidiaryId: B, locationId: null, category: 'Natural Gas', applicability: 'included' };
    expect(ok(await as(B, 'PUT', '/boundary-declarations/2026/cells', cell)).applied).toBe(true);
  });

  it('refuses each of them for the sibling with no row and no audit entry', async () => {
    const site = await owner.location.create({ data: { subsidiaryId: C, name: 'Sibling depot', geographyCode: 'UK' } });
    const other = await addMember(owner, tenant, UserRole.standard_user, { grants: [C], categories: ['Electricity'] });
    const before = await state();
    const answers = [
      await as(B, 'POST', '/subsidiaries', newCompany(C)),
      await as(B, 'POST', '/locations', { subsidiaryId: C, name: 'Depot', locationType: 'office' }),
      await as(B, 'PATCH', `/locations/${site.id}`, { city: 'Exampleton' }),
      await as(B, 'POST', '/users/invitations', invitation(C)),
      await as(B, 'PUT', `/users/${other.id}/access`, { access: [{ subsidiaryId: C, role: 'standard_user', categories: ['Water'] }] }),
      await as(B, 'PUT', '/boundary-declarations/2026/cells', { subsidiaryId: C, locationId: null, category: 'Natural Gas', applicability: 'included' }),
    ];
    expect(answers.map((a) => a.status === 403 || a.status === 404), JSON.stringify(answers.map(refusal))).toEqual(answers.map(() => true));
    expect(await state()).toEqual(before);
  });

  it('removes a company it opened, and restores a withdrawn role, only where the selected company reaches', async () => {
    const mine = ok(await as(A, 'POST', '/subsidiaries', newCompany(C)), 201).id;
    const person = await addMember(owner, tenant, UserRole.standard_user, { grants: [A, C], categories: ['Electricity'] });
    ok(await as(A, 'PUT', `/users/${person.id}/access`, { access: [{ subsidiaryId: A, role: 'standard_user', categories: ['Electricity'] }] }));
    const { id: removalId } = await owner.membershipAccessRemoval.findFirstOrThrow({ where: { profileId: person.id, subsidiaryId: C, restoredAt: null } });

    const before = await state();
    const restore = (selected: string) => as(selected, 'POST', `/users/${person.id}/access/restore`, { removalId });
    expect((await as(B, 'DELETE', `/subsidiaries/${mine}`)).status).toBe(404);
    expect(refusal(await restore(B))).toEqual([404, 'user_not_found']);
    expect(await state()).toEqual(before);

    ok(await as(C, 'DELETE', `/subsidiaries/${mine}`));
    ok(await restore(C));
    expect(await owner.subsidiary.count({ where: { id: mine } })).toBe(0);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: person.id, subsidiaryId: C } })).toBe(1);
  });
});

// ── Deciding ────────────────────────────────────────────────────────────────

describe('review and approval', () => {
  const queue = async (selected: string | undefined, user = admin.id) => {
    const page = ok(await http.call(user, 'GET', '/activity-records?awaitingMyDecision=true&limit=100', undefined, selected));
    return (page.items ?? page).map((r: any) => r.id).sort();
  };
  const decide = (selected: string, record: any, step: 'review' | 'approve' | 'reject') =>
    as(selected, 'POST', `/activity-records/${record.id}/${step}`, { seenSubmittedAt: record.submittedAt, ...(step === 'reject' ? { varianceReason: 'Check the invoice' } : {}) });

  it('a record routed to A is in the queue and decided from B; one in C, one of the caller and one for B’s own reviewer are not', async () => {
    vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'true');
    const inC = await addMember(owner, tenant, UserRole.standard_user, { grants: [C], categories: ['Electricity'] });
    const [approve, reject, sibling] = [await submitted(), await submitted(), await submitted(C, inC.id)];
    const own = await submitted(B, admin.id, B);
    expect(await owner.reviewAssignment.findMany({ where: { activityRecordId: { in: [approve.id, reject.id, sibling.id] } }, select: { receivingSubsidiaryId: true } }))
      .toEqual([{ receivingSubsidiaryId: A }, { receivingSubsidiaryId: A }, { receivingSubsidiaryId: A }]);
    expect(await queue(B)).toEqual([approve.id, reject.id].sort());
    expect(await queue(A)).toEqual([approve.id, reject.id, sibling.id].sort());
    expect(await queue(D)).toEqual([]);

    const before = await state();
    expect((await decide(B, sibling, 'approve')).status).toBe(404);
    expect((await decide(D, approve, 'approve')).status).toBe(404);
    expect((await decide(B, own, 'approve')).status).toBe(403);
    expect(await state()).toEqual(before);

    ok(await decide(B, approve, 'review'));
    expect(ok(await decide(B, approve, 'approve')).status).toBe('approved');
    expect(ok(await decide(B, reject, 'reject')).status).toBe('rejected');
    expect(await queue(B)).toEqual([]);

    // B gains a reviewer of its own: the next attempt is theirs, in no queue of A's.
    const reviewer = await addMember(owner, tenant, UserRole.super_admin, { grants: [B] });
    const next = await submitted();
    expect([await queue(A), await queue(B), await queue(B, reviewer.id)]).toEqual([[sibling.id], [], [next.id]]);
    for (const selected of [A, B]) expect(refusal(await decide(selected, next, 'approve'))).toEqual([403, 'not_record_approver']);
    expect((await http.call(reviewer.id, 'POST', `/activity-records/${next.id}/approve`, { seenSubmittedAt: next.submittedAt }, B)).json.status).toBe('approved');
  });

  it('an explicit assignment below A decides what is addressed to it, not what is addressed to A', async () => {
    vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'true');
    const toA = await submitted();
    await owner.userSubsidiaryAccess.create({ data: { userId: admin.id, organisationId: tenant.organisationId, subsidiaryId: B, role: 'super_admin' } });
    const toB = await submitted();
    expect([await queue(A), await queue(B)]).toEqual([[toA.id], [toB.id]]);
    expect(refusal(await decide(B, toA, 'approve'))).toEqual([403, 'not_record_approver']);
    expect(refusal(await decide(A, toB, 'approve'))).toEqual([403, 'not_record_approver']);
    expect(ok(await decide(B, toB, 'approve')).status).toBe('approved');
    expect(ok(await decide(A, toA, 'approve')).status).toBe('approved');
  });

  it('with ancestor routing off, a record of a company with no reviewer is the masterkeys’ under every selection', async () => {
    vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'false');
    const record = await submitted();
    expect(await queue(undefined, tenant.users.masterkey.id)).toEqual([record.id]);
    for (const selected of [A, B]) {
      expect(await queue(selected)).toEqual([]);
      expect(refusal(await decide(selected, record, 'approve'))).toEqual([403, 'not_record_approver']);
    }
    expect((await http.call(tenant.users.masterkey.id, 'POST', `/activity-records/${record.id}/approve`, { seenSubmittedAt: record.submittedAt })).json.status).toBe('approved');
  });
});

// ── Isolation ───────────────────────────────────────────────────────────────

it('reads, exports and trails under B answer B’s branch alone: nothing of A, C, outside or another organisation', async () => {
  const foreign = await createTenant('UK', { siblingCompanies: true });
  others.push(foreign);
  const ids: Record<string, string> = {};
  for (const [name, company] of Object.entries({ A, B, C, D })) ids[name] = (await draftOf(admin.id, company, A)).id;
  ids.outside = (await http.call(tenant.users.masterkey.id, 'POST', '/activity-records', entry(outside))).json.id;
  const site = async (subsidiaryId: string) => (await owner.location.create({ data: { subsidiaryId, name: `Site of ${subsidiaryId}`, geographyCode: 'UK' } })).id;
  const [siteB, siteC] = [await site(B), await site(C)];
  // One approved record each, so an answer that reached them would hold a figure.
  for (const subsidiaryId of [A, B, C]) await createRecord(owner, { ...tenant, subsidiaryId }, { status: 'approved', periodValue: MONTHS[(month + 6) % 12], calculation: { tCo2e: 5, factorId: 'int-test-placeholder' } });
  const total = async (selected: string, company: string) => ok(await as(selected, 'GET', `/emissions/summary?subsidiaryId=${company}&year=2026`)).recordCount;
  expect([await total(A, A), await total(A, C), await total(B, B)]).toEqual([1, 1, 1]);
  expect([await total(B, A), await total(B, C)]).toEqual([0, 0]);

  const listed = async (path: string) => { const page = ok(await as(B, 'GET', path)); return (page.items ?? page) as any[]; };
  expect(new Set((await listed('/activity-records?limit=100')).map((r) => r.subsidiaryId))).toEqual(new Set([B, D]));
  expect((await listed('/subsidiaries')).map((s) => s.id).sort()).toEqual([B, D].sort());
  expect((await listed('/locations')).map((l) => l.id)).toEqual([siteB]);
  for (const name of ['A', 'C', 'outside']) {
    expect([name, (await as(B, 'GET', `/activity-records/${ids[name]}`)).status, (await as(B, 'GET', `/activity-records/${ids[name]}/audit-trail`)).status]).toEqual([name, 404, 404]);
  }
  expect((await as(B, 'GET', `/locations/${siteC}`)).status).toBe(404);

  const text = async (path: string) => (await as(B, 'GET', path)).text;
  const secrets = [A, C, outside, foreign.subsidiaryId, foreign.organisationId];
  for (const path of ['/activity-records?limit=100', '/activity-records/metadata', '/users?limit=100', '/users/memberships', '/audit?limit=100', '/boundary-declarations/2026', '/emissions/summary?year=2026', '/company-tree']) {
    const body = await text(path);
    // The person's own stored assignment names the root; a company outside the selection is named nowhere.
    for (const id of secrets.filter((s) => s !== A)) expect([path, body.includes(id)]).toEqual([path, false]);
  }
  for (const company of [A, C, outside, foreign.subsidiaryId]) {
    // An export of a company outside the selection has its header line and no record.
    const csv = await as(B, 'GET', `/reports/csv?template=ghg_protocol_detail&subsidiaryId=${company}&year=2026`);
    expect([csv.status, csv.text.trim().split('\n').length], csv.text).toEqual([200, 1]);
    for (const path of [`/subsidiaries/${company}`, `/subsidiaries/${company}/summary?year=2026`]) {
      const answer = await as(B, 'GET', path);
      expect([path, answer.status], answer.text.slice(0, 200)).toEqual([path, 404]);
    }
  }
  // The control: B's own export under B is answered.
  const own = (await as(B, 'GET', `/reports/csv?template=ghg_protocol_detail&subsidiaryId=${B}&year=2026`)).text;
  expect([own.includes('Branch B'), own.trim().split('\n').length > 1]).toEqual([true, true]);
  const whole = (await as(B, 'GET', '/reports/csv?template=ghg_protocol_detail&year=2026')).text;
  expect([whole.includes('Branch B'), whole.includes('Branch C'), whole.includes('Int-test')]).toEqual([true, false, false]);
  expect(refusal(await as(foreign.subsidiaryId, 'GET', '/activity-records'))).toEqual([404, 'subsidiary_not_found']);
});

// ── Concurrency ─────────────────────────────────────────────────────────────

describe('authority lost while a write waits', () => {
  type Tx = Prisma.TransactionClient;
  const moveTo = (id: string, parentId: string, forced: boolean) => async (tx: Tx) => {
    // The database refuses to move a branch that holds records (TA018); a
    // write to such a record is proven against a move that got past it.
    if (forced) await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    await tx.subsidiary.update({ where: { id }, data: { parentId } });
  };
  const changes = {
    'the assignment is withdrawn': () => (tx: Tx) => tx.userSubsidiaryAccess.deleteMany({ where: { userId: admin.id, subsidiaryId: A } }),
    'B is moved out of A': (forced: boolean) => moveTo(B, outside, forced),
    'the target is moved out of B': (forced: boolean) => moveTo(D, C, forced),
  } as const;
  type Change = keyof typeof changes;
  const undo = () => owner.$transaction(async (tx) => {
    await tx.userSubsidiaryAccess.createMany({ data: [{ userId: admin.id, organisationId: tenant.organisationId, subsidiaryId: A, role: 'super_admin' }], skipDuplicates: true });
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    await tx.subsidiary.update({ where: { id: B }, data: { parentId: A } });
    await tx.subsidiary.update({ where: { id: D }, data: { parentId: B } });
  });

  /**
   * One session holds a lock the write takes on its way (`hold`), or — with
   * none — makes the change the write itself waits on. The request, admitted
   * by the guard on the old state, is seen waiting on that session; the change
   * commits and the write goes on.
   */
  async function overtaken(change: (tx: Tx) => Promise<unknown>, hold: ((tx: Tx) => Promise<unknown>) | null, write: () => Promise<Answer>): Promise<Answer> {
    const pid = await backendPid(blocker);
    let pending: Promise<Answer> | undefined;
    await blocker.$transaction(async (tx) => {
      await (hold ?? change)(tx);
      pending = write();
      let settled = false;
      void pending.finally(() => { settled = true; });
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
        if (waiting > 0) break;
        if (settled) throw new Error(`the write did not wait: ${JSON.stringify((await pending).json)}`);
        if (Date.now() > deadline) throw new Error('the write never reached the held lock');
        await new Promise((r) => setTimeout(r, 20));
      }
      if (hold) await change(tx);
    }, { timeout: 20_000 });
    return pending!;
  }
  const holdRecord = (id: string) => (tx: Tx) => tx.$queryRaw`SELECT 1 FROM activity_records WHERE id = ${id}::uuid FOR UPDATE`;
  const holdProfile = (tx: Tx) => tx.$queryRaw`SELECT 1 FROM profiles WHERE id = ${admin.id}::uuid FOR UPDATE`;
  const holdAdmin = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${0x5441444d}::int4, ${tenantAdminLockKey(tenant.organisationId)}::int4)`;
  /** An upload declares its Storage intent before its transaction, whose first step is the authority check. */
  const holdIntents = (tx: Tx) => tx.$executeRawUnsafe('LOCK TABLE storage_intents IN SHARE MODE');

  async function refusedTwice(change: (tx: Tx) => Promise<unknown>, hold: ((tx: Tx) => Promise<unknown>) | null, write: () => Promise<Answer>) {
    const before = await state();
    const first = await overtaken(change, hold, write);
    expect([403, 404], first.text).toContain(first.status);
    expect(await state()).toEqual(before);
    const again = await write();
    expect([403, 404], again.text).toContain(again.status);
    expect(await state()).toEqual(before);
    await undo();
  }

  for (const change of Object.keys(changes) as Change[]) {
    it(`${change}: create, edit, submit, delete and evidence are refused with nothing changed`, async () => {
      await refusedTwice(changes[change](false), holdProfile, () => as(B, 'POST', '/activity-records', entry(D)));
      // The selected company itself, unless the change leaves it where it was.
      if (change !== 'the target is moved out of B') {
        await refusedTwice(changes[change](false), holdProfile, () => as(B, 'POST', '/activity-records', entry(B)));
      }
      const record = await draftOf(admin.id, D, B);
      await attachEvidence(owner, { ...tenant, subsidiaryId: D }, [record.id]);
      const path = `/activity-records/${record.id}`;
      for (const [method, route, body] of [['PATCH', path, { activityValue: 7 }], ['POST', `${path}/submit`, undefined], ['DELETE', path, undefined]] as const) {
        await refusedTwice(changes[change](true), holdRecord(record.id), () => as(B, method, route, body));
      }
      const withdrawn = change === 'the assignment is withdrawn';
      await refusedTwice(changes[change](true), withdrawn ? null : holdIntents, () => http.upload(admin.id, `${path}/evidence`, PDF, {}, B));
      // The control: with everything back in place the same writes are taken.
      ok(await as(B, 'PATCH', path, { activityValue: 7 }));
      expect(ok(await as(B, 'POST', `${path}/submit`)).status).toBe('submitted');
    }, 60_000);

    it(`${change}: administrative writes and a decision are refused with nothing changed`, async () => {
      const site = await owner.location.create({ data: { subsidiaryId: D, name: 'Depot', geographyCode: 'TR' } });
      for (const write of [
        () => as(B, 'PATCH', `/locations/${site.id}`, { city: 'Exampleton' }),
        () => as(B, 'POST', '/subsidiaries', newCompany(D)),
        () => as(B, 'POST', '/users/invitations', invitation(D)),
        () => as(B, 'PUT', '/boundary-declarations/2026/cells', { subsidiaryId: D, locationId: null, category: 'Natural Gas', applicability: 'included' }),
      ]) await refusedTwice(changes[change](false), holdAdmin, write);

      vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'true');
      const person = await addMember(owner, tenant, UserRole.standard_user, { grants: [D], categories: ['Electricity'] });
      const record = await submitted(D, person.id);
      const approve = () => as(B, 'POST', `/activity-records/${record.id}/approve`, { seenSubmittedAt: record.submittedAt });
      await refusedTwice(changes[change](true), holdRecord(record.id), approve);
      expect(ok(await approve()).status).toBe('approved');
    }, 60_000);
  }

  it('a move still under way refuses a write at once, and the write is taken when the move is undone', async () => {
    let answer: Answer | undefined;
    await blocker.$transaction(async (tx) => {
      await tx.subsidiary.update({ where: { id: B }, data: { parentId: outside } });
      answer = await as(B, 'POST', '/activity-records', entry(D));
      await tx.subsidiary.update({ where: { id: B }, data: { parentId: A } });
    }, { timeout: 20_000 });
    expect(refusal(answer!)).toEqual([409, 'access_changed']);
    ok(await as(B, 'POST', '/activity-records', entry(D)), 201);
  });
});
