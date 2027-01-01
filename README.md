<div align="center">

# TonyAI

**Carbon accounting and ESG reporting for multi-subsidiary holding companies**

[![CI](https://github.com/tonyaiukco/TonyAI-mono-repo/actions/workflows/ci.yml/badge.svg)](https://github.com/tonyaiukco/TonyAI-mono-repo/actions/workflows/ci.yml)

</div>

TonyAI collects, validates, calculates and reports greenhouse-gas emissions across a
group's subsidiaries and sites. Every figure is traceable to the emission factor and
factor version it was calculated with, and every change leaves an audit record.

> [!NOTE]
> **Pilot scope:** Scope 1 and Scope 2 on authoritative Türkiye emission factors, with a
> Turkish and English interface. Scope 3, supplier management, report sharing and
> notification emails follow the pilot. Where the project stands:
> [`docs/status/STATUS.md`](docs/status/STATUS.md); the plan: [`docs/plan/launch-plan.md`](docs/plan/launch-plan.md).

## Contents

- [What is TonyAI?](#what-is-tonyai) · [Features](#features) · [Architecture](#architecture) ·
  [Security and compliance](#security-and-compliance) · [Environments](#environments)
- [For contributors](#for-contributors): [Getting started](#getting-started) ·
  [Commands](#commands) · [Configuration](#configuration) · [Testing](#testing) ·
  [Troubleshooting](#troubleshooting) · [Repository layout](#repository-layout) ·
  [Contributing](#contributing)
- [Documentation](#documentation) · [License](#license)

## What is TonyAI?

TonyAI is a B2B SaaS platform for large holding companies. It is built around four ideas:

- **Granular visibility:** a subsidiary × category tracking matrix shows exactly where
  data is missing.
- **Audit integrity:** every calculation stores the emission factor and version it used;
  historic results never change.
- **Tenant isolation:** users see only the organisation and subsidiaries they are
  entitled to.
- **Compliance first:** aligned with ISO 14064-1, the GHG Protocol and GRI 305;
  KVKK/GDPR-aware data residency.

**Who it is for:** sustainability officers, ESG consultants, corporate auditors and
executives in multi-entity groups across the UK, Türkiye and the EU.

## Features

| Area | What it does |
| --- | --- |
| Group tree | Companies as one tree of any depth — holding, sub-holdings, sector groups, companies, child companies — with controlled companies and associates, one consolidation approach and a roll-up per node |
| Data entry | Monthly activity records per subsidiary or site; bulk CSV/XLSX import with a dry run; each record names its owning company and the company that reported it |
| Central reporting | A masterkey grants a separate reporter membership for a set of companies and categories. It can be a person's only membership. Each company's data for a category and period is entered by one party only. |
| Review and approval | Records follow an approval chain based on who entered them. Only a masterkey may approve their own record. The audit trail identifies that decision as `self_approve`. |
| Evidence | Files attached to records, stored privately and served through short-lived signed URLs |
| Calculation | Factor resolution and unit normalisation; each result keeps the factor and version used |
| Period locking | A closed period refuses record changes |
| Anomaly detection | Each record is scored against the history before it |
| Inventory boundary | Which subsidiaries and sites a reporting period covers |
| Targets and intensity | Reduction targets and intensity denominators |
| Analytics | Dashboard KPIs, the coverage matrix and emissions analysis |
| Reports | Live reports, and issued reports reproduced from a retained, fingerprinted dataset, as PDF, Excel and CSV |
| Audit trail | An append-only log of every change |
| Users and access | Invitations, password reset, four roles and tenant-scoped grants; a new organisation's masterkey sets it up in an eight-step wizard |

## Architecture

A headless design: a Next.js frontend and a NestJS API talk over a versioned JSON API
(`/api/v1`), and both share one set of TypeScript types. Supabase provides Postgres,
Auth and Storage.

```mermaid
flowchart LR
  Web["apps/web<br/>Next.js 16 · React 19"] -- "REST + Bearer JWT" --> API["apps/api<br/>NestJS 11 · Prisma 6"]
  Web -- "sign in" --> Auth[("Supabase Auth")]
  API -- "verify JWT" --> Auth
  API -- "least-privilege role" --> DB[("Postgres + RLS")]
  API --> Storage[("Supabase Storage")]
  Shared[["packages/shared-types"]] --- Web
  Shared --- API
```

| Layer | Technology |
| --- | --- |
| Frontend | Next.js 16 (App Router), React 19, Tailwind CSS v4, shadcn/ui, Recharts, Zustand, `use-intl` |
| Backend | NestJS 11, Prisma 6, `class-validator`, `jose` |
| Data, Auth, Storage | Supabase (PostgreSQL with Row Level Security, Auth, Storage) |
| Reports | Puppeteer (PDF), exceljs (Excel), CSV |
| Tooling | Turborepo, pnpm workspaces, Vitest, Playwright, GitHub Actions |

How a request travels from sign-in to the database:
[`docs/architecture/security.md`](docs/architecture/security.md#how-it-works-request-lifecycle).

## Security and compliance

- **Tenant isolation in three layers:** the API scopes every query to the caller's
  subsidiaries, composite foreign keys keep every grant inside its own organisation,
  and Row Level Security confines direct database clients.
- **Roles and memberships.** A `masterkey` administers the organisation and an
  `auditor` has read-only access across it. A person can be a `super_admin` in
  one company and a `standard_user` in another. The selected membership determines
  the active role and scope. Under a central reporter membership, the person acts
  as a standard user for the companies and categories in that grant. A masterkey
  manages the group structure. A super_admin may create a child company under a
  company they are granted.
- **Append-only audit log.** Each change leaves its own entry. Disabling an account
  with central reporter grants records the disable and each company grant withdrawn.
- **Immutable calculations:** emission factors are versioned and cite their source;
  a historic result never changes.
- **EU data residency:** QA and production run the database in Stockholm (`eu-north-1`)
  and the application in Sweden Central.

Full model: [`docs/architecture/security.md`](docs/architecture/security.md).

## Environments

| Environment | Database, Auth, Storage | Web and API | Deploys |
| --- | --- | --- | --- |
| Local | Supabase CLI stack (Docker) | `pnpm dev` | — |
| QA | Supabase Cloud Pro, `eu-north-1` | Azure Container Apps, `swedencentral` | Automatically when changes since the deployed revision affect an image and CI passes for the current `main` commit ([runbook](infra/runbooks/11-qa-hosted.md#automatic-deploy-on-merge)) |
| Production (`app.tonyai.io`) | Supabase Cloud Pro, `eu-north-1` | Azure Container Apps, `swedencentral` | By hand: the **Deploy Production** workflow serves a QA-tested release after the owner's approval ([runbook](infra/runbooks/17-production-deploy.md)) |

Infrastructure and runbooks: [`infra/README.md`](infra/README.md).

---

## For contributors

### Getting started

#### Prerequisites

- Node.js ≥ 22.13 and pnpm (`corepack enable` uses the pinned version)
- Docker Desktop, running
- Supabase CLI; CI runs the reviewed database image and CLI pin in
  [`infra/config/database-image-policy.json`](infra/config/database-image-policy.json)

#### Set up and run

```bash
corepack enable
pnpm setup   # deps → Supabase → .env sync → migrate → seed (safe to re-run)
pnpm dev     # web http://localhost:3000 · api http://localhost:3001/api/v1
```

#### Check it works

```bash
curl -i http://localhost:3001/api/v1/health
```

Expect `200`, then sign in at http://localhost:3000/login as `admin@tonyai.local`.
Manual step-by-step setup and containers:
[`docs/development/local-setup.md`](docs/development/local-setup.md).

#### Seed users

Local seed users share the password set by `TONYAI_TEST_PASSWORD` (default `TonyAI-CI!2026`, at least 12 characters).

| Email | Role or membership | What to try |
| --- | --- | --- |
| `admin@tonyai.local`, `admin2@tonyai.local` | `masterkey` | Explore the whole group tree, approve another masterkey's record or see how self-approval appears in the audit trail. |
| `approver@tonyai.local` | `super_admin` | Review standard users' records in four of the five companies and in the child company under TonyAI Energy. TonyAI Trading exercises the masterkey fallback. |
| `entry@tonyai.local` | `standard_user` and central reporter | Switch between company entry for TonyAI Energy and central reporting for TonyAI Logistics, with every category on both. |
| `dual@tonyai.local` | Two company roles | Switch from super_admin in TonyAI Gas to standard_user with Electricity in TonyAI Mfg. |
| `reporter@tonyai.local` | Central reporter only | Enter Mobile Combustion for TonyAI Gas and TonyAI Mfg through one reporter membership. |
| `review@tonyai.local`, `viewer@tonyai.local` | `auditor` | Inspect records across the organisation with read-only access. |

> [!WARNING]
> The seeded emission factors are **placeholders, not authoritative values**. The API
> accepts them only on a loopback stack with `ALLOW_PLACEHOLDER_FACTORS=true`, which
> `pnpm setup` writes for local runs. Never use seed figures as real results.

Local invitation and password-reset emails land in Mailpit at http://127.0.0.1:54324.

### Commands

Run from the repository root.

| Command | What it does |
| --- | --- |
| `pnpm setup` | One-command local bootstrap |
| `pnpm dev` | Web and API in watch mode |
| `pnpm build` · `pnpm typecheck` · `pnpm lint` · `pnpm lint:fix` | Build, type-check and lint (or fix) the whole repo |
| `pnpm typecheck:e2e` | Type-check the Playwright suite |
| `pnpm test` | Unit tests (Vitest, no database) |
| `pnpm e2e` · `pnpm e2e:ui` | Playwright end-to-end tests (needs Supabase running) |
| `pnpm rls:probe` | Live Row Level Security probes |
| `pnpm db:generate` · `db:migrate` · `db:deploy` · `db:seed` · `db:reset` | Prisma client, database migrations and demo data |
| `pnpm docker:up` · `docker:down` | Containerised web and API against local Supabase |

Operator tools (`onboarding`, `storage:reconcile`, `anomaly:probe`, `anomaly:recompute`,
the factor-release loader) are dry runs unless given `--apply`:
[`docs/development/commands.md`](docs/development/commands.md).

### Configuration

Each package has a `.env.example`; `pnpm setup` writes the real files. Never commit `.env*`.

| File | Main keys |
| --- | --- |
| `apps/web/.env.local` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_API_BASE_URL` |
| `apps/api/.env` | `DATABASE_URL`, `DIRECT_URL`, `SUPABASE_URL`, `SUPABASE_JWT_SECRET`, `SUPABASE_JWT_SCHEME`, `SUPABASE_SERVICE_ROLE_KEY`; email: `SMTP_HOST`, `MAIL_FROM`, `APP_URL`; registration: `REGISTRATION_CODE`, `REGISTRATION_ALLOW_PLACEHOLDER_CONSENT` |
| `packages/db/.env` | `DATABASE_URL` (runtime role), `DIRECT_URL` (owner: migrations and seed), `SUPABASE_SERVICE_ROLE_KEY` |

The root `.env.example` is a cloud reference for Key Vault bindings only; local setup
does not use it. Limits and tuning keys are documented in `apps/api/.env.example`.

The API setting `REVIEW_ANCESTOR_ROUTING` defaults to `false`. Set it to `true` only after all active readers honor stored destinations. It applies to new submissions. Existing attempts keep their assigned receiver. In QA and production it is on, through the setting `review_ancestor_routing` ([QA](infra/runbooks/11-qa-hosted.md), [production](infra/runbooks/17-production-deploy.md)).

The API setting `ENABLED_CAPABILITIES` names the release capabilities an environment has switched on, separated by commas. Unset, all are off. An unknown or repeated name stops the API from starting. The only name today is `natural_gas_v31`, Türkiye natural gas under specification v3.1. Hosted environments set it through the release field `enabled_capabilities`.

### Testing

| Layer | Command |
| --- | --- |
| Unit (Vitest, no database) | `pnpm test` |
| PostgreSQL integration | `pnpm --filter @tonyai/api test:int` |
| End to end (Playwright) | `pnpm e2e` |
| RLS containment | `pnpm rls:probe` |

On every pull request CI runs lint, type-check, build and unit tests, the RLS probes, the
Docker image smoke and the migration-drift check; all four jobs must pass to merge.
Integration tests run when the API or the schema changes; the full E2E suite runs nightly
and on demand. Details:
[`docs/development/testing.md`](docs/development/testing.md).

### Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Docker daemon is not running` | Start Docker Desktop, then re-run `pnpm setup` |
| `401 Invalid or expired token` after restarting Supabase | Keys rotated: re-run `pnpm setup` |
| Login works but no data shows | Check the selected membership and its company and category access. On a local demo stack, check that the seed ran and use `pnpm db:seed` if the demo data is missing. |
| `placeholder_refused` on save | Re-run `pnpm setup` (see the warning above) |

Use `pnpm db:reset` only on a disposable local stack. It drops and reseeds the
database, then removes orphaned Storage objects of any age.
See the [troubleshooting guide](docs/development/troubleshooting.md).

### Repository layout

```text
apps/web               Next.js frontend
apps/api               NestJS API (one module per resource)
packages/shared-types  Domain and API types: the single source of truth
packages/db            Prisma schema, migrations, seed
e2e/                   Playwright tests
infra/                 Terraform, deploy scripts, runbooks
docs/                  Status, plan, decisions, API contracts, architecture, specs
```

Module by module: [`docs/development/repository-layout.md`](docs/development/repository-layout.md).

### Contributing

- Branch from `main` as `feat/`, `fix/` or `chore/`, open a pull request and keep CI
  green. The owner merges; never push to `main` or merge your own pull request.
- Use conventional commit messages and write in English. The
  [language policy](CLAUDE.md#language-strict) lists the exceptions.
- Types live in `@tonyai/shared-types`; pages reach the API only through
  `apps/web/lib/api.ts`.
- Changing an API contract? Update its file in `docs/api/` in the same pull request.
- Full rules: [`CLAUDE.md`](CLAUDE.md) and [`AGENTS.md`](AGENTS.md). AI-assisted workflow:
  [`docs/development/ai-workflow.md`](docs/development/ai-workflow.md).

---

## Documentation

| Topic | Where |
| --- | --- |
| API endpoints | [`docs/api/endpoints.md`](docs/api/endpoints.md) |
| Reporting context contract | [`docs/api/reporting-context.md`](docs/api/reporting-context.md) |
| Bounded access contract | [`docs/api/bounded-access.md`](docs/api/bounded-access.md) |
| Inventory coverage and report datasets | [`docs/api/report-datasets.md`](docs/api/report-datasets.md) |
| Live and issued reports | [`docs/api/reports-and-issuance.md`](docs/api/reports-and-issuance.md) |
| Security model | [`docs/architecture/security.md`](docs/architecture/security.md) |
| Data model and roles | [`docs/architecture/data-model.md`](docs/architecture/data-model.md) |
| Localisation and error codes | [`docs/architecture/localisation.md`](docs/architecture/localisation.md) |
| Observability | [`docs/architecture/observability.md`](docs/architecture/observability.md) |
| Local setup, commands, testing, troubleshooting | [`docs/development/`](docs/development/) |
| Product specifications | [`docs/md_docs/`](docs/md_docs/) |
| Status (read first) | [`docs/status/STATUS.md`](docs/status/STATUS.md) |
| Launch plan, backlog, open questions | [`docs/plan/`](docs/plan/launch-plan.md) |
| Decisions | [`docs/decisions/README.md`](docs/decisions/README.md) |
| Every document, with its purpose | [`docs/README.md`](docs/README.md) |
| Deployment and operations | [`infra/README.md`](infra/README.md), [`infra/runbooks/`](infra/runbooks/) |

## License

Proprietary — © TonyAI. All rights reserved. Not licensed for redistribution.
