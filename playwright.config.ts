import { defineConfig, devices } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Load the local Supabase URL / keys the specs + teardown need, from the
 * gitignored env files, into process.env.E2E_* — before anything else runs.
 * (URL + anon are public NEXT_PUBLIC_ values; the service key is used only for
 * the local teardown wipe of the E2E-only quarterly rows.)
 */
function loadE2EEnv(): void {
  const readVar = (file: string, key: string): string | undefined => {
    try {
      const m = readFileSync(resolve(__dirname, file), 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'));
      return m ? m[1].trim().replace(/^["']|["']$/g, '') : undefined;
    } catch {
      return undefined;
    }
  };
  process.env.E2E_SUPABASE_URL ??= readVar('apps/web/.env.local', 'NEXT_PUBLIC_SUPABASE_URL');
  process.env.E2E_SUPABASE_ANON_KEY ??= readVar('apps/web/.env.local', 'NEXT_PUBLIC_SUPABASE_ANON_KEY');
  process.env.E2E_SUPABASE_SERVICE_KEY ??= readVar('apps/api/.env', 'SUPABASE_SERVICE_ROLE_KEY');
  // The database owner, for the one teardown the service role may not do:
  // deleting committed activity records (K5's delete guard, LP3-03).
  const loaderUrl = process.env.FACTOR_LOADER_DATABASE_URL || readVar('apps/api/.env', 'FACTOR_LOADER_DATABASE_URL');
  if (loaderUrl) process.env.E2E_FACTOR_LOADER_DATABASE_URL ??= loaderUrl;
  process.env.E2E_OWNER_DATABASE_URL ??= process.env.DIRECT_URL ?? readVar('apps/api/.env', 'DIRECT_URL');
}
loadE2EEnv();

/**
 * Playwright smoke E2E for the Milestone-1 slice.
 *
 * Preconditions (the harness already provides these):
 *  - Local Supabase running on :54321 (DB :54322), migrated + seeded.
 *  - Seed users admin@tonyai.local (super_admin) / entry@tonyai.local (data_entry),
 *    password TonyAI-CI!2026 (TONYAI_TEST_PASSWORD; Auth needs 12+ characters).
 *
 * This config auto-starts BOTH servers via `webServer`:
 *  - API: `node dist/main.js` launched with cwd = apps/api so NestJS ConfigModule
 *    loads apps/api/.env (it has no explicit envFilePath, so cwd matters).
 *  - Web: `pnpm --filter @tonyai/web dev` on :3000.
 *
 * Run with:  pnpm e2e        (or: pnpm exec playwright test)
 * NOT part of the turbo `test` pipeline — CI stays unit-only for now.
 */

const apiDir = resolve(__dirname, 'apps/api');

// Both entry points compile the current sources when the managed API starts.
const apiStartCmd = 'node --env-file-if-exists=.env ../../e2e/check-runtime.mjs && pnpm --filter @tonyai/api build && node dist/main.js';

/**
 * The API under test logs in as the least-privileged runtime role (LP1-03), as
 * a deployed one does — so a route that needs a grant the role lacks fails
 * here, not in staging. Locally `apps/api/.env` already says so. CI's
 * `supabase-stack` exports the OWNER as DATABASE_URL (and DIRECT_URL) for the
 * migrations and the seed; there the API gets a runtime URL with a password
 * generated for this run, which `runtime-role.mjs provision` (loopback only)
 * sets first. Everything reaches the command through its environment, never
 * the command line.
 */
const RUNTIME_ROLE = 'tonyai_runtime'; // = packages/db/scripts/runtime-role.mjs
// The suite runs on a local stack holding the seed's placeholder factor
// library, so its API calculates from placeholders (LP3-03, K3) — the API
// itself refuses the flag unless its database is loopback.
// Registration is open behind the local test code, over the placeholder KVKK
// notice (`e2e/registration.spec.ts`); a deployed environment sets its own.
// The registration and reset quota (five a minute per address in production,
// pinned by unit tests) is raised: the registration and onboarding-wizard
// specs post six registrations from one loopback address within a minute.
const PLACEHOLDER_POLICY = {
  ALLOW_PLACEHOLDER_FACTORS: 'true',
  REGISTRATION_CODE: 'local',
  REGISTRATION_ALLOW_PLACEHOLDER_CONSENT: 'true',
  AUTH_EMAIL_PER_IP_PER_MINUTE: '30',
  // As QA and production run: a record of a company with no reviewer goes to
  // the nearest company above it that has one.
  REVIEW_ANCESTOR_ROUTING: 'true',
  // The suite runs the rule every environment moves to; unit and integration
  // tests hold the former one while it can still be in force.
  ENABLED_CAPABILITIES: 'natural_gas_v31',
};
function runtimeApi(): { command: string; env?: Record<string, string> } {
  const owner = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!owner || decodeURIComponent(new URL(owner).username) === RUNTIME_ROLE) {
    return { command: apiStartCmd, env: PLACEHOLDER_POLICY };
  }
  const password = randomBytes(24).toString('base64url');
  const runtime = new URL(owner);
  runtime.username = RUNTIME_ROLE;
  runtime.password = password;
  return {
    command: `node ../../packages/db/scripts/runtime-role.mjs provision && ${apiStartCmd}`,
    env: { DIRECT_URL: owner, RUNTIME_DB_PASSWORD: password, DATABASE_URL: runtime.toString(), ...PLACEHOLDER_POLICY },
  };
}
const api = runtimeApi();

export const apiServer = {
  command: api.command,
  ...(api.env ? { env: api.env } : {}),
  cwd: apiDir,
  url: 'http://localhost:3001/api/v1/health',
  reuseExistingServer: false,
  // 180s rather than 120s: tuned on a laptop, but a 2-vCPU CI runner has to
  // cold-build Nest and build Next before the health check can pass.
  timeout: 180_000,
  stdout: 'pipe',
  stderr: 'pipe',
} as const;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  // Under CI the list reporter scrolls past in a log nobody reads; the HTML
  // report is uploaded as an artifact instead.
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  timeout: 60_000,
  expect: { timeout: 10_000 },

  // Reset the DB to the pristine (monthly-only) seed before and after the run:
  // every E2E write lives in the otherwise-unused `quarterly` space.
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',

  use: {
    baseURL: 'http://localhost:3000',
    // NOT `on-first-retry`: `retries` is 0 — deliberately, because the suite is
    // serial against one shared database and a retried write-heavy test would
    // collide with its own leftovers — so there is never a first retry and that
    // setting captured a trace exactly never. This one fires on the run that
    // actually failed, which is the only one there is.
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  webServer: [
    apiServer,
    {
      /**
       * Production build under CI, dev server locally.
       *
       * Not a preference — measured. On the first CI run the very FIRST browser
       * test failed on a 10s expect timeout waiting for the dashboard heading,
       * while the next test hitting the same page passed in 5.3s: `next dev`
       * compiles each route on first hit, and a 2-vCPU runner is slow enough
       * that the cold compile outran the assertion. Raising the timeout would
       * have hidden the cause and slowed every genuine failure; `next start`
       * removes the class outright and tests the artifact that actually ships.
       *
       * Safe here because every page under `app/` is a client component — no
       * server data fetching, no `generateStaticParams`, no dev-only behaviour
       * in the specs — and `next.config.mjs` applies `output: 'standalone'`
       * only in PHASE_PRODUCTION_BUILD, so `next start` is the supported path.
       *
       * REQUIRES the Supabase keys to be in env BEFORE this runs: the browser
       * client inlines `NEXT_PUBLIC_*` at BUILD time, so a build without them
       * produces an app whose auth client is constructed with `undefined`. The
       * CI job exports them before calling `pnpm e2e`.
       *
       * Locally it stays `dev`, so running the suite against a server you are
       * editing keeps working.
       */
      command: process.env.CI
        ? 'pnpm --filter @tonyai/web build && pnpm --filter @tonyai/web start'
        : 'pnpm --filter @tonyai/web dev',
      cwd: __dirname,
      url: 'http://localhost:3000/login',
      reuseExistingServer: !process.env.CI,
      // 180s rather than 120s: tuned on a laptop, but a 2-vCPU CI runner has to
      // cold-build Nest and build Next before the health check can pass.
      timeout: 180_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
});
