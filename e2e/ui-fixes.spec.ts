import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { login, bearer, getAccessToken, ADMIN_EMAIL, API_BASE, cleanupE2ESubsidiaries, disposableDashboardCompany, deleteCompanyWithFacilities } from './helpers';

/**
 * WP15 slice (d) — round-1 DE-1 + DASH-1.
 */

test('DE-1: a very long subsidiary name does not push the control over its neighbour', async ({
  page,
  request,
}) => {
  // Asserted on GEOMETRY, not text. The overflow came from the trigger sizing to
  // its content (`w-fit` + `whitespace-nowrap`), so every text assertion passes
  // while the box quietly covers the field beside it.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const longName =
    'E2E Test Co Extraordinarily Long Legal Entity Name For Layout Verification A.Ş.';
  const created = await request.post(`${API_BASE}/subsidiaries`, {
    headers: bearer(token),
    data: { legalName: longName, tradingName: longName, sector: 'E2E', geographyCode: 'TR', reportingStatus: 'active' },
  });
  expect(created.status()).toBe(201);
  const sub = await created.json();

  try {
    // Pinned: below the `sm` breakpoint the two fields STACK, and the
    // side-by-side assertion below does not go vacuous — it fails outright
    // (measured at 375px). The suite happens to run one Desktop Chrome project;
    // adding a mobile one would turn this red for a reason unrelated to DE-1.
    await page.setViewportSize({ width: 1280, height: 720 });
    await login(page, ADMIN_EMAIL);
    await page.goto(`/data-entry?subsidiaryId=${sub.id}&category=Electricity&year=2026`);
    await expect(page.getByRole('heading', { name: 'Data Entry' })).toBeVisible();

    // No `.last()`: a second field sharing the label should fail loudly in
    // strict mode, not be silently measured.
    const field = (label: string) =>
      page.locator('div.space-y-2').filter({ has: page.getByText(label, { exact: true }) });
    const subBox = await field('Subsidiary').getByRole('combobox').boundingBox();
    const locBox = await field('Location').getByRole('combobox').boundingBox();
    expect(subBox && locBox).toBeTruthy();

    // The two controls sit in adjacent grid columns: the first must end before
    // the second begins.
    expect(
      subBox!.x + subBox!.width,
      'the Subsidiary control overlaps the Location control',
    ).toBeLessThanOrEqual(locBox!.x);

    // …and the long name must be clipped rather than expanding the box.
    const trigger = field('Subsidiary').getByRole('combobox');
    const scrollW = await trigger.evaluate((el) => el.scrollWidth);
    const clientW = await trigger.evaluate((el) => el.clientWidth);
    expect(scrollW, 'the trigger grew to fit the name instead of clipping it').toBeLessThanOrEqual(
      clientW + 1,
    );
  } finally {
    await deleteCompanyWithFacilities(request, token, sub.id);
  }
});

async function openLocationCounter(page: Page) {
  await login(page, ADMIN_EMAIL);
  // Wait for both the annual read and the independent KPI read before the external write.
  const locations = page.getByTestId('annual-progress').getByText(/^Locations · /);
  await expect(locations).toHaveText(/^Locations · \d+$/);
  const before = Number((await locations.innerText()).split(' · ')[1]);
  return { locations, before };
}

async function addProbeSite(request: APIRequestContext, company: Awaited<ReturnType<typeof disposableDashboardCompany>>) {
  await company.guard();
  const created = await request.post(`${API_BASE}/locations`, {
    headers: company.headers,
    data: { subsidiaryId: company.id, name: 'E2E Focus Probe Site', geographyCode: 'TR', locationType: 'office' },
  });
  expect(created.status()).toBe(201);
}

// Playwright keeps the page visible. Exercise the focus handler directly
// and check visibilitychange separately in the annual dashboard spec.
test('DASH-1: the dashboard picks up a location added elsewhere when the tab regains focus', async ({
  page,
  request,
}) => {
  const company = await disposableDashboardCompany(request, 'TR');
  try {
    const { locations, before } = await openLocationCounter(page);
    await addProbeSite(request, company);
    await expect(locations).toHaveText(`Locations · ${before}`);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(locations).toHaveText(`Locations · ${before + 1}`);
  } finally {
    await cleanupE2ESubsidiaries(request, company.id);
  }
});

test('DASH-1: a background refresh neither blanks the page nor stampedes', async ({ page, request }) => {
  const company = await disposableDashboardCompany(request, 'TR');
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let kpiCalls = 0;
  try {
    const { locations, before } = await openLocationCounter(page);
    const companyButton = page.getByTestId('annual-table').getByRole('button', { name: company.name, exact: true });
    await expect(companyButton).toBeVisible();
    await page.route('**/api/v1/kpi', async (route) => {
      kpiCalls++;
      await pending;
      await route.continue();
    });
    await addProbeSite(request, company);
    await page.evaluate(() => {
      for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('focus'));
    });

    // Observe the stale count and table while the KPI response is still held.
    await expect.poll(() => kpiCalls).toBe(1);
    await expect(page.getByText('Loading…')).toHaveCount(0);
    await expect(locations).toHaveText(`Locations · ${before}`);
    await expect(companyButton).toBeVisible();
    release();
    await expect(locations).toHaveText(`Locations · ${before + 1}`);
    expect(kpiCalls, 'five focus events should coalesce into one refresh').toBe(1);
  } finally {
    release();
    await page.unroute('**/api/v1/kpi');
    await cleanupE2ESubsidiaries(request, company.id);
  }
});
