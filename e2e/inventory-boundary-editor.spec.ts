import { expect, test } from '@playwright/test';
import type { BoundaryDeclarationDTO } from '@tonyai/shared-types';
import { ADMIN_EMAIL, API_BASE, AUDITOR_EMAIL, APPROVER_EMAIL, SUB, bearer, getAccessToken, login,
  seedTrInputsFixture, cleanupTrInputsFixture, E2E_TR_INPUTS_YEAR } from './helpers';

const year = E2E_TR_INPUTS_YEAR;
const url = `/inventory-boundary?year=${year}`;

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => seedTrInputsFixture());
test.afterAll(async () => cleanupTrInputsFixture());

test('a masterkey saves a company cell, closes the whole year with reasons and reopens it', async ({ page, request }) => {
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  const read = async (): Promise<BoundaryDeclarationDTO> => {
    const response = await request.get(`${API_BASE}/boundary-declarations/${year}`, { headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const readClosure = async () => (await read()).closures.find(c => !c.reopened);
  await login(page, ADMIN_EMAIL);
  await page.goto(url);
  const table = page.getByTestId('boundary-table');
  const cell = table.getByRole('checkbox', { name: /^Natural Gas for .*Logistics/i });
  await expect(cell).toBeEnabled();
  const included = await cell.isChecked();
  const close = page.getByRole('button', { name: `Close ${year}`, exact: true });
  const reopen = page.getByRole('button', { name: `Reopen ${year}`, exact: true });
  page.on('dialog', dialog => dialog.accept());
  try {
    await cell.click();
    await table.getByTestId('boundary-table-save').click();
    await expect.poll(async () => (await read()).cells.find(c => c.subsidiaryId === SUB.logistics && c.category === 'Natural Gas' && !c.locationId)?.applicability)
      .toBe(included ? 'excluded' : 'included');
    await close.click();
    const reasons = page.getByRole('textbox', { name: /^Reason for excluding/ });
    const count = await reasons.count();
    if (count > 1) await page.getByLabel('Common reason for exclusions').fill('Outside the test inventory');
    if (count > 0) await reasons.first().fill('Reviewed company exclusion');
    await close.click();
    await expect(reopen).toBeVisible();
    const closed = await readClosure();
    expect(closed?.scope).toBe('organisation');
    expect(closed?.exclusions).toHaveLength(count);
    if (count) expect(closed?.exclusions.some(c => c.reason === 'Reviewed company exclusion')).toBe(true);
    await expect(cell).toBeDisabled();
    const closedDeclaration = page.waitForResponse(response =>
      response.url().endsWith(`/boundary-declarations/${year}`) && response.ok());
    await page.goto(`/data-entry?subsidiaryId=${SUB.logistics}&year=${year}&category=Fugitive%20Gas`);
    await closedDeclaration;
    await expect(page.getByRole('button', { name: 'Edit annual gas composition' })).toHaveCount(0);
    await page.goto(url);
    await reopen.click();
    await page.getByLabel('Reason for reopening').fill('Correct the inventory');
    await reopen.click();
    await expect(cell).toBeEnabled();
    expect(await readClosure()).toBeUndefined();
  } finally {
    const closed = await readClosure();
    if (closed) await request.post(`${API_BASE}/year-closures/${closed.id}/reopen`, { headers, data: { reason: 'Restore the browser test year' } });
    const change = { subsidiaryId: SUB.logistics, locationId: null, category: 'Natural Gas', applicability: included ? 'included' : 'excluded' };
    const endpoint = `${API_BASE}/boundary-declarations/${year}/cells`;
    const response = await request.put(endpoint, { headers, data: change });
    const result = await response.json();
    if (result.requiresConfirmation) await request.put(endpoint, { headers, data: { ...change, confirmAffectedRecords: result.affectedRecords } });
  }
});

test('an auditor reads the declaration on a narrow screen and a company editor sees its own company', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, AUDITOR_EMAIL);
  await page.goto(url);
  await expect(page.getByTestId('boundary-table-read-only')).toBeVisible();
  await expect(page.getByTestId('boundary-table-save')).toHaveCount(0);
  await expect(page.getByRole('button', { name: `Close ${year}` })).toHaveCount(0);
  await page.context().clearCookies();
  await login(page, APPROVER_EMAIL, { membership: SUB.logistics });
  await page.goto(url);
  await expect(page.getByRole('checkbox', { name: /^Natural Gas for .*Logistics/i })).toBeEnabled();
  await expect(page.getByRole('button', { name: `Close ${year}` })).toHaveCount(0);
});

test('a masterkey in a child company edits only that company and cannot close the organisation year', async ({ page }) => {
  await login(page, ADMIN_EMAIL, { membership: SUB.logistics });
  await page.goto(url);
  await expect(page.getByTestId('boundary-table-row')).toHaveCount(1);
  await expect(page.getByRole('checkbox', { name: /^Natural Gas for .*Logistics/i })).toBeEnabled();
  await expect(page.getByRole('button', { name: `Close ${year}` })).toHaveCount(0);
});
