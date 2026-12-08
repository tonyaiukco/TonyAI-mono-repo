import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  ADMIN_EMAIL,
  APPROVER_EMAIL,
  API_BASE,
  AUDITOR_EMAIL,
  E2E_PERIOD,
  declareTestCategories, restoreTestCategories, loadOfficialTrForApproval, deleteRecordsAsService,
  SUB,
  approveRecord,
  bearer,
  bearerFor,
  createCommittedRecord,
  getAccessToken,
  login,
  switchUser,
  e2eActivityTypeFor,
} from './helpers';

/**
 * Withdrawing an approved figure (WP18 PR 2b) — the first UI for the only
 * irreversible write in the product.
 *
 * The API half shipped in PR 2a with unit tests and an RLS probe; what those
 * cannot show is whether a masterkey can actually reach it, whether anyone
 * else is offered it, and whether the numbers on screen follow. All three are
 * asserted here against the running stack.
 *
 * Logistics uses an official Turkish fuel edition in a dedicated reporting year.
 * Each test owns a quarter so the withdrawn record and its replacement remain distinguishable.
 */

const VOID_YEAR = 2024;
const created: string[] = [];
test.beforeAll(async ({ request }) => {
  await loadOfficialTrForApproval();
  await declareTestCategories(request, SUB.logistics, VOID_YEAR, ['Fuel']);
});
test.afterEach(async ({ request }) => {
  if (created.length) await deleteRecordsAsService(request, created.splice(0));
});
test.afterAll(restoreTestCategories);

const ACTIVITY_VALUE = 77_777;
const REASON = 'Duplicate of the site-level invoice for the same quarter.';

/** Create an approved figure to withdraw — `approved` is the one status the
 *  void path accepts. Created by APPROVER, the super_admin granted Logistics, so its
 *  approver is the masterkey (`recordApprover`): ADMIN approves it, and the
 *  figure carries two people, not one masterkey deciding its own entry. */
async function arrangeApproved(
  request: APIRequestContext,
  periodValue: string,
): Promise<string> {
  const token = await getAccessToken(request, APPROVER_EMAIL);
  const id = await createCommittedRecord(request, token, {
    subsidiaryId: SUB.logistics,
    category: 'Fuel',
    reportingYear: VOID_YEAR,
    periodValue,
    activityValue: ACTIVITY_VALUE,
    activityUnit: 'litres',
  });
  created.push(id);
  await approveRecord(request, id);
  return id;
}

/** Open the ledger row for the arranged record and return the drawer. */
async function openRecord(page: Page, periodValue: string) {
  await page.goto(`/emissions?year=${VOID_YEAR}`);
  await page.getByRole('tab', { name: 'History' }).click();
  // Narrowed by subsidiary first: the ledger is unfiltered and the seed puts a
  // hundred monthly rows in it.
  await page
    .getByPlaceholder('Search by subsidiary, category, period, or note...')
    .fill('TonyAI Logistics');
  await page.getByRole('row').filter({ hasText: periodValue }).first().click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('Record Detail')).toBeVisible();
  return drawer;
}

/** Fill the reason and drive both steps of the withdrawal. */
async function withdraw(page: Page, drawer: ReturnType<Page['getByRole']>) {
  await drawer.getByLabel(/^Reason \(required/).fill(REASON);
  await drawer.getByRole('button', { name: 'Withdraw from inventory' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Withdraw', exact: true })
    .click();
}

test('a masterkey withdraws an approved figure, and the record agrees', async ({
  page,
  request,
}) => {
  const recordId = await arrangeApproved(request, 'Q1');
  await login(page, ADMIN_EMAIL);
  const drawer = await openRecord(page, 'Q1');

  // Which entity the figure belongs to. The ledger has no column for it, so a
  // whole-company row and its site twin are distinguishable here and nowhere
  // else — and choosing between exactly that pair is what this control is for.
  // `exact` matters here: the drawer now also states what the anomaly rule was
  // able to compare this figure against, and that sentence names the reporting
  // entity in prose. A substring match resolved to two elements and failed in
  // strict mode — the same duplicate-label hazard `pickByFieldLabel` carries.
  await expect(drawer.getByText('Reporting Entity', { exact: true })).toBeVisible();
  await expect(drawer.getByText('Whole subsidiary', { exact: true })).toBeVisible();

  // The live region has to EXIST before the first keystroke. A node inserted at
  // the same instant as its message is not announced, and a prior session
  // shipped exactly that (a `hidden`-toggled region). Asserting only that the
  // message becomes visible passes just as well for a conditionally-mounted
  // paragraph, so the regression would come back silently.
  await expect(drawer.locator('[role="status"]')).toHaveCount(1);

  // The reason gate, before the happy path: the server enforces ten
  // characters, and a client that disagreed would let the user watch a request
  // fail for a rule the form said they had met.
  const reasonBox = drawer.getByLabel(/^Reason \(required/);
  const trigger = drawer.getByRole('button', { name: 'Withdraw from inventory' });
  await expect(trigger).toBeDisabled();
  await reasonBox.fill('too short');
  await expect(drawer.getByText(/at least 10 characters/)).toBeVisible();
  await expect(trigger).toBeDisabled();

  await reasonBox.fill(REASON);
  await expect(trigger).toBeEnabled();
  await trigger.click();

  // The confirmation names the tonnage rather than asking "are you sure?" —
  // the number is the only thing the user can check the click against.
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText(/This removes [\d.,]+ tCO₂e from the inventory/);
  await expect(confirm).toContainText(/cannot be undone/);
  await expect(confirm).toContainText(`Q1 ${VOID_YEAR}`);
  // And it names WHICH record. "this entity" with no antecedent is what let the
  // first live use of the void endpoint withdraw the wrong half of a pair.
  await expect(confirm).toContainText('TonyAI Logistics');
  await expect(confirm).toContainText('Whole subsidiary');
  await expect(confirm).toContainText('Stationary combustion');
  await confirm.getByRole('button', { name: 'Withdraw', exact: true }).click();

  // The toast says how far the inventory moved.
  await expect(
    page.getByText(/Withdrawn — [\d.,]+ tCO₂e left the inventory/),
  ).toBeVisible();

  // The drawer stays open on the withdrawn record, showing the stored reason
  // verbatim — the only confirmation the text was recorded as typed.
  await expect(drawer.getByText('Why this figure was withdrawn')).toBeVisible();
  await expect(drawer.getByText(REASON)).toBeVisible();

  // ...and the author is STILL named. This is the `/emissions` half of a defect
  // three review seats found: the void response is written into `records` AND
  // `selectedRecord` while the drawer deliberately stays open, so when the
  // actor names were optional they vanished here — "Entered by —" on the
  // confirmation of the one irreversible act in the product. The names are
  // required now, so a write response cannot omit them.
  await expect(drawer.getByText('Entered by')).toBeVisible();
  // Every actor is named, and the counts are the assertion. The super_admin
  // entered the figure; the masterkey approved it (a super_admin's record is
  // the masterkey's to decide, `recordApprover`) and withdrew it. A screen
  // naming the viewer instead of each actor would count three "Tony Admin".
  // `toBeVisible()` on the doubled name is a strict-mode violation, so do not
  // "fix" it with .first().
  await expect(drawer.getByText('Tony Admin')).toHaveCount(2);
  await expect(drawer.getByText('Arda Approver')).toHaveCount(1);

  // And the server agrees. Without this the test would pass on a UI that
  // rendered an optimistic result and dropped the request.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const res = await request.get(`${API_BASE}/activity-records/${recordId}`, {
    headers: bearer(token),
  });
  expect(res.ok()).toBe(true);
  const record = await res.json();
  expect(record.status).toBe('voided');
  expect(record.voidReason).toBe(REASON);
  expect(record.voidedAt).toBeTruthy();

  // The audit row is the ONLY surviving account of the figure that left the
  // inventory — the row keeps its snapshot, but the trail is what an auditor
  // reads. Nothing anywhere asserted it: the API spec checks the update
  // payload, and `audit-trail.spec.ts` has no void in it at all.
  const trail = await request.get(
    `${API_BASE}/audit?entity=activity_record&action=void&entityId=${recordId}`,
    { headers: bearer(token) },
  );
  expect(trail.ok()).toBe(true);
  const { items } = await trail.json();
  expect(items).toHaveLength(1);
  expect(items[0].action).toBe('void');
  expect(items[0].diff.voidReason).toBe(REASON);
  expect(items[0].diff.transition).toEqual({ from: 'approved', to: 'voided' });
  // The withdrawn figure itself, carried in the before-snapshot. Without it the
  // trail records that something was withdrawn but not what.
  expect(items[0].diff.before.status).toBe('approved');
  expect(items[0].diff.before.calculation.tCo2e).toBeGreaterThan(0);
});

test('the withdrawn figure is no longer included, and its slot reopens', async ({
  page,
  request,
}) => {
  await arrangeApproved(request, 'Q2');
  const token = await getAccessToken(request, ADMIN_EMAIL);

  // Measure the inventory from the same endpoint the page reads.
  const before = await request.get(`${API_BASE}/emissions/summary?year=${VOID_YEAR}`, {
    headers: bearer(token),
  });
  const totalBefore = (await before.json()).totals.total as number;

  await login(page, ADMIN_EMAIL);
  await withdraw(page, await openRecord(page, 'Q2'));
  await expect(page.getByText(/left the inventory/)).toBeVisible();

  const after = await request.get(`${API_BASE}/emissions/summary?year=${VOID_YEAR}`, {
    headers: bearer(token),
  });
  const totalAfter = (await after.json()).totals.total as number;
  // `voided` is absent from COUNTED_STATUSES, so the figure leaves every total.
  // Asserting that it MOVED, not merely that the call succeeded.
  expect(totalAfter).toBeLessThan(totalBefore);

  // The other half of the capability, and the half with no visible trace: the
  // uniqueness index excludes voided rows, so the tuple is free again. A
  // withdrawal that left the slot occupied would mean this entity could never
  // report this quarter again — strictly worse than the wrong number.
  const replacement = await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: {
      subsidiaryId: SUB.logistics,
      locationId: null,
      reportingYear: VOID_YEAR,
      reportingPeriod: E2E_PERIOD,
      periodValue: 'Q2',
      category: 'Fuel',
      // The voided record's own fuel (createCommittedRecord's default): the
      // slot freed by the void is the diesel one (LP3-03).
      activityType: e2eActivityTypeFor('Fuel'),
      activityValue: 1_234,
      activityUnit: 'litres',
      varianceReason: null,
      input: null,
    },
  });
  expect(replacement.status()).toBe(201);
  created.push((await replacement.json()).id);
});

test('an auditor is not offered the control, and is refused if they ask anyway', async ({
  page,
  request,
}) => {
  const recordId = await arrangeApproved(request, 'Q3');
  await login(page, ADMIN_EMAIL);

  // Prove the control exists for the seat that has it, so the absence below is
  // about the role and not about the locator having gone stale.
  const asAdmin = await openRecord(page, 'Q3');
  await expect(
    asAdmin.getByRole('button', { name: 'Withdraw from inventory' }),
  ).toBeVisible();

  // The drawer is modal — it covers the sidebar, and `switchUser` clicks Sign
  // out there.
  await page.keyboard.press('Escape');
  await expect(asAdmin).toBeHidden();

  await switchUser(page, AUDITOR_EMAIL);
  const asAuditor = await openRecord(page, 'Q3');
  // The auditor reads the whole organisation and changes nothing, so the
  // service answers their void with a 403. Rendering a button that always
  // fails would teach the seat to distrust the screen.
  await expect(
    asAuditor.getByRole('button', { name: 'Withdraw from inventory' }),
  ).toHaveCount(0);
  // The record is still fully readable — this is a missing control, not a
  // hidden record.
  await expect(asAuditor.getByText('Methodology & Factor')).toBeVisible();

  // And the guard is real, not merely unrendered. Everything above is about
  // what a screen shows; this is the privilege-escalation probe — a genuine
  // auditor token against the live route, through the wired guard, the
  // controller and the DTO. Until this existed the 403 was proven only against
  // a mocked `user` object in a unit test, which cannot tell you the pipeline
  // is assembled the way the mock assumes.
  const auditorToken = await getAccessToken(request, AUDITOR_EMAIL);
  const refused = await request.post(`${API_BASE}/activity-records/${recordId}/void`, {
    headers: bearer(auditorToken),
    data: { voidReason: 'An auditor should never be able to do this.' },
  });
  expect(refused.status()).toBe(403);
  // Nor may the super_admin who entered it: void is the masterkey's alone.
  // Under its role in TonyAI Logistics, the record's company (phase3 design D3), so
  // the refusal is the role's and not a membership that cannot see the record.
  const byAuthor = await request.post(`${API_BASE}/activity-records/${recordId}/void`, {
    headers: bearerFor(await getAccessToken(request, APPROVER_EMAIL), SUB.logistics),
    data: { voidReason: 'A super admin may not withdraw a figure.' },
  });
  expect(byAuthor.status()).toBe(403);

  // The refusals changed nothing: read it back as the admin.
  const adminToken = await getAccessToken(request, ADMIN_EMAIL);
  const after = await request.get(`${API_BASE}/activity-records/${recordId}`, {
    headers: bearer(adminToken),
  });
  expect((await after.json()).status).toBe('approved');
});
