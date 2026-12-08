import { declareEntryCategories } from './entry-declaration-fixture';
import { connectLoader, connectOwner, createTenant } from './db';
import { loadTrEditions } from './tr-editions';
export { LOAD_ORDER, readTrRelease, TR_ERRATA, type TrReleaseName } from './tr-editions';

export function loadTrReleases(): Promise<void> {
  return loadTrEditions(connectLoader());
}

/** A tenant whose ordinary invoice approval is priced by published TR editions. */
export async function createApprovalTenant() {
  await loadTrReleases();
  const tenant = await createTenant('TR');
  const owner = connectOwner();
  try {
    await declareEntryCategories(owner, tenant, [2024, 2025, 2026]);
    return tenant;
  } catch (error) {
    await tenant.cleanup();
    throw error;
  } finally {
    await owner.$disconnect();
  }
}
