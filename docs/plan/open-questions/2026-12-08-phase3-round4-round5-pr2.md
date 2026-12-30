# Open questions — Phase 3 Rounds 4 and 5 PR 2

**Phase 3 Rounds 4 and 5 PR 2 follow-ups (2026-12-08; OpenSpec `phase3-round4-round5-ui`, PR #425, and the owner's K1 follow-up, PR #426; implemented by Codex and reviewed by Claude Code in two rounds; filed per the pre-pilot rule).** The first review's stale API contracts (the issued workbook and label versions, the tracking matrix's pending bulk rule) were fixed before merge, and the owner's choice on item 33 became [D-20261207-02](../../decisions/log/2026-12.md#d-20261207-02) (#426). What follows was not a correctness, security or data-integrity defect.

## Owner and team

- **Retest:** counted done for now under [D-20261230-02](../../decisions/log/2026-12.md#d-20261230-02); no pass is claimed. Scope: items 31–39, with items 35, 37 and 38 from PR 1 ([follow-ups](2026-12-07-phase3-round5-pr1.md)), on the QA revision that serves #426.
- **Checks left with the QA owner in #425:** a scoped, read-only QA query for historical network-gas records priced with a company composition; the QA audit sequence behind Round 2 S7's access removal on 6 December; restoring test access by manual category selection with before/after evidence; and each QA company-year's last prior boundary against its current declaration.
- **Live and issued figures:** Dashboard, Emissions and live Reports still count submitted and under-review manual records, while a report dataset captured from schema 8 counts approved and locked records only. Until those records are approved, a screen and an issued report of the same selection can show different totals. Aligning the screens would be a separate decision.
- **Bulk packages and the matrix:** a cell whose only data sits in a pending bulk package shows no records and reads as missing until the package is approved ([D-20261207-01](../../decisions/log/2026-12.md#d-20261207-01)).

## Screens (#425)

- **To-do panel** (`apps/web/components/dashboard/alerts-panel.tsx`): a failed read is swallowed (`.catch(() => {})`) with no error state; with no work the panel renders nothing and leaves an empty third of the dashboard row; the link is shown only to users who may approve, so a standard user's returned records are not listed.
- **Brand confirmation** (`apps/web/lib/dashboard-navigation.ts`): leaving an unsaved form uses the browser's `window.confirm`, whose buttons follow the browser's language rather than the app's, unlike the brief's "No" button and the design system.
- **Unsaved Data Entry:** changing only the category marks the form as changed (`chooseCategory` does not reset the clean state), so the brand asks for confirmation although nothing was typed. A company change does not.
- **Unused code:** `FactorCoverageLegend`, `matrixToAlerts`, `previewConsolidation` / `showsCardFuelAttribution` and unused catalogue keys remain; lint reports three warnings.
- **Mass trace:** `EquipmentMassTrace` shows in the Emissions drawer and the Data Entry preview, not in the Review record detail; two of its call sites are misindented.

## Issued reports (#426)

- **Pending rows:** the CSV's `pending_approval` rows and the workbook's pending sheet list a record's subsidiary, category and period without an amount.
- **Empty scope:** a selected scope with obligations but no record at all reads "No approved data", the same as a scope whose records all await approval.
- **Rollback:** once a schema 8 dataset is captured, a rollback keeps v8 read support; a reader of schema 1–7 only cannot verify it.
- **Tests:** the preview's "No approved data" line on the issued-reports screen has no unit test (the API's preview is covered). Codex's independent reviewers ran without tools and ran no tests; CI and the full browser run are the test evidence.
