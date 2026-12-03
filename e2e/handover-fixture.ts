import { expect, type APIRequestContext, type Page } from '@playwright/test';
import en from '../apps/web/messages/en/users.json';
import tr from '../apps/web/messages/tr/users.json';
import type { HandoverItemDTO, UserSummaryDTO } from '@tonyai/shared-types';
import {
  ADMIN_EMAIL, API_BASE, CENTRAL_REPORTER_MEMBERSHIP, DUAL_EMAIL, ENTRY_EMAIL, SEED_ACCESS, SUB,
  bearer, getAccessToken, listAllPages, login,
} from './helpers';

export async function handoverPeople(request: APIRequestContext) {
  const adminToken = await getAccessToken(request, ADMIN_EMAIL);
  const admin = bearer(adminToken);
  const users = await listAllPages<UserSummaryDTO>(request, adminToken, '/users');
  const operator = users.find(u => u.email === DUAL_EMAIL)!;
  const reporter = users.find(u => u.email === ENTRY_EMAIL)!;
  const access = SEED_ACCESS.find(s => s.email === DUAL_EMAIL)!.companies;
  const change = await request.put(API_BASE + '/users/' + operator.id + '/access', {
    headers: admin, data: { access: [...access, { subsidiaryId: SUB.logistics, role: 'standard_user', categories: ['Electricity','Mobile Combustion'] }] },
  });
  expect(change.ok(), await change.text()).toBe(true);
  const reporterToken = await getAccessToken(request, ENTRY_EMAIL);
  const operatorToken = await getAccessToken(request, DUAL_EMAIL);
  return {
    admin, reporterToken, operatorToken, author: bearer(reporterToken, CENTRAL_REPORTER_MEMBERSHIP),
    company: bearer(operatorToken, SUB.logistics), operator, reporter,
    async withdraw() {
      const result = await request.put(API_BASE + '/users/' + reporter.id + '/central-reporter-grant', {
        headers: admin, data: { role: 'standard_user', categories: [], subsidiaryIds: [] },
      });
      expect(result.ok(), await result.text()).toBe(true);
    },
    async assign(page: Page, targetId: string, language: 'en' | 'tr' = 'en') {
      const copy = (language === 'tr' ? tr : en).handover;
      const pending = await listAllPages<HandoverItemDTO>(request, adminToken, '/work-handovers/pending');
      const item = pending.find(i => i.target.id === targetId)!;
      expect(item.assigneeId).toBeNull();
      await login(page, ADMIN_EMAIL);
      await page.goto('/users');
      const row = page.getByTestId('handover-' + item.id);
      await row.getByRole('button', { name: copy.choose }).click();
      await row.getByRole('combobox').click();
      await page.getByRole('option', { name: operator.fullName, exact: true }).click();
      await row.getByRole('button', { name: copy.assign, exact: true }).click();
      await expect(page.locator("[data-sonner-toast]").filter({ hasText: copy.assignedToast })).toBeVisible();
      await expect(row).toHaveCount(0);
      const assigned = await request.get(API_BASE + '/work-handovers/assigned', { headers: bearer(operatorToken, SUB.logistics) });
      expect(assigned.ok(), await assigned.text()).toBe(true);
      expect((await assigned.json()).items).toEqual(expect.arrayContaining([expect.objectContaining({ id: item.id, assigneeId: operator.id })]));
      return item;
    },
  };
}
