import { describe, expect, it } from 'vitest';
import { createTranslator } from 'use-intl/core';
import type { CalculationResultV2, CalculationResultV3, FactorStatus, UncalculatedSnapshot } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { conversionNote, grossToNetRatioOf } from './conversion-view';

// Synthetic display fixture only; none of these numbers is an emission factor source.
const release = {
  id: 'display-fixture', publisher: 'Display fixture publisher', title: 'Display test only',
  edition: 'test-edition', ordinal: 1, status: 'fixture' as FactorStatus,
  sourceUrl: null, licence: null, publishedAt: null, gwpSet: null,
};
const snapshot: CalculationResultV2 = {
  snapshotSchema: 2, category: 'Natural Gas', activityType: 'natural_gas',
  geographyCode: 'TR', reportingYear: 2026, scope: 1,
  inputValue: 1, inputUnit: 'cubic_metres', normalizedValue: 7.125, normalizedUnit: 'kWh',
  conversionApplied: true, kgCo2e: 1, tCo2e: 0.001,
  factorId: 'display-factor', factorValue: 1, factorUnit: 'kgCO2e/kWh',
  methodology: 'Display test only', source: 'Display test only', version: 'test',
  gas: 'CO2e', gasCoverage: 'all_ghg', calorificBasis: 'gross', scope2Method: 'not_applicable',
  dataYear: 2026, yearPolicy: 'exact', factorRelease: release,
  conversion: {
    id: 'conversion', fromUnit: 'cubic_metres', toUnit: 'kWh', multiplier: 7.125,
    calorificBasis: 'net', referenceConditions: 'Test conditions', basis: 'Test derivation',
    dataYear: 2026, release,
  },
};

describe('conversionNote', () => {
  it.each(['en', 'tr'] as const)('%s reads the conversion, not the factor or a fixed constant', (locale) => {
    const t = createTranslator({ locale, messages: MESSAGES[locale].dataEntry });
    const note = conversionNote(snapshot, false, locale, t)!;
    expect(note).toContain(locale === 'en' ? '×7.125' : '×7,125');
    expect(note).toContain('m³ → kWh');
    expect(note).toContain(MESSAGES[locale].dataEntry.conversionNote.basis.net);
    for (const field of ['Test conditions', 'Test derivation', release.publisher, release.edition]) expect(note).toContain(field);
    expect(note).not.toContain('11.36');
  });

  it.each(['authoritative', 'placeholder', 'fixture', 'withdrawn'] as const)('names the conversion release as %s independently of the factor', (status) => {
    const t = createTranslator({ locale: 'en', messages: MESSAGES.en.dataEntry });
    const changed = { ...snapshot, conversion: { ...snapshot.conversion!, referenceConditions: null, release: { ...release, status } } };
    const note = conversionNote(changed, false, 'en', t)!;
    expect(note).not.toContain(MESSAGES.en.dataEntry.conversionNote.status[status]);
    expect(note).toContain(MESSAGES.en.dataEntry.conversionNote.unknownConditions);
  });

  it.each(['en', 'tr'] as const)('%s adds the conversion release seal date when the list knows it, and nothing otherwise (S2)', (locale) => {
    const t = createTranslator({ locale, messages: MESSAGES[locale].dataEntry });
    const label = locale === 'en' ? 'Package sealed on' : 'Paketin mühürlenme tarihi';
    const known = new Map([[release.id, '2026-11-05T09:30:00.000Z']]);
    const withDate = conversionNote(snapshot, false, locale, t, known)!;
    expect(withDate).toContain(label);
    expect(withDate).toContain('2026');
    expect(conversionNote(snapshot, false, locale, t, new Map([['another-release', '2026-11-05T09:30:00.000Z']]))).not.toContain(label);
    expect(conversionNote(snapshot, false, locale, t, null)).not.toContain(label);
  });

  it('does not invent a sourced step for pending, absent, legacy, uncalculated or definitional-only previews', () => {
    const t = createTranslator({ locale: 'en', messages: MESSAGES.en.dataEntry });
    const { snapshotSchema: _schema, conversion: _conversion, ...legacy } = snapshot;
    const uncalculated: UncalculatedSnapshot = {
      snapshotSchema: 1, category: 'Water', geographyCode: 'TR', reportingYear: 2026,
      scope: 3, inputValue: 1, inputUnit: 'cubic_metres', reasonCode: 'no_emission_factor', reason: 'Display test',
    };
    for (const value of [null, legacy, uncalculated, { ...snapshot, conversion: null }]) {
      expect(conversionNote(value, false, 'en', t)).toBeNull();
    }
    expect(conversionNote(snapshot, true, 'en', t)).toBeNull();
  });

  describe('the TR natural gas chain (LP4-02 PR4, D5)', () => {
    const v3 = (parameters: CalculationResultV3['parameters'], over: Partial<CalculationResultV3> = {}): CalculationResultV3 => ({
      ...snapshot, snapshotSchema: 3, inputUnit: 'standard_cubic_metres', conversionFactor: 9.389, parameters,
      parameterRows: [], refrigerantTerms: null, ...over,
    });

    it.each(['en', 'tr'] as const)('%s names the record\'s own NCV and its origin, never the row\'s multiplier', (locale) => {
      const t = createTranslator({ locale, messages: MESSAGES[locale].dataEntry });
      const note = conversionNote(v3([{ name: 'ncvKcalPerSm3', value: 8078.6702, origin: 'derived' }]), false, locale, t)!;
      expect(note).toContain(locale === 'en' ? '8,078.67' : '8.078,67');
      expect(note).toContain(MESSAGES[locale].dataEntry.conversionNote.ncvOrigin.derived);
      expect(note).toContain(locale === 'en' ? '×9.389' : '×9,389');
      expect(note).toContain('Sm³ → kWh');
      expect(note).not.toContain(locale === 'en' ? '7.125' : '7,125');
      expect(note).not.toContain('Test derivation');
    });

    it('carries a metered reading\'s correction factor, in a whole multiplier from m³', () => {
      const t = createTranslator({ locale: 'en', messages: MESSAGES.en.dataEntry });
      const note = conversionNote(v3([
        { name: 'ncvKcalPerSm3', value: 8250, origin: 'default' },
        { name: 'volumeCorrectionFactor', value: 0.97, origin: 'user' },
      ], { inputUnit: 'cubic_metres', conversionFactor: 9.30068301 }), false, 'en', t)!;
      expect(note).toContain('m³ → kWh: ×9.30068301');
      expect(note).toContain('8,250');
      expect(note).toContain(MESSAGES.en.dataEntry.conversionNote.ncvOrigin.default);
      expect(note).toContain('0.97');
    });

    it('keeps the row\'s note for a V3 conversion with no NCV', () => {
      const t = createTranslator({ locale: 'en', messages: MESSAGES.en.dataEntry });
      expect(conversionNote(v3([]), false, 'en', t)).toContain('Test derivation');
    });
  });
});

describe('grossToNetRatioOf (ng-kwh-engine)', () => {
  const bill = (parameters: CalculationResultV3['parameters']): CalculationResultV3 => ({
    ...snapshot, snapshotSchema: 3, inputUnit: 'kWh', normalizedUnit: 'kWh', conversion: null, conversionApplied: parameters.length > 0,
    parameters, parameterRows: [], refrigerantTerms: null,
  });

  it('reads a gross bill\'s derived ratio', () => {
    expect(grossToNetRatioOf(bill([{ name: 'grossToNetRatio', value: 8250 / 9155, origin: 'derived' }]))).toBeCloseTo(0.901147, 6);
  });

  it('reads nothing for a net bill, a volume reading, an older snapshot or no figure', () => {
    expect(grossToNetRatioOf(bill([]))).toBeNull();
    expect(grossToNetRatioOf(bill([{ name: 'ncvKcalPerSm3', value: 8250, origin: 'default' }]))).toBeNull();
    expect(grossToNetRatioOf(snapshot)).toBeNull();
    expect(grossToNetRatioOf(null)).toBeNull();
  });

  it.each(['en', 'tr'] as const)('%s words the reduction with the ratio', (locale) => {
    const t = createTranslator({ locale, messages: MESSAGES[locale].dataEntry });
    expect(t('preview.grossToNet', { ratio: locale === 'en' ? '0.901147' : '0,901147' })).toContain(locale === 'en' ? '× 0.901147' : '× 0,901147');
  });
});

