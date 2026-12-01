import { describe, expect, it } from 'vitest';
import {
  BULK_COMMON_KNOWN_HEADERS,
  MOBILE_COMBUSTION_BULK_DEFINITION,
  MOBILE_COMBUSTION_BULK_FUELS,
  MOBILE_COMBUSTION_BULK_USAGES,
  MOBILE_COMBUSTION_BULK_UNIT,
  bulkDefinitionFor,
  bulkField,
  bulkNumberIssue,
  mobileCombustionBulkTarget,
  opensBulkUpload,
  suggestBulkColumns,
} from './bulk-fields';
import { BULK_PERIOD_KINDS, foldBulkHeader } from './bulk-reading';
import {
  ACTIVITY_VALUE_MAX,
  CATEGORIES,
  CATEGORY_UNITS,
  FUEL_MARINE_USAGE,
  FUEL_USAGES,
  MANUAL_FUELS,
  RECORD_INVOICE_NO_MAX_LENGTH,
  REPORTING_PERIODS,
  fuelRecordTarget,
  inventoryReportingPeriodsFor,
  isRecordActivityTypeAllowed,
  offeredActivityTypes,
  unitsForRecord,
  type FuelUsage,
} from './index';

const definition = MOBILE_COMBUSTION_BULK_DEFINITION;
const fieldOf = (key: string) => bulkField(definition, key)!;

/**
 * Whether the manual form's create path takes a Mobile Combustion record of
 * this fuel and usage in litres, for a company on the Türkiye rules: the pair
 * maps to a Mobile Combustion activity type (`fuelRecordTarget`, D6), the
 * record may name it (`isRecordActivityTypeAllowed`), Data Entry offers it
 * (`offeredActivityTypes`), and litres is a unit it is offered in
 * (`unitsForRecord`, `CATEGORY_UNITS`).
 */
function manualFormTakes(fuel: (typeof MANUAL_FUELS)[number], usage: string): boolean {
  const target = fuelRecordTarget(fuel, usage as FuelUsage);
  if (target === null || target.category !== 'Mobile Combustion') return false;
  const at = target.activityType;
  return (
    isRecordActivityTypeAllowed('Mobile Combustion', at) &&
    offeredActivityTypes('Mobile Combustion', 'TR').some((t) => t.value === at) &&
    unitsForRecord('Mobile Combustion', 'TR', at).some((u) => u.value === 'litres') &&
    (CATEGORY_UNITS['Mobile Combustion'] ?? []).includes('litres')
  );
}

describe('the Mobile Combustion bulk definition agrees with the manual form (task 8.1)', () => {
  it('takes exactly the fuel and usage pairs the form takes in litres, for every fuel and usage', () => {
    let checked = 0;
    for (const fuel of MANUAL_FUELS) {
      for (const usage of [...FUEL_USAGES, FUEL_MARINE_USAGE]) {
        const bulkTakes =
          (fieldOf('fuel').allowedValues ?? []).includes(fuel) &&
          (fieldOf('usage').allowedValues ?? []).includes(usage) &&
          mobileCombustionBulkTarget(fuel, usage as FuelUsage) !== null;
        expect(bulkTakes, `${fuel} × ${usage}`).toBe(manualFormTakes(fuel, usage));
        checked += 1;
      }
    }
    expect(checked).toBe(MANUAL_FUELS.length * (FUEL_USAGES.length + 1));
  });

  it('records each pair as the form does: the same category, activity type and unit', () => {
    for (const fuel of MOBILE_COMBUSTION_BULK_FUELS) {
      for (const usage of MOBILE_COMBUSTION_BULK_USAGES) {
        const target = mobileCombustionBulkTarget(fuel, usage);
        expect(target, `${fuel} × ${usage}`).toBe(fuelRecordTarget(fuel, usage)?.category === 'Mobile Combustion' ? fuelRecordTarget(fuel, usage) : null);
      }
    }
    expect(mobileCombustionBulkTarget('diesel', 'on_road')?.activityType).toBe('on_road_diesel');
    expect(mobileCombustionBulkTarget('lpg', 'on_road')?.activityType).toBe('on_road_lpg');
    // Not offered by the form: LPG off-road (not priced), a stationary usage (the Fuel category).
    expect(mobileCombustionBulkTarget('lpg', 'off_road')).toBeNull();
    expect(mobileCombustionBulkTarget('diesel', 'stationary')).toBeNull();
  });

  it('offers the form’s fuels and usages in litres, and nothing else', () => {
    expect(MOBILE_COMBUSTION_BULK_FUELS).toEqual(['diesel', 'petrol', 'lpg']);
    expect(MOBILE_COMBUSTION_BULK_USAGES).toEqual(['on_road', 'off_road']);
    expect(fieldOf('fuel').allowedValues).toEqual(MOBILE_COMBUSTION_BULK_FUELS);
    expect(fieldOf('usage').allowedValues).toEqual(MOBILE_COMBUSTION_BULK_USAGES);
  });

  it('pins the quantity to the create DTO: litres, at least 0, at most ACTIVITY_VALUE_MAX', () => {
    const quantity = fieldOf('quantity');
    expect(definition.unit).toBe(MOBILE_COMBUSTION_BULK_UNIT);
    expect(quantity.unit).toBe('litres');
    expect(CATEGORY_UNITS['Mobile Combustion']).toContain(quantity.unit);
    expect(quantity.min).toBe(0);
    expect(quantity.max).toBe(ACTIVITY_VALUE_MAX);
    expect(bulkNumberIssue(quantity, 0)).toBeNull();
    expect(bulkNumberIssue(quantity, ACTIVITY_VALUE_MAX)).toBeNull();
    expect(bulkNumberIssue(quantity, -0.01)).toBe('below_min');
    expect(bulkNumberIssue(quantity, ACTIVITY_VALUE_MAX + 1)).toBe('above_max');
    expect(bulkNumberIssue(quantity, Number.NaN)).toBe('invalid_number');
  });

  it('pins the period cadences and the invoice number bound to the form', () => {
    const period = fieldOf('period');
    expect(period.periodKinds).toEqual(BULK_PERIOD_KINDS);
    for (const kind of period.periodKinds) {
      expect(REPORTING_PERIODS).toContain(kind);
      expect(inventoryReportingPeriodsFor('Mobile Combustion')).toContain(kind);
    }
    expect(fieldOf('invoiceNo').maxLength).toBe(RECORD_INVOICE_NO_MAX_LENGTH);
  });
});

describe('the Mobile Combustion fields (item 14)', () => {
  it('has five required fields, an automatic usage and two optional numbers', () => {
    expect(definition.category).toBe('Mobile Combustion');
    expect(definition.fields.map((f) => [f.key, f.kind, f.type])).toEqual([
      ['entity', 'required', 'entity'],
      ['plate', 'required', 'text'],
      ['fuel', 'required', 'enum'],
      ['quantity', 'required', 'number'],
      ['period', 'required', 'period'],
      ['usage', 'automatic', 'enum'],
      ['recordNo', 'optional', 'text'],
      ['invoiceNo', 'optional', 'text'],
    ]);
  });

  it('lets a file give one value for the entity, plate, fuel and period, never for a quantity or usage', () => {
    const fileValued = definition.fields.filter((f) => f.fileValue).map((f) => f.key);
    expect(fileValued).toEqual(['entity', 'plate', 'fuel', 'period']);
  });

  it('carries the bug report’s known headers in priority order', () => {
    expect(fieldOf('entity').knownHeaders).toEqual(['Şirket', 'Firma', 'Filo', 'Müşteri Adı', 'Unvan', 'Konum', 'Şube']);
    expect(fieldOf('period').knownHeaders).toEqual(['Tarih', 'İşlem Tarihi', 'Satış Tarihi']);
    expect(fieldOf('quantity').knownHeaders).toEqual(['Miktar', 'Miktar (LT)', 'Litre', 'Lt']);
    expect(fieldOf('recordNo').knownHeaders).toEqual(['Satış ID', 'Evrak No', 'Fiş No', 'İşlem No']);
    expect(fieldOf('invoiceNo').knownHeaders).toEqual(['Fatura No', 'Fatura Numarası']);
    expect(fieldOf('plate').knownHeaders).toEqual(['Plaka', 'Araç Plakası', 'Plaka No']);
    expect(fieldOf('fuel').knownHeaders).toEqual(['Yakıt', 'Yakıt Türü', 'Yakıt Cinsi', 'Ürün', 'Tip']);
    expect(fieldOf('usage').knownHeaders).toEqual([]);
    expect(fieldOf('entity').knownHeaders).toEqual(BULK_COMMON_KNOWN_HEADERS.entity);
  });

  it('never gives one folded header to two fields', () => {
    const owners = new Map<string, string>();
    for (const f of definition.fields) {
      for (const header of f.knownHeaders) {
        const folded = foldBulkHeader(header);
        expect(owners.get(folded), `${header} in ${f.key} and ${owners.get(folded)}`).toBeUndefined();
        owners.set(folded, f.key);
      }
    }
  });

  it('is frozen', () => {
    expect(Object.isFrozen(definition)).toBe(true);
    expect(Object.isFrozen(definition.fields)).toBe(true);
    expect(definition.fields.every((f) => Object.isFrozen(f) && Object.isFrozen(f.knownHeaders))).toBe(true);
  });
});

describe('which categories open bulk upload', () => {
  it('opens Mobile Combustion only (T9: no box on Electricity)', () => {
    expect(CATEGORIES.filter(opensBulkUpload)).toEqual(['Mobile Combustion']);
    expect(bulkDefinitionFor('Mobile Combustion')).toBe(definition);
    expect(bulkDefinitionFor('Electricity')).toBeNull();
    for (const inherited of ['constructor', '__proto__', 'toString']) expect(bulkDefinitionFor(inherited)).toBeNull();
  });
});

describe('column suggestions (item 12, item 16)', () => {
  const columns = (headers: readonly string[], empty: readonly string[] = []) =>
    headers.map((header, index) => ({ index, header, empty: empty.includes(header) }));

  it('T1 Petrol Ofisi SatisListesi: 57 columns, six suggested, the rest ignored', () => {
    const named = ['Filo', 'Plaka', 'Tip', 'Miktar', 'Tarih', 'Satış ID'];
    const headers = [...named, ...Array.from({ length: 51 }, (_, i) => `Sütun ${i + 1}`)];
    // In a file's own order: the six spread among the others.
    const shuffled = [...headers].sort((a, b) => (a < b ? 1 : -1));
    const cols = columns(shuffled);
    const at = (header: string) => shuffled.indexOf(header);
    expect(suggestBulkColumns(definition, cols)).toEqual({
      entity: at('Filo'),
      plate: at('Plaka'),
      fuel: at('Tip'),
      quantity: at('Miktar'),
      period: at('Tarih'),
      recordNo: at('Satış ID'),
      invoiceNo: null,
    });
  });

  it('T2 Shell: Müşteri Adı, Plaka, Ürün, Miktar (LT), İşlem Tarihi', () => {
    const headers = ['Kart No', 'Müşteri Adı', 'Plaka', 'İşlem Tarihi', 'Ürün', 'Miktar (LT)', 'Tutar'];
    expect(suggestBulkColumns(definition, columns(headers))).toEqual({
      entity: 1,
      plate: 2,
      fuel: 4,
      quantity: 5,
      period: 3,
      recordNo: null,
      invoiceNo: null,
    });
  });

  it('T4 tanker deliveries: MİKTAR and EVRAK NO in capitals; AÇIKLAMA left for the user', () => {
    const headers = ['TARİH', 'EVRAK NO', 'AÇIKLAMA', 'MİKTAR'];
    const suggested = suggestBulkColumns(definition, columns(headers));
    expect(suggested).toMatchObject({ quantity: 3, recordNo: 1, entity: null, plate: null, fuel: null });
  });

  it('prefers the earlier known name, and never suggests an empty column', () => {
    expect(suggestBulkColumns(definition, columns(['Filo', 'Firma'])).entity).toBe(1);
    expect(suggestBulkColumns(definition, columns(['Filo', 'Firma'], ['Firma'])).entity).toBe(0);
    expect(suggestBulkColumns(definition, columns(['Açıklama'])).entity).toBeNull();
  });
});
