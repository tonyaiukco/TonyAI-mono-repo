# Status

Where the project stands, read at the start of every session. The orchestrator rewrites it in place in its own pull requests; it holds no dates (see [releases](releases.md) and the [decisions](../decisions/README.md)) and no narrative.

## Release

- Production is open on `app.tonyai.io` (`p4-1`; LP2-04 accepted) and released by hand ([runbook 17](../../infra/runbooks/17-production-deploy.md)). Hosted QA serves the same source as `ci216-1` (routing switch on).
- Production's app settings change through a reviewed file and an approved run ([D-20261225-04](../decisions/log/2026-12.md#d-20261225-04)). One copy of the web app now stays running.
- Factor library on QA: the TR erratum (IPCC ordinal 4) and the fire-suppression erratum (IPCC ordinal 5) are live and sealed beside ETKB ordinal 1 and IPCC ordinal 2 (MGO); IPCC ordinals 1 and 3 are withdrawn. Loaded on `ci110-1` (#374).
- Twelve records in review are `calculation_stale` after the errata: refused at approval until saved again; waits for the new specification.

## In flight

- Specification v2.1 (#374): live; the owner's retest passed, QA's round is closed (D-20261225-11). The owner brings a new calculation specification, a new bug list and the Scope 3 documents.
- QA's acceptance of the v4 sprint, no result recorded yet: the real-file tests and a short screen pass; the invoice reader waits until the assistant is on. Checklist: [`docs/uat/v4_qa_handover.md`](../uat/v4_qa_handover.md).
- Bug Report v5, LP4-09: #379 and #381 (items 01–17) live; T1–T11 owed ([follow-ups](../plan/open-questions/2026-12-01-phase3-memberships-and-bulk-upload.md)). Its groups A (#383) and B (#388) are live; item 27 is cancelled (D-20261214-01).
- Phase 3 Fixes v3, QA's 17 items ([D-20261204-01](../decisions/log/2026-12.md#d-20261204-01)): #400–#407; [follow-ups](../plan/open-questions/2026-12-04-phase3-fixes-v3.md).
- Phase 3 Rounds 2–5 (items 18–39; 24 deferred): #411–#426 live; D-20261206-01 to -05, D-20261207-01, -02; follow-ups per PR in the [open-questions index](../plan/open-questions/README.md).
- Phase 3 Round 6: #428–#434, #437 live; D-20261209-01 to -03; follow-ups: [PR 1](../plan/open-questions/2026-12-09-phase3-round6-pr1.md), [PR 2](../plan/open-questions/2026-12-09-phase3-round6-pr2.md), [PR 3](../plan/open-questions/2026-12-09-phase3-round6-pr3.md).
- Phase 3 Round 7 (items 42–45): #438, #440, #442–#445, #447, #448 live; D-20261210-01, -02, -04; follow-ups: [PR 1](../plan/open-questions/2026-12-10-phase3-round7-pr1.md), [PR 3](../plan/open-questions/2026-12-10-phase3-round7-pr3.md).
- O7, dashboard completeness and location closure (brief sections 1–2): #450–#452 live; [D-20261215-01](../decisions/log/2026-12.md#d-20261215-01); [follow-ups](../plan/open-questions/2026-12-15-o7-dashboard-completeness.md). Section 3 (the assistant) waits for the provider and KVKK ruling.
- Cards in progress: LP4-09, LP4-08 (QA open), LP3-04, LP4-05, LP0-02. Rows: [backlog](../plan/backlog.md).

## Owed

- **QA:** T1–T11 with the real 2025 fuel files ([list](../uat/v4_qa_handover.md#row-9-the-real-file-tests)).
- **QA:** Round 3's retest of items 20–23, 26, 28 and 30 (#418's checklist); S7 stays open.
- **QA:** Rounds 4 and 5's retest (items 31–39), once the owner settles the company declarations (entry is refused outside a year's declaration); #425's four owner checks are in its [follow-ups](../plan/open-questions/2026-12-08-phase3-round4-round5-pr2.md).
- **QA:** the retest of Round 6 (items 40, 41) and Round 7 (42–45).
- **QA/Owner:** O7 acceptance; eight approval-dependent steps need the owner's written report.
- **Owner:** on QA, a personnel row for the staff screen, then the test organisation's deletion after a fresh preview (item 45.6).
- **Owner/QA:** Round 2 S7, S9, S11 answered from QA data in #412; S11's legacy items: run `pnpm onboarding routing` as a dry run on QA (owner-authorised) before any reconciliation.
- **Owner:** whether production's storage cleanup hold is released: eleven due deletions wait behind it, and new ones queue ([follow-ups](../plan/open-questions/2026-12-16-lp2-04-production-foundation.md)).
- **Owner:** when LP5-02 (the external penetration test and the lawyer) is planned ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)).
- **Owner:** renew QA's SMTP password before the expiry [runbook 05](../../infra/runbooks/05-rotation.md) records.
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
