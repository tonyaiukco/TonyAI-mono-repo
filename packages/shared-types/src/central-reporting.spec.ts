import { describe, expect, it, expectTypeOf } from 'vitest';
import {
  centralReporterGrantOf,
  type InviteUserRequest,
  type ReplaceUserAccessRequest,
  type UserAccessGrantDTO,
  type UserAccessRowDTO,
} from './index';

const T = 'company-t';
const A = 'company-a';
const B = 'company-b';

const assigned = (subsidiaryId: string, categories: UserAccessRowDTO['categories'] = ['Electricity']): UserAccessRowDTO =>
  ({ subsidiaryId, categories, kind: 'assigned' });
const granted = (subsidiaryId: string, categories: UserAccessRowDTO['categories'] = ['Mobile Combustion']): UserAccessRowDTO =>
  ({ subsidiaryId, categories, kind: 'central_reporter' });

describe('centralReporterGrantOf', () => {
  it('a user with one company: that company, no grant', () => {
    expect(centralReporterGrantOf([assigned(T)])).toBeNull();
  });

  it('a central reporter: the grant beside a company role', () => {
    const access = [assigned(T), granted(A, ['Mobile Combustion', 'Natural Gas']),
      granted(B, ['Mobile Combustion', 'Natural Gas'])];
    expect(centralReporterGrantOf(access)).toEqual({
      subsidiaryIds: [A, B],
      categories: ['Mobile Combustion', 'Natural Gas'],
    });
  });

  it('an empty list: neither', () => {
    expect(centralReporterGrantOf([])).toBeNull();
  });

  it('answers the union, never hiding a category, should grant rows ever differ', () => {
    expect(centralReporterGrantOf([assigned(T), granted(A, ['Mobile Combustion']), granted(B, ['Electricity'])])
      ?.categories).toEqual(['Mobile Combustion', 'Electricity']);
  });

  it('the two write requests accept a body with no kind', () => {
    expectTypeOf<{ subsidiaryId: string; categories: [] }>().toExtend<UserAccessGrantDTO>();
    expectTypeOf<ReplaceUserAccessRequest['access'][number]>().toEqualTypeOf<UserAccessGrantDTO>();
    expectTypeOf<NonNullable<InviteUserRequest['access']>[number]>().toEqualTypeOf<UserAccessGrantDTO>();
    const replace: ReplaceUserAccessRequest = { access: [{ subsidiaryId: T, categories: ['Electricity'] }] };
    expect(replace.access).toHaveLength(1);
  });
});




describe('handover compatibility', () => {
  it('accepts a legacy grant replacement and disable request', () => {
    expectTypeOf<{ role: 'standard_user'; subsidiaryIds: string[]; categories: [] }>()
      .toExtend<import('./index').CentralReporterGrantInput>();
    expectTypeOf<Record<never, never>>().toExtend<import('./index').HandoverOptions>();
  });

  it('accepts historical responses with unknown or absent submission attribution', () => {
    type Attribution = Pick<import('./index').ActivityRecordDTO, 'submittedBy'>;
    type BatchAttribution = Pick<import('./index').FuelBatchDTO, 'submittedBy'>;
    expectTypeOf<Attribution>().toEqualTypeOf<BatchAttribution>();
    expectTypeOf<Attribution>().toEqualTypeOf<{ submittedBy?: string | null }>();
  });
});
