import { test, expect, request as playwrightRequest, type APIRequestContext, type Page } from '@playwright/test';
import { LOCALE_FORMAT_TAGS, type CursorPage, type ListedUserDTO, type MembershipRowDTO, type SubsidiaryDTO, type UserSummaryDTO } from '@tonyai/shared-types';
import enAuth from '../apps/web/messages/en/auth.json';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import enCategories from '../apps/web/messages/en/categories.json';
import enUsers from '../apps/web/messages/en/users.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  DUAL_EMAIL,
  E2E_INVITED_PREFIX,
  ENTRY_EMAIL,
  PASSWORD,
  SUB,
  bearer,
  bearerFor,
  getAccessToken,
  latestInvitation,
  listAllPages,
  login,
  pickByFieldLabel,
  registrationInvitePath,
  removeE2EInvitedAccounts,
  resetSeedAccess,
} from './helpers';

/**
 * Users, "Access by company" (phase3-round2 PR2, task 2.x; items 19 and 22):
 * one row per person and company with its state — `invitation_pending` with
 * the link's expiry, `invitation_expired`, `access_removed`, `active` — and
 * the row's own actions: re-send and cancel an invitation, restore withdrawn
 * access. A withdrawal asks for confirmation first. The invitation email
 * links to `/invitation#token=…` (only its SHA-256 is stored); a re-send
 * replaces the link, a cancel ends it, and a new account accepts through
 * Continue and choosing a password, after which its row is active.
 *
 * Synthetic people only (`e2e-invited-…@tonyai.local`, removed before and
 * after); the one seed person changed — `dual@`'s TonyAI Mfg role — is put
 * back by `resetSeedAccess` after every test. No record is written.
 */

test.describe.configure({ mode: 'serial' });

const run = Date.now().toString(36);
const PENDING = `${E2E_INVITED_PREFIX}round2-pending-${run}@tonyai.local`;
const JOINING = `${E2E_INVITED_PREFIX}round2-joining-${run}@tonyai.local`;

test.beforeAll(async ({ request }) => removeE2EInvitedAccounts(request));
test.afterAll(async ({ request }) => removeE2EInvitedAccounts(request));
// A hook on its own request context: it still runs after a timed-out test.
test.afterEach(async () => {
  const api = await playwrightRequest.newContext();
  try {
    await resetSeedAccess(api);
  } finally {
    await api.dispose();
  }
});

function fill(template: string, values: Record<string, string | number>): string {
  return Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), template);
}

/** How the row's note writes a moment (`membership-rows.tsx`: medium date, short time, the UI locale's tag). */
const shown = (iso: string) =>
  new Intl.DateTimeFormat(LOCALE_FORMAT_TAGS.en, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

async function legalName(request: APIRequestContext, token: string, id: string): Promise<string> {
  const res = await request.get(`${API_BASE}/subsidiaries/${id}`, { headers: bearer(token) });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as SubsidiaryDTO).legalName;
}

/** The person's rows of `GET /users/memberships`, as the masterkey reads them. */
async function membershipRows(request: APIRequestContext, token: string, email: string): Promise<MembershipRowDTO[]> {
  return (await listAllPages<MembershipRowDTO>(request, token, '/users/memberships')).filter((r) => r.email === email);
}

/** "Access by company", opened from its tab; the rows are read, newest people first. */
async function openAccessByCompany(page: Page) {
  await page.goto('/users');
  await page.getByTestId('users-view-memberships').click();
  await expect(page.getByTestId('membership-rows')).toBeVisible();
}

/**
 * One person's assigned-role row at one company on "Access by company",
 * loading more until it is listed. A central reporter grant there (given and
 * withdrawn by central-reporter.spec) is a row of its own, left out.
 */
async function rowOf(page: Page, email: string, company?: string) {
  let row = page.getByTestId('membership-row').filter({ hasText: email }).filter({ hasNotText: enUsers.memberships.centralReporter });
  if (company) row = row.filter({ hasText: company });
  const more = page.getByRole('button', { name: enUsers.loadMore });
  for (let i = 0; i < 10 && (await row.count()) === 0; i += 1) {
    if (await more.isVisible()) await more.click();
    else await page.waitForTimeout(250);
  }
  await expect(row).toHaveCount(1);
  return row;
}

/** A row's actions menu, then one of its items. */
async function rowAction(page: Page, row: ReturnType<Page['getByTestId']>, item: string) {
  await row.getByRole('button').click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

/** Opens an invitation link in a browser of its own and answers what Continue shows. */
async function openLink(page: Page, path: string) {
  await page.goto(path);
  // The secret leaves the address bar at once (the page keeps it in the tab).
  await expect(page.getByTestId('invitation-continue')).toBeEnabled();
  expect(new URL(page.url()).hash).toBe('');
  await page.getByTestId('invitation-continue').click();
}

test('a masterkey invites a person: pending with its expiry; a re-send replaces the link with a new expiry; a cancel ends it', async ({ page, request, browser }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const trading = await legalName(request, admin, SUB.trading);

  await login(page, ADMIN_EMAIL);
  await page.goto('/users');
  await page.getByRole('button', { name: enUsers.invite }).click();
  const dialog = page.getByRole('dialog', { name: enUsers.inviteDialog.title });
  await dialog.getByLabel(enUsers.inviteDialog.email, { exact: true }).fill(PENDING);
  await dialog.getByLabel(enUsers.inviteDialog.name, { exact: true }).fill('E2E Round2 Pending');
  await pickByFieldLabel(page, enUsers.inviteDialog.role, enUsers.roles.standard_user);
  await dialog.getByRole('radio', { name: trading }).click();
  await dialog.getByTestId('category-picker').getByRole('checkbox', { name: enCategories.Water }).click();
  await dialog.getByRole('button', { name: enUsers.inviteDialog.submit }).click();
  await expect(dialog).toHaveCount(0);
  // Sent where a mail transport is configured; added, and said so, where none is (CI).
  await expect(
    page.getByText(fill(enUsers.invited, { email: PENDING })).or(page.getByText(fill(enUsers.invitedNotDelivered, { email: PENDING }))),
  ).toBeVisible();

  // One row, at TonyAI Trading: pending, with the link's expiry — seven days from issuance.
  const [first] = await membershipRows(request, admin, PENDING);
  expect(first).toMatchObject({ subsidiaryId: SUB.trading, role: 'standard_user', kind: 'assigned', state: 'invitation_pending' });
  expect(first.invitation).toMatchObject({ state: 'open', expiryBasis: 'issuance' });
  const firstExpiry = first.invitation!.expiresAt!;
  expect(Math.abs(new Date(firstExpiry).getTime() - Date.now() - 7 * 24 * 3_600_000)).toBeLessThan(3_600_000);
  await openAccessByCompany(page);
  let row = await rowOf(page, PENDING, trading);
  await expect(row.getByTestId('membership-state')).toHaveText(enUsers.memberships.state.invitation_pending);
  await expect(row.getByTestId('membership-note')).toHaveText(fill(enUsers.memberships.expires, { date: shown(firstExpiry) }));
  await expect(row).toContainText(enUsers.roles.standard_user);
  const firstLink = await registrationInvitePath(request, PENDING);

  // Re-send: still pending, a new generation replacing the first, a later expiry.
  await rowAction(page, row, enUsers.memberships.resend);
  await expect.poll(async () => (await membershipRows(request, admin, PENDING))[0]?.invitation?.id).not.toBe(first.invitation!.id);
  const [second] = await membershipRows(request, admin, PENDING);
  expect(second.state).toBe('invitation_pending');
  const secondExpiry = second.invitation!.expiresAt!;
  expect(new Date(secondExpiry).getTime()).toBeGreaterThan(new Date(firstExpiry).getTime());
  expect(await latestInvitation(PENDING)).toMatchObject({ id: second.invitation!.id, open: true, supersedesId: first.invitation!.id });
  row = await rowOf(page, PENDING, trading);
  await expect(row.getByTestId('membership-state')).toHaveText(enUsers.memberships.state.invitation_pending);
  await expect(row.getByTestId('membership-note')).toHaveText(fill(enUsers.memberships.expires, { date: shown(secondExpiry) }));
  const secondLink = await registrationInvitePath(request, PENDING);
  expect(secondLink.path).not.toBe(firstLink.path);

  const visitor = await browser.newContext();
  try {
    const link = await visitor.newPage();
    // The replaced link no longer works: one plain sentence, never a code.
    await openLink(link, firstLink.path);
    await expect(link.getByTestId('invitation-invalid')).toHaveText(enAuth.invitation.invalid);

    // Cancel, after its own confirmation: the row reads as expired (a new link is needed).
    await rowAction(page, row, enUsers.memberships.cancel);
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText(fill(enUsers.memberships.cancelDialog.title, { email: PENDING }));
    await confirm.getByRole('button', { name: enUsers.memberships.cancelDialog.confirm, exact: true }).click();
    await expect(page.getByText(fill(enUsers.memberships.cancelled, { email: PENDING }))).toBeVisible();
    row = await rowOf(page, PENDING, trading);
    await expect(row.getByTestId('membership-state')).toHaveText(enUsers.memberships.state.invitation_expired);
    await expect(row.getByTestId('membership-note')).toContainText(enUsers.memberships.expired.split('{date}')[0]);
    expect((await membershipRows(request, admin, PENDING))[0].state).toBe('invitation_expired');
    expect(await latestInvitation(PENDING)).toMatchObject({ id: second.invitation!.id, open: false, cancelled: true, used: false });

    // And the link it ended works no more.
    await openLink(link, secondLink.path);
    await expect(link.getByTestId('invitation-invalid')).toHaveText(enAuth.invitation.invalid);
  } finally {
    await visitor.close();
  }
});

test("a withdrawal asks first; the person's row at that company becomes access removed, and restoring gives the access back", async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const mfg = await legalName(request, admin, SUB.mfg);
  const gas = await legalName(request, admin, SUB.gas);
  const dual = (await listAllPages<UserSummaryDTO>(request, admin, '/users')).find((u) => u.email === DUAL_EMAIL)!;
  const companyRoles = async () =>
    (await listAllPages<UserSummaryDTO>(request, admin, '/users'))
      .find((u) => u.email === DUAL_EMAIL)!
      .access.filter((g) => (g as { kind?: string }).kind !== 'central_reporter')
      .map((g) => `${g.subsidiaryId}:${(g as { role?: string }).role}:${[...g.categories].sort().join('|')}`)
      .sort();
  const seeded = await companyRoles();
  expect(seeded).toEqual([`${SUB.gas}:super_admin:`, `${SUB.mfg}:standard_user:Electricity`].sort());

  await login(page, ADMIN_EMAIL);
  await page.goto('/users');
  await page.locator('tbody tr', { hasText: DUAL_EMAIL })
    .getByRole('button', { name: fill(enUsers.actions.editAccessFor, { name: dual.fullName }) }).click();
  const dialog = page.getByRole('dialog', { name: fill(enUsers.accessDialog.title, { name: dual.fullName }) });
  await dialog.getByRole('button', { name: fill(enUsers.accessDialog.removeFor, { name: mfg }) }).click();
  await dialog.getByRole('button', { name: enUsers.accessDialog.submit }).click();

  // Asked first, naming the person and the company; kept, nothing is written.
  const confirm = page.getByTestId('withdraw-confirm');
  await expect(confirm).toContainText(enUsers.withdrawConfirm.title);
  await expect(confirm).toContainText(fill(enUsers.withdrawConfirm.companies, { name: dual.fullName, companies: mfg }));
  await confirm.getByRole('button', { name: enUsers.withdrawConfirm.cancel, exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(await companyRoles()).toEqual(seeded);

  // Confirmed: the role at TonyAI Mfg goes; TonyAI Gas stays.
  await dialog.getByRole('button', { name: enUsers.accessDialog.submit }).click();
  await confirm.getByRole('button', { name: enUsers.withdrawConfirm.confirm, exact: true }).click();
  await expect(page.getByText(enUsers.accessSaved)).toBeVisible();
  expect(await companyRoles()).toEqual([`${SUB.gas}:super_admin:`]);

  await openAccessByCompany(page);
  let mfgRow = await rowOf(page, DUAL_EMAIL, mfg);
  await expect(mfgRow.getByTestId('membership-state')).toHaveText(enUsers.memberships.state.access_removed);
  await expect(mfgRow.getByTestId('membership-note')).toContainText(enUsers.memberships.removedOn.split('{date}')[0]);
  await expect((await rowOf(page, DUAL_EMAIL, gas)).getByTestId('membership-state')).toHaveText(enUsers.memberships.state.active);
  const removed = (await membershipRows(request, admin, DUAL_EMAIL)).find((r) => r.subsidiaryId === SUB.mfg && r.kind === 'assigned')!;
  expect(removed).toMatchObject({ state: 'access_removed', role: 'standard_user', kind: 'assigned' });
  expect(removed.removal?.categories).toEqual(['Electricity']);

  // Restore: the recorded role and categories, in one click when nothing is missing.
  await mfgRow.getByRole('button').click();
  const oneClick = page.getByTestId('membership-restore');
  const withForm = page.getByTestId('membership-restore-form');
  await expect(oneClick.or(withForm).first()).toBeVisible();
  if (await oneClick.isVisible()) {
    await oneClick.click();
  } else {
    await withForm.click();
    await page.getByTestId('restore-dialog').getByTestId('restore-submit').click();
  }
  await expect(page.getByText(fill(enUsers.memberships.restored, { name: dual.fullName, company: mfg }))).toBeVisible();
  mfgRow = await rowOf(page, DUAL_EMAIL, mfg);
  await expect(mfgRow.getByTestId('membership-state')).toHaveText(enUsers.memberships.state.active);
  expect(await companyRoles()).toEqual(seeded);
});

test('an invited new account accepts through the emailed link, Continue and a password; its row becomes active and the link is spent', async ({ page, request, browser }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const trading = await legalName(request, admin, SUB.trading);
  const invited = await request.post(`${API_BASE}/users/invitations`, {
    headers: bearer(admin),
    data: { email: JOINING, fullName: 'E2E Round2 Joining', role: 'standard_user', language: 'en', access: [{ subsidiaryId: SUB.trading, categories: ['Water'] }] },
  });
  expect(invited.status(), await invited.text()).toBe(201);

  await login(page, ADMIN_EMAIL);
  await openAccessByCompany(page);
  await expect((await rowOf(page, JOINING, trading)).getByTestId('membership-state')).toHaveText(enUsers.memberships.state.invitation_pending);
  const link = await registrationInvitePath(request, JOINING);

  const context = await browser.newContext();
  try {
    const invitee = await context.newPage();
    // Nothing is sent on load: a mail scanner opening the link changes nothing.
    const opens: string[] = [];
    invitee.on('request', (r) => { if (r.url().includes('/invitations/open')) opens.push(r.method()); });
    await invitee.goto(link.path);
    await expect(invitee.getByText(enAuth.invitation.title)).toBeVisible();
    await expect(invitee.getByTestId('invitation-continue')).toHaveText(enAuth.invitation.continue);
    expect(new URL(invitee.url()).hash).toBe('');
    expect(opens).toEqual([]);
    expect((await membershipRows(request, admin, JOINING))[0].state).toBe('invitation_pending');

    // Continue: a new account is signed in through the handoff and chooses its password.
    await invitee.getByTestId('invitation-continue').click();
    await invitee.waitForURL('**/auth/set-password**');
    expect(new URL(invitee.url()).searchParams.get('flow')).toBe('invite');
    await invitee.locator('#new-password').fill(PASSWORD);
    await invitee.locator('#repeat-password').fill(PASSWORD);
    await invitee.getByRole('button', { name: enAuth.setPassword.submit, exact: true }).click();
    // One standard user's company: its dashboard.
    await invitee.waitForURL((url) => url.pathname === '/');
    await expect(invitee.getByTestId('dashboard-title')).toBeVisible();

    // Accepted: the generation is used and the row is active.
    await expect.poll(async () => (await membershipRows(request, admin, JOINING))[0]?.state).toBe('active');
    expect(await latestInvitation(JOINING)).toMatchObject({ open: false, used: true });
    await page.reload();
    await page.getByTestId('users-view-memberships').click();
    const row = await rowOf(page, JOINING, trading);
    await expect(row.getByTestId('membership-state')).toHaveText(enUsers.memberships.state.active);
    await expect(row.getByTestId('membership-note')).toHaveCount(0);

    // The link is spent: opening it again offers nothing.
    await openLink(invitee, link.path);
    await expect(invitee.getByTestId('invitation-invalid')).toHaveText(enAuth.invitation.invalid);
    // The account signs in with the password it chose.
    const token = await getAccessToken(request, JOINING, PASSWORD);
    const me = await (await request.get(`${API_BASE}/me`, { headers: bearer(token) })).json();
    expect(me).toMatchObject({ email: JOINING, role: 'standard_user' });

    // Remove the last company grant and read the administrator's default People tab.
    const person = (await listAllPages<UserSummaryDTO>(request, admin, '/users')).find((u) => u.email === JOINING)!;
    const removed = await request.put(`${API_BASE}/users/${person.id}/access`, { headers: bearer(admin), data: { access: [] } });
    expect(removed.ok(), await removed.text()).toBe(true);
    await page.goto('/users');
    const listed = page.getByRole('row').filter({ hasText: JOINING });
    await expect(listed).toContainText(enUsers.memberships.state.access_removed);

    const denied = await browser.newContext();
    try {
      const signin = await denied.newPage();
      await signin.goto('/login');
      await signin.locator('#email').fill(JOINING);
      await signin.locator('#password').fill(PASSWORD);
      await signin.getByRole('button', { name: 'Sign in' }).click();
      await expect(signin.getByTestId('select-company-empty')).toContainText(enCompanySelection.empty.body);
    } finally {
      await denied.close();
    }
    const restore = listed.getByRole('button', { name: `${enUsers.memberships.restore} · ${trading}` });
    // A competing administrator can supersede the removal or move the person out of scope.
    for (const [status, code] of [[409, 'access_restore_superseded'], [404, 'user_not_found']] as const) {
      await restore.click();
      await page.route(`**/users/${person.id}/access/restore`, route => route.fulfill({ status, json: { code } }), { times: 1 });
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/users') && response.ok());
      await page.getByTestId('restore-submit').click();
      await refreshed;
      await expect(page.getByTestId('restore-dialog')).toHaveCount(0);
    }
    await restore.click();
    await page.getByTestId('restore-submit').click();
    await expect(page.getByText(fill(enUsers.memberships.restored, { name: person.fullName, company: trading }))).toBeVisible();
    await expect(listed).toContainText(enCategories.Water);
    const restored = await browser.newContext();
    try {
      await login(await restored.newPage(), JOINING);
    } finally {
      await restored.close();
    }
  } finally {
    await context.close();
  }
});

test('People prompts for missing historical categories and restores that company while another remains accessible', async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const dualToken = await getAccessToken(request, DUAL_EMAIL);
  const dual = (await listAllPages<ListedUserDTO>(request, admin, '/users')).find(u => u.email === DUAL_EMAIL)!;
  const previousWithdrawals = new Set(dual.withdrawals.map(removal => removal.id));
  const gas = { subsidiaryId: SUB.gas, role: 'super_admin', categories: [] };
  const removed = await request.put(`${API_BASE}/users/${dual.id}/access`, { headers: bearer(admin), data: { access: [gas] } });
  expect(removed.ok(), await removed.text()).toBe(true);
  async function assertGasAccess() {
    const res = await request.get(`${API_BASE}/me`, { headers: bearerFor(dualToken, SUB.gas) });
    expect(res.ok()).toBe(true);
    expect(await res.json()).toMatchObject({ id: dual.id, role: 'super_admin' });
  }
  await assertGasAccess();
  // Current withdrawals keep categories. Serve only that missing historical field
  // on the People projection; the grant, scoped POST and subsequent reads are real.
  await page.route(url => url.pathname.endsWith('/api/v1/users'), async route => {
    const response = await route.fetch();
    const body = await response.json() as CursorPage<ListedUserDTO>;
    for (const user of body.items.filter(u => u.id === dual.id)) {
      user.withdrawals = user.withdrawals.filter(removal => removal.subsidiaryId !== SUB.mfg || !previousWithdrawals.has(removal.id));
      for (const removal of user.withdrawals.filter(r => r.subsidiaryId === SUB.mfg)) {
        removal.categories = null;
        removal.plan = { ready: false, missing: ['categories'] };
      }
    }
    await route.fulfill({ response, json: body });
  });
  await login(page, ADMIN_EMAIL);
  await page.goto('/users');
  const person = page.getByRole('row').filter({ hasText: DUAL_EMAIL });
  const mfg = await legalName(request, admin, SUB.mfg);
  await person.getByRole('button', { name: `${enUsers.memberships.restore} · ${mfg}` }).click();
  const dialog = page.getByTestId('restore-dialog');
  await expect(dialog.getByTestId('restore-missing')).toBeVisible();
  await expect(dialog.getByTestId('restore-submit')).toBeDisabled();
  await dialog.getByTestId('restore-categories').getByRole('checkbox', { name: enCategories.Electricity }).click();
  const restored = page.waitForResponse(response => response.url().endsWith(`/users/${dual.id}/access/restore`) && response.request().method() === 'POST');
  await dialog.getByTestId('restore-submit').click();
  const result = await restored;
  expect(result.ok(), await result.text()).toBe(true);
  expect(result.request().postDataJSON()).toMatchObject({ categories: ['Electricity'] });
  const current = (await listAllPages<UserSummaryDTO>(request, admin, '/users')).find(u => u.id === dual.id)!;
  const scoped = current.access.filter(row => (row as { kind?: string }).kind !== 'central_reporter');
  expect(scoped).toEqual(expect.arrayContaining([
    expect.objectContaining({ subsidiaryId: SUB.gas, role: 'super_admin', categories: [] }),
    expect.objectContaining({ subsidiaryId: SUB.mfg, role: 'standard_user', categories: ['Electricity'] }),
  ]));
  await assertGasAccess();
});

test('an unknown or missing invitation link shows one plain sentence, after Continue, and opens nothing', async ({ page }) => {
  const opened: number[] = [];
  page.on('response', (r) => { if (r.url().includes('/invitations/open')) opened.push(r.status()); });
  // A well-formed secret no generation holds.
  await openLink(page, `/invitation#token=${'A'.repeat(43)}`);
  await expect(page.getByTestId('invitation-invalid')).toHaveText(enAuth.invitation.invalid);
  await expect(page.getByText(enAuth.invitation.invalidTitle)).toBeVisible();
  await expect(page.getByRole('link', { name: enAuth.invitation.toSignIn })).toHaveAttribute('href', '/login');
  expect(opened).toEqual([410]);
  // No secret at all, in a new tab: invalid at once, nothing to continue and nothing sent.
  const bare = await page.context().newPage();
  await bare.goto('/invitation');
  await expect(bare.getByTestId('invitation-invalid')).toHaveText(enAuth.invitation.invalid);
  await expect(bare.getByTestId('invitation-continue')).toHaveCount(0);
  expect(opened).toEqual([410]);
});

test("the tree's role panel: a masterkey changes a standard user's categories and role at the selected company, and the panel shows it; Manage people narrows Access by company to that company", async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const mfg = await legalName(request, admin, SUB.mfg);
  // The tree names a company by its trading name (its legal one only when it has none).
  const mfgSub = (await (await request.get(`${API_BASE}/subsidiaries/${SUB.mfg}`, { headers: bearer(admin) })).json()) as SubsidiaryDTO;
  const mfgShown = mfgSub.tradingName || mfgSub.legalName;
  const dual = (await listAllPages<UserSummaryDTO>(request, admin, '/users')).find((u) => u.email === DUAL_EMAIL)!;
  const companyRoles = async () =>
    (await listAllPages<UserSummaryDTO>(request, admin, '/users'))
      .find((u) => u.email === DUAL_EMAIL)!
      .access.filter((g) => (g as { kind?: string }).kind !== 'central_reporter')
      .map((g) => `${g.subsidiaryId}:${(g as { role?: string }).role}:${[...g.categories].sort().join('|')}`)
      .sort();
  expect(await companyRoles()).toEqual([`${SUB.gas}:super_admin:`, `${SUB.mfg}:standard_user:Electricity`].sort());

  await login(page, ADMIN_EMAIL);
  await page.goto('/users');
  await page.getByTestId('users-view-tree').click();
  await page.getByTestId(`tree-node-${SUB.mfg}`).click();
  const panel = page.getByTestId('tree-panel');
  // Their company role at TonyAI Mfg; a central reporter grant there is an entry of its own, offering nothing.
  const person = panel.getByTestId('tree-person').filter({ hasText: DUAL_EMAIL }).filter({ hasNotText: enUsers.memberships.centralReporter });
  await expect(person.getByTestId('tree-person-role')).toHaveText(enUsers.roles.standard_user);

  // Edit access: the selected company's row alone; Water ticked beside Electricity.
  await person.getByTestId('tree-person-edit-access').click();
  const access = page.getByRole('dialog', { name: fill(enUsers.accessDialog.title, { name: dual.fullName }) });
  await expect(access.getByTestId('company-role-row')).toHaveCount(1);
  await expect(access.getByTestId('company-role-row')).toContainText(mfg);
  await access.getByRole('checkbox', { name: enCategories.Water }).click();
  await access.getByRole('button', { name: enUsers.accessDialog.submit }).click();
  await expect(page.getByText(enUsers.accessSaved)).toBeVisible();
  await expect(access).toHaveCount(0);
  // Committed at TonyAI Mfg; the role at TonyAI Gas is as it was.
  expect(await companyRoles()).toEqual([`${SUB.gas}:super_admin:`, `${SUB.mfg}:standard_user:Electricity|Water`].sort());
  await person.getByTestId('tree-person-edit-access').click();
  await expect(access.getByRole('checkbox', { name: enCategories.Water })).toHaveAttribute('aria-checked', 'true');
  await access.getByRole('button', { name: enUsers.accessDialog.cancel }).click();
  await expect(access).toHaveCount(0);

  // Change role: Super Admin at TonyAI Mfg; the panel reads the tree again and shows it.
  await person.getByTestId('tree-person-change-role').click();
  const roleDialog = page.getByRole('dialog', { name: fill(enUsers.roleDialog.title, { name: dual.fullName }) });
  await expect(roleDialog).toContainText(fill(enUsers.roleDialog.companyDescription, { name: dual.fullName, company: mfgShown }));
  await roleDialog.getByRole('combobox', { name: enUsers.columns.role }).click();
  await page.getByRole('option', { name: enUsers.roles.super_admin, exact: true }).click();
  await roleDialog.getByRole('button', { name: enUsers.roleDialog.submit }).click();
  await expect(page.getByText(enUsers.roleChanged)).toBeVisible();
  await expect(roleDialog).toHaveCount(0);
  await expect(person.getByTestId('tree-person-role')).toHaveText(enUsers.roles.super_admin);
  expect(await companyRoles()).toEqual([`${SUB.gas}:super_admin:`, `${SUB.mfg}:super_admin:`].sort());

  // Manage people at TonyAI Mfg: Access by company, that company's rows alone, until the chip is cleared.
  await panel.getByTestId('tree-action-manage_people').click();
  await expect(page.getByTestId('membership-rows')).toBeVisible();
  await expect(page.getByTestId('membership-filter-name')).toHaveText(fill(enUsers.memberships.filter.showing, { company: mfgShown }));
  const rows = page.getByTestId('membership-row');
  await expect(rows.first()).toBeVisible();
  for (const text of await rows.allTextContents()) expect(text).toContain(mfg);
  await expect(rows.filter({ hasText: DUAL_EMAIL }).filter({ hasNotText: enUsers.memberships.centralReporter })).toHaveCount(1);
  await page.getByTestId('membership-filter-clear').click();
  await expect(page.getByTestId('membership-filter')).toHaveCount(0);
  await expect(rows.filter({ hasNotText: mfg }).first()).toBeVisible();
});

test("the tree's role panel for a super admin: Edit access on its own company's standard users only, never Change role", async ({ page }) => {
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  await page.goto('/users');
  await page.getByTestId('users-view-tree').click();
  await page.getByTestId(`tree-node-${SUB.energy}`).click();
  const panel = page.getByTestId('tree-panel');
  // The seed standard user of TonyAI Energy: Edit access, no Change role.
  const entry = panel.getByTestId('tree-person').filter({ hasText: ENTRY_EMAIL });
  await expect(entry.getByTestId('tree-person-edit-access')).toBeVisible();
  await expect(panel.getByTestId('tree-person-change-role')).toHaveCount(0);
  // Its own row offers nothing.
  await expect(panel.getByTestId('tree-person').filter({ hasText: APPROVER_EMAIL }).getByRole('button')).toHaveCount(0);
  // The editor opened from here shows TonyAI Energy alone.
  await entry.getByTestId('tree-person-edit-access').click();
  const access = page.getByRole('dialog');
  await expect(access.getByTestId('company-role-row')).toHaveCount(1);
  await access.getByRole('button', { name: enUsers.accessDialog.cancel }).click();
  await expect(access).toHaveCount(0);
  // Any other company in its tree (the root above it) offers no person action.
  const nodes = page.getByTestId('chart-viewport').locator('button[data-testid^="tree-node-"]');
  const ids = (await nodes.evaluateAll((all) => all.map((n) => n.getAttribute('data-testid')!.slice('tree-node-'.length))))
    .filter((id) => id !== SUB.energy);
  expect(ids.length).toBeGreaterThan(0);
  for (const id of ids) {
    await page.getByTestId(`tree-node-${id}`).click();
    await expect(panel.getByTestId('tree-person-edit-access')).toHaveCount(0);
    await expect(panel.getByTestId('tree-person-change-role')).toHaveCount(0);
  }
});
