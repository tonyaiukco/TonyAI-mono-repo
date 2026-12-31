import { describe, expect, it } from 'vitest';
import { CATEGORIES, type Category, type UserRole } from '@/lib/types';
import { copyFor } from '@/lib/i18n/testing';
import { MESSAGES } from '@/messages';
import { closedCategories, entryCompanies, categoryGate, categoryGateMessage, fallbackCategory, offeredCategories, type EntryUser } from './entry-categories-view';
import { entryNodes } from './retired-nodes';

/**
 * Spec "Data Entry offers a standard user only granted categories"
 * (inc26-roles-approval-chain, activity-data-entry): one case per scenario,
 * then the edges the page relies on.
 */
const A = 'company-a';
const B = 'company-b';
/** An access row with no kind is an assigned one (inc26-central-reporter-onboarding). */
const standardUser = (access: (Omit<EntryUser['access'][number], 'kind'> & { kind?: EntryUser['access'][number]['kind'] })[]): EntryUser =>
  ({ role: 'standard_user', access: access.map((g) => ({ kind: 'assigned' as const, ...g })) });
const named = (locale: 'en' | 'tr') => ({
  company: 'Acme Energy',
  category: (value: Category) => MESSAGES[locale].categories[value],
});

describe('Data Entry offers a standard user only granted categories', () => {
  const user = standardUser([
    { subsidiaryId: A, categories: ['Natural Gas', 'Electricity'] },
    { subsidiaryId: B, categories: ['Fuel'] },
  ]);

  it('scenario "Two categories granted": the picker lists Electricity and Natural Gas and nothing else', () => {
    const gate = categoryGate(user, A, null);
    expect(gate).toEqual({ kind: 'open', categories: ['Electricity', 'Natural Gas'] });
    // In the product's order, whatever order the grant stored them in.
    expect(offeredCategories(user, A)).toEqual(CATEGORIES.filter((c) => c === 'Electricity' || c === 'Natural Gas'));
  });

  it('scenario "Changing company changes the list": company B lists Fuel alone', () => {
    expect(categoryGate(user, B, null)).toEqual({ kind: 'open', categories: ['Fuel'] });
    // The form holding Electricity from A moves to Fuel.
    expect(fallbackCategory(categoryGate(user, B, null), 'Electricity')).toBe('Fuel');
  });

  it('scenario "No category granted": the not-assigned message naming who assigns them, and no form', () => {
    const gate = categoryGate(standardUser([{ subsidiaryId: A, categories: [] }]), A, null);
    expect(gate).toEqual({ kind: 'none' });
    const en = categoryGateMessage(gate, named('en'), copyFor('dataEntry', 'en'));
    expect(en).toContain('Acme Energy');
    expect(en).toContain('Super Admin');
    const tr = categoryGateMessage(gate, named('tr'), copyFor('dataEntry', 'tr'));
    expect(tr).toContain('Acme Energy');
    expect(tr).toContain('Süper Yönetici');
    expect(fallbackCategory(gate, 'Electricity')).toBeNull();
  });

  it('scenario "A link to an ungranted category": the not-assigned message for Fuel, no form', () => {
    const onlyElectricity = standardUser([{ subsidiaryId: A, categories: ['Electricity'] }]);
    const gate = categoryGate(onlyElectricity, A, 'Fuel');
    expect(gate).toEqual({ kind: 'not_granted', category: 'Fuel', categories: ['Electricity'] });
    expect(categoryGateMessage(gate, named('en'), copyFor('dataEntry', 'en'))).toContain(MESSAGES.en.categories.Fuel);
    expect(categoryGateMessage(gate, named('tr'), copyFor('dataEntry', 'tr'))).toContain(MESSAGES.tr.categories.Fuel);
    // The form keeps the linked category behind the message; it is not swapped silently.
    expect(fallbackCategory(gate, 'Fuel')).toBeNull();
    // A link to a granted category opens the form on it.
    expect(categoryGate(onlyElectricity, A, 'Electricity')).toEqual({ kind: 'open', categories: ['Electricity'] });
  });

  it('scenario "A masterkey sees every category": every category the product offers, as before', () => {
    expect(categoryGate({ role: 'masterkey', access: [] }, A, null)).toEqual({ kind: 'open', categories: CATEGORIES });
    expect(categoryGate({ role: 'masterkey', access: [] }, A, 'Fuel')).toEqual({ kind: 'open', categories: CATEGORIES });
  });
});

describe('the category gate — edges', () => {
  it.each(['masterkey', 'super_admin', 'auditor'] as const satisfies readonly UserRole[])(
    'offers a %s every category, whatever its grants say',
    (role) => {
      // A super_admin's grant carries no categories and covers them all.
      expect(offeredCategories({ role, access: [{ subsidiaryId: A, categories: [], kind: 'assigned' }] }, A)).toEqual(CATEGORIES);
    },
  );

  it('offers a standard user nothing for a company it holds no grant for', () => {
    expect(categoryGate(standardUser([{ subsidiaryId: A, categories: ['Fuel'] }]), B, null)).toEqual({ kind: 'none' });
  });

  it('decides nothing before a company is chosen, and keeps the form for a user still loading', () => {
    expect(categoryGate(standardUser([]), '', null).kind).toBe('open');
    expect(categoryGate(null, A, 'Fuel')).toEqual({ kind: 'open', categories: CATEGORIES });
  });

  it('keeps the held category when it is offered', () => {
    const gate = categoryGate(standardUser([{ subsidiaryId: A, categories: ['Fuel', 'Electricity'] }]), A, null);
    expect(fallbackCategory(gate, 'Fuel')).toBeNull();
    expect(categoryGateMessage(gate, named('en'), copyFor('dataEntry', 'en'))).toBeNull();
  });
});

describe('entryCompanies — the companies Data Entry offers (inc26-group-tree)', () => {
  it('lists the holding and the companies, never a sector group or an associate', () => {
    const node = (id: string, nodeType: 'holding' | 'sector_group' | 'company' | 'child_company', control: 'controlled' | 'associate' = 'controlled') =>
      ({ id, nodeType, control });
    const list = [
      node('H', 'holding'), node('G', 'sector_group'), node('A', 'company'), node('B', 'company'),
      node('C', 'child_company'), node('X', 'company', 'associate'),
    ];
    expect(entryCompanies(list).map((s) => s.id)).toEqual(['H', 'A', 'B', 'C']);
  });

  it('keeps a company marked inactive and drops a retired one from new entry (D-20261230-07)', () => {
    const company = (id: string, reportingStatus: 'active' | 'inactive', retiredAt: string | null) =>
      ({ id, nodeType: 'company' as const, control: 'controlled' as const, reportingStatus, retiredAt });
    const list = [company('A', 'active', null), company('I', 'inactive', null), company('R', 'active', '2026-12-01T00:00:00Z')];
    expect(entryNodes(entryCompanies(list)).map((s) => s.id)).toEqual(['A', 'I']);
  });
});

describe('a category closed by a central reporter is shown as closed (phase3 task 6.4, design D7)', () => {
  // A standard user of A holding Mobile Combustion and Electricity; a central reporter enters Mobile Combustion for A.
  const user: EntryUser = {
    ...standardUser([{ subsidiaryId: A, categories: ['Mobile Combustion', 'Electricity'] }, { subsidiaryId: B, categories: ['Mobile Combustion'] }]),
    closedCategories: [{ subsidiaryId: A, categories: ['Mobile Combustion'] }],
  };

  it('the closed category stays in the picker, and the notice replaces its form', () => {
    expect(closedCategories(user, A)).toEqual(['Mobile Combustion']);
    expect(categoryGate(user, A, null, 'Mobile Combustion')).toEqual({ kind: 'closed', category: 'Mobile Combustion', categories: ['Electricity', 'Mobile Combustion'] });
    // A link to it, too.
    expect(categoryGate(user, A, 'Mobile Combustion', 'Electricity')).toMatchObject({ kind: 'closed', category: 'Mobile Combustion' });
  });

  it('explains a centrally entered default even when membership access omits the category', () => {
    const member = { ...standardUser([{ subsidiaryId: A, categories: ['Water'] }]), closedCategories: user.closedCategories };
    expect(categoryGate(member, A, null, 'Mobile Combustion')).toEqual({
      kind: 'closed', category: 'Mobile Combustion', categories: ['Water'],
    });
    expect(categoryGate(member, A, 'Fuel')).toMatchObject({ kind: 'not_granted', category: 'Fuel' });
  });

  it('another category the grant does not name is entered as before', () => {
    expect(categoryGate(user, A, null, 'Electricity')).toEqual({ kind: 'open', categories: ['Electricity', 'Mobile Combustion'] });
  });

  it('the same category for another company, where no central reporter enters it, is open', () => {
    expect(closedCategories(user, B)).toEqual([]);
    expect(categoryGate(user, B, null, 'Mobile Combustion')).toEqual({ kind: 'open', categories: ['Mobile Combustion'] });
  });

  it('narrowing the grant reopens it, the access untouched', () => {
    const reopened: EntryUser = { ...user, closedCategories: [] };
    expect(categoryGate(reopened, A, null, 'Mobile Combustion')).toEqual({ kind: 'open', categories: ['Electricity', 'Mobile Combustion'] });
  });

  it('says so in Turkish and English, and the form is not moved off it', () => {
    const gate = categoryGate(user, A, null, 'Mobile Combustion');
    expect(categoryGateMessage(gate, named('tr'), copyFor('dataEntry', 'tr'))).toBe('Bu kategori merkezi raportör tarafından giriliyor');
    expect(categoryGateMessage(gate, named('en'), copyFor('dataEntry', 'en'))).toBe('This category is entered by the central reporter');
    expect(fallbackCategory(gate, 'Mobile Combustion', closedCategories(user, A))).toBeNull();
  });

  it('a fallback prefers a category the user enters', () => {
    const gate = categoryGate(user, A, null, 'Water');
    expect(gate.kind).toBe('open');
    expect(fallbackCategory(gate, 'Water', ['Electricity'])).toBe('Mobile Combustion');
    expect(fallbackCategory(gate, 'Water', [])).toBe('Electricity');
  });
});
