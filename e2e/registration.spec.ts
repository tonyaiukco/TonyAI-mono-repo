import { test, expect } from '@playwright/test';
import {
  ADMIN_EMAIL,
  API_BASE,
  bearer,
  cleanupE2ERegistrations,
  E2E_PERIOD,
  E2E_YEAR,
  E2E_REGISTRATION_PREFIX,
  getAccessToken,
  login,
  organisationsNamed,
  finishOnboarding,
  registeredAccount,
  registrationInvitePath,
  acceptInvitationAsNewAccount,
  latestInvitation,
  COMPANY_REGISTER_PATH,
  auditRowsFor,
  setTestCategory,
} from './helpers';

/**
 * Self-service registration, through the real page, API, database and Auth:
 * an invited company registers behind the registration code, follows its
 * invitation link, chooses a password and lands signed in as the first
 * administrator of a new organisation — whose one subsidiary, named by the
 * company, takes a facility at once (UAT round 2, K1).
 *
 * The API under test runs with `REGISTRATION_CODE=local` (playwright.config.ts;
 * `pnpm setup` writes the same to apps/api/.env). The public endpoint shares
 * the reset's quota of five requests a minute per client address: this file
 * makes four and `onboarding-wizard.spec.ts` two, so the API Playwright starts
 * raises it to thirty (`AUTH_EMAIL_PER_IP_PER_MINUTE`); an API started by
 * hand needs the same, or the later posts meet the quota (429).
 */

const CODE = 'local';
const run = Date.now().toString(36);
const company = `${E2E_REGISTRATION_PREFIX}${run}`;
const email = `e2e-registration-${run}@tonyai.local`;
const password = `registered-${run}-pass`;

test.describe('self-service registration', () => {
  test.beforeAll(async ({ request }) => {
    await cleanupE2ERegistrations(request);
  });
  test.afterAll(async ({ request }) => {
    await cleanupE2ERegistrations(request);
  });

  test('a company registers, follows the invitation and signs in as its first administrator', async ({ page, request }) => {
    await page.goto('/register');
    await expect(page.getByText('Register your company')).toBeVisible();
    // The notice is labelled for what it is while the reviewed text is not written.
    await expect(page.getByText('Placeholder text — not the final notice')).toBeVisible();

    await page.locator('#firstName').fill('Ada');
    await page.locator('#lastName').fill('Yilmaz');
    await page.locator('#companyName').fill(company);
    await page.locator('#jobTitle').fill('Sustainability Manager');
    await page.locator('#email').fill(email);
    // The right letters in the wrong case: the code is case-sensitive.
    await page.locator('#registrationCode').fill('LOCAL');

    // Not without the notice accepted — and nothing is sent.
    await page.getByRole('button', { name: 'Register', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Accept the personal data notice to register.' })).toBeVisible();
    await page.locator('#consent').click();

    await page.getByRole('button', { name: 'Register', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'This registration code is not valid.' })).toBeVisible();
    // The form is kept as typed, and nothing was created.
    await expect(page.locator('#companyName')).toHaveValue(company);
    await expect(page.locator('#email')).toHaveValue(email);
    expect(await registeredAccount(email)).toBeNull();

    await page.locator('#registrationCode').fill(CODE);
    await page.getByRole('button', { name: 'Register', exact: true }).click();
    await expect(page.getByText('Check your email')).toBeVisible();
    await expect(page.getByText(`If ${email} does not have an account yet`)).toBeVisible();
    await expect(page.locator('#firstName')).toHaveCount(0);

    // The work follows the answer: wait for the rows.
    await expect.poll(async () => (await registeredAccount(email))?.consents ?? 0, { timeout: 15_000 }).toBe(1);
    const account = (await registeredAccount(email))!;
    expect(account).toMatchObject({
      role: 'masterkey',
      jobTitle: 'Sustainability Manager',
      language: 'en',
      legalName: company,
      country: 'TR',
      geographyCode: 'TR',
      reportingCurrency: 'TRY',
    });

    // PR2: the email carries `/invitation#token=…`; only its SHA-256 is stored.
    const invitation = await registrationInvitePath(request, email);
    expect(invitation.path).toMatch(/^\/invitation#token=[A-Za-z0-9_-]{43}$/);
    test.info().annotations.push({ type: 'invitation link', description: `from ${invitation.from}` });
    // Delivery has finished: `sent` where a mail transport is configured
    // (local), `pending` with the email step's error where none is (CI). Either
    // is open, and acceptance takes both.
    const openStatus = (await registeredAccount(email))?.invitationStatus;
    expect(['pending', 'sent']).toContain(openStatus);
    // A new account: the generation was issued to a new identity, for seven days.
    const generation = await latestInvitation(email);
    expect(generation).toMatchObject({ open: true, hasLink: true, organisationId: account.organisationId });
    // The API refuses every acceptance while Auth works: the confirm step's
    // three tries and the password step's three all fail, and the invitation
    // stays open. The next sign-in closes it (pre-pilot defects; Codex review
    // of #350).
    let acceptCalls = 0;
    await page.route('**/api/v1/invitations/accept', (route) => {
      acceptCalls += 1;
      return acceptCalls <= 6
        ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ statusCode: 503, message: 'unavailable' }) })
        : route.fallback();
    });
    // Opening the page sends nothing; Continue opens the link and signs the
    // new account in through its handoff, then the password is chosen.
    await acceptInvitationAsNewAccount(page, invitation.path, password);
    // PR2: a membership counts only once accepted, so with every acceptance
    // refused the account holds no organisation yet — the picker, empty
    // (spec company-selection: "the picker precedes tenant data").
    await page.waitForURL((url) => url.pathname === '/select-company');
    await expect(page.getByTestId('select-company-empty')).toBeVisible();
    await expect(page.locator('button[data-testid^="membership-tile-"]')).toHaveCount(0);
    // Three tries on the confirm step, then three on the password step.
    expect(acceptCalls).toBe(6);
    // The new password is on the account's own trail, as the account (pre-g5-security-hardening).
    await expect.poll(() => auditRowsFor('password_set', account.profileId)).toEqual([
      { userId: account.profileId, diff: { flow: 'invite', changeId: expect.stringMatching(/^[0-9a-f-]{36}$/) } },
    ]);
    // Every acceptance failed, so the invitation is still open, as it was.
    expect((await registeredAccount(email))?.invitationStatus).toBe(openStatus);

    await page.getByTestId('sign-out').click();
    await page.waitForURL('**/login');
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    // The next sign-in accepts it (the reconciliation), and the new
    // organisation's masterkey lands on the setup wizard, the first screen
    // until it is finished (inc26-central-reporter-onboarding, §7.1).
    await page.waitForURL((url) => url.pathname === '/onboarding');
    await expect(page.getByTestId('onboarding-title')).toBeVisible();
    expect(acceptCalls).toBe(7);
    await page.unroute('**/api/v1/invitations/accept');

    // Signed in as the first administrator of the new organisation, with the invitation closed.
    const token = await getAccessToken(request, email, password);
    const me = await (await request.get(`${API_BASE}/me`, { headers: { Authorization: `Bearer ${token}` } })).json();
    expect(me).toMatchObject({ email, fullName: 'Ada Yilmaz', role: 'masterkey', organisationId: account.organisationId, onboardingPending: true });
    // The rest of this case uses the full tool: the wizard is finished through the API.
    await finishOnboarding(request, email, password);
    await expect.poll(async () => (await registeredAccount(email))?.invitationStatus).toBe('accepted');

    // K1: the new company is born with one subsidiary — itself. Before any
    // facility exists, Data Entry offers it and a record can be entered for it.
    const subsidiaries = await (await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(token) })).json();
    expect(subsidiaries.map((s: { legalName: string }) => s.legalName)).toEqual([company]);
    const [defaultSubsidiary] = subsidiaries as { id: string }[];
    await page.goto('/data-entry');
    await expect(page.getByRole('heading', { name: 'Data Entry' })).toBeVisible();
    await expect(page.getByText('No subsidiaries accessible to your account.')).toHaveCount(0);
    await expect(page.getByRole('combobox').filter({ hasText: company })).toBeVisible();
    await setTestCategory(request, bearer(token), defaultSubsidiary.id, E2E_YEAR, 'Electricity');
    const draft = await request.post(`${API_BASE}/activity-records`, {
      headers: bearer(token),
      data: { subsidiaryId: defaultSubsidiary.id, locationId: null, reportingYear: E2E_YEAR, reportingPeriod: E2E_PERIOD,
        periodValue: 'Q1', category: 'Electricity', activityValue: 1, activityUnit: 'kWh', varianceReason: null, input: null },
    });
    expect(draft.status(), await draft.text()).toBe(201);
    // Removed again, so the organisation's teardown is not held by a record.
    const removed = await request.delete(`${API_BASE}/activity-records/${(await draft.json()).id}`, { headers: bearer(token) });
    expect(removed.ok(), await removed.text()).toBe(true);

    // And a facility is added to it as to any subsidiary (from the register,
    // the List view of Companies since PR2).
    await page.goto(COMPANY_REGISTER_PATH);
    const row = page.locator('tr', { hasText: company });
    await expect(row).toHaveCount(1);
    // On the company's own page since Phase 3 (item 10): name and type.
    await row.getByRole('cell').first().click();
    await page.waitForURL(/\/subsidiaries\/[0-9a-f-]{36}$/);
    await page.getByLabel('Name *', { exact: true }).fill('E2E Registered Plant');
    await page.getByRole('combobox', { name: 'Location type *' }).click();
    await page.getByRole('option', { name: 'Office', exact: true }).click();
    await page.getByRole('button', { name: '+ Add location', exact: true }).click();
    await expect(page.getByTestId('location-row').filter({ hasText: 'E2E Registered Plant' })).toBeVisible();

    // The same address again: the same answer, and still one organisation.
    await page.context().clearCookies();
    await page.goto('/register');
    await page.locator('#firstName').fill('Ada');
    await page.locator('#lastName').fill('Yilmaz');
    await page.locator('#companyName').fill(`${company} again`);
    await page.locator('#jobTitle').fill('Sustainability Manager');
    await page.locator('#email').fill(email);
    await page.locator('#registrationCode').fill(CODE);
    await page.locator('#consent').click();
    await page.getByRole('button', { name: 'Register', exact: true }).click();
    await expect(page.getByText('Check your email')).toBeVisible();
    await expect(page.getByText(`If ${email} does not have an account yet`)).toBeVisible();
    // The work follows the answer: give the job time to run, then look for what it must not have made.
    await page.waitForTimeout(1_500);
    expect(await organisationsNamed(`${company} again`)).toBe(0);
    expect(await organisationsNamed(company)).toBe(1);
    expect((await registeredAccount(email))!.organisationId).toBe(account.organisationId);
  });

  test('the page speaks Turkish to a Turkish visitor', async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'tonyai-locale', value: 'tr', url: baseURL ?? 'http://localhost:3000' }]);
    await page.goto('/register');
    await expect(page.getByText('Şirketinizi kaydedin')).toBeVisible();
    for (const label of ['Ad', 'Soyad', 'Şirket Adı', 'Unvan', 'Şirket E-postası', 'Kayıt kodu']) {
      await expect(page.getByLabel(label, { exact: true })).toBeVisible();
    }
    await expect(page.getByText('Yer tutucu metin — nihai aydınlatma metni değildir')).toBeVisible();

    // Submitted in Turkish, the account — and so its invitation email — is Turkish.
    const turkishEmail = `e2e-registration-tr-${run}@tonyai.local`;
    await page.getByLabel('Ad', { exact: true }).fill('Ayşe');
    await page.getByLabel('Soyad', { exact: true }).fill('Yılmaz');
    await page.getByLabel('Şirket Adı', { exact: true }).fill(`${company} TR`);
    await page.getByLabel('Unvan', { exact: true }).fill('Sürdürülebilirlik Müdürü');
    await page.getByLabel('Şirket E-postası', { exact: true }).fill(turkishEmail);
    await page.getByLabel('Kayıt kodu', { exact: true }).fill(CODE);
    await page.locator('#consent').click();
    await page.getByRole('button', { name: 'Kaydol', exact: true }).click();
    await expect(page.getByText('E-postanızı kontrol edin')).toBeVisible();
    await expect.poll(async () => (await registeredAccount(turkishEmail))?.language, { timeout: 15_000 }).toBe('tr');
    expect(await registeredAccount(turkishEmail)).toMatchObject({ jobTitle: 'Sürdürülebilirlik Müdürü', legalName: `${company} TR` });
  });

  test('says so when registration is switched off, and offers a retry when it cannot be reached', async ({ page }) => {
    await page.route('**/api/v1/auth/registration', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ statusCode: 404, code: 'registration_unavailable', message: 'Registration is not available' }),
      }),
    );
    await page.goto('/register');
    await expect(page.getByText('Registration is not available', { exact: true })).toBeVisible();
    await expect(page.locator('#registrationCode')).toHaveCount(0);

    await page.unroute('**/api/v1/auth/registration');
    await page.route('**/api/v1/auth/registration', (route) => route.abort());
    await page.goto('/register');
    await expect(page.getByText('Registration could not be loaded')).toBeVisible();
    await expect(page.locator('#registrationCode')).toHaveCount(0);
    // Reachable again: Try again brings the form.
    await page.unroute('**/api/v1/auth/registration');
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(page.locator('#registrationCode')).toBeVisible();
  });

  test('the sign-in page offers registration while it is open, in the visitor\'s language', async ({ page, context, baseURL }) => {
    await page.goto('/login');
    const link = page.getByRole('link', { name: 'Register your company', exact: true });
    await expect(link).toBeVisible();
    await expect(page.getByText('No account yet?')).toBeVisible();
    // A path on this web app, never another host's page.
    await expect(link).toHaveAttribute('href', '/register');
    await link.click();
    await page.waitForURL((url) => url.pathname === '/register');
    expect(new URL(page.url()).origin).toBe(new URL(baseURL ?? 'http://localhost:3000').origin);
    await expect(page.locator('#registrationCode')).toBeVisible();

    await context.addCookies([{ name: 'tonyai-locale', value: 'tr', url: baseURL ?? 'http://localhost:3000' }]);
    await page.goto('/login');
    await expect(page.getByText('Hesabınız yok mu?')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Şirketinizi kaydedin', exact: true })).toBeVisible();
  });

  test('the sign-in page offers no registration where it is off or cannot be read, and still signs in', async ({ page }) => {
    let asked = 0;
    await page.route('**/api/v1/auth/registration', (route) => {
      asked += 1;
      return route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ statusCode: 404, code: 'registration_unavailable', message: 'Registration is not available' }),
      });
    });
    await page.goto('/login');
    // The answer has arrived before the absence is asserted.
    await expect.poll(() => asked).toBeGreaterThan(0);
    await expect(page.locator('#email')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Register your company' })).toHaveCount(0);
    await expect(page.getByText('No account yet?')).toHaveCount(0);
    await expect(page.getByText(/registration/i)).toHaveCount(0);

    await page.unroute('**/api/v1/auth/registration');
    let aborted = 0;
    await page.route('**/api/v1/auth/registration', (route) => {
      aborted += 1;
      return route.abort();
    });
    await page.goto('/login');
    await expect.poll(() => aborted).toBeGreaterThan(0);
    await expect(page.getByRole('link', { name: 'Register your company' })).toHaveCount(0);
    // No error is shown for it, and signing in does not depend on it.
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
    await login(page, ADMIN_EMAIL);
  });

  test('a page built for another notice than the API records shows no form', async ({ page }) => {
    await page.route('**/api/v1/auth/registration', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ consentVersion: 'kvkk-other-build', consentIsPlaceholder: false }) }),
    );
    await page.goto('/register');
    await expect(page.getByText('This page is out of date')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reload the page', exact: true })).toBeVisible();
    await expect(page.locator('#registrationCode')).toHaveCount(0);
  });

  test('a signed-in visitor has nothing to register and goes to the dashboard', async ({ page }) => {
    await login(page, ADMIN_EMAIL);
    await page.goto('/register');
    await page.waitForURL((url) => url.pathname === '/');
    await expect(page.locator('#registrationCode')).toHaveCount(0);
  });
});
