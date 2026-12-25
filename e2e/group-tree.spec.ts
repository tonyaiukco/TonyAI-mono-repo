import { checkDeletionOnly } from './location-copy';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { SubsidiaryDTO, UserSummaryDTO } from '@tonyai/shared-types';
import enSelection from '../apps/web/messages/en/companySelection.json';
import enUsers from '../apps/web/messages/en/users.json';
import enSubsidiaries from '../apps/web/messages/en/subsidiaries.json';
import enOnboarding from '../apps/web/messages/en/onboarding.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  E2E_PERIOD,
  E2E_YEAR,
  ENTRY_EMAIL,
  SUB,
  bearer,
  createCommittedRecord,
  deleteCompanyWithFacilities,
  deleteRecordsAsService,
  getAccessToken,
  listAllPages,
  login,
  recordDeciderEmail,
  resetSeedAccess,
  storeAssociate,
  COMPANY_REGISTER_PATH,
} from './helpers';

/**
 * The group tree end to end (inc26-group-tree, tasks 8.1–8.4): a masterkey's
 * branch nested on the company screen with its roll-up, a move and the tree's
 * refusals; an associate kept out of every picker and every figure; a
 * super_admin's child company granted to its creator, with a standard user's
 * record routed to it; a super_admin declaring its own company in the open
 * boundary version; and the consolidation approach in a live report.
 *
 * Every node is created by the spec and deleted in its own `finally`
 * (facilities first: a company with one is not deleted, RD9). Records live
 * in the quarterly space of `E2E_YEAR`, in companies made here.
 */

/** A request as `token`'s person under `membership` (`bearer`; left out, its default). */
async function api<T>(
  request: APIRequestContext,
  token: string,
  method: 'get' | 'post' | 'patch' | 'put' | 'delete',
  path: string,
  data?: unknown,
  membership?: string,
) {
  const res = await request[method](`${API_BASE}${path}`, { headers: bearer(token, membership), ...(data === undefined ? {} : { data }) });
  const text = await res.text();
  return { status: res.status(), json: (text ? JSON.parse(text) : null) as T };
}

async function node(request: APIRequestContext, token: string, body: Record<string, unknown>): Promise<SubsidiaryDTO> {
  // Phase 3 (item 08): a company states a short name and a sector; a sector group neither.
  const named = body.nodeType === 'sector_group' ? {} : { tradingName: body.legalName, sector: 'E2E' };
  const res = await api<SubsidiaryDTO>(request, token, 'post', '/subsidiaries', { geographyCode: 'TR', ...named, ...body });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}

async function rootOf(request: APIRequestContext, token: string): Promise<SubsidiaryDTO> {
  const list = (await api<SubsidiaryDTO[]>(request, token, 'get', '/subsidiaries')).json;
  const root = list.find((s) => s.nodeType === 'holding');
  expect(root, 'the seed organisation has its root').toBeTruthy();
  return root as SubsidiaryDTO;
}

/** The register's create dialog (Phase 3, item 08): names, sector and parent company; type and place follow. */
async function createInDialog(page: Page, legalName: string, shortName: string, sector: string, parent: string) {
  await page.getByRole('button', { name: 'Add Subsidiary' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#register-company-legal-name').fill(legalName);
  await dialog.locator('#register-company-short-name').fill(shortName);
  await dialog.getByRole('combobox', { name: enSubsidiaries.form.sector }).click();
  await page.getByRole('option', { name: sector, exact: true }).click();
  await dialog.getByRole('combobox', { name: enSubsidiaries.form.parent }).click();
  await page.getByRole('option', { name: parent, exact: true }).click();
  // No status, share percent or associate control any more.
  await expect(dialog.getByText(enSubsidiaries.tree.sharePercent)).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/subsidiaries\/[0-9a-f-]{36}$/);
  return page.url().split('/').pop() as string;
}

/** Bottom-up: a node with a child is not deleted. */
async function teardown(request: APIRequestContext, token: string, ids: string[]) {
  for (const id of [...ids].reverse()) await deleteCompanyWithFacilities(request, token, id);
}

test('a masterkey builds a branch; the register lists its companies with their sector and parent company, never the sector group; a move, a cycle and a delete with a child (8.1; Phase 3, item 10)', async ({ page, request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const root = await rootOf(request, token);
  const made: string[] = [];
  try {
    const subHolding = await node(request, token, { legalName: 'E2E Tree Sub-holding', nodeType: 'sub_holding', parentId: root.id });
    made.push(subHolding.id);
    const sectorGroup = await node(request, token, { legalName: 'E2E Tree Sector', nodeType: 'sector_group', parentId: subHolding.id });
    made.push(sectorGroup.id);
    const company = await node(request, token, { legalName: 'E2E Tree Company', nodeType: 'company', parentId: sectorGroup.id });
    made.push(company.id);

    // The child company through the create dialog: its parent company picked, its type follows (design D6).
    await login(page, ADMIN_EMAIL);
    await page.goto('/subsidiaries');
    // A masterkey's form offers the logo.
    await page.getByRole('button', { name: 'Add Subsidiary' }).click();
    await expect(page.getByRole('dialog').locator('#register-company-logo')).toHaveCount(1);
    await page.keyboard.press('Escape');
    const childId = await createInDialog(page, 'E2E Tree Child', 'E2E Child', 'E2E Tree Sector', 'E2E Tree Company');
    made.push(childId);
    await expect(page.getByTestId('group-tree-card')).toContainText(enSubsidiaries.tree.types.child_company);

    // The register: companies only, sector and parent company derived (design
    // D9) — the List view of Companies since PR2 (task 3.3).
    await page.goto(COMPANY_REGISTER_PATH);
    await expect(page.getByTestId(`register-row-${sectorGroup.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`register-row-${company.id}`).getByTestId('register-sector')).toHaveText('E2E Tree Sector');
    // The nearest company above, passing over the sector group.
    await expect(page.getByTestId(`register-row-${company.id}`).getByTestId('register-parent')).toHaveText('E2E Tree Sub-holding');
    await expect(page.getByTestId(`register-row-${childId}`).getByTestId('register-parent')).toHaveText('E2E Tree Company');
    // Filtering by the sector lists its companies alone.
    await page.getByTestId('register-sector-filter').click();
    await page.getByRole('option', { name: 'E2E Tree Sector', exact: true }).click();
    await expect(page.getByTestId(`register-row-${company.id}`)).toBeVisible();
    await expect(page.getByTestId(`register-row-${childId}`)).toBeVisible();
    await expect(page.getByTestId(`register-row-${root.id}`)).toHaveCount(0);
    // A row opens the company's page.
    await page.getByTestId(`register-row-${company.id}`).getByRole('cell').first().click();
    await expect(page).toHaveURL(new RegExp(`/subsidiaries/${company.id}$`));

    // An empty company moves; the tree refuses a cycle and a delete with a child.
    const empty = await node(request, token, { legalName: 'E2E Tree Empty' });
    made.push(empty.id);
    const moved = await api<SubsidiaryDTO>(request, token, 'patch', `/subsidiaries/${empty.id}`, { parentId: sectorGroup.id });
    expect(moved.status).toBe(200);
    expect(moved.json.parentId).toBe(sectorGroup.id);
    const beneath = await node(request, token, { legalName: 'E2E Tree Sub-holding 2', nodeType: 'sub_holding', parentId: subHolding.id });
    made.splice(1, 0, beneath.id);
    const cycle = await api<{ code: string }>(request, token, 'patch', `/subsidiaries/${subHolding.id}`, { parentId: beneath.id });
    expect([cycle.status, cycle.json.code]).toEqual([409, 'tree_cycle']);
    const del = await api<{ code: string; message: string }>(request, token, 'delete', `/subsidiaries/${company.id}`);
    expect([del.status, del.json.code]).toEqual([409, 'deletion_has_children']);
  } finally {
    await teardown(request, token, made);
  }
});

test('a stored associate is kept out of the pickers and the figures, named in the exclusions note; no write makes a company an associate (8.2; Phase 3, item 08)', async ({ page, request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const associate = await node(request, token, { legalName: 'E2E Tree Associate' });
  await storeAssociate(associate.id, 20);
  try {
    const record = await api<{ code: string }>(request, token, 'post', '/activity-records', {
      subsidiaryId: associate.id, locationId: null, reportingYear: E2E_YEAR, reportingPeriod: E2E_PERIOD,
      periodValue: 'Q1', category: 'Electricity', activityValue: 10, activityUnit: 'kWh', varianceReason: null, input: null,
    });
    expect([record.status, record.json.code]).toEqual([409, 'entity_closed_to_data_entry']);
    // No write makes a company an associate any more: refused as invalid.
    const tick = await api<{ code: string }>(request, token, 'patch', `/subsidiaries/${SUB.energy}`, { control: 'associate' });
    expect(tick.status).toBe(400);
    const share = await api<{ code: string }>(request, token, 'patch', `/subsidiaries/${SUB.energy}`, { sharePercent: 90 });
    expect(share.status).toBe(400);

    await login(page, ADMIN_EMAIL);
    await page.goto(COMPANY_REGISTER_PATH);
    await expect(page.getByTestId(`register-row-${associate.id}`)).toContainText(enSubsidiaries.tree.associateLabel);
    const note = page.getByTestId('boundary-exclusions');
    // The whole sentence, share formatted: a bare '20' matched any number.
    await expect(note).toContainText(
      enSubsidiaries.exclusions.itemShare.replace('{name}', 'E2E Tree Associate').replace('{share}', '20'),
    );

    // The access picker of an invitation lists neither it nor the seed's sector group.
    await page.goto('/users');
    await page.getByRole('button', { name: enUsers.invite }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('checkbox', { name: 'TonyAI Energy A.Ş.' })).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'E2E Tree Associate' })).toHaveCount(0);
    await expect(dialog.getByRole('checkbox', { name: 'TonyAI Energy & Utilities Group' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Data Entry offers neither.
    await page.goto('/data-entry');
    const field = page.locator('div.space-y-2', { has: page.getByText('Subsidiary', { exact: true }) });
    await field.getByRole('combobox').click();
    await expect(page.getByRole('option', { name: 'TonyAI Energy (TR)', exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: /E2E Tree Associate/ })).toHaveCount(0);
    await expect(page.getByRole('option', { name: /Utilities Group/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
  } finally {
    await teardown(request, token, [associate.id]);
  }
});

test("a super_admin creates a child company under its own, is granted it alone, and decides its standard user's record there (8.3)", async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  let childId: string | null = null;
  let recordId: string | null = null;
  try {
    // Under its role in TonyAI Gas, the parent (phase3 design D3).
    await login(page, APPROVER_EMAIL, { membership: SUB.gas });
    await page.goto('/subsidiaries');
    // No logo field: a super_admin may not set a company's logo (review P2).
    await page.getByRole('button', { name: 'Add Subsidiary' }).click();
    await expect(page.getByRole('dialog').locator('#register-company-legal-name')).toBeVisible();
    await expect(page.getByRole('dialog').locator('#register-company-logo')).toHaveCount(0);
    await page.keyboard.press('Escape');
    // A super_admin reads no sector group: the form offers the suggested sector names.
    childId = await createInDialog(page, 'E2E Tree SA Child', 'E2E SA Child', enOnboarding.sectorGroups.suggestions.naturalGas, 'TonyAI Gas Ltd.');
    await expect(page.getByTestId('group-tree-card')).toContainText(enUsers.roles.super_admin);

    // Granted to its creator in the same step, and to nobody else.
    const users = await listAllPages<UserSummaryDTO>(request, admin, '/users');
    const holders = users.filter((u) => u.access.some((g) => g.subsidiaryId === childId)).map((u) => u.email);
    expect(holders).toEqual([APPROVER_EMAIL]);

    // The super_admin assigns the standard user to it (within its own companies),
    // under its role in the child company it now holds.
    const approver = await getAccessToken(request, APPROVER_EMAIL);
    const entry = users.find((u) => u.email === ENTRY_EMAIL) as UserSummaryDTO;
    const assigned = await api(
      request,
      approver,
      'put',
      `/users/${entry.id}/access`,
      { access: [{ subsidiaryId: childId, categories: ['Water'] }] },
      childId,
    );
    expect(assigned.status, JSON.stringify(assigned.json)).toBe(200);

    // The standard user's submitted record there awaits that super_admin.
    recordId = await createCommittedRecord(request, await getAccessToken(request, ENTRY_EMAIL), {
      subsidiaryId: childId, category: 'Water', periodValue: 'Q2', activityValue: 30, activityUnit: 'cubic_metres',
      activityType: null, varianceReason: 'e2e: group tree lane', membership: childId,
    });
    expect(await recordDeciderEmail(request, recordId)).toBe(APPROVER_EMAIL);
  } finally {
    if (recordId) await deleteRecordsAsService(request, [recordId]);
    await resetSeedAccess(request);
    if (childId) await deleteCompanyWithFacilities(request, admin, childId);
  }
});

test("a super_admin declares its own company in the masterkey's open version and cannot confirm it; the approach reaches the live report (8.4)", async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  const year = 2032; // a year no other spec's boundary uses
  try {
    const cell = { subsidiaryId: SUB.gas, locationId: null, category: 'Electricity', applicability: 'included' };
    const path = `/boundary-declarations/${year}/cells`;
    const put = await api(request, approver, 'put', path, cell, SUB.gas);
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    const other = await api<{ code: string }>(request, approver, 'put', path, { ...cell, subsidiaryId: SUB.trading }, SUB.gas);
    expect([other.status, other.json.code]).toEqual([404, 'subsidiary_not_found']);
    expect((await api(request, approver, 'post', '/year-closures', { scope: 'organisation', reportingYear: year, exclusions: [] }, SUB.gas)).status).toBe(403);

    // The masterkey changes the approach; the live report's methodology states it.
    expect((await api(request, admin, 'patch', '/organisation/consolidation-approach', { consolidationApproach: 'financial_control' })).status).toBe(200);
    await login(page, ADMIN_EMAIL);
    await page.goto('/reports');
    await expect(page.getByTestId('report-preview-subtitle')).toBeVisible();
    await expect(page.getByTestId('report-consolidation')).toHaveCount(0);
    const meta = await api<{ consolidationApproach: string }>(request, admin, 'get', `/reports/meta?year=${E2E_YEAR}`);
    expect(meta.status).toBe(200);
    expect(meta.json.consolidationApproach).toBe('financial_control');
  } finally {
    await api(request, admin, 'patch', '/organisation/consolidation-approach', { consolidationApproach: 'operational_control' });
  }
});

test("a location states a type and a city; in Turkish the register names the associate and the approach; a super_admin's boundary screen edits only its own companies (6.4, 6.6, 7.2; Phase 3, items 09 and 10)", async ({ page, request, browser }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const year = E2E_YEAR;
  for (const s of (await api<SubsidiaryDTO[]>(request, admin, 'get', '/subsidiaries')).json) {
    if (s.legalName === 'E2E Tree Facility Co') await deleteCompanyWithFacilities(request, admin, s.id);
  }
  const company = await node(request, admin, { legalName: 'E2E Tree Facility Co' });
  try {
    // A location with a type and a city; a stored one without a type is saved without choosing one (item 09).
    await login(page, ADMIN_EMAIL);
    await page.goto(`/subsidiaries/${company.id}`);
    await page.getByLabel(enSubsidiaries.locations.name, { exact: true }).fill('E2E Tree Station');
    await expect(page.getByTestId('gas-composition-card')).toHaveCount(0);
    // Opened from the middle of the window: from its bottom edge the ten types run past it.
    const typeField = page.getByRole('combobox', { name: enSubsidiaries.locations.type });
    await typeField.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await typeField.click();
    await page.getByRole('option', { name: enSubsidiaries.locations.types.station, exact: true }).click();
    await expect(page.getByRole('combobox', { name: enSubsidiaries.locations.type })).toHaveText(enSubsidiaries.locations.types.station);
    await page.getByLabel(enSubsidiaries.locations.city, { exact: true }).fill('Ankara');
    await page.getByRole('button', { name: enSubsidiaries.locations.add }).click();
    await expect(page.getByText(enSubsidiaries.locations.added)).toBeVisible();
    await expect(page.getByTestId('location-row').filter({ hasText: 'E2E Tree Station' })).toContainText(`${enSubsidiaries.locations.types.station} · Ankara`);
    const menuTrigger = page.getByTestId('location-row').filter({ hasText: 'E2E Tree Station' }).locator('[aria-haspopup=menu]');
    await expect(menuTrigger).toHaveCount(1);
    await menuTrigger.click();
    await checkDeletionOnly(page.getByRole('menu'));
    await page.keyboard.press('Escape');
    await expect(menuTrigger).toBeFocused();
    const [site] = (await api<{ id: string; locationType: string | null; city: string | null; geographyCode: string }[]>(request, admin, 'get', `/locations?subsidiaryId=${company.id}`)).json;
    expect(site).toMatchObject({ locationType: 'station', city: 'Ankara', geographyCode: 'TR' });
    // A new location states a type: refused without one.
    const typeless = await api<{ code: string }>(request, admin, 'post', '/locations', { subsidiaryId: company.id, name: 'E2E Tree Typeless' });
    expect(typeless.status).toBe(400);
    await page.getByRole('button', { name: enSubsidiaries.locations.edit }).first().click();
    await page.getByLabel(enSubsidiaries.locations.city, { exact: true }).fill('Ankara');
    await page.getByRole('button', { name: enSubsidiaries.locations.save }).click();
    await expect(page.getByText(enSubsidiaries.locations.updated)).toBeVisible();
    expect((await api<{ city: string | null; locationType: string | null }>(request, admin, 'get', `/locations/${site.id}`)).json).toMatchObject({ city: 'Ankara', locationType: 'station' });

    // The site created in this session is immediately selectable for manual entry.
    const selection = await api(request, admin, 'put', `/boundary-declarations/${year}/cells`, {
      subsidiaryId: company.id, locationId: null, category: 'Electricity', applicability: 'included',
    });
    expect(selection.status).toBe(200);
    await page.goto(`/data-entry?subsidiaryId=${company.id}&category=Electricity&year=2026`);
    const locationPicker = page.locator('div.space-y-2').filter({ has: page.getByText('Location', { exact: true }) }).last().getByRole('combobox');
    await locationPicker.click();
    await page.getByRole('option', { name: /E2E Tree Station/ }).click();
    await expect(locationPicker).toContainText('E2E Tree Station');
    await expect(page.getByText(/Factor geography:/)).toContainText('(location)');

    // The register in Turkish: no sector group row, the associate label, the approach.
    expect((await api(request, admin, 'patch', '/me/preferences', { language: 'tr' })).status).toBe(200);
    await page.goto(COMPANY_REGISTER_PATH);
    await expect(page.getByTestId(`register-row-${SUB.sectorGroup}`)).toHaveCount(0);
    await expect(page.getByTestId(`register-row-${SUB.childCompany}`)).toBeVisible();
    await expect(page.getByTestId(`register-row-${SUB.associate}`)).toContainText('Öz kaynak — Kapsam 1/2 dışı');
    await expect(page.getByTestId('consolidation-card')).toContainText('Operasyonel kontrol');
    await expect(page.getByTestId('boundary-exclusions')).toContainText('Bosphorus Associates A.Ş.');
    await expect(page.getByText('Üst düğüm')).toHaveCount(0);
    await api(request, admin, 'patch', '/me/preferences', { language: 'en' });

    // The masterkey's boundary screen offers every company that holds records
    // and no closed node — the anchor the super_admin's absences below lack
    // (a super_admin is never granted a closed node at all).
    const mk = await browser.newContext();
    try {
      const mkPage = await mk.newPage();
      await login(mkPage, ADMIN_EMAIL);
      await mkPage.goto(`/inventory-boundary?year=${year}`);
      await expect(mkPage.getByTestId('boundary-table-row').filter({ hasText: /TonyAI Trading/ })).toBeVisible();
      await expect(mkPage.getByTestId('boundary-table-row').filter({ hasText: /TonyAI Energy Services/ })).toBeVisible();
      await expect(mkPage.getByTestId('boundary-table-row').filter({ hasText: /(Bosphorus|TonyAI Energy & Utilities)/ })).toHaveCount(0);
    } finally {
      await mk.close();
    }

    // The super_admin's boundary screen, in a browser of its own (the Turkish
    // session above keeps its locale): its companies declarable, no confirm or delete.
    const context = await browser.newContext();
    try {
      const sa = await context.newPage();
      // Under its role in TonyAI Gas: the screen offers the selected company (phase3 design D4).
      await login(sa, APPROVER_EMAIL, { membership: SUB.gas });
      await sa.goto(`/inventory-boundary?year=${year}`);
      await expect(sa.getByTestId('boundary-table-row').filter({ hasText: /TonyAI Gas/ })).toBeVisible();
      await expect(sa.getByTestId('boundary-table-row').filter({ hasText: /TonyAI Trading/ })).toHaveCount(0);
      await expect(sa.getByRole('button', { name: /Bosphorus|Utilities Group/ })).toHaveCount(0);
      await expect(sa.getByRole('button', { name: 'Confirm version' })).toHaveCount(0);
      await expect(sa.getByRole('button', { name: 'Delete version' })).toHaveCount(0);
    } finally {
      await context.close();
    }
  } finally {
    await api(request, admin, 'patch', '/me/preferences', { language: 'en' });
    await deleteCompanyWithFacilities(request, admin, company.id);
  }
});

test("a read-only reader opens an associate's page from the register (owner review of WP7; Phase 3, item 10)", async ({ page }) => {
  // The register lists companies without figures since Phase 3 (design D9);
  // the roll-up stays where the figures are read.
  const context = await page.context().browser()!.newContext();
  try {
    const auditor = await context.newPage();
    await login(auditor, AUDITOR_EMAIL);
    await auditor.goto(COMPANY_REGISTER_PATH);
    await auditor.getByTestId(`register-row-${SUB.associate}`).getByRole('cell').first().click();
    await expect(auditor).toHaveURL(new RegExp(`/subsidiaries/${SUB.associate}$`));
    await expect(auditor.getByTestId('ghg-basis')).toHaveText(enSubsidiaries.tree.ghgBasisAssociate);
    await expect(auditor.getByText(enSubsidiaries.tree.associateClosed)).toBeVisible();
    // No users card for a reader who may not read the users list.
    await expect(auditor.getByTestId('company-users-card')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("a link to a closed node selects nothing and applies nothing; the review queue offers no closed node (owner's fourth review of WP7)", async ({ page }) => {
  await login(page, ADMIN_EMAIL);
  await page.goto(`/data-entry?subsidiaryId=${SUB.associate}&category=Water&year=2026`);
  await expect(page.getByText('That subsidiary is not available to you.')).toBeVisible();
  const field = (label: string) => page.locator('div.space-y-2', { has: page.getByText(label, { exact: true }) }).getByRole('combobox');
  // Never another company's form filled with the link's category.
  await expect(field('Subsidiary')).not.toContainText(/TonyAI|Bosphorus/);
  await expect(field('Category')).not.toContainText('Water');
  // The positive anchor: a company that holds records is still offered.
  await field('Subsidiary').click();
  await expect(page.getByRole('option', { name: /^TonyAI Energy \(TR\)/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /Bosphorus|Utilities Group/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.goto('/review');
  await page.getByRole('combobox').filter({ hasText: 'All subsidiaries' }).click();
  await expect(page.getByRole('option', { name: /^TonyAI Energy/ }).first()).toBeVisible();
  await expect(page.getByRole('option', { name: /Bosphorus|Utilities Group/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
});

test("a deleted associate leaves the exclusions note at once, even when the list's re-read fails (owner's fifth review of WP7)", async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const roots = (await api<SubsidiaryDTO[]>(request, admin, 'get', '/subsidiaries')).json.filter((s) => s.nodeType === 'holding');
  const associate = await node(request, admin, { legalName: 'E2E Tree Short-lived Associate', nodeType: 'company', parentId: roots[0].id, locations: [] });
  await storeAssociate(associate.id);
  try {
    await login(page, ADMIN_EMAIL);
    await page.goto(COMPANY_REGISTER_PATH);
    const note = page.getByTestId('boundary-exclusions');
    await expect(note).toContainText('E2E Tree Short-lived Associate');
    // The company list's own re-read fails after the delete (its facilities read answers 503).
    await page.route('**/api/v1/locations**', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"statusCode":503,"code":"internal_error","message":"unavailable"}' }));
    const row = page.getByTestId(`register-row-${associate.id}`);
    await row.locator('summary').click();
    await row.getByRole('button', { name: enSelection.deletion.remove, exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: enSelection.deletion.remove, exact: true }).click();
    await expect(page.getByText(enSubsidiaries.list.deleted)).toBeVisible();
    // Gone from the register at once too (owner's sixth review, P2).
    await expect(page.getByTestId(`register-row-${associate.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`register-row-${SUB.energy}`)).toBeVisible();
    // Its locations unread: a count it does not know is a dash, not 0 (owner's seventh review, P3).
    await expect(page.getByTestId(`register-row-${SUB.energy}`).getByRole('cell').nth(4)).toHaveText('—');
    await expect(note).not.toContainText('E2E Tree Short-lived Associate');
    await expect(note).toContainText('Bosphorus Associates A.Ş.');
  } finally {
    await page.unroute('**/api/v1/locations**');
    const left = (await api<SubsidiaryDTO[]>(request, admin, 'get', '/subsidiaries')).json.find((s) => s.id === associate.id);
    if (left) await api(request, admin, 'delete', `/subsidiaries/${associate.id}`);
  }
});

test('the gas reviewer follows companies and locations into and out of the selected branch', async ({ page, request }) => {
  test.setTimeout(180_000);
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const token = await getAccessToken(request, APPROVER_EMAIL);
  const made: string[] = [];
  const run = Date.now().toString(36);
  const child = async (legalName: string, parentId: string) => {
    const created = await node(request, admin, { legalName: `${legalName} ${run}`, parentId, nodeType: 'child_company' });
    made.push(created.id);
    return created.id;
  };
  try {
    const gas = await child('Sınamacı Doğal Gaz', SUB.gas);
    const ornega = await child('Ornega', gas);
    const cagdas = await child('ÇAĞDAŞ', gas);
    const guney = await child('Ornega Güney', ornega);
    const kuzey = await child('Ornega Kuzey', ornega);
    const kurgugaz = await child('Kurgugaz', cagdas);
    const suslu = await child('Süslügaz', cagdas);
    const corak = await child('Çorakgaz', cagdas);
    const moving = await child('E2E movable gas company', SUB.mfg);
    const reviewer = (await listAllPages<UserSummaryDTO>(request, admin, '/users')).find(user => user.email === APPROVER_EMAIL)!;
    const assigned = await api(request, admin, 'put', '/users/' + reviewer.id + '/access', {
      access: [{ subsidiaryId: gas, role: 'super_admin', categories: [] }],
    }, gas);
    expect(assigned.status).toBe(200);
    const get = (path: string) => api(request, token, 'get', path, undefined, gas);
    await login(page, APPROVER_EMAIL, { membership: gas });
    await page.goto('/subsidiaries');
    for (const id of [gas, ornega, cagdas, guney, kuzey, kurgugaz, suslu, corak]) {
      await expect(page.getByTestId('tree-node-' + id)).toBeVisible();
    }
    const hiddenBranch = page.getByRole('button', { name: `Hide what is under Sınamacı Doğal Gaz ${run}` });
    await hiddenBranch.click();
    await expect(page.getByTestId('tree-node-' + guney)).toHaveCount(0);
    const search = page.getByRole('searchbox');
    await search.fill('E2E movable gas company');
    await expect(page.getByText(enSubsidiaries.chart.noResults)).toBeVisible();
    await search.fill('Ornega Güney');
    await page.getByRole('button', { name: new RegExp(`Ornega Güney ${run}`) }).click();
    await expect(page.getByTestId('tree-panel-name')).toHaveText(`Ornega Güney ${run}`);
    await page.goto('/users');
    await page.getByTestId('users-view-tree').click();
    await expect(page.getByTestId('tree-node-' + kurgugaz)).toBeVisible();
    await expect(page.getByTestId('tree-node-' + moving)).toHaveCount(0);
    await page.goto(COMPANY_REGISTER_PATH);
    for (const id of [gas, ornega, cagdas, guney, kuzey, kurgugaz, suslu, corak]) {
      await expect(page.getByTestId('register-row-' + id)).toBeVisible();
    }
    const location = await api<{ id: string }>(request, admin, 'post', '/locations', {
      subsidiaryId: moving, name: 'E2E movable station', locationType: 'station',
    });
    expect(location.status).toBe(201);
    const kurgugazSite = await api<{ id: string }>(request, admin, 'post', '/locations', {
      subsidiaryId: kurgugaz, name: 'Kurgugaz station', locationType: 'station',
    });
    expect(kurgugazSite.status).toBe(201);
    await page.goto('/data-entry?subsidiaryId=' + kurgugaz + '&category=Electricity&year=2026');
    const companyPicker = page.locator('div.space-y-2').filter({ has: page.getByText('Subsidiary', { exact: true }) }).last().getByRole('combobox');
    await companyPicker.click();
    for (const name of ['Ornega', 'ÇAĞDAŞ', 'Ornega Kuzey', 'Ornega Güney', 'Kurgugaz', 'Süslügaz', 'Çorakgaz']) {
      await expect(page.getByRole('option', { name: `${name} ${run} (TR)`, exact: true })).toBeVisible();
    }
    await page.keyboard.press('Escape');
    const locationPicker = page.locator('div.space-y-2').filter({ has: page.getByText('Location', { exact: true }) }).last().getByRole('combobox');
    await locationPicker.click();
    await expect(page.getByRole('option', { name: /Kurgugaz station/ })).toBeVisible();
    await page.goto(COMPANY_REGISTER_PATH);
    const move = async (parent: string) => {
      const res = await api(request, admin, 'post', '/company-tree/move', { target: { kind: 'company', id: moving }, newParentId: parent });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      await page.reload();
    };
    expect((await get('/locations/' + location.json.id)).status).toBe(404);
    await move(kurgugaz);
    await expect(page.getByTestId('register-row-' + moving)).toBeVisible();
    expect((await get('/locations/' + location.json.id)).status).toBe(200);
    expect((await get('/locations/' + kurgugazSite.json.id)).status).toBe(200);
    await move(SUB.mfg);
    await expect(page.getByTestId('register-row-' + moving)).toHaveCount(0);
    expect((await get('/locations/' + location.json.id)).status).toBe(404);
    expect((await get('/subsidiaries/' + moving)).status).toBe(404);
  } finally {
    await teardown(request, admin, made);
  }
});

test('a holding panel creates and renames an empty sector group and adds a company to that exact group', async ({ page, request }) => {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const root = await rootOf(request, admin);
  const name = 'E2E Test Co Group ' + Date.now().toString(36);
  const renamed = name + ' renamed';
  const made: string[] = [];
  let releaseRegister!: () => void;
  const registerDelay = new Promise<void>(resolve => { releaseRegister = resolve; });
  try {
    await login(page, ADMIN_EMAIL);
    await page.route('**/api/v1/locations?includeRetired=true', async route => {
      await registerDelay;
      await route.continue();
    });
    const initialList = page.waitForResponse(r => r.url().endsWith('/subsidiaries') && r.request().method() === 'GET');
    await page.goto('/subsidiaries');
    await initialList;
    await page.getByTestId('tree-node-' + root.id).click();
    await page.getByLabel(enSubsidiaries.chart.groupName).fill(name);
    // Hold the real POST response until the originating form is unmounted.
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/v1/subsidiaries', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      const group: SubsidiaryDTO = await response.json();
      made.push(group.id);
      await delayed;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await page.getByRole('button', { name: enSubsidiaries.chart.addGroup }).click();
      await expect.poll(() => made.length).toBe(1);
      await page.getByTestId('tree-node-' + SUB.energy).click();
      await expect(page.getByLabel(enSubsidiaries.chart.groupName)).toHaveCount(0);
    } finally {
      release();
    }
    const groupId = made[0];
    await page.getByTestId('tree-node-' + root.id).click();
    await expect(page.getByTestId('tree-node-' + groupId)).toHaveCount(0);
    await expect(page.getByTestId('panel-node-' + groupId)).toHaveText(name);

    // Let the older register refresh complete while the new group's form is open.
    await page.getByTestId('panel-node-' + groupId).click();
    await page.getByTestId('tree-action-add_company').click();
    const firstDialog = page.getByRole('dialog');
    const chosenSector = firstDialog.getByRole('combobox', { name: enSubsidiaries.form.sector });
    await expect(chosenSector).toHaveText(name);
    const topButton = page.locator('button').filter({ hasText: enSubsidiaries.list.add });
    await expect(topButton).toBeDisabled();
    releaseRegister();
    await expect(topButton).toBeEnabled();
    await expect(chosenSector).toHaveText(name);
    await firstDialog.getByRole('button', { name: 'Cancel' }).click();

    await topButton.click();
    const topDialog = page.getByRole('dialog');
    await topDialog.getByRole('combobox', { name: enSubsidiaries.form.sector }).click();
    await expect(page.getByRole('option', { name, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await topDialog.getByRole('button', { name: 'Cancel' }).click();

    await page.getByTestId('tree-action-rename').click();
    await page.locator('#tree-rename-legal').fill(renamed);
    await page.getByRole('button', { name: enSubsidiaries.companyTree.rename.submit }).click();
    await expect(page.getByTestId('tree-panel-name')).toHaveText(renamed);
    await page.getByTestId('tree-action-add_company').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('combobox', { name: enSubsidiaries.form.sector })).toHaveText(renamed);
    await dialog.getByTestId('register-company-legal-name').fill(name + ' company');
    await dialog.getByTestId('register-company-short-name').fill(name + ' company');
    const created = page.waitForResponse(r => r.url().endsWith('/subsidiaries') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Create' }).click();
    const result = await created;
    expect(result.status()).toBe(201);
    const child: SubsidiaryDTO = await result.json();
    made.push(child.id);
    expect(child.parentId).toBe(groupId);
    await page.waitForURL(url => url.pathname === '/subsidiaries/' + child.id);
    for (const path of ['/subsidiaries', '/users?view=tree']) {
      await page.goto(path);
      await expect(page.getByTestId('tree-node-' + child.id)).toContainText(renamed);
      await expect(page.getByTestId('chart-legend').getByText(renamed, { exact: true })).toBeVisible();
    }
  } finally {
    releaseRegister();
    await teardown(request, admin, made);
  }
});
