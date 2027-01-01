# TonyAI: API reports and issuance

## Live reports and issued reports (LP4-03)

Decisions 2026-10-24, K1–K13. A live report (the Reports preview, `GET
/reports/{context/,}{meta,pdf,excel,csv}`) is **live and says so**; an issued
report is retained and retrieved, never regenerated.

**The consolidation approach in every live report (`inc26-group-tree`,
D8).** Every live PDF states it beside its coverage, whatever its options, and
every live workbook's Summary sheet has two rows for it ("Consolidation
approach", and "Associates outside Scope 1 and 2" — their names, or "None");
`GET /reports/meta` carries both (`consolidationApproach`,
`excludedAssociates`), read in the preview's own snapshot, so a preview never
pairs fresh figures with an earlier approach, and the preview states them
whether or not the methodology notes are included. A scoped reader (a
`super_admin`, a standard user) is named no associate. The CSV export is the
record ledger alone — its rows and one header, no summary — and carries
neither. A live PDF's methodology note
also states the organisation's stored approach — "Consolidation approach: operational control." or "financial
control." (TR "operasyonel kontrol" / "finansal kontrol") — in place of the
fixed "Boundary: operational control." it carried before, and names the
associates its reader may read as left outside Scope 1 and 2 (equity, not
consolidated); a `super_admin`, granted no associate, reads none. Both are read
in the request's snapshot. An issued PDF is retained as issued: issuance renders
its own template and stores its bytes, and a dataset records no approach
(design non-goal), so neither changes when the approach does. Figures never
move with the approach: a controlled company counts at 100 % under either.

**One snapshot (K2).** Every read of one live request — the organisation, the
status counts, the committed and withdrawn ledgers, their evidence links, the
releases' standing, the Scope 3 disclosure and the boundary's coverage — runs
in ONE REPEATABLE READ transaction set `READ ONLY` (`CaptureSnapshot.openReadOnly`,
the capture's own guard), and the PDF, workbook or CSV is written after it
closes. A preview holds that connection for its whole read, so it takes a
permit of its own — one at a time per user, apart from the exports' lease
(`runtime-request.ts`); the Reports page retries a refused preview once after
`Retry-After`. A read whose snapshot
cannot start in time (P2028), like one whose pool is exhausted (P2024), is a
429 with `Retry-After`. The Reports preview reads its tiles and tables from
this one answer (`meta.summary`), never from the emissions summary. The totals
and tables are the report's own sum of the ledger rows it read
(`summariseCounted`, `emissions.service.ts`), never a second read, so an
approval, a withdrawal, a new record or a rename committed mid-report cannot make
its badge, counts, totals and ledger disagree (`live-report-consistency.int.spec.ts`
holds the read mid-way and commits all four). Every figure is stated as of the
snapshot's own clock (`generatedAt`, UTC). `GET /reports/context/meta` is the
preview's one read: its counts, `summary`, `scope3` and `coverage` are one moment's.
`summary` and `scope3` each carry `nonAuthoritativeRecordCount`, the figures not
authoritative now, which the preview's warning shows ([reporting context](reporting-context.md), QA L10).

**Scope 1 and 2 only (K4).** A live report counts, lists and totals every
committed Scope 1/2 record of its selection (a dataset holds Scope 1/2 too, but
sums only the records attached to its boundary's obligations — an issuance is
the authoritative figure): `Total` is Scope 1 + Scope 2, and Scope 3 is "not
covered" — its committed records counted and their calculated tonnes named in
`scope3` (`ReportScope3Disclosure`), never summed into a tile, a total or a
percentage; a Scope 3 selection — `scope=3`, or a Scope 3 category with no
scope — reads "Not covered" everywhere. `summary` is a `ReportInventorySummary` — Scope 3 the literal 0 —
and its total equals the emissions summary's main total, Scope 1 + 2 (Decisions 2026-11-09 (3)). A `scope=3` selection reads no Scope 1/2 record; its tiles and
the workbook's cells read "Not covered", never 0. The PDF prints one decimal of
the full-precision total; the workbook and CSV print full precision.

**Review status is not coverage (K3).** `ReportStatus` keeps its values and is
labelled for what it is — "All records approved — not an inventory
certification". `ReportMetaDTO.coverage` reads the current annual declaration in the report snapshot. `assessDatasetWithTicks` includes category declarations without named sources. The source version is zero when there is no source version. The active organisation year closure determines the live decision and frozen flag. The assessment includes every Scope 1/2 record of the report selection in any status, including
records of a subsidiary outside the declaration. Those records produce `unmapped_record` gaps. A capture reads only declared subsidiaries. Coverage states include `no_boundary` (no declaration), `not_readable` (no entities or insufficient company access), `not_covered` (Scope 3 only), `too_broad` (coverage exceeds the report budget) and `assessed`. An assessment returns the declaration, its decision,
the selection's included obligations and how many are satisfied, excluded
sources, gaps by code, and a `reading`: `complete` (no gap, at least one
included obligation), `gaps`, `nothing_included` (every category excluded) or
`outside_boundary` (an extract of an undeclared subsidiary). Live coverage alone cannot certify a report. Record
approval, locks, factor standing and uncalculated figures are a final
issuance's gate, so a scope can read `complete` live and `partial` issued.

**Live, in words, in the report's language (K6, K8).** The PDF opens with a
banner ("Live report — not an issued report…, read at <time> UTC"), the
workbook's Summary sheet with the same row, and every live file is named
`tonyai-live-…` and sent `Cache-Control: no-store`; the CSV keeps its one header row. The PDF and workbook print
every heading, note, label and categorical cell through the module's TR/EN
catalogue (`reports/i18n/`, `report-vocabulary.ts`; English prints exactly what
it printed before), with the language's number separators on the PDF; a
full-precision figure inside a workbook note (the withdrawn tonnes, Scope 3's
calculated tonnes) keeps every digit of the stored number, its exponent
expanded, with the language's decimal mark (`fullFigure`); the CSV
keeps English machine keys, raw statuses and dot-decimal figures. The
generation audit row (`report` / `generate`) adds the snapshot time
(`readAt`), the badge it printed (`status`), what the boundary said
(`coverage`) and — PDF and workbook — the `language`.

**Calculation inputs and Scope 2's method (LP4-02 PR5).** Every report, live
or issued, prints a record's own calculation inputs read from its snapshot
(`common/calculation-inputs.ts`): a natural gas record's NCV and its origin
(the release's default, entered, or derived from a billed GCV) beside the
row's generic basis, and a refrigerant's capacity, leak rate and refill per
equipment line beside its activity value, which is the total capacity rather
than the mass priced. They sit under the quantity in the PDFs, and in a
trailing `calculation_inputs` column (Excel "Calculation inputs") appended
last so no column moves. Scope 2 is labelled location-based, and since no
certificate data exists every report says "No market-based result" (TR
"Piyasa bazlı sonuç bulunmamaktadır") instead of copying the location-based
figure: on the PDF tile, as a Summary row in Excel, and in a trailing
`scope2_market_based` CSV column on every Scope 2 row (English, as every CSV
cell). The issued renderers were then `tonyai-issuance-pdf-v3` and
`tonyai-issuance-tables-v3`; a retained dataset's fingerprint is unchanged,
since neither the dataset nor its assessments moved.

**Tier names (UAT round 2, K1, 2026-11-12).** The organisation is "Parent
company" / "Ana Şirket" and a subsidiary-level row "Whole subsidiary" /
"Bağlı şirketin tamamı" (the `organisation-hierarchy` spec). The
renderers are now `tonyai-issuance-pdf-v4` and `tonyai-issuance-tables-v4`. A
stored PDF keeps the wording it was issued with; Excel and CSV are written on
request from the current catalogue, so a re-download of an older issuance
carries the new names and the v4 identity row. Figures, rows and fingerprints
are unchanged.

**Gross energy bills (UAT round 3, `ng-kwh-engine`, 2026-11-20).** A TR natural gas bill entered in kWh or MWh on the gross calorific basis is reduced to net by the factor release's own `reference_ncv / reference_gcv` before it is priced. A record's calculation inputs name that ratio ("gross to net ×0.901147" / "brütten nete ×0,901147"), and the factor appendix keys each path by its factor, its conversion row and its conversion steps, so net and gross bills, and kWh and MWh records, never share a line whose steps are only one of theirs (a report mixing kWh and MWh of one factor now shows both lines). The Excel "Factors Used" sheet appends a `Conversion` column naming each line's steps. The renderers are now `tonyai-issuance-pdf-v5` and `tonyai-issuance-tables-v5`. No figure, row or fingerprint of an earlier issuance changes: no issued dataset holds a gross bill. Under specification v3.1 (`natural_gas_v31`) a gross bill is divided by 10.64 kWh/Sm³ and priced at the release's reference NCV; its line says so ("gross to net ×0.901159 (÷ 10.64 kWh/Sm³, then the factor release's reference NCV)"), and a record calculated before it keeps the earlier wording with its own ratio.

**Refrigerant refill (UAT round 4, BUG-17; specification v2.1).** A line is priced on `capacity × leak rate + refill` (specification v2.1 §2.5 A): 50 kg of FM200 with 35 kg refilled is 129.60 tCO2e, and GV-9's CO2 extinguishers of 50 kg with 5 kg refilled 0.007 t. From 24 to 29 November 2026 a refill replaced the estimate, and a snapshot written then marks its line refill-priced. Those marked snapshots remain, with their figures: for a marked term, the calculation inputs give the refill as the released mass and identify the capacity estimate that was excluded. An unmarked term, which every calculation since writes, keeps the estimate-plus-refill wording, including zero-capacity and zero-refill lines. Live and issued PDF and XLSX use the report locale. Live and issued CSV use English and preserve their columns. New PDFs use `tonyai-issuance-pdf-v6`. On-demand XLSX identifies `tonyai-issuance-tables-v6` on the Summary sheet. A previously issued PDF downloads its retained bytes.

**Fire suppression (UAT round 4, BUG-12).** Fire Suppression is its own Scope 1 category in every report, its records and totals apart from Refrigerants: "Fire Suppression" in English and the CSV, "Yangın söndürme" in Turkish PDF and XLSX. Its equipment lines read as refrigerant lines do. A dry powder or foam record is a calculated 0, printed as 0, never as "Not calculated". The issued PDF names each record's fuel or gas beside its category ("Yangın söndürme · CO2 (karbondioksit)"), and the issued workbook's ledger and withdrawn sheet carry it in a trailing "Fuel or gas" column, so no earlier column moves (the PDF's withdrawn table names it too); a non-zero tCO2e below 0.001 keeps three significant digits in the PDF (0.00024, never 0); the CSV keeps the stored token in `activity_type`. The gas HFC-227ea is now named "FM200 (HFC-227ea)" in both categories, in live and issued PDF and XLSX; the CSV keeps the stored token. New PDFs use `tonyai-issuance-pdf-v7` (v8 since `inc28-fuel-bulk`), and on-demand XLSX identifies `tonyai-issuance-tables-v7` on the Summary sheet, so a re-downloaded workbook that prints the new name says it was rendered by the new wording. A previously issued PDF downloads its retained bytes.

**Specification v2.1 (`calc-engine-v2-1-conformance`).** The no-greenhouse-gas fire suppression option reads "Dry powder / foam / water (no greenhouse gas)" ("Kuru toz / köpük / su (sera gazı içermez)"), and the stored token `dry_powder_or_foam` is unchanged; Novec 1230 (FK-5-1-12), R-600a and R-123 are named by their labels. A leakage record's calculation inputs name the gas composition it was priced with — "network gas 0.75 kg/Sm³, methane share 0.96 (the company's own for the year)" or "(the release's default)". The issued renderers are `tonyai-issuance-pdf-v9` and `tonyai-issuance-tables-v8`, so a re-downloaded workbook that prints the new wording says it was rendered by it; the issued PDF keeps three decimals of a tonne, while the record screens show four. A previously issued PDF downloads its retained bytes.

**Fuel card attribution.** New statements go through the generic bulk upload. Each package has source `bulk` and uses the matched entity. For a card statement this is the company invoiced. Correcting a declaration in a draft or returned legacy card batch can create an activity record under a new grouping key in that same batch. The company's attribution still follows the original card in that case.

`GET /reports/meta` and `GET /reports/context/meta` set `cardFuelAttribution` when the selection includes a counted Scope 1 or 2 record from a Shell or Petrol Ofisi batch, subject to the caller's company and category access. The Reports page, live PDF and issued PDF explain the earlier attribution when methodology notes are enabled. The issued PDF reads the flag captured in dataset schema 4 or later. New live report methods identify each factor and conversion publication and its real seal date when known. Issued PDF v11 and workbook v9 read publications exclusively from the captured dataset. Schemas 1–6 omit seal dates. CSV keeps the ledger and excludes factor standing. Scope 3 stays outside inventory totals.

Previously issued PDFs retain their original bytes. The workbook download uses the issuance's stored PDF renderer version to select the category label and the tables renderer shown on the Summary sheet.

| Stored PDF renderer | Tables renderer on Summary | Category label in English / Turkish |
| --- | --- | --- |
| Before v11 | `tonyai-issuance-tables-v8` (legacy columns) | Fuel / Yakıt |
| v11 | `tonyai-issuance-tables-v9` | Fuel / Yakıt |
| v12, or v13 with dataset schemas 1–7 | `tonyai-issuance-tables-v10` | Stationary combustion / Sabit yanma |
| v13 with dataset schema 8 | `tonyai-issuance-tables-v11` | Stationary combustion / Sabit yanma |
| v14, all supported dataset schemas (the workbook identity section also lists the captured schema version) | `tonyai-issuance-tables-v12` | Other fuels / Diğer yakıtlar |

The CSV uses the stored category code `Fuel` in every generation.

New schema 8 captures count only approved and locked activity in issued totals. PDF and Excel list submitted and under-review activity separately by company, category and period. CSV marks these rows `pending_approval` with empty activity and emissions cells. When the selection has an included obligation or tick and no approved activity qualifies, the preview returns `noApprovedData: true`, the PDF and workbook disclose “No approved data” in the report language and a separate CSV `no_approved_data` row carries that English marker in `status`. A measured zero stays numeric.

**Issued Excel and CSV (K5).** `GET /report-issuances/:id/xlsx` and `/csv`
project the issuance's RETAINED dataset — re-read, re-verified as an issue
verifies it (fingerprint, assessments, frozen version), and bound to the
issuance by its fingerprint — exactly as its PDF does: the scopes' counted
records, the same figures, gaps, exclusions and withdrawals
(`report-issuances/issuance-tables.ts`, renderer `tonyai-issuance-tables-v12` for new issuances).
Written on request and never stored (no migration, no new bucket); the same
issuance always yields the same rows and figures under one renderer, which the
tables name, so an issuance made under v1 now downloads with v2's two trailing
columns, its figures unchanged. The workbook follows the
issuance's language with numeric figures and names the issuance, dataset,
fingerprint, capture and issue times on its Summary (its file clock is the
issue time; category wording follows the renderer table above); the CSV opens with
one `row_kind: issuance` row — the identity and status, every other cell empty
— so an issuance with no ledger row (an all-excluded inventory, an empty extract)
still names itself, then carries the issuance, dataset, fingerprint and status
on every row, the entity's `subsidiary_id` and `location_id`, then
`calculation_inputs` and `scope2_market_based` last (LP4-02 PR5), and a withdrawn row's
aggregatable cells read `Withdrawn` (values in `voided_*`), so a SUM over
`tco2e` is the issuance's counted total. Neither writes an audit row: each is a
read of retained data, as the PDF download is. The PDF, workbook and CSV of one
issuance share one file name — year, template, language, status, issue date
and a short id, so two finals of a year no longer share a name.

**The list and the preview (K7).** `GET /report-issuances?year=&status=`
answers a `ReportIssuanceList`: at most 50 `ReportIssuanceSummary` items
(gaps counted in SQL, never listed; the issued dataset's selection, context,
boundary and capture time), `truncated` when more are readable, and
`currentFinalIssuanceId` — the year's newest readable final, whether or not it is
on the page. `GET /report-datasets/:id/issuance-preview` runs the issue's own
read, verification and gate (`deriveIssuance`) and answers status, gaps and
`finalAllowed` (the `masterkey` only), writing nothing; issuers only (the `masterkey`). The tables
and the preview take the EXPORT quota and lease, as the PDF download does.

**Analytics budgets (K11).** `GET /emissions/summary`, the context summary
and trends, the tracking matrix and the completeness drill-down read one
year within `REPORT_RECORD_LIMIT`, as the reports do, and a year-less read
(the Emissions history's trend) within `ACTIVITY_RECORD_METADATA_MAX_ROWS`;
one row past either is `query_too_broad`, 422 — LP4-05 PR C follow-up (17).
`GET /report-datasets?year=` answers `{ items, truncated }` too.

**The screens (LP4-03 PR B; K8, K9).** Reports has two tabs, the choice in
the URL (`?tab=issued`, kept beside the reporting context):
- **Live preview** shows the selection's review status, metric tiles and breakdown. A Scope 3 selection reads “Not covered”. PDF, Excel and CSV downloads use the `tonyai-live-…` filenames.
- **Issued reports** (`components/reports/issued-reports.tsx`) — the year's
  issued reports (final or partial, gaps counted, "Current final" = the newest
  final the caller can read, `truncated` said) with each one's PDF, Excel and
  CSV; the year's captured datasets with **Check** (the issuance preview, on
  request — never per row, the EXPORT quota is five a minute: final or partial
  and each blocking gap named) and **Issue** (the dialog shows that preview
  first — issuing is irreversible —, then template, language — the caller's
  by default —, options; a final the caller may not issue is not offered);
  **Capture the
  inventory** from the current annual declaration (the `masterkey`). An
  `auditor` reads; a `super_admin` and a `standard_user` are told their role
  reads no issued report.

**The live preview's layout and data warning.** A configuration bar (the
template — Executive Summary or GHG Protocol Detail, the two that ship
(`ReportTemplate`) —, the reporting context, the methodology-notes and
evidence-summary options) above a preview of the document: the branded
header, the metric tiles, the charts and the category breakdown. The PDF carries a draft warning when the incomplete ratio exceeds 15%.

**The generation log.** Every generated live artifact — PDF, Excel or CSV —
writes one `audit_log` row (`report` / `generate`, no entity id), which is the
generation log; no other table holds it. Its diff carries the template, year,
subsidiary, any scope or category filter, the export type, the snapshot time,
the badge, the coverage, the language (not for CSV), `recordCount` and
`voidedCount`, so what an artifact disclosed is recoverable after the records
move. A `masterkey` and an `auditor` read it on `/audit` (`audit.read`).

The dashboard tracks data entry progress. Its inventory total, chart and company drawer include Scope 1 and 2. The Scope 3 tile stays separate. The inventory boundary is available from navigation. Data Entry shows the calculation preview, evidence and actionable entry validation. The Reports screen's copy is in the
`reports` catalogue (TR/EN). The issued reports tab reads `api.currentDeclaration` and captures that declaration before preview and issuance.

**The boundary editor.** `/inventory-boundary?year=` displays the current reporting-year declaration within the selected membership’s scope. A masterkey or a super_admin with access to the company can edit its declaration while the year permits it. The editor sends company category changes to `PUT /boundary-declarations/:year/cells`. Re-read the declaration if the expected applicability or affected record count has changed. The [API reference](endpoints.md) lists the read-only version routes. Existing [captured datasets](report-datasets.md#capturing-the-current-declaration) and issued files retain their original content.
