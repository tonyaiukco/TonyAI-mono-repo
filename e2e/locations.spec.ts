import { checkDeletionOnly } from './location-copy';
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  login, bearer, getAccessToken, cleanupE2ESubsidiaries,
  ADMIN_EMAIL, ENTRY_EMAIL, API_BASE, E2E_YEAR, E2E_PERIOD, EVIDENCE_FIXTURE,
  approveRecord, seenSubmittedAt,
  deleteCompanyWithFacilities, SUB,
  setTestCategory,
} from './helpers';

/**
 * WP16 PR 1 — the safety net under the locations work.
 *
 * Locations had full CRUD and zero end-to-end coverage. WP16's next two PRs put
 * locations into the create flow and a control panel, so the destructive edges
 * need pinning first.
 */

/**
 * These specs deliberately create subsidiaries the API now REFUSES to delete —
 * that refusal is the thing under test. So they are reclaimed the privileged
 * way, exactly as the global teardown does; otherwise they survive the run and
 * break every spec that asserts an absolute subsidiary count.
 */
test.afterAll(async ({ playwright }) => {
  const ctx = await playwright.request.newContext();
  try {
    await cleanupE2ESubsidiaries(ctx);
  } finally {
    await ctx.dispose();
  }
});

async function makeSubsidiary(request: import('@playwright/test').APIRequestContext, token: string, name: string) {
  const res = await request.post(`${API_BASE}/subsidiaries`, {
    headers: bearer(token),
    data: { legalName: name, tradingName: name, sector: 'E2E', geographyCode: 'TR', reportingStatus: 'active' },
  });
  expect(res.status()).toBe(201);
  return res.json();
}

test('a location with records cannot be deleted, and returns the inventory refusal', async ({ request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Loc Guard');
  try {
    const loc = await (await request.post(`${API_BASE}/locations`, {
      headers: bearer(token),
      data: { subsidiaryId: sub.id, name: 'E2E Guarded Site', geographyCode: 'UK', locationType: 'office' },
    })).json();

    // Before any record: deletable.
    const emptyDelete = await request.delete(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) });
    expect(emptyDelete.status()).toBe(200);

    const loc2 = await (await request.post(`${API_BASE}/locations`, {
      headers: bearer(token),
      data: { subsidiaryId: sub.id, name: 'E2E Guarded Site 2', geographyCode: 'UK', locationType: 'office' },
    })).json();
    await setTestCategory(request, bearer(token), sub.id, E2E_YEAR, 'Electricity');
    const rec = await (await request.post(`${API_BASE}/activity-records`, {
      headers: bearer(token),
      data: { subsidiaryId: sub.id, locationId: loc2.id, reportingYear: E2E_YEAR,
        reportingPeriod: E2E_PERIOD, periodValue: 'Q1', category: 'Electricity',
        activityValue: 100, activityUnit: 'kWh', varianceReason: null, input: null },
    })).json();

    // The record took the LOCATION's geography, not the subsidiary's.
    expect(rec.calculation.geographyCode).toBe('UK');

    const refused = await request.delete(`${API_BASE}/locations/${loc2.id}`, { headers: bearer(token) });
    expect(refused.status()).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'deletion_has_inventory' });

    // …and the record is untouched: still attached, still UK.
    const after = await (await request.get(`${API_BASE}/activity-records/${rec.id}`, { headers: bearer(token) })).json();
    expect(after.locationId).toBe(loc2.id);
    expect(after.calculation.geographyCode).toBe('UK');
  } finally {
    // service-role teardown reclaims `E2E Test Co*` even though the API refuses
  }
});

test('a subsidiary holding committed records cannot be deleted', async ({ request }) => {
  // The FK is ON DELETE CASCADE, so this used to DESTROY approved records,
  // their evidence and their targets, leaving one audit row about the
  // subsidiary and nothing about the inventory that went with it.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Sub Guard');
  await setTestCategory(request, bearer(token), sub.id, E2E_YEAR, 'Electricity');
  const rec = await (await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, locationId: null, reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD, periodValue: 'Q2', category: 'Electricity',
      activityValue: 5000, activityUnit: 'kWh', varianceReason: null, input: null },
  })).json();
  await request.post(`${API_BASE}/activity-records/${rec.id}/evidence`, {
    headers: bearer(token),
    multipart: { file: { name: 'guard.pdf', mimeType: 'application/pdf', buffer: readFileSync(EVIDENCE_FIXTURE) } },
  });
  await request.post(`${API_BASE}/activity-records/${rec.id}/submit`, { headers: bearer(token) });
  // Its approver approves it: the admin, a masterkey, as a self-approval.
  await approveRecord(request, rec.id);
  const approved = await request.get(`${API_BASE}/activity-records/${rec.id}`, { headers: bearer(token) });
  expect((await approved.json()).status).toBe('approved');

  const refused = await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) });
  expect(refused.status()).toBe(409);
  // The advice has to be one the user can follow: an approved record cannot be
  // deleted at all, so "delete the records first" would be a dead end.
  expect(await refused.json()).toMatchObject({ code: 'deletion_has_inventory' });

  const still = await request.get(`${API_BASE}/activity-records/${rec.id}`, { headers: bearer(token) });
  expect(still.status(), 'the approved record must survive the refused delete').toBe(200);
});

test('a stored review decision protects the company after the returned record is removed', async ({ request }) => {
  // `submitted` and `under_review` look terminal and are not — a reviewer sends
  // the record back and it becomes deletable, and so does the subsidiary. The
  // first cut of this guard lumped them in with `approved` and told the caller
  // to retire the entity as inactive, foreclosing an action the API grants.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Review Guard');
  await setTestCategory(request, bearer(token), sub.id, E2E_YEAR, 'Electricity');
  const rec = await (await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, locationId: null, reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD, periodValue: 'Q1', category: 'Electricity',
      activityValue: 42, activityUnit: 'kWh', varianceReason: null, input: null },
  })).json();
  await request.post(`${API_BASE}/activity-records/${rec.id}/evidence`, {
    headers: bearer(token),
    multipart: { file: { name: 'review.pdf', mimeType: 'application/pdf', buffer: readFileSync(EVIDENCE_FIXTURE) } },
  });
  expect((await request.post(`${API_BASE}/activity-records/${rec.id}/submit`, { headers: bearer(token) })).status()).toBe(200);

  const blocked = await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) });
  expect(blocked.status()).toBe(409);
  expect(await blocked.json()).toMatchObject({ code: 'deletion_has_inventory' });

  // The rejection stays in history after the returned record is removed.
  expect((await request.post(`${API_BASE}/activity-records/${rec.id}/reject`, {
    headers: bearer(token), data: { varianceReason: 'E2E: sent back', seenSubmittedAt: await seenSubmittedAt(request, token, rec.id) },
  })).status()).toBe(200);
  expect((await request.delete(`${API_BASE}/activity-records/${rec.id}`, { headers: bearer(token) })).status()).toBe(200);
  expect((await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) })).status()).toBe(409);
});

test('a company with record-free facilities is not deleted: each facility goes first, audited, then the company (inc26-group-tree, RD9)', async ({ request }) => {
  // The delete used to sweep record-free facilities with the company, one
  // audit row each. The group tree lists a facility as a node, and a node with
  // a facility is not deleted: the refusal names them, and each is deleted
  // through its own endpoint and audit row.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Facilities Block');
  const made = [];
  for (const name of ['E2E Facility A', 'E2E Facility B']) {
    made.push(await (await request.post(`${API_BASE}/locations`, {
      headers: bearer(token),
      data: { subsidiaryId: sub.id, name, geographyCode: 'TR', locationType: 'office' },
    })).json());
  }

  // The panel and the guard agree: the facilities block.
  const summary = await (await request.get(`${API_BASE}/subsidiaries/${sub.id}/summary`, {
    headers: bearer(token),
  })).json();
  expect(summary.locations).toBe(2);
  expect(summary.hasBlockingDependents).toBe(true);
  expect(summary.blockerCounts).toEqual([{ kind: 'locations', count: 2 }]);

  const refused = await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ code: 'deletion_has_children' });
  for (const loc of made) {
    expect((await request.get(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) })).status(), 'the facility stays').toBe(200);
  }

  for (const loc of made) {
    expect((await request.delete(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) })).status()).toBe(200);
    const audit = await (await request.get(
      `${API_BASE}/audit?entity=location&action=delete&entityId=${loc.id}`,
      { headers: bearer(token) },
    )).json();
    expect(audit.total, `one delete row for ${loc.name}`).toBe(1);
  }
  expect((await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) })).status()).toBe(200);
});

test('a facility holding a record blocks through the record and as a facility', async ({ request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Loc With Records');
  const loc = await (await request.post(`${API_BASE}/locations`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, name: 'E2E Held Site', geographyCode: 'UK', locationType: 'office' },
  })).json();
  await setTestCategory(request, bearer(token), sub.id, E2E_YEAR, 'Electricity');
  await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, locationId: loc.id, reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD, periodValue: 'Q3', category: 'Electricity',
      activityValue: 12, activityUnit: 'kWh', varianceReason: null, input: null },
  });

  const refused = await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ code: 'deletion_has_children' });
  expect((await request.get(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) })).status(), 'the location must survive the refused delete').toBe(200);

  // The stored calculation remains evidence for the facility and its company.
  const { items: records } = await (await request.get(
    `${API_BASE}/activity-records?subsidiaryId=${sub.id}`, { headers: bearer(token) },
  )).json();
  await request.delete(`${API_BASE}/activity-records/${records[0].id}`, { headers: bearer(token) });
  expect((await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) })).status()).toBe(409);
  expect((await request.delete(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) })).status()).toBe(409);
  expect((await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) })).status()).toBe(409);
});

test('a priced draft protects its site and company after removal', async ({ request }) => {
  // Walk the whole path: block, clear, delete — the advice can be followed.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Empty Guard');

  const loc = await (await request.post(`${API_BASE}/locations`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, name: 'E2E Disposable Site', geographyCode: 'UK', locationType: 'office' },
  })).json();
  await setTestCategory(request, bearer(token), sub.id, E2E_YEAR, 'Electricity');
  const draft = await (await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, locationId: loc.id, reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD, periodValue: 'Q3', category: 'Electricity',
      activityValue: 10, activityUnit: 'kWh', varianceReason: null, input: null },
  })).json();

  const blocked = await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) });
  expect(blocked.status()).toBe(409);
  expect(await blocked.json()).toMatchObject({ code: 'deletion_has_children' });

  expect(draft.calculation.tCo2e).toEqual(expect.any(Number));
  expect((await request.delete(`${API_BASE}/activity-records/${draft.id}`, { headers: bearer(token) })).status()).toBe(200);
  expect((await request.delete(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) })).status()).toBe(409);
  expect((await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) })).status()).toBe(409);
  expect((await request.get(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) })).status()).toBe(200);
});

test('locationName is a read-time field and never enters the audit trail', async ({ request }) => {
  // `audit_log` is append-only: a wrong value written here is permanent. Before
  // the read/audit split, a create whose locationId was set logged
  // `locationName: null`, and the next unrelated edit logged `null → "…"`,
  // dating a geography decision to a day nothing about the location changed.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Audit Guard');
  const loc = await (await request.post(`${API_BASE}/locations`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, name: 'E2E Audited Site', geographyCode: 'UK', locationType: 'office' },
  })).json();

  await setTestCategory(request, bearer(token), sub.id, E2E_YEAR, 'Electricity');
  const created = await (await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, locationId: loc.id, reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD, periodValue: 'Q4', category: 'Electricity',
      activityValue: 10, activityUnit: 'kWh', varianceReason: null, input: null },
  })).json();

  // Every read path agrees — including the 201 body and GET /:id, which used to
  // answer `null` because only `list` carried the join.
  expect(created.locationName).toBe('E2E Audited Site');
  const fetched = await (await request.get(`${API_BASE}/activity-records/${created.id}`, { headers: bearer(token) })).json();
  expect(fetched.locationName).toBe('E2E Audited Site');

  const audit = await (await request.get(
    `${API_BASE}/audit?entity=activity_record&action=create&entityId=${created.id}`,
    { headers: bearer(token) },
  )).json();
  const createRow = audit.items[0];
  expect(createRow.diff.after.locationId).toBe(loc.id);
  expect(createRow.diff.after).not.toHaveProperty('locationName');

  // Clean up in the order the guard requires.
  await request.delete(`${API_BASE}/activity-records/${created.id}`, { headers: bearer(token) });
  await request.delete(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) });
});

test('a standard user may not write locations', async ({ page, request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const entry = await getAccessToken(request, ENTRY_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Loc RBAC');

  const refused = await request.post(`${API_BASE}/locations`, {
    headers: bearer(entry),
    data: { subsidiaryId: sub.id, name: 'E2E Nope', geographyCode: 'TR', locationType: 'office' },
  });
  expect(refused.status()).toBe(403);

  // …and its own company's page offers no write controls to that role.
  await login(page, ENTRY_EMAIL);
  await page.goto(`/subsidiaries/${SUB.energy}`);
  await expect(page.getByText('Ankara Power Plant').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^\+ Add location$/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0);

  await deleteCompanyWithFacilities(request, token, sub.id);
});

test("editing a location on screen keeps its stored geography (Phase 3, item 09)", async ({ page, request }) => {
  // The form no longer shows a geography: an edit must send none, or a
  // location priced in another geography would silently move to its company's.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Geo Keep');
  const loc = await (await request.post(`${API_BASE}/locations`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, name: 'E2E Keep Site', geographyCode: 'UK', locationType: 'office' },
  })).json();
  try {
    expect(loc.geographyCode).toBe('UK');
    await login(page, ADMIN_EMAIL);
    await page.goto(`/subsidiaries/${sub.id}`);
    const menuTrigger = page.getByTestId('location-row').filter({ hasText: 'E2E Keep Site' }).locator('[aria-haspopup=menu]');
    await expect(menuTrigger).toHaveCount(1);
    await menuTrigger.click();
    await checkDeletionOnly(page.getByRole('menu'));
    await page.keyboard.press('Escape');
    await expect(menuTrigger).toBeFocused();
    await page.getByRole('button', { name: 'Edit' }).first().click();
    await page.getByLabel('City', { exact: true }).fill('Leeds');
    await page.getByRole('button', { name: 'Save location' }).first().click();
    await expect(page.getByTestId('location-row').filter({ hasText: 'E2E Keep Site' })).toContainText('Leeds');
    const after = await (await request.get(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) })).json();
    expect(after).toMatchObject({ city: 'Leeds', geographyCode: 'UK' });
  } finally {
    // Assert BOTH statuses: an unasserted teardown call is indistinguishable
    // from a working one.
    const locGone = await request.delete(`${API_BASE}/locations/${loc.id}`, { headers: bearer(token) });
    expect(locGone.status()).toBe(200);
    const subGone = await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) });
    expect(subGone.status()).toBe(200);
  }
});
