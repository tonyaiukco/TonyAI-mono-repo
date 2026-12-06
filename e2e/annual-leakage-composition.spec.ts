import en from '../apps/web/messages/en/dataEntry.json';
import tr from '../apps/web/messages/tr/subsidiaries.json';
import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, API_BASE, ENTRY_EMAIL, SUB, bearer, declareTestCategories, getAccessToken,
  loadOfficialTrForApproval, login, restoreTestCategories } from './helpers';

test('only the masterkey opens the annual leakage editor and explicitly selects or restores the release default', async ({ page, request }) => {
  const year = 2025;
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  await loadOfficialTrForApproval();
  const name = `E2E Test Co Gas ${Date.now()}`;
  const created = await request.post(`${API_BASE}/subsidiaries`, { headers,
    data: { legalName: name, tradingName: name, geographyCode: 'TR', sector: 'E2E', reportingStatus: 'active' } });
  expect(created.status()).toBe(201);
  const { id } = await created.json() as { id: string };
  const editor = `/data-entry/gas-composition/${id}/${year}`;
  try {
    await login(page, ADMIN_EMAIL);
    await page.goto(editor);
    await expect(page.getByText('Annual gas composition is unavailable for this company and year.')).toBeVisible();
    await declareTestCategories(request, id, year, ['Fugitive Gas']);
    await page.goto(`/data-entry?subsidiaryId=${id}&year=${year}&category=Fugitive%20Gas`);
    const edit = page.getByRole('button', { name: 'Edit annual gas composition' });
    await expect(edit).toBeVisible();
    const volume = page.getByPlaceholder(en.activityValuePlaceholder);
    await volume.fill('100');
    await expect(page.getByTestId('preview-tco2e')).toBeVisible();
    await edit.click();
    await expect(page.getByText('New leakage calculations use the release defaults.')).toBeVisible();
    await page.getByLabel('Gas density (kg/Sm³)').fill('0.75');
    await page.getByLabel('Methane share').fill('0.96');
    const repriced = page.waitForResponse(response => response.url().endsWith('/calculations/preview') && response.ok());
    await page.getByRole('button', { name: 'Use these company values' }).click();
    expect((await (await repriced).json()).kgCo2e).toBeCloseTo(100 * (273 / 288) * 0.75 * 0.96 * 29.8, 2);
    await expect(page.getByText('New leakage calculations use the company values.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(volume).toHaveValue('100');
    await page.goto(editor);
    await expect(page.getByLabel('Methane share')).toHaveValue('0.96');
    await page.getByRole('button', { name: 'Turkish' }).click();
    await page.getByLabel(tr.gasComposition.density).fill('0,76');
    const saved = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith(`/network-gas-compositions/${year}`));
    await page.getByRole('button', { name: tr.gasComposition.selectOwn }).click();
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(page.getByLabel(tr.gasComposition.density)).toHaveValue('0,76');
    await page.getByRole('button', { name: tr.gasComposition.selectDefault }).click();
    await expect(page.getByText(tr.gasComposition.usingDefault)).toBeVisible();
    await page.getByRole('button', { name: 'İngilizce' }).click();
    await page.context().clearCookies();
    await login(page, ENTRY_EMAIL);
    await page.goto(`/data-entry/gas-composition/${SUB.energy}/${year}`);
    await expect(page.getByText('Annual gas composition is unavailable for this company and year.')).toBeVisible();
    await expect(page.getByLabel('Methane share')).toHaveCount(0);
  } finally {
    await request.patch(`${API_BASE}/me/preferences`, { headers, data: { language: 'en' } });
    await restoreTestCategories();
    const deleted = await request.delete(`${API_BASE}/subsidiaries/${id}`, { headers });
    expect(deleted.ok()).toBe(true);
  }
});
