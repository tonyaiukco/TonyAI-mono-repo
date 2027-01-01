import type { FactorPolicy } from './factor-policy';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { CalculationInputError, FactorLibraryConflictError, NoEmissionFactorError } from './errors';
import type { EmissionFactor, FactorRelease, UnitConversion } from '@tonyai/db';
import {
  ACTIVITY_UNITS,
  CATEGORIES,
  DIMENSION_BASE_UNIT,
  directCalorificBasisFor,
  factorActivityTypeFor,
  isAuthoritativeSnapshot,
  isCalculated,
  isProvenanceSnapshot,
  resolveFactorPath,
  scope2MethodFor,
  unitDimensionOf,
  type ActivityCalculationSnapshot,
  type CalculationResult,
  type CalculationResultV3,
  type FactorReleaseImport,
  type UncalculatedSnapshot,
} from '@tonyai/shared-types';
import { CalculationsService, FACTOR_CANDIDATE_CAP } from './calculations.service';
import sumRuleFixtures from './refrigerant-sum-rule.fixtures.json';
import { compareSnapshots } from './snapshot-staleness';
import type { ElectricityRecordParameters } from '@tonyai/shared-types';
import { EXPORTED_TO_GRID_KWH_INPUT, FACILITY_CONSUMPTION_KWH_INPUT, NETWORK_GAS_DENSITY_INPUT, NETWORK_GAS_METHANE_SHARE_INPUT, SELF_GENERATED_KWH_INPUT } from '@tonyai/shared-types';
import { CALLER_TEXT_QUOTE_MAX_LENGTH } from '../common/caller-text';
import { PrismaService } from '../prisma/prisma.service';
import {
  blockedUnitReason,
  canonicalUnit,
  isKnownUnit,
  normalize,
  UNIT_ALIAS_SPELLINGS,
} from './normalization';

/**
 * Assert the snapshot carries a real figure, and narrow to it.
 *
 * Deliberately an assertion rather than a cast: `as CalculationResult` would
 * compile against the uncalculated shape too, so a regression that silently
 * stopped calculating Electricity would keep every one of these specs green
 * while every `expect(...).toBeCloseTo` compared `undefined` to a number.
 */
function expectCalculated(
  snapshot: ActivityCalculationSnapshot,
): CalculationResult {
  expect(isCalculated(snapshot)).toBe(true);
  return snapshot as CalculationResult;
}

// Local Prisma mock: a fake factor library behind the two queries the service
// makes. No DB. `findMany` applies the service's `where` the way SQL would —
// exact equality per column, the release status by its IN list — so a spec
// can show that a row of another year, geography, gas or status — or of an
// unsealed release (LP4-02) — is never a candidate, not merely that the
// resolver would discard it.
type FactorRow = EmissionFactor & { release: FactorRelease };
type ConversionRow = UnitConversion & { release: FactorRelease };

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    if (key === 'release') {
      const release = row.release as FactorRelease;
      const asked = wanted as { status: { in: string[] }; sealedAt?: { not: null } };
      if (asked.sealedAt && release.sealedAt === null) return false;
      return asked.status.in.includes(release.status);
    }
    return row[key] === wanted;
  });
}

function createFactorPrismaMock() {
  const library = {
    factors: [] as FactorRow[],
    conversions: [] as ConversionRow[],
    parameters: [] as Array<Record<string, unknown> & { releaseId: string }>,
  };
  return {
    library,
    // The batch form the engine reads both in: one snapshot (`factor-lookup.ts`).
    $transaction: vi.fn(async (reads: Promise<unknown>[], _options?: unknown) => Promise.all(reads)),
    emissionFactor: {
      findMany: vi.fn(async (args: { where: Record<string, unknown>; take?: number }) =>
        library.factors.filter((f) => matchesWhere(f, args.where)).slice(0, args.take),
      ),
    },
    unitConversion: {
      findMany: vi.fn(async (args: { where: Record<string, unknown>; take?: number }) =>
        library.conversions.filter((c) => matchesWhere(c, args.where)).slice(0, args.take),
      ),
    },
    factorParameter: {
      findMany: vi.fn(async (args: { where: { releaseId: string } }) =>
        library.parameters.filter((p) => p.releaseId === args.where.releaseId),
      ),
    },
  };
}
type FactorPrismaMock = ReturnType<typeof createFactorPrismaMock>;

/** Load exactly these factors (none for null) into the fake library. */
function useFactor(prisma: FactorPrismaMock, ...factors: (FactorRow | null)[]) {
  prisma.library.factors = factors.filter((f): f is FactorRow => f !== null);
}

let seq = 0;
function makeRelease(overrides: Partial<FactorRelease> = {}): FactorRelease {
  seq += 1;
  return {
    id: `release-${seq}`,
    publisher: 'TonyAI prototype',
    title: 'Prototype demo emission factors',
    edition: '2024.1',
    ordinal: 202401,
    status: 'placeholder',
    sourceUrl: null,
    licence: null,
    publishedAt: null,
    gwpSet: null,
    reviewedBy: null,
    reviewedAt: null,
    notes: null,
    withdrawnAt: null,
    withdrawnBy: null,
    withdrawalReason: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    sealedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as FactorRelease;
}

function makeFactor(overrides: Partial<FactorRow> = {}): FactorRow {
  seq += 1;
  const now = new Date('2026-01-01T00:00:00.000Z');
  const category = overrides.category ?? 'Electricity';
  const normalizedUnit = overrides.normalizedUnit ?? 'kWh';
  const reportingYear = overrides.reportingYear ?? 2024;
  const release = overrides.release ?? makeRelease();
  return {
    id: `factor-${seq}`,
    category,
    activityType: factorActivityTypeFor(category, null),
    gas: 'CO2e',
    gasCoverage: 'all_ghg',
    geographyCode: 'TR',
    reportingYear,
    dataYear: reportingYear,
    scope: 2,
    scope2Method: scope2MethodFor(category),
    calorificBasis: directCalorificBasisFor(category, normalizedUnit),
    factorValue: 0.44,
    factorUnit: 'kgCO2e/kWh',
    normalizedUnit,
    methodology: 'location-based',
    source: 'calculation_logic.md §3',
    version: release.edition,
    createdAt: now,
    updatedAt: now,
    ...overrides,
    releaseId: release.id,
    release,
  } as FactorRow;
}

function makeConversion(overrides: Partial<ConversionRow> = {}): ConversionRow {
  seq += 1;
  const release = overrides.release ?? makeRelease();
  return {
    id: `conversion-${seq}`,
    category: 'Natural Gas',
    activityType: 'natural_gas',
    geographyCode: 'TR',
    reportingYear: 2024,
    dataYear: 2024,
    fromUnit: 'cubic_metres',
    toUnit: 'kWh',
    multiplier: 11.36,
    calorificBasis: 'gross',
    referenceConditions: null,
    basis: 'calculation_logic.md §2.1 prototype assumption, NOT a sourced factor.',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
    releaseId: release.id,
    release,
  } as ConversionRow;
}

const ALLOW_PLACEHOLDERS = Object.freeze({ allowPlaceholders: true });

/** A category for `normalize` calls that apply no conversion — it only
 *  matters when a sourced conversion is passed. */
const ANY_CATEGORY = 'Electricity';

describe('normalize (calculation_logic.md §2)', () => {
  it('passes a refrigerant mass (kg) through unchanged (LP3-03)', () => {
    // A refrigerant factor is quoted per kg of gas; any multiplier here would
    // scale every leakage figure by it.
    expect(normalize(5, 'kg', ANY_CATEGORY, null)).toEqual({
      normalizedValue: 5,
      normalizedUnit: 'kg',
      conversionApplied: false,
    });
  });

  it("normalises every calculable vocabulary unit to its family's base unit — never to the legacy target (LP3-03)", () => {
    // Before LP3-03 this pinned each unit's legacy `target`, so metered m³
    // became kWh in code. A unit now reaches only its own family's base unit
    // (`DIMENSION_BASE_UNIT`) by definition; anything further is a sourced
    // conversion row.
    for (const unit of ACTIVITY_UNITS) {
      if (unit.blocked) continue;
      const base = DIMENSION_BASE_UNIT[unitDimensionOf(unit.value)!];
      expect(normalize(1, unit.value, ANY_CATEGORY, null).normalizedUnit, unit.value).toBe(base);
    }
  });

  it('passes through the electricity base unit (kWh) with no conversion', () => {
    expect(normalize(1000, 'kWh', ANY_CATEGORY, null)).toEqual({
      normalizedValue: 1000,
      normalizedUnit: 'kWh',
      conversionApplied: false,
    });
  });

  it('converts electricity MWh -> kWh (×1000)', () => {
    const r = normalize(5, 'mwh', ANY_CATEGORY, null);
    expect(r.normalizedValue).toBe(5000);
    expect(r.normalizedUnit).toBe('kWh');
    expect(r.conversionApplied).toBe(true);
  });

  it('keeps metered m³ as m³ — the m³ → kWh step is a sourced conversion row, never code (K4)', () => {
    // Until LP3-03 every cubic metre became kWh at 11.36, a water meter's
    // included. Without a conversion the reading stays the volume it is.
    for (const category of ['Natural Gas', 'Water']) {
      expect(normalize(100, 'cubic_metres', category, null)).toEqual({
        normalizedValue: 100,
        normalizedUnit: 'cubic_metres',
        conversionApplied: false,
      });
    }
  });

  it('applies the sourced conversion the resolver chose, and records it', () => {
    const conversion = { category: 'Natural Gas', fromUnit: 'cubic_metres', toUnit: 'kWh', multiplier: 11.36, basis: 'the basis' };
    expect(normalize(100, 'cubic_metres', 'Natural Gas', conversion)).toEqual({
      normalizedValue: 1136,
      normalizedUnit: 'kWh',
      conversionApplied: true,
      conversionFactor: 11.36,
      conversionBasis: 'the basis',
    });
  });

  it("refuses a conversion of another category, or one that does not start at the unit's base", () => {
    const gas = { category: 'Natural Gas', fromUnit: 'cubic_metres', toUnit: 'kWh', multiplier: 11.36, basis: 'b' };
    // A Natural Gas calorific value can never price a Water reading.
    expect(() => normalize(100, 'cubic_metres', 'Water', gas)).toThrow(/Natural Gas conversion cannot price a Water record/);
    expect(() => normalize(100, 'kWh', 'Natural Gas', gas)).toThrow(/conversion from cubic_metres cannot follow/);
  });

  it('accepts the m³ alias for cubic_metres', () => {
    expect(normalize(100, 'm³', ANY_CATEGORY, null)).toMatchObject({ normalizedValue: 100, normalizedUnit: 'cubic_metres' });
  });

  it('accepts kWh written with a space — "kW h"', () => {
    // Regression: the alias was declared `'kw h'`, but the lookup only ever asks
    // for the whitespace-collapsed form (`kw_h`). The entry was unreachable, so
    // a user typing `kW h` had an ordinary spelling of kWh refused outright as
    // a unit the system does not understand.
    expect(isKnownUnit('kW h')).toBe(true);
    expect(normalize(1000, 'kW h', ANY_CATEGORY, null)).toEqual({
      normalizedValue: 1000,
      normalizedUnit: 'kWh',
      conversionApplied: false,
    });
  });

  it('resolves spacing and casing variants of kWh onto one canonical unit', () => {
    for (const spelling of ['kW h', 'KW  H', ' kWh ', 'kwh']) {
      expect(canonicalUnit(spelling)).toBe('kwh');
    }
  });

  it('accepts every alias spelling the table declares', () => {
    // The table is written in human spellings while the lookup is keyed by the
    // canonical form, so a spelling can survive declaration and still never
    // match — failing only when a real user types it. Assert the whole table
    // rather than the single entry that happened to be caught, which also
    // catches an alias pointing at a rule key that does not exist.
    const unreachable = Object.keys(UNIT_ALIAS_SPELLINGS).filter(
      (spelling) => !isKnownUnit(spelling),
    );
    expect(unreachable).toEqual([]);
  });

  it('resolves every alias spelling to the rule key it declares', () => {
    // Deriving the keys trades one silent failure for another: two spellings
    // that clean to the SAME key now overwrite each other, last declaration
    // wins, and TypeScript cannot see it (literal duplicate keys are an error;
    // `'uk gallon'` shadowing `uk_gallon` is not). Both stay *known*, so the
    // reachability check above passes. Only comparing each spelling against
    // the rule key it declared catches the shadowed one — and the damage is a
    // wrong figure, not a refusal: `'uk gallon': 'us_gallons'` silently prices
    // UK gallons 20% light.
    //
    // Scope, precisely: this catches a spelling SHADOWED by another, and the
    // check above catches a spelling that resolves nowhere. Neither can catch
    // a lone MIS-declared alias (`'sm³': 'cubic_metres'`), because both read
    // the same declaration they are checking — that needs the independent
    // oracle in the blocked-unit case below.
    const misresolved = Object.entries(UNIT_ALIAS_SPELLINGS).filter(
      ([spelling, ruleKey]) => canonicalUnit(spelling) !== ruleKey,
    );
    expect(misresolved).toEqual([]);
  });

  it('resolves each alias spelled with spaces, as a user would type it', () => {
    // The whole bug was a spelling written with a space never reaching the
    // lookup, yet nearly every declared key is already underscored — so the
    // checks above would still pass if `cleanUnitToken` DELETED whitespace
    // instead of collapsing it to `_`, and `standard cubic metres` would break
    // with the suite green. Retyping each key the human way exercises the
    // cleaning step itself rather than the table.
    const broken = Object.entries(UNIT_ALIAS_SPELLINGS).filter(
      ([spelling, ruleKey]) =>
        canonicalUnit(spelling.replace(/_/g, ' ')) !== ruleKey,
    );
    expect(broken).toEqual([]);
  });

  // An INDEPENDENT oracle: this list is written out by hand, not derived from
  // UNIT_ALIAS_SPELLINGS, which is the entire point. The table-driven checks
  // above compare the table against itself, so re-pointing a single blocked
  // spelling (`'sm³': 'cubic_metres'`) satisfies both while handing Sm³ the
  // ×11.36 natural-gas multiplier — 1000 Sm³ booked as 11,360 kWh. Sm³ stays
  // its own unit, priced only through a sourced row (LP4-02 D5), and Nm³ is
  // refused BY NAME because this repo holds no sourced value for it. A
  // fabricated figure in an emissions inventory is the failure this product
  // cannot have, so every spelling of both is pinned.
  it.each(['Sm3', 'sm3', 'sm³', 'SM³', 'scm', 'standard_cubic_metre', 'standard_cubic_metres', 'standard cubic metres'])(
    'keeps %s in Sm³: an identity, never the m³ rule (LP4-02 D5)',
    (spelling) => {
      expect(isKnownUnit(spelling)).toBe(true);
      expect(blockedUnitReason(spelling)).toBeNull();
      expect(normalize(1000, spelling, ANY_CATEGORY, null)).toMatchObject({
        normalizedValue: 1000,
        normalizedUnit: 'standard_cubic_metres',
        conversionApplied: false,
      });
    },
  );

  it.each(['Nm3', 'nm3', 'nm³', 'normal_cubic_metre', 'normal_cubic_metres', 'normal cubic metres'])(
    'refuses %s rather than converting it',
    (spelling) => {
      expect(isKnownUnit(spelling)).toBe(true);
      expect(blockedUnitReason(spelling)).not.toBeNull();
      expect(() => normalize(1000, spelling, ANY_CATEGORY, null)).toThrow(/sourced calorific value/i);
    },
  );

  it('uses the exact definitional constants, not rounded ones (LP3-03)', () => {
    // The UK statutory therm as an exact quotient — 29.30711 to seven figures.
    expect(normalize(1, 'therms', ANY_CATEGORY, null)).toMatchObject({ normalizedUnit: 'kWh', conversionFactor: 105_505_585.257348 / 3_600_000 });
    expect(normalize(1, 'therms', ANY_CATEGORY, null).conversionFactor).toBeCloseTo(29.30711, 5);
    // Cites the instrument that defines it (the Weights and Measures Act 1985
    // does not), and the exact result — the text is frozen into snapshots.
    expect(normalize(1, 'therms', ANY_CATEGORY, null).conversionBasis).toBe(
      'definitional — 1 therm = 105.505585257348 MJ (UK: Units of Measurement Regulations 1995, SI 1995/1804, Schedule) ÷ 3.6 MJ/kWh = 29.30710701593 kWh (exact)',
    );
    expect(normalize(1, 'us_gallons', ANY_CATEGORY, null)).toMatchObject({ normalizedUnit: 'litres', conversionFactor: 3.785411784 });
    expect(normalize(1, 'uk_gallons', ANY_CATEGORY, null)).toMatchObject({ normalizedUnit: 'litres', conversionFactor: 4.54609 });
    expect(normalize(3.6, 'gj', ANY_CATEGORY, null).normalizedValue).toBeCloseTo(1000, 9);
  });

  it('turns tonnes into kg (×1000) — a factor is quoted per kg (LP3-03)', () => {
    expect(normalize(12, 'tonnes', ANY_CATEGORY, null)).toMatchObject({
      normalizedValue: 12000,
      normalizedUnit: 'kg',
      conversionApplied: true,
      conversionFactor: 1000,
    });
  });

  it('converts liquid fuel uk_gallons -> litres (×4.54609)', () => {
    const r = normalize(10, 'uk_gallons', ANY_CATEGORY, null);
    expect(r.normalizedValue).toBeCloseTo(45.4609, 9);
    expect(r.normalizedUnit).toBe('litres');
    expect(r.conversionApplied).toBe(true);
  });

  it('throws for an unsupported unit', () => {
    expect(() => normalize(1, 'bananas', ANY_CATEGORY, null)).toThrow(/Unsupported unit/);
  });

  it('normalises Sm³ to itself, never through the m³ rule (LP4-02 D5)', () => {
    expect(normalize(100, 'Sm3', ANY_CATEGORY, null)).toMatchObject({
      normalizedValue: 100,
      normalizedUnit: 'standard_cubic_metres',
      conversionApplied: false,
    });
  });

  it('knows Nm³ but refuses to convert it', () => {
    // Recognised, so the DTO accepts it and the refusal can explain itself —
    // "unsupported unit" would send the user looking for a spelling mistake.
    expect(isKnownUnit('Nm³')).toBe(true);
    expect(() => normalize(1, 'Nm³', ANY_CATEGORY, null)).toThrow(/sourced calorific value/i);
  });
});

describe('CalculationsService.compute', () => {
  let prisma: FactorPrismaMock;
  let service: CalculationsService;

  beforeEach(() => {
    prisma = createFactorPrismaMock();
    service = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS);
  });

  it('known input -> known output: 45000 kWh electricity TR 2024 = 19.8 tCO2e', async () => {
    useFactor(prisma, 
      makeFactor({ geographyCode: 'TR', factorValue: 0.44, reportingYear: 2024 }),
    );

    const result = expectCalculated(await service.compute({
      category: 'Electricity',
      geographyCode: 'TR',
      reportingYear: 2024,
      value: 45000,
      unit: 'kWh',
    }));

    expect(result.kgCo2e).toBeCloseTo(19800, 6);
    expect(result.tCo2e).toBeCloseTo(19.8, 6);
    expect(result.normalizedValue).toBe(45000);
    expect(result.conversionApplied).toBe(false);
  });

  // `security-rls` re-review of LP4-02 B2: a finite input can overflow —
  // 1e308 MWh is Infinity kWh — and a stored Infinity is JSON `null`, a
  // figure that silently reads as uncalculated. Refused, as a non-finite
  // input already is.
  it('refuses an input whose figure overflows a double', async () => {
    useFactor(prisma, makeFactor({ geographyCode: 'TR', factorValue: 0.44, reportingYear: 2024 }));
    await expect(
      service.compute({ category: 'Electricity', geographyCode: 'TR', reportingYear: 2024, value: 1e308, unit: 'MWh' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.compute({ category: 'Electricity', geographyCode: 'TR', reportingYear: 2024, value: 1e306, unit: 'kWh' }),
    ).resolves.toMatchObject({ kgCo2e: 0.44e306 });
  });

  it('doc worked example: 5 MWh electricity TR = 2.20 tCO2e (normalizes MWh->kWh)', async () => {
    useFactor(prisma, 
      makeFactor({ geographyCode: 'TR', factorValue: 0.44 }),
    );

    const result = expectCalculated(await service.compute({
      category: 'Electricity',
      geographyCode: 'TR',
      reportingYear: 2024,
      value: 5,
      unit: 'mwh',
    }));

    expect(result.normalizedValue).toBe(5000);
    expect(result.kgCo2e).toBeCloseTo(2200, 6);
    expect(result.tCo2e).toBeCloseTo(2.2, 6);
    expect(result.conversionApplied).toBe(true);
  });

  it('returns the factor snapshot for traceability', async () => {
    const factor = makeFactor({
      id: 'factor-snap',
      factorValue: 0.44,
      factorUnit: 'kgCO2e/kWh',
      methodology: 'location-based',
      source: 'DEFRA demo',
      version: '2024.1',
    });
    useFactor(prisma, factor);

    const result = expectCalculated(await service.compute({
      category: 'Electricity',
      geographyCode: 'TR',
      reportingYear: 2024,
      value: 100,
      unit: 'kWh',
    }));

    expect(result.factorId).toBe('factor-snap');
    expect(result.factorValue).toBe(0.44);
    expect(result.factorUnit).toBe('kgCO2e/kWh');
    expect(result.methodology).toBe('location-based');
    expect(result.version).toBe('2024.1');
    expect(result.geographyCode).toBe('TR');
    expect(result.scope).toBe(2);
  });

  it('factor versioning: resolves the requested year (2023 factor differs from 2024)', async () => {
    // The library holds both years; the 2023 lookup must see only 2023's.
    useFactor(
      prisma,
      makeFactor({ reportingYear: 2023, factorValue: 0.2123, geographyCode: 'UK', release: makeRelease({ edition: '2023.1', ordinal: 202301 }) }),
      makeFactor({ reportingYear: 2024, factorValue: 0.4, geographyCode: 'UK', release: makeRelease({ edition: '2024.1', ordinal: 202401 }) }),
    );

    const result = expectCalculated(await service.compute({
      category: 'Electricity',
      geographyCode: 'UK',
      reportingYear: 2023,
      value: 1000,
      unit: 'kWh',
    }));

    // The lookup is exact on every key, in SQL: category, activity type,
    // geography, year, the CO2e row of the category's own Scope 2 method, and
    // a live release — never a "latest version" ordering.
    expect(prisma.emissionFactor.findMany).toHaveBeenCalledWith({
      where: {
        category: 'Electricity',
        activityType: 'grid_electricity',
        geographyCode: 'UK',
        reportingYear: 2023,
        release: { status: { in: ['authoritative', 'placeholder', 'fixture'] }, sealedAt: { not: null } },
        gas: 'CO2e',
        scope2Method: 'location',
      },
      include: { release: true },
      orderBy: { id: 'asc' },
      take: FACTOR_CANDIDATE_CAP + 1,
    });
    expect(result.factorValue).toBe(0.2123);
    expect(result.version).toBe('2023.1');
    expect(result.kgCo2e).toBeCloseTo(212.3, 6);
  });

  it('natural gas m³ -> kWh through the sourced conversion row, then applies the Scope 1 factor', async () => {
    useFactor(prisma,
      makeFactor({
        category: 'Natural Gas',
        scope: 1,
        factorValue: 0.1829,
        geographyCode: 'UK',
      }),
    );
    prisma.library.conversions = [makeConversion({ geographyCode: 'UK' })];

    const result = expectCalculated(await service.compute({
      category: 'Natural Gas',
      geographyCode: 'UK',
      reportingYear: 2024,
      value: 100,
      unit: 'cubic_metres',
    }));

    // 100 m³ × 11.36 = 1136 kWh ; × 0.1829 = 207.7744 kgCO2e
    expect(result.normalizedValue).toBeCloseTo(1136, 6);
    expect(result.kgCo2e).toBeCloseTo(207.7744, 4);
    expect(result.scope).toBe(1);
    // The v2 snapshot names the conversion row and its release.
    const v2 = result as CalculationResultV3;
    expect(v2.conversion).toMatchObject({ fromUnit: 'cubic_metres', toUnit: 'kWh', multiplier: 11.36, calorificBasis: 'gross' });
    expect(v2.conversion?.release.status).toBe('placeholder');
    expect(v2.calorificBasis).toBe('gross');
  });

  it("never applies another country's or another year's conversion", async () => {
    // Only the exact (category, activity, geography, year) conversion is a
    // candidate: a loose match would price a TR bill at the UK's calorific
    // value. A UK 2024 factor with a TR conversion and a UK 2023 one is a
    // factor with no conversion.
    useFactor(prisma, makeFactor({ category: 'Natural Gas', scope: 1, geographyCode: 'UK' }));
    prisma.library.conversions = [
      makeConversion({ geographyCode: 'TR' }),
      makeConversion({ geographyCode: 'UK', reportingYear: 2023, dataYear: 2023 }),
    ];
    await expect(
      service.compute({ category: 'Natural Gas', geographyCode: 'UK', reportingYear: 2024, value: 100, unit: 'cubic_metres' }),
    ).rejects.toMatchObject({ code: 'no_conversion' });
  });

  it('prices nothing for Sm³ with no sourced row: a refusal naming the gap, never a number (LP4-02 D5)', async () => {
    // Sm³ and m³ are different physical quantities. Sm³ now reaches the factor
    // lookup, where only a sourced row can price it.
    await expect(
      service.compute({
        category: 'Natural Gas',
        geographyCode: 'UK',
        reportingYear: 2026,
        value: 100,
        unit: 'Sm3',
      }),
    ).rejects.toMatchObject({ code: 'no_factor' });
  });

  it('records WHICH conversion was applied, not just that one was', async () => {
    // `conversionApplied` is a boolean; an auditor asking what multiplier was
    // used had to divide normalizedValue by the input to find out.
    useFactor(prisma,
      makeFactor({
        category: 'Natural Gas',
        normalizedUnit: 'kWh',
        factorValue: 0.1829,
        scope: 1,
        geographyCode: 'UK',
        reportingYear: 2026,
      }),
    );
    prisma.library.conversions = [makeConversion({ geographyCode: 'UK', reportingYear: 2026, dataYear: 2026 })];

    const result = expectCalculated(await service.compute({
      category: 'Natural Gas',
      geographyCode: 'UK',
      reportingYear: 2026,
      value: 100,
      unit: 'cubic_metres',
    }));

    expect(result.conversionApplied).toBe(true);
    expect(result.conversionFactor).toBe(11.36);
    expect(result.conversionBasis).toMatch(/NOT a sourced factor/i);
  });

  it('leaves the conversion fields off when nothing was converted', async () => {
    useFactor(prisma,
      makeFactor({ normalizedUnit: 'kWh', geographyCode: 'UK', reportingYear: 2026 }),
    );

    const result = expectCalculated(await service.compute({
      category: 'Electricity',
      geographyCode: 'UK',
      reportingYear: 2026,
      value: 10,
      unit: 'kWh',
    }));

    expect(result.conversionApplied).toBe(false);
    expect(result.conversionFactor).toBeUndefined();
    expect(result.conversionBasis).toBeUndefined();
  });

  it('rejects a unit that is wrong for the category but right for the family', async () => {
    // The pre-existing guard only compares unit FAMILIES, so `therms` on
    // Electricity normalised to kWh, matched the factor and produced a
    // plausible number with no error at all.
    await expect(
      service.compute({
        category: 'Electricity',
        geographyCode: 'UK',
        reportingYear: 2026,
        value: 100,
        unit: 'therms',
      }),
    ).rejects.toThrow(/not valid for "Electricity"/);
    expect(prisma.emissionFactor.findMany).not.toHaveBeenCalled();
  });

  it('refuses with no_factor (422) when no factor exists for the key', async () => {
    useFactor(prisma, null);

    await expect(
      service.compute({
        category: 'Electricity',
        geographyCode: 'ZZ',
        reportingYear: 2024,
        value: 1,
        unit: 'kWh',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    // The CLASS the bulk importer tells a coverage miss from an access
    // problem by — never the words "emission factor".
    await expect(
      service.compute({
        category: 'Electricity',
        geographyCode: 'ZZ',
        reportingYear: 2024,
        value: 1,
        unit: 'kWh',
      }),
    ).rejects.toBeInstanceOf(NoEmissionFactorError);
  });

  it('reads factors and conversions in one REPEATABLE READ snapshot — an erratum between two reads would mix libraries (Codex F2)', async () => {
    useFactor(prisma, makeFactor({ geographyCode: 'UK', reportingYear: 2024 }));
    await service.compute({ category: 'Electricity', geographyCode: 'UK', reportingYear: 2024, value: 1, unit: 'kWh' });
    expect(prisma.$transaction).toHaveBeenCalledWith([expect.anything(), expect.anything()], { isolationLevel: 'RepeatableRead' });
    // Both reads go through that one call — none apart from it.
    expect(prisma.emissionFactor.findMany).toHaveBeenCalledTimes(prisma.$transaction.mock.calls.length);
    expect(prisma.unitConversion.findMany).toHaveBeenCalledTimes(prisma.$transaction.mock.calls.length);
  });

  it('never prices from an unsealed release (LP4-02): its factor and its conversion are not candidates', async () => {
    const unsealed = makeRelease({ sealedAt: null });
    useFactor(prisma, makeFactor({ geographyCode: 'UK', reportingYear: 2024, release: unsealed }));
    await expect(
      service.compute({ category: 'Electricity', geographyCode: 'UK', reportingYear: 2024, value: 1, unit: 'kWh' }),
    ).rejects.toBeInstanceOf(NoEmissionFactorError);
    // Asked of the database, not only discarded here.
    for (const query of [prisma.emissionFactor.findMany, prisma.unitConversion.findMany]) {
      for (const [args] of query.mock.calls) expect(args.where.release).toMatchObject({ sealedAt: { not: null } });
    }
  });

  /**
   * The refusal names the two values it could not find, and `compute` is a
   * public method. `CalculationInputDto` now bounds the preview endpoint to the
   * two vocabularies, but it is not the only caller: `ActivityRecordsService`
   * passes a geography read from a subsidiary or location row, and
   * `geographyOptions` in @tonyai/shared-types explicitly anticipates "a code
   * that reached the database by some other route". The DTO bounds the door;
   * these two bound the sentence.
   */
  it('quotes the category and geography it could not find, rather than echoing them', async () => {
    useFactor(prisma, null);

    const message = await service
      .compute({
        category: 'E'.repeat(200),
        geographyCode: 'Z'.repeat(200),
        reportingYear: 2024,
        value: 1,
        unit: 'kWh',
      })
      .then(
        () => 'it resolved, which would itself be the bug',
        (error: Error) => error.message,
      );

    expect(message).toContain(
      `category "${'E'.repeat(CALLER_TEXT_QUOTE_MAX_LENGTH)}…"`,
    );
    expect(message).toContain(
      `geography "${'Z'.repeat(CALLER_TEXT_QUOTE_MAX_LENGTH)}…"`,
    );
    // 400 characters in, well under 200 out: the sentence can no longer be
    // multiplied by the length of what it is asked to name.
    expect(message.length).toBeLessThan(200);
  });

  it('names the characters that disguise a value in that sentence', async () => {
    useFactor(prisma, null);

    // Built from code points rather than written literally: a literal would be
    // a real invisible character sitting in this file. U+202E is the
    // right-to-left override, U+200B the zero-width space. Neither survives
    // into the sentence, and neither vanishes from it either — a refusal that
    // cannot show a character says which one it was.
    const override = String.fromCharCode(0x202e);
    const zeroWidth = String.fromCharCode(0x200b);

    const message = await service
      .compute({
        category: `Electricity${override}`,
        geographyCode: `U${zeroWidth}K`,
        reportingYear: 2024,
        value: 1,
        unit: 'kWh',
      })
      .then(
        () => 'it resolved, which would itself be the bug',
        (error: Error) => error.message,
      );

    expect(message).toContain('category "Electricity<U+202E>"');
    expect(message).toContain('geography "U<U+200B>K"');
    expect(message).not.toContain(override);
    expect(message).not.toContain(zeroWidth);
  });

  describe('a category with no factor at all (WP17 — Water)', () => {
    it('records the entry instead of refusing, and says why in the snapshot', async () => {
      useFactor(prisma, null);

      const result = await service.compute({
        category: 'Water',
        geographyCode: 'TR',
        reportingYear: 2026,
        value: 100,
        unit: 'cubic_metres',
      });

      expect(isCalculated(result)).toBe(false);
      const uncalculated = result as UncalculatedSnapshot;
      expect(uncalculated.reasonCode).toBe('no_emission_factor');
      expect(uncalculated.reason).toMatch(/no emission factor/i);
      // Scope still comes from the canonical map, so the record files itself
      // under Scope 3 rather than defaulting to 0.
      expect(uncalculated.scope).toBe(3);
      expect(uncalculated.inputValue).toBe(100);
      expect(uncalculated.inputUnit).toBe('cubic_metres');
    });

    it('does NOT normalise — 100 m³ of water must not become 1,136 kWh', async () => {
      useFactor(prisma, null);

      const result = (await service.compute({
        category: 'Water',
        geographyCode: 'TR',
        reportingYear: 2026,
        value: 100,
        unit: 'cubic_metres',
      })) as UncalculatedSnapshot & { normalizedValue?: number };

      // The guard that mattered before LP3-03, when normalize() converted any
      // cubic_metres at the NATURAL GAS calorific value (×11.36): the
      // factorless snapshot freezes the reading exactly as entered.
      expect(result.normalizedValue).toBeUndefined();
      expect('normalizedUnit' in result).toBe(false);
      // And normalize() itself no longer turns water into kWh (T8 flip).
      expect(normalize(100, 'cubic_metres', 'Water', null)).toMatchObject({
        normalizedValue: 100,
        normalizedUnit: 'cubic_metres',
      });
    });

    it('carries no figure and no factor, so nothing can read it as zero', async () => {
      useFactor(prisma, null);

      const result = (await service.compute({
        category: 'Water',
        geographyCode: 'UK',
        reportingYear: 2026,
        value: 42,
        unit: 'cubic_metres',
      })) as UncalculatedSnapshot & { tCo2e?: number; factorId?: string };

      expect(result.tCo2e).toBeUndefined();
      expect(result.factorId).toBeUndefined();
      // Every consumer sums with a finite check, so an absent figure drops out
      // of totals rather than deflating them.
      expect(Number.isFinite(result.tCo2e)).toBe(false);
    });

    it('the exception stops firing the moment a factor resolves — a water factor per m³ now applies (T8 flip)', async () => {
      // The safe seeding: a water factor is quoted per cubic metre. Before
      // LP3-03 it could not be applied — normalize() turned every cubic metre
      // into "kWh" at the natural-gas calorific value and the unit guard
      // refused it. With the category-aware engine the reading stays in m³ and
      // the factor prices it; the allow-list is a permission, not an
      // assertion.
      useFactor(prisma,
        makeFactor({
          category: 'Water',
          scope: 3,
          factorValue: 0.149,
          factorUnit: 'kgCO2e/m3',
          normalizedUnit: 'cubic_metres',
          geographyCode: 'UK',
          reportingYear: 2026,
        }),
      );

      const result = expectCalculated(await service.compute({
        category: 'Water',
        geographyCode: 'UK',
        reportingYear: 2026,
        value: 100,
        unit: 'cubic_metres',
      }));

      expect(result.normalizedUnit).toBe('cubic_metres');
      expect(result.normalizedValue).toBe(100);
      expect(result.kgCo2e).toBeCloseTo(14.9, 9);
    });

    it('a water factor quoted per kWh is no path for a reading in m³ — refused, never converted at the gas calorific value', async () => {
      useFactor(prisma,
        makeFactor({
          category: 'Water',
          scope: 3,
          factorValue: 0.149,
          normalizedUnit: 'kWh',
          geographyCode: 'UK',
          reportingYear: 2026,
        }),
      );

      // Not the factorless snapshot either: a factor exists, so the gap is a
      // missing conversion row, which is a coverage refusal (422) to fix, not a category without
      // a methodology.
      await expect(
        service.compute({
          category: 'Water',
          geographyCode: 'UK',
          reportingYear: 2026,
          value: 100,
          unit: 'cubic_metres',
        }),
      ).rejects.toMatchObject({ code: 'no_conversion' });
    });

    it('a missing ELECTRICITY factor still refuses — the exception is one named category', async () => {
      useFactor(prisma, null);

      // Electricity is invoice-tracked too, so a rule keyed on "invoice-tracked
      // and unresolved" would have silently accepted this with no figure. The
      // core of the inventory must fail loudly instead.
      await expect(
        service.compute({
          category: 'Electricity',
          geographyCode: 'ZZ',
          reportingYear: 2026,
          value: 1000,
          unit: 'kWh',
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });

  it('throws BadRequest for an unsupported unit before any DB lookup', async () => {
    await expect(
      service.compute({
        category: 'Electricity',
        geographyCode: 'TR',
        reportingYear: 2024,
        value: 1,
        unit: 'bananas',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.emissionFactor.findMany).not.toHaveBeenCalled();
  });

  it('refuses a unit the category does not have before any factor is looked up', async () => {
    // (Once "the normalised unit mismatches the factor unit"; since LP3-03 a
    // factor in another family is simply no path, and kWh on Fuel is refused
    // first as `unit_not_for_category`.)
    useFactor(prisma, 
      makeFactor({ category: 'Fuel', normalizedUnit: 'litres', factorValue: 2.6841, scope: 1 }),
    );

    await expect(
      service.compute({
        category: 'Fuel',
        geographyCode: 'UK',
        reportingYear: 2024,
        value: 100,
        unit: 'kWh',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('a refusal quotes the unit, never the whole of it', () => {
    // Built from code points, never typed: escape sequences typed into this
    // repo have arrived in files as the literal, invisible character.
    const char = (code: number) => String.fromCharCode(code);

    it('an unknown unit', async () => {
      await expect(
        service.compute({
          category: 'Electricity',
          geographyCode: 'TR',
          reportingYear: 2024,
          value: 1,
          unit: `bananas${char(0x202e)}${'x'.repeat(100)}`,
        }),
      ).rejects.toThrow(
        `Unsupported unit "bananas<U+202E>${'x'.repeat(32)}…"`,
      );

      // The caller's OWN spelling, not the canonicalised key: quoting
      // `canonicalUnit(input.unit)` would tell a user about a token they never
      // typed, and nothing else here has a capital letter or a space in it.
      await expect(
        service.compute({
          category: 'Electricity',
          geographyCode: 'TR',
          reportingYear: 2024,
          value: 1,
          unit: 'Banana Units',
        }),
      ).rejects.toThrow('Unsupported unit "Banana Units"');
    });

    it('a known unit padded out, which reaches the category refusal', async () => {
      // `canonicalUnit` collapses whitespace, so this is `cubic_metres` to the
      // vocabulary check, and a bulk import repeats the sentence it gets.
      await expect(
        service.compute({
          category: 'Electricity',
          geographyCode: 'UK',
          reportingYear: 2026,
          value: 1,
          unit: `cubic${' '.repeat(30_000)}metres`,
        }),
      ).rejects.toThrow(
        `Unit "cubic${' '.repeat(35)}…" is not valid for "Electricity". Accepted: kWh, MWh.`,
      );
    });

    // A factor refusal names the unit as the library sees it — the
    // vocabulary's spelling (`storedUnit`), never the caller's — so a disguised
    // or padded spelling cannot reach that sentence at all. A Water factor per
    // kWh against a reading in m³ is the refusal that names a unit
    // (`no_conversion`).
    const kwhWaterFactor = () =>
      makeFactor({
        category: 'Water',
        scope: 3,
        factorValue: 0.149,
        normalizedUnit: 'kWh',
        geographyCode: 'UK',
        reportingYear: 2026,
      });

    it('a known unit carrying characters that disguise it, in the factor refusal', async () => {
      useFactor(prisma, kwhWaterFactor());

      // U+FEFF and a tab are whitespace to `canonicalUnit`: still cubic metres.
      const refusal = await service
        .compute({
          category: 'Water',
          geographyCode: 'UK',
          reportingYear: 2026,
          value: 100,
          unit: `cubic${char(0xfeff)}${char(0x09)}metres`,
        })
        .then(() => null, (e: unknown) => e as NoEmissionFactorError);
      expect(refusal).toBeInstanceOf(NoEmissionFactorError);
      if (!refusal) return;
      expect(refusal.message).toContain('no sourced conversion from "cubic_metres"');
      expect(refusal.message).not.toMatch(/[\uFEFF\t]/);
    });

    it('a known unit padded out, in the factor refusal', async () => {
      // The other half of the same sentence: reachable at any length through
      // the preview DTO, which has no cap.
      useFactor(prisma, kwhWaterFactor());

      const refusal = await service
        .compute({
          category: 'Water',
          geographyCode: 'UK',
          reportingYear: 2026,
          value: 100,
          unit: `cubic${' '.repeat(30_000)}metres`,
        })
        .then(() => null, (e: unknown) => e as NoEmissionFactorError);
      expect(refusal).toBeInstanceOf(NoEmissionFactorError);
      if (!refusal) return;
      expect(refusal.message).toContain('no sourced conversion from "cubic_metres"');
      expect(refusal.message.length).toBeLessThan(400);
    });
  });
});

describe('CalculationsService.listFactors', () => {
  let prisma: FactorPrismaMock;
  let service: CalculationsService;

  beforeEach(() => {
    prisma = createFactorPrismaMock();
    service = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS);
  });

  it('passes optional filters through to Prisma and maps to detail DTOs with their release', async () => {
    const release = makeRelease({ status: 'authoritative', edition: '2026.1', ordinal: 202601 });
    // Every dimension off its default, so a mapping that dropped one fails.
    prisma.emissionFactor.findMany.mockResolvedValue([
      makeFactor({ id: 'f1', release, gas: 'CO2', gasCoverage: null, scope2Method: 'market', calorificBasis: 'net', dataYear: 2023 }),
    ]);

    const result = await service.listFactors({ category: 'Electricity', geographyCode: 'TR', year: 2024 });

    expect(prisma.emissionFactor.findMany).toHaveBeenCalledWith({
      where: { category: 'Electricity', geographyCode: 'TR', reportingYear: 2024, release: { status: 'authoritative', sealedAt: { not: null } } },
      include: {
        release: {
          select: {
            id: true, publisher: true, title: true, edition: true, ordinal: true, status: true,
            sourceUrl: true, licence: true, publishedAt: true, gwpSet: true,
          },
        },
      },
      // By release ordinal, never by the `version` label.
      orderBy: [
        { category: 'asc' },
        { activityType: 'asc' },
        { geographyCode: 'asc' },
        { reportingYear: 'desc' },
        { release: { publisher: 'asc' } },
        { release: { ordinal: 'desc' } },
        { gas: 'asc' },
        { scope2Method: 'asc' },
        { calorificBasis: 'asc' },
        { normalizedUnit: 'asc' },
      ],
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'f1',
      activityType: 'grid_electricity',
      gas: 'CO2',
      gasCoverage: null,
      scope2Method: 'market',
      calorificBasis: 'net',
      dataYear: 2023,
      release: { id: release.id, status: 'authoritative', edition: '2026.1', ordinal: 202601 },
    });
    expect(typeof result[0].createdAt).toBe('string');
    // A release's people and notes stay off the wire.
    expect(result[0].release).not.toHaveProperty('reviewedBy');
    expect(result[0].release).not.toHaveProperty('notes');
  });

  it('omits undefined filters (lists all)', async () => {
    prisma.emissionFactor.findMany.mockResolvedValue([]);

    await service.listFactors({});

    expect(prisma.emissionFactor.findMany).toHaveBeenCalledWith({
      where: { category: undefined, geographyCode: undefined, reportingYear: undefined, release: { status: 'authoritative', sealedAt: { not: null } } },
      include: { release: { select: expect.not.objectContaining({ reviewedBy: true }) } },
      orderBy: expect.any(Array),
    });
  });
});

describe('CalculationsService.coverage (BUG-R2-09)', () => {
  let prisma: FactorPrismaMock;
  const service = (allowPlaceholders: boolean) =>
    new CalculationsService(prisma as unknown as PrismaService, { allowPlaceholders });
  // The coverage query selects three columns, not a whole row: the mock's
  // row-shaped typing is loosened here, and only here.
  const row = (geographyCode: string, reportingYear: number, status: string, category = 'Electricity') =>
    ({ geographyCode, reportingYear, category, release: { status } }) as unknown as FactorRow;
  type CoverageArgs = {
    where: {
      gas: string;
      OR: { category: { in: string[] }; scope2Method: string }[];
      release: { status: { in: string[] } };
    };
    select: Record<string, unknown>;
  };
  const askedWith = () => prisma.emissionFactor.findMany.mock.calls[0][0] as unknown as CoverageArgs;

  beforeEach(() => {
    prisma = createFactorPrismaMock();
    prisma.emissionFactor.findMany.mockResolvedValue([]);
  });

  it('reads authoritative sealed releases only where placeholders are refused', async () => {
    await service(false).coverage();

    expect(prisma.emissionFactor.findMany).toHaveBeenCalledWith({
      // The CO2e row a figure is multiplied from, as pricing reads it.
      where: {
        gas: 'CO2e',
        // Each category in its own Scope 2 method, as the lookup reads it:
        // location-based electricity, `not_applicable` everywhere else.
        OR: [
          { category: { in: ['Electricity'] }, scope2Method: 'location' },
          { category: { in: CATEGORIES.filter((c) => c !== 'Electricity') }, scope2Method: 'not_applicable' },
        ],
        release: { sealedAt: { not: null }, status: { in: ['authoritative'] } },
      },
      select: { geographyCode: true, reportingYear: true, category: true, release: { select: { status: true } } },
      distinct: ['geographyCode', 'reportingYear', 'releaseId', 'category'],
    });
  });

  it("names every category exactly once, in the method the lookup resolves it with", async () => {
    await service(true).coverage();

    const { OR } = askedWith().where;
    const named = OR.flatMap((branch) => branch.category.in.map((category) => [category, branch.scope2Method]));
    expect(named.map(([category]) => category).sort()).toEqual([...CATEGORIES].sort());
    for (const [category, method] of named) expect(method, category).toBe(scope2MethodFor(category));
    // The pilot never resolves a market-based row (D08).
    expect(OR.map((branch) => branch.scope2Method)).not.toContain('market');
  });

  describe('against the rows a filtering library returns (review of PR #305)', () => {
    // A mock that APPLIES the query's predicates, so the test fails if the
    // service stops asking for the method — a canned answer would not.
    type LibraryRow = {
      category: string; scope2Method: string; gas: string; geographyCode: string; reportingYear: number;
      release: { status: string };
    };
    const electricity = (scope2Method: string, status: string): LibraryRow => ({
      category: 'Electricity', scope2Method, gas: 'CO2e', geographyCode: 'UK', reportingYear: 2026, release: { status },
    });
    const library = (rows: LibraryRow[]) =>
      prisma.emissionFactor.findMany.mockImplementation((async (args: CoverageArgs) => {
        const { where } = args;
        return rows
          .filter((r) => r.gas === where.gas && where.release.status.in.includes(r.release.status))
          .filter((r) => where.OR.some((b) => b.category.in.includes(r.category) && b.scope2Method === r.scope2Method))
          .map((r) => ({ geographyCode: r.geographyCode, reportingYear: r.reportingYear, category: r.category, release: r.release }));
      }) as never);
    // What the engine itself answers for the same rows: the resolver the
    // lookup prices with, on the lookup's own candidate filter.
    const engine = (rows: LibraryRow[], allowPlaceholders: boolean) =>
      resolveFactorPath({
        category: 'Electricity',
        inputUnit: 'kWh',
        factors: rows
          .filter((r) => allowPlaceholders || r.release.status === 'authoritative')
          .filter((r) => r.scope2Method === scope2MethodFor('Electricity'))
          .map((r, i) => ({
            ...r, activityType: 'grid_electricity', normalizedUnit: 'kWh', calorificBasis: 'not_applicable',
            releaseId: `r${i}`, release: { ...r.release, publisher: 'P', ordinal: i + 1 },
          })) as never,
        conversions: [],
        allowPlaceholders,
      });

    it('does not list a pair only a market-based factor holds — the engine cannot price it', async () => {
      const rows = [electricity('market', 'authoritative')];
      library(rows);

      expect(engine(rows, false)).toEqual({ ok: false, code: 'no_factor' });
      expect((await service(false).coverage()).entries).toEqual([]);
      expect((await service(true).coverage()).entries).toEqual([]);
    });

    it('keeps the placeholder warning where an authoritative market factor sits beside a placeholder location one', async () => {
      const rows = [electricity('market', 'authoritative'), electricity('location', 'placeholder')];
      library(rows);

      // The engine prices the placeholder, or nothing where it is refused.
      expect(engine(rows, true)).toMatchObject({ ok: true });
      expect(engine(rows, false)).toMatchObject({ ok: false });
      expect((await service(true).coverage()).entries).toEqual([
        { geographyCode: 'UK', reportingYear: 2026, statuses: ['placeholder'], categories: ['Electricity'] },
      ]);
      expect((await service(false).coverage()).entries).toEqual([]);
    });

    it('still lists the location-based factor the engine prices', async () => {
      const rows = [electricity('location', 'authoritative'), electricity('market', 'authoritative')];
      library(rows);

      expect(engine(rows, false)).toMatchObject({ ok: true });
      expect((await service(false).coverage()).entries).toEqual([
        { geographyCode: 'UK', reportingYear: 2026, statuses: ['authoritative'], categories: ['Electricity'] },
      ]);
    });
  });

  it('reads every live status, never withdrawn, where placeholders are allowed', async () => {
    await service(true).coverage();

    expect(askedWith().where.release.status.in).toEqual(['authoritative', 'placeholder', 'fixture']);
  });

  it('selects no value, edition or release id — only the pair and the status', async () => {
    await service(true).coverage();

    const args = askedWith();
    expect(Object.keys(args.select).sort()).toEqual(['category', 'geographyCode', 'release', 'reportingYear']);
    expect(args.select.release).toEqual({ select: { status: true } });
    expect(args).not.toHaveProperty('include');
  });

  it('folds one pair held by several releases into one entry, authoritative first, sorted by geography then year', async () => {
    prisma.emissionFactor.findMany.mockResolvedValue([
      row('UK', 2026, 'placeholder'),
      row('TR', 2025, 'fixture'),
      row('TR', 2025, 'authoritative'),
      row('TR', 2024, 'authoritative'),
      // A second authoritative release (the MGO edition) on the same pair.
      row('TR', 2024, 'authoritative'),
      row('EU', 2026, 'placeholder'),
    ]);

    const { entries } = await service(true).coverage();

    expect(entries).toEqual([
      { geographyCode: 'EU', reportingYear: 2026, statuses: ['placeholder'], categories: ['Electricity'] },
      { geographyCode: 'TR', reportingYear: 2024, statuses: ['authoritative'], categories: ['Electricity'] },
      { geographyCode: 'TR', reportingYear: 2025, statuses: ['authoritative', 'fixture'], categories: ['Electricity'] },
      { geographyCode: 'UK', reportingYear: 2026, statuses: ['placeholder'], categories: ['Electricity'] },
    ]);
  });

  it('names the priced categories of each pair, once each, in CATEGORIES order (Phase 3, item 17)', async () => {
    prisma.emissionFactor.findMany.mockResolvedValue([
      row('TR', 2026, 'authoritative', 'Natural Gas'),
      row('TR', 2026, 'authoritative', 'Electricity'),
      row('TR', 2026, 'placeholder', 'Electricity'),
      row('TR', 2026, 'authoritative', 'not_an_inventory_category'),
      row('UK', 2026, 'placeholder', 'Fuel'),
    ]);

    const { entries } = await service(true).coverage();

    expect(entries.map((e) => [e.geographyCode, e.categories])).toEqual([
      ['TR', ['Electricity', 'Natural Gas']],
      ['UK', ['Fuel']],
    ]);
    // A category with no priced factor for the pair is never listed.
    expect(entries[0]!.categories).not.toContain('Fugitive Gas');
  });

  it('answers an empty library with an empty list, not an error', async () => {
    await expect(service(false).coverage()).resolves.toEqual({ entries: [] });
  });

  it('never puts a status the policy does not price on the wire', async () => {
    // A withdrawal racing the read, or a placeholder under a strict policy:
    // dropped, never cast through.
    prisma.emissionFactor.findMany.mockResolvedValue([
      row('TR', 2026, 'withdrawn'),
      row('TR', 2025, 'placeholder'),
      row('TR', 2024, 'authoritative'),
    ]);

    const { entries } = await service(false).coverage();

    expect(entries).toEqual([{ geographyCode: 'TR', reportingYear: 2024, statuses: ['authoritative'], categories: ['Electricity'] }]);
  });
});

describe('CalculationsService.compute — LP3-03 factor paths', () => {
  let prisma: FactorPrismaMock;
  const service = (allowPlaceholders: boolean) =>
    new CalculationsService(prisma as unknown as PrismaService, { allowPlaceholders });
  const authoritative = () =>
    makeRelease({
      publisher: 'DESNZ',
      status: 'authoritative',
      edition: '2026',
      ordinal: 1,
      sourceUrl: 'https://www.gov.uk/x',
      licence: 'OGL v3.0',
      publishedAt: new Date('2026-06-10T00:00:00.000Z'),
      gwpSet: 'AR5',
    });
  const electricityUK = { category: 'Electricity', geographyCode: 'UK', reportingYear: 2026, value: 1000, unit: 'kWh' };

  beforeEach(() => {
    prisma = createFactorPrismaMock();
  });

  it('writes the v3 snapshot: release, activity type, gas coverage, basis, method, year policy', async () => {
    const release = authoritative();
    // The row's own `version` label differs from its release's edition, as a
    // pre-LP3-03 row's can: the snapshot's `version` is the EDITION (contract).
    useFactor(prisma, makeFactor({ geographyCode: 'UK', reportingYear: 2026, factorValue: 0.2, release, version: 'row-label' }));
    const result = (await service(false).compute(electricityUK)) as CalculationResultV3;
    expect(result).toMatchObject({
      snapshotSchema: 3,
      parameters: [],
      parameterRows: [],
      refrigerantTerms: null,
      activityType: 'grid_electricity',
      gas: 'CO2e',
      gasCoverage: 'all_ghg',
      calorificBasis: 'not_applicable',
      scope2Method: 'location',
      dataYear: 2026,
      yearPolicy: 'exact',
      version: '2026',
      conversion: null,
      factorRelease: {
        id: release.id,
        publisher: 'DESNZ',
        edition: '2026',
        ordinal: 1,
        status: 'authoritative',
        sourceUrl: 'https://www.gov.uk/x',
        licence: 'OGL v3.0',
        publishedAt: '2026-06-10',
        gwpSet: 'AR5',
      },
    });
    expect(result.kgCo2e).toBeCloseTo(200, 9);
    expect(isProvenanceSnapshot(result)).toBe(true);
    expect(isAuthoritativeSnapshot(result)).toBe(true);
  });

  it('where placeholders are refused, never reads one into the pricing query, and names the gap', async () => {
    useFactor(prisma, makeFactor({ geographyCode: 'UK', reportingYear: 2026 }));
    const refusal = await service(false)
      .compute(electricityUK)
      .then(() => null, (e: unknown) => e as NoEmissionFactorError);
    expect(refusal).toBeInstanceOf(NoEmissionFactorError);
    expect(refusal?.getResponse()).toMatchObject({
      statusCode: 422,
      code: 'placeholder_refused',
      coverage: { category: 'Electricity', activityType: 'grid_electricity', geographyCode: 'UK', reportingYear: 2026, unit: 'kWh' },
    });
    // The pricing query asked for authoritative releases only; the second
    // pass, over every live release, only named the refusal.
    const statusesAsked = prisma.emissionFactor.findMany.mock.calls.map(
      ([args]) => (args.where.release as { status: { in: string[] } }).status.in,
    );
    expect(statusesAsked).toEqual([['authoritative'], ['authoritative', 'placeholder', 'fixture']]);
  });

  it('where placeholders are refused, an authoritative factor prices with one query each', async () => {
    useFactor(prisma, makeFactor({ geographyCode: 'UK', reportingYear: 2026, release: authoritative() }));
    expectCalculated(await service(false).compute(electricityUK));
    expect(prisma.emissionFactor.findMany).toHaveBeenCalledTimes(1);
  });

  it('ranks an authoritative factor above a placeholder of a higher ordinal', async () => {
    useFactor(
      prisma,
      makeFactor({ geographyCode: 'UK', reportingYear: 2026, factorValue: 9, release: makeRelease({ ordinal: 999999 }) }),
      makeFactor({ geographyCode: 'UK', reportingYear: 2026, factorValue: 0.2, release: authoritative() }),
    );
    const result = expectCalculated(await service(true).compute(electricityUK));
    expect(result.factorValue).toBe(0.2);
  });

  it('never resolves a withdrawn release, a per-gas row or a market-based row', async () => {
    useFactor(
      prisma,
      makeFactor({ geographyCode: 'UK', reportingYear: 2026, release: makeRelease({ status: 'withdrawn' }) }),
      makeFactor({ geographyCode: 'UK', reportingYear: 2026, gas: 'CO2', gasCoverage: null }),
      makeFactor({ geographyCode: 'UK', reportingYear: 2026, scope2Method: 'market' }),
    );
    await expect(service(true).compute(electricityUK)).rejects.toMatchObject({ code: 'no_factor' });
  });

  it('prices a typed record by its own activity type, and a legacy untyped one by `unspecified`', async () => {
    useFactor(
      prisma,
      makeFactor({ category: 'Fuel', activityType: 'diesel', scope: 1, geographyCode: 'UK', normalizedUnit: 'litres', factorValue: 2.5 }),
      makeFactor({ category: 'Fuel', activityType: 'unspecified', scope: 1, geographyCode: 'UK', normalizedUnit: 'litres', factorValue: 2.7 }),
    );
    const fuel = { category: 'Fuel', geographyCode: 'UK', reportingYear: 2024, value: 10, unit: 'litres' };
    expect(expectCalculated(await service(true).compute({ ...fuel, activityType: 'diesel' })).factorValue).toBe(2.5);
    expect(expectCalculated(await service(true).compute(fuel)).factorValue).toBe(2.7);
    // Gas oil has no factor of its own and never borrows diesel's.
    await expect(service(true).compute({ ...fuel, activityType: 'gas_oil' })).rejects.toMatchObject({
      code: 'no_factor',
      coverage: expect.objectContaining({ activityType: 'gas_oil' }),
    });
  });

  it('refuses an activity type the category does not have (400, no coverage, no lookup)', async () => {
    for (const [category, activityType, unit] of [
      ['Electricity', 'diesel', 'kWh'],
      ['Fuel', 'R-410A', 'litres'],
      ['Fuel', 'unspecified', 'litres'],
    ]) {
      const refusal = await service(true)
        .compute({ category, activityType, geographyCode: 'UK', reportingYear: 2026, value: 1, unit })
        .then(() => null, (e: unknown) => e as CalculationInputError);
      expect(refusal).toBeInstanceOf(CalculationInputError);
      expect(refusal?.getResponse()).toEqual(expect.objectContaining({ code: 'activity_type_not_for_category' }));
      expect(refusal?.getResponse()).not.toHaveProperty('coverage');
    }
    expect(prisma.emissionFactor.findMany).not.toHaveBeenCalled();
  });

  it('gives the 400 refusals their codes and no coverage', async () => {
    const codeOf = (input: Parameters<CalculationsService['compute']>[0]) =>
      service(true)
        .compute(input)
        .then(() => null, (e: unknown) => (e as CalculationInputError).getResponse());
    expect(await codeOf({ ...electricityUK, unit: 'bananas' })).toMatchObject({ code: 'unit_unknown' });
    expect(await codeOf({ ...electricityUK, category: 'Natural Gas', unit: 'Nm³' })).toMatchObject({ code: 'unit_blocked' });
    expect(await codeOf({ ...electricityUK, unit: 'therms' })).toMatchObject({ code: 'unit_not_for_category' });
    for (const body of [
      await codeOf({ ...electricityUK, unit: 'bananas' }),
      await codeOf({ ...electricityUK, unit: 'therms' }),
    ]) {
      expect(body).not.toHaveProperty('coverage');
    }
  });

  it("refuses a factor whose scope is not its category's (409 factor_scope_mismatch)", async () => {
    useFactor(prisma, makeFactor({ geographyCode: 'UK', reportingYear: 2026, scope: 1 }));
    await expect(service(true).compute(electricityUK)).rejects.toMatchObject({
      code: 'factor_scope_mismatch',
      status: 409,
    });
  });

  it('refuses two publishers claiming one key at one rank (409 ambiguous_factor)', async () => {
    useFactor(
      prisma,
      makeFactor({ geographyCode: 'UK', reportingYear: 2026, release: makeRelease({ publisher: 'A' }) }),
      makeFactor({ geographyCode: 'UK', reportingYear: 2026, release: makeRelease({ publisher: 'B' }) }),
    );
    await expect(service(true).compute(electricityUK)).rejects.toBeInstanceOf(FactorLibraryConflictError);
  });

  it('refuses a lookup with more candidates than the cap, as a library defect', async () => {
    useFactor(
      prisma,
      ...Array.from({ length: FACTOR_CANDIDATE_CAP + 1 }, (_, i) =>
        makeFactor({ geographyCode: 'UK', reportingYear: 2026, release: makeRelease({ ordinal: i + 1 }) }),
      ),
    );
    await expect(service(true).compute(electricityUK)).rejects.toMatchObject({ code: 'ambiguous_factor' });
  });

  it("keeps the 422 coverage refusal when only the diagnostic pass over non-authoritative rows exceeds the cap", async () => {
    useFactor(
      prisma,
      ...Array.from({ length: FACTOR_CANDIDATE_CAP + 1 }, (_, i) =>
        makeFactor({ geographyCode: 'UK', reportingYear: 2026, release: makeRelease({ ordinal: i + 1 }) }),
      ),
    );
    await expect(service(false).compute(electricityUK)).rejects.toMatchObject({ status: 422 });
  });

  it('reads conversions only from the base unit of the record\'s family, and caps them too', async () => {
    useFactor(prisma, makeFactor({ category: 'Natural Gas', scope: 1, geographyCode: 'UK', reportingYear: 2026 }));
    prisma.library.conversions = Array.from({ length: FACTOR_CANDIDATE_CAP + 1 }, (_, i) =>
      makeConversion({ geographyCode: 'UK', reportingYear: 2026, dataYear: 2026, release: makeRelease({ ordinal: i + 1 }) }),
    );
    await expect(
      service(true).compute({ category: 'Natural Gas', geographyCode: 'UK', reportingYear: 2026, value: 1, unit: 'm3' }),
    ).rejects.toMatchObject({ code: 'ambiguous_factor', status: 409 });
    expect(prisma.unitConversion.findMany.mock.calls[0][0].where).toMatchObject({
      category: 'Natural Gas',
      activityType: 'natural_gas',
      geographyCode: 'UK',
      reportingYear: 2026,
      fromUnit: 'cubic_metres',
    });
  });

  it('accepts exactly the cap — the refusal is above it, not at it', async () => {
    useFactor(
      prisma,
      ...Array.from({ length: FACTOR_CANDIDATE_CAP }, (_, i) =>
        makeFactor({ geographyCode: 'UK', reportingYear: 2026, release: makeRelease({ ordinal: i + 1 }) }),
      ),
    );
    expectCalculated(await service(true).compute(electricityUK));
  });

  it('lets any other failure of the diagnostic pass surface — it swallows only the cap', async () => {
    useFactor(prisma, null);
    const boom = new Error('connection reset');
    prisma.emissionFactor.findMany
      .mockImplementationOnce(async () => [])
      .mockImplementationOnce(async () => {
        throw boom;
      });
    await expect(service(false).compute(electricityUK)).rejects.toBe(boom);
  });

  it('refuses a billed kWh of gas against net-only factors (calorific_basis_mismatch)', async () => {
    useFactor(prisma, makeFactor({ category: 'Natural Gas', scope: 1, geographyCode: 'UK', reportingYear: 2026, calorificBasis: 'net' }));
    await expect(
      service(true).compute({ category: 'Natural Gas', geographyCode: 'UK', reportingYear: 2026, value: 100, unit: 'kWh' }),
    ).rejects.toMatchObject({ code: 'calorific_basis_mismatch' });
  });

  it('builds the coverage key from canonical values — the vocabulary unit, never the typed spelling', async () => {
    useFactor(prisma, null);
    await expect(
      service(true).compute({ category: 'Electricity', geographyCode: 'UK', reportingYear: 2031, value: 1, unit: 'kw h' }),
    ).rejects.toMatchObject({
      code: 'no_factor',
      coverage: { category: 'Electricity', activityType: 'grid_electricity', geographyCode: 'UK', reportingYear: 2031, unit: 'kWh' },
    });
  });
});

describe('CalculationsService.compute — the TR rules (LP4-02, D5, D7, D11)', () => {
  let prisma: FactorPrismaMock;
  let engine: CalculationsService;
  let release: ReturnType<typeof makeRelease>;

  const parameter = (key: string, subject: string | null, value: number, unit: string, isDefault = true) => ({
    id: `${key}-${subject ?? 'none'}-${String(isDefault)}`,
    releaseId: release.id,
    key, subject, value, unit, isDefault,
    source: 'SPEC FIXTURE',
    methodology: null,
    release: { edition: release.edition },
  });

  const gas = { category: 'Natural Gas', geographyCode: 'TR', reportingYear: 2025, value: 100, unit: 'standard_cubic_metres' };
  const code = (input: Parameters<CalculationsService['compute']>[0]) =>
    engine.compute(input).then(() => null, (e: { code?: string }) => e.code);

  beforeEach(() => {
    prisma = createFactorPrismaMock();
    engine = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS);
    release = makeRelease({ status: 'authoritative' });
    useFactor(prisma, makeFactor({
      release, category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'TR', reportingYear: 2025, scope: 1,
      normalizedUnit: 'kWh', calorificBasis: 'net', factorValue: 0.20215548,
    }));
    prisma.library.conversions = [makeConversion({
      release, geographyCode: 'TR', reportingYear: 2025, dataYear: 2025,
      fromUnit: 'standard_cubic_metres', multiplier: 9.588333, calorificBasis: 'net',
    })];
    prisma.library.parameters = [
      parameter('reference_ncv', null, 8250, 'kcal/Sm3'),
      parameter('reference_gcv', null, 9155, 'kcal/Sm3'),
      parameter('billed_gcv_min', null, 8100, 'kcal/Sm3'),
      parameter('billed_gcv_max', null, 10427, 'kcal/Sm3'),
    ];
  });

  describe('natural gas', () => {
    const within = (actual: number, expected: number) => expect(Math.abs(actual - expected) / expected).toBeLessThan(0.005);

    // ng-kwh-engine task 3.6: the Sm³ path's whole output, captured from the
    // engine before the energy path was added. Any change to the volume branch's
    // inputs, rows or conversion would make every open TR gas draft stale.
    describe('snapshot stability of the volume path (ng-kwh-engine)', () => {
      // The fixture ids count across the file, so they follow test order; the
      // shape and every value besides them is the contract.
      const stable = (result: unknown) =>
        JSON.parse(JSON.stringify(result), (_key, value: unknown) =>
          typeof value === 'string' && /^(release|factor|conversion)-\d+$/.test(value) ? value.replace(/\d+$/, 'N') : value,
        );

      it('golden value 5\'s snapshot is unchanged', async () => {
        expect(stable(await engine.compute(gas))).toMatchInlineSnapshot(`
          {
            "activityType": "natural_gas",
            "calorificBasis": "net",
            "category": "Natural Gas",
            "conversion": {
              "basis": "calculation_logic.md §2.1 prototype assumption, NOT a sourced factor.",
              "calorificBasis": "net",
              "dataYear": 2025,
              "fromUnit": "standard_cubic_metres",
              "id": "conversion-N",
              "multiplier": 9.588333,
              "referenceConditions": null,
              "release": {
                "edition": "2024.1",
                "gwpSet": null,
                "id": "release-N",
                "licence": null,
                "ordinal": 202401,
                "publishedAt": null,
                "publisher": "TonyAI prototype",
                "sourceUrl": null,
                "status": "authoritative",
                "title": "Prototype demo emission factors",
              },
              "toUnit": "kWh",
            },
            "conversionApplied": true,
            "conversionBasis": "calculation_logic.md §2.1 prototype assumption, NOT a sourced factor.",
            "conversionFactor": 9.588333,
            "dataYear": 2025,
            "factorId": "factor-N",
            "factorRelease": {
              "edition": "2024.1",
              "gwpSet": null,
              "id": "release-N",
              "licence": null,
              "ordinal": 202401,
              "publishedAt": null,
              "publisher": "TonyAI prototype",
              "sourceUrl": null,
              "status": "authoritative",
              "title": "Prototype demo emission factors",
            },
            "factorUnit": "kgCO2e/kWh",
            "factorValue": 0.20215548,
            "gas": "CO2e",
            "gasCoverage": "all_ghg",
            "geographyCode": "TR",
            "inputUnit": "standard_cubic_metres",
            "inputValue": 100,
            "kgCo2e": 193.833406001484,
            "methodology": "location-based",
            "normalizedUnit": "kWh",
            "normalizedValue": 958.8333,
            "parameterRows": [
              {
                "edition": "2024.1",
                "equipmentType": null,
                "id": "reference_ncv-none-true",
                "isDefault": true,
                "key": "reference_ncv",
                "releaseId": "release-N",
                "source": "SPEC FIXTURE",
                "unit": "kcal/Sm3",
                "value": 8250,
              },
            ],
            "parameters": [
              {
                "name": "ncvKcalPerSm3",
                "origin": "default",
                "value": 8250,
              },
            ],
            "refrigerantTerms": null,
            "reportingYear": 2025,
            "scope": 1,
            "scope2Method": "not_applicable",
            "snapshotSchema": 3,
            "source": "calculation_logic.md §3",
            "tCo2e": 0.19383340600148402,
            "version": "2024.1",
            "yearPolicy": "exact",
          }
        `);
      });

      it('golden value 4\'s snapshot is unchanged', async () => {
        expect(stable(await engine.compute({ ...gas, value: 73.953103, parameters: { billedGcvKcalPerSm3: 9349.174 } }))).toMatchInlineSnapshot(`
          {
            "activityType": "natural_gas",
            "calorificBasis": "net",
            "category": "Natural Gas",
            "conversion": {
              "basis": "calculation_logic.md §2.1 prototype assumption, NOT a sourced factor.",
              "calorificBasis": "net",
              "dataYear": 2025,
              "fromUnit": "standard_cubic_metres",
              "id": "conversion-N",
              "multiplier": 9.588333,
              "referenceConditions": null,
              "release": {
                "edition": "2024.1",
                "gwpSet": null,
                "id": "release-N",
                "licence": null,
                "ordinal": 202401,
                "publishedAt": null,
                "publisher": "TonyAI prototype",
                "sourceUrl": null,
                "status": "authoritative",
                "title": "Prototype demo emission factors",
              },
              "toUnit": "kWh",
            },
            "conversionApplied": true,
            "conversionBasis": "calculation_logic.md §2.1 prototype assumption, NOT a sourced factor.",
            "conversionFactor": 9.389192207425667,
            "dataYear": 2025,
            "factorId": "factor-N",
            "factorRelease": {
              "edition": "2024.1",
              "gwpSet": null,
              "id": "release-N",
              "licence": null,
              "ordinal": 202401,
              "publishedAt": null,
              "publisher": "TonyAI prototype",
              "sourceUrl": null,
              "status": "authoritative",
              "title": "Prototype demo emission factors",
            },
            "factorUnit": "kgCO2e/kWh",
            "factorValue": 0.20215548,
            "gas": "CO2e",
            "gasCoverage": "all_ghg",
            "geographyCode": "TR",
            "inputUnit": "standard_cubic_metres",
            "inputValue": 73.953103,
            "kgCo2e": 140.36865855431827,
            "methodology": "location-based",
            "normalizedUnit": "kWh",
            "normalizedValue": 694.3598984025477,
            "parameterRows": [
              {
                "edition": "2024.1",
                "equipmentType": null,
                "id": "reference_ncv-none-true",
                "isDefault": true,
                "key": "reference_ncv",
                "releaseId": "release-N",
                "source": "SPEC FIXTURE",
                "unit": "kcal/Sm3",
                "value": 8250,
              },
              {
                "edition": "2024.1",
                "equipmentType": null,
                "id": "reference_gcv-none-true",
                "isDefault": true,
                "key": "reference_gcv",
                "releaseId": "release-N",
                "source": "SPEC FIXTURE",
                "unit": "kcal/Sm3",
                "value": 9155,
              },
              {
                "edition": "2024.1",
                "equipmentType": null,
                "id": "billed_gcv_min-none-true",
                "isDefault": true,
                "key": "billed_gcv_min",
                "releaseId": "release-N",
                "source": "SPEC FIXTURE",
                "unit": "kcal/Sm3",
                "value": 8100,
              },
              {
                "edition": "2024.1",
                "equipmentType": null,
                "id": "billed_gcv_max-none-true",
                "isDefault": true,
                "key": "billed_gcv_max",
                "releaseId": "release-N",
                "source": "SPEC FIXTURE",
                "unit": "kcal/Sm3",
                "value": 10427,
              },
            ],
            "parameters": [
              {
                "name": "billedGcvKcalPerSm3",
                "origin": "user",
                "value": 9349.174,
              },
              {
                "name": "ncvKcalPerSm3",
                "origin": "derived",
                "value": 8078.654862985756,
              },
            ],
            "refrigerantTerms": null,
            "reportingYear": 2025,
            "scope": 1,
            "scope2Method": "not_applicable",
            "snapshotSchema": 3,
            "source": "calculation_logic.md §3",
            "tCo2e": 0.14036865855431827,
            "version": "2024.1",
            "yearPolicy": "exact",
          }
        `);
      });
    });

    it('golden value 5: the default NCV, the row\'s multiplier, its origin recorded', async () => {
      const result = (await engine.compute(gas)) as CalculationResultV3;
      within(result.kgCo2e, 193.83);
      expect(result.parameters).toEqual([{ name: 'ncvKcalPerSm3', value: 8250, origin: 'default' }]);
      expect(result.parameterRows.map((r) => r.key)).toEqual(['reference_ncv']);
      expect(result.conversionFactor).toBe(9.588333);
      expect(result.conversion?.multiplier).toBe(9.588333);
    });

    it('golden value 4: a billed GCV derives the effective NCV, as the document writes it', async () => {
      const result = (await engine.compute({ ...gas, value: 73.953103, parameters: { billedGcvKcalPerSm3: 9349.174 } })) as CalculationResultV3;
      within(result.kgCo2e, 140.37);
      const derived = result.parameters.find((p) => p.origin === 'derived');
      expect(derived?.name).toBe('ncvKcalPerSm3');
      within(derived!.value, 8078.67);
      expect(result.parameterRows.map((r) => r.key)).toEqual(['reference_ncv', 'reference_gcv', 'billed_gcv_min', 'billed_gcv_max']);
    });

    it('an edited NCV replaces the multiplier, and the row stays cited unchanged', async () => {
      const result = (await engine.compute({ ...gas, parameters: { ncvKcalPerSm3: 8100 } })) as CalculationResultV3;
      expect(result.parameters).toEqual([{ name: 'ncvKcalPerSm3', value: 8100, origin: 'user' }]);
      expect(result.normalizedValue).toBeCloseTo(100 * 8100 * 4.184 / 3600, 8);
      expect(result.conversion?.multiplier).toBe(9.588333);
    });

    it('a metered m³ takes its correction factor first, in the whole multiplier', async () => {
      const result = (await engine.compute({ ...gas, unit: 'cubic_metres', parameters: { volumeCorrectionFactor: 0.97 } })) as CalculationResultV3;
      expect(result.normalizedValue).toBeCloseTo(100 * 0.97 * 9.588333, 8);
      expect(result.conversionFactor).toBeCloseTo(0.97 * 9.588333, 10);
      expect(result.inputUnit).toBe('cubic_metres');
      expect(result.parameters).toContainEqual({ name: 'volumeCorrectionFactor', value: 0.97, origin: 'user' });
    });

    it('refuses a metered m³ with no correction factor, even beside a placeholder m³ path', async () => {
      prisma.library.conversions.push(makeConversion({ release: makeRelease(), reportingYear: 2025, dataYear: 2025 }));
      expect(await code({ ...gas, unit: 'cubic_metres' })).toBe('no_conversion');
    });

    describe('an energy bill in kWh or MWh (ng-kwh-engine; Decisions 2026-11-20 D2, D3)', () => {
      const bill = (unit: string, cvBasis: unknown, value = 1000, extra: Record<string, unknown> = {}) =>
        ({ ...gas, unit, value, parameters: { cvBasis, ...extra } }) as Parameters<CalculationsService['compute']>[0];
      const refusal = (input: Parameters<CalculationsService['compute']>[0]) =>
        engine.compute(input).then(
          () => null,
          (e: { code?: string; getResponse?: () => unknown }) => ({ code: e.code, body: e.getResponse?.() as { params?: unknown } }),
        );
      const near = (actual: number, expected: number, tolerance: number) =>
        expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);

      it('GV-NG-kWh-A: 1,000 kWh net is priced against the net factor, as entered', async () => {
        const result = (await engine.compute(bill('kWh', 'net'))) as CalculationResultV3;
        within(result.kgCo2e, 202.16);
        expect(result.conversion).toBeNull();
        expect(result.conversionApplied).toBe(false);
        expect(result.parameters).toEqual([]);
        expect(result.parameterRows).toEqual([]);
        expect(result.calorificBasis).toBe('net');
        // Net reads no release row at all.
        expect(prisma.factorParameter.findMany).not.toHaveBeenCalled();
      });

      it('GV-NG-kWh-B: 1,000 kWh gross is reduced by 8,250 / 9,155 first', async () => {
        const result = (await engine.compute(bill('kWh', 'gross'))) as CalculationResultV3;
        near(result.normalizedValue, 901.147, 0.001);
        near(result.kgCo2e, 182.17, 0.01);
        // Inside v2.5's own band, which a ratio of 0.9 (181.94 kg) also meets.
        expect(result.kgCo2e).toBeGreaterThanOrEqual(181.0);
        expect(result.kgCo2e).toBeLessThanOrEqual(182.8);
        expect(result.parameters).toEqual([{ name: 'grossToNetRatio', value: 8250 / 9155, origin: 'derived' }]);
        expect(result.parameterRows.map((r) => [r.key, r.value])).toEqual([['reference_ncv', 8250], ['reference_gcv', 9155]]);
        expect(result.conversion).toBeNull();
        expect(result.conversionFactor).toBeCloseTo(8250 / 9155, 12);
        expect(result.conversionBasis).toMatch(/reference_ncv \/ reference_gcv/);
      });

      it('1 MWh gross is the same 182.17 kg, MWh to kWh first', async () => {
        const result = (await engine.compute(bill('MWh', 'gross', 1))) as CalculationResultV3;
        near(result.kgCo2e, 182.17, 0.01);
        expect(result.conversionFactor).toBeCloseTo(1000 * (8250 / 9155), 9);
        expect(result.conversionBasis).toMatch(/1 MWh = 1,000 kWh.*Then: gross to net/);
      });

      it('GV-NG-kWh-C: 958.83 kWh net equals golden value 5 (100 Sm³) within ±0.5%', async () => {
        const kwh = (await engine.compute(bill('kWh', 'net', 958.83))) as CalculationResultV3;
        const sm3 = (await engine.compute(gas)) as CalculationResultV3;
        within(kwh.kgCo2e, 193.83);
        within(kwh.kgCo2e, sm3.kgCo2e);
      });

      it('needs no Sm³ conversion, and reads none', async () => {
        prisma.library.conversions = [];
        expect(((await engine.compute(bill('kWh', 'net'))) as CalculationResultV3).kgCo2e).toBeGreaterThan(0);
        expect(prisma.unitConversion.findMany).not.toHaveBeenCalled();
        expect(await code(gas)).toBe('no_conversion');
      });

      it('refuses both bases when only a gross factor resolves', async () => {
        useFactor(prisma, makeFactor({ release, category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'TR', reportingYear: 2025, scope: 1, normalizedUnit: 'kWh', calorificBasis: 'gross' }));
        expect(await code(bill('kWh', 'net'))).toBe('calorific_basis_mismatch');
        expect(await code(bill('MWh', 'gross', 1))).toBe('calorific_basis_mismatch');
        expect(prisma.unitConversion.findMany).not.toHaveBeenCalled();
      });

      it('refuses a bill without its basis as an input refusal that names it, not a coverage gap', async () => {
        for (const input of [{ ...gas, unit: 'kWh', value: 1000 }, bill('kWh', null), bill('MWh', undefined, 1)]) {
          const r = await refusal(input);
          expect(r?.code).toBe('parameters_required');
          expect(r?.body.params).toEqual({ input: 'cvBasis' });
        }
      });

      it.each([
        ['an NCV', { ncvKcalPerSm3: 8100 }],
        ['a billed GCV', { billedGcvKcalPerSm3: 9349.174 }],
        ['a volume correction factor', { volumeCorrectionFactor: 0.97 }],
      ])('refuses %s on a bill, with its basis or without', async (_what, extra) => {
        expect(await code(bill('kWh', 'gross', 1000, extra))).toBe('parameters_not_applicable');
        expect(await code({ ...gas, unit: 'kWh', value: 1000, parameters: extra })).toBe('parameters_not_applicable');
      });

      it('refuses a basis on a volume reading', async () => {
        expect(await code({ ...gas, parameters: { cvBasis: 'net' } })).toBe('parameters_not_applicable');
        expect(await code({ ...gas, unit: 'cubic_metres', parameters: { cvBasis: 'gross', volumeCorrectionFactor: 0.97 } })).toBe('parameters_not_applicable');
      });

      it('refuses a basis outside the TR rules, and prices a UK bill without one as before', async () => {
        const uk = makeFactor({ release, category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'UK', reportingYear: 2025, scope: 1, normalizedUnit: 'kWh', calorificBasis: 'gross', factorValue: 0.18 });
        useFactor(prisma, uk);
        expect(await code({ ...bill('kWh', 'net'), geographyCode: 'UK' })).toBe('parameters_not_applicable');
        const priced = (await engine.compute({ ...gas, geographyCode: 'UK', unit: 'kWh', value: 1000 })) as CalculationResultV3;
        expect(priced.kgCo2e).toBeCloseTo(180, 9);
      });

      it.each(['therms', 'gj'])('keeps refusing %s', async (unit) => {
        expect(await code(bill(unit, 'gross'))).toBe('calorific_basis_mismatch');
        expect(await code({ ...gas, unit })).toBe('calorific_basis_mismatch');
      });

      it('refuses a basis that is not net or gross, should one reach the engine', async () => {
        expect(await code(bill('kWh', 'lower'))).toBe('record_parameters_invalid');
      });

      it('answers a gross bill whose release lacks a reference value as a library defect; net is still priced', async () => {
        prisma.library.parameters = [parameter('reference_ncv', null, 8250, 'kcal/Sm3')];
        expect(await code(bill('kWh', 'gross'))).toBe('parameter_missing');
        expect(await code(bill('kWh', 'net'))).toBeNull();
      });

      it('reads the ratio from the factor\'s release, not a conversion\'s', async () => {
        const own = makeRelease({ status: 'authoritative' });
        useFactor(prisma, makeFactor({ release: own, category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'TR', reportingYear: 2025, scope: 1, normalizedUnit: 'kWh', calorificBasis: 'net', factorValue: 0.20215548 }));
        prisma.library.parameters = [
          { ...parameter('reference_ncv', null, 9000, 'kcal/Sm3'), releaseId: own.id },
          { ...parameter('reference_gcv', null, 10000, 'kcal/Sm3'), releaseId: own.id },
          // The conversion's release still holds the package's values; they must not be read.
          parameter('reference_ncv', null, 8250, 'kcal/Sm3'),
          parameter('reference_gcv', null, 9155, 'kcal/Sm3'),
        ];
        const result = (await engine.compute(bill('kWh', 'gross'))) as CalculationResultV3;
        expect(prisma.factorParameter.findMany.mock.calls[0][0].where.releaseId).toBe(own.id);
        expect(result.parameters[0].value).toBeCloseTo(0.9, 12);
        near(result.kgCo2e, 900 * 0.20215548, 1e-9);
      });
    });

    it('refuses a correction factor on Sm³, and parameters off the TR rules', async () => {
      expect(await code({ ...gas, parameters: { volumeCorrectionFactor: 0.97 } })).toBe('parameters_not_applicable');
      expect(await code({ ...gas, geographyCode: 'UK', parameters: { ncvKcalPerSm3: 8100 } })).toBe('parameters_not_applicable');
    });

    it('answers a release without its reference values as a library defect, pricing nothing', async () => {
      prisma.library.parameters = [parameter('reference_gcv', null, 9155, 'kcal/Sm3')];
      expect(await code(gas)).toBe('parameter_missing');
      prisma.library.parameters = [parameter('reference_ncv', null, 8250, 'kcal/Sm3')];
      expect(await code({ ...gas, parameters: { billedGcvKcalPerSm3: 9349.174 } })).toBe('parameter_missing');
    });

    it('reads the calorific values from the conversion\'s release', async () => {
      await engine.compute(gas);
      expect(prisma.factorParameter.findMany.mock.calls[0][0].where.releaseId).toBe(release.id);
    });

    describe('the typed input bounds (Decisions 2026-11-09 (8))', () => {
      const typed = (ncvKcalPerSm3: number) => ({ ...gas, parameters: { ncvKcalPerSm3 } });
      const metered = (volumeCorrectionFactor: number) => ({ ...gas, unit: 'cubic_metres', value: 100, parameters: { volumeCorrectionFactor } });
      // 8,100 and 10,427 × 8,250 / 9,155, from the fixture release's rows.
      const LOWEST = (8100 * 8250) / 9155;
      const HIGHEST = (10427 * 8250) / 9155;

      it.each([8080, 8250, 9000, LOWEST, HIGHEST])('accepts a typed NCV of %s, its bounds included', async (value) => {
        expect(await code(typed(value))).toBeNull();
      });

      it.each([
        ['just below the lower bound', LOWEST - 0.001],
        ['just above the upper bound', HIGHEST + 0.001],
        ['a CSV decimal read as a small value', 8.25],
        ['a dropped digit', 825],
        ['a value in kWh per Sm³', 10.6],
        ['a value in MJ per Sm³', 35],
        ['an extra zero', 82500],
        ['the DTO floor', 1e-300],
        ['the DTO ceiling', 1e300],
      ])('refuses %s', async (_case, value) => {
        expect(await code(typed(value))).toBe('ncv_out_of_range');
      });

      it.each([0.75, 0.97, 1, 5.035, 30])('accepts a volume factor of %s, its bounds included', async (value) => {
        expect(await code(metered(value))).toBeNull();
      });

      it.each([
        ['just below the lower bound', 0.7499],
        ['just above the upper bound', 30.001],
        ['a factor typed without its decimal point', 97],
        ['a factor a hundredth of itself', 0.0097],
        ['the DTO floor', 1e-300],
        ['the DTO ceiling', 1e300],
      ])('refuses a volume factor of %s', async (_case, value) => {
        expect(await code(metered(value))).toBe('volume_correction_out_of_range');
      });

      it('does not check the effective NCV a valid bill derives, which can fall below the typed floor', async () => {
        expect((8250 * 9155) / 10427).toBeLessThan(LOWEST);
        expect(await code({ ...gas, parameters: { billedGcvKcalPerSm3: 10427 } })).toBeNull();
      });

      it('adds no parameter row to an edited NCV, so an in-range draft does not read as stale', async () => {
        const result = await engine.compute({ ...gas, parameters: { ncvKcalPerSm3: 8100 } });
        expect((result as { parameterRows?: unknown[] }).parameterRows ?? []).toEqual([]);
      });
    });

    describe('the billed GCV range (D11, task 5.5)', () => {
      const billed = (billedGcvKcalPerSm3: number) => ({ ...gas, parameters: { billedGcvKcalPerSm3 } });

      it.each([8100, 9349.174, 10427])('accepts %s kcal/Sm³, its bounds included', async (value) => {
        expect(await code(billed(value))).toBeNull();
      });

      it.each([
        ['just below the lower bound', 8099.999],
        ['just above the upper bound', 10427.001],
        ['a dropped thousands separator', 9.349],
        ['a value in kWh per Sm³', 10.6],
        ['a value in MJ per Sm³', 39.1],
        ['an extra zero', 93491.74],
        ['a value driving the figure past a double', 1e-300],
      ])('refuses %s', async (_case, value) => {
        expect(await code(billed(value))).toBe('billed_gcv_out_of_range');
      });

      it('answers a release without the range as a library defect, for a billed GCV and a typed NCV, not a default', async () => {
        prisma.library.parameters = prisma.library.parameters.filter((p) => !String(p.key).startsWith('billed_gcv'));
        expect(await code(billed(9349.174))).toBe('parameter_missing');
        expect(await code({ ...gas, parameters: { ncvKcalPerSm3: 8100 } })).toBe('parameter_missing');
        expect(await code(gas)).toBeNull();
      });
    });

    it('keeps every number of a stored snapshot through JSON', async () => {
      const result = await engine.compute({ ...gas, unit: 'cubic_metres', value: 100, parameters: { ncvKcalPerSm3: 8100, volumeCorrectionFactor: 0.97 } });
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    });

    it('refuses a gross Sm³ row: the chain\'s NCV is net', async () => {
      prisma.library.conversions = [makeConversion({ release, reportingYear: 2025, dataYear: 2025, fromUnit: 'standard_cubic_metres', multiplier: 10, calorificBasis: 'net' })];
      prisma.library.conversions[0] = { ...prisma.library.conversions[0], calorificBasis: 'gross' };
      useFactor(prisma, makeFactor({ release, category: 'Natural Gas', activityType: 'natural_gas', reportingYear: 2025, scope: 1, normalizedUnit: 'kWh', calorificBasis: 'gross' }));
      expect(await code(gas)).toBe('calorific_basis_mismatch');
    });

    it('treats {} and an all-null object as no parameters, off the TR rules too', async () => {
      useFactor(prisma, makeFactor({ release, category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'UK', reportingYear: 2025, scope: 1, normalizedUnit: 'kWh', calorificBasis: 'gross' }));
      for (const parameters of [{}, { ncvKcalPerSm3: null }]) {
        const result = (await engine.compute({ ...gas, geographyCode: 'UK', unit: 'kWh', parameters })) as CalculationResultV3;
        expect(result.parameters).toEqual([]);
      }
    });

    it('treats an all-null object as no parameters', async () => {
      const result = (await engine.compute({ ...gas, parameters: { ncvKcalPerSm3: null } })) as CalculationResultV3;
      expect(result.parameters).toEqual([{ name: 'ncvKcalPerSm3', value: 8250, origin: 'default' }]);
    });
  });

  describe('refrigerants', () => {
    const fm200 = { category: 'Refrigerants', activityType: 'HFC-227ea', geographyCode: 'TR', reportingYear: 2025, unit: 'kg', reportingPeriod: 'annual' };
    const line = (over: Record<string, unknown> = {}) => ({ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default', ...over });
    const record = (value: number, ...lines: ReturnType<typeof line>[]) => ({ ...fm200, value, parameters: { equipment: lines } }) as never;

    beforeEach(() => {
      release = { ...release, id: 'release-fm200-fixture' };
      useFactor(prisma, makeFactor({
        id: 'factor-fm200-fixture', release, category: 'Refrigerants', activityType: 'HFC-227ea', geographyCode: 'TR', reportingYear: 2025, scope: 1,
        normalizedUnit: 'kg', calorificBasis: 'not_applicable', factorValue: 3600, factorUnit: 'kgCO2e/kg',
      }));
      prisma.library.parameters = [
        parameter('leak_rate', 'fire_suppression_system', 0.02, 'fraction'),
        parameter('leak_rate', 'split_air_conditioner', 0.01, 'fraction'),
        parameter('leak_rate', 'split_air_conditioner', 0.1, 'fraction', false),
        parameter('leak_rate', 'chiller', 0.02, 'fraction'),
      ];
    });

    it('keeps the captured snapshots byte-identical when one of the masses is zero', async () => {
      const noRefill = await engine.compute(record(40, line()));
      const noCapacity = await engine.compute(record(0, line({ capacityKg: 0, refillKg: 2 })));
      for (const [before, after] of [
        [sumRuleFixtures.noRefill, noRefill],
        [sumRuleFixtures.noCapacity, noCapacity],
      ] as const) {
        expect(after).toEqual(before);
        expect(JSON.stringify(after)).toBe(JSON.stringify(before));
        expect(compareSnapshots(before, after)).toMatchObject({ stale: false, classes: [] });
      }
    });

    // Specification v2.1 §2.5 A restores the sum: the both-masses snapshot is
    // again byte-identical to the one captured under the first sum rule.
    it('50 kg of FM200 with 35 kg refilled prices 129.6 t on the estimate plus the refill, marking no line', async () => {
      const result = (await engine.compute(record(50, line({ capacityKg: 50, refillKg: 35 })))) as CalculationResultV3;
      expect(result.kgCo2e).toBe(129600);
      expect(result.normalizedValue).toBe(36);
      expect(result.refrigerantTerms?.[0]).not.toHaveProperty('pricedBy');
      expect(JSON.stringify(result)).toBe(JSON.stringify(sumRuleFixtures.bothMasses));
      expect(compareSnapshots(sumRuleFixtures.bothMasses, result)).toMatchObject({ stale: false, classes: [] });
    });

    it('makes a snapshot priced on the refill alone (BUG-17, marked) stale in its figure', async () => {
      const marked = {
        ...sumRuleFixtures.bothMasses, kgCo2e: 126000, tCo2e: 126, normalizedValue: 35,
        refrigerantTerms: [{ ...sumRuleFixtures.bothMasses.refrigerantTerms[0], pricedBy: 'refill' }],
      };
      const result = await engine.compute(record(50, line({ capacityKg: 50, refillKg: 35 })));
      expect(compareSnapshots(marked, result)).toMatchObject({ stale: true, classes: expect.arrayContaining(['figure']) });
    });

    it('adds a refill to the estimate at the alternative rate: 10 kg at 10% + 1 kg is 2 kg', async () => {
      const result = (await engine.compute(record(10, line({ equipmentType: 'split_air_conditioner', capacityKg: 10, refillKg: 1, leakRateChoice: 'alternative' })))) as CalculationResultV3;
      expect(result.normalizedValue).toBe(2);
      expect(result.refrigerantTerms).toEqual([expect.objectContaining({ leakRate: 0.1, leakRateChoice: 'alternative', leakedKg: 1, refillKg: 1 })]);
      expect(result.parameterRows).toEqual([expect.objectContaining({ equipmentType: 'split_air_conditioner', isDefault: false })]);
    });

    it('golden value 9: 40 kg of FM200 at 2%', async () => {
      const result = (await engine.compute(record(40, line()))) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(2880, 8);
      expect(result.normalizedValue).toBeCloseTo(0.8, 12);
      expect(result.normalizedUnit).toBe('kg');
      expect(result.inputValue).toBe(40);
      expect(result.refrigerantTerms).toEqual([expect.objectContaining({ capacityKg: 40, leakRate: 0.02, leakedKg: 0.8, refillKg: 0, leakRateChoice: 'default' })]);
    });

    it('prices two equipment types of one gas, each at its own rate', async () => {
      const result = (await engine.compute(record(30, line({ equipmentType: 'chiller', capacityKg: 20 }), line({ equipmentType: 'split_air_conditioner', capacityKg: 10, leakRateChoice: 'alternative' })))) as CalculationResultV3;
      expect(result.normalizedValue).toBeCloseTo(20 * 0.02 + 10 * 0.1, 12);
      expect(result.parameterRows.map((r) => [r.equipmentType, r.isDefault])).toEqual([['chiller', true], ['split_air_conditioner', false]]);
    });

    it('prices a refill alone, and a capacity alone', async () => {
      const refill = (await engine.compute(record(0, line({ capacityKg: 0, refillKg: 2 })))) as CalculationResultV3;
      expect(refill.normalizedValue).toBe(2);
      const capacity = (await engine.compute(record(40, line()))) as CalculationResultV3;
      expect(capacity.refrigerantTerms?.[0].refillKg).toBe(0);
    });

    it.each(['monthly', 'quarterly', null, undefined])('refuses a record whose period is %s', async (reportingPeriod) => {
      expect(await code({ ...(record(40, line()) as object), reportingPeriod } as never)).toBe('reporting_period_not_annual');
    });

    it('refuses a value that is not the sum of the capacities, past rounding only', async () => {
      expect(await code(record(41, line()))).toBe('equipment_sum_mismatch');
      expect(await code(record(0.1 + 0.2, line({ capacityKg: 0.3 })))).toBeNull();
    });

    it('refuses an inherited unit that is not kg, on an edit that does not enforce the category map', async () => {
      expect(await engine.compute({ ...(record(40, line()) as object), unit: 'tonnes' } as never, { enforceCategoryUnit: false }).then(() => null, (e: { code?: string }) => e.code)).toBe('unit_not_for_category');
    });

    it('asks for the equipment after the library: no_factor first, then parameters_required', async () => {
      expect(await code({ ...fm200, value: 40 } as never)).toBe('parameters_required');
      useFactor(prisma, null);
      expect(await code({ ...fm200, value: 40 } as never)).toBe('no_factor');
    });

    it('answers a rate the release does not hold as a library defect', async () => {
      expect(await code(record(40, line({ equipmentType: 'refrigerator' })))).toBe('parameter_missing');
      expect(await code(record(40, line({ equipmentType: 'chiller', leakRateChoice: 'alternative' })))).toBe('parameter_missing');
    });

    it('prices a record outside the TR rules per kg, as before', async () => {
      useFactor(prisma, makeFactor({ release, category: 'Refrigerants', activityType: 'HFC-227ea', geographyCode: 'UK', reportingYear: 2025, scope: 1, normalizedUnit: 'kg', calorificBasis: 'not_applicable', factorValue: 3600, factorUnit: 'kgCO2e/kg' }));
      const result = (await engine.compute({ ...fm200, geographyCode: 'UK', value: 2, reportingPeriod: 'monthly' } as never)) as CalculationResultV3;
      expect(result.kgCo2e).toBe(7200);
      expect(result.refrigerantTerms).toBeNull();
    });
  });

  // UAT round 4, BUG-12: Fire Suppression is priced by the capacity method
  // exactly as Refrigerants is, from the supplementary fire edition's rows and
  // its three default leak rates (Decisions 2026-11-24 (fifth)).
  describe('fire suppression', () => {
    const base = { category: 'Fire Suppression', geographyCode: 'TR', reportingYear: 2025, unit: 'kg', reportingPeriod: 'annual' };
    const line = (over: Record<string, unknown> = {}) => ({ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default', ...over });
    const record = (activityType: string, value: number, ...lines: ReturnType<typeof line>[]) =>
      ({ ...base, activityType, value, parameters: { equipment: lines } }) as never;
    const priceBy = (activityType: string, factorValue: number) =>
      useFactor(prisma, makeFactor({
        id: `factor-fire-${activityType}`, release, category: 'Fire Suppression', activityType, geographyCode: 'TR', reportingYear: 2025, scope: 1,
        normalizedUnit: 'kg', calorificBasis: 'not_applicable', factorValue, factorUnit: 'kgCO2e/kg',
      }));

    beforeEach(() => {
      release = { ...release, id: 'release-fire-fixture' };
      prisma.library.parameters = [
        parameter('leak_rate', 'fire_extinguisher', 0.04, 'fraction'),
        parameter('leak_rate', 'fire_suppression_system', 0.02, 'fraction'),
        parameter('leak_rate', 'transformer_breaker', 0.0001, 'fraction'),
      ];
    });

    it('prices 40 kg of FM200 in a system with no refill at 2,880 kgCO2e, the rate recorded as the default', async () => {
      priceBy('HFC-227ea', 3600);
      const result = (await engine.compute(record('HFC-227ea', 40, line()))) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(2880, 8);
      expect(result.refrigerantTerms).toEqual([expect.objectContaining({ capacityKg: 40, leakRate: 0.02, leakedKg: 0.8, leakRateChoice: 'default' })]);
      expect(result.factorId).toBe('factor-fire-HFC-227ea');
    });

    it('prices 50 kg of FM200 with 35 kg refilled on the estimate plus the refill: 129,600 kgCO2e, no line marked', async () => {
      priceBy('HFC-227ea', 3600);
      const result = (await engine.compute(record('HFC-227ea', 50, line({ capacityKg: 50, refillKg: 35 })))) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(129600, 6);
      expect(result.refrigerantTerms).toEqual([expect.objectContaining({ capacityKg: 50, refillKg: 35 })]);
      expect(result.refrigerantTerms?.[0]).not.toHaveProperty('pricedBy');
    });

    it('prices 50 kg of CO2 extinguishers with 5 kg refilled at 7 kgCO2e (GV-9), 2 kgCO2e without the refill', async () => {
      priceBy('CO2', 1);
      const refilled = (await engine.compute(record('CO2', 50, line({ equipmentType: 'fire_extinguisher', capacityKg: 50, refillKg: 5 })))) as CalculationResultV3;
      expect(refilled.tCo2e.toFixed(6)).toBe('0.007000');
      const plain = (await engine.compute(record('CO2', 50, line({ equipmentType: 'fire_extinguisher', capacityKg: 50 })))) as CalculationResultV3;
      expect(plain.tCo2e.toFixed(6)).toBe('0.002000');
    });

    it('prices a 6 kg CO2 extinguisher at 0.24 kgCO2e (6 × 0.04 × 1)', async () => {
      priceBy('CO2', 1);
      const result = (await engine.compute(record('CO2', 6, line({ equipmentType: 'fire_extinguisher', capacityKg: 6 })))) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(0.24, 12);
      expect(result.refrigerantTerms).toEqual([expect.objectContaining({ equipmentType: 'fire_extinguisher', leakRate: 0.04 })]);
    });

    it('prices a 10 kg SF6 breaker at 25.2 kgCO2e (10 × 0.0001 × 25,200)', async () => {
      priceBy('SF6', 25200);
      const result = (await engine.compute(record('SF6', 10, line({ equipmentType: 'transformer_breaker', capacityKg: 10 })))) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(25.2, 9);
    });

    it('calculates a dry powder or foam record as 0 from its own row, with its factor, release and lines', async () => {
      priceBy('dry_powder_or_foam', 0);
      const result = (await engine.compute(record('dry_powder_or_foam', 12, line({ equipmentType: 'fire_extinguisher', capacityKg: 12 })))) as CalculationResultV3;
      expect(result.kgCo2e).toBe(0);
      expect(result.factorId).toBe('factor-fire-dry_powder_or_foam');
      expect(result.factorValue).toBe(0);
      expect(result.refrigerantTerms).toEqual([expect.objectContaining({ equipmentType: 'fire_extinguisher', capacityKg: 12, leakRate: 0.04 })]);
    });

    it('never reads a missing factor as zero: no row answers no_factor', async () => {
      useFactor(prisma, null);
      expect(await code(record('dry_powder_or_foam', 12, line({ equipmentType: 'fire_extinguisher', capacityKg: 12 })))).toBe('no_factor');
    });

    it.each(['monthly', 'quarterly'])('refuses a %s record: the leak rates are yearly', async (reportingPeriod) => {
      priceBy('CO2', 1);
      expect(await code({ ...(record('CO2', 6, line({ equipmentType: 'fire_extinguisher', capacityKg: 6 })) as object), reportingPeriod } as never)).toBe('reporting_period_not_annual');
    });

    it('refuses a record with no equipment line with parameters_required', async () => {
      priceBy('CO2', 1);
      expect(await code({ ...base, activityType: 'CO2', value: 6 } as never)).toBe('parameters_required');
    });

    it('answers a device the edition holds no rate for as a library defect', async () => {
      priceBy('CO2', 1);
      prisma.library.parameters = [parameter('leak_rate', 'fire_extinguisher', 0.04, 'fraction')];
      expect(await code(record('CO2', 10, line({ equipmentType: 'transformer_breaker', capacityKg: 10 })))).toBe('parameter_missing');
    });

    it.each(['R-410A', '__other_gas__', 'diesel'])('refuses a gas outside the category\'s list: %s', async (activityType) => {
      priceBy('CO2', 1);
      expect(await code(record(activityType, 6, line({ equipmentType: 'fire_extinguisher', capacityKg: 6 })))).toBe('activity_type_not_for_category');
    });

    it('lists the fire edition\'s leak rates beside a TR input', async () => {
      priceBy('CO2', 1);
      const result = await engine.releaseParameters({ category: 'Fire Suppression', activityType: 'CO2', geographyCode: 'TR', year: 2025 });
      expect(result.release?.id).toBe('release-fire-fixture');
      expect(result.parameters.map((p) => [p.equipmentType, p.value])).toEqual([
        ['fire_extinguisher', 0.04],
        ['fire_suppression_system', 0.02],
        ['transformer_breaker', 0.0001],
      ]);
    });
  });

  describe('releaseParameters: what Data Entry shows beside a TR input (LP4-02 PR4)', () => {
    const query = { category: 'Natural Gas', geographyCode: 'TR', year: 2025 };

    it('lists the Sm³ conversion\'s release parameters, with its release', async () => {
      const result = await engine.releaseParameters(query);
      expect(result.release?.id).toBe(release.id);
      expect(result.parameters).toEqual([
        { key: 'billed_gcv_max', equipmentType: null, value: 10427, unit: 'kcal/Sm3', isDefault: true, source: 'SPEC FIXTURE' },
        { key: 'billed_gcv_min', equipmentType: null, value: 8100, unit: 'kcal/Sm3', isDefault: true, source: 'SPEC FIXTURE' },
        { key: 'reference_gcv', equipmentType: null, value: 9155, unit: 'kcal/Sm3', isDefault: true, source: 'SPEC FIXTURE' },
        { key: 'reference_ncv', equipmentType: null, value: 8250, unit: 'kcal/Sm3', isDefault: true, source: 'SPEC FIXTURE' },
      ]);
      expect(prisma.factorParameter.findMany.mock.calls[0][0].where.releaseId).toBe(release.id);
    });

    it('lists a gas factor\'s leak rates, a default before its alternative', async () => {
      useFactor(prisma, makeFactor({
        release, category: 'Refrigerants', activityType: 'R-410A', geographyCode: 'TR', reportingYear: 2025, scope: 1,
        normalizedUnit: 'kg', calorificBasis: 'not_applicable', factorValue: 2256, factorUnit: 'kgCO2e/kg',
      }));
      prisma.library.parameters = [
        parameter('leak_rate', 'split_air_conditioner', 0.1, 'fraction', false),
        parameter('leak_rate', 'split_air_conditioner', 0.01, 'fraction'),
      ];
      const result = await engine.releaseParameters({ category: 'Refrigerants', activityType: 'R-410A', geographyCode: 'TR', year: 2025 });
      expect(result.parameters.map((p) => [p.equipmentType, p.value, p.isDefault])).toEqual([
        ['split_air_conditioner', 0.01, true],
        ['split_air_conditioner', 0.1, false],
      ]);
    });

    it.each([
      ['another geography', { ...query, geographyCode: 'UK' }],
      ['a category with no TR rule', { ...query, category: 'Electricity' }],
      ['a year no path covers', { ...query, year: 2024 }],
      ['a refrigerant with no gas chosen', { category: 'Refrigerants', geographyCode: 'TR', year: 2025 }],
      ['a type the category does not have', { ...query, category: 'Refrigerants', activityType: 'diesel' }],
    ])('answers %s with no release and no value', async (_case, asked) => {
      expect(await engine.releaseParameters(asked)).toEqual({ release: null, parameters: [] });
      expect(prisma.factorParameter.findMany).not.toHaveBeenCalled();
    });

    describe('a gas bill in kWh or MWh reads its factor\'s release (ng-kwh-form)', () => {
      // The factor and the Sm³ conversion in different releases, with different ratios.
      const own = () => {
        const factorRelease = makeRelease({ status: 'authoritative' });
        useFactor(prisma, makeFactor({
          release: factorRelease, category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'TR', reportingYear: 2025, scope: 1,
          normalizedUnit: 'kWh', calorificBasis: 'net', factorValue: 0.20215548,
        }));
        prisma.library.parameters = [
          ...prisma.library.parameters,
          { ...parameter('reference_ncv', null, 9000, 'kcal/Sm3'), releaseId: factorRelease.id },
          { ...parameter('reference_gcv', null, 10000, 'kcal/Sm3'), releaseId: factorRelease.id },
        ];
        return factorRelease;
      };
      const ratioOf = (rows: { key: string; value: number }[]) =>
        rows.find((p) => p.key === 'reference_ncv')!.value / rows.find((p) => p.key === 'reference_gcv')!.value;

      it.each(['kWh', 'MWh'])('%s answers with the factor\'s release, not the conversion\'s', async (unit) => {
        const factorRelease = own();
        const result = await engine.releaseParameters({ ...query, unit });
        expect(result.release?.id).toBe(factorRelease.id);
        expect(ratioOf(result.parameters)).toBeCloseTo(0.9, 12);
        expect(prisma.factorParameter.findMany.mock.calls[0][0].where.releaseId).toBe(factorRelease.id);
      });

      it.each([['no unit', undefined], ['Sm³', 'standard_cubic_metres'], ['m³', 'cubic_metres']])(
        '%s still answers with the Sm³ conversion\'s release',
        async (_case, unit) => {
          own();
          const result = await engine.releaseParameters({ ...query, ...(unit ? { unit } : {}) });
          expect(result.release?.id).toBe(release.id);
          expect(ratioOf(result.parameters)).toBeCloseTo(8250 / 9155, 12);
        },
      );

      it('shows the ratio the calculation of the same bill applies', async () => {
        own();
        const shown = ratioOf((await engine.releaseParameters({ ...query, unit: 'kWh' })).parameters);
        const priced = (await engine.compute({ ...gas, unit: 'kWh', value: 1000, parameters: { cvBasis: 'gross' } } as never)) as CalculationResultV3;
        expect(priced.parameters.find((p) => p.name === 'grossToNetRatio')?.value).toBeCloseTo(shown, 12);
      });

      it.each([
        ['UK natural gas in kWh', { ...query, geographyCode: 'UK', unit: 'kWh' }],
        ['TR therms, which the TR rules refuse', { ...query, unit: 'therms' }],
        ['TR GJ', { ...query, unit: 'gj' }],
      ])('answers %s with no release and no value', async (_case, asked) => {
        own();
        expect(await engine.releaseParameters(asked)).toEqual({ release: null, parameters: [] });
        expect(prisma.factorParameter.findMany).not.toHaveBeenCalled();
      });

      it('answers no release should the lookup ever hand a bill a conversion or a gross factor', async () => {
        // The direct-only lookup never does; the endpoint still refuses what the engine would.
        const real = engine.lookupFactorPath.bind(engine);
        const stub = (mutate: (path: Record<string, unknown>) => Record<string, unknown>) =>
          vi.spyOn(engine, 'lookupFactorPath').mockImplementation(async (...args) => {
            const path = await real(...args);
            return (path.ok ? mutate(path as never) : path) as never;
          });
        stub((path) => ({ ...path, conversion: prisma.library.conversions[0] }));
        expect(await engine.releaseParameters({ ...query, unit: 'kWh' })).toEqual({ release: null, parameters: [] });
        vi.restoreAllMocks();
        stub((path) => ({ ...path, factor: { ...(path.factor as object), calorificBasis: 'gross' } }));
        expect(await engine.releaseParameters({ ...query, unit: 'kWh' })).toEqual({ release: null, parameters: [] });
        vi.restoreAllMocks();
      });

      it('answers no release when only a gross factor covers the bill', async () => {
        useFactor(prisma, makeFactor({
          release, category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'TR', reportingYear: 2025, scope: 1,
          normalizedUnit: 'kWh', calorificBasis: 'gross', factorValue: 0.18,
        }));
        expect(await engine.releaseParameters({ ...query, unit: 'kWh' })).toEqual({ release: null, parameters: [] });
      });
    });

    it('never reads a placeholder where placeholders are refused', async () => {
      const strict = new CalculationsService(prisma as unknown as PrismaService, { allowPlaceholders: false });
      prisma.library.conversions[0] = makeConversion({
        release: makeRelease(), geographyCode: 'TR', reportingYear: 2025, dataYear: 2025,
        fromUnit: 'standard_cubic_metres', multiplier: 9.588333, calorificBasis: 'net',
      });
      expect(await strict.releaseParameters(query)).toEqual({ release: null, parameters: [] });
    });
  });
});

describe('CalculationsService.listSealedReleases (UAT round 2, S2)', () => {
  const sealed = new Date('2026-11-05T09:30:00.000Z');
  const releaseRow = (over: Record<string, unknown> = {}) => ({
    id: 'rel-tr',
    publisher: 'ETKB',
    title: 'Türkiye grid factors',
    edition: 'TONYAI-EF-TR-2026.11',
    ordinal: 1,
    status: 'authoritative',
    sourceUrl: 'https://example.invalid/source',
    licence: 'public',
    publishedAt: new Date('2026-11-04T00:00:00.000Z'),
    gwpSet: 'AR6',
    sealedAt: sealed,
    ...over,
  });
  const makeService = (rows: unknown[], policy: FactorPolicy = ALLOW_PLACEHOLDERS) => {
    const findMany = vi.fn(async () => rows);
    const prisma = { factorRelease: { findMany } };
    return { findMany, service: new CalculationsService(prisma as unknown as PrismaService, policy) };
  };

  it('reads sealed releases only, without reviewer, withdrawer or notes, in a stable order', async () => {
    const { findMany, service } = makeService([]);
    await service.listSealedReleases();
    expect(findMany).toHaveBeenCalledWith({
      where: { status: { in: ['authoritative', 'placeholder', 'fixture', 'withdrawn'] }, sealedAt: { not: null } },
      select: expect.objectContaining({ id: true, edition: true, status: true, sealedAt: true }),
      orderBy: [{ publisher: 'asc' }, { ordinal: 'asc' }],
    });
    const select = (findMany.mock.calls[0] as unknown as [{ select: Record<string, unknown> }])[0].select;
    for (const hidden of ['reviewedBy', 'reviewedAt', 'withdrawnBy', 'withdrawalReason', 'notes']) {
      expect(select).not.toHaveProperty(hidden);
    }
  });

  it('returns each release as its snapshot plus the ISO seal timestamp', async () => {
    const { service } = makeService([releaseRow()]);
    expect(await service.listSealedReleases()).toEqual([
      {
        id: 'rel-tr',
        publisher: 'ETKB',
        title: 'Türkiye grid factors',
        edition: 'TONYAI-EF-TR-2026.11',
        ordinal: 1,
        status: 'authoritative',
        sourceUrl: 'https://example.invalid/source',
        licence: 'public',
        publishedAt: '2026-11-04',
        gwpSet: 'AR6',
        sealedAt: '2026-11-05T09:30:00.000Z',
      },
    ]);
  });

  it('looks up current reference and withdrawn seal dates on customer deployments', async () => {
    const { service, findMany } = makeService([releaseRow({ status: 'withdrawn' })], { allowPlaceholders: false });
    expect(await service.listSealedReleases()).toMatchObject([{ status: 'withdrawn', sealedAt: sealed.toISOString() }]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sealedAt: { not: null }, status: { in: ['authoritative', 'withdrawn'] } },
    }));
  });

  it('never lists a row whose seal is missing, even if the query let one through', async () => {
    const { service } = makeService([releaseRow({ id: 'rel-unsealed', sealedAt: null })]);
    expect(await service.listSealedReleases()).toEqual([]);
  });
});

describe('CalculationsService.compute — an Electricity self-generation block (self-gen-model)', () => {
  let prisma: FactorPrismaMock;
  let engine: CalculationsService;

  // FIXTURE, not the authoritative value: a TR 2025 grid factor of 0.434
  // kgCO2e/kWh mirroring the ETKB row of the loaded TR release. The golden
  // vectors run against the real release in tr-factor-package.int.spec.ts.
  const TR_2025_GRID_FIXTURE = 0.434;
  const UK_GRID_FIXTURE = 0.207;

  const grid = { category: 'Electricity', geographyCode: 'TR', reportingYear: 2025, value: 600_000, unit: 'kWh' };
  // Typed as the engine reads it; a malformed field is the point of some cases.
  const block = (over: Record<string, unknown> = {}) =>
    ({ generationTopology: 'A', selfGenerationSource: 'solar', selfGeneratedKwh: 400_000, ...over }) as ElectricityRecordParameters;
  const refusal = (input: Parameters<CalculationsService['compute']>[0]) =>
    engine.compute(input).then(
      () => null,
      (e: unknown) => ({
        error: e,
        status: (e as { getStatus?: () => number }).getStatus?.(),
        body: (e as { getResponse?: () => { code?: string; params?: Record<string, string> } }).getResponse?.(),
      }),
    );

  beforeEach(() => {
    prisma = createFactorPrismaMock();
    engine = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS);
    const tr = makeRelease({ status: 'authoritative', edition: 'TR-2025-FIXTURE' });
    const uk = makeRelease({ status: 'authoritative', edition: 'UK-FIXTURE' });
    useFactor(
      prisma,
      makeFactor({ release: tr, geographyCode: 'TR', reportingYear: 2025, factorValue: TR_2025_GRID_FIXTURE, source: 'SPEC FIXTURE (mirrors ETKB 2025)' }),
      makeFactor({ release: uk, geographyCode: 'UK', reportingYear: 2025, factorValue: UK_GRID_FIXTURE, source: 'SPEC FIXTURE' }),
    );
  });

  describe('refusals, each an input refusal before any factor lookup', () => {
    it.each([
      ['generationTopology', { exportedToGridKwh: 10 }],
      ['generationTopology', { selfGenerationSource: 'solar', selfGeneratedKwh: 1 }],
      ['selfGenerationSource', { generationTopology: 'A', selfGeneratedKwh: 400_000 }],
      ['selfGeneratedKwh', { generationTopology: 'A', selfGenerationSource: 'wind' }],
    ])('parameters_required naming %s', async (input, parameters) => {
      const r = await refusal({ ...grid, parameters: parameters as ElectricityRecordParameters });
      expect(r?.error).toBeInstanceOf(CalculationInputError);
      expect(r?.status).toBe(400);
      expect(r?.body).toEqual(expect.objectContaining({ code: 'parameters_required', params: { input } }));
      expect(prisma.emissionFactor.findMany).not.toHaveBeenCalled();
    });

    it.each(['B', 'C'])('parameters_not_applicable for topology %s, in TR and outside it', async (generationTopology) => {
      for (const geographyCode of ['TR', 'UK']) {
        const r = await refusal({ ...grid, geographyCode, parameters: block({ generationTopology }) });
        expect(r?.status).toBe(400);
        expect(r?.body?.code).toBe('parameters_not_applicable');
      }
      expect(prisma.emissionFactor.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ['exports above the generation', block({ exportedToGridKwh: 400_001 })],
      ['a gas key', { ncvKcalPerSm3: 8250 }],
      ['a gas key beside a block', block({ cvBasis: 'net' })],
      ['an equipment list', { equipment: [] }],
      ['a generation that is not a number', block({ selfGeneratedKwh: '400000' })],
      ['a negative export', block({ exportedToGridKwh: -1 })],
      // The DTO's and the CHECK's named values and bounds, held by the engine too (security-rls N1).
      ['an unknown source', block({ selfGenerationSource: 'coal' })],
      ['a source that is a number', block({ selfGenerationSource: 5 })],
      ['an unknown topology', block({ generationTopology: 'D' })],
      ['a facility consumption of 0', block({ facilityConsumptionKwh: 0 })],
      ['a generation past the CHECK\'s bound', block({ selfGeneratedKwh: 1e308 })],
      ['a non-finite generation', block({ selfGeneratedKwh: Number.POSITIVE_INFINITY })],
      // Raw keys are checked before null fields are dropped (review of 2c427ed8).
      ['a gas key whose value is null', { ncvKcalPerSm3: null }],
      ['an unknown key whose value is null, beside a block', block({ avoidedKgCo2e: null })],
      ['a list', [] as unknown as ElectricityRecordParameters],
    ])('record_parameters_invalid for %s', async (_what, parameters) => {
      const r = await refusal({ ...grid, parameters: parameters as never });
      expect(r?.error).toBeInstanceOf(CalculationInputError);
      expect(r?.status).toBe(400);
      expect(r?.body?.code).toBe('record_parameters_invalid');
      expect(prisma.emissionFactor.findMany).not.toHaveBeenCalled();
    });
  });

  it('accepts a valid block outside TR, priced exactly as the record without it', async () => {
    const uk = { ...grid, geographyCode: 'UK' };
    const plain = (await engine.compute(uk)) as CalculationResultV3;
    const withBlock = (await engine.compute({ ...uk, parameters: block() })) as CalculationResultV3;
    expect(withBlock.kgCo2e).toBe(plain.kgCo2e);
    expect(withBlock.factorId).toBe(plain.factorId);
    expect(withBlock.geographyCode).toBe('UK');
    expect(withBlock.kgCo2e).toBeCloseTo(600_000 * UK_GRID_FIXTURE, 6);
  });

  describe('the price is blind to the block', () => {
    const blocks = [
      block(),
      block({ selfGenerationSource: 'natural_gas_chp', selfGeneratedKwh: 0 }),
      block({ selfGenerationSource: 'diesel_generator', exportedToGridKwh: 400_000 }),
      block({ selfGenerationSource: 'wind', selfGeneratedKwh: 5_000_000, exportedToGridKwh: 4_999_999, facilityConsumptionKwh: 1 }),
      block({ exportedToGridKwh: 50_000, facilityConsumptionKwh: 1_000_000 }),
    ];
    const figure = (r: CalculationResultV3) => ({
      kgCo2e: r.kgCo2e,
      tCo2e: r.tCo2e,
      factorId: r.factorId,
      factorValue: r.factorValue,
      normalizedValue: r.normalizedValue,
      normalizedUnit: r.normalizedUnit,
      conversionApplied: r.conversionApplied,
      conversionFactor: r.conversionFactor,
      conversion: r.conversion,
      scope: r.scope,
      scope2Method: r.scope2Method,
      methodology: r.methodology,
    });

    it.each([
      ['kWh', 600_000],
      ['MWh', 600],
    ])('in %s: figure, factor, conversion and scope equal the plain record\'s', async (unit, value) => {
      const plain = (await engine.compute({ ...grid, unit, value })) as CalculationResultV3;
      expect(plain.kgCo2e).toBeCloseTo(260_400, 6);
      expect(plain.scope).toBe(2);
      for (const parameters of blocks) {
        const result = (await engine.compute({ ...grid, unit, value, parameters })) as CalculationResultV3;
        expect(figure(result), JSON.stringify(parameters)).toEqual(figure(plain));
      }
    });

    it('GV-SG-1 on the fixture: 600,000 kWh imported with 400,000 kWh of solar is 260,400 kg in Scope 2', async () => {
      const result = (await engine.compute({ ...grid, parameters: block({ facilityConsumptionKwh: 1_000_000 }) })) as CalculationResultV3;
      expect(Math.abs(result.kgCo2e - 260_400) / 260_400).toBeLessThan(0.005);
      expect(result.scope).toBe(2);
    });

    it('a 600 MWh record keeps its generated kWh as kWh, unscaled', async () => {
      const result = (await engine.compute({ ...grid, unit: 'MWh', value: 600, parameters: block() })) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(260_400, 6);
      expect(result.parameters).toEqual([{ name: 'selfGeneratedKwh', value: 400_000, origin: 'user' }]);
    });
  });

  describe('the snapshot echoes the numbers, at schema 3', () => {
    it('lists the three values by name, in order, with origin user, and names neither topology nor source', async () => {
      const result = (await engine.compute({
        ...grid,
        // Keys out of order: the echo's order is fixed, not the object's.
        parameters: { facilityConsumptionKwh: 1_000_000, exportedToGridKwh: 50_000, ...block() },
      })) as CalculationResultV3;
      expect(result.snapshotSchema).toBe(3);
      expect(result.parameters).toEqual([
        { name: SELF_GENERATED_KWH_INPUT, value: 400_000, origin: 'user' },
        { name: EXPORTED_TO_GRID_KWH_INPUT, value: 50_000, origin: 'user' },
        { name: FACILITY_CONSUMPTION_KWH_INPUT, value: 1_000_000, origin: 'user' },
      ]);
      expect([SELF_GENERATED_KWH_INPUT, EXPORTED_TO_GRID_KWH_INPUT, FACILITY_CONSUMPTION_KWH_INPUT]).toEqual([
        'selfGeneratedKwh', 'exportedToGridKwh', 'facilityConsumptionKwh',
      ]);
      expect(JSON.stringify(result)).not.toMatch(/generationTopology|selfGenerationSource|solar/);
      expect(result.parameterRows).toEqual([]);
    });

    it('lists selfGeneratedKwh only for a block with the required fields only, and skips null optionals', async () => {
      for (const parameters of [block(), block({ exportedToGridKwh: null, facilityConsumptionKwh: null })]) {
        const result = (await engine.compute({ ...grid, parameters })) as CalculationResultV3;
        expect(result.parameters).toEqual([{ name: 'selfGeneratedKwh', value: 400_000, origin: 'user' }]);
      }
    });

    it('keeps an empty input list for a record without a block, or with a block of nulls', async () => {
      for (const parameters of [undefined, null, {}, { generationTopology: null, selfGenerationSource: null, selfGeneratedKwh: null }]) {
        const result = (await engine.compute({ ...grid, parameters: parameters as never })) as CalculationResultV3;
        expect(result.snapshotSchema).toBe(3);
        expect(result.parameters).toEqual([]);
        expect(result.kgCo2e).toBeCloseTo(260_400, 6);
      }
    });
  });
});

// calc-engine-v2-1-conformance, task 3.4 (specification v2.1 §2.4; design
// decision 3): gas-network leakage priced with the company's composition.
describe('CalculationsService.compute — gas-network leakage by company (specification v2.1 §2.4)', () => {
  let prisma: FactorPrismaMock & { networkGasComposition: { findFirst: ReturnType<typeof vi.fn> } };
  let engine: CalculationsService;
  const release = makeRelease({ id: 'release-leakage-fixture', status: 'authoritative', edition: 'LEAKAGE FIXTURE' });
  const DEFAULT_FACTOR = (273 / 288) * 0.7409 * 0.92 * 29.8;
  const parameter = (key: string, value: number, unit: string) => ({
    id: `${key}-fixture`, releaseId: release.id, key, subject: null, value, unit, isDefault: true,
    source: 'SPEC FIXTURE — v2.1 §2.4', methodology: null, release: { edition: release.edition },
  });
  const composition = new Map<string, { densityKgPerSm3: number; methaneShare: number }>();
  const leakage = (over: Record<string, unknown> = {}) =>
    ({ category: 'Fugitive Gas', geographyCode: 'TR', reportingYear: 2025, value: 100, unit: 'standard_cubic_metres', subsidiaryId: 'company-a', ...over }) as never;
  // The organisation is the server's option, never an input field (review of fbe36698).
  const IN_ORG = { organisationId: 'org-a' } as const;

  beforeEach(() => {
    composition.clear();
    prisma = Object.assign(createFactorPrismaMock(), {
      networkGasComposition: {
        // Every company here is org-a's: a read in another organisation finds nothing.
        findFirst: vi.fn(async (args: { where: { subsidiaryId: string; reportingYear: number; organisationId: string } }) => {
          const { subsidiaryId, reportingYear, organisationId } = args.where;
          const row = organisationId === 'org-a' ? composition.get(`${subsidiaryId}|${reportingYear}`) : undefined;
          return row ? { subsidiaryId, reportingYear, ...row } : null;
        }),
      },
    });
    engine = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS);
    useFactor(prisma, ...[2024, 2025].map((reportingYear) => makeFactor({
      id: `factor-leakage-${reportingYear}`, release, category: 'Fugitive Gas', activityType: 'gas_network_leakage', geographyCode: 'TR',
      reportingYear, dataYear: reportingYear, scope: 1, normalizedUnit: 'standard_cubic_metres', calorificBasis: 'not_applicable',
      factorValue: Number(DEFAULT_FACTOR.toPrecision(16)), factorUnit: 'kgCO2e/Sm³',
    })));
  });

  it('prices a release without the default composition by its factor alone, byte-identical to the snapshot before the rule', async () => {
    composition.set('company-a|2025', { densityKgPerSm3: 0.75, methaneShare: 0.96 });
    const result = await engine.compute(leakage(), IN_ORG);
    await expect(`${JSON.stringify(result, null, 2)}\n`).toMatchFileSnapshot('./leakage-without-composition.snapshot.json');
    // The company's values are not even read without the defaults.
    expect(prisma.networkGasComposition.findFirst).not.toHaveBeenCalled();
  });

  describe('with the release\'s default composition', () => {
    beforeEach(() => {
      prisma.library.parameters = [parameter('network_gas_density', 0.7409, 'kg/Sm3'), parameter('network_gas_methane_share', 0.92, 'fraction')];
    });

    it('prices a company with no composition of its own at the default, citing both parameters (1,925.46 kgCO2e)', async () => {
      const result = (await engine.compute(leakage(), IN_ORG)) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(1925.46, 2);
      expect(result.kgCo2e).toBeCloseTo(100 * (273 / 288) * 0.7409 * 0.92 * 29.8, 10);
      expect(result).toMatchObject({ normalizedValue: 100, conversionApplied: false });
      expect(result).not.toHaveProperty('conversionFactor');
      expect(result.parameters).toEqual([
        { name: NETWORK_GAS_DENSITY_INPUT, value: 0.7409, origin: 'default' },
        { name: NETWORK_GAS_METHANE_SHARE_INPUT, value: 0.92, origin: 'default' },
      ]);
      expect(result.parameterRows.map((r) => [r.key, r.value, r.releaseId])).toEqual([
        ['network_gas_density', 0.7409, release.id],
        ['network_gas_methane_share', 0.92, release.id],
      ]);
    });

    it('prices a company with its own 2025 composition of 0.75 and 0.96 at 2,033.85 kgCO2e, the values recorded as the company\'s', async () => {
      composition.set('company-a|2025', { densityKgPerSm3: 0.75, methaneShare: 0.96 });
      const result = (await engine.compute(leakage(), IN_ORG)) as CalculationResultV3;
      expect(result.kgCo2e).toBeCloseTo(2033.85, 2);
      expect(Math.abs(result.kgCo2e - 100 * (273 / 288) * 0.75 * 0.96 * 29.8) / result.kgCo2e).toBeLessThan(1e-14);
      const ratio = (0.75 * 0.96) / (0.7409 * 0.92);
      expect(result).toMatchObject({ inputValue: 100, conversionApplied: true });
      expect(result.normalizedValue).toBeCloseTo(100 * ratio, 12);
      expect(result.conversionFactor).toBeCloseTo(ratio, 14);
      expect(result.conversionBasis).toMatch(/0\.75 kg\/Sm³ and methane share 0\.96/);
      expect(result.parameters).toEqual([
        { name: NETWORK_GAS_DENSITY_INPUT, value: 0.75, origin: 'company_profile' },
        { name: NETWORK_GAS_METHANE_SHARE_INPUT, value: 0.96, origin: 'company_profile' },
      ]);
      expect(prisma.networkGasComposition.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { subsidiaryId: 'company-a', reportingYear: 2025, organisationId: 'org-a', active: true },
      }));
    });

    it('prices a year the company holds no composition for, and another company, at the default', async () => {
      composition.set('company-a|2025', { densityKgPerSm3: 0.75, methaneShare: 0.96 });
      // Another year, another company, no company, and the company read in an
      // organisation it has left, or with none (review of 75f16994).
      for (const [input, organisationId] of [
        [leakage({ reportingYear: 2024 }), 'org-a'], [leakage({ subsidiaryId: 'company-b' }), 'org-a'], [leakage({ subsidiaryId: undefined }), 'org-a'],
        [leakage(), 'org-b'], [leakage(), null],
      ] as const) {
        const result = (await engine.compute(input, { organisationId })) as CalculationResultV3;
        expect(result.kgCo2e).toBeCloseTo(1925.457094, 5);
        expect(result.parameters.map((p) => p.origin)).toEqual(['default', 'default']);
      }
    });

    it('meets golden value 8 and GV-7: 84,783.36 Sm³ at the default is 1,632.467220 t', async () => {
      const result = (await engine.compute(leakage({ value: 84783.36 }), IN_ORG)) as CalculationResultV3;
      expect(result.tCo2e.toFixed(6)).toBe('1632.467220');
      expect(Math.abs(result.kgCo2e - 1632467.22) / 1632467.22).toBeLessThan(0.005);
    });

    it('refuses a record that names a density or a methane share', async () => {
      const code = (parameters: object) =>
        engine.compute(leakage({ parameters }), IN_ORG).then(() => null, (e: { code?: string }) => e.code);
      expect(await code({ networkGasDensityKgPerSm3: 0.75 })).toBe('parameters_not_applicable');
      expect(await code({ volumeCorrectionFactor: 1 })).toBe('parameters_not_applicable');
      expect(prisma.networkGasComposition.findFirst).not.toHaveBeenCalled();
    });

    it('refuses a release holding one default without the other as a library defect', async () => {
      prisma.library.parameters = [parameter('network_gas_density', 0.7409, 'kg/Sm3')];
      const failure = await engine.compute(leakage(), IN_ORG).then(() => null, (e: unknown) => e);
      expect(failure).toBeInstanceOf(FactorLibraryConflictError);
      expect((failure as { code: string }).code).toBe('parameter_missing');
    });
  });
});

// calc-engine-v2-1-conformance, task 6.1: specification v2.1 §3's nine
// reference vectors through the engine, to six decimals of a tonne, on the
// rows of the release files themselves (the two errata and the ETKB release).
describe('CalculationsService.compute — the reference vectors of specification v2.1 §3', () => {
  const RELEASES = resolve(__dirname, '../../../../packages/db/factor-releases');
  const file = (path: string) => JSON.parse(readFileSync(resolve(RELEASES, path), 'utf8')) as FactorReleaseImport;
  let engine: CalculationsService;

  beforeEach(() => {
    const prisma = Object.assign(createFactorPrismaMock(), {
      networkGasComposition: { findUnique: vi.fn(async () => null) },
    });
    for (const [n, path] of ['tr-2026-11-v2-1/ipcc.json', 'tr-2026-11/etkb.json', 'tr-fire-2026-11-v2-1/ipcc-fire.json'].entries()) {
      const { release: meta, factors, conversions, parameters } = file(path);
      const release = makeRelease({
        id: `release-v21-${n}`, publisher: meta.publisher, title: meta.title, edition: meta.edition, ordinal: meta.ordinal,
        status: 'authoritative', gwpSet: meta.gwpSet,
      });
      prisma.library.factors.push(...factors.map((row) => makeFactor({ ...(row as Partial<FactorRow>), release })));
      prisma.library.conversions.push(...conversions.map((row) => makeConversion({ ...(row as Partial<ConversionRow>), release })));
      prisma.library.parameters.push(...parameters.map((row, i) => ({
        id: `parameter-${n}-${i}`, releaseId: release.id, ...row, release: { edition: release.edition },
      })));
    }
    engine = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS);
  });

  const tonnes = async (input: Record<string, unknown>) => {
    const result = (await engine.compute({ geographyCode: 'TR', reportingYear: 2025, ...input } as never)) as CalculationResultV3;
    return result.tCo2e.toFixed(6);
  };
  const line = (equipmentType: string, capacityKg: number, refillKg = 0) =>
    ({ equipment: [{ equipmentType, capacityKg, refillKg, leakRateChoice: 'default' }] });

  it.each([
    ['GV-1 grid electricity 2025', { category: 'Electricity', value: 4180.559066, unit: 'kWh' }, '1.814363'],
    ['GV-2 grid electricity 2024', { category: 'Electricity', value: 4180.559066, unit: 'kWh', reportingYear: 2024 }, '1.847807'],
    // Specification v2.1's formula. v3.1 refuses this shape (D-20261230-05), so it
    // holds for the former rule alone, which this engine runs with no capability.
    ['GV-3 natural gas with a billed GCV of 9,349.174, under the former rule', {
      category: 'Natural Gas', value: 73.95310345, unit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3: 9349.174 },
    }, '0.140369'],
    ['GV-4 natural gas at the default NCV', { category: 'Natural Gas', value: 100, unit: 'standard_cubic_metres' }, '0.193833'],
    ['GV-5 on-road petrol', { category: 'Mobile Combustion', activityType: 'on_road_petrol', value: 15973.75, unit: 'litres' }, '36.864618'],
    ['GV-6 on-road diesel', { category: 'Mobile Combustion', activityType: 'on_road_diesel', value: 3784.51, unit: 'litres' }, '10.090240'],
    ['GV-7 gas-network leakage', { category: 'Fugitive Gas', value: 84783.36, unit: 'standard_cubic_metres', subsidiaryId: 'company-a' }, '1632.467220'],
    ['GV-8 a fixed FM200 system of 40 kg', {
      category: 'Fire Suppression', activityType: 'HFC-227ea', value: 40, unit: 'kg', reportingPeriod: 'annual',
      parameters: line('fire_suppression_system', 40),
    }, '2.880000'],
    ['GV-9 CO2 extinguishers of 50 kg with a refill of 5 kg', {
      category: 'Fire Suppression', activityType: 'CO2', value: 50, unit: 'kg', reportingPeriod: 'annual',
      parameters: line('fire_extinguisher', 50, 5),
    }, '0.007000'],
    ['GV-9 without the refill', {
      category: 'Fire Suppression', activityType: 'CO2', value: 50, unit: 'kg', reportingPeriod: 'annual',
      parameters: line('fire_extinguisher', 50),
    }, '0.002000'],
  ])('%s', async (_name, input, expected) => {
    expect(await tonnes(input)).toBe(expected);
  });

  it('meets GV-5 and GV-6 by the chain, not by a six-decimal combined factor (36.864620, 10.090242)', async () => {
    expect(await tonnes({ category: 'Mobile Combustion', activityType: 'on_road_petrol', value: 15973.75, unit: 'litres' })).not.toBe('36.864620');
    expect(await tonnes({ category: 'Mobile Combustion', activityType: 'on_road_diesel', value: 3784.51, unit: 'litres' })).not.toBe('10.090242');
    expect((15973.75 * 2.307825 / 1000).toFixed(6)).toBe('36.864620');
  });
});

// feat-natural-gas-v31, tasks 3.1 and 3.2: Türkiye natural gas under both rules.
describe('CalculationsService.compute — Türkiye natural gas by rule version', () => {
  const release = makeRelease({ id: 'release-tr-gas', status: 'authoritative', edition: 'TR GAS FIXTURE', ordinal: 202611, publisher: 'SPEC FIXTURE' });
  const ukRelease = makeRelease({ id: 'release-uk-gas', status: 'authoritative', edition: 'UK GAS FIXTURE', ordinal: 202506, publisher: 'SPEC FIXTURE' });
  const parameter = (key: string, value: number) => ({
    id: `${key}-tr-gas`, releaseId: release.id, key, subject: null, value, unit: 'kcal/Sm3', isDefault: true,
    source: 'SPEC FIXTURE', methodology: null, release: { edition: release.edition },
  });
  let prisma: FactorPrismaMock;
  let engine: CalculationsService;

  beforeEach(() => {
    prisma = createFactorPrismaMock();
    const row = { category: 'Natural Gas', activityType: 'natural_gas', scope: 1, normalizedUnit: 'kWh' } as const;
    useFactor(
      prisma,
      makeFactor({ ...row, id: 'factor-tr-gas', release, geographyCode: 'TR', reportingYear: 2026, dataYear: 2026, calorificBasis: 'net', factorValue: 0.20215548 }),
      makeFactor({ ...row, id: 'factor-uk-gas', release: ukRelease, geographyCode: 'UK', reportingYear: 2026, dataYear: 2026, calorificBasis: 'gross', factorValue: 0.18 }),
    );
    prisma.library.conversions = [
      makeConversion({ id: 'conversion-tr-gas', release, geographyCode: 'TR', reportingYear: 2026, dataYear: 2026, fromUnit: 'standard_cubic_metres', multiplier: 9.588333, calorificBasis: 'net' }),
      makeConversion({ id: 'conversion-uk-gas', release: ukRelease, geographyCode: 'UK', reportingYear: 2026, dataYear: 2026, fromUnit: 'cubic_metres', multiplier: 11.36, calorificBasis: 'gross' }),
    ];
    prisma.library.parameters = [
      parameter('reference_ncv', 8250), parameter('reference_gcv', 9155), parameter('billed_gcv_min', 8100), parameter('billed_gcv_max', 10427),
    ];
    engine = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS);
  });

  const gas = (value: number, unit: string, parameters?: Record<string, unknown>, geographyCode = 'TR') =>
    ({ category: 'Natural Gas', geographyCode, reportingYear: 2026, value, unit, parameters }) as never;

  // The engine's whole output before the v3.1 chains were written. The v2.1 rule
  // must keep all of them; v3.1 changes gross energy alone.
  const RECORDED = {
    'm3-blank': gas(1000, 'cubic_metres', { volumeCorrectionFactor: 1.2 }),
    'sm3-plain': gas(100, 'standard_cubic_metres'),
    'sm3-at-8250': gas(100, 'standard_cubic_metres', { ncvKcalPerSm3: 8250 }),
    'net-kwh': gas(12000, 'kWh', { cvBasis: 'net' }),
    'net-mwh': gas(12, 'MWh', { cvBasis: 'net' }),
    'gross-kwh': gas(12000, 'kWh', { cvBasis: 'gross' }),
    'uk-m3': gas(1000, 'cubic_metres', undefined, 'UK'),
    'uk-kwh': gas(1000, 'kWh', undefined, 'UK'),
  } as const;

  const recorded = JSON.parse(readFileSync(resolve(__dirname, 'gas-before-v31.snapshot.json'), 'utf8')) as Record<string, unknown>;

  it.each(Object.entries(RECORDED))('v2.1 keeps the recorded calculation of %s', async (name, input) => {
    expect(JSON.stringify(await engine.compute(input))).toBe(JSON.stringify(recorded[name]));
  });

  it.each(Object.entries(RECORDED).filter(([name]) => name !== 'gross-kwh'))('v3.1 keeps the recorded calculation of %s, field by field', async (name, input) => {
    expect(JSON.stringify(await engine.compute(input, { gasRule: 'v3.1' }))).toBe(JSON.stringify(recorded[name]));
  });

  const v31 = async (input: never) => (await engine.compute(input, { gasRule: 'v3.1' })) as CalculationResultV3;
  const inputsOf = (result: CalculationResultV3) => Object.fromEntries(result.parameters.map((p) => [p.name, [p.value, p.origin]]));
  const refusal = (input: never, gasRule: 'v2.1' | 'v3.1' = 'v3.1') =>
    engine.compute(input, { gasRule }).then(
      () => null,
      (e: { code?: string; getResponse?: () => { params?: unknown } }) => ({ code: e.code, params: e.getResponse?.().params }),
    );

  it('takes the rule from the environment, and from no other place', async () => {
    const input = gas(1000, 'cubic_metres', { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 });
    const enabled = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS, new Set(['natural_gas_v31'] as const));
    expect([engine.gasRule, enabled.gasRule]).toEqual(['v2.1', 'v3.1']);
    expect(((await enabled.compute(input)) as CalculationResultV3).tCo2e.toFixed(6)).toBe('2.388248');
    expect(((await engine.compute(input)) as CalculationResultV3).tCo2e).toBeLessThan(2.326);
  });

  it('normalises a billed m³: 1,232.113599 Sm³ and 2.388248 t, every value named', async () => {
    const result = await v31(gas(1000, 'cubic_metres', { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 }));
    expect(result.tCo2e.toFixed(6)).toBe('2.388248');
    const inputs = inputsOf(result);
    expect(inputs).toEqual({
      billedGcvKcalPerSm3: [9400, 'user'],
      ncvKcalPerSm3: [8250, 'default'],
      volumeCorrectionFactor: [1.2, 'user'],
      correctedVolumeStdM3: [1200, 'derived'],
      normalisedVolumeSm3: [expect.closeTo(1232.113599, 6), 'derived'],
    });
    // The named values reproduce the figure, and the row prices the Sm³ unchanged.
    expect((inputs.normalisedVolumeSm3[0] as number) * 9.588333 * 0.20215548 / 1000).toBeCloseTo(result.tCo2e, 12);
    expect(result.conversion?.multiplier).toBe(9.588333);
    expect(result.conversionFactor! * 1000).toBeCloseTo(result.normalizedValue, 8);
    expect(result.parameterRows.map((r) => r.key)).toEqual(['reference_ncv', 'reference_gcv', 'billed_gcv_min', 'billed_gcv_max']);
    // Reports group factors by this text, so it holds no value a person typed.
    expect(result.conversionBasis).toBe(((await v31(gas(100, 'standard_cubic_metres')))).conversionBasis);
  });

  it('prices std m³ as the same metered volume, and names no corrected volume it did not derive', async () => {
    const metered = await v31(gas(1000, 'cubic_metres', { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 }));
    const corrected = await v31(gas(1200, 'corrected_cubic_metres', { billedGcvKcalPerSm3: 9400 }));
    expect(corrected.kgCo2e).toBe(metered.kgCo2e);
    expect(Object.keys(inputsOf(corrected))).toEqual(['billedGcvKcalPerSm3', 'ncvKcalPerSm3', 'normalisedVolumeSm3']);
    expect(corrected.inputUnit).toBe('corrected_cubic_metres');
  });

  it('reads a blank billed value as the reference, and says so on std m³', async () => {
    for (const [unit, own] of [['cubic_metres', { volumeCorrectionFactor: 1.2 }], ['corrected_cubic_metres', {}]] as const) {
      const blank = await v31(gas(1000, unit, own));
      const stated = await v31(gas(1000, unit, { ...own, billedGcvKcalPerSm3: 9155 }));
      expect(blank.kgCo2e, unit).toBe(stated.kgCo2e);
    }
    expect(inputsOf(await v31(gas(1000, 'corrected_cubic_metres'))).billedGcvKcalPerSm3).toEqual([9155, 'default']);
  });

  it('gives more energy for a richer gas, at every step of the accepted range', async () => {
    for (const [unit, own] of [['cubic_metres', { volumeCorrectionFactor: 1.2 }], ['corrected_cubic_metres', {}]] as const) {
      const figures: number[] = [];
      for (const billedGcvKcalPerSm3 of [8100, 8250, 9155, 9400, 10427]) figures.push((await v31(gas(1000, unit, { ...own, billedGcvKcalPerSm3 }))).kgCo2e);
      expect(figures, unit).toEqual([...figures].sort((a, b) => a - b));
      expect(new Set(figures).size, unit).toBe(figures.length);
    }
  });

  it('converts gross energy through the invoice constant: 1,127.819549 Sm³ and 2.186091 t', async () => {
    const kwh = await v31(gas(12000, 'kWh', { cvBasis: 'gross' }));
    expect(kwh.tCo2e.toFixed(6)).toBe('2.186091');
    expect(inputsOf(kwh)).toEqual({
      grossKwhPerSm3: [10.64, 'default'],
      normalisedVolumeSm3: [expect.closeTo(1127.819549, 6), 'derived'],
      grossToNetRatio: [expect.closeTo((8250 * 4.184) / 3600 / 10.64, 12), 'derived'],
    });
    expect(kwh.conversion).toBeNull();
    expect(kwh.parameterRows.map((r) => r.key)).toEqual(['reference_ncv']);
    expect(kwh.conversionBasis).toMatch(/10\.64 kWh per Sm³.*specification v3\.1 §1 \(D-20261230-05\)/);
    expect(kwh.conversionBasis).not.toMatch(/12000|1127/);
    const mwh = await v31(gas(12, 'MWh', { cvBasis: 'gross' }));
    expect(mwh.kgCo2e).toBeCloseTo(kwh.kgCo2e, 9);
    expect(inputsOf(mwh).normalisedVolumeSm3).toEqual([expect.closeTo(1127.819549, 6), 'derived']);
  });

  it('applies the correction factor once, and never assumes one', async () => {
    const at = async (volumeCorrectionFactor: number) => (await v31(gas(1000, 'cubic_metres', { volumeCorrectionFactor, billedGcvKcalPerSm3: 9400 }))).kgCo2e;
    expect(await at(2)).toBeCloseTo(2 * (await at(1)), 8);
    expect((await refusal(gas(1000, 'cubic_metres', { billedGcvKcalPerSm3: 9400 })))?.code).toBe('no_conversion');
    for (const volumeCorrectionFactor of [0.74, 30.01]) {
      for (const billedGcvKcalPerSm3 of [undefined, 9400]) {
        expect((await refusal(gas(1000, 'cubic_metres', { volumeCorrectionFactor, billedGcvKcalPerSm3 })))?.code).toBe('volume_correction_out_of_range');
      }
    }
  });

  it('keeps the release\'s range for a billed value on both volumes', async () => {
    for (const billedGcvKcalPerSm3 of [8099.9, 10427.1]) {
      expect((await refusal(gas(1, 'cubic_metres', { volumeCorrectionFactor: 1, billedGcvKcalPerSm3 })))?.code).toBe('billed_gcv_out_of_range');
      expect((await refusal(gas(1, 'corrected_cubic_metres', { billedGcvKcalPerSm3 })))?.code).toBe('billed_gcv_out_of_range');
    }
  });

  it('stores no figure that is not finite, and none from a value too large', async () => {
    expect(await refusal(gas(1e308, 'cubic_metres', { volumeCorrectionFactor: 30, billedGcvKcalPerSm3: 9400 }))).not.toBeNull();
    expect(await refusal(gas(1e308, 'MWh', { cvBasis: 'gross' }))).not.toBeNull();
    const zero = await v31(gas(0, 'corrected_cubic_metres', { billedGcvKcalPerSm3: 9400 }));
    expect([zero.kgCo2e, inputsOf(zero).normalisedVolumeSm3[0]]).toEqual([0, 0]);
  });

  const AMBIGUOUS = [
    ['sm3_billed_gcv', 'standard_cubic_metres', { billedGcvKcalPerSm3: 9400 }],
    ['sm3_ncv', 'standard_cubic_metres', { ncvKcalPerSm3: 8100 }],
    ['m3_ncv', 'cubic_metres', { volumeCorrectionFactor: 1.2, ncvKcalPerSm3: 8250 }],
  ] as const;

  it.each(AMBIGUOUS)('refuses the shape %s with its own code, and v2.1 still prices it', async (shape, unit, parameters) => {
    expect(await refusal(gas(1000, unit, parameters))).toEqual({ code: 'gas_input_confirmation_required', params: { shape } });
    expect(await refusal(gas(1000, unit, parameters), 'v2.1')).toBeNull();
    // A stored record's own unit is no exception: an edit of another field asks again.
    await expect(engine.compute(gas(1000, unit, parameters), { gasRule: 'v3.1', enforceCategoryUnit: false })).rejects.toMatchObject({ code: 'gas_input_confirmation_required' });
  });

  it('never asks a figure outside Türkiye which unit was meant', async () => {
    expect((await refusal(gas(1000, 'cubic_metres', { ncvKcalPerSm3: 8250 }, 'UK')))?.code).toBe('parameters_not_applicable');
  });

  it.each([
    ['a factor on std m³', 'corrected_cubic_metres', { volumeCorrectionFactor: 1.2 }],
    ['an NCV on std m³', 'corrected_cubic_metres', { ncvKcalPerSm3: 8250 }],
    ['a basis on std m³', 'corrected_cubic_metres', { cvBasis: 'gross' }],
    ['a factor on Sm³', 'standard_cubic_metres', { volumeCorrectionFactor: 1.2 }],
    ['a basis on m³', 'cubic_metres', { volumeCorrectionFactor: 1.2, cvBasis: 'net' }],
    ['a billed value on kWh', 'kWh', { cvBasis: 'gross', billedGcvKcalPerSm3: 9400 }],
    ['an index on std m³', 'corrected_cubic_metres', { meterIndexFirst: 0 }],
    ['an index on Sm³', 'standard_cubic_metres', { meterIndexLast: 10 }],
    ['an index on kWh', 'kWh', { cvBasis: 'net', meterIndexLast: 10 }],
  ] as const)('refuses %s', async (_what, unit, parameters) => {
    expect((await refusal(gas(1, unit, parameters)))?.code).toBe('parameters_not_applicable');
  });

  it('takes indexes on m³ and reading dates on any unit, prices neither and echoes neither', async () => {
    const dates = { readingDateFirst: '2026-01-31', readingDateLast: '2026-02-28' };
    for (const [unit, own] of [['cubic_metres', { volumeCorrectionFactor: 1.2, meterIndexFirst: 990, meterIndexLast: 12 }], ['corrected_cubic_metres', {}],
      ['standard_cubic_metres', {}], ['kWh', { cvBasis: 'net' }], ['MWh', { cvBasis: 'gross' }]] as const) {
      const { meterIndexFirst: _f, meterIndexLast: _l, ...priced } = own as Record<string, unknown>;
      expect(JSON.stringify(await v31(gas(7, unit, { ...own, ...dates }))), unit).toBe(JSON.stringify(await v31(gas(7, unit, priced))));
    }
  });

  it('under v2.1 takes neither std m³ nor the four new inputs, chosen now or stored', async () => {
    expect((await refusal(gas(1, 'corrected_cubic_metres'), 'v2.1'))?.code).toBe('unit_not_for_category');
    await expect(engine.compute(gas(1, 'corrected_cubic_metres'), { gasRule: 'v2.1', enforceCategoryUnit: false })).rejects.toMatchObject({ code: 'unit_not_for_category' });
    for (const input of [{ meterIndexFirst: 1 }, { meterIndexLast: 1 }, { readingDateFirst: '2026-01-31' }, { readingDateLast: '2026-01-31' }]) {
      expect((await refusal(gas(1, 'cubic_metres', { volumeCorrectionFactor: 1.2, ...input }), 'v2.1'))?.code).toBe('parameters_not_applicable');
      expect((await refusal(gas(1, 'kWh', { cvBasis: 'net', ...input }), 'v2.1'))?.code).toBe('parameters_not_applicable');
    }
  });

  it('offers std m³ to Türkiye natural gas alone', async () => {
    expect((await refusal(gas(1, 'corrected_cubic_metres', undefined, 'UK')))?.code).toBe('unit_not_for_category');
    for (const category of ['Water', 'Fugitive Gas', 'Electricity']) {
      expect((await refusal({ category, geographyCode: 'TR', reportingYear: 2026, value: 1, unit: 'corrected_cubic_metres' } as never))?.code, category).toBe('unit_not_for_category');
    }
    // An unmapped category has no unit list; no factor reaches the unit either.
    expect((await refusal({ category: 'Waste', geographyCode: 'TR', reportingYear: 2026, value: 1, unit: 'corrected_cubic_metres' } as never))?.code).not.toBeUndefined();
  });

  it('tells the form its rule and the invoice constant for Türkiye gas alone, whether or not a release resolves', async () => {
    const enabled = new CalculationsService(prisma as unknown as PrismaService, ALLOW_PLACEHOLDERS, new Set(['natural_gas_v31'] as const));
    const query = { category: 'Natural Gas', geographyCode: 'TR', year: 2026 };
    const naturalGas = { rule: 'v3.1', grossKwhPerSm3: 10.64 };
    for (const unit of [undefined, 'cubic_metres', 'corrected_cubic_metres', 'standard_cubic_metres', 'kWh']) {
      const answer = await enabled.releaseParameters({ ...query, ...(unit ? { unit } : {}) });
      expect(answer.naturalGas, unit).toEqual(naturalGas);
      expect(answer.parameters.filter((p) => p.key.startsWith('reference')).map((p) => p.value), unit).toEqual([9155, 8250]);
    }
    expect(await enabled.releaseParameters({ ...query, unit: 'therms' })).toEqual({ release: null, parameters: [], naturalGas });
    expect(await enabled.releaseParameters({ ...query, year: 1990 })).toEqual({ release: null, parameters: [], naturalGas });
    expect(await enabled.releaseParameters({ ...query, geographyCode: 'UK' })).toEqual({ release: null, parameters: [] });
    expect(await enabled.releaseParameters({ ...query, category: 'Electricity' })).toEqual({ release: null, parameters: [] });
    // The former rule answers as it did, and knows no std m³.
    expect(await engine.releaseParameters(query)).not.toHaveProperty('naturalGas');
    expect(await engine.releaseParameters({ ...query, unit: 'corrected_cubic_metres' })).toEqual({ release: null, parameters: [] });
  });

  it('still refuses therms and GJ for Türkiye gas', async () => {
    for (const unit of ['therms', 'gj']) expect((await refusal(gas(1, unit)))?.code).toBe('calorific_basis_mismatch');
  });
});
