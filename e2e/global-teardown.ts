import { request as playwrightRequest } from '@playwright/test';
import {
  cleanupFuelData,
  cleanupFuelFactorFixture,
  cleanupQuarterly,
  cleanupBulkPrincipals,
  cleanupE2ELocations,
  cleanupE2ESubsidiaries,
  cleanupE2EFactors,
  cleanupE2ETargets,
} from './helpers';

/** Post-run tidy-up: leave the DB back at the pristine monthly-only seed. */
export default async function globalTeardown(): Promise<void> {
  const ctx = await playwrightRequest.newContext();
  try {
    // Fuel uploads first (inc28-fuel-bulk): a killed fuel spec leaves rows,
    // batches and their records, which the quarterly sweep does not reach.
    await cleanupFuelData(ctx);
    await cleanupFuelFactorFixture();
    await cleanupQuarterly(ctx);
    await cleanupBulkPrincipals();
    await cleanupE2ETargets(ctx);
    await cleanupE2ESubsidiaries(ctx);
    await cleanupE2ELocations(ctx);
    await cleanupE2EFactors(ctx);
  } finally {
    await ctx.dispose();
  }
}
