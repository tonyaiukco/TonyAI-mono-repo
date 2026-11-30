# Open questions — Review shows gas follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1909–1920 at tag planning-file-final; only relative link targets were recomputed. -->

**Review shows gas follow-ups (2026-11-13, `uat2-review-shows-gas`; filed per the pre-pilot rule):**

- **One activity-label resolver:** Data Entry still resolves activity-type labels in four local copies: `categoryWithActivity` in `components/data-entry/records-table.tsx`, `activityLabel` and an inline copy in `app/data-entry/page.tsx`, and `bulkActivityLabel` in `lib/bulk-upload-view.ts`. They could all use `RecordWords.activity` / `categoryWithActivity` in `lib/vocabulary.ts`. Unlike the new resolver, records-table shows a legacy `unspecified` type raw, in English. This is a refactor with no defect behind it today.
- **`/review` at phone width:** at 375 px the queue cannot be used, even with the sidebar collapsed. The content column stays narrow and the table is clipped (browser check, task 3.4). This predates the change and is a case of "Mobile/responsive support targets" below.
  - **Root cause (app-wide, not `/review` only):** each of the 10 screens that mount `Sidebar` offsets its `<main>` by a fixed `pl-[280px]`, beside a fixed sidebar 280 px wide. Collapsing the sidebar changes only the sidebar's own state, so the offset stays. At 375 px about 95 px is left for content. On desktop a collapsed sidebar leaves a 216 px empty strip.
  - **Proposed fix:** a shared shell. Below `md` the sidebar is hidden and a menu button opens it as a left drawer. `<main>` is offset only from `md` up and follows the collapsed state. The table already scrolls sideways (`overflow-x-auto`).
  - **Size:** the sidebar, a shared layout and the 10 screens, plus a browser check of every screen at 375 px and on desktop, in EN and TR, and a 375 px e2e.
  - **Decision:** kept out of `uat2-review-shows-gas` (owner, 2026-11-13). It waits for the owner's answer on whether the pilot targets phones; if yes, it ships as its own small change.
- **Nested brackets (`qa-auditor`, P3):** a label that already holds brackets reads, for example, "Refrigerants (SF6 (sulphur hexafluoride))" or "Fuel (Gas oil (red diesel))". Data Entry's records table shows them the same way today. Cosmetic only.
- **A partly created e2e record can leak (`qa-auditor`, P3; predates this change):** if `createCommittedRecord` (`e2e/helpers.ts`) creates a record and then its evidence upload or submit throws, the id is never returned, so the spec cannot delete it. The leftover makes the next run's create fail on uniqueness until `db:seed`.
- **Implicit values resolve differently (`qa-auditor`, P3):** Data Entry's `activityLabel` labels a category's implicit value, for example `grid_electricity`; `RecordWords.activity` shows it raw, because it reads `recordActivityTypesFor`. No record can store one today, since the calculation refuses it. This belongs with "One activity-label resolver" above.

