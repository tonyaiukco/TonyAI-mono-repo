import { DEFAULT_PAGE_LIMIT } from '@tonyai/shared-types';
import { test, expect } from '@playwright/test';
import tr from '../apps/web/messages/tr/users.json';
import en from '../apps/web/messages/en/users.json';
import enReview from '../apps/web/messages/en/review.json';
import trReview from '../apps/web/messages/tr/review.json';
import enTrail from '../apps/web/messages/en/recordTrail.json';
import trTrail from '../apps/web/messages/tr/recordTrail.json';
import { readFileSync } from 'node:fs';
import { API_BASE, ADMIN_EMAIL, bearer, getAccessToken, DUAL_EMAIL, login, SUB, CENTRAL_REPORTER_MEMBERSHIP, EVIDENCE_FIXTURE, attachEvidence, approveRecord, recordDeciderEmail, membershipFor, cleanupE2ELocations, resetSeedLanguages, resetSeedAccess } from './helpers';
import { handoverPeople } from './handover-fixture';

test.afterEach(async ({ request }) => {
  await resetSeedLanguages(request);
  await cleanupE2ELocations(request);
  await resetSeedAccess(request);
});

for (const language of ['en', 'tr'] as const) test(`a March site can submit while Ankara awaits an operator (${language})`, async ({ request, page, browser }) => {
  test.setTimeout(180000);
  const people = await handoverPeople(request);
  const copy = (language === 'en' ? en : tr).handover;
  for (const headers of [people.admin, people.company]) {
    const set = await request.patch(API_BASE + '/me/preferences', { headers, data: { language } });
    expect(set.ok(), await set.text()).toBe(true);
  }
  const total = async () => {
    const result = await request.get(API_BASE + '/emissions/summary?year=2025&subsidiaryId=' + SUB.logistics, { headers: people.admin });
    expect(result.ok(), await result.text()).toBe(true);
    return (await result.json()).totals.total as number;
  };
  const queue = async () => {
    const result = await request.get(API_BASE + '/activity-records/metadata?status=submitted,under_review&subsidiaryId=' + SUB.logistics, { headers: people.admin });
    expect(result.ok(), await result.text()).toBe(true);
    return (await result.json()).total as number;
  };
  async function site(name: string) {
    const res = await request.post(API_BASE + '/locations', { headers: people.admin,
      data: { subsidiaryId: SUB.logistics, name: 'E2E Handover ' + name, geographyCode: 'TR', locationType: 'office' } });
    expect(res.ok(), await res.text()).toBe(true);
    return (await res.json()).id as string;
  }
  async function record(locationId: string, headers: Record<string, string>) {
    const res = await request.post(API_BASE + '/activity-records', { headers, data: { subsidiaryId: SUB.logistics, locationId,
      reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'March', category: 'Electricity', activityValue: 100, activityUnit: 'kWh' } });
    expect(res.ok(), await res.text()).toBe(true);
    return (await res.json()).id as string;
  }
  async function send(id: string) {
    const res = await request.post(API_BASE + '/activity-records/' + id + '/submit', { headers: people.company, data: {} });
    expect(res.ok(), await res.text()).toBe(true);
    return res.json();
  }
  const ankara = await record(await site('Ankara'), people.author);
  await attachEvidence(request, people.reporterToken, ankara, CENTRAL_REPORTER_MEMBERSHIP);
  const evidence = async () => {
    const res = await request.get(API_BASE + '/activity-records/' + ankara + '/evidence', { headers: people.admin });
    expect(res.ok(), await res.text()).toBe(true);
    return (await res.json() as { items: { id: string }[] }).items;
  };
  const firstEvidence = (await evidence()).map(f => f.id);
  expect(firstEvidence).toHaveLength(1);
  await people.withdraw();
  const denied = await request.patch(API_BASE + '/activity-records/' + ankara, { headers: people.company, data: { activityValue: 101 } });
  expect(denied.status()).toBe(403);
  const izmir = await record(await site('Izmir'), people.company);
  await attachEvidence(request, people.operatorToken, izmir, SUB.logistics);
  const baseline = await total();
  const initialQueue = await queue();
  const submitted = await send(izmir);
  expect(submitted).toMatchObject({ id: izmir, status: 'submitted' });
  const afterIzmir = await total();
  expect(afterIzmir).toBeCloseTo(baseline + submitted.calculation.tCo2e, 6);
  expect(await queue()).toBe(initialQueue + 1);
  const item = await people.assign(page, ankara, language);
  await page.goto('/audit');
  const assignedEvent = page.locator('table tbody tr').first();
  await assignedEvent.click();
  const trailWords = language === 'en' ? enTrail : trTrail;
  const marked = page.getByTestId('record-trail').locator('[data-kind="handover_assignment"][data-marked="true"]');
  await expect(marked).toContainText(trailWords.kinds.handover_assignment);
  expect(await total()).toBeCloseTo(afterIzmir, 6);
  expect(await queue()).toBe(initialQueue + 1);
  const operatorContext = await browser.newContext({ baseURL: 'http://localhost:3000' });
  try {
    const editor = await operatorContext.newPage();
    await login(editor, DUAL_EMAIL, { membership: SUB.logistics });
    await editor.goto('/data-entry');
    await editor.getByRole('button', { name: copy.mine, exact: true }).click();
    await editor.getByTestId('handover-' + item.id).getByRole('button', { name: copy.open, exact: true }).click();
    await expect(editor.getByTestId('edit-mode-band')).toBeVisible();
  } finally { await operatorContext.close(); }
  if (process.env.HANDOVER_OLD_API_PORT) {
    const port = Number(process.env.HANDOVER_OLD_API_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local rehearsal port');
    const old = 'http://127.0.0.1:' + port + '/api/v1';
    const edit = await request.patch(old + '/activity-records/' + ankara, { headers: people.company, data: { activityValue: 101 } });
    expect(edit.status()).toBe(403);
    const existing = await request.get(API_BASE + '/activity-records/' + izmir, { headers: people.company });
    const duplicate = await request.post(old + '/activity-records', { headers: people.company,
      data: { subsidiaryId: SUB.logistics, locationId: (await existing.json()).locationId,
        reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'March', category: 'Electricity', activityValue: 100, activityUnit: 'kWh' } });
    expect(duplicate.status()).toBe(409);
  }
  const upload = await request.post(API_BASE + '/activity-records/' + ankara + '/evidence', { headers: people.company,
    multipart: { file: { name: 'extra.pdf', mimeType: 'application/pdf', buffer: Buffer.concat([readFileSync(EVIDENCE_FIXTURE), Buffer.from('\n% Second invoice\n')]) } } });
  expect(upload.ok(), await upload.text()).toBe(true);
  expect(await send(ankara)).toMatchObject({ id: ankara, createdBy: people.reporter.id, submittedBy: people.operator.id, evidenceCount: 2 });
  expect((await evidence()).map(f => f.id)).toEqual(expect.arrayContaining(firstEvidence));
  const decider = await recordDeciderEmail(request, ankara);
  const membership = membershipFor(decider, SUB.logistics);
  const reviewerToken = await getAccessToken(request, decider);
  const preference = await request.patch(API_BASE + '/me/preferences', {
    headers: bearer(reviewerToken, membership), data: { language },
  });
  expect(preference.ok()).toBe(true);
  const reviewContext = await browser.newContext({ baseURL: 'http://localhost:3000' });
  try {
    const review = await reviewContext.newPage();
    await login(review, decider, { membership });
    await review.goto('/review');
    await review.locator('table tbody tr').filter({ hasText: 'E2E Handover Ankara' }).click();
    const sheet = review.getByRole('dialog');
    const labels = (language === 'en' ? enReview : trReview).sheet;
    await expect(sheet.getByText(labels.enteredBy, { exact: true }).locator('+ span')).toContainText(people.reporter.fullName);
    await expect(sheet.getByText(labels.submittedBy, { exact: true }).locator('+ span')).toContainText(people.operator.fullName);
  } finally { await reviewContext.close(); }
  await approveRecord(request, ankara);
});

for (const language of ['en','tr'] as const) test(`pending work handles paging, no recipient and a stale choice (${language})`, async ({ page, request }) => {
  const copy = (language === 'en' ? en : tr).handover;
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const preference = await request.patch(API_BASE + '/me/preferences', { headers: bearer(token), data: { language } });
  expect(preference.ok()).toBe(true);
  const first = 'bbbbbbbb-0000-4000-8000-000000000001';
  const second = 'bbbbbbbb-0000-4000-8000-000000000002';
  const choice = 'bbbbbbbb-0000-4000-8000-000000000003';
  const item = (id: string) => ({ id, revision: 1, subsidiaryId: SUB.logistics, categories: ['Electricity'], createdBy: choice,
    assigneeId: null, status: 'draft', target: { kind: 'record', id }, label: id === first ? 'Ankara' : 'Izmir' });
  let fail = true;
  await page.route('**/work-handovers/pending*', async route => {
    if (fail) { await route.fulfill({ status: 503, json: { code: 'internal_error' } }); return; }
    const next = new URL(route.request().url()).searchParams.has('cursor');
    await route.fulfill({ json: { limit: DEFAULT_PAGE_LIMIT, items: [item(next ? second : first)], nextCursor: next ? null : 'next' } });
  });
  await page.route('**/work-handovers/*/recipients*', route => route.fulfill({
    json: { limit: DEFAULT_PAGE_LIMIT, items: route.request().url().includes(first) ? [] : [{ id: choice, displayName: 'Test operator' }], nextCursor: null },
  }));
  await page.route('**/work-handovers/*/assignment', route => route.fulfill({
    status: 409, json: { statusCode: 409, code: 'handover_revision_conflict', message: 'Changed', params: { currentRevision: 2 } },
  }));
  await login(page, ADMIN_EMAIL);
  await page.goto('/users');
  const panel = page.getByRole('region', { name: copy.pending });
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(page.locator('[data-sonner-toast][data-type="error"]').first()).toBeVisible();
  fail = false;
  await panel.getByRole('button', { name: copy.refresh }).click();
  const a = page.getByTestId('handover-' + first);
  await a.getByRole('button', { name: copy.choose }).click();
  await expect(a.getByRole('combobox')).toContainText(copy.noRecipients);
  await panel.getByRole('button', { name: copy.more }).click();
  const b = page.getByTestId('handover-' + second);
  await b.getByRole('button', { name: copy.choose }).click();
  await b.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Test operator', exact: true }).click();
  await b.getByRole('button', { name: copy.assign, exact: true }).click();
  await expect(b.getByRole('alert')).toBeVisible();
  const error = await b.getByRole('alert').evaluate(el => el.firstChild?.textContent);
  expect(error).toBeTruthy();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: error! })).toBeVisible();
  await b.getByRole('button', { name: copy.refresh }).click();
  await expect(b).toHaveCount(0);
});
