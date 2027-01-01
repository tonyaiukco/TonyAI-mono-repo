import enCategories from '../apps/web/messages/en/categories.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  E2E_TR_INPUTS,
  E2E_YEAR,
  ENTRY_EMAIL,
  assertDashboardYearOpen,
  bearer,
  getAccessToken,
  cleanupDashboardTrInputs2025,
  cleanupE2ESubsidiaries,
  cleanupFuelFactorFixture,
  createBulkPrincipal,
  createHistoricalUndocumentedApproval,
  deleteRecordsAsService,
  disposableDashboardCompany,
  legacyDashboardSite,
  lockPeriod,
  login,
  prepareMarchSite,
  readAuditSince,
  resetSeedAccess,
  seedDashboardTrInputs2025,
  seedFuelFactorFixture,
  setTestCategory,
} from './helpers';
import { checkDeletionOnly, checkLocationCopy } from './location-copy';
import { expect, test, type APIRequestContext } from '@playwright/test';

import {
  treeActionsFor,
  type DashboardCategory,
  type DashboardState,
  type DashboardSummary,
  type LocationDTO,
} from '@tonyai/shared-types';

function currentOperatingMonth() {
  return new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    timeZone: 'Europe/Istanbul',
  }).format(new Date());
}

const path = '**/emissions/context/dashboard-completeness?**';
test('render only: the annual drawer distinguishes loading from an absent emissions row', async ({
  page,
}) => {
  await login(page, ADMIN_EMAIL);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/emissions/context/tracking-matrix?**', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.rows = [];
    await pending;
    await route.fulfill({ json: body });
  });
  await page.goto('/?year=2025');
  const drawer = page.getByRole('dialog');
  try {
    await page.getByTestId('annual-table').locator('tbody th button').first().click();
    await expect(drawer.getByRole('status').filter({ hasText: 'Loading…' })).toBeVisible();
    await expect(drawer).toContainText('Invoices by location and month');
    await expect(drawer).not.toContainText('Emissions data could not be loaded.');
  } finally {
    release();
  }
  await expect(drawer.getByText('No data', { exact: true })).toBeVisible();
  await expect(drawer).not.toContainText('Emissions data could not be loaded.');
});

test('live annual results use the authorised API selection', async ({ page, request }) => {
  const { id, headers, guard } = await disposableDashboardCompany(request, 'UK', 2025);
  try {
    await guard();
    await setTestCategory(request, headers, id, 2025, 'Electricity');
    await login(page, ADMIN_EMAIL);
    const query = 'year=2025&subsidiaryId=' + id;
    const response = page.waitForResponse((r) => r.url().includes('/dashboard-completeness?' + query));
    await page.goto('/?' + query);
    const result = await response;
    expect(result.status()).toBe(200);
    const data: DashboardSummary = (await result.json()).data;
    const company = data.rows.find((r) => r.rowKind === 'company' && r.rowId === id);
    if (!company) throw new Error('The selected company is missing from the annual response');
    const cell = company.cells.find((c) => c.displayCategory === 'Electricity');
    if (!cell) throw new Error('The declared Electricity cell is missing from the annual response');
    expect(cell.expectedYear).toBe(12);
    const row = page
      .getByTestId('annual-table')
      .locator('tbody tr[data-kind="company"]')
      .filter({ has: page.getByRole('button', { name: company.name, exact: true }) });
    await expect(row).toBeVisible();
    const button = row.getByRole('button', {
      name: company.name + ' · ' + enCategories[cell.displayCategory] + ' · ',
    });
    await expect(button).toHaveAccessibleName(
      new RegExp('Annual · ' + cell.completedYear + ' / ' + cell.expectedYear + '$'),
    );
    await button.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
  } finally {
    await cleanupE2ESubsidiaries(request, id);
  }
});

test('live §2 AC2–3 retain both drafts across a March cutoff and reopening', async ({ page, request }) => {
  test.setTimeout(120000);
  const { headers, id, guard, organisationId } = await disposableDashboardCompany(request, 'UK');
  try {
    const siteName = 'E2E March ' + Date.now();
    await guard();
    const created = await request.post(API_BASE + '/locations', {
      headers,
      data: { name: siteName, geographyCode: 'UK', locationType: 'office', subsidiaryId: id },
    });
    expect(created.status(), await created.text()).toBe(201);
    const site = (await created.json()).id;
    await prepareMarchSite(organisationId, id, site);
    await guard();
    await setTestCategory(request, headers, id, 2026, 'Electricity');
    const drafts: string[] = [];
    for (const periodValue of ['March', 'April']) {
      await guard();
      const res = await request.post(API_BASE + '/activity-records', {
        headers,
        data: {
          subsidiaryId: id,
          locationId: site,
          reportingYear: 2026,
          reportingPeriod: 'monthly',
          periodValue,
          category: 'Electricity',
          activityValue: 100,
          activityUnit: 'kWh',
        },
      });
      expect(res.status(), await res.text()).toBe(201);
      const record = await res.json();
      expect(record.status).toBe('draft');
      drafts.push(record.id);
    }
    const since = new Date().toISOString();
    await guard();
    const invalid = await request.post(API_BASE + '/locations/' + site + '/close', {
      headers,
      data: { lastOperatingMonth: '2026-01' },
    });
    expect(invalid.ok()).toBe(false);
    expect((await invalid.json()).code).toBe('location_operating_month_invalid');
    await login(page, ADMIN_EMAIL, { destination: '/subsidiaries' });
    await page.getByTestId('company-tree').getByRole('searchbox').fill(siteName);
    await page
      .getByTestId('company-tree')
      .getByRole('button', { name: new RegExp(siteName) })
      .first()
      .click({ timeout: 10000 });
    const row = page.getByTestId('panel-node-' + site).locator('..');
    for (const [status, code] of [
      [409, 'location_closure_conflict'],
      [404, 'location_not_found'],
      [403, 'forbidden'],
    ] as const) {
      const url = '**/locations/' + site + '/close';
      let calls = 0;
      await page.route(url, (route) => {
        calls++;
        return route.fulfill({ status, json: { code } });
      });
      await row.getByRole('button').last().click();
      await page.getByRole('menuitem', { name: 'Close location' }).click();
      const prompt = page.getByRole('dialog');
      await prompt.getByLabel('Last operating month?').fill('2026-03');
      await guard();
      await prompt.getByRole('button', { name: 'Close location', exact: true }).click();
      await expect(prompt).toHaveCount(0);
      await expect(row).not.toContainText('Closed');
      expect(calls).toBe(1);
      await page.unroute(url);
    }
    for (const action of ['Close location', 'Reopen']) {
      await row.getByRole('button').last().click();
      await page.getByRole('menuitem', { name: action }).click();
      const dialog = page.getByRole('dialog');
      if (action === 'Close location') {
        const month = dialog.getByLabel('Last operating month?');
        await expect(month).toHaveAttribute('min', '2026-02');
        await month.fill('2026-01');
        await expect(dialog.getByRole('button', { name: action, exact: true })).toBeDisabled();
        await month.fill('2026-03');
      }
      await guard();
      const mutation = page.waitForRequest(
        '**/locations/' + site + '/' + (action === 'Reopen' ? 'reopen' : 'close'),
      );
      await dialog.getByRole('button', { name: action, exact: true }).click();
      expect((await mutation).postDataJSON()).toEqual(
        action === 'Reopen' ? { expectedLastOperatingMonth: '2026-03' } : { lastOperatingMonth: '2026-03' },
      );
      if (action === 'Close location') await expect(row).toContainText('Closed · March 2026');
      else await expect(row).not.toContainText('Closed');
      const path = API_BASE + '/emissions/context/dashboard-completeness';
      const query = 'year=2026&category=Electricity&subsidiaryId=' + id;
      const summary = await (await request.get(path + '?' + query, { headers })).json();
      expect(summary.data.totals.expectedYear).toBe(action === 'Reopen' ? 12 : 3);
      const { data } = await (
        await request.get(
          path + '/details?' + query + '&rowKind=company&rowId=' + id + '&displayCategory=Electricity',
          { headers },
        )
      ).json();
      const months = Array.from({ length: action === 'Reopen' ? 12 : 3 }, (_, index) => index);
      const due = months.filter(
        (i) => new Date(Date.UTC(2026, i + 1, 15)).toISOString().slice(0, 10) <= summary.data.asOf,
      );
      expect(summary.data.totals.due).toBe(due.length);
      expect(data.missing.map((x: { period: string }) => x.period)).toEqual(
        due.map((i) =>
          new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, i, 1)),
        ),
      );
      if (action === 'Close location') {
        const check = page;
        try {
          await check.goto('/?' + query);
          const face = check.getByRole('button', { name: /Electricity .*Annual · 0 \/ 3$/ }).first();
          await expect(face).toBeVisible();
          await face.click();
          const sheet = check.getByRole('dialog');
          await expect(sheet.getByRole('listitem')).toHaveCount(due.length);
          if (due.length) await expect(sheet).toContainText('Reopening required');
        } finally {
          await page.goto('/subsidiaries');
          const tree = page.getByTestId('company-tree');
          await tree.getByRole('searchbox').fill(siteName);
          await tree
            .getByRole('button', { name: new RegExp(siteName) })
            .first()
            .click();
        }
      }
      for (const draft of drafts)
        expect(
          await (await request.get(API_BASE + '/activity-records/' + draft, { headers })).json(),
        ).toMatchObject({ id: draft, status: 'draft' });
    }
    const events = (await readAuditSince(request, { entity: 'location', since })).filter(
      (x) => x.entityId === site,
    );
    expect(events).toHaveLength(2);
    for (const transition of ['close', 'reopen']) {
      const rows = events.filter((r) => r.diff.transition === transition);
      expect(rows).toHaveLength(1);
      expect(rows[0].diff).toMatchObject({
        before: { lastOperatingMonth: transition === 'close' ? null : '2026-03' },
        after: { lastOperatingMonth: transition === 'close' ? '2026-03' : null },
      });
    }
  } finally {
    await cleanupE2ESubsidiaries(request, id);
  }
});

test('live W01 include and exclude Water through the declaration editor', async ({ page, request }) => {
  const { headers, id, name, guard } = await disposableDashboardCompany(request, 'TR');
  try {
    await guard();
    await setTestCategory(request, headers, id, E2E_YEAR, 'Electricity');
    await login(page, ADMIN_EMAIL);
    await page.goto(`/inventory-boundary?year=${E2E_YEAR}`);
    const water = page.getByRole('combobox', { name: name + ' · Water' });
    await expect(water).toHaveValue('');
    const waterSummary = `${API_BASE}/emissions/context/dashboard-completeness?year=${E2E_YEAR}&category=Water&subsidiaryId=${id}`;
    const initial = await request.get(waterSummary, { headers });
    expect((await initial.json()).data.totals.expectedYear).toBe(0);
    const checkbox = page.getByRole('row').filter({ hasText: name }).getByRole('checkbox').first();
    await checkbox.click();
    await expect(water).toBeDisabled();
    await checkbox.click();
    await expect(water).toBeEnabled();
    const draft = async (periodValue: string) => {
      await guard();
      const res = await request.post(API_BASE + '/activity-records', {
        headers,
        data: {
          subsidiaryId: id,
          reportingYear: E2E_YEAR,
          reportingPeriod: 'monthly',
          periodValue,
          category: 'Water',
          activityValue: 10,
          activityUnit: 'cubic_metres',
        },
      });
      expect(res.status(), await res.text()).toBe(201);
    };
    for (const selected of [true, false]) {
      if (!selected) await draft('January');
      await guard();
      const write = page.waitForRequest('**/companies/' + id + '/water');
      await water.selectOption(String(selected));
      expect((await write).postDataJSON()).toEqual({ selected, expectedSelected: selected ? null : true });
      if (!selected) {
        const prompt = page.getByRole('alert').filter({ hasText: name });
        await expect(prompt).toContainText('Records affected: 1');
        await prompt.getByRole('button', { name: 'Cancel' }).click();
        await expect(water).toHaveValue('true');
        await guard();
        await water.selectOption('false');
        await expect(prompt).toContainText('Records affected: 1');
        await draft('February');
        for (const count of [1, 2]) {
          await expect(prompt).toContainText('Records affected: ' + count);
          await guard();
          const consent = page.waitForRequest('**/companies/' + id + '/water');
          await prompt.getByRole('button', { name: 'Exclude' }).click();
          expect((await consent).postDataJSON()).toEqual({
            selected: false,
            expectedSelected: true,
            confirmAffectedRecords: count,
          });
        }
      }
      await expect(water).toHaveValue(String(selected));
      const response = await request.get(waterSummary, { headers });
      expect((await response.json()).data.totals.expectedYear).toBe(selected ? 12 : 0);
    }
    for (const n of [1, 2]) {
      await guard();
      const site = await request.post(API_BASE + '/locations', {
        headers,
        data: { name: 'E2E Water ' + n, geographyCode: 'TR', locationType: 'office', subsidiaryId: id },
      });
      expect(site.status()).toBe(201);
    }
    await page.goto('/subsidiaries/' + id);
    // The company card opens on the browser's current year, independently of the editor.
    const card = page.getByTestId('company-boundary-card');
    await card.getByRole('combobox', { name: /Inventory boundary/ }).click();
    await page.getByRole('option', { name: String(E2E_YEAR), exact: true }).click();
    await expect(water).toHaveValue('false');
    await guard();
    await water.selectOption('true');
    await expect(water).toHaveValue('true');
    const result = await request.get(waterSummary, { headers });
    expect((await result.json()).data.totals.expectedYear).toBe(24);
  } finally {
    await cleanupE2ESubsidiaries(request, id);
  }
});

test.describe('Narrow screens', () => {
  test.use({ hasTouch: true });
  test('render only §1.4 calendar boundaries and annual fraction', async ({ page }) => {
    test.setTimeout(120000);
    await login(page, ADMIN_EMAIL);
    let initial = true;
    let data: DashboardSummary;
    await page.route(path, (route) => route.fulfill({ json: { context: { year: 2025 }, data } }));
    async function render(
      displayCategory: DashboardCategory,
      asOf: string,
      state: DashboardState,
      due: number,
      completedDue: number,
      expectedYear: number,
      completedYear: number,
      face: string,
    ) {
      const totals = {
        due,
        completedDue,
        expectedYear,
        completedYear,
        rate: due ? completedDue / due : null,
      };
      data = {
        asOf,
        reportingYear: 2025,
        unconfirmedLocations: [],
        totals,
        rows: [
          {
            rowKind: 'company',
            rowId: 'example',
            name: 'Calendar',
            parent: null,
            totals,
            cells: [{ ...totals, state, displayCategory }],
          },
        ],
      };
      if (initial) await page.goto('/?year=2025');
      else await page.evaluate(() => window.dispatchEvent(new Event('tonyai:dashboard-refresh')));
      initial = false;
      const button = page.getByRole('button', { name: /Calendar ·/ });
      await expect(button).toHaveText(face);
      await expect(page.getByTestId('annual-progress').locator('strong').last()).toHaveText(
        totals.rate === null
          ? '—'
          : Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 }).format(totals.rate),
      );
      await expect(button).toHaveClass(
        new RegExp(
          {
            missing: 'bg-red-100',
            current: 'bg-annual-current',
            incomplete: 'bg-amber-100',
            complete: 'bg-annual-complete',
            not_applicable: 'bg-gray-100',
          }[state],
        ),
      );
      if (completedDue === 1 && due === 130) {
        await page.setViewportSize({ width: 390, height: 760 });
        // Scroll the table itself. Centering the whole document moves it under the fixed sidebar.
        const point = await button.evaluate((element) => {
          const scroller = element.closest('table')!.parentElement!;
          const box = element.getBoundingClientRect();
          window.scrollTo(0, window.scrollY + box.top + box.height / 2 - window.innerHeight / 2);
          const frame = scroller.getBoundingClientRect();
          scroller.scrollLeft +=
            element.getBoundingClientRect().left + box.width / 2 - frame.left - frame.width / 2;
          const x = frame.left + frame.width / 2;
          const y = element.getBoundingClientRect().top + box.height / 2;
          return { x, y, reachable: document.elementFromPoint(x, y) === element };
        });
        expect(point.reachable).toBe(true);
        await page.touchscreen.tap(point.x, point.y);
        await expect(page.getByRole('dialog')).toContainText('Annual · 1 / 156');
        await expect(page.getByRole('dialog')).toHaveCSS('width', '390px');
        await page.keyboard.press('Escape');
      }
      await expect(button).toHaveAccessibleName(
        new RegExp('Annual · ' + completedYear + ' / ' + expectedYear + '$'),
      );
    }
    await render('Electricity', '2025-01-01', 'missing', 0, 0, 156, 0, 'No data · 0 / 156');
    await render('Electricity', '2025-12-14', 'missing', 130, 0, 156, 0, 'No data · Jan–Oct · 0 / 130');
    await render('Electricity', '2025-12-14', 'incomplete', 130, 1, 156, 1, 'Incomplete · Jan–Oct · 1 / 130');
    await render('Electricity', '2025-12-14', 'current', 130, 130, 156, 130, 'Current · Jan–Oct · 130 / 130');
    await render(
      'Electricity',
      '2025-12-15',
      'incomplete',
      143,
      130,
      156,
      130,
      'Incomplete · Jan–Nov · 130 / 143',
    );
    await render('Electricity', '2025-12-15', 'current', 143, 143, 156, 143, 'Current · Jan–Nov · 143 / 143');
    await render('Electricity', '2025-12-31', 'current', 143, 143, 156, 156, 'Current · Jan–Nov · 143 / 143');
    await render('Electricity', '2026-01-01', 'complete', 143, 143, 156, 156, 'Complete · 156 / 156');
    await render('Electricity', '2026-01-14', 'current', 143, 143, 156, 143, 'Current · Jan–Nov · 143 / 143');
    await render(
      'Electricity',
      '2026-01-15',
      'incomplete',
      156,
      143,
      156,
      143,
      'Incomplete · Jan–Dec · 143 / 156',
    );
    await render('Electricity', '2024-12-31', 'missing', 0, 0, 156, 0, 'No data · 0 / 156');
    await render('Mobile Combustion', '2025-12-14', 'current', 10, 10, 12, 10, 'Current · Jan–Oct · 10 / 10');
    await render(
      'Mobile Combustion',
      '2025-12-15',
      'incomplete',
      11,
      10,
      12,
      10,
      'Incomplete · Jan–Nov · 10 / 11',
    );
    for (const category of ['Refrigerants', 'Fire Suppression', 'Fuel'] as const) {
      await render(category, '2025-01-01', 'missing', 1, 0, 1, 0, 'No data · 0 / 1');
      await render(category, '2025-12-31', 'current', 1, 1, 1, 1, 'Current · 1 / 1');
      await render(category, '2026-01-01', 'complete', 1, 1, 1, 1, 'Complete · 1 / 1');
    }
  });
});
test('live annual results refresh at Istanbul midnight in a UTC browser', async ({ page }) => {
  test.setTimeout(90000);
  await page.clock.install({ time: new Date('2026-12-14T20:59:00Z') });
  await login(page, ADMIN_EMAIL);
  let annualReads = 0;
  page.on('request', (r) => {
    if (r.url().includes('/dashboard-completeness?')) annualReads++;
  });
  await page.goto('/?year=2025');
  const card = page.getByTestId('annual-progress');
  await expect(card).toBeVisible();
  const before = annualReads;
  await page.clock.fastForward(65000);
  await expect.poll(() => annualReads).toBeGreaterThan(before);
});
test('live annual results keep working sections when another read fails', async ({ page }) => {
  test.setTimeout(90000);
  await login(page, ADMIN_EMAIL);
  let fail = '';
  const card = page.getByTestId('annual-progress');
  await page.route('**/api/v1/**', async (route) => {
    const endpoint = new URL(route.request().url()).pathname.split('/').pop();
    if (endpoint === 'dashboard-completeness' && fail === 'echo') {
      const res = await route.fetch();
      const body = await res.json();
      body.context.year = 2001;
      return route.fulfill({ json: body });
    }
    if (endpoint === fail) return route.fulfill({ status: 404, json: { code: 'not_found' } });
    return route.continue();
  });
  await page.goto('/?year=2025');
  await expect(card).toBeVisible();
  for (const endpoint of ['summary', 'kpi', 'subsidiaries', 'dashboard-completeness', 'echo']) {
    fail = endpoint;
    await page.reload();
    const annualFailure = endpoint === 'dashboard-completeness' || endpoint === 'echo';
    await expect(
      page.getByRole('alert').filter({ hasText: 'Could not load this section' }).first(),
    ).toBeVisible();
    if (annualFailure) await expect(card).toHaveCount(0);
    else await expect(card).toBeVisible();
    if (endpoint === 'summary') {
      await page.getByTestId('annual-table').locator('tbody th button').first().click();
      const drawer = page.getByRole('dialog');
      await expect(drawer).toContainText('Emissions data could not be loaded.');
      await expect(drawer).toContainText('Invoices by location and month');
      await page.keyboard.press('Escape');
    }
    if (endpoint !== 'summary')
      await expect(page.getByText('Scope 1 Emissions', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/year=2025/);
  }
});

test('live annual results restart both lists after a stale continuation', async ({ page, request }) => {
  test.setTimeout(120000);
  const { headers, id, name, guard } = await disposableDashboardCompany(request, 'UK', 2025);
  try {
    const sites: string[] = [];
    for (let i = 0; i < 6; i++) {
      await guard();
      const site = await request.post(API_BASE + '/locations', {
        headers,
        data: { name: 'E2E Pagination ' + i, geographyCode: 'UK', locationType: 'office', subsidiaryId: id },
      });
      expect(site.status()).toBe(201);
      sites.push((await site.json()).id);
    }
    await guard();
    await setTestCategory(request, headers, id, 2025, 'Electricity');
    async function submitZero(locationId: string) {
      await guard();
      const draft = await request.post(API_BASE + '/activity-records', {
        headers,
        data: {
          subsidiaryId: id,
          locationId,
          category: 'Electricity',
          reportingYear: 2025,
          reportingPeriod: 'monthly',
          periodValue: 'January',
          activityValue: 0,
          activityUnit: 'kWh',
        },
      });
      expect(draft.status(), await draft.text()).toBe(201);
      const record = (await draft.json()).id;
      await guard();
      const submit = await request.post(API_BASE + '/activity-records/' + record + '/submit', { headers });
      expect(submit.ok(), await submit.text()).toBe(true);
    }
    await submitZero(sites[0]);
    await login(page, ADMIN_EMAIL);
    const consoleOutput: string[] = [];
    page.on('console', (message) => consoleOutput.push(message.text()));
    let continuation = 0;
    let summaries = 0;
    page.on('request', (r) => {
      if (r.url().includes('/dashboard-completeness?')) summaries++;
    });
    await page.route('**/dashboard-completeness/details?**', (route) => {
      if (new URL(route.request().url()).searchParams.has('cursor')) {
        continuation++;
        if (continuation === 1) return route.fulfill({ status: 500, json: { code: 'internal_error' } });
        if (continuation === 2)
          return route.fulfill({ status: 400, json: { code: 'dashboard_cursor_stale' } });
      }
      return route.continue();
    });
    const summary = page.waitForResponse(
      (r) => r.url().includes('/dashboard-completeness?') && r.url().includes(id),
    );
    await page.goto('/?year=2025&subsidiaryId=' + id + '&category=Electricity');
    const { data } = await (await summary).json();
    const due = data.totals.due;
    expect(due).toBeGreaterThan(50);
    await page.getByRole('button', { name: name + ' · Electricity' }).click();
    const sheet = page.getByRole('dialog');
    const rows = sheet.getByRole('listitem');
    await expect(rows).toHaveCount(50);
    const more = sheet.getByRole('button', { name: 'Load more' });
    const before = summaries;
    await more.evaluate((button) => {
      (button as HTMLElement).click();
      (button as HTMLElement).click();
    });
    await submitZero(sites[1]);
    await sheet.getByRole('button', { name: /Retry/ }).click();
    await expect(sheet).toContainText('Showing the first page.');
    await expect(rows).toHaveCount(50);
    expect(summaries).toBeGreaterThan(before);
    await more.click();
    await expect(rows).toHaveCount(due);
    await expect(more).toHaveCount(0);
    expect(new Set(await rows.allTextContents()).size).toBe(due);
    expect(page.url()).not.toContain('cursor');
    await expect(sheet.locator('section').last().getByRole('listitem')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: name + ' · Electricity' }).click();
    await expect(rows).toHaveCount(50);
    expect(continuation).toBe(3);
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    for (const text of [storage, ...consoleOutput]) {
      expect(text.includes('cursor=') || text.includes('E2E Pagination')).toBe(false);
    }
  } finally {
    await cleanupE2ESubsidiaries(request, id);
  }
});

test('live §2 legacy closure uses the same question and retains retirement identity', async ({
  page,
  request,
}) => {
  test.setTimeout(100000);
  const month = currentOperatingMonth();
  const year = Number(month.slice(0, 4));
  const { headers, id, guard, organisationId } = await disposableDashboardCompany(request, 'UK', year);
  let actor: Awaited<ReturnType<typeof createBulkPrincipal>> | undefined;
  try {
    await guard();
    actor = await createBulkPrincipal(request, ADMIN_EMAIL, []);
    await guard();
    await setTestCategory(request, headers, id, year, 'Electricity');
    await login(page, ADMIN_EMAIL);
    await page.goto('/?year=' + year + '&subsidiaryId=' + id);
    await expect(page.getByTestId('annual-progress')).toBeVisible();
    for (const action of ['confirm-closure', 'reopen']) {
      const name = 'E2E Legacy ' + action + ' ' + Date.now();
      await guard();
      const res = await request.post(API_BASE + '/locations', {
        headers,
        data: { subsidiaryId: id, name, geographyCode: 'UK', locationType: 'office' },
      });
      expect(res.status()).toBe(201);
      const site = (await res.json()).id;
      const before = await legacyDashboardSite(organisationId, id, site, actor.id, year);
      await page.goto('/?year=' + year + '&subsidiaryId=' + id);
      await expect(page.getByTestId('annual-table')).toBeVisible();
      await expect(page.getByText(name, { exact: true })).toHaveCount(0);
      await page.goto('/subsidiaries');
      await page.getByTestId('company-tree').getByRole('searchbox').fill(name);
      await page
        .getByTestId('company-tree')
        .getByRole('button', { name: new RegExp(name) })
        .first()
        .click();
      const row = page.getByTestId('panel-node-' + site);
      await expect(row).toHaveText(name + ' · Closed');
      await row.locator('..').getByRole('button').last().click();
      const label = action === 'reopen' ? 'Reopen' : 'Close location';
      await page.getByRole('menuitem', { name: label }).click();
      const dialog = page.getByRole('dialog');
      if (action !== 'reopen') await dialog.getByLabel('Last operating month?').fill(month);
      const response = page.waitForResponse('**/locations/' + site + '/' + action);
      await guard();
      await dialog.getByRole('button', { name: label, exact: true }).click();
      const result = await response;
      expect(result.request().postDataJSON()).toEqual(
        action === 'reopen' ? { expectedLastOperatingMonth: null } : { lastOperatingMonth: month },
      );
      expect(result.status()).toBe(200);
      const { closure } = await result.json();
      if (action === 'reopen') expect(closure.state).toBe('open');
      else expect(closure).toMatchObject({ ...before, state: 'closed', lastOperatingMonth: month });
      const events = await readAuditSince(request, { entity: 'location', since: before.retiredAt });
      expect(events.filter((e) => e.entityId === site && e.action === 'update')).toHaveLength(1);
    }
  } finally {
    try {
      await cleanupE2ESubsidiaries(request, id);
    } finally {
      await actor?.cleanup();
    }
  }
});

test('live annual results keep submitted zero pending and supplemental undocumented history missing', async ({
  page,
  request,
}) => {
  const company = await disposableDashboardCompany(request, 'UK', 2025);
  const { headers, id, name, guard } = company;
  const created: string[] = [];
  try {
    await guard();
    await setTestCategory(request, headers, id, 2025, 'Electricity');
    const history = await createHistoricalUndocumentedApproval(request, company, created);
    await login(page, ADMIN_EMAIL);
    await page.goto(
      '/data-entry?from=dashboard-completeness&year=2025&category=Electricity&period=monthly&periodValue=February&subsidiaryId=' +
        id,
    );
    await expect(page.getByTestId('entry-category-picker')).toContainText('Electricity');
    await page.getByPlaceholder('e.g. 45000').fill('0');
    await guard();
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/activity-records') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    const zero = (await (await saved).json()).id;
    created.push(zero);
    const variance = page.getByLabel('Reason for variance *');
    await expect(variance).toBeVisible();
    await expect(page.getByTestId('evidence-vault')).not.toContainText(
      'requires at least one supporting file',
    );
    await variance.fill('No consumption during closure');
    await guard();
    await page.getByRole('button', { name: 'Submit for review' }).click();
    await expect(page.getByText('Submitted for review')).toBeVisible();
    await page.goto('/?year=2025&subsidiaryId=' + id);
    const cell = page.getByRole('button', { name: name + ' · Electricity' });
    await expect(cell).toHaveText('No data · Jan–Dec · 0 / 12');
    const response = page.waitForResponse('**/dashboard-completeness/details?**');
    await cell.click();
    const { data } = await (await response).json();
    expect(data.pending).toEqual([expect.objectContaining({ recordId: zero })]);
    expect(data.missing[0]).toMatchObject({ recordId: history, reason: 'evidence_missing' });
    const sheet = page.getByRole('dialog');
    await expect(sheet).toContainText('Required evidence missing');
    await expect(sheet.locator('section').last()).toContainText('February');
    await expect(sheet.locator('section').last().getByRole('link')).toHaveCount(0);
  } finally {
    try {
      await deleteRecordsAsService(request, created);
    } finally {
      await cleanupE2ESubsidiaries(request, id);
    }
  }
});

test('live annual results show TR 2025 draft targets only with labelled local inputs', async ({
  request,
  page,
}) => {
  test.setTimeout(90000);
  const { headers, id, name, guard, organisationId } = await disposableDashboardCompany(request, 'TR', 2025);
  const edition = '0000-E2E-FUEL-' + id;
  try {
    await guard();
    await seedDashboardTrInputs2025();
    await guard();
    await assertDashboardYearOpen(organisationId, E2E_YEAR);
    await seedFuelFactorFixture(edition);
    const equipment = (equipmentType: string) => ({
      equipment: [{ equipmentType, capacityKg: 6, refillKg: 1, leakRateChoice: 'default' }],
    });
    for (const [category, activityType, activityUnit, parameters, annual] of [
      [
        'Natural Gas',
        null,
        'corrected_cubic_metres',
        { billedGcvKcalPerSm3: E2E_TR_INPUTS.referenceGcv },
        false,
      ],
      ['Fugitive Gas', null, 'standard_cubic_metres', null, true],
      ['Refrigerants', E2E_TR_INPUTS.refrigerant, 'kg', equipment('split_air_conditioner'), true],
      ['Fire Suppression', E2E_TR_INPUTS.fireGas, 'kg', equipment('fire_extinguisher'), true],
      ['Fuel', 'diesel', 'litres', null, true],
      ['Mobile Combustion', 'on_road_diesel', 'litres', null, false],
    ] as const) {
      await guard();
      await setTestCategory(request, headers, id, 2025, category);
      await guard();
      const result = await request.post(API_BASE + '/activity-records', {
        headers,
        data: {
          subsidiaryId: id,
          reportingYear: 2025,
          reportingPeriod: annual ? 'annual' : 'monthly',
          periodValue: annual ? 'Annual' : 'January',
          category,
          activityType,
          activityUnit,
          activityValue: 6,
          parameters,
        },
      });
      expect(result.status(), category + (await result.text())).toBe(201);
      expect((await result.json()).status).toBe('draft');
    }
    await login(page, ADMIN_EMAIL);
    for (const filter of ['', '&category=Fugitive%20Gas']) {
      await page.goto('/?year=2025&subsidiaryId=' + id + filter);
      const cell = page.getByRole('button', {
        name: new RegExp(
          name + ' · .*0 / ' + (filter ? '1' : '13') + ' · Annual · 0 / ' + (filter ? '1' : '13') + '$',
        ),
      });
      await expect(cell).toHaveText(filter ? 'No data · 0 / 1' : 'No data · Jan–Dec · 0 / 13');
      await cell.click();
      const links = page.getByRole('dialog').getByRole('link');
      await expect(links).toHaveCount(filter ? 1 : 13);
      const targets = await links.evaluateAll((nodes) => nodes.map((n) => n.getAttribute('href')));
      for (const url of targets) expect(url).toMatch(/^\/data-entry\?from=dashboard-completeness&/);
      expect(targets.some((u) => u?.includes('activityType=gas_network_leakage'))).toBe(true);
      if (filter) {
        await links.first().click();
        await expect(page.getByPlaceholder('e.g. 45000')).toHaveValue('6');
        const params = new URL(page.url()).searchParams;
        expect(params.get('activityType')).toBe('gas_network_leakage');
        expect(params.has('locationId')).toBe(false);
      }
    }
    const mobile = '/data-entry?from=dashboard-completeness&year=2025&category=Mobile+Combustion&period=monthly&periodValue=April&subsidiaryId=' + id;
    await page.goto(mobile + '&activityType=on_road_diesel');
    await expect(page.getByTestId('fuel-pair-fuel')).toHaveText('Diesel');
    await expect(page.getByTestId('fuel-pair-usage')).toHaveText('On-road');
    await page.goto(mobile);
    await expect(page.getByTestId('fuel-pair-fuel')).toHaveText('Choose one');
    await expect(page.getByTestId('fuel-pair-usage')).toHaveText('Choose one');
    for (const bad of ['&activityType=unknown', '&copyFrom=other', '&year=2024']) {
      await page.goto(mobile + bad);
      await expect(page.getByText('This entry selection is unavailable.')).toBeVisible();
      await expect(page.getByTestId('fuel-pair-fuel')).toHaveCount(0);
    }
  } finally {
    try {
      await cleanupE2ESubsidiaries(request, id);
    } finally {
      try {
        await cleanupDashboardTrInputs2025();
      } finally {
        await cleanupFuelFactorFixture(edition);
      }
    }
  }
});

test('live annual results isolate a company subtree and category grants', async ({ request, browser }) => {
  test.setTimeout(150000);
  const companies: Awaited<ReturnType<typeof disposableDashboardCompany>>[] = [];
  async function create(nodeType: string, parentId?: string) {
    const company = await disposableDashboardCompany(request, 'UK', 2025, parentId, nodeType);
    companies.push(company);
    const { headers, id, guard } = company;
    await guard();
    await setTestCategory(request, headers, id, 2025, 'Electricity');
    const sites: string[] = [];
    for (let i = 0; i < companies.length; i++) {
      await guard();
      const res = await request.post(API_BASE + '/locations', {
        headers,
        data: { name: 'E2E Branch ' + i, geographyCode: 'UK', locationType: 'office', subsidiaryId: id },
      });
      expect(res.status(), await res.text()).toBe(201);
      sites.push((await res.json()).id);
    }
    return { ...company, sites };
  }
  try {
    const p = await create('sub_holding');
    const a = await create('company', p.id);
    const b = await create('company', p.id);
    const c = await create('child_company', a.id);
    await a.guard();
    await setTestCategory(request, a.headers, a.id, 2025, 'Natural Gas');
    // A current closure retains the historical 2025 obligations.
    const month = currentOperatingMonth();
    await a.guard();
    await assertDashboardYearOpen(a.organisationId, Number(month.slice(0, 4)));
    const close = await request.post(API_BASE + '/locations/' + a.sites[0] + '/close', {
      headers: a.headers,
      data: { lastOperatingMonth: month },
    });
    expect(close.status(), await close.text()).toBe(200);
    for (const model of [ADMIN_EMAIL, AUDITOR_EMAIL, APPROVER_EMAIL, ENTRY_EMAIL]) {
      const limited = model === APPROVER_EMAIL || model === ENTRY_EMAIL;
      const entry = model === ENTRY_EMAIL;
      const page = await browser.newPage();
      await a.guard();
      const principal = limited ? await createBulkPrincipal(request, model, []) : null;
      try {
        if (principal) {
          await a.guard();
          const grant = await request.put(API_BASE + '/users/' + principal.id + '/access', {
            headers: a.headers,
            data: {
              access: [
                {
                  subsidiaryId: a.id,
                  role: entry ? 'standard_user' : 'super_admin',
                  categories: entry ? ['Electricity'] : [],
                },
              ],
            },
          });
          expect(grant.status(), await grant.text()).toBe(200);
        }
        const read = page.waitForResponse((r) =>
          r.url().includes('/dashboard-completeness?year=2025&category=Electricity'),
        );
        await login(page, principal?.email ?? model, {
          password: principal?.password,
          destination: '/?year=2025&category=Electricity',
        });
        const summary: DashboardSummary = (await (await read).json()).data;
        const visible = summary.rows.filter((r) => r.rowKind === 'company');
        const ids = visible.map((r) => r.rowId);
        if (limited) {
          expect(ids.sort()).toEqual((entry ? [a.id] : [a.id, c.id]).sort());
          const table = page.getByTestId('annual-table');
          await expect(table).toContainText(a.name);
          for (const hidden of [p, b]) {
            expect(summary.rows.map((row) => row.rowId)).not.toContain(hidden.id);
            await expect(table).not.toContainText(hidden.name);
          }
        } else expect(ids).toEqual(expect.arrayContaining(companies.map((x) => x.id)));
        function compareCounts(totals: DashboardSummary['totals'], children: DashboardSummary['rows']) {
          expect(children.length).toBeGreaterThan(0);
          for (const key of ['due', 'completedDue', 'expectedYear', 'completedYear'] as const) {
            expect(totals[key], key).toBe(children.reduce((sum, row) => sum + row.totals[key], 0));
          }
          expect(totals.rate).toBe(totals.due ? totals.completedDue / totals.due : null);
        }
        compareCounts(summary.totals, visible);
        for (const parent of summary.rows.filter((r) => r.rowKind === 'group')) {
          compareCounts(
            parent.totals,
            summary.rows.filter((r) => r.parent?.rowId === parent.rowId),
          );
        }
        const card = page.getByTestId('annual-progress');
        const { completedDue, due, completedYear, expectedYear, rate } = summary.totals;
        await expect(card).toContainText(`Due · ${completedDue} / ${due}`);
        await expect(card).toContainText(`Annual · ${completedYear} / ${expectedYear}`);
        await expect(card.locator('strong').last()).toHaveText(
          rate === null
            ? '—'
            : new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 }).format(rate),
        );
        const group = summary.rows.find((r) => r.rowKind === 'group' && r.rowId === a.id);
        if (!entry) expect(group?.totals.due).toBe(72);
        const target = page.getByRole('button', {
          name: a.name + (entry ? ' · Electricity' : ' · Group · Electricity'),
        });
        await target.click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.getByRole('listitem')).toHaveCount(entry ? 24 : 50);
        if (!entry) await sheet.getByRole('button', { name: 'Load more' }).click();
        await expect(sheet.getByRole('listitem')).toHaveCount(entry ? 24 : 72);
        if (model === AUDITOR_EMAIL) await expect(sheet.getByRole('link')).toHaveCount(0);
        for (const other of [b, p]) {
          await expect(sheet).not.toContainText(other.name);
          await expect(sheet.locator('a[href*="' + other.id + '"]')).toHaveCount(0);
        }
        if (limited) {
          for (const other of [b, p, ...(entry ? [a] : [])]) {
            await page.goto(
              '/data-entry?from=dashboard-completeness&year=2025&category=Natural+Gas&period=monthly&periodValue=January&subsidiaryId=' +
                other.id,
            );
            await expect(page.getByText('This entry selection is unavailable.')).toBeVisible();
            await expect(page.getByRole('combobox').filter({ hasText: 'Select subsidiary' })).toBeVisible();
            await expect(page.getByRole('combobox').filter({ hasText: 'Whole subsidiary' })).toBeDisabled();
            await expect(page.getByTestId('records-table')).toHaveCount(0);
          }
          await page.goto('/?year=2025&subsidiaryId=' + b.id);
          await expect(page.getByTestId('context-unavailable')).toBeVisible();
          const denied = page.getByTestId('annual-table');
          await expect(denied).toBeVisible();
          for (const company of companies) await expect(denied).not.toContainText(company.name);
        }
        if (model === AUDITOR_EMAIL) {
          await page.goto('/subsidiaries');
          const tree = page.getByTestId('company-tree');
          await tree.getByRole('searchbox').fill(a.name);
          await tree.getByRole('button', { name: new RegExp(a.name) }).first().click();
          for (const id of a.sites) {
            const row = page.getByTestId('panel-node-' + id);
            await expect(row).toBeVisible();
            await expect(row.locator('..').locator('[aria-haspopup=menu]')).toHaveCount(0);
          }
          await page.getByTestId('panel-node-' + a.sites[0]).click();
          await expect(page.getByTestId('tree-panel-name')).toHaveText('E2E Branch 0');
          await expect(page.getByTestId('tree-panel').locator('[aria-haspopup=menu]')).toHaveCount(0);
        }
        if (entry) {
          await page.goto('/?year=2025');
          await expect(page.getByTestId('annual-table')).toBeVisible();
          await expect(
            page.getByTestId('annual-table').getByRole('button', { name: /Natural Gas/ }),
          ).toHaveCount(0);
          const filtered = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname.endsWith('/dashboard-completeness') &&
              url.searchParams.get('category') === 'Natural Gas'
            );
          });
          await page.goto('/?year=2025&category=Natural%20Gas');
          const gas = await filtered;
          expect(gas.status()).toBe(200);
          expect((await gas.json()).data.totals.expectedYear).toBe(0);
          await expect(page.getByTestId('annual-table')).toBeVisible();
          await expect(page.getByRole('button', { name: a.name + ' · Natural Gas' })).toHaveCount(0);
        }
        await page.goto('/inventory-boundary?year=2025');
        await expect(page.getByTestId('boundary-table').first()).toBeVisible();
        await expect(page.getByRole('combobox', { name: a.name + ' · Water' })).toHaveCount(
          model === ADMIN_EMAIL || model === APPROVER_EMAIL ? 1 : 0,
        );
        const headers = principal
          ? bearer(principal.token, a.id)
          : bearer(await getAccessToken(request, model), null);
        if (entry) {
          const details = await request.get(API_BASE + '/emissions/context/dashboard-completeness/details', {
            headers,
            params: { year: 2025, rowKind: 'company', rowId: a.id, displayCategory: 'Natural Gas' },
          });
          expect(details.status()).toBe(200);
          expect((await details.json()).data).toMatchObject({ missing: [], pending: [], nextCursor: null });
        }
        const put = async (company: string) => {
          await a.guard();
          return request.put(API_BASE + '/boundary-declarations/2025/companies/' + company + '/water', {
            headers,
            data: { selected: true, expectedSelected: null },
          });
        };
        if (limited) {
          await expect(page.getByRole('combobox', { name: b.name + ' · Water' })).toHaveCount(0);
        }
        if (model === APPROVER_EMAIL) {
          expect((await put(b.id)).status()).toBe(404);
          const water = page.getByRole('combobox', { name: a.name + ' · Water' });
          await expect(water).toHaveValue('');
          await a.guard();
          await water.selectOption('true');
          await expect(water).toHaveValue('true');
          expect((await put(a.id)).status()).toBe(409);
        } else if (entry || model === AUDITOR_EMAIL) {
          expect((await put(a.id)).status()).toBe(403);
        }
        const role =
          model === ADMIN_EMAIL
            ? 'masterkey'
            : model === AUDITOR_EMAIL
              ? 'auditor'
              : entry
                ? 'standard_user'
                : 'super_admin';
        for (const company of [a, b]) {
          const list = await request.get(
            API_BASE + '/locations?includeRetired=true&subsidiaryId=' + company.id,
            { headers },
          );
          expect(list.status()).toBe(200);
          const locations: LocationDTO[] = await list.json();
          if (limited && company === b) {
            expect(locations).toEqual([]);
            continue;
          }
          expect(locations.map((site) => site.id).sort()).toEqual([...company.sites].sort());
          for (const site of locations) {
            const previous = treeActionsFor(
              { role, companyIds: [a.id, c.id] },
              { kind: 'location', id: site.id, parentId: company.id },
            );
            const action = site.id === a.sites[0] ? 'reopen' : 'close';
            expect(site.closure?.actions).toEqual(previous.includes('retire') ? [action] : []);
          }
        }
        if (!entry) {
          const res = await request.get(API_BASE + '/company-tree', { headers });
          expect(res.status()).toBe(200);
          const tree = await res.json();
          const sites = tree.nodes.filter(
            (n: { parentId: string; kind: string }) => n.parentId === a.id && n.kind === 'location',
          );
          expect(sites).toHaveLength(2);
          for (const site of sites) {
            // The tree omits the retired command from its wire actions. Compare the previous permission rule.
            const previous = treeActionsFor({ role, companyIds: [a.id, c.id] }, site);
            expect(site.actions).not.toContain('retire');
            expect(site.closure.actions).toEqual(
              previous.includes('retire') ? [site.id === a.sites[0] ? 'reopen' : 'close'] : [],
            );
            if (model === AUDITOR_EMAIL) expect(site.closure.actions).toEqual([]);
          }
        }
      } finally {
        await page.close();
        await principal?.cleanup();
      }
    }
  } finally {
    for (const company of companies.reverse()) await cleanupE2ESubsidiaries(request, company.id);
    await resetSeedAccess(request);
  }
});

test('live annual results keep the chosen year on refresh and reject invalid selections', async ({
  page,
}) => {
  await login(page, ADMIN_EMAIL);
  await page.waitForLoadState('networkidle');
  let reads = 0;
  page.on('request', (request) => {
    if (request.url().includes('/dashboard-completeness?')) reads++;
  });
  const card = page.getByTestId('annual-progress');
  for (const query of ['year=02025', 'year=2025&scope=1&category=Electricity']) {
    const before = reads;
    await page.goto('/?' + query);
    await expect(page.getByTestId('dashboard-title')).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(page.getByTestId('context-invalid')).toBeVisible();
    expect(reads).toBe(before);
  }
  const result = page.waitForResponse((r) => r.url().includes('/dashboard-completeness?year=2025'));
  await page.goto('/?year=2025');
  const data: DashboardSummary = (await (await result).json()).data;
  const { completedDue, due, completedYear, expectedYear } = data.totals;
  await expect(card).toContainText('Due · ' + (due ? completedDue + ' / ' + due : '—'));
  await expect(card).toContainText('Annual · ' + (expectedYear ? completedYear + ' / ' + expectedYear : '—'));
  for (const event of ['focus', 'visibilitychange']) {
    const fresh = page.waitForResponse((r) => r.url().includes('/dashboard-completeness?year=2025'));
    await page.evaluate(
      (name) => (name === 'focus' ? window : document).dispatchEvent(new Event(name)),
      event,
    );
    const response = await fresh;
    expect(response.status()).toBe(200);
    await response.finished();
    await page.waitForLoadState('networkidle');
    await expect(card).toContainText('2025');
  }
  await page.goto('/?year=2024');
  await expect(card).toContainText('2024');
  await page.goBack();
  await expect(card).toContainText('2025');
  await page.goForward();
  await expect(card).toContainText('2024');
});

// The shared account must be back in English for the next test. A long UI
// flow can leave a stale connection. Only retry this idempotent reset on ECONNRESET.
async function restoreEnglish(request: APIRequestContext, headers: Record<string, string>) {
  const response = await request.patch(API_BASE + '/me/preferences', {
    headers,
    data: { language: 'en' },
    maxRetries: 1,
  });
  expect(response.status()).toBe(200);
}

test.describe('Location actions on touch screens', () => {
  test.use({ hasTouch: true });
  test('live §2 restricts the lifecycle menu to Companies and labels closed sites in both languages', async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    const month = currentOperatingMonth();
    const { id, headers, guard } = await disposableDashboardCompany(request, 'UK', Number(month.slice(0, 4)));
    try {
      const name = 'E2E Menu ' + Date.now();
      await guard();
      const create = await request.post(API_BASE + '/locations', {
        headers,
        data: { subsidiaryId: id, name, locationType: 'office', geographyCode: 'UK' },
      });
      expect(create.status()).toBe(201);
      const site = (await create.json()).id;
      await guard();
      const close = await request.post(API_BASE + '/locations/' + site + '/close', {
        headers,
        data: { lastOperatingMonth: month },
      });
      expect(close.status()).toBe(200);
      await login(page, ADMIN_EMAIL);
      const history = () =>
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname.endsWith('/locations') &&
            url.searchParams.get('subsidiaryId') === id &&
            url.searchParams.get('includeRetired') === 'true' &&
            response.status() === 200
          );
        });
      for (const [language, status, reopen] of [
        ['en', 'Closed', 'Reopen'],
        ['tr', 'Kapandı', 'Yeniden aç'],
      ]) {
        await page.goto('/subsidiaries/' + id);
        if (language === 'tr') await page.getByRole('button', { name: 'Turkish', exact: true }).click();
        const standalone = page.getByTestId('location-row').filter({ hasText: name });
        await expect(standalone).toContainText(status);
        await checkLocationCopy(standalone);
        await expect(standalone.locator('[aria-haspopup=menu]')).toHaveCount(1);
        await standalone.locator('[aria-haspopup=menu]').click();
        await checkDeletionOnly(page.getByRole('menu'));
        await page.keyboard.press('Escape');
        for (const path of ['/subsidiaries', '/users?view=tree']) {
          const permitted = path === '/subsidiaries';
          await page.goto(path);
          const tree = page.getByTestId('company-tree');
          await tree.getByRole('searchbox').fill(name);
          await tree
            .getByRole('button', { name: new RegExp(name) })
            .first()
            .click();
          const row = page.getByTestId('panel-node-' + site);
          await expect(row).toContainText(status);
          await checkLocationCopy(row.locator('..'));
          const treeTrigger = row.locator('..').locator('[aria-haspopup=menu]');
          await expect(treeTrigger).toHaveCount(permitted ? 1 : 0);
          if (permitted) {
            await treeTrigger.tap();
            const menu = page.getByRole('menu');
            await expect(menu.getByRole('menuitem')).toHaveText([reopen]);
            await expect(menu).toBeInViewport({ ratio: 1 });
            await checkLocationCopy(menu);
            await page.keyboard.press('Escape');
            await expect(treeTrigger).toBeFocused();
          }
          const initial = history();
          await page.getByTestId('tree-action-add_location').click();
          await initial;
          const dialog = page.getByTestId('tree-locations-dialog');
          const item = dialog.getByTestId('location-row').filter({ hasText: name });
          await expect(item).toContainText(status);
          await checkLocationCopy(dialog);
          const trigger = item.locator('[aria-haspopup=menu]');
          await expect(trigger).toHaveCount(1);
          await trigger.click();
          const action = page.getByRole('menuitem', { name: reopen, exact: true });
          if (permitted) {
            await action.click();
            await expect(page.getByRole('dialog', { name: reopen, exact: true })).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(trigger).toBeFocused();
            if (language === 'en') {
              await item.getByRole('button', { name: 'Edit location' }).click();
              await dialog.getByLabel('City', { exact: true }).fill('London');
              await guard();
              const refreshed = history();
              await dialog.getByRole('button', { name: 'Save location' }).click();
              expect(await (await refreshed).json()).toContainEqual(
                expect.objectContaining({ id: site, city: 'London' }),
              );
              await expect(item).toContainText(status);
            }
          } else {
            await checkDeletionOnly(page.getByRole('menu'));
            await expect(action).toHaveCount(0);
            await page.keyboard.press('Escape');
          }
        }
      }
    } finally {
      try {
        await restoreEnglish(request, headers);
      } finally {
        await cleanupE2ESubsidiaries(request, id);
      }
    }
  });
});

test('live §2 location wording follows a saved site draft across screens in both languages', async ({
  page,
  request,
}) => {
  test.setTimeout(120000);
  const { headers, id, name, guard } = await disposableDashboardCompany(request, 'UK', 2025);
  const label = 'E2E Wording ' + Date.now();
  try {
    await guard();
    const create = await request.post(API_BASE + '/locations', {
      headers,
      data: { subsidiaryId: id, name: label, locationType: 'office', geographyCode: 'UK' },
    });
    expect(create.status()).toBe(201);
    const site = (await create.json()).id;
    await guard();
    await setTestCategory(request, headers, id, 2025, 'Electricity');
    await guard();
    const draft = await request.post(API_BASE + '/activity-records', {
      headers,
      data: {
        subsidiaryId: id,
        locationId: site,
        reportingYear: 2025,
        reportingPeriod: 'monthly',
        periodValue: 'March',
        category: 'Electricity',
        activityValue: 42,
        activityUnit: 'kWh',
      },
    });
    expect(draft.status(), await draft.text()).toBe(201);
    const record = (await draft.json()).id;
    await login(page, ADMIN_EMAIL);
    for (const language of ['en', 'tr']) {
      await page.goto('/subsidiaries/' + id);
      if (language === 'tr') await page.getByRole('button', { name: 'Turkish', exact: true }).click();
      const row = page.getByTestId('location-row').filter({ hasText: label });
      await row.locator('[aria-haspopup=menu]').click();
      await checkDeletionOnly(page.getByRole('menu'));
      await page.getByRole('menuitem').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText(
        language === 'en' ? 'This location has records' : 'Bu konumun kayıtları var',
      );
      await checkLocationCopy(dialog);
      await page.goto('/subsidiaries');
      const tree = page.getByTestId('company-tree');
      await tree.getByRole('searchbox').fill(label);
      await tree
        .getByRole('button', { name: new RegExp(label) })
        .first()
        .click();
      await page.getByTestId('panel-node-' + site).click();
      await expect(page.getByTestId('tree-panel-name')).toHaveText(label);
      await checkLocationCopy(page.getByTestId('tree-panel'));
      await page.getByTestId('tree-action-move').click();
      await expect(page.getByTestId('tree-move-holds-records')).toContainText(
        language === 'en' ? 'Close the location' : 'konumu kapatın',
      );
      await checkLocationCopy(dialog);
      await page.goto('/?year=2025&subsidiaryId=' + id + '&category=Electricity');
      await page
        .getByTestId('annual-table')
        .getByRole('button', { name: new RegExp(name + ' · ') })
        .first()
        .click();
      const link = dialog.locator('a[href*="recordId=' + record + '"]');
      await expect(link).toContainText(label);
      await checkLocationCopy(dialog);
      await link.click();
      const vault = page.getByTestId('evidence-vault');
      await expect(vault).toHaveAttribute('data-mode', 'record');
      await checkLocationCopy(vault);
      await checkLocationCopy(page.getByTestId('records-table-row').filter({ hasText: label }));
      const picker = page.getByRole('combobox').filter({ hasText: label });
      await checkLocationCopy(picker);
      await picker.click();
      await expect(page.getByRole('listbox')).toContainText(label);
      await checkLocationCopy(page.getByRole('listbox'));
    }
  } finally {
    try {
      await restoreEnglish(request, headers);
    } finally {
      await cleanupE2ESubsidiaries(request, id);
    }
  }
});

test('live annual results respect an exact lock and open a saved draft only by ID', async ({
  page,
  request,
}) => {
  const { token, headers, id, name, guard } = await disposableDashboardCompany(request, 'UK', 2025);
  let lock: string | undefined;
  try {
    await guard();
    await setTestCategory(request, headers, id, 2025, 'Electricity');
    await guard();
    const draft = await request.post(API_BASE + '/activity-records', {
      headers,
      data: {
        subsidiaryId: id,
        reportingYear: 2025,
        reportingPeriod: 'monthly',
        periodValue: 'March',
        category: 'Electricity',
        activityValue: 42,
        activityUnit: 'kWh',
      },
    });
    expect(draft.status(), await draft.text()).toBe(201);
    const record = (await draft.json()).id;
    await guard();
    lock = await lockPeriod(request, token, {
      subsidiaryId: id,
      reportingYear: 2025,
      reportingPeriod: 'monthly',
      periodValue: 'January',
    });
    await login(page, ADMIN_EMAIL);
    const dashboard = '/?year=2025&subsidiaryId=' + id + '&category=Electricity';
    await page.goto(dashboard);
    const button = page.getByRole('button', { name: name + ' · Electricity' });
    const sheet = page.getByRole('dialog');
    const writes: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/activity-records') && r.method() !== 'GET') writes.push(r.method());
    });
    const response = page.waitForResponse('**/dashboard-completeness/details?**');
    await button.click();
    const { data } = await (await response).json();
    expect(data.missing[0]).toMatchObject({ period: 'January', entry: 'read_only' });
    expect(data.missing[2]).toMatchObject({ period: 'March', recordId: record, reason: 'evidence_missing' });
    const january = sheet.getByRole('listitem').first();
    await expect(january).toContainText('Read only');
    await expect(january.getByRole('link')).toHaveCount(0);
    const feb = sheet.getByRole('link', { name: /February/ });
    await expect(feb).toContainText('Enter the month');
    const target = await feb.getAttribute('href');
    await feb.click();
    await expect(page.getByTestId('entry-category-picker')).toContainText('Electricity');
    await expect(page.getByPlaceholder('e.g. 45000')).toHaveValue('');
    await page.goto(target!.replace('February', 'January'));
    await expect(page.getByText('This entry selection is unavailable.')).toBeVisible();
    await page.goto(dashboard);
    await button.click();
    const march = sheet.getByRole('link', { name: /March/ });
    await expect(march).toContainText('Required evidence missing');
    await march.click();
    await expect(page.getByPlaceholder('e.g. 45000')).toHaveValue('42');
    expect(writes).toEqual([]);
  } finally {
    try {
      if (lock) {
        await guard();
        expect((await request.delete(API_BASE + '/period-locks/' + lock, { headers })).ok()).toBe(true);
      }
    } finally {
      await cleanupE2ESubsidiaries(request, id);
    }
  }
});

test('render only annual cell contrast in both catalogues', async ({ page, request }) => {
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  try {
    await login(page, ADMIN_EMAIL);
    const rows: DashboardSummary['rows'] = (['missing', 'incomplete', 'current', 'complete'] as const).map(
      (state, i) => {
        const completedDue = Math.min(i, 2);
        const counts = {
          due: 2,
          expectedYear: state === 'current' ? 3 : 2,
          completedDue,
          completedYear: completedDue,
          rate: completedDue / 2,
        };
        return {
          rowId: state,
          rowKind: 'company',
          name: 'Long Company Name '.repeat(6) + i,
          parent: null,
          totals: counts,
          cells: [{ ...counts, displayCategory: 'Electricity', state }],
        };
      },
    );
    const data: DashboardSummary = {
      asOf: '2026-01-10',
      reportingYear: 2025,
      totals: { due: 8, completedDue: 5, completedYear: 5, expectedYear: 9, rate: 5 / 8 },
      rows,
      unconfirmedLocations: [],
    };
    await page.route(path, (r) => r.fulfill({ json: { context: { year: 2025 }, data } }));
    await page.goto('/?year=2025');
    const table = page.getByTestId('annual-table');
    for (const locale of ['en', 'tr']) {
      if (locale === 'tr') await page.getByRole('button', { name: 'Turkish', exact: true }).click();
      await expect(table).toContainText(locale === 'tr' ? 'Veri yok' : 'No data');
      const ratios = await table.locator('tbody tr').evaluateAll((nodes) => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        function luminance(color: string) {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
            .map((v) => v / 255)
            .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        return [...nodes.map((n) => n.querySelector('td button')!), nodes[0].querySelector('td span')!].map(
          (el) => {
            const css = getComputedStyle(el);
            const pair = [luminance(css.color), luminance(css.backgroundColor)].sort((a, b) => b - a);
            return ((pair[0] + 0.05) / (pair[1] + 0.05)).toFixed(2);
          },
        );
      });
      await test.info().attach('annual-contrast-' + locale, {
        body: ratios.join(','),
        contentType: 'text/plain',
      });
      await page.evaluate(() => (document.documentElement.style.zoom = '2'));
      await expect(table.locator('tbody td button')).toHaveCount(4);
      await page.evaluate(() => (document.documentElement.style.zoom = '1'));
    }
  } finally {
    await restoreEnglish(request, headers);
  }
});
