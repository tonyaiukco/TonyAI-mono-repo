import { test, expect, request as playwrightRequest, type Page } from '@playwright/test';
import type { AuthUser, Category } from '@tonyai/shared-types';
import enCategories from '../apps/web/messages/en/categories.json';
import enDataEntry from '../apps/web/messages/en/dataEntry.json';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import {
  API_BASE,
  declareTestCategories, restoreTestCategories,
  CENTRAL_REPORTER_MEMBERSHIP,
  E2E_PERIOD,
  E2E_YEAR,
  ENTRY_EMAIL,
  PASSWORD,
  SUB,
  bearer,
  getAccessToken,
  pickByFieldLabel,
  resetSeedAccess,
  selectSubsidiary,
  setCentralReporterRows,
} from './helpers';

/**
 * Data entry under the central reporter membership (phase3-round2 PR2, task
 * 4.1): the reporter tile opens data entry itself; the company select lists
 * every company of the grant; the categories — the entry boxes and the
 * Category field — follow the company selected; and Bulk upload is offered
 * only where that company's grant names Mobile Combustion. The API refuses a
 * category the selected company's grant does not name.
 *
 * Arranged: `entry@`'s central reporter grant (the seed's: TonyAI Logistics,
 * every category) is replaced for this file by two companies with different
 * categories — TonyAI Logistics: Electricity and Water; TonyAI Trading (no
 * one else's grant there): Mobile Combustion and Water. `resetSeedAccess` puts
 * the seed's grant back after every test. No record is kept.
 */

const LOGISTICS = 'TonyAI Logistics (TR)';
const TRADING = 'TonyAI Trading (UK)';
const GRANT: ReadonlyArray<{ subsidiaryId: string; categories: Category[] }> = [
  { subsidiaryId: SUB.logistics, categories: ['Electricity', 'Water'] },
  { subsidiaryId: SUB.trading, categories: ['Mobile Combustion', 'Water'] },
];

test.describe.configure({ mode: 'serial' });
test.afterAll(restoreTestCategories);
test.beforeAll(async ({ request }) => {
  await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Electricity']);
  await declareTestCategories(request, SUB.trading, E2E_YEAR, ['Mobile Combustion']);
});
test.beforeEach(async () => setCentralReporterRows(ENTRY_EMAIL, GRANT));
// On its own request context: it still runs after a timed-out test.
test.afterEach(async () => {
  const api = await playwrightRequest.newContext();
  try {
    await resetSeedAccess(api);
  } finally {
    await api.dispose();
  }
});

const field = (page: Page, label: string) =>
  page.locator('div.space-y-2', { has: page.getByText(label, { exact: true }) }).getByRole('combobox');

/** The options a field offers, sorted; the list is closed again after. */
async function optionsOf(page: Page, label: string): Promise<string[]> {
  await field(page, label).click();
  await expect(page.getByRole('option').first()).toBeVisible();
  const names = (await page.getByRole('option').allTextContents()).map((t) => t.trim()).sort();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  return names;
}

const names = (categories: readonly Category[]) => categories.map((c) => enCategories[c]).sort();

test('the central reporter tile opens data entry; the company select lists the grant; categories and Bulk upload follow the company', async ({ page, request }) => {
  // Two memberships (TonyAI Energy as a standard user, the central reporter grant): the picker.
  await page.goto('/login');
  await page.locator('#email').fill(ENTRY_EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#password').press('Enter');
  await page.waitForURL((url) => url.pathname === '/select-company');
  const tile = page.getByTestId(`membership-tile-${CENTRAL_REPORTER_MEMBERSHIP}`);
  await expect(tile.getByTestId('membership-tile-name')).toHaveText(enCompanySelection.centralReporter);
  await tile.click();
  // The tile's own screen: data entry, not the dashboard.
  await page.waitForURL((url) => url.pathname === '/data-entry');
  await expect(page.getByRole('heading', { name: enDataEntry.title })).toBeVisible();
  // The common form (item 27): no separate per-category reporter card.
  await expect(page.getByTestId('central-reporter-entry')).toHaveCount(0);
  // No company tree for the central reporter: no Companies entry (once the account is read).
  await expect(page.getByTestId('current-company')).toHaveText(/./);
  await expect(page.locator('aside a[href="/subsidiaries"]')).toHaveCount(0);

  // Every company of the grant, whatever the category, and no other.
  expect(await optionsOf(page, enDataEntry.subsidiary)).toEqual([LOGISTICS, TRADING].sort());

  const expectCompany = async (company: string, categories: readonly Category[], bulk: boolean) => {
    await selectSubsidiary(page, company);
    await expect(field(page, enDataEntry.subsidiary)).toContainText(company);
    // The Category field offers the selected company's categories alone.
    expect(await optionsOf(page, enDataEntry.category)).toEqual(names(categories));
    // The common Manual entry / Bulk upload choice: Bulk upload only where
    // Mobile Combustion is granted, and only on that category.
    for (const c of categories) {
      await pickByFieldLabel(page, enDataEntry.category, enCategories[c]);
      const offersBulk = bulk && c === 'Mobile Combustion';
      await expect(page.getByTestId('entry-mode-bulk')).toHaveCount(offersBulk ? 1 : 0);
      if (offersBulk) await expect(page.getByTestId('entry-mode-manual')).toContainText(enDataEntry.entryMode.manual);
    }
  };
  await expectCompany(LOGISTICS, ['Electricity', 'Water'], false);
  await expectCompany(TRADING, ['Mobile Combustion', 'Water'], true);

  // Bulk upload opens at TonyAI Trading; back at TonyAI Logistics it is gone.
  await pickByFieldLabel(page, enDataEntry.category, enCategories['Mobile Combustion']);
  await page.getByTestId('entry-mode-bulk').click();
  await expect(page.getByTestId('bulk-upload-box')).toBeVisible();
  await expect(page.getByTestId('entry-mode-bulk')).toHaveAttribute('aria-pressed', 'true');
  await selectSubsidiary(page, LOGISTICS);
  await expect(page.getByTestId('entry-mode-bulk')).toHaveCount(0);
  await expect(page.getByTestId('bulk-upload-box')).toHaveCount(0);
  expect(await optionsOf(page, enDataEntry.category)).not.toContain(enCategories['Mobile Combustion']);

  // The same at the API: the grant names exactly these rows.
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const me = (await (await request.get(`${API_BASE}/me`, { headers: bearer(token, CENTRAL_REPORTER_MEMBERSHIP) })).json()) as AuthUser;
  expect(me.selectedMembership).toBe(CENTRAL_REPORTER_MEMBERSHIP);
  expect([...me.accessibleSubsidiaryIds].sort()).toEqual([SUB.logistics, SUB.trading].sort());
  const rows = (me.access as Array<{ subsidiaryId: string; categories: string[]; kind?: string }>)
    .filter((g) => g.kind === 'central_reporter')
    .map((g) => `${g.subsidiaryId}:${[...g.categories].sort().join('|')}`)
    .sort();
  expect(rows).toEqual(GRANT.map((g) => `${g.subsidiaryId}:${[...g.categories].sort().join('|')}`).sort());
});

test("the API refuses a category the selected company's grant does not name, and a company outside the grant", async ({ request }) => {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const headers = bearer(token, CENTRAL_REPORTER_MEMBERSHIP);
  const draft = (subsidiaryId: string, category: string, activityUnit: string) => ({
    subsidiaryId, locationId: null, reportingYear: E2E_YEAR, reportingPeriod: E2E_PERIOD, periodValue: 'Q4',
    category, activityValue: 10, activityUnit, varianceReason: null, input: null,
  });
  const made: string[] = [];
  try {
    // Mobile Combustion is TonyAI Trading's, not TonyAI Logistics's.
    const notHere = await request.post(`${API_BASE}/activity-records`, { headers, data: { ...draft(SUB.logistics, 'Mobile Combustion', 'litres'), activityType: 'diesel' } });
    if (notHere.status() === 201) made.push((await notHere.json()).id);
    expect(notHere.status()).toBe(403);
    expect(((await notHere.json()) as { code: string }).code).toBe('category_not_granted');
    // Electricity is TonyAI Logistics's, not TonyAI Trading's.
    const notThere = await request.post(`${API_BASE}/activity-records`, { headers, data: draft(SUB.trading, 'Electricity', 'kWh') });
    if (notThere.status() === 201) made.push((await notThere.json()).id);
    expect(notThere.status()).toBe(403);
    expect(((await notThere.json()) as { code: string }).code).toBe('category_not_granted');
    // TonyAI Mfg is outside the grant altogether: an unknown company.
    const outside = await request.post(`${API_BASE}/activity-records`, { headers, data: draft(SUB.mfg, 'Electricity', 'kWh') });
    if (outside.status() === 201) made.push((await outside.json()).id);
    expect(outside.status()).toBe(404);
    expect(((await outside.json()) as { code: string }).code).toBe('subsidiary_not_found');
  } finally {
    for (const id of made) await request.delete(`${API_BASE}/activity-records/${id}`, { headers });
  }
});
