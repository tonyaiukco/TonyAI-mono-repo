/**
 * Bulk upload's field definition (Phase 3, design D9; bug report v5 items 12
 * and 14): per category, the fields a file's columns are mapped to — the
 * category's manual entry fields, with the same required marks, value lists,
 * units and bounds, plus the fields the category's bulk rules add. The API's
 * columns, values and preview steps and the web's upload component read this
 * one declaration; no template defines the fields.
 *
 * Built from the helpers the manual form reads (`MANUAL_FUELS`, `FUEL_USAGES`,
 * `fuelRecordTarget`), so a fuel or usage the form offers is offered here and
 * one it refuses is refused here. Only Mobile Combustion defines one now.
 *
 * No runtime import from `./index`: `index.ts` re-exports this module. The
 * values the form's DTO holds (`ACTIVITY_VALUE_MAX`, the reporting years, the
 * category's unit) are spelled out below; `bulk-fields.spec.ts` pins each to
 * its source.
 */
import type { Category } from './index';
import { BULK_PERIOD_KINDS, suggestBulkColumn, type BulkHeaderColumn, type BulkPeriodKind } from './bulk-reading';
import { FUEL_USAGES, MANUAL_FUELS, fuelRecordTarget, type FuelRecordTarget, type FuelUsage, type ManualFuel } from './fuel';
import { RECORD_INVOICE_NO_MAX_LENGTH } from './record-references';

// ── The declaration ─────────────────────────────────────────────────────────

/**
 * `required`: a row without it is skipped as a missing field. `optional`: used
 * when mapped (a record or invoice number keys the repeat rule). `automatic`:
 * worked out by the category's rules, never a column, changeable in the preview.
 */
export const BULK_FIELD_KINDS = ['required', 'optional', 'automatic'] as const;
export type BulkFieldKind = (typeof BULK_FIELD_KINDS)[number];

/**
 * `entity`: a company or location of the register, matched by
 * `foldCompanyName`. `text`: a code kept as written. `number`: read by the
 * column's number format. `period`: a date column, or a month or year for
 * the file. `enum`: one of `allowedValues`.
 */
export const BULK_FIELD_TYPES = ['entity', 'text', 'number', 'period', 'enum'] as const;
export type BulkFieldType = (typeof BULK_FIELD_TYPES)[number];

export interface BulkFieldDefinition<K extends string = string> {
  key: K;
  kind: BulkFieldKind;
  type: BulkFieldType;
  /** An `enum` field's values (storage tokens), in the order offered; null for any other type. */
  allowedValues: readonly string[] | null;
  /** A `number` field's unit (a `CATEGORY_UNITS` token); null otherwise. */
  unit: string | null;
  /** A `number` field's inclusive bounds, the manual form's; null otherwise. */
  min: number | null;
  max: number | null;
  /** A `text` field's longest stored value, when the manual form bounds it; null otherwise. */
  maxLength: number | null;
  /** The header names a column is suggested on, in priority order (exact folded equality only). Extendable. */
  knownHeaders: readonly string[];
  /** Whether one value may stand for every row when the file has no column for the field. */
  fileValue: boolean;
  /** A `period` field's file-level cadences; empty for any other type. */
  periodKinds: readonly BulkPeriodKind[];
}

export interface BulkCategoryDefinition<K extends string = string> {
  category: Category;
  /** The unit every row's quantity is in. */
  unit: string;
  fields: readonly BulkFieldDefinition<K>[];
}

/**
 * The known headers every category's common fields start from (bug report v5
 * item 12, known headers), in priority order. A category's rules may add
 * names for its own fields.
 */
export const BULK_COMMON_KNOWN_HEADERS = Object.freeze({
  entity: Object.freeze(['Şirket', 'Firma', 'Filo', 'Müşteri Adı', 'Unvan', 'Konum', 'Şube'] as const),
  date: Object.freeze(['Tarih', 'İşlem Tarihi', 'Satış Tarihi'] as const),
  quantity: Object.freeze(['Miktar', 'Miktar (LT)', 'Litre', 'Lt'] as const),
  recordNo: Object.freeze(['Satış ID', 'Evrak No', 'Fiş No', 'İşlem No'] as const),
  invoiceNo: Object.freeze(['Fatura No', 'Fatura Numarası'] as const),
});

/** `ACTIVITY_VALUE_MAX`, spelled out (a spec pins it): the create DTO's `@Max`; its `@Min` is 0. */
const ACTIVITY_VALUE_BOUND = 1e12;

const field = <K extends string>(
  key: K,
  kind: BulkFieldKind,
  type: BulkFieldType,
  rest: Partial<Omit<BulkFieldDefinition<K>, 'key' | 'kind' | 'type'>> = {},
): BulkFieldDefinition<K> =>
  Object.freeze({
    key,
    kind,
    type,
    allowedValues: rest.allowedValues ? Object.freeze([...rest.allowedValues]) : null,
    unit: rest.unit ?? null,
    min: rest.min ?? null,
    max: rest.max ?? null,
    maxLength: rest.maxLength ?? null,
    knownHeaders: Object.freeze([...(rest.knownHeaders ?? [])]),
    fileValue: rest.fileValue ?? false,
    periodKinds: Object.freeze([...(rest.periodKinds ?? [])]),
  });

// ── Mobile Combustion ───────────────────────────────────────────────────────

/** The unit a mobile combustion file's quantity is in (item 14: "Miktar (litre)"). */
export const MOBILE_COMBUSTION_BULK_UNIT = 'litres';

/**
 * The record a fuel and usage of a mobile combustion row become: the manual
 * form's pair (`fuelRecordTarget`), when it is a Mobile Combustion record
 * priced in litres. Null otherwise — LPG off-road (not priced), marine gas oil
 * (a mass), a stationary usage (the `Fuel` category): the row is not valid
 * for the category.
 */
export function mobileCombustionBulkTarget(fuel: ManualFuel, usage: FuelUsage): FuelRecordTarget | null {
  const target = fuelRecordTarget(fuel, usage);
  return target !== null && target.category === 'Mobile Combustion' && target.units.includes(MOBILE_COMBUSTION_BULK_UNIT)
    ? target
    : null;
}

/** The usages a mobile combustion row may take: those some fuel's Mobile Combustion litres pair has, in `FUEL_USAGES`' order. */
export const MOBILE_COMBUSTION_BULK_USAGES: readonly FuelUsage[] = Object.freeze(
  FUEL_USAGES.filter((usage) => MANUAL_FUELS.some((fuel) => mobileCombustionBulkTarget(fuel, usage) !== null)),
);

/** The fuels a mobile combustion row may name: those with a Mobile Combustion litres pair, in `MANUAL_FUELS`' order. */
export const MOBILE_COMBUSTION_BULK_FUELS: readonly ManualFuel[] = Object.freeze(
  MANUAL_FUELS.filter((fuel) => FUEL_USAGES.some((usage) => mobileCombustionBulkTarget(fuel, usage) !== null)),
);

export const MOBILE_COMBUSTION_BULK_FIELD_KEYS = [
  'entity',
  'plate',
  'fuel',
  'quantity',
  'period',
  'usage',
  'recordNo',
  'invoiceNo',
] as const;
export type MobileCombustionBulkFieldKey = (typeof MOBILE_COMBUSTION_BULK_FIELD_KEYS)[number];

/** Item 14's added known headers for the plate and the fuel type. */
export const MOBILE_COMBUSTION_KNOWN_HEADERS = Object.freeze({
  plate: Object.freeze(['Plaka', 'Araç Plakası', 'Plaka No'] as const),
  fuel: Object.freeze(['Yakıt', 'Yakıt Türü', 'Yakıt Cinsi', 'Ürün', 'Tip'] as const),
});

/**
 * Mobile Combustion's bulk fields (item 14): company or unit, plate or unit
 * number, fuel type, quantity in litres and period are required; usage is
 * worked out (a road plate is on-road, a unit number's usage is asked once);
 * the record and invoice numbers are optional and key the repeat rule.
 */
export const MOBILE_COMBUSTION_BULK_DEFINITION: BulkCategoryDefinition<MobileCombustionBulkFieldKey> = Object.freeze({
  category: 'Mobile Combustion',
  unit: MOBILE_COMBUSTION_BULK_UNIT,
  fields: Object.freeze([
    field('entity', 'required', 'entity', { knownHeaders: BULK_COMMON_KNOWN_HEADERS.entity, fileValue: true }),
    // A machine, tank, depot or generator without a plate takes a unit number;
    // a file with no plate column takes one unit number for the whole file.
    field('plate', 'required', 'text', { knownHeaders: MOBILE_COMBUSTION_KNOWN_HEADERS.plate, fileValue: true }),
    field('fuel', 'required', 'enum', {
      allowedValues: MOBILE_COMBUSTION_BULK_FUELS,
      knownHeaders: MOBILE_COMBUSTION_KNOWN_HEADERS.fuel,
      fileValue: true,
    }),
    field('quantity', 'required', 'number', {
      unit: MOBILE_COMBUSTION_BULK_UNIT,
      min: 0,
      max: ACTIVITY_VALUE_BOUND,
      knownHeaders: BULK_COMMON_KNOWN_HEADERS.quantity,
    }),
    field('period', 'required', 'period', {
      knownHeaders: BULK_COMMON_KNOWN_HEADERS.date,
      fileValue: true,
      periodKinds: BULK_PERIOD_KINDS,
    }),
    field('usage', 'automatic', 'enum', { allowedValues: MOBILE_COMBUSTION_BULK_USAGES }),
    field('recordNo', 'optional', 'text', { knownHeaders: BULK_COMMON_KNOWN_HEADERS.recordNo }),
    field('invoiceNo', 'optional', 'text', {
      knownHeaders: BULK_COMMON_KNOWN_HEADERS.invoiceNo,
      maxLength: RECORD_INVOICE_NO_MAX_LENGTH,
    }),
  ]),
});

// ── Lookups ─────────────────────────────────────────────────────────────────

/** The categories that open bulk upload, with their definition. Only Mobile Combustion in this phase. */
export const BULK_CATEGORY_DEFINITIONS: Readonly<Partial<Record<Category, BulkCategoryDefinition>>> = Object.freeze({
  'Mobile Combustion': MOBILE_COMBUSTION_BULK_DEFINITION,
});

/** A category's bulk definition, or null when it does not open bulk upload (an own key only). */
export function bulkDefinitionFor(category: string): BulkCategoryDefinition | null {
  return Object.prototype.hasOwnProperty.call(BULK_CATEGORY_DEFINITIONS, category)
    ? BULK_CATEGORY_DEFINITIONS[category as Category] ?? null
    : null;
}

/** Whether a category's data entry page offers the bulk upload box. */
export function opensBulkUpload(category: string): boolean {
  return bulkDefinitionFor(category) !== null;
}

/** One field of a definition by key, or null. */
export function bulkField<K extends string>(definition: BulkCategoryDefinition<K>, key: string): BulkFieldDefinition<K> | null {
  return definition.fields.find((f) => f.key === key) ?? null;
}

/**
 * The column suggested for each field with known headers: only on an exact
 * folded header, in the field's priority order, never an empty column, and
 * never one column for two fields. A field with no suggestion is null; an
 * automatic field takes no column and is absent.
 */
export function suggestBulkColumns<K extends string>(
  definition: BulkCategoryDefinition<K>,
  columns: readonly BulkHeaderColumn[],
): Partial<Record<K, number | null>> {
  const taken = new Set<number>();
  const suggested: Partial<Record<K, number | null>> = {};
  for (const f of definition.fields) {
    if (f.kind === 'automatic') continue;
    const column = suggestBulkColumn(f.knownHeaders, columns, taken);
    if (column !== null) taken.add(column);
    suggested[f.key] = column;
  }
  return suggested;
}

/**
 * Why a number the manual form would refuse is refused: below the field's
 * minimum or above its maximum (the create DTO's `@Min(0)` and
 * `activity_value_too_large`). Null when the form takes it.
 */
export function bulkNumberIssue(f: Pick<BulkFieldDefinition, 'min' | 'max'>, value: number): 'below_min' | 'above_max' | 'invalid_number' | null {
  if (!Number.isFinite(value)) return 'invalid_number';
  if (f.min !== null && value < f.min) return 'below_min';
  if (f.max !== null && value > f.max) return 'above_max';
  return null;
}
