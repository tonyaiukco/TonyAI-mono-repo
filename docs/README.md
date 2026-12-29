# Documentation

Every document under `docs/`, what it is for and its class. Start with [`status/STATUS.md`](status/STATUS.md) — the only planning document read at the start of a session — and open anything else only when the task needs it. Setup and commands for contributors are in the repository's [`README.md`](../README.md); repository rules are in [`CLAUDE.md`](../CLAUDE.md).

**Classes.** *living* — describes the system or the plan as it is, and is kept current; *source record* — an original input that is cited and stays unchanged (a correction is a new edition); *archive* — a finished round or plan kept for the record.

## Where planning knowledge lives

| Kind | Home | Read |
|---|---|---|
| Where the project stands | [`status/STATUS.md`](status/STATUS.md) | at session start |
| Hosted releases | [`status/releases.md`](status/releases.md) | when a release matters |
| Scope, gates and their order | [`plan/launch-plan.md`](plan/launch-plan.md) | when a gate matters |
| Task cards and their state | [`plan/backlog.md`](plan/backlog.md) | your card |
| How work is assigned, done and handed off | [`plan/execution-rules.md`](plan/execution-rules.md) | when assigned a card |
| Review follow-ups, one file per package | [`plan/open-questions/`](plan/open-questions/README.md) | one group, via its index |
| Decisions, by identifier | [`decisions/`](decisions/README.md) | one entry, via its index |

**Rules for these homes.** The orchestrator (Claude Code) is the only writer; a delegated task reports in its pull-request description and the orchestrator records it in its next change. `STATUS.md` is rewritten in place, at most 80 lines and 6,000 bytes, with no calendar date; what was built and proved stays in the pull request. A hosted release gets one line in `releases.md`. A finished card is reduced to one line. A decision gets the next identifier of its day (`D-YYYYMMDD-NN`) and a row in the decision index, and its text is never rewritten. An open question goes in the file of its package. **No document states a target date** for the pilot, a launch, a gate, go-live or an external engagement; the owner keeps the schedule ([D-20261130-04](decisions/log/2026-11.md#d-20261130-04)). Dates of record stay. No other status, roadmap or handoff file is created. `infra/tests/docs_knowledge.test.mjs` enforces the budget, links, this index, the decision chain, the cited sources and the instruction surfaces.

## Index

| Document | Class | Purpose |
|---|---|---|
| [`status/STATUS.md`](status/STATUS.md) | living | Where the project stands: release, in flight, owed, next, sequence. Read at session start. |
| [`status/releases.md`](status/releases.md) | living | One line per hosted release: date, revision, pull request, retest. |
| [`plan/launch-plan.md`](plan/launch-plan.md) | living | Pilot scope, the gates G0–G6 in order with what each requires and whether it is met, long-lead items, launch-blocking questions. |
| [`plan/product-package-plan.md`](plan/product-package-plan.md) | living | The approved plan for product package v1.1 (LP4-10): its 13 pull requests, dependencies, pending decisions and acceptance criteria. |
| [`plan/backlog.md`](plan/backlog.md) | living | The assignment ledger and the LP0–LP7 task cards; finished cards reduced to one line. |
| [`plan/execution-rules.md`](plan/execution-rules.md) | living | Start-here steps, fixed pilot scope and rules, working agreement, phase map, definition of done, assignment and handoff templates. |
| [`plan/open-questions/README.md`](plan/open-questions/README.md) | living | Index of the review follow-up groups; each group file is listed there. |
| [`plan/architecture-assessment-2026-09-27.md`](plan/architecture-assessment-2026-09-27.md) | archive | The architecture assessment of 2026-09-27 (findings F01–F18, cited by the task cards). |
| [`plan/post-pilot-design-notes.md`](plan/post-pilot-design-notes.md) | living | Design constraints already decided for post-pilot features, cited by the LP7 cards. |
| [`plan/hosted-roadmap.md`](plan/hosted-roadmap.md) | living | The hosted route: Supabase Cloud and Azure Container Apps for QA and the pilot — environments, work packages, operation records. |
| [`plan/Pilot_launch_v4.md`](plan/Pilot_launch_v4.md) | archive | The UAT v4 sprint plan and its package ledger; cited by decisions and a migration. |
| [`decisions/README.md`](decisions/README.md) | living | Index of every decision by identifier; the monthly logs under `decisions/log/` are listed there. |
| [`api/bounded-access.md`](api/bounded-access.md) | living | API contract: pagination, limits and bounded reads. |
| [`api/endpoints.md`](api/endpoints.md) | living | API contract: the endpoint reference. |
| [`api/report-datasets.md`](api/report-datasets.md) | living | API contract: report datasets and their examples. |
| [`api/reporting-context.md`](api/reporting-context.md) | living | API contract: reporting context and year rollover. |
| [`api/reports-and-issuance.md`](api/reports-and-issuance.md) | living | API contract: report generation and issuance. |
| [`architecture/data-model.md`](architecture/data-model.md) | living | Data model and roles. |
| [`architecture/localisation.md`](architecture/localisation.md) | living | Localisation: catalogues, error codes, numbers and dates. |
| [`architecture/observability.md`](architecture/observability.md) | living | Observability: logs, traces, health. |
| [`architecture/security.md`](architecture/security.md) | living | Security model: tenant isolation, RLS, roles, audit. |
| [`development/ai-workflow.md`](development/ai-workflow.md) | living | How the AI agents and skills are used in this repository. |
| [`development/commands.md`](development/commands.md) | living | Commands and operator tools. |
| [`development/local-setup.md`](development/local-setup.md) | living | Local setup. |
| [`development/repository-layout.md`](development/repository-layout.md) | living | Repository layout. |
| [`development/testing.md`](development/testing.md) | living | Testing guide: suites, CI jobs, the documentation test. |
| [`development/troubleshooting.md`](development/troubleshooting.md) | living | Troubleshooting guide. |
| [`md_docs/calculation_logic.md`](md_docs/calculation_logic.md) | living | Calculation engine and placeholder factor values; its path is the placeholder seed's `source`, so it never moves. |
| [`md_docs/Revision MD.md`](md_docs/Revision%20MD.md) | source record | The reviewer-signed TR factor package source (Turkish; a copy with the customer's names redacted; cited by sealed factor releases; pinned by digest). |
| [`md_docs/functional_requirements.md`](md_docs/functional_requirements.md) | living | Functional requirements. |
| [`md_docs/permissions_and_roles.md`](md_docs/permissions_and_roles.md) | living | Permissions and role-based access. |
| [`md_docs/validation_anomaly_rules.md`](md_docs/validation_anomaly_rules.md) | living | Validation and anomaly detection rules. |
| [`md_docs/data_entry_page.md`](md_docs/data_entry_page.md) | living | Page spec: Data Entry. |
| [`md_docs/ui_spec.md`](md_docs/ui_spec.md) | living | UI specification; §11 holds the tier-naming terminology rule. |

`md_docs/` keeps its name because two paths in it are data: `md_docs/Revision MD.md` is stored in sealed factor-release files and printed in issued reports, and `md_docs/calculation_logic.md` is the placeholder seed's `source`. `md_docs/Revision MD.md` is a redacted copy pinned by SHA-256 in the documentation test; it names its signed original's SHA-256, and the owner keeps the original ([D-20261225-09](decisions/log/2026-12.md#d-20261225-09)).

## Where the former planning file went

`docs/roadmap_docs/project_status_roadmap_phases.md` (1,906,117 bytes, 3,972 lines) was retired on 2026-11-30 ([D-20261130-05](decisions/log/2026-11.md#d-20261130-05)). Line numbers are those of the tagged file. *Verbatim*: moved unchanged except recomputed link targets (and an anchor line before each decision). *Reduced*: finished cards and DONE ledger rows cut to one line. *Rebuilt*: rewritten against the rules in force. *Dropped*: only in the tag.

| Lines | Section | Mode | Now |
|---|---|---|---|
| 1–43 | Title, preamble, update rules | dropped | this file and `CLAUDE.md` |
| 44–240 | Current status (ten pull-request narratives), Next up | dropped | [`status/STATUS.md`](status/STATUS.md) written new; [`status/releases.md`](status/releases.md) seeded from them |
| 241–276 | Launch plan | rebuilt | [`plan/launch-plan.md`](plan/launch-plan.md) |
| 277–299 | Two-tool lanes (superseded) | dropped | — |
| 300–348 | Assignment ledger | reduced | [`plan/backlog.md`](plan/backlog.md) |
| 349–486 | Part B heading; B1–B4 | rebuilt | [`plan/execution-rules.md`](plan/execution-rules.md) |
| 487–821 | B5 task cards | reduced | [`plan/backlog.md`](plan/backlog.md) |
| 822–847 | B6 parallel dispatch, B7 dates | dropped | — |
| 848–969 | B8–B9 | rebuilt | [`plan/execution-rules.md`](plan/execution-rules.md) |
| 970–1386 | Part C, appendices | verbatim | [`plan/architecture-assessment-2026-09-27.md`](plan/architecture-assessment-2026-09-27.md) |
| 1387–1404 | Part D heading; What works today | dropped | — |
| 1405–1416 | Known gaps / placeholders | verbatim | [`plan/open-questions/known-gaps.md`](plan/open-questions/known-gaps.md) |
| 1417–1483 | Roadmap intro, Phases 0–2 | dropped | — |
| 1484–1636 | Phase 3 | verbatim | [`plan/post-pilot-design-notes.md`](plan/post-pilot-design-notes.md), cut down on 2026-12-25 |
| 1637–1664 | Phase 4 | dropped | each open box mapped to a task card first |
| 1665–1682 | Phase 5; Post-launch operations | verbatim | [`plan/backlog.md`](plan/backlog.md), "Post-pilot" |
| 1683–2245 | Open questions | verbatim | [`plan/open-questions/`](plan/open-questions/README.md), one file per group |
| 2246–2719 | Decisions log | verbatim | [`decisions/log/`](decisions/README.md), one file per month |
| 2720–3972 | Delivered (pull-request history), session log, archive of superseded status entries | dropped | — |

## Removed documents

Removed on 2026-12-30 ([D-20261230-01](decisions/log/2026-12.md#d-20261230-01)): `uat/v4_qa_handover.md`, QA's checklist for the v4 sprint, after the tests were done. The last commit of `main` that holds it is `2a6d50c02d57e3e1f54985b7696f8d6eb7751b19`; its note on the invoice reader is in the [open questions](plan/open-questions/2026-11-30-go-live-readiness-review-rev-3-against-the-repository.md).

Removed on 2026-12-25 ([D-20261225-05](decisions/log/2026-12.md#d-20261225-05)). Each is in git history at commit `4224974f763f0dd7215bd6ea00f9e0bd91430b61`, the last one of `main` that holds them; the same commit has the full text of the documents that were cut down in that change (`plan/hosted-roadmap.md`, `plan/post-pilot-design-notes.md`, `plan/open-questions/`, the runbooks, `md_docs/`).

| Document | Replaced by |
|---|---|
| `uat/archive/uat_phase1.md`, `uat_round2.md`, `uat_round3.md`, `uat_round3_results.md` | QA's rounds in [`status/STATUS.md`](status/STATUS.md). [D-20261124-02](decisions/log/2026-11.md#d-20261124-02) cites §7.14 and §11 of round 3. |
| `uat/archive/l10_hosted_acceptance.md` | G2's evidence in [runbook 11](../infra/runbooks/11-qa-hosted.md#g2-closure-2026-11-08). |
| `plan/open-questions/`: the R004-A1, r004 rollout, L9 combined closure and QA round-1 groups | Closed; what was still open moved to the [backlog](plan/backlog.md) (LP5-03, and BUG-05 under Post-pilot) and [known gaps](plan/open-questions/known-gaps.md). |
| `uat/uat_phase1_feedback_round1.md`, `uat/TonyAI BUG Report MD_v2.md` | Both first rounds are answered; the map-based address entry (BUG-05) is under Post-pilot in the [backlog](plan/backlog.md). |
| `uat/Tonyai_bug_report_v3.md` (held the text of `TONYAI-MASTER-COMP-v2.4`, which code cites as "spec v2.4") | [`md_docs/calculation_logic.md`](md_docs/calculation_logic.md) for the formulas, vectors, gas in kWh and self-generation, [D-20261120-01](decisions/log/2026-11.md#d-20261120-01) (D4 is the 422 rule of v2.4 §1.1) and [D-20261112-01](decisions/log/2026-11.md#d-20261112-01) (K1–K5, S1–S3). |
| `uat/v4/tonyai_hesaplama_motoru_sapma_analizi_ve_kesin_spesifikasyon_v2_1.md` (`TONY-CALC-ENGINE-SPEC-V2.1`; code and sealed factor rows cite its sections) | The rules: [`md_docs/calculation_logic.md`](md_docs/calculation_logic.md). The factors, gases, leak rates and default composition: `packages/db/factor-releases/tr-2026-11-v2-1/` and `tr-fire-2026-11-v2-1/`. The nine vectors (§3, GV-1 to GV-9): the specs beside those releases and `apps/api/test/int/tr-factor-package.int.spec.ts`. The owner keeps the signed original and brings a new specification ([D-20261225-10](decisions/log/2026-12.md#d-20261225-10)). |
| `uat/v4/TonyAI_BUG_Report_v4.md` | Its fixes are in LP4-08 ([backlog](plan/backlog.md)); QA's tests are done ([D-20261230-01](decisions/log/2026-12.md#d-20261230-01)); the refill rule (BUG-17) is specification v2.1's, retested by the owner. |
| `uat/v4/tonyai_INC-2.8_fuel_bulk_ingestion_and_proof.md` | The general bulk upload ([D-20261201-09](decisions/log/2026-12.md#d-20261201-09)); the invoice comparison is in [`api/endpoints.md`](api/endpoints.md) (`/fuel-batches/:id/evidence-assistant`); its §10 is under Post-pilot in the backlog. |
| `uat/v4/tonyai_INC-2.6_access_structure_onboarding.md` (code cites its sections) | §1 and §6, roles and powers: [`md_docs/permissions_and_roles.md`](md_docs/permissions_and_roles.md) and `ROLE_CAPABILITIES`. §1.1 and §1.2, approval, recall and resubmission: [`architecture/security.md`](architecture/security.md#record-lifecycle-who-decides-a-record). §2, §3 and §5, tree and consolidation: [`architecture/data-model.md`](architecture/data-model.md). §4, central reporting: [`architecture/security.md`](architecture/security.md#central-reporting-the-grant-and-single-entry). §7, onboarding: [`api/endpoints.md`](api/endpoints.md). §9, not built: the [backlog](plan/backlog.md), "Post-pilot". |
| `uat/v4/tonyai_INC-2.9_bulk_evidence_review_opinion.md` (code cites its sections) | §2, accepted documents: [`md_docs/data_entry_page.md`](md_docs/data_entry_page.md). §3, bulk upload: [D-20261201-09](decisions/log/2026-12.md#d-20261201-09). §4 and §5, the assistant: [`architecture/security.md`](architecture/security.md) and [`api/endpoints.md`](api/endpoints.md). §4.2, electricity, water and gas, not built: the [design notes](plan/post-pilot-design-notes.md). |
| `uat/v4/tonyai_increment_v2.5_naturalgas_kwh_and_self_generation (1).md` (cited as "spec v2.5") | [`md_docs/calculation_logic.md`](md_docs/calculation_logic.md), with its vectors; Cases B and C and certificates are LP7-09 in the [backlog](plan/backlog.md). |
| `uat/v4/TONYAI_GoLive_Readiness_Review.md` | Its [audit against the repository](plan/open-questions/2026-11-30-go-live-readiness-review-rev-3-against-the-repository.md). |
| `infra/staging-deployment.md` | [`development/testing.md`](development/testing.md) (CI's image rules) and the [runbooks](../infra/README.md). |
| `infra/azure-deploy/SKILL.md` | The [runbooks](../infra/README.md). |

Removed on 2026-11-30 after a per-file check that each holds no open finding, acceptance criterion, decision or test vector recorded nowhere else. Each is still in the tag (see [History](#history)).

| Document | Replaced by |
|---|---|
| `md_docs/arda_vercel.md` | The prototype prompt; `apps/web` and the frontend conventions in `CLAUDE.md`. |
| `md_docs/component_inventory_and_wireframes.md` | `apps/web/components/`; the page specs above. |
| `md_docs/product_overview.md` | The overview in the repository's `README.md`. |
| `md_docs/suppliers_page.md` | Post-pilot (LP7-03); its sketch is pointed to from that card in the backlog. |
| `md_docs/api_shapes_and_state_logic.md` | [`api/`](api/endpoints.md) and `@tonyai/shared-types`. |
| `md_docs/data_models_and_json_mocks.md` | `packages/db/prisma/schema.prisma`, [`architecture/data-model.md`](architecture/data-model.md). |
| `md_docs/overview_page.md` | `functional_requirements.md` §2 and [`api/reporting-context.md`](api/reporting-context.md). |
| `md_docs/emissions_page.md` | `apps/web/app/emissions/`; the intensity denominators in [`architecture/data-model.md`](architecture/data-model.md). |
| `md_docs/subsidiaries_page.md` | `apps/web/app/subsidiaries/`; roles in `permissions_and_roles.md`; the geography confirmation in `functional_requirements.md` §3.3. |
| `md_docs/report_page.md` | [`api/reports-and-issuance.md`](api/reports-and-issuance.md) (the live preview, its data warning, the generation log); the export column contract in `functional_requirements.md` §5.4. |
| `tech_docs/carbon_dashboard_design_explanation.md` | [`architecture/`](architecture/security.md) and the agent definitions in `.claude/agents/`. |
| `tech_docs/tech_stack_ve_mimari_anlatimi.md` | The architecture section of the repository's `README.md`; [`architecture/security.md`](architecture/security.md). |
| `tech_docs/technical_analysis.md` | The task cards in [`plan/backlog.md`](plan/backlog.md); `permissions_and_roles.md`. |
| `tech_docs/yapay_zeka_takim_yapisi.md` | `.claude/agents/` and [`development/ai-workflow.md`](development/ai-workflow.md). |

## History

The tag `planning-file-final` is on commit `23b890d07eb1eeb13d068887dc1c159543b80ad3` of `main`, the last commit that holds the complete former planning file and the removed documents; the hash works even if the tag is lost. To print them:

```bash
git show planning-file-final:docs/roadmap_docs/project_status_roadmap_phases.md
git show planning-file-final:docs/md_docs/arda_vercel.md
```

Any other document removed on 2026-11-30 prints the same way, by its former path under `docs/`; one removed on 2026-12-25 prints with its commit in place of the tag.
