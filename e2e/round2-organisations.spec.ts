import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  ORGANISATION_HEADER,
  REGISTRATION_CONSENT_VERSION,

  type CompanyTreeDTO,
  type SubsidiaryDTO,
} from '@tonyai/shared-types';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import trCompanySelection from '../apps/web/messages/tr/companySelection.json';
import enGeography from '../apps/web/messages/en/geography.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  E2E_REGISTRATION_PREFIX,
  E2E_INVITED_PREFIX,
  removeE2EInvitedAccounts,
  SUB,
  acceptInvitationAsNewAccount,
  bearer,
  cleanupE2ERegistrations,
  finishOnboarding,
  getAccessToken,
  login,
  organisationsNamed,
  registeredAccount,
  registrationInvitePath,
  designateRegistrationFixtureAsStaff,
} from './helpers';

const run = Date.now().toString(36);
const firstName = `${E2E_REGISTRATION_PREFIX}orgs-${run}`;
const secondName = `${E2E_REGISTRATION_PREFIX}orgs-second-${run}`;
const secondShort = `E2E Org Two ${run}`;
const email = `e2e-orgs-${run}@tonyai.local`;
const password = `orgs-${run}-pass`;

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ request }) => cleanupE2ERegistrations(request));
test.afterAll(async ({ request }) => {
  await cleanupE2ERegistrations(request);
  await removeE2EInvitedAccounts(request);
});

/** A request as `token`'s person inside one organisation (`ORGANISATION_HEADER`), no company named. */
function inOrganisation(token: string, organisationId: string): Record<string, string> {
  return { ...bearer(token, null), [ORGANISATION_HEADER]: organisationId };
}

/** The organisation's company tree as its masterkey reads it, reduced to what a change would move. */
async function treeShape(request: APIRequestContext, token: string, organisationId: string) {
  const res = await request.get(`${API_BASE}/company-tree`, { headers: inOrganisation(token, organisationId) });
  expect(res.status(), await res.text()).toBe(200);
  const tree = (await res.json()) as CompanyTreeDTO;
  expect(tree.organisationId).toBe(organisationId);
  return tree.nodes
    .map((n) => ({ kind: n.kind, id: n.id, parentId: n.parentId, name: n.name, active: n.active }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function rootCompanyOf(request: APIRequestContext, token: string, organisationId: string): Promise<SubsidiaryDTO> {
  const res = await request.get(`${API_BASE}/subsidiaries`, { headers: inOrganisation(token, organisationId) });
  expect(res.status(), await res.text()).toBe(200);
  const roots = ((await res.json()) as SubsidiaryDTO[]).filter((s) => s.nodeType === 'holding');
  expect(roots, `one root company in ${organisationId}`).toHaveLength(1);
  return roots[0];
}

test('personnel invite a separate customer, who accepts and retains read access during archive', async ({ page, request, browser }) => {
  test.setTimeout(240_000);
  // Arrange: a registered masterkey whose setup is finished (as onboarding-wizard.spec does).
  const registered = await request.post(`${API_BASE}/auth/registration`, {
    data: {
      firstName: 'Orga', lastName: 'Nisation', companyName: firstName, jobTitle: 'Sustainability Lead', email,
      registrationCode: 'local', consent: true, consentVersion: REGISTRATION_CONSENT_VERSION, language: 'en',
    },
  });
  expect(registered.status()).toBe(202);
  await expect.poll(async () => (await registeredAccount(email))?.consents ?? 0, { timeout: 15_000 }).toBe(1);
  const account = (await registeredAccount(email))!;
  const firstOrg = account.organisationId;
  await acceptInvitationAsNewAccount(page, (await registrationInvitePath(request, email)).path, password);
  await page.waitForURL((url) => url.pathname === '/onboarding');
  await finishOnboarding(request, email, password);
  const token = await getAccessToken(request, email, password);
  const firstTreeBefore = await treeShape(request, token, firstOrg);

  await designateRegistrationFixtureAsStaff(account.profileId, firstName);
  await page.goto('/staff/organisations');
  await page.getByRole('button', { name: enCompanySelection.addCompany.title }).click();
  const dialog = page.getByTestId('add-organisation-dialog');
  const customerEmail = `${E2E_INVITED_PREFIX}orgs-customer-${run}@tonyai.local`;
  await dialog.locator('#first-customer-name').fill('First Customer');
  await dialog.locator('#first-customer-email').fill(customerEmail);
  await dialog.locator('#first-customer-language').selectOption('en');
  await dialog.getByTestId('add-organisation-legal-name').fill(secondName);
  await dialog.getByTestId('add-organisation-trading-name').fill(secondShort);
  await dialog.getByTestId('add-organisation-country').fill('TR');
  await dialog.getByTestId('add-organisation-geography').click();
  await page.getByRole('option', { name: enGeography.TR, exact: true }).click();
  await dialog.getByTestId('add-organisation-submit').click();
  const entry = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: secondName, exact: true }) });
  await expect(entry).toBeVisible();
  const staffLanguage = async (language: 'en' | 'tr') => {
    const changed = await request.patch(`${API_BASE}/me/preferences`, { headers: inOrganisation(token, firstOrg), data: { language } });
    expect(changed.status()).toBe(200);
    await page.context().addCookies([{ name: 'tonyai-locale', value: language, url: new URL(page.url()).origin }]);
    await page.reload();
  };
  await expect(entry.getByRole('button', { name: enCompanySelection.staff.resend })).toBeVisible();
  await staffLanguage('tr');
  await expect(entry.getByRole('button', { name: trCompanySelection.staff.resend })).toBeVisible();
  await expect(entry.getByRole('button', { name: trCompanySelection.staff.archive })).toBeVisible();
  await staffLanguage('en');
  const customer = await browser.newContext();
  try {
    const invite = await registrationInvitePath(request, customerEmail);
    const customerPage = await customer.newPage();
    await acceptInvitationAsNewAccount(customerPage, invite.path, password);
    await customerPage.waitForURL(url => url.pathname === '/onboarding');
    await finishOnboarding(request, customerEmail, password);
    const customerToken = await getAccessToken(request, customerEmail, password);
    const rows = await request.get(`${API_BASE}/staff/organisations`, { headers: bearer(token, null) });
    expect(rows.status()).toBe(200);
    const second = (await rows.json() as { id: string; legalName: string }[]).find(row => row.legalName === secondName)!;
    await customerPage.goto('/select-company');
    const picker = customerPage.getByTestId('select-company-tiles');
    const root = await rootCompanyOf(request, customerToken, second.id);
    const company = picker.locator('li').filter({ has: customerPage.getByTestId(`membership-tile-${root.id}`) });
    await company.locator('summary').click();
    await company.getByRole('button', { name: enCompanySelection.visibility.hide }).click();
    await expect(company).toHaveCount(0);
    await customerPage.getByRole('button', { name: enCompanySelection.visibility.hidden }).click();
    await expect(company).toBeVisible();
    expect((await rootCompanyOf(request, customerToken, second.id)).legalName).toBe(secondName);
    expect((await request.get(`${API_BASE}/subsidiaries`, { headers: inOrganisation(token, second.id) })).status()).toBe(404);
    await entry.getByRole('button', { name: enCompanySelection.staff.archive }).click();
    await expect(entry.getByRole('button', { name: enCompanySelection.staff.restore })).toBeVisible();
    expect((await rootCompanyOf(request, customerToken, second.id)).legalName).toBe(secondName);
    await customerPage.reload();
    await expect(customerPage.getByTestId('select-company-empty')).toBeVisible();
    await expect(company).toHaveCount(0);
    await customerPage.getByRole('button', { name: enCompanySelection.visibility.hidden }).click();
    await expect(company).toHaveCount(0);
    const write = await request.patch(`${API_BASE}/subsidiaries/${root.id}`, {
      headers: inOrganisation(customerToken, second.id), data: { legalName: secondName + ' archived edit' },
    });
    expect(write.status()).toBe(409);
    expect(await write.json()).toMatchObject({ code: 'organisation_archived' });
    await entry.getByRole('button', { name: enCompanySelection.staff.restore }).click();
    await expect(entry.getByRole('button', { name: enCompanySelection.staff.archive })).toBeVisible();
    await customerPage.reload();
    await expect(company).toHaveCount(0);
    await customerPage.getByRole('button', { name: enCompanySelection.visibility.hidden }).click();
    await company.locator('summary').click();
    await company.getByRole('button', { name: enCompanySelection.visibility.restore }).click();
    await customerPage.getByRole('button', { name: enCompanySelection.visibility.visible }).click();
    await expect(company).toBeVisible();
    await entry.getByRole('button', { name: enCompanySelection.deletion.remove }).click();
    const confirmation = page.getByRole('dialog');
    await expect(confirmation).toContainText(enCompanySelection.deletion.confirmation);
    await expect(confirmation.getByText(enCompanySelection.deletion.assignments)).toBeVisible();
    const removed = page.waitForResponse(response => response.request().method() === 'DELETE'
      && response.url().endsWith('/staff/organisations/' + second.id));
    await confirmation.getByRole('button', { name: enCompanySelection.deletion.remove }).click();
    expect((await removed).status()).toBe(200);
    await expect(confirmation).not.toBeVisible();
    await expect(entry).toHaveCount(0);
    expect((await request.get(`${API_BASE}/subsidiaries`, { headers: inOrganisation(customerToken, second.id) })).status()).toBe(404);
  } finally {
    await customer.close();
  }

  // The first organisation's tree is exactly as it was.
  expect(await treeShape(request, token, firstOrg)).toEqual(firstTreeBefore);
  // Isolation at the API: each organisation lists its own companies, and an
  // organisation the person does not belong to is unknown (404), never empty.
  const firstList = (await (await request.get(`${API_BASE}/subsidiaries`, { headers: inOrganisation(token, firstOrg) })).json()) as SubsidiaryDTO[];
  expect(firstList.map((s) => s.legalName)).not.toContain(secondName);
  const foreign = await request.get(`${API_BASE}/subsidiaries`, { headers: { ...bearer(token, null), [ORGANISATION_HEADER]: randomUUID() } });
  expect(foreign.status()).toBe(404);
  expect(((await foreign.json()) as { code: string }).code).toBe('organisation_not_found');
});

for (const [role, who, membership] of [
  ['super admin', APPROVER_EMAIL, SUB.energy], ['auditor', AUDITOR_EMAIL, undefined], ['masterkey', ADMIN_EMAIL, undefined],
] as const) {
  test(`the customer ${role} cannot create independent organisations`, async ({ page, request }) => {
    await login(page, who, membership ? { membership } : {});
    await page.goto('/select-company');
    await expect(page.getByTestId('select-company-title')).toBeVisible();
    await expect(page.getByTestId('select-company-tiles').getByRole('button').first()).toBeVisible();
    await expect(page.getByTestId('add-organisation-tile')).toHaveCount(0);
    await page.goto('/subsidiaries');
    await expect(page.getByTestId('company-tree')).toBeVisible();
    await expect(page.getByTestId('companies-add-organisation')).toHaveCount(0);

    const refusedName = `${E2E_REGISTRATION_PREFIX}refused-${run}`;
    const refused = await request.post(`${API_BASE}/organisations`, {
      headers: bearer(await getAccessToken(request, who)),
      data: { legalName: refusedName, country: 'TR', geographyCode: 'TR', requestId: randomUUID() },
    });
    expect(refused.status(), who).toBe(403);
    expect(await organisationsNamed(refusedName)).toBe(0);
  });
}
