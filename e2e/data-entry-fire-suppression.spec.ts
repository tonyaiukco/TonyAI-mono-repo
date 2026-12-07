import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import en from '../apps/web/messages/en/dataEntry.json';
import enCategories from '../apps/web/messages/en/categories.json';
import { declareTestCategories, restoreTestCategories,
  API_BASE,
  E2E_TR_INPUTS,
  E2E_TR_INPUTS_YEAR,
  ENTRY_EMAIL,
  SUB,
  CENTRAL_REPORTER_MEMBERSHIP,
  bearerFor,
  cleanupTrInputsFixture,
  findRecordId,
  getAccessToken,
  login,
  pickByFieldLabel,
  seedTrInputsFixture,
} from './helpers';

test.beforeAll(async ({ request }) => {
  for (const year of [E2E_TR_INPUTS_YEAR, E2E_TR_INPUTS_YEAR - 1]) {
    await declareTestCategories(request, SUB.logistics, year, ['Fire Suppression', 'Refrigerants']);
  }
});
test.afterAll(restoreTestCategories);

/**
 * UAT round 4, BUG-12 (OpenSpec `uat4-fire-suppression-entry`, task 6.2): the
 * Fire Suppression entry on Data Entry, priced from the TR inputs fixture
 * (`seedTrInputsFixture`: CO2 at 10 kgCO2e/kg, dry powder or foam at 0, the
 * fire extinguisher at 10%), never the fire edition.
 *
 * Lane: `SUB.logistics` (TR, entry-accessible) in `E2E_TR_INPUTS_YEAR`, Annual,
 * entered by `entry@` under its central reporter membership (phase3 design D3),
 * category Fire Suppression, which no other spec writes and no spec locks
 * (the Logistics locks are on `E2E_YEAR`). Each test deletes its own draft.
 */
test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => seedTrInputsFixture());
test.afterAll(async () => cleanupTrInputsFixture());

const SUBSIDIARY = 'TonyAI Logistics (TR)';
const fire = en.inputs.fireSuppression;
const QUERY = { category: 'Fire Suppression', reportingPeriod: 'annual', periodValue: 'Annual' } as const;

async function openForm(page: Page, category: keyof typeof enCategories): Promise<void> {
  await login(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
  await page.goto('/data-entry');
  await pickByFieldLabel(page, en.subsidiary, SUBSIDIARY);
  await pickByFieldLabel(page, en.category, enCategories[category]);
  await pickByFieldLabel(page, en.reportingYear, String(E2E_TR_INPUTS_YEAR));
}

/** A new Fire Suppression record of `gas` with one fire extinguisher line. */
async function startFire(page: Page, gas: string): Promise<void> {
  await openForm(page, 'Fire Suppression');
  await pickByFieldLabel(page, en.fuelOrGas, gas);
  await expect(page.getByTestId('equipment-lines')).toBeVisible();
  await page.getByRole('combobox', { name: `${en.inputs.equipmentType} 1` }).click();
  await page.getByRole('option', { name: en.equipmentTypes.fire_extinguisher, exact: true }).click();
}

async function deleteSaved(request: APIRequestContext): Promise<void> {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const id = await findRecordId(request, token, { subsidiaryId: SUB.logistics, ...QUERY });
  const removed = await request.delete(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
  expect(removed.ok()).toBe(true);
}

test('a new line starts on grams; 6000 g previews and saves as 6 kg', async ({ page, request }) => {
  await startFire(page, en.activityTypes.CO2);
  const unit = page.getByRole('combobox', { name: `${fire.capacity} · ${fire.unit} 1` });
  await expect(unit).toHaveText(fire.units.g);
  await page.getByLabel(`${fire.capacity} (g)`).fill('6000');
  await expect(page.getByTestId('equipment-kg').first()).toHaveText('= 6 kg');
  await expect(page.getByTestId('equipment-total')).toHaveValue('6');
  // 6 kg × 10% × 10 kgCO2e/kg = 6 kgCO2e = 0.006 tCO2e.
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0.006');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  const token = await getAccessToken(request, ENTRY_EMAIL);
  let id: string | null = null;
  try {
    id = await findRecordId(request, token, { subsidiaryId: SUB.logistics, ...QUERY });
    const record = await (await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) })).json();
    expect(record.activityValue).toBe(6);
    expect(record.activityUnit).toBe('kg');
    expect(record.parameters).toMatchObject({
      equipment: [{ equipmentType: 'fire_extinguisher', capacityKg: 6, refillKg: 0, capacityEntered: { value: 6000, unit: 'g' }, refillEntered: { value: 0, unit: 'g' }, leakRateChoice: 'default' }],
    });
    expect(record.calculation.kgCo2e).toBeCloseTo(6, 9);

    // Saving establishes the clean baseline for the scoped dashboard shortcut.
    const prompts: string[] = [];
    page.on('dialog', async dialog => { prompts.push(dialog.message()); await dialog.dismiss(); });
    await page.getByTestId('dashboard-brand').click();
    await expect(page).toHaveURL(url => url.pathname === '/');
    expect(prompts).toEqual([]);

    // The original 6000 g is restored on reopening.
    await page.goto(`/data-entry?subsidiaryId=${SUB.logistics}&category=Fire%20Suppression&year=${E2E_TR_INPUTS_YEAR}`);
    await page.getByRole('button', { name: new RegExp(`^Annual ${E2E_TR_INPUTS_YEAR}`) }).click();
    await expect(page.getByText(/Editing draft/)).toBeVisible();
    await expect(page.getByRole('combobox', { name: `${fire.capacity} · ${fire.unit} 1` })).toHaveText(fire.units.g);
    await expect(page.getByLabel(`${fire.capacity} (g)`)).toHaveValue('6000');
    await page.getByRole('button', { name: en.inputs.addLine }).click();
    await expect(page.getByRole('combobox', { name: `${fire.capacity} · ${fire.unit} 2` })).toHaveText(fire.units.g);
  } finally {
    if (id) await request.delete(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
    else await deleteSaved(request).catch(() => {});
  }
});

// Specification v2.1 §2.5 A (GV-9's rule): a refill is added whole to the
// capacity estimate. 6 kg × 10% + 1 kg = 1.6 kg × 10 kgCO2e/kg = 16 kgCO2e.
test('a refilled extinguisher previews and saves its estimate plus its refill', async ({ page, request }) => {
  await startFire(page, en.activityTypes.CO2);
  await page.getByLabel(`${fire.capacity} (g)`).fill('6000');
  await page.getByLabel(`${fire.refill} (g)`).fill('1000');
  await expect(page.getByTestId('equipment-total')).toHaveValue('6');
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0.016');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  const token = await getAccessToken(request, ENTRY_EMAIL);
  let id: string | null = null;
  try {
    id = await findRecordId(request, token, { subsidiaryId: SUB.logistics, ...QUERY });
    const record = await (await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) })).json();
    expect(record.parameters).toMatchObject({
      equipment: [{ equipmentType: 'fire_extinguisher', capacityKg: 6, refillKg: 1, leakRateChoice: 'default' }],
    });
    expect(record.calculation.kgCo2e).toBeCloseTo(16, 9);
    expect(record.calculation.refrigerantTerms[0]).not.toHaveProperty('pricedBy');
  } finally {
    if (id) await request.delete(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
    else await deleteSaved(request).catch(() => {});
  }
});

test('a unit change clears its line and leaves the other line alone', async ({ page }) => {
  await startFire(page, en.activityTypes.CO2);
  await page.getByLabel(`${fire.capacity} (g)`).fill('6000');
  // A second line, a system of 50 kg.
  await page.getByRole('button', { name: en.inputs.addLine }).click();
  await page.getByRole('combobox', { name: `${en.inputs.equipmentType} 2` }).click();
  await page.getByRole('option', { name: en.equipmentTypes.fire_suppression_system, exact: true }).click();
  await page.getByRole('combobox', { name: `${fire.capacity} · ${fire.unit} 2` }).click();
  await page.getByRole('option', { name: fire.units.kg, exact: true }).click();
  await page.getByLabel(`${fire.capacity} (kg)`).fill('50');
  await expect(page.getByTestId('equipment-total')).toHaveValue('56');
  // Line 1 to kilograms: its figure goes, line 2 keeps its 50 kg.
  await page.getByRole('combobox', { name: `${fire.capacity} · ${fire.unit} 1` }).click();
  await page.getByRole('option', { name: fire.units.kg, exact: true }).click();
  const kgFields = page.getByLabel(`${fire.capacity} (kg)`);
  await expect(kgFields).toHaveCount(2);
  await expect(kgFields.nth(0)).toHaveValue('');
  await expect(kgFields.nth(1)).toHaveValue('50');
  await expect(page.getByTestId('equipment-kg')).toHaveCount(2);
  await expect(page.getByRole('button', { name: en.saveDraft })).toBeDisabled();
});

test('"Other gas" states the refusal and holds the preview and the save', async ({ page }) => {
  await startFire(page, en.activityTypes.CO2);
  await page.getByLabel(`${fire.capacity} (g)`).fill('6000');
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0.006');

  // Nothing is sent while "Other gas" is chosen: no preview carries it.
  const previews: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/calculations\/preview$/.test(new URL(r.url()).pathname)) previews.push(r.postData() ?? '');
  });
  await pickByFieldLabel(page, en.fuelOrGas, fire.otherGas);
  await expect(page.getByTestId('other-gas-statement')).toHaveText(fire.otherGasStatement);
  await expect(page.getByRole('button', { name: en.saveDraft })).toBeDisabled();
  await expect(page.getByTestId('preview-tco2e')).toHaveCount(0);

  await pickByFieldLabel(page, en.fuelOrGas, en.activityTypes['HFC-227ea']);
  await expect(page.getByTestId('other-gas-statement')).toHaveCount(0);
  await expect(page.getByRole('button', { name: en.saveDraft })).toBeEnabled();
  expect(previews.every((body) => !body.includes('__other_gas__'))).toBe(true);
});

test('a dry powder or foam record saves with a figure of zero, and its matrix cell is no longer missing', async ({ page, request }) => {
  await startFire(page, en.activityTypes.dry_powder_or_foam);
  await page.getByLabel(`${fire.capacity} (g)`).fill('12000');
  await expect(page.getByTestId('no-ghg-option')).toHaveText(fire.noGreenhouseGasOption);
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0');
  await expect(page.getByTestId('preview-no-ghg')).toHaveText(fire.noGreenhouseGas);

  // A year no release prices (the fixture is 2023, the TR releases 2024–2026):
  // no figure, so no zero is stated (PR #360 review).
  await pickByFieldLabel(page, en.reportingYear, String(E2E_TR_INPUTS_YEAR - 1));
  await expect(page.getByTestId('preview-tco2e')).toHaveCount(0);
  await expect(page.getByTestId('preview-no-ghg')).toHaveCount(0);
  await expect(page.getByTestId('no-ghg-option')).toBeVisible();
  await pickByFieldLabel(page, en.reportingYear, String(E2E_TR_INPUTS_YEAR));
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0');

  await page.getByRole('button', { name: en.saveDraft }).click();
  await expect(page.getByText(en.draftSaved)).toBeVisible();
  const token = await getAccessToken(request, ENTRY_EMAIL);
  try {
    const id = await findRecordId(request, token, { subsidiaryId: SUB.logistics, ...QUERY });
    const record = await (await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) })).json();
    expect(record.activityType).toBe(E2E_TR_INPUTS.fireNoGas);
    expect(record.calculation.kgCo2e).toBe(0);
    expect(record.calculation.factorValue).toBe(0);

    const matrix = await request.get(`${API_BASE}/emissions/tracking-matrix?year=${E2E_TR_INPUTS_YEAR}`, { headers: bearerFor(token, SUB.logistics) });
    expect(matrix.ok()).toBe(true);
    const row = ((await matrix.json()) as {
      rows: { subsidiaryId: string; cells: { category: string; status: string }[] }[];
    }).rows.find((r) => r.subsidiaryId === SUB.logistics);
    expect(row).toBeDefined();
    const cell = row!.cells.find((c) => c.category === 'Fire Suppression');
    expect(cell).toBeDefined();
    // A draft makes the cell incomplete, no longer missing.
    expect(cell!.status).toBe('incomplete');
  } finally {
    await deleteSaved(request);
  }
});

test('the refrigerant form lists no fire device for a new line and no fire gas for a new record', async ({ page }) => {
  await openForm(page, 'Refrigerants');
  await page.getByRole('combobox', { name: en.fuelOrGas }).click();
  const gases = page.getByRole('option');
  await expect(gases.filter({ hasText: en.activityTypes['R-410A'] })).toHaveCount(1);
  await expect(gases.filter({ hasText: 'HFC-227ea' })).toHaveCount(0);
  await expect(gases.filter({ hasText: 'SF6' })).toHaveCount(0);
  await gases.filter({ hasText: en.activityTypes['R-410A'] }).click();

  await page.getByRole('combobox', { name: `${en.inputs.equipmentType} 1` }).click();
  const devices = page.getByRole('option');
  await expect(devices.filter({ hasText: en.equipmentTypes.chiller })).toHaveCount(1);
  for (const device of ['fire_extinguisher', 'fire_suppression_system', 'transformer_breaker'] as const) {
    await expect(devices.filter({ hasText: new RegExp(`^${en.equipmentTypes[device]}$`) })).toHaveCount(0);
  }
  // A new refrigerant line offers independent selectors starting on kilograms.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('combobox', { name: `${fire.capacity} · ${fire.unit} 1` })).toHaveText(fire.units.kg);
});

// PR #360 review: an opened refrigerant draft keeps its stored fire device
// selectable for the whole edit, even after its line was switched off it.
test('an opened refrigerant draft keeps its fire device selectable after the line moves off it', async ({ page, request }) => {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const res = await request.post(`${API_BASE}/activity-records`, {
    headers: bearerFor(token, SUB.logistics),
    data: {
      subsidiaryId: SUB.logistics, locationId: null, reportingYear: E2E_TR_INPUTS_YEAR, reportingPeriod: 'annual', periodValue: 'Annual',
      category: 'Refrigerants', activityType: E2E_TR_INPUTS.refrigerant, activityValue: 40, activityUnit: 'kg', varianceReason: null, input: null,
      parameters: { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default' }] },
    },
  });
  expect(res.status()).toBe(201);
  const id = (await res.json()).id as string;
  try {
    await login(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
    await page.goto(`/data-entry?subsidiaryId=${SUB.logistics}&category=Refrigerants&year=${E2E_TR_INPUTS_YEAR}`);
    await page.getByRole('button', { name: new RegExp(`^Annual ${E2E_TR_INPUTS_YEAR}`) }).click();
    await expect(page.getByText(/Editing draft/)).toBeVisible();
    const device = page.getByRole('combobox', { name: `${en.inputs.equipmentType} 1` });
    await expect(device).toHaveText(en.equipmentTypes.fire_suppression_system);
    await device.click();
    await page.getByRole('option', { name: en.equipmentTypes.chiller, exact: true }).click();
    await device.click();
    await expect(page.getByRole('option', { name: en.equipmentTypes.fire_suppression_system, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    // A line added now is a new line: cooling devices only (PR #360 re-review).
    await page.getByRole('button', { name: en.inputs.addLine }).click();
    await page.getByRole('combobox', { name: `${en.inputs.equipmentType} 2` }).click();
    await expect(page.getByRole('option', { name: en.equipmentTypes.refrigerator, exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: en.equipmentTypes.fire_suppression_system, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    // The original line still takes its stored device back.
    await device.click();
    await page.getByRole('option', { name: en.equipmentTypes.fire_suppression_system, exact: true }).click();
    await expect(device).toHaveText(en.equipmentTypes.fire_suppression_system);
  } finally {
    await request.delete(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
  }
});

// PR #360 re-review: leaving an opened draft for a new record (another year)
// gives the new record clean lines: the stored fire device is cleared.
test('an opened refrigerant draft moved to another year drops its stored fire device', async ({ page, request }) => {
  const token = await getAccessToken(request, ENTRY_EMAIL);
  const res = await request.post(`${API_BASE}/activity-records`, {
    headers: bearerFor(token, SUB.logistics),
    data: {
      subsidiaryId: SUB.logistics, locationId: null, reportingYear: E2E_TR_INPUTS_YEAR, reportingPeriod: 'annual', periodValue: 'Annual',
      category: 'Refrigerants', activityType: E2E_TR_INPUTS.refrigerant, activityValue: 40, activityUnit: 'kg', varianceReason: null, input: null,
      parameters: { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default' }] },
    },
  });
  expect(res.status()).toBe(201);
  const id = (await res.json()).id as string;
  try {
    await login(page, ENTRY_EMAIL, { membership: CENTRAL_REPORTER_MEMBERSHIP });
    await page.goto(`/data-entry?subsidiaryId=${SUB.logistics}&category=Refrigerants&year=${E2E_TR_INPUTS_YEAR}`);
    await page.getByRole('button', { name: new RegExp(`^Annual ${E2E_TR_INPUTS_YEAR}`) }).click();
    await expect(page.getByText(/Editing draft/)).toBeVisible();
    const device = page.getByRole('combobox', { name: `${en.inputs.equipmentType} 1` });
    await expect(device).toHaveText(en.equipmentTypes.fire_suppression_system);
    await pickByFieldLabel(page, en.reportingYear, String(E2E_TR_INPUTS_YEAR - 1));
    await expect(page.getByText(/Editing draft/)).toHaveCount(0);
    await expect(device).toHaveText(en.inputs.chooseEquipment);
    await device.click();
    await expect(page.getByRole('option', { name: en.equipmentTypes.fire_suppression_system, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
  } finally {
    await request.delete(`${API_BASE}/activity-records/${id}`, { headers: bearerFor(token, SUB.logistics) });
  }
});

// PR #360 re-review: a tiny positive figure keeps its digits on every line of the preview.
test('0.1 g of CO2 previews as 0.0001 kgCO2e, never 0', async ({ page }) => {
  await startFire(page, en.activityTypes.CO2);
  await page.getByLabel(`${fire.capacity} (g)`).fill('0.1');
  // 0.0001 kg × 10% × 10 kgCO2e/kg = 0.0001 kgCO2e = 0.0000001 t; released 0.00001 kg.
  await expect(page.getByTestId('preview-tco2e')).toHaveText('0.0000001');
  await expect(page.getByText('Scope 1 · 0.0001 kgCO₂e')).toBeVisible();
  await expect(page.getByText('0.00001 kg', { exact: true })).toBeVisible();
});

