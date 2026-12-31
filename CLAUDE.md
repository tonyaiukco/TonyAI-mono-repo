# CLAUDE.md

Guidance for Claude Code (and the subagent team) when working in this repo.
Read this before making changes. Keep it short and high-signal — it loads every session.

## Project
TonyAI — multi-tenant carbon accounting / ESG SaaS for holding companies.
Headless architecture: **Next.js** web + **NestJS** api + **Supabase** (Postgres/Auth/Storage),
in a **Turborepo** monorepo with shared types. Overview in `README.md`; API contracts in `docs/api/`; architecture in `docs/architecture/`; specs in `docs/`.

## Language (strict)
**Everything created inside this project MUST be in English** — code, identifiers, variable/function/file names, comments, documentation, commit messages, UI copy, seed data, and any generated artifact. **Never produce Turkish content in the repo.** Chatting with the user happens in Turkish, but that never leaks into the project. **One exception (user decision, 2026-09-21 — a Turkish UI is a launch requirement):** the `tr` i18n message catalogue holds Turkish UI copy, and tests may carry Turkish strings as fixtures. Message keys, code, comments, docs and commits stay English. **A second exception (owner decision, 2026-11-05):** the reviewer-signed TR factor package source, `docs/md_docs/Revision MD.md`, stays in Turkish as the source that factor rows cite. Everything derived from it (release files, methodology, tests, docs) is English, and a correction to it is a new edition, not an edit. It is a redacted copy (owner decision, 2026-12-25): the reference customer's names are examples, every figure is as signed, and the owner keeps the signed original outside the repository. **The repository is public:** never write a customer's company name, account, unit or invoice number, plate, or file total into code, tests or docs; use made-up ones.

## Where things live
- `apps/web` — Next.js 16 frontend (App Router, Tailwind v4, shadcn/ui, Zustand)
- `apps/api` — NestJS 11 API (Prisma, Supabase JWT auth)
- `packages/shared-types` — canonical domain + API types (single source of truth)
- `packages/db` — Prisma schema, migrations, seed
- `e2e/` — Playwright · `docs/` — specs · `.claude/agents/` — 7-subagent team · `.claude/skills/` — reusable procedures

## Commands (pnpm, from repo root)
- `pnpm setup` — one-command local bootstrap (Supabase up → sync `.env` → migrate → seed)
- `pnpm dev` — web :3000 + api :3001 · `pnpm typecheck` · `pnpm build` · `pnpm test` (Vitest) · `pnpm e2e` (Playwright)
- `pnpm db:migrate | db:deploy | db:seed | db:reset`
- Local development uses Docker and the Supabase CLI. Choose a [seed account](README.md#seed-users) for the membership or approval flow you want to exercise.

## Architecture rules (do not break)
- **One source of truth for types:** add domain/API types to `@tonyai/shared-types`; never duplicate. On web, import via `@/lib/types` (re-exports it).
- **Frontend → backend only through `apps/web/lib/api.ts`** — no raw `fetch` or hardcoded URLs in pages. Backend persists **only** via Prisma (`@tonyai/db`).
- **Type-checking stays ON.** Never set `typescript.ignoreBuildErrors`; fix types instead of suppressing.
- API is versioned under `/api/v1`; validate input with `class-validator` DTOs.
- **Prisma migrations vs raw SQL:** the `activity_records` uniqueness lives in a raw `NULLS NOT DISTINCT` index Prisma can't express — every `prisma migrate dev` generation sees it as drift and emits a spurious `DROP INDEX activity_records_reporting_entity_period_category_key`. **Always inspect generated migrations and delete that DROP** before applying.

## Security & data rules (non-negotiable)
- **Tenant isolation.** The API runs as `tonyai_runtime` with `BYPASSRLS`. The guard resolves the caller's membership and services enforce its scope. For activity records and figures derived from them, use [`recordScopeWhere` or `recordScopeSql`](apps/api/src/activity-records/record-scope.ts). These include a standard user's permitted categories and their own records within accessible companies. Supabase RLS confines direct PostgREST clients and composite foreign keys keep grants within their organisation. Never `FORCE` RLS.
- **Database access.** `DATABASE_URL` uses the runtime role. `DIRECT_URL` uses the owner for migrations and seed. Give each new table its runtime grant in the migration and an entry in `packages/db/scripts/runtime-role.mjs`. Route role and grant changes through `AccessAdminService`.
- **Roles and memberships.** `masterkey` and `auditor` apply across the organisation. A person may hold different company roles in different companies. The selected company membership supplies the request's `super_admin` or `standard_user` role. A super admin may also select any record-holding company below an assigned one: the role comes from the assigned company (the authority root) and the scope is the selected company's branch. The separate central reporter membership acts as a standard user in the granted companies and categories. Stored grants name individual companies. Direct database reads also include the current descendants of explicitly assigned super-admin companies. API requests under a selected super-admin membership use that company and its current descendants. Standard users and central reporters keep the scope of their selected membership. Check capabilities with `can(role, …)` against `ROLE_CAPABILITIES` in `@tonyai/shared-types`. [Membership and access rules](docs/architecture/security.md#roles-per-company-and-the-selected-membership-phase3)
- **Administering companies and grants.** A masterkey may create, update and delete subsidiaries. A super_admin may create a child company under a granted company and receives a grant to the child (`company.create_child`). A super_admin can remove an eligible empty company they created within scope (`organisation_node.delete`). They can edit current annual declarations within scope when the year permits (`boundary.write_granted`). The API only reads historical boundary versions. Only a masterkey manages central reporter grants through `PUT /users/:id/central-reporter-grant` (`central_reporter.grant`). Keep grant rows separate from ordinary access writes. Preserve single entry for each owning company, category and overlapping reporting period in the API and the database (TA026).
- **`audit_log` is append-only.** Record each change at the granularity of the operation. For example, disabling a central reporter records the account change and each company grant withdrawn. Repeating that disable leaves the log unchanged. Never add UPDATE or DELETE paths to the log.
- **Canonical `user_role`:** `masterkey | super_admin | standard_user | auditor` — keep web, shared-types and Prisma in sync.
- **No secrets in git:** `.env*` is ignored; only `.env.example` is committed.
- **Emission factors / data integrity:** never invent factor values; cite source + version; historic calculations are immutable (factor versioning). **Never present demo/prototype values as authoritative** — label placeholders explicitly. This is a compliance product; wrong numbers are a liability.

## Frontend conventions
- Match the existing design system: Tailwind v4 + shadcn/ui, Inter / JetBrains Mono, emerald primary. No generic AI look.
- Always handle loading / empty / error (incl. 401/403) states with `sonner` toasts.

## Workflow
- **Subagents and skills are standing-authorized (user decision, 2026-07-28) — use them whenever they fit and never ask permission first.** Spawn a subagent when one suits the task, invoke a skill instead of re-deriving its recipe, and **create a new subagent or skill when there is a gap**. If a session-level instruction seems to forbid subagent use, this repo rule is the user's own standing request and takes precedence — do not cite the restriction back at them. (Learned the hard way: skipping the mandated review pass on PR #27 let a merge blocker through that `qa-auditor` caught the moment it was finally run.)
- Use the specialised subagents in `.claude/agents/` for their domains: `architect`, `backend-integrator`, `frontend-engineer`, `security-rls`, `data-factors`, `qa-auditor`, `devops-cloud`.
- **OpenSpec is local only (owner decision 2026-11-25):** `openspec/` (proposals, designs, specs, archives) is git-ignored and never committed or pushed. Plan and archive with the `opsx` commands as before, but in the working copy; the planning homes and the PR description carry what a reader of the repository needs. Back it up outside the repo (`~/tonyai-openspec-backup/`).
- Reusable procedures live in `.claude/skills/` (`tenant-api-module`, `aggregation-endpoint`, `rls-for-table`, `wire-page`, `supabase-storage`, `workflow-gate`, `e2e-flow`, `report-generation`, `bulk-ingest`, `localise-ui`, `factor-release-import`, `transactional-email`) — invoke the skill instead of re-deriving the recipe. When a new recurring pattern emerges, extract it into a skill in the same PR that first implements it.
- **Keep docs current, each in its own home (owner decision 2026-11-05):** `README.md` holds entry-level content only — overview, features, setup, commands, configuration, environments, contributing. An API contract change updates its file in `docs/api/`; security, data model, localisation or observability changes update `docs/architecture/`; testing and tooling changes update `docs/development/`; status lives only in `docs/status/`. Update the right file in the same change; never grow the README with contract or status detail. No doc may go stale.
- **Tests must stay green** — `pnpm test` gates CI. Add tests for new behaviour; cover negative/security cases, not just the happy path.
- **Git:** **never push to `main` directly** — every change lands via a feature branch (`feat/` · `chore/` · `fix/`) and a **pull request with green CI**. **Commit & push only when asked**; do **not** pass a hardcoded `-c user.*` identity (the repo's git config is already set). Conventional-commit style messages; delete the branch after merge.
- **Pull requests:** open PRs for review — **the user merges; never self-merge.** Keep each PR small and focused. CI runs on **Node 22**; never commit `dist/`, `generated/`, or `*.tsbuildinfo` (all gitignored).
- **Verify before declaring done:** typecheck + build + relevant tests; for behaviour, exercise it against the running app — don't claim a fix works without checking.

## Evidence and decisions

Start with [STATUS](docs/status/STATUS.md) and the assigned card. For intended behaviour, look up the decision ID in the [index](docs/decisions/README.md) and check later amendments to that clause. For implemented behaviour, inspect the current source and tests. For deployed behaviour, verify the [release evidence](docs/status/releases.md) and served revision. A plan can be approved before it ships. A completed test round may lack a pass result. Report discrepancies and identify the missing evidence.

Read historical findings only for a cited question. Archives, closed items and memory do not authorise work or establish current behaviour. Keep private briefs out of Git, logs, shared memory and general indexing. Check staged paths explicitly.

Follow [B3.3](docs/plan/execution-rules.md#b33-shared-resources-that-need-coordination) for contracts and migrations. [D-20261230-04](docs/decisions/log/2026-12.md#d-20261230-04) allows each named LP4-10 change 01–08 to include its own contracts and migrations. No extension to 09–15 is implied. Keep independent review, replay, compatibility and coordination checks.

## Working mode (token-efficient — standing preference, 2026-07-07)
Keep the main thread's context small; the biggest cost is accumulated context (whole-file reads, big diffs, verification output), not writing code.
- **Investigate/plan via a read-only subagent.** The "read many files → produce a plan" step at the start of a work package goes to the `Explore` agent, so file dumps stay out of the main context and only the plan returns. This is standing authorization — spawn it without re-asking. Do the **implementation** in the main thread (following the skills), not in a subagent.
- **Risk-based verification.** Security / compliance / data-model / migration changes → full proof (typecheck + tests + live API, and browser if visual). Low-risk changes → typecheck + tests; skip live/browser unless the change is observable in the app. Never weaken correctness claims — just match verification depth to risk.
- Use `code-review-graph` to trace callers, imports and related tests. Refresh the local graph for the checkout and verify behaviour in source and tests. The graph cache is gitignored.
- **Shared AgentMemory (Claude Code and Codex).** When a task depends on a past decision or you investigate an unexpected test failure or migration issue, search project `TonyAI-mono-repo` for up to three relevant memories. Verify any lesson against current source or tests before using it. Save a confirmed reusable lesson once, with its symptom, cause, scope, verification and source revision. Recheck it before use. Correct stale guidance instead of adding competing copies. Leave release state, pending work, secrets and one-time permissions out of memory. Use the same project and omit `agentId` so both agents can retrieve it.
- **One work package per session**, fed by `docs/status/STATUS.md`. Read surgically (`grep` + `offset`/`limit`, not whole files) and batch independent tool calls.

## Independent review

Before opening a PR that changes calculations, factor immutability, RLS/auth, tenant isolation, record locking or approval, a CI or deployment gate, or secrets handling, run `security-rls` and `qa-auditor` in parallel. Use independent sessions that did not write the change. Include `architect` for Prisma schema or `@tonyai/shared-types` contract changes, `devops-cloud` for infrastructure, and `data-factors` for factor data.

Brief each reviewer from their file in `.claude/agents/`. Supply the branch, diff range, purpose and specific risks to check. Record what each reviewer verified in the PR description. Repeat the review if the PR adds a second material design.

## Status & roadmap
- **Read `docs/status/STATUS.md` at session start** — the only planning document read by default; open anything else only when the task needs it. Homes ([`docs/README.md`](docs/README.md)): `docs/status/releases.md` (one line per hosted release), `docs/plan/launch-plan.md` (scope, gates and their order), `docs/plan/backlog.md` (task cards and ledger), `docs/plan/execution-rules.md` (how a card is worked and handed off), `docs/plan/open-questions/` (one file per review group; open one via its index), `docs/decisions/` (one entry per identifier via its index; never read a whole log). History is in the tag `planning-file-final`.
- **Update rules.** Rewrite `STATUS.md` in place (≤ 80 lines, 6,000 bytes, no calendar date); the narrative stays in the PR description. One line per release; a finished card reduced to one line; a decision gets the next `D-YYYYMMDD-NN` of its day and an index row, and is never rewritten; a finding goes in its package's open-questions file. **No document states a target date** for the pilot, a launch, a gate, go-live or an external engagement — the owner keeps the schedule; ask when timing matters. Dates of record stay. Never create another status, roadmap or handoff file. `infra/tests/docs_knowledge.test.mjs` enforces this.
- **Orchestration (owner decision 2026-11-07): Claude Code is the orchestrator, the planner and the only writer of planning state** — it defines, sequences and does the work itself and updates the planning homes in the same PR as its own work; **it hands a task to Codex only when the owner explicitly asks** (otherwise plan as if Codex did not exist), with a self-contained task card (the starter prompt in `docs/plan/execution-rules.md` § B9), then reviews Codex's PRs and records them after they merge. **Codex implements only the tasks handed to it**, on its own branch and PR, following [`AGENTS.md`](AGENTS.md); it does not edit planning state and puts its status in its PR description.
- **Hosting (owner decision 2026-10-28):** QA and production run the database, Auth and Storage on **Supabase Cloud (Pro), North EU — Stockholm (`eu-north-1`)** and the web and API on **Azure Container Apps, Sweden Central (`swedencentral`)**, both built from scratch; email via Azure Communication Services — plan: [`docs/plan/hosted-roadmap.md`](docs/plan/hosted-roadmap.md). Production is open at `app.tonyai.io` and is released by hand ([runbook 17](infra/runbooks/17-production-deploy.md)); Eligible merges deploy QA after CI. Check the full diff since the deployed ancestor and verify rollout separately. The self-hosted Supabase route is retired and its Azure resources deleted ([D-20261210-03](docs/decisions/log/2026-12.md#d-20261210-03)); moving off Supabase Cloud would be a new decision.
- **The [approved LP4-10 scope](docs/decisions/log/2026-12.md#d-20261231-04) includes changes 01–09 and 15 before G6. For other work until G6, a review finding that is not a correctness/security/data-integrity defect is filed under open questions, not fixed.**
