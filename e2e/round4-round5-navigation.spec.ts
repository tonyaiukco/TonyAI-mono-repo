import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, API_BASE, bearer, getAccessToken, login } from './helpers';
import en from '../apps/web/messages/en/nav.json';
import tr from '../apps/web/messages/tr/nav.json';

for (const [locale, words] of [['en', en], ['tr', tr]] as const) {
  test(`the logo refreshes the current dashboard and asks once about unsaved data (${locale})`, async ({ page, request }) => {
    const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
    await request.patch(`${API_BASE}/me/preferences`, { headers, data: { language: locale } });
    try {
      let reads = 0;
      await page.route('**/emissions/context/summary?**', async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.data.totals.scope1 = 880 + ++reads;
        body.data.totals.total = body.data.totals.scope1 + body.data.totals.scope2;
        await route.fulfill({ response, json: body });
      });
      await login(page, ADMIN_EMAIL);
      const brand = page.getByTestId('dashboard-brand');
      await expect.poll(() => reads).toBeGreaterThan(0);
      const initial = reads;
      await page.getByRole('button', { name: words.collapse }).click();
      await brand.focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => reads).toBe(initial + 1);
      const figure = new Intl.NumberFormat(locale === 'tr' ? 'tr-TR' : 'en-GB').format(880 + reads);
      await expect(page.locator('main')).toContainText(figure);
      await page.goto('/data-entry');
      const amount = page.locator('input[inputmode="decimal"]').first();
      await expect(amount).toBeVisible();
      await amount.fill('123');
      const before = reads;
      const dialogs: string[] = [];
      page.on('dialog', async dialog => {
        dialogs.push(dialog.message());
        if (dialogs.length === 1) await dialog.dismiss();
        else await dialog.accept();
      });
      await brand.click();
      expect(dialogs).toEqual([words.leaveUnsaved]);
      await expect(amount).toHaveValue('123');
      expect(reads).toBe(before);
      await brand.click();
      await expect(page).toHaveURL(url => url.pathname === '/');
      await expect.poll(() => reads).toBe(before + 1);
      expect(dialogs).toEqual([words.leaveUnsaved, words.leaveUnsaved]);
      await page.goto('/data-entry');
      await expect(amount).toBeVisible();
      const original = await amount.inputValue();
      await amount.fill('321');
      await amount.fill(original);
      await brand.click();
      await expect(page).toHaveURL(url => url.pathname === '/');
      expect(dialogs).toHaveLength(2);
    } finally {
      // The last navigation can still be reading its intercepted summary.
      await page.unrouteAll({ behavior: 'wait' });
      await request.patch(`${API_BASE}/me/preferences`, { headers, data: { language: 'en' } });
    }
  });
}
