# Open questions — QA round-1 findings and review notes not fixed in L10

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2071–2079 at tag planning-file-final; only relative link targets were recomputed. -->

**QA round-1 findings and review notes not fixed in L10 (2026-11-06; not correctness/security/data-integrity, filed per the pre-pilot rule):**

- **BUG-05 geolocation:** subsidiaries and sites pick their geography from a static TR/UK list; QA asks for map-based address entry with coordinates and automatic country classification. A new feature, after the pilot (owner, 2026-11-06).
- **BUG-09 password visibility:** the login's password field has no show/hide toggle.
- **BUG-10 favicon:** the tab title is TonyAI's in both languages, but the icons are the v0 scaffold's (`apps/web/public/icon*.png`, `icon.svg`, `apple-icon.png`) and `layout.tsx` still sets `generator: 'v0.app'`.
- **BUG-04 against QA's literal ask:** QA and the signed package write `kWh (elektrik)` / `kWh (doğal gaz)`; the fix labels the bare symbol, since category filtering already keeps gas units out of Electricity and TR natural gas offers only Sm³/m³. Confirm with QA in round 2.
- **Sm³ outside TR:** Natural Gas outside TR still offers Sm³, which no release converts, so such a record is refused with `no_conversion`.
- **Context fields never turn red:** `ContextNumberField` sets no `aria-invalid` (its note does show the refusal); pre-existing.

