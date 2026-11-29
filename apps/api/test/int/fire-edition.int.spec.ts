import {
  isCalculated,
  REPORT_DATASET_SCHEMA_VERSION,
  type CalculationInput,
  type CalculationResultV3,
  type ReportDatasetRecord,
} from '@tonyai/shared-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { compareSnapshots } from '../../src/calculations/snapshot-staleness';
import { FactorReleaseLoader } from '../../src/factor-releases/factor-release-loader';
import { deriveIssuance } from '../../src/report-issuances/issuance-gate';
import { cell, complete, policy, source, SUB } from '../boundary-fixtures';
import { allLocks, datasetOf, frozenBoundary, fullYear, lock, record, release, standing } from '../issuance-fixtures';
import { connect, connectLoader } from './db';
import { INT_FACTOR_POLICY } from './services';
import { loadTrReleases, readTrRelease } from './tr-releases';

/**
 * UAT round 4, BUG-12 (OpenSpec `uat4-fire-suppression-entry`, task 4.3): the
 * supplementary fire suppression edition loaded through the loader beside the
 * TR package and the MGO edition, and fire suppression priced through the
 * engine. The edition has since been superseded by the fire suppression
 * erratum of specification v2.1 (calc-engine-v2-1-conformance), which prices
 * the category now: GWPs 1, 3,600, 0.114 and 24,300, the same rates 4%, 2%,
 * 0.01%, written out here rather than read from the builder.
 */

const EDITION = 'TONYAI-EF-TR-FIRE-2026.11-AR6';
const FIRE_V21 = 'TONYAI-EF-TR-FIRE-2026.11-AR6-V2.1';
const TR_V21 = 'TONYAI-EF-TR-2026.11-AR6-V2.1';
const MGO_EDITION = 'TONYAI-EF-TR-MGO-2026.11-AR6';

let engine: CalculationsService;
const db = connect();

beforeAll(async () => {
  await loadTrReleases();
  engine = new CalculationsService(db, INT_FACTOR_POLICY);
}, 120_000);

afterAll(async () => {
  await db.$disconnect();
});

const line = (equipmentType: string, capacityKg: number, refillKg = 0) =>
  ({ equipmentType, capacityKg, refillKg, leakRateChoice: 'default' });
const fire = (activityType: string, ...lines: ReturnType<typeof line>[]): CalculationInput =>
  ({
    category: 'Fire Suppression', activityType, geographyCode: 'TR', reportingYear: 2025, reportingPeriod: 'annual',
    value: lines.reduce((sum, l) => sum + l.capacityKg, 0), unit: 'kg', parameters: { equipment: lines },
  }) as CalculationInput;

async function priced(input: CalculationInput): Promise<CalculationResultV3> {
  const result = await engine.compute(input);
  if (!isCalculated(result)) throw new Error('no figure');
  return result as CalculationResultV3;
}

const code = (input: CalculationInput) => engine.compute(input).then(() => null, (e: { code?: string }) => e.code ?? 'uncoded');

describe('the fire suppression edition beside the TR package (uat4-fire-suppression-entry)', () => {
  // Loaded as IPCC ordinal 3 beside the TR package and the MGO edition, and
  // since superseded by the fire suppression erratum of specification v2.1
  // (ordinal 5, calc-engine-v2-1-conformance): it prices no new record, and
  // the erratum holds its values with SF6 corrected and Novec 1230 added.
  it('was loaded as ordinal 3 with nothing superseded, and is withdrawn by the erratum alone', async () => {
    const client = connectLoader();
    try {
      const loader = new FactorReleaseLoader(client, 'TonyAI Sustainability Team');
      // A withdrawn edition is never loaded again.
      await expect(loader.load(readTrRelease('ipcc-fire'), { apply: false })).rejects.toThrow(/withdrawn/);
    } finally {
      await client.$disconnect();
    }
    const ipcc = await db.factorRelease.findMany({
      where: { publisher: 'IPCC', edition: { in: [MGO_EDITION, EDITION, FIRE_V21] } },
      select: { edition: true, ordinal: true, status: true },
      orderBy: { ordinal: 'asc' },
    });
    expect(ipcc).toEqual([
      { edition: MGO_EDITION, ordinal: 2, status: 'authoritative' },
      { edition: EDITION, ordinal: 3, status: 'withdrawn' },
      { edition: FIRE_V21, ordinal: 5, status: 'authoritative' },
    ]);
    expect(await db.emissionFactor.count({ where: { release: { edition: EDITION, publisher: 'IPCC' } } })).toBe(12);
  });

  it('keeps a refrigerant draft fresh across a recalculation, priced by the TR package erratum', async () => {
    const refrigerant = {
      category: 'Refrigerants', activityType: 'R-410A', geographyCode: 'TR', reportingYear: 2025, reportingPeriod: 'annual',
      value: 10, unit: 'kg', parameters: { equipment: [{ ...line('split_air_conditioner', 10), leakRateChoice: 'default' }] },
    } as CalculationInput;
    const before = await priced(refrigerant);
    expect(before.factorRelease).toMatchObject({ edition: TR_V21, ordinal: 4 });
    const after = await priced(refrigerant);
    expect(compareSnapshots(before, after)).toMatchObject({ stale: false, classes: [] });
  });

  it('prices the vectors from the erratum: the sum, SF6 at 24,300, Novec 1230 and the zero', async () => {
    const fm200 = await priced(fire('HFC-227ea', line('fire_suppression_system', 40)));
    expect(fm200.kgCo2e).toBeCloseTo(2880, 6);
    expect(fm200.refrigerantTerms).toEqual([expect.objectContaining({ leakRate: 0.02, leakRateChoice: 'default' })]);
    expect(fm200.factorRelease).toMatchObject({ publisher: 'IPCC', edition: FIRE_V21, ordinal: 5, status: 'authoritative' });

    const refilled = await priced(fire('HFC-227ea', line('fire_suppression_system', 50, 35)));
    expect(refilled.kgCo2e).toBeCloseTo(129600, 4);
    expect(refilled.refrigerantTerms?.[0]).not.toHaveProperty('pricedBy');

    const co2 = await priced(fire('CO2', line('fire_extinguisher', 6)));
    expect(co2.kgCo2e).toBeCloseTo(0.24, 9);
    expect(co2.refrigerantTerms).toEqual([expect.objectContaining({ equipmentType: 'fire_extinguisher', leakRate: 0.04 })]);
    expect(co2.parameterRows).toEqual([expect.objectContaining({ equipmentType: 'fire_extinguisher', value: 0.04, isDefault: true })]);

    const sf6 = await priced(fire('SF6', line('transformer_breaker', 10)));
    expect(sf6.kgCo2e).toBeCloseTo(24.3, 6);

    const novec = await priced(fire('FK-5-1-12', line('fire_suppression_system', 100)));
    expect(novec.kgCo2e).toBeCloseTo(0.228, 9);

    const dry = await priced(fire('dry_powder_or_foam', line('fire_extinguisher', 12)));
    expect(dry.kgCo2e).toBe(0);
    expect(dry.tCo2e).toBe(0);
    expect(dry.factorValue).toBe(0);
    expect(dry.factorRelease.edition).toBe(FIRE_V21);
    expect(dry.source).toMatch(/§2\.5 B 3/);
    expect(dry.source).not.toMatch(/Revision MD/);
  });

  it('prices every covered year, and fails closed in 2027', async () => {
    for (const reportingYear of [2024, 2025, 2026]) {
      const result = await priced({ ...fire('CO2', line('fire_extinguisher', 6)), reportingYear } as CalculationInput);
      expect(result.factorRelease.edition).toBe(FIRE_V21);
    }
    expect(await code({ ...fire('CO2', line('fire_extinguisher', 6)), reportingYear: 2027 } as CalculationInput)).toBe('no_factor');
    expect(await code({ ...fire('dry_powder_or_foam', line('fire_extinguisher', 6)), reportingYear: 2027 } as CalculationInput)).toBe('no_factor');
  });

  it('leaves a Refrigerants record of HFC-227ea priced by the TR package erratum (golden value 9)', async () => {
    const result = await priced({
      category: 'Refrigerants', activityType: 'HFC-227ea', geographyCode: 'TR', reportingYear: 2025, reportingPeriod: 'annual',
      value: 40, unit: 'kg', parameters: { equipment: [line('fire_suppression_system', 40)] },
    } as CalculationInput);
    expect(result.kgCo2e).toBeCloseTo(2880, 6);
    expect(result.factorRelease).toMatchObject({ edition: TR_V21, ordinal: 4 });
  });

  it('counts a final whose Fire Suppression records are all dry powder: not partial', async () => {
    const dry = await priced(fire('dry_powder_or_foam', line('fire_extinguisher', 12)));
    const rows = complete();
    const boundary = frozenBoundary({
      ...rows,
      cells: rows.cells.map((c) => (c.subsidiaryId === SUB && c.category === 'Fire Suppression'
        ? cell(null, 'Fire Suppression') : c)),
      policies: rows.policies.map((p) => (p.subsidiaryId === SUB && p.category === 'Fire Suppression'
        ? policy('Fire Suppression', 'company', 'annual') : p)),
      sources: [...rows.sources, source({ id: 'fire-dry', category: 'Fire Suppression', activityType: 'dry_powder_or_foam', reportingPeriod: 'annual' })],
    });
    const records: ReportDatasetRecord[] = [
      ...fullYear(),
      record('fire-dry-powder', {
        category: 'Fire Suppression', activityType: 'dry_powder_or_foam', scope: 1, reportingYear: 2026,
        reportingPeriod: 'annual', periodValue: 'Annual', locationId: null, locationName: null,
        activityValue: 12, activityUnit: 'kg', calculation: dry as unknown as ReportDatasetRecord['calculation'],
      }),
    ];
    const dataset = datasetOf({
      boundary,
      records,
      locks: [...allLocks(), lock('Annual', 'annual')],
      releases: [standing(release('rel-a')), standing(dry.factorRelease as unknown as ReturnType<typeof release>)],
    });
    expect(dataset.schemaVersion).toBe(REPORT_DATASET_SCHEMA_VERSION);
    expect(deriveIssuance(dataset)).toEqual({ status: 'final', gaps: [] });
  });
});
