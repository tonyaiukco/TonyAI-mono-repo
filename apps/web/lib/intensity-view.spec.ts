import { describe, expect, it } from 'vitest';
import type { MembershipDTO, UserRole } from '@/lib/types';
import { viewedCompanyId } from './select-company-view';
import {
  denominatorCompanyOptions,
  denominatorYieldsFigure,
  initialDenominatorCompany,
  intensityReadsOneCompany,
} from './intensity-view';

/**
 * The intensity panel's company scope (owner review 3, P2 and P3): the add
 * form writes only where the list beside it reads, and the explanation and
 * the empty state follow the API's rule for physical metrics.
 */

const membership = (subsidiaryId: string, role: UserRole, root = false): MembershipDTO => ({
  key: subsidiaryId, kind: 'company', subsidiaryId, shortName: subsidiaryId, hasLogo: false, role, root,
});
// A masterkey's memberships: the root (the whole organisation) and company B.
const masterkey = (selected: string) => ({
  memberships: [membership('root', 'masterkey', true), membership('B', 'masterkey')],
  selectedMembership: selected,
});
const companies = [{ id: 'A' }, { id: 'B' }, { id: 'C' }];
const ids = (list: readonly { id: string }[]) => list.map((c) => c.id);

describe('the add-denominator form (P2): it writes only where the list reads', () => {
  it('company B selected in the picker: the form offers B alone, and B is chosen', () => {
    const viewed = viewedCompanyId(masterkey('B'));
    expect(viewed).toBe('B');
    const options = denominatorCompanyOptions(companies, viewed);
    expect(ids(options)).toEqual(['B']);
    expect(initialDenominatorCompany(options, undefined)).toBe('B');
    // A report filter naming another company does not reopen the others.
    expect(initialDenominatorCompany(options, 'A')).toBe('B');
  });

  it('at the root: every company, as before; none chosen unless the report filter names one', () => {
    const viewed = viewedCompanyId(masterkey('root'));
    expect(viewed).toBeNull();
    const options = denominatorCompanyOptions(companies, viewed);
    expect(ids(options)).toEqual(['A', 'B', 'C']);
    expect(initialDenominatorCompany(options, undefined)).toBe('');
    expect(initialDenominatorCompany(options, 'C')).toBe('C');
    // A filter company the form does not offer is never chosen.
    expect(initialDenominatorCompany(options, 'Z')).toBe('');
  });
});

describe('physical metrics and the empty state (P3): the effective company scope, as the API reads it', () => {
  it('a masterkey or an auditor with company B selected and only a year: one company, physical metrics shown', () => {
    expect(intensityReadsOneCompany('B', undefined)).toBe(true);
    expect(intensityReadsOneCompany('B', undefined)).toBe(true);
  });

  it('at the root with only a year: revenue alone; a company in the report filter: one company', () => {
    expect(intensityReadsOneCompany(null, undefined)).toBe(false);
    expect(intensityReadsOneCompany(null, 'A')).toBe(true);
  });

  // phase3-follow-ups-group-a, item 25 (design D6): a company role's one
  // company counts as the selected company, as the API now reads it.
  it('a company role working in one company: one company with only a year, physical metrics shown', () => {
    expect(intensityReadsOneCompany('B', undefined)).toBe(true);
    expect(intensityReadsOneCompany('B', undefined)).toBe(true);
    expect(intensityReadsOneCompany('B', 'B')).toBe(true);
  });

  it('a central reporter (no viewed company) reads revenue alone until the filter names a company', () => {
    expect(intensityReadsOneCompany(null, undefined)).toBe(false);
    expect(intensityReadsOneCompany(null, 'A')).toBe(true);
  });

  it('a saved physical denominator yields a figure only for one company: the empty state says "no figures", not "add one"', () => {
    const oneCompany = intensityReadsOneCompany('B', undefined);
    expect(denominatorYieldsFigure('headcount', oneCompany)).toBe(true);
    expect(denominatorYieldsFigure('revenue', oneCompany)).toBe(true);
    const group = intensityReadsOneCompany(null, undefined);
    expect(denominatorYieldsFigure('headcount', group)).toBe(false);
    expect(denominatorYieldsFigure('revenue', group)).toBe(true);
  });
});
