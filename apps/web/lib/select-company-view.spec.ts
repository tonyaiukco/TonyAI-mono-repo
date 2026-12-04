import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/messages';
import { copyFor } from '@/lib/i18n/testing';
import type { Locale, MembershipDTO, UserRole } from '@/lib/types';
import {
  SELECT_COMPANY_PATH,
  afterCompanySelection,
  setupOrCompanyRedirect,
  automaticMembership,
  childNeedsOwnMembership,
  companiesInView,
  companySelectionRedirect,
  maySwitchCompany,
  membershipTiles,
  viewedCompanyId,
} from './select-company-view';
import { onboardingRedirect } from './onboarding-view';

/**
 * The company picker (phase3 tasks 5.2, 5.3; spec `company-selection`): who
 * sees it, what its tiles say, the top menu's "Şirket değiştir", and the
 * company screens collapsed to the selected company.
 */

const company = (key: string, shortName: string, role: UserRole, extra: Partial<MembershipDTO> = {}): MembershipDTO => ({
  key, kind: 'company', subsidiaryId: key, shortName, hasLogo: false, role, root: false, ...extra,
});
const reporter: MembershipDTO = {
  key: 'central_reporter', kind: 'central_reporter', subsidiaryId: null, shortName: null, hasLogo: false, role: 'standard_user', root: false,
};
const account = (memberships: MembershipDTO[], selectedMembership: string | null = null) => ({ memberships, selectedMembership });
const two = account([company('a', 'Alpha', 'super_admin'), company('b', 'Metal', 'standard_user')]);
const roleLabel = (locale: Locale) => (role: UserRole) => MESSAGES[locale].users.roles[role];
const tiles = (user: ReturnType<typeof account>, locale: Locale = 'en') =>
  membershipTiles(user, roleLabel(locale), copyFor('companySelection', locale));

describe('who meets the picker', () => {
  it('finishes on the register, selecting a membership first when needed', () => {
    const finished = { ...two, role: 'masterkey' as const, onboardingPending: false };
    expect(setupOrCompanyRedirect({ ...finished, memberships: two.memberships.slice(0, 1) }, '/onboarding', true)).toBe('/subsidiaries');
    expect(setupOrCompanyRedirect(finished, '/onboarding', true)).toBe('/select-company?after=onboarding');
    expect(setupOrCompanyRedirect({ ...finished, selectedMembership: 'a' }, '/onboarding', true)).toBe('/subsidiaries');
    expect(afterCompanySelection('onboarding')).toBe('/subsidiaries');
    expect(afterCompanySelection(null)).toBe('/');
  });

  it('one membership goes straight through: no picker, and it is selected without asking', () => {
    const one = account([company('a', 'Alpha', 'standard_user')], 'a');
    expect(companySelectionRedirect(one, '/')).toBeNull();
    expect(companySelectionRedirect(one, '/data-entry')).toBeNull();
    // The picker's own address leads to the dashboard: it is never shown.
    expect(companySelectionRedirect(one, SELECT_COMPANY_PATH)).toBe('/');
    expect(automaticMembership(one, null)).toBe('a');
    expect(automaticMembership(one, 'a')).toBeNull();
  });

  it('several memberships and none selected show the picker, a direct link included', () => {
    expect(companySelectionRedirect(two, '/')).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(two, '/data-entry')).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(two, SELECT_COMPANY_PATH)).toBeNull();
    expect(automaticMembership(two, null)).toBeNull();
  });

  it('once one is selected, every screen opens, and the picker stays reachable to switch', () => {
    const chosen = account(two.memberships, 'b');
    expect(companySelectionRedirect(chosen, '/data-entry')).toBeNull();
    expect(companySelectionRedirect(chosen, SELECT_COMPANY_PATH)).toBeNull();
  });

  it('no membership at all never shows the picker', () => {
    expect(companySelectionRedirect(account([]), '/')).toBeNull();
    expect(companySelectionRedirect(account([]), SELECT_COMPANY_PATH)).toBe('/');
    expect(automaticMembership(account([]), null)).toBeNull();
  });

  it('an unfinished setup: the wizard first, the picker only after it', () => {
    const masterkey = { role: 'masterkey' as const, onboardingPending: true, ...account([company('h', 'Holding', 'masterkey', { root: true }), company('b', 'Metal', 'masterkey')]) };
    const gate = (path: string) => onboardingRedirect(masterkey, path) ?? companySelectionRedirect(masterkey, path);
    expect(gate('/data-entry')).toBe('/onboarding');
    expect(gate('/onboarding')).toBeNull();
    const finished = { ...masterkey, onboardingPending: false };
    expect(onboardingRedirect(finished, '/') ?? companySelectionRedirect(finished, '/')).toBe(SELECT_COMPANY_PATH);
  });
});

describe('the tiles', () => {
  it('one per membership with its short name and role', () => {
    expect(tiles(two).map((t) => [t.name, t.role])).toEqual([['Alpha', 'Super Admin'], ['Metal', 'Standard User']]);
    expect(tiles(two, 'tr').map((t) => t.role)).toEqual(['Süper Yönetici', 'Standart Kullanıcı']);
  });

  it('a company with no logo shows the initial of its short name ("Metal" → "M")', () => {
    const metal = tiles(two)[1]!;
    expect(metal).toMatchObject({ name: 'Metal', initials: 'M', hasLogo: false });
    // Turkish upper-casing: "ışık" → "I", "istanbul" → "İ".
    const turkish = tiles(account([company('x', 'ışık', 'auditor'), company('y', 'istanbul', 'auditor')]));
    expect(turkish.map((t) => t.initials)).toEqual(['I', 'İ']);
  });

  it('a company with a logo reads it, the initial kept for an unreadable one', () => {
    const logo = tiles(account([company('a', 'Alpha', 'super_admin', { hasLogo: true }), reporter]))[0]!;
    expect(logo).toMatchObject({ hasLogo: true, initials: 'A', subsidiaryId: 'a', key: 'a' });
  });

  it('the central reporter membership is its own tile, "Merkezi raportör"', () => {
    const list = tiles(account([company('t', 'Trading', 'standard_user'), reporter]));
    expect(list).toHaveLength(2);
    expect(list[1]).toMatchObject({ kind: 'central_reporter', name: 'Central reporter', initials: null, hasLogo: false });
    expect(tiles(account([company('t', 'Trading', 'standard_user'), reporter]), 'tr')[1]!.name).toBe('Merkezi raportör');
  });

  it("the root of an organisation-wide role says it shows the whole organisation; the current tile is marked", () => {
    const masterkey = account([company('h', 'Holding', 'masterkey', { root: true }), company('b', 'Metal', 'masterkey')], 'b');
    const list = tiles(masterkey);
    expect(list.map((t) => t.note)).toEqual(['Whole organisation', null]);
    expect(list.map((t) => t.current)).toEqual([false, true]);
    expect(tiles(masterkey, 'tr')[0]!.note).toBe('Kuruluşun tamamı');
  });

  it('the heading in both languages', () => {
    expect(MESSAGES.en.companySelection.title).toBe('Which company do you want to work with?');
    expect(MESSAGES.tr.companySelection.title).toBe('Hangi şirketle çalışmak istiyorsunuz?');
  });
});

describe('"Şirket değiştir" in the top menu', () => {
  it('only for a person with more than one membership', () => {
    expect(maySwitchCompany(two)).toBe(true);
    expect(maySwitchCompany(account([company('a', 'Alpha', 'standard_user')], 'a'))).toBe(false);
    expect(maySwitchCompany(null)).toBe(false);
    expect(MESSAGES.en.nav.switchCompany).toBe('Switch company');
    expect(MESSAGES.tr.nav.switchCompany).toBe('Şirket değiştir');
  });
});

describe('the company screens collapse to the selected company', () => {
  const list = [{ id: 'h' }, { id: 'a' }, { id: 'b' }];

  it('a company role: that company alone', () => {
    const viewed = viewedCompanyId(account(two.memberships, 'b'));
    expect(viewed).toBe('b');
    expect(companiesInView(list, viewed)).toEqual([{ id: 'b' }]);
  });

  it('a masterkey or an auditor with a non-root company: that company alone; with the root: today\'s list', () => {
    const org = [company('h', 'Holding', 'auditor', { root: true }), company('a', 'Alpha', 'auditor'), company('b', 'Metal', 'auditor')];
    expect(companiesInView(list, viewedCompanyId(account(org, 'a')))).toEqual([{ id: 'a' }]);
    expect(companiesInView(list, viewedCompanyId(account(org, 'h')))).toEqual(list);
  });

  it('the central reporter membership, or no selection: the list the API answered', () => {
    expect(viewedCompanyId(account([company('t', 'Trading', 'standard_user'), reporter], 'central_reporter'))).toBeNull();
    expect(viewedCompanyId(two)).toBeNull();
    expect(viewedCompanyId(null)).toBeNull();
    expect(companiesInView(list, null)).toEqual(list);
  });
});

describe('a child company created under the selected company (phase3 D3)', () => {
  const user = (role: UserRole, selected: string, accessible: string[]) => ({
    ...account([company('gas', 'Gas', role), company('mfg', 'Mfg', 'standard_user')], selected), role, accessibleSubsidiaryIds: accessible,
  });
  it('a super_admin works in the new child: it is a membership of its own', () => {
    expect(childNeedsOwnMembership(user('super_admin', 'gas', ['gas']), 'child')).toBe(true);
  });
  it('stays put for a company already in scope, and for an organisation-wide reader', () => {
    expect(childNeedsOwnMembership(user('super_admin', 'gas', ['gas', 'child']), 'child')).toBe(false);
    expect(childNeedsOwnMembership(user('masterkey', 'gas', ['gas']), 'child')).toBe(false);
  });
});
