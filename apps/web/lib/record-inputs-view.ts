import {
  ACTIVITY_VALUE_MAX,
  EQUIPMENT_TYPES_WITH_ALTERNATIVE,
  KWH_PER_KCAL,
  isCvBasis,
  isProvenanceSnapshot,
  isSelfGenerationSource,
  normalizeRecordParameters,
  offeredActivityTypes,
  offeredEquipmentTypes,
  recordParameterShape,
  selfGenerationIssue,
  usesTrCalculationRules,
  type ActivityCalculationSnapshot,
  type CvBasis,
  type ElectricityRecordParameters,
  type EquipmentType,
  type FactorReleaseSnapshot,
  type LeakRateChoice,
  type Locale,
  type NaturalGasRecordParameters,
  type RefrigerantRecordParameters,
  type ReleaseParameterDTO,
  type SelfGenerationSource,
} from "@/lib/types";
import { grossKwhPerSm3Of } from "@/lib/conversion-view";
import { formatNumber, type TypedDecimal } from "@/lib/i18n/number";

/**
 * Data Entry's per-record calculation inputs (LP4-02 PR4, D3): which a record
 * takes, what the form sends, and what keeps it from saving. Pure, so the
 * field rules are specified here and the page only renders them.
 */

/**
 * The inputs a record takes: the TR rules' natural gas chain or capacity
 * method (D11), a TR natural gas bill's calorific basis (ng-kwh-engine), or
 * none.
 */
export type RecordInputMode = "natural_gas" | "natural_gas_energy" | "refrigerant" | null;

/** The units a TR natural gas bill states its energy in (ng-kwh-engine). */
export function isGasEnergyUnit(unit: string): boolean {
  return unit === "kWh" || unit === "MWh";
}

/**
 * Which inputs the form shows. Keyed on geography as the engine is: a TR
 * natural gas record in Sm³ or metered m³ takes the chain (D5), a TR
 * refrigerant record the capacity method (D7); every other record none, since
 * the API refuses parameters there (`parameters_not_applicable`).
 */
export function recordInputMode(category: string, geographyCode: string | null, unit: string): RecordInputMode {
  // The category decides the shape (`recordParameterShape`). Electricity's
  // self-generation block is no mode: it is geography-blind and changes no
  // price, and a mode here means a TR pricing rule to its callers
  // (`self-gen-form`, design 2); the page reads the shape for it.
  const shape = recordParameterShape(category);
  if (geographyCode === null || !usesTrCalculationRules(geographyCode)) return null;
  if (shape === "refrigerant") return "refrigerant";
  if (shape === "natural_gas" && isGasVolumeUnit(unit)) return "natural_gas";
  // A bill's energy: the author states its calorific basis (ng-kwh-form).
  if (shape === "natural_gas" && isGasEnergyUnit(unit)) return "natural_gas_energy";
  return null;
}

// --- Natural gas (D5) ---------------------------------------------------------

/** The natural gas fields as typed: null where a field is empty. */
export interface GasInputs {
  ncv: number | null;
  billedGcv: number | null;
  volumeCorrectionFactor: number | null;
  /** A bill's calorific basis, as chosen or stored on the record (ng-kwh-engine, ng-kwh-form). */
  cvBasis: CvBasis | null;
  /** The meter's indexes and the reading dates (specification v3.1): never priced. */
  indexFirst: number | null;
  indexLast: number | null;
  readingDateFirst: string | null;
  readingDateLast: string | null;
}

/** The gas fields showing a text or date that cannot be read, each with that text; null for a date, whose text the browser keeps. */
export type RefusedGasInputs = ReadonlyMap<keyof GasInputs, TypedDecimal | null>;
/**
 * What a gas field holds. `entered` says that the author worked in it just now,
 * also when the number stays the same; a field says what it holds as it mounts
 * or changes language too, and that is no entry. `typed` is null for a date.
 */
export type GasInputsChange = (next: Partial<GasInputs>, field: keyof GasInputs, refused: boolean, typed: TypedDecimal | null, entered: boolean) => void;

export const NO_GAS_INPUTS: GasInputs = Object.freeze({
  ncv: null,
  billedGcv: null,
  volumeCorrectionFactor: null,
  cvBasis: null,
  indexFirst: null,
  indexLast: null,
  readingDateFirst: null,
  readingDateLast: null,
});

/** A release's reference value (`reference_ncv`, `reference_gcv`), or null when it holds none. */
export function referenceValue(rows: readonly ReleaseParameterDTO[], key: "reference_ncv" | "reference_gcv"): number | null {
  return rows.find((r) => r.key === key && r.equipmentType === null && r.isDefault)?.value ?? null;
}

/**
 * The NCV the user changed, or null. The field opens on the release's default,
 * and a value equal to it is the default, sent as null so the snapshot records
 * its origin as `default` (D5).
 */
export function editedNcv(inputs: GasInputs, referenceNcv: number | null): number | null {
  return inputs.ncv !== null && inputs.ncv !== referenceNcv ? inputs.ncv : null;
}

/** What a natural gas record sends (D3): only what was entered, null when nothing was. */
export function gasParameters(inputs: GasInputs, unit: string, referenceNcv: number | null): NaturalGasRecordParameters | null {
  // A bill sends exactly its basis; with none stored, nothing, and the API
  // answers `parameters_required` naming it (ng-kwh-engine).
  if (isGasEnergyUnit(unit)) return inputs.cvBasis !== null ? { cvBasis: inputs.cvBasis } : null;
  const parameters: NaturalGasRecordParameters = {};
  const ncv = editedNcv(inputs, referenceNcv);
  if (ncv !== null) parameters.ncvKcalPerSm3 = ncv;
  if (inputs.billedGcv !== null) parameters.billedGcvKcalPerSm3 = inputs.billedGcv;
  // Sm³ takes none: the engine refuses one there (`parameters_not_applicable`).
  if (unit === "cubic_metres" && inputs.volumeCorrectionFactor !== null) {
    parameters.volumeCorrectionFactor = inputs.volumeCorrectionFactor;
  }
  return Object.keys(parameters).length > 0 ? parameters : null;
}

export type GasInputsIssue = "volume_correction_required" | "ncv_and_gcv";

/** Why a natural gas record cannot be sent yet, or null. */
export function gasInputsIssue(inputs: GasInputs, unit: string, referenceNcv: number | null): GasInputsIssue | null {
  if (editedNcv(inputs, referenceNcv) !== null && inputs.billedGcv !== null) return "ncv_and_gcv";
  if (unit === "cubic_metres" && inputs.volumeCorrectionFactor === null) return "volume_correction_required";
  return null;
}

/**
 * The basis the form acts on where the basis choice is shown
 * (uat4-quick-fixes, BUG-11): the held one, which is the record's stored basis
 * or the author's pick, and gross when none is held, because a gas bill in
 * Türkiye states its energy on the upper calorific value. Net is never the
 * answer for a basis nobody chose.
 */
export function effectiveGasBasis(held: CvBasis | null): CvBasis {
  return held ?? "gross";
}

/**
 * The gas inputs the form shows, previews and saves: on a bill (kWh or MWh
 * under the TR rules) the held inputs with the effective basis, anywhere else
 * the held inputs untouched. The held state keeps its null, so every place
 * that clears the basis lands on gross without naming a value itself.
 */
export function gasInputsInEffect(inputs: GasInputs, mode: RecordInputMode): GasInputs {
  return mode === "natural_gas_energy" ? { ...inputs, cvBasis: effectiveGasBasis(inputs.cvBasis) } : inputs;
}

/**
 * Why a natural gas bill cannot be sent yet, or null (ng-kwh-form): a bill
 * with no basis is never previewed or saved. The form reads its inputs through
 * `gasInputsInEffect`, which always holds one, so this stays the guard for
 * inputs that did not come through it.
 */
export function gasEnergyIssue(inputs: GasInputs, mode: RecordInputMode): "basis_missing" | null {
  return mode === "natural_gas_energy" && inputs.cvBasis === null ? "basis_missing" : null;
}

/**
 * A gross bill's net quantity, in its own unit, and the ratio that derives it
 * (ng-kwh-form): `reference_ncv / reference_gcv` of the release the bill's
 * factor sits in, the rows its calculation reads. Null when the release cannot
 * give a ratio below 1; no default stands in, the calculation's refusal speaks.
 * Under specification v3.1 the invoice constant (`grossKwhPerSm3`) takes the
 * place of the release's gross value, as the engine prices it.
 */
export function derivedNetQuantity(
  quantity: number,
  rows: readonly ReleaseParameterDTO[],
  grossKwhPerSm3: number | null = null,
): { ratio: number; net: number; ncv: number; gcv: number | null } | null {
  const ncv = referenceValue(rows, "reference_ncv");
  if (grossKwhPerSm3 !== null) {
    if (ncv === null || !(ncv > 0)) return null;
    const ratio = (ncv * KWH_PER_KCAL) / grossKwhPerSm3;
    return ratio < 1 ? { ratio, net: quantity * ratio, ncv, gcv: null } : null;
  }
  const gcv = referenceValue(rows, "reference_gcv");
  if (ncv === null || gcv === null || !(ncv > 0) || !(gcv > 0)) return null;
  const ratio = ncv / gcv;
  if (!(ratio < 1)) return null;
  return { ratio, net: quantity * ratio, ncv, gcv };
}

/** The release and parameters a gross bill's net figure is read from. */
export interface NetSource {
  release: FactorReleaseSnapshot;
  parameters: readonly ReleaseParameterDTO[];
}

/**
 * The release and NCV/GCV a successful preview priced a gross bill on, or null
 * (ng-kwh-form review). The form's own reference read and the preview resolve
 * the factor's release in two requests, so a release sealed between them could
 * leave the net figure shown beside the bill on one edition and the price on
 * another. The figure shown is read from the preview's own rows, the ones the
 * price used; the reference read stands in only until a preview holds them. A
 * net or non-bill preview reads no ratio, so it yields null.
 */
export function previewedNetSource(preview: ActivityCalculationSnapshot | null): NetSource | null {
  if (!isProvenanceSnapshot(preview) || preview.snapshotSchema !== 3) return null;
  const byConstant = grossKwhPerSm3Of(preview) !== null;
  if (referenceValue(preview.parameterRows, "reference_ncv") === null) return null;
  if (!byConstant && referenceValue(preview.parameterRows, "reference_gcv") === null) return null;
  return { release: preview.factorRelease, parameters: preview.parameterRows };
}

/**
 * A stored record's natural gas inputs, for the form; none for a record of
 * another category, whose parameters are another shape (self-gen-model).
 */
export function gasInputsFromRecord(category: string, parameters: unknown): GasInputs {
  if (recordParameterShape(category) !== "natural_gas") return NO_GAS_INPUTS;
  const stored = (parameters ?? {}) as NaturalGasRecordParameters;
  return {
    ncv: stored.ncvKcalPerSm3 ?? null,
    billedGcv: stored.billedGcvKcalPerSm3 ?? null,
    volumeCorrectionFactor: stored.volumeCorrectionFactor ?? null,
    cvBasis: isCvBasis(stored.cvBasis) ? stored.cvBasis : null,
    indexFirst: stored.meterIndexFirst ?? null,
    indexLast: stored.meterIndexLast ?? null,
    readingDateFirst: stored.readingDateFirst ?? null,
    readingDateLast: stored.readingDateLast ?? null,
  };
}

/**
 * A stored Electricity record's self-generation block, as stored, or null for
 * any other record and for a block with nothing in it (self-gen-model). Data
 * Entry reads it into the section's fields (`selfGenerationFormFromRecord`).
 */
export function selfGenerationFromRecord(record: {
  category: string;
  parameters?: unknown;
}): ElectricityRecordParameters | null {
  if (recordParameterShape(record.category) !== "electricity") return null;
  if (normalizeRecordParameters(record.parameters) === null) return null;
  return { ...(record.parameters as ElectricityRecordParameters) };
}

// --- Self-generation (self-gen-form; D5, D6, D8) --------------------------------

/**
 * The self-generation section as typed: no source means no block, and an empty
 * kWh field is null. The topology is not a field: the section records Case A
 * only, and the block it sends says so (design 3).
 */
export interface SelfGenerationForm {
  source: SelfGenerationSource | null;
  generatedKwh: number | null;
  exportedKwh: number | null;
  facilityKwh: number | null;
}

export const EMPTY_SELF_GENERATION_FORM: SelfGenerationForm = Object.freeze({
  source: null,
  generatedKwh: null,
  exportedKwh: null,
  facilityKwh: null,
});

/** The section's fields, keyed as the page tracks a field the user typed and the form could not read. */
export type SelfGenerationField = "generatedKwh" | "exportedKwh" | "facilityKwh";

/** An opened or copied record's block in the section's fields; empty for any other record. */
export function selfGenerationFormFromRecord(record: { category: string; parameters?: unknown }): SelfGenerationForm {
  const block = selfGenerationFromRecord(record);
  if (block === null) return EMPTY_SELF_GENERATION_FORM;
  return {
    source: isSelfGenerationSource(block.selfGenerationSource) ? block.selfGenerationSource : null,
    generatedKwh: block.selfGeneratedKwh ?? null,
    exportedKwh: block.exportedToGridKwh ?? null,
    facilityKwh: block.facilityConsumptionKwh ?? null,
  };
}

/**
 * The block a preview or save sends for the section's fields (design 1): null
 * unless the category is Electricity and a source is chosen; otherwise the
 * fields given, with topology `A`, an empty optional field left out. Every
 * Electricity save sends it, an edit included: what the form shows is what it
 * writes, and the edit's version keeps a stale form from writing it over a
 * newer block (`record_changed`).
 */
export function selfGenerationBlock(category: string, form: SelfGenerationForm): ElectricityRecordParameters | null {
  if (recordParameterShape(category) !== "electricity" || form.source === null) return null;
  const block: ElectricityRecordParameters = {
    generationTopology: "A",
    selfGenerationSource: form.source,
    selfGeneratedKwh: form.generatedKwh,
  };
  if (form.exportedKwh !== null) block.exportedToGridKwh = form.exportedKwh;
  if (form.facilityKwh !== null) block.facilityConsumptionKwh = form.facilityKwh;
  return block;
}

/** The smallest facility consumption the API and the shape CHECK accept. */
const SELF_GENERATION_FACILITY_FLOOR_KWH = 1e-300;

/** Why the section holds the preview and the save, each with its own sentence. */
export type SelfGenerationFormIssue =
  | "unreadable"
  | "generated_missing"
  | "generated_negative"
  | "exported_negative"
  | "exported_above_generated"
  | "facility_not_positive";

/**
 * Why the section's block cannot be sent yet, or null (design 4): first a field
 * the form could not read, a negative generation or export, or a facility
 * consumption of zero or less (the API's own bounds); then the shared block
 * rule, `selfGenerationIssue`, which the engine applies. No source: nothing to
 * hold.
 */
export function selfGenerationFormIssue(
  category: string,
  form: SelfGenerationForm,
  unreadable: boolean,
): SelfGenerationFormIssue | null {
  const block = selfGenerationBlock(category, form);
  if (block === null) return null;
  if (unreadable) return "unreadable";
  if (form.generatedKwh !== null && form.generatedKwh < 0) return "generated_negative";
  if (form.exportedKwh !== null && form.exportedKwh < 0) return "exported_negative";
  // The API's floor (1e-300, the shape CHECK's): below it is no consumption (outside review of 833db34c).
  if (form.facilityKwh !== null && form.facilityKwh < SELF_GENERATION_FACILITY_FLOOR_KWH) return "facility_not_positive";
  const issue = selfGenerationIssue(block);
  if (issue === null) return null;
  // The form sends the topology and the source itself, so the only input the
  // block can miss is the generation.
  return issue.code === "record_parameters_invalid" ? "exported_above_generated" : "generated_missing";
}

/** The fuel record a fuel source needs, as the reminder names it; null for a renewable source. */
export function selfGenerationReminder(source: SelfGenerationSource | null): "natural_gas_chp" | "diesel_generator" | null {
  return source === "natural_gas_chp" || source === "diesel_generator" ? source : null;
}

/**
 * Whether Edit mode says, before the save, that saving removes the record's
 * self-generation details (design 8): the record opened held a block, and the
 * category on the form is no longer Electricity.
 */
export function selfGenerationRemovalNotice(editMode: boolean, openedWithBlock: boolean, category: string): boolean {
  return editMode && openedWithBlock && recordParameterShape(category) !== "electricity";
}

/** The source of a copy of a voided record, as `onOwnType` reads it (ng-kwh-engine). */
export interface CopySource {
  category: string;
  activityType: string | null;
  /** The geography the source was priced under; null when its snapshot says none. */
  geography: string | null;
}

/**
 * Whether a copy still keeps its source's own unit and type listed (ng-kwh-engine):
 * on the source's category and type, under the geography it was priced in, and
 * only while a new record is offered that type. A copy is a new record, so a
 * type the form no longer offers one (HFC-227ea or SF6 on Refrigerants, PR #360
 * review) is narrowed away like any new record's, never carried unseen. A copy
 * moved across the TR rules is narrowed too, as before.
 */
export function copyKeepsOwnUnit(
  source: CopySource | null,
  category: string,
  activityType: string,
  geography: string | null,
): boolean {
  return (
    source !== null &&
    source.category === category &&
    (source.activityType ?? "") === activityType &&
    source.geography !== null &&
    source.geography === geography &&
    (activityType === "" || offeredActivityTypes(category, geography).some((t) => t.value === activityType))
  );
}

/**
 * A copied record's lines, as a NEW record's (PR #360 review): no line keeps a
 * stored device, and a device the category no longer offers for a new line (a
 * fire device on Refrigerants) is cleared, so the author picks one the form
 * lists. Masses and units stay.
 */
export function linesForNewRecord(lines: readonly EquipmentLineDraft[], category: string): EquipmentLineDraft[] {
  const offered = offeredEquipmentTypes(category);
  return lines.map(({ storedType: _stored, ...line }) => ({
    ...line,
    equipmentType: line.equipmentType !== "" && offered.includes(line.equipmentType) ? line.equipmentType : "",
  }));
}

/**
 * Whether the form holds a net figure where nothing prices it as net
 * (ng-kwh-engine): a natural gas bill in kWh or MWh carrying the NET basis
 * while the record is not under the TR rules' energy path. Outside them an
 * energy bill is priced as gross and no basis is sent, so the figure would be
 * priced as if it were gross. A state, not a move: it holds however the form
 * got there, by a move, an opened draft whose site's geography changed since,
 * or a copy into another subsidiary (review of the change). A gross figure is
 * what the target prices, so it stays.
 */
export function clearsNetEnergyQuantity(
  category: string,
  mode: RecordInputMode,
  unit: string,
  cvBasis: CvBasis | null,
): boolean {
  return category === "Natural Gas" && mode !== "natural_gas_energy" && isGasEnergyUnit(unit) && cvBasis === "net";
}

/** The natural gas units of a volume reading. */
function isGasVolumeUnit(unit: string): boolean {
  return unit === "standard_cubic_metres" || unit === "cubic_metres" || unit === "corrected_cubic_metres";
}

/**
 * Whether a unit the user picks must clear the quantity (ng-kwh-engine
 * reviews): any change, in any category. A figure entered for one unit is not
 * the same number in another, kWh against MWh (×1,000) as much as kWh against
 * Sm³, so the form asks for it again rather than carry it over.
 */
export function unitChangeClearsQuantity(previous: string, next: string): boolean {
  return previous !== next;
}

/**
 * The calorific basis a unit change leaves on the form (ng-kwh-engine
 * reviews): the record's own stored basis when the user picks its own energy
 * unit again after a detour that cleared it (a volume unit), so undoing that
 * move works; none after a move between energy and volume; otherwise the
 * current one. Between kWh and MWh the basis the user holds stays, even back
 * onto the record's own unit: it was never cleared, and a stored net must not
 * overwrite a gross the user chose (ng-kwh-form review). The figure is asked
 * for again either way (`unitChangeClearsQuantity`).
 */
export function basisAfterUnitChange(
  previous: string,
  next: string,
  current: CvBasis | null,
  own: { unit: string | null; cvBasis: CvBasis | null },
): CvBasis | null {
  if (next === own.unit && isGasEnergyUnit(next) && !isGasEnergyUnit(previous) && own.cvBasis !== null) return own.cvBasis;
  return unitChangeClearsBasis(previous, next) ? null : current;
}

/** Why the form is reset: a record was submitted, or anything else (a subsidiary change, a copy, a failed cancel). */
export type FormResetReason = "submitted" | "other";

/**
 * The category a unit counts as chosen for once the form is reset
 * (ng-kwh-form review). After a SUBMIT, a TR gas bill's kWh or MWh is not the
 * next record's choice: it is let go (empty), so the unit counts as carried
 * over and the next TR gas record starts on its first unit, m³, as a new one
 * does. It asks the form's input mode, never the unit alone (Electricity's MWh
 * is a real choice and stays), and never any other reason: a subsidiary or site
 * change keeps a unit the target offers, as the design says, so TR MWh moved to
 * a UK subsidiary stays MWh.
 */
export function unitCategoryAfterReset(mode: RecordInputMode, unitCategory: string, reason: FormResetReason): string {
  return reason === "submitted" && mode === "natural_gas_energy" ? "" : unitCategory;
}

/**
 * Whether a saved record was calculated on other releases than the preview the
 * form shows (ng-kwh-form review). The API prices a save with the release in
 * force at that moment, so one sealed after the preview leaves the form's net
 * figure and total on the edition it read while the saved record cites another.
 * True only when both are factor-backed snapshots and the factor's or the
 * conversion's release differs; the saved snapshot is then what the form shows.
 */
export function calculationRevised(shown: ActivityCalculationSnapshot | null, saved: ActivityCalculationSnapshot | null | undefined): boolean {
  if (!isProvenanceSnapshot(shown) || !isProvenanceSnapshot(saved)) return false;
  return (
    shown.factorRelease.id !== saved.factorRelease.id ||
    (shown.conversion?.release.id ?? null) !== (saved.conversion?.release.id ?? null)
  );
}

/** What a successful save does to the preview on screen. */
export type SavedCalculationEffect = "keep" | "refresh" | "revised";

/**
 * What the preview on screen needs once a save answers (ng-kwh-form review).
 * The save is priced by the API with the release in force at that moment, and
 * its answer may come after the form moved on: the preview still pending or
 * refused (nothing shown), or already redone for a figure typed since. So the
 * answer never overwrites the screen: it only asks whether the screen is right.
 * - `revised`: the preview on screen cites other releases than the saved
 *   record; a fresh preview is asked for, and the user told.
 * - `refresh`: no preview is shown (pending, or refused earlier); a fresh one is
 *   asked for, which also clears an old refusal the new release no longer gives.
 * - `keep`: the preview on screen already cites the saved record's releases.
 * A fresh preview prices the inputs on the form NOW, never the saved ones, and
 * the page's own guard drops any older answer, so a late save cannot put one
 * figure's total beside another figure's quantity.
 */
export function savedCalculationEffect(
  shown: ActivityCalculationSnapshot | null,
  saved: ActivityCalculationSnapshot | null | undefined,
): SavedCalculationEffect {
  if (calculationRevised(shown, saved)) return "revised";
  return shown === null ? "refresh" : "keep";
}

/**
 * Whether a unit change must clear a bill's calorific basis (ng-kwh-engine):
 * a move between an energy unit (kWh, MWh) and a volume (Sm³, m³), where the
 * basis means nothing. kWh to MWh keeps it: the same bill, another scale.
 */
export function unitChangeClearsBasis(previous: string, next: string): boolean {
  return (isGasEnergyUnit(previous) && isGasVolumeUnit(next)) || (isGasVolumeUnit(previous) && isGasEnergyUnit(next));
}

// --- Refrigerants and Fire Suppression (D7) ------------------------------------

/**
 * The unit a line's capacity and refill are typed in (UAT round 4, BUG-12). A
 * Fire Suppression line carries a selector, grams or kilograms; a refrigerant
 * line is always kilograms and shows none. The unit is the form's alone: what
 * is sent, stored and reported is kilograms.
 */
export const LINE_MASS_UNITS = Object.freeze(["g", "kg"] as const);
export type LineMassUnit = (typeof LINE_MASS_UNITS)[number];

/** One equipment line as typed, in its `unit`: a mass is null while its field is empty or refused. */
export interface EquipmentLineDraft {
  id: string;
  equipmentType: EquipmentType | "";
  /** The installed capacity as typed, in `unit`. */
  capacity: number | null;
  /** The refilled mass as typed, in `unit`. */
  refill: number | null;
  capacityUnit: LineMassUnit;
  refillUnit: LineMassUnit;
  leakRateChoice: LeakRateChoice;
  /**
   * The device this line was stored with, when it came from an opened record:
   * selectable on this line for the whole edit, never on another (PR #360
   * review). A new line has none.
   */
  storedType?: EquipmentType;
}

/**
 * Whether a category's lines carry the g / kg selector: Fire Suppression's do,
 * whose extinguishers are weighed in grams; Refrigerants' never.
 */
export function takesLineUnit(category: string): boolean {
  return category === "Fire Suppression" || category === "Refrigerants";
}

/** The unit a NEW line of the category starts on: grams for Fire Suppression, else kilograms. */
export function newLineUnit(category: string): LineMassUnit {
  return category === "Fire Suppression" ? "g" : "kg";
}

/** A new line: no type yet, and an explicit zero in both masses. */
export function newEquipmentLine(id: string, unit: LineMassUnit = "kg"): EquipmentLineDraft {
  return { id, equipmentType: "", capacity: 0, refill: 0, capacityUnit: unit, refillUnit: unit, leakRateChoice: "default" };
}

/**
 * A typed mass in kilograms: a gram figure ÷ 1,000, rounded to 15 significant
 * digits so that 35 g is exactly 0.035 kg and no float noise reaches the API.
 */
export function massInKg(value: number, unit: LineMassUnit): number {
  return unit === "g" ? Number((value / 1000).toPrecision(15)) : value;
}

/** A line's installed capacity in kilograms, or null while its field is empty. */
export function lineCapacityKg(line: EquipmentLineDraft): number | null {
  return line.capacity === null ? null : massInKg(line.capacity, line.capacityUnit);
}

/** A line's refill in kilograms, or null while its field is empty. */
export function lineRefillKg(line: EquipmentLineDraft): number | null {
  return line.refill === null ? null : massInKg(line.refill, line.refillUnit);
}

/**
 * A line switched to another unit: its capacity and refill are cleared, so a
 * figure is never re-read in another unit (as a unit change clears a natural
 * gas quantity). The same unit changes nothing.
 */
export function withLineUnit(line: EquipmentLineDraft, field: "capacity" | "refill", unit: LineMassUnit): EquipmentLineDraft {
  const key = `${field}Unit` as const;
  return unit === line[key] ? line : { ...line, [key]: unit, [field]: null };
}

/**
 * The digits a kilogram figure is shown with: all a gram line can carry (0.1 g
 * is 0.0001 kg), so the total never reads 0 beside a line that does not (PR
 * #360 review). Display only; `massInKg` rounds to 15 significant digits.
 */
export const KG_DISPLAY = Object.freeze({ maximumFractionDigits: 15 });

/** The record's quantity: its total installed capacity in kilograms, summed in the engine's order (D7). */
export function equipmentTotal(lines: readonly EquipmentLineDraft[]): number {
  return lines.reduce((sum, line) => sum + (lineCapacityKg(line) ?? 0), 0);
}

export type EquipmentIssue = "no_lines" | "type_missing" | "type_repeated" | "value_missing" | "empty_line" | "too_large";

/** Why the lines cannot be sent yet, or null. A refill-only line is a line (D7). */
export function equipmentIssue(lines: readonly EquipmentLineDraft[]): EquipmentIssue | null {
  if (lines.length === 0) return "no_lines";
  if (lines.some((l) => l.equipmentType === "")) return "type_missing";
  if (new Set(lines.map((l) => l.equipmentType)).size !== lines.length) return "type_repeated";
  if (lines.some((l) => l.capacity === null || l.refill === null)) return "value_missing";
  if (lines.some((l) => l.capacity === 0 && l.refill === 0)) return "empty_line";
  if (equipmentTotal(lines) > ACTIVITY_VALUE_MAX) return "too_large";
  return null;
}

/** What a capacity-method record sends, once `equipmentIssue` is null: every mass in kilograms. */
export function equipmentParameters(lines: readonly EquipmentLineDraft[]): RefrigerantRecordParameters {
  return {
    equipment: lines.map((l) => ({
      equipmentType: l.equipmentType as EquipmentType,
      capacityEntered: { value: l.capacity!, unit: l.capacityUnit },
      refillEntered: { value: l.refill!, unit: l.refillUnit },
      capacityKg: lineCapacityKg(l) as number,
      refillKg: lineRefillKg(l) as number,
      leakRateChoice: l.leakRateChoice,
    })),
  };
}

/**
 * A stored record's lines, for the form: in kilograms as stored, each selector
 * on kilograms (the unit is never stored). One blank line when it has none,
 * on the category's new-line unit.
 */
export function linesFromRecord(parameters: unknown, newId: () => string, unit: LineMassUnit = "kg"): EquipmentLineDraft[] {
  const equipment = (parameters as Partial<RefrigerantRecordParameters> | null)?.equipment;
  if (!Array.isArray(equipment) || equipment.length === 0) return [newEquipmentLine(newId(), unit)];
  return equipment.map((line) => ({
    id: newId(),
    equipmentType: line.equipmentType,
    capacity: line.capacityEntered?.value ?? line.capacityKg,
    refill: line.refillEntered?.value ?? line.refillKg,
    capacityUnit: line.capacityEntered?.unit ?? "kg",
    refillUnit: line.refillEntered?.unit ?? "kg",
    leakRateChoice: line.leakRateChoice,
    storedType: line.equipmentType,
  }));
}

/**
 * The devices a line's list offers: the category's offered devices
 * (`offeredEquipmentTypes`), the line's own current device, and the device the
 * line was stored with (`storedType`: a fire device on a Refrigerants draft
 * stays selectable on its own line for the whole edit, even after the line
 * moved off it; design decision 7, PR #360 review), less those another line
 * holds. A new line is offered the category's devices only.
 */
export function deviceOptions(
  category: string,
  line: Pick<EquipmentLineDraft, "equipmentType" | "storedType">,
  taken: ReadonlySet<string>,
): EquipmentType[] {
  const all: EquipmentType[] = [...offeredEquipmentTypes(category)];
  for (const kept of [line.storedType, line.equipmentType]) {
    if (kept !== undefined && kept !== "" && !all.includes(kept)) all.push(kept);
  }
  return all.filter((type) => type === line.equipmentType || !taken.has(type));
}

/** How many lines a record of the category may hold: one per device it may name. */
export function maxEquipmentLines(category: string, lines: readonly EquipmentLineDraft[]): number {
  const own = lines.flatMap((l) => [l.equipmentType, l.storedType]).filter((t): t is EquipmentType => t !== undefined && t !== "");
  return new Set([...offeredEquipmentTypes(category), ...own]).size;
}

/**
 * The web-only "Other gas" item of the Fire Suppression gas list (UAT round 4,
 * BUG-12, design decision 5). It is never an activity type: while it is chosen
 * the form states that a gas the library does not price cannot be entered, and
 * holds the preview and the save.
 */
export const OTHER_GAS = "__other_gas__";

/** Whether the category's gas list ends with the "Other gas" item. */
export function offersOtherGas(category: string): boolean {
  return category === "Fire Suppression";
}

/** The Fire Suppression option priced by a zero row: the agent holds no greenhouse gas. */
export const NO_GREENHOUSE_GAS = "dry_powder_or_foam";

/** An equipment type's leak rate in the release: its default, or its alternative. */
export function leakRateOf(rows: readonly ReleaseParameterDTO[], type: string, choice: LeakRateChoice): number | null {
  return rows.find((r) => r.key === "leak_rate" && r.equipmentType === type && r.isDefault === (choice === "default"))?.value ?? null;
}

/**
 * Whether the form offers the alternative rate: only for the types that have
 * one (split air conditioners and chillers, D7), and only once the release
 * states it, so a choice is never offered without its number.
 */
export function offersAlternative(rows: readonly ReleaseParameterDTO[], type: string): boolean {
  return (EQUIPMENT_TYPES_WITH_ALTERNATIVE as readonly string[]).includes(type) && leakRateOf(rows, type, "alternative") !== null;
}

/** A rate (a fraction, 0.02) as people read it: 2%. */
export function leakRatePercent(rate: number, locale: Locale): string {
  return `${formatNumber(rate * 100, locale, { maximumFractionDigits: 4 })}%`;
}
