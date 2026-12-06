import { expect, test, type APIRequestContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { ADMIN_EMAIL, API_BASE, APPROVER_EMAIL, ENTRY_EMAIL, SUB, bearer, getAccessToken, login } from './helpers';

/**
 * LP4-03 PR B: the Reports screen's issued side, end to end — a boundary
 * declared through the API, then captured, checked, issued and downloaded
 * through the UI; and the live tab marked live, with the boundary's coverage.
 *
 * A frozen boundary version, a retained dataset and an issuance can never be
 * deleted (only with their organisation), so this spec owns a year no other
 * spec reads — 2021 — and every assertion holds on a rerun: each run declares
 * a new version (the newest of the last run is confirmed, so a new one may
 * open), captures it, and issues the newest as partial.
 */

const YEAR = 2021;
const CATEGORIES = ['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion', 'Refrigerants', 'Fire Suppression', 'Fugitive Gas'] as const;

async function closeHoldingYear(request: APIRequestContext): Promise<void> {
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  const path = `${API_BASE}/boundary-declarations/${YEAR}`;
  const current = await request.get(path, { headers });
  expect(current.ok(), await current.text()).toBe(true);
  if ((await current.json()).closures.some((c: { reopened: unknown }) => !c.reopened)) return;
  for (const category of CATEGORIES) {
    const put = await request.put(path + '/cells', { headers,
      data: { subsidiaryId: SUB.trading, locationId: null, category, applicability: 'excluded', reason: 'E2E holding company: no operations' } });
    expect((await put.json()).applied).toBe(true);
  }
  const closed = await request.post(`${API_BASE}/year-closures`, { headers, data: { scope: 'organisation', reportingYear: YEAR, exclusions: [] } });
  expect(closed.ok(), await closed.text()).toBe(true);
}

const issuedUrl = `/reports?year=${YEAR}&subsidiaryId=all&scope=all&category=all&tab=issued`;

test('issued reports: capture, check, issue an all-excluded inventory as partial and download its PDF, workbook and CSV', async ({ page, request }) => {
  await closeHoldingYear(request);
  await login(page, ADMIN_EMAIL);
  await page.goto(issuedUrl);
  await expect(page.getByRole('tab', { name: 'Issued reports' })).toHaveAttribute('data-state', 'active');
  await expect(page.getByRole('heading', { name: `Issued reports for ${YEAR}` })).toBeVisible();

  // Capture: the year's newest version, as one whole inventory. Counted once
  // the lists have loaded (the capture button renders with them): earlier runs left datasets behind.
  // The new dataset is the newest row, told by its id — the list is capped, so
  // a count stops moving on a long-lived database.
  await expect(page.getByRole('button', { name: 'Capture the inventory' })).toBeEnabled();
  const rows = page.getByTestId('dataset-row');
  const newestBefore = (await rows.count()) > 0 ? await rows.first().getAttribute('data-dataset-id') : null;
  await page.getByRole('button', { name: 'Capture the inventory' }).click();
  await expect(page.getByText('Dataset captured').first()).toBeVisible();
  await expect(rows.first()).toHaveAttribute('data-dataset-id', /.+/);
  expect(await rows.first().getAttribute('data-dataset-id')).not.toBe(newestBefore);
  const dataset = rows.first();
  await expect(dataset).toContainText(`Inventory declaration for ${YEAR}`);
  await expect(dataset).toContainText('Whole inventory');

  // Check: the gate's own derivation, nothing written.
  await dataset.getByRole('button', { name: 'Check' }).click();
  await expect(dataset.getByTestId('issuance-preview')).toContainText('Partial — gaps that block a final report: 1.');
  await expect(dataset.getByTestId('issuance-preview-gaps')).toContainText('No included emission source');

  // Issue: a partial, in English.
  await dataset.getByRole('button', { name: 'Issue' }).click();
  const dialog = page.getByRole('dialog', { name: 'Issue a report' });
  await expect(dialog).toBeVisible();
  // The dialog says what it will issue before anything irreversible happens.
  await expect(dialog.getByTestId('issuance-preview')).toHaveAttribute('data-status', 'partial');
  await dialog.getByRole('button', { name: 'Issue' }).click();
  await expect(page.getByText('Partial report issued').first()).toBeVisible();

  // The newest issuance is first, and partial: no figure to certify.
  const issued = page.getByTestId('issuance-row').first();
  await expect(issued).toHaveAttribute('data-status', 'partial');
  await expect(issued).not.toContainText('Current final');
  await expect(issued).toContainText('Executive Summary · English');

  // Its three files: the retained PDF, and the workbook and CSV of its retained dataset — one name.
  const names: string[] = [];
  for (const [button, magic] of [['PDF', '%PDF'], ['Excel', 'PK'], ['CSV', String.fromCharCode(0xfeff) + 'issuance_id,']] as const) {
    const downloadPromise = page.waitForEvent('download');
    await issued.getByRole('button', { name: button, exact: true }).click();
    const download = await downloadPromise;
    names.push(download.suggestedFilename());
    const path = await download.path();
    expect(readFileSync(path!).subarray(0, 32).toString('utf8').startsWith(magic), button).toBe(true);
  }
  expect(names[0]).toMatch(new RegExp(`^tonyai-report-${YEAR}-executive_summary-en-partial-\\d{4}-\\d{2}-\\d{2}-[0-9a-f]{8}\\.pdf$`));
  expect(names.map((n) => n.replace(/\.[a-z]+$/, ''))).toEqual(Array(3).fill(names[0].replace(/\.pdf$/, '')));
  expect(names.map((n) => n.split('.').pop())).toEqual(['pdf', 'xlsx', 'csv']);
});

test('the live tab is marked live and says what the boundary covers', async ({ page, request }) => {
  await closeHoldingYear(request);
  await login(page, ADMIN_EMAIL);
  await page.goto(`/reports?year=${YEAR}&subsidiaryId=all&scope=all&category=all`);
  await expect(page.getByRole('tab', { name: 'Live preview' })).toHaveAttribute('data-state', 'active');
  await expect(page.getByTestId('live-banner')).toContainText('Live preview — not an issued report.');
  const coverage = page.getByTestId('coverage-card');
  await expect(coverage).toBeVisible();
  // Every category excluded: nothing included, never "complete".
  await expect(coverage).toHaveAttribute('data-coverage', 'nothing_included');
  await expect(coverage).toContainText('every category is excluded with its reason');
  await expect(page.getByTestId('scope3-disclosure')).toContainText('Scope 3 is not covered by this inventory.');
  // The review badge says what it is, beside the note that it certifies nothing.
  await expect(page.getByTestId('status-note')).toContainText('not an inventory certification');
});

test('a Scope 3 selection reads "Not covered", never 0', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto(`/reports?year=${YEAR}&subsidiaryId=all&scope=3&category=all`);
  await expect(page.getByTestId('coverage-card')).toHaveAttribute('data-coverage', 'not_covered');
  // Scope 1, Scope 2, the total and the committed-records tile: a word each, no tile a 0.
  await expect(page.getByText('Not covered', { exact: true })).toHaveCount(4);
  await expect(page.getByText(/^0 tCO₂e$/)).toHaveCount(0);
});

test('the dashboard reads "Not covered" for a Scope 3 selection, and its total is Scope 1 + 2', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto(`/?year=${YEAR}&subsidiaryId=all&scope=3&category=all`);
  await expect(page.getByTestId('kpi-not-covered')).toHaveCount(3);
  // The chart and a subsidiary's drawer say so too — no bar or total of 0 (Codex B9 P2-2).
  await expect(page.getByTestId('chart-not-covered')).toBeVisible();
  await page.getByRole('button', { name: /TonyAI Energy/ }).first().click();
  await expect(page.getByRole('dialog').getByTestId('drawer-not-covered')).toHaveText('Not covered');
  await page.keyboard.press('Escape');
  await page.goto(`/?year=${YEAR}&subsidiaryId=all&scope=all&category=all`);
  await expect(page.getByText('Scope 1 + 2 total').first()).toBeVisible();
  await expect(page.getByTestId('kpi-not-covered')).toHaveCount(0);
  await expect(page.getByTestId('coverage-card')).toBeVisible();
});

for (const [who, email] of [['a standard user', ENTRY_EMAIL], ['a super admin', APPROVER_EMAIL]] as const) {
  test(`${who} reads no issued report`, async ({ page }) => {
    // Captured datasets and issued reports are the masterkey's and the
    // auditor's (`dataset.read`, ruling R4).
    await login(page, email);
    await page.goto(issuedUrl);
    await expect(page.getByTestId('issued-not-for-role')).toHaveText('Issued reports are read by a Masterkey and an Auditor.');
    await expect(page.getByRole('button', { name: 'Capture the inventory' })).toHaveCount(0);
  });
}
