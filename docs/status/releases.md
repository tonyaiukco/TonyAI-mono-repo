# Hosted releases

One line per release that reached a hosted environment, newest first: the date of the release, the environment, the revision, the pull request, and the retest or read-back. The orchestrator adds a line when a release is read back; the narrative stays in the pull request. Earlier releases are recorded in the former planning file, kept in the tag `planning-file-final` (see [`docs/README.md`](../README.md#history)); the runbook of each operation is [`infra/runbooks/11-qa-hosted.md`](../../infra/runbooks/11-qa-hosted.md).

| Date | Env | Revision | Pull request | Retest / read-back |
|---|---|---|---|---|
| 2026-12-06 | QA | `ci147-2` | #412 | QA deploy run 47601602935 green on attempt 2, serving `c66c8bf1`: five migrations (`20261206120000`–`20261206160000`, phase3-round2 PR2) applied on attempt 1, whose owner privilege check then stopped; attempt 2 checked and rolled out. Read-only read-back: all five migrations' objects, the 26 CHECK pins, the 97 integrity triggers, the 56 pinned function bodies and the runtime role's table and column privileges match the registry. #409 and #410 changed no image and were skipped |
| 2026-12-05 | QA | `ci146-2` | #411 | QA deploy run 47567774418 green on attempt 2, serving `91b32a0c`: the one migration (`20261205120000_phase3_round2_foundation`) applied |
| 2026-12-04 | QA | `ci142-2` | #407 | QA deploy run 47390272529 green on attempt 2, serving `06017e2e`: no migration; attempt 1 stopped at the migrate step with nothing to apply and skipped the rollout. #408 changed no image and was skipped |
| 2026-12-04 | QA | `ci141-1` | #405 | QA deploy run 47366359604 green, serving `1b052bba`: no migration; Phase 3 Fixes v3 items 11–14 |
| 2026-12-04 | QA | `ci140-1` | #406 | QA deploy run 47363339669 green, serving `74ed1035`: no migration; the bulk preview allocation contract |
| 2026-12-04 | QA | `ci139-1` | #404 | QA deploy run 47353911521 green, serving `01cc3d0e`: no migration; Phase 3 Fixes v3 items 01–05 |
| 2026-12-04 | QA | `ci138-1` | #403 | QA deploy run 47331436617 green, serving `2025415c`: no migration; saved mapping management by company and category |
| 2026-12-04 | QA | `ci137-1` | #402 | QA deploy run 47255800224 green, serving `4a108298`: the one migration (`20261204090000_reporter_mapping_company_category`) applied |
| 2026-12-04 | QA | `ci136-1` | #401 | QA deploy run 47246836064 green, serving `da7d6eda`: no migration; the year-specific central reporter grant preview contract |
| 2026-12-04 | QA | `ci135-1` | #400 | QA deploy run 47237324424 green, serving `9231b3a5`: no migration; Phase 3 Fixes v3 items 06–10 and 17. #396–#398 changed no image and were skipped |
| 2026-12-02 | QA | `ci131-1` | #395 | QA deploy run 46977578156 green, serving `36e96a49`: no migration, the image smoke passed; obsolete web tests and the retired Recent imports module pruned |
| 2026-12-02 | QA | `ci130-2` | #394 | QA deploy run 46968700053 green on attempt 2: attempt 1 stopped on a transient migrate failure with nothing pending (no migration in the merge) and never reached the rollout; attempt 2 passed the owner privilege check and the image smoke, serving `c7679b11`. It also carries #389–#393 (`ci125-1` to `ci129-1`: planning records and LP2-05's test tooling, no migration) |
| 2026-12-02 | QA | `ci124-1` | #388 | QA deploy run 46772451132 green, serving `df2432b0`: the one migration (`20261202120000_phase3_reporter_saved_mappings_read`) applied, the image smoke passed; it also carries #384–#387 (e2e specs, the QA deploy script's retries and planning state; no application change); no retest recorded |
| 2026-12-01 | QA | `ci119-3` | #383 | QA deploy run 46731023348 green on attempt 3: attempt 1 applied the one migration (`20261201200000_phase3_follow_ups_runtime_columns`) and passed the owner privilege check, then failed on a transient Azure call at the rollout and rolled back (`ci119-1-rb`); attempt 2 stopped on a transient migrate failure with nothing pending; read-only read-back: no disabled person holds a central reporter grant (0 people, 0 rows) |
| 2026-12-01 | QA | `ci117-1` | #381 | QA deploy run 46685548747 green: five migrations applied, owner privilege check passed, the actual-image smoke picked a membership; the owner widened `import-sources` (32 MiB, `.xls`) before the migrate step; a read-only read-back before it found no company rows of organisation-wide roles, no central reporter records and no fuel batches; QA's T1–T9 round with the real files started |
| 2026-12-01 | QA | `ci116-1` | #379, #380 | QA deploy run 46567505671 green (#380's bucket check), carrying #379, whose own run 46557976000 failed at the rollout and rolled back; no retest recorded |
| 2026-11-30 | QA | `ci114-3` | #378 | QA deploy run 46491743603 green on attempt 3: attempt 1 stopped on a transient migrate failure with nothing pending; attempt 2 failed on a transient Azure read in the drain and was rolled back (`ci114-2-rb`) |
| 2026-11-29 | QA | `ci112-1` | #376 | QA deploy run 46322561539 green, serving `23b890d0`; no retest recorded |
| 2026-11-29 | QA | `ci110-1` | #374 | Both errata loaded (TR ordinal 4, fire suppression ordinal 5; ordinals 1 and 3 withdrawn); 12 in-review records `calculation_stale`. Owner's retest 2026-11-30 passed (GV-1 to GV-9, the 129.60 t vector, a company's composition, the 422 for a mobile record without its mode, the card's views); the QA team's round is open |
| 2026-11-29 | QA | `ci109-1` | #373 | The handover release QA's round runs on ([`v4_qa_handover.md`](../uat/v4_qa_handover.md)); QA deploy run 46213069893 green |
| 2026-11-29 | QA | `ci108-1` | #372 | QA deploy green; no retest recorded |
| 2026-11-28 | QA | `ci107-1` | #371 | The owner's pre-pilot read on hosted QA |
| 2026-11-28 | QA | `ci106-1` | #370 | QA deploy green; next were the hosted read-back of its migration plan's step 4 and QA's run of the real invoices |
| 2026-11-28 | QA | `ci105-2` | #369 | QA deploy green; no retest recorded |
| 2026-11-27 | QA | `ci104-1` | #368 | Three migrations applied; QA's full acceptance test (A1–A15, the real files) owed |
| 2026-11-27 | QA | `ci103-1` | #367 | Revision recorded with #368; no retest recorded |
| 2026-11-26 | QA | `ci102-1` | #366 | Read-back part 1 (2026-11-26) and part 2 (2026-11-30): the three carried-over accounts, none overlapping another standard user's category on the same company |
| 2026-11-26 | QA | `ci101-1` | #365 | QA deploy run 45818614665 green; read-only read-back: every organisation with companies has one root |
