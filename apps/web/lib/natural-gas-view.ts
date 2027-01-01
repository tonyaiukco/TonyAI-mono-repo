import {
  gasConfirmationShape,
  isReadingDate,
  recordParameterShape,
  usesTrCalculationRules,
  type GasConfirmationShape,
  type NaturalGasRecordParameters,
  type NaturalGasRule,
} from "@/lib/types";
import { gasInputsFromRecord, isGasEnergyUnit, type GasInputs, type RefusedGasInputs } from "@/lib/record-inputs-view";

/**
 * Data Entry's Türkiye natural gas form under specification v3.1: which fields
 * a unit shows, what the record sends, how the meter indexes help the quantity
 * and when a stored record must be read against its invoice again. Pure. The
 * former rule keeps its own functions in `record-inputs-view`.
 */

/** Whether a record is Türkiye natural gas, whatever its unit. */
export function isTrNaturalGas(category: string, geographyCode: string | null): boolean {
  return recordParameterShape(category) === "natural_gas" && geographyCode !== null && usesTrCalculationRules(geographyCode);
}

/** The units whose names under the rule differ from the shared unit list's, which gas network leakage keeps. */
export function isGasUnitWording(unit: string): unit is "cubic_metres" | "corrected_cubic_metres" | "standard_cubic_metres" {
  return unit === "cubic_metres" || unit === "corrected_cubic_metres" || unit === "standard_cubic_metres";
}

/** The number fields a unit shows, in the form's order. */
export type GasNumberField = "indexFirst" | "indexLast" | "volumeCorrectionFactor" | "billedGcv";

const FIELDS: Readonly<Record<string, readonly GasNumberField[]>> = Object.freeze({
  cubic_metres: ["indexFirst", "indexLast", "volumeCorrectionFactor", "billedGcv"],
  corrected_cubic_metres: ["billedGcv"],
});

export function gasFieldsOf(unit: string): readonly GasNumberField[] {
  return FIELDS[unit] ?? [];
}

const PARAMETER_OF = {
  indexFirst: "meterIndexFirst",
  indexLast: "meterIndexLast",
  volumeCorrectionFactor: "volumeCorrectionFactor",
  billedGcv: "billedGcvKcalPerSm3",
} as const satisfies Record<GasNumberField, keyof NaturalGasRecordParameters>;

const orNull = (parameters: NaturalGasRecordParameters) => (Object.keys(parameters).length > 0 ? parameters : null);

/** What the figure rests on: the shown fields the engine prices, never an index or a date. */
export function gasPricedParameters(inputs: GasInputs, unit: string): NaturalGasRecordParameters | null {
  if (isGasEnergyUnit(unit)) return inputs.cvBasis !== null ? { cvBasis: inputs.cvBasis } : null;
  const parameters: NaturalGasRecordParameters = {};
  for (const field of ["volumeCorrectionFactor", "billedGcv"] as const) {
    const value = inputs[field];
    if (gasFieldsOf(unit).includes(field) && value !== null) parameters[PARAMETER_OF[field]] = value;
  }
  return orNull(parameters);
}

/**
 * What a record sends: the shown fields that hold a value and the reading
 * dates. A field of another unit is never sent, nor is a net calorific value,
 * which the rule fixes.
 */
export function gasRecordParameters(inputs: GasInputs, unit: string): NaturalGasRecordParameters | null {
  const parameters: NaturalGasRecordParameters = { ...gasPricedParameters(inputs, unit) };
  for (const field of ["indexFirst", "indexLast"] as const) {
    const value = inputs[field];
    if (gasFieldsOf(unit).includes(field) && value !== null) parameters[PARAMETER_OF[field]] = value;
  }
  if (inputs.readingDateFirst !== null) parameters.readingDateFirst = inputs.readingDateFirst;
  if (inputs.readingDateLast !== null) parameters.readingDateLast = inputs.readingDateLast;
  return orNull(parameters);
}

/** Whether a metered volume still waits for its correction factor. */
export function correctionFactorMissing(inputs: GasInputs, unit: string): boolean {
  return unit === "cubic_metres" && inputs.volumeCorrectionFactor === null;
}

/**
 * Whether a record holds what only the v3.1 form shows: a meter index, a
 * reading date or corrected std m³. The former form would drop them on a save.
 */
export function holdsV31Inputs(inputs: GasInputs, unit: string): boolean {
  return (
    unit === "corrected_cubic_metres" || holdsMeterReading(inputs)
  );
}

/**
 * Whether the form holds what was read from the meter or the invoice: an index
 * or a reading date, shown in the chosen unit or not. Only a site in Türkiye
 * keeps them, and only the author takes them out.
 */
export function holdsMeterReading(inputs: GasInputs): boolean {
  return [inputs.indexFirst, inputs.indexLast, inputs.readingDateFirst, inputs.readingDateLast].some((held) => held !== null);
}

/**
 * The inputs after a save in `unit`, as the record holds them: a unit without
 * meter indexes keeps none, and a site outside Türkiye no reading date either.
 * Saved from the v3.1 form (`v31`), it holds no calorific value that form hides.
 * What was typed after the save was sent (`since`) is none of its business: the
 * unit or the site may have been another one meanwhile, and the field on screen.
 */
export function gasInputsAfterSave(
  held: GasInputs,
  unit: string,
  inTurkiye: boolean,
  v31 = false,
  since: (field: keyof GasInputs) => boolean = () => false,
): GasInputs {
  const shown = gasFieldsOf(unit);
  const gone: (keyof GasInputs)[] = [];
  if (v31) gone.push("ncv");
  if (v31 && !shown.includes("billedGcv")) gone.push("billedGcv");
  if (!inTurkiye || !shown.includes("indexFirst")) gone.push("indexFirst", "indexLast");
  if (!inTurkiye) gone.push("readingDateFirst", "readingDateLast");
  const settled = gone.filter((field) => held[field] !== null && !since(field));
  return settled.length === 0 ? held : { ...held, ...Object.fromEntries(settled.map((field) => [field, null])) };
}

/**
 * Whether saving now would lose what an opened record holds: it needs the v3.1
 * form, and `rule`, as read for this record, is not that one or not read yet.
 */
export function gasInputsAtRisk(rule: NaturalGasRule | null, inputs: GasInputs, unit: string, stored: StoredGasRecord | null): boolean {
  if (rule === "v3.1") return false;
  return holdsV31Inputs(inputs, unit)
    || (stored !== null && holdsV31Inputs(gasInputsFromRecord(stored.category, stored.parameters), stored.activityUnit));
}

// --- Reading dates ------------------------------------------------------------

export type ReadingDateField = "readingDateFirst" | "readingDateLast";
export type ReadingDatesIssue = "incomplete_first" | "incomplete_last" | "invalid_first" | "invalid_last" | "reversed";

/**
 * Why the reading dates cannot be saved, or null: both may be blank. A field in
 * `refused` shows a date that is half typed or not in the calendar, which the
 * browser reports as no value: it is never read as a date taken out.
 */
export function readingDatesIssue(
  { readingDateFirst: first, readingDateLast: last }: GasInputs,
  refused: RefusedGasInputs,
): ReadingDatesIssue | null {
  if (refused.has("readingDateFirst")) return "incomplete_first";
  if (refused.has("readingDateLast")) return "incomplete_last";
  if (first !== null && !isReadingDate(first)) return "invalid_first";
  if (last !== null && !isReadingDate(last)) return "invalid_last";
  return first !== null && last !== null && last < first ? "reversed" : null;
}

/** Whether a stored gas record holds a reading date, which opens the additional context. */
export function hasReadingDate(category: string, parameters: unknown): boolean {
  const { readingDateFirst, readingDateLast } = gasInputsFromRecord(category, parameters);
  return readingDateFirst !== null || readingDateLast !== null;
}

// --- Meter indexes ------------------------------------------------------------

function decimalsOf(value: number): number | null {
  const text = String(value);
  return text.includes("e") ? null : (text.split(".")[1] ?? "").length;
}

/** The last index less the first, at the decimals typed, so 0.3 − 0.1 is 0.2; null without both or when it is negative. */
export function meterDifference({ indexFirst, indexLast }: GasInputs): number | null {
  if (indexFirst === null || indexLast === null || indexLast < indexFirst) return null;
  const [first, last] = [decimalsOf(indexFirst), decimalsOf(indexLast)];
  const difference = indexLast - indexFirst;
  return first === null || last === null ? difference : Number(difference.toFixed(Math.min(100, Math.max(first, last))));
}

/** Whether the last index is below the first: a replaced or rolled-over meter, never an error. */
export function indexesReversed({ indexFirst, indexLast }: GasInputs): boolean {
  return indexFirst !== null && indexLast !== null && indexLast < indexFirst;
}

/**
 * What a change of the indexes does to the quantity: a number to write, null to
 * blank it, undefined to leave it. It fills a blank value and follows the
 * indexes while the value came from them, blanking it once they give no
 * difference; a value typed by hand is never replaced.
 */
export function quantityFromIndexes(inputs: GasInputs, quantity: { blank: boolean; fromIndexes: boolean }): number | null | undefined {
  const difference = meterDifference(inputs);
  if (quantity.fromIndexes) return difference;
  return quantity.blank && difference !== null ? difference : undefined;
}

/** What the line under the quantity says about the indexes, or null for nothing. */
export function indexLine(
  inputs: GasInputs,
  quantity: number | null,
): { kind: "same" | "different"; difference: number } | null {
  const difference = meterDifference(inputs);
  if (difference === null || quantity === null) return null;
  return { kind: difference === quantity ? "same" : "different", difference };
}

// --- A stored record with two readings ----------------------------------------

/** The part of an opened or copied record the check below reads. */
export interface StoredGasRecord {
  category: string;
  activityValue: number;
  activityUnit: string;
  parameters?: unknown;
}

/** A gas record's entry as it was left when another category was chosen in Edit mode. */
export interface GasSetAside {
  value: number | null;
  valueFromMeter: boolean;
  unit: string;
  inputs: GasInputs;
  stored: StoredGasRecord | null;
  unitChosen: boolean;
  former: FormerGasEdit;
  refused: RefusedGasInputs;
  /** The additional context, which a change of category empties. */
  context: Record<string, string | number>;
}

/** A gas entry with two readings, as stored or as typed: what the author is asked to check. */
export interface StoredGasEntry {
  shape: GasConfirmationShape;
  /** Typed in the former form, which stood on screen until the v3.1 rule was read. */
  typed: boolean;
  value: number | null;
  ncv: number | null;
  billedGcv: number | null;
  volumeCorrectionFactor: number | null;
}

/**
 * What was changed in the former form: `edited` while the entry may have two
 * readings under v3.1, the entry itself once its unit is chosen, null for nothing.
 */
export type FormerGasEdit = "edited" | StoredGasEntry | null;

/**
 * The same question about what the form holds now: a calorific value typed in
 * the former form that the v3.1 form has no field for in this unit. A text that
 * could not be read (`refused`) asks too, as its field goes with the others.
 */
export function gasTypedToConfirm(
  entry: { value: number | null; unit: string; inputs: GasInputs; refused: RefusedGasInputs },
): StoredGasEntry | null {
  const { value, unit, inputs, refused } = entry;
  // A refused text stands for no number, whatever was read before its last keys.
  const read = (field: "ncv" | "billedGcv") => (refused.has(field) ? null : inputs[field]);
  const held = (field: "ncv" | "billedGcv") => (refused.has(field) ? NaN : (inputs[field] ?? undefined));
  const shape = gasConfirmationShape(unit, { ncvKcalPerSm3: held("ncv"), billedGcvKcalPerSm3: held("billedGcv") });
  if (shape === null) return null;
  return { shape, typed: true, value, ncv: read("ncv"), billedGcv: read("billedGcv"), volumeCorrectionFactor: inputs.volumeCorrectionFactor };
}

/**
 * The stored values of a record the rule reads in two ways, or null. The form
 * then names them and leaves the unit to the author; it is asked again on every
 * opening until a save settles it.
 */
export function gasEntryToConfirm(
  record: StoredGasRecord | null,
  rule: NaturalGasRule | null,
): StoredGasEntry | null {
  if (record === null || rule !== "v3.1" || recordParameterShape(record.category) !== "natural_gas") return null;
  const shape = gasConfirmationShape(record.activityUnit, (record.parameters ?? null) as NaturalGasRecordParameters | null);
  if (shape === null) return null;
  const { ncv, billedGcv, volumeCorrectionFactor } = gasInputsFromRecord(record.category, record.parameters);
  return { shape, typed: false, value: record.activityValue, ncv, billedGcv, volumeCorrectionFactor };
}
