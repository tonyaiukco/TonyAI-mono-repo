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
  answersSelection,
  isCurrentOrganisationGeneration,
  organisationGeneration,
  organisationIdFor,
  forgetOnSessionChange,
  forgetSignedInUser,
  membershipDroppedFor,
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

  it('a dropped company is still dropped after a reload, and a restored selection still selected', async () => {
    const reloaded = async () => {
      vi.resetModules();
      return (await import('./store')).useReportingContextStore.getState().membership;
    };
    store().dropMembership('user-a', 'org-b');
    expect(await reloaded()).toEqual({ userId: 'user-a', key: null, organisationId: 'org-b', dropped: true });
    store().dropMembership('user-a');
    expect(await reloaded()).toEqual({ userId: 'user-a', key: null, dropped: true });
    expect([membershipDroppedFor(store().membership, 'user-a'), membershipDroppedFor(store().membership, 'user-b')]).toEqual([true, false]);
    store().restoreMembership({ userId: 'user-a', key: 'company-b', organisationId: 'org-b' });
    expect(await reloaded()).toEqual({ userId: 'user-a', key: 'company-b', organisationId: 'org-b' });
    store().restoreMembership(null);
    expect(await reloaded()).toBeNull();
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

describe('switching organisation (phase3-round2 task 3.1)', () => {
  it('an organisation is chosen before any of its memberships: no key is sent, and it survives a reload', async () => {
    store().remember('user-a', { year: 2026 });
    store().selectOrganisation('user-a', 'org-b');
    expect(store().membership).toEqual({ userId: 'user-a', key: null, organisationId: 'org-b' });
    expect(store().remembered).toBeNull();
    expect(membershipKeyFor(store().membership, 'user-a')).toBeNull();
    expect(organisationIdFor(store().membership, 'user-a')).toBe('org-b');
    vi.resetModules();
    const reloaded = await import('./store');
    expect(reloaded.useReportingContextStore.getState().membership).toEqual({ userId: 'user-a', key: null, organisationId: 'org-b' });
  });

  it('a request made before a switch is recognised as stale; a company switch inside one organisation is not a switch', () => {
    store().selectMembership('user-a', 'company-a', 'org-a');
    const before = organisationGeneration();
    store().selectMembership('user-a', 'company-b', 'org-a');
    expect(isCurrentOrganisationGeneration(before)).toBe(true);
    store().selectOrganisation('user-a', 'org-b');
    expect(isCurrentOrganisationGeneration(before)).toBe(false);
    const inB = organisationGeneration();
    store().clear();
    expect(isCurrentOrganisationGeneration(inB)).toBe(false);
  });

  it("a late account read in the previous organisation never replaces the selected one's", () => {
    store().selectOrganisation('user-a', 'org-b');
    const late = { id: 'user-a', role: 'masterkey', selectedOrganisationId: 'org-a' } as never;
    const current = { id: 'user-a', role: 'standard_user', selectedOrganisationId: 'org-b' } as never;
    expect(answersSelection(late, store().membership)).toBe(false);
    useAuthStore.getState().setUser(current);
    useAuthStore.getState().setUser(late);
    expect(useAuthStore.getState().user).toBe(current);
    // Within one organisation: an answer read under A never replaces B's, whatever it lists.
    store().selectMembership('user-a', 'company-b', 'org-b');
    const atB = { id: 'user-a', selectedOrganisationId: 'org-b', selectedMembership: 'company-b' } as never;
    useAuthStore.getState().setUser(atB);
    for (const selectedMembership of ['company-a', null]) {
      useAuthStore.getState().setUser({ id: 'user-a', selectedOrganisationId: 'org-b', selectedMembership, memberships: [{ key: 'company-a' }, { key: 'company-b' }] } as never);
    }
    expect(useAuthStore.getState().user).toBe(atB);
    store().selectOrganisation('user-a', 'org-b');
    // An answer from before Round 2, or with no organisation selected, is taken as it is.
    expect(answersSelection({ id: 'user-a' }, store().membership)).toBe(true);
    expect(answersSelection(late, null)).toBe(true);
    expect(answersSelection({ id: 'user-b', selectedOrganisationId: 'org-a' }, store().membership)).toBe(true);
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
