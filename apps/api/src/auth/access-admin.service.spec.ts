import { invalidReporterGrant, invalidReviews, reporterBoundaryRows } from '../../test/fixtures/invalid-reporter-review';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma, UserRole } from '@tonyai/db';
import { INVENTORY_CATEGORIES, type CentralReporterGrantInput, type Category, type ExpectedUserAccessRow, type UserAccessGrantDTO } from '@tonyai/shared-types';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import { AccessAdminService, tenantAdminLockKey } from './access-admin.service';
import type { RequestUser } from './auth.types';

// DB-free: the refusals that must happen before any query, and — on an
// in-memory organisation below — the rules of design Decision 9 (who
// administers whom, scope, one company, categories, audit). The database half
// (organisation bounds, the per-organisation lock, audit atomicity) is proven
// on PostgreSQL in test/int/access-admin.int.spec.ts.

const ORG = '11111111-1111-4111-8111-111111111111';
const SUB = '22222222-2222-4222-8222-222222222222';

function setup() {
  const prisma = { $transaction: vi.fn() };
  const service = new AccessAdminService(prisma as unknown as PrismaService, {} as AuditService);
  return { prisma, service };
}

const user = (role: RequestUser['role'], organisationId: string | null = ORG): RequestUser => ({
  id: 'actor',
  email: 'actor@tonyai.test',
  fullName: 'Actor',
  role,
  organisationId,
  accessibleSubsidiaryIds: [],
});

/** A masterkey invites an auditor (no grants) — the plain invitation of the refusal-bound cases. */
const INVITE = { email: 'new@tonyai.test', fullName: 'New', role: UserRole.auditor, language: 'en' as const, access: [] as UserAccessGrantDTO[] };
const RETIRED_ROLES = ['consultant', 'data_entry', 'executive_viewer'] as const;

describe('AccessAdminService — refusals before the database is touched', () => {
  it.each(['standard_user', 'auditor'] as const)('a %s invites, re-sends, sets access or roles, disables or enables nothing', async (role) => {
    const { prisma, service } = setup();
    await expect(service.inviteMember(user(role), { ...INVITE, role: UserRole.standard_user })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.resendInvitation(user(role), 'p')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.cancelInvitation(user(role), 'p')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.replaceSubsidiaryAccess(user(role), 'p', [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.setRole(user(role), 'p', UserRole.auditor)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.disableMember(user(role), 'p')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.enableMember(user(role), 'p')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a super_admin changes no role and disables or enables nobody (Decision 9: "no")', async () => {
    const { prisma, service } = setup();
    await expect(service.setRole(user('super_admin'), 'p', UserRole.auditor)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.setRole(user('super_admin'), 'p', UserRole.standard_user)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.disableMember(user('super_admin'), 'p')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.enableMember(user('super_admin'), 'p')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['super_admin', 'auditor'],
    ['super_admin', 'super_admin'],
    ['super_admin', 'masterkey'],
  ] as const)('a %s may not invite a %s: forbidden, nothing written', async (actorRole, role) => {
    const { prisma, service } = setup();
    await expect(service.inviteMember(user(actorRole), { ...INVITE, role })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('only a masterkey makes another masterkey — a super_admin asking is forbidden, nothing written', async () => {
    const { prisma, service } = setup();
    await expect(service.setRole(user('super_admin'), 'p', UserRole.masterkey)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.inviteMember(user('super_admin'), { ...INVITE, role: UserRole.masterkey })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a masterkey with no organisation administers nothing — there is no platform-wide administrator', async () => {
    const { prisma, service } = setup();
    await expect(service.replaceSubsidiaryAccess(user('masterkey', null), 'p', [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.setRole(user('masterkey', null), 'p', UserRole.auditor)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.inviteMember(user('masterkey', null), INVITE)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.disableMember(user('masterkey', null), 'p')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(RETIRED_ROLES)('the retired role %s is invalid in an invitation and a role change, nothing written', async (role) => {
    const { prisma, service } = setup();
    await expect(service.inviteMember(user('masterkey'), { ...INVITE, role: role as UserRole })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.setRole(user('masterkey'), 'p', role as UserRole)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('an unknown role or language is refused', async () => {
    const { prisma, service } = setup();
    await expect(service.setRole(user('masterkey'), 'p', 'platform_admin' as UserRole)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.inviteMember(user('masterkey'), { ...INVITE, role: 'platform_admin' as UserRole })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.inviteMember(user('masterkey'), { ...INVITE, language: 'de' as 'en' })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('an invitation\'s access is checked before the database: grants for an auditor and categories for a super_admin are access_role_mismatch', async () => {
    const { prisma, service } = setup();
    await expect(service.inviteMember(user('masterkey'), { ...INVITE, role: UserRole.auditor, access: [{ subsidiaryId: SUB, categories: [] }] })).rejects.toMatchObject({
      response: { code: 'access_role_mismatch' },
    });
    await expect(service.inviteMember(user('masterkey'), {
      ...INVITE, role: UserRole.super_admin, access: [{ subsidiaryId: SUB, categories: ['Electricity'] }],
    })).rejects.toMatchObject({ response: { code: 'access_role_mismatch' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('an unknown category or a company named twice is invalid (400) before the database', async () => {
    const { prisma, service } = setup();
    await expect(service.inviteMember(user('super_admin'), {
      ...INVITE, role: UserRole.standard_user, access: [{ subsidiaryId: SUB, categories: ['Steam' as Category] }],
    })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.inviteMember(user('masterkey'), {
      ...INVITE, role: UserRole.super_admin, access: [{ subsidiaryId: SUB, categories: [] }, { subsidiaryId: SUB.toUpperCase(), categories: [] }],
    })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('tenantAdminLockKey', () => {
  it('is stable for an organisation and differs between organisations', () => {
    expect(tenantAdminLockKey(ORG)).toBe(tenantAdminLockKey(ORG));
    // Any spelling of one organisation's id reaches the same lock (the operator CLI, the API).
    const lettered = 'abcdef12-3456-4789-8abc-def012345678';
    expect(tenantAdminLockKey(lettered.toUpperCase())).toBe(tenantAdminLockKey(lettered));
    expect(tenantAdminLockKey(ORG)).not.toBe(tenantAdminLockKey('22222222-2222-4222-8222-222222222222'));
    expect(Number.isInteger(tenantAdminLockKey(ORG))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// An in-memory organisation: the service's queries answered from plain rows,
// each transaction run on a copy that replaces the state only when it
// resolves — so "nothing written" is the state, the audit trail included,
// exactly as before the call.
// ---------------------------------------------------------------------------

const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const C = 'cccccccc-0000-4000-8000-00000000000c';
const X = 'eeeeeeee-0000-4000-8000-00000000000e'; // another organisation's company
const ASSOCIATE = 'dddddddd-0000-4000-8000-00000000000d'; // inc26-group-tree: an associate
const SECTOR_GROUP = 'ffffffff-0000-4000-8000-00000000000f'; // and a sector group

interface ProfileRow { id: string; email: string; role: string; organisationId: string; disabledAt: Date | null }
interface GrantRow { userId: string; subsidiaryId: string; organisationId: string; categories: string[]; kind?: string; role?: string }
interface AuditRow { actorId: string; actorRole: string; action: string; entity: string; entityId: string | null; diff?: unknown }
interface State {
  profiles: ProfileRow[];
  grants: GrantRow[];
  /**
   * PR2: invitation generations (`invitation_issuances`) — `pending`/`sent`
   * open, `accepted` used, `revoked` cancelled, `superseded` replaced.
   */
  invitations: { id?: string; profileId: string; organisationId?: string; status: string; language: string; invitedBy: string | null; audience?: string }[];
  /** PR2: memberships of this organisation created for identities whose home is elsewhere. */
  joined?: { profileId: string; organisationId: string; role: string }[];
  /** PR2: kept withdrawals (`membership_access_removals`). */
  removals?: { id: string; profileId: string; organisationId: string; subsidiaryId: string; kind: string | null; role: string | null; categories: string[]; categoriesKnown: boolean; restoredAt: Date | null; restoredBy?: string; removedAt?: Date }[];
  audits: AuditRow[];
  /** phase3 (task 4.3): the "you were added" emails owed. */
  notices: { profileId: string; subsidiaryIds: string[]; role: string }[];
  /** phase3-round2-foundation: active memberships of other organisations (none unless a case adds one). */
  elsewhere?: { profileId: string; organisationId: string }[];
  /** phase3-round2-foundation: people whose membership of their organisation ended. */
  removed?: string[];
}

const SUBSIDIARIES = [
  { id: A, organisationId: ORG, nodeType: 'company', control: 'controlled' },
  { id: B, organisationId: ORG, nodeType: 'company', control: 'controlled' },
  { id: C, organisationId: ORG, nodeType: 'company', control: 'controlled' },
  { id: X, organisationId: OTHER_ORG, nodeType: 'company', control: 'controlled' },
  // inc26-group-tree: nodes closed to data entry, which take no grant.
  { id: ASSOCIATE, organisationId: ORG, nodeType: 'company', control: 'associate' },
  { id: SECTOR_GROUP, organisationId: ORG, nodeType: 'sector_group', control: 'controlled' },
];

type Seed = {
  id: string;
  role: string;
  grants?: Record<string, readonly string[]>;
  /** inc26-central-reporter-onboarding: a company of a central reporter grant, with its categories. */
  reports?: Record<string, readonly string[]>;
  /** phase3 (design D1): a company row's role where it differs from the account's. */
  roles?: Record<string, string>;
  /** The role a grant's rows name (standard_user unless given). */
  reportsAs?: string;
  organisationId?: string;
  disabled?: boolean;
};

function reviewed(input: CentralReporterGrantInput): CentralReporterGrantInput {
  const rows = input.subsidiaryIds.map(subsidiaryId => ({ subsidiaryId, categories: input.categories }));
  return { ...input, preview: { reportingYear: 2026, eligibleRows: rows, selectedRows: rows } };
}

/** PR2: a membership is accepted when it was never invited or a generation was used. */
function acceptedOf(state: State, profileId: string): Date | null {
  const mine = state.invitations.filter((i) => i.profileId === profileId);
  return mine.length === 0 || mine.some((i) => i.status === 'accepted') ? new Date('2026-01-01') : null;
}

/** The people of the in-memory organisation; each test seeds those it needs. */
function world(seed: Seed[]) {
  let state: State = {
    profiles: seed.map((p) => ({
      id: p.id, email: `${p.id}@tonyai.test`, role: p.role, organisationId: p.organisationId ?? ORG, disabledAt: p.disabled ? new Date() : null,
    })),
    grants: seed.flatMap((p) => [
      ...Object.entries(p.grants ?? {}).map(([subsidiaryId, categories]) => ({
        userId: p.id, subsidiaryId, organisationId: p.organisationId ?? ORG, categories: [...categories], kind: 'assigned',
        role: p.roles?.[subsidiaryId] ?? (p.role === 'super_admin' ? 'super_admin' : 'standard_user'),
      })),
      ...Object.entries(p.reports ?? {}).map(([subsidiaryId, categories]) => ({
        userId: p.id, subsidiaryId, organisationId: p.organisationId ?? ORG, categories: [...categories], kind: 'central_reporter',
        role: p.reportsAs ?? 'standard_user',
      })),
    ]),
    invitations: [],
    audits: [],
    notices: [],
  };
  let draft: State = state;
  const transactions = { begun: 0, committed: 0 };

  const header = { id: 'boundary', organisationId: ORG, reportingYear: 2026, version: 1, decision: 'unconfirmed', frozenAt: null };
  const tx = {
    inventoryBoundary: { findMany: async () => [header], findFirst: async () => header },
    inventoryBoundarySubsidiary: { findMany: async () => [A, B, C].map(subsidiaryId => ({
      subsidiaryId, firstMonth: 1, lastMonth: 12, subsidiary: { legalName: subsidiaryId, geographyCode: 'UK' },
    })) },
    inventoryBoundarySite: { findMany: async () => [] },
    inventoryAttributionPolicy: { findMany: async () => [] },
    inventorySource: { findMany: async () => [] },
    inventoryApplicabilityCell: { findMany: async () => [A, B, C].flatMap(subsidiaryId =>
      INVENTORY_CATEGORIES.map(category => ({ subsidiaryId, locationId: null, category, applicability: 'included' }))) },
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('FROM "inventory_boundaries"')) return [{ id: header.id }];
      if (sql.includes('SELECT now()')) return [{ now: new Date('2026-11-25T10:00:00.000Z') }];
      // PR2: a member of the organisation as `findMember` reads it.
      if (sql.includes('AS "acceptedAt"') && sql.includes('FOR NO KEY UPDATE OF m')) {
        const [organisationId, profileId] = values as string[];
        const p = draft.profiles.find((q) => q.id === profileId);
        if (!p || draft.removed?.includes(p.id)) return [];
        const joined = (draft.joined ?? []).find((m) => m.profileId === profileId && m.organisationId === organisationId);
        if (p.organisationId !== organisationId && !joined) return [];
        return [{ id: p.id, role: joined?.role ?? p.role, disabledAt: p.disabledAt, acceptedAt: acceptedOf(draft, p.id), home: !joined }];
      }
      // PR2: a membership's open generation, locked.
      if (sql.includes('FROM invitation_issuances') && sql.includes('open_key =')) {
        const [openKey] = values as string[];
        const [profileId] = openKey.split(':');
        const g = draft.invitations.find((i) => i.profileId === profileId && (i.status === 'pending' || i.status === 'sent'));
        if (!g) return [];
        g.id ??= `gen-${draft.invitations.indexOf(g) + 1}`;
        return [{ id: g.id, profileId, organisationId: g.organisationId ?? ORG, issuedBy: g.invitedBy, audience: g.audience ?? 'new_account', language: g.language, expiryBasis: 'issuance' }];
      }
      if (sql.includes('INSERT INTO invitation_issuances')) {
        const [profileId, organisationId, , issuedBy, , , , , audience, language] = values as (string | null)[];
        const id = `gen-${draft.invitations.length + 1}`;
        draft.invitations.push({ id, profileId: profileId!, organisationId: organisationId!, status: 'pending', language: language!, invitedBy: issuedBy, audience: audience! });
        return [{ id, expiresAt: new Date('2026-12-08T00:00:00.000Z') }];
      }
      // PR2 review (N2): a later withdrawal of the same company and kind
      // (by `removedAt`, then id; a fixture without one reads as the epoch).
      if (sql.includes('AS superseded')) {
        const [id, kind] = values as string[];
        const all = draft.removals ?? [];
        const r = all.find((x) => x.id === id);
        const at = (x: { removedAt?: Date }) => x.removedAt?.getTime() ?? 0;
        return [{
          superseded: !!r && all.some((n) => n.id !== r.id && n.profileId === r.profileId && n.organisationId === r.organisationId
            && n.subsidiaryId === r.subsidiaryId && (n.kind === r.kind || n.kind === kind)
            && (at(n) > at(r) || (at(n) === at(r) && n.id > r.id))),
        }];
      }
      if (sql.includes('FROM membership_access_removals')) {
        const [id, profileId, organisationId] = values as string[];
        const r = (draft.removals ?? []).find((x) => x.id === id && x.profileId === profileId && x.organisationId === organisationId);
        return r ? [{ subsidiaryId: r.subsidiaryId, kind: r.kind, role: r.role, categories: [...r.categories], categoriesKnown: r.categoriesKnown, restoredAt: r.restoredAt }] : [];
      }
      if (sql.includes('SELECT email, language FROM profiles')) {
        const p = draft.profiles.find((q) => q.id === values[0]);
        return p ? [{ email: p.email, language: 'en' }] : [];
      }
      // phase3-round2-foundation: the person's active memberships elsewhere, locked.
      if (sql.includes('FROM organisation_memberships m')) {
        const [profileId, organisationId] = values as string[];
        return [
          ...draft.profiles.filter((q) => q.id === profileId && q.organisationId !== organisationId).map((q) => ({ organisationId: q.organisationId })),
          ...(draft.elsewhere ?? []).filter((m) => m.profileId === profileId && m.organisationId !== organisationId),
        ];
      }
      if (sql.includes('DELETE FROM user_subsidiary_access')) {
        const [userId, organisationId] = values as string[];
        const gone = draft.grants.filter((g) => g.userId === userId && g.organisationId === organisationId);
        draft.grants = draft.grants.filter((g) => !gone.includes(g));
        return gone.map((g) => ({ subsidiaryId: g.subsidiaryId, kind: g.kind ?? 'assigned', role: g.role ?? 'standard_user', categories: [...g.categories] }));
      }
      throw new Error(`unexpected raw query: ${sql}`);
    }),
    auditLog: { aggregate: vi.fn(async () => ({ _count: 0, _min: { createdAt: null } })) },
    profile: {
      findUnique: vi.fn(async ({ where, select }: { where: { id?: string; email?: string }; select?: any }) => {
        if (where.email !== undefined) {
          const p = draft.profiles.find((q) => q.email === where.email);
          return p ? { id: p.id, organisationId: p.organisationId } : null;
        }
        const p = draft.profiles.find((q) => q.id === where.id);
        if (!p) return null;
        // phase3-round2-foundation: the person's one membership (its home), with its role,
        // as the actor re-read asks for it in its organisation.
        const inOrganisation = select?.organisationMemberships?.where?.organisationId;
        return {
          role: p.role,
          organisationId: p.organisationId,
          disabledAt: p.disabledAt,
          organisation: { offboardedAt: null },
          organisationMemberships: inOrganisation === undefined || inOrganisation === p.organisationId
            ? [{ role: p.role, removedAt: draft.removed?.includes(p.id) ? new Date('2026-12-01') : null, acceptedAt: acceptedOf(draft, p.id), organisation: { offboardedAt: null } }]
            : [],
          subsidiaryAccess: draft.grants
            .filter((g) => g.userId === p.id && g.organisationId === p.organisationId)
            .map((g) => ({ subsidiaryId: g.subsidiaryId, kind: g.kind ?? 'assigned', role: g.role ?? 'standard_user' })),
        };
      }),
      // The last-masterkey count (Phase 3, item 02): the other active
      // masterkeys — not disabled, invitation accepted or none.
      count: vi.fn(async ({ where }: { where: { organisationId: string; id: { not: string }; role: string } }) =>
        draft.profiles.filter((q) => {
          if (q.organisationId !== where.organisationId || q.id === where.id.not || q.role !== where.role || q.disabledAt) return false;
          const invitation = draft.invitations.find((i) => i.profileId === q.id);
          return !invitation || invitation.status === 'accepted';
        }).length),
      findFirst: vi.fn(async ({ where }: { where: { id: string; organisationId: string } }) => {
        const p = draft.profiles.find((q) => q.id === where.id && q.organisationId === where.organisationId);
        return p ? { id: p.id, role: p.role, disabledAt: p.disabledAt } : null;
      }),
      create: vi.fn(async ({ data }: { data: ProfileRow }) => {
        draft.profiles.push({ ...data, disabledAt: null });
        return {};
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<ProfileRow> }) => {
        const p = draft.profiles.find((q) => q.id === where.id)!;
        if (data.role !== undefined) p.role = data.role;
        if ('disabledAt' in data) p.disabledAt = data.disabledAt ?? null;
        return {};
      }),
    },
    subsidiary: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] }; organisationId: string } }) =>
        SUBSIDIARIES.filter((s) => where.id.in.includes(s.id) && s.organisationId === where.organisationId)
          .map(({ nodeType, control }) => ({ nodeType, control }))),
    },
    membershipAccessRemoval: {
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { restoredAt: Date; restoredBy: string } }) => {
        Object.assign((draft.removals ?? []).find((r) => r.id === where.id)!, data);
        return {};
      }),
    },
    userSubsidiaryAccess: {
      findUnique: vi.fn(async ({ where }: { where: { userId_subsidiaryId_kind: { userId: string; subsidiaryId: string; kind: string } } }) => {
        const k = where.userId_subsidiaryId_kind;
        const g = draft.grants.find((r) => r.userId === k.userId && r.subsidiaryId === k.subsidiaryId && (r.kind ?? 'assigned') === k.kind);
        return g ? { role: g.role ?? 'standard_user' } : null;
      }),
      create: vi.fn(async ({ data }: { data: GrantRow }) => {
        draft.grants.push({ ...data, categories: [...data.categories] });
        return {};
      }),
      findMany: vi.fn(async ({ where }: {
        where: { userId: string; organisationId: string; kind?: string; subsidiaryId?: { in: string[] } };
      }) => draft.grants
        .filter((g) => g.userId === where.userId && g.organisationId === where.organisationId)
        .filter((g) => where.kind === undefined || (g.kind ?? 'assigned') === where.kind)
        .filter((g) => where.subsidiaryId === undefined || where.subsidiaryId.in.includes(g.subsidiaryId))
        .map((g) => ({ subsidiaryId: g.subsidiaryId, categories: [...g.categories], kind: g.kind ?? 'assigned', role: g.role ?? 'standard_user' }))),
      count: vi.fn(async ({ where }: { where: { userId: string; organisationId: string; subsidiaryId?: { in: string[] } } }) =>
        draft.grants.filter((g) => g.userId === where.userId && g.organisationId === where.organisationId
          && (where.subsidiaryId === undefined || where.subsidiaryId.in.includes(g.subsidiaryId))).length),
      deleteMany: vi.fn(async ({ where }: { where: { userId: string; organisationId: string; kind?: string; subsidiaryId: { in: string[] } } }) => {
        const before = draft.grants.length;
        draft.grants = draft.grants.filter(
          (g) => !(g.userId === where.userId && g.organisationId === where.organisationId && where.subsidiaryId.in.includes(g.subsidiaryId)
            && (where.kind === undefined || (g.kind ?? 'assigned') === where.kind)),
        );
        return { count: before - draft.grants.length };
      }),
      createMany: vi.fn(async ({ data }: { data: GrantRow[] }) => {
        draft.grants.push(...data.map((g) => ({ ...g, categories: [...g.categories], kind: g.kind ?? 'assigned' })));
        return { count: data.length };
      }),
      update: vi.fn(async ({ where, data }: {
        where: { userId_subsidiaryId_kind: { userId: string; subsidiaryId: string; kind: string } }; data: { categories?: string[]; role?: string };
      }) => {
        const k = where.userId_subsidiaryId_kind;
        const g = draft.grants.find((r) => r.userId === k.userId && r.subsidiaryId === k.subsidiaryId && (r.kind ?? 'assigned') === k.kind)!;
        if (data.categories !== undefined) g.categories = [...data.categories];
        if (data.role !== undefined) g.role = data.role;
        return {};
      }),
    },
    // phase3-round2-foundation: memberships are the profiles' home memberships here.
    // Two counts: the other active masterkeys of an organisation (the last-masterkey
    // rule) and a person's active memberships elsewhere (an identity-wide disable).
    organisationMembership: {
      // PR2: the membership owns the role; the home one is mirrored on the profile.
      findUnique: vi.fn(async ({ where }: { where: { profileId_organisationId: { profileId: string; organisationId: string } } }) => {
        const { profileId, organisationId } = where.profileId_organisationId;
        const joined = (draft.joined ?? []).find((m) => m.profileId === profileId && m.organisationId === organisationId);
        if (joined) return { role: joined.role, removedAt: null };
        const p = draft.profiles.find((q) => q.id === profileId && q.organisationId === organisationId);
        return p ? { role: p.role, removedAt: draft.removed?.includes(p.id) ? new Date('2026-12-01') : null } : null;
      }),
      update: vi.fn(async ({ where, data }: { where: { profileId_organisationId: { profileId: string; organisationId: string } }; data: { role: string } }) => {
        const { profileId, organisationId } = where.profileId_organisationId;
        const joined = (draft.joined ?? []).find((m) => m.profileId === profileId && m.organisationId === organisationId);
        if (joined) joined.role = data.role;
        else draft.profiles.find((q) => q.id === profileId && q.organisationId === organisationId)!.role = data.role;
        return {};
      }),
      create: vi.fn(async ({ data }: { data: { profileId: string; organisationId: string; role: string } }) => {
        (draft.joined ??= []).push({ ...data });
        return {};
      }),
      count: vi.fn(async ({ where }: { where: any }) => {
        if (where.role === 'masterkey') {
          return draft.profiles.filter((q) => {
            if (q.organisationId !== where.organisationId || q.id === where.profileId.not || q.role !== 'masterkey' || q.disabledAt) return false;
            const invitation = draft.invitations.find((i) => i.profileId === q.id);
            return !invitation || invitation.status === 'accepted';
          }).length;
        }
        throw new Error(`unexpected membership count: ${JSON.stringify(where)}`);
      }),
    },
    membershipNotice: {
      create: vi.fn(async ({ data }: { data: { subsidiaryIds: string[] } }) => {
        draft.notices.push({ ...data } as State['notices'][number]);
        return { id: `notice-${draft.notices.length}` };
      }),
    },
    invitationIssuance: {
      findFirst: vi.fn(async ({ where }: { where: { profileId: string } }) => {
        const g = [...draft.invitations].reverse().find((i) => i.profileId === where.profileId);
        return g ? { id: g.id ?? 'gen-legacy', issuedBy: g.invitedBy, audience: g.audience ?? 'new_account', language: g.language, openKey: g.status === 'pending' || g.status === 'sent' ? 'open' : null } : null;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const g = draft.invitations.find((i) => i.id === where.id && (i.status === 'pending' || i.status === 'sent'));
        if (!g) return { count: 0 };
        g.status = 'usedAt' in data ? 'accepted' : 'cancelledAt' in data ? 'revoked' : 'superseded';
        return { count: 1 };
      }),
    },
    invitation: {
      create: vi.fn(async ({ data }: { data: State['invitations'][number] }) => {
        draft.invitations.push({ ...data, status: 'pending' });
        return {};
      }),
      findUnique: vi.fn(async ({ where }: { where: { profileId: string } }) => draft.invitations.find((i) => i.profileId === where.profileId) ?? null),
      update: vi.fn(async ({ where, data }: { where: { profileId: string }; data: { status: string } }) => {
        draft.invitations.find((i) => i.profileId === where.profileId)!.status = data.status;
        return {};
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
  };

  const prisma = {
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      transactions.begun += 1;
      draft = structuredClone(state);
      const result = await fn(tx);
      state = draft;
      transactions.committed += 1;
      return result;
    }),
  };
  const audit = {
    record: vi.fn(async (actor: RequestUser, entry: Omit<AuditRow, 'actorId' | 'actorRole'>, writer: unknown) => {
      expect(writer).toBe(tx); // in the same transaction as the change
      draft.audits.push({ actorId: actor.id, actorRole: actor.role, ...entry });
    }),
  };
  const service = new AccessAdminService(prisma as unknown as PrismaService, audit as unknown as AuditService);

  /** The caller as the guard authenticated it: a granted role's own grants, else every company. */
  const as = (id: string, over: Partial<RequestUser> = {}): RequestUser => {
    const p = state.profiles.find((q) => q.id === id)!;
    const own = state.grants.filter((g) => g.userId === id).map((g) => g.subsidiaryId);
    return {
      id, email: p.email, fullName: id, role: p.role as RequestUser['role'], organisationId: p.organisationId,
      accessibleSubsidiaryIds: p.role === 'super_admin' || p.role === 'standard_user' ? own : [A, B, C], ...over,
    };
  };
  /** A profile's rows now with their kinds: `company/kind` → `role:categories` (phase3: a company may hold one of each kind). */
  const rowsOf = (id: string) => Object.fromEntries(
    state.grants.filter((g) => g.userId === id)
      .sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId) || (x.kind ?? 'assigned').localeCompare(y.kind ?? 'assigned'))
      .map((g) => [`${g.subsidiaryId}/${g.kind ?? 'assigned'}`, `${g.role ?? 'standard_user'}:${g.categories.join(',')}`]),
  );
  /** A profile's grants now: company → sorted-as-stored categories. */
  const grantsOf = (id: string) => Object.fromEntries(
    state.grants.filter((g) => g.userId === id).sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId)).map((g) => [g.subsidiaryId, g.categories]),
  );
  const roleOf = (id: string) => state.profiles.find((q) => q.id === id)?.role;
  /** Mutates the committed state — what another request did since authentication. */
  const meanwhile = (fn: (s: State) => void) => fn(state);
  return { service, prisma, audit, tx, as, grantsOf, rowsOf, roleOf, meanwhile, state: () => state, audits: () => state.audits, transactions };
}

/** The state, as a value: compare before and after a refusal. */
const snapshot = (w: ReturnType<typeof world>) => structuredClone(w.state());

const MK = 'mk-actor';
const MK2 = 'mk-other';
const SA = 'sa-actor'; // a super_admin granted A
const SAB = 'sa-ab-actor'; // a super_admin granted A and B
const SB = 'sa-b-actor'; // a super_admin granted B
const T = 'target';

describe('Decision 9 — invite', () => {
  const invite = (role: string, access: UserAccessGrantDTO[] = []) => ({ ...INVITE, role: role as UserRole, access });

  it('a masterkey invites a super_admin for A and B: the account, a grant each with no categories, and the invitation plus one audit row per grant', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const outcome = await w.service.inviteMember(w.as(MK), invite('super_admin', [{ subsidiaryId: B, categories: [] }, { subsidiaryId: A, categories: [] }]));
    expect(outcome).toEqual({ kind: 'invited', profileId: expect.any(String), generationId: 'gen-1' });
    const { profileId } = outcome;
    expect(w.roleOf(profileId)).toBe('super_admin');
    expect(w.rowsOf(profileId)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'super_admin:' });
    // PR2: one seven-day generation for the new account, written by the API.
    expect(w.state().invitations).toEqual([expect.objectContaining({ profileId, invitedBy: MK, organisationId: ORG, audience: 'new_account', status: 'pending' })]);
    expect(w.audits().map((r) => [r.action, r.entity, r.entityId, r.diff])).toEqual([
      ['invite', 'invitation', profileId, { role: 'super_admin', language: 'en', subsidiaryIds: [A, B], generationId: 'gen-1' }],
      ['create', 'subsidiary_access', profileId, { subsidiaryId: A, role: 'super_admin' }],
      ['create', 'subsidiary_access', profileId, { subsidiaryId: B, role: 'super_admin' }],
    ]);
    expect(JSON.stringify(w.audits())).not.toContain(INVITE.email);
  });

  it('a masterkey invites a masterkey (Phase 3, item 02): created with no grant, the invitation audited', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const { profileId } = await w.service.inviteMember(w.as(MK), invite('masterkey'));
    expect(w.roleOf(profileId)).toBe('masterkey');
    expect(w.grantsOf(profileId)).toEqual({});
    expect(w.audits().map((r) => [r.action, r.entity])).toEqual([['invite', 'invitation']]);
  });

  it('a masterkey invites a standard user for C, which has no super_admin, with Electricity ticked (Phase 3, item 02)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const { profileId } = await w.service.inviteMember(w.as(MK), invite('standard_user', [{ subsidiaryId: C, categories: ['Electricity'] as Category[] }]));
    expect(w.roleOf(profileId)).toBe('standard_user');
    expect(w.grantsOf(profileId)).toEqual({ [C]: ['Electricity'] });
    expect(w.audits().map((r) => [r.action, r.entity])).toEqual([['invite', 'invitation'], ['create', 'subsidiary_access']]);
  });

  it('a masterkey may not give a masterkey an invitation with a company: access_role_mismatch, nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(MK), invite('masterkey', [{ subsidiaryId: A, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'access_role_mismatch' } });
    expect(w.state()).toEqual(before);
  });

  it('a masterkey invites an auditor with no company: created, no grant', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const { profileId } = await w.service.inviteMember(w.as(MK), invite('auditor'));
    expect(w.roleOf(profileId)).toBe('auditor');
    expect(w.grantsOf(profileId)).toEqual({});
  });

  it('a super_admin granted A and B invites a standard user for A: categories validated, stored sorted and unique, audited with the grant', async () => {
    const w = world([{ id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }]);
    const { profileId } = await w.service.inviteMember(
      w.as(SAB),
      invite('standard_user', [{ subsidiaryId: A, categories: ['Natural Gas', 'Electricity', 'Electricity'] }]),
    );
    expect(w.roleOf(profileId)).toBe('standard_user');
    expect(w.grantsOf(profileId)).toEqual({ [A]: ['Electricity', 'Natural Gas'] });
    expect(w.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([
      ['invite', 'invitation', { role: 'standard_user', language: 'en', subsidiaryIds: [A], generationId: 'gen-1' }],
      ['create', 'subsidiary_access', { subsidiaryId: A, role: 'standard_user', categories: ['Electricity', 'Natural Gas'] }],
    ]);
  });

  it('a row naming another role in an invitation takes the invited role: every named company holds it', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const { profileId } = await w.service.inviteMember(w.as(MK), invite('standard_user', [{ subsidiaryId: A, categories: ['Fuel'], role: 'super_admin' }]));
    expect(w.rowsOf(profileId)).toEqual({ [`${A}/assigned`]: 'standard_user:Fuel' });
  });

  it('a standard user invited with no category ticked is accepted, the grant stored with an empty list', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }]);
    const { profileId } = await w.service.inviteMember(w.as(SA), invite('standard_user', [{ subsidiaryId: A, categories: [] }]));
    expect(w.grantsOf(profileId)).toEqual({ [A]: [] });
  });

  it('a standard user invited for two companies holds both, each with its categories and its own audit row (R6 retired)', async () => {
    const w = world([{ id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }]);
    const { profileId } = await w.service.inviteMember(w.as(SAB), invite('standard_user', [
      { subsidiaryId: A, categories: ['Fuel'] }, { subsidiaryId: B, categories: [] },
    ]));
    expect(w.rowsOf(profileId)).toEqual({ [`${A}/assigned`]: 'standard_user:Fuel', [`${B}/assigned`]: 'standard_user:' });
    expect(w.audits().filter((r) => r.action === 'create').map((r) => r.diff)).toEqual([
      { subsidiaryId: A, role: 'standard_user', categories: ['Fuel'] },
      { subsidiaryId: B, role: 'standard_user', categories: [] },
    ]);
  });

  it('a super_admin granted only A naming C of the same organisation is refused as an unknown company, nothing written', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(SA), invite('standard_user', [{ subsidiaryId: C, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it.each([MK, SA])('a company of another organisation answers as unknown (%s), nothing written', async (actor) => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: SA, role: 'super_admin', grants: { [A]: [] } }]);
    const before = snapshot(w);
    const role = actor === MK ? 'super_admin' : 'standard_user';
    await expect(w.service.inviteMember(w.as(actor), invite(role, [{ subsidiaryId: X, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it.each([
    ['an associate', ASSOCIATE],
    ['a sector group', SECTOR_GROUP],
  ])('an invitation naming %s is refused as not assignable, nothing written (inc26-group-tree)', async (_what, subsidiaryId) => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(MK), invite('super_admin', [{ subsidiaryId: A, categories: [] }, { subsidiaryId, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_assignable', statusCode: 409 } });
    expect(w.state()).toEqual(before);
  });

  it.each([
    ['an associate', ASSOCIATE],
    ['a sector group', SECTOR_GROUP],
  ])('an access change granting %s is refused as not assignable, the grants unchanged', async (_what, subsidiaryId) => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [] } }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [{ subsidiaryId: A, categories: [] }, { subsidiaryId, categories: [] }]))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_assignable' } });
    expect(w.state()).toEqual(before);
  });

  it('a closed node of another organisation still answers as unknown, not as not assignable', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    await expect(w.service.inviteMember(w.as(MK), invite('super_admin', [{ subsidiaryId: X, categories: [] }, { subsidiaryId: ASSOCIATE, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
  });

  it('a super_admin whose grant for A was withdrawn after authentication cannot invite into A: unknown company, nothing written', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }]);
    const actor = w.as(SA); // authenticated holding A
    w.meanwhile((s) => { s.grants = s.grants.filter((g) => g.userId !== SA); });
    const before = snapshot(w);
    await expect(w.service.inviteMember(actor, invite('standard_user', [{ subsidiaryId: A, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it.each([
    ['super_admin', 'standard_user', 'standard_user'],
    ['masterkey', 'auditor', 'auditor'],
    ['masterkey', 'super_admin', 'auditor'],
  ] as const)('a %s demoted to %s between authentication and the lock cannot invite a(n) %s: forbidden, nothing written', async (was, now, role) => {
    const w = world([{ id: 'x', role: was, grants: was === 'super_admin' ? { [A]: [] } : {} }]);
    const actor = w.as('x');
    w.meanwhile((s) => { s.profiles[0].role = now; });
    const before = snapshot(w);
    await expect(w.service.inviteMember(actor, invite(role, role === 'standard_user' ? [{ subsidiaryId: A, categories: [] }] : [])))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });

  it('an actor disabled since authentication is signed out (account_disabled), nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const actor = w.as(MK);
    w.meanwhile((s) => { s.profiles[0].disabledAt = new Date(); });
    const before = snapshot(w);
    await expect(w.service.inviteMember(actor, invite('auditor'))).rejects.toMatchObject({ status: 401, response: { code: 'account_disabled' } });
    expect(w.state()).toEqual(before);
  });
});

describe('phase3 D5 — inviting an address registered in the organisation adds a role', () => {
  const invitePerson = (id: string, role: string, access: UserAccessGrantDTO[] = [], replaceRole?: boolean) => ({
    email: ` ${id.toUpperCase()}@TonyAI.test `, fullName: 'Someone', role: role as UserRole, language: 'en' as const, access,
    ...(replaceRole === undefined ? {} : { replaceRole }),
  });
  const accounts = (w: ReturnType<typeof world>) => w.state().profiles.length;

  it('a masterkey invites a standard user of A as a standard user of B: B added, no account or invitation, one create row, membership_added', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    const people = accounts(w);
    const outcome = await w.service.inviteMember(w.as(MK), invitePerson(T, 'standard_user', [{ subsidiaryId: B, categories: ['Mobile Combustion'] }]));
    expect(outcome).toEqual({ kind: 'membership_added', profileId: T, subsidiaryIds: [B], noticeIds: ['notice-1'] });
    // The email owed, written with the role (task 4.3).
    expect(w.state().notices).toEqual([{ organisationId: ORG, profileId: T, subsidiaryIds: [B], role: 'standard_user' }]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity', [`${B}/assigned`]: 'standard_user:Mobile Combustion' });
    expect(accounts(w)).toBe(people);
    expect(w.tx.profile.create).not.toHaveBeenCalled();
    expect(w.state().invitations).toEqual([]);
    expect(w.audits().map((r) => [r.action, r.entity, r.entityId, r.diff])).toEqual([
      ['create', 'subsidiary_access', T, { subsidiaryId: B, role: 'standard_user', categories: ['Mobile Combustion'] }],
    ]);
    // Not refused for the address: no invite_refused row (account-access).
    expect(w.audits().some((r) => r.action === 'invite_refused')).toBe(false);
  });

  it('a super_admin granted B adds a registered standard user of A (which it cannot see) as a standard user of B', async () => {
    const w = world([{ id: SB, role: 'super_admin', grants: { [B]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    const outcome = await w.service.inviteMember(w.as(SB), invitePerson(T, 'standard_user', [{ subsidiaryId: B, categories: [] }]));
    expect(outcome).toEqual({ kind: 'membership_added', profileId: T, subsidiaryIds: [B], noticeIds: ['notice-1'] });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity', [`${B}/assigned`]: 'standard_user:' });
    expect(w.audits()).toHaveLength(1);
    expect(JSON.stringify(w.audits())).not.toContain(A);
  });

  it('a super_admin granted only B naming C for a registered address answers as an unknown company, nothing written', async () => {
    const w = world([{ id: SB, role: 'super_admin', grants: { [B]: [] } }, { id: T, role: 'standard_user', grants: { [A]: [] } }]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(SB), invitePerson(T, 'standard_user', [{ subsidiaryId: C, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it('the same role in the named company everywhere is membership_exists (409, the role named), nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(T, 'standard_user', [{ subsidiaryId: A, categories: ['Electricity'] }])))
      .rejects.toMatchObject({ status: 409, response: { code: 'membership_exists', params: { role: 'standard_user' } } });
    // An organisation-wide role asked of an account that holds it: the same answer.
    const aud = world([{ id: MK, role: 'masterkey' }, { id: 'aud', role: 'auditor' }]);
    const audBefore = snapshot(aud);
    await expect(aud.service.inviteMember(aud.as(MK), invitePerson('aud', 'auditor')))
      .rejects.toMatchObject({ status: 409, response: { code: 'membership_exists', params: { role: 'auditor' } } });
    expect(w.state()).toEqual(before);
    expect(aud.state()).toEqual(audBefore);
  });

  it('another role in a named company without confirmation is membership_role_conflict naming the role held, nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    const before = snapshot(w);
    for (const replaceRole of [undefined, false]) {
      await expect(w.service.inviteMember(w.as(MK), invitePerson(T, 'super_admin', [{ subsidiaryId: A, categories: [] }], replaceRole)))
        .rejects.toMatchObject({ status: 409, response: { code: 'membership_role_conflict', params: { role: 'standard_user' } } });
    }
    // A conflict in one named company refuses the whole request: B is not added either.
    await expect(w.service.inviteMember(w.as(MK), invitePerson(T, 'super_admin', [{ subsidiaryId: A, categories: [] }, { subsidiaryId: B, categories: [] }])))
      .rejects.toMatchObject({ response: { code: 'membership_role_conflict' } });
    expect(w.state()).toEqual(before);
  });

  it('a masterkey\'s confirmed replacement leaves one role in the company, audited before and after, the account role derived', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'], [B]: ['Fuel'] } }]);
    const outcome = await w.service.inviteMember(w.as(MK), invitePerson(T, 'super_admin', [{ subsidiaryId: A, categories: [] }], true));
    expect(outcome).toEqual({ kind: 'membership_added', profileId: T, subsidiaryIds: [A], noticeIds: ['notice-1'] });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'standard_user:Fuel' });
    expect(w.roleOf(T)).toBe('super_admin');
    expect(w.audits().map((r) => [r.action, r.entity, r.entityId, r.diff])).toEqual([
      ['update', 'subsidiary_access', T, { subsidiaryId: A, before: { role: 'standard_user', categories: ['Electricity'] }, after: { role: 'super_admin' } }],
      ['update', 'profile', T, { before: { role: 'standard_user' }, after: { role: 'super_admin' }, reason: 'derived_from_company_roles' }],
    ]);
    expect(w.state().invitations).toEqual([]);
  });

  it('a super_admin meets the conflict even when it sends replaceRole, and nothing is written', async () => {
    const w = world([
      { id: SA, role: 'super_admin', grants: { [A]: [] } },
      { id: T, role: 'super_admin', grants: { [A]: [] } },
    ]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(SA), invitePerson(T, 'standard_user', [{ subsidiaryId: A, categories: ['Fuel'] }], true)))
      .rejects.toMatchObject({ status: 409, response: { code: 'membership_role_conflict', params: { role: 'super_admin' } } });
    expect(w.state()).toEqual(before);
  });

  it('an auditor invited as a standard user of A: conflict naming auditor, then on confirmation a standard user in A alone', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor' }]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(T, 'standard_user', [{ subsidiaryId: A, categories: ['Electricity'] }])))
      .rejects.toMatchObject({ status: 409, response: { code: 'membership_role_conflict', params: { role: 'auditor' } } });
    expect(w.state()).toEqual(before);
    expect(w.rowsOf(T)).toEqual({});
    const outcome = await w.service.inviteMember(w.as(MK), invitePerson(T, 'standard_user', [{ subsidiaryId: A, categories: ['Electricity'] }], true));
    expect(outcome).toEqual({ kind: 'membership_added', profileId: T, subsidiaryIds: [A], noticeIds: ['notice-1'] });
    expect(w.roleOf(T)).toBe('standard_user');
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity' });
    expect(w.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([
      ['update', 'profile', { before: { role: 'auditor' }, after: { role: 'standard_user' } }],
      ['create', 'subsidiary_access', { subsidiaryId: A, role: 'standard_user', categories: ['Electricity'] }],
    ]);
  });

  it('a confirmed replacement of a company person by an organisation-wide role withdraws every row, each audited', async () => {
    const w = world([
      { id: MK, role: 'masterkey' },
      { id: T, role: 'super_admin', grants: { [A]: [] }, reports: { [B]: ['Fuel'] }, reportsAs: 'standard_user' },
    ]);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(T, 'auditor')))
      .rejects.toMatchObject({ response: { code: 'membership_role_conflict', params: { role: 'super_admin' } } });
    const outcome = await w.service.inviteMember(w.as(MK), invitePerson(T, 'auditor', [], true));
    expect(outcome).toEqual({ kind: 'membership_added', profileId: T, subsidiaryIds: [], noticeIds: [] });
    expect(w.roleOf(T)).toBe('auditor');
    expect(w.rowsOf(T)).toEqual({});
    expect(w.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([
      ['delete', 'subsidiary_access', { subsidiaryId: A, kind: 'assigned', role: 'super_admin', reason: 'role changed from super_admin to auditor' }],
      ['delete', 'subsidiary_access', { subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', reason: 'role changed from super_admin to auditor' }],
      ['update', 'profile', { before: { role: 'super_admin' }, after: { role: 'auditor' } }],
    ]);
  });

  it('a masterkey whose own membership is still pending acts with nothing (PR2: a pending invitation confers no authority), nothing changed', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    w.meanwhile((s) => { s.invitations.push({ profileId: MK, status: 'sent', language: 'en', invitedBy: null }); });
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(MK2, 'standard_user', [{ subsidiaryId: A, categories: [] }], true)))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(MK2, 'auditor', [], true)))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
    // With another active masterkey, the same request replaces the role.
    const two = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    await two.service.inviteMember(two.as(MK), invitePerson(MK2, 'standard_user', [{ subsidiaryId: A, categories: [] }], true));
    expect(two.roleOf(MK2)).toBe('standard_user');
    expect(two.rowsOf(MK2)).toEqual({ [`${A}/assigned`]: 'standard_user:' });
  });

  it.each([
    [false, 'last_masterkey'],
    [true, 'own_account_forbidden'],
  ] as const)('refuses own role replacement with another active masterkey=%s as %s before any write', async (another, code) => {
    const w = world([{ id: MK, role: 'masterkey' }, ...(another ? [{ id: MK2, role: 'masterkey' as const }] : [])]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(MK, 'auditor', [], true)))
      .rejects.toMatchObject({ response: { code } });
    await expect(w.service.inviteMember(w.as(MK), invitePerson(MK, 'standard_user', [{ subsidiaryId: A, categories: [] }], true)))
      .rejects.toMatchObject({ response: { code } });
    expect(w.state()).toEqual(before);
  });

  it('an address of another organisation is invited into this one (PR2, account-access): a pending membership with the role and companies, an existing-identity generation, no refusal, its home untouched', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor', organisationId: OTHER_ORG }]);
    const outcome = await w.service.inviteMember(w.as(MK), invitePerson(T, 'standard_user', [{ subsidiaryId: A, categories: [] }]));
    expect(outcome).toEqual({ kind: 'invited', profileId: T, generationId: 'gen-1' });
    expect(w.state().joined).toEqual([{ profileId: T, organisationId: ORG, role: 'standard_user' }]);
    // The home organisation's role stays as it was.
    expect(w.roleOf(T)).toBe('auditor');
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:' });
    expect(w.state().invitations).toEqual([expect.objectContaining({ profileId: T, organisationId: ORG, audience: 'existing_identity', invitedBy: MK })]);
    expect(w.audits().map((r) => r.action)).toEqual(['invite', 'create']);
    expect(JSON.stringify(w.audits())).not.toContain(OTHER_ORG);
  });

  // phase3-follow-ups-group-a, item 5 (design D1): a super_admin is not told
  // the organisation-wide role an address holds.
  it.each(['auditor', 'masterkey'] as const)(
    'a super_admin inviting a %s\'s address is answered email_unavailable, naming no role, one counted invite_refused row, nothing else changed',
    async (held) => {
      const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: MK, role: 'masterkey' }, { id: T, role: held }]);
      const before = snapshot(w);
      for (const replaceRole of [undefined, true]) {
        const refusal = await w.service.inviteMember(w.as(SA), invitePerson(T, 'standard_user', [{ subsidiaryId: A, categories: [] }], replaceRole))
          .catch((e: unknown) => e);
        expect(refusal).toMatchObject({ status: 409, response: { code: 'email_unavailable' } });
        const told = JSON.stringify({ response: (refusal as { getResponse(): unknown }).getResponse(), message: (refusal as Error).message });
        expect(told).not.toMatch(/auditor|masterkey|role/i);
      }
      // Each refusal is audited like an address of another organisation, so it counts toward the bound.
      expect(w.audits().map((r) => [r.actorId, r.action, r.entity, r.entityId, r.diff])).toEqual([
        [SA, 'invite_refused', 'invitation', null, { reason: 'email_unavailable' }],
        [SA, 'invite_refused', 'invitation', null, { reason: 'email_unavailable' }],
      ]);
      expect(JSON.stringify(w.audits())).not.toContain(T);
      expect({ ...w.state(), audits: [] }).toEqual({ ...before, audits: [] });
      expect(w.roleOf(T)).toBe(held);
    },
  );

  it('a masterkey inviting an auditor\'s address still meets membership_role_conflict naming the role', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor' }]);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(T, 'standard_user', [{ subsidiaryId: A, categories: [] }])))
      .rejects.toMatchObject({ status: 409, response: { code: 'membership_role_conflict', params: { role: 'auditor' } } });
    expect(w.audits()).toEqual([]);
  });

  // phase3-follow-ups-group-a, item 11b (design D2): two request-shape
  // refusals before the address is looked up.
  it('a super_admin\'s invitation naming no company is the same 400 for an unknown and a registered address, nothing written, no lookup', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [B]: [] } }]);
    const before = snapshot(w);
    const unknown = await w.service.inviteMember(w.as(SA), invitePerson('nobody', 'standard_user', [])).catch((e: unknown) => e);
    const registered = await w.service.inviteMember(w.as(SA), invitePerson(T, 'standard_user', [])).catch((e: unknown) => e);
    expect(unknown).toMatchObject({ status: 400 });
    expect((registered as { getStatus(): number }).getStatus()).toBe(400);
    expect((registered as { getResponse(): unknown }).getResponse()).toEqual((unknown as { getResponse(): unknown }).getResponse());
    expect((registered as Error).message).toBe((unknown as Error).message);
    expect(w.tx.profile.findUnique.mock.calls.filter((c) => c[0].where.email !== undefined)).toHaveLength(0);
    expect(w.tx.profile.create).not.toHaveBeenCalled();
    expect(w.state()).toEqual(before);
  });

  it('the rule is checked again on the role read under the lock: a masterkey made a super_admin meanwhile is refused, nothing written (QA A6/A7)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    const actor = w.as(MK); // authenticated as a masterkey
    w.meanwhile((s) => {
      s.profiles.find((p) => p.id === MK)!.role = 'super_admin';
      s.grants.push({ userId: MK, subsidiaryId: A, organisationId: ORG, categories: [], kind: 'assigned', role: 'super_admin' });
    });
    const before = snapshot(w);
    await expect(w.service.inviteMember(actor, invitePerson('newcomer', 'standard_user', []))).rejects.toMatchObject({ status: 400 });
    expect(w.tx.profile.findUnique.mock.calls.filter((c) => c[0].where.email !== undefined)).toHaveLength(0);
    expect(w.state()).toEqual(before);
  });

  it('a confirmed replacement to a company role naming no company is a 400, and the auditor stays an auditor', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor' }]);
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(MK), invitePerson(T, 'super_admin', [], true))).rejects.toMatchObject({ status: 400 });
    expect(w.roleOf(T)).toBe('auditor');
    expect(w.state()).toEqual(before);
  });

  it('a masterkey\'s unconfirmed invitation naming no company is still sent (the central reporter assignment)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    const outcome = await w.service.inviteMember(w.as(MK), invitePerson('newcomer', 'standard_user', []));
    expect(outcome).toMatchObject({ kind: 'invited', profileId: expect.any(String) });
    expect(w.state().invitations).toHaveLength(1);
  });
});

describe('Decision 9 — set role', () => {
  it('a masterkey changes another masterkey\'s role: allowed, audited', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    await w.service.setRole(w.as(MK), MK2, UserRole.auditor);
    expect(w.roleOf(MK2)).toBe('auditor');
    expect(w.audits()).toEqual([
      { actorId: MK, actorRole: 'masterkey', action: 'update', entity: 'profile', entityId: MK2, diff: { before: { role: 'masterkey' }, after: { role: 'auditor' } } },
    ]);
  });

  it('a masterkey promotes an auditor to masterkey (Phase 3, item 02): the role changed, one audit row', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor' }]);
    await w.service.setRole(w.as(MK), T, UserRole.masterkey);
    expect(w.roleOf(T)).toBe('masterkey');
    expect(w.audits()).toEqual([
      { actorId: MK, actorRole: 'masterkey', action: 'update', entity: 'profile', entityId: T, diff: { before: { role: 'auditor' }, after: { role: 'masterkey' } } },
    ]);
  });

  it('the only masterkey changing their own role is refused last_masterkey, before own_account_forbidden; nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor' }]);
    const before = snapshot(w);
    for (const id of [MK, MK.toUpperCase()]) {
      await expect(w.service.setRole(w.as(MK), id, UserRole.auditor)).rejects.toMatchObject({ status: 409, response: { code: 'last_masterkey' } });
    }
    expect(w.state()).toEqual(before);
  });

  it('one of two masterkeys changing their own role is refused own_account_forbidden, in any spelling of the id', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    const before = snapshot(w);
    await expect(w.service.setRole(w.as(MK), MK, UserRole.auditor)).rejects.toMatchObject({ response: { code: 'own_account_forbidden' } });
    await expect(w.service.setRole(w.as(MK), MK.toUpperCase(), UserRole.super_admin)).rejects.toMatchObject({ response: { code: 'own_account_forbidden' } });
    expect(w.state()).toEqual(before);
  });

  it('a second masterkey who has not accepted the invitation may be demoted: the first stays active', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    w.meanwhile((s) => { s.invitations.push({ profileId: MK2, status: 'sent', language: 'en', invitedBy: MK }); });
    await w.service.setRole(w.as(MK), MK2, UserRole.auditor);
    expect(w.roleOf(MK2)).toBe('auditor');
  });

  it('a masterkey is refused demoting the only OTHER active masterkey when itself was demoted meanwhile (the lock re-reads the actor)', async () => {
    // Two masterkeys demoting each other: the lock serialises them, and the
    // second request's actor is re-read as an auditor — forbidden.
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    const second = w.as(MK2);
    await w.service.setRole(w.as(MK), MK2, UserRole.auditor);
    const before = snapshot(w);
    await expect(w.service.setRole(second, MK, UserRole.auditor)).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
    expect(w.roleOf(MK)).toBe('masterkey');
  });

  it('a super_admin in A and a standard user in B with a grant for C becomes an auditor: every row withdrawn, each audited with its role, the profile updated', async () => {
    const w = world([
      { id: MK, role: 'masterkey' },
      { id: T, role: 'super_admin', grants: { [A]: [], [B]: ['Electricity'] }, roles: { [B]: 'standard_user' }, reports: { [C]: ['Fuel'] } },
    ]);
    await w.service.setRole(w.as(MK), T, UserRole.auditor);
    expect(w.roleOf(T)).toBe('auditor');
    expect(w.rowsOf(T)).toEqual({});
    const reason = 'role changed from super_admin to auditor';
    expect(w.audits().map((r) => [r.action, r.entity, r.entityId, r.diff])).toEqual([
      ['update', 'profile', T, { before: { role: 'super_admin' }, after: { role: 'auditor' } }],
      ['delete', 'subsidiary_access', T, { subsidiaryId: A, reason, role: 'super_admin' }],
      ['delete', 'subsidiary_access', T, { subsidiaryId: B, reason, role: 'standard_user' }],
      ['delete', 'subsidiary_access', T, { subsidiaryId: C, reason, kind: 'central_reporter', role: 'standard_user', categories: ['Fuel'] }],
    ]);
    // Every row of the account, whatever its company or kind: the one statement
    // the audit rows are read from (the in-memory stub cannot evaluate its WHERE).
    const [strings, ...values] = w.tx.$queryRaw.mock.calls.find(([s]) => s.join('?').includes('DELETE'))!;
    expect(strings.join('?').replace(/\s+/g, ' ').trim()).toBe(
      'DELETE FROM user_subsidiary_access WHERE user_id = ?::uuid AND organisation_id = ?::uuid RETURNING subsidiary_id::text AS "subsidiaryId", kind, role::text AS role, categories',
    );
    expect(values).toEqual([T, ORG]);
  });

  it('a company role asked of an account holding any access row is access_role_mismatch, nothing written (a company role changes per company)', async () => {
    const w = world([
      { id: MK, role: 'masterkey' },
      { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } },
      { id: 'sa-t', role: 'super_admin', grants: { [A]: [] } },
      { id: 'rep', role: 'standard_user', reports: { [B]: ['Fuel'] } },
    ]);
    const before = snapshot(w);
    for (const [id, role] of [
      [T, UserRole.super_admin], [T, UserRole.standard_user], ['sa-t', UserRole.standard_user], ['sa-t', UserRole.super_admin], ['rep', UserRole.super_admin],
    ] as const) {
      await expect(w.service.setRole(w.as(MK), id, role)).rejects.toMatchObject({ status: 409, response: { code: 'access_role_mismatch' } });
    }
    expect(w.state()).toEqual(before);
  });

  it('an account with no access row takes a company role and starts with no company, one audit row', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    await w.service.setRole(w.as(MK), T, UserRole.super_admin);
    expect(w.roleOf(T)).toBe('super_admin');
    expect(w.rowsOf(T)).toEqual({});
    expect(w.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([['update', 'profile', { before: { role: 'standard_user' }, after: { role: 'super_admin' } }]]);
  });

  it('a super_admin granted A and B becomes an auditor: no grant left, two withdrawals audited', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [B]: [], [A]: [] } }]);
    await w.service.setRole(w.as(MK), T, UserRole.auditor);
    expect(w.roleOf(T)).toBe('auditor');
    expect(w.grantsOf(T)).toEqual({});
    const withdrawals = w.audits().filter((r) => r.action === 'delete');
    expect(withdrawals.map((r) => (r.diff as { subsidiaryId: string }).subsidiaryId)).toEqual([A, B]);
  });

  it('an auditor becomes a super_admin: starts with no grant, only the role change audited', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor' }]);
    await w.service.setRole(w.as(MK), T, UserRole.super_admin);
    expect(w.roleOf(T)).toBe('super_admin');
    expect(w.grantsOf(T)).toEqual({});
    expect(w.audits().map((r) => r.action)).toEqual(['update']);
  });

  it.each([
    ['auditor', UserRole.auditor],
    ['super_admin', UserRole.super_admin],
  ] as const)('the same role again (a(n) %s with no access row) writes nothing', async (role, again) => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }, { id: T, role }]);
    const before = snapshot(w);
    await w.service.setRole(w.as(MK), T, again);
    await w.service.setRole(w.as(MK), MK2, UserRole.masterkey);
    expect(w.state()).toEqual(before);
  });

  it('a profile of another organisation answers user_not_found, nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor', organisationId: OTHER_ORG }]);
    const before = snapshot(w);
    await expect(w.service.setRole(w.as(MK), T, UserRole.super_admin)).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it('a masterkey demoted to super_admin between authentication and the lock changes no role, nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor' }]);
    const actor = w.as(MK);
    w.meanwhile((s) => { s.profiles[0].role = 'super_admin'; });
    const before = snapshot(w);
    await expect(w.service.setRole(actor, T, UserRole.super_admin)).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });
});

describe('Decision 9 — disable and enable', () => {
  it('a masterkey disables and re-enables another masterkey', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    await expect(w.service.disableMember(w.as(MK), MK2)).resolves.toEqual({ changed: true });
    await expect(w.service.enableMember(w.as(MK), MK2)).resolves.toEqual({ changed: true });
    expect(w.audits().map((r) => [r.action, r.entityId])).toEqual([['disable', MK2], ['enable', MK2]]);
  });

  it('nobody disables their own account: the only masterkey hears last_masterkey, one of two own_account_forbidden; nothing written', async () => {
    const alone = world([{ id: MK, role: 'masterkey' }]);
    const before = snapshot(alone);
    await expect(alone.service.disableMember(alone.as(MK), MK)).rejects.toMatchObject({ response: { code: 'last_masterkey' } });
    expect(alone.state()).toEqual(before);
    const two = world([{ id: MK, role: 'masterkey' }, { id: MK2, role: 'masterkey' }]);
    await expect(two.service.disableMember(two.as(MK), 'MK-ACTOR')).rejects.toMatchObject({ response: { code: 'own_account_forbidden' } });
    expect(two.audits()).toEqual([]);
  });

  it('a masterkey demoted to auditor between authentication and the lock disables nobody, nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    const actor = w.as(MK);
    w.meanwhile((s) => { s.profiles[0].role = 'auditor'; });
    const before = snapshot(w);
    await expect(w.service.disableMember(actor, T)).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });
});

describe('phase3-round2-foundation — one organisation of several', () => {
  it("refuses to disable or enable a person who belongs to another organisation too: account_in_another_organisation, nothing written", async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }, { id: MK2, role: 'standard_user', disabled: true }]);
    w.meanwhile((s) => { s.elsewhere = [{ profileId: T, organisationId: 'org-other' }, { profileId: MK2, organisationId: 'org-other' }]; });
    const before = snapshot(w);
    await expect(w.service.disableMember(w.as(MK), T)).rejects.toMatchObject({ response: { code: 'account_in_another_organisation' } });
    await expect(w.service.enableMember(w.as(MK), MK2)).rejects.toMatchObject({ response: { code: 'account_in_another_organisation' } });
    expect(w.state()).toEqual(before);
  });

  it("an actor whose membership of the organisation ended since the guard acts with nothing", async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    const actor = w.as(MK);
    w.meanwhile((s) => { s.removed = [MK]; });
    const before = snapshot(w);
    await expect(w.service.disableMember(actor, T)).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });
});

describe('Decision 9 — re-sending an invitation is inviting again (PR2: a new seven-day generation)', () => {
  /** A pending membership: its last generation, issued by `issuedBy`, cancelled. */
  function pending(w: ReturnType<typeof world>, profileId: string, issuedBy: string | null = null, status = 'revoked') {
    w.meanwhile((s) => { s.invitations.push({ id: `old-${profileId}`, profileId, organisationId: ORG, status, language: 'en', invitedBy: issuedBy }); });
  }
  const open = (w: ReturnType<typeof world>, profileId: string) =>
    w.state().invitations.filter((i) => i.profileId === profileId && (i.status === 'pending' || i.status === 'sent'));

  it("a masterkey re-sends any standard user's invitation; a super_admin only its own: the open one superseded, one open after", async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [A]: [] } }]);
    pending(w, T, SA, 'sent');
    await w.service.resendInvitation(w.as(SA), T);
    expect(w.state().invitations.find((i) => i.id === `old-${T}`)?.status).toBe('superseded');
    expect(open(w, T)).toEqual([expect.objectContaining({ invitedBy: SA, organisationId: ORG })]);
    await w.service.resendInvitation(w.as(MK), T);
    expect(open(w, T)).toEqual([expect.objectContaining({ invitedBy: MK })]);
    // Now MK's invitation: the super_admin did not issue it.
    await expect(w.service.resendInvitation(w.as(SA), T)).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    expect(w.audits().filter((r) => r.action === 'invite').map((r) => (r.diff as { resend: boolean }).resend)).toEqual([true, true]);
  });

  it('a super_admin may not re-send a super_admin\'s or an auditor\'s invitation', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'super_admin', grants: { [A]: [] } }, { id: 'aud', role: 'auditor' }]);
    pending(w, T, SA);
    pending(w, 'aud', SA);
    const before = snapshot(w);
    await expect(w.service.resendInvitation(w.as(SA), T)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(w.service.resendInvitation(w.as(SA), 'aud')).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });

  it('a super_admin may not re-send the invitation of a standard user granted only outside its companies (user_not_found); one with no grant it may', async () => {
    const w = world([
      { id: SA, role: 'super_admin', grants: { [A]: [] } },
      { id: T, role: 'standard_user', grants: { [C]: [] } },
      { id: 'none', role: 'standard_user' },
    ]);
    pending(w, T, SA);
    pending(w, 'none', SA);
    const before = snapshot(w);
    await expect(w.service.resendInvitation(w.as(SA), T)).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
    await w.service.resendInvitation(w.as(SA), 'none');
    expect(open(w, 'none')).toHaveLength(1);
  });

  it('an accepted membership is invitation_closed; a cancel closes the open generation once, then invitation_closed', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: [] } }]);
    pending(w, T, MK, 'accepted');
    await expect(w.service.resendInvitation(w.as(MK), T)).rejects.toMatchObject({ status: 409, response: { code: 'invitation_closed' } });
    await expect(w.service.cancelInvitation(w.as(MK), T)).rejects.toMatchObject({ status: 409, response: { code: 'invitation_closed' } });
    const u = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: [] } }]);
    pending(u, T, MK, 'sent');
    await u.service.cancelInvitation(u.as(MK), T);
    expect(u.state().invitations.find((i) => i.id === `old-${T}`)?.status).toBe('revoked');
    expect(u.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([['cancel', 'invitation', { generationId: `old-${T}` }]]);
    await expect(u.service.cancelInvitation(u.as(MK), T)).rejects.toMatchObject({ response: { code: 'invitation_closed' } });
  });
});

describe('Decision 9 — replace access', () => {
  const grant = (subsidiaryId: string, categories: string[] = []): UserAccessGrantDTO => ({ subsidiaryId, categories: categories as Category[] });

  it('a company ticked associate after the check: TA020 answers subsidiary_not_assignable, never a 500 (inc26-group-tree)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [] } }]);
    w.tx.userSubsidiaryAccess.createMany.mockRejectedValueOnce(new Prisma.PrismaClientUnknownRequestError(
      'Error occurred during query execution: ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "TA020", message: "subsidiary_not_assignable: subsidiary x (a associate company) cannot be assigned to a user", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })',
      { clientVersion: 'test' },
    ));
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(A), grant(B)]))
      .rejects.toMatchObject({ status: 409, response: { code: 'subsidiary_not_assignable' } });
  });

  const withRole = (role: 'super_admin' | 'standard_user', g: UserAccessGrantDTO): UserAccessGrantDTO => ({ ...g, role });

  it('a masterkey adds C as a super_admin to a super_admin holding A and B: rows naming no role keep theirs, one audit row naming the role', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [], [B]: [] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(A), grant(B), withRole('super_admin', grant(C))]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'super_admin:', [`${C}/assigned`]: 'super_admin:' });
    expect(w.audits().map((r) => [r.action, r.entity, r.entityId, r.diff])).toEqual([['create', 'subsidiary_access', T, { subsidiaryId: C, role: 'super_admin' }]]);
  });

  it("a masterkey's new company naming no role takes the account's company role (an earlier client's body); a role named changes the derived role, audited", async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin' }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(A)]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:' });
    expect(w.roleOf(T)).toBe('super_admin');
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [withRole('standard_user', grant(A, ['Fuel']))]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Fuel' });
    expect(w.roleOf(T)).toBe('standard_user');
    expect(w.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([
      ['create', 'subsidiary_access', { subsidiaryId: A, role: 'super_admin' }],
      ['update', 'subsidiary_access', { subsidiaryId: A, before: { role: 'super_admin' }, after: { role: 'standard_user', categories: ['Fuel'] } }],
      ['update', 'profile', { before: { role: 'super_admin' }, after: { role: 'standard_user' }, reason: 'derived_from_company_roles' }],
    ]);
  });


  it('categories on a super_admin\'s row — named, or the role kept by naming none — are access_role_mismatch, nothing stored', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [] } }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(A), withRole('super_admin', grant(B, ['Electricity']))]))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_role_mismatch' } });
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(A, ['Electricity'])]))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_role_mismatch' } });
    // An organisation-wide role is no company role.
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [{ ...grant(A), role: 'auditor' as never }]))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_role_mismatch' } });
    expect(w.state()).toEqual(before);
  });

  it('a masterkey changes one company\'s role in place: A becomes super_admin, B\'s standard user row and categories untouched', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'], [B]: ['Fuel'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [withRole('super_admin', grant(A)), grant(B, ['Fuel'])]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'standard_user:Fuel' });
    expect(w.roleOf(T)).toBe('super_admin');
    expect(w.audits().map((r) => [r.action, r.entity, r.entityId, r.diff])).toEqual([
      ['update', 'subsidiary_access', T, { subsidiaryId: A, before: { role: 'standard_user', categories: ['Electricity'] }, after: { role: 'super_admin' } }],
      ['update', 'profile', T, { before: { role: 'standard_user' }, after: { role: 'super_admin' }, reason: 'derived_from_company_roles' }],
    ]);
    expect(JSON.stringify(w.audits())).not.toContain(B);
  });

  it('a masterkey adds B to a standard user of A: both held, each with its own categories (R6 retired)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(A, ['Electricity']), grant(B, ['Fuel'])]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity', [`${B}/assigned`]: 'standard_user:Fuel' });
    expect(w.audits().map((r) => r.diff)).toEqual([{ subsidiaryId: B, role: 'standard_user', categories: ['Fuel'] }]);
  });

  it('a central reporter grant\'s rows are never touched by an access write, even a masterkey\'s empty one', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Water'] }, reports: { [A]: ['Fuel'], [B]: ['Fuel'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, []);
    expect(w.rowsOf(T)).toEqual({ [`${A}/central_reporter`]: 'standard_user:Fuel', [`${B}/central_reporter`]: 'standard_user:Fuel' });
    expect(w.audits().map((r) => [r.action, r.diff])).toEqual([['delete', { subsidiaryId: A, role: 'standard_user' }]]);
    expect(w.tx.userSubsidiaryAccess.deleteMany).toHaveBeenCalledWith({ where: { userId: T, organisationId: ORG, kind: 'assigned', subsidiaryId: { in: [A] } } });
  });

  it('a masterkey adds Mobile Combustion to a standard user\'s grant for A (Phase 3, item 02): both held, one audit row', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(A, ['Electricity', 'Mobile Combustion'])]);
    expect(w.grantsOf(T)).toEqual({ [A]: ['Electricity', 'Mobile Combustion'] });
    expect(w.audits().map((r) => [r.action, r.entity, r.entityId])).toEqual([['update', 'subsidiary_access', T]]);
  });

  it('a masterkey moves a standard user to C, which has no super_admin: A withdrawn, C granted', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(C, ['Electricity'])]);
    expect(w.grantsOf(T)).toEqual({ [C]: ['Electricity'] });
  });

  it('a super_admin cannot change, withdraw or replace a super_admin\'s row in its company: forbidden, nothing written', async () => {
    const w = world([{ id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }, { id: T, role: 'super_admin', grants: { [A]: [] } }]);
    const before = snapshot(w);
    for (const access of [
      [withRole('standard_user', grant(A))], // the role changed
      [], // the row withdrawn
      [grant(B)], // the row dropped while another is added
      [grant(A), withRole('super_admin', grant(B))], // a super_admin named
    ]) {
      await expect(w.service.replaceSubsidiaryAccess(w.as(SAB), T, access)).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(w.state()).toEqual(before);
    // Its row kept as it is (named with its role, or with none) writes nothing.
    await w.service.replaceSubsidiaryAccess(w.as(SAB), T, [withRole('super_admin', grant(A))]);
    await w.service.replaceSubsidiaryAccess(w.as(SAB), T, [grant(A)]);
    expect(w.state()).toEqual(before);
  });

  it('a super_admin naming super_admin for a standard user\'s row, or a new one, is forbidden, nothing written', async () => {
    const w = world([{ id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Fuel'] } }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(SAB), T, [withRole('super_admin', grant(A))])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(w.service.replaceSubsidiaryAccess(w.as(SAB), T, [grant(A, ['Fuel']), withRole('super_admin', grant(B))])).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });

  it('a super_admin adds a standard user\'s role in its company B for a super_admin of A, whose A row stays as it is', async () => {
    const w = world([{ id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }, { id: T, role: 'super_admin', grants: { [A]: [] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(SAB), T, [grant(A), grant(B, ['Fuel'])]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'standard_user:Fuel' });
    expect(w.roleOf(T)).toBe('super_admin');
    expect(w.audits().map((r) => r.diff)).toEqual([{ subsidiaryId: B, role: 'standard_user', categories: ['Fuel'] }]);
  });

  it.each(['auditor', 'masterkey'] as const)(
    'a super_admin acting on a(n) %s answers user_not_found, never revealing the role — with or without access asked; nothing written',
    async (role) => {
      const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role }]);
      const before = snapshot(w);
      await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A)])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
      await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
      expect(w.state()).toEqual(before);
    },
  );

  it.each([
    [MK, 'auditor'],
    [MK, 'masterkey'],
  ] as const)('%s granting a company to a(n) %s is access_role_mismatch, nothing stored; an empty list changes nothing', async (actor, role) => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(actor), T, [grant(A)])).rejects.toMatchObject({ response: { code: 'access_role_mismatch' } });
    await w.service.replaceSubsidiaryAccess(w.as(actor), T, []);
    expect(w.state()).toEqual(before);
  });

  it('a super_admin\'s empty replace on a standard user granted only outside its companies answers user_not_found, writing nothing (owner\'s review P1)', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [C]: ['Fuel'] } }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it('a super_admin withdrawing its own last visible grant of a carried-over account is allowed (the grant was in scope)', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Fuel'], [C]: ['Fuel'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(SA), T, []);
    expect(w.grantsOf(T)).toEqual({ [C]: ['Fuel'] });
  });

  it('categories changed from Electricity to Electricity and Fuel: one update row holding both lists, sorted', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A, ['Fuel', 'Electricity'])]);
    expect(w.grantsOf(T)).toEqual({ [A]: ['Electricity', 'Fuel'] });
    expect(w.audits()).toEqual([{
      actorId: SA, actorRole: 'super_admin', action: 'update', entity: 'subsidiary_access', entityId: T,
      diff: { subsidiaryId: A, before: { role: 'standard_user', categories: ['Electricity'] }, after: { role: 'standard_user', categories: ['Electricity', 'Fuel'] } },
    }]);
  });

  it('saved unchanged — the same categories in another order, repeated — writes nothing and audits nothing', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity', 'Fuel'] } }]);
    const before = snapshot(w);
    await w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A, ['Fuel', 'Electricity', 'Fuel'])]);
    expect(w.state()).toEqual(before);
    expect(w.tx.userSubsidiaryAccess.update).not.toHaveBeenCalled();
    expect(w.tx.userSubsidiaryAccess.createMany).not.toHaveBeenCalled();
    expect(w.tx.userSubsidiaryAccess.deleteMany).not.toHaveBeenCalled();
  });

  it('a masterkey saving a super_admin\'s companies unchanged audits nothing', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [], [B]: [] } }]);
    const before = snapshot(w);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(B), grant(A)]);
    expect(w.state()).toEqual(before);
  });

  it('an unknown category ("Steam") is invalid, the grants unchanged', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A, ['Electricity', 'Steam'])])).rejects.toBeInstanceOf(BadRequestException);
    expect(w.state()).toEqual(before);
  });

  it('a company named twice is invalid, the grants unchanged', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [] } }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [grant(B), grant(B.toUpperCase())])).rejects.toBeInstanceOf(BadRequestException);
    expect(w.state()).toEqual(before);
  });

  it('a standard user\'s grant with no category is stored with an empty list', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user' }]);
    await w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A)]);
    expect(w.grantsOf(T)).toEqual({ [A]: [] });
    expect(w.audits().map((r) => r.diff)).toEqual([{ subsidiaryId: A, role: 'standard_user', categories: [] }]);
  });

  describe('a scoped replace is a diff inside the actor\'s grants', () => {
    const scoped = () => world([
      { id: SA, role: 'super_admin', grants: { [A]: [] } },
      { id: T, role: 'standard_user', grants: { [A]: ['Electricity'], [C]: ['Fuel'] } },
    ]);

    it('a target granted A and C, edited by an actor granted A, keeps C', async () => {
      const w = scoped();
      await w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A, ['Natural Gas'])]);
      expect(w.grantsOf(T)).toEqual({ [A]: ['Natural Gas'], [C]: ['Fuel'] });
      expect(w.audits()).toHaveLength(1);
      expect(JSON.stringify(w.audits())).not.toContain(C);
    });

    it('A unticked by a super_admin of A: the standard user\'s A withdrawn, its other company C unchanged, one audit row naming the role', async () => {
      const w = scoped();
      await w.service.replaceSubsidiaryAccess(w.as(SA), T, []);
      expect(w.grantsOf(T)).toEqual({ [C]: ['Fuel'] });
      expect(w.audits().map((r) => [r.action, r.entity, r.entityId, r.diff])).toEqual([['delete', 'subsidiary_access', T, { subsidiaryId: A, role: 'standard_user' }]]);
      expect(w.tx.userSubsidiaryAccess.deleteMany).toHaveBeenCalledWith({ where: { userId: T, organisationId: ORG, kind: 'assigned', subsidiaryId: { in: [A] } } });
      expect(w.roleOf(T)).toBe('standard_user');
    });

    it('the actor naming C is refused as an unknown company, nothing changed', async () => {
      const w = scoped();
      const before = snapshot(w);
      await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A, ['Electricity']), grant(C, ['Fuel'])]))
        .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
      await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(C, ['Waste'])]))
        .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
      expect(w.state()).toEqual(before);
    });

    it('a super_admin whose grant for A was withdrawn since authentication can neither name A nor withdraw it', async () => {
      const w = scoped();
      const actor = w.as(SA);
      w.meanwhile((s) => { s.grants = s.grants.filter((g) => g.userId !== SA); });
      const before = snapshot(w);
      await expect(w.service.replaceSubsidiaryAccess(actor, T, [grant(A, ['Waste'])])).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
      // Nothing in scope any more: the account is one it does not administer.
      await expect(w.service.replaceSubsidiaryAccess(actor, T, [])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
      expect(w.state()).toEqual(before);
    });

    it('a super_admin demoted to standard user since authentication sets nobody\'s access', async () => {
      const w = scoped();
      const actor = w.as(SA);
      w.meanwhile((s) => { s.profiles.find((p) => p.id === SA)!.role = 'standard_user'; });
      const before = snapshot(w);
      await expect(w.service.replaceSubsidiaryAccess(actor, T, [])).rejects.toBeInstanceOf(ForbiddenException);
      expect(w.state()).toEqual(before);
    });

    it('a target of another organisation answers user_not_found', async () => {
      const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', organisationId: OTHER_ORG }]);
      await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A)])).rejects.toMatchObject({ response: { code: 'user_not_found' } });
      expect(w.audits()).toEqual([]);
    });
  });

  describe('a person holds company roles in any number of companies (ruling R6 retired)', () => {
    it('a super_admin of B adds B to a standard user of A it cannot see: both held, only B audited, A never named', async () => {
      const w = world([{ id: SB, role: 'super_admin', grants: { [B]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
      await w.service.replaceSubsidiaryAccess(w.as(SB), T, [grant(B, ['Fuel'])]);
      expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity', [`${B}/assigned`]: 'standard_user:Fuel' });
      expect(w.audits().map((r) => [r.action, r.diff])).toEqual([['create', { subsidiaryId: B, role: 'standard_user', categories: ['Fuel'] }]]);
      expect(JSON.stringify(w.audits())).not.toContain(A);
    });

    it('moving a user from A to B: B alone held, the withdrawal of A and the grant of B audited', async () => {
      const w = world([{ id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }]);
      await w.service.replaceSubsidiaryAccess(w.as(SAB), T, [grant(B, ['Water'])]);
      expect(w.grantsOf(T)).toEqual({ [B]: ['Water'] });
      expect(w.audits().map((r) => [r.action, r.diff])).toEqual([
        ['delete', { subsidiaryId: A, role: 'standard_user' }],
        ['create', { subsidiaryId: B, role: 'standard_user', categories: ['Water'] }],
      ]);
    });

    it('a carried-over account with A and C keeps both when a super_admin granted A changes A\'s categories', async () => {
      const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'], [C]: ['Fuel'] } }]);
      await w.service.replaceSubsidiaryAccess(w.as(SA), T, [grant(A, ['Waste'])]);
      expect(w.grantsOf(T)).toEqual({ [A]: ['Waste'], [C]: ['Fuel'] });
    });

    it('a carried-over account with A and C can be edited down by an actor who sees both', async () => {
      const w = world([{ id: 'sa-ac', role: 'super_admin', grants: { [A]: [], [C]: [] } }, { id: T, role: 'standard_user', grants: { [A]: [], [C]: [] } }]);
      await w.service.replaceSubsidiaryAccess(w.as('sa-ac'), T, [grant(C, ['Fuel'])]);
      expect(w.grantsOf(T)).toEqual({ [C]: ['Fuel'] });
    });

    it('a super_admin target holds any number of companies', async () => {
      const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin' }]);
      await w.service.replaceSubsidiaryAccess(w.as(MK), T, [A, B, C].map((id) => withRole('super_admin', grant(id))));
      expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'super_admin:', [`${C}/assigned`]: 'super_admin:' });
      expect(w.audits().map((r) => r.diff)).toEqual([A, B, C].map((subsidiaryId) => ({ subsidiaryId, role: 'super_admin' })));
      expect(w.roleOf(T)).toBe('super_admin');
    });
  });
});

/**
 * Self-service registration's write, DB-free: what is written, in one
 * transaction, and what the audit rows hold. The grants, the cooldown claim
 * and the unique index are proven on PostgreSQL in
 * test/int/registration.int.spec.ts.
 */
describe('AccessAdminService.registerOrganisation — self-service registration', () => {
  const INPUT = {
    email: '  Ada@Example.test ',
    fullName: ' Ada Yilmaz ',
    jobTitle: ' Sustainability Manager ',
    companyName: ' Example Holding ',
    language: 'tr' as const,
    consentVersion: 'placeholder-1',
  };

  function registrationSetup(options: { taken?: boolean; failAt?: 'organisation' | 'subsidiary' | 'profile' | 'invitation' | 'consent' | 'audit' } = {}) {
    const writes: { model: string; data: Record<string, unknown> }[] = [];
    const audits: Record<string, unknown>[] = [];
    let committed = false;
    const create = (model: string, result: object = {}) => vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      if (options.failAt === model) throw new Error(`${model} failed`);
      writes.push({ model, data });
      return result;
    });
    const pending: string[] = [];
    const tx = {
      reviewedNotice: { findMany: vi.fn(async () => []) },
      // PR2: the registrant's membership opens pending (`tonyai.membership_pending`).
      $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
        if (strings.join('?').includes('tonyai.membership_pending')) pending.push('on');
        return 1;
      }),
      // PR2: the first generation, written by the API (no `invitations` row).
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (!strings.join('?').includes('INSERT INTO invitation_issuances')) throw new Error(`unexpected raw query: ${strings.join('?')}`);
        if (options.failAt === 'invitation') throw new Error('invitation failed');
        const [profileId, organisationId, recipientEmail, issuedBy, days, origin, supersedesId, , audience, language] = values;
        writes.push({ model: 'invitation', data: { profileId, organisationId, recipientEmail, issuedBy, days, origin, supersedesId, audience, language } });
        return [{ id: 'gen-1', expiresAt: new Date('2026-12-13T00:00:00Z') }];
      }),
      profile: { findUnique: vi.fn(async () => (options.taken ? { id: 'someone' } : null)), create: create('profile') },
      organisation: { create: create('organisation', { id: ORG }) },
      subsidiary: { create: create('subsidiary', { id: SUB }) },
      consent: { create: create('consent') },
    };
    const prisma = {
      $transaction: vi.fn(async (run: (t: typeof tx) => Promise<unknown>) => {
        const result = await run(tx);
        committed = true;
        return result;
      }),
    };
    const audit = {
      record: vi.fn(),
      recordSystem: vi.fn(async (entry: Record<string, unknown>, writer: unknown) => {
        if (options.failAt === 'audit') throw new Error('audit failed');
        expect(writer).toBe(tx); // in the same transaction as the rows
        audits.push(entry);
      }),
    };
    const service = new AccessAdminService(prisma as unknown as PrismaService, audit as unknown as AuditService);
    return { service, tx, prisma, audit, writes, audits, pending, committed: () => committed };
  }

  it('writes the organisation, its default subsidiary, its first masterkey, the invitation and the consent in one transaction', async () => {
    const { service, tx, prisma, writes, pending } = registrationSetup();
    const result = await service.registerOrganisation(INPUT);
    // PR2: the first masterkey's membership is pending until the link is accepted.
    expect(pending).toEqual(['on']);
    expect(result.generationId).toBe('gen-1');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.profile.findUnique).toHaveBeenCalledWith({ where: { email: 'ada@example.test' }, select: { id: true } });
    const byModel = Object.fromEntries(writes.map((w) => [w.model, w.data]));
    expect(byModel.organisation).toEqual({ legalName: 'Example Holding', country: 'TR', geographyCode: 'TR', reportingCurrency: 'TRY' });
    // K1: the company itself, as its one subsidiary — a facility can be added
    // at once; the root of its tree (inc26-group-tree): a controlled holding.
    expect(byModel.subsidiary).toEqual({
      organisationId: ORG,
      legalName: 'Example Holding',
      tradingName: null,
      sector: null,
      geographyCode: 'TR',
      reportingStatus: 'active',
      includedScopes: [1, 2],
      trackingGranularity: 'subsidiary',
      nodeType: 'holding',
      control: 'controlled',
      parentId: null,
    });
    expect(byModel.profile).toEqual({
      id: result.profileId,
      email: 'ada@example.test',
      fullName: 'Ada Yilmaz',
      jobTitle: 'Sustainability Manager',
      role: UserRole.masterkey,
      language: 'tr',
      organisationId: ORG,
    });
    // PR2: a seven-day generation for the new account, issued by nobody.
    expect(byModel.invitation).toEqual({
      profileId: result.profileId, organisationId: ORG, recipientEmail: 'ada@example.test', issuedBy: null, days: 7,
      origin: 'invitation', supersedesId: null, audience: 'new_account', language: 'tr',
    });
    expect(byModel.consent).toEqual({ profileId: result.profileId, kind: 'kvkk_registration', textVersion: 'placeholder-1', language: 'tr' });
    expect(result.organisationId).toBe(ORG);
    expect(writes.map((w) => w.model)).toEqual(['organisation', 'subsidiary', 'profile', 'invitation', 'consent']);
  });

  it('audits the organisation, its subsidiary, the invitation and the consent with no actor — and no name, address, job title or company in any row', async () => {
    const { service, audit, audits } = registrationSetup();
    const { profileId } = await service.registerOrganisation(INPUT);
    expect(audit.record).not.toHaveBeenCalled(); // there is no actor to record as
    expect(audits.map((a) => [a.action, a.entity, a.entityId])).toEqual([
      ['create', 'organisation', ORG],
      ['create', 'subsidiary', SUB],
      ['invite', 'invitation', profileId],
      ['create', 'consent', profileId],
    ]);
    for (const row of audits) {
      expect(row.organisationId).toBe(ORG);
      expect((row.diff as { source: string }).source).toBe('auth:registration');
    }
    expect(audits[1].diff).toMatchObject({ default: true, geographyCode: 'TR' });
    expect(audits[3].diff).toMatchObject({ kind: 'kvkk_registration', textVersion: 'placeholder-1' });
    // Ids are random hex and can spell 'ada' by chance: they are removed
    // before the personal words are looked for.
    const trail = JSON.stringify(audits)
      .toLowerCase()
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
    for (const personal of ['ada', 'yilmaz', 'example.test', 'sustainability', 'example holding']) {
      expect(trail, personal).not.toContain(personal);
    }
  });

  it('refuses an address that already has a profile, writing nothing (D17)', async () => {
    const { service, writes, audits } = registrationSetup({ taken: true });
    await expect(service.registerOrganisation(INPUT)).rejects.toMatchObject({ response: { code: 'email_unavailable' } });
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('reads a unique-index race as the same refusal', async () => {
    const { service, tx } = registrationSetup();
    const { Prisma } = await import('@tonyai/db');
    tx.profile.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
    await expect(service.registerOrganisation(INPUT)).rejects.toMatchObject({ response: { code: 'email_unavailable' } });
  });

  it.each(['organisation', 'subsidiary', 'profile', 'invitation', 'consent', 'audit'] as const)('a failure at the %s step leaves the transaction uncommitted', async (failAt) => {
    const { service, committed } = registrationSetup({ failAt });
    await expect(service.registerOrganisation(INPUT)).rejects.toThrow(`${failAt} failed`);
    expect(committed()).toBe(false);
  });

  it('refuses a language the product does not speak before the database is touched', async () => {
    const { service, prisma } = registrationSetup();
    await expect(service.registerOrganisation({ ...INPUT, language: 'de' as 'en' })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('inviteMember — refusals audited and bounded (pre-g5-security-hardening)', () => {
  const NOW = new Date('2026-11-24T10:00:00.000Z');
  /** A transaction client for one invitation: the actor is an active masterkey of ORG. */
  function invitation(options: { refusals?: number; taken?: boolean; takenRemoved?: boolean; insertRace?: boolean } = {}) {
    const audit = { record: vi.fn(async () => undefined) };
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) =>
        strings.join('?').includes('INSERT INTO invitation_issuances') ? [{ id: 'gen-1', expiresAt: NOW }] : [{ now: NOW }]),
      // PR2: whether the taken address holds a membership of ORG. `takenHere`:
      // yes (the role-add path); otherwise it belongs elsewhere only.
      organisationMembership: {
        findUnique: vi.fn(async () => (options.takenRemoved ? { removedAt: new Date('2026-12-01') } : null)),
        create: vi.fn(async () => ({})),
      },
      auditLog: {
        aggregate: vi.fn(async () => ({ _count: options.refusals ?? 0, _min: { createdAt: new Date(NOW.getTime() - 10 * 60_000) } })),
      },
      profile: {
        findUnique: vi.fn(async (args: { where: { id?: string; email?: string } }) =>
          args.where.id === 'actor'
            ? {
                role: UserRole.masterkey, organisationId: ORG, disabledAt: null, organisation: { offboardedAt: null }, subsidiaryAccess: [],
                // phase3-round2-foundation: the actor's membership of ORG.
                organisationMemberships: [{ role: UserRole.masterkey, removedAt: null, acceptedAt: new Date('2026-01-01'), organisation: { offboardedAt: null } }],
              }
            : options.taken ? { id: 'someone' } : null),
        create: vi.fn(async () => {
          if (options.insertRace) {
            const { Prisma } = await import('@tonyai/db');
            throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
          }
          return {};
        }),
      },
      subsidiary: { findMany: vi.fn(async () => []) },
      userSubsidiaryAccess: { createMany: vi.fn(async () => ({ count: 0 })) },
    };
    const prisma = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
    const service = new AccessAdminService(prisma as unknown as PrismaService, audit as unknown as AuditService);
    return { audit, tx, prisma, service };
  }
  const refusalRows = (audit: { record: ReturnType<typeof vi.fn> }) =>
    audit.record.mock.calls.filter((c) => (c[1] as { action: string }).action === 'invite_refused');

  it('an address whose membership of this organisation ended answers email_unavailable, creates nothing, and audits the refusal without the address', async () => {
    const { audit, tx, service } = invitation({ taken: true, takenRemoved: true });
    await expect(service.inviteMember(user('masterkey'), INVITE)).rejects.toMatchObject({ response: { code: 'email_unavailable' } });
    expect(tx.profile.create).not.toHaveBeenCalled();
    const rows = refusalRows(audit);
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toEqual({ action: 'invite_refused', entity: 'invitation', entityId: null, diff: { reason: 'email_unavailable' } });
    // On the transaction, so it commits with nothing else.
    expect(rows[0][2]).toBe(tx);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(INVITE.email);
  });

  it('an address registered only in another organisation is invited here: a pending membership and an existing-identity generation, answered as a new address (PR2, account-access)', async () => {
    const { audit, tx, service } = invitation({ taken: true });
    const outcome = await service.inviteMember(user('masterkey'), INVITE);
    expect(outcome).toEqual({ kind: 'invited', profileId: 'someone', generationId: 'gen-1' });
    expect(tx.profile.create).not.toHaveBeenCalled();
    expect(tx.organisationMembership.create).toHaveBeenCalledWith({ data: { profileId: 'someone', organisationId: ORG, role: INVITE.role } });
    const insert = tx.$queryRaw.mock.calls.find((c) => (c[0] as unknown as TemplateStringsArray).join('?').includes('INSERT INTO invitation_issuances'))!;
    expect(insert).toContain('existing_identity');
    expect(refusalRows(audit)).toHaveLength(0);
    // Nothing about the person's other organisation, and never the address.
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(INVITE.email);
  });

  it('a new address is invited as before, with no refusal row', async () => {
    const { audit, tx, service } = invitation();
    await expect(service.inviteMember(user('masterkey'), INVITE)).resolves.toMatchObject({ profileId: expect.any(String) });
    expect(tx.profile.create).toHaveBeenCalledTimes(1);
    expect(refusalRows(audit)).toHaveLength(0);
  });

  it.each([false, true])('at five refusals within the hour, every invitation is refused 429 before the lookup (taken: %s)', async (taken) => {
    const { audit, tx, service } = invitation({ refusals: 5, taken });
    const refusal = await service.inviteMember(user('masterkey'), INVITE).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ status: 429, response: { code: 'invite_refusals_exhausted' } });
    // The same answer, whatever the address: it was never looked up.
    expect(tx.profile.findUnique.mock.calls.filter((c) => c[0].where.email !== undefined)).toHaveLength(0);
    expect(tx.profile.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    // A retry hint: until the oldest refusal of the hour (ten minutes old) ages out.
    expect((refusal as { retryAfter: number }).retryAfter).toBe(50 * 60);
  });

  it('below the bound, the count is read for this organisation and the last hour on the database clock', async () => {
    const { tx, service } = invitation({ refusals: 4 });
    await service.inviteMember(user('masterkey'), INVITE);
    expect((tx.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0].join('?')).toBe('SELECT now() AS now');
    expect(tx.auditLog.aggregate).toHaveBeenCalledWith({
      where: { organisationId: ORG, action: 'invite_refused', createdAt: { gt: new Date(NOW.getTime() - 3_600_000) } },
      _count: true,
      _min: { createdAt: true },
    });
  });

  it('an insert that loses the race when another request used the last refusal meanwhile answers the bound, and writes nothing (Codex review)', async () => {
    const { audit, tx, service } = invitation({ insertRace: true });
    tx.auditLog.aggregate
      .mockResolvedValueOnce({ _count: 4, _min: { createdAt: new Date(NOW.getTime() - 10 * 60_000) } })
      .mockResolvedValueOnce({ _count: 5, _min: { createdAt: new Date(NOW.getTime() - 10 * 60_000) } });
    await expect(service.inviteMember(user('masterkey'), INVITE)).rejects.toMatchObject({ status: 429, response: { code: 'invite_refusals_exhausted' } });
    expect(refusalRows(audit)).toHaveLength(0);
  });

  it('an insert that loses the race for the address is the same refusal, audited in its own transaction', async () => {
    const { audit, prisma, service } = invitation({ insertRace: true });
    await expect(service.inviteMember(user('masterkey'), INVITE)).rejects.toMatchObject({ response: { code: 'email_unavailable' } });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(refusalRows(audit)).toHaveLength(1);
  });
});

describe("a masterkey's company view bounds what its access save withdraws (owner review of phase3, P2)", () => {
  const people = (): Seed[] => [{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'], [B]: ['Water'] } }];
  const row = (subsidiaryId: string, categories: string[]): UserAccessGrantDTO => ({ subsidiaryId, categories: categories as Category[] });

  it("with B selected it is shown B's row alone: saving B keeps A's row, untouched and unaudited", async () => {
    const w = world(people());
    await w.service.replaceSubsidiaryAccess(w.as(MK, { viewSubsidiaryId: B }), T, [row(B, ['Water', 'Fuel'])]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity', [`${B}/assigned`]: 'standard_user:Fuel,Water' });
    expect(w.audits().map((r) => [r.action, (r.diff as { subsidiaryId: string }).subsidiaryId])).toEqual([['update', B]]);
  });

  it('with B selected, an empty save withdraws B alone', async () => {
    const w = world(people());
    await w.service.replaceSubsidiaryAccess(w.as(MK, { viewSubsidiaryId: B }), T, []);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity' });
  });

  // Second owner review of phase3 (P2): the editor opened in B writes B alone.
  // A body naming any other company — one the person holds a role in (A) or
  // a new one (C), alone or beside B — is refused as a company outside the
  // view, before anything is written.
  it.each([
    ['a company the person holds a role in', [row(A, ['Fuel'])]],
    ['a new company', [row(C, ['Water'])]],
    ['the viewed company and another', [row(B, ['Water']), row(A, ['Fuel'])]],
  ])('with B selected, a body naming %s is refused subsidiary_not_found: nothing written, no audit row', async (_label, body) => {
    const w = world(people());
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK, { viewSubsidiaryId: B }), T, body))
      .rejects.toMatchObject({ status: 404, response: expect.objectContaining({ code: 'subsidiary_not_found' }) });
    expect(w.state()).toEqual(before);
    expect(w.audits()).toEqual([]);
  });

  it("the reviewer's case: a super_admin in A and a standard user in B, edited with B selected, cannot have A's role turned into a standard user's", async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [], [B]: ['Water'] }, roles: { [B]: 'standard_user' } }]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'standard_user:Water' });
    const before = snapshot(w);
    // The defaults an "Add company" of A would send: a standard user's row.
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK, { viewSubsidiaryId: B }), T, [row(B, ['Water']), { subsidiaryId: A, role: 'standard_user', categories: ['Fuel'] as Category[] }]))
      .rejects.toMatchObject({ status: 404 });
    expect(w.state()).toEqual(before);
    expect(w.rowsOf(T)[`${A}/assigned`]).toBe('super_admin:');
  });

  it('with no company selected the save is the whole selection, as before', async () => {
    const w = world(people());
    await w.service.replaceSubsidiaryAccess(w.as(MK, { viewSubsidiaryId: null }), T, [row(B, ['Water'])]);
    expect(w.rowsOf(T)).toEqual({ [`${B}/assigned`]: 'standard_user:Water' });
  });
});

describe('PR2 review (P1) — a save based on a stale read of the access is refused access_changed', () => {
  const people = (): Seed[] => [
    { id: MK, role: 'masterkey' },
    { id: T, role: 'standard_user', grants: { [A]: ['Electricity', 'Fuel'], [B]: ['Water'] }, reports: { [C]: ['Mobile Combustion'] } },
  ];
  const row = (subsidiaryId: string, categories: string[]): UserAccessGrantDTO => ({ subsidiaryId, categories: categories as Category[] });
  const seen = (subsidiaryId: string, role: 'super_admin' | 'standard_user', categories: string[]): ExpectedUserAccessRow =>
    ({ subsidiaryId, role, categories: categories as Category[] });
  /** What the editor read: both assigned rows (the reporter grant row of C is not part of it). */
  const read = () => [seen(B, 'standard_user', ['Water']), seen(A, 'standard_user', ['Fuel', 'Electricity', 'Fuel'])];

  it('a matching read (any order, categories as a set, the reporter grant row left out) writes as before', async () => {
    const w = world(people());
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [row(A, ['Electricity'])], read());
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity', [`${C}/central_reporter`]: 'standard_user:Mobile Combustion' });
    expect(w.audits().map((r) => r.action)).toEqual(expect.arrayContaining(['delete', 'update']));
  });

  it.each([
    ['a row withdrawn meanwhile', (s: State) => { s.grants = s.grants.filter((g) => !(g.userId === T && g.subsidiaryId === B)); }],
    ['a row added meanwhile', (s: State) => { s.grants.push({ userId: T, subsidiaryId: C, organisationId: ORG, categories: ['Fuel'], kind: 'assigned', role: 'standard_user' }); }],
    ['a row\'s categories changed meanwhile', (s: State) => { s.grants.find((g) => g.userId === T && g.subsidiaryId === B)!.categories = ['Fuel', 'Water']; }],
    ['a row\'s role changed meanwhile', (s: State) => { Object.assign(s.grants.find((g) => g.userId === T && g.subsidiaryId === A)!, { role: 'super_admin', categories: [] }); }],
  ])('%s: 409 access_changed, nothing written, no audit row', async (_label, change) => {
    const w = world(people());
    w.meanwhile(change);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [row(A, ['Electricity', 'Fuel'])], read()))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_changed' } });
    expect(w.state()).toEqual(before);
    expect(w.audits()).toEqual([]);
  });

  it('an expected list naming one company twice matches nothing: 409', async () => {
    const w = world(people());
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [], [...read(), seen(B, 'standard_user', ['Water'])]))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_changed' } });
    expect(w.state()).toEqual(before);
  });

  it('a super_admin row matches with no categories, whatever the expected list names for it', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'super_admin', grants: { [A]: [] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [{ subsidiaryId: A, role: 'super_admin', categories: [] }, { subsidiaryId: B, role: 'super_admin', categories: [] }], [seen(A, 'super_admin', ['Fuel'])]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${B}/assigned`]: 'super_admin:' });
  });

  it("a masterkey with B selected compares B's row alone: a change in A it was not shown does not refuse; a change in B does", async () => {
    const w = world(people());
    w.meanwhile((s) => { s.grants.find((g) => g.userId === T && g.subsidiaryId === A)!.categories = ['Water']; });
    await w.service.replaceSubsidiaryAccess(w.as(MK, { viewSubsidiaryId: B }), T, [row(B, ['Water', 'Fuel'])], [seen(B, 'standard_user', ['Water'])]);
    expect(w.rowsOf(T)[`${B}/assigned`]).toBe('standard_user:Fuel,Water');
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK, { viewSubsidiaryId: B }), T, [row(B, ['Water'])], [seen(B, 'standard_user', ['Water'])]))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_changed' } });
    expect(w.state()).toEqual(before);
  });

  it('a super_admin whose stale read names a person with no row in its companies learns nothing: user_not_found, not access_changed', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [B]: ['Water'] } }]);
    const before = snapshot(w);
    await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [row(A, ['Fuel'])], [seen(A, 'standard_user', ['Fuel'])]))
      .rejects.toMatchObject({ status: 404, response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it("a super_admin compares the rows of its own companies alone", async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user', grants: { [A]: ['Fuel'], [B]: ['Water'] } }]);
    await w.service.replaceSubsidiaryAccess(w.as(SA), T, [row(A, ['Electricity'])], [seen(A, 'standard_user', ['Fuel'])]);
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity', [`${B}/assigned`]: 'standard_user:Water' });
  });

  it.each(['auditor', 'masterkey'] as const)(
    'a person made %s meanwhile (company rows withdrawn): an empty save on the stale read is 409 access_changed, never a success', async (role) => {
      const w = world(people());
      w.meanwhile((s) => {
        s.profiles.find((p) => p.id === T)!.role = role;
        s.grants = s.grants.filter((g) => g.userId !== T);
      });
      expect(w.roleOf(T)).toBe(role);
      const before = snapshot(w);
      await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [], read()))
        .rejects.toMatchObject({ status: 409, response: { code: 'access_changed' } });
      // A non-empty body on the same stale read is refused as a stale read too, before the role mismatch.
      await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [row(A, ['Fuel'])], read()))
        .rejects.toMatchObject({ status: 409, response: { code: 'access_changed' } });
      expect(w.state()).toEqual(before);
      expect(w.audits()).toEqual([]);
    },
  );

  it('an organisation-wide person read as holding no company row: an empty save still succeeds and writes nothing; a scoped actor still learns nothing', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'auditor' }]);
    const before = snapshot(w);
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [], []);
    await expect(w.service.replaceSubsidiaryAccess(w.as(MK), T, [row(A, ['Fuel'])], []))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_role_mismatch' } });
    await expect(w.service.replaceSubsidiaryAccess(w.as(SA), T, [], [seen(A, 'standard_user', ['Fuel'])]))
      .rejects.toMatchObject({ status: 404, response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
    expect(w.audits()).toEqual([]);
  });

  it('without expectedAccess the save is unchanged: last writer wins, as before', async () => {
    const w = world(people());
    w.meanwhile((s) => { s.grants = s.grants.filter((g) => !(g.userId === T && g.subsidiaryId === B)); });
    await w.service.replaceSubsidiaryAccess(w.as(MK), T, [row(A, ['Electricity']), row(B, ['Water'])]);
    expect(w.rowsOf(T)[`${B}/assigned`]).toBe('standard_user:Water');
  });
});

describe('PR2 review — a masterkey with a company selected restores that company\'s withdrawals alone', () => {
  const removal = (over: Partial<NonNullable<State['removals']>[number]> = {}) => ({
    id: 'rm-1', profileId: T, organisationId: ORG, subsidiaryId: A, kind: 'assigned', role: 'standard_user',
    categories: ['Fuel'] as string[], categoriesKnown: true, restoredAt: null, ...over,
  });

  it('with B selected, a withdrawal in A answers user_not_found, nothing written; B restores; organisation-wide restores A', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    w.meanwhile((s) => { s.removals = [removal({ id: 'rm-a' }), removal({ id: 'rm-b', subsidiaryId: B })]; });
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK, { viewSubsidiaryId: B }), T, { removalId: 'rm-a' }))
      .rejects.toMatchObject({ status: 404, response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
    await w.service.restoreAccess(w.as(MK, { viewSubsidiaryId: B }), T, { removalId: 'rm-b' });
    expect(w.rowsOf(T)).toEqual({ [`${B}/assigned`]: 'standard_user:Fuel' });
    await w.service.restoreAccess(w.as(MK, { viewSubsidiaryId: null }), T, { removalId: 'rm-a' });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Fuel', [`${B}/assigned`]: 'standard_user:Fuel' });
  });

  it('with B selected, a reporter grant withdrawal in A is refused the same way', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    w.meanwhile((s) => { s.removals = [removal({ kind: 'central_reporter', categories: ['Mobile Combustion'] })]; });
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK, { viewSubsidiaryId: B }), T, { removalId: 'rm-1' }))
      .rejects.toMatchObject({ status: 404, response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
  });
});

describe('a company role with no company row holds no power (owner review of phase3, P1)', () => {
  const NONE = 'sa-no-company'; // a super_admin whose last company role was withdrawn
  const people = (): Seed[] => [{ id: MK, role: 'masterkey' }, { id: NONE, role: 'super_admin' }, { id: T, role: 'standard_user', grants: { [A]: ['Electricity'] } }];
  // It names the company it held: an invitation naming none is a 400 before
  // any power is read (phase3-follow-ups-group-a, D2), which would prove less.
  const invite = {
    email: 'new@tonyai.test', fullName: 'New', role: UserRole.standard_user, language: 'en' as const,
    access: [{ subsidiaryId: A, categories: [] }] as UserAccessGrantDTO[],
  };

  it.each([
    ['no membership (as the guard admitted it before the fix)', { membership: null }],
    ['the company membership it held (withdrawn since)', { membership: { kind: 'company' as const, subsidiaryId: A } }],
  ])('under %s: a standard-user invitation is refused, nothing written', async (_label, over) => {
    const w = world(people());
    const before = snapshot(w);
    await expect(w.service.inviteMember(w.as(NONE, over), invite)).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });

  it('under no membership: an access write and a disable are refused too', async () => {
    const w = world(people());
    const before = snapshot(w);
    const actor = w.as(NONE, { membership: null });
    await expect(w.service.replaceSubsidiaryAccess(actor, T, [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(w.service.disableMember(actor, T)).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
  });
});

describe("a child company's creator (inc26-group-tree, design D5)", () => {
  /** What `SubsidiariesService.create` does around its insert, in one transaction. */
  async function createChild(w: ReturnType<typeof world>, actor: RequestUser, parentId: string, childId: string) {
    return w.prisma.$transaction(async (tx) => {
      await w.service.lockChildCompanyCreator(tx as never, actor, parentId);
      await w.service.grantChildCompanyCreator(tx as never, actor, childId);
    });
  }

  it('grants a super_admin the child it created under a granted company, with its audit row — and nobody else', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }]);
    await createChild(w, w.as(SA), A, C);
    expect(w.rowsOf(SA)).toEqual({ [`${A}/assigned`]: 'super_admin:', [`${C}/assigned`]: 'super_admin:' });
    expect(w.grantsOf(SAB)).toEqual({ [A]: [], [B]: [] });
    expect(w.audits()).toEqual([
      { actorId: SA, actorRole: 'super_admin', action: 'create', entity: 'subsidiary_access', entityId: SA, diff: { subsidiaryId: C, role: 'super_admin' } },
    ]);
  });

  it('answers a parent outside its grants as unknown, granting nothing', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }]);
    const before = snapshot(w);
    await expect(createChild(w, w.as(SA), B, C)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it('reads the grants as they stand now: a parent withdrawn since authentication answers as unknown', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }]);
    const actor = w.as(SA);
    w.meanwhile((s) => { s.grants = s.grants.filter((g) => g.userId !== SA); });
    await expect(createChild(w, actor, A, C)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
  });

  it('refuses a role without the power, and grants a masterkey nothing (it reads the whole organisation)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: 'su', role: 'standard_user', grants: { [A]: [] } }]);
    await expect(createChild(w, w.as('su'), A, C)).rejects.toBeInstanceOf(ForbiddenException);
    await createChild(w, w.as(MK), A, C);
    expect(w.grantsOf(MK)).toEqual({});
    expect(w.audits()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// inc26-central-reporter-onboarding (tasks 3.2–3.5, 3.7): the grant is rows of
// `user_subsidiary_access` with kind `central_reporter`; only a masterkey
// writes it, and every other access write leaves it exactly as it was.
// ---------------------------------------------------------------------------

describe('central reporting — ordinary access writes act on company rows only (task 3.2, phase3 D1)', () => {
  const R = 'reporter'; // a standard user in C, a grant for A and B
  const grantRows = { [A]: ['Mobile Combustion'], [B]: ['Mobile Combustion'] };
  const reporterWorld = (extra: Seed[] = []) => world([
    { id: MK, role: 'masterkey' },
    { id: SA, role: 'super_admin', grants: { [A]: [] } },
    { id: 'sa-c', role: 'super_admin', grants: { [C]: [] } },
    { id: 'sa-bc', role: 'super_admin', grants: { [B]: [], [C]: [] } },
    { id: 'sa-ac', role: 'super_admin', grants: { [A]: [], [C]: [] } },
    { id: R, role: 'standard_user', grants: { [C]: ['Water'] }, reports: grantRows },
    ...extra,
  ]);
  const grant = (subsidiaryId: string, categories: string[] = []): UserAccessGrantDTO => ({ subsidiaryId, categories: categories as Category[] });

  it("an earlier client's body (no role) changes the company row's categories and leaves the grant as it was", async () => {
    const w = reporterWorld();
    await w.service.replaceSubsidiaryAccess(w.as('sa-c'), R, [grant(C, ['Water', 'Electricity'])]);
    expect(w.rowsOf(R)).toEqual({
      [`${A}/central_reporter`]: 'standard_user:Mobile Combustion',
      [`${B}/central_reporter`]: 'standard_user:Mobile Combustion',
      [`${C}/assigned`]: 'standard_user:Electricity,Water',
    });
  });

  it('a super_admin of an owning company saving an empty access (no company row it sees) writes nothing', async () => {
    const w = reporterWorld();
    const before = snapshot(w);
    // access-roles "Saving the same access again": the grant row for A is one
    // the super_admin sees, so the save is answered and changes nothing.
    await expect(w.service.replaceSubsidiaryAccess(w.as(SA), R, [])).resolves.toBeUndefined();
    expect(w.state()).toEqual(before);
  });

  it('a company role beside a grant row: a super_admin of A adds the reporter as a standard user of A, each row kept with its kind', async () => {
    const w = reporterWorld();
    await w.service.replaceSubsidiaryAccess(w.as(SA), R, [grant(A, ['Electricity'])]);
    expect(w.rowsOf(R)).toEqual({
      [`${A}/assigned`]: 'standard_user:Electricity',
      [`${A}/central_reporter`]: 'standard_user:Mobile Combustion',
      [`${B}/central_reporter`]: 'standard_user:Mobile Combustion',
      [`${C}/assigned`]: 'standard_user:Water',
    });
    expect(w.audits().map((r) => [r.action, r.diff])).toEqual([['create', { subsidiaryId: A, role: 'standard_user', categories: ['Electricity'] }]]);
    // Withdrawn again by the same super_admin: the grant row for A stays.
    await w.service.replaceSubsidiaryAccess(w.as(SA), R, []);
    expect(w.rowsOf(R)[`${A}/central_reporter`]).toBe('standard_user:Mobile Combustion');
    expect(w.rowsOf(R)[`${A}/assigned`]).toBeUndefined();
  });

  it('moving the company row to a company outside the grant is allowed, the grant companies not counted', async () => {
    const w = world([
      { id: 'sa-bc', role: 'super_admin', grants: { [B]: [], [C]: [] } },
      { id: R, role: 'standard_user', grants: { [C]: ['Water'] }, reports: { [A]: ['Mobile Combustion'] } },
    ]);
    await w.service.replaceSubsidiaryAccess(w.as('sa-bc'), R, [grant(B, ['Water'])]);
    expect(w.rowsOf(R)).toEqual({ [`${A}/central_reporter`]: 'standard_user:Mobile Combustion', [`${B}/assigned`]: 'standard_user:Water' });
  });

  it('a central reporter\'s last company role may be withdrawn (no main company): the grant stays, the account role follows the grant', async () => {
    const w = world([
      { id: 'sa-c', role: 'super_admin', grants: { [C]: [] } },
      { id: R, role: 'super_admin', grants: { [C]: [] }, roles: { [C]: 'standard_user' }, reports: { [A]: ['Fuel'] }, reportsAs: 'standard_user' },
    ]);
    await w.service.replaceSubsidiaryAccess(w.as('sa-c'), R, []);
    expect(w.rowsOf(R)).toEqual({ [`${A}/central_reporter`]: 'standard_user:Fuel' });
    expect(w.roleOf(R)).toBe('standard_user');
    expect(w.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([
      ['delete', 'subsidiary_access', { subsidiaryId: C, role: 'standard_user' }],
      ['update', 'profile', { before: { role: 'super_admin' }, after: { role: 'standard_user' }, reason: 'derived_from_company_roles' }],
    ]);
  });
});

describe('central reporting — the masterkey gives, changes and withdraws the grant (task 3.5, phase3 D8)', () => {
  const R = 'reporter';
  const MC = ['Mobile Combustion'] as Category[];
  const base = (extra: Seed[] = []) => world([
    { id: MK, role: 'masterkey' },
    { id: SA, role: 'super_admin', grants: { [A]: [], [C]: [] } },
    { id: R, role: 'standard_user', grants: { [C]: ['Water'] } },
    ...extra,
  ]);

  it.each(invalidReviews)('refuses a reviewed grant without writing when %s', async reason => {
    const w = base();
    vi.spyOn(w.tx.inventoryApplicabilityCell, 'findMany').mockResolvedValue(
      reporterBoundaryRows(A, B).flatMap(({ subsidiaryId, categories }) =>
        categories.map(category => ({ subsidiaryId, category, locationId: null, applicability: 'included' }))),
    );
    await expect(w.service.setCentralReporterGrant(w.as(MK), R, invalidReporterGrant(A, B, reason)))
      .rejects.toMatchObject({ status: 409, response: { code: 'reporter_grant_review_required' } });
    expect(w.rowsOf(R)).toEqual({ [`${C}/assigned`]: 'standard_user:Water' });
    expect(w.audits()).toEqual([]);
  });

  it('gives a grant for two companies beside a company role; one audit row each, kind, role and categories, no address or name', async () => {
    const w = base();
    await w.service.setCentralReporterGrant(w.as(MK), R, reviewed({ role: 'standard_user', subsidiaryIds: [B, A], categories: ['Natural Gas', 'Mobile Combustion'] as Category[] }));
    expect(w.rowsOf(R)).toEqual({
      [`${A}/central_reporter`]: 'standard_user:Mobile Combustion,Natural Gas',
      [`${B}/central_reporter`]: 'standard_user:Mobile Combustion,Natural Gas',
      [`${C}/assigned`]: 'standard_user:Water',
    });
    expect(w.audits()).toEqual([A, B].map((subsidiaryId) => ({
      actorId: MK, actorRole: 'masterkey', action: 'create', entity: 'subsidiary_access', entityId: R,
      diff: { subsidiaryId, kind: 'central_reporter', role: 'standard_user', categories: ['Mobile Combustion', 'Natural Gas'] },
    })));
    expect(JSON.stringify(w.audits())).not.toMatch(/@tonyai\.test/);
  });

  it('locks each (company, category) it adds, exclusive, in one order, before any row is written; a withdrawal or an unchanged category locks nothing (owner review P1)', async () => {
    const w = base();
    const rawCalls = () => w.tx.$executeRaw.mock.calls as unknown as [string[], ...unknown[]][];
    const isReported = (strings: string[]) => strings.join('?').includes("'tonyai.reported_category'");
    const reportedLocks = () => rawCalls()
      .filter(([strings]) => isReported(strings))
      .map(([strings, ...values]) => [strings.join('?').includes('lock_shared') ? 'shared' : 'exclusive', ...values]);
    const firstWrite = () => Math.min(...['createMany', 'update', 'deleteMany'].flatMap((op) =>
      (w.tx.userSubsidiaryAccess as unknown as Record<string, { mock: { invocationCallOrder: number[] } }>)[op]?.mock.invocationCallOrder ?? []));
    await w.service.setCentralReporterGrant(w.as(MK), R, reviewed({ role: 'standard_user', subsidiaryIds: [B, A], categories: ['Natural Gas', 'Mobile Combustion'] as Category[] }));
    expect(reportedLocks()).toEqual([
      ['exclusive', A, 'Mobile Combustion'], ['exclusive', A, 'Natural Gas'], ['exclusive', B, 'Mobile Combustion'], ['exclusive', B, 'Natural Gas'],
    ]);
    const lockOrder = w.tx.$executeRaw.mock.invocationCallOrder.filter((_, i) => isReported(rawCalls()[i]![0]));
    expect(Math.max(...lockOrder)).toBeLessThan(firstWrite());
    w.tx.$executeRaw.mockClear();
    // Natural Gas withdrawn, Electricity added, Mobile Combustion kept; B withdrawn.
    await w.service.setCentralReporterGrant(w.as(MK), R, reviewed({ role: 'standard_user', subsidiaryIds: [A], categories: ['Electricity', 'Mobile Combustion'] as Category[] }));
    expect(reportedLocks()).toEqual([['exclusive', A, 'Electricity']]);
  });

  it('narrows (a company withdrawn, audited with what it held), re-categorises, and withdraws the whole grant with no company', async () => {
    const w = base();
    await w.service.setCentralReporterGrant(w.as(MK), R, reviewed({ role: 'standard_user', subsidiaryIds: [A, B], categories: MC }));
    const auditsBefore = w.audits().length;
    await w.service.setCentralReporterGrant(w.as(MK), R, reviewed({ role: 'standard_user', subsidiaryIds: [A], categories: ['Electricity'] as Category[] }));
    expect(w.rowsOf(R)).toEqual({ [`${A}/central_reporter`]: 'standard_user:Electricity', [`${C}/assigned`]: 'standard_user:Water' });
    const state = (categories: Category[]) => ({ kind: 'central_reporter', role: 'standard_user', categories });
    expect(w.audits().slice(auditsBefore).map((a) => [a.action, a.diff])).toEqual([
      ['update', { subsidiaryId: A, before: state(MC), after: state(['Electricity'] as Category[]) }],
      ['delete', { subsidiaryId: B, ...state(MC) }],
    ]);
    await w.service.setCentralReporterGrant(w.as(MK), R, { role: 'standard_user', subsidiaryIds: [], categories: [] });
    expect(w.rowsOf(R)).toEqual({ [`${C}/assigned`]: 'standard_user:Water' });
    // Saving the same thing again writes nothing.
    const before = snapshot(w);
    await w.service.setCentralReporterGrant(w.as(MK), R, { role: 'standard_user', subsidiaryIds: [], categories: [] });
    expect(w.state()).toEqual(before);
  });

  it('changes the role a grant names: one update row per company, the role before and after', async () => {
    const w = base([{ id: 'none', role: 'standard_user', reports: { [A]: ['Fuel'] } }]);
    await w.service.setCentralReporterGrant(w.as(MK), 'none', reviewed({ role: 'super_admin', subsidiaryIds: [A], categories: ['Fuel'] as Category[] }));
    expect(w.rowsOf('none')).toEqual({ [`${A}/central_reporter`]: 'super_admin:Fuel' });
    expect(w.audits().map((a) => [a.action, a.entity, a.diff])).toEqual([
      ['update', 'subsidiary_access', {
        subsidiaryId: A,
        before: { kind: 'central_reporter', role: 'standard_user', categories: ['Fuel'] },
        after: { kind: 'central_reporter', role: 'super_admin', categories: ['Fuel'] },
      }],
      ['update', 'profile', { before: { role: 'standard_user' }, after: { role: 'super_admin' }, reason: 'derived_from_company_roles' }],
    ]);
  });

  it('refuses companies with no category as invalid input, before the database', async () => {
    const w = base();
    await expect(w.service.setCentralReporterGrant(w.as(MK), R, { role: 'standard_user', subsidiaryIds: [A], categories: [] })).rejects.toBeInstanceOf(BadRequestException);
    expect(w.prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['no role', undefined],
    ['an organisation-wide role', 'auditor'],
    ['a retired role', 'consultant'],
  ])('a grant naming %s is invalid input (400), before the database', async (_what, role) => {
    const w = base();
    await expect(w.service.setCentralReporterGrant(w.as(MK), R, { role: role as never, subsidiaryIds: [A], categories: MC }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(w.prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(['super_admin', 'standard_user', 'auditor'] as const)('a %s is forbidden, nothing written', async (role) => {
    const w = base([{ id: 'actor-x', role, grants: role === 'auditor' ? {} : { [A]: [] } }]);
    await expect(w.service.setCentralReporterGrant(w.as('actor-x'), R, { role: 'standard_user', subsidiaryIds: [A], categories: MC })).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a grant to a super_admin of T is saved: T\'s company row kept, the grant rows added beside it (one in T too), the role named', async () => {
    const w = base([{ id: 'sa-t', role: 'super_admin', grants: { [C]: [] } }]);
    await w.service.setCentralReporterGrant(w.as(MK), 'sa-t', reviewed({ role: 'standard_user', subsidiaryIds: [A, B, C], categories: MC }));
    expect(w.rowsOf('sa-t')).toEqual({
      [`${A}/central_reporter`]: 'standard_user:Mobile Combustion',
      [`${B}/central_reporter`]: 'standard_user:Mobile Combustion',
      [`${C}/assigned`]: 'super_admin:',
      [`${C}/central_reporter`]: 'standard_user:Mobile Combustion',
    });
    expect(w.roleOf('sa-t')).toBe('super_admin');
    expect(w.audits().map((a) => [a.action, a.entity, a.diff])).toEqual([A, B, C].map((subsidiaryId) => [
      'create', 'subsidiary_access', { subsidiaryId, kind: 'central_reporter', role: 'standard_user', categories: MC },
    ]));
  });

  it('a grant naming super_admin to a person with no company role: the grant is their only membership, the account role derived from it', async () => {
    const w = base([{ id: 'none', role: 'standard_user' }]);
    await w.service.setCentralReporterGrant(w.as(MK), 'none', reviewed({ role: 'super_admin', subsidiaryIds: [A, B], categories: MC }));
    expect(w.rowsOf('none')).toEqual({
      [`${A}/central_reporter`]: 'super_admin:Mobile Combustion',
      [`${B}/central_reporter`]: 'super_admin:Mobile Combustion',
    });
    expect(w.roleOf('none')).toBe('super_admin');
    expect(w.audits().map((a) => [a.action, a.entity, a.diff])).toEqual([
      ['create', 'subsidiary_access', { subsidiaryId: A, kind: 'central_reporter', role: 'super_admin', categories: MC }],
      ['create', 'subsidiary_access', { subsidiaryId: B, kind: 'central_reporter', role: 'super_admin', categories: MC }],
      ['update', 'profile', { before: { role: 'standard_user' }, after: { role: 'super_admin' }, reason: 'derived_from_company_roles' }],
    ]);
  });

  it('a grant saved with no company withdraws only the grant rows: a company row in the same company stays', async () => {
    const w = base([{ id: 'both', role: 'super_admin', grants: { [A]: [] }, reports: { [A]: ['Fuel'], [B]: ['Fuel'] } }]);
    await w.service.setCentralReporterGrant(w.as(MK), 'both', { role: 'standard_user', subsidiaryIds: [], categories: [] });
    expect(w.rowsOf('both')).toEqual({ [`${A}/assigned`]: 'super_admin:' });
    expect(w.roleOf('both')).toBe('super_admin');
    expect(w.audits().map((a) => [a.action, a.diff])).toEqual([
      ['delete', { subsidiaryId: A, kind: 'central_reporter', role: 'standard_user', categories: ['Fuel'] }],
      ['delete', { subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: ['Fuel'] }],
    ]);
    expect(w.tx.userSubsidiaryAccess.deleteMany).toHaveBeenCalledWith({ where: { userId: 'both', organisationId: ORG, kind: 'central_reporter', subsidiaryId: { in: [A, B] } } });
  });

  it.each(['auditor', 'masterkey'] as const)('a grant to a(n) %s is access_role_mismatch — also an empty one — nothing written', async (role) => {
    const w = base([{ id: 'org-wide', role }]);
    const before = snapshot(w);
    await expect(w.service.setCentralReporterGrant(w.as(MK), 'org-wide', { role: 'standard_user', subsidiaryIds: [A], categories: MC }))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_role_mismatch' } });
    await expect(w.service.setCentralReporterGrant(w.as(MK), 'org-wide', { role: 'standard_user', subsidiaryIds: [], categories: [] }))
      .rejects.toMatchObject({ status: 409, response: { code: 'access_role_mismatch' } });
    expect(w.state()).toEqual(before);
  });

  it('a person of another organisation answers user_not_found, nothing written', async () => {
    const w = base([{ id: 'far', role: 'standard_user', organisationId: OTHER_ORG }]);
    const before = snapshot(w);
    await expect(w.service.setCentralReporterGrant(w.as(MK), 'far', { role: 'standard_user', subsidiaryIds: [A], categories: MC }))
      .rejects.toMatchObject({ response: { code: 'user_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it('names only companies of the organisation that hold records', async () => {
    const w = base();
    const before = snapshot(w);
    await expect(w.service.setCentralReporterGrant(w.as(MK), R, { role: 'standard_user', subsidiaryIds: [A, ASSOCIATE], categories: MC }))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_assignable' } });
    await expect(w.service.setCentralReporterGrant(w.as(MK), R, { role: 'standard_user', subsidiaryIds: [SECTOR_GROUP], categories: MC }))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_assignable' } });
    await expect(w.service.setCentralReporterGrant(w.as(MK), R, { role: 'standard_user', subsidiaryIds: [X], categories: MC }))
      .rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(w.state()).toEqual(before);
  });

  it("a grant over companies whose own standard users hold the categories is saved (design D7: closed at read time); their rows untouched", async () => {
    const w = base([
      { id: 'own-a', role: 'standard_user', grants: { [A]: ['Mobile Combustion'] } },
      { id: 'own-b', role: 'standard_user', grants: { [B]: ['Electricity', 'Mobile Combustion'] } },
    ]);
    await w.service.setCentralReporterGrant(w.as(MK), R, reviewed({ role: 'standard_user', subsidiaryIds: [A, B], categories: ['Electricity', 'Mobile Combustion'] as Category[] }));
    expect(w.rowsOf(R)[`${A}/central_reporter`]).toBe('standard_user:Electricity,Mobile Combustion');
    expect(w.rowsOf('own-a')).toEqual({ [`${A}/assigned`]: 'standard_user:Mobile Combustion' });
    expect(w.rowsOf('own-b')).toEqual({ [`${B}/assigned`]: 'standard_user:Electricity,Mobile Combustion' });
    expect(JSON.stringify(w.audits())).not.toMatch(/own-a|own-b/);
  });

  it('a carried-over account with several company rows takes the grant beside them, none converted (C7 retired)', async () => {
    const w = world([
      { id: MK, role: 'masterkey' },
      { id: R, role: 'standard_user', grants: { [A]: ['Electricity'], [B]: ['Electricity'], [C]: ['Mobile Combustion'] } },
    ]);
    await w.service.setCentralReporterGrant(w.as(MK), R, reviewed({ role: 'standard_user', subsidiaryIds: [B, C], categories: MC }));
    expect(w.rowsOf(R)).toEqual({
      [`${A}/assigned`]: 'standard_user:Electricity',
      [`${B}/assigned`]: 'standard_user:Electricity',
      [`${B}/central_reporter`]: 'standard_user:Mobile Combustion',
      [`${C}/assigned`]: 'standard_user:Mobile Combustion',
      [`${C}/central_reporter`]: 'standard_user:Mobile Combustion',
    });
    expect(w.audits().map((a) => a.action)).toEqual(['create', 'create']);
  });
});

describe('central reporting — withdrawals by other paths (task 3.7)', () => {
  it("a role change to auditor withdraws a grant's rows, each audited with its kind, role and the categories it held", async () => {
    const w = world([
      { id: MK, role: 'masterkey' },
      { id: 'reporter', role: 'standard_user', grants: { [C]: ['Water'] }, reports: { [A]: ['Mobile Combustion'] } },
    ]);
    await w.service.setRole(w.as(MK), 'reporter', UserRole.auditor);
    expect(w.rowsOf('reporter')).toEqual({});
    const withdrawals = w.audits().filter((a) => a.entity === 'subsidiary_access').map((a) => a.diff);
    expect(withdrawals).toEqual([
      { subsidiaryId: A, reason: 'role changed from standard_user to auditor', kind: 'central_reporter', role: 'standard_user', categories: ['Mobile Combustion'] },
      { subsidiaryId: C, reason: 'role changed from standard_user to auditor', role: 'standard_user' },
    ]);
  });
});

// phase3-follow-ups-group-a, item 11a (design D8).
describe('central reporting — disabling a person withdraws the grant', () => {
  const reporter = (): Seed => ({ id: 'reporter', role: 'standard_user', grants: { [C]: ['Water'] }, reports: { [A]: ['Electricity'], [B]: ['Electricity'] } });

  it('the grant rows go with the disabling, one audit row per company beside the disable row; the company roles stay', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, reporter()]);
    expect(await w.service.disableMember(w.as(MK), 'reporter')).toEqual({ changed: true });
    expect(w.rowsOf('reporter')).toEqual({ [`${C}/assigned`]: 'standard_user:Water' });
    expect(w.audits().map((r) => [r.actorId, r.action, r.entity, r.entityId, r.diff])).toEqual([
      [MK, 'disable', 'profile', 'reporter', { invitationRevoked: false }],
      [MK, 'delete', 'subsidiary_access', 'reporter', { subsidiaryId: A, kind: 'central_reporter', role: 'standard_user', categories: ['Electricity'], reason: 'account disabled' }],
      [MK, 'delete', 'subsidiary_access', 'reporter', { subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: ['Electricity'], reason: 'account disabled' }],
    ]);
    expect(JSON.stringify(w.audits())).not.toContain('reporter@tonyai.test');
  });

  it('the derived role follows the rows left: a reporter with no company role keeps its account role from the derivation', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: 'reporter', role: 'standard_user', reports: { [A]: ['Electricity'] } }]);
    await w.service.disableMember(w.as(MK), 'reporter');
    expect(w.rowsOf('reporter')).toEqual({});
    expect(w.roleOf('reporter')).toBe('standard_user');
  });

  it('a company role and a grant on the same company: the grant goes, the company role stays (QA A13)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: 'reporter', role: 'standard_user', grants: { [A]: ['Water'] }, reports: { [A]: ['Electricity'] } }]);
    await w.service.disableMember(w.as(MK), 'reporter');
    expect(w.rowsOf('reporter')).toEqual({ [`${A}/assigned`]: 'standard_user:Water' });
  });

  it('a second disable changes nothing and writes nothing; enabling gives nothing back', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, reporter()]);
    await w.service.disableMember(w.as(MK), 'reporter');
    const after = snapshot(w);
    expect(await w.service.disableMember(w.as(MK), 'reporter')).toEqual({ changed: false });
    expect(w.state()).toEqual(after);
    await w.service.enableMember(w.as(MK), 'reporter');
    expect(w.rowsOf('reporter')).toEqual({ [`${C}/assigned`]: 'standard_user:Water' });
  });

  it('a grant is not given to a disabled person (user_disabled); an empty grant, a withdrawal, still is', async () => {
    // A grant held from before this change, by someone disabled then.
    const w = world([{ id: MK, role: 'masterkey' }, { ...reporter(), disabled: true }]);
    const before = snapshot(w);
    await expect(w.service.setCentralReporterGrant(w.as(MK), 'reporter', { role: 'standard_user', subsidiaryIds: [C], categories: ['Fuel'] }))
      .rejects.toMatchObject({ status: 409, response: { code: 'user_disabled' } });
    expect(w.state()).toEqual(before);
    await w.service.setCentralReporterGrant(w.as(MK), 'reporter', { role: 'standard_user', subsidiaryIds: [], categories: [] });
    expect(w.rowsOf('reporter')).toEqual({ [`${C}/assigned`]: 'standard_user:Water' });
    expect(w.audits().filter((r) => r.action === 'delete')).toHaveLength(2);
  });
});

describe('central reporting — the review passes of 2026-11-26 (qa-auditor A5, A11, A18/A20, A23)', () => {
  const grantRow = (subsidiaryId: string, categories: string[] = []): UserAccessGrantDTO => ({ subsidiaryId, categories: categories as Category[] });

  it('saving the same grant again writes nothing — no update, no audit row', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: 'rep', role: 'standard_user', grants: { [C]: ['Water'] }, reports: { [A]: ['Fuel'] } }]);
    const before = snapshot(w);
    await w.service.setCentralReporterGrant(w.as(MK), 'rep', reviewed({ role: 'standard_user', subsidiaryIds: [A], categories: ['Fuel'] as Category[] }));
    expect(w.state()).toEqual(before);
    expect(w.tx.userSubsidiaryAccess.update).not.toHaveBeenCalled();
  });

  it('a company named twice in a grant is invalid input, before the database', async () => {
    const w = world([{ id: MK, role: 'masterkey' }]);
    await expect(w.service.setCentralReporterGrant(w.as(MK), 'rep', { role: 'standard_user', subsidiaryIds: [A, A.toUpperCase()], categories: ['Fuel'] as Category[] }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(w.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("an access row raced onto an account made organisation-wide: TA030's refusal answered access_role_mismatch, never a 500", async () => {
    const ta030 = () => new Prisma.PrismaClientUnknownRequestError(
      'PostgresError { code: "TA030", message: "access_role_mismatch: profile x holds an organisation-wide role", severity: "ERROR" }',
      { clientVersion: 'test' },
    ) as never;
    const invited = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }]);
    invited.tx.userSubsidiaryAccess.createMany.mockRejectedValueOnce(ta030());
    const before = snapshot(invited);
    await expect(invited.service.inviteMember(invited.as(SA), {
      email: 'raced@tonyai.test', fullName: 'Raced', role: UserRole.standard_user, language: 'en', access: [grantRow(A, ['Fuel'])],
    })).rejects.toMatchObject({ response: { code: 'access_role_mismatch' } });
    expect(invited.state()).toEqual(before);
    const replaced = world([{ id: SAB, role: 'super_admin', grants: { [A]: [], [B]: [] } }, { id: T, role: 'standard_user', grants: { [A]: [] } }]);
    replaced.tx.userSubsidiaryAccess.createMany.mockRejectedValueOnce(ta030());
    const unchanged = snapshot(replaced);
    await expect(replaced.service.replaceSubsidiaryAccess(replaced.as(SAB), T, [grantRow(A), grantRow(B)]))
      .rejects.toMatchObject({ response: { code: 'access_role_mismatch' } });
    expect(replaced.state()).toEqual(unchanged);
  });
});

describe('PR2 (item 22) — restoring a kept withdrawal', () => {
  const removal = (over: Partial<NonNullable<State['removals']>[number]> = {}) => ({
    id: 'rm-1', profileId: T, organisationId: ORG, subsidiaryId: A, kind: 'assigned', role: 'standard_user',
    categories: [] as string[], categoriesKnown: true, restoredAt: null, ...over,
  });
  const keep = (w: ReturnType<typeof world>, ...rows: ReturnType<typeof removal>[]) => w.meanwhile((s) => { s.removals = rows; });

  it('a masterkey restores a known standard user\'s row with its recorded empty category list; a replay creates no second grant', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    keep(w, removal());
    await w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:' });
    expect(w.state().removals![0]).toMatchObject({ restoredAt: expect.any(Date), restoredBy: MK });
    expect(w.audits().map((r) => [r.action, r.entity, r.diff])).toEqual([
      ['restore', 'subsidiary_access', { removalId: 'rm-1', subsidiaryId: A, kind: 'assigned', role: 'standard_user', categories: [] }],
    ]);
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' })).rejects.toMatchObject({ status: 409, response: { code: 'membership_exists' } });
    expect(w.state()).toEqual(before);
  });

  it('a legacy withdrawal without its role or categories asks for them (access_restore_incomplete), then restores what was given — an explicit empty list included', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    keep(w, removal({ role: null, categoriesKnown: false }));
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' })).rejects.toMatchObject({ status: 409, response: { code: 'access_restore_incomplete' } });
    await expect(w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1', role: 'standard_user' })).rejects.toMatchObject({ response: { code: 'access_restore_incomplete' } });
    expect(w.state()).toEqual(before);
    await w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1', role: 'standard_user', categories: [] });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:' });
  });

  it('the administrator may name another permitted role: a masterkey restores the row as a super_admin\'s', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    keep(w, removal({ categories: ['Electricity'] }));
    await w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1', role: 'super_admin' });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'super_admin:' });
    expect(w.roleOf(T)).toBe('super_admin');
  });

  it('a super_admin restores its own company\'s standard user; outside its companies, a reporter grant or a super_admin role it is refused, nothing written', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user' }]);
    keep(w, removal({ id: 'rm-a', categories: ['Fuel'] }), removal({ id: 'rm-b', subsidiaryId: B }), removal({ id: 'rm-r', subsidiaryId: A, kind: 'central_reporter', categories: ['Fuel'] }));
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(SA), T, { removalId: 'rm-b' })).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    await expect(w.service.restoreAccess(w.as(SA), T, { removalId: 'rm-r' })).rejects.toMatchObject({ response: { code: 'user_not_found' } });
    await expect(w.service.restoreAccess(w.as(SA), T, { removalId: 'rm-a', role: 'super_admin' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.state()).toEqual(before);
    await w.service.restoreAccess(w.as(SA), T, { removalId: 'rm-a' });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Fuel' });
  });

  it('a masterkey restores a reporter grant row inside the company\'s declared categories; an organisation-wide target is access_role_mismatch', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }, { id: 'aud', role: 'auditor' }]);
    keep(w, removal({ kind: 'central_reporter', categories: ['Mobile Combustion'] }), removal({ id: 'rm-aud', profileId: 'aud' }));
    await w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' });
    expect(w.rowsOf(T)).toEqual({ [`${A}/central_reporter`]: 'standard_user:Mobile Combustion' });
    await expect(w.service.restoreAccess(w.as(MK), 'aud', { removalId: 'rm-aud' })).rejects.toMatchObject({ response: { code: 'access_role_mismatch' } });
  });
});

describe('PR2 review (N2, N3) — only the latest withdrawal is restored, and a super_admin restores only what the stored row lets it', () => {
  const removal = (over: Partial<NonNullable<State['removals']>[number]> = {}) => ({
    id: 'rm-1', profileId: T, organisationId: ORG, subsidiaryId: A, kind: 'assigned', role: 'standard_user',
    categories: ['Electricity', 'Fuel'] as string[], categoriesKnown: true, restoredAt: null, ...over,
  });

  it('a stale form for an older, wider withdrawal is refused once a later one of the same company and kind exists (access_restore_superseded); nothing written; the latest restores', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    w.meanwhile((s) => {
      s.removals = [
        removal({ id: 'rm-1', removedAt: new Date('2026-12-01T10:00:00Z') }),
        removal({ id: 'rm-2', categories: ['Fuel'], removedAt: new Date('2026-12-02T10:00:00Z') }),
      ];
    });
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' })).rejects.toMatchObject({ status: 409, response: { code: 'access_restore_superseded' } });
    expect(w.state()).toEqual(before);
    await w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-2' });
    expect(w.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Fuel' });
  });

  it('a later withdrawal that was itself restored still supersedes; one of another kind or company does not', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    w.meanwhile((s) => {
      s.removals = [
        removal({ id: 'rm-1', removedAt: new Date('2026-12-01T10:00:00Z') }),
        removal({ id: 'rm-2', categories: ['Fuel'], removedAt: new Date('2026-12-02T10:00:00Z'), restoredAt: new Date('2026-12-03T10:00:00Z') }),
        removal({ id: 'rm-3', subsidiaryId: B, removedAt: new Date('2026-12-01T10:00:00Z') }),
        removal({ id: 'rm-4', subsidiaryId: B, kind: 'central_reporter', categories: ['Mobile Combustion'], removedAt: new Date('2026-12-02T10:00:00Z') }),
      ];
    });
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' })).rejects.toMatchObject({ response: { code: 'access_restore_superseded' } });
    expect(w.state()).toEqual(before);
    await w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-3' });
    expect(w.rowsOf(T)).toEqual({ [`${B}/assigned`]: 'standard_user:Electricity,Fuel' });
  });

  it('a super_admin may not restore a role-less legacy row, a kind-less one or a super_admin\'s row, even when it asks for standard_user; nothing written', async () => {
    const w = world([{ id: SA, role: 'super_admin', grants: { [A]: [] } }, { id: T, role: 'standard_user' }]);
    w.meanwhile((s) => {
      s.removals = [
        removal({ id: 'rm-norole', role: null }),
        removal({ id: 'rm-nokind', subsidiaryId: A, kind: null }),
        removal({ id: 'rm-sa', role: 'super_admin', categories: [] }),
      ];
    });
    const before = snapshot(w);
    for (const removalId of ['rm-norole', 'rm-nokind', 'rm-sa']) {
      await expect(w.service.restoreAccess(w.as(SA), T, { removalId, kind: 'assigned', role: 'standard_user', categories: ['Fuel'] }))
        .rejects.toMatchObject({ status: 404, response: { code: 'user_not_found' } });
    }
    expect(w.state()).toEqual(before);
    // A masterkey restores the legacy row as before, naming what it lacks.
    const mk = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    mk.meanwhile((s) => { s.removals = [removal({ id: 'rm-norole', role: null })]; });
    await mk.service.restoreAccess(mk.as(MK), T, { removalId: 'rm-norole', role: 'standard_user' });
    expect(mk.rowsOf(T)).toEqual({ [`${A}/assigned`]: 'standard_user:Electricity,Fuel' });
  });
});

describe('PR2 (security-rls review P2) — probes of an identity invited from another organisation are counted', () => {
  it('disable, enable and a resend of a disabled one answer as before but each writes an invite_refused row (no address)', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'auditor', organisationId: OTHER_ORG }]);
    w.meanwhile((s) => {
      s.joined = [{ profileId: T, organisationId: ORG, role: 'standard_user' }];
      s.invitations.push({ id: 'gen-t', profileId: T, organisationId: ORG, status: 'sent', language: 'en', invitedBy: MK, audience: 'existing_identity' });
    });
    await expect(w.service.disableMember(w.as(MK), T)).rejects.toMatchObject({ status: 409, response: { code: 'account_in_another_organisation' } });
    await expect(w.service.enableMember(w.as(MK), T)).rejects.toMatchObject({ status: 409, response: { code: 'account_in_another_organisation' } });
    expect(w.audits().map((r) => [r.action, r.diff])).toEqual([
      ['invite_refused', { reason: 'email_unavailable' }],
      ['invite_refused', { reason: 'email_unavailable' }],
    ]);
    expect(JSON.stringify(w.audits())).not.toContain('@');
  });
});

describe('PR2 (qa-auditor review) — a restore re-checks what a grant may hold now', () => {
  const removal = (over: Partial<NonNullable<State['removals']>[number]> = {}) => ({
    id: 'rm-1', profileId: T, organisationId: ORG, subsidiaryId: A, kind: 'central_reporter', role: 'standard_user',
    categories: ['Mobile Combustion'], categoriesKnown: true, restoredAt: null, ...over,
  });

  it("a reporter grant row is refused once the company no longer declares its category; nothing written", async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user' }]);
    w.meanwhile((s) => { s.removals = [removal()]; });
    const cells = w.tx.inventoryApplicabilityCell.findMany;
    w.tx.inventoryApplicabilityCell.findMany = (async () => (await cells()).filter((c: { category: string }) => c.category !== 'Mobile Combustion')) as typeof cells;
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' })).rejects.toMatchObject({ response: { code: 'reporter_grant_review_required' } });
    expect(w.state()).toEqual(before);
  });

  it('a disabled person is given nothing back (user_disabled); nothing written', async () => {
    const w = world([{ id: MK, role: 'masterkey' }, { id: T, role: 'standard_user', disabled: true }]);
    w.meanwhile((s) => { s.removals = [removal({ kind: 'assigned', categories: [] })]; });
    const before = snapshot(w);
    await expect(w.service.restoreAccess(w.as(MK), T, { removalId: 'rm-1' })).rejects.toMatchObject({ status: 409, response: { code: 'user_disabled' } });
    expect(w.state()).toEqual(before);
  });
});
