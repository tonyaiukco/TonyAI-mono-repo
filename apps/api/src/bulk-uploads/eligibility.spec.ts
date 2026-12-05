import { describe, expect, it } from 'vitest';
import { eligibilityOf } from './eligibility';
import { NO_ANSWERS, type Plan } from './plan';
import type { EntityRegister, RegisterEntity } from './entities';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const entity = (id: string, label: string): RegisterEntity => ({ key: id, subsidiaryId: id, locationId: null, names: [label], label, companyLabel: label });
const register: EntityRegister = { entities: [entity(A, 'Alpha'), entity(B, 'Beta')], byKey: new Map([[A, entity(A, 'Alpha')], [B, entity(B, 'Beta')]]) };
const index = new Map([['alpha', [entity(A, 'Alpha')]], ['beta', [entity(B, 'Beta')]]]);

/** A plan of one row per value, each with the outcome given. */
function planOf(values: [string, Plan['entityValues'] extends Map<string, infer V> ? V : never, 'send' | 'skipped' | 'unanswered'][]): Plan {
  return {
    rows: values.map(([key, , outcome], i) => ({
      row: i + 2, outcome, reason: outcome === 'skipped' ? 'outside_access' : null, quantity: '1', subsidiaryId: outcome === 'send' ? A : null,
      locationId: null, valueKeys: { entity: key }, fields: { entityName: key },
    })),
    entityValues: new Map(values.map(([key, v]) => [key, v])),
    fuelValues: new Map(),
    usageValues: new Map(),
  } as unknown as Plan;
}

describe('eligibilityOf — the values step\'s verdict (PR2, item 29)', () => {
  const reporter = { role: 'standard_user' as const, accessibleSubsidiaryIds: [A] };

  it('names an inaccessible unique exact match only when the reader already reads that company; withholds its id always', () => {
    const plan = planOf([['beta', { name: 'Beta', rows: 1, decision: { mark: 'outside_access' } }, 'skipped']]);
    const hidden = eligibilityOf(plan, NO_ANSWERS, { register, index, saved: { entities: new Map() } }, reporter, 1);
    expect(hidden).toMatchObject({ state: 'eligible', rows: 0, values: [{ key: 'beta', mark: 'outside_access', target: null, label: null }] });
    const visible = eligibilityOf(plan, NO_ANSWERS, { register, index, saved: { entities: new Map() } }, { role: 'standard_user', accessibleSubsidiaryIds: [A, B] }, 1);
    expect(visible.values[0]).toMatchObject({ target: null, label: 'Beta' });
  });

  it('a saved answer that points outside the access discloses nothing, even to a reader of the company', () => {
    const plan = planOf([['old name', { name: 'Old Name', rows: 1, decision: { mark: 'outside_access' } }, 'skipped']]);
    const out = eligibilityOf(plan, NO_ANSWERS, { register, index, saved: { entities: new Map([['old name', { entityKey: B }]]) } }, { role: 'masterkey', accessibleSubsidiaryIds: [A, B] }, 1);
    expect(out.values[0]).toMatchObject({ mark: 'outside_access', target: null, label: null });
  });

  it('a name only another organisation holds is unknown here, asked, with nothing of the other tenant; unresolved until answered', () => {
    const plan = planOf([['gamma', { name: 'Gamma', rows: 3, decision: { mark: 'unknown', reason: 'no_match' } }, 'unanswered']]);
    const out = eligibilityOf(plan, NO_ANSWERS, { register, index, saved: { entities: new Map() } }, reporter, 3);
    expect(out).toMatchObject({ state: 'unresolved', sourceRows: 3, values: [{ key: 'gamma', mark: 'unknown', target: null, label: null }] });
  });

  it('a positive count names the rows that may be sent and the target of a recognised name', () => {
    const plan = planOf([['alpha', { name: 'Alpha', rows: 1, decision: { mark: 'recognised', target: { subsidiaryId: A, locationId: null } } }, 'send']]);
    const out = eligibilityOf(plan, NO_ANSWERS, { register, index, saved: { entities: new Map() } }, reporter, 1);
    expect(out).toMatchObject({ state: 'eligible', rows: 1, notTaken: [], values: [{ mark: 'recognised', target: { subsidiaryId: A, locationId: null }, label: 'Alpha' }] });
  });
});
