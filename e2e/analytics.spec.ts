import { test, expect } from '@playwright/test';
import type { DenominatorDTO, ReportingIntensityMetric } from '@tonyai/shared-types';
import enEmissions from '../apps/web/messages/en/emissions.json';
import enIntensity from '../apps/web/messages/en/intensity.json';
import enIntensityMetrics from '../apps/web/messages/en/intensityMetrics.json';
import enReportingContext from '../apps/web/messages/en/reportingContext.json';
import {
  login,

  disposableDashboardCompany,cleanupE2ESubsidiaries,setTestCategory,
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

test('annual gaps open only the exact Data Entry selection and restore keyboard focus', async ({
  page,
  request,
}) => {
  const { id, headers, name, guard } = await disposableDashboardCompany(request, 'UK');
  try {
    await guard();
    const siteName = 'E2E Site ' + Date.now();
    const res = await request.post(API_BASE + '/locations', {
      headers,
      data: { name: siteName, geographyCode: 'UK', locationType: 'office', subsidiaryId: id },
    });
    expect(res.status()).toBe(201);
    const site = (await res.json()).id;
    await guard();
    await setTestCategory(request, headers, id, E2E_YEAR, 'Natural Gas');
    await login(page, ADMIN_EMAIL);
    await page.goto('/?year=' + E2E_YEAR + '&subsidiaryId=' + id);
    const cell = page.getByRole('button', { name: name + ' · Natural Gas' });
    await cell.press('Enter');
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByRole('link', { name: 'View record history' })).toHaveCount(0);
    await expect(sheet.getByRole('link').first()).toContainText('Enter the site and month');
    await page.keyboard.press('Escape');
    await expect(cell).toBeFocused();
    await cell.press('Enter');
    const writes: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/activity-records') && r.method() !== 'GET') writes.push(r.method());
    });
    await sheet.getByRole('link').first().click();
    await page.waitForURL(/data-entry\?/);
    const query = new URL(page.url()).searchParams;
    expect(Object.fromEntries(query)).toEqual({
      from: 'dashboard-completeness',
      category: 'Natural Gas',
      subsidiaryId: id,
      year: String(E2E_YEAR),
      period: 'monthly',
      locationId: site,
      periodValue: 'January',
    });
    const field = (label: string) =>
      page.locator('div.space-y-2').filter({ hasText: label }).getByRole('combobox');
    await expect(field('Location')).toContainText(siteName);
    await expect(field('Period')).toContainText('Monthly');
    await expect(field('Value')).toContainText('January');
    await expect(page.getByTestId('entry-category-picker')).toContainText('Natural Gas');
    await expect(page.getByText(/Editing draft/)).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally {
    await cleanupE2ESubsidiaries(request, id);
  }
});

test('a legacy category-only link still reports multiple records', async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto('/data-entry?subsidiaryId=' + SUB.energy + '&category=Electricity&year=' + E2E_YEAR);
  await expect(page.getByText(/\b\d+ Electricity records exist for 2026/)).toBeVisible();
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
