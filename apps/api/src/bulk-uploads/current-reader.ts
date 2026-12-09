import { ForbiddenException } from '@nestjs/common';
import type { RequestUser } from '../auth/auth.types';
import { membershipKey, membershipProfile, readAccess } from '../auth/auth.guard';
import { standingMembership } from '../auth/organisation-membership';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * The caller re-read after a long step (a file read, an apply, a formation):
 * the same role and organisation and an enabled account (403 otherwise, as
 * `lockActor`), and its scope as the guard builds it now — so an answer never
 * counts a company or category withdrawn meanwhile (fourth to sixth reviews of
 * WP9 PR B).
 */
export async function currentReader(
  prisma: Pick<PrismaService, 'profile' | 'subsidiary' | 'userSubsidiaryAccess' | 'organisationMembership' | '$queryRaw'>,
  user: RequestUser,
): Promise<RequestUser> {
  // phase3-round2-foundation: the membership of the organisation the request
  // acts in, re-read — removed or offboarded since answers 403 like a disable.
  const membership = await standingMembership(prisma, user.id, user.organisationId);
  const profile = await prisma.profile.findUnique({ where: { id: user.id }, include: { subsidiaryAccess: true } });
  if (!profile || profile.disabledAt || !membership) throw new ForbiddenException();
  // The same membership re-read (phase3 design D3): its role must not have
  // changed meanwhile, and one withdrawn answers 403 rather than as unknown.
  let access: Awaited<ReturnType<typeof readAccess>>;
  try {
    access = await readAccess(prisma, membershipProfile(profile, membership), membershipKey(user.membership), { allowUnselected: true });
  } catch {
    throw new ForbiddenException();
  }
  if (access.role !== user.role) throw new ForbiddenException();
  return { ...user, ...access };
}
