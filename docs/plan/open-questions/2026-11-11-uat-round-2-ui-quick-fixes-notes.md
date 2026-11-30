# Open questions — UAT round 2 / UI quick fixes notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2004–2016 at tag planning-file-final; only relative link targets were recomputed. -->

**UAT round 2 / UI quick fixes notes (2026-11-11; filed per the pre-pilot rule):**

- ~~**UK is still offered in the geography pickers** (`SELECTABLE_GEOGRAPHY_CODES = ['UK','TR']`) although no authoritative UK factor exists for the pilot. The legend now says so; removing UK is a contract and behaviour change, outside "legend only".~~ → **done** in WP7 `inc26-group-tree` (`7a0ee06f`): the pickers offer only geographies the library prices and the API refuses another (422 `geography_without_factors`); a stored UK geography is kept (confirmed in the readiness audit, 2026-11-30).
- **The sealed edition label `TONYAI-EF-TR-UK-2026.11-AR6-SEALED`** shows on Data Entry and reads as if UK were covered. It is a sealed identifier; a correction is a new edition.
- **No link from a matrix cell to the Review page:** Review takes no URL filters; a filtered review link is its own change.
- **The coverage legend is coarse:** geography × year. A category missing inside a covered year still surfaces only as the preview's `no_factor`; under the permissive (local/CI) policy a pair holding authoritative and placeholder releases reads as authoritative although one category may be priced from the placeholder (architect P3-8).
- **Three names for one status set:** `LOADABLE_STATUSES` (shared-types, private), `LIVE_STATUSES` (api) and the new `LiveFactorStatus`. One exported constant would serve all three (architect P3-2).
- **"Coverage" now names five things:** `FactorCoverageDTO` beside `FactorGasCoverage`, `CoverageKey`, the report's `ReportLiveCoverage` and `CellCoverage`, and `CalculationsService.coverage()` shadows a local in `compute`. A rename to `FactorLibraryCoverage*` is cheap until the change is archived (architect P3-3).
- **`tab=history` stays in the Emissions URL** after the user switches tab, so a reload or a copied link reopens History (architect P3-7).
- **The coverage read grows with the library:** Prisma's `distinct` runs in the engine, not as SQL DISTINCT, so each request reads every live CO2e row (~190 today). Revisit if a large library is loaded (security note, architect P3-9).
- **Untested paths:** no HTTP test of `GET /factors/coverage` (401 unauthenticated, 200 per role); no browser test that the VCF ⓘ opens and Escape closes it; no page-level test that a failed coverage request leaves the rest of Data Entry working (qa-auditor P3-4).
- **Local `test:int` flakes outside this change:** the qa-auditor seat's full run had `onboarding.int.spec.ts` fail its GoTrue refresh-session cases twice (one hang) and `storage-recovery` fail once under load (50/50 on re-run). The change touches neither; not reproduced on main for lack of time.

