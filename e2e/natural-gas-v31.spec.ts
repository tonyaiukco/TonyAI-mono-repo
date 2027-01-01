import { test, expect, request as playwrightRequest, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import enCategories from '../apps/web/messages/en/categories.json';
import enDataEntry from '../apps/web/messages/en/dataEntry.json';
import enNav from '../apps/web/messages/en/nav.json';
import enEvidence from '../apps/web/messages/en/evidence.json';
import enPeriods from '../apps/web/messages/en/periods.json';
import enUnits from '../apps/web/messages/en/units.json';
import enReview from '../apps/web/messages/en/review.json';
import trCategories from '../apps/web/messages/tr/categories.json';
import trDataEntry from '../apps/web/messages/tr/dataEntry.json';
import trEvidence from '../apps/web/messages/tr/evidence.json';
import trPeriods from '../apps/web/messages/tr/periods.json';
import trReview from '../apps/web/messages/tr/review.json';
import trUnits from '../apps/web/messages/tr/units.json';
import {
  ADMIN_EMAIL,
  API_BASE,
  APPROVER_EMAIL,
  CENTRAL_REPORTER_MEMBERSHIP,
  E2E_YEAR,
  ENTRY_EMAIL,
  EVIDENCE_FIXTURE,
  SUB,
  bearer,
  approveRecord,
  attachEvidence,
  bearerFor,
  cleanupE2ELocations,
  closeE2ELocation,
  declareTestCategories,
  deleteRecordsAsService,
  getAccessToken,
  loadOfficialTrForApproval,
  login,
  membershipFor,
  pickByFieldLabel,
  restoreTestCategories,
  seenSubmittedAt,
  storeFormerGasShape,
} from './helpers';

/**
 * Natural gas entry under specification v3.1, from the form to the approval, in
 * both languages: one invoice entered as metered m³ with its correction factor
 * and again as corrected std m³ gives one figure, and the reviewer sees what
 * each rests on. The gas card is worked by keyboard alone.
 *
 * Every invoice value here is made up. The figures come from the approved TR
 * edition: 1,000 m³ × 1.2 × 9,400 / 9,155 Sm³ is 2.3882 t.
 *
 * Lane: a site of its own in `SUB.logistics`, quarterly, `E2E_YEAR`. `entry@`
 * enters under its central reporter membership, `approver@` decides under its
 * role in Logistics.
 */
test.describe.configure({ mode: 'serial' });

const COPY = {
  en: { tag: 'en-US', entry: enDataEntry, categories: enCategories, periods: enPeriods, review: enReview, evidence: enEvidence, units: enUnits },
  tr: { tag: 'tr-TR', entry: trDataEntry, categories: trCategories, periods: trPeriods, review: trReview, evidence: trEvidence, units: trUnits },
} as const;
type Locale = keyof typeof COPY;

const FACTOR = 1.2;
const BILLED_GCV = 9400;
const T_CO2E = 2.3882;
const INVOICE_KWH = 13109.69;

const created: string[] = [];

async function setLanguage(email: string, language: Locale): Promise<void> {
  const api = await playwrightRequest.newContext();
  try {
    const token = await getAccessToken(api, email);
    const res = await api.patch(`${API_BASE}/me/preferences`, { headers: bearer(token), data: { language } });
    if (res.status() !== 200) throw new Error(`language ${language}: ${res.status()}`);
  } finally {
    await api.dispose();
  }
}

async function makeSite(request: APIRequestContext, name: string, geographyCode = 'TR'): Promise<string> {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const made = await request.post(`${API_BASE}/locations`, {
    headers: bearerFor(admin, SUB.logistics),
    data: { subsidiaryId: SUB.logistics, name, geographyCode, locationType: 'office' },
  });
  expect(made.ok(), await made.text()).toBe(true);
  return ((await made.json()) as { id: string }).id;
}

const readRecord = async (request: APIRequestContext, id: string) => {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  return (await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) })).json();
};

/** Picks an option of a focused select with the keyboard alone. */
async function chooseByKeyboard(page: Page, select: Locator, name: string): Promise<void> {
  const option = page.getByRole('option', { name, exact: true });
  // A list that has just closed hands the focus back to its own field a moment later.
  await expect(async () => {
    await select.press('Enter');
    await expect(option).toBeVisible({ timeout: 1000 });
  }).toPass();
  // The focus follows a key a moment later: each step waits for it, or the walk passes the option.
  const options = page.getByRole('option');
  await expect(async () => {
    await page.keyboard.press('Home');
    await expect(options.first()).toBeFocused({ timeout: 1000 });
  }).toPass();
  const steps = (await options.allTextContents()).indexOf(name);
  for (let i = 1; i <= steps; i += 1) {
    await page.keyboard.press('ArrowDown');
    await expect(options.nth(i)).toBeFocused();
  }
  await expect(option).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(option).toBeHidden();
  await expect(select).toHaveText(name);
}

/** Tabs forward until the field is reached: nothing in the gas card needs a mouse. */
async function tabTo(page: Page, field: Locator): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    if (await field.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(field).toBeFocused();
}

/** The form on the site and period, in the user's language. */
async function openForm(page: Page, locale: Locale, site: string | null, period: 'Q1' | 'Q2' | 'Q3'): Promise<void> {
  const { entry, categories, periods } = COPY[locale];
  await pickByFieldLabel(page, entry.subsidiary, 'TonyAI Logistics (TR)');
  await pickByFieldLabel(page, entry.reportingYear, String(E2E_YEAR));
  if (site !== null) await pickByFieldLabel(page, entry.location, `${site} (TR)`);
  await pickByFieldLabel(page, entry.category, categories['Natural Gas']);
  await pickByFieldLabel(page, entry.period, periods.granularity.quarterly);
  await pickByFieldLabel(page, entry.periodValue, periods.values[period]);
}

/** Submits the open form with its evidence, and returns the stored record. */
async function submitWithEvidence(page: Page, request: APIRequestContext, locale: Locale) {
  const { entry, evidence } = COPY[locale];
  const answer = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records'),
  );
  await page.getByRole('button', { name: entry.saveDraft, exact: true }).click();
  const response = await answer;
  expect(response.status(), await response.text()).toBe(201);
  const id = ((await response.json()) as { id: string }).id;
  created.push(id);
  // Their own answers, here and below: an earlier record's toast can still be on screen.
  const uploaded = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/evidence'));
  await page.locator('[data-testid="evidence-vault-input"]').setInputFiles(EVIDENCE_FIXTURE);
  expect((await uploaded).ok()).toBe(true);
  await expect(page.getByText(evidence.uploaded).first()).toBeVisible();
  const submitted = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(`/activity-records/${id}/submit`));
  await page.getByRole('button', { name: entry.submit, exact: true }).click();
  expect((await submitted).ok()).toBe(true);
  await expect(page.getByText(entry.submitted, { exact: true }).first()).toBeVisible();
  return readRecord(request, id);
}

test.beforeAll(async ({ request }) => {
  await cleanupE2ELocations(request);
  await loadOfficialTrForApproval();
  await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Natural Gas']);
});
test.afterEach(async ({ request }) => {
  await setLanguage(ENTRY_EMAIL, 'en');
  await setLanguage(APPROVER_EMAIL, 'en');
  if (created.length > 0) await deleteRecordsAsService(request, created.splice(0));
});
test.afterAll(async ({ request }) => {
  await cleanupE2ELocations(request);
  await restoreTestCategories();
});

for (const locale of ['en', 'tr'] as const) {
  test(`one invoice as m³ and as std m³ gives one figure, through review and approval (${locale})`, async ({ page, browser, request }) => {
    test.setTimeout(180_000);
    const { tag, entry, periods, review } = COPY[locale];
    const gas = entry.inputs.gas;
    const shown = (value: number, digits = 2) => value.toLocaleString(tag, { maximumFractionDigits: digits });
    const typed = (value: number) => value.toLocaleString(tag, { useGrouping: false });
    const site = `E2E gas v31 ${locale}`;
    await makeSite(request, site);
    await setLanguage(ENTRY_EMAIL, locale);
    await setLanguage(APPROVER_EMAIL, locale);

    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openForm(page, locale, site, 'Q2');

    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    const indexFirst = page.locator('#input-index-first');
    const indexLast = page.locator('#input-index-last');
    const factor = page.locator('#input-volume-correction');
    const gcv = page.locator('#input-gcv');
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const submit = page.getByRole('button', { name: entry.submit, exact: true });

    await expect(unit).toHaveText(gas.units.cubic_metres);
    await expect(page.locator('#input-ncv')).toHaveCount(0);

    // The index difference fills the blank quantity; another quantity is named, never replaced.
    await indexFirst.focus();
    await page.keyboard.type(typed(10000));
    await tabTo(page, indexLast);
    await page.keyboard.type(typed(11000));
    const line = page.getByTestId('meter-index-line');
    await expect(line).toHaveText(gas.indexDifference.replace('{difference}', shown(1000)));
    await value.fill(typed(900));
    await expect(line).toContainText(gas.indexMismatch.replace('{difference}', shown(1000)).replace('{value}', shown(900)));
    await line.getByRole('button', { name: gas.useDifference, exact: true }).press('Enter');
    await expect(line).toHaveText(gas.indexDifference.replace('{difference}', shown(1000)));

    // Nothing warns before a save; both buttons stay enabled, and nothing is sent without the factor.
    const writes: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records')) writes.push(r.url());
    });
    await expect(page.getByText(gas.factorMissing, { exact: true })).toHaveCount(0);
    for (const button of [save, submit]) {
      await expect(button).toBeEnabled();
      await button.press('Enter');
      await expect(page.getByText(gas.factorMissing, { exact: true })).toBeVisible();
      await expect(factor).toBeFocused();
    }
    expect(writes).toEqual([]);

    await page.keyboard.type(typed(FACTOR));
    await expect(page.getByText(gas.factorMissing, { exact: true })).toHaveCount(0);
    await tabTo(page, gcv);
    await page.keyboard.type(typed(BILLED_GCV));

    const comparison = page.getByTestId('gas-comparison');
    await expect(page.getByTestId('preview-tco2e')).toHaveText(shown(T_CO2E, 4));
    await expect(comparison).toContainText(shown(1200));
    await expect(comparison).toContainText(shown(INVOICE_KWH));

    // The reading dates are optional, and checked against each other.
    await page.getByRole('button', { name: entry.context.title }).press('Enter');
    await page.locator('#input-reading-date-first').fill('2026-06-30');
    await page.locator('#input-reading-date-last').fill('2026-04-01');
    await expect(page.getByText(gas.readingDateIssues.reversed, { exact: true })).toBeVisible();
    await page.locator('#input-reading-date-first').fill('2026-04-01');
    await page.locator('#input-reading-date-last').fill('2026-06-30');
    await expect(page.getByText(gas.readingDateIssues.reversed, { exact: true })).toHaveCount(0);

    const metered = await submitWithEvidence(page, request, locale);
    expect(metered).toMatchObject({
      status: 'submitted',
      activityUnit: 'cubic_metres',
      activityValue: 1000,
      parameters: {
        volumeCorrectionFactor: FACTOR,
        billedGcvKcalPerSm3: BILLED_GCV,
        meterIndexFirst: 10000,
        meterIndexLast: 11000,
        readingDateFirst: '2026-04-01',
        readingDateLast: '2026-06-30',
      },
    });

    // The next entry keeps the site and starts clean.
    const location = page.locator('div.space-y-2', { has: page.getByText(entry.location, { exact: true }) }).getByRole('combobox');
    await expect(location).toHaveText(`${site} (TR)`);
    await expect(value).toHaveValue('');
    await pickByFieldLabel(page, entry.periodValue, periods.values.Q3);

    await chooseByKeyboard(page, unit, gas.units.corrected_cubic_metres);
    for (const field of [indexFirst, indexLast, factor, page.locator('#input-ncv')]) await expect(field).toHaveCount(0);
    await value.focus();
    await page.keyboard.type(typed(1200));
    await tabTo(page, gcv);
    await page.keyboard.type(typed(BILLED_GCV));
    await expect(page.getByTestId('preview-tco2e')).toHaveText(shown(T_CO2E, 4));
    await expect(comparison).toContainText(shown(INVOICE_KWH));

    const corrected = await submitWithEvidence(page, request, locale);
    expect(corrected).toMatchObject({
      status: 'submitted',
      activityUnit: 'corrected_cubic_metres',
      activityValue: 1200,
      parameters: { billedGcvKcalPerSm3: BILLED_GCV },
    });
    expect(corrected.calculation.tCo2e).toBeCloseTo(metered.calculation.tCo2e, 9);
    expect(corrected.calculation.tCo2e).toBeCloseTo(2.388248, 6);

    // The reviewer sees what each figure rests on, then approves.
    const reviewer = await browser.newContext();
    try {
      const desk = await reviewer.newPage();
      await login(desk, APPROVER_EMAIL, { membership: SUB.logistics, destination: '/review' });
      for (const [period, isMetered] of [['Q2', true], ['Q3', false]] as const) {
        // Opening it takes it into review; one user holds one write at a time.
        const started = desk.waitForResponse((r) => /\/activity-records\/[^/]+\/review$/.test(new URL(r.url()).pathname));
        await desk.locator('table tbody tr').filter({ hasText: site }).filter({ hasText: `${periods.values[period]} ${E2E_YEAR}` }).click();
        expect((await started).status()).toBe(200);
        const sheet = desk.getByRole('dialog');
        await expect(sheet.getByTestId('review-gas-billedGcv')).toHaveText(
          review.sheet.gas.source.invoice.replace('{value}', `${shown(BILLED_GCV)} kcal/Sm³`),
        );
        if (isMetered) {
          await expect(sheet.getByTestId('review-gas-indexFirst')).toHaveText(`${shown(10000)} m³`);
          await expect(sheet.getByTestId('review-gas-indexLast')).toHaveText(`${shown(11000)} m³`);
          await expect(sheet.getByTestId('review-gas-volumeCorrectionFactor')).toHaveText(shown(FACTOR));
          await expect(sheet.getByTestId('review-gas-readingDateFirst')).toBeVisible();
        } else {
          await expect(sheet.getByTestId('review-gas-indexFirst')).toHaveCount(0);
          await expect(sheet.getByTestId('review-gas-volumeCorrectionFactor')).toHaveCount(0);
        }
        await sheet.getByRole('button', { name: review.sheet.approve, exact: true }).press('Enter');
        await expect(sheet).toHaveCount(0);
      }
    } finally {
      await reviewer.close();
    }
    for (const id of [metered.id, corrected.id] as string[]) {
      expect(await readRecord(request, id)).toMatchObject({ status: 'approved' });
    }
  });
}

/** A gas draft at the site through the API, as an import or another screen leaves one. */
async function draftAt(request: APIRequestContext, site: string, data: Record<string, unknown>): Promise<string> {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const made = await request.post(`${API_BASE}/activity-records`, {
    headers: bearerFor(token, SUB.logistics),
    data: {
      subsidiaryId: SUB.logistics, locationId: site, reportingYear: E2E_YEAR, reportingPeriod: 'quarterly', periodValue: 'Q1',
      category: 'Natural Gas', activityType: null, varianceReason: null, input: null, ...data,
    },
  });
  expect(made.status(), await made.text()).toBe(201);
  const id = ((await made.json()) as { id: string }).id;
  created.push(id);
  return id;
}

/** Whether the browser's date fields read day before month: that is the machine's setting, not the page's language. */
async function dayComesFirst(page: Page): Promise<boolean> {
  const probe = await page.context().newPage();
  await probe.setContent('<input type="date" value="2026-03-31">');
  await probe.locator('input').focus();
  await probe.keyboard.type('02');
  const value = await probe.locator('input').inputValue();
  await probe.close();
  return value === '2026-03-02';
}

/** The button that opens the site's one record: Edit, or the record's own name. */
function storedRecord(page: Page, siteName: string, locale: Locale = 'en', mode: 'open' | 'edit' = 'edit'): Locator {
  const { entry, categories, periods } = COPY[locale];
  const name = `${periods.values.Q1} ${E2E_YEAR} ${categories['Natural Gas']}`;
  return page.getByTestId('previous-submissions').getByRole('row').filter({ hasText: siteName })
    .getByRole('button', { name: mode === 'edit' ? entry.rowActions.editRecord.replace('{record}', name) : new RegExp(`^${name},`) });
}

/** Opens the site's one record from the list below the form. */
async function openStored(page: Page, siteName: string, locale: Locale = 'en', mode: 'open' | 'edit' = 'edit'): Promise<void> {
  await pickByFieldLabel(page, COPY[locale].entry.subsidiary, 'TonyAI Logistics (TR)');
  await pickByFieldLabel(page, COPY[locale].entry.reportingYear, String(E2E_YEAR));
  await storedRecord(page, siteName, locale, mode).click();
}

async function submitByApi(request: APIRequestContext, id: string): Promise<void> {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  await attachEvidence(request, token, id, membershipFor(ENTRY_EMAIL, SUB.logistics));
  const sent = await request.post(`${API_BASE}/activity-records/${id}/submit`, { headers: bearerFor(token, SUB.logistics) });
  expect(sent.ok(), await sent.text()).toBe(true);
}

/** Submits the draft with evidence and has the reviewer return it. */
async function returnByReviewer(request: APIRequestContext, id: string): Promise<void> {
  await submitByApi(request, id);
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  const rejected = await request.post(`${API_BASE}/activity-records/${id}/reject`, {
    headers: bearerFor(approver, SUB.logistics),
    data: {
      varianceReason: 'E2E: check the unit against the invoice',
      seenSubmittedAt: await seenSubmittedAt(request, approver, id, membershipFor(APPROVER_EMAIL, SUB.logistics)),
    },
  });
  expect(rejected.ok(), await rejected.text()).toBe(true);
}

/** Saves the open record, and returns what the form sent. */
async function saveOpenRecord(page: Page, locale: Locale, id: string): Promise<Record<string, unknown>> {
  const answer = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.endsWith(`/activity-records/${id}`));
  await page.getByRole('button', { name: COPY[locale].entry.saveDraft, exact: true }).click();
  const response = await answer;
  expect(response.ok(), await response.text()).toBe(true);
  return response.request().postDataJSON() as Record<string, unknown>;
}

/** Every write of a record the page sends from now on. */
function writesOf(page: Page): string[] {
  const sent: string[] = [];
  page.on('request', (r) => {
    if (['PATCH', 'POST'].includes(r.method()) && /\/activity-records(\/[^/]+)?(\/submit)?$/.test(new URL(r.url()).pathname)) sent.push(`${r.method()} ${r.postData()}`);
  });
  return sent;
}

const ENTRY_LOGIN = { membership: CENTRAL_REPORTER_MEMBERSHIP, destination: '/data-entry' } as const;

for (const [shape, unitStored, parameters, named, returned] of [
  ['Sm³ with a billed gross value', 'standard_cubic_metres', { billedGcvKcalPerSm3: 9400 }, '9,400 kcal/Sm³', true],
  ['Sm³ with another net value', 'standard_cubic_metres', { ncvKcalPerSm3: 8400 }, '8,400 kcal/Sm³', false],
  ['m³ with a net value', 'cubic_metres', { ncvKcalPerSm3: 8300, volumeCorrectionFactor: 1.2 }, '8,300 kcal/Sm³', false],
] as const) {
  test(`a stored ${shape}${returned ? ', returned by the reviewer,' : ''} opens with its values named and no unit chosen`, async ({ page, request }) => {
    const entry = enDataEntry;
    const siteName = 'E2E gas v31 stored';
    await cleanupE2ELocations(request);
    const site = await makeSite(request, siteName);
    const id = await draftAt(request, site, {
      activityValue: 1200, activityUnit: 'corrected_cubic_metres', parameters: { billedGcvKcalPerSm3: BILLED_GCV },
    });
    if (returned) await returnByReviewer(request, id);
    await storeFormerGasShape(id, unitStored, parameters);

    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName);
    const notice = page.getByTestId('gas-confirmation');
    await expect(notice).toContainText(unitStored === 'cubic_metres' ? '1,200 m³' : '1,200 Sm³');
    await expect(notice).toContainText(named);
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    await expect(unit).toHaveText(entry.inputs.gas.chooseUnit);
    await expect(page.getByTestId('preview-tco2e')).toHaveCount(0);

    await chooseByKeyboard(page, unit, entry.inputs.gas.units.corrected_cubic_metres);
    await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue('1200');
    if (returned) await expect(page.locator('#input-gcv')).toHaveValue('9400');
    await expect(page.locator('#input-ncv')).toHaveCount(0);
    await expect(page.getByTestId('preview-tco2e')).toHaveText(returned ? '2.3882' : '2.326');
    await page.getByRole('button', { name: entry.saveDraft, exact: true }).click();
    await expect(page.getByText('Changes saved to the record.')).toBeVisible();
    const saved = await readRecord(request, id);
    expect(saved).toMatchObject({ activityUnit: 'corrected_cubic_metres', activityValue: 1200 });
    expect(saved.parameters ?? {}).toEqual(returned ? { billedGcvKcalPerSm3: BILLED_GCV } : {});
  });
}

test('a metered draft reopens after a reload with its inputs, and a reversed index never replaces the volume', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 metered';
  const site = await makeSite(request, siteName);
  await draftAt(request, site, {
    activityValue: 1000, activityUnit: 'cubic_metres',
    parameters: {
      volumeCorrectionFactor: FACTOR, meterIndexFirst: 10000, meterIndexLast: 11000,
      readingDateFirst: '2026-01-01', readingDateLast: '2026-03-31',
    },
  });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await page.reload();
  await openStored(page, siteName);

  const value = page.getByPlaceholder(entry.activityValuePlaceholder);
  await expect(value).toHaveValue('1000');
  await expect(page.locator('#input-volume-correction')).toHaveValue('1.2');
  await expect(page.locator('#input-index-first')).toHaveValue('10000');
  await expect(page.locator('#input-index-last')).toHaveValue('11000');
  if (!(await page.locator('#input-reading-date-first').isVisible())) {
    await page.getByRole('button', { name: entry.context.title }).click();
  }
  await expect(page.locator('#input-reading-date-first')).toHaveValue('2026-01-01');
  await expect(page.locator('#input-reading-date-last')).toHaveValue('2026-03-31');

  // Typed by hand, a quantity stays when an index moves; taken from the indexes, it follows them.
  const line = page.getByTestId('meter-index-line');
  await page.locator('#input-index-last').fill('11200');
  await page.keyboard.press('Tab');
  await expect(value).toHaveValue('1000');
  await line.getByRole('button', { name: entry.inputs.gas.useDifference, exact: true }).click();
  await expect(value).toHaveValue('1200');
  await page.locator('#input-index-last').fill('11000');
  await page.keyboard.press('Tab');
  await expect(value).toHaveValue('1000');

  // A meter that rolled over: a volume that came from the indexes goes, and one typed by hand stays.
  await page.locator('#input-index-last').fill('120');
  await page.keyboard.press('Tab');
  await expect(page.getByText(entry.inputs.gas.indexReversed, { exact: true })).toBeVisible();
  await expect(value).toHaveValue('');
  await value.fill('1050');
  await page.locator('#input-index-last').fill('130');
  await page.keyboard.press('Tab');
  await expect(page.getByText(entry.inputs.gas.indexReversed, { exact: true })).toBeVisible();
  await expect(value).toHaveValue('1050');
});

test('inputs the former form cannot show are never dropped while the rule is unread', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 unread';
  const site = await makeSite(request, siteName);
  const parameters = { cvBasis: 'gross', readingDateFirst: '2026-01-01', readingDateLast: '2026-03-31' };
  const id = await draftAt(request, site, { activityValue: 1000, activityUnit: 'kWh', parameters });
  let failing = true;
  await page.route('**/factors/parameters?**', (route) => (failing ? route.abort() : route.continue()));
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);

  const unread = page.getByTestId('gas-rule-unread');
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await expect(unread).toContainText(entry.inputs.gas.ruleUnread);
  await expect(save).toBeDisabled();
  failing = false;
  await unread.getByRole('button', { name: entry.inputs.gas.ruleRetry, exact: true }).click();
  await expect(unread).toHaveCount(0);
  await expect(save).toBeEnabled();
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1100');
  const answer = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname.endsWith(`/activity-records/${id}`));
  await save.click();
  expect((await answer).ok()).toBe(true);
  expect(await readRecord(request, id)).toMatchObject({ activityValue: 1100, parameters });
});

const METERED = {
  volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: BILLED_GCV, meterIndexFirst: 10000, meterIndexLast: 11000,
  readingDateFirst: '2026-01-01', readingDateLast: '2026-03-31',
} as const;

for (const [what, locale, mode, unitStored, parameters] of [
  ['an ambiguous draft', 'en', 'open', 'standard_cubic_metres', { billedGcvKcalPerSm3: BILLED_GCV }],
  ['an ambiguous record returned by the reviewer', 'tr', 'edit', 'standard_cubic_metres', { billedGcvKcalPerSm3: BILLED_GCV }],
  ['a metered draft', 'en', 'edit', 'cubic_metres', METERED],
  ['a metered draft', 'tr', 'open', 'cubic_metres', METERED],
  ['a net energy draft', 'en', 'open', 'kWh', { cvBasis: 'net', readingDateLast: '2026-03-31' }],
] as const) {
  test(`${what} stays as it is when its category is chosen again after another group (${locale}, ${mode})`, async ({ page, request }) => {
    const { entry, categories } = COPY[locale];
    const { gas } = entry.inputs;
    const siteName = 'E2E gas v31 detour';
    await cleanupE2ELocations(request);
    await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Fire Suppression']);
    const site = await makeSite(request, siteName);
    const ambiguous = unitStored === 'standard_cubic_metres';
    const id = await draftAt(request, site, {
      activityValue: 1000, activityUnit: ambiguous ? 'corrected_cubic_metres' : unitStored, parameters,
    });
    if (what.includes('returned')) await returnByReviewer(request, id);
    if (ambiguous) await storeFormerGasShape(id, unitStored, parameters);
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName, locale, mode);
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    await expect(value).toHaveValue('1000');

    const picker = page.getByTestId('entry-category-picker');
    await picker.getByRole('combobox', { name: entry.category, exact: true }).click();
    await page.getByRole('option', { name: entry.presentation.fugitiveEmissions, exact: true }).click();
    await expect(value).toBeHidden();
    await pickByFieldLabel(page, entry.category, categories['Natural Gas']);
    await expect(value).toHaveValue('1000');

    if (ambiguous) {
      // The invoice is still asked about: nothing is saved as plain Sm³ unseen.
      await expect(page.getByTestId('gas-confirmation')).toBeVisible();
      const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
      await expect(unit).toHaveText(gas.chooseUnit);
      await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeDisabled();
      await chooseByKeyboard(page, unit, gas.units.corrected_cubic_metres);
    }
    const expected = { activityUnit: ambiguous ? 'corrected_cubic_metres' : unitStored, activityValue: 1000, parameters };
    expect(await saveOpenRecord(page, locale, id)).toMatchObject(expected);
    expect(await readRecord(request, id)).toMatchObject(expected);
  });
}

test('a refused text stays on screen, and holds the save, after a look at another group', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 refused';
  await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Fire Suppression']);
  await declareTestCategories(request, SUB.logistics, E2E_YEAR - 1, ['Natural Gas']);
  const site = await makeSite(request, siteName);
  const id = await draftAt(request, site, {
    activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED, input: { activity_value: 12 },
  });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  const [gcv, index, last] = ['#input-gcv', '#input-index-last', '#input-reading-date-last'].map((field) => page.locator(field));
  const quantity = page.getByTestId('context-section').locator('[aria-describedby="context-activity_value-note"]');
  await expect(quantity).toHaveValue('12');
  const look = async () => {
    await page.getByTestId('entry-category-picker').getByRole('combobox', { name: entry.category, exact: true }).click();
    await page.getByRole('option', { name: entry.presentation.fugitiveEmissions, exact: true }).click();
    await expect(gcv).toBeHidden();
    await pickByFieldLabel(page, entry.category, enCategories['Natural Gas']);
    await expect(gcv).toBeVisible();
  };
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() === 'PATCH') sent.push(r.url()); });

  for (const [field, stored] of [[gcv, '9400'], [index, '11000']] as const) {
    await field.fill('94oo');
    await look();
    await expect(field).toHaveValue('94oo');
    await expect(save).toBeDisabled();
    await field.fill(stored);
    await expect(save).toBeEnabled();
  }

  // Another unit, or another year's categories, does mount the fields anew: a gas field shows the refused text again.
  const value = page.getByPlaceholder(entry.activityValuePlaceholder);
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  await index.fill('94oo');
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.corrected_cubic_metres);
  await expect(index).toHaveCount(0);
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
  await expect(index).toHaveValue('94oo');
  await value.fill('1000');
  await expect(save).toBeDisabled();
  await index.fill('11000');
  await expect(save).toBeEnabled();
  await gcv.fill('94oo');
  await quantity.fill('12x');
  await expect(save).toBeDisabled();
  await pickByFieldLabel(page, entry.reportingYear, String(E2E_YEAR - 1));
  await expect(gcv).toHaveCount(0);
  await pickByFieldLabel(page, entry.reportingYear, String(E2E_YEAR));
  await expect(gcv).toHaveValue('94oo');
  await expect(quantity).toHaveValue('12');
  await expect(save).toBeDisabled();
  await gcv.fill('9400');
  await expect(save).toBeEnabled();

  await quantity.fill('12x');
  const dayFirst = await dayComesFirst(page);
  await page.bringToFront();
  await last.focus();
  if (dayFirst) await page.keyboard.press('ArrowRight');
  await page.keyboard.type('02');
  await look();
  await expect(page.locator('#input-reading-date-last-problem')).toHaveText(entry.inputs.gas.readingDateIssues.incomplete_last);
  await save.click();
  await expect(last).toBeFocused();
  await page.keyboard.type(dayFirst ? '3103' : '0331');
  await expect(last).toHaveValue('2026-03-31');
  await expect(quantity).toHaveValue('12x');
  await save.click();
  await expect(page.getByText(entry.context.refused, { exact: true }).first()).toBeVisible();
  expect(sent).toEqual([]);
  await quantity.fill('12');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityValue: 1000, parameters: METERED });
  expect(await readRecord(request, id)).toMatchObject({ activityValue: 1000, parameters: METERED, input: { activity_value: 12 } });
});

/** A voided record, the only one that offers a copy. */
async function voidedAt(request: APIRequestContext, site: string, data: Record<string, unknown>): Promise<void> {
  const id = await draftAt(request, site, data);
  await submitByApi(request, id);
  await approveRecord(request, id);
  const voided = await request.post(`${API_BASE}/activity-records/${id}/void`, {
    headers: bearer(await getAccessToken(request, ADMIN_EMAIL)), data: { voidReason: 'E2E: copied to a new draft' },
  });
  expect(voided.ok(), await voided.text()).toBe(true);
}

test('a page that read the former rule reads it again for a copy', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 copy';
  const site = await makeSite(request, siteName);
  await voidedAt(request, site, { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
  let live = false;
  await page.route('**/factors/parameters?**', async (route) => {
    if (live) return route.continue();
    const response = await route.fetch();
    const { naturalGas: _rule, ...former } = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: former });
  });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openForm(page, 'en', siteName, 'Q1');
  await expect(page.locator('#input-ncv')).toBeEditable();

  live = true;
  const name = entry.rowActions.copyRecord.replace('{record}', `${enPeriods.values.Q1} ${E2E_YEAR} ${enCategories['Natural Gas']}`);
  await page.getByTestId('previous-submissions').getByRole('row').filter({ hasText: siteName }).getByRole('button', { name }).click();
  await expect(page.locator('#input-index-first')).toHaveValue('10000');
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records'));
  await page.getByRole('button', { name: entry.saveDraft, exact: true }).click();
  const made = (await (await posted).json()) as { id: string };
  created.push(made.id);
  expect(await readRecord(request, made.id)).toMatchObject({ activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
});

for (const locale of ['en', 'tr'] as const) {
  test(`a page that read the former rule reads it again for a record opened after the change (${locale})`, async ({ page, request }) => {
    const { entry, categories } = COPY[locale];
    const { gas } = entry.inputs;
    const siteName = `E2E gas v31 stale tab ${locale}`;
    const site = await makeSite(request, siteName);
    // `former`: the answer before the capability was enabled. `held`: that answer, arriving late.
    let mode: 'former' | 'failing' | 'held' | 'live' = 'former';
    let release: (() => void) | null = null;
    let lateAnswer: () => void = () => {};
    const answered = new Promise<void>((resolve) => (lateAnswer = resolve));
    await page.route('**/factors/parameters?**', async (route) => {
      const now = mode;
      if (now === 'live') return route.continue();
      if (now === 'failing') return route.abort();
      const response = await route.fetch();
      const { naturalGas: _rule, ...former } = (await response.json()) as Record<string, unknown>;
      if (now === 'held') await new Promise<void>((resolve) => (release = resolve));
      // The page has given a late answer up by then: its request may be gone.
      await route.fulfill({ response, json: former }).catch(() => {});
      if (now === 'held') lateAnswer();
    });
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openForm(page, locale, siteName, 'Q1');
    await expect(page.locator('#input-ncv')).toBeEditable();

    // Another tab writes the draft once the capability is on; this one only reads its list again.
    const id = await draftAt(request, site, { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
    await pickByFieldLabel(page, entry.reportingYear, String(E2E_YEAR - 1));
    await pickByFieldLabel(page, entry.reportingYear, String(E2E_YEAR));
    // The year before declares no gas, so the form left the category.
    await pickByFieldLabel(page, entry.category, categories['Natural Gas']);
    await expect(page.locator('#input-ncv')).toBeEditable();
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const notice = page.getByTestId('gas-rule-unread');
    const again = notice.getByRole('button', { name: gas.ruleRetry, exact: true });

    mode = 'failing';
    await storedRecord(page, siteName, locale).click();
    await expect(notice).toContainText(gas.ruleUnread);
    await expect(page.locator('#input-ncv')).toHaveCount(0);
    await expect(save).toBeDisabled();
    // Read, and still the former rule: the inputs have no place in it.
    mode = 'former';
    await again.click();
    await expect(notice).toContainText(gas.ruleFormer);
    await expect(save).toBeDisabled();
    // A late answer from before the change never replaces the one asked for after it.
    mode = 'held';
    await again.click();
    await expect.poll(() => release !== null).toBe(true);
    await expect(save).toBeDisabled();
    mode = 'live';
    await storedRecord(page, siteName, locale).click();
    await expect(page.locator('#input-index-first')).toHaveValue('10000');
    release!();
    await answered;
    await expect(save).toBeEnabled();
    await expect(page.locator('#input-index-first')).toHaveValue('10000');

    await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1100');
    expect(await saveOpenRecord(page, locale, id)).toMatchObject({ activityUnit: 'cubic_metres', activityValue: 1100, parameters: METERED });
    expect(await readRecord(request, id)).toMatchObject({ activityValue: 1100, parameters: METERED });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test(`a reading date half typed or not in the calendar is refused, and only a cleared one is taken out (${locale})`, async ({ page, request }) => {
    const { entry } = COPY[locale];
    const { gas } = entry.inputs;
    const siteName = `E2E gas v31 dates ${locale}`;
    const site = await makeSite(request, siteName);
    const id = await draftAt(request, site, {
      activityValue: 1200, activityUnit: 'corrected_cubic_metres', parameters: { readingDateLast: '2026-03-31' },
    });
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName, locale);
    const [first, last] = [page.locator('#input-reading-date-first'), page.locator('#input-reading-date-last')];
    const badInput = (field: Locator) => field.evaluate((el) => (el as HTMLInputElement).validity.badInput);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const sent: string[] = [];
    page.on('request', (r) => { if (r.method() === 'PATCH') sent.push(r.url()); });
    const refused = async (field: Locator, problem: string) => {
      expect(await badInput(field)).toBe(true);
      await expect(page.locator(`#${await field.getAttribute('id')}-problem`)).toHaveText(problem);
      await save.click();
      await expect(page.getByText(gas.readingDatesRefused, { exact: true }).first()).toBeVisible();
      await expect(field).toBeFocused();
      expect(sent).toEqual([]);
    };
    await expect(last).toHaveValue('2026-03-31');

    // 31 March made 31 February: the month is typed over, the day stays.
    const dayFirst = await dayComesFirst(page);
    await page.bringToFront();
    await last.focus();
    if (dayFirst) await page.keyboard.press('ArrowRight');
    await page.keyboard.type('02');
    await refused(last, gas.readingDateIssues.incomplete_last);
    await last.blur();
    await last.focus();
    await page.keyboard.type(dayFirst ? '2802' : '0228');
    await expect(last).toHaveValue('2026-02-28');
    await expect(page.locator('#input-reading-date-last-problem')).toHaveText('');

    // Begun on a blank field, which the browser reports as no input at all.
    await first.focus();
    await page.keyboard.type('01');
    await refused(first, gas.readingDateIssues.incomplete_first);
    await first.blur();
    await first.focus();
    await page.keyboard.press('Backspace');
    await expect(page.locator('#input-reading-date-first-problem')).toHaveText('');
    expect((await saveOpenRecord(page, locale, id)).parameters).toEqual({ readingDateLast: '2026-02-28' });

    // Every part cleared by hand: the date is taken out.
    await last.focus();
    for (const key of ['Backspace', 'ArrowRight', 'Backspace', 'ArrowRight', 'Backspace']) await page.keyboard.press(key);
    expect(await badInput(last)).toBe(false);
    await expect(page.locator('#input-reading-date-last-problem')).toHaveText('');
    expect((await saveOpenRecord(page, locale, id)).parameters ?? null).toBeNull();
    expect((await readRecord(request, id)).parameters ?? null).toBeNull();
  });
}

for (const locale of ['en', 'tr'] as const) {
  test(`an open record keeps its indexes and dates: it moves outside Türkiye only once they are cleared (${locale})`, async ({ page, request }) => {
    const { entry } = COPY[locale];
    const [here, abroad] = [`E2E gas v31 here ${locale}`, `E2E gas v31 abroad ${locale}`];
    const site = await makeSite(request, here);
    const target = await makeSite(request, abroad, 'UK');
    const id = await draftAt(request, site, { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, here, locale);
    await expect(page.locator('#input-index-first')).toHaveValue('10000');
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const refused = page.getByTestId('gas-move-refused');

    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await expect(refused).toHaveText(entry.inputs.gas.moveRefused);
    await expect(save).toBeDisabled();
    // Back at home nothing is lost; cleared there, the move is the author's own.
    await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    await expect(refused).toHaveCount(0);
    await expect(save).toBeEnabled();
    for (const [field, stored] of [['#input-index-first', '10000'], ['#input-index-last', '11000'], ['#input-reading-date-first', '2026-01-01'], ['#input-reading-date-last', '2026-03-31']] as const) {
      await expect(page.locator(field)).toHaveValue(stored);
      await page.locator(field).fill('');
    }
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await expect(refused).toHaveCount(0);
    await expect(save).toBeEnabled();
    expect(await saveOpenRecord(page, locale, id)).toMatchObject({ locationId: target, parameters: null });
    expect(await readRecord(request, id)).toMatchObject({ locationId: target, activityValue: 1000 });
  });
}

for (const what of ['record', 'copy'] as const) {
  test(`a page that already knows the new rule still reads it for the ${what} it opens, and saves nothing before`, async ({ page, request }) => {
    const entry = enDataEntry;
    const siteName = `E2E gas v31 fresh ${what}`;
    await cleanupE2ELocations(request);
    const site = await makeSite(request, siteName);
    const id = await draftAt(request, site, { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
    if (what === 'copy') {
      await submitByApi(request, id);
      await approveRecord(request, id);
      const voided = await request.post(`${API_BASE}/activity-records/${id}/void`, {
        headers: bearer(await getAccessToken(request, ADMIN_EMAIL)), data: { voidReason: 'E2E: copied to a new draft' },
      });
      expect(voided.ok(), await voided.text()).toBe(true);
    }
    let mode: 'live' | 'held' | 'failing' = 'live';
    let release: (() => void) | null = null;
    let lateAnswer: () => void = () => {};
    const answered = new Promise<void>((resolve) => (lateAnswer = resolve));
    await page.route('**/factors/parameters?**', async (route) => {
      if (mode === 'failing') return route.abort();
      if (mode === 'live') return route.continue();
      const response = await route.fetch();
      await new Promise<void>((resolve) => (release = resolve));
      await route.fulfill({ response }).catch(() => {});
      lateAnswer();
    });
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openForm(page, 'en', siteName, 'Q2');
    // This page has read v3.1 for the entry it stands on.
    await expect(page.locator('#input-index-first')).toBeEditable();
    const sent = writesOf(page);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const submit = page.getByRole('button', { name: entry.submit, exact: true });
    const copyName = entry.rowActions.copyRecord.replace('{record}', `${enPeriods.values.Q1} ${E2E_YEAR} ${enCategories['Natural Gas']}`);
    const open = () => (what === 'record'
      ? storedRecord(page, siteName)
      : page.getByTestId('previous-submissions').getByRole('row').filter({ hasText: siteName }).getByRole('button', { name: copyName })).click();
    const heldBack = async () => {
      await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue('1000');
      await expect(save).toBeDisabled();
      await expect(submit).toBeDisabled();
    };

    mode = 'held';
    await open();
    await expect.poll(() => release !== null).toBe(true);
    await heldBack();
    mode = 'failing';
    await open();
    const notice = page.getByTestId('gas-rule-unread');
    await expect(notice).toContainText(entry.inputs.gas.ruleUnread);
    await heldBack();
    // The answer to the first opening comes now: it says nothing about this one.
    release!();
    await answered;
    await page.waitForTimeout(300);
    await expect(notice).toBeVisible();
    await heldBack();
    expect(sent).toEqual([]);

    mode = 'live';
    await notice.getByRole('button', { name: entry.inputs.gas.ruleRetry, exact: true }).click();
    await expect(save).toBeEnabled();
    await expect(page.locator('#input-index-first')).toHaveValue('10000');
    const answer = page.waitForResponse((r) => ['PATCH', 'POST'].includes(r.request().method()) && /\/activity-records(\/[^/]+)?$/.test(new URL(r.url()).pathname));
    await save.click();
    const saved = (await (await answer).json()) as { id: string };
    if (what === 'copy') created.push(saved.id);
    expect(await readRecord(request, saved.id)).toMatchObject({ activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

for (const [locale, mode, order] of [['en', 'open', 'site first'], ['tr', 'edit', 'site first'], ['en', 'edit', 'unit first'], ['tr', 'open', 'unit first']] as const) {
  test(`another unit does not clear the indexes of a record that moves outside Türkiye (${locale}, ${mode}, ${order})`, async ({ page, request }) => {
    const { entry } = COPY[locale];
    const [here, abroad] = ['E2E gas v31 unit here', 'E2E gas v31 unit abroad'];
    await cleanupE2ELocations(request);
    const site = await makeSite(request, here);
    const target = await makeSite(request, abroad, 'UK');
    const parameters = { volumeCorrectionFactor: FACTOR, meterIndexFirst: 0, meterIndexLast: 100 };
    const id = await draftAt(request, site, { activityValue: 100, activityUnit: 'cubic_metres', parameters });
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, here, locale, mode);
    await expect(page.locator('#input-index-first')).toHaveValue('0');
    const sent = writesOf(page);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const refused = page.getByTestId('gas-move-refused');
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    const move = async () => {
      await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
      await expect(refused).toHaveText(entry.inputs.gas.moveRefused);
    };
    const change = async () => {
      await chooseByKeyboard(page, unit, COPY[locale].units.label.kWh);
      await value.fill('1064');
    };
    if (order === 'site first') { await move(); await change(); } else { await change(); await move(); }
    await expect(refused).toBeVisible();
    await expect(save).toBeDisabled();
    // Nothing was lost meanwhile: at home, in m³, both indexes stand as stored.
    await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    await expect(refused).toHaveCount(0);
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
    await expect(page.locator('#input-index-first')).toHaveValue('0');
    await expect(page.locator('#input-index-last')).toHaveValue('100');
    expect(sent).toEqual([]);
    // One index left still holds the move; both cleared by the author release it.
    await page.locator('#input-index-last').fill('');
    await value.fill('100');
    await move();
    await expect(save).toBeDisabled();
    await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    await page.locator('#input-index-first').fill('');
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await expect(refused).toHaveCount(0);
    expect(await saveOpenRecord(page, locale, id)).toMatchObject({ locationId: target, parameters: null });
  });
}

test('a record saved in a unit without indexes holds none, and moves outside Türkiye', async ({ page, request }) => {
  const entry = enDataEntry;
  const [here, abroad] = ['E2E gas v31 energy here', 'E2E gas v31 energy abroad'];
  const site = await makeSite(request, here);
  const target = await makeSite(request, abroad, 'UK');
  const id = await draftAt(request, site, {
    activityValue: 100, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR, meterIndexFirst: 0, meterIndexLast: 100 },
  });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, here, 'en', 'open');
  await chooseByKeyboard(page, page.getByRole('combobox', { name: entry.unit, exact: true }), enUnits.label.kWh);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1064');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'kWh', parameters: { cvBasis: 'gross' } });
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  await expect(page.getByTestId('gas-move-refused')).toHaveCount(0);
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ locationId: target, activityUnit: 'kWh' });
});

for (const locale of ['en', 'tr'] as const) {
  test(`another category chosen and left again in Edit mode brings the gas entry back whole (${locale})`, async ({ page, request }) => {
    const { entry, categories } = COPY[locale];
    const { gas } = entry.inputs;
    const [here, abroad] = [`E2E gas v31 round ${locale}`, `E2E gas v31 round abroad ${locale}`];
    await cleanupE2ELocations(request);
    await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Electricity']);
    const site = await makeSite(request, here);
    await makeSite(request, abroad, 'UK');
    const id = await draftAt(request, site, { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED, input: { activity_value: 12 } });
    let mode: 'live' | 'former' | 'failing' = 'live';
    await page.route('**/factors/parameters?**', async (route) => {
      if (mode === 'live') return route.continue();
      if (mode === 'failing') return route.abort();
      const response = await route.fetch();
      const { naturalGas: _rule, ...former } = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: former });
    });
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    const sent = writesOf(page);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    const round = async () => {
      await pickByFieldLabel(page, entry.category, categories.Electricity);
      await expect(value).toHaveValue('');
      await value.fill('55');
      await pickByFieldLabel(page, entry.category, categories['Natural Gas']);
      await expect(value).toHaveValue('1000');
    };

    // 1. What was typed since the opening comes back too, and the quantity still follows the indexes.
    await openStored(page, here, locale);
    await expect(save).toBeEnabled();
    const last = page.locator('#input-index-last');
    await value.fill('');
    await last.fill('11500');
    await expect(value).toHaveValue('1500');
    await page.locator('#input-reading-date-last').fill('2026-03-30');
    await pickByFieldLabel(page, entry.category, categories.Electricity);
    await value.fill('55');
    await pickByFieldLabel(page, entry.category, categories['Natural Gas']);
    await expect(value).toHaveValue('1500');
    await expect(last).toHaveValue('11500');
    await expect(page.locator('#input-reading-date-last')).toHaveValue('2026-03-30');
    await last.fill('11600');
    await expect(value).toHaveValue('1600');
    // The record as stored, moved abroad after the round trip: the readings still hold it back.
    await storedRecord(page, here, locale).click();
    await expect(last).toHaveValue('11000');
    await expect(save).toBeEnabled();
    await round();
    for (const [field, stored] of [['#input-index-first', '10000'], ['#input-index-last', '11000'], ['#input-volume-correction', '1.2'], ['#input-reading-date-first', '2026-01-01']] as const) {
      await expect(page.locator(field)).toHaveValue(locale === 'tr' ? stored.replace('1.2', '1,2') : stored);
    }
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await expect(page.getByTestId('gas-move-refused')).toBeVisible();
    await expect(save).toBeDisabled();
    // Moved while the other category was chosen: the same.
    await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    await pickByFieldLabel(page, entry.category, categories.Electricity);
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await pickByFieldLabel(page, entry.category, categories['Natural Gas']);
    await expect(page.getByTestId('gas-move-refused')).toBeVisible();
    await expect(save).toBeDisabled();

    // 2. The former rule on this page, and a failed read: the inputs are still known to be there.
    mode = 'former';
    await storedRecord(page, here, locale).click();
    await expect(page.getByTestId('gas-rule-unread')).toContainText(gas.ruleFormer);
    mode = 'failing';
    await round();
    await expect(page.getByTestId('gas-rule-unread')).toContainText(gas.ruleUnread);
    await expect(save).toBeDisabled();
    expect(sent).toEqual([]);

    // Back under the rule, the save sends the record's own inputs.
    mode = 'live';
    await storedRecord(page, here, locale).click();
    await expect(save).toBeEnabled();
    await round();
    expect(await saveOpenRecord(page, locale, id)).toMatchObject({ category: 'Natural Gas', activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
    expect(await readRecord(request, id)).toMatchObject({ activityValue: 1000, parameters: METERED, input: { activity_value: 12 } });

    // 3. Re-filed on purpose: a save under the other category takes the gas inputs out.
    await storedRecord(page, here, locale).click();
    await expect(save).toBeEnabled();
    await pickByFieldLabel(page, entry.category, categories.Electricity);
    await value.fill('55');
    expect(await saveOpenRecord(page, locale, id)).toMatchObject({ category: 'Electricity', activityValue: 55, parameters: null });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test(`the question about two meanings survives another category in Edit mode (${locale})`, async ({ page, request }) => {
    const { entry, categories } = COPY[locale];
    const { gas } = entry.inputs;
    const siteName = `E2E gas v31 round question ${locale}`;
    await cleanupE2ELocations(request);
    await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Electricity']);
    const site = await makeSite(request, siteName);
    const id = await draftAt(request, site, {
      activityValue: 1200, activityUnit: 'corrected_cubic_metres', parameters: { billedGcvKcalPerSm3: BILLED_GCV },
    });
    await storeFormerGasShape(id, 'standard_cubic_metres', { billedGcvKcalPerSm3: BILLED_GCV });
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName, locale);
    const sent = writesOf(page);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    await expect(page.getByTestId('gas-confirmation')).toBeVisible();
    await pickByFieldLabel(page, entry.category, categories.Electricity);
    await expect(page.getByTestId('gas-confirmation')).toHaveCount(0);
    await pickByFieldLabel(page, entry.category, categories['Natural Gas']);
    await expect(page.getByTestId('gas-confirmation')).toBeVisible();
    await expect(unit).toHaveText(gas.chooseUnit);
    await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue('1200');
    await expect(save).toBeDisabled();
    expect(sent).toEqual([]);
    await chooseByKeyboard(page, unit, gas.units.corrected_cubic_metres);
    expect(await saveOpenRecord(page, locale, id)).toMatchObject({
      activityUnit: 'corrected_cubic_metres', activityValue: 1200, parameters: { billedGcvKcalPerSm3: BILLED_GCV },
    });
  });
}

for (const [locale, mode, unit, parameters] of [
  ['en', 'edit', 'cubic_metres', { volumeCorrectionFactor: FACTOR, ncvKcalPerSm3: 8300 }],
  ['tr', 'open', 'standard_cubic_metres', { billedGcvKcalPerSm3: BILLED_GCV }],
] as const) {
  test(`a record with two meanings does not move outside Türkiye before its question is answered (${locale}, ${unit})`, async ({ page, request }) => {
    const { entry } = COPY[locale];
    const { gas } = entry.inputs;
    const [here, abroad] = [`E2E gas v31 asked here ${locale}`, `E2E gas v31 asked abroad ${locale}`];
    await cleanupE2ELocations(request);
    const site = await makeSite(request, here);
    const target = await makeSite(request, abroad, 'UK');
    const id = await draftAt(request, site, { activityValue: 1200, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR } });
    await storeFormerGasShape(id, unit, parameters);
    await setLanguage(ENTRY_EMAIL, locale);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, here, locale, mode);
    await expect(page.getByTestId('gas-confirmation')).toBeVisible();
    const sent = writesOf(page);
    const picker = page.getByRole('combobox', { name: entry.unit, exact: true });
    const held = page.getByTestId('gas-move-unconfirmed');
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await expect(held).toHaveText(gas.moveUnconfirmed);
    await expect(picker).toBeDisabled();
    await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: entry.submit, exact: true })).toBeDisabled();
    await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    await expect(held).toHaveCount(0);
    await expect(picker).toHaveText(gas.chooseUnit);
    await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue('1200');
    expect(sent).toEqual([]);
    await chooseByKeyboard(page, picker, gas.units.cubic_metres);
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await expect(held).toHaveCount(0);
    expect(await saveOpenRecord(page, locale, id)).toMatchObject({ locationId: target, activityUnit: 'cubic_metres', activityValue: 1200 });
  });
}

test('a new record saved outside Türkiye holds no readings, and can be saved again', async ({ page, request }) => {
  const entry = enDataEntry;
  const [here, abroad] = ['E2E gas v31 new here', 'E2E gas v31 new abroad'];
  await cleanupE2ELocations(request);
  await makeSite(request, here);
  const target = await makeSite(request, abroad, 'UK');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openForm(page, 'en', here, 'Q2');
  await page.locator('#input-index-first').fill('0');
  await page.locator('#input-index-last').fill('100');
  await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue('100');
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  const answer = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records'));
  await save.click();
  const saved = (await (await answer).json()) as { id: string };
  created.push(saved.id);
  await expect(page.getByTestId('gas-move-refused')).toHaveCount(0);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('120');
  expect(await saveOpenRecord(page, 'en', saved.id)).toMatchObject({ locationId: target, activityValue: 120, parameters: null });
});

for (const what of ['unit', 'category', 'unit, by Submit,'] as const) {
  test(`what the form shows is what the next save sends, when the ${what} changed during a save`, async ({ page, request }) => {
    const entry = enDataEntry;
    const siteName = `E2E gas v31 during ${what.replaceAll(',', '')}`;
    await cleanupE2ELocations(request);
    await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Electricity']);
    const site = await makeSite(request, siteName);
    const id = await draftAt(request, site, { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName, 'en');
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    await expect(save).toBeEnabled();
    if (what !== 'category') await chooseByKeyboard(page, unit, enUnits.label.kWh);
    else await pickByFieldLabel(page, entry.category, enCategories.Electricity);
    await value.fill('1064');
    let release: (() => void) | null = null;
    await page.route(`**/activity-records/${id}`, async (route) => {
      // Only the first save waits for its answer.
      if (route.request().method() !== 'PATCH' || release !== null) return route.continue();
      const response = await route.fetch();
      await new Promise<void>((resolve) => (release = resolve));
      await route.fulfill({ response });
    });
    // Without a file the submission stops after its save.
    await (what === 'unit, by Submit,' ? page.getByRole('button', { name: entry.submit, exact: true }) : save).click();
    await expect.poll(() => release !== null).toBe(true);
    if (what !== 'category') {
      await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
      await value.fill('1000');
    } else {
      await pickByFieldLabel(page, entry.category, enCategories['Natural Gas']);
    }
    release!();
    await expect(save).toBeEnabled();
    await expect(page.locator('#input-index-first')).toHaveValue('10000');
    await expect(page.locator('#input-index-last')).toHaveValue('11000');
    await expect(value).toHaveValue('1000');
    const answer = page.waitForResponse((r) => ['PATCH', 'POST'].includes(r.request().method()) && /\/activity-records(\/[^/]+)?$/.test(new URL(r.url()).pathname));
    await save.click();
    const saved = (await (await answer).json()) as { id: string };
    if (saved.id !== id) created.push(saved.id);
    expect(await readRecord(request, saved.id)).toMatchObject({ category: 'Natural Gas', activityUnit: 'cubic_metres', activityValue: 1000, parameters: METERED });
  });
}

test('a site outside Türkiye chosen during a save holds the readings that save stored', async ({ page, request }) => {
  const entry = enDataEntry;
  const [here, abroad] = ['E2E gas v31 left here', 'E2E gas v31 left abroad'];
  await cleanupE2ELocations(request);
  const site = await makeSite(request, here);
  await makeSite(request, abroad, 'UK');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openForm(page, 'en', here, 'Q3');
  await page.locator('#input-index-first').fill('0');
  await page.locator('#input-index-last').fill('100');
  await page.locator('#input-volume-correction').fill('1.2');
  let release: (() => void) | null = null;
  await page.route('**/activity-records', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    created.push(((await response.json()) as { id: string }).id);
    await new Promise<void>((resolve) => (release = resolve));
    await route.fulfill({ response });
  });
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await save.click();
  await expect.poll(() => release !== null).toBe(true);
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  release!();
  await expect(page.getByTestId('gas-move-refused')).toBeVisible();
  await expect(save).toBeDisabled();
  await pickByFieldLabel(page, entry.location, `${here} (TR)`);
  await expect(page.locator('#input-index-last')).toHaveValue('100');
  expect(await saveOpenRecord(page, 'en', created.at(-1)!)).toMatchObject({
    locationId: site, activityValue: 100, parameters: { volumeCorrectionFactor: FACTOR, meterIndexFirst: 0, meterIndexLast: 100 },
  });
});

test('the question about two meanings stands when gas is chosen again during a save under another category', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 asked during';
  await cleanupE2ELocations(request);
  await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Electricity']);
  const site = await makeSite(request, siteName);
  const id = await draftAt(request, site, { activityValue: 1200, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR } });
  await storeFormerGasShape(id, 'cubic_metres', { volumeCorrectionFactor: FACTOR, ncvKcalPerSm3: 8300 });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  await expect(page.getByTestId('gas-confirmation')).toBeVisible();
  await pickByFieldLabel(page, entry.category, enCategories.Electricity);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('55');
  let release: (() => void) | null = null;
  await page.route(`**/activity-records/${id}`, async (route) => {
    if (route.request().method() !== 'PATCH' || release !== null) return route.continue();
    const response = await route.fetch();
    await new Promise<void>((resolve) => (release = resolve));
    await route.fulfill({ response });
  });
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await save.click();
  await expect.poll(() => release !== null).toBe(true);
  await pickByFieldLabel(page, entry.category, enCategories['Natural Gas']);
  const answered = page.waitForResponse((r) => r.request().method() === 'PATCH');
  release!();
  await answered;
  await expect(save).toHaveText(entry.saveDraft);
  await expect(page.getByTestId('gas-confirmation')).toBeVisible();
  await expect(page.getByRole('combobox', { name: entry.unit, exact: true })).toHaveText(entry.inputs.gas.chooseUnit);
  await expect(save).toBeDisabled();
});

for (const from of ['a site in Türkiye', 'a site re-classified since'] as const) {
  test(`with the former rule a volume with a typed net value saves outside Türkiye as before (from ${from})`, async ({ page, request }) => {
    const [here, abroad] = ['E2E gas v31 off here', 'E2E gas v31 off abroad'];
    await cleanupE2ELocations(request);
    const site = await makeSite(request, here);
    const target = await makeSite(request, abroad, 'UK');
    const id = await draftAt(request, site, { activityValue: 1200, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR } });
    await storeFormerGasShape(id, 'cubic_metres', { volumeCorrectionFactor: FACTOR, ncvKcalPerSm3: 8300 });
    if (from !== 'a site in Türkiye') {
      const changed = await request.patch(`${API_BASE}/locations/${site}`, {
        headers: bearer(await getAccessToken(request, ADMIN_EMAIL)), data: { geographyCode: 'UK' },
      });
      expect(changed.ok(), await changed.text()).toBe(true);
    }
    await page.route('**/factors/parameters?**', async (route) => {
      const response = await route.fetch();
      const { naturalGas: _rule, ...former } = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: former });
    });
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, here);
    if (from === 'a site in Türkiye') {
      await expect(page.locator('#input-ncv')).toBeEditable();
      await pickByFieldLabel(page, enDataEntry.location, `${abroad} (UK)`);
    }
    await expect(page.getByRole('button', { name: enDataEntry.saveDraft, exact: true })).toBeEnabled();
    expect(await saveOpenRecord(page, 'en', id)).toMatchObject({
      locationId: from === 'a site in Türkiye' ? target : site, activityUnit: 'cubic_metres', activityValue: 1200, parameters: null,
    });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

test('a record of former inputs saves after its rule could not be read', async ({ page, request }) => {
  const siteName = 'E2E gas v31 former unread';
  const site = await makeSite(request, siteName);
  const id = await draftAt(request, site, { activityValue: 1000, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR } });
  await page.route('**/factors/parameters?**', (route) => route.abort());
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  await expect(page.locator('#input-ncv')).toBeEditable();
  await page.getByPlaceholder(enDataEntry.activityValuePlaceholder).fill('1100');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityValue: 1100, parameters: { volumeCorrectionFactor: FACTOR } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/** Answers the form's read of the rule: `off` as an API without it, `lost` as a dead line, `held` until `free`. */
async function ruleReads(page: Page, first: 'on' | 'off' | 'lost' | 'held') {
  const reads = { now: first, free: () => {} };
  await page.route('**/factors/parameters?**', async (route) => {
    const how = reads.now;
    if (how === 'lost') return route.abort();
    if (how === 'held') await new Promise<void>((resolve) => (reads.free = resolve));
    const response = await route.fetch();
    if (how !== 'off') return route.fulfill({ response });
    const { naturalGas: _rule, ...former } = (await response.json()) as Record<string, unknown>;
    return route.fulfill({ response, json: former });
  });
  return reads;
}

/** Another reporting year and back: the form reads its rule again. */
async function leaveAndReturn(page: Page, locale: Locale): Promise<void> {
  await pickByFieldLabel(page, COPY[locale].entry.reportingYear, String(E2E_YEAR - 1));
  await pickByFieldLabel(page, COPY[locale].entry.reportingYear, String(E2E_YEAR));
}

const PLAIN = { activityValue: 1000, activityUnit: 'standard_cubic_metres' } as const;
const METER = { activityValue: 1000, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR } } as const;

for (const { locale, stored, field, typed, named, answer, sent } of [
  { locale: 'en', stored: PLAIN, field: '#input-gcv', typed: '9400', named: '9,400 kcal/Sm³', answer: 'corrected_cubic_metres', sent: { billedGcvKcalPerSm3: 9400 } },
  { locale: 'tr', stored: PLAIN, field: '#input-ncv', typed: '8400', named: '8.400 kcal/Sm³', answer: 'standard_cubic_metres', sent: null },
  { locale: 'en', stored: METER, field: '#input-ncv', typed: '8400', named: '8,400 kcal/Sm³', answer: 'cubic_metres', sent: { volumeCorrectionFactor: FACTOR } },
  // A text the field could not read goes with it all the same.
  { locale: 'en', stored: PLAIN, field: '#input-gcv', typed: '94oo', named: '— kcal/Sm³', answer: 'corrected_cubic_metres', sent: null },
] as const) {
  for (const from of ['a failed read', 'a remembered rule'] as const) {
    test(`${field} ${typed} typed on ${stored.activityUnit} after ${from} is asked about once the rule is read (${locale})`, async ({ page, request }) => {
      const { entry } = COPY[locale];
      const [first, second] = ['E2E gas v31 typed one', 'E2E gas v31 typed two'];
      await cleanupE2ELocations(request);
      const id = await draftAt(request, await makeSite(request, second), stored);
      if (from === 'a remembered rule') await draftAt(request, await makeSite(request, first), PLAIN);
      await setLanguage(ENTRY_EMAIL, locale);
      try {
        const reads = await ruleReads(page, from === 'a failed read' ? 'lost' : 'off');
        const writes = writesOf(page);
        await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
        if (from === 'a remembered rule') {
          await openStored(page, first, locale);
          await expect(page.locator('#input-ncv')).toBeEditable();
          reads.now = 'held';
        }
        await openStored(page, second, locale);
        await page.locator(field).clear();
        await page.locator(field).pressSequentially(typed);
        const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
        if (from === 'a failed read') {
          await expect(save).toBeEnabled({ enabled: typed !== '94oo' });
          reads.now = 'on';
          await leaveAndReturn(page, locale);
        } else {
          await expect(save).toBeDisabled();
          reads.free();
        }

        const asked = page.getByTestId('gas-confirmation');
        await expect(asked).toContainText(entry.inputs.gas.confirmTyped.title);
        await expect(asked).toContainText(named);
        const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
        await expect(unit).toHaveText(entry.inputs.gas.chooseUnit);
        await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue(locale === 'tr' ? /^1\.?000$/ : /^1,?000$/);
        await expect(save).toBeDisabled();
        await expect(page.getByRole('button', { name: entry.submit, exact: true })).toBeDisabled();
        expect(writes).toEqual([]);

        await chooseByKeyboard(page, unit, entry.inputs.gas.units[answer]);
        await expect(asked).toContainText(entry.inputs.gas.confirmTyped.chosen);
        if (answer === 'corrected_cubic_metres') await expect(page.locator('#input-gcv')).toHaveValue(sent === null ? typed : /^9,?400$/);
        if (typed === '94oo') {
          // Shown again as typed, and never read as the 94 of its first keys.
          await expect(save).toBeDisabled();
          await page.locator('#input-gcv').clear();
        }
        expect(await saveOpenRecord(page, locale, id)).toMatchObject({ activityUnit: answer, activityValue: 1000, parameters: sent });
        expect(writes).toHaveLength(1);
        await expect(asked).toHaveCount(0);
      } finally {
        await setLanguage(ENTRY_EMAIL, 'en');
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    });
  }
}

for (const [typed, named] of [['9400', '9,400 kcal/Sm³'], ['94oo', '— kcal/Sm³']] as const) test(`the question about ${typed} stands through another category, a move abroad and a lost read`, async ({ page, request }) => {
  const entry = enDataEntry;
  const [here, abroad] = ['E2E gas v31 typed here', 'E2E gas v31 typed abroad'];
  await cleanupE2ELocations(request);
  await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Electricity']);
  const id = await draftAt(request, await makeSite(request, here), PLAIN);
  await makeSite(request, abroad, 'UK');
  const reads = await ruleReads(page, 'lost');
  const writes = writesOf(page);
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, here);
  await page.locator('#input-gcv').pressSequentially(typed);
  reads.now = 'on';
  await leaveAndReturn(page, 'en');
  const asked = page.getByTestId('gas-confirmation');
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await expect(asked).toContainText(named);

  await pickByFieldLabel(page, entry.category, enCategories.Electricity);
  await expect(asked).toHaveCount(0);
  await pickByFieldLabel(page, entry.category, enCategories['Natural Gas']);
  await expect(asked).toContainText(named);
  await expect(save).toBeDisabled();

  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  await expect(page.getByTestId('gas-move-unconfirmed')).toHaveText(entry.inputs.gas.moveUnconfirmed);
  await expect(save).toBeDisabled();
  await pickByFieldLabel(page, entry.location, `${here} (TR)`);
  await expect(asked).toContainText(named);

  reads.now = 'lost';
  await leaveAndReturn(page, 'en');
  await expect(asked).toContainText(named);
  await expect(save).toBeDisabled();
  expect(writes).toEqual([]);
  expect((await readRecord(request, id)).parameters).toBeNull();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const what of ['a new entry', 'a copy'] as const) test(`a value typed on ${what} is asked about too`, async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 typed new';
  await cleanupE2ELocations(request);
  // Another year and back keeps the category of a new entry only where it is declared.
  await declareTestCategories(request, SUB.logistics, E2E_YEAR - 1, ['Natural Gas']);
  const site = await makeSite(request, siteName);
  if (what === 'a copy') await voidedAt(request, site, PLAIN);
  const reads = await ruleReads(page, 'off');
  const writes = writesOf(page);
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  if (what === 'a copy') {
    await openForm(page, 'en', siteName, 'Q1');
    const name = entry.rowActions.copyRecord.replace('{record}', `${enPeriods.values.Q1} ${E2E_YEAR} ${enCategories['Natural Gas']}`);
    await page.getByTestId('previous-submissions').getByRole('row').filter({ hasText: siteName }).getByRole('button', { name }).click();
    await pickByFieldLabel(page, entry.periodValue, enPeriods.values.Q3);
  } else {
    await openForm(page, 'en', siteName, 'Q3');
    await chooseByKeyboard(page, unit, enUnits.label.standard_cubic_metres);
  }
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1000');
  await page.locator('#input-gcv').fill('9400');
  reads.now = 'on';
  await leaveAndReturn(page, 'en');
  const asked = page.getByTestId('gas-confirmation');
  await expect(asked).toContainText('9,400 kcal/Sm³');
  await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeDisabled();
  expect(writes).toEqual([]);

  await chooseByKeyboard(page, unit, entry.inputs.gas.units.corrected_cubic_metres);
  await expect(page.locator('#input-gcv')).toHaveValue(/^9,?400$/);
  const answer = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records'));
  await page.getByRole('button', { name: entry.saveDraft, exact: true }).click();
  const made = await answer;
  created.push(((await made.json()) as { id: string }).id);
  expect(made.request().postDataJSON()).toMatchObject({ activityUnit: 'corrected_cubic_metres', activityValue: 1000, parameters: { billedGcvKcalPerSm3: 9400 } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a unit changed in the new form is a choice, and the former rule read again asks nothing', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 typed choice';
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), METER);
  const reads = await ruleReads(page, 'lost');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  await page.locator('#input-gcv').fill('9400');
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  const asked = page.getByTestId('gas-confirmation');

  reads.now = 'off';
  await leaveAndReturn(page, 'en');
  await expect(page.locator('#input-gcv')).toHaveValue(/^9,?400$/);
  await expect(asked).toHaveCount(0);
  await expect(save).toBeEnabled();

  // m³ with a billed value reads in one way: nothing is asked, and the choice after it is the author's.
  reads.now = 'on';
  await leaveAndReturn(page, 'en');
  await expect(page.locator('#input-index-first')).toBeVisible();
  await expect(page.locator('#input-gcv')).toHaveValue(/^9,?400$/);
  await expect(asked).toHaveCount(0);
  await chooseByKeyboard(page, page.getByRole('combobox', { name: entry.unit, exact: true }), entry.inputs.gas.units.standard_cubic_metres);
  await expect(asked).toHaveCount(0);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1232');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'standard_cubic_metres', activityValue: 1232, parameters: null });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a factor that cannot be read stays as typed when the form or the site changes, and is never saved as its first keys', async ({ page, request }) => {
  const entry = enDataEntry;
  const [here, abroad] = ['E2E gas v31 factor here', 'E2E gas v31 factor abroad'];
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, here), METER);
  await makeSite(request, abroad, 'UK');
  const reads = await ruleReads(page, 'lost');
  const writes = writesOf(page);
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, here);
  const factor = page.locator('#input-volume-correction');
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await factor.clear();
  await factor.pressSequentially('1.o25');
  await expect(save).toBeDisabled();
  reads.now = 'on';
  await leaveAndReturn(page, 'en');
  await expect(page.locator('#input-index-first')).toBeVisible();
  await expect(factor).toHaveValue('1.o25');
  await expect(save).toBeDisabled();
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  await expect(factor).toHaveCount(0);
  await pickByFieldLabel(page, entry.location, `${here} (TR)`);
  await expect(factor).toHaveValue('1.o25');
  await expect(save).toBeDisabled();
  expect(writes).toEqual([]);
  await factor.fill('1.025');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ parameters: { volumeCorrectionFactor: 1.025 } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the former form asks by what it holds in the end: nothing once cleared, again after a unit or a value changed there', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 typed again';
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), {
    ...METER, parameters: { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: BILLED_GCV },
  });
  const reads = await ruleReads(page, 'off');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const gcv = page.locator('#input-gcv');
  const asked = page.getByTestId('gas-confirmation');
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  const read = async (rule: 'on' | 'off') => {
    reads.now = rule;
    await leaveAndReturn(page, 'en');
  };
  await expect(gcv).toHaveValue(/^9,?400$/);
  // The unit alone changed, in the form that still shows the value on Sm³.
  await chooseByKeyboard(page, unit, enUnits.label.standard_cubic_metres);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1200');
  await read('on');
  await expect(asked).toContainText('9,400 kcal/Sm³');
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
  await expect(asked).toContainText(entry.inputs.gas.confirmTyped.chosen);

  // Another value typed after the answer is another question.
  await read('off');
  await gcv.fill('9300');
  await read('on');
  await expect(asked).toContainText('9,300 kcal/Sm³');
  await expect(unit).toHaveText(entry.inputs.gas.chooseUnit);

  await read('off');
  await gcv.clear();
  await read('on');
  await expect(asked).toHaveCount(0);
  await expect(unit).toHaveText(entry.inputs.gas.units.standard_cubic_metres);
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'standard_cubic_metres', activityValue: 1200, parameters: null });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a save from the former form ends an earlier answer, and an answer saved leaves nothing behind', async ({ page, request }) => {
  const entry = enDataEntry;
  const [siteName, abroad] = ['E2E gas v31 typed saved', 'E2E gas v31 typed saved UK'];
  await cleanupE2ELocations(request);
  await makeSite(request, abroad, 'UK');
  const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
  const reads = await ruleReads(page, 'off');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  // Another site and back reads the rule again and, unlike another year, keeps a record open once it is saved.
  const read = async (rule: 'on' | 'off') => {
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    reads.now = rule;
    await pickByFieldLabel(page, entry.location, `${siteName} (TR)`);
  };
  const asked = page.getByTestId('gas-confirmation');
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await page.locator('#input-gcv').fill('9400');
  await read('on');
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
  await expect(asked).toContainText(entry.inputs.gas.confirmTyped.chosen);

  // The capability is off again: an API without it takes the former shape.
  await read('off');
  await expect(page.locator('#input-gcv')).toHaveValue(/^9,?400$/);
  await page.route(`**/activity-records/${id}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const { parameters } = route.request().postDataJSON() as { parameters: object };
    const stored = await route.fetch({ method: 'GET' });
    return route.fulfill({ response: stored, json: { ...((await stored.json()) as object), parameters } });
  });
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ parameters: { billedGcvKcalPerSm3: 9400 } });
  await page.unroute(`**/activity-records/${id}`);
  await read('on');
  await expect(asked).toContainText('9,400 kcal/Sm³');
  await expect(unit).toHaveText(entry.inputs.gas.chooseUnit);
  await expect(save).toBeDisabled();

  await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ parameters: null });
  await expect(asked).toHaveCount(0);
  await read('off');
  await expect(page.locator('#input-gcv')).toHaveValue('');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a new entry begun from an open record is asked about its own values', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 typed moved';
  await cleanupE2ELocations(request);
  await declareTestCategories(request, SUB.logistics, E2E_YEAR - 1, ['Natural Gas']);
  const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
  await storeFormerGasShape(id, 'standard_cubic_metres', { billedGcvKcalPerSm3: BILLED_GCV });
  const reads = await ruleReads(page, 'off');
  const writes = writesOf(page);
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName, 'en', 'open');
  await expect(page.locator('#input-gcv')).toHaveValue(/^9,?400$/);
  await pickByFieldLabel(page, entry.periodValue, enPeriods.values.Q2);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('500');
  reads.now = 'on';
  await leaveAndReturn(page, 'en');
  const asked = page.getByTestId('gas-confirmation');
  await expect(asked).toContainText(entry.inputs.gas.confirmTyped.title);
  await expect(asked).toContainText('Entered: 500 Sm³');
  await expect(asked).toContainText('9,400 kcal/Sm³');
  await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeDisabled();
  expect(writes).toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a new entry begun after a unit chosen in the new form is asked nothing', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 typed onward';
  await cleanupE2ELocations(request);
  await draftAt(request, await makeSite(request, siteName), {
    ...METER, parameters: { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: BILLED_GCV },
  });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName, 'en', 'open');
  await expect(page.locator('#input-gcv')).toHaveValue(/^9,?400$/);
  await chooseByKeyboard(page, page.getByRole('combobox', { name: entry.unit, exact: true }), entry.inputs.gas.units.standard_cubic_metres);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1232');
  await pickByFieldLabel(page, entry.periodValue, enPeriods.values.Q2);
  await expect(page.getByText(entry.nowEnteringNew, { exact: true })).toBeVisible();
  await expect(page.getByTestId('gas-confirmation')).toHaveCount(0);
  const answer = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records'));
  await page.getByRole('button', { name: entry.saveDraft, exact: true }).click();
  const made = await answer;
  created.push(((await made.json()) as { id: string }).id);
  expect(made.request().postDataJSON()).toMatchObject({ activityUnit: 'standard_cubic_metres', activityValue: 1232, parameters: null });
});

test('a save sent from the former form keeps its value for the unit chosen while it was on its way', async ({ page, request }) => {
  const entry = enDataEntry;
  const [siteName, abroad] = ['E2E gas v31 typed late', 'E2E gas v31 typed late UK'];
  await cleanupE2ELocations(request);
  await makeSite(request, abroad, 'UK');
  const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
  const reads = await ruleReads(page, 'off');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  await page.locator('#input-gcv').fill('9400');
  let release: (() => void) | null = null;
  await page.route(`**/activity-records/${id}`, async (route) => {
    if (route.request().method() !== 'PATCH' || release !== null) return route.continue();
    const { parameters } = route.request().postDataJSON() as { parameters: object };
    const stored = await route.fetch({ method: 'GET' });
    await new Promise<void>((resolve) => (release = resolve));
    return route.fulfill({ response: stored, json: { ...((await stored.json()) as object), parameters } });
  });
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await save.click();
  await expect.poll(() => release !== null).toBe(true);
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  reads.now = 'on';
  await pickByFieldLabel(page, entry.location, `${siteName} (TR)`);
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  await expect(page.getByTestId('gas-confirmation')).toContainText('9,400 kcal/Sm³');
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
  release!();
  await expect(save).toHaveText(entry.saveDraft);
  await expect(save).toBeEnabled();
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.corrected_cubic_metres);
  await expect(page.locator('#input-gcv')).toHaveValue(/^9,?400$/);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1000');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'corrected_cubic_metres', parameters: { billedGcvKcalPerSm3: 9400 } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a value typed in the former form while a save of the new one was on its way is what the next save sends', async ({ page, request }) => {
  const entry = enDataEntry;
  const [siteName, abroad] = ['E2E gas v31 typed back', 'E2E gas v31 typed back UK'];
  await cleanupE2ELocations(request);
  await makeSite(request, abroad, 'UK');
  const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
  const reads = await ruleReads(page, 'on');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  await expect(page.locator('#input-ncv')).toHaveAttribute('readonly', '');
  let release: (() => void) | null = null;
  await page.route(`**/activity-records/${id}`, async (route) => {
    if (route.request().method() !== 'PATCH' || release !== null) return route.continue();
    const response = await route.fetch();
    await new Promise<void>((resolve) => (release = resolve));
    await route.fulfill({ response });
  });
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1100');
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await save.click();
  await expect.poll(() => release !== null).toBe(true);
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  reads.now = 'off';
  await pickByFieldLabel(page, entry.location, `${siteName} (TR)`);
  const gcv = page.locator('#input-gcv');
  await gcv.fill('9300');
  release!();
  await expect(save).toHaveText(entry.saveDraft);
  await expect(save).toBeEnabled();
  await expect(gcv).toHaveValue(/^9,?300$/);
  const sent = page.waitForRequest((r) => r.method() === 'PATCH');
  await save.click();
  expect((await sent).postDataJSON()).toMatchObject({ activityUnit: 'standard_cubic_metres', activityValue: 1100, parameters: { billedGcvKcalPerSm3: 9300 } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/**
 * Holds the answer to the first save of a record until `release`; the API has
 * stored it by then. `former` answers as an API without the rule, which stores
 * a former entry that this one refuses.
 */
async function heldSave(page: Page, id: string, { former = false } = {}) {
  let answer = () => {};
  const released = new Promise<void>((resolve) => (answer = resolve));
  const held = { sent: null as Record<string, unknown> | null, release: () => answer() };
  await page.route(`**/activity-records/${id}`, async (route) => {
    if (route.request().method() !== 'PATCH' || held.sent !== null) return route.continue();
    held.sent = route.request().postDataJSON() as Record<string, unknown>;
    const response = await route.fetch(former ? { method: 'GET' } : {});
    await released;
    const { parameters } = held.sent;
    await route.fulfill(former ? { response, json: { ...((await response.json()) as object), parameters } } : { response });
  });
  return held;
}

// The two orders of one save's answer and the author's next edits end alike (F19).
for (const by of ['saveDraft', 'submit'] as const) {
  for (const order of ['after', 'before'] as const) {
    test(`the answer to a save that arrives ${order} the next edits takes none of them out, by ${by}`, async ({ page, request }) => {
      const entry = enDataEntry;
      const siteName = `E2E gas v31 late ${order} ${by}`;
      await cleanupE2ELocations(request);
      const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
      await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
      await openStored(page, siteName);
      const held = await heldSave(page, id);
      const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
      const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
      await expect(save).toBeEnabled();
      // Without a file the submission stops after its save.
      await page.getByRole('button', { name: entry[by], exact: true }).click();
      await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'standard_cubic_metres', parameters: null });
      const answered = async () => {
        held.release();
        // The buttons have their names back once the answer is in.
        await expect(save).toBeVisible();
        await expect(page.getByRole('button', { name: entry.submit, exact: true })).toBeVisible();
      };
      if (order === 'before') await answered();
      await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
      await page.locator('#input-index-first').fill('0');
      await page.locator('#input-index-last').fill('300');
      await page.locator('#input-gcv').fill('9300');
      await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
      if (order === 'after') await answered();
      await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
      await expect(page.locator('#input-index-first')).toHaveValue('0');
      await page.locator('#input-volume-correction').fill('1.2');
      await page.getByPlaceholder(entry.activityValuePlaceholder).fill('200');
      const sent = page.waitForRequest((r) => r.method() === 'PATCH');
      await save.click();
      expect((await sent).postDataJSON()).toMatchObject({
        activityUnit: 'cubic_metres', activityValue: 200,
        parameters: { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9300, meterIndexFirst: 0, meterIndexLast: 300 },
      });
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
  }
}

for (const order of ['after', 'before'] as const) {
  test(`a text corrected during a save, answered ${order} it, is an edit, also to the number read before`, async ({ page, request }) => {
    const entry = enDataEntry;
    const siteName = `E2E gas v31 late corrected ${order}`;
    await cleanupE2ELocations(request);
    const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName);
    const held = await heldSave(page, id);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    const [gcv, last] = [page.locator('#input-gcv'), page.locator('#input-index-last')];
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
    for (const field of [gcv, last]) {
      await field.fill('9400');
      await field.fill('9400x');
    }
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
    await value.fill('1000');
    await save.click();
    await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'standard_cubic_metres', parameters: null });
    if (order === 'before') {
      held.release();
      await expect(save).toBeVisible();
    }
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
    for (const field of [gcv, last]) {
      await expect(field).toHaveValue('9400x');
      await field.fill('9400');
    }
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
    if (order === 'after') {
      held.release();
      await expect(save).toBeVisible();
    }
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
    await page.locator('#input-index-first').fill('0');
    await page.locator('#input-volume-correction').fill('1.2');
    await value.fill('200');
    expect(await saveOpenRecord(page, 'en', id)).toMatchObject({
      activityUnit: 'cubic_metres', activityValue: 200,
      parameters: { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9400, meterIndexFirst: 0, meterIndexLast: 9400 },
    });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test(`the basis a save sent is the one its unit brings back, answered ${order} the unit went and came`, async ({ page, request }) => {
    const entry = enDataEntry;
    const siteName = `E2E gas v31 late basis ${order}`;
    await cleanupE2ELocations(request);
    const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'kWh', parameters: { cvBasis: 'net' } });
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName);
    const held = await heldSave(page, id);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    await page.getByTestId('gas-energy-basis').getByRole('radio').and(page.locator('[value="gross"]')).click();
    await save.click();
    await expect.poll(() => held.sent).toMatchObject({ parameters: { cvBasis: 'gross' } });
    if (order === 'before') {
      held.release();
      await expect(save).toBeVisible();
    }
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
    await chooseByKeyboard(page, unit, enUnits.label.kWh);
    if (order === 'after') {
      held.release();
      await expect(save).toBeVisible();
    }
    await page.getByPlaceholder(entry.activityValuePlaceholder).fill('900');
    expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'kWh', activityValue: 900, parameters: { cvBasis: 'gross' } });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  // Typed before the answer, the figure stood beside the record's former basis.
  if (order === 'after') test('a quantity typed beside a basis that the answer changes is asked for again', async ({ page, request }) => {
    const entry = enDataEntry;
    const siteName = 'E2E gas v31 late typed basis';
    await cleanupE2ELocations(request);
    const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'kWh', parameters: { cvBasis: 'net' } });
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName);
    const held = await heldSave(page, id);
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    await page.getByTestId('gas-energy-basis').getByRole('radio').and(page.locator('[value="gross"]')).click();
    await save.click();
    await expect.poll(() => held.sent).toMatchObject({ parameters: { cvBasis: 'gross' } });
    await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
    await chooseByKeyboard(page, unit, enUnits.label.kWh);
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    await value.fill('500');
    held.release();
    await expect(page.getByText(entry.inputs.basisAfterSave)).toBeVisible();
    await expect(value).toHaveValue('');
    await expect(save).toBeDisabled();
    await page.getByPlaceholder(entry.activityValuePlaceholder).fill('900');
    expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'kWh', activityValue: 900, parameters: { cvBasis: 'gross' } });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

const METER_READ = { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9400, meterIndexFirst: 0, meterIndexLast: 1000 } as const;

/** Replaces a field's text in one step, as a paste does: nothing blank or refused is ever in it. */
async function pasteOver(page: Page, field: Locator, text: string): Promise<void> {
  await field.selectText();
  await page.keyboard.insertText(text);
}

// What counts is that the author entered the field again, not that its number is another one (F19).
for (const { locale, by, gcvText, lastText } of [
  { locale: 'en', by: 'saveDraft', gcvText: '9400.00', lastText: '1000.0' },
  { locale: 'en', by: 'submit', gcvText: '9400.00', lastText: '1000.0' },
  { locale: 'tr', by: 'saveDraft', gcvText: '9.400,00', lastText: '1.000,0' },
  { locale: 'tr', by: 'submit', gcvText: '9.400,00', lastText: '1.000,0' },
  // The very text the field shows already.
  { locale: 'en', by: 'saveDraft', gcvText: '9400', lastText: '1000' },
] as const) {
  for (const order of ['after', 'before'] as const) {
    test(`the same number entered anew, as ${gcvText}, is an edit to a save answered ${order} it (${locale}, ${by})`, async ({ page, request }) => {
      const { entry } = COPY[locale];
      const siteName = `E2E gas v31 anew ${gcvText} ${order} ${by}`;
      await cleanupE2ELocations(request);
      const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METER_READ });
      await setLanguage(ENTRY_EMAIL, locale);
      try {
        await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
        await openStored(page, siteName, locale);
        const held = await heldSave(page, id);
        const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
        const value = page.getByPlaceholder(entry.activityValuePlaceholder);
        const [gcv, first, last] = ['#input-gcv', '#input-index-first', '#input-index-last'].map((field) => page.locator(field));
        const answered = async () => {
          held.release();
          for (const name of [entry.saveDraft, entry.submit]) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
        };
        await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
        await value.fill('1100');
        await page.getByRole('button', { name: entry[by], exact: true }).click();
        await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'standard_cubic_metres', activityValue: 1100, parameters: null });
        if (order === 'before') await answered();
        await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
        if (order === 'after') await expect(gcv).toHaveValue('9400');
        await pasteOver(page, gcv, gcvText);
        await pasteOver(page, last, lastText);
        await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
        if (order === 'after') await answered();
        await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
        // The first index was not touched: it went with the save.
        await expect(first).toHaveValue('');
        await value.fill('900');
        const sent = await saveOpenRecord(page, locale, id);
        expect(sent).toMatchObject({ activityUnit: 'cubic_metres', activityValue: 900 });
        expect(sent.parameters).toEqual({ volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9400, meterIndexLast: 1000 });
      } finally {
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await setLanguage(ENTRY_EMAIL, 'en');
      }
    });
  }
}

test('fields that are only looked at during a save, in another language too, go with it', async ({ page, request }) => {
  const siteName = 'E2E gas v31 looked at';
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METER_READ });
  try {
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName);
    const held = await heldSave(page, id);
    const unitIn = (locale: Locale) => page.getByRole('combobox', { name: COPY[locale].entry.unit, exact: true });
    await chooseByKeyboard(page, unitIn('en'), enDataEntry.inputs.gas.units.standard_cubic_metres);
    await page.getByPlaceholder(enDataEntry.activityValuePlaceholder).fill('1100');
    await page.getByRole('button', { name: enDataEntry.saveDraft, exact: true }).click();
    await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'standard_cubic_metres', parameters: null });
    await chooseByKeyboard(page, unitIn('en'), enDataEntry.inputs.gas.units.cubic_metres);
    const fields = ['#input-index-first', '#input-index-last', '#input-volume-correction', '#input-gcv'].map((field) => page.locator(field));
    for (const field of fields) {
      await field.focus();
      await page.keyboard.press('End');
      await page.keyboard.press('Tab');
    }
    await page.getByRole('button', { name: enNav.languages.tr }).click();
    await expect(unitIn('tr')).toBeVisible();
    await chooseByKeyboard(page, unitIn('tr'), trDataEntry.inputs.gas.units.standard_cubic_metres);
    held.release();
    await expect(page.getByRole('button', { name: trDataEntry.saveDraft, exact: true })).toBeVisible();
    await chooseByKeyboard(page, unitIn('tr'), trDataEntry.inputs.gas.units.cubic_metres);
    for (const field of ['#input-index-first', '#input-index-last', '#input-gcv']) await expect(page.locator(field)).toHaveValue('');
    await page.getByPlaceholder(trDataEntry.activityValuePlaceholder).fill('900');
    const sent = await saveOpenRecord(page, 'tr', id);
    expect(sent).toMatchObject({ activityUnit: 'cubic_metres', activityValue: 900 });
    expect(sent.parameters).toEqual({ volumeCorrectionFactor: FACTOR });
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await setLanguage(ENTRY_EMAIL, 'en');
  }
});

for (const order of ['after', 'before'] as const) {
  test(`a refused text that another language can read during a save, answered ${order} it, is a new value`, async ({ page, request }) => {
    const siteName = `E2E gas v31 read anew ${order}`;
    await cleanupE2ELocations(request);
    const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METER_READ });
    try {
      await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
      await openStored(page, siteName);
      const held = await heldSave(page, id);
      const unitIn = (locale: Locale) => page.getByRole('combobox', { name: COPY[locale].entry.unit, exact: true });
      const saveIn = (locale: Locale) => page.getByRole('button', { name: COPY[locale].entry.saveDraft, exact: true });
      const gcv = page.locator('#input-gcv');
      await gcv.fill('9.155,5');
      await expect(saveIn('en')).toBeDisabled();
      await chooseByKeyboard(page, unitIn('en'), enDataEntry.inputs.gas.units.standard_cubic_metres);
      await page.getByPlaceholder(enDataEntry.activityValuePlaceholder).fill('1100');
      await saveIn('en').click();
      await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'standard_cubic_metres', parameters: null });
      if (order === 'before') {
        held.release();
        await expect(saveIn('en')).toBeVisible();
      }
      await chooseByKeyboard(page, unitIn('en'), enDataEntry.inputs.gas.units.cubic_metres);
      await expect(gcv).toHaveValue('9.155,5');
      await page.getByRole('button', { name: enNav.languages.tr }).click();
      await chooseByKeyboard(page, unitIn('tr'), trDataEntry.inputs.gas.units.standard_cubic_metres);
      if (order === 'after') {
        held.release();
        await expect(saveIn('tr')).toBeVisible();
      }
      await chooseByKeyboard(page, unitIn('tr'), trDataEntry.inputs.gas.units.cubic_metres);
      await page.getByPlaceholder(trDataEntry.activityValuePlaceholder).fill('900');
      const sent = await saveOpenRecord(page, 'tr', id);
      expect(sent).toMatchObject({ activityUnit: 'cubic_metres', activityValue: 900 });
      expect(sent.parameters).toEqual({ volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9155.5 });
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await setLanguage(ENTRY_EMAIL, 'en');
    }
  });

  test(`a reading date entered anew during a save, answered ${order} it, is an edit, and one only looked at is not`, async ({ page, request }) => {
    const entry = enDataEntry;
    const [here, abroad] = [`E2E gas v31 dates here ${order}`, `E2E gas v31 dates abroad ${order}`];
    await cleanupE2ELocations(request);
    await makeSite(request, here);
    await makeSite(request, abroad, 'UK');
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openForm(page, 'en', here, 'Q3');
    await page.locator('#input-volume-correction').fill('1.2');
    await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1000');
    const [first, last] = [page.locator('#input-reading-date-first'), page.locator('#input-reading-date-last')];
    if (!(await first.isVisible())) await page.getByRole('button', { name: entry.context.title }).click();
    await first.fill('2026-07-01');
    await last.fill('2026-09-30');
    // Only a new entry may leave Türkiye with its dates still in the form.
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    let sent: Record<string, unknown> | null = null;
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/activity-records', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      created.push(((await response.json()) as { id: string }).id);
      sent = route.request().postDataJSON() as Record<string, unknown>;
      await released;
      await route.fulfill({ response });
    });
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    await save.click();
    await expect.poll(() => sent).toMatchObject({ activityValue: 1000 });
    expect(JSON.stringify(sent)).not.toContain('readingDate');
    const answered = async () => {
      release();
      await expect(save).toBeVisible();
    };
    if (order === 'before') await answered();
    await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    await first.focus();
    await page.keyboard.press('Shift+Tab');
    await last.fill('2026-09-30');
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    if (order === 'after') await answered();
    await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    await expect(first).toHaveValue('');
    await expect(last).toHaveValue('2026-09-30');
    expect((await saveOpenRecord(page, 'en', created.at(-1)!)).parameters).toEqual({ volumeCorrectionFactor: FACTOR, readingDateLast: '2026-09-30' });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

test('a unit chosen while the former rule hides its form is asked about too', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 hidden unit';
  const units = entry.inputs.gas.units;
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
  const reads = await ruleReads(page, 'on');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const gcv = page.locator('#input-gcv');
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  await chooseByKeyboard(page, unit, units.corrected_cubic_metres);
  await gcv.fill('9100.5');
  reads.now = 'off';
  await leaveAndReturn(page, 'en');
  await expect(gcv).toHaveCount(0);
  await chooseByKeyboard(page, unit, enUnits.label.standard_cubic_metres);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('500');
  await expect(gcv).toHaveValue(/^9,?100\.5$/);
  reads.now = 'on';
  await leaveAndReturn(page, 'en');
  const question = page.getByTestId('gas-confirmation');
  await expect(question).toContainText('9,100.5 kcal/Sm³');
  await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeDisabled();
  await chooseByKeyboard(page, unit, units.corrected_cubic_metres);
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'corrected_cubic_metres', activityValue: 500, parameters: { billedGcvKcalPerSm3: 9100.5 } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// A calorific value beside an Sm³ quantity that the former form showed together: v3.1 has no field for it.
for (const from of ['a unit chosen abroad', 'a quantity typed under the former rule'] as const) {
  test(`${from} brings the question about a calorific value the next rule hides`, async ({ page, request }) => {
    const entry = enDataEntry;
    const units = entry.inputs.gas.units;
    const byUnit = from === 'a unit chosen abroad';
    const [here, abroad] = [`E2E gas v31 hidden ${byUnit ? 'unit' : 'quantity'}`, 'E2E gas v31 hidden UK'];
    await cleanupE2ELocations(request);
    await makeSite(request, abroad, 'UK');
    const id = await draftAt(request, await makeSite(request, here), { activityValue: 1000, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9400 } });
    const reads = await ruleReads(page, byUnit ? 'off' : 'on');
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, here);
    const gcv = page.locator('#input-gcv');
    await expect(gcv).toHaveValue('9400');
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    if (byUnit) await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await unit.click();
    await page.getByRole('option', { name: /Sm³/ }).filter({ hasNotText: 'std m³' }).first().click();
    if (byUnit) {
      await value.fill('500');
      await pickByFieldLabel(page, entry.location, `${here} (TR)`);
    } else {
      await expect(gcv).toHaveCount(0);
      reads.now = 'off';
      await leaveAndReturn(page, 'en');
    }
    await expect(gcv).toHaveValue('9400');
    if (!byUnit) await value.fill('500');
    reads.now = 'on';
    await leaveAndReturn(page, 'en');
    await expect(page.getByTestId('gas-confirmation')).toContainText('9,400 kcal/Sm³');
    await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeDisabled();
    await chooseByKeyboard(page, unit, units.corrected_cubic_metres);
    expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'corrected_cubic_metres', activityValue: 500, parameters: { billedGcvKcalPerSm3: 9400 } });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

test('a unit chosen before any rule was read asks nothing more under v3.1', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 early unit';
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9400 } });
  const reads = await ruleReads(page, 'held');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  await unit.click();
  await page.getByRole('option', { name: /Sm³/ }).filter({ hasNotText: 'std m³' }).first().click();
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('500');
  reads.now = 'on';
  reads.free();
  await expect(page.locator('#input-ncv')).toHaveAttribute('readonly', '');
  await expect(page.getByTestId('gas-confirmation')).toHaveCount(0);
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'standard_cubic_metres', activityValue: 500, parameters: null });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// Neither author entered anything that v3.1 reads in two ways.
for (const known of ['the former rule, not read for this record', 'v3.1, after a quantity typed under the former one'] as const) {
  test(`a unit chosen abroad holds nothing under ${known}`, async ({ page, request }) => {
    const entry = enDataEntry;
    const former = known.startsWith('the former rule');
    const [other, here, abroad] = ['E2E gas v31 free other', 'E2E gas v31 free here', 'E2E gas v31 free UK'];
    await cleanupE2ELocations(request);
    await makeSite(request, abroad, 'UK');
    if (former) await draftAt(request, await makeSite(request, other), METER);
    await draftAt(request, await makeSite(request, here), { ...METER, parameters: { volumeCorrectionFactor: FACTOR, ...(former ? { billedGcvKcalPerSm3: 9400 } : {}) } });
    const reads = await ruleReads(page, 'off');
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, former ? other : here);
    await expect(page.locator('#input-ncv')).toBeEditable();
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    if (former) {
      reads.now = 'lost';
      await storedRecord(page, here, 'en', 'edit').click();
      await expect(page.locator('#input-gcv')).toHaveValue('9400');
      await value.fill('700');
    } else {
      await value.fill('900');
      reads.now = 'on';
      await leaveAndReturn(page, 'en');
      await page.locator('#input-gcv').fill('9400');
    }
    await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
    await page.getByRole('combobox', { name: entry.unit, exact: true }).click();
    await page.getByRole('option', { name: /Sm³/ }).first().click();
    await value.fill('500');
    for (const line of ['gas-move-unconfirmed', 'gas-move-refused', 'gas-confirmation']) await expect(page.getByTestId(line)).toHaveCount(0);
    await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeEnabled();
    if (!former) {
      await pickByFieldLabel(page, entry.location, `${here} (TR)`);
      await expect(page.locator('#input-ncv')).toHaveAttribute('readonly', '');
      await expect(page.getByTestId('gas-confirmation')).toHaveCount(0);
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

test('a value entered anew in the former form asks again, a look at it does not', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 asked anew';
  const units = entry.inputs.gas.units;
  const [ASKED, ANSWERED] = [entry.inputs.gas.confirmTyped.choose, entry.inputs.gas.confirmTyped.chosen].map((text) => text.split('.')[0]);
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
  const reads = await ruleReads(page, 'off');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const gcv = page.locator('#input-gcv');
  const question = page.getByTestId('gas-confirmation');
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  const ruleRead = async (rule: 'on' | 'off') => {
    reads.now = rule;
    await leaveAndReturn(page, 'en');
  };
  await gcv.fill('9400');
  await ruleRead('on');
  await expect(question).toContainText(ASKED);
  await chooseByKeyboard(page, unit, units.standard_cubic_metres);
  await expect(question).toContainText(ANSWERED);
  await ruleRead('off');
  await gcv.focus();
  await page.keyboard.press('Tab');
  await ruleRead('on');
  await expect(question).toContainText(ANSWERED);
  await ruleRead('off');
  await pasteOver(page, gcv, '9400.00');
  await ruleRead('on');
  await expect(question).toContainText('9,400 kcal/Sm³');
  await expect(question).toContainText(ASKED);
  await expect(page.getByRole('button', { name: entry.saveDraft, exact: true })).toBeDisabled();
  await chooseByKeyboard(page, unit, units.corrected_cubic_metres);
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'corrected_cubic_metres', activityValue: 1000, parameters: { billedGcvKcalPerSm3: 9400 } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// The quantity is entered too when its own text is put in again (F22): a paste or a retype in one step.
for (const locale of ['en', 'tr'] as const) {
  for (const by of ['saveDraft', 'submit'] as const) {
    test(`a quantity from the indexes that is entered anew as it stands stays when they move (${locale}, ${by})`, async ({ page, request }) => {
      const { entry } = COPY[locale];
      const siteName = `E2E gas v31 own quantity ${by}`;
      await cleanupE2ELocations(request);
      const id = await draftAt(request, await makeSite(request, siteName), METER);
      await setLanguage(ENTRY_EMAIL, locale);
      try {
        await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
        await openStored(page, siteName, locale);
        const value = page.getByPlaceholder(entry.activityValuePlaceholder);
        const last = page.locator('#input-index-last');
        await value.fill('');
        await page.locator('#input-index-first').fill('100');
        await last.fill('300');
        await expect(value).toHaveValue('200');
        await pasteOver(page, value, '200');
        await last.fill('400');
        await page.keyboard.press('Tab');
        const sent = page.waitForRequest((r) => r.method() === 'PATCH' && new URL(r.url()).pathname.endsWith(`/activity-records/${id}`));
        await page.getByRole('button', { name: entry[by], exact: true }).click();
        expect((await sent).postDataJSON()).toMatchObject({
          activityUnit: 'cubic_metres', activityValue: 200, parameters: { volumeCorrectionFactor: FACTOR, meterIndexFirst: 100, meterIndexLast: 400 },
        });
        await expect(value).toHaveValue('200');
        // The difference is offered, and once taken the quantity follows the indexes again.
        await page.getByTestId('meter-index-line').getByRole('button', { name: entry.inputs.gas.useDifference, exact: true }).click();
        await expect(value).toHaveValue('300');
        await last.fill('500');
        await expect(value).toHaveValue('400');
        expect(await saveOpenRecord(page, locale, id)).toMatchObject({ activityValue: 400, parameters: { meterIndexLast: 500 } });
      } finally {
        await setLanguage(ENTRY_EMAIL, 'en');
      }
    });

    test(`a quantity entered anew as it stands beside a former calorific value is asked about (${locale}, ${by})`, async ({ page, request }) => {
      const { entry } = COPY[locale];
      const units = entry.inputs.gas.units;
      const siteName = `E2E gas v31 same quantity ${by}`;
      await cleanupE2ELocations(request);
      const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'cubic_metres', parameters: { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9400 } });
      const reads = await ruleReads(page, 'on');
      await setLanguage(ENTRY_EMAIL, locale);
      try {
        await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
        await openStored(page, siteName, locale);
        const writes: unknown[] = [];
        page.on('request', (r) => {
          if (r.method() === 'PATCH' && r.url().includes(`/activity-records/${id}`)) writes.push(r.postDataJSON());
        });
        const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
        const value = page.getByPlaceholder(entry.activityValuePlaceholder);
        await chooseByKeyboard(page, unit, units.standard_cubic_metres);
        await value.fill('500');
        reads.now = 'off';
        await leaveAndReturn(page, locale);
        await expect(page.locator('#input-gcv')).toHaveValue('9400');
        await pasteOver(page, value, '500');
        reads.now = 'on';
        await leaveAndReturn(page, locale);
        await expect(page.getByTestId('gas-confirmation')).toContainText(`${locale === 'tr' ? '9.400' : '9,400'} kcal/Sm³`);
        for (const name of [entry.saveDraft, entry.submit]) await expect(page.getByRole('button', { name, exact: true })).toBeDisabled();
        expect(writes).toEqual([]);
        await chooseByKeyboard(page, unit, units.corrected_cubic_metres);
        await page.getByRole('button', { name: entry[by], exact: true }).click();
        await expect.poll(() => writes.length).toBe(1);
        expect(writes[0]).toMatchObject({ activityUnit: 'corrected_cubic_metres', activityValue: 500, parameters: { billedGcvKcalPerSm3: 9400 } });
      } finally {
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await setLanguage(ENTRY_EMAIL, 'en');
      }
    });
  }
}

test('a quantity from the indexes that is only looked at, or left blank, follows them', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 followed quantity';
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), METER);
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const value = page.getByPlaceholder(entry.activityValuePlaceholder);
  const last = page.locator('#input-index-last');
  await value.fill('');
  await page.locator('#input-index-first').fill('100');
  await last.fill('300');
  await expect(value).toHaveValue('200');
  await value.focus();
  await page.keyboard.press('Tab');
  await last.fill('400');
  await expect(value).toHaveValue('300');
  await pasteOver(page, value, '301');
  await last.fill('500');
  await expect(value).toHaveValue('301');
  await value.fill('');
  await page.keyboard.press('Tab');
  await expect(value).toHaveValue('400');
  await last.fill('600');
  await expect(value).toHaveValue('500');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityValue: 500, parameters: { meterIndexFirst: 100, meterIndexLast: 600 } });
});

for (const how of ['only looked at beside a calorific value', 'entered anew in a unit with one reading'] as const) {
  test(`a quantity ${how} under the former rule asks nothing new`, async ({ page, request }) => {
    const entry = enDataEntry;
    const units = entry.inputs.gas.units;
    const looked = how.startsWith('only');
    const siteName = `E2E gas v31 quiet quantity ${looked ? 'looked' : 'answered'}`;
    await cleanupE2ELocations(request);
    const parameters = { volumeCorrectionFactor: FACTOR, billedGcvKcalPerSm3: 9400 };
    const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'cubic_metres', parameters });
    if (!looked) await storeFormerGasShape(id, 'standard_cubic_metres', parameters);
    const reads = await ruleReads(page, 'on');
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName);
    const value = page.getByPlaceholder(entry.activityValuePlaceholder);
    const question = page.getByTestId('gas-confirmation');
    // The second record is asked about as it opens, and m³ is the answer that stands.
    if (!looked) await expect(question).toBeVisible();
    await chooseByKeyboard(page, page.getByRole('combobox', { name: entry.unit, exact: true }), looked ? units.standard_cubic_metres : units.cubic_metres);
    if (looked) await value.fill('500');
    reads.now = 'off';
    await leaveAndReturn(page, 'en');
    await expect(question).toHaveCount(0);
    await expect(page.locator('#input-gcv')).toHaveValue('9400');
    if (looked) {
      await value.focus();
      await page.keyboard.press('Tab');
    } else await pasteOver(page, value, '1000');
    reads.now = 'on';
    await leaveAndReturn(page, 'en');
    if (looked) {
      await expect(page.locator('#input-ncv')).toHaveAttribute('readonly', '');
      await expect(question).toHaveCount(0);
    } else await expect(question).toContainText(entry.inputs.gas.confirm.chosen.split('.')[0]);
    expect(await saveOpenRecord(page, 'en', id)).toMatchObject(looked
      ? { activityUnit: 'standard_cubic_metres', activityValue: 500, parameters: null }
      : { activityUnit: 'cubic_metres', activityValue: 1000, parameters });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

test('a save that fails leaves the basis of the record as stored', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 late failed basis';
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'kWh', parameters: { cvBasis: 'net' } });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  let fail: (() => void) | null = null;
  await page.route(`**/activity-records/${id}`, async (route) => {
    if (route.request().method() !== 'PATCH' || fail !== null) return route.continue();
    await new Promise<void>((resolve) => (fail = resolve));
    await route.abort();
  });
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  const value = page.getByPlaceholder(entry.activityValuePlaceholder);
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
  await value.fill('1000');
  await save.click();
  await expect.poll(() => fail !== null).toBe(true);
  await chooseByKeyboard(page, unit, enUnits.label.kWh);
  fail!();
  await expect(save).toBeVisible();
  await value.fill('900');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'kWh', activityValue: 900, parameters: { cvBasis: 'net' } });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a save still takes out what it did not store, though the unit went and came back meanwhile', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 late settled';
  await cleanupE2ELocations(request);
  const id = await draftAt(request, await makeSite(request, siteName), { activityValue: 1000, activityUnit: 'cubic_metres', parameters: METERED });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const held = await heldSave(page, id);
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1000');
  await save.click();
  await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'standard_cubic_metres' });
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
  await expect(page.locator('#input-index-first')).toHaveValue('10000');
  // One of the two is typed anew: that one stays, and only that one.
  await page.locator('#input-index-last').fill('12000');
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.standard_cubic_metres);
  held.release();
  await expect(save).toBeVisible();
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.cubic_metres);
  await expect(page.locator('#input-index-first')).toHaveValue('');
  await expect(page.locator('#input-index-last')).toHaveValue(/^12,?000$/);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('readings typed for a site in Türkiye while a save of the record abroad was on its way are kept', async ({ page, request }) => {
  const entry = enDataEntry;
  const [siteName, abroad] = ['E2E gas v31 late here', 'E2E gas v31 late abroad'];
  await cleanupE2ELocations(request);
  const site = await makeSite(request, siteName);
  const id = await draftAt(request, await makeSite(request, abroad, 'UK'), { activityValue: 1000, activityUnit: 'cubic_metres' });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, abroad);
  const held = await heldSave(page, id);
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'cubic_metres' });
  await pickByFieldLabel(page, entry.location, `${siteName} (TR)`);
  await page.locator('#input-index-first').fill('0');
  await page.locator('#input-index-last').fill('300');
  await page.locator('#input-volume-correction').fill('1.2');
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  held.release();
  await expect(page.getByTestId('gas-move-refused')).toBeVisible();
  await expect(save).toBeDisabled();
  await pickByFieldLabel(page, entry.location, `${siteName} (TR)`);
  await expect(page.locator('#input-index-last')).toHaveValue('300');
  expect(await saveOpenRecord(page, 'en', id)).toMatchObject({
    locationId: site, parameters: { volumeCorrectionFactor: FACTOR, meterIndexFirst: 0, meterIndexLast: 300 },
  });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// An answer given before a save from the former form is not one about what that save stored (F16).
for (const [name, by, path] of [
  ['by Save', 'saveDraft', 'stays'],
  ['by Submit', 'submit', 'stays'],
  ['through another category', 'saveDraft', 'category'],
  ['unless the unit is chosen anew', 'saveDraft', 'answers'],
] as const) {
  test(`a former-form save whose answer comes under v3.1 asks again about its value, ${name}`, async ({ page, request }) => {
    const entry = enDataEntry;
    const siteName = `E2E gas v31 older answer ${path} ${by}`;
    const units = entry.inputs.gas.units;
    const [ASKED, ANSWERED] = [entry.inputs.gas.confirm.choose, entry.inputs.gas.confirm.chosen].map((text) => text.split('.')[0]);
    await cleanupE2ELocations(request);
    if (path === 'category') await declareTestCategories(request, SUB.logistics, E2E_YEAR, ['Electricity']);
    const id = await draftAt(request, await makeSite(request, siteName), PLAIN);
    const reads = await ruleReads(page, 'off');
    await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
    await openStored(page, siteName);
    const gcv = page.locator('#input-gcv');
    const question = page.getByTestId('gas-confirmation');
    const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
    await gcv.fill('9400');
    reads.now = 'on';
    await leaveAndReturn(page, 'en');
    await expect(question).toContainText('9,400 kcal/Sm³');
    await expect(question).toContainText(ASKED);
    await chooseByKeyboard(page, unit, units.standard_cubic_metres);
    await expect(question).toContainText(ANSWERED);
    reads.now = 'off';
    await leaveAndReturn(page, 'en');
    await expect(gcv).toHaveValue(/^9,?400$/);
    const held = await heldSave(page, id, { former: true });
    const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
    await expect(save).toBeEnabled();
    await page.getByRole('button', { name: entry[by], exact: true }).click();
    await expect.poll(() => held.sent).toMatchObject({ activityUnit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3: 9400 } });
    if (path === 'category') {
      await pickByFieldLabel(page, entry.category, enCategories.Electricity);
      await pickByFieldLabel(page, entry.category, enCategories['Natural Gas']);
    }
    reads.now = 'on';
    await leaveAndReturn(page, 'en');
    await expect(gcv).toHaveCount(0);
    if (path === 'answers') await chooseByKeyboard(page, unit, units.corrected_cubic_metres);
    held.release();
    for (const name of [entry.saveDraft, entry.submit]) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
    if (path === 'answers') {
      await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1000');
      await expect(question).toContainText(ANSWERED);
      await expect(save).toBeEnabled();
    } else {
      await expect(question).toContainText('Stored: 1,000 Sm³ with a billed gross calorific value of 9,400 kcal/Sm³');
      await expect(question).toContainText(ASKED);
      await expect(save).toBeDisabled();
      const writes = writesOf(page);
      await chooseByKeyboard(page, unit, units.corrected_cubic_metres);
      expect(writes).toEqual([]);
    }
    expect(await saveOpenRecord(page, 'en', id)).toMatchObject({ activityUnit: 'corrected_cubic_metres', activityValue: 1000, parameters: { billedGcvKcalPerSm3: 9400 } });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

test('an index text that cannot be read holds only the form that shows it', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 typed index';
  await cleanupE2ELocations(request);
  await draftAt(request, await makeSite(request, siteName), METER);
  const reads = await ruleReads(page, 'on');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, siteName);
  const save = page.getByRole('button', { name: entry.saveDraft, exact: true });
  await page.locator('#input-index-first').pressSequentially('o100');
  await expect(save).toBeDisabled();
  reads.now = 'off';
  await leaveAndReturn(page, 'en');
  await expect(page.locator('#input-ncv')).toBeEditable();
  await expect(save).toBeEnabled();
  reads.now = 'on';
  await leaveAndReturn(page, 'en');
  await expect(page.locator('#input-index-first')).toHaveValue('o100');
  await expect(save).toBeDisabled();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a move abroad held by a lost read offers to read again, and the former rule lets it go', async ({ page, request }) => {
  const entry = enDataEntry;
  const [here, abroad] = ['E2E gas v31 lost here', 'E2E gas v31 lost abroad'];
  await cleanupE2ELocations(request);
  await draftAt(request, await makeSite(request, here), PLAIN);
  await makeSite(request, abroad, 'UK');
  const reads = await ruleReads(page, 'lost');
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openStored(page, here);
  await page.locator('#input-gcv').fill('9400');
  await pickByFieldLabel(page, entry.location, `${abroad} (UK)`);
  const held = page.getByTestId('gas-move-unconfirmed');
  const retry = page.getByRole('button', { name: entry.inputs.gas.ruleRetry, exact: true });
  await expect(held).toBeVisible();
  await retry.click();
  await expect(retry).toBeVisible();
  reads.now = 'off';
  await retry.click();
  await expect(held).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the former form stands while the API names no rule', async ({ page, request }) => {
  const siteName = 'E2E gas v31 former';
  await makeSite(request, siteName);
  await page.route('**/factors/parameters?**', async (route) => {
    const response = await route.fetch();
    const { naturalGas: _rule, ...former } = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: former });
  });
  await login(page, ENTRY_EMAIL, ENTRY_LOGIN);
  await openForm(page, 'en', siteName, 'Q2');
  const ncv = page.locator('#input-ncv');
  await expect(ncv).toBeEditable();
  await expect(page.locator('#input-index-first')).toHaveCount(0);
  await page.locator('#input-gcv').fill('9400');
  await expect(ncv).toBeDisabled();
  await page.getByRole('combobox', { name: enDataEntry.unit, exact: true }).click();
  await expect(page.getByRole('option', { name: enUnits.label.standard_cubic_metres, exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: enUnits.label.corrected_cubic_metres, exact: true })).toHaveCount(0);
});

test('the location stays after a draft and a submission, not after a change of company or once it is closed', async ({ page, request }) => {
  const entry = enDataEntry;
  const siteName = 'E2E gas v31 closing';
  const site = await makeSite(request, siteName);
  // Both companies in reach: an administrator enters here.
  await login(page, ADMIN_EMAIL);
  await page.goto('/data-entry');
  await openForm(page, 'en', siteName, 'Q1');
  const location = page.locator('div.space-y-2', { has: page.getByText(entry.location, { exact: true }) }).getByRole('combobox');
  await expect(location).toHaveText(`${siteName} (TR)`);

  await pickByFieldLabel(page, entry.subsidiary, 'TonyAI Energy (TR)');
  await expect(location).toHaveText(entry.wholeCompany);
  await openForm(page, 'en', siteName, 'Q1');

  const unit = page.getByRole('combobox', { name: entry.unit, exact: true });
  await chooseByKeyboard(page, unit, entry.inputs.gas.units.corrected_cubic_metres);
  await page.getByPlaceholder(entry.activityValuePlaceholder).fill('1200');
  await page.getByRole('button', { name: entry.context.title }).click();
  await page.locator('#input-reading-date-first').fill('2026-01-01');

  const answer = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records'));
  await page.getByRole('button', { name: entry.saveDraft, exact: true }).click();
  const id = ((await (await answer).json()) as { id: string }).id;
  created.push(id);
  // The draft stays open on its site, for its evidence and the submission.
  await expect(page.getByText(entry.draftSaved, { exact: true })).toBeVisible();
  await expect(location).toHaveText(`${siteName} (TR)`);
  await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue('1200');
  await page.locator('[data-testid="evidence-vault-input"]').setInputFiles(EVIDENCE_FIXTURE);
  await expect(page.getByText(enEvidence.uploaded).first()).toBeVisible();

  // The site is closed after the submission and before the form reads its locations again.
  let closed = false;
  await page.route((url) => url.pathname.endsWith('/api/v1/locations'), async (route) => {
    if (!closed && (await readRecord(request, id)).status === 'submitted') {
      await closeE2ELocation(site);
      closed = true;
    }
    await route.continue();
  });
  await page.getByRole('button', { name: entry.submit, exact: true }).click();
  await expect(page.getByText(entry.submitted, { exact: true })).toBeVisible();

  await expect(page.getByTestId('location-closed')).toHaveText(entry.locationClosed);
  expect(closed).toBe(true);
  await expect(location).toHaveText(entry.chooseLocation);
  await expect(page.getByPlaceholder(entry.activityValuePlaceholder)).toHaveValue('');
  await location.click();
  await expect(page.getByRole('option', { name: `${siteName} (TR)`, exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: entry.wholeCompany, exact: true }).click();
  await expect(page.getByTestId('location-closed')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'wait' });
});
