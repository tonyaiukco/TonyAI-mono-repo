import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { INHERITED_COMPANIES_HEADER, type AuthUser, type SubsidiaryDTO, type UserSummaryDTO } from '@tonyai/shared-types';
import enSelection from '../apps/web/messages/en/companySelection.json';
import trSelection from '../apps/web/messages/tr/companySelection.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  ENTRY_EMAIL,
  EVIDENCE_FIXTURE,
  SUB,
  bearer,
  cleanupE2ESubsidiaries,
  createCommittedRecord,
  declareTestCategories,
  getAccessToken,
  listAllPages,
  loadOfficialTrForApproval,
  login,
  pickByFieldLabel,
  resetSeedAccess,
  resetSeedLanguages,
  restoreTestCategories,
  storedMembership,
} from './helpers';

/**
 * Companies below an assigned one (LP4-10, change 01): a masterkey adds a
 * company under TonyAI Energy, and `approver@`, a super_admin assigned to
 * Energy, sees it when the selection screen opens, with no new sign-in. The
 * person works in it, decides a reporter's record routed to Energy, hides it,
 * and loses it when it moves away.
 *
 * Lane: companies of this spec alone (`E2E Test Co Inherited …`), removed with
 * their records in `afterAll`. The API runs with ancestor review routing on,
 * as QA and production do (`playwright.config.ts`).
 */

const run = Date.now().toString(36);
const names = { b: `E2E Test Co Inherited B ${run}`, movable: `E2E Test Co Inherited M ${run}` };
let b: string;

const tile = (page: Page, id: string) => page.getByTestId(`membership-tile-${id}`);

async function addCompany(request: APIRequestContext, legalName: string, parentId: string): Promise<string> {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const res = await request.post(`${API_BASE}/subsidiaries`, {
    headers: bearer(token),
    data: { legalName, tradingName: legalName, sector: 'E2E', geographyCode: 'TR', nodeType: 'child_company', parentId },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as SubsidiaryDTO).id;
}

/** From any screen: the menu's "switch company", which keeps the page loaded. */
async function openSelection(page: Page): Promise<void> {
  await page.getByTestId('switch-company').click();
  await page.waitForURL((url) => url.pathname === '/select-company');
  await expect(page.getByTestId('select-company-tiles')).toBeVisible();
}

test.beforeAll(loadOfficialTrForApproval);

test.afterAll(async ({ request }) => {
  // Every step runs, so one that fails leaves nothing of the others behind.
  const failures: unknown[] = [];
  for (const step of [restoreTestCategories, () => resetSeedAccess(request), () => cleanupE2ESubsidiaries(request), () => resetSeedLanguages(request)]) {
    await step().catch((error: unknown) => failures.push(error));
  }
  if (failures.length) throw new AggregateError(failures, 'cleanup failed');
});

test('a company added under an assigned one is selected without a new sign-in, takes a record, and its reporter’s record is approved from it', async ({ page, request }) => {
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  b = await addCompany(request, names.b, SUB.energy);
  await declareTestCategories(request, b, 2026, ['Electricity']);

  // No reload and no new sign-in: opening the screen reads the account again.
  await openSelection(page);
  await expect(tile(page, b)).toContainText(names.b);
  await tile(page, b).click();
  await page.waitForURL((url) => url.pathname === '/subsidiaries');
  expect((await storedMembership(page))?.key).toBe(b);
  // A refresh keeps the choice.
  await page.reload();
  await expect(page.getByTestId('switch-company')).toBeVisible();
  expect((await storedMembership(page))?.key).toBe(b);

  // The person's own entry, in the selected company.
  await page.goto('/data-entry');
  await expect(page.getByText(names.b).first()).toBeVisible();
  await pickByFieldLabel(page, 'Category', 'Electricity');
  await page.getByPlaceholder('e.g. 45000').fill('4200');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved')).toBeVisible();
  await page.locator('[data-testid="evidence-vault-input"]').setInputFiles(EVIDENCE_FIXTURE);
  await expect(page.getByText('Evidence uploaded')).toBeVisible();
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  const own = await request.get(`${API_BASE}/activity-records?limit=100`, { headers: bearer(approver, b) });
  const items = ((await own.json()) as { items: { subsidiaryId: string; activityValue: number }[] }).items;
  expect(items.map((r) => [r.subsidiaryId, r.activityValue])).toEqual([[b, 4200]]);

  // A reporter of B; B has no reviewer of its own, so its record goes to Energy's.
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const entry = (await listAllPages<UserSummaryDTO>(request, admin, '/users')).find((u) => u.email === ENTRY_EMAIL)!;
  const granted = await request.put(`${API_BASE}/users/${entry.id}/access`, {
    headers: bearer(admin),
    data: { access: [
      ...entry.access.filter((g) => g.kind !== 'central_reporter').map(({ subsidiaryId, categories, role }) => ({ subsidiaryId, categories, role })),
      { subsidiaryId: b, role: 'standard_user', categories: ['Electricity'] },
    ] },
  });
  expect(granted.status(), await granted.text()).toBe(200);
  const record = await createCommittedRecord(request, await getAccessToken(request, ENTRY_EMAIL), {
    subsidiaryId: b, membership: b, category: 'Electricity', periodValue: 'Q3', activityValue: 4300,
  });

  await page.goto('/review');
  const row = page.locator('table tbody tr', { hasText: names.b }).filter({ hasText: 'Q3 2026' });
  await row.click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(row).toHaveCount(0);
  const decided = await request.get(`${API_BASE}/activity-records/${record}`, { headers: bearer(admin) });
  expect(await decided.json()).toMatchObject({ status: 'approved', reviewedByName: 'Arda Approver' });
});

test('a hidden company stays hidden, a moved one is gone, and a tile that went stale keeps the person on the screen', async ({ page, request }) => {
  const movable = await addCompany(request, names.movable, SUB.energy);
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  await openSelection(page);
  const entry = page.getByTestId('select-company-tiles').locator('li').filter({ has: tile(page, movable) });
  await entry.locator('summary').click();
  await entry.getByRole('button', { name: enSelection.visibility.hide }).click();
  await expect(tile(page, movable)).toHaveCount(0);
  await page.reload();
  await expect(tile(page, SUB.energy)).toBeVisible();
  await expect(tile(page, movable)).toHaveCount(0);
  await page.getByRole('button', { name: enSelection.visibility.hidden }).click();
  await entry.locator('summary').click();
  await entry.getByRole('button', { name: enSelection.visibility.restore }).click();
  await page.getByRole('button', { name: enSelection.visibility.visible }).click();
  await expect(tile(page, movable)).toBeVisible();

  // Moved under TonyAI Trading, where this person holds nothing, while its tile is on screen.
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const moved = await request.post(`${API_BASE}/company-tree/move`, {
    headers: bearer(admin), data: { target: { kind: 'company', id: movable }, newParentId: SUB.trading },
  });
  expect(moved.status(), await moved.text()).toBe(200);
  await tile(page, movable).click();
  await expect(page.getByTestId('select-company-dropped')).toHaveText(enSelection.dropped);
  await expect(tile(page, movable)).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe('/select-company');
  await expect(tile(page, SUB.gas)).toBeEnabled();
});

test('a refresh in a company that has left the branch leads to the picker, and never into the assigned company', async ({ page, request }) => {
  const left = await addCompany(request, `E2E Test Co Inherited L ${run}`, SUB.energy);
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  await openSelection(page);
  await tile(page, left).click();
  await page.waitForURL((url) => url.pathname === '/subsidiaries');
  const moved = await request.post(`${API_BASE}/company-tree/move`, {
    headers: bearer(await getAccessToken(request, ADMIN_EMAIL)), data: { target: { kind: 'company', id: left }, newParentId: SUB.trading },
  });
  expect(moved.status(), await moved.text()).toBe(200);
  for (const path of ['/subsidiaries', '/review']) {
    await page.goto(path);
    await page.waitForURL((url) => url.pathname === '/select-company');
    await expect(page.getByTestId('select-company-dropped')).toHaveText(enSelection.dropped);
    await expect(tile(page, left)).toHaveCount(0);
    expect((await storedMembership(page))?.key ?? null).toBeNull();
  }
  await tile(page, SUB.energy).click();
  await page.waitForURL((url) => url.pathname === '/subsidiaries');
});

test('a company marked inactive is still selected and takes entry; a retired one does neither (D-20261230-07)', async ({ page, request }) => {
  const name = `E2E Test Co Inherited S ${run}`;
  const id = await addCompany(request, name, SUB.energy);
  const admin = bearer(await getAccessToken(request, ADMIN_EMAIL));
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });

  /** Whether the selection screen, then Data Entry with TonyAI Energy selected, offer the company. */
  const offered = async () => {
    await openSelection(page);
    await expect(tile(page, SUB.energy)).toBeEnabled();
    const selectable = await tile(page, id).count();
    await tile(page, SUB.energy).click();
    await page.waitForURL((url) => url.pathname === '/subsidiaries');
    await page.goto('/data-entry');
    const field = page.locator('div.space-y-2', { has: page.getByText('Subsidiary', { exact: true }) });
    await field.getByRole('combobox').click();
    await expect(page.getByRole('option', { name: 'TonyAI Energy (TR)', exact: true })).toBeVisible();
    const entry = await page.getByRole('option').filter({ hasText: name }).count();
    await page.keyboard.press('Escape');
    return [selectable, entry];
  };

  const inactive = await request.patch(`${API_BASE}/subsidiaries/${id}`, { headers: admin, data: { reportingStatus: 'inactive' } });
  expect(inactive.status(), await inactive.text()).toBe(200);
  expect(await offered()).toEqual([1, 1]);

  const retired = await request.post(`${API_BASE}/company-tree/retire`, { headers: admin, data: { target: { kind: 'company', id } } });
  expect(retired.status(), await retired.text()).toBe(200);
  expect(await offered()).toEqual([0, 0]);
});

test('in Turkish and by keyboard alone; masterkey and auditor see the new company too', async ({ page, request }) => {
  const below = await addCompany(request, `E2E Test Co Inherited T ${run}`, SUB.energy);
  for (const email of [ADMIN_EMAIL, AUDITOR_EMAIL]) {
    const me = await request.get(`${API_BASE}/me`, { headers: { ...bearer(await getAccessToken(request, email)), [INHERITED_COMPANIES_HEADER]: 'true' } });
    expect(((await me.json()) as AuthUser).memberships.map((m) => m.subsidiaryId)).toContain(below);
  }
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  expect((await request.patch(`${API_BASE}/me/preferences`, { headers: bearer(approver), data: { language: 'tr' } })).status()).toBe(200);
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  await openSelection(page);
  await expect(page.getByTestId('select-company-title')).toHaveText(trSelection.title);

  // Tab reaches the tile and Enter chooses it.
  await page.getByTestId('select-company-title').click();
  for (let i = 0; i < 60; i++) {
    if (await tile(page, below).evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(tile(page, below)).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.pathname === '/subsidiaries');
  expect((await storedMembership(page))?.key).toBe(below);
});
