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
  resetSeedAccess,
  resetSeedLanguages,
  seedE2EFactor,
} from './helpers';

/**
 * Pre-run reset: wipe any quarterly rows left by a previous (possibly aborted)
 * run so every run starts from the pristine monthly-only seed. Env is loaded by
 * playwright.config.ts before this runs.
 */
export default async function globalSetup(): Promise<void> {
  // The run's start: the fuel specs assert only on fuel data made after it (`listFuelBatches`).
  process.env.E2E_FUEL_SINCE = new Date().toISOString();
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
    // A killed run can leave a seed user in Turkish (the Turkish specs restore
    // the language in `afterAll`, which a SIGINT skips); every spec but those
    // expects English.
    await resetSeedLanguages(ctx);
    // Likewise a seed user's role or a granted seed user's grants
    // (`users-access.spec.ts` and `roles-approval-chain.spec.ts` change both
    // and restore them in their hooks).
    await resetSeedAccess(ctx);
    // Seeded LAST, after the sweep that would otherwise remove it. Without a
    // factor for a non-evidence category there is nothing a bulk submit can
    // submit: every category the seed covers requires an evidence file, and an
    // import cannot attach one.
    await seedE2EFactor(ctx);
  } finally {
    await ctx.dispose();
  }
}
