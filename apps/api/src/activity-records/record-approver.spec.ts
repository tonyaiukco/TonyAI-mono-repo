import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { AccountDisabledError } from '../auth/access-errors';
import { errorCodeOf, ResourceNotFoundError } from '../common/api-error';
import { SelfApprovalRefusedError, SelfReviewRefusedError } from './errors';
import {
  ACCEPTED_MEMBERSHIP,
  ACTIVE_ACCOUNT,
  approversFor,
  assertRecordApprover,
  awaitingDecisionWhere,
  companiesWithActiveSuperAdmin,
  NotRecordApproverError,
  recordReviewAssignment,
  routedApprover,
  staffedBesidesAuthor,
  routingOf,
  type DecisionKind,
  deciderFor,
} from './record-approver';
import { makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin } from '../../test/helpers';
import type { RequestUser } from '../auth/auth.types';

/**
 * The approver rule's database side (inc26-roles-approval-chain, design
 * Decision 7; tasks 7.1, 7.2, 7.4; phase3 design D6 — the approver follows the
 * author's role IN THE RECORD'S COMPANY). The pure rule (`recordApprover`,
 * `mayDecideRecord`) is the contract's; what is pinned here is what this
 * module READS to feed it — and, through a small evaluator of Prisma's where
 * objects with SQL's NULL semantics, what the filters it builds MATCH.
 */

// --- A tiny Prisma-where evaluator over fixture rows ------------------------

type Row = Record<string, unknown>;
/** Evaluate `where` against `row` the way Postgres would: a NULL never
 *  matches `in`/`notIn`, a relation filter needs the related row. */
function matches(row: Row | null | undefined, where: Record<string, unknown>): boolean {
  if (!row) return false;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Record<string, unknown>[]).some((w) => matches(row, w));
    if (key === 'AND') return (cond as Record<string, unknown>[]).every((w) => matches(row, w));
    if (key === 'NOT') {
      const list = Array.isArray(cond) ? (cond as Record<string, unknown>[]) : [cond as Record<string, unknown>];
      return list.every((w) => !matches(row, w));
    }
    const value = row[key];
    if (cond === null) return value === null || value === undefined;
    if (typeof cond === 'object' && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>;
      if ('in' in c) return value != null && (c.in as unknown[]).includes(value);
      if ('notIn' in c) return value != null && !(c.notIn as unknown[]).includes(value);
      // A to-one relation (`profile`, `invitation`).
      return matches(value as Row | null, c);
    }
    return value === cond;
  });
}

/** Prisma's `select`: a scalar by `true`, a to-one relation by `{ select }`,
 *  a to-many relation by `{ where, select }` over an array. */
function pick(row: Row | null | undefined, select: Record<string, unknown> | undefined): Row | null {
  if (!row) return null;
  if (!select) return row;
  return Object.fromEntries(
    Object.entries(select).map(([key, s]) => {
      const value = row[key];
      if (s === true) return [key, value];
      const nested = s as { where?: Record<string, unknown>; select?: Record<string, unknown> };
      if (Array.isArray(value)) {
        return [key, (value as Row[]).filter((v) => !nested.where || matches(v, nested.where)).map((v) => pick(v, nested.select))];
      }
      return [key, pick(value as Row | null, nested.select)];
    }),
  );
}

// --- Fixtures ---------------------------------------------------------------

/** One `user_subsidiary_access` row (phase3 design D1). */
interface AccessRow {
  subsidiaryId: string;
  /** `assigned`: a company role; `central_reporter`: a grant row (entry only). */
  kind?: 'assigned' | 'central_reporter';
  role: 'super_admin' | 'standard_user';
}

interface Account {
  id: string;
  /** `profiles.role`: what counts for a masterkey or an auditor (organisation-wide). */
  role: string;
  disabledAt?: Date | null;
  /** Shorthand: an `assigned` row in each company, with the account's role. */
  grants?: string[];
  /** The account's rows, spelled out (a company role per company, grant rows). */
  rows?: AccessRow[];
  /** null: never invited; otherwise the invitation's status. */
  invitation?: null | 'pending' | 'sent' | 'accepted' | 'revoked';
  organisationId?: string;
  /** phase3-round2-foundation: the membership's role there when it differs from `profiles.role` (another organisation's mirror). */
  memberRole?: string;
  /** phase3-round2-foundation: the membership of its organisation ended. */
  membershipRemoved?: boolean;
}

const ORG_WIDE = new Set(['masterkey', 'auditor']);

/**
 * PR2: the membership's acceptance, from the fixture's invitation — accepted
 * when never invited (seeded) or accepted; pending otherwise.
 */
const acceptedOf = (a: Account): Date | null =>
  a.invitation == null || a.invitation === 'accepted' ? new Date('2026-01-01') : null;

/** A db mock that answers every read from `accounts`, through the where and
 *  select each read builds — so a wrong where is a wrong answer. */
/** PR2: stored routes (`review_assignments`) and the routed-queue read, none by default. */
interface Routes {
  assignments?: Row[];
  routed?: { id: string; subsidiaryId: string; createdBy: string | null; queue: string }[];
}

function dbOf(accounts: Account[], routes: Routes = {}) {
  const profileRow = (a: Account): Row => ({
    id: a.id,
    role: a.role,
    disabledAt: a.disabledAt ?? null,
    organisationId: a.organisationId ?? 'org-1',
    invitation: a.invitation == null ? null : { status: a.invitation },
    // phase3-round2-foundation: each account's one membership, in its organisation, with its role.
    organisationMemberships: [{ organisationId: a.organisationId ?? 'org-1', role: a.memberRole ?? a.role, removedAt: a.membershipRemoved ? new Date('2026-12-01') : null, acceptedAt: acceptedOf(a) }],
  });
  const rowsOf = (a: Account): Row[] => {
    const rows: AccessRow[] = [
      ...(ORG_WIDE.has(a.role) ? [] : (a.grants ?? []).map((subsidiaryId) => ({ subsidiaryId, role: a.role as AccessRow['role'] }))),
      ...(a.rows ?? []),
    ];
    return rows.map((r) => ({
      userId: a.id,
      subsidiaryId: r.subsidiaryId,
      kind: r.kind ?? 'assigned',
      role: r.role,
      organisationId: a.organisationId ?? 'org-1',
      profile: profileRow(a),
      // phase3-round2-foundation: the membership the row belongs to.
      membership: { removedAt: a.membershipRemoved ? new Date('2026-12-01') : null, acceptedAt: acceptedOf(a) },
    }));
  };
  const accessRows = accounts.flatMap(rowsOf);
  const db = {
    reviewAssignment: { findMany: vi.fn(async () => routes.assignments ?? []) },
    $queryRaw: vi.fn(async (sql: TemplateStringsArray) => sql.join('').includes('pg_try_advisory_xact_lock_shared') ? [{ held: true }] : routes.routed ?? []),
    profile: {
      findUnique: vi.fn(async ({ where, select }: any) => {
        const a = accounts.find((x) => x.id === where.id);
        return a ? pick({ ...profileRow(a), subsidiaryAccess: rowsOf(a) }, select) : null;
      }),
      findMany: vi.fn(async ({ where, select }: any) =>
        accounts
          .map(profileRow)
          .filter((p) => matches(p, where))
          .map((p) => pick(p, select)),
      ),
    },
    organisationMembership: {
      findMany: vi.fn(async ({ where, select }: any) =>
        accounts
          .map((a) => ({
            profileId: a.id, organisationId: a.organisationId ?? 'org-1', role: a.memberRole ?? a.role,
            removedAt: a.membershipRemoved ? new Date('2026-12-01') : null, profile: profileRow(a),
          }))
          .filter((m) => matches(m, where))
          .map((m) => pick(m, select)),
      ),
    },
    userSubsidiaryAccess: {
      findMany: vi.fn(async ({ where, select, distinct }: any) => {
        const hits = accessRows.filter((r) => matches(r, where)).map((r) => pick(r, select) as Row);
        if (!distinct) return hits;
        const key = (h: Row) => (distinct as string[]).map((k) => String(h[k])).join('|');
        return [...new Map(hits.map((h) => [key(h), h])).values()];
      }),
    },
  };
  return db;
}
type Db = ReturnType<typeof dbOf>;
const asTx = (db: Db) => db as never;

const MK = 'u-mk';
const MK2 = 'u-mk-2';
const SA = 'u-sa';
const SA2 = 'u-sa-2';
const STD = 'u-std';
const AUD = 'u-aud';

/** The seed's shape: company A staffed by two super_admins, company C by none. */
function org(extra: Account[] = []): Account[] {
  return [
    { id: MK, role: 'masterkey' },
    { id: MK2, role: 'masterkey' },
    { id: SA, role: 'super_admin', grants: ['sub-a'] },
    { id: SA2, role: 'super_admin', grants: ['sub-a'] },
    { id: STD, role: 'standard_user', grants: ['sub-a', 'sub-c'] },
    { id: AUD, role: 'auditor' },
    ...extra,
  ];
}

const mk = (over: Partial<RequestUser> = {}) => makeMasterkey({ id: MK, accessibleSubsidiaryIds: ['sub-a', 'sub-c'], ...over });
const sa = (over: Partial<RequestUser> = {}) => makeSuperAdmin({ id: SA, accessibleSubsidiaryIds: ['sub-a'], ...over });
const pending = (id: string, createdBy: string, subsidiaryId = 'sub-a', status = 'submitted') => ({
  id,
  createdBy,
  subsidiaryId,
  status,
});
const FORBIDDEN = 'Only a masterkey or a super_admin may decide records';

// ---------------------------------------------------------------------------

describe('ACTIVE_ACCOUNT / companiesWithActiveSuperAdmin — "an active super_admin" (ruling R3; phase3 D6)', () => {
  it('is an account not disabled, whose membership stands and was accepted (PR2: the membership\'s acceptance)', () => {
    expect(ACTIVE_ACCOUNT).toEqual({ disabledAt: null });
    expect(ACCEPTED_MEMBERSHIP).toEqual({ removedAt: null, acceptedAt: { not: null } });
  });

  it.each([
    ['never invited (seeded, provisioned)', null, true],
    ['an accepted invitation', 'accepted', true],
    ['an invitation still pending', 'pending', false],
    ['an invitation sent, not yet opened', 'sent', false],
    ['a revoked invitation', 'revoked', false],
  ] as const)('a super_admin with %s staffs its company: %s', async (_label, invitation, staffed) => {
    const db = dbOf([{ id: SA, role: 'super_admin', grants: ['sub-c'], invitation }]);
    expect(await companiesWithActiveSuperAdmin(asTx(db), ['sub-c'])).toEqual(new Set(staffed ? ['sub-c'] : []));
  });

  it('a disabled super_admin, or a granted account of another role, staffs nothing', async () => {
    const db = dbOf([
      { id: SA, role: 'super_admin', grants: ['sub-c'], disabledAt: new Date() },
      { id: STD, role: 'standard_user', grants: ['sub-c'] },
    ]);
    expect(await companiesWithActiveSuperAdmin(asTx(db), ['sub-c'])).toEqual(new Set());
  });

  it('only a super_admin\'s company row staffs: a grant row naming super_admin, or a super_admin of another company, staffs nothing', async () => {
    const db = dbOf([
      // A central reporter whose grant row for sub-c names super_admin: entry only.
      { id: 'u-rep', role: 'standard_user', rows: [{ subsidiaryId: 'sub-c', kind: 'central_reporter', role: 'super_admin' }] },
      // A super_admin of sub-b who is a standard user in sub-c.
      { id: 'u-dual', role: 'super_admin', rows: [{ subsidiaryId: 'sub-b', role: 'super_admin' }, { subsidiaryId: 'sub-c', role: 'standard_user' }] },
    ]);
    expect(await companiesWithActiveSuperAdmin(asTx(db), ['sub-c', 'sub-b'])).toEqual(new Set(['sub-b']));
  });

  it('asks once for every company, de-duplicated and distinct, and not at all for none', async () => {
    const db = dbOf(org());
    expect(await companiesWithActiveSuperAdmin(asTx(db), ['sub-a', 'sub-c', 'sub-a'])).toEqual(new Set(['sub-a']));
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledTimes(1);
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledWith({
      where: { subsidiaryId: { in: ['sub-a', 'sub-c'] }, kind: 'assigned', role: 'super_admin', profile: ACTIVE_ACCOUNT, membership: ACCEPTED_MEMBERSHIP },
      select: { subsidiaryId: true },
      distinct: ['subsidiaryId'],
    });
    await companiesWithActiveSuperAdmin(asTx(db), []);
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('approversFor — who decides each record of a page', () => {
  it('states super_admin, masterkey (fallback), masterkey (a super_admin\'s), masterkey (a masterkey\'s), and null off the pending statuses', async () => {
    const db = dbOf(org());
    const map = await approversFor(asTx(db), [
      pending('std-a', STD, 'sub-a'),
      pending('std-c', STD, 'sub-c', 'under_review'),
      pending('sa-a', SA, 'sub-a'),
      pending('mk', MK, 'sub-a', 'under_review'),
      { ...pending('draft', STD), status: 'draft' },
      { ...pending('approved', STD), status: 'approved' },
      { ...pending('rejected', STD), status: 'rejected' },
      { ...pending('voided', STD), status: 'voided' },
      { ...pending('locked', STD), status: 'locked' },
    ], 'org-1');
    expect(Object.fromEntries(map)).toEqual({
      'std-a': 'super_admin',
      'std-c': 'masterkey',
      'sa-a': 'masterkey',
      mk: 'masterkey',
      draft: null,
      approved: null,
      rejected: null,
      voided: null,
      locked: null,
    });
  });

  it('reads the author\'s CURRENT role: since made a super_admin → masterkey; since made an auditor → super_admin', async () => {
    const db = dbOf(org([
      { id: 'u-promoted', role: 'super_admin', grants: ['sub-a'] },
      { id: 'u-auditor-now', role: 'auditor' },
    ]));
    const map = await approversFor(asTx(db), [pending('p', 'u-promoted'), pending('q', 'u-auditor-now')], 'org-1');
    expect(map.get('p')).toBe('masterkey');
    expect(map.get('q')).toBe('super_admin');
  });

  it('routes a disabled author of any role, and a profile that is gone, by the company', async () => {
    const db = dbOf(org([
      { id: 'u-mk-off', role: 'masterkey', disabledAt: new Date() },
      { id: 'u-sa-off', role: 'super_admin', disabledAt: new Date(), grants: ['sub-a'] },
    ]));
    const map = await approversFor(asTx(db), [
      pending('mk-off-a', 'u-mk-off', 'sub-a'),
      pending('sa-off-a', 'u-sa-off', 'sub-a'),
      pending('sa-off-c', 'u-sa-off', 'sub-c'),
      pending('gone-a', 'u-gone', 'sub-a'),
      pending('gone-c', 'u-gone', 'sub-c'),
    ], 'org-1');
    expect(Object.fromEntries(map)).toEqual({
      'mk-off-a': 'super_admin',
      'sa-off-a': 'super_admin',
      'sa-off-c': 'masterkey',
      'gone-a': 'super_admin',
      'gone-c': 'masterkey',
    });
  });

  it('falls back to the masterkey when the company\'s only super_admin has not accepted, or is disabled', async () => {
    for (const only of [
      { id: 'u-only', role: 'super_admin', grants: ['sub-x'], invitation: 'sent' as const },
      { id: 'u-only', role: 'super_admin', grants: ['sub-x'], disabledAt: new Date() },
    ]) {
      const db = dbOf([...org(), only]);
      expect((await approversFor(asTx(db), [pending('r', STD, 'sub-x')], 'org-1')).get('r')).toBe('masterkey');
    }
    // Accepted: the company is staffed, and the record is the super_admin's.
    const db = dbOf([...org(), { id: 'u-only', role: 'super_admin', grants: ['sub-x'], invitation: 'accepted' }]);
    expect((await approversFor(asTx(db), [pending('r', STD, 'sub-x')], 'org-1')).get('r')).toBe('super_admin');
  });

  it('a super_admin who has not accepted yet still sends their own record to the masterkey (not disabled, a super_admin there)', async () => {
    const db = dbOf([...org(), { id: 'u-new', role: 'super_admin', grants: ['sub-a'], invitation: 'sent' }]);
    expect((await approversFor(asTx(db), [pending('r', 'u-new', 'sub-a')], 'org-1')).get('r')).toBe('masterkey');
  });

  it('batches: one author query, one company-row query and one staffing query for a page of 50, whatever its mix', async () => {
    const db = dbOf(org());
    const authors = [STD, SA, MK, SA2, 'u-gone'];
    const page = Array.from({ length: 50 }, (_, i) =>
      pending(`r-${i}`, authors[i % authors.length], i % 2 ? 'sub-a' : 'sub-c', i % 3 ? 'submitted' : 'under_review'),
    );
    const map = await approversFor(asTx(db), page, 'org-1');
    expect(map.size).toBe(50);
    expect(db.profile.findMany).toHaveBeenCalledTimes(1);
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledTimes(2);
    const authorQuery = db.profile.findMany.mock.calls[0][0];
    expect([...authorQuery.where.id.in].sort()).toEqual([...authors].sort());
    // phase3-round2-foundation: the authors' memberships of the page's organisation, not their profiles' roles.
    expect(authorQuery.select).toEqual({
      id: true, disabledAt: true,
      organisationMemberships: { where: { organisationId: 'org-1' }, select: { organisationId: true, role: true, removedAt: true } },
    });
    const calls = db.userSubsidiaryAccess.findMany.mock.calls.map((c) => c[0]);
    const rowQuery = calls.find((c) => c.where.userId)!;
    const staffQuery = calls.find((c) => !c.where.userId)!;
    // The authors' COMPANY rows only — a grant row is never read for a role.
    expect(rowQuery.where.kind).toBe('assigned');
    expect([...rowQuery.where.userId.in].sort()).toEqual([...authors].sort());
    expect([...rowQuery.where.subsidiaryId.in].sort()).toEqual(['sub-a', 'sub-c']);
    expect(rowQuery.select).toEqual({ userId: true, subsidiaryId: true, role: true });
    expect([...staffQuery.where.subsidiaryId.in].sort()).toEqual(['sub-a', 'sub-c']);
  });

  it('asks nothing for a page with no pending record', async () => {
    const db = dbOf(org());
    const map = await approversFor(asTx(db), [{ ...pending('d', STD), status: 'draft' }], 'org-1');
    expect(map.get('d')).toBeNull();
    expect(db.profile.findMany).not.toHaveBeenCalled();
    expect(db.userSubsidiaryAccess.findMany).not.toHaveBeenCalled();
  });
});

describe('assertRecordApprover — the decision\'s own re-read and its refusals, in order', () => {
  const KINDS: DecisionKind[] = ['review', 'reject', 'approve'];

  it.each(KINDS)('lets the record\'s approver %s: a super_admin, a standard user\'s record in its company', async (kind) => {
    const db = dbOf(org());
    await expect(assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, kind)).resolves.toBe('super_admin');
  });

  it.each(KINDS)('lets a masterkey %s a super_admin\'s record, and a standard user\'s in an unstaffed company', async (kind) => {
    const db = dbOf(org());
    await expect(assertRecordApprover(asTx(db), mk(), { createdBy: SA, subsidiaryId: 'sub-a' }, kind)).resolves.toBe('masterkey');
    await expect(assertRecordApprover(asTx(db), mk(), { createdBy: STD, subsidiaryId: 'sub-c' }, kind)).resolves.toBe('masterkey');
  });

  it.each(KINDS)('lets a masterkey %s their own record (ruling R1)', async (kind) => {
    const db = dbOf(org());
    await expect(assertRecordApprover(asTx(db), mk(), { createdBy: MK, subsidiaryId: 'sub-a' }, kind)).resolves.toBe('masterkey');
  });

  it.each(KINDS)('refuses a masterkey who would %s a standard user\'s record in a staffed company: not_record_approver naming super_admin', async (kind) => {
    const db = dbOf(org());
    const refusal = await assertRecordApprover(asTx(db), mk(), { createdBy: STD, subsidiaryId: 'sub-a' }, kind).catch((e) => e);
    expect(refusal).toBeInstanceOf(NotRecordApproverError);
    expect(refusal.getStatus()).toBe(403);
    expect(errorCodeOf(refusal)).toBe('not_record_approver');
    expect(refusal.getResponse()).toMatchObject({ params: { approver: 'super_admin' } });
  });

  it.each(KINDS)('lets a second masterkey %s another masterkey\'s record (Phase 3, item 04)', async (kind) => {
    const db = dbOf(org());
    await expect(
      assertRecordApprover(asTx(db), mk({ id: MK2 }), { createdBy: MK, subsidiaryId: 'sub-a' }, kind),
    ).resolves.toBe('masterkey');
  });

  it.each(KINDS)('refuses a super_admin of the company who would %s a masterkey\'s record: naming masterkey', async (kind) => {
    const db = dbOf(org());
    const refusal = await assertRecordApprover(asTx(db), sa(), { createdBy: MK, subsidiaryId: 'sub-a' }, kind).catch((e) => e);
    expect(refusal).toBeInstanceOf(NotRecordApproverError);
    expect(refusal.getResponse()).toMatchObject({ params: { approver: 'masterkey' } });
  });

  it.each(KINDS)('refuses a super_admin who would %s a colleague super_admin\'s record: naming masterkey', async (kind) => {
    const db = dbOf(org());
    const refusal = await assertRecordApprover(asTx(db), sa(), { createdBy: SA2, subsidiaryId: 'sub-a' }, kind).catch((e) => e);
    expect(refusal).toBeInstanceOf(NotRecordApproverError);
    expect(refusal.getResponse()).toMatchObject({ params: { approver: 'masterkey' } });
  });

  it('a super_admin is refused its own record: self_review_forbidden, self_approval_forbidden, and a return is not_record_approver naming masterkey', async () => {
    const db = dbOf(org());
    const own = { createdBy: SA, subsidiaryId: 'sub-a' };
    await expect(assertRecordApprover(asTx(db), sa(), own, 'review')).rejects.toBeInstanceOf(SelfReviewRefusedError);
    await expect(assertRecordApprover(asTx(db), sa(), own, 'approve')).rejects.toBeInstanceOf(SelfApprovalRefusedError);
    const ret = await assertRecordApprover(asTx(db), sa(), own, 'reject').catch((e) => e);
    expect(ret).toBeInstanceOf(NotRecordApproverError);
    expect(ret.getResponse()).toMatchObject({ params: { approver: 'masterkey' } });
  });

  it('a former author, now a super_admin of the company, is refused as the author, whatever role they held', async () => {
    const db = dbOf(org([{ id: 'u-moved', role: 'super_admin', grants: ['sub-a'] }]));
    const record = { createdBy: 'u-moved', subsidiaryId: 'sub-a' };
    await expect(assertRecordApprover(asTx(db), sa({ id: 'u-moved' }), record, 'approve')).rejects.toBeInstanceOf(SelfApprovalRefusedError);
    await expect(assertRecordApprover(asTx(db), sa({ id: 'u-moved' }), record, 'review')).rejects.toBeInstanceOf(SelfReviewRefusedError);
  });

  it('a former super_admin, now a masterkey, decides their own old record as its author', async () => {
    const db = dbOf(org([{ id: 'u-up', role: 'masterkey' }]));
    await expect(
      assertRecordApprover(asTx(db), mk({ id: 'u-up' }), { createdBy: 'u-up', subsidiaryId: 'sub-a' }, 'approve'),
    ).resolves.toBe('masterkey');
  });

  describe('it re-reads the decider, so a change since authentication cannot be used', () => {
    it('a decider whose role was changed to standard_user or auditor is refused as forbidden (the role gate\'s answer)', async () => {
      for (const role of ['standard_user', 'auditor']) {
        const db = dbOf(org().map((a) => (a.id === SA ? { ...a, role } : a)));
        const refusal = await assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
        expect(refusal).toBeInstanceOf(ForbiddenException);
        expect(refusal).not.toBeInstanceOf(NotRecordApproverError);
        expect(refusal.message).toBe(FORBIDDEN);
      }
    });

    it('a masterkey demoted to super_admin since authenticating decides only as a super_admin', async () => {
      // The token says masterkey; the database says super_admin of sub-a. A
      // super_admin's record is then not theirs to decide.
      const db = dbOf(org([{ id: 'u-demoted', role: 'super_admin', grants: ['sub-a'] }]));
      const refusal = await assertRecordApprover(asTx(db), mk({ id: 'u-demoted' }), { createdBy: SA, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(NotRecordApproverError);
      expect(refusal.getResponse()).toMatchObject({ params: { approver: 'masterkey' } });
    });

    it('an author promoted to masterkey since authenticating self-decides on the role read in the transaction, not the token\'s', async () => {
      // The token still says super_admin; the database says masterkey. The
      // self check reads the re-read role (QA review: mutant M32), so the
      // record is the author's own to decide as a masterkey.
      const db = dbOf(org([{ id: 'u-promoted', role: 'masterkey' }]));
      await expect(
        assertRecordApprover(asTx(db), sa({ id: 'u-promoted' }), { createdBy: 'u-promoted', subsidiaryId: 'sub-a' }, 'approve'),
      ).resolves.toBe('masterkey');
    });

    it('deciderFor answers the decider with the role re-read in the transaction, which the audit row then names (owner\'s review)', async () => {
      // The token says masterkey; the database says super_admin of sub-a, and a
      // standard user's record there is a super_admin's to decide.
      const db = dbOf(org([{ id: 'u-moved', role: 'super_admin', grants: ['sub-a'] }]));
      const decider = await deciderFor(asTx(db), mk({ id: 'u-moved' }), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve');
      expect(decider).toMatchObject({ id: 'u-moved', role: 'super_admin' });
      const same = await deciderFor(asTx(dbOf(org())), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve');
      expect(same).toMatchObject({ id: SA, role: 'super_admin' });
    });

    it('a scoped decider\'s role is its company row\'s in the record\'s company, never profiles.role', async () => {
      // profiles.role says super_admin; the row in sub-a says standard_user.
      const db = dbOf(org([{ id: 'u-mixed', role: 'super_admin', rows: [{ subsidiaryId: 'sub-a', role: 'standard_user' }, { subsidiaryId: 'sub-b', role: 'super_admin' }] }]));
      const refusal = await assertRecordApprover(asTx(db), sa({ id: 'u-mixed' }), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect(refusal.message).toBe(FORBIDDEN);
      // profiles.role says standard_user; the row in sub-a says super_admin.
      const up = dbOf(org([{ id: 'u-row-sa', role: 'standard_user', rows: [{ subsidiaryId: 'sub-a', role: 'super_admin' }] }]));
      const decider = await deciderFor(asTx(up), makeStandardUser({ id: 'u-row-sa', accessibleSubsidiaryIds: ['sub-a'] }), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve');
      expect(decider.role).toBe('super_admin');
    });

    it('a super_admin whose grant for the company was withdrawn is answered as for an unknown record', async () => {
      const db = dbOf(org().map((a) => (a.id === SA ? { ...a, grants: ['sub-other'] } : a)));
      const refusal = await assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(ResourceNotFoundError);
      expect(errorCodeOf(refusal)).toBe('record_not_found');
      // Asked for THIS company's company row only, and its role.
      expect(db.profile.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SA },
          select: expect.objectContaining({
            subsidiaryAccess: { where: { subsidiaryId: 'sub-a', kind: 'assigned' }, select: { role: true } },
          }),
        }),
      );
    });

    it('a decider holding only a grant row in the company (even one naming super_admin) is answered as for an unknown record', async () => {
      const db = dbOf(org([{ id: 'u-rep-sa', role: 'standard_user', rows: [{ subsidiaryId: 'sub-a', kind: 'central_reporter', role: 'super_admin' }] }]));
      const refusal = await assertRecordApprover(
        asTx(db),
        sa({ id: 'u-rep-sa', membership: { kind: 'company', subsidiaryId: 'sub-a', authorityRootId: 'sub-a' } }),
        { createdBy: STD, subsidiaryId: 'sub-a' },
        'approve',
      ).catch((e) => e);
      expect(refusal).toBeInstanceOf(ResourceNotFoundError);
      expect(errorCodeOf(refusal)).toBe('record_not_found');
    });

    it('a decider since disabled, or whose profile is gone, is refused as account_disabled', async () => {
      const disabled = dbOf(org().map((a) => (a.id === SA ? { ...a, disabledAt: new Date() } : a)));
      const refusal = await assertRecordApprover(asTx(disabled), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(AccountDisabledError);
      expect(errorCodeOf(refusal)).toBe('account_disabled');
      const gone = dbOf(org().filter((a) => a.id !== SA));
      await expect(assertRecordApprover(asTx(gone), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).rejects.toBeInstanceOf(AccountDisabledError);
    });

    it('a super_admin appointed (and accepted) since the record was submitted takes it from the masterkey', async () => {
      const before = dbOf(org());
      await expect(assertRecordApprover(asTx(before), mk(), { createdBy: STD, subsidiaryId: 'sub-c' }, 'approve')).resolves.toBe('masterkey');
      const after = dbOf(org([{ id: 'u-new', role: 'super_admin', grants: ['sub-c'], invitation: 'accepted' }]));
      await expect(assertRecordApprover(asTx(after), mk(), { createdBy: STD, subsidiaryId: 'sub-c' }, 'approve')).rejects.toBeInstanceOf(NotRecordApproverError);
    });

    it('a super_admin who took a record into review and then lost the grant leaves it to another super_admin', async () => {
      const db = dbOf(org().map((a) => (a.id === SA ? { ...a, grants: [] } : a)));
      await expect(assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).rejects.toBeInstanceOf(ResourceNotFoundError);
      await expect(assertRecordApprover(asTx(db), sa({ id: SA2 }), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('super_admin');
    });

    it('reads the author\'s current role and disabled state: a masterkey author since disabled routes to the company', async () => {
      const db = dbOf(org().map((a) => (a.id === MK2 ? { ...a, disabledAt: new Date() } : a)));
      await expect(assertRecordApprover(asTx(db), sa(), { createdBy: MK2, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('super_admin');
      // …and its fellow masterkey is then not the approver.
      await expect(assertRecordApprover(asTx(db), mk(), { createdBy: MK2, subsidiaryId: 'sub-a' }, 'approve')).rejects.toBeInstanceOf(NotRecordApproverError);
    });
  });

  describe('the refusal order, pairwise', () => {
    it('disabled before the role: a disabled account whose role no longer decides hears account_disabled', async () => {
      const db = dbOf(org().map((a) => (a.id === SA ? { ...a, role: 'auditor', disabledAt: new Date() } : a)));
      await expect(assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).rejects.toBeInstanceOf(AccountDisabledError);
    });

    it('the company row before its role: a scoped decider with no row there hears not-found; with a standard user\'s row there, forbidden', async () => {
      const none = dbOf(org().map((a) => (a.id === SA ? { ...a, role: 'standard_user', grants: [] } : a)));
      await expect(assertRecordApprover(asTx(none), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).rejects.toBeInstanceOf(ResourceNotFoundError);
      const std = dbOf(org().map((a) => (a.id === SA ? { ...a, role: 'standard_user' } : a)));
      const refusal = await assertRecordApprover(asTx(std), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect(refusal).not.toBeInstanceOf(ResourceNotFoundError);
    });

    it('the central reporter membership before the row: forbidden, whatever rows are held', async () => {
      const db = dbOf(org().map((a) => (a.id === SA ? { ...a, grants: [] } : a)));
      const refusal = await assertRecordApprover(asTx(db), sa({ membership: { kind: 'central_reporter' } }), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect(refusal).not.toBeInstanceOf(ResourceNotFoundError);
      expect(refusal.message).toBe(FORBIDDEN);
    });

    it('the grant before self-approval: an author who lost the grant hears not-found', async () => {
      const db = dbOf(org().map((a) => (a.id === SA ? { ...a, grants: [] } : a)));
      await expect(assertRecordApprover(asTx(db), sa(), { createdBy: SA, subsidiaryId: 'sub-a' }, 'approve')).rejects.toBeInstanceOf(ResourceNotFoundError);
    });

    it('self-approval before not_record_approver: a super_admin\'s own record (decided by a masterkey) answers self_approval_forbidden', async () => {
      const db = dbOf(org());
      const refusal = await assertRecordApprover(asTx(db), sa(), { createdBy: SA, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(SelfApprovalRefusedError);
      expect(refusal).not.toBeInstanceOf(NotRecordApproverError);
    });

    it('self-review before not_record_approver, the same way', async () => {
      const db = dbOf(org());
      await expect(assertRecordApprover(asTx(db), sa(), { createdBy: SA, subsidiaryId: 'sub-a' }, 'review')).rejects.toBeInstanceOf(SelfReviewRefusedError);
    });
  });

  it('reads the decider, the author and the company in one round, the author only when there is one', async () => {
    const db = dbOf(org());
    await assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve');
    expect(db.profile.findUnique).toHaveBeenCalledTimes(1);
    expect(db.profile.findUnique).toHaveBeenCalledWith({
      where: { id: SA },
      select: {
        disabledAt: true,
        subsidiaryAccess: { where: { subsidiaryId: 'sub-a', kind: 'assigned' }, select: { role: true } },
        // phase3-round2-foundation: the decider's membership of the request's organisation.
        organisationMemberships: { where: { organisationId: 'org-1' }, select: { role: true, removedAt: true, acceptedAt: true, organisation: { select: { offboardedAt: true } } } },
      },
    });
    expect(db.profile.findMany).toHaveBeenCalledTimes(1);
    expect(db.profile.findMany.mock.calls[0][0].where).toEqual({ id: { in: [STD] } });
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledTimes(2);
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledWith({
      where: { userId: { in: [STD] }, subsidiaryId: { in: ['sub-a'] }, kind: 'assigned' },
      select: { userId: true, subsidiaryId: true, role: true },
    });
    db.profile.findUnique.mockClear();
    db.profile.findMany.mockClear();
    db.userSubsidiaryAccess.findMany.mockClear();
    await assertRecordApprover(asTx(db), mk(), { createdBy: null, subsidiaryId: 'sub-c' }, 'approve');
    expect(db.profile.findUnique).toHaveBeenCalledTimes(1);
    expect(db.profile.findMany).not.toHaveBeenCalled();
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('awaitingDecisionWhere — the review queue\'s default view as a filter', () => {
  /** The organisation's pending records, as rows the evaluator can match. */
  const rows = [
    pending('std-a', STD, 'sub-a'),
    pending('own-sa', SA, 'sub-a'),
    pending('sa2-a', SA2, 'sub-a', 'under_review'),
    pending('own-mk', MK, 'sub-a'),
    pending('std-c', STD, 'sub-c'),
    pending('mk2', MK2, 'sub-c'),
    pending('aud-a', AUD, 'sub-a'),
    pending('gone-c', 'u-gone', 'sub-c'),
    { ...pending('draft-a', STD, 'sub-a'), status: 'draft' },
    { ...pending('approved-c', STD, 'sub-c'), status: 'approved' },
  ];
  const listed = (where: Record<string, unknown>) => rows.filter((r) => matches(r, where)).map((r) => r.id);

  it('a super_admin\'s default queue: the company\'s standard user record, not its own nor a colleague super_admin\'s', async () => {
    const db = dbOf(org());
    const where = await awaitingDecisionWhere(asTx(db), sa());
    expect(where).not.toBeNull();
    // `aud-a`: an author since made an auditor is routed like a standard user.
    expect(listed(where!)).toEqual(['std-a', 'aud-a']);
  });

  it('a masterkey\'s default queue: a super_admin\'s, its own, another masterkey\'s, and a standard user\'s in an unstaffed company — not a staffed company\'s', async () => {
    const db = dbOf(org());
    const where = await awaitingDecisionWhere(asTx(db), mk());
    expect(listed(where!)).toEqual(['own-sa', 'sa2-a', 'own-mk', 'std-c', 'mk2', 'gone-c']);
  });

  it('the second masterkey\'s queue lists the same records as the first\'s (Phase 3, item 04)', async () => {
    const db = dbOf(org());
    const first = listed((await awaitingDecisionWhere(asTx(db), mk()))!);
    const second = listed((await awaitingDecisionWhere(asTx(db), mk({ id: MK2 })))!);
    expect(second).toEqual(first);
  });

  it('agrees with approversFor on every pending row, for both deciders', async () => {
    const db = dbOf(org());
    const approvers = await approversFor(asTx(db), rows, 'org-1');
    const mkWhere = (await awaitingDecisionWhere(asTx(db), mk()))!;
    const saWhere = (await awaitingDecisionWhere(asTx(db), sa()))!;
    for (const r of rows.filter((x) => x.status === 'submitted' || x.status === 'under_review')) {
      const approver = approvers.get(r.id);
      const mkDecides = approver === 'masterkey';
      const saDecides = approver === 'super_admin' && r.createdBy !== SA && r.subsidiaryId === 'sub-a';
      expect(matches(r, mkWhere), `masterkey on ${r.id}`).toBe(mkDecides);
      expect(matches(r, saWhere), `super_admin on ${r.id}`).toBe(saDecides);
    }
  });

  it('a disabled masterkey\'s pending record goes to the company\'s super_admin', async () => {
    const db = dbOf(org().map((a) => (a.id === MK2 ? { ...a, disabledAt: new Date() } : a)));
    const record = pending('mk2-off-a', MK2, 'sub-a');
    expect(matches(record, (await awaitingDecisionWhere(asTx(db), sa()))!)).toBe(true);
    expect(matches(record, (await awaitingDecisionWhere(asTx(db), mk()))!)).toBe(false);
  });

  it('reads the organisation\'s active masterkeys and super_admin company rows, keyed by the caller\'s organisation', async () => {
    const db = dbOf(org([
      { id: 'u-other-org-mk', role: 'masterkey', organisationId: 'org-2' },
      { id: 'u-other-org-sa', role: 'super_admin', organisationId: 'org-2', grants: ['sub-c'] },
    ]));
    const where = (await awaitingDecisionWhere(asTx(db), mk()))!;
    // phase3-round2-foundation: the organisation's masterkey memberships.
    expect(db.organisationMembership.findMany).toHaveBeenCalledWith({
      where: { organisationId: 'org-1', role: 'masterkey', removedAt: null, profile: { disabledAt: null } },
      select: { profileId: true },
    });
    expect(db.userSubsidiaryAccess.findMany).toHaveBeenCalledWith({
      where: { organisationId: 'org-1', kind: 'assigned', role: 'super_admin', profile: { disabledAt: null }, membership: { removedAt: null } },
      select: { userId: true, subsidiaryId: true, membership: { select: { acceptedAt: true } } },
    });
    // Another organisation's super_admin does not staff sub-c here, nor route its records.
    expect(listed(where)).toEqual(['own-sa', 'sa2-a', 'own-mk', 'std-c', 'mk2', 'gone-c']);
    expect(JSON.stringify(where)).not.toContain('u-other-org');
  });

  it.each([
    ['a standard user', makeStandardUser()],
    ['an auditor', makeAuditor()],
    ['an organisation-less masterkey', makeMasterkey({ organisationId: null as never })],
  ] as const)('is null for %s, who decides nothing — and asks nothing', async (_label, user) => {
    const db = dbOf(org());
    expect(await awaitingDecisionWhere(asTx(db), user)).toBeNull();
    expect(db.profile.findMany).not.toHaveBeenCalled();
    expect(db.userSubsidiaryAccess.findMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// phase3 design D6: a person's role is held per company, so the approver
// follows the role the author holds IN THE RECORD'S COMPANY — a role held in
// another company, or a central reporter's grant row, counts for nothing.
// ---------------------------------------------------------------------------

describe('the approver follows the author\'s role in the record\'s company (phase3 D6)', () => {
  const DUAL = 'u-dual'; // a super_admin of sub-b and a standard user of sub-a

  const dualOrg = (profileRole = 'standard_user') => org([
    { id: DUAL, role: profileRole, rows: [{ subsidiaryId: 'sub-b', role: 'super_admin' }, { subsidiaryId: 'sub-a', role: 'standard_user' }] },
  ]);

  it.each(['standard_user', 'super_admin'])(
    'a super_admin in B and standard user in A (profiles.role %s): their record for A is decided by A\'s super_admin, for B by a masterkey',
    async (profileRole) => {
      const db = dbOf(dualOrg(profileRole));
      const map = await approversFor(asTx(db), [pending('dual-a', DUAL, 'sub-a'), pending('dual-b', DUAL, 'sub-b')], 'org-1');
      expect(Object.fromEntries(map)).toEqual({ 'dual-a': 'super_admin', 'dual-b': 'masterkey' });
      await expect(assertRecordApprover(asTx(db), sa(), { createdBy: DUAL, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('super_admin');
      const refusal = await assertRecordApprover(asTx(db), mk(), { createdBy: DUAL, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(NotRecordApproverError);
      expect(refusal.getResponse()).toMatchObject({ params: { approver: 'super_admin' } });
      await expect(assertRecordApprover(asTx(db), mk(), { createdBy: DUAL, subsidiaryId: 'sub-b' }, 'approve')).resolves.toBe('masterkey');
    },
  );

  it('the author\'s role in A changed to super_admin after submitting → a masterkey decides', async () => {
    const db = dbOf(org().map((a) => (a.id === STD ? { ...a, grants: ['sub-c'], rows: [{ subsidiaryId: 'sub-a', role: 'super_admin' as const }] } : a)));
    expect((await approversFor(asTx(db), [pending('p', STD, 'sub-a')], 'org-1')).get('p')).toBe('masterkey');
    await expect(assertRecordApprover(asTx(db), mk(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('masterkey');
    const refusal = await assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
    expect(refusal).toBeInstanceOf(NotRecordApproverError);
    expect(refusal.getResponse()).toMatchObject({ params: { approver: 'masterkey' } });
  });

  it('the author\'s row in A withdrawn → A\'s super_admin decides (even if they are a super_admin elsewhere)', async () => {
    const db = dbOf(org().map((a) => (a.id === STD ? { ...a, grants: ['sub-c'], rows: [{ subsidiaryId: 'sub-b', role: 'super_admin' as const }] } : a)));
    expect((await approversFor(asTx(db), [pending('p', STD, 'sub-a')], 'org-1')).get('p')).toBe('super_admin');
    await expect(assertRecordApprover(asTx(db), sa(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('super_admin');
    await expect(assertRecordApprover(asTx(db), mk(), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve')).rejects.toBeInstanceOf(NotRecordApproverError);
  });

  it('a masterkey\'s queue lists a super_admin author\'s record only for the company where they are super_admin', async () => {
    const db = dbOf(dualOrg());
    const records = [pending('dual-a', DUAL, 'sub-a'), pending('dual-b', DUAL, 'sub-b'), pending('std-a', STD, 'sub-a')];
    const mkWhere = (await awaitingDecisionWhere(asTx(db), mk({ accessibleSubsidiaryIds: ['sub-a', 'sub-b', 'sub-c'] })))!;
    expect(records.filter((r) => matches(r, mkWhere)).map((r) => r.id)).toEqual(['dual-b']);
    const saWhere = (await awaitingDecisionWhere(asTx(db), sa()))!;
    expect(records.filter((r) => matches(r, saWhere)).map((r) => r.id)).toEqual(['dual-a', 'std-a']);
    // The person, under their B membership, sees nothing of A — and not their own record of B.
    const dualWhere = (await awaitingDecisionWhere(asTx(db), sa({ id: DUAL, accessibleSubsidiaryIds: ['sub-b'], membership: { kind: 'company', subsidiaryId: 'sub-b', authorityRootId: 'sub-b' } })))!;
    expect(records.filter((r) => matches(r, dualWhere)).map((r) => r.id)).toEqual([]);
  });

  it('the queues agree with approversFor across per-company roles, unaccepted super_admins and central reporters', async () => {
    const db = dbOf([
      ...dualOrg(),
      { id: 'u-sa-new', role: 'super_admin', rows: [{ subsidiaryId: 'sub-d', role: 'super_admin' }], invitation: 'sent' },
      { id: 'u-rep', role: 'standard_user', rows: [{ subsidiaryId: 'sub-b', role: 'standard_user' }, { subsidiaryId: 'sub-a', kind: 'central_reporter', role: 'super_admin' }] },
      { id: 'u-dual-off', role: 'standard_user', disabledAt: new Date(), rows: [{ subsidiaryId: 'sub-a', role: 'super_admin' }] },
    ]);
    const records = ['sub-a', 'sub-b', 'sub-c', 'sub-d'].flatMap((s) =>
      [MK, SA, STD, AUD, DUAL, 'u-sa-new', 'u-rep', 'u-dual-off', 'u-gone'].map((u) => pending(`${u}@${s}`, u, s)),
    );
    const approvers = await approversFor(asTx(db), records, 'org-1');
    const deciders: RequestUser[] = [
      mk({ accessibleSubsidiaryIds: ['sub-a', 'sub-b', 'sub-c', 'sub-d'] }),
      sa(),
      sa({ id: DUAL, accessibleSubsidiaryIds: ['sub-b'] }),
    ];
    for (const decider of deciders) {
      const where = (await awaitingDecisionWhere(asTx(db), decider))!;
      for (const r of records) {
        const approver = approvers.get(r.id);
        const decides = decider.role === 'masterkey'
          ? approver === 'masterkey'
          : approver === 'super_admin' && r.createdBy !== decider.id && decider.accessibleSubsidiaryIds.includes(r.subsidiaryId);
        expect(matches(r, where), `${decider.id} on ${r.id}`).toBe(decides);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// A central reporter's record is decided by its company's super_admin, else by
// the masterkeys (phase3 D6, replacing inc26 D7): the reporter's grant row in
// the company gives entry only, and no role they hold in another company gives
// anybody a say. The reporting entity is not an input to the routing.
// ---------------------------------------------------------------------------

describe("a central reporter's record is decided by its company's super_admin, else by the masterkeys (phase3 D6)", () => {
  const REP = 'u-reporter'; // a standard user of sub-t, with a grant for sub-a and sub-c
  const SAT = 'u-sa-t'; // sub-t's super_admin, not of sub-a
  const reporterOrg = (extra: Account[] = [], base: Account[] = org()) => [
    ...base,
    {
      id: REP,
      role: 'standard_user',
      rows: [
        { subsidiaryId: 'sub-t', role: 'standard_user' },
        { subsidiaryId: 'sub-a', kind: 'central_reporter', role: 'standard_user' },
        { subsidiaryId: 'sub-c', kind: 'central_reporter', role: 'standard_user' },
      ],
    } as Account,
    { id: SAT, role: 'super_admin', grants: ['sub-t'] } as Account,
    ...extra,
  ];
  const reported = (id: string, subsidiaryId: string, status = 'submitted') => ({ ...pending(id, REP, subsidiaryId, status), reportedBySubsidiaryId: 'sub-t' });

  it("routes to the company's super_admin, else the masterkey — never to the reporter's other company", async () => {
    const map = await approversFor(asTx(dbOf(reporterOrg())), [reported('owned-a', 'sub-a'), reported('owned-c', 'sub-c')], 'org-1');
    expect(Object.fromEntries(map)).toEqual({ 'owned-a': 'super_admin', 'owned-c': 'masterkey' });
    const db = dbOf(reporterOrg());
    await expect(assertRecordApprover(asTx(db), sa(), { createdBy: REP, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('super_admin');
    await expect(assertRecordApprover(asTx(db), mk(), { createdBy: REP, subsidiaryId: 'sub-c' }, 'approve')).resolves.toBe('masterkey');
  });

  it('a masterkey decides when A has no active super_admin (none, unaccepted, or disabled)', async () => {
    const noSa = org().filter((a) => a.id !== SA && a.id !== SA2);
    for (const extra of [
      [],
      [{ id: 'u-sa-new', role: 'super_admin', grants: ['sub-a'], invitation: 'sent' } as Account],
      [{ id: 'u-sa-off', role: 'super_admin', grants: ['sub-a'], disabledAt: new Date() } as Account],
    ]) {
      const db = dbOf(reporterOrg(extra, noSa));
      expect((await approversFor(asTx(db), [reported('p', 'sub-a')], 'org-1')).get('p')).toBe('masterkey');
      await expect(assertRecordApprover(asTx(db), mk(), { createdBy: REP, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('masterkey');
    }
  });

  it('a grant row naming super_admin gives the reporter no super_admin\'s routing', async () => {
    const db = dbOf(org([{ id: REP, role: 'standard_user', rows: [{ subsidiaryId: 'sub-a', kind: 'central_reporter', role: 'super_admin' }] }]));
    expect((await approversFor(asTx(db), [reported('p', 'sub-a')], 'org-1')).get('p')).toBe('super_admin');
    await expect(assertRecordApprover(asTx(db), sa(), { createdBy: REP, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('super_admin');
  });

  it('a reporter made a super_admin of their own company after submitting is still decided by A\'s super_admin', async () => {
    const db = dbOf(reporterOrg().map((a) =>
      a.id === REP ? { ...a, rows: [{ subsidiaryId: 'sub-t', role: 'super_admin' as const }, ...a.rows!.slice(1)] } : a,
    ));
    expect((await approversFor(asTx(db), [reported('p', 'sub-a')], 'org-1')).get('p')).toBe('super_admin');
    await expect(assertRecordApprover(asTx(db), sa(), { createdBy: REP, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('super_admin');
  });

  describe('a reporter who is also A\'s super_admin (a super_admin row and a grant row in A)', () => {
    const selfOrg = () => org([{
      id: REP,
      role: 'super_admin',
      rows: [{ subsidiaryId: 'sub-a', role: 'super_admin' }, { subsidiaryId: 'sub-a', kind: 'central_reporter', role: 'standard_user' }],
    }]);

    it('the record states masterkey, and a masterkey approves it', async () => {
      const db = dbOf(selfOrg());
      expect((await approversFor(asTx(db), [reported('p', 'sub-a')], 'org-1')).get('p')).toBe('masterkey');
      await expect(assertRecordApprover(asTx(db), mk(), { createdBy: REP, subsidiaryId: 'sub-a' }, 'approve')).resolves.toBe('masterkey');
      // A fellow super_admin of A is not the approver.
      const refusal = await assertRecordApprover(asTx(db), sa(), { createdBy: REP, subsidiaryId: 'sub-a' }, 'approve').catch((e) => e);
      expect(refusal).toBeInstanceOf(NotRecordApproverError);
      expect(refusal.getResponse()).toMatchObject({ params: { approver: 'masterkey' } });
    });

    it('their own approval under A\'s company membership is self_approval_forbidden (and a review self_review_forbidden)', async () => {
      const db = dbOf(selfOrg());
      const self = sa({ id: REP, membership: { kind: 'company', subsidiaryId: 'sub-a', authorityRootId: 'sub-a' } });
      const record = { createdBy: REP, subsidiaryId: 'sub-a' };
      await expect(assertRecordApprover(asTx(db), self, record, 'approve')).rejects.toBeInstanceOf(SelfApprovalRefusedError);
      await expect(assertRecordApprover(asTx(db), self, record, 'review')).rejects.toBeInstanceOf(SelfReviewRefusedError);
    });

    it('under the central reporter membership they decide nothing: forbidden', async () => {
      const db = dbOf(selfOrg());
      const asReporter = makeStandardUser({ id: REP, accessibleSubsidiaryIds: ['sub-a'], membership: { kind: 'central_reporter' } });
      for (const record of [{ createdBy: REP, subsidiaryId: 'sub-a' }, { createdBy: STD, subsidiaryId: 'sub-a' }]) {
        const refusal = await assertRecordApprover(asTx(db), asReporter, record, 'approve').catch((e) => e);
        expect(refusal).toBeInstanceOf(ForbiddenException);
        expect(refusal).not.toBeInstanceOf(SelfApprovalRefusedError);
        expect(refusal).not.toBeInstanceOf(NotRecordApproverError);
        expect(refusal.message).toBe(FORBIDDEN);
      }
      // …even with a super_admin token role.
      await expect(
        assertRecordApprover(asTx(db), sa({ id: REP, membership: { kind: 'central_reporter' } }), { createdBy: STD, subsidiaryId: 'sub-a' }, 'approve'),
      ).rejects.toThrow(FORBIDDEN);
    });
  });

  it('a super_admin of the reporter\'s other company (T, not A) deciding their record of A is answered record_not_found', async () => {
    const db = dbOf(reporterOrg());
    for (const kind of ['review', 'reject', 'approve'] as const) {
      const refusal = await assertRecordApprover(
        asTx(db),
        sa({ id: SAT, accessibleSubsidiaryIds: ['sub-t'], membership: { kind: 'company', subsidiaryId: 'sub-t', authorityRootId: 'sub-t' } }),
        { createdBy: REP, subsidiaryId: 'sub-a' },
        kind,
      ).catch((e) => e);
      expect(refusal).toBeInstanceOf(ResourceNotFoundError);
      expect(errorCodeOf(refusal)).toBe('record_not_found');
    }
  });

  it("A's super_admin's queue lists the reporter's record for A; T's super_admin's does not", async () => {
    const db = dbOf(reporterOrg());
    const record = reported('owned-a', 'sub-a');
    expect(matches(record, (await awaitingDecisionWhere(asTx(db), sa()))!)).toBe(true);
    expect(matches(record, (await awaitingDecisionWhere(asTx(db), sa({ id: SAT, accessibleSubsidiaryIds: ['sub-t'] })))!)).toBe(false);
    expect(matches(record, (await awaitingDecisionWhere(asTx(db), mk()))!)).toBe(false);
  });

  it("a disabled reporter's record is taken into review and returned by the company's super_admin", async () => {
    const db = dbOf(reporterOrg().map((a) => (a.id === REP ? { ...a, disabledAt: new Date() } : a)));
    expect((await approversFor(asTx(db), [reported('p', 'sub-a')], 'org-1')).get('p')).toBe('super_admin');
    for (const kind of ['review', 'reject'] as const) {
      await expect(assertRecordApprover(asTx(db), sa(), { createdBy: REP, subsidiaryId: 'sub-a' }, kind)).resolves.toBe('super_admin');
    }
  });

  it('the reporting entity changes nothing: the same record with and without one is routed alike', async () => {
    const db = dbOf(reporterOrg());
    const withEntity = await approversFor(asTx(db), [reported('x', 'sub-a')], 'org-1');
    const without = await approversFor(asTx(db), [pending('x', REP, 'sub-a')], 'org-1');
    expect(withEntity.get('x')).toBe(without.get('x'));
  });
});

describe('the membership decides, never the profile (phase3-round2-foundation)', () => {
  it("routes an author by its role in the record's organisation, not by the profile's (another organisation's mirror)", async () => {
    // Profile says masterkey (its home elsewhere); in org-1 it is a standard user of sub-a, which has two active super_admins.
    const db = dbOf(org([{ id: 'u-guest', role: 'masterkey', memberRole: 'standard_user', rows: [{ subsidiaryId: 'sub-a', role: 'standard_user' }] }]));
    expect((await approversFor(asTx(db), [pending('g', 'u-guest', 'sub-a')], 'org-1')).get('g')).toBe('super_admin');
  });

  it('routes an author whose membership ended like a disabled one: by its company', async () => {
    const db = dbOf(org([{ id: 'u-left', role: 'super_admin', membershipRemoved: true, grants: ['sub-a'] }]));
    // An active super_admin's own record goes to the masterkeys; one whose membership ended goes to sub-a's other super_admins.
    expect((await approversFor(asTx(db), [pending('l', 'u-left', 'sub-a')], 'org-1')).get('l')).toBe('super_admin');
  });

  it('refuses a decider whose membership ended, and never decides as the profile role says', async () => {
    const removed = dbOf(org().map((a) => (a.id === MK ? { ...a, membershipRemoved: true } : a)));
    await expect(assertRecordApprover(asTx(removed), mk(), { createdBy: STD, subsidiaryId: 'sub-c' }, 'approve')).rejects.toBeInstanceOf(ForbiddenException);
    // Profile masterkey, member of org-1 only as sub-a's super_admin: decides as that super_admin, not as a masterkey.
    const guest = dbOf(org([{ id: 'u-guest-mk', role: 'masterkey', memberRole: 'super_admin', rows: [{ subsidiaryId: 'sub-c', role: 'super_admin' }] }]));
    const refusal = await assertRecordApprover(asTx(guest), mk({ id: 'u-guest-mk', membership: { kind: 'company', subsidiaryId: 'sub-c', authorityRootId: 'sub-c' } }), { createdBy: MK2, subsidiaryId: 'sub-c' }, 'approve')
      .catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(NotRecordApproverError);
  });
});

describe('a super_admin whose membership ended staffs nothing (phase3-round2-foundation)', () => {
  it('its company falls back to the masterkeys, in the routing and in the queue alike', async () => {
    // sub-c's only super_admin, its membership of org-1 ended with its row left behind.
    const db = dbOf(org([{ id: 'u-sa-c', role: 'super_admin', grants: ['sub-c'], membershipRemoved: true }]));
    expect([...(await companiesWithActiveSuperAdmin(asTx(db), ['sub-a', 'sub-c']))]).toEqual(['sub-a']);
    expect((await approversFor(asTx(db), [pending('c', STD, 'sub-c')], 'org-1')).get('c')).toBe('masterkey');
    const where = (await awaitingDecisionWhere(asTx(db), mk()))!;
    expect(JSON.stringify(where)).toContain('sub-a');
  });
});

describe("recordReviewAssignment — a package's records take the package's route (phase3-round2-foundation)", () => {
  it("copies the package attempt's queue and reason instead of reading the staffing again", async () => {
    // The facts now would route to the masterkeys (sub-c has no super_admin); the package's row says the company's queue.
    const db = dbOf(org());
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'rec-assignment', ...data }));
    const tx = {
      ...db,
      subsidiary: { findUniqueOrThrow: vi.fn(async () => ({ organisationId: 'org-1' })) },
      reviewAssignment: {
        findFirst: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ queue: 'company_super_admins', reason: 'company_super_admin', receivingSubsidiaryId: 'parent' })),
        create,
      },
    };
    await recordReviewAssignment(tx as never, {
      subject: 'record', id: 'r', subsidiaryId: 'sub-c', createdBy: STD, submissionCount: 1, submittedAt: new Date(), submittedBy: STD,
      packageAssignmentId: 'pkg-assignment',
    });
    expect(create.mock.calls[0][0].data).toMatchObject({ queue: 'company_super_admins', reason: 'company_super_admin', receivingSubsidiaryId: 'parent', packageAssignmentId: 'pkg-assignment' });
    expect(db.userSubsidiaryAccess.findMany).not.toHaveBeenCalled();
  });
});


// ---------------------------------------------------------------------------
// PR2 (item 27, task 4.2): the queues consume the route stored for the attempt
// ---------------------------------------------------------------------------

describe('the stored route of the current attempt decides (PR2, task 4.2)', () => {
  const assignment = (over: Partial<Row> = {}): Row => ({
    id: 'as-1', organisationId: 'org-1', subsidiaryId: 'sub-a', subject: 'record', activityRecordId: 'r1', fuelBatchId: null,
    packageAssignmentId: null, submissionCount: 2, submittedAt: new Date('2026-12-01T00:00:00Z'), submittedBy: STD,
    queue: 'company_super_admins', reason: 'company_super_admin', ...over,
  });
  it('projects the effective receiver for package, linked and standalone attempts', () => {
    const stored = {
      id: 'as-1', organisationId: 'org-1', subsidiaryId: 'child', subject: 'record',
      activityRecordId: 'rec', fuelBatchId: null, packageAssignmentId: null, submissionCount: 1,
      submittedAt: new Date(), submittedBy: STD, queue: 'company_super_admins', reason: 'company_super_admin',
      receivingSubsidiaryId: null,
    };
    expect(routingOf(stored)).toMatchObject({ assignment: { receivingSubsidiaryId: 'child' } });
    expect(routingOf({ ...stored, subject: 'package', activityRecordId: null, fuelBatchId: 'batch',
      receivingSubsidiaryId: 'parent' })).toMatchObject({ assignment: { receivingSubsidiaryId: 'parent' } });
    expect(routingOf({ ...stored, packageAssignmentId: 'pkg', receivingSubsidiaryId: 'parent' }))
      .toMatchObject({ assignment: { receivingSubsidiaryId: 'parent', packageAssignmentId: 'pkg' } });
    expect(routingOf({ ...stored, queue: 'organisation_masterkeys' })).toMatchObject({ assignment: { receivingSubsidiaryId: null } });
  });

  const pending = { id: 'r1', status: 'submitted', createdBy: STD, subsidiaryId: 'sub-a', submissionCount: 2 };

  it("a reporter's record keeps the company queue it was given, even after the author became the company's super_admin", async () => {
    // STD is now a super_admin of sub-a: the live rule sends the record to the masterkeys; the stored route keeps it.
    const accounts: Account[] = [{ id: SA, role: 'super_admin', grants: ['sub-a'] }, { id: STD, role: 'super_admin', grants: ['sub-a'] }];
    expect((await approversFor(asTx(dbOf(accounts)), [pending], 'org-1')).get('r1')).toBe('masterkey');
    expect((await approversFor(asTx(dbOf(accounts, { assignments: [assignment()] })), [pending], 'org-1')).get('r1')).toBe('super_admin');
  });

  it('an item routed to the masterkeys stays there after a super_admin is appointed to its company', async () => {
    // At submission sub-c had no super_admin; one is appointed since: the live rule now names super_admin.
    const accounts: Account[] = [{ id: SA, role: 'super_admin', grants: ['sub-c'] }, { id: STD, role: 'standard_user', grants: ['sub-c'] }];
    const ref = { ...pending, subsidiaryId: 'sub-c' };
    expect((await approversFor(asTx(dbOf(accounts)), [ref], 'org-1')).get('r1')).toBe('super_admin');
    const routed = dbOf(accounts, { assignments: [assignment({ subsidiaryId: 'sub-c', queue: 'organisation_masterkeys', reason: 'no_active_company_super_admin' })] });
    expect((await approversFor(asTx(routed), [ref], 'org-1')).get('r1')).toBe('masterkey');
  });

  it('only the current attempt counts: an earlier attempt\'s route is ignored and the live rule routes an unassigned one', async () => {
    const db = dbOf([{ id: SA, role: 'super_admin', grants: ['sub-a'] }, { id: STD, role: 'standard_user', grants: ['sub-a'] }], {
      assignments: [assignment({ submissionCount: 1, queue: 'organisation_masterkeys' })],
    });
    expect((await approversFor(asTx(db), [pending], 'org-1')).get('r1')).toBe('super_admin');
    expect(routingOf(undefined)).toEqual({ kind: 'unassigned' });
  });

  it('a company queue whose super_admin was withdrawn falls back to the masterkeys; the route itself does not move', async () => {
    const db = dbOf([{ id: STD, role: 'standard_user', grants: ['sub-a'] }], { assignments: [assignment()] });
    expect((await approversFor(asTx(db), [pending], 'org-1')).get('r1')).toBe('masterkey');
    expect(routedApprover('company_super_admins', true)).toBe('super_admin');
    expect(routedApprover('organisation_masterkeys', true)).toBe('masterkey');
  });

  it("a masterkey's queue holds the items routed to the masterkeys and the unstaffed company items; a super_admin's its companies' items not its own; legacy items by the live rule", async () => {
    const routed = [
      { id: 'to-mk', subsidiaryId: 'sub-a', createdBy: STD, queue: 'organisation_masterkeys' },
      { id: 'to-sa', subsidiaryId: 'sub-a', createdBy: STD, queue: 'company_super_admins' },
      { id: 'own', subsidiaryId: 'sub-a', createdBy: SA, queue: 'company_super_admins' },
      { id: 'unstaffed', subsidiaryId: 'sub-c', createdBy: STD, queue: 'company_super_admins' },
    ];
    const accounts: Account[] = [{ id: MK, role: 'masterkey' }, { id: SA, role: 'super_admin', grants: ['sub-a'] }, { id: STD, role: 'standard_user', grants: ['sub-a'] }];
    const forMk = await awaitingDecisionWhere(asTx(dbOf(accounts, { routed })), mk());
    // 'own': its author is sub-a's only super_admin, so the masterkeys decide it (item 27).
    expect(forMk).toMatchObject({ OR: [{ id: { in: ['to-mk', 'own', 'unstaffed'] } }, { AND: [expect.anything(), { id: { notIn: ['to-mk', 'to-sa', 'own', 'unstaffed'] } }] }] });
    const forSa = await awaitingDecisionWhere(asTx(dbOf(accounts, { routed })), sa());
    expect(forSa).toMatchObject({ OR: [{ id: { in: ['to-sa'] } }, expect.anything()] });
  });

  it("a decision reads the stored route in its own transaction: the company's super_admin decides an assigned record even after the author became the company's super_admin, and a masterkey is not its approver", async () => {
    const accounts: Account[] = [{ id: MK, role: 'masterkey' }, { id: SA, role: 'super_admin', grants: ['sub-a'] }, { id: STD, role: 'super_admin', grants: ['sub-a'] }];
    // Without the stored route the live rule makes the masterkeys its approver.
    await expect(assertRecordApprover(asTx(dbOf(accounts)), mk(), { createdBy: STD, subsidiaryId: 'sub-a', id: 'r1', submissionCount: 2, status: 'submitted' }, 'approve')).resolves.toBe('masterkey');
    const db = dbOf(accounts, { assignments: [assignment()] });
    const record = { createdBy: STD, subsidiaryId: 'sub-a', id: 'r1', submissionCount: 2, status: 'submitted' };
    await expect(assertRecordApprover(asTx(db), sa({ membership: { kind: 'company', subsidiaryId: 'sub-a', authorityRootId: 'sub-a' } }), record, 'approve')).resolves.toBe('super_admin');
    await expect(assertRecordApprover(asTx(db), mk(), record, 'approve')).rejects.toBeInstanceOf(NotRecordApproverError);
  });
  describe("item 27: the author promoted to the company's ONLY active super_admin", () => {
    // STD reported into sub-a's queue, then became its only super_admin: nobody
    // but the masterkeys may decide it (spec submission-review, "Fallback and self-review").
    const accounts: Account[] = [{ id: MK, role: 'masterkey' }, { id: STD, role: 'super_admin', grants: ['sub-a'] }];
    const record = { createdBy: STD, subsidiaryId: 'sub-a', id: 'r1', submissionCount: 2, status: 'submitted' };
    const routed = [{ id: 'r1', subsidiaryId: 'sub-a', createdBy: STD, queue: 'company_super_admins' }];

    it('the record falls back to the masterkeys in the page, the decision and the queue; the stored row is not rewritten', async () => {
      const db = dbOf(accounts, { assignments: [assignment()], routed });
      expect((await approversFor(asTx(db), [pending], 'org-1')).get('r1')).toBe('masterkey');
      await expect(assertRecordApprover(asTx(db), mk(), record, 'approve')).resolves.toBe('masterkey');
      await expect(assertRecordApprover(asTx(db), mk(), record, 'review')).resolves.toBe('masterkey');
      await expect(assertRecordApprover(asTx(db), sa({ id: STD }), record, 'approve')).rejects.toBeInstanceOf(SelfApprovalRefusedError);
      const forMk = (await awaitingDecisionWhere(asTx(db), mk()))!;
      expect(forMk).toMatchObject({ OR: [{ id: { in: ['r1'] } }, expect.anything()] });
      const forAuthor = (await awaitingDecisionWhere(asTx(db), sa({ id: STD })))!;
      expect(matches({ id: 'r1', status: 'submitted', subsidiaryId: 'sub-a', createdBy: STD }, forAuthor)).toBe(false);
      expect(db.reviewAssignment).not.toHaveProperty('update');
    });

    it('a package routed to the company queue falls back the same way', async () => {
      const db = dbOf(accounts, {
        assignments: [assignment({ subject: 'package', activityRecordId: null, fuelBatchId: 'b1' })],
        routed: [{ id: 'b1', subsidiaryId: 'sub-a', createdBy: STD, queue: 'company_super_admins' }],
      });
      const batch = { id: 'b1', status: 'submitted', createdBy: STD, subsidiaryId: 'sub-a', submissionCount: 2 };
      expect((await approversFor(asTx(db), [batch], 'org-1', 'package')).get('b1')).toBe('masterkey');
      await expect(assertRecordApprover(asTx(db), mk(), { ...batch, subject: 'package' }, 'approve')).resolves.toBe('masterkey');
      expect((await awaitingDecisionWhere(asTx(db), mk(), 'package'))!).toMatchObject({ OR: [{ id: { in: ['b1'] } }, expect.anything()] });
    });

    it('with another active super_admin still there, that one decides and a masterkey is refused', async () => {
      const db = dbOf([...accounts, { id: SA, role: 'super_admin', grants: ['sub-a'] }], { assignments: [assignment()], routed });
      expect((await approversFor(asTx(db), [pending], 'org-1')).get('r1')).toBe('super_admin');
      await expect(assertRecordApprover(asTx(db), sa(), record, 'approve')).resolves.toBe('super_admin');
      await expect(assertRecordApprover(asTx(db), mk(), record, 'approve')).rejects.toBeInstanceOf(NotRecordApproverError);
      const forSa = (await awaitingDecisionWhere(asTx(db), sa()))!;
      expect(forSa).toMatchObject({ OR: [{ id: { in: ['r1'] } }, expect.anything()] });
      const forMk = (await awaitingDecisionWhere(asTx(db), mk()))!;
      expect(matches({ id: 'r1', status: 'submitted', subsidiaryId: 'sub-a', createdBy: STD }, forMk)).toBe(false);
    });

    it('an author who is not a super_admin there never affects staffing (staffedBesidesAuthor)', () => {
      expect(staffedBesidesAuthor(undefined, STD)).toBe(false);
      expect(staffedBesidesAuthor(new Set([STD]), STD)).toBe(false);
      expect(staffedBesidesAuthor(new Set([STD, SA]), STD)).toBe(true);
      expect(staffedBesidesAuthor(new Set([SA]), null)).toBe(true);
    });
  });
});

describe('deciding from a company below the assigned one (LP4-10, change 01)', () => {
  // SA is assigned to 'sub-a'; 'sub-b' and 'sub-c' are below it, 'sub-d' below 'sub-b'.
  let tree: Record<string, string[]>;
  beforeEach(() => { tree = { 'sub-a': ['sub-a', 'sub-b', 'sub-c', 'sub-d'], 'sub-b': ['sub-b', 'sub-d'], 'sub-c': ['sub-c'] }; });
  const routed = (id: string, subsidiaryId: string, receiver: string | null, createdBy = STD) =>
    ({ id, subsidiaryId, createdBy, queue: 'company_super_admins', receiver });
  const dbWith = (accounts: Account[], items: ReturnType<typeof routed>[]) => {
    const db = dbOf(accounts, {
      routed: items,
      assignments: items.map((i) => ({
        id: `as-${i.id}`, organisationId: 'org-1', subsidiaryId: i.subsidiaryId, subject: 'record', activityRecordId: i.id, fuelBatchId: null,
        packageAssignmentId: null, submissionCount: 1, submittedAt: new Date(), submittedBy: i.createdBy, queue: i.queue,
        reason: 'company_super_admin', receivingSubsidiaryId: i.receiver,
      })),
    });
    const real = db.$queryRaw.getMockImplementation()!;
    db.$queryRaw.mockImplementation((async (sql: TemplateStringsArray, ...values: string[]) =>
      (sql.join('').includes('company_branch') ? (tree[values[1]!] ?? []).map((id) => ({ id })) : real(sql))) as never);
    return db;
  };
  const accounts: Account[] = [
    { id: MK, role: 'masterkey' }, { id: SA, role: 'super_admin', grants: ['sub-a'] }, { id: STD, role: 'standard_user', grants: ['sub-b'] },
  ];
  const under = (subsidiaryId: string, authorityRootId = 'sub-a') =>
    sa({ accessibleSubsidiaryIds: tree[subsidiaryId], membership: { kind: 'company', subsidiaryId, authorityRootId } });
  const itemOf = (r: ReturnType<typeof routed>) => ({ id: r.id, createdBy: r.createdBy, subsidiaryId: r.subsidiaryId, submissionCount: 1, status: 'submitted' });
  const decide = (db: ReturnType<typeof dbOf>, user: RequestUser, r: ReturnType<typeof routed>, kind: 'review' | 'reject' | 'approve' = 'approve') =>
    assertRecordApprover(asTx(db), user, itemOf(r), kind).then(() => 'decides', (e: unknown) => errorCodeOf(e) ?? (e as { getStatus(): number }).getStatus());
  const queueOf = async (db: ReturnType<typeof dbOf>, user: RequestUser, items: ReturnType<typeof routed>[]) => {
    const where = (await awaitingDecisionWhere(asTx(db), user))!;
    return items.filter((r) => matches({ id: r.id, status: 'submitted', subsidiaryId: r.subsidiaryId, createdBy: r.createdBy }, where)).map((r) => r.id);
  };

  it('a record routed to the assigned company is decided there and in the owning company below it, never from a sibling', async () => {
    const items = [routed('of-b', 'sub-b', 'sub-a'), routed('of-c', 'sub-c', 'sub-a'), routed('of-d', 'sub-d', 'sub-a')];
    const db = dbWith(accounts, items);
    for (const [selected, expected] of [['sub-a', ['of-b', 'of-c', 'of-d']], ['sub-b', ['of-b', 'of-d']], ['sub-c', ['of-c']]] as const) {
      expect(await queueOf(db, under(selected), items)).toEqual(expected);
      for (const kind of ['review', 'reject', 'approve'] as const) {
        const outcomes = await Promise.all(items.map((r) => decide(db, under(selected), r, kind)));
        expect(outcomes).toEqual(items.map((r) => ((expected as readonly string[]).includes(r.id) ? 'decides' : 'record_not_found')));
      }
    }
  });

  it('a record moved out of the selected company, and a selected company moved out of the root, are refused under lock', async () => {
    const [ofB, ofD] = [routed('of-b', 'sub-b', 'sub-a'), routed('of-d', 'sub-d', 'sub-a')];
    const db = dbWith(accounts, [ofB, ofD]);
    const caller = under('sub-b');
    tree['sub-b'] = ['sub-b'];
    expect(await decide(db, caller, ofD)).toBe('record_not_found');
    // The owner IS the selected company: the path from the root is still checked.
    tree['sub-a'] = ['sub-a', 'sub-c'];
    expect(await decide(db, caller, ofB)).toBe('record_not_found');
  });

  it('their own record is refused under either company and is in neither queue', async () => {
    const own = routed('own', 'sub-b', 'sub-a', SA);
    const db = dbWith([...accounts, { id: SA2, role: 'super_admin', grants: ['sub-a'] }], [own]);
    for (const selected of ['sub-a', 'sub-b']) {
      expect(await decide(db, under(selected), own)).toBe('self_approval_forbidden');
      expect(await queueOf(db, under(selected), [own])).toEqual([]);
    }
  });

  it("an attempt addressed to the company's own reviewer is read, not decided, through the assignment above", async () => {
    const own = routed('to-b', 'sub-b', null);
    const db = dbWith([...accounts, { id: SA2, role: 'super_admin', grants: ['sub-b'] }], [own]);
    expect(await decide(db, under('sub-b'), own)).toBe('not_record_approver');
    expect(await queueOf(db, under('sub-b'), [own])).toEqual([]);
    const reviewer = sa({ id: SA2, accessibleSubsidiaryIds: tree['sub-b'], membership: { kind: 'company', subsidiaryId: 'sub-b', authorityRootId: 'sub-b' } });
    expect(await decide(db, reviewer, own)).toBe('decides');
    expect(await queueOf(db, reviewer, [own])).toEqual(['to-b']);
  });

  it('the assignment withdrawn, or changed to a standard role, gives nothing below it', async () => {
    const item = routed('of-b', 'sub-b', 'sub-a');
    const others: Account[] = [{ id: SA2, role: 'super_admin', grants: ['sub-a'] }, { id: STD, role: 'standard_user', grants: ['sub-b'] }];
    expect(await decide(dbWith([...others, { id: SA, role: 'super_admin', grants: [] }], [item]), under('sub-b'), item)).toBe('record_not_found');
    expect(await decide(dbWith([...others, { id: SA, role: 'super_admin', rows: [{ subsidiaryId: 'sub-a', role: 'standard_user' }] }], [item]), under('sub-b'), item)).toBe(403);
  });

  it('a legacy attempt with no stored route stays with its own company: no queue, no decision, from below the root', async () => {
    const db = dbWith([...accounts, { id: SA2, role: 'super_admin', grants: ['sub-b'] }], []);
    const legacy = { ...routed('legacy', 'sub-b', null) };
    expect(await queueOf(db, under('sub-b'), [legacy])).toEqual([]);
    expect(await decide(db, under('sub-b'), legacy)).toBe('not_record_approver');
  });
});
