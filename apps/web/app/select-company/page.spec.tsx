// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api';
import { useAuthStore, useReportingContextStore } from '@/lib/store';
import type { AuthUser, MembershipDTO } from '@/lib/types';
import { MESSAGES } from '@/messages';
import SelectCompanyPage from './page';

/**
 * The selection screen reads the account again whenever it opens, and never
 * opens another company in place of one that is gone (LP4-10, change 01).
 */
const router = { replace: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/components/auth/onboarding-gate', () => ({ useGateAccount: () => null }));
vi.mock('@/components/i18n/language-switcher', () => ({ LanguageSwitcher: () => null }));
vi.mock('@/lib/use-sign-out', () => ({ useSignOut: () => vi.fn() }));
const showError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/i18n/hooks', () => ({ useStableErrorToast: () => showError }));
vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  api: { me: vi.fn(), listSelectorPreferences: vi.fn(), setSelectorVisibility: vi.fn(), listStaffOrganisations: vi.fn(async () => { throw new Error('not staff'); }), getSubsidiaryLogo: vi.fn() },
}));

const tile = (key: string, authorityRootId = 'a'): MembershipDTO =>
  ({ key, kind: 'company', subsidiaryId: key, shortName: key.toUpperCase(), hasLogo: false, role: 'super_admin', root: false, authorityRootId });
const me = (keys: string[], selectedMembership: string | null = 'a') => ({
  id: 'u', role: 'super_admin', organisationId: 'org', selectedOrganisationId: 'org', memberships: keys.map((k) => tile(k)), selectedMembership,
  accessibleSubsidiaryIds: keys, organisations: [{ organisationId: 'org', legalName: 'Org', tradingName: null, role: 'super_admin', selected: true }],
}) as unknown as AuthUser;

let host: HTMLElement;
let root: Root;
const shown = () => [...host.querySelectorAll('button[data-testid^="membership-tile-"]')].map((e) => e.getAttribute('data-testid')!.slice('membership-tile-'.length));
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const open = (locale: 'en' | 'tr' = 'en') => act(async () => {
  root.render(<IntlProvider locale={locale} timeZone="UTC" messages={MESSAGES[locale]}><SelectCompanyPage /></IntlProvider>);
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(api.listSelectorPreferences).mockResolvedValue({ hidden: [] });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  // The account the previous screens read, before company B was added under A.
  useAuthStore.setState({ user: me(['a']), loaded: true });
  useReportingContextStore.getState().selectMembership('u', 'a', 'org');
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useReportingContextStore.getState().clear();
  vi.unstubAllGlobals();
});

describe('the selection screen', () => {
  it('lists a company added since the account was read, account first and preferences after it', async () => {
    const order: string[] = [];
    vi.mocked(api.me).mockImplementation(async () => { order.push('me'); return me(['a', 'b']); });
    vi.mocked(api.listSelectorPreferences).mockImplementation(async () => { order.push('preferences'); return { hidden: [] }; });
    await open();
    expect(order).toEqual(['me', 'preferences']);
    expect(shown()).toEqual(['a', 'b']);
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  it('shows nothing of the old list while it reads', async () => {
    vi.mocked(api.me).mockReturnValue(new Promise(() => undefined));
    await open();
    expect(shown()).toEqual([]);
    expect(host.textContent).toContain(MESSAGES.en.companySelection.opening);
  });

  it('a failed read is reported once and offered again', async () => {
    vi.mocked(api.me).mockRejectedValueOnce(new ApiError('x', 500, 'internal_error')).mockResolvedValue(me(['a', 'b']));
    await open();
    expect(showError).toHaveBeenCalledTimes(1);
    expect(api.listSelectorPreferences).not.toHaveBeenCalled();
    await click([...host.querySelectorAll('button')].find((b) => b.textContent === MESSAGES.en.companySelection.deletion.retry));
    expect(shown()).toEqual(['a', 'b']);
  });

  it('a hidden inherited company stays out of the list, and is under the hidden entries', async () => {
    vi.mocked(api.me).mockResolvedValue(me(['a', 'b']));
    vi.mocked(api.listSelectorPreferences).mockResolvedValue({ hidden: [{ kind: 'company', organisationId: 'org', subsidiaryId: 'b' }] });
    await open();
    expect(shown()).toEqual(['a']);
    await click([...host.querySelectorAll('button')].find((b) => b.textContent === MESSAGES.en.companySelection.visibility.hidden));
    expect(shown()).toEqual(['b']);
  });

  it('opens the chosen company once the account is read under it', async () => {
    vi.mocked(api.me).mockResolvedValueOnce(me(['a', 'b'])).mockResolvedValue(me(['a', 'b'], 'b'));
    await open();
    await click(host.querySelector('[data-testid="membership-tile-b"]'));
    expect(router.replace).toHaveBeenCalledWith('/subsidiaries');
    expect(useAuthStore.getState().user?.selectedMembership).toBe('b');
  });

  it.each(['en', 'tr'] as const)('a tile whose company is gone keeps the person here, says so (%s) and refreshes the list', async (locale) => {
    // `/me` drops the selection and answers the default company instead.
    vi.mocked(api.me).mockResolvedValueOnce(me(['a', 'b', 'c'])).mockResolvedValue(me(['a', 'c'], 'a'));
    await open(locale);
    await click(host.querySelector('[data-testid="membership-tile-b"]'));
    expect(router.replace).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')?.textContent).toBe(MESSAGES[locale].companySelection.dropped);
    expect(shown()).toEqual(['a', 'c']);
    expect((host.querySelector('[data-testid="membership-tile-c"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a selection revoked while working: the current companies and a message, with no reload', async () => {
    useReportingContextStore.getState().selectMembership('u', 'b', 'org');
    vi.mocked(api.me).mockResolvedValue(me(['a', 'c'], 'a'));
    await open();
    expect(shown()).toEqual(['a', 'c']);
    expect(host.querySelector('[role=alert]')?.textContent).toBe(MESSAGES.en.companySelection.dropped);
    expect([showError.mock.calls.length, router.replace.mock.calls.length]).toEqual([0, 0]);
  });

  it('a choice that fails puts the previous selection back, and a later one clears an old message', async () => {
    vi.mocked(api.me).mockResolvedValueOnce(me(['a', 'b', 'c'])).mockRejectedValueOnce(new ApiError('x', 500, 'internal_error'))
      .mockResolvedValueOnce(me(['a', 'c'], 'a')).mockReturnValue(new Promise(() => undefined));
    await open();
    await click(host.querySelector('[data-testid="membership-tile-b"]'));
    expect(useReportingContextStore.getState().membership).toEqual({ userId: 'u', key: 'a', organisationId: 'org' });
    expect([showError.mock.calls.length, router.replace.mock.calls.length]).toEqual([1, 0]);
    await click(host.querySelector('[data-testid="membership-tile-b"]'));
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    await click(host.querySelector('[data-testid="membership-tile-c"]'));
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  it('another organisation whose only company is gone when it opens: the person stays and is told', async () => {
    const organisations = [
      { organisationId: 'org', legalName: 'Org', tradingName: null, role: 'super_admin', selected: true },
      { organisationId: 'other', legalName: 'Other', tradingName: null, role: 'super_admin', selected: false },
    ];
    const here = { ...me(['a']), organisations } as unknown as AuthUser;
    const there = (keys: string[], selected: string | null) => ({ ...me(keys, selected), organisations, selectedOrganisationId: 'other' }) as unknown as AuthUser;
    useReportingContextStore.getState().dropMembership('u', 'org');
    useAuthStore.setState({ user: here, loaded: true });
    let settle!: (user: AuthUser) => void;
    vi.mocked(api.me).mockResolvedValueOnce(here).mockReturnValueOnce(new Promise((resolve) => { settle = resolve; })).mockResolvedValueOnce(there([], null));
    await open();
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    await click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Other')));
    expect(host.querySelector('[role=alert]')).toBeNull();
    await act(async () => settle(there(['a'], 'a')));
    expect(router.replace).not.toHaveBeenCalled();
    expect(useReportingContextStore.getState().membership).toEqual({ userId: 'u', key: null, organisationId: 'other', dropped: true });
    expect(host.querySelector('[role=alert]')?.textContent).toBe(MESSAGES.en.companySelection.dropped);
  });

  it.each([['the first', 1], ['the second', 2]] as const)('switching organisation fails at %s read: the selection and the account it started from are back', async (_, failing) => {
    const organisations = ['org', 'other'].map((organisationId) => ({ organisationId, legalName: organisationId === 'org' ? 'Org' : 'Other', tradingName: null, role: 'super_admin', selected: organisationId === 'org' }));
    const here = { ...me(['a', 'c'], 'c'), organisations } as unknown as AuthUser;
    const there = { ...me(['a']), organisations, selectedOrganisationId: 'other' } as unknown as AuthUser;
    useReportingContextStore.getState().selectMembership('u', 'c', 'org');
    useAuthStore.setState({ user: here, loaded: true });
    const read = vi.mocked(api.me).mockResolvedValueOnce(here);
    if (failing === 2) read.mockResolvedValueOnce(there);
    read.mockRejectedValueOnce(new ApiError('x', 500, 'internal_error'));
    await open();
    await click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Other')));
    expect(showError).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();
    expect(useReportingContextStore.getState().membership).toEqual({ userId: 'u', key: 'c', organisationId: 'org' });
    expect(useAuthStore.getState().user).toMatchObject({ selectedOrganisationId: 'org', selectedMembership: 'c' });
  });

  it('after a drop no tile is the current one, and with none left the message offers no other', async () => {
    useReportingContextStore.getState().dropMembership('u', 'org');
    vi.mocked(api.me).mockResolvedValue(me(['a', 'c'], 'a'));
    await open();
    expect(shown()).toEqual(['a', 'c']);
    expect(host.querySelector('[aria-current]')).toBeNull();
    await act(async () => { useAuthStore.setState({ user: me([], null) }); });
    expect(host.querySelector('[data-testid="select-company-empty"]')).not.toBeNull();
    expect(host.querySelector('[role=alert]')?.textContent).toBe(MESSAGES.en.companySelection.droppedNoneLeft);
  });
});
