/**
 * phase3-round2-foundation (task 2.3): which organisation a request acts in.
 * DB-free; the two-organisation principal, the removed membership and the
 * global disable on PostgreSQL are in test/int/round2-foundation.int.spec.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { errorCodeOf } from '../common/api-error';
import { membershipProfile } from './auth.guard';
import { activeMemberships, resolveOrganisation, standingMembership, type ActiveMembership } from './organisation-membership';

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

describe('membershipProfile — what readAccess reads inside one organisation', () => {
  const profile = {
    id: 'u-1',
    role: 'masterkey' as const,
    subsidiaryAccess: [
      { subsidiaryId: 'b-1', kind: 'assigned', role: 'standard_user', categories: ['Electricity'], organisationId: B.organisationId },
      { subsidiaryId: 'a-1', kind: 'assigned', role: 'super_admin', categories: [], organisationId: A.organisationId },
    ],
  };

  it("takes the membership's role and that organisation's rows alone — never A's masterkey in B", () => {
    expect(membershipProfile(profile, B)).toEqual({
      id: 'u-1', organisationId: B.organisationId, role: 'standard_user', subsidiaryAccess: [profile.subsidiaryAccess[0]],
    });
  });

  it('with no membership, no organisation and the least role: the profile role grants nothing', () => {
    expect(membershipProfile(profile, null)).toEqual({ id: 'u-1', organisationId: null, role: 'standard_user', subsidiaryAccess: [] });
  });
});

describe('the membership reads', () => {
  it('standingMembership answers none for a removed membership or an offboarded organisation, and its role otherwise', async () => {
    const row = (over: object) => ({ organisationId: A.organisationId, role: 'super_admin', acceptedAt: new Date('2026-01-01'), removedAt: null, organisation: { offboardedAt: null }, ...over });
    const db = (r: object | null) => ({ organisationMembership: { findUnique: vi.fn(async () => r), findMany: vi.fn() } }) as never;
    expect(await standingMembership(db(row({})), 'u', A.organisationId)).toEqual({ organisationId: A.organisationId, role: 'super_admin' });
    expect(await standingMembership(db(row({ removedAt: new Date() })), 'u', A.organisationId)).toBeNull();
    // PR2: a membership whose invitation is pending confers nothing.
    expect(await standingMembership(db(row({ acceptedAt: null })), 'u', A.organisationId)).toBeNull();
    expect(await standingMembership(db(row({ organisation: { offboardedAt: new Date() } })), 'u', A.organisationId)).toBeNull();
    expect(await standingMembership(db(null), 'u', A.organisationId)).toBeNull();
    expect(await standingMembership(db(row({})), 'u', null)).toBeNull();
  });

  it('activeMemberships asks only for memberships not removed, of organisations not offboarded', async () => {
    const findMany = vi.fn(async () => []);
    await activeMemberships({ organisationMembership: { findMany } } as never, 'u');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { profileId: 'u', acceptedAt: { not: null }, removedAt: null, organisation: { offboardedAt: null } } }));
  });
});

