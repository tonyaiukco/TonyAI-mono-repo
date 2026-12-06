import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin } from '../../test/helpers';
import type { PrismaService } from '../prisma/prisma.service';
import { cursorBinding, decodeCursor, encodeCursor } from '../common/keyset-cursor';
import { membershipRows, toUserSummary, USERS_SORT, UsersQueryService } from './users-query.service';

describe('the users cursor (LP4-05 contract, the shared keyset helper)', () => {
  const binding = cursorBinding(USERS_SORT, {});

  it('round-trips the sort key — the membership start to the microsecond — and carries no address, name or tenant', () => {
    const key = ['2026-10-10T10:00:00.123456Z', randomUUID()] as const;
    const raw = encodeCursor(USERS_SORT, binding, key);
    expect(decodeCursor(USERS_SORT, binding, raw)).toEqual([...key]);
    expect(JSON.parse(Buffer.from(raw, 'base64url').toString())).toEqual({
      v: 2, k: 'users', b: binding, s: [key[0], key[1]],
    });
  });

  it("refuses a cursor of the profile-ordered sort before PR2 review #7 (400, as any foreign cursor)", () => {
    const old = {
      endpoint: 'users', table: 'profiles', name: 'newest',
      keys: [{ field: 'createdAt', kind: 'timestamp3', direction: 'desc' }, { field: 'id', kind: 'uuid', direction: 'desc' }],
    } as const;
    const raw = encodeCursor(old as never, cursorBinding(old as never, {}), [new Date('2026-10-10T10:00:00.123Z'), randomUUID()]);
    expect(() => decodeCursor(USERS_SORT, binding, raw)).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'validation_failed' }) }),
    );
  });

  it('refuses a version-1 cursor of the list before PR C', () => {
    const v1 = Buffer.from(JSON.stringify({ v: 1, k: 'users', t: '2026-10-10T10:00:00.000Z', i: randomUUID() })).toString('base64url');
    expect(() => decodeCursor(USERS_SORT, binding, v1)).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'validation_failed' }) }),
    );
  });
});

type Row = Parameters<typeof toUserSummary>[0];

type LegacyInvitation = { status: 'pending' | 'sent' | 'accepted' | 'revoked' } | null;
type Membership = Row['organisationMemberships'][number];

/**
 * PR2: the reader's organisation's membership — its role, acceptance and
 * latest generation — from a fixture's invitation status: none (seeded) or
 * accepted reads accepted; any other is pending with an open (or cancelled)
 * generation.
 */
function membershipOf(role: Row['role'], invitation: LegacyInvitation): Membership {
  const at = new Date('2026-10-01T00:00:00.000Z');
  return {
    role,
    createdAt: at,
    acceptedAt: !invitation || invitation.status === 'accepted' ? at : null,
    invitationIssuances: invitation ? [{
      language: 'en', attempts: 1, lastErrorStep: null, lastErrorCode: null, lastAttemptAt: null,
      sentAt: invitation.status === 'sent' ? at : null,
      issuedAt: at, expiryBasis: 'issuance', expiresAt: new Date('2026-10-08T00:00:00.000Z'),
      usedAt: invitation.status === 'accepted' ? at : null,
      cancelledAt: invitation.status === 'revoked' ? at : null,
      supersededAt: null,
      id: 'gen-1',
      issuedBy: null,
      audience: 'new_account',
      invitedName: null,
    }] : [],
  };
}

const baseRow = (over: Partial<Row> & { invitation?: LegacyInvitation } = {}): Row => {
  const { invitation = null, ...rest } = over;
  const row = {
    id: 'u', email: 'a@b.test', fullName: 'A', role: 'standard_user', language: 'tr', disabledAt: null,
    authSyncPendingSince: null, createdAt: new Date('2026-10-10T09:00:00.000Z'),
    subsidiaryAccess: [{ subsidiaryId: 's', categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }],
    ...rest,
  } as Row;
  return { ...row, organisationMemberships: rest.organisationMemberships ?? [membershipOf(row.role, invitation)] };
};

describe('toUserSummary', () => {
  const invitation = (status: 'pending' | 'sent' | 'accepted' | 'revoked') => ({ status });

  it('is disabled first, then invited until accepted, else active', () => {
    expect(toUserSummary(baseRow()).status).toBe('active');
    expect(toUserSummary(baseRow({ invitation: invitation('sent') })).status).toBe('invited');
    expect(toUserSummary(baseRow({ invitation: invitation('accepted') })).status).toBe('active');
    expect(toUserSummary(baseRow({ invitation: invitation('sent'), disabledAt: new Date() })).status).toBe('disabled');
  });

  it('flags a pending Auth step and reads an unsupported stored language as the default', () => {
    const s = toUserSummary(baseRow({ authSyncPendingSince: new Date(), language: 'de' }));
    expect(s).toMatchObject({
      // The membership's start, never the identity's creation (PR2 review #7).
      authSyncPending: true, language: 'en', access: [{ subsidiaryId: 's', categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }], createdAt: '2026-10-01T00:00:00.000Z',
    });
    expect(s).not.toHaveProperty('subsidiaryIds');
  });

  it('a standard user\'s categories are returned sorted and unique, unknown stored names dropped', () => {
    const s = toUserSummary(baseRow({
      subsidiaryAccess: [{ subsidiaryId: 's', categories: ['Natural Gas', 'Electricity', 'Natural Gas', 'Steam'], kind: 'assigned', role: 'standard_user' }],
    }));
    expect(s.access).toEqual([{ subsidiaryId: 's', categories: ['Electricity', 'Natural Gas'], kind: 'assigned', role: 'standard_user' }]);
  });

  it('a super_admin\'s grants carry no categories, whatever is stored', () => {
    const s = toUserSummary(baseRow({ role: 'super_admin', subsidiaryAccess: [{ subsidiaryId: 's', categories: ['Electricity'], kind: 'assigned', role: 'super_admin' }] }));
    expect(s.access).toEqual([{ subsidiaryId: 's', categories: [], kind: 'assigned', role: 'super_admin' }]);
  });

  it("decides each row's categories by the role held there, not the account's (phase3 design D1)", () => {
    const s = toUserSummary(baseRow({ role: 'super_admin', subsidiaryAccess: [
      { subsidiaryId: 'a', categories: [], kind: 'assigned', role: 'super_admin' },
      { subsidiaryId: 'b', categories: ['Electricity'], kind: 'assigned', role: 'standard_user' },
    ] }));
    expect(s.access).toEqual([
      { subsidiaryId: 'a', categories: [], kind: 'assigned', role: 'super_admin' },
      { subsidiaryId: 'b', categories: ['Electricity'], kind: 'assigned', role: 'standard_user' },
    ]);
  });

  it('a scoped reader sees only the grants inside its companies; an unscoped one all of them', () => {
    const row = baseRow({ subsidiaryAccess: [{ subsidiaryId: 'a', categories: [], kind: 'assigned', role: 'standard_user' }, { subsidiaryId: 'c', categories: ['Fuel'], kind: 'assigned', role: 'standard_user' }] });
    expect(toUserSummary(row, new Set(['a'])).access).toEqual([{ subsidiaryId: 'a', categories: [], kind: 'assigned', role: 'standard_user' }]);
    expect(toUserSummary(row, null).access.map((g) => g.subsidiaryId)).toEqual(['a', 'c']);
  });
});

// ---------------------------------------------------------------------------
// The list and the read against an in-memory organisation: the `where` the
// service builds is evaluated on plain rows (the shapes it uses: equality,
// `in`, `lt`, `OR`, `AND`, `some`/`none` on grants), so a scenario reads as
// the database would answer it. The SQL itself is proven in
// test/int/onboarding.int.spec.ts.
// ---------------------------------------------------------------------------

const ORG = 'org-1';
const A = 'sub-1'; // makeSuperAdmin is granted sub-1 and sub-2; scenarios use sub-1 as "A"
const C = 'sub-3';
const B = 'sub-4'; // a company the super_admin granted A is not granted

/** Account ids (uuids: the cursor carries one). */
const ID = {
  'su-ac': '01010101-0000-4000-8000-000000000001',
  'su-c': '02020202-0000-4000-8000-000000000002',
  'su-none': '03030303-0000-4000-8000-000000000003',
  'mk': '04040404-0000-4000-8000-000000000004',
  'aud': '05050505-0000-4000-8000-000000000005',
  'sa-other': '06060606-0000-4000-8000-000000000006',
  'foreign-su': '07070707-0000-4000-8000-000000000007',
  'sa-c-su-a': '08080808-0000-4000-8000-000000000008',
  'sa-c': '09090909-0000-4000-8000-000000000009',
  'sa-w': '0a0a0a0a-0000-4000-8000-00000000000a',
} as const;
const name = (id: string) => (Object.entries(ID).find(([, v]) => v === id) ?? [id])[0];

type Where = Record<string, unknown>;

function matches(row: Row & { organisationId: string }, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Where[]).every((w) => matches(row, w));
    if (key === 'OR') return (cond as Where[]).some((w) => matches(row, w));
    // PR2: a standing membership of the reader's organisation, with a role filter.
    if (key === 'organisationMemberships') {
      const some = (cond as { some: { organisationId: string; removedAt: null; role?: { in: string[] }; accessRemovals?: { some: RemovalWhere } } }).some;
      expect(some.removedAt).toBeNull();
      const held = memberships(row).find((m) => m.organisationId === some.organisationId);
      if (!held || (some.role && !some.role.in.includes(held.role))) return false;
      // PR2 review (item 22): a kept withdrawal of that membership, not restored.
      if (!some.accessRemovals) return true;
      const r = some.accessRemovals.some;
      expect(r.restoredAt).toBeNull();
      return removalsOf(row).some((x) => x.organisationId === some.organisationId && x.restoredAt === null
        && (typeof r.subsidiaryId === 'string' ? x.subsidiaryId === r.subsidiaryId : r.subsidiaryId.in.includes(x.subsidiaryId))
        && (r.kind === undefined || x.kind === r.kind) && (r.role === undefined || x.role === r.role));
    }
    if (key === 'subsidiaryAccess') {
      const c = cond as { none?: Where; some?: { subsidiaryId: string | { in: string[] }; organisationId?: string } };
      // phase3-round2-foundation: the rows of the reader's organisation only.
      const inOrg = (g: AccessRow, organisationId: unknown) => organisationId === undefined || (g.organisationId ?? row.organisationId) === organisationId;
      if (c.none) {
        expect(Object.keys(c.none)).toEqual(['organisationId']);
        return !row.subsidiaryAccess.some((g) => inOrg(g, c.none!.organisationId));
      }
      const wanted = c.some!.subsidiaryId;
      return row.subsidiaryAccess.some((g) => inOrg(g, c.some!.organisationId) && (typeof wanted === 'string' ? wanted === g.subsidiaryId : wanted.in.includes(g.subsidiaryId)));
    }
    const value = (row as unknown as Record<string, unknown>)[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const op = cond as { in?: unknown[]; lt?: unknown };
      if (op.in) return op.in.includes(value);
      if (op.lt !== undefined) return (value as Date | string) < (op.lt as Date | string);
      throw new Error(`unsupported condition on ${key}: ${JSON.stringify(cond)}`);
    }
    return cond instanceof Date ? (value as Date).getTime() === cond.getTime() : value === cond;
  });
}

type AccessRow = Row['subsidiaryAccess'][number] & { organisationId?: string };

type RemovalWhere = { restoredAt: null; subsidiaryId: string | { in: string[] }; kind?: string; role?: string };
/** A kept withdrawal, as `membership_access_removals` holds it. */
type Removal = {
  id: string; profileId: string; organisationId: string; subsidiaryId: string; kind: string | null; role: string | null;
  categories: string[]; categoriesKnown: boolean; source: string; removedAt: Date; removedBy: string | null; restoredAt: Date | null;
};
const removalsOf = (row: Row & { removals?: Removal[] }) => row.removals ?? [];

let seq = 0;
/**
 * An account and its access rows. Each row holds a company role (phase3
 * design D1): by default a super_admin account's company rows `super_admin`,
 * anyone else's `standard_user`, and a grant row (`central_reporter`) names
 * `standard_user`; `roles` overrides it per company.
 */
function member(
  key: keyof typeof ID,
  role: Row['role'],
  grants: Record<string, string[]> = {},
  organisationId = ORG,
  opts: {
    kinds?: Record<string, 'assigned' | 'central_reporter'>;
    roles?: Record<string, 'super_admin' | 'standard_user'>;
    /** The membership's start to the microsecond (`created_at`, Timestamptz(6)). */
    joinedAt?: string;
    /** Kept withdrawals of this organisation's membership. */
    removals?: Partial<Removal>[];
  } = {},
) {
  seq += 1;
  // The membership's start: distinct, descending in declaration order — the
  // list is newest membership first (PR2 review #7).
  const joinedAt = opts.joinedAt ?? `${new Date(Date.UTC(2026, 9, 1, 9, 0, 0, 1000 - seq)).toISOString().slice(0, 23)}000Z`;
  const row = {
    ...baseRow({
      id: ID[key],
      role,
      email: `${key}@tonyai.test`,
      // The identity's own creation runs the OTHER way: an order or cursor
      // that followed it would reverse every list here.
      createdAt: new Date(Date.UTC(2026, 9, 10, 9, 0, 0, seq)),
      subsidiaryAccess: Object.entries(grants).map(([subsidiaryId, categories]): AccessRow => {
        const kind = opts.kinds?.[subsidiaryId] ?? 'assigned';
        const rowRole = opts.roles?.[subsidiaryId]
          ?? (kind === 'assigned' && role === 'super_admin' ? 'super_admin' : 'standard_user');
        return { subsidiaryId, categories, kind, role: rowRole };
      }),
    }),
    organisationId,
    joinedAt,
    removals: (opts.removals ?? []).map((r, i): Removal => ({
      id: `${key}-removal-${i}`, profileId: ID[key], organisationId, subsidiaryId: A, kind: 'assigned', role: 'standard_user',
      categories: ['Fuel'], categoriesKnown: true, source: 'removal', removedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, i)),
      removedBy: null, restoredAt: null, ...r,
    })),
  };
  row.organisationMemberships[0]!.createdAt = new Date(`${joinedAt.slice(0, 23)}Z`);
  return row;
}

type AccessSelect = {
  select: Record<string, boolean>;
  orderBy: Record<string, 'asc' | 'desc'>[];
  where?: { organisationId?: string };
};

/**
 * What the database returns for the service's `select`: each access row
 * holds only the selected fields, in the selected order — so a field the
 * service forgets to select (e.g. the row's `role`) is missing here too.
 */
/** PR2: the account's memberships — its organisation's, plus any `joined` elsewhere. */
function memberships(row: Row & { organisationId: string; joinedAt?: string; joined?: (Omit<Membership, 'createdAt'> & { organisationId: string; createdAt?: Date; joinedAt?: string })[] }) {
  const own = { ...row.organisationMemberships[0]!, organisationId: row.organisationId, joinedAt: row.joinedAt };
  return [own, ...(row.joined ?? []).map((m) => ({ createdAt: new Date('2026-09-01T00:00:00.000Z'), ...m }))].map((m) => ({
    ...m,
    // The microsecond key `created_at` holds.
    joinedAt: m.joinedAt ?? `${m.createdAt.toISOString().slice(0, 23)}000Z`,
  }));
}

function shape(row: ReturnType<typeof member>, select: { subsidiaryAccess: AccessSelect; organisationMemberships?: { where?: { organisationId?: string } } }): Row {
  const { select: fields, orderBy, where } = select.subsidiaryAccess;
  const kept = row.subsidiaryAccess.filter((g) => where?.organisationId === undefined || ((g as AccessRow).organisationId ?? row.organisationId) === where.organisationId);
  const ordered = [...kept].sort((x, y) => {
    for (const key of orderBy) {
      const [field, direction] = Object.entries(key)[0]!;
      const a = String((x as unknown as Record<string, unknown>)[field]);
      const b = String((y as unknown as Record<string, unknown>)[field]);
      if (a !== b) return (a < b ? -1 : 1) * (direction === 'asc' ? 1 : -1);
    }
    return 0;
  });
  const projected = ordered.map((g) => Object.fromEntries(
    Object.entries(fields).filter(([, on]) => on).map(([f]) => [f, (g as unknown as Record<string, unknown>)[f]]),
  ) as unknown as AccessRow);
  const inOrganisation = select.organisationMemberships?.where?.organisationId;
  const held = memberships(row)
    .filter((m) => inOrganisation === undefined || m.organisationId === inOrganisation)
    .map(({ organisationId: _o, ...m }) => m);
  return { ...row, subsidiaryAccess: projected, organisationMemberships: held };
}

type Person = ReturnType<typeof member> & { joined?: Parameters<typeof memberships>[0]['joined'] };

/**
 * The organisation as the service reads it: the people (`profile`), each one's
 * memberships (`organisationMembership`, driving the lists since PR2 review
 * #7), kept withdrawals, and the two SQL reads the lists make — a
 * membership's microsecond key, and the memberships inside one millisecond
 * that sort after a cursor. Each is evaluated on plain rows, so a scenario
 * reads as the database would answer it.
 */
function directory(rows: Person[]) {
  type Select = { subsidiaryAccess: AccessSelect };
  const entries = () => rows.flatMap((row) => memberships(row).map((m) => ({ row, m })));
  // Prisma's `createdAt` is the millisecond; SQL orders by the microsecond.
  const before = (x: { key: string; id: string }, y: { key: string; id: string }) => x.key < y.key || (x.key === y.key && x.id < y.id);
  const matchesMembership = (e: ReturnType<typeof entries>[number], where: Where): boolean => Object.entries(where).every(([k, cond]) => {
    if (k === 'AND') return (cond as Where[]).every((w) => matchesMembership(e, w));
    if (k === 'OR') return (cond as Where[]).some((w) => matchesMembership(e, w));
    if (k === 'organisationId') return e.m.organisationId === cond;
    if (k === 'removedAt') { expect(cond).toBeNull(); return !(e.m as { removedAt?: Date | null }).removedAt; }
    if (k === 'profile') return matches(e.row, cond as Where);
    if (k === 'createdAt') return e.m.createdAt.getTime() < (cond as { lt: Date }).lt.getTime();
    if (k === 'profileId') return (cond as { in: string[] }).in.includes(e.row.id);
    throw new Error(`unsupported membership condition ${k}`);
  });
  const membershipFindMany = vi.fn(async ({ where, orderBy, take, select }: { where: Where; orderBy: unknown; take: number; select: { profile: { select: Select } } }) => {
    expect(orderBy).toEqual([{ createdAt: 'desc' }, { profileId: 'desc' }]);
    return entries()
      .filter((e) => matchesMembership(e, where))
      .sort((x, y) => (before({ key: x.m.joinedAt, id: x.row.id }, { key: y.m.joinedAt, id: y.row.id }) ? 1 : -1))
      .slice(0, take)
      .map((e) => ({ profileId: e.row.id, profile: shape(e.row, select.profile.select) }));
  });
  const queryRaw = vi.fn(async (strings: TemplateStringsArray, ...values: string[]) => {
    const sql = strings.join('?');
    if (sql.includes('to_char(')) {
      const [organisationId, profileId] = values;
      const found = entries().find((e) => e.m.organisationId === organisationId && e.row.id === profileId);
      return found ? [{ key: found.m.joinedAt }] : [];
    }
    if (sql.includes('(created_at, profile_id) < (')) { // strictly after: never the cursor's own row
      const [organisationId, floor, next, at, profileId] = values;
      expect(new Date(next!).getTime() - new Date(floor!).getTime()).toBe(1);
      return entries()
        .filter((e) => e.m.organisationId === organisationId && e.m.joinedAt.slice(0, 23) === floor!.slice(0, 23)
          && before({ key: e.m.joinedAt, id: e.row.id }, { key: at!, id: profileId! }))
        .map((e) => ({ id: e.row.id }));
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const removalFindMany = vi.fn(async ({ where }: { where: { profileId: string | { in: string[] }; organisationId: string; restoredAt: null } }) =>
    rows.flatMap((r) => removalsOf(r))
      .filter((x) => x.organisationId === where.organisationId && x.restoredAt === null
        && (typeof where.profileId === 'string' ? x.profileId === where.profileId : where.profileId.in.includes(x.profileId)))
      .sort((x, y) => y.removedAt.getTime() - x.removedAt.getTime()));
  const findMany = vi.fn(async ({ where, take, select }: { where: Where; take: number; select: Select }) =>
    rows.filter((r) => matches(r, where)).slice(0, take).map((r) => shape(r, select)));
  const findFirst = vi.fn(async ({ where, select }: { where: Where; select: Select }) => {
    const found = rows.find((r) => matches(r, where));
    return found ? shape(found, select) : null;
  });
  const service = new UsersQueryService({
    profile: { findMany, findFirst },
    organisationMembership: { findMany: membershipFindMany },
    membershipAccessRemoval: { findMany: removalFindMany },
    $queryRaw: queryRaw,
  } as unknown as PrismaService);
  return { service, findMany: membershipFindMany, findFirst, queryRaw };
}

/** The scenario "A super_admin's list" (spec access-roles). */
function scenario() {
  return directory([
    member('su-ac', 'standard_user', { [A]: ['Electricity'], [C]: ['Fuel'] }),
    member('su-c', 'standard_user', { [C]: [] }),
    member('su-none', 'standard_user'),
    member('mk', 'masterkey'),
    member('aud', 'auditor'),
    member('sa-other', 'super_admin', { [A]: [] }),
    member('foreign-su', 'standard_user', {}, 'org-2'),
  ]);
}

/** A super_admin granted only A. */
const superAdminOfA = () => makeSuperAdmin({ accessibleSubsidiaryIds: [A] });

describe('UsersQueryService — central reporter rows (inc26-central-reporter-onboarding, task 3.1)', () => {
  // A standard user whose main company is C (outside the super_admin's) with
  // a grant for A and B; a carried-over account with A and C; a masterkey
  // carrying a stray grant row with every category.
  const reporters = () => directory([
    member('su-ac', 'standard_user', { [C]: ['Water'], [A]: ['Mobile Combustion'], [B]: ['Mobile Combustion'] }, ORG, { kinds: { [A]: 'central_reporter', [B]: 'central_reporter' } }),
    member('su-c', 'standard_user', { [A]: ['Electricity'], [C]: ['Fuel'] }),
    member('mk', 'masterkey', { [A]: ['Electricity', 'Fuel'] }, ORG, { kinds: { [A]: 'central_reporter' } }),
  ]);

  it("a super_admin granted A sees a reporter's grant row for A alone — never its main company nor its other grant company", async () => {
    const { service } = reporters();
    const page = await service.list(superAdminOfA(), {});
    const reporter = page.items.find((u) => name(u.id) === 'su-ac')!;
    expect(reporter.access).toEqual([{ subsidiaryId: A, categories: ['Mobile Combustion'], kind: 'central_reporter', role: 'standard_user' }]);
    expect((await service.summary(superAdminOfA(), ID['su-ac'])).access).toEqual(reporter.access);
  });

  it('a masterkey sees every row with its kind: the main company, the grant, a carried-over account, a stray grant', async () => {
    const { service } = reporters();
    const page = await service.list(makeMasterkey({ organisationId: ORG }), {});
    const access = (key: string) => page.items.find((u) => name(u.id) === key)!.access;
    expect(access('su-ac').map((g) => [g.subsidiaryId, g.kind]).sort((x, y) => x[0]!.localeCompare(y[0]!))).toEqual(
      [[A, 'central_reporter'], [B, 'central_reporter'], [C, 'assigned']].sort((x, y) => x[0]!.localeCompare(y[0]!)),
    );
    expect(access('su-c').map((g) => g.kind)).toEqual(['assigned', 'assigned']);
    // A stray grant row on an organisation-wide account: its kind as stored,
    // and its categories, decided by the row (phase3 design D1), not the account.
    expect(access('mk')).toEqual([{ subsidiaryId: A, categories: ['Electricity', 'Fuel'], kind: 'central_reporter', role: 'standard_user' }]);
  });

  it('a super_admin company row and a grant row of the same person: the grant row keeps its categories, the company row has none', () => {
    const s = toUserSummary(baseRow({ role: 'super_admin', subsidiaryAccess: [
      { subsidiaryId: 'a', categories: ['Electricity'], kind: 'assigned', role: 'super_admin' },
      { subsidiaryId: 'a', categories: ['Fuel'], kind: 'central_reporter', role: 'standard_user' },
    ] }));
    expect(s.access).toEqual([
      { subsidiaryId: 'a', categories: [], kind: 'assigned', role: 'super_admin' },
      { subsidiaryId: 'a', categories: ['Fuel'], kind: 'central_reporter', role: 'standard_user' },
    ]);
  });

  it('reads an unknown stored kind as assigned', () => {
    const row = baseRow({ subsidiaryAccess: [{ subsidiaryId: 'a', categories: [], kind: 'owner', role: 'standard_user' }] });
    expect(toUserSummary(row).access[0]!.kind).toBe('assigned');
  });
});

describe('UsersQueryService.list — the accounts its reader administers (task 6.6)', () => {
  it('a super_admin granted A: the standard user granted A and C (shown with A alone), the one with no grant, and the other super_admin of A — nobody else', async () => {
    // phase3 design D1: the people holding a company role in its companies,
    // whatever role the account holds elsewhere.
    const { service } = scenario();
    const page = await service.list(superAdminOfA(), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['su-ac', 'su-none', 'sa-other']);
    expect(page.items[0].access).toEqual([{ subsidiaryId: A, categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }]);
    expect(page.items[1].access).toEqual([]);
    expect(page.items[2].access).toEqual([{ subsidiaryId: A, categories: [], kind: 'assigned', role: 'super_admin' }]);
    expect(page.nextCursor).toBeNull();
  });

  it('a masterkey lists every account of its organisation with every grant, and nothing of another', async () => {
    const { service } = scenario();
    const page = await service.list(makeMasterkey({ organisationId: ORG }), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['su-ac', 'su-c', 'su-none', 'mk', 'aud', 'sa-other']);
    expect(page.items[0].access.map((g) => g.subsidiaryId)).toEqual([A, C]);
  });

  it.each([
    ['standard_user', makeStandardUser()],
    ['auditor', makeAuditor()],
  ] as const)('a %s is refused as forbidden before any query', async (_role, reader) => {
    const { service, findMany } = scenario();
    await expect(service.list(reader, {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('a reader with no organisation is refused', async () => {
    const { service } = scenario();
    await expect(service.list(makeMasterkey({ organisationId: null }), {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a super_admin with no grant lists only the standard users with no grant', async () => {
    const { service } = scenario();
    const page = await service.list(makeSuperAdmin({ accessibleSubsidiaryIds: [] }), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['su-none']);
  });

  it('paging counts only the visible rows: a page of one, then the next, then the end', async () => {
    const { service, findMany } = scenario();
    const reader = superAdminOfA();
    const first = await service.list(reader, { limit: 1 });
    expect(first.items.map((u) => name(u.id))).toEqual(['su-ac']);
    expect(first.nextCursor).not.toBeNull();
    // The extra row that proves "more" is a visible one, not the hidden su-c between them.
    expect(findMany.mock.calls[0][0].take).toBe(2);
    const second = await service.list(reader, { limit: 1, cursor: first.nextCursor! });
    expect(second.items.map((u) => name(u.id))).toEqual(['su-none']);
    // The extra row is sa-other, past the hidden mk and aud.
    expect(second.nextCursor).not.toBeNull();
    const third = await service.list(reader, { limit: 1, cursor: second.nextCursor! });
    expect(third.items.map((u) => name(u.id))).toEqual(['sa-other']);
    expect(third.nextCursor).toBeNull();
  });

  it('a page as large as the visible rows has no next cursor, though hidden rows lie between them', async () => {
    const { service } = scenario();
    const page = await service.list(superAdminOfA(), { limit: 3 });
    expect(page.items).toHaveLength(3);
    expect(page.nextCursor).toBeNull();
  });
});

describe('UsersQueryService.summary — one account, as the reader\'s view shows it', () => {
  it('a super_admin reads a standard user granted A and C with A alone (the response after an access change)', async () => {
    const { service } = scenario();
    const s = await service.summary(superAdminOfA(), ID['su-ac']);
    expect(s.access).toEqual([{ subsidiaryId: A, categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }]);
  });

  it('a super_admin reads any standard user of its organisation, with no grant outside its companies', async () => {
    const { service } = scenario();
    const s = await service.summary(superAdminOfA(), ID['su-c']);
    expect(s.access).toEqual([]);
  });

  it.each(['mk', 'aud', 'foreign-su'] as const)('a super_admin reading %s answers user_not_found', async (key) => {
    const { service } = scenario();
    await expect(service.summary(superAdminOfA(), ID[key])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });

  it('a masterkey reads any account of its organisation with every grant; another organisation\'s is user_not_found', async () => {
    const { service } = scenario();
    expect((await service.summary(makeMasterkey(), ID['su-ac'])).access.map((g) => g.subsidiaryId)).toEqual([A, C]);
    expect((await service.summary(makeMasterkey(), ID['sa-other'])).access).toEqual([{ subsidiaryId: A, categories: [], kind: 'assigned', role: 'super_admin' }]);
    await expect(service.summary(makeMasterkey(), ID['foreign-su'])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });

  it.each([
    ['standard_user', makeStandardUser()],
    ['auditor', makeAuditor()],
  ] as const)('a %s is refused as forbidden', async (_role, reader) => {
    const { service, findFirst } = scenario();
    await expect(service.summary(reader, ID['su-ac'])).rejects.toBeInstanceOf(ForbiddenException);
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe('UsersQueryService — a company role decides, not the account role (phase3 design D1)', () => {
  // A person who is a super_admin in C and a standard user in A; a masterkey
  // carrying a stray grant row on A.
  const twoRoles = () => directory([
    member('sa-c-su-a', 'super_admin', { [C]: [], [A]: ['Electricity'] }, ORG, { roles: { [A]: 'standard_user' } }),
    member('mk', 'masterkey', { [A]: [] }),
    member('su-c', 'standard_user', { [C]: ['Fuel'] }),
  ]);

  it('a super_admin granted A lists a person who is a super_admin elsewhere but holds a role in A, with A alone', async () => {
    const { service } = twoRoles();
    const page = await service.list(superAdminOfA(), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['sa-c-su-a']);
    expect(page.items[0].access).toEqual([{ subsidiaryId: A, categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }]);
  });

  it('reads that person by id the same way; an organisation-wide account with a stray row on A stays user_not_found', async () => {
    const { service } = twoRoles();
    expect((await service.summary(superAdminOfA(), ID['sa-c-su-a'])).access.map((g) => g.subsidiaryId)).toEqual([A]);
    await expect(service.summary(superAdminOfA(), ID.mk)).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });

  it("a super_admin granted A is told the role held in A, never the super_admin held in C — in the list and by id (owner review P2)", async () => {
    const { service } = twoRoles();
    const [listed] = (await service.list(superAdminOfA(), {})).items;
    expect(listed).toMatchObject({ role: 'standard_user', access: [{ subsidiaryId: A, role: 'standard_user' }] });
    expect((await service.summary(superAdminOfA(), ID['sa-c-su-a'])).role).toBe('standard_user');
    // A masterkey reading the whole organisation is told the account's role.
    expect((await service.summary(makeMasterkey(), ID['sa-c-su-a'])).role).toBe('super_admin');
  });

  it('a super_admin granted A reading by id a super_admin of C alone (no row in A) is told the least company role, nothing of C', async () => {
    const { service } = directory([member('sa-c', 'super_admin', { [C]: [] })]);
    expect(await service.summary(superAdminOfA(), ID['sa-c'])).toMatchObject({ role: 'standard_user', access: [] });
  });

  it('an account with no row at all keeps the role it was given, for every reader', async () => {
    const { service } = directory([member('sa-c', 'super_admin', {})]);
    expect((await service.summary(superAdminOfA(), ID['sa-c'])).role).toBe('super_admin');
    expect((await service.summary(makeMasterkey(), ID['sa-c'])).role).toBe('super_admin');
  });

  it('a super_admin reads the other super_admin of A by id, with A alone', async () => {
    const { service } = scenario();
    expect((await service.summary(superAdminOfA(), ID['sa-other'])).access).toEqual([{ subsidiaryId: A, categories: [], kind: 'assigned', role: 'super_admin' }]);
  });
});

describe("UsersQueryService — a masterkey's selected company (phase3 design D3)", () => {
  const viewing = (subsidiaryId: string | null) => makeMasterkey({ organisationId: ORG, accessibleSubsidiaryIds: [A, B, C], viewSubsidiaryId: subsidiaryId });

  it("with A selected lists the organisation-wide roles and the people holding a role in A — with A's rows alone (owner review P2)", async () => {
    const { service } = scenario();
    const page = await service.list(viewing(A), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['su-ac', 'mk', 'aud', 'sa-other']);
    expect(page.items[0].access).toEqual([{ subsidiaryId: A, categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }]);
  });

  it("with A selected, a super_admin in C who is a standard user in A is listed as a standard user with A's row alone; with no selection, both and super_admin (owner review P2)", async () => {
    const { service } = directory([member('sa-c-su-a', 'super_admin', { [C]: [], [A]: ['Electricity'] }, ORG, { roles: { [A]: 'standard_user' } })]);
    const [viewed] = (await service.list(viewing(A), {})).items;
    expect(viewed).toMatchObject({ role: 'standard_user', access: [{ subsidiaryId: A, categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }] });
    expect(await service.summary(viewing(A), ID['sa-c-su-a'])).toMatchObject({ role: 'standard_user', access: [{ subsidiaryId: A }] });
    const [whole] = (await service.list(viewing(null), {})).items;
    expect(whole.role).toBe('super_admin');
    expect(whole.access.map((g) => g.subsidiaryId)).toEqual([A, C].sort());
  });

  it('with no selection lists the whole organisation', async () => {
    const { service } = scenario();
    const page = await service.list(viewing(null), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['su-ac', 'su-c', 'su-none', 'mk', 'aud', 'sa-other']);
  });

  it('with A selected, a central reporter grant is shown whole — its editor saves it whole — beside the company row in A alone', async () => {
    const { service } = directory([
      member('su-ac', 'standard_user', { [A]: ['Electricity'], [B]: ['Mobile Combustion'], [C]: ['Mobile Combustion'] }, ORG, { kinds: { [B]: 'central_reporter', [C]: 'central_reporter' } }),
      member('su-c', 'standard_user', { [C]: ['Fuel'] }),
    ]);
    const page = await service.list(viewing(A), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['su-ac']);
    expect(page.items[0].access.map((g) => [g.subsidiaryId, g.kind])).toEqual([[A, 'assigned'], [C, 'central_reporter'], [B, 'central_reporter']]);
  });

  it('still reads by id a person who holds no role in the selected company, with no row of another company', async () => {
    const { service } = scenario();
    expect(await service.summary(viewing(A), ID['su-c'])).toMatchObject({ role: 'standard_user', access: [] });
    expect((await service.summary(viewing(A), ID['su-none'])).access).toEqual([]);
  });

  it('a super_admin (no view) is unaffected', async () => {
    const { service } = scenario();
    const page = await service.list(superAdminOfA(), {});
    expect(page.items.map((u) => name(u.id))).toEqual(['su-ac', 'su-none', 'sa-other']);
  });
});

describe('UsersQueryService — one organisation of several (phase3-round2-foundation)', () => {
  it("never shows a person's company rows of another organisation: not in the list, not by id", async () => {
    const person = member('su-ac', 'standard_user', { [A]: ['Electricity'] });
    (person.subsidiaryAccess as AccessRow[]).push({ subsidiaryId: 'b-company', categories: ['Fuel'], kind: 'assigned', role: 'super_admin', organisationId: 'org-2' });
    const { service } = directory([person]);
    const masterkey = makeMasterkey();
    const listed = (await service.list(masterkey, {})).items.find((u) => u.id === person.id)!;
    expect(JSON.stringify(listed)).not.toContain('b-company');
    expect(JSON.stringify(await service.summary(masterkey, person.id))).not.toContain('b-company');
  });
});


describe('UsersQueryService — the membership is the key (PR2, task 1.1)', () => {
  /** Home in org-2 (an auditor there), with one standing membership of ORG as a standard user of A. */
  const visitor = () => {
    const row = member('sa-c-su-a', 'auditor', { [A]: ['Electricity'] }, 'org-2', { roles: { [A]: 'standard_user' } });
    // The access row belongs to ORG's membership, not to the home organisation.
    (row.subsidiaryAccess[0] as AccessRow).organisationId = ORG;
    return {
      ...row,
      joined: [{ organisationId: ORG, role: 'standard_user' as const, acceptedAt: new Date('2026-10-01'), invitationIssuances: [] }],
    };
  };

  it("lists a member whose home is another organisation, with this organisation's role and rows only", async () => {
    const { service } = directory([visitor(), member('mk', 'masterkey')]);
    const page = await service.list(makeMasterkey({ organisationId: ORG }), {});
    const found = page.items.find((u) => u.id === ID['sa-c-su-a']);
    expect(found).toMatchObject({ role: 'standard_user', status: 'active', access: [{ subsidiaryId: A, role: 'standard_user' }] });
  });

  it("the home organisation does not list or read the person's other organisation, and reads its own role", async () => {
    const { service } = directory([visitor()]);
    const home = await service.summary(makeMasterkey({ organisationId: 'org-2' }), ID['sa-c-su-a']);
    expect(home).toMatchObject({ role: 'auditor', access: [] });
    await expect(service.summary(makeMasterkey({ organisationId: 'org-3' }), ID['sa-c-su-a'])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });

  it("a pending membership shows invited, with its generation's expiry", async () => {
    const row = baseRow({ invitation: { status: 'sent' } });
    expect(toUserSummary(row)).toMatchObject({ status: 'invited', invitation: { status: 'sent', expiresAt: '2026-10-08T00:00:00.000Z' } });
  });
});

describe('membershipRows — the Users rows of one person (PR2, item 22)', () => {
  const removal = (over: object = {}) => ({
    id: 'rm', subsidiaryId: B, kind: 'assigned', role: 'standard_user', categories: ['Fuel'], categoriesKnown: true,
    source: 'removal', removedAt: new Date('2026-11-01T00:00:00Z'), removedBy: 'mk', restoredAt: null, ...over,
  });
  const whole = { scope: null, view: null };

  it('an active row per company, and a withdrawal not held again with its restore plan', () => {
    const row = baseRow({ subsidiaryAccess: [{ subsidiaryId: A, categories: ['Electricity'], kind: 'assigned', role: 'standard_user' }] });
    const rows = membershipRows(row, [removal()], whole);
    expect(rows.map((r) => [r.subsidiaryId, r.state, r.kind])).toEqual([[A, 'active', 'assigned'], [B, 'access_removed', 'assigned']]);
    expect(rows[1].removal?.plan).toEqual({ ready: true, grant: { subsidiaryId: B, kind: 'assigned', role: 'standard_user', categories: ['Fuel'] } });
  });

  it('a legacy withdrawal that named no role shows a null role, never one made up, and a plan that asks for it', () => {
    const rows = membershipRows(baseRow({ subsidiaryAccess: [] }), [removal({ role: null, categoriesKnown: false, categories: [], source: 'audit_backfill' })], whole);
    expect(rows).toHaveLength(1);
    const removed = rows.find((r) => r.state === 'access_removed')!;
    expect(removed.role).toBeNull();
    expect(removed.removal?.plan).toEqual({ ready: false, missing: ['role', 'categories'] });
  });

  it('projects a hidden withdrawal like a person with no visible history', () => {
    const person = baseRow({ subsidiaryAccess: [] });
    const view = { scope: new Set([A]), view: null };
    expect(membershipRows(person, [], view)).toMatchObject([{
      role: 'standard_user', subsidiaryId: null, kind: null, state: 'active', removal: null,
    }]);
    expect(membershipRows(person, [removal({ subsidiaryId: B })], view))
      .toEqual(membershipRows(person, [], view));
  });

  it('a pending membership shows its invitation; a cancelled one reads as expired', () => {
    const open = membershipRows(baseRow({ invitation: { status: 'sent' } }), [], whole, new Date('2026-10-02T00:00:00Z'));
    expect(open[0]).toMatchObject({ state: 'invitation_pending', invitation: { state: 'open', expiresAt: '2026-10-08T00:00:00.000Z' } });
    const withdrawn = membershipRows(baseRow({ subsidiaryAccess: [], invitation: { status: 'sent' } }),
      [removal()], whole, new Date('2026-10-02T00:00:00Z'));
    expect(withdrawn).toMatchObject([
      { subsidiaryId: null, state: 'invitation_pending', invitation: { state: 'open' } },
      { subsidiaryId: B, state: 'access_removed', removal: { id: 'rm' } },
    ]);
    const cancelled = membershipRows(baseRow({ invitation: { status: 'revoked' } }), [], whole, new Date('2026-10-02T00:00:00Z'));
    expect(cancelled[0]).toMatchObject({ state: 'invitation_expired', invitation: { state: 'expired' } });
    expect(membershipRows(baseRow(), [], whole)[0]).toMatchObject({ state: 'active', invitation: null });
  });

  it("a super_admin's view: its companies' standard-user rows only — no reporter grant, super_admin row or role-less withdrawal", () => {
    const row = baseRow({
      subsidiaryAccess: [
        { subsidiaryId: A, categories: [], kind: 'assigned', role: 'super_admin' },
        { subsidiaryId: B, categories: ['Fuel'], kind: 'central_reporter', role: 'standard_user' },
      ],
    });
    const rows = membershipRows(row, [removal({ subsidiaryId: A, id: 'r1' }), removal({ subsidiaryId: A, kind: 'central_reporter', id: 'r2' }), removal({ subsidiaryId: C, role: null, id: 'r3' })], { scope: new Set([A, B, C]), view: null });
    expect(rows.map((r) => [r.subsidiaryId, r.kind, r.state])).toEqual([]);
    const su = membershipRows(baseRow({ subsidiaryAccess: [{ subsidiaryId: A, categories: [], kind: 'assigned', role: 'standard_user' }] }), [removal({ subsidiaryId: B })], { scope: new Set([A]), view: null });
    expect(su.map((r) => r.subsidiaryId)).toEqual([A]);
  });

  it('an organisation-wide member is one row at the organisation, shown to a masterkey only', () => {
    const mk = baseRow({ role: 'auditor', subsidiaryAccess: [] });
    expect(membershipRows(mk, [], whole)).toEqual([expect.objectContaining({ subsidiaryId: null, role: 'auditor', kind: null, state: 'active' })]);
    expect(membershipRows(mk, [], { scope: new Set([A]), view: null })).toEqual([]);
  });
});

describe('an identity invited from another organisation (PR2, account-access)', () => {
  it("shows only what the inviter gave until it accepts — its typed name, the email's language, the membership's start — never another tenant's name, date, disabling or Auth state", () => {
    const pending = baseRow({
      invitation: { status: 'sent' }, fullName: 'Name Set Elsewhere', language: 'tr',
      createdAt: new Date('2025-01-01T00:00:00.000Z'), disabledAt: new Date('2026-11-01T00:00:00.000Z'), authSyncPendingSince: new Date(),
    });
    pending.organisationMemberships[0]!.invitationIssuances[0] = { ...pending.organisationMemberships[0]!.invitationIssuances[0]!, audience: 'existing_identity', language: 'en', invitedName: 'Typed By Inviter' };
    expect(toUserSummary(pending)).toMatchObject({
      fullName: 'Typed By Inviter', language: 'en', status: 'invited', disabledAt: null, authSyncPending: false, createdAt: '2026-10-01T00:00:00.000Z',
    });
    expect(membershipRows(pending, [], { scope: null, view: null })[0]!.fullName).toBe('Typed By Inviter');
    const accepted = baseRow({ fullName: 'Name Set Elsewhere' });
    expect(toUserSummary(accepted).fullName).toBe('Name Set Elsewhere');
  });
});

describe('UsersQueryService — ordered and paged by this organisation\'s membership (PR2 review #7)', () => {
  // Five memberships around one millisecond: a tie at the microsecond (two
  // ids), a sub-millisecond neighbour each side, and the next millisecond.
  // The identities' own creation runs the other way (see `member`).
  const micro = () => directory([
    member('su-ac', 'standard_user', {}, ORG, { joinedAt: '2026-10-10T10:00:00.123456Z' }),
    member('su-c', 'standard_user', {}, ORG, { joinedAt: '2026-10-10T10:00:00.123456Z' }),
    member('su-none', 'standard_user', {}, ORG, { joinedAt: '2026-10-10T10:00:00.123455Z' }),
    member('mk', 'masterkey', {}, ORG, { joinedAt: '2026-10-10T10:00:00.123999Z' }),
    member('aud', 'auditor', {}, ORG, { joinedAt: '2026-10-10T10:00:00.124000Z' }),
    member('sa-other', 'super_admin', {}, ORG, { joinedAt: '2026-10-10T10:00:00.122999Z' }),
  ]);
  const ORDER = ['aud', 'mk', 'su-c', 'su-ac', 'su-none', 'sa-other'];

  it('lists by the membership start, newest first, then the larger id — never by the identity\'s creation', async () => {
    const { service } = micro();
    const page = await service.list(makeMasterkey({ organisationId: ORG }), {});
    expect(page.items.map((u) => name(u.id))).toEqual(ORDER);
    // The shown date is the sort key (the millisecond of it) for everyone.
    expect(page.items.map((u) => u.createdAt)).toEqual([
      '2026-10-10T10:00:00.124Z', '2026-10-10T10:00:00.123Z', '2026-10-10T10:00:00.123Z',
      '2026-10-10T10:00:00.123Z', '2026-10-10T10:00:00.123Z', '2026-10-10T10:00:00.122Z',
    ]);
  });

  it.each([1, 2, 3, 4])('pages of %i walk every person once, across microsecond ties and sub-millisecond neighbours', async (limit) => {
    const { service } = micro();
    const reader = makeMasterkey({ organisationId: ORG });
    const seen: string[] = [];
    const keys: unknown[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await service.list(reader, { limit, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((u) => name(u.id)));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
      keys.push(JSON.parse(Buffer.from(cursor, 'base64url').toString()).s[0]);
    }
    expect(seen).toEqual(ORDER);
    // Each cursor carries a membership's microsecond start, never a profile's creation.
    for (const key of keys) expect(key).toMatch(/^2026-10-10T10:00:00\.12\d{4}Z$/);
  });

  it('the memberships list and the tree follow the same order', async () => {
    const { service } = micro();
    const reader = makeMasterkey({ organisationId: ORG });
    const firstOf = (rows: { profileId: string }[]) => [...new Set(rows.map((r) => name(r.profileId)))];
    expect(firstOf((await service.memberships(reader, {})).items)).toEqual(ORDER);
    expect(firstOf(await service.treeRows(reader))).toEqual(ORDER);
    const walked: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await service.memberships(reader, { limit: 2, ...(cursor ? { cursor } : {}) });
      walked.push(...firstOf(page.items));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(walked).toEqual(ORDER);
  });

  it("a cursor of the users list is refused by the memberships list (its binding names the view)", async () => {
    const { service } = micro();
    const reader = makeMasterkey({ organisationId: ORG });
    const { nextCursor } = await service.list(reader, { limit: 1 });
    await expect(service.memberships(reader, { limit: 1, cursor: nextCursor! })).rejects.toMatchObject({ response: { code: 'validation_failed' } });
  });
});

describe('UsersQueryService — a withdrawal the reader restores keeps the person listed (PR2 review, item 22)', () => {
  // su-ac: A withdrawn, B still held. su-c: a reporter grant at A withdrawn,
  // B held. su-none: A withdrawn and restored since, B held.
  const withdrawn = () => directory([
    member('su-ac', 'standard_user', { [B]: ['Fuel'] }, ORG, { removals: [{ subsidiaryId: A }] }),
    member('su-c', 'standard_user', { [B]: ['Fuel'] }, ORG, { removals: [{ subsidiaryId: A, kind: 'central_reporter' }] }),
    member('su-none', 'standard_user', { [B]: ['Fuel'] }, ORG, { removals: [{ subsidiaryId: A, restoredAt: new Date('2026-11-02T00:00:00Z') }] }),
    member('mk', 'masterkey'),
  ]);
  const viewingA = () => makeMasterkey({ organisationId: ORG, accessibleSubsidiaryIds: [A, B, C], viewSubsidiaryId: A });
  const superAdminOf = (id: string) => makeSuperAdmin({ accessibleSubsidiaryIds: [id] });

  it('keeps the whole reporter grant editable while reporting access within the selected company', async () => {
    const pending = member('su-none', 'standard_user');
    pending.organisationMemberships[0] = membershipOf('standard_user', { status: 'sent' });
    const disabled = member('su-ac', 'standard_user', { [A]: ['Fuel'] });
    disabled.disabledAt = new Date();
    const { service } = directory([pending, disabled,
      member('su-c', 'standard_user', { [B]: ['Fuel'] }, ORG, {
        kinds: { [B]: 'central_reporter' }, removals: [{ subsidiaryId: A }],
      }),
    ]);
    const all = await service.list(makeMasterkey({ organisationId: ORG }), {});
    expect(all.items.find((u) => u.id === disabled.id)?.accessState).toBe('disabled');
    expect(all.items.find((u) => u.id === pending.id)?.accessState).toBe('invited');
    expect(all.items.find((u) => u.id === ID['su-c'])?.accessState).toBe('active');
    const selected = await service.list(viewingA(), {});
    expect(selected.items.find((u) => u.id === ID['su-c'])).toMatchObject({ accessState: 'access_removed', access: [{ subsidiaryId: B }] });
  });

  it('distinguishes the final withdrawal, a fresh account and organisation-wide access on People', async () => {
    const { service } = directory([
      member('su-ac', 'standard_user', {}, ORG, { removals: [{ categoriesKnown: false }] }),
      member('su-none', 'standard_user'), member('mk', 'masterkey'),
    ]);
    const { items } = await service.list(makeMasterkey({ organisationId: ORG }), {});
    const byId = new Map(items.map((u) => [u.id, u]));
    expect(byId.get(ID['su-ac'])).toMatchObject({
      status: 'active', accessState: 'access_removed',
      withdrawals: [{ subsidiaryId: A, plan: { ready: false, missing: ['categories'] } }],
    });
    expect(byId.get(ID['su-none'])).toMatchObject({ accessState: 'no_access', withdrawals: [] });
    expect(byId.get(ID.mk)).toMatchObject({ accessState: 'active', access: [] });
  });

  it("A's super_admin lists the standard user whose A row was withdrawn while B's stays — and no one else", async () => {
    const { service } = withdrawn();
    expect((await service.list(superAdminOfA(), {})).items.map((u) => name(u.id))).toEqual(['su-ac']);
    // Shown with nothing of B.
    expect((await service.list(superAdminOfA(), {})).items[0]).toMatchObject({ access: [], role: 'standard_user', accessState: 'access_removed', withdrawals: [{ subsidiaryId: A, plan: { ready: true } }] });
    const rows = await service.memberships(superAdminOfA(), {});
    expect(rows.items.map((r) => [name(r.profileId), r.subsidiaryId, r.state])).toEqual([['su-ac', A, 'access_removed']]);
    expect(rows.items[0]!.removal).toMatchObject({ id: 'su-ac-removal-0', plan: { ready: true } });
    expect((await service.treeRows(superAdminOfA())).map((r) => [name(r.profileId), r.subsidiaryId, r.state])).toEqual([['su-ac', A, 'access_removed']]);
    expect((await service.membershipsOf(superAdminOfA(), ID['su-ac'])).map((r) => r.state)).toEqual(['access_removed']);
  });

  it("a withdrawn super_admin row at A is not A's super_admin's to restore: that person is not listed to it (QA re-review 22c)", async () => {
    const { service } = directory([
      member('sa-w', 'standard_user', { [B]: ['Fuel'] }, ORG, { removals: [{ subsidiaryId: A, kind: 'assigned', role: 'super_admin' }] }),
      member('mk', 'masterkey'),
    ]);
    expect((await service.list(superAdminOfA(), {})).items.map((u) => name(u.id))).toEqual([]);
    await expect(service.membershipsOf(superAdminOfA(), ID['sa-w'])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });

  it("a reporter grant's or a restored withdrawal is not A's super_admin's: still user_not_found by id", async () => {
    const { service } = withdrawn();
    for (const key of ['su-c', 'su-none'] as const) {
      await expect(service.membershipsOf(superAdminOfA(), ID[key])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    }
  });

  it('a masterkey viewing A lists every kind withdrawn at A and not restored', async () => {
    const { service } = withdrawn();
    expect((await service.list(viewingA(), {})).items.map((u) => name(u.id))).toEqual(['su-ac', 'su-c', 'mk']);
    const rows = (await service.memberships(viewingA(), {})).items.filter((r) => r.state === 'access_removed');
    expect(rows.map((r) => [name(r.profileId), r.subsidiaryId, r.kind])).toEqual([['su-ac', A, 'assigned'], ['su-c', A, 'central_reporter']]);
    expect((await service.membershipsOf(viewingA(), ID['su-c'])).map((r) => r.state)).toEqual(['access_removed']);
    await expect(service.membershipsOf(viewingA(), ID['su-none'])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });

  it("B's super_admin sees each person's B row and nothing of A; C's sees none of them", async () => {
    const { service } = withdrawn();
    const rows = (await service.memberships(superAdminOf(B), {})).items;
    expect(rows.map((r) => [name(r.profileId), r.subsidiaryId, r.state])).toEqual([
      ['su-ac', B, 'active'], ['su-c', B, 'active'], ['su-none', B, 'active'],
    ]);
    expect((await service.list(superAdminOf(C), {})).items).toEqual([]);
    await expect(service.membershipsOf(superAdminOf(C), ID['su-ac'])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
  });
});
