# Calculation Logic: TonyAI Enterprise

## 1. Purpose
This document defines the TonyAI calculation engine. It covers input normalisation, factor application, emissions calculations, and anomaly detection.

Authoritative figures come only from sealed releases whose status is `authoritative` (§5.1), today the TR releases of IPCC and ETKB. The placeholder values of §2.1 and §3 are for local development and CI only, and values on the external reviewer's list stay provisional.

---

## 2. Unit Conversion and Normalisation

Before an emission factor is applied, the activity value is normalised to the unit the factor is quoted per. Since LP3-03 this happens in **two steps, and only the first is code** (`normalize(value, unit, category, conversion)` in `apps/api/src/calculations/normalization.ts`):

1. **Definitional** — within a unit family, to that family's base unit (`DIMENSION_BASE_UNIT` in `@tonyai/shared-types`). These are exact by definition and need no source.
2. **Sourced** — between families (metered m³ of natural gas → kWh). That depends on the fuel, the country, the year and the calorific basis, so it is a `unit_conversions` row of a factor release, chosen by `resolveFactorPath` for the record's category, activity type, geography and year — never a code constant, and never borrowed from another country or year.

Every factor is quoted per **one base unit** of its family: kWh (energy), litres (liquid fuel), cubic metres (metered volume), standard cubic metres, kilometres, passenger-kilometres, kg (mass).

### 2.1 Natural Gas (base units `kWh` and `cubic_metres`)
The [v3.1 gas decision](../decisions/log/2026-12.md#d-20261230-05) applies to [LP4-10 change 02](../plan/product-package-plan.md#02--natural-gas-normalisation-and-entry). Both rules are in the code. The environment's `natural_gas_v31` capability chooses: off, the former rule (v2.1) prices; on, v3.1. Confirm the capability of the environment before applying either. Preserve sealed releases and historical calculations.

Energy, base unit `kWh`:
- `kwh`: identity
- `therms` → `kwh`: × `105,505,585.257348 / 3,600,000` (= 29.30710701593, exact) — the UK statutory therm (Units of Measurement Regulations 1995, SI 1995/1804, regs 3(3) and 4(d) and the Schedule: 105.505585257348 MJ), the value UK law converts therms of gas supply with. Not the US therm (29.3001 kWh).
- `gj` → `kwh`: × `1000/3.6` (exact)

A fuel's energy quantity carries a **calorific basis**: billed kWh are on gross (higher) calorific value, so a factor applied directly to them must be a gross-CV factor (`directCalorificBasisFor`).

Metered volume, base unit `cubic_metres`: a meter reading stays a volume. It becomes kWh only through a **sourced conversion row** for natural gas in the record's country and year, on the same calorific basis as the factor it reaches; with none loaded the calculation is refused (`no_conversion`), never estimated. A conversion is never borrowed from another country — with one exception, stated next.

> **Placeholder (owner decision K4, 2026-10-04).** The prototype's `11.36` kWh per m³ — carried over from the original demo spec, with **no citation and no stated reference conditions**; its gross calorific basis is a reconstruction (~40.0 MJ/m³ with the UK volume correction 1.02264), not a stated fact — is now a labelled **placeholder** `unit_conversions` row of the seed's demo release, one per seeded geography (UK, TR, EU) for 2026. **It is a UK-shaped number filed under TR and EU too** — the placeholder's one exception to "never borrowed": Türkiye's sourced value, stated at its own reference conditions, will differ. The rows are per geography so that each country's sourced row can replace its own. It is used only where the API runs with `ALLOW_PLACEHOLDER_FACTORS=true` (local development, CI) and refused everywhere else. Each affected snapshot records it in `conversion` (with its release), `conversionFactor` and `conversionBasis`. LP4-02's TR releases carry Türkiye's sourced conversion (below); a TR record never reaches this placeholder, so it prices UK and EU records only, and only locally. UK and EU have no authoritative release ([D-20261105-01](../decisions/log/2026-11.md#d-20261105-01)).

> **Standard and normal cubic metres (`Sm3` / `Nm3`) are different physical quantities from metered cubic metres (and from each other: 15 °C vs 0 °C).** `Sm3` is its own base unit (LP4-02): it stays in Sm³, and only a sourced row of a release can price it or convert it, so with no such row the record is refused (`no_factor`, or `no_conversion` where a factor exists in another unit), never given a number. `Nm3` has no sourced value: it is recognised and refused by name. Re-entering a standard volume as metered m³ would overstate it.

> **Natural gas in Türkiye, the former rule (LP4-02, D5, D11; specification v2.1).** In force where `natural_gas_v31` is off. The rules follow the record's geography, whatever rows a release holds. Sm³ is converted on the net basis: `kWh = Sm³ × NCV × 4.184 / 3,600`, through the release's conversion row, which must equal `reference_ncv × 4.184 / 3,600`. An edited NCV replaces the multiplier. A billed GCV gives an effective NCV of `reference_ncv × reference_gcv / GCV`, as the source document writes it (owner decision 2026-11-05); the two inputs are mutually exclusive. A billed GCV must lie within the release's `billed_gcv_min` and `billed_gcv_max` (8,100 and 10,427 kcal/Sm³ in the TR package, from Annex 1 of BOTAŞ's network operating rules, ŞİD), or the record is refused with `billed_gcv_out_of_range` (400); a release without them answers `parameter_missing`. A typed NCV must lie within that range scaled by the release's `reference_ncv ÷ reference_gcv`, about 7,299–9,396 kcal/Sm³ on the TR releases, or the record is refused with `ncv_out_of_range` (400); only the typed value is checked, because the billed formula can derive less than this floor (Decisions 2026-11-05 (3)). A `volumeCorrectionFactor` must lie within 0.75–30, or the record is refused with `volume_correction_out_of_range` (400). Both are plausibility limits rather than factor values, provisional until the external review (Decisions 2026-11-09 (8)); the volume limit is calculated from pressure and temperature, and it stops wide errors, not a tenfold slip inside the range. The authoritative TR releases are built by `packages/db/factor-releases/tr-2026-11/build.mjs` and pinned to the package's §5 golden values (`tr-factor-package.int.spec.ts`). A metered m³ takes its volume correction factor first and is refused with `no_conversion` without one. A bill in kWh or MWh (UAT round 3, `ng-kwh-engine`; Decisions 2026-11-20, D2–D3) states its calorific basis in the record's `cvBasis`, `net` or `gross`; without it the record is refused with `parameters_required` (400, `params.input = cvBasis`), and an NCV, billed GCV or volume correction factor on it, or a `cvBasis` on an Sm³ or m³ reading, with `parameters_not_applicable` (400). The lookup is direct-only: the year's TR factor on the **net** basis, after MWh → kWh, with no conversion row read (a gross-only library answers `calorific_basis_mismatch`, 422). `net` is priced as entered. `gross` is first multiplied by `reference_ncv ÷ reference_gcv` read from the **factor's own release** (8,250 ÷ 9,155 = 0.901147 in the TR package), echoed as the derived input `grossToNetRatio` with both rows cited; a release without either row, or a ratio not strictly between 0 and 1, answers `parameter_missing` (409). No billed GCV enters an energy bill (D3); the ratio is a derived pairing, not a signed value, and is on the external review list. Golden vectors (TR 2025): 1,000 kWh net 202.16 kg, 1,000 kWh gross 182.17 kg, 1 MWh gross 182.17 kg, 958.83 kWh net 193.83 kg (golden value 5's energy). Therms and GJ are still refused with `calorific_basis_mismatch`. So the placeholder paths above do not price TR natural gas.

> **Natural gas in Türkiye under specification v3.1 (§1 and §2.1; D-20261230-05).** In force where `natural_gas_v31` is on. The chain ends in Sm³ at 9,155 kcal, which the release's conversion row prices at the reference NCV of 8,250 kcal/Sm³. No intermediate value is rounded.
>
> | Entered in | Sm³ (9,155 kcal) | Inputs it takes |
> |---|---|---|
> | m³ (`cubic_metres`) | value × correction factor × billed GCV ÷ `reference_gcv` | `volumeCorrectionFactor` (required, 0.75–30, never assumed), `billedGcvKcalPerSm3`, `meterIndexFirst`, `meterIndexLast` |
> | std m³ (`corrected_cubic_metres`) | value × billed GCV ÷ `reference_gcv` | `billedGcvKcalPerSm3` |
> | Sm³ (`standard_cubic_metres`) | value | none; an `ncvKcalPerSm3` of exactly 8,250 is accepted |
> | gross kWh, MWh | kWh ÷ 10.64 | `cvBasis: gross` |
> | net kWh, MWh | not used: the net kWh is priced as entered | `cvBasis: net` |
>
> - Energy therefore **rises** with the billed GCV; the former rule divided by it. A blank billed GCV means `reference_gcv`. The accepted range stays the release's (`billed_gcv_out_of_range`).
> - **10.64 kWh per Sm³** is the constant Türkiye gas invoices use. It is cited to specification v3.1 §1 and held in code (`GROSS_KWH_PER_SM3`), a waiver of the rule that sourced numbers live in a release, given for this change alone (D-20261230-05 (4)). The next edition that touches the package should carry it.
> - The two reading dates (`readingDateFirst`, `readingDateLast`) are accepted in any of these units. Neither they nor the indexes are priced: the quantity is always the billed one. The last index may be below the first (a replaced or rolled-over meter); the last date may not precede the first.
> - **What the snapshot names.** A billed m³ or any std m³: the billed GCV (`user`, or `default` when blank), the NCV as `default`, the correction factor, `correctedVolumeStdM3` (m³ only) and `normalisedVolumeSm3`. Gross energy: `grossKwhPerSm3`, `normalisedVolumeSm3` and `grossToNetRatio`, with `conversion` null and the constant's source in `conversionBasis`. A blank m³, every Sm³ and net energy keep, field by field, the snapshot the former rule writes.
> - **Three stored shapes can be read in two ways**, and only the invoice says which: Sm³ with a billed GCV, Sm³ with an NCV other than 8,250, and m³ with a typed NCV. They are refused with `gas_input_confirmation_required` (400) wherever they would be priced or committed, until the author chooses the unit and saves. Reading and returning them stays possible.
> - Synthetic examples (TR 2026): 1,000 m³ × 1.2 at 9,400 kcal gives 1,232.113599 Sm³ and 2.388248 t, as do 1,200 std m³ at 9,400; 12,000 kWh gross gives 1,127.819549 Sm³ and 2.186091 t. Specification v2.1's golden vector GV-3 (a billed GCV on Sm³) holds for the former rule alone.

### 2.2 Liquid fuel (base unit `litres`)
- `litres`: identity
- `uk_gallons` → `litres`: × `4.54609` (exact)
- `us_gallons` → `litres`: × `3.785411784` (exact)

### 2.3 Electricity (base unit `kWh`)
- `mwh` → `kwh`: × `1000` (exact)

> **Self-generation behind the meter (UAT round 3, `self-gen-model`, LP4-07; spec v2.5 §2, Decisions 2026-11-20 D5, D6, D8).** An Electricity record's quantity is the kWh **imported from the grid**. It may carry a self-generation block in its `parameters`: `generationTopology` (`A`, behind the meter; `B` and `C` are refused with `parameters_not_applicable` until LP7-09), `selfGenerationSource` (`solar`, `wind`, `natural_gas_chp` or `diesel_generator`), `selfGeneratedKwh` (0 to 1e300), and optionally `exportedToGridKwh` (0 up to the generation) and `facilityConsumptionKwh` (1e-300 to 1e300, above 0). Every block figure is kWh whatever the record's unit, so a record in MWh does not rescale it. The block is all or nothing: when any field is present, the topology, the source and the generated kWh are required, or the record is refused with `parameters_required` (400) naming the first one missing; a block of nulls is no block. Exports above the generation, a value out of range, an unknown source or key, or another category's key is `record_parameters_invalid` (400). All three refusals come before any factor lookup.
>
> **The block is never priced.** Scope 2 stays the record's value × the year's grid factor, location-based, in any geography: generated kWh is never priced, exported kWh is never subtracted, the source never changes the scope, and the figure is never negative. A site's CHP or generator fuel is its own Scope 1 record (one Natural Gas record per slot, D5). The snapshot (schema 3) echoes `selfGeneratedKwh`, then `exportedToGridKwh` and `facilityConsumptionKwh` when given, as record inputs with origin `user`; the topology and the source stay in the record's parameters, and a record without a block keeps an empty input list, so no earlier record reads as stale. Market-based Scope 2, certificates and avoided emissions are LP7-09.
>
> Golden vectors (TR 2025, `tr-factor-package.int.spec.ts`, each ±0.5%): **GV-SG-1**, 600,000 kWh imported beside 400,000 kWh of solar (facility consumption 1,000,000 kWh) is 260,400 kgCO2e in Scope 2, the same as without the block. **GV-SG-2**, a gas CHP site as two records (as D5 restates it): the Electricity record of 600,000 kWh with source `natural_gas_chp` is 260,400 kgCO2e in Scope 2, and the site's Natural Gas record of 500,000 Sm³ at the default NCV is 969,167 kgCO2e in Scope 1, 1,229,567 kgCO2e together. v2.5 gives GV-SG-2 no generated kWh, which the block requires; the test uses 400,000 kWh, its own value, which is never priced.
>
> **On screen (`self-gen-form`).** Data Entry shows the block for every Electricity record, in any geography, opened by source: with no source the record is a plain grid record; with one, the generated kWh (required), the exported and the facility consumption kWh (optional), and topology `A` is sent for the author, who is told that a plant on its own meter cannot be recorded yet. The section states that the record's quantity is the meter's **import** register, never a netted import − export figure (D8). Nothing is previewed or saved while the block is incomplete or out of the bounds above. A fuel source reminds the author to enter the fuel as its own record: CHP gas in the site's Natural Gas record, a generator's diesel as the site's Fuel record for diesel, for the same year (D5). The review sheet shows the block read-only.
>
> **Energy balance (D6).** When the block states the facility consumption, the expected import is `facilityConsumptionKwh − selfGeneratedKwh + (exportedToGridKwh or 0)`, and the record's quantity is read in kWh (MWh × 1,000). A warning names both figures when they differ by **more than 5% of the expected import** (exactly 5% does not warn), or when the expected import is zero or less and anything is imported (`selfGenerationBalance`, `ENERGY_BALANCE_TOLERANCE` in `@tonyai/shared-types`). Data Entry warns and the review sheet notes it; neither blocks a save, a submit or a review action, and no variance reason is asked for. Without a facility consumption nothing is checked.
>
> **Missing fuel record (D5).** A fuel-sourced record's read carries `generationFuelRecord`: `missing` when no record that is not voided, of the same subsidiary and location (none matching none) and the same reporting year, is Natural Gas (for `natural_gas_chp`) or Fuel of type diesel (for `diesel_generator`). The review sheet then shows a notice. Neither the balance nor the notice is stored, audited or part of the snapshot, and neither changes any figure.

### 2.4 Category specific rules
- Travel stays in `passenger_kilometres` or `kilometres` (identity).
- Mass is quoted per `kg`: `tonnes` → `kg` × `1000` (exact). Refrigerant leakage is entered in kg. A publisher's per-tonne value (DESNZ quotes waste and materials per tonne) must be loaded per kg (§5.1) by exact decimal division, keeping the published value and unit in the row's methodology — never by floating-point arithmetic (0.20705/1000 is 0.00020705000000000002 in binary floating point).
- Refrigerants in Türkiye use the capacity method (LP4-02, D7, D11; specification v2.1 §2.5 A): `kgCO2e = Σ (released mass per line) × GWP`, where a line's released mass is `capacityKg × leak rate + refillKg`. The refill is released whole and is never multiplied by the leak rate; a line with no refill is priced on its estimate alone, and a line of 0 kg capacity with a refill on its refill. Enter one line per equipment type on an annual record whose `kg` quantity is the sum of the capacities. The rates are yearly, so another period is refused (`reporting_period_not_annual`), and so is a quantity that is not the sum (`equipment_sum_mismatch`) or a record with no lines (`parameters_required`). `normalizedValue` is the priced mass. Elsewhere a refrigerant's `kg` is priced per kg as entered, and parameters are refused (`parameters_not_applicable`).
  - BUG-17 (FM200 / HFC-227ea): 50 kg installed with 35 kg refilled gives **129.60 tCO₂e** (50 × 0.02 + 35 = 36 kg). From 24 to 29 November 2026 a refill replaced the estimate and the vector read 126.00 t; specification v2.1 (§2.5 A, GV-9) restored the sum. A snapshot written then marks its line `pricedBy: 'refill'`, keeps its figure and is read as the refill alone; no new calculation writes the marker. Golden value 9 (GV-8), 40 kg installed at 2% without a refill, gives **2,880.00 kgCO₂e**.
  - Gases (specification v2.1 §2.5 D, through the TR package erratum `TONYAI-EF-TR-2026.11-AR6-V2.1`, IPCC ordinal 4, `packages/db/factor-releases/tr-2026-11-v2-1/`): R-32 771, R-134a 1,530, R-22 1,960, **R-410A 2,255.5**, FM200 (HFC-227ea) 3,600, R-404A 4,728, **SF6 24,300**, and the added R-1234yf 1.0 (the document writes `R-134yf`), R-600a 3.0 and R-123 77.0. The sealed package's 2,256 and 25,200 price nothing new once the erratum is loaded; committed snapshots keep citing them.
- Marine gas oil (MGO) in Türkiye is Mobile Combustion type `marine_gas_oil`, entered in `kg` or `tonnes` and priced per kg (UAT round 2, BUG-R2-11). The factor is `NCV × (CO2 + CH4 × 27 + N2O × 273)`, with NCV 43.0 TJ/Gg (IPCC 2006 Vol. 2 Ch. 1 Table 1.2, Gas/Diesel Oil), CO2 74,100 kg/TJ (Ch. 3 Table 3.5.2, Gas/Diesel Oil) and CH4 7 and N2O 2 kg/TJ (Ch. 3 Table 3.5.3, Ocean-going Ships). That gives 3.217905 kgCO2e/kg. It is loaded as a supplementary IPCC edition (`TONYAI-EF-TR-MGO-2026.11-AR6`, ordinal 2, `packages/db/factor-releases/tr-mgo-2026-11/`), not as part of the TR package, for 2024–2026. Two choices are ours, not IPCC's. First, MGO is mapped to the Gas/Diesel Oil row, since IPCC never names it. Second, the CH4 and N2O defaults are IPCC's Tier 1 values for every water-borne fuel, derived for diesel engines burning heavy fuel oil. No density is held, so MGO in litres has no factor (`no_factor`). It covers vessels the organisation owns or operates (Scope 1), a bareboat or demise charter it operates included. Vessels chartered but not operated (voyage or time charter) and third-party shipping are Scope 3, outside the pilot.
- Fire suppression is its own Scope 1 category, `Fire Suppression` (UAT round 4, BUG-12; Decisions 2026-11-24 (fifth)). It is not entered under Refrigerants. In Türkiye it uses the capacity method of Refrigerants unchanged: one gas per annual record, one line per device, each line priced on `capacityKg × leak rate + refillKg`, with the same refusals. Its three devices are the fire extinguisher (default leak rate 4%), the fire suppression system (2%) and the transformer breaker gas (0.01%), always at the default rate. Its gases are CO2 (GWP 1), FM200 (HFC-227ea, 3,600), Novec 1230 (FK-5-1-12, 0.114), SF6 (24,300) and `dry_powder_or_foam`. **Dry powder, foam and water hold no greenhouse gas** (specification v2.1 §2.5 B 3). Their factor row is a zero. It is not a measured factor: it states that the agent holds no greenhouse gas, so a record of it is a calculated record of 0 kgCO2e with its factor, release and lines, never an uncalculated one, and never a CO2 extinguisher. A missing factor is still `no_factor`, never 0. The rows come from the fire suppression erratum `TONYAI-EF-TR-FIRE-2026.11-AR6-V2.1` (IPCC ordinal 5, `packages/db/factor-releases/tr-fire-2026-11-v2-1/`), which supersedes the supplementary edition `TONYAI-EF-TR-FIRE-2026.11-AR6` (ordinal 3), for TR 2024–2026. It repeats the package's three fire device leak rates, so a fire suppression record reads them from the release that priced it. The Data Entry form takes capacity and refill in grams or kilograms per line and always sends kilograms: grams never reach the API, bulk upload or reports. Existing Refrigerants records that hold a fire device or gas stay as they are. The gas values as the specification gives them, whether the 4% and 2% rates apply to CO2 equipment, and the zero are on the external reviewer's list.
  - Vectors: FM200 system 40 kg, no refill: **2,880.00 kgCO₂e** (GV-8, 2.880000 t). FM200 system 50 kg with 35 kg refilled: **129,600.00 kgCO₂e**. CO2 extinguishers 50 kg with 5 kg refilled: **7.00 kgCO₂e** (GV-9, 0.007000 t; 0.002000 t without the refill). CO2 extinguisher 6 kg: **0.24 kgCO₂e** (6 × 0.04 × 1). SF6 breaker 10 kg: **24.30 kgCO₂e** (10 × 0.0001 × 24,300). Novec 1230 system 100 kg: **0.228 kgCO₂e** (100 × 0.02 × 0.114). Dry powder extinguisher 12 kg: **0 kgCO₂e**, calculated.
- Gas-network leakage in Türkiye (specification v2.1 §2.4) is Fugitive Gas, entered in standard m³ at 15 °C and priced as `Sm³ × 273/288 × density × methane share × 29.8` (CH4 only, Scope 1). The temperature ratio is exactly 273/288. The density and the methane share are the record's company's for the record's reporting year, which a `masterkey` sets on the company page (`network_gas_composition.write`; an inactive row prices nothing), and otherwise the release's default parameters `network_gas_density` 0.7409 kg/Sm³ and `network_gas_methane_share` 0.92. The factor stays per Sm³ at the default composition; a company's composition scales the priced volume by `(density × share) ÷ (default density × default share)`, recorded as the conversion, and the snapshot lists both values with origin `company_profile` or `default`. The Data Entry preview and the Emissions drawer show a gas composition row beside the priced volume, and a submit or approve re-reads the company's composition under the record's lock (a figure of values the company no longer holds is refused `calculation_stale`), and the live PDF's factor appendix names the step as the company's gas composition. A standard user sees the values its own records were priced with as their provenance; only a `masterkey` edits them (`network_gas_composition.write`). Neither value is ever a record field: a record sent to the API with one is refused at the door with 400 `record_parameters_invalid` (neither is a record parameter), and a calculation reached with any record parameter on leakage is refused `parameters_not_applicable`. A release with neither parameter, which is the TR package before its erratum, prices leakage by its factor alone. GV-7: 84,783.36 Sm³ at the default is **1,632.467220 tCO₂e**; 100 Sm³ at 0.75 and 0.96 is **2,033.85 kgCO₂e**.
- Water stays in `cubic_metres` and is recorded without a factor (no factor is loaded for it): the reading is kept exactly as entered and no figure is produced.

---

## 3. Regional Emission Factors

The system must retrieve factors based on the `geographyCode` of the selected reporting entity, normally inherited from the selected subsidiary or organisation.

### 3.1 Scope 1: Direct Combustion
Scope 1 fuel factors come from a factor release for the record's country (organisation-specific factors are not supported: factor rows carry no organisation).

#### Demo Factors
- **Natural Gas:** `0.1829 kgCo2e / kwh`
- **Diesel:** `2.6841 kgCo2e / litres`
- **Petrol:** `2.3111 kgCo2e / litres`

### 3.2 Scope 2: Purchased Electricity
Factors represent `kgCo2e per kwh` of electricity consumed.

#### Demo Factors
- **United Kingdom (`UK`)**: `0.2071`
- **Turkey (`TR`)**: `0.4400`
- **European Union Residual Mix Demo (`EU`)**: `0.2310`
- **United Kingdom, prior year (`UK`, 2025)**: `0.2123` — a versioning-demo placeholder, uncited and never verified against any edition: it exists only so the factor library holds a second reporting year to resolve against.

> These are the prototype's **placeholder** values (the seed's `TonyAI prototype` release); the seed loads Natural Gas, Diesel and the electricity values only — Petrol and the §3.3 travel factors are listed for reference and price nothing. The EU residual-mix figure is a market-based quantity; it is resolved as location-based until an authoritative EU release replaces it (owner decision K-a, 2026-10-04); the pilot prices TR only. The Diesel value prices both records written before fuels were typed (`unspecified`) and new `diesel` records (owner decision K-b).

### 3.3 Scope 3: Travel and Logistics
#### Demo Factors
- **Short-haul Flight (`flight_shorthaul`)**: `0.151 kgCo2e / passenger_kilometres`
- **Long-haul Flight (`flight_longhaul`)**: `0.193 kgCo2e / passenger_kilometres`
- **Rail National (`rail_national`)**: `0.035 kgCo2e / passenger_kilometres`

---

## 4. Calculation Algorithm

### 4.1 Core Formula
`kgCo2e = normalizedValue × factorValue`

`tCo2e = kgCo2e / 1000`

### 4.2 Step by Step Execution
1. Identify the activity category and, for a typed category (Fuel, Mobile Combustion, Refrigerants, Fire Suppression), the record's activity type
2. Identify the geography code and the reporting year
3. Find the factor path (`resolveFactorPath`): the CO2e factor of the exact category, activity type, geography and year — of the category's own Scope 2 method — directly, or through one sourced conversion; authoritative releases outrank placeholders; a conflict or a gap is refused with a code, never guessed
4. Normalise the input value: the definitional step, then the chosen conversion (§2)
5. Apply the emissions formula
6. Convert the result to `tCo2e`
7. Store the snapshot (§5) with the result

### 4.3 Example Calculation
**Input:** `5 mwh` purchased electricity  
**Geography:** `TR`  
**Normalization:** `5 mwh = 5000 kwh`  
**Factor:** `0.4400 kgCo2e / kwh` (the seed's placeholder, §3.2; the authoritative ETKB factor for TR 2026 is 0.434)  
**Calculation:** `5000 × 0.4400 = 2200 kgCo2e`  
**Final Output:** `2.20 tCo2e`

---

## 5. Factor Traceability

Each calculation result must store:
- `factorId`
- `factorValue`
- `factorUnit`
- `methodology`
- `geographyCode`
- `normalizedValue`
- `normalizedUnit`
- `conversionApplied`, and `conversionFactor` + `conversionBasis` when something was converted

Every new calculation writes `CalculationResultV3`, schema 3 (LP4-02, D4, D11): the fields above and below, plus `parameters` (each per-record input with its origin, `default`, `user` or `derived`), `parameterRows` (the release parameters read) and `refrigerantTerms` (the capacity method's lines, or null). Schema 2 stays frozen and readable, and a draft or submitted record holding a calculated schema 2 snapshot reads as stale until saved again (§5.2).

Since LP3-03 the snapshot (`CalculationResultV2`, schema 2) also stores where every number came from: the factor's release (publisher, edition, ordinal, status, source URL, licence, GWP set), the activity type, gas and gas coverage, calorific basis, Scope 2 method, data year and year policy, and the sourced conversion with its own release. A figure is authoritative only when every link is (`isAuthoritativeSnapshot`); reports and screens ask that, never the factor's status alone.

This information must be viewable in the Emissions History detail panel.

### 5.1 How a release reaches the engine (LP4-02)

A factor release is loaded, whole, by the factor-release loader (`pnpm --filter @tonyai/api factor-release`), which connects as its own database role, `tonyai_factor_loader` — the library's one writer besides the database owner (whose writes are the local placeholder seed and test fixtures); the API and the service role only read it. The loader checks the release file against the import contract (`validateFactorReleaseImport`: a registered publisher, an authoritative release's source, licence and review) and loads the release, its factors and conversions and its **seal** in one transaction. The engine prices from sealed releases only; a sealed release takes no row, and a seal is never undone — so what a snapshot cites is exactly what was loaded, and reviewed before the load. A correction is an **erratum**: a new edition with the next ordinal, which outranks what it corrects, loaded with `--supersedes`, which withdraws the old edition in the same transaction. A withdrawn release never prices a new record; a committed snapshot keeps citing it (history is immutable).

A release's calculation parameters are read by that release's id (`readReleaseParameters`): calorific values from the conversion's release, leak rates from the factor's. A sealed release's rows cannot change, so this needs no shared snapshot with the lookup. A release a TR rule reads that lacks the parameter is answered with `parameter_missing` (409), a library defect.

The engine selects a release's factor and conversion through **one lookup** (`lookupFactorPath`, LP3-04 PR B), reading both in one consistent snapshot of the library — an erratum committed between two reads can never price the old factor with the new conversion. A report capture will read the library through the same lookup, inside its own consistent snapshot, so what it says about factor coverage describes one library state; the figures a report holds are still each record's immutable snapshot, never recalculated. *(In force since LP3-04 PR B.)*

### 5.2 A draft's figure is recomputed before it is committed (K11)

The record's `parameters` and period are among the inputs recomputed from. They are compared by value, with `{}` and an all-null object counting as none.

A draft stores the figure the engine computed when it was saved. Only the API (and the database owner) may change a draft's figure, the inputs it was computed from or its author, or delete a draft; the database refuses any other writer (since LP4-02 PR B1). Since LP4-02 (29) those two alone insert a record at all (a restore aside), and since (27) they alone update the geography of the subsidiary or site a draft is priced for. A session holding the API's own database credential is the API to the database: it could insert a draft whose inputs are forged and carry the engine's honest figure for them — which the recompute below cannot see — and move its status itself; that rests on the credential's custody alone. The record's scope, its period's spelling and an activity value within 0…10¹² are the database's to hold for every writer (CHECKs, since (33)). Submit and approve recompute the figure from the record's stored inputs with the current library and refuse a mismatch — a factor, a conversion or an input that changed since the draft was saved, including a release loaded or withdrawn in between — with `calculation_stale`: the author saves the draft again (an audited update showing the old and new figure), and a reviewer returns a submitted record first. *(In force since LP4-02 PR B2.)*

---

## 6. Global Warming Potential Logic

**One GWP set per inventory year (decision D09):** the set the year's chosen factor sources declare — IPCC AR4, AR5 or AR6 — verified by `data-factors` and recorded on each release as its `gwpSet` (`GWP_SETS` in `@tonyai/shared-types`). The engine does not convert between sets and holds no GWP table of its own: a `CO2e` factor already carries its source's GWP, and a release states which. `data-factors` refuses a release whose set differs from the year's when it reviews the release — a review step, not yet a check in code (no code compares sets across releases).

### Usage Note
A gas-specific GWP becomes relevant only where a category is calculated per gas — refrigerants, other fugitive and process emissions — and then from the release's declared set, never from a value typed here. The values are cited from the source (for example AR5 and AR6 differ for CH₄ and N₂O), not reproduced in this document.

They are not required for a standard electricity or fuel record, where an aggregated `kgCo2e` factor is already used.

---

## 7. Anomaly Threshold Logic

Use the [baseline and ceiling rules](validation_anomaly_rules.md#41-baseline-calculation) for anomaly detection. In particular, `activityType` separates series within the same category. Keep the comparison key, thresholds and limited-history behaviour in that single definition.

### Trigger Behaviour
When anomaly is detected:
- show UI warning
- require `Reason for Variance` comment before submission
- set `anomalyFlag = true`
- route the record into review logic if configured

---

## 8. Prototype Limitation Note

Placeholder note: the `11.36` multiplier of §2.1 and the demo factors of §3 suit local development, CI and demos only. A figure is authoritative only when every link of its snapshot is (`isAuthoritativeSnapshot`, §5).
