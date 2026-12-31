# Launch plan

What the pilot is, the gates it passes in order, what each gate requires and whether it is met, the long-lead items, and the questions that block a launch. Task cards and their state are in the [backlog](backlog.md); how work is assigned and handed off is in the [execution rules](execution-rules.md).

**No target dates.** The owner keeps the schedule outside the repository, because it moves with the test results ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)). This file states order and content only; decisions are cited by identifier ([index](../decisions/README.md)). When timing matters, ask the owner.

## Scope

One real holding company, with its subsidiaries and applicable locations ([D-20260921-01](../decisions/log/2026-09.md#d-20260921-01)). Scope 1 and 2 complete, including mobile combustion and refrigerants, on authoritative Türkiye factors; UK factors are out of the pilot ([D-20261105-01](../decisions/log/2026-11.md#d-20261105-01)). A Turkish and English UI. All four roles — `masterkey`, `super_admin`, `standard_user`, `auditor` (`USER_ROLES` in `packages/shared-types`). Onboarding without database edits. Account mail includes invitations, password resets and [membership notices](../architecture/security.md). Workflow notifications remain post-pilot (LP7-05).

Changes 01–09 and 15 of the [product package plan](product-package-plan.md) are added before G6 ([D-20261230-03](../decisions/log/2026-12.md#d-20261230-03), [D-20261231-04](../decisions/log/2026-12.md#d-20261231-04)).

Out of scope: Scope 3, suppliers, report sharing, analytics, dark mode, extra report templates and workflow notification emails. A Scope 3 record stays recordable and is shown separately and labelled, outside the main total ([D-20261109-01](../decisions/log/2026-11.md#d-20261109-01)). The full scope and the architectural rules are in [execution rules § B2](execution-rules.md#b2-fixed-pilot-scope-and-architectural-rules).

## Order of the remaining milestones

The owner's order: **the pilot, a second launch, G5, go-live** ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)). What the pilot and the second launch require beyond G4 is the owner's to state; until then, the gates below and the cards' own dependencies apply.

## Gates, in order

Each gate closes a launch phase (LP0–LP7, [execution rules § B4](execution-rules.md#b4-phase-overview-and-dependency-map)). Its full wording and evidence stay with its phase in the [backlog](backlog.md).

0. **G0 — assignable, agreed work.** Requires LP0-01 complete, each dispatched task holding the LP0-02 decisions it needs, and long-lead approvals tracked. **Open:** no record that it was met. LP0-01 is DONE; LP0-02 is IN_PROGRESS — D01–D23 decided as recommended ([D-20260929-01](../decisions/log/2026-09.md#d-20260929-01)), D20, D21 and D23 provisional on legal review, D24 (the lawyer) and D08 (certificates) open.
1. **G1 — integrity demonstrated.** Requires every LP1 acceptance criterion to pass on integrated code, with real-database tests for concurrency and rollback. **Met** on the close-out's merge; its accepted findings are item 10 of [D-20261109-01](../decisions/log/2026-11.md#d-20261109-01).
2. **G2 — labelled staging works.** Requires repeatable labelled staging (LP2-01 to LP2-03; LP2-04 feeds G5, not G2). **Met on hosted QA** ([D-20261108-01](../decisions/log/2026-11.md#d-20261108-01); evidence in [runbook 11](../../infra/runbooks/11-qa-hosted.md#g2-closure-2026-11-08)). It does not imply production readiness: no real customer inventory before the production gate.
3. **G3 — downstream contracts stable.** Requires contracts with identifiable commits and agreed examples. **Met** (#292; the examples agreed in item 9 of [D-20261109-01](../decisions/log/2026-11.md#d-20261109-01)).
4. **G4 — complete agreed pilot scope.** Requires every LP4 card's acceptance with real authoritative pilot examples. **Met, on the owner's word** ([D-20261124-02](../decisions/log/2026-11.md#d-20261124-02)).
5. **G5 — production go/no-go evidence.** Ten checks ([backlog, LP5-04 and G5](backlog.md#lp5-04--release-manifest-and-operational-handover)): G1–G4 on the integrated candidate; atomic mutation and concurrency tests on PostgreSQL; reviewed sources and no production demo path; reconciled totals, coverage, boundary and issued artefacts; tenant isolation, the four-role lifecycle and TR/EN/year semantics; release containers, migration and rollback; the production environment (LP2-04) from versioned configuration with verified-domain email and zero demo rows; capacity and database-plus-Storage recovery; product/domain acceptance and operational handover; the owner's approval to open the candidate. **Open.** LP5-02 — the external penetration test and the lawyer's work — is out of G5 and will be planned later, and with it the check "Security findings closed/retested; privacy/retention decisions recorded" ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)). Tenant isolation stays in G5 through the project's own tests.
6. **G6 — pilot validated.** Requires one customer live and the first reporting close signed off by the pilot owner, with explicit conditions for GA (LP6-01, LP6-02). **Open.**

After G6, LP7 (post-pilot expansion) leads to **G7**, a separately agreed GA scope.

## Long-lead items

None of these depends on code; each can hold up a milestone on its own.

1. **Factor licensing.** The Türkiye package is loaded (LP4-02). AIB residual-mix reuse terms matter only for market-based Scope 2, which is post-pilot (LP7-09).
2. **A lawyer** for the privacy policy, the terms of service and the DPAs/SCCs with the named processors — Supabase, Microsoft Azure (Azure Communication Services Email included) and Sentry. Part of LP5-02, planned later ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)).
3. **The external penetration-test vendor.** Part of LP5-02, planned later.
4. **The production domain name.** Settled: production is open on `app.tonyai.io` and `api.tonyai.io` (LP2-04, done).

## Launch-blocking open questions

Triaged out of the open questions; everything not named here is post-pilot or an accepted limitation.

- **Right-to-erasure against the append-only `audit_log`** — the one that can force a schema change. It belongs to LP5-02 and leaves G5 with it; whether it gates go-live is the owner's to say ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)).
- Closed: the unpaginated record list (LP4-05); segregation of duties for `super_admin`, a non-author submitting someone else's draft, and a rejected record stranded in a locked period (D01–D03, built in LP1-01); `normalize()` being category-blind and the volume→energy conversion belonging in the versioned factor table (LP3-03, #152, #153); the e2e suite as a merge gate (accepted as D22, enforced by LP2-02's release gate).

## Working rule

The owner separately approved LP4-10 changes 01–09 and 15 before G6 ([D-20261230-03](../decisions/log/2026-12.md#d-20261230-03), [D-20261231-04](../decisions/log/2026-12.md#d-20261231-04)). Changes 10–14 are not in scope yet. Until G6 (the pilot is validated), a review finding on a shipped feature is fixed when it is a correctness, security or data-integrity defect; otherwise it is filed in the [open questions](open-questions/README.md) of its package and the critical path continues. Review the [backlog](backlog.md) ledger at each gate. Do not compress security, recovery or UAT gates to keep to a schedule; model output speed does not remove review, integration, human decisions or external dependencies.
