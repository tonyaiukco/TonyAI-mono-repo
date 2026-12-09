import { AccessChangedError } from './access-errors';
import type { RequestUser } from './auth.types';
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
export async function lockedCompanyBranch(
  db: Pick<PrismaService, '$queryRaw'>,
  organisationId: string,
  rootId: string,
): Promise<string[]> {
  await lockHierarchy(db, organisationId);
  return companyBranch(db, organisationId, rootId);
}

export async function lockHierarchy(db: Pick<PrismaService, '$queryRaw'>, organisationId: string) {
  const [lock] = await db.$queryRaw<{ held: boolean }[]>`
    SELECT pg_try_advisory_xact_lock_shared(hashtext('tonyai.subsidiary_tree'), hashtext(${organisationId})) AS held`;
  if (!lock?.held) throw new AccessChangedError();
}

/** Recheck selected branch authority on an already scoped record or evidence write. */
export async function lockSelectedBranchWriteAccess(db: Pick<PrismaService, '$queryRaw'>, user: RequestUser, target: string) {
  if (user.role !== 'super_admin' || user.membership?.kind !== 'company') return;
  const root = user.membership.subsidiaryId;
  if (!user.organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
  await lockHierarchy(db, user.organisationId);
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT a.subsidiary_id AS id FROM user_subsidiary_access a
    JOIN organisation_memberships m ON m.profile_id = a.user_id AND m.organisation_id = a.organisation_id
    JOIN profiles p ON p.id = m.profile_id
    JOIN organisations o ON o.id = m.organisation_id
    WHERE a.user_id = ${user.id}::uuid AND a.organisation_id = ${user.organisationId}::uuid
      AND a.subsidiary_id = ${root}::uuid AND a.kind = 'assigned' AND a.role = 'super_admin'
      AND m.accepted_at IS NOT NULL AND m.removed_at IS NULL AND p.disabled_at IS NULL AND o.offboarded_at IS NULL
      AND EXISTS (SELECT 1 FROM public.company_branch(a.organisation_id, a.subsidiary_id) AS branch(id) WHERE branch.id = ${target}::uuid)
    FOR SHARE OF a, m, p, o`;
  if (!rows.length) throw new ResourceNotFoundError('subsidiary_not_found');
}
