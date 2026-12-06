import { test, expect, type Page } from '@playwright/test';
import type { DenominatorDTO, ReportingIntensityMetric } from '@tonyai/shared-types';
import enEmissions from '../apps/web/messages/en/emissions.json';
import enIntensity from '../apps/web/messages/en/intensity.json';
import enIntensityMetrics from '../apps/web/messages/en/intensityMetrics.json';
import enReportingContext from '../apps/web/messages/en/reportingContext.json';
import {
  login,
  declareTestCategories, restoreTestCategories,
  pickByFieldLabel,
  bearer,
  getAccessToken,
  listAllPages,
  ADMIN_EMAIL,
  API_BASE,
  E2E_PERIOD,
  E2E_YEAR,
  MEMBERSHIP_HEADER,
  SUB,
  e2eActivityTypeFor,
} from './helpers';

/**
 * P1 smoke: the two read-only analytics surfaces render live data for a
 * masterkey. Cheap guards against a regression that blanks the pages.
 */

/**
 * A matrix cell opens its summary; the summary's links navigate (UAT round 2,
 * BUG-R2-06 — the old hover tooltip's "Click to view details" could not be
 * clicked). Selected by the cell's accessible-name prefix, as before.
 */
async function openCell(page: Page, cell: string, link: 'Open in Data Entry' | 'View record history') {
  await page.getByRole('button', { name: cell }).click();
  await page.getByRole('link', { name: link }).click();
}

test.afterAll(restoreTestCategories);
test.beforeAll(async ({ request }) => {
  await declareTestCategories(request, SUB.energy, E2E_YEAR, ['Electricity', 'Natural Gas', 'Fuel']);
  await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Fuel']);
  await declareTestCategories(request, SUB.trading, E2E_YEAR, ['Fuel']);
});

test('emissions analytics renders live tabs; intensity is gated', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto('/emissions');
  await expect(page.getByRole('heading', { name: 'Emissions Analytics' })).toBeVisible();
  await expect(page.getByTestId('non-authoritative-warning')).toHaveCount(0);

  // Tabs render and switch.
  await expect(page.getByRole('tab', { name: /summary/i })).toBeVisible();
  await page.getByRole('tab', { name: /breakdown/i }).click();

  // Intensity is explicitly not-yet-available (compliance: no placeholder numbers).
  await expect(page.getByText('Intensity')).toBeVisible();
});

test('a masterkey with a company selected sees its headcount intensity, filter on all, no error', async ({
  page,
  request,
}) => {
  // phase3-follow-ups-group-a, design D6 (task 6.4): the company picked in the
  // company picker counts as "one selected company", so a physical metric is
  // shown beside revenue although the reporting filter names no company.
  // Before the change the web client's validator refused the API's headcount
  // metric (a 502 of its own making): an error toast and no figures.
  const company = SUB.energy;
  const token = await getAccessToken(request, ADMIN_EMAIL);

  // The seed holds Energy's 2026 headcount; a carried-over database may not, so
  // one is added (the `E2E-` unit: the global teardown's sentinel) and removed.
  const existing = (await listAllPages<DenominatorDTO>(request, token, `/denominators?subsidiaryId=${company}&year=${E2E_YEAR}`))
    .find((d) => d.metric === 'headcount');
  let created: DenominatorDTO | null = null;
  if (!existing) {
    const res = await request.post(`${API_BASE}/denominators`, {
      headers: bearer(token),
      data: { subsidiaryId: company, year: E2E_YEAR, metric: 'headcount', value: 1000, unit: 'E2E-FTE' },
    });
    expect(res.status(), await res.text()).toBe(201);
    created = (await res.json()) as DenominatorDTO;
  }
  const headcount = existing ?? created!;

  try {
    // The precondition, and D6 at the API: under Energy's membership, with no
    // company in the query, Scope 1 reads Energy's headcount with figures behind it.
    const scope1 = `year=${E2E_YEAR}&scope=1`;
    const apiRes = await request.get(`${API_BASE}/intensity/context?${scope1}`, { headers: bearer(token, company) });
    expect(apiRes.status(), await apiRes.text()).toBe(200);
    const apiMetric = ((await apiRes.json()).data.metrics as ReportingIntensityMetric[]).find((m) => m.metric === 'headcount');
    expect(apiMetric, 'Energy needs committed Scope 1 records for the year (the seed holds them)').toBeDefined();
    expect(apiMetric!.contributingSubsidiaryIds).toEqual([company]);
    expect(apiMetric!.calculatedRecordCount).toBeGreaterThan(0);

    await login(page, ADMIN_EMAIL, { membership: company });
    // The screen's intensity read: the picker's company in the header, none in
    // the query. (The old 502 was the web client's own refusal of a 200, so the
    // card and the absent toast below are what prove the fix.)
    const panelRead = page.waitForResponse(
      (r) => r.url().includes('/intensity/context') && r.request().headers()[MEMBERSHIP_HEADER.toLowerCase()] === company,
    );
    await page.goto(`/emissions?year=${E2E_YEAR}&subsidiaryId=all&scope=1&category=all`);
    await page.getByRole('button', { name: enEmissions.view.intensity, exact: true }).click();
    const response = await panelRead;
    expect(response.status()).toBe(200);
    expect(new URL(response.url()).searchParams.get('subsidiaryId')).toBeNull();

    await expect(page.getByRole('heading', { name: enIntensity.title.replace('{year}', String(E2E_YEAR)) })).toBeVisible();
    const card = page
      .locator('[data-slot="card"]')
      .filter({ has: page.locator('[data-slot="card-title"]', { hasText: new RegExp(`^${enIntensityMetrics.headcount}$`) }) });
    await expect(card).toHaveCount(1);
    await expect(card).toContainText(enIntensity.perUnit.replace('{unit}', headcount.unit));
    // The formula names Energy's own denominator: a figure, not the "—" of no records.
    const denominator = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 }).format(headcount.value);
    await expect(card).toContainText(`÷ ${denominator} ${headcount.unit}`);
    // One company is read, so the "revenue only" note of the whole organisation is absent.
    await expect(page.getByText(enReportingContext.intensityGroupOnly)).toHaveCount(0);
    // And nothing failed on the way: no error toast.
    await expect(page.locator('[data-sonner-toast][data-type="error"]')).toHaveCount(0);
  } finally {
    if (created) {
      const res = await request.delete(`${API_BASE}/denominators/${created.id}`, { headers: bearer(token) });
      expect([200, 204]).toContain(res.status());
    }
  }
});

test('dashboard renders the emissions overview + tracking matrix', async ({ page }) => {
  await login(page, ADMIN_EMAIL); // login already asserts the Carbon Dashboard heading
  // The tracking matrix (FR §2) renders on live data (heading "Data Collection Status").
  await expect(page.getByRole('heading', { name: 'Data Collection Status' })).toBeVisible();
  // Scoped to one year: without it the endpoint folds every year into a cell,
  // so a subsidiary complete for 2023 and empty for 2026 reads as complete.
  await expect(
    page.getByRole('heading', { name: /Data Collection Status/ }),
  ).toContainText('2026');
});

test('a matrix cell opens Data Entry for THAT subsidiary and category', async ({
  page,
}) => {
  // Round-1 UAT DASH-2: the cells said "click to view details" and every one of
  // them opened the same subsidiary drawer, dropping the category entirely.
  await login(page, ADMIN_EMAIL);
  await expect(page.getByRole('heading', { name: 'Data Collection Status' })).toBeVisible();

  // A NON-default category: `Electricity` is what the page already selects on
  // its own (`useState<Category>("Electricity")`), so asserting it proves
  // nothing — with the param ignored entirely the test still passed.
  await openCell(page, 'TonyAI Energy Natural Gas', 'Open in Data Entry');

  await page.waitForURL(/\/data-entry\?/);
  const url = new URL(page.url());
  expect(url.searchParams.get('category')).toBe('Natural Gas');
  expect(url.searchParams.get('year')).toBe('2026');
  expect(url.searchParams.get('subsidiaryId')).toBeTruthy();

  // The form arrives on that category rather than the page default — read off
  // the control itself, not any text on the page.
  await expect(page.getByRole('heading', { name: 'Data Entry' })).toBeVisible();
  await expect(
    page.locator('div.space-y-2').filter({ hasText: 'Category' }).getByRole('combobox'),
  ).toContainText('Natural Gas');
});

test('a matrix cell opens its ledger on Emissions, History tab, filtered to the pair', async ({
  page,
}) => {
  // UAT round 2, BUG-R2-06: the second link — every status of the pair's
  // records, in the grid's year.
  await login(page, ADMIN_EMAIL);
  await expect(page.getByRole('heading', { name: 'Data Collection Status' })).toBeVisible();

  await openCell(page, 'TonyAI Energy Natural Gas', 'View record history');

  await page.waitForURL(/\/emissions\?/);
  const url = new URL(page.url());
  expect(url.searchParams.get('category')).toBe('Natural Gas');
  expect(url.searchParams.get('year')).toBe('2026');
  expect(url.searchParams.get('subsidiaryId')).toBe(SUB.energy);
  expect(url.searchParams.get('tab')).toBe('history');

  await expect(page.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');
  // The ledger lists the pair's records only: the seed's Energy Natural Gas
  // rows — not TonyAI Gas's Natural Gas, which a dropped subsidiary filter
  // would let in.
  const rows = page.locator('table tbody tr');
  await expect(rows.first()).toContainText('Natural Gas');
  for (const text of await rows.allInnerTexts()) {
    expect(text).toContain('Natural Gas');
    expect(text).toContain('TonyAI Energy');
  }
});

test('a matrix cell opens and closes its summary from the keyboard', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  const cell = page.getByRole('button', { name: 'TonyAI Energy Natural Gas' });
  await cell.focus();
  await page.keyboard.press('Enter');
  const dataEntry = page.getByRole('link', { name: 'Open in Data Entry' });
  await expect(dataEntry).toBeVisible();
  // The first action holds the focus, so one more Enter opens Data Entry.
  await expect(dataEntry).toBeFocused();
  await expect(page.getByRole('link', { name: 'View record history' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dataEntry).toHaveCount(0);
  await expect(cell).toBeFocused();
});

test('a cell reopens the single record that already exists there', async ({
  page,
  request,
}) => {
  // The behaviour the deep link exists for, and the one a URL assertion cannot
  // see: this only worked in the browser after the effect stopped firing before
  // the records had loaded — an empty list read as "nothing exists" and burned
  // the single shot the effect gets.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const created = await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    // A DRAFT, deliberately not submitted: the point is that it can be continued.
    data: {
      subsidiaryId: SUB.trading,
      locationId: null,
      reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD,
      periodValue: 'Q3',
      category: 'Fuel',
      // A new Fuel record names its fuel (LP3-03, activity_type_required).
      activityType: e2eActivityTypeFor('Fuel'),
      activityValue: 640,
      activityUnit: 'litres',
      varianceReason: null,
      input: null,
    },
  });
  expect(created.status()).toBe(201);

  // The precondition is the whole test: "exactly one" is what makes the cell
  // unambiguous. A stray MONTHLY Trading/Fuel/2026 row — which the quarterly
  // teardown does not reclaim — would make this fail for a reason that has
  // nothing to do with the code under test, so state it out loud.
  const existing = await request.get(
    `${API_BASE}/activity-records?subsidiaryId=${SUB.trading}&category=Fuel&year=${E2E_YEAR}`,
    { headers: bearer(token) },
  );
  expect(
    ((await existing.json()) as { items: unknown[] }).items.length,
    'expected exactly one Trading/Fuel/2026 record — clear stray rows for this tuple',
  ).toBe(1);

  await login(page, ADMIN_EMAIL);
  await openCell(page, 'TonyAI Trading Fuel', 'Open in Data Entry');
  await page.waitForURL(/\/data-entry\?/);

  // Loaded into the form, not offered as a blank duplicate that would 409.
  await expect(page.getByText(/Editing draft/)).toBeVisible();
  await expect(page.getByPlaceholder('e.g. 45000')).toHaveValue('640');
});

test('a cell with several records that year guesses nothing', async ({ page }) => {
  // The seed holds twelve monthly Electricity records for Energy in 2026, so
  // the target is ambiguous. Opening the first would silently put the user in a
  // period they did not ask for.
  await login(page, ADMIN_EMAIL);
  await openCell(page, 'TonyAI Energy Electricity', 'Open in Data Entry');
  await page.waitForURL(/\/data-entry\?/);

  await expect(
    // A number, from the metadata count — "Several …" is the fallback when that count is refused.
    page.getByText(/\b\d+ Electricity records exist for 2026/),
  ).toBeVisible();
  await expect(page.getByText(/Editing draft/)).toHaveCount(0);
});

test('moving the form off a loaded record stops targeting it', async ({
  page,
  request,
}) => {
  // The drill-in sets `editingId` without the user asking to edit anything. If
  // the reporting-entity selects then move, the save used to REWRITE the loaded
  // record: opening a Fuel Q3 draft and switching to Q4 turned the Q3 record
  // into the Q4 one and reported "Draft saved". The Q3 record ceased to exist.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const created = await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: {
      // Logistics/Fuel is untouched by every other spec: `gates` writes
      // Mfg/Electricity Q1–Q3, so moving this form to Q2 there collided on the
      // NULLS-NOT-DISTINCT index and failed for an unrelated reason.
      subsidiaryId: SUB.logistics,
      locationId: null,
      reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD,
      periodValue: 'Q4',
      category: 'Fuel',
      // A new Fuel record names its fuel (LP3-03, activity_type_required).
      activityType: e2eActivityTypeFor('Fuel'),
      activityValue: 1234,
      activityUnit: 'litres',
      varianceReason: null,
      input: null,
    },
  });
  expect(created.status()).toBe(201);
  const original = await created.json();

  // Opened from Previous submissions rather than a cell: the guard under test
  // is about the form drifting off a LOADED record, and the seed's monthly rows
  // make this cell ambiguous, so a deep link there deliberately opens nothing.
  await login(page, ADMIN_EMAIL);
  await page.goto(
    `/data-entry?subsidiaryId=${SUB.logistics}&category=Fuel&year=${E2E_YEAR}`,
  );
  await page.getByRole('button', { name: /^Q4 2026/ }).click();
  await expect(page.getByText(/Editing draft/)).toBeVisible();

  // Move to a different period — the same form, a different reporting entity.
  await pickByFieldLabel(page, 'Value', 'Q2');
  await expect(page.getByText(/Now entering a new record/)).toBeVisible();
  await expect(page.getByText(/Editing draft/)).toHaveCount(0);

  await page.getByPlaceholder('e.g. 45000').fill('999');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved')).toBeVisible();

  // The record that was open is untouched, and the new period got its own row.
  const after = await request.get(
    `${API_BASE}/activity-records/${original.id}`,
    { headers: bearer(token) },
  );
  const reread = await after.json();
  expect(reread.periodValue).toBe('Q4');
  expect(reread.activityValue).toBe(1234);
});
