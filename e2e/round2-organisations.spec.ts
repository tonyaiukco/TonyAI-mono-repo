import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  ORGANISATION_HEADER,
  REGISTRATION_CONSENT_VERSION,
  type AuthUser,
  type CompanyTreeDTO,
  type SubsidiaryDTO,
} from '@tonyai/shared-types';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import enGeography from '../apps/web/messages/en/geography.json';
import enOnboarding from '../apps/web/messages/en/onboarding.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  AUDITOR_EMAIL,
  E2E_REGISTRATION_PREFIX,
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
  rootMembershipTile,
} from './helpers';

/**
 * "One picker creates and switches independent organisations" (phase3-round2
 * PR2, task 3.2; item 23). A masterkey — a freshly registered one, so the
 * seed organisation is never touched — meets the company picker at sign-in
 * even with one membership: its tile and "Add company". "Add company" opens
 * an independent organisation with its own root company, selects it and
 * starts its setup wizard at step one; once set up, Companies opens on the new
 * organisation's tree. The picker then groups both organisations, and the
 * first one's tree is exactly as it was. A super_admin and an auditor are
 * offered no "Add company", and the API refuses them (`organisation.create`).
 *
 * Both organisations carry the `E2E Registration ` sentinel, so
 * `cleanupE2ERegistrations` removes them (and the account) before and after.
 * One registration: the endpoint's quota is shared with `registration.spec.ts`
 * and `onboarding-wizard.spec.ts` (see `AUTH_EMAIL_PER_IP_PER_MINUTE`).
 */

const run = Date.now().toString(36);
const firstName = `${E2E_REGISTRATION_PREFIX}orgs-${run}`;
const secondName = `${E2E_REGISTRATION_PREFIX}orgs-second-${run}`;
const secondShort = `E2E Org Two ${run}`;
const email = `e2e-orgs-${run}@tonyai.local`;
const password = `orgs-${run}-pass`;

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ request }) => cleanupE2ERegistrations(request));
test.afterAll(async ({ request }) => cleanupE2ERegistrations(request));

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

test('a masterkey adds an independent organisation from the picker, sets it up and switches back to an unchanged first one', async ({ page, request, browser }) => {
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
  const firstRoot = await rootCompanyOf(request, token, firstOrg);
  const firstTreeBefore = await treeShape(request, token, firstOrg);

  // A new sign-in, in a browser of its own: a masterkey with ONE membership
  // meets the picker — its tile and "Add company" — and no organisation groups.
  const context = await browser.newContext();
  try {
    const mk = await context.newPage();
    await mk.goto('/login');
    await mk.locator('#email').fill(email);
    await mk.locator('#password').fill(password);
    await mk.locator('#password').press('Enter');
    await mk.waitForURL((url) => url.pathname === '/select-company');
    await expect(mk.getByTestId('select-company-title')).toHaveText(enCompanySelection.title);
    await expect(mk.getByTestId('select-company-organisations')).toHaveCount(0);
    await expect(mk.getByTestId(`membership-tile-${firstRoot.id}`)).toBeVisible();
    const addTile = mk.getByTestId('add-organisation-tile');
    await expect(addTile).toContainText(enCompanySelection.addCompany.action);

    // "Add company": the form refuses an empty name, and nothing is created.
    await addTile.click();
    const dialog = mk.getByTestId('add-organisation-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('add-organisation-submit').click();
    await expect(mk.getByText(enCompanySelection.addCompany.legalNameMissing)).toBeVisible();
    await dialog.getByTestId('add-organisation-legal-name').fill(secondName);
    await dialog.getByTestId('add-organisation-trading-name').fill(secondShort);
    await dialog.getByTestId('add-organisation-country').fill('tr');
    await expect(dialog.getByTestId('add-organisation-country')).toHaveValue('TR');
    await dialog.getByTestId('add-organisation-submit').click();
    await expect(mk.getByText(enCompanySelection.addCompany.geographyMissing)).toBeVisible();
    expect(await organisationsNamed(secondName)).toBe(0);
    await dialog.getByTestId('add-organisation-geography').click();
    await mk.getByRole('option', { name: enGeography.TR, exact: true }).click();
    await dialog.getByTestId('add-organisation-submit').click();

    // Selected at once, its setup wizard at step one, with its own name.
    await mk.waitForURL((url) => url.pathname === '/onboarding');
    await expect(mk.getByTestId('onboarding-step-title')).toHaveText(enOnboarding.steps.organisation);
    await expect(mk.getByTestId('onboarding-legal-name')).toHaveValue(secondName);
    expect(await organisationsNamed(secondName)).toBe(1);
    expect(await organisationsNamed(firstName)).toBe(1);

    // The account now belongs to both, as their masterkey; nothing else moved.
    const me = (await (await request.get(`${API_BASE}/me`, { headers: bearer(token, null) })).json()) as AuthUser;
    const organisations = me.organisations ?? [];
    expect(organisations.map((o) => o.legalName).sort()).toEqual([firstName, secondName].sort());
    expect(organisations.every((o) => o.role === 'masterkey')).toBe(true);
    const secondOrg = organisations.find((o) => o.legalName === secondName)!.organisationId;
    expect(secondOrg).not.toBe(firstOrg);
    const secondRoot = await rootCompanyOf(request, token, secondOrg);
    expect(secondRoot.id).not.toBe(firstRoot.id);

    // Its setup is finished (through the API, as `finishOnboarding` does) and
    // Companies opens on ITS tree: its organisation and root, nothing of the first.
    const finished = await request.post(`${API_BASE}/organisation/onboarding/complete`, { headers: inOrganisation(token, secondOrg) });
    expect(finished.status(), await finished.text()).toBe(200);
    await mk.goto('/subsidiaries');
    await expect(mk.getByTestId('company-tree')).toBeVisible();
    // The organisation's node is named by its short name, else its legal name.
    await expect(mk.getByTestId(`tree-node-${secondOrg}`)).toContainText(new RegExp(`${secondShort}|${secondName}`));
    await expect(mk.getByTestId(`tree-node-${secondRoot.id}`)).toBeVisible();
    await expect(mk.getByTestId(`tree-node-${firstOrg}`)).toHaveCount(0);
    await expect(mk.getByTestId(`tree-node-${firstRoot.id}`)).toHaveCount(0);

    // The picker groups both organisations: the selected one with its tiles
    // and "Add company", the other as one tile.
    await mk.goto('/select-company');
    await expect(mk.getByTestId('select-company-organisations')).toBeVisible();
    const secondGroup = mk.getByTestId(`organisation-group-${secondOrg}`);
    const firstGroup = mk.getByTestId(`organisation-group-${firstOrg}`);
    await expect(secondGroup).toContainText(enCompanySelection.currentOrganisation);
    await expect(secondGroup.getByTestId(`membership-tile-${secondRoot.id}`)).toBeVisible();
    await expect(secondGroup.getByTestId('add-organisation-tile')).toBeVisible();
    await expect(firstGroup.getByTestId(`organisation-tile-${firstOrg}`)).toBeVisible();
    await expect(firstGroup.getByTestId(`membership-tile-${firstRoot.id}`)).toHaveCount(0);

    // Back to the first: its own tiles (a masterkey still chooses), then its tree.
    await firstGroup.getByTestId(`organisation-tile-${firstOrg}`).click();
    await expect(firstGroup.getByTestId(`membership-tile-${firstRoot.id}`)).toBeVisible();
    await expect(firstGroup).toContainText(enCompanySelection.currentOrganisation);
    await rootMembershipTile(mk).click();
    await mk.waitForURL((url) => url.pathname === '/subsidiaries');
    await expect(mk.getByTestId('company-tree')).toBeVisible();
    await expect(mk.getByTestId(`tree-node-${firstRoot.id}`)).toBeVisible();
    await expect(mk.getByTestId(`tree-node-${secondRoot.id}`)).toHaveCount(0);
    await expect(mk.getByTestId(`tree-node-${secondOrg}`)).toHaveCount(0);
  } finally {
    await context.close();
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
  // With two organisations and none named, a tenant read asks for one.
  const unnamed = await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(token, null) });
  expect(unnamed.status()).toBe(409);
  expect(((await unnamed.json()) as { code: string }).code).toBe('organisation_selection_required');
});

test('a super admin and an auditor are offered no "Add company", and the API refuses them; the seed masterkey is offered it', async ({ page, request }) => {
  for (const [who, membership] of [[APPROVER_EMAIL, SUB.energy], [AUDITOR_EMAIL, undefined]] as const) {
    await login(page, who, membership ? { membership } : {});
    await page.goto('/select-company');
    await expect(page.getByTestId('select-company-title')).toBeVisible();
    await expect(page.getByTestId('select-company-tiles').getByRole('button').first()).toBeVisible();
    await expect(page.getByTestId('add-organisation-tile')).toHaveCount(0);
    await page.goto('/subsidiaries');
    await expect(page.getByTestId('company-tree')).toBeVisible();
    await expect(page.getByTestId('companies-add-organisation')).toHaveCount(0);
    await page.getByTestId('sign-out').click();
    await page.waitForURL('**/login');

    const refusedName = `${E2E_REGISTRATION_PREFIX}refused-${run}`;
    const refused = await request.post(`${API_BASE}/organisations`, {
      headers: bearer(await getAccessToken(request, who)),
      data: { legalName: refusedName, country: 'TR', geographyCode: 'TR', requestId: randomUUID() },
    });
    expect(refused.status(), who).toBe(403);
    expect(await organisationsNamed(refusedName)).toBe(0);
  }

  // The positive anchor: the seed's masterkey is offered it on both screens.
  await login(page, ADMIN_EMAIL);
  await page.goto('/select-company');
  await expect(page.getByTestId('add-organisation-tile')).toBeVisible();
  await page.goto('/subsidiaries');
  await expect(page.getByTestId('companies-add-organisation')).toBeVisible();
});
