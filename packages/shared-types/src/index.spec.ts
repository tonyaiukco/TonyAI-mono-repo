import { describe, it, expect } from 'vitest';
import {
  inventoryReportingPeriodsFor,
  tonnesDisplayOptions,
  tonnesFixedDisplayOptions,
  networkGasScaling,
  EQUIPMENT_TYPES,
  EQUIPMENT_TYPES_WITH_ALTERNATIVE,
  isRecordActivityTypeAllowed,
  recordActivityTypesFor,
  CAPACITY_METHOD_CATEGORIES,
  COOLING_EQUIPMENT_TYPES,
  FIRE_SUPPRESSION_EQUIPMENT_TYPES,
  REFRIGERANT_TYPES_NOT_OFFERED,
  acceptedEquipmentTypes,
  allowsAlternativeLeakRate,
  isCapacityMethodCategory,
  offeredActivityTypes,
  offeredEquipmentTypes,
  isProvenanceSnapshot,
  refrigerantTermMassKg,
  type RefrigerantTerm,
  CATEGORY_ACTIVITY_TYPES,
  ENERGY_BALANCE_TOLERANCE,
  GENERATION_FUEL_RECORD_STATES,
  SELF_GENERATION_FUEL_RECORDS,
  generationFuelRecordFor,
  isGenerationFuelRecordState,
  selfGenerationBalance,
  normalizeRecordParameters,
  GENERATION_TOPOLOGIES,
  ACCEPTED_GENERATION_TOPOLOGIES,
  SELF_GENERATION_SOURCES,
  SELF_GENERATION_KEYS,
  isGenerationTopology,
  isAcceptedGenerationTopology,
  isSelfGenerationSource,
  recordParameterShape,
  selfGenerationIssue,
  type ElectricityRecordParameters,
  API_ERROR_PARAMS,
  API_ERROR_SENTENCE_SELECTORS,
  API_ERROR_STATUS,
  CATEGORY_SCOPE_MAP,
  CATEGORY_UNITS,
  mayAuthorRecords,
  mayReadRecordTrail,
  mayReadFuelBatchTrail,
  FUEL_BATCH_TRAIL_EVENT_KINDS,
  RECORD_TRAIL_EVENT_KINDS,
  mayEditRecord,
  mayRecallRecord,
  mayCopyVoidedRecord,
  isRecallable,
  RECALLABLE_STATUSES,
  EDITABLE_RECORD_STATUSES,
  AUDIT_ACTIONS,
  acceptsBulkSubmit,
  BULK_SUBMITTABLE_STATUSES,
  isSubmittable,
  needsEvidenceBeforeSubmit,
  SUBMITTABLE_STATUSES,
  ANOMALY_BASELINE_PERIODS,
  ANOMALY_MIN_PRIORS,
  anomalyBasis,
  isLegacyShortWindowVerdict,
  isLegacyPreCeilingVerdict,
  isCeilingFlag,
  firstPeriodCeiling,
  withFirstPeriodCeiling,
  varianceBasisOf,
  FIRST_PERIOD_CEILINGS,
  CEILING_UNIT_MULTIPLIERS,
  MARINE_GAS_OIL_CEILING_KG,
  REFRIGERANT_LINE_CEILING_KG,
  REFRIGERANT_REFILL_RATIO,
  refrigerantRefillCeilingKg,
  anomalyNotEvaluated,
  computeAnomalyVerdict,
  ANOMALY_THRESHOLD,
  isAnomalyEvaluated,
  ACTIVITY_RECORD_STATUSES,
  entityLabel,
  UNNAMED_SITE_ENTITY_LABEL,
  WHOLE_COMPANY_ENTITY_LABEL,
  ACTIVITY_UNITS,
  canonicalPeriodValue,
  MONTH_NAMES,
  PERIOD_VALUES,
  REPORTING_PERIODS,
  COUNTED_STATUSES,
  PENDING_REVIEW_STATUSES,
  appliesUnitConversion,
  CATEGORIES,
  EVIDENCE_REQUIRED_CATEGORIES,
  FACTORLESS_RECORDABLE_CATEGORIES,
  INVOICE_TRACKED_CATEGORIES,
  isCalculated,
  isEvidenceRequired,
  isInvoiceTracked,
  isRecordableWithoutFactor,
  isUncalculated,
  TRACKING_GRANULARITIES,
  unitSymbol,
  unitsForCategory,
  unitsForRecord,
  trNaturalGasUnits,
  isReadingDate,
  gasConfirmationShape,
  naturalGasQuantities,
  GROSS_KWH_PER_SM3,
  type CalculationResult,
  type UncalculatedSnapshot,
  BULK_EQUIPMENT_COLUMNS,
  BULK_GAS_PARAMETER_COLUMNS,
  BULK_GAS_BASIS_COLUMN,
  BULK_GAS_INPUT_COLUMNS,
  PARAMETERS_REQUIRED_INPUTS,
  BULK_UPLOAD_COLUMNS,
  BULK_UPLOAD_REQUIRED_COLUMNS,
  BULK_UPLOAD_ERROR_CODES,
  BULK_UPLOAD_WARNING_CODES,
  BULK_SUBMIT_ISSUE_CODES,
  BULK_SUBMIT_MAX_IDS,
  BULK_UPLOAD_MAX_ROWS,
  EVIDENCE_MAX_LINKED_RECORDS,
  ENGLISH_ENTITY_WORDS,
} from './index';

/**
 * The first tests in this package.
 *
 * They exist because `isCalculated()` is the predicate the whole WP17 change
 * rests on — every total, every export cell and every screen branches on it —
 * and it had no direct coverage at all: `packages/shared-types` had no `test`
 * script, so `pnpm test` ran nothing for it and mutating the predicate stayed
 * green across all 400-odd API tests.
 */

const calculated: CalculationResult = {
  category: 'Electricity',
  geographyCode: 'TR',
  reportingYear: 2026,
  scope: 2,
  inputValue: 1000,
  inputUnit: 'kWh',
  normalizedValue: 1000,
  normalizedUnit: 'kWh',
  conversionApplied: false,
  kgCo2e: 440,
  tCo2e: 0.44,
  factorId: 'factor-1',
  factorValue: 0.44,
  factorUnit: 'kgCO2e/kWh',
  methodology: 'location-based',
  source: 'demo',
  version: '2026.1',
};

const uncalculated: UncalculatedSnapshot = {
  snapshotSchema: 1,
  category: 'Water',
  geographyCode: 'TR',
  reportingYear: 2026,
  scope: 3,
  inputValue: 250,
  inputUnit: 'cubic_metres',
  reasonCode: 'no_emission_factor',
  reason: 'No emission factor is available for "Water"',
};

describe('isCalculated', () => {
  it('accepts a full factor-backed snapshot', () => {
    expect(isCalculated(calculated)).toBe(true);
  });

  it('rejects the uncalculated shape', () => {
    expect(isCalculated(uncalculated)).toBe(false);
  });

  it('rejects null and undefined rather than throwing', () => {
    expect(isCalculated(null)).toBe(false);
    expect(isCalculated(undefined)).toBe(false);
  });

  it('rejects an empty factorId', () => {
    // The `.length > 0` leg: `typeof '' === 'string'` is true, so without it a
    // snapshot carrying an empty id would narrow to "calculated".
    expect(isCalculated({ ...calculated, factorId: '' })).toBe(false);
  });

  it('rejects a factorId that is not a string', () => {
    expect(
      isCalculated({ ...calculated, factorId: 42 } as unknown as CalculationResult),
    ).toBe(false);
  });

  it('fails SAFE on a snapshot with a factor but no usable figure', () => {
    // How this occurs in practice: `NaN` and `Infinity` have no JSON
    // representation and serialise to `null` on the way into the column. The
    // predicate must not hand such a row to a formatter that will render "NaN"
    // to a user or throw on it.
    expect(isCalculated({ ...calculated, tCo2e: null } as unknown as CalculationResult)).toBe(false);
    expect(isCalculated({ ...calculated, tCo2e: NaN })).toBe(false);
    expect(isCalculated({ ...calculated, tCo2e: Infinity })).toBe(false);
  });
});

describe('isUncalculated', () => {
  it('recognises the explicit no-figure shape', () => {
    expect(isUncalculated(uncalculated)).toBe(true);
  });

  it('is not simply the negation of isCalculated', () => {
    // A malformed snapshot is neither: the display paths need to tell "the API
    // recorded why" from "this row is broken", and folding them together would
    // make a broken row render a confident, empty explanation.
    const malformed = { category: 'Water' } as unknown as UncalculatedSnapshot;
    expect(isCalculated(malformed)).toBe(false);
    expect(isUncalculated(malformed)).toBe(false);
  });

  it('rejects a calculated snapshot', () => {
    expect(isUncalculated(calculated)).toBe(false);
  });
});

describe('category rule sets', () => {
  it('every listed category is a real category', () => {
    for (const list of [
      EVIDENCE_REQUIRED_CATEGORIES,
      INVOICE_TRACKED_CATEGORIES,
      FACTORLESS_RECORDABLE_CATEGORIES,
    ]) {
      for (const category of list) {
        expect(CATEGORIES).toContain(category);
      }
    }
  });

  it('holds the invariant the stored reason string depends on', () => {
    // `compute()` writes a frozen sentence saying the entry is kept for
    // invoice-level completeness. That sentence is only true while everything
    // recordable-without-a-factor is also invoice-tracked.
    for (const category of FACTORLESS_RECORDABLE_CATEGORIES) {
      expect(isInvoiceTracked(category)).toBe(true);
    }
  });

  it('keeps the evidence gate and the completeness denominator distinct', () => {
    // Fuel is the case that proves they are different questions: it needs a
    // fuel log to be submitted, but it is not a metered utility and must not
    // inherit a `locations × 12 months` denominator.
    expect(isEvidenceRequired('Fuel')).toBe(true);
    expect(isInvoiceTracked('Fuel')).toBe(false);
  });

  it('requires evidence for every Scope 1 and Scope 2 category (K3)', () => {
    // The gap BUG-R2-02 found: Mobile Combustion, Refrigerants and Fugitive Gas
    // became calculable after the list was written and were never added. A new
    // Scope 1–2 category fails here until someone decides its evidence rule.
    const scope12 = CATEGORIES.filter((c) => CATEGORY_SCOPE_MAP[c] !== 3);
    expect(scope12.length).toBeGreaterThan(0);
    for (const category of scope12) {
      expect(isEvidenceRequired(category)).toBe(true);
    }
    for (const category of ['Mobile Combustion', 'Refrigerants', 'Fire Suppression', 'Fugitive Gas']) {
      expect(isEvidenceRequired(category)).toBe(true);
    }
  });

  it('requires evidence for Water alone among Scope 3 categories', () => {
    const scope3Required = CATEGORIES.filter(
      (c) => CATEGORY_SCOPE_MAP[c] === 3 && isEvidenceRequired(c),
    );
    expect(scope3Required).toEqual(['Water']);
    expect(isEvidenceRequired('Waste')).toBe(false);
    expect(isEvidenceRequired('Business Travel')).toBe(false);
  });

  it('requires evidence for every invoice-tracked category', () => {
    // Water is the one that was missed: with no factor there is no figure and
    // no anomaly check, so the invoice is its only verification.
    for (const category of INVOICE_TRACKED_CATEGORIES) {
      expect(isEvidenceRequired(category)).toBe(true);
    }
  });

  it('only Water may be recorded without a factor', () => {
    expect(isRecordableWithoutFactor('Water')).toBe(true);
    // The categories the product deliberately keeps unreportable until Phase 4
    // supplies cited factor values (round-1 DE-4 and DE-5).
    expect(isRecordableWithoutFactor('Refrigerants')).toBe(false);
    expect(isRecordableWithoutFactor('Mobile Combustion')).toBe(false);
    expect(isRecordableWithoutFactor('Electricity')).toBe(false);
  });
});

describe('unitsForCategory', () => {
  it('offers exactly one unit for Water', () => {
    const units = unitsForCategory('Water');
    expect(units.map((u) => u.value)).toEqual(['cubic_metres']);
  });

  it('never labels the shared m³ token as a natural-gas unit', () => {
    // The same token is the ONLY option for Water, where "(natural gas)" read
    // as a mislabelled field rather than a shared unit.
    const [m3] = unitsForCategory('Water');
    expect(m3.label).not.toMatch(/natural gas/i);
  });

  it('leaves a category with no rule unconstrained but never offers a blocked unit', () => {
    const units = unitsForCategory('Business Travel');
    expect(units.length).toBeGreaterThan(1);
    expect(units.every((u) => !u.blocked)).toBe(true);
  });
});

describe('Türkiye natural gas units (specification v3.1)', () => {
  const offered = (...args: Parameters<typeof unitsForRecord>) => unitsForRecord(...args).map((u) => u.value);

  it('offers the invoice order under v3.1 and the four former units under v2.1', () => {
    expect(offered('Natural Gas', 'TR', null, 'v3.1')).toEqual(['cubic_metres', 'corrected_cubic_metres', 'standard_cubic_metres', 'kWh', 'MWh']);
    expect(offered('Natural Gas', 'TR', null, 'v2.1')).toEqual(['cubic_metres', 'standard_cubic_metres', 'kWh', 'MWh']);
    expect(offered('Natural Gas', 'TR')).toEqual(offered('Natural Gas', 'TR', null, 'v2.1'));
  });

  it('offers std m³ to nothing else: no other category, geography or unmapped Scope 3 category', () => {
    for (const category of CATEGORIES) {
      expect(unitsForCategory(category).map((u) => u.value), category).not.toContain('corrected_cubic_metres');
      for (const geography of ['UK', 'TR', null]) {
        if (category === 'Natural Gas' && geography === 'TR') continue;
        expect(offered(category, geography, null, 'v3.1'), `${category} ${geography}`).not.toContain('corrected_cubic_metres');
      }
    }
  });

  it('evaluates a ceiling for every unit it offers', () => {
    for (const unit of trNaturalGasUnits('v3.1')) {
      expect(firstPeriodCeiling({ category: 'Natural Gas', activityType: null, activityValue: 1, activityUnit: unit }), unit).not.toBeNull();
    }
  });

  it('names the three inputs that can be read in two ways, and nothing else', () => {
    expect(gasConfirmationShape('standard_cubic_metres', { billedGcvKcalPerSm3: 9400 })).toBe('sm3_billed_gcv');
    expect(gasConfirmationShape('standard_cubic_metres', { billedGcvKcalPerSm3: 9155 })).toBe('sm3_billed_gcv');
    expect(gasConfirmationShape('standard_cubic_metres', { ncvKcalPerSm3: 8250.5 })).toBe('sm3_ncv');
    expect(gasConfirmationShape('cubic_metres', { volumeCorrectionFactor: 1.2, ncvKcalPerSm3: 8250 })).toBe('m3_ncv');
    for (const [unit, parameters] of [
      ['standard_cubic_metres', null], ['standard_cubic_metres', { ncvKcalPerSm3: 8250 }], ['standard_cubic_metres', { ncvKcalPerSm3: null }],
      ['cubic_metres', { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 }], ['corrected_cubic_metres', { billedGcvKcalPerSm3: 9400 }],
      ['kWh', { cvBasis: 'gross' }],
    ] as const) expect(gasConfirmationShape(unit, parameters), unit).toBeNull();
  });

  it('works out corrected volume, Sm³ (9,155) and invoice energy from the invoice example', () => {
    const reference = { gcvKcalPerSm3: 9155, grossKwhPerSm3: GROSS_KWH_PER_SM3 };
    const of = (value: number, unit: string, parameters?: Parameters<typeof naturalGasQuantities>[0]['parameters']) =>
      naturalGasQuantities({ value, unit, parameters }, reference);
    const billed = of(1000, 'cubic_metres', { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 });
    expect(billed?.correctedStdM3).toBe(1200);
    expect(billed?.normalisedSm3?.toFixed(6)).toBe('1232.113599');
    expect(billed?.invoiceKwh?.toFixed(2)).toBe('13109.69');
    expect(of(1200, 'corrected_cubic_metres', { billedGcvKcalPerSm3: 9400 })).toEqual(billed);
    expect(of(1000, 'cubic_metres', { volumeCorrectionFactor: 1.2 })?.invoiceKwh?.toFixed(2)).toBe('12768.00');
    expect(of(12, 'MWh', { cvBasis: 'gross' })?.normalisedSm3?.toFixed(6)).toBe('1127.819549');
    expect(of(12, 'MWh', { cvBasis: 'net' })).toEqual({ correctedStdM3: null, normalisedSm3: null, invoiceKwh: null });
    // Never a factor of 1 in place of a missing one, nor a basis of its own.
    expect(of(1000, 'cubic_metres', { billedGcvKcalPerSm3: 9400 })).toBeNull();
    expect(of(12000, 'kWh')).toBeNull();
    expect(of(100, 'therms')).toBeNull();
  });

  it('reads a reading date as a real calendar date', () => {
    for (const date of ['2026-01-31', '2024-02-29', '1900-01-01', '2099-12-31']) expect(isReadingDate(date), date).toBe(true);
    for (const date of ['2026-02-30', '2025-02-29', '2026-13-01', '1899-12-31', '2100-01-01', '31.01.2026', '2026-1-1', '', null, 20260131]) {
      expect(isReadingDate(date), String(date)).toBe(false);
    }
  });
});

describe('TRACKING_GRANULARITIES', () => {
  it('offers exactly the two the Prisma enum declares', () => {
    // The DTO validates against this list, and deleting the `@IsIn` that reads
    // it was a surviving mutant — any string was accepted as a granularity.
    expect([...TRACKING_GRANULARITIES]).toEqual(['subsidiary', 'location']);
  });
});

describe('unitSymbol', () => {
  it('writes the m³ token as a unit, not as a storage key', () => {
    // "Recorded as 250 cubic_metres" reached three screens. The token is how
    // the value is stored; it is not how a unit is written next to a number.
    expect(unitSymbol('cubic_metres')).toBe('m³');
    expect(unitSymbol('standard_cubic_metres')).toBe('Sm³');
    expect(unitSymbol('uk_gallons')).toBe('UK gal');
    expect(unitSymbol('passenger_kilometres')).toBe('p-km');
  });

  it('never leaves an underscore in a symbol', () => {
    for (const unit of ACTIVITY_UNITS) {
      expect(unit.symbol).not.toMatch(/_/);
      expect(unit.symbol.length).toBeGreaterThan(0);
    }
  });

  it('falls back to the raw token for an unknown unit', () => {
    // Preferable to rendering nothing at all beside a number.
    expect(unitSymbol('furlongs')).toBe('furlongs');
  });
});

describe('appliesUnitConversion', () => {
  it('is true for natural gas in m³ — the ×11.36 case the note describes', () => {
    expect(appliesUnitConversion('cubic_metres', 'Natural Gas')).toBe(true);
  });

  it('is FALSE for water in m³, which is the bug this predicate exists for', () => {
    // Keyed on the unit alone, Data Entry told the user their water meter had
    // been converted to kWh at the natural-gas calorific value. Nothing about a
    // water reading is converted: with no factor there is nothing to convert
    // towards, and the stored snapshot carries the raw input by design.
    expect(appliesUnitConversion('cubic_metres', 'Water')).toBe(false);
  });

  it('is false when the unit is already the base unit', () => {
    expect(appliesUnitConversion('kWh', 'Electricity')).toBe(false);
    expect(appliesUnitConversion('litres', 'Fuel')).toBe(false);
  });

  it('is true for standard_cubic_metres on Natural Gas — unblocked by LP4-02 PR2', () => {
    // standard_cubic_metres was blocked before LP4-02 PR2 (no sourced NCV);
    // now unblocked: only a sourced row of a release prices or converts it (D5).
    expect(appliesUnitConversion('standard_cubic_metres', 'Natural Gas')).toBe(true);
  });

  it('is false for a unit this build does not know', () => {
    expect(appliesUnitConversion('furlongs', 'Natural Gas')).toBe(false);
  });

  it('never claims a conversion for any factor-less category', () => {
    // The invariant, rather than one example: whatever ends up on the
    // factor-less list, no unit may be described as converting for it.
    for (const category of FACTORLESS_RECORDABLE_CATEGORIES) {
      for (const unit of ACTIVITY_UNITS) {
        expect(appliesUnitConversion(unit.value, category)).toBe(false);
      }
    }
  });
});

describe('COUNTED_STATUSES — what the inventory counts', () => {
  it('is an allow-list: nothing uncommitted, and nothing withdrawn', () => {
    // This list is the reason a new status is safe to add — it counts towards
    // nothing until someone opts it in here. That property is invisible to the
    // compiler (`satisfies` only proves membership of the enum), so it is
    // asserted rather than assumed.
    expect(COUNTED_STATUSES).not.toContain('draft');
    expect(COUNTED_STATUSES).not.toContain('rejected');
    expect(COUNTED_STATUSES).not.toContain('voided');
    expect([...COUNTED_STATUSES]).toEqual([
      'submitted',
      'under_review',
      'approved',
      'locked',
    ]);
  });

  it('contains every status the review queue is made of', () => {
    // A real invariant, not a tautology: a submitted record BOTH counts towards
    // the inventory and sits in the queue. If these two lists ever disagreed,
    // the reviewer's queue and the reported totals would describe different
    // records, and neither screen would show the discrepancy.
    for (const status of PENDING_REVIEW_STATUSES) {
      expect(COUNTED_STATUSES).toContain(status);
    }
  });

  it('is a subset of the statuses that exist', () => {
    for (const status of COUNTED_STATUSES) {
      expect(ACTIVITY_RECORD_STATUSES).toContain(status);
    }
  });

  it('splits into awaiting-review and accepted, with no third kind', () => {
    // WP19's review gate is exactly the complement of "accepted" within this
    // list, and the completeness verdict reads it on both of its branches. A
    // new counted status that is neither pending nor accepted would land
    // silently on the accepted side and turn a cell green without anyone
    // deciding it should — so the partition is asserted here, where the list
    // lives, instead of being inferred at the call sites that consume it.
    const pending = new Set<string>(PENDING_REVIEW_STATUSES);
    const accepted = COUNTED_STATUSES.filter((s) => !pending.has(s));
    expect(accepted).toEqual(['approved', 'locked']);
    expect(accepted.length + PENDING_REVIEW_STATUSES.length).toBe(
      COUNTED_STATUSES.length,
    );
  });
});

describe('the periodValue vocabulary', () => {
  it('covers every granularity, and nothing else', () => {
    expect(Object.keys(PERIOD_VALUES).sort()).toEqual([...REPORTING_PERIODS].sort());
    expect(PERIOD_VALUES.monthly).toHaveLength(12);
    expect(PERIOD_VALUES.quarterly).toEqual(['Q1', 'Q2', 'Q3', 'Q4']);
    // `annual` is a fixed token, NOT the year. The year has its own column, and
    // a periodValue that sometimes held it would make the uniqueness key mean
    // two different things.
    expect(PERIOD_VALUES.annual).toEqual(['Annual']);
    expect(MONTH_NAMES[0]).toBe('January');
    expect(MONTH_NAMES[11]).toBe('December');
  });

  it('is already canonical — every listed value round-trips to itself', () => {
    // If this ever failed, the list and the canonicaliser would disagree about
    // what "canonical" means, and every write would normalise to a spelling the
    // dropdowns do not offer.
    for (const period of REPORTING_PERIODS) {
      for (const value of PERIOD_VALUES[period]) {
        expect(canonicalPeriodValue(period, value)).toBe(value);
      }
    }
  });

  it('accepts any casing and any surrounding space, and answers with one spelling', () => {
    // This asymmetry IS the fix. Validation was already case-insensitive, which
    // is exactly how `"january"` got in; what was missing was storing the
    // answer rather than the question.
    expect(canonicalPeriodValue('monthly', 'january')).toBe('January');
    expect(canonicalPeriodValue('monthly', 'JANUARY')).toBe('January');
    expect(canonicalPeriodValue('monthly', '  JaNuArY  ')).toBe('January');
    expect(canonicalPeriodValue('quarterly', 'q4')).toBe('Q4');
    expect(canonicalPeriodValue('annual', ' annual ')).toBe('Annual');
  });

  it('refuses a value that names no period, rather than guessing', () => {
    // Canonicalising must never become "accept anything and pick something".
    expect(canonicalPeriodValue('monthly', 'Mar')).toBeNull();
    expect(canonicalPeriodValue('monthly', '2024-03')).toBeNull();
    expect(canonicalPeriodValue('monthly', '')).toBeNull();
    // Right token, wrong granularity — the pair is what identifies a period.
    expect(canonicalPeriodValue('quarterly', 'January')).toBeNull();
    expect(canonicalPeriodValue('monthly', 'Q1')).toBeNull();
    expect(canonicalPeriodValue('annual', 'January')).toBeNull();
    // An unknown granularity must not throw on the index lookup.
    expect(canonicalPeriodValue('weekly', 'January')).toBeNull();
  });

  it('pins the calendar in order, because the order is what attributes quarters', () => {
    // Not decoration. This list drives month -> quarter attribution
    // (`quarterOf`), the monthly trend sort key and label, and the anomaly
    // baseline's period ordering. Swapping June and July puts June in Q3 and
    // July in Q2 — and before this assertion existed that mutant passed all
    // 643 tests, because the only quarter-attribution fixture uses Jan/Feb/Apr.
    // Length-and-endpoints was never enough.
    expect([...MONTH_NAMES]).toEqual([
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ]);
  });

  it('cannot be reshaped by a consumer at runtime', () => {
    // `readonly` is compile-time only, and this list now decides record
    // identity — a consumer that pushed onto it would silently re-mean every
    // stored period.
    expect(Object.isFrozen(PERIOD_VALUES)).toBe(true);
    expect(Object.isFrozen(PERIOD_VALUES.monthly)).toBe(true);
    expect(() => {
      (PERIOD_VALUES.monthly as unknown as string[]).push('Smarch');
    }).toThrow();
    expect(MONTH_NAMES).toHaveLength(12);
  });

  it('answers null, never throws, for a granularity off Object.prototype', () => {
    // `PERIOD_VALUES` inherits `Object.prototype`, so a truthiness guard let
    // these through to `.find` and died with a TypeError — where the predicate
    // this replaced simply returned false. `reporting_period` is a plain text
    // column, so this is reachable from data, not just from a hostile caller.
    for (const key of [
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      '__proto__',
    ]) {
      expect(canonicalPeriodValue(key, 'January')).toBeNull();
    }
  });
});

describe('entityLabel — one phrase for the reporting entity', () => {
  it('is the phrase the app and every export print, spelled out here', () => {
    // Pinned against the LITERAL, not against itself: asserting
    // `entityLabel(x) === WHOLE_COMPANY_ENTITY_LABEL` passes just as happily
    // with the constant redefined to 'Whole parent company' — which means
    // something else entirely (the holding, in the report scope filter).
    expect(WHOLE_COMPANY_ENTITY_LABEL).toBe('Whole subsidiary');
    expect(UNNAMED_SITE_ENTITY_LABEL).toBe('Facility (name unavailable)');
  });

  it('prints the site name when the record is attributed to one', () => {
    expect(entityLabel({ locationId: 'loc-1', locationName: 'Istanbul HQ' })).toBe('Istanbul HQ');
  });

  it('falls back to the whole company for a subsidiary-level record', () => {
    expect(entityLabel({ locationId: null, locationName: null })).toBe('Whole subsidiary');
    expect(entityLabel({})).toBe('Whole subsidiary');
  });

  it('says a site is involved even when its NAME did not come back', () => {
    // The case a name-only helper gets wrong: `locationName` is optional on the
    // contract because it rides on an `include` some queries do not ask for, so
    // keying on the name alone calls a SITE row "the whole company" the first
    // time a caller passes a record loaded without the join. That is a
    // misstatement of the reporting entity in an artifact an auditor keeps.
    expect(entityLabel({ locationId: 'loc-1' })).toBe('Facility (name unavailable)');
    expect(entityLabel({ locationId: 'loc-1', locationName: '   ' })).toBe(
      'Facility (name unavailable)',
    );
  });

  it('treats a blank name as no name — a ledger cell must never be empty', () => {
    // '   ' is truthy. Without the trim this prints an empty cell in an
    // audit-ready export, which reads as a missing value, not as a level.
    expect(entityLabel({ locationName: '   ' })).toBe('Whole subsidiary');
    expect(entityLabel({ locationId: 'l', locationName: '  Izmir Plant  ' })).toBe('Izmir Plant');
  });

  it("takes a screen's own two phrases, by the same rule", () => {
    const words = { wholeCompany: 'W', unnamedSite: 'U' };
    expect(entityLabel({}, words)).toBe('W');
    expect(entityLabel({ locationId: 'loc-1' }, words)).toBe('U');
    expect(entityLabel({ locationId: 'loc-1', locationName: ' Izmir ' }, words)).toBe('Izmir');
    expect(ENGLISH_ENTITY_WORDS).toEqual({ wholeCompany: 'Whole subsidiary', unnamedSite: 'Facility (name unavailable)' });
  });
});

describe('the anomaly rule (VAR §4)', () => {
  // These two numbers were module-private inside `activity-records.service.ts`
  // until WP21 moved them here so a screen could state the same rule. Promoting
  // a constant into the contract package means any package can now import it,
  // so a one-character edit reaches everything — and nothing in this package
  // said what the numbers were. The suite constrained the threshold only to the
  // open interval (0.32, 0.98), incidentally, through API fixtures.
  it('is 50% deviation from a 3-period rolling average', () => {
    expect(ANOMALY_THRESHOLD).toBe(0.5);
    expect(ANOMALY_BASELINE_PERIODS).toBe(3);
  });

  it('runs on as little as one earlier period (BUG-R2-07, 2026-11-11)', () => {
    // Pinned for the same reason as the two above: raising this to 2 or 3
    // silently takes every first-year series back out of the gate.
    expect(ANOMALY_MIN_PRIORS).toBe(1);
  });

  describe('isAnomalyEvaluated', () => {
    const evaluated = { anomalyFlag: false, anomalyBaselinePriorCount: 3, anomalyBaselineTCo2e: 41.2 };

    it('is true on a full window with a usable divisor', () => {
      expect(isAnomalyEvaluated(evaluated)).toBe(true);
    });

    it.each([1, 2])('is true on a limited window of %i priors with an average', (priors) => {
      expect(
        isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: priors, anomalyBaselineTCo2e: 41.2 }),
      ).toBe(true);
    });

    it('is false when the pool was never queried', () => {
      expect(
        isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: null, anomalyBaselineTCo2e: null }),
      ).toBe(false);
    });

    it('is false with no earlier period', () => {
      expect(
        isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: 0, anomalyBaselineTCo2e: null }),
      ).toBe(false);
    });

    it.each([1, 2])(
      'is false on a verdict of %i priors written before the short-history check',
      (priors) => {
        // Count without an average: the old rule's "not evaluated". It stays
        // not evaluated — the record is not re-scored because the rule changed.
        expect(
          isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: priors, anomalyBaselineTCo2e: null }),
        ).toBe(false);
      },
    );

    it.each([1, 2])('is false when a limited window of %i averages to zero', (priors) => {
      expect(
        isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: priors, anomalyBaselineTCo2e: 0 }),
      ).toBe(false);
    });

    it('is false when a full window averages to zero', () => {
      // The subtlest of the four: three priors, an average, and still no ratio.
      // A hand-written `priorCount === 3` check at a call site would call this
      // evaluated and render 500 tCO₂e against three zero priors as clean.
      expect(
        isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: 3, anomalyBaselineTCo2e: 0 }),
      ).toBe(false);
    });

    it('is false when a full window somehow carries no average', () => {
      expect(
        isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: 3, anomalyBaselineTCo2e: null }),
      ).toBe(false);
    });

    it('does not treat a count above the window as evaluated', () => {
      // Bounded above: a count above the window means the rule that
      // produced it disagrees with the one reading it, and "evaluated" would be
      // the wrong thing to conclude from a contradiction.
      expect(
        isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: 4, anomalyBaselineTCo2e: 41.2 }),
      ).toBe(false);
    });
  });

  // Design D4's table, row by row: what the three stored columns mean.
  describe('anomalyBasis and isLegacyShortWindowVerdict', () => {
    it.each([
      // [count, average, basis, legacy]
      [null, null, null, false], // no figure of its own
      [0, null, null, false], // no earlier period
      [1, null, null, true], // scored before the short-history check
      [2, null, null, true],
      [1, 0, null, false], // zero average
      [2, 0, null, false],
      [1, 10, 'limited', false],
      [2, 10, 'limited', false],
      [3, 0, null, false],
      [3, null, null, false], // a full window with no average is not legacy
      [3, 10, 'full', false],
      [4, 10, null, false], // a count the rule cannot produce
    ] as const)('count %s, average %s → basis %s, legacy %s', (count, average, basis, legacy) => {
      const record = { anomalyFlag: false, anomalyBaselinePriorCount: count, anomalyBaselineTCo2e: average };
      expect(anomalyBasis(record)).toBe(basis);
      expect(isLegacyShortWindowVerdict(record)).toBe(legacy);
    });
  });
});

describe('computeAnomalyVerdict', () => {
  // The fold moved here in WP21 PR 3 so `pnpm anomaly:recompute` and the API
  // could not produce different verdicts for one record. These cases are the
  // rule itself; the service's own spec covers SELECTING the pool.
  it('flags a value more than the threshold away from a full window', () => {
    expect(computeAnomalyVerdict(19.8, [10, 10, 10])).toEqual({
      anomalous: true,
      priorCount: 3,
      baseline: 10,
    });
  });

  it('does not flag a deviation of exactly the threshold (§4.2 says MORE than)', () => {
    // Binary-exact on purpose: 15, 10 and the 5 between them are representable,
    // so this is the boundary and not a value near it.
    expect(computeAnomalyVerdict(15, [10, 10, 10]).anomalous).toBe(false);
  });

  it('does not run with no earlier period — the count is reported, the baseline is not', () => {
    expect(computeAnomalyVerdict(19.8, [])).toEqual({
      anomalous: false,
      priorCount: 0,
      baseline: null,
    });
  });

  // BUG-R2-07: one or two earlier periods are a limited-history verdict, under
  // the same threshold. Binary-exact values, so each is the boundary itself.
  it.each([
    [16, true],
    [15, false], // exactly 50% above: §4.2 says MORE than
    [5, false], // exactly 50% below
    [4, true],
  ])('judges %d against ONE prior of 10 → anomalous %s', (current, anomalous) => {
    expect(computeAnomalyVerdict(current, [10])).toEqual({
      anomalous,
      priorCount: 1,
      baseline: 10,
    });
  });

  it('averages TWO priors', () => {
    expect(computeAnomalyVerdict(14, [8, 12])).toEqual({
      anomalous: false,
      priorCount: 2,
      baseline: 10,
    });
    expect(computeAnomalyVerdict(19.8, [8, 12]).anomalous).toBe(true);
  });

  it('lets a figureless prior consume a slot rather than reaching past it', () => {
    // Four comparable periods exist, one of them without a figure. The window
    // is still three, so two figures remain and the verdict is on limited
    // history — it does NOT reach back to the fourth to refill the window. The
    // fourth is 40 here so that reaching it would move the average to 20.
    expect(computeAnomalyVerdict(19.8, [10, null, 10, 40])).toEqual({
      anomalous: true,
      priorCount: 2,
      baseline: 10,
    });
  });

  it('does not run on a window of figureless priors only', () => {
    expect(computeAnomalyVerdict(19.8, [null, null, null, 10])).toEqual({
      anomalous: false,
      priorCount: 0,
      baseline: null,
    });
  });

  it('reports a full window that averages zero instead of hiding it', () => {
    expect(computeAnomalyVerdict(500, [0, 0, 0])).toEqual({
      anomalous: false,
      priorCount: 3,
      baseline: 0,
    });
  });

  it('reports a single zero prior the same way: no ratio, no flag', () => {
    const v = computeAnomalyVerdict(500, [0]);
    expect(v).toEqual({ anomalous: false, priorCount: 1, baseline: 0 });
    expect(
      isAnomalyEvaluated({ anomalyFlag: false, anomalyBaselinePriorCount: v.priorCount, anomalyBaselineTCo2e: v.baseline }),
    ).toBe(false);
  });

  it('ignores priors beyond the window', () => {
    // A fourth, much larger prior must not move the average.
    expect(computeAnomalyVerdict(19.8, [10, 10, 10, 1000]).baseline).toBe(10);
  });

  it('flags a value far BELOW its baseline, not only above', () => {
    // VAR §4.2 is an absolute deviation; a collapse in consumption is as much
    // an anomaly as a spike, and a one-sided comparison would miss a meter
    // that stopped reporting.
    expect(computeAnomalyVerdict(1, [10, 10, 10]).anomalous).toBe(true);
  });
});

describe('refrigerantTermMassKg', () => {
  const term: RefrigerantTerm = {
    equipmentType: 'fire_suppression_system',
    leakRateChoice: 'default',
    capacityKg: 50,
    leakRate: 0.02,
    leakedKg: 1,
    refillKg: 35,
  };

  it('uses the refill alone for a marked line', () => {
    expect(refrigerantTermMassKg({ ...term, pricedBy: 'refill' })).toBe(35);
  });

  it('preserves the estimate plus refill for an unmarked historical line', () => {
    expect(refrigerantTermMassKg(term)).toBe(36);
  });

  it('uses the capacity estimate when there is no refill', () => {
    expect(refrigerantTermMassKg({ ...term, refillKg: 0 })).toBe(1);
  });

  it('uses the refill when there is no capacity', () => {
    expect(refrigerantTermMassKg({ ...term, capacityKg: 0, leakedKg: 0 })).toBe(35);
  });
});

describe('first-period typo ceilings (BUG-R2-07 tier 3, Decisions 2026-11-12)', () => {
  const rec = (
    category: string,
    activityValue: number,
    activityUnit: string,
    activityType: string | null = null,
    parameters: unknown = undefined,
  ) => ({ category, activityValue, activityUnit, activityType, parameters });
  const lines = (...capacities: number[]) => ({
    equipment: capacities.map((capacityKg) => ({
      equipmentType: 'chiller',
      capacityKg,
      refillKg: 0,
      leakRateChoice: 'default',
    })),
  });

  it('pins the owner-decided ceilings', () => {
    // A one-character edit here changes what blocks submit for every first
    // period in the product; the values are the team's and the owner's.
    expect(FIRST_PERIOD_CEILINGS).toEqual({
      Electricity: { kWh: 1_000_000 },
      'Natural Gas': { kWh: 2_500_000, standard_cubic_metres: 250_000, cubic_metres: 250_000, corrected_cubic_metres: 250_000 },
      'Mobile Combustion': { litres: 100_000, kg: 100_000 },
      'Fugitive Gas': { standard_cubic_metres: 200_000 },
      Fuel: { litres: 100_000, kg: 150_000 },
    });
    expect(MARINE_GAS_OIL_CEILING_KG).toBe(1_000_000);
    expect(REFRIGERANT_LINE_CEILING_KG).toBe(500);
  });

  it.each([
    // [what, record, above]
    ['electricity with an extra zero', rec('Electricity', 4_500_000, 'kWh'), true],
    ['electricity exactly at the ceiling', rec('Electricity', 1_000_000, 'kWh'), false],
    ['electricity in MWh', rec('Electricity', 1_200, 'MWh'), true],
    ['natural gas by volume', rec('Natural Gas', 300_000, 'standard_cubic_metres'), true],
    ['natural gas in metered m³ (the Sm³ number)', rec('Natural Gas', 260_000, 'cubic_metres'), true],
    ['natural gas in std m³ above', rec('Natural Gas', 250_001, 'corrected_cubic_metres'), true],
    ['natural gas in std m³ exactly at the ceiling', rec('Natural Gas', 250_000, 'corrected_cubic_metres'), false],
    ['natural gas in std m³ with a billed value', rec('Natural Gas', 250_000, 'corrected_cubic_metres', null, { billedGcvKcalPerSm3: 10_000 }), false],
    ['natural gas in kWh below', rec('Natural Gas', 2_400_000, 'kWh'), false],
    ['natural gas in GJ above (9,000 GJ = 2,500,000 kWh)', rec('Natural Gas', 9_001, 'gj'), true],
    ['natural gas in therms below', rec('Natural Gas', 85_000, 'therms'), false],
    ['fuel in UK gallons (90,921.8 L)', rec('Fuel', 20_000, 'uk_gallons', 'diesel'), false],
    ['fuel in US gallons above', rec('Fuel', 27_000, 'us_gallons', 'diesel'), true],
    ['fuel by mass below its own kg ceiling', rec('Fuel', 120_000, 'kg', 'coal'), false],
    ['fuel by mass above', rec('Fuel', 150_001, 'kg', 'coal'), true],
    ['road diesel by mass', rec('Mobile Combustion', 120_000, 'kg', 'diesel'), true],
    ['road fuel in litres above', rec('Mobile Combustion', 100_001, 'litres', 'diesel'), true],
    ['road fuel in tonnes (100 t = 100,000 kg)', rec('Mobile Combustion', 101, 'tonnes', 'diesel'), true],
    ['marine gas oil between the two ceilings', rec('Mobile Combustion', 400_000, 'kg', 'marine_gas_oil'), false],
    ['marine gas oil above, in tonnes', rec('Mobile Combustion', 1_200, 'tonnes', 'marine_gas_oil'), true],
    ['marine gas oil exactly 1,000 t', rec('Mobile Combustion', 1_000, 'tonnes', 'marine_gas_oil'), false],
    ['fugitive gas above', rec('Fugitive Gas', 200_001, 'standard_cubic_metres'), true],
    ['one large refrigerant line', rec('Refrigerants', 770, 'kg', 'R-410A', lines(120, 650)), true],
    ['many small refrigerant lines (600 kg in total)', rec('Refrigerants', 600, 'kg', 'R-410A', lines(...Array(6).fill(100))), false],
    ['a refrigerant line exactly at 500 kg', rec('Refrigerants', 500, 'kg', 'R-410A', lines(500)), false],
    // Fire Suppression is checked per line as Refrigerants is (UAT round 4, BUG-12).
    ['a fire suppression line above 500 kg', rec('Fire Suppression', 6_000, 'kg', 'CO2', lines(6_000)), true],
    ['a fire suppression line of 6 kg (6,000 g entered)', rec('Fire Suppression', 6, 'kg', 'CO2', lines(6)), false],
    ['a dry powder line of 650 kg', rec('Fire Suppression', 650, 'kg', 'dry_powder_or_foam', lines(650)), true],
    ['many small fire suppression lines', rec('Fire Suppression', 900, 'kg', 'HFC-227ea', lines(450, 450)), false],
  ] as const)('%s → above %s', (_what, record, above) => {
    expect(firstPeriodCeiling(record)?.above).toBe(above);
  });

  // The refill ceiling (owner, 2026-11-13): 125% of the line's capacity,
  // capped at 500 kg; 500 kg for a line with no capacity.
  describe('the refrigerant refill ceiling', () => {
    const refillLines = (...pairs: [number, number][]) => ({
      equipment: pairs.map(([capacityKg, refillKg], i) => ({
        equipmentType: ['fire_suppression_system', 'fire_extinguisher', 'chiller'][i],
        capacityKg,
        refillKg,
        leakRateChoice: 'default',
      })),
    });
    const fridge = (...pairs: [number, number][]) =>
      firstPeriodCeiling(rec('Refrigerants', pairs.reduce((a, [c]) => a + c, 0), 'kg', 'HFC-227ea', refillLines(...pairs)));

    it('pins the ratio', () => {
      expect(REFRIGERANT_REFILL_RATIO).toBe(1.25);
      expect(refrigerantRefillCeilingKg(40)).toBe(50);
      expect(refrigerantRefillCeilingKg(0)).toBe(500);
      expect(refrigerantRefillCeilingKg(600)).toBe(500);
    });

    it.each([
      // [capacity, refill, above]
      [10, 50_000, true], // the typo
      [40, 50, false], // exactly 125%
      [40, 51, true],
      [0, 400, false], // no capacity: the cap alone
      [0, 600, true],
      [400, 501, true], // the cap, though below 125% of 400
      [400, 500, false],
      // Exactly 125% of a decimal capacity: 1.25 × 1.44 is 1.7999999999999998
      // in binary, and 1.8 must not be flagged for it.
      [1.44, 1.8, false],
      [12.34, 15.425, false],
      [1.44, 1.81, true],
    ] as const)('capacity %d kg, refill %d kg → above %s', (capacity, refill, above) => {
      expect(fridge([capacity, refill])?.above).toBe(above);
    });

    it('states the refill, its ceiling and the line capacity', () => {
      expect(fridge([20, 5], [10, 50_000])).toEqual({
        above: true,
        kind: 'equipment_refill',
        amount: 50_000,
        ceiling: 12.5,
        unit: 'kg',
        lineIndex: 1,
        capacityKg: 10,
      });
    });

    it('names a capacity breach ahead of a refill breach on an earlier line', () => {
      const result = fridge([10, 50_000], [650, 0]);
      expect(result).toMatchObject({ above: true, kind: 'equipment_line', amount: 650, lineIndex: 1 });
    });
  });

  // K2 (owner, 2026-11-13): metered m³ carrying its own volume correction
  // factor is judged as m³ × factor against the Sm³ ceiling.
  describe('metered natural gas with a volume correction factor', () => {
    const gas = (value: number, factor?: number) =>
      firstPeriodCeiling(rec('Natural Gas', value, 'cubic_metres', null, factor === undefined ? null : { volumeCorrectionFactor: factor }));
    it.each([
      [240_000, 30, true], // 7,200,000 Sm³
      [240_000, 1.05, true], // 252,000 Sm³
      [240_000, 1, false], // 240,000 Sm³
      [260_000, 0.95, false], // 247,000 Sm³ — under, though the m³ number is over
    ] as const)('%d m³ × %d → above %s', (value, factor, above) => {
      expect(gas(value, factor)).toMatchObject({ above, kind: 'corrected_volume', ceiling: 250_000 });
    });
    it('keeps the bare m³ guard without a factor', () => {
      expect(gas(260_000)).toMatchObject({ above: true, kind: 'amount' });
    });
    it('states the corrected amount', () => {
      expect(gas(240_000, 30)).toEqual({
        above: true,
        kind: 'corrected_volume',
        amount: 240_000,
        ceiling: 250_000,
        unit: 'cubic_metres',
        volumeCorrectionFactor: 30,
        correctedAmount: 7_200_000,
      });
    });
  });

  // Exactly at the ceiling, in every route (second owner review, 2026-11-13).
  it.each([
    ['Natural Gas', 9_000, 'gj'],
    ['Electricity', 1_000, 'MWh'],
    ['Natural Gas', 2_500, 'MWh'],
    ['Fuel', 150_000, 'kg'],
    ['Mobile Combustion', 100, 'tonnes'],
    ['Fugitive Gas', 200_000, 'standard_cubic_metres'],
  ] as const)('%s at exactly %d %s is not above', (category, value, unit) => {
    expect(firstPeriodCeiling(rec(category, value, unit, category === 'Fuel' ? 'coal' : 'diesel'))?.above).toBe(false);
  });

  it('has no ceiling for a refrigerant record without equipment lines', () => {
    // Outside TR (not in the pilot) the amount is leaked kg, a different
    // measure; the owner chose no ceiling over reusing the 500 (2026-11-13).
    expect(firstPeriodCeiling(rec('Refrigerants', 5_000, 'kg', 'R-410A'))).toBeNull();
    expect(firstPeriodCeiling(rec('Refrigerants', 5_000, 'kg', 'R-410A', { equipment: [] }))).toBeNull();
  });

  it('has no ceiling for a Scope 3 category', () => {
    for (const category of Object.keys(CATEGORY_SCOPE_MAP)) {
      if (CATEGORY_SCOPE_MAP[category as keyof typeof CATEGORY_SCOPE_MAP] !== 3) continue;
      for (const unit of CATEGORY_UNITS[category as keyof typeof CATEGORY_UNITS] ?? ['kg']) {
        expect(firstPeriodCeiling(rec(category, 1e9, unit))).toBeNull();
      }
    }
  });

  it('reaches a ceiling from every unit a ceiling category accepts', () => {
    // No unit escapes the guard (owner, 2026-11-13).
    for (const category of Object.keys(FIRST_PERIOD_CEILINGS)) {
      for (const unit of CATEGORY_UNITS[category as keyof typeof CATEGORY_UNITS] ?? []) {
        expect(firstPeriodCeiling(rec(category, 1, unit)), `${category} in ${unit}`).not.toBeNull();
      }
    }
    for (const unit of ['kg', 'tonnes']) {
      expect(firstPeriodCeiling(rec('Mobile Combustion', 1, unit, 'marine_gas_oil'))).not.toBeNull();
    }
  });

  it('gives no marine gas oil ceiling for a volume unit', () => {
    // MGO is offered by mass only; a volume would need a density.
    expect(firstPeriodCeiling(rec('Mobile Combustion', 1e9, 'litres', 'marine_gas_oil'))).toBeNull();
  });

  it('states the ceiling in the entered unit, and the largest line', () => {
    expect(firstPeriodCeiling(rec('Electricity', 1_500, 'MWh'))).toEqual({
      above: true,
      kind: 'amount',
      amount: 1_500,
      ceiling: 1_000,
      unit: 'MWh',
    });
    expect(firstPeriodCeiling(rec('Refrigerants', 770, 'kg', 'R-410A', lines(120, 650)))).toEqual({
      above: true,
      kind: 'equipment_line',
      amount: 650,
      ceiling: 500,
      unit: 'kg',
      lineIndex: 1,
    });
  });

  it('holds the definitional multipliers exactly', () => {
    expect(CEILING_UNIT_MULTIPLIERS.uk_gallons).toEqual({ base: 'litres', multiplier: 4.54609 });
    expect(CEILING_UNIT_MULTIPLIERS.us_gallons).toEqual({ base: 'litres', multiplier: 3.785411784 });
    expect(CEILING_UNIT_MULTIPLIERS.tonnes).toEqual({ base: 'kg', multiplier: 1000 });
    expect(CEILING_UNIT_MULTIPLIERS.therms.multiplier).toBeCloseTo(29.30710701593, 10);
  });

  describe('withFirstPeriodCeiling', () => {
    const big = rec('Electricity', 4_500_000, 'kWh');
    const small = rec('Electricity', 100, 'kWh');

    it('flags a first-period record above its ceiling — a flag a first period never had before', () => {
      expect(withFirstPeriodCeiling(computeAnomalyVerdict(900, []), big)).toEqual({
        anomalous: true,
        priorCount: 0,
        baseline: null,
      });
    });

    it('leaves a first-period record below its ceiling unflagged', () => {
      expect(withFirstPeriodCeiling(computeAnomalyVerdict(1, []), small)).toEqual({
        anomalous: false,
        priorCount: 0,
        baseline: null,
      });
    });

    it('never applies once a window holds a figure', () => {
      const history = computeAnomalyVerdict(920, [900]);
      expect(withFirstPeriodCeiling(history, big)).toBe(history);
    });

    // K1 (owner, 2026-11-13): a zero average gives no ratio, so history cannot
    // judge, and the ceiling does. The count and the zero average are kept.
    it('applies the ceiling over a zero average, keeping the count and the average', () => {
      const history = computeAnomalyVerdict(500, [0]);
      expect(withFirstPeriodCeiling(history, big)).toEqual({ anomalous: true, priorCount: 1, baseline: 0 });
      expect(withFirstPeriodCeiling(computeAnomalyVerdict(500, [0, 0, 0]), big)).toEqual({
        anomalous: true,
        priorCount: 3,
        baseline: 0,
      });
      expect(withFirstPeriodCeiling(history, small)).toEqual({ anomalous: false, priorCount: 1, baseline: 0 });
    });

    it('names the refusal basis for both ceiling states', () => {
      expect(varianceBasisOf({ anomalous: true, priorCount: 0, baseline: null })).toBe('ceiling');
      expect(varianceBasisOf({ anomalous: true, priorCount: 1, baseline: 0 })).toBe('ceiling');
      expect(varianceBasisOf({ anomalous: true, priorCount: 1, baseline: 10 })).toBe('history');
    });

    it('never applies to a record with no figure (a null count)', () => {
      expect(withFirstPeriodCeiling(anomalyNotEvaluated(), big)).toEqual(anomalyNotEvaluated());
    });
  });

  describe('the stored states', () => {
    const above = rec('Electricity', 4_500_000, 'kWh');
    const below = rec('Electricity', 100, 'kWh');
    it.each([
      // [flag, count, average, amount, basis, evaluated, ceilingFlag, preCeiling]
      [true, 0, null, above, 'ceiling', true, true, false],
      [false, 0, null, below, null, false, false, false],
      [false, 0, null, above, null, false, false, true], // scored before the ceiling
      [true, 1, 10, above, 'limited', true, false, false],
      [true, 1, 0, above, 'ceiling', true, true, false], // K1: a ceiling flag over a zero average
      [false, 1, 0, below, null, false, false, false], // zero average, below: not checked
      [false, 1, 0, above, null, false, false, true], // zero average, scored before the ceiling
      [false, 0, 99, above, null, false, false, false], // a broken stored average is drift, not kept (owner review)
      [true, 0, 99, above, 'ceiling', true, true, false],
      [false, null, null, above, null, false, false, false], // no figure
    ] as const)(
      'flag %s, count %s, average %s → basis %s, evaluated %s',
      (flag, count, average, amount, basis, evaluated, ceilingFlag, preCeiling) => {
        const record = {
          ...amount,
          anomalyFlag: flag,
          anomalyBaselinePriorCount: count,
          anomalyBaselineTCo2e: average,
        };
        expect(anomalyBasis(record)).toBe(basis);
        expect(isAnomalyEvaluated(record)).toBe(evaluated);
        expect(isCeilingFlag(record)).toBe(ceilingFlag);
        expect(isLegacyPreCeilingVerdict(record)).toBe(preCeiling);
      },
    );
  });

  it('registers basis as the variance refusal\'s param', () => {
    expect(API_ERROR_PARAMS.variance_reason_required).toEqual(['basis']);
  });

  it('registers shape as the gas confirmation refusal\'s sentence selector (natural gas v3.1)', () => {
    expect(API_ERROR_PARAMS.gas_input_confirmation_required).toEqual(['shape']);
    expect(API_ERROR_SENTENCE_SELECTORS.gas_input_confirmation_required).toBe('shape');
  });

  it('registers input as the parameters_required refusal\'s sentence selector (ng-kwh-engine)', () => {
    expect(API_ERROR_PARAMS.parameters_required).toEqual(['input']);
    expect(API_ERROR_SENTENCE_SELECTORS.parameters_required).toBe('input');
    expect([...PARAMETERS_REQUIRED_INPUTS]).toEqual([
      'equipment',
      'cvBasis',
      'generationTopology',
      'selfGenerationSource',
      'selfGeneratedKwh',
    ]);
  });
});

describe('anomalyNotEvaluated', () => {
  it('defaults to a null count — the pool was never queried', () => {
    expect(anomalyNotEvaluated()).toEqual({
      anomalous: false,
      priorCount: null,
      baseline: null,
    });
  });

  it('carries how close it came when a pool WAS queried', () => {
    expect(anomalyNotEvaluated(2).priorCount).toBe(2);
  });
});

describe('bulk upload — the column contract', () => {
  /**
   * Pinned element by element, for the same reason `MONTH_NAMES` is: this list
   * IS the template's column order, PR 3 generates the downloadable template
   * from it, and swapping two entries survived the entire 819-test API suite.
   * A user filling in a template whose `activityValue` and `activityUnit` had
   * quietly traded places would have every row refused — or worse, not.
   */
  it('is exactly these columns, in this order', () => {
    expect([...BULK_UPLOAD_COLUMNS]).toEqual([
      'subsidiaryId',
      'locationId',
      'reportingYear',
      'reportingPeriod',
      'periodValue',
      'category',
      'activityType',
      'activityValue',
      'activityUnit',
      'varianceReason',
      'ncvKcalPerSm3',
      'billedGcvKcalPerSm3',
      'volumeCorrectionFactor',
      'cvBasis',
      'equipmentType',
      'capacityKg',
      'refillKg',
      'leakRateChoice',
      'invoiceNo',
      'supplier',
    ]);
  });

  it('requires everything except the columns that mean something when blank', () => {
    // A blank `locationId` is the whole company — a real reporting entity, not
    // a missing value — most records carry no variance reason at all, and an
    // untyped category (Electricity, Natural Gas, Water) names no activity
    // type: the header may omit it, so an older template still imports.
    const optional = BULK_UPLOAD_COLUMNS.filter(
      (c) => !(BULK_UPLOAD_REQUIRED_COLUMNS as readonly string[]).includes(c),
    );
    // The calculation inputs (LP4-02 PR4) are blank on every row whose
    // category takes none, and absent from an older template.
    expect(optional).toEqual([
      'locationId', 'activityType', 'varianceReason',
      ...BULK_GAS_INPUT_COLUMNS, ...BULK_EQUIPMENT_COLUMNS,
      // The invoice number and the supplier (inc28-fuel-bulk D18): optional on every row.
      'invoiceNo', 'supplier',
    ]);
  });

  it('keeps the basis column out of the numeric gas list, and in the full one (ng-kwh-engine)', () => {
    expect(BULK_GAS_PARAMETER_COLUMNS).not.toContain(BULK_GAS_BASIS_COLUMN);
    expect([...BULK_GAS_INPUT_COLUMNS]).toEqual([...BULK_GAS_PARAMETER_COLUMNS, 'cvBasis']);
    expect(BULK_UPLOAD_COLUMNS).toContain(BULK_GAS_BASIS_COLUMN);
  });

  it('keeps errors and warnings disjoint', () => {
    // They live in one report under two keys, and a single union let
    // `errors[]` legally carry `formula_lead` — a row that imported fine.
    const overlap = BULK_UPLOAD_ERROR_CODES.filter((c) =>
      (BULK_UPLOAD_WARNING_CODES as readonly string[]).includes(c),
    );
    expect(overlap).toEqual([]);
  });

  it('refuses a comma and an over-bound value with their own codes (LP4-04)', () => {
    // A row and a single record over the bound say the same thing, so they
    // share one name; a comma has no record-API twin (the web refuses it first).
    expect(BULK_UPLOAD_ERROR_CODES).toContain('wrong_decimal_separator');
    expect(BULK_UPLOAD_ERROR_CODES).toContain('activity_value_too_large');
    expect(API_ERROR_STATUS.activity_value_too_large).toBe(400);
    expect(API_ERROR_PARAMS.activity_value_too_large).toBeUndefined();
  });
});

describe('approval_evidence_missing (K3)', () => {
  it('is a 400 naming the category, as evidence_required is', () => {
    expect(API_ERROR_STATUS.approval_evidence_missing).toBe(400);
    expect(API_ERROR_PARAMS.approval_evidence_missing).toEqual(['category']);
  });

  it('is not a bulk-submit outcome — bulk submit never approves', () => {
    expect(BULK_SUBMIT_ISSUE_CODES as readonly string[]).not.toContain('approval_evidence_missing');
  });
});

describe('bulk submit — the code list', () => {
  it('covers submit preconditions and the reserved LP4-05 deadline outcome', () => {
    // One code per refusal gate. PR A publishes the deadline gate before PR B
    // enables it; this vocabulary must not collapse distinct refusal reasons.
    expect([...BULK_SUBMIT_ISSUE_CODES]).toEqual([
      'not_found',
      'not_submittable',
      'not_author',
      'period_locked',
      // inc26-roles-approval-chain: a standard user's withdrawn category.
      'category_not_granted',
      'category_outside_boundary',
      'evidence_required',
      'calculation_stale',
      'gas_input_confirmation_required',
      'variance_reason_required',
      // inc28-fuel-bulk D9: a fuel batch's record, submitted with its batch.
      'record_in_batch',
      'unexpected',
      'not_processed_deadline',
    ]);
  });

  it('has no warning half, unlike the import’s', () => {
    // The import needed one because a row could be written and still be
    // unusable. A submit either moves the record or does not.
    expect(BULK_SUBMIT_ISSUE_CODES).not.toContain('formula_lead');
    expect(BULK_SUBMIT_ISSUE_CODES).not.toContain('would_block_submit');
  });

  it('caps ids separately from the import’s rows, at the same number', () => {
    // Two budgets that coincide — a file's rows and a JSON array's length —
    // and deliberately not aliases, so raising either for its own reason
    // cannot silently raise the other.
    expect(BULK_SUBMIT_MAX_IDS).toBe(1000);
    expect(BULK_UPLOAD_MAX_ROWS).toBe(1000);
  });

  it('lets one evidence file back as many records as the selection it is picked from', () => {
    // The multi-record upload is made from the bulk-submit selection list; a
    // lower cap would refuse a selection the list itself allowed.
    expect(EVIDENCE_MAX_LINKED_RECORDS).toBe(BULK_SUBMIT_MAX_IDS);
  });
});


describe('the two submittable gates', () => {
  it('pins what a BULK submit accepts, at the source', () => {
    // The product's narrowest lifecycle gate, and until now it was asserted
    // only downstream — by an API service spec and a web view spec. Widening
    // it should go red HERE, in the contract's own suite, because widening it
    // turns the route into a mass reviewer-decision-reversal endpoint.
    expect(BULK_SUBMITTABLE_STATUSES).toEqual(['draft']);
    expect(SUBMITTABLE_STATUSES).toEqual(['draft', 'rejected']);
  });

  it('keeps the narrow gate narrower than the wide one', () => {
    // `rejected` is the whole difference, and the whole point.
    expect(isSubmittable('rejected')).toBe(true);
    expect(acceptsBulkSubmit('rejected')).toBe(false);
    expect(acceptsBulkSubmit('draft')).toBe(true);
    for (const status of ['submitted', 'under_review', 'approved', 'locked', 'voided']) {
      expect(acceptsBulkSubmit(status)).toBe(false);
      expect(isSubmittable(status)).toBe(false);
    }
  });

  it('fails closed on anything that is not a status', () => {
    for (const junk of ['', 'Draft', ' draft', 'DRAFT']) {
      expect(acceptsBulkSubmit(junk)).toBe(false);
      expect(isSubmittable(junk)).toBe(false);
    }
  });
});

describe('needsEvidenceBeforeSubmit', () => {
  it('is category AND file count — the copy that was wrong for two work packages', () => {
    expect(needsEvidenceBeforeSubmit({ category: 'Electricity', evidenceCount: 0 })).toBe(true);
    // The case the category-only copy refused forever.
    expect(needsEvidenceBeforeSubmit({ category: 'Electricity', evidenceCount: 1 })).toBe(false);
    expect(needsEvidenceBeforeSubmit({ category: 'Business Travel', evidenceCount: 0 })).toBe(false);
  });

  it.each(['Mobile Combustion', 'Refrigerants', 'Fire Suppression', 'Fugitive Gas'])(
    'holds back %s with no file and lets it through with one (K3)',
    (category) => {
      expect(needsEvidenceBeforeSubmit({ category, evidenceCount: 0 })).toBe(true);
      expect(needsEvidenceBeforeSubmit({ category, evidenceCount: 1 })).toBe(false);
    },
  );

  it('covers every evidence-required category and nothing else', () => {
    for (const category of EVIDENCE_REQUIRED_CATEGORIES) {
      expect(needsEvidenceBeforeSubmit({ category, evidenceCount: 0 })).toBe(true);
    }
    for (const category of CATEGORIES.filter((c) => !EVIDENCE_REQUIRED_CATEGORIES.includes(c))) {
      expect(needsEvidenceBeforeSubmit({ category, evidenceCount: 0 })).toBe(false);
    }
  });
});

describe('mayAuthorRecords — the one record-write rule', () => {
  it.each([
    ['masterkey', true],
    ['super_admin', true],
    ['standard_user', true],
    ['auditor', false],
    // Retired names of the earlier role model author nothing.
    ['data_entry', false],
    ['consultant', false],
    ['executive_viewer', false],
    ['STANDARD_USER', false],
    ['', false],
  ])('%s → %s', (role, allowed) => {
    expect(mayAuthorRecords({ role })).toBe(allowed);
  });

  it('refuses a signed-out shell', () => {
    expect(mayAuthorRecords(null)).toBe(false);
    expect(mayAuthorRecords(undefined)).toBe(false);
  });
});

describe('mayReadRecordTrail — who reads one record\'s history (INC-2.6 §6, ruling R4)', () => {
  const author = { id: 'u-author', role: 'standard_user' };
  const record = { createdBy: 'u-author' };

  it.each([
    ['masterkey', true],
    ['auditor', true],
    ['super_admin', true],
  ])('%s reads any record it can read → %s', (role, allowed) => {
    expect(mayReadRecordTrail({ id: 'someone-else', role }, record)).toBe(allowed);
  });

  it('a standard user author reads their own record', () => {
    expect(mayReadRecordTrail(author, record)).toBe(true);
  });

  it('a standard user may not read a colleague\'s record', () => {
    expect(mayReadRecordTrail({ id: 'u-colleague', role: 'standard_user' }, record)).toBe(false);
  });

  it('refuses an unknown role, a retired role, a mis-cased role and a signed-out shell', () => {
    expect(mayReadRecordTrail({ id: 'u-author', role: 'STANDARD_USER' }, record)).toBe(false);
    for (const retired of ['data_entry', 'consultant', 'executive_viewer']) {
      expect(mayReadRecordTrail({ id: 'u-author', role: retired }, record)).toBe(false);
    }
    expect(mayReadRecordTrail(null, record)).toBe(false);
    expect(mayReadRecordTrail(author, null)).toBe(false);
  });

  it('lists the trail kinds once each, `other` last, `self_approved` among them', () => {
    expect(new Set(RECORD_TRAIL_EVENT_KINDS).size).toBe(RECORD_TRAIL_EVENT_KINDS.length);
    expect(RECORD_TRAIL_EVENT_KINDS.at(-1)).toBe('other');
    expect(RECORD_TRAIL_EVENT_KINDS).toContain('self_approved');
  });
});

describe('mayReadFuelBatchTrail — who reads one fuel batch\'s history (INC-2.6 §1.2)', () => {
  const batch = { createdBy: 'u-author' };

  it.each([
    ['masterkey', true],
    ['auditor', true],
    ['super_admin', true],
  ])('%s reads any batch it can read → %s', (role, allowed) => {
    expect(mayReadFuelBatchTrail({ id: 'someone-else', role }, batch)).toBe(allowed);
  });

  it('a standard user reads the batch they formed, never a colleague\'s', () => {
    expect(mayReadFuelBatchTrail({ id: 'u-author', role: 'standard_user' }, batch)).toBe(true);
    expect(mayReadFuelBatchTrail({ id: 'u-colleague', role: 'standard_user' }, batch)).toBe(false);
  });

  it('refuses an unknown role and a signed-out shell', () => {
    expect(mayReadFuelBatchTrail({ id: 'u-author', role: 'data_entry' }, batch)).toBe(false);
    expect(mayReadFuelBatchTrail(null, batch)).toBe(false);
    expect(mayReadFuelBatchTrail({ id: 'u-author', role: 'standard_user' }, null)).toBe(false);
  });

  it('lists the batch kinds once each, `other` last, no `voided`', () => {
    expect(new Set(FUEL_BATCH_TRAIL_EVENT_KINDS).size).toBe(FUEL_BATCH_TRAIL_EVENT_KINDS.length);
    expect(FUEL_BATCH_TRAIL_EVENT_KINDS.at(-1)).toBe('other');
    expect(FUEL_BATCH_TRAIL_EVENT_KINDS).not.toContain('voided' as never);
  });
});

describe('record edit, recall and copy (BUG-R2-03)', () => {
  const author = { id: 'u-author', role: 'standard_user' };
  const admin = { id: 'u-admin', role: 'masterkey' };
  const superAdmin = { id: 'u-sa', role: 'super_admin' };
  const auditor = { id: 'u-auditor', role: 'auditor' };
  const ALL = ['draft', 'submitted', 'under_review', 'approved', 'rejected', 'locked', 'voided'];

  it('pins the edit and recall sets at the source', () => {
    expect(EDITABLE_RECORD_STATUSES).toEqual(['draft', 'rejected']);
    expect(RECALLABLE_STATUSES).toEqual(['submitted']);
    expect(isRecallable('submitted')).toBe(true);
    for (const status of ALL.filter((s) => s !== 'submitted')) expect(isRecallable(status)).toBe(false);
    for (const junk of ['', 'Submitted', ' submitted']) expect(isRecallable(junk)).toBe(false);
  });

  it('lets only the author edit, in an editable status — masterkey is not exempt', () => {
    for (const status of ALL) {
      const editable = status === 'draft' || status === 'rejected';
      expect(mayEditRecord(author, { status, createdBy: author.id })).toBe(editable);
      expect(mayEditRecord(admin, { status, createdBy: author.id })).toBe(false);
      expect(mayEditRecord(superAdmin, { status, createdBy: author.id })).toBe(false);
    }
    expect(mayEditRecord(admin, { status: 'draft', createdBy: admin.id })).toBe(true);
    expect(mayEditRecord(superAdmin, { status: 'draft', createdBy: superAdmin.id })).toBe(true);
    expect(mayEditRecord(auditor, { status: 'draft', createdBy: auditor.id })).toBe(false);
    expect(mayEditRecord(null, { status: 'draft', createdBy: author.id })).toBe(false);
    expect(mayEditRecord(author, { status: 'draft', createdBy: null })).toBe(false);
  });

  it('lets only the author recall, and only while submitted', () => {
    for (const status of ALL) {
      expect(mayRecallRecord(author, { status, createdBy: author.id })).toBe(status === 'submitted');
      expect(mayRecallRecord(admin, { status, createdBy: author.id })).toBe(false);
    }
    expect(mayRecallRecord(auditor, { status: 'submitted', createdBy: auditor.id })).toBe(false);
  });

  it('offers copy on a voided record to its author and to a masterkey only', () => {
    expect(mayCopyVoidedRecord(author, { status: 'voided', createdBy: author.id })).toBe(true);
    expect(mayCopyVoidedRecord(admin, { status: 'voided', createdBy: author.id })).toBe(true);
    expect(mayCopyVoidedRecord(superAdmin, { status: 'voided', createdBy: author.id })).toBe(false);
    expect(mayCopyVoidedRecord({ id: 'u-other', role: 'standard_user' }, { status: 'voided', createdBy: author.id })).toBe(false);
    expect(mayCopyVoidedRecord(auditor, { status: 'voided', createdBy: auditor.id })).toBe(false);
    for (const status of ALL.filter((s) => s !== 'voided')) {
      expect(mayCopyVoidedRecord(author, { status, createdBy: author.id })).toBe(false);
    }
  });

  it('records a recall as its own audit verb', () => {
    expect(AUDIT_ACTIONS).toContain('recall');
    expect(AUDIT_ACTIONS).not.toContain('withdraw');
  });

  it('records an invitation refused and a password set as their own audit verbs (pre-g5-security-hardening)', () => {
    expect(AUDIT_ACTIONS).toEqual(expect.arrayContaining(['invite_refused', 'password_set']));
  });

  it('registers the two new refusals with their params', () => {
    expect(API_ERROR_STATUS.record_not_recallable).toBe(400);
    expect(API_ERROR_PARAMS.record_not_recallable).toEqual(['status']);
    expect(API_ERROR_STATUS.evidence_detach_required).toBe(400);
    expect(API_ERROR_PARAMS.evidence_detach_required).toEqual(['linked']);
  });
});

describe('normalizeRecordParameters (LP4-02, D11)', () => {
  it('reads {}, an all-null object, a scalar and an array as no parameters', () => {
    for (const value of [null, undefined, {}, { ncvKcalPerSm3: null }, 'x', 1, []]) {
      expect(normalizeRecordParameters(value)).toBeNull();
    }
  });

  it('drops a null field and keeps the rest', () => {
    expect(normalizeRecordParameters({ ncvKcalPerSm3: 8100, billedGcvKcalPerSm3: null })).toEqual({ ncvKcalPerSm3: 8100 });
  });

  it('keeps equipment lines as they are', () => {
    const equipment = [{ equipmentType: 'chiller', capacityKg: 0, refillKg: 1, leakRateChoice: 'default' }];
    expect(normalizeRecordParameters({ equipment })).toEqual({ equipment });
  });
});

describe('self-generation value lists (self-gen-model)', () => {
  it('names three topologies, accepts A only, and names four sources, each frozen', () => {
    expect([...GENERATION_TOPOLOGIES]).toEqual(['A', 'B', 'C']);
    expect([...ACCEPTED_GENERATION_TOPOLOGIES]).toEqual(['A']);
    expect([...SELF_GENERATION_SOURCES]).toEqual(['solar', 'wind', 'natural_gas_chp', 'diesel_generator']);
    expect([...SELF_GENERATION_KEYS]).toEqual([
      'generationTopology',
      'selfGenerationSource',
      'selfGeneratedKwh',
      'exportedToGridKwh',
      'facilityConsumptionKwh',
    ]);
    for (const list of [GENERATION_TOPOLOGIES, ACCEPTED_GENERATION_TOPOLOGIES, SELF_GENERATION_SOURCES, SELF_GENERATION_KEYS]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
  });

  it('guards each list by exact membership', () => {
    for (const t of ['A', 'B', 'C']) expect(isGenerationTopology(t)).toBe(true);
    for (const t of ['a', 'D', '', null, 1, undefined]) expect(isGenerationTopology(t)).toBe(false);
    expect(isAcceptedGenerationTopology('A')).toBe(true);
    for (const t of ['B', 'C', 'a', null]) expect(isAcceptedGenerationTopology(t)).toBe(false);
    for (const s of SELF_GENERATION_SOURCES) expect(isSelfGenerationSource(s)).toBe(true);
    for (const s of ['biogas', 'Solar', '', null, 0]) expect(isSelfGenerationSource(s)).toBe(false);
  });
});

describe('recordParameterShape (self-gen-model)', () => {
  it('answers a shape for Natural Gas, the capacity-method categories and Electricity, and null for every other', () => {
    expect(recordParameterShape('Natural Gas')).toBe('natural_gas');
    expect(recordParameterShape('Refrigerants')).toBe('refrigerant');
    expect(recordParameterShape('Fire Suppression')).toBe('refrigerant');
    expect(recordParameterShape('Electricity')).toBe('electricity');
    const shaped = ['Natural Gas', 'Refrigerants', 'Fire Suppression', 'Electricity'];
    for (const category of CATEGORIES.filter((c) => !shaped.includes(c))) {
      expect(recordParameterShape(category)).toBeNull();
    }
    for (const category of ['', 'electricity', 'Unknown']) expect(recordParameterShape(category)).toBeNull();
  });
});

describe('selfGenerationIssue (self-gen-model)', () => {
  const full: ElectricityRecordParameters = {
    generationTopology: 'A',
    selfGenerationSource: 'solar',
    selfGeneratedKwh: 400_000,
    exportedToGridKwh: 50_000,
    facilityConsumptionKwh: 1_000_000,
  };

  it('reads null, undefined, {} and an all-null block as no block, with no issue', () => {
    expect(selfGenerationIssue(null)).toBeNull();
    expect(selfGenerationIssue(undefined)).toBeNull();
    expect(selfGenerationIssue({})).toBeNull();
    expect(
      selfGenerationIssue({
        generationTopology: null,
        selfGenerationSource: null,
        selfGeneratedKwh: null,
        exportedToGridKwh: null,
        facilityConsumptionKwh: null,
      }),
    ).toBeNull();
  });

  it('accepts a full block and a block with the three required fields only', () => {
    expect(selfGenerationIssue(full)).toBeNull();
    expect(selfGenerationIssue({ generationTopology: 'A', selfGenerationSource: 'wind', selfGeneratedKwh: 0 })).toBeNull();
  });

  it('names the first missing required field, in the stated order', () => {
    expect(selfGenerationIssue({ exportedToGridKwh: 1 })).toEqual({ code: 'parameters_required', input: 'generationTopology' });
    expect(selfGenerationIssue({ selfGenerationSource: 'solar', selfGeneratedKwh: 1 })).toEqual({
      code: 'parameters_required',
      input: 'generationTopology',
    });
    expect(selfGenerationIssue({ generationTopology: 'A', selfGeneratedKwh: 400_000 })).toEqual({
      code: 'parameters_required',
      input: 'selfGenerationSource',
    });
    expect(selfGenerationIssue({ generationTopology: 'A', selfGenerationSource: 'wind' })).toEqual({
      code: 'parameters_required',
      input: 'selfGeneratedKwh',
    });
    expect(selfGenerationIssue({ ...full, selfGenerationSource: null })).toEqual({
      code: 'parameters_required',
      input: 'selfGenerationSource',
    });
    // A missing field outranks a topology that is not accepted.
    expect(selfGenerationIssue({ generationTopology: 'B', selfGenerationSource: 'solar' })).toEqual({
      code: 'parameters_required',
      input: 'selfGeneratedKwh',
    });
  });

  it('refuses topology B and C as not applicable', () => {
    expect(selfGenerationIssue({ ...full, generationTopology: 'B' })).toEqual({ code: 'parameters_not_applicable' });
    expect(selfGenerationIssue({ ...full, generationTopology: 'C' })).toEqual({ code: 'parameters_not_applicable' });
    // An unaccepted topology outranks exports above the generation.
    expect(selfGenerationIssue({ ...full, generationTopology: 'C', exportedToGridKwh: 500_000 })).toEqual({
      code: 'parameters_not_applicable',
    });
  });

  it('refuses exports above the generation, and accepts exports equal to or below it', () => {
    expect(selfGenerationIssue({ ...full, exportedToGridKwh: 400_001 })).toEqual({ code: 'record_parameters_invalid' });
    expect(selfGenerationIssue({ ...full, exportedToGridKwh: 400_000 })).toBeNull();
    expect(selfGenerationIssue({ ...full, exportedToGridKwh: 0 })).toBeNull();
    expect(selfGenerationIssue({ ...full, exportedToGridKwh: null })).toBeNull();
  });
});

describe('isProvenanceSnapshot (LP4-02, D11)', () => {
  const figure = { factorId: 'f-1', tCo2e: 1 };
  it('reads schemas 2 and 3 as provenance, and an untagged figure as not', () => {
    expect(isProvenanceSnapshot({ ...figure, snapshotSchema: 2 } as never)).toBe(true);
    expect(isProvenanceSnapshot({ ...figure, snapshotSchema: 3 } as never)).toBe(true);
    expect(isProvenanceSnapshot(figure as never)).toBe(false);
  });
});

describe('selfGenerationBalance (self-gen-form, D6)', () => {
  const block = (over: Partial<ElectricityRecordParameters> = {}): ElectricityRecordParameters => ({
    generationTopology: 'A',
    selfGenerationSource: 'solar',
    selfGeneratedKwh: 400_000,
    facilityConsumptionKwh: 1_000_000,
    ...over,
  });

  it('holds the 5% tolerance', () => {
    expect(ENERGY_BALANCE_TOLERANCE).toBe(0.05);
  });

  it('does not warn on a balanced record', () => {
    expect(selfGenerationBalance(600_000, 'kWh', block())).toEqual({
      importKwh: 600_000,
      expectedImportKwh: 600_000,
      warns: false,
    });
  });

  it('warns on a gap above 5% and names both figures', () => {
    expect(selfGenerationBalance(600_000, 'kWh', block({ facilityConsumptionKwh: 900_000 }))).toEqual({
      importKwh: 600_000,
      expectedImportKwh: 500_000,
      warns: true,
    });
  });

  it('does not warn at exactly 5%, on either side, and warns just past it', () => {
    const at = block({ facilityConsumptionKwh: 900_000 });
    expect(selfGenerationBalance(525_000, 'kWh', at)?.warns).toBe(false);
    expect(selfGenerationBalance(475_000, 'kWh', at)?.warns).toBe(false);
    expect(selfGenerationBalance(525_001, 'kWh', at)?.warns).toBe(true);
    expect(selfGenerationBalance(474_999, 'kWh', at)?.warns).toBe(true);
  });

  it('holds exactly 5% with fractional figures, where floating point would tip it (outside review)', () => {
    const small = block({ facilityConsumptionKwh: 1.1, selfGeneratedKwh: 0.1 });
    expect(selfGenerationBalance(1.05, 'kWh', small)?.warns).toBe(false);
    expect(selfGenerationBalance(0.95, 'kWh', small)?.warns).toBe(false);
    expect(selfGenerationBalance(1.0501, 'kWh', small)?.warns).toBe(true);
    expect(selfGenerationBalance(1.05, 'kWh', block({ facilityConsumptionKwh: 1, selfGeneratedKwh: 0 }))?.warns).toBe(false);
  });

  it('holds exactly 5% when the expected import is a small difference of large figures (outside review)', () => {
    const large = block({ facilityConsumptionKwh: 1_000_000.1, selfGeneratedKwh: 1_000_000 });
    expect(selfGenerationBalance(0.105, 'kWh', large)?.warns).toBe(false);
    expect(selfGenerationBalance(0.095, 'kWh', large)?.warns).toBe(false);
    expect(selfGenerationBalance(0.106, 'kWh', large)?.warns).toBe(true);
    expect(selfGenerationBalance(0.2, 'kWh', large)?.warns).toBe(true);
  });

  it('still warns on a real 5.1% gap between figures stored exactly, however large (outside review)', () => {
    const exact = block({ facilityConsumptionKwh: 1_000_000_000, selfGeneratedKwh: 1_000_000_000, exportedToGridKwh: 0.001 });
    expect(selfGenerationBalance(0.001051, 'kWh', exact)).toMatchObject({ expectedImportKwh: 0.001, warns: true });
    expect(selfGenerationBalance(0.00105, 'kWh', exact)?.warns).toBe(false);
  });

  it('adds the exports to the expected import, so a netted bill figure warns', () => {
    expect(selfGenerationBalance(600_000, 'kWh', block({ exportedToGridKwh: 100_000 }))).toEqual({
      importKwh: 600_000,
      expectedImportKwh: 700_000,
      warns: true,
    });
  });

  it('reads a record in MWh as kWh', () => {
    expect(selfGenerationBalance(600, 'MWh', block())).toEqual({
      importKwh: 600_000,
      expectedImportKwh: 600_000,
      warns: false,
    });
  });

  it('warns when the generation exceeds the consumption and anything is imported', () => {
    const over = block({ facilityConsumptionKwh: 300_000 });
    expect(selfGenerationBalance(50_000, 'kWh', over)).toEqual({
      importKwh: 50_000,
      expectedImportKwh: -100_000,
      warns: true,
    });
    expect(selfGenerationBalance(0, 'kWh', over)?.warns).toBe(false);
  });

  it('at an expected import of exactly 0, warns on any import and not on none', () => {
    const zero = block({ facilityConsumptionKwh: 400_000 });
    expect(selfGenerationBalance(0, 'kWh', zero)).toEqual({ importKwh: 0, expectedImportKwh: 0, warns: false });
    expect(selfGenerationBalance(1, 'kWh', zero)?.warns).toBe(true);
  });

  it('checks nothing without a block, a facility consumption, a generation, a quantity or a kWh route', () => {
    expect(selfGenerationBalance(600_000, 'kWh', null)).toBeNull();
    expect(selfGenerationBalance(600_000, 'kWh', undefined)).toBeNull();
    expect(selfGenerationBalance(600_000, 'kWh', block({ facilityConsumptionKwh: null }))).toBeNull();
    expect(selfGenerationBalance(600_000, 'kWh', block({ facilityConsumptionKwh: undefined }))).toBeNull();
    expect(selfGenerationBalance(600_000, 'kWh', block({ selfGeneratedKwh: null }))).toBeNull();
    expect(selfGenerationBalance(null, 'kWh', block())).toBeNull();
    expect(selfGenerationBalance(undefined, 'kWh', block())).toBeNull();
    expect(selfGenerationBalance(Number.NaN, 'kWh', block())).toBeNull();
    expect(selfGenerationBalance(600_000, '', block())).toBeNull();
    expect(selfGenerationBalance(600_000, null, block())).toBeNull();
    expect(selfGenerationBalance(600_000, 'litres', block())).toBeNull();
    expect(selfGenerationBalance(600_000, 'furlongs', block())).toBeNull();
    expect(selfGenerationBalance(600_000, '__proto__', block())).toBeNull();
    expect(selfGenerationBalance(600_000, 'constructor', block())).toBeNull();
  });
});

describe('the fuel record a self-generation source needs (self-gen-form, D5)', () => {
  it('maps every source, a fuel source to a real category and type, a renewable one to none', () => {
    expect(Object.keys(SELF_GENERATION_FUEL_RECORDS).sort()).toEqual([...SELF_GENERATION_SOURCES].sort());
    expect(SELF_GENERATION_FUEL_RECORDS.solar).toBeNull();
    expect(SELF_GENERATION_FUEL_RECORDS.wind).toBeNull();
    expect(SELF_GENERATION_FUEL_RECORDS.natural_gas_chp).toEqual({ category: 'Natural Gas', activityType: null });
    expect(SELF_GENERATION_FUEL_RECORDS.diesel_generator).toEqual({ category: 'Fuel', activityType: 'diesel' });
    for (const kind of Object.values(SELF_GENERATION_FUEL_RECORDS)) {
      if (kind === null) continue;
      expect(CATEGORIES).toContain(kind.category);
      if (kind.activityType !== null) {
        expect(CATEGORY_ACTIVITY_TYPES[kind.category]?.types.map((t) => t.value)).toContain(kind.activityType);
      }
    }
    expect(Object.isFrozen(SELF_GENERATION_FUEL_RECORDS)).toBe(true);
  });

  it('names the fuel record of a fuel-sourced Electricity record only', () => {
    const electricity = (selfGenerationSource: unknown) => ({
      category: 'Electricity',
      parameters: { generationTopology: 'A', selfGenerationSource, selfGeneratedKwh: 1 },
    });
    expect(generationFuelRecordFor(electricity('natural_gas_chp'))).toEqual({ category: 'Natural Gas', activityType: null });
    expect(generationFuelRecordFor(electricity('diesel_generator'))).toEqual({ category: 'Fuel', activityType: 'diesel' });
    expect(generationFuelRecordFor(electricity('solar'))).toBeNull();
    expect(generationFuelRecordFor(electricity('wind'))).toBeNull();
    expect(generationFuelRecordFor(electricity('biogas'))).toBeNull();
    expect(generationFuelRecordFor(electricity(null))).toBeNull();
    expect(generationFuelRecordFor({ category: 'Electricity', parameters: null })).toBeNull();
    expect(generationFuelRecordFor({ category: 'Electricity' })).toBeNull();
    // The category decides, never the keys.
    expect(
      generationFuelRecordFor({ category: 'Natural Gas', parameters: { selfGenerationSource: 'natural_gas_chp' } }),
    ).toBeNull();
  });

  it('lists the two states with a guard', () => {
    expect(GENERATION_FUEL_RECORD_STATES).toEqual(['present', 'missing']);
    for (const s of GENERATION_FUEL_RECORD_STATES) expect(isGenerationFuelRecordState(s)).toBe(true);
    for (const s of ['Present', 'none', '', null, 0]) expect(isGenerationFuelRecordState(s)).toBe(false);
  });
});

describe('Fire Suppression and the capacity method (UAT round 4, BUG-12)', () => {
  it('is a Scope 1 category in kilograms, listed after Refrigerants', () => {
    expect(CATEGORY_SCOPE_MAP['Fire Suppression']).toBe(1);
    expect(CATEGORIES.indexOf('Fire Suppression')).toBe(CATEGORIES.indexOf('Refrigerants') + 1);
  });

  it('names FM200 in both categories that hold HFC-227ea', () => {
    for (const category of ['Refrigerants', 'Fire Suppression'] as const) {
      expect(CATEGORY_ACTIVITY_TYPES[category]?.types.find((t) => t.value === 'HFC-227ea')?.label).toBe(
        'FM200 (HFC-227ea)',
      );
    }
  });

  it('has one predicate for the capacity method, and recordParameterShape agrees with it', () => {
    expect(CAPACITY_METHOD_CATEGORIES).toEqual(['Refrigerants', 'Fire Suppression']);
    for (const category of CATEGORIES) {
      expect(isCapacityMethodCategory(category), category).toBe(recordParameterShape(category) === 'refrigerant');
    }
    for (const category of ['', 'refrigerants', 'fire suppression', 'constructor']) {
      expect(isCapacityMethodCategory(category)).toBe(false);
    }
  });

  it('accepts three devices on Fire Suppression and keeps the nine on Refrigerants', () => {
    expect(acceptedEquipmentTypes('Fire Suppression')).toEqual([
      'fire_extinguisher',
      'fire_suppression_system',
      'transformer_breaker',
    ]);
    expect(acceptedEquipmentTypes('Refrigerants')).toEqual(EQUIPMENT_TYPES);
    expect(acceptedEquipmentTypes('Natural Gas')).toEqual([]);
  });

  it('offers a new line its own category\'s devices only', () => {
    expect(offeredEquipmentTypes('Fire Suppression')).toEqual(FIRE_SUPPRESSION_EQUIPMENT_TYPES);
    expect(offeredEquipmentTypes('Refrigerants')).toEqual(COOLING_EQUIPMENT_TYPES);
    expect(COOLING_EQUIPMENT_TYPES).toHaveLength(6);
    for (const device of FIRE_SUPPRESSION_EQUIPMENT_TYPES) {
      expect(offeredEquipmentTypes('Refrigerants')).not.toContain(device);
    }
    // Together the two offered lists are the nine devices, each once.
    expect([...COOLING_EQUIPMENT_TYPES, ...FIRE_SUPPRESSION_EQUIPMENT_TYPES].sort()).toEqual([...EQUIPMENT_TYPES].sort());
    expect(offeredEquipmentTypes('Water')).toEqual([]);
  });

  it('allows the alternative leak rate on Refrigerants only', () => {
    expect(allowsAlternativeLeakRate('Refrigerants')).toBe(true);
    expect(allowsAlternativeLeakRate('Fire Suppression')).toBe(false);
    for (const device of FIRE_SUPPRESSION_EQUIPMENT_TYPES) expect(EQUIPMENT_TYPES_WITH_ALTERNATIVE).not.toContain(device);
  });
});

describe('offeredActivityTypes', () => {
  const values = (category: string, geography: string | null) =>
    offeredActivityTypes(category, geography).map((t) => t.value);

  it('offers a new refrigerant record no fire suppression gas, in any geography', () => {
    expect(REFRIGERANT_TYPES_NOT_OFFERED).toEqual(['HFC-227ea', 'SF6']);
    for (const geography of ['TR', 'UK', null]) {
      const offered = values('Refrigerants', geography);
      expect(offered).not.toContain('HFC-227ea');
      expect(offered).not.toContain('SF6');
      expect(offered).toContain('R-410A');
      expect(offered).toContain('R-600a');
      expect(offered).toContain('R-123');
      expect(offered).toHaveLength(12);
    }
    // A stored record keeps its gas: the record rule is unchanged.
    expect(isRecordActivityTypeAllowed('Refrigerants', 'HFC-227ea')).toBe(true);
    expect(isRecordActivityTypeAllowed('Refrigerants', 'SF6')).toBe(true);
  });

  it('offers Fire Suppression its whole list', () => {
    for (const geography of ['TR', 'UK', null]) {
      expect(values('Fire Suppression', geography)).toEqual(['CO2', 'HFC-227ea', 'FK-5-1-12', 'SF6', 'dry_powder_or_foam']);
    }
    expect(isRecordActivityTypeAllowed('Fire Suppression', 'R-410A')).toBe(false);
    expect(isRecordActivityTypeAllowed('Refrigerants', 'CO2')).toBe(false);
    expect(isRecordActivityTypeAllowed('Refrigerants', 'dry_powder_or_foam')).toBe(false);
  });

  it('leaves the Mobile Combustion and Fuel lists as they were', () => {
    expect(values('Mobile Combustion', 'TR')).toEqual([
      'on_road_petrol', 'on_road_diesel', 'on_road_lpg', 'off_road_petrol', 'off_road_diesel', 'marine_gas_oil',
    ]);
    expect(values('Mobile Combustion', 'UK')).toEqual(recordActivityTypesFor('Mobile Combustion').map((t) => t.value));
    expect(values('Fuel', 'TR')).toEqual(recordActivityTypesFor('Fuel').map((t) => t.value));
    expect(values('Electricity', 'TR')).toEqual([]);
  });
});

describe('display and cadence rules for Fire Suppression (PR #360 re-review)', () => {
  const fmt = (n: number) => new Intl.NumberFormat('en-GB', tonnesDisplayOptions(n)).format(n);

  // Specification v2.1 §2.1 (calc-engine-v2-1-conformance): four decimals.
  it('shows a record\'s tCO2e to four decimals, and a figure below the last one with its digits', () => {
    expect(fmt(0.007)).toBe('0.007');
    expect(fmt(0.0070004)).toBe('0.007');
    expect(fmt(0.00024)).toBe('0.0002');
    expect(fmt(0.00000228)).toBe('0.00000228');
    expect(fmt(0)).toBe('0');
    expect(fmt(0.22584)).toBe('0.2258');
    expect(fmt(126)).toBe('126');
    expect(fmt(0.0001)).toBe('0.0001');
    expect(fmt(-0.0000123456)).toBe('-0.0000123');
    expect(new Intl.NumberFormat('tr-TR', tonnesDisplayOptions(0.007)).format(0.007)).toBe('0,007');
  });

  it('prints exactly four decimals where a sentence printed a fixed number', () => {
    const fixed = (n: number) => new Intl.NumberFormat('en-GB', tonnesFixedDisplayOptions(n)).format(n);
    expect(fixed(1.5)).toBe('1.5000');
    expect(fixed(0.007)).toBe('0.0070');
    expect(fixed(0.00000228)).toBe('0.00000228');
    expect(fixed(0)).toBe('0');
  });

  it('attributes the capacity-method categories annually only, every other category at any cadence', () => {
    expect(inventoryReportingPeriodsFor('Fire Suppression')).toEqual(['annual']);
    expect(inventoryReportingPeriodsFor('Refrigerants')).toEqual(['annual']);
    for (const category of CATEGORIES.filter((c) => !isCapacityMethodCategory(c))) {
      expect(inventoryReportingPeriodsFor(category), category).toEqual(['monthly', 'quarterly', 'annual']);
    }
  });
});


// calc-engine-v2-1-conformance: a leakage figure scaled by the company's composition.
describe('networkGasScaling', () => {
  const inputs = (origin: string) => [
    { name: 'networkGasDensityKgPerSm3', value: 0.75, origin },
    { name: 'networkGasMethaneShare', value: 0.96, origin },
  ];
  it('names the company\'s values and the volume\'s multiplier', () => {
    expect(networkGasScaling({ parameters: inputs('company_profile'), conversionFactor: 1.0563 })).toEqual({ densityKgPerSm3: 0.75, methaneShare: 0.96, ratio: 1.0563 });
  });
  it('answers null at the default, and for any other snapshot', () => {
    expect(networkGasScaling({ parameters: inputs('default') })).toBeNull();
    expect(networkGasScaling({ parameters: [], conversionFactor: 9.588333 })).toBeNull();
    expect(networkGasScaling(null)).toBeNull();
  });
});
