# Open questions — Go-Live Readiness Review Rev.3 against the repository

<!-- Moved from docs/roadmap_docs/project_status_roadmap_phases.md lines 1685–1693 at tag planning-file-final; closed entries were removed on 2026-12-25. -->

**Go-Live Readiness Review Rev.3 against the repository (2026-11-30, Claude Code's audit at `fd875796` with code-review-graph; filed per the pre-pilot rule):** the review (removed on 2026-12-25; see [Removed documents](../../README.md#removed-documents)) is met in code for B1–B5 and S1–S18, apart from what later owner rulings changed (tanker declarations per delivery, the golden-invoice gate on QA's run, the refill sum of specification v2.1, a gross kWh gas bill still converted). Left:

- **The invoice reader's gate (§4):** the evidence assistant is off ([D-20261201-08](../../decisions/log/2026-12.md#d-20261201-08)). When a release switches it on ([runbook 11](../../../infra/runbooks/11-qa-hosted.md)), QA first runs it on the owner's 27 real invoices and one shared invoice. The expected figures are restated before that, because the old ones were per provider package, which is no longer formed. The real-file tests T1–T11, which replaced A1–A15, are done by the owner's statement ([D-20261230-01](../../decisions/log/2026-12.md#d-20261230-01)).
- **Two of the go-live pack's documents are not in the repository** (the Developer Handoff Index and the Program Roadmap). The owner holds both. The index's §4 was read on 2026-12-25 for the test list; the §5 rows were not checked.
- **Minor:** a private buyer's TCKN is not read (S17; the buyer is display only); a batch is per card account (B2), so one company's two accounts on one invoice give two batches; tanker batches are not compared with an invoice (WP10 follow-ups below).
