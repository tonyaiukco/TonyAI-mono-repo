import {
  CORRECTED_VOLUME_INPUT,
  GROSS_KWH_PER_SM3,
  GROSS_KWH_PER_SM3_INPUT,
  GROSS_TO_NET_RATIO_INPUT,
  KWH_PER_KCAL,
  NETWORK_GAS_DENSITY_INPUT,
  NETWORK_GAS_METHANE_SHARE_INPUT,
  NORMALISED_VOLUME_INPUT,
  naturalGasQuantities,
  refrigerantTermMassKg,
  type NaturalGasRecordParameters,
  type RefrigerantEquipmentLine,
  type RefrigerantRecordParameters,
  type RefrigerantTerm,
  type SnapshotInput,
  type SnapshotParameterRow,
  VOLUME_CORRECTION_FACTOR_MAX,
  VOLUME_CORRECTION_FACTOR_MIN,
} from '@tonyai/shared-types';
import { CalculationInputError, FactorLibraryConflictError } from './errors';
import type { readReleaseParameters } from './factor-lookup';

/** The rows `readReleaseParameters` returns. */
type ReleaseParameter = Awaited<ReturnType<typeof readReleaseParameters>>[number];

export function snapshotParameterRow(row: ReleaseParameter): SnapshotParameterRow {
  return {
    id: row.id,
    releaseId: row.releaseId,
    key: row.key,
    equipmentType: row.subject,
    value: row.value,
    unit: row.unit,
    isDefault: row.isDefault,
    source: row.source,
    edition: row.release.edition,
  };
}

function reference(rows: readonly ReleaseParameter[], key: string): ReleaseParameter {
  const row = rows.find((r) => r.key === key && r.subject === null && r.isDefault);
  if (!row) {
    throw new FactorLibraryConflictError('parameter_missing', `The factor release holds no ${key}, which this calculation reads.`);
  }
  return row;
}

/**
 * Plausibility limits, provisional until the external review (Decisions
 * 2026-11-09 (8)): 97 typed for 0.97 would inflate the figure a hundredfold.
 */
function assertVolumeCorrection(factor: number | null): void {
  if (factor !== null && (factor < VOLUME_CORRECTION_FACTOR_MIN || factor > VOLUME_CORRECTION_FACTOR_MAX)) {
    throw new CalculationInputError(
      'volume_correction_out_of_range',
      `A volume correction factor must be between ${VOLUME_CORRECTION_FACTOR_MIN} and ${VOLUME_CORRECTION_FACTOR_MAX}.`,
    );
  }
}

/**
 * The release's range for a billed GCV, once the value is inside it: one outside
 * the network's gas quality range (`0.9` typed for `9,000`, a value in kWh or MJ)
 * is a mistake (D11, task 5.5). A release without the range answers
 * `parameter_missing`, as for any value it lacks.
 */
function billedGcvRange(billedGcv: number, rows: readonly ReleaseParameter[]): [ReleaseParameter, ReleaseParameter] {
  const min = reference(rows, 'billed_gcv_min');
  const max = reference(rows, 'billed_gcv_max');
  if (billedGcv < min.value || billedGcv > max.value) {
    throw new CalculationInputError(
      'billed_gcv_out_of_range',
      `A billed gross calorific value must be between ${min.value} and ${max.value} kcal/Sm³, the range the factor release accepts.`,
    );
  }
  return [min, max];
}

export interface NaturalGasChain {
  /** kWh per Sm³: the row's own when no input overrides it (D5); for an
   *  energy bill, net kWh per billed kWh (ng-kwh-engine). */
  multiplier: number;
  inputs: SnapshotInput[];
  rowsUsed: ReleaseParameter[];
  /** How the chain's step is named in `conversionBasis`, where the row's own text does not name it. */
  basis?: string;
}

/**
 * A TR natural gas energy bill's chain (ng-kwh-engine; Decisions 2026-11-20
 * D2, D3): the multiplier from the bill's kWh to the net kWh the factor
 * prices. `net` is 1, reads no row and echoes nothing. `gross` is the factor
 * release's own `reference_ncv / reference_gcv` (8,250 / 9,155 on the loaded
 * releases), echoed as a derived input, both rows cited. No billed GCV, NCV
 * or volume correction enters (D3). A ratio that is not strictly between 0
 * and 1 would leave net at or above gross: a library defect, priced never.
 */
export function naturalGasEnergyChain(
  cvBasis: 'net' | 'gross',
  rows: readonly ReleaseParameter[],
): NaturalGasChain {
  if (cvBasis === 'net') return { multiplier: 1, inputs: [], rowsUsed: [] };
  const ncv = reference(rows, 'reference_ncv');
  const gcv = reference(rows, 'reference_gcv');
  const ratio = ncv.value / gcv.value;
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
    throw new FactorLibraryConflictError(
      'parameter_missing',
      `The factor release's reference_ncv (${ncv.value}) and reference_gcv (${gcv.value}) give no gross-to-net ratio ` +
        'between 0 and 1, which this calculation reads.',
    );
  }
  return {
    multiplier: ratio,
    inputs: [{ name: GROSS_TO_NET_RATIO_INPUT, value: ratio, origin: 'derived' }],
    rowsUsed: [ncv, gcv],
  };
}

/**
 * A Türkiye gross energy bill under specification v3.1 §1 and §2.1: kWh ÷ 10.64 gives
 * Sm³ (9,155 kcal), priced at the release's `reference_ncv`. `multiplier` is net
 * kWh per billed kWh, as `naturalGasEnergyChain`'s. The invoice constant is the
 * specification's, not the release's, so its citation is in `basis`.
 */
export function grossEnergyChainV31(billedKwh: number, rows: readonly ReleaseParameter[]): NaturalGasChain {
  const ncv = reference(rows, 'reference_ncv');
  const ratio = (ncv.value * KWH_PER_KCAL) / GROSS_KWH_PER_SM3;
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
    throw new FactorLibraryConflictError(
      'parameter_missing',
      `The factor release's reference_ncv (${ncv.value}) gives no gross-to-net ratio between 0 and 1, which this calculation reads.`,
    );
  }
  return {
    multiplier: ratio,
    inputs: [
      { name: GROSS_KWH_PER_SM3_INPUT, value: GROSS_KWH_PER_SM3, origin: 'default' },
      { name: NORMALISED_VOLUME_INPUT, value: billedKwh / GROSS_KWH_PER_SM3, origin: 'derived' },
      { name: GROSS_TO_NET_RATIO_INPUT, value: ratio, origin: 'derived' },
    ],
    rowsUsed: [ncv],
    basis:
      `gross kWh ÷ ${GROSS_KWH_PER_SM3} kWh per Sm³ (9,155 kcal), specification v3.1 §1 (D-20261230-05), ` +
      `then × reference_ncv × 4.184 / 3,600 of the factor's release (${ncv.value})`,
  };
}

/**
 * A metered or corrected volume under specification v3.1 §2.1: the corrected
 * volume × billed GCV ÷ `reference_gcv` is Sm³ (9,155 kcal), which the
 * conversion row prices. `multiplier` is net kWh per ENTERED unit, `normalisedSm3`
 * what the row is applied to. A blank billed value on std m³ is the reference
 * itself, named as the default it is. A blank one on m³, and every Sm³ quantity,
 * keeps `naturalGasChain`: their figures did not change, so neither do their snapshots.
 */
export function volumeChainV31(
  entry: { value: number; unit: 'cubic_metres' | 'corrected_cubic_metres'; parameters: NaturalGasRecordParameters | null },
  rowMultiplier: number,
  rows: readonly ReleaseParameter[],
): NaturalGasChain & { normalisedSm3: number } {
  const ncv = reference(rows, 'reference_ncv');
  const gcv = reference(rows, 'reference_gcv');
  const metered = entry.unit === 'cubic_metres';
  const factor = metered ? (entry.parameters?.volumeCorrectionFactor ?? null) : null;
  assertVolumeCorrection(factor);
  const typed = entry.parameters?.billedGcvKcalPerSm3 ?? null;
  const range = typed === null ? [] : billedGcvRange(typed, rows);
  const quantities = naturalGasQuantities(entry, { gcvKcalPerSm3: gcv.value, grossKwhPerSm3: GROSS_KWH_PER_SM3 });
  if (quantities === null || quantities.correctedStdM3 === null || quantities.normalisedSm3 === null) {
    // `assertTrGasUnit` refuses a reading in m³ without its factor first.
    throw new Error('Engine defect: a metered volume reached the v3.1 chain without its correction factor');
  }
  return {
    multiplier: rowMultiplier * (factor ?? 1) * ((typed ?? gcv.value) / gcv.value),
    normalisedSm3: quantities.normalisedSm3,
    inputs: [
      { name: 'billedGcvKcalPerSm3', value: typed ?? gcv.value, origin: typed === null ? 'default' : 'user' },
      { name: 'ncvKcalPerSm3', value: ncv.value, origin: 'default' },
      ...(factor === null ? [] : [{ name: 'volumeCorrectionFactor', value: factor, origin: 'user' as const }]),
      ...(metered ? [{ name: CORRECTED_VOLUME_INPUT, value: quantities.correctedStdM3, origin: 'derived' as const }] : []),
      { name: NORMALISED_VOLUME_INPUT, value: quantities.normalisedSm3, origin: 'derived' },
    ],
    rowsUsed: [ncv, gcv, ...range],
  };
}

/**
 * The natural gas chain's multiplier (D5): the conversion row's for an unedited
 * record, `NCV × 4.184 / 3,600` for an edited one, and for a billed GCV an
 * effective NCV of `reference NCV × reference GCV / billed GCV`, the direction
 * the source document writes it (owner decision 2026-11-05).
 */
export function naturalGasChain(
  parameters: NaturalGasRecordParameters | null,
  rowMultiplier: number,
  rows: readonly ReleaseParameter[],
): NaturalGasChain {
  const ncv = reference(rows, 'reference_ncv');
  const volume = parameters?.volumeCorrectionFactor ?? null;
  assertVolumeCorrection(volume);
  const volumeInput: SnapshotInput[] = volume === null ? [] : [{ name: 'volumeCorrectionFactor', value: volume, origin: 'user' }];
  const billedGcv = parameters?.billedGcvKcalPerSm3 ?? null;
  if (billedGcv !== null) {
    const gcv = reference(rows, 'reference_gcv');
    // The formula divides by the bill's value, so one far off inflates the figure.
    const [min, max] = billedGcvRange(billedGcv, rows);
    const effective = (ncv.value * gcv.value) / billedGcv;
    return {
      multiplier: effective * KWH_PER_KCAL,
      inputs: [
        { name: 'billedGcvKcalPerSm3', value: billedGcv, origin: 'user' },
        { name: 'ncvKcalPerSm3', value: effective, origin: 'derived' },
        ...volumeInput,
      ],
      rowsUsed: [ncv, gcv, min, max],
    };
  }
  const edited = parameters?.ncvKcalPerSm3 ?? null;
  if (edited !== null) {
    // The bill's range scaled by the release's own net-to-gross ratio, from
    // loaded rows (Decisions 2026-11-09 (8)): a CSV's `8.250` reads as 8.25, about
    // 1,000 times low. Only what the user typed: the billed path's formula above
    // can derive less than this floor (GCV 10,427 gives about 7,244).
    const ratio = ncv.value / reference(rows, 'reference_gcv').value;
    const lowest = reference(rows, 'billed_gcv_min').value * ratio;
    const highest = reference(rows, 'billed_gcv_max').value * ratio;
    if (edited < lowest || edited > highest) {
      throw new CalculationInputError(
        'ncv_out_of_range',
        `A typed net calorific value must be between ${Math.ceil(lowest)} and ${Math.floor(highest)} kcal/Sm³, the range derived from the factor release's rows.`,
      );
    }
    return {
      multiplier: edited * KWH_PER_KCAL,
      inputs: [{ name: 'ncvKcalPerSm3', value: edited, origin: 'user' }, ...volumeInput],
      rowsUsed: [],
    };
  }
  return {
    multiplier: rowMultiplier,
    inputs: [{ name: 'ncvKcalPerSm3', value: ncv.value, origin: 'default' }, ...volumeInput],
    rowsUsed: [ncv],
  };
}

export interface CapacityMethod {
  /** The priced mass: the sum of released masses in kg. */
  massKg: number;
  terms: RefrigerantTerm[];
  rowsUsed: ReleaseParameter[];
}

function rateFor(line: RefrigerantEquipmentLine, rows: readonly ReleaseParameter[]): ReleaseParameter {
  const isDefault = line.leakRateChoice === 'default';
  const row = rows.find((r) => r.key === 'leak_rate' && r.subject === line.equipmentType && r.isDefault === isDefault);
  if (!row) {
    throw new FactorLibraryConflictError(
      'parameter_missing',
      `The factor release holds no ${line.leakRateChoice} leak rate for ${line.equipmentType}.`,
    );
  }
  return row;
}

/**
 * The refrigerant capacity method (D7), line by line: each line releases
 * `capacity × leak rate` plus its refill, the refill whole (specification
 * v2.1 §2.5 A, GV-9). No line is marked `pricedBy: 'refill'` any more: that
 * marker belongs to snapshots written from 24 to 29 November 2026, while a
 * refill replaced the estimate, and `refrigerantTermMassKg` still reads them so.
 */
export function capacityMethod(parameters: RefrigerantRecordParameters, rows: readonly ReleaseParameter[]): CapacityMethod {
  const rowsUsed: ReleaseParameter[] = [];
  const terms = parameters.equipment.map((line): RefrigerantTerm => {
    const rate = rateFor(line, rows);
    rowsUsed.push(rate);
    const term: RefrigerantTerm = {
      equipmentType: line.equipmentType,
      leakRateChoice: line.leakRateChoice,
      capacityKg: line.capacityKg,
      ...(line.capacityEntered && { capacityEntered: line.capacityEntered }),
      ...(line.refillEntered && { refillEntered: line.refillEntered }),
      leakRate: rate.value,
      leakedKg: line.capacityKg * rate.value,
      refillKg: line.refillKg,
    };
    return term;
  });
  return { massKg: terms.reduce((sum, term) => sum + refrigerantTermMassKg(term), 0), terms, rowsUsed };
}

/** A company's own composition for the record's year (`network_gas_compositions`). */
export interface CompanyGasComposition {
  densityKgPerSm3: number;
  methaneShare: number;
}

export interface LeakageComposition {
  /** The priced volume's multiplier; null at the default composition. */
  ratio: number | null;
  basis: string | null;
  inputs: SnapshotInput[];
  rowsUsed: ReleaseParameter[];
}

/** Whether a release carries the default network gas composition (either key). */
export function carriesGasComposition(rows: readonly ReleaseParameter[]): boolean {
  return rows.some((r) => r.key === 'network_gas_density' || r.key === 'network_gas_methane_share');
}

/**
 * Türkiye gas-network leakage (specification v2.1 §2.4; design decision 3).
 * The release's per-Sm³ factor is `273/288 × default density × default share
 * × 29.8`; a company's own composition scales the priced volume by
 * `(density × share) ÷ (default density × default share)`, so the figure is
 * `Sm³ × 273/288 × density × share × 29.8`. A release with neither default
 * returns null: leakage is then priced by the factor alone, as before the rule.
 * One default without the other is a library defect.
 */
export function leakageComposition(
  rows: readonly ReleaseParameter[],
  company: CompanyGasComposition | null,
): LeakageComposition | null {
  if (!carriesGasComposition(rows)) return null;
  const density = rows.find((r) => r.key === 'network_gas_density' && r.subject === null && r.isDefault);
  const share = rows.find((r) => r.key === 'network_gas_methane_share' && r.subject === null && r.isDefault);
  if (!density || !share) {
    throw new FactorLibraryConflictError(
      'parameter_missing',
      'The factor release holds one default of the network gas composition without the other.',
    );
  }
  if (!Number.isFinite(density.value) || density.value <= 0 ||
      !Number.isFinite(share.value) || share.value <= 0 || share.value > 1) {
    throw new FactorLibraryConflictError('parameter_missing', 'The release has invalid network gas composition parameters.');
  }
  const rowsUsed = [density, share];
  if (company === null) {
    return {
      ratio: null,
      basis: null,
      inputs: [
        { name: NETWORK_GAS_DENSITY_INPUT, value: density.value, origin: 'default' },
        { name: NETWORK_GAS_METHANE_SHARE_INPUT, value: share.value, origin: 'default' },
      ],
      rowsUsed,
    };
  }
  const ratio = (company.densityKgPerSm3 * company.methaneShare) / (density.value * share.value);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new FactorLibraryConflictError('parameter_missing', 'The network gas composition cannot scale this release.');
  }
  return {
    ratio,
    basis:
      `The company's network gas composition, ${company.densityKgPerSm3} kg/Sm³ and methane share ${company.methaneShare}, ` +
      `over the release's default ${density.value} kg/Sm³ and ${share.value} (specification v2.1 §2.4)`,
    inputs: [
      { name: NETWORK_GAS_DENSITY_INPUT, value: company.densityKgPerSm3, origin: 'company_profile' },
      { name: NETWORK_GAS_METHANE_SHARE_INPUT, value: company.methaneShare, origin: 'company_profile' },
    ],
    rowsUsed,
  };
}
