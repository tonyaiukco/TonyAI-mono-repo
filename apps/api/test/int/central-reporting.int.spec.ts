import { recordReviewAssignment } from '../../src/activity-records/record-approver';
import { createApprovalTenant } from './tr-releases';
import { invalidReporterGrant, invalidReviews, reporterBoundaryRows } from '../fixtures/invalid-reporter-review';
import { declareReporterBoundary, reviewedGrant } from './reporter-grant-fixture';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityRecordStatus, Prisma, UserRole } from '@tonyai/db';
import type { Category, CentralReporterGrantInput } from '@tonyai/shared-types';
import { BULK_UPLOAD_COLUMNS } from '@tonyai/shared-types';
import { AuditService } from '../../src/audit/audit.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { DeclarationCellsController } from '../../src/inventory-boundary/declaration-cells';
import { ReportDatasetsService } from '../../src/report-datasets/report-datasets.service';
import { BulkUploadService } from '../../src/bulk-upload/bulk-upload.service';
import type { StorageService } from '../../src/storage/storage.service';
import { lifecycleServices, storageStub } from './services';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import { SingleEntryPeriodConflictError } from '../../src/central-reporting/central-reporting-errors';
import { assertSingleEntryPeriod, lockSingleEntryYears } from '../../src/central-reporting/record-entities';
import { findSingleEntryOverlaps } from '../../src/central-reporting/single-entry-overlaps';
import type { PrismaService } from '../../src/prisma/prisma.service';
import {
  addMember,
  attachEvidence,
  backendPid,
  connect,
  connectOwner,
  createRecord,
  createTenant,
  deferred,
  holdBefore,
  recordInput,
  settledOrBlocked,
  type Tenant,
} from './db';

/**
 * Central reporting on the real database (inc26-central-reporter-onboarding;
 * phase3-memberships-and-bulk-upload design D7): a record's entry party worked
 * out from the author's access when it is stored and frozen (TA025), the
 * period rule on the stored parties (TA026), the reporting company of a record
 * stored before phase3 kept (TA025, TA027), the access rows' own guard (TA030),
 * and the races these close at READ COMMITTED on two connections.
 */

let owner: PrismaService;
let runtime: PrismaService;
let observer: PrismaService;
let tenant: Tenant;

beforeAll(() => {
  owner = connectOwner(2);
  runtime = connect();
  observer = connect();
});

afterAll(async () => {
  await owner.$disconnect();
  await runtime.$disconnect();
  await observer.$disconnect();
});

beforeEach(async () => {
  tenant = await createApprovalTenant();
});

afterEach(async () => {
  await tenant?.cleanup();
});

/** The SQLSTATE a write was refused with (a trigger's, a CHECK's, a key's). */
function sqlstate(e: unknown): string | null {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2010') return String((e.meta as { code?: unknown } | undefined)?.code ?? '');
    if (e.code === 'P2003') return '23503';
    return e.code;
  }
  if (e instanceof Prisma.PrismaClientUnknownRequestError) {
    return /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(e.message)?.[1] ?? null;
  }
  return null;
}

async function refused(write: Promise<unknown>): Promise<{ state: string | null; message: string }> {
  try {
    await write;
  } catch (e) {
    return { state: sqlstate(e), message: (e as Error).message };
  }
  throw new Error('expected the database to refuse this write');
}

/** The company `S` (tenant.subsidiaryId), where the tenant's standard user holds every category. */
const S = () => tenant.subsidiaryId;
/** A second company (tenant.otherSubsidiaryId): the reporter's own company role lives here. */
const T = () => tenant.otherSubsidiaryId;

type Kind = 'assigned' | 'central_reporter';
const accessKey = (userId: string, subsidiaryId: string, kind: Kind = 'assigned') =>
  ({ userId_subsidiaryId_kind: { userId, subsidiaryId, kind } });

async function setOwnCategories(categories: Category[]) {
  await runtime.userSubsidiaryAccess.update({
    where: accessKey(tenant.users.standardUser.id, S()),
    data: { categories: [...categories].sort() },
  });
}

/** A grant row for `userId` at `subsidiaryId`, written by the runtime role. */
async function grantRow(userId: string, categories: Category[], subsidiaryId = S(), role: UserRole = UserRole.standard_user) {
  await runtime.userSubsidiaryAccess.create({
    data: { userId, subsidiaryId, organisationId: tenant.organisationId, kind: 'central_reporter', role, categories: [...categories].sort() },
  });
}

/** A standard user of T (Water) holding a central reporter grant at S of `grant`, and no role in S. */
async function reporterAt(grant: Category[]): Promise<string> {
  const reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [T()], categories: ['Water'] });
  await grantRow(reporter.id, grant);
  return reporter.id;
}

/** The reporter as the guard builds it under the central reporter membership (phase3 D3). */
async function asReporter(id: string, grants: Record<string, Category[]>): Promise<RequestUser> {
  const profile = await owner.profile.findUniqueOrThrow({ where: { id } });
  const companies = Object.keys(grants).sort();
  return {
    id, email: profile.email, fullName: profile.fullName, role: 'standard_user', organisationId: tenant.organisationId,
    accessibleSubsidiaryIds: companies,
    categoryGrants: grants,
    grantKinds: Object.fromEntries(companies.map((c) => [c, 'central_reporter' as const])),
    membership: { kind: 'central_reporter' },
  };
}

async function site(name: string, subsidiaryId = S()): Promise<string> {
  const row = await owner.location.create({ data: { subsidiaryId, name, geographyCode: 'UK' }, select: { id: true } });
  return row.id;
}

/** Another company of the tenant's organisation, written by the owner. */
async function company(name: string): Promise<string> {
  const row = await owner.subsidiary.create({
    data: { organisationId: tenant.organisationId, legalName: name, geographyCode: 'UK' },
    select: { id: true },
  });
  return row.id;
}

/**
 * A record as it was stored before phase3 — a central reporter's naming its
 * main company as reporting entity, or a pair the period rule would refuse
 * today: inserted by the owner with the triggers off (the replication role),
 * the only way to write a state no trigger lets a writer reach now.
 */
async function storedBeforeRelease(data: Partial<Prisma.ActivityRecordUncheckedCreateInput>) {
  return owner.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    return tx.activityRecord.create({ data: recordInput(tenant, data) });
  });
}

const partyOf = async (id: string) => (await owner.activityRecord.findUniqueOrThrow({ where: { id } })).entryParty;

/**
 * Two transactions on two connections: `first` runs and holds its transaction
 * open; `second` starts and must block on the first; then the first commits.
 * Answers each one's outcome.
 */
async function race(
  first: (tx: Prisma.TransactionClient) => Promise<unknown>,
  second: (tx: Prisma.TransactionClient) => Promise<unknown>,
  clients: { a?: PrismaService; b?: PrismaService } = {},
): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]> {
  const a = clients.a ?? connect();
  const b = clients.b ?? connect();
  try {
    const inA = deferred();
    const releaseA = deferred();
    const pA = a.$transaction(async (tx) => {
      await first(tx);
      inA.resolve();
      await releaseA.promise;
    }, { timeout: 20_000 });
    pA.catch(() => inA.resolve());
    await inA.promise;
    const pidB = await backendPid(b);
    const pB = b.$transaction(async (tx) => second(tx), { timeout: 20_000 });
    const state = await settledOrBlocked(pB, pidB, observer);
    expect(state).toBe('blocked');
    releaseA.resolve();
    return (await Promise.allSettled([pA, pB])) as [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>];
  } finally {
    if (!clients.a) await a.$disconnect();
    if (!clients.b) await b.$disconnect();
  }
}

const stateOf = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 'ok' : sqlstate(r.reason));

const accessAdmin = (client: PrismaService) => new AccessAdminService(client, new AuditService(client));

describe('access rows: a company role and a grant row side by side (phase3 D1, D7; TA024 retired, TA030)', () => {
  it("stores a grant row naming a category the company's own standard user holds, and a person's company row beside its grant row", async () => {
    // The tenant's standard user holds every category at S.
    const reporter = await reporterAt(['Electricity']);
    expect(await owner.userSubsidiaryAccess.count({ where: { subsidiaryId: S(), kind: 'central_reporter' } })).toBe(1);
    // The same person may hold a company role and a grant row for one company.
    const both = await addMember(owner, tenant, UserRole.standard_user, { grants: [S()], categories: ['Electricity'] });
    await grantRow(both.id, ['Electricity']);
    expect((await owner.userSubsidiaryAccess.findMany({ where: { userId: both.id, subsidiaryId: S() }, orderBy: { kind: 'asc' } })).map((r) => r.kind))
      .toEqual(['assigned', 'central_reporter']);
    // The company's own user still widens or narrows its categories freely.
    await setOwnCategories(['Electricity', 'Water']);
    expect(reporter).toBeTruthy();
  });

  it('refuses a grant row with no category, a kind it does not know, and a role outside the company roles', async () => {
    const reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [T()] });
    const row = (data: Partial<Prisma.UserSubsidiaryAccessUncheckedCreateInput>) => runtime.userSubsidiaryAccess.create({
      data: { userId: reporter.id, subsidiaryId: S(), organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: ['Water'], ...data },
    });
    expect((await refused(row({ categories: [] }))).state).toBe('23514');
    expect((await refused(row({ kind: 'owner' }))).state).toBe('23514');
    expect((await refused(row({ role: UserRole.masterkey }))).state).toBe('23514');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: reporter.id, subsidiaryId: S() } })).toBe(0);
  });

  it('refuses an access row for a masterkey or an auditor, and an organisation-wide role for a profile holding rows (TA030)', async () => {
    for (const holder of [tenant.users.masterkey, tenant.users.auditor]) {
      for (const kind of ['assigned', 'central_reporter'] as const) {
        const r = await refused(runtime.userSubsidiaryAccess.create({
          data: { userId: holder.id, subsidiaryId: S(), organisationId: tenant.organisationId, kind, role: UserRole.standard_user, categories: ['Water'] },
        }));
        expect(r.state, `${holder.role} ${kind}`).toBe('TA030');
        expect(r.message).toContain('access_role_mismatch');
      }
    }
    const r = await refused(owner.profile.update({ where: { id: tenant.users.standardUser.id }, data: { role: UserRole.auditor } }));
    expect(r.state).toBe('TA030');
    expect((await owner.profile.findUniqueOrThrow({ where: { id: tenant.users.standardUser.id } })).role).toBe(UserRole.standard_user);
  });

  it("lets the runtime change a row's role and categories in place, never its kind", async () => {
    const reporter = await reporterAt(['Electricity']);
    await runtime.userSubsidiaryAccess.update({ where: accessKey(reporter, S(), 'central_reporter'), data: { role: UserRole.super_admin, categories: ['Fuel'] } });
    expect(await owner.userSubsidiaryAccess.findUniqueOrThrow({ where: accessKey(reporter, S(), 'central_reporter') }))
      .toMatchObject({ role: UserRole.super_admin, categories: ['Fuel'] });
    const r = await refused(runtime.userSubsidiaryAccess.update({ where: accessKey(reporter, S(), 'central_reporter'), data: { kind: 'assigned' } }));
    expect(r.state).toBe('42501');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: reporter, subsidiaryId: S(), kind: 'central_reporter' } })).toBe(1);
  });
});

describe('TA025: the entry party, worked out when the record is stored and frozen (phase3 D7)', () => {
  it.each(['assigned', 'central_reporter'] as const)('uses the selected ancestor alongside a descendant %s row and preserves the legacy insert', async (kind) => {
    const author = tenant.users.superAdmin.id;
    await owner.userSubsidiaryAccess.create({ data: {
      userId: author, organisationId: tenant.organisationId, subsidiaryId: T(), kind,
      role: 'standard_user', categories: ['Electricity'],
    } });
    const data = { createdBy: author, subsidiaryId: T() };
    const otherSite = await owner.location.create({ data: { subsidiaryId: T(), geographyCode: 'TR', name: 'Branch fixture site' } });
    const legacy = await createRecord(runtime, tenant, data);
    const branch = await createRecord(runtime, tenant, { ...data, locationId: otherSite.id, entryParty: `super-admin-root:${S()}` });
    expect(branch).toMatchObject({ entryParty: null, subsidiaryId: T(), reportedBySubsidiaryId: null });
    expect(legacy.entryParty).toBe(kind === 'assigned' ? 'company_user' : 'central_reporter');
  });

  it('refuses malformed, unheld, out-of-branch and inactive selections at insert time', async () => {
    const author = tenant.users.superAdmin.id;
    const insert = (root: string, company = T(), createdBy = author) =>
      createRecord(runtime, tenant, { subsidiaryId: company, createdBy, entryParty: `super-admin-root:${root}` });
    expect((await refused(insert('invalid'))).state).toBe('TA025');
    expect((await refused(insert(T()))).state).toBe('TA025');
    expect((await refused(insert(S(), T(), tenant.users.standardUser.id))).state).toBe('TA025');
    await owner.userSubsidiaryAccess.create({ data: {
      userId: author, organisationId: tenant.organisationId, subsidiaryId: T(),
      kind: 'assigned', role: 'super_admin', categories: [],
    } });
    expect((await refused(insert(T(), S()))).state).toBe('TA025');
    const foreign = await createTenant();
    try {
      expect((await refused(insert(S(), foreign.subsidiaryId))).state).toBe('TA025');
    } finally {
      await foreign.cleanup();
    }
    await owner.profile.update({ where: { id: author }, data: { disabledAt: new Date() } });
    expect((await refused(insert(S()))).state).toBe('TA025');
  });

  it('checks current organisation membership and requires READ COMMITTED for branch inserts', async () => {
    const createdBy = tenant.users.superAdmin.id;
    const input = recordInput(tenant, { createdBy, subsidiaryId: T(), entryParty: `super-admin-root:${S()}` });
    const snapshot = runtime.$transaction(tx => tx.activityRecord.create({ data: input }), { isolationLevel: 'RepeatableRead' });
    expect((await refused(snapshot)).state).toBe('TA025');
    const where = { profileId_organisationId: { profileId: createdBy, organisationId: tenant.organisationId } };
    await owner.organisationMembership.update({ where, data: { removedAt: new Date() } });
    expect((await refused(runtime.activityRecord.create({ data: input }))).state).toBe('TA025');
    const pending = await addMember(owner, tenant, UserRole.super_admin, { invitation: 'pending', grants: [S()] });
    expect((await refused(runtime.activityRecord.create({ data: { ...input, createdBy: pending.id } }))).state).toBe('TA025');
  });

  it('rechecks the selected branch on retry after a concurrent move and accepts a later move back', async () => {
    const author = tenant.users.superAdmin.id;
    await owner.userSubsidiaryAccess.create({ data: {
      userId: author, organisationId: tenant.organisationId, subsidiaryId: T(), kind: 'assigned', role: 'super_admin', categories: [],
    } });
    const sibling = await owner.subsidiary.create({ data: {
      organisationId: tenant.organisationId, parentId: S(), legalName: 'Sibling company', geographyCode: 'TR',
    } });
    const child = await owner.subsidiary.create({ data: {
      organisationId: tenant.organisationId, parentId: T(), nodeType: 'child_company', legalName: 'Branch entry fixture', geographyCode: 'TR',
    } });
    const input = { createdBy: author, subsidiaryId: child.id, entryParty: `super-admin-root:${T()}` };
    await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.subsidiary_tree'), hashtext(${tenant.organisationId}))`;
      const conflict = await refused(createRecord(runtime, tenant, input));
      expect(['P2034', '40001']).toContain(conflict.state);
      await tx.subsidiary.update({ where: { id: child.id }, data: { parentId: sibling.id } });
    });
    expect((await refused(createRecord(runtime, tenant, input))).state).toBe('TA025');
    expect(await runtime.activityRecord.count({ where: { subsidiaryId: child.id } })).toBe(0);
    await owner.subsidiary.update({ where: { id: child.id }, data: { parentId: T() } });
    expect((await createRecord(runtime, tenant, input)).entryParty).toBeNull();
    expect(await runtime.activityRecord.count({ where: { subsidiaryId: child.id } })).toBe(1);
  });

  it("stores each author's party from its access in the record's company, and names no reporting company", async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    // A grant row and no company row in S: the central reporter's.
    const reported = await createRecord(runtime, tenant, { createdBy: reporter, locationId: second });
    expect(reported).toMatchObject({ entryParty: 'central_reporter', reportedBySubsidiaryId: null });
    // A standard user's company row in S: the company user's.
    const own = await createRecord(runtime, tenant, { periodValue: 'February', category: 'Water', activityUnit: 'm3' });
    expect(own).toMatchObject({ entryParty: 'company_user', reportedBySubsidiaryId: null });
    // A super_admin's company row, or no row at all (a masterkey): no party.
    const admin = await createRecord(runtime, tenant, { createdBy: tenant.users.superAdmin.id, periodValue: 'March' });
    const mk = await createRecord(runtime, tenant, { createdBy: tenant.users.masterkey.id, periodValue: 'April' });
    expect([admin.entryParty, mk.entryParty]).toEqual([null, null]);
    // The reporter's own company role in T makes its record for T the company user's, the grant at S aside.
    const atT = await createRecord(runtime, tenant, { subsidiaryId: T(), createdBy: reporter, category: 'Water', activityUnit: 'm3' });
    expect(atT).toMatchObject({ entryParty: 'company_user', reportedBySubsidiaryId: null });
  });

  it('refuses a supplied party the access does not give, and accepts the one it does', async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    // A grant row only in S: never the company user's.
    const r = await refused(createRecord(runtime, tenant, { createdBy: reporter, locationId: second, entryParty: 'company_user' }));
    expect(r.state).toBe('TA025');
    expect(r.message).toContain('entry_party_mismatch');
    // The company's own standard user, a super_admin and a masterkey are never the central reporter.
    for (const [createdBy, entryParty] of [
      [tenant.users.standardUser.id, 'central_reporter'],
      [tenant.users.superAdmin.id, 'central_reporter'],
      [tenant.users.superAdmin.id, 'company_user'],
      [tenant.users.masterkey.id, 'central_reporter'],
    ] as const) {
      const wrong = await refused(createRecord(runtime, tenant, { createdBy, entryParty, periodValue: 'May' }));
      expect(wrong.state, `${createdBy} as ${entryParty}`).toBe('TA025');
      expect(wrong.message).toContain('entry_party_mismatch');
    }
    expect(await owner.activityRecord.count({ where: { subsidiaryId: S() } })).toBe(0);
    // The value the access gives is accepted.
    expect((await createRecord(runtime, tenant, { createdBy: reporter, locationId: second, entryParty: 'central_reporter' })).entryParty).toBe('central_reporter');
    expect((await createRecord(runtime, tenant, { periodValue: 'June', entryParty: 'company_user' })).entryParty).toBe('company_user');
  });

  it("a person holding a company row and a grant row in the company writes under the grant only when the writer says so", async () => {
    const second = await site('Int-test second site');
    // A super_admin of S who also holds a grant row there.
    const admin = await addMember(owner, tenant, UserRole.super_admin, { grants: [S()] });
    await grantRow(admin.id, ['Electricity']);
    expect((await createRecord(runtime, tenant, { createdBy: admin.id, periodValue: 'January' })).entryParty).toBeNull();
    const reported = await createRecord(runtime, tenant, { createdBy: admin.id, periodValue: 'March', locationId: second, entryParty: 'central_reporter' });
    expect(reported.entryParty).toBe('central_reporter');
    expect((await refused(createRecord(runtime, tenant, { createdBy: admin.id, periodValue: 'April', entryParty: 'company_user' }))).state).toBe('TA025');
    // Its central reporter record closes March to S's own standard users.
    const blocked = await refused(createRecord(runtime, tenant, { periodValue: 'March' }));
    expect(blocked.state).toBe('TA026');
    expect(blocked.message).toContain('side=central_reporter');
    // A standard user of S with a grant row there: its company row's party unless the grant's is supplied.
    const both = await addMember(owner, tenant, UserRole.standard_user, { grants: [S()], categories: ['Fuel'] });
    await grantRow(both.id, ['Fuel']);
    const fuel = { category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', scope: 1 } as const;
    expect((await createRecord(runtime, tenant, { createdBy: both.id, periodValue: 'January', ...fuel })).entryParty).toBe('company_user');
    expect((await createRecord(runtime, tenant, { createdBy: both.id, periodValue: 'July', ...fuel, entryParty: 'central_reporter' })).entryParty).toBe('central_reporter');
  });

  it("refuses a supplied reporting company other than the record's own, and stores its own as none", async () => {
    const reporter = await reporterAt(['Electricity']);
    const elsewhere = await company('Int-test elsewhere');
    for (const reportedBySubsidiaryId of [elsewhere, T()]) {
      const r = await refused(createRecord(runtime, tenant, { createdBy: reporter, reportedBySubsidiaryId }));
      expect(r.state).toBe('TA025');
      expect(r.message).toContain('reporting_entity_mismatch');
    }
    const same = await createRecord(runtime, tenant, { createdBy: reporter, reportedBySubsidiaryId: S() });
    expect(same.reportedBySubsidiaryId).toBeNull();
  });

  it('refuses any change of the stored party, for the runtime and the owner, and keeps it through every other write', async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    const reported = await createRecord(runtime, tenant, { createdBy: reporter, locationId: second });
    const own = await createRecord(runtime, tenant, { periodValue: 'February' });
    const admin = await createRecord(runtime, tenant, { createdBy: tenant.users.superAdmin.id, periodValue: 'March' });
    for (const client of [runtime, owner]) {
      for (const [id, entryParty] of [
        [reported.id, 'company_user'], [reported.id, null], [own.id, 'central_reporter'], [own.id, null], [admin.id, 'company_user'],
      ] as const) {
        const r = await refused(client.activityRecord.update({ where: { id }, data: { entryParty } }));
        // The runtime role holds no UPDATE on `entry_party` (phase3-follow-ups-group-a,
        // D3): refused for lack of privilege; TA025 still holds the owner.
        if (client === runtime) { expect(r.state, `${id} to ${entryParty}`).toBe('42501'); continue; }
        expect(r.state, `${id} to ${entryParty}`).toBe('TA025');
        expect(r.message).toContain('entry_party_fixed');
      }
    }
    // An edit and the status steps leave it as stored.
    await runtime.activityRecord.update({ where: { id: reported.id }, data: { activityValue: 101 } });
    await runtime.activityRecord.update({ where: { id: reported.id }, data: { status: ActivityRecordStatus.submitted } });
    expect(await partyOf(reported.id)).toBe('central_reporter');
    expect(await partyOf(own.id)).toBe('company_user');
    expect(await partyOf(admin.id)).toBeNull();
  });

  it('a grant withdrawn after the record is stored leaves the record the central reporter\'s', async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    const reported = await createRecord(runtime, tenant, { createdBy: reporter, locationId: second, periodValue: 'March' });
    await accessAdmin(runtime).setCentralReporterGrant(tenant.users.masterkey, reporter, { role: 'standard_user', subsidiaryIds: [], categories: [] });
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: reporter, kind: 'central_reporter' } })).toBe(0);
    expect(await partyOf(reported.id)).toBe('central_reporter');
    // A later write to the record keeps it, and it still closes March to the company's own users.
    await runtime.activityRecord.update({ where: { id: reported.id }, data: { activityValue: 102 } });
    expect(await partyOf(reported.id)).toBe('central_reporter');
    expect((await refused(createRecord(runtime, tenant, { periodValue: 'March' }))).state).toBe('TA026');
  });

  it("refuses moving a new record's company or naming another reporting company, and passes its own company spelt out", async () => {
    const reporter = await reporterAt(['Electricity']);
    const reported = await createRecord(runtime, tenant, { createdBy: reporter });
    const own = await createRecord(runtime, tenant, { periodValue: 'February', category: 'Water', activityUnit: 'm3' });
    for (const client of [runtime, owner]) {
      // The runtime role holds no UPDATE on either column (phase3-follow-ups-group-a, D3).
      const code = client === runtime ? '42501' : 'TA025';
      expect((await refused(client.activityRecord.update({ where: { id: reported.id }, data: { reportedBySubsidiaryId: T() } }))).state).toBe(code);
      expect((await refused(client.activityRecord.update({ where: { id: own.id }, data: { subsidiaryId: T() } }))).state).toBe(code);
    }
    // Restating it passes the trigger (the owner: the runtime may not write the column).
    const restated = await owner.activityRecord.update({ where: { id: reported.id }, data: { reportedBySubsidiaryId: S() } });
    expect(restated.reportedBySubsidiaryId).toBeNull();
  });

  it('keeps the reporting company of a record stored before phase3, and refuses changing it or the company', async () => {
    const reporter = await reporterAt(['Electricity']);
    const older = await storedBeforeRelease({ createdBy: reporter, reportedBySubsidiaryId: T(), entryParty: 'central_reporter' });
    for (const client of [runtime, owner]) {
      for (const reportedBySubsidiaryId of [S(), null]) {
        const r = await refused(client.activityRecord.update({ where: { id: older.id }, data: { reportedBySubsidiaryId } }));
        // The runtime role holds no UPDATE on the column (phase3-follow-ups-group-a, D3).
        if (client === runtime) { expect(r.state).toBe('42501'); continue; }
        expect(r.state).toBe('TA025');
        expect(r.message).toContain('reporting_entity_fixed');
      }
      expect((await refused(client.activityRecord.update({ where: { id: older.id }, data: { subsidiaryId: T() } }))).state).toBe(client === runtime ? '42501' : 'TA025');
    }
    const edited = await runtime.activityRecord.update({ where: { id: older.id }, data: { activityValue: 101 } });
    expect(edited).toMatchObject({ reportedBySubsidiaryId: T(), entryParty: 'central_reporter' });
  });

  it("refuses, for the owner's session, moving an older record's reporting company or owning company to another organisation (TA027); a new record holds neither", async () => {
    const reporter = await reporterAt(['Electricity']);
    await storedBeforeRelease({ createdBy: reporter, reportedBySubsidiaryId: T(), entryParty: 'central_reporter' });
    const foreign = await createApprovalTenant();
    try {
      for (const id of [T(), S()]) {
        const r = await refused(owner.subsidiary.update({ where: { id }, data: { organisationId: foreign.organisationId, parentId: foreign.subsidiaryId } }));
        expect(r.state).toBe('TA027');
      }
      const free = await company('Int-test free to move');
      await owner.subsidiary.update({ where: { id: free }, data: { organisationId: foreign.organisationId, parentId: foreign.subsidiaryId } });
      expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: free } })).organisationId).toBe(foreign.organisationId);
      // A new central reporter's record at a third company names no other: its reporter's company moves.
      const third = await company('Int-test third company');
      const home = await company('Int-test reporter home');
      const later = await addMember(owner, tenant, UserRole.standard_user, { grants: [home], categories: ['Water'] });
      await grantRow(later.id, ['Electricity'], third);
      await createRecord(runtime, tenant, { subsidiaryId: third, createdBy: later.id });
      await owner.userSubsidiaryAccess.deleteMany({ where: { subsidiaryId: home } });
      // The withdrawals just kept (phase3-round2-foundation) belong to the company's
      // organisation and hold its move as its access rows did.
      await owner.membershipAccessRemoval.deleteMany({ where: { subsidiaryId: home } });
      await owner.subsidiary.update({ where: { id: home }, data: { organisationId: foreign.organisationId, parentId: foreign.subsidiaryId } });
      expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: home } })).organisationId).toBe(foreign.organisationId);
    } finally {
      await foreign.cleanup();
    }
  });
});

describe('TA026: one party enters a category for a company in a period, by the stored parties (phase3 D7)', () => {
  const record = (createdBy: string, data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {}) =>
    createRecord(runtime, tenant, { createdBy, ...data });
  const own = () => tenant.users.standardUser.id;

  it("refuses the other party's record in a period, in both directions, and allows the next period", async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    await record(own(), { periodValue: 'March' });
    const r = await refused(record(reporter, { periodValue: 'March', locationId: second }));
    expect(r.state).toBe('TA026');
    expect(r.message).toContain('single_entry_period_conflict: side=company_users');
    await record(reporter, { periodValue: 'April', locationId: second });
    const back = await refused(record(own(), { periodValue: 'April' }));
    expect(back.state).toBe('TA026');
    expect(back.message).toContain('side=central_reporter');
  });

  it("refuses the other party's quarter over a month, a month inside a quarter, and the year over either", async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    await record(own(), { periodValue: 'February' });
    for (const [reportingPeriod, periodValue] of [['quarterly', 'Q1'], ['annual', 'Annual'], ['monthly', 'February']] as const) {
      const r = await refused(record(reporter, { reportingPeriod, periodValue, locationId: second }));
      expect(r.state, `${reportingPeriod} ${periodValue}`).toBe('TA026');
      expect(r.message).toContain('side=company_users');
    }
    // Another quarter does not overlap February: it is the reporter's.
    await record(reporter, { reportingPeriod: 'quarterly', periodValue: 'Q2', locationId: second });
    // And back: the reporter's Q2 closes its months, and the year, to the company's own users.
    for (const [reportingPeriod, periodValue] of [['monthly', 'May'], ['annual', 'Annual'], ['quarterly', 'Q2']] as const) {
      const r = await refused(record(own(), { reportingPeriod, periodValue }));
      expect(r.state, `${reportingPeriod} ${periodValue}`).toBe('TA026');
      expect(r.message).toContain('side=central_reporter');
    }
    await record(own(), { reportingPeriod: 'monthly', periodValue: 'July' });
  });

  it("allows the same party's second facility and second activity type", async () => {
    const reporter = await reporterAt(['Fuel']);
    const second = await site('Int-test second site');
    await record(reporter, { category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', scope: 1 });
    await record(reporter, { category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', scope: 1, locationId: second });
    await record(reporter, { category: 'Fuel', activityType: 'petrol', activityUnit: 'litres', scope: 1 });
    expect(await owner.activityRecord.count({ where: { createdBy: reporter } })).toBe(3);
  });

  it("does not count a voided record, nor a super_admin's or a masterkey's (no party)", async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    const voided = await record(own(), { periodValue: 'June', status: ActivityRecordStatus.approved });
    await runtime.activityRecord.update({
      where: { id: voided.id },
      data: { status: ActivityRecordStatus.voided, voidReason: 'int-test', voidedBy: tenant.users.masterkey.id, voidedAt: new Date() },
    });
    await record(tenant.users.superAdmin.id, { periodValue: 'July' });
    await record(tenant.users.masterkey.id, { periodValue: 'August' });
    for (const periodValue of ['June', 'July', 'August']) await record(reporter, { periodValue, locationId: second });
    expect(await owner.activityRecord.count({ where: { createdBy: reporter } })).toBe(3);
    // And the other way: a super_admin's and a masterkey's record beside a reporter's period.
    await record(tenant.users.superAdmin.id, { periodValue: 'June', locationId: await site('Int-test third site') });
  });

  it("binds by the party stored, not by the author's access now", async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    // A super_admin's record stays no party's after the author is made a standard user of S.
    const admin = await addMember(owner, tenant, UserRole.super_admin, { grants: [S()] });
    await record(admin.id, { periodValue: 'May' });
    await accessAdmin(runtime).replaceSubsidiaryAccess(tenant.users.masterkey, admin.id, [{ subsidiaryId: S(), role: 'standard_user', categories: ['Electricity'] }]);
    await record(reporter, { periodValue: 'May', locationId: second });
    // The reporter's record stays the central reporter's after its grant is withdrawn.
    await record(reporter, { periodValue: 'September', locationId: second });
    await owner.userSubsidiaryAccess.delete({ where: accessKey(reporter, S(), 'central_reporter') });
    expect((await refused(record(own(), { periodValue: 'September' }))).state).toBe('TA026');
    expect(await owner.activityRecord.count({ where: { subsidiaryId: S(), periodValue: { in: ['May', 'September'] } } })).toBe(3);
  });

  it('refuses an edit that moves a draft into a taken period, and leaves it unchanged', async () => {
    const reporter = await reporterAt(['Electricity']);
    await record(own(), { periodValue: 'March' });
    const draft = await record(reporter, { periodValue: 'April' });
    expect((await refused(runtime.activityRecord.update({ where: { id: draft.id }, data: { periodValue: 'March' } }))).state).toBe('TA026');
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: draft.id } })).periodValue).toBe('April');
  });

  for (const order of ['own user first', 'reporter first'] as const) {
    it(`stores exactly one of two parties' records racing for one period at two facilities (${order})`, async () => {
      const reporter = await reporterAt(['Electricity']);
      const second = await site('Int-test second site');
      const input = (createdBy: string, locationId: string | null): Prisma.ActivityRecordUncheckedCreateInput => ({
        subsidiaryId: S(), locationId, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'May', category: 'Electricity',
        scope: 2, activityValue: 100, activityUnit: 'kWh', calculation: { tCo2e: 0, factorId: 'int-test-placeholder' },
        createdBy, status: ActivityRecordStatus.draft,
      });
      const ownWrite = (tx: Prisma.TransactionClient) => tx.activityRecord.create({ data: input(own(), null) });
      const reporterWrite = (tx: Prisma.TransactionClient) => tx.activityRecord.create({ data: input(reporter, second) });
      const [first, secondResult] = order === 'own user first' ? await race(ownWrite, reporterWrite) : await race(reporterWrite, ownWrite);
      expect(stateOf(first)).toBe('ok');
      expect(stateOf(secondResult)).toBe('TA026');
      expect(await owner.activityRecord.count({ where: { subsidiaryId: S(), periodValue: 'May' } })).toBe(1);
    });
  }

  it("refuses an owner's direct write of a reporter's record in a period the company's own user holds", async () => {
    const reporter = await reporterAt(['Fuel']);
    await record(own(), { periodValue: 'September' });
    const second = await site('Int-test second site');
    // The DB does not judge categories (the API does); it judges the period.
    expect((await refused(owner.activityRecord.create({
      data: {
        id: randomUUID(), subsidiaryId: S(), locationId: second, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'September',
        category: 'Electricity', scope: 2, activityValue: 1, activityUnit: 'kWh', calculation: { tCo2e: 0 }, createdBy: reporter,
        status: ActivityRecordStatus.draft,
      },
    }))).state).toBe('TA026');
  });

  for (const order of ['month first', 'quarter first'] as const) {
    it(`stores exactly one of two parties' records racing for a month and its quarter (${order})`, async () => {
      const reporter = await reporterAt(['Electricity']);
      const second = await site('Int-test second site');
      const input = (createdBy: string, locationId: string | null, reportingPeriod: string, periodValue: string): Prisma.ActivityRecordUncheckedCreateInput => ({
        subsidiaryId: S(), locationId, reportingYear: 2026, reportingPeriod, periodValue, category: 'Electricity',
        scope: 2, activityValue: 100, activityUnit: 'kWh', calculation: { tCo2e: 0, factorId: 'int-test-placeholder' },
        createdBy, status: ActivityRecordStatus.draft,
      });
      const month = (tx: Prisma.TransactionClient) => tx.activityRecord.create({ data: input(own(), null, 'monthly', 'May') });
      const quarter = (tx: Prisma.TransactionClient) => tx.activityRecord.create({ data: input(reporter, second, 'quarterly', 'Q2') });
      const [first, secondResult] = order === 'month first' ? await race(month, quarter) : await race(quarter, month);
      expect(stateOf(first)).toBe('ok');
      expect(stateOf(secondResult)).toBe('TA026');
      expect(await owner.activityRecord.count({ where: { subsidiaryId: S(), category: 'Electricity', reportingYear: 2026 } })).toBe(1);
    });
  }

  it('judges every pair of the 17 periods alike in the trigger and in the API check (the overlap matrix)', async () => {
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const QUARTERS = ['Q1', 'Q2', 'Q3', 'Q4'];
    type Period = { reportingPeriod: 'monthly' | 'quarterly' | 'annual'; periodValue: string };
    const ALL: Period[] = [
      ...MONTHS.map((periodValue) => ({ reportingPeriod: 'monthly' as const, periodValue })),
      ...QUARTERS.map((periodValue) => ({ reportingPeriod: 'quarterly' as const, periodValue })),
      { reportingPeriod: 'annual', periodValue: 'Annual' },
    ];
    // The months a period covers: overlap is a shared month (the ground truth, written apart from the predicate).
    const months = (p: Period) => p.reportingPeriod === 'annual' ? MONTHS
      : p.reportingPeriod === 'quarterly' ? MONTHS.slice(QUARTERS.indexOf(p.periodValue) * 3, QUARTERS.indexOf(p.periodValue) * 3 + 3)
      : [p.periodValue];
    const overlaps = (a: Period, b: Period) => months(a).some((m) => months(b).includes(m));

    // The company's own user stores each period in a year of its own.
    const reporter = await reporterAt(['Electricity']);
    const yearOf = (i: number) => 2030 + i;
    for (const [i, p] of ALL.entries()) await record(own(), { reportingYear: yearOf(i), ...p });
    const second = await site('Int-test second site');

    // A write the trigger judges, always rolled back: 'ok' or its SQLSTATE.
    const ROLLBACK = new Error('rollback');
    const trial = async (data: Partial<Prisma.ActivityRecordUncheckedCreateInput>) => {
      try {
        await runtime.$transaction(async (tx) => {
          await tx.activityRecord.create({ data: { subsidiaryId: S(), locationId: second, category: 'Electricity', scope: 2, activityValue: 1, activityUnit: 'kWh', calculation: { tCo2e: 0 }, createdBy: reporter, status: ActivityRecordStatus.draft, ...data } as Prisma.ActivityRecordUncheckedCreateInput });
          throw ROLLBACK;
        });
      } catch (e) {
        return e === ROLLBACK ? 'ok' : sqlstate(e);
      }
      return 'ok';
    };
    const mismatches: string[] = [];
    for (const [i, stored] of ALL.entries()) {
      for (const asked of ALL) {
        const expected = overlaps(stored, asked) ? 'refused' : 'ok';
        const api = await assertSingleEntryPeriod(runtime, 'central_reporter', { subsidiaryId: S(), category: 'Electricity', reportingYear: yearOf(i), ...asked })
          .then(() => 'ok', (e: unknown) => (e instanceof SingleEntryPeriodConflictError ? 'refused' : String(e)));
        const db = await trial({ reportingYear: yearOf(i), ...asked });
        const dbAnswer = db === 'TA026' ? 'refused' : db;
        if (api !== expected || dbAnswer !== expected) mismatches.push(`${stored.periodValue} vs ${asked.periodValue}: expected ${expected}, API ${api}, trigger ${dbAnswer}`);
      }
    }
    expect(mismatches).toEqual([]);
    expect(await owner.activityRecord.count({ where: { createdBy: reporter } })).toBe(0);
  }, 120_000);

  it('a step writing two years takes their locks in one order: two steps never deadlock (review of the single-entry fix)', async () => {
    const second = await site('Int-test second site');
    const input = (reportingYear: number, periodValue: string, locationId: string | null): Prisma.ActivityRecordUncheckedCreateInput => ({
      subsidiaryId: S(), locationId, reportingYear, reportingPeriod: 'monthly', periodValue, category: 'Electricity',
      scope: 2, activityValue: 1, activityUnit: 'kWh', calculation: { tCo2e: 0 }, createdBy: own(), status: ActivityRecordStatus.draft,
    });
    const years = [2026, 2027].map((reportingYear) => ({ subsidiaryId: S(), category: 'Electricity', reportingYear }));
    // A writes December 2026 then January 2027; B the other way round, at another facility.
    const run = async (prelock: boolean) => {
      const a = connect();
      const b = connect();
      const aFirst = deferred();
      const bFirst = deferred();
      try {
        const pA = a.$transaction(async (tx) => {
          if (prelock) await lockSingleEntryYears(tx, years);
          await tx.activityRecord.create({ data: input(2026, 'December', null) });
          aFirst.resolve();
          if (!prelock) await bFirst.promise;
          await tx.activityRecord.create({ data: input(2027, 'January', null) });
        }, { timeout: 20_000 });
        pA.catch(() => aFirst.resolve());
        await aFirst.promise;
        const pB = b.$transaction(async (tx) => {
          if (prelock) await lockSingleEntryYears(tx, [...years].reverse());
          await tx.activityRecord.create({ data: input(2027, 'January', second) });
          bFirst.resolve();
          await tx.activityRecord.create({ data: input(2026, 'December', second) });
        }, { timeout: 20_000 });
        pB.catch(() => bFirst.resolve());
        return (await Promise.allSettled([pA, pB])).map(stateOf);
      } finally {
        await a.$disconnect();
        await b.$disconnect();
      }
    };
    // Without the locks taken up front, the trigger's per-year locks are taken in opposite orders: one is aborted.
    expect((await run(false)).sort()).toEqual(['40P01', 'ok']);
    await owner.activityRecord.deleteMany({ where: { subsidiaryId: S(), category: 'Electricity', reportingYear: { in: [2026, 2027] } } });
    // With them, B waits for A, and both commit.
    expect(await run(true)).toEqual(['ok', 'ok']);
    expect(await owner.activityRecord.count({ where: { subsidiaryId: S(), category: 'Electricity', reportingYear: { in: [2026, 2027] } } })).toBe(4);
  }, 60_000);

  it('reads a pair stored before overlapping periods were judged, and writes nothing (the pre-pilot read)', async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    const quarter = await storedBeforeRelease({
      createdBy: reporter, reportedBySubsidiaryId: T(), entryParty: 'central_reporter', reportingPeriod: 'quarterly', periodValue: 'Q2', locationId: second,
    });
    const month = await storedBeforeRelease({ createdBy: own(), entryParty: 'company_user', periodValue: 'May', status: ActivityRecordStatus.approved });
    const before = await owner.activityRecord.count();
    const report = await findSingleEntryOverlaps(runtime);
    expect(report.overlaps.filter((o) => o.subsidiaryId === S())).toEqual([{
      subsidiaryId: S(), category: 'Electricity', reportingYear: 2026,
      companyUserRecord: { id: month.id, period: 'monthly May', status: 'approved' },
      centralReporterRecord: { id: quarter.id, period: 'quarterly Q2', status: 'draft' },
    }]);
    expect(report.approvedPairs).toBeGreaterThanOrEqual(1);
    expect(await owner.activityRecord.count()).toBe(before);
  });

  it("the API's own check refuses an overlapping period before the database does", async () => {
    await record(own(), { periodValue: 'November' });
    const slot = { subsidiaryId: S(), category: 'Electricity', reportingYear: 2026 };
    for (const [reportingPeriod, periodValue] of [['quarterly', 'Q4'], ['annual', 'Annual'], ['monthly', 'November']] as const) {
      await expect(assertSingleEntryPeriod(runtime, 'central_reporter', { ...slot, reportingPeriod, periodValue })).rejects.toBeInstanceOf(SingleEntryPeriodConflictError);
    }
    await expect(assertSingleEntryPeriod(runtime, 'central_reporter', { ...slot, reportingPeriod: 'quarterly', periodValue: 'Q3' })).resolves.toBeUndefined();
    await expect(assertSingleEntryPeriod(runtime, 'central_reporter', { ...slot, reportingYear: 2025, reportingPeriod: 'annual', periodValue: 'Annual' })).resolves.toBeUndefined();
    // A party-less writer is never asked.
    await expect(assertSingleEntryPeriod(runtime, null, { ...slot, reportingPeriod: 'monthly', periodValue: 'November' })).resolves.toBeUndefined();
  });
});

describe('bulk upload by a central reporter (task 4.5)', () => {
  async function reporterUser(): Promise<RequestUser> {
    return asReporter(await reporterAt(['Electricity']), { [S()]: ['Electricity'] });
  }
  function importer(client: PrismaService = runtime): BulkUploadService {
    const store = storageStub();
    const { records, intents } = lifecycleServices(client, store);
    return new BulkUploadService(client, records, new AuditService(client), store as unknown as StorageService, intents);
  }
  type Cells = Partial<Record<(typeof BULK_UPLOAD_COLUMNS)[number], string>>;
  function file(...rows: Cells[]): Express.Multer.File {
    const line = (r: Cells) => {
      const cells: Cells = { subsidiaryId: S(), reportingYear: '2026', reportingPeriod: 'monthly', category: 'Electricity', activityValue: '100', activityUnit: 'kWh', ...r };
      return BULK_UPLOAD_COLUMNS.map((c) => cells[c] ?? '').join(',');
    };
    const buffer = Buffer.from([BULK_UPLOAD_COLUMNS.join(','), ...rows.map(line)].join('\n'));
    return { originalname: 'central-reporter.csv', mimetype: 'text/csv', size: buffer.length, buffer } as Express.Multer.File;
  }

  it('judges each row — a category outside the grant, a period the other party holds — and imports the rest as the central reporter\'s, in the dry run and the import', async () => {
    // The company's own user entered Electricity for March.
    await createRecord(runtime, tenant, { periodValue: 'March' });
    const user = await reporterUser();
    // At another facility: a slot of its own, so only the period rule answers.
    const second = await site('Int-test reporter site');
    const upload = () => file(
      { periodValue: 'February' },
      { periodValue: 'February', category: 'Water', activityUnit: 'm3' },
      { periodValue: 'March', locationId: second },
    );
    for (const dryRun of [true, false]) {
      const report = await importer().import(user, upload(), { dryRun });
      expect(report.accepted.map((r) => r.row)).toEqual([2]);
      expect(report.errors.map((e) => [e.row, e.code]).sort()).toEqual([[3, 'category_not_granted'], [4, 'single_entry_period_conflict']]);
      expect(report.errors.find((e) => e.code === 'single_entry_period_conflict')?.params)
        .toEqual({ side: 'company_users', category: 'Electricity', year: 2026, period: 'March' });
    }
    const imported = await owner.activityRecord.findMany({ where: { createdBy: user.id } });
    expect(imported.map((r) => [r.periodValue, r.reportedBySubsidiaryId, r.entryParty])).toEqual([['February', null, 'central_reporter']]);
  });

  it('refuses the whole file, before any row is judged, when a row names a company outside the grant', async () => {
    const user = await reporterUser();
    const outside = await company('Int-test outside the grant');
    await expect(importer().import(user, file({ periodValue: 'February' }, { periodValue: 'February', subsidiaryId: outside }), { dryRun: false }))
      .rejects.toBeTruthy();
    expect(await owner.activityRecord.count({ where: { createdBy: user.id } })).toBe(0);
    expect(await owner.importBatch.count({ where: { uploadedBy: user.id } })).toBe(0);
  });

  it('a grant withdrawn after the fourth of ten rows: four records stay the central reporter\'s, the six after are refused as for an unknown company', async () => {
    const user = await reporterUser();
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October'];
    // Pause the import between the fourth record's commit and the fifth row's
    // first read (its period-lock check, outside any transaction).
    const arrived = deferred();
    const gate = deferred();
    let created = 0;
    let paused = false;
    const held = runtime.$extends({
      query: {
        activityRecord: {
          async create({ args, query }) {
            const result = await query(args);
            created += 1;
            return result;
          },
        },
        periodLock: {
          async $allOperations({ args, query }) {
            if (created === 4 && !paused) {
              paused = true;
              arrived.resolve();
              await gate.promise;
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaService;
    const run = importer(held).import(user, file(...months.map((periodValue) => ({ periodValue }))), { dryRun: false });
    await arrived.promise;
    await owner.userSubsidiaryAccess.delete({ where: accessKey(user.id, S(), 'central_reporter') });
    gate.resolve();
    const report = await run;
    expect(report.accepted.map((r) => r.row)).toEqual([2, 3, 4, 5]);
    expect(report.errors.map((e) => [e.row, e.code])).toEqual([6, 7, 8, 9, 10, 11].map((row) => [row, 'not_found']));
    const stored = await owner.activityRecord.findMany({ where: { createdBy: user.id }, orderBy: { createdAt: 'asc' } });
    expect(stored.map((r) => [r.periodValue, r.reportedBySubsidiaryId, r.entryParty])).toEqual(months.slice(0, 4).map((m) => [m, null, 'central_reporter']));
  });
});

describe('a record follows the access committed when it is stored (task 4.2, C10)', () => {
  async function reporter(): Promise<RequestUser> {
    return asReporter(await reporterAt(['Electricity']), { [S()]: ['Electricity'] });
  }
  const dto = {
    subsidiaryId: '', reportingYear: 2026, reportingPeriod: 'monthly' as const, periodValue: 'January',
    category: 'Electricity' as const, activityValue: 100, activityUnit: 'kWh',
  };
  const withdraw = (client: PrismaService, id: string) =>
    accessAdmin(client).setCentralReporterGrant(tenant.users.masterkey, id, { role: 'standard_user', subsidiaryIds: [], categories: [] });

  it('writes through the selected ancestor when the same author reports centrally at the target', async () => {
    const user = { ...tenant.users.superAdmin, membership: { kind: 'company' as const, subsidiaryId: S(), authorityRootId: S() }, accessibleSubsidiaryIds: [S(), T()] };
    await grantRow(user.id, ['Electricity'], T());
    const row = await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: T() });
    expect(row.entryParty).toBeNull();
    expect(await partyOf(row.id)).toBeNull();
    await owner.userSubsidiaryAccess.delete({ where: accessKey(user.id, S()) });
    await expect(lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: T(), periodValue: 'February' }))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(await runtime.activityRecord.count({ where: { createdBy: user.id, subsidiaryId: T() } })).toBe(1);
  });

  it('a create answers the central reporter\'s party and its own company, as stored', async () => {
    const user = await reporter();
    const created = await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S() });
    expect(created).toMatchObject({ subsidiaryId: S(), reportedBySubsidiaryId: S(), entryParty: 'central_reporter' });
    expect(await owner.activityRecord.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ entryParty: 'central_reporter', reportedBySubsidiaryId: null });
    // The company's own standard user's create is the company user's.
    const ownCreated = await lifecycleServices(runtime).records.create(tenant.users.standardUser, { ...dto, subsidiaryId: S(), category: 'Water', activityUnit: 'm3' });
    expect(ownCreated.entryParty).toBe('company_user');
  });

  it('a create held until the grant\'s withdrawal commits is refused as for an unknown company, with no record or audit row', async () => {
    const user = await reporter();
    // Held after its early checks, before its transaction.
    const hold = holdBefore(runtime, 'PeriodLock', 'findFirst');
    const create = lifecycleServices(hold.client).records.create(user, { ...dto, subsidiaryId: S() });
    await hold.reached();
    await withdraw(owner, user.id);
    hold.release();
    await expect(create).rejects.toMatchObject({ response: expect.objectContaining({ code: 'subsidiary_not_found' }) });
    expect(await owner.activityRecord.count({ where: { createdBy: user.id } })).toBe(0);
    expect(await owner.auditLog.count({ where: { userId: user.id, entity: 'activity_record' } })).toBe(0);
  });

  it('a withdrawal sent while a create holds its lock waits, and the record stands as the central reporter\'s', async () => {
    const user = await reporter();
    const a = connect();
    const b = connect();
    try {
      // Held inside its transaction, after the access rows are share-locked.
      const hold = holdBefore(a, 'ActivityRecord', 'create');
      const create = lifecycleServices(hold.client).records.create(user, { ...dto, subsidiaryId: S() });
      await hold.reached();
      const pidB = await backendPid(b);
      const withdrawal = withdraw(b, user.id);
      expect(await settledOrBlocked(withdrawal, pidB, observer)).toBe('blocked');
      hold.release();
      const record = await create;
      await withdrawal;
      expect(record.entryParty).toBe('central_reporter');
      expect(await partyOf(record.id)).toBe('central_reporter');
      expect(await owner.userSubsidiaryAccess.count({ where: { userId: user.id, subsidiaryId: S() } })).toBe(0);
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it("a create whose access read waited on a grant row withdrawn and given again reads the new row, and stores the central reporter's party", async () => {
    const user = await reporter();
    const a = connect();
    const b = connect();
    try {
      const replacing = deferred();
      const commit = deferred();
      // The grant row at S replaced (deleted and stored again) in one change.
      const replace = a.$transaction(async (tx) => {
        await tx.userSubsidiaryAccess.delete({ where: accessKey(user.id, S(), 'central_reporter') });
        await tx.userSubsidiaryAccess.create({
          data: { userId: user.id, subsidiaryId: S(), organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.super_admin, categories: ['Electricity'] },
        });
        replacing.resolve();
        await commit.promise;
      }, { timeout: 20_000 });
      await replacing.promise;
      // Its locking read waits on the deleted row; its snapshot predates the new one.
      const pidB = await backendPid(b);
      const create = lifecycleServices(b).records.create(user, { ...dto, subsidiaryId: S() });
      expect(await settledOrBlocked(create, pidB, observer)).toBe('blocked');
      commit.resolve();
      await replace;
      const record = await create;
      expect(record.entryParty).toBe('central_reporter');
      expect(await partyOf(record.id)).toBe('central_reporter');
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it("P2: a create takes the companies before the access rows — a company delete's order — so the two cannot deadlock", async () => {
    const user = await reporter();
    const a = connect();
    const b = connect();
    try {
      const locked = deferred();
      const finish = deferred();
      let accessDeleted = false;
      // A company delete: the company FOR UPDATE, then its access rows; rolled back.
      const del = a.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM subsidiaries WHERE id = ${T()}::uuid FOR UPDATE`;
        locked.resolve();
        await finish.promise;
        await tx.$executeRaw`DELETE FROM user_subsidiary_access WHERE subsidiary_id = ${T()}::uuid`;
        accessDeleted = true;
        throw new Error('rollback');
      }, { timeout: 20_000 }).catch((e: Error) => e.message);
      await locked.promise;
      const pidB = await backendPid(b);
      const create = lifecycleServices(b).records.create(user, { ...dto, subsidiaryId: S() });
      // Waits on the company, holding none of the access rows yet…
      expect(await settledOrBlocked(create, pidB, observer)).toBe('blocked');
      // …so the delete's removal of them goes through.
      finish.resolve();
      expect(await del).toBe('rollback');
      expect(accessDeleted).toBe(true);
      const record = await create;
      expect(record.entryParty).toBe('central_reporter');
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it('P1: an edit sent after the grant was withdrawn is refused inside its write, and changes nothing', async () => {
    const user = await reporter();
    const draft = await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'March' });
    await withdraw(owner, user.id);
    // `user` is the request's access, read before the withdrawal.
    await expect(lifecycleServices(runtime).records.update(user, draft.id, { activityValue: 250 }))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'subsidiary_not_found' }) });
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: draft.id } })).activityValue).toBe(100);
  });

  it("P1: an edit sent after its category was withdrawn is refused with category_not_granted", async () => {
    const user = await reporter();
    const draft = await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'April' });
    await declareReporterBoundary(runtime, tenant.users.masterkey, [{ subsidiaryId: S(), categories: ['Fuel'] }]);
    await accessAdmin(owner).setCentralReporterGrant(tenant.users.masterkey, user.id, reviewedGrant(S(), ['Fuel']));
    await expect(lifecycleServices(runtime).records.update(user, draft.id, { activityValue: 250 }))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'category_not_granted' }) });
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: draft.id } })).activityValue).toBe(100);
  });

  it("a grant given after the company's standard user was authorised closes the category inside its write, and narrowing the grant opens it again", async () => {
    // The tenant's standard user, authorised before the grant (no closed category on the request).
    const user = tenant.users.standardUser;
    const reporterId = await reporterAt(['Electricity']);
    await expect(lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'June' }))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'category_entered_by_central_reporter' }) });
    expect(await owner.activityRecord.count({ where: { createdBy: user.id } })).toBe(0);
    // Another category stays open.
    await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'June', category: 'Water', activityUnit: 'm3' });
    // The grant no longer names Electricity: it opens again, the user's access untouched.
    await declareReporterBoundary(runtime, tenant.users.masterkey, [{ subsidiaryId: S(), categories: ['Fuel'] }]);
    await accessAdmin(runtime).setCentralReporterGrant(tenant.users.masterkey, reporterId, reviewedGrant(S(), ['Fuel']));
    const reopened = await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'June' });
    expect(reopened.entryParty).toBe('company_user');
  });

  // phase3-follow-ups-group-a, item 11a (design D8).
  it('disabling the reporter withdraws the grant in the same transaction: the category opens again, and enabling does not close it', async () => {
    const user = tenant.users.standardUser;
    const reporterId = await reporterAt(['Electricity']);
    await expect(lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'August' }))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'category_entered_by_central_reporter' }) });
    await accessAdmin(runtime).disableMember(tenant.users.masterkey, reporterId);
    // The company's own user now enters Electricity for S in a period that holds no record.
    const opened = await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'August' });
    expect(opened.entryParty).toBe('company_user');
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: reporterId, kind: 'central_reporter' } })).toBe(0);
    const withdrawals = await owner.auditLog.findMany({ where: { entityId: reporterId, entity: 'subsidiary_access', action: 'delete' } });
    expect(withdrawals.map((r) => [r.userId, r.diff])).toEqual([
      [tenant.users.masterkey.id, { subsidiaryId: S(), kind: 'central_reporter', role: 'standard_user', categories: ['Electricity'], reason: 'account disabled' }],
    ]);
    // Enabling gives nothing back: the category stays open.
    await accessAdmin(runtime).enableMember(tenant.users.masterkey, reporterId);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: reporterId, kind: 'central_reporter' } })).toBe(0);
    await lifecycleServices(runtime).records.create(user, { ...dto, subsidiaryId: S(), periodValue: 'September' });
  });

  it("P2: an exact repeat of the company user's record, entered by a central reporter, answers record_duplicate as the bulk upload does", async () => {
    const own = await createRecord(runtime, tenant, { periodValue: 'May' });
    const user = await reporter();
    await expect(lifecycleServices(runtime).records.create(user, {
      ...dto, subsidiaryId: S(), locationId: own.locationId, reportingYear: own.reportingYear, reportingPeriod: own.reportingPeriod as 'monthly',
      periodValue: own.periodValue, category: own.category as Category, activityType: own.activityType,
    })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'record_duplicate' }) });
    // Another facility of the same month is the period rule's.
    const other = await site('Int-test another facility');
    await expect(lifecycleServices(runtime).records.create(user, {
      ...dto, subsidiaryId: S(), locationId: other, reportingYear: own.reportingYear, reportingPeriod: own.reportingPeriod as 'monthly',
      periodValue: own.periodValue, category: own.category as Category, activityType: own.activityType,
    })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'single_entry_period_conflict' }) });
  });
});

describe('a reporting company of an older record is not deleted (task 4.6, C6)', () => {
  it("a direct delete of a company an older record names as reporting company meets the foreign key, and changes nothing", async () => {
    const reporter = await reporterAt(['Electricity']);
    await storedBeforeRelease({ createdBy: reporter, reportedBySubsidiaryId: T(), entryParty: 'central_reporter' });
    // The reporter's own row at T goes with T by its key's cascade; the record's does not.
    const r = await refused(owner.subsidiary.delete({ where: { id: T() } }));
    expect(r.state).toBe('23503');
    expect(await owner.subsidiary.count({ where: { id: T() } })).toBe(1);
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: reporter, subsidiaryId: T() } })).toBe(1);
  });
});

describe("a central reporter's record is decided by its company's super_admin, else by the masterkeys (phase3 record-lifecycle)", () => {
  const decisions = () => lifecycleServices(runtime).records;
  /** A submitted, priced, evidenced Electricity record a central reporter (a standard user of T) entered for S. */
  async function submittedByReporter() {
    const reporter = await reporterAt(['Electricity']);
    const record = await createRecord(runtime, tenant, { createdBy: reporter, status: ActivityRecordStatus.submitted, submittedAt: new Date() }, { priced: true });
    await attachEvidence(runtime, tenant, [record.id]);
    expect(record).toMatchObject({ entryParty: 'central_reporter', reportedBySubsidiaryId: null });
    return { reporter, record, seen: record.submittedAt!.toISOString() };
  }
  const reportingSuperAdmin = () => addMember(owner, tenant, UserRole.super_admin, { grants: [T()] });
  const stored = (id: string) => owner.activityRecord.findUniqueOrThrow({ where: { id } });

  it('edits reporter access only inside the selected branch and refuses a stale save after a move', async () => {
    const root = T();
    const elsewhere = await company('Outside the reporter editor');
    const child = await owner.subsidiary.create({ data: {
      organisationId: tenant.organisationId, parentId: root, nodeType: 'child_company', geographyCode: 'UK', legalName: 'Reporter office',
    } });
    const reviewer = await addMember(owner, tenant, UserRole.super_admin, { grants: [root] });
    const reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [child.id, elsewhere], categories: ['Water'] });
    const actor = { ...reviewer, membership: { kind: 'company' as const, subsidiaryId: root, authorityRootId: root }, accessibleSubsidiaryIds: [root, child.id] };
    const manager = accessAdmin(runtime);
    const save = () => manager.replaceSubsidiaryAccess(actor, reporter.id, [{ subsidiaryId: child.id, categories: ['Electricity'] }]);
    await save();
    const other = await owner.userSubsidiaryAccess.findUniqueOrThrow({ where: accessKey(reporter.id, elsewhere) });
    expect(other.categories).toEqual(['Water']);
    const audits = () => owner.auditLog.findMany({ where: { userId: reviewer.id }, select: { id: true, diff: true } });
    const before = await audits();
    expect(before).toHaveLength(1);
    expect(JSON.stringify(before)).not.toContain(elsewhere);
    await owner.subsidiary.update({ where: { id: child.id }, data: { parentId: elsewhere } });
    await expect(save()).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(await audits()).toEqual(before);
  });

  it('switches fresh attempts to the nearest reviewer and preserves the route across retries and rollback', async () => {
    const reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [T()], categories: ['Electricity'] });
    const record = await createRecord(runtime, tenant, { createdBy: reporter.id, subsidiaryId: T() });
    const save = async (submissionCount: number) => {
      const id = await runtime.$transaction(tx => recordReviewAssignment(tx, {
        subject: 'record', id: record.id, subsidiaryId: T(), createdBy: reporter.id,
        submissionCount, submittedAt: new Date(), submittedBy: reporter.id,
      }));
      return runtime.reviewAssignment.findUniqueOrThrow({ where: { id } });
    };
    const foreign = await createTenant();
    try {
      await owner.organisationMembership.create({ data: {
        profileId: reporter.id, organisationId: foreign.organisationId,
        role: 'super_admin', acceptedAt: new Date(), acceptance: 'direct',
      } });
      await owner.userSubsidiaryAccess.create({ data: {
        userId: reporter.id, organisationId: foreign.organisationId,
        subsidiaryId: foreign.subsidiaryId, kind: 'assigned', role: 'super_admin', categories: [],
      } });
      vi.stubEnv('REVIEW_ANCESTOR_ROUTING', undefined);
      expect(await save(1)).toMatchObject({ queue: 'organisation_masterkeys', receivingSubsidiaryId: null });
      vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'true');
      const branch = await save(2);
      expect(branch).toMatchObject({ queue: 'company_super_admins', receivingSubsidiaryId: S(), subsidiaryId: T() });
      await reportingSuperAdmin();
      expect(await save(3)).toMatchObject({ receivingSubsidiaryId: T() });
      await owner.userSubsidiaryAccess.create({ data: {
        userId: reporter.id, organisationId: tenant.organisationId, subsidiaryId: S(), kind: 'assigned', role: 'super_admin', categories: [],
      } });
      expect(await save(4)).toMatchObject({ reason: 'author_is_organisation_reviewer', receivingSubsidiaryId: null });
      vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'false');
      expect(await save(2)).toEqual(branch);
    } finally {
      vi.unstubAllEnvs();
      await foreign.cleanup();
    }
  });

  describe('ancestor routing enabled on new attempts', () => {
    beforeEach(() => { vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'true'); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('routes a reviewer entering as a central reporter outside their branch to masterkeys', async () => {
      const reviewer = await reportingSuperAdmin();
      await grantRow(reviewer.id, ['Electricity'], S());
      const reporter = await asReporter(reviewer.id, { [S()]: ['Electricity'] });
      const draft = await decisions().create(reporter, {
        subsidiaryId: S(), reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'January',
        category: 'Electricity', activityValue: 100, activityUnit: 'kWh',
      });
      expect(draft.entryParty).toBe('central_reporter');
      await attachEvidence(runtime, tenant, [draft.id]);
      const submitted = await decisions().submit(reporter, draft.id);
      expect(submitted.routing).toMatchObject({ kind: 'assigned', assignment: {
        queue: 'organisation_masterkeys', reason: 'author_is_organisation_reviewer',
        subsidiaryId: S(), receivingSubsidiaryId: null,
      } });
    });

    it('selects a grandparent and falls back when its last reviewer becomes disabled', async () => {
      const leaf = await owner.subsidiary.create({ data: {
        organisationId: tenant.organisationId, parentId: T(), nodeType: 'child_company',
        legalName: 'Ornega Güney', geographyCode: 'TR',
      } });
      const reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [leaf.id], categories: ['Electricity'] });
      await addMember(owner, tenant, UserRole.super_admin, { grants: [T()], invitation: 'pending' });
      const centralOnly = await addMember(owner, tenant, UserRole.standard_user);
      await grantRow(centralOnly.id, ['Water'], leaf.id, UserRole.super_admin);
      await addMember(owner, tenant, UserRole.super_admin, { grants: [await company('Staffed sibling')] });
      const masterkey = { ...tenant.users.masterkey, accessibleSubsidiaryIds: [S(), T(), leaf.id] };
      await declareReporterBoundary(runtime, masterkey, [{ subsidiaryId: leaf.id, categories: ['Electricity'] }], 2026);
      const author = { ...reporter, membership: { kind: 'company' as const, subsidiaryId: leaf.id, authorityRootId: leaf.id } };
      const attempt = async (periodValue: string) => {
        const draft = await decisions().create(author, {
          subsidiaryId: leaf.id, reportingYear: 2026, reportingPeriod: 'monthly', periodValue,
          category: 'Electricity', activityValue: 100, activityUnit: 'kWh',
        });
        await attachEvidence(runtime, { ...tenant, subsidiaryId: leaf.id }, [draft.id]);
        const record = await decisions().submit(author, draft.id);
        const assignment = await owner.reviewAssignment.findFirstOrThrow({
          where: { activityRecordId: draft.id, submissionCount: record.submissionCount },
        });
        return { record, assignment, seen: record.submittedAt! };
      };
      const first = await attempt('March');
      expect(first.assignment).toMatchObject({ queue: 'company_super_admins', receivingSubsidiaryId: S(), subsidiaryId: leaf.id });
      const queue = async () => (await decisions().listPage(masterkey, { awaitingMyDecision: true } as never)).items.map(item => item.id);
      expect(await queue()).not.toContain(first.record.id);
      await owner.profile.update({ where: { id: tenant.users.superAdmin.id }, data: { disabledAt: new Date() } });
      expect(await queue()).toContain(first.record.id);
      expect(await decisions().approve(masterkey, first.record.id, first.seen)).toMatchObject({ status: 'approved' });
      expect(await owner.reviewAssignment.findUniqueOrThrow({ where: { id: first.assignment.id } })).toEqual(first.assignment);
      const next = await attempt('April');
      expect(next.assignment).toMatchObject({ queue: 'organisation_masterkeys', reason: 'no_active_company_super_admin', receivingSubsidiaryId: null });
    });
  });

  it('keeps an ancestor assignment actionable only under the receiving membership after the owner gains a reviewer', async () => {
    const reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [T()], categories: ['Electricity'] });
    const submittedAt = new Date();
    const record = await createRecord(runtime, tenant, {
      createdBy: reporter.id, subsidiaryId: T(), status: ActivityRecordStatus.submitted, submissionCount: 1, submittedAt,
    }, { priced: true });
    await attachEvidence(runtime, { ...tenant, subsidiaryId: T() }, [record.id]);
    await runtime.reviewAssignment.create({ data: {
      organisationId: tenant.organisationId, subject: 'record', activityRecordId: record.id,
      submissionCount: 1, submittedAt, submittedBy: reporter.id, subsidiaryId: T(), receivingSubsidiaryId: S(),
      queue: 'company_super_admins', reason: 'company_super_admin',
    } });
    const selected = { ...tenant.users.superAdmin, accessibleSubsidiaryIds: [S(), T()], membership: { kind: 'company' as const, subsidiaryId: S(), authorityRootId: S() } };
    const local = { ...await reportingSuperAdmin(), membership: { kind: 'company' as const, subsidiaryId: T(), authorityRootId: T() } };
    const queue = async (user: RequestUser) => (await decisions().listPage(user, { awaitingMyDecision: true } as never)).items.map(row => row.id);
    expect(await queue(selected)).toContain(record.id);
    expect(await queue(local)).not.toContain(record.id);
    await expect(decisions().approve(local, record.id, submittedAt.toISOString())).rejects.toMatchObject({ response: { code: 'not_record_approver' } });
    const approved = await decisions().approve(selected, record.id, submittedAt.toISOString());
    expect(approved).toMatchObject({ status: 'approved', subsidiaryId: T() });
  });

  it("the company's super_admin approves; a super_admin of the reporter's other company is answered record_not_found; the queue lists it for the right reader", async () => {
    const { record, seen } = await submittedByReporter();
    const other = await reportingSuperAdmin();
    const mine = await decisions().listPage(tenant.users.superAdmin, { awaitingMyDecision: true } as never);
    expect(mine.items.map((r) => r.id)).toContain(record.id);
    expect(mine.items.find((r) => r.id === record.id)).toMatchObject({ approver: 'super_admin', entryParty: 'central_reporter', reportedBySubsidiaryId: S() });
    const theirs = await decisions().listPage(other, { awaitingMyDecision: true } as never);
    expect(theirs.items.map((r) => r.id)).not.toContain(record.id);
    await expect(decisions().approve(other, record.id, seen)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'record_not_found' }) });
    const approved = await decisions().approve(tenant.users.superAdmin, record.id, seen);
    expect(approved).toMatchObject({ status: 'approved', subsidiaryId: S(), entryParty: 'central_reporter' });
    expect((await stored(record.id)).entryParty).toBe('central_reporter');
  });

  it('the masterkey decides when the company has no active super_admin', async () => {
    const { record, seen } = await submittedByReporter();
    await owner.profile.update({ where: { id: tenant.users.superAdmin.id }, data: { disabledAt: new Date() } });
    const mine = await decisions().listPage(tenant.users.masterkey, { awaitingMyDecision: true } as never);
    expect(mine.items.map((r) => r.id)).toContain(record.id);
    const approved = await decisions().approve(tenant.users.masterkey, record.id, seen);
    expect(approved).toMatchObject({ status: 'approved', entryParty: 'central_reporter' });
  });

  it("a reporter made a super_admin of its other company after submitting is still decided by the company's super_admin", async () => {
    const { reporter, record, seen } = await submittedByReporter();
    await accessAdmin(runtime).replaceSubsidiaryAccess(tenant.users.masterkey, reporter, [{ subsidiaryId: T(), role: 'super_admin', categories: [] }]);
    expect((await owner.profile.findUniqueOrThrow({ where: { id: reporter } })).role).toBe(UserRole.super_admin);
    await expect(decisions().approve(tenant.users.masterkey, record.id, seen))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'not_record_approver' }) });
    const approved = await decisions().approve(tenant.users.superAdmin, record.id, seen);
    expect(approved).toMatchObject({ status: 'approved', entryParty: 'central_reporter' });
  });

  it("a reporter who is the company's super_admin: a masterkey decides, and its own approval is refused", async () => {
    const person = await addMember(owner, tenant, UserRole.super_admin, { grants: [S()] });
    await grantRow(person.id, ['Electricity']);
    const record = await createRecord(runtime, tenant, {
      createdBy: person.id, entryParty: 'central_reporter', status: ActivityRecordStatus.submitted, submittedAt: new Date(),
    }, { priced: true });
    await attachEvidence(runtime, tenant, [record.id]);
    expect(record.entryParty).toBe('central_reporter');
    const seen = record.submittedAt!.toISOString();
    const asCompanyAdmin: RequestUser = { ...person, membership: { kind: 'company', subsidiaryId: S(), authorityRootId: S() }, grantKinds: { [S()]: 'assigned' } };
    await expect(decisions().approve(asCompanyAdmin, record.id, seen))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'self_approval_forbidden' }) });
    await expect(decisions().approve(tenant.users.superAdmin, record.id, seen))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'not_record_approver' }) });
    const queue = await decisions().listPage(tenant.users.masterkey, { awaitingMyDecision: true } as never);
    expect(queue.items.find((r) => r.id === record.id)).toMatchObject({ approver: 'masterkey' });
    const approved = await decisions().approve(tenant.users.masterkey, record.id, seen);
    expect(approved).toMatchObject({ status: 'approved', entryParty: 'central_reporter' });
  });

  it("a disabled reporter's record is taken into review and returned by the company's super_admin", async () => {
    const { reporter, record, seen } = await submittedByReporter();
    await owner.profile.update({ where: { id: reporter }, data: { disabledAt: new Date() } });
    const inReview = await decisions().startReview(tenant.users.superAdmin, record.id, seen);
    expect(inReview).toMatchObject({ status: 'under_review', entryParty: 'central_reporter' });
    const returned = await decisions().reject(tenant.users.superAdmin, record.id, 'Check the meter', seen);
    expect(returned).toMatchObject({ status: 'rejected', entryParty: 'central_reporter' });
    expect((await stored(record.id)).entryParty).toBe('central_reporter');
  });
});

describe("a central reporter's approved figure counts at the owning company (task 4.8)", () => {
  it("counts at the owning company and its ancestors, and adds nothing to the reporter's own company", async () => {
    // The owning company A sits under the root S beside the reporter's company T.
    const owning = await company('Int-test owning company');
    const reporter = await addMember(owner, tenant, UserRole.standard_user, { grants: [T()], categories: ['Water'] });
    await grantRow(reporter.id, ['Electricity'], owning);
    const record = await createRecord(runtime, tenant, { subsidiaryId: owning, createdBy: reporter.id, status: ActivityRecordStatus.approved }, { priced: true });
    expect(record).toMatchObject({ entryParty: 'central_reporter', reportedBySubsidiaryId: null });
    const figure = (record.calculation as { tCo2e: number }).tCo2e;
    expect(figure).toBeGreaterThan(0);
    const { EmissionsService } = await import('../../src/emissions/emissions.service');
    // The masterkey as the guard builds it now: every company of the organisation.
    const masterkey = { ...tenant.users.masterkey, accessibleSubsidiaryIds: [S(), T(), owning] };
    await declareReporterBoundary(runtime, masterkey, [{ subsidiaryId: owning, categories: ['Electricity'] }]);
    const answer = await new EmissionsService(runtime).rollUp(masterkey, { reportingYear: 2026 });
    const row = (id: string) => answer.rows.find((r) => r.subsidiaryId === id)!;
    expect(row(owning).own?.total).toBeCloseTo(figure, 9);
    expect(row(S()).rollUp?.total).toBeCloseTo(figure, 9);
    expect(row(T()).own?.total ?? 0).toBe(0);
    expect(row(T()).rollUp?.total ?? 0).toBe(0);
  });
});

describe('the architect review of 2026-11-26', () => {
  it('a status step is never judged again: a period stored holding both parties still submits and approves (P2-1)', async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    // A pair stored before the rule judged it: the company user's March and the reporter's March.
    const own = await storedBeforeRelease({ entryParty: 'company_user', periodValue: 'March' });
    const theirs = await storedBeforeRelease({ createdBy: reporter, reportedBySubsidiaryId: T(), entryParty: 'central_reporter', periodValue: 'March', locationId: second });
    for (const id of [own.id, theirs.id]) {
      await runtime.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.submitted } });
      await runtime.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.approved } });
    }
    expect(await owner.activityRecord.count({ where: { id: { in: [own.id, theirs.id] }, status: 'approved' } })).toBe(2);
    // An identity move into a taken period is still refused.
    const draft = await createRecord(runtime, tenant, { createdBy: reporter, periodValue: 'April', locationId: second });
    expect((await refused(runtime.activityRecord.update({ where: { id: draft.id }, data: { periodValue: 'March' } }))).state).toBe('TA026');
  });

  it('TA027 refuses a move under a stricter isolation level, which could not see a record committed meanwhile (P3-4)', async () => {
    const free = await company('Int-test free company');
    const foreign = await createApprovalTenant();
    try {
      const r = await refused(owner.$transaction(
        (tx) => tx.subsidiary.update({ where: { id: free }, data: { organisationId: foreign.organisationId, parentId: foreign.subsidiaryId } }),
        { isolationLevel: 'RepeatableRead' },
      ));
      expect(r.state).toBe('TA027');
    } finally {
      await foreign.cleanup();
    }
  });
});

describe('the QA and security reviews of 2026-11-26', () => {
  it('TA025 refuses a record carried to another company, with the column or without it (QA P2-1, security P3-2)', async () => {
    const reporter = await reporterAt(['Electricity']);
    const other = await company('Int-test destination');
    const own = await createRecord(runtime, tenant, { periodValue: 'February', category: 'Water', activityUnit: 'm3' });
    const reported = await createRecord(runtime, tenant, { createdBy: reporter });
    for (const client of [runtime, owner]) {
      // The runtime role holds no UPDATE on either column (phase3-follow-ups-group-a, D3).
      const code = client === runtime ? '42501' : 'TA025';
      expect((await refused(client.activityRecord.update({ where: { id: own.id }, data: { subsidiaryId: other, reportedBySubsidiaryId: S() } }))).state).toBe(code);
      expect((await refused(client.activityRecord.update({ where: { id: reported.id }, data: { subsidiaryId: other } }))).state).toBe(code);
    }
    // Restating the stored entity changes nothing and passes the trigger (the owner's session).
    const restated = await owner.activityRecord.update({ where: { id: own.id }, data: { reportedBySubsidiaryId: S() } });
    expect(restated.reportedBySubsidiaryId).toBeNull();
  });

  it("a change of author never changes the stored party: a masterkey's record handed to a company user stays no party's (security P3-1)", async () => {
    const reporter = await reporterAt(['Electricity']);
    const second = await site('Int-test second site');
    const mk = await createRecord(runtime, tenant, { createdBy: tenant.users.masterkey.id, periodValue: 'May' });
    await createRecord(runtime, tenant, { createdBy: reporter, periodValue: 'May', locationId: second });
    // phase3-follow-ups-group-a (item 6, D3): the runtime role may no longer
    // write the author at all — refused for lack of privilege, nothing changed.
    const byRuntime = await refused(runtime.activityRecord.update({ where: { id: mk.id }, data: { createdBy: tenant.users.standardUser.id } }));
    expect(byRuntime.state).toBe('42501');
    expect(await owner.activityRecord.findUniqueOrThrow({ where: { id: mk.id } })).toMatchObject({ createdBy: tenant.users.masterkey.id, entryParty: null });
    // The owner's session still may (TA006 exempts it); the party does not
    // move, so the record stays outside the period rule beside the reporter's May.
    const handed = await owner.activityRecord.update({ where: { id: mk.id }, data: { createdBy: tenant.users.standardUser.id } });
    expect(handed).toMatchObject({ createdBy: tenant.users.standardUser.id, entryParty: null });
    // Supplying the new author's party with it is refused as a change of party.
    const r = await refused(owner.activityRecord.update({ where: { id: mk.id }, data: { createdBy: tenant.users.standardUser.id, entryParty: 'company_user' } }));
    expect(r.state).toBe('TA025');
  });

  it("the API's own period check counts neither a super_admin's record, a voided one, nor another category's (QA Q1, Q2, Q4)", async () => {
    const reporterId = await reporterAt(['Electricity', 'Fuel']);
    // The company's own user holds Water in June (another category), a voided Electricity record in June,
    // and a super_admin holds Electricity in June.
    await createRecord(runtime, tenant, { periodValue: 'June', category: 'Water', activityUnit: 'm3' });
    const voided = await createRecord(runtime, tenant, { periodValue: 'June', status: ActivityRecordStatus.approved }, { priced: true });
    await runtime.activityRecord.update({ where: { id: voided.id }, data: { status: ActivityRecordStatus.voided, voidReason: 'int', voidedBy: tenant.users.masterkey.id, voidedAt: new Date() } });
    const second = await site('Int-test second site');
    await createRecord(runtime, tenant, { createdBy: tenant.users.superAdmin.id, periodValue: 'June', locationId: second });
    const reporter = await asReporter(reporterId, { [S()]: ['Electricity', 'Fuel'] });
    const third = await site('Int-test third site');
    const dto = {
      subsidiaryId: S(), locationId: third, reportingYear: 2026, reportingPeriod: 'monthly' as const, periodValue: 'June',
      category: 'Electricity' as const, activityValue: 100, activityUnit: 'kWh',
    };
    const preview = await lifecycleServices(runtime).records.previewCreate(reporter, dto);
    expect(preview).toMatchObject({ reportedBySubsidiaryId: S(), entryParty: 'central_reporter' });
    // …while a company user's live Electricity record in another month does close that month.
    await createRecord(runtime, tenant, { periodValue: 'July' });
    await expect(lifecycleServices(runtime).records.previewCreate(reporter, { ...dto, periodValue: 'July' }))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'single_entry_period_conflict' }) });
  });
});

describe('the exact repeat and the slot kind, through the service (QA review of the owner-review round)', () => {
  async function fuelReporter(): Promise<RequestUser> {
    return asReporter(await reporterAt(['Fuel']), { [S()]: ['Fuel'] });
  }
  const fuel = (periodValue: string, activityType: string) => ({
    subsidiaryId: S(), reportingYear: 2026, reportingPeriod: 'monthly' as const, periodValue,
    category: 'Fuel' as const, activityType, activityValue: 10, activityUnit: 'litres',
  });

  it("another activity type in the other party's period is the period rule's, not a duplicate", async () => {
    await createRecord(runtime, tenant, { category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', periodValue: 'June' });
    const user = await fuelReporter();
    await expect(lifecycleServices(runtime).records.create(user, fuel('June', 'petrol')))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'single_entry_period_conflict' }) });
    await expect(lifecycleServices(runtime).records.create(user, fuel('June', 'diesel')))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'record_duplicate' }) });
  });

  it("a typed record where an untyped one stands answers TA002's conflict before the period rule", async () => {
    await createRecord(runtime, tenant, { category: 'Fuel', activityType: null, activityUnit: 'litres', periodValue: 'July' });
    const user = await fuelReporter();
    await expect(lifecycleServices(runtime).records.create(user, fuel('July', 'diesel')))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'slot_holds_untyped' }) });
  });
});

describe("the owner's second review of WP8 (2026-11-26)", () => {
  const dto = {
    subsidiaryId: '', reportingYear: 2026, reportingPeriod: 'monthly' as const, periodValue: 'August',
    category: 'Electricity' as const, activityValue: 100, activityUnit: 'kWh',
  };
  async function asRequest(id: string, role: 'standard_user' | 'super_admin', extra: Partial<RequestUser> = {}): Promise<RequestUser> {
    const profile = await owner.profile.findUniqueOrThrow({ where: { id } });
    return { id, email: profile.email, fullName: profile.fullName, role, organisationId: tenant.organisationId, accessibleSubsidiaryIds: [S()], ...extra };
  }

  it("P1: a super_admin made a standard user of the company while its create waits writes nothing", async () => {
    const admin = await addMember(owner, tenant, UserRole.super_admin, { grants: [S()] });
    const user = await asRequest(admin.id, 'super_admin');
    const hold = holdBefore(runtime, 'PeriodLock', 'findFirst');
    const create = lifecycleServices(hold.client).records.create(user, { ...dto, subsidiaryId: S() });
    await hold.reached();
    await accessAdmin(owner).replaceSubsidiaryAccess(tenant.users.masterkey, admin.id, [{ subsidiaryId: S(), role: 'standard_user', categories: ['Electricity'] }]);
    hold.release();
    await expect(create).rejects.toMatchObject({ response: expect.objectContaining({ code: 'record_create_forbidden' }) });
    expect(await owner.activityRecord.count({ where: { createdBy: admin.id } })).toBe(0);
  });

  it('P1: an author disabled while its create waits writes nothing', async () => {
    const admin = await addMember(owner, tenant, UserRole.super_admin, { grants: [S()] });
    const user = await asRequest(admin.id, 'super_admin');
    const hold = holdBefore(runtime, 'PeriodLock', 'findFirst');
    const create = lifecycleServices(hold.client).records.create(user, { ...dto, subsidiaryId: S() });
    await hold.reached();
    await owner.profile.update({ where: { id: admin.id }, data: { disabledAt: new Date() } });
    hold.release();
    await expect(create).rejects.toMatchObject({ response: expect.objectContaining({ code: 'record_create_forbidden' }) });
    expect(await owner.activityRecord.count({ where: { createdBy: admin.id } })).toBe(0);
  });

  it("P1: a super_admin's company withdrawn while its create waits is refused as unknown", async () => {
    const other = await company('Int-test second granted company');
    const admin = await addMember(owner, tenant, UserRole.super_admin, { grants: [S(), other] });
    const user = await asRequest(admin.id, 'super_admin', { accessibleSubsidiaryIds: [S(), other] });
    const hold = holdBefore(runtime, 'PeriodLock', 'findFirst');
    const create = lifecycleServices(hold.client).records.create(user, { ...dto, subsidiaryId: S() });
    await hold.reached();
    await owner.userSubsidiaryAccess.delete({ where: accessKey(admin.id, S()) });
    hold.release();
    await expect(create).rejects.toMatchObject({ response: expect.objectContaining({ code: 'subsidiary_not_found' }) });
  });

  it("P2: a grant change that removes one company and re-ticks another waits for a create, and neither deadlocks", async () => {
    const reporterId = await reporterAt(['Electricity']);
    await declareReporterBoundary(runtime, tenant.users.masterkey, [{ subsidiaryId: S(), categories: ['Electricity', 'Fuel'] }]);
    // Its id sorts last, so a create that locked rows one by one would hold S's row
    // while it waited on this one's — the deadlock the profile lock prevents.
    const second = (await owner.subsidiary.create({
      data: { id: `ffffffff-${randomUUID().slice(9)}`, organisationId: tenant.organisationId, legalName: 'Int-test second grant company', geographyCode: 'UK' },
      select: { id: true },
    })).id;
    expect(second > S() && second > T()).toBe(true);
    await grantRow(reporterId, ['Electricity'], second);
    const user = await asReporter(reporterId, { [S()]: ['Electricity'], [second]: ['Electricity'] });
    const a = connect();
    const b = connect();
    try {
      // The grant change, held after it removed one company's row and before it re-ticks the other.
      const hold = holdBefore(a, 'UserSubsidiaryAccess', 'update');
      const change = accessAdmin(hold.client).setCentralReporterGrant(tenant.users.masterkey, reporterId, reviewedGrant(S(), ['Electricity', 'Fuel']));
      await hold.reached();
      // The create waits on the account's profile, holding none of its rows…
      const pidB = await backendPid(b);
      const create = lifecycleServices(b).records.create(user, { ...dto, subsidiaryId: S() });
      expect(await settledOrBlocked(create, pidB, observer)).toBe('blocked');
      // …so the change completes, and the create follows it.
      hold.release();
      await change;
      const record = await create;
      expect(record.entryParty).toBe('central_reporter');
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });
});

describe("the owner's third review of WP8 (2026-11-26)", () => {
  // Held at the preview's first period read, so the move is caught by the
  // preview's own re-check since the fourth review; the transaction's check
  // under the company lock is pinned by the unit spec and by the measured lock
  // (a move is a key update that waits for FOR KEY SHARE).
  it("P1: a masterkey's create whose company moved to another organisation while it waited writes nothing", async () => {
    const free = await company('Int-test moved while a masterkey writes');
    const foreign = await createApprovalTenant();
    try {
      const masterkey: RequestUser = { ...tenant.users.masterkey, accessibleSubsidiaryIds: [...tenant.users.masterkey.accessibleSubsidiaryIds, free] };
      const hold = holdBefore(runtime, 'PeriodLock', 'findFirst');
      const create = lifecycleServices(hold.client).records.create(masterkey, {
        subsidiaryId: free, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'September',
        category: 'Electricity', activityValue: 100, activityUnit: 'kWh',
      });
      await hold.reached();
      await owner.subsidiary.update({ where: { id: free }, data: { organisationId: foreign.organisationId, parentId: foreign.subsidiaryId } });
      hold.release();
      await expect(create).rejects.toMatchObject({ response: expect.objectContaining({ code: 'subsidiary_not_found' }) });
      expect(await owner.activityRecord.count({ where: { subsidiaryId: free } })).toBe(0);
    } finally {
      await foreign.cleanup();
    }
  });
});

describe("the owner's fourth review of WP8 (2026-11-26)", () => {
  it("P2: a preview whose company moved to another organisation, which locked the period, answers as unknown — not with that organisation's lock", async () => {
    const free = await company('Int-test moved while a preview reads');
    const foreign = await createApprovalTenant();
    try {
      const masterkey: RequestUser = { ...tenant.users.masterkey, accessibleSubsidiaryIds: [...tenant.users.masterkey.accessibleSubsidiaryIds, free] };
      const hold = holdBefore(runtime, 'PeriodLock', 'findFirst');
      const preview = lifecycleServices(hold.client).records.previewCreate(masterkey, {
        subsidiaryId: free, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'October',
        category: 'Electricity', activityValue: 100, activityUnit: 'kWh',
      });
      await hold.reached();
      await owner.subsidiary.update({ where: { id: free }, data: { organisationId: foreign.organisationId, parentId: foreign.subsidiaryId } });
      await owner.periodLock.create({
        data: { subsidiaryId: free, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'October', lockedBy: foreign.users.masterkey.id },
      });
      hold.release();
      await expect(preview).rejects.toMatchObject({ response: expect.objectContaining({ code: 'subsidiary_not_found' }) });
    } finally {
      await owner.periodLock.deleteMany({ where: { subsidiaryId: free } });
      await foreign.cleanup();
    }
  });
});

describe("the security review of the owner's fourth round (2026-11-26)", () => {
  it('a company that holds a record cannot move to another organisation (TA018): the lifecycle steps check the organisation as defence in depth', async () => {
    const free = await company('Int-test holding a record');
    const foreign = await createApprovalTenant();
    try {
      const masterkey: RequestUser = { ...tenant.users.masterkey, accessibleSubsidiaryIds: [...tenant.users.masterkey.accessibleSubsidiaryIds, free] };
      const records = lifecycleServices(runtime).records;
      await declareReporterBoundary(runtime, masterkey, [{ subsidiaryId: free, categories: ['Electricity'] }]);
      const draft = await records.create(masterkey, {
        subsidiaryId: free, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'November',
        category: 'Electricity', activityValue: 100, activityUnit: 'kWh',
      });
      const r = await refused(owner.subsidiary.update({ where: { id: free }, data: { organisationId: foreign.organisationId, parentId: foreign.subsidiaryId } }));
      expect(r.state).toBe('TA018');
      expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: free } })).organisationId).toBe(tenant.organisationId);
      // The record's lifecycle goes on in its own organisation.
      await expect(records.update(masterkey, draft.id, { activityValue: 250 })).resolves.toMatchObject({ activityValue: 250 });
      await records.remove(masterkey, draft.id);
    } finally {
      await foreign.cleanup();
    }
  });
});

describe('owner review of phase3 (P1): a first central reporter grant and a company user\'s record meet on one lock', () => {
  const dto = {
    subsidiaryId: '', reportingYear: 2026, reportingPeriod: 'monthly' as const, periodValue: 'July',
    category: 'Electricity' as const, activityValue: 100, activityUnit: 'kWh',
  };
  /** A standard user of T (Water) with no grant row yet: the grant below is its first. */
  const newReporter = async () => (await addMember(owner, tenant, UserRole.standard_user, { grants: [T()], categories: ['Water'] })).id;
  const firstGrant = (client: PrismaService, id: string) =>
    accessAdmin(client).setCentralReporterGrant(tenant.users.masterkey, id, reviewedGrant(S(), ['Electricity']));

  it('a record started while the first grant is open waits for it, then is refused category_entered_by_central_reporter, nothing stored', async () => {
    await declareReporterBoundary(runtime, tenant.users.masterkey, [{ subsidiaryId: S(), categories: ['Electricity'] }]);
    const reporterId = await newReporter();
    const a = connect();
    const b = connect();
    try {
      // The grant, held after its row is written and before it commits.
      const hold = holdBefore(a, 'AuditLog', 'create');
      const grant = firstGrant(hold.client, reporterId);
      await hold.reached();
      // The company's own standard user, authorised before the grant (no closed category).
      const pidB = await backendPid(b);
      const create = lifecycleServices(b).records.create(tenant.users.standardUser, { ...dto, subsidiaryId: S() });
      const state = await settledOrBlocked(create, pidB, observer);
      hold.release();
      await grant;
      expect(state).toBe('blocked');
      await expect(create).rejects.toMatchObject({ response: expect.objectContaining({ code: 'category_entered_by_central_reporter' }) });
      expect(await owner.activityRecord.count({ where: { createdBy: tenant.users.standardUser.id } })).toBe(0);
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it('a first grant given while a company user\'s record is being written waits for it: the record commits first, as the company user\'s', async () => {
    await declareReporterBoundary(runtime, tenant.users.masterkey, [{ subsidiaryId: S(), categories: ['Electricity'] }]);
    const reporterId = await newReporter();
    const a = connect();
    const b = connect();
    try {
      // The record, held at its insert: the mask was judged under the lock.
      const hold = holdBefore(b, 'ActivityRecord', 'create');
      const create = lifecycleServices(hold.client).records.create(tenant.users.standardUser, { ...dto, subsidiaryId: S(), periodValue: 'August' });
      await hold.reached();
      const pidA = await backendPid(a);
      const grant = firstGrant(a, reporterId);
      const state = await settledOrBlocked(grant, pidA, observer);
      hold.release();
      const record = await create;
      await grant;
      expect(state).toBe('blocked');
      expect(record.entryParty).toBe('company_user');
      expect((await owner.userSubsidiaryAccess.findUniqueOrThrow({ where: accessKey(reporterId, S(), 'central_reporter') })).categories).toEqual(['Electricity']);
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });
});


describe('reviewed reporter assignments', () => {
  it.each(invalidReviews)('refuses a reviewed grant without writing when %s', async reason => {
    const admin = tenant.users.masterkey;
    const target = tenant.users.standardUser.id;
    await declareReporterBoundary(runtime, admin, reporterBoundaryRows(S(), T()));
    const audits = () => owner.auditLog.count({ where: { entityId: target } });
    const before = await audits();
    await expect(accessAdmin(runtime).setCentralReporterGrant(admin, target, invalidReporterGrant(S(), T(), reason)))
      .rejects.toMatchObject({ status: 409, response: { code: 'reporter_grant_review_required' } });
    expect(await owner.userSubsidiaryAccess.count({ where: { userId: target, kind: 'central_reporter' } })).toBe(0);
    expect(await audits()).toBe(before);
  });

  it('persists the selected eligible pairs, preserves ordinary access and audits only changes', async () => {
    const admin = tenant.users.masterkey;
    const target = tenant.users.standardUser.id;
    const other = await createApprovalTenant();
    try {
      const empty = await owner.subsidiary.create({ data: {
        organisationId: tenant.organisationId, legalName: 'Undeclared', geographyCode: 'UK',
      } });
      const rows = [
        { subsidiaryId: S(), categories: ['Electricity', 'Mobile Combustion'] as const },
        { subsidiaryId: T(), categories: ['Mobile Combustion'] as const },
      ].map(row => ({ ...row, categories: [...row.categories] }));
      await new DeclarationCellsController(runtime, new AuditService(runtime)).put(admin, 2026, {
        subsidiaryId: T(), locationId: null, category: 'Electricity', applicability: 'excluded',
      });
      await declareReporterBoundary(runtime, admin, rows);
      const grant: CentralReporterGrantInput = {
        role: 'standard_user', subsidiaryIds: [S(), T(), empty.id], categories: ['Electricity', 'Mobile Combustion'],
        preview: { reportingYear: 2026, eligibleRows: rows, selectedRows: rows },
      };
      const writer = accessAdmin(runtime);
      const send = (input: CentralReporterGrantInput) => writer.setCentralReporterGrant(admin, target, input);
      const ordinary = () => owner.userSubsidiaryAccess.findMany({ where: { userId: target, kind: 'assigned' } });
      const held = await ordinary();
      const audits = () => owner.auditLog.count({ where: { entity: 'subsidiary_access', entityId: target } });
      const initial = await audits();
      await expect(send({ ...grant, preview: undefined })).rejects.toMatchObject({ response: { code: 'reporter_grant_review_required' } });
      await expect(send({ ...grant, subsidiaryIds: [other.subsidiaryId] })).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
      await send(grant);
      await send(grant);
      expect(await audits()).toBe(initial + 2);
      const saved = await owner.userSubsidiaryAccess.findMany({ where: { userId: target, kind: 'central_reporter' }, select: { subsidiaryId: true, categories: true } });
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(expect.arrayContaining(rows));
      await send({ ...grant, preview: { reportingYear: 2026, eligibleRows: rows, selectedRows: [rows[0]!] } });
      expect(await audits()).toBe(initial + 3);
      expect(await owner.userSubsidiaryAccess.findUnique({ where: accessKey(target, T(), 'central_reporter') })).toBeNull();
      expect(await ordinary()).toEqual(held);
    } finally {
      await other.cleanup();
    }
  });

  it('keeps the reviewed current grant eligible after an internal report freeze', async () => {
    const admin = tenant.users.masterkey;
    const id = await declareReporterBoundary(runtime, admin, [{ subsidiaryId: S(), categories: ['Electricity'] }]);
    const reports = new ReportDatasetsService(runtime, new AuditService(runtime));
    await reports.capture(admin, { boundaryId: id });
    await accessAdmin(runtime).setCentralReporterGrant(admin, tenant.users.standardUser.id, reviewedGrant(S(), ['Electricity']));
    expect(await owner.userSubsidiaryAccess.findUnique({ where: accessKey(tenant.users.standardUser.id, S(), 'central_reporter') })).toBeTruthy();
  });

  it('requires review when a concurrent declaration changes an eligible pair', async () => {
    const admin = tenant.users.masterkey;
    await declareReporterBoundary(runtime, admin, [{ subsidiaryId: S(), categories: ['Electricity'] }]);
    const reader = connect();
    const editor = connect();
    const hold = holdBefore(editor, 'BoundaryDeclarationCell', 'upsert');
    const edit = new DeclarationCellsController(hold.client, new AuditService(hold.client))
      .put(admin, 2026, { subsidiaryId: S(), locationId: null, category: 'Electricity', applicability: 'excluded', confirmAffectedRecords: await owner.activityRecord.count({ where: { subsidiaryId: S(), reportingYear: 2026, category: 'Electricity' } }) });
    try {
      await hold.reached();
      const pid = await backendPid(reader);
      const save = accessAdmin(reader).setCentralReporterGrant(admin, tenant.users.standardUser.id, reviewedGrant(S(), ['Electricity']));
      const refusal = expect(save).rejects.toMatchObject({ response: { code: 'reporter_grant_review_required' } });
      const state = await settledOrBlocked(save, pid, observer);
      hold.release();
      await edit;
      await refusal;
      expect(state).toBe('blocked');
      expect(await runtime.userSubsidiaryAccess.count({ where: { userId: tenant.users.standardUser.id, kind: 'central_reporter' } })).toBe(0);
    } finally {
      hold.release();
      await Promise.allSettled([edit]);
      await reader.$disconnect();
      await editor.$disconnect();
    }
  });
});
