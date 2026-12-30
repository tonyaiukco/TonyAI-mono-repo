# TonyAI: Local setup

## Getting started

### Prerequisites

- **Node ≥ 22.13** (the API's invoice reader uses `pdfjs-dist`, whose engines floor is 22.13 — WP10; before it, the email catalogue's `intl-messageformat`, an ES module the CommonJS build `require`s, set 22.12; CI and the images run the newest 22), **pnpm** (enable Corepack so the pinned version is used: `corepack enable`), **Docker Desktop** (running), **Supabase CLI** (CI runs the reviewed database image and CLI pin in [`infra/config/database-image-policy.json`](../../infra/config/database-image-policy.json); installation alone does not qualify the bundled database). The shared local stack belongs to Claude Code; obtain its owner's upgrade window before changing it.

`pnpm setup` enforces the CLI floor and finishes with a login smoke check that prints how your project signs tokens (`HS256` shared secret or asymmetric via JWKS) — both are supported, so a newer CLI is fine.

### First‑time setup

Use a local stack reserved for this checkout. `pnpm setup` rewrites the local environment files for web, API and database, changes the runtime login password, applies pending migrations, generates the client and seeds demo data. Preserve any local overrides and coordinate with other users of the stack before repeating it.

```bash
pnpm setup
pnpm dev
```

For manual diagnosis follow [the bootstrap script](../../scripts/bootstrap.sh) in order. After installing dependencies, starting Supabase and synchronising the environment, use `pnpm db:deploy` for existing migrations. Provision the runtime login with the script’s matching local credentials before client generation, seeding and the final login check. Creating a development migration is a separate task.

### Seed users

| Email | Password | Role | Sees |
| --- | --- | --- | --- |
| `admin@tonyai.local` | `TonyAI-CI!2026` | `masterkey` | the whole group tree — root, 5 companies, a sector group, a child company, an associate (no grant); decides a `super_admin`'s and a masterkey's records, and the fallback |
| `admin2@tonyai.local` | `TonyAI-CI!2026` | `masterkey` | the same: a second masterkey, for records one masterkey enters and another decides |
| `approver@tonyai.local` | `TonyAI-CI!2026` | `super_admin` | 4 companies — every seed company but TonyAI Trading, which keeps no super_admin so the fallback to the masterkey has a home — and the child company it created under TonyAI Energy; decides the standard user's records in them |
| `entry@tonyai.local` | `TonyAI-CI!2026` | `standard_user` | two memberships: a standard user in TonyAI Energy, and a central reporter for TonyAI Logistics, every category ticked on both |
| `dual@tonyai.local` | `TonyAI-CI!2026` | `super_admin` and `standard_user` | a different role per company: super_admin in TonyAI Gas, standard user in TonyAI Mfg with Electricity |
| `reporter@tonyai.local` | `TonyAI-CI!2026` | `standard_user` | a central reporter only: Mobile Combustion for TonyAI Gas and TonyAI Mfg, no company role |
| `review@tonyai.local` | `TonyAI-CI!2026` | `auditor` | organisation‑wide read only; no writes |
| `viewer@tonyai.local` | `TonyAI-CI!2026` | `auditor` | organisation‑wide read only — dashboards, Emissions and reports; no writes |

Invitation and password-reset emails sent locally land in the stack's mail catcher, **mailpit, at http://127.0.0.1:54324** (`pnpm setup` points the API at its SMTP port).

---

## Running in containers (Phase-2 prep)

Both apps ship Dockerfiles (`apps/api/Dockerfile` includes distro Chromium for PDF generation; `apps/web/Dockerfile` uses Next.js standalone output). With the local Supabase running:

```bash
pnpm docker:up      # builds + starts web (:3000) and api (:3001) containers
pnpm docker:down
```

The wrapper sources `apps/api/.env` + `apps/web/.env.local`, reuses an existing loopback `tonyai_runtime` password and provisions its login idempotently, so host `pnpm dev`, `test:int`, `storage:reconcile` and `anomaly:*` retain working credentials. When no such runtime URL exists it generates a fresh password; the API container receives only the runtime URL, never `DIRECT_URL`. Containers use your instance's real keys (supabase-cli demo JWTs differ per CLI version — never hardcoded). `NEXT_PUBLIC_*` values are inlined into the web bundle at build time, so images are environment-specific; server-side auth can override the Supabase URL at runtime via `SUPABASE_URL_INTERNAL`. CI builds both images on every PR (`docker-build` job, no push).

---

## Environment variables

Templates live in each package's `.env.example`. Never commit real `.env*` files.

| File | Key | Used for |
| --- | --- | --- |
| `apps/web/.env.local` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_API_BASE_URL` | Browser Supabase client + API base |
| `apps/api/.env` | LP4-01: `SMTP_HOST`, `MAIL_FROM` and `APP_URL` (set together or not at all — without them invitations and resets are recorded as `mail_not_configured`), optional `SMTP_PORT` (587), `SMTP_SECURE`, `SMTP_USER`/`SMTP_PASSWORD`, `AUTH_EMAIL_PER_IP_PER_MINUTE` (5); self-service registration: `REGISTRATION_CODE` (`local` — `/register` is open behind it; unset, there is no registration) and `REGISTRATION_ALLOW_PLACEHOLDER_CONSENT` (`true` locally: the KVKK notice is a placeholder, and the API refuses to start with a code set and no allowance); the evidence assistant (WP10): optional `EVIDENCE_ASSISTANT` (`on`, or `off` by default — set `on` to try the assistant locally) and `EVIDENCE_ASSISTANT_TOLERANCE_PERCENT` (`1` by default; 0 to 100, at most two decimals, a dot) — any other value stops the API, and the boot line `evidence_assistant_policy` states both, the reader version and its limits; the reader runs `pdf-reader.worker.mjs` in a child process under Node's permission model (Node ≥ 22.13), and logs `evidence_assistant_reader available` once its isolation self-test passes; `SUPABASE_URL`, `SUPABASE_JWT_SECRET`, `SUPABASE_JWT_SCHEME`, optional `SUPABASE_JWT_ISSUER` (default: `SUPABASE_URL`'s origin + `/auth/v1`) and `SUPABASE_JWT_AUDIENCE` (default `authenticated`, also when empty), `ALLOW_INSECURE_LOCAL_AUTH`, `ALLOW_PLACEHOLDER_FACTORS` (local/CI only — calculate from the seed's placeholder factors), `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL` (runtime role), `DIRECT_URL` (owner — the integration tests' fixtures only), `PORT`, `WEB_ORIGIN`; optional `STORAGE_SWEEP_INTERVAL_SECONDS` (default 300, `0` = off) and `STORAGE_CLEANUP_HOLD` (`1` while a backup/restore runs — nothing removes bytes) | JWT verification (`SUPABASE_URL` is the JWKS origin and the default issuer; the flag is local-dev only), CORS, server, the Storage sweeper (LP1-02) |
| `apps/api/.env` | `FACTOR_LOADER_DATABASE_URL` (LP4-02, optional) | The factor-release loader's own login (`tonyai_factor_loader`); only an operator loading or withdrawing a release needs it — see `apps/api/.env.example` |
| `packages/db/.env` | `DATABASE_URL` (runtime role — `storage:reconcile`, `anomaly:recompute`), `DIRECT_URL` (owner — migrations and the seed), `SUPABASE_SERVICE_ROLE_KEY` | Prisma + seed |
