import { test as base, type BrowserContext, type Page } from '@playwright/test';
import type { AuthUser } from '@tonyai/shared-types';
import { ADMIN_EMAIL, API_BASE, login, MEMBERSHIP_STORAGE_KEY, ROOT_MEMBERSHIP, storedMembership, supabaseEnv } from './helpers';

const ACTIVITY_KEY = 'tonyai-last-activity';

type PreparedAdmin = {
  cookies: Awaited<ReturnType<BrowserContext['cookies']>>;
  membership: { userId: string; key: string };
  lastActivity: string;
  origin: string;
  email: string;
};

// This pilot uses only the masterkey's whole-organisation membership.
export const test = base.extend<{ page: Page }, { electricityAdmin: PreparedAdmin }>({
  electricityAdmin: [async ({ browser }, use, workerInfo) => {
    const baseURL = workerInfo.project.use.baseURL;
    if (!baseURL) throw new Error('The electricity fixture requires the configured web URL.');
    const context = await browser.newContext({ baseURL });
    let prepared: PreparedAdmin;
    try {
      const page = await context.newPage();
      await login(page, ADMIN_EMAIL, { membership: ROOT_MEMBERSHIP });
      const membership = await storedMembership(page);
      if (!membership) throw new Error('Missing selected membership after electricity fixture sign-in.');
      const lastActivity = await page.evaluate((key) => localStorage.getItem(key), ACTIVITY_KEY);
      if (!lastActivity) throw new Error('Missing activity timestamp after electricity fixture sign-in.');
      prepared = { lastActivity, cookies: await context.cookies(), membership, origin: new URL(baseURL).origin, email: ADMIN_EMAIL };
    } finally {
      await context.close();
    }
    await use(prepared);
  }, { scope: 'worker' }],

  page: async ({ page, electricityAdmin }, use) => {
    const { cookies, origin, membership } = electricityAdmin;
    await page.context().addCookies(cookies);
    // Set this tab's selection once at the correct origin, before loading the app.
    const bootstrap = origin + '/__electricity_fixture';
    await page.route(bootstrap, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await page.goto(bootstrap);
    await page.evaluate(({ selectionKey, selection, activityKey, lastActivity }) => {
      sessionStorage.setItem(selectionKey, JSON.stringify(selection));
      localStorage.setItem(activityKey, lastActivity);
    }, { selectionKey: MEMBERSHIP_STORAGE_KEY, selection: membership, activityKey: ACTIVITY_KEY, lastActivity: electricityAdmin.lastActivity });
    await page.unroute(bootstrap);

    const profile = page.waitForResponse((r) => r.url() === API_BASE + '/me' && r.request().method() === 'GET', { timeout: 10000 })
      .catch(() => undefined);
    await page.goto('/');
    const response = await profile;
    if (!response) throw new Error('Electricity fixture received no authenticated profile after restoring its cookies.');
    if (!response.ok()) throw new Error(`Electricity fixture profile refused (HTTP ${response.status()}); a fresh sign-in is required.`);
    // Auth can revoke this session while its signed access token still has time left.
    const authorization = await response.request().headerValue('authorization');
    const { url, anon } = supabaseEnv();
    if (!authorization) throw new Error('Electricity fixture profile request has no session.');
    const auth = await fetch(new URL('/auth/v1/user', url), { headers: { apikey: anon, authorization }, redirect: 'error' });
    if (!auth.ok) throw new Error(`Electricity fixture Auth session refused (HTTP ${auth.status}); a fresh sign-in is required.`);
    const user: AuthUser = await response.json();
    if (user.id !== membership.userId || user.email !== electricityAdmin.email || user.role !== 'masterkey' ||
        !user.memberships.some((item) => item.key === membership.key && item.root) || user.selectedMembership !== membership.key) {
      throw new Error('Electricity fixture did not restore the masterkey and its whole-organisation membership.');
    }
    await use(page);
  },
});
