# Backlog

Task cards and their state. The orchestrator is the only writer (see [execution rules](execution-rules.md#b3-working-agreement)). A finished card is reduced to one line; its full text is in the tag `planning-file-final` (see [docs/README.md](../README.md#history)).

<!-- Ledger and task cards from docs/roadmap_docs/project_status_roadmap_phases.md lines 300–348 and 487–821, reduced by rule (design D4); Post-pilot lines 1665–1682 verbatim; tag planning-file-final. -->

## Assignment ledger

One row per task card (states and columns defined in [execution rules § B3.4](execution-rules.md#b34-status-and-ownership-protocol)). The orchestrator updates every row and names the owner of each task, itself or Codex ([D-20261107-02](../decisions/log/2026-11.md#d-20261107-02)); it fills owner, base SHA, branch and reservations at dispatch; a card split into several PRs keeps one row.

| Task ID | State | Owner/platform + session | Base → integrated SHA | Branch/worktree | Reserved files + test stack | Dependency/decision | Evidence / next action |
|---|---|---|---|---|---|---|---|
| LP0-01 | DONE | Owner (coordinator) | `aa47e1f` | — | — | — | #138 |
| LP0-02 | IN_PROGRESS | Owner; Codex drafts (Claude Code until 2026-10-28) | `aa47e1f` | `test/lp0-03-postgres-harness` (decisions only) | — | LP0-01 | D01–D23 decided as recommended 2026-09-29 (Decisions log) — releases LP1-01, LP3-01, LP3-03, LP1-03. Open: D24's lawyer (the carbon reviewer's check and D05 are met in G4's run, Decisions 2026-11-24), D08's certificate question; D20/D21/D23 provisional on legal review |
| LP0-03 | DONE | Claude Code | `aa47e1f` → `7d40dbf` (#140) | — | — | — | #140 |
| LP1-01 | DONE | Claude Code | `7d40dbf` → `8a7a296` (#142) | — | — | — | #140, #142, #146, #148 |
| LP1-02 | DONE | Claude Code | `8a7a296` → `f14c81f` (#144) | — | — | — | #142, #143, #144 |
| LP1-03 | DONE | Claude Code | `f14c81f` → `e48138a` (#147) → `bbb51b4` (#149, Codex: offline staging handoff) | — | — | — | #141, #142, #143, #144, #147, #149, #186 |
| LP1-04 | DONE | Codex | `f14c81f` → `2c18a83` (#150) | — | — | — | #133, #150 |
| LP2-01 | DONE on the hosted route (G2, 2026-11-08; the self-hosted route was retired by D-20261210-03) | Codex (cloud worker) | `aa47e1f` → `40ed0f9` (#139) → `f8a3580` (#141) | — | — | — | #139, #141; the retired route: #175–#244 |
| LP2-02 | DONE (G2, 2026-11-08) | Codex | `8a7a296` → `87171bc` (#143); `5f7a97b` → `5a5d7f3` (#187, CI's database image pinned and verified); `5a5d7f3` → `40b9a28` (#189, CI's image pulls authenticated) | — | — | — | #141, #143, #187, #189, #268, #269 |
| LP2-03 | DONE (G2, 2026-11-08) | Codex | `f14c81f` → `03e2648` (#145) | — | — | — | #143, #145; the retired route: #175–#207 |
| LP2-QT | DONE (re-scoped by the owner, 2026-10-28) | Claude Code (main session) | `42f5c07` → `c95d39e` (#249, PR-T0) | — | — | — | #249 |
| LP2-HQ | DONE (L9 COMPLETE; **L10 CLOSED 2026-11-07**, #286; **G2 MET 2026-11-08**; recovery continues as LP5-03) | Claude Code (orchestrator from 2026-11-07, rule 7; assigns tasks to Codex); coordinated L10 2026-11-04 → 2026-11-07; owner/Claude deployment | #268 `3395b50`; #269 `bdf7646` | — | — | — | #268, #269, #286, #288 |
| LP2-04 | DONE (owner-accepted 2026-12-25, [D-20261225-03](../decisions/log/2026-12.md#d-20261225-03)) | Claude Code with the owner; Codex (production tooling) | `8fc3a9a` (#294, QA part); `6f4b0830` (#488, production) | — | — | — | #294, #454–#488 |
| LP2-05 | DONE (2026-12-02) | Codex (handed over by the owner, [D-20261202-03](../decisions/log/2026-12.md#d-20261202-03)) | `14eb987d` → `a09b3fec` (#391, E2E and local feedback); `14eb987d` → `6a195647` (#390, CI and integration); `6a195647` → `fde5259c` (#392, target evaluation) | `chore/lp2-05-e2e-feedback`, `chore/lp2-05-ci-feedback`, `chore/lp2-05-evaluation` (merged) | — | LP2-02; D-20261202-03 | OpenSpec `optimize-test-feedback` (18 tasks) done and archived. Full serial E2E keeps all 360 case IDs; focused and HTTP-only profiles in docs/development/testing.md. One full main run took 22m32s against the 20-minute tuning target; serial CI kept and the shard pilot waived (D-20261202-03) |
| LP3-01 | DONE | Claude Code (Codex lane, one-tool week) | `f95957c` → `f3f0ac8` (#155) | — | — | — | #155, #208 |
| LP3-02 | DONE | Codex; Claude Code from 2026-10-15 (Codex lane, Decisions; P2-c, N1) | `da312d4` → `9b13101` (#161, PR A); `84abcdb` → `2e498e9` (#167, read routes); `ca22272` → `e7981db` (#168, into #167's branch) → `b3b4265` (#170, onto `main`); `42301b7` → `7457c93` (#173, P2-c, Claude Code); `8f5e69b` → `a152208` (#201, N1); `d27aed7` → `4df3cf5` (#204, N1's e2e test) | — | — | — | #157, #160, #161, #167, #168, #170, #173, #201, #204 |
| LP3-03 | DONE | Claude Code | `34517bd` → `b5fafa5` (#152, PR A) → `a07c8db` (#153, PR B) | — | — | — | #151, #152, #153, #154 |
| LP3-03-prep | DONE | Codex | `34517bd` → `f3fa489` (#151) | — | — | — | #151, #154 |
| LP3-03-fu | DONE | Claude Code (Codex lane, one-tool week) | `a07c8db` → `f95957c` (#154) | — | — | — | #154 |
| LP3-03-oq14 | DONE | Claude Code | `f3f0ac8` → `2afd2a1` (#156) → `372d802` (#158) | — | — | — | #156, #158 |
| LP3-04 | IN_PROGRESS | Codex (PR A); Claude Code from 2026-10-15 (PR B, the write path, PR C, PR D) | `84abcdb` → `269640d` (#166, contract); `7457c93` → `7955c53` (#174); `fc9f50b` → `9eb7d51` (#177); `9eb7d51` → `a4b02df` (#179); `83715fe` → `5f7a244` (#182, the capture); `b4802cc` → `8f5e69b` (#198, the issuance) | — | — | LP0-02, LP3-03 | Every pull request is merged. Left: retention versus erasure of issued outputs, which stays with LP5-02 (the card below) |
| LP4-01 | DONE | Claude Code (from 2026-10-10) | `0e12361` → `f6bd1dc` (#159, PR A); `9b13101` → `1baaee5` (#162, PR B) | — | — | — | #159, #162, #163 |
| LP4-02 | DONE (2026-11-24; owner, Decisions 2026-11-24 (second)) | Claude Code from 2026-11-05 (owner; OpenSpec `lp4-02-tr-factor-package`, PR1–PR5); Codex 2026-10-28 → 11-05; Claude Code 2026-10-11 → 10-28 | `1baaee5` → `84abcdb` (#164, PR A); `84abcdb` → `2ed5dea` (#169, PR B1); `b3b4265` → `42301b7` (#172, PR B2); `7955c53` → `fc9f50b` (#176, W12's (27), (29), (33)); OpenSpec PR2 #275 merged at `9f65d26`; PR3 #280 merged at `8b9eb50`; PR4 #281 merged at `dab4339`; PR5 #282 merged at `9c6f70a` | — | — | — | #164, #169, #171, #172, #176, #275, #280, #281, #282 |
| LP4-03 | DONE | Claude Code (Codex lane, Decisions 2026-10-15; plan 2026-10-24, K1–K13; PR C D1–D10) | `d90438a` → `3618f66` (#211, PR A); `3618f66` → `bcc6f07` (#212, PR B); `bcc6f07` → `5a7cab2` (#214, PR C) | — | — | — | #211, #212, #214 |
| LP4-04 | DONE (2026-11-24; owner, Decisions 2026-11-24 (second)) | Codex; Claude Code for the first slice and slice 2 (Codex lane, Decisions 2026-10-24: K1, M9) | `84abcdb` → `e129176` (#165); `3d2ee03` → `3b580df` (#208, first slice); `cc74bd7` → `e668bbd` (#217, slice 2 PR A); `e668bbd` → `5e192a9` (#220, slice 2 PR B); `5e192a9` → `d8e6a8b` (#222, slice 2 PR C) | — | — | — | #165, #208, #217, #220, #222, #260 |
| LP4-05 | IN_PROGRESS | Codex; Claude Code for PR C | `f3f0ac8` → `0e12361` (#157, PR A); `f6bd1dc` → `da312d4` (#160, PR B); `d27aed7` → `d90438a` (#209, PR C); `0f0bb9a` (#202) | — | — | LP2-02, LP1-01/02 | Every pull request is merged. Left: load acceptance on Azure, capacity qualification and F13's evidence, which belong to LP5-03 |
| LP4-06 | DONE (2026-11-23) | Claude Code | `26db565` → `e4637dfa` (#342) | — | — | — | #338, #340, #342 |
| LP4-07 | DONE (2026-11-23) | Claude Code | `4d65e431` → `4e27fdb6` (#344); `a7d31812` → `b0fe9a92` (#346) | — | — | — | #344, #346 |
| LP4-08 | DONE (2026-12-30; owner, [D-20261230-01](../decisions/log/2026-12.md#d-20261230-01)) | Claude Code; Codex for WP2, WP4 and WP10 PR A's first commit | #355–#374 | — | — | the v4 documents; Decisions 2026-11-24 (third), (fourth) | Packages 1–10 merged and live on QA (WP11 dropped); QA's tests done, their findings come with the owner's new bug list. The sprint's plan and package ledger: [`Pilot_launch_v4.md`](Pilot_launch_v4.md) (archive) |
| LP4-09 | IN_PROGRESS | Claude Code; Codex for Phase 3 Fixes v3, Round 2 PR 3 and Rounds 3–7, reviewed by Claude Code (owner, D-20261204-01) | #379, #381, #383, #388, #400–#452 | — | — | Bug Report v5; D-20261201-01 to -12; D-20261202-01, -02; D-20261204-01 to -03; D-20261214-01 | Everything is merged and live on QA. Left: the accepted defects among items 46–56, delivered by LP4-10 |
| LP4-10 | IN_PROGRESS | Claude Code | #499, #502 | per change, in the [plan](product-package-plan.md#proposed-prs) | — | [D-20261230-03](../decisions/log/2026-12.md#d-20261230-03) to -08; [D-20261231-01](../decisions/log/2026-12.md#d-20261231-01) to -10; the plan's register | Change 01, company selection, is merged and live on QA. Change 02, natural gas, is merged and live on QA with its rule on; its run is complete there and waits for production. Next: change 03, whose removal of the exception waits for production's run |
| LP5-01 | BACKLOG | Codex (independent QA) | — | — | — | G1, G2, G3, G4 | — |
| LP5-02 | BACKLOG | External vendor; Codex prepares + fixes | — | — | — | G1–G4 for the final assessment | Out of G5; planned later, on the owner's word ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)) |
| LP5-03 | BACKLOG | Claude Code with the owner | — | — | isolated load/restore environment | LP4-05, LP1-02, LP2-03 | — |
| LP5-04 | BACKLOG | Owner + Codex | — | — | — | LP5-01, LP5-03, LP2-04 (not LP5-02, [D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)) | — |
| LP6-01 | BACKLOG | Owner; Codex supports | — | — | — | G5 + user launch approval | — |
| LP6-02 | BACKLOG | Owner | — | — | — | LP6-01 + a real reporting cycle | — |
| LP7-01 | DEFERRED | — (post-pilot) | — | — | — | G6 | — |
| LP7-02 | DEFERRED | — (post-pilot) | — | — | — | G6 | — |
| LP7-03 | DEFERRED | — (post-pilot) | — | — | — | G6 | — |
| LP7-04 | DEFERRED | — (post-pilot) | — | — | — | G6 | — |
| LP7-05 | DEFERRED | — (post-pilot) | — | — | — | G6 | — |
| LP7-06 | DEFERRED | — (post-pilot) | — | — | — | G6 | — |
| LP7-07 | DEFERRED | — (post-pilot) | — | — | — | G6; design `uat2-refrigerant-multigas-design` done (2026-11-13) | Build from the design's draft requirements after G6; the CO2 part may move ahead of the pilot on the owner's word |
| LP7-08 | DEFERRED | — (post-pilot) | — | — | — | G6 | — |
| LP7-09 | DEFERRED | — (post-pilot) | — | — | — | G6; `uat3-decisions` (D7) | — |
## B5. Task cards

Every card states dependencies, suggested owner, edit area, deliverables and acceptance. “Edit area” is a reservation request, not permission to modify every file under it. Record the exact allowed file list at dispatch.

### LP0 — Establish the shared starting point

- **LP0-01 — Baseline and work allocation** — done (#138).

#### LP0-02 — Pilot inventory and governance decisions

- **Depends on:** LP0-01. **Owner:** product/domain lead, with engineering support. **Area:** decision records, source manifest and acceptance scope.
- [ ] List actual pilot sources, gases/fuels, locations, reporting years and evidence obligations; name unsupported or non-applicable sources explicitly.
- [ ] Decide reporting basis, factor-year mapping, base-year/restatement policy, company/site attribution and overlapping monthly/quarterly/annual data.
- [ ] Decide self-approval, non-author submission, rejected records in closed periods, correction procedure and final/partial report meaning.
- [ ] Decide locale input/report-language rules and multi-organisation consultant scope.
- [ ] Start factor licence/source review, privacy/retention review and security-assessment scheduling; name the external decision owners.
- **Done when:** decisions have IDs, dates and accountable owners; unresolved items block only their named dependent tasks. Discovery can continue in parallel; authoritative decisions cannot be invented by an implementation tool.

- **LP0-03 — PostgreSQL integration-test harness** — done (#140).


**G0:** LP0-01 is complete; each dispatched task has the subset of LP0-02 decisions it needs. Long-lead approvals are tracked explicitly.

### LP1 — Protect inventory and evidence integrity

- **LP1-01 — Atomic lifecycle and concurrent-state protection** — done (#142).

- **LP1-02 — Evidence concurrency and recoverable storage operations** — done (#144).

- **LP1-03 — Tenant and administrative invariants** — done (#141, #142, #143, #144, #147, #149, #186).

- **LP1-04 — Verify or finish the XLSX escape follow-up** — done (#133, #150).


**G1:** all LP1 acceptance criteria pass on integrated code. Database-mock tests alone do not close the concurrency/rollback gate. **MET 2026-11-09, on this close-out's merge:** LP1-01…LP1-04 are DONE; the evidence is real-database specs in Integration, the owner privilege check on hosted QA and the accepted findings (Decisions 2026-11-09 (10)). Findings left for later are under Open questions.

### LP2 — Deliver controlled staging

- **LP2-01 — Environment and infrastructure foundation** — done (#139).

- **LP2-02 — Candidate image and CI/deployment path** — done (#187).

- **LP2-03 — Health, observability and staging acceptance** — done (#145).

- **LP2-05 — Test feedback optimisation** — done (#390, #391, #392; [D-20261202-03](../decisions/log/2026-12.md#d-20261202-03)).

- **LP2-04 — Production environment and transactional email** — done (#294, #454–#488; [D-20261225-03](../decisions/log/2026-12.md#d-20261225-03); scope reduced by [D-20261223-02](../decisions/log/2026-12.md#d-20261223-02), whose waived checks were not performed; [follow-ups](open-questions/2026-12-16-lp2-04-production-foundation.md)).

**G2:** repeatable labelled staging is available (LP2-01…LP2-03; LP2-04 is not part of G2 — it feeds G5). **MET 2026-11-08 on hosted QA** ([evidence](../../infra/runbooks/11-qa-hosted.md#g2-closure-2026-11-08)). G2 does not imply G1 or production readiness; keep real customer inventory out until the production gate.

### LP3 — Publish foundations and domain contracts

- **LP3-01 — Localisation and error-code foundation** — done (#155, #208).

- **LP3-02 — Reporting context and year rollover** — done (#157, #160, #161, #167, #168, #170, #173, #201, #204).

#### LP3-03 — Factor model and calculation contracts

- **Depends on:** LP0-02 factor/methodology decisions and a schema reservation. **Owner:** domain/backend worker. **Area:** factors, normalisation, shared contracts and migrations.
- [x] Model gas/fuel dimensions, units, reporting basis, publication/licence provenance and sortable releases. *(G3 audit, 2026-11-09)*
- [x] Replace category-blind conversion assumptions with sourced/versioned inputs and explicit missing-coverage outcomes. *(G3 audit, 2026-11-09)*
- [x] Decide activity identity for multiple fuels/meters before changing uniqueness; preserve legacy snapshots and constraints. *(G3 audit, 2026-11-09)*
- [ ] Publish the factor/import/form contracts and migration compatibility requirements before consumers start implementation. *(contracts published; migration compatibility is recorded only in K2, #151 and #154 — G3 audit, 2026-11-09)*
- **Done when:** contract tests distinguish gas/fuel/basis/version/year; source-independent structural tests pass; historical snapshots stay unchanged. Real factor loading belongs to LP4-02. **Finding:** F01.

#### LP3-04 — Inventory coverage and report-dataset contracts

- **Depends on:** LP0-02 boundary/report decisions and LP3-03's published factor/provenance contract. **Owner:** domain/report worker. **Area:** coverage, report DTOs, applicability/boundary schema.
- [x] Separate review status, inventory coverage and calculation/provenance quality. *(G3 audit, 2026-11-09)*
- [x] Define required sites/categories/periods, effective boundaries, exclusions and overlap attribution. *(G3 audit, 2026-11-09)*
- [ ] Define a consistent `ReportDataset`, issuance identity/fingerprint and final-output retention/reproduction policy. *(#182, #198; retention versus erasure stays with LP5-02 — G3 audit, 2026-11-09)*
- [x] State “Scope 3: not covered” and distinguish an excluded source from a measured zero. *(correctness package, 2026-11-09)*
- **Done when:** examples for one approved record, a mid-year site, missing factors, exclusions and withdrawals have unambiguous expected outcomes; API/DB contracts are integrated for consumers. **Findings:** F04, F05, F15.

**G3:** contracts have identifiable commits and agreed examples. Reserve schema/shared-types work serially; frontend consumers must not maintain hand-written competing DTOs. **MET 2026-11-09 (#292, merge `1bff717`):** commits: LP3-01 `905a4e3`; LP3-02 `3bfd5d8`; LP3-03 `9690786`; LP3-04 `dd19612`, `5b10c50`, `ba0bebc`; amended by LP4-02 `94b5560`, `e240a39`. The owner agreed to the examples (`docs/api/report-datasets.md`, Decisions 2026-11-09 (9)), and the main total is Scope 1 + 2.

### LP4 — Complete the agreed pilot product

- **LP4-01 — Organisation onboarding and user lifecycle** — done (#159, #162, #163).

- **LP4-02 — Authoritative TR factors and missing source forms** — done (#281, #282).

- **LP4-03 — Consistent reports and honest completeness** — done (#211, #212, #214).

- **LP4-04 — Complete TR/EN and current UAT catalogue** — done (#217, #220, #222, #349).

- **LP4-05 — Runtime limits and bounded data access** — all checks met; the ledger row holds its state (IN_PROGRESS) (#157, #160, #202, #209).

- **LP4-06 — Natural gas in kWh (UAT round 3, spec v2.5 §1)** — done (#340, #342).

- **LP4-07 — Self-generation behind the meter, Case A (UAT round 3, spec v2.5 §2)** — done (#344, #346).

#### LP4-08 — UAT round 4: the v4 bug list and increments INC-2.5 to INC-2.9

*(added 2026-11-24; Decisions 2026-11-24 (third))*
- **Depends on:** the owner's five v4 documents (removed on 2026-12-25, see [Removed documents](../README.md#removed-documents)). WP10 needs no real invoice: it is built on synthetic invoice fixtures, and QA runs the reader's gate and acceptance tests on hosted QA with the real invoice set, kept outside the repository (K1 = B, Decisions 2026-11-28). WP9 needs no real file: QA runs its acceptance test with the real files after the deploy (Decisions 2026-11-27 (second); the list is now T1–T11, [D-20261225-06](../decisions/log/2026-12.md#d-20261225-06)).
- **Owner:** Claude Code. **Area, order, schedule, risks and package state:** [`Pilot_launch_v4.md`](Pilot_launch_v4.md) (archive).
- [x] WP1 to WP10 merged and deployed to hosted QA (#355–#372; WP11 was dropped), and specification v2.1 (#374).
- [x] QA's tests on hosted QA, by the owner's statement ([D-20261230-01](../decisions/log/2026-12.md#d-20261230-01)). The invoice reader's run on real invoices waits until the assistant is on ([open question](open-questions/2026-11-30-go-live-readiness-review-rev-3-against-the-repository.md)).
- **Done when:** every package in scope is merged, deployed to hosted QA and handed to the QA group, or is cut with the owner's approval (a slip of one or two days moves the date instead).


#### LP4-09 — Phase 3: Bug Report v5

*(added 2026-12-01; D-20261201-01 to D-20261201-09)*
- **Depends on:** the QA team's Bug Report v5 (17 items, all in go-live scope; the owner's document, not in the repository).
- **Owner:** Claude Code. Two OpenSpec changes, each its own branch and pull request.
- [x] The two changes (#379, #381) and their follow-ups, groups A and B (#383, #388). Item 27, a disabled central reporter's records, is cancelled ([D-20261214-01](../decisions/log/2026-12.md#d-20261214-01)).
- [x] Phase 3 Fixes v3, QA's 17 items (#400–#407; [D-20261204-01](../decisions/log/2026-12.md#d-20261204-01) to -03).
- [x] Rounds 2–5, items 18–39 without 24 (#411–#426), Round 6, items 40–41 (#428–#434, #437) and Round 7, items 42–45 (#438–#448).
- [x] O7, dashboard completeness and location closure (#450–#452; [D-20261215-01](../decisions/log/2026-12.md#d-20261215-01)). The brief's section 3, the assistant, waits for the provider and the KVKK ruling.
- [x] QA's T1–T11 with the real files finished, by the owner's statement ([D-20261230-01](../decisions/log/2026-12.md#d-20261230-01)). Finished is not passed: no result was given, and the removals of [D-20261202-02](../decisions/log/2026-12.md#d-20261202-02) wait for the owner's word that the round passed.
- [x] QA's retests of Rounds 3–7 and O7, counted as done for now; no pass is claimed ([D-20261230-02](../decisions/log/2026-12.md#d-20261230-02)).
- [x] The new bug list sorted: items 46–56 are worked in [LP4-10](#lp4-10--product-package-v11). Follow-ups per package: [open questions](open-questions/README.md).
- **Done when:** QA's results are recorded and no accepted defect is open.

#### LP4-10 — Product package v1.1

*(added 2026-12-30; [D-20261230-03](../decisions/log/2026-12.md#d-20261230-03))*
- **Depends on:** the product manager's development package (outside the repository) and the decisions in the plan's [register](product-package-plan.md#pending-decision-register).
- **Owner:** Claude Code. Scope, order, risks and acceptance of each change: the [product package plan](product-package-plan.md).
- [x] 01 company selection (#499)
- [ ] 02 natural gas, with the one-time recalculation of approved 2026 records
- [ ] 03 record tracking and evidence
- [ ] 04 evidence compliance check
- [ ] 05 monthly tracking and dashboard
- [ ] 06 reporting periods and consumption
- [ ] 07 help and feedback
- [ ] 08 equipment inventory and the annual leakage estimate
- [ ] 09 engine corrections (after 04)
- [ ] 15 year closing only (after 05)
- Changes 10–14 are not in this card's scope yet ([D-20261231-04](../decisions/log/2026-12.md#d-20261231-04)); Scope 3 stays LP7-01.
- **Done when:** changes 01–09 and 15 are merged, live on hosted QA and accepted by the owner.

**G4:** LP4 tasks meet their acceptance criteria with real authoritative pilot examples. Final UI/export verification follows the last integrated feature change. D15's CSV interpretation preview and F09's bulk-path tests are part of G4 (LP4-04; owner, 2026-10-08). **"Real authoritative pilot examples" (owner, 2026-11-09):** one example per D05 source on the loaded releases, from record through approval, lock and capture to a counted final, with PDF, XLSX and CSV reconciled to an independently checked figure; synthetic records on the real sources with anonymised bill values, no holding data on QA. **Met (owner, 2026-11-24; Decisions 2026-11-24 (second)):** on the owner's attestation; the evidence is held by the owner. The audit of 2026-11-09 had found it not met.

### LP5 — Qualify the release candidate

Test design and external scheduling start earlier; a qualification result only applies to the candidate it actually exercised.

#### LP5-01 — Integrated regression and product sign-off

- **Depends on:** G1, G2, G3 and G4. **Owner:** independent QA + product/domain owner. **Area:** acceptance tests, UAT evidence and release manifest.
- [ ] Run lint, typecheck, build, relevant unit/integration suites, full E2E and isolation checks on the integrated candidate.
- [ ] Confirm candidate image/config/schema identity; test all roles, two organisations, years, locales, imports, corrections and final reports.
- [ ] Reconcile a representative inventory independently; close UAT feedback with named sign-off.
- **Done when:** evidence records the exact SHA/environment, results and limitations; critical/high failures are fixed and rerun. **Findings:** F10, F16.

#### LP5-02 — Security and privacy qualification

> **Out of G5; to be planned later** ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)). The external penetration test and the lawyer's work are no longer required for G5; when this card is planned is the owner's to say. Right-to-erasure against the append-only `audit_log` belongs to this card.

- **Depends on:** G1–G4 for the final assessment; appointment, policy work and test design start in LP0.
- **Owner:** independent security reviewer + responsible privacy/legal owner. **Area:** assessment evidence, reviewed policies and narrowly assigned remediation.
- [ ] Assess API and PostgREST tenant isolation, role mutation, JWT/auth configuration, uploads, audit access and resource abuse.
- [ ] Verify runtime privileges, cloud secret handling and a performed rotation.
- [ ] Resolve retention and personal data in audit diffs/free-text exports, including the lawful basis for contact details in `audit_log` (still unrecorded, and production is open); record applicable processor/customer terms and operational responsibilities.
- **Done when:** no unresolved critical/high finding; fixes retested; policy decisions reviewed by the responsible people. An AI-written policy is not legal sign-off. **Findings:** F06, F13, F14, F15.

#### LP5-03 — Capacity and recovery proof

- **Depends on:** LP4-05, LP1-02 and LP2-03; final numbers bind the release candidate after G4.
- **Owner:** cloud/performance worker with independent reviewer. **Area:** isolated load/restore environments and runbooks.
- [ ] Agree p95/error/memory targets, expected data volumes, RPO/RTO and concurrency ceilings before measuring.
- [ ] Measure steady-state load separately from cold starts; exercise PDF/import contention and DB pools.
- [ ] Restore database plus evidence/import-source bytes/configuration; reconcile hashes, relationships and report totals.
- [ ] Decide the drain strategy: a release's API drain took about 2 min 40 s on `r004` and does not guarantee that only one version writes; a migration must tolerate the old code for about a minute.
- [ ] Exercise previous-version recovery, migration compatibility and rollback; ensure reclamation jobs are safe around recovery.
- **Done when:** measured budgets pass; login and a reconciled report work after restoration; recovery times/data age and all limitations are recorded. **Findings:** F11, F12, F13, F14.

#### LP5-04 — Release manifest and operational handover

> *LP5-02 is out of G5 ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)), so this card does not wait on it; the security evidence it lists is what G5's remaining checks require.*

- **Depends on:** LP5-01, LP5-03 and LP2-04. **Owner:** coordinator + operations owner. **Area:** release checklist, runbooks and central documentation.
- [ ] Identify candidate SHA/images/migrations/config, factor releases, policies, UAT and security evidence.
- [ ] Name deployment, incident, support, user administration, factor release and restore owners.
- [ ] Confirm production isolation, no-demo checks, monitoring and a concrete rollback/communication plan.
- [ ] Present the final go/no-go package to the user; deployment/merge approval is tied to this exact candidate.
- **Done when:** G5 below is complete and the launch decision is recorded. No platform self-approves the release.

**G5 — production gate:**

- [ ] G1–G4 achieved on the integrated candidate.
- [ ] Atomic mutation and concurrency tests pass on PostgreSQL.
- [ ] All applicable pilot calculations use reviewed sources; no production demo path.
- [ ] Reporting totals, coverage, boundary and issued artefacts reconcile.
- [ ] Tenant isolation and four-role lifecycle pass; TR/EN/year semantics pass.
- [ ] Actual release containers, migration and rollback pass.
- [ ] Production environment (LP2-04) recreated from versioned configuration; invitation and reset email delivered from the verified domain; zero demo rows.
- [ ] Capacity and DB-plus-Storage recovery meet agreed budgets.
- *Not a G5 check:* security findings closed/retested and privacy/retention decisions recorded. *Out of G5 by the owner's decision [D-20261130-04](../decisions/log/2026-11.md#d-20261130-04): it belongs to LP5-02, which leaves G5 and will be planned later. G5 closes on the ten checks in this list; tenant isolation stays in G5 through the check above proved by the project's own tests.*
- [ ] Product/domain acceptance and operational handover complete.
- [ ] User approves opening this candidate to the pilot customer.

A later change invalidates affected evidence. The coordinator reruns the appropriate subset and broadens regression when the risk requires it; an earlier green SHA is not evidence for an untested candidate.

### LP6 — Open and validate the pilot

#### LP6-01 — Controlled customer opening

- **Depends on:** G5 and explicit user launch approval. **Owner:** release operator + product/customer owner. **Area:** approved deployment/onboarding procedure.
- [ ] Deploy the approved candidate and perform production smoke with safe fixtures.
- [ ] Provision the first holding and users; validate the initial data import and reconcile totals with its domain owner.
- [ ] Train users, communicate scope/corrections/support and monitor early activity.
- **Done when:** the named customer completes the supported flow, evidence is recorded, and rollback/support owners are available.

#### LP6-02 — First reporting close and pilot review

- **Depends on:** LP6-01 and a real reporting cycle. **Owner:** product/domain + operations.
- [ ] Review import errors, pending reviews, completeness, reports, incidents and capacity.
- [ ] Reconcile the first real close and test the customer-facing correction procedure.
- [ ] Record pilot feedback and choose GA scope using observed needs and support capacity.
- **Done when:** the pilot owner signs off the first close and the GA decision has explicit conditions. **G6:** a validated pilot, not merely a running URL.

### LP7 — Post-pilot expansion

All LP7 tasks start `DEFERRED`; they do not block the agreed pilot.

- **LP7-01 — Scope 3:** depends on G6 and approved expanded inventory/factor contracts ([design notes](post-pilot-design-notes.md#scope-3-wp11-lp7-01)). Deliver category-specific methodology, factors, inputs, evidence and tests before claiming coverage.
- **LP7-02 — Report sharing:** depends on G6 and LP4-03's issued-output identity ([design notes](post-pilot-design-notes.md#report-sharing-wp10-lp7-02)). Deliver access/expiry/revocation, abuse controls and the approved redaction/privacy policy; reuse the existing email transport.
- **LP7-03 — Suppliers:** depends on LP7-01 and an agreed supplier boundary/permission model. Deliver real data-backed workflows; no fabricated ESG scores. *(Added 2026-11-30.)* The only earlier product sketch of the supplier page (KPIs including an SBTi-aligned share, 0–100 ESG score bands, CSV/Excel import, a detail drawer) is `docs/md_docs/suppliers_page.md` in the tag `planning-file-final`; it predates the four roles and is intent, not an accepted requirement.
- **LP7-05 — Workflow notification emails:** *(added 2026-09-27; formerly the notification half of WP9)* depends on G6 and LP2-04's transport. Submit/approve/reject events and anomaly alerts; recipients resolved server-side from profiles, minimal emission data/PII, throttled. Design notes: [workflow notification emails](post-pilot-design-notes.md#workflow-notification-emails-wp9-lp7-05).
- **LP7-06 — One email across several organisations (UAT round 2, K1 option C):** *(added 2026-11-12)* **Foundation laid by Phase 3 Round 2 PR1 (`phase3-round2-foundation`):** memberships per organisation, the organisation selector and fail-closed direct reads; PR2 (#412, merged 2026-12-06) added the screens and the second organisation's creation (Add company on the picker, `POST /organisations`). a consultant serving two unrelated customers signs in once and picks the organisation. Redesigns the one-organisation profile, the guard and RLS; until then such a consultant uses one account per organisation (K1 option A).
- **LP7-07 — Multi-gas refrigerant form (UAT round 2, K5 option B):** *(added 2026-11-12)* one form takes several gas lines and writes one record per gas behind the scenes; a reviewer rejects only the wrong gas's record; one evidence pack. The build waits for G6. **Design done (2026-11-13):** `uat2-refrigerant-multigas-design`, whose owner decisions are in Decisions 2026-11-13 (second). The build has three parts:
  - **Web:** a gas-set form replaces the single-gas Refrigerants form. A set is one subsidiary, one location and one year, and it saves through today's per-record endpoints. The `/emissions` drawer shows the gas.
  - **CO2:** a catalogue entry, an erratum IPCC edition (ordinal 3, superseding `TONYAI-EF-TR-UK-2026.11-AR6-SEALED`) that adds the CO2 row from `Revision MD.md` §4.6, and an expand-only migration widening the boundary mapping CHECK. This part does not depend on the form, and the owner may move it ahead of the pilot.
  - **Specs:** the draft requirements in the design become this card's spec deltas.

  No new API endpoint is needed. The gas on `/review` is not part of this card; it shipped before the pilot as `uat2-review-shows-gas` (#326).
- **LP7-08 — Source publication date on factor releases (UAT round 2, S2 remainder):** *(added 2026-11-12)* a `source_publication_date` the reviewer supplies from the source (never invented), write-once on sealed releases with an audited event, shown beside the seal date; and the seal date in issued reports, which needs a report dataset schema version.
- **LP7-09 — Market-based Scope 2, certificates, avoided emissions, self-generation Cases B and C (UAT round 3, spec v2.5 §2.2, §2.6):** *(added 2026-11-20; Decisions 2026-11-20, D7)* market-based Scope 2 with the GHG Protocol fallback hierarchy; certificate fields (I-REC / YEK-G reference and certified kWh) and a zero-factor row for certified self-consumed renewables; the avoided-emissions disclosure (GV-SG-3, 173.60 t, never in totals); Case B (exports required, a gross bill) and Case C (off-grid). Self-generation Case A (LP4-07) leaves `generationTopology` ready for both. Design basis: `uat3-decisions`. *(Added 2026-11-30.)* Open: whether the avoided-emissions disclosure (GV-SG-3) is its own "for information" section of a report or a footnote is undecided; this card's design settles it. Rules already decided: in Case B the exported kWh is required and a gross bill warns; in Case C the grid import is 0; avoided emissions never enter a total. Source: increment v2.5 §2 (see [Removed documents](../README.md#removed-documents)).
- **LP7-04 — GA and selected maintenance:** depends on G6 and the chosen GA scope. Decide support/commercial requirements, operational capacity and only then prioritise advanced analytics, templates, dark mode, linked revisions and F18 maintenance. No automatic microservice rewrite.

**G7:** independently defined GA acceptance passes. Scope 3, sharing and suppliers are not all mandatory for GA unless the user explicitly makes them part of that release.

## Post-pilot

The order after G6; the items are the LP7 cards.

1. Scope 3 (LP7-01)
2. Report sharing (LP7-02), after its report-scope decision
3. Suppliers (LP7-03), after Scope 3
4. Analytics, in the existing API first (LP7-04)
5. Workflow notification emails (LP7-05)
6. Dark mode; the two missing report templates (Subsidiary Comparison, Supplier ESG Scorecard); a revision of a locked record (today it is withdrawn and entered again); configurable boundary checks; bulk review; map-based address entry with coordinates (BUG-05, BUG-R2-10; deferred by the owner) (LP7-04); splitting pooled fuel-card and depot fuel between companies by the fleet list or the depot's records, with the year-end stock change (optional; from INC-2.8 §10); importing the company tree from a file, and a GRI 2 / GRI 400 module on the same tree, with no calculation (INC-2.6 §9); reading electricity, water and gas invoices ([design notes](post-pilot-design-notes.md#reading-electricity-water-and-gas-invoices-inc-29-42-lp7-04))

**Operations:** the yearly factor-library update. New versions only; history is never changed. Also a regular alert review, an incident process, a support channel, and dependency and security updates.
