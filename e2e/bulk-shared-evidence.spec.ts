import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { BulkRecentUploadsDTO } from '@tonyai/shared-types';
import enBulk from '../apps/web/messages/en/bulkFlow.json';
import enFuel from '../apps/web/messages/en/fuel.json';
import { removePrincipals } from './bulk-fixtures';
import {
  ADMIN_EMAIL, API_BASE, APPROVER_EMAIL, BULK_UPLOAD_CATEGORY, CENTRAL_REPORTER_MEMBERSHIP,
  EVIDENCE_FIXTURE, REPORTER_EMAIL, SUB, bearer, cleanupFuelData, cleanupFuelFactorFixture,
  createBulkPrincipal, csvFile, deleteBulkMappingsSince, getAccessToken, login, seedFuelFactorFixture, trackBulkUploads,
} from './helpers';

// The disposable accounts sign in with per-run passwords.
test.use({ trace: 'off' });
test.beforeAll(async () => { await seedFuelFactorFixture(); });
test.afterAll(async () => { await cleanupFuelFactorFixture(); });

test('each routed super admin opens the reporter’s PDF from their own package', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  const startedAt = Date.now();
  const run = String(startedAt);
  const accounts: Awaited<ReturnType<typeof createBulkPrincipal>>[] = [];
  try {
    const reporter = await createBulkPrincipal(request, REPORTER_EMAIL, [
      { from: SUB.gas, to: SUB.energy }, { from: SUB.mfg, to: SUB.logistics },
    ]);
    accounts.push(reporter);
    const reviewers = [];
    for (const company of [SUB.energy, SUB.logistics]) {
      const reviewer = await createBulkPrincipal(request, APPROVER_EMAIL, [{ from: company, to: company }]);
      accounts.push(reviewer);
      reviewers.push({ company, reviewer });
    }
    await login(page, reporter.email, { password: reporter.password, membership: CENTRAL_REPORTER_MEMBERSHIP });
    trackBulkUploads(page);
    await page.goto('/data-entry');
    await page.getByTestId('central-reporter-bulk').click();
    const file = csvFile(`shared-${run}.csv`, [
      ['Filo', 'Plaka', 'Tip', 'Miktar', 'Tarih', 'Satış ID', `Not ${run}`],
      ['TonyAI Energy', '34 ABC 101', 'MOTORİN', 12, '2025-07-01', `T8-E-${run}`, ''],
      ['TonyAI Logistics A.Ş.', '35 KLM 202', 'MOTORİN', 18, '2025-07-02', `T8-L-${run}`, ''],
    ]);
    await page.getByTestId('bulk-file-input').setInputFiles(file);
    for (const step of ['columns', 'values', 'preview']) {
      await page.getByTestId('bulk-next').click();
      await expect(page.getByTestId(`bulk-step-${step}`)).toBeVisible();
    }
    await expect(page.getByTestId('bulk-package')).toHaveCount(2);
    await page.getByTestId('bulk-evidence-all').setInputFiles(EVIDENCE_FIXTURE);
    await page.getByTestId('bulk-send').click();
    await expect(page.getByTestId('bulk-result-package')).toContainText([enBulk.result.submitted, enBulk.result.submitted]);
    const recent = await request.get(`${API_BASE}/bulk-uploads`, {
      params: { category: BULK_UPLOAD_CATEGORY }, headers: bearer(reporter.token, CENTRAL_REPORTER_MEMBERSHIP),
    });
    expect(recent.status()).toBe(200);
    const { items } = await recent.json() as BulkRecentUploadsDTO;
    const uploaded = items.find(item => item.fileName === file.name);
    expect(uploaded?.packages).toHaveLength(2);
    const pdf = await readFile(EVIDENCE_FIXTURE);
    for (const { company, reviewer } of reviewers) {
      const batch = uploaded!.packages.find(p => p.subsidiaryId === company);
      expect(batch?.status).toBe('submitted');
      const reviewerPage = await browser.newPage();
      try {
        await login(reviewerPage, reviewer.email, { password: reviewer.password, membership: company });
        await reviewerPage.goto('/review');
        await reviewerPage.getByTestId('review-tab-batches').click();
        const card = reviewerPage.locator(`[data-testid="review-package-card"][data-package-id="${batch!.fuelBatchId}"]`);
        const [opened] = await Promise.all([
          reviewerPage.context().waitForEvent('request', req => new URL(req.url()).pathname.includes('/object/sign/evidence/')),
          card.getByRole('button', { name: enFuel.card.openFile.replace('{name}', 'sample-invoice.pdf') }).click(),
        ]);
        const document = await reviewerPage.request.get(opened.url());
        expect(document.status()).toBe(200);
        expect(await document.body()).toEqual(pdf);
      } finally {
        await reviewerPage.close();
      }
    }
  } finally {
    try {
      await cleanupFuelData(request);
      const reporter = accounts[0];
      if (reporter) {
        const admin = await getAccessToken(request, ADMIN_EMAIL);
        await deleteBulkMappingsSince(request, bearer(admin), startedAt, BULK_UPLOAD_CATEGORY, reporter.id);
      }
    } finally {
      await removePrincipals(accounts);
    }
  }
});
