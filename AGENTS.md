# AGENTS.md

Instructions for Codex, and for any agent that loads `AGENTS.md`, in the TonyAI repository.

## Read first

1. **[`CLAUDE.md`](CLAUDE.md) is the rulebook for every agent, not only Claude.** Its Language, Architecture, Security & data, Frontend and Workflow rules (Git and pull requests included) apply to you in full. Where it names Claude-only tooling (the subagents in `.claude/agents/`, the skills in `.claude/skills/`), read those Markdown files as the house recipe for the task and follow the recipe.
2. **Start with [STATUS](docs/status/STATUS.md).** Open the assigned [card](docs/plan/backlog.md), [execution rules](docs/plan/execution-rules.md) B1–B4 and B8–B9, and relevant [launch gates](docs/plan/launch-plan.md). Follow [the documentation index](docs/README.md) for the subject. Use the [follow-up index](docs/plan/open-questions/README.md) for the relevant group. Check a finding against the current checkout before starting work.
3. **Resolve conflicting claims.** Follow [Evidence and decisions](CLAUDE.md#evidence-and-decisions). Check the [decision index](docs/decisions/README.md) for later amendments to each relevant clause. Verify implementation in source and tests, and deployment against [release evidence](docs/status/releases.md). Report any gap between scope, code, test results and release. A finished QA round alone does not establish a pass.
4. **Limit historical context.** Open archives only for a cited historical question. Treat memory as a lead and verify it before use. Search AgentMemory under `TonyAI-mono-repo` only for relevant lessons. Keep temporary state and one-off permissions out of persistent memory. Exclude private owner inputs from general indexing, commits and logs.
5. **Operations.** Consult the [hosted route](docs/plan/hosted-roadmap.md) for infrastructure work. Existing production releases and settings use [runbook 17](infra/runbooks/17-production-deploy.md). Never repeat the original QA data copy.

## How you work

**Claude Code orchestrates; you implement the tasks handed to you** (owner decision 2026-11-07, [D-20261107-02](docs/decisions/log/2026-11.md#d-20261107-02)). Claude Code is the orchestrator, the planner and the only writer of planning state. You take a task only when Claude Code hands it to you at the owner's request, as a task card built from the starter prompt in `docs/plan/execution-rules.md` § B9: implement it on its own branch and PR, with tests and green CI, within the card's scope. Do **not** edit `docs/status/`, `docs/plan/backlog.md`, `docs/decisions/` or `docs/plan/open-questions/`; put your status (what changed, verification, open items) in the PR description, using the handoff of § B9, for Claude Code to record. Do not start unassigned work; ask through the owner when a card is unclear. The owner reviews and merges every pull request and runs or approves every manual live cloud operation. The development machine has 16 GB: run one Supabase stack at a time, and stop it before heavy Docker builds.

- **Contracts and migrations.** Apply [B3.3](docs/plan/execution-rules.md#b33-shared-resources-that-need-coordination). Changes to `packages/shared-types/src/index.ts`, `apps/web/lib/api.ts`, the error-code registry and migrations normally merge alone and first. [D-20261230-04](docs/decisions/log/2026-12.md#d-20261230-04) allows each named LP4-10 change 01–08 to include its own contracts and migrations. Changes 09–13 are outside that exception. Coordinate shared writes and retain migration replay, compatibility and independent review. Inspect every generated migration and delete the spurious `DROP INDEX activity_records_reporting_entity_period_category_key` (CLAUDE.md, Architecture rules).
- **Work in your own worktree or clone**, branched from current `main`.
- **Hosted infrastructure only.** The self-hosted Supabase route is retired ([D-20261210-03](docs/decisions/log/2026-12.md#d-20261210-03)); do not reintroduce it. Hosted QA deploys through `infra/scripts/qa_autodeploy.py`, and the Infrastructure check (`infra.yml`) runs on every PR that changes `infra/**`.

## Independent review (not optional)

Follow the [independent review requirements](CLAUDE.md#independent-review) before opening a PR.

## Live cloud operations

The owner has authorised the [automatic hosted QA deployment](infra/runbooks/11-qa-hosted.md#automatic-deploy-on-merge). For an eligible `main` commit, the workflow waits for CI on that commit before applying pending migrations and rolling out the images.

The owner runs manual cloud operations from the owner's machine. An agent needs explicit owner approval for each manual operation, including a workflow dispatch that deploys or rolls back QA. Enter secrets at hidden prompts and store them in the owner's password manager and Key Vault. Keep secrets out of chat, Git, Terraform state, logs and PRs. The seed runs only locally.

## Non-negotiables

CLAUDE.md states them and binds you in full (Read first, item 1). In short:

- Everything in the repository is English, apart from CLAUDE.md's three exceptions.
- Never push to `main`; work on a `feat/`, `chore/` or `fix/` branch; the owner merges.
- Never invent an emission factor, and never change a historic calculation snapshot.
- Enforce selected membership scope. Use `recordScopeWhere` or `recordScopeSql` for activity records and derived figures. Never weaken the guard or RLS, and never `FORCE` RLS.
- Append an audit row for each change an operation makes. Existing audit rows are immutable.
- A new table gets its runtime grant and its `runtime-role.mjs` entry.
- Types come only from `@tonyai/shared-types`; the web reaches the API only through `api.ts`.
- Docs go in their own homes, with no target dates; never commit `.env*`, `dist/`, `generated/` or `*.tsbuildinfo`.

Two points CLAUDE.md does not spell out for you:

- **UI copy and API errors:** every user-facing string goes through the TR/EN catalogues in `apps/web/messages/`, and an API refusal a screen words gets a registered error code — follow [`.claude/skills/localise-ui/SKILL.md`](.claude/skills/localise-ui/SKILL.md) and [`docs/architecture/localisation.md`](docs/architecture/localisation.md).
- **OpenSpec is local only (owner decision 2026-11-25):** `openspec/` is git-ignored; never commit or push it, and never cite a path into it in the repository. Your plan is the task card; what a reader needs goes into the PR description. Name a change by its name, never by a path.

## Before you hand off

Run `pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test` (Node 22; `pnpm`, never `npx`), plus `pnpm --filter @tonyai/api test:int` and the RLS probes when the change touches the API's data path. For documentation changes also run `node --test infra/tests/docs_knowledge.test.mjs`. Report what ran, the base revision, any uncommitted changes, cached results and limitations.
