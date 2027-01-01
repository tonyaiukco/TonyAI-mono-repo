import { GROSS_KWH_PER_SM3_INPUT, GROSS_TO_NET_RATIO_INPUT, unitSymbol, isProvenanceSnapshot, type ActivityCalculationSnapshot, type Locale } from '@/lib/types';
import { formatNumber } from '@/lib/i18n/number';
import { formatSealDate, sealDateFor, type SealDates } from '@/lib/release-seal-view';
import en from '@/messages/en/dataEntry.json';

type ConversionKey = 'conversionNote.detail' | 'conversionNote.ncvDetail' | 'conversionNote.volumeCorrection'
  | 'conversionNote.unknownConditions'
  | 'conversionNote.billedGcv'
  | 'conversionNote.sealedOn'
  | `conversionNote.basis.${keyof typeof en.conversionNote.basis}`
  | `conversionNote.ncvOrigin.${keyof typeof en.conversionNote.ncvOrigin}`;
type ConversionTranslator = (key: ConversionKey, values?: Record<string, string>) => string;

const DIGITS = { maximumSignificantDigits: 15 } as const;

/**
 * The gross-to-net ratio a TR natural gas bill on the gross basis was reduced
 * by (ng-kwh-engine), from the snapshot's derived input, or null: a net bill,
 * a volume reading or any other record carries none.
 */
export function grossToNetRatioOf(snapshot: ActivityCalculationSnapshot | null): number | null {
  if (!isProvenanceSnapshot(snapshot) || !('parameters' in snapshot)) return null;
  return snapshot.parameters.find((p) => p.name === GROSS_TO_NET_RATIO_INPUT && p.origin === 'derived')?.value ?? null;
}

/** The invoice constant a gross bill was divided by (specification v3.1), or null under the former rule. */
export function grossKwhPerSm3Of(snapshot: ActivityCalculationSnapshot | null): number | null {
  if (!isProvenanceSnapshot(snapshot) || !('parameters' in snapshot)) return null;
  return snapshot.parameters.find((p) => p.name === GROSS_KWH_PER_SM3_INPUT)?.value ?? null;
}

/** Describe the sourced step actually returned by the current preview. */
export function conversionNote(snapshot: ActivityCalculationSnapshot | null,
  pending: boolean, locale: Locale, translate: ConversionTranslator, sealDates: SealDates | null = null,
): string | null {
  if (pending || !isProvenanceSnapshot(snapshot) || !snapshot.conversion) return null;
  const conversion = snapshot.conversion;
  // The conversion release's seal date (UAT round 2, S2), when the list knows it.
  const sealedAt = sealDateFor(sealDates, conversion.release.id);
  const sealed = sealedAt ? ` ${translate('conversionNote.sealedOn', { date: formatSealDate(sealedAt, locale) })}` : '';
  const release = {
    conditions: conversion.referenceConditions ?? translate('conversionNote.unknownConditions'),
    publisher: conversion.release.publisher,
    edition: conversion.release.edition,
  };
  // The TR natural gas chain (LP4-02, D5): the record's own NCV sets the
  // multiplier, so the note names that NCV and the whole step from the unit
  // entered, never the row's multiplier or its derivation from the default.
  const inputs = 'parameters' in snapshot ? snapshot.parameters : [];
  const ncv = inputs.find((p) => p.name === 'ncvKcalPerSm3');
  // An NCV is the release's, the user's or derived; never a company's value
  // (that origin is the network gas composition's, calc-engine-v2-1-conformance).
  if (ncv && ncv.origin !== 'company_profile' && snapshot.conversionFactor !== undefined) {
    const volume = inputs.find((p) => p.name === 'volumeCorrectionFactor');
    // Under v3.1 the billed value scales the volume and the NCV stays the
    // reference, so the multiplier only adds up with both named. Under the
    // former rule the NCV is `derived` from it and already says so.
    const gcv = ncv.origin === 'default' ? inputs.find((p) => p.name === 'billedGcvKcalPerSm3') : undefined;
    const billed = gcv
      ? translate('conversionNote.billedGcv', {
          gcv: formatNumber(gcv.value, locale, DIGITS),
          origin: translate(`conversionNote.ncvOrigin.${gcv.origin === 'default' ? 'default' : 'user'}`),
        })
      : '';
    return translate('conversionNote.ncvDetail', {
      fromUnit: unitSymbol(snapshot.inputUnit),
      toUnit: unitSymbol(snapshot.normalizedUnit),
      multiplier: formatNumber(snapshot.conversionFactor, locale, DIGITS),
      ncv: formatNumber(ncv.value, locale, { maximumFractionDigits: 2 }),
      origin: translate(`conversionNote.ncvOrigin.${ncv.origin}`),
      volume: volume ? translate('conversionNote.volumeCorrection', { factor: formatNumber(volume.value, locale, DIGITS) }) + billed : billed,
      ...release,
    }) + sealed;
  }
  return translate('conversionNote.detail', {
    fromUnit: unitSymbol(conversion.fromUnit),
    toUnit: unitSymbol(conversion.toUnit),
    multiplier: formatNumber(conversion.multiplier, locale, DIGITS),
    calorificBasis: translate(`conversionNote.basis.${conversion.calorificBasis}`),
    basis: conversion.basis,
    ...release,
  }) + sealed;
}
