import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, API_BASE, E2E_YEAR, bearer, getAccessToken, login } from './helpers';
import enDashboard from '../apps/web/messages/en/dashboard.json';
import enEmissions from '../apps/web/messages/en/emissions.json';
import enReports from '../apps/web/messages/en/reports.json';
import enDataEntry from '../apps/web/messages/en/dataEntry.json';
import trDashboard from '../apps/web/messages/tr/dashboard.json';
import trEmissions from '../apps/web/messages/tr/emissions.json';
import trReports from '../apps/web/messages/tr/reports.json';
import trDataEntry from '../apps/web/messages/tr/dataEntry.json';

const messages = { en: { dashboard: enDashboard, emissions: enEmissions, reports: enReports, dataEntry: enDataEntry }, tr: { dashboard: trDashboard, emissions: trEmissions, reports: trReports, dataEntry: trDataEntry } };

test('the four operational screens omit the retired notices in both languages and keep the dashboard tracker', async ({ page, request }) => {
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  try {
    const summary = await request.get(`${API_BASE}/emissions/context/summary?year=${E2E_YEAR}`, { headers });
    expect(summary.ok()).toBe(true);
    const { totals } = (await summary.json()).data as { totals: { scope1: number; scope2: number; total: number } };
    expect(totals.total).toBeCloseTo(totals.scope1 + totals.scope2, 8);
    await login(page, ADMIN_EMAIL);
    for (const language of ['en', 'tr'] as const) {
      const words = messages[language];
      if (language === 'tr') {
        await page.getByRole('button', { name: 'Turkish' }).click();
        await expect(page.getByRole('heading', { name: trDataEntry.title, exact: true })).toBeVisible();
      }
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
        const retired = language === 'en'
          ? /boundary version|obligations?|coverage is shown below|non-authoritative|need not all be authoritative|inventory coverage \(live\)|Scope 3 is not covered by this inventory|declare or edit the boundary|live preview — not an issued report/i
          : /sınır sürümü|yükümlülük|kapsamı aşağıda gösterilir|yetkili olmayan|hepsi yetkili olmayabilir|envanter kapsamı \(canlı\)|kapsam 3 bu envanterin kapsamında değildir|sınırı beyan et ya da düzenle|canlı önizleme — kesinleştirilmiş bir rapor değildir/i;
        await expect(page.locator('body')).not.toContainText(retired);
        if (path === '/reports') {
          const displayed = new Intl.NumberFormat(language === 'en' ? 'en-GB' : 'tr-TR', { maximumFractionDigits: 1 }).format(totals.total);
          await expect(page.getByText(words.reports.tiles.total, { exact: true }).locator('..'))
            .toContainText(words.reports.tonnes.replace('{value}', displayed));
        }
        if (path === '/') await expect(page.getByText(words.dashboard.matrix.subsidiary, { exact: true }).first()).toBeVisible();
      }
    }
  } finally {
    await request.patch(`${API_BASE}/me/preferences`, { headers, data: { language: 'en' } });
  }
});
