import { test, expect } from '@playwright/test';
import { login, bearer, getAccessToken, ADMIN_EMAIL, API_BASE, SUB, deleteCompanyWithFacilities } from './helpers';

/**
 * WP15 slice (a) — round-1 DE-6 + DE-7.
 *
 * The tester asked for Türkiye as a selectable "grid region". The field they
 * were looking at was metadata that never reached the calculation engine, so
 * this covers what was done instead: the geographies that DO drive the factor
 * offer UK + Türkiye by name, `EU` is hidden without becoming unreachable, and
 * Data Entry states the geography it will actually use.
 */

/**
 * The geography select inside a given scope.
 *
 * `label` is explicit now. It used to match `Geography` loosely and take
 * `.last()`, which was fine while the only surface was a dialog with one such
 * field — but `/subsidiaries/[id]` carries the subsidiary's "Reporting
 * geography" AND the locations panel's "Geography *", and the loose match would
 * silently have picked the wrong one.
 */
const geoCombo = (
  scope: import('@playwright/test').Locator | import('@playwright/test').Page,
  page: import('@playwright/test').Page,
  label: string,
) =>
  scope
    .locator('div.space-y-2')
    .filter({ has: page.getByText(label, { exact: true }) })
    .getByRole('combobox');

test('geography pickers offer UK + Türkiye by name, not raw codes', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto('/subsidiaries');
  await page.getByRole('button', { name: 'Add Subsidiary' }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Geography *' }).click();
  expect(await page.getByRole('option').allTextContents()).toEqual([
    'United Kingdom (UK)',
    'Türkiye (TR)',
  ]);
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
});

test('a subsidiary on a hidden geography opens on it, and a mis-click is reversible', async ({
  page,
  request,
}) => {
  // The blank-trigger trap: a Radix Select bound to a value with no matching
  // item renders EMPTY — no error, no placeholder — and a blind save still
  // submits the old value. Exercised on a record this test owns, so the seeded
  // Munich subsidiary keeps its audit history clean.
  //
  // Driven through `/subsidiaries/[id]` since WP16 PR 2b retired the row-level
  // edit dialog.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const created = await request.post(`${API_BASE}/subsidiaries`, {
    headers: bearer(token),
    data: { legalName: 'E2E Test Co Hidden Geo', tradingName: 'E2E Test Co Hidden Geo', sector: 'E2E', geographyCode: 'EU', reportingStatus: 'active' },
  });
  expect(created.status()).toBe(201);
  const sub = await created.json();

  await login(page, ADMIN_EMAIL);
  await page.goto(`/subsidiaries/${sub.id}`);

  const combo = geoCombo(page, page, 'Reporting geography');
  await expect(combo).toContainText('European Union (EU)');

  // Change it away and back: the hidden code must not disappear from the list
  // the moment you leave it, or discarding every other edit is the only way
  // home.
  await combo.click();
  await page.getByRole('option', { name: 'United Kingdom (UK)' }).click();
  await combo.click();
  await expect(page.getByRole('option', { name: 'European Union (EU)' })).toBeVisible();
  await page.getByRole('option', { name: 'European Union (EU)' }).click();

  // Back on its original value, so nothing is dirty and there is nothing to
  // confirm — the geography dialog only fires on an actual change.
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();

  // No API re-read here: nothing has been written, so comparing the fixture to
  // itself would look like an assertion and prove nothing. What this test is
  // for is the PICKER — that a hidden code stays reachable once you leave it.
  await deleteCompanyWithFacilities(request, token, sub.id);
});

test("a location takes its company's geography, also a hidden one (Phase 3, item 09)", async ({ page, request }) => {
  // The location form no longer asks for a geography: a new location takes
  // its company's, so a masterkey adding one under an EU company can never
  // face a blank required control or save a geography they never chose.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  await login(page, ADMIN_EMAIL);
  await page.goto(`/subsidiaries/${SUB.mfg}`);
  await expect(page.getByRole('button', { name: /^\+ Add location$/ })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Geography *' })).toHaveCount(0);
  const made = await request.post(`${API_BASE}/locations`, {
    headers: bearer(token),
    data: { subsidiaryId: SUB.mfg, name: 'E2E Hidden Geography Site', locationType: 'office' },
  });
  expect(made.status(), await made.text()).toBe(201);
  const loc = await made.json();
  try {
    expect(loc.geographyCode).toBe('EU');
  } finally {
    await request.delete(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) });
  }
});

test('Data Entry states the geography it will use — subsidiary and location', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto(`/data-entry?subsidiaryId=${SUB.energy}&category=Electricity&year=2026`);
  await expect(page.getByRole('heading', { name: 'Data Entry' })).toBeVisible();

  // The metadata picker that claimed to choose the factor is gone.
  await expect(page.getByText('Grid Region')).toHaveCount(0);

  const line = page.getByText(/Factor geography:/);
  await expect(line).toContainText('TR');
  await expect(line).toContainText('Türkiye');
  await expect(line).toContainText('(subsidiary)');

  // Targeting a location must switch both the geography AND the stated source —
  // this same value feeds the live preview, so getting the precedence wrong
  // shows a figure computed against a different factor than the one that saves.
  await page.locator('div.space-y-2').filter({ has: page.getByText('Location', { exact: true }) }).last().getByRole('combobox').click();
  const locOption = page.getByRole('option').nth(1);
  const locName = (await locOption.textContent())?.trim() ?? '';
  await locOption.click();
  await expect(line).toContainText('(location)');
  await expect(line).toContainText(locName.replace(/\s*\(.*\)$/, ''));
});
