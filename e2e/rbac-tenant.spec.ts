import { test, expect } from '@playwright/test';
import type { AuthUser, SubsidiaryDTO } from '@tonyai/shared-types';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import enReview from '../apps/web/messages/en/review.json';
import enDashboard from '../apps/web/messages/en/dashboard.json';
import enCategories from '../apps/web/messages/en/categories.json';
import enNav from '../apps/web/messages/en/nav.json';
import enUsers from '../apps/web/messages/en/users.json';
import {
  login,
  subsidiaryRows,
  bearer,
  getAccessToken,
  storedMembership,
  resetSeedAccess,
  ENTRY_EMAIL,
  ADMIN_EMAIL,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  DUAL_EMAIL,
  REPORTER_EMAIL,
  VIEWER_EMAIL,
  API_BASE,
  CENTRAL_REPORTER_MEMBERSHIP,
  PASSWORD,
  SUB,
  OUT_OF_SCOPE_SUB,
  findRecordId,
  SEED_REGISTER_COUNT,
  COMPANY_REGISTER_PATH,
} from './helpers';

/**
 * RBAC + tenant isolation on the four roles (INC-2.6 §1, §6) and, since
 * phase3 (design D1, D3, D4; Bug Report v5 items 01 and 03), on roles held
 * per company: a person works under ONE membership at a time — a company role,
 * or the central reporter grant — chosen on the company picker and sent as
 * `X-TonyAI-Membership`. Under a company role the person reads and acts in
 * that company, including descendants for a super admin; the masterkey and the auditor
 * read the whole organisation. Company and period-lock writes stay the
 * masterkey's alone, gated in the UI and a hard 403 at the API even if the UI
 * is bypassed. Read-only: nothing is written.
 */
test('a standard user: scoped reads per membership + period-lock write gated in the UI', async ({ page }) => {
  await login(page, ENTRY_EMAIL, { membership: SUB.energy });
  await page.goto('/subsidiaries');
  await expect(page.getByRole('heading', { name: 'Subsidiaries' })).toBeVisible();

  // Under its TonyAI Energy role it sees TonyAI Energy alone: its Logistics
  // grant is another membership (phase3 design D3).
  await expect(subsidiaryRows(page)).toHaveCount(1);
  await expect(subsidiaryRows(page).filter({ hasText: 'TonyAI Energy' })).toHaveCount(1);

  // masterkey-only write controls are hidden for a standard user (the API also 403s).
  // Admin visibility of these is covered by smoke.spec's create/delete flow.
  await expect(page.getByRole('button', { name: 'Add Subsidiary' })).toHaveCount(0);
  await expect(subsidiaryRows(page).locator('summary')).toHaveCount(0);
  // Whether a standard user can change a company is answered against the
  // company page in `subsidiary-panel.spec.ts`; the register opens that page
  // for every reader since Phase 3 (item 10).

  // The read-only drawers stay available on the company page: the period-locks
  // drawer opens (locked list) but the lock/unlock form is gated — no "Lock
  // period" button, and an explicit masterkey-only message.
  await page.goto(`/subsidiaries/${SUB.energy}`);
  await page.getByRole('button', { name: 'Reporting periods' }).click();
  await expect(page.getByText(/only a masterkey can lock or unlock/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Lock period' })).toHaveCount(0);

  // "Switch company" → the central reporter tile, which opens data entry
  // (PR2, task 4.1): the grant's company alone.
  await page.goto('/');
  await page.getByTestId('switch-company').click();
  await page.waitForURL((url) => url.pathname === '/select-company');
  await page.getByTestId(`membership-tile-${CENTRAL_REPORTER_MEMBERSHIP}`).click();
  await page.waitForURL((url) => url.pathname === '/data-entry');
  await page.goto('/subsidiaries');
  await expect(subsidiaryRows(page)).toHaveCount(1);
  await expect(subsidiaryRows(page).filter({ hasText: 'TonyAI Logistics' })).toHaveCount(1);
});

test('a super admin sees the selected branch and may add only a child company; an auditor sees the whole tree and writes none', async ({ page }) => {
  await login(page, APPROVER_EMAIL, { membership: SUB.energy });
  // A super_admin holds the company tree (PR2, task 3.3); the register is its List view.
  await page.goto('/subsidiaries');
  await expect(page.getByRole('heading', { name: 'Subsidiaries' })).toBeVisible();
  await expect(page.getByTestId('company-tree')).toBeVisible();
  await page.goto(COMPANY_REGISTER_PATH);
  // The selected branch includes Energy Services. Other grants do not extend it.
  await expect(page.getByTestId('register-row-' + SUB.energy)).toBeVisible();
  await expect(page.getByTestId('register-row-' + SUB.childCompany)).toBeVisible();
  await expect(subsidiaryRows(page)).toHaveCount(2);
  await expect(subsidiaryRows(page).filter({ hasText: 'TonyAI Trading' })).toHaveCount(0);
  // A super_admin creates child companies under its own (inc26-group-tree, R6),
  // and changes or deletes none.
  await expect(page.getByRole('button', { name: 'Add Subsidiary' })).toHaveCount(1);
  const energy = page.getByTestId('register-row-' + SUB.energy);
  const preview = page.waitForResponse(response => response.url().endsWith('/subsidiaries/' + SUB.energy + '/deletion-preview'));
  await energy.locator('summary').click();
  expect(await (await preview).json()).toMatchObject({ decision: { allowed: false, reason: 'deletion_forbidden' } });
  await expect(energy.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);

  await page.getByTestId('sign-out').click();
  await page.waitForURL('**/login');
  await login(page, AUDITOR_EMAIL);
  await page.goto(COMPANY_REGISTER_PATH);
  await expect(page.getByRole('heading', { name: 'Subsidiaries' })).toBeVisible();
  await expect(subsidiaryRows(page).filter({ hasText: 'TonyAI Trading' })).toHaveCount(1);
  await expect(subsidiaryRows(page)).toHaveCount(SEED_REGISTER_COUNT);
  await expect(page.getByRole('button', { name: 'Add Subsidiary' })).toHaveCount(0);
  await expect(subsidiaryRows(page).locator('summary')).toHaveCount(0);
});

test('only a masterkey locks a period: the standard user, the super admin and the auditor are refused at the API (403)', async ({ request }) => {
  for (const email of [ENTRY_EMAIL, APPROVER_EMAIL, AUDITOR_EMAIL]) {
    const token = await getAccessToken(request, email);
    const res = await request.post(`${API_BASE}/period-locks`, {
      // Under each one's TonyAI Energy membership (the auditor: the whole organisation).
      headers: bearer(token),
      data: {
        subsidiaryId: SUB.energy, // a subsidiary every one of them reads — RBAC forbids the action
        reportingYear: 2026,
        reportingPeriod: 'quarterly',
        periodValue: 'Q4',
      },
    });
    expect(res.status(), email).toBe(403);
  }
});

test('only a masterkey creates, updates or deletes a subsidiary: every other role gets 403, nothing changes', async ({ request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const before = await (await request.get(`${API_BASE}/subsidiaries/${SUB.energy}`, { headers: bearer(admin) })).json();
  for (const email of [APPROVER_EMAIL, ENTRY_EMAIL, AUDITOR_EMAIL, VIEWER_EMAIL, DUAL_EMAIL]) {
    const token = await getAccessToken(request, email);
    // dual@ under its super_admin role in TonyAI Gas: a super_admin, refused as one.
    const target = email === DUAL_EMAIL ? SUB.gas : SUB.energy;
    const create = await request.post(`${API_BASE}/subsidiaries`, {
      headers: bearer(token),
      // A valid body: the refusal is the role's, not the body's.
      data: { legalName: 'E2E Test Co Refused', tradingName: 'E2E Refused', sector: 'E2E', geographyCode: 'TR' },
    });
    expect(create.status(), `create as ${email}`).toBe(403);
    // A company every one of these roles reads, so the 403 is the role's.
    const update = await request.patch(`${API_BASE}/subsidiaries/${target}`, {
      headers: bearer(token),
      data: { legalName: 'Renamed by a role that may not' },
    });
    expect(update.status(), `update as ${email}`).toBe(403);
    const remove = await request.delete(`${API_BASE}/subsidiaries/${target}`, { headers: bearer(token) });
    expect(remove.status(), `delete as ${email}`).toBe(403);
  }
  const after = await (await request.get(`${API_BASE}/subsidiaries/${SUB.energy}`, { headers: bearer(admin) })).json();
  expect(after.legalName).toBe(before.legalName);
  const all = (await (await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(admin) })).json()) as { legalName: string }[];
  expect(all.filter((s) => s.legalName === 'E2E Test Co Refused')).toHaveLength(0);
});

/**
 * The 404-vs-403 rule, decided 2026-07-30 and documented in
 * permissions_and_roles.md §6.2: crossing the TENANT boundary is
 * indistinguishable from "does not exist"; being blocked by your ROLE is a 403.
 * Neither leg had any coverage before WP7 — CROSS_TENANT_SUB was defined in the
 * helpers and never used.
 */
test('out-of-scope access 404s (never 403 — no existence oracle)', async ({ request }) => {
  const token = await getAccessToken(request, ENTRY_EMAIL);

  // A real subsidiary, outside entry's access set. (The seed has one
  // organisation, so this is access-set isolation; cross-ORG isolation is
  // proven at the RLS layer by the audit_log probe.)
  const read = await request.get(`${API_BASE}/subsidiaries/${OUT_OF_SCOPE_SUB}`, {
    headers: bearer(token),
  });
  expect(read.status()).toBe(404);

  // A completely made-up id must be indistinguishable from the above.
  const missing = await request.get(
    `${API_BASE}/subsidiaries/00000000-0000-0000-0000-0000000000ff`,
    { headers: bearer(token) },
  );
  expect(missing.status()).toBe(read.status());

  // Its own grant company reads as missing under its TonyAI Energy membership,
  // and its own company under the central reporter membership (phase3 D3).
  expect((await request.get(`${API_BASE}/subsidiaries/${SUB.logistics}`, { headers: bearer(token, SUB.energy) })).status()).toBe(404);
  expect((await request.get(`${API_BASE}/subsidiaries/${SUB.energy}`, { headers: bearer(token, CENTRAL_REPORTER_MEMBERSHIP) })).status()).toBe(404);
  expect((await request.get(`${API_BASE}/subsidiaries/${SUB.logistics}`, { headers: bearer(token, CENTRAL_REPORTER_MEMBERSHIP) })).status()).toBe(200);

  // The super admin is scoped the same way: TonyAI Trading is outside its
  // companies, and reads as missing. (A Trading record reading as missing to it
  // is `roles-approval-chain.spec.ts`'s fallback case: the seed holds none.)
  const superAdmin = await getAccessToken(request, APPROVER_EMAIL);
  const trading = await request.get(`${API_BASE}/subsidiaries/${SUB.trading}`, { headers: bearer(superAdmin) });
  expect(trading.status()).toBe(404);
  const list = await request.get(`${API_BASE}/activity-records?subsidiaryId=${SUB.trading}&limit=1`, { headers: bearer(superAdmin) });
  if (list.ok()) expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(0);
  else expect(list.status()).toBe(404);
});

test('masterkey cannot write to another organisation (tenant check on update/delete)', async ({
  request,
}) => {
  // Regression guard: update/remove used to check the ROLE only, so a
  // masterkey could edit or delete a subsidiary in another organisation.
  // Every seeded subsidiary belongs to one org, so we use an id that exists
  // for nobody — the same 404 path the tenant check now enforces.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const foreignId = '00000000-0000-0000-0000-0000000000fe';

  const patch = await request.patch(`${API_BASE}/subsidiaries/${foreignId}`, {
    headers: bearer(token),
    data: { legalName: 'Hijacked Ltd' },
  });
  expect(patch.status()).toBe(404);

  const del = await request.delete(`${API_BASE}/subsidiaries/${foreignId}`, {
    headers: bearer(token),
  });
  expect(del.status()).toBe(404);
});

test('a role that decides nothing is refused with 403, not 404 (a standard user or an auditor may not approve)', async ({
  request,
}) => {
  // Decision 2026-07-30: the seat that prepares data does not approve it, and
  // an auditor reads without deciding (INC-2.6 §1). Asserted at the boundary
  // that matters: the record IS visible to these users (so not a 404) — their
  // ROLE simply may not approve it. Uses a seeded record, so no writes and no
  // interaction with the anomaly baseline. Who decides what among the
  // deciding roles is `review-queue.spec.ts`'s and `roles-approval-chain.spec.ts`'s.
  //
  // THE SERIES IS PART OF THE FIXTURE, not an arbitrary pick. WP18 made
  // site-reported months exclusive, so the seed SKIPS the company-level row for
  // six (subsidiary, category, month) tuples — Energy·Electricity and
  // Logistics·Fuel, January through March (`seed.ts`, `siteReportedKeys`). This
  // test asked for Energy·Electricity·January, which is one of them, so
  // `findRecordId` threw before the assertion below ever ran. Natural Gas keeps
  // all twelve company-level months and is in no `LOCATION_ACTIVITY` entry.
  //
  // It broke silently for a reason worth knowing: on a long-lived dev database
  // the yielded row still existed as `voided`, the list endpoint does not
  // filter voided rows, and `approve()` checks role BEFORE status — so the test
  // passed there and failed only after a fresh `pnpm db:reset`.
  for (const email of [ENTRY_EMAIL, AUDITOR_EMAIL, VIEWER_EMAIL]) {
    const token = await getAccessToken(request, email);
    const id = await findRecordId(request, token, {
      subsidiaryId: SUB.energy,
      category: 'Natural Gas',
      periodValue: 'January',
      reportingPeriod: 'monthly',
    });

    const res = await request.post(`${API_BASE}/activity-records/${id}/approve`, {
      headers: bearer(token),
    });
    expect(res.status(), email).toBe(403);
  }
});

// --- Memberships (phase3 design D3, D4; Bug Report v5 items 01 and 03) --------

test('the API resolves the named membership: the role and the scope are the selected company\'s; none named is 409, a foreign one 404', async ({ request }) => {
  const dual = await getAccessToken(request, DUAL_EMAIL);
  const me = async (membership: string | null) => {
    const res = await request.get(`${API_BASE}/me`, { headers: bearer(dual, membership) });
    expect(res.status(), String(membership)).toBe(200);
    return (await res.json()) as AuthUser;
  };
  const companies = async (membership: string) => {
    const res = await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(dual, membership) });
    expect(res.status(), membership).toBe(200);
    return ((await res.json()) as SubsidiaryDTO[]).map((s) => s.id);
  };

  // Two company roles, each a membership: the picker's tiles.
  const unselected = await me(null);
  expect(unselected.selectedMembership).toBeNull();
  expect(unselected.memberships.map((m) => [m.key, m.kind, m.role]).sort()).toEqual(
    [[SUB.gas, 'company', 'super_admin'], [SUB.mfg, 'company', 'standard_user']].sort(),
  );

  // Under TonyAI Gas: a super_admin, in Gas alone.
  const asGas = await me(SUB.gas);
  expect(asGas).toMatchObject({ role: 'super_admin', selectedMembership: SUB.gas, accessibleSubsidiaryIds: [SUB.gas] });
  expect(await companies(SUB.gas)).toEqual([SUB.gas]);
  // Under TonyAI Mfg: a standard user with Electricity, in Mfg alone.
  const asMfg = await me(SUB.mfg);
  expect(asMfg).toMatchObject({ role: 'standard_user', selectedMembership: SUB.mfg, accessibleSubsidiaryIds: [SUB.mfg] });
  expect(asMfg.access).toEqual([expect.objectContaining({ subsidiaryId: SUB.mfg, categories: ['Electricity'] })]);
  expect(await companies(SUB.mfg)).toEqual([SUB.mfg]);
  // The other company's records are not read under the first's membership.
  const crossed = await request.get(`${API_BASE}/activity-records?subsidiaryId=${SUB.mfg}&limit=1`, { headers: bearer(dual, SUB.gas) });
  if (crossed.ok()) expect(((await crossed.json()) as { items: unknown[] }).items).toHaveLength(0);
  else expect(crossed.status()).toBe(404);

  // None named, with several held: refused until one is chosen.
  const none = await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(dual, null) });
  expect(none.status()).toBe(409);
  expect(((await none.json()) as { code: string }).code).toBe('company_selection_required');
  // A membership it does not hold — a company of the organisation, the grant
  // it lacks, a word — reads as an unknown company, never as a forbidden one.
  for (const foreign of [SUB.energy, CENTRAL_REPORTER_MEMBERSHIP, 'not-a-company', '00000000-0000-0000-0000-0000000000ff']) {
    const res = await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(dual, foreign) });
    expect(res.status(), foreign).toBe(404);
    expect(((await res.json()) as { code: string }).code, foreign).toBe('subsidiary_not_found');
  }

  // One membership: nothing to name (reporter@ holds only its central reporter grant).
  const reporter = await getAccessToken(request, REPORTER_EMAIL);
  const alone = await request.get(`${API_BASE}/me`, { headers: bearer(reporter, null) });
  expect(((await alone.json()) as AuthUser).memberships.map((m) => m.key)).toEqual([CENTRAL_REPORTER_MEMBERSHIP]);
  expect((await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(reporter, null) })).status()).toBe(200);
});

test('a masterkey with a company selected lists that company, and still reads another company\'s record by id', async ({ request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const energyRecord = await findRecordId(request, admin, { subsidiaryId: SUB.energy, category: 'Natural Gas', periodValue: 'January', reportingPeriod: 'monthly' });
  // The masterkey's role and the organisation's scope stay; the company only narrows the lists.
  const me = (await (await request.get(`${API_BASE}/me`, { headers: bearer(admin, SUB.mfg) })).json()) as AuthUser;
  expect(me).toMatchObject({ role: 'masterkey', selectedMembership: SUB.mfg });
  const page = await request.get(`${API_BASE}/activity-records?limit=50`, { headers: bearer(admin, SUB.mfg) });
  expect(page.status()).toBe(200);
  const items = ((await page.json()) as { items: Array<{ subsidiaryId: string }> }).items;
  expect(items.length).toBeGreaterThan(0);
  expect(new Set(items.map((r) => r.subsidiaryId))).toEqual(new Set([SUB.mfg]));
  // A single read is not narrowed.
  expect((await request.get(`${API_BASE}/activity-records/${energyRecord}`, { headers: bearer(admin, SUB.mfg) })).status()).toBe(200);
});

test('a person with two company roles chooses one on the picker, works in it with its role, and switches to the other', async ({ page }) => {
  await page.goto('/login');
  await page.locator('#email').fill(DUAL_EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/select-company');

  // One tile per membership: the short name, the initials (no logo in the seed) and the role held there.
  await expect(page.getByTestId('select-company-title')).toHaveText(enCompanySelection.title);
  const tiles = page.getByTestId('select-company-tiles').getByRole('button');
  await expect(tiles).toHaveCount(2);
  const gas = page.getByTestId(`membership-tile-${SUB.gas}`);
  const mfg = page.getByTestId(`membership-tile-${SUB.mfg}`);
  await expect(gas.getByTestId('membership-tile-name')).toHaveText('TonyAI Gas');
  await expect(gas.getByTestId('membership-tile-role')).toHaveText(enUsers.roles.super_admin);
  await expect(gas.getByTestId('membership-tile-initials')).toBeVisible();
  await expect(mfg.getByTestId('membership-tile-name')).toHaveText('TonyAI Mfg');
  await expect(mfg.getByTestId('membership-tile-role')).toHaveText(enUsers.roles.standard_user);
  // No central reporter tile: dual@ holds no grant.
  await expect(page.getByTestId(`membership-tile-${CENTRAL_REPORTER_MEMBERSHIP}`)).toHaveCount(0);

  // A: TonyAI Gas — an administrative tile opens Companies (PR2), its
  // company alone, its super_admin role.
  await gas.click();
  await page.waitForURL((url) => url.pathname === '/subsidiaries');
  await expect(page.getByTestId('company-tree')).toBeVisible();
  await expect(page.getByTestId('current-company')).toHaveText(enNav.workingIn.replace('{company}', 'TonyAI Gas'));
  expect(await storedMembership(page)).toMatchObject({ key: SUB.gas });
  await page.goto('/');
  await expect(page.getByTestId('dashboard-title')).toBeVisible();
  await page.goto(COMPANY_REGISTER_PATH);
  await expect(subsidiaryRows(page)).toHaveCount(1);
  await expect(subsidiaryRows(page).filter({ hasText: 'TonyAI Gas' })).toHaveCount(1);
  await page.goto('/data-entry');
  await expect(page.getByText(`(${enUsers.roles.super_admin})`)).toBeVisible();

  // A reload keeps the company (the tab's own storage): no picker.
  await page.reload();
  await expect(page.getByText(`(${enUsers.roles.super_admin})`)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/data-entry');

  // "Switch company" → B: TonyAI Mfg, and the standard user's role there:
  // a standard user's tile opens the dashboard.
  await page.getByTestId('switch-company').click();
  await page.waitForURL((url) => url.pathname === '/select-company');
  await expect(gas).toContainText(enCompanySelection.current);
  await mfg.click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.getByTestId('dashboard-title')).toBeVisible();
  await expect(page.getByTestId('current-company')).toHaveText(enNav.workingIn.replace('{company}', 'TonyAI Mfg'));
  await page.goto('/subsidiaries');
  await expect(subsidiaryRows(page)).toHaveCount(1);
  await expect(subsidiaryRows(page).filter({ hasText: 'TonyAI Mfg' })).toHaveCount(1);
  await page.goto('/data-entry');
  await expect(page.getByText(`(${enUsers.roles.standard_user})`)).toBeVisible();
});

test('switching company replaces dashboard figures and action items and applies the new role across screens', async ({ page, request }) => {
  const token = await getAccessToken(request, DUAL_EMAIL);
  const me = await request.get(`${API_BASE}/me`, { headers: bearer(token, SUB.gas) });
  expect(me.ok()).toBe(true);
  const { id } = await me.json() as AuthUser;
  const admin = bearer(await getAccessToken(request, ADMIN_EMAIL));
  // Vary pending work independently from the seed. Membership, KPIs and routing are real.
  try {
    const set = await request.put(`${API_BASE}/users/${id}/access`, { headers: admin, data: { access: [
      { subsidiaryId: SUB.logistics, role: 'super_admin', categories: [] },
      { subsidiaryId: SUB.mfg, role: 'standard_user', categories: ['Electricity'] },
    ] } });
    expect(set.ok(), await set.text()).toBe(true);
    await page.route('**/activity-records/metadata?**', route => route.fulfill({ json: { total: 0 } }));
    await page.route('**/fuel-batches/metadata?**', route => route.fulfill({ json: { total: 1 } }));
    await login(page, DUAL_EMAIL, { membership: SUB.logistics });
    const work = page.getByRole('link', { name: enDashboard.alerts.reviewPending });
    // Reseeding preserves a company's edited reporting status. Use its register
    // entry for the pending count and its geography to distinguish the two views.
    const pending = page.locator('[data-slot="card"]').filter({ has: page.getByText('Pending', { exact: true }) });
    const geographies = page.locator('[data-slot="card"]').filter({ has: page.getByText('Geographies', { exact: true }) });
    const expectCompanyKpis = async (companyId: string) => {
      const response = await request.get(`${API_BASE}/subsidiaries/${companyId}`, { headers: admin });
      expect(response.ok()).toBe(true);
      const company: SubsidiaryDTO = await response.json();
      await expect(geographies.locator('[data-slot="badge"]')).toHaveText([`${company.geographyCode}1`]);
      await expect(pending.getByText(company.reportingStatus === 'pending' ? '1' : '0', { exact: true })).toBeVisible();
    };
    await expect(work).toHaveAttribute('href', `/review?tab=batches&subsidiaryId=${SUB.logistics}`);
    await expectCompanyKpis(SUB.logistics);
    await work.click();
    await expect(page.getByTestId('review-tab-batches')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('review-show-all')).toBeVisible();
    await page.goto('/reports');
    await expect(page.getByRole('cell', { name: enCategories.Fuel, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download PDF' })).toBeVisible();
    await page.goto('/users');
    await expect(page.getByRole('button', { name: enUsers.invite })).toBeVisible();
    await page.getByTestId('switch-company').click();
    await page.getByTestId(`membership-tile-${SUB.mfg}`).click();
    // A standard user's tile opens the dashboard (PR2).
    await page.waitForURL((url) => url.pathname === '/');
    await expect(work).toHaveCount(0);
    await expectCompanyKpis(SUB.mfg);
    await page.goto('/review');
    await expect(page.getByText(enReview.gate.title, { exact: true })).toBeVisible();
    await expect(page.getByTestId('review-show-all')).toHaveCount(0);
    await page.goto('/reports');
    await expect(page.getByText(/cannot generate or export reports/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download PDF' })).toHaveCount(0);
    await page.goto('/users');
    await expect(page.getByText(enUsers.forbiddenTitle)).toBeVisible();
    await expect(page.getByRole('button', { name: enUsers.invite })).toHaveCount(0);
  } finally { await resetSeedAccess(request); }
});

test('a single membership is selected at sign-in and the personal selector remains available', async ({ page }) => {
  await page.goto('/login');
  await page.locator('#email').fill(REPORTER_EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.getByTestId('dashboard-title')).toBeVisible();
  await expect(page.getByTestId('select-company-title')).toHaveCount(0);
  await expect.poll(async () => (await storedMembership(page))?.key).toBe(CENTRAL_REPORTER_MEMBERSHIP);
  await page.getByTestId('switch-company').click();
  await expect(page.getByTestId('select-company-title')).toBeVisible();
  await expect(page.getByTestId(`membership-tile-${CENTRAL_REPORTER_MEMBERSHIP}`)).toBeVisible();
});

test('a 409 company_selection_required takes the screen to the picker and drops the stored selection', async ({ page }) => {
  await login(page, DUAL_EMAIL, { membership: SUB.gas });
  expect(await storedMembership(page)).toMatchObject({ key: SUB.gas });
  // The API answers as it does to a request that named no membership.
  await page.route(/\/api\/v1\/subsidiaries(\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ statusCode: 409, code: 'company_selection_required', message: 'Choose the company you work with.' }),
    });
  });
  await page.goto('/subsidiaries');
  await page.waitForURL((url) => url.pathname === '/select-company');
  await page.unroute(/\/api\/v1\/subsidiaries(\?.*)?$/);
  await expect(page.getByTestId('select-company-title')).toBeVisible();
  expect(await storedMembership(page)).toBeNull();
  // Choosing again works as on sign-in.
  await page.getByTestId(`membership-tile-${SUB.mfg}`).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.getByTestId('dashboard-title')).toBeVisible();
});
