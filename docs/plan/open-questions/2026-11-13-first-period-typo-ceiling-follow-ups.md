# Open questions — First-period typo ceiling follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1921–1942 at tag planning-file-final; only relative link targets were recomputed. -->

**First-period typo ceiling follow-ups (2026-11-13, `uat2-anomaly-typo-ceiling`; filed per the pre-pilot rule):**

- **A later revision of the ceilings (`design.md`, Open Questions):** a flag stored under the old table reads its figures from the new one. The screens then fall back to the sentence without figures. The probe reports committed flags the new table no longer gives as drift. A revision PR must state its own known-difference rule.
- **Display rounding (`qa-auditor` seat, P3):** the screen shows the ceiling rounded to whole units, so for therms and gallons it can read "21,996.95 gal is above the ceiling of 21,997 gal". A refill is shown to three decimals, so 12.5004 kg reads "above its limit of 12.5 kg". The comparison itself is exact (the refill within a 1e-9 relative tolerance).
- **"125%" is written into the refill copy (`qa-auditor` re-review, P3):** the TR and EN sentences carry the number as text, not from `REFRIGERANT_REFILL_RATIO`. A change of the ratio must change the catalogues too; a message-params test would catch a miss.
- **The refill sentences say "limit" / "sınır"** where the other ceiling sentences say "plausibility ceiling" / "makul üst sınır" (`qa-auditor` re-review, P3). Same copy pass as the two Turkish terms below.
- **The probe's cast of a stored refill (`security-rls` re-review, P3):** `(e->>'refillKg')::float8` would raise on a number beyond the double range, where the contract reads 0. The column's CHECK (0 to 1e12) makes it unreachable; the failure would be a loud probe error, not a wrong verdict.
- **Two Turkish terms (`qa-auditor` seat, P3):** the headline and the export say "tavan", the sentences "makul üst sınır". A copy pass may unify them.
- **Mixed-version deploys (`architect` and `qa-auditor` seats, P3):** a newer web against an older API shows the generic 400 sentence for `variance_reason_required`, because the older API sends no `basis`. The code's own (history) sentence would be the better fallback; a test pins the current behaviour.
- **The probe's ceiling parity runs only in the integration suite (`architect` seat, P3):** it needs no database and could be a db unit spec. Also, `CEILING_UNIT_MULTIPLIERS` is keyed by `string`, not by the unit type, and the web's `isFirstPeriodRecord` mirrors the contract's `isFirstPeriodCeilingFlag`.
- **The probe compares the raw stored unit (`security-rls` seat, P3):** the API canonicalises it, and all stored rows are canonical (migration `20260917210000_canonical_stored_unit`). A future direct writer storing another spelling would read as false drift.
- **Untested scenarios (`qa-auditor` seat, P3):** the dashboard alert for a ceiling flag (it follows the cell's flag), and Data Entry showing the server's `basis: ceiling` refusal end to end (the e2e meets the client's own pre-submit toast first). Under TR rules "road fuel by mass" and Natural Gas in kWh cannot be entered, so those spec scenarios are proven only in the contract's unit tests.
- **Bulk messages are English in the Turkish UI (`qa-auditor` seat):** the bulk import warning and the bulk submit detail come from the server, as before this change.
- **From the owner's review of the branch (2026-11-13), not fixed:**
  - Data Entry's two ceiling toasts (pre-submit and edit-save) have no test; the page has no component tests.
  - No Turkish e2e of Data Entry's ceiling statement; it is proven at unit level.
  - `anomaly:recompute` judges the raw stored unit while the API canonicalises it first; all stored rows are canonical today.
  - The seed passes no `parameters` to the ceiling; it seeds no refrigerant lines or factors.
  - Three Turkish terms for the reason field remain ("sapma açıklaması", "sapma gerekçesi", "Sapma nedeni"); the new ceiling copy uses "sapma gerekçesi".
  - The bulk import's equipment-line ceiling is proven through the record service (integration), since the bulk spec mocks the verdict.
- **The Fuel 150,000 kg ceiling cannot be re-derived from the record (owner question):** it is recorded as "energy equivalence to 100,000 L at IPCC 2006 default NCVs", without naming the fuel pair. The owner may add which pair.

