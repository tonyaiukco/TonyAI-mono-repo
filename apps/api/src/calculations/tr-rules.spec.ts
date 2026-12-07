import { describe, it, expect } from 'vitest';
import { FactorLibraryConflictError } from './errors';
import { GROSS_TO_NET_RATIO_INPUT, refrigerantTermMassKg } from '@tonyai/shared-types';
import { capacityMethod, carriesGasComposition, leakageComposition, naturalGasEnergyChain } from './tr-rules';

/**
 * The TR natural gas energy chain (ng-kwh-engine; Decisions 2026-11-20 D2,
 * D3). The engine's own spec prices it end to end; this one pins the chain's
 * three answers and its library-defect refusals.
 */

type Row = Parameters<typeof naturalGasEnergyChain>[1][number];

const row = (key: string, value: number): Row =>
  ({
    id: `row-${key}`, releaseId: 'release-1', key, subject: null, value, unit: 'kcal/Sm3', isDefault: true,
    source: 'fixture', release: { edition: 'E1' },
  }) as unknown as Row;

const REFERENCE = [row('reference_ncv', 8250), row('reference_gcv', 9155), row('billed_gcv_min', 8100)];

describe('naturalGasEnergyChain', () => {
  it('prices net as entered: no ratio, no input, no row read', () => {
    expect(naturalGasEnergyChain('net', [])).toEqual({ multiplier: 1, inputs: [], rowsUsed: [] });
  });

  it('reduces gross by the release\'s own reference_ncv / reference_gcv, derived, both rows cited', () => {
    const chain = naturalGasEnergyChain('gross', REFERENCE);
    expect(chain.multiplier).toBeCloseTo(8250 / 9155, 12);
    expect(chain.multiplier).toBeCloseTo(0.901147, 6);
    expect(chain.inputs).toEqual([{ name: GROSS_TO_NET_RATIO_INPUT, value: 8250 / 9155, origin: 'derived' }]);
    expect(chain.rowsUsed.map((r) => r.key)).toEqual(['reference_ncv', 'reference_gcv']);
  });

  it.each([
    ['reference_ncv', [row('reference_gcv', 9155)]],
    ['reference_gcv', [row('reference_ncv', 8250)]],
  ])('answers a release without %s as a library defect', (_missing, rows) => {
    expect(() => naturalGasEnergyChain('gross', rows)).toThrow(FactorLibraryConflictError);
  });

  it.each([
    ['net equal to gross', 9155, 9155],
    ['net above gross', 9500, 9155],
    ['a zero net', 0, 9155],
    ['a zero gross', 8250, 0],
  ])('refuses a ratio from %s, which would never reduce the bill', (_what, ncv, gcv) => {
    const rows = [row('reference_ncv', ncv), row('reference_gcv', gcv)];
    try {
      naturalGasEnergyChain('gross', rows);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(FactorLibraryConflictError);
      expect((e as FactorLibraryConflictError).code).toBe('parameter_missing');
    }
  });

  it('reads only the default, unscoped rows', () => {
    const scoped = { ...row('reference_gcv', 1), subject: 'chiller' } as unknown as Row;
    const alternative = { ...row('reference_gcv', 2), isDefault: false } as unknown as Row;
    const chain = naturalGasEnergyChain('gross', [scoped, alternative, ...REFERENCE]);
    expect(chain.multiplier).toBeCloseTo(8250 / 9155, 12);
  });
});

describe('capacityMethod', () => {
  type Line = Parameters<typeof capacityMethod>[0]['equipment'][number];
  const line: Line = {
    equipmentType: 'fire_suppression_system', capacityKg: 50, refillKg: 35, leakRateChoice: 'default',
  };
  const rates: Row[] = [
    { ...row('leak_rate', 0.02), subject: 'fire_suppression_system', unit: 'fraction' },
    { ...row('leak_rate', 0.02), subject: 'chiller', unit: 'fraction' },
    { ...row('leak_rate', 0.08), subject: 'chiller', unit: 'fraction', isDefault: false },
  ];

  it.each([
    ['chiller', 'capacityEntered'], ['chiller', 'refillEntered'],
    ['fire_suppression_system', 'capacityEntered'], ['fire_suppression_system', 'refillEntered'],
  ] as const)('prices %s equally for 850 g and 0.85 kg in %s', (equipmentType, field) => {
    const device = { ...line, equipmentType, capacityKg: 0.85, refillKg: 0.85 };
    const price = (value: number, unit: 'g' | 'kg') =>
      capacityMethod({ equipment: [{ ...device, [field]: { value, unit } }] }, rates);
    const grams = price(850, 'g');
    const kilograms = price(0.85, 'kg');
    expect(grams.massKg).toBe(kilograms.massKg);
    expect(grams.terms[0]).toMatchObject({ ...device, [field]: { value: 850, unit: 'g' } });
    expect(kilograms.terms[0]).toMatchObject({ ...device, [field]: { value: 0.85, unit: 'kg' } });
  });

  // Specification v2.1 §2.5 A: each line is its estimate plus its refill, and
  // no new term is marked refill-priced.
  it('prices each line on its estimate plus its refill, and marks none', () => {
    const equipment: Line[] = [line, { ...line, equipmentType: 'chiller', capacityKg: 25, refillKg: 0 }];
    const result = capacityMethod({ equipment }, rates);
    expect(result.massKg).toBe(36.5);
    expect(result.terms).toMatchObject([{ leakedKg: 1, refillKg: 35 }, { leakedKg: 0.5, refillKg: 0 }]);
    for (const term of result.terms) expect(term).not.toHaveProperty('pricedBy');
    expect(result.rowsUsed).toEqual(rates.slice(0, 2));
  });

  it('gives 50 kg + 35 kg refilled of FM200 the 36 kg that prices 129,600 kgCO2e', () => {
    const result = capacityMethod({ equipment: [line] }, rates);
    expect(result.massKg).toBe(36);
    expect(result.massKg * 3600).toBe(129600);
    expect(result.terms[0]).not.toHaveProperty('pricedBy');
  });

  it.each([
    ['no capacity', { ...line, capacityKg: 0 }, 35],
    ['no refill', { ...line, refillKg: 0 }, 1],
  ] as const)('prices a line with %s as under either rule', (_label, equipment, mass) => {
    const result = capacityMethod({ equipment: [equipment] }, rates);
    expect(result.massKg).toBe(mass);
    expect(result.terms[0]).not.toHaveProperty('pricedBy');
  });

  it('adds the refill to the estimate at the selected alternative rate (10 kg at 10% + 1 kg = 2 kg)', () => {
    const split: Row[] = [
      { ...row('leak_rate', 0.01), subject: 'split_air_conditioner', unit: 'fraction' },
      { ...row('leak_rate', 0.1), subject: 'split_air_conditioner', unit: 'fraction', isDefault: false },
    ];
    const equipment: Line[] = [{ equipmentType: 'split_air_conditioner', capacityKg: 10, refillKg: 1, leakRateChoice: 'alternative' }];
    const result = capacityMethod({ equipment }, split);
    expect(result.massKg).toBe(2);
    expect(result.terms[0]).toMatchObject({ leakRate: 0.1, leakedKg: 1, refillKg: 1, leakRateChoice: 'alternative' });
    expect(result.terms[0]).not.toHaveProperty('pricedBy');
    expect(result.rowsUsed).toEqual([split[1]]);
  });

  it('still reads a marked stored term as its refill', () => {
    const marked = { equipmentType: 'fire_suppression_system', leakRateChoice: 'default', capacityKg: 50, leakRate: 0.02, leakedKg: 1, refillKg: 35, pricedBy: 'refill' } as const;
    expect(refrigerantTermMassKg(marked)).toBe(35);
    const { pricedBy: _unused, ...unmarked } = marked;
    expect(refrigerantTermMassKg(unmarked)).toBe(36);
  });

  it('refuses a missing rate even when a refill supplies the priced mass', () => {
    expect(() => capacityMethod({ equipment: [line] }, [])).toThrow(FactorLibraryConflictError);
  });
});

// calc-engine-v2-1-conformance (specification v2.1 §2.4; design decision 3).
describe('leakageComposition', () => {
  const DEFAULTS = [row('network_gas_density', 0.7409), row('network_gas_methane_share', 0.92)];

  it('answers null for a release without the defaults: the factor prices alone', () => {
    expect(carriesGasComposition(REFERENCE)).toBe(false);
    expect(leakageComposition(REFERENCE, { densityKgPerSm3: 0.75, methaneShare: 0.96 })).toBeNull();
  });

  it('records the defaults with no ratio for a company with no composition', () => {
    const result = leakageComposition([...REFERENCE, ...DEFAULTS], null)!;
    expect(result.ratio).toBeNull();
    expect(result.inputs.map((i) => [i.value, i.origin])).toEqual([[0.7409, 'default'], [0.92, 'default']]);
    expect(result.rowsUsed).toEqual(DEFAULTS);
  });

  it('scales the priced volume by the company\'s density × share over the defaults\'', () => {
    const result = leakageComposition(DEFAULTS, { densityKgPerSm3: 0.75, methaneShare: 0.96 })!;
    expect(result.ratio).toBeCloseTo((0.75 * 0.96) / (0.7409 * 0.92), 15);
    // 100 Sm³ at the default factor × the ratio = 100 × 273/288 × 0.75 × 0.96 × 29.8.
    const kg = 100 * result.ratio! * ((273 / 288) * 0.7409 * 0.92 * 29.8);
    expect(kg.toFixed(2)).toBe('2033.85');
    expect(result.inputs.map((i) => i.origin)).toEqual(['company_profile', 'company_profile']);
  });

  it.each([0, -1, Infinity, NaN])('refuses invalid default density %s even with an override', value => {
    for (const company of [null, { densityKgPerSm3: 0.75, methaneShare: 0.96 }]) {
      expect(() => leakageComposition([{ ...DEFAULTS[0], value }, DEFAULTS[1]], company)).toThrow(FactorLibraryConflictError);
    }
  });

  it('refuses one default without the other as a library defect', () => {
    expect(() => leakageComposition([DEFAULTS[1]], null)).toThrow(FactorLibraryConflictError);
  });
});
