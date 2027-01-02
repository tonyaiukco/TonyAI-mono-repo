# Open questions

Review follow-ups and findings that were not fixed in the change that raised them: one file per review group (a package or a pull request). Until G6 (the pilot is validated), a review finding that is not a correctness, security or data-integrity defect is filed here, not fixed.

**How to use this directory.** Open the one group you need from the table; do not read the whole directory. A new finding is appended to the file of its package; a new package opens a new file named `<date>-<slug>.md` with a row in this table. The orchestrator is the only writer. No group uses strike-through: a closed, fixed, resolved, bounded or superseded entry keeps its bullet as a short closure marker naming its resolution, and its earlier wording is at commit `08f57e64`; the open ones are triaged after the pilot. "Items" counts top-level bullets (a group written as one paragraph counts 1); "Launch-blocking" is filled only where the group's own heading says so. Where a group keeps finished entries, the count says how many and how they finished. Closure markers and historical entries stay in place, because decisions and pull requests cite entries by their bullet position. "Counted done" means counted as done for now under [D-20261230-02](../../decisions/log/2026-12.md#d-20261230-02); no pass is claimed, and a new finding reopens the item.

| Group | Filed | Package or pull request | Items | Launch-blocking |
|---|---|---|---|---|
| [LP4-10 change 02 follow-ups](2026-12-31-natural-gas-v31.md) | 2026-12-31 | LP4-10 change 02, `feat/natural-gas-v31` (#502) | 26 (2 fixed by #503) | — |
| [LP4-10 change 01 follow-ups](2026-12-30-company-selection.md) | 2026-12-30 | LP4-10 change 01, `fix/dynamic-company-selection` | 12 (1 decided) | — |
| [LP2-04 hosted production follow-ups](2026-12-16-lp2-04-production-foundation.md) | 2026-12-16 | hosted production foundation, release, guards, the owner's foundation reconciliation, the cutover tooling and the Deploy Production workflow (#454–#477, D-20261216-01, D-20261223-01, D-20261225-01) | 16 | — |
| [O7 dashboard completeness follow-ups](2026-12-15-o7-dashboard-completeness.md) | 2026-12-15 | dashboard-completeness foundation, API and UI (#450–#452) | 16 (1 counted done, no pass) | — |
| [Phase 3 Round 7 PR 3 follow-ups](2026-12-10-phase3-round7-pr3.md) | 2026-12-10 | round7 organisation lifecycle (#442–#448) | 7 | — |
| [Self-hosted route retirement follow-ups](2026-12-10-selfhost-retirement.md) | 2026-12-10 | chore/retire-selfhost-route (D-20261210-03) | 2 | — |
| [Phase 3 Round 7 PR 1 follow-ups](2026-12-10-phase3-round7-pr1.md) | 2026-12-10 | round7-contracts-and-schema (#438) | 4 | — |
| [Phase 3 Round 6 PR 3 follow-ups](2026-12-09-phase3-round6-pr3.md) | 2026-12-09 | Round 6 item 41, the company chart (#434) | 4 | — |
| [Phase 3 Round 6 PR 2 follow-ups](2026-12-09-phase3-round6-pr2.md) | 2026-12-09 | phase3-round6-descendant-access-and-review-routing (#429, #431, #432) | 5 | — |
| [Phase 3 Round 6 PR 1 follow-ups](2026-12-09-phase3-round6-pr1.md) | 2026-12-09 | phase3-round6-foundation (#428) | 5 | — |
| [Phase 3 Rounds 4 and 5 PR 2 follow-ups](2026-12-08-phase3-round4-round5-pr2.md) | 2026-12-08 | phase3-round4-round5-ui (#425), K1 (#426) | 13 (1 counted done, no pass) | — |
| [Phase 3 Round 5 PR 1 follow-ups](2026-12-07-phase3-round5-pr1.md) | 2026-12-07 | phase3-round5-data-contracts (#423) | 8 (1 counted done, no pass) | — |
| [Phase 3 Round 3 follow-ups](2026-12-06-phase3-round3.md) | 2026-12-06 | phase3-round3-qa-fixes (#416, #419, #418) | 20 (1 counted done, no pass; 1 obsolete-note record) | — |
| [Phase 3 Round 2 PR3 follow-ups](2026-12-06-phase3-round2-pr3.md) | 2026-12-06 | phase3-round2-boundary-review-and-notices (#414) | 18 (1 answered; 1 closed for the skill) | — |
| [Phase 3 Round 2 PR2 follow-ups](2026-12-06-phase3-round2-pr2.md) | 2026-12-06 | phase3-round2-access-tree-and-upload | 17 | — |
| [Phase 3 Fixes v3 follow-ups](2026-12-04-phase3-fixes-v3.md) | 2026-12-04 | #400–#407 | 21 (1 resolved) | — |
| [Phase 3 memberships and bulk upload follow-ups](2026-12-01-phase3-memberships-and-bulk-upload.md) | 2026-12-01 | phase3-memberships-and-bulk-upload, phase3-follow-ups-group-a, phase3-follow-ups-group-b | 33 (13 resolved, 4 closed, 11 decided and waiting on their work) | — |
| [Phase 3 organisation and review follow-ups](2026-12-01-phase3-organisation-and-review.md) | 2026-12-01 | phase3-organisation-and-review-fixes | 2 | — |
| [Repository hygiene follow-ups](2026-11-30-repo-hygiene.md) | 2026-11-30 | prune-repo-dead-weight | 1 | — |
| [Knowledge reorganisation follow-ups](2026-11-30-knowledge-reorganisation.md) | 2026-11-30 | reorganise-repo-knowledge | 8 | — |
| [Known gaps / placeholders](known-gaps.md) | — | — | 3 | — |
| [Go-Live Readiness Review Rev.3 against the repository](2026-11-30-go-live-readiness-review-rev-3-against-the-repository.md) | 2026-11-30 | fd875796 | 3 | — |
| [Specification v2.1 follow-ups](2026-11-29-specification-v2-1-follow-ups.md) | 2026-11-29 | calc-engine-v2-1-conformance | 4 | — |
| [WP10 PR A follow-ups](2026-11-28-wp10-pr-a-follow-ups.md) | 2026-11-28 | inc29-evidence-assistant | 3 | — |
| [Fuel batch history follow-ups](2026-11-28-fuel-batch-history-follow-ups.md) | 2026-11-28 | feat/fuel-batch-history | 6 (1 fixed) | — |
| [WP10 PR B follow-ups](2026-11-28-wp10-pr-b-follow-ups.md) | 2026-11-28 | inc29-evidence-assistant | 8 | — |
| [WP9 PR B follow-ups](2026-11-27-wp9-pr-b-follow-ups.md) | 2026-11-27 | inc28-fuel-bulk | 12 | — |
| [WP9 PR A follow-ups](2026-11-27-wp9-pr-a-follow-ups.md) | 2026-11-27 | inc28-fuel-bulk | 7 | — |
| [WP8 central reporting and onboarding follow-ups](2026-11-26-wp8-central-reporting-and-onboarding-follow-ups.md) | 2026-11-26 | inc26-central-reporter-onboarding | 12 (1 closed) | — |
| [WP7 group tree follow-ups](2026-11-26-wp7-group-tree-follow-ups.md) | 2026-11-26 | inc26-group-tree | 15 | — |
| [WP6 roles and approval chain follow-ups](2026-11-25-wp6-roles-and-approval-chain-follow-ups.md) | 2026-11-25 | inc26-roles-approval-chain | 11 (1 resolved) | — |
| [UAT round 3 follow-ups](2026-11-20-uat-round-3-follow-ups.md) | 2026-11-20 | uat3-decisions | 13 | — |
| [WP5 review and resubmit follow-ups](2026-11-25-wp5-review-and-resubmit-follow-ups.md) | 2026-11-25 | uat4-review-resubmit | 10 (1 resolved by WP6) | — |
| [WP4 idle sign-out follow-ups](2026-11-25-wp4-idle-sign-out-follow-ups.md) | 2026-11-25 | uat4-idle-session, #362 | 10 | — |
| [WP3 fire suppression follow-ups](2026-11-25-wp3-fire-suppression-follow-ups.md) | 2026-11-25 | uat4-fire-suppression-entry, #360 | 6 | — |
| [Review shows gas follow-ups](2026-11-13-review-shows-gas-follow-ups.md) | 2026-11-13 | uat2-review-shows-gas | 5 | — |
| [First-period typo ceiling follow-ups](2026-11-13-first-period-typo-ceiling-follow-ups.md) | 2026-11-13 | uat2-anomaly-typo-ceiling | 13 | — |
| [Standalone default subsidiary follow-ups](2026-11-13-standalone-default-subsidiary-follow-ups.md) | 2026-11-13 | uat2-standalone-default-subsidiary | 8 | — |
| [Consultant approval follow-ups](2026-11-12-consultant-approval-follow-ups.md) | 2026-11-12 | uat2-consultant-approval | 5 (1 closed) | — |
| [User access clarity follow-ups](2026-11-12-user-access-clarity-follow-ups.md) | 2026-11-12 | uat2-user-access-clarity | 2 | — |
| [Self-service registration follow-ups](2026-11-11-self-service-registration-follow-ups.md) | 2026-11-11 | — | 11 (1 bounded) | — |
| [UAT round 2 / team decisions copy notes](2026-11-12-uat-round-2-team-decisions-copy-notes.md) | 2026-11-12 | uat2-team-decisions-copy | 4 | — |
| [UAT round 2 / Data Entry layout notes](2026-11-11-uat-round-2-data-entry-layout-notes.md) | 2026-11-11 | — | 4 | — |
| [UAT round 2 / UI quick fixes notes](2026-11-11-uat-round-2-ui-quick-fixes-notes.md) | 2026-11-11 | — | 10 (1 done) | — |
| [UAT round 2 / anomaly short-history notes](2026-11-11-uat-round-2-anomaly-short-history-notes.md) | 2026-11-11 | — | 10 | — |
| [UAT round 2 / K3 notes](2026-11-10-uat-round-2-k3-notes.md) | 2026-11-10 | — | 3 (1 resolved) | — |
| [UAT round 2 / MGO notes](2026-11-10-uat-round-2-mgo-notes.md) | 2026-11-10 | — | 3 (1 resolved) | — |
| [Correctness package notes](2026-11-09-correctness-package-notes.md) | 2026-11-09 | — | 10 (1 done) | — |
| [G2 closure notes](2026-11-08-g2-closure-notes.md) | 2026-11-08 | — | 3 (2 shared with QA auto-deploy residuals) | — |
| [L10 8.8 and PR #285 notes not fixed in L10](2026-11-07-l10-8-8-and-pr-285-notes-not-fixed-in-l10.md) | 2026-11-07 | #285 | 3 | — |
| [L10 tooling follow-ups](2026-11-04-l10-tooling-follow-ups.md) | 2026-11-04 | — | 4 (1 closed) | — |
| [QA auto-deploy setup residuals](2026-11-04-qa-auto-deploy-setup-residuals.md) | 2026-11-04 | #268, #269 | 3 (1 historical; 2 shared with G2 closure notes) | — |
| [L9-A4D1 remaining evidence limits](2026-11-02-l9-a4d1-remaining-evidence-limits.md) (historical) | 2026-11-02 | — | 4 | — |
| [LP2-HQ L3 readback follow-ups](2026-10-29-lp2-hq-l3-readback-follow-ups.md) | 2026-10-29 | — | 1 | — |
| [Triaged list](2026-09-21-triaged-list.md) | 2026-09-21 | — | 79 | — |
