# Open questions — Fuel batch history follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1713–1721 at tag planning-file-final; fixed text reduced 2026-12-30, full text at 08f57e64. -->

**Fuel batch history follow-ups (2026-11-28, `feat/fuel-batch-history`, the review pass; filed per the pre-pilot rule):**

- **The change fields are not one constant** (`architect` P3): `rows`, `litres`, `usage`, `fuel`, `year`, `month`, `file` are literals in the builder, the web's value map and the catalogue, as the record trail's field names are; a `FUEL_BATCH_TRAIL_FIELDS` in shared-types with a catalogue test would pin them.
- **Older batch submit rows name no reason and no number** (`qa-auditor` P3): rows written before 2026-11-28 (hosted QA's WP9 and WP10 batches) carry neither, so their submits are numbered by order and show no variance reason; the record trail's fallback to a saved snapshot has no batch counterpart. Audit rows are never rewritten.
- **Wording and display** (`qa-auditor` P3): `created` and `rows_added` share a text colour (their dots and marks differ); an attach whose upload row cannot be found shows no file line; an added count shows as "— → 2" with the dash struck through; (litres rounding: fixed in the second review); a declarations save that changed nothing reads as an edit with "No listed field changed".
- **Focus after the history closes** (second review P3): Escape closes the history but leaves focus on the page body, not on the History link, because the dialog is opened from state rather than as its own trigger; the record trail opens the same way. Returning focus on close (`onCloseAutoFocus`) and a `toBeFocused()` check would settle both.
- **The history's query in a large organisation** (second review P3): the batch's rows are matched in any spelling of its id (`mode: 'insensitive'`, as the record trail does since 2026-10-08), which the `(entity, entity_id)` index cannot serve; a local plan filtered by organisation and then by id, so a short history may scan many of an organisation's audit rows. Not measured on representative data; an index on the lower-cased id, or exact matches once old spellings are known absent, would bound it.
- **The record's review sheet refresh gap** — fixed 2026-11-29 (`chore/v4-handover`).

