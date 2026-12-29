# Open questions — Correctness package notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2042–2054 at tag planning-file-final; only relative link targets were recomputed. -->

**Correctness package notes (2026-11-09; filed per the pre-pilot rule unless marked):**

- **Before the pilot's onboarding:** a declared target baseline must not include Scope 3. The form says so, and nothing can check it.
- **For the external reviewer:** the billed-GCV correction (about 4% low on the document's own example; its direction closed by the owner 2026-11-30, as specification v2.1 states the assured file applies it; reversed by [D-20261230-05](../../decisions/log/2026-12.md#d-20261230-05), not built yet) and LNG NCV 8,250 kcal/kg (about 22% below IPCC), accepted as written 2026-11-05; the provisional NCV and volume bounds (Decisions 2026-11-09 (8)); and the report's "Aligned with ISO 14064-1 / GHG Protocol" beside "Scope 3 not covered", where ISO 14064-1:2018's treatment of indirect categories may call for softer wording (from memory, unconfirmed).
- **Bounds' limits:** a billed GCV typed as an NCV passes (9,349 is below 9,396, about 16% high on the package's example; see "Billed GCV warning band"), as does a tenfold slip inside the volume range (9.7 for 0.97). Data Entry has no client-side bound: the debounced preview shows the refusal, then the server refuses. A real meter above about 29 barg would be refused and should enter Sm³.
- **Evidence that would settle the volume bound:** D05's meter pressure tiers and one printed factor per site.
- ~~**Enforce the CSP's resource directives after QA round 2:** no report receiver exists, so hosted violations are unseen until then, and `'unsafe-inline'` scripts stay in the future policy. Also for the pen-test: no COOP or CORP.~~ *Done in `pre-g5-security-hardening` (enforced, `report-uri` receiver, COOP/CORP); `'unsafe-inline'` remains, filed below.*
- **The guard's floor is shape-only:** `coverage.obligations: [null]` passes it, for a writer with database credentials, who could equally forge `decision` and `gaps`. The API derives from the real assessment.
- **`record_parameters_invalid` in the natural gas chain** can no longer be reached by typed inputs, only by a bad release row, and no unit test covers it.
- **Emissions, small:** an unfiltered Scope 3 only year shows a blank treemap card. The record drawer has no standing row, deferred (owner, 2026-11-09).
- **Hosted, not measured:** a report-only violation on hosted hosts; ACA's handling of exit 1 at boot.
- **CI's Supabase CLI download returns 504 at times** (not a code defect): `supabase/setup-cli` fetches a versioned release asset that GitHub answered with 504 on 2026-11-08 and through three attempts on 2026-11-09 (#292), while the unversioned asset of the same release answered 200. The jobs stop before any test, and a rerun later passes. A cached or mirrored CLI binary in `.github/actions/supabase-stack` would remove the dependency.

