import type { Prisma } from '@tonyai/db';
import type { UserRole } from '@tonyai/shared-types';
import { ResourceNotFoundError } from '../common/api-error';
import type { PrismaService } from '../prisma/prisma.service';
import { AccountDisabledError, OrganisationSelectionRequiredError } from './access-errors';

/**
 * phase3-round2-foundation — which organisation a request acts in. One
 * identity (`profiles.id`) may hold memberships of several independent
 * organisations (`organisation_memberships`); every tenant read and write
 * resolves ONE of them before the company or central reporter key of
 * `X-TonyAI-Membership`, which is then looked up inside it alone. The role a
 * request acts with is the membership's — never `profiles.role`, which only
 * mirrors the home membership for the previous application revision.
 *
 * An active membership: accepted (PR2 — a pending invitation confers no
 * tenant access), not removed, its organisation not offboarded, the identity
 * not disabled (that one is refused before anything else).
 */
export interface ActiveMembership {
  organisationId: string;
  role: UserRole;
}

type MembershipReader = Pick<PrismaService, 'organisationMembership'> | Pick<Prisma.TransactionClient, 'organisationMembership'>;

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The identity's active memberships, in a stable order. */
export async function activeMemberships(prisma: MembershipReader, profileId: string, selectableOnly = false): Promise<ActiveMembership[]> {
  const rows = await prisma.organisationMembership.findMany({
    where: { profileId, acceptedAt: { not: null }, removedAt: null, organisation: { offboardedAt: null, ...(selectableOnly && { archivedAt: null }) } },
    select: { organisationId: true, role: true },
    orderBy: { organisationId: 'asc' },
  });
  return rows.map((r) => ({ organisationId: r.organisationId, role: r.role as UserRole }));
}

/**
 * The membership a request acts in:
 *  - `X-TonyAI-Organisation` named → that active membership; anything else
 *    (malformed, removed, offboarded, unrelated) is 404
 *    `organisation_not_found`, one answer for all, so it discloses nothing;
 *  - none named and exactly one active → it (every client before Round 2);
 *  - none named and several → 409 `organisation_selection_required`, or on a
 *    route that allows no selection (`GET /me`), none;
 *  - none active → none: the caller reads no tenant data. A legacy account
 *    whose only organisation was offboarded keeps today's answer, 401
 *    `account_disabled` (K6), so its session ends as before.
 */
export function resolveOrganisation(
  memberships: readonly ActiveMembership[],
  header: string | undefined,
  options: { allowUnselected: boolean; homeOffboarded: boolean },
): ActiveMembership | null {
  const named = header?.trim() ? header.trim().toLowerCase() : null;
  if (named !== null) {
    const found = UUID_SHAPE.test(named) ? memberships.find((m) => m.organisationId === named) : undefined;
    if (!found) throw new ResourceNotFoundError('organisation_not_found');
    return found;
  }
  if (memberships.length === 1) return memberships[0]!;
  if (memberships.length === 0) {
    if (options.homeOffboarded) throw new AccountDisabledError();
    return null;
  }
  if (options.allowUnselected) return null;
  throw new OrganisationSelectionRequiredError();
}

/**
 * The membership of `userId` in `organisationId` as it stands — null when it
 * is missing, not accepted, removed, or its organisation offboarded.
 */
export async function standingMembership(prisma: MembershipReader, userId: string, organisationId: string | null): Promise<ActiveMembership | null> {
  if (!organisationId) return null;
  const row = await prisma.organisationMembership.findUnique({
    where: { profileId_organisationId: { profileId: userId, organisationId } },
    select: { organisationId: true, role: true, acceptedAt: true, removedAt: true, organisation: { select: { offboardedAt: true } } },
  });
  if (!row || !row.acceptedAt || row.removedAt || row.organisation.offboardedAt) return null;
  return { organisationId: row.organisationId, role: row.role as UserRole };
}

/**
 * The membership of `userId` in `organisationId` re-read inside a write's
 * transaction, the profile and the membership locked FOR SHARE in that order
 * (the order every access write takes them: the profile first): its role, and
 * whether it still stands. Null when the identity holds no such membership.
 */
export async function lockMembership(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  userId: string,
  organisationId: string,
): Promise<{ role: UserRole; disabled: boolean; active: boolean } | null> {
  const [row] = await tx.$queryRaw<{ role: string; disabled: boolean; active: boolean }[]>`
    SELECT m.role::text AS role,
           (p.disabled_at IS NOT NULL) AS disabled,
           (m.accepted_at IS NOT NULL AND m.removed_at IS NULL AND o.offboarded_at IS NULL) AS active
      FROM profiles p
      JOIN organisation_memberships m ON m.profile_id = p.id AND m.organisation_id = ${organisationId}::uuid
      JOIN organisations o ON o.id = m.organisation_id
     WHERE p.id = ${userId}::uuid
       FOR SHARE OF p, m`;
  return row ? { role: row.role as UserRole, disabled: row.disabled, active: row.active } : null;
}
