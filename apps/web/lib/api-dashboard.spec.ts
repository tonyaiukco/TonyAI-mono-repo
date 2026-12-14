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
const row = { rowKind: 'company', rowId: 'sub-a', name: 'Plant', parent: null, cells: [cell], totals };
const summary = { reportingYear: 2027, asOf: '2027-03-15', totals, rows: [row], unconfirmedLocations: [] };
const selection = { rowKind: 'group', rowId: 'a/b', displayCategory: 'Electricity' } as const;
const gap = { reason: 'no_record', reportingYear: 2027, subsidiaryId: 'sub-a', subsidiaryName: 'Plant', locationId: null, locationName: null,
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
    { nextCursor: 2 }, { missing: [gap, gap] }, { pending: [gap] },
    { missing: [], pending: [{ ...gap, reason: 'no_record' }] }, { pending: [{ ...gap, period: 'Annual' }] }]) {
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

it('sends only the closure month and reopens with the observed month', async () => {
  const body = { lastOperatingMonth: '2026-03' };
  const closed = { state: 'closed', ...body, retiredAt: '2026-05-01T00:00:00Z', retiredBy: 'a', actions: ['reopen'] };
  const open = { state: 'open', lastOperatingMonth: null, retiredAt: null, retiredBy: null, actions: ['close'] };
  for (const [action, call, closure] of [
    ['close', api.closeLocation, closed], ['confirm-closure', api.confirmLocationClosure, closed], ['reopen', (id: string) => api.reopenLocation(id, { expectedLastOperatingMonth: '2026-03' }), open],
  ] as const) {
    const result = { locationId: 's/1', closure };
    respond(result);
    expect(await call('s/1', body)).toEqual(result);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(new URL(url).pathname).toBe('/api/v1/locations/s%2F1/' + action);
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify(action === 'reopen' ? { expectedLastOperatingMonth: body.lastOperatingMonth } : body));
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
  await expect(api.reopenLocation('s', { expectedLastOperatingMonth: null })).rejects.toMatchObject({ status: 409, code: 'location_closure_conflict' });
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

it('keeps overdue gaps red even when a later month is already approved', async () => {
  const counts = { ...totals, completedDue: 0, due: 1, rate: 0 };
  for (const state of ['missing', 'incomplete']) {
    const data = { ...summary, asOf: '2027-03-10', totals: counts,
      rows: [{ ...row, totals: counts, cells: [{ ...cell, ...counts, state }] }] };
    respond({ context, data });
    if (state === 'missing') expect(await api.dashboardCompleteness(context)).toEqual({ context, data });
    else await expect(api.dashboardCompleteness(context)).rejects.toMatchObject({ status: 502 });
  }
});

it.each(['2027-12-30', '2027-12-31', '2028-01-01'])('uses the server calendar date %s for year end', async asOf => {
  const counts = { completedDue: 11, due: 11, completedYear: 12, expectedYear: 12, rate: 1 };
  for (const state of ['current', 'complete']) {
    const data = { ...summary, asOf, totals: counts, rows: [{ ...row, totals: counts, cells: [{ ...cell, ...counts, state }] }] };
    respond({ context, data });
    if (state === (asOf === '2028-01-01' ? 'complete' : 'current')) {
      expect(await api.dashboardCompleteness(context)).toEqual({ context, data });
    } else await expect(api.dashboardCompleteness(context)).rejects.toMatchObject({ status: 502 });
  }
});

it('keeps consumption and leakage in Natural Gas while respecting a narrower leakage filter', async () => {
  const gas = { year: 2027, scope: 1, category: 'Natural Gas' } as const;
  const selector = { ...selection, displayCategory: 'Natural Gas' } as const;
  const consumption = { ...gap, category: 'Natural Gas', activityType: 'natural_gas' };
  const leak = { ...gap, category: 'Fugitive Gas', activityType: 'gas_network_leakage', kind: 'company_year', period: 'Annual' };
  const data = { ...details, ...selector, missing: [consumption, leak] };
  respond({ context: gas, data });
  expect(await api.dashboardDetails(gas, selector)).toEqual({ context: gas, data });
  respond({ context: gas, data: { ...data, missing: [{ ...consumption, activityType: 'gas_network_leakage' }] } });
  await expect(api.dashboardDetails(gas, selector)).rejects.toMatchObject({ status: 502 });
  const narrow = { ...gas, category: 'Fugitive Gas' } as const;
  respond({ context: narrow, data });
  await expect(api.dashboardDetails(narrow, selector)).rejects.toMatchObject({ status: 502 });
  for (const change of [{ activityType: null }, { period: 'January' }, { locationId: 's' }, { locationName: 'Site' }]) {
    respond({ context: narrow, data: { ...data, missing: [{ ...leak, ...change }] } });
    await expect(api.dashboardDetails(narrow, selector)).rejects.toMatchObject({ status: 502 });
  }
});

it('rejects invalid display filters and malformed or misdirected entry targets', async () => {
  for (const displayCategory of ['Water', 'Fugitive Gas', 'Waste', 'unknown']) {
    await expect(api.dashboardDetails({ year: 2027, scope: 2 },
      { ...selection, displayCategory } as typeof selection)).rejects.toMatchObject({ status: 400 });
  }
  await expect(api.dashboardDetails(context, { ...selection, displayCategory: 'Fuel' })).rejects.toMatchObject({ status: 400 });
  expect(fetchMock).not.toHaveBeenCalled();
  const selector = { ...selection, rowKind: 'company', rowId: 'sub-a' } as const;
  for (const change of [{ subsidiaryId: ' ' }, { reportingYear: 2026 }, { subsidiaryId: 'other' }, { subsidiaryName: ' ' }, { category: 'Water' },
    { kind: 'company_month' }, { period: 'Q1' }, { locationId: 's' }, { locationName: 'Site' }, { entry: 'unknown' },
    { entry: 'reopen_required' }, { activityType: '' }, { reason: 'unknown' }, { recordId: '' },
    { reason: 'no_record', recordId: 'r' }]) {
    respond({ context, data: { ...details, ...selector, missing: [{ ...gap, ...change }] } });
    await expect(api.dashboardDetails(context, selector)).rejects.toMatchObject({ status: 502 });
  }
  const data = { ...details, ...selector, missing: [{ ...gap, reason: 'evidence_missing', recordId: 'r' }] };
  respond({ context, data });
  expect(await api.dashboardDetails(context, selector)).toEqual({ context, data });
});

it('rejects a different operating month, an unsuccessful reopen and confirmation on inclusion', async () => {
  const closure = { state: 'closed', lastOperatingMonth: '2026-04', retiredAt: '2026-05-01T00:00:00Z',
    retiredBy: 'a', actions: ['reopen'] };
  for (const call of [api.closeLocation, api.confirmLocationClosure, (id: string) => api.reopenLocation(id, { expectedLastOperatingMonth: '2026-03' })]) {
    respond({ locationId: 's', closure });
    await expect(call('s', { lastOperatingMonth: '2026-03' })).rejects.toMatchObject({ status: 502 });
  }
  await expect(api.setAnnualWater(2026, 'a', { selected: true, expectedSelected: null, confirmAffectedRecords: 2 }))
    .rejects.toMatchObject({ status: 400 });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  respond({ message: 'Boundary not found', code: 'boundary_not_found' }, 404);
  await expect(api.setAnnualWater(2026, 'a', { selected: true, expectedSelected: null }))
    .rejects.toMatchObject({ status: 404, code: 'boundary_not_found' });
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it('requires a reason for missing items and a record ID for pending items', async () => {
  const item = { ...gap, reason: undefined, recordId: 'r' };
  const page = { ...details, missing: [], pending: [item] };
  respond({ context, data: page });
  expect(await api.dashboardDetails(context, selection)).toEqual({ context, data: page });
  for (const change of [
    { missing: [item], pending: [] },
    { missing: [{ ...item, recordId: undefined }], pending: [] },
    { pending: [{ ...item, recordId: undefined }] },
    { pending: [{ ...item, recordId: ' ' }] },
    { missing: [{ ...item, reason: 'unknown' }], pending: [] },
    { missing: [gap] },
  ]) {
    respond({ context, data: { ...page, ...change } });
    await expect(api.dashboardDetails(context, selection)).rejects.toMatchObject({ status: 502 });
  }
});

it.each(['draft', 'rejected', 'evidence_missing'])('requires a visible record ID for %s', async reason => {
  const item = { ...gap, reason, recordId: 'r' };
  const data = { ...details, missing: [item] };
  respond({ context, data });
  expect(await api.dashboardDetails(context, selection)).toEqual({ context, data });
  for (const recordId of [undefined, null, ' ']) {
    respond({ context, data: { ...data, missing: [{ ...item, recordId }] } });
    await expect(api.dashboardDetails(context, selection)).rejects.toMatchObject({ status: 502 });
  }
  const pending = { ...details, missing: [], pending: [item] };
  respond({ context, data: pending });
  if (reason === 'evidence_missing') {
    expect(await api.dashboardDetails(context, selection)).toEqual({ context, data: pending });
  } else {
    await expect(api.dashboardDetails(context, selection)).rejects.toMatchObject({ status: 502 });
  }
});

it('accepts a voided-only gap without a record reference', async () => {
  const data = { ...details, missing: [{ ...gap, reason: 'no_record' }] };
  respond({ context, data });
  expect(await api.dashboardDetails(context, selection)).toEqual({ context, data });
});

it.each([null, '2026-03'])('preserves the expected reopen month %s even on conflict', async (expectedLastOperatingMonth) => {
  respond({ code: 'location_closure_conflict' }, 409);
  await expect(api.reopenLocation('s', { expectedLastOperatingMonth })).rejects.toMatchObject({ status: 409 });
  expect(fetchMock.mock.calls.at(-1)![1].body).toBe(JSON.stringify({ expectedLastOperatingMonth }));
});

it.each([undefined, {}, { expectedLastOperatingMonth: '2026-13' }, { expectedLastOperatingMonth: false }])(
  'rejects an omitted or invalid reopen month %j before sending', async body => {
    await expect(api.reopenLocation('s', body as Parameters<typeof api.reopenLocation>[1]))
      .rejects.toMatchObject({ status: 400, code: 'location_operating_month_invalid' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

const closedSite = { state: 'closed', lastOperatingMonth: '2026-03', retiredAt: '2026-05-01T00:00:00Z',
  retiredBy: 'operator', actions: ['reopen'] };
const openSite = { state: 'open', lastOperatingMonth: null, retiredAt: null, retiredBy: null, actions: ['close'] };

it.each([
  ['state', 'open'], ['lastOperatingMonth', '2026-02'], ['retiredAt', null], ['retiredBy', null],
  ['actions', ['close']], ['actions', 'reopen'], ['retiredBy', ' '], ['retiredAt', ' '],
] as const)('rejects a close result with only %s wrong', async (field, value) => {
  respond({ locationId: 's', closure: { ...closedSite, [field]: value } });
  await expect(api.closeLocation('s', { lastOperatingMonth: '2026-03' })).rejects.toMatchObject({ status: 502 });
});

it.each([
  ['state', 'closed'], ['lastOperatingMonth', '2026-03'], ['retiredAt', closedSite.retiredAt],
  ['retiredBy', 'operator'], ['actions', ['reopen']], ['actions', null],
] as const)('rejects a reopen result with only %s wrong', async (field, value) => {
  respond({ locationId: 's', closure: { ...openSite, [field]: value } });
  await expect(api.reopenLocation('s', { expectedLastOperatingMonth: null })).rejects.toMatchObject({ status: 502 });
});

it.each([
  [2026, undefined, null], [2026, false, 1], [1999, true, null], [2101, true, null], [2026.5, true, null], [2026, 'true', null],
  [2026, null, false], [2026, true, 'false'], [2026, true, undefined], [2026, true, 0],
] as const)('rejects invalid Water inputs (%s, %s, %s) before sending', async (year, selected, expectedSelected) => {
  const edit = { selected, expectedSelected } as Parameters<typeof api.setAnnualWater>[2];
  await expect(api.setAnnualWater(year, 'a', edit)).rejects.toMatchObject({ status: 400 });
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([{ status: 'unknown' }, { subsidiaryId: ' ' }, { reportingYear: 2025 }, { selected: false }, { selected: 'true' }])(
  'rejects a Water result with one changed field %j', async change => {
    respond({ status: 'applied', subsidiaryId: 'a', reportingYear: 2026, selected: true, ...change });
    await expect(api.setAnnualWater(2026, 'a', { selected: true, expectedSelected: null })).rejects.toMatchObject({ status: 502 });
  });

it.each([{ rowKind: 'unknown' }, { rowId: ' ' }, { name: '' }])('rejects one invalid row field %j', async change => {
  respond({ context, data: { ...summary, rows: [{ ...row, ...change }] } });
  await expect(api.dashboardCompleteness(context)).rejects.toMatchObject({ status: 502 });
});

it.each(['subsidiaryId', 'subsidiaryName', 'locationId', 'locationName'])(
  'checks the unconfirmed location %s independently', async field => {
    const site = { subsidiaryId: 'sub-a', subsidiaryName: 'Plant', locationId: 's', locationName: 'Site' };
    const data = { ...summary, unconfirmedLocations: [site] };
    respond({ context, data });
    expect(await api.dashboardCompleteness(context)).toEqual({ context, data });
    respond({ context, data: { ...data, unconfirmedLocations: [{ ...site, [field]: ' ' }] } });
    await expect(api.dashboardCompleteness(context)).rejects.toMatchObject({ status: 502 });
  });

it.each([{ rowKind: 'other' }, { rowId: '' }, { cursor: ' ' }, { cursor: null }])(
  'rejects one invalid detail input %j before sending', async change => {
    const params = { ...selection, ...change } as Parameters<typeof api.dashboardDetails>[1];
    await expect(api.dashboardDetails(context, params)).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

it.each([0, 1.5, '1', null, undefined])('rejects one invalid affected record count %j', async affectedRecords => {
  respond({ status: 'confirmation_required', subsidiaryId: 'a', reportingYear: 2026, selected: false, affectedRecords });
  await expect(api.setAnnualWater(2026, 'a', { selected: false, expectedSelected: true })).rejects.toMatchObject({ status: 502 });
});

it.each([{ rows: null }, { unconfirmedLocations: null }, { unconfirmedLocations: [null] }, { asOf: '2027-02-29' }])(
  'rejects one malformed summary field %j', async change => {
    respond({ context, data: { ...summary, ...change } });
    await expect(api.dashboardCompleteness(context)).rejects.toMatchObject({ status: 502 });
  });

it('rejects confirmation_required when selecting Water', async () => {
  respond({ status: 'confirmation_required', subsidiaryId: 'a', reportingYear: 2026, selected: true, affectedRecords: 1 });
  await expect(api.setAnnualWater(2026, 'a', { selected: true, expectedSelected: null })).rejects.toMatchObject({ status: 502 });
});

it.each([
  ['close', api.closeLocation],
  ['confirm', api.confirmLocationClosure],
] as const)('rejects a null month for %s without sending a request', async (_, call) => {
  await expect(call('s', { lastOperatingMonth: null as never }))
    .rejects.toMatchObject({ status: 400, code: 'location_operating_month_invalid' });
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  ['Mobile Combustion', 'company_month', 'January'],
  ['Fuel', 'company_year', 'Annual'],
  ['Refrigerants', 'company_year', 'Annual'],
  ['Fire Suppression', 'company_year', 'Annual'],
  ['Fugitive Gas', 'company_year', 'Annual'],
] as const)('keeps company and site targets distinct for %s', async (category, kind, period) => {
  const filters = { year: 2027, category };
  const selector = { ...selection, displayCategory: category === 'Fugitive Gas' ? 'Natural Gas' as const : category };
  const company = { ...gap, kind, category, period, activityType: category === 'Fugitive Gas' ? 'gas_network_leakage' : null };
  const site = { ...company, locationId: 's', locationName: 'Site' };
  const data = { ...details, ...selector, missing: [company, site] };
  respond({ context: filters, data });
  expect(await api.dashboardDetails(filters, selector)).toEqual({ context: filters, data });
  for (const change of [{ locationId: null }, { locationName: null }, { period: period === 'Annual' ? 'January' : 'Annual' },
    { activityType: 'unsupported' }, { reportingYear: 2026 }]) {
    respond({ context: filters, data: { ...data, missing: [{ ...site, ...change }] } });
    await expect(api.dashboardDetails(filters, selector)).rejects.toMatchObject({ status: 502 });
  }
});

it('discards both dashboard reads after a membership switch within one organisation', async () => {
  const { selectMembership } = useReportingContextStore.getState();
  for (const [read, data] of [[() => api.dashboardCompleteness(context), summary], [() => api.dashboardDetails(context, selection), details]] as const) {
    selectMembership('user-a', 'sub-a', 'org');
    fetchMock.mockImplementationOnce(async () => {
      selectMembership('user-a', 'sub-b', 'org');
      return new Response(JSON.stringify({ context, data }));
    });
    await expect(read()).rejects.toMatchObject({ status: 502 });
  }
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('rejects a different company even with a matching context echo and group selector', async () => {
  for (const data of [
    { ...summary, rows: [{ ...row, rowId: 'sub-b' }] },
    { ...summary, unconfirmedLocations: [{ subsidiaryId: 'sub-b', subsidiaryName: 'Other', locationId: 'b', locationName: 'Other' }] },
  ]) {
    respond({ context, data });
    await expect(api.dashboardCompleteness(context)).rejects.toMatchObject({ status: 502 });
  }
  respond({ context, data: { ...details, missing: [{ ...gap, subsidiaryId: 'sub-b' }] } });
  await expect(api.dashboardDetails(context, selection)).rejects.toMatchObject({ status: 502 });
});
