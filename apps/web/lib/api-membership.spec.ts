import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INHERITED_COMPANIES_HEADER, MEMBERSHIP_HEADER, ORGANISATION_HEADER } from '@tonyai/shared-types';

/**
 * The selected membership on the wire (phase3 task 5.1, design D3): every
 * request through `authHeaders()` names it, a 409 `company_selection_required`
 * drops it and sends the browser to the picker, and a selection `GET /me` no
 * longer recognises is dropped and the account read again.
 */

/** `then`: another person's session from the n-th read of it on; `onRead`: what happens while a read of it waits. */
const session = vi.hoisted(() => ({
  userId: 'user-a' as string | null,
  then: null as { reads: number; userId: string } | null,
  onRead: null as (() => Promise<void>) | null,
}));
vi.mock('./supabase', () => ({
  getSupabaseBrowserClient: () => ({
    auth: { getSession: async () => {
      if (session.then && (session.then.reads -= 1) <= 0) session.userId = session.then.userId;
      const { userId } = session;
      await session.onRead?.();
      return { data: { session: userId === null ? null : { access_token: `token-of-${userId}`, user: { id: userId } } } };
    } },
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
  fetchMock.mockReset();
  session.userId = 'user-a';
  session.then = null;
  session.onRead = null;
  store().clear();
});

describe('authHeaders names the selected membership', () => {
  it('with the bearer token, for this session\'s user', async () => {
    store().selectMembership('user-a', 'central_reporter');
    fetchMock.mockImplementation(async () => answer({ id: 'me' }));
    await api.me();
    expect(sent(0)).toMatchObject({ Authorization: 'Bearer token-of-user-a', [MEMBERSHIP_HEADER]: 'central_reporter' });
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

  it('a 404 organisation_not_found on GET /me drops the selection, says so, and reads the account again', async () => {
    store().selectMembership('user-a', 'company-a', 'org-gone');
    fetchMock
      .mockImplementationOnce(async () => answer({ statusCode: 404, code: 'organisation_not_found', message: 'Organisation not found' }, 404))
      .mockImplementationOnce(async () => answer({ id: 'me' }));
    await expect(api.me()).resolves.toEqual({ id: 'me' });
    // Kept as dropped: the one organisation left is never opened in its place.
    expect(store().membership).toEqual({ userId: 'user-a', key: null, dropped: true });
    expect(sent(1)[ORGANISATION_HEADER]).toBeUndefined();
  });
});

describe('an account answer is the one of the selection the tab holds when it arrives (Codex review, F8)', () => {
  const listed = [{ key: 'company-a' }, { key: 'company-b' }];
  const at = (selectedMembership: string | null) => ({ id: 'user-a', selectedOrganisationId: 'org', selectedMembership, memberships: listed });
  /** The answer read under A, B being chosen before it arrives. */
  const lateFromA = async () => {
    store().selectMembership('user-a', 'company-b', 'org');
    return answer(at('company-a'));
  };

  it('a late success of another company, both listed in both answers, is read again under the one chosen since', async () => {
    store().selectMembership('user-a', 'company-a', 'org');
    fetchMock.mockImplementationOnce(lateFromA).mockImplementationOnce(async () => answer(at('company-b')));
    await expect(api.me()).resolves.toMatchObject({ selectedMembership: 'company-b' });
    expect([sent(0)[MEMBERSHIP_HEADER], sent(1)[MEMBERSHIP_HEADER]]).toEqual(['company-a', 'company-b']);
    expect(store().membership?.key).toBe('company-b');
  });

  it('a language change answered late saves once and reads the account of the company chosen since', async () => {
    store().selectMembership('user-a', 'company-a', 'org');
    fetchMock.mockImplementationOnce(lateFromA).mockImplementationOnce(async () => answer(at('company-b')));
    await expect(api.updateMyPreferences({ language: 'tr' })).resolves.toMatchObject({ selectedMembership: 'company-b' });
    expect(fetchMock.mock.calls.map(([url, init]) => [init.method ?? 'GET', String(url).split('/api/v1')[1] ?? url])).toEqual([
      ['PATCH', expect.stringContaining('/me/preferences')], ['GET', expect.stringMatching(/\/me$/)],
    ]);
  });

  it('a language change answered with no organisation selected drops the one lost, and is not sent again (Codex round 4, F34)', async () => {
    store().selectMembership('user-a', 'company-a', 'org');
    fetchMock.mockImplementation(async () => answer({ ...at(null), selectedOrganisationId: null }));
    await expect(api.updateMyPreferences({ language: 'tr' })).resolves.toMatchObject({ id: 'user-a' });
    expect(fetchMock.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['PATCH', 'GET']);
    expect(sent(1)[MEMBERSHIP_HEADER]).toBeUndefined();
    expect(store().membership).toEqual({ userId: 'user-a', key: null, dropped: true });
  });

  describe('a language change refused late as an unknown company (Codex review round 2, F20)', () => {
    const gone = () => answer({ statusCode: 404, code: 'subsidiary_not_found', message: 'Not found' }, 404);
    const saved = () => fetchMock.mock.calls.filter(([, init]) => init.method === 'PATCH').map(([, init]) => [
      init.headers[MEMBERSHIP_HEADER] ?? null, JSON.parse(init.body).language,
    ]);

    it.each([
      ['another person signed in and chose a company', () => { store().clear(); session.userId = 'user-b'; store().selectMembership('user-b', 'company-q', 'org'); }],
      ['the person signed out', () => { store().clear(); session.userId = undefined as unknown as string; }],
      ['another person signed in as the retry was made', () => { queueMicrotask(() => { session.userId = 'user-b'; }); }],
    ] as const)('%s: it is not sent again', async (_what, meanwhile) => {
      store().selectMembership('user-a', 'company-a', 'org');
      fetchMock.mockImplementationOnce(async () => { meanwhile(); return gone(); }).mockImplementation(async () => answer({ id: session.userId, selectedMembership: 'company-q' }));
      const kept = () => (store().membership?.userId === 'user-b' ? store().membership : null);
      await expect(api.updateMyPreferences({ language: 'tr' })).rejects.toBeInstanceOf(ApiError);
      expect(saved()).toEqual([['company-a', 'tr']]);
      if (_what.startsWith('another person signed in and')) expect(kept()).toEqual({ userId: 'user-b', key: 'company-q', organisationId: 'org' });
    });

    it('another person signs in at any point: no change goes out in their name', async () => {
      for (let reads = 2; reads <= 8; reads += 1) {
        fetchMock.mockReset();
        store().clear();
        session.userId = 'user-a';
        store().selectMembership('user-a', 'company-a', 'org');
        session.then = { reads, userId: 'user-b' };
        const inName: string[] = [];
        fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
          if (init.method === 'PATCH') inName.push((init.headers as Record<string, string>).Authorization!);
          return init.method === 'PATCH' && inName.length === 1 ? gone() : answer({ id: session.userId, selectedMembership: null });
        });
        await api.updateMyPreferences({ language: 'tr' }).catch(() => undefined);
        session.then = null;
        expect(inName.filter((bearer) => bearer !== 'Bearer token-of-user-a'), `from read ${reads}`).toEqual([]);
      }
    });

    it('the person\'s newer choice is not overwritten by the older one', async () => {
      store().selectMembership('user-a', 'company-a', 'org');
      let release!: (late: Response) => void;
      fetchMock
        .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
        .mockImplementation(async () => answer({ ...at(store().membership?.key ?? null), language: 'en' }));
      const older = api.updateMyPreferences({ language: 'tr' });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      store().selectMembership('user-a', 'company-b', 'org');
      await api.updateMyPreferences({ language: 'en' });
      release(gone());
      await expect(older).resolves.toMatchObject({ language: 'en', selectedMembership: 'company-b' });
      expect(saved()).toEqual([['company-a', 'tr'], ['company-b', 'en']]);
    });

    it('nobody was signed in when it was asked: it is refused, and never sent as the person who signs in next (Codex round 3, F30)', async () => {
      for (let reads = 1; reads <= 4; reads += 1) {
        fetchMock.mockReset();
        fetchMock.mockImplementation(async () => answer({ id: session.userId, selectedMembership: null }));
        session.userId = null;
        let left = reads;
        session.onRead = async () => { if ((left -= 1) === 0) session.userId = 'user-b'; };
        await expect(api.updateMyPreferences({ language: 'tr' }), `signed in after read ${reads}`).rejects.toMatchObject({ status: 401 });
        expect(saved()).toEqual([]);
        session.onRead = null;
      }
    });

    it('a newer choice made at any point of the repeat is not overwritten by the older one (Codex round 3, F30)', async () => {
      let sent = 0;
      for (let at_ = 1; at_ <= 6; at_ += 1) {
        fetchMock.mockReset();
        store().clear();
        store().selectMembership('user-a', 'company-a', 'org');
        let language = 'en';
        let newer: Promise<unknown> | null = null;
        let left = Infinity;
        session.onRead = async () => {
          if ((left -= 1) !== 0) return;
          newer = api.updateMyPreferences({ language: 'en' });
          await newer;
        };
        fetchMock.mockImplementationOnce(async () => { left = at_; return gone(); }).mockImplementation(async (_url: string, init: RequestInit) => {
          if (init.method === 'PATCH') ({ language } = JSON.parse(init.body as string));
          return answer({ ...at(null), language });
        });
        await expect(api.updateMyPreferences({ language: 'tr' })).resolves.toMatchObject({ id: 'user-a' });
        await newer;
        session.onRead = null;
        if (newer === null) continue;
        sent += 1;
        expect(language, `the newer choice at read ${at_} after the refusal`).toBe('en');
      }
      expect(sent).toBeGreaterThan(2);
    });

    it('the person\'s own company was lost: saved once more, with none selected', async () => {
      store().selectMembership('user-a', 'company-a', 'org');
      fetchMock.mockImplementationOnce(async () => gone()).mockImplementation(async () => answer(at(null)));
      await api.updateMyPreferences({ language: 'tr' });
      expect(saved()).toEqual([['company-a', 'tr'], [null, 'tr']]);
      expect(store().membership?.dropped).toBe(true);
    });
  });

  it('a late failure is the caller\'s and drops nothing of the company chosen since', async () => {
    store().selectMembership('user-a', 'company-a', 'org');
    fetchMock.mockImplementationOnce(async () => {
      store().selectMembership('user-a', 'company-b', 'org');
      return answer({ statusCode: 500, code: 'internal_error', message: 'x' }, 500);
    });
    await expect(api.me()).rejects.toMatchObject({ status: 500 });
    expect(store().membership?.key).toBe('company-b');
  });

  it('another person signed in to the tab meanwhile: their account is read, never the previous one\'s', async () => {
    fetchMock
      .mockImplementationOnce(async () => { store().clear(); session.userId = 'user-b'; return answer(at('company-a')); })
      .mockImplementationOnce(async () => answer({ id: 'user-b', selectedMembership: null }));
    await expect(api.me()).resolves.toMatchObject({ id: 'user-b' });
  });

  it('an answer for another company than the one named, with no change since, drops the selection', async () => {
    store().selectMembership('user-a', 'company-b', 'org');
    fetchMock.mockImplementation(async () => answer(at('company-a')));
    await api.me();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store().membership).toEqual({ userId: 'user-a', key: null, organisationId: 'org', dropped: true });
  });

  it('asks for the inherited companies on both account answers, and nowhere else', async () => {
    fetchMock.mockImplementation(async () => answer({ id: 'user-a' }));
    await api.me();
    await api.updateMyPreferences({ language: 'en' });
    await api.listSelectorPreferences();
    expect([0, 1, 2].map((call) => sent(call)[INHERITED_COMPANIES_HEADER])).toEqual(['true', 'true', undefined]);
  });
});

describe('a screen\'s request refused as an unknown company (Codex review, F11)', () => {
  const gone = () => answer({ statusCode: 404, code: 'subsidiary_not_found', message: 'Not found' }, 404);
  const paths = () => fetchMock.mock.calls.map(([url]) => String(url).replace(/^.*\/api\/v1/, ''));
  const settled = async (reads: number) => { await vi.waitFor(() => expect(paths().filter((p) => p === '/me')).toHaveLength(reads)); await new Promise((r) => setTimeout(r, 0)); };

  it('the selection itself is lost: dropped once, however many requests failed', async () => {
    store().selectMembership('user-a', 'company-b', 'org');
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const key = (init.headers as Record<string, string>)[MEMBERSHIP_HEADER];
      return key ? gone() : answer(String(url).endsWith('/me') ? { id: 'user-a', selectedMembership: null } : []);
    });
    const failed = await Promise.allSettled([api.listSubsidiaries(), api.listSubsidiaries(), api.listSubsidiaries()]);
    expect(failed.every((r) => r.status === 'rejected')).toBe(true);
    await settled(2);
    expect(store().membership).toEqual({ userId: 'user-a', key: null, organisationId: 'org', dropped: true });
    expect(location.assign).not.toHaveBeenCalled(); // the gate opens the picker
  });

  it('a read refused for access that changed while it was answered is confirmed too: the lost selection opens the picker now (review of F26)', async () => {
    store().selectMembership('user-a', 'company-b', 'org');
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const key = (init.headers as Record<string, string>)[MEMBERSHIP_HEADER];
      if (!String(url).endsWith('/me')) return answer({ statusCode: 409, code: 'access_changed', message: 'Changed' }, 409);
      return key ? gone() : answer({ id: 'user-a', selectedMembership: null });
    });
    await expect(api.listSubsidiaries()).rejects.toMatchObject({ code: 'access_changed' });
    await settled(2);
    expect(store().membership).toMatchObject({ key: null, dropped: true });
  });

  it('the request\'s own target is unknown: the selection stands, after one read', async () => {
    store().selectMembership('user-a', 'company-b', 'org');
    const before = store().membership;
    fetchMock.mockImplementation(async (url: string) => (String(url).endsWith('/me') ? answer({ id: 'user-a', selectedMembership: 'company-b' }) : gone()));
    await expect(api.listSubsidiaries()).rejects.toMatchObject({ code: 'subsidiary_not_found' });
    await settled(1);
    expect(store().membership).toBe(before);
  });

  it('the selection is lost after a confirmation began: the later refusal is confirmed too, once (Codex review round 2, F22)', async () => {
    store().selectMembership('user-a', 'company-b', 'org');
    let release!: (late: Response) => void;
    const first = new Promise<Response>((resolve) => { release = resolve; });
    let lost = false;
    let reads = 0;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (!String(url).endsWith('/me')) return gone();
      reads += 1;
      // The first confirmation: judged while B stood, answered last.
      if (reads === 1) return first;
      const key = (init.headers as Record<string, string>)[MEMBERSHIP_HEADER];
      return key && lost ? gone() : answer({ id: 'user-a', selectedMembership: key ?? null });
    });
    await expect(api.listSubsidiaries()).rejects.toMatchObject({ code: 'subsidiary_not_found' });
    await vi.waitFor(() => expect(reads).toBe(1));
    lost = true;
    // Any number of them, while the first is out: one read at a time.
    await Promise.allSettled([api.listSubsidiaries(), api.listSubsidiaries(), api.listSubsidiaries()]);
    expect(reads).toBe(1);
    release(answer({ id: 'user-a', selectedMembership: 'company-b' }));
    // The refused confirmation and the account with none selected.
    await settled(3);
    expect(store().membership).toEqual({ userId: 'user-a', key: null, organisationId: 'org', dropped: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(reads).toBe(3);
  });

  it('a screen that keeps being refused for its own target confirms once more, and no further', async () => {
    store().selectMembership('user-a', 'company-b', 'org');
    fetchMock.mockImplementation(async (url: string) => (String(url).endsWith('/me') ? answer({ id: 'user-a', selectedMembership: 'company-b' }) : gone()));
    await Promise.allSettled(Array.from({ length: 5 }, () => api.listSubsidiaries()));
    await new Promise((r) => setTimeout(r, 20));
    expect(paths().filter((p) => p === '/me').length).toBeLessThanOrEqual(2);
    expect(store().membership).toMatchObject({ key: 'company-b' });
  });

  it('nothing is read when nothing was selected', async () => {
    fetchMock.mockImplementation(async () => gone());
    await expect(api.listSubsidiaries()).rejects.toMatchObject({ code: 'subsidiary_not_found' });
    await new Promise((r) => setTimeout(r, 0));
    expect(paths()).not.toContain('/me');
  });
});
