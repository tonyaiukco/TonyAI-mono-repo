import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReportingContext } from '@/lib/types';
import { api } from './api';
import { useReportingContextStore } from './store';

vi.mock('./supabase', () => ({
  getSupabaseBrowserClient: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'fixture-token', user: { id: 'user-a' } } } }) },
  }),
}));

const fetchMock = vi.fn();
const context: ReportingContext = { year: 2027, subsidiaryId: 'sub-a', scope: 2, category: 'Electricity' };
const respond = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));
const requested = () => new URL(fetchMock.mock.calls[0][0]);
beforeEach(() => { vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); useReportingContextStore.getState().clear(); });

const totals = { completedDue: 1, due: 2, completedYear: 1, expectedYear: 12, rate: 0.5 };
const cell = { ...totals, displayCategory: 'Electricity', state: 'incomplete' };
const row = { rowKind: 'company', rowId: 'sub-a', name: 'Plant', parentId: null, cells: [cell], totals };
const summary = { reportingYear: 2027, asOf: '2027-03-15', totals, rows: [row], unconfirmedLocations: [] };
const selection = { rowKind: 'group', rowId: 'a/b', displayCategory: 'Electricity' } as const;
const gap = { reportingYear: 2027, subsidiaryId: 'sub-a', subsidiaryName: 'Plant', locationId: null, locationName: null,
  kind: 'location_month', period: 'January', category: 'Electricity', activityType: null, entry: 'eligible' };
const details = { ...selection, reportingYear: 2027, missing: [gap], pending: [], nextCursor: 'page 3' };

it('sends the selected membership and bounds both dashboard queries', async () => {
  useReportingContextStore.getState().selectMembership('user-a', 'sub-a');
  respond({ context, data: summary });
  expect(await api.dashboardCompleteness(context)).toEqual({ context, data: summary });
  expect(requested().pathname).toBe('/api/v1/emissions/context/dashboard-completeness');
  const filters = { year: '2027', scope: '2', subsidiaryId: 'sub-a', category: 'Electricity' };
  expect(Object.fromEntries(requested().searchParams)).toEqual(filters);
  respond({ context, data: details });
  const cursor = 'x+&/2';
  expect(await api.dashboardDetails(context, { ...selection, cursor })).toEqual({ context, data: details });
  const url = new URL(fetchMock.mock.calls[1][0]);
  expect(url.pathname).toBe(requested().pathname + '/details');
  expect(Object.fromEntries(url.searchParams)).toEqual({ ...filters, ...selection, cursor });
  expect(url.search).toContain('x%2B%26%2F2');
  for (const [, init] of fetchMock.mock.calls) expect(init.headers['X-TonyAI-Membership']).toBe('sub-a');
});

it('rejects legacy, invalid count, state, context and detail responses', async () => {
  const full = { ...cell, completedDue: 2, completedYear: 12, rate: 1 };
  for (const data of [{ ...summary, asOf: '2027-02-29' },
    { ...summary, rows: [{ ...row, cells: [{ ...full, state: 'complete' }] }] },
    { ...summary, asOf: '2028-01-01', rows: [{ ...row, cells: [{ ...full, state: 'current' }] }] },
    { rows: [], totals: { missing: 1 } }, { ...summary, reportingYear: 2026 },
    { ...summary, totals: { ...totals, due: 0 } },
    ...[{ rate: 0 }, { state: 'complete' }, { completedDue: -1 }].map(change =>
      ({ ...summary, rows: [{ ...row, cells: [{ ...cell, ...change }] }] }))]) {
    respond({ context, data });
    await expect(api.dashboardCompleteness(context)).rejects.toMatchObject({ status: 502 });
  }
  for (const change of [{ rowKind: 'company' }, { rowId: 'b' }, { displayCategory: 'Water' }, { reportingYear: 2028 },
    { nextCursor: 2 }, { missing: [gap, gap] }, { pending: [gap] }, { pending: [{ ...gap, period: 'Annual' }] }]) {
    respond({ context, data: { ...details, ...change } });
    await expect(api.dashboardDetails(context, selection)).rejects.toMatchObject({ status: 502 });
  }
});

it('refuses a different context and never falls back on 404', async () => {
  for (const [read, data] of [[() => api.dashboardCompleteness(context), summary], [() => api.dashboardDetails(context, selection), details]] as const) {
    respond({ context: { ...context, subsidiaryId: 'b' }, data });
    await expect(read()).rejects.toMatchObject({ status: 502 });
    respond({ message: 'Missing route' }, 404);
    await expect(read()).rejects.toMatchObject({ status: 404 });
  }
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it('sends only the closure month and reopens without a body', async () => {
  const body = { lastOperatingMonth: '2026-03' };
  const closed = { state: 'closed', ...body, retiredAt: '2026-05-01T00:00:00Z', retiredBy: 'a', actions: ['reopen'] };
  const open = { state: 'open', lastOperatingMonth: null, retiredAt: null, retiredBy: null, actions: ['close'] };
  for (const [action, call, closure] of [
    ['close', api.closeLocation, closed], ['confirm-closure', api.confirmLocationClosure, closed], ['reopen', api.reopenLocation, open],
  ] as const) {
    const result = { locationId: 's/1', closure };
    respond(result);
    expect(await call('s/1', body)).toEqual(result);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(new URL(url).pathname).toBe('/api/v1/locations/s%2F1/' + action);
    expect(init.method).toBe('POST');
    expect(init.body).toBe(action === 'reopen' ? undefined : JSON.stringify(body));
    respond({ ...result, locationId: 'other' });
    await expect(call('s/1', body)).rejects.toMatchObject({ status: 502 });
  }
  const legacy = { locationId: 's', closure: { ...closed, retiredBy: null } };
  respond(legacy);
  expect(await api.confirmLocationClosure('s', body)).toEqual(legacy);
  respond(legacy);
  await expect(api.closeLocation('s', body)).rejects.toMatchObject({ status: 502 });
  await expect(api.closeLocation('s', { lastOperatingMonth: '2026-13' })).rejects.toMatchObject({ status: 400 });
  respond({ message: 'State changed', code: 'location_closure_conflict' }, 409);
  await expect(api.reopenLocation('s')).rejects.toMatchObject({ status: 409, code: 'location_closure_conflict' });
});

it('requires an explicit second Water edit and checks company, year and decision', async () => {
  const edit = { selected: false, expectedSelected: true };
  const target = { subsidiaryId: 'a+b', reportingYear: 2026, selected: false };
  const confirmation = { ...target, status: 'confirmation_required', affectedRecords: 2 };
  respond(confirmation);
  expect(await api.setAnnualWater(2026, 'a+b', edit)).toEqual(confirmation);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(requested().pathname).toBe('/api/v1/boundary-declarations/2026/companies/a%2Bb/water');
  expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'PUT', body: JSON.stringify(edit) });
  await expect(api.setAnnualWater(2026, 'a+b', { ...edit, confirmAffectedRecords: -1 })).rejects.toMatchObject({ status: 400 });
  const confirmed = { ...edit, confirmAffectedRecords: confirmation.affectedRecords };
  const applied = { ...target, status: 'applied' };
  respond(applied);
  expect(await api.setAnnualWater(2026, 'a+b', confirmed)).toEqual(applied);
  expect(fetchMock.mock.calls[1][1].body).toBe(JSON.stringify(confirmed));
  for (const change of [{ subsidiaryId: 'b' }, { reportingYear: 2025 }, { selected: true }, { ...confirmation, affectedRecords: 0 }]) {
    respond({ ...applied, ...change });
    await expect(api.setAnnualWater(2026, 'a+b', edit)).rejects.toMatchObject({ status: 502 });
  }
  respond({ message: 'Stale choice', code: 'conflict' }, 409);
  await expect(api.setAnnualWater(2026, 'a+b', edit)).rejects.toMatchObject({ status: 409, code: 'conflict' });
});

it('preserves the company retirement request', async () => {
  const body = { target: { kind: 'company', id: 'a' } } as const;
  respond({});
  await api.retireTreeNode(body);
  expect(requested().pathname).toBe('/api/v1/company-tree/retire');
  expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify(body) });
});
