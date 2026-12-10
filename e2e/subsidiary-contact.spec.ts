import { test, expect } from '@playwright/test';
import {
  bearer, getAccessToken, cleanupE2ESubsidiaries,
  lockPeriod,
  ADMIN_EMAIL, ENTRY_EMAIL, API_BASE, E2E_YEAR, E2E_PERIOD,
  listAllPages,
  deleteCompanyWithFacilities,
  setTestCategory,
} from './helpers';

/**
 * WP16 PR 2a — the contract half of the subsidiary control panel (round-1 UAT
 * SUB-2). No UI yet; PR 2b builds `/subsidiaries/[id]` on top of this.
 */

test.afterAll(async ({ playwright }) => {
  const ctx = await playwright.request.newContext();
  try {
    await cleanupE2ESubsidiaries(ctx);
  } finally {
    await ctx.dispose();
  }
});

async function makeSubsidiary(
  request: import('@playwright/test').APIRequestContext,
  token: string,
  name: string,
  extra: Record<string, unknown> = {},
) {
  const res = await request.post(`${API_BASE}/subsidiaries`, {
    headers: bearer(token),
    data: { legalName: name, tradingName: name, sector: 'E2E', geographyCode: 'TR', reportingStatus: 'active', ...extra },
  });
  expect(res.status()).toBe(201);
  return res.json();
}

test('contact details round-trip, and can be cleared once set', async ({ request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Contact', {
    designatedPerson: 'Aylin Demir',
    contactEmail: 'aylin.demir@example.com',
    contactPhone: '+90 555 000 0001',
  });
  expect(sub.contactEmail).toBe('aylin.demir@example.com');
  expect(sub.contactPhone).toBe('+90 555 000 0001');

  const patched = await (await request.patch(`${API_BASE}/subsidiaries/${sub.id}`, {
    headers: bearer(token),
    data: { contactEmail: 'esg@example.com' },
  })).json();
  expect(patched.contactEmail).toBe('esg@example.com');
  // The untouched field survives a partial patch — the `!== undefined`
  // discipline, exercised against the real database rather than a mock.
  expect(patched.contactPhone).toBe('+90 555 000 0001');
  expect(patched.designatedPerson).toBe('Aylin Demir');

  // Clearing must be possible and must be distinguishable from "not provided".
  const cleared = await (await request.patch(`${API_BASE}/subsidiaries/${sub.id}`, {
    headers: bearer(token),
    data: { contactEmail: null },
  })).json();
  expect(cleared.contactEmail).toBeNull();
  expect(cleared.contactPhone).toBe('+90 555 000 0001');

  // A blank is stored as null, not as an empty string: otherwise the column
  // ends up with three spellings of "no phone" and a panel renders '' where it
  // should render its empty state.
  const blanked = await (await request.patch(`${API_BASE}/subsidiaries/${sub.id}`, {
    headers: bearer(token),
    data: { contactPhone: '   ' },
  })).json();
  expect(blanked.contactPhone).toBeNull();

  // …and surrounding whitespace is trimmed rather than stored.
  const padded = await (await request.patch(`${API_BASE}/subsidiaries/${sub.id}`, {
    headers: bearer(token),
    data: { contactPhone: '  +44 7700 900002  ' },
  })).json();
  expect(padded.contactPhone).toBe('+44 7700 900002');

  await deleteCompanyWithFacilities(request, token, sub.id);
});

test('a malformed address is refused before it reaches the column', async ({ request }) => {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const bad = await request.post(`${API_BASE}/subsidiaries`, {
    headers: bearer(token),
    data: { legalName: 'E2E Test Co Bad Email', geographyCode: 'TR', contactEmail: 'aylin' },
  });
  expect(bad.status()).toBe(400);

  // …and an undeclared field is a visible 400, not a silent drop
  // (`whitelist + forbidNonWhitelisted`).
  const unknown = await request.post(`${API_BASE}/subsidiaries`, {
    headers: bearer(token),
    data: { legalName: 'E2E Test Co Unknown Key', geographyCode: 'TR', contactMobile: '+90 555' },
  });
  expect(unknown.status()).toBe(400);
});

test('summary counts every dependent, and agrees with the delete guard', async ({ request }) => {
  // The whole point of extracting the counter: a panel that worked out the
  // blockers itself would eventually disagree with the endpoint that actually
  // refuses. This walks the tiers and checks both answers each time.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const sub = await makeSubsidiary(request, token, 'E2E Test Co Summary');

  const read = async () =>
    (await request.get(`${API_BASE}/subsidiaries/${sub.id}/summary`, { headers: bearer(token) })).json();
  const deleteStatus = async () =>
    (await request.delete(`${API_BASE}/subsidiaries/${sub.id}`, { headers: bearer(token) })).status();

  // Empty: everything zero, and the guard would let it go.
  let s = await read();
  expect(s).toMatchObject({
    subsidiaryId: sub.id,
    locations: 0, terminalRecords: 0, reviewRecords: 0, openRecords: 0,
    periodLocks: 0, targets: 0, denominators: 0, hasBlockingDependents: false,
  });

  // One location: counted, and a blocker since the group tree (inc26-group-tree,
  // RD9): a company with a facility is not deleted, and the summary agrees.
  const loc = await (await request.post(`${API_BASE}/locations`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, name: 'E2E Summary Site', geographyCode: 'TR', locationType: 'office' },
  })).json();
  s = await read();
  expect(s.locations).toBe(1);
  expect(s.hasBlockingDependents).toBe(true);
  expect(s.blockerCounts).toEqual([{ kind: 'locations', count: 1 }]);
  expect(await deleteStatus(), 'summary and guard must agree').toBe(409);

  // A draft record moves the open tier, not the terminal one.
  await setTestCategory(request, bearer(token), sub.id, E2E_YEAR, 'Electricity');
  const rec = await (await request.post(`${API_BASE}/activity-records`, {
    headers: bearer(token),
    data: { subsidiaryId: sub.id, locationId: loc.id, reportingYear: E2E_YEAR,
      reportingPeriod: E2E_PERIOD, periodValue: 'Q1', category: 'Electricity',
      activityValue: 10, activityUnit: 'kWh', varianceReason: null, input: null },
  })).json();
  s = await read();
  expect(s).toMatchObject({ openRecords: 1, reviewRecords: 0, terminalRecords: 0 });
  expect(s.hasBlockingDependents).toBe(true);
  expect(await deleteStatus(), 'summary and guard must agree').toBe(409);

  // A period lock, on a period this subsidiary has no record in. Non-negotiable
  // coverage: the seed ships ZERO period locks, so every other assertion about
  // `periodLocks` compares 0 to 0 — and dropping `subsidiaryId` from that one
  // count survived the entire suite. Because the counter is shared with the
  // delete guard, an unscoped version would make EVERY subsidiary permanently
  // undeletable the moment one lock exists anywhere in the database.
  const lockId = await lockPeriod(request, token, { subsidiaryId: sub.id, periodValue: 'Q4' });
  s = await read();
  expect(s.periodLocks, 'the lock must be counted, and counted for THIS subsidiary').toBe(1);

  // Its blast radius is the point: an unscoped count would also report this
  // lock against an unrelated subsidiary.
  const other = await makeSubsidiary(request, token, 'E2E Test Co Summary Neighbour');
  const neighbour = await (await request.get(`${API_BASE}/subsidiaries/${other.id}/summary`, {
    headers: bearer(token),
  })).json();
  expect(neighbour.periodLocks, 'a lock on one subsidiary is not a lock on another').toBe(0);
  expect(neighbour.hasBlockingDependents).toBe(false);
  expect(await deleteCompanyWithFacilities(request, token, other.id)).toBe(200);

  // Removing the live record clears the open tier. Its calculation remains in the audit history.
  expect((await request.delete(`${API_BASE}/period-locks/${lockId}`, { headers: bearer(token) })).status()).toBe(200);
  expect((await request.delete(`${API_BASE}/activity-records/${rec.id}`, { headers: bearer(token) })).status()).toBe(200);
  s = await read();
  expect(s.blockerCounts).toEqual([{ kind: 'locations', count: 1 }]);
  expect(await deleteStatus()).toBe(409);
  const site = `${API_BASE}/locations/${loc.id}`;
  const preview = await request.get(`${site}/deletion-preview`, { headers: bearer(token) });
  expect(preview.status()).toBe(200);
  expect((await preview.json()).decision).toMatchObject({
    allowed: false, reason: 'deletion_has_inventory', protected: expect.arrayContaining(['calculation']),
  });
  const refused = await request.delete(site, { headers: bearer(token) });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ code: 'deletion_has_inventory' });
});

test('summary tells a non-admin nothing they could not already count themselves', async ({ request }) => {
  // The justification for leaving this endpoint tenant-scoped but NOT
  // role-gated is that it is a cheaper form of what the caller already had.
  // That is a property of SEVEN other services, not of this one — narrow any
  // of those lists later (author-scoping a standard user's record list is a
  // plausible ask) and the summary silently becomes a leak with nothing to
  // catch it. So the equivalence is asserted, not asserted-in-a-comment.
  const entryToken = await getAccessToken(request, ENTRY_EMAIL);
  const subs = await (await request.get(`${API_BASE}/subsidiaries`, { headers: bearer(entryToken) })).json();
  expect(subs.length).toBeGreaterThan(0);
  const target = subs[0].id;

  const summary = await (await request.get(`${API_BASE}/subsidiaries/${target}/summary`, {
    headers: bearer(entryToken),
  })).json();

  // Locations are an unpaged array; the record, lock, target and denominator
  // lists are `CursorPage`s (LP4-05 PR C), read to the end for the count.
  const arrayCount = async (path: string) =>
    ((await (await request.get(`${API_BASE}${path}`, { headers: bearer(entryToken) })).json()) as unknown[]).length;
  const listCount = async (path: string) => (await listAllPages(request, entryToken, path)).length;

  const records = await listAllPages<{ status: string }>(request, entryToken, `/activity-records?subsidiaryId=${target}`);
  const tier = (statuses: string[]) => records.filter((r) => statuses.includes(r.status)).length;

  expect({
    terminalRecords: summary.terminalRecords,
    reviewRecords: summary.reviewRecords,
    openRecords: summary.openRecords,
    locations: summary.locations,
    periodLocks: summary.periodLocks,
    targets: summary.targets,
    denominators: summary.denominators,
  }).toEqual({
    // 'voided' belongs here because the ENDPOINT puts it here: the count is a
    // `notIn` of the editable and reviewable statuses, deliberately, so that a
    // subsidiary holding a withdrawal cannot be deleted and take the only
    // record of the restatement with it. Listing only approved and locked
    // agreed with the API for as long as no row had ever been voided, which is
    // not the same as being right — the first real withdrawal broke it.
    terminalRecords: tier(['approved', 'locked', 'voided']),
    reviewRecords: tier(['submitted', 'under_review']),
    openRecords: tier(['draft', 'rejected']),
    locations: await arrayCount(`/locations?subsidiaryId=${target}`),
    periodLocks: await listCount(`/period-locks?subsidiaryId=${target}`),
    targets: await listCount(`/targets?subsidiaryId=${target}`),
    denominators: await listCount(`/denominators?subsidiaryId=${target}`),
  });
});

test('summary is tenant-scoped, and a bad id is a 400 not a 500', async ({ request }) => {
  const adminToken = await getAccessToken(request, ADMIN_EMAIL);
  const entryToken = await getAccessToken(request, ENTRY_EMAIL);
  const sub = await makeSubsidiary(request, adminToken, 'E2E Test Co Scope');

  // The standard user has explicit access to two seeded subsidiaries only.
  const outOfScope = await request.get(`${API_BASE}/subsidiaries/${sub.id}/summary`, {
    headers: bearer(entryToken),
  });
  expect(outOfScope.status(), 'never 403 — that would confirm the row exists').toBe(404);

  const malformed = await request.get(`${API_BASE}/subsidiaries/not-a-uuid/summary`, {
    headers: bearer(adminToken),
  });
  expect(malformed.status()).toBe(400);

  await deleteCompanyWithFacilities(request, adminToken, sub.id);
});
