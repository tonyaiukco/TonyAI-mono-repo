import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/messages';
import type { CalculationResultV3, EquipmentType } from '@/lib/types';
import { equipmentParameters, linesFromRecord, newEquipmentLine, newLineUnit, withLineUnit } from '@/lib/record-inputs-view';
import { EquipmentMassTrace } from './equipment-mass-trace';

describe.each([
  ['Fire Suppression', 'fire_extinguisher'],
  ['Refrigerants', 'chiller'],
] as const)('%s original masses', (category, equipmentType: EquipmentType) => {
  it.each(['capacity', 'refill'] as const)('retains the entered %s independently of the other field', field => {
    const start = { ...newEquipmentLine('line', newLineUnit(category)), equipmentType, capacity: 3, refill: 2 };
    const unit = `${field}Unit` as const;
    const grams = { ...start, [unit]: 'g' as const, [field]: 850 };
    const kilograms = { ...start, [unit]: 'kg' as const, [field]: 0.85 };
    const entered = equipmentParameters([grams]).equipment[0]!;
    expect(entered[`${field}Kg`]).toBe(equipmentParameters([kilograms]).equipment[0]![`${field}Kg`]);
    expect(linesFromRecord({ equipment: [entered] }, () => 'line')[0]).toMatchObject(grams);
    const other = field === 'capacity' ? 'refill' : 'capacity';
    expect(withLineUnit(grams, field, 'kg')).toMatchObject({ [field]: null, [other]: start[other] });
    const legacyField = { ...entered };
    delete legacyField[`${field}Entered`];
    expect(linesFromRecord({ equipment: [legacyField] }, () => 'line')[0]).toMatchObject({
      [unit]: 'kg', [field]: 0.85, [other]: start[other], [`${other}Unit`]: start[`${other}Unit`],
    });
    for (const locale of ['en', 'tr'] as const) {
      const snapshot = { snapshotSchema: 3, factorId: 'factor', tCo2e: 1, refrigerantTerms: [entered] } as unknown as CalculationResultV3;
      const html = renderToStaticMarkup(<IntlProvider locale={locale} messages={MESSAGES[locale]}><EquipmentMassTrace calculation={snapshot} /></IntlProvider>);
      expect(html).toContain(locale === 'en' ? '850 g = 0.85 kg' : '850 g = 0,85 kg');
    }
  });
});
