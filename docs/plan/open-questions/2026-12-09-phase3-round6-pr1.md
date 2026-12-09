# Open questions — Phase 3 Round 6 PR 1

**Phase 3 Round 6 PR 1 follow-ups (2026-12-09; OpenSpec `phase3-round6-foundation`, PR #428; implemented by Codex and reviewed by Claude Code; filed per the pre-pilot rule).** Two points raised in the first review were fixed before merge by the colour redesign (`e4622856`): a renamed sector group now keeps its colour and a released colour is reused, and letter-case variants share one colour ([D-20261209-01](../../decisions/log/2026-12.md#d-20261209-01)). What follows was not a correctness, security or data-integrity defect.

## For PR 2 (item 40, ancestor approval)

- **Receiver index:** `review_assignments(receiving_subsidiary_id, organisation_id)` has no index. The `NO ACTION` key scans the table on every company delete, and a queue filtered by receiver will need the index.

## For PR 3 (item 41, the chart)

- **Palette size:** twelve slots are fixed in the database (`palette_slot BETWEEN 0 AND 11`) and the allocator; `@tonyai/shared-types` has no constant for the web palette to share.
- **More than twelve active sectors:** sectors share slots (the least-used slot first), so two sectors can show the same colour; the legend should not imply one colour per sector.

## Database

- **Colour audit rows:** each assignment or release is an `update` of `organisation` with no actor (`userId` null) and a diff `{ chartSectorColour, paletteSlot, label, active }`, not the usual `{ before, after }` shape. The migration wrote these rows for every organisation on QA at deploy time, and the audit screen shows them as unattributed organisation updates.
- **Trigger cost:** `subsidiaries_chart_sectors` reconciles the whole organisation's colours on every insert, delete and update of its columns, even when no value changes; a write of many companies reconciles once per row.
- **One rule in two places:** the allocator derives a company's sector in SQL (the nearest sector group, else its own sector) and `CompanyTreeService.read` derives it again in TypeScript before joining the colour. Should the two drift, a company reads as neutral with no error.
