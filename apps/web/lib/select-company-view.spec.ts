import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/messages';
import { copyFor } from '@/lib/i18n/testing';
import type { Locale, MembershipDTO, OrganisationContextDTO, UserRole } from '@/lib/types';
import {
  SELECT_COMPANY_PATH,
  afterCompanySelection,
  setupOrCompanyRedirect,
  automaticMembership,
  childNeedsOwnMembership,
  companiesInView,
  companySelectionRedirect,
  crossesOrganisation,
  mayCreateOrganisation,
  maySwitchCompany,
  membershipAfterOrganisation,
  membershipTiles,
  organisationCreateBody,
  organisationGroups,
  pickerIsEmpty,
  tileDestination,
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
const account = (memberships: MembershipDTO[], selectedMembership: string | null = null) => ({ memberships, selectedMembership, accessibleSubsidiaryIds: memberships.flatMap(m => m.subsidiaryId ? [m.subsidiaryId] : []) });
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
    expect(tiles(two, 'tr').map((t) => t.role)).toEqual(['Süper yönetici', 'Veri girici']);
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

/**
 * phase3-round2 (task 3.1, 3.2; spec `company-selection` "One picker creates
 * and switches independent organisations"): organisations on the picker, the
 * screen each tile opens, the masterkey's "Add company" and the empty state.
 */
const org = (organisationId: string, legalName: string, role: UserRole, selected = false, tradingName: string | null = null): OrganisationContextDTO => ({
  organisationId, legalName, tradingName, role, selected,
});
const multi = (selectedOrganisationId: string | null, memberships: MembershipDTO[] = [], selectedMembership: string | null = null, role: UserRole = 'standard_user') => ({
  ...account(memberships, selectedMembership),
  organisations: [org('A', 'Alpha Holding', 'masterkey', selectedOrganisationId === 'A', 'Alpha'), org('B', 'Beta Group', 'standard_user', selectedOrganisationId === 'B')],
  selectedOrganisationId,
  role,
});

describe('several organisations (phase3-round2 task 3.1)', () => {
  it('none selected: the picker first, from any address — before any tenant data', () => {
    const user = multi(null);
    expect(companySelectionRedirect(user, '/')).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(user, '/reports?year=2025')).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(user, SELECT_COMPANY_PATH)).toBeNull();
    expect(automaticMembership(user, null, '/')).toBeNull();
  });

  it('one selected with one ordinary membership: straight through, selected without asking', () => {
    const user = multi('B', [company('m', 'Metal', 'standard_user')]);
    expect(companySelectionRedirect(user, '/', null)).toBeNull();
    expect(automaticMembership(user, null, '/')).toBe('m');
    // The picker stays reachable: another organisation can be chosen there.
    expect(companySelectionRedirect(user, SELECT_COMPANY_PATH)).toBeNull();
    expect(maySwitchCompany(user)).toBe(true);
  });

  it('groups the tiles by organisation: the selected one holds its tiles, another is one tile', () => {
    const user = multi('A', [company('h', 'Holding', 'masterkey', { root: true }), company('x', 'Xeno', 'masterkey')], 'x', 'masterkey');
    const groups = organisationGroups(user, roleLabel('en'), copyFor('companySelection', 'en'))!;
    expect(groups.map((g) => [g.organisationId, g.name, g.role, g.current])).toEqual([
      ['A', 'Alpha', 'Masterkey', true],
      ['B', 'Beta Group', 'Standard User', false],
    ]);
    expect(groups[0]!.tiles!.map((t) => [t.key, t.current])).toEqual([['h', false], ['x', true]]);
    expect(groups[1]!.tiles).toBeNull();
    expect(groups[1]!.initials).toBe('B');
    expect(organisationGroups(account([company('a', 'Alpha', 'super_admin')]), roleLabel('en'), copyFor('companySelection', 'en'))).toBeNull();
  });

  it('after choosing an organisation: its only membership opens, unless the person may create there', () => {
    expect(membershipAfterOrganisation(multi('B', [company('m', 'Metal', 'standard_user')]))?.key).toBe('m');
    expect(membershipAfterOrganisation(multi('B', [company('m', 'Metal', 'standard_user'), reporter]))).toBeNull();
    expect(membershipAfterOrganisation(multi('A', [company('h', 'Holding', 'masterkey', { root: true })], null, 'masterkey'))).toBeNull();
  });

  it('leaving for another organisation crosses it: the screen opens from a clean page', () => {
    expect(crossesOrganisation('A', 'B')).toBe(true);
    expect(crossesOrganisation('A', 'A')).toBe(false);
    expect(crossesOrganisation(null, undefined)).toBe(false);
    expect(crossesOrganisation(null, 'A')).toBe(true);
  });
});

describe('where a chosen tile leads', () => {
  it('an administrator or auditor opens Companies, a standard user the dashboard, the central reporter data entry', () => {
    expect(tileDestination(company('a', 'Alpha', 'super_admin'), null)).toBe('/subsidiaries');
    expect(tileDestination(company('h', 'Holding', 'masterkey', { root: true }), null)).toBe('/subsidiaries');
    expect(tileDestination(company('h', 'Holding', 'auditor', { root: true }), null)).toBe('/subsidiaries');
    expect(tileDestination(company('b', 'Metal', 'standard_user'), null)).toBe('/');
    expect(tileDestination(reporter, null)).toBe('/data-entry');
    // The wizard's Finish always opens the tree.
    expect(tileDestination(company('b', 'Metal', 'standard_user'), 'onboarding')).toBe('/subsidiaries');
  });

  it('the tile carries its role for it', () => {
    expect(tiles(two).map((t) => t.roleKey)).toEqual(['super_admin', 'standard_user']);
  });
});

describe('"Add company" is a masterkey\'s (task 3.2)', () => {
  const masterkey = { ...account([company('h', 'Holding', 'masterkey', { root: true })], null), role: 'masterkey' as const, organisations: [org('A', 'Alpha', 'masterkey', true)], selectedOrganisationId: 'A' };

  it('only a masterkey may create; super_admin, standard user and auditor never see it', () => {
    expect(mayCreateOrganisation(masterkey)).toBe(true);
    for (const role of ['super_admin', 'standard_user', 'auditor'] as const) {
      expect(mayCreateOrganisation({ ...masterkey, role })).toBe(false);
    }
    expect(mayCreateOrganisation(null)).toBe(false);
  });

  it('a sole masterkey membership meets the picker once per sign-in (its tile and "Add company"), never on the wizard', () => {
    expect(companySelectionRedirect(masterkey, '/', null)).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(masterkey, '/', 'h')).toBeNull();
    expect(companySelectionRedirect(masterkey, SELECT_COMPANY_PATH, 'h')).toBeNull();
    expect(automaticMembership(masterkey, null, '/')).toBeNull();
    expect(automaticMembership(masterkey, null, '/onboarding')).toBe('h');
    expect(companySelectionRedirect(masterkey, '/onboarding', null)).toBeNull();
    expect(maySwitchCompany(masterkey)).toBe(true);
    // A sole ordinary membership still goes straight through.
    const ordinary = { ...masterkey, role: 'super_admin' as const, memberships: [company('a', 'Alpha', 'super_admin')] };
    expect(companySelectionRedirect(ordinary, '/', null)).toBeNull();
    expect(automaticMembership(ordinary, null, '/')).toBe('a');
    expect(maySwitchCompany(ordinary)).toBe(false);
  });

  it('the form sends what the API validates, with the form\'s own request id', () => {
    const form = { legalName: '  Gamma Energy Ltd ', tradingName: ' ', country: 'gb', geographyCode: 'UK' };
    expect(organisationCreateBody(form, 'req-1')).toEqual({
      body: { legalName: 'Gamma Energy Ltd', tradingName: null, country: 'GB', geographyCode: 'UK', requestId: 'req-1' },
    });
    expect(organisationCreateBody({ ...form, tradingName: 'Gamma' }, 'req-1').body?.tradingName).toBe('Gamma');
    expect(organisationCreateBody({ ...form, legalName: 'G' }, 'r').refusal).toBe('legalNameMissing');
    expect(organisationCreateBody({ ...form, legalName: 'x'.repeat(201) }, 'r').refusal).toBe('nameTooLong');
    expect(organisationCreateBody({ ...form, country: 'GBR' }, 'r').refusal).toBe('countryInvalid');
    expect(organisationCreateBody({ ...form, country: 'G1' }, 'r').refusal).toBe('countryInvalid');
    expect(organisationCreateBody({ ...form, geographyCode: '' }, 'r').refusal).toBe('geographyMissing');
  });

  it('every refusal has its sentence in both languages', () => {
    for (const locale of ['en', 'tr'] as const) {
      const copy = MESSAGES[locale].companySelection.addCompany;
      for (const key of ['legalNameMissing', 'nameTooLong', 'countryInvalid', 'geographyMissing'] as const) expect(copy[key]).toBeTruthy();
    }
    expect(MESSAGES.tr.companySelection.addCompany.action).toBe('Şirket ekle');
  });
});

describe('the empty state: ask an administrator', () => {
  it('no organisation at all: the picker, saying so', () => {
    const none = { ...account([]), organisations: [], selectedOrganisationId: null };
    expect(companySelectionRedirect(none, '/')).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(none, SELECT_COMPANY_PATH)).toBeNull();
    expect(pickerIsEmpty(none)).toBe(true);
    expect(MESSAGES.en.companySelection.empty.body).toMatch(/administrator/);
    expect(MESSAGES.tr.companySelection.empty.body).toMatch(/yönetici/);
  });

  it('an organisation with no company of the person\'s: empty unless they may create one', () => {
    const bare = { ...account([]), organisations: [org('A', 'Alpha', 'standard_user', true)], selectedOrganisationId: 'A', role: 'standard_user' as const };
    expect(companySelectionRedirect(bare, '/')).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(bare, SELECT_COMPANY_PATH)).toBeNull();
    expect(pickerIsEmpty(bare)).toBe(true);
    expect(pickerIsEmpty({ ...bare, role: 'masterkey' as const })).toBe(false);
    expect(pickerIsEmpty(two)).toBe(false);
    // Several organisations and none chosen yet: there is a choice to make.
    expect(pickerIsEmpty({ ...multi(null), memberships: [] })).toBe(false);
  });
});

describe('a retired company (phase3-round2 PR2): /me omits its tile, a stale stored key settles without a loop', () => {
  it('opens historical data when the only company is retired and has no picker tile', () => {
    const user = {
      ...account([], 'retired'), accessibleSubsidiaryIds: ['retired'],
      organisations: [org('A', 'Alpha', 'standard_user', true)], selectedOrganisationId: 'A', role: 'standard_user' as const,
    };
    expect(companySelectionRedirect(user, '/')).toBeNull();
    expect(companySelectionRedirect(user, '/reports')).toBeNull();
    expect(companySelectionRedirect(user, SELECT_COMPANY_PATH)).toBe('/');
    expect(pickerIsEmpty(user)).toBe(false);
  });

  it('one tile left: it is selected once in place of the stale key, then nothing more', () => {
    // `/me` answers no selection for the retired key the tab still holds.
    const left = account([company('a', 'Alpha', 'standard_user')], null);
    expect(automaticMembership(left, 'retired')).toBe('a');
    expect(companySelectionRedirect(left, '/', 'retired')).toBeNull();
    // Once stored, the same answer asks for nothing again.
    expect(automaticMembership(account(left.memberships, 'a'), 'a')).toBeNull();
  });

  it('several tiles left: the picker, which stays put (no redirect back and forth)', () => {
    const left = account(two.memberships, null);
    expect(companySelectionRedirect(left, '/', 'retired')).toBe(SELECT_COMPANY_PATH);
    expect(companySelectionRedirect(left, SELECT_COMPANY_PATH, 'retired')).toBeNull();
    expect(automaticMembership(left, 'retired')).toBeNull();
    expect(tiles(left).map((tile) => tile.key)).toEqual(['a', 'b']);
  });
});
