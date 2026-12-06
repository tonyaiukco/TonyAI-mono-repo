import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, API_BASE, E2E_YEAR, bearer, getAccessToken, login } from './helpers';
import { MESSAGES } from '../apps/web/messages';

test('the four operational screens omit the retired notices in both languages and keep the dashboard tracker', async ({ page, request }) => {
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  try {
    await login(page, ADMIN_EMAIL);
    for (const language of ['en', 'tr'] as const) {
      const words = MESSAGES[language];
      if (language === 'tr') await page.getByRole('button', { name: MESSAGES.en.nav.languages.tr }).click();
      for (const [path, title, ready] of [
        ['/', words.dashboard.title, 'dashboard-title'],
        ['/emissions', words.emissions.title, 'summary-scope1'],
        ['/reports', words.reports.title, 'report-preview-subtitle'],
        ['/data-entry', words.dataEntry.title, 'sign-out'],
      ] as const) {
        await page.goto(`${path}?year=${E2E_YEAR}`);
        await expect(page.getByRole('heading', { name: title, exact: true }).first()).toBeVisible();
        await expect(page.getByTestId(ready).first()).toBeVisible();
        for (const notice of ['coverage-card', 'dashboard-non-authoritative', 'non-authoritative-warning', 'scope3-disclosure', 'live-banner']) {
          await expect(page.getByTestId(notice)).toHaveCount(0);
        }
        if (path === '/') await expect(page.getByText(words.dashboard.matrix.subsidiary, { exact: true }).first()).toBeVisible();
      }
    }
  } finally {
    await request.patch(`${API_BASE}/me/preferences`, { headers, data: { language: 'en' } });
  }
});
