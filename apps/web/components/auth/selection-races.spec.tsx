// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { CENTRAL_REPORTER_MEMBERSHIP, MEMBERSHIP_HEADER, ORGANISATION_HEADER } from '@tonyai/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser, MembershipDTO } from '@/lib/types';
import { MESSAGES } from '@/messages';

/**
 * The gate, the picker, the stores and `api.me()` together over a stubbed API,
 * whose account answers a case may hold back (Codex review of LP4-10 change 01,
 * F6, F7, F11). The person is assigned to A in X and works in B, below it; Y
 * is another organisation with one company.
 */
const router = { replace: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/components/i18n/language-switcher', () => ({ LanguageSwitcher: () => null }));
vi.mock('@/lib/use-sign-out', () => ({ useSignOut: () => vi.fn() }));
const showError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/i18n/hooks', () => ({ useStableErrorToast: () => showError }));
// jsdom has no full navigation: crossing organisations opens through the router too.
vi.mock('@/lib/select-company-view', async (load) => ({ ...(await load<typeof import('@/lib/select-company-view')>()), crossesOrganisation: () => false }));
const session = vi.hoisted(() => ({ userId: 'u' }));

// The app's own modules, loaded again by a page load: the stores then start
// from what `sessionStorage` holds, as a reloaded tab's do.
let SelectCompanyPage: (typeof import('@/app/select-company/page'))['default'];
let OnboardingGate: (typeof import('./onboarding-gate'))['OnboardingGate'];
let api: (typeof import('@/lib/api'))['api'];
let MEMBERSHIP_STORAGE_KEY: string;
let forgetOnSessionChange: (typeof import('@/lib/store'))['forgetOnSessionChange'];
let useReportingContextStore: (typeof import('@/lib/store'))['useReportingContextStore'];
const pageLoad = async () => {
  vi.resetModules();
  ({ MEMBERSHIP_STORAGE_KEY, forgetOnSessionChange, useReportingContextStore } = await import('@/lib/store'));
  ({ api } = await import('@/lib/api'));
  ({ OnboardingGate } = await import('./onboarding-gate'));
  ({ default: SelectCompanyPage } = await import('@/app/select-company/page'));
};
vi.mock('@/lib/supabase', () => ({
  getSupabaseBrowserClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'fixture-token', user: { id: session.userId } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    },
  }),
}));

const company = (key: string, authorityRootId: string): MembershipDTO =>
  ({ key, kind: 'company', subsidiaryId: key, shortName: key.toUpperCase(), hasLogo: false, role: 'super_admin', root: false, authorityRootId });
/** What the API knows: each organisation the person is in, with its companies. */
let held: Record<string, MembershipDTO[]>;
const asked: [organisation: string | null, membership: string | null][] = [];
/** Set by a case: the next account answer waits for it, and is computed after it. */
let hold: Promise<Response | void> | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refused = (code: string) => json({ statusCode: 404, code, message: 'x' }, 404);

function account(organisation: string | null, key: string | null): Response {
  const names = Object.keys(held);
  if (organisation !== null && !names.includes(organisation)) return refused('organisation_not_found');
  const at = organisation ?? (names.length === 1 ? names[0]! : null);
  const memberships = at ? held[at]! : [];
  if (key !== null && !memberships.some((m) => m.key === key)) return refused('subsidiary_not_found');
  const stored = memberships.filter((m) => m.authorityRootId === m.key);
  const selected = key ?? (stored.length === 1 ? stored[0]!.key : null);
  return json({
    id: session.userId, role: 'super_admin', organisationId: at, selectedOrganisationId: at, memberships, selectedMembership: selected, accessibleSubsidiaryIds: selected ? [selected] : [],
    organisations: names.map((organisationId) => ({ organisationId, legalName: `Org ${organisationId.toUpperCase()}`, tradingName: null, role: 'super_admin', selected: organisationId === at })),
  } as unknown as AuthUser);
}
const server = vi.fn(async (url: string, init?: RequestInit) => {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const organisation = headers[ORGANISATION_HEADER] ?? null;
  const key = headers[MEMBERSHIP_HEADER] ?? null;
  if (url.endsWith('/me')) {
    asked.push([organisation, key]);
    const waiting = hold;
    hold = null;
    return (await waiting) ?? account(organisation, key);
  }
  if (url.includes('selector-preferences')) return json({ hidden: [] });
  if (url.includes('/subsidiaries')) return key !== null && account(organisation, key).ok && !url.includes('unknown') ? json([]) : refused('subsidiary_not_found');
  return json({ statusCode: 403, code: 'forbidden', message: 'x' }, 403);
});

/** A screen that reads its account once, and its data again on a click, as Reports does with its period. */
function Screen() {
  const [failed, setFailed] = useState(0);
  const read = (request: () => Promise<unknown>) => void request().catch(() => setFailed((n) => n + 1));
  return (
    <main data-testid="screen" data-failed={failed}>
      <button data-testid="refresh" onClick={() => read(() => api.listSubsidiaries())} />
      <button data-testid="unknown" onClick={() => read(() => api.getSubsidiary('unknown'))} />
    </main>
  );
}

let host: HTMLElement;
let root: Root;
const load = (path: string) => act(async () => {
  root.render(
    <IntlProvider locale="en" timeZone="UTC" messages={MESSAGES.en}>
      <OnboardingGate path={path}>{path === '/select-company' ? <SelectCompanyPage /> : <Screen />}</OnboardingGate>
    </IntlProvider>,
  );
});
const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (el: HTMLElement | null | undefined) => act(async () => { el!.click(); });
const organisation = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(name));
const stored = () => JSON.parse(sessionStorage.getItem(MEMBERSHIP_STORAGE_KEY) ?? 'null');
const message = () => at('select-company-dropped')?.textContent ?? null;
const mount = () => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); };
const unmount = async () => { await act(async () => root.unmount()); host.remove(); };
const reload = async (path: string) => {
  await unmount();
  await pageLoad();
  router.replace.mockClear();
  mount();
  await load(path);
};
const holdNext = () => { let release!: (answer?: Response) => void; hold = new Promise((r) => { release = r as never; }); return (answer?: Response) => act(async () => release(answer)); };

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', server);
  held = { x: [company('a', 'a'), company('b', 'a'), company('c', 'a')], y: [company('y1', 'y1')] };
  asked.length = 0;
  hold = null;
  session.userId = 'u';
  sessionStorage.clear();
  await pageLoad();
  useReportingContextStore.getState().selectMembership('u', 'b', 'x');
  mount();
});
afterEach(async () => {
  await unmount();
  useReportingContextStore.getState().clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('choosing another organisation while its account is read (F6)', () => {
  it('selects nothing of the organisation being left, and opens the other one when it answers', async () => {
    await load('/select-company');
    const release = holdNext();
    await press(organisation('Org Y'));
    expect(stored()).toEqual({ userId: 'u', key: null, organisationId: 'y' });
    await release();
    expect(stored()).toEqual({ userId: 'u', key: 'y1', organisationId: 'y' });
    expect(router.replace).toHaveBeenLastCalledWith('/subsidiaries');
    expect(asked).not.toContainEqual(['x', 'a']);
  });

  it('its failure brings the company worked in back, and the picker is usable', async () => {
    await load('/select-company');
    const release = holdNext();
    await press(organisation('Org Y'));
    await release(json({ statusCode: 500, code: 'internal_error', message: 'x' }, 500));
    expect(showError).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual({ userId: 'u', key: 'b', organisationId: 'x' });
    await press(at('membership-tile-c'));
    expect(stored()).toEqual({ userId: 'u', key: 'c', organisationId: 'x' });
    expect(router.replace).toHaveBeenLastCalledWith('/subsidiaries');
  });

  it('it leaves the person\'s access meanwhile: the picker says so, opens nothing, and is usable', async () => {
    await load('/select-company');
    const release = holdNext();
    await press(organisation('Org Y'));
    delete held.y;
    await release();
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    expect(stored()).toEqual({ userId: 'u', key: null, dropped: true });
    expect(router.replace).not.toHaveBeenCalled();
    await press(at('membership-tile-b'));
    expect(stored()).toMatchObject({ key: 'b', organisationId: 'x' });
  });
});

/**
 * F34 (Codex round 4): the membership of Y ends between the guard, which let the
 * request in under Y, and the account's own reading: 200, naming no
 * organisation, and only the one left.
 */
describe('another organisation is lost and its account still answers 200', () => {
  const answeredWithNone = () => json({
    id: session.userId, role: 'super_admin', organisationId: null, selectedOrganisationId: null, memberships: [], selectedMembership: null, accessibleSubsidiaryIds: [],
    organisations: [{ organisationId: 'x', legalName: 'Org X', tradingName: null, role: 'super_admin', selected: false }],
  });
  const lost = { userId: 'u', key: null, dropped: true };
  beforeEach(() => { held.y = [company('y1', 'y1'), company('y2', 'y2')]; });

  it.each(['has several companies left', 'has one company left'] as const)('the organisation worked in %s: the picker says so, lists what is left and opens nothing, nor does a reload', async (left) => {
    if (left === 'has one company left') held.x = [company('b', 'b')];
    await load('/select-company');
    expect(organisation('Org Y')).toBeDefined();
    const release = holdNext();
    await press(organisation('Org Y'));
    delete held.y;
    await release(answeredWithNone());
    expect(stored()).toEqual(lost);
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    expect(organisation('Org Y')).toBeUndefined();
    expect(at('membership-tile-b')).not.toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    expect(showError).not.toHaveBeenCalled();
    await reload('/review');
    expect(router.replace.mock.calls).toEqual([['/select-company']]);
    expect(stored()).toEqual(lost);
    await load('/select-company');
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    await press(at('membership-tile-b'));
    expect(stored()).toEqual({ userId: 'u', key: 'b', organisationId: 'x' });
  });

  it('a page loaded with the organisation chosen and no company yet goes to the picker with the message', async () => {
    useReportingContextStore.getState().selectOrganisation('u', 'y');
    delete held.y;
    held.x = [company('b', 'b')];
    hold = Promise.resolve(answeredWithNone());
    await load('/review');
    expect(router.replace.mock.calls).toEqual([['/select-company']]);
    expect(stored()).toEqual(lost);
  });

  it('a central reporter\'s tile of it is chosen, and the organisation left has one too: that one is not opened', async () => {
    const central = { ...company(CENTRAL_REPORTER_MEMBERSHIP, 'y'), kind: 'central_reporter', subsidiaryId: null, role: 'standard_user', authorityRootId: null } as MembershipDTO;
    held = { x: [central], y: [central, company('y1', 'y1')] };
    useReportingContextStore.getState().selectOrganisation('u', 'y');
    await load('/select-company');
    const release = holdNext();
    await press(at(`membership-tile-${central.key}`));
    delete held.y;
    // The account read again answers with the one membership left, of the same key.
    const again = Promise.resolve(json({ ...(await account('x', null).json() as object), selectedMembership: central.key }));
    const answered = release(answeredWithNone());
    hold = again;
    await answered;
    expect(router.replace).not.toHaveBeenCalled();
    expect(stored()).toEqual(lost);
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    expect(at(`membership-tile-${central.key}`)?.hasAttribute('disabled')).toBe(false);
  });

  it('the account read after it fails: it stays lost, and nothing is brought back', async () => {
    await load('/select-company');
    const release = holdNext();
    await press(organisation('Org Y'));
    delete held.y;
    // Set once the held answer is taken: the read that follows it.
    const failed = release(answeredWithNone());
    hold = Promise.resolve(json({ statusCode: 500, code: 'internal_error', message: 'x' }, 500));
    await failed;
    expect(showError).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual(lost);
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
  });

  it('another person signs in while it is read: the answer drops nothing of theirs', async () => {
    await load('/select-company');
    const release = holdNext();
    await press(organisation('Org Y'));
    const late = answeredWithNone();
    session.userId = 'v';
    forgetOnSessionChange('SIGNED_IN', 'v');
    await release(late);
    expect(stored()?.dropped).toBeUndefined();
    expect(message()).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe('an organisation lost while a choice is read is not brought back', () => {
  const failure = () => json({ statusCode: 500, code: 'internal_error', message: 'x' }, 500);

  it.each([
    ['a company', 'x', () => at('membership-tile-c')],
    ['an organisation', 'y', () => organisation('Org Y')],
  ] as const)('%s was chosen, and the account read after the loss fails: nothing is restored', async (_what, lost, tile) => {
    await load('/select-company');
    const release = holdNext();
    await press(tile());
    delete held[lost];
    hold = Promise.resolve(failure());
    await release();
    expect(showError).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual({ userId: 'u', key: null, dropped: true });
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('the company worked in is chosen again and is lost, the account read after it fails: it stays lost, also after a reload (Codex review round 2, F19)', async () => {
    await load('/select-company');
    held.x = held.x!.filter((m) => m.key !== 'b');
    const release = holdNext();
    await press(at('membership-tile-b'));
    hold = Promise.resolve(failure());
    await release();
    expect(showError).toHaveBeenCalledTimes(1);
    const lost = { userId: 'u', key: null, organisationId: 'x', dropped: true };
    expect(stored()).toEqual(lost);
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    await reload('/review');
    expect(router.replace.mock.calls).toEqual([['/select-company']]);
    expect(stored()).toEqual(lost);
    await load('/select-company');
    await press(at('membership-tile-c'));
    expect(stored()).toEqual({ userId: 'u', key: 'c', organisationId: 'x' });
  });

  it.each([
    ['nothing was selected yet', () => useReportingContextStore.getState().clear(), 'x'],
    ['only the organisation was selected', () => useReportingContextStore.getState().selectOrganisation('u', 'x'), 'x'],
  ] as const)('a first choice is lost while %s, the account read after it fails: the picker keeps saying so, and a reload does not open the company left (Codex round 3, F29)', async (_what, start, organisationId) => {
    // Two companies of their own: neither opens by itself.
    held = { x: [company('a', 'a'), company('b', 'b')] };
    start();
    await load('/select-company');
    held.x = held.x!.filter((m) => m.key !== 'b');
    const release = holdNext();
    await press(at('membership-tile-b'));
    hold = Promise.resolve(failure());
    await release();
    expect(showError).toHaveBeenCalledTimes(1);
    const lost = { userId: 'u', key: null, organisationId, dropped: true };
    expect(stored()).toEqual(lost);
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    await reload('/review');
    expect(router.replace.mock.calls).toEqual([['/select-company']]);
    expect(stored()).toEqual(lost);
    await load('/select-company');
    await press(at('membership-tile-a'));
    expect(stored()).toEqual({ userId: 'u', key: 'a', organisationId });
  });

  it('another organisation\'s only company is lost before anything was selected: the picker says so, in the organisation still on screen (Codex round 3, F29)', async () => {
    held = { x: [company('a', 'a'), company('b', 'b')], y: [company('y1', 'y1')] };
    useReportingContextStore.getState().selectOrganisation('u', 'x');
    await load('/select-company');
    const releaseAccount = holdNext();
    await press(organisation('Org Y'));
    const releaseOnly = holdNext();
    await releaseAccount(account('y', null));
    held.y = [];
    hold = Promise.resolve(failure());
    await releaseOnly();
    expect(showError).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual({ userId: 'u', key: null, organisationId: 'x', dropped: true });
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    await press(at('membership-tile-a'));
    expect(stored()).toEqual({ userId: 'u', key: 'a', organisationId: 'x' });
  });

  it('a choice that failed and lost nothing leaves nothing selected and says nothing', async () => {
    held = { x: [company('a', 'a'), company('b', 'b')] };
    useReportingContextStore.getState().clear();
    await load('/select-company');
    const release = holdNext();
    await press(at('membership-tile-b'));
    await release(failure());
    expect(stored()).toBeNull();
    expect(message()).toBeNull();
  });

  it('another organisation\'s only membership has the same key and is lost: the one worked in comes back', async () => {
    const central = { ...company(CENTRAL_REPORTER_MEMBERSHIP, 'x'), kind: 'central_reporter', subsidiaryId: null, role: 'standard_user', authorityRootId: null } as MembershipDTO;
    held = { x: [central], y: [central] };
    useReportingContextStore.getState().selectMembership('u', central.key, 'x');
    await load('/select-company');
    const releaseAccount = holdNext();
    await press(organisation('Org Y'));
    const releaseOnly = holdNext();
    await releaseAccount(account('y', null));
    expect(stored()).toEqual({ userId: 'u', key: central.key, organisationId: 'y' });
    held = { x: [central], y: [] };
    hold = Promise.resolve(failure());
    await releaseOnly();
    expect(showError).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual({ userId: 'u', key: central.key, organisationId: 'x' });
    expect(message()).toBeNull();
  });

  it('another person signs in while a company opens: nothing is said to be lost for them', async () => {
    await load('/select-company');
    const release = holdNext();
    await press(at('membership-tile-c'));
    session.userId = 'v';
    forgetOnSessionChange('SIGNED_IN', 'v');
    await release();
    expect(stored()?.dropped).toBeUndefined();
    expect(message()).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('another company is chosen and is lost, the account read after it fails: the company worked in stays', async () => {
    await load('/select-company');
    held.x = held.x!.filter((m) => m.key !== 'c');
    const release = holdNext();
    await press(at('membership-tile-c'));
    hold = Promise.resolve(failure());
    await release();
    expect(stored()).toEqual({ userId: 'u', key: 'b', organisationId: 'x' });
  });

  it('it is lost between its account and its only company\'s: the picker names neither', async () => {
    await load('/select-company');
    const release = holdNext();
    await press(organisation('Org Y'));
    const second = holdNext();
    await release();
    expect(stored()).toMatchObject({ key: 'y1', organisationId: 'y' });
    delete held.y;
    await second();
    expect(stored()).toEqual({ userId: 'u', key: null, dropped: true });
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    expect(router.replace).not.toHaveBeenCalled();
    await press(at('membership-tile-b'));
    expect(stored()).toMatchObject({ key: 'b', organisationId: 'x' });
  });
});

describe('the whole organisation left the person\'s access (F7)', () => {
  it('the picker with the message, and the one company left is not opened, nor by a reload', async () => {
    delete held.x;
    await load('/review');
    for (let time = 0; time < 2; time += 1) {
      expect(router.replace.mock.calls).toEqual([['/select-company']]);
      expect(at('screen')).toBeNull();
      expect(stored()).toEqual({ userId: 'u', key: null, dropped: true });
      await reload('/review');
    }
    await load('/select-company');
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    await press(at('membership-tile-y1'));
    expect(stored()).toEqual({ userId: 'u', key: 'y1', organisationId: 'y' });
    expect(message()).toBeNull();
  });
});

describe('the company is lost under a screen already open (F11)', () => {
  it('the next refused read opens the picker with the message', async () => {
    await load('/reports');
    expect(at('screen')).not.toBeNull();
    held.x = held.x!.filter((m) => m.key !== 'b');
    await press(at('refresh'));
    await vi.waitFor(() => expect(router.replace.mock.calls).toEqual([['/select-company']]));
    expect(at('screen')).toBeNull();
    // The opening read, the refused confirmation and the account with none selected: no more.
    expect(asked).toEqual([['x', 'b'], ['x', 'b'], ['x', null]]);
    await load('/select-company');
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
  });

  it('an unknown target of the request itself leaves the screen and the company as they are', async () => {
    await load('/reports');
    await press(at('unknown'));
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(at('screen')!.dataset.failed).toBe('1');
    expect(router.replace).not.toHaveBeenCalled();
    expect(stored()).toEqual({ userId: 'u', key: 'b', organisationId: 'x' });
  });
});
