import { connectLoader, createTenant } from './db';
import { loadTrEditions } from './tr-editions';
export { LOAD_ORDER, readTrRelease, TR_ERRATA, type TrReleaseName } from './tr-editions';

export function loadTrReleases(): Promise<void> {
  return loadTrEditions(connectLoader());
}

/** A tenant whose ordinary invoice approval is priced by published TR editions. */
export async function createApprovalTenant() {
  await loadTrReleases();
  return createTenant('TR');
}
