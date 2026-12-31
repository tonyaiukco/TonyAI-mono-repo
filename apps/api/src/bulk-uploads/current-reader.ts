import { ForbiddenException } from '@nestjs/common';
import type { RequestUser } from '../auth/auth.types';
import { membershipKey, resolveAccess, type ResolvedAccess } from '../auth/auth.guard';
import { readAuthoritySnapshot } from '../auth/company-authority';
import { lockHierarchy } from '../auth/company-branch';
import { holdReportedCategory } from '../central-reporting/record-entities';
import type { PrismaService } from '../prisma/prisma.service';

export type ReaderClient = Pick<PrismaService, '$queryRaw'>;

/**
 * The caller re-read after a long step (a file read, an apply, a formation):
 * the same role and organisation and an enabled account (403 otherwise, as
 * `lockActor`), and its scope as the guard builds it now — so an answer never
 * counts a company or category withdrawn meanwhile (fourth to sixth reviews of
 * WP9 PR B).
 */
export async function currentReader(prisma: ReaderClient, user: RequestUser): Promise<RequestUser> {
  // The same membership re-read (phase3 design D3): its role must not have
  // changed meanwhile, and one withdrawn — with its company, its organisation
  // or the account — answers 403 rather than as unknown.
  const snapshot = user.organisationId ? await readAuthoritySnapshot(prisma, user.id, user.organisationId) : null;
  if (!snapshot?.role) throw new ForbiddenException();
  let access: ResolvedAccess;
  try {
    access = resolveAccess(snapshot, membershipKey(user.membership), { allowUnselected: true });
  } catch {
    throw new ForbiddenException();
  }
  if (access.role !== user.role) throw new ForbiddenException();
  // The same company under another assignment is another membership.
  if (user.membership?.kind === 'company' && access.membership?.kind === 'company'
    && access.membership.authorityRootId !== user.membership.authorityRootId) throw new ForbiddenException();
  return { ...user, ...access };
}

/**
 * The caller re-read inside a write's transaction and held as read until it
 * ends: the profile, then its organisation membership, `FOR SHARE` in the
 * order every access change locks them, then — for a super admin's company —
 * the company tree, which is refused at once while a move is under way
 * (`access_changed`). An access change or a move committed before this point is
 * the one the write is judged by, and one after it waits.
 *
 * With `category`, whether a central reporter enters it for a standard user's
 * company is held too (Codex review round 3, F28): that is another person's
 * grant, which none of the locks above keeps.
 */
export async function lockedReader(tx: ReaderClient & Pick<PrismaService, '$executeRaw'>, user: RequestUser, category?: string): Promise<RequestUser> {
  if (!user.organisationId) throw new ForbiddenException();
  await tx.$queryRaw`SELECT 1 FROM profiles WHERE id = ${user.id}::uuid FOR SHARE`;
  await tx.$queryRaw`SELECT 1 FROM organisation_memberships WHERE profile_id = ${user.id}::uuid AND organisation_id = ${user.organisationId}::uuid FOR SHARE`;
  if (user.membership?.kind === 'company') {
    if (user.role === 'super_admin') await lockHierarchy(tx, user.organisationId);
    else if (category !== undefined) await holdReportedCategory(tx, user.organisationId, user.membership.subsidiaryId, category);
  }
  return currentReader(tx, user);
}

/**
 * The companies the caller's authority root reaches now, when the caller works
 * in a company selected below it; 403 when the assignment no longer stands —
 * never an empty set, on which a step would skip rows for good (Codex review,
 * F2). Null when the caller works at the root itself, or under another kind of
 * membership: nothing is then wider than the caller's own scope.
 */
export async function rootCompanies(prisma: ReaderClient, user: RequestUser): Promise<ReadonlySet<string> | null> {
  const membership = user.membership;
  if (membership?.kind !== 'company' || membership.authorityRootId === membership.subsidiaryId) return null;
  const atRoot = await currentReader(prisma, { ...user, membership: { ...membership, subsidiaryId: membership.authorityRootId } });
  return new Set(atRoot.accessibleSubsidiaryIds);
}
