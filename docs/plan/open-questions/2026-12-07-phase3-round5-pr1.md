# Open questions — Phase 3 Round 5 PR 1

**Phase 3 Round 5 PR 1 follow-ups (2026-12-07; OpenSpec `phase3-round5-data-contracts`, PR #423, implemented by Codex and reviewed by Claude Code in two rounds; filed per the pre-pilot rule).** The first review's regression (an all-repeat file no longer reached the uploaded-before preview), the unrecorded totals rule ([D-20261207-01](../../decisions/log/2026-12.md#d-20261207-01)) and the lost send-time boundary counts were fixed before merge. What follows was not a correctness, security or data-integrity defect.

## Owner and team

- **Declarations on QA (owed, before the team's retest):** since `ci156-1`, a Scope 1 or 2 record is refused with `category_outside_boundary` in a company-year whose declaration does not include its category, and bulk rows there are not taken. The owner reviews open work in undeclared company-years and settles the companies' declarations. No inclusion was made automatically.
- **Retest:** *(Counted as done for now, [D-20261230-02](../../decisions/log/2026-12.md#d-20261230-02).)* items 35, 37 and 38 are retested on QA after PR 2 (the screens for Rounds 4 and 5) is live, not on `ci156-1`.

## Bulk fuel pricing (items 37, 38)

- **Scale with many companies (not measured):** Codex measured 44,902 rows of two companies and one site locally: values 2.448 s, preview 2.511 s, send with three packages 9.190 s. Pricing runs once per company or site, fuel, usage and period, sequentially, on every values call, at preview and inside the send transaction (120 s). A central reporter file with many companies was not measured.
- **Hidden companies:** the upload summary drops a boundary count for a company the reader cannot see, with no `withheld`-style counter. This follows the access-disclosure rule.
- **Earlier uploads and older clients:** uploads sent before #423 have no `boundaryExclusions`; an older client still sees boundary exclusions inside `out_of_scope`.

## For PR 2 (screens)

- **All-repeat file:** values answers `rows: 1` with settled pricing and no company, so the summary card must stay empty while the preview carries the uploaded-before notice.
- **Listed but refused:** the entry-categories list can offer a category whose concrete record is still refused (a site-only selection without a matching named source, or an annual record spanning months before the company began operating). The form shows the refusal for the selected record.

## Equipment mass (item 35)

- **Rollback:** once entered units are stored, restoring the previous `activity_records_parameters_check` needs a forward-compatible database adjustment. Entered units are never discarded and historical snapshots are never edited to force a downgrade.
