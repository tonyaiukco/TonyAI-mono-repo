import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMBERSHIP_HEADER, ORGANISATION_HEADER } from '@tonyai/shared-types';

/**
 * The selected membership on the wire (phase3 task 5.1, design D3): every
 * request through `authHeaders()` names it, a 409 `company_selection_required`
 * drops it and sends the browser to the picker, and a selection `GET /me` no
 * longer recognises is dropped and the account read again.
 */

vi.mock('./supabase', () => ({
  getSupabaseBrowserClient: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'fixture-token', user: { id: 'user-a' } } } }) },
  }),
}));

import { ApiError, SELECT_COMPANY_PATH, api } from './api';
import { useReportingContextStore } from './store';

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sent = (call: number) => fetchMock.mock.calls[call][1].headers as Record<string, string>;
const location = { pathname: '/data-entry', assign: vi.fn() };
const store = () => useReportingContextStore.getState();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  location.pathname = '/data-entry';
  vi.stubGlobal('window', { location });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  store().clear();
});

describe('authHeaders names the selected membership', () => {
  it('with the bearer token, for this session\'s user', async () => {
    store().selectMembership('user-a', 'central_reporter');
    fetchMock.mockImplementation(async () => answer({ id: 'me' }));
    await api.me();
    expect(sent(0)).toMatchObject({ Authorization: 'Bearer fixture-token', [MEMBERSHIP_HEADER]: 'central_reporter' });
  });

  it('nothing when none is selected, or the selection is another person\'s', async () => {
    fetchMock.mockImplementation(async () => answer({ id: 'me' }));
    await api.me();
    expect(sent(0)[MEMBERSHIP_HEADER]).toBeUndefined();
    store().selectMembership('user-b', 'company-b');
    await api.me();
    expect(sent(1)[MEMBERSHIP_HEADER]).toBeUndefined();
  });
});

describe('a 409 company_selection_required', () => {
  const refusal = () => answer({ statusCode: 409, code: 'company_selection_required', message: 'Select a company.' }, 409);

  it('drops the selection and opens the picker, once however many calls fail', async () => {
    store().selectMembership('user-a', 'company-a');
    fetchMock.mockImplementation(async () => refusal());
    await expect(api.listSubsidiaries()).rejects.toMatchObject({ status: 409, code: 'company_selection_required' });
    await expect(api.listSubsidiaries()).rejects.toBeInstanceOf(ApiError);
    expect(store().membership).toBeNull();
    // Later refusals are not sent there again until the page has reloaded.
    expect(location.assign.mock.calls).toEqual([[SELECT_COMPANY_PATH]]);
  });

  it('on the picker itself only drops the selection', async () => {
    location.pathname = SELECT_COMPANY_PATH;
    store().selectMembership('user-a', 'company-a');
    fetchMock.mockImplementation(async () => refusal());
    await expect(api.listSubsidiaries()).rejects.toMatchObject({ code: 'company_selection_required' });
    expect(store().membership).toBeNull();
    expect(location.assign).not.toHaveBeenCalled();
  });
});

describe('GET /me with a selection the API no longer recognises', () => {
  it('drops it and reads the account again with none', async () => {
    store().selectMembership('user-a', 'company-gone');
    fetchMock
      .mockResolvedValueOnce(answer({ statusCode: 404, code: 'subsidiary_not_found', message: 'Not found' }, 404))
      .mockResolvedValueOnce(answer({ id: 'user-a', memberships: [], selectedMembership: null }));
    await expect(api.me()).resolves.toMatchObject({ id: 'user-a' });
    expect(sent(0)[MEMBERSHIP_HEADER]).toBe('company-gone');
    expect(sent(1)[MEMBERSHIP_HEADER]).toBeUndefined();
    expect(store().membership).toEqual({ userId: 'user-a', key: null, dropped: true });
    // A request naming none is then refused; what was dropped is still to be said.
    fetchMock.mockImplementation(async () => answer({ statusCode: 409, code: 'company_selection_required', message: 'Select a company.' }, 409));
    await expect(api.listSubsidiaries()).rejects.toMatchObject({ status: 409 });
    expect(store().membership?.dropped).toBe(true);
  });

  it('inside a named organisation, drops the company and keeps the organisation, whose companies are read', async () => {
    store().selectMembership('user-a', 'company-gone', 'org-b');
    fetchMock
      .mockResolvedValueOnce(answer({ statusCode: 404, code: 'subsidiary_not_found', message: 'Not found' }, 404))
      .mockResolvedValueOnce(answer({ id: 'user-a', selectedMembership: null }));
    await api.me();
    expect(sent(1)).toMatchObject({ [ORGANISATION_HEADER]: 'org-b' });
    expect(sent(1)[MEMBERSHIP_HEADER]).toBeUndefined();
    expect(store().membership).toEqual({ userId: 'user-a', key: null, organisationId: 'org-b', dropped: true });
  });

  it('a refusal that arrives after another choice drops nothing of it', async () => {
    store().selectMembership('user-a', 'company-gone', 'org-b');
    fetchMock
      .mockImplementationOnce(async () => {
        store().selectMembership('user-a', 'company-next', 'org-b');
        return answer({ statusCode: 404, code: 'subsidiary_not_found', message: 'Not found' }, 404);
      })
      .mockResolvedValueOnce(answer({ id: 'user-a', selectedMembership: 'company-next' }));
    await expect(api.me()).resolves.toMatchObject({ selectedMembership: 'company-next' });
    expect(sent(1)[MEMBERSHIP_HEADER]).toBe('company-next');
    expect(store().membership).toEqual({ userId: 'user-a', key: 'company-next', organisationId: 'org-b' });
  });

  it('any other failure, or a 404 with no selection sent, is the caller\'s', async () => {
    fetchMock.mockResolvedValue(answer({ statusCode: 404, code: 'subsidiary_not_found', message: 'Not found' }, 404));
    await expect(api.me()).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    store().selectMembership('user-a', 'company-a');
    fetchMock.mockResolvedValue(answer({ statusCode: 500, code: 'internal_error', message: 'x' }, 500));
    await expect(api.me()).rejects.toMatchObject({ status: 500 });
    expect(store().membership?.key).toBe('company-a');
  });
});

describe('the selected organisation (phase3-round2-foundation)', () => {
  it('names it before the membership, for this session\'s user only, and not at all for a selection made before Round 2', async () => {
    fetchMock.mockImplementation(async () => answer({ id: 'me' }));
    store().selectMembership('user-a', 'company-a', 'org-b');
    await api.me();
    expect(sent(0)).toMatchObject({ [ORGANISATION_HEADER]: 'org-b', [MEMBERSHIP_HEADER]: 'company-a' });
    store().selectMembership('user-a', 'company-a');
    await api.me();
    expect(sent(1)[ORGANISATION_HEADER]).toBeUndefined();
    store().selectMembership('user-b', 'company-b', 'org-b');
    await api.me();
    expect(sent(2)[ORGANISATION_HEADER]).toBeUndefined();
  });

  it('a 409 organisation_selection_required drops the selection and opens the picker', async () => {
    store().selectMembership('user-a', 'company-a', 'org-b');
    fetchMock.mockImplementation(async () => answer({ statusCode: 409, code: 'organisation_selection_required', message: 'Choose.' }, 409));
    await expect(api.listSubsidiaries()).rejects.toBeInstanceOf(ApiError);
    // Dropped as a company_selection_required drops it (the picker opens once per page load, as tested above).
    expect(store().membership).toBeNull();
  });

  it('a 404 organisation_not_found on GET /me drops the selection and reads the account again', async () => {
    store().selectMembership('user-a', 'company-a', 'org-gone');
    fetchMock
      .mockImplementationOnce(async () => answer({ statusCode: 404, code: 'organisation_not_found', message: 'Organisation not found' }, 404))
      .mockImplementationOnce(async () => answer({ id: 'me' }));
    await expect(api.me()).resolves.toEqual({ id: 'me' });
    expect(store().membership).toBeNull();
    expect(sent(1)[ORGANISATION_HEADER]).toBeUndefined();
  });
});

