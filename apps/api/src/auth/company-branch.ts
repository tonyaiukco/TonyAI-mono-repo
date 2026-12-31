import { AccessChangedError } from './access-errors';
import type { RequestMembership, RequestUser } from './auth.types';
import { ResourceNotFoundError } from '../common/api-error';
import type { PrismaService } from '../prisma/prisma.service';

/** Effective companies of one verified super-admin membership in its organisation. */
export async function companyBranch(
  db: Pick<PrismaService, '$queryRaw'>,
  organisationId: string,
  rootId: string,
): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM public.company_branch(${organisationId}::uuid, ${rootId}::uuid) AS branch(id)
    ORDER BY id`;
  return rows.map(row => row.id);
}

/** Hold the same hierarchy that TA018 protects until the write commits.
 * Some callers already hold record locks, so fail promptly on a concurrent move.
 */
export async function lockHierarchy(db: Pick<PrismaService, '$queryRaw'>, organisationId: string) {
  const [lock] = await db.$queryRaw<{ held: boolean }[]>`
    SELECT pg_try_advisory_xact_lock_shared(hashtext('tonyai.subsidiary_tree'), hashtext(${organisationId})) AS held`;
  if (!lock?.held) throw new AccessChangedError();
}

/** The company membership a request acts under: the selected company and its authority root. */
export type CompanyMembership = Extract<RequestMembership, { kind: 'company' }>;

/**
 * The selected company's branch, under the hierarchy lock — empty when the
 * selected company is no longer below its authority root. Every write under a
 * company membership takes its scope from here: the root says who may act and
 * the selected company says where, so a target must be in THIS branch, never
 * merely in the root's (LP4-10, change 01). The caller checks, under its own
 * locks, that the person's row at the root still stands.
 */
export async function lockedSelectedBranch(
  db: Pick<PrismaService, '$queryRaw'>,
  organisationId: string,
  { subsidiaryId, authorityRootId }: CompanyMembership,
): Promise<string[]> {
  await lockHierarchy(db, organisationId);
  if (authorityRootId !== subsidiaryId && !(await companyBranch(db, organisationId, authorityRootId)).includes(subsidiaryId)) return [];
  return companyBranch(db, organisationId, subsidiaryId);
}

/** Recheck selected branch authority on an already scoped record or evidence write. */
export async function lockSelectedBranchWriteAccess(db: Pick<PrismaService, '$queryRaw'>, user: RequestUser, target: string) {
  if (user.role !== 'super_admin' || user.membership?.kind !== 'company') return;
  const root = user.membership.authorityRootId;
  if (!user.organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
  const branch = await lockedSelectedBranch(db, user.organisationId, user.membership);
  if (!branch.includes(target)) throw new ResourceNotFoundError('subsidiary_not_found');
  // The person before the access row, as an access change locks them.
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT a.subsidiary_id AS id FROM user_subsidiary_access a
    JOIN organisation_memberships m ON m.profile_id = a.user_id AND m.organisation_id = a.organisation_id
    JOIN profiles p ON p.id = m.profile_id
    JOIN organisations o ON o.id = m.organisation_id
    WHERE a.user_id = ${user.id}::uuid AND a.organisation_id = ${user.organisationId}::uuid
      AND a.subsidiary_id = ${root}::uuid AND a.kind = 'assigned' AND a.role = 'super_admin'
      AND m.accepted_at IS NOT NULL AND m.removed_at IS NULL AND p.disabled_at IS NULL AND o.offboarded_at IS NULL
    FOR SHARE OF p, m, a, o`;
  if (!rows.length) throw new ResourceNotFoundError('subsidiary_not_found');
}
