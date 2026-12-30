/**
 * phase3-round2-foundation (task 2.3): which organisation a request acts in.
 * DB-free; the two-organisation principal, the removed membership and the
 * global disable on PostgreSQL are in test/int/round2-foundation.int.spec.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { errorCodeOf } from '../common/api-error';
import { activeMemberships, resolveOrganisation, type ActiveMembership } from './organisation-membership';

const A: ActiveMembership = { organisationId: '11111111-1111-4111-8111-111111111111', role: 'masterkey' };
const B: ActiveMembership = { organisationId: '22222222-2222-4222-8222-222222222222', role: 'standard_user' };
const C = '33333333-3333-4333-8333-333333333333';

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return errorCodeOf(e);
  }
  throw new Error('expected a refusal');
};

describe('resolveOrganisation', () => {
  const opts = { allowUnselected: false, homeOffboarded: false };

  it('an old client of one organisation names none and acts in it', () => {
    expect(resolveOrganisation([A], undefined, opts)).toBe(A);
    expect(resolveOrganisation([A], '  ', opts)).toBe(A);
  });

  it('a named organisation is used as named, whatever its case', () => {
    expect(resolveOrganisation([A, B], B.organisationId.toUpperCase(), opts)).toBe(B);
  });

  it('several and none named: organisation_selection_required, or none on a route that allows it', () => {
    expect(refusal(() => resolveOrganisation([A, B], undefined, opts))).toBe('organisation_selection_required');
    expect(resolveOrganisation([A, B], undefined, { ...opts, allowUnselected: true })).toBeNull();
  });

  it('an unrelated, removed, offboarded or malformed organisation answers as not found — one answer for all', () => {
    for (const named of [C, 'not-a-uuid', `${A.organisationId}x`]) {
      expect(refusal(() => resolveOrganisation([A], named, opts))).toBe('organisation_not_found');
    }
    // Removed or offboarded memberships are not active: the caller holds none of them.
    expect(refusal(() => resolveOrganisation([], A.organisationId, opts))).toBe('organisation_not_found');
  });

  it('no active membership reads no tenant — except a legacy account whose only organisation was offboarded, which stays signed out', () => {
    expect(resolveOrganisation([], undefined, opts)).toBeNull();
    expect(refusal(() => resolveOrganisation([], undefined, { ...opts, homeOffboarded: true }))).toBe('account_disabled');
  });
});

describe('the membership reads', () => {
  it('activeMemberships asks only for memberships not removed, of organisations not offboarded', async () => {
    const findMany = vi.fn(async () => []);
    await activeMemberships({ organisationMembership: { findMany } } as never, 'u');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { profileId: 'u', acceptedAt: { not: null }, removedAt: null, organisation: { offboardedAt: null } } }));
  });
});

