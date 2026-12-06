# TonyAI: Commands and operator tools

> Moved from [`README.md`](../../README.md) on 2026-11-05 (OpenSpec change `refactor-readme`); the text is unchanged.

## Scripts

Run from the repo root (Turborepo fans out to each package):

| Script | Description |
| --- | --- |
| `pnpm setup` | One‑command local bootstrap (deps, Supabase, `.env` sync, migrate, seed) |
| `pnpm dev` | Run web + api in watch mode |
| `pnpm build` | Build all packages |
| `pnpm lint` | ESLint 9 (flat config, one root `eslint.config.mjs`) over all 277 files — every workspace plus `e2e/`, `scripts/` and the root configs. **Run at the root, not through Turbo:** a per-workspace fan-out silently skips every file that belongs to no workspace. `pnpm lint:fix` applies the fixable ones |
| `pnpm typecheck` | Type‑check the whole repo, `e2e/` and `playwright.config.ts` included (`tsconfig.e2e.json` — Playwright's own runner strips types without checking them) |
| `pnpm test` | Unit tests (Vitest) |
| `pnpm e2e` | Playwright E2E: demo flow, gates, RBAC, smoke (requires Supabase running) |
| `pnpm e2e:ui` | The same suite in Playwright's UI mode, for debugging one spec |
| `pnpm rls:probe` | Live RLS containment probes via PostgREST (requires Supabase running) |
| `pnpm storage:reconcile` | The database ↔ Storage reconciliation, every bucket — evidence, import sources and issued reports' PDFs (builds the API first; in the image: `node dist/storage/reconcile.cli.js`). Prints one JSON report: pending/stuck intents, **orphans** (objects no row owns and no intent names), **rows whose object is missing** (with the records an evidence file backs and their status) and evidence rows no record links to — reported, never deleted. `--verify` downloads and hashes up to `--limit` rows that carry a sha256; `--sweep` runs one sweep of pending intents now; `--reclaim-orphans` lists the orphans old enough to remove (`--older-than=<hours>`, default 168) and removes them with `--apply`, never while `STORAGE_CLEANUP_HOLD` is set. `--forget-uploads` (only under `STORAGE_CLEANUP_HOLD`) is the post-restore step above. `--sweep`, `--apply` and `--forget-uploads` off a loopback host need `--allow-remote` — a guard against a typo, not a control (a tunnel is "localhost" too) — and off loopback `--older-than` cannot go below 24 hours. Refuses to run under a role RLS filters. Exits 1 when something needs a person (missing or changed bytes, an unlinked row, a stuck intent). Replaces `pnpm evidence:reclaim` |
| `pnpm onboarding <provision\|offboard\|reconcile\|reenable\|routing>` | The operator's tenant boundary (D18, K3, K6; builds the API first; in the image: `node dist/onboarding/onboarding.cli.js`). **A dry run unless `--apply`**, `--operator=<email>` required and written to every audit row (`userId` null), `--allow-remote` needed to write off a loopback database or Supabase. Runs on `DIRECT_URL` and refuses any login but the tables' owner. `provision` creates an organisation with its default subsidiary (named by `--legal-name`, in its geography — which must be `UK`, `TR` or `EU`; the legal name 2 to 200 characters, `--trading-name` and `--sector` at most 200; UAT round 2, K1), or takes `--organisation-id` and adds none, and its first `masterkey`, and sends the invitation; re-run, it completes a half-done provisioning and re-sends an unaccepted invitation (a fresh link), and changes nothing else. `offboard` marks the organisation offboarded (D21's clock; nothing is deleted), disables every member and bans them in Auth. `reconcile` retries Auth bans left pending and lists undelivered invitations (per membership since PR2). `reenable --profile-id=<uuid>` (PR2) re-enables a disabled identity that still holds an accepted membership of an active organisation — one identity audit row, nothing withdrawn restored, Auth's unban retried. `routing --organisation-id=<uuid>` (PR2) previews the organisation's legacy pending submissions (no stored review route) and, with `--apply`, writes the route the rule gives now only where the audit trail proves nothing that decides it changed since the submission, audited `reconcile`; the rest are reported unresolved and keep their review path. `provision` and `offboard` decide on memberships (PR2): an address already registered is provisioned only into an organisation it is a member of. Locally `set -a; source apps/api/.env; set +a` first. Exits 1 while something needs a person |
| `pnpm --filter @tonyai/api factor-release <load\|withdraw>` | The factor library's loader (LP4-02; builds with the API; in the image: `node dist/factor-releases/factor-release.cli.js`; no root wrapper, P9). **A dry run unless `--apply`**, `--operator=<firm or role>` (never a person — the library's record names it), `--allow-remote` needed to write off a loopback database. Runs on `FACTOR_LOADER_DATABASE_URL` and refuses any login but `tonyai_factor_loader`. `load --file=<release.json>` checks the file with `validateFactorReleaseImport` and loads the release, its rows and its seal in one transaction; re-run, it is a no-op, and other content under a loaded edition is refused; `--supersedes=<edition> --reason=<why>` withdraws the edition an erratum corrects in the same transaction. `withdraw --publisher --edition --reason` withdraws one release. See the `factor-release-import` skill |
| `pnpm anomaly:probe` | (Runs under `tsx`, as `anomaly:recompute` does: it reads the shared rule from `@tonyai/shared-types`.) Recompute the anomaly baseline (VAR §4) in SQL over every committed manual record (a fuel batch's record is never in a manual record's pool; batch records are checked per invoice and fuel, D12, by the same `judgeFuelBatch` the API and `anomaly:recompute` use — section 5; the deviation is compared at 12 decimals, as the shared rule compares it): how many priors each was scored against, and whether the stored verdict (the flag, the prior count and the average) still matches the pool beneath it. A record history cannot judge — a first period, or priors averaging zero — is held to its typo ceiling (since 2026-11-13; the probe keeps its own copy of the ceilings, pinned to the contract by `anomaly-probe.int.spec.ts`). Two known differences are listed apart and are not drift: a committed, unflagged verdict scored before the short-history check (section 2b), and a committed record above its ceiling, stored unflagged before the ceilings existed with the count and average history still gives (section 2c). A flag beside no earlier period or a zero average whose amount is not above its ceiling is drift, and so is any NULL or other average where history gives one (read-only; exits 1 on drift) |
| `pnpm anomaly:recompute` | Repair verdicts that have gone stale as the pool moved beneath them (dry run; add `-- --apply`, and `-- --allow-remote=<host>` off loopback). Re-scores `draft`/`rejected`/`submitted`/`under_review` through the same shared rule the API uses, one `rescore` audit row each. **Three refusals:** a record that is itself `approved`/`locked`; any record inside a **closed period**; and a `submitted`/`under_review` record the rule would now flag while it carries no variance reason (its author never saw that warning; since 2026-11-11) — all reported, none touched. A committed, unflagged verdict scored before the short-history check is kept and is not drift, and so is a committed record above its typo ceiling stored unflagged before the ceilings existed, while history still cannot judge it and its stored count and average are the ones history gives; a draft or a rejected one is re-scored. A ceiling flag prints as "ANOMALOUS — above the typo ceiling". Exits 1 while drift remains |
| `pnpm docker:up` / `docker:down` | Containerized web+api against the host's local Supabase (keys sourced from your real env files) |
| `pnpm db:generate` | Regenerate the Prisma client |
| `pnpm db:migrate` | `prisma migrate dev` |
| `pnpm db:deploy` | Apply committed migrations (`prisma migrate deploy`) |
| `pnpm db:seed` | Seed demo data |
| `pnpm db:reset` | Drop, re‑migrate, re‑seed, then reclaim every orphaned object (`storage:reconcile --reclaim-orphans --older-than=0 --apply`: the reset drops the schema but not the buckets) |

**After a rollback past the typo ceilings (2026-11-13):** do not run `pnpm anomaly:recompute -- --apply` under the old image. It would clear the ceiling flags of records in review, and their variance reasons would stay. The old `anomaly:probe` reports every ceiling flag (a count of 0, or an average of 0) as drift; that is expected. On screen, the old image reads a zero-average ceiling flag as a history flag against an average of 0, and the export shows a plain `yes`.

## Read single entry's overlapping pairs (before the pilot)

Build the API with `pnpm --filter @tonyai/api build`, then run
`pnpm --filter @tonyai/api single-entry:overlaps`. It takes no switches and only
reads, inside a read-only transaction, as the runtime role (`DATABASE_URL`, from
the environment or `apps/api/.env`). It lists every pair of records of one company,
category and year — one a company user's, the other a central reporter's, neither
voided — whose periods overlap (the year with any of its periods, a month with its
quarter): pairs stored before migration `20261128200000_single_entry_overlapping_periods`
made single entry judge overlapping periods. The answer is JSON (`pairs`,
`approvedPairs`, and each pair's record ids, periods and statuses; no names or
figures). It exits 0 when there is no pair and 2 when there is one, or on a
failure. On hosted QA it runs in the API container (runbook 11).

## Reprice open records after a rule or edition change

Build the API with `pnpm --filter @tonyai/api build`, then run
`pnpm --filter @tonyai/api draft-reprice`. The command reads the runtime-role
`DATABASE_URL` from the environment or `apps/api/.env`. It scans every record
in `draft`, `rejected`, `submitted` or `under_review` whose stored figure was
priced under the Türkiye rules (by its snapshot's geography) and recalculates
it against the live library and the current rules; the comparison decides what
is stale (calc-engine-v2-1-conformance, design decision 7). It has no marker
rule of its own: a refrigerant line priced on its refill alone, a figure of a
withdrawn edition and one priced at a corrected value are all simply stale.

Start with the default dry run. Inspect the reported figures and skips before
adding `--apply`. Applying to a database off loopback additionally requires
`--allow-remote`. For hosted QA the owner runs the dry run and then releases the
apply separately. Use local synthetic data for verification.

Only open drafts and rejected records in unlocked periods are updated (`records`:
`would_reprice` in a dry run, `repriced`, `up_to_date`, `skipped` with a reason —
`locked_period`, `no_longer_open`, `inputs_changed`, `snapshot_changed` — or
`refused` with the engine's code). Every update carries one `reprice` system
audit row with the figure before and after, and a new anomaly verdict; a fuel
batch's record is re-priced inside a step of its batch, its figure alone (the
batch judges its anomaly per invoice), and the batch itself does not move.
Submitted and under-review records are never written: `reviewQueue.stale` lists
those whose figure is stale (they are refused `calculation_stale` at approval
and return to their authors), and `reviewQueue.uncomparable` those that cannot
be recalculated or compared, with the reason. Approved, locked and voided
records are not read. A refusal returns a nonzero exit status and includes the
refusal code in the report.

**After the errata of specification v2.1 (hosted QA, the owner's release).**
In this order: dry-run both erratum files; load
`packages/db/factor-releases/tr-2026-11-v2-1/ipcc.json` with
`--supersedes=TONYAI-EF-TR-UK-2026.11-AR6-SEALED`; load
`packages/db/factor-releases/tr-fire-2026-11-v2-1/ipcc-fire.json` with
`--supersedes=TONYAI-EF-TR-FIRE-2026.11-AR6` (IPCC ordinals 4 then 5; the
order is permanent); then run `draft-reprice` as a dry run, read the counts and
the review lists, and apply with `--apply --allow-remote`. Loading the TR
erratum makes every open and in-review Türkiye Scope 1 record stale, at least in
its provenance, until it is re-priced or saved again.

**Never run an earlier image's `draft-reprice` after a rollback past this change:**
before specification v2.1 the command re-priced refrigerant lines on their
refill alone, so it would re-mark lines `pricedBy: 'refill'` and undo the sum.

## CI test feedback

### Build prerequisites

The CI build job runs `pnpm exec turbo run build --filter=@tonyai/db...` before lint. The database package depends on shared types. This command builds shared types, then generates the Prisma client. Typecheck and the full build reuse eligible task outputs from the same job.

The migration-diff job installs the database workspace and its dependencies with `pnpm --filter @tonyai/db... install --frozen-lockfile`. On two fresh copies of `14eb987d` on macOS arm64, Node 22.23.5, using the same local pnpm store, a full frozen install took 7.82 s and the filtered install took 3.81 s. The filtered workspace resolved both Prisma CLI and client at 6.19.3. Migration replay and the raw-index guard execute against the disposable PostgreSQL service in CI.

### Cross-run cache evaluation

Keep Turbo artifacts local to the job. No branch, fork, or remote service publishes Turbo artifacts for main to restore. In a disposable copy at `14eb987d`, a repeated prerequisite build hit both local task entries. Independent edits to the Prisma schema and shared source changed their respective build keys. A change to the public API base URL also changed the web build key.

The database test suite reads the specification v2.1 document outside the package. A test checks its specification identifier. Replacing that identifier in the disposable copy left the database test key unchanged (`f62403e0c6adac5a` both times). Reusing that result across runs could mask a failing source check. The workflow therefore keeps cross-run Turbo caching disabled.

### Integration factor setup

On the prepared local Supabase stack, Node 22.23.5, the complete integration suite passed 1,669 cases in 56 files in 210.27 s. Timing from entry into `loadTrReleases` through client disconnection measured 18 invocations across 17 static call sites, including the intentional rerun. Combined time was 1.253 s, with a median of 74 ms and maximum of 93 ms. Even eliminating all measured setup would save about 0.6% of this run. Keep the existing setup in each spec so each can run on its own. The measurement uses a database with previously loaded releases.
