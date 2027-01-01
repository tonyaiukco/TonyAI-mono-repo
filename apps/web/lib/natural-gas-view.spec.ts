import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { createTranslator } from 'use-intl/core';
import { describe, expect, it } from 'vitest';
import {
  GasConfirmation,
  MeterIndexLine,
  NaturalGasVolumeInputs,
  ReadingDates,
} from '@/components/data-entry/gas-inputs';
import { CalorificBasisChoice, type ReferenceState } from '@/components/data-entry/record-inputs';
import { MESSAGES } from '@/messages';
import { naturalGasQuantities, unitsForRecord, type CalculationResultV3, type ReleaseParameterDTO } from '@/lib/types';
import { conversionNote, grossKwhPerSm3Of } from './conversion-view';
import {
  correctionFactorMissing,
  gasInputsAtRisk,
  holdsMeterReading,
  holdsV31Inputs,
  gasEntryToConfirm,
  gasTypedToConfirm,
  gasFieldsOf,
  gasPricedParameters,
  gasRecordParameters,
  hasReadingDate,
  indexesReversed,
  indexLine,
  isGasUnitWording,
  isTrNaturalGas,
  meterDifference,
  gasInputsAfterSave,
  quantityFromIndexes,
  readingDatesIssue,
} from './natural-gas-view';
import { derivedNetQuantity, gasInputsFromRecord, NO_GAS_INPUTS, recordInputMode, type GasInputs, type RefusedGasInputs } from './record-inputs-view';

const LOCALES = ['en', 'tr'] as const;
const inputs = (over: Partial<GasInputs> = {}): GasInputs => ({ ...NO_GAS_INPUTS, ...over });
const refusedOf = (...fields: (keyof GasInputs)[]): RefusedGasInputs => new Map(fields.map((field) => [field, null]));
// Everything typed at once: what a unit does not show must still not be sent.
const FULL = inputs({
  ncv: 8400, billedGcv: 9400, volumeCorrectionFactor: 1.2, cvBasis: 'gross',
  indexFirst: 1000, indexLast: 2000, readingDateFirst: '2026-01-01', readingDateLast: '2026-01-31',
});
const DATES = { readingDateFirst: '2026-01-01', readingDateLast: '2026-01-31' };

const row = (key: string, value: number): ReleaseParameterDTO => ({ key, equipmentType: null, value, unit: 'kcal/Sm3', isDefault: true, source: 'SPEC FIXTURE' });
const ROWS = [row('reference_ncv', 8250), row('reference_gcv', 9155)];
const READY: ReferenceState = {
  status: 'ready',
  data: {
    release: { id: 'r', publisher: 'Display fixture', title: 'Display only', edition: 'test-edition', ordinal: 1, status: 'fixture', sourceUrl: null, licence: null, publishedAt: null, gwpSet: null },
    parameters: ROWS,
    naturalGas: { rule: 'v3.1', grossKwhPerSm3: 10.64 },
  },
};
const render = (locale: (typeof LOCALES)[number], children: React.ReactElement) =>
  renderToStaticMarkup(createElement(IntlProvider, { locale, messages: MESSAGES[locale], timeZone: 'UTC', children }));
const gasCopy = (locale: (typeof LOCALES)[number]) => MESSAGES[locale].dataEntry.inputs.gas;

describe('Türkiye natural gas units (specification v3.1)', () => {
  it('offers them in the invoice order, m³ first, and only there', () => {
    expect(unitsForRecord('Natural Gas', 'TR', null, 'v3.1').map((u) => u.value)).toEqual([
      'cubic_metres', 'corrected_cubic_metres', 'standard_cubic_metres', 'kWh', 'MWh',
    ]);
    expect(unitsForRecord('Natural Gas', 'UK', null, 'v3.1')).toEqual(unitsForRecord('Natural Gas', 'UK'));
    expect(recordInputMode('Natural Gas', 'TR', 'corrected_cubic_metres')).toBe('natural_gas');
    expect([isTrNaturalGas('Natural Gas', 'TR'), isTrNaturalGas('Natural Gas', 'UK'), isTrNaturalGas('Natural Gas', null), isTrNaturalGas('Fugitive Gas', 'TR')])
      .toEqual([true, false, false, false]);
  });

  it('names Sm³ by its calorific value in the gas list alone, never in the shared one leakage uses', () => {
    expect(gasCopy('tr').units.standard_cubic_metres).toBe('Normalize — Sm³ (9.155 kcal)');
    expect(gasCopy('en').units.standard_cubic_metres).toBe('Normalised — Sm³ (9,155 kcal)');
    for (const locale of LOCALES) expect(MESSAGES[locale].units.label.standard_cubic_metres).not.toMatch(/9[.,]155/);
    expect(['cubic_metres', 'corrected_cubic_metres', 'standard_cubic_metres', 'kWh', 'MWh'].map(isGasUnitWording)).toEqual([true, true, true, false, false]);
  });
});

describe('what each unit shows and sends', () => {
  it.each([
    ['cubic_metres', ['indexFirst', 'indexLast', 'volumeCorrectionFactor', 'billedGcv'],
      { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 }, { meterIndexFirst: 1000, meterIndexLast: 2000 }],
    ['corrected_cubic_metres', ['billedGcv'], { billedGcvKcalPerSm3: 9400 }, {}],
    ['standard_cubic_metres', [], null, {}],
    ['kWh', [], { cvBasis: 'gross' }, {}],
    ['MWh', [], { cvBasis: 'gross' }, {}],
  ] as const)('%s', (unit, fields, priced, unpriced) => {
    expect(gasFieldsOf(unit)).toEqual(fields);
    expect(gasPricedParameters(FULL, unit)).toEqual(priced);
    expect(gasRecordParameters(FULL, unit)).toEqual({ ...(priced ?? {}), ...unpriced, ...DATES });
    expect(gasRecordParameters(inputs({ ncv: 8400 }), unit)).toBeNull();
  });

  it('reads a stored record back as it was sent', () => {
    const stored = gasRecordParameters(FULL, 'cubic_metres');
    expect(gasRecordParameters(gasInputsFromRecord('Natural Gas', stored), 'cubic_metres')).toEqual(stored);
    expect(gasInputsFromRecord('Electricity', stored)).toEqual(NO_GAS_INPUTS);
    expect([hasReadingDate('Natural Gas', stored), hasReadingDate('Natural Gas', { volumeCorrectionFactor: 1 }), hasReadingDate('Fuel', stored)]).toEqual([true, false, false]);
  });

  it('waits for the correction factor on m³ alone', () => {
    for (const unit of ['cubic_metres', 'corrected_cubic_metres', 'standard_cubic_metres', 'kWh']) {
      expect(correctionFactorMissing(inputs(), unit), unit).toBe(unit === 'cubic_metres');
    }
    expect(correctionFactorMissing(inputs({ volumeCorrectionFactor: 1.2 }), 'cubic_metres')).toBe(false);
  });

  it('holds a save back until the rule its inputs need is read, whatever was read before', () => {
    const metered = { category: 'Natural Gas', activityValue: 1000, activityUnit: 'cubic_metres', parameters: { meterIndexFirst: 1 } };
    for (const rule of [null, 'v2.1'] as const) {
      expect(gasInputsAtRisk(rule, inputs({ indexFirst: 1 }), 'cubic_metres', null), String(rule)).toBe(true);
      // Its unit changed since: the record still holds what a save would drop.
      expect(gasInputsAtRisk(rule, inputs(), 'standard_cubic_metres', metered), String(rule)).toBe(true);
      expect(gasInputsAtRisk(rule, inputs({ billedGcv: 9400 }), 'cubic_metres', { ...metered, parameters: { billedGcvKcalPerSm3: 9400 } }), String(rule)).toBe(false);
    }
    expect(gasInputsAtRisk('v3.1', inputs({ indexFirst: 1 }), 'cubic_metres', metered)).toBe(false);
  });

  it('knows the inputs the former form would drop', () => {
    const former = inputs({ ncv: 8400, billedGcv: 9400, volumeCorrectionFactor: 1.2, cvBasis: 'gross' });
    for (const unit of ['cubic_metres', 'standard_cubic_metres', 'kWh']) expect(holdsV31Inputs(former, unit), unit).toBe(false);
    expect(holdsV31Inputs(former, 'corrected_cubic_metres')).toBe(true);
    for (const held of [{ indexFirst: 0 }, { indexLast: 1 }, { readingDateFirst: '2026-01-01' }, { readingDateLast: '2026-01-31' }]) {
      expect(holdsV31Inputs(inputs(held), 'kWh'), JSON.stringify(held)).toBe(true);
    }
  });

  it.each(LOCALES)('%s renders the fields of the unit, and no standing warning', (locale) => {
    const html = (unit: string, factorAsked = false, over: Partial<GasInputs> = {}) =>
      render(locale, createElement(NaturalGasVolumeInputs, { unit, inputs: inputs(over), refused: refusedOf(), reference: READY, factorAsked, epoch: 0, onChange: () => {} }));
    const ids = (text: string) => [...text.matchAll(/<input[^>]* id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids(html('cubic_metres'))).toEqual(['input-index-first', 'input-index-last', 'input-volume-correction', 'input-gcv']);
    expect(ids(html('corrected_cubic_metres'))).toEqual(['input-gcv']);
    expect(ids(html('standard_cubic_metres'))).toEqual(['input-ncv']);
    expect(html('standard_cubic_metres')).toMatch(locale === 'tr' ? /readOnly=""[^>]*value="8\.250"/ : /readOnly=""[^>]*value="8,250"/);
    expect(html('cubic_metres')).toContain(locale === 'tr' ? 'placeholder="9.155"' : 'placeholder="9,155"');
    expect(html('cubic_metres')).not.toContain(gasCopy(locale).factorMissing);
    expect(html('cubic_metres', true)).toContain(gasCopy(locale).factorMissing);
    expect(html('cubic_metres', true, { volumeCorrectionFactor: 1.2 })).not.toContain(gasCopy(locale).factorMissing);
    expect(html('cubic_metres', false, { indexFirst: 9000, indexLast: 12 })).toContain(gasCopy(locale).indexReversed);
    expect(gasCopy(locale).factorMissing).toContain('Basınç düzeltme katsayısı');
  });
});

describe('meter indexes', () => {
  const pair = (indexFirst: number | null, indexLast: number | null) => inputs({ indexFirst, indexLast });

  it.each([
    [1000, 2000, 1000], [0.1, 0.3, 0.2], [1000.25, 2000.5, 1000.25], [5, 5, 0],
    [2000, 1000, null], [null, 10, null], [10, null, null],
  ])('%s to %s is %s', (first, last, difference) => expect(meterDifference(pair(first, last))).toBe(difference));

  it('fills a blank value, follows its own, blanks it when the difference is gone, and never replaces a typed one', () => {
    expect(quantityFromIndexes(pair(1000, 2000), { blank: true, fromIndexes: false })).toBe(1000);
    expect(quantityFromIndexes(pair(1000, 2500), { blank: false, fromIndexes: true })).toBe(1500);
    expect(quantityFromIndexes(pair(1000, 25), { blank: false, fromIndexes: true })).toBeNull();
    expect(quantityFromIndexes(pair(1000, 2500), { blank: false, fromIndexes: false })).toBeUndefined();
    expect(quantityFromIndexes(pair(2000, 1000), { blank: true, fromIndexes: false })).toBeUndefined();
  });

  it('says what the value is against the difference, and nothing without both', () => {
    expect(indexLine(pair(1000, 2000), 1000)).toEqual({ kind: 'same', difference: 1000 });
    expect(indexLine(pair(1000, 2000), 1050)).toEqual({ kind: 'different', difference: 1000 });
    expect([indexLine(pair(1000, 2000), null), indexLine(pair(2000, 1000), 5), indexLine(pair(1000, null), 5)]).toEqual([null, null, null]);
    expect([indexesReversed(pair(2000, 1000)), indexesReversed(pair(1000, 1000)), indexesReversed(pair(1000, null))]).toEqual([true, false, false]);
  });

  it('offers the difference beside another value, in both languages', () => {
    const line = (locale: (typeof LOCALES)[number], quantity: number) =>
      render(locale, createElement(MeterIndexLine, { inputs: pair(1000, 2000), quantity, onUse: () => {} }));
    expect(line('tr', 1050)).toContain('Endeks farkı 1.000 m³; girilen değer 1.050 m³.');
    expect(line('tr', 1050)).toContain('Endeks farkını kullan');
    expect(line('en', 1050)).toContain('Index difference 1,000 m³; value entered 1,050 m³.');
    expect(line('tr', 1000)).toContain('Son endeks − İlk endeks = 1.000 m³');
    expect(line('tr', 1000)).not.toContain('<button');
  });
});

describe('reading dates', () => {
  it.each([
    [null, null, null], ['2026-01-01', null, null], [null, '2026-01-31', null], ['2026-01-31', '2026-01-31', null],
    ['2026-01-31', '2026-01-01', 'reversed'], ['0026-01-01', null, 'invalid_first'], [null, '2126-01-01', 'invalid_last'],
  ])('%s to %s: %s', (first, last, issue) => {
    expect(readingDatesIssue(inputs({ readingDateFirst: first, readingDateLast: last }), refusedOf())).toBe(issue);
  });

  it('never reads a half-typed date as one taken out', () => {
    const held = inputs({ readingDateFirst: '2026-01-01', readingDateLast: '2026-03-31' });
    expect(readingDatesIssue(held, refusedOf('readingDateFirst'))).toBe('incomplete_first');
    expect(readingDatesIssue(held, refusedOf('readingDateLast'))).toBe('incomplete_last');
    expect(readingDatesIssue(held, refusedOf('billedGcv'))).toBeNull();
  });

  it('says it under the last date', () => {
    const html = render('en', createElement(ReadingDates, { inputs: inputs({ readingDateFirst: '2026-02-01', readingDateLast: '2026-01-01' }), refused: refusedOf(), epoch: 0, onChange: () => {} }));
    expect(html).toContain(gasCopy('en').readingDateIssues.reversed);
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
  });
});

describe('the figures to hold against the invoice', () => {
  const reference = { gcvKcalPerSm3: 9155, grossKwhPerSm3: 10.64 };
  const shown = (over: Partial<GasInputs>) => {
    const q = naturalGasQuantities({ value: 1000, unit: 'cubic_metres', parameters: gasPricedParameters(inputs(over), 'cubic_metres') }, reference)!;
    return [q.correctedStdM3, Number(q.invoiceKwh!.toFixed(2))];
  };
  it('reads 1,200 std m³ with 13,109.69 kWh billed, or 12,768.00 kWh blank', () => {
    expect(shown({ volumeCorrectionFactor: 1.2, billedGcv: 9400 })).toEqual([1200, 13109.69]);
    expect(shown({ volumeCorrectionFactor: 1.2 })).toEqual([1200, 12768]);
  });
});

describe('a stored record with two readings', () => {
  const record = (activityUnit: string, parameters: unknown) => ({ category: 'Natural Gas', activityValue: 1000, activityUnit, parameters });
  const shapes = [
    ['sm3_billed_gcv', record('standard_cubic_metres', { billedGcvKcalPerSm3: 9400 }), /9[.,]400/],
    ['sm3_ncv', record('standard_cubic_metres', { ncvKcalPerSm3: 8400 }), /8[.,]400/],
    ['m3_ncv', record('cubic_metres', { ncvKcalPerSm3: 8300, volumeCorrectionFactor: 1.2 }), /8[.,]300/],
  ] as const;

  it.each(shapes)('%s is asked for under v3.1 alone, with its stored values named', (shape, stored, named) => {
    const entry = gasEntryToConfirm(stored, 'v3.1')!;
    expect(entry).toMatchObject({ shape, value: 1000 });
    expect(gasEntryToConfirm(stored, 'v2.1')).toBeNull();
    expect(gasEntryToConfirm(stored, null)).toBeNull();
    for (const locale of LOCALES) {
      const html = render(locale, createElement(GasConfirmation, { entry, chosen: false }));
      expect(html).toMatch(/1[.,]000/);
      expect(html).toMatch(named);
      expect(html).toContain(gasCopy(locale).confirm.choose.split("'")[0]);
      expect(render(locale, createElement(GasConfirmation, { entry, chosen: true }))).toContain(gasCopy(locale).confirm.chosen);
    }
  });

  it('asks the same of a value typed in the former form, and names it as typed', () => {
    const typed = (unit: string, over: Partial<GasInputs>, refused: (keyof GasInputs)[] = [], value: number | null = 1000) =>
      gasTypedToConfirm({ value, unit, inputs: inputs(over), refused: refusedOf(...refused) });
    expect(typed('standard_cubic_metres', { billedGcv: 9400 })).toMatchObject({ shape: 'sm3_billed_gcv', typed: true, value: 1000, billedGcv: 9400 });
    expect(typed('standard_cubic_metres', { ncv: 8400 })).toMatchObject({ shape: 'sm3_ncv', ncv: 8400 });
    expect(typed('cubic_metres', { ncv: 8400, volumeCorrectionFactor: 1.2 })).toMatchObject({ shape: 'm3_ncv', volumeCorrectionFactor: 1.2 });
    // A text the field refused is typed all the same.
    expect(typed('standard_cubic_metres', {}, ['billedGcv'], null)).toMatchObject({ shape: 'sm3_billed_gcv', value: null, billedGcv: null });
    // The number read before its last keys is not what was typed.
    expect(typed('standard_cubic_metres', { billedGcv: 94 }, ['billedGcv'])).toMatchObject({ shape: 'sm3_billed_gcv', billedGcv: null });
    for (const entry of [
      typed('standard_cubic_metres', {}), typed('standard_cubic_metres', { ncv: 8250 }), typed('cubic_metres', { billedGcv: 9400, volumeCorrectionFactor: 1.2 }),
      typed('kWh', { billedGcv: 9400 }), typed('standard_cubic_metres', { volumeCorrectionFactor: 1.2 }, ['volumeCorrectionFactor']),
    ]) expect(entry).toBeNull();
    const entry = typed('standard_cubic_metres', { billedGcv: 9400 }, [], null)!;
    for (const locale of LOCALES) {
      const [asked, answered] = [false, true].map((chosen) => render(locale, createElement(GasConfirmation, { entry, chosen })));
      expect(asked).toContain(gasCopy(locale).confirmTyped.title);
      expect(asked).toMatch(/: — Sm³.*9[.,]400/);
      expect(asked).toContain(gasCopy(locale).confirmTyped.choose);
      expect(answered).toContain(gasCopy(locale).confirmTyped.chosen);
    }
  });

  it('asks nothing of a record with one reading, or of another category', () => {
    for (const stored of [
      record('cubic_metres', { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 }), record('standard_cubic_metres', null),
      record('standard_cubic_metres', { ncvKcalPerSm3: 8250 }), record('corrected_cubic_metres', { billedGcvKcalPerSm3: 9400 }),
      record('kWh', { cvBasis: 'gross' }), { ...shapes[0][1], category: 'Fugitive Gas' }, null,
    ]) expect(gasEntryToConfirm(stored, 'v3.1')).toBeNull();
  });
});

describe('a gross bill under specification v3.1', () => {
  it('derives its net figure by 10.64, not by the release\'s gross value', () => {
    const derived = derivedNetQuantity(12000, ROWS, 10.64)!;
    expect(derived.ratio).toBeCloseTo((8250 * 4.184) / 3600 / 10.64, 12);
    expect(derived.ratio).not.toBeCloseTo(8250 / 9155, 6);
    expect(derived.gcv).toBeNull();
    expect(derivedNetQuantity(1, [ROWS[1]], 10.64)).toBeNull();
    for (const locale of LOCALES) {
      const html = render(locale, createElement(CalorificBasisChoice, { basis: 'gross', quantity: 12000, unit: 'kWh', reference: READY, issue: null, onChange: () => {} }));
      expect(html).toContain(locale === 'tr' ? '÷ 10,64 kWh/Sm³' : '÷ 10.64 kWh/Sm³');
      expect(html).toContain(locale === 'tr' ? '0,901159' : '0.901159');
    }
  });
});

describe('the conversion note under specification v3.1', () => {
  const release = READY.status === 'ready' ? READY.data.release! : null;
  const snapshot = (gcvOrigin: 'user' | 'default', ncvOrigin: 'default' | 'derived' = 'default') => ({
    snapshotSchema: 3, factorId: 'display-factor', tCo2e: 2.4, category: 'Natural Gas', inputUnit: 'cubic_metres', normalizedUnit: 'kWh', conversionFactor: 11.8, factorRelease: release,
    conversion: { fromUnit: 'standard_cubic_metres', toUnit: 'kWh', multiplier: 9.588333, calorificBasis: 'net', referenceConditions: null, basis: 'x', release },
    parameters: [
      { name: 'billedGcvKcalPerSm3', value: 9400, origin: gcvOrigin }, { name: 'ncvKcalPerSm3', value: 8250, origin: ncvOrigin },
      { name: 'volumeCorrectionFactor', value: 1.2, origin: 'user' },
    ],
  }) as unknown as CalculationResultV3;

  it.each(LOCALES)('%s names the gross value and its source, so the multiplier adds up', (locale) => {
    const t = createTranslator({ locale, messages: MESSAGES[locale].dataEntry });
    const value = locale === 'tr' ? '9.400' : '9,400';
    const origin = MESSAGES[locale].dataEntry.conversionNote.ncvOrigin;
    expect(conversionNote(snapshot('user'), false, locale, t)).toContain(`${value} kcal/Sm³ (${origin.user})`);
    expect(conversionNote(snapshot('default'), false, locale, t)).toContain(`${value} kcal/Sm³ (${origin.default})`);
    // The former rule's NCV is derived from it and says so already.
    expect(conversionNote(snapshot('user', 'derived'), false, locale, t)).not.toContain(value);
    expect(grossKwhPerSm3Of(snapshot('user'))).toBeNull();
  });
});

describe('holdsMeterReading', () => {
  it('counts every index and reading date held, zero included, never a value the invoice prices', () => {
    for (const held of [{ indexFirst: 0 }, { indexLast: 5 }, { readingDateFirst: '2026-01-01' }, { readingDateLast: '2026-03-31' }] as const) {
      expect(holdsMeterReading(inputs(held)), JSON.stringify(held)).toBe(true);
    }
    expect(holdsMeterReading(inputs({ billedGcv: 9400, volumeCorrectionFactor: 1.2, cvBasis: 'net' }))).toBe(false);
  });

  it('loses what the saved record cannot hold: indexes in another unit, every reading outside Türkiye', () => {
    const held = inputs({ indexFirst: 0, indexLast: 100, readingDateLast: '2026-03-31', volumeCorrectionFactor: 1.2 });
    expect(gasInputsAfterSave(held, 'cubic_metres', true)).toBe(held);
    for (const unit of ['corrected_cubic_metres', 'standard_cubic_metres', 'kWh', 'MWh']) {
      expect(gasInputsAfterSave(held, unit, true)).toEqual({ ...held, indexFirst: null, indexLast: null });
    }
    for (const unit of ['cubic_metres', 'kWh']) {
      expect(gasInputsAfterSave(held, unit, false)).toEqual({
        ...held, indexFirst: null, indexLast: null, readingDateFirst: null, readingDateLast: null,
      });
    }
    // The v3.1 form saved no net value, and a billed one only where it shows it.
    const former = inputs({ ncv: 8400, billedGcv: 9400 });
    expect(gasInputsAfterSave(former, 'standard_cubic_metres', true)).toMatchObject({ ncv: 8400, billedGcv: 9400 });
    expect(gasInputsAfterSave(former, 'standard_cubic_metres', true, true)).toMatchObject({ ncv: null, billedGcv: null });
    expect(gasInputsAfterSave(former, 'corrected_cubic_metres', true, true)).toMatchObject({ ncv: null, billedGcv: 9400 });
  });

  it('never takes out what was typed after the save was sent, a zero index included', () => {
    const all = { ...FULL, indexFirst: 0 };
    for (const field of ['ncv', 'billedGcv', 'indexFirst', 'indexLast', 'readingDateFirst', 'readingDateLast'] as const) {
      // Abroad, in Sm³ and from the v3.1 form: every field of the list goes, but this one.
      const settled = gasInputsAfterSave(all, 'standard_cubic_metres', false, true, (f) => f === field);
      expect(settled).toEqual({ ...NO_GAS_INPUTS, cvBasis: 'gross', volumeCorrectionFactor: 1.2, [field]: all[field] });
    }
    expect(gasInputsAfterSave(all, 'standard_cubic_metres', false, true, () => true)).toBe(all);
  });
});
