import { test, expect } from '@playwright/test';
import {
  ADMIN_EMAIL,
  API_BASE,
  approveRecord,
  attachEvidence,
  cleanupE2ESubsidiaries,
  disposableDashboardCompany,
  login,
  setTestCategory,
} from './helpers';

// Water has no calculation. The normal approval chain is sufficient for its monthly obligation.
test('annual Water stays pending until approval', async ({ page, request }) => {
  const { id, headers, name, guard, token } = await disposableDashboardCompany(request, 'TR');
  try {
    await guard();
    await setTestCategory(request, headers, id, 2026, 'Electricity');
    await guard();
    const choice = await request.put(API_BASE + '/boundary-declarations/2026/companies/' + id + '/water', {
      headers,
      data: { selected: true, expectedSelected: null },
    });
    expect(choice.ok(), await choice.text()).toBe(true);
    await guard();
    const draft = await request.post(API_BASE + '/activity-records', {
      headers,
      data: {
        subsidiaryId: id,
        reportingYear: 2026,
        reportingPeriod: 'monthly',
        periodValue: 'January',
        category: 'Water',
        activityUnit: 'cubic_metres',
        activityValue: 41,
      },
    });
    expect(draft.status(), await draft.text()).toBe(201);
    const record = (await draft.json()).id;
    await guard();
    await attachEvidence(request, token, record);
    await guard();
    await attachEvidence(request, token, record);
    await guard();
    const submit = await request.post(API_BASE + '/activity-records/' + record + '/submit', { headers });
    expect(submit.ok(), await submit.text()).toBe(true);
    await login(page, ADMIN_EMAIL);
    await page.goto('/?year=2026&subsidiaryId=' + id + '&category=Water');
    const cell = page.getByRole('button', { name: name + ' · Water' });
    await expect(cell).toHaveAccessibleName(/Annual · 0 \/ 12/);
    await cell.click();
    const pending = page.getByRole('dialog').locator('section').last();
    await expect(pending).toContainText('January');
    await expect(pending.getByRole('link')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await guard();
    await approveRecord(request, record);
    await page.reload();
    await expect(cell).toHaveAccessibleName(/Annual · 1 \/ 12/);
    await cell.click();
    await expect(pending).toContainText('No items');
  } finally {
    await cleanupE2ESubsidiaries(request, id);
  }
});
