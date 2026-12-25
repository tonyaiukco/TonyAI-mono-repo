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
| LP2-01 | DONE on the hosted route (G2, 2026-11-08; the self-hosted route was retired by D-20261210-03) | Codex (cloud worker) | `aa47e1f` → `40ed0f9` (#139) → `f8a3580` (#141); `42301b7` → `fc178d5` (#175, self-hosted QA); `9eb7d51` → `22b2457` (#178, Sweden QA, docs); `83715fe` → `cc3b154` (#181, QA integration prepared, PD-3 plan); `5f7a244` → `7dd7004` (#183, QA clean replacement prepared); `7dd7004` → `08e9ff7` (#184, the Azure delivery plan, docs); `08e9ff7` → `39907f0` (#185, N2 and the Q1–Q3 gates); `5f7a97b` → `5a5d7f3` (#187, the qualified database image; R2 applied); `d8b7df8` → `d81df93` (#190, R3 preparation); `b794a6c` → `61392cc` (#192, R3 receipts bound to source); `61392cc` → `e5c4cd9` (#193, R3 smoke diagnostics); `d5cef5f` → `af35e32` (#195, Compose 2.38.2's bind); `af35e32` → `e25e888` (#196, R3 offline qualification inputs); `b4802cc` → `edf17c6` (#199, R3 install inventory guards); `8f5e69b` → `674baee` (#200, R3 native Noble fixture); `674baee` → `d27aed7` (#203, R3 refusal identity evidence); `d27aed7` → `e6b920a` (#205, R3 maintenance policy); `3d2ee03` → `1aa95bb` (#207, R3 policy evidence collection) | — | — | — | #139, #141, #175, #178, #181, #183, #184, #185, #187, #190, #192, #193, #195, #196, #199, #200, #203, #205, #207, #210, #213, #215, #216, #218, #219, #221, #224, #225, #226, #227, #228, #229, #230, #231, #232, #233, #234, #235, #238, #239, #240, #241, #242, #243, #244 |
| LP2-02 | DONE (G2, 2026-11-08) | Codex | `8a7a296` → `87171bc` (#143); `5f7a97b` → `5a5d7f3` (#187, CI's database image pinned and verified); `5a5d7f3` → `40b9a28` (#189, CI's image pulls authenticated) | — | — | — | #141, #143, #187, #189, #268, #269 |
| LP2-03 | DONE (G2, 2026-11-08) | Codex | `f14c81f` → `03e2648` (#145); `9eb7d51` → `22b2457` (#178, Sweden QA, docs); `83715fe` → `cc3b154` (#181, QA integration prepared, PD-3 plan); `5f7a244` → `7dd7004` (#183, QA clean replacement prepared); `08e9ff7` → `39907f0` (#185); `5f7a97b` → `5a5d7f3` (#187, R2 applied); `d8b7df8` → `d81df93` (#190, R3 preparation); `b794a6c` → `61392cc` (#192, R3 receipts bound to source); `61392cc` → `e5c4cd9` (#193, R3 smoke diagnostics); `d5cef5f` → `af35e32` (#195, Compose 2.38.2's bind); `af35e32` → `e25e888` (#196, R3 offline qualification inputs); `b4802cc` → `edf17c6` (#199, R3 install inventory guards); `8f5e69b` → `674baee` (#200, R3 native Noble fixture); `674baee` → `d27aed7` (#203, R3 refusal identity evidence); `d27aed7` → `e6b920a` (#205, R3 maintenance policy); `3d2ee03` → `1aa95bb` (#207, R3 policy evidence collection) | — | — | — | #143, #145, #175, #178, #181, #183, #185, #187, #190, #192, #193, #195, #196, #199, #200, #203, #205, #207 |
| LP2-QT | DONE (re-scoped by the owner, 2026-10-28) | Claude Code (main session) | `42f5c07` → `c95d39e` (#249, PR-T0) | — | — | — | #249 |
| LP2-HQ | DONE (L9 COMPLETE; **L10 CLOSED 2026-11-07**, #286; **G2 MET 2026-11-08**; recovery continues as LP5-03) | Claude Code (orchestrator from 2026-11-07, rule 7; assigns tasks to Codex); coordinated L10 2026-11-04 → 2026-11-07; owner/Claude deployment | Live `rot1-1` (`ci17-1`'s images, source `d2a5f9b6f7e299297203506c1e5cd5eb56595f51`); #268 `3395b50`; #269 `bdf7646` | — | — | — | #268, #269, #286, #288 |
| LP2-04 | IN PROGRESS (QA part done; production tooling merged #454–#477, the cutover tooling #476/#477 owner-accepted on QA `ci210-1`; empty production foundation provisioned, R-08 and runbook 13 owner-accepted; production open as `r006`, #483; the Deploy Production workflow set up, first run `p1-1` green; owner acceptance owed; D-20261216-01, D-20261223-01, D-20261223-02, D-20261225-01) | Claude Code with the owner (pilot production on Supabase Cloud — `hosted-roadmap.md` WP-8 and §7) | `8fc3a9a` (#294, QA part) | `feat/lp2-04-qa-domain-mail` (merged, deleted); `chore/lp2-04-cutover-record` (the cutover record; OpenSpec archived 2026-11-10) | `infra/**` prod parameters, a separate Supabase Cloud project, ACS Email | LP2-03; email provider decided 2026-10-27 (ACS Email); the DPAs remain | The API's SMTP environment and hosted Auth reconciliation landed with LP4-01's handoff (#163, `163650f`); the processor (LP0-02), production parameters and hosted acceptance remain |
| LP2-05 | DONE (2026-12-02) | Codex (handed over by the owner, [D-20261202-03](../decisions/log/2026-12.md#d-20261202-03)) | `14eb987d` → `a09b3fec` (#391, E2E and local feedback); `14eb987d` → `6a195647` (#390, CI and integration); `6a195647` → `fde5259c` (#392, target evaluation) | `chore/lp2-05-e2e-feedback`, `chore/lp2-05-ci-feedback`, `chore/lp2-05-evaluation` (merged) | — | LP2-02; D-20261202-03 | OpenSpec `optimize-test-feedback` (18 tasks) done and archived. Full serial E2E keeps all 360 case IDs; focused and HTTP-only profiles in docs/development/testing.md. One full main run took 22m32s against the 20-minute tuning target; serial CI kept and the shard pilot waived (D-20261202-03) |
| LP3-01 | DONE | Claude Code (Codex lane, one-tool week) | `f95957c` → `f3f0ac8` (#155) | — | — | — | #155, #208 |
| LP3-02 | DONE | Codex; Claude Code from 2026-10-15 (Codex lane, Decisions; P2-c, N1) | `da312d4` → `9b13101` (#161, PR A); `84abcdb` → `2e498e9` (#167, read routes); `ca22272` → `e7981db` (#168, into #167's branch) → `b3b4265` (#170, onto `main`); `42301b7` → `7457c93` (#173, P2-c, Claude Code); `8f5e69b` → `a152208` (#201, N1); `d27aed7` → `4df3cf5` (#204, N1's e2e test) | — | — | — | #157, #160, #161, #167, #168, #170, #173, #201, #204 |
| LP3-03 | DONE | Claude Code | `34517bd` → `b5fafa5` (#152, PR A) → `a07c8db` (#153, PR B) | — | — | — | #151, #152, #153, #154 |
| LP3-03-prep | DONE | Codex | `34517bd` → `f3fa489` (#151) | — | — | — | #151, #154 |
| LP3-03-fu | DONE | Claude Code (Codex lane, one-tool week) | `a07c8db` → `f95957c` (#154) | — | — | — | #154 |
| LP3-03-oq14 | DONE | Claude Code | `f3f0ac8` → `2afd2a1` (#156) → `372d802` (#158) | — | — | — | #156, #158 |
| LP3-04 | IN_PROGRESS | Codex (PR A); Claude Code from 2026-10-15 (Codex lane, Decisions; PR B, the write path) | `84abcdb` → `269640d` (#166, contract PR A); `7457c93` → `7955c53` (#174, PR B); `fc9f50b` → `9eb7d51` (#177, the write path's contract); `9eb7d51` → `a4b02df` (#179, the routes); `83715fe` → `5f7a244` (#182, PR C, the capture); `b4802cc` → `8f5e69b` (#198, PR D, the issuance) | `feat/lp3-04-report-dataset-contract` (#166), `feat/lp3-04-inventory-boundary` (#174, PR B), `feat/lp3-04-write-path-contract` (#177), `feat/lp3-04-boundary-routes` (#179), `feat/lp3-04-capture` (#182, PR C), `feat/lp3-04-issuance` (#198, PR D) — merged, deleted | PR A's shared-types and README slots released at its merge; PR B's (the migration slot `20261016120000_lp3_04_inventory_boundary`, README, `calculation_logic.md`, `apps/api/src/{calculations,inventory-boundary}/**`, the subsidiary and location delete paths, `runtime-role{.mjs,.spec.mjs}`, `rls-probes.mjs`, `.claude/skills/rls-for-table`) released at its merge; the write path's contract's (the shared-types slot, `apps/api/src/inventory-boundary/**`, `apps/api/src/common/{api-error,reporting-context-query.dto}.ts`, the web error catalogues, the audit page, README's LP3-04 section) released at its merge; the routes': the migration slot `20261018120000_lp3_04_boundary_write_grants`, `apps/api/src/inventory-boundary/**`, `apps/api/src/common/runtime-{http,limits}{,.spec}.ts`, `apps/api/src/app.module.ts`, `apps/api/test/boundary-fixtures.ts`, `apps/api/test/int/{inventory-boundary-routes,inventory-boundary,tenant-isolation}.int.spec.ts`, `runtime-role{.mjs,.spec.mjs}`, README, `.claude/skills/tenant-api-module`, CLAUDE.md's LP2 and targets lines and `.claude/agents/devops-cloud.md` (#178's, the owner's choice) — two shared-types comments, no type; no `api.ts` — released at its merge; PR C's — the migration slot `20261019120000_lp3_04_report_datasets` (with the four older definers' search path), the shared-types slot (granted, lanes rule 2 waived; Decisions 2026-10-15 (ninth)), `apps/api/src/{report-datasets,common/capture-snapshot.ts,calculations/release-snapshot.ts}`, the moved importers, `common/{api-error,runtime-limits}`, `app.module.ts`, the web audit page and error catalogues, `runtime-role{.mjs,.spec.mjs}`, `rls-probes.mjs`, `apps/api/test/int/{report-dataset-capture,tenant-isolation,inventory-boundary}.int.spec.ts`, README, `.claude/skills/rls-for-table` — released at its merge; PR D's — the migration slot `20261021120000_lp3_04_report_issuances`, the shared-types slot (`index.ts`: four error codes, `issue`, `report_issuance`; `report-dataset.ts`: `IssueReportRequest`), `apps/api/src/{report-issuances,common/{pdf-renderer,pdf-renderer.module,html-escape}.ts}`, `apps/api/src/reports/{reports.service,reports.module,report-columns}.ts`, `apps/api/src/storage/**`, `common/{api-error,runtime-limits}`, `app.module.ts`, the web audit page and error catalogues, `runtime-role{.mjs,.spec.mjs}`, `rls-probes.mjs`, `supabase/config.toml`, the seed's bucket step, `apps/api/test/{issuance-fixtures.ts,int/report-issuance.int.spec.ts,int/storage.ts}`, README, `.claude/skills/{report-generation,supabase-storage,rls-for-table}`; no `api.ts`, no lockfile — released at its merge | LP0-02 D05, D09, D11–D13; LP3-03 contract, #164 | Contract PR A INTEGRATED — dormant boundary, dataset and issuance types (Current status). PR B (#174, Claude Code) merged `7955c53` — INTEGRATED: the boundary schema, its freeze guard, the one factor lookup and the reader (W1–W13 and Decisions 2026-10-15 (third); Current status); on `main` CI build, `rls-probe` and `migration-diff`, Integration 756/756, Infrastructure and the nightly `e2e.yml` 116/116 green (`docker-build` failed on the image mirror's pull limit, not the code). The write path's contract (#177, Claude Code) merged `9eb7d51` — INTEGRATED: E1–E9 (Decisions 2026-10-15 (fifth); Current status); on `main` CI and Integration 778/778 green, no `e2e.yml` on it yet. The routes (#179, Claude Code) merged `a4b02df` — INTEGRATED: the seven routes, their service, grants, gap function and reader (Decisions 2026-10-15 (seventh); Current status); Codex's B9 review (static, at `f64a309`) found nothing; on `main` CI and Integration green, no `e2e.yml` on it yet. PR C (#182, Claude Code; Decisions 2026-10-15 (ninth)) merged `5f7a244` (Archive). PR D (the issuance with its storage recovery, Claude Code; Decisions 2026-10-21, K1–K5) merged `8f5e69b` (#198, 2026-10-21) — on `main` CI, Integration and Infrastructure green; the first nightly `e2e.yml` over it failed 115/116 in `gates.spec.ts` — not PR D's: a latent preview/submit permit race in #160's guard, fixed by #202 (Current status). The editor and issuance screens shipped with LP4-03 (#211, #212, #214). **G3 audit (2026-11-09):** the owner agreed to the examples, and the correctness package made `EmissionsScopeTotals.total` Scope 1+2; left is retention versus erasure (LP5-02); follow-ups in Open questions ("LP3-04 contract follow-ups", "LP3-04 PR B follow-ups", "LP3-04 write-path contract follow-ups", "LP3-04 routes follow-ups", "LP3-04 PR C follow-ups", "LP3-04 PR D follow-ups") |
| LP4-01 | DONE | Claude Code (from 2026-10-10) | `0e12361` → `f6bd1dc` (#159, PR A); `9b13101` → `1baaee5` (#162, PR B) | — | — | — | #159, #162, #163 |
| LP4-02 | DONE (2026-11-24; owner, Decisions 2026-11-24 (second)) | Claude Code from 2026-11-05 (owner; OpenSpec `lp4-02-tr-factor-package`, PR1–PR5); Codex 2026-10-28 → 11-05; Claude Code 2026-10-11 → 10-28 | `1baaee5` → `84abcdb` (#164, PR A); `84abcdb` → `2ed5dea` (#169, PR B1); `b3b4265` → `42301b7` (#172, PR B2); `7955c53` → `fc9f50b` (#176, W12's (27), (29), (33)); OpenSpec PR2 #275 merged at `9f65d26`; PR3 #280 merged at `8b9eb50`; PR4 #281 merged at `dab4339`; PR5 #282 merged at `9c6f70a` | — | — | — | #164, #169, #171, #172, #176, #275, #280, #281, #282 |
| LP4-03 | DONE | Claude Code (Codex lane, Decisions 2026-10-15; plan 2026-10-24, K1–K13; PR C D1–D10) | `d90438a` → `3618f66` (#211, PR A); `3618f66` → `bcc6f07` (#212, PR B); `bcc6f07` → `5a7cab2` (#214, PR C) | — | — | — | #211, #212, #214 |
| LP4-04 | DONE (2026-11-24; owner, Decisions 2026-11-24 (second)) | Codex; Claude Code for the first slice and slice 2 (Codex lane, Decisions 2026-10-24: K1, M9) | `84abcdb` → `e129176` (#165); `3d2ee03` → `3b580df` (#208, first slice); `cc74bd7` → `e668bbd` (#217, slice 2 PR A); `e668bbd` → `5e192a9` (#220, slice 2 PR B); `5e192a9` → `d8e6a8b` (#222, slice 2 PR C) | — | — | — | #165, #208, #217, #220, #222, #260 |
| LP4-05 | IN_PROGRESS | Codex (from 2026-10-09, the one-tool week over); Claude Code for PR C (Codex lane, Decisions 2026-10-15; 2026-10-23) | `f3f0ac8` → `0e12361` (#157, PR A); `f6bd1dc` → `da312d4` (#160, PR B); `d27aed7` → `d90438a` (#209, PR C) | `feat/lp4-05-contract` (#157, merged, deleted); `feat/lp4-05-runtime-limits` (#160, merged); `feat/lp4-05-bounded-reads` (#209, PR C, Claude Code, merged 2026-10-24 — no Codex PR C work existed, owner 2026-10-23) | throttling, record pagination (+ its consumers), Dockerfiles; PR A's and PR B's slots released at their merges (PR B took no shared or migration slot; its narrow audit/evidence/bulk/UI/README reservations released); PR C's slots (the migration `20261023120000_lp4_05_keyset_indexes`, `apps/web/lib/api.ts`, README, `infra/config/runtime-limits.json` + `infra/runbooks/03-deploy.md`) released at its merge | LP2-02, LP1-01/02 | PR A (#157) and PR B (#160) INTEGRATED — recorded under rule 7 (Current status); PR C (#209, bounded reads, Claude Code; Decisions 2026-10-23, K1–K12) INTEGRATED — merged 2026-10-24 as `d90438a`, `e2e.yml` 140/140 on it (run 40092073049); its follow-up (17), the analytics budgets, closed by LP4-03 PR A (K11). Web security headers done by the correctness package; enforcing the CSP's resource directives follows QA round 2 (Open questions). Not DONE: load acceptance on Azure, capacity qualification and F13's evidence belong to LP5-03; `fix/preview-mutation-permit` (#202, merged as `0f0bb9a` 2026-10-22, Claude Code): the read-only live preview takes no mutation permit — the nightly e2e failure of run 39744796913 (Current status) |
| LP4-06 | DONE (2026-11-23) | Claude Code | `26db565` → `e4637dfa` (#342) | — | — | — | #338, #340, #342 |
| LP4-07 | DONE (2026-11-23) | Claude Code | `4d65e431` → `4e27fdb6` (#344); `a7d31812` → `b0fe9a92` (#346) | — | — | — | #344, #346 |
| LP4-08 | IN PROGRESS (2026-11-24) | Claude Code (planner and recorder; WP1); **Codex for WP2 `uat4-refill-rule`** (owner, 2026-11-24, rule 7) **and WP4 `uat4-idle-session`** (owner, Decisions 2026-11-25 (second)); **Codex for WP10 PR A's first commit** (the contract and the migration, `f1efa2f1`, with the owner's approval, 2026-11-28; Claude Code reviewed it and added the review fixes); WP3, WP5–WP9 and WP10 PR B stay with Claude Code | `b35ed2ab` → `ce3b1911` (#355, WP1); WP2: `ce3b1911` → `251ddfd3` (#356, PR1) → `e14ccb27` (#358, PR2) | `fix/uat4-quick-fixes` (WP1, merged); WP2: Codex's clone, worktree `~/.codex/worktrees/uat4-refill-rule`, branches `fix/uat4-refill-rule-contract` (#356) and `fix/uat4-refill-rule` (#358), merged | per package: [`Pilot_launch_v4.md`](Pilot_launch_v4.md) §3. WP2 PR1 (the contract, merges alone and first): `packages/shared-types/src/index.ts` (+ its spec), and only the web edits `reprice` forces (`apps/web/app/audit/page.tsx`, `apps/web/lib/audit-view.ts`, the audit labels in `apps/web/messages/{en,tr}`); PR2: the rest of the change's `tasks.md`; no migration expected | the v4 documents; Decisions 2026-11-24 (third); Decisions 2026-11-24 (fourth) | Package state lives in `Pilot_launch_v4.md` §9, by the owner's request. WP1 merged (#355, `ce3b1911`, QA `ci90-1`). WP2 done by Codex (handed over 2026-11-24 with a task card): #356 (`ci91-1`) and #358 (`ci93-1`), reviewed by `security-rls`, `qa-auditor` and `architect`, archived as `2026-11-24-uat4-refill-rule`; Codex reported its verification in each PR, Claude Code reviewed and recorded. The hosted QA `draft-reprice` run waits for the owner's release. WP3 `uat4-fire-suppression-entry` (Claude Code) merged as [PR #360](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/360) (`3618f458` → `da5b8924`, QA `ci95-1`; branch `feat/uat4-fire-suppression-entry`, deleted; Decisions 2026-11-24 (fifth)): reviewed by `security-rls`, `qa-auditor`, `architect` and `data-factors`; its edition loads on hosted QA after the merge as an owner release. WP2's hosted `draft-reprice` dry run (every count zero) and BUG-17's retest on `ci93-1` passed. WP3's edition was loaded on hosted QA (owner, 2026-11-24 23:37 UTC) and the boundary step run (2026-11-25); QA retests BUG-12. WP4 `uat4-idle-session` (Codex, handed over 2026-11-25) merged as [PR #362](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/362) (`452a7aaf`): two review rounds by `security-rls` and `qa-auditor` (round 1's blocker fixed with a 2 h server backstop, Decisions 2026-11-25 (third)), then the owner's Auth release (digest `authpolicy-v1:961dc410…3229`) and QA `ci98-1`; QA retests BUG-13. WP5 `uat4-review-resubmit` (Claude Code) implemented on `feat/uat4-review-resubmit` (opening takes a record into review, `submission_count` and the "Revised" badge, `GET /activity-records/:id/audit-trail` and its timeline, return wording; one migration, `20261125120000_uat4_record_submission_count`), reviewed by `security-rls`, `qa-auditor` and `architect`, also carrying WP3's and WP4's records (Decisions 2026-11-25 (fourth)); merged as [PR #363](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/363) (`452a7aaf` → `5072cfa0`, QA `ci99-1`, no owner release) after three owner review rounds, archived locally; QA retests BUG-15's workflow. WP6 `inc26-roles-approval-chain` (Claude Code) implemented on `feat/inc26-roles-approval-chain` from `5072cfa0` (Decisions 2026-11-25 (sixth), (seventh)): one migration, not expand-only; three review seats; e2e 311/311; merged as [PR #364](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/364) (`ci100-2`). WP7 merged as [PR #365](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/365) (`02e6a246`, `ci101-1`); WP8 merged as [PR #366](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/366) (`1d58203a`, `ci102-1`; readback part 2 owed). WP9 `inc28-fuel-bulk` (Claude Code) in two PRs (Decisions 2026-11-27): PR A, the contract and the migration (`20261127120000_inc28_fuel_bulk`), on `feat/inc28-fuel-bulk-contract` from `1d58203a`, merged as [PR #367](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/367) (`0e0d3d91`, `ci103-1`); PR B merged as [PR #368](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/368) (`e10684e8`, `ci104-1`; three review seats, six owner reviews of the branch), archived; QA runs the full acceptance test on the deploy (Decisions 2026-11-27 (second)). WP10 `inc29-evidence-assistant` in two PRs (Decisions 2026-11-28): PR A, the contract and the expand-only migration (`20261128140000_inc29_evidence_assistant`), on `feat/inc29-evidence-assistant-contract` from `e10684e8` — its first commit (`f1efa2f1`) by Codex with the owner's approval, then Claude Code's review pass (three seats and a skeptic) and fixes on the same branch — merged as [PR #369](https://github.com/tonyaiukco/TonyAI-mono-repo/pull/369) (`5ad3520d`, QA `ci105-2`); PR B, the behaviour, Claude Code, on `feat/inc29-evidence-assistant` from `5ad3520d` (in progress; Decisions 2026-11-28 (second)). Package state: [`Pilot_launch_v4.md`](Pilot_launch_v4.md) §9 |
| LP4-09 | IN_PROGRESS (2026-12-01) | Claude Code; Codex for Phase 3 Fixes v3, reviewed by Claude Code (owner, D-20261204-01) | `3456d5f7` → `7f960593` (#379, first change); `bc3c615b` → `1bcc1b51` (#381, second change); `badc789e` → `06017e2e` (#400–#407, Phase 3 Fixes v3) | `fix/phase3-organisation-and-review` (#379, merged); `feat/phase3-memberships-and-bulk-upload` (#381, merged); Phase 3 Fixes v3: eight branches (#400–#407), merged and deleted | first change: three migrations (`20261130213421_phase3_locations_logo_active_default`, `20261201090000_phase3_dataset_schema_v5`, `20261201120000_phase3_issuance_final_ticks`), the `company-logos` bucket — released at its merge; second change: five migrations (`20261201150000_phase3_company_roles`, `20261201160000_phase3_membership_notices`, `20261201170000_phase3_bulk_upload`, `20261201180000_phase3_review_fixes`, `20261201190000_phase3_same_file_again`), the `import-sources` bucket (32 MiB, `.xls` added); group A follow-ups (#383): `20261201200000_phase3_follow_ups_runtime_columns`; group B follow-ups (#388): `20261202120000_phase3_reporter_saved_mappings_read`; Phase 3 Fixes v3 (#402): `20261204090000_reporter_mapping_company_category` | Bug Report v5; D-20261201-01 to -12; D-20261202-01, -02; D-20261204-01 to -03 | First change merged as #379 after five owner review rounds. Second change merged as #381 after its review pass (three seats) and three owner review rounds; live on QA as `ci117-1`; QA's T1–T9 round running; follow-ups: group A merged (#383), group B (items 14, 19, 28) merged (#388) and live on QA as `ci124-1`, item 27 open, the rest tied to their work or external; Phase 3 Fixes v3 (17 items) merged as #400–#407 after Claude Code's review rounds, live on QA as `ci142-2` (#407); its T1–T9 with the real files owed to QA |
| LP5-01 | BACKLOG | Codex (independent QA) | — | — | — | G1, G2, G3, G4 | — |
| LP5-02 | BACKLOG | External vendor; Codex prepares + fixes | — | — | — | G1–G4 for the final assessment | Book the vendor now (long-lead 3) |
| LP5-03 | BACKLOG | Claude Code with the owner | — | — | isolated load/restore environment | LP4-05, LP1-02, LP2-03 | — |
| LP5-04 | BACKLOG | Owner + Codex | — | — | — | LP5-01/02/03, LP2-04 | — |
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

#### LP0-01 — Baseline and work allocation

- **Depends on:** none. **Owner:** coordinator. **Area:** central planning and integration metadata; no product edits.
- [x] Clean base recorded: `f05f7f9` includes #133 (verified 2026-09-27; see B1 Baseline). **Superseded 2026-09-29: the dispatch base is `aa47e1f`** (#138's merge; includes #134–#138).
- [ ] Reconcile F01–F18 against that SHA; record already-fixed findings instead of opening duplicate work.
- [ ] Record current test evidence; allocate one owner, worktree/branch, file reservation and test stack per initial task.
- [ ] Ensure all platforms can access this plan and the referenced assessment at the agreed version; a local untracked file is not available in another machine's checkout. *(Both are on `main` in this one file once the 2026-09-27 merge PR lands.)*
- **Done when:** assignments have complete context and no overlapping write/test-stack ownership. No unresolved integration state is mistaken for a release baseline.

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

#### LP2-04 — Production environment and transactional email

*(Added 2026-09-27. LP6-01 deployed an approved candidate, but no task created the environment it deploys to, and no card configured email.)*

- **Depends on:** LP2-03 (the same versioned configuration, run with production parameters) and the email provider (ACS Email, decided 2026-10-27) and the LP0-02 legal decisions (DPAs, subprocessor entries). **Owner:** cloud worker. **Area:** `infra/` production parameters, Supabase Auth configuration, DNS and the production runbook.
- [ ] A separate resource group, container apps, Key Vault and identities from the LP2-01 configuration; a separate Supabase Cloud project (Pro, the QA project's region — Decisions 2026-10-28) with the PITR add-on decided against LP5-03's recovery target *(RPO ≤ 24 h agreed 2026-11-08, so PITR is not needed unless that changes)*; `SUPABASE_JWT_SCHEME=jwks`, never `ALLOW_INSECURE_LOCAL_AUTH`.
- [ ] A custom domain with managed TLS for web and API; uptime monitors on `/api/v1/health` and `/login`.
- [ ] Transactional email for the pilot's two messages only — invitation and password reset: SMTP through Azure Communication Services Email (decided 2026-10-27; `smtp.azurecomm.net:587` with STARTTLS, an SMTP Username bound to an Entra application, its client secret as `smtp-password`; Supabase Auth's custom SMTP points at the same relay only if a GoTrue-sent flow is enabled), a verified custom sending domain (SPF/DKIM/DMARC; an Azure-managed domain only for QA's first days — 5/min and 10/h, not raisable), the resource's data location **Europe**, the DPA and subprocessor entry recorded. Staging gets the same configuration first.
- [ ] A seed guard: production receives the migrations and a one-time full copy of QA's data (D-20261216-01, replacing "reviewed factor releases only") — no demo tenants, users or `DEMO_SOURCE` rows. The RLS probes run against production with dedicated synthetic tenants.
- **Done when:** production is recreated from versioned configuration; an invitation and a reset email arrive from the verified domain on staging and on production; the no-demo check and the RLS probes pass on production. **Findings:** F07, F11, F12.
- **QA part (2026-11-09, OpenSpec `lp2-04-qa-domain-mail`; production deferred by the owner).** Hosted QA on `qa.tonyai.io` / `api.qa.tonyai.io` with ACA managed TLS, bound in stages (`Disabled` → certificate → `SniEnabled`), with one `public_hosts` input driving every origin. Mail from `no-reply@tonyai.io` on the verified root domain. Two availability tests with operator alerts. A read-only hosted no-demo check (`infra/scripts/hosted_no_demo_check.sql`). The cutover is owner-run: runbook 11, "Public hosts and mail domain (LP2-04)". **Done and accepted 2026-11-10** (runbook 11, "Cutover record"). The production bullets above stay open.
- **Production part (reopened 2026-12-16, [D-20261216-01](../decisions/log/2026-12.md#d-20261216-01); Codex implements, Claude Code reviews).** Merged in three PRs: #454 (`cd3b0d46`), the empty owner-only production foundation (runbooks 12 and 13); #455 (`92d3205b`), the manual release of QA's accepted revision with DNS/TLS, mail, monitoring, restricted qualification and the one-time single-cutoff QA data copy with the transfer HOLD (runbooks 14–16); #456 (`d10cb17e`), hardening follow-ups R-82 to R-85 and R-87 and the PR 2 items 3.6 and 3.7. A merge authorises no live operation. [Open questions](open-questions/2026-12-16-lp2-04-production-foundation.md).
- **Production foundation reconciled (recorded 2026-12-18; owner-run, read-only).** The empty production foundation exists: separate production resource groups in Sweden Central, dedicated Terraform state storage, the registry, Key Vault, Log Analytics, the Container Apps managed environment and separate API and web identities (runbook 12), and an empty Supabase Pro project in Stockholm (runbook 13). The owner's no-change foundation plan matched the configuration, with Terraform 1.13.3 checksum-verified and the application state still empty; no apply, destroy, import, state repair, Auth write, upload, migration or data import was made. **R-08 and runbook 13 are closed by the owner's explicit acceptance of this evidence**; its limits are in the open questions. Closure authorises no later live operation. Still blocked: application deployment, production migrations, QA capture, production import, transfer resume and copy verification, opening, activation, invitations and mail. Runbooks 14–16 are pending, and DNS, TLS, ACS Email, monitoring, restricted qualification and recovery verification each need their own approval. Transfer, opening and activation stay refused (R-30) until the owner settles D-01–D-10.
- **Production tooling after the reconciliation (#459–#475, merged 2026-12-19 to 2026-12-22).** D-05 mail-suppression characterisation tests (#459), offline checks of the restricted release and historical transfer (#460), and fixes to the production helpers and runbook 14: verified PIM licence responses, the pinned QA registry, the owner-policy rehearsal, runtime drift, and the restricted r001 API recovery, its verification, the bind after it and the partial monitoring resume (#461–#475). The live operations those procedures were written for are not recorded in the repository: which stages ran, the bound revisions and digests, and whether the monitoring stage finished are owed as the owner's readback.
- **Account access at the first cutover (merged 2026-12-22 and 2026-12-23; [D-20261223-01](../decisions/log/2026-12.md#d-20261223-01); Codex implemented, Claude Code reviewed in two review-fix rounds).** #476 (`b58d1c5e`), the owner-only history installer migration `20261223010000_owner_history_install`; #477 (`55059c18`), the cutover tooling: QA's existing passwords, UUIDs and `platform_staff` rows kept, no per-account activation, production Auth closed until the opening, no image rollback helper (contain and fix forward). Main CI, Infrastructure, Integration and QA deploy #210 (`ci210-1`) green; the owner accepted the QA release. OpenSpec synced and archived. **Tooling done; the live cutover has not run, and LP2-04 stays open.** R-30 and D-05 are removed; D-04 (including the KVKK transfer basis) and D-07 stay open. If the restricted release already migrated the production database, no runbook yet applies the new migration to it before import ([open questions](open-questions/2026-12-16-lp2-04-production-foundation.md)).
- **Scope reduced (2026-12-23, [D-20261223-02](../decisions/log/2026-12.md#d-20261223-02)).** Only the copy of QA's running release with its data to `app.tonyai.io` and the opening remain; every other gate above (access review, D-04 including the KVKK basis, D-07, rehearsals, restore drill, production probes, no-demo check, availability) is waived by the owner, not performed. **Done when (replaces the bullets above):** production is open with QA's data and stays separate from QA; QA deploys from `main`, production only by manual owner promotion.
- **Opened, and releases moved to GitHub Actions (2026-12-25, [D-20261225-01](../decisions/log/2026-12.md#d-20261225-01); Claude Code implemented).** The owner opened `app.tonyai.io` from the terminal (`r006`, source `c7a2eac0`). Ordinary releases now go through the manually started, owner-approved workflow Deploy Production ([runbook 17](../../infra/runbooks/17-production-deploy.md)). The setup is done and the first run (`p1-1`) was green. **Remaining:** the owner's acceptance of the card. [Follow-ups](open-questions/2026-12-16-lp2-04-production-foundation.md).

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
- **Depends on:** the owner's five v4 documents (`docs/uat/v4/`, tracked since `204618d4`). WP10 needs no real invoice: it is built on synthetic invoice fixtures, and QA runs the reader's gate and acceptance tests on hosted QA with the real invoice set, kept outside the repository (K1 = B, Decisions 2026-11-28). WP9 needs no real file: QA runs its full acceptance test (A1–A15, the real files) after the deploy (Decisions 2026-11-27 (second)).
- **Owner:** Claude Code. **Area, order, schedule, risks and package state:** [`Pilot_launch_v4.md`](Pilot_launch_v4.md), which the owner asked for as the sprint's tracking file. One OpenSpec change, branch and PR per package.
- [ ] WP1 `uat4-quick-fixes` (open as #355, archived in the PR): BUG-10, BUG-11, BUG-16, BUG-15's screen part, BUG-09 retest.
- [ ] WP2 to WP10: see the sprint file's §3 and §9 (WP11 was dropped).
- **Done when:** every package in scope is merged, deployed to hosted QA and handed to the QA group, or is cut with the owner's approval (a slip of one or two days moves the date instead).


#### LP4-09 — Phase 3: Bug Report v5

*(added 2026-12-01; D-20261201-01 to D-20261201-09)*
- **Depends on:** the QA team's Bug Report v5 (`docs/uat/v4/Tonyai_bug_report_v5.md`, 17 items, all in go-live scope).
- **Owner:** Claude Code. Two OpenSpec changes, each its own branch and pull request.
- [x] `phase3-organisation-and-review-fixes` (items 02, 04, 06–10, 17): merged as #379 (`7f960593`).
- [x] `phase3-memberships-and-bulk-upload`: items 01 (a role per company), 03 (the company picker), 05 (the central reporter as a membership; the reporting company retired), 11–14 (the generic bulk upload replaces the provider fuel files), 15 (the evidence assistant off by default) and 16 (T1–T9 on synthetic files; QA runs the real files). Merged as #381 after its review pass and three owner review rounds; live on QA as `ci117-1` after the owner widened the `import-sources` bucket; QA's T1–T9 round with the real files running (follow-ups: [open questions](open-questions/2026-12-01-phase3-memberships-and-bulk-upload.md)).
- [x] `phase3-follow-ups-group-a` (follow-ups 5, 6, 11a–c, 18, 24–26 of #381, and the intensity 502): merged as #383 (`87c129ef`), live on QA as `ci119-3`.
- [x] `phase3-follow-ups-group-b` (follow-ups 14, 19, 28; D-20261202-01): merged as #388 (`df2432b0`), live on QA as `ci124-1`; item 27 stays open for the owner.
- [x] Phase 3 Fixes v3 (the QA team's 17-item list; Codex implements, Claude Code reviews, [D-20261204-01](../decisions/log/2026-12.md#d-20261204-01)): items 06–10 and 17 (#400); 01–05 (#401–#404, with the RLS migration `20261204090000_reporter_mapping_company_category` in #402); 11–14 (#406, #405; [D-20261204-02](../decisions/log/2026-12.md#d-20261204-02)); 15–16 (#407; [D-20261204-03](../decisions/log/2026-12.md#d-20261204-03)). All merged and live on QA as `ci142-2`. T1–T9 with the real 2025 files await QA. Notes: [open questions](open-questions/2026-12-04-phase3-fixes-v3.md).
- **Done when:** both changes are merged, deployed to hosted QA and handed to the QA team for the retest.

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
- [ ] Resolve retention and personal data in audit diffs/free-text exports; record applicable processor/customer terms and operational responsibilities.
- **Done when:** no unresolved critical/high finding; fixes retested; policy decisions reviewed by the responsible people. An AI-written policy is not legal sign-off. **Findings:** F06, F13, F14, F15.

#### LP5-03 — Capacity and recovery proof

- **Depends on:** LP4-05, LP1-02 and LP2-03; final numbers bind the release candidate after G4.
- **Owner:** cloud/performance worker with independent reviewer. **Area:** isolated load/restore environments and runbooks.
- [ ] Agree p95/error/memory targets, expected data volumes, RPO/RTO and concurrency ceilings before measuring.
- [ ] Measure steady-state load separately from cold starts; exercise PDF/import contention and DB pools.
- [ ] Restore database plus evidence/import-source bytes/configuration; reconcile hashes, relationships and report totals.
- [ ] Exercise previous-version recovery, migration compatibility and rollback; ensure reclamation jobs are safe around recovery.
- **Done when:** measured budgets pass; login and a reconciled report work after restoration; recovery times/data age and all limitations are recorded. **Findings:** F11, F12, F13, F14.

#### LP5-04 — Release manifest and operational handover

> *LP5-02 is out of G5 ([D-20261130-04](../decisions/log/2026-11.md#d-20261130-04)), so this card does not wait on it; the security evidence it lists is what G5's remaining checks require.*

- **Depends on:** LP5-01/02/03 and LP2-04. **Owner:** coordinator + operations owner. **Area:** release checklist, runbooks and central documentation.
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
- [ ] Security findings closed/retested; privacy/retention decisions recorded.
  - *Out of G5 by the owner's decision [D-20261130-04](../decisions/log/2026-11.md#d-20261130-04): it belongs to LP5-02, which leaves G5 and will be planned later. G5 closes on the other ten checks; tenant isolation stays in G5 through the check above proved by the project's own tests.*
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

- **LP7-01 — Scope 3:** depends on G6 and approved expanded inventory/factor contracts. Deliver category-specific methodology, factors, inputs, evidence and tests before claiming coverage.
- **LP7-02 — Report sharing:** depends on G6 and LP4-03's issued-output identity. Deliver access/expiry/revocation, abuse controls and the approved redaction/privacy policy; reuse the existing email transport.
- **LP7-03 — Suppliers:** depends on LP7-01 and an agreed supplier boundary/permission model. Deliver real data-backed workflows; no fabricated ESG scores. *(Added 2026-11-30.)* The only earlier product sketch of the supplier page (KPIs including an SBTi-aligned share, 0–100 ESG score bands, CSV/Excel import, a detail drawer) is `docs/md_docs/suppliers_page.md` in the tag `planning-file-final`; it predates the four roles and is intent, not an accepted requirement.
- **LP7-05 — Workflow notification emails:** *(added 2026-09-27; formerly the notification half of WP9)* depends on G6 and LP2-04's transport. Submit/approve/reject events and anomaly alerts; recipients resolved server-side from profiles, minimal emission data/PII, throttled. WP9's design notes are in Part D.
- **LP7-06 — One email across several organisations (UAT round 2, K1 option C):** *(added 2026-11-12)* **Foundation laid by Phase 3 Round 2 PR1 (`phase3-round2-foundation`):** memberships per organisation, the organisation selector and fail-closed direct reads; PR2 (#412, merged 2026-12-06) added the screens and the second organisation's creation (Add company on the picker, `POST /organisations`). a consultant serving two unrelated customers signs in once and picks the organisation. Redesigns the one-organisation profile, the guard and RLS; until then such a consultant uses one account per organisation (K1 option A).
- **LP7-07 — Multi-gas refrigerant form (UAT round 2, K5 option B):** *(added 2026-11-12)* one form takes several gas lines and writes one record per gas behind the scenes; a reviewer rejects only the wrong gas's record; one evidence pack. The build waits for G6. **Design done (2026-11-13):** `uat2-refrigerant-multigas-design`, whose owner decisions are in Decisions 2026-11-13 (second). The build has three parts:
  - **Web:** a gas-set form replaces the single-gas Refrigerants form. A set is one subsidiary, one location and one year, and it saves through today's per-record endpoints. The `/emissions` drawer shows the gas.
  - **CO2:** a catalogue entry, an erratum IPCC edition (ordinal 3, superseding `TONYAI-EF-TR-UK-2026.11-AR6-SEALED`) that adds the CO2 row from `Revision MD.md` §4.6, and an expand-only migration widening the boundary mapping CHECK. This part does not depend on the form, and the owner may move it ahead of the pilot.
  - **Specs:** the draft requirements in the design become this card's spec deltas.

  No new API endpoint is needed. The gas on `/review` is not part of this card; it shipped before the pilot as `uat2-review-shows-gas` (#326).
- **LP7-08 — Source publication date on factor releases (UAT round 2, S2 remainder):** *(added 2026-11-12)* a `source_publication_date` the reviewer supplies from the source (never invented), write-once on sealed releases with an audited event, shown beside the seal date; and the seal date in issued reports, which needs a report dataset schema version.
- **LP7-09 — Market-based Scope 2, certificates, avoided emissions, self-generation Cases B and C (UAT round 3, spec v2.5 §2.2, §2.6):** *(added 2026-11-20; Decisions 2026-11-20, D7)* market-based Scope 2 with the GHG Protocol fallback hierarchy; certificate fields (I-REC / YEK-G reference and certified kWh) and a zero-factor row for certified self-consumed renewables; the avoided-emissions disclosure (GV-SG-3, 173.60 t, never in totals); Case B (exports required, a gross bill) and Case C (off-grid). Self-generation Case A (LP4-07) leaves `generationTopology` ready for both. Design basis: `uat3-decisions`. *(Added 2026-11-30.)* Open: whether the avoided-emissions disclosure (GV-SG-3) is its own "for information" section of a report or a footnote is undecided; this card's design settles it. Source: `docs/uat/Tonyai_bug_report_v3.md` §5.1.
- **LP7-04 — GA and selected maintenance:** depends on G6 and the chosen GA scope. Decide support/commercial requirements, operational capacity and only then prioritise advanced analytics, templates, dark mode, linked revisions and F18 maintenance. No automatic microservice rewrite.

**G7:** independently defined GA acceptance passes. Scope 3, sharing and suppliers are not all mandatory for GA unless the user explicitly makes them part of that release.

## Post-pilot

Phase 5 and the post-launch operations of the former planning file, verbatim. Their items are executed as LP7.

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1665–1682 at tag planning-file-final; only relative link targets were recomputed. -->

### Phase 5 — Post-launch growth — executed as LP7; GA is dated at G6 (re-baselined 2026-09-27; was 2027-03-31)

> Created 2026-09-21 by moving everything that is not a pilot requirement out of Phase 3. The item text stays where it was written (Phase 3 above) so its design notes are not duplicated; this list is the ORDER.

1. **WP11 — Scope 3** (its factor-model groundwork already landed in Phase 4)
2. **WP10 — Report sharing** (WP9's transport exists by then; the report-scope decision is its entry condition)
3. **WP12 — Supplier management** (depends on WP11)
4. **WP14 — Analytics**, in the existing API first
5. **Workflow notification emails** — WP9's submit/approve/reject events and anomaly alerts (LP7-05; moved out of the pilot 2026-09-27)
6. Dark mode · the two missing report templates (Subsidiary Comparison, Supplier ESG Scorecard) · FR §4.3 revision workflow · VAR §5.1 boundary checks · bulk review · spec reconciliation (routes, FR §6 `voided`)

### Post-launch operations **(launch-add)**

- [ ] Annual factor-library update **execution cadence** (the process itself — incl. errata handling — is *defined* in Phase 4; new versions, never mutate history)
- [ ] Monitoring/alert review, incident-response process, support channel
- [ ] Dependency & security update cadence
- [ ] Roadmap grooming — keep this file current

