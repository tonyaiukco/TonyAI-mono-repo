import { ForbiddenException, Injectable } from '@nestjs/common';
import type { Prisma } from '@tonyai/db';
import {
  ACCESS_ASSIGNABLE_ROLES,
  COMPANY_ROLES,
  DEFAULT_LOCALE,
  ROLE_CAPABILITIES,
  can,
  isCategory,
  isCompanyRole,
  isGrantKind,
  isLocale,
  type Category,
  type CursorPage,
  invitationIssuanceState,
  accessRestorePlan,
  membershipStateOf,
  type AccessRemovalDTO,
  type MembershipRowDTO,
  type InvitationStateDTO,
  type UserRole,
  type UserSummaryDTO,
} from '@tonyai/shared-types';
import { ResourceNotFoundError } from '../common/api-error';
import {
  cursorBinding,
  decodeCursor,
  keysetOrderBy,
  keysetWhere,
  pageLimit,
  toCursorPage,
  type KeysetSort,
} from '../common/keyset-cursor';
import { derivedAccountRole } from '../auth/access-admin.service';
import { AUTH_LINK_TTL_HOURS } from '../mail/mail-templates';
import type { RequestUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';

const SUMMARY_SELECT = {
  id: true,
  email: true,
  fullName: true,
  role: true,
  language: true,
  disabledAt: true,
  authSyncPendingSince: true,
  createdAt: true,
  subsidiaryAccess: { select: { subsidiaryId: true, categories: true, kind: true, role: true }, orderBy: [{ subsidiaryId: 'asc' }, { kind: 'asc' }] },
  organisationMemberships: {
    select: {
      role: true,
      acceptedAt: true,
      createdAt: true,
      invitationIssuances: {
        orderBy: [{ issuedAt: 'desc' }, { createdAt: 'desc' }],
        take: 1,
        select: {
          language: true,
          attempts: true,
          lastErrorStep: true,
          lastErrorCode: true,
          lastAttemptAt: true,
          sentAt: true,
          issuedAt: true,
          expiryBasis: true,
          expiresAt: true,
          usedAt: true,
          cancelledAt: true,
          supersededAt: true,
          id: true,
          issuedBy: true,
          audience: true,
          invitedName: true,
        },
      },
    },
  },
} satisfies Prisma.ProfileSelect;

type SummaryRow = Prisma.ProfileGetPayload<{ select: typeof SUMMARY_SELECT }>;

/**
 * The summary's select for one organisation (phase3-round2-foundation): a
 * person may hold company rows in several organisations, and a reader sees
 * only its own organisation's — never another's company, role or categories.
 * PR2: the role, acceptance and invitation are that organisation's membership's.
 */
function summarySelect(organisationId: string) {
  return {
    ...SUMMARY_SELECT,
    subsidiaryAccess: { ...SUMMARY_SELECT.subsidiaryAccess, where: { organisationId } },
    organisationMemberships: { ...SUMMARY_SELECT.organisationMemberships, where: { organisationId } },
  };
}

/**
 * PR2 (account-access; security-rls review P2): until an identity invited
 * from another organisation accepts, this organisation sees only what its
 * inviter gave — the typed name, the email's language — and when the
 * membership began; never the name, language, creation, disabling or Auth
 * state another tenant's account holds.
 */
function shownIdentity(row: SummaryRow): {
  fullName: string;
  language: string;
  createdAt: Date;
  disabledAt: Date | null;
  authSyncPending: boolean;
} {
  const membership = row.organisationMemberships[0];
  const g = membership?.invitationIssuances[0];
  if (membership && membership.acceptedAt === null && g?.audience === 'existing_identity') {
    return {
      fullName: g.invitedName ?? row.email,
      language: g.language ?? DEFAULT_LOCALE,
      createdAt: membership.createdAt,
      disabledAt: null,
      authSyncPending: false,
    };
  }
  return {
    fullName: row.fullName,
    language: row.language,
    createdAt: row.createdAt,
    disabledAt: row.disabledAt,
    authSyncPending: row.authSyncPendingSince !== null,
  };
}

/** The membership's role (PR2) — never the profile's, which mirrors the home one. */
function memberRole(row: SummaryRow): UserRole {
  const membership = row.organisationMemberships[0];
  if (!membership) throw new Error('A listed member has no membership of the reader\'s organisation');
  return membership.role as UserRole;
}

/** A membership's invitation as the users screen shows it (PR2: its latest generation). */
export function invitationState(
  membership: SummaryRow['organisationMemberships'][number] | undefined,
  now: Date = new Date(),
): InvitationStateDTO | null {
  const g = membership?.invitationIssuances[0];
  if (!membership || !g) return null;
  const accepted = membership.acceptedAt !== null;
  const issuanceState = invitationIssuanceState(
    { expiryBasis: g.expiryBasis === 'issuance' ? 'issuance' : 'auth_link', issuedAt: g.issuedAt, expiresAt: g.expiresAt, usedAt: g.usedAt, cancelledAt: g.cancelledAt, supersededAt: g.supersededAt },
    now,
    AUTH_LINK_TTL_SECONDS,
  );
  return {
    status: accepted ? 'accepted' : g.cancelledAt ? 'revoked' : g.sentAt ? 'sent' : 'pending',
    language: isLocale(g.language) ? g.language : DEFAULT_LOCALE,
    attempts: g.attempts,
    lastErrorStep: g.lastErrorStep === 'auth' || g.lastErrorStep === 'email' ? g.lastErrorStep : null,
    lastErrorCode: g.lastErrorCode,
    lastAttemptAt: iso(g.lastAttemptAt),
    sentAt: iso(g.sentAt),
    acceptedAt: iso(membership.acceptedAt),
    expiresAt: g.expiryBasis === 'issuance' ? iso(g.expiresAt) : null,
    issuanceState,
  };
}

/** Supabase Auth's link lifetime (`otp_expiry`), as the emails state it. */
const AUTH_LINK_TTL_SECONDS = AUTH_LINK_TTL_HOURS * 3600;

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

/**
 * Which of an account's rows a reader is shown, and how its role is told
 * (owner review of phase3, P2): `companies` is the reader's companies for a
 * scoped reader (a super_admin: the selected company), the selected company
 * for a masterkey who selected one (its company rows; a central reporter
 * grant stays whole), null for the whole organisation.
 * `scoped`: the reader administers only its companies, so nothing of a role
 * held outside them may show.
 */
export interface SummaryScope {
  companies: ReadonlySet<string> | null;
  scoped: boolean;
}

const WHOLE: SummaryScope = { companies: null, scoped: false };

/**
 * The account's role as the reader's view tells it: an organisation-wide
 * role as held; for a person with company roles, the role its rows inside the
 * view give (`derivedAccountRole`: super_admin when one of them is, else
 * standard_user, else the role a grant row there names) — never the role
 * derived from rows the reader is not shown. With no row inside the view, a
 * scoped reader is told the least company role of an account that holds rows
 * elsewhere, and the role it was given of one that holds none.
 */
function summaryRole(row: SummaryRow, visible: SummaryRow['subsidiaryAccess'], view: SummaryScope): UserRole {
  const role = memberRole(row);
  if (view.companies === null || can(role, 'scope.organisation')) return role;
  const derived = derivedAccountRole(visible);
  if (derived !== null) return derived;
  return view.scoped && row.subsidiaryAccess.length > 0 ? 'standard_user' : role;
}

/**
 * `view` (or, as before, a bare set: a scoped reader's companies) decides the
 * rows shown and the role told; null or nothing for a masterkey's whole
 * organisation, every row.
 */
export function toUserSummary(row: SummaryRow, scope: SummaryScope | ReadonlySet<string> | null = null): UserSummaryDTO {
  const view: SummaryScope = scope === null ? WHOLE : scope instanceof Set ? { companies: scope, scoped: true } : (scope as SummaryScope);
  // A masterkey's company view keeps a central reporter grant whole: the
  // grant is one membership of the organisation, given and saved whole
  // (`PUT /users/:id/central-reporter-grant` withdraws every company it does
  // not name), so a part hidden here would be withdrawn by its editor.
  const visible = row.subsidiaryAccess.filter((g) =>
    view.companies === null || view.companies.has(g.subsidiaryId) || (!view.scoped && g.kind === 'central_reporter'));
  const membership = row.organisationMemberships[0];
  const invitation = invitationState(membership);
  // Pending until this organisation's membership is accepted (PR2); a
  // hand-built row without one reads as before.
  const invited = membership.acceptedAt === null;
  const shown = shownIdentity(row);
  return {
    id: row.id,
    email: row.email,
    fullName: shown.fullName,
    role: summaryRole(row, visible, view),
    language: isLocale(shown.language) ? shown.language : DEFAULT_LOCALE,
    status: shown.disabledAt ? 'disabled' : invited ? 'invited' : 'active',
    access: visible
      .map((g) => ({
        subsidiaryId: g.subsidiaryId,
        // Categories are a standard user's row's (and a grant row's); a
        // super_admin's company row covers all. Decided by the row's role
        // (phase3 design D1), never the account's.
        categories: g.kind === 'central_reporter' || can(g.role, 'scope.categories')
          ? [...new Set(g.categories.filter(isCategory))].sort()
          : ([] as Category[]),
        // A company role or a central reporter grant's company (D3). A
        // super_admin reader sees only the rows inside its own companies, a
        // masterkey with a company selected only that company's.
        kind: isGrantKind(g.kind) ? g.kind : 'assigned',
        // The role held in that company, or the role a grant row names.
        role: isCompanyRole(g.role) ? g.role : undefined,
      })),
    disabledAt: iso(shown.disabledAt),
    authSyncPending: shown.authSyncPending,
    invitation,
    createdAt: shown.createdAt.toISOString(),
  };
}

type RemovalRow = {
  id: string;
  subsidiaryId: string;
  kind: string | null;
  role: string | null;
  categories: string[];
  categoriesKnown: boolean;
  source: string;
  removedAt: Date;
  removedBy: string | null;
  restoredAt: Date | null;
};

/** A kept withdrawal as the Users screen reads it. */
function removalDTO(r: RemovalRow): AccessRemovalDTO {
  return {
    id: r.id,
    subsidiaryId: r.subsidiaryId,
    kind: r.kind === 'assigned' || r.kind === 'central_reporter' ? r.kind : null,
    role: isCompanyRole(r.role) ? r.role : null,
    categories: r.categoriesKnown ? [...new Set(r.categories.filter(isCategory))].sort() : null,
    removedAt: r.removedAt.toISOString(),
    removedBy: r.removedBy,
    source: r.source === 'audit_backfill' ? 'audit_backfill' : 'removal',
    restoredAt: iso(r.restoredAt),
  };
}

/** One person's rows for the memberships list (PR2, task 2.2). */
export function membershipRows(
  row: SummaryRow,
  removals: readonly RemovalRow[],
  view: Pick<UsersView, 'scope' | 'view'>,
  now: Date = new Date(),
): MembershipRowDTO[] {
  const membership = row.organisationMemberships[0];
  const role = memberRole(row);
  const pending = membership ? membership.acceptedAt === null : false;
  const g = membership?.invitationIssuances[0];
  const invitation = invitationState(membership, now);
  // A pending membership's invitation; a cancelled or superseded one reads as
  // expired: the person needs a new link either way.
  const shown = pending && g && invitation
    ? {
        id: (g as { id?: string }).id ?? '',
        state: invitation.issuanceState === 'open' ? 'open' as const : 'expired' as const,
        expiresAt: invitation.expiresAt ?? null,
        expiryBasis: g.expiryBasis === 'issuance' ? 'issuance' as const : 'auth_link' as const,
        issuedBy: (g as { issuedBy?: string | null }).issuedBy ?? null,
      }
    : null;
  const stateNow = membershipStateOf({
    effective: true,
    invitation: pending ? { state: shown?.state ?? 'expired' } : null,
    removed: false,
    membershipRemoved: false,
  }) ?? 'active';
  const base = { profileId: row.id, fullName: shownIdentity(row).fullName, email: row.email };
  const out: MembershipRowDTO[] = [];
  if (can(role, 'scope.organisation')) {
    if (view.scope === null) out.push({ ...base, subsidiaryId: null, role, kind: null, state: stateNow, invitation: shown, removal: null });
    return out;
  }
  const inView = (subsidiaryId: string) => view.scope === null ? view.view === null || view.view === subsidiaryId : view.scope.has(subsidiaryId);
  // A scoped reader (a super_admin) administers standard users' company rows only.
  const administers = (kind: string | null, rowRole: string | null) =>
    view.scope === null || (kind === 'assigned' && rowRole === 'standard_user');
  const held = row.subsidiaryAccess;
  for (const g2 of held) {
    if (!inView(g2.subsidiaryId) || !administers(g2.kind, g2.role)) continue;
    out.push({
      ...base,
      subsidiaryId: g2.subsidiaryId,
      role: isCompanyRole(g2.role) ? g2.role : null,
      kind: g2.kind === 'central_reporter' ? 'central_reporter' : 'assigned',
      state: stateNow,
      invitation: shown,
      removal: null,
    });
  }
  if (held.length === 0 && (view.scope === null || role === 'standard_user')) {
    out.push({ ...base, subsidiaryId: null, role, kind: null, state: stateNow, invitation: shown, removal: null });
  }
  // The latest kept withdrawal of each company and kind not held again.
  const seen = new Set<string>();
  for (const r of removals) {
    const key = `${r.subsidiaryId}|${r.kind ?? '?'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (held.some((h) => h.subsidiaryId === r.subsidiaryId && (r.kind === null || h.kind === r.kind))) continue;
    if (!inView(r.subsidiaryId) || !administers(r.kind, r.role)) continue;
    const dto = removalDTO(r);
    out.push({
      ...base,
      subsidiaryId: r.subsidiaryId,
      role: dto.role,
      kind: dto.kind,
      state: 'access_removed',
      invitation: null,
      removal: { ...dto, plan: accessRestorePlan(dto) },
    });
  }
  return out;
}

/** The most people the company tree answers with (PR2). */
export const TREE_PEOPLE_MAX = 5_000;

/** Newest first; `(created_at, id)` are both millisecond-exact (`TIMESTAMP(3)`, uuid). */
export const USERS_SORT: KeysetSort = {
  endpoint: 'users',
  table: 'profiles',
  name: 'newest',
  keys: [
    { field: 'createdAt', kind: 'timestamp3', direction: 'desc' },
    { field: 'id', kind: 'uuid', direction: 'desc' },
  ],
};

/**
 * Who reads which accounts (INC-2.6 §6, design Decision 9): a masterkey every
 * account of the organisation; a super_admin the standard users it
 * administers — those with a grant in one of its companies, and those with no
 * grant at all, whom nobody else could pick up (the masterkey does not assign
 * standard users) — each shown with the grants inside its companies only.
 */
interface UsersView {
  organisationId: string;
  /** Null: every account and every grant. */
  scope: ReadonlySet<string> | null;
  /** The roles a scoped reader administers (a super_admin: standard users). */
  administers: readonly UserRole[];
  /** A masterkey's selected company (phase3 design D3): the list shows the
   *  people holding a role there, and the organisation-wide roles, each with
   *  that company's rows alone (owner review of phase3, P2). */
  view: string | null;
}

/** The rows a view shows of each account, and how it tells the role. */
function summaryScope(view: UsersView): SummaryScope {
  if (view.scope !== null) return { companies: view.scope, scoped: true };
  return view.view === null ? WHOLE : { companies: new Set([view.view]), scoped: false };
}

function usersView(actor: RequestUser): UsersView {
  if (!actor.organisationId || !can(actor.role, 'users.list')) {
    throw new ForbiddenException('Only a masterkey or a super_admin manages users.');
  }
  return {
    organisationId: actor.organisationId,
    scope: can(actor.role, 'scope.organisation') ? null : new Set(actor.accessibleSubsidiaryIds),
    administers: ACCESS_ASSIGNABLE_ROLES[actor.role] ?? [],
    view: can(actor.role, 'scope.organisation') ? (actor.viewSubsidiaryId ?? null) : null,
  };
}

/** The accounts a view lists. */
function memberOf(organisationId: string, roles?: readonly UserRole[]): Prisma.ProfileWhereInput {
  // PR2: whatever the person's home — a standing membership of this organisation.
  return { organisationMemberships: { some: { organisationId, removedAt: null, ...(roles ? { role: { in: [...roles] } } : {}) } } };
}

function listedWhere(view: UsersView): Prisma.ProfileWhereInput {
  if (view.scope === null) {
    if (view.view === null) return memberOf(view.organisationId);
    return {
      ...memberOf(view.organisationId),
      OR: [
        memberOf(view.organisationId, ROLE_CAPABILITIES['scope.organisation']),
        { subsidiaryAccess: { some: { subsidiaryId: view.view, organisationId: view.organisationId } } },
      ],
    };
  }
  // A scoped reader lists the people holding any role in its companies — the
  // role held THERE decides what it may change, never the account's derived
  // role (phase3 design D1) — and accounts with company roles but no row yet.
  return {
    ...memberOf(view.organisationId, COMPANY_ROLES),
    OR: [
      { subsidiaryAccess: { none: { organisationId: view.organisationId } } },
      { subsidiaryAccess: { some: { subsidiaryId: { in: [...view.scope] }, organisationId: view.organisationId } } },
    ],
  };
}

@Injectable()
export class UsersQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /** The caller's organisation's members, newest first. */
  async list(actor: RequestUser, params: { limit?: number; cursor?: string }): Promise<CursorPage<UserSummaryDTO>> {
    const view = usersView(actor);
    const limit = pageLimit(params.limit);
    // The list has no filters, so the binding is the endpoint and sort alone.
    const binding = cursorBinding(USERS_SORT, {});
    const after = params.cursor !== undefined ? decodeCursor(USERS_SORT, binding, params.cursor) : null;
    const where = listedWhere(view);
    const rows = await this.prisma.profile.findMany({
      where: after ? { AND: [where, keysetWhere(USERS_SORT, after) as Prisma.ProfileWhereInput] } : where,
      orderBy: keysetOrderBy(USERS_SORT) as Prisma.ProfileOrderByWithRelationInput[],
      take: limit + 1,
      select: summarySelect(view.organisationId),
    });
    return toCursorPage(rows, limit, USERS_SORT, binding, (r) => [r.createdAt, r.id], (r) => toUserSummary(r, summaryScope(view)));
  }

  /**
   * PR2 (item 22, task 2.2): `GET /users/memberships` — one row per person
   * and node the caller administers (the organisation for an
   * organisation-wide role, each company row or grant otherwise, each kept
   * withdrawal not held again), with its state, its invitation while the
   * membership is pending, and a removal's restore plan. Paged by person
   * like `GET /users` (`limit` people a page, every row of each). A
   * super_admin sees only its companies' standard users' rows — never a
   * reporter grant, a super_admin's row, or a withdrawal that does not say it
   * was a standard user's.
   */
  async memberships(actor: RequestUser, params: { limit?: number; cursor?: string }): Promise<CursorPage<MembershipRowDTO>> {
    const view = usersView(actor);
    const limit = pageLimit(params.limit);
    const binding = cursorBinding(USERS_SORT, { view: 'memberships' });
    const after = params.cursor !== undefined ? decodeCursor(USERS_SORT, binding, params.cursor) : null;
    const where = listedWhere(view);
    const people = await this.prisma.profile.findMany({
      where: after ? { AND: [where, keysetWhere(USERS_SORT, after) as Prisma.ProfileWhereInput] } : where,
      orderBy: keysetOrderBy(USERS_SORT) as Prisma.ProfileOrderByWithRelationInput[],
      take: limit + 1,
      select: summarySelect(view.organisationId),
    });
    const ids = people.slice(0, limit).map((p) => p.id);
    const removals = ids.length
      ? await this.prisma.membershipAccessRemoval.findMany({
          where: { profileId: { in: ids }, organisationId: view.organisationId, restoredAt: null },
          orderBy: [{ removedAt: 'desc' }, { id: 'desc' }],
        })
      : [];
    const page = toCursorPage(people, limit, USERS_SORT, binding, (r) => [r.createdAt, r.id], (r) =>
      membershipRows(r, removals.filter((x) => x.profileId === r.id), view));
    return { ...page, items: page.items.flat() };
  }

  /**
   * Every membership row the caller administers, for the company tree's
   * people (PR2, task 3.3): the `memberships` rows, not paged (an
   * organisation's people fit one answer; bounded at `TREE_PEOPLE_MAX`).
   */
  async treeRows(actor: RequestUser): Promise<MembershipRowDTO[]> {
    const view = usersView(actor);
    const people = await this.prisma.profile.findMany({
      where: listedWhere(view),
      orderBy: keysetOrderBy(USERS_SORT) as Prisma.ProfileOrderByWithRelationInput[],
      take: TREE_PEOPLE_MAX,
      select: summarySelect(view.organisationId),
    });
    const removals = people.length
      ? await this.prisma.membershipAccessRemoval.findMany({
          where: { profileId: { in: people.map((p) => p.id) }, organisationId: view.organisationId, restoredAt: null },
          orderBy: [{ removedAt: 'desc' }, { id: 'desc' }],
        })
      : [];
    return people.flatMap((r) => membershipRows(r, removals.filter((x) => x.profileId === r.id), view));
  }

  /** One person's rows of `memberships`, as the caller's view shows them; 404 outside it. */
  async membershipsOf(actor: RequestUser, profileId: string): Promise<MembershipRowDTO[]> {
    const view = usersView(actor);
    const row = await this.prisma.profile.findFirst({
      where: { AND: [listedWhere(view), { id: profileId }] },
      select: summarySelect(view.organisationId),
    });
    if (!row) throw new ResourceNotFoundError('user_not_found');
    const removals = await this.prisma.membershipAccessRemoval.findMany({
      where: { profileId, organisationId: view.organisationId, restoredAt: null },
      orderBy: [{ removedAt: 'desc' }, { id: 'desc' }],
    });
    return membershipRows(row, removals, view);
  }

  /**
   * One member of the caller's organisation, as the caller's view shows it;
   * another tenant's id is 404. A super_admin reads any standard user of the
   * organisation here — the account it has just acted on may since hold no
   * grant inside its companies — but only the grants inside them.
   */
  async summary(actor: RequestUser, profileId: string): Promise<UserSummaryDTO> {
    const view = usersView(actor);
    const where: Prisma.ProfileWhereInput = view.scope === null
      ? { id: profileId, ...memberOf(view.organisationId) }
      // Any account with company roles: the account a write has just acted on
      // may since hold no row inside the reader's companies (only the rows
      // inside them are shown).
      : { id: profileId, ...memberOf(view.organisationId, COMPANY_ROLES) };
    const row = await this.prisma.profile.findFirst({ where, select: summarySelect(view.organisationId) });
    if (!row) throw new ResourceNotFoundError('user_not_found');
    return toUserSummary(row, summaryScope(view));
  }
}
