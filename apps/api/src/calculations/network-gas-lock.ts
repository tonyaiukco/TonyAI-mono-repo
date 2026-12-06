import type { Prisma } from '@tonyai/db';
import {
  isProvenanceSnapshot,
  NETWORK_GAS_DENSITY_INPUT,
  NETWORK_GAS_METHANE_SHARE_INPUT,
  type ActivityCalculationSnapshot,
} from '@tonyai/shared-types';

type Raw = Pick<Prisma.TransactionClient, '$executeRaw'>;

/**
 * One company's composition for one year is serialised on a transaction
 * advisory lock (calc-engine-v2-1-conformance; review of 3547cd7e): a write
 * or withdrawal takes it exclusively, a submit or approve of a leakage figure
 * priced for that company and year takes it shared. The key exists before
 * the year's row does, so a first write is ordered too — a row lock on a row
 * that is not there yet locks nothing.
 */
export async function lockNetworkGasComposition(
  tx: Raw,
  subsidiaryId: string,
  reportingYear: number,
  mode: 'exclusive' | 'shared',
): Promise<void> {
  const key = `${subsidiaryId.toLowerCase()}|${reportingYear}`;
  if (mode === 'shared') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.network_gas_composition'), hashtext(${key}))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.network_gas_composition'), hashtext(${key}))`;
  }
}


/**
 * Whether a recomputed leakage figure was priced with the composition the
 * company holds now, read under the shared lock: a composition written or
 * withdrawn between the recompute and this commit makes it stale, so a
 * figure of the earlier values is never committed after the change. A figure
 * that carries no composition input (a release without the defaults, any
 * other category) asks nothing.
 */
export async function compositionStillCurrent(
  tx: Raw & Pick<Prisma.TransactionClient, 'networkGasComposition'>,
  subsidiaryId: string,
  reportingYear: number,
  recomputed: ActivityCalculationSnapshot,
): Promise<boolean> {
  if (!isProvenanceSnapshot(recomputed) || !('parameters' in recomputed)) return true;
  const density = recomputed.parameters.find((p) => p.name === NETWORK_GAS_DENSITY_INPUT);
  const share = recomputed.parameters.find((p) => p.name === NETWORK_GAS_METHANE_SHARE_INPUT);
  if (!density || !share) return true;
  await lockNetworkGasComposition(tx, subsidiaryId, reportingYear, 'shared');
  const row = await tx.networkGasComposition.findUnique({
    where: { subsidiaryId_reportingYear: { subsidiaryId, reportingYear } },
    select: { active: true, densityKgPerSm3: true, methaneShare: true },
  });
  if (!row?.active) return density.origin === 'default' && share.origin === 'default';
  // Exactly: both values are the stored doubles, and the snapshot's basis text
  // names them, so any change — however small — is a different figure
  // (review of 75f16994).
  return density.origin === 'company_profile' && density.value === row.densityKgPerSm3 && share.value === row.methaneShare;
}
