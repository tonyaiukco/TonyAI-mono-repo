import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/messages';
import { copyFor } from '@/lib/i18n/testing';
import type { Category, InventoryBoundarySnapshot, UserAccessRowDTO, UserSummaryDTO } from '@/lib/types';
import {
  companyRolesPayload,
  accessSummary,
  grantRowsOf,
  initialCompanyRoles,
  rowActions,
} from './users-view';
import {
  assignedReporters,
  assignmentBlock,
  assignmentInvitation,
  assignmentPayload,
  boundaryOffer,
  choosePerson,
  emptyDraft,
  grantBoundaryVersion,
  grantPeople,
  offeredCategories,
  offeredCompanies,
  selectedCompanies,
  toggleAssignmentCategory,
  toggleAssignmentCompany,
  userByEmail,
  NO_OFFER,
  type AssignmentDraft,
} from './central-reporter-assignment-view';

/**
 * The users screen's central reporter decisions (inc26-central-reporter-
 * onboarding, tasks 5.1–5.3): the access column's two parts, the editor's
 * draft without the grant's rows, the grant dialog's before-and-after view,
 * and a single-entry refusal worded from the screen's own lists.
 */

const row = (subsidiaryId: string, kind: UserAccessRowDTO['kind'], categories: Category[] = [], role?: UserAccessRowDTO['role']): UserAccessRowDTO =>
  ({ subsidiaryId, categories, kind, ...(role ? { role } : {}) });
const member = (role: UserSummaryDTO['role'], access: UserAccessRowDTO[], id = 'u-target'): UserSummaryDTO => ({
  id, email: 'x@y.test', fullName: 'Rana Reporter', role, language: 'en', status: 'active', access,
  disabledAt: null, authSyncPending: false, invitation: null, createdAt: '2026-11-26T09:00:00.000Z',
});
const names = new Map([['t', 'Supply Co'], ['a', 'Alpha'], ['b', 'Beta'], ['c', 'Gamma']]);
const reporter = member('standard_user', [row('t', 'assigned', ['Water']), row('a', 'central_reporter', ['Mobile Combustion']), row('b', 'central_reporter', ['Mobile Combustion'])]);
const masterkey = { id: 'u-mk', role: 'masterkey' as const, accessibleSubsidiaryIds: ['t', 'a', 'b', 'c'] };
const superAdminOfA = { id: 'u-sa', role: 'super_admin' as const, accessibleSubsidiaryIds: ['a'] };

describe('the access column states the main company and the grant apart (task 5.1)', () => {
  it('a masterkey reader: the main company, and the grant with its companies and categories', () => {
    expect(accessSummary(reporter, names, 'en-GB')).toEqual({
      key: 'named', names: ['Supply Co'], overflow: 0, all: ['Supply Co'],
      grant: { names: ['Alpha', 'Beta'], overflow: 0, all: ['Alpha', 'Beta'], categories: ['Mobile Combustion'] },
    });
  });

  it("a super_admin reader of an owning company: the grant's row inside its company only, no main company", () => {
    // The API answers the rows inside the super_admin's companies only.
    const seen = member('standard_user', [row('a', 'central_reporter', ['Mobile Combustion'])]);
    expect(accessSummary(seen, names, 'en-GB')).toEqual({
      key: 'named', names: [], overflow: 0, all: [],
      grant: { names: ['Alpha'], overflow: 0, all: ['Alpha'], categories: ['Mobile Combustion'] },
    });
  });
});

describe('the access editor leaves the grant out of what it saves (task 5.2)', () => {
  it("a super_admin of an owning company: the grant row shown read-only, the draft and the payload without it", () => {
    const seen = member('standard_user', [row('a', 'central_reporter', ['Mobile Combustion'])]);
    expect(grantRowsOf(seen)).toEqual([row('a', 'central_reporter', ['Mobile Combustion'])]);
    expect(initialCompanyRoles(seen)).toEqual([]);
    expect(companyRolesPayload(initialCompanyRoles(seen))).toEqual([]);
  });

  it('an unchanged save sends the main company alone, exactly as held', () => {
    expect(companyRolesPayload(initialCompanyRoles(reporter))).toEqual([{ subsidiaryId: 't', role: 'standard_user', categories: ['Water'] }]);
  });
});


// --- The assignment (phase3 task 6.3; spec `central-reporting`) ---------------------

const company = (id: string, extra: Partial<{ nodeType: 'company' | 'sector_group'; control: 'controlled' | 'associate' }> = {}) =>
  ({ id, nodeType: 'company' as const, control: 'controlled' as const, ...extra });
const FIVE = ['c1', 'c2', 'c3', 'c4', 'c5'];
const companies = [...FIVE.map((id) => company(id)), company('x', { control: 'associate' }), company('g', { nodeType: 'sector_group' })];

/** A boundary snapshot whose company cells tick `ticks[company]`. */
function boundary(ticks: Record<string, Category[]>): Pick<InventoryBoundarySnapshot, 'subsidiaryIds' | 'applicability' | 'sources'> {
  return {
    subsidiaryIds: Object.keys(ticks),
    applicability: Object.entries(ticks).flatMap(([subsidiaryId, categories]) =>
      categories.map((category) => ({ subsidiaryId, locationId: null, category, applicability: 'included' }))),
    sources: [],
  } as unknown as Pick<InventoryBoundarySnapshot, 'subsidiaryIds' | 'applicability' | 'sources'>;
}

// The spec's boundary: Mobile Combustion for five companies, Electricity for two of them, nothing else.
const yearBoundary = boundary({
  c1: ['Mobile Combustion', 'Electricity'], c2: ['Mobile Combustion', 'Electricity'], c3: ['Mobile Combustion'], c4: ['Mobile Combustion'], c5: ['Mobile Combustion'],
});
const offer = boundaryOffer(yearBoundary, companies);
const newPerson = member('standard_user', [], 'u-new');

describe('the boundary the assignment reads (open version, else the newest confirmed)', () => {
  const v = (version: number, decision: 'confirmed' | 'unconfirmed', frozenAt: string | null) => ({ version, decision, frozenAt });
  it('the open version wins over a newer-looking confirmed one', () => {
    expect(grantBoundaryVersion([v(1, 'confirmed', 'x'), v(2, 'unconfirmed', null)])).toEqual(v(2, 'unconfirmed', null));
  });
  it('with no open version, the newest confirmed one; a frozen unconfirmed version is not open', () => {
    expect(grantBoundaryVersion([v(1, 'confirmed', 'x'), v(3, 'unconfirmed', 'y'), v(2, 'confirmed', 'z')])).toEqual(v(2, 'confirmed', 'z'));
  });
  it('none for a year with no version', () => {
    expect(grantBoundaryVersion([])).toBeNull();
  });
});

describe('the categories and companies offered follow the inventory boundary', () => {
  it('offers the ticked categories, in the product order, and for Mobile Combustion preselects the five companies', () => {
    expect(offer.categories).toEqual(['Electricity', 'Mobile Combustion']);
    const draft = toggleAssignmentCategory(choosePerson(emptyDraft('en'), newPerson, offer, companies), 'Mobile Combustion', true);
    expect(offeredCompanies(draft, offer, companies)).toEqual(FIVE);
    expect(selectedCompanies(draft, offer, companies)).toEqual(FIVE);
  });

  it('Electricity alone offers its two companies; both categories offer the union', () => {
    const base = choosePerson(emptyDraft('en'), newPerson, offer, companies);
    expect(offeredCompanies(toggleAssignmentCategory(base, 'Electricity', true), offer, companies)).toEqual(['c1', 'c2']);
    const both = toggleAssignmentCategory(toggleAssignmentCategory(base, 'Electricity', true), 'Mobile Combustion', true);
    expect(offeredCompanies(both, offer, companies)).toEqual(FIVE);
  });

  it('narrowing: two of five unticked, the grant names three', () => {
    let draft = toggleAssignmentCategory(choosePerson(emptyDraft('en'), newPerson, offer, companies), 'Mobile Combustion', true);
    draft = toggleAssignmentCompany(toggleAssignmentCompany(draft, 'c4', false), 'c5', false);
    expect(assignmentPayload(draft, offer, companies, 2026)).toMatchObject({ role: 'standard_user', subsidiaryIds: ['c1', 'c2', 'c3'], categories: ['Mobile Combustion'] });
    // Ticked again: back in.
    expect(selectedCompanies(toggleAssignmentCompany(draft, 'c4', true), offer, companies)).toEqual(['c1', 'c2', 'c3', 'c4']);
  });

  it('an associate or a sector group is never offered, whatever the boundary says', () => {
    const odd = boundaryOffer(boundary({ x: ['Fuel'], g: ['Fuel'], c1: ['Fuel'] }), companies);
    expect(odd.companiesFor.get('Fuel')).toEqual(['c1']);
  });

  it('no boundary, or one that ticks nothing: no category offered, and the save waits', () => {
    expect(boundaryOffer(null, companies)).toBe(NO_OFFER);
    const empty = boundaryOffer(boundary({ c1: [] }), companies);
    expect(empty.categories).toEqual([]);
    const draft = choosePerson(emptyDraft('en'), newPerson, empty, companies);
    expect(offeredCategories(draft, empty)).toEqual([]);
    expect(assignmentBlock(draft, empty, companies)).toBe('categories');
  });
});

describe('the four fields and what the save sends', () => {
  it('a super_admin as the role: the grant names it', () => {
    const draft: AssignmentDraft = { ...toggleAssignmentCategory(choosePerson(emptyDraft('en'), newPerson, offer, companies), 'Electricity', true), role: 'super_admin' };
    expect(assignmentPayload(draft, offer, companies, 2026)).toMatchObject({ role: 'super_admin', subsidiaryIds: ['c1', 'c2'], categories: ['Electricity'] });
  });

  it('waits for a person, a name for an invitation, a category and a company', () => {
    const none = emptyDraft('en');
    expect(assignmentBlock(none, offer, companies)).toBe('person');
    expect(assignmentBlock({ ...none, mode: 'invite', email: 'not-an-address' }, offer, companies)).toBe('person');
    expect(assignmentBlock({ ...none, mode: 'invite', email: 'new@x.test' }, offer, companies)).toBe('name');
    const chosen = choosePerson(none, newPerson, offer, companies);
    expect(assignmentBlock(chosen, offer, companies)).toBe('categories');
    const allOut = FIVE.reduce((d, id) => toggleAssignmentCompany(d, id, false), toggleAssignmentCategory(chosen, 'Mobile Combustion', true));
    expect(assignmentBlock(allOut, offer, companies)).toBe('companies');
    expect(assignmentBlock(toggleAssignmentCategory(chosen, 'Mobile Combustion', true), offer, companies)).toBeNull();
  });

  it('a person invited on the screen: the invitation names the grant role and no company; the grant follows', () => {
    const draft: AssignmentDraft = { ...emptyDraft('tr'), mode: 'invite', email: '  new@x.test ', fullName: ' New Person ', role: 'standard_user', categories: ['Mobile Combustion'] };
    expect(assignmentBlock(draft, offer, companies)).toBeNull();
    expect(assignmentInvitation(draft)).toEqual({ email: 'new@x.test', fullName: 'New Person', role: 'standard_user', language: 'tr' });
    expect(assignmentPayload(draft, offer, companies, 2026).subsidiaryIds).toEqual(FIVE);
  });

  it('an address the screen already lists is that person, whatever its case', () => {
    const listed = member('standard_user', [], 'u-listed');
    expect(userByEmail([listed], ' X@Y.TEST ')).toBe(listed);
    expect(userByEmail([listed], 'other@y.test')).toBeNull();
    expect(userByEmail([listed], '')).toBeNull();
  });
});

describe('a standing grant', () => {
  const standing = member('super_admin', [row('t', 'assigned', []), row('c1', 'central_reporter', ['Mobile Combustion'], 'super_admin'), row('c3', 'central_reporter', ['Mobile Combustion'], 'super_admin')]);

  it('opens as it is: its role, categories and companies; the boundary adds the others unticked', () => {
    const draft = choosePerson(emptyDraft('en'), standing, offer, companies);
    expect(draft.role).toBe('super_admin');
    expect(draft.categories).toEqual(['Mobile Combustion']);
    expect(selectedCompanies(draft, offer, companies)).toEqual(['c1', 'c3']);
    expect(offeredCompanies(draft, offer, companies)).toEqual(FIVE);
  });

  it('preserves the exact saved pairs when another company becomes eligible for electricity', () => {
    const person = member('standard_user', [
      row('c1', 'central_reporter', ['Electricity', 'Mobile Combustion']),
      row('c2', 'central_reporter', ['Mobile Combustion']),
    ]);
    const draft = choosePerson(emptyDraft('en'), person, offer, companies);
    const preview = assignmentPayload(draft, offer, companies, 2026).preview!;
    expect(preview.eligibleRows[1]?.categories).toContain('Electricity');
    expect(preview.selectedRows[1]?.categories).toEqual(['Mobile Combustion']);
  });

  it('keeps a company and a category the boundary no longer ticks', () => {
    const narrowed = boundaryOffer(boundary({ c1: ['Electricity'] }), companies);
    const draft = choosePerson(emptyDraft('en'), standing, narrowed, companies);
    expect(offeredCategories(draft, narrowed)).toEqual(['Electricity', 'Mobile Combustion']);
    expect(selectedCompanies(draft, narrowed, companies)).toEqual(['c1', 'c3']);
  });

  it('withdraws a standing grant even when the year has no declaration', () => {
    const none = boundaryOffer(null, companies);
    const draft = choosePerson(emptyDraft('en'), standing, none, companies);
    expect(assignmentBlock(draft, none, companies)).toBeNull();
    expect(assignmentPayload(draft, none, companies, 2026)).toEqual({ role: 'super_admin', subsidiaryIds: [], categories: [] });
  });

  it('saved with no company withdraws it, with no category sent', () => {
    let draft = choosePerson(emptyDraft('en'), standing, offer, companies);
    draft = toggleAssignmentCompany(toggleAssignmentCompany(draft, 'c1', false), 'c3', false);
    expect(assignmentBlock(draft, offer, companies)).toBeNull();
    expect(assignmentPayload(draft, offer, companies, 2026)).toEqual({ role: 'super_admin', subsidiaryIds: [], categories: [] });
  });

  it('clearing the last category withdraws a standing grant', () => {
    const draft = toggleAssignmentCategory(choosePerson(emptyDraft('en'), standing, offer, companies), 'Mobile Combustion', false);
    expect(assignmentPayload(draft, offer, companies, 2026).subsidiaryIds).toEqual([]);
    expect(assignmentBlock(draft, offer, companies)).toBeNull();
  });
});

describe('who is offered the assignment and who may take it', () => {
  it('only a masterkey is offered it, on any row but a masterkey\'s or an auditor\'s', () => {
    expect(rowActions(masterkey, reporter).centralReporter).toBe(true);
    expect(rowActions(masterkey, member('super_admin', [row('a', 'assigned')])).centralReporter).toBe(true);
    expect(rowActions(masterkey, member('standard_user', [])).centralReporter).toBe(true);
    expect(rowActions(masterkey, member('auditor', [])).centralReporter).toBe(false);
    expect(rowActions(masterkey, member('masterkey', [], 'u-other')).centralReporter).toBe(false);
    expect(rowActions(superAdminOfA, reporter).centralReporter).toBe(false);
    expect(rowActions(masterkey, member('standard_user', [], 'u-mk')).centralReporter).toBe(false);
  });

  it('the person field lists anyone but a masterkey, an auditor or a disabled account, by name', () => {
    const people = [
      member('standard_user', [], 'z'), { ...member('super_admin', [], 'b'), fullName: 'Ahmet Admin' },
      member('masterkey', [], 'mk'), member('auditor', [], 'au'), { ...member('standard_user', [], 'off'), status: 'disabled' as const },
    ];
    expect(grantPeople(people, 'en').map((u) => u.id)).toEqual(['b', 'z']);
  });

  it('lists the reporters already assigned with the role, categories and companies of the grant', () => {
    const plain = member('standard_user', [row('t', 'assigned', ['Water'])], 'plain');
    const withRole = { ...member('standard_user', [row('a', 'central_reporter', ['Mobile Combustion'], 'super_admin')], 'sa'), fullName: 'Ada' };
    expect(assignedReporters([plain, reporter, withRole], 'en')).toEqual([
      { user: withRole, role: 'super_admin', categories: ['Mobile Combustion'], subsidiaryIds: ['a'] },
      { user: reporter, role: 'standard_user', categories: ['Mobile Combustion'], subsidiaryIds: ['a', 'b'] },
    ]);
  });
});

describe('the assignment copy', () => {
  it('names no fuel-card account and no "no user can take the grant" notice, in either language', () => {
    for (const locale of ['en', 'tr'] as const) {
      const dialog = JSON.stringify(MESSAGES[locale].users.grantDialog);
      expect(dialog).not.toMatch(/fuel|yakıt/i);
      expect(MESSAGES[locale].users.grantDialog).not.toHaveProperty('noUser');
      expect(MESSAGES[locale].onboarding.centralReporter).not.toHaveProperty('noUser');
      expect(MESSAGES[locale].onboarding.centralReporter).not.toHaveProperty('accountsTitle');
    }
  });

  it('says the boundary must be declared first, naming the year', () => {
    expect(copyFor('users', 'en').t('grantDialog.noBoundary', { year: '2026' })).toBe(
      'No category is ticked in the 2026 inventory boundary yet. Declare the inventory boundary first, then assign a central reporter.',
    );
    expect(copyFor('users', 'tr').t('grantDialog.noBoundary', { year: '2026' })).toContain('2026');
  });
});
