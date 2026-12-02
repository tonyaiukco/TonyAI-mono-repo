# AGENTS.md

Instructions for Codex, and for any agent that loads `AGENTS.md`, in the TonyAI repository.

## Read first

1. **[`CLAUDE.md`](CLAUDE.md) is the rulebook for every agent, not only Claude.** Its Language, Architecture, Security & data, Frontend and Workflow rules (Git and pull requests included) apply to you in full. Where it names Claude-only tooling (the subagents in `.claude/agents/`, the skills in `.claude/skills/`), read those Markdown files as the house recipe for the task and follow the recipe.
2. **The planning homes** ([`docs/README.md`](docs/README.md) indexes them). Read [`docs/status/STATUS.md`](docs/status/STATUS.md), your task card in [`docs/plan/backlog.md`](docs/plan/backlog.md), sections B1–B4 and B8–B9 of [`docs/plan/execution-rules.md`](docs/plan/execution-rules.md), and the findings your card cites in [`docs/plan/architecture-assessment-2026-09-27.md`](docs/plan/architecture-assessment-2026-09-27.md). A decision cited by identifier or date: its row in [`docs/decisions/README.md`](docs/decisions/README.md), then that one entry. Earlier review follow-ups of your package: its one file in [`docs/plan/open-questions/README.md`](docs/plan/open-questions/README.md). Check the code itself; these files are a plan, not proof.
3. **[`docs/plan/hosted-roadmap.md`](docs/plan/hosted-roadmap.md)** is the deployment plan for the hosted phase (QA and the pilot, about two to three months): Supabase Cloud (Pro) in North EU — Stockholm (`eu-north-1`) for the database, Auth and Storage; the web and API on Azure Container Apps in Sweden Central (`swedencentral`); both built from scratch; its work packages and the owner-run live operations. The self-hosted plan [`docs/paused/selfhost/Azure_roadmap_plan.md`](docs/paused/selfhost/Azure_roadmap_plan.md) is paused.

## How you work

**Claude Code orchestrates; you implement the tasks handed to you** (owner decision 2026-11-07, [D-20261107-02](docs/decisions/log/2026-11.md#d-20261107-02)). Claude Code is the orchestrator, the planner and the only writer of planning state. You take a task only when Claude Code hands it to you at the owner's request, as a task card built from the starter prompt in `docs/plan/execution-rules.md` § B9: implement it on its own branch and PR, with tests and green CI, within the card's scope. Do **not** edit `docs/status/`, `docs/plan/backlog.md`, `docs/decisions/` or `docs/plan/open-questions/`; put your status (what changed, verification, open items) in the PR description, using the handoff of § B9, for Claude Code to record. Do not start unassigned work; ask through the owner when a card is unclear. The owner reviews and merges every pull request and runs or approves every live cloud operation. The development machine has 16 GB: run one Supabase stack at a time, and stop it before heavy Docker builds.

- **Contracts and migrations** no longer need a slot, but a change to `packages/shared-types/src/index.ts`, `apps/web/lib/api.ts` or the error-code registry, and every migration, merges alone and first. Inspect every generated migration and delete the spurious `DROP INDEX activity_records_reporting_entity_period_category_key` (CLAUDE.md, Architecture rules).
- **Work in your own worktree or clone**, branched from current `main`.
- **The self-hosted Supabase route is paused — never delete any of it.** R3, R4, `infra/selfhost/**`, `infra/terraform/selfhost/**`, the `qa/` Terraform roots, `infra/scripts/{r3_,qa_,selfhost_,replacement_}*`, runbooks 07–10, their workflows and their Azure resources stay. Do not run, dispatch or extend them until the owner resumes the work (after the pilot launch, to move the Supabase side to Azure). Their CI gates run only by hand: the self-hosted scripts import most hosted modules (`pooler`, `bootstrap_backend`, …), so before merging any change to `infra/scripts/**`, `infra/tests/**`, `infra/terraform/**`, `infra/config/**`, `infra/selfhost/**` or these two workflows, dispatch `selfhost-checks.yml` and `qa-infra.yml` on the PR's branch and report both runs.

## Independent review (not optional)

A change to the calculation path, factor immutability, RLS/auth, tenant isolation, the record lifecycle (locking/approval), a CI gate, the deployment gate or secrets handling gets a fresh-eyes review **before the PR opens**. Run it as separate review sessions that did not write the change, each briefed from `.claude/agents/security-rls.md` and `.claude/agents/qa-auditor.md` (in parallel); add `.claude/agents/architect.md` for a Prisma schema or `@tonyai/shared-types` contract change, `.claude/agents/devops-cloud.md` for infrastructure, and `.claude/agents/data-factors.md` for factor data. Give each a self-contained brief (branch, diff range, what changed and why, the attacks and gaps to probe), ask what it *verified*, and put the outcome in the PR description. Re-review when the PR grows a second material design.

## Live cloud operations

Owner-run from the owner's machine, or run by you only with the owner's explicit approval for that one operation. A merged PR or a passing mock never authorizes an apply, a deploy, a migration against the cloud or a deletion. Secrets are typed at hidden prompts and live in the owner's password manager and Key Vault — never in chat, git, Terraform state, logs or a PR. The seed never runs against the cloud.

## Non-negotiables

CLAUDE.md states them and binds you in full (Read first, item 1). In short:

- Everything in the repository is English, apart from CLAUDE.md's three exceptions.
- Never push to `main`; work on a `feat/`, `chore/` or `fix/` branch; the owner merges.
- Never invent an emission factor, and never change a historic calculation snapshot.
- Never weaken the API guard's tenant scoping or RLS, and never `FORCE` RLS.
- Every mutation writes one `audit_log` row; nothing updates or deletes one.
- A new table gets its runtime grant and its `runtime-role.mjs` entry.
- Types come only from `@tonyai/shared-types`; the web reaches the API only through `api.ts`.
- Docs go in their own homes, with no target dates; never commit `.env*`, `dist/`, `generated/` or `*.tsbuildinfo`.

Two points CLAUDE.md does not spell out for you:

- **UI copy and API errors:** every user-facing string goes through the TR/EN catalogues in `apps/web/messages/`, and an API refusal a screen words gets a registered error code — follow [`.claude/skills/localise-ui/SKILL.md`](.claude/skills/localise-ui/SKILL.md) and [`docs/architecture/localisation.md`](docs/architecture/localisation.md).
- **OpenSpec is local only (owner decision 2026-11-25):** `openspec/` is git-ignored; never commit or push it, and never cite a path into it in the repository. Your plan is the task card; what a reader needs goes into the PR description. Name a change by its name, never by a path.

## Before you hand off

Run `pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test` (Node 22; `pnpm`, never `npx`), plus `pnpm --filter @tonyai/api test:int` and the RLS probes when the change touches the API's data path. Report which ran, where, on which commit, and what you could not run — never a check you did not execute.
