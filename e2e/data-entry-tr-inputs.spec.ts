import { test, expect, request as playwrightRequest, type APIRequestContext, type Page } from '@playwright/test';
import en from '../apps/web/messages/en/dataEntry.json';
import tr from '../apps/web/messages/tr/dataEntry.json';
import trCategories from '../apps/web/messages/tr/categories.json';
import enNav from '../apps/web/messages/en/nav.json';
import trNav from '../apps/web/messages/tr/nav.json';
import enCategories from '../apps/web/messages/en/categories.json';
import enPeriods from '../apps/web/messages/en/periods.json';
import enUnits from '../apps/web/messages/en/units.json';
import enEvidence from '../apps/web/messages/en/evidence.json';
import enErrors from '../apps/web/messages/en/errors.json';
import enReview from '../apps/web/messages/en/review.json';
import enFuel from '../apps/web/messages/en/fuel.json';
import trFuel from '../apps/web/messages/tr/fuel.json';
import {
  API_BASE,
  E2E_TR_INPUTS,
  E2E_TR_INPUTS_YEAR,
  APPROVER_EMAIL,
  ENTRY_EMAIL,
  EVIDENCE_FIXTURE,
  SUB,
  CENTRAL_REPORTER_MEMBERSHIP,
  bearer,
  bearerFor,
  cleanupTrInputsFixture,
  deleteRecordsAsService,
  findRecordId,
  getAccessToken,
  login,
  pickByFieldLabel,
  seedTrInputsFixture,
  declareTestCategories, restoreTestCategories,
  submitAsOwnerPastEvidenceGate,
} from './helpers';

/**
 * LP4-02 PR4: the Data Entry forms of the TR rules, one flow each — natural gas
 * with a billed GCV, a refrigerant on its alternative leak rate, a fuel and usage,
 * marine gas oil by mass (UAT2 BUG-R2-11) and gas-network leakage — priced from
 * a fixture release (`seedTrInputsFixture`),
 * never the TR package.
 *
 * Lane: `SUB.logistics` (TR, entry-accessible, entered under `entry@`'s central
 * reporter membership — phase3 design D3) in `E2E_TR_INPUTS_YEAR`, which
 * no other spec writes and the seed holds no record or TR factor in. Each test
 * deletes its own draft in `finally`, since the teardown reclaims only
 * `E2E_YEAR`'s quarterly rows.
 */
test.describe.configure({ mode: 'serial' });

test.afterAll(restoreTestCategories);
test.beforeAll(async ({ request }) => {
  await seedTrInputsFixture();
  await declareTestCategories(request, SUB.logistics, E2E_TR_INPUTS_YEAR, ['Natural Gas', 'Refrigerants', 'Mobile Combustion', 'Fugitive Gas', 'Fire Suppression']);
});
test.afterAll(async () => cleanupTrInputsFixture());

const SUBSIDIARY = 'TonyAI Logistics (TR)';

async function openForm(page: Page, category: keyof typeof enCategories): Promise<void> {
  await login(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP, destination: '/data-entry' });
  await pickByFieldLabel(page, en.subsidiary, SUBSIDIARY);
  await pickByFieldLabel(page, en.reportingYear, String(E2E_TR_INPUTS_YEAR));
  await pickByFieldLabel(page, en.category, enCategories[category]);
}

/**
 * A TR Mobile Combustion record is chosen as a fuel and a usage (inc28-fuel-bulk
 * D6), never one "vehicle mode" select: the fixture's on-road diesel is Diesel
 * + On-road, and marine gas oil takes its one usage by itself.
 */
async function pickFuel(page: Page, fuel: string, usage?: string): Promise<void> {
  await page.getByTestId('fuel-pair-fuel').click();
  await page.getByRole('option', { name: fuel, exact: true }).click();
  await expect(page.getByRole('option', { name: fuel, exact: true })).toBeHidden();
  if (usage === undefined) return;
  await page.getByTestId('fuel-pair-usage').click();
  await page.getByRole('option', { name: usage, exact: true }).click();
  await expect(page.getByRole('option', { name: usage, exact: true })).toBeHidden();
}
const onRoadDiesel = (page: Page) => pickFuel(page, enFuel.fuels.diesel, enFuel.usages.on_road);
const marineGasOil = (page: Page) => pickFuel(page, enFuel.fuels.marine_gas_oil);

/** The draft the flow saved, read back through the API, then deleted. */
async function readAndDelete(
  request: APIRequestContext,
  q: { category: string; reportingPeriod: string; periodValue: string },
  check: (record: { activityValue: number; activityUnit: string; parameters: unknown; calculation: Record<string, unknown> }) => void,
): Promise<void> {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const id = await findRecordId(request, token, { subsidiaryId: SUB.logistics, ...q });
  try {
    const res = await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
    expect(res.status()).toBe(200);
    check(await res.json());
  } finally {
    const removed = await request.delete(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
    expect(removed.ok()).toBe(true);
  }
}

test('natural gas: Sm³ shows the fixed net value alone, and a billed value scales a corrected volume', async ({ page, request }) => {
  await openForm(page, 'Natural Gas');
  await pickByFieldLabel(page, en.period, enPeriods.granularity.quarterly);
  await pickByFieldLabel(page, en.periodValue, enPeriods.values.Q3);
  const unit = page.getByRole('combobox', { name: en.unit, exact: true });
  await unit.click();
  await page.getByRole('option', { name: en.inputs.gas.units.standard_cubic_metres, exact: true }).click();

  // The value comes from the release and cannot be typed; no other gas field is offered.
  const ncv = page.locator('#input-ncv');
  await expect(ncv).toHaveValue(E2E_TR_INPUTS.referenceNcv.toLocaleString('en-US'));
  await expect(ncv).not.toBeEditable();
  await expect(page.locator('#input-gcv')).toHaveCount(0);
  await expect(page.locator('#input-volume-correction')).toHaveCount(0);

  await unit.click();
  await page.getByRole('option', { name: en.inputs.gas.units.corrected_cubic_metres, exact: true }).click();
  await expect(ncv).toHaveCount(0);
  await expect(page.locator('#input-volume-correction')).toHaveCount(0);
  await page.getByPlaceholder(en.activityValuePlaceholder).fill('100');
  await page.locator('#input-gcv').fill('12000');

  // 100 std m³ × 12,000 / 10,000 = 120 Sm³; × 9,000 × 4.184 / 3,600 × 0.2 = 251.04 kg.
  await expect(page.getByTestId('conversion-note')).toContainText('12,000');
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0.251');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  await readAndDelete(request, { category: 'Natural Gas', reportingPeriod: 'quarterly', periodValue: 'Q3' }, (record) => {
    expect(record.parameters).toEqual({ billedGcvKcalPerSm3: 12000 });
    expect(record.activityUnit).toBe('corrected_cubic_metres');
    expect(record.calculation.kgCo2e as number).toBeCloseTo(251.04, 5);
  });
});

async function startRefrigerant(page: Page): Promise<void> {
  await openForm(page, 'Refrigerants');
  await pickByFieldLabel(page, en.fuelOrGas, en.activityTypes[E2E_TR_INPUTS.refrigerant]);

  // Annual by the capacity method: the form files it on the year.
  await expect(page.getByTestId('equipment-lines')).toBeVisible();
  await page.getByRole('combobox', { name: `${en.inputs.equipmentType} 1` }).click();
  await page.getByRole('option', { name: en.equipmentTypes.split_air_conditioner, exact: true }).click();
  await page.getByLabel(en.inputs.capacity).fill('10');
  await expect(page.getByText(en.inputs.equipmentHelp, { exact: true })).toBeVisible();
}

test('refrigerant help is visible in both report-entry languages', async ({ page }) => {
  await startRefrigerant(page);
  await page.getByRole('button', { name: enNav.languages.tr }).click();
  try {
    await expect(page.getByText(tr.inputs.equipmentHelp, { exact: true })).toBeVisible();
  } finally {
    await page.getByRole('button', { name: trNav.languages.en }).click();
  }
  await expect(page.getByText(en.inputs.equipmentHelp, { exact: true })).toBeVisible();
});

test('refrigerant: one annual record of equipment lines, priced on the alternative rate', async ({ page, request }) => {
  await startRefrigerant(page);
  await page.getByLabel(en.inputs.refill).fill('0');
  await page.getByRole('combobox', { name: `${en.inputs.leakRate} 1` }).click();
  await page.getByRole('option', { name: en.inputs.alternativeRate.replace('{rate}', '50%'), exact: true }).click();

  // The record quantity is 10 kg. The capacity estimate is 10 × 0.5 = 5 kg, or 5 tCO2e.
  await expect(page.getByTestId('equipment-total')).toHaveValue('10');
  await expect(page.getByTestId('preview-tco2e')).toHaveText('5');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  await readAndDelete(request, { category: 'Refrigerants', reportingPeriod: 'annual', periodValue: 'Annual' }, (record) => {
    expect(record.activityValue).toBe(10);
    expect(record.parameters).toEqual({
      equipment: [{
        equipmentType: 'split_air_conditioner', capacityKg: 10, refillKg: 0, leakRateChoice: 'alternative',
        capacityEntered: { value: 10, unit: 'kg' }, refillEntered: { value: 0, unit: 'kg' },
      }],
    });
    expect(record.calculation.kgCo2e).toBe(5000);
  });
});

// Specification v2.1 §2.5 A: a line is its capacity × its rate plus its
// refill, the refill whole. 10 kg at the fixture's 5% + 1 kg = 1.5 kg; at the
// 50% alternative, 5 kg + 1 kg = 6 kg (1,000 kgCO2e per kg).
for (const [rate, tonnes] of [['default', 1.5], ['alternative', 6]] as const) {
  test(`refrigerant: a positive refill is added to the estimate in the preview and the save, with the ${rate} rate`, async ({ page, request }) => {
    await startRefrigerant(page);
    await page.getByLabel(en.inputs.refill).fill('1');
    if (rate === 'alternative') {
      await page.getByRole('combobox', { name: `${en.inputs.leakRate} 1` }).click();
      await page.getByRole('option', { name: en.inputs.alternativeRate.replace('{rate}', '50%'), exact: true }).click();
    }
    await expect(page.getByTestId('preview-tco2e')).toHaveText(String(tonnes));

    await page.getByRole('button', { name: en.saveDraft }).click();
    await expect(page.getByText(en.draftSaved)).toBeVisible();
    await readAndDelete(request, { category: 'Refrigerants', reportingPeriod: 'annual', periodValue: 'Annual' }, (record) => {
      expect(record.calculation.kgCo2e).toBeCloseTo(tonnes * 1000, 9);
      expect(record.calculation.refrigerantTerms).toMatchObject([{ leakRateChoice: rate, refillKg: 1 }]);
      expect((record.calculation.refrigerantTerms as object[])[0]).not.toHaveProperty('pricedBy');
    });
  });
}

test('mobile combustion: a TR record names its fuel and usage, in litres', async ({ page, request }) => {
  await openForm(page, 'Mobile Combustion');
  await pickByFieldLabel(page, en.period, enPeriods.granularity.quarterly);
  await pickByFieldLabel(page, en.periodValue, enPeriods.values.Q3);
  await onRoadDiesel(page);
  await page.getByPlaceholder(en.activityValuePlaceholder).fill('100');
  // 100 L × 3 = 300 kg.
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0.3');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  await readAndDelete(request, { category: 'Mobile Combustion', reportingPeriod: 'quarterly', periodValue: 'Q3' }, (record) => {
    expect(record.activityUnit).toBe('litres');
    expect(record.calculation.kgCo2e).toBe(300);
  });
});

test('mobile combustion: TR marine gas oil is entered by mass, with its Scope 1 boundary (UAT2 BUG-R2-11)', async ({ page, request }) => {
  await openForm(page, 'Mobile Combustion');
  await pickByFieldLabel(page, en.period, enPeriods.granularity.quarterly);
  await pickByFieldLabel(page, en.periodValue, enPeriods.values.Q4);
  await marineGasOil(page);
  await expect(page.getByTestId('fuel-pair-marine')).toHaveText(enFuel.usages.marine);
  await expect(page.getByText(en.inputs.marineGasOilScope)).toBeVisible();
  // The unit follows the type: kg first, then tonnes; never litres.
  const unit = page.getByRole('combobox', { name: en.unit, exact: true });
  await expect(unit).toHaveText(enUnits.label.kg);
  await unit.click();
  await expect(page.getByRole('option', { name: enUnits.label.litres, exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: enUnits.label.tonnes, exact: true }).click();
  await page.getByPlaceholder(en.activityValuePlaceholder).fill('1.5');
  // 1.5 t = 1,500 kg × 2 = 3,000 kg.
  await expect(page.getByTestId('preview-tco2e')).toHaveText('3');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  await readAndDelete(request, { category: 'Mobile Combustion', reportingPeriod: 'quarterly', periodValue: 'Q4' }, (record) => {
    expect(record.activityUnit).toBe('tonnes');
    expect(record.activityValue).toBe(1.5);
    expect(record.calculation.kgCo2e).toBe(3000);
  });
});

test('mobile combustion: switching MGO to on-road diesel clears the typed mass, never re-reads it as litres (UAT2 BUG-R2-11)', async ({ page }) => {
  await openForm(page, 'Mobile Combustion');
  await marineGasOil(page);
  const unit = page.getByRole('combobox', { name: en.unit, exact: true });
  const quantity = page.getByPlaceholder(en.activityValuePlaceholder);
  await expect(unit).toHaveText(enUnits.label.kg);
  await quantity.fill('1.5');
  await onRoadDiesel(page);
  await expect(unit).toHaveText(enUnits.label.litres);
  await expect(quantity).toHaveValue('');
  await expect(page.getByText(en.inputs.marineGasOilScope)).toHaveCount(0);
});

/** A Mobile Combustion draft of the entry user in the lane, through the API; answers its id. */
async function mobileDraft(request: APIRequestContext, periodValue: string, activityType: string, activityValue: number, activityUnit: string): Promise<string> {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const res = await request.post(`${API_BASE}/activity-records`, {
    headers: bearerFor(token, SUB.logistics),
    data: {
      subsidiaryId: SUB.logistics, locationId: null, reportingYear: E2E_TR_INPUTS_YEAR, reportingPeriod: 'quarterly',
      periodValue, category: 'Mobile Combustion', activityType, activityValue, activityUnit, varianceReason: null, input: null,
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).id as string;
}

async function openDraft(page: Page, periodValue: string): Promise<void> {
  await page.goto(`/data-entry?subsidiaryId=${SUB.logistics}&category=Mobile%20Combustion&year=${E2E_TR_INPUTS_YEAR}`);
  await page.getByRole('button', { name: new RegExp(`^${periodValue} ${E2E_TR_INPUTS_YEAR}`) }).click();
  await expect(page.getByText(/Editing draft/)).toBeVisible();
}

async function deleteDraft(request: APIRequestContext, id: string): Promise<void> {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const removed = await request.delete(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
  expect(removed.ok()).toBe(true);
}

test('mobile combustion: an opened MGO draft keeps its own tonnes until its fuel changes; on-road diesel then takes litres and drops the mass (UAT2 BUG-R2-11)', async ({ page, request }) => {
  const id = await mobileDraft(request, 'Q2', E2E_TR_INPUTS.marineGasOil, 2, 'tonnes');
  try {
    await login(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
    const unit = page.getByRole('combobox', { name: en.unit, exact: true });
    await openDraft(page, 'Q2');
    await expect(unit).toHaveText(enUnits.label.tonnes);
    await expect(page.getByTestId('fuel-pair-marine')).toHaveText(enFuel.usages.marine);
    await onRoadDiesel(page);
    await expect(unit).toHaveText(enUnits.label.litres);
    await expect(page.getByPlaceholder(en.activityValuePlaceholder)).toHaveValue('');
  } finally {
    await deleteDraft(request, id);
  }
});

// Regression guard (UAT2 BUG-R2-11, met again by inc28-fuel-bulk's fuel and usage controls and
// fixed in `choosePair`): marine gas oil over a litres figure drops the figure, never re-reads it as kg.
test('mobile combustion: an opened on-road diesel draft keeps its own litres; marine gas oil then takes kg and drops the litres (UAT2 BUG-R2-11)', async ({ page, request }) => {
  const id = await mobileDraft(request, 'Q1', E2E_TR_INPUTS.mode, 100, 'litres');
  try {
    await login(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
    const unit = page.getByRole('combobox', { name: en.unit, exact: true });
    await openDraft(page, 'Q1');
    await expect(unit).toHaveText(enUnits.label.litres);
    await expect(page.getByTestId('fuel-pair-fuel')).toHaveText(enFuel.fuels.diesel);
    await expect(page.getByTestId('fuel-pair-usage')).toHaveText(enFuel.usages.on_road);
    await marineGasOil(page);
    await expect(unit).toHaveText(enUnits.label.kg);
    await expect(page.getByPlaceholder(en.activityValuePlaceholder)).toHaveValue('');
  } finally {
    await deleteDraft(request, id);
  }
});

/** The entry user's UI language, on its own request context (as data-entry-turkish.spec.ts does). */
async function setLanguage(language: 'tr' | 'en'): Promise<void> {
  const api = await playwrightRequest.newContext();
  try {
    const token = await getAccessToken(api, ENTRY_EMAIL);
    const res = await api.patch(`${API_BASE}/me/preferences`, { headers: bearer(token), data: { language } });
    if (res.status() !== 200) throw new Error(`language ${language}: ${res.status()}`);
  } finally {
    await api.dispose();
  }
}

test('mobile combustion: a Turkish profile reads marine gas oil and its boundary in Turkish (UAT2 BUG-R2-11)', async ({ page }) => {
  await setLanguage('tr');
  try {
    await login(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP, destination: '/data-entry' });
    await pickByFieldLabel(page, tr.subsidiary, SUBSIDIARY);
    await pickByFieldLabel(page, tr.reportingYear, String(E2E_TR_INPUTS_YEAR));
    await pickByFieldLabel(page, tr.category, trCategories['Mobile Combustion']);
    await pickFuel(page, trFuel.fuels.marine_gas_oil);
    await expect(page.getByTestId('fuel-pair-marine')).toHaveText(trFuel.usages.marine);
    await expect(page.getByText(tr.inputs.marineGasOilScope)).toBeVisible();
  } finally {
    await setLanguage('en');
  }
});

test('gas-network leakage: a Fugitive Gas record in Sm³', async ({ page, request }) => {
  await openForm(page, 'Fugitive Gas');
  await pickByFieldLabel(page, en.period, enPeriods.granularity.quarterly);
  await pickByFieldLabel(page, en.periodValue, enPeriods.values.Q3);
  await page.getByPlaceholder(en.activityValuePlaceholder).fill('50');
  // 50 Sm³ × 20 = 1,000 kg.
  await expect(page.getByTestId('preview-tco2e')).toHaveText('1');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  await readAndDelete(request, { category: 'Fugitive Gas', reportingPeriod: 'quarterly', periodValue: 'Q3' }, (record) => {
    expect(record.activityUnit).toBe('standard_cubic_metres');
    expect(record.parameters).toBeNull();
    expect(record.calculation.kgCo2e).toBe(1000);
  });
});

test('evidence: a new mobile record submitted without a file stays open on its draft until one is attached (K3, BUG-R2-02)', async ({ page, request }) => {
  await openForm(page, 'Mobile Combustion');
  await pickByFieldLabel(page, en.period, enPeriods.granularity.quarterly);
  await pickByFieldLabel(page, en.periodValue, enPeriods.values.Q1);
  await onRoadDiesel(page);
  await page.getByPlaceholder(en.activityValuePlaceholder).fill('100');
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0.3');

  // Straight to Submit, never saved: what QA did. The form saves the draft,
  // keeps it open with the vault on screen, and sends no submit.
  // The click saves the record: its id comes from the create's own answer, so
  // the `finally` reclaims it even when an assertion below fails (a leaked 2023
  // draft would collide on the next local run — the teardown sweeps only E2E_YEAR).
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/activity-records'),
  );
  // Every submit the page sends: the pre-check must send none, so removing it
  // fails here rather than passing on the API's own refusal.
  const submits: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/activity-records\/[^/]+\/submit$/.test(new URL(r.url()).pathname)) submits.push(r.url());
  });
  await page.getByRole('button', { name: en.submit }).click();
  const saved = await created;
  expect(saved.status()).toBe(201);
  const id = (await saved.json()).id as string;
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const vault = page.locator('[data-testid="evidence-vault-input"]');
  try {
    await expect(page.getByText(en.evidenceBeforeSubmit)).toBeVisible();
    expect(submits).toHaveLength(0);
    // The draft just saved is listed without a reload.
    await expect(page.getByRole('button', { name: new RegExp(`^Q1 ${E2E_TR_INPUTS_YEAR}`) })).toBeVisible();
    await expect(page.getByText(enEvidence.requiredNote)).toBeVisible();
    await expect(vault).toBeAttached();
    // Attached before any save too (BUG-R2-05): it is the saved draft's vault now.
    await expect(page.getByTestId('evidence-vault')).toHaveAttribute('data-mode', 'record');
    const draft = await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
    expect((await draft.json()).status).toBe('draft');

    await vault.setInputFiles(EVIDENCE_FIXTURE);
    await expect(page.getByText(enEvidence.uploaded)).toBeVisible();
    await page.getByRole('button', { name: en.submit }).click();
    await expect(page.getByText(en.submitted)).toBeVisible();
    expect(submits).toHaveLength(1);

    const after = await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
    expect((await after.json()).status).toBe('submitted');
  } finally {
    // Submitted: the API refuses to delete it, so the service role does.
    await deleteRecordsAsService(request, [id]);
  }
});

test('evidence: a record submitted before K3 without a file is refused at approve, and the reviewer is told to return it (K3)', async ({ page, request }) => {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const created = await request.post(`${API_BASE}/activity-records`, {
    headers: bearerFor(token, SUB.logistics),
    data: {
      subsidiaryId: SUB.logistics, locationId: null, reportingYear: E2E_TR_INPUTS_YEAR, reportingPeriod: 'quarterly',
      periodValue: 'Q2', category: 'Mobile Combustion', activityType: E2E_TR_INPUTS.mode, activityValue: 100,
      activityUnit: 'litres', varianceReason: null, input: null,
    },
  });
  expect(created.status()).toBe(201);
  const id = (await created.json()).id as string;
  try {
    await submitAsOwnerPastEvidenceGate(id);

    // Its approver: the standard user's record, so Logistics' super admin, under its role there.
    await login(page, APPROVER_EMAIL, { membership: SUB.logistics, destination: '/review' });
    await page
      .locator('table tbody tr', { hasText: 'TonyAI Logistics' })
      .filter({ hasText: `Q2 ${E2E_TR_INPUTS_YEAR}` })
      .click();
    await page.getByRole('dialog').getByRole('button', { name: enReview.sheet.approve, exact: true }).click();
    await expect(
      page.getByText(enErrors.codes.approval_evidence_missing.replace('{category}', enCategories['Mobile Combustion'])),
    ).toBeVisible();

    // Not approved. Opening it took it into review (WP5), so it waits there for its return.
    const after = await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
    expect((await after.json()).status).toBe('under_review');
  } finally {
    await deleteRecordsAsService(request, [id]);
  }
});
