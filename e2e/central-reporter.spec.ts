import { test, expect, request as playwrightRequest, type APIRequestContext, type Page } from '@playwright/test';
import type { SubsidiaryDTO, UserSummaryDTO } from '@tonyai/shared-types';
import { tickDeclaration } from '@tonyai/shared-types';
import enFuel from '../apps/web/messages/en/fuel.json';
import enCategories from '../apps/web/messages/en/categories.json';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import enDataEntry from '../apps/web/messages/en/dataEntry.json';
import trDataEntry from '../apps/web/messages/tr/dataEntry.json';
import enUsers from '../apps/web/messages/en/users.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  CENTRAL_REPORTER_MEMBERSHIP,
  DUAL_EMAIL,
  E2E_INVITED_PREFIX,
  E2E_YEAR,
  ENTRY_EMAIL,
  APPROVER_EMAIL,
  PASSWORD,
  SUB,
  bearer,
  getAccessToken,
  listAllPages,
  login,
  pickByFieldLabel,
  removeE2EInvitedAccounts,
  registrationInvitePath,
  acceptInvitationAsNewAccount,
  resetSeedAccess,
  selectSubsidiary,
} from './helpers';

/**
 * Central reporting after phase3 (design D7, D8; Bug Report v5 item 05, task
 * 6.6). Only a masterkey assigns, on the users screen, in a dialog of four
 * fields: the person (an account of the organisation, or an address invited
 * on the same screen), the role (Super Admin or Standard User), the
 * categories the year's inventory boundary ticks, and the companies they are
 * ticked for (all by default, narrowable). The person then has a "Central
 * reporter" tile on the company picker; under it Data Entry offers one Manual
 * entry box per category of the grant — Mobile Combustion with Bulk upload
 * as well — and only the grant's companies. A (company, category) of the
 * grant is closed for that company's own standard users, whose Data Entry
 * says a central reporter enters it. No fuel card account anywhere.
 *
 * Arranged: an open inventory boundary version for `E2E_YEAR` (the year the
 * users screen reads by default) ticking Electricity and Mobile Combustion for
 * the five seed companies, deleted as soon as the dialogs have read it.
 * `dual@` (a super_admin in Gas, a standard user in Mfg) is given the grant;
 * `entry@` (TonyAI Energy's standard user, every category) meets the closed
 * categories. `resetSeedAccess` withdraws the grant and puts every seed
 * person back; the invited super admin is removed. The disable test (design
 * D8) invites a reporter of its own and removes it. Writes no record.
 */
test.describe.configure({ mode: 'serial' });

const GRANT_CATEGORIES = ['Electricity', 'Mobile Combustion'] as const;
/** The five seed companies that hold records (the root's is declared nowhere here). */
const COMPANIES = [SUB.energy, SUB.gas, SUB.mfg, SUB.logistics, SUB.trading] as const;
const INVITED_SA = `${E2E_INVITED_PREFIX}central-reporter-sa@tonyai.local`;

/** The boundary version this file opened, deleted again (never one it found). */
let openedBoundary: string | null = null;

async function adminHeaders(request: APIRequestContext) {
  return bearer(await getAccessToken(request, ADMIN_EMAIL));
}

/**
 * An open boundary version for `E2E_YEAR` ticking the grant's two categories
 * for the five companies. An open version already there is reused (a failed
 * run's, or a developer's) and left in place afterwards; one opened here is
 * deleted by `dropBoundary`.
 */
async function openBoundary(request: APIRequestContext): Promise<void> {
  const headers = await adminHeaders(request);
  const listed = await request.get(`${API_BASE}/inventory-boundaries?reportingYear=${E2E_YEAR}`, { headers });
  expect(listed.ok(), await listed.text()).toBe(true);
  const open = ((await listed.json()) as Array<{ id: string; frozenAt: string | null }>).find((v) => v.frozenAt === null);
  let id = open?.id ?? null;
  if (id === null) {
    const created = await request.post(`${API_BASE}/inventory-boundaries`, { headers, data: { reportingYear: E2E_YEAR } });
    expect(created.ok(), await created.text()).toBe(true);
    id = ((await created.json()) as { id: string }).id;
    openedBoundary = id;
  }
  for (const subsidiaryId of COMPANIES) {
    const put = await request.put(`${API_BASE}/inventory-boundaries/${id}/subsidiaries/${subsidiaryId}`, {
      headers,
      data: {
        firstMonth: 1, lastMonth: 12, sites: [], sources: [],
        attribution: GRANT_CATEGORIES.map((category) => ({ category, level: 'company', reportingPeriod: 'annual' })),
        applicability: GRANT_CATEGORIES.map((category) => ({ locationId: null, category, applicability: 'included' })),
      },
    });
    expect(put.ok(), `${subsidiaryId}: ${await put.text()}`).toBe(true);
  }
}

async function dropBoundary(request: APIRequestContext): Promise<void> {
  if (openedBoundary === null) return;
  const res = await request.delete(`${API_BASE}/inventory-boundaries/${openedBoundary}`, { headers: await adminHeaders(request) });
  expect([204, 404]).toContain(res.status());
  openedBoundary = null;
}

async function restore() {
  const api = await playwrightRequest.newContext();
  try {
    await dropBoundary(api);
    await removeE2EInvitedAccounts(api);
    await resetSeedAccess(api);
  } finally {
    await api.dispose();
  }
}
test.beforeAll(restore);
test.afterAll(restore);

async function users(request: APIRequestContext): Promise<UserSummaryDTO[]> {
  return listAllPages<UserSummaryDTO>(request, await getAccessToken(request, ADMIN_EMAIL), '/users');
}
async function companies(request: APIRequestContext): Promise<SubsidiaryDTO[]> {
  const res = await request.get(`${API_BASE}/subsidiaries`, { headers: await adminHeaders(request) });
  return res.json();
}

/** The grant rows of a person, as `GET /users` states them. */
function grantRows(user: UserSummaryDTO) {
  return (user.access as Array<{ subsidiaryId: string; categories: string[]; kind?: string; role?: string }>).filter((g) => g.kind === 'central_reporter');
}

/** Ticks a checkbox of the dialog by the label beside it. */
async function tick(scope: ReturnType<Page['getByTestId']>, label: string) {
  await scope.locator('label', { hasText: label }).getByRole('checkbox').click();
}

test('a masterkey assigns a standard user two categories for five companies in the four-field dialog; the person works under a Central reporter tile', async ({ page, request }) => {
  test.setTimeout(150_000);
  const subs = await companies(request);
  const legal = (id: string) => subs.find((s) => s.id === id)!.legalName;
  const dual = (await users(request)).find((u) => u.email === DUAL_EMAIL)!;
  expect(grantRows(dual)).toEqual([]);

  await openBoundary(request);
  try {
    await login(page, ADMIN_EMAIL);
    await page.goto('/users');
    await page.getByTestId('assign-central-reporter').click();
    const dialog = page.getByTestId('central-reporter-dialog');
    await expect(dialog.getByRole('heading', { name: enUsers.grantDialog.title })).toBeVisible();

    // 1. The person: an existing user (or an invitation, the other tab).
    await expect(dialog.getByTestId('grant-person-existing')).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByTestId('grant-person-invite')).toBeVisible();
    await dialog.getByTestId('grant-person-select').click();
    // Never a masterkey or an auditor: their organisation-wide role takes no grant.
    await expect(page.getByRole('option', { name: `· ${ADMIN_EMAIL}` })).toHaveCount(0);
    await page.getByRole('option', { name: `${dual.fullName} · ${DUAL_EMAIL}` }).click();

    // 2. The role.
    await dialog.getByTestId('grant-role').click();
    await expect(page.getByRole('option')).toHaveText([enUsers.roles.super_admin, enUsers.roles.standard_user]);
    await page.getByRole('option', { name: enUsers.roles.standard_user, exact: true }).click();

    // 3. The categories the boundary ticks: both offered; nothing ticked yet, so no company yet.
    const categories = dialog.getByTestId('grant-categories');
    for (const c of GRANT_CATEGORIES) await expect(categories.locator('label', { hasText: enCategories[c] })).toBeVisible();
    await expect(dialog.getByTestId('grant-block')).toHaveText(enUsers.grantDialog.block.categories);
    for (const c of GRANT_CATEGORIES) await tick(categories, enCategories[c]);

    // 4. The companies they are ticked for: all five, all selected by default.
    const offered = dialog.getByTestId('grant-companies');
    for (const id of COMPANIES) await expect(offered.locator('label', { hasText: legal(id) })).toBeVisible();
    await expect(dialog.getByTestId('grant-companies-count')).toHaveText(enUsers.picker.selectedCount.replace('{count}', '5').replace('{total}', '5'));
    // Narrowable: one unticked and ticked again.
    await tick(offered, legal(SUB.trading));
    await expect(dialog.getByTestId('grant-companies-count')).toHaveText(enUsers.picker.selectedCount.replace('{count}', '4').replace('{total}', '5'));
    await tick(offered, legal(SUB.trading));

    // No fuel card account anywhere (item 05).
    await expect(dialog.getByText(/fuel card/i)).toHaveCount(0);
    await dialog.getByRole('button', { name: enUsers.grantDialog.submit }).click();
    await expect(page.getByText(enUsers.grantDialog.saved)).toBeVisible();
    await expect(page.locator('tbody tr', { hasText: DUAL_EMAIL }).getByTestId('user-access-grant')).toBeVisible();
  } finally {
    await dropBoundary(request);
  }

  // Stored: one row per company, the two categories, the role named.
  const stored = grantRows((await users(request)).find((u) => u.email === DUAL_EMAIL)!);
  expect(stored.map((g) => g.subsidiaryId).sort()).toEqual([...COMPANIES].sort());
  for (const g of stored) {
    expect([...g.categories].sort()).toEqual([...GRANT_CATEGORIES].sort());
    expect(g.role).toBe('standard_user');
  }

  // The person signs in: a third tile, "Central reporter".
  await page.getByTestId('sign-out').click();
  await page.waitForURL('**/login');
  await page.locator('#email').fill(DUAL_EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#password').press('Enter');
  await page.waitForURL((url) => url.pathname === '/select-company');
  await expect(page.getByTestId('select-company-tiles').getByRole('button')).toHaveCount(3);
  const reporterTile = page.getByTestId(`membership-tile-${CENTRAL_REPORTER_MEMBERSHIP}`);
  await expect(reporterTile.getByTestId('membership-tile-name')).toHaveText(enCompanySelection.centralReporter);
  await expect(reporterTile.getByTestId('membership-tile-reporter')).toBeVisible();
  await expect(reporterTile.getByTestId('membership-tile-role')).toHaveText(enUsers.roles.standard_user);
  // The central reporter tile opens data entry itself (PR2, task 4.1).
  await reporterTile.click();
  await page.waitForURL((url) => url.pathname === '/data-entry');

  // Data Entry: the common form (item 27). The Category field offers the
  // grant's categories; Mobile Combustion offers Bulk upload beside Manual
  // entry, and Electricity manual entry alone.
  await expect(page.getByTestId('central-reporter-entry')).toHaveCount(0);
  expect(await categoryOptions(page)).toEqual(GRANT_CATEGORIES.map((c) => enCategories[c]).sort());
  for (const c of GRANT_CATEGORIES) {
    await pickByFieldLabel(page, enDataEntry.category, enCategories[c]);
    await expect(page.getByTestId('entry-mode-bulk')).toHaveCount(c === 'Mobile Combustion' ? 1 : 0);
    if (c === 'Mobile Combustion') await expect(page.getByTestId('entry-mode-manual')).toContainText(enDataEntry.entryMode.manual);
  }
  // The entities are the grant's companies alone.
  await page.locator('div.space-y-2', { has: page.getByText(enDataEntry.subsidiary, { exact: true }) }).getByRole('combobox').click();
  await expect(page.getByRole('option')).toHaveCount(5);
  expect((await page.getByRole('option').allTextContents()).sort()).toEqual(
    ['TonyAI Energy (TR)', 'TonyAI Gas (UK)', 'TonyAI Logistics (TR)', 'TonyAI Mfg (EU)', 'TonyAI Trading (UK)'].sort(),
  );
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  // Bulk upload opens on Mobile Combustion; Electricity is manual entry alone.
  await pickByFieldLabel(page, enDataEntry.category, enCategories['Mobile Combustion']);
  await page.getByTestId('entry-mode-bulk').click();
  await expect(page.getByTestId('bulk-upload-box')).toBeVisible();
  await pickByFieldLabel(page, enDataEntry.category, enCategories.Electricity);
  await expect(page.getByTestId('entry-mode')).toHaveCount(0);
  await expect(page.getByTestId('bulk-upload-box')).toHaveCount(0);
  // The grant gives entry and nothing more, whatever role it names.
  const token = await getAccessToken(request, DUAL_EMAIL);
  const me = await (await request.get(`${API_BASE}/me`, { headers: bearer(token, CENTRAL_REPORTER_MEMBERSHIP) })).json();
  expect(me).toMatchObject({ role: 'standard_user', selectedMembership: CENTRAL_REPORTER_MEMBERSHIP });
  expect([...me.accessibleSubsidiaryIds].sort()).toEqual([...COMPANIES].sort());
});

test("a company's own standard user finds the grant's categories closed, with the notice; the API refuses them", async ({ page, request }) => {
  // The grant of the test before: Electricity and Mobile Combustion at TonyAI Energy among others.
  const dual = (await users(request)).find((u) => u.email === DUAL_EMAIL)!;
  expect(grantRows(dual).map((g) => g.subsidiaryId)).toContain(SUB.energy);

  await login(page, ENTRY_EMAIL, { membership: SUB.energy });
  await page.goto('/data-entry');
  await selectSubsidiary(page, 'TonyAI Energy (TR)');
  // Electricity, the form's first category, is the central reporter's here: no form, the notice.
  const closed = page.getByTestId('category-closed');
  await expect(closed).toHaveText(enDataEntry.categoryGate.closed);
  // The picker offers the other categories, never the two closed ones.
  await pickByFieldLabel(page, enDataEntry.category, enCategories.Water);
  await expect(closed).toHaveCount(0);
  await page.locator('div.space-y-2', { has: page.getByText(enDataEntry.category, { exact: true }) }).getByRole('combobox').click();
  await expect(page.getByRole('option', { name: enCategories.Water, exact: true })).toBeVisible();
  for (const c of GRANT_CATEGORIES) await expect(page.getByRole('option', { name: enCategories[c], exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // The Turkish words are the bug report's.
  expect(trDataEntry.categoryGate.closed).toBe('Bu kategori merkezi raportör tarafından giriliyor');

  // The API refuses an entry in a closed category, and still takes another.
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const refused = await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token, SUB.energy),
    data: {
      subsidiaryId: SUB.energy, locationId: null, reportingYear: E2E_YEAR, reportingPeriod: 'quarterly', periodValue: 'Q4',
      category: 'Electricity', activityValue: 10, activityUnit: 'kWh', varianceReason: null, input: null,
    },
  });
  expect(refused.status()).toBe(403);
  expect(((await refused.json()) as { code: string }).code).toBe('category_entered_by_central_reporter');
  // The company's super_admin is not a standard user: nothing is closed for it.
  const superAdmin = await (await request.get(`${API_BASE}/me`, { headers: bearer(await getAccessToken(request, APPROVER_EMAIL), SUB.energy) })).json();
  expect(superAdmin).toMatchObject({ role: 'super_admin', closedCategories: [] });
  // And `entry@`'s own /me names what is closed for it, and offers neither.
  const own = await (await request.get(`${API_BASE}/me`, { headers: bearer(token, SUB.energy) })).json();
  expect(own.closedCategories).toEqual([{ subsidiaryId: SUB.energy, categories: [...GRANT_CATEGORIES] }]);
  for (const c of GRANT_CATEGORIES) expect(own.access[0].categories).not.toContain(c);
});

test('the same grant can be given to a super admin, invited by email on the same dialog', async ({ page, request }) => {
  await openBoundary(request);
  try {
    await login(page, ADMIN_EMAIL);
    await page.goto('/users');
    await page.getByTestId('assign-central-reporter').click();
    const dialog = page.getByTestId('central-reporter-dialog');
    await dialog.getByTestId('grant-person-invite').click();
    await dialog.getByLabel(enUsers.inviteDialog.email, { exact: true }).fill(INVITED_SA);
    await dialog.getByLabel(enUsers.inviteDialog.name, { exact: true }).fill('E2E Central Reporter SA');
    await expect(dialog.getByText(enUsers.grantDialog.inviteHelp)).toBeVisible();
    await dialog.getByTestId('grant-role').click();
    await page.getByRole('option', { name: enUsers.roles.super_admin, exact: true }).click();
    for (const category of GRANT_CATEGORIES) await tick(dialog.getByTestId('grant-categories'), enCategories[category]);
    await expect(dialog.getByTestId('grant-companies-count')).toHaveText(enUsers.picker.selectedCount.replace('{count}', '5').replace('{total}', '5'));
    await dialog.getByRole('button', { name: enUsers.grantDialog.submitInvite }).click();
    await expect(page.getByText(enUsers.grantDialog.saved)).toBeVisible();
  } finally {
    await dropBoundary(request);
  }
  const invited = (await users(request)).find((u) => u.email === INVITED_SA);
  expect(invited, 'the invitation made the account').toBeDefined();
  const rows = grantRows(invited!);
  expect(rows.map((g) => g.subsidiaryId).sort()).toEqual([...COMPANIES].sort());
  for (const g of rows) {
    expect([...g.categories].sort()).toEqual([...GRANT_CATEGORIES].sort());
    expect(g.role).toBe('super_admin');
  }
  await page.getByTestId('sign-out').click();
  await page.waitForURL('**/login');
  // PR2: the email's link is `/invitation#token=…`; Continue signs the new
  // account in and leads to choosing a password.
  await acceptInvitationAsNewAccount(page, (await registrationInvitePath(request, INVITED_SA)).path, PASSWORD);
  await page.waitForURL(url => url.pathname === '/');
  await page.goto('/data-entry');
  // The common form (item 27): the grant's two categories, Bulk upload on Mobile Combustion alone.
  await expect(page.getByTestId('central-reporter-entry')).toHaveCount(0);
  expect(await categoryOptions(page)).toEqual(GRANT_CATEGORIES.map((c) => enCategories[c]).sort());
  await pickByFieldLabel(page, enDataEntry.category, enCategories.Electricity);
  await expect(page.getByTestId('entry-mode')).toHaveCount(0);
  await pickByFieldLabel(page, enDataEntry.category, enCategories['Mobile Combustion']);
  await expect(page.getByTestId('entry-mode-bulk')).toHaveCount(1);
  await expect(page.getByTestId('entry-mode').getByText(/fuel card account/i)).toHaveCount(0);
  const session = await getAccessToken(request, INVITED_SA);
  const me = await request.get(`${API_BASE}/me`, { headers: bearer(session, CENTRAL_REPORTER_MEMBERSHIP) });
  expect(await me.json()).toMatchObject({ role: 'standard_user', selectedMembership: CENTRAL_REPORTER_MEMBERSHIP });

});

/** The categories the Data Entry Category field offers, sorted; the list is closed again. */
async function categoryOptions(page: Page): Promise<string[]> {
  await page.locator('div.space-y-2', { has: page.getByText(enDataEntry.category, { exact: true }) }).getByRole('combobox').click();
  await expect(page.getByRole('option').first()).toBeVisible();
  const names = (await page.getByRole('option').allTextContents()).map((t) => t.trim()).sort();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  return names;
}

/** A save that takes access away is asked first (PR2, task 2.3): confirm it. */
async function confirmWithdrawal(page: Page) {
  const confirm = page.getByTestId('withdraw-confirm');
  await expect(confirm).toContainText(enUsers.withdrawConfirm.title);
  await confirm.getByRole('button', { name: enUsers.withdrawConfirm.confirm, exact: true }).click();
  await expect(confirm).toHaveCount(0);
}

test('an existing grant is reviewed after a declaration changes and can be withdrawn without a boundary', async ({ page, request, browser }) => {
  const target = (await users(request)).find(u => u.email === DUAL_EMAIL)!;
  const ordinary = target.access.filter(row => row.kind === 'assigned');
  const dialog = page.getByTestId('central-reporter-dialog');
  async function reopen() {
    await page.getByTestId('assign-central-reporter').click();
    await dialog.getByTestId('grant-person-select').click();
    await page.getByRole('option', { name: `${target.fullName} · ${DUAL_EMAIL}` }).click();
  }
  await openBoundary(request);
  try {
    await login(page, ADMIN_EMAIL);
    await page.goto('/users');
    await reopen();
    await dialog.getByTestId('grant-person-invite').click();
    await expect(dialog.getByTestId('grant-withdraw-note')).toHaveCount(0);
    await expect(dialog.getByTestId('grant-categories').getByRole('checkbox', { checked: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: enUsers.grantDialog.cancel }).click();
    expect(grantRows((await users(request)).find(u => u.id === target.id)!)).toEqual(grantRows(target));
    await reopen();
    const headers = await adminHeaders(request);
    const versions = await (await request.get(`${API_BASE}/inventory-boundaries?reportingYear=${E2E_YEAR}`, { headers })).json();
    const open = versions.find((v: { frozenAt: string | null }) => v.frozenAt === null);
    const change = await request.put(`${API_BASE}/inventory-boundaries/${open.id}/subsidiaries/${SUB.gas}`, {
      headers, data: { firstMonth: 1, lastMonth: 12, sites: [], sources: [],
        attribution: [{ category: 'Mobile Combustion', level: 'company', reportingPeriod: 'annual' }],
        applicability: [{ locationId: null, category: 'Mobile Combustion', applicability: 'included' }] },
    });
    expect(change.ok()).toBe(true);
    const grantUrl = `**/users/${target.id}/central-reporter-grant`;
    let release!: () => void;
    const delay = new Promise<void>(resolve => { release = resolve; });
    await page.route(grantUrl, async route => { await delay; await route.continue(); });
    await dialog.getByRole('button', { name: enUsers.grantDialog.submit, exact: true }).click();
    try {
      await expect(dialog.getByTestId('grant-person-invite')).toBeDisabled();
      await expect(dialog.getByRole('button', { name: enUsers.grantDialog.cancel })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
    } finally { release(); }
    await expect(dialog.getByTestId('grant-refusal')).toBeVisible();
    await page.unroute(grantUrl);
    expect(grantRows((await users(request)).find(u => u.id === target.id)!)).toEqual(grantRows(target));
    await dialog.getByRole('button', { name: enUsers.grantDialog.submit, exact: true }).click();
    // The reviewed offer drops pairs, so the save is confirmed first (PR2, task 2.3).
    await confirmWithdrawal(page);
    await expect(dialog).toHaveCount(0);
    expect(grantRows((await users(request)).find(u => u.id === target.id)!).find(row => row.subsidiaryId === SUB.gas)?.categories).toEqual(['Mobile Combustion']);
    const reporterPage = await browser.newPage();
    try {
      await login(reporterPage, DUAL_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
      await reporterPage.goto('/data-entry');
      // PR2 (task 4.1): the company select lists every company of the grant,
      // and the categories follow the company chosen — TonyAI Gas now grants
      // Mobile Combustion alone, so its Category field offers no Electricity.
      await selectSubsidiary(reporterPage, 'TonyAI Gas (UK)');
      expect(await categoryOptions(reporterPage)).toEqual([enCategories['Mobile Combustion']]);
      await selectSubsidiary(reporterPage, 'TonyAI Mfg (EU)');
      await pickByFieldLabel(reporterPage, enDataEntry.category, enCategories.Electricity);
      const company = reporterPage.locator('div.space-y-2', { has: reporterPage.getByText(enDataEntry.subsidiary, { exact: true }) }).getByRole('combobox');
      await expect(company).toContainText('TonyAI Mfg (EU)');
      const location = reporterPage.locator('div.space-y-2', { has: reporterPage.getByText(enDataEntry.location, { exact: true }) }).getByRole('combobox');
      await location.click();
      await expect(reporterPage.getByRole('option', { name: /London Distribution/ })).toHaveCount(0);
      await reporterPage.getByRole('option', { name: /Munich Factory/ }).click();
      await expect(location).toContainText('Munich Factory');
      await pickByFieldLabel(reporterPage, enDataEntry.category, enCategories['Mobile Combustion']);
      await selectSubsidiary(reporterPage, 'TonyAI Gas (UK)');
      await location.click();
      await reporterPage.getByRole('option', { name: /London Distribution/ }).click();
      await expect(location).toContainText('London Distribution');
    } finally { await reporterPage.close(); }
    await page.route('**/inventory-boundaries?reportingYear=*', route => route.fulfill({ json: [] }));
    await reopen();
    await dialog.getByRole('button', { name: enUsers.grantDialog.withdraw, exact: true }).click();
    await confirmWithdrawal(page);
    await expect(dialog).toHaveCount(0);
    const withdrawn = (await users(request)).find(u => u.id === target.id)!;
    expect(grantRows(withdrawn)).toEqual([]);
    expect(withdrawn.access.filter(row => row.kind === 'assigned')).toEqual(ordinary);
  } finally { await dropBoundary(request); }
});

test('disabling a central reporter withdraws the grant: the company\'s standard user finds nothing closed, and enabling does not restore it', async ({ request }) => {
  // phase3-follow-ups-group-a, design D8 (task 8.5). A reporter this test
  // invites (no password ever set: disabling a seed person would rotate its
  // password away, and enabling does not give it back) is granted Natural Gas
  // and Water at TonyAI Energy, where `entry@` (every category) is the
  // company's standard user. The invited account is removed in `finally`, and
  // by the file's `afterAll`.
  const reporterEmail = `${E2E_INVITED_PREFIX}central-reporter-disabled@tonyai.local`;
  const reportedCategories = [...GRANT_CATEGORIES];
  /** `entry@`'s /me under TonyAI Energy: what is closed for it there, and what it may enter. */
  const entryAtEnergy = async () => {
    const res = await request.get(`${API_BASE}/me`, { headers: bearer(entry, SUB.energy) });
    expect(res.status()).toBe(200);
    const me = (await res.json()) as { closedCategories: Array<{ subsidiaryId: string; categories: string[] }>; access: Array<{ subsidiaryId: string; categories: string[] }> };
    return {
      closed: me.closedCategories.filter((c) => c.subsidiaryId === SUB.energy).flatMap((c) => c.categories).sort(),
      open: me.access.find((a) => a.subsidiaryId === SUB.energy)?.categories ?? [],
    };
  };
  const reporterRow = async () => (await users(request)).find((u) => u.email === reporterEmail);

  // From the seed's access, whatever the tests before left: no grant names TonyAI Energy.
  await removeE2EInvitedAccounts(request);
  await resetSeedAccess(request);
  // Tokens taken after the reset, so no access write it made can have ended their sessions.
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const entry = await getAccessToken(request, ENTRY_EMAIL);
  expect((await entryAtEnergy()).closed).toEqual([]);

  try {
    const invited = await request.post(`${API_BASE}/users/invitations`, {
      headers: bearer(admin),
      data: { email: reporterEmail, fullName: 'E2E Disabled Central Reporter', role: 'standard_user', language: 'en' },
    });
    expect(invited.status(), await invited.text()).toBe(201);
    const reporterId = ((await invited.json()) as UserSummaryDTO).id;
    await openBoundary(request);
    const rows = [{ subsidiaryId: SUB.energy, categories: reportedCategories }];
    const granted = await request.put(`${API_BASE}/users/${reporterId}/central-reporter-grant`, {
      headers: bearer(admin),
      data: { role: 'standard_user', subsidiaryIds: [SUB.energy], categories: reportedCategories,
        preview: { reportingYear: E2E_YEAR, eligibleRows: rows, selectedRows: rows } },
    });
    expect(granted.status(), await granted.text()).toBe(200);
    // The grant closes both for Energy's own standard user.
    const before = await entryAtEnergy();
    expect(before.closed).toEqual(reportedCategories);
    for (const c of reportedCategories) expect(before.open).not.toContain(c);

    // The masterkey disables the reporter: the grant goes in the same step.
    const disabled = await request.post(`${API_BASE}/users/${reporterId}/disable`, { headers: bearer(admin) });
    expect(disabled.status(), await disabled.text()).toBe(200);
    expect(((await disabled.json()) as UserSummaryDTO).status).toBe('disabled');
    expect(grantRows((await reporterRow())!)).toEqual([]);
    const after = await entryAtEnergy();
    expect(after.closed).toEqual([]);
    for (const c of reportedCategories) expect(after.open).toContain(c);

    // Enabling gives the account back, not the grant.
    const enabled = await request.post(`${API_BASE}/users/${reporterId}/enable`, { headers: bearer(admin) });
    expect(enabled.status(), await enabled.text()).toBe(200);
    expect(((await enabled.json()) as UserSummaryDTO).status).not.toBe('disabled');
    expect(grantRows((await reporterRow())!)).toEqual([]);
    expect((await entryAtEnergy()).closed).toEqual([]);
  } finally {
    await removeE2EInvitedAccounts(request);
  }
});

test('only a masterkey assigns: a super admin is not offered the dialog and is refused by the API', async ({ page, request }) => {
  const dual = (await users(request)).find((u) => u.email === DUAL_EMAIL)!;
  // dual@ under its super_admin role in TonyAI Gas.
  await login(page, DUAL_EMAIL, { membership: SUB.gas });
  await page.goto('/users');
  await expect(page.getByTestId('assign-central-reporter')).toHaveCount(0);
  const token = await getAccessToken(request, DUAL_EMAIL);
  const refused = await request.put(`${API_BASE}/users/${dual.id}/central-reporter-grant`, {
    headers: bearer(token, SUB.gas),
    data: { role: 'standard_user', subsidiaryIds: [SUB.gas], categories: ['Mobile Combustion'] },
  });
  expect(refused.status()).toBe(403);
});

test('fuel usages follow the selected company\'s granted categories; switching company clears the previous site', async ({ page, request }) => {
  const headers = await adminHeaders(request);
  const reportingYear = E2E_YEAR + 1;
  const created = await request.post(`${API_BASE}/inventory-boundaries`, { headers, data: { reportingYear } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = await created.json();
  openedBoundary = id;
  try {
    const rows = [
      { subsidiaryId: SUB.energy, categories: ['Mobile Combustion'] },
      { subsidiaryId: SUB.logistics, categories: ['Fuel'] },
    ] as const;
    for (const row of rows) {
      const declared = await request.put(`${API_BASE}/inventory-boundaries/${id}/subsidiaries/${row.subsidiaryId}`, {
        headers, data: tickDeclaration(row.categories),
      });
      expect(declared.ok(), await declared.text()).toBe(true);
    }
    const dual = (await users(request)).find(user => user.email === DUAL_EMAIL)!;
    const granted = await request.put(`${API_BASE}/users/${dual.id}/central-reporter-grant`, {
      headers, data: { role: 'standard_user', subsidiaryIds: [SUB.energy, SUB.logistics], categories: ['Mobile Combustion', 'Fuel'],
        preview: { reportingYear, eligibleRows: rows, selectedRows: rows } },
    });
    expect(granted.ok(), await granted.text()).toBe(true);
    await login(page, DUAL_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
    await page.goto('/data-entry');
    // PR2 (task 4.1): the categories follow the selected company; Mobile Combustion is TonyAI Energy's.
    await selectSubsidiary(page, 'TonyAI Energy (TR)');
    await pickByFieldLabel(page, enDataEntry.category, enCategories['Mobile Combustion']);
    const field = (label: string) => page.locator('div.space-y-2', { has: page.getByText(label, { exact: true }) }).getByRole('combobox');
    await expect(field(enDataEntry.subsidiary)).toHaveText('TonyAI Energy (TR)');
    await field(enDataEntry.location).click();
    await page.getByRole('option', { name: 'Istanbul HQ (TR)', exact: true }).click();
    await page.getByTestId('fuel-pair-fuel').click();
    await page.getByRole('option', { name: enFuel.fuels.diesel, exact: true }).click();
    // PR2 (spec central-reporting "Two categories"): the categories follow the
    // selected company — TonyAI Energy holds Mobile Combustion only, so no
    // stationary (Fuel) usage is offered there.
    await page.getByTestId('fuel-pair-usage').click();
    await expect(page.getByRole('option', { name: enFuel.usages.on_road, exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: enFuel.usages.stationary, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    // TonyAI Logistics holds Fuel only: choosing it clears Energy's site, and
    // its own category's form replaces the mobile-combustion pair.
    await field(enDataEntry.subsidiary).click();
    await page.getByRole('option', { name: 'TonyAI Logistics (TR)', exact: true }).click();
    await expect(field(enDataEntry.subsidiary)).toHaveText('TonyAI Logistics (TR)');
    await expect(field(enDataEntry.location)).toHaveText(enDataEntry.wholeCompany);
    await expect(page.getByTestId('fuel-pair-usage')).toHaveCount(0);
  } finally {
    await dropBoundary(request);
  }
});
