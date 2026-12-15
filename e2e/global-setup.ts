import { INVENTORY_CATEGORIES } from '@tonyai/shared-types';
import { randomBytes } from 'node:crypto';
import { request as playwrightRequest } from '@playwright/test';
import {
  SUB, E2E_YEAR, declareTestCategories, restoreTestCategories,
  cleanupFuelData,
  cleanupFuelFactorFixture,
  cleanupQuarterly,
  cleanupBulkPrincipals,
  cleanupE2ELocations,
  cleanupE2ESubsidiaries,
  cleanupE2EFactors,
  cleanupAnnualDashboardFixtures,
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
export default async function globalSetup(): Promise<() => Promise<void>> {
  process.env.E2E_LOCAL_LOADER_PASSWORD = randomBytes(32).toString('hex');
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
    await cleanupAnnualDashboardFixtures();
    // Preference requests use each user's default seed membership. Restore it
    // first if a company-switch or role test stopped before its cleanup.
    await resetSeedAccess(ctx);
    await resetSeedLanguages(ctx);
    // Seeded LAST, after the sweep that would otherwise remove it. Without a
    // factor for a non-evidence category there is nothing a bulk submit can
    // submit: every category the seed covers requires an evidence file, and an
    // import cannot attach one.
    await seedE2EFactor(ctx);
    // The demo companies exercise existing inventory in the browser suite.
    // New organisations and other reporting years start with their own declaration.
    for (const company of [SUB.energy, SUB.gas, SUB.mfg, SUB.logistics, SUB.trading]) {
      await declareTestCategories(ctx, company, E2E_YEAR, INVENTORY_CATEGORIES);
    }
    return restoreTestCategories;
  } catch (error) {
    await restoreTestCategories();
    throw error;
  } finally {
    await ctx.dispose();
  }
}
