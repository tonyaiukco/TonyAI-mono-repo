# Open questions — UAT round 2 / anomaly short-history notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2017–2029 at tag planning-file-final; only relative link targets were recomputed. -->

**UAT round 2 / anomaly short-history notes (2026-11-11; filed per the pre-pilot rule):**

- **A record approved before an earlier period was committed stays as it was:** hosted QA holds two (Current status). Each reads "not checked, no earlier period" although an earlier period now exists, and the rule would flag it today. The tools report it and do not rewrite it (Decision 2 of 2026-08-27). Under the three-period rule this needed three late periods; one is now enough, so the probe's exit code on a live database will often be 1. Is a standing drift report on approved records acceptable, or should such a record be shown as "its history changed after approval"?
- **A kept verdict hides later pool changes:** a record kept from before the change is no longer reported as drift when its earlier periods are later voided or grow to three.
- **History has no age limit:** a period from two years ago is the history when nothing newer exists. It applies to three periods as well, and one period makes it more visible.
- **A stored verdict goes stale faster:** when the one earlier period is recalled and edited, the later record's badge can be wrong by up to 100% until it is next saved. Submit works the verdict out again, so the gate is right.
- **A rolling deploy shows the wrong sentence for a while:** an old web against the new API reads a clean one-period record as "needs 3 periods" and words a one-period flag as a three-period average. A new web against an old API reads a fresh record as "scored before", and a record committed in that window keeps that verdict. The gate holds in both.
- **Very small averages print as zero:** the average is shown to three decimals, so 0.0004 tCO2e reads "compared against 0 tCO2e". True for three periods too.
- **The report row re-derives "limited"** (`report-data.ts`, `anomalyColumnState`) where it could carry `anomalyBasis`; a future basis value would print as a full-history verdict. For K4.
- **Rows no writer produces:** a count of 3 with no average, or a count above 3, exports as "baseline is zero"; a flag beside a count of 1 or 2 and no average exports a plain "yes". No CHECK constraint bounds the count.
- **Untested corners:** the seed's two rule checks have no test and only fire on a seed that breaks the rule; no test recalls a record and asserts its verdict is kept, or changes an earlier period and asserts the later verdict is not; the dashboard alert for a limited-history flag is asserted through the cell's flag, not the alert; the emissions drawer's sentence is covered by the shared statement tests only; no unit test pins the `.trim()` on the variance reason at submit (the DTO already blanks it) or the guard against a missing subsidiary in the history query.
- **`data-entry-happy.spec.ts` fails locally when a TR release is loaded:** `getByText('Emission factor')` matches the label and the release's name. Not caused by this change; CI runs on the seed's library.

