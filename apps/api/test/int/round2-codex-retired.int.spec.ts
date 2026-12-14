import { declareEntryCategories } from './entry-declaration-fixture';
/**
 * phase3-round2-access-tree-and-upload, PR2 review fix: retirement preserves
 * historical reads; future selection and entry omit retired nodes (design
 * "Retirement preserves historical reads"; spec organisation-hierarchy
 * "future entry omits the node and historic records and reports retain it").
 * On the real database, the API on the RUNTIME role through the real
 * application:
 *  - GET /me no longer offers a retired company's tile (a masterkey's, a
 *    company role's, and the central reporter tile once every granted company
 *    is retired), yet a stale selection of it still reads;
 *  - GET /subsidiaries and /subsidiaries/:id keep a retired company, with
 *    `retiredAt`;
 *  - GET /locations omits a retired location and every location of a retired
 *    company unless `includeRetired=true`;
 *  - a new record on a retired company, or a record moved onto a retired
 *    location, is refused as `entity_closed_to_data_entry` (TA019), never a 500.
 * Synthetic tenants only, removed after each test.
 */
import { UserRole } from '@tonyai/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RequestUser } from '../../src/auth/auth.types';
import { errorCodeOf } from '../../src/common/api-error';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { addMember, connect, connectOwner, createRecord, createTenant, type Tenant } from './db';
import { startHttpApp, type Answer, type HttpApp } from './http-app';
import { lifecycleServices } from './services';
import { loadTrReleases } from './tr-releases';

let runtime: PrismaService;
let owner: PrismaService;
let http: HttpApp;
let A: Tenant;

beforeAll(async () => {
  await loadTrReleases();
  runtime = connect(4);
  owner = connectOwner(2);
  http = await startHttpApp();
}, 120_000);

afterAll(async () => {
  await http?.close();
  await Promise.all([runtime?.$disconnect(), owner?.$disconnect()]);
});

beforeEach(async () => {
  A = await createTenant();
});

afterEach(async () => {
  await A?.cleanup();
}, 60_000);

const ok = (answer: Answer, status = 200): any => {
  if (answer.status !== status) throw new Error(`expected ${status}, got ${answer.status}: ${answer.text}`);
  return answer.json;
};
const codeOf = async (p: Promise<unknown>) => errorCodeOf(await p.then(() => null, (e: unknown) => e));

/** A controlled company of A under its holding (A's first company), written by the owner. */
const company = async (name: string) =>
  (await owner.subsidiary.create({
    data: { organisationId: A.organisationId, legalName: `Int-test ${name}`, geographyCode: 'UK', nodeType: 'company', parentId: A.subsidiaryId },
    select: { id: true },
  })).id;
const site = async (subsidiaryId: string, name: string) =>
  (await owner.location.create({ data: { subsidiaryId, name: `Int-test ${name}`, geographyCode: 'UK' }, select: { id: true } })).id;
const retire = async (kind: 'company' | 'location', id: string) =>
  kind === 'company'
    ? ok(await http.call(A.users.masterkey.id, 'POST', '/company-tree/retire', { target: { kind, id } }))
    : ok(await http.call(A.users.masterkey.id, 'POST', `/locations/${id}/close`, {
      lastOperatingMonth: new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', timeZone: 'Europe/Istanbul' }).format(new Date()),
    }));
const keys = (me: { memberships: { key: string }[] }) => me.memberships.map((m) => m.key);

describe('GET /me offers a retired company no more; a stale selection still reads', () => {
  it('a masterkey: the retired company has no tile; the holding and the active company keep theirs', async () => {
    const X = await company('X');
    const Y = await company('Y');
    expect(keys(ok(await http.call(A.users.masterkey.id, 'GET', '/me')))).toEqual(expect.arrayContaining([A.subsidiaryId, X, Y]));
    await retire('company', Y);
    const me = ok(await http.call(A.users.masterkey.id, 'GET', '/me'));
    expect(keys(me)).toContain(A.subsidiaryId);
    expect(keys(me)).toContain(X);
    expect(keys(me)).not.toContain(Y);
    // A stale selection of it is still admitted for reads, and reported as selected.
    const stale = ok(await http.call(A.users.masterkey.id, 'GET', '/me', undefined, Y));
    expect(stale.selectedMembership).toBe(Y);
    expect(keys(stale)).not.toContain(Y);
  });

  it('company roles: the retired company\'s tile goes; its stale selection still reads its historic records', async () => {
    const Y = await company('Y');
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [A.otherSubsidiaryId, Y] });
    const kept = await createRecord(runtime, A, { subsidiaryId: Y, createdBy: person.id });
    expect(keys(ok(await http.call(person.id, 'GET', '/me', undefined, Y))).sort()).toEqual([A.otherSubsidiaryId, Y].sort());

    await retire('company', Y);
    const me = ok(await http.call(person.id, 'GET', '/me', undefined, Y));
    expect(keys(me)).toEqual([A.otherSubsidiaryId]);
    expect(me.selectedMembership).toBe(Y);

    // History: the record list and its detail read under the stale selection.
    const records = ok(await http.call(person.id, 'GET', '/activity-records?limit=50', undefined, Y));
    expect(records.items.map((r: { id: string }) => r.id)).toEqual([kept.id]);
    expect(ok(await http.call(person.id, 'GET', `/activity-records/${kept.id}`, undefined, Y))).toMatchObject({ id: kept.id, subsidiaryId: Y });
  });

  it('a person whose only company is retired is offered no tile; the guard still resolves it, so history reads', async () => {
    const Y = await company('Y');
    const person = await addMember(owner, A, UserRole.standard_user, { grants: [Y] });
    const kept = await createRecord(runtime, A, { subsidiaryId: Y, createdBy: person.id });
    await retire('company', Y);
    const me = ok(await http.call(person.id, 'GET', '/me'));
    expect(me.memberships).toEqual([]);
    expect(me.selectedMembership).toBe(Y);
    expect(me.accessibleSubsidiaryIds).toEqual([Y]);
    const records = ok(await http.call(person.id, 'GET', '/activity-records?limit=50'));
    expect(records.items.map((r: { id: string }) => r.id)).toEqual([kept.id]);
  });

  it('the central reporter tile stays while any granted company is active, and goes with the last', async () => {
    const X = await company('X');
    const Y = await company('Y');
    const reporter = await addMember(owner, A, UserRole.standard_user, { grants: [A.otherSubsidiaryId] });
    await owner.userSubsidiaryAccess.createMany({
      data: [X, Y].map((subsidiaryId) => ({
        userId: reporter.id, subsidiaryId, organisationId: A.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: ['Electricity'],
      })),
    });
    await retire('company', Y);
    expect(keys(ok(await http.call(reporter.id, 'GET', '/me', undefined, A.otherSubsidiaryId))).sort()).toEqual([A.otherSubsidiaryId, 'central_reporter'].sort());
    await retire('company', X);
    expect(keys(ok(await http.call(reporter.id, 'GET', '/me', undefined, A.otherSubsidiaryId)))).toEqual([A.otherSubsidiaryId]);
    // The grant still reads under its stale selection.
    expect((await http.call(reporter.id, 'GET', '/activity-records?limit=50', undefined, 'central_reporter')).status).toBe(200);
  });
});

describe('GET /subsidiaries keeps a retired company, with retiredAt', () => {
  it('the list and the detail answer it with the ISO instant; an active company with null', async () => {
    const Y = await company('Y');
    await retire('company', Y);
    const stored = await owner.subsidiary.findUniqueOrThrow({ where: { id: Y }, select: { retiredAt: true } });
    const list = ok(await http.call(A.users.masterkey.id, 'GET', '/subsidiaries')) as { id: string; retiredAt: string | null }[];
    expect(list.find((s) => s.id === Y)?.retiredAt).toBe(stored.retiredAt!.toISOString());
    expect(list.find((s) => s.id === A.subsidiaryId)?.retiredAt).toBeNull();
    expect(ok(await http.call(A.users.masterkey.id, 'GET', `/subsidiaries/${Y}`))).toMatchObject({ id: Y, retiredAt: stored.retiredAt!.toISOString() });
    expect(list.every((s) => !('retiredBy' in s))).toBe(true);
  });
});

describe('GET /locations omits retired facilities for entry; includeRetired=true reads history', () => {
  it('a retired location and every location of a retired company are omitted by default and listed with includeRetired', async () => {
    const Y = await company('Y');
    const active = await site(A.otherSubsidiaryId, 'active');
    const retiredSite = await site(A.otherSubsidiaryId, 'retired');
    const underRetired = await site(Y, 'under retired');
    await retire('location', retiredSite);
    await retire('company', Y);
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

    const entry = ok(await http.call(A.users.masterkey.id, 'GET', '/locations'));
    expect(ids(entry)).toContain(active);
    expect(ids(entry)).not.toContain(retiredSite);
    expect(ids(entry)).not.toContain(underRetired);
    expect(ids(ok(await http.call(A.users.masterkey.id, 'GET', `/locations?subsidiaryId=${Y}`)))).toEqual([]);

    const history = ok(await http.call(A.users.masterkey.id, 'GET', '/locations?includeRetired=true')) as { id: string; retiredAt: string | null }[];
    expect(ids(history)).toEqual(expect.arrayContaining([active, retiredSite, underRetired]));
    expect(history.find((l) => l.id === retiredSite)?.retiredAt).toEqual(expect.any(String));
    // Its company is retired, the location itself is not: null, and absent from entry all the same.
    expect(history.find((l) => l.id === underRetired)?.retiredAt).toBeNull();
    expect(history.find((l) => l.id === active)?.retiredAt).toBeNull();

    // The detail answers a retired location either way.
    expect(ok(await http.call(A.users.masterkey.id, 'GET', `/locations/${retiredSite}`))).toMatchObject({ id: retiredSite, retiredAt: expect.any(String) });
    // Any other value is refused, never read as either.
    const bad = await http.call(A.users.masterkey.id, 'GET', '/locations?includeRetired=false');
    expect([bad.status, bad.json?.code]).toEqual([400, 'validation_failed']);
  });

  it('includeRetired widens no scope: a super_admin still reads its granted companies only', async () => {
    const reviewer = await addMember(owner, A, UserRole.super_admin, { grants: [await company('Reviewer branch')] });
    const outside = await site(A.otherSubsidiaryId, 'outside');
    await retire('location', outside);
    const history = ok(await http.call(reviewer.id, 'GET', '/locations?includeRetired=true')) as { id: string }[];
    expect(history.map((l) => l.id)).not.toContain(outside);
  });
});

describe('entry on a retired node is refused with its code (TA019), never a 500', () => {
  beforeEach(() => declareEntryCategories(owner, A, [2026], ['Electricity']));
  const s = () => lifecycleServices(runtime);

  it('a new record on a retired company: entity_closed_to_data_entry; nothing written', async () => {
    const Y = await company('Y');
    await retire('company', Y);
    const mk: RequestUser = { ...A.users.masterkey, accessibleSubsidiaryIds: [...A.users.masterkey.accessibleSubsidiaryIds, Y] };
    const before = await owner.activityRecord.count({ where: { subsidiaryId: Y } });
    expect(await codeOf(s().records.create(mk, {
      subsidiaryId: Y, locationId: null, reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'March',
      category: 'Electricity', activityValue: 100, activityUnit: 'kWh',
    } as never))).toBe('entity_closed_to_data_entry');
    expect(await owner.activityRecord.count({ where: { subsidiaryId: Y } })).toBe(before);
  });

  it('moving a draft onto a retired location: entity_closed_to_data_entry, the record unchanged', async () => {
    const target = await site(A.subsidiaryId, 'retired target');
    const record = await createRecord(runtime, A, { createdBy: A.users.standardUser.id }, { priced: true });
    await retire('location', target);
    expect(await codeOf(s().records.update(A.users.standardUser, record.id, { locationId: target }))).toBe('entity_closed_to_data_entry');
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: record.id } })).locationId).toBeNull();
  });

  it('a record already on a retired location keeps it, and its other edits pass', async () => {
    const held = await site(A.subsidiaryId, 'held');
    const record = await createRecord(runtime, A, { createdBy: A.users.standardUser.id, locationId: held }, { priced: true });
    await retire('location', held);
    const edited = await s().records.update(A.users.standardUser, record.id, { activityValue: 150 });
    expect(edited).toMatchObject({ id: record.id, locationId: held });
  });
});
