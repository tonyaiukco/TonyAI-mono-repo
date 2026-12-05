import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const acceptInvitation = vi.fn();
const getSession = vi.fn();
vi.mock('./supabase', () => ({ getSupabaseBrowserClient: () => ({ auth: { getSession: () => getSession() } }) }));
vi.mock('./api', () => ({
  ApiError: class ApiError extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
  api: { acceptInvitation: (token: string, invitationToken?: string | null) => acceptInvitation(token, invitationToken) },
}));

import { ACCEPT_WAIT_MS, acceptOwnInvitation } from './invitation-acceptance';

const unavailable = () => Object.assign(new Error('unavailable'), { status: 503 });

describe('acceptOwnInvitation (Codex reviews of #350 and pre-g5-security-hardening)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    acceptInvitation.mockReset();
    getSession.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  const run = async (token: string | undefined) => {
    const result = acceptOwnInvitation(token);
    await vi.runAllTimersAsync();
    return result;
  };

  it('accepts with the token it was given, and never reads the shared session', async () => {
    acceptInvitation.mockResolvedValue(undefined);
    expect(await run('token-of-the-auth-operation')).toBe(true);
    expect(acceptInvitation.mock.calls).toEqual([['token-of-the-auth-operation', null]]);
    expect(getSession).not.toHaveBeenCalled();
  });

  it('calls nothing without a token', async () => {
    expect(await run(undefined)).toBe(false);
    expect(acceptInvitation).not.toHaveBeenCalled();
  });

  it('repeats a transient failure with the same token, whatever another tab does meanwhile', async () => {
    acceptInvitation.mockRejectedValueOnce(unavailable()).mockRejectedValueOnce(unavailable()).mockResolvedValue(undefined);
    expect(await run('token-a')).toBe(true);
    expect(acceptInvitation.mock.calls).toEqual([['token-a', null], ['token-a', null], ['token-a', null]]);
    expect(getSession).not.toHaveBeenCalled();
  });

  it('stops on a refusal a repeat cannot change', async () => {
    acceptInvitation.mockRejectedValue(Object.assign(new Error('expired'), { status: 401 }));
    expect(await run('token-a')).toBe(false);
    expect(acceptInvitation).toHaveBeenCalledTimes(1);
  });

  it('answers false after ACCEPT_WAIT_MS when the API never answers, and the caller goes on', async () => {
    acceptInvitation.mockReturnValue(new Promise(() => undefined));
    const result = acceptOwnInvitation('token-a');
    await vi.advanceTimersByTimeAsync(ACCEPT_WAIT_MS - 1);
    let settled = false;
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(false);
  });
});

describe('acceptOwnInvitation — a link opened in this tab (PR2, items 19 and 22)', () => {
  const TOKEN = 'A'.repeat(43);
  const store = new Map<string, string>();
  const sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  beforeEach(() => {
    acceptInvitation.mockReset();
    store.clear();
    vi.stubGlobal('window', { sessionStorage });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('accepts with the stored link secret, then forgets it', async () => {
    sessionStorage.setItem('tonyai.invitationToken', TOKEN);
    acceptInvitation.mockResolvedValue({ organisationId: 'org-b' });
    expect(await acceptOwnInvitation('session-token')).toBe(true);
    expect(acceptInvitation.mock.calls).toEqual([['session-token', TOKEN]]);
    expect(sessionStorage.getItem('tonyai.invitationToken')).toBeNull();
  });

  it('forgets a link no longer valid and goes on as a legacy acceptance', async () => {
    sessionStorage.setItem('tonyai.invitationToken', TOKEN);
    const { ApiError } = await import('./api');
    acceptInvitation.mockRejectedValueOnce(new (ApiError as unknown as new (m: string, s: number) => Error)('gone', 410)).mockResolvedValue({ organisationId: null });
    expect(await acceptOwnInvitation('session-token')).toBe(true);
    expect(acceptInvitation.mock.calls).toEqual([['session-token', TOKEN], ['session-token', undefined]]);
    expect(sessionStorage.getItem('tonyai.invitationToken')).toBeNull();
  });
});
