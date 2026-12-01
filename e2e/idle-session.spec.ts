import { expect, test } from '@playwright/test';
import en from '../apps/web/messages/en/auth.json';
import tr from '../apps/web/messages/tr/auth.json';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import {
  DUAL_EMAIL,
  PASSWORD,
  ROOT_MEMBERSHIP,
  SUB,
  VIEWER_EMAIL,
  chooseMembership,
  landAfterSignIn,
  login,
  storedMembership,
} from './helpers';

const minute = 60_000;

/**
 * BUG-13's one-hour idle sign-out, with the company picker of phase3 (design
 * D4): the viewer is an auditor, so its tiles are the organisation's companies
 * and `login` chooses the whole organisation. The selection lives in the tab's
 * own sessionStorage, so a tab opened beside it asks again, and the idle
 * sign-out clears it — the next sign-in meets the picker (Bug Report v5 item
 * 03: "1 saatlik oturum zaman aşımından sonra yeniden girişte seçim ekranı
 * tekrar gelir"). Read-only.
 */
for (const [locale, catalogue] of Object.entries({ en, tr })) {
  test(`an idle viewer must sign in again (${locale})`, async ({ page, context, baseURL }) => {
    await page.clock.install();
    await login(page, VIEWER_EMAIL);
    await context.addCookies([{ name: 'tonyai-locale', value: locale, url: baseURL! }]);
    await page.clock.fastForward(61 * minute);
    await expect(page).toHaveURL(/\/login\?reason=idle$/);
    await expect(page.getByText(catalogue.signIn.idle)).toBeVisible();
    await expect(page.locator('#password')).toBeVisible();
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
  });
}

test('the company picker comes back after the idle sign-out and a new sign-in', async ({ page }) => {
  await page.clock.install();
  await login(page, DUAL_EMAIL, { membership: SUB.mfg });
  expect(await storedMembership(page)).toMatchObject({ key: SUB.mfg });

  await page.clock.fastForward(61 * minute);
  await expect(page).toHaveURL(/\/login\?reason=idle$/);
  // The idle sign-out forgot the tab's selection with the account.
  expect(await storedMembership(page)).toBeNull();

  await page.locator('#email').fill(DUAL_EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#password').press('Enter');
  await page.waitForURL((url) => url.pathname === '/select-company');
  await expect(page.getByTestId('select-company-title')).toBeVisible();
  // Nothing is preselected: no tile says "Current".
  await expect(page.getByTestId(`membership-tile-${SUB.mfg}`)).toBeVisible();
  await expect(page.getByTestId('select-company-tiles')).not.toContainText(enCompanySelection.current);
  await chooseMembership(page, SUB.gas);
  expect(await storedMembership(page)).toMatchObject({ key: SUB.gas });
});

for (const secondTab of [false, true]) {
  test(`activity at minute 59 keeps the viewer signed in (${secondTab ? 'another tab' : 'same tab'})`, async ({ page, context }) => {
    // Keep the simulated two hours inside the real auth server's token lifetime.
    await page.clock.install({ time: Date.now() - 120 * minute });
    await login(page, VIEWER_EMAIL);
    // Freeze the context before the second tab can write an activity timestamp
    // that the first tab's independently running fake clock still sees as future.
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 5000));
    const active = secondTab ? await context.newPage() : page;
    if (secondTab) {
      // The selection is per tab: a new tab asks for the company again.
      await active.goto('/');
      await active.waitForURL((url) => url.pathname === '/select-company');
      await chooseMembership(active, ROOT_MEMBERSHIP);
      await expect(active.getByTestId('dashboard-title')).toBeVisible();
    }
    await expect(page.getByTestId('dashboard-title')).toBeVisible();
    await page.clock.fastForward(59 * minute);
    const activityAt = await active.evaluate(() => Date.now());
    await active.keyboard.press('Shift');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('tonyai-last-activity'))).toBe(String(activityAt));
    await page.clock.fastForward(2 * minute);
    await expect(page).toHaveURL(url => url.pathname === '/');
    await expect(page.getByTestId('dashboard-title')).toBeVisible();
    await page.clock.fastForward(minute);
    await expect(page.getByTestId('dashboard-title')).toBeVisible();
    await page.clock.fastForward(58 * minute);
    await expect(page).toHaveURL(/\/login\?reason=idle$/);
  });
}

test('a reopened tab checks inactivity before mounting the dashboard', async ({ page, context }) => {
  await page.clock.install();
  await login(page, VIEWER_EMAIL);
  const reopened = await context.newPage();
  await page.close();
  await reopened.clock.fastForward(61 * minute);
  const protectedRequests: string[] = [];
  reopened.on('request', request => {
    if (request.url().includes('/api/v1/') && !request.url().includes('/auth/registration')) protectedRequests.push(request.url());
  });
  await reopened.goto('/');
  await expect(reopened).toHaveURL(/\/login\?reason=idle$/);
  expect(protectedRequests).toEqual([]);
});

test('a password exchange in another tab takes precedence over the old idle deadline', async ({ page, context }) => {
  // The browser's clock starts two hours behind the auth server's: the 61 minutes
  // fast-forwarded below pass the old idle deadline yet stay inside the lifetime
  // of the token the server issues on the exchange. Started at the real time, the
  // jump outran that one-hour token, and the new tab read its fresh session as
  // expired ("Your account could not be loaded") whenever its first account read
  // came late — the nightly e2e on main failed so (2026-11-27).
  await page.clock.install({ time: Date.now() - 120 * minute });
  const signIn = await context.newPage();
  await signIn.goto('/login');
  await login(page, VIEWER_EMAIL);
  // Both tabs must observe the same instant when the delayed exchange writes its timestamp
  // (an instant on the browser's clock, a few seconds ahead of it).
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 5000));
  await signIn.locator('#email').fill(VIEWER_EMAIL);
  await signIn.locator('#password').fill(PASSWORD);

  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  await signIn.route('**/auth/v1/token?grant_type=password', async route => {
    await paused;
    await route.continue();
  });
  const exchange = signIn.waitForRequest('**/auth/v1/token?grant_type=password');
  await signIn.getByRole('button', { name: 'Sign in' }).click();
  await exchange;
  try {
    await page.clock.fastForward(61 * minute);
    await expect(page.getByTestId('dashboard-title')).toHaveCount(0);
  } finally {
    release();
  }
  // The signing-in tab chooses its company (its own selection). The first tab
  // is not sent to the sign-in page: the exchange took precedence, and it
  // reloads into the new session. It met its old deadline, though, and forgot
  // its company there with the account (phase3 design D3: "the picker returns
  // after the timeout"), so it asks for one again.
  await landAfterSignIn(signIn, ROOT_MEMBERSHIP);
  await expect(page).not.toHaveURL(/\/login/);
  await landAfterSignIn(page, ROOT_MEMBERSHIP);
  await signIn.reload();
  await expect(signIn.getByTestId('dashboard-title')).toBeVisible();
});
