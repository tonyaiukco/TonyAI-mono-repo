# TonyAI: Repository layout

## Monorepo layout

```
TonyAI-mono-repo/
├── apps/
│   ├── web/                 # Next.js frontend
│   │   ├── app/             # / (dashboard) · /subsidiaries · /subsidiaries/[id]
│   │   │                    # /data-entry · /emissions · /review · /audit · /reports · /users
│   │   │                    # /inventory-boundary · /onboarding · /select-company · /staff/organisations
│   │   │                    # /login · /register · /invitation · /forgot-password · /auth/*
│   │   ├── components/      # shadcn/ui + feature components
│   │   └── lib/             # api client, supabase client, zustand store, types
│   └── api/                 # NestJS backend
│       └── src/
│           ├── auth/            # SupabaseAuthGuard, token verifier, /me, decorators
│           ├── subsidiaries/    # CRUD + summary + delete guards (tenant-scoped)
│           ├── locations/       # CRUD + the shared writer the nested create reuses
│           ├── activity-records/# lifecycle, gates, anomaly detection
│           ├── calculations/    # factor resolution + unit normalization
│           ├── evidence/ storage/  # upload-through-API, content checks, signed URLs, storage intents + sweeper, reconcile CLI
│           ├── emissions/ kpi/ targets/ intensity/  # aggregation + goals
│           ├── period-locks/ reports/ audit/        # closing, exports, trail
│           ├── bulk-upload/    # template import API: parse, dry-run, row report
│           ├── bulk-uploads/ fuel-batches/  # the four-step upload of a user's own file, and its packages
│           ├── central-reporting/ company-tree/ organisation/  # reporter grants, the group tree, archive and deletion
│           ├── inventory-boundary/ report-datasets/ report-issuances/  # declarations and year closure, captured datasets, issued PDFs
│           ├── evidence-assistant/ security/  # invoice reading, CSP reports
│           ├── users/ mail/     # invitations, resets, disable + Auth ban sync; TR/EN email over SMTP (LP4-01)
│           ├── onboarding/      # the operator CLI: provision, offboard, reconcile (D18)
│           ├── factor-releases/ # the factor library's loader CLI: a release loaded whole and sealed, an erratum, a withdrawal (LP4-02)
│           ├── observability/   # JSON logs, request context, exception filter
│           ├── common/          # shared pipes/transforms
│           └── prisma/          # PrismaService
├── packages/
│   ├── shared-types/        # single source of truth for TS types
│   └── db/                  # Prisma schema, migrations, seed
├── e2e/                     # Playwright E2E (demo flow, gates, RBAC) + shared helpers/fixtures
├── docs/                    # API, architecture, development, plan, decisions, status, specs (md_docs); index in docs/README.md
├── infra/                   # Terraform, hosted scripts and their tests, config, runbooks
├── scripts/                 # bootstrap, local containers, probes
├── supabase/                # local Supabase stack config
├── .claude/
│   ├── agents/              # the 7-subagent development team
│   └── skills/              # reusable procedures (one folder per skill)
├── .github/workflows/       # CI (per-PR), E2E (nightly), QA deploy (on merge) + rollback, Deploy Production (by hand); `.github/actions/` holds the shared Supabase-stack action
├── CLAUDE.md                # project rules, auto-loaded by Claude Code
├── AGENTS.md                # Codex's instructions (points at CLAUDE.md); Codex implements only tasks handed to it at the owner's request (D-20261107-02)
└── README.md
```
