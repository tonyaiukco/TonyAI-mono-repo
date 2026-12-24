# TonyAI: Testing guide

> Moved from [`README.md`](../../README.md) on 2026-11-05 (OpenSpec change `refactor-readme`); the text is unchanged.

## Testing

- **Unit (Vitest, DB‑free):** **4,301 tests across 146 files** — **2,937 across 107 files** in `apps/api`, **349** in `packages/shared-types`, **163** in `packages/db` and **852 across 28 files** in `apps/web`, measured with `turbo --force` on 2026-10-22 (`isCalculated()` is the predicate every total, export cell and screen branches on, and mutating it used to stay green across the whole API suite; the completeness view module is the other, since the sentences it builds are the whole of what a data-entry user is told about whether their year is finished), covering the calculation engine, tenant scoping, RBAC, lifecycle gates, delete guards, targets/intensity math, report assembly, DTO validation, request logging and JWT verification (both signing schemes, incl. algorithm‑confusion and `alg: none` forgeries) with a mocked Prisma client. The mock hands `$transaction` callbacks a **separate client with its own spies**, so "this write happened inside the transaction" is an assertion that can actually fail. Run `pnpm test`.
- **E2E (Playwright):** **194 tests across 45 specs** (`playwright test --list`, 2026-11-11) against the real UI + API + Supabase — self-service registration (`registration.spec.ts`: the form in English and Turkish, a wrong code, the invitation link — PR2: the `/invitation#token=…` link read from mailpit where the stack runs it (`registrationInvitePath`, which takes only a link whose digest names a generation still open); in CI, which runs no mail catcher, delivery stops at its email step and the helper writes the digest of a fresh secret onto the open generation as the owner (a local-database test seam, `{ from: 'minted' }`) — the chosen password and the first sign-in as `masterkey` of the new organisation; a Turkish submission making a Turkish account; the switched-off, unreachable and out-of-date page states), bounded reads (each page route's cursor walk and refusals, target progress by ids, the review queue's and History's whole-set counts, Load more, and the review queue under delayed and failing answers), the full demo lifecycle (enter → live preview → evidence → submit → approve → visible), the three submit gates (evidence / anomaly / locked-period), RBAC + tenant isolation, the review queue and audit trail, locations + the subsidiary control panel + the nested create, evidence retention (including one file shared by two records surviving the first and going with its last link), Turkish filenames, grid regions, targets, the two canonical-on-write rules (a period is one period whatever the caller capitalises; the stored unit is the vocabulary's spelling while the calculation snapshot keeps the entered one), the bulk importer's server-side 2 MiB cap (a 413 the browser's own preflight can never produce), reports (including a figure withdrawn through the API coming back out of the export with its reason), and analytics/dashboard smoke. Every write lives in the unseeded `quarterly` space; `globalSetup`/`globalTeardown` wipe it so runs are idempotent and the seed is preserved. The fuel and bulk upload specs' data is wiped by `cleanupFuelData`, which takes only the bulk uploads the specs recorded (`trackBulkUploads`, appended to the git-ignored `e2e/.fuel-e2e-ledger`, so a killed run's are removed by the next) and what they made — their staged rows, packages and records and the stored source file; saved mappings are removed by `deleteBulkMappingsSince` — never a developer's own upload. The specs sign in under a named membership (`login(page, email, { membership })`, `bearer(token, membership)`; each seed user has a default in `DEFAULT_MEMBERSHIP`). Auto‑starts the api + web servers; Supabase must be running. Run `pnpm e2e`. A stack started on other ports than the default (an isolated `supabase start --workdir …`) names its mail catcher with `E2E_MAILPIT_URL` (for example `http://127.0.0.1:54424`). (Shared helpers, safe-period conventions and the API-token flow are captured in the `e2e-flow` skill.) PR2's flows: `round2-organisations`, `round2-users`, `round2-tree` and `round2-reporter-entry`; a tile opens its own destination (`TILE_DESTINATIONS`), Companies opens on the tree (`COMPANY_REGISTER_PATH` for the register), and `acceptInvitationAsNewAccount` takes a new account from the link to its password.

  The template import HTTP specs exercise multipart field names, Turkish filenames in the import report and audit log, bulk submit DTO validation, per-record audit rows, database isolation and per-user throttling. The current Mobile Combustion upload wizard is exercised in `bulk-upload.spec.ts`. On Entered records, `drafts-bulk-submit.spec.ts` follows checkbox selection through submission and refusal. `drafts-bulk-submit-evidence.spec.ts` attaches an invoice to an evidence-required draft and checks that only that row becomes selectable before submitting it. `bulk-upload-xlsx.spec.ts` puts an XLSX through the whole stack, which no other spec did: a workbook saved by a spreadsheet writer dry-runs row for row; a workbook built to kill the old exceljs loader (a dropdown over the whole sheet, a merge to its last cell, a defined name over all of it and a column span past XFD) is answered, and the API is still there to answer the next request; and a merged import cell and a zip bomb are refused in words.

  The template import and draft submission tests need a non‑evidence lane that the seed does not provide: every category the factor library covers is evidence‑required and an import cannot attach a file, so `globalSetup` seeds **a `fixture` release (`TonyAI test fixture`, edition `0000-E2E-FIXTURE`) with three factor rows for `Waste`** — one per geography (TR/UK/EU), because the lanes span all three — quoted per kg (0.007 kgCO2e/kg, the 7 per tonne the suite always used; rows are entered in tonnes) and labelled in every field as a fixture (`source: "E2E FIXTURE — not a real emission factor, not for reporting"`). A fixture ranks below any placeholder and is calculated only where `ALLOW_PLACEHOLDER_FACTORS=true`. It is inserted only if absent (the library is append-only), removed at teardown — a fixture release is the one kind the triggers let anyone delete — and `pnpm db:seed` sweeps every fixture release too, since Playwright skips its teardown when a run is killed. `data-entry-tr-inputs.spec.ts` (LP4-02 PR4) loads a second fixture release of its own, edition `0000-E2E-TR-INPUTS`, for TR in 2023 (a year neither the seed's placeholder library nor the authoritative TR releases of LP4-02 PR5 cover in TR, since a fixture ranks below both): a natural gas factor and Sm³ conversion with a reference NCV and GCV and a billed GCV range, one refrigerant with two leak rates, one vehicle mode, marine gas oil per kg (UAT2 BUG-R2-11) and gas-network leakage, all round values unlike the TR package's and labelled as a fixture. Two of its tests cover the evidence rule on a vehicle-mode record (K3): Submit on a new record with no file keeps the draft open with the vault, and a record moved to `submitted` past the gate by the database owner (`submitAsOwnerPastEvidenceGate`, the state a pre-K3 record could reach) is refused at approve on the Review page. The spec deletes the release, its parameters first, in `afterAll`, and the seed's sweep removes fixture parameters too. A record of a typed category the suite creates names an activity type (`e2eActivityTypeFor`: diesel for Fuel). Teardown deletes the suite's records through the database **owner** (`E2E_OWNER_DATABASE_URL`, taken from `DIRECT_URL` and loopback-checked): a committed record may not be deleted on its own by any other role (LP3-03).
- **RLS containment probes:** `pnpm rls:probe` hits Supabase PostgREST directly (anon and the seed users' JWTs: the standard user, the masterkey, an auditor and the super_admin) and asserts, per tenant table, that anon sees nothing, the user sees its own rows, and it sees **exactly** its own tenants' rows and no others (cross-tenant rows hidden — even a partial leak fails) — proving the database-layer defence holds independently of the API guard. LP1-03 added two organisations of its own with all four roles signing in (a masterkey and an auditor read exactly their organisation's subsidiaries and records; a super_admin and a standard user only their grants; a standard user only the records of its ticked categories or its own; the audit log only a masterkey and an auditor), malformed grants written with the service role (each refused by the database, 409), a granted profile moved to another organisation (refused), client writes to grants and profiles (refused or matching no row), and the runtime role's privilege check.
- **PostgreSQL integration (Vitest, real database):** `apps/api/test/int/**/*.int.spec.ts`, run by `pnpm --filter @tonyai/api test:int` (config `apps/api/vitest.int.config.ts`) and **never by `pnpm test`**. It runs against the local Supabase stack — `DATABASE_URL` / `DIRECT_URL` come from `apps/api/.env` (CI exports both) — and refuses to start, rather than skipping, when the database is unreachable, is missing a migration (`pnpm db:deploy`), or is not on a local host (`INT_TEST_ALLOW_NONLOCAL_DB=1` only for a disposable database). Helpers in `apps/api/test/int/db.ts`: `withRollback` (the callback's writes are always rolled back), `createTenant` (a synthetic organisation, subsidiary and one profile per role — `users.masterkey`, `users.superAdmin` (granted the subsidiary), `users.standardUser` (granted it with every category) and `users.auditor` — independent of the seed, with a scoped `cleanup()`), `connect()` (a client holding exactly one connection, so two requests really use two connections; `backendPid` names it — and logged in as the **runtime role**, so every spec proves the runtime's grants suffice; `connectOwner()` for fixtures the runtime may not write), and the interleaving pair — `holdBefore(client, 'ActivityRecord', ['update', 'updateMany'])` stops request A just before its write, after its checks, while request B runs, and `settledOrBlocked` releases A as soon as B finishes *or* B's own session is waiting on a lock (`pg_blocking_pids`, so a lock wait elsewhere in the database cannot release A early), so a row-locking fix does not deadlock the test. The global setup also sweeps synthetic tenants a killed run left behind. `activity-records-review-race.int.spec.ts` was F03's reproduction (a late `startReview` overwriting an approval, held as `it.fails` until LP1-01 fixed it); with it, LP1-01's acceptance tests: `lifecycle-audit-atomicity` (an audit insert made to fail inside every lifecycle mutation leaves no trace, and the retry is one mutation with one audit row — `failingAuditClient` in `services.ts`), `lifecycle-races` (each racing pair in both orders, asserting the second request waited on the first's lock and the final state is a serial one) and `lifecycle-decisions` (D01–D04). LP1-02's `storage-recovery` runs against the local Supabase **Storage** as well, and LP4-01's `cascade-guard` against its **PostgREST** with the service key (both need `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` — locally `set -a; source apps/api/.env; set +a`; CI exports both): a failure injected at every database ↔ Storage boundary of an evidence upload, a removal and an import's source file — including a commit whose acknowledgement is lost — must end with no orphan and no row pointing at missing bytes, or with an intent a sweep then finishes; plus the sweeper's leases, bound, backoff, hold and owned-bytes guard, the reconciliation in both directions, and approval racing a shared file's deletion with the approved record's bytes checked against its sha256. CI runs it in `.github/workflows/integration.yml` on every PR touching `apps/api`, `packages/db`, `packages/shared-types` or the lockfile. `record-audit-trail.int.spec.ts` (WP5) drives one record's eleven-event story over HTTP and reads its history as each role, refused for another organisation and an ungranted subsidiary exactly as the record's read is, with a deep scan for stored content, ids and emails.

Infrastructure (`.github/workflows/infra.yml`) checks Python failure paths, workflow structure, security mutants, Terraform policy/mock plans and Docker context; its paths include the local-only RLS harness. It is the only infrastructure gate: the self-hosted Supabase route and its dispatch-only checks (`selfhost-checks.yml`, `qa-infra.yml`, `qa-candidate.yml`, the `r3-*` workflows) were retired and removed ([D-20261210-03](../decisions/log/2026-12.md#d-20261210-03)); `infra/tests/test_ci_durations.py` pins that `infra.yml` runs the hosted checks and rejects failed, cancelled or skipped jobs.
The regression mutation runner keeps one full-suite baseline, then runs each mutant's relevant tests against both an unmodified disposable copy and the mutated copy. It reports the selected tests and elapsed times immediately; only assertion failures with no test errors count as detected regressions.

CI, Integration and Infrastructure each group runs by PR number within that workflow. A new PR revision can cancel the older one. A push or manual run has its own group keyed by commit and run ID. Release evidence still requires successful main runs of CI, full E2E and Integration for the exact candidate SHA. Focused runs give development feedback.

Run `python3 infra/tests/check_mutations.py` for the infrastructure regression mutations. The command first runs the full pristine Python suite with verbose diagnostics. Each mutant then runs its own control against an unmodified disposable copy before the changed copy. A failing baseline stops the checker before any mutation.

CI (`.github/workflows/ci.yml`, Node 22) runs install → **targeted Turbo build of shared types and the database client** (the lint resolver follows `@tonyai/*` through build output) → lint → typecheck → build → unit tests on every push/PR, loads and starts both Docker images for browser login/download and PDF/XLSX/CSV smoke against an isolated CI Supabase stack, and — since 2026-08-31 — runs the **RLS containment probes** in their own job. That job brings up the real local Supabase stack (`supabase start`, CLI pinned), migrates, seeds and runs every probe in `scripts/rls-probes.mjs` in ~6 min (42 at the last count, three per tenant table plus the import-batch, contact-PII, cross-org, `audit_log`, auditor-read and category-grant cases — the script prints the total, which is the number to trust) — plus a coverage sweep that fails if any table in `public` ships with RLS off, with **no GitHub secrets**: the local keys are published demo values and are derived at job time from `supabase status -o env` rather than stored, because their exact bytes change per CLI version. A fourth job, **`migration-diff`**, replays every migration on a disposable Postgres 17 and fails on schema drift (`infra/scripts/check_migration_diff.py`), then proves the raw `NULLS NOT DISTINCT` index guard against rolled-back shadow mutations (`infra/tests/check_migration_index.py`). `main` is protected by the ruleset `protect-main`: `build`, `docker-build`, `rls-probe` and `migration-diff` must pass before a pull request merges.

The Docker smoke job installs Chromium and its system dependencies from the lockfile-selected Playwright version. Its ephemeral Ubuntu host uses the primary Ubuntu archive for apt packages, preserving signed repository metadata and security suites; apt connection timeouts/retries and a six-minute install limit bound mirror failures. Both image builds and the actual-image smoke remain mandatory.

The root lint config ignores nested `.claude/worktrees`, `.codex/worktrees`, `.worktrees` copies and root `worktrees/` copies while retaining application paths named `worktrees`. Candidate contract tests exercise this boundary. Staging workflows are manual/main-only and gated by protected environment approval; they require successful CI, full E2E (D22) and real-PostgreSQL Integration at the exact source SHA, fetch the successful candidate workflow's immutable artifact, and deploy through the application Terraform root only. See the [release sequence](../../infra/runbooks/03-deploy.md#34-lp2-02-release-sequence-d22d23) for owner migration/secret checks, main/environment/JIT runner setup, the public pre-approval manifest/hash summary and cloud smoke evidence. Deployment validation fails if JIT runner mode is missing or incorrect; owner cleanup validates the exact Supabase host and synthetic tenant identifiers before reading credentials. Public workflow logs expose resource identifiers and secret version IDs; secret values remain prohibited.

**QA deploys on every merge.** `.github/workflows/deploy-qa.yml` starts on each push to `main` and builds both images while CI runs; nothing touches the database or the apps until `ci.yml` (`build`, `docker-build`, `rls-probe`, `migration-diff`) has passed for that exact commit. There is no approval step: it applies the pending migrations, then rolls out the API and the web app, and rolls back when the post-rollout smoke fails. See [runbook 11](../../infra/runbooks/11-qa-hosted.md#automatic-deploy-on-merge).

**Production deploys by hand.** `.github/workflows/deploy-production.yml` takes a release QA has served, waits for the owner's approval, and applies the same migration, rollout, smoke and restore code to production. Its offline tests are `infra/tests/test_production_deploy.py` and the production cases of `test_workflow_security.py`. See [runbook 17](../../infra/runbooks/17-production-deploy.md).

**The full E2E suite runs nightly** (`.github/workflows/e2e.yml`, 03:00 UTC) and on demand — `gh workflow run e2e.yml` — not per PR. The suite is serial by construction (`workers: 1`, one shared database, cross-spec tuple reservations), so it cannot be sharded without a database per shard. The public repository retains the owner-selected nightly/manual cadence (D22). Measured on the last green run (2026-09-20, #131): **116 tests**, which Playwright reports as 9.8 min inside a 10.1 min step, in a **16.4 min job** — the difference is mostly the Supabase stack coming up (~4.9 min). The job re-runs `pnpm rls:probe` *after* the suite, so the RLS layer is re-checked once the whole suite has written and deleted rows — and a manual run supersedes an in-flight nightly (`concurrency: e2e`). Under CI the web app is served from a production build rather than `next dev` — `next dev` compiles each route on first hit, and on a 2-vCPU runner that cold compile outran the first assertion; the production build removes the class and tests the artifact that ships. Reports and traces are uploaded as an artifact on every run. The API Playwright starts raises the registration and reset quota (`AUTH_EMAIL_PER_IP_PER_MINUTE`, five in production) to thirty: `registration.spec.ts` and `onboarding-wizard.spec.ts` post six registrations from one loopback address within a minute; an API started by hand for a local run needs the same value beside CI's five `RATE_*` values.

What that leaves: the E2E-only behaviour (locations, the subsidiary control panel, the nested create, evidence retention) is now gated within 24 hours rather than not at all, and the database-layer isolation is gated on every PR. A PR that changes a user flow should still trigger the suite by hand before merging — the PR template says so.

The idle-session Playwright spec uses the read-only viewer and Playwright's
context-wide clock. Advancing the clock exercises the browser's one-hour idle
deadline across tabs without waiting an hour or changing the Auth server clock.
The per-PR web unit suite exercises the same idle watcher with a controlled
clock, cookie jar and session lock. It also checks the first protected render
and the proxy redirect when Auth rejects a saved session.

### Upgrade check for the Round 2 foundation

`phase3-round2-foundation` proves its migration against legacy data, not only on an empty database. On an **isolated** stack (a Supabase project of its own, never the one other worktrees share):

1. Migrate to the last migration before the foundation (`20261204090000_reporter_mapping_company_category`), provision the runtime login and seed.
2. With that commit's application code, build the legacy state: `pnpm --filter @tonyai/api exec vitest run --config vitest.upgrade.config.ts` (`apps/api/test/upgrade/round2-legacy.fixture.ts`: two organisations; enabled, disabled, invited, revoked, company-less and central reporter accounts; a removal through the access writer; pending records and a package; two years of boundary versions with an issued dataset on the older one; an exact annual lock). Its tenants are named `Upgrade fixture org …`, so the integration suite's sweep leaves them.
3. `DIRECT_URL=… node packages/db/scripts/round2-upgrade.mjs measure --out before.json` records every legacy table's digest over its current columns and the facts read back (roles, grants, pending items, calculations, datasets, issuances, invitations, locks).
4. `pnpm db:deploy`, then `node packages/db/scripts/round2-upgrade.mjs compare --before before.json`: every legacy digest and fact unchanged, every foundation invariant held (memberships equal the profiles, removals only from legacy rows with nothing guessed, one issuance per invitation and none extended, each declaration equal to its year's highest version, no closure, no assignment invented), the back-fill re-run inside a rolled-back transaction changing nothing, and the count of legacy pending items left on today's review path. Read-only.

`apps/api/test/int/round2-foundation.int.spec.ts` covers the new behaviour on a migrated database: one identity in two organisations through the API and through the read policies, offboarding one of them, the identity-wide disable, withdrawn access, invitation generations and their races, receipts, review assignments (routing, resubmission, rollback, races, packages, legacy items), the declaration's sync and the closure and retirement constraints.

### Upgrade check for Round 2 PR2

`phase3-round2-access-tree-and-upload` adds three migrations on top of the foundation. On an isolated stack (as above):

1. Build the legacy state at the foundation (`91b32a0c`): migrate to `20261205120000_phase3_round2_foundation`, provision the runtime login, seed, run the foundation's upgrade fixture with that commit's code, and add invitations in every legacy status if the fixture lacks them.
2. Measure with the foundation's `round2-upgrade.mjs measure`; `pnpm db:deploy` with this branch (exactly the three PR2 migrations apply).
3. `round2-upgrade.mjs compare --before …`: every legacy digest and fact must be unchanged. Its foundation back-fill re-run is valid only directly after the foundation migration — after PR2 it stops at `invitation_issuances.audience` (NOT NULL, no default) and its foundation invariants read rows the PR1 application wrote meanwhile; read its digests and facts, not those checks.
4. `node packages/db/scripts/round2-pr2-upgrade.checks.mjs` (read-only): the bridge gone and `invitations_retired` in force, acceptance back-filled from facts only, no legacy link extended or given a verifier, the legacy language and open delivery state carried, every profile mirroring its home membership's role, nothing invented (no intake, retirement or restore), the slot index present, and the runtime role's new grants.
5. As the runtime role, inside a rolled-back transaction: an insert or update of `invitations` and an update of `profiles.role` are refused; as the owner, `invitations_retired` (55000) and `home_role_write_refused` (23514).

**Recovery boundary.** Right after the migrations no PR2-only row exists (no non-home membership, `issuance` generation, verifier, intake, retirement or restore). The previous revision then still reads everything, but its invitation and role writes are refused (they fail closed rather than writing beside the API); serving it again for writes needs a reverse maintenance migration (restore those grants, drop `invitations_retired` and the home mirror, recreate the bridge), and once PR2-only rows exist recovery is a forward fix. Rehearsed on 2026-12-06 for this PR (its description has the evidence).

### Documentation structure test

`infra/tests/docs_knowledge.test.mjs` guards what [`docs/README.md`](../README.md) and `CLAUDE.md` promise about the planning knowledge. It uses Node built-ins only and reads the file list from `git ls-files`, so a new document counts once it is staged. Its seven checks:

1. **Status snapshot.** `docs/status/STATUS.md` stays within its budget (80 lines, 6,000 bytes, 300 characters a line), keeps its sections in order (Release, In flight, Owed, Next, Sequence, Where to look), and neither it nor `docs/plan/launch-plan.md` states a calendar date.
2. **Links.** Every relative link in the Markdown under `docs/`, `infra/`, `.claude/`, `.github/` and the root resolves; a link into `docs/README.md`, `docs/status/`, `docs/plan/` or `docs/decisions/`, or to a decision anchor, must name a fragment the target defines.
3. **Index.** Every document under `docs/` has a row in `docs/README.md` (or in a README it delegates to), and every row has a class (living, source record, archive) and a purpose.
4. **Decision chain.** Every identifier in `docs/decisions/README.md` links the log of its month at its own anchor, the entry there starts with its date, and every anchor in a log has exactly one index row.
5. **Sources.** The frozen source paths that sealed releases, seed rows or tests cite (`FROZEN_PATHS`) stay where they are, and the two reviewer-signed sources keep their approved SHA-256 (`SIGNED_DIGESTS`).
6. **Instruction surfaces.** `CLAUDE.md`, `AGENTS.md`, `README.md`, the status snapshot, the launch plan, the execution rules, `.claude/agents/`, `.claude/skills/`, `.github/` and `docs/development/` name only `docs/` paths that exist and never the retired planning file; the rule files also never name a retired role.
7. **Retired file.** The retired planning file stays absent; its content lives in `docs/status/`, `docs/plan/` and `docs/decisions/`, its history in the tag `planning-file-final`.

Run it with `node --test infra/tests/docs_knowledge.test.mjs`. CI runs it in the `build` job's existing `node --test infra/tests/*.test.mjs` step, so it gates every pull request.

**A new edition of a signed source.** A correction to a reviewer-signed source is a new file, a new edition, never an edit of the signed one. Add the new file's path to `FROZEN_PATHS` when something cites it, and when it is signed, its SHA-256 to `SIGNED_DIGESTS`. The old file and its digest never change.

## Production release tests

Run the default production suite from the repository root with Python 3.12
and the infrastructure test dependencies. The suite uses synthetic records
and provider doubles. Run the API user tests directly when either side of
the Python and TypeScript HOLD contract changes.

```bash
python3 -B -m unittest discover -s infra/tests -p 'test_production_*.py' -v
pnpm --filter @tonyai/api test src/users
```

Only with owner approval and the matching cached images, enable the
disposable PostgreSQL 17 and GoTrue rehearsals. The PostgreSQL cases
apply the candidate migrations to an isolated database and compare
admission with real origin-mode SQL. GoTrue uses synthetic accounts
and an isolated SMTP sink. Neither case needs a running local Supabase
stack, a hosted URL or a customer export. Keep both flags unset in CI.

```bash
TONYAI_LOCAL_PG_REHEARSAL=1 TONYAI_LOCAL_GOTRUE_REHEARSAL=1 python3 -B -m unittest discover -s infra/tests -p 'test_production_*.py' -v
```

The release evidence comes from the [candidate-bound rehearsal](../../infra/runbooks/14-production-release.md#evidence-and-independent-review).
Use the owner command `rehearse` from the reviewed clean helper checkout.
It checks the source, helper, image IDs and exact suite transcripts.
A successful local test run cannot clear the hosted mail stop or grant
permission to copy data or open the service.

## Test feedback measurements

### Baseline

On 2026-12-02, before the baseline measurement, the orchestrator aligned the eight local seed user passwords with the CI seed default. The measurement uses the default with `TONYAI_TEST_PASSWORD` unset.

At `14eb987d`, Playwright discovery under Node 22.23.5 listed 360 cases in 64 files for the serial Chromium project. Vitest listed 181 API, 84 web, 9 database and 18 shared-types unit test files. The API integration configuration is a separate gate.

On the owner's macOS machine, after a frozen install in a fresh worktree, `pnpm --filter @tonyai/web exec vitest run lib/report-coverage-view.spec.ts` passed all 11 tests in 2.41 s wall time on the first invocation and 0.69 s on the immediate repeat. Vitest attributed 4 ms and 3 ms respectively to test execution.

### Hosted reference runs

Wall time spans the first job start through the last job completion. Runner minutes sum elapsed time across jobs before billing adjustments. The runs cover different revisions.

| Run | SHA | Workflow | Job wall time | Runner minutes |
| --- | --- | --- | ---: | ---: |
| 45012482422 | 26db565b | E2E | 14m52s | 14.87 |
| 46419648625 | eb20a2b6 | E2E | 21m41s | 21.68 |
| 46758345186 | b8adacbf | E2E | 27m29s | 27.48 |
| 46772450977 | df2432b0 | CI | 8m06s | 16.38 |
| 46772451157 | df2432b0 | Integration | 7m54s | 7.90 |
| 46854270447 | 14eb987d | CI | 4m34s | 14.60 |

In E2E run 46758345186 the Supabase step took 1m53s, Chromium installation took 23s, the E2E step took 24m26s and post-write RLS probes took 9s. The E2E step includes server preparation, hooks, test execution and teardown.

### Full local baseline

On the prepared local Supabase stack, the full command used a single worker, fresh API and production web processes, zero retries, a timing-only reporter and tracing disabled. Build caches were present. All 360 listed IDs appeared exactly once. Of those, 359 passed and one was skipped because the evidence assistant was disabled. The independent RLS probe passed after teardown.

| Measured interval | Elapsed |
| --- | ---: |
| Command start to first case start (build, server readiness and global setup) | 29.1 s |
| Before hooks, summed across cases | 259.4 s |
| After hooks, summed across cases | 26.1 s |
| Playwright reported test durations, summed across cases | 650.1 s |
| Last case start plus its reported duration to reporter end | 0.4 s |
| Full command wall time | 15m31s |
| Hosted runner minutes for this local run | 0 |

Playwright's test durations include some fixture and hook time and exclude the four file-level quota waits. The four before-hook intervals containing those waits measured 61.0 s each. The rows are overlapping observations. The last interval also depends on Playwright's duration accounting and is not an isolated measurement of global teardown.

The selected reporting flow ran both files in one invocation at the same SHA. All 13 reporting-context cases and all three report cases passed. This reporter also recorded hook start times, isolating time in the test bodies.

| Selected run | Startup and global setup | Before hooks | Test bodies between hooks | After hooks | Last hook end to reporter end | Wall time | Hosted runner minutes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Reporting context and reports | 25.273 s | 0.910 s | 21.306 s | 0.699 s | 0.221 s | 48 s | 0 |

### Post-merge target evaluation

The owner selected a single manual run of the full serial E2E workflow on merged `main` at `6a195647`. This sample supports the tuning decision for `optimize-test-feedback`. A ten-night median and long-term failure rate were not measured.

On the prepared macOS machine with Node 22.23.5, one invocation of `pnpm exec playwright test e2e/reporting-context.spec.ts e2e/reports.spec.ts` launched the runtime-role API and production web server against the local seeded stack. Timing started immediately before the command. A timing-only reporter recorded the first completed case, and command exit included teardown. All 16 selected cases passed.

| Local measurement | Observed | Target |
| --- | ---: | ---: |
| First completed case | 30.484 s | 2 min |
| Both selected flows complete | 53.040 s | 5 min |

The Ubuntu 24.04 job used Node 22, one Chromium worker and a newly provisioned local Supabase stack. Its report contained the same 360 case IDs across 64 files as the baseline. There were 359 passes, one expected skip and zero retries. The post-write RLS probes passed. The owner-selected sample contains one successful workflow, zero failures and zero cancellations. [Full E2E run 46900884964](https://github.com/tonyaiukco/TonyAI-mono-repo/actions/runs/46900884964)

| Hosted measurement | Observed |
| --- | ---: |
| Job start to first E2E step, including 1m32s Supabase setup and 4m58s Chromium installation | 7m23s |
| Full E2E command, including managed server startup | 14m54s |
| Post-write RLS probes | 6s |
| Reporting and job cleanup after RLS | 9s |
| Elapsed critical path, first job start to last job completion | 22m32s |
| Total runner time, one job, before billing rounding | 22.53 min |
| Workflow creation to job completion, including queue | 22m38s |

The job exceeded the 20-minute target by 2m32s in this observation. The owner accepted this result and chose to retain the serial, single-worker CI workflow. This closes the shard evaluation by owner decision. Shard performance was not measured.

## Choosing a local check

Use Node 22 and the repository's pinned pnpm. On a fresh checkout, install with `pnpm install --frozen-lockfile` and prepare workspace dependencies with `pnpm exec turbo run build --filter=@tonyai/db...`. Run the examples from the repository root.

| Change | First relevant check | What this exercises |
| --- | --- | --- |
| Web report coverage presentation | `pnpm --filter @tonyai/web exec vitest run lib/report-coverage-view.spec.ts` | Coverage labels and values |
| API report vocabulary | `pnpm --filter @tonyai/api exec vitest run src/reports/report-vocabulary.spec.ts` | API report terminology |
| Shared reporting context | `pnpm --filter @tonyai/shared-types exec vitest run src/reporting-context.spec.ts` | Parsing and normalization of the shared context |

For repeat local lint runs, `pnpm lint:cached` stores results by file content under `node_modules/.cache/eslint/`. CI runs the full `pnpm lint`.

For early type feedback, run `pnpm --filter @tonyai/web typecheck`, `pnpm --filter @tonyai/api typecheck` or `pnpm --filter @tonyai/shared-types typecheck` for the edited package. To check a changed source against the root lint rules, pass its path, for example `pnpm exec eslint apps/web/lib/report-coverage-view.ts`.

For a reporting change that crosses the API and UI, run `pnpm exec playwright test e2e/reporting-context.spec.ts e2e/reports.spec.ts` on the local migrated and seeded stack. The two files share a single server startup, worker and cleanup cycle. Close other local E2E and integration runs before starting.

For shared contracts, auth, calculations, locking or approval, migrations, and changes whose consumers are uncertain, run the root checks `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`, then `pnpm e2e` on the prepared stack. The root typecheck includes E2E and API spec types. For the API data path, also run `pnpm --filter @tonyai/api test:int` and `pnpm rls:probe` using the local API environment. Keep integration and E2E serial. The full hosted workflows provide the production image and exact-commit release checks.


### Managed API startup

Both `pnpm e2e` and `pnpm exec playwright test` build the API at managed server startup. Stop any existing API listener on port 3001 before running either command. A health response alone cannot identify which checkout built a running API, so both entry points require a free API port. Select several spec files in one command to share the verified process for the duration of that run. The local web server retains its existing reuse setting.

### Bulk fixtures and API build cost

The four import-quota files ran 24 cases in both the original and reversed order. At the baseline their combined first-to-last case interval was 249.867 s. With disposable principals the same interval was 8.310 s, including fixture costs. The real 429 and the second user's independent file validation both passed. A separate source-edit control counted one API compilation for both E2E entry points, and zero compilations when either refused an occupied API port.

### Electricity authentication pilot

The self-generation browser cases prepare the seed masterkey's whole-organisation membership once per worker. Each test restores the signed-in cookies, original activity timestamp and tab selection into a fresh context and validates both the API profile and the Auth session. The state stays in memory; the pilot disables traces and video. Login, switching, language, idle-session and tab-isolation specs continue to perform their own sign-ins.

At 29 cases, the original pilot file took 82.0 s from reporter start to end; with prepared authentication it took 70.9 s on the same machine. All 290 assertions issued from the spec file ran in both. Total Playwright expect steps changed from 519 to 384 because form sign-in and membership selection were no longer repeated.

### HTTP-only API coverage

With the loopback Supabase stack migrated and seeded, run `pnpm e2e:http`. The HTTP profile builds and starts the runtime-role API, runs the shared setup and cleanup once, and requires neither Next.js nor Chromium. List its cases with `pnpm e2e:http --list`. Eight files supply 37 cases:

| Spec | Cases |
| --- | ---: |
| bulk-submit-refusals | 3 |
| bulk-upload-api | 10 |
| bulk-upload-isolation | 8 |
| bulk-upload-xlsx | 3 |
| evidence-retention | 3 |
| malformed-id | 2 |
| period-value-canonical | 3 |
| subsidiary-contact | 5 |

The regular `pnpm e2e` command includes these cases alongside the cases in the remaining files. Use the full command when the change crosses authentication, calculations, record lifecycle or unclear dependencies. The HTTP profile exercises actual multipart/XLSX ingestion, database-backed audit and isolation, including the independent principal quota.

### Browser matrix review

The electricity, gas and Turkish input review retained all 56 cases in their existing files. No case was moved, so the placement change accounts for zero tests and zero seconds of savings.

| File | Cases | Coverage that requires the existing path |
| --- | ---: | --- |
| electricity-self-generation | 29 | Form state through edit, copy, undo, partial uploads, delayed responses, preview and review. The version-refusal case already uses HTTP directly. |
| natural-gas-energy-bill | 12 | Displayed units, net/gross selection and persisted quantity across imported drafts, copies, corrections and period changes. |
| data-entry-tr-inputs | 14 | Equipment refill defaults versus explicit choices, language and unit labels, preview-to-save agreement, fuel switches and evidence refusals on author and reviewer screens. |
| data-entry-turkish | 1 | Locale-specific text entry, language switching and the value actually saved. |

A calculation assertion alone cannot observe a stale selection, a discarded raw input, a mislabeled option or a response applied to the wrong form. No equivalent replacement covering those observations was demonstrated.

### Annual dashboard and location checks

Run `pnpm exec playwright test --config=e2e/annual.config.ts --workers=1` on the local loopback stack with the test quotas from the E2E workflow. This focused configuration skips global seed changes and broad teardown. A disposable company starts with “E2E Test Co” and each new location starts with “E2E ”. Check the organisation year before writing. Use fresh IDs, filter audit reads by entity ID and call `cleanupE2ESubsidiaries(request, id)` in finally. The March cutoff test (§2.1–2.4) adjusts only the creation timestamp of its own new location before writing two drafts. Never use local setup helpers on hosted environments.

**Run the full and focused suites separately when they share a local database.** Full global setup calls `cleanupAnnualDashboardFixtures` to remove abandoned releases named `0000-E2E-ANNUAL-<uuid>` or `0000-E2E-FUEL-<uuid>`. It selects only releases with status `fixture` from the fixture publisher and deletes child rows before their releases. Shared editions such as `0000-E2E-FUEL-BULK` and `0000-E2E-TR-INPUTS` retain their own cleanup. The sweep can also remove fixtures still in use by a concurrent `annual.config.ts` run.

The §1.4 calendar render test supplies labelled annual responses in Chromium. It checks the face and accessible annual fraction independently of the API date. Pair this with the existing dashboard API and tick integration suites and the dashboard obligations unit suite. The latter covers early credit, repeated input, December 14–15 and January 1–15. Mobile uses general monthly boundary evidence. Its package coverage comes only from the dashboard API integration test. Rendered counts and local draft calculations cannot establish a live approval. For §1.2, the evidence integration suite covers true zero. It does not prove historical undocumented nonzero approval behaviour.
