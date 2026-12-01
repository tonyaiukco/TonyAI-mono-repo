import { test, expect, type APIRequestContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import enAssistant from '../apps/web/messages/en/evidenceAssistant.json';
import {
  API_BASE,
  APPROVER_EMAIL,
  ENTRY_EMAIL,
  SUB,
  bearer,
  bearerFor,
  cleanupFuelFactorFixture,
  deleteRecordsAsService,
  E2E_PERIOD,
  E2E_YEAR,
  getAccessToken,
  login,
  seedFuelFactorFixture,
} from './helpers';

/**
 * The evidence assistant after phase3 (task 9.8, design D9): it is OFF unless
 * the API is started with `EVIDENCE_ASSISTANT=on`, and the provider fuel-file
 * path it read packages from (`/fuel-files`, the provider batches' panel) is
 * gone. What remains is the manual record's comparison on the review sheet
 * when it is on, and nothing at all when it is off.
 *
 * Which of the two the running API is in is read from the API itself, never
 * from this process's environment (the API reads its own `.env`): the record
 * comparison answers `{ enabled: false }` when off. Each test skips with the
 * reason when the API is in the other state — the local default and CI run it
 * OFF; the ON case needs the API started with `EVIDENCE_ASSISTANT=on`.
 *
 * Lane: `SUB.logistics` / quarterly `E2E_YEAR` / Q2, Mobile Combustion (diesel,
 * litres) and Fuel (LPG, kilograms), entered by `entry@` under its central
 * reporter membership (Logistics is its grant's company) and decided by
 * `approver@` under its TonyAI Logistics role; both records are removed in
 * `afterAll`. The fuel fixture release prices them (none is a real factor).
 */
test.describe.configure({ mode: 'serial' });

const INVOICES = resolve(__dirname, '../apps/api/test/fixtures/invoices');
const ids: { diesel: string; lpg: string } = { diesel: '', lpg: '' };
let assistantOn = false;

async function manual(request: APIRequestContext, token: string, data: Record<string, unknown>, file: string): Promise<string> {
  const headers = bearerFor(token, SUB.logistics);
  const created = await request.post(`${API_BASE}/activity-records`, {
    headers,
    data: { subsidiaryId: SUB.logistics, locationId: null, reportingYear: E2E_YEAR, reportingPeriod: E2E_PERIOD, periodValue: 'Q2', varianceReason: null, ...data },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  const upload = await request.post(`${API_BASE}/activity-records/${id}/evidence`, {
    headers,
    multipart: { file: { name: file, mimeType: 'application/pdf', buffer: readFileSync(resolve(INVOICES, file)) } },
  });
  expect(upload.ok(), await upload.text()).toBe(true);
  const submitted = await request.post(`${API_BASE}/activity-records/${id}/submit`, { headers });
  expect(submitted.ok(), await submitted.text()).toBe(true);
  return id;
}

test.beforeAll(async ({ request }) => {
  await seedFuelFactorFixture();
  const entry = await getAccessToken(request, ENTRY_EMAIL);
  // The single invoice prints 1.168,00 L of diesel; the record says the same.
  ids.diesel = await manual(request, entry, { category: 'Mobile Combustion', activityType: 'on_road_diesel', activityValue: 1168, activityUnit: 'litres', input: { invoice_no: 'OZK0000000000002' } }, 'ozk-single.pdf');
  ids.lpg = await manual(request, entry, { category: 'Fuel', activityType: 'lpg', activityValue: 300, activityUnit: 'kg', input: null }, 'ozk-single.pdf');
  // The running API's switch, read the way the review sheet reads it.
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  const probe = await request.get(`${API_BASE}/activity-records/${ids.diesel}/evidence-assistant`, { headers: bearer(approver, SUB.logistics) });
  expect(probe.status(), await probe.text()).toBe(200);
  assistantOn = ((await probe.json()) as { enabled: boolean }).enabled;
});

test.afterAll(async ({ request }) => {
  await deleteRecordsAsService(request, [ids.diesel, ids.lpg].filter(Boolean));
  await cleanupFuelFactorFixture();
});

const queueRows = (page: import('@playwright/test').Page) =>
  page.locator('table tbody tr', { hasText: 'TonyAI Logistics' }).filter({ hasText: `Q2 ${E2E_YEAR}` });

test('off by default: the review sheet shows no assistant and never asks for one', async ({ page, request }) => {
  test.skip(assistantOn, 'the API runs with EVIDENCE_ASSISTANT=on; this case needs it off (the default)');
  // The API answers off for a manual record too, not an error.
  const approver = await getAccessToken(request, APPROVER_EMAIL);
  const read = await request.get(`${API_BASE}/activity-records/${ids.diesel}/evidence-assistant`, { headers: bearer(approver, SUB.logistics) });
  expect(await read.json()).toEqual({ enabled: false });

  await login(page, APPROVER_EMAIL, { membership: SUB.logistics });
  let asked = 0;
  await page.route('**/activity-records/*/evidence-assistant', async (route) => {
    asked += 1;
    await route.continue();
  });
  await page.goto('/review');
  await expect(page.getByTestId('review-queue-total')).not.toContainText('—');
  await queueRows(page).filter({ hasText: 'Mobile Combustion' }).click();
  // The decision is offered at once; no panel, no "reading" note, no manual-check pointer.
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(page.getByTestId('evidence-assistant')).toHaveCount(0);
  await expect(page.getByText(enAssistant.loading)).toHaveCount(0);
  // The sheet may ask once and be told "off"; it shows nothing either way.
  expect(asked).toBeLessThanOrEqual(1);
  await page.unroute('**/activity-records/*/evidence-assistant');
});

/**
 * Task 11.2 (C6) of inc29, kept for the API started with the assistant on: a
 * manual fuel record in litres shows the panel on the record review sheet, as
 * a package of one record, and the sheet's approve and return never wait for
 * it; an LPG record in kilograms shows none.
 */
test('when switched on: a manual diesel record shows the panel without holding the actions; LPG in kilograms shows none', async ({ page }) => {
  test.skip(!assistantOn, 'needs the API started with EVIDENCE_ASSISTANT=on (off by default since phase3 task 9.8)');
  await login(page, APPROVER_EMAIL, { membership: SUB.logistics });
  let asked = 0;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/activity-records/*/evidence-assistant', async (route) => {
    asked += 1;
    await held;
    await route.continue();
  });
  await page.goto('/review');
  await queueRows(page).filter({ hasText: 'Mobile Combustion' }).click();
  // Approve and return render while the panel is still waiting, which points to the manual check.
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Return', exact: true })).toBeVisible();
  const panel = page.getByTestId('evidence-assistant');
  await expect(panel).toContainText(enAssistant.loading);
  await expect(panel).toContainText(enAssistant.manualCheck);
  release();
  const line = panel.getByTestId('evidence-assistant-line-diesel');
  await expect(line).toContainText('Invoice: 1,168 L diesel (OZK…002');
  await expect(line).toContainText('Package: 1,168 L');
  await expect(line).toContainText(enAssistant.states.consistent);
  // Asked once: taking the record into review does not ask again (a second request would find the reader busy).
  expect(asked).toBe(1);
  await page.keyboard.press('Escape');

  // LPG in kilograms: no panel, and the comparison is never asked for.
  const before = asked;
  await queueRows(page).filter({ hasText: 'Fuel' }).filter({ hasNotText: 'Mobile Combustion' }).click();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(page.getByTestId('evidence-assistant')).toHaveCount(0);
  expect(asked).toBe(before);
  await page.unroute('**/activity-records/*/evidence-assistant');
});

test('the provider fuel-file routes are gone', async ({ request }) => {
  const entry = await getAccessToken(request, ENTRY_EMAIL);
  for (const path of ['/fuel-files', '/fuel-accounts']) {
    const res = await request.get(`${API_BASE}${path}`, { headers: bearer(entry) });
    expect(res.status(), path).toBe(404);
  }
});
