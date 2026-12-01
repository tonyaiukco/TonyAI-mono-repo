import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The selected membership (phase3 task 5.1, design D3): held per user in the
 * store that sign-in and the idle sign-out clear, and kept across a reload of
 * the tab in its `sessionStorage` — so the picker returns after the session
 * ends, and only then.
 */

const signOut = vi.fn();
const getSession = vi.fn();
vi.mock('./supabase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./supabase')>()),
  getSupabaseBrowserClient: () => ({ auth: { signOut: () => signOut(), getSession: () => getSession() } }),
}));

import { signOutHere } from './sign-out';
import {
  MEMBERSHIP_STORAGE_KEY,
  forgetOnSessionChange,
  forgetSignedInUser,
  membershipKeyFor,
  useAuthStore,
  useReportingContextStore,
} from './store';
import { watchIdleSession } from './watch-idle-session';

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  removeItem(key: string) { this.items.delete(key); }
}

let storage: MemoryStorage;
const store = () => useReportingContextStore.getState();
const stored = () => storage.getItem(MEMBERSHIP_STORAGE_KEY);

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('window', { sessionStorage: storage });
  useAuthStore.getState().setUser({ id: 'user-a', role: 'super_admin' } as never);
  store().selectMembership('user-a', 'company-a');
});
afterEach(() => {
  store().clear();
  useAuthStore.getState().clear();
  vi.unstubAllGlobals();
});

describe('selecting a membership', () => {
  it('holds the key for its user, in memory and in the tab', () => {
    expect(store().membership).toEqual({ userId: 'user-a', key: 'company-a' });
    expect(JSON.parse(stored()!)).toEqual({ userId: 'user-a', key: 'company-a' });
    expect(membershipKeyFor(store().membership, 'user-a')).toBe('company-a');
  });

  it("is never another person's: a different or no user reads no key", () => {
    expect(membershipKeyFor(store().membership, 'user-b')).toBeNull();
    expect(membershipKeyFor(store().membership, undefined)).toBeNull();
    expect(membershipKeyFor(null, 'user-a')).toBeNull();
  });

  it("switching company drops the previous company's remembered reporting context", () => {
    store().remember('user-a', { year: 2026, subsidiaryId: 'company-a' });
    store().selectMembership('user-a', 'company-b');
    expect(store().remembered).toBeNull();
    expect(store().membership?.key).toBe('company-b');
  });

  it('survives a reload of the tab (the store is created again from sessionStorage)', async () => {
    vi.resetModules();
    const reloaded = await import('./store');
    expect(reloaded.useReportingContextStore.getState().membership).toEqual({ userId: 'user-a', key: 'company-a' });
  });

  it('a malformed stored value is no selection', async () => {
    storage.setItem(MEMBERSHIP_STORAGE_KEY, '{"userId":"user-a"}');
    vi.resetModules();
    const reloaded = await import('./store');
    expect(reloaded.useReportingContextStore.getState().membership).toBeNull();
  });

  it('forgetting the selection alone keeps the reporting context', () => {
    store().remember('user-a', { year: 2026 });
    store().forgetMembership();
    expect(store().membership).toBeNull();
    expect(stored()).toBeNull();
    expect(store().remembered).not.toBeNull();
  });
});

describe('the selection is cleared when the session ends', () => {
  const forgotten = () => store().membership === null && stored() === null && useAuthStore.getState().user === null;

  it('at sign-in: forgetSignedInUser clears it, and the sign-in and set-password screens call it', () => {
    forgetSignedInUser();
    expect(forgotten()).toBe(true);
    const read = (file: string) => readFileSync(join(__dirname, '..', file), 'utf8');
    expect(read('app/login/page.tsx')).toMatch(/forgetSignedInUser\(\);\n\s+\/\/ An invitation whose acceptance/);
    expect(read('app/auth/set-password/set-password-form.tsx')).toMatch(/forgetSignedInUser\(\);\n\s+router\.replace\("\/"\)/);
  });

  it('at the idle sign-out: the session gate expires the session through forgetSignedInUser', async () => {
    const source = readFileSync(join(__dirname, '..', 'components/auth/session-watch.tsx'), 'utf8');
    expect(source).toMatch(/onExpire\(\) \{[^}]*forgetSignedInUser\(\);/);
    // The idle gate calls onExpire after an hour's inactivity; the gate's onExpire forgets.
    const hour = 3_600_000;
    vi.useFakeTimers().setSystemTime(10 * hour);
    try {
      const onExpire = vi.fn(() => forgetSignedInUser());
      watchIdleSession({
        tab: new EventTarget() as never, page: { cookie: '', addEventListener() {}, removeEventListener() {} } as never,
        location: { pathname: '/', replace: vi.fn(), reload: vi.fn() } as never,
        timers: { setTimeout: (cb: () => void, ms: number) => Number(setTimeout(cb, ms)), clearTimeout: (id?: number) => clearTimeout(id) },
        now: Date.now, lastActivity: () => String(8 * hour), recordActivity: vi.fn(),
        withSessionLock: (operation: () => Promise<void>) => operation(),
        signOut: vi.fn(async () => {}), onExpire, onReady: vi.fn(),
      });
      await vi.runAllTimersAsync();
      expect(onExpire).toHaveBeenCalled();
      expect(forgotten()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('at sign-out', async () => {
    signOut.mockResolvedValue({ error: null });
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    expect(await signOutHere()).toBe(true);
    expect(forgotten()).toBe(true);
  });

  it("when another tab signs out or signs someone else in; never on the same person's refresh", () => {
    forgetOnSessionChange('TOKEN_REFRESHED', 'user-a');
    expect(store().membership?.key).toBe('company-a');
    forgetOnSessionChange('SIGNED_IN', 'user-b');
    expect(store().membership).toBeNull();
    expect(stored()).toBeNull();
    store().selectMembership('user-a', 'company-a');
    forgetOnSessionChange('SIGNED_OUT', undefined);
    expect(store().membership).toBeNull();
  });
});
