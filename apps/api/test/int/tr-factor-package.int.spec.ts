import {
  isCalculated,
  type CalculationInput,
  type CalculationResultV3,
} from '@tonyai/shared-types';
import { beforeAll, describe, expect, it } from 'vitest';
import { CalculationsService } from '../../src/calculations/calculations.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { connect, connectOwner } from './db';
import { INT_FACTOR_POLICY } from './services';
import { loadTrReleases } from './tr-releases';

/**
 * LP4-02 PR5, task 5.2: the two authoritative TR releases loaded through the
 * loader and priced through the engine, against the package's §5 golden values
 * (docs/md_docs/Revision MD.md), all within ±0.5%.
 *
 * Owner decision 2026-11-05 (option A): the real files load into the test
 * database. An authoritative release cannot be deleted, so a second run finds
 * them `already_loaded`, which is the loader's no-op. CI's database is fresh
 * each run; a local one keeps them, as hosted QA will once L10 closes.
 */


/**
 * The live TR editions once the errata of specification v2.1 are loaded
 * (calc-engine-v2-1-conformance): the IPCC rows come from the TR package
 * erratum and the fire suppression erratum; the ETKB release of the sealed
 * package is not superseded.
 */
const SEALED = 'TONYAI-EF-TR-UK-2026.11-AR6-SEALED';
const V21 = 'TONYAI-EF-TR-2026.11-AR6-V2.1';
const FIRE_V21 = 'TONYAI-EF-TR-FIRE-2026.11-AR6-V2.1';
const editionOf = (publisher: string) => (publisher === 'ETKB' ? SEALED : V21);

let engine: CalculationsService;
let owner: PrismaService;
/** Every committed record's figure, as it stood before this spec loaded anything. */
let committedBefore: Map<string, string>;

/** Committed records, keyed by id, with whether a placeholder priced them in TR. */
const committed = async (db: PrismaService) =>
  new Map(
    (await db.activityRecord.findMany({
      where: { status: { in: ['approved', 'locked'] } },
      select: { id: true, calculation: true },
    })).map((r) => [r.id, JSON.stringify(r.calculation)]),
  );
const placeholderTr = (calculation: string) => {
  const c = JSON.parse(calculation) as { geographyCode?: string; factorRelease?: { status?: string } };
  return c.geographyCode === 'TR' && c.factorRelease?.status === 'placeholder';
};

beforeAll(async () => {
  owner = connectOwner();
  committedBefore = await committed(owner);
  await loadTrReleases();
  engine = new CalculationsService(connect(), INT_FACTOR_POLICY);
}, 120_000);

const tr = (over: Partial<CalculationInput>): CalculationInput =>
  ({ category: 'Electricity', geographyCode: 'TR', reportingYear: 2025, value: 0, unit: 'kWh', ...over }) as CalculationInput;

async function priced(input: CalculationInput): Promise<CalculationResultV3> {
  const result = await engine.compute(input);
  if (!isCalculated(result)) throw new Error('no figure');
  return result as CalculationResultV3;
}

const code = (input: CalculationInput) => engine.compute(input).then(() => null, (e: { code?: string }) => e.code ?? 'uncoded');

describe('the TR factor package against its golden values (LP4-02 PR5, task 5.2)', () => {
  it.each([
    ['Electricity 2025', tr({ value: 4180.56 }), 1814.36],
    ['Electricity 2024', tr({ value: 4180.56, reportingYear: 2024 }), 1847.81],
    ['Electricity 2026', tr({ value: 4180.56, reportingYear: 2026 }), 1814.36],
    ['Natural gas with billed GCV', tr({ category: 'Natural Gas', value: 73.953103, unit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3: 9349.174 } }), 140.37],
    ['Natural gas, default NCV', tr({ category: 'Natural Gas', value: 100, unit: 'standard_cubic_metres' }), 193.83],
    // QA's UAT round 1 golden vector: the NCV typed by the user, not derived (0.1404 t).
    ['Natural gas, user-edited NCV', tr({ category: 'Natural Gas', value: 73.953, unit: 'standard_cubic_metres', parameters: { ncvKcalPerSm3: 8080 } }), 140.39],
    // ng-kwh-engine (UAT round 3, spec v2.5 §1; Decisions 2026-11-20 D2): a bill in kWh or MWh on its stated basis.
    ['GV-NG-kWh-A, 1,000 kWh net', tr({ category: 'Natural Gas', value: 1000, unit: 'kWh', parameters: { cvBasis: 'net' } }), 202.16],
    ['GV-NG-kWh-C, 958.83 kWh net = golden value 5', tr({ category: 'Natural Gas', value: 958.83, unit: 'kWh', parameters: { cvBasis: 'net' } }), 193.83],
    ['1 MWh gross', tr({ category: 'Natural Gas', value: 1, unit: 'MWh', parameters: { cvBasis: 'gross' } }), 182.17],
    ['On-road petrol', tr({ category: 'Mobile Combustion', activityType: 'on_road_petrol', value: 15973.75, unit: 'litres' }), 36864.62],
    ['On-road diesel', tr({ category: 'Mobile Combustion', activityType: 'on_road_diesel', value: 3784.51, unit: 'litres' }), 10090.24],
    ['Leakage', tr({ category: 'Fugitive Gas', value: 84783.36, unit: 'standard_cubic_metres' }), 1632467.22],
    ['FM200', tr({
      category: 'Refrigerants', activityType: 'HFC-227ea', value: 40, unit: 'kg', reportingPeriod: 'annual',
      parameters: { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default' }] },
    }), 2880.0],
  ])('%s', async (_name, input, expected) => {
    const result = await priced(input);
    expect(Math.abs(result.kgCo2e - expected) / expected).toBeLessThan(0.005);
    // Priced from the package itself, authoritative on every link.
    expect(result.factorRelease).toMatchObject({ status: 'authoritative', edition: editionOf(result.factorRelease.publisher) });
    expect(['IPCC', 'ETKB']).toContain(result.factorRelease.publisher);
    if (result.conversion) expect(result.conversion.release.status).toBe('authoritative');
  });

  // Task 6.1: specification v2.1 §3, through the loaded errata and the engine,
  // to six decimals of a tonne, with the document's exact inputs.
  it.each([
    ['GV-1 grid electricity 2025', tr({ value: 4180.559066 }), '1.814363', SEALED],
    ['GV-2 grid electricity 2024', tr({ value: 4180.559066, reportingYear: 2024 }), '1.847807', SEALED],
    // v2.1's formula, which this engine runs with no capability; v3.1 refuses the shape.
    ['GV-3 natural gas, billed GCV 9,349.174, under the former rule', tr({ category: 'Natural Gas', value: 73.95310345, unit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3: 9349.174 } }), '0.140369', V21],
    ['GV-4 natural gas, default NCV', tr({ category: 'Natural Gas', value: 100, unit: 'standard_cubic_metres' }), '0.193833', V21],
    ['GV-5 on-road petrol', tr({ category: 'Mobile Combustion', activityType: 'on_road_petrol', value: 15973.75, unit: 'litres' }), '36.864618', V21],
    ['GV-6 on-road diesel', tr({ category: 'Mobile Combustion', activityType: 'on_road_diesel', value: 3784.51, unit: 'litres' }), '10.090240', V21],
    ['GV-7 gas-network leakage at the default composition', tr({ category: 'Fugitive Gas', value: 84783.36, unit: 'standard_cubic_metres' }), '1632.467220', V21],
    ['GV-8 a fixed FM200 system of 40 kg', tr({
      category: 'Fire Suppression', activityType: 'HFC-227ea', value: 40, unit: 'kg', reportingPeriod: 'annual',
      parameters: { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default' }] },
    }), '2.880000', FIRE_V21],
    ['GV-9 CO2 extinguishers of 50 kg with a refill of 5 kg', tr({
      category: 'Fire Suppression', activityType: 'CO2', value: 50, unit: 'kg', reportingPeriod: 'annual',
      parameters: { equipment: [{ equipmentType: 'fire_extinguisher', capacityKg: 50, refillKg: 5, leakRateChoice: 'default' }] },
    }), '0.007000', FIRE_V21],
    ['GV-9 without the refill', tr({
      category: 'Fire Suppression', activityType: 'CO2', value: 50, unit: 'kg', reportingPeriod: 'annual',
      parameters: { equipment: [{ equipmentType: 'fire_extinguisher', capacityKg: 50, refillKg: 0, leakRateChoice: 'default' }] },
    }), '0.002000', FIRE_V21],
  ])('%s is met to six decimals (specification v2.1 §3)', async (_name, input, expected, edition) => {
    const result = await priced(input);
    expect(result.tCo2e.toFixed(6)).toBe(expected);
    expect((result.kgCo2e / 1000).toFixed(6)).toBe(expected);
    expect(result.factorRelease).toMatchObject({ status: 'authoritative', edition });
  });

  it.each([
    ['1,000 m³ with factor 1.2 and a billed 9,400', { value: 1000, unit: 'cubic_metres', parameters: { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 } }, '2.388248'],
    ['the same volume in std m³', { value: 1200, unit: 'corrected_cubic_metres', parameters: { billedGcvKcalPerSm3: 9400 } }, '2.388248'],
    ['12,000 kWh gross', { value: 12_000, unit: 'kWh', parameters: { cvBasis: 'gross' as const } }, '2.186091'],
  ])('prices natural gas under specification v3.1 from the loaded errata: %s', async (_name, input, expected) => {
    const result = (await engine.compute(tr({ category: 'Natural Gas', reportingYear: 2026, ...input }), { gasRule: 'v3.1' })) as CalculationResultV3;
    expect(result.tCo2e.toFixed(6)).toBe(expected);
    expect(result.factorRelease).toMatchObject({ status: 'authoritative', edition: V21 });
  });

  it('meets GV-5 and GV-6 by the full chain, not a six-decimal combined factor (§1 row 1)', async () => {
    const petrol = await priced(tr({ category: 'Mobile Combustion', activityType: 'on_road_petrol', value: 15973.75, unit: 'litres' }));
    const diesel = await priced(tr({ category: 'Mobile Combustion', activityType: 'on_road_diesel', value: 3784.51, unit: 'litres' }));
    expect(petrol.tCo2e.toFixed(6)).not.toBe('36.864620');
    expect(diesel.tCo2e.toFixed(6)).not.toBe('10.090242');
  });

  // Specification v2.1 §2.5 A: the estimate plus the refill, as before BUG-17.
  it('BUG-17\'s vector is 129.60 t again: the estimate plus the refill, no line marked', async () => {
    const result = await priced(tr({
      category: 'Refrigerants', activityType: 'HFC-227ea', value: 50, unit: 'kg', reportingPeriod: 'annual',
      parameters: { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 50, refillKg: 35, leakRateChoice: 'default' }] },
    }));
    expect(result.factorRelease).toMatchObject({ status: 'authoritative', edition: V21 });
    expect(result.kgCo2e).toBe(129600);
    expect(result.refrigerantTerms).toMatchObject([{ leakedKg: 1, refillKg: 35 }]);
    expect(result.refrigerantTerms?.[0]).not.toHaveProperty('pricedBy');
  });

  it('records each input of the gas chain and the FM200 rate with its origin', async () => {
    const billed = await priced(tr({
      category: 'Natural Gas', value: 73.953103, unit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3: 9349.174 },
    }));
    const effective = billed.parameters.find((p) => p.name === 'ncvKcalPerSm3');
    expect(effective?.origin).toBe('derived');
    expect(Math.abs(effective!.value - 8078.67) / 8078.67).toBeLessThan(0.0005);
    expect(billed.parameterRows.map((r) => r.key).sort()).toEqual(['billed_gcv_max', 'billed_gcv_min', 'reference_gcv', 'reference_ncv']);

    const fm200 = await priced(tr({
      category: 'Refrigerants', activityType: 'HFC-227ea', value: 40, unit: 'kg', reportingPeriod: 'annual',
      parameters: { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default' }] },
    }));
    expect(fm200.refrigerantTerms).toEqual([expect.objectContaining({ leakRate: 0.02, leakRateChoice: 'default' })]);
  });

  it('GV-NG-kWh-B: 1,000 kWh gross is 182.17 kg to ±0.01 kg, by the release\'s own 8,250 / 9,155 (ng-kwh-engine, D2)', async () => {
    const result = await priced(tr({ category: 'Natural Gas', value: 1000, unit: 'kWh', parameters: { cvBasis: 'gross' } }));
    expect(Math.abs(result.kgCo2e - 182.17)).toBeLessThanOrEqual(0.01);
    expect(result.kgCo2e).toBeGreaterThanOrEqual(181.0);
    expect(result.kgCo2e).toBeLessThanOrEqual(182.8);
    expect(result.parameters).toEqual([{ name: 'grossToNetRatio', value: 8250 / 9155, origin: 'derived' }]);
    expect(result.parameterRows.map((r) => [r.key, r.value, r.edition])).toEqual([
      ['reference_ncv', 8250, V21],
      ['reference_gcv', 9155, V21],
    ]);
    expect(result.conversion).toBeNull();
    // 1 MWh gross to the same ±0.01 kg: a wrong gas row (the CO2-only one) passes ±0.5% (qa-auditor N3).
    const mwh = await priced(tr({ category: 'Natural Gas', value: 1, unit: 'MWh', parameters: { cvBasis: 'gross' } }));
    expect(Math.abs(mwh.kgCo2e - 182.17)).toBeLessThanOrEqual(0.01);
    // GV-NG-kWh-C against golden value 5 itself, not only its figure.
    const kwh = await priced(tr({ category: 'Natural Gas', value: 958.83, unit: 'kWh', parameters: { cvBasis: 'net' } }));
    const sm3 = await priced(tr({ category: 'Natural Gas', value: 100, unit: 'standard_cubic_metres' }));
    expect(Math.abs(kwh.kgCo2e - sm3.kgCo2e) / sm3.kgCo2e).toBeLessThan(0.005);
  });

  // self-gen-model (UAT round 3, spec v2.5 §2; Decisions 2026-11-20 D5, D6, D8):
  // a self-generation block is never priced; Scope 2 is the grid import × the
  // year's grid factor, location-based.
  const within = (actual: number, expected: number) => expect(Math.abs(actual - expected) / expected).toBeLessThan(0.005);

  it('GV-SG-1: 600,000 kWh imported beside 400,000 kWh of solar is 260,400 kg in Scope 2', async () => {
    const block = {
      generationTopology: 'A', selfGenerationSource: 'solar', selfGeneratedKwh: 400_000, facilityConsumptionKwh: 1_000_000,
    } as const;
    const result = await priced(tr({ value: 600_000, parameters: block }));
    within(result.kgCo2e, 260_400);
    expect(result.scope).toBe(2);
    expect(result.scope2Method).toBe('location');
    expect(result.factorRelease).toMatchObject({ status: 'authoritative', edition: SEALED });
    expect(result.parameters).toEqual([
      { name: 'selfGeneratedKwh', value: 400_000, origin: 'user' },
      { name: 'facilityConsumptionKwh', value: 1_000_000, origin: 'user' },
    ]);
    // Equal to the same record without the block.
    const plain = await priced(tr({ value: 600_000 }));
    expect(result.kgCo2e).toBe(plain.kgCo2e);
    expect(result.factorId).toBe(plain.factorId);
  });

  it('GV-SG-2: a gas CHP site as two records, 260,400 kg (Scope 2) + 969,167 kg (Scope 1) = 1,229,567 kg', async () => {
    // v2.5 states no generated kWh for GV-SG-2, and the block requires one:
    // 400,000 kWh is this test's own value. It is never priced.
    const electricity = await priced(tr({
      value: 600_000,
      parameters: { generationTopology: 'A', selfGenerationSource: 'natural_gas_chp', selfGeneratedKwh: 400_000 },
    }));
    const gas = await priced(tr({ category: 'Natural Gas', value: 500_000, unit: 'standard_cubic_metres' }));
    within(electricity.kgCo2e, 260_400);
    within(gas.kgCo2e, 969_167);
    within(electricity.kgCo2e + gas.kgCo2e, 1_229_567);
    expect(electricity.scope).toBe(2);
    expect(gas.scope).toBe(1);
    for (const result of [electricity, gas]) {
      expect(result.factorRelease).toMatchObject({ status: 'authoritative', edition: editionOf(result.factorRelease.publisher) });
    }
  });

  it('shows a gas bill the factor release\'s 8,250 / 9,155, the ratio its calculation applies (ng-kwh-form)', async () => {
    const shown = await engine.releaseParameters({ category: 'Natural Gas', geographyCode: 'TR', year: 2025, unit: 'kWh' });
    const value = (key: string) => shown.parameters.find((p) => p.key === key)?.value;
    expect([value('reference_ncv'), value('reference_gcv')]).toEqual([8250, 9155]);
    expect(shown.release?.edition).toBe(V21);
    const result = await priced(tr({ category: 'Natural Gas', value: 1000, unit: 'kWh', parameters: { cvBasis: 'gross' } }));
    expect(result.factorRelease.id).toBe(shown.release?.id);
  });

  it('refuses a billed GCV outside the ŞİD range the release carries (task 5.5)', async () => {
    const billed = (billedGcvKcalPerSm3: number) =>
      tr({ category: 'Natural Gas', value: 100, unit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3 } });
    expect(await code(billed(8100))).toBeNull();
    expect(await code(billed(10427))).toBeNull();
    expect(await code(billed(8099.9))).toBe('billed_gcv_out_of_range');
    expect(await code(billed(10427.1))).toBe('billed_gcv_out_of_range');
  });

  it('bounds a typed NCV by the release\'s own rows and a volume factor by 0.75–30 (Decisions 2026-11-09 (8))', async () => {
    const typed = (ncvKcalPerSm3: number) =>
      tr({ category: 'Natural Gas', value: 100, unit: 'standard_cubic_metres', parameters: { ncvKcalPerSm3 } });
    const metered = (volumeCorrectionFactor: number) =>
      tr({ category: 'Natural Gas', value: 100, unit: 'cubic_metres', parameters: { volumeCorrectionFactor } });
    // 8,100 and 10,427 × 8,250 / 9,155: the ŞİD's range, by the package's ratio.
    expect(await code(typed(7300))).toBeNull();
    expect(await code(typed(9396))).toBeNull();
    expect(await code(typed(7299))).toBe('ncv_out_of_range');
    expect(await code(typed(9397))).toBe('ncv_out_of_range');
    expect(await code(typed(8.25))).toBe('ncv_out_of_range');
    expect(await code(metered(0.97))).toBeNull();
    expect(await code(metered(97))).toBe('volume_correction_out_of_range');
    // A valid bill at the top of the range derives about 7,244, below the typed floor.
    expect(await code(tr({ category: 'Natural Gas', value: 100, unit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3: 10427 } }))).toBeNull();
  });

  it('fails closed for 2023 and for UK (owner decision 2026-11-05 (1))', async () => {
    expect(await code(tr({ value: 100, reportingYear: 2023 }))).toBe('no_factor');
    // on_road_petrol, which the e2e suite's TR 2023 fixture does not hold.
    expect(await code(tr({ category: 'Mobile Combustion', activityType: 'on_road_petrol', value: 100, unit: 'litres', reportingYear: 2023 }))).toBe('no_factor');
    expect(await code(tr({ value: 100, geographyCode: 'UK', reportingYear: 2024 }))).toBe('no_factor');
  });

  // On the first load, this is the TR records the seed's placeholders priced,
  // which the new releases now outrank; on a re-run the load is a no-op and
  // the check guards only that nothing recomputes a committed record.
  it('leaves every committed record byte-identical, the placeholder-priced TR ones included', async () => {
    const after = await committed(owner);
    // A record another spec deleted meanwhile is gone, not changed.
    const kept = [...committedBefore].filter(([id]) => after.has(id));
    expect(kept.filter(([, calculation]) => placeholderTr(calculation)).length).toBeGreaterThan(0);
    for (const [id, calculation] of kept) expect(after.get(id), id).toBe(calculation);
  });
});
