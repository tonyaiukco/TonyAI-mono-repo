import type { CursorPageParams } from './bounded-access';
import type { ConsolidationApproach, ControlKind, LocationType, NodeType, OfferedLocationType } from './group-tree';
import type { RecordParty, UserAccessRowDTO } from './central-reporting';
import type { InvitationIssuanceState, OrganisationContextDTO } from './organisations';
import type { PendingRouting } from './review-assignment';

export type DataStatus = 'complete' | 'incomplete' | 'missing';

export interface CategoryData {
  category: string;
  status: DataStatus;
  lastUpdate: string | null;
  responsible: string;
  calculationComplete: boolean;
  emission: number | null;
  missingFields?: string[];
}

export interface Subsidiary {
  id: string;
  name: string;
  shortName: string;
  sector: string;
  totalEmissions: number;
  /** True when the row holds no Scope 1 or 2 cell the reader may see (a
   *  Scope 3 selection, or a standard user granted none of those categories):
   *  `totalEmissions` is then not a measured 0, and a chart leaves it out. */
  emissionsNotCovered?: boolean;
  completionRate: number;
  categories: CategoryData[];
  notes?: string;
}

export interface ScopeEmissions {
  scope1: number;
  scope2: number;
  scope3: number;
  total: number;
  /** Percentage change vs prior period; null when no prior-period data exists. */
  scope1Trend: number | null;
  scope2Trend: number | null;
  scope3Trend: number | null;
  totalTrend: number | null;
}

export interface KPIData {
  totalSubsidiaries: number;
  /** null while the KPI endpoint hasn't loaded yet. */
  totalLocations: number | null;
  completedCategories: number;
  incompleteCategories: number;
  missingCategories: number;
  totalEmissions: number;
  /** Null when there is no category cell to complete (no subsidiary, or a
   *  standard user granted no category it may see): not applicable, never 0 %. */
  calculationCompletionRate: number | null;
  emissions: ScopeEmissions;
}

// Category to Scope mapping
export const CATEGORY_SCOPE_MAP: Record<Category, 1 | 2 | 3> = {
  'Electricity': 2,
  'Natural Gas': 1,
  'Fuel': 1,
  'Mobile Combustion': 1,
  'Refrigerants': 1,
  'Fire Suppression': 1,
  'Fugitive Gas': 1,
  'Purchased Goods': 3,
  'Waste': 3,
  'Water': 3,
  'Business Travel': 3,
  'Commuting': 3,
  'Logistics': 3,
};

export interface Alert {
  id: string;
  type: 'warning' | 'error' | 'info';
  message: string;
  subsidiary: string;
  category?: string;
  timestamp: string;
}

export const CATEGORIES = [
  'Electricity',
  'Natural Gas',
  'Fuel',
  'Mobile Combustion',
  'Refrigerants',
  'Fire Suppression',
  'Fugitive Gas',
  'Purchased Goods',
  'Waste',
  'Water',
  'Business Travel',
  'Commuting',
  'Logistics',
] as const;

export type Category = typeof CATEGORIES[number];

export interface EntryCategoriesDTO {
  subsidiaryId: string;
  reportingYear: number;
  categories: Category[];
}

/** One of the product's categories, spelled exactly (a grant's stored names
 *  and a request's are checked against it). */
export function isCategory(value: unknown): value is Category {
  return typeof value === 'string' && (CATEGORIES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Activity units (WP15 / round-1 DE-3 + EM-1)
// ---------------------------------------------------------------------------

/**
 * A family of units that convert into each other by DEFINITION — exact
 * constants that never change and need no source (1 MWh = 1,000 kWh, 1 UK
 * gallon = 4.54609 L, 1 t = 1,000 kg).
 *
 * Crossing families is never a constant (LP3-03): a metered cubic metre of
 * natural gas becomes kWh through a calorific value that depends on the gas,
 * the country and the year, and a standard cubic metre is not a metered one.
 * Those steps are sourced, versioned `unit_conversions` rows carried into the
 * snapshot; where no row covers a record, the calculation is refused
 * (`no_conversion`), never approximated.
 */
export const UNIT_DIMENSIONS = [
  'energy',
  /** Liquid fuel as bought: litres, gallons. */
  'fuel_volume',
  /** A volume as a meter reads it, at actual conditions (gas or water). */
  'metered_volume',
  /** A gas volume corrected to stated reference conditions (Sm³). */
  'standard_volume',
  /**
   * The corrected volume a Türkiye gas invoice prints (std m³): at reference
   * conditions, but at the gas's own billed calorific value, so not yet the
   * Sm³ (9,155 kcal) a release prices. No factor or conversion is per this unit.
   */
  'corrected_volume',
  'distance',
  'passenger_distance',
  'mass',
] as const;

export type UnitDimension = (typeof UNIT_DIMENSIONS)[number];

/**
 * The one unit of each family a factor may be quoted per. A factor's value is
 * kg CO₂e per ONE of these — never per MWh or per gallon — so a definitional
 * step in code is all that ever stands between a record's unit and its
 * factor's, and a factor quoted per MWh cannot be read as one quoted per kWh.
 * A publisher's other units are converted at import and the derivation is
 * recorded in the row's `methodology`.
 */
export const DIMENSION_BASE_UNIT: Readonly<Record<UnitDimension, string>> = {
  energy: 'kWh',
  fuel_volume: 'litres',
  metered_volume: 'cubic_metres',
  standard_volume: 'standard_cubic_metres',
  corrected_volume: 'corrected_cubic_metres',
  distance: 'kilometres',
  passenger_distance: 'passenger_kilometres',
  mass: 'kg',
};

/**
 * The reference conditions of a standard cubic metre (ISO 13443), and the only
 * ones `standard_cubic_metres` means. A publisher's "per cubic metre"
 * combustion factor is never per METERED m³ — it derives from a calorific
 * value at stated conditions — so it is loaded per `standard_cubic_metres`
 * only when the publisher states exactly these; a metered reading reaches it
 * only through a sourced volume correction. A factor per NORMAL m³ (0 °C) is a
 * different quantity — about 5.5% more gas per m³ — and waits for a unit
 * family of its own; loaded as Sm³ it would overstate. Every conversion step
 * to or from `standard_cubic_metres` must state these conditions verbatim.
 */
export const STANDARD_REFERENCE_CONDITIONS = '15 °C, 101.325 kPa (ISO 13443)';

/**
 * Every unit a user may submit activity data in.
 *
 * One list, because there were three: the engine's conversion rules, the
 * engine's alias table and the Data Entry dropdown — which had already drifted
 * (the engine accepts `gj`, the dropdown never offered it).
 *
 * `target` is the base unit the value normalises to, and is what makes a
 * unit/factor mismatch detectable. `blocked` marks a unit that is offered but
 * cannot be calculated yet, so the UI can list it and the API can refuse it with
 * the same reason.
 */
export interface ActivityUnitSpec {
  value: string;
  label: string;
  /**
   * How the unit is written when it appears NEXT TO a value ("250 m³"), as
   * opposed to `label`, which names it in a dropdown ("Cubic metres — m³").
   *
   * Exists because the raw `value` was being printed to users: "Recorded as 250
   * cubic_metres" is a storage token, not a unit, and it reached the screen in
   * the places where a value and its unit are shown together.
   */
  symbol: string;
  /**
   * The unit the pre-LP3-03 engine normalised to — kept, unchanged, because
   * `appliesUnitConversion` and the Data Entry conversion note key on it.
   * `cubic_metres → kWh` here is the natural-gas path only. Which conversion a
   * calculation ACTUALLY applied is in its snapshot (`conversion` on a
   * `CalculationResultV2`), and that is what a screen should show.
   */
  target: 'kWh' | 'litres' | 'kilometres' | 'passenger_kilometres' | 'tonnes' | 'kg';
  /** The definitional family the unit belongs to (see `UNIT_DIMENSIONS`). */
  dimension: UnitDimension;
  /** Present when the unit is selectable but not yet calculable. */
  blocked?: string;
}

export const ACTIVITY_UNITS: readonly ActivityUnitSpec[] = [
  // No parenthetical, as for cubic_metres below: Electricity offers kWh and MWh,
  // and so does Natural Gas outside TR; "kWh (electricity / gas)" under
  // Electricity read as one unit shared by two fuels (QA BUG-04).
  { value: 'kWh', label: 'kWh', symbol: 'kWh', target: 'kWh', dimension: 'energy' },
  { value: 'MWh', label: 'MWh', symbol: 'MWh', target: 'kWh', dimension: 'energy' },
  {
    value: 'cubic_metres',
    // No parenthetical: the same token is offered for Natural Gas and for Water,
    // and it read as "Cubic metres — m³ (natural gas)" in the Water dropdown,
    // where it is the ONLY option. `target` describes the natural-gas path only;
    // a Water record is never normalised (see UncalculatedSnapshot).
    label: 'Cubic metres — m³',
    symbol: 'm³',
    target: 'kWh',
    dimension: 'metered_volume',
  },
  {
    // Round-1 DE-3/EM-1 asked for Sm³ alongside m³. Standard and actual cubic
    // metres are different physical quantities: Sm³ is the volume at standard
    // reference conditions (15 °C, 101.325 kPa per ISO 13443). Only a sourced
    // row prices or converts it: the TR factor package (LP4-02, D5) supplies a
    // net-basis Sm³→kWh conversion row.
    value: 'standard_cubic_metres',
    label: 'Standard cubic metres — Sm³ (natural gas)',
    symbol: 'Sm³',
    target: 'kWh',
    dimension: 'standard_volume',
  },
  {
    // Türkiye natural gas only (`TR_NATURAL_GAS_UNITS_V31`), never in
    // `CATEGORY_UNITS`: that map holds in every geography and admits factors.
    value: 'corrected_cubic_metres',
    label: 'Corrected volume — std m³ (natural gas)',
    symbol: 'std m³',
    target: 'kWh',
    dimension: 'corrected_volume',
  },
  { value: 'therms', label: 'Therms (natural gas)', symbol: 'therms', target: 'kWh', dimension: 'energy' },
  { value: 'gj', label: 'GJ (natural gas)', symbol: 'GJ', target: 'kWh', dimension: 'energy' },
  { value: 'litres', label: 'Litres (liquid fuel)', symbol: 'L', target: 'litres', dimension: 'fuel_volume' },
  { value: 'uk_gallons', label: 'UK gallons (liquid fuel)', symbol: 'UK gal', target: 'litres', dimension: 'fuel_volume' },
  { value: 'us_gallons', label: 'US gallons (liquid fuel)', symbol: 'US gal', target: 'litres', dimension: 'fuel_volume' },
  { value: 'kilometres', label: 'Kilometres', symbol: 'km', target: 'kilometres', dimension: 'distance' },
  {
    value: 'passenger_kilometres',
    label: 'Passenger-km',
    symbol: 'p-km',
    target: 'passenger_kilometres',
    dimension: 'passenger_distance',
  },
  { value: 'tonnes', label: 'Tonnes', symbol: 't', target: 'tonnes', dimension: 'mass' },
  // Refrigerant leakage is a mass (LP3-03): a refrigerant's factor is its GWP,
  // quoted per kilogram of that gas.
  { value: 'kg', label: 'Kilograms — kg', symbol: 'kg', target: 'kg', dimension: 'mass' },
] as const;

/**
 * Which units make sense for which category.
 *
 * Without this the only guard is the unit FAMILY check in the calc service, so
 * litres on Electricity is refused (litres vs kWh) while `therms` on Electricity
 * or `MWh` on Natural Gas sail straight through and produce a number — a silent
 * wrong figure rather than an error. The categories absent from this map are
 * the Scope 3 ones, outside the pilot: their unit is unconstrained, and the
 * factor import refuses their factors until they get an entry here (the e2e
 * suite's Waste fixture factor is written directly, not imported).
 */
export const CATEGORY_UNITS: Partial<Record<Category, readonly string[]>> = {
  Electricity: ['kWh', 'MWh'],
  // MWh belongs here: EU gas markets and industrial contracts quote gas in MWh
  // and MWh→kWh is exact, so excluding it would push a hand conversion outside
  // the system — the un-audited step this whole contract exists to remove.
  'Natural Gas': [
    'kWh',
    'MWh',
    'cubic_metres',
    'standard_cubic_metres',
    'therms',
    'gj',
  ],
  // Liquid fuels in volume units; solid fuels (coal) in mass units.
  Fuel: ['litres', 'uk_gallons', 'us_gallons', 'kg'],
  // Fuel-based first (LP3-03, T4): the fuel a fleet bought — litres of liquid
  // fuel, kilograms of CNG. Distance-based activity (km by vehicle class)
  // needs its own activity types and waits for the holding's source list (D05).
  // Tonnes for marine gas oil, which a Bunker Delivery Note states by mass; any
  // other mobile type entered by mass finds no per-kg factor and fails closed.
  'Mobile Combustion': ['litres', 'uk_gallons', 'us_gallons', 'kg', 'tonnes'],
  // Leakage is reported as a mass of refrigerant, priced by that gas's GWP.
  Refrigerants: ['kg'],
  // A fire suppression agent is priced as a refrigerant is: a mass of the gas
  // × its GWP. Data Entry takes grams on the form and sends kilograms.
  'Fire Suppression': ['kg'],
  // Fugitive emissions from gas network leakage, reported in Sm³ and priced
  // directly per Sm³ (D6).
  'Fugitive Gas': ['standard_cubic_metres'],
  // Water is billed in cubic metres and has no factor yet, so nothing is
  // normalised or calculated from it (see UncalculatedSnapshot). Pinning the
  // unit anyway keeps the invoice figure comparable across locations — left
  // unconstrained, the same meter could be filed in litres, kWh or gallons.
  Water: ['cubic_metres'],
};

/**
 * The units offered for a category.
 *
 * A category with no factor yet is left unconstrained — the factor lookup will
 * refuse it anyway — except that it never offers a BLOCKED unit, since those are
 * guaranteed to be refused and listing them everywhere just invites the refusal.
 */
export function unitsForCategory(category: string): readonly ActivityUnitSpec[] {
  const allowed = CATEGORY_UNITS[category as Category];
  return allowed
    ? ACTIVITY_UNITS.filter((u) => allowed.includes(u.value))
    : ACTIVITY_UNITS.filter((u) => !u.blocked && u.dimension !== 'standard_volume' && u.dimension !== 'corrected_volume');
}

/**
 * How to write a unit beside a value. Falls back to the raw token for a unit
 * this build does not know, which is preferable to rendering nothing at all
 * next to a number.
 */
export function unitSymbol(unit: string): string {
  return ACTIVITY_UNITS.find((u) => u.value === unit)?.symbol ?? unit;
}

/**
 * True when the calculation engine will CONVERT this input before applying a
 * factor to it — i.e. when a UI may honestly say "m³ is converted to kWh".
 *
 * The category half is the part that was missing and it is not cosmetic. Data
 * Entry keyed its ×11.36 conversion note on the unit alone, which was correct
 * while `cubic_metres` meant natural gas and became false the moment Water
 * could be recorded: nothing about a water reading is converted, because with
 * no factor there is nothing to convert TOWARDS. The note was telling users
 * their water meter had been multiplied by the natural-gas calorific value.
 *
 * Blocked units convert nothing either — they are refused before any
 * arithmetic happens, with their own explanation.
 */
export function appliesUnitConversion(unit: string, category: string): boolean {
  if (isRecordableWithoutFactor(category)) return false;
  const spec = ACTIVITY_UNITS.find((u) => u.value === unit);
  if (!spec || spec.blocked) return false;
  return spec.value !== spec.target;
}

// ---------------------------------------------------------------------------
// Activity types (LP3-03; owner decision K1 = A1, 2026-10-04)
// ---------------------------------------------------------------------------

/**
 * WHAT was burned, bought or leaked within a category — diesel or petrol under
 * Mobile Combustion, R-410A or R-32 under Refrigerants.
 *
 * The category alone cannot price these: each fuel and each gas has its own
 * factor, so a record says which one it is and the factor library is keyed on
 * the same token. It is also part of a record's identity — the raw unique index
 * on `activity_records` ends `…, category, activity_type` — so diesel and
 * petrol for one site and month are two records, not one pre-summed figure.
 * Two meters of the SAME fuel at one site are summed on entry (K1).
 *
 * `value` is a storage token that records and factors key on, so it is never
 * renamed: a new fuel is a new entry. These lists are the structural starter
 * set; LP4-02 completes them from the holding's source list (D05) and the
 * releases it loads. Labels are English here; LP3-01's catalogues translate.
 */
export interface ActivityTypeSpec {
  value: string;
  label: string;
}

/**
 * The activity types a category's records and factors may name. Two kinds:
 *
 * - **implicit** (`implicit` set) — one activity covers the whole category:
 *   grid electricity, mains natural gas. A record stores NO activity type and
 *   the API refuses one: a typed and an untyped record would be different keys
 *   to the unique index, i.e. two "different" records for one meter. Its
 *   factors carry the implicit value.
 * - **typed** (no `implicit`) — a NEW record must name one of `types`
 *   (`activity_type_required` otherwise): an untyped and a typed record are
 *   different keys to the unique index, so one site and month could count the
 *   same fuel twice. A record with none is one written before LP3-03; it
 *   resolves to `UNSPECIFIED_ACTIVITY_TYPE`, which only a non-authoritative
 *   release may carry (`validateFactorReleaseImport`), so recalculating it is
 *   priced by a labelled placeholder where placeholders are allowed and
 *   refused everywhere else. A slot holds typed records or one untyped legacy
 *   record, never both.
 *
 * A category absent from the map (Scope 3, outside the pilot) takes no
 * activity type either and resolves to `UNSPECIFIED_ACTIVITY_TYPE`. No factor
 * of it can be imported at any status until it has an entry here and in
 * `CATEGORY_UNITS`.
 */
export interface CategoryActivityTypes {
  types: readonly ActivityTypeSpec[];
  implicit?: string;
}

/** What a record that names no activity resolves to in a typed category. */
export const UNSPECIFIED_ACTIVITY_TYPE = 'unspecified';

export const CATEGORY_ACTIVITY_TYPES: Partial<
  Record<Category, CategoryActivityTypes>
> = {
  Electricity: {
    implicit: 'grid_electricity',
    types: [{ value: 'grid_electricity', label: 'Grid electricity' }],
  },
  'Natural Gas': {
    implicit: 'natural_gas',
    types: [{ value: 'natural_gas', label: 'Natural gas' }],
  },
  Water: {
    implicit: 'water_supply',
    types: [{ value: 'water_supply', label: 'Water supply' }],
  },
  // Stationary combustion of fuels other than mains gas.
  //
  // `diesel` and `petrol` (here and under Mobile Combustion) mean the road
  // fuel as retailed in the record's geography — the average biofuel blend —
  // so every release maps them to that row and never to a 100%-mineral one;
  // `diesel_mineral` / `petrol_mineral` are reserved for that, if a source
  // ever needs it. `gas_oil` is the UK's off-road "red diesel"; `burning_oil`
  // is kerosene, which UK sites usually call heating oil (a literal Turkish
  // rendering of "gas oil" reads as kerosene — LP3-01's translators beware).
  // `coal` and `lng` are solid and liquefied fuels for industrial boilers.
  Fuel: {
    types: [
      { value: 'diesel', label: 'Diesel' },
      { value: 'petrol', label: 'Petrol' },
      { value: 'gas_oil', label: 'Gas oil (red diesel)' },
      { value: 'fuel_oil', label: 'Fuel oil' },
      { value: 'burning_oil', label: 'Burning oil (kerosene, heating oil)' },
      { value: 'lpg', label: 'LPG' },
      { value: 'lng', label: 'LNG' },
      { value: 'coal', label: 'Coal' },
    ],
  },
  // Mobile combustion: fuels as purchased, plus mode-based types for the five
  // combinations the TR factor package prices (on_road vs off_road, and fuel).
  // Mode types carry per-litre factors split by road use. The fuel types stay
  // valid for existing records; a release prices only the rows it loads (D6).
  'Mobile Combustion': {
    types: [
      { value: 'diesel', label: 'Diesel' },
      { value: 'petrol', label: 'Petrol' },
      { value: 'lpg', label: 'LPG' },
      { value: 'cng', label: 'CNG' },
      { value: 'on_road_petrol', label: 'On-road petrol' },
      { value: 'on_road_diesel', label: 'On-road diesel' },
      { value: 'on_road_lpg', label: 'On-road LPG' },
      { value: 'off_road_petrol', label: 'Off-road petrol' },
      { value: 'off_road_diesel', label: 'Off-road diesel' },
      // Marine gas oil (UAT2 BUG-R2-11): the fuel of vessels the organisation
      // owns or operates, priced per kg from the supplementary IPCC edition
      // (water-borne navigation). Not the stationary Fuel type `gas_oil`.
      { value: 'marine_gas_oil', label: 'Marine gas oil (MGO, vessels)' },
    ],
  },
  // ASHRAE designations, written exactly so; an import canonicalises aliases
  // (R410A, HFC-134a) to them. R-22 is an HCFC, a Montreal Protocol gas the
  // GHG Protocol treats as optional and reported separately — it is listed
  // by owner decision (2026-11-05).
  // SF6 is an insulator in switchgear. R-1234yf (fleet air conditioning) is an
  // HFO, outside the Kyoto basket too; it is listed so a fleet's leakage can be
  // recorded, and a release prices it only with a numeric GWP it states (AR5
  // gives "<1"), never one chosen at load.
  Refrigerants: {
    types: [
      { value: 'R-22', label: 'R-22 (HCFC-22)' },
      { value: 'R-32', label: 'R-32' },
      { value: 'R-134a', label: 'R-134a' },
      { value: 'R-404A', label: 'R-404A' },
      { value: 'R-407C', label: 'R-407C' },
      { value: 'R-407F', label: 'R-407F' },
      { value: 'R-410A', label: 'R-410A' },
      { value: 'R-448A', label: 'R-448A' },
      { value: 'R-449A', label: 'R-449A' },
      { value: 'R-1234yf', label: 'R-1234yf' },
      // Specification v2.1 §2.5 D (TONY-CALC-ENGINE-SPEC-V2.1): gases the
      // reference inventory prices that the TR package did not list.
      { value: 'R-600a', label: 'R-600a (isobutane)' },
      { value: 'R-123', label: 'R-123 (HCFC-123)' },
      { value: 'HFC-227ea', label: 'FM200 (HFC-227ea)' },
      { value: 'SF6', label: 'SF6 (sulphur hexafluoride)' },
    ],
  },
  // Fire suppression agents (UAT round 4, BUG-12): exactly the types the
  // supplementary fire suppression edition prices. `dry_powder_or_foam` holds
  // no greenhouse gas and is priced by that edition's zero row, so its record
  // is a calculated 0, never an uncalculated one (Decisions 2026-11-24
  // (fifth), 2). The form's "Other gas" item is never an activity type.
  'Fire Suppression': {
    types: [
      { value: 'CO2', label: 'CO2 (carbon dioxide)' },
      { value: 'HFC-227ea', label: 'FM200 (HFC-227ea)' },
      // Specification v2.1 §2.5 B 1 and D: Novec 1230.
      { value: 'FK-5-1-12', label: 'Novec 1230 (FK-5-1-12)' },
      { value: 'SF6', label: 'SF6 (sulphur hexafluoride)' },
      // Specification v2.1 §2.5 B 3: water agents hold no greenhouse gas
      // either. The key stays: renaming it would rewrite committed records.
      { value: 'dry_powder_or_foam', label: 'Dry powder / foam / water (no greenhouse gas)' },
    ],
  },
  // Fugitive emissions from gas network leakage: the volume of natural gas
  // lost at standard conditions, priced as methane per Sm³ (D6), not combustion.
  // An implicit category — every record is gas_network_leakage.
  'Fugitive Gas': {
    implicit: 'gas_network_leakage',
    types: [{ value: 'gas_network_leakage', label: 'Gas network leakage' }],
  },
};

/**
 * The activity types a RECORD of this category may name — empty for an
 * implicit or unmapped category, whose records name none.
 */
export function recordActivityTypesFor(
  category: string,
): readonly ActivityTypeSpec[] {
  const spec = categoryActivityTypes(category);
  return spec && !spec.implicit ? spec.types : [];
}

/**
 * The map's entry for a category — an OWN entry only. The helpers below see
 * caller-supplied categories before validation does, and `'constructor'` or
 * `'__proto__'` would otherwise reach an inherited property and throw.
 */
function categoryActivityTypes(category: string): CategoryActivityTypes | undefined {
  return Object.prototype.hasOwnProperty.call(CATEGORY_ACTIVITY_TYPES, category)
    ? CATEGORY_ACTIVITY_TYPES[category as Category]
    : undefined;
}

/**
 * May a record of this category carry this activity type? No activity type is
 * always acceptable at this layer (see `CategoryActivityTypes`); a named one
 * must belong to a typed category's list.
 */
export function isRecordActivityTypeAllowed(
  category: string,
  activityType: string | null | undefined,
): boolean {
  if (activityType === null || activityType === undefined) return true;
  return recordActivityTypesFor(category).some((t) => t.value === activityType);
}

/**
 * The activity type the factor lookup uses for a record: its own, else its
 * category's implicit one, else `UNSPECIFIED_ACTIVITY_TYPE`.
 */
export function factorActivityTypeFor(
  category: string,
  recordActivityType: string | null | undefined,
): string {
  return (
    recordActivityType ??
    categoryActivityTypes(category)?.implicit ??
    UNSPECIFIED_ACTIVITY_TYPE
  );
}


// Data Entry Types
// The four roles of INC-2.6 §1 (inc26-roles-approval-chain, owner decisions
// 2026-11-24 (third) 2–3 and 2026-11-25 (sixth)). Listed by reach; the
// database's (and Prisma's) enum order differs — masterkey, auditor,
// standard_user, super_admin — and nothing orders by role.
export const USER_ROLES = ['masterkey', 'super_admin', 'standard_user', 'auditor'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** A stored role this build knows. */
export function isUserRole(role: string): role is UserRole {
  return (USER_ROLES as readonly string[]).includes(role);
}

/**
 * Role names of the earlier role model, as history shows them (design
 * Decision 10). Audit rows are never rewritten: a `super_admin` stored before
 * an organisation's cut-over was the ORGANISATION-WIDE administrator and is
 * shown as `legacy_super_admin`, never as today's scoped role. The three
 * retired names are shown as stored.
 */
export const LEGACY_ROLES = ['legacy_super_admin', 'consultant', 'data_entry', 'executive_viewer'] as const;
export type LegacyRole = (typeof LEGACY_ROLES)[number];
/** A role as history displays it. */
export type DisplayRole = UserRole | LegacyRole;

function toTime(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/**
 * The role an audit row's stored `role` is shown as. `cutOver` is the
 * organisation's `role_model_changed_at` (null for an organisation created
 * after the change). Unknown text answers null.
 */
export function displayRole(
  storedRole: string | null | undefined,
  rowTime: Date | string,
  cutOver: Date | string | null | undefined,
): DisplayRole | null {
  if (storedRole == null) return null;
  if (storedRole === 'super_admin') {
    const row = toTime(rowTime);
    const cut = toTime(cutOver);
    return cut !== null && row !== null && row < cut ? 'legacy_super_admin' : 'super_admin';
  }
  if (isUserRole(storedRole)) return storedRole;
  if ((LEGACY_ROLES as readonly string[]).includes(storedRole) && storedRole !== 'legacy_super_admin') {
    return storedRole as LegacyRole;
  }
  return null;
}

/**
 * Every role-keyed power of the product, one row per line of design
 * Decision 3 (INC-2.6 §6's access matrix, plus ruling R4: a power no document
 * gives a `super_admin` stays with the masterkey). Services and screens ask
 * `can(user.role, …)`; no other file lists roles for a power. Scope (which
 * companies) is NOT here: a scoped role's grants bound every read and write
 * through `accessibleSubsidiaryIds`, and a standard user's categories through
 * the record scope.
 */
export const ROLE_CAPABILITIES = Object.freeze({
  /** Reads the whole organisation and holds no grant. */
  'scope.organisation': ['masterkey', 'auditor'],
  /** Works only in granted companies (`user_subsidiary_access`). */
  'scope.granted': ['super_admin', 'standard_user'],
  /** Further narrowed by the categories ticked on each grant (INC-2.6 §1,
   *  §7.3, ruling R5); the only role whose grant carries categories. */
  'scope.categories': ['standard_user'],
  /** Create, edit, delete, submit and recall records, attach evidence. A
   *  standard user within its categories. */
  'record.author': ['masterkey', 'super_admin', 'standard_user'],
  /** Take into review, return, approve — routed by `recordApprover`. */
  'record.decide': ['masterkey', 'super_admin'],
  'record.void': ['masterkey'],
  /** Delete a draft or returned record someone else created. */
  'record.delete_any_draft': ['masterkey'],
  /** Copy a voided record someone else created into a new draft. */
  'record.copy_any_voided': ['masterkey'],
  /** Create any node, change, move or delete a company, set its control. */
  'company.write': ['masterkey'],
  /** Create a `child_company` under a granted `company` or `child_company`;
   *  the creator is granted it in the same step (inc26-group-tree, §6, R6). */
  'company.create_child': ['masterkey', 'super_admin'],
  /** The organisation's consolidation approach (§3). */
  'consolidation.write': ['masterkey'],
  /** Delete an eligible node under the transaction's scope and creator checks. */
  'organisation_node.delete': ['masterkey', 'super_admin'],
  /** Delete an eligible node created by another actor. */
  'organisation_node.delete_any': ['masterkey'],
  /** phase3-round2-foundation (item 26): move or retire a company or a
   *  location in the live tree (a move only where nothing holds a record). */
  'tree.restructure': ['masterkey'],
  /** Facilities — a super_admin in granted companies only (by scope). */
  'location.write': ['masterkey', 'super_admin'],
  'period_lock.write': ['masterkey'],
  'target.write': ['masterkey'],
  'intensity.write': ['masterkey'],
  /** Open, confirm and delete an inventory-boundary version (RD5). */
  'boundary.write': ['masterkey'],
  /** Write and withdraw a company's declaration inside the open version, a
   *  super_admin for granted companies only (by scope; ruling R6, D7). */
  'boundary.write_granted': ['masterkey', 'super_admin'],
  'dataset.capture': ['masterkey'],
  'report.issue': ['masterkey'],
  'report.issue_final': ['masterkey'],
  /** Capture freezing an open boundary version. */
  'dataset.capture_open_boundary': ['masterkey'],
  /** Captured datasets and issued reports cover the organisation. */
  'dataset.read': ['masterkey', 'auditor'],
  /** Live reports and exports; scope narrows a super_admin's. */
  'report.generate': ['masterkey', 'auditor', 'super_admin'],
  /** Every import batch of the organisation; the others see their own. */
  'import_batch.read_all': ['masterkey', 'auditor'],
  'audit.read': ['masterkey', 'auditor'],
  /** Any readable record's or fuel batch's trail; a standard user reads only its own. */
  'record_trail.read_any': ['masterkey', 'auditor', 'super_admin'],
  /** A super_admin lists the standard users of its companies. */
  'users.list': ['masterkey', 'super_admin'],
  /** Whom each may invite: `INVITABLE_ROLES`. */
  'users.invite': ['masterkey', 'super_admin'],
  /** Whose access each may set: `ACCESS_ASSIGNABLE_ROLES`. */
  'users.set_access': ['masterkey', 'super_admin'],
  'users.set_role': ['masterkey'],
  'users.disable': ['masterkey'],
  /** Give, change or withdraw a standard user's central reporter grant
   *  (INC-2.6 §1, §4.1, §6: only the masterkey gives it). */
  'central_reporter.grant': ['masterkey'],
  /** Run the setup wizard of a new organisation and finish it (INC-2.6 §7.1:
   *  the masterkey's onboarding flow). */
  'onboarding.run': ['masterkey'],
  /** Withdraw any open fuel batch, not only one's own (inc28-fuel-bulk C8,
   *  C14); it also named the retired takeover of an upload's unbatched rows. */
  'fuel_rows.take_over': ['masterkey'],
  /** Read a company's network gas composition (calc-engine-v2-1-conformance):
   *  the masterkey and auditors the organisation's, a super_admin its granted
   *  companies' by scope; a standard user none. */
  'network_gas_composition.read': ['masterkey', 'super_admin', 'auditor'],
  /** Select annual leakage values or return to release defaults in the current organisation. */
  'network_gas_composition.write': ['masterkey'],
  /** See, correct and delete the organisation's saved bulk upload choices
   *  (phase3 design D9, D10; the saved mappings screen). Also held under the
   *  central reporter membership for the grant's categories, which the API
   *  decides from the membership (its effective role is `standard_user`). */
  'bulk_mapping.manage': ['masterkey'],
} as const satisfies Record<string, readonly UserRole[]>);
export type Capability = keyof typeof ROLE_CAPABILITIES;
export const CAPABILITIES = Object.freeze(Object.keys(ROLE_CAPABILITIES)) as readonly Capability[];

/** Whether `role` holds `capability`. A role this build does not know holds none. */
export function can(role: string | null | undefined, capability: Capability): boolean {
  if (!role || !Object.prototype.hasOwnProperty.call(ROLE_CAPABILITIES, capability)) return false;
  return (ROLE_CAPABILITIES[capability] as readonly string[]).includes(role);
}

/**
 * The roles held per company (phase3 design D1, Bug Report v5 item 01): a
 * person holds one of them in each company they work in, and may hold
 * different ones in different companies. `masterkey` and `auditor` stay roles
 * of the whole organisation and are never held per company.
 */
export const COMPANY_ROLES = ['super_admin', 'standard_user'] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];
export function isCompanyRole(role: string | null | undefined): role is CompanyRole {
  return role != null && (COMPANY_ROLES as readonly string[]).includes(role);
}

/** The roles that hold company grants (`user_subsidiary_access`). */
export const GRANTED_ROLES = ROLE_CAPABILITIES['scope.granted'];
export function isGrantedRole(role: string | null | undefined): role is 'super_admin' | 'standard_user' {
  return can(role, 'scope.granted');
}

/**
 * Whom each actor may invite (design Decision 9; Phase 3, Bug Report v5 item
 * 02): a masterkey invites every role, a masterkey included; a super_admin
 * standard users only. Nobody else invites.
 */
export const INVITABLE_ROLES: Readonly<Record<UserRole, readonly UserRole[]>> = Object.freeze({
  masterkey: Object.freeze(['masterkey', 'super_admin', 'standard_user', 'auditor'] as const),
  super_admin: Object.freeze(['standard_user'] as const),
  standard_user: Object.freeze([] as const),
  auditor: Object.freeze([] as const),
});

/** Whose company access each actor sets: a masterkey a super_admin's and a
 *  standard user's (Phase 3, item 02 — ruling R3 superseded), a super_admin a
 *  standard user's of its own companies. */
export const ACCESS_ASSIGNABLE_ROLES: Readonly<Record<UserRole, readonly UserRole[]>> = Object.freeze({
  masterkey: Object.freeze(['super_admin', 'standard_user'] as const),
  super_admin: Object.freeze(['standard_user'] as const),
  standard_user: Object.freeze([] as const),
  auditor: Object.freeze([] as const),
});

/** The roles a masterkey may change another account to — every role (Phase 3,
 *  item 02); the organisation keeps at least one active masterkey
 *  (`last_masterkey`). */
export const ROLE_CHANGE_TARGETS = Object.freeze(['masterkey', 'super_admin', 'standard_user', 'auditor'] as const);

/**
 * May this user author activity records — create, edit, delete, submit, and
 * attach or remove their evidence? One rule, used by the API's record and
 * evidence services and by every screen that offers those controls. A
 * standard user is further bounded by its categories (`category_not_granted`);
 * an auditor only reads (INC-2.6 §1).
 */
export function mayAuthorRecords(
  user: { role: string } | null | undefined,
): boolean {
  return !!user && can(user.role, 'record.author');
}

/**
 * May this user read one activity record's audit trail
 * (`GET /activity-records/:id/audit-trail`; INC-2.6 §6, ruling R4)?
 *
 * - `masterkey`, `auditor` and `super_admin`: any record they can read (the
 *   caller has already loaded the record through its scoped read, so a
 *   super_admin's is confined to granted companies).
 * - `standard_user` ("limited" in the access matrix): only a record they
 *   created. A colleague's record in a shared company is readable, its trail
 *   is not.
 *
 * The organisation-wide `GET /audit` is `can(role, 'audit.read')`.
 */
export function mayReadRecordTrail(
  user: { id: string; role: string } | null | undefined,
  record: { createdBy: string } | null | undefined,
): boolean {
  if (!user || !record) return false;
  if (can(user.role, 'record_trail.read_any')) return true;
  return user.role === 'standard_user' && record.createdBy === user.id;
}

/**
 * Who may read a fuel batch's history (`GET /fuel-batches/:id/audit-trail`),
 * given they can read the batch: the record's rule at package level
 * (INC-2.6 §1.2) — the organisation-wide roles and the deciders any batch
 * they can read, a standard user only a batch they formed.
 */
export function mayReadFuelBatchTrail(
  user: { id: string; role: string } | null | undefined,
  batch: { createdBy: string } | null | undefined,
): boolean {
  return mayReadRecordTrail(user, batch);
}

/**
 * Who decides a pending record (INC-2.6 §1.1, design Decision 7; Phase 3,
 * Bug Report v5 item 04):
 * - `masterkey`: the author is an active masterkey (any masterkey of the
 *   organisation, the author included — the author's own approval is a
 *   self-approval), or an active super_admin, or the record's company has no
 *   active super_admin (the fallback, ruling R3);
 * - `super_admin`: anyone else's record — a standard user's, an auditor's, a
 *   disabled account's of any role — in a company with an active super_admin.
 */
export const RECORD_APPROVERS = Object.freeze(['masterkey', 'super_admin'] as const);
export type RecordApprover = (typeof RECORD_APPROVERS)[number];

export interface RecordApproverFacts {
  /** The author's CURRENT role (never the role at submission). */
  authorRole: string | null | undefined;
  authorDisabled: boolean;
  /** An account with the role, a grant for the company, not disabled and
   *  with its invitation accepted (or never invited). */
  companyHasActiveSuperAdmin: boolean;
}

/** The approver rule's first predicate: an active masterkey or super_admin author goes to the masterkeys. */
export function authorIsOrganisationReviewer(facts: Pick<RecordApproverFacts, 'authorRole' | 'authorDisabled'>): boolean {
  return !facts.authorDisabled && (facts.authorRole === 'masterkey' || facts.authorRole === 'super_admin');
}

export function recordApprover(facts: RecordApproverFacts): RecordApprover {
  if (authorIsOrganisationReviewer(facts)) return 'masterkey';
  return facts.companyHasActiveSuperAdmin ? 'super_admin' : 'masterkey';
}

/**
 * Whether `user` decides `record` (take into review, return, approve), given
 * its approver: for `masterkey`, any masterkey — the author included, since
 * only a masterkey author's record reaches a masterkey with its author able to
 * decide (recorded as `self_approve`); for `super_admin`, a super_admin who did
 * not create the record. Scope (a super_admin's grant for the company) is the
 * caller's scoped read.
 */
export function mayDecideRecord(
  user: { id: string; role: string } | null | undefined,
  record: { createdBy: string | null } | null | undefined,
  approver: RecordApprover | null | undefined,
): boolean {
  if (!user || !record || !approver) return false;
  if (approver === 'masterkey') return user.role === 'masterkey';
  return user.role === approver && record.createdBy !== user.id;
}

/** One company grant of an account: the company and, for a standard user,
 *  the categories ticked for it (empty for a super_admin, who covers all). */
export interface UserAccessGrantDTO {
  subsidiaryId: string;
  categories: Category[];
  /** The role held in this company (phase3 design D1). On a write, left out
   *  keeps the role held there, or for a new company a standard user's. */
  role?: CompanyRole;
}

export type SubmissionStatus = 'draft' | 'submitted' | 'in_review' | 'approved' | 'revision_requested';

/**
 * Accepted reporting years, independently of factor availability (LP3-02).
 * Preserve the API's inclusive 2000–2100 range. Selection never promises
 * coverage: D07 still refuses a calculation without its activity-year factor.
 */
export const REPORTING_YEAR_MIN = 2000;
export const REPORTING_YEAR_MAX = 2100;
/** A wire number; validate unknown input with isReportingYear, never a cast. */
export type ReportingYear = number;
export const REPORTING_YEARS: readonly ReportingYear[] = Object.freeze(
  Array.from({ length: REPORTING_YEAR_MAX - REPORTING_YEAR_MIN + 1 },
    (_, index) => REPORTING_YEAR_MAX - index),
);
/** D06: first close is 2026; neither list order nor New Year's Day changes it. */
export const DEFAULT_REPORTING_YEAR: ReportingYear = 2026;

export const isReportingYear = (value: unknown): value is ReportingYear =>
  typeof value === 'number' && Number.isInteger(value) &&
  value >= REPORTING_YEAR_MIN && value <= REPORTING_YEAR_MAX;

/** How many years before the current one a year picker offers (owner, 2026-11-06). */
export const SELECTABLE_REPORTING_YEARS_BACK = 10;

/**
 * The years a screen's year picker offers, newest first: the current calendar
 * year in the browser's local time (not UTC: the server has no current-year
 * rule, and the user's own New Year is what they expect) and the ten before it (owner decision 2026-11-06, QA BUG-08 — the list
 * ran to 2100). The window moves with the calendar, so no year needs adding by
 * hand. A `selected` year outside it (an opened record, a shared link) is kept
 * in its place so the picker never shows blank. Narrower than the API on
 * purpose: `isReportingYear` still accepts 2000–2100, and a year without a
 * factor is still refused by the calculation (D07), not by this list.
 */
export function selectableReportingYears(selected?: number, today: Date = new Date()): readonly ReportingYear[] {
  const newest = Math.min(today.getFullYear(), REPORTING_YEAR_MAX);
  const oldest = Math.max(newest - SELECTABLE_REPORTING_YEARS_BACK, REPORTING_YEAR_MIN);
  const years = Array.from({ length: newest - oldest + 1 }, (_, index) => newest - index);
  if (isReportingYear(selected) && !years.includes(selected)) years.push(selected);
  return years.sort((a, b) => b - a);
}

/**
 * One annual inventory selection (LP3-02, owner decisions 2026-10-10).
 * The URL is authoritative; refreshes, navigation and exports retain these
 * fields. Resolve EACH field in order — scope and category as one pair: a
 * valid explicit URL value; otherwise its remembered selection, if any;
 * otherwise DEFAULT_REPORTING_YEAR for year, all accessible subsidiaries for
 * subsidiaryId, and no scope/category filter.
 * Write the resolved year into the canonical URL. An invalid explicit URL
 * value is refused, never replaced by remembered state or a default. Duplicate
 * URL keys and a resolved category/scope conflict are validation failures too.
 *
 * Canonical link (LP3-02 N1): every key once, in this order, each resolved
 * optional field serialised explicitly — `all` is the URL-only clear value,
 * mapped to omission before validation — so a shared link never inherits the
 * recipient's remembered narrowing: `?year=2027&subsidiaryId=all&scope=all&category=all`.
 * Scope and category resolve together: when either appears in the URL (a
 * clear included), both come from it. Web grammar: `apps/web/lib/reporting-context-url.ts`.
 *
 * Omitted subsidiaryId means ALL ACCESSIBLE subsidiaries, not necessarily the
 * whole organisation. The context routes accept a subsidiaryId only in the
 * hyphenated 8-4-4-4-12 hex id shape (LP3-02 (19)); `isReportingContext`
 * checks only that it is a non-blank string. A selected subsidiary includes its company- and site-
 * attributed records; it is not a company-only or site selector. Every API
 * request rechecks access; an inaccessible selection stays empty, never falls
 * back to the accessible set. Selection is not authorisation.
 *
 * Scope/category are AND-combined inventory filters. Search, record status,
 * sort, target comparison years and export formatting are view-local options,
 * not inventory filters. D11–D13 attribution, applicability and final/PARTIAL
 * semantics are not changed by a context or a filtered view.
 */
export interface ReportingContext {
  year: ReportingYear;
  subsidiaryId?: string;
  scope?: 1 | 2 | 3;
  category?: Category;
}

/** Legacy summary alone permits an omitted year for explicit history views.
 * Annual consumers use ReportingContext. Targets retain their own baseline,
 * target and actual progress years and only inherit the subsidiary selection. */
export type EmissionsSummaryParams = Partial<ReportingContext>;

export const REPORTING_CONTEXT_KEYS = ['year', 'subsidiaryId', 'scope', 'category'] as const satisfies readonly (keyof ReportingContext)[];
const _noMissingReportingContextKey: never = null as unknown as
  Exclude<keyof ReportingContext, (typeof REPORTING_CONTEXT_KEYS)[number]>;
void _noMissingReportingContextKey;

/** Validate the context only, not access or available factor coverage. */
export const isReportingContext = (value: unknown): value is ReportingContext => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const context = value as Record<string, unknown>;
  if (Object.keys(context).some((key) => !(REPORTING_CONTEXT_KEYS as readonly string[]).includes(key))) return false;
  if (!isReportingYear(context.year)) return false;
  if (context.subsidiaryId !== undefined &&
      (typeof context.subsidiaryId !== 'string' || !context.subsidiaryId.trim())) return false;
  if (context.scope !== undefined && ![1, 2, 3].includes(context.scope as number)) return false;
  if (context.category !== undefined && !(CATEGORIES as readonly unknown[]).includes(context.category)) return false;
  return context.scope === undefined || context.category === undefined ||
    CATEGORY_SCOPE_MAP[context.category as Category] === context.scope;
};

/** Servers echo the request verbatim: absent keys omitted, never null; scope
 * never derived from category; numbers remain numbers. Strict acknowledgement,
 * including omitted filters. An omitted subsidiary
 * must not acknowledge a requested subsidiary, even when its result is empty. */
export const matchesReportingContext = (value: unknown, expected: ReportingContext): boolean =>
  isReportingContext(value) && isReportingContext(expected) &&
  REPORTING_CONTEXT_KEYS.every((key) => value[key] === expected[key]);

/**
 * The context routes (LP3-02; live since #167/#170, on screen since N1).
 * Separate paths make an older API refuse with 404 instead of silently
 * ignoring filters (the legacy intensity controller ignores unknown query
 * keys). Existing clients/routes keep their old envelopes. No CORS/header
 * negotiation needed for binary exports: only the new paths implement this
 * contract. pdf/excel/csv are EXPORT work under #160 — the export quota and
 * the reports concurrency lease — with the EXPORT set derived from this
 * constant plus the legacy paths (`apps/api/src/common/runtime-limits.ts`).
 * Every export, context or legacy, answers HEAD 405 (`Allow: GET`) before it
 * assembles or audits anything.
 */
export const REPORTING_CONTEXT_API_PATHS = {
  summary: '/emissions/context/summary',
  matrix: '/emissions/context/tracking-matrix',
  intensity: '/intensity/context',
  meta: '/reports/context/meta',
  pdf: '/reports/context/pdf',
  excel: '/reports/context/excel',
  csv: '/reports/context/csv',
} as const;

/** Filter acknowledgement, NOT a database snapshot or completeness guarantee.
 * Even an empty result echoes the requested context without disclosing whether
 * a selected subsidiary exists. The data is always tenant-scoped. */
export interface ReportingContextResponse<T> {
  context: ReportingContext;
  data: T;
}

/** Filter records AND emitted matrix cells by scope/category, then recompute
 * per row: totalTCo2e, uncalculatedRecordCount, completeCount, categoryCount;
 * overall totals: { complete, incomplete, missing }.
 * reportingYear must equal context.year. Filtering records
 * alone would manufacture missing obligations. Existing cell coverage rules
 * remain unchanged; a filtered matrix cannot certify a full inventory. */
export type ReportingMatrixResponse = ReportingContextResponse<TrackingMatrixDTO>;
export type ReportingSummaryResponse = ReportingContextResponse<EmissionsSummary>;
export type ReportingMetaResponse = ReportingContextResponse<ReportMetaDTO>;

/** Each format, its preview/meta and its audit apply the same context to
 * committed AND withdrawn ledgers, totals, notes and labels. No recalculation
 * of historical snapshots; no all-year export. Legacy ReportParams stay intact
 * until callers move to the additive context routes. */
export interface ReportingExportParams extends ReportingContext {
  template: ReportTemplate;
  /** D16 / LP4-03 K6: the PDF's and the workbook's language, defaulting to the
   * caller's `profiles.language`; recorded on the export's audit row. The CSV
   * keeps its English machine headers and dot-decimal figures. */
  language?: Locale;
  includeMethodologyNotes?: boolean;
  includeEvidenceSummary?: boolean;
}

export const REPORTING_PERIODS = ['monthly', 'quarterly', 'annual'] as const;
export type ReportingPeriod = (typeof REPORTING_PERIODS)[number];

/**
 * The canonical `periodValue` vocabulary, per granularity — the spelling a
 * record is STORED with, not merely one the API accepts.
 *
 * It lives here because six hand-written copies of it existed, in two different
 * casings: the validator and the anomaly ordering kept lower-case lists, the
 * emissions module kept one of each, and the two dropdowns and the seed kept
 * Title Case. Nothing reconciled them, and "canonicalise on write" is not a
 * thing that can be said at all until one of them is the answer.
 *
 * `annual` is the literal token `Annual`, deliberately NOT the year: the year
 * already has its own column, and a `periodValue` that sometimes held it would
 * make the uniqueness key mean two different things.
 */
export const PERIOD_VALUES = {
  monthly: [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ],
  quarterly: ['Q1', 'Q2', 'Q3', 'Q4'],
  annual: ['Annual'],
} as const satisfies Record<ReportingPeriod, readonly string[]>;

// `as const` is compile-time only, and this list now decides record identity.
// Annotating it `Record<ReportingPeriod, readonly string[]>` had thrown the
// literals away AND left whole-property assignment legal — `PERIOD_VALUES.monthly
// = ['Nope']` typechecked.
Object.freeze(PERIOD_VALUES);
for (const values of Object.values(PERIOD_VALUES)) Object.freeze(values);

/**
 * The twelve month names in calendar order — the index IS the month number.
 *
 * Order is LOAD-BEARING, not presentational: it drives month→quarter
 * attribution, the monthly trend sort key, and the anomaly baseline's period
 * ordering. Asserted element by element in this package's spec, because a
 * swapped pair changes emissions attribution and nothing else would notice.
 */
export const MONTH_NAMES = PERIOD_VALUES.monthly;

/**
 * The canonical spelling of a `periodValue`, or `null` when it names no period
 * of that granularity.
 *
 * Tolerant on the way in (case-insensitive, trims) and exact on the way out, so
 * a caller sending `" JANUARY "` stores `January`. That asymmetry is the whole
 * point: the uniqueness index compares raw strings, so every spelling the API
 * accepted used to occupy a SEPARATE slot — `"january"` and `"January"` were
 * two rows for one month, and both counted towards the emissions inventory.
 * Period locks compare raw strings too, so a lock on one spelling did not close
 * the other.
 *
 * Canonicalise at every write. Validation alone is not enough; it was already
 * case-insensitive, and that is exactly how the two spellings both got in.
 */
export function canonicalPeriodValue(
  reportingPeriod: string,
  periodValue: string,
): string | null {
  const wanted = periodValue.trim().toLowerCase();
  // `Array.isArray`, not a truthiness check: `PERIOD_VALUES` inherits
  // `Object.prototype`, so `reportingPeriod` of `constructor`, `toString`,
  // `valueOf`, `hasOwnProperty` or `__proto__` returns something truthy that is
  // not an array, and `.find` then throws. `reporting_period` is a plain text
  // column and this function is exported, so "the DTO validates it" is not a
  // property this function may assume about its own inputs.
  const allowed: readonly string[] | undefined =
    PERIOD_VALUES[reportingPeriod as ReportingPeriod];
  if (!Array.isArray(allowed)) return null;
  return allowed.find((v) => v.toLowerCase() === wanted) ?? null;
}


export interface DataEntryField {
  id: string;
  name: string;
  type: 'number' | 'text' | 'select' | 'date' | 'file' | 'textarea';
  label: string;
  placeholder?: string;
  required: boolean;
  unit?: string;
  options?: string[];
  helperText?: string;
  value?: string | number | null;
  validation?: {
    min?: number;
    max?: number;
    pattern?: string;
  };
}

export interface FieldGroup {
  id: string;
  name: string;
  description?: string;
  fields: DataEntryField[];
}

export interface CalculationPreview {
  activityData: number;
  activityUnit: string;
  emissionFactor: number;
  emissionFactorUnit: string;
  estimatedEmissions: number;
  emissionsUnit: string;
  methodology?: string;
}

export interface Comment {
  id: string;
  author: string;
  role: UserRole;
  content: string;
  timestamp: string;
}

export interface VersionHistoryEntry {
  id: string;
  version: number;
  author: string;
  timestamp: string;
  changes: string;
  status: SubmissionStatus;
}

export interface DataSubmission {
  id: string;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string; // e.g., "Q1", "January", "Annual"
  subsidiaryId: string;
  subsidiaryName: string;
  locationId: string;
  locationName: string;
  category: Category;
  status: DataStatus;
  submissionStatus: SubmissionStatus;
  responsibleUser: string;
  lastSaved: string;
  fieldGroups: FieldGroup[];
  calculationPreview?: CalculationPreview;
  comments: Comment[];
  versionHistory: VersionHistoryEntry[];
  attachments: string[];
}

// Subsidiary & Location Management Types
/** Every subsidiary status, in the order a screen offers them (LP4-04 slice 2
 *  PR C: the API's DTOs and the web's lists read this one list). */
export const SUBSIDIARY_STATUSES = ['pending', 'active', 'inactive'] as const;
/** The statuses a company write may set (Phase 3, Bug Report v5 item 08): a new
 *  company is active, and `pending` is never written — rows stored as pending
 *  were made active by the release's migration. */
export const WRITABLE_SUBSIDIARY_STATUSES = ['active', 'inactive'] as const;
export type WritableSubsidiaryStatus = (typeof WRITABLE_SUBSIDIARY_STATUSES)[number];
export type SubsidiaryStatus = (typeof SUBSIDIARY_STATUSES)[number];

/**
 * How completeness is measured for one subsidiary (WP17 / round-1 DE-2 + DASH-3).
 *
 * `subsidiary` — a category is complete once it holds a committed record with
 *   its evidence, whichever entity that record names. The behaviour every row
 *   had before WP17, and the default.
 * `location`  — the invoice rule: each invoice-tracked category expects one
 *   monthly invoice per LOCATION, so the denominator is `locations × 12`.
 *
 * An explicit setting rather than an inference from "does this subsidiary own
 * locations". Measured before choosing: 96 of the 102 seeded records carry no
 * `locationId` at all, so an automatic rule would report almost every existing
 * tenant as incomplete overnight and leave the user no way to see why.
 */
export const TRACKING_GRANULARITIES = ['subsidiary', 'location'] as const;
export type TrackingGranularity = (typeof TRACKING_GRANULARITIES)[number];

export interface Location {
  id: string;
  name: string;
  address: string;
  activityDescription: string;
  generalInfo: string;
  authorizedPerson: string;
  email: string;
  department: string;
  createdAt: string;
  updatedAt: string;
}

export interface CapacityReport {
  fileName: string;
  fileSize: number;
  uploadedAt: string;
  uploadedBy: string;
}

export interface SubsidiaryCompany {
  id: string;
  // Company Information
  officialName: string;
  country: string;
  city: string;
  postalCode: string;
  address: string;
  // Activity Information
  naceCode: string;
  naceDescription: string;
  capacityReport: CapacityReport | null;
  // Contact Information
  authorizedRepresentative: string;
  representativeContact: string;
  // Organizational Structure
  hasMultipleLocations: boolean;
  locations: Location[];
  hasChildSubsidiaries: boolean;
  childSubsidiaryCount: number;
  // Metadata
  status: SubsidiaryStatus;
  createdAt: string;
  updatedAt: string;
}

// NACE Code lookup
export interface NaceCode {
  code: string;
  description: string;
}

export const NACE_CODES: NaceCode[] = [
  { code: 'A01', description: 'Crop and animal production, hunting and related service activities' },
  { code: 'B05', description: 'Mining of coal and lignite' },
  { code: 'B06', description: 'Extraction of crude petroleum and natural gas' },
  { code: 'C10', description: 'Manufacture of food products' },
  { code: 'C19', description: 'Manufacture of coke and refined petroleum products' },
  { code: 'C20', description: 'Manufacture of chemicals and chemical products' },
  { code: 'C24', description: 'Manufacture of basic metals' },
  { code: 'C25', description: 'Manufacture of fabricated metal products' },
  { code: 'C27', description: 'Manufacture of electrical equipment' },
  { code: 'C29', description: 'Manufacture of motor vehicles, trailers and semi-trailers' },
  { code: 'D35', description: 'Electricity, gas, steam and air conditioning supply' },
  { code: 'E36', description: 'Water collection, treatment and supply' },
  { code: 'E38', description: 'Waste collection, treatment and disposal activities' },
  { code: 'F41', description: 'Construction of buildings' },
  { code: 'F42', description: 'Civil engineering' },
  { code: 'G45', description: 'Wholesale and retail trade of motor vehicles' },
  { code: 'G46', description: 'Wholesale trade, except of motor vehicles' },
  { code: 'G47', description: 'Retail trade, except of motor vehicles' },
  { code: 'H49', description: 'Land transport and transport via pipelines' },
  { code: 'H50', description: 'Water transport' },
  { code: 'H51', description: 'Air transport' },
  { code: 'H52', description: 'Warehousing and support activities for transportation' },
  { code: 'J61', description: 'Telecommunications' },
  { code: 'J62', description: 'Computer programming, consultancy and related activities' },
  { code: 'K64', description: 'Financial service activities' },
  { code: 'L68', description: 'Real estate activities' },
  { code: 'M69', description: 'Legal and accounting activities' },
  { code: 'M70', description: 'Activities of head offices; management consultancy activities' },
  { code: 'N77', description: 'Rental and leasing activities' },
  { code: 'O84', description: 'Public administration and defence' },
];

export const DEPARTMENTS = [
  'Operations',
  'Finance',
  'Human Resources',
  'Engineering',
  'Production',
  'Logistics',
  'Quality Control',
  'Research & Development',
  'Sales',
  'Marketing',
  'IT',
  'Administration',
  'Maintenance',
  'Environmental Health & Safety',
] as const;

export const COUNTRIES = [
  'Turkey',
  'Germany',
  'United Kingdom',
  'France',
  'Italy',
  'Spain',
  'Netherlands',
  'Belgium',
  'Austria',
  'Switzerland',
  'Poland',
  'Czech Republic',
  'Romania',
  'Bulgaria',
  'Greece',
  'Portugal',
  'Sweden',
  'Norway',
  'Denmark',
  'Finland',
  'United States',
  'Canada',
  'China',
  'Japan',
  'South Korea',
  'India',
  'Brazil',
  'Mexico',
  'Australia',
  'United Arab Emirates',
] as const;

// Emissions Analysis Types
export type EmissionsScope = 'all' | 'scope1' | 'scope2' | 'scope3';
export type DataViewMode = 'absolute' | 'intensity';
// NOTE: `EmissionsRecordStatus` and `EmissionsRecord` lived here and were
// deleted in WP7 PR 3. They had zero consumers and restated the record
// lifecycle with the SAME six members as `ActivityRecordStatus` — a second
// source of truth for the lifecycle, one autocomplete slip away from being
// picked in place of the real one.

export interface CategoryEmissions {
  category: Category;
  scope: 1 | 2 | 3;
  absoluteEmissions: number;
  percentOfTotal: number;
  dataQualityScore: number; // 0-100
  recordCount: number;
}

export interface TrendDataPoint {
  period: string;
  scope1: number;
  scope2: number;
  scope3: number;
  total: number;
  target?: number;
  baseline?: number;
}

export interface IntensityMetric {
  id: string;
  name: string;
  unit: string;
  value: number;
}

export const INTENSITY_METRICS: IntensityMetric[] = [
  { id: 'area', name: 'Area', unit: 'm²', value: 125000 },
  { id: 'revenue', name: 'Revenue', unit: 'M EUR', value: 450 },
  { id: 'headcount', name: 'Headcount', unit: 'FTE', value: 2850 },
  { id: 'production', name: 'Production Output', unit: 'units', value: 1250000 },
];

// Report Types (WP6 — live report generation, FR §5)
// Phase 1 ships two templates; Subsidiary Comparison and Supplier ESG Scorecard
// are Phase 3 (no suppliers module; comparison is a thin summary variant).
export type ReportTemplate = 'executive_summary' | 'ghg_protocol_detail';
/** A live report's REVIEW status (LP4-03 K3): `approved` is every committed
 * Scope 1/2 record of the selection approved, with none draft, rejected or
 * pending — never "the inventory is complete" (`ReportMetaDTO.coverage` says
 * what is covered, and only a `final` issuance certifies). Labelled so. */
export type ReportStatus = 'approved' | 'draft' | 'contains_incomplete_data';
export type ReportExportType = 'pdf' | 'excel' | 'csv';

/** Filter-aware report parameters (FR §5.3) — v1 reports are year-scoped. */
export interface ReportParams {
  template: ReportTemplate;
  year: number;
  subsidiaryId?: string; // omitted = whole accessible organisation
  includeMethodologyNotes?: boolean;
  includeEvidenceSummary?: boolean; // filenames + counts, never signed URLs (they expire)
}

export const REPORT_TEMPLATES: { id: ReportTemplate; name: string; description: string }[] = [
  { id: 'executive_summary', name: 'Executive Summary', description: 'High-level overview for leadership reporting' },
  { id: 'ghg_protocol_detail', name: 'GHG Protocol Detail', description: 'Detailed breakdown following GHG Protocol standards' },
];

/** Completeness/status meta for the report preview badge (GET /reports/meta). */
export interface ReportMetaDTO {
  /** The configured row budget (LP4-05 PR B). An export refuses when the
   * selection's committed + withdrawn Scope 1/2 records exceed it; since LP4-03
   * this preview itself reads the committed Scope 1/2 rows and the Scope 3 rows
   * (each within the budget) and answers `query_too_broad` past it. Absent on
   * pre-PR-B servers; absence is unknown, never unlimited. The export rechecks
   * current limits and authorized data. */
  recordLimit?: number;
  status: ReportStatus;
  organisationName: string;
  /** The organisation's consolidation approach and the associates the caller
   *  may read, left outside Scope 1 and 2 (inc26-group-tree, D8) — read in the
   *  same snapshot as everything else here, so a preview never pairs fresh
   *  figures with an earlier approach (owner review of WP7, P2). */
  consolidationApproach: ConsolidationApproach;
  excludedAssociates: string[];
  totalCount: number;
  committedCount: number;
  incompleteCount: number; // draft + rejected
  pendingCount: number; // submitted + under_review
  incompleteRatio: number; // 0-1
  /**
   * Records withdrawn from this reporting year (`voided`).
   *
   * Deliberately NOT part of `totalCount` — `committed + incomplete` is meant
   * to exhaust it, and a withdrawn figure belongs to neither. It is reported
   * separately because the alternative, which shipped, was an export that
   * silently omitted withdrawn records without saying it had: a restatement
   * the reader cannot see is not a restatement.
   */
  voidedCount: number;
  /**
   * LP4-03 (K2–K4): the report's own summary, read in the SAME snapshot as
   * every count above — so a preview's badge, tiles and tables cannot disagree
   * with each other or with an export of the same selection made at the same
   * moment. Scope 1 and 2 only: `totals.scope3` is the literal 0 and
   * `totals.total` is Scope 1 + Scope 2; Scope 3 is disclosed in `scope3`.
   * Every count above is of Scope 1/2 records too.
   */
  summary: import('./report-consistency').ReportInventorySummary;
  scope3: import('./report-consistency').ReportScope3Disclosure;
  /** What the year's inventory boundary says about the selection (K3). The
   * `status` above is review status only — it never certifies completeness. */
  coverage: import('./report-consistency').ReportLiveCoverage;
  /**
   * inc28-fuel-bulk D17: a counted record of a Shell or Petrol Ofisi batch is
   * among the records this selection reads, so a report printed with its
   * methodology note states the account-based attribution. A client reads it
   * as `=== true` (an earlier API sends none).
   */
  cardFuelAttribution: boolean;
}

// Target Types
export type TargetStatus = 'on_track' | 'at_risk' | 'off_track';
export type TargetBasis = 'science_based' | 'internal_annual' | 'baseline_reduction';

export interface EmissionsTarget {
  id: string;
  name: string;
  basis: TargetBasis;
  baselineYear: number;
  baselineEmissions: number;
  targetYear: number;
  targetEmissions: number;
  reductionPercent: number;
  scope: 'all' | 'scope1' | 'scope2' | 'scope3';
}

export interface TargetProgress {
  targetId: string;
  currentEmissions: number;
  targetEmissions: number;
  baselineEmissions: number;
  varianceToTarget: number;
  progressPercent: number;
  status: TargetStatus;
}

// --- Targets & intensity (WP5) — live, backed by the API/DB -----------------
// Canonical DTOs (the interfaces above are the earlier org-level mock, still
// referenced by the not-yet-migrated reports page; superseded here).

/** An emission-reduction target for one subsidiary. `reductionPercent` is derived. */
export interface TargetDTO {
  id: string;
  subsidiaryId: string;
  name: string;
  basis: TargetBasis;
  scope: EmissionsScope; // 'all' | 'scope1' | 'scope2' | 'scope3'
  baselineYear: number;
  baselineTCo2e: number;
  targetYear: number;
  targetTCo2e: number;
  reductionPercent: number; // (baseline - target) / baseline * 100
  createdBy: string;
  createdAt: string;
}

export interface CreateTargetInput {
  subsidiaryId: string;
  name: string;
  basis: TargetBasis;
  scope: EmissionsScope;
  baselineYear: number;
  baselineTCo2e: number;
  targetYear: number;
  targetTCo2e: number;
}

export type UpdateTargetInput = Partial<Omit<CreateTargetInput, 'subsidiaryId'>>;

/**
 * Live target progress, computed from committed activity records. `currentTCo2e`
 * / `progressPercent` / `status` are `null` when no post-baseline year has
 * committed data yet — an honest "n/a" instead of a placeholder 0%.
 */
export interface TargetProgressDTO {
  targetId: string;
  currentYear: number;
  currentTCo2e: number | null;
  progressPercent: number | null;
  status: TargetStatus | null;
  /** A Scope 3 target: the inventory does not cover Scope 3, so it has no
   * progress to compare (Decisions 2026-11-09 (3)). Its row stays. */
  notCovered: boolean;
  /** Scope 1 and 2 records with a figure behind `currentTCo2e`, in its year. */
  calculatedRecordCount: number;
  /** Of those, the ones not authoritative now (`authoritativeNow`). Counted on
   * the target's own year and scope, not the selection a page has open. */
  nonAuthoritativeRecordCount: number;
}

/** The five intensity denominator metrics (docs/architecture/data-model.md, `subsidiary_denominators`). */
export type IntensityMetricKey =
  | 'area'
  | 'revenue'
  | 'headcount'
  | 'production_output'
  | 'sales_output';

export const INTENSITY_METRIC_KEYS: IntensityMetricKey[] = [
  'area',
  'revenue',
  'headcount',
  'production_output',
  'sales_output',
];

export const INTENSITY_METRIC_META: Record<
  IntensityMetricKey,
  { label: string; defaultUnit: string }
> = {
  area: { label: 'Area', defaultUnit: 'm²' },
  revenue: { label: 'Revenue', defaultUnit: 'M EUR' },
  headcount: { label: 'Headcount', defaultUnit: 'FTE' },
  production_output: { label: 'Production output', defaultUnit: 'units' },
  // Round-1 EM-1. The tester asked for "sales output" and to "focus on
  // energy-sector metrics", and the docs give no unit — MWh of energy sold was
  // the product owner's call (2026-08-13). The unit stays editable per
  // denominator, so a non-energy subsidiary can record something else.
  sales_output: { label: 'Sales output', defaultUnit: 'MWh' },
};

/** A configured intensity denominator for one subsidiary + year + metric. */
export interface DenominatorDTO {
  id: string;
  subsidiaryId: string;
  year: number;
  metric: IntensityMetricKey;
  value: number;
  unit: string;
  createdBy: string;
  createdAt: string;
}

export interface CreateDenominatorInput {
  subsidiaryId: string;
  year: number;
  metric: IntensityMetricKey;
  value: number;
  unit: string;
}

export type UpdateDenominatorInput = Partial<Pick<CreateDenominatorInput, 'value' | 'unit'>>;

// ---------------------------------------------------------------------------
// Network gas composition (calc-engine-v2-1-conformance; specification v2.1
// §1 row 4, §2.4): a company's own gas density and methane share per year,
// with which its gas-network leakage of that year is priced.
// ---------------------------------------------------------------------------

/** One company's composition for one reporting year. */
export interface NetworkGasCompositionDTO {
  /** Explicitly selected for new leakage calculations in this company and year. */
  active: boolean;
  subsidiaryId: string;
  reportingYear: number;
  /** kg per standard m³, above zero. */
  densityKgPerSm3: number;
  /** A fraction, above zero and at most 1. */
  methaneShare: number;
  updatedBy: string;
  updatedAt: string;
}

/** The live factor release's default composition for a year, and the edition that carries it. */
export interface NetworkGasDefaultDTO {
  reportingYear: number;
  densityKgPerSm3: number;
  methaneShare: number;
  edition: string;
}

/** GET /subsidiaries/:id/network-gas-compositions. */
export interface NetworkGasCompositionsDTO {
  subsidiaryId: string;
  /** The years the company holds, newest first. */
  compositions: NetworkGasCompositionDTO[];
  /** The defaults of the offered years and of every year held, where a live release carries them. */
  defaults: NetworkGasDefaultDTO[];
}

/** PUT /subsidiaries/:id/network-gas-compositions/:year. */
export interface PutNetworkGasCompositionInput {
  densityKgPerSm3: number;
  methaneShare: number;
}

/** The snapshot input names a leakage calculation records (`SnapshotInput.name`). */
export const NETWORK_GAS_DENSITY_INPUT = 'networkGasDensityKgPerSm3';
export const NETWORK_GAS_METHANE_SHARE_INPUT = 'networkGasMethaneShare';

/**
 * The company composition a leakage figure was scaled by, or null: a snapshot
 * priced at the release's default, or of any other kind, carries none. Its
 * priced volume is the entered one × `ratio` (design decision 3), which a
 * screen or a report names so "Normalised 102.5 Sm³" beside 100 entered reads
 * as what it is.
 */
export function networkGasScaling(
  snapshot: unknown,
): { densityKgPerSm3: number; methaneShare: number; ratio: number } | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const s = snapshot as { parameters?: unknown; conversionFactor?: unknown };
  if (!Array.isArray(s.parameters) || typeof s.conversionFactor !== 'number') return null;
  const inputs = s.parameters as SnapshotInput[];
  const density = inputs.find((p) => p.name === NETWORK_GAS_DENSITY_INPUT && p.origin === 'company_profile');
  const share = inputs.find((p) => p.name === NETWORK_GAS_METHANE_SHARE_INPUT && p.origin === 'company_profile');
  return density && share ? { densityKgPerSm3: density.value, methaneShare: share.value, ratio: s.conversionFactor } : null;
}

/** One metric's emissions intensity for a year (GET /intensity). */
export interface IntensityMetricResultDTO {
  metric: IntensityMetricKey;
  unit: string;
  emissionsTotal: number;
  denominatorTotal: number;
  intensity: number; // emissionsTotal / denominatorTotal
}

export interface IntensityResponseDTO {
  year: number | null;
  metrics: IntensityMetricResultDTO[]; // empty → Intensity toggle stays disabled
}

/** D14: revenue is the only monetary metric in the current vocabulary.
 * Physical metrics require an explicitly selected subsidiary: the request's,
 * the company picker's, or a company membership's own (D-20261201-11). The rule
 * is keyed on the membership's kind, never on the size of the accessible set:
 * a central reporter's grant reads revenue only, whatever it names. Different
 * monetary units are separate groups; this contract performs no FX conversion. */
export const GROUP_INTENSITY_METRICS = ['revenue'] as const satisfies readonly IntensityMetricKey[];

export interface ReportingIntensityMetric extends IntensityMetricResultDTO {
  /** Authorized subsidiaries with this exact metric/unit denominator. The
   * numerator includes ONLY their committed emissions for the selected year,
   * scope and category. The denominator is annual and is never prorated by
   * scope/category. Missing denominators exclude a subsidiary, not a zero. */
  contributingSubsidiaryIds: string[];
  /** Non-negative safe integer: committed records of the contributing
   * subsidiaries, for the same year/scope/category, excluded from emissionsTotal
   * because they have no usable figure. The whole-selection summary's count
   * cannot substitute for this numerator-specific coverage disclosure. */
  uncalculatedRecordCount: number;
  /** Scope 1 and 2 records of the contributing subsidiaries behind
   * `emissionsTotal`. None, with `uncalculatedRecordCount` above zero: `intensity`
   * is not a measurement, and a screen shows no figure. None of either: the
   * metric is left out. */
  calculatedRecordCount: number;
  /** Of those, the ones not authoritative now (`authoritativeNow`). */
  nonAuthoritativeRecordCount: number;
  /** Of `contributingSubsidiaryIds`, those with a Scope 1 or 2 figure. The others
   * stay in the denominator (D14; owner decision 2026-11-09), so a screen states
   * it: their figures may be missing, which reads low, or they may have none. */
  contributingWithFigureCount: number;
}

/** Empty access or an inaccessible selection yields empty ids and metrics.
 * Every contributing id is unique and belongs to selectedSubsidiaryIds; the
 * difference names missing denominator coverage for that metric/unit. No
 * claim that the metric's numerator equals the whole group's absolute total.
 * Metric/unit pairs are unique. For one metric, contributors cannot overlap
 * across units: each subsidiary has one denominator per year and metric. */
export interface ReportingIntensityData {
  selectedSubsidiaryIds: string[];
  metrics: ReportingIntensityMetric[];
}
export type ReportingIntensityResponse = ReportingContextResponse<ReportingIntensityData>;

// Scope subcategory mappings for Summary chart
export const SCOPE1_SUBCATEGORIES = [
  'Stationary Combustion',
  'Mobile Combustion',
  'Process Emissions',
  'Fugitive Emissions',
] as const;

export const SCOPE2_SUBCATEGORIES = [
  'Purchased Electricity',
  'Purchased Heating',
  'Purchased Cooling',
  'Purchased Steam',
] as const;

export const SCOPE3_SUBCATEGORIES = [
  'Purchased Goods & Services',
  'Capital Goods',
  'Business Travel',
  'Employee Commuting',
  'Waste Generated',
  'Upstream Transportation',
  'Downstream Transportation',
  'Investments',
] as const;

// ---------------------------------------------------------------------------
// Locales (LP3-01)
// ---------------------------------------------------------------------------

/**
 * The languages the product speaks. `profiles.language` holds one of these
 * (a CHECK constraint since LP3-01), and so does the web's locale cookie.
 *
 * A locale changes how a value is SHOWN and how a typed one is READ — never
 * what is stored or sent: the wire carries JSON numbers, ISO dates and the
 * canonical vocabularies (`PERIOD_VALUES`, `CATEGORIES`) in every locale (D15).
 */
export const SUPPORTED_LOCALES = ['en', 'tr'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'en';

/**
 * The BCP 47 tag each locale formats numbers and dates with. English is
 * British English — a UK product, and what every screen formatted with before
 * LP3-01 (`'en-GB'`).
 */
export const LOCALE_FORMAT_TAGS: Readonly<Record<Locale, string>> = Object.freeze({
  en: 'en-GB',
  tr: 'tr-TR',
});

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/** PATCH /api/v1/me/preferences — the caller's own preferences. */
export interface UpdatePreferencesRequest {
  language: Locale;
}

/** How a password came to be set from an email link (`pre-g5-security-hardening`). */
export const PASSWORD_SET_FLOWS = ['invite', 'recovery'] as const;
export type PasswordSetFlow = (typeof PASSWORD_SET_FLOWS)[number];

/**
 * `POST /me/password-set`: the web records that Auth accepted a new password
 * from the set-password screen, so the account's own audit trail shows it
 * (`password_set`). Self-reported, about the caller's own account only.
 */
export interface RecordPasswordSetRequest {
  flow: PasswordSetFlow;
  /** One id per password change, kept through the web's repeats, so a repeat
   *  whose first try was recorded but whose answer was lost writes no second
   *  row (Codex review). A UUID. */
  changeId: string;
}

// ---------------------------------------------------------------------------
// Users and invitations (LP4-01)
// ---------------------------------------------------------------------------

/**
 * Where an invitation stands. `pending` until the Auth user exists and the
 * email went out, `sent` after, `accepted` once the invitee opened a valid
 * link, `revoked` when the account was disabled before that.
 */
export const INVITATION_STATUSES = ['pending', 'sent', 'accepted', 'revoked'] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

/** The step a failed delivery stopped at: creating the Auth user (or its
 *  link), or sending the email. */
export type InvitationErrorStep = 'auth' | 'email';

export interface InvitationStateDTO {
  status: InvitationStatus;
  /** The email's language, chosen by the inviter (D16). */
  language: Locale;
  attempts: number;
  /** Set while the last delivery attempt failed; a re-send retries it. */
  lastErrorStep: InvitationErrorStep | null;
  /** A short machine code (e.g. `smtp_failed`), never a provider's message. */
  lastErrorCode: string | null;
  lastAttemptAt: string | null;
  sentAt: string | null;
  acceptedAt: string | null;
  /**
   * PR2: the end of the latest generation's validity (seven days from its
   * issuance); null for a legacy generation, whose Auth link kept its own
   * lifetime, and when nothing was issued.
   */
  expiresAt?: string | null;
  /** PR2: the latest generation's state (`expired` once past `expiresAt`). */
  issuanceState?: InvitationIssuanceState | null;
}

/** `disabled` wins; then `invited` until the invitation is accepted. */
export type UserAccountStatus = 'active' | 'invited' | 'disabled';

/** One member of the caller's organisation, as GET /api/v1/users lists it. */
export interface UserSummaryDTO {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  language: Locale;
  status: UserAccountStatus;
  /** Granted companies — super_admin and standard_user only; empty for the
   *  organisation-wide roles. A super_admin reader sees only the grants
   *  inside its own companies. Each row states its `kind`: the main or
   *  assigned company, or a company of a central reporter grant. */
  access: UserAccessRowDTO[];
  disabledAt: string | null;
  /** The account's enabled state has not reached Supabase Auth yet (K4); the
   *  API refuses it either way, and `pnpm onboarding reconcile` retries. */
  authSyncPending: boolean;
  /** Null for accounts that were never invited (seeded ones). */
  invitation: InvitationStateDTO | null;
  /** When this organisation's membership began (PR2 review #7): the users lists' sort key, never the identity's own creation. */
  createdAt: string;
}

/** Account lifecycle is independent of effective access in the selected view. */
export interface ListedUserDTO extends UserSummaryDTO {
  accessState: 'active' | 'invited' | 'disabled' | 'access_removed' | 'no_access';
  withdrawals: NonNullable<import('./organisations').MembershipRowDTO['removal']>[];
}

/** GET /api/v1/users — newest first, keyset-paged (`CursorPage`). */
export type ListUsersParams = CursorPageParams;

/** POST /api/v1/users/invitations */
export interface InviteUserRequest {
  email: string;
  fullName: string;
  role: UserRole;
  /** The invitation email's language (D16); also the account's first UI language. */
  language: Locale;
  /** The companies the role is held in (with a standard user's categories);
   *  none for an organisation-wide role. */
  access?: UserAccessGrantDTO[];
  /** phase3 (design D5): for an address that already holds another role in a
   *  named company (or an organisation-wide role), the masterkey's confirmed
   *  replacement. Without it such an invitation is refused
   *  `membership_role_conflict`. */
  replaceRole?: boolean;
}

/** PATCH /api/v1/users/:id/role */
export interface UpdateUserRoleRequest {
  role: UserRole;
}

/** PUT /api/v1/users/:id/access — the complete set within the actor's own
 *  scope; super_admin and standard_user targets only. Grants outside the
 *  actor's scope are neither returned nor touched. */
export interface ReplaceUserAccessRequest {
  access: UserAccessGrantDTO[];
  /** PR2 review (P1): the person's ASSIGNED company rows (central reporter
   *  grant rows excluded) as the caller read them when the edit began. When
   *  present, a save whose rows within the caller's view differ from these
   *  now (categories compared as sets) is refused 409 `access_changed`,
   *  nothing written. Absent: no such check. */
  expectedAccess?: ExpectedUserAccessRow[];
}

/** One assigned company row a `ReplaceUserAccessRequest` was based on. A
 *  super_admin's row carries no categories. */
export interface ExpectedUserAccessRow {
  subsidiaryId: string;
  role: CompanyRole;
  categories: Category[];
}

/** POST /api/v1/auth/password-reset — public; always 202, whatever the
 *  address. The email goes out in the account's own language (D16). */
export interface PasswordResetRequest {
  email: string;
}

/** The consents the product records (the `consents` table's `kind`). */
// `kvkk_registration` also marks an account as self-registered: with no
// inviter, it is what words the invitation email and what lets registration
// re-send it. Never record this kind for an account that did not register.
export const CONSENT_KINDS = ['kvkk_registration', 'kvkk_disclosure', 'kvkk_explicit_consent'] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/**
 * The version of the KVKK notice the registration page shows; the text itself
 * is in the web catalogues (`auth.register.notice`). Every consent row stores
 * the version it was given against, so a change of text is a new version here
 * in the same change — never an edit under an old one.
 *
 * PLACEHOLDER: the reviewed notice has not been written yet. While the version
 * starts with `placeholder-`, the page labels the text as a placeholder and the
 * API refuses to enable registration unless the environment explicitly allows
 * a placeholder notice (`REGISTRATION_ALLOW_PLACEHOLDER_CONSENT`).
 */
export const REGISTRATION_CONSENT_VERSION = 'placeholder-1';

/** Whether a notice version is a placeholder, not a reviewed text. */
export function isPlaceholderConsentVersion(version: string): boolean {
  return version.startsWith('placeholder-');
}

/** The registration code's shape: exactly five letters or digits, compared
 *  case-sensitively (owner decision 2026-11-11). */
export const REGISTRATION_CODE_PATTERN = /^[A-Za-z0-9]{5}$/;

/** The shortest company name a registration accepts: the new organisation's
 *  default subsidiary carries it, and a subsidiary's legal name needs two
 *  characters (UAT round 2, K1). */
export const REGISTRATION_COMPANY_NAME_MIN = 2;

/** The longest value each typed registration field may hold. */
export const REGISTRATION_FIELD_MAX = Object.freeze({
  firstName: 100,
  lastName: 100,
  companyName: 200,
  jobTitle: 100,
  email: 254,
});

/** GET /api/v1/auth/registration — public. 200 while registration is enabled
 *  in the environment, 404 `registration_unavailable` otherwise. */
export interface RegistrationStatus {
  notices?: import('./organisations').PublishedNoticeDTO[];
  consentVersion: string;
  consentIsPlaceholder: boolean;
}

/**
 * POST /api/v1/auth/registration — public. Creates an organisation and its
 * first `masterkey`, and emails the invitation. 202 with no body for every
 * address once the code is right — new, invited or active — so the answer
 * never says whether an address has an account; 403
 * `registration_code_invalid` for a wrong code.
 */
export interface RegistrationRequest {
  notices?: import('./organisations').AcceptNoticeRequest[];
  firstName: string;
  lastName: string;
  /** The organisation's legal name. */
  companyName: string;
  /** The person's job title, not the company's trade name. */
  jobTitle: string;
  email: string;
  registrationCode: string;
  /** The KVKK notice was accepted — nothing else is a registration. */
  consent: true;
  /** The notice version the form showed (`RegistrationStatus.consentVersion`). */
  consentVersion: string;
  /** The form's language: the invitation email's and the account's first. */
  language: Locale;
}

// ---------------------------------------------------------------------------
// API contract types (backend <-> frontend) — Milestone 1 vertical slice
// ---------------------------------------------------------------------------

/** Authenticated user as returned by GET /api/v1/me */
/**
 * The request header naming the membership a request acts under (phase3
 * design D3): a company id, or `CENTRAL_REPORTER_MEMBERSHIP`. The web sends it
 * on every request once a company is selected. A person with more than one
 * membership must name one (`company_selection_required`); with one it may be
 * left out. For a masterkey or an auditor it chooses the company the company
 * screens show, and the root company (or none) the whole organisation.
 */
export const MEMBERSHIP_HEADER = 'X-TonyAI-Membership';
/** The header value of the central reporter membership ("Merkezi raportör"). */
export const CENTRAL_REPORTER_MEMBERSHIP = 'central_reporter';
/**
 * The request header (`true`) with which a client asks `GET /me` and
 * `PATCH /me/preferences` for a super admin's inherited companies as well
 * (LP4-10, change 01). Without it `memberships` lists the stored ones and, when
 * it is selected, the inherited one alone. A web from before the change does
 * not send it: that web answers a refused selection by opening the default
 * company, so it is offered no company an older API would refuse.
 */
export const INHERITED_COMPANIES_HEADER = 'X-TonyAI-Inherited-Companies';

/**
 * One membership of the signed-in person (`GET /me`; phase3 design D4): a
 * company with the role held there, the central reporter membership, or, for
 * a masterkey or an auditor, one company of the organisation that holds
 * records, with the organisation-wide role.
 */
export interface MembershipDTO {
  /** The `MEMBERSHIP_HEADER` value that selects it. */
  key: string;
  kind: 'company' | 'central_reporter';
  /** The company; null for the central reporter membership. */
  subsidiaryId: string | null;
  /** The company's short name (its trading name, else its legal name); null
   *  for the central reporter membership. */
  shortName: string | null;
  /** Whether the company has a logo, read from `GET /subsidiaries/:id/logo`
   *  (the picker shows the initials otherwise). */
  hasLogo: boolean;
  /** The role the person acts with under it: the company role, the
   *  organisation-wide role, or for the central reporter membership the role
   *  the grant names (which gives entry and nothing more). */
  role: UserRole;
  /** For an organisation-wide role: the root company, whose selection shows
   *  the whole organisation. */
  root: boolean;
  /** The company whose stored assignment gives the authority: its own id for a
   *  role held there, an assigned company above it for a super admin's
   *  inherited company; null for the other kinds. Absent from an older API. */
  authorityRootId?: string | null;
}

/** A category a central reporter enters for a company, closed for that
 *  company's own standard users (phase3 design D7). */
export interface ClosedCategoryDTO {
  subsidiaryId: string;
  categories: Category[];
}

export interface AuthUser {
  pendingNotices?: import('./organisations').PublishedNoticeDTO[];
  id: string;
  email: string;
  fullName: string;
  /** The role the answer was given under: the selected membership's (a company
   *  role, or `standard_user` under the central reporter membership), the
   *  organisation-wide role, or with no selection the account's own. */
  role: UserRole;
  organisationId: string | null;
  accessibleSubsidiaryIds: string[];
  /** Every membership the person may select (phase3 design D4). */
  memberships: MembershipDTO[];
  /** The membership this answer was read under (its `key`), or null when none
   *  is selected and the person has several. */
  selectedMembership: string | null;
  /** The authority root of `selectedMembership` (`MembershipDTO.authorityRootId`),
   *  stated here because a retired selection has no tile; null for the other
   *  kinds and no selection. Absent from an older API. */
  selectedAuthorityRoot?: string | null;
  /** The categories closed for the caller under the selected company
   *  membership because a central reporter enters them (a standard user's
   *  data entry shows a notice for each); empty otherwise. */
  closedCategories: ClosedCategoryDTO[];
  /** The caller's own grants with their categories (`GET /me`): lists for a
   *  super_admin and a standard user, empty for the organisation-wide roles.
   *  Each row states its `kind` (a central reporter grant's companies are
   *  `central_reporter`). */
  access: UserAccessRowDTO[];
  /** The UI language the user chose — `en` until they choose. */
  language: Locale;
  theme: string;
  /**
   * phase3-round2-foundation: every organisation the person may select
   * (`ORGANISATION_HEADER`) — empty for an identity with no active membership,
   * which reads no tenant data. Always sent from this release; optional so a
   * client stays compatible with an API from before it.
   */
  organisations?: OrganisationContextDTO[];
  /** The organisation this answer was read in; null with none or several and none named. */
  selectedOrganisationId?: string | null;
  /** A masterkey of an organisation whose setup is not finished: the web holds
   *  them on the setup wizard (INC-2.6 §7.1; inc26-central-reporter-onboarding
   *  D8, D9). False for every other role and every finished organisation. */
  onboardingPending: boolean;
}

/** Subsidiary row as returned/accepted by the API (DB-shaped, not the UI view model). */
export interface SubsidiaryDTO {
  id: string;
  organisationId: string;
  legalName: string;
  tradingName: string | null;
  location: string | null;
  geographyCode: string;
  businessArea: string | null;
  sector: string | null;
  /**
   * The OPERATIONAL reporting contact for this entity — who to reach about its
   * data. In ISO 14064-1 §9.3.1 terms this is the preparer/coordinator, and it
   * is explicitly NOT the "responsible party" of ISO 14064-3, i.e. whoever
   * signs off the GHG assertion.
   *
   * Named now because the distinction is cheap to state and expensive to
   * recover: TonyAI already encodes it in the workflow (`data_entry` prepares,
   * `masterkey` or `consultant` approves), but this record carries no role, so once UAT
   * testers start filling it — some meaning "who to chase for data", others
   * meaning "who signs it off" — no migration could tell the two apart. A
   * future `responsibleParty*` field is then an addition, not a reinterpretation.
   *
   * Current state, not history: an inventory is per-period but this column is
   * not, so a report that ever prints the contact would show today's person
   * against an older year. Nothing reads it that way today — the only consumer
   * renders it as "responsible" in the tracking matrix.
   *
   * `designatedPerson` predates the other two and had no write path until WP16,
   * which is why every seeded row said the literal string "Seed Admin".
   */
  designatedPerson: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  reportingStatus: SubsidiaryStatus;
  includedScopes: number[];
  /** How this subsidiary's completeness is measured (WP17). */
  trackingGranularity: TrackingGranularity;
  /**
   * The node's parent in the group tree (inc26-group-tree), answered ONLY when
   * the parent is in the caller's accessible set and `null` otherwise — a
   * reader granted a child but not its parent learns nothing of the parent,
   * not even its id (design D4). Stored `null` only for the root.
   */
  parentId: string | null;
  /** Fixed at creation. */
  nodeType: NodeType;
  /** `associate` only on a `company` or `child_company`, set by a masterkey. */
  control: ControlKind;
  /** 0–100, optional, and enters no figure, total, roll-up or rule (§2 inert). */
  sharePercent: number | null;
  naceCode: string | null;
  /** The role that created the node through the product; null for a node
   *  carried over from before the tree, or written by an earlier version. */
  createdByRole: UserRole | null;
  /**
   * When a masterkey retired the company from future selection and entry
   * (phase3-round2 PR2, `tree.restructure`), ISO 8601; null while it is
   * active. A retired company is still answered by `GET /subsidiaries` and
   * `GET /subsidiaries/:id` — its records, reports and history keep it — but
   * no picker for selection or new entry may offer it, `GET /me` no longer
   * offers its tile, and the database refuses a new record on it (TA019,
   * `entity_closed_to_data_entry`).
   */
  retiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Upper bound on locations supplied in ONE subsidiary create.
 *
 * A transaction bound, not a product one: each location is two sequential
 * statements inside a single interactive transaction, so a large array becomes
 * thousands of round trips. Measured — 2000 locations ran in ~1s locally, but
 * at a managed database's 5-15ms RTT the same payload takes 20-60s and blows
 * Prisma's default 5s timeout while holding a pooled connection.
 *
 * Here rather than in the API's DTO so the create form can enforce the same
 * number. A cap the client cannot see is a 400 that arrives after the user has
 * already typed the rows.
 */
export const MAX_LOCATIONS_PER_CREATE = 50;

/** A node's fields, but its geography (see `CreateSubsidiaryInput`). */
export interface CreateSubsidiaryFields {
  legalName: string;
  tradingName?: string | null;
  location?: string | null;
  /** Required, and priced, for every node but a sector group, which takes its
   *  parent's (D10) — `CreateSubsidiaryInput` states which. */
  geographyCode?: string;
  businessArea?: string | null;
  sector?: string | null;
  designatedPerson?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  /** Defaults to `active`; `pending` is never written (Phase 3, item 08). */
  reportingStatus?: WritableSubsidiaryStatus;
  includedScopes?: number[];
  /**
   * Defaults to `subsidiary`. Setting `location` requires at least one
   * location — supplied inline here, or already present when this arrives via
   * PATCH — because the denominator is `locations × 12` and a zero multiplier
   * makes a subsidiary with no data whatsoever read as complete.
   */
  trackingGranularity?: TrackingGranularity;
  /**
   * The parent node (inc26-group-tree). Omitted: the node is stored as a
   * `company` under the organisation's root, or as the root (a `holding`)
   * when the organisation has none (RD14). A parent the caller cannot read
   * answers `subsidiary_not_found`.
   */
  parentId?: string | null;
  /** Defaults to `company` (or `holding` for an organisation's first node).
   *  On PATCH it is accepted only unchanged: a different type answers
   *  `node_type_fixed`. */
  nodeType?: NodeType;
  /** Defaults to `controlled`. No write sets `associate` any more (Phase 3,
   *  item 08); a masterkey may still set a stored associate to `controlled`.
   *  A share percent is no longer written: `SubsidiaryDTO.sharePercent` reads a
   *  stored one. */
  control?: 'controlled';
  naceCode?: string | null;
  /**
   * Operational locations to create with the subsidiary, in one transaction.
   *
   * Note the neighbour: `location` (singular, above) is a free-text address
   * line on the subsidiary itself and has nothing to do with these rows. They
   * are one keystroke apart, so read the plural as "the `locations` table".
   *
   * Optional here even though the create FORM requires at least one — making it
   * mandatory would be a breaking change for every existing caller, and a
   * holding entity with no distinct site is a real thing.
   */
  locations?: CreateSubsidiaryLocationInput[];
}

/**
 * `locations` is omitted deliberately. `PATCH /subsidiaries/:id` rejects it with
 * a 400 (`UpdateSubsidiaryDto` is hand-written, not derived), so leaving it in
 * would let a typed client write code that compiles and fails at runtime —
 * especially easy here, where `location` and `locations` are one keystroke
 * apart. Locations are managed through `/locations`.
 */
/**
 * `POST /subsidiaries`: a geography is required of every node but a sector
 * group, which takes its parent's whatever is sent (D10) — the type says so,
 * as the API's validation does (owner's sixth review of WP7, P3).
 */
export type CreateSubsidiaryInput = CreateSubsidiaryFields &
  (
    | { nodeType: 'sector_group'; geographyCode?: string }
    | { nodeType?: Exclude<NodeType, 'sector_group'>; geographyCode: string }
  );

export type UpdateSubsidiaryInput = Omit<Partial<CreateSubsidiaryFields>, 'locations'>;

/** What can stand in the way of deleting a subsidiary (`SubsidiarySummaryDTO`). */
export const SUBSIDIARY_BLOCKER_KINDS = [
  'terminalRecords',
  'frozenBoundaryVersions',
  'reviewRecords',
  'openRecords',
  'locationsHoldingForeignRecords',
  'periodLocks',
  'targets',
  'denominators',
  'openBoundaryVersions',
  /** inc26-group-tree (RD9): a child node, and any facility, now block. */
  'children',
  'locations',
  /** inc26-central-reporter-onboarding (C6): records of other companies name
   *  this company as their reporting entity. Checked in the delete only. */
  'reportedRecords',
  /** (B2) the company is a central reporter's main company. Delete only. */
  'centralReporters',
  /** inc28-fuel-bulk: rows of uploaded fuel files of the company, never
   *  deleted (C14), so the company stays. Organisation-wide readers and the
   *  delete only. */
  'fuelRows',
  /** inc28-fuel-bulk: fuel accounts mapped or proposed to the company; a
   *  masterkey changes or withdraws each mapping first. Organisation-wide
   *  readers and the delete only. */
  'fuelAccounts',
] as const;
export type SubsidiaryBlockerKind = (typeof SUBSIDIARY_BLOCKER_KINDS)[number];

/** What blocks ticking associate on a company (`control_change_blocked`, RD3). */
export const CONTROL_CHANGE_BLOCKER_KINDS = ['records', 'assignments', 'children', 'boundaryDeclarations'] as const;
export type ControlChangeBlockerKind = (typeof CONTROL_CHANGE_BLOCKER_KINDS)[number];

export interface SubsidiaryBlockerCount {
  kind: SubsidiaryBlockerKind;
  count: number;
}

/**
 * Everything hanging off one subsidiary, counted server-side.
 *
 * Two jobs, both of which the API could not do before. First, showing "36
 * records" without downloading 36 records — `GET /activity-records` is not
 * paginated. Second, answering *why* a subsidiary cannot be deleted: the delete
 * guard computes exactly these counts, but until now the only way to see them
 * was to attempt the DELETE and read the 409.
 *
 * `hasBlockingDependents` is therefore computed from the same counts the guard
 * uses, and deliberately not re-derived by callers — a UI that decided for
 * itself would eventually disagree with the endpoint that actually refuses.
 *
 * It is a SNAPSHOT, not a promise. Sharing the counting function does not share
 * the transaction: `remove()` counts inside its delete transaction behind a row
 * lock, while this endpoint issues seven independent reads under READ
 * COMMITTED. A record moving `draft → submitted` between two of them can be
 * counted twice or not at all, so a caller can be told there are no blockers
 * and still get a 409. **The 409 is authoritative**; treat this as a display
 * value and let the refusal be the gate.
 */
export interface SubsidiarySummaryDTO {
  subsidiaryId: string;
  /** A blocker since inc26-group-tree (RD9): a company with a facility is not
   *  deleted, and a delete no longer removes its facilities. */
  locations: number;
  /** Child nodes in the group tree; a blocker. */
  children: number;
  /** `approved`, `locked` or `voided` — these can never be deleted, at any
   *  point. A voided record is included because it is the only trace that a
   *  figure was withdrawn, and a subsidiary delete would cascade it away. */
  terminalRecords: number;
  /** `submitted`/`under_review` — a reviewer can send them back, and then they can. */
  reviewRecords: number;
  /** `draft`/`rejected` — still the author's to remove. */
  openRecords: number;
  periodLocks: number;
  targets: number;
  denominators: number;
  /**
   * Why a delete would be refused, in the words the 409 itself uses.
   *
   * Composed by the same function that builds the refusal message, so the panel
   * explaining the block and the endpoint enforcing it cannot describe the same
   * rule two different ways. Empty when nothing blocks.
   *
   * A terminal-records refusal is a single sentence (the subsidiary stays, and
   * `reportingStatus: 'inactive'` is how it is retired); everything else is one
   * short phrase per remaining dependent, in the order they should be cleared.
   */
  blockers: string[];
  /**
   * The same refusal as facts a screen words in its own language (LP4-04
   * slice 2 PR C): one entry per dependent `blockers` names, in the same
   * order, each with its count. A `terminalRecords` or
   * `frozenBoundaryVersions` entry stands alone, as its sentence does.
   */
  blockerCounts: SubsidiaryBlockerCount[];
  /**
   * True while anything above still hangs off the subsidiary — a statement
   * about DEPENDENCIES only.
   *
   * It deliberately does NOT say "deletable". `remove()` runs `assertCanWrite`
   * first, so a non-masterkey caller with an empty subsidiary would have been
   * told `deletable: true` and then refused with 403. Encoding an authorisation
   * outcome here would also make the same subsidiary answer differently per
   * caller, which is worse than useless for caching.
   */
  hasBlockingDependents: boolean;
}

// ---------------------------------------------------------------------------
// Operational locations (FR §1.1: Holding > Subsidiary > Location).
// DB-shaped API types — distinct from the legacy mock `Location` view model.
// Activity records still attach to subsidiaries; binding them to locations
// (incl. per-location geographyCode) is a separate roadmap item.
// ---------------------------------------------------------------------------

/** An operational location as returned/accepted by the API. */
export interface LocationDTO {
  closure?: import("./dashboard-administration").LocationClosure;
  id: string;
  subsidiaryId: string;
  name: string;
  /** Determines the emission factor when a record targets this location (data_entry_page.md §5.2). */
  geographyCode: string;
  address: string | null;
  authorizedPerson: string | null;
  /** Facility type (inc26-group-tree, RD12); null for a facility stored
   *  without one, which stays valid. Required of a new one (Phase 3, item 09). */
  locationType: LocationType | null;
  /** Optional city (Phase 3, item 09). */
  city: string | null;
  /**
   * When the location was retired, ISO 8601; null while it is active
   * (phase3-round2). `GET /locations` omits a retired location, and every
   * location of a retired company, unless `includeRetired=true` asks for
   * history; `GET /locations/:id` answers it either way. The database refuses
   * a new record on it (TA019, `entity_closed_to_data_entry`).
   */
  retiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Everything that describes WHAT a location is. The base, on purpose.
 *
 * `CreateLocationInput` extends this with the one field that describes how a
 * location ATTACHES to a parent, and the nested form used by
 * `POST /subsidiaries` is this type unchanged.
 *
 * The derivation used to run the other way — the nested type was
 * `Omit<CreateLocationInput, 'subsidiaryId'>` — which made the two edits
 * indistinguishable. A field added to describe a location would silently reach
 * the nested input, a web caller would compile code that sends it, and the API
 * would answer `400 property … should not exist` and fail the ENTIRE subsidiary
 * create. That is the same failure class already fixed for
 * `UpdateSubsidiaryInput`; it was simply left latent in the opposite direction.
 *
 * Inverted, the two kinds of change are distinguishable: add a field here and
 * both forms get it; add one to the extension and only the standalone endpoint
 * does.
 */
export interface CreateSubsidiaryLocationInput {
  name: string;
  /** Optional since Phase 3 (item 09): a facility created without one takes
   *  its company's geography. */
  geographyCode?: string;
  address?: string | null;
  authorizedPerson?: string | null;
  /** Required of a new facility (Phase 3, item 09): one of the offered types. */
  locationType: OfferedLocationType;
  city?: string | null;
}

export type CreateLocationInput = CreateSubsidiaryLocationInput & {
  subsidiaryId: string;
};

/** `subsidiaryId` is immutable — a location cannot move between subsidiaries.
 *  A stored facility without a type is saved without choosing one. */
export type UpdateLocationInput = Partial<Omit<CreateSubsidiaryLocationInput, 'locationType'>> & {
  locationType?: OfferedLocationType | null;
};

/** Dashboard KPI summary returned by GET /api/v1/kpi */
export interface DashboardKpi {
  totalSubsidiaries: number;
  activeSubsidiaries: number;
  pendingSubsidiaries: number;
  /** Operational locations across the caller's accessible subsidiaries. */
  totalLocations: number;
  geographyBreakdown: { geographyCode: string; count: number }[];
}

export const GEOGRAPHY_CODES = ['UK', 'TR', 'EU'] as const;
export type GeographyCode = typeof GEOGRAPHY_CODES[number];

/**
 * Human names for the geography codes.
 *
 * Round-1 DE-6 reported "Turkey is not an option" while `TR` was there all
 * along — a two-letter code is not a country to the person reading it. Pickers
 * render the label; tables, the audit trail and the geography-change
 * confirmation keep the CODE, because that is what is stored, snapshotted and
 * asserted on.
 */
export const GEOGRAPHY_LABELS: Record<GeographyCode, string> = {
  UK: 'United Kingdom',
  TR: 'Türkiye',
  EU: 'European Union',
};

/**
 * The geographies offered when creating something new (round-1 DE-7).
 *
 * `EU` is HIDDEN, not deleted: the seeded Munich subsidiary resolves its
 * electricity factor through it, and removing the code would make new records
 * for that entity impossible. It stays valid at the API, in the factor table and
 * on every existing record.
 */
export const SELECTABLE_GEOGRAPHY_CODES: readonly GeographyCode[] = ['UK', 'TR'];

/**
 * The options a geography picker should show, given what is currently selected.
 *
 * A Radix Select bound to a value with no matching item renders a BLANK trigger
 * — no error, no placeholder — so hiding `EU` while an EU entity is open would
 * silently empty the control on the one screen where you can change it. Keeping
 * the current value in the list is what makes "hidden, not deleted" true for the
 * user and not just for the database.
 *
 * Takes SEVERAL codes because the live form value is not enough: change EU to UK
 * by mistake and EU would drop out of the list, leaving Cancel — which discards
 * every other edit in the dialog — as the only way back. Pass the persisted
 * value alongside the form's so the choice stays reversible in place.
 */
export function geographyOptions(
  ...current: (string | null | undefined)[]
): string[] {
  const base: string[] = [...SELECTABLE_GEOGRAPHY_CODES];
  for (const code of current) {
    // Any non-empty code is rescued, not just the three we know: the guard
    // exists to stop a stored value blanking its own control, and a code that
    // reached the database by some other route needs that more, not less.
    if (code && !base.includes(code)) base.push(code);
  }
  return base;
}

/** `Türkiye (TR)` — label for the reader, code so it stays greppable. */
export function geographyLabel(code: string): string {
  const name = GEOGRAPHY_LABELS[code as GeographyCode];
  return name ? `${name} (${code})` : code;
}

// ---------------------------------------------------------------------------
// Emission-factor library + calculation engine (Phase 1, PR1)
// ---------------------------------------------------------------------------

/** A single emission factor as returned by GET /api/v1/factors. Reference data. */
export interface EmissionFactorDTO {
  id: string;
  category: string;
  geographyCode: string;
  reportingYear: number;
  scope: number;
  factorValue: number;
  factorUnit: string;
  normalizedUnit: string;
  methodology: string;
  source: string;
  version: string;
  createdAt: string;
  updatedAt: string;
}

/** Body of POST /api/v1/calculations/preview. */
export interface CalculationInput {
  category: string;
  /**
   * The record's activity type, so a preview prices the same fuel or gas the
   * saved record will (see `CreateActivityRecordInput.activityType`). Do not
   * send it before LP3-03's schema change lands: until then the API refuses
   * it as an unknown property.
   */
  activityType?: string | null;
  geographyCode: string;
  reportingYear: number;
  value: number;
  unit: string;
  /** The record's period: the capacity method prices a yearly leak (D7). */
  reportingPeriod?: string | null;
  /** The record's per-record inputs (LP4-02, D3). */
  parameters?: RecordParameters | null;
  /**
   * The record's company (calc-engine-v2-1-conformance): TR gas-network
   * leakage is priced with its network gas composition for the year
   * (specification v2.1 §2.4). A preview that names none is priced with the
   * release's default; the API refuses a company the caller cannot reach.
   */
  subsidiaryId?: string | null;
}

export type CalculationPreviewInput = Omit<CalculationInput, 'parameters'> & {
  parameters?: RecordParameters | { equipment: readonly EquipmentLineInput[] } | null;
};

/**
 * Result of a preview calculation. Carries the full factor snapshot so the
 * historic result is reproducible even after a newer factor version is added.
 */
export interface CalculationResult {
  category: string;
  geographyCode: string;
  reportingYear: number;
  scope: number;
  /** Raw activity input as submitted. */
  inputValue: number;
  inputUnit: string;
  /** Value after unit normalization (e.g. m³ -> kWh). */
  normalizedValue: number;
  normalizedUnit: string;
  /** true when a unit conversion was applied during normalization. */
  conversionApplied: boolean;
  /** The multiplier applied, and where it comes from. Optional because records
   *  written before WP15 have neither, and because a passthrough has nothing to
   *  record. `conversionApplied` on its own could not answer "converted HOW?",
   *  which is the question an auditor actually asks. */
  conversionFactor?: number;
  conversionBasis?: string;
  kgCo2e: number;
  tCo2e: number;
  // Factor traceability snapshot (see calculation_logic.md §5).
  factorId: string;
  factorValue: number;
  factorUnit: string;
  methodology: string;
  source: string;
  version: string;
}

/**
 * The snapshot written when a record's category is INVOICE-TRACKED but has no
 * seeded emission factor — today that is `Water` alone (WP17 / round-1 DASH-3).
 *
 * Why this exists: completeness is measured in invoices, not in tonnes. The
 * product owner's rule counts one water invoice per location per month, so the
 * record has to be storable; but no authoritative water factor exists, and
 * inventing one is forbidden. So the record is stored and the snapshot says,
 * in the row itself, that no figure was produced and why.
 *
 * What is deliberately ABSENT is the point of the type:
 * - no `tCo2e` / `kgCo2e` — a missing number must not be readable as zero, and
 *   every consumer already guards with `Number.isFinite`, so an absent field
 *   drops out of sums instead of deflating them.
 * - no factor fields — there is no factor to be traceable to.
 * - **no `normalizedValue` / `normalizedUnit`.** Normalization exists to reach
 *   the unit a factor expects; with no factor there is no target, and running it
 *   anyway would be actively wrong here: `normalize()` is category-blind and
 *   turns any `cubic_metres` into kWh at the natural-gas calorific multiplier,
 *   so 100 m³ of WATER would have been frozen into the record as 1,136 kWh.
 *   The raw input is kept exactly as submitted.
 *
 * There is no `calculated: false` discriminant on purpose: the 100+ snapshots
 * already in the database were written before this type existed, so a required
 * flag would make every historic row read as uncalculated. `isCalculated()`
 * keys on `factorId`, which every real snapshot has always carried.
 */
export interface UncalculatedSnapshot {
  /**
   * Schema tag for THIS shape only.
   *
   * Added at introduction because it is free here and expensive later: no row
   * written before WP17 is uncalculated, so unlike `CalculationResult` this side
   * of the union can require a version from its first row. `CalculationResult`
   * deliberately does not have one — retrofitting a required field there would
   * misdescribe every historic snapshot.
   */
  snapshotSchema: 1;
  category: string;
  geographyCode: string;
  reportingYear: number;
  /** From CATEGORY_SCOPE_MAP — a factor would normally supply this. */
  scope: number;
  /** Raw activity input as submitted, un-normalised (see above). */
  inputValue: number;
  inputUnit: string;
  /** Machine-readable cause, so a UI can branch without parsing prose. */
  reasonCode: UncalculatedReasonCode;
  /** Human-readable cause, rendered verbatim to the user. */
  reason: string;
}

/**
 * Why a record carries no figure. Exported as a named type because both apps
 * will switch on it; widening an inline literal later would be a breaking
 * change in two packages at once.
 */
export type UncalculatedReasonCode = 'no_emission_factor';

/**
 * What an activity record's immutable `calculation` column can hold. A record
 * either has a full factor-backed result — the untagged pre-LP3-03 shape, or
 * the provenance-carrying `CalculationResultV2` every new calculation writes —
 * or an explicit statement that no figure was produced.
 *
 * Historic snapshots are never rewritten (LP3-03): a reader handles all three.
 * `CalculationResultV2` extends `CalculationResult`, so every existing reader
 * of the flat fields keeps working on both.
 */
export type ActivityCalculationSnapshot =
  | CalculationResult
  | CalculationResultV2
  | CalculationResultV3
  | UncalculatedSnapshot;

/**
 * True when the snapshot carries a real, factor-backed emissions figure.
 *
 * **This is the single rule.** An earlier cut of WP17 used this on the display
 * paths but `Number.isFinite(tCo2e)` alone in the aggregations, to keep any
 * hypothetical legacy row counting exactly as before. The two disagree on
 * precisely one shape — a figure with no factor id — and that shape would have
 * counted its tonnes into the dashboard totals and printed its number in the
 * report ledger while every screen rendered it as "Not calculated": the mirror
 * image of the misstatement this type exists to prevent. Measured against the
 * database before deleting the second rule: 102 rows, 0 without `factorId`,
 * 0 in the disagreeing set. There was nothing to preserve.
 *
 * Keyed on `factorId` rather than a discriminant flag so it is correct for rows
 * written before `UncalculatedSnapshot` existed — see the note on that type.
 * `tCo2e` is checked too so the predicate fails SAFE: a malformed or
 * JSON-round-tripped snapshot (`NaN` serialises to `null`) narrows to "no
 * figure" instead of reaching a formatter that would throw on it.
 */
export function isCalculated(
  snapshot: ActivityCalculationSnapshot | null | undefined,
): snapshot is CalculationResult {
  const candidate = snapshot as CalculationResult | null | undefined;
  return (
    !!candidate &&
    typeof candidate.factorId === 'string' &&
    candidate.factorId.length > 0 &&
    Number.isFinite(candidate.tCo2e)
  );
}

/**
 * True when the snapshot explicitly records that no figure was produced.
 *
 * Not simply `!isCalculated(...)`: that folds in a third case — a snapshot that
 * is neither, i.e. malformed — and the display paths should be able to tell
 * "the API said why" from "this row is broken". Keyed on `reasonCode`, which is
 * required on the shape this codebase writes.
 */
export function isUncalculated(
  snapshot: ActivityCalculationSnapshot | null | undefined,
): snapshot is UncalculatedSnapshot {
  return (
    !!snapshot &&
    typeof (snapshot as UncalculatedSnapshot).reasonCode === 'string'
  );
}

// ---------------------------------------------------------------------------
// Factor model (LP3-03) — releases, dimensions, provenance, coverage
// ---------------------------------------------------------------------------
//
// The contract the engine (LP3-03's schema PR), the factor import (LP4-02) and
// the coverage report (LP3-04) share. Structural only: it holds no factor
// value, and nothing here may ever supply one.

/**
 * Where a release stands. A release — one publication, loaded whole — carries
 * the status, and its factors and conversions inherit it.
 *
 * - `authoritative` — loaded from a cited publication with its provenance
 *   (LP4-02). The only status production calculates from.
 * - `placeholder` — not sourced: the prototype demo values. Calculated only
 *   where the API runs with `ALLOW_PLACEHOLDER_FACTORS=true` (local dev, CI),
 *   named as such in every snapshot, and refused everywhere else (owner
 *   decision K3, 2026-10-04).
 * - `fixture` — written by a test run; ranked below placeholder and allowed
 *   wherever placeholders are.
 * - `withdrawn` — never resolves, but stays, because snapshots point at it.
 *   Withdrawing is the one change a loaded release accepts: an erratum is a
 *   NEW release with the next ordinal, never an edit.
 */
export const FACTOR_STATUSES = [
  'authoritative',
  'placeholder',
  'fixture',
  'withdrawn',
] as const;

export type FactorStatus = (typeof FACTOR_STATUSES)[number];

/**
 * Resolution rank. Among the candidates a calculation may use, the highest
 * rank wins before anything else is compared: an authoritative factor beats a
 * placeholder whatever their editions or ordinals say.
 */
export const FACTOR_STATUS_RANK: Readonly<Record<FactorStatus, number>> = {
  authoritative: 3,
  placeholder: 2,
  fixture: 1,
  withdrawn: 0,
};

/**
 * The two internal publishers, each by the one status it loads with — the
 * database pairs them the same way (`factor_releases_placeholder_publisher_check`,
 * `factor_releases_fixture_publisher_check`). Neither ever publishes an
 * authoritative release.
 */
export const INTERNAL_FACTOR_PUBLISHERS = Object.freeze({
  placeholder: 'TonyAI prototype',
  fixture: 'TonyAI test fixture',
} as const);

/**
 * The two real publishers of the TR factor package (LP4-02, decisions L6 and
 * 2026-11-05):
 * - IPCC: fuels, gases, GWPs, leak-rate parameters, reference calorific value.
 * - ETKB (the Turkish energy ministry): Turkish grid electricity.
 *
 * Their sources and licences are recorded in `docs/md_docs/Revision MD.md` §2.
 */
export const AUTHORITATIVE_FACTOR_PUBLISHERS = Object.freeze({
  ipcc: 'IPCC',
  etkb: 'ETKB',
} as const);

/**
 * The closed publisher registry: exactly the names the database's
 * `factor_releases_publisher_check` admits (a parity spec in `packages/db`
 * reads the latest migration that defines it). A look-alike name must not
 * become a second publisher, with its own ordinals and an "ambiguous" key, so
 * the import refuses an unregistered one before the database does.
 *
 * A real publisher joins this list and the CHECK in one change, and only with
 * its source and licence recorded by the owner (LP4-02, decision L6 of
 * 2026-10-11). Until then no authoritative release can be loaded. Append-only:
 * a registered name stays, because stored releases and every snapshot citing
 * them keep it. Frozen, being the import's default allow-list.
 */
export const FACTOR_PUBLISHERS = Object.freeze([
  INTERNAL_FACTOR_PUBLISHERS.placeholder,
  INTERNAL_FACTOR_PUBLISHERS.fixture,
  AUTHORITATIVE_FACTOR_PUBLISHERS.ipcc,
  AUTHORITATIVE_FACTOR_PUBLISHERS.etkb,
] as const);

export type FactorPublisher = (typeof FACTOR_PUBLISHERS)[number];

/**
 * The calorific-value basis an energy quantity is stated on. Gross (higher)
 * counts the latent heat of the water formed; net (lower) does not — about 10%
 * apart for natural gas, so a factor and the quantity it multiplies must be on
 * the same one. `not_applicable` for anything not an energy quantity of a fuel
 * (a litre of diesel, a kWh of grid electricity, a kg of refrigerant).
 */
export const CALORIFIC_BASES = ['gross', 'net', 'not_applicable'] as const;

export type CalorificBasis = (typeof CALORIFIC_BASES)[number];

/**
 * The basis a BILLED fuel-energy quantity is on, and so the basis of any factor
 * applied to it: UK suppliers bill gas in kWh on gross calorific value (DESNZ
 * directs kWh-from-bills users to its Gross CV factors), and Turkish
 * natural-gas bills convert Sm³ to energy on the upper (gross) calorific value.
 */
export const BILLED_ENERGY_CALORIFIC_BASIS: CalorificBasis = 'gross';

/** The categories whose energy quantities carry a calorific basis. */
const FUEL_COMBUSTION_CATEGORIES: readonly string[] = ['Natural Gas', 'Fuel', 'Mobile Combustion'];

/**
 * Scope 2 accounting method (GHG Protocol Scope 2 Guidance). `not_applicable`
 * for every Scope 1 and Scope 3 factor.
 */
export const SCOPE2_METHODS = ['location', 'market', 'not_applicable'] as const;

export type Scope2Method = (typeof SCOPE2_METHODS)[number];

/**
 * The method the pilot calculates Scope 2 with: location-based only (D08), as
 * ISO 14064-1 permits. A market-based row is stored but never resolved.
 *
 * Note for any GHG Protocol claim: its Scope 2 Guidance asks for BOTH methods
 * wherever contractual instruments exist (the UK has REGOs, Türkiye YEK-G),
 * and without certificates the market-based figure falls back through
 * supplier rate, residual mix and grid average rather than dropping out —
 * an owner decision before a report claims GHG Protocol conformance.
 */
export const PILOT_SCOPE2_METHOD: Scope2Method = 'location';

/** The Scope 2 method a calculation in this category resolves with. */
export function scope2MethodFor(category: string): Scope2Method {
  return CATEGORY_SCOPE_MAP[category as Category] === 2
    ? PILOT_SCOPE2_METHOD
    : 'not_applicable';
}

/**
 * Which gas's contribution a factor value covers. Every value is kg CO₂e per
 * one `DIMENSION_BASE_UNIT` of activity, weighted with its release's
 * `gwpSet`. `CO2e` is the total — the only row a calculation multiplies — and
 * what it includes is its `gasCoverage`. Per-gas rows are kept for disclosure
 * and never summed into a figure.
 *
 * `CO2_biogenic` is the CO₂ from the biomass share of a fuel (the biofuel in
 * retail diesel). The GHG Protocol and ISO 14064-1 report it separately,
 * outside the scopes, so it is never part of a `CO2e` total.
 */
export const FACTOR_GASES = ['CO2e', 'CO2', 'CH4', 'N2O', 'CO2_biogenic'] as const;

export type FactorGas = (typeof FACTOR_GASES)[number];

/** The gas row every calculation uses. */
export const CALCULATION_GAS = 'CO2e' satisfies FactorGas;

/**
 * What a `CO2e` total includes. `all_ghg`: every greenhouse gas the activity
 * emits as the publisher accounts for it (CO₂, CH₄ and N₂O for a fuel; the gas
 * itself for a refrigerant). `co2_only`: CO₂ alone — a grid factor computed
 * with the CDM tool, an AIB residual mix — so CH₄ and N₂O are excluded, and a
 * report says so. Set on a `CO2e` row only; per-gas rows carry null.
 */
export const FACTOR_GAS_COVERAGES = ['all_ghg', 'co2_only'] as const;

export type FactorGasCoverage = (typeof FACTOR_GAS_COVERAGES)[number];

/**
 * The IPCC Assessment Report a release's global-warming potentials come from —
 * 100-year GWPs; AR5 means its values without climate-carbon feedbacks, the
 * convention of the UNFCCC transparency framework. One set per inventory year
 * (D09), recorded on the release; a release whose totals are all `co2_only`
 * needs none, since CO₂'s GWP is 1 in every set.
 */
export const GWP_SETS = ['AR4', 'AR5', 'AR6'] as const;

export type GwpSet = (typeof GWP_SETS)[number];

/**
 * A release as a snapshot embeds it: who published what, which edition, and
 * whether it may be relied on.
 *
 * `ordinal` — never `edition` — orders one publisher's releases: an integer
 * the release file states and the load checks is greater than every ordinal
 * that publisher already has, so an erratum always outranks what it corrects
 * and re-importing an old edition cannot. An edition is a label: as text,
 * '2024.2' sorts after '2024.10' (F01). Both (publisher, ordinal) and
 * (publisher, edition) are unique.
 */
export interface FactorReleaseSnapshot {
  id: string;
  /** The publishing body, e.g. the UK's DESNZ. */
  publisher: string;
  /** The publication cited, as the publisher titles it. */
  title: string;
  /** The publisher's own version label. Displayed, never compared. */
  edition: string;
  ordinal: number;
  status: FactorStatus;
  sourceUrl: string | null;
  licence: string | null;
  /** ISO date (YYYY-MM-DD) of publication. */
  publishedAt: string | null;
  gwpSet: GwpSet | null;
}

/**
 * A sealed release as `GET /factors/releases` lists it (UAT round 2, S2): the
 * snapshot's columns plus the seal date, so a screen can say when the package
 * behind a figure was sealed. Withdrawn releases remain available because past figures still cite them.
 */
export interface SealedFactorReleaseDTO extends FactorReleaseSnapshot {
  // `status` here is the release's CURRENT status (it may since have been
  // withdrawn); a snapshot's `status` is the status when it was calculated.
  // Never compare the two.
  /**
   * ISO timestamp the database recorded when the loader sealed the release
   * (`factor_releases.sealed_at`). Never taken from the release file.
   */
  sealedAt: string;
}

/** A release as the API lists it. */
export interface FactorReleaseDTO extends FactorReleaseSnapshot {
  /**
   * Who checked the load against the publication (D24): the reviewing firm
   * or role, never a person's name — every tenant can read this row (KVKK).
   * Required, with `reviewedAt`, before a release may be authoritative.
   */
  reviewedBy: string | null;
  /** ISO date (YYYY-MM-DD) of that review. */
  reviewedAt: string | null;
  notes: string | null;
  /**
   * Set together when the release is withdrawn (an erratum superseded it, or
   * it was loaded in error) — the one change a loaded release accepts. The
   * withdrawer is a firm or role, as with `reviewedBy`.
   */
  withdrawnAt: string | null;
  withdrawnBy: string | null;
  withdrawalReason: string | null;
  createdAt: string;
}

/**
 * A factor with its LP3-03 dimensions and its release, as `GET
 * /api/v1/factors` returns it once LP3-03's schema change lands. Extends
 * `EmissionFactorDTO`, so a reader typed on that keeps working.
 */
export interface EmissionFactorDetailDTO extends EmissionFactorDTO {
  activityType: string;
  gas: FactorGas;
  /** What a `CO2e` row's total includes; null on a per-gas row. */
  gasCoverage: FactorGasCoverage | null;
  calorificBasis: CalorificBasis;
  scope2Method: Scope2Method;
  /**
   * The factor year as the publisher labels it (DESNZ's "2026 conversion
   * factors" → 2026) — not the vintage of the statistics underneath. Equal to
   * `reportingYear` unless the release declares a fallback for that year
   * (D07); "latest available" is never a fallback.
   */
  dataYear: number;
  release: FactorReleaseSnapshot;
}

/**
 * The fields that make a factor distinct: the unique key of
 * `emission_factors`. Rows differing in any one are different factors; rows
 * agreeing on all are one factor loaded twice, which is refused.
 * `normalizedUnit` belongs to it because one publication can quote the same
 * fuel per kWh and per m³.
 */
export const FACTOR_IDENTITY_FIELDS = [
  'releaseId',
  'category',
  'activityType',
  'gas',
  'geographyCode',
  'reportingYear',
  'scope2Method',
  'calorificBasis',
  'normalizedUnit',
] as const;

/** The unique key of `unit_conversions`, on the same terms. */
export const CONVERSION_IDENTITY_FIELDS = [
  'releaseId',
  'category',
  'activityType',
  'geographyCode',
  'reportingYear',
  'fromUnit',
  'toUnit',
  'calorificBasis',
] as const;

/** One comparable string for a row's identity under `fields`. */
export function identityKey<F extends string>(
  row: Readonly<Partial<Record<F, unknown>>>,
  fields: readonly F[],
): string {
  return JSON.stringify(fields.map((field) => row[field] ?? null));
}

/** How the factor's data year relates to the activity's year (D07). */
export type YearPolicy = 'exact' | 'declared_fallback';

export function yearPolicyOf(reportingYear: number, dataYear: number): YearPolicy {
  return reportingYear === dataYear ? 'exact' : 'declared_fallback';
}

/**
 * A sourced conversion as a snapshot embeds it — a step between unit families
 * (metered m³ → kWh) that depends on the fuel, the country and the year.
 */
export interface UnitConversionSnapshot {
  id: string;
  fromUnit: string;
  toUnit: string;
  multiplier: number;
  calorificBasis: CalorificBasis;
  /** Temperature and pressure a gas volume is referred to, when one is. */
  referenceConditions: string | null;
  /** How the multiplier is derived, in the publisher's terms. */
  basis: string;
  dataYear: number;
  release: FactorReleaseSnapshot;
}

/**
 * The snapshot every calculation writes from LP3-03's engine on: the v1 fields,
 * unchanged in meaning, plus where every number came from.
 *
 * The v1 fields stay because every reader reads them: `source` is the factor
 * row's citation, `version` its release's edition, `conversionFactor` the whole
 * multiplier from input to normalised unit (definitional and sourced steps
 * together) and `conversionBasis` how it was reached.
 *
 * `snapshotSchema` numbers one sequence across the union: 1 is the
 * `UncalculatedSnapshot` (WP17), 2 this, 3 `CalculationResultV3`. The untagged pre-LP3-03 shape stays
 * readable as it is; no historic row is ever rewritten.
 */
export interface CalculationResultV2 extends CalculationResult {
  snapshotSchema: 2;
  /** The activity type the factor was resolved for (`factorActivityTypeFor`). */
  activityType: string;
  gas: typeof CALCULATION_GAS;
  /** What the total includes — a report discloses a `co2_only` factor. */
  gasCoverage: FactorGasCoverage;
  calorificBasis: CalorificBasis;
  scope2Method: Scope2Method;
  dataYear: number;
  yearPolicy: YearPolicy;
  factorRelease: FactorReleaseSnapshot;
  /**
   * The sourced conversion applied, or null when none was needed. A
   * definitional step (MWh → kWh) is not a conversion row; it shows in
   * `conversionFactor` alone.
   */
  conversion: UnitConversionSnapshot | null;
}

/**
 * Where a per-record calculation input came from (D4). `company_profile` is a
 * value the record's company holds for the record's year, set by a
 * super_admin (the network gas composition, specification v2.1 §2.4).
 */
export type SnapshotInputOrigin = 'default' | 'user' | 'derived' | 'company_profile';

/** One input a calculation used, with its origin. */
export interface SnapshotInput {
  name: string;
  value: number;
  origin: SnapshotInputOrigin;
}

/** A release parameter a calculation read (D2, D4). */
export interface SnapshotParameterRow {
  id: string;
  /** Two publishers' releases may share an edition, so the release is cited by id. */
  releaseId: string;
  key: string;
  equipmentType: string | null;
  value: number;
  unit: string;
  isDefault: boolean;
  source: string;
  edition: string;
}

/** A mass as entered on the equipment document. */
export interface EnteredEquipmentMass {
  value: number;
  unit: 'g' | 'kg';
}

export interface EnteredEquipmentMasses {
  capacityEntered?: EnteredEquipmentMass;
  refillEntered?: EnteredEquipmentMass;
}

/** One equipment line of the capacity method (D7). Use `refrigerantTermMassKg` to read its priced mass. */
export interface RefrigerantTerm extends EnteredEquipmentMasses {
  equipmentType: string;
  leakRateChoice: LeakRateChoice;
  capacityKg: number;
  leakRate: number;
  leakedKg: number;
  refillKg: number;
  /**
   * Set only on snapshots written from 24 to 29 November 2026, when a positive
   * refill replaced the estimate for a positive-capacity line (BUG-17). Never
   * written since specification v2.1 restored the sum; read so the figure
   * those snapshots hold stays readable.
   */
  pricedBy?: 'refill';
}

/** Read the mass priced in the snapshot: a marked term as its refill, an unmarked one as the estimate plus the refill. */
export function refrigerantTermMassKg(term: RefrigerantTerm): number {
  return term.pricedBy === 'refill' ? term.refillKg : term.leakedKg + term.refillKg;
}

/**
 * The snapshot every calculation writes from LP4-02 PR3 on (D4, D11): V2 plus
 * the per-record inputs, the release parameters read and, for a refrigerant,
 * the capacity method's terms. V2 stays frozen and readable.
 */
export interface CalculationResultV3 extends Omit<CalculationResultV2, 'snapshotSchema'> {
  snapshotSchema: 3;
  parameters: readonly SnapshotInput[];
  parameterRows: readonly SnapshotParameterRow[];
  refrigerantTerms: readonly RefrigerantTerm[] | null;
}

/** True when the snapshot is a factor-backed figure that carries provenance. */
export function isProvenanceSnapshot(
  snapshot: ActivityCalculationSnapshot | null | undefined,
): snapshot is CalculationResultV2 | CalculationResultV3 {
  if (!isCalculated(snapshot)) return false;
  const schema = (snapshot as CalculationResultV2 | CalculationResultV3).snapshotSchema;
  return schema === 2 || schema === 3;
}

/**
 * True only when every number in the snapshot came from an authoritative
 * release — the factor's and, when one was applied, the conversion's. A
 * snapshot written before LP3-03 is never authoritative: its factors were the
 * prototype's. Every report and screen that labels a placeholder asks this,
 * never the factor's status alone, because a path is only as authoritative as
 * its weakest link.
 */
export function isAuthoritativeSnapshot(
  snapshot: ActivityCalculationSnapshot | null | undefined,
): boolean {
  return (
    isProvenanceSnapshot(snapshot) &&
    snapshot.factorRelease.status === 'authoritative' &&
    (snapshot.conversion === null ||
      snapshot.conversion.release.status === 'authoritative')
  );
}

/**
 * Why the engine refused to calculate. Machine-readable, so a screen, the bulk
 * importer and LP3-04's coverage report can branch without parsing prose;
 * LP3-01's error-code registry adopts them. A refusal is never a guess: no
 * fallback to another year, geography, fuel or basis exists.
 *
 * The bulk importer keeps reporting every coverage refusal as `no_factor`,
 * with the sentence saying which — its issue codes are an exhaustive map on
 * the web, and adding one is a contract change of its own.
 */
export const CALCULATION_REFUSAL_CODES = [
  /** The unit is not one the engine knows. */
  'unit_unknown',
  /** The unit is known but cannot be calculated (Nm³ today). */
  'unit_blocked',
  /** The unit is not one this category is measured in. */
  'unit_not_for_category',
  /** The record names an activity type its category does not have. */
  'activity_type_not_for_category',
  /** A new record in a typed category names no activity type. */
  'activity_type_required',
  'record_parameters_invalid',
  /** A capacity-method record on a period other than annual: its rates are yearly. */
  'reporting_period_not_annual',
  /** A refrigerant record whose value is not the sum of its equipment capacities. */
  'equipment_sum_mismatch',
  /** A TR record without an input its rule requires: a refrigerant record
   *  with no equipment lines, or a natural gas record in kWh or MWh with no
   *  `cvBasis`. `params.input` says which (a sentence selector). */
  'parameters_required',
  /** Parameters off the TR rules, or an input that does not apply to this unit. */
  'parameters_not_applicable',
  /** The release a TR rule reads holds no such parameter: a library defect. */
  'parameter_missing',
  /** A billed gross calorific value outside the release's accepted range (D11). */
  'billed_gcv_out_of_range',
  /** A typed net calorific value outside the release's scaled range (Decisions 2026-11-09 (8)). */
  'ncv_out_of_range',
  /** A volume correction factor outside `VOLUME_CORRECTION_FACTOR_MIN`–`MAX`. */
  'volume_correction_out_of_range',
  /** Stored or sent Türkiye gas inputs that can be read in two ways
   *  (specification v3.1): only the invoice says which. `params.shape`
   *  (`GasConfirmationShape`) says what is unclear (a sentence selector). */
  'gas_input_confirmation_required',
  /** No factor covers this category, activity, geography and year. */
  'no_factor',
  /** Only non-authoritative factors cover it, and they are not allowed here. */
  'placeholder_refused',
  /** Two releases claim the same key at the same rank — a library conflict. */
  'ambiguous_factor',
  /** The resolved factor's scope is not its category's — a library defect. */
  'factor_scope_mismatch',
  /** The unit needs a sourced conversion and none covers it. */
  'no_conversion',
  /** A conversion exists, but on a different calorific basis than the factor. */
  'calorific_basis_mismatch',
] as const;

export type CalculationRefusalCode = (typeof CALCULATION_REFUSAL_CODES)[number];

/**
 * The HTTP status of each refusal: 400 for what the caller sent, 422 for a
 * coverage gap the factor library cannot price (calculation spec v2.4 §1.1;
 * Decisions 2026-11-20, D4 — 404 until then), 409 for a factor library that
 * contradicts itself. A reporting entity the caller cannot reach is never a
 * refusal here: it stays the plain 404 of its own not-found code.
 */
export const CALCULATION_REFUSAL_STATUS: Readonly<
  Record<CalculationRefusalCode, 400 | 409 | 422>
> = {
  unit_unknown: 400,
  unit_blocked: 400,
  unit_not_for_category: 400,
  activity_type_not_for_category: 400,
  activity_type_required: 400,
  record_parameters_invalid: 400,
  reporting_period_not_annual: 400,
  equipment_sum_mismatch: 400,
  parameters_required: 400,
  parameters_not_applicable: 400,
  parameter_missing: 409,
  billed_gcv_out_of_range: 400,
  ncv_out_of_range: 400,
  volume_correction_out_of_range: 400,
  gas_input_confirmation_required: 400,
  no_factor: 422,
  placeholder_refused: 422,
  ambiguous_factor: 409,
  factor_scope_mismatch: 409,
  no_conversion: 422,
  calorific_basis_mismatch: 422,
};

/** The exact lookup a refusal is about — what LP3-04 lists as missing. */
export interface CoverageKey {
  category: string;
  activityType: string;
  geographyCode: string;
  reportingYear: number;
  unit: string;
}

/** The body of a refused calculation (preview, create, update). */
export interface CalculationRefusalBody {
  statusCode: 400 | 409 | 422;
  error?: string;
  message: string;
  code: CalculationRefusalCode;
  coverage?: CoverageKey;
  /** A sentence selector (`parameters_required`'s `input`, `gas_input_confirmation_required`'s `shape`), as `API_ERROR_PARAMS` declares. */
  params?: ApiErrorParams;
}

/** Which required input a `parameters_required` refusal names (`params.input`,
 *  a sentence selector): a refrigerant's equipment lines, a natural gas
 *  energy bill's calorific basis (`ng-kwh-engine`), or a self-generation
 *  block's topology, source or generated kWh (`self-gen-model`). */
export const PARAMETERS_REQUIRED_INPUTS = Object.freeze([
  'equipment',
  'cvBasis',
  'generationTopology',
  'selfGenerationSource',
  'selfGeneratedKwh',
] as const);
export type ParametersRequiredInput = (typeof PARAMETERS_REQUIRED_INPUTS)[number];

// ---------------------------------------------------------------------------
// Error codes and the error body (LP3-01)
// ---------------------------------------------------------------------------
//
// Every error the API answers carries a `code` from this registry, and a
// screen shows the message its language's catalogue holds for that code — the
// English `message` is for logs and for the fallback below. A code is a
// contract: renaming one breaks every catalogue, so add codes, never reword
// them. Recipe: `.claude/skills/localise-ui`.

/**
 * Codes that name only the HTTP status. The API's exception filter gives one
 * to every error that carries no code of its own, so a body never lacks a
 * code; a screen shows its catalogue's generic sentence for it (in English,
 * the server's own `message`, which is more specific — decision K5 of LP3-01).
 *
 * Two of them cover a range rather than their one status: `bad_request` is
 * the code of ANY 4xx without one of its own (405, 410, 422, …), and
 * `internal_error` of any 5xx. Every other code always answers exactly the
 * status listed here.
 */
export const GENERIC_ERROR_STATUS = Object.freeze({
  /** 400, and any other 4xx without a code of its own. */
  bad_request: 400,
  /** A DTO refused the body or query; `message` lists the fields. */
  validation_failed: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  rate_limited: 429,
  /** Any 5xx — the one code whose status is a range, not only 500. Its body
   *  never carries the cause; that goes to the logs. */
  internal_error: 500,
} as const);
export type GenericErrorCode = keyof typeof GENERIC_ERROR_STATUS;

/**
 * Codes for refusals a screen words on its own.
 *
 * A `*_not_found` code names the KIND of thing the caller asked for, never
 * why it was not found: an id of another organisation and an id that does not
 * exist answer the same code and the same body (tenant-isolation.int.spec.ts
 * compares them byte for byte). No 404 carries params.
 */
export const DOMAIN_ERROR_STATUS = Object.freeze({
  /** A path id that is not a UUID. */
  invalid_id: 400,
  /** LP4-04: an activity value above `ACTIVITY_VALUE_MAX` — the record write
   *  DTOs' `activityValue` or the preview's `value`, when that is the body's
   *  only refusal (with others it stays `validation_failed`). No params: the
   *  catalogue states the bound, and a spec pins it to the constant. */
  activity_value_too_large: 400,
  /** ng-kwh-engine: an update that changes a record's unit or category, or a
   *  stored NET natural gas bill's site or basis, without sending the quantity
   *  again: the stored figure would be read at another scale or meaning, or as
   *  gross. No params. */
  activity_value_reentry_required: 400,
  /** params: `category` (canonical, from `CATEGORIES`). */
  evidence_required: 400,
  /** K3: approving a record of an evidence-required category with no file
   *  attached — one submitted before the category needed one. The approver
   *  cannot attach a file (evidence is locked after submit), so the copy says
   *  to reject the record to its author. params: `category`. */
  approval_evidence_missing: 400,
  variance_reason_required: 400,
  record_create_forbidden: 403,
  record_submit_forbidden: 403,
  /** Only a record's author submits, resubmits (D02), edits or recalls it
   *  (BUG-R2-03) — `masterkey` included. No params. */
  record_author_forbidden: 403,
  /** Segregation of duties (D01): nobody but a masterkey approves a record
   *  they created (INC-2.6 §1.1). */
  self_approval_forbidden: 403,
  /** inc26-roles-approval-chain: a masterkey or super_admin who is not the
   *  record's approver (`recordApprover`). params: `approver` — a SENTENCE
   *  SELECTOR (`super_admin` or `masterkey`). */
  not_record_approver: 403,
  /** A standard user's grant for the company does not tick the category
   *  (INC-2.6 §1, §7.3). params: `category`. */
  category_not_granted: 403,
  /** The current company and reporting year exclude the record. */
  category_outside_boundary: 409,
  /** phase3 (design D7): a standard user's ticked category that a central
   *  reporter enters for the company. params: `category`. */
  category_entered_by_central_reporter: 403,
  /** WP5 (`uat4-review-resubmit`): a record's author, whatever role they hold
   *  now, may not take it into review — the trail would read a four-eyes step
   *  the author took on their own figure. Checked after the role gate, so a
   *  `data_entry` author still gets the plain role refusal. No params. */
  self_review_forbidden: 403,
  subsidiary_not_found: 404,
  /** phase3-round2-foundation: `X-TonyAI-Organisation` names an organisation the
   *  caller holds no active membership of — removed, offboarded or unrelated
   *  alike. No params. */
  current_organisation_hide_forbidden: 409,
  staff_required: 403,
  first_customer_self_invitation_forbidden: 403,
  organisation_archived: 409,
  organisation_id_retired: 409,
  deletion_forbidden: 403,
  deletion_has_children: 409,
  deletion_has_inventory: 409,
  organisation_not_found: 404,
  dashboard_cursor_stale: 400,
  location_operating_month_invalid: 400,
  location_closure_conflict: 409,
  location_not_found: 404,
  record_not_found: 404,
  evidence_not_found: 404,
  /** The row exists but its bytes are gone from Storage (reported to operators). */
  evidence_content_missing: 404,
  period_lock_not_found: 404,
  user_not_found: 404,
  access_grant_not_found: 404,
  /** LP4-01: the profile has no invitation (a seeded account, from before
   *  LP4-01) — same shape as any other 404. */
  invitation_not_found: 404,
  /** Self-service registration is not enabled in this environment (no
   *  registration code is configured) — the endpoints answer as missing. */
  registration_unavailable: 404,
  /** LP3-04: an inventory boundary version (of another organisation, or none). */
  boundary_not_found: 404,
  /** LP3-04 PR C: a report dataset — of another organisation, referencing a
   *  subsidiary outside the caller's current access, or none at all. */
  report_dataset_not_found: 404,
  /** LP3-04 PR D: a report issuance — of another organisation, its dataset
   *  referencing a subsidiary outside the caller's current access, or none. */
  report_issuance_not_found: 404,
  /** LP3-04 PR D: the issuance exists but its retained PDF is gone from
   *  Storage (reported to operators); it is never re-rendered. */
  report_artifact_missing: 404,
  /** D19: the account (or its organisation, offboarded) is disabled. Refused
   *  on the next request, whatever token it carries; the web signs it out. */
  account_disabled: 401,
  /** The access token's session began at or before the account's sessions
   *  were revoked (a disable, an enable); a fresh sign-in is needed. The web
   *  signs out. */
  session_revoked: 401,
  /** An administrator acting on their own account — their role or their
   *  access to the product. Ask another masterkey (LP1-03, LP4-01). */
  own_account_forbidden: 403,
  /** Phase 3 (Bug Report v5 item 02): a role change or a disabling would
   *  leave the organisation without an active masterkey. Checked before
   *  `own_account_forbidden`, so the organisation's only masterkey reads why.
   *  No params. */
  last_masterkey: 409,
  /** The reporting year or the eligible assignment rows need review. */
  reporter_grant_review_required: 409,
  /** LP3-04 PR D (W4): the dataset qualifies as final, and only a
   *  masterkey issues a final report; a consultant issues partials. */
  report_final_forbidden: 403,
  /** The registration code does not match the environment's. It says nothing
   *  about any address, so it is the one refusal registration words. */
  registration_code_invalid: 403,
  /** Company grants belong to super_admin and standard_user accounts only,
   *  and categories to a standard user's: the organisation-wide roles read
   *  everything, and a stored grant would widen access on a later role change. */
  access_role_mismatch: 409,
  /** phase3 (design D5, Bug Report v5 item 01): the invited person already
   *  holds another role in the named company, or an organisation-wide role.
   *  params: `role` — the role held (a `UserRole`). A masterkey replaces it
   *  only by confirming (`replaceRole`); nothing was written. */
  membership_role_conflict: 409,
  /** The invited person already holds the named role in the named company.
   *  params: `role` — that role. Nothing was written and no email sent. */
  membership_exists: 409,
  /** The address already has an account — in this organisation or another
   *  (D17: one organisation per account). */
  email_unavailable: 409,
  /** `pre-g5-security-hardening`: the inviting organisation met five
   *  `email_unavailable` refusals within the hour; every invitation is refused
   *  until the oldest ages out (`Retry-After`), whatever the address. */
  invite_refusals_exhausted: 429,
  /** LP3-04 (W10): the boundary version is frozen — confirmed, or captured
   *  into a dataset; new facts make a new version. */
  boundary_frozen: 409,
  /** LP3-04 (E4): the year's newest boundary version is still open; edit or
   *  delete it before starting another. */
  boundary_draft_open: 409,
  /** LP3-04 (PR B's (6)): the version froze unconfirmed when a dataset
   *  captured it; confirm a copy of it instead. */
  boundary_confirm_requires_copy: 409,
  /** LP3-04 (E3): the version declares no subsidiary or still has a gap that
   *  blocks a final report (`boundaryGaps`). No params. */
  boundary_incomplete: 409,
  /** Re-sending or cancelling an invitation that is not open (accepted, or
   *  cancelled with nothing open). */
  invitation_closed: 409,
  /** The account is disabled; enable it first (an invitation re-sent, a central reporter grant given). */
  user_disabled: 409,
  /** phase3-round2-foundation: an account-wide disable of a person who also
   *  holds an active membership of another organisation — one organisation's
   *  administrator may not lock them out of another. Nothing changed. No
   *  params. (PR2 offers removing this organisation's access instead.) */
  account_in_another_organisation: 409,
  /** phase3-round2-foundation (item 19; PR2): the link is used, cancelled,
   *  superseded by a resend, or expired — one answer for all four. No params. */
  invitation_no_longer_valid: 410,
  /** phase3-round2-access-tree-and-upload (item 22): a restore of a kept
   *  withdrawal that does not record its kind, role or categories, and the
   *  request did not supply them. Nothing changed. No params. */
  access_restore_incomplete: 409,
  /** PR2 review (N2): the withdrawal is not the latest of its company and
   *  kind — a later one replaced it (restored since or not); restore what the
   *  list shows now. Nothing changed. No params. */
  access_restore_superseded: 409,
  /** PR2 review (P1): an access save whose `expectedAccess` no longer matches
   *  the person's company rows within the caller's view — another
   *  administrator changed them since the editor was opened. Nothing changed.
   *  No params. */
  access_changed: 409,
  /** PR2 (item 29): a preview or send of an upload whose values step has no
   *  final, positive count of rows the uploader may enter (a value still to be
   *  answered, or a final zero). Nothing stored. No params. */
  bulk_upload_not_eligible: 409,
  /** phase3-round2-foundation (item 21; PR3): a record or package whose figure
   *  rests on a non-authoritative (placeholder, demo or fixture) factor release
   *  is not approved. No params. */
  notice_acknowledgement_required: 403,
  notice_version_changed: 409,
  non_authoritative_approval_refused: 409,
  gas_composition_outside_boundary: 409,
  reporting_year_closed: 409,
  /** One record per reporting entity, period, category and activity type. */
  record_duplicate: 409,
  /** params: `period` (canonical, from `PERIOD_VALUES`) and `year`. */
  period_locked: 409,
  /** LP1-01's lost race: someone else changed the record first. */
  record_changed: 409,
  /** The slot holds an untyped record; this one names an activity type (TA002). */
  slot_holds_untyped: 409,
  /** The slot holds typed records; this one names none (TA002). */
  slot_holds_typed: 409,
  /** The record has left draft; its figure is frozen (TA001). */
  snapshot_immutable: 409,
  /** K11: the stored figure is not what the engine computes now from the
   *  record's stored inputs — a factor release was published or withdrawn
   *  since the draft was saved, or the figure was rewritten outside the API.
   *  A refusal while recomputing (a factor withdrawn with no successor, say)
   *  answers this code too; saving the draft again shows that refusal itself.
   *  Submit and approve refuse it; the author saves the draft again (a
   *  reviewer returns a submitted one first). No params. */
  calculation_stale: 409,
  upload_expired: 409,
  /** LP3-04 PR D: this dataset is already issued in this language, template
   *  and options; its PDF is retained — download it instead. */
  report_already_issued: 409,
  /** LP4-04 slice 2 PR C (M3): the not-found kinds a pilot user meets that
   *  had only the generic `not_found`. Same shape as every other 404. */
  target_not_found: 404,
  denominator_not_found: 404,
  import_batch_not_found: 404,
  /** The import kept no source file (one made before sources were retained). */
  import_source_not_retained: 404,
  /** The import's row says its source was kept, and Storage has no bytes
   *  (reported to operators) — `evidence_content_missing`'s twin. */
  import_source_missing: 404,
  /** Tracking by location needs at least one location (WP17). */
  subsidiary_location_required: 400,
  /** Something still depends on the subsidiary. Its English `message` names
   *  every dependent, and a screen shows it in English (`SubsidiarySummaryDTO`
   *  carries the same facts as `blockerCounts`). No params. */
  subsidiary_in_use: 409,
  /** Phase 3 (Bug Report v5 item 06): a company's legal or short name equals,
   *  after `foldCompanyName`, the legal or short name of another company of
   *  the organisation. params: `name` — the stored company's legal name when
   *  the caller may read it, else the name the caller sent (equal to it after
   *  folding), so a company outside a super_admin's grants is never named. */
  company_already_registered: 409,
  /** Phase 3 (item 08): the uploaded logo is not a PNG or JPEG image of at
   *  most 1 MiB, judged by its bytes (an SVG, a renamed file, an empty or an
   *  oversize one). One plain sentence says what to choose. No params. */
  company_logo_invalid: 400,
  /** params: `count` — the inventory boundary versions declaring the site. */
  location_in_boundary: 409,
  /** params: `count` — the activity records recorded at the site. */
  location_has_records: 409,
  /** params: `count` — bulk upload rows or packages naming the site (phase3 D9); they are never deleted. */
  location_has_uploaded_rows: 409,
  /** A boundary version declared the site while it was being deleted. */
  location_declared_during_delete: 409,
  /** params: `granularity` (canonical: `monthly`, `quarterly`, `annual`).
   *  The value the caller sent is never echoed. */
  period_lock_value_invalid: 400,
  /** params: `pending` — records in the period still awaiting review. */
  period_records_awaiting_review: 409,
  /** params: `rejected` — rejected records waiting for their authors. */
  period_records_rejected: 409,
  /** params: `pending` and `rejected`, both above zero. */
  period_records_open: 409,
  period_already_locked: 409,
  /** A target's year must come after its baseline year. */
  target_year_order: 400,
  /** A target is a strict reduction from its baseline. */
  target_not_reduction: 400,
  /** One denominator per subsidiary, year and metric. */
  denominator_duplicate: 409,
  evidence_file_missing: 400,
  /** The declared type is not one evidence accepts; never echoed. */
  evidence_file_type: 400,
  /** params: `limitMb`. */
  evidence_file_too_large: 400,
  evidence_file_empty: 400,
  evidence_file_macro: 400,
  /** params: `kind` — the type the file claims (`PDF`, `JPG`, `PNG`, `XLSX`,
   *  `CSV`), a fixed label. */
  evidence_file_mismatch: 400,
  /** params: `status` (canonical, an `ActivityRecordStatus`). */
  evidence_record_not_editable: 400,
  /** One file evidences records of one subsidiary. */
  evidence_records_mixed_subsidiaries: 400,
  /** params: `refused` and `total`. Its English `message` names each refused
   *  record (the body's `refused[]` too), and a screen shows it in English. */
  evidence_records_refused: 400,
  /** params: `count` — the records the file backs that can no longer change.
   *  Its English `message` names them, and a screen shows it in English. */
  evidence_backs_locked_records: 409,
  /** params: `granularity` (canonical) — absent when the granularity sent was
   *  not canonical (a bulk row's text). The value sent is never echoed. */
  record_period_invalid: 400,
  /** params: `status` (canonical, an `ActivityRecordStatus`) on each below. */
  record_not_editable: 400,
  record_not_submittable: 400,
  record_not_reviewable: 400,
  record_not_approvable: 400,
  record_not_voidable: 400,
  record_not_rejectable: 400,
  /** BUG-R2-03: only a `submitted` record is recalled; once in review, the
   *  reviewer returns it. */
  record_not_recallable: 400,
  /** BUG-R2-03: an edit that changes the category left a linked evidence file
   *  attached — every one must be named in `detachEvidenceIds`. params:
   *  `linked` — how many files the record has. */
  evidence_detach_required: 400,
  /** The bulk upload's file-level refusals (M3); its per-row sentences, and
   *  the refusals naming a cell or a caller's column, stay generic. */
  bulk_file_missing: 400,
  bulk_file_type: 400,
  bulk_file_empty: 400,
  bulk_no_rows: 400,
  /** params: `rows` (the populated rows) and `max`. */
  bulk_too_many_rows: 400,
  bulk_file_encoding: 400,
  bulk_workbook_encoding: 400,
  bulk_workbook_unreadable: 400,
  bulk_workbook_no_sheets: 400,
  bulk_workbook_first_sheet_not_worksheet: 400,
  /** params: `limitMb` — the unpacked size limit. */
  bulk_workbook_too_large: 400,
  /** An `.xls` over what its reader takes (`XLS_MAX_BYTES`, or its child ran out of memory): save it as `.xlsx`. params: `limitMb`. */
  bulk_xls_too_large: 400,
  /** A complete read/export exceeds its work or output budget after authorization,
   * over the caller's accessible set only. Inaccessible filters equal empty sets.
   * No partial result. Body depends only on this code: fixed message, no params
   * or extra fields (including counts, ids or limits). */
  query_too_broad: 422,
  /** inc26-group-tree: a type the parent does not admit, a second `holding`,
   *  a parent that is an associate, or `associate` on a type that is always
   *  controlled. No params. */
  node_placement_invalid: 400,
  /** A node's type is fixed at creation. */
  node_type_fixed: 400,
  /** A move under the node itself or its own subtree. */
  tree_cycle: 409,
  /** A move while the node's subtree (facilities included) holds a record. */
  node_move_blocked: 409,
  /** Ticking associate on a company in use. Its English `message` names each
   *  kind of blocker (records, user assignments, child nodes, boundary
   *  declarations), as `subsidiary_in_use` does. No params. */
  control_change_blocked: 409,
  /** A record for an associate or a sector group (design D6). */
  entity_closed_to_data_entry: 409,
  /** A grant naming an associate or a sector group. */
  subsidiary_not_assignable: 409,
  /** A boundary declaration for an associate or a sector group. */
  boundary_subsidiary_not_reportable: 409,
  /** params: `geography` — a `GEOGRAPHY_CODES` entry the environment's factor
   *  library prices no set for (the DTO admits only those codes). */
  geography_without_factors: 422,
  /** phase3 (design D3): a person with several memberships sent a request
   *  that names none in `X-TonyAI-Membership`. Nothing was read or written. */
  company_selection_required: 409,
  /** phase3-round2-foundation: a person with several active organisation
   *  memberships sent a tenant request that names none in
   *  `X-TonyAI-Organisation`. Nothing was read or written. No params. */
  organisation_selection_required: 409,
  /** The other party already entered this category for this company and
   *  period (§4.2, §5.3). params: `side` (`SingleEntrySide`, a SENTENCE
   *  SELECTOR), `category`, `year`, `period` (the `PERIOD_VALUES` entry). */
  single_entry_period_conflict: 409,
  // inc28-fuel-bulk's provider upload codes (`fuel_file_*`, `fuel_account_*`)
  // went with its routes (phase3 tasks 9.8, 10.5), but for this one:
  /** A named sheet is not in the workbook (the xlsx and xls readers). */
  fuel_file_sheet_missing: 400,
  /** A single-record step on a record of a fuel batch (D9); void and the
   *  period lock are the exceptions. */
  record_in_batch: 409,
  /** Outside the reader's scope, or of another organisation (D14). */
  fuel_batch_not_found: 404,
  /** Declarations, files, withdrawal or submit on a batch that is not a draft
   *  or returned (C14). */
  fuel_batch_not_open: 409,
  // A batch written for one reporting company cannot be rewritten for another:
  // its author's main company moved since (TA025 fixes a record's entity).
  fuel_batch_reporting_changed: 409,
  // phase3 D9 — the generic bulk upload (`/bulk-uploads`, `/bulk-mappings`).
  /** The file is over the upload size (`BULK_FILE_MAX_SIZE_BYTES`), before
   *  anything is read. params: `limitMb`. */
  bulk_file_too_large: 400,
  /** Reading the file took longer than `BULK_FILE_READ_TIMEOUT_MS`. params: `seconds`. */
  bulk_read_too_slow: 400,
  /** A chosen header row that is not among the first `max` filled rows. params: `row`, `max`. */
  bulk_header_row_not_offered: 400,
  /** A chosen sheet position the workbook has no worksheet at. params: `position` (1-based). */
  bulk_sheet_not_found: 400,
  /** A category that does not open bulk upload (only Mobile Combustion in this phase). params: `category`. */
  bulk_category_closed: 400,
  /** The same file (its SHA-256) was already sent for the organisation and category. */
  bulk_file_uploaded_before: 409,
  /** Not the caller's to read, or of another organisation. */
  bulk_upload_not_found: 404,
  /** A step that needs a draft, on an upload already sent or discarded. */
  bulk_upload_not_draft: 409,
  /** The reviewed fuel allocation includes an unpriceable activity. */
  bulk_pricing_unavailable: 409,
  /** A sent group needs release and a new upload to review its new price. */
  bulk_staged_pricing_changed: 409,
  bulk_preview_required: 409,
  /** A step of an upload (a draft step, the send, forming its packages,
   *  releasing its rows) under another membership of its uploader than the
   *  one it was made under (security review 11.3, F2). */
  bulk_upload_other_membership: 409,
  /** A step of an upload whose rows name a company the caller's assignment
   *  reaches and the selected company below it does not: nothing is stored,
   *  skipped or released, and the step is taken under the company above. */
  bulk_upload_outside_selected_company: 409,
  /** A column chosen for a field that the file does not have, or one column for two fields. */
  bulk_columns_invalid: 400,
  /** A send while values are still to be answered. params: `count` — the distinct values asked. */
  bulk_values_unanswered: 400,
  bulk_mapping_not_found: 404,
  /** A saved choice corrected to an answer its kind does not take, or to an
   *  entity outside the organisation's register or the caller's authority. */
  bulk_mapping_target_invalid: 422,
} as const);
export type DomainErrorCode = keyof typeof DOMAIN_ERROR_STATUS;

export type ApiErrorCode = GenericErrorCode | DomainErrorCode | CalculationRefusalCode;

/** Every code, with the status it answers with. */
export const API_ERROR_STATUS: Readonly<Record<ApiErrorCode, number>> = Object.freeze({
  ...GENERIC_ERROR_STATUS,
  ...DOMAIN_ERROR_STATUS,
  ...CALCULATION_REFUSAL_STATUS,
});

export const API_ERROR_CODES = Object.freeze(Object.keys(API_ERROR_STATUS)) as readonly ApiErrorCode[];

/**
 * A code that also answers with a second status, where a document states it.
 * One today: specification v2.1 §2.3 (calc-engine-v2-1-conformance, design
 * decision 8) answers a Türkiye Mobile Combustion record that names no vehicle
 * mode with 422; every other typed category without its type stays the 400
 * `API_ERROR_STATUS` gives. The code and its message are the same.
 */
export const API_ERROR_ALSO_STATUS: Readonly<Partial<Record<ApiErrorCode, readonly number[]>>> = Object.freeze({
  activity_type_required: Object.freeze([422]),
});

/** Whether `code` may answer with `status`: its own, or a second one stated above. */
export function isApiErrorStatus(code: ApiErrorCode, status: number): boolean {
  return API_ERROR_STATUS[code] === status || (API_ERROR_ALSO_STATUS[code] ?? []).includes(status);
}

/**
 * The params each code carries — at most these keys, and these every time
 * unless the code's own comment says one may be absent (`record_period_invalid`
 * leaves out a granularity that is not canonical) — so a catalogue message can
 * name them (`{period}`); a screen given an incomplete set falls back to the
 * status's generic sentence. A code absent here carries none. Values are canonical (a `PERIOD_VALUES` or `CATEGORIES` entry, a year),
 * never caller text or an id, and the web translates the vocabularies.
 */
export const API_ERROR_PARAMS: Readonly<Partial<Record<ApiErrorCode, readonly string[]>>> =
  Object.freeze({
    evidence_required: Object.freeze(['category']),
    approval_evidence_missing: Object.freeze(['category']),
    /** `basis` (`VarianceBasis`): a SENTENCE SELECTOR, see
     *  `API_ERROR_SENTENCE_SELECTORS`. */
    variance_reason_required: Object.freeze(['basis']),
    /** `input` (`ParametersRequiredInput`): a SENTENCE SELECTOR. */
    parameters_required: Object.freeze(['input']),
    /** `shape` (`GasConfirmationShape`): a SENTENCE SELECTOR. */
    gas_input_confirmation_required: Object.freeze(['shape']),
    period_locked: Object.freeze(['period', 'year']),
    company_already_registered: Object.freeze(['name']),
    location_in_boundary: Object.freeze(['count']),
    location_has_records: Object.freeze(['count']),
    location_has_uploaded_rows: Object.freeze(['count']),
    period_lock_value_invalid: Object.freeze(['granularity']),
    period_records_awaiting_review: Object.freeze(['pending']),
    period_records_rejected: Object.freeze(['rejected']),
    period_records_open: Object.freeze(['pending', 'rejected']),
    evidence_file_too_large: Object.freeze(['limitMb']),
    evidence_file_mismatch: Object.freeze(['kind']),
    evidence_record_not_editable: Object.freeze(['status']),
    evidence_records_refused: Object.freeze(['refused', 'total']),
    /** `count`: the blocking records the caller may see; `reach` (`visible` |
     *  `hidden`): a SENTENCE SELECTOR — `hidden` when records outside the
     *  caller's access block it too, whose sentence names no number. */
    evidence_backs_locked_records: Object.freeze(['count', 'reach']),
    record_period_invalid: Object.freeze(['granularity']),
    record_not_editable: Object.freeze(['status']),
    record_not_submittable: Object.freeze(['status']),
    record_not_reviewable: Object.freeze(['status']),
    record_not_approvable: Object.freeze(['status']),
    record_not_voidable: Object.freeze(['status']),
    record_not_rejectable: Object.freeze(['status']),
    record_not_recallable: Object.freeze(['status']),
    evidence_detach_required: Object.freeze(['linked']),
    bulk_too_many_rows: Object.freeze(['rows', 'max']),
    bulk_workbook_too_large: Object.freeze(['limitMb']),
    bulk_xls_too_large: Object.freeze(['limitMb']),
    /** `approver` (`RecordApprover`): a SENTENCE SELECTOR. */
    not_record_approver: Object.freeze(['approver']),
    category_not_granted: Object.freeze(['category']),
    category_entered_by_central_reporter: Object.freeze(['category']),
    membership_role_conflict: Object.freeze(['role']),
    membership_exists: Object.freeze(['role']),
    geography_without_factors: Object.freeze(['geography']),
    /** `side` (`SingleEntrySide`): a SENTENCE SELECTOR. */
    /** `side` (`SingleEntrySide`): a SENTENCE SELECTOR. */
    single_entry_period_conflict: Object.freeze(['side', 'category', 'year', 'period']),
    bulk_file_too_large: Object.freeze(['limitMb']),
    bulk_read_too_slow: Object.freeze(['seconds']),
    bulk_header_row_not_offered: Object.freeze(['row', 'max']),
    bulk_sheet_not_found: Object.freeze(['position']),
    bulk_category_closed: Object.freeze(['category']),
    bulk_values_unanswered: Object.freeze(['count']),
  });

/** What a `variance_reason_required` refusal rests on: a flag on history
 *  (full or limited), or a first-period record above its typo ceiling
 *  (BUG-R2-07 tier 3, owner 2026-11-13). Sent as `params.basis`. */
export type VarianceBasis = 'history' | 'ceiling';
export const VARIANCE_BASES = Object.freeze(['history', 'ceiling'] as const satisfies readonly VarianceBasis[]);

/** The refusal's basis for a flagged verdict: a flag history could not have
 *  raised (no earlier period, or a zero average) is a ceiling flag. */
export function varianceBasisOf(verdict: AnomalyVerdict): VarianceBasis {
  return isCeilingEligible(verdict) ? 'ceiling' : 'history';
}

/**
 * Params that choose WHICH sentence a code is shown with, rather than being
 * named inside one — the one exception to `API_ERROR_PARAMS` being "the names a
 * sentence uses". A client reads `errors.variants.<code>.<value>` for a value
 * that has a sentence of its own, and the code's own sentence otherwise; no
 * catalogue sentence names a selector. `variance_reason_required`'s `basis`
 * (a first period has no historical average to deviate from) and
 * `parameters_required`'s `input` (the code's own sentence is the
 * refrigerant's; a gas energy bill's missing basis has its own).
 */
export const API_ERROR_SENTENCE_SELECTORS: Readonly<Partial<Record<ApiErrorCode, string>>> = Object.freeze({
  variance_reason_required: 'basis',
  parameters_required: 'input',
  gas_input_confirmation_required: 'shape',
  not_record_approver: 'approver',
  evidence_backs_locked_records: 'reach',
  single_entry_period_conflict: 'side',
});

export type ApiErrorParams = Readonly<Record<string, string | number>>;

/**
 * The body of every API error. Additive over Nest's default — `statusCode`,
 * `message` and `error` keep their meaning — so older readers and the e2e
 * suite's message assertions keep working; a refusal may add fields of its
 * own (a calculation refusal's `coverage`, a batch's `failed` or `refused`).
 */
export interface ApiErrorBody {
  statusCode: number;
  code: ApiErrorCode;
  /** English. `validation_failed` lists one sentence per field; every other
   *  code — a coded DTO constraint's included — is one string. */
  message: string | string[];
  error?: string;
  params?: ApiErrorParams;
}

export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(API_ERROR_STATUS, value);
}

export function isGenericErrorCode(value: unknown): value is GenericErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(GENERIC_ERROR_STATUS, value);
}

/**
 * The generic code for a status the API answered with: `internal_error` for
 * any 5xx, the status's own code where one exists, otherwise `bad_request`.
 */
export function genericErrorCode(status: number): GenericErrorCode {
  if (status >= 500) return 'internal_error';
  for (const [code, codeStatus] of Object.entries(GENERIC_ERROR_STATUS)) {
    // `validation_failed` shares 400 with `bad_request`; only the pipe says which.
    if (codeStatus === status && code !== 'validation_failed') return code as GenericErrorCode;
  }
  return 'bad_request';
}

/** Anything resolution ranks: a factor or a conversion, with its release. */
export interface ReleaseRanked {
  release: Pick<FactorReleaseSnapshot, 'publisher' | 'ordinal' | 'status'>;
}

export type ReleaseSelection<T> =
  | { ok: true; selected: T }
  | { ok: false; reason: 'none' | 'placeholder_refused' | 'ambiguous' };

/**
 * Choose ONE of the candidates that match a lookup exactly — the rule the
 * engine, the seed and the coverage report all apply, so they cannot drift.
 *
 * 1. A withdrawn release never resolves.
 * 2. Without `allowPlaceholders`, only authoritative candidates count; when
 *    only non-authoritative ones matched, the answer is `placeholder_refused`,
 *    not `none` — the gap is a missing load, not a missing methodology.
 * 3. The highest `FACTOR_STATUS_RANK` wins.
 * 4. Within it there must be one publisher: two publishers for one key is a
 *    conflict a person settles (`ambiguous`), never a silent pick.
 * 5. The highest ordinal wins; a tie is `ambiguous`.
 */
function maxOf(values: readonly number[]): number {
  let max = -Infinity;
  for (const value of values) if (value > max) max = value;
  return max;
}

export function selectByRelease<T extends ReleaseRanked>(
  candidates: readonly T[],
  options: { allowPlaceholders: boolean },
): ReleaseSelection<T> {
  // Only statuses this contract knows: an unknown one ('Authoritative', a
  // typo) is never ranked, whatever `allowPlaceholders` says.
  const known = candidates.filter((c) =>
    Object.prototype.hasOwnProperty.call(FACTOR_STATUS_RANK, c.release.status),
  );
  const live = known.filter((c) => c.release.status !== 'withdrawn');
  const permitted = options.allowPlaceholders
    ? live
    : live.filter((c) => c.release.status === 'authoritative');
  if (permitted.length === 0) {
    return { ok: false, reason: live.length > 0 ? 'placeholder_refused' : 'none' };
  }
  // Loops, not `Math.max(...list)`: a spread of a very long list overflows
  // the call stack.
  const topRank = maxOf(permitted.map((c) => FACTOR_STATUS_RANK[c.release.status]));
  const top = permitted.filter(
    (c) => FACTOR_STATUS_RANK[c.release.status] === topRank,
  );
  if (new Set(top.map((c) => c.release.publisher)).size > 1) {
    return { ok: false, reason: 'ambiguous' };
  }
  const topOrdinal = maxOf(top.map((c) => c.release.ordinal));
  const winners = top.filter((c) => c.release.ordinal === topOrdinal);
  return winners.length === 1
    ? { ok: true, selected: winners[0] }
    : { ok: false, reason: 'ambiguous' };
}

/**
 * The single-step sourced conversions a record's unit family may take to
 * reach a factor quoted in another family, in order of preference. A family
 * absent here (a kWh, a litre, a kg) reaches only a factor in its own family.
 */
export const CONVERSION_TARGETS: Readonly<
  Partial<Record<UnitDimension, readonly UnitDimension[]>>
> = {
  metered_volume: ['energy', 'standard_volume'],
  standard_volume: ['energy'],
};

/**
 * The calorific basis a factor applied DIRECTLY to a record's quantity must
 * be on: a fuel's energy is billed gross (`BILLED_ENERGY_CALORIFIC_BASIS`);
 * anything else has none.
 */
export function directCalorificBasisFor(category: string, inputUnit: string): CalorificBasis {
  return FUEL_COMBUSTION_CATEGORIES.includes(category) &&
    unitDimensionOf(inputUnit) === 'energy'
    ? BILLED_ENERGY_CALORIFIC_BASIS
    : 'not_applicable';
}

/**
 * A factor row as path resolution needs it. `gas` and `scope2Method` are
 * checked here as well as in the caller's query: only the `CO2e` row of the
 * category's own Scope 2 method (`scope2MethodFor`) ever prices a record, so
 * a market-based row passed in by mistake is ignored, never chosen.
 */
export interface FactorPathCandidate extends ReleaseRanked {
  gas: string;
  scope2Method: string;
  normalizedUnit: string;
  calorificBasis: string;
}

/** A conversion row as path resolution needs it. */
export interface ConversionPathCandidate extends ReleaseRanked {
  fromUnit: string;
  toUnit: string;
  calorificBasis: string;
}

export type FactorPathResolution<F, C> =
  | { ok: true; factor: F; conversion: C | null }
  | {
      ok: false;
      code: Extract<
        CalculationRefusalCode,
        | 'unit_unknown'
        | 'no_factor'
        | 'placeholder_refused'
        | 'ambiguous_factor'
        | 'no_conversion'
        | 'calorific_basis_mismatch'
      >;
    };

function isLiveStatus(status: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(FACTOR_STATUS_RANK, status) &&
    status !== 'withdrawn'
  );
}

/**
 * Which factor — and which sourced conversion, if any — prices a record. The
 * one rule the engine, the seed and LP3-04's coverage report share.
 *
 * `factors` are every `CO2e` row of the lookup (category, activity type,
 * geography, reporting year, Scope 2 method) in ANY unit and basis;
 * `conversions` every conversion row of the same lookup from the base unit of
 * the record's family. A path is a factor in the record's own family on its
 * direct basis (`directCalorificBasisFor`), or a factor in a
 * `CONVERSION_TARGETS` family reached by one conversion on the factor's own
 * basis. Then, in order:
 *
 * 1. A path is as authoritative as its weakest link: without
 *    `allowPlaceholders`, factor AND conversion must be authoritative.
 * 2. The highest-ranked paths win, across every path — an authoritative
 *    converted path beats a placeholder direct one.
 * 3. Among those, a direct path beats a converted one, an earlier
 *    `CONVERSION_TARGETS` family a later one, and — into energy — a factor on
 *    `BILLED_ENERGY_CALORIFIC_BASIS` one on the other basis (a release holding
 *    both is consistent, not ambiguous).
 * 4. The factor is then chosen by `selectByRelease`, and its conversion the
 *    same way; a conflict is `ambiguous_factor`, never a silent pick.
 *
 * A refusal names its cause: no factor at all; only non-authoritative paths
 * (`placeholder_refused`); a factor that needs a conversion nobody loaded
 * (`no_conversion`); or only factors/conversions on the other calorific basis.
 */
export function resolveFactorPath<
  F extends FactorPathCandidate,
  C extends ConversionPathCandidate,
>(input: {
  category: string;
  inputUnit: string;
  factors: readonly F[];
  conversions: readonly C[];
  allowPlaceholders: boolean;
  /**
   * A direct-only lookup on this basis (`ng-kwh-engine`): a factor must be in
   * the record's base unit and on this basis, and no conversion path is built,
   * whatever `conversions` holds. Set only by the TR natural gas energy path,
   * whose net bill basis `directCalorificBasisFor` cannot know (it treats a
   * fuel's billed energy as gross). Absent, the basis is the default one.
   */
  directBasis?: Exclude<CalorificBasis, 'not_applicable'>;
}): FactorPathResolution<F, C> {
  const refuse = (
    code: Extract<FactorPathResolution<F, C>, { ok: false }>['code'],
  ): FactorPathResolution<F, C> => ({ ok: false, code });
  const dimension = unitDimensionOf(input.inputUnit);
  if (dimension === undefined) return refuse('unit_unknown');
  const base = DIMENSION_BASE_UNIT[dimension];
  const directOnly = input.directBasis !== undefined;
  const directBasis = input.directBasis ?? directCalorificBasisFor(input.category, input.inputUnit);
  const targets = CONVERSION_TARGETS[dimension] ?? [];
  const method = scope2MethodFor(input.category);

  type Path = { factor: F; conversion: C | null; preference: number };
  const paths: Path[] = [];
  let basisMismatch = false;
  let missingConversion = false;
  for (const factor of input.factors) {
    // A withdrawn or unknown-status factor is no factor: it must not turn the
    // refusal into a conversion or basis problem.
    if (!isLiveStatus(factor.release.status)) continue;
    if (factor.gas !== CALCULATION_GAS || factor.scope2Method !== method) continue;
    if (factor.normalizedUnit === base) {
      if (factor.calorificBasis === directBasis) {
        paths.push({ factor, conversion: null, preference: 0 });
      } else {
        basisMismatch = true;
      }
      continue;
    }
    if (directOnly) continue;
    const target = unitDimensionOf(factor.normalizedUnit);
    const order = target === undefined ? -1 : targets.indexOf(target);
    if (order < 0 || DIMENSION_BASE_UNIT[target!] !== factor.normalizedUnit) continue;
    // A withdrawn or unknown-status step counts as no step: the gap LP3-04
    // reports is a missing conversion, not a missing factor.
    const steps = input.conversions.filter(
      (c) =>
        c.fromUnit === base &&
        c.toUnit === factor.normalizedUnit &&
        isLiveStatus(c.release.status),
    );
    const onBasis = steps.filter((c) => c.calorificBasis === factor.calorificBasis);
    if (onBasis.length === 0) {
      if (steps.length > 0) basisMismatch = true;
      else missingConversion = true;
      continue;
    }
    // Direct is 0; each conversion family takes two slots, the billed basis
    // first.
    const offBasis = target === 'energy' && factor.calorificBasis !== BILLED_ENERGY_CALORIFIC_BASIS;
    for (const conversion of onBasis) {
      paths.push({ factor, conversion, preference: 2 * (order + 1) + (offBasis ? 1 : 0) });
    }
  }

  // Factors and conversions were filtered to live ones as the paths were built.
  const live = paths;
  const permitted = input.allowPlaceholders
    ? live
    : live.filter(
        (p) =>
          p.factor.release.status === 'authoritative' &&
          (p.conversion === null || p.conversion.release.status === 'authoritative'),
      );
  if (permitted.length === 0) {
    if (live.length > 0) return refuse('placeholder_refused');
    if (missingConversion) return refuse('no_conversion');
    if (basisMismatch) return refuse('calorific_basis_mismatch');
    return refuse('no_factor');
  }

  const rankOf = (p: Path) =>
    Math.min(
      FACTOR_STATUS_RANK[p.factor.release.status],
      p.conversion ? FACTOR_STATUS_RANK[p.conversion.release.status] : Infinity,
    );
  const topRank = maxOf(permitted.map(rankOf));
  const top = permitted.filter((p) => rankOf(p) === topRank);
  const bestPreference = -maxOf(top.map((p) => -p.preference));
  const chosen = top.filter((p) => p.preference === bestPreference);

  const factorPick = selectByRelease([...new Set(chosen.map((p) => p.factor))], {
    allowPlaceholders: input.allowPlaceholders,
  });
  if (!factorPick.ok) return refuse('ambiguous_factor');
  const factor = factorPick.selected;
  const forFactor = chosen.filter((p) => p.factor === factor);
  if (forFactor[0].conversion === null) return { ok: true, factor, conversion: null };
  const conversionPick = selectByRelease(
    forFactor.map((p) => p.conversion as C),
    { allowPlaceholders: input.allowPlaceholders },
  );
  return conversionPick.ok
    ? { ok: true, factor, conversion: conversionPick.selected }
    : refuse('ambiguous_factor');
}

/**
 * The import contract (LP4-02 loads authoritative releases through it). A
 * release file arrives untyped, so `validateFactorReleaseImport` checks every
 * value's type as well as its meaning and reports — never throws — and nothing
 * is written while any issue stands.
 */
export interface FactorReleaseImport {
  release: {
    publisher: string;
    title: string;
    edition: string;
    ordinal: number;
    status: string;
    sourceUrl: string | null;
    licence: string | null;
    publishedAt: string | null;
    gwpSet: string | null;
    reviewedBy: string | null;
    reviewedAt: string | null;
    notes: string | null;
  };
  factors: readonly FactorImportRow[];
  conversions: readonly UnitConversionImportRow[];
  parameters: readonly FactorParameterImportRow[];
}

export interface FactorImportRow {
  category: string;
  activityType: string;
  gas: string;
  /** On a `CO2e` row, what its total includes; null on a per-gas row. */
  gasCoverage: string | null;
  geographyCode: string;
  reportingYear: number;
  dataYear: number;
  scope: number;
  /** kg CO₂e (of `gas`) per ONE `normalizedUnit`. */
  factorValue: number;
  /**
   * Always `factorUnitFor(normalizedUnit)`, e.g. "kgCO2e/kWh". The publisher's
   * own quote ("tCO2/TJ") and the arithmetic from it belong in `methodology`.
   */
  factorUnit: string;
  /** The base unit of its family (`DIMENSION_BASE_UNIT`) the value is per. */
  normalizedUnit: string;
  calorificBasis: string;
  scope2Method: string;
  methodology: string;
  /** Where in the publication this row comes from (sheet, table, row). */
  source: string;
}

export interface UnitConversionImportRow {
  category: string;
  activityType: string;
  geographyCode: string;
  reportingYear: number;
  dataYear: number;
  /** A base unit (`DIMENSION_BASE_UNIT`) — a definitional step runs in code first. */
  fromUnit: string;
  /** A base unit of another family. */
  toUnit: string;
  multiplier: number;
  calorificBasis: string;
  referenceConditions: string | null;
  basis: string;
}

/**
 * A calculation parameter row in the import contract (LP4-02, D2): leak rates
 * per equipment type, the reference GCV, or any sourced constant a calculation
 * may read from the release. Sealed and withdrawn with the release.
 */
export interface FactorParameterImportRow {
  key: string;
  /** For leak_rate: the equipment type; for a reference calorific value: null. */
  subject: string | null;
  value: number;
  /** The key's own unit, `PARAMETER_UNITS`. */
  unit: string;
  /** True for the default; false for an alternative (only where one exists). */
  isDefault: boolean;
  source: string;
  methodology: string | null;
}

/** The identity fields of a factor parameter row, in order. */
export const PARAMETER_IDENTITY_FIELDS = Object.freeze([
  'releaseId',
  'key',
  'subject',
  'isDefault',
] as const);

export interface FactorImportIssue {
  /** Where, e.g. `release.sourceUrl` or `factors[12].gas`. */
  path: string;
  message: string;
}

/** How a factor's unit is written: kg CO₂e per one base unit. */
export function factorUnitFor(normalizedUnit: string): string {
  return `kgCO2e/${unitSymbol(normalizedUnit)}`;
}

/**
 * Length caps for imported text. Release fields are copied into every
 * snapshot that cites the release and printed in reports, so one oversized
 * field would bloat every record priced from it.
 */
export const FACTOR_IMPORT_TEXT_LIMITS = {
  publisher: 200,
  title: 500,
  edition: 100,
  licence: 500,
  notes: 2000,
  reviewedBy: 200,
  sourceUrl: 2000,
  factorUnit: 32,
  methodology: 1000,
  source: 1000,
  basis: 2000,
  referenceConditions: 200,
  // Parameter fields (LP4-02)
  parameterSubject: 100,
  parameterUnit: 32,
} as const;

// ---------------------------------------------------------------------------
// Factor parameters (LP4-02, D2): calculation inputs sourced from a release.
// ---------------------------------------------------------------------------

/** The keys a factor parameter may carry (D2). */
export const PARAMETER_KEYS = Object.freeze([
  'billed_gcv_max',
  'billed_gcv_min',
  'leak_rate',
  // The default network gas composition (specification v2.1 §2.4): a pair.
  'network_gas_density',
  'network_gas_methane_share',
  'reference_gcv',
  'reference_ncv',
] as const);
export type ParameterKey = (typeof PARAMETER_KEYS)[number];

/**
 * The one unit each key is quoted in. A leak rate is a fraction (0.02, never 2):
 * read in the wrong one, the leak would be priced a hundred times over.
 */
export const PARAMETER_UNITS: Readonly<Record<ParameterKey, string>> = Object.freeze({
  // The bounds a billed gross calorific value must fall within (D11, task 5.5).
  billed_gcv_max: 'kcal/Sm3',
  billed_gcv_min: 'kcal/Sm3',
  leak_rate: 'fraction',
  network_gas_density: 'kg/Sm3',
  network_gas_methane_share: 'fraction',
  reference_gcv: 'kcal/Sm3',
  reference_ncv: 'kcal/Sm3',
});

/**
 * Equipment types for refrigerant leak-rate parameters (D7). A record's
 * `equipmentType` field comes from this list; each type has a default rate
 * in the release, and some have an alternative.
 */
export const EQUIPMENT_TYPES = Object.freeze([
  'fire_suppression_system',
  'fire_extinguisher',
  'transformer_breaker',
  'split_air_conditioner',
  'water_dispenser',
  'refrigerator',
  'chiller',
  'mobile_air_conditioner',
  'portable_air_conditioner',
] as const);
export type EquipmentType = (typeof EQUIPMENT_TYPES)[number];

/** Equipment types that have an alternative leak rate beside their default. */
export const EQUIPMENT_TYPES_WITH_ALTERNATIVE: readonly EquipmentType[] = Object.freeze([
  'split_air_conditioner',
  'chiller',
]);

/** The three fire suppression devices (UAT round 4, BUG-12), in the order the form lists them. */
export const FIRE_SUPPRESSION_EQUIPMENT_TYPES = Object.freeze([
  'fire_extinguisher',
  'fire_suppression_system',
  'transformer_breaker',
] as const satisfies readonly EquipmentType[]);

/** The cooling and refrigeration devices a new refrigerant line is offered. */
export const COOLING_EQUIPMENT_TYPES = Object.freeze([
  'split_air_conditioner',
  'water_dispenser',
  'refrigerator',
  'chiller',
  'mobile_air_conditioner',
  'portable_air_conditioner',
] as const satisfies readonly EquipmentType[]);

/**
 * The categories priced by the capacity method (D7): one gas per record, one
 * equipment line per device, each line on its refill or on capacity × leak rate.
 * `isCapacityMethodCategory` is the one test for "has equipment lines".
 */
export const CAPACITY_METHOD_CATEGORIES = Object.freeze(['Refrigerants', 'Fire Suppression'] as const);
export type CapacityMethodCategory = (typeof CAPACITY_METHOD_CATEGORIES)[number];

export function isCapacityMethodCategory(category: string): category is CapacityMethodCategory {
  return (CAPACITY_METHOD_CATEGORIES as readonly string[]).includes(category);
}

/**
 * The devices a stored record of the category may name (the DTO, the bulk path
 * and the database CHECK). `Refrigerants` keeps the nine it accepted before
 * Fire Suppression existed, so no open draft or bulk file that holds a fire
 * device is refused (the change's design, decision 7).
 */
const ACCEPTED_EQUIPMENT_TYPES: Readonly<Record<CapacityMethodCategory, readonly EquipmentType[]>> = Object.freeze({
  Refrigerants: EQUIPMENT_TYPES,
  'Fire Suppression': FIRE_SUPPRESSION_EQUIPMENT_TYPES,
});

/** The devices Data Entry offers a NEW line of the category. */
const OFFERED_EQUIPMENT_TYPES: Readonly<Record<CapacityMethodCategory, readonly EquipmentType[]>> = Object.freeze({
  Refrigerants: COOLING_EQUIPMENT_TYPES,
  'Fire Suppression': FIRE_SUPPRESSION_EQUIPMENT_TYPES,
});

/** The devices a record of `category` may name; empty for a category with no equipment lines. */
export function acceptedEquipmentTypes(category: string): readonly EquipmentType[] {
  return isCapacityMethodCategory(category) ? ACCEPTED_EQUIPMENT_TYPES[category] : [];
}

/** The devices a new line of `category` is offered; empty for a category with no equipment lines. */
export function offeredEquipmentTypes(category: string): readonly EquipmentType[] {
  return isCapacityMethodCategory(category) ? OFFERED_EQUIPMENT_TYPES[category] : [];
}

/**
 * How a record's tCO2e figure is shown (specification v2.1 §2.1;
 * calc-engine-v2-1-conformance): up to four decimals, except a non-zero figure
 * below 0.0001 t, which takes three significant digits, so a figure too small
 * for four decimals never reads 0 beside a calculated zero (PR #360 review). A
 * zero stays 0. Display only: stored figures are never rounded. Totals on the
 * Emissions page, cards, charts and the report renderers keep their own.
 */
export function tonnesDisplayOptions(value: number): Intl.NumberFormatOptions {
  return value !== 0 && Math.abs(value) < 0.0001 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 4 };
}

/** As `tonnesDisplayOptions`, for a sentence that printed a fixed number of decimals (1.500): exactly four, a zero as 0. */
export function tonnesFixedDisplayOptions(value: number): Intl.NumberFormatOptions {
  if (value === 0) return { maximumFractionDigits: 0 };
  return Math.abs(value) < 0.0001 ? { maximumSignificantDigits: 3 } : { minimumFractionDigits: 4, maximumFractionDigits: 4 };
}

/**
 * The cadences an inventory boundary may attribute a category's activity to
 * (PR #360 reviews): the capacity-method categories, Refrigerants and Fire
 * Suppression, are annual only, because the TR rules price them by the yearly
 * capacity method, so a monthly or quarterly policy could never be met by a
 * priced record (owner, 2026-11-25, for Refrigerants too). Every other category
 * may take any of `REPORTING_PERIODS`. The evidence cadence is a separate field.
 */
export function inventoryReportingPeriodsFor(category: string): readonly ReportingPeriod[] {
  return isCapacityMethodCategory(category) ? ANNUAL_ONLY : REPORTING_PERIODS;
}
const ANNUAL_ONLY: readonly ReportingPeriod[] = Object.freeze(['annual']);

/**
 * May a line of `category` take the alternative leak rate? Only a refrigerant
 * line: a fire suppression line is always at its device's default rate.
 */
export function allowsAlternativeLeakRate(category: string): boolean {
  return category === 'Refrigerants';
}

// ---------------------------------------------------------------------------
// Record parameters (LP4-02, D3): per-record inputs as a typed, validated block.
// ---------------------------------------------------------------------------

/** The choice of leak rate for a refrigerant record (D7). */
export const LEAK_RATE_CHOICES = Object.freeze(['default', 'alternative'] as const);
export type LeakRateChoice = (typeof LEAK_RATE_CHOICES)[number];

/**
 * The calorific basis a TR natural gas energy bill states (UAT round 3,
 * Decisions 2026-11-20 D2): `net` is priced as entered; `gross` is first
 * multiplied by the factor release's `reference_ncv / reference_gcv`.
 */
export const CV_BASES = Object.freeze(['net', 'gross'] as const satisfies readonly CalorificBasis[]);
export type CvBasis = (typeof CV_BASES)[number];

export function isCvBasis(value: unknown): value is CvBasis {
  return typeof value === 'string' && (CV_BASES as readonly string[]).includes(value);
}

/**
 * Per-record parameters for Natural Gas (D3).
 * - `ncvKcalPerSm3` and `billedGcvKcalPerSm3` are mutually exclusive.
 * - `volumeCorrectionFactor` is required when the record's unit is m³.
 * - `cvBasis` is required on a TR record in kWh or MWh, and refused on Sm³
 *   or m³, where the three volume inputs apply instead (`ng-kwh-engine`).
 *   A null field is an absent one, at every layer.
 */
export interface NaturalGasRecordParameters {
  /** Net calorific value override (kcal/Sm³). Mutually exclusive with billedGcvKcalPerSm3. */
  ncvKcalPerSm3?: number | null;
  /** Billed gross calorific value (kcal/Sm³). Mutually exclusive with ncvKcalPerSm3. */
  billedGcvKcalPerSm3?: number | null;
  /** Volume correction factor for metered m³. Required when unit is m³. */
  volumeCorrectionFactor?: number | null;
  /** The basis of an energy bill (kWh or MWh): `net` or `gross`. */
  cvBasis?: CvBasis | null;
  /**
   * The meter's first and last index, for a reading in m³ (specification v3.1).
   * Kept as printed: no figure is derived from them, and a last index below the
   * first is a replaced or rolled-over meter, not an error.
   */
  meterIndexFirst?: number | null;
  meterIndexLast?: number | null;
  /** The first and last reading date, `YYYY-MM-DD`; the last never before the first. */
  readingDateFirst?: string | null;
  readingDateLast?: string | null;
}

/** The meter indexes of a gas reading: inputs of an m³ record alone. */
export const METER_INDEX_INPUTS = Object.freeze(['meterIndexFirst', 'meterIndexLast'] as const satisfies readonly (keyof NaturalGasRecordParameters)[]);
/** The reading dates of a gas record, in any unit. */
export const READING_DATE_INPUTS = Object.freeze(['readingDateFirst', 'readingDateLast'] as const satisfies readonly (keyof NaturalGasRecordParameters)[]);

/** A real calendar date from 1900 to 2099, as the shape CHECK reads one. */
export function isReadingDate(value: unknown): value is string {
  return isIsoDate(value) && /^(19|20)/.test(value);
}

/**
 * The version of the Türkiye natural gas rule a calculation follows: `v3.1` where
 * the environment has enabled `natural_gas_v31`, else `v2.1`. The API answers
 * which (`ReleaseParametersDTO.naturalGas`); no client chooses it.
 */
export const NATURAL_GAS_RULES = Object.freeze(['v2.1', 'v3.1'] as const);
export type NaturalGasRule = (typeof NATURAL_GAS_RULES)[number];

/** One equipment type's line on a refrigerant record (D3, D7). */
export interface RefrigerantEquipmentLine extends EnteredEquipmentMasses {
  /** The equipment type from EQUIPMENT_TYPES; once per record. */
  equipmentType: EquipmentType;
  /** Installed capacity in kg. */
  capacityKg: number;
  /** Refill amount in kg. */
  refillKg: number;
  /** Whether to use the default or alternative leak rate. */
  leakRateChoice: LeakRateChoice;
}

/** At write time either representation can supply each mass. */
export type EquipmentLineInput = Pick<RefrigerantEquipmentLine, 'equipmentType' | 'leakRateChoice'>
  & ({ capacityKg: number; capacityEntered?: EnteredEquipmentMass } | { capacityKg?: number; capacityEntered: EnteredEquipmentMass })
  & ({ refillKg: number; refillEntered?: EnteredEquipmentMass } | { refillKg?: number; refillEntered: EnteredEquipmentMass });

/**
 * Per-record parameters for Refrigerants (D3, D7): one record per gas, with one
 * line per equipment type. The record's `kg` activity value is the sum of the
 * lines' capacities.
 */
export interface RefrigerantRecordParameters {
  equipment: readonly RefrigerantEquipmentLine[];
}

/**
 * Where a facility's own generation sits against its grid meter (spec v2.5 §2,
 * Decisions 2026-11-20 D5): `A` behind the meter, `B` and `C` named but not
 * accepted until LP7-09 (`self-gen-model`).
 */
export const GENERATION_TOPOLOGIES = Object.freeze(['A', 'B', 'C'] as const);
export type GenerationTopology = (typeof GENERATION_TOPOLOGIES)[number];

export function isGenerationTopology(value: unknown): value is GenerationTopology {
  return typeof value === 'string' && (GENERATION_TOPOLOGIES as readonly string[]).includes(value);
}

/** The topologies a self-generation block is accepted with today: `A` only. */
export const ACCEPTED_GENERATION_TOPOLOGIES = Object.freeze(['A'] as const satisfies readonly GenerationTopology[]);
export type AcceptedGenerationTopology = (typeof ACCEPTED_GENERATION_TOPOLOGIES)[number];

export function isAcceptedGenerationTopology(value: unknown): value is AcceptedGenerationTopology {
  return typeof value === 'string' && (ACCEPTED_GENERATION_TOPOLOGIES as readonly string[]).includes(value);
}

/** What a facility's own generation runs on (`self-gen-model`). */
export const SELF_GENERATION_SOURCES = Object.freeze(['solar', 'wind', 'natural_gas_chp', 'diesel_generator'] as const);
export type SelfGenerationSource = (typeof SELF_GENERATION_SOURCES)[number];

export function isSelfGenerationSource(value: unknown): value is SelfGenerationSource {
  return typeof value === 'string' && (SELF_GENERATION_SOURCES as readonly string[]).includes(value);
}

/**
 * Per-record parameters for Electricity: the optional self-generation block
 * (`self-gen-model`). All or nothing: when any field is present, the topology,
 * the source and the generated kWh are required. Every kWh field is kWh
 * whatever the record's unit. The block is never priced: Scope 2 stays the
 * record's value (the grid import) × the year's grid factor. A null field is
 * an absent one, at every layer.
 */
export interface ElectricityRecordParameters {
  generationTopology?: GenerationTopology | null;
  selfGenerationSource?: SelfGenerationSource | null;
  /** kWh generated on site; 0 or more. */
  selfGeneratedKwh?: number | null;
  /** kWh of the generation exported to the grid; 0 up to `selfGeneratedKwh`. */
  exportedToGridKwh?: number | null;
  /** The facility's total consumption in kWh; above 0. */
  facilityConsumptionKwh?: number | null;
}

/** The keys of a self-generation block, in their stated order. */
export const SELF_GENERATION_KEYS = Object.freeze([
  'generationTopology',
  'selfGenerationSource',
  'selfGeneratedKwh',
  'exportedToGridKwh',
  'facilityConsumptionKwh',
] as const satisfies readonly (keyof ElectricityRecordParameters)[]);

/**
 * Union of all category-specific record parameters (D3).
 * Each category that takes per-record inputs has its own shape; the record's
 * category tells which (`recordParameterShape`), never the keys present.
 */
export type RecordParameters =
  | NaturalGasRecordParameters
  | RefrigerantRecordParameters
  | ElectricityRecordParameters;

/** The parameter shape a category takes (`recordParameterShape`). */
export type RecordParameterShape = 'natural_gas' | 'refrigerant' | 'electricity';

/**
 * Which parameter shape a `category` record takes, or null when it takes none.
 * The one category list the DTO, the engine guard and the web read
 * (`self-gen-model`, design 2).
 */
export function recordParameterShape(category: string): RecordParameterShape | null {
  switch (category) {
    case 'Natural Gas':
      return 'natural_gas';
    case 'Refrigerants':
    case 'Fire Suppression':
      return 'refrigerant';
    case 'Electricity':
      return 'electricity';
    default:
      return null;
  }
}

/** The first problem with a self-generation block (`selfGenerationIssue`). */
export type SelfGenerationIssue =
  | {
      code: 'parameters_required';
      input: Extract<ParametersRequiredInput, 'generationTopology' | 'selfGenerationSource' | 'selfGeneratedKwh'>;
    }
  | { code: 'parameters_not_applicable' }
  | { code: 'record_parameters_invalid' };

function hasSelfGeneration(parameters: object): boolean {
  return SELF_GENERATION_KEYS.some(key => (parameters as ElectricityRecordParameters)[key] != null);
}

/**
 * The first problem with an Electricity record's self-generation block, or null
 * when there is none (`self-gen-model`, design 3). A null field is an absent
 * one, and a block with nothing left is no block. The order is fixed: a
 * missing topology, source, then generated kWh; a topology other than `A`;
 * exports above the generation. Field types and ranges are the DTO's rule.
 */
export function selfGenerationIssue(
  parameters: ElectricityRecordParameters | null | undefined,
): SelfGenerationIssue | null {
  if (parameters === null || parameters === undefined) return null;
  if (!hasSelfGeneration(parameters)) return null;
  if (parameters.generationTopology == null) return { code: 'parameters_required', input: 'generationTopology' };
  if (parameters.selfGenerationSource == null) return { code: 'parameters_required', input: 'selfGenerationSource' };
  if (parameters.selfGeneratedKwh == null) return { code: 'parameters_required', input: 'selfGeneratedKwh' };
  if (!isAcceptedGenerationTopology(parameters.generationTopology)) return { code: 'parameters_not_applicable' };
  if (parameters.exportedToGridKwh != null && parameters.exportedToGridKwh > parameters.selfGeneratedKwh) {
    return { code: 'record_parameters_invalid' };
  }
  return null;
}

/**
 * The snapshot input names a self-generation block echoes (`self-gen-model`,
 * design 5): each is its parameter key, written in this order, origin `user`.
 * Defined here, beside the type they are keys of, for the engine and any
 * reader (`self-gen-form`, design 9).
 */
export const SELF_GENERATED_KWH_INPUT = 'selfGeneratedKwh' satisfies keyof ElectricityRecordParameters;
export const EXPORTED_TO_GRID_KWH_INPUT = 'exportedToGridKwh' satisfies keyof ElectricityRecordParameters;
export const FACILITY_CONSUMPTION_KWH_INPUT = 'facilityConsumptionKwh' satisfies keyof ElectricityRecordParameters;

/** The derived input a gross TR natural gas energy bill echoes (ng-kwh-engine). */
export const GROSS_TO_NET_RATIO_INPUT = 'grossToNetRatio';

/**
 * The inputs a Türkiye gas calculation names under specification v3.1: the
 * corrected volume of a metered m³ reading, the Sm³ (9,155 kcal) the factor
 * prices, and the invoice constant that turns gross kWh into that Sm³.
 */
export const CORRECTED_VOLUME_INPUT = 'correctedVolumeStdM3';
export const NORMALISED_VOLUME_INPUT = 'normalisedVolumeSm3';
export const GROSS_KWH_PER_SM3_INPUT = 'grossKwhPerSm3';

/**
 * How far a record's grid import may sit from the import its self-generation
 * block implies before the energy balance warns: 5% of the expected import
 * (Decisions 2026-11-20, D6). A methodology value, not a tuning knob.
 */
export const ENERGY_BALANCE_TOLERANCE = 0.05;

/** The relative slack below which a gap counts as exactly 5%: floating point
 *  would otherwise warn at 1.05 kWh against 1 kWh (outside review of 833db34c). */
const ENERGY_BALANCE_ROUNDING = 1e-9;

/**
 * Half a unit in the last place of `x`: how far a typed decimal can sit from
 * the double that stores it. A small expected import from two large figures
 * (1,000,000.1 − 1,000,000) carries their storage error whole (outside review
 * of 001d6f1c); figures stored exactly (1,000,000,000) carry none, so a real
 * 5.1% gap between them still warns (outside review of b8b0d78b).
 */
function halfUlp(x: number): number {
  return x === 0 || !Number.isFinite(x) ? 0 : 2 ** (Math.floor(Math.log2(Math.abs(x))) - 53);
}

/** The energy balance of an Electricity record with a facility consumption (`selfGenerationBalance`). */
export interface SelfGenerationBalance {
  /** The record's quantity, in kWh. */
  importKwh: number;
  /** Facility consumption − generation + exports, in kWh; may be zero or less. */
  expectedImportKwh: number;
  /** Whether the gap is worth a warning. A warning never blocks anything. */
  warns: boolean;
}

/**
 * The energy balance of an Electricity record (D6; `self-gen-form`, design 5),
 * or null when nothing can be checked: no block, no facility consumption, no
 * generated kWh, no quantity, or a unit with no route to kWh. It warns when
 * the import differs from the expected import by MORE than 5% of the expected
 * import, or when the expected import is zero or less and the import is above
 * zero. Data Entry and the review sheet both read it; nothing stores it.
 */
export function selfGenerationBalance(
  importValue: number | null | undefined,
  importUnit: string | null | undefined,
  block: ElectricityRecordParameters | null | undefined,
): SelfGenerationBalance | null {
  if (block === null || block === undefined) return null;
  const consumption = block.facilityConsumptionKwh;
  const generated = block.selfGeneratedKwh;
  if (consumption == null || generated == null) return null;
  if (importValue == null || !Number.isFinite(importValue) || !importUnit) return null;
  if (!Object.hasOwn(CEILING_UNIT_MULTIPLIERS, importUnit)) return null;
  const route = CEILING_UNIT_MULTIPLIERS[importUnit];
  if (route.base !== 'kWh') return null;
  const importKwh = importValue * route.multiplier;
  const exported = block.exportedToGridKwh ?? 0;
  const expectedImportKwh = consumption - generated + exported;
  // What the operands' storage can move the gap by, on both sides of the
  // comparison, so an exact 5% reads as 5% and nothing more is forgiven.
  const rounding = 2 * (halfUlp(consumption) + halfUlp(generated) + halfUlp(exported) + halfUlp(importKwh));
  const warns =
    expectedImportKwh <= 0
      ? importKwh > 0
      : Math.abs(importKwh - expectedImportKwh) >
        expectedImportKwh * ENERGY_BALANCE_TOLERANCE * (1 + ENERGY_BALANCE_ROUNDING) + rounding;
  return { importKwh, expectedImportKwh, warns };
}

/**
 * The record a fuel-sourced generation's fuel is entered as (D5): a category,
 * and the activity type within it, or null for any record of the category.
 */
export interface GenerationFuelRecordKind {
  category: Category;
  activityType: string | null;
}

/**
 * Which fuel record each self-generation source needs (D5), or null for a
 * renewable source. CHP gas is part of the site's Natural Gas record, which
 * stores no activity type; a generator's diesel is the site's Fuel record for
 * diesel. Mobile Combustion never counts: a generator is stationary.
 */
export const SELF_GENERATION_FUEL_RECORDS: Readonly<Record<SelfGenerationSource, GenerationFuelRecordKind | null>> =
  Object.freeze({
    solar: null,
    wind: null,
    natural_gas_chp: Object.freeze({ category: 'Natural Gas', activityType: null }),
    diesel_generator: Object.freeze({ category: 'Fuel', activityType: 'diesel' }),
  });

/**
 * The fuel record a record's self-generation block needs (D5), or null: not an
 * Electricity record, no block, or a renewable source.
 */
export function generationFuelRecordFor(record: {
  category: string;
  parameters?: unknown;
}): GenerationFuelRecordKind | null {
  if (recordParameterShape(record.category) !== 'electricity') return null;
  const block = normalizeRecordParameters(record.parameters) as ElectricityRecordParameters | null;
  const source = block?.selfGenerationSource;
  return isSelfGenerationSource(source) ? SELF_GENERATION_FUEL_RECORDS[source] : null;
}

/**
 * Whether a fuel-sourced Electricity record's fuel record exists (D5;
 * `ActivityRecordDTO.generationFuelRecord`).
 */
export const GENERATION_FUEL_RECORD_STATES = Object.freeze(['present', 'missing'] as const);
export type GenerationFuelRecordState = (typeof GENERATION_FUEL_RECORD_STATES)[number];

export function isGenerationFuelRecordState(value: unknown): value is GenerationFuelRecordState {
  return typeof value === 'string' && (GENERATION_FUEL_RECORD_STATES as readonly string[]).includes(value);
}

/**
 * Stored parameters as the engine and K11 read them: a null field is an absent
 * one, and an object with nothing left is no parameters at all.
 */
export function normalizeRecordParameters(parameters: unknown): RecordParameters | null {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return null;
  const entries = Object.entries(parameters).filter(([, value]) => value !== null && value !== undefined);
  return entries.length === 0 ? null : (Object.fromEntries(entries) as unknown as RecordParameters);
}

/**
 * Whether a geography takes the TR factor package's calculation rules (D11): the
 * natural gas chain (D5) and the refrigerant capacity method (D7). The one place
 * the engine names a country.
 */
export function usesTrCalculationRules(geographyCode: string): boolean {
  return geographyCode === 'TR';
}

/** kWh per kcal, definitional: 4.184 kJ per kcal, 3,600 kJ per kWh (D5). */
export const KWH_PER_KCAL = 4.184 / 3600;

/**
 * Gross kWh per Sm³ (9,155 kcal), the constant Türkiye gas invoices are
 * converted with: specification v3.1 §1, D-20261230-05. Not derived from 9,155,
 * and not a release parameter: `reference_gcv` stays the release's.
 */
export const GROSS_KWH_PER_SM3 = 10.64;
/** The gross calorific value a quantity in Sm³ is normalised to, and the one a blank billed value stands for (specification v3.1 §1). */
export const SM3_GCV_KCAL = 9155;
/** The only net calorific value a quantity already in Sm³ (9,155 kcal) takes (specification v3.1 §1). */
export const SM3_NCV_KCAL = 8250;

/** The Türkiye gas inputs specification v3.1 can read in two ways: only the invoice says which. */
export const GAS_CONFIRMATION_SHAPES = Object.freeze(['sm3_billed_gcv', 'sm3_ncv', 'm3_ncv'] as const);
export type GasConfirmationShape = (typeof GAS_CONFIRMATION_SHAPES)[number];

/** Which of them a unit (canonical) and its parameters are, or null when they have one meaning. */
export function gasConfirmationShape(unit: string, parameters: NaturalGasRecordParameters | null | undefined): GasConfirmationShape | null {
  const ncv = parameters?.ncvKcalPerSm3 ?? null;
  if (unit === 'standard_cubic_metres') {
    if ((parameters?.billedGcvKcalPerSm3 ?? null) !== null) return 'sm3_billed_gcv';
    return ncv !== null && ncv !== SM3_NCV_KCAL ? 'sm3_ncv' : null;
  }
  return unit === 'cubic_metres' && ncv !== null ? 'm3_ncv' : null;
}

export interface NaturalGasQuantities {
  /** The corrected volume, std m³; null for a unit that has none. */
  correctedStdM3: number | null;
  /** The volume at the reference calorific value, Sm³ (9,155 kcal); null for net energy. */
  normalisedSm3: number | null;
  /** The gross energy the invoice prints, kWh; null for net energy. */
  invoiceKwh: number | null;
}

/**
 * The volumes and the invoice energy of a Türkiye gas quantity (specification
 * v3.1): the one arithmetic behind the engine's figure, the form's preview and
 * the review sheet. Unrounded. Null while an input it needs is missing.
 */
export function naturalGasQuantities(
  entry: { value: number; unit: string; parameters?: NaturalGasRecordParameters | null },
  reference: { gcvKcalPerSm3: number; grossKwhPerSm3: number },
): NaturalGasQuantities | null {
  const { value, unit } = entry;
  const p = entry.parameters ?? null;
  if (unit === 'kWh' || unit === 'MWh') {
    const kwh = unit === 'MWh' ? value * 1000 : value;
    if (p?.cvBasis === 'net') return { correctedStdM3: null, normalisedSm3: null, invoiceKwh: null };
    return p?.cvBasis === 'gross' ? { correctedStdM3: null, normalisedSm3: kwh / reference.grossKwhPerSm3, invoiceKwh: kwh } : null;
  }
  if (unit === 'standard_cubic_metres') return { correctedStdM3: null, normalisedSm3: value, invoiceKwh: value * reference.grossKwhPerSm3 };
  const factor = unit === 'corrected_cubic_metres' ? 1 : unit === 'cubic_metres' ? (p?.volumeCorrectionFactor ?? null) : null;
  if (factor === null) return null;
  const correctedStdM3 = value * factor;
  const normalisedSm3 = correctedStdM3 * ((p?.billedGcvKcalPerSm3 ?? reference.gcvKcalPerSm3) / reference.gcvKcalPerSm3);
  return { correctedStdM3, normalisedSm3, invoiceKwh: normalisedSm3 * reference.grossKwhPerSm3 };
}

/** Specification v2.1 §2.4: a standard m³ at 15 °C to 0 °C, exactly 273/288. */
export const LEAKAGE_TEMPERATURE_RATIO = 273 / 288;
/** Specification v2.1 §2.1: the AR6 GWP of fugitive methane. */
export const FUGITIVE_CH4_GWP = 29.8;

/** kgCO2e per standard m³ (15 °C) of leaked network gas of a given composition. */
export function networkGasLeakageFactor(densityKgPerSm3: number, methaneShare: number): number {
  return LEAKAGE_TEMPERATURE_RATIO * densityKgPerSm3 * methaneShare * FUGITIVE_CH4_GWP;
}

/** The vehicle modes a TR Mobile Combustion record names (D6), priced per litre. */
export const MOBILE_MODE_ACTIVITY_TYPES = Object.freeze([
  'on_road_petrol',
  'on_road_diesel',
  'on_road_lpg',
  'off_road_petrol',
  'off_road_diesel',
] as const);

/**
 * Marine gas oil (UAT2 BUG-R2-11): the TR Mobile Combustion type priced per
 * kg, from the supplementary IPCC edition, beside the per-litre vehicle modes.
 */
export const MARINE_GAS_OIL_ACTIVITY_TYPE = 'marine_gas_oil';

/** The units a TR marine gas oil record is offered: a Bunker Delivery Note's mass. */
export const MARINE_GAS_OIL_UNITS = Object.freeze(['kg', 'tonnes'] as const);

/** The units TR natural gas is offered in, in the order Data Entry lists them. */
export const TR_NATURAL_GAS_UNITS = Object.freeze(['cubic_metres', 'standard_cubic_metres', 'kWh', 'MWh'] as const);

/** The same under specification v3.1, in the invoice's order: metered, corrected, normalised, energy. */
export const TR_NATURAL_GAS_UNITS_V31 = Object.freeze([
  'cubic_metres',
  'corrected_cubic_metres',
  'standard_cubic_metres',
  'kWh',
  'MWh',
] as const);

/** The units Türkiye natural gas takes under one version of its rule. */
export function trNaturalGasUnits(rule: NaturalGasRule): readonly string[] {
  return rule === 'v3.1' ? TR_NATURAL_GAS_UNITS_V31 : TR_NATURAL_GAS_UNITS;
}

/**
 * The gases a NEW Refrigerants record is not offered (UAT round 4, BUG-12):
 * HFC-227ea and SF6 are fire suppression and switchgear agents, entered under
 * Fire Suppression. A stored refrigerant record that names one keeps it.
 */
export const REFRIGERANT_TYPES_NOT_OFFERED = Object.freeze(['HFC-227ea', 'SF6'] as const);

/**
 * The activity types Data Entry offers a NEW record (LP4-02
 * PR4). Under the TR rules a Mobile Combustion record names one of the five
 * vehicle modes or marine gas oil, since the TR releases price no other. A new
 * Refrigerants record is offered no fire suppression gas, in any geography
 * (`REFRIGERANT_TYPES_NOT_OFFERED`). Every other case is the category's whole
 * list. A stored record keeps whatever type it already names
 * (`isRecordActivityTypeAllowed` is unchanged).
 */
export function offeredActivityTypes(category: string, geographyCode: string | null): readonly ActivityTypeSpec[] {
  const types = recordActivityTypesFor(category);
  if (category === 'Refrigerants') {
    return types.filter((t) => !(REFRIGERANT_TYPES_NOT_OFFERED as readonly string[]).includes(t.value));
  }
  if (category !== 'Mobile Combustion' || geographyCode === null || !usesTrCalculationRules(geographyCode)) return types;
  return types.filter(
    (t) => (MOBILE_MODE_ACTIVITY_TYPES as readonly string[]).includes(t.value) || t.value === MARINE_GAS_OIL_ACTIVITY_TYPE,
  );
}

/**
 * The units Data Entry offers a NEW record (LP4-02 PR4, D11): the category's
 * own (`unitsForCategory`), narrowed under the TR rules to what the engine
 * prices there. TR natural gas is offered as a metered m³ or Sm³ reading, then
 * as a bill in kWh or MWh, which the form prices on the `cvBasis` the author
 * states (`ng-kwh-form`); a TR vehicle mode is per litre, and TR marine
 * gas oil a mass, kg or tonnes (`activityType` names which one is chosen).
 */
export function unitsForRecord(
  category: string,
  geographyCode: string | null,
  activityType?: string | null,
  gasRule: NaturalGasRule = 'v2.1',
): readonly ActivityUnitSpec[] {
  const units = unitsForCategory(category);
  if (geographyCode === null || !usesTrCalculationRules(geographyCode)) return units;
  const only = (values: readonly string[]) => units.filter((u) => values.includes(u.value));
  if (category === 'Natural Gas') {
    // In the rule's own order: the volumes first, so a new record still starts
    // on m³ (ng-kwh-form, Decision 1).
    return trNaturalGasUnits(gasRule).flatMap((value) => ACTIVITY_UNITS.filter((u) => u.value === value));
  }
  if (category === 'Mobile Combustion') {
    if (activityType !== MARINE_GAS_OIL_ACTIVITY_TYPE) return only(['litres']);
    // In MARINE_GAS_OIL_UNITS' order, so kg is the one a new record starts on.
    return MARINE_GAS_OIL_UNITS.flatMap((value) => units.filter((u) => u.value === value));
  }
  return units;
}

/** One release parameter as `GET /api/v1/factors/parameters` lists it (D2). */
export interface ReleaseParameterDTO {
  key: string;
  /** The equipment type of a leak rate; null for a reference value. */
  equipmentType: string | null;
  value: number;
  /** `PARAMETER_UNITS[key]`. */
  unit: string;
  isDefault: boolean;
  source: string;
}

/**
 * The parameters a TR calculation of one lookup would read (LP4-02 PR4):
 * the conversion's release for a natural gas volume, the factor's for a gas
 * bill in kWh or MWh (`ng-kwh-form`) and for a refrigerant, resolved by the
 * engine's own lookup. `release` is null, with no parameters,
 * where no path resolves or the TR rules do not apply, so a form holds no
 * value of its own: 8,250 and a leak rate come from here, never a constant.
 */
export interface ReleaseParametersDTO {
  release: FactorReleaseSnapshot | null;
  parameters: ReleaseParameterDTO[];
  /**
   * How Türkiye natural gas is entered and priced here, whether or not a release
   * resolves: answered for that query alone, and only once the environment has
   * enabled specification v3.1. Absent is the former rule, `v2.1`.
   */
  naturalGas?: NaturalGasEntryDTO;
}

export interface NaturalGasEntryDTO {
  rule: Exclude<NaturalGasRule, 'v2.1'>;
  /** Gross kWh per Sm³ (9,155 kcal): the invoice constant, `GROSS_KWH_PER_SM3`. */
  grossKwhPerSm3: number;
}

/** Query of `GET /api/v1/factors/parameters`. */
export interface ReleaseParametersQuery {
  category: string;
  activityType?: string;
  geographyCode: string;
  year: number;
  /**
   * The record's unit (`ng-kwh-form`). Natural gas in kWh or MWh resolves the
   * net factor as a bill's calculation does, and answers with that factor's
   * release; no unit, m³ or Sm³ keeps the Sm³ conversion's release, and any
   * other unit answers no release.
   */
  unit?: string;
}

/** A status a calculation may resolve from — `withdrawn` never counts as coverage. */
export type LiveFactorStatus = Exclude<FactorStatus, 'withdrawn'>;

/**
 * One geography and reporting year the library can price (UAT round 2,
 * BUG-R2-09): at least one factor in a sealed release of each listed status,
 * authoritative first. Coarse by design — a category missing inside a covered
 * year still answers `no_factor` on its own preview.
 */
export interface FactorCoverageEntry {
  geographyCode: string;
  reportingYear: number;
  statuses: LiveFactorStatus[];
  /**
   * The inventory categories with at least one priced factor for this
   * geography and year, in `CATEGORIES` order (Phase 3, Bug Report v5 item
   * 17): the inventory boundary table offers a category only where it is here.
   */
  categories: Category[];
}

/**
 * `GET /api/v1/factors/coverage`: what the library covers under the pricing
 * policy — authoritative releases only where placeholders are refused, so the
 * Data Entry legend never claims a year the engine would refuse. Sorted by
 * geography, then year. No factor value, edition or release id leaves here.
 */
export interface FactorCoverageDTO {
  entries: FactorCoverageEntry[];
}

/** Statuses a release can be loaded with — `withdrawn` is reached, not loaded. */
const LOADABLE_STATUSES: readonly string[] = ['authoritative', 'placeholder', 'fixture'];

/**
 * Control, formatting, surrogate and default-ignorable characters (bidi
 * overrides, zero-width marks, NUL, a lone surrogate, a Hangul filler, a
 * combining grapheme joiner). An invisible difference in a publisher's name
 * would rank as a SECOND publisher — turning its keys ambiguous and escaping
 * the per-publisher ordinal rule; a bidi override reorders a report.
 * (Look-alike letters from other scripts are refused by the closed registry,
 * `FACTOR_PUBLISHERS`.)
 */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;

/**
 * An https URL with a host and nothing before it: no `user@` part, which
 * would make `https://www.gov.uk@evil.example/` a link to evil.example, and
 * no backslash, which browsers read as a slash.
 */
const PROVENANCE_URL = /^https:\/\/[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$/;

/** The definitional family of a unit token, or undefined for an unknown one. */
export function unitDimensionOf(unit: unknown): UnitDimension | undefined {
  return ACTIVITY_UNITS.find((u) => u.value === unit)?.dimension;
}

function isBaseUnit(unit: unknown): boolean {
  const dimension = unitDimensionOf(unit);
  return dimension !== undefined && DIMENSION_BASE_UNIT[dimension] === unit;
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isYear(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1990 && (value as number) <= 2100;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf(value: unknown, list: readonly string[]): value is string {
  return typeof value === 'string' && list.includes(value);
}

/** Why a text value is unacceptable, or null when it is clean: nonblank, at
 * most `max` UTF-16 units (never more characters than PostgreSQL's
 * `char_length` counts), NFC, no edge space, no control or invisible
 * formatting character — the factor library's and the boundary's rule. */
export function textIssue(value: unknown, max: number): string | null {
  if (!isText(value)) return 'is required';
  if (value !== value.trim()) return 'has leading or trailing white space';
  if (value.length > max) return `is longer than ${max} characters`;
  if (CONTROL_OR_FORMAT.test(value)) return 'contains a control or invisible formatting character';
  if (value !== value.normalize('NFC')) return 'is not in Unicode NFC form';
  return null;
}

/**
 * The activity types a factor or conversion of this category may carry under a
 * release of this status: the category's own (its implicit one included), and
 * `UNSPECIFIED_ACTIVITY_TYPE` only in a non-authoritative release.
 */
function factorActivityTypesFor(category: string, status: string | null): string[] {
  const own = (categoryActivityTypes(category)?.types ?? []).map((t) => t.value);
  return status === 'authoritative' ? own : [...own, UNSPECIFIED_ACTIVITY_TYPE];
}

/**
 * Every reason this release may not be loaded — empty when it may. Checks what
 * the database cannot: types and vocabulary, the registered publisher, the
 * provenance and review an authoritative release must carry, the scope, basis,
 * unit and gas rules, and duplicates within the file.
 */
export function validateFactorReleaseImport(input: unknown): FactorImportIssue[] {
  const publishers = FACTOR_PUBLISHERS;
  const issues: FactorImportIssue[] = [];
  const fail = (path: string, message: string) => issues.push({ path, message });
  if (
    !isObject(input) ||
    !isObject(input.release) ||
    !Array.isArray(input.factors) ||
    !Array.isArray(input.conversions) ||
    !Array.isArray(input.parameters)
  ) {
    return [{ path: '', message: 'must be an object with release, factors[], conversions[] and parameters[]' }];
  }
  const release = input.release;
  const factors: unknown[] = input.factors;
  const conversions: unknown[] = input.conversions;
  const parameters: unknown[] = input.parameters;
  // Echoed into messages only once it is known to be one of ours.
  const status = isOneOf(release.status, LOADABLE_STATUSES) ? release.status : null;
  const authoritative = status === 'authoritative';
  const limits = FACTOR_IMPORT_TEXT_LIMITS;

  for (const field of ['publisher', 'title', 'edition'] as const) {
    const problem = textIssue(release[field], limits[field]);
    if (problem) fail(`release.${field}`, problem);
  }
  // The registry, then the pairing the database's CHECKs enforce — refused
  // here with a reason rather than by a constraint's name.
  if (textIssue(release.publisher, limits.publisher) === null) {
    const publisher = release.publisher as string;
    const internal: readonly string[] = Object.values(INTERNAL_FACTOR_PUBLISHERS);
    if (!isOneOf(publisher, publishers)) {
      fail('release.publisher', `is not a registered publisher (${publishers.join(', ')})`);
    } else if (status === 'authoritative' && internal.includes(publisher)) {
      fail('release.publisher', 'is an internal publisher, which never publishes an authoritative release');
    } else if (status === 'placeholder' || status === 'fixture') {
      const expected = INTERNAL_FACTOR_PUBLISHERS[status];
      if (publisher !== expected) fail('release.publisher', `must be ${expected} for a ${status} release`);
    }
  }
  for (const field of ['licence', 'notes', 'reviewedBy', 'sourceUrl'] as const) {
    if (release[field] === null) continue;
    const problem = textIssue(release[field], limits[field]);
    if (problem) fail(`release.${field}`, problem);
  }
  if (!Number.isInteger(release.ordinal) || (release.ordinal as number) < 1) {
    fail('release.ordinal', 'must be a positive integer');
  }
  if (status === null) {
    fail('release.status', `must be one of ${LOADABLE_STATUSES.join(', ')}`);
  }
  if (release.gwpSet !== null && !isOneOf(release.gwpSet, GWP_SETS)) {
    fail('release.gwpSet', `must be one of ${GWP_SETS.join(', ')}`);
  }
  for (const field of ['publishedAt', 'reviewedAt'] as const) {
    if (release[field] !== null && !isIsoDate(release[field])) {
      fail(`release.${field}`, 'must be an ISO date (YYYY-MM-DD)');
    }
  }
  if (isIsoDate(release.publishedAt) && isIsoDate(release.reviewedAt) && release.reviewedAt < release.publishedAt) {
    fail('release.reviewedAt', 'is earlier than the publication it reviews');
  }
  if (release.sourceUrl !== null && !(typeof release.sourceUrl === 'string' && PROVENANCE_URL.test(release.sourceUrl))) {
    fail('release.sourceUrl', 'must be an https URL with a host and no user part');
  }
  if (authoritative) {
    // Provenance and review are what make a release authoritative (F01, D24);
    // a loaded release never changes but to withdrawn, so neither can be
    // added afterwards.
    for (const field of ['sourceUrl', 'licence', 'publishedAt', 'reviewedBy', 'reviewedAt'] as const) {
      // `== null`: an omitted key is as missing as a null one.
      if (release[field] == null) fail(`release.${field}`, 'is required for an authoritative release');
    }
  }
  if (factors.length === 0 && conversions.length === 0) {
    fail('release', 'holds no factor and no conversion');
  }

  const seenFactors = new Set<string>();
  const totals = new Map<string, { value: number; coverage: unknown }>();
  const perGas: { group: string; path: string; gas: string; value: number }[] = [];
  let needsGwp = false;
  factors.forEach((row, i) => {
    const at = (field: string) => `factors[${i}].${field}`;
    if (!isObject(row)) {
      fail(`factors[${i}]`, 'is not an object');
      return;
    }
    const category = row.category;
    if (!isOneOf(category, CATEGORIES)) {
      fail(at('category'), 'is not a category');
      return;
    }
    if (!isOneOf(row.activityType, factorActivityTypesFor(category, status))) {
      fail(
        at('activityType'),
        authoritative && row.activityType === UNSPECIFIED_ACTIVITY_TYPE
          ? `is reserved for non-authoritative releases`
          : `is not an activity type of ${category}`,
      );
    }
    const gas = isOneOf(row.gas, FACTOR_GASES) ? row.gas : null;
    if (gas === null) fail(at('gas'), `must be one of ${FACTOR_GASES.join(', ')}`);
    if (!isOneOf(row.geographyCode, GEOGRAPHY_CODES)) fail(at('geographyCode'), 'is not a geography code');
    if (!isYear(row.reportingYear)) fail(at('reportingYear'), 'is not a year');
    if (!isYear(row.dataYear)) fail(at('dataYear'), 'is not a year');
    else if (isYear(row.reportingYear) && row.dataYear > row.reportingYear) {
      fail(at('dataYear'), 'is later than the reporting year it is declared for');
    }
    const scope = CATEGORY_SCOPE_MAP[category as Category];
    if (row.scope !== scope) fail(at('scope'), `must be ${scope} for ${category}`);
    const value = typeof row.factorValue === 'number' && Number.isFinite(row.factorValue) && row.factorValue >= 0
      ? row.factorValue
      : null;
    if (value === null) fail(at('factorValue'), 'must be a finite, non-negative number');
    for (const field of ['methodology', 'source'] as const) {
      const problem = textIssue(row[field], limits[field]);
      if (problem) fail(at(field), problem);
    }
    const unit = row.normalizedUnit;
    const dimension = unitDimensionOf(unit);
    if (!CATEGORY_UNITS[category as Category]?.includes(unit as string)) {
      fail(at('normalizedUnit'), `is not a unit ${category} is measured in`);
    } else if (!isBaseUnit(unit)) {
      fail(at('normalizedUnit'), `must be the base unit of its family (${DIMENSION_BASE_UNIT[dimension!]})`);
    } else if (FUEL_COMBUSTION_CATEGORIES.includes(category) && dimension === 'metered_volume') {
      // A publisher's per-m³ combustion factor comes from a calorific value
      // per STANDARD m³; read as per metered m³ it would skip the volume
      // correction and understate every reading.
      fail(
        at('normalizedUnit'),
        'a combustion factor per cubic metre is not per metered m³ — load it per standard_cubic_metres only if the publisher states 15 °C and 101.325 kPa; a per-Nm³ (0 °C) factor needs its own unit',
      );
    } else if (row.factorUnit !== factorUnitFor(unit as string)) {
      fail(at('factorUnit'), `must be ${factorUnitFor(unit as string)}`);
    }
    const needsBasis = FUEL_COMBUSTION_CATEGORIES.includes(category) && dimension === 'energy';
    if (needsBasis ? !isOneOf(row.calorificBasis, ['gross', 'net']) : row.calorificBasis !== 'not_applicable') {
      fail(at('calorificBasis'), needsBasis ? 'must be gross or net for a fuel quoted per unit of energy' : 'must be not_applicable');
    }
    const isScope2 = scope === 2;
    if (isScope2 ? !isOneOf(row.scope2Method, ['location', 'market']) : row.scope2Method !== 'not_applicable') {
      fail(at('scope2Method'), isScope2 ? 'must be location or market' : 'must be not_applicable');
    }
    if (gas === CALCULATION_GAS) {
      if (!isOneOf(row.gasCoverage, FACTOR_GAS_COVERAGES)) {
        fail(at('gasCoverage'), `must be one of ${FACTOR_GAS_COVERAGES.join(', ')} on a ${CALCULATION_GAS} row`);
      } else if (isCapacityMethodCategory(category) && row.gasCoverage !== 'all_ghg') {
        fail(at('gasCoverage'), 'must be all_ghg for a refrigerant or fire suppression agent — its total is the gas itself');
      }
      if (row.gasCoverage !== 'co2_only') needsGwp = true;
    } else if (gas !== null) {
      if (row.gasCoverage !== null) fail(at('gasCoverage'), 'must be null on a per-gas row');
      if (isCapacityMethodCategory(category)) {
        fail(at('gas'), `a refrigerant or fire suppression agent is quoted as one ${CALCULATION_GAS} total`);
      }
      if (gas === 'CH4' || gas === 'N2O') needsGwp = true;
    }
    const key = identityKey({ ...row, releaseId: null }, FACTOR_IDENTITY_FIELDS);
    if (seenFactors.has(key)) fail(at('gas'), 'duplicates an earlier factor row');
    seenFactors.add(key);
    // A calculation multiplies the CO2e row only, so a per-gas breakdown with
    // no total beside it would be disclosed but never priced.
    const group = identityKey({ ...row, releaseId: null, gas: null }, FACTOR_IDENTITY_FIELDS);
    if (gas === CALCULATION_GAS && value !== null) totals.set(group, { value, coverage: row.gasCoverage });
    else if (gas !== null && gas !== CALCULATION_GAS && value !== null) perGas.push({ group, path: at('gas'), gas, value });
  });
  for (const { group, path, gas, value } of perGas) {
    const total = totals.get(group);
    if (!total) {
      fail(path, `has no ${CALCULATION_GAS} total beside it`);
    } else if (total.coverage === 'co2_only' && (gas === 'CH4' || gas === 'N2O')) {
      fail(path, `contradicts a ${CALCULATION_GAS} total that covers CO2 only`);
    } else if (gas !== 'CO2_biogenic' && value > total.value) {
      // Biogenic CO2 sits outside the total and may exceed it; a share of the
      // total may not.
      fail(path, `exceeds the ${CALCULATION_GAS} total it is part of`);
    }
  }
  if (authoritative && needsGwp && release.gwpSet === null) {
    fail('release.gwpSet', 'is required for an authoritative release that weights any gas other than CO2');
  }

  const seenConversions = new Set<string>();
  conversions.forEach((row, i) => {
    const at = (field: string) => `conversions[${i}].${field}`;
    if (!isObject(row)) {
      fail(`conversions[${i}]`, 'is not an object');
      return;
    }
    const category = row.category;
    if (!isOneOf(category, CATEGORIES)) {
      fail(at('category'), 'is not a category');
      return;
    }
    if (!isOneOf(row.activityType, factorActivityTypesFor(category, status))) {
      fail(
        at('activityType'),
        authoritative && row.activityType === UNSPECIFIED_ACTIVITY_TYPE
          ? 'is reserved for non-authoritative releases'
          : `is not an activity type of ${category}`,
      );
    }
    if (!isOneOf(row.geographyCode, GEOGRAPHY_CODES)) fail(at('geographyCode'), 'is not a geography code');
    if (!isYear(row.reportingYear)) fail(at('reportingYear'), 'is not a year');
    if (!isYear(row.dataYear)) fail(at('dataYear'), 'is not a year');
    else if (isYear(row.reportingYear) && row.dataYear > row.reportingYear) {
      fail(at('dataYear'), 'is later than the reporting year it is declared for');
    }
    for (const field of ['fromUnit', 'toUnit'] as const) {
      if (!CATEGORY_UNITS[category as Category]?.includes(row[field] as string)) {
        fail(at(field), `is not a unit ${category} is measured in`);
      } else if (!isBaseUnit(row[field])) {
        fail(at(field), 'must be the base unit of its family — definitional steps run in code');
      }
    }
    const from = unitDimensionOf(row.fromUnit);
    const to = unitDimensionOf(row.toUnit);
    // A step inside one family is a definition, kept in code; only a step
    // across families depends on the fuel, the country and the year.
    if (from !== undefined && from === to) {
      fail(at('toUnit'), 'is in the same unit family as fromUnit — that conversion is definitional, not sourced');
    }
    if (!(typeof row.multiplier === 'number' && Number.isFinite(row.multiplier) && row.multiplier > 0)) {
      fail(at('multiplier'), 'must be a finite, positive number');
    }
    const energy = from === 'energy' || to === 'energy';
    if (energy ? !isOneOf(row.calorificBasis, ['gross', 'net']) : row.calorificBasis !== 'not_applicable') {
      fail(at('calorificBasis'), energy ? 'must be gross or net for a step to or from energy' : 'must be not_applicable');
    }
    const gasVolume = (d: UnitDimension | undefined) => d === 'metered_volume' || d === 'standard_volume';
    if (gasVolume(from) || gasVolume(to)) {
      const problem = textIssue(row.referenceConditions, limits.referenceConditions);
      if (problem) {
        fail(at('referenceConditions'), problem === 'is required' ? 'is required for a volume step' : problem);
      } else if (
        (from === 'standard_volume' || to === 'standard_volume') &&
        row.referenceConditions !== STANDARD_REFERENCE_CONDITIONS
      ) {
        // A step stated at other conditions (0 °C "normal" m³) is not a step
        // to or from a standard cubic metre.
        fail(at('referenceConditions'), `must be ${STANDARD_REFERENCE_CONDITIONS} for a step to or from standard_cubic_metres`);
      }
    } else if (row.referenceConditions !== null) {
      const problem = textIssue(row.referenceConditions, limits.referenceConditions);
      if (problem) fail(at('referenceConditions'), problem);
    }
    const problem = textIssue(row.basis, limits.basis);
    if (problem) fail(at('basis'), problem);
    const key = identityKey({ ...row, releaseId: null }, CONVERSION_IDENTITY_FIELDS);
    if (seenConversions.has(key)) fail(at('toUnit'), 'duplicates an earlier conversion row');
    seenConversions.add(key);
  });

  // Parameters validation (LP4-02, D2).
  const seenParameters = new Set<string>();
  // Track defaults per (key, subject) to ensure one default per subject.
  const defaultsPerSubject = new Map<string, string>();
  const alternatives = new Map<string, string>();
  parameters.forEach((row, i) => {
    const at = (field: string) => `parameters[${i}].${field}`;
    if (!isObject(row)) {
      fail(`parameters[${i}]`, 'is not an object');
      return;
    }
    const key = row.key;
    if (!isOneOf(key, PARAMETER_KEYS)) {
      fail(at('key'), `must be one of ${PARAMETER_KEYS.join(', ')}`);
      return;
    }
    const subject = row.subject;
    // leak_rate requires an equipment type; a reference value requires null.
    if (key === 'leak_rate') {
      if (!isOneOf(subject, EQUIPMENT_TYPES)) {
        fail(at('subject'), `must be an equipment type (${EQUIPMENT_TYPES.join(', ')}) for a leak_rate`);
      }
    } else if (subject !== null) {
      fail(at('subject'), `must be null for ${key}`);
    }
    // Positive: a reference value or a rate of zero would silently price nothing.
    // A rate is a fraction of the charge, so at most 1.
    if (!(typeof row.value === 'number' && Number.isFinite(row.value) && row.value > 0)) {
      fail(at('value'), 'must be a finite, positive number');
    } else if (key === 'leak_rate' && row.value > 1) {
      fail(at('value'), 'a leak rate is a fraction, at most 1');
    } else if (key === 'network_gas_methane_share' && row.value > 1) {
      // 92 for 0.92 would price leakage a hundred times over.
      fail(at('value'), 'a methane share is a fraction, at most 1');
    }
    const unit = PARAMETER_UNITS[key as ParameterKey];
    if (row.unit !== unit) fail(at('unit'), `must be ${unit} for ${key}`);
    if (typeof row.isDefault !== 'boolean') {
      fail(at('isDefault'), 'must be a boolean');
    } else {
      // One default per (key, subject); alternative only where defined.
      const subjectKey = `${key}:${subject ?? ''}`;
      if (row.isDefault) {
        if (defaultsPerSubject.has(subjectKey)) {
          fail(at('isDefault'), `duplicates the default for ${key}${subject ? ` / ${subject}` : ''}`);
        } else {
          defaultsPerSubject.set(subjectKey, `parameters[${i}]`);
        }
      } else {
        // Alternative: only split_air_conditioner and chiller have one (D7).
        if (key === 'leak_rate' && !EQUIPMENT_TYPES_WITH_ALTERNATIVE.includes(subject as EquipmentType)) {
          fail(at('isDefault'), `${subject} has no alternative leak rate — isDefault must be true`);
        } else if (key !== 'leak_rate') {
          fail(at('isDefault'), `${key} has no alternative — isDefault must be true`);
        } else {
          alternatives.set(subjectKey, `parameters[${i}]`);
        }
      }
    }
    const sourceProblem = textIssue(row.source, limits.source);
    if (sourceProblem) fail(at('source'), sourceProblem);
    if (row.methodology !== null) {
      const methodProblem = textIssue(row.methodology, limits.methodology);
      if (methodProblem) fail(at('methodology'), methodProblem);
    }
    const identity = identityKey({ ...row, releaseId: null }, PARAMETER_IDENTITY_FIELDS);
    if (seenParameters.has(identity)) fail(at('isDefault'), 'duplicates an earlier parameter row');
    seenParameters.add(identity);
  });
  // The package's one source for its calorific values and leak rates (D5, D11).
  const parameterRow = (key: ParameterKey) =>
    parameters.find((row) => isObject(row) && row.key === key && row.isDefault === true) as
      | { value?: unknown }
      | undefined;
  conversions.forEach((row, i) => {
    if (!isObject(row) || row.fromUnit !== 'standard_cubic_metres' || row.toUnit !== 'kWh' || row.calorificBasis !== 'net') return;
    if (!usesTrCalculationRules(row.geographyCode as string)) return;
    const ncv = parameterRow('reference_ncv')?.value;
    if (typeof ncv !== 'number') {
      fail(`conversions[${i}].multiplier`, 'a TR net Sm³ conversion needs reference_ncv in parameters[]');
    } else if (typeof row.multiplier === 'number' && Math.abs(row.multiplier - ncv * KWH_PER_KCAL) > 5e-7) {
      fail(`conversions[${i}].multiplier`, 'must be reference_ncv × 4.184 / 3,600, to six decimals');
    }
    if (parameterRow('reference_gcv') === undefined) {
      fail(`conversions[${i}].multiplier`, 'a TR net Sm³ conversion needs reference_gcv in parameters[]');
    }
    // A billed GCV divides the chain, so its range comes with it (D11): an
    // erratum without it would refuse every billed record as a library defect.
    if (parameterRow('billed_gcv_min') === undefined || parameterRow('billed_gcv_max') === undefined) {
      fail(`conversions[${i}].multiplier`, 'a TR net Sm³ conversion needs billed_gcv_min and billed_gcv_max in parameters[]');
    }
  });
  factors.forEach((row, i) => {
    if (!isObject(row) || !isCapacityMethodCategory(row.category as string)) return;
    if (!usesTrCalculationRules(row.geographyCode as string)) return;
    if (parameterRow('leak_rate') === undefined) {
      fail(`factors[${i}].category`, `a TR ${row.category} factor needs a default leak_rate in parameters[]`);
    }
  });
  for (const [subjectKey, path] of alternatives) {
    if (!defaultsPerSubject.has(subjectKey)) fail(`${path}.isDefault`, 'an alternative rate needs a default beside it');
  }
  // A billed GCV range is a pair, its lower bound below its upper (D11): one
  // bound alone would refuse every bill on one side and none on the other.
  const gcvMin = parameterRow('billed_gcv_min');
  const gcvMax = parameterRow('billed_gcv_max');
  if ((gcvMin === undefined) !== (gcvMax === undefined)) {
    fail('parameters', 'billed_gcv_min and billed_gcv_max come together');
  } else if (typeof gcvMin?.value === 'number' && typeof gcvMax?.value === 'number' && !(gcvMin.value < gcvMax.value)) {
    fail('parameters', 'billed_gcv_min must be below billed_gcv_max');
  }
  // The default network gas composition is a pair (specification v2.1 §2.4).
  // Where a file holds it, its TR leakage factor must be the one it implies,
  // so the default and the factor can never disagree. A file holding neither
  // (the first TR release) stays valid.
  const density = parameterRow('network_gas_density');
  const methaneShare = parameterRow('network_gas_methane_share');
  if ((density === undefined) !== (methaneShare === undefined)) {
    fail('parameters', 'network_gas_density and network_gas_methane_share come together');
  } else if (typeof density?.value === 'number' && typeof methaneShare?.value === 'number') {
    const expected = networkGasLeakageFactor(density.value, methaneShare.value);
    factors.forEach((row, i) => {
      if (!isObject(row) || row.category !== 'Fugitive Gas') return;
      if (!usesTrCalculationRules(row.geographyCode as string)) return;
      if (row.gas !== 'CO2e' && row.gas !== 'CH4') return;
      if (typeof row.factorValue === 'number' && Math.abs(row.factorValue - expected) > 5e-7) {
        fail(`factors[${i}].factorValue`, 'must be 273/288 × network_gas_density × network_gas_methane_share × 29.8, to six decimals');
      }
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Activity records + review workflow (Phase 1, PR2)
// ---------------------------------------------------------------------------

/**
 * Lifecycle of an activity record:
 *   draft -> submitted -> under_review -> approved | rejected
 * `approved` and `locked` are terminal & immutable; `rejected` records can be
 * edited (back to draft-like behaviour) and re-submitted.
 */
export const ACTIVITY_RECORD_STATUSES = [
  'draft',
  'submitted',
  'under_review',
  'approved',
  'rejected',
  'locked',
  /**
   * An approved figure withdrawn from the inventory with a mandatory reason,
   * WITHOUT deleting the row.
   *
   * Carries the four elements FR §4.3 lists for a revision entry (comment, user,
   * timestamp, original-value visibility) but does **not** implement §4.3 — that
   * rule governs LOCKED records, which a void refuses; a closed period still
   * reopens only by unlocking it. Nor is there yet a revision *link* from a
   * correction to what it corrects, so a restatement is two unrelated rows.
   *
   * `approved` and `locked` are immutable, and rightly so — but that left a
   * record entered in error with no exit whatsoever, since the API refuses
   * update, delete, submit, review, approve and reject on both, and
   * `masterkey` does not override it (the status check is independent of the
   * role check). Deleting was the only remedy, and the API refuses that too.
   *
   * A voided record still exists, keeps its immutable calculation snapshot, and
   * **counts towards nothing**: it is absent from `COUNTED_STATUSES`, so every
   * total, export, matrix cell and anomaly baseline excludes it by
   * construction rather than by a filter someone has to remember to add.
   */
  'voided',
] as const;
export type ActivityRecordStatus = (typeof ACTIVITY_RECORD_STATUSES)[number];

/**
 * An activity record as returned/accepted by the API (DB-shaped). `calculation`
 * is the immutable snapshot produced by the calc engine at write time — the same
 * shape as a preview `CalculationResult`.
 */
export interface ActivityRecordDTO {
  id: string;
  subsidiaryId: string;
  /** Optional operational location this entry is attributed to (data_entry_page.md §5.2). When
   * set, it drives the emission-factor geography instead of the subsidiary's. */
  locationId: string | null;
  /** The location's name, resolved at read time (null for subsidiary-level
   *  records, or when the location has since been removed). Uniqueness includes
   *  `location_id`, so without this two records can be indistinguishable in a
   *  list while being different reporting entities. */
  locationName?: string | null;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
  category: Category;
  /**
   * Which fuel, gas or activity within the category (LP3-03, K1 = A1; see
   * `CATEGORY_ACTIVITY_TYPES`). Null for an implicit category and for every
   * record written before LP3-03. Part of the record's identity: the unique
   * index ends `category, activity_type`.
   *
   * Optional in this type only so that fixtures written before LP3-03 still
   * compile: the API returns it on every record once LP3-03's schema change
   * lands, and a reader treats `undefined` as null.
   */
  activityType?: string | null;
  scope: number;
  status: ActivityRecordStatus;
  activityValue: number;
  activityUnit: string;
  /**
   * The category's Additional Context, keyed by field. A value is a JSON
   * number for a numeric field saved since LP4-04 slice 2 (M4), or a string —
   * every text field, and a numeric one saved before then (dot-decimal text,
   * which the web reads back as the number it meant). Never assume one shape
   * per key across records.
   */
  input: Record<string, unknown> | null;
  /**
   * Per-record calculation parameters (LP4-02, D3). Category-specific typed
   * inputs, read by the record's category (`recordParameterShape`): Natural Gas
   * uses calorific value overrides, volume correction or a bill's `cvBasis`;
   * Refrigerants use equipment type, refill and leak rate choice; Electricity
   * may carry a self-generation block, never priced (`self-gen-model`).
   * Stored and audited from LP4-02 PR2; the engine and K11's staleness read them
   * from PR3.
   */
  parameters: RecordParameters | null;
  /** Immutable snapshot written at create/update time. Narrow it with
   *  `isCalculated()` before reading `tCo2e` or any factor field — an
   *  invoice-tracked category with no seeded factor stores the explicit
   *  "not calculated" shape instead. */
  calculation: ActivityCalculationSnapshot;
  createdBy: string;
  /**
   * Who entered the record, resolved at read time. `null` means the profile is
   * gone: identity is joined at read time precisely so an erasure removes the
   * name, and `createdBy` survives as an opaque id.
   *
   * REQUIRED, and deliberately so. The first cut made this optional and
   * resolved it only on reads, on the reasoning that a write response answers
   * "what is the record now" rather than "who are these people". Three review
   * seats independently found the same defect: both screens splice a write
   * response into state built from a read, so the name vanished from the row at
   * the exact moment a reviewer took the record into review — and on the void
   * confirmation, which is the one irreversible act in the product.
   *
   * What REQUIRED actually buys, stated precisely because the first version of
   * this note got it wrong: a write path CANNOT OMIT the field. Leaving it out
   * of the single `toDTO` every response funnels through is a compile error,
   * which is the whole defence against the regression above.
   *
   * It is NOT what keeps a resolved name out of the audit snapshot — that was
   * true of the bare-`Omit` predecessor and is no longer true. The guard is now
   * `[K in ResolvedRecordFields]?: never`, an assignability check that fires on
   * a required field AND an optional one, and on a spread as well as a direct
   * property. Measured all four ways when `voidedByName` was added. `audit_log`
   * is append-only with no correction path, so that guard has to be real — and
   * it is real independently of this decision.
   *
   * The cost that motivated `optional` turned out to be near zero: the auth
   * guard already loads the caller's whole profile on every request, so a
   * create resolves without a query at all.
   */
  createdByName: string | null;
  /**
   * The reporting entity (INC-2.6 §4; inc26-central-reporter-onboarding D1):
   * the company of the user who entered the record. `subsidiaryId` is the
   * owning entity, where the emission counts. Equal to `subsidiaryId` except
   * for a central reporter's record stored before phase3, where it is the
   * reporter's main company then (design D7: new records name no other).
   * Always present; a record stored before the rule answers its own company.
   */
  reportedBySubsidiaryId: string;
  /** Whether a central reporter entered the record (phase3 design D7):
   *  `central_reporter`, `company_user` (a standard user of the company), or
   *  null (a super_admin's, a masterkey's). Fixed when the record is stored. */
  entryParty: RecordParty | null;
  /** The reporting company's name, resolved within the reader's organisation
   *  (not through the reader's company scope): a trace the owning company's
   *  approver reads. `null` only when the company row is gone. */
  reportedBySubsidiaryName: string | null;
  anomalyFlag: boolean;
  /**
   * What the verdict above was taken against: how many comparable periods
   * carried a figure, and their rolling average in tCO₂e.
   *
   * `anomalyFlag: false` is not one claim but three — "clean against three
   * priors", "clean against fewer", and "never evaluated" — and until these
   * fields existed nothing on the wire could tell them apart. **THE COUNT:**
   *
   * - `null` — the pool was never queried, because the record carries no figure
   *   of its own. It may still sit on a full year of neighbours: "has no figure"
   *   and "has no priors" are different facts about different rows, and a `0`
   *   for both forced every reader outside TypeScript to re-implement
   *   `isCalculated()` to separate them.
   * - `0` — no earlier period. The history rule did NOT run. Unflagged, the
   *   record is *not evaluated*, which is not the same claim as *not
   *   anomalous*. FLAGGED, it is a first-period record above its typo ceiling
   *   (`anomalyBasis` → `ceiling`, Decisions 2026-11-12), and it is evaluated.
   * - `1`–`2` — evaluated on LIMITED history (BUG-R2-07, 2026-11-11), and
   *   `anomalyBaselineTCo2e` is the average of those periods.
   * - `ANOMALY_BASELINE_PERIODS` — evaluated on a full window.
   *
   * `anomalyBaselineTCo2e` is non-null whenever the count is at least
   * `ANOMALY_MIN_PRIORS`, with ONE exception: a count of `1`–`2` beside a null
   * average is a verdict written before the short-history check existed, when
   * such a window was not evaluated (`isLegacyShortWindowVerdict`). **A value
   * of `0` is a further state**: an average of zero yields no ratio, so history
   * cannot judge. Unflagged, the verdict is vacuous rather than clean — present
   * it as *not evaluated*, never as a baseline that was met. FLAGGED, it is a
   * typo-ceiling flag (since 2026-11-13; `isCeilingFlag`), and it is evaluated. Read these through
   * `anomalyBasis()` and `isAnomalyEvaluated()`, never by hand.
   *
   * Not to be confused with `TargetDTO.baselineTCo2e`, which is a reduction
   * target's baseline-YEAR emissions and an unrelated quantity. Hence the
   * `anomalyBaseline` prefix on both fields.
   *
   * Written at the same three moments as `anomalyFlag` (create, update,
   * submit) and never revisited afterwards, so all three describe the pool as it
   * stood when the verdict was taken — not as it stands now. `pnpm anomaly:probe`
   * reports where the two have diverged; `pnpm anomaly:recompute` repairs it,
   * except on `approved`/`locked` records, which it reports and leaves alone.
   */
  anomalyBaselinePriorCount: number | null;
  anomalyBaselineTCo2e: number | null;
  /** The AUTHOR's justification for an anomalous value (VAR §4). */
  varianceReason: string | null;
  /** Who decided the review outcome, when, and why. `reviewNote` carries the
   * REVIEWER's words — a rejection reason never overwrites `varianceReason`. */
  reviewedBy: string | null;
  /**
   * Who decided the outcome, resolved at read time. `null` here carries one
   * more meaning than it does on `createdByName`: `reviewedBy` is itself null on
   * a record nobody has reviewed, so a null name can mean "no reviewer yet"
   * rather than "the reviewer's profile is gone". `reviewedBy` is what tells
   * those apart, which is why it stays on the DTO beside the name — rendering
   * an unreviewed record as "deleted user" would claim someone decided it.
   */
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  /**
   * Who decides this record now (`recordApprover`, INC-2.6 §1.1), worked out
   * from its author's current role and its company's active super_admins on
   * every read: set on a `submitted` or `under_review` record, null on every
   * other status. Optional in this type only so that fixtures written before
   * the role model changed still compile; the API sets it on every read.
   */
  approver?: RecordApprover | null;
  /**
   * PR2 (item 27): a pending record's routing — its current attempt's stored
   * queue (`assigned`), or none for an attempt submitted before the
   * foundation (`unassigned`, the live rule routes it). Absent on every other
   * status.
   */
  routing?: PendingRouting;
  /**
   * When this record was last SUBMITTED for review, or null if it never was.
   *
   * Most recent submit, not the first: a rejected record can be resubmitted, so
   * this answers "how long has the current reviewer had it" — which is what a
   * queue is for — and matches how `reviewedAt` is already overwritten on every
   * review outcome. `audit_log` keeps one `submit` row per attempt, so the full
   * history is not lost.
   *
   * Null on every record that predates the column and on every seeded record:
   * the seed writes straight to `approved` without ever submitting, so the
   * backfill finds nothing for them. Screens must render that as unknown, never
   * fall back to `createdAt` — that fallback IS the misstatement this field
   * exists to end.
   */
  submittedAt: string | null;
  /**
   * How many times the record has been submitted (WP5, `uat4-review-resubmit`):
   * 0 until its first submit, raised by one by every successful submit (alone
   * or in a bulk submit) and by nothing else, so it survives a recall and a
   * return. The review queue marks a pending record with 2 or more as revised.
   * A marker for the queue; the audit rows stay the authority on what happened.
   */
  submissionCount: number;
  /**
   * Why an approved figure was withdrawn, by whom, and when. Null on
   * every record that has not been voided.
   *
   * Separate from `reviewNote` deliberately — that is a reviewer's verdict on
   * data still in the inventory, this is the record of taking data OUT of it.
   * A screen that showed one where it meant the other would report a rejection
   * as a restatement.
   */
  voidReason: string | null;
  voidedBy: string | null;
  /**
   * Who withdrew the figure, resolved at read time.
   *
   * The third FK-less actor, and the last one to get a name. It was left out
   * deliberately when `createdByName` and `reviewedByName` landed — a third
   * REQUIRED field with no consumer is expensive to undo — and is added now
   * that a consumer exists. `null` carries the same two meanings it does on
   * `reviewedByName`: `voidedBy` is itself null on a record nobody withdrew, so
   * a null name can mean "never withdrawn" rather than "the profile is gone".
   * `voidedBy` stays on the DTO beside it as the discriminator.
   *
   * WHY IT MATTERS MORE HERE THAN ON THE OTHER TWO. A withdrawal is the one
   * action this product cannot undo: the reason is uncorrectable by design and
   * the record is terminal. FR §5.4 ties it to ISO 14064-1 §9.3.1
   * traceability, and until now a restatement said WHEN and WHY but never WHO
   * — the person was reachable only by opening `/audit` and knowing to look.
   */
  voidedByName: string | null;
  voidedAt: string | null;
  /** The bulk import that created this record, or null for one entered by hand. */
  importBatchId: string | null;
  /**
   * The fuel batch this record is the sum of (inc28-fuel-bulk D1), or null for
   * every other record. Fixed after insert (TA028); a record of a batch is
   * changed only by its batch's steps (TA029, `record_in_batch`).
   */
  fuelBatchId: string | null;
  /** Number of evidence files linked to this record (FR §4.1). */
  evidenceCount: number;
  /**
   * For an Electricity record whose self-generation block names a fuel source,
   * whether the fuel's own record exists (D5; `self-gen-form`, design 6):
   * `present` when a record that is not voided, of the same subsidiary and
   * location (none included) and the same reporting year, is of the kind
   * `SELF_GENERATION_FUEL_RECORDS` names; `missing` otherwise. Null for every
   * other record. Resolved at read time on every answer, never stored, never
   * audited; a notice, never a block.
   */
  generationFuelRecord: GenerationFuelRecordState | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateActivityRecordInput {
  subsidiaryId: string;
  /** Optional location within the subsidiary; drives factor geography when set. */
  locationId?: string | null;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
  category: Category;
  /**
   * See `ActivityRecordDTO.activityType` — one of `recordActivityTypesFor(category)`,
   * or null. Do not send it before LP3-03's schema change lands: until then
   * the API refuses it as an unknown property.
   */
  activityType?: string | null;
  activityValue: number;
  activityUnit: string;
  input?: Record<string, unknown> | null;
  varianceReason?: string | null;
  /** The record's calculation inputs (LP4-02, D3); null clears them on an edit. */
  parameters?: RecordParameters | { equipment: readonly EquipmentLineInput[] } | null;
}

/** All fields optional; `subsidiaryId` is immutable and cannot be changed here. */
export type UpdateActivityRecordInput = Partial<
  Omit<CreateActivityRecordInput, 'subsidiaryId'>
> & {
  /**
   * Evidence files to take off the record in the edit's own transaction
   * (BUG-R2-03). A category change MUST name every linked file, or it is
   * refused with `evidence_detach_required`; other edits may name any of them.
   * A file left with no link is deleted, as a detach does — a file can be
   * linked only by uploading it.
   */
  detachEvidenceIds?: string[];
  /**
   * The record's `updatedAt` as the editor read it (self-gen-model review of
   * `1802e22e`). An edit of a record changed since is refused with
   * `record_changed` (409) and writes nothing. Data Entry sends it on every
   * edit. Absent, nothing is compared, except that an edit changing or
   * removing a stored self-generation block must name it: a client that names
   * no version, such as a tab still running the JavaScript from before a
   * deploy or a script, cannot be shown to have read the block it changes.
   */
  seenUpdatedAt?: string;
};

/** Body of POST /activity-records/:id/reject — the reviewer's variance reason. */
export interface RejectInput {
  varianceReason: string;
  /** See `ApproveInput.seenSubmittedAt`. Required. */
  seenSubmittedAt: string | null;
}

/**
 * Body of POST /activity-records/:id/approve (BUG-R2-03 review).
 */
export interface ApproveInput {
  /**
   * The record's `submittedAt` as the reviewer saw it. Since an author can
   * recall a submitted record, edit it and submit it again, the figure under a
   * reviewer's eyes is no longer frozen from submit to decision. A decision
   * sent with a different submission time than the record now has is refused
   * as `record_changed` (409), so nobody approves or rejects a figure they did
   * not see. REQUIRED: a request without it is refused the same way, so a
   * client from before this field (an old review tab) is told to reload rather
   * than decide on a figure recalled and resubmitted behind it. `null` names
   * a record that has no submission time.
   */
  seenSubmittedAt: string | null;
}

/**
 * Body of POST /activity-records/:id/review (self-gen-form, outside review of
 * `b8b0d78b`): the submission the reviewer took into review, compared as
 * `ApproveInput.seenSubmittedAt` is. Optional: absent, nothing is compared.
 */
export interface StartReviewInput {
  seenSubmittedAt?: string | null;
}

/**
 * Body of POST /activity-records/:id/void — the mandatory reason a revision entry requires for
 * withdrawing an approved figure from the inventory.
 *
 * A separate type from `RejectInput` despite the identical shape, because they
 * are opposite acts: a rejection sends a record BACK to its author to fix, a
 * void takes an accepted figure OUT of what the organisation reports. Sharing
 * one type would invite sharing one screen and one sentence for the two.
 */
export interface VoidInput {
  voidReason: string;
}

/**
 * How long an explanation ABOUT a figure may be — one number for all three.
 *
 * This product now carries three of them, and they were three independent
 * literal `2000`s: `voidReason` (why a reported figure was withdrawn),
 * `reviewNote` (why a reviewer sent a record back — the field on
 * `RejectActivityRecordDto`, confusingly NAMED `varianceReason`), and
 * `varianceReason` itself (why a figure deviates from its baseline). They are
 * the same act — a person accounting for a number to another person who will
 * read it verbatim — so they take the same bound from one place.
 *
 * The alternative was to give `varianceReason` its own constant "mirroring"
 * the reviewer's 2,000. Three seats independently called that what it is:
 * coincidence dressed as a rule. Raising one of two matching literals is
 * exactly the drift `VOID_REASON_*` was extracted to prevent.
 */
export const EXPLANATION_MAX_LENGTH = 2000;

/**
 * How long a void reason has to be, in ONE place.
 *
 * The browser and the DTO used to hold these as independent literals, and a
 * mutation test proved what that costs: raising the client's maximum to 20,000
 * broke nothing in the suite, because the web spec pinned the constant against
 * itself. A user would then have typed 3,000 characters of restatement
 * justification into a box that accepted them and watched a 400 come back.
 *
 * The minimum fails the other way: a client stricter than the server blocks a
 * legitimate withdrawal for a rule the server does not have.
 *
 * Same reasoning as `COUNTED_STATUSES` — a rule written down twice is a rule
 * that will disagree with itself, and this one gates an irreversible write.
 */
export const VOID_REASON_MIN_LENGTH = 10;
export const VOID_REASON_MAX_LENGTH = EXPLANATION_MAX_LENGTH;

/**
 * The upper bound on a `periodValue`, on records and period locks alike.
 *
 * NOT the mechanism that keeps the two matchable — `canonicalPeriodValue`
 * is. Both write paths reduce the value to one of the seventeen tokens above
 * and reject anything else, so neither column can hold a string over nine
 * characters with or without this cap. (An earlier draft of this comment
 * claimed a one-sided cap would make a lock unmatchable by its own records.
 * It cannot: the canonicaliser refuses the long value first, on both sides.)
 *
 * What it buys is the refusal happening BEFORE the work: a bulk importer reads
 * cells out of a file it did not write, and a multi-megabyte cell should not
 * travel through the DTO pipeline and a vocabulary lookup — whose 400 echoes
 * the value back — to be told it is not `January`. 32 over a longest token of
 * `September` (9) is headroom for a vocabulary that grows, not for a user.
 */
export const PERIOD_VALUE_MAX_LENGTH = 32;

/**
 * The upper bound on an `activityValue`, on both record write DTOs and the
 * calculation preview — and on every writer, in the `activity_records`
 * CHECK of the same value (LP4-02 (33); `record-checks.spec.ts` holds the two
 * together).
 *
 * Not the engine's limit — it has none but a finite result, after a unit
 * conversion (×1000 at most) and a factor. A bound a reading cannot honestly
 * reach: 1e12 is about a hundred times a large smelter's annual kWh, and stays
 * below 2^53, where whole numbers stop being exact. A value past it is a typo
 * or a forgery, refused at the door rather than priced.
 */
export const ACTIVITY_VALUE_MAX = 1e12;

/**
 * A meter's volume correction factor's plausibility limits: not factor values,
 * and provisional until the external review (Decisions 2026-11-09 (8)). They
 * are calculated from pressure and temperature, because no published table was
 * found, and they stop a wide error such as 97 for 0.97, not a tenfold slip
 * inside the range.
 */
export const VOLUME_CORRECTION_FACTOR_MIN = 0.75;
export const VOLUME_CORRECTION_FACTOR_MAX = 30;

/**
 * The upper bound on an `activityUnit`, on both record write DTOs.
 *
 * NOT a refusal that comes earlier than the vocabulary's, and not a bound the
 * vocabulary already applies. `@IsActivityUnit` runs whatever this says —
 * class-validator evaluates every constraint on a property — and it ACCEPTS a
 * padded spelling of any length, because `canonicalUnit` collapses whitespace:
 * `cubic`, 30,000 spaces and `metres` is `cubic_metres` to it.
 *
 * What this bounds is what gets STORED and quoted. The column itself holds
 * the vocabulary's canonical spelling (the API resolves the alias at the
 * write), but the spelling AS SENT is frozen into the record's calculation
 * snapshot as `inputUnit`, reaches the audit row and is quoted back in a
 * refusal — the argument the other caps here were added for, on a column a
 * bulk import fills from a file nobody at this company wrote.
 *
 * 32 clears the longest spelling the vocabulary knows, `standard_cubic_metres`
 * (21; the longest it can actually calculate is `passenger_kilometres`, 20),
 * with headroom for a vocabulary that grows and for a spelling with its words
 * spaced out (`standard cubic metres`), not for a user.
 */
export const ACTIVITY_UNIT_MAX_LENGTH = 32;

/**
 * The upper bound on the free-text descriptors of a subsidiary — `legalName`,
 * `tradingName`, `location`, `businessArea`, `sector`, `designatedPerson`.
 *
 * All six, not just the names: they are one class of field, every one is
 * unbounded `text` in Postgres, and every one reaches a generated PDF, an
 * Excel sheet and a CSV cell verbatim. #81 decided what such a cell may START
 * with; nothing decided how long it may be.
 *
 * 200 clears UK Companies House's 160-character company-name limit and a full
 * Turkish legal form (`… Sanayi ve Ticaret Anonim Şirketi`) with room to
 * spare. It is the one cap here a real user can plausibly reach, which is why
 * the number is argued rather than assumed.
 *
 * Still uncapped and deliberately out of scope: the location, target and
 * intensity-denominator DTOs. Capping those belongs with the modules that own
 * them — and one E2E spec asserts a 413 on a 400-character location name.
 */
export const SUBSIDIARY_TEXT_MAX_LENGTH = 200;

/**
 * What a record with no location is called, everywhere it is named.
 *
 * TonyAI's tiers are named parent company (the organisation) -> subsidiary ->
 * facility (a location row) — see the OpenSpec `organisation-hierarchy` spec (kept locally) — so a
 * record attributed to the subsidiary itself is the whole SUBSIDIARY, never
 * "Whole company", which reads as the parent company. One constant because the
 * app and the generated report both print this phrase, and the record drawer's
 * confirmation dialog is the one place a user reads it before an irreversible
 * write. The identifier keeps its historical name; only the copy changed.
 */
export const WHOLE_COMPANY_ENTITY_LABEL = 'Whole subsidiary';

/**
 * What a row attributed to a site whose NAME did not come back is called.
 *
 * Reachable only when a caller passes a record loaded without the location
 * join. Saying "whole company" there would misstate the reporting entity in an
 * audit-ready export; saying nothing would hide that a site is involved at all.
 */
export const UNNAMED_SITE_ENTITY_LABEL = 'Facility (name unavailable)';

/** The two phrases `entityLabel` falls back on — a screen passes its
 *  catalogue's (`common.entity.*`); the report keeps the English ones. */
export interface EntityWords {
  wholeCompany: string;
  unnamedSite: string;
}

export const ENGLISH_ENTITY_WORDS: EntityWords = Object.freeze({
  wholeCompany: WHOLE_COMPANY_ENTITY_LABEL,
  unnamedSite: UNNAMED_SITE_ENTITY_LABEL,
});

/**
 * The reporting entity in one phrase — the site's name, or the whole company.
 *
 * Keyed on the PAIR, never on the name alone. `locationName` is optional on the
 * contract because it is carried by an `include` only some queries ask for
 * (`ActivityRecordsService.toDTO` returns `Omit<…, 'locationName'>` precisely so
 * a read path cannot forget it), so a name-only test would call a SITE row "the
 * whole company" the first time a caller passed a record loaded without the
 * join — a misstatement of the reporting entity in an artifact an auditor
 * keeps, not a wording slip. `locationId` is the fact; the name is a decoration
 * on it. Data Entry has degraded on `locationId` for exactly this reason since
 * WP16, and this is that rule promoted to the one shared helper.
 *
 * A null name with no id is the genuine company level — or a location that has
 * since been removed, a case WP16's delete guards made unreachable.
 * Whitespace is trimmed first: a location named "   " would otherwise print as
 * a blank cell, which reads as a missing value rather than as a level.
 */
export function entityLabel(
  record: {
    locationId?: string | null;
    locationName?: string | null;
  },
  words: EntityWords = ENGLISH_ENTITY_WORDS,
): string {
  const named = record.locationName?.trim();
  if (named) return named;
  return record.locationId ? words.unnamedSite : words.wholeCompany;
}

/**
 * The statuses a reviewer's queue is made of: a record that has left the
 * submitter's hands but has not yet been decided.
 *
 * This is one list, not two independent ones, because the two statuses mean
 * "waiting" in exactly the same sense — `under_review` only records that a
 * reviewer has opened it, and nothing collects records a reviewer abandoned
 * mid-review. Splitting the queue on that flag would strand those rows in a
 * tab nobody watches, which is the failure mode a review queue exists to
 * prevent. `period-locks` uses the same list to refuse closing a period that
 * still has undecided records, so the two must never drift apart.
 */
/**
 * The statuses whose records are part of the emissions inventory — what every
 * total, export, matrix cell and anomaly baseline counts.
 *
 * Lives here, beside the status list itself, because it was written out twice:
 * once in `emissions.service.ts` and once as a separate literal in
 * `targets.service.ts`, with nothing tying them together. Two hand-maintained
 * copies of "what counts" is how a status gets added to one and forgotten in
 * the other, and the symptom would be a target reporting progress against a
 * different number from the dashboard.
 *
 * An **allow-list**, deliberately: a new status counts towards nothing until
 * someone adds it here on purpose. That is what made `voided` safe to
 * introduce — it is excluded from every total by construction rather than by a
 * filter each call site had to remember.
 */
export const COUNTED_STATUSES = [
  'submitted',
  'under_review',
  'approved',
  'locked',
] as const satisfies readonly ActivityRecordStatus[];

export const PENDING_REVIEW_STATUSES = [
  'submitted',
  'under_review',
] as const satisfies readonly ActivityRecordStatus[];

/** VAR §4.2 — the deviation from the rolling average that raises the warning. */
export const ANOMALY_THRESHOLD = 0.5;

/**
 * VAR §4.1 — the rolling average is over the previous 3 comparable periods.
 * This is the WINDOW: the rule never looks further back, and a window holding
 * three figures is a full-history verdict.
 *
 * Both numbers live here rather than in `activity-records.service.ts` because
 * the API is no longer the only thing that has to state the rule: a screen that
 * cannot say "2 of 3" is misleading about what a missing flag means, and a
 * second copy in `apps/web` is how the two halves come to disagree.
 */
export const ANOMALY_BASELINE_PERIODS = 3;

/**
 * The fewest figures the window must hold for the rule to run (BUG-R2-07,
 * owner decision 2026-11-11). One or two is a LIMITED-history verdict: the same
 * threshold against the average of what is there, and every surface says so.
 *
 * From 2026-08-27 to 2026-11-11 this was three ("three priors, or the rule does
 * not run"), chosen because the earlier "up to 3, minimum 1" degraded the gate
 * to a single-period comparison with nothing recording that it had. What was
 * missing then was the disclosure, not the comparison: a business in its first
 * year, a quarterly reporter until its fourth quarter and an annual category
 * until its fourth year were never checked at all. The count beside every
 * verdict is what makes the short window sayable — see `anomalyBasis`.
 */
export const ANOMALY_MIN_PRIORS = 1;

/**
 * The VAR §4 outcome AND what it was decided against.
 *
 * Lives here rather than in `activity-records.service.ts` because the API is no
 * longer the only thing that produces one: `pnpm anomaly:recompute` re-derives
 * verdicts outside the request path, and a second implementation of the fold
 * would differ from the service's in the last ULP at best and in the rule at
 * worst.
 */
export interface AnomalyVerdict {
  /** VAR §4.3 — the warning. False whenever the rule did not run. A
   *  first-period record is flagged only by its typo ceiling. */
  anomalous: boolean;
  /** Comparable periods that carried a figure, 0..`ANOMALY_BASELINE_PERIODS` —
   *  or null when the pool was never queried at all. A count of 0 is a
   *  first-period record; it is flagged only above its typo ceiling
   *  (`withFirstPeriodCeiling`). */
  priorCount: number | null;
  /** The average of those periods — non-null exactly when there were at least
   *  `ANOMALY_MIN_PRIORS` of them. Zero means no ratio could be taken. */
  baseline: number | null;
}

/** The verdict for a record the rule cannot judge. `priorCount` carries how
 *  close it came, or null when no pool was ever looked at. */
export function anomalyNotEvaluated(priorCount: number | null = null): AnomalyVerdict {
  return { anomalous: false, priorCount, baseline: null };
}

/**
 * VAR §4's arithmetic, in ONE place.
 *
 * `orderedPriorTCo2e` is the comparable periods NEWEST FIRST, already scoped to
 * the reporting entity and to committed statuses by the caller — a `null`
 * element is a prior that carries no figure. Selecting that list is the
 * caller's job (it needs a database); judging it is this function's.
 *
 * The split matters: the caller can be a Prisma query or a script holding rows
 * in memory, and neither may re-derive the window, the drop rule, the minimum,
 * the zero-baseline case or the threshold comparison. Reimplementing the
 * fold is how two writers of the same column come to disagree by a ULP — which
 * was measured, at 3.6e-16, between this arithmetic and Postgres's `avg()`.
 */
export function computeAnomalyVerdict(
  currentTCo2e: number,
  orderedPriorTCo2e: readonly (number | null)[],
): AnomalyVerdict {
  const priorValues = orderedPriorTCo2e
    .slice(0, ANOMALY_BASELINE_PERIODS)
    // Dropped, not zero-filled: a zero would deflate the average and
    // manufacture a false anomaly. The slot it occupied is still spent, which
    // is what can leave the window short below.
    .filter((v): v is number => v !== null);

  // No figure to compare with means the rule does not run. One or two is a
  // limited-history verdict rather than none (`ANOMALY_MIN_PRIORS`). The count
  // is reported either way: it is the difference between "checked and clean",
  // "checked on less" and "never checked".
  if (priorValues.length < ANOMALY_MIN_PRIORS) {
    return anomalyNotEvaluated(priorValues.length);
  }
  const baseline = priorValues.reduce((sum, v) => sum + v, 0) / priorValues.length;
  // An average of zero yields no ratio. Still REPORTED rather than nulled:
  // priors that are all zero is a fact about the series.
  if (baseline === 0) {
    return { anomalous: false, priorCount: priorValues.length, baseline };
  }
  // The deviation at 12 decimals: a float subtraction's last-bit noise
  // (0.9 − 0.6 = 0.30000000000000004) must not carry an exactly-50% figure
  // over a rule that flags only what exceeds it. `anomaly:probe` compares the
  // same way in SQL (fourth review of WP9 PR B, P2).
  const deviation = Number((Math.abs(currentTCo2e - baseline) / baseline).toFixed(12));
  return {
    anomalous: deviation > ANOMALY_THRESHOLD,
    priorCount: priorValues.length,
    baseline,
  };
}

/**
 * Did the anomaly rule actually RUN on this record?
 *
 * One predicate everywhere, for the same reason `isCalculated()` is one: the
 * question has four wrong answers and they all look like `anomalyFlag: false`.
 * A record is evaluated only when the window held at least one figure AND the
 * average it was judged against is a usable divisor:
 *
 * - `anomalyBaselinePriorCount === null` — no figure of its own, no pool queried.
 * - `< ANOMALY_MIN_PRIORS` — no earlier period to compare with.
 * - `anomalyBaselineTCo2e === null` — the average was never taken. With a count
 *   of one or two this is a verdict from before the short-history check
 *   (`isLegacyShortWindowVerdict`), which did not evaluate such a window.
 * - `anomalyBaselineTCo2e === 0` — an average of zero yields no ratio, so the
 *   verdict is vacuous: 500 tCO₂e against zero priors reads exactly like a
 *   value in line with its history. The subtlest of the four, and the one a
 *   hand-written check at a call site would miss.
 *
 * One more evaluated state: a flag beside a count of 0 is a first-period
 * record above its typo ceiling, judged against the ceiling (`anomalyBasis`
 * says `ceiling`). Deliberately asymmetric: a first period BELOW its ceiling
 * stays not evaluated — passing a typo guard is not "in line with history",
 * and it keeps counting among the records not checked.
 *
 * When this is false, "not anomalous" is not a claim anyone made — and any
 * surface that renders a blank, a tick or a green cell is overstating. When it
 * is true, `anomalyBasis` says HOW MUCH history the claim rests on.
 */
export function isAnomalyEvaluated(record: {
  anomalyFlag: boolean;
  anomalyBaselinePriorCount: number | null;
  anomalyBaselineTCo2e: number | null;
}): boolean {
  const priors = record.anomalyBaselinePriorCount;
  // A first-period record above its typo ceiling WAS judged — against the
  // ceiling, not against history (`withFirstPeriodCeiling`). A flag beside a
  // count of 0 has no other author, and it is never counted as not checked.
  if (isCeilingFlag(record)) return true;
  return (
    priors !== null &&
    priors >= ANOMALY_MIN_PRIORS &&
    // Not above the window: a count the rule cannot produce means its writer
    // disagrees with this reader, and "evaluated" is the wrong conclusion to
    // draw from a contradiction.
    priors <= ANOMALY_BASELINE_PERIODS &&
    record.anomalyBaselineTCo2e !== null &&
    record.anomalyBaselineTCo2e !== 0
  );
}

/** What an evaluated verdict rests on: a full or limited window of history,
 *  or — when history cannot judge it — its typo ceiling. */
export type AnomalyBasis = 'full' | 'limited' | 'ceiling';

/**
 * Can history not judge this verdict, so that its typo ceiling does? A first
 * period (count 0), or a window whose figures average zero, where no ratio can
 * be taken (owner, 2026-11-13, K1 of the owner's review: a January of 0 must
 * not let a February of 50,000,000 kWh through unexplained). A record with no
 * figure (count null) is never ceiling-eligible.
 */
export function isCeilingEligible(verdict: { priorCount: number | null; baseline: number | null }): boolean {
  if (verdict.priorCount === 0) return true;
  return verdict.priorCount !== null && verdict.priorCount >= ANOMALY_MIN_PRIORS && verdict.baseline === 0;
}

/** A stored ceiling flag: flagged where history could not judge — no earlier
 *  period, or earlier periods averaging zero. No rule before the ceilings ever
 *  flagged either state, so it is unambiguous. */
export function isCeilingFlag(record: {
  anomalyFlag: boolean;
  anomalyBaselinePriorCount: number | null;
  anomalyBaselineTCo2e: number | null;
}): boolean {
  return (
    record.anomalyFlag &&
    isCeilingEligible({ priorCount: record.anomalyBaselinePriorCount, baseline: record.anomalyBaselineTCo2e })
  );
}

/**
 * What an evaluated verdict was taken against — `full` for a window of
 * `ANOMALY_BASELINE_PERIODS` figures, `limited` for fewer, `ceiling` for a
 * first-period record flagged above its typo ceiling — or null when the rule
 * did not run (`isAnomalyEvaluated` is false).
 *
 * Derived from the stored count, not stored beside it: a column would say
 * nothing the count does not. A verdict on one period is a weaker claim than
 * one on three, and a surface that words them alike is overstating the first —
 * which is exactly what the 2026-08-27 rule was written to prevent.
 */
export function anomalyBasis(record: {
  anomalyFlag: boolean;
  anomalyBaselinePriorCount: number | null;
  anomalyBaselineTCo2e: number | null;
}): AnomalyBasis | null {
  if (isCeilingFlag(record)) return 'ceiling';
  if (!isAnomalyEvaluated(record)) return null;
  return record.anomalyBaselinePriorCount === ANOMALY_BASELINE_PERIODS ? 'full' : 'limited';
}

/**
 * Is this a verdict written BEFORE the short-history check existed?
 *
 * A count of one or two beside a null average can have no other author: the
 * rule now always stores an average once the window holds a figure. Such a
 * record was not evaluated, and it is NOT re-scored because the rule changed
 * (owner decision 2026-11-11) — a committed record would otherwise gain a flag
 * its author never saw and never explained. It says so instead, and the
 * consistency tools report it as a known difference rather than as drift.
 */
export function isLegacyShortWindowVerdict(record: {
  anomalyBaselinePriorCount: number | null;
  anomalyBaselineTCo2e: number | null;
}): boolean {
  const priors = record.anomalyBaselinePriorCount;
  return (
    priors !== null &&
    priors >= ANOMALY_MIN_PRIORS &&
    priors < ANOMALY_BASELINE_PERIODS &&
    record.anomalyBaselineTCo2e === null
  );
}

// ---------------------------------------------------------------------------
// First-period typo ceilings (BUG-R2-07 tier 3, K4-3a option B)
// ---------------------------------------------------------------------------

/** The unit a ceiling is stated in: the base unit of its definitional family,
 *  plus metered cubic metres, which have no definitional route to Sm³. */
export type CeilingBaseUnit = 'kWh' | 'standard_cubic_metres' | 'cubic_metres' | 'corrected_cubic_metres' | 'litres' | 'kg';

/**
 * The first-period typo ceilings, in base units (Decisions 2026-11-12).
 *
 * A record with a figure and NO earlier comparable period cannot be judged
 * against history, so an extra zero in a first-year figure would reach the
 * reviewer unexplained. Above one of these, the record is flagged exactly as a
 * history flag is: a variance reason is required before submit. Strictly
 * above: a figure equal to its ceiling is not flagged.
 *
 * These are PLAUSIBILITY GUARDS, not emission factors, and no calculation reads
 * them. The team set Electricity, Natural Gas, Mobile Combustion in litres,
 * Fugitive Gas and Refrigerants from the largest facilities in the pilot
 * holding's V8-2 inventory with a safety margin (2026-11-11); the owner set
 * Mobile Combustion in kg, marine gas oil and Fuel (2026-11-12; Fuel in kg by
 * energy equivalence to the team's 100,000 L at IPCC 2006 default NCVs). The
 * owner may revise them; a revision is a PR, never a runtime setting.
 *
 * `cubic_metres` repeats the Sm³ number (owner, 2026-11-13). It is the same
 * guard applied to a metered volume, NOT a conversion: m³ and Sm³ are
 * different quantities and only a sourced row may convert one to the other.
 * `corrected_cubic_metres` repeats it too: the guard compares the corrected
 * volume, as it does for m³ × correction factor (product package plan, 02).
 *
 * Not here: marine gas oil (`MARINE_GAS_OIL_CEILING_KG`, checked first) and
 * Refrigerants (`REFRIGERANT_LINE_CEILING_KG`, per equipment line). Scope 3
 * categories have no ceiling.
 */
export const FIRST_PERIOD_CEILINGS: Readonly<
  Partial<Record<Category, Readonly<Partial<Record<CeilingBaseUnit, number>>>>>
> = Object.freeze({
  Electricity: Object.freeze({ kWh: 1_000_000 }),
  'Natural Gas': Object.freeze({
    kWh: 2_500_000,
    standard_cubic_metres: 250_000,
    cubic_metres: 250_000,
    corrected_cubic_metres: 250_000,
  }),
  'Mobile Combustion': Object.freeze({ litres: 100_000, kg: 100_000 }),
  'Fugitive Gas': Object.freeze({ standard_cubic_metres: 200_000 }),
  Fuel: Object.freeze({ litres: 100_000, kg: 150_000 }),
});

/** Marine gas oil's own ceiling: 1,000 t. Checked BEFORE the Mobile Combustion
 *  kg row, which would otherwise flag a vessel's ordinary 150 t bunkering. */
export const MARINE_GAS_OIL_CEILING_KG = 1_000_000;

/** Installed capacity on any ONE refrigerant equipment line. The record's
 *  total (the sum of its lines) is never compared with it. */
export const REFRIGERANT_LINE_CEILING_KG = 500;

/**
 * The refill on any ONE refrigerant line is held to this share of that line's
 * installed capacity, capped at `REFRIGERANT_LINE_CEILING_KG` — or to the cap
 * alone when the line has no capacity, since "125% of nothing" would flag every
 * refill (owner, 2026-11-13, after the `security-rls` review found refill
 * unguarded). A line's emission is capacity × leak rate + REFILL (specification
 * v2.1 §2.5 A), so a refill typo moves the figure most of all.
 *
 * The share is US EPA 40 CFR 82.157's reporting trigger — an owner reports an
 * appliance that leaks 125% or more of its full charge in a calendar year —
 * used as a yardstick, not as law that applies here: losing more than the whole
 * charge in a year is the regulator's mark of an exceptional event. The value
 * is the owner's decision.
 */
export const REFRIGERANT_REFILL_RATIO = 1.25;

/**
 * Exact, definitional routes from each unit a ceiling category accepts to the
 * ceiling's base unit (owner, 2026-11-13: no unit escapes the guard, and no new
 * limit value is introduced). The same multipliers as the API's unit
 * normaliser (`calculations/normalization.ts`); an API spec pins the parity.
 */
export const CEILING_UNIT_MULTIPLIERS: Readonly<
  Record<string, { readonly base: CeilingBaseUnit; readonly multiplier: number }>
> = Object.freeze({
  kWh: Object.freeze({ base: 'kWh', multiplier: 1 }),
  MWh: Object.freeze({ base: 'kWh', multiplier: 1000 }),
  // The UK statutory therm, as the normaliser has it.
  therms: Object.freeze({ base: 'kWh', multiplier: 105_505_585.257348 / 3_600_000 }),
  gj: Object.freeze({ base: 'kWh', multiplier: 1000 / 3.6 }),
  standard_cubic_metres: Object.freeze({ base: 'standard_cubic_metres', multiplier: 1 }),
  cubic_metres: Object.freeze({ base: 'cubic_metres', multiplier: 1 }),
  corrected_cubic_metres: Object.freeze({ base: 'corrected_cubic_metres', multiplier: 1 }),
  litres: Object.freeze({ base: 'litres', multiplier: 1 }),
  uk_gallons: Object.freeze({ base: 'litres', multiplier: 4.54609 }),
  us_gallons: Object.freeze({ base: 'litres', multiplier: 3.785411784 }),
  kg: Object.freeze({ base: 'kg', multiplier: 1 }),
  tonnes: Object.freeze({ base: 'kg', multiplier: 1000 }),
});

/** What `firstPeriodCeiling` judges: the record's own stored fields. */
export interface CeilingInput {
  category: string;
  activityType: string | null;
  activityValue: number;
  activityUnit: string;
  parameters?: unknown;
}

/**
 * The ceiling a record was held to, with the figures a screen states.
 *
 * `amount` and `ceiling` are in the ENTERED unit (`unit`), for display only:
 * the comparison was made in base units. For a refrigerant record, `kind` says
 * which limit a line is held to: `equipment_line` (its capacity, in `amount`)
 * or `equipment_refill` (its refill, in `amount`, against a ceiling derived
 * from its `capacityKg`). `lineIndex` is the line's position.
 */
export interface CeilingResult {
  above: boolean;
  kind: 'amount' | 'corrected_volume' | 'equipment_line' | 'equipment_refill';
  amount: number;
  /** For `corrected_volume`: in Sm³ (the corrected amount is compared). */
  ceiling: number;
  unit: string;
  lineIndex?: number;
  /** For `equipment_refill`: the line's installed capacity, 0 for none. */
  capacityKg?: number;
  /** For `corrected_volume`: the record's own factor, and m³ × factor in Sm³. */
  volumeCorrectionFactor?: number;
  correctedAmount?: number;
}

const finiteOrZero = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function equipmentLines(parameters: unknown): { capacityKg: number; refillKg: number }[] {
  if (parameters === null || typeof parameters !== 'object') return [];
  const equipment = (parameters as { equipment?: unknown }).equipment;
  if (!Array.isArray(equipment)) return [];
  return equipment.map((line) => {
    const l = line as { capacityKg?: unknown; refillKg?: unknown } | null;
    return { capacityKg: finiteOrZero(l?.capacityKg), refillKg: finiteOrZero(l?.refillKg) };
  });
}

/**
 * Is a refill above its line's ceiling? Strictly, with a relative tolerance
 * far below any amount a person enters: 1.25 × a decimal capacity is rounded
 * in binary (1.25 × 1.44 = 1.7999999999999998), and a refill of exactly 125%
 * must not be flagged for the last bit of a double (qa-auditor, 2026-11-13).
 */
export const REFILL_CEILING_TOLERANCE = 1e-9;
export function isRefillAboveCeiling(refillKg: number, capacityKg: number): boolean {
  return refillKg > refrigerantRefillCeilingKg(capacityKg) * (1 + REFILL_CEILING_TOLERANCE);
}

/** A line's refill ceiling: `REFRIGERANT_REFILL_RATIO` of its capacity, capped
 *  at `REFRIGERANT_LINE_CEILING_KG`; the cap alone for a line with no capacity. */
export function refrigerantRefillCeilingKg(capacityKg: number): number {
  return capacityKg > 0
    ? Math.min(REFRIGERANT_REFILL_RATIO * capacityKg, REFRIGERANT_LINE_CEILING_KG)
    : REFRIGERANT_LINE_CEILING_KG;
}

/**
 * The first-period ceiling for a record, or null when none applies: a Scope 3
 * category, a refrigerant record with no equipment lines (outside TR; owner,
 * 2026-11-13), or a unit with no definitional route to a ceiling.
 *
 * Pure, so the API's gate, the seed, the re-score tool and the screens judge
 * the same thing. Whether the record IS first-period is not this function's
 * question — see `withFirstPeriodCeiling`.
 */
export function firstPeriodCeiling(input: CeilingInput): CeilingResult | null {
  if (isCapacityMethodCategory(input.category)) {
    const lines = equipmentLines(input.parameters);
    if (lines.length === 0) return null;
    // A capacity breach is named first: it is the team's own ceiling, and the
    // refill limit is derived from that capacity.
    const capacityBreach = lines.findIndex((l) => l.capacityKg > REFRIGERANT_LINE_CEILING_KG);
    if (capacityBreach >= 0) {
      return {
        above: true,
        kind: 'equipment_line',
        amount: lines[capacityBreach].capacityKg,
        ceiling: REFRIGERANT_LINE_CEILING_KG,
        unit: 'kg',
        lineIndex: capacityBreach,
      };
    }
    const refillBreach = lines.findIndex((l) => isRefillAboveCeiling(l.refillKg, l.capacityKg));
    if (refillBreach >= 0) {
      const line = lines[refillBreach];
      return {
        above: true,
        kind: 'equipment_refill',
        amount: line.refillKg,
        ceiling: refrigerantRefillCeilingKg(line.capacityKg),
        unit: 'kg',
        lineIndex: refillBreach,
        capacityKg: line.capacityKg,
      };
    }
    // Nothing above: the largest line, for a screen that states the check.
    let lineIndex = 0;
    lines.forEach((l, i) => {
      if (l.capacityKg > lines[lineIndex].capacityKg) lineIndex = i;
    });
    return {
      above: false,
      kind: 'equipment_line',
      amount: lines[lineIndex].capacityKg,
      ceiling: REFRIGERANT_LINE_CEILING_KG,
      unit: 'kg',
      lineIndex,
    };
  }
  const route = CEILING_UNIT_MULTIPLIERS[input.activityUnit];
  if (!route || !Number.isFinite(input.activityValue)) return null;
  // Marine gas oil by volume has no ceiling: it relies on the MGO release
  // pricing kg only, so a volume entry has no figure and never reaches here
  // (security review, 2026-11-13). A per-litre MGO factor must bring a
  // ceiling of its own, or this guard silently skips it.
  const isMarineGasOil =
    input.category === 'Mobile Combustion' && input.activityType === MARINE_GAS_OIL_ACTIVITY_TYPE;
  const baseCeiling = isMarineGasOil
    ? route.base === 'kg'
      ? MARINE_GAS_OIL_CEILING_KG
      : undefined
    : FIRST_PERIOD_CEILINGS[input.category as Category]?.[route.base];
  if (baseCeiling === undefined) return null;
  // Metered natural gas carrying its own volume correction factor (the TR
  // rules): the engine prices m³ × factor as Sm³, so that is what the Sm³
  // ceiling judges — a factor typo (9.5 for 0.95) moves the figure as much as
  // an extra zero does (owner, 2026-11-13, K2 of the owner's review). Without a
  // factor, the m³ amount is held to the Sm³ number, a guard, as before.
  const factor = (input.parameters as { volumeCorrectionFactor?: unknown } | null | undefined)?.volumeCorrectionFactor;
  if (
    input.category === 'Natural Gas' &&
    input.activityUnit === 'cubic_metres' &&
    typeof factor === 'number' &&
    Number.isFinite(factor) &&
    factor > 0
  ) {
    const corrected = input.activityValue * factor;
    return {
      above: corrected > baseCeiling,
      kind: 'corrected_volume',
      amount: input.activityValue,
      ceiling: baseCeiling,
      unit: input.activityUnit,
      volumeCorrectionFactor: factor,
      correctedAmount: corrected,
    };
  }
  return {
    above: input.activityValue * route.multiplier > baseCeiling,
    kind: 'amount',
    amount: input.activityValue,
    ceiling: baseCeiling / route.multiplier,
    unit: input.activityUnit,
  };
}

/**
 * The history verdict, with the typo ceiling applied where history cannot
 * judge (`isCeilingEligible`): a first period (count 0 — which implies a
 * figure, since a record without one is never given a pool), or a window whose
 * figures average zero (owner, 2026-11-13). The count and the average are kept
 * as history gave them; only the flag comes from the ceiling. A flag beside a
 * count of 0, or beside a zero average, is a state no earlier rule wrote, which
 * is what lets `anomalyBasis` derive `ceiling` without a column.
 */
export function withFirstPeriodCeiling(
  historyVerdict: AnomalyVerdict,
  input: CeilingInput,
): AnomalyVerdict {
  if (!isCeilingEligible(historyVerdict)) return historyVerdict;
  return { ...historyVerdict, anomalous: firstPeriodCeiling(input)?.above ?? false };
}

/**
 * A fuel batch's record as the per-invoice check reads it (inc28-fuel-bulk D12).
 * `fuel` is read from the record's activity type (`on_road_diesel` → `diesel`).
 */
export interface FuelBatchAnomalyRecord {
  id: string;
  activityType: string | null;
  /** The record's figure, or null when it has none. */
  tCo2e: number | null;
  ceiling: CeilingInput;
}

/** A fuel batch — an invoice of one account and usage — as the check reads it. */
export interface FuelBatchAnomalyInvoice {
  id: string;
  /** Its invoice period: the earliest transaction date as `yyyymmdd`; a tanker delivery's declared month as `yyyymm01`. */
  period: number;
  invoiceRef: string;
  /** Submitted, under review or approved: an invoice that counts as history. */
  counted: boolean;
  /** Its live records. */
  records: readonly FuelBatchAnomalyRecord[];
}

/** The fuel a batch record's activity type names (D6's table read back): its last word. */
export function fuelOfBatchActivityType(activityType: string | null): string | null {
  if (!activityType) return null;
  const parts = activityType.split('_');
  return parts.slice(parts.length >= 3 && parts[parts.length - 2] === 'gas' ? -3 : -1).join('_');
}

/**
 * D12: a fuel batch is checked per invoice and fuel. One observation is the
 * batch's figure for one fuel — the sum of its records of that fuel, whatever
 * their months. Its history is the earlier counted invoices of the same
 * account and usage that hold that fuel (`earlier` is every other invoice of
 * that account and usage; this selects), newest first by invoice period, ties
 * by invoice reference, then by batch id (an invoice's sibling batches);
 * `computeAnomalyVerdict` judges them unchanged. With no
 * earlier invoice, each record is judged by its own first-period ceiling. The
 * verdict is stored on every record of that fuel: answered by record id.
 *
 * ONE function for the API's batch submit and `pnpm anomaly:recompute`, so the
 * two cannot disagree about the same record.
 */
export function judgeFuelBatch(
  batch: FuelBatchAnomalyInvoice,
  earlier: readonly FuelBatchAnomalyInvoice[],
): Record<string, AnomalyVerdict> {
  const before = (other: FuelBatchAnomalyInvoice) =>
    other.period < batch.period || (other.period === batch.period && other.invoiceRef < batch.invoiceRef);
  const history = earlier
    .filter((other) => other.id !== batch.id && other.counted && before(other))
    // A total order: an invoice's sibling batches (one period, one reference) are ordered by id, so
    // the window never depends on the order the history was read in (WP9 PR B review, P2).
    .sort((a, b) =>
      b.period - a.period ||
      (a.invoiceRef < b.invoiceRef ? 1 : a.invoiceRef > b.invoiceRef ? -1 : 0) ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  // Summed in one order (record id), never the order the records were read
  // in: a float sum depends on its order, and a verdict on an edge must not
  // (third review of the branch, P2).
  const figureOf = (records: readonly FuelBatchAnomalyRecord[]): number | null => {
    const figures = [...records]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => r.tCo2e)
      .filter((v): v is number => v !== null);
    // The figure as summed; `computeAnomalyVerdict` compares the deviation at
    // 12 decimals, so a sum's last-bit noise never carries an exactly-50%
    // deviation over the threshold, and a batch and a manual record are judged
    // by one comparison (fourth and fifth reviews of WP9 PR B).
    return figures.length === 0 ? null : figures.reduce((sum, v) => sum + v, 0);
  };
  const verdicts: Record<string, AnomalyVerdict> = {};
  const fuels = [...new Set(batch.records.map((r) => fuelOfBatchActivityType(r.activityType)))];
  for (const fuel of fuels) {
    const records = batch.records.filter((r) => fuelOfBatchActivityType(r.activityType) === fuel);
    const observation = figureOf(records);
    const priors = history
      .map((other) => other.records.filter((r) => fuelOfBatchActivityType(r.activityType) === fuel))
      .filter((held) => held.length > 0)
      .map(figureOf);
    for (const record of records) {
      if (observation === null || record.tCo2e === null) {
        verdicts[record.id] = anomalyNotEvaluated();
      } else if (priors.length === 0) {
        verdicts[record.id] = withFirstPeriodCeiling(anomalyNotEvaluated(0), record.ceiling);
      } else {
        verdicts[record.id] = computeAnomalyVerdict(observation, priors);
      }
    }
  }
  return verdicts;
}

/**
 * Is this a verdict stored BEFORE the ceilings existed, that the ceiling would
 * now flag?
 *
 * Unflagged, ceiling-eligible as stored — count 0 with NO average, or a count
 * with an average of exactly 0 (any other stored average is a broken verdict,
 * and stays drift: owner review, 2026-11-13) — and above its ceiling today.
 * After the ceilings ship no
 * writer leaves that state on a committed record: submit re-scores, recall
 * keeps the verdict and the next save re-scores. It is NOT re-scored because
 * the rule changed (Decisions 2026-11-12, as for the short-history check), and
 * the consistency tools report it as a known difference, not as drift.
 */
export function isLegacyPreCeilingVerdict(
  record: {
    anomalyFlag: boolean;
    anomalyBaselinePriorCount: number | null;
    anomalyBaselineTCo2e: number | null;
  } & CeilingInput,
): boolean {
  const priors = record.anomalyBaselinePriorCount;
  const storedEligible =
    (priors === 0 && record.anomalyBaselineTCo2e === null) ||
    (priors !== null && priors >= ANOMALY_MIN_PRIORS && record.anomalyBaselineTCo2e === 0);
  return !record.anomalyFlag && storedEligible && (firstPeriodCeiling(record)?.above ?? false);
}

/**
 * The counted statuses a PERSON has accepted — the other half of the partition
 * `PENDING_REVIEW_STATUSES` starts (asserted in this package's own spec).
 *
 * Exported because WP19 made it the definition of a green tracking-matrix cell,
 * and until then it lived as a private `REVIEWED_STATUSES` inside the emissions
 * service — a third hand-maintained copy of a list `COUNTED_STATUSES` was moved
 * here to stop having. `locked` belongs beside `approved`: a lock freezes data a
 * reviewer already accepted, so reading this as `approved` alone would turn
 * every locked period amber.
 */
export const ACCEPTED_STATUSES = [
  'approved',
  'locked',
] as const satisfies readonly ActivityRecordStatus[];

/**
 * Optional filters for GET /activity-records (all AND-combined).
 *
 * `status` is a set because the reviewer queue is defined by one, not by a
 * single state. Over the wire it is a comma-separated list, so a bare
 * `?status=draft` from an existing client still parses; the TypeScript side is
 * an array only — a scalar arm would buy nothing (no caller passes one) and
 * would seed an `Array.isArray` branch in every future multi-valued filter.
 */
export interface ListActivityRecordsParams {
  subsidiaryId?: string;
  year?: number;
  period?: ReportingPeriod;
  category?: Category;
  status?: readonly ActivityRecordStatus[];
}

// ---------------------------------------------------------------------------
// Period locking (Phase 1, FR §4.2) — closing a reporting period.
// A lock freezes one subsidiary's specific reporting period (e.g. 2024/Q1):
// no new records, no edits/deletes/submits; committed records flip to `locked`
// status (and back to `approved` on unlock). masterkey only.
// ---------------------------------------------------------------------------

export interface PeriodLockDTO {
  id: string;
  subsidiaryId: string;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
  lockedBy: string;
  createdAt: string;
}

export interface CreatePeriodLockInput {
  subsidiaryId: string;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
}

// ---------------------------------------------------------------------------
// Evidence (Phase 1, FR §4.1 / §6) — supporting files linked to a record.
// ---------------------------------------------------------------------------

/**
 * Categories that require at least one evidence file before a record may be
 * submitted or approved, and before it counts as "complete" (FR §4.1
 * "categories configured as evidence required").
 *
 * **Every Scope 1 and Scope 2 category** (K3, owner decision 2026-11-10, QA
 * finding BUG-R2-02). The first cut (2026-07-06) listed only the billed inputs,
 * Electricity, Natural Gas and Fuel, because they were the only categories with
 * factors; Mobile Combustion, Refrigerants and Fugitive Gas became calculable in
 * LP4-02 and were never added, so a fleet or refrigerant figure reached review
 * with nothing behind it. A spec pins "every Scope 1–2 category is here", so a
 * new one cannot be left out silently again. The list stays explicit rather than
 * derived from `CATEGORY_SCOPE_MAP` because of the one Scope 3 entry below.
 *
 * `Water` was added in WP17, and the reasoning is worth keeping because the
 * first cut got it wrong. It was left out on the grounds that there is "no
 * factor to gate on" — which conflates two different gates. The evidence gate
 * is about proof of the READING, not about the factor. And a water record has
 * no other check at all: no factor means no figure, no figure means the anomaly
 * baseline skips it, so without the invoice any number whatsoever could be
 * typed in and nothing in the system could contradict it. The invoice is the
 * only verification such a record can ever carry — and it is the same artifact
 * the completeness engine counts.
 *
 * Adding it here rather than later is deliberate: a water draft saved while the
 * gate was absent would become unsubmittable the moment it appeared.
 */
export const EVIDENCE_REQUIRED_CATEGORIES: Category[] = [
  'Electricity',
  'Natural Gas',
  'Fuel',
  'Mobile Combustion',
  'Refrigerants',
  'Fire Suppression',
  'Fugitive Gas',
  'Water',
];

/** True when the given category must have evidence attached to be complete. */
export function isEvidenceRequired(category: string): boolean {
  return (EVIDENCE_REQUIRED_CATEGORIES as string[]).includes(category);
}

type EvidenceInputs = {
  category: string;
  activityValue?: number;
  parameters?: unknown;
};

/** Use canonical persisted masses. An absent activity value cannot prove zero. */
export function isTrueZero({ category, activityValue, parameters }: EvidenceInputs): boolean {
  if (activityValue !== 0) return false;
  if (isCapacityMethodCategory(category)) {
    if (!parameters || typeof parameters !== 'object' || !('equipment' in parameters)) return false;
    const lines = parameters.equipment;
    return Array.isArray(lines) && lines.length > 0 && lines.every(line => line?.refillKg === 0);
  }
  if (category === 'Electricity' && parameters != null) {
    return typeof parameters === 'object' && !Array.isArray(parameters) && !hasSelfGeneration(parameters);
  }
  return true;
}

/** Count linked documents under the record lock. Older callers without activity inputs retain the gate. */
export function needsEvidenceBeforeSubmit(row: EvidenceInputs & { evidenceCount: number }): boolean {
  return isEvidenceRequired(row.category) && row.evidenceCount === 0 && !isTrueZero(row);
}

/**
 * Categories tracked at INVOICE level for completeness: one invoice per
 * location per month (WP17 / round-1 DASH-3, product decision 2026-07-31).
 * Every other category stays a simple complete/incomplete.
 *
 * **This is deliberately NOT `EVIDENCE_REQUIRED_CATEGORIES`, despite the
 * overlap.** They answer different questions, and Fuel is the case that proves
 * the two sets are not the same one:
 *
 * | Category          | Evidence-required (commit gate) | Invoice-tracked (denominator)  |
 * | ----------------- | ------------------------------- | ------------------------------ |
 * | Electricity       | yes                             | yes                            |
 * | Natural Gas       | yes                             | yes                            |
 * | Fuel              | yes                             | **no** — not a metered utility |
 * | Mobile Combustion | yes (K3)                        | no                             |
 * | Refrigerants      | yes (K3)                        | no                             |
 * | Fugitive Gas      | yes (K3)                        | no                             |
 * | Water             | yes                             | yes                            |
 *
 * Reusing the evidence list as the denominator would give Fuel, a fleet or a
 * chiller a `locations × 12 months` requirement it should not have.
 *
 * The completeness engine that consumes this ships in the next PR. It is
 * declared here because `compute()` already depends on it: the invariant
 * "recordable without a factor ⇒ invoice-tracked" is enforced at that call
 * site, which is what makes the stored `reason` string true.
 */
export const INVOICE_TRACKED_CATEGORIES: Category[] = [
  'Electricity',
  'Natural Gas',
  'Water',
];

/**
 * True when completeness for this category is measured in monthly invoices per
 * location rather than a simple yes/no.
 */
export function isInvoiceTracked(category: string): boolean {
  return (INVOICE_TRACKED_CATEGORIES as string[]).includes(category);
}

/**
 * Categories that may be RECORDED even though no emission factor resolves —
 * the entry is stored with an `UncalculatedSnapshot` instead of being refused.
 *
 * An explicit list, not the rule "invoice-tracked and no factor found". That
 * broader rule reads well and is wrong: `Electricity` is invoice-tracked, so a
 * request for a geography the library does not cover (`ZZ`, or a year before
 * the factor set) would have been quietly accepted with no emissions figure.
 * Electricity is the core of the inventory; a missing factor there is a gap to
 * refuse loudly, not to absorb.
 *
 * What is on this list is a category the product tracks by invoice while
 * *nothing anywhere* can calculate it. Today that is Water alone.
 *
 * This is a PERMISSION, not a claim: it never fires while a factor resolves. So
 * when the Phase-4 library seeds Water, water records calculate normally and
 * this entry simply stops being reached — but it should still be removed then,
 * together with the `normalize()` fix that Water will need (m³ is currently
 * converted at the natural-gas calorific value, which is wrong for water).
 */
export const FACTORLESS_RECORDABLE_CATEGORIES: Category[] = ['Water'];

/** True when a record in this category may be stored without a calculated figure. */
export function isRecordableWithoutFactor(category: string): boolean {
  return (FACTORLESS_RECORDABLE_CATEGORIES as string[]).includes(category);
}

/** Allowed evidence file MIME types (mirrors the `evidence` bucket config). */
export const EVIDENCE_ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
] as const;

/** Max evidence file size in bytes (mirrors the bucket's 10 MiB limit). */
export const EVIDENCE_MAX_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * A company's logo (Phase 3, Bug Report v5 item 08): one PNG or JPEG of at
 * most 1 MiB, checked by its bytes (SVG is refused: it can carry script). The
 * bucket `company-logos` holds the same limits.
 */
export const COMPANY_LOGO_MAX_BYTES = 1024 * 1024;
/** A logo's most pixels (width × height, any shape): read from its header
 *  before it is decoded, so a small file can never make the API decode a huge
 *  image. Said in the refusal and on the form, as the size is. */
export const COMPANY_LOGO_MAX_PIXELS = 4 * 1024 * 1024;
export const COMPANY_LOGO_MIME_TYPES = ['image/png', 'image/jpeg'] as const;
export type CompanyLogoMimeType = (typeof COMPANY_LOGO_MIME_TYPES)[number];

/** `GET /subsidiaries/:id/logo`: a short-lived signed URL of the company's
 *  logo, or `null` when it has none (the screen shows its initials). */
export interface SubsidiaryLogoUrlDTO {
  url: string | null;
  /** Seconds the URL stays valid; 0 when there is no logo. */
  expiresIn: number;
}

/**
 * The most records one uploaded file may back. The upload is made from the
 * Data Entry selection list, whose own ceiling is the bulk submit's
 * (`BULK_SUBMIT_MAX_IDS`, the same number); a spec pins the two together.
 */
export const EVIDENCE_MAX_LINKED_RECORDS = 1000;

/**
 * The most evidence files one edit may take off its record
 * (`UpdateActivityRecordInput.detachEvidenceIds`, BUG-R2-03). A bound on the
 * body, not on a record's files: a record holding more cannot change category
 * in one edit, and its author removes some files first.
 */
export const EVIDENCE_DETACH_MAX_IDS = 200;

/**
 * One record an evidence file backs — what a reviewer needs to judge whether
 * one invoice can honestly evidence all of them (the same month? the same
 * site?). Every linked record is in the file's subsidiary, so whoever can read
 * the file can read each of these.
 */
export type EvidenceLinkedRecordDTO = Pick<
  ActivityRecordDTO,
  'id' | 'category' | 'reportingYear' | 'periodValue' | 'status'
> & {
  /** The record's site, or null for a whole-company record. */
  locationName: string | null;
};

/**
 * An evidence file's metadata as returned by the API (never the binary).
 *
 * A file belongs to a SUBSIDIARY and backs one or more of its records (WP8
 * decision 3a); `linkedRecords` lists all of them, the record it was fetched
 * through included, so "also backs N other records" is visible wherever the
 * file is.
 * LP4-05's paged GET /activity-records/:id/evidence preserves this complete
 * nested list, capped at EVIDENCE_MAX_LINKED_RECORDS. An excessive stored link
 * count is an integrity error, never a reason to silently omit links. The
 * outer CursorPage<EvidenceDTO> orders files by createdAt DESC, id DESC;
 * aggregate response work/bytes may additionally refuse query_too_broad.
 */
export interface EvidenceDTO {
  id: string;
  subsidiaryId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: string;
  createdAt: string;
  linkedRecords: EvidenceLinkedRecordDTO[];
  /** Provenance of a part cut from a larger uploaded PDF. */
  source?: EvidenceSourceDTO;
}

export interface EvidenceSourceDTO {
  sha256: string;
  /** One-based, inclusive page numbers in the original PDF. */
  pageFrom: number;
  pageTo: number;
}

export * from './evidence-assistant';

/** Why one record refused a file in `POST /evidence` — the upload is all or nothing. */
export interface EvidenceLinkRefusal {
  recordId: string;
  reason: string;
}

/**
 * The 400 body of `POST /evidence` when any named record cannot take the file:
 * nothing is uploaded and nothing is linked, and every refused record is named.
 *
 * Not the only 400 that route returns. A request-level refusal — records of
 * more than one subsidiary (`evidence_records_mixed_subsidiaries`), or a
 * missing or refused file (`evidence_file_*`) — is the ordinary error body, and
 * malformed `recordIds` get the validation body (`message: string[]`). Only
 * this one carries `refused`; its code is `evidence_records_refused`, its
 * params the refused and requested counts (LP4-04 slice 2 PR C).
 */
export interface EvidenceLinkRefusedDTO extends Omit<ApiErrorBody, 'code' | 'message'> {
  code: 'evidence_records_refused';
  message: string;
  refused: EvidenceLinkRefusal[];
}

/** Response of `DELETE /activity-records/:recordId/evidence/:evidenceId`. */
export interface EvidenceDetachDTO {
  evidenceId: string;
  recordId: string;
  /** True when that was the file's last link, so the file itself was deleted. */
  fileDeleted: boolean;
}

/** Response of GET /evidence/:id/url — a short-lived signed download link. */
export interface EvidenceUrlDTO {
  url: string;
  /** Seconds until the signed URL expires. */
  expiresIn: number;
}

// ---------------------------------------------------------------------------
// Emissions analytics summary (Phase 1) — aggregation of activity records.
// Computed server-side (tenant-scoped) from the immutable `calculation`
// snapshots, so the numbers are the single source of truth and reproducible.
// ---------------------------------------------------------------------------

/**
 * tCO₂e split by GHG Protocol scope, plus the inventory's main total.
 * `total` is Scope 1 + Scope 2 (Decisions 2026-11-09 (3)): `scope3` is shown
 * beside it, labelled, and is never part of it.
 */
export interface EmissionsScopeTotals {
  scope1: number;
  scope2: number;
  scope3: number;
  total: number;
}

/**
 * The Scope 3 part of a summary's record counts, so a reader of the main total
 * can state Scope 1 and 2's by subtraction. Each is a subset of the summary's
 * top-level count of the same name.
 */
export interface EmissionsScope3RecordCounts {
  calculatedRecordCount: number;
  uncalculatedRecordCount: number;
  nonAuthoritativeRecordCount: number;
}

/** One category's contribution to the total inventory. */
export interface EmissionsByCategory {
  category: Category;
  scope: number;
  tCo2e: number;
  recordCount: number;
  /** Share of the (filtered) main total, 0–100. A Scope 3 row is 0: it is outside that total. */
  percentOfTotal: number;
}

/** One subsidiary's Scope 1 and 2 contribution — used for the "top contributors" view. */
export interface EmissionsBySubsidiary {
  subsidiaryId: string;
  subsidiaryName: string;
  tCo2e: number;
  recordCount: number;
  /** Share of the (filtered) main total, 0–100. */
  percentOfTotal: number;
}

/** One point on a time-series trend, split by scope. */
export interface EmissionsTrendPoint {
  /**
   * The bucket, in exactly one of three forms the web re-words
   * (`trendLabel`): a year `YYYY` (`"2024"`), a quarter `YYYY-Qn`
   * (`"2024-Q1"`), or a month `<Month> YYYY` with the month a canonical
   * `PERIOD_VALUES.monthly` entry (`"January 2024"`). Never localised here.
   */
  period: string;
  scope1: number;
  scope2: number;
  scope3: number;
  total: number;
  /** Scope 1 and 2 records with a figure in this bucket. A `total` of 0 with none
   * is no figure; with some it is a measured zero. Tonnes cannot tell them apart. */
  scope12RecordCount: number;
  /** Scope 3 records with a figure in this bucket: the same test for `scope3`. */
  scope3RecordCount: number;
}

/**
 * Aggregated emissions inventory for the caller's accessible subsidiaries,
 * after any requested filters. Trends are pre-bucketed at three granularities.
 */
export interface EmissionsSummary {
  totals: EmissionsScopeTotals;
  byCategory: EmissionsByCategory[];
  bySubsidiary: EmissionsBySubsidiary[];
  trend: {
    monthly: EmissionsTrendPoint[];
    quarterly: EmissionsTrendPoint[];
    yearly: EmissionsTrendPoint[];
  };
  /** Every committed activity record in scope, whether or not it produced a
   *  figure. Always equals `calculatedRecordCount + uncalculatedRecordCount`. */
  recordCount: number;
  /** Of those, the ones that contributed to `totals`. */
  calculatedRecordCount: number;
  /**
   * Of those, the ones EXCLUDED from every total because their stored snapshot
   * carries no usable figure — in practice a category with no emission factor
   * (WP17 — Water), but the test is the snapshot, not the category.
   *
   * Declared rather than silently dropped: those entries exist, they count
   * towards data completeness, and a user comparing "12 water invoices filed"
   * against a breakdown that never mentions water needs the two numbers to be
   * reconcilable. They are kept OUT of `byCategory` on purpose — a "Water,
   * 0 tCO₂e" row asserts a measurement nobody made.
   */
  uncalculatedRecordCount: number;
  /**
   * Of `calculatedRecordCount`, the ones whose figure is NOT authoritative now:
   * a placeholder or fixture factor or conversion, a pre-release snapshot, or a
   * release withdrawn since the calculation (an erratum) — the report's own test
   * (`authoritativeNow`). They stay in every total. Reports and Emissions label
   * them by this count, never by a fixed sentence (QA L10).
   */
  nonAuthoritativeRecordCount: number;
  /** The Scope 3 share of the three counts above. */
  scope3Records: EmissionsScope3RecordCounts;
  /** Statuses included in the aggregation — drafts, rejected and voided
   *  records are all excluded. */
  statusesIncluded: ActivityRecordStatus[];
}

// ---------------------------------------------------------------------------
// Tracking matrix (Phase 1) — subsidiary × category completeness per FR §2.
// Status semantics (functional_requirements.md §2.2):
//   missing    — no activity record exists for the cell
//   incomplete — a record exists but is draft/rejected, or flagged as anomaly
//   complete   — all records are committed (submitted/under_review/approved/
//                locked) and none are flagged
// The FR "required evidence attached" condition IS implemented (it shipped with
// the evidence backend in Phase 1) — a committed record with no file in an
// evidence-required category holds its cell below `complete`.
//
// WP17 adds a second reading of `complete` for the three invoice-tracked
// categories on a location-measured subsidiary: `locations × 12` monthly
// invoices. `missing` keeps its meaning in BOTH — no record exists for the cell
// — so a cell holding records whose slots are not closed is `incomplete`.
// ---------------------------------------------------------------------------

/**
 * How many of the invoices a cell expects are actually in.
 *
 * Present ONLY on an invoice-tracked category of a `location`-granularity
 * subsidiary — the one case where completeness is a fraction rather than a
 * yes/no. Everywhere else it is absent, which is what stops a UI from rendering
 * "0/0" for a category the rule does not apply to.
 *
 * **The counters are not homogeneous.** The four `*Records` fields count
 * RECORDS and are disjoint from `covered` — each names committed data that
 * closed no slot. `awaitingReviewSlots` counts SLOTS and is a SUBSET of
 * `covered`. A consumer that lumps all five into one "explain the shortfall"
 * list computes nonsense; the first four explain why `covered < required`, the
 * fifth names WHICH months are waiting on a reviewer.
 *
 * None of the five decides the verdict on its own. Since WP19 the review gate
 * is `awaitingReviewRecords` — a RECORD count that lives beside this object,
 * not in it — because a fully covered, fully accepted slot set can still sit
 * behind a record nobody has reviewed.
 */
export interface CellCoverage {
  /**
   * `locations × 12 months` for this one category, for ONE reporting year.
   *
   * Only present on a year-scoped query. Without a year every year's records
   * fold into one cell while `required` stays twelve months' worth, so a
   * subsidiary with a complete 2024 and an empty 2025 would report 24 of 24.
   * The location count is likewise taken as at the end of that year, so a site
   * opened later does not retroactively make a closed year incomplete.
   */
  required: number;
  /** Slots closed by a committed monthly record carrying at least one file. */
  covered: number;
  /**
   * Committed records in this cell attached to NO location.
   *
   * They close nothing, and this is why the count is reported rather than
   * quietly ignored: on a database where 96 of 102 records are subsidiary-level,
   * "0 of 24 covered" next to "12 records exist" is the difference between a
   * user thinking the app lost their data and understanding that those entries
   * are not attributed to a site.
   */
  unattributedRecords: number;
  /**
   * Committed records here reported quarterly or annually.
   *
   * The rule counts one invoice per MONTH, which a quarterly entry cannot
   * satisfy — it closes no slot. Counted so the UI can say why, instead of
   * leaving the user staring at a shortfall they can see no cause for.
   */
  nonMonthlyRecords: number;
  /**
   * Committed monthly records at a location that carry no file.
   *
   * The fourth counter exists so the four numbers EXHAUST the committed
   * records: without it a record that was monthly, attributed and simply
   * unevidenced fell through every bucket, and the coverage object could not
   * explain its own shortfall — which is the single thing it is for.
   */
  missingEvidenceRecords: number;
  /**
   * Committed entries attributed to a site that is NOT in this year's
   * denominator — in practice a location created after the year ended.
   *
   * Reported rather than dropped: the grid cannot show a row for such a site,
   * so without this the invoice simply vanishes. It is also what keeps
   * `covered <= required` true: an earlier cut counted these into the numerator
   * while the denominator excluded their site, and produced a green "Complete"
   * cell reading `1/0`.
   */
  outOfScopeRecords: number;
  /**
   * Of the `covered` slots, how many are closed ONLY by a record nobody has
   * reviewed yet — `submitted` or `under_review` rather than `approved`/`locked`.
   *
   * WHICH months are waiting on a reviewer — a SUBSET of `covered`, never a
   * rival to it. It was round-1 **DE-2**'s answer for invoice-measured cells
   * until WP19 replaced the gate with the record-level
   * `TrackingMatrixCell.awaitingReviewRecords`, which catches the cases a slot
   * count cannot see; this survives as the projection that can NAME the months,
   * which a bare count never could. `COUNTED_STATUSES` treats a submitted record as
   * committed on purpose — the inventory must not lose data sitting in a review
   * queue — but the side effect was that a cell turned green the moment its last
   * invoice was *sent* for review, which is DE-2's complaint verbatim: "On submit
   * for review, the data-collection status turns green immediately."
   *
   * Kept as a separate number rather than deducted from `covered` so the two
   * claims stay independent: `covered` answers "is the data in?", this answers
   * "has anyone accepted it?". Deducting it would have made the emissions total
   * and the collection fraction disagree about the same records.
   */
  awaitingReviewSlots: number;
}

/** One subsidiary × category cell of the tracking matrix. */
export interface TrackingMatrixCell {
  category: Category;
  scope: number;
  status: DataStatus;
  /**
   * Sum of committed records' tCO₂e in this cell, or **null** when no COMMITTED
   * record produced a usable figure. That covers three cases, not the two an
   * earlier draft of this comment listed: no records at all, only drafts, or
   * only records whose category has no emission factor (WP17 — Water).
   *
   * `null` and `0` are different claims: `0` means something was measured and
   * came to zero. This was a plain `number` until the factor-less path shipped,
   * at which point a water cell reported a hard `0` and any consumer other than
   * the dashboard would have read it as a measurement.
   */
  tCo2e: number | null;
  /** All records touching this cell, any status. */
  recordCount: number;
  /** Of the committed ones, how many carried no usable figure. */
  uncalculatedRecordCount: number;
  /**
   * Committed records in this cell that were later WITHDRAWN by an audited void.
   *
   * Reported so the cell can account for rows a reader can see in the record
   * list but not in any total. Excluded from the verdict entirely: a cell whose
   * only record was voided is `missing`, because nothing is reported for it —
   * treating the row as presence once produced a green "Complete" over data
   * somebody had deliberately removed from the inventory.
   */
  voidedRecordCount: number;
  /**
   * Committed records in this cell that no human has accepted yet —
   * `submitted` or `under_review`, i.e. the complement of the reviewed
   * statuses within COUNTED_STATUSES.
   *
   * COUNTS RECORDS, not slots. `coverage.awaitingReviewSlots` counts SLOTS and
   * the two disagree routinely — two unreviewed entries for one site-month are
   * two records and one slot. Never compare them, and never add either to
   * `recordCount`, which includes drafts that neither counter explains.
   *
   * LOAD-BEARING on EVERY cell, invoice-measured or not: a cell holding any
   * unreviewed committed record is `incomplete`. That is round-1 DE-2 ("on
   * submit for review, the status turns green immediately") applied to every
   * category, which is what WP19 decided.
   *
   * THIS field is what the verdict reads — not `coverage.awaitingReviewSlots`,
   * which is reporting only and names WHICH months are waiting. The record form
   * subsumes the slot form (`awaitingReview` is `covered` minus the accepted
   * slots, so an awaiting slot implies an awaiting record and never the
   * reverse) and it catches a case the slot form cannot see at all: an
   * unreviewed record that closed no slot — filed for the whole company, or
   * against a period the monthly rule does not recognise — while its tonnage is
   * already inside the cell's figure.
   *
   * Named to pair with `awaitingReviewSlots` rather than with this object's
   * `*Count` siblings, deliberately: the pair is what makes the unit visible at
   * every call site, and the two sit side by side on `CategoryCompleteness`.
   *
   * On a YEAR-LESS matrix query this folds every year's unreviewed records into
   * one cell, exactly as the rest of that view folds every year's data — so a
   * stray old `submitted` record holds its cell amber in the all-years view.
   *
   * `0`, never absent — including on a `missing` cell.
   */
  awaitingReviewRecords: number;
  /** Invoice coverage — see CellCoverage. Absent unless the rule applies. */
  coverage?: CellCoverage;
  /**
   * ISO timestamp of the most recent update among the cell's LIVE records, or
   * null when it has none.
   *
   * Voided rows do not bump it, and that is a deliberate narrowing rather than
   * an oversight: withdrawing a figure is not an update to the data anyone is
   * still counting, and a cell reading "updated 2 minutes ago" because
   * something was REMOVED from it would point a reader at work that does not
   * exist.
   */
  lastUpdate: string | null;
  /** true when any LIVE record in the cell carries an anomaly flag. A voided
   *  record's flag is ignored — it describes data that no longer counts. */
  anomaly: boolean;
  /**
   * Committed records in this cell that HAVE a figure but that the anomaly rule
   * never ran on — no earlier period, an average of zero, or a verdict kept
   * from before the short-history check (see `isAnomalyEvaluated`). A record
   * checked on one or two periods is NOT counted here: it was checked.
   *
   * `anomaly: false` alone overstates: it reads as "checked, nothing unusual"
   * for a cell nobody checked. This counter is deliberately NOT a cap on the
   * cell's status (decision 2026-08-27) — a short window is the normal state of
   * any series' first months, and capping would paint every new site's first
   * quarter amber forever. It is reported so the surface can SAY so instead.
   *
   * Records with no figure at all are counted by `uncalculatedRecordCount`, not
   * here: they are a different absence and double-counting them would make the
   * two counters unreconcilable against the cell's own record count.
   */
  notEvaluatedRecordCount: number;
}

/** One subsidiary row of the tracking matrix (cells ordered as CATEGORIES). */
export interface TrackingMatrixRow {
  subsidiaryId: string;
  subsidiaryName: string;
  sector: string | null;
  designatedPerson: string | null;
  /**
   * Sum of the row's MEASURED cells. Stays a plain number, deliberately, even
   * though a cell's `tCo2e` is nullable: this mirrors `EmissionsSummary`, which
   * keeps numeric totals and reports the excluded records alongside them. The
   * pairing is what makes `0` readable — a zero total next to a non-zero
   * `uncalculatedRecordCount` is "nothing was calculable", not "we measured
   * zero".
   */
  totalTCo2e: number;
  /** Committed records across the row that produced no figure. */
  uncalculatedRecordCount: number;
  completeCount: number;
  categoryCount: number;
  /** How this row's completeness was measured — the denominator behind its
   *  cells, so a UI never has to guess why a subsidiary reads incomplete. */
  trackingGranularity: TrackingGranularity;
  /** Locations owned by this subsidiary; the multiplier in `CellCoverage`. */
  locationCount: number;
  cells: TrackingMatrixCell[];
}

/**
 * One `(location, month)` slot of the invoice rule, for the drill-down.
 *
 * The matrix answers "how many are missing"; this answers "which ones", which
 * is the half of round-1 DASH-3 that asks a subsidiary to show *what is keyed
 * in and what is missing* rather than just a fraction.
 */
export interface CompletenessSlot {
  /** Canonical month name, as stored on the record (`January` … `December`). */
  month: string;
  /** True when a committed monthly record with a file closes this slot. */
  covered: boolean;
  /**
   * True when the record closing this slot is still awaiting review. Always
   * `false` where `covered` is `false` — an open slot has nothing to review —
   * so the pair reads as three states, not four: open, in review, accepted.
   */
  awaitingReview: boolean;
}

/** One location's twelve slots for a single invoice-tracked category. */
export interface CompletenessLocationRow {
  locationId: string;
  locationName: string;
  months: CompletenessSlot[];
}

/**
 * One invoice-tracked category's completeness for a subsidiary and year.
 *
 * `covered`/`required` are the same numbers the matrix cell reports — computed
 * by the same function, so the drill-down cannot disagree with the cell that
 * opened it.
 */
export interface CategoryCompleteness extends CellCoverage {
  category: Category;
  /**
   * FR §2.2's verdict for this category — the SAME value the matrix cell
   * carries, produced by the same derivation on the server.
   *
   * On the wire because it cannot be recomputed from the numbers beside it. Two
   * of the four caps behind `incomplete` — a draft in the cell, an anomaly
   * flag — correspond to no field in this object, so a client deriving its own
   * verdict from `covered >= required` badges a cell green that the dashboard is
   * showing amber. That is round-1 DE-2's own failure (a green that overstates),
   * one level up. (Four, not three, since WP19 added the review gate — which is
   * why `awaitingReviewRecords` below had to come with it.)
   */
  status: DataStatus;
  /**
   * The review gate's own number, in RECORDS — see
   * `TrackingMatrixCell.awaitingReviewRecords`, which this mirrors exactly.
   *
   * Here because without it this DTO carries a verdict it cannot explain. Take
   * 24 approved invoices closing all 24 slots plus one `submitted` whole-company
   * record: `covered` is 24 of 24, `awaitingReviewSlots` is 0, and all four
   * shortfall counters produce sentences that would read identically if that
   * record were approved and the cell green. The drill-down and the Data Entry
   * panel could not tell their own two states apart — the unexplained amber
   * WP17's review caught, reappearing in the surfaces built to prevent it.
   */
  awaitingReviewRecords: number;
  /**
   * Committed records in this category that HAVE a figure but that the anomaly
   * rule never ran on. Mirrors `TrackingMatrixCell.notEvaluatedRecordCount`
   * exactly, for the same reason `awaitingReviewRecords` mirrors its twin: the
   * panel and the dashboard cell must not be able to disagree about one cell.
   */
  notEvaluatedRecordCount: number;
  /**
   * Months (lower-cased) that already hold a WHOLE-COMPANY entry for this
   * category and year.
   *
   * They close no site slot — the rule counts one invoice per SITE — but the
   * screen has to know about them, because inviting a user to key a site
   * invoice for a month already recorded at company level produces two rows for
   * one month, both of which feed the emissions total. The uniqueness index
   * cannot stop it (different `location_id`, different key), and nothing
   * downstream deduplicates.
   */
  companyLevelMonths: string[];
  locations: CompletenessLocationRow[];
}

/**
 * The drill-down behind a subsidiary in the tracking matrix.
 *
 * `categories` is EMPTY for a `subsidiary`-granularity subsidiary — not an
 * error and not a zero, but "this entity is measured as a whole, so there are
 * no per-location slots to show". The granularity is returned alongside so a
 * caller can say which of those two it is looking at.
 */
export interface SubsidiaryCompletenessDTO {
  subsidiaryId: string;
  reportingYear: number;
  trackingGranularity: TrackingGranularity;
  locationCount: number;
  categories: CategoryCompleteness[];
}

/** Tenant-scoped tracking matrix for the caller's accessible subsidiaries. */
export interface TrackingMatrixDTO {
  reportingYear: number | null;
  rows: TrackingMatrixRow[];
  /** Cell-status counts across the whole matrix. */
  totals: { complete: number; incomplete: number; missing: number };
}

// ---------------------------------------------------------------------------
// Audit trail (WP7)
// ---------------------------------------------------------------------------

/**
 * Offset envelope retained for the audit trail. LP4-05's history endpoints
 * use CursorPage<T>; tenant ownership alone does not bound a growing list.
 */
export interface Paginated<T> {
  items: T[];
  /** Total rows matching the filter, ignoring limit/offset. */
  total: number;
  limit: number;
  offset: number;
}

/** Every action the audit trail records. Workflow transitions are their own
 * verbs — before WP7 they were all logged as `update`. */
export const AUDIT_ACTIONS = [
  'create',
  'update',
  'delete',
  'submit',
  'review',
  'approve',
  'reject',
  'lock',
  'unlock',
  /** An approved figure withdrawn from the inventory, with a reason.
   *  Its own verb rather than a generic `update`, so "what was restated and
   *  why" is filterable in the audit trail instead of buried in a diff. */
  'void',
  /** An anomaly verdict re-derived against the pool as it stands now, by
   *  `pnpm anomaly:recompute` rather than by a user action.
   *
   *  Its own verb, not `update`: the row's DATA did not change, only the
   *  system's judgement about it, and "who changed this figure" must stay
   *  answerable separately from "when did we re-score it". These rows carry a
   *  null `userId` — no person performed them — which the viewer already
   *  renders, since a deleted profile produces the same shape. */
  'rescore',
  /** An open draft's figure recalculated under the refill rule by the operator
   *  command, with a null user and the figures before and after. */
  'reprice',
  /** An approved record's figure corrected by the operator command after an
   *  approved change of the formula: null user, both whole calculations, and
   *  the reason's code. The approval itself does not move. */
  'recalculate',
  'generate',
  // A batch act on activity records — the import of a file, the submit of
  // many ids — beside the per-record rows the create/submit path writes. The
  // row carries `entityId: null` and a `diff.bulk` summary (file name, counts,
  // or `refused` with a reason). Its own verb, so the trail can be filtered by
  // it and a refusal is never mistaken for a record that was created.
  'bulk_import',
  'bulk_submit',
  /** A submitted record taken back to `draft` by its author before review
   *  started (BUG-R2-03). Its own verb, not `update`: the inputs did not
   *  change, the record left the review queue, and "who pulled this back
   *  and when" must be filterable. Never "withdraw" — that word is the
   *  screens' name for a void. */
  'recall',
  /** An evidence file taken off ONE record while it still backs others
   *  (`entity: 'evidence'`, `diff.before.recordId`). Taking off the LAST link
   *  deletes the file, and that row is a `delete`. */
  'detach',
  // inc28-fuel-bulk (WP9). A fuel file read without storing it (D3): the one
  // row a preview leaves, `entity: 'import_batch'`, `entityId: null`.
  'preview',
  /** A masterkey made holder of an upload's unbatched fuel rows (C8, D8). */
  'take_over',
  /** Fuel rows or a fuel batch taken out of every sum and kept (C14), with a
   *  reason. Not "withdraw": the screens use that word for a void. */
  'retract',
  /** An evidence file attached to every record of a fuel batch (D11). */
  'attach',
  // LP4-01 — the user lifecycle. `entityId` is the profile throughout (except
  // `invite_refused`, whose entityId is null — no profile was made); an
  // invitation's row names its role, language and grants, never the address
  // or the name (the trail has no correction path, D20). Rows written by the
  // operator CLI carry a null `userId` and the operator in `diff.operator`.
  /** An account invited — its profile, grants and invitation created — or its
   *  invitation re-sent (`diff.resend`). `entity: 'invitation'`. */
  'invite',
  /** The invitee opened a valid link. `entity: 'invitation'`. */
  'accept',
  /** Account disabled (D19) or re-enabled. `entity: 'profile'`. */
  'disable',
  'enable',
  /** An organisation offboarded by the operator (K6). `entity: 'organisation'`. */
  'offboard',
  /** A password reset requested for an eligible account through the public
   *  endpoint — written when its cooldown is claimed, before the link is minted
   *  and sent (an Auth or SMTP failure after it leaves the row). No person is
   *  the actor (null `userId`); `entity: 'profile'`. */
  'password_reset',
  /** `pre-g5-security-hardening`: an invitation refused because the address
   *  already has an account (D17), written for the inviting organisation so
   *  probing is on the trail and bounded. Never the address: `diff` is
   *  `{ reason: 'email_unavailable' }`. `entity: 'invitation'`, `entityId` null. */
  'invite_refused',
  /** `pre-g5-security-hardening`: a password set from an invitation or
   *  recovery link, recorded by the web app after Auth accepted it — written
   *  as the signed-in user, about their own account only. `diff` is
   *  `{ flow: 'invite' | 'recovery' }`; nothing about the password.
   *  `entity: 'profile'`. */
  'password_set',
  /** LP3-04: a masterkey confirmed an inventory boundary version, freezing
   *  it (W4). `entity: 'inventory_boundary'`. */
  'confirm',
  /** LP3-04 PR C: a capture froze an open inventory boundary version,
   *  unconfirmed, in a transaction of its own before reading it (W8, V8) —
   *  written even when the capture then fails. `entity: 'inventory_boundary'`. */
  'freeze',
  /** LP3-04 PR C: a report dataset captured and retained (V8); the diff
   *  summarises it — the dataset itself is retained whole. `entity:
   *  'report_dataset'`. */
  'capture',
  /** LP3-04 PR D: a retained dataset issued as a retained PDF; the diff names
   *  the dataset, its fingerprint, the status, the gaps by code, the language,
   *  template and renderer, and the PDF's SHA-256 and size. `entity:
   *  'report_issuance'`. */
  'issue',
  /** inc26-roles-approval-chain: a masterkey approved a record they created
   *  (INC-2.6 §1.1); the approval's diff. `entity: 'activity_record'`. */
  'self_approve',
  /** inc26-roles-approval-chain: the migration carried an account to the new
   *  role model; no actor, the role before and after. `entity: 'profile'`. */
  'role_model_change',
  /** inc29-evidence-assistant (D4, D9): a file with no reading by the current
   *  reader was read when its comparison was asked for. The diff names the
   *  reading's outcome (status, pages, reader version) and the batch — never
   *  the invoice's number, figures or buyer. `entity: 'evidence'`. */
  'read',
  /** phase3-round2-access-tree-and-upload: an open invitation generation
   *  cancelled by an administrator (`entity: 'invitation'`, `diff.generationId`). */
  'cancel',
  /** PR2: a withdrawn access row given back from its kept removal
   *  (`entity: 'subsidiary_access'`, `diff.removalId`, the grant restored). */
  'restore',
  /** PR2: a company or location retired from future entry; history kept. */
  'retire',
  /** PR2: a legacy unassigned submission given its proven review queue by the
   *  operator (`entity: 'review_assignment'`; no actor). */
  'reconcile',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Entities the audit trail covers. */
export const AUDIT_ENTITIES = [
  'subsidiary',
  'location',
  'activity_record',
  'evidence',
  'period_lock',
  'target',
  'denominator',
  'report',
  // The `bulk_import` row of an APPLIED import points at its batch. Dry runs
  // and refusals, which create no batch, keep `activity_record` and a null id;
  // rows written before batches existed keep `activity_record` too.
  'import_batch',
  // A role change (LP1-03's AccessAdminService); `entityId` is the profile.
  'profile',
  // A subsidiary granted to or withdrawn from a data_entry user; `entityId` is
  // the profile, the subsidiary is in the diff.
  'subsidiary_access',
  // LP4-01: an organisation provisioned (`create`) or offboarded by the
  // operator CLI; an account's invitation (`invite`, `accept`).
  'organisation',
  'invitation',
  // Self-service registration: the KVKK consent given with it; `entityId` is
  // the profile, the diff names the consent kind and the notice version.
  'consent',
  // LP3-04: an inventory boundary version; `entityId` is the version. A copy
  // is a `create` whose diff names `copyOf`; a subsidiary's declaration
  // replaced or removed is an `update` whose diff holds it before and after.
  'inventory_boundary',
  // LP3-04 PR C: a retained report dataset; `entityId` is its `datasetId`.
  'report_dataset',
  // LP3-04 PR D: a report issuance; `entityId` is its `issuanceId`.
  'report_issuance',
  // inc28-fuel-bulk: a fuel account's mapping added, confirmed, changed or
  // withdrawn (the source, code and company before and after in the diff); a
  // fuel upload's audit row names its import (`import_batch`).
  'fuel_account',
  // inc28-fuel-bulk: a fuel batch's lifecycle step, files, declarations or
  // withdrawal; `entityId` is the batch.
  'fuel_batch',
  // inc28-fuel-bulk D5, revised: an organisation's fuel dedupe key created
  // (`create`); `entityId` is the organisation. The diff never holds the key.
  'fuel_dedupe_key',
  // calc-engine-v2-1-conformance: a company's network gas composition for a
  // year set, replaced (`create`, `update`) or withdrawn (`delete`); `entityId`
  // is the row, the diff names the company, the year and the values before
  // and after.
  'network_gas_composition',
  // Phase 3 (Bug Report v5 item 08): a company's logo set (`create`), replaced
  // (`update`) or removed (`delete`); `entityId` is the company, the diff names
  // the file before and after (name, type, size, sha256) — never the object key.
  'subsidiary_logo',
  // phase3 D9, D10: a saved bulk upload choice corrected (`update`) or
  // deleted (`delete`) on the saved mappings screen; `entityId` is the choice.
  // Its key and answer before and after are in the diff — never a road plate
  // (only unit numbers are saved). A bulk upload itself is an `import_batch`.
  'bulk_mapping',
  // phase3-round2-access-tree-and-upload: a submission attempt's queue proven
  // by the operator's reconciliation (`reconcile`); `entityId` is the record
  // or package, the diff the attempt and the queue.
  'review_assignment',
] as const;
export type AuditEntity = (typeof AUDIT_ENTITIES)[number];

/**
 * One audit row, as rendered by the trail viewer.
 *
 * Two asymmetries worth knowing before consuming this:
 *  - `role` is a SNAPSHOT taken at write time, while `userEmail`/`userFullName`
 *    are resolved from the profile at READ time. A renamed user therefore
 *    changes how year-old rows read, and a deleted profile loses the name while
 *    the row survives. Snapshotting identity too is a real option — it collides
 *    with GDPR erasure, so it is a decision, not an oversight.
 *  - `action`/`entity` are typed as the CURRENT taxonomy, but the columns are
 *    TEXT so historic rows can carry a verb that has since been retired.
 *    Consumers should look up with a fallback rather than assume exhaustiveness.
 */
/**
 * The `diff` of a `bulk_import` audit row, as the API WRITES it. One source
 * for the keys the importer's `batchDiff` builds and the audit page's
 * `summariseBatch` reads — spelt in three files before this, where a typo
 * rendered as "—" silently. The read side stays `Record<string, unknown>`
 * (`AuditLogDTO.diff`): historic rows are never migrated, so a reader checks
 * each key defensively.
 *
 * Rows written before the retry-without-caller-text path was removed may lack
 * `fileName` and carry `callerTextOmitted: true`; a reader tolerates both.
 */
export type BulkImportAuditDiff = {
  bulk: true;
  dryRun: boolean;
  fileName: string;
  sizeBytes: number;
} & (
  | { refused: true; reason?: string }
  | {
      refused?: never;
      totalRows: number;
      acceptedCount: number;
      /** Examined rows refused; excludes rows not started before a deadline. */
      rejectedCount: number;
      /** Absent on pre-PR-B audit rows; PR B writes both fields, even on dry runs. */
      completion?: import('./bounded-access').BulkOperationCompletion;
      /** totalRows - acceptedCount - rejectedCount; zero when completed. */
      notProcessedCount?: number;
      /** The batch an apply created; absent on a dry run, which creates none. */
      batchId?: string;
    }
);

/**
 * The `diff` of a `bulk_submit` audit row, as the API writes it. `received` is
 * the number of ids as typed and `requested` the number after canonical
 * de-duplication, so a thousand spellings of one id cannot inflate the count.
 */
export type BulkSubmitAuditDiff = {
  bulk: true;
  requested: number;
  received: number;
  /** Set when the ids came from an import batch (`POST /import-batches/:id/submit`), refused or not. */
  batchId?: string;
} & (
  | { refused: true; reason: string }
  | {
      refused?: never;
      submittedCount: number;
      /** Includes unstarted ids, so submittedCount + failedCount = requested. */
      failedCount: number;
      /** Absent on pre-PR-B audit rows; PR B writes both fields. */
      completion?: import('./bounded-access').BulkOperationCompletion;
      /** The subset of failedCount with not_processed_deadline. */
      notProcessedCount?: number;
      recordIds: string[];
    }
);

export interface AuditLogDTO {
  id: string;
  action: AuditAction;
  entity: AuditEntity;
  /**
   * Null for `report` rows — a generation has no persisted entity to point at
   * — and for the `bulk_import` / `bulk_submit` batch rows, whose subject is a
   * file or a request rather than one record (their per-record rows carry the
   * ids). An import-batch entity would give the former an id; see the WP8
   * retrospective plan.
   */
  entityId: string | null;
  /** Actor identity, resolved from `profiles` at read time. Null when the
   * profile has since been deleted — the row itself is never rewritten. */
  userId: string | null;
  userEmail: string | null;
  userFullName: string | null;
  /**
   * The role the actor held AT THE TIME of the action — read from the row, not
   * from the profile. Null on rows written before WP7 added the column; they
   * are deliberately not back-dated with a guess. Shown by `displayRole`: a
   * `super_admin` stored before the organisation's role-model cut-over reads
   * `legacy_super_admin`, and the retired names read as stored.
   */
  role: DisplayRole | null;
  /** Raw change payload. Shape varies by entity; the viewer renders a summary. */
  diff: Record<string, unknown> | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// A record's audit trail (WP5, `uat4-review-resubmit`)
// ---------------------------------------------------------------------------

/**
 * The kinds of event one record's trail lists, in lifecycle order. `other` is
 * any recorded action outside this list (an operator's `reprice`, say), kept
 * under its own action name in `RecordTrailEventDTO.action`.
 */
export const RECORD_TRAIL_EVENT_KINDS = [
  'created',
  'edited',
  'submitted',
  'resubmitted',
  'recalled',
  'review_started',
  'returned',
  'approved',
  /** A masterkey's approval of their own record (`self_approve`). */
  'self_approved',
  'voided',
  'other',
] as const;
export type RecordTrailEventKind = (typeof RECORD_TRAIL_EVENT_KINDS)[number];

/** A value as stored, so the web can format it by locale. */
export type RecordTrailValue = string | number | boolean | null;

/**
 * One input an edit changed, before and after. `field` is an input name
 * (`activityValue`, `activityUnit`, `activityType`, `category`,
 * `reportingYear`, `reportingPeriod`, `periodValue`, `location`,
 * `varianceReason`), `figure` for the record's tCO2e, a `parameters.`-prefixed
 * path to one leaf of a structured input (`parameters.equipment.1.refillKg`),
 * or an `input.`-prefixed key of the record's additional context
 * (`input.invoice_no`, `input.supplier`). A location is given by its name.
 * A key holding a `.` or `~` is escaped in its path as JSON Pointer does
 * (`~1`, `~0`), so `{"a.b": 1}` and `{"a": {"b": 1}}` stay two fields; an
 * object key made of digits is marked `~2` (`{"0": 1}` is not `[1]`); an empty
 * list or nested object is a value of its own (`"[]"`, `"{}"`).
 */
export interface RecordTrailChangeDTO {
  field: string;
  before: RecordTrailValue;
  after: RecordTrailValue;
}

export interface RecordTrailEventDTO {
  /** The audit row's id — never a user's. */
  id: string;
  at: string;
  kind: RecordTrailEventKind;
  /** The recorded action (`create`, `update`, `submit`, `reject`, …). */
  action: string;
  /**
   * Who acted: the name resolved at read time (null when the profile is
   * gone) and the role stored on the row (the role at the time; null on rows
   * written before roles were recorded). Null when no user acted (an
   * operator's command, the system). No id, no email address.
   */
  actor: { name: string | null; role: DisplayRole | null } | null;
  /** Which submission a submitted or resubmitted event is (1, 2, …); null otherwise. */
  submission: number | null;
  /** The return's note, the void's reason or the submit's variance reason. */
  reason: string | null;
  /** Edited events only; empty on every other kind. */
  changes: RecordTrailChangeDTO[];
}

/** `GET /activity-records/:id/audit-trail`. */
export interface RecordAuditTrailDTO {
  recordId: string;
  /** Oldest first; at most `RECORD_TRAIL_MAX_EVENTS`, the newest ones. */
  events: RecordTrailEventDTO[];
  /** True when earlier events were left out. */
  truncated: boolean;
}

export const RECORD_TRAIL_MAX_EVENTS = 500;

/**
 * The kinds of event one fuel batch's trail lists (INC-2.6 §1.2: a bulk
 * package follows the record's rules at package level, its history included).
 * The record's kinds where a batch takes the same step, and four of its own:
 * rows joining an open batch, a file attached or taken off, and the
 * withdrawal. A batch is never voided.
 */
export const FUEL_BATCH_TRAIL_EVENT_KINDS = [
  'created',
  'rows_added',
  'edited',
  'evidence_attached',
  'evidence_detached',
  'submitted',
  'resubmitted',
  'recalled',
  'review_started',
  'returned',
  'approved',
  'self_approved',
  'withdrawn',
  'other',
] as const;
export type FuelBatchTrailEventKind = (typeof FUEL_BATCH_TRAIL_EVENT_KINDS)[number];

/** Any kind a trail shows, a record's or a fuel batch's. */
export type TrailEventKind = RecordTrailEventKind | FuelBatchTrailEventKind;

/**
 * One event of a fuel batch's history, shaped as a record's. `changes` holds:
 * on `created` and `rows_added`, the `rows` the step added (a number) and the
 * `litres` (the stored decimal's text, never a float, as the batch's own
 * figures are), with no value before; on `edited`, the declarations it changed (`usage`, and on a
 * tanker batch `fuel`, `year`, `month`); on `evidence_attached` and
 * `evidence_detached`, the `file` by its name. `reason` is the submit's variance reason, the return's note
 * or the withdrawal's reason.
 */
export interface FuelBatchTrailEventDTO extends Omit<RecordTrailEventDTO, 'kind' | 'reason' | 'changes'> {
  kind: FuelBatchTrailEventKind;
  /** The submit's variance reason, the return's note or the withdrawal's reason. */
  reason: string | null;
  /** `created`, `rows_added`, `edited`, `evidence_attached` and `evidence_detached` events; empty on every other kind. */
  changes: RecordTrailChangeDTO[];
}

/** `GET /fuel-batches/:id/audit-trail`. */
export interface FuelBatchAuditTrailDTO {
  batchId: string;
  /** Oldest first; at most `RECORD_TRAIL_MAX_EVENTS`, the newest ones. */
  events: FuelBatchTrailEventDTO[];
  /** True when earlier events were left out. */
  truncated: boolean;
}

/** Filters accepted by `GET /audit`. */
export interface ListAuditParams {
  entity?: AuditEntity;
  action?: AuditAction;
  entityId?: string;
  userId?: string;
  /** ISO dates, inclusive lower / exclusive upper bound on `createdAt`. */
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

// ---------------------------------------------------------------------------
// Bulk upload (WP8)
// ---------------------------------------------------------------------------

/**
 * The columns a bulk file must carry, in the order the template writes them.
 *
 * Reporting entities are named by ID, not by name. A name would need
 * resolution rules this PR is not the place to invent — two sites legitimately
 * share a name, and guessing which one a row means would silently attribute
 * emissions to the wrong entity. The template download (PR 3) is what makes
 * ids typeable: it arrives pre-filled with the entities the user can reach.
 */
export const BULK_UPLOAD_COLUMNS = [
  'subsidiaryId',
  'locationId',
  'reportingYear',
  'reportingPeriod',
  'periodValue',
  'category',
  /**
   * The fuel or gas (`CATEGORY_ACTIVITY_TYPES`) — part of a record's identity
   * since LP3-03 (K1). Required on a row of a typed category (Fuel, Mobile
   * Combustion, Refrigerants), blank on any other; optional in the header, so
   * a file from an older template still imports its untyped rows (LP4-02,
   * the bulk half of decision (b) of 2026-10-04).
   */
  'activityType',
  'activityValue',
  'activityUnit',
  'varianceReason',
  /**
   * The record's calculation inputs (LP4-02 PR4, D3), optional in the header
   * and blank unless the row's category takes them. Natural Gas: the three
   * calorific and volume inputs, each a dot-decimal number.
   */
  'ncvKcalPerSm3',
  'billedGcvKcalPerSm3',
  'volumeCorrectionFactor',
  /**
   * Natural Gas in kWh or MWh (`ng-kwh-engine`): the bill's calorific basis,
   * `net` or `gross` in any letter case. Required on a TR row in an energy
   * unit, refused on every other row.
   */
  'cvBasis',
  /**
   * Refrigerants: one row per equipment line (D7). Rows naming the same
   * entity, period and gas are one record, whose quantity is the sum of their
   * `capacityKg`, so their `activityValue` stays blank. `leakRateChoice` is
   * `default` when blank.
   */
  'equipmentType',
  'capacityKg',
  'refillKg',
  'leakRateChoice',
  /**
   * The invoice number and the supplier (inc28-fuel-bulk D18), optional in
   * the header and on the row: stored in `input` as the form stores them
   * (`invoice_no`; `supplier`, an Electricity row's `utility_provider`),
   * under the form's limits (`RECORD_INVOICE_NO_MAX_LENGTH`,
   * `RECORD_SUPPLIER_MAX_LENGTH`). A file without them reads as before.
   */
  'invoiceNo',
  'supplier',
] as const;

export type BulkUploadColumn = (typeof BULK_UPLOAD_COLUMNS)[number];

/** The Natural Gas numeric input columns, named as the record's parameters are. */
export const BULK_GAS_PARAMETER_COLUMNS = Object.freeze([
  'ncvKcalPerSm3',
  'billedGcvKcalPerSm3',
  'volumeCorrectionFactor',
] as const satisfies readonly BulkUploadColumn[]);

/** The Natural Gas basis column: text (`net` / `gross`), not a number. */
export const BULK_GAS_BASIS_COLUMN = 'cvBasis' as const satisfies BulkUploadColumn;

/** Every Natural Gas input column, numeric and basis: what a row of another
 *  category, or a refrigerant equipment line, must leave blank. */
export const BULK_GAS_INPUT_COLUMNS = Object.freeze([
  ...BULK_GAS_PARAMETER_COLUMNS,
  BULK_GAS_BASIS_COLUMN,
] as const satisfies readonly BulkUploadColumn[]);

/** The columns of one refrigerant equipment line. */
export const BULK_EQUIPMENT_COLUMNS = Object.freeze([
  'equipmentType',
  'capacityKg',
  'refillKg',
  'leakRateChoice',
] as const satisfies readonly BulkUploadColumn[]);

/**
 * Columns a row cannot omit. `locationId` blank means the whole company;
 * `activityType` is required by category, not by the header.
 */
export const BULK_UPLOAD_REQUIRED_COLUMNS = [
  'subsidiaryId',
  'reportingYear',
  'reportingPeriod',
  'periodValue',
  'category',
  'activityValue',
  'activityUnit',
] as const satisfies readonly BulkUploadColumn[];

/**
 * The row cap, and the arithmetic behind it.
 *
 * Every row goes through the same service path a single create uses. A dry run
 * is four to five uncached queries (period lock, subsidiary, optional location,
 * emission factor, anomaly baseline); an APPLY adds the insert and the record's
 * own audit row, so **six to seven**. At the cap that is ~6,000-7,000 round
 * trips inside one synchronous HTTP request, and ~12,000 for the realistic
 * dry-run-then-apply cycle.
 * The alternative — a queue — is not available: Azure Container Apps scales to
 * zero, so post-response background work is not safe to start.
 *
 * 1,000 is ~10x the entire seeded dataset (102 records), so it is generous for
 * the data this product actually holds, and small enough that the request
 * finishes. If real files outgrow it, the escape hatch is ACA Jobs, not a
 * bigger number here.
 */
export const BULK_UPLOAD_MAX_ROWS = 1000;

/**
 * 2 MiB, deliberately NOT evidence's 10 MiB.
 *
 * An evidence file is streamed to storage; a bulk file is parsed into memory
 * AND expanded into row objects, so the resident cost is a multiple of the
 * bytes on the wire.
 */
export const BULK_UPLOAD_MAX_SIZE_BYTES = 2 * 1024 * 1024;

/**
 * The most TEXT a bulk-upload report's `message` carries, in code points. A
 * message that was cut is this long plus the `…` that marks the cut.
 *
 * A sentence can quote the file, and the report used to repeat it whole: one
 * 32,000-character XLSX shared string behind a thousand rows came back as a
 * 32,092,008-byte report from a 12,416-byte workbook (measured). The sentences
 * that quote a value now quote an excerpt of it, bounded where they are
 * written. This is the report's own bound on top, for a sentence a service
 * passes through without quoting.
 *
 * The arithmetic, and why the issue COUNT needs no cap of its own: every data
 * row is either accepted or carries exactly one error, so a report holds at
 * most `BULK_UPLOAD_MAX_ROWS` errors, and its warnings are fixed sentences, at
 * most three per accepted row. A thousand errors at this bound is about half a
 * megabyte of ASCII, and two megabytes only if every character took four bytes.
 *
 * 500 clears the longest sentence a row can receive today — the reason a
 * normal-cubic-metre unit is refused with, 269 code points — with room for
 * guidance that grows.
 */
export const BULK_UPLOAD_MESSAGE_MAX_LENGTH = 500;

/**
 * The extension is the gate, and there is deliberately no MIME list. Browsers
 * disagree about spreadsheets — Windows sends `.csv` as
 * `application/vnd.ms-excel` and sometimes `application/octet-stream` — so an
 * exact MIME match refuses a perfectly ordinary "Save as CSV". The declared
 * type is client-controlled and buys no security; the extension picks the
 * parser, and the parser refuses a file that is not a spreadsheet.
 */
export const BULK_UPLOAD_ALLOWED_EXTENSIONS = ['.csv', '.xlsx'] as const;

/**
 * Why one row was refused, or what a caller should look at before applying.
 *
 * `row` is the file's own line number with the header as line 1, so it matches
 * what the user sees in Excel. Machine-readable `code` plus human `message`:
 * the code is what a client groups by, the message is what a person reads.
 *
 * `message` can quote the file, so it arrives cleaned and bounded: at most
 * `BULK_UPLOAD_MESSAGE_MAX_LENGTH` code points of text, plus `…` where it was
 * cut. The API's caller-text rule has already dropped the characters that
 * disguise text — control characters, the bidi embeddings, overrides and
 * isolates, and the zero-width ones — and may drop more of them over time. It
 * is not a full sanitiser, so render the message as text.
 */
export interface BulkUploadRowIssue {
  row: number;
  column: BulkUploadColumn | null;
  code: BulkUploadIssueCode;
  message: string;
  /**
   * The file rows of the refrigerant record this issue refuses, when it was
   * built from several equipment lines (LP4-02 PR4): none of them was
   * imported. `row` is the line at fault, or the first.
   */
  lineRows?: number[];
  /** The record API's params for a code that carries them, so the screen
   *  words the row in its reader's language — `single_entry_period_conflict`
   *  (`side`, `category`, `year`, `period`). */
  params?: ApiErrorParams;
}

/**
 * Why a row was REFUSED. Split from the warnings deliberately: a report's two
 * lists are different kinds of thing — these stop a row, those do not — and one
 * union let `errors[]` legally carry `formula_lead`.
 */
export const BULK_UPLOAD_ERROR_CODES = [
  /** The row failed DTO validation (type, range, vocabulary, length). */
  'invalid',
  /**
   * LP4-04 (D15): the activity value has a comma. A file's numbers are
   * dot-decimal in every language (`1234.5`); `1,5` or `1.234,5` is refused
   * rather than guessed, because a wrong guess misstates the figure a
   * thousandfold.
   */
  'wrong_decimal_separator',
  /** LP4-04: the activity value is above `ACTIVITY_VALUE_MAX` — the same
   *  refusal as the record API's `activity_value_too_large`. */
  'activity_value_too_large',
  /** Another row in the SAME file already claims this reporting slot. */
  'duplicate_in_file',
  /** A stored record already claims this reporting slot. */
  'duplicate_existing',
  /** The reporting entity named by the row could not be resolved. */
  'not_found',
  /**
   * No emission factor covers this category, geography and year.
   *
   * Its own code because it is the archetypal bulk-import failure — importing
   * 2019-2020 history for a category whose factor library starts in 2021 —
   * and because it used to be reported as `not_found`, which told the user
   * they had an access problem and sent them hunting for a permissions bug.
   */
  'no_factor',
  /** The reporting period is closed. */
  'period_locked',
  /** A standard user's grant for the row's company does not tick its
   *  category (INC-2.6 §1, §7.3) — the same name as the record API's code. */
  'category_not_granted',
  'category_outside_boundary',
  /** The row names an associate or a sector group, closed to data entry
   *  (inc26-group-tree) — the same name and words as the record API's code.
   *  WP9 turns an associate's rows into "excluded" ones; until then, an error. */
  'entity_closed_to_data_entry',
  /** The other single-entry party already entered this category for the
   *  row's company and period (inc26-central-reporter-onboarding, §4.2) — the
   *  same name as the record API's code; `params` as it carries them. */
  'single_entry_period_conflict',
  /** Anything the server did not anticipate; the row is refused, not applied. */
  'unexpected',
  /** The request's deadline passed before this row began. Nothing was applied
   * for this row; other rows' successful outcomes are retained. */
  'not_processed_deadline',
] as const;

export type BulkUploadErrorCode = (typeof BULK_UPLOAD_ERROR_CODES)[number];

/** Things worth saying about a row that was, or would be, imported anyway. */
export const BULK_UPLOAD_WARNING_CODES = [
  /** The cell would be read as a formula by a spreadsheet. */
  'formula_lead',
  /**
   * Anomalous with no variance reason: it imports, but it cannot then be
   * submitted for review until someone explains it.
   */
  'would_block_submit',
  /**
   * This category cannot be submitted without an evidence file, and the
   * import itself attaches none — the file is added afterwards, one upload
   * for as many of the drafts as it really evidences. Derived from the
   * category alone, no query — and worth saying, because a user importing 500
   * electricity rows would otherwise see no warnings at all and meet the wall
   * later.
   */
  'evidence_required',
] as const;

export type BulkUploadWarningCode = (typeof BULK_UPLOAD_WARNING_CODES)[number];

/** Every code a report can carry — for an exhaustive client-side label map. */
export const BULK_UPLOAD_ISSUE_CODES = [
  ...BULK_UPLOAD_ERROR_CODES,
  ...BULK_UPLOAD_WARNING_CODES,
] as const;

export type BulkUploadIssueCode = BulkUploadErrorCode | BulkUploadWarningCode;

/**
 * A row that would be, or was, written.
 *
 * Carries the row's IDENTITY, not just its outcome: a dry-run preview has to
 * show the user what is about to be imported, and a client that had only
 * `{row, tCo2e}` would have to re-parse the file in the browser to name the
 * entity, period and category — a second implementation of row semantics.
 * `periodValue` is the CANONICAL spelling the server will store, not the one
 * the file wrote, so the preview shows what actually lands. So are
 * `activityValue` and `activityUnit` (LP4-04, D15): a file is read dot-decimal,
 * and the preview shows the number read, so a Turkish `1.234` meant as a
 * thousand is seen as 1.234 before anything is applied.
 *
 * `tCo2e` is `null` when the category is tracked but not calculated (Water).
 * Sum only the non-null values — a client folding with `?? 0` turns "no figure
 * exists" into a reported zero, which is the defect this null exists to avoid.
 */
export interface BulkUploadAcceptedRow {
  row: number;
  /** `null` on a dry run — nothing was written, so there is no id. */
  recordId: string | null;
  subsidiaryId: string;
  locationId: string | null;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
  category: Category;
  /**
   * The fuel or gas the row names — part of its identity since LP3-03 (K1),
   * so a diesel row and a gas oil row of one month preview as two rows. Null
   * for a category that names none (LP4-02).
   */
  activityType: string | null;
  /** The quantity the server read from the cell — a number, never the
   *  cell's text; on an apply, the created record's own value (the write keeps
   *  16 significant digits, so a dry run's 0.30000000000000004 is stored as
   *  0.3). A client formats it by the user's locale and must not round it. */
  activityValue: number;
  /** The unit as the server stores it (its canonical spelling, `kWh` for a
   *  file's `KWH`). */
  activityUnit: string;
  /**
   * The calculation inputs the server read (LP4-02 PR4), as the record stores
   * them; null when the row carries none. Shown before an apply, like the
   * amount (D15). Absent from a server before LP4-02 PR4.
   */
  parameters?: RecordParameters | null;
  /**
   * The file rows a refrigerant record was built from, one per equipment
   * line, in file order; absent for a record of one row. `row` is the first.
   */
  lineRows?: number[];
  /**
   * The company the record reports for (inc26-central-reporter-onboarding §4;
   * owner review of WP8): the row's own company, or a central reporter's main
   * company for a grant company — shown before an apply. Absent from a server
   * before WP8.
   */
  reportedBySubsidiaryId?: string;
  tCo2e: number | null;
  anomalous: boolean;
}

export interface BulkUploadReportDTO {
  /** Absent on legacy servers. PR B emits this on every completed response;
   * deadline_exceeded preserves accepted rows and accounts for every unstarted
   * row in errors as not_processed_deadline. completed does not mean all rows
   * succeeded. Clients must always inspect the per-row outcomes. */
  completion?: import('./bounded-access').BulkOperationCompletion;
  dryRun: boolean;
  /**
   * The upload's own name, cleaned by the rule `BulkUploadRowIssue.message`
   * describes and cut at 255 code points, with nothing marking the cut.
   */
  fileName: string;
  sizeBytes: number;
  /**
   * Records the file describes: its data rows, excluding the header, with a
   * refrigerant record's equipment lines counted once (LP4-02 PR4).
   */
  totalRows: number;
  accepted: BulkUploadAcceptedRow[];
  /**
   * One per refused row, and never more: a row is accepted or it carries a
   * single error, so `accepted.length + errors.length === totalRows` and the
   * row cap bounds this list. Warnings are NOT one per row — a row can carry
   * several — and they are published only for rows that are, or would be,
   * imported.
   */
  errors: BulkUploadRowIssue[];
  warnings: BulkUploadRowIssue[];
  /**
   * The batch an apply created — the handle that survives a page refresh
   * (`GET /import-batches/:id`, `POST /import-batches/:id/submit`). Null on a
   * dry run, which creates none.
   */
  batchId: string | null;
}

// ---------------------------------------------------------------------------
// Import batches (WP8 retrospective, PR6)
// ---------------------------------------------------------------------------

export const IMPORT_BATCH_STATUSES = ['processing', 'completed', 'failed'] as const;
/**
 * `processing` with null counts after its request is long gone is an
 * INTERRUPTED import: the process died mid-loop. The records it did create are
 * still linked to it — the foreign key, not the counts, is what says which.
 */
export type ImportBatchStatus = (typeof IMPORT_BATCH_STATUSES)[number];

/** How many batches `GET /import-batches` returns at most. */
export const IMPORT_BATCH_LIST_MAX = 50;

/**
 * One applied bulk import, as a reader may see it. Visible to masterkey,
 * consultant and executive_viewer across their organisation, and to a
 * data_entry user only for a batch they uploaded while they can still reach
 * every subsidiary it names (the source file holds every row). The storage
 * key is never exposed; `hasSourceFile` says whether a download exists.
 */
export interface ImportBatchDTO {
  id: string;
  fileName: string;
  fileFormat: 'csv' | 'xlsx';
  sizeBytes: number;
  /** Hex SHA-256 of the file as received — proves which bytes were imported. */
  sha256: string;
  status: ImportBatchStatus;
  /**
   * Records the file describes, as `BulkUploadReportDTO.totalRows`: a
   * refrigerant record's equipment lines count once (LP4-02 PR4), so this can
   * be fewer than the source file's data rows.
   */
  totalRows: number;
  /** Null while processing or after an interruption without finalized counts.
   * Cooperative deadlines finalize both counts and status=failed. Unstarted rows
   * are totalRows - acceptedCount - rejectedCount when both counts are known;
   * null counts mean unknown, never zero unstarted rows. */
  acceptedCount: number | null;
  /** Only examined, refused rows; excludes unstarted rows. */
  rejectedCount: number | null;
  subsidiaryIds: string[];
  uploadedBy: string;
  uploadedByName: string | null;
  hasSourceFile: boolean;
  /** Drafts of this batch the caller may send (their own, or any for a masterkey). */
  draftCount: number;
  /**
   * Of those, the ones that can go NOW: no evidence file missing. The batch
   * submit sends exactly these; the rest wait for a file (`draftCount -
   * submittableDraftCount`). Every other gate is still the server's, per record.
   */
  submittableDraftCount: number;
  createdAt: string;
  completedAt: string | null;
}

/** A record a batch produced, as its detail lists it (tenant-filtered for the caller). */
export interface ImportBatchRecordRef {
  id: string;
  status: ActivityRecordStatus;
  subsidiaryId: string;
  locationId: string | null;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
  category: Category;
  createdBy: string;
}

export interface ImportBatchDetailDTO extends ImportBatchDTO {
  records: ImportBatchRecordRef[];
}

// ---------------------------------------------------------------------------
// Bulk submit (WP8) — send many imported drafts for review at once.
// ---------------------------------------------------------------------------

/**
 * The id cap, and the arithmetic behind it.
 *
 * Every id goes through `ActivityRecordsService.submit`: four to seven uncached
 * queries — the scoped load, the period lock, the evidence count (only for an
 * evidence-required category), the anomaly baseline (only for a record with a
 * figure), the status write, the audit row, plus a profile lookup when a
 * rejected record's reviewer is not the caller. Six, typically. At the cap that
 * is ~6,000 round trips in one synchronous request — and unlike the import
 * there is no dry-run-then-apply doubling, so this is the CHEAPER half of the
 * pair that produced the rows.
 *
 * Deliberately the same number as `BULK_UPLOAD_MAX_ROWS`, and deliberately NOT
 * an alias of it. Two budgets that happen to coincide: that one bounds a
 * FILE's rows, this one a JSON array's length. Aliasing would mean raising
 * either one for its own reason silently raises the other — and the pairing
 * (one import of a thousand rows, one submit of a thousand ids) is exactly why
 * both have to be separately stateable.
 *
 * One bound the import does not have: the API installs no body-parser limit,
 * so Express's 100 KB JSON default applies. A thousand UUIDs is ~39 KB of
 * body; two thousand would be ~78 KB. Raising this cap means setting an
 * explicit limit first.
 */
export const BULK_SUBMIT_MAX_IDS = 1000;

/**
 * The statuses a record can be submitted FROM — the lifecycle rule, in the
 * contract rather than in three places.
 *
 * It was already written down twice: a module-local `Set` in the API service,
 * and a hand-written `status === 'draft' || status === 'rejected'` on the Data
 * Entry screen's own submission list. A bulk-submit UI over that list would
 * have made three.
 */
export const SUBMITTABLE_STATUSES = [
  'draft',
  'rejected',
] as const satisfies readonly ActivityRecordStatus[];

/** True when a record is at a point in its life where it can be submitted. */
export function isSubmittable(
  status: string,
): status is (typeof SUBMITTABLE_STATUSES)[number] {
  return (SUBMITTABLE_STATUSES as readonly string[]).includes(status);
}

/**
 * The statuses a record's inputs can be edited in (BUG-R2-03). The same pair
 * as `SUBMITTABLE_STATUSES` today, but a separate list: one is "may change",
 * the other "may enter review", and a future status could sit in one only.
 * The database's `activity_records_snapshot_immutable` trigger freezes the
 * inputs in every other status.
 */
export const EDITABLE_RECORD_STATUSES = [
  'draft',
  'rejected',
] as const satisfies readonly ActivityRecordStatus[];

/**
 * The statuses a record can be RECALLED from — back to `draft` by its author
 * (BUG-R2-03, decision 2026-11-10 (fourth)). Only `submitted`: once a reviewer
 * has taken it into review, the reviewer returns it (reject), so nobody
 * approves a figure that changed while they were looking at it.
 *
 * Called "recall", never "withdraw": the screens already say "Withdrawn" for a
 * voided record.
 */
export const RECALLABLE_STATUSES = [
  'submitted',
] as const satisfies readonly ActivityRecordStatus[];

/** True when a record can be recalled to `draft`. */
export function isRecallable(
  status: string,
): status is (typeof RECALLABLE_STATUSES)[number] {
  return (RECALLABLE_STATUSES as readonly string[]).includes(status);
}

/** The part of a record the author-only rules below read. */
export interface RecordAuthorship {
  status: string;
  createdBy: string | null;
}

/**
 * Whether `user` may edit `record`'s inputs (BUG-R2-03, decision 2026-11-10
 * (fourth), 5): an author role, the record's own author — `masterkey`
 * included, never exempt — and an editable status. Closes the 2026-10-03
 * segregation-of-duties gap where a masterkey could edit a colleague's
 * draft and later approve it. The API enforces it; Data Entry mirrors it to
 * decide where Edit is offered. A locked period is a separate refusal.
 */
export function mayEditRecord(
  user: { id: string; role: string } | null | undefined,
  record: RecordAuthorship,
): boolean {
  return (
    !!user &&
    mayAuthorRecords(user) &&
    record.createdBy === user.id &&
    (EDITABLE_RECORD_STATUSES as readonly string[]).includes(record.status)
  );
}

/** Whether `user` may recall `record` to `draft`: its author, while submitted. */
export function mayRecallRecord(
  user: { id: string; role: string } | null | undefined,
  record: RecordAuthorship,
): boolean {
  return (
    !!user &&
    mayAuthorRecords(user) &&
    record.createdBy === user.id &&
    isRecallable(record.status)
  );
}

/**
 * Whether `user` is offered "Copy to new draft" on `record` (D04's re-entry,
 * BUG-R2-03): a voided record, to its author or a masterkey. The copy is an
 * ordinary create, so the create's own rules still decide whether it saves.
 */
export function mayCopyVoidedRecord(
  user: { id: string; role: string } | null | undefined,
  record: RecordAuthorship,
): boolean {
  return (
    !!user &&
    mayAuthorRecords(user) &&
    record.status === 'voided' &&
    (record.createdBy === user.id || can(user.role, 'record.copy_any_voided'))
  );
}

/**
 * What a BULK submit will accept, which is narrower than what `submit` will.
 *
 * `rejected` is deliberately excluded. Resubmitting reverses a reviewer's
 * decision — the single-record path treats that as serious enough to carry an
 * author gate — and a route that would flip a thousand of them at once is a
 * mass reviewer-decision-reversal endpoint, which is not what "the other half
 * of an import" means. Those go back one at a time, where someone reads the
 * reviewer's note before overturning it.
 */
export const BULK_SUBMITTABLE_STATUSES = [
  'draft',
] as const satisfies readonly ActivityRecordStatus[];

/**
 * True when a record is at a point in its life where a BULK submit accepts it.
 *
 * The predicate rather than the array, because two gates have to agree — the
 * server's `preflight` and the checkbox the client offers — and the one thing
 * that must never happen is the client offering a selection the server refuses
 * as `not_submittable`. `isSubmittable` is the trap: it admits `rejected`,
 * which this path excludes on purpose.
 *
 * Deliberately NOT called `isBulkSubmittable`. That name shares a prefix with
 * the wider predicate, so an editor offers `isSubmittable` first and the
 * narrower one never surfaces — the completion list would quietly hand every
 * caller the trap. This name reads as a statement about the ROUTE, which is
 * what it is: `preflight`'s rule, not the lifecycle's.
 *
 * The return is a type guard so that code after an early `continue` on a
 * refusal has `status` narrowed to `'draft'` — a future branch that tries to
 * handle `rejected` there fails to compile instead of shipping.
 */
export function acceptsBulkSubmit(
  status: string,
): status is (typeof BULK_SUBMITTABLE_STATUSES)[number] {
  return (BULK_SUBMITTABLE_STATUSES as readonly string[]).includes(status);
}

/**
 * Every way a bulk submit can refuse ONE record — one code per precondition in
 * `ActivityRecordsService.submit`, in the order that method checks them.
 *
 * There is no warning half, unlike the import's codes. The import needed one
 * because a row could be written and still be unusable; a submit either moves
 * the record or does not.
 *
 * The ROLE gate is absent on purpose: a role cannot change mid-batch, so it is
 * one 403 for the whole request rather than N identical issues.
 */
export const BULK_SUBMIT_ISSUE_CODES = [
  /**
   * No such record, or its subsidiary is not yours. One code for both,
   * deliberately: the API never discloses which, or it becomes an existence
   * oracle for another tenant's ids.
   */
  'not_found',
  /**
   * Not a `draft`. The commonest bulk failure by far — a second click after a
   * partial success hits this on every id that worked the first time — and it
   * also covers a `rejected` record, which this route deliberately refuses
   * (see `BULK_SUBMITTABLE_STATUSES`).
   */
  'not_submittable',
  /**
   * Someone else wrote it.
   *
   * The same rule as the single-record path since decision D02 (2026-09-29):
   * only a record's author submits it, `masterkey` included. Before that the
   * single-record path gated only a RESUBMISSION; at a thousand ids in one
   * call that was a way to sweep a colleague's half-finished month into
   * review, where they can no longer edit it and only a reviewer can send it
   * back.
   */
  'not_author',
  /** The reporting period is closed. */
  'period_locked',
  /**
   * A standard user's grant for the record's company no longer ticks its
   * category (INC-2.6 §1, §7.3) — the single-record submit's
   * `category_not_granted`. The draft stays the author's to recall or delete.
   */
  'category_not_granted',
  'category_outside_boundary',
  /**
   * The category requires an evidence file and this record has none.
   *
   * The import reports `evidence_required` as a WARNING on these same rows;
   * here it is the refusal that warning was about. The bulk submit cannot
   * clear it: a file is attached by a person who picks the records it
   * evidences. One file may back several records of one subsidiary (WP8
   * decision 3a, which replaced "one file, one record"); the ISO 14064-1
   * control is now that every file shows each record it backs, so the
   * reviewer judges whether one invoice can honestly cover all of them.
   */
  'evidence_required',
  /**
   * The figure is out of date or was rewritten, or could not be recomputed
   * (K11, `calculation_stale`): the author saves the draft again, which
   * recalculates it or names the refusal. Checked before the anomaly gate,
   * which reads the figure.
   */
  'calculation_stale',
  /**
   * Türkiye gas inputs that can be read in two ways (specification v3.1): the
   * author checks the invoice, chooses the unit and saves the draft again.
   */
  'gas_input_confirmation_required',
  /**
   * Anomalous against the baseline as recomputed NOW, with no variance reason.
   * The import's `would_block_submit` warning, arrived at.
   */
  'variance_reason_required',
  /**
   * The record belongs to a fuel batch (inc28-fuel-bulk D9): its batch is
   * submitted as a whole, from the batch, never record by record.
   */
  'record_in_batch',
  /** Anything the server did not anticipate. The record was NOT submitted. */
  'unexpected',
  /** No operation started for this id before the deadline; no existence or
   * access check is implied. The id is the normalized request UUID. */
  'not_processed_deadline',
] as const;

export type BulkSubmitIssueCode = (typeof BULK_SUBMIT_ISSUE_CODES)[number];

/**
 * Why one record was not submitted.
 *
 * Keyed by `recordId`, not by a row number: there is no file here, and
 * `BulkUploadRowIssue.row` is the spreadsheet line the user sees in Excel. A
 * synthetic index would be a number the client sorts by and the user cannot
 * find anywhere.
 */
export interface BulkSubmitIssue {
  /**
   * The spelling the DATABASE holds, which is not always the one the caller
   * sent: the route's id check is case-insensitive, so `A0EE…` is a valid
   * request and is reported back as `a0ee…`. Echoing the stored id is what
   * lets this entry be joined to the record and to its `audit_log` rows —
   * the accepted rows above already carry it, and a report whose two halves
   * disagreed about an id would be unjoinable. A client matching an entry
   * back to what it sent must compare case-insensitively. For
   * not_processed_deadline no lookup took place: use the normalized request
   * UUID instead, making no claim that a stored record exists.
   */
  recordId: string;
  code: BulkSubmitIssueCode;
  /** The server's own sentence, already written for the person reading it. */
  message: string;
}

/** A record that moved to `submitted`. */
export interface BulkSubmitAcceptedRecord {
  recordId: string;
  subsidiaryId: string;
  locationId: string | null;
  reportingYear: number;
  reportingPeriod: ReportingPeriod;
  periodValue: string;
  category: Category;
  /**
   * `null` when the category is tracked but not calculated (Water). Sum only
   * the non-null values — folding with `?? 0` turns "no figure exists" into a
   * reported zero, the same rule as `BulkUploadAcceptedRow.tCo2e`.
   */
  tCo2e: number | null;
  /**
   * The verdict as RE-DERIVED at submit, which can differ from the one the
   * import stamped: `submit` recomputes against the baseline as it stands now.
   *
   * And within one batch it is ORDER-DEPENDENT, which the import is not.
   * `BASELINE_STATUSES` excludes `draft`, so imported rows cannot shift each
   * other's verdict — but `submitted` is in `COUNTED_STATUSES`, so record N+1's
   * baseline can include record N, submitted moments earlier in this same loop.
   * Submitting twelve months January-first is not the same as December-first.
   */
  anomalous: boolean;
}

/**
 * The outcome of one bulk submit.
 *
 * No transaction spans the batch — `ActivityRecordsService` opens none — so a
 * failure part-way leaves the earlier records submitted. `submitted` lists them
 * individually for the same reason the import's `accepted` does: a partial
 * application the caller cannot enumerate is a data-integrity incident.
 */
export interface BulkSubmitReportDTO {
  /** Absent on legacy servers; PR B emits a value on every response. A
   * deadline accounts for unstarted ids in failed as not_processed_deadline,
   * preserving submitted and requested = submitted.length + failed.length. */
  completion?: import('./bounded-access').BulkOperationCompletion;
  /** Ids the caller asked for, after de-duplication. */
  requested: number;
  submitted: BulkSubmitAcceptedRecord[];
  failed: BulkSubmitIssue[];
}

export * from './bounded-access';

export * from './report-dataset';

export * from './inventory-boundary';

export * from './report-consistency';

export * from './record-references';

export * from './group-tree';

export * from './central-reporting';

export * from './fuel';

export * from './company-names';

export * from './bulk-reading';

export * from './bulk-fields';

export * from './mobile-combustion-bulk';

export * from './bulk-upload';
// phase3-round2-foundation: organisation memberships, review assignments, the
// current boundary declaration and year closure, the company tree.
export * from './organisations';
export * from './review-assignment';
export * from './boundary-declaration';
export * from './company-tree';
export { CATEGORY_PRESENTATION, projectCategoryPresentation, categoryDescriptionLeaves } from './category-presentation';

export function otherFuelDescriptionOptions(geographyCode: string | null): readonly ActivityTypeSpec[] {
  return offeredActivityTypes('Fuel', geographyCode);
}
export type * from './organisation-lifecycle';
export * from './dashboard-completeness';
export * from './dashboard-administration';
