import { ActivityRecordStatus } from '@tonyai/db';
import { isCalculated, type CalculationInput, type CalculationResultV3 } from '@tonyai/shared-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { compareSnapshots } from '../../src/calculations/snapshot-staleness';
import { FactorReleaseLoader } from '../../src/factor-releases/factor-release-loader';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { connect, connectLoader, connectOwner, createRecord, createTenant, type Tenant } from './db';
import { INT_FACTOR_POLICY } from './services';
import { loadTrReleases, readTrRelease, TR_ERRATA, type TrReleaseName } from './tr-releases';

/**
 * calc-engine-v2-1-conformance, task 1.6: the two errata of specification v2.1
 * (TONY-CALC-ENGINE-SPEC-V2.1) through the loader, as an operator loads them:
 * a dry run, then the load, each withdrawing the edition it supersedes in the
 * same step; no overlap with the MGO edition or the ETKB release; a re-run is
 * a no-op; and a committed snapshot keeps citing the withdrawn edition.
 */

const OPERATOR = 'TonyAI Sustainability Team';
const TR = 'TONYAI-EF-TR-UK-2026.11-AR6-SEALED';
const FIRE = 'TONYAI-EF-TR-FIRE-2026.11-AR6';
const MGO = 'TONYAI-EF-TR-MGO-2026.11-AR6';
const TR_V21 = 'TONYAI-EF-TR-2026.11-AR6-V2.1';
const FIRE_V21 = 'TONYAI-EF-TR-FIRE-2026.11-AR6-V2.1';

let db: PrismaService;
let owner: PrismaService;
let engine: CalculationsService;
let tenant: Tenant | undefined;

beforeAll(async () => {
  await loadTrReleases();
  db = connect();
  owner = connectOwner();
  engine = new CalculationsService(db, INT_FACTOR_POLICY);
}, 120_000);

afterAll(async () => {
  await tenant?.cleanup();
  await Promise.all([db.$disconnect(), owner.$disconnect()]);
});

async function priced(input: CalculationInput): Promise<CalculationResultV3> {
  const result = await engine.compute(input);
  if (!isCalculated(result)) throw new Error('no figure');
  return result as CalculationResultV3;
}

const diesel = {
  category: 'Mobile Combustion', activityType: 'on_road_diesel', geographyCode: 'TR', reportingYear: 2025,
  reportingPeriod: 'annual', value: 3784.51, unit: 'litres',
} as CalculationInput;

describe('the errata of specification v2.1 through the loader (task 1.6)', () => {
  it.each([
    ['ipcc-v2-1', TR, 180, 3, 17],
    ['ipcc-fire-v2-1', FIRE, 15, 0, 3],
  ] as const)('%s dry-runs and loads superseding %s, and a re-run is already loaded', async (name, superseded, factors, conversions, parameters) => {
    const client = connectLoader();
    try {
      const loader = new FactorReleaseLoader(client, OPERATOR);
      const options = TR_ERRATA[name as TrReleaseName]!;
      expect(options.supersedes).toBe(superseded);
      const dry = await loader.load(readTrRelease(name), { apply: false, ...options });
      expect(['would_load', 'already_loaded']).toContain(dry.outcome);
      expect(dry).toMatchObject({ factors, conversions, parameters, supersedes: { edition: superseded } });
      const applied = await loader.load(readTrRelease(name), { apply: true, ...options });
      expect(applied.outcome).toBe('already_loaded');
      // A withdrawn edition is never loaded again.
      await expect(loader.load(readTrRelease(name === 'ipcc-v2-1' ? 'ipcc' : 'ipcc-fire'), { apply: false })).rejects.toThrow(/withdrawn/);
    } finally {
      await client.$disconnect();
    }
  });

  it('withdraws each superseded edition with the erratum\'s reason, and leaves the MGO edition and the ETKB release live', async () => {
    const releases = await owner.factorRelease.findMany({
      where: { edition: { in: [TR, FIRE, MGO, TR_V21, FIRE_V21] } },
      select: { publisher: true, edition: true, ordinal: true, status: true, withdrawnBy: true, withdrawalReason: true },
      orderBy: [{ publisher: 'asc' }, { ordinal: 'asc' }],
    });
    expect(releases).toEqual([
      { publisher: 'ETKB', edition: TR, ordinal: 1, status: 'authoritative', withdrawnBy: null, withdrawalReason: null },
      { publisher: 'IPCC', edition: TR, ordinal: 1, status: 'withdrawn', withdrawnBy: OPERATOR, withdrawalReason: TR_ERRATA['ipcc-v2-1']!.reason },
      { publisher: 'IPCC', edition: MGO, ordinal: 2, status: 'authoritative', withdrawnBy: null, withdrawalReason: null },
      { publisher: 'IPCC', edition: FIRE, ordinal: 3, status: 'withdrawn', withdrawnBy: OPERATOR, withdrawalReason: TR_ERRATA['ipcc-fire-v2-1']!.reason },
      { publisher: 'IPCC', edition: TR_V21, ordinal: 4, status: 'authoritative', withdrawnBy: null, withdrawalReason: null },
      { publisher: 'IPCC', edition: FIRE_V21, ordinal: 5, status: 'authoritative', withdrawnBy: null, withdrawalReason: null },
    ]);
  });

  it('leaves one live TR factor per key: no overlap among the errata, the MGO edition and the ETKB release', async () => {
    const live = await owner.emissionFactor.groupBy({
      by: ['category', 'activityType', 'gas', 'geographyCode', 'reportingYear', 'scope2Method', 'calorificBasis', 'normalizedUnit'],
      where: { geographyCode: 'TR', release: { status: 'authoritative', publisher: { in: ['IPCC', 'ETKB'] } } },
      _count: { _all: true },
    });
    expect(live.length).toBeGreaterThan(0);
    expect(live.filter((group) => group._count._all > 1)).toEqual([]);
  });

  it('prices the corrected and added gases from the errata', async () => {
    const line = (equipmentType: string, capacityKg: number) => ({ equipmentType, capacityKg, refillKg: 0, leakRateChoice: 'default' });
    const gas = (category: string, activityType: string, equipmentType: string) =>
      priced({
        category, activityType, geographyCode: 'TR', reportingYear: 2025, reportingPeriod: 'annual', value: 100, unit: 'kg',
        parameters: { equipment: [line(equipmentType, 100)] },
      } as CalculationInput);
    for (const [category, type, equipment, value, edition] of [
      ['Refrigerants', 'R-410A', 'chiller', 2255.5, TR_V21],
      ['Refrigerants', 'SF6', 'transformer_breaker', 24300, TR_V21],
      ['Refrigerants', 'R-600a', 'refrigerator', 3, TR_V21],
      ['Refrigerants', 'R-123', 'chiller', 77, TR_V21],
      ['Refrigerants', 'R-1234yf', 'mobile_air_conditioner', 1, TR_V21],
      ['Fire Suppression', 'SF6', 'transformer_breaker', 24300, FIRE_V21],
      ['Fire Suppression', 'FK-5-1-12', 'fire_suppression_system', 0.114, FIRE_V21],
    ] as const) {
      const result = await gas(category, type, equipment);
      expect([type, result.factorValue, result.factorRelease.edition]).toEqual([type, value, edition]);
    }
  });

  it('keeps a committed snapshot citing the withdrawn edition, its figure unchanged, while a recalculation cites the erratum', async () => {
    tenant = await createTenant();
    const sealed = await owner.factorRelease.findFirstOrThrow({ where: { publisher: 'IPCC', edition: TR } });
    const sealedRow = await owner.emissionFactor.findFirstOrThrow({
      where: { releaseId: sealed.id, category: 'Mobile Combustion', activityType: 'on_road_diesel', reportingYear: 2025, gas: 'CO2e' },
    });
    const now = await priced(diesel);
    expect(now.factorRelease.edition).toBe(TR_V21);
    expect(now.factorValue).toBe(sealedRow.factorValue);
    // The snapshot the engine wrote before the erratum: the same row of the
    // sealed edition, cited by its own release and row.
    const before = {
      ...now,
      factorId: sealedRow.id,
      factorRelease: {
        ...now.factorRelease, id: sealed.id, title: sealed.title, edition: sealed.edition, ordinal: sealed.ordinal,
        publishedAt: sealed.publishedAt?.toISOString().slice(0, 10) ?? null,
      },
    };
    const record = await createRecord(owner, tenant, {
      category: 'Mobile Combustion', activityType: 'on_road_diesel', reportingYear: 2025, reportingPeriod: 'annual',
      periodValue: 'Annual', activityValue: 3784.51, activityUnit: 'litres', calculation: before as never,
      status: ActivityRecordStatus.approved,
    });

    await loadTrReleases();

    const stored = await owner.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect(stored.calculation).toEqual(record.calculation);
    expect(stored.status).toBe(ActivityRecordStatus.approved);
    const snapshot = stored.calculation as unknown as CalculationResultV3;
    expect(snapshot.factorRelease.edition).toBe(TR);
    // Prisma stores a double in jsonb at 16 significant digits.
    expect(snapshot.kgCo2e).toBeCloseTo(now.kgCo2e, 9);
    // A recalculation would cite the erratum: the stored figure is stale in
    // its provenance alone, which is why an open record must be saved again.
    expect(compareSnapshots(stored.calculation, now)).toMatchObject({ stale: true });
  });
});
