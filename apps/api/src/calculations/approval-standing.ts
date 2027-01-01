import { CalculationStaleError } from '../activity-records/errors';
import type { Prisma } from '@tonyai/db';
import {
  isAuthoritativeSnapshot, isProvenanceSnapshot, isUncalculated, type ActivityCalculationSnapshot,
} from '@tonyai/shared-types';
import { NonAuthoritativeApprovalRefusedError } from '../auth/access-errors';

/** Sealed library versions are immutable. A new seal or a change of standing
 * invalidates a calculation started with the earlier set, including Water. */
export async function sealedLibraryVersion(db: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<string> {
  const rows = await db.$queryRaw<Array<{ id: string; revision: string }>>`
    SELECT id::text, xmin::text AS revision FROM public.factor_releases
    WHERE sealed_at IS NOT NULL ORDER BY id`;
  return JSON.stringify(rows);
}

/**
 * Holds every release's standing until this transaction ends: a seal, an
 * erratum or a withdrawal takes the exclusive counterpart by trigger. What
 * the library answers after this is what it answers at the commit.
 */
export async function lockReleaseStanding(tx: Pick<Prisma.TransactionClient, '$executeRaw'>): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.approval.release_standing'), 0)`;
}

/** Called after the locked record has passed a fresh calculation comparison. */
export async function assertApprovalStanding(
  tx: Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw' | 'factorRelease'>,
  initialLibrary: string,
  category: string,
  snapshot: ActivityCalculationSnapshot | null,
): Promise<void> {
  // The subsequent read sees a completed withdrawal or holds it until this decision commits.
  await lockReleaseStanding(tx);
  if (await sealedLibraryVersion(tx) !== initialLibrary) throw new CalculationStaleError();
  if (category === 'Water' && isUncalculated(snapshot) && snapshot.snapshotSchema === 1 &&
      snapshot.category === 'Water' && snapshot.reasonCode === 'no_emission_factor' &&
      !('kgCo2e' in snapshot) && !('tCo2e' in snapshot) && !('factorId' in snapshot)) return;

  if (!isProvenanceSnapshot(snapshot) || !isAuthoritativeSnapshot(snapshot)) {
    throw new NonAuthoritativeApprovalRefusedError();
  }
  const ids = new Set([snapshot.factorRelease.id]);
  if (snapshot.conversion) ids.add(snapshot.conversion.release.id);
  if (snapshot.snapshotSchema === 3) {
    for (const parameter of snapshot.parameterRows) ids.add(parameter.releaseId);
  }

  const valid = await tx.factorRelease.count({
    where: { id: { in: [...ids] }, status: 'authoritative', sealedAt: { not: null } },
  });
  if (valid !== ids.size) throw new NonAuthoritativeApprovalRefusedError();
}
