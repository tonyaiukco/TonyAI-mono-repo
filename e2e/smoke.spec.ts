import enSubsidiaries from '../apps/web/messages/en/subsidiaries.json';
import { test, expect } from '@playwright/test';
import {
  CENTRAL_REPORTER_MEMBERSHIP,
  DEFAULT_MEMBERSHIP,
  landAfterSignIn,
  login,
  subsidiaryRows,
  switchUser,
  bearer,
  getAccessToken,
  ADMIN_EMAIL,
  API_BASE,
  ENTRY_EMAIL,
  PASSWORD,
  SEED_REGISTER_COUNT,
  SEED_REPORTING_COUNT,
} from './helpers';

test.describe('Milestone-1 slice', () => {
  test('the login page offers no credentials', async ({ page }) => {
    await page.goto('/login');
    await expect(page.locator('#email')).toHaveValue('');
    await expect(page.locator('#password')).toHaveValue('');
    await expect(page.locator('body')).not.toContainText('@tonyai.local');
    await expect(page.locator('body')).not.toContainText(PASSWORD);
  });

  // Proves something only on the production build CI runs: that build fetched
  // the analytics script from the app's own path, and off Vercel the answer was
  // HTML, parsed as script. A local dev server would pass either way.
  test('the login page raises no uncaught error', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('/login', { waitUntil: 'networkidle' });
    await expect(page.locator('#email')).toBeVisible();
    expect(errors).toEqual([]);
  });

  // Continue spends an invitation and closes it, so a re-send is refused: the
  // reset is the way back for someone who stopped before choosing a password.
  test('a dead invitation link offers a reset', async ({ page }) => {
    await page.goto(`/auth/confirm?token_hash=${'a'.repeat(32)}&type=invite`);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByText('This link no longer works')).toBeVisible();
    await expect(page.getByText('If you have not set a password yet, request a new link below.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Request a new link' })).toHaveAttribute('href', '/forgot-password');
  });

  test.describe('before the login page hydrates', () => {
    let release: () => void;

    test.beforeEach(async ({ page }) => {
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route('**/_next/static/**', async (route) => {
        if (route.request().resourceType() === 'script') await held;
        await route.continue();
      });
      await page.goto('/login', { waitUntil: 'commit' });
      await page.locator('#email').fill(ADMIN_EMAIL);
      await page.locator('#password').fill(PASSWORD);
    });

    test('a filled form still signs in once it has', async ({ page }) => {
      release();
      // React has taken the form over: its props sit on the DOM node once hydrated.
      await page.waitForFunction(() => Object.keys(document.querySelector('form') ?? {}).some((key) => key.startsWith('__reactProps')));
      await page.locator('button[type=submit]').click();
      // A masterkey holds a tile per company, so it meets the company picker first (phase3 design D4).
      await landAfterSignIn(page, DEFAULT_MEMBERSHIP[ADMIN_EMAIL]);
    });

    test('a click is a native submit that sends nothing in the URL', async ({ page }) => {
      const navigation = page.waitForURL((url) => url.search !== '' || url.href.endsWith('?'), { waitUntil: 'commit' });
      await page.locator('button[type=submit]').click();
      await navigation;
      expect(new URL(page.url()).search).toBe('');
      release();
    });
  });

  test('admin: login -> dashboard KPI -> subsidiaries CRUD', async ({ page }) => {
    await login(page, ADMIN_EMAIL);

    // Dashboard KPI: the live "Total Subsidiaries" card shows 5 for the
    // masterkey (sees all org subsidiaries). The value lives in a
    // font-mono/tabular-nums div within the card; scope to that card's value to
    // avoid matching unrelated "5"s in the demo section below.
    const totalCard = page
      .locator('.rounded-\\[18px\\]')
      .filter({ has: page.getByText('Total Subsidiaries', { exact: true }) })
      .first();
    await expect(totalCard.locator('.font-mono')).toHaveText(String(SEED_REPORTING_COUNT));

    // Navigate to the subsidiaries register.
    await page.goto('/subsidiaries');
    await expect(page.getByRole('heading', { name: 'Subsidiaries' })).toBeVisible();
    await expect(subsidiaryRows(page)).toHaveCount(SEED_REGISTER_COUNT);

    // CREATE: open the dialog, fill the form, add a location, submit.
    const uniqueName = `E2E Test Co ${Date.now()}`;
    await page.getByRole('button', { name: 'Add Subsidiary' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Add subsidiary')).toBeVisible();
    // Phase 3 (items 08 and 09): legal name, short name and sector; a company needs no location.
    await dialog.locator('#register-company-legal-name').fill(uniqueName);
    await dialog.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByText(enSubsidiaries.form.tradingNameMissing)).toBeVisible();
    await dialog.locator('#register-company-short-name').fill(`Smoke ${uniqueName.slice(-6)}`);
    await dialog.getByRole('combobox', { name: enSubsidiaries.form.sector }).click();
    await page.getByRole('option').first().click();
    await dialog.getByRole('button', { name: 'Create' }).click();

    // Creating lands on the new subsidiary's own page; its first location is added there.
    await expect(page).toHaveURL(/\/subsidiaries\/[0-9a-f-]{36}$/);
    const createdId = page.url().split('/').pop() as string;
    await expect(page.getByRole('heading', { name: uniqueName })).toBeVisible();
    await page.getByLabel(enSubsidiaries.locations.name, { exact: true }).fill('E2E Smoke Site');
    await page.getByRole('combobox', { name: enSubsidiaries.locations.type }).click();
    await page.getByRole('option', { name: enSubsidiaries.locations.types.office, exact: true }).click();
    await page.getByRole('button', { name: enSubsidiaries.locations.add }).click();
    await expect(page.getByTestId('location-row').filter({ hasText: 'E2E Smoke Site' })).toBeVisible();

    // Back on the register the new row is there and the count grows by one.
    await page.goto('/subsidiaries');
    await expect(page.getByRole('cell', { name: uniqueName, exact: true })).toBeVisible();
    await expect(subsidiaryRows(page)).toHaveCount(SEED_REGISTER_COUNT + 1);

    // EDIT moved to `subsidiary-panel.spec.ts` (WP16 PR 2b): a subsidiary is
    // now edited on its own page, not in a dialog on the register. What stays
    // here is the register's own job — create, list, delete.

    // DELETE: one step again. The subsidiary's own record-free locations go
    // with it, each with its own audit row — so the "typo in the create form"
    // the guard's message names is undone in one action, not six.
    // A company with a facility is not deleted (inc26-group-tree, RD9): the
    // facility goes first, through its own endpoint and audit row.
    const token = await getAccessToken(page.request, ADMIN_EMAIL);
    const sites = (await (await page.request.get(`${API_BASE}/locations?subsidiaryId=${createdId}`, { headers: bearer(token) })).json()) as { id: string }[];
    for (const site of sites) {
      expect((await page.request.delete(`${API_BASE}/locations/${site.id}`, { headers: bearer(token) })).ok()).toBe(true);
    }
    await page.reload();
    const newRow = page.locator('tr', { hasText: uniqueName });
    await newRow.getByRole('button', { name: 'Delete subsidiary' }).click();
    const alert = page.getByRole('alertdialog');
    await expect(alert.getByText('Delete subsidiary?')).toBeVisible();
    await alert.getByRole('button', { name: 'Delete' }).click();

    // The row is gone and the count returns to the seed's.
    await expect(page.getByRole('cell', { name: uniqueName, exact: true })).toHaveCount(0);
    await expect(subsidiaryRows(page)).toHaveCount(SEED_REGISTER_COUNT);
  });

  test('a standard user: tenant isolation -> only the selected membership\'s company is visible', async ({ page }) => {
    // entry@tonyai.local holds two memberships (phase3 design D3): a standard
    // user in TonyAI Energy and a central reporter grant for TonyAI Logistics.
    // Each shows its own company alone, never the other or any other company.
    await login(page, ENTRY_EMAIL);
    await page.goto('/subsidiaries');
    await expect(page.getByRole('heading', { name: 'Subsidiaries' })).toBeVisible();
    await expect(subsidiaryRows(page)).toHaveCount(1);
    await expect(subsidiaryRows(page)).toContainText('TonyAI Energy');

    await switchUser(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
    await page.goto('/subsidiaries');
    await expect(page.getByRole('heading', { name: 'Subsidiaries' })).toBeVisible();
    await expect(subsidiaryRows(page)).toHaveCount(1);
    await expect(subsidiaryRows(page)).toContainText('TonyAI Logistics');
  });
});
