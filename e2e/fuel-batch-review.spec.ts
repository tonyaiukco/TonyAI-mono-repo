import ExcelJS from 'exceljs';
import trFuel from '../apps/web/messages/tr/fuel.json';
import { expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { test } from './bulk-fixtures';
import { readFileSync } from 'node:fs';
import enErrors from '../apps/web/messages/en/errors.json';
import enFuel from '../apps/web/messages/en/fuel.json';
import enTrail from '../apps/web/messages/en/recordTrail.json';
import {
  API_BASE,
  ADMIN_EMAIL,
  APPROVER_EMAIL,
  CENTRAL_REPORTER_MEMBERSHIP,
  ENTRY_EMAIL,
  EVIDENCE_FIXTURE,
  SUB,
  bearer,
  cleanupFuelData,
  deleteBulkMappingsSince,
  createBulkUploadDraft,
  csvFile,
  getAccessToken,
  login,
  loadOfficialTrForApproval,
  sendBulkUploadAndForm,
} from './helpers';

/**
 * phase3 task 10.4 (fuel-batch-review): a central reporter's package through
 * the review queue's package card and the package sheet.
 *
 * `entry@` holds a central reporter grant for TonyAI Logistics; under that
 * membership it sends a bulk upload of two diesel rows of March 2025 for
 * Logistics (one package, one on-road diesel record of 1,168 L), decided by
 * Logistics' super_admin (`approver@`, acting under its Logistics membership).
 * The package walks submit → open (review) → return → a further evidence file →
 * resubmit → approve, and after each step the company's counted 2025 total
 * (`/emissions/summary`) is unchanged until approval adds X.
 *
 * The card states the entity, the period, the rows, litres per fuel, tCO₂e,
 * the evidence, the uploader, the central reporter mark and the upload's
 * skipped rows, and shows no evidence-reading mark; the sheet's row table
 * filters by fuel and plate and states the total of the rows shown.
 *
 * Arranged through the API (upload, evidence, submit), acted on in the review
 * queue. Lane: Logistics, March 2025; everything the spec makes is removed in
 * `afterAll` (`cleanupFuelData` takes recorded bulk uploads too).
 */
test.describe.configure({ mode: 'serial' });
// The disposable reporter uses Auth admin traffic.
test.use({ trace: 'off' });

const LITRES = 1168;
const PLATE = '34 ABC 123';
const REASON = 'E2E: the March statement is missing';
/** Two diesel rows for Logistics, March 2025, one road plate; a third row with no quantity is skipped. */
const CSV = csvFile('e2e-fuel-package.csv', [
  ['Company', 'Plate', 'Product', 'Litres', 'Date'],
  ['TonyAI Logistics', PLATE, 'Diesel', '600.5', '2025-03-10'],
  ['TonyAI Logistics', PLATE, 'Diesel', '567.5', '2025-03-20'],
  ['TonyAI Logistics', PLATE, 'Diesel', '', '2025-03-21'],
]);
const COLUMNS = { entity: 1, plate: 2, fuel: 3, quantity: 4, period: 5 };

/** A request under one membership (phase3 design D3): a company id, or the central reporter membership. */
const as = (token: string, membership: string) => bearer(token, membership);

interface PackageRead {
  id: string;
  status: string;
  approver: string | null;
  submittedAt: string | null;
  submissionCount: number;
  rowCount: number;
  litres: string;
  tCo2e: number | null;
  package: { entityName: string; enteredByCentralReporter: boolean; uploader: { name: string | null } } | null;
  records?: Array<{ id: string; activityType: string; status: string; litres: string }>;
  evidence?: Array<{ id: string; fileName: string }>;
}

test.beforeAll(async ({ request }) => {
  await cleanupFuelData(request);
  await loadOfficialTrForApproval();
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  const tick = await request.put(`${API_BASE}/boundary-declarations/2025/cells`, {
    headers, data: { subsidiaryId: SUB.logistics, locationId: null, category: 'Mobile Combustion', applicability: 'included' },
  });
  expect(tick.status(), await tick.text()).toBe(200);
});
test.afterAll(async ({ request }) => {
  await cleanupFuelData(request);
});

async function readPackage(request: APIRequestContext, headers: Record<string, string>, id: string): Promise<PackageRead> {
  const res = await request.get(`${API_BASE}/fuel-batches/${id}`, { headers });
  expect(res.status(), await res.text()).toBe(200);
  return res.json();
}

/** Logistics' counted 2025 total, as the dashboard reads it (submitted, in review, approved and locked records). */
async function counted(request: APIRequestContext, headers: Record<string, string>): Promise<number> {
  const res = await request.get(`${API_BASE}/emissions/summary?year=2025&subsidiaryId=${SUB.logistics}`, { headers });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { totals: { total: number } }).totals.total;
}

/** The review queue's Records count, under the page's own filters (a package's records left out). */
async function pendingRecords(request: APIRequestContext, headers: Record<string, string>, inBatch: boolean | null): Promise<number> {
  const query = new URLSearchParams({ status: 'submitted,under_review', awaitingMyDecision: 'true' });
  if (inBatch !== null) query.set('inBatch', String(inBatch));
  const res = await request.get(`${API_BASE}/activity-records/metadata?${query}`, { headers });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { total: number }).total;
}

/**
 * Attach a PDF to the package. A further file must differ in its bytes: the
 * same PDF attached to a package twice is one file (inc29-evidence-assistant,
 * `storeFile`), so `revision` appends a comment line after the fixture.
 */
async function attachEvidence(
  request: APIRequestContext,
  headers: Record<string, string>,
  packageId: string,
  name: string,
  revision?: string,
): Promise<void> {
  const fixture = readFileSync(EVIDENCE_FIXTURE);
  const buffer = revision === undefined ? fixture : Buffer.concat([fixture, Buffer.from(`\n% ${revision}\n`)]);
  const res = await request.post(`${API_BASE}/evidence`, {
    headers,
    multipart: { file: { name, mimeType: 'application/pdf', buffer }, fuelBatchId: packageId },
  });
  expect(res.status(), await res.text()).toBe(201);
}

/**
 * The bulk upload as the screen sends it (phase3 D9): the file once, the
 * columns, the values (every value still unknown answered: the entity
 * Logistics, the fuel diesel, the usage on-road), the preview, the send, and
 * formation until the package exists. Returns the package's id.
 */
async function uploadAsCentralReporter(request: APIRequestContext, headers: Record<string, string>,
  file = CSV, expected = { sent: 2, skipped: 1, litres: LITRES }): Promise<string> {
  const { id } = await createBulkUploadDraft(request, headers, file);

  const valuesRes = await request.post(`${API_BASE}/bulk-uploads/${id}/values`, { headers, data: { columns: COLUMNS } });
  expect(valuesRes.status(), await valuesRes.text()).toBe(200);
  const values = (await valuesRes.json()) as {
    entityValues: Array<{ key: string; mark: string }>;
    fuelValues: Array<{ key: string; mark: string }>;
    usageValues: Array<{ key: string; mark: string }>;
  };
  const answers = {
    entities: values.entityValues.filter((v) => v.mark === 'unknown').map((v) => ({ key: v.key, answer: 'entity', entityKey: SUB.logistics })),
    fuels: values.fuelValues.filter((v) => v.mark === 'unknown').map((v) => ({ key: v.key, answer: 'diesel' })),
    usages: values.usageValues.filter((v) => v.mark === 'unknown').map((v) => ({ key: v.key, usage: 'on_road' })),
  };

  const previewRes = await request.post(`${API_BASE}/bulk-uploads/${id}/preview`, { headers, data: { columns: COLUMNS, answers } });
  expect(previewRes.status(), await previewRes.text()).toBe(200);
  const preview = (await previewRes.json()) as { rowsToSend: number; rowsSkipped: number; totalToSend: string; packages: unknown[] };
  expect(preview).toMatchObject({ rowsToSend: expected.sent, rowsSkipped: expected.skipped, packages: [expect.objectContaining({ subsidiaryId: SUB.logistics })] });
  expect(Number(preview.totalToSend)).toBeCloseTo(expected.litres, 6);

  const packages = await sendBulkUploadAndForm(request, headers, id, { columns: COLUMNS, answers });
  expect(packages).toHaveLength(1);
  return packages[0]!.fuelBatchId;
}

/** Sign in and, for a person of several memberships, choose one on the company picker (phase3 design D4). */
async function signInTo(page: Page, email: string, membership: string): Promise<void> {
  await login(page, email, { membership, destination: '/review' });
}

async function waitForQueue(page: Page): Promise<void> {
  await expect(page.getByTestId('review-tab-batches')).not.toContainText('—');
}

test("a central reporter's package awaits the owning company's super_admin, and the counted total follows its steps", async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const author = as(await getAccessToken(request, ENTRY_EMAIL), CENTRAL_REPORTER_MEMBERSHIP);
  const approver = as(await getAccessToken(request, APPROVER_EMAIL), SUB.logistics);

  // ── Arrange: the central reporter sends the upload; its one package is Logistics'.
  const packageId = await uploadAsCentralReporter(request, author);
  const drafted = await readPackage(request, author, packageId);
  expect(drafted).toMatchObject({ status: 'draft', rowCount: 2 });
  expect(drafted.package).toMatchObject({ entityName: 'TonyAI Logistics', enteredByCentralReporter: true });
  expect(drafted.records!.map((r) => r.activityType)).toEqual(['on_road_diesel']);
  expect(Number(drafted.litres)).toBeCloseTo(LITRES, 6);
  await attachEvidence(request, author, packageId, 'march-statement.pdf');
  const X = (await readPackage(request, author, packageId)).tCo2e!;
  expect(X).toBeGreaterThan(0);
  const T0 = await counted(request, approver);
  const recordsBefore = await pendingRecords(request, approver, false);

  // ── 1. Submit: the package still awaits approval.
  test.info().annotations.push({ type: 'expected', description: `first submission: ${T0}` });
  const submit = await request.post(`${API_BASE}/fuel-batches/${packageId}/submit`, { headers: author, data: {} });
  expect(submit.status(), await submit.text()).toBe(200);
  const submitted = await readPackage(request, approver, packageId);
  expect(submitted.status).toBe('submitted');
  // Decided as a central reporter's record of Logistics is: by its super_admin.
  expect(submitted.approver).toBe('super_admin');
  expect(await counted(request, approver)).toBeCloseTo(T0, 6);
  // The package is listed apart from the records, never inside them.
  expect(await pendingRecords(request, approver, false)).toBe(recordsBefore);
  expect(await pendingRecords(request, approver, null)).toBe(recordsBefore + 1);

  await signInTo(page, APPROVER_EMAIL, SUB.logistics);
  await waitForQueue(page);
  await expect(page.getByTestId('review-tab-records')).toHaveText(enFuel.review.recordsTab.replace('{count}', String(recordsBefore)));
  await expect(page.getByTestId('review-tab-batches')).toHaveText(enFuel.review.packagesTab.replace('{count}', '1'));

  // ── 2. The card states what a reviewer needs, without opening the package.
  await page.getByTestId('review-tab-batches').click();
  const card = page.getByTestId('review-package-card');
  await expect(card).toHaveCount(1);
  await expect(card.getByTestId('review-package-entity')).toHaveText('TonyAI Logistics');
  await expect(card.getByTestId('review-package-periods')).toHaveText('Mar 2025');
  await expect(card.getByTestId('review-package-rows')).toHaveText('2 rows');
  await expect(card.getByTestId('review-package-totals')).toHaveText(`${enFuel.fuels.diesel}: 1,168 L`);
  await expect(card.getByTestId('review-package-tco2e')).toContainText('tCO₂e');
  await expect(card.getByTestId('review-package-uploader')).not.toHaveText('—');
  await expect(card.getByTestId('review-package-central-reporter')).toHaveText(enFuel.card.centralReporter);
  await expect(card.getByTestId('review-package-upload')).toContainText(`${enFuel.card.skipped}: 1 row`);
  const files = card.getByTestId('package-evidence-file');
  await expect(files).toHaveCount(1);
  await expect(files).toContainText('march-statement.pdf');
  await expect(files.getByRole('button', { name: enFuel.card.openFile.replace('{name}', 'march-statement.pdf') })).toBeVisible();
  await expect(files.getByRole('button', { name: enFuel.card.downloadFile.replace('{name}', 'march-statement.pdf') })).toBeVisible();
  await expect(card).toContainText(enFuel.card.approver.super_admin);
  // No evidence-reading mark on the card.
  await expect(page.getByTestId('evidence-assistant')).toHaveCount(0);

  // ── 3. Opening the package takes it into review, which closes recall. Total unchanged.
  const started = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith(`/fuel-batches/${packageId}/review`));
  await card.getByTestId('review-package-open').click();
  expect((await started).status()).toBe(200);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('heading').first()).toContainText(enFuel.status.under_review);
  const recall = await request.post(`${API_BASE}/fuel-batches/${packageId}/recall`, { headers: author });
  expect(recall.status()).toBe(409);
  expect(((await recall.json()) as { code: string }).code).toBe('record_changed');
  expect(await counted(request, approver)).toBeCloseTo(T0, 6);

  // The sheet's evidence is a file to open or download, with no reading mark.
  await expect(sheet.getByTestId('package-sheet-evidence').getByTestId('package-evidence-file')).toContainText('march-statement.pdf');
  await expect(sheet.getByTestId('evidence-assistant')).toHaveCount(0);

  // The row table: both rows with their plate, the total of the rows shown, filtered by fuel and by plate.
  await expect(sheet.getByTestId('package-rows')).toHaveCount(0);
  await sheet.getByRole('button', { name: enFuel.sheet.showRows }).click();
  const table = sheet.getByTestId('package-rows');
  await expect(table.getByTestId('package-row')).toHaveCount(2);
  await expect(table.getByTestId('package-row-plate').first()).toContainText('34');
  await expect(table.getByTestId('package-rows-total')).toHaveText('2 rows · total 1,168 L');
  await table.getByRole('combobox', { name: enFuel.sheet.filterFuel }).click();
  await page.getByRole('option', { name: enFuel.fuels.diesel, exact: true }).click();
  await expect(table.getByTestId('package-rows-total')).toHaveText('2 rows · total 1,168 L');
  await table.getByLabel(enFuel.sheet.filterPlate).fill('ZZZ');
  await expect(table.getByTestId('package-rows-empty')).toHaveText(enFuel.sheet.noRows);
  await expect(table.getByTestId('package-rows-total')).toHaveText('0 rows · total 0 L');
  await table.getByRole('button', { name: enFuel.sheet.clearFilters }).click();
  await expect(table.getByTestId('package-row')).toHaveCount(2);

  // A record of the package is never decided on its own.
  const record = submitted.records![0];
  const single = await request.post(`${API_BASE}/activity-records/${record.id}/approve`, {
    headers: approver,
    data: { seenSubmittedAt: (await readPackage(request, approver, packageId)).submittedAt },
  });
  expect(single.status()).toBe(409);
  expect(((await single.json()) as { code: string }).code).toBe('record_in_batch');

  // ── 4. Return, with a reason: the inventory still reads T0.
  test.info().annotations.push({ type: 'expected', description: `return: ${T0}` });
  await sheet.getByLabel(enFuel.sheet.returnReason).fill(REASON);
  await sheet.getByRole('button', { name: enFuel.sheet.return, exact: true }).click();
  await expect(page.getByText(enFuel.sheet.returned)).toBeVisible();
  expect((await readPackage(request, author, packageId)).status).toBe('rejected');
  expect(await counted(request, approver)).toBeCloseTo(T0, 6);

  // ── 5. The uploader adds a further file and sends the package again (fuel-batch-review
  // "A returned package"): the same figures, two files, pending again.
  await attachEvidence(request, author, packageId, 'march-statement-signed.pdf', 'signed copy');
  const again = await request.post(`${API_BASE}/fuel-batches/${packageId}/submit`, { headers: author, data: {} });
  expect(again.status(), await again.text()).toBe(200);
  const resubmitted = await readPackage(request, approver, packageId);
  expect(resubmitted).toMatchObject({ status: 'submitted', submissionCount: 2 });
  expect(resubmitted.evidence).toHaveLength(2);
  expect(await counted(request, approver)).toBeCloseTo(T0, 6);

  // The queue marks it revised.
  await page.goto('/review');
  await waitForQueue(page);
  await expect(page.getByTestId('review-tab-batches')).toHaveText(enFuel.review.packagesTab.replace('{count}', '1'));
  await page.getByTestId('review-tab-batches').click();
  await expect(card).toContainText(enFuel.card.revised);
  await expect(card.getByTestId('package-evidence-file')).toHaveCount(2);

  // ── 6. Approve: the package enters the inventory.
  test.info().annotations.push({ type: 'expected', description: `approval: ${T0} + ${X} = ${T0 + X}` });
  // The opening's take into review is held, so the decider asks for the
  // package's history before it lands.
  const reviewRoute = (url: URL) => url.pathname.endsWith(`/fuel-batches/${packageId}/review`);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(reviewRoute, async (route) => {
    await held;
    await route.continue();
  });
  const reopened = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith(`/fuel-batches/${packageId}/review`));
  await card.getByTestId('review-package-open').click();
  await expect(sheet.getByRole('heading').first()).toContainText(enFuel.status.submitted);

  // The decider reads the package's history (INC-2.6 §1.2): every step and the return's reason.
  await page.getByTestId('batch-sheet-history').click();
  const history = page.getByTestId('fuel-batch-trail');
  await expect(history.getByRole('heading')).toHaveText(enTrail.batchTitle);
  const events = history.getByTestId('record-trail-event');
  await expect(events).toHaveCount(7);
  // The take into review lands while the history is open: it is read again.
  release();
  expect((await reopened).status()).toBe(200);
  await page.unroute(reviewRoute);
  await expect(events).toHaveCount(8);
  expect(await events.evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))).toEqual([
    'created',
    'evidence_attached',
    'submitted',
    'review_started',
    'returned',
    'evidence_attached',
    'resubmitted',
    'review_started',
  ]);
  await expect(events.nth(4)).toContainText(REASON);
  await page.keyboard.press('Escape');
  await expect(history).toBeHidden();
  await expect(sheet.getByRole('heading').first()).toContainText(enFuel.status.under_review);

  const second = await browser.newPage();
  try {
    await signInTo(second, APPROVER_EMAIL, SUB.logistics);
    await waitForQueue(second);
    await second.getByTestId('review-tab-batches').click();
    await second.getByTestId('review-package-open').click();
    const stale = second.getByRole('dialog');
    await expect(stale.getByRole('button', { name: enFuel.sheet.approve, exact: true })).toBeVisible();
    await sheet.getByRole('button', { name: enFuel.sheet.approve, exact: true }).click();
    await expect(page.getByText(enFuel.sheet.approved)).toBeVisible();
    await stale.getByRole('button', { name: enFuel.sheet.approve, exact: true }).click();
    await expect(second.getByText(enErrors.codes.record_changed, { exact: true })).toBeVisible();
  } finally { await second.close(); }
  const approved = await readPackage(request, approver, packageId);
  expect(approved.status).toBe('approved');
  expect(approved.records!.every((r) => r.status === 'approved')).toBe(true);
  expect(await counted(request, approver)).toBeCloseTo(T0 + X, 6);
  await expect(page.getByTestId('review-tab-batches')).toHaveText(enFuel.review.packagesTab.replace('{count}', '0'));
});

// The gas-bill cases import four files as entry@. Isolate this
// upload from that user's five-per-minute budget even on fast runners.
test('a 6,000-row package opens on its summary in both languages and exports every filtered row', async ({ request, browser, principal }) => {
  test.setTimeout(240_000);
  const startedAt = Date.now();
  const reporter = await principal(ENTRY_EMAIL);
  try {
    await checkLargePackage(request, browser, as(reporter.token, CENTRAL_REPORTER_MEMBERSHIP));
  } finally {
    await cleanupFuelData(request);
    const admin = bearer(await getAccessToken(request, ADMIN_EMAIL));
    await deleteBulkMappingsSince(request, admin, startedAt, 'Mobile Combustion', reporter.id);
  }
});

async function checkLargePackage(request: APIRequestContext, browser: Browser, author: Record<string, string>) {
  const approver = as(await getAccessToken(request, APPROVER_EMAIL), SUB.logistics);
  const file = csvFile('e2e-large-fuel-package.csv', [
    ['Company', 'Plate', 'Product', 'Litres', 'Date'],
    ...Array.from({ length: 6000 }, (_, i) => ['TonyAI Logistics', `34${i % 2 ? 'AA' : 'BB'}${10000 + i}`, 'Diesel', '1.25', '2025-04-15']),
  ]);
  const id = await uploadAsCentralReporter(request, author, file, { sent: 6000, skipped: 0, litres: 7500 });
  await attachEvidence(request, author, id, 'large-statement.pdf');
  const submit = await request.post(`${API_BASE}/fuel-batches/${id}/submit`, { headers: author, data: { varianceReason: 'Large package review fixture' } });
  expect(submit.status(), await submit.text()).toBe(200);
  const base = `${API_BASE}/fuel-batches/${id}/package-rows`;
  try {
    for (const language of ['tr', 'en'] as const) {
      const catalogue = language === 'tr' ? trFuel : enFuel;
      expect((await request.patch(`${API_BASE}/me/preferences`, { headers: approver, data: { language } })).ok()).toBe(true);
      const page = await browser.newPage();
      try {
        const requests: string[] = [];
        page.on('request', req => { if (req.url().startsWith(base)) requests.push(req.url()); });
        await signInTo(page, APPROVER_EMAIL, SUB.logistics);
        await waitForQueue(page);
        await page.getByTestId('review-tab-batches').click();
        await page.getByTestId('review-package-open').click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.getByTestId('package-summary')).toContainText(catalogue.sheet.summary);
        expect(requests).toEqual([]);
        await sheet.getByRole('button', { name: catalogue.sheet.showRows }).click();
        const table = sheet.getByTestId('package-rows');
        await expect(table.getByTestId('package-row').first()).toBeVisible();
        await table.getByLabel(catalogue.sheet.filterPlate).fill('34AA');
        await expect(table.getByTestId('package-rows-total')).toContainText(language === 'tr' ? '3.000' : '3,000');
        const downloadPromise = page.waitForEvent('download');
        await table.getByRole('button', { name: catalogue.sheet.downloadRows }).click();
        const download = await downloadPromise;
        const book = new ExcelJS.Workbook();
        await book.xlsx.readFile((await download.path())!);
        const sheetRows = book.worksheets[0]!;
        expect(sheetRows.rowCount).toBe(3002);
        let seen = 0;
        for (let offset = 0; offset < 3000; offset += 200) {
          const response = await request.get(base, { headers: approver, params: { plate: '34AA', offset, limit: 200 } });
          expect(response.ok()).toBe(true);
          const pageRows = await response.json();
          expect(pageRows).toMatchObject({ total: 3000, quantity: '3750' });
          for (const row of pageRows.rows) {
            const exported = sheetRows.getRow(++seen + 1);
            expect([exported.getCell(1).value, exported.getCell(3).value, exported.getCell(9).value])
              .toEqual([row.row, row.plate, row.quantity]);
          }
        }
        expect(seen).toBe(3000);
        expect(sheetRows.lastRow!.getCell(9).value).toBe('3750');
      } finally { await page.close(); }
    }
  } finally {
    await request.patch(`${API_BASE}/me/preferences`, { headers: approver, data: { language: 'en' } });
  }
}
