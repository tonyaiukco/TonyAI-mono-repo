import { mappingEntityOptions } from './bulk-mappings-view';
import { entryModesForSession } from './bulk-flow-view';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api';
import { describeFor } from '@/lib/i18n/testing';
import { MESSAGES } from '@/messages';
import type { UserAccessRowDTO } from '@/lib/types';
import { categoryGate, companyAfterGrantChange, fallbackCategory, grantCompaniesInView, grantEntryBoxes, isCentralReporterSession, offeredCategories, refusalRefreshesGrant } from './entry-categories-view';

/**
 * Data Entry for a central reporter (inc26-central-reporter-onboarding, task
 * 5.4): the main company and the grant's companies, each with its own
 * categories; and the period refusal in the reader's language on save.
 */

const reporter = {
  role: 'standard_user' as const,
  access: [
    { subsidiaryId: 'T', categories: ['Water', 'Electricity'], kind: 'assigned' },
    { subsidiaryId: 'A', categories: ['Mobile Combustion'], kind: 'central_reporter' },
    { subsidiaryId: 'B', categories: ['Mobile Combustion'], kind: 'central_reporter' },
  ] satisfies UserAccessRowDTO[],
};

describe("Data Entry offers a central reporter the grant's companies and categories", () => {
  it("a grant company offers the grant's categories alone", () => {
    expect(offeredCategories(reporter, 'A')).toEqual(['Mobile Combustion']);
    expect(offeredCategories(reporter, 'B')).toEqual(['Mobile Combustion']);
  });

  it("back to the main company: its own categories, not the grant's", () => {
    expect(offeredCategories(reporter, 'T')).toEqual(['Electricity', 'Water']);
  });

  it('a company outside the grant offers nothing; a link to its category is not granted there', () => {
    expect(categoryGate(reporter, 'C', null)).toEqual({ kind: 'none' });
    expect(categoryGate(reporter, 'A', 'Electricity')).toEqual({ kind: 'not_granted', category: 'Electricity', categories: ['Mobile Combustion'] });
  });
});

describe('the period refusal in the reader\'s language', () => {
  const params = { side: 'company_users', category: 'Mobile Combustion', year: 2026, period: 'March' };
  const refusal = new ApiError('English', 409, 'single_entry_period_conflict', params);

  it('on save, in English and Turkish, by its side', () => {
    expect(describeFor('en')(refusal).title).toBe(
      "The company's own users already entered Mobile Combustion for March 2026, or a period overlapping it, so a central reporter cannot enter it for this company in that period.",
    );
    const tr = describeFor('tr')(refusal).title;
    expect(tr).toContain(MESSAGES.tr.categories['Mobile Combustion']);
    expect(tr).toContain('2026');
    expect(tr).not.toContain('{');
    const other = describeFor('en')(new ApiError('English', 409, 'single_entry_period_conflict', { ...params, side: 'central_reporter' })).title;
    expect(other).toBe('A central reporter already entered Mobile Combustion for March 2026, or a period overlapping it, for this company, so its own users cannot enter it in that period.');
  });
});

describe('the central reporter membership\'s Data Entry (phase3 task 6.4, design D8)', () => {
  // GET /me under X-TonyAI-Membership: central_reporter answers the grant's rows alone.
  const session = {
    role: 'standard_user' as const,
    selectedMembership: 'central_reporter',
    access: [
      { subsidiaryId: 'A', categories: ['Mobile Combustion', 'Electricity'], kind: 'central_reporter' },
      { subsidiaryId: 'B', categories: ['Mobile Combustion'], kind: 'central_reporter' },
    ] satisfies UserAccessRowDTO[],
  };
  const companies = ['A', 'B', 'C'].map((id) => ({ id }));

  it('two categories: one Manual entry box each, and Mobile Combustion with Bulk upload as well', () => {
    expect(grantEntryBoxes(session)).toEqual([
      { category: 'Electricity', bulk: false },
      { category: 'Mobile Combustion', bulk: true },
    ]);
  });

  it("the entities offered are the grant's companies alone", () => {
    expect(grantCompaniesInView(companies, session).map((c) => c.id)).toEqual(['A', 'B']);
    expect(grantCompaniesInView(companies, session, 'Electricity').map(c => c.id)).toEqual(['A']);
    expect(grantCompaniesInView(companies, session, 'Mobile Combustion').map(c => c.id)).toEqual(['A', 'B']);
    expect(offeredCategories(session, 'A')).toEqual(['Electricity', 'Mobile Combustion']);
    expect(categoryGate(session, 'C', null)).toEqual({ kind: 'none' });
  });

  it('offers only the companies and locations granted for the mapping category', () => {
    const mixed = { ...session, access: [
      { subsidiaryId: 'A', kind: 'central_reporter', categories: ['Mobile Combustion'] },
      { subsidiaryId: 'B', kind: 'central_reporter', categories: ['Electricity'] },
    ] satisfies UserAccessRowDTO[] };
    const targets = companies.map(c => ({ ...c, legalName: c.id, tradingName: null }));
    const sites = companies.map(c => ({ id: c.id + '-site', subsidiaryId: c.id, name: c.id + ' depot' }));
    expect(mappingEntityOptions(targets, sites, mixed, 'Mobile Combustion').map(option => option.key)).toEqual(['A', 'A-site']);
  });

  it('a company membership shows no grant boxes and keeps its company list', () => {
    const company = { ...session, selectedMembership: 'A' };
    expect(isCentralReporterSession(company)).toBe(false);
    expect(grantEntryBoxes(company)).toEqual([]);
    expect(grantCompaniesInView(companies, company)).toEqual(companies);
    expect(grantEntryBoxes(null)).toEqual([]);
  });

  it('the common form names its boxes in Turkish and English (item 27: no separate reporter card)', () => {
    expect(MESSAGES.tr.dataEntry.entryMode.manual).toBe('Manuel giriş');
    expect(MESSAGES.tr.dataEntry.entryMode.bulk).toBe('Toplu yükleme');
    expect(MESSAGES.en.dataEntry.entryMode.manual).toBe('Manual entry');
  });
});

describe('the reporter form follows the SELECTED company (phase3-round2 PR2, task 4.1)', () => {
  // Spec "Two categories": A has electricity only; B electricity and mobile combustion.
  const session = {
    role: 'standard_user' as const,
    selectedMembership: 'central_reporter',
    access: [
      { subsidiaryId: 'A', categories: ['Electricity'], kind: 'central_reporter' },
      { subsidiaryId: 'B', categories: ['Electricity', 'Mobile Combustion'], kind: 'central_reporter' },
    ] satisfies UserAccessRowDTO[],
  };
  const companies = ['A', 'B', 'C'].map((id) => ({ id }));

  it("the company select lists every company of the grant, whatever the category", () => {
    expect(grantCompaniesInView(companies, session).map((c) => c.id)).toEqual(['A', 'B']);
  });

  it("company A: its categories alone, and no bulk upload", () => {
    expect(grantEntryBoxes(session, 'A')).toEqual([{ category: 'Electricity', bulk: false }]);
    expect(offeredCategories(session, 'A')).toEqual(['Electricity']);
  });

  it('company B: bulk upload for its Mobile Combustion pair only', () => {
    expect(grantEntryBoxes(session, 'B')).toEqual([
      { category: 'Electricity', bulk: false },
      { category: 'Mobile Combustion', bulk: true },
    ]);
  });

  it("the common form's Bulk upload: offered for B's Mobile Combustion, never for A, nor before a company is chosen (item 27)", () => {
    expect(entryModesForSession('Mobile Combustion', true, session, 'B')).toEqual(['manual', 'bulk']);
    expect(entryModesForSession('Electricity', true, session, 'B')).toEqual(['manual']);
    expect(entryModesForSession('Mobile Combustion', true, session, 'A')).toEqual(['manual']);
    expect(entryModesForSession('Mobile Combustion', true, session, 'C')).toEqual(['manual']);
    expect(entryModesForSession('Mobile Combustion', true, session, '')).toEqual(['manual']);
  });

  it('an ordinary company membership keeps the category rule for the common form', () => {
    const ordinary = { selectedMembership: 'A', access: [] satisfies UserAccessRowDTO[] };
    expect(entryModesForSession('Mobile Combustion', true, ordinary, 'A')).toEqual(['manual', 'bulk']);
    expect(entryModesForSession('Mobile Combustion', false, ordinary, 'A')).toEqual(['manual']);
    expect(entryModesForSession('Electricity', true, ordinary, 'A')).toEqual(['manual']);
  });

  it('a form on Mobile Combustion moves to an offered category when A is chosen', () => {
    const gate = categoryGate(session, 'A', null, 'Mobile Combustion');
    expect(gate).toEqual({ kind: 'open', categories: ['Electricity'] });
    expect(fallbackCategory(gate, 'Mobile Combustion')).toBe('Electricity');
  });

  it('a company outside the grant offers no box', () => {
    expect(grantEntryBoxes(session, 'C')).toEqual([]);
  });

  it('an ordinary company membership is unchanged: no boxes, its own categories', () => {
    const ordinary = { role: 'standard_user' as const, selectedMembership: 'A', access: [{ subsidiaryId: 'A', categories: ['Water'], kind: 'assigned' }] satisfies UserAccessRowDTO[] };
    expect(grantEntryBoxes(ordinary, 'A')).toEqual([]);
    expect(offeredCategories(ordinary, 'A')).toEqual(['Water']);
  });
});

describe('a write refused because the grant changed (task 4.1, spec "Changed grant")', () => {
  const reporter = { selectedMembership: 'central_reporter' };

  it('reads the grant again on a withdrawn pair, company or closed category', () => {
    for (const code of ['category_not_granted', 'subsidiary_not_found', 'category_entered_by_central_reporter']) {
      expect(refusalRefreshesGrant(reporter, new ApiError('x', code === 'subsidiary_not_found' ? 404 : 403, code as never))).toBe(true);
    }
  });

  it('not for another refusal, nor under an ordinary company role', () => {
    expect(refusalRefreshesGrant(reporter, new ApiError('x', 409, 'record_changed'))).toBe(false);
    expect(refusalRefreshesGrant({ selectedMembership: 'A' }, new ApiError('x', 403, 'category_not_granted'))).toBe(false);
    expect(refusalRefreshesGrant(reporter, new Error('network'))).toBe(false);
  });

  it('the form keeps its company while the grant names it, else moves to the first it names', () => {
    const now = [{ id: 'B' }];
    expect(companyAfterGrantChange(now, 'B')).toBe('B');
    expect(companyAfterGrantChange(now, 'A')).toBe('B');
    expect(companyAfterGrantChange([], 'A')).toBe('');
  });

  it('says the grant changed in both languages', () => {
    expect(MESSAGES.en.dataEntry.centralReporterEntry.grantChanged).toContain('grant changed');
    expect(MESSAGES.tr.dataEntry.centralReporterEntry.grantChanged).toContain('yetkiniz değişti');
  });
});
