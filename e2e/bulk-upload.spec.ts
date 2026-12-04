import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import trErrors from '../apps/web/messages/tr/errors.json';
import enBulk from '../apps/web/messages/en/bulkFlow.json';
import trBulk from '../apps/web/messages/tr/bulkFlow.json';
import enCategories from '../apps/web/messages/en/categories.json';
import trCategories from '../apps/web/messages/tr/categories.json';
import enDataEntry from '../apps/web/messages/en/dataEntry.json';
import trDataEntry from '../apps/web/messages/tr/dataEntry.json';
import enFuel from '../apps/web/messages/en/fuel.json';
import {
  ADMIN_EMAIL,
  ADMIN2_EMAIL,
  APPROVER_EMAIL,
  REPORTER_EMAIL,
  CENTRAL_REPORTER_MEMBERSHIP,
  createBulkPrincipal,
  API_BASE,
  BULK_UPLOAD_CATEGORY,
  ENTRY_EMAIL,
  EVIDENCE_FIXTURE,
  SUB,
  XLSX_MIME,
  bearer,
  cleanupFuelData,
  cleanupFuelFactorFixture,
  csvFile,
  deleteBulkMappingsSince,
  getAccessToken,
  login,
  pickByFieldLabel,
  resetSeedLanguages,
  seedFuelFactorFixture,
  trackBulkUploads,
  type BulkFile,
} from './helpers';

/**
 * Bulk upload (phase3 design D9–D12; Bug Report v5 items 11–15, acceptance
 * tests T7–T9; task 10.6 — it replaces the provider "Fuel files" spec). On
 * Mobile Combustion's Data Entry, beside Manual entry, the four-step box:
 *
 *  - a file whose headers are not the known ones, in another order, with
 *    extra columns, is mapped by choosing its columns (item 12);
 *  - an unrecognised product name is asked ONCE and not again on the next
 *    file with the same headers, whose column choices are applied too (12);
 *  - three bad rows stop nothing: each is listed with its reason, and the
 *    rest are sent (12);
 *  - the file total and the total to send stand side by side (12);
 *  - AdBlue and engine oil rows are "Not fuel", not counted, shown apart (T7);
 *  - one document added to every package reaches each, and both packages'
 *    approver opens it (15); a package without evidence is not submitted —
 *    "Bu paket için kanıt ekleyin." (T8);
 *  - Electricity shows no upload box at all; no Fuel files page remains (T9, 11).
 *
 * Files are built in code, synthetic, shaped like the provider files of the
 * bug report but none of them; every name the run must ASK carries the run's
 * number, so a saved answer of an earlier run never answers it.
 *
 * Uploader: `admin@`, a masterkey, whose files may name TonyAI Energy and
 * TonyAI Logistics — the two TR companies the fuel fixture release prices.
 * Lane: May and June 2025, plates and record numbers of its own. Everything
 * is removed in `afterAll`: the uploads (`cleanupFuelData`, recorded through
 * `trackBulkUploads`), the saved choices this run made, the fixture release.
 */
test.describe.configure({ mode: 'serial' });

/** Digits only: a run token with letters could spell a fuel word (LPG) and be recognised. */
const RUN = String(Date.now());
const BRAND = `V-Power E2E ${RUN}`;
/** Neither header is a known one for its field; "Plaka" and "Fiş No" are (they find the header row). */
const HEADER = ['Fiş Zamanı', 'Akaryakıt', 'Plaka', 'Sürücü', 'Alınan Litre', 'Birim Adı', 'Fiş No', `Not ${RUN}`];
const COLUMN_OF = { period: 'Fiş Zamanı', fuel: 'Akaryakıt', quantity: 'Alınan Litre', entity: 'Birim Adı' } as const;
const ENERGY = 'TonyAI Energy';
const LOGISTICS = 'TonyAI Logistics A.Ş.';
const MAY_FILE = `e2e-tasit-mayis-${RUN}.xlsx`;
const JUNE_FILE = `e2e-tasit-haziran-${RUN}.csv`;

let startedAt = 0;

test.beforeAll(async ({ request }) => {
  startedAt = Date.now() - 5_000;
  await cleanupFuelData(request);
  await seedFuelFactorFixture();
});
test.afterAll(async ({ request }) => {
  await deleteBulkMappingsSince(request, bearer(await getAccessToken(request, ADMIN_EMAIL)), startedAt);
  await cleanupFuelData(request);
  await cleanupFuelFactorFixture();
  // The T8 half switches the admin's own language: put every seed user back.
  await resetSeedLanguages(request);
});

/**
 * May 2025: nine rows — four to send (two companies, three fuels by name, one
 * of them the run's brand), two that are not fuel, and three bad rows.
 */
async function mayWorkbook(): Promise<BulkFile> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Satışlar');
  const at = (day: number, hour = 8) => new Date(Date.UTC(2025, 4, day, hour, 10));
  sheet.addRow(HEADER);
  const rows: Array<Array<string | number | Date>> = [
    [at(5), 'MOTORİN', '34 ABC 101', 'Ayşe', '50,5', ENERGY, `E2E-${RUN}-01`, 'a'],
    [at(12), BRAND, '34 ABC 101', 'Ayşe', 40, ENERGY, `E2E-${RUN}-02`, ''],
    [at(20), 'KURŞUNSUZ BENZİN 95', '35 KLM 202', 'Can', 30, LOGISTICS, `E2E-${RUN}-03`, ''],
    [at(21), 'MOTORİN', '35 KLM 202', 'Can', 60, LOGISTICS, `E2E-${RUN}-04`, 'b'],
    // T7: not fuel, read first ("Dizel Motor Yağı" is oil, not diesel).
    [at(22), 'AdBlue', '34 ABC 101', 'Ayşe', 10, ENERGY, `E2E-${RUN}-05`, ''],
    [at(23), 'Dizel Motor Yağı', '35 KLM 202', 'Can', 4, LOGISTICS, `E2E-${RUN}-06`, ''],
    // Three bad rows: no plate, a quantity that is no number, no date.
    [at(24), 'MOTORİN', '', 'Ayşe', 20, ENERGY, `E2E-${RUN}-07`, ''],
    [at(25), 'MOTORİN', '34 ABC 101', 'Ayşe', 'abc', ENERGY, `E2E-${RUN}-08`, ''],
    ['tarih yok', 'MOTORİN', '35 KLM 202', 'Can', 15, LOGISTICS, `E2E-${RUN}-09`, ''],
  ];
  for (const row of rows) sheet.addRow(row);
  return { name: MAY_FILE, mimeType: XLSX_MIME, buffer: Buffer.from(await workbook.xlsx.writeBuffer()) };
}

/** June 2025, the same headers as a CSV: nothing new to ask, and no evidence given. */
function juneCsv(): BulkFile {
  return csvFile(JUNE_FILE, [
    HEADER,
    ['2025-06-02 09:00', 'MOTORİN', '34 ABC 101', 'Ayşe', '25', ENERGY, `E2E-${RUN}-11`, ''],
    ['2025-06-03', BRAND, '35 KLM 202', 'Can', '35', LOGISTICS, `E2E-${RUN}-12`, ''],
  ]);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Step 2: a field's column, chosen by its header ("{header} (column {index})"). */
async function chooseColumn(page: Page, field: string, header: string): Promise<void> {
  await page.getByTestId(`bulk-column-${field}`).click();
  await page.getByRole('option', { name: new RegExp(`^${escapeRegExp(header)} \\(`) }).click();
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(page.getByTestId(`bulk-column-${field}`)).toContainText(header);
}

/** Data Entry → TonyAI Energy → Mobile Combustion → "Bulk upload", in the UI's language. */
async function openBulkBox(page: Page, entry: typeof enDataEntry = enDataEntry, categories: typeof enCategories = enCategories): Promise<void> {
  await page.goto('/data-entry');
  await pickByFieldLabel(page, entry.subsidiary, 'TonyAI Energy (TR)');
  await pickByFieldLabel(page, entry.category, categories['Mobile Combustion']);
  await expect(page.getByTestId('entry-mode-manual')).toContainText(entry.entryMode.manual);
  await page.getByTestId('entry-mode-bulk').click();
  await expect(page.getByTestId('entry-mode-bulk')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('bulk-upload-box')).toBeVisible();
}

/** The upload of `fileName` as "Son yüklemeler" lists it, with its packages. */
async function recentUpload(request: APIRequestContext, fileName: string, headers?: Record<string, string>) {
  const res = await request.get(`${API_BASE}/bulk-uploads?${new URLSearchParams({ category: BULK_UPLOAD_CATEGORY })}`, {
    headers: headers ?? bearer(await getAccessToken(request, ADMIN_EMAIL)),
  });
  expect(res.status(), await res.text()).toBe(200);
  const upload = ((await res.json()) as { items: Array<{ id: string; fileName: string; status: string; packages: Array<{ fuelBatchId: string; subsidiaryId: string; status: string }> }> }).items.find(
    (u) => u.fileName === fileName,
  );
  expect(upload, fileName).toBeDefined();
  return upload!;
}

test('a file with other headers and extra columns: columns chosen, a brand asked once, bad and not-fuel rows listed, totals side by side, one document for every package', async ({ page, request }) => {
  test.setTimeout(180_000);
  trackBulkUploads(page);
  await login(page, ADMIN_EMAIL);
  await openBulkBox(page);

  // 1. File: stored once as a draft; the reader found the header row.
  await page.getByTestId('bulk-file-input').setInputFiles(await mayWorkbook());
  await expect(page.getByTestId('bulk-file-name')).toHaveText(MAY_FILE);
  await expect(page.getByTestId('bulk-step-file')).toContainText(enBulk.file.summary.replace('{rows}', '9').replace('{columns}', String(HEADER.length)));
  await page.getByTestId('bulk-next').click();

  // 2. Columns: no saved choice for these headers; only the known headers are suggested.
  await expect(page.getByTestId('bulk-step-columns')).toBeVisible();
  await expect(page.getByTestId('bulk-saved-columns')).toHaveCount(0);
  await expect(page.getByTestId('bulk-column-plate')).toContainText('Plaka');
  await expect(page.getByTestId('bulk-column-recordNo')).toContainText('Fiş No');
  for (const field of ['entity', 'fuel', 'quantity', 'period'] as const) {
    await expect(page.getByTestId(`bulk-column-${field}`)).toHaveText(enBulk.columns.none);
  }
  for (const [field, header] of Object.entries(COLUMN_OF)) await chooseColumn(page, field, header);
  // The extra columns ("Sürücü", the run's note) are mapped to nothing and ignored.
  await expect(page.getByTestId('bulk-next')).toBeEnabled();
  await page.getByTestId('bulk-next').click();

  // 3. Values: the run's brand alone is asked, once for its row; the companies and the other names are recognised.
  await expect(page.getByTestId('bulk-step-values')).toBeVisible();
  const questions = page.getByTestId('bulk-question');
  await expect(questions).toHaveCount(1);
  await expect(questions).toContainText(BRAND);
  // A masterkey manages the saved choices: its "out of scope", "skip" and "not fuel" are saved, so no hint (group B item 14).
  await expect(page.getByTestId('bulk-values-upload-only')).toHaveCount(0);
  await expect(page.getByTestId('bulk-values-progress')).toHaveText(enBulk.values.progress.replace('{answered}', '0').replace('{total}', '1'));
  await expect(page.getByTestId('bulk-next')).toBeDisabled();
  await page.getByTestId('bulk-fuel-answer').click();
  await page.getByRole('option', { name: enBulk.fuels.diesel, exact: true }).click();
  await expect(page.getByTestId('bulk-values-progress')).toHaveText(enBulk.values.progress.replace('{answered}', '1').replace('{total}', '1'));
  await page.getByTestId('bulk-next').click();

  // 4. Preview: read 9, send 4, skip 5 — the file stopped for none of them.
  await expect(page.getByTestId('bulk-step-preview')).toBeVisible();
  await expect(page.getByTestId('bulk-rows-read')).toHaveText('9');
  await expect(page.getByTestId('bulk-rows-send')).toHaveText('4');
  await expect(page.getByTestId('bulk-rows-skipped')).toHaveText('5');
  // Side by side: every quantity the file holds, and what is sent (50.5 + 40 + 30 + 60).
  const totals = page.getByTestId('bulk-totals');
  await expect(totals.getByTestId('bulk-file-total')).toHaveText('229.5 L');
  await expect(totals.getByTestId('bulk-total-to-send')).toHaveText('180.5 L');
  await expect(page.getByTestId('bulk-number-format')).toContainText(enBulk.preview.numberFormatTr);
  // T7: the AdBlue and engine-oil rows are "Not fuel", not counted, shown apart.
  await expect(page.getByTestId('bulk-reason-not_fuel')).toContainText(enBulk.skipReasons.not_fuel);
  await expect(page.getByTestId('bulk-reason-not_fuel')).toContainText('2');
  await expect(page.getByTestId('bulk-reason-not_fuel')).toContainText('14 L');
  for (const reason of ['missing_field', 'invalid_number', 'no_date'] as const) {
    await expect(page.getByTestId(`bulk-reason-${reason}`)).toContainText(enBulk.skipReasons[reason]);
  }
  // Every skipped row with its reason (the header is row 1).
  await page.getByText(`${enBulk.preview.skippedRows} (5)`).click();
  const skipped = page.getByTestId('bulk-skipped-rows').locator('li');
  await expect(skipped).toHaveCount(5);
  await expect(skipped).toHaveText([
    `Row 6 · ${enBulk.skipReasons.not_fuel}`,
    `Row 7 · ${enBulk.skipReasons.not_fuel}`,
    `Row 8 · ${enBulk.preview.plateMissing}`,
    `Row 9 · ${enBulk.skipReasons.invalid_number}`,
    `Row 10 · ${enBulk.skipReasons.no_date}`,
  ]);

  // One package per company, each waiting for evidence until a document is added to all of them.
  const packages = page.getByTestId('bulk-package');
  await expect(packages).toHaveCount(2);
  await expect(packages.filter({ hasText: 'Energy' })).toContainText('2 rows · 90.5 L');
  await expect(packages.filter({ hasText: 'Logistics' })).toContainText('2 rows · 90 L');
  await expect(page.getByTestId('bulk-package-needs-evidence')).toHaveCount(2);
  await expect(page.getByTestId('bulk-package-needs-evidence').first()).toHaveText(enBulk.preview.needsEvidence);
  await page.getByTestId('bulk-evidence-all').setInputFiles(EVIDENCE_FIXTURE);
  await expect(page.getByTestId('bulk-packages')).toContainText('sample-invoice.pdf');
  await expect(page.getByTestId('bulk-package-needs-evidence')).toHaveCount(0);

  // Send: both packages are formed, given the document and submitted.
  await page.getByTestId('bulk-send').click();
  await expect(page.getByTestId('bulk-result-status')).toHaveText(enBulk.result.done);
  const results = page.getByTestId('bulk-result-package');
  await expect(results).toHaveCount(2);
  for (let i = 0; i < 2; i += 1) await expect(results.nth(i)).toContainText(enBulk.result.submitted);
  await expect(page.getByTestId('bulk-recent-upload').filter({ hasText: MAY_FILE }).getByTestId('bulk-recent-status')).toHaveText(enBulk.recent.statuses.completed);

  // Stored: two submitted packages, each holding its copy of the one document; four rows, no not-fuel row.
  const upload = await recentUpload(request, MAY_FILE);
  expect(upload.packages.map((p) => p.subsidiaryId).sort()).toEqual([SUB.energy, SUB.logistics].sort());
  expect(upload.packages.every((p) => p.status === 'submitted')).toBe(true);

  // The other masterkey, who decides both, finds both in the masterkey queue and opens the document of each.
  const mkB = await getAccessToken(request, ADMIN2_EMAIL);
  for (const p of upload.packages) {
    const read = await request.get(`${API_BASE}/fuel-batches/${p.fuelBatchId}`, { headers: bearer(mkB) });
    expect(read.status(), await read.text()).toBe(200);
    const batch = (await read.json()) as { approver: string; rowCount: number; evidence?: Array<{ id: string; fileName: string }> };
    expect(batch.approver).toBe('masterkey');
    expect(batch.rowCount).toBe(2);
    expect(batch.evidence?.map((e) => e.fileName)).toEqual(['sample-invoice.pdf']);
    const url = await request.get(`${API_BASE}/evidence/${batch.evidence![0]!.id}/url`, { headers: bearer(mkB) });
    expect(url.status(), await url.text()).toBe(200);
    expect(((await url.json()) as { url: string }).url).toMatch(/^https?:\/\//);
  }
  const context = await page.context().browser()!.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const other = await context.newPage();
    await login(other, ADMIN2_EMAIL);
    await other.goto('/review');
    await other.getByTestId('review-queue-masterkey').click();
    await expect(other.getByTestId('review-tab-batches')).not.toContainText('—');
    await other.getByTestId('review-tab-batches').click();
    for (const p of upload.packages) {
      const card = other.locator(`[data-testid="review-package-card"][data-package-id="${p.fuelBatchId}"]`);
      await expect(card.getByTestId('review-package-periods')).toHaveText('May 2025');
      await expect(card.getByTestId('package-evidence-file')).toContainText('sample-invoice.pdf');
      await expect(card.getByRole('button', { name: enFuel.card.openFile.replace('{name}', 'sample-invoice.pdf') })).toBeVisible();
      // T7 on the card: the upload's skipped rows, not-fuel among them, never in the package.
      await expect(card.getByTestId('review-package-upload')).toContainText(enFuel.card.skipped);
    }
  } finally {
    await context.close();
  }
});

test('the next file with the same headers: saved columns, nothing asked; a package without evidence is not submitted ("Bu paket için kanıt ekleyin.")', async ({ page, request }) => {
  test.setTimeout(150_000);
  trackBulkUploads(page);
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  // In Turkish, as the bug report words it: the admin's own language, put back below and in `afterAll`.
  expect((await request.patch(`${API_BASE}/me/preferences`, { headers: bearer(admin), data: { language: 'tr' } })).status()).toBe(200);
  try {
    await login(page, ADMIN_EMAIL);
    await openBulkBox(page, trDataEntry, trCategories);
    await page.getByTestId('bulk-file-input').setInputFiles(juneCsv());
    await expect(page.getByTestId('bulk-file-name')).toHaveText(JUNE_FILE);
    await page.getByTestId('bulk-next').click();

    // The column choices saved for this header sequence by the first send.
    await expect(page.getByTestId('bulk-saved-columns')).toHaveText(trBulk.columns.savedApplied);
    for (const [field, header] of Object.entries(COLUMN_OF)) await expect(page.getByTestId(`bulk-column-${field}`)).toContainText(header);
    await page.getByTestId('bulk-next').click();

    // The brand answered once is not asked again: nothing is.
    await expect(page.getByTestId('bulk-step-values')).toBeVisible();
    await expect(page.getByTestId('bulk-question')).toHaveCount(0);
    await expect(page.getByText(trBulk.values.allSettled)).toBeVisible();
    await page.getByTestId('bulk-next').click();

    await expect(page.getByTestId('bulk-rows-send')).toHaveText('2');
    await expect(page.getByTestId('bulk-package')).toHaveCount(2);
    const needs = page.getByTestId('bulk-package-needs-evidence');
    await expect(needs).toHaveCount(2);
    await expect(needs.first()).toHaveText(trBulk.preview.needsEvidence);
    expect(trBulk.preview.needsEvidence).toBe('Bu paket için kanıt ekleyin.');

    // A stale preview is refused by the server. The operator reviews the refreshed values and confirms again.
    await page.route('**/bulk-uploads/*/send', async route => {
      const body = route.request().postDataJSON();
      expect(body.previewToken).toMatch(/^[0-9a-f]{64}$/);
      await route.continue({ postData: JSON.stringify({ ...body, previewToken: '0'.repeat(64) }) });
    }, { times: 1 });
    await page.getByTestId('bulk-send').click();
    await expect(page.getByText(trErrors.codes.bulk_preview_required, { exact: true })).toBeVisible();
    await expect(page.getByTestId('bulk-step-values')).toBeVisible();
    await expect(page.getByTestId('bulk-send')).toHaveCount(0);
    await page.getByTestId('bulk-next').click();
    await expect(page.getByTestId('bulk-rows-send')).toHaveText('2');

    // Sent with no evidence: the packages are formed and wait; none is submitted.
    await page.getByTestId('bulk-send').click();
    const results = page.getByTestId('bulk-result-package');
    await expect(results).toHaveCount(2);
    for (let i = 0; i < 2; i += 1) {
      await expect(results.nth(i).getByTestId('bulk-package-needs-evidence')).toHaveText('Bu paket için kanıt ekleyin.');
    }
    await expect(page.getByTestId('bulk-submit-packages')).toBeVisible();
  } finally {
    await request.patch(`${API_BASE}/me/preferences`, { headers: bearer(admin), data: { language: 'en' } });
  }

  const upload = await recentUpload(request, JUNE_FILE);
  expect(upload.packages).toHaveLength(2);
  expect(upload.packages.every((p) => p.status === 'draft')).toBe(true);
  // The API holds the rule too: a package with no evidence is refused at submit.
  const refused = await request.post(`${API_BASE}/fuel-batches/${upload.packages[0]!.fuelBatchId}/submit`, { headers: bearer(admin), data: {} });
  expect(refused.status()).toBe(400);
  expect(((await refused.json()) as { code: string }).code).toBe('evidence_required');
  const still = (await (await request.get(`${API_BASE}/fuel-batches/${upload.packages[0]!.fuelBatchId}`, { headers: bearer(admin) })).json()) as { status: string };
  expect(still.status).toBe('draft');
  // And the brand's answer is the organisation's saved choice now.
  const mappings = (await (await request.get(`${API_BASE}/bulk-mappings?${new URLSearchParams({ category: BULK_UPLOAD_CATEGORY })}`, { headers: bearer(admin) })).json()) as Array<{ kind: string; value: unknown; savedAt: string }>;
  expect(mappings.some((m) => m.kind === 'value' && m.value === 'diesel' && Date.parse(m.savedAt) >= startedAt)).toBe(true);
});

test('a company user is told that "out of scope", "skip" and "not fuel" apply to this upload only (group B of the phase3 follow-ups, item 14)', async ({ page }) => {
  trackBulkUploads(page);
  await login(page, ENTRY_EMAIL, { membership: SUB.energy });
  await openBulkBox(page);
  // The headers of the first file: its saved columns apply; one new product name is asked. Left a draft (cleaned up after).
  const file = csvFile(`e2e-tasit-temmuz-${RUN}.csv`, [HEADER, ['2025-07-02 09:00', `Ultimate E2E ${RUN}`, '34 ABC 101', 'Ayşe', '12', ENERGY, `E2E-${RUN}-21`, '']]);
  await page.getByTestId('bulk-file-input').setInputFiles(file);
  await page.getByTestId('bulk-next').click();
  await expect(page.getByTestId('bulk-saved-columns')).toBeVisible();
  await page.getByTestId('bulk-next').click();
  await expect(page.getByTestId('bulk-step-values')).toBeVisible();
  await expect(page.getByTestId('bulk-question')).toHaveCount(1);
  await expect(page.getByTestId('bulk-values-upload-only')).toHaveText(enBulk.values.uploadOnlyAnswers);
});

test('T9 and item 11: Electricity and the other categories show no upload box; Mobile Combustion offers both; no Fuel files page', async ({ page }) => {
  await login(page, ENTRY_EMAIL, { membership: SUB.energy });
  await page.goto('/data-entry');
  await pickByFieldLabel(page, enDataEntry.subsidiary, 'TonyAI Energy (TR)');
  // Electricity, the form's first category: manual entry alone.
  await pickByFieldLabel(page, enDataEntry.category, enCategories.Electricity);
  await expect(page.getByTestId('entry-mode')).toHaveCount(0);
  await expect(page.getByTestId('bulk-upload-box')).toHaveCount(0);
  // Mobile Combustion: Manual entry and Bulk upload, side by side.
  await pickByFieldLabel(page, enDataEntry.category, enCategories['Mobile Combustion']);
  await expect(page.getByTestId('entry-mode-manual')).toContainText(enDataEntry.entryMode.manual);
  await expect(page.getByTestId('entry-mode-bulk')).toContainText(enDataEntry.entryMode.bulk);
  // Another category again: no box.
  await pickByFieldLabel(page, enDataEntry.category, enCategories['Natural Gas']);
  await expect(page.getByTestId('entry-mode')).toHaveCount(0);
  await expect(page.getByTestId('bulk-upload-box')).toHaveCount(0);

  // No "Fuel files" in the menu, nor the page, nor a provider choice anywhere (item 11).
  await expect(page.locator('a[href="/fuel-files"]')).toHaveCount(0);
  const gone = await page.goto('/fuel-files');
  expect(gone?.status()).toBe(404);
});

test.describe('shared statement for two company reviewers', () => {
  test.use({ trace: 'off' });

  test('each routed super admin opens the reporter’s PDF from their own package', async ({ page, browser, request }) => {
    test.setTimeout(150_000);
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
      const file = csvFile(`shared-${RUN}.csv`, [
        ['Filo', 'Plaka', 'Tip', 'Miktar', 'Tarih', 'Satış ID', `Not ${RUN}`],
        [ENERGY, '34 ABC 101', 'MOTORİN', 12, '2025-07-01', `T8-E-${RUN}`, ''],
        [LOGISTICS, '35 KLM 202', 'MOTORİN', 18, '2025-07-02', `T8-L-${RUN}`, ''],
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
      const uploaded = await recentUpload(request, file.name, bearer(reporter.token, CENTRAL_REPORTER_MEMBERSHIP));
      const pdf = await readFile(EVIDENCE_FIXTURE);
      for (const { company, reviewer } of reviewers) {
        const batch = uploaded.packages.find(p => p.subsidiaryId === company);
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
      } finally {
        const removed = await Promise.allSettled(accounts.map(account => account.cleanup()));
        const failed = removed.filter(result => result.status === 'rejected');
        if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'Reviewer fixture cleanup failed.');
      }
    }
  });
});
