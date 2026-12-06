import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, AUDITOR_EMAIL, API_BASE, bearer, getAccessToken, login } from './helpers';
import type { AcceptNoticeRequest, PublishedNoticeDTO } from '@tonyai/shared-types';

const editions: PublishedNoticeDTO[] = [
  { kind: 'kvkk_disclosure', purpose: 'acknowledgement', version: 'test-disclosure-v2', publishedAt: '2026-01-01T00:00:00Z',
    text: { en: 'Test disclosure edition', tr: 'Test aydınlatma metni' }, pending: true },
  { kind: 'kvkk_explicit_consent', purpose: 'consent', version: 'test-consent', publishedAt: '2026-01-01T00:00:00Z',
    text: { en: 'Test consent edition', tr: 'Test rıza metni' }, pending: true },
];

// Editions are injected into the browser bootstrap response. No legal text is
// published. The PostgreSQL integration exercises the receipt and audit paths.
for (const email of [ADMIN_EMAIL, AUDITOR_EMAIL]) {
  test(`requires separate unchecked decisions before a direct link opens for ${email}`, async ({ page, request }) => {
    await login(page, email);
    const account = await request.get(`${API_BASE}/me`, { headers: bearer(await getAccessToken(request, email)) });
    expect(account.ok()).toBe(true);
    const profile = await account.json();
    const receipts: AcceptNoticeRequest[] = [];
    await page.route('**/api/v1/me', async route => {
      await route.fulfill({ json: { ...profile, pendingNotices: editions.filter(n => !receipts.some(r => r.kind === n.kind)) } });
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

for (const language of ['en', 'tr'] as const) {
  test(`registration sends two independent decisions for the displayed ${language} editions`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'tonyai-locale', value: language, url: baseURL ?? 'http://localhost:3000' }]);
    const posts: Array<{ consentVersion: string; notices: AcceptNoticeRequest[] }> = [];
    await page.route('**/api/v1/auth/registration', async route => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: { consentVersion: editions[0].version, consentIsPlaceholder: false, notices: editions } });
      }
      posts.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { accepted: true } });
    });
    await page.goto('/register');
    const checks = page.getByRole('checkbox');
    await expect(checks).toHaveCount(2);
    for (const edition of editions) await expect(page.getByText(edition.text[language], { exact: true })).toBeVisible();
    for (const [id, value] of Object.entries({ firstName: 'Ada', lastName: 'Yilmaz', companyName: 'Browser test',
      jobTitle: 'Reviewer', email: 'reviewed-edition@tonyai.local', registrationCode: 'local' })) await page.locator('#' + id).fill(value);
    await expect(checks.nth(0)).not.toBeChecked();
    await expect(checks.nth(1)).not.toBeChecked();
    await checks.nth(0).check();
    const submit = page.getByRole('button', { name: language === 'tr' ? 'Kaydol' : 'Register', exact: true });
    await submit.click();
    expect(posts).toEqual([]);
    await checks.nth(1).check();
    await submit.click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ consentVersion: editions[0].version,
      notices: editions.map(({ kind, version }) => ({ kind, version, language, accepted: true })) });
  });
}
