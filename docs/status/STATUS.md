# Status

Where the project stands, read at the start of every session. The orchestrator rewrites it in place in its own pull requests; it holds no dates (they are in [releases](releases.md) and the [decisions](../decisions/README.md)) and no narrative (that is in the pull requests).

## Release

- Hosted QA serves `main` at #415 as revision `ci150-1` (Round 2 PR3, #414, and the owner-check budget, #415). There is no production environment yet (LP2-04's production part).
- Factor library on QA: the TR erratum (IPCC ordinal 4) and the fire-suppression erratum (IPCC ordinal 5) are live and sealed beside ETKB ordinal 1 and IPCC ordinal 2 (MGO); IPCC ordinals 1 and 3 are withdrawn. Loaded on `ci110-1` (#374).
- Twelve records in review (ten submitted, two under review) are `calculation_stale` after the errata: each is refused at approval, and its approver returns it so the author saves it again.

## In flight

- The QA team's round on specification v2.1 (#374). The owner's own retest passed; the team's result is recorded when it comes.
- QA's real-file acceptance: A1–A15 with the real fuel files and the reader's gate on the 27 golden invoices plus a shared one; no result recorded yet. Checklist: [`docs/uat/v4_qa_handover.md`](../uat/v4_qa_handover.md).
- Bug Report v5 (Phase 3), LP4-09: `phase3-organisation-and-review-fixes` (items 02, 04, 06–10, 17) merged (#379).
- LP4-09's second change, `phase3-memberships-and-bulk-upload` (items 01, 03, 05, 11–16): merged (#381) and live on QA; QA's T1–T9 round with the real files is owed (Owed; [follow-ups](../plan/open-questions/2026-12-01-phase3-memberships-and-bulk-upload.md)).
- Group A of those follow-ups (`phase3-follow-ups-group-a`; items 5, 6, 11a–c, 18, 24–26 and an intensity 502): merged (#383) and live on QA as `ci119-3`.
- Group B (`phase3-follow-ups-group-b`; items 14, 19, 28; [D-20261202-01](../decisions/log/2026-12.md#d-20261202-01)): merged (#388) and live on QA as `ci124-1`, with one read-policy migration.
- Phase 3 Fixes v3, the QA team's 17 items ([D-20261204-01](../decisions/log/2026-12.md#d-20261204-01)): merged as #400–#407; open notes in its [follow-ups](../plan/open-questions/2026-12-04-phase3-fixes-v3.md).
- Phase 3 Round 2 (items 18–29; 24 deferred): PR1–PR3 (#411, #412, #414) merged, live on QA as `ci150-1`; item 18's notice waits for counsel. Follow-ups: [PR2](../plan/open-questions/2026-12-06-phase3-round2-pr2.md), [PR3](../plan/open-questions/2026-12-06-phase3-round2-pr3.md).
- Round 2 rulings: [D-20261206-01](../decisions/log/2026-12.md#d-20261206-01) to [D-20261206-04](../decisions/log/2026-12.md#d-20261206-04) (reporter tile, upload disclosure, year closure and leakage, the PR3 review).
- The rest of group B is closed, tied to its work or external ([D-20261202-02](../decisions/log/2026-12.md#d-20261202-02)); item 27 waits for the owner (Owed).
- The three carried-over standard-user accounts on hosted QA need no conversion: a role is now held per company ([D-20261201-05](../decisions/log/2026-12.md#d-20261201-05)).
- Cards in progress: LP4-09 (Bug Report v5), LP4-08 (the v4 sprint: every package's pull request merged, QA acceptance open), LP2-04 (QA part done; production deferred), LP3-04, LP4-05, LP0-02. Rows: [backlog](../plan/backlog.md).

## Owed

- **QA:** the T1–T9 round with the real 2025 fuel files (held outside the repository) on `ci142-2`; its result is recorded when it comes.
- **Owner/QA:** Round 2 S7, S9, S11 answered from QA data in #412; S11's legacy items: run `pnpm onboarding routing` as a dry run on QA (owner-authorised) before any reconciliation.
- **Owner:** phase3 follow-up 27 (a disabled central reporter's records), after talking with the team: who receives a draft, which records move, whether a grant withdrawal counts ([open question](../plan/open-questions/2026-12-01-phase3-memberships-and-bulk-upload.md)).
- **Owner:** when LP5-02 (the external penetration test and the lawyer) is planned ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)).
- **Owner:** LP2-04's production part, which G5 requires: the production domain name, a separate Supabase Cloud project, verified-domain email, zero demo rows.
- **Owner:** a trial database-plus-Storage restore in an isolated Supabase project (LP5-03).
- **Owner:** LP0-02's D20, D21 and D23 are provisional on legal review; D24 (the lawyer) and D08 (certificates) are open.
- **Counsel:** item 18's approved TR/EN notice text and the ruling on a separate explicit consent; the notice gate stays closed until then.
- **Owner/Arda:** item 21's S4, an authorised count of the target library's rows by release status ([open question](../plan/open-questions/2026-12-06-phase3-round2-pr3.md)).
- **Reviewer:** two go-live pack documents are not in the repository, the Developer Handoff Index and the Program Roadmap ([open question](../plan/open-questions/2026-11-30-go-live-readiness-review-rev-3-against-the-repository.md)).

## Next

- LP5-01 (integrated regression and sign-off), LP5-03 (capacity and recovery) and LP5-04 (release manifest and handover) toward G5, without LP5-02.
- Then LP6-01 (controlled opening) and LP6-02 (first close and pilot review).

## Sequence

The pilot, a second launch, G5, go-live — the owner's order ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)); the owner keeps the dates. Gates and what each requires: [launch plan](../plan/launch-plan.md).

## Where to look

- A task: its card in the [backlog](../plan/backlog.md); how to work it: the [execution rules](../plan/execution-rules.md).
- A decision: find its row in the [decision index](../decisions/README.md) and open that one entry, never a whole log.
- Review follow-ups: the [open-questions index](../plan/open-questions/README.md), then the one group file of the package.
- Releases: [releases.md](releases.md). Every document: [`docs/README.md`](../README.md). History: the tag `planning-file-final`.
