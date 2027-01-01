import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  CalculationInputError,
  FactorLibraryConflictError,
  NoEmissionFactorError,
  type CoverageRefusalCode } from './errors';
import type { EmissionFactor, FactorRelease, UnitConversion } from '@tonyai/db';
import {
  CATEGORIES,
  isCategory,
  CALCULATION_GAS,
  CATEGORY_SCOPE_MAP,
  CATEGORY_UNITS,
  FACTOR_STATUS_RANK,
  factorActivityTypeFor,
  isInvoiceTracked,
  isCapacityMethodCategory,
  isRecordActivityTypeAllowed,
  isCvBasis,
  isRecordableWithoutFactor,
  normalizeRecordParameters,
  recordActivityTypesFor,
  recordParameterShape,
  gasConfirmationShape,
  GROSS_KWH_PER_SM3,
  METER_INDEX_INPUTS,
  READING_DATE_INPUTS,
  trNaturalGasUnits,
  usesTrCalculationRules,
  yearPolicyOf,
  type NetworkGasDefaultDTO,
} from '@tonyai/shared-types';
import type {
  ActivityCalculationSnapshot,
  CalculationInput,
  CalorificBasis,
  CalculationResultV3,
  Category,
  CoverageKey,
  CvBasis,
  EmissionFactorDetailDTO,
  ParametersRequiredInput,
  EmissionFactorDTO,
  FactorCoverageDTO,
  FactorCoverageEntry,
  FactorGasCoverage,
  LiveFactorStatus,
  GasConfirmationShape,
  NaturalGasRecordParameters,
  NaturalGasRule,
  RefrigerantRecordParameters,
  ReleaseParametersDTO,
  SealedFactorReleaseDTO,
  ReleaseParametersQuery,
  RefrigerantTerm,
  SnapshotInput,
  SnapshotParameterRow,
  UnitConversionSnapshot,
} from '@tonyai/shared-types';
import { quoteCallerText } from '../common/caller-text';
import { RELEASE_SNAPSHOT_SELECT, releaseSnapshot } from './release-snapshot';
import { PrismaService } from '../prisma/prisma.service';
import {
  lookupFactorPath,
  pricedMethodFilter,
  pricedStatuses,
  readReleaseParameters,
  SEALED,
  type FactorLookupKey,
  type FactorLookupResult,
} from './factor-lookup';
import type { CaptureSnapshot } from '../common/capture-snapshot';
import { NUMBER_TOLERANCE } from './snapshot-staleness';
import {
  capacityMethod,
  carriesGasComposition,
  leakageComposition,
  type CompanyGasComposition,
  grossEnergyChainV31,
  naturalGasChain,
  naturalGasEnergyChain,
  snapshotParameterRow,
  type NaturalGasChain,
  volumeChainV31,
} from './tr-rules';
import { assertSelfGeneration, selfGenerationInputs } from './self-generation';
import { ENABLED_CAPABILITIES, NO_CAPABILITIES, type EnabledCapabilities } from '../common/release-capabilities';
import { FACTOR_POLICY, type FactorPolicy } from './factor-policy';
import {
  blockedUnitReason,
  canonicalUnit as canonicalInputUnit,
  isKnownUnit,
  normalize,
  type NormalizationResult,
} from './normalization';
import { storedUnit } from './storable-unit';

// The cap is the lookup's; exported here too, where the engine's spec reads it.
export { FACTOR_CANDIDATE_CAP } from './factor-lookup';

const CUSTOMER_RELEASE = { ...SEALED, status: 'authoritative' } as const;

type ConversionRow = UnitConversion & { release: FactorRelease };


function conversionSnapshot(conversion: ConversionRow): UnitConversionSnapshot {
  return {
    id: conversion.id,
    fromUnit: conversion.fromUnit,
    toUnit: conversion.toUnit,
    multiplier: conversion.multiplier,
    calorificBasis: conversion.calorificBasis as UnitConversionSnapshot['calorificBasis'],
    referenceConditions: conversion.referenceConditions,
    basis: conversion.basis,
    dataYear: conversion.dataYear,
    release: releaseSnapshot(conversion.release),
  };
}

/** The natural gas inputs of a volume reading, refused on an energy bill (ng-kwh-engine). */
const VOLUME_GAS_INPUTS = ['ncvKcalPerSm3', 'billedGcvKcalPerSm3', 'volumeCorrectionFactor'] as const;

/** Why each ambiguous shape needs its invoice (specification v3.1); the catalogues word the same. */
const GAS_CONFIRMATION_SENTENCE: Readonly<Record<GasConfirmationShape, string>> = {
  sm3_billed_gcv:
    'A quantity in Sm³ (9,155 kcal) takes no billed gross calorific value. Check the invoice: enter the gas as m³ or std m³ with its billed value, or leave the value out if the quantity is already Sm³ (9,155 kcal).',
  sm3_ncv:
    'A quantity in Sm³ (9,155 kcal) is priced at a net calorific value of 8,250 only. Check the invoice and enter the gas as m³ or std m³ with its billed gross calorific value.',
  m3_ncv:
    'A reading in m³ takes the billed gross calorific value, not a net one. Check the invoice and enter the gross value in kcal/Sm³, or leave it blank.',
};

@Injectable()
export class CalculationsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(FACTOR_POLICY) private readonly policy: FactorPolicy,
    // Never @Optional: a module that does not provide it must fail to start, not
    // price under the old rule. The default serves a caller that builds it by hand.
    @Inject(ENABLED_CAPABILITIES) private readonly capabilities: EnabledCapabilities = NO_CAPABILITIES,
  ) {}

  /** The same engine, policy and rule over another client: an operator command's bounded reads. */
  readingThrough(prisma: PrismaService): CalculationsService {
    return new CalculationsService(prisma, this.policy, this.capabilities);
  }

  private toFactorDTO(f: EmissionFactor): EmissionFactorDTO {
    return {
      id: f.id,
      category: f.category,
      geographyCode: f.geographyCode,
      reportingYear: f.reportingYear,
      scope: f.scope,
      factorValue: f.factorValue,
      factorUnit: f.factorUnit,
      normalizedUnit: f.normalizedUnit,
      methodology: f.methodology,
      source: f.source,
      version: f.version,
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
    };
  }

  /**
   * List factors, optionally filtered. Reference data — not tenant-scoped.
   *
   * Each with its LP3-03 dimensions and its release (`EmissionFactorDetailDTO`,
   * which extends the old DTO): without them a placeholder reads like an
   * authoritative factor, a withdrawn one like a live one, and the `diesel`
   * and `unspecified` Fuel rows like one row listed twice. Ordered by release
   * ordinal, never by the `version` label. Sealed releases only, as pricing
   * reads them (LP4-02).
   */
  async listFactors(filter: {
    category?: string;
    geographyCode?: string;
    year?: number;
  }): Promise<EmissionFactorDetailDTO[]> {
    const factors = await this.prisma.emissionFactor.findMany({
      where: {
        category: filter.category,
        geographyCode: filter.geographyCode,
        reportingYear: filter.year,
        release: CUSTOMER_RELEASE,
      },
      // Only the snapshot's columns: the release's people and notes never
      // leave the database on this path, by construction.
      include: { release: { select: RELEASE_SNAPSHOT_SELECT } },
      orderBy: [
        { category: 'asc' },
        { activityType: 'asc' },
        { geographyCode: 'asc' },
        { reportingYear: 'desc' },
        { release: { publisher: 'asc' } },
        { release: { ordinal: 'desc' } },
        // The rest of the identity, so rows within a release list in one order.
        { gas: 'asc' },
        { scope2Method: 'asc' },
        { calorificBasis: 'asc' },
        { normalizedUnit: 'asc' },
      ],
    });
    return factors.filter((f) => f.release.status === CUSTOMER_RELEASE.status).map((f) => ({
      ...this.toFactorDTO(f),
      activityType: f.activityType,
      gas: f.gas as EmissionFactorDetailDTO['gas'],
      gasCoverage: f.gasCoverage as EmissionFactorDetailDTO['gasCoverage'],
      calorificBasis: f.calorificBasis as EmissionFactorDetailDTO['calorificBasis'],
      scope2Method: f.scope2Method as EmissionFactorDetailDTO['scope2Method'],
      dataYear: f.dataYear,
      release: releaseSnapshot(f.release),
    }));
  }

  /**
   * The library's sealed releases with their seal date (UAT round 2, S2), so a
   * screen can say when the package behind a figure was sealed. Reference data,
   * not tenant-scoped. Withdrawn releases remain available because past figures still cite them.
   * Only the snapshot's columns and `sealedAt` are selected, so reviewer,
   * withdrawer and notes never leave the database on this path.
   */
  async listSealedReleases(): Promise<SealedFactorReleaseDTO[]> {
    const statuses = [...pricedStatuses(this.policy), 'withdrawn'];
    const releases = await this.prisma.factorRelease.findMany({
      where: { ...SEALED, status: { in: statuses } },
      select: { ...RELEASE_SNAPSHOT_SELECT, sealedAt: true },
      orderBy: [{ publisher: 'asc' }, { ordinal: 'asc' }],
    });
    // `SEALED` filters out a null seal; the guard keeps the wire type honest.
    return releases.flatMap((r) =>
      r.sealedAt ? [{ ...releaseSnapshot(r), sealedAt: r.sealedAt.toISOString() }] : [],
    );
  }

  /**
   * The geographies and reporting years the library can price (UAT round 2,
   * BUG-R2-09), for the Data Entry legend. Read as pricing reads: the policy's
   * statuses (`pricedStatuses`), sealed releases, the CO2e row a figure is
   * multiplied from, in the category's own Scope 2 method
   * (`pricedMethodFilter`). Not a selection: it counts rows and returns no value,
   * edition or id.
   */
  async coverage(db: Pick<PrismaService, 'emissionFactor'> = this.prisma): Promise<FactorCoverageDTO> {
    const statuses = pricedStatuses(this.policy);
    const rows = await db.emissionFactor.findMany({
      // The method filter runs before `distinct`, so a release's market row
      // can neither stand in for, nor hide, its location row.
      where: { gas: CALCULATION_GAS, ...pricedMethodFilter(), release: { ...SEALED, status: { in: [...statuses] } } },
      select: { geographyCode: true, reportingYear: true, category: true, release: { select: { status: true } } },
      distinct: ['geographyCode', 'reportingYear', 'releaseId', 'category'],
    });
    const byPair = new Map<string, FactorCoverageEntry>();
    for (const row of rows) {
      // Prisma reads the releases in a second query: a release withdrawn
      // between the two comes back `withdrawn`. Only a status this policy
      // prices reaches the wire — skipped, never cast through.
      if (!statuses.includes(row.release.status as LiveFactorStatus)) continue;
      const status = row.release.status as LiveFactorStatus;
      const key = `${row.geographyCode}:${row.reportingYear}`;
      const entry = byPair.get(key) ?? { geographyCode: row.geographyCode, reportingYear: row.reportingYear, statuses: [], categories: [] };
      if (!entry.statuses.includes(status)) entry.statuses.push(status);
      // Only an inventory category is offered: a factor row of any other key
      // prices nothing the boundary table could tick.
      if (isCategory(row.category) && !entry.categories.includes(row.category)) entry.categories.push(row.category);
      byPair.set(key, entry);
    }
    const entries = [...byPair.values()];
    for (const entry of entries) {
      entry.statuses.sort((a, b) => FACTOR_STATUS_RANK[b] - FACTOR_STATUS_RANK[a]);
      entry.categories.sort((a, b) => CATEGORIES.indexOf(a) - CATEGORIES.indexOf(b));
    }
    entries.sort((a, b) => a.geographyCode.localeCompare(b.geographyCode, 'en') || a.reportingYear - b.reportingYear);
    return { entries };
  }

  /**
   * The release parameters a TR calculation of this lookup would read (LP4-02
   * PR4, D2): the natural gas chain's from the Sm³ conversion's release, a gas
   * bill's in kWh or MWh from its net factor's (ng-kwh-form), the capacity
   * method's from the gas factor's, chosen by the engine's own lookup
   * so the form shows what the engine would price with. Empty where the TR
   * rules do not apply or no path resolves; the preview names that refusal.
   */
  async releaseParameters(query: ReleaseParametersQuery): Promise<ReleaseParametersDTO> {
    const gas = query.category === 'Natural Gas';
    // The form draws its units and fields from the rule, so it is answered even
    // where no release resolves.
    const entry =
      gas && usesTrCalculationRules(query.geographyCode) && this.gasRule === 'v3.1'
        ? { naturalGas: { rule: 'v3.1' as const, grossKwhPerSm3: GROSS_KWH_PER_SM3 } }
        : {};
    const none: ReleaseParametersDTO = { release: null, parameters: [], ...entry };
    if (!usesTrCalculationRules(query.geographyCode)) return none;
    if (!gas && !isCapacityMethodCategory(query.category)) return none;
    const recordType = query.activityType ?? null;
    if (!isRecordActivityTypeAllowed(query.category, recordType)) return none;
    // A gas bill in kWh or MWh resolves as its calculation does: the net factor
    // directly, no conversion, its ratio from the FACTOR's release (ng-kwh-form).
    const energyBill = gas && (query.unit === 'kWh' || query.unit === 'MWh');
    // Therms and GJ are refused by the TR engine, so nothing would read a release.
    if (gas && !energyBill && query.unit !== undefined && !trNaturalGasUnits(this.gasRule).includes(query.unit)) return none;
    const path = await this.lookupFactorPath(
      {
        category: query.category,
        activityType: factorActivityTypeFor(query.category, recordType),
        geographyCode: query.geographyCode,
        reportingYear: query.year,
      },
      energyBill ? (query.unit as string) : gas ? 'standard_cubic_metres' : 'kg',
      undefined,
      energyBill ? 'net' : undefined,
    );
    if (!path.ok) return none;
    if (energyBill && (path.conversion !== null || path.factor.calorificBasis !== 'net')) return none;
    const release = gas && !energyBill ? path.conversion?.release : path.factor.release;
    if (!release) return none;
    const rows = await readReleaseParameters(this.prisma, release.id);
    return {
      release: releaseSnapshot(release),
      parameters: rows
        .map((row) => ({
          key: row.key,
          equipmentType: row.subject,
          value: row.value,
          unit: row.unit,
          isDefault: row.isDefault,
          source: row.source,
        }))
        .sort((a, b) =>
          a.key.localeCompare(b.key) ||
          (a.equipmentType ?? '').localeCompare(b.equipmentType ?? '') ||
          Number(b.isDefault) - Number(a.isDefault)),
      ...entry,
    };
  }

  /**
   * Which factor — and which sourced conversion — prices one lookup: the ONE
   * factor lookup (`factor-lookup.ts`, LP3-04 PR B, W2). With no snapshot it
   * reads in one of its own, as the engine does. A caller's
   * `CaptureSnapshot` mode has no consumer: a report dataset recalculates
   * nothing (Decisions 2026-10-15 (ninth), V4).
   */
  lookupFactorPath(
    key: FactorLookupKey,
    inputUnit: string,
    snapshot?: CaptureSnapshot,
    directBasis?: Exclude<CalorificBasis, 'not_applicable'>,
  ): Promise<FactorLookupResult> {
    return lookupFactorPath(this.prisma, this.policy, key, inputUnit, snapshot, directBasis);
  }

  /** The lookup, in words. The activity is named only when the record named one. */
  private lookupText(key: CoverageKey, typed: boolean): string {
    return (
      `category "${quoteCallerText(key.category)}"` +
      (typed ? `, activity "${quoteCallerText(key.activityType)}"` : '') +
      `, geography "${quoteCallerText(key.geographyCode)}", year ${key.reportingYear}`
    );
  }

  /** The refusal sentence for a coverage code — what is missing, in words. */
  private coverageMessage(code: CoverageRefusalCode, key: CoverageKey, typed: boolean): string {
    const what = this.lookupText(key, typed);
    switch (code) {
      case 'placeholder_refused':
        return `Only placeholder (non-authoritative) emission factors cover ${what}, and this environment calculates from authoritative factors only.`;
      case 'no_conversion':
        return `The emission factor for ${what} is quoted in another unit, and no sourced conversion from "${quoteCallerText(key.unit)}" to it is loaded.`;
      case 'calorific_basis_mismatch':
        // Basis-neutral (ng-kwh-engine review): a fuel's billed kWh looks for a
        // gross factor, a TR gas bill for a net one.
        return `The emission factors for ${what} are stated on a different calorific basis than "${quoteCallerText(key.unit)}" needs here.`;
      default:
        return `No emission factor found for ${what}`;
    }
  }

  /** The Türkiye natural gas rule this environment prices with: the capability's, never a client's choice. */
  get gasRule(): NaturalGasRule {
    return this.capabilities.has('natural_gas_v31') ? 'v3.1' : 'v2.1';
  }

  /**
   * Compute emissions for a single activity input.
   * kgCo2e = normalizedValue × factorValue ; tCo2e = kgCo2e / 1000.
   * Returns the v3 snapshot — the figure and where every number came from
   * (calculation_logic.md §5; `CalculationResultV3`).
   *
   * Validates the activity type against the category (`activity_type_*`), but
   * does not require one: whether a record must name a type depends on
   * whether it is new (`ActivityRecordsService`), which a preview cannot know.
   */
  async compute(
    input: CalculationInput,
    /** `false` when the unit was INHERITED from a stored record rather than
     *  chosen now. The category map is new, so a record saved before it (gas in
     *  MWh, say) would otherwise 400 on any edit — including one that never
     *  touched the unit — and tell the user to change a historical figure. */
    options: {
      enforceCategoryUnit?: boolean;
      /**
       * The organisation `input.subsidiaryId` was established in, server-side
       * only (the preview's caller, the record's company) — never a client's
       * field: the composition is read in it, so a company moved meanwhile
       * reads nothing of another organisation. Without it none is read.
       */
      organisationId?: string | null;
      /** The Türkiye natural gas rule to price with; the environment's own when
       *  absent. Only the operator list names one, to compare the two. */
      gasRule?: NaturalGasRule;
    } = {},
  ): Promise<ActivityCalculationSnapshot> {
    if (!Number.isFinite(input.value)) {
      throw new BadRequestException('value must be a finite number');
    }
    if (!isKnownUnit(input.unit)) {
      throw new CalculationInputError('unit_unknown', `Unsupported unit "${quoteCallerText(input.unit)}"`);
    }
    // Recognised but not calculable (Nm³): refuse by name, with the reason, so
    // the caller learns what is missing rather than "unsupported unit".
    const blocked = blockedUnitReason(input.unit);
    if (blocked) {
      throw new CalculationInputError('unit_blocked', blocked);
    }
    // Category/unit agreement. Path resolution only refuses a unit whose
    // family no factor reaches; within the kWh family `therms` on Electricity
    // or `MWh` on Natural Gas would otherwise produce a plausible number.
    const gasRule = options.gasRule ?? this.gasRule;
    const categoryUnits = CATEGORY_UNITS[input.category as Category];
    const allowedUnits =
      options.enforceCategoryUnit === false
        ? undefined
        : // The corrected volume is Türkiye's alone, so the map that holds in
          // every geography does not carry it.
          categoryUnits && gasRule === 'v3.1' && input.category === 'Natural Gas' && usesTrCalculationRules(input.geographyCode)
          ? [...categoryUnits, 'corrected_cubic_metres']
          : categoryUnits;
    // Compare canonical to canonical: the shared list carries display tokens
    // (`kWh`, `MWh`) while the engine keys on resolved aliases (`kwh`, `mwh`),
    // so a raw `includes` rejected the very units it was meant to allow.
    if (
      allowedUnits &&
      !allowedUnits
        .map((u) => canonicalInputUnit(u))
        .includes(canonicalInputUnit(input.unit))
    ) {
      // The unit is quoted, never repeated whole. A KNOWN unit can arrive
      // padded — `canonicalUnit` collapses whitespace, so `cubic`, 30,000
      // spaces and `metres` passes `isKnownUnit` — and a bulk import repeats
      // this sentence in its report.
      throw new CalculationInputError(
        'unit_not_for_category',
        `Unit "${quoteCallerText(input.unit)}" is not valid for "${input.category}". ` +
          `Accepted: ${allowedUnits.join(', ')}.`,
      );
    }
    const recordType = input.activityType ?? null;
    if (!isRecordActivityTypeAllowed(input.category, recordType)) {
      const types = recordActivityTypesFor(input.category).map((t) => t.value);
      throw new CalculationInputError(
        'activity_type_not_for_category',
        `Activity type "${quoteCallerText(recordType ?? '')}" is not one "${input.category}" has. ` +
          (types.length > 0 ? `Accepted: ${types.join(', ')}.` : 'This category takes no activity type.'),
      );
    }

    // The vocabulary spelling (`kWh`, not `kwh`): path resolution classifies a
    // unit by exact match.
    const unit = storedUnit(input.unit);
    const parameters = normalizeRecordParameters(input.parameters);
    const trRule = !usesTrCalculationRules(input.geographyCode)
      ? null
      : input.category === 'Natural Gas'
        ? 'natural_gas'
        : isCapacityMethodCategory(input.category)
          ? 'refrigerant'
          : input.category === 'Fugitive Gas'
            ? 'leakage'
            : null;
    // An Electricity record's self-generation block is accepted in every
    // geography, checked here and never priced (self-gen-model, design 4).
    const isElectricity = recordParameterShape(input.category) === 'electricity';
    // Leakage takes no record parameter either: the gas composition is the
    // company's, never the record's (specification v2.1 §2.4).
    if (parameters !== null && (trRule === null || trRule === 'leakage') && !isElectricity) {
      throw new CalculationInputError(
        'parameters_not_applicable',
        `${input.category} in ${input.geographyCode} takes no record parameters.`,
      );
    }
    // Checked on the RAW object, before null fields are dropped: a key the block
    // does not define is refused even when its value is null, as the DTO and
    // the CHECK refuse it (review of `2c427ed8`).
    const rawParameters: unknown = input.parameters;
    const selfGeneration =
      isElectricity && rawParameters !== null && rawParameters !== undefined
        ? assertSelfGeneration(rawParameters as object)
        : null;
    const coverage: CoverageKey = {
      category: input.category,
      activityType: factorActivityTypeFor(input.category, recordType),
      geographyCode: input.geographyCode,
      reportingYear: input.reportingYear,
      unit,
    };
    // A metered m³ becomes Sm³ first, so it looks up as Sm³ (D5).
    const typedLookup = recordType !== null;
    const gasInputs = trRule === 'natural_gas' ? (parameters as NaturalGasRecordParameters | null) : null;
    const volumeCorrection = gasInputs?.volumeCorrectionFactor ?? null;
    // A TR gas bill in kWh or MWh states its basis (ng-kwh-engine); null for a volume reading.
    const energyBasis = trRule === 'natural_gas' ? this.assertTrGasUnit(unit, gasInputs, coverage, gasRule) : null;
    if (trRule === 'refrigerant') this.assertRefrigerantInputs(input, parameters as RefrigerantRecordParameters | null);
    // An energy bill is priced against the net factor directly: no conversion
    // is looked up, read or priced (ng-kwh-engine; D2, D3).
    const lookupUnit = trRule === 'natural_gas' && energyBasis === null ? 'standard_cubic_metres' : unit;
    // Resolved BEFORE normalization: when there is no factor there is nothing
    // to normalise TOWARDS, and the factorless Water branch below must freeze
    // the reading exactly as entered.
    const resolution = await this.lookupFactorPath(
      {
        category: coverage.category,
        activityType: coverage.activityType,
        geographyCode: coverage.geographyCode,
        reportingYear: coverage.reportingYear,
      },
      lookupUnit,
      undefined,
      energyBasis !== null ? 'net' : undefined,
    );

    if (!resolution.ok) {
      if (resolution.code === 'unit_unknown') {
        throw new CalculationInputError('unit_unknown', `Unsupported unit "${quoteCallerText(input.unit)}"`);
      }
      if (resolution.code === 'ambiguous_factor') {
        throw new FactorLibraryConflictError(
          'ambiguous_factor',
          `Two factor releases claim the factor for ${this.lookupText(coverage, recordType !== null)} at the same rank — the factor library needs a person to settle which applies.`,
        );
      }
      // Only a named category may be stored without a figure — see
      // FACTORLESS_RECORDABLE_CATEGORIES for why this is a list rather than
      // "invoice-tracked and unresolved" (that broader rule would have absorbed
      // a missing Electricity factor). And only when NO factor exists: a
      // placeholder refused or a conversion missing is a gap to fix, not a
      // category without a methodology. Every other case still refuses, which
      // is what keeps DE-4 (refrigerants) and DE-5 (mobile combustion)
      // honestly unreportable instead of quietly accepting data nobody can
      // calculate.
      //
      // BOTH conditions, because the `reason` below is frozen into an immutable
      // column and says the entry is kept for invoice-level completeness. Gated
      // on the allow-list alone, adding a factor-less category that is NOT
      // invoice-tracked would write that sentence — permanently — into rows
      // where it is false.
      if (
        resolution.code === 'no_factor' &&
        isRecordableWithoutFactor(input.category) &&
        isInvoiceTracked(input.category)
      ) {
        return {
          snapshotSchema: 1,
          category: input.category,
          geographyCode: input.geographyCode,
          reportingYear: input.reportingYear,
          scope: CATEGORY_SCOPE_MAP[input.category as Category],
          inputValue: input.value,
          inputUnit: input.unit,
          reasonCode: 'no_emission_factor',
          // Raw here, deliberately, unlike the refusal below. This is a STORED
          // value, not a sentence shown once: the identical raw `geographyCode`
          // is frozen into the field a few lines up, so quoting only the prose
          // would be theatre — and would leave an immutable record whose
          // sentence disagrees with its own machine-readable fields. A second
          // layer, if one is ever wanted, belongs on the column.
          reason:
            `No emission factor is available for "${input.category}" (${input.geographyCode}, ${input.reportingYear}), ` +
            `so no tCO₂e figure is produced. The entry is still recorded because this category is tracked ` +
            `by invoice for data-completeness purposes.`,
        };
      }
      throw new NoEmissionFactorError(this.coverageMessage(resolution.code, coverage, typedLookup), {
        code: resolution.code,
        coverage,
      });
    }

    const { factor, conversion } = resolution;
    // The record's scope comes from its category; a factor loaded under
    // another scope is a library defect, never a reason to move the record.
    const scope = CATEGORY_SCOPE_MAP[input.category as Category];
    if (factor.scope !== scope) {
      throw new FactorLibraryConflictError(
        'factor_scope_mismatch',
        `The factor resolved for "${input.category}" is a Scope ${factor.scope} factor, but "${input.category}" is Scope ${scope} — a factor-library defect.`,
      );
    }

    let inputs: SnapshotInput[] = [];
    let parameterRows: SnapshotParameterRow[] = [];
    let refrigerantTerms: RefrigerantTerm[] | null = null;
    let priced: NormalizationResult;
    if (trRule === 'natural_gas' && energyBasis !== null) {
      // The direct-only lookup resolves a net factor with no conversion, or
      // refuses; anything else here would price a gross factor or a step.
      if (conversion !== null || factor.calorificBasis !== 'net') {
        throw new NoEmissionFactorError(this.coverageMessage('calorific_basis_mismatch', coverage, typedLookup), {
          code: 'calorific_basis_mismatch',
          coverage,
        });
      }
      // The ratio is read from the FACTOR's release, never a conversion's.
      const rows = energyBasis === 'gross' ? await readReleaseParameters(this.prisma, factor.release.id) : [];
      const chain =
        energyBasis === 'gross' && gasRule === 'v3.1'
          ? grossEnergyChainV31(unit === 'MWh' ? input.value * 1000 : input.value, rows)
          : naturalGasEnergyChain(energyBasis, rows);
      inputs = chain.inputs;
      parameterRows = chain.rowsUsed.map(snapshotParameterRow);
      priced = this.pricedNetEnergy(input.value, unit, input.category, chain);
    } else if (trRule === 'natural_gas') {
      if (conversion === null) {
        throw new NoEmissionFactorError(this.coverageMessage('no_conversion', coverage, typedLookup), {
          code: 'no_conversion',
          coverage,
        });
      }
      // The chain's NCV is a net figure, so only a net row can carry it.
      if (conversion.calorificBasis !== 'net') {
        throw new NoEmissionFactorError(this.coverageMessage('calorific_basis_mismatch', coverage, typedLookup), {
          code: 'calorific_basis_mismatch',
          coverage,
        });
      }
      const rows = await readReleaseParameters(this.prisma, conversion.release.id);
      // Under v3.1 a billed value scales the volume, and the row prices the Sm³ as
      // it stands. A blank m³ and every Sm³ keep the chain, and the snapshot, they had.
      const normalised =
        gasRule === 'v3.1' && (unit === 'corrected_cubic_metres' || (unit === 'cubic_metres' && (gasInputs?.billedGcvKcalPerSm3 ?? null) !== null))
          ? volumeChainV31({ value: input.value, unit, parameters: gasInputs }, conversion.multiplier, rows)
          : null;
      const chain = normalised ?? naturalGasChain(gasInputs, conversion.multiplier, rows);
      inputs = chain.inputs;
      parameterRows = chain.rowsUsed.map(snapshotParameterRow);
      const steps = normalize(
        normalised ? normalised.normalisedSm3 : input.value * (volumeCorrection ?? 1),
        'standard_cubic_metres',
        input.category,
        { ...conversion, multiplier: normalised ? conversion.multiplier : chain.multiplier },
      );
      // The whole multiplier from input to normalised unit (`conversionFactor`).
      const wholeMultiplier = normalised ? chain.multiplier : chain.multiplier * (volumeCorrection ?? 1);
      // Each input is in bounds, but a product of them can leave a double: as
      // Infinity it is stored as JSON null and the record reads as stale forever,
      // and as 0 it prices a positive reading at nothing.
      if (!Number.isFinite(wholeMultiplier) || wholeMultiplier <= 0 || chain.inputs.some((i) => !Number.isFinite(i.value))) {
        throw new CalculationInputError('record_parameters_invalid', 'These calculation inputs are too extreme to calculate with.');
      }
      priced = { ...steps, conversionFactor: wholeMultiplier };
    } else if (trRule === 'refrigerant') {
      if (parameters === null) {
        throw new CalculationInputError('parameters_required', 'A refrigerant record in Türkiye lists its equipment: type, capacity and refill.', { input: 'equipment' satisfies ParametersRequiredInput });
      }
      const method = capacityMethod(
        parameters as RefrigerantRecordParameters,
        await readReleaseParameters(this.prisma, factor.release.id),
      );
      refrigerantTerms = method.terms;
      parameterRows = method.rowsUsed.map(snapshotParameterRow);
      priced = { normalizedValue: method.massKg, normalizedUnit: 'kg', conversionApplied: false };
    } else if (trRule === 'leakage') {
      const steps = normalize(input.value, input.unit, input.category, conversion);
      const rows = await readReleaseParameters(this.prisma, factor.release.id);
      // Before the composition defaults are loaded the company's values are
      // not read: the figure is the factor's alone, as before the rule.
      const leak = leakageComposition(rows, carriesGasComposition(rows) ? await this.companyGasComposition(input, options.organisationId ?? null) : null);
      if (leak === null || leak.ratio === null) {
        priced = steps;
      } else {
        priced = {
          ...steps,
          normalizedValue: steps.normalizedValue * leak.ratio,
          conversionApplied: true,
          conversionFactor: (steps.conversionFactor ?? 1) * leak.ratio,
          // Joined, never replaced: a unit step's own basis stays readable.
          conversionBasis: [steps.conversionBasis, leak.basis].filter((b): b is string => Boolean(b)).join('; '),
        };
      }
      if (leak !== null) {
        inputs = leak.inputs;
        parameterRows = leak.rowsUsed.map(snapshotParameterRow);
      }
    } else {
      priced = normalize(input.value, input.unit, input.category, conversion);
    }
    // The block is echoed, never priced: the figure above is the grid import's (design 5).
    if (selfGeneration !== null) inputs = selfGenerationInputs(selfGeneration);
    const { normalizedValue, normalizedUnit, conversionApplied, conversionFactor, conversionBasis } = priced;
    // The resolver chose this path for this unit; arriving anywhere else is a
    // defect in the engine, not something to price through.
    if (normalizedUnit !== factor.normalizedUnit) {
      throw new Error(
        `Engine defect: ${input.unit} normalised to ${normalizedUnit}, but the resolved factor is per ${factor.normalizedUnit}`,
      );
    }
    if (factor.gasCoverage === null) {
      throw new Error(`Factor ${factor.id} is a CO2e row with no gas coverage — the library CHECK should refuse it`);
    }

    const kgCo2e = normalizedValue * factor.factorValue;
    // A finite input can still overflow (1e308 MWh is Infinity kWh), and a
    // stored Infinity is JSON `null` — a figure that reads as uncalculated.
    // Refused like a non-finite input (`security-rls`, LP4-02 B2 re-review).
    if (!Number.isFinite(normalizedValue) || !Number.isFinite(kgCo2e)) {
      throw new BadRequestException('value is too large to calculate');
    }
    const tCo2e = kgCo2e / 1000;

    const snapshot: CalculationResultV3 = {
      snapshotSchema: 3,
      category: input.category,
      geographyCode: input.geographyCode,
      reportingYear: input.reportingYear,
      scope: factor.scope,
      inputValue: input.value,
      inputUnit: input.unit,
      normalizedValue,
      normalizedUnit,
      conversionApplied,
      ...(conversionFactor !== undefined ? { conversionFactor } : {}),
      ...(conversionBasis !== undefined ? { conversionBasis } : {}),
      kgCo2e,
      tCo2e,
      factorId: factor.id,
      factorValue: factor.factorValue,
      factorUnit: factor.factorUnit,
      methodology: factor.methodology,
      source: factor.source,
      // The release's edition — the label the contract gives `version`.
      version: factor.release.edition,
      activityType: factor.activityType,
      gas: CALCULATION_GAS,
      gasCoverage: factor.gasCoverage as FactorGasCoverage,
      calorificBasis: factor.calorificBasis as CalculationResultV3['calorificBasis'],
      scope2Method: factor.scope2Method as CalculationResultV3['scope2Method'],
      dataYear: factor.dataYear,
      yearPolicy: yearPolicyOf(input.reportingYear, factor.dataYear),
      factorRelease: releaseSnapshot(factor.release),
      conversion: conversion ? conversionSnapshot(conversion) : null,
      parameters: inputs,
      parameterRows,
      refrigerantTerms,
    };
    return snapshot;
  }

  /**
   * The default network gas composition the live release carries for each of
   * `years` in `geographyCode` (specification v2.1 §2.4), read from the release
   * that prices that year's leakage; a year whose release carries none, or a
   * geography outside the TR rules, is left out.
   */
  async networkGasDefaults(geographyCode: string, years: readonly number[]): Promise<NetworkGasDefaultDTO[]> {
    if (!usesTrCalculationRules(geographyCode)) return [];
    const defaults: NetworkGasDefaultDTO[] = [];
    for (const reportingYear of years) {
      const path = await this.lookupFactorPath(
        { category: 'Fugitive Gas', activityType: factorActivityTypeFor('Fugitive Gas', null), geographyCode, reportingYear },
        'standard_cubic_metres',
      );
      if (!path.ok) continue;
      const rows = await readReleaseParameters(this.prisma, path.factor.release.id);
      const leak = carriesGasComposition(rows) ? leakageComposition(rows, null) : null;
      if (!leak) continue;
      const [density, share] = leak.inputs;
      defaults.push({ reportingYear, densityKgPerSm3: density.value, methaneShare: share.value, edition: path.factor.release.edition });
    }
    return defaults;
  }

  /**
   * The record's company's own network gas composition for its year, or none —
   * read in the organisation the caller established, never by the company's id
   * alone: a company moved to another organisation meanwhile reads as having
   * none for the earlier one (review of 75f16994). No organisation, no read.
   */
  private async companyGasComposition(input: CalculationInput, organisationId: string | null): Promise<CompanyGasComposition | null> {
    if (!input.subsidiaryId || !organisationId) return null;
    return this.prisma.networkGasComposition.findFirst({
      where: { subsidiaryId: input.subsidiaryId, reportingYear: input.reportingYear, organisationId, active: true },
      select: { densityKgPerSm3: true, methaneShare: true },
    });
  }

  /**
   * The TR natural gas units and their inputs (D5, D11; ng-kwh-engine), asked
   * before the library is, whatever rows it holds. A volume reading (Sm³, or
   * metered m³ with its correction factor) answers null; an energy bill in kWh
   * or MWh answers its stated basis. Inputs that do not apply to the unit are
   * named before an input it lacks, so a record with both mistakes hears of the
   * wrong one first. Therms and GJ stay refused.
   *
   * Under specification v3.1 each unit takes only its own inputs: m³ its factor,
   * billed value and meter indexes; std m³ the billed value; Sm³ (9,155) no value
   * but an NCV of exactly 8,250. Three shapes the former rule accepted can be
   * read in two ways, and only the invoice says which: they are refused with a
   * code of their own, before anything else, for every caller. The former rule
   * knows neither std m³ nor the indexes and dates.
   */
  private assertTrGasUnit(
    unit: string,
    gasInputs: NaturalGasRecordParameters | null,
    coverage: CoverageKey,
    rule: NaturalGasRule,
  ): CvBasis | null {
    const stated = (names: readonly (keyof NaturalGasRecordParameters)[]) => names.filter((name) => (gasInputs?.[name] ?? null) !== null);
    if (rule === 'v3.1') {
      const shape = gasConfirmationShape(unit, gasInputs);
      if (shape !== null) {
        throw new CalculationInputError('gas_input_confirmation_required', GAS_CONFIRMATION_SENTENCE[shape], { shape });
      }
    }
    const foreign = stated(rule === 'v2.1' ? [...METER_INDEX_INPUTS, ...READING_DATE_INPUTS] : unit === 'cubic_metres' ? [] : METER_INDEX_INPUTS);
    if (foreign.length > 0) {
      throw new CalculationInputError(
        'parameters_not_applicable',
        rule === 'v2.1'
          ? `This environment does not take ${foreign.join(' or ')} yet.`
          : `Only a natural gas reading in m³ takes ${foreign.join(' or ')}.`,
      );
    }
    const rawBasis = gasInputs?.cvBasis ?? null;
    if (rawBasis !== null && !isCvBasis(rawBasis)) {
      throw new CalculationInputError('record_parameters_invalid', 'A calorific basis is net or gross.');
    }
    const volumeCorrection = gasInputs?.volumeCorrectionFactor ?? null;
    if (unit === 'kWh' || unit === 'MWh') {
      const volumeInputs = stated(VOLUME_GAS_INPUTS);
      if (volumeInputs.length > 0) {
        throw new CalculationInputError(
          'parameters_not_applicable',
          `A natural gas bill in ${unit} takes no ${volumeInputs.join(' or ')}: those are inputs of a volume reading.`,
        );
      }
      if (rawBasis === null) {
        throw new CalculationInputError(
          'parameters_required',
          `A natural gas bill in ${unit} in Türkiye states its calorific basis, net or gross.`,
          { input: 'cvBasis' satisfies ParametersRequiredInput },
        );
      }
      return rawBasis;
    }
    const corrected = rule === 'v3.1' && unit === 'corrected_cubic_metres';
    if (rawBasis !== null && (corrected || unit === 'standard_cubic_metres' || unit === 'cubic_metres')) {
      throw new CalculationInputError(
        'parameters_not_applicable',
        'A natural gas reading in Sm³ or m³ takes no calorific basis: its NCV, or its billed GCV, states it.',
      );
    }
    if (corrected) {
      const others = stated(['volumeCorrectionFactor', 'ncvKcalPerSm3']);
      if (others.length > 0) {
        throw new CalculationInputError(
          'parameters_not_applicable',
          `A corrected volume in std m³ takes no ${others.join(' or ')}: it takes the billed gross calorific value alone.`,
        );
      }
      return null;
    }
    if (unit === 'corrected_cubic_metres') {
      throw new CalculationInputError('unit_not_for_category', 'This environment does not take natural gas in std m³ yet.');
    }
    if (unit === 'standard_cubic_metres') {
      if (volumeCorrection !== null) {
        throw new CalculationInputError('parameters_not_applicable', 'Standard cubic metres take no volume correction factor.');
      }
      return null;
    }
    if (unit === 'cubic_metres') {
      if (volumeCorrection === null) {
        throw new NoEmissionFactorError('A natural gas reading in m³ in Türkiye needs its volume correction factor to reach Sm³.', {
          code: 'no_conversion',
          coverage,
        });
      }
      return null;
    }
    throw new NoEmissionFactorError(
      "Natural gas in Türkiye is priced on the net calorific basis. Enter the volume in Sm³ or m³, or the energy in kWh or MWh with the bill's calorific basis.",
      { code: 'calorific_basis_mismatch', coverage },
    );
  }

  /**
   * An energy bill's net kWh (ng-kwh-engine): MWh to kWh by definition, then
   * the chain's gross-to-net ratio. `conversionFactor` is the whole multiplier
   * from the entered unit, `conversionBasis` names each step, and the snapshot
   * cites no conversion row, because none was read.
   */
  private pricedNetEnergy(value: number, unit: string, category: string, chain: NaturalGasChain): NormalizationResult {
    const steps = normalize(value, unit, category, null);
    const bases = [
      ...(steps.conversionBasis ? [steps.conversionBasis] : []),
      ...(chain.basis !== undefined
        ? [chain.basis]
        : chain.multiplier !== 1
        ? [
            'gross to net calorific basis × reference_ncv / reference_gcv of the factor\'s release ' +
              `(${chain.rowsUsed.map((r) => r.value).join(' / ')})`,
          ]
        : []),
    ];
    const wholeMultiplier = (steps.conversionFactor ?? 1) * chain.multiplier;
    if (!Number.isFinite(wholeMultiplier) || wholeMultiplier <= 0) {
      throw new CalculationInputError('record_parameters_invalid', 'These calculation inputs are too extreme to calculate with.');
    }
    if (bases.length === 0) return steps;
    return {
      normalizedValue: steps.normalizedValue * chain.multiplier,
      normalizedUnit: steps.normalizedUnit,
      conversionApplied: true,
      conversionFactor: wholeMultiplier,
      conversionBasis: bases.join(' Then: '),
    };
  }

  /** The capacity method's inputs (D7, D11), asked before the library is. */
  private assertRefrigerantInputs(input: CalculationInput, parameters: RefrigerantRecordParameters | null): void {
    // An edit may inherit a unit from before the category map (`enforceCategoryUnit`),
    // and the method's capacities are kg.
    if (storedUnit(input.unit) !== 'kg') {
      throw new CalculationInputError('unit_not_for_category', 'A refrigerant record in Türkiye is in kg.');
    }
    if (input.reportingPeriod !== 'annual') {
      throw new CalculationInputError(
        'reporting_period_not_annual',
        'A refrigerant record in Türkiye is annual: its leak rates are yearly.',
      );
    }
    if (parameters === null) return;
    const total = parameters.equipment.reduce((sum, line) => sum + line.capacityKg, 0);
    const largest = Math.max(Math.abs(total), Math.abs(input.value));
    if (Math.abs(total - input.value) > NUMBER_TOLERANCE * largest) {
      throw new CalculationInputError(
        'equipment_sum_mismatch',
        'The quantity of a refrigerant record is its total installed capacity: the sum of its equipment capacities.',
      );
    }
  }
}
