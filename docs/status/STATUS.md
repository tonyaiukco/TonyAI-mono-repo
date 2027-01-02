# Status

Where the project stands, read at the start of every session. The orchestrator rewrites it in place in its own pull requests; it holds no dates (see [releases](releases.md) and the [decisions](../decisions/README.md)) and no narrative.

## Release

- Latest read-back releases ([releases](releases.md)): production `p4-1` on `app.tonyai.io` (#491; LP2-04 accepted), released by hand ([runbook 17](../../infra/runbooks/17-production-deploy.md)); hosted QA serves #503 as `gas31-1` (routing and the gas rule on).
- Production's app settings change through a reviewed file and an approved run ([D-20261225-04](../decisions/log/2026-12.md#d-20261225-04)). One copy of the web app now stays running.
- Factor library on QA: the TR erratum (IPCC ordinal 4) and the fire-suppression erratum (IPCC ordinal 5) are live and sealed beside ETKB ordinal 1 and IPCC ordinal 2 (MGO); IPCC ordinals 1 and 3 are withdrawn. Loaded on `ci110-1` (#374).
- Twelve records in review are `calculation_stale` after the errata: refused at approval until saved again; waits for the new specification.

## In flight

- LP4-10, product package v1.1: the [plan](../plan/product-package-plan.md) is approved and revised ([D-20261231-01](../decisions/log/2026-12.md#d-20261231-01) to -10). Scope before G6: 01–09 and 15. 10–12 and 14 wait for documents, 13 for provider and privacy decisions.
- LP4-10 change 01 (company selection, #499) is live on QA ([follow-ups](../plan/open-questions/2026-12-30-company-selection.md)).
- LP4-10 change 02 (natural gas v3.1, #502) is live on QA with its rule on ([follow-ups](../plan/open-questions/2026-12-31-natural-gas-v31.md)); no approved record changed. Production has neither.
- **Open exception:** change 02's migration lets one operator command rewrite approved 2026 gas figures past TA001 ([D-20261231-01](../decisions/log/2026-12.md#d-20261231-01)). Change 03 removes it after the runs in QA and production ([D-20261231-06](../decisions/log/2026-12.md#d-20261231-06)).
- QA: every round counts as done for now, Rounds 3–7 and O7 retests included ([D-20261230-02](../decisions/log/2026-12.md#d-20261230-02)).
- Done is not passed: no result was given, so no pass is claimed. A finding in the new documents reopens its item; the findings go to LP4-10.
- LP4-09, Phase 3 (Bug Report v5, Fixes v3, Rounds 2–7, O7 sections 1–2): merged and live on QA (#379–#452).
- Item 24 is deferred; item 27 is cancelled ([D-20261214-01](../decisions/log/2026-12.md#d-20261214-01)). O7 section 3 (the assistant) waits for the provider and the KVKK ruling.
- Phase 3 follow-ups: one file per PR in the [open-questions index](../plan/open-questions/README.md).
- Cards in progress: LP4-09, LP3-04, LP4-05, LP0-02. Rows: [backlog](../plan/backlog.md).

## Owed

- **Authors on QA:** the invoice unit of four open gas records.
- **Owner/QA:** try company selection on QA (change 01): a super admin opens a company below the assigned one.
- **Product manager and reviewer:** the open answers and documents in the plan's [register](../plan/product-package-plan.md#pending-decision-register).
- **Owner:** QA's real-file round (T1–T11) is finished, but whether it passed is not recorded; the two removals of [D-20261202-02](../decisions/log/2026-12.md#d-20261202-02) wait for that word.
- **Owner:** on QA, a personnel row for the staff screen, then the test organisation's deletion after a fresh preview (item 45.6).
- **Owner/QA:** the cause of S7 and #425's data checks ([follow-ups](../plan/open-questions/2026-12-08-phase3-round4-round5-pr2.md)).
- **Owner/QA:** Round 2 S7, S9, S11 answered from QA data in #412; S11's legacy items: run `pnpm onboarding routing` as a dry run on QA (owner-authorised) before any reconciliation.
- **Owner:** whether production's storage cleanup hold is released: eleven due deletions wait behind it, and new ones queue ([follow-ups](../plan/open-questions/2026-12-16-lp2-04-production-foundation.md)).
- **Owner:** when LP5-02 (the external penetration test and the lawyer) is planned ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)).
- **Owner:** renew QA's SMTP password before the expiry [runbook 05](../../infra/runbooks/05-rotation.md) records.
- **Owner:** a trial database-plus-Storage restore in an isolated Supabase project (LP5-03).
- **Owner:** LP0-02's D20, D21 and D23 are provisional on legal review; D24 (the lawyer) and D08 (certificates) are open.
- **Counsel:** item 18's approved TR/EN notice text and the ruling on a separate explicit consent; the notice gate stays closed until then.
- **Reviewer:** two go-live pack documents are not in the repository, the Developer Handoff Index and the Program Roadmap ([open question](../plan/open-questions/2026-11-30-go-live-readiness-review-rev-3-against-the-repository.md)).

## Next

- LP4-10: change 03 (its removal of the exception waits), then 04, 09, 05, 15, 06, 07, 08. Change 02 on production by [runbook 18](../../infra/runbooks/18-gas-recalculation.md), on the owner's word.
- LP5-01 (integrated regression and sign-off), LP5-03 (capacity and recovery) and LP5-04 (release manifest and handover) toward G5, without LP5-02.
- Then LP6-01 (controlled opening) and LP6-02 (first close and pilot review).

## Sequence

The pilot, a second launch, G5, go-live — the owner's order ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)); the owner keeps the dates. Gates and what each requires: [launch plan](../plan/launch-plan.md).

## Where to look

- A task: its card in the [backlog](../plan/backlog.md); how to work it: the [execution rules](../plan/execution-rules.md).
- A decision: find its row in the [decision index](../decisions/README.md) and open that one entry, never a whole log.
- Review follow-ups: the [open-questions index](../plan/open-questions/README.md), then the one group file of the package.
- Releases: [releases.md](releases.md). Every document: [`docs/README.md`](../README.md). History: the tag `planning-file-final`.
