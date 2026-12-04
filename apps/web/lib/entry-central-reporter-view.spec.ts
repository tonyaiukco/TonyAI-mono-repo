import { mappingEntityOptions } from './bulk-mappings-view';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api';
import { describeFor } from '@/lib/i18n/testing';
import { MESSAGES } from '@/messages';
import type { UserAccessRowDTO } from '@/lib/types';
import { categoryGate, grantCompaniesInView, grantEntryBoxes, isCentralReporterSession, offeredCategories } from './entry-categories-view';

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

  it('names the boxes in Turkish and English', () => {
    expect(MESSAGES.tr.dataEntry.centralReporterEntry.manual).toBe('Manuel giriş');
    expect(MESSAGES.tr.dataEntry.centralReporterEntry.bulk).toBe('Toplu yükleme');
    expect(MESSAGES.en.dataEntry.centralReporterEntry.manual).toBe('Manual entry');
  });
});
