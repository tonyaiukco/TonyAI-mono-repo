import { checkDeletionOnly, checkLocationCopy } from './location-copy';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { REGISTRATION_CONSENT_VERSION, type SubsidiaryDTO } from '@tonyai/shared-types';
import enOnboarding from '../apps/web/messages/en/onboarding.json';
import trOnboarding from '../apps/web/messages/tr/onboarding.json';
import enBoundary from '../apps/web/messages/en/boundary.json';
import enErrors from '../apps/web/messages/en/errors.json';
import enSubsidiaries from '../apps/web/messages/en/subsidiaries.json';
import enUsers from '../apps/web/messages/en/users.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  E2E_INVITED_PREFIX,
  E2E_REGISTRATION_PREFIX,
  ROOT_MEMBERSHIP,
  bearer,
  membershipTile,
  cleanupE2ERegistrations,
  cleanupFuelFactorFixture,
  getAccessToken,
  login,
  registeredAccount,
  registrationInvitePath,
  acceptInvitationAsNewAccount,
  seedFuelFactorFixture,
} from './helpers';

/**
 * The masterkey's setup wizard end to end (inc26-central-reporter-onboarding,
 * task 9.2; INC-2.6 §7.1; Phase 3, Bug Report v5 items 02, 06, 07, 09, 17): a
 * registered masterkey is held on the wizard on every address, walks the eight
 * steps in their new order — the organisation's own company named once, no
 * affiliated company giving one boundary row, then a holding of two companies
 * giving three, the same company refused by name — signs out and returns to
 * find what it saved and nothing duplicated, finishes on the company register
 * and is no longer held. A super admin opening `/onboarding` reaches the dashboard.
 *
 * One registration (the endpoint's quota is five a minute per client address;
 * `registration.spec.ts` makes four).
 */

const run = Date.now().toString(36);
const company = `${E2E_REGISTRATION_PREFIX}wizard-${run}`;
const email = `e2e-wizard-${run}@tonyai.local`;
const password = `wizard-${run}-pass`;
const INVITED = `${E2E_INVITED_PREFIX}wizard-${run}@tonyai.local`;

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ request }) => {
  await cleanupE2ERegistrations(request);
  // The clean CI seed covers three TR inventory categories. The wizard's
  // ten-by-four boundary scenario also needs Mobile Combustion.
  await seedFuelFactorFixture();
});
test.afterAll(async () => cleanupFuelFactorFixture());
test.afterAll(async ({ request }) => cleanupE2ERegistrations(request));

const step = (page: Page) => page.getByTestId('onboarding-step-title');
const next = (page: Page) => page.getByTestId('onboarding-next').click();

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  // Enter, not the button's name: the page may be in the profile's language.
  await page.locator('#password').press('Enter');
  await page.waitForURL((url) => url.pathname === '/onboarding');
}

test('a registered masterkey sets up its organisation in the wizard, and is held there until it finishes', async ({ page, request, browser }) => {
  // Eight steps, back and forth, a registration and two sign-ins.
  test.setTimeout(300_000);
  // Register, follow the invitation, choose a password.
  const registered = await request.post(`${API_BASE}/auth/registration`, {
    data: {
      firstName: 'Wiz', lastName: 'Ard', companyName: company, jobTitle: 'Sustainability Lead', email,
      registrationCode: 'local', consent: true, consentVersion: REGISTRATION_CONSENT_VERSION, language: 'en',
    },
  });
  expect(registered.status()).toBe(202);
  await expect.poll(async () => (await registeredAccount(email))?.consents ?? 0, { timeout: 15_000 }).toBe(1);
  const invitation = await registrationInvitePath(request, email);
  // PR2: the link is `/invitation#token=…`; Continue signs the new account in.
  await acceptInvitationAsNewAccount(page, invitation.path, password);
  await page.waitForURL((url) => url.pathname === '/onboarding');

  // Held on every address, also on a direct visit in a new tab.
  await page.goto('/users');
  await page.waitForURL((url) => url.pathname === '/onboarding');
  const tab = await page.context().newPage();
  await tab.goto('/data-entry');
  await tab.waitForURL((url) => url.pathname === '/onboarding');
  await expect(tab.getByTestId('onboarding-title')).toHaveText(enOnboarding.title);
  // Before any company exists, coverage supplies the only selectable geography.
  await tab.route('**/api/v1/subsidiaries', (route) => route.fulfill({ json: [] }));
  let releaseCoverage!: () => void;
  const delayedCoverage = new Promise<void>((resolve) => { releaseCoverage = resolve; });
  await tab.route('**/api/v1/factors/coverage', async (route) => {
    await delayedCoverage;
    await route.fulfill({ json: { entries: [{ geographyCode: 'TR' }] } });
  });
  await tab.reload({ waitUntil: 'domcontentloaded' });
  await tab.getByTestId('onboarding-legal-name').fill(company);
  releaseCoverage();
  const geography = tab.getByRole('combobox', { name: enSubsidiaries.form.geography });
  await expect(geography).toContainText('(TR)');
  await expect(tab.getByTestId('onboarding-legal-name')).toHaveValue(company);
  await tab.route('**/api/v1/factors/coverage', (route) => route.fulfill({ status: 503, json: {} }));
  await tab.reload();
  await expect(tab.getByText(enSubsidiaries.fields.geographyUnavailable)).toBeVisible();
  await tab.getByTestId('onboarding-legal-name').fill(company);
  await tab.getByTestId('onboarding-short-name').fill('E2E Wiz');
  await tab.getByRole('combobox', { name: enSubsidiaries.form.sector }).click();
  await tab.getByRole('option').first().click();
  await next(tab);
  await expect(tab.getByTestId('onboarding-organisation-missing')).toHaveText(enSubsidiaries.form.geographyMissing);
  await tab.close();
  // The old title is gone (Phase 3, item 07).
  await expect(page.getByText('Set up your organisation')).toHaveCount(0);

  // 1. The organisation (item 06): the registered company's own names, and the question.
  await expect(step(page)).toHaveText(enOnboarding.steps.organisation);
  await expect(page.getByTestId('onboarding-legal-name')).toHaveValue(company);
  await next(page);
  await expect(page.getByTestId('onboarding-organisation-missing')).toHaveText(enSubsidiaries.form.tradingNameMissing);
  await page.getByTestId('onboarding-short-name').fill('E2E Wiz');
  await next(page);
  await expect(page.getByTestId('onboarding-organisation-missing')).toHaveText(enSubsidiaries.form.sectorMissing);
  await page.getByRole('combobox', { name: enSubsidiaries.form.sector, exact: true }).click();
  await expect(page.getByRole('option').last()).toHaveText(enOnboarding.sectorGroups.suggestions.other);
  await page.getByRole('option').last().click();
  await page.locator('#onboarding-business-area').fill('Field surveys');
  await page.locator('#onboarding-nace').fill('12.34');
  await next(page);
  await expect(page.getByTestId('onboarding-organisation-missing')).toHaveText(enOnboarding.organisation.affiliatedMissing);
  await page.getByRole('radio', { name: enOnboarding.organisation.no }).click();
  await next(page);
  // 2. A sector group.
  await expect(step(page)).toHaveText(enOnboarding.steps.sectorGroups);
  await page.getByTestId('onboarding-sector-name').fill('E2E Sector');
  await page.getByRole('button', { name: enOnboarding.sectorGroups.add, exact: true }).click();
  await expect(page.getByTestId('onboarding-sector-list')).toContainText('E2E Sector');
  await next(page);
  // 3. No affiliated company: the organisation's own locations alone, no company form.
  await expect(step(page)).toHaveText(enOnboarding.steps.companies);
  await expect(page.getByTestId('onboarding-company-form')).toHaveCount(0);
  await expect(page.getByTestId('onboarding-company-card')).toHaveCount(1);
  await addLocation(page.getByTestId('onboarding-company-card').first(), 'Merkez Ofis', 'office', 'Çankırı');
  await next(page);
  // 4. One entity, one boundary row; going on shows the summary, then goes on.
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  await expect(page.getByTestId('boundary-table-row')).toHaveCount(1);
  await expect(page.getByRole('combobox', { name: / · Water$/ })).toHaveCount(0);
  // "All" on each column with one company too (review P2).
  expect(await page.locator('[data-testid^="boundary-all-column-"]').count()).toBeGreaterThan(0);
  await page.getByTestId('boundary-table-row').first().getByRole('checkbox').last().click();
  await next(page);
  await expect(page.getByTestId('boundary-table-summary')).toContainText(
    enBoundary.table.summary.replace('{entities}', '1').split('{categories}')[0]!,
  );
  await expect(page.getByText(/does not match|do not match/)).toHaveCount(0);

  // Back to step 1: "Yes", and a holding with two affiliated companies (item 06).
  for (let i = 0; i < 3; i += 1) await page.getByTestId('onboarding-back').click();
  await expect(step(page)).toHaveText(enOnboarding.steps.organisation);
  await page.getByRole('radio', { name: enOnboarding.organisation.yes }).click();
  await next(page);
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.companies);
  // The same company again is refused by name (item 06).
  await fillCompany(page, company, 'E2E Again');
  await page.getByTestId('onboarding-company-add').click();
  await expect(page.getByText(enErrors.codes.company_already_registered.replace('{name}', company))).toBeVisible();
  await expect(page.getByTestId('onboarding-company-card')).toHaveCount(1);
  await fillCompany(page, 'E2E Wizard Company', 'E2E Company');
  await page.getByTestId('onboarding-company-add').click();
  await expect(page.getByTestId('onboarding-company-card')).toHaveCount(2);
  await fillCompany(page, 'E2E Wizard Second', 'E2E Second');
  await page.getByTestId('onboarding-company-add').click();
  await expect(page.getByTestId('onboarding-company-card')).toHaveCount(3);
  // Three locations on one company's card (item 09).
  const card = page.getByTestId('onboarding-company-card').filter({ hasText: 'E2E Wizard Company' });
  await addLocation(card, 'E2E Ofis', 'office', 'Ankara');
  await addLocation(card, 'E2E Mağaza', 'retail_shop', '');
  await addLocation(card, 'E2E Tesis', 'plant', '');
  async function checkLocations() {
    await expect(card.getByTestId('location-row')).toHaveCount(3);
    await checkLocationCopy(card.getByTestId('locations-panel'));
    const row = card.getByTestId('location-row').filter({ hasText: 'E2E Ofis' });
    await row.locator('[aria-haspopup=menu]').click();
    await checkDeletionOnly(page.getByRole('menu'));
    await page.keyboard.press('Escape');
  }
  await checkLocations();
  await next(page);
  // 4. Three rows: the organisation's own company and the two affiliated ones.
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  await expect(page.getByTestId('boundary-table-row')).toHaveCount(3);
  await next(page);
  await expect(page.getByTestId('boundary-table-summary')).toBeVisible();
  await next(page);
  // 5. Financial control, after the boundaries (item 07).
  await expect(step(page)).toHaveText(enOnboarding.steps.approach);
  await page.getByText(enOnboarding.approach.options.financial_control, { exact: true }).click();
  await next(page);
  // 6. An invited super admin, through the users screen's own dialog (item 02).
  await expect(step(page)).toHaveText(enOnboarding.steps.users);
  await page.getByTestId('onboarding-invite').click();
  const dialog = page.getByRole('dialog', { name: enUsers.inviteDialog.title });
  await dialog.getByLabel(enUsers.inviteDialog.email, { exact: true }).fill(INVITED);
  await dialog.getByLabel(enUsers.inviteDialog.name, { exact: true }).fill('E2E Wizard Admin');
  await dialog.getByRole('checkbox', { name: 'E2E Wizard Company' }).click();
  await dialog.getByRole('button', { name: enUsers.inviteDialog.submit }).click();
  await expect(page.getByTestId('onboarding-accounts')).toContainText(INVITED);
  await next(page);
  // 7. The users screen's own four-field assignment (phase3 design D8, Bug
  // Report v5 item 05): none assigned yet, no "no user" notice and no fuel
  // card accounts box; the invited super admin is assigned the category the
  // boundary step ticked, for the one company it is ticked for.
  await expect(step(page)).toHaveText(enOnboarding.steps.centralReporter);
  await expect(page.getByTestId('onboarding-reporter-list')).toContainText(enUsers.grantDialog.assignedNone);
  await page.getByTestId('onboarding-assign-reporter').click();
  const grant = page.getByTestId('central-reporter-dialog');
  await expect(grant.getByTestId('grant-person-existing')).toBeVisible();
  await expect(grant.getByTestId('grant-person-invite')).toBeVisible();
  await grant.getByTestId('grant-person-select').click();
  await page.getByRole('option', { name: `E2E Wizard Admin · ${INVITED}` }).click();
  await grant.getByTestId('grant-role').click();
  await page.getByRole('option', { name: enUsers.roles.super_admin, exact: true }).click();
  const offeredCategories = grant.getByTestId('grant-categories').getByRole('checkbox');
  await expect(offeredCategories.first()).toBeVisible();
  await offeredCategories.first().click();
  await expect(grant.getByTestId('grant-companies-count')).toBeVisible();
  await expect(grant.getByTestId('grant-block')).toHaveCount(0);
  await expect(grant.getByText(/fuel card/i)).toHaveCount(0);
  await grant.getByRole('button', { name: enUsers.grantDialog.submit }).click();
  await expect(page.getByText(enUsers.grantDialog.saved)).toBeVisible();
  const reporter = page.getByTestId('onboarding-reporter');
  await expect(reporter).toHaveCount(1);
  await expect(reporter).toContainText(`E2E Wizard Admin · ${enUsers.roles.super_admin}`);
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.finish);

  // Sign out and return: the wizard starts at step 1 and shows what was saved, nothing duplicated.
  await page.getByTestId('sign-out').click();
  await page.waitForURL('**/login');
  const setLanguage = async (language: 'en' | 'tr') => {
    const token = await getAccessToken(request, email, password);
    expect((await request.patch(`${API_BASE}/me/preferences`, { headers: bearer(token), data: { language } })).ok()).toBe(true);
  };
  await setLanguage('tr');
  await signIn(page);
  await expect(step(page)).toHaveText(trOnboarding.steps.organisation);
  await expect(page.getByRole('combobox').filter({ hasText: trOnboarding.sectorGroups.suggestions.other })).toBeVisible();
  await expect(page.locator('#onboarding-business-area')).toHaveValue('Field surveys');
  await expect(page.getByText('Kuruluşunuzu kurun')).toHaveCount(0);
  await next(page);
  await expect(page.getByTestId('onboarding-sector-list')).toBeVisible();
  await next(page);
  await expect(step(page)).toHaveText(trOnboarding.steps.companies);
  await checkLocations();
  await setLanguage('en');
  await page.getByTestId('sign-out').click();
  await page.waitForURL('**/login');
  await signIn(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.organisation);
  await expect(page.getByTestId('onboarding-short-name')).toHaveValue('E2E Wiz');
  await expect(page.locator('#onboarding-nace')).toHaveValue('12.34');
  // With affiliated companies stored, the answer is Yes and No is not offered.
  await expect(page.getByRole('radio', { name: enOnboarding.organisation.no })).toHaveCount(0);
  await next(page);
  await expect(page.getByTestId('onboarding-sector-list').locator('li', { hasText: 'E2E Sector' })).toHaveCount(1);
  await next(page);
  await expect(page.getByTestId('onboarding-company-card')).toHaveCount(3);
  await next(page);
  await expect(page.getByTestId('boundary-table-row')).toHaveCount(3);
  await next(page);
  await next(page);
  await expect(page.getByRole('radio', { name: enOnboarding.approach.options.financial_control })).toBeChecked();
  await next(page);
  await expect(page.getByTestId('onboarding-accounts').locator('li', { hasText: INVITED })).toHaveCount(1);
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.centralReporter);
  // The assignment made before the sign-out is listed.
  await expect(page.getByTestId('onboarding-reporter')).toHaveCount(1);
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.finish);

  // Finish: no longer held. The organisation now holds three companies, so the
  // masterkey meets the company picker first (phase3 design D4) — the wizard
  // before the picker, the picker before the company register.
  await page.getByRole('button', { name: enOnboarding.finish.submit }).click();
  await page.waitForURL((url) => url.pathname === '/select-company');
  // Each company is selectable by the customer masterkey.
  await expect(page.getByTestId('select-company-tiles').locator('button[data-testid^="membership-tile-"]')).toHaveCount(3);
  await expect(page.getByTestId('add-organisation-tile')).toHaveCount(0);
  await membershipTile(page, ROOT_MEMBERSHIP).click();
  await expect(page).toHaveURL(/\/subsidiaries$/);
  // Companies opens on the company tree (PR2, task 3.3): the three companies
  // are there; the register is its List view.
  await expect(page.getByTestId('company-tree')).toBeVisible();
  // A node is named by its short name.
  for (const shortName of ['E2E Company', 'E2E Second']) {
    await expect(page.getByTestId('chart-viewport').getByRole('button').filter({ hasText: shortName })).toHaveCount(1);
  }
  await page.getByTestId('companies-view-list').click();
  await expect(page.locator('[data-testid^="register-row-"]')).toHaveCount(3);
  await expect(page.locator('[data-testid^="register-row-"]').filter({ has: page.getByRole('cell', { name: 'E2E Wiz', exact: true }) }).getByTestId('register-sector')).toHaveText(enOnboarding.sectorGroups.suggestions.other);
  await page.locator('[data-testid^="register-row-"]').filter({ has: page.getByText('E2E Wizard Company', { exact: true }) }).click();
  const locations = page.getByTestId('location-row');
  await expect(locations).toHaveCount(3);
  for (const name of ['E2E Ofis', 'E2E Mağaza', 'E2E Tesis']) {
    await expect(locations.filter({ hasText: name })).toBeVisible();
  }
  await page.goto('/users');
  await expect(page).toHaveURL(/\/users$/);
  // A later visit to the wizard's address goes to the dashboard (spec).
  await page.goto('/onboarding');
  await page.waitForURL((url) => url.pathname === '/');
  const token = await getAccessToken(request, email, password);
  const organisation = await (await request.get(`${API_BASE}/organisation`, { headers: bearer(token) })).json();
  expect(organisation).toMatchObject({ consolidationApproach: 'financial_control' });
  expect(organisation.onboardingCompletedAt).not.toBeNull();
  const me = await (await request.get(`${API_BASE}/me`, { headers: bearer(token) })).json();
  expect(me.onboardingPending).toBe(false);
  // One entity per name: the root kept its id and gained the short name; no second root.
  const nodes = (await (await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(token) })).json()) as SubsidiaryDTO[];
  const root = nodes.find(n => n.legalName === company);
  expect(root).toMatchObject({ tradingName: 'E2E Wiz', nodeType: 'holding', sector: 'Other', businessArea: 'Field surveys', parentId: null });
  expect(nodes.filter(n => n.legalName === company)).toHaveLength(1);
  const group = nodes.find(n => n.legalName === 'E2E Sector');
  expect(group).toMatchObject({ nodeType: 'sector_group', parentId: root!.id });
  for (const legalName of ['E2E Wizard Company', 'E2E Wizard Second']) {
    expect(nodes.find(n => n.legalName === legalName)).toMatchObject({ sector: 'E2E Sector', parentId: group!.id });
  }

  // A super admin opening the wizard reaches the dashboard.
  const other = await browser.newContext();
  const approverPage = await other.newPage();
  await login(approverPage, APPROVER_EMAIL);
  await approverPage.goto('/onboarding');
  await approverPage.waitForURL((url) => url.pathname === '/');
  await other.close();

  // The wizard's words exist in Turkish too.
  expect(trOnboarding.steps.organisation).not.toBe(enOnboarding.steps.organisation);
});

test('ten companies by four categories: the boundary step saves them with no warning and no gap (Phase 3, item 17)', async ({ page, request }) => {
  test.setTimeout(180_000);
  const tenRun = `${run}-ten`;
  const tenCompany = `${E2E_REGISTRATION_PREFIX}wizard-${tenRun}`;
  const tenEmail = `e2e-wizard-${tenRun}@tonyai.local`;
  const tenPassword = `wizard-${tenRun}-pass`;
  const registered = await request.post(`${API_BASE}/auth/registration`, {
    data: {
      firstName: 'Ten', lastName: 'Rows', companyName: tenCompany, jobTitle: 'Sustainability Lead', email: tenEmail,
      registrationCode: 'local', consent: true, consentVersion: REGISTRATION_CONSENT_VERSION, language: 'en',
    },
  });
  expect(registered.status()).toBe(202);
  await expect.poll(async () => (await registeredAccount(tenEmail))?.consents ?? 0, { timeout: 15_000 }).toBe(1);
  const invitation = await registrationInvitePath(request, tenEmail);
  // PR2: the link is `/invitation#token=…`; Continue signs the new account in.
  await acceptInvitationAsNewAccount(page, invitation.path, tenPassword);
  await page.waitForURL((url) => url.pathname === '/onboarding');

  // Nine affiliated companies through the API; with the organisation's own, ten rows.
  const token = await getAccessToken(request, tenEmail, tenPassword);
  for (let i = 1; i <= 9; i += 1) {
    const made = await request.post(`${API_BASE}/subsidiaries`, {
      headers: bearer(token),
      data: { legalName: `E2E Ten Company ${i} ${tenRun}`, tradingName: `E2E Ten ${i} ${tenRun}`, sector: 'E2E', geographyCode: 'TR' },
    });
    expect(made.status(), await made.text()).toBe(201);
  }
  await page.reload();
  await expect(step(page)).toHaveText(enOnboarding.steps.organisation);
  await page.getByTestId('onboarding-short-name').fill('E2E Ten');
  await page.getByRole('combobox', { name: enSubsidiaries.form.sector, exact: true }).click();
  await page.getByRole('option').first().click();
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.sectorGroups);
  await page.getByTestId('onboarding-sector-name').fill('E2E Ten Sector');
  await page.getByRole('button', { name: enOnboarding.sectorGroups.add, exact: true }).click();
  await expect(page.getByTestId('onboarding-sector-list')).toContainText('E2E Ten Sector');
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.companies);
  await expect(page.getByTestId('onboarding-company-card')).toHaveCount(10);
  await next(page);

  // Four columns ticked whole (forty cells), one cleared again during a failed
  // save; then one summary line and nothing else.
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  await expect(page.getByTestId('boundary-table-row')).toHaveCount(10);
  const columns = ['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion'].map(
    (category) => page.getByTestId(`boundary-all-column-${category}`),
  );
  for (const column of columns) await column.click();
  // The third row's write fails once: nothing ticked is lost, and going on again
  // writes every row into the version the first try opened (review P2).
  let failed = 0;
  const rowWrite = (url: URL) => /\/api\/v1\/boundary-declarations\/\d+\/cells$/.test(url.pathname);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(rowWrite, async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    failed += 1;
    // The first write is held a moment: the ticks are locked while a save runs (review P2).
    if (failed === 1) await held;
    if (failed === 3) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"statusCode":503,"code":"internal_error","message":"unavailable"}' });
    }
    return route.fallback();
  });
  await next(page);
  const firstCell = page.getByTestId('boundary-table-row').first().getByRole('checkbox').first();
  await expect(firstCell).toBeDisabled();
  release();
  await expect(page.locator('[data-sonner-toast][data-type="error"]').first()).toBeVisible();
  expect(failed).toBe(3);
  await expect(page.getByTestId('boundary-table-summary')).toHaveCount(0);
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  for (const column of columns) await expect(column).toBeChecked();
  // The first row was written before the failure; clearing one of its ticks now
  // must reach the server on the retry, not be measured against the old version (review P1).
  await expect(firstCell).toBeEnabled();
  await firstCell.click();
  await page.unroute(rowWrite);
  await next(page);
  await expect(page.getByTestId('boundary-table-summary')).toHaveText(
    enBoundary.table.summary.replace('{entities}', '10').replace('{categories}', '4'),
  );
  await expect(page.getByText(/does not match|do not match|mismatch/i)).toHaveCount(0);
  await expect(page.locator('[data-sonner-toast][data-type="error"]')).toHaveCount(0);

  // Stored: ten companies in the open version, four included categories each, no gap.
  const year = Number(await page.getByTestId('context-year').textContent());
  const read = async () => {
    const response = await request.get(`${API_BASE}/boundary-declarations/${year}`, { headers: bearer(token) });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  expect((await read()).entities).toHaveLength(10);
  const included = async () => (await read()).cells.filter((c: { applicability: string }) => c.applicability === 'included').length;
  expect(await included()).toBe(39);
  await page.getByTestId('boundary-table-row').first().getByRole('checkbox').nth(1).click();
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  await expect.poll(included).toBe(38);
  // Nothing left unsaved: the next Next goes on.
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.approach);
});

test("a boundary save answered after its year was left never lands in the year shown (review P1)", async ({ page, request }) => {
  test.setTimeout(180_000);
  const yRun = `${run}-year`;
  const yCompany = `${E2E_REGISTRATION_PREFIX}wizard-${yRun}`;
  const yEmail = `e2e-wizard-${yRun}@tonyai.local`;
  const yPassword = `wizard-${yRun}-pass`;
  const registered = await request.post(`${API_BASE}/auth/registration`, {
    data: {
      firstName: 'Year', lastName: 'Race', companyName: yCompany, jobTitle: 'Sustainability Lead', email: yEmail,
      registrationCode: 'local', consent: true, consentVersion: REGISTRATION_CONSENT_VERSION, language: 'en',
    },
  });
  expect(registered.status()).toBe(202);
  await expect.poll(async () => (await registeredAccount(yEmail))?.consents ?? 0, { timeout: 15_000 }).toBe(1);
  const invitation = await registrationInvitePath(request, yEmail);
  // PR2: the link is `/invitation#token=…`; Continue signs the new account in.
  await acceptInvitationAsNewAccount(page, invitation.path, yPassword);
  await page.waitForURL((url) => url.pathname === '/onboarding');
  await page.getByTestId('onboarding-short-name').fill('E2E Year');
  await page.getByRole('combobox', { name: enSubsidiaries.form.sector, exact: true }).click();
  await page.getByRole('option').first().click();
  await page.getByRole('radio', { name: enOnboarding.organisation.no }).click();
  await next(page);
  await page.getByTestId('onboarding-sector-name').fill('E2E Year Sector');
  await page.getByRole('button', { name: enOnboarding.sectorGroups.add, exact: true }).click();
  await expect(page.getByTestId('onboarding-sector-list')).toContainText('E2E Year Sector');
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.companies);
  await next(page);
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  const first = Number(await page.getByTestId('context-year').textContent());
  const other = first - 1;

  // The first year's row write is held until the bar has moved to the other year.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const rowWrite = (url: URL) => /\/api\/v1\/boundary-declarations\/\d+\/cells$/.test(url.pathname);
  let writes = 0;
  await page.route(rowWrite, async (route) => {
    if (route.request().method() === 'PUT' && ++writes === 1) await held;
    return route.fallback();
  });
  const cells = () => page.getByTestId('boundary-table-row').first().getByRole('checkbox');
  await cells().first().click();
  await next(page);
  await page.getByTestId('context-year').click();
  await page.getByRole('option', { name: String(other), exact: true }).click();
  await expect(page.getByTestId('context-year')).toHaveText(String(other));
  await expect(cells().nth(1)).toBeEnabled();
  // The other year has loaded; now the first year's write answers.
  release();
  await expect.poll(() => writes).toBe(1);
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: enBoundary.table.saved }).first()).toBeVisible();
  // That answer summarised the first year, not this one: going on here still
  // shows this year's summary first, and stays (review P2).
  await next(page);
  await expect(page.getByTestId('boundary-table-summary')).toBeVisible();
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  await cells().nth(1).click();
  await next(page);
  await expect(page.getByTestId('boundary-table-summary')).toBeVisible();
  await expect(step(page)).toHaveText(enOnboarding.steps.boundaries);
  await page.unroute(rowWrite);

  // Each year holds its own tick, and only it.
  const token = await getAccessToken(request, yEmail, yPassword);
  const includedOf = async (year: number) => {
    const response = await request.get(`${API_BASE}/boundary-declarations/${year}`, { headers: bearer(token) });
    expect(response.ok(), await response.text()).toBe(true);
    const declaration = await response.json();
    return (declaration.cells as { applicability: string; category: string }[]).filter(c => c.applicability === 'included').map(c => c.category);
  };
  const [firstYear, otherYear] = [await includedOf(first), await includedOf(other)];
  expect(firstYear).toHaveLength(1);
  expect(otherYear).toHaveLength(1);
  expect(otherYear[0]).not.toBe(firstYear[0]);

  // Completing setup with one company opens its one-row register directly.
  await next(page);
  for (const expected of ['approach', 'users', 'centralReporter'] as const) {
    await expect(step(page)).toHaveText(enOnboarding.steps[expected]);
    await next(page);
  }
  await page.getByRole('button', { name: enOnboarding.finish.submit }).click();
  await expect(page).toHaveURL(/\/subsidiaries$/);
  // On the company tree (PR2, task 3.3); the register is its List view.
  await expect(page.getByTestId('company-tree')).toBeVisible();
  await page.getByTestId('companies-view-list').click();
  await expect(page.locator('[data-testid^="register-row-"]')).toHaveCount(1);
  await expect(page.getByTestId('register-sector')).toHaveText(enOnboarding.sectorGroups.suggestions.naturalGas);
});

/** The company form of step 3: legal name, short name, the sector group; parent and geography as preset. */
async function fillCompany(page: Page, legalName: string, shortName: string) {
  const form = page.getByTestId('onboarding-company-form');
  await form.locator('#onboarding-company-legal-name').fill(legalName);
  await form.locator('#onboarding-company-short-name').fill(shortName);
  await form.getByRole('combobox', { name: enSubsidiaries.form.sector }).click();
  await page.getByRole('option', { name: 'E2E Sector', exact: true }).click();
}

/** A location on a company card: name, type and city (Phase 3, item 09). */
async function addLocation(card: Locator, name: string, type: keyof typeof enSubsidiaries.locations.types, city: string) {
  await card.getByLabel(enSubsidiaries.locations.name, { exact: true }).fill(name);
  await card.getByRole('combobox', { name: enSubsidiaries.locations.type }).click();
  await card.page().getByRole('option', { name: enSubsidiaries.locations.types[type], exact: true }).click();
  if (city) await card.getByLabel(enSubsidiaries.locations.city, { exact: true }).fill(city);
  await card.getByRole('button', { name: enSubsidiaries.locations.add }).click();
  await expect(card.getByTestId('location-row').filter({ hasText: name })).toHaveCount(1);
}

test.describe('the onboarding gate (D9)', () => {
  test('a failed account read stays on Try again and Sign out, reads no more by itself, and Try again recovers', async ({ page }) => {
    await login(page, ADMIN_EMAIL);
    let reads = 0;
    await page.route('**/api/v1/me', (route) => {
      reads += 1;
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"statusCode":500}' });
    });
    await page.reload();
    await expect(page.getByTestId('onboarding-gate-failed')).toBeVisible();
    await expect(page.getByRole('button', { name: enOnboarding.gate.signOut })).toBeVisible();
    // No loop: the screen holds, and the reads stop (owner review of WP8, P2).
    const seen = reads;
    await page.waitForTimeout(3_000);
    expect(reads - seen).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('onboarding-gate-failed')).toBeVisible();
    await page.unroute('**/api/v1/me');
    await page.getByTestId('onboarding-gate-retry').click();
    await expect(page.getByTestId('dashboard-title')).toBeVisible();
  });

  test('another account signing in on the same tab is decided by its own answer', async ({ page }) => {
    await login(page, ADMIN_EMAIL);
    // A finished masterkey on the wizard's address goes to the dashboard…
    await page.goto('/onboarding');
    await page.waitForURL((url) => url.pathname === '/');
    await page.getByTestId('sign-out').click();
    await page.waitForURL('**/login');
    // …a super admin, signed in on the same tab, to the dashboard.
    await login(page, APPROVER_EMAIL);
    await page.goto('/onboarding');
    await page.waitForURL((url) => url.pathname === '/');
  });
});
