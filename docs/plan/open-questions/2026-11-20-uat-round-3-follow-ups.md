# Open questions — UAT round 3 follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1809–1873 at tag planning-file-final; only relative link targets were recomputed. -->

**UAT round 3 follow-ups (2026-11-20, `uat3-decisions`):**

- **`ng-kwh-engine` review notes (filed per the pre-pilot rule):**
  - **A net figure moved off TR through the API** (`security-rls`): a PATCH that drops `cvBasis` and moves a net kWh record to a UK site prices the net figure as gross, about 10% low. Only Data Entry clears it. The server could refuse that move unless the value is entered again.
  - **The ratio has no plausibility band:** it must only lie strictly between 0 and 1, and a sealed release with a wrong `reference_ncv` would misprice gross bills. A loader rule on the pair (for example 0.85–0.95) would catch it.
  - **An edition carrying the TR net gas factor must also carry `reference_ncv` and `reference_gcv`:** without them, gross bills refuse with 409. Add this to the factor-release checklist (`factor-release-import` skill).
  - **The CHECK migration's DROP/ADD window:** the same pattern as `20261106120000`, harmless at current sizes.
  - **"Typed natural gas inputs are bounded" wording:** on a kWh or MWh record, `parameters_not_applicable` answers before a range code. The requirement could say "on a record in Sm³ or m³".
  - **`cvBasis` on therms or GJ** answers 422 `calorific_basis_mismatch`, not `parameters_not_applicable`. It fails closed; the spec does not cover the case.
  - **Bulk row messages are English in the Turkish UI:** the panel prints each row issue's server sentence (`bulk-upload-panel.tsx`, `IssueItem`), the new `cvBasis` refusals as every other. A localised row message needs a code or a selector per cell issue (owner's branch review, 2026-11-21).
  - **The API's inherited quantity outside natural gas bills:** a PATCH changing only the unit or category of any other record (kWh → MWh electricity, litres → gallons) keeps the stored number. The re-entry rule covers natural gas bills in kWh/MWh only, because widening it broke callers that re-file by category alone (`ng-kwh-engine` third review). Data Entry clears the figure on any unit or category change.
  - **The re-entry rule's scope:**
    - it guards only a stored NET bill; a gross bill switched to net by the API, or a non-TR kWh record moved to TR with `cvBasis: 'net'`, keeps its figure, because the caller states the basis;
    - Data Entry's net check needs the site in the loaded location list; a missing site falls back to the subsidiary's geography (narrow; security-rls note).
  - **Local e2e and the rate limiter:** UI flows against the local API answer 429 at the default `RATE_*_PER_MINUTE`. Run e2e with CI's overrides (`.github/workflows/e2e.yml`).

- **`self-gen-model` review notes (filed per the pre-pilot rule):**
  - **Main specs over strict validation's length limit** (found at the archive): `activity-data-entry` (two requirements), `emission-calculation` (three) and `emission-factor-library` hold requirement texts over 500 characters from earlier changes, so `openspec validate --specs --strict` fails on warnings only. Splitting them is a spec-editing change of its own.
  - **`seenUpdatedAt` accepts ISO forms that are not instants** (`architect`): week and ordinal dates parse to NaN and a zone-less time is read in the server's zone; each ends as 409, never a wrong write. The `seenSubmittedAt` DTOs share the gap; an RFC 3339 `Matches` would make them 400.
  - **The shared type does not make the web name the version** (`architect`): optional on both the type and the DTO, so the compiler does not enforce "every edit names its version"; Data Entry is the only web caller today.
  - **Editable statuses repeated in the page** (`architect`): `reloadAfterLostRace` and `loadRecord` name `draft`/`rejected` instead of `EDITABLE_RECORD_STATUSES`.
  - **Delete and status transitions name no version** (`security-rls`): a draft holding a block can be deleted unseen by its author or a super_admin (audited); transitions never write parameters.
  - **One avoidable 409 after a failed list refresh** (`qa-auditor`): a row left with its old `updatedAt` opens an old version; `reloadAfterLostRace` recovers, but typed changes go. It does not re-check `periodLocked`, so a draft locked meanwhile reopens and then answers `period_locked`.
  - **K11 sees the block's numbers, not its words** (`security-rls`): a direct owner-level write changing the topology or the source of a draft or submitted record between save and submit is not flagged stale; both stay bounded by the CHECK and neither changes the figure. Approved records are frozen by the trigger.
  - **`recordParameterShape` is not exhaustive** (`architect`): bare category strings in a switch; `satisfies Category` on each case would let the typecheck catch a rename.
  - **Readers still naming categories or keys** (`architect`): `linesFromRecord` reads `equipment` without the category (harmless: used only in refrigerant mode); the engine's `trRule` names its categories, as design §4 intends.
  - **No test ties the CHECK's source list to `SELF_GENERATION_SOURCES`** (`architect`); `wind` is never written in `record-write-guards`. A loop over the constant would close it.
  - **`IsValidRecordParameters` sets its code by hand** rather than `codedConstraint`, whose type admits domain codes only (`architect`).
  - **An own `__proto__` key is invisible to the parameter DTOs** (`qa-auditor`; predates this change): `plainToInstance` drops it before `forbidNonWhitelisted`. On Electricity the engine and the CHECK refuse it; for Natural Gas the CHECK's key subtraction does.

- **`self-gen-form` review notes (filed per the pre-pilot rule):**
  - **A negative generation or export says "could not be read"** (`qa-auditor`): the fields refuse a negative number themselves (their note under the field says so), so the section's `generated_negative` and `exported_negative` sentences are never reached; they stay as a guard in the view model.
  - **Untested end to end** (`qa-auditor`): a submit despite a balance warning (the save is tested; the warning is display only); the quantity-cleared toast in the category detour.
  - **Open mode, a move to another period** (`qa-auditor`): the new record keeps the section as typed, visibly, as every field does.
  - **`CEILING_UNIT_MULTIPLIERS` has a second use** (`architect`): the energy balance reads it; its comment names only the ceiling. An Electricity unit missing from it would make the balance check nothing, silently.
  - **One more query per single-record answer with a fuel source** (`architect`, `security-rls`): `actorsFor` and `fuelRecordsFor` are awaited in turn in create, update and transitions; bulk ingest pays it per fuel-sourced row. None otherwise.
  - **The accessible-set bound in the fuel lookup is redundant today** (`security-rls`): every caller passes records read in scope; it guards future callers, as its comment says.

- **`self-gen-form` open questions (from its design):**
  - **Does a UK `gas_oil` (red diesel) Fuel record satisfy `diesel_generator`?** D5 names diesel, so the fuel-record notice matches Fuel of type `diesel` only. The UK is outside the pilot; if the owner says yes, `SELF_GENERATION_FUEL_RECORDS` gains a second accepted type and no other spec changes.
  - **Should Data Entry show the missing-fuel-record state after a save?** The save's answer carries `generationFuelRecord`; D5 asked only for the reminder on Data Entry and the notice on the review sheet.

- **`uat4-quick-fixes` review notes (filed per the pre-pilot rule):**
  - **The form says "upper calorific value", other screens say "gross":** the basis choice follows the v4 report's wording; the review sheet, the bulk dry run and the `basisReset` notice still say gross / brüt. One vocabulary is a wording decision for the owner's term review.
  - **The derived-net line is not announced** to a screen reader when the basis changes (the help line is tied to the group since this change).
  - **Not measured on hosted QA:** that no TR natural gas record in kWh or MWh is stored without a basis. The API has refused one since `ng-kwh-engine`; a record under a site re-classified to TR opens with gross selected and saves as gross.
  - **The light and dark icon PNGs are the same file** (`icon-light-32x32.png`, `icon-dark-32x32.png`); `favicon.ico` is built from it.
  - **Additional context's number and select fields are still not tied to their labels** (composed controls); the text, date and note fields are.
  - **Invoice number and supplier accept any text:** trimmed and bounded, but format and bidi characters are not dropped as they are for a file name (`sanitiseCallerText`). Same as the other free-text context fields.
- **`ng-kwh-form` review notes (filed per the pre-pilot rule):**
  - **Data Entry at 375 px:** the app shell's sidebar offset squeezes the page into a narrow column even with the sidebar collapsed, so the phone-width check could not be made. It predates this change, and mobile targets are an open item.
  - **New after an opened bill keeps its unit:** New has always carried the last category and unit; after an opened kWh bill it offers kWh, with gross selected since `uat4-quick-fixes` (it held the save on an empty choice before).
  - **Untested end to end:** a voided UK kWh record copied to a TR subsidiary (kWh kept, basis asked; covered by the unit and copy rules' specs). The endpoint's 400 for an unknown unit is tested at the DTO and was checked live, not by an HTTP spec.
  - **One-render staleness:** after a year or geography change, the derived-net line can show the previous release's ratio for one render, until the read reloads. Display only.
  - **`unit` is ignored for Refrigerants** on `GET /factors/parameters`, which still looks up by kg.
  - **The release-vs-conversion distinction is unit-tested only:** on the TR package the net factor and the Sm³ conversion share one release, so the int assertion cannot tell them apart (`qa-auditor`).
  - **BUG-04's "kWh (doğal gaz)" label:** the gas list says `kWh`, kept apart from Electricity's by the category filter. Whether to label it "kWh (natural gas)" is the owner's copy call.
- **Report copy still counts (`uat3-ui-polish`, filed per the pre-pilot rule):** the issued report's withdrawn note (`apps/api/src/reports/i18n/tr.json` `withdrawnNote`, "…sayılmazlar"; en `restatementListed`, "counts towards no figure") keeps the counting phrasing. The widened `record-lifecycle` wording requirement names the dashboard, Emissions, the void dialog and bulk upload, not reports. Changing it means a report renderer version bump.
- **`bulk-upload-panel` is order-dependent locally:** "a non-evidence import offers the submit button, and it moves the records" times out waiting for `bulk-upload-input` when the whole file runs against `pnpm dev`, on `main` (`a9fbd00d`) as on `feat/uat3-ui-polish`. It passes alone on both. Not yet seen in CI, whose nightly ran red for another reason until #335.
- **Local `test:int` and the rate limiter (`calc-refusal-422`):** against the local stack, `tenant-isolation`, `reporting-context-reconciliation` and `report-issuance` fail 255 cases with 429 `rate_limited`, the same 255 on `main`'s API. CI's `api-integration` job is green (#335), so the cause is local: a limiter budget the long HTTP suites exhaust. Find it before relying on local integration runs.
- **v2.5 sign-off:** v2.4 was signed by the CEO (`super_admin`) and the COO (`consultant`); v2.5 carries no approver. The owner moved it into the pilot (D1); the signatories' names are recorded when given, never assumed.
- **External review list (`data-factors` review of `uat3-decisions`):** (a) 8,250 / 9,155 as the net/gross ratio (D2). The signed package gives both values but never pairs them, and `reference_gcv` states no Sm³ reference conditions. (b) How a billed GCV should enter, asked as **one question** for v2.5's kWh formula (D3) and the sealed Sm³ rule `8,250 × 9,155 / GCV_bill`. The same test indicts both: the Sm³ rule gives NCV 9,325 at GCV 8,100, which is above gross. A sourced per-bill ratio, or a corrected Sm³ rule, arrives as a release parameter or an erratum edition.
- **CI runners on 26.04 (#335):** the supabase-stack jobs are pinned to `ubuntu-24.04`, because the reviewed database image's digest check fails on `ubuntu-26.04`. Before 24.04 is retired, either re-qualify `infra/scripts/ci_database_image.py` for 26.04's Docker image store, or keep a pinned runner. Do not weaken the check.
- **v2.5 cites a "Scope 2 Dual" schema** with `greenElectricityShare` and `selfGenerationKwh`; neither exists in the code. LP7-09 designs the market-based fields from scratch.

