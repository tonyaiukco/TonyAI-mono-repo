import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, AUDITOR_EMAIL, login } from './helpers';
import type { AcceptNoticeRequest, PublishedNoticeDTO } from '@tonyai/shared-types';

// Editions are injected into the browser bootstrap response. No legal text is
// published. The PostgreSQL integration exercises the receipt and audit paths.
for (const email of [ADMIN_EMAIL, AUDITOR_EMAIL]) {
  test(`requires separate unchecked decisions before a direct link opens for ${email}`, async ({ page }) => {
    await login(page, email);
    const editions: PublishedNoticeDTO[] = [
      { kind: 'kvkk_disclosure', purpose: 'acknowledgement', version: 'test-disclosure-v2', publishedAt: '2026-01-01T00:00:00Z',
        text: { en: 'Test disclosure edition', tr: 'Test aydınlatma metni' }, pending: true },
      { kind: 'kvkk_explicit_consent', purpose: 'consent', version: 'test-consent', publishedAt: '2026-01-01T00:00:00Z',
        text: { en: 'Test consent edition', tr: 'Test rıza metni' }, pending: true },
    ];
    const receipts: AcceptNoticeRequest[] = [];
    await page.route('**/api/v1/me', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), pendingNotices: editions.filter(n => !receipts.some(r => r.kind === n.kind)) } });
    });
    await page.route('**/api/v1/me/notices', async route => {
      const body = route.request().postDataJSON() as AcceptNoticeRequest;
      receipts.push(body);
      await route.fulfill({ json: { ...body, acceptedAt: new Date().toISOString() } });
    });
    await page.goto('/emissions');
    const disclosure = page.locator('section[aria-labelledby="kvkk_disclosure"]');
    const consent = page.locator('section[aria-labelledby="kvkk_explicit_consent"]');
    await expect(disclosure.getByText('Test disclosure edition')).toBeVisible();
    await expect(consent.getByText('Test consent edition')).toBeVisible();
    const proceed = page.getByRole('button', { name: 'Continue', exact: true });
    await expect(disclosure.getByRole('checkbox')).not.toBeChecked();
    await expect(consent.getByRole('checkbox')).not.toBeChecked();
    await disclosure.getByRole('checkbox').check();
    await expect(proceed).toBeDisabled();
    await consent.getByRole('checkbox').check();
    await proceed.click();
    await expect(disclosure).toHaveCount(0);
    expect(receipts).toEqual(editions.map(({ kind, version }) => ({ kind, version, language: 'en', accepted: true })));
  });
}
