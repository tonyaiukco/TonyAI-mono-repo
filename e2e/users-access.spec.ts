import { test, expect, request as playwrightRequest, type APIRequestContext, type Page } from '@playwright/test';
import enUsers from '../apps/web/messages/en/users.json';
import trUsers from '../apps/web/messages/tr/users.json';
import enCategories from '../apps/web/messages/en/categories.json';
import { holdsRecords, type SubsidiaryDTO, type UserSummaryDTO } from '@tonyai/shared-types';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  CENTRAL_REPORTER_MEMBERSHIP,
  DUAL_EMAIL,
  ENTRY_EMAIL,
  PASSWORD,
  REPORTER_EMAIL,
  SEED_APPROVER_GRANTS,
  SEED_ENTRY_ACCESS,
  SEED_ENTRY_GRANT,
  SEED_ENTRY_MAIN,
  SUB,
  VIEWER_EMAIL,
  bearer,
  getAccessToken,
  listAllPages,
  login,
  pickByFieldLabel,
  resetSeedAccess,
  switchUser,
} from './helpers';

/**
 * User Management with roles held per company (phase3 design D1, D5; Bug
 * Report v5 items 01 and 02; inc26-roles-approval-chain before it): the list
 * states each person's role in each company; the access editor sets, per
 * company, the role (a masterkey) and a standard user's categories (a
 * masterkey, or the company's super admin); a masterkey invites every role.
 *
 * Item 01, an invitation to an address already in the organisation:
 *  - another company → the role is added: no error, no new account, and the
 *    person meets two tiles at the next sign-in;
 *  - the same company, another role → the dialog asks whether to replace the
 *    role held there; confirmed, the person holds that one role there;
 *  - the same company and role → "already", and nothing is written.
 *
 * No account is created: the seed's people are changed and put back to their
 * SEED values before and after every test (roles, company roles and grants of
 * `approver@`, `entry@`, `dual@` and `reporter@`, and the two administrators'
 * languages, through the API) — and globalSetup does the same, so a run
 * killed mid-test is repaired before the next run's other specs. Copy is read
 * from the catalogues.
 */

type Copy = typeof enUsers;

async function withApi<T>(fn: (api: APIRequestContext, token: string) => Promise<T>): Promise<T> {
  // Its own request context, so a timed-out test still restores the seed.
  const api = await playwrightRequest.newContext();
  try {
    return await fn(api, await getAccessToken(api, ADMIN_EMAIL));
  } finally {
    await api.dispose();
  }
}

async function setLanguage(email: string, language: 'tr' | 'en') {
  const api = await playwrightRequest.newContext();
  try {
    const token = await getAccessToken(api, email);
    const res = await api.patch(`${API_BASE}/me/preferences`, { headers: bearer(token), data: { language } });
    if (res.status() !== 200) throw new Error(`language ${language}: ${res.status()}`);
  } finally {
    await api.dispose();
  }
}

async function everyone(): Promise<UserSummaryDTO[]> {
  return withApi((api, token) => listAllPages<UserSummaryDTO>(api, token, '/users'));
}

async function seedUser(email: string): Promise<UserSummaryDTO> {
  const user = (await everyone()).find((u) => u.email === email);
  if (!user) throw new Error(`seed user ${email} not found`);
  return user;
}

/** The companies the pickers list: those that can hold a role — never a sector group or an associate (inc26-group-tree). */
async function subsidiaries(): Promise<SubsidiaryDTO[]> {
  return withApi(async (api, token) => {
    const res = await api.get(`${API_BASE}/subsidiaries`, { headers: bearer(token) });
    expect(res.ok()).toBe(true);
    return ((await res.json()) as SubsidiaryDTO[]).filter((s) => holdsRecords(s));
  });
}

/** The seed's state for everything this file changes: roles, company roles and grants, the two administrators' languages. */
async function restoreSeed() {
  await setLanguage(ADMIN_EMAIL, 'en');
  await setLanguage(APPROVER_EMAIL, 'en');
  const api = await playwrightRequest.newContext();
  try {
    await resetSeedAccess(api);
  } finally {
    await api.dispose();
  }
}

function fill(template: string, values: Record<string, string | number>): string {
  return Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), template);
}

function rowOf(page: Page, email: string) {
  return page.locator('tbody tr', { hasText: email });
}

async function openUsers(page: Page, copy: Copy, visibleEmail = APPROVER_EMAIL) {
  await page.goto('/users');
  await expect(page.getByRole('heading', { name: copy.title })).toBeVisible();
  await expect(rowOf(page, visibleEmail)).toBeVisible();
}

/** A person's company role rows (not the central reporter grant), as comparable values. */
type Row = { subsidiaryId: string; categories: string[]; kind?: string; role?: string };
const companyRows = (user: UserSummaryDTO) =>
  (user.access as Row[])
    .filter((g) => g.kind !== 'central_reporter')
    .map((g) => ({ subsidiaryId: g.subsidiaryId, role: g.role, categories: [...g.categories].sort() }))
    .sort((a, b) => a.subsidiaryId.localeCompare(b.subsidiaryId));

const sortedNames = (subs: SubsidiaryDTO[], ids: readonly string[], locale: string) =>
  ids.map((id) => subs.find((s) => s.id === id)!.legalName).sort((a, b) => a.localeCompare(b, locale, { sensitivity: 'base' }));

// Hooks, not a test's `finally`: a hook still runs, with its own timeout, after a test times out.
test.beforeEach(restoreSeed);
test.afterEach(restoreSeed);

test("the list states each person's roles by company; a masterkey adds a company and sets its role from the row", async ({ page }) => {
  const approver = await seedUser(APPROVER_EMAIL);
  const subs = await subsidiaries();
  const legal = (id: string) => subs.find((s) => s.id === id)!.legalName;
  expect(approver.access.map((g) => g.subsidiaryId).sort()).toEqual([...SEED_APPROVER_GRANTS].sort());

  await login(page, ADMIN_EMAIL);
  await openUsers(page, enUsers);

  // Five companies, each with its role: three lines in name order, then "+2 more".
  const row = rowOf(page, APPROVER_EMAIL);
  const five = sortedNames(subs, SEED_APPROVER_GRANTS, 'en');
  await expect(row.getByTestId('user-access-names')).toHaveText(five.slice(0, 3).join(', '));
  const lines = row.getByTestId('user-company-role');
  await expect(lines).toHaveCount(3);
  for (let i = 0; i < 3; i += 1) {
    await expect(lines.nth(i)).toContainText(five[i]!);
    await expect(lines.nth(i)).toContainText(enUsers.roles.super_admin);
  }
  await expect(row).toContainText(fill(enUsers.accessMore, { count: SEED_APPROVER_GRANTS.length - 3 }));
  await expect(row.getByTestId('user-roles')).toHaveText(enUsers.roles.super_admin);

  // Two roles in two companies (item 01): each company with its own role; the Role column names both.
  const dualRow = rowOf(page, DUAL_EMAIL);
  await expect(dualRow.getByTestId('user-roles')).toHaveText(`${enUsers.roles.super_admin}, ${enUsers.roles.standard_user}`);
  const gasLine = dualRow.getByTestId('user-company-role').filter({ hasText: legal(SUB.gas) });
  const mfgLine = dualRow.getByTestId('user-company-role').filter({ hasText: legal(SUB.mfg) });
  await expect(gasLine).toContainText(enUsers.roles.super_admin);
  await expect(gasLine).not.toContainText(enCategories.Electricity);
  await expect(mfgLine).toContainText(enUsers.roles.standard_user);
  await expect(mfgLine).toContainText(enCategories.Electricity);

  // A standard user's row: its company with its role, and its central reporter grant stated apart.
  const entryRow = rowOf(page, ENTRY_EMAIL);
  await expect(entryRow.getByTestId('user-company-role')).toHaveCount(1);
  await expect(entryRow.getByTestId('user-company-role')).toContainText(legal(SEED_ENTRY_MAIN));
  await expect(entryRow.getByTestId('user-company-role')).toContainText(enUsers.roles.standard_user);
  await expect(entryRow.getByTestId('user-access-grant')).toContainText(legal(SEED_ENTRY_GRANT));
  // A grant-only person: no company line, the grant alone.
  const reporterRow = rowOf(page, REPORTER_EMAIL);
  await expect(reporterRow.getByTestId('user-company-role')).toHaveCount(0);
  await expect(reporterRow.getByTestId('user-access-grant')).toContainText(legal(SUB.gas));

  // An auditor row has no access button and reads the whole parent company.
  const auditorRow = rowOf(page, AUDITOR_EMAIL);
  await expect(auditorRow).toContainText(enUsers.wholeOrganisation);
  await expect(auditorRow.getByTestId('user-roles')).toHaveText(enUsers.roles.auditor);
  await expect(auditorRow.getByRole('button', { name: enUsers.actions.editAccess })).toHaveCount(0);

  // The access editor: one row per company, each with its role.
  await row.getByRole('button', { name: fill(enUsers.actions.editAccessFor, { name: approver.fullName }) }).click();
  const dialog = page.getByRole('dialog', { name: fill(enUsers.accessDialog.title, { name: approver.fullName }) });
  await expect(dialog.getByText(enUsers.accessDialog.description)).toBeVisible();
  const editor = dialog.getByTestId('company-roles-editor');
  await expect(editor.getByTestId('company-role-row')).toHaveCount(SEED_APPROVER_GRANTS.length);
  // A super admin's row carries no category list.
  await expect(editor.getByTestId('category-picker')).toHaveCount(0);
  // Add TonyAI Trading: it starts as a standard user's, nothing ticked; the masterkey makes it Super Admin.
  await editor.getByRole('combobox', { name: enUsers.accessDialog.addCompany }).click();
  await page.getByRole('option', { name: legal(SUB.trading), exact: true }).click();
  await editor.getByRole('button', { name: enUsers.accessDialog.addCompany }).click();
  await expect(editor.getByTestId('company-role-row')).toHaveCount(SEED_APPROVER_GRANTS.length + 1);
  const added = editor.getByTestId('company-role-row').filter({ hasText: legal(SUB.trading) });
  await expect(added.getByTestId('category-picker-empty')).toHaveText(fill(enUsers.picker.noCategoryWarning, { name: legal(SUB.trading) }));
  await added.getByRole('combobox', { name: fill(enUsers.accessDialog.companyRole, { name: legal(SUB.trading) }) }).click();
  await page.getByRole('option', { name: enUsers.roles.super_admin, exact: true }).click();
  await expect(added.getByTestId('category-picker')).toHaveCount(0);
  await dialog.getByRole('button', { name: enUsers.accessDialog.submit }).click();
  await expect(page.getByText(enUsers.accessSaved)).toBeVisible();

  await expect(row).toContainText(fill(enUsers.accessMore, { count: SEED_APPROVER_GRANTS.length + 1 - 3 }));
  const after = await seedUser(APPROVER_EMAIL);
  expect(companyRows(after)).toEqual(
    [...SEED_APPROVER_GRANTS, SUB.trading].sort().map((subsidiaryId) => ({ subsidiaryId, role: 'super_admin', categories: [] })),
  );
});

test('the masterkey invites a super admin or an auditor; the picker counts, selects all, clears and warns', async ({ page }) => {
  const subs = await subsidiaries();
  await login(page, ADMIN_EMAIL);
  await openUsers(page, enUsers);

  await page.getByRole('button', { name: enUsers.invite }).click();
  const dialog = page.getByRole('dialog');
  // A masterkey invites every role (Phase 3, item 02); the dialog starts on Super Admin.
  await expect(dialog.getByRole('combobox', { name: enUsers.inviteDialog.role })).toHaveText(enUsers.roles.super_admin);
  await dialog.getByRole('combobox', { name: enUsers.inviteDialog.role }).click();
  await expect(page.getByRole('option')).toHaveText([
    enUsers.roles.masterkey, enUsers.roles.super_admin, enUsers.roles.standard_user, enUsers.roles.auditor,
  ]);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('option')).toHaveCount(0);

  const count = dialog.getByTestId('subsidiary-picker-count');
  await expect(dialog.getByText(enUsers.picker.heading)).toBeVisible();
  await expect(dialog.getByText(enUsers.inviteDialog.superAdminHelp)).toBeVisible();
  await expect(count).toHaveText(fill(enUsers.picker.selectedCount, { count: 0, total: subs.length }));
  await expect(dialog.getByTestId('subsidiary-picker-empty')).toHaveText(enUsers.picker.emptyWarning);
  await expect(dialog.getByRole('button', { name: enUsers.picker.clear })).toBeDisabled();
  // Warned, never refused: the invitation can still be sent with nothing ticked.
  await dialog.getByLabel(enUsers.inviteDialog.email, { exact: true }).fill('not-sent@tonyai.local');
  await dialog.getByLabel(enUsers.inviteDialog.name, { exact: true }).fill('Not Sent');
  await expect(dialog.getByRole('button', { name: enUsers.inviteDialog.submit })).toBeEnabled();

  await dialog.getByRole('button', { name: enUsers.picker.selectAll }).click();
  await expect(count).toHaveText(fill(enUsers.picker.selectedCount, { count: subs.length, total: subs.length }));
  await expect(dialog.getByTestId('subsidiary-picker-empty')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: enUsers.picker.selectAll })).toBeDisabled();

  await dialog.getByRole('button', { name: enUsers.picker.clear }).click();
  await expect(count).toHaveText(fill(enUsers.picker.selectedCount, { count: 0, total: subs.length }));
  await expect(dialog.getByTestId('subsidiary-picker-empty')).toBeVisible();

  // One tick survives a trip through the auditor, whose access is stated instead.
  await dialog.getByRole('checkbox', { name: subs[0].legalName }).click();
  await pickByFieldLabel(page, enUsers.inviteDialog.role, enUsers.roles.auditor);
  await expect(dialog.getByTestId('invite-role-access-note')).toHaveText(enUsers.roleAccessNote.auditor);
  await expect(dialog.getByTestId('subsidiary-picker')).toHaveCount(0);
  // Masterkey: the whole-parent-company note, no picker.
  await pickByFieldLabel(page, enUsers.inviteDialog.role, enUsers.roles.masterkey);
  await expect(dialog.getByTestId('invite-role-access-note')).toHaveText(enUsers.roleAccessNote.masterkey);
  await expect(dialog.getByTestId('subsidiary-picker')).toHaveCount(0);
  await pickByFieldLabel(page, enUsers.inviteDialog.role, enUsers.roles.super_admin);
  await expect(count).toHaveText(fill(enUsers.picker.selectedCount, { count: 1, total: subs.length }));

  await dialog.getByRole('button', { name: enUsers.inviteDialog.cancel }).click();
  await expect(dialog).toHaveCount(0);
});

// --- Item 01: an invitation to an address already in the organisation ----------

for (const existing of ['ordinary', 'reporter'] as const) {
test(`item 01: an existing ${existing} member adds an ordinary membership and signs in with the original credentials`, async ({ page, request }) => {
  const address = existing === 'ordinary' ? DUAL_EMAIL : REPORTER_EMAIL;
  if (existing === 'ordinary') {
    const target = await seedUser(address);
    const res = await request.put(`${API_BASE}/users/${target.id}/access`, {
      headers: bearer(await getAccessToken(request, ADMIN_EMAIL)),
      data: { access: [{ subsidiaryId: SUB.gas, role: 'super_admin', categories: [] }] },
    });
    expect(res.status()).toBe(200);
    await page.goto('/login');
    await page.locator('#email').fill(address);
    await page.locator('#password').fill(PASSWORD);
    await page.locator('#password').press('Enter');
    await page.waitForURL(url => url.pathname === '/');
    await expect(page.getByTestId('dashboard-title')).toBeVisible();
    await expect(page.getByTestId('switch-company')).toHaveAttribute('href', '/select-company');
    await page.getByTestId('sign-out').click();
    await page.waitForURL('**/login');
  }
  const before = await everyone();
  const reporter = before.find((u) => u.email === address)!;
  const subs = await subsidiaries();
  const energy = subs.find((s) => s.id === SUB.energy)!.legalName;
  const original = companyRows(reporter);
  expect(original).toHaveLength(existing === 'ordinary' ? 1 : 0);

  await login(page, ADMIN_EMAIL);
  await openUsers(page, enUsers);
  await page.getByRole('button', { name: enUsers.invite }).click();
  const dialog = page.getByRole('dialog', { name: enUsers.inviteDialog.title });
  await dialog.getByLabel(enUsers.inviteDialog.email, { exact: true }).fill(address);
  await dialog.getByLabel(enUsers.inviteDialog.name, { exact: true }).fill(reporter.fullName);
  await pickByFieldLabel(page, enUsers.inviteDialog.role, enUsers.roles.standard_user);
  await dialog.getByRole('radio', { name: energy }).click();
  await dialog.getByTestId('category-picker').getByRole('checkbox', { name: enCategories.Electricity }).click();
  await dialog.getByRole('button', { name: enUsers.inviteDialog.submit }).click();

  // No refusal: the role was added and no invitation went out.
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(fill(enUsers.added, { email: address, role: enUsers.roles.standard_user }))).toBeVisible();
  await expect(page.getByTestId('invite-conflict')).toHaveCount(0);
  const reporterRow = rowOf(page, address);
  await expect(reporterRow).toHaveCount(1);
  const energyRow = reporterRow.getByTestId('user-company-role').filter({ hasText: energy });
  await expect(energyRow).toBeVisible();
  await expect(energyRow).toContainText(enUsers.roles.standard_user);
  await expect(reporterRow.getByTestId('user-access-grant')).toHaveCount(existing === 'reporter' ? 1 : 0);

  // One account still: the same person, the role added beside the grant.
  const after = await everyone();
  expect(after.length).toBe(before.length);
  const same = after.find((u) => u.email === address)!;
  expect(same.id).toBe(reporter.id);
  expect(companyRows(same)).toHaveLength(original.length + 1);
  expect(companyRows(same)).toEqual(expect.arrayContaining([...original, { subsidiaryId: SUB.energy, role: 'standard_user', categories: ['Electricity'] }]));

  // At the next sign-in, two tiles: TonyAI Energy as a standard user, and the central reporter.
  await page.getByTestId('sign-out').click();
  await page.waitForURL('**/login');
  await page.locator('#email').fill(address);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#password').press('Enter');
  await page.waitForURL((url) => url.pathname === '/select-company');
  await expect(page.getByTestId('select-company-tiles').getByRole('listitem')).toHaveCount(2);
  await expect(page.getByTestId(`membership-tile-${SUB.energy}`).getByTestId('membership-tile-role')).toHaveText(enUsers.roles.standard_user);
  if (existing === 'ordinary') {
    await expect(page.getByTestId(`membership-tile-${SUB.gas}`).getByTestId('membership-tile-role')).toHaveText(enUsers.roles.super_admin);
  } else {
    await expect(page.getByTestId(`membership-tile-${CENTRAL_REPORTER_MEMBERSHIP}`)).toBeVisible();
  }
});
}

test('item 01: the same company with another role asks to replace the role held there; kept, nothing changes; confirmed, one role remains', async ({ page, request }) => {
  const dual = await seedUser(DUAL_EMAIL);
  const subs = await subsidiaries();
  const mfg = subs.find((s) => s.id === SUB.mfg)!.legalName;
  const admin = await getAccessToken(request, ADMIN_EMAIL);

  // The API's answer without the confirmation: the role held, and nothing written.
  const asked = await request.post(`${API_BASE}/users/invitations`, {
    headers: bearer(admin),
    data: { email: DUAL_EMAIL, fullName: dual.fullName, role: 'super_admin', language: 'en', access: [{ subsidiaryId: SUB.mfg, categories: [] }] },
  });
  expect(asked.status()).toBe(409);
  expect(await asked.json()).toMatchObject({ code: 'membership_role_conflict', params: { role: 'standard_user' } });
  expect(companyRows(await seedUser(DUAL_EMAIL))).toEqual(companyRows(dual));

  await login(page, ADMIN_EMAIL);
  await openUsers(page, enUsers);
  const send = async () => {
    await page.getByRole('button', { name: enUsers.invite }).click();
    const dialog = page.getByRole('dialog', { name: enUsers.inviteDialog.title });
    await dialog.getByLabel(enUsers.inviteDialog.email, { exact: true }).fill(DUAL_EMAIL);
    await dialog.getByLabel(enUsers.inviteDialog.name, { exact: true }).fill(dual.fullName);
    // Super Admin is the masterkey's first role.
    await expect(dialog.getByRole('combobox', { name: enUsers.inviteDialog.role })).toHaveText(enUsers.roles.super_admin);
    await dialog.getByRole('checkbox', { name: mfg }).click();
    await dialog.getByRole('button', { name: enUsers.inviteDialog.submit }).click();
    return dialog;
  };

  // The question names the role held and the new one.
  let dialog = await send();
  const conflict = dialog.getByTestId('invite-conflict');
  await expect(conflict).toContainText(fill(enUsers.inviteConflict.confirmReplace, { role: enUsers.roles.standard_user, newRole: enUsers.roles.super_admin }));
  await expect(dialog.getByRole('button', { name: enUsers.inviteDialog.submit })).toBeDisabled();
  // Kept: the question goes, and nothing was written.
  await dialog.getByTestId('invite-conflict-keep').click();
  await expect(conflict).toHaveCount(0);
  await dialog.getByRole('button', { name: enUsers.inviteDialog.cancel }).click();
  expect(companyRows(await seedUser(DUAL_EMAIL))).toEqual(companyRows(dual));

  // Confirmed: the role in TonyAI Mfg is replaced — one role there, the other company untouched.
  dialog = await send();
  await dialog.getByTestId('invite-conflict-confirm').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(fill(enUsers.added, { email: DUAL_EMAIL, role: enUsers.roles.super_admin }))).toBeVisible();
  const after = await seedUser(DUAL_EMAIL);
  expect(companyRows(after)).toEqual(
    [
      { subsidiaryId: SUB.gas, role: 'super_admin', categories: [] },
      { subsidiaryId: SUB.mfg, role: 'super_admin', categories: [] },
    ].sort((a, b) => a.subsidiaryId.localeCompare(b.subsidiaryId)),
  );
  expect((after.access as Row[]).filter((g) => g.subsidiaryId === SUB.mfg)).toHaveLength(1);
  await expect(rowOf(page, DUAL_EMAIL).getByTestId('user-roles')).toHaveText(enUsers.roles.super_admin);
});

test('item 01: the same company and the same role says the person already holds it, in Turkish too, and writes nothing', async ({ page, request }) => {
  const dual = await seedUser(DUAL_EMAIL);
  const subs = await subsidiaries();
  const gas = subs.find((s) => s.id === SUB.gas)!.legalName;
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const users = (await everyone()).length;

  // The API: `membership_exists` with the role, nothing written, confirmed or not.
  for (const replaceRole of [false, true]) {
    const res = await request.post(`${API_BASE}/users/invitations`, {
      headers: bearer(admin),
      data: { email: DUAL_EMAIL, fullName: dual.fullName, role: 'super_admin', language: 'en', access: [{ subsidiaryId: SUB.gas, categories: [] }], ...(replaceRole ? { replaceRole } : {}) },
    });
    expect(res.status(), `replaceRole ${replaceRole}`).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'membership_exists', params: { role: 'super_admin' } });
  }
  // An organisation-wide role is a role held in every company: asked, never added beside it.
  const viewer = await seedUser(VIEWER_EMAIL);
  const orgWide = await request.post(`${API_BASE}/users/invitations`, {
    headers: bearer(admin),
    data: { email: VIEWER_EMAIL, fullName: viewer.fullName, role: 'standard_user', language: 'en', access: [{ subsidiaryId: SUB.energy, categories: ['Water'] }] },
  });
  expect(orgWide.status()).toBe(409);
  expect(await orgWide.json()).toMatchObject({ code: 'membership_role_conflict', params: { role: 'auditor' } });
  // A super admin inviting its own standard user to its own company again: "already" too.
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  const entry = await seedUser(ENTRY_EMAIL);
  const again = await request.post(`${API_BASE}/users/invitations`, {
    headers: bearer(approver, SUB.energy),
    data: { email: ENTRY_EMAIL, fullName: entry.fullName, role: 'standard_user', language: 'en', access: [{ subsidiaryId: SUB.energy, categories: ['Water'] }] },
  });
  expect(again.status()).toBe(409);
  expect(((await again.json()) as { code: string }).code).toBe('membership_exists');

  // On the screen, in Turkish (the bug report's words).
  await setLanguage(ADMIN_EMAIL, 'tr');
  await login(page, ADMIN_EMAIL);
  await openUsers(page, trUsers);
  await page.getByRole('button', { name: trUsers.invite }).click();
  const dialog = page.getByRole('dialog', { name: trUsers.inviteDialog.title });
  await dialog.getByLabel(trUsers.inviteDialog.email, { exact: true }).fill(DUAL_EMAIL);
  await dialog.getByLabel(trUsers.inviteDialog.name, { exact: true }).fill(dual.fullName);
  await dialog.getByRole('checkbox', { name: gas }).click();
  await dialog.getByRole('button', { name: trUsers.inviteDialog.submit }).click();
  await expect(dialog.getByTestId('invite-conflict')).toHaveText(fill(trUsers.inviteConflict.exists, { role: trUsers.roles.super_admin }));
  expect(fill(trUsers.inviteConflict.exists, { role: trUsers.roles.super_admin })).toBe(`Bu kişi bu şirkette zaten ${trUsers.roles.super_admin}.`);
  // Nothing to confirm, nothing written, no new account.
  await expect(dialog.getByTestId('invite-conflict-confirm')).toHaveCount(0);
  expect(companyRows(await seedUser(DUAL_EMAIL))).toEqual(companyRows(dual));
  expect((await everyone()).length).toBe(users);
});

test('a role change to Super Admin opens the access editor; the account starts with no company', async ({ page }) => {
  const viewer = await seedUser(VIEWER_EMAIL);
  expect(viewer.role).toBe('auditor');

  await login(page, ADMIN_EMAIL);
  await openUsers(page, enUsers);
  const row = rowOf(page, VIEWER_EMAIL);
  await row.getByRole('button', { name: fill(enUsers.actions.menu, { name: viewer.fullName }) }).click();
  await page.getByRole('menuitem', { name: enUsers.actions.changeRole }).click();

  const roleDialog = page.getByRole('dialog', { name: fill(enUsers.roleDialog.title, { name: viewer.fullName }) });
  await expect(roleDialog.getByText(enUsers.roleDialog.description)).toBeVisible();
  await roleDialog.getByRole('combobox', { name: enUsers.columns.role }).click();
  // Every role, Masterkey included (Phase 3, item 02).
  await expect(page.getByRole('option')).toHaveText([
    enUsers.roles.masterkey, enUsers.roles.super_admin, enUsers.roles.standard_user, enUsers.roles.auditor,
  ]);
  await page.getByRole('option', { name: enUsers.roles.super_admin, exact: true }).click();
  await roleDialog.getByRole('button', { name: enUsers.roleDialog.submit }).click();

  const accessDialog = page.getByRole('dialog', { name: fill(enUsers.accessDialog.title, { name: viewer.fullName }) });
  await expect(accessDialog).toBeVisible();
  await expect(accessDialog.getByText(enUsers.accessDialog.noCompanies)).toBeVisible();
  await accessDialog.getByRole('button', { name: enUsers.accessDialog.cancel }).click();
  await expect(accessDialog).toHaveCount(0);

  await expect(row.getByTestId('user-access-none')).toHaveText(enUsers.noAccess);
  await expect(row.getByRole('button', { name: fill(enUsers.actions.editAccessFor, { name: viewer.fullName }) })).toBeVisible();
  const after = await seedUser(VIEWER_EMAIL);
  expect(after.role).toBe('super_admin');
  expect(after.access).toEqual([]);
});

test("a standard user made by the masterkey: one company and its categories; the company's super admin then changes the categories", async ({ page }) => {
  const viewer = await seedUser(VIEWER_EMAIL);
  const subs = await subsidiaries();
  const energy = subs.find((s) => s.id === SUB.energy)!.legalName;

  await login(page, ADMIN_EMAIL);
  await openUsers(page, enUsers);
  const adminRow = rowOf(page, VIEWER_EMAIL);
  await adminRow.getByRole('button', { name: fill(enUsers.actions.menu, { name: viewer.fullName }) }).click();
  await page.getByRole('menuitem', { name: enUsers.actions.changeRole }).click();
  const roleDialog = page.getByRole('dialog', { name: fill(enUsers.roleDialog.title, { name: viewer.fullName }) });
  await roleDialog.getByRole('combobox', { name: enUsers.columns.role }).click();
  await page.getByRole('option', { name: enUsers.roles.standard_user, exact: true }).click();
  await roleDialog.getByRole('button', { name: enUsers.roleDialog.submit }).click();
  // The masterkey's access editor opens at once: add TonyAI Energy, tick two categories.
  const mkDialog = page.getByRole('dialog', { name: fill(enUsers.accessDialog.title, { name: viewer.fullName }) });
  const editor = mkDialog.getByTestId('company-roles-editor');
  await editor.getByRole('combobox', { name: enUsers.accessDialog.addCompany }).click();
  await page.getByRole('option', { name: energy, exact: true }).click();
  await editor.getByRole('button', { name: enUsers.accessDialog.addCompany }).click();
  const energyRow = editor.getByTestId('company-role-row').filter({ hasText: energy });
  await expect(energyRow.getByTestId('category-picker-empty')).toBeVisible();
  await energyRow.getByTestId('category-picker').getByRole('checkbox', { name: enCategories.Electricity }).click();
  await energyRow.getByTestId('category-picker').getByRole('checkbox', { name: enCategories.Water }).click();
  await expect(energyRow.getByTestId('category-picker-empty')).toHaveCount(0);
  await mkDialog.getByRole('button', { name: enUsers.accessDialog.submit }).click();
  await expect(page.getByText(enUsers.accessSaved)).toBeVisible();
  const saved = await seedUser(VIEWER_EMAIL);
  expect(saved.role).toBe('standard_user');
  expect(companyRows(saved)).toEqual([{ subsidiaryId: SUB.energy, role: 'standard_user', categories: ['Electricity', 'Water'] }]);

  // The company's super admin (under its TonyAI Energy role) lists it and sets its categories; the role is not its to change.
  await switchUser(page, APPROVER_EMAIL, { membership: SUB.energy });
  await openUsers(page, enUsers, VIEWER_EMAIL);
  const row = rowOf(page, VIEWER_EMAIL);
  await row.getByRole('button', { name: fill(enUsers.actions.editAccessFor, { name: viewer.fullName }) }).click();
  const dialog = page.getByRole('dialog', { name: fill(enUsers.accessDialog.title, { name: viewer.fullName }) });
  const saRow = dialog.getByTestId('company-role-row');
  await expect(saRow).toHaveCount(1);
  await expect(saRow.getByRole('combobox', { name: fill(enUsers.accessDialog.companyRole, { name: energy }) })).toHaveCount(0);
  await expect(saRow).toContainText(enUsers.roles.standard_user);
  await saRow.getByTestId('category-picker').getByRole('checkbox', { name: enCategories.Water }).click();
  await dialog.getByRole('button', { name: enUsers.accessDialog.submit }).click();
  await expect(page.getByText(enUsers.accessSaved)).toBeVisible();
  expect(companyRows(await seedUser(VIEWER_EMAIL))).toEqual([{ subsidiaryId: SUB.energy, role: 'standard_user', categories: ['Electricity'] }]);
});

test("a super admin lists the standard users of its selected company only; a central reporter's grant is shown read-only", async ({ page }) => {
  const entry = await seedUser(ENTRY_EMAIL);
  const subs = await subsidiaries();
  const energy = subs.find((s) => s.id === SUB.energy)!.legalName;
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  await openUsers(page, enUsers, ENTRY_EMAIL);

  // Not the masterkey, not the auditors, not the central reporter. The people
  // holding a role in the selected company are listed with the role held
  // there (phase3 "The users list states each person's roles by company"), so
  // the super admin itself is listed too.
  for (const email of [ADMIN_EMAIL, AUDITOR_EMAIL, VIEWER_EMAIL]) {
    await expect(rowOf(page, email), email).toHaveCount(0);
  }
  // dual@ and the central reporter hold no role at TonyAI Energy. Other specs'
  // teardowns withdraw an Energy row they gave them through the API, and a
  // withdrawn standard user is the company's super admin's to restore (PR2
  // review, item 22): then that person is listed, its every Energy row
  // "access removed" — never a role held there.
  const rowsAtEnergy = await withApi(async (api) => {
    const token = await getAccessToken(api, APPROVER_EMAIL);
    const res = await api.get(`${API_BASE}/users/memberships?limit=100`, { headers: bearer(token, SUB.energy) });
    expect(res.ok(), await res.text()).toBe(true);
    return (await res.json()) as { items: { email: string; state: string }[] };
  });
  for (const email of [DUAL_EMAIL, REPORTER_EMAIL]) {
    const rows = rowsAtEnergy.items.filter((r) => r.email === email);
    expect(rows.every((r) => r.state === 'access_removed'), `${email}: ${JSON.stringify(rows)}`).toBe(true);
    if (rows.length === 0) await expect(rowOf(page, email), email).toHaveCount(0);
  }
  await expect(rowOf(page, APPROVER_EMAIL)).toContainText(enUsers.roles.super_admin);
  // The super admin invites standard users only.
  await page.getByRole('button', { name: enUsers.invite }).click();
  const invite = page.getByRole('dialog', { name: enUsers.inviteDialog.title });
  await expect(invite.getByRole('combobox', { name: enUsers.inviteDialog.role })).toHaveText(enUsers.roles.standard_user);
  await expect(invite.getByRole('combobox', { name: enUsers.inviteDialog.role })).toBeDisabled();
  await invite.getByRole('button', { name: enUsers.inviteDialog.cancel }).click();
  await expect(invite).toHaveCount(0);

  const row = rowOf(page, ENTRY_EMAIL);
  await row.getByRole('button', { name: fill(enUsers.actions.editAccessFor, { name: entry.fullName }) }).click();
  const dialog = page.getByRole('dialog', { name: fill(enUsers.accessDialog.title, { name: entry.fullName }) });
  // Its one company, its thirteen categories. The central reporter grant
  // (TonyAI Logistics) is outside the company this super admin works in, so
  // the API answers no row of it here (phase3 design D3) — and the save never
  // touches it.
  const companyRow = dialog.getByTestId('company-role-row');
  await expect(companyRow).toHaveCount(1);
  await expect(companyRow).toContainText(energy);
  await expect(companyRow.getByTestId('category-picker').getByRole('checkbox', { checked: true })).toHaveCount(13);
  await expect(dialog.getByTestId('access-grant-rows')).toHaveCount(0);
  await expect(dialog.getByText(subs.find((s) => s.id === SEED_ENTRY_GRANT)!.legalName)).toHaveCount(0);
  // Saved unchanged: nothing is written, and the grant stands.
  await dialog.getByRole('button', { name: enUsers.accessDialog.submit }).click();
  await expect(dialog).toHaveCount(0);
  const after = await seedUser(ENTRY_EMAIL);
  expect(after.access.map((g) => `${g.subsidiaryId}:${(g as Row).kind}`).sort()).toEqual(
    SEED_ENTRY_ACCESS.map((g) => `${g.subsidiaryId}:${g.kind}`).sort(),
  );
});

for (const [who, email] of [['a standard user', ENTRY_EMAIL], ['an auditor', AUDITOR_EMAIL]] as const) {
  test(`${who} is told who manages users, and the API refuses the list`, async ({ page, request }) => {
    await login(page, email);
    await page.goto('/users');
    await expect(page.getByText(enUsers.forbiddenTitle)).toBeVisible();
    await expect(page.getByRole('button', { name: enUsers.invite })).toHaveCount(0);
    await expect(page.locator('table')).toHaveCount(0);
    const res = await request.get(`${API_BASE}/users`, { headers: bearer(await getAccessToken(request, email)) });
    expect(res.status()).toBe(403);
  });
}

test('the access copy speaks Turkish', async ({ page }) => {
  const approver = await seedUser(APPROVER_EMAIL);
  const subs = await subsidiaries();
  const names = sortedNames(subs, approver.access.map((g) => g.subsidiaryId), 'tr');

  await setLanguage(ADMIN_EMAIL, 'tr');
  await login(page, ADMIN_EMAIL);
  await openUsers(page, trUsers);
  const row = rowOf(page, APPROVER_EMAIL);
  await expect(row.getByTestId('user-access-names')).toHaveText(names.slice(0, 3).join(', '));
  await expect(row).toContainText(fill(trUsers.accessMore, { count: SEED_APPROVER_GRANTS.length - 3 }));
  await expect(row.getByTestId('user-roles')).toHaveText(trUsers.roles.super_admin);
  await expect(rowOf(page, AUDITOR_EMAIL)).toContainText(trUsers.wholeOrganisation);
  await expect(rowOf(page, AUDITOR_EMAIL)).toContainText(trUsers.roles.auditor);

  await row.getByRole('button', { name: fill(trUsers.actions.editAccessFor, { name: approver.fullName }) }).click();
  const dialog = page.getByRole('dialog', { name: fill(trUsers.accessDialog.title, { name: approver.fullName }) });
  await expect(dialog.getByText(trUsers.accessDialog.description)).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: fill(trUsers.accessDialog.companyRole, { name: names[0]! }) })).toBeVisible();
  // Not saved: the companies stay as seeded.
  await dialog.getByRole('button', { name: trUsers.accessDialog.cancel }).click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole('button', { name: trUsers.invite }).click();
  await pickByFieldLabel(page, trUsers.inviteDialog.role, trUsers.roles.auditor);
  await expect(page.getByRole('dialog').getByTestId('invite-role-access-note')).toHaveText(trUsers.roleAccessNote.auditor);
  await page.getByRole('dialog').getByRole('button', { name: trUsers.inviteDialog.cancel }).click();
  expect((await seedUser(APPROVER_EMAIL)).access.map((g) => g.subsidiaryId).sort()).toEqual([...SEED_APPROVER_GRANTS].sort());
});

for (const [language, copy] of [['en', enUsers], ['tr', trUsers]] as const) {
  test(`with no subsidiary at all the pickers still count and warn (${language})`, async ({ page }) => {
    // A parent company with no subsidiary yet (a fresh registration): the
    // browser's read of the list answers empty; everything else is real.
    await page.route(/\/api\/v1\/subsidiaries$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({ response: await route.fetch(), json: [] });
    });
    if (language === 'tr') await setLanguage(ADMIN_EMAIL, 'tr');
    await login(page, ADMIN_EMAIL);
    await openUsers(page, copy);

    await page.getByRole('button', { name: copy.invite }).click();
    const dialog = page.getByRole('dialog', { name: copy.inviteDialog.title });
    await expect(dialog.getByTestId('subsidiary-picker-none')).toHaveText(copy.picker.noneAssignable);
    await expect(dialog.getByTestId('subsidiary-picker-count')).toHaveText(
      fill(copy.picker.selectedCount, { count: 0, total: 0 }),
    );
    await expect(dialog.getByTestId('subsidiary-picker-empty')).toHaveText(copy.picker.emptyWarning);
    await expect(dialog.getByRole('button', { name: copy.picker.selectAll })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: copy.picker.clear })).toBeDisabled();
    // Warned, never refused.
    await dialog.getByLabel(copy.inviteDialog.email, { exact: true }).fill('not-sent@tonyai.local');
    await dialog.getByLabel(copy.inviteDialog.name, { exact: true }).fill('Not Sent');
    await expect(dialog.getByRole('button', { name: copy.inviteDialog.submit })).toBeEnabled();
    await dialog.getByRole('button', { name: copy.inviteDialog.cancel }).click();

    // The access editor after a role change to Super Admin: no company held, none to add.
    const viewer = await seedUser(VIEWER_EMAIL);
    await rowOf(page, VIEWER_EMAIL).getByRole('button', { name: fill(copy.actions.menu, { name: viewer.fullName }) }).click();
    await page.getByRole('menuitem', { name: copy.actions.changeRole }).click();
    const roleDialog = page.getByRole('dialog', { name: fill(copy.roleDialog.title, { name: viewer.fullName }) });
    await roleDialog.getByRole('combobox', { name: copy.columns.role }).click();
    await page.getByRole('option', { name: copy.roles.super_admin, exact: true }).click();
    await roleDialog.getByRole('button', { name: copy.roleDialog.submit }).click();
    const accessDialog = page.getByRole('dialog', { name: fill(copy.accessDialog.title, { name: viewer.fullName }) });
    await expect(accessDialog.getByText(copy.accessDialog.noCompanies)).toBeVisible();
    await expect(accessDialog.getByRole('combobox', { name: copy.accessDialog.addCompany })).toHaveCount(0);
    await expect(accessDialog.getByRole('button', { name: copy.accessDialog.submit })).toBeEnabled();
    await accessDialog.getByRole('button', { name: copy.accessDialog.cancel }).click();
  });
}
