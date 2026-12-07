import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { BulkRecentUploadsDTO } from '@tonyai/shared-types';
import enBulk from '../apps/web/messages/en/bulkFlow.json';
import enFuel from '../apps/web/messages/en/fuel.json';
import enCategories from '../apps/web/messages/en/categories.json';
import enDataEntry from '../apps/web/messages/en/dataEntry.json';
import { removePrincipals } from './bulk-fixtures';
import {
  ADMIN_EMAIL, API_BASE, APPROVER_EMAIL, BULK_UPLOAD_CATEGORY, CENTRAL_REPORTER_MEMBERSHIP,
  EVIDENCE_FIXTURE, REPORTER_EMAIL, SUB, bearer, cleanupFuelData, cleanupFuelFactorFixture,
  createBulkPrincipal, csvFile, deleteBulkMappingsSince, getAccessToken, login, pickByFieldLabel, seedFuelFactorFixture, trackBulkUploads,
  declareTestCategories, restoreTestCategories,
} from './helpers';

// The disposable accounts sign in with per-run passwords.
test.use({ trace: 'off' });
test.beforeAll(async ({ request }) => {
  await seedFuelFactorFixture();
  for (const company of [SUB.energy, SUB.logistics]) await declareTestCategories(request, company, 2025, ['Mobile Combustion']);
});
test.afterAll(async () => { await cleanupFuelFactorFixture(); await restoreTestCategories(); });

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
    // The common form (item 27): Mobile Combustion, then Bulk upload.
    await pickByFieldLabel(page, enDataEntry.category, enCategories[BULK_UPLOAD_CATEGORY]);
    await page.getByTestId('entry-mode-bulk').click();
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
    const evidenceIds = new Map<string, string>();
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
        await expect(card).toBeVisible();
        await expect(card.getByText(enFuel.review.notYours, { exact: true })).toHaveCount(0);
        await expect(card).toContainText(`${enFuel.card.decidedBy}: ${enFuel.card.approver.super_admin}`);
        const [signed, opened] = await Promise.all([
          reviewerPage.waitForResponse(res => /\/evidence\/[0-9a-f-]+\/url$/.test(new URL(res.url()).pathname)),
          reviewerPage.context().waitForEvent('request', req => new URL(req.url()).pathname.includes('/object/sign/evidence/')),
          card.getByRole('button', { name: enFuel.card.openFile.replace('{name}', 'sample-invoice.pdf') }).click(),
        ]);
        expect(signed.status()).toBe(200);
        const id = new URL(signed.url()).pathname.split('/').at(-2)!;
        evidenceIds.set(company, id);
        const document = await reviewerPage.request.get(opened.url());
        expect(document.status()).toBe(200);
        expect(await document.body()).toEqual(pdf);
        await card.getByTestId('review-package-open').click();
        await expect(reviewerPage.getByRole('button', { name: enFuel.sheet.approve, exact: true })).toBeVisible();
      } finally {
        await reviewerPage.close();
      }
    }
    const logisticsEvidence = evidenceIds.get(SUB.logistics)!;
    expect(evidenceIds.get(SUB.energy)).not.toBe(logisticsEvidence);
    const energy = reviewers.find(({ company }) => company === SUB.energy)!;
    const denied = await request.get(`${API_BASE}/evidence/${logisticsEvidence}/url`, {
      headers: bearer(energy.reviewer.token, SUB.energy),
    });
    expect(denied.status()).toBe(404);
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
