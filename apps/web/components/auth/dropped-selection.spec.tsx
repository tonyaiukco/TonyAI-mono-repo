// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { MEMBERSHIP_HEADER } from '@tonyai/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SelectCompanyPage from '@/app/select-company/page';
import { MEMBERSHIP_STORAGE_KEY, useAuthStore, useReportingContextStore } from '@/lib/store';
import type { AuthUser, MembershipDTO } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { OnboardingGate } from './onboarding-gate';

/**
 * The gate, the picker, the store and `api.me()` together, over a stubbed API
 * (LP4-10, change 01): a super admin assigned to A alone works in B, below it,
 * and B leaves A's branch. No address and no reload opens A in its place: the
 * picker does, and says why.
 */
const router = { replace: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/components/i18n/language-switcher', () => ({ LanguageSwitcher: () => null }));
vi.mock('@/lib/use-sign-out', () => ({ useSignOut: () => vi.fn() }));
const showError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/i18n/hooks', () => ({ useStableErrorToast: () => showError }));
vi.mock('@/lib/supabase', () => ({
  getSupabaseBrowserClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'fixture-token', user: { id: 'u' } } } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    },
  }),
}));

const company = (key: string, authorityRootId = 'a'): MembershipDTO =>
  ({ key, kind: 'company', subsidiaryId: key, shortName: key.toUpperCase(), hasLogo: false, role: 'super_admin', root: false, authorityRootId });
/** What the API knows: the companies offered, and those it still resolves without offering them. */
let offered: string[];
let retired: string[];
const asked: (string | null)[] = [];
const account = (selectedMembership: string | null) => ({
  id: 'u', role: 'super_admin', organisationId: 'org', selectedOrganisationId: 'org', memberships: offered.map((k) => company(k)), selectedMembership,
  accessibleSubsidiaryIds: [selectedMembership], organisations: [{ organisationId: 'org', legalName: 'Org', tradingName: null, role: 'super_admin', selected: true }],
}) as unknown as AuthUser;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const api = vi.fn(async (url: string, init?: RequestInit) => {
  const key = (init?.headers as Record<string, string> | undefined)?.[MEMBERSHIP_HEADER] ?? null;
  if (url.endsWith('/me')) {
    asked.push(key);
    if (key !== null && !offered.includes(key) && !retired.includes(key)) return json({ statusCode: 404, code: 'subsidiary_not_found', message: 'x' }, 404);
    return json(account(key ?? 'a')); // the one stored role, when none is named
  }
  if (url.includes('selector-preferences')) return json({ hidden: [] });
  return json({ statusCode: 403, code: 'forbidden', message: 'x' }, 403);
});

let host: HTMLElement;
let root: Root;
const load = (path: string) => act(async () => {
  root.render(
    <IntlProvider locale="en" timeZone="UTC" messages={MESSAGES.en}>
      <OnboardingGate path={path}>{path === '/select-company' ? <SelectCompanyPage /> : <main data-testid="screen" />}</OnboardingGate>
    </IntlProvider>,
  );
});
const at = (id: string) => host.querySelector(`[data-testid="${id}"]`);
const message = () => at('select-company-dropped')?.textContent ?? null;
const stored = () => JSON.parse(sessionStorage.getItem(MEMBERSHIP_STORAGE_KEY) ?? 'null');
const mount = () => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); };
const unmount = async () => { await act(async () => root.unmount()); host.remove(); };
/** A reload: the screens and the account go, the tab's stored selection stays. */
const reload = async (path: string) => {
  await unmount();
  useAuthStore.setState({ user: null, loaded: false });
  router.replace.mockClear();
  mount();
  await load(path);
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', api);
  offered = ['a', 'c'];
  retired = [];
  asked.length = 0;
  useAuthStore.setState({ user: null, loaded: false });
  useReportingContextStore.getState().selectMembership('u', 'b', 'org');
  mount();
});
afterEach(async () => {
  await unmount();
  useReportingContextStore.getState().clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('the selected company left the person’s access', () => {
  it('a refresh of any screen leads to the picker with the message, and A is not opened, nor by a second refresh', async () => {
    await load('/review');
    expect(asked).toEqual(['b', null]);
    expect(router.replace.mock.calls).toEqual([['/select-company']]);
    expect(at('screen')).toBeNull();
    expect(stored()).toEqual({ userId: 'u', key: null, organisationId: 'org', dropped: true });

    await reload('/review');
    expect(router.replace.mock.calls).toEqual([['/select-company']]);
    expect(at('screen')).toBeNull();

    await load('/select-company');
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    expect(host.querySelectorAll('button[data-testid^="membership-tile-"]')).toHaveLength(2);
    // The next choice is the person's, and ends the message.
    await act(async () => { (at('membership-tile-c') as HTMLElement).click(); });
    expect(router.replace).toHaveBeenLastCalledWith('/subsidiaries');
    expect(stored()).toEqual({ userId: 'u', key: 'c', organisationId: 'org' });
    expect(message()).toBeNull();
  });

  it('a full load of the picker itself says so and selects nothing', async () => {
    await load('/select-company');
    expect(message()).toBe(MESSAGES.en.companySelection.dropped);
    expect(stored()).toMatchObject({ key: null, dropped: true });
  });

  it('a retired company, still answered as selected, stays selected on a screen', async () => {
    retired = ['b'];
    await load('/review');
    expect(at('screen')).not.toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ key: 'b' });
  });

  it('with no selection yet, the one stored role is selected without a question', async () => {
    useReportingContextStore.getState().clear();
    await load('/review');
    expect(at('screen')).not.toBeNull();
    expect(stored()).toMatchObject({ key: 'a' });
  });
});
