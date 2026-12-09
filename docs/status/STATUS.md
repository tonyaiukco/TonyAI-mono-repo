# Status

Where the project stands, read at the start of every session. The orchestrator rewrites it in place in its own pull requests; it holds no dates (see [releases](releases.md) and the [decisions](../decisions/README.md)) and no narrative.

## Release

- Hosted QA serves `main` at #438 as `ci171-1` (Round 7 PR 1; routing switch on). There is no production environment yet (LP2-04's production part).
- Factor library on QA: the TR erratum (IPCC ordinal 4) and the fire-suppression erratum (IPCC ordinal 5) are live and sealed beside ETKB ordinal 1 and IPCC ordinal 2 (MGO); IPCC ordinals 1 and 3 are withdrawn. Loaded on `ci110-1` (#374).
- Twelve records in review are `calculation_stale` after the errata: refused at approval until the approver returns them and the author saves again.

## In flight

- The QA team's round on specification v2.1 (#374). The owner's own retest passed; the team's result is recorded when it comes.
- QA's real-file acceptance: A1–A15 with the real fuel files and the reader's gate on the 27 golden invoices plus a shared one; no result recorded yet. Checklist: [`docs/uat/v4_qa_handover.md`](../uat/v4_qa_handover.md).
- Bug Report v5, LP4-09: #379 and #381 (items 01–17) live; T1–T9 owed ([follow-ups](../plan/open-questions/2026-12-01-phase3-memberships-and-bulk-upload.md)). Its groups A (#383) and B (#388) are live, the rest of B closed (D-20261202-02); item 27 waits for the owner (Owed).
- Phase 3 Fixes v3, the QA team's 17 items ([D-20261204-01](../decisions/log/2026-12.md#d-20261204-01)): merged as #400–#407; [follow-ups](../plan/open-questions/2026-12-04-phase3-fixes-v3.md).
- Phase 3 Round 2 (items 18–29; 24 deferred): #411, #412, #414 live; rulings D-20261206-01 to -04. Follow-ups: [PR2](../plan/open-questions/2026-12-06-phase3-round2-pr2.md), [PR3](../plan/open-questions/2026-12-06-phase3-round2-pr3.md).
- Phase 3 Round 3 (items 20–23, 26, 28, 30): #416, #419, #418 live; [D-20261206-05](../decisions/log/2026-12.md#d-20261206-05); [follow-ups](../plan/open-questions/2026-12-06-phase3-round3.md).
- Phase 3 Rounds 4 and 5 (items 31–39): #423, #425, #426 live; rulings D-20261207-01 and -02; follow-ups: [PR 1](../plan/open-questions/2026-12-07-phase3-round5-pr1.md), [PR 2](../plan/open-questions/2026-12-08-phase3-round4-round5-pr2.md).
- Phase 3 Round 6: #428–#434, #437 live; rulings D-20261209-01 to -03; follow-ups: [PR 1](../plan/open-questions/2026-12-09-phase3-round6-pr1.md), [PR 2](../plan/open-questions/2026-12-09-phase3-round6-pr2.md), [PR 3](../plan/open-questions/2026-12-09-phase3-round6-pr3.md).
- Phase 3 Round 7 (items 42–45): #438 live (PR 1 of 3: contracts, schema); D-20261210-01, -02; [follow-ups](../plan/open-questions/2026-12-10-phase3-round7-pr1.md).
- Cards in progress: LP4-09 (Bug Report v5), LP4-08 (the v4 sprint: merged, QA acceptance open), LP2-04 (production part owed), LP3-04, LP4-05, LP0-02. Rows: [backlog](../plan/backlog.md).

## Owed

- **QA:** the T1–T9 round with the real 2025 fuel files (held outside the repository) on `ci142-2`.
- **QA:** Round 3's retest of items 20, 21, 22, 23, 26, 28 and 30 from #418's checklist; S7 stays open.
- **QA:** Rounds 4 and 5's retest (items 31–39), once the owner settles the company declarations (entry is refused outside a year's declaration); #425's four owner checks are in its [follow-ups](../plan/open-questions/2026-12-08-phase3-round4-round5-pr2.md).
- **QA:** Round 6's retest (items 40, 41) on `ci171-1`, routing switch on.
- **Owner:** before Round 7 PR 3, the first customer masterkey of a personnel-created organisation ([F4](../plan/open-questions/2026-12-10-phase3-round7-pr1.md)).
- **Owner/QA:** Round 2 S7, S9, S11 answered from QA data in #412; S11's legacy items: run `pnpm onboarding routing` as a dry run on QA (owner-authorised) before any reconciliation.
- **Owner:** phase3 follow-up 27 (a disabled central reporter's records), after talking with the team: who receives a draft, which records move, whether a grant withdrawal counts ([open question](../plan/open-questions/2026-12-01-phase3-memberships-and-bulk-upload.md)).
- **Owner:** when LP5-02 (the external penetration test and the lawyer) is planned ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)).
- **Owner:** LP2-04's production part, which G5 requires: the production domain name, a separate Supabase Cloud project, verified-domain email, zero demo rows.
- **Owner:** a trial database-plus-Storage restore in an isolated Supabase project (LP5-03).
- **Owner:** LP0-02's D20, D21 and D23 are provisional on legal review; D24 (the lawyer) and D08 (certificates) are open.
- **Counsel:** item 18's approved TR/EN notice text and the ruling on a separate explicit consent; the notice gate stays closed until then.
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
