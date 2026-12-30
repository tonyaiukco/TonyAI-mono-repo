import { branchOf, companyAuthorities, readAuthoritySnapshot } from './company-authority';
import { requireNotices } from './reviewed-notices';
import { NOTICE_BOOTSTRAP_KEY } from './public.decorator';
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { ALLOW_UNSELECTED_KEY, IS_PUBLIC_KEY, STAFF_ONLY_KEY } from './public.decorator';
import { activeMemberships, resolveOrganisation, type ActiveMembership } from './organisation-membership';
import { tokenVerifier, TokenVerificationError } from './token-verifier';
import { AccountDisabledError, CompanySelectionRequiredError, SessionRevokedError } from './access-errors';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import {
  CENTRAL_REPORTER_MEMBERSHIP,
  MEMBERSHIP_HEADER,
  ORGANISATION_HEADER,
  can,
  holdsRecords,
  isCategory,
  isCompanyRole,
  isGrantKind,
  type Category,
  type GrantKind,
} from '@tonyai/shared-types';
import type { RequestUser } from './auth.types';

/**
 * When the token's session began, in epoch milliseconds: the earliest of its
 * `amr` timestamps (Supabase Auth keeps the sign-in's across refreshes —
 * measured on GoTrue v2.184.0 — while `iat` is the refresh's) and `iat`.
 * Whole seconds, so a session begun in the revocation's own second counts as
 * before it. A token with neither is treated as older than any revocation.
 */
export function sessionStartedAt(payload: { iat?: unknown; amr?: unknown }): number {
  const stamps = [payload.iat];
  if (Array.isArray(payload.amr)) {
    for (const entry of payload.amr) stamps.push((entry as { timestamp?: unknown } | null)?.timestamp);
  }
  const seconds = stamps.filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  return seconds.length ? Math.min(...seconds) * 1000 : -Infinity;
}

/**
 * Primary tenant-isolation enforcement point.
 *
 * Verifies the Supabase-issued JWT (HS256 shared secret or asymmetric via JWKS
 * — see token-verifier.ts), loads the matching profile, and computes
 * `accessibleSubsidiaryIds` which all downstream services use to scope queries.
 * Supabase RLS is the secondary (defense-in-depth) layer at the database level.
 */
@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  private readonly logger = new Logger(SupabaseAuthGuard.name);
  /**
   * Config errors are throttled per `logKey` — the message, unless it quotes
   * token content; then one key per kind, so the map stays bounded. An
   * unauthenticated caller can trigger some of them at will (the `alg` header
   * alone picks the path, before
   * any signature check), so logging per request would be a free ERROR-level
   * flood — but logging strictly once per process is worse in the other
   * direction: a transient blip at 02:00 would permanently silence the real
   * outage next week. Re-log after the window instead.
   */
  private static readonly CONFIG_LOG_WINDOW_MS = 5 * 60_000;
  private lastLoggedConfigError = new Map<string, number>();

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers['authorization'] as string | undefined;
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing bearer token');
    }
    const token = authHeader.slice('Bearer '.length);

    let payload: Awaited<ReturnType<typeof tokenVerifier.verify>>;
    try {
      payload = await tokenVerifier.verify(token);
    } catch (error) {
      // A misconfigured API 401s every request identically to a bad token, which
      // is exactly how "the page loads but there is no data" happens. Surface
      // the cause in the server log; the client still learns nothing.
      if (error instanceof TokenVerificationError && error.configError) {
        const now = Date.now();
        const last = this.lastLoggedConfigError.get(error.logKey) ?? 0;
        if (now - last >= SupabaseAuthGuard.CONFIG_LOG_WINDOW_MS) {
          this.lastLoggedConfigError.set(error.logKey, now);
          this.logger.error(error.message);
        }
      }
      throw new UnauthorizedException('Invalid or expired token');
    }

    const userId = typeof payload.sub === 'string' ? payload.sub : undefined;
    if (!userId) throw new UnauthorizedException('Invalid token subject');

    const profile = await this.prisma.profile.findUnique({
      where: { id: userId },
      include: { subsidiaryAccess: true, organisation: { select: { offboardedAt: true } } },
    });
    if (!profile) {
      throw new UnauthorizedException('No profile found for this user');
    }
    // D19: a disabled account is refused on its next request — not when its
    // token expires, which is what a Supabase Auth ban alone would give (the
    // token verifier checks a signature and an expiry, never the session).
    // The disable is identity-wide: every organisation of the person. A member
    // whose only organisation was offboarded is refused the same way (K6), even
    // one an incomplete offboarding missed; a member of another organisation
    // too keeps that one (phase3-round2-foundation).
    const staffOnly = this.reflector.getAllAndOverride<boolean>(STAFF_ONLY_KEY, [context.getHandler(), context.getClass()]);
    const orgHeader = request.headers[ORGANISATION_HEADER.toLowerCase()] as string | string[] | undefined;
    const memberships = staffOnly ? [] : await activeMemberships(this.prisma, profile.id, !(typeof orgHeader === 'string' && orgHeader.trim()));
    if (profile.disabledAt || (!staffOnly && profile.organisation?.offboardedAt && memberships.length === 0)) {
      throw new AccountDisabledError();
    }
    // A session that began before the account's sessions were revoked (a
    // disable) stays refused after a re-enable: its token's signature and
    // expiry are still good, and Supabase Auth may not have revoked it yet,
    // so the API is where that has to hold (Codex review, finding 1).
    if (profile.sessionsRevokedAt && sessionStartedAt(payload) <= profile.sessionsRevokedAt.getTime()) {
      throw new SessionRevokedError();
    }

    if (staffOnly && !await this.prisma.platformStaff.findUnique({ where: { userId: userId }, select: { userId: true } })) {
      throw new ForbiddenException(errorBody('staff_required', 'TonyAI personnel access is required.'));
    }
    const allowUnselected = this.reflector.getAllAndOverride<boolean>(ALLOW_UNSELECTED_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    // phase3-round2-foundation: the organisation first (`X-TonyAI-Organisation`,
    // else the one active membership), then the company or central reporter
    // key inside it, with that membership's role and that organisation's rows
    // only. An offboarded organisation's members are refused as before (K6)
    // when it was their only one.
    const organisation = staffOnly ? null : resolveOrganisation(
      memberships,
      typeof orgHeader === 'string' ? orgHeader : undefined,
      { allowUnselected: !!allowUnselected, homeOffboarded: !!profile.organisation?.offboardedAt },
    );
    const header = request.headers[MEMBERSHIP_HEADER.toLowerCase()] as string | string[] | undefined;
    const access = await readAccess(this.prisma, membershipProfile(profile, organisation), typeof header === 'string' ? header : undefined, {
      allowUnselected: !!allowUnselected,
    });

    const user: RequestUser = {
      id: profile.id,
      email: profile.email,
      fullName: profile.fullName,
      organisationId: organisation?.organisationId ?? null,
      ...access,
    };
    if (!this.reflector.getAllAndOverride<boolean>(NOTICE_BOOTSTRAP_KEY, [context.getHandler(), context.getClass()])) {
      await requireNotices(this.prisma, user.id);
    }
    request.user = user;
    return true;
  }
}

/** An access row as the scope rule reads it. */
interface AccessRow {
  subsidiaryId: string;
  kind: string;
  role: string;
  categories: string[] | null;
}

/**
 * The profile `readAccess` reads, inside one organisation membership: its
 * organisation, its role there, and that organisation's access rows alone. No
 * membership: no organisation, so no company and no power (`readAccess`
 * default-denies) and the least role — the role left on the profile is never used.
 */
export function membershipProfile(
  profile: { id: string; role: RequestUser['role']; subsidiaryAccess: Array<AccessRow & { organisationId: string }> },
  membership: ActiveMembership | null,
): { id: string; organisationId: string | null; role: RequestUser['role']; subsidiaryAccess: AccessRow[] } {
  // The least role: an organisation-wide role held elsewhere acts nowhere here.
  if (!membership) return { id: profile.id, organisationId: null, role: 'standard_user', subsidiaryAccess: [] };
  return {
    id: profile.id,
    organisationId: membership.organisationId,
    role: membership.role,
    subsidiaryAccess: profile.subsidiaryAccess.filter((a) => a.organisationId === membership.organisationId),
  };
}

/** What the guard resolves from a profile and a selection (phase3 design D3). */
export type ResolvedAccess = Pick<
  RequestUser,
  'role' | 'accessibleSubsidiaryIds' | 'categoryGrants' | 'grantKinds' | 'membership' | 'viewSubsidiaryId' | 'closedCategories'
> & { grantKinds: Record<string, GrantKind> };

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A profile's scope under the membership `selection` names, as every request
 * reads it (INC-2.6 §1; phase3 design D3). Here rather than inline so a long
 * request can read it again at its write (`currentReader`).
 *
 *  - A masterkey or an auditor keeps the organisation-wide role and scope; a
 *    selected company of the organisation that holds records only sets
 *    `viewSubsidiaryId` (null for the root company or no selection).
 *  - A person with company roles acts with the role of the selected company's
 *    row. A super admin reads its branch, a standard user its company. A
 *    company with no row of its own, below an assigned super-admin company, is
 *    selectable too: the same role, narrowed to that company's branch
 *    (LP4-10, change 01). Under central reporting,
 *    as a standard user in the grant's companies and categories alone,
 *    whatever role the grant names. With one membership the selection may be
 *    left out; with several it must be named (`company_selection_required`)
 *    unless the route allows none, which then reads no company at all.
 *    With no membership — none held, or none named on such a route — the
 *    person acts as a standard user with no company: the role left on the
 *    profile gives no power.
 *  - A selection that names nothing the person holds — another organisation's
 *    company included — is answered as an unknown company.
 *
 * Access rows are intersected with the profile's OWN organisation: a stray row
 * pointing at another tenant's subsidiary grants nothing.
 */
export async function readAccess(
  prisma: Pick<PrismaService, 'subsidiary' | 'userSubsidiaryAccess' | '$queryRaw'>,
  profile: { id: string; organisationId: string | null; role: RequestUser['role']; subsidiaryAccess: AccessRow[] },
  selection: string | null | undefined,
  options: { allowUnselected?: boolean } = {},
): Promise<ResolvedAccess> {
  const none = (role: RequestUser['role']): ResolvedAccess => ({
    role,
    accessibleSubsidiaryIds: [],
    categoryGrants: {},
    grantKinds: {},
    membership: null,
    viewSubsidiaryId: null,
    closedCategories: {},
  });
  // No membership acted under: a company role holds power only through a live
  // row of the selected company, so a person with company roles and none
  // selected (none held — the last one withdrawn — or several and none named)
  // acts as the least company role, with no company: never with the role
  // left on the profile (owner review of phase3, P1).
  const unselected = (): ResolvedAccess => none(can(profile.role, 'scope.granted') ? 'standard_user' : profile.role);
  const named = selection?.trim() ? selection.trim().toLowerCase() : null;
  // No organisation → default-deny, for every role. Otherwise a null
  // `organisationId` would make the organisation-wide query below an
  // unfiltered `findMany` and expose EVERY subsidiary across all tenants.
  if (!profile.organisationId) return unselected();

  if (can(profile.role, 'scope.organisation')) {
    const subs = await prisma.subsidiary.findMany({
      where: { organisationId: profile.organisationId },
      select: { id: true, parentId: true, nodeType: true, control: true },
      // A stable order: the same caller gets the same list on every request.
      orderBy: { id: 'asc' },
    });
    let viewSubsidiaryId: string | null = null;
    if (named !== null) {
      const node = subs.find((n) => n.id === named);
      // Only a company the picker offers (one that holds records, or the root).
      if (!node || (node.parentId !== null && !holdsRecords(node))) throw new ResourceNotFoundError('subsidiary_not_found');
      viewSubsidiaryId = node.parentId === null ? null : node.id;
    }
    return {
      ...none(profile.role),
      accessibleSubsidiaryIds: subs.map((n) => n.id),
      membership: { kind: 'organisation', subsidiaryId: named },
      viewSubsidiaryId,
    };
  }

  if (!can(profile.role, 'scope.granted')) return none(profile.role); // a role this build does not know gets nothing

  // A super-admin assignment is a scope over the tree: its rows and the tree
  // are read again together, and the rows of the profile's own read not used.
  const tree = profile.subsidiaryAccess.some((a) => a.role === 'super_admin' && a.kind !== 'central_reporter')
    ? await readAuthoritySnapshot(prisma, profile.id, profile.organisationId) : null;
  const ids = tree ? [] : [...new Set(profile.subsidiaryAccess.map((a) => a.subsidiaryId))];
  const sameOrg = ids.length
    ? new Set((await prisma.subsidiary.findMany({ where: { id: { in: ids }, organisationId: profile.organisationId }, select: { id: true } })).map((s) => s.id))
    : new Set<string>();
  const rows: AccessRow[] = tree ? tree.access : profile.subsidiaryAccess.filter((a) => sameOrg.has(a.subsidiaryId));
  const companyRows = rows.filter((a) => !isGrantKind(a.kind) || a.kind === 'assigned');
  const grantRows = rows.filter((a) => a.kind === 'central_reporter');
  const keys = [...companyRows.map((a) => a.subsidiaryId), ...(grantRows.length ? [CENTRAL_REPORTER_MEMBERSHIP] : [])];

  let key = named;
  if (key === null) {
    if (keys.length === 0) return unselected();
    if (keys.length > 1) {
      if (options.allowUnselected) return unselected();
      throw new CompanySelectionRequiredError();
    }
    key = keys[0]!;
  }

  if (key === CENTRAL_REPORTER_MEMBERSHIP) {
    if (!grantRows.length) throw new ResourceNotFoundError('subsidiary_not_found');
    const accessibleSubsidiaryIds = grantRows.map((a) => a.subsidiaryId).sort();
    const categoryGrants: Record<string, Category[]> = {};
    const grantKinds: Record<string, GrantKind> = {};
    for (const row of grantRows) {
      // Only names the product knows: a stray stored name widens nothing.
      categoryGrants[row.subsidiaryId] = (row.categories ?? []).filter(isCategory);
      grantKinds[row.subsidiaryId] = 'central_reporter';
    }
    // Entry and nothing more, whatever role the grant names (design D3).
    return { ...none('standard_user'), accessibleSubsidiaryIds, categoryGrants, grantKinds, membership: { kind: 'central_reporter' } };
  }

  if (!UUID_SHAPE.test(key)) throw new ResourceNotFoundError('subsidiary_not_found');
  const row = companyRows.find((a) => a.subsidiaryId === key);
  if (!row && tree) {
    const inherited = companyAuthorities(tree.nodes, companyRows).get(key);
    if (!inherited) throw new ResourceNotFoundError('subsidiary_not_found');
    return {
      ...none(inherited.role),
      accessibleSubsidiaryIds: branchOf(tree.nodes, key),
      grantKinds: { [inherited.rootId]: 'assigned' },
      membership: { kind: 'company', subsidiaryId: key, authorityRootId: inherited.rootId },
    };
  }
  if (!row || !isCompanyRole(row.role)) throw new ResourceNotFoundError('subsidiary_not_found');
  const access: ResolvedAccess = {
    ...none(row.role),
    accessibleSubsidiaryIds: row.role === 'super_admin' && tree ? branchOf(tree.nodes, row.subsidiaryId) : [row.subsidiaryId],
    grantKinds: { [row.subsidiaryId]: 'assigned' },
    membership: { kind: 'company', subsidiaryId: row.subsidiaryId, authorityRootId: row.subsidiaryId },
  };
  if (can(row.role, 'scope.categories')) {
    // A category a central reporter enters for this company is closed for its
    // own standard users (design D7): masked here, never edited on the row, so
    // narrowing the grant reopens it by itself.
    const reported = await prisma.userSubsidiaryAccess.findMany({
      where: { subsidiaryId: row.subsidiaryId, organisationId: profile.organisationId, kind: 'central_reporter' },
      select: { categories: true },
    });
    const closedSet = new Set(reported.flatMap((g) => g.categories));
    const ticked = (row.categories ?? []).filter(isCategory);
    access.categoryGrants = { [row.subsidiaryId]: ticked.filter((c) => !closedSet.has(c)) };
    const closed = ticked.filter((c) => closedSet.has(c));
    access.closedCategories = closed.length ? { [row.subsidiaryId]: closed } : {};
  }
  return access;
}

/** The `X-TonyAI-Membership` value that selects `membership` again. */
export function membershipKey(membership: RequestUser['membership']): string | undefined {
  if (!membership) return undefined;
  if (membership.kind === 'central_reporter') return CENTRAL_REPORTER_MEMBERSHIP;
  return membership.subsidiaryId ?? undefined;
}
