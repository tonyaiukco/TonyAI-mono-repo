import {
  CORRECTED_VOLUME_INPUT,
  GROSS_KWH_PER_SM3_INPUT,
  GROSS_TO_NET_RATIO_INPUT,
  NETWORK_GAS_DENSITY_INPUT,
  NETWORK_GAS_METHANE_SHARE_INPUT,
  NORMALISED_VOLUME_INPUT,
  isProvenanceSnapshot,
  refrigerantTermMassKg,
  type ActivityCalculationSnapshot,
  type EquipmentType,
  type Locale,
} from '@tonyai/shared-types';

/**
 * A record's calculation inputs as a report prints them (LP4-02 PR5, task
 * 5.3): a natural gas record's own NCV beside the row's generic basis, a gross
 * energy bill's gross-to-net ratio (ng-kwh-engine), and a
 * refrigerant's terms beside its total capacity, whose activity value is not
 * the mass priced (D7). Read from the snapshot alone, so a report says what
 * the figure was computed from, never what the library holds now. Empty for a
 * record whose snapshot carries no inputs (any V2, most V3).
 *
 * One function for the live reports and the issued ones, each passing its own
 * catalogue: both name these keys the same.
 */
export type CalculationInputsKey =
  | 'inputsNcv'
  | 'inputsOriginDefault'
  | 'inputsOriginUser'
  | 'inputsOriginDerived'
  | 'inputsOriginCompany'
  | 'inputsGasComposition'
  | 'inputsBilledGcv'
  | 'inputsBilledGcvDefault'
  | 'inputsCorrectedVolume'
  | 'inputsNormalisedVolume'
  | 'inputsGrossToNetInvoice'
  | 'inputsVolume'
  | 'inputsGrossToNet'
  | 'inputsLine'
  | 'inputsLineRefill'
  | `inputsEquipment_${EquipmentType}`;

export interface CalculationInputsWords {
  text(key: CalculationInputsKey, values?: Record<string, string>): string;
  locale: Locale;
}

const ORIGIN_KEY = {
  default: 'inputsOriginDefault',
  user: 'inputsOriginUser',
  derived: 'inputsOriginDerived',
  company_profile: 'inputsOriginCompany',
} as const satisfies Record<string, CalculationInputsKey>;

export function calculationInputs(calculation: unknown, words: CalculationInputsWords): string {
  const snapshot = calculation as ActivityCalculationSnapshot;
  if (!isProvenanceSnapshot(snapshot) || snapshot.snapshotSchema !== 3) return '';
  const tag = words.locale === 'tr' ? 'tr-TR' : 'en-GB';
  // Significant digits, never a fixed number of decimals: a refill of
  // 0.00049 kg is a real input (SF6 at 25,200), and three decimals printed it
  // as 0 beside the mass it produced (Codex's review of #282). An input shows
  // as entered, its 16th digit (float noise) dropped; a derived value to six.
  const format = (n: number, digits: number) => new Intl.NumberFormat(tag, { maximumSignificantDigits: digits }).format(n);
  const entered = (n: number) => format(n, 15);
  const derived = (n: number) => format(n, 6);
  const parts: string[] = [];
  for (const input of snapshot.parameters) {
    if (input.name === 'ncvKcalPerSm3') {
      const value = input.origin === 'derived' ? derived(input.value) : entered(input.value);
      parts.push(words.text('inputsNcv', { value, origin: words.text(ORIGIN_KEY[input.origin]) }));
    } else if (input.name === 'billedGcvKcalPerSm3') {
      // A blank billed value on a corrected volume is the reference (specification
      // v3.1), so the report must not say the bill stated it.
      const value = entered(input.value);
      parts.push(
        input.origin === 'default'
          ? words.text('inputsBilledGcvDefault', { value, origin: words.text(ORIGIN_KEY.default) })
          : words.text('inputsBilledGcv', { value }),
      );
    } else if (input.name === 'volumeCorrectionFactor') {
      parts.push(words.text('inputsVolume', { value: entered(input.value) }));
    } else if (input.name === GROSS_TO_NET_RATIO_INPUT) {
      // A gross energy bill's reduction to net (ng-kwh-engine), by the factor
      // release's own reference values: a methodology step the reader must see.
      // Under specification v3.1 the invoice constant takes the place of the
      // release's gross value, and the snapshot names it.
      const constant = snapshot.parameters.find((p) => p.name === GROSS_KWH_PER_SM3_INPUT);
      parts.push(
        constant
          ? words.text('inputsGrossToNetInvoice', { value: derived(input.value), constant: entered(constant.value) })
          : words.text('inputsGrossToNet', { value: derived(input.value) }),
      );
    } else if (input.name === CORRECTED_VOLUME_INPUT) {
      parts.push(words.text('inputsCorrectedVolume', { value: derived(input.value) }));
    } else if (input.name === NORMALISED_VOLUME_INPUT) {
      parts.push(words.text('inputsNormalisedVolume', { value: derived(input.value) }));
    } else if (input.name === NETWORK_GAS_DENSITY_INPUT) {
      // Gas-network leakage (calc-engine-v2-1-conformance, specification v2.1
      // §2.4): the density and methane share it was priced with, the
      // company's or the release's default.
      const share = snapshot.parameters.find((p) => p.name === NETWORK_GAS_METHANE_SHARE_INPUT);
      parts.push(words.text('inputsGasComposition', {
        density: entered(input.value),
        share: share ? entered(share.value) : '—',
        origin: words.text(ORIGIN_KEY[input.origin]),
      }));
    }
  }
  for (const term of snapshot.refrigerantTerms ?? []) {
    const usesRefill = term.pricedBy === 'refill';
    const mass = refrigerantTermMassKg(term);
    parts.push(words.text(usesRefill ? 'inputsLineRefill' : 'inputsLine', {
      equipment: words.text(`inputsEquipment_${term.equipmentType as EquipmentType}`),
      capacity: entered(term.capacityKg),
      // `%1` in Turkish, `1%` in English.
      rate: words.locale === 'tr' ? `%${entered(term.leakRate * 100)}` : `${entered(term.leakRate * 100)}%`,
      refill: entered(term.refillKg),
      mass: usesRefill ? entered(mass) : derived(mass),
    }));
  }
  return parts.join('; ');
}
