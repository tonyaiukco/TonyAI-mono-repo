import { expect, it } from 'vitest';
import { isTrueZero, needsEvidenceBeforeSubmit, SELF_GENERATION_KEYS } from './index';

it('distinguishes zero imports with generation from absent and all-null generation', () => {
  const row = { category: 'Electricity', activityValue: 0, evidenceCount: 0 };
  expect(isTrueZero(row)).toBe(true);
  expect(needsEvidenceBeforeSubmit(row)).toBe(false);
  const parameters = Object.fromEntries(SELF_GENERATION_KEYS.map(key => [key, null]));
  expect(isTrueZero({ ...row, parameters })).toBe(true);
  for (const key of SELF_GENERATION_KEYS) {
    expect(isTrueZero({ ...row, parameters: { ...parameters, [key]: 0 } })).toBe(false);
  }
  const generated = { ...row, parameters: { generationTopology: 'A', selfGenerationSource: 'solar',
    selfGeneratedKwh: 50, facilityConsumptionKwh: 50 } };
  expect(needsEvidenceBeforeSubmit(generated)).toBe(true);
  expect(needsEvidenceBeforeSubmit({ ...generated, evidenceCount: 1 })).toBe(false);
});

it.each(['Refrigerants', 'Fire Suppression'])('checks every canonical %s refill independently of capacity', category => {
  const row = { category, activityValue: 0 };
  const check = (...masses: unknown[]) => isTrueZero({ ...row,
    parameters: { equipment: masses.map(refillKg => ({ capacityKg: 0, refillKg })) } });
  expect(check(0, 0)).toBe(true);
  expect(check(1)).toBe(false);
  expect(check(0, 1, 0)).toBe(false);
  expect(check()).toBe(false);
  expect(isTrueZero(row)).toBe(false);
  for (const mass of ['0', null, undefined]) expect(check(mass)).toBe(false);
});

it('requires an exact numeric zero', () => {
  for (const activityValue of [undefined, null, '0', Number.MIN_VALUE, -1]) {
    expect(isTrueZero({ category: 'Water', activityValue: activityValue as number })).toBe(false);
  }
});
