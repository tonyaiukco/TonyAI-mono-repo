# 3. One versioned application deployment path

> **QA's environment.** These are the procedures that built hosted QA (Supabase Cloud in
> Stockholm, Azure Container Apps in Sweden Central, groups `tonyai-qatmp-*`, prefix
> `tonyaiqt`, environment `staging`). They stay for operating it and for building such an
> environment again. QA's ordinary releases deploy themselves
> ([runbook 11](11-qa-hosted.md#automatic-deploy-on-merge)); production has its own runbooks,
> 12 to 17. Each live operation needs the owner's approval. The route and the labels L1 to
> L10 are explained in the [hosted roadmap](../../docs/plan/hosted-roadmap.md).

Restore the session/project variables (runbook 00). Keep infrastructure and image
source SHAs distinct. The owner runs the first creation of an environment with this
runbook. After that, QA's merges deploy through `deploy-qa.yml`, and this path stays for
an **owner release**: a change of settings, secret versions, hosts or mail on QA. Before
one, stop the automatic deploy as [runbook 11](11-qa-hosted.md#automatic-deploy-on-merge)
describes under "Owner Terraform releases".

## 3.1 Build and verify immutable images

Select a clean, reviewed source checkout. The script refuses dirty trees and a
SHA differing from HEAD. From that checkout, with restored foundation variables:

```bash
bash infra/scripts/build-images.sh '<image-source-full-sha>' .infra-local/staging/candidate-r001.json
```

Enter only the public anon/publishable browser key at the hidden prompt (obtain
it securely from Supabase). The script binds the key to the project via the Auth
settings endpoint, enforces disabled signup/providers, builds linux/amd64 images,
pushes them, records digests from **these build results**, pulls the exact web
digest, and scans its browser assets for privileged keys. It writes public
candidate provenance only after the scan passes, using exclusive file creation.
A failed scan leaves images unqualified; never promote their tags. Builds do not
change RG tags or application state. API may be promoted by digest; the web must
be rebuilt for each environment because NEXT_PUBLIC values are compiled in.

Copy the candidate's source SHA and both digests to the new release manifest;
verify its project and origins against the foundation contract. Release files
are immutable evidence: keep each version privately and create a new file and
`release_id` for later changes. Do not infer a selected image from a mutable ACR
tag or a newer candidate. For the initial release fill the backend version from runbook 02 and the
prepared runtime version from runbook 05. Never put the secret values into this file.
Every manifest must explicitly include `storage_cleanup_hold` (boolean) and
`storage_sweep_interval_seconds` (integer 1–86400, normally 300); legacy manifests
with either field missing are rejected. For first creation set the hold to `true`.
Before clearing it, inspect the reconciliation reports under runbook 04 and use
an owner-run deployment with `--ack-clear-storage-hold`. The deploy helper reads
the existing API's plain hold setting before planning/applying and refuses an
on/unknown-to-off transition without that flag. Protected workflow deployment
cannot clear an incident hold. Preserve the hold during rollback and rotation.

## 3.2 Deploy migrations separately

**First require L4a / runbook 05's real owner privilege probe to pass.**
Keep the reviewed **helper SHA** separate from the immutable application's
`source_sha`. `hosted_migrate.py` requires both checkouts clean, binds the candidate
against the application's exact commit, and copies only committed Git-object
bytes (schema, migrations, lockfile and CA). A tooling repair does not rebuild or
relabel the selected images. Never reset, seed, run `migrate dev`, or apply down
migrations against the hosted project.

**Why a separate transport:** Prisma 6.19.3's `migrate deploy/status` preflights
put the resolved URL in a schema-engine `--datasource` argument, even when the
caller supplies environment variables. The legacy `cloud_ops.py migrate` path
is therefore disabled. The replacement calls the same pinned schema-engine's
internal JSON-RPC methods; this is a version-bound interface, not a stable public
Prisma API. A dependency/engine upgrade requires fresh compatibility qualification.

The runner uses the already-cached selected **linux/amd64 API image digest**,
Node 22, and the matching `debian-openssl-3.0.x` schema-engine. It never pulls an
image automatically. The helper requires a local Unix Docker socket and pins it
for inspect/run/cleanup; remote Docker contexts are refused. Its container has
read-only public mounts, disabled health checks/log storage, no capabilities and
no host socket mount. The URL enters through stdin, then only the engine's memory
environment; neither Docker metadata nor process arguments contain it. The CA is
copied from the selected source and only its container path changes. Strict TLS
and hostname verification remain enabled. Linux/OpenSSL is qualified locally;
a passing local test does **not** establish hosted certificate compatibility.

Prepare the public engine once outside tracked files. Use the official artifact
for commit `c2990dca591cba766e3b7ef5d9e8a84796e47ab7`, platform
`debian-openssl-3.0.x`, from `https://binaries.prisma.sh/all_commits/`.
The unpacked `schema-engine` SHA-256 must be
`5d42b181631fd20bb0ecc5abcdba72575e7f467a0d52f4d5ef1ff28f0c74e6e9`.
The helper checks the copied bytes before secret access. Keep the binary outside
git and preserve its public download/checksum receipt.

From the clean reviewed helper checkout, populate these **public identifiers and
paths**, never a URL/password. The exact owner version must match the canonical
setup journal and the separately approved operation packet. The helper checks
configured status, project, owner version and backend version without rewriting
the journal:

```bash
HELPER_SHA='<reviewed-helper-full-sha>'
MIGRATION_SOURCE='<clean-checkout-at-selected-image-source-sha>'
RELEASE='<existing-immutable-release-json>'
CANDIDATE='<existing-immutable-candidate-json>'
JOURNAL='<existing-canonical-supabase-journal-json>'
ENGINE='<absolute-path-to-verified-linux-schema-engine>'
OWNER_VERSION='<selected-direct-url-version>'

python3 infra/scripts/hosted_migrate.py verify --source-sha "$HELPER_SHA" \
  --migration-source "$MIGRATION_SOURCE" --inputs "$RELEASE" --candidate "$CANDIDATE" \
  --engine-file "$ENGINE" --journal "$JOURNAL" --direct-secret-version "$OWNER_VERSION"
```

`verify` is local only. **Approval unit 1 — connection:** after explicit approval,
run the same command with `probe` in place of `verify`. It reads only that exact
owner secret and executes `BEGIN READ ONLY; SELECT 1; ROLLBACK;`. Require
`READ_ONLY_QUERY_SUCCEEDED`. Any refusal stops: never change CA, hostname,
`sslaccept`, password or source as a fallback. No migration is attempted.

**Approval unit 2 — migrations:** after a successful probe, renew the L4a,
maintenance-window and applicable data preconditions below; obtain separate
approval and run the same command with `migrate`. It refuses failed, edited,
divergent or out-of-order history, applies only the expected pending suffix once,
and requires exact applied names plus clean final history. Successful output is
`MIGRATIONS_CURRENT` and the applied count. An empty database has no automatic
create-database fallback. Complete runbook 05's owner reconciliation and runtime
privilege checks as separately approved operations before enabling traffic.

**Approval unit 3 — owner reconciliation:** after successful migrations, run the
same command with `owner-check` only under its own approval. It reads the same
journal-bound owner secret, requires both current and session user `postgres`,
and invokes the selected source's `runtime-role.mjs` checker inside a read-only
transaction. Problems, PUBLIC exposures, factor-library notices and incomplete
owner reconciliation fail. The helper prints fixed status/counts only. The
transaction has a 600 s budget, because the checker queries each public table
separately. A stop that names `(P2028)` is a transaction timeout (that budget, or
not starting within Prisma's `maxWait`): the check did not complete. It is not a
pass; find the cause and run the check again.

**Approval units 4 and 5 — runtime activation and checks:** use runbook 05's
private owner terminal steps to set the **same saved L5 password** and enable only
the runtime role, under a separate approval. Then approve the same helper command
with `runtime-check`. This mode reads only the immutable release's exact
`database-url` version, validates the runtime role on transaction port 6543, and
requires both current/session identity `tonyai_runtime`. It does not read the
owner secret or activate/rotate either role. A runtime library-reconciliation skip
must be paired with the successful owner check.

`PRIVILEGES_CHECKED` means the hard checks passed, not that all findings are
accepted. Nonzero `platform_default_findings` requires separate owner review of
the actual grants; an equal count does not establish equal grants or close the
gate. Do not infer hosted password authentication or transaction-pooler behaviour
from the local trust/direct-connection fixture. The checker version, migration
SQL and CA come from the immutable application source; the credential transport
comes from the separately reviewed helper.

**Stop and recovery limits:** timeout, SIGINT or SIGTERM attempts to remove only
the generated `tonyai-migration-<uuid>` container and kill its client. A cleanup
failure, SIGKILL, Docker-daemon loss or interrupted result is **unknown outcome**:
inspect that container and migration history through a separately approved owner
session before any retry. Earlier committed migrations remain committed; an
explicit SQL transaction can roll back only its own migration. Prisma can retain
a failed row and may return no structured P-code after a transaction abort.
Neither a generic failure nor a missing P-code proves that nothing ran. There is
no automatic retry, `resolve`, manual DDL repair or schema reset in this helper.
Never expose raw engine output while diagnosing hosted failures. The section below
is a procedure for the owner, not an approval: each use needs its own.

### Recover a failed migration

Migrations that take heavy locks set `lock_timeout`, five seconds for **each lock wait** and
not for the whole migration. Apply migrations in a window with no writes and no long transaction, reads
included, and pause the scheduled Storage verification job: some take ACCESS EXCLUSIVE locks
until they commit.

A migration that fails, on a lock timeout or on a precondition, rolls back whole. Prisma still
records it as failed (P3018), and the next deploy refuses with P3009 until the owner resolves
that row. Never mark a failed migration as applied and never bypass its precondition.

1. Read the cause in an `owner-psql` session (runbook 05). A migration that refuses existing
   rows says which rule they break. Correct data only under the owner's reviewed procedure:
   never edit or delete a factor row, rewrite a committed snapshot or merge two people to pass.
2. Prepare the owner session URL as in runbook 05's
   [owner reconciliation check](05-rotation.md#owner-reconciliation-check): hidden input, the
   exact `direct-url` version, and **only** `sslcert`'s container path replaced by the absolute
   path of the repository's CA. Keep strict TLS. Export the same value as `DATABASE_URL` and
   `DIRECT_URL`. Never print it or put it in an argument. On macOS use runbook 05's Linux
   container, because Prisma's macOS engine refuses the pooler's certificate.
3. Resolve the row, then clear both variables. `cloud_ops.py` refuses the Prisma CLI for migrations
   because it can expose the URL in a child process's arguments. Assume the same here: run this only
   on a private machine with no other user, and rotate the owner password if someone else could have
   read the process list.

   ```bash
   pnpm --filter @tonyai/db exec prisma migrate resolve --rolled-back <migration-name>
   ```

4. After a separate approval, migrate again with the unchanged application source. QA: rerun
   `QA deploy`. Production: start a new **Deploy Production** run. An owner release:
   `hosted_migrate.py migrate`. Record the migration name, the cause and the result, with no address or
   row content.

A new, empty project has no tables, so it needs no data check before its first migration. It does
need the owner's CREATEROLE, and a role named `tonyai_factor_loader` that already exists must be
`NOLOGIN`, without SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS and without
memberships. If it is not, stop and investigate; never strip privileges from an unrecognised
cluster-wide role to pass.

Migrations are forward-only. The loader migration's seals and revoked grants are not undone by
an image rollback, and its role is cluster-wide: do not drop it as a rollback.

### After the migrations

On a new project, perform the hosted owner privilege checks in runbook 05 first. Expected:
`prisma migrate deploy` then `prisma migrate status` succeed using only the
explicitly selected owner session URL and the repository CA. For initial setup,
select `versions.direct_url_version` from the journal; after owner rotation use
its recorded replacement. The migration child receives that URL as both
`DATABASE_URL` and `DIRECT_URL` for Prisma's schema configuration; neither value
is passed to application containers. No runtime secret is read by this operation.
The owner URL is validated before Prisma starts; output is captured/suppressed
and errors never print URLs. Do not run on a shared shell host. A failure requires
owner inspection of migration history and forward recovery before retrying.
After migration, finish runtime login activation in runbook 05 before proceeding.
Then run runbook 05's [owner reconciliation check](05-rotation.md#owner-reconciliation-check)
from this checkout. This checkout is the deployed SHA, and the check is meaningful
only from it.

## 3.3 Verify exact secret versions and apply the application root

The owner has completed runbook 05's initial role handoff. Runtime URL verification
rejects owner usernames. Fixture provisioning separately reads the selected
`direct-url`; neither the app under test nor the browser gets it.

```bash
python3 infra/scripts/release_secrets.py verify --inputs .infra-local/staging/release-r001.json
bash infra/scripts/deploy-apps.sh --backend .infra-local/staging/backend.json --inputs .infra-local/staging/release-r001.json
```

Add `--candidate <candidate.json>`, the build record of these images, while a
[release capability](11-qa-hosted.md#enabling-a-release-capability-on-hosted-qa) is on; the
deploy refuses to go on without it. `terraform_run.py application apply` on its own is refused.

The first command is **owner-only**. It reads exact versions into memory, verifies
enabled state, strict runtime TLS and backend-key project binding. The deployment
path itself requires no Key Vault data read: it takes IDs from the approved
manifest, plans/applies only Container Apps, then reads both apps independently.
Readback must match both digests, both exact secret references/identities, HTTPS
origins and ready revision IDs. Expected `PASS` for both apps. If Azure is still
converging, wait and run verification only:

```bash
bash infra/scripts/deploy-apps.sh --backend .infra-local/staging/backend.json --inputs .infra-local/staging/release-r001.json --verify-only
```

No readback failure is recorded as success. Do not restart arbitrary revisions
or use `az containerapp update/secret set/revision activate`: Terraform is the sole
application writer, except the reviewed deploy tool’s drain step, which deactivates
outgoing API revisions before applying the saved plan. Never manually activate
a revision. Runbook 05 handles rotation/rollback with another manifest.
Leave the deployer unset during the first owner rollout. After the first creation, enable
foundation `apps_ready` and apply the exact-app OIDC grants (runbook 11). Preserve manifest, provider locks, infrastructure SHA,
image-source SHA, migration evidence and ready revision IDs for the release.

A successful Terraform apply is not a DB-backed smoke pass. Run runbook 04 and the
smoke in section 3.4 before release.

## 3.4 LP2-02 release sequence (D22/D23)

The staging lane this section described, with two dispatch workflows and just-in-time
runners, was never used and is deleted
([D-20261130-05](../../docs/decisions/log/2026-11.md#d-20261130-05)). QA deploys and rolls
back as [runbook 11](11-qa-hosted.md) describes. What stays is the owner's own check of a
release on the live environment.

### Qualify the actual deployed images

Use a trusted owner workstation with Node 22, pnpm, Python, the candidate's clean
checkout, generated Prisma client and Playwright Chromium:

```bash
pnpm install --frozen-lockfile
pnpm db:generate
pnpm --filter @tonyai/shared-types build
pnpm exec playwright install chromium
python3 infra/scripts/cloud_smoke.py --candidate .infra-local/staging/candidate-download/candidate.json --inputs .infra-local/staging/release-r001.json --journal .infra-local/staging/smoke-r001.json --direct-secret-version '<selected-direct-url-version>'
```

The public browser key is entered at a hidden prompt. Exact Key Vault backend
and DB versions go directly to process memory. The browser process receives
only synthetic account passwords and the public key; never DB/backend secrets.
Do not enable shell tracing, Playwright tracing, screenshots, debug logging or
HTTP body logging. The command suppresses child error payloads because browser
errors may echo credentials. It performs ARM readback before and after smoke.

Two new, UUID-bound, synthetic organisations/subsidiaries/super-admin users are
created specifically for this run. Application rows are created through Prisma
in one transaction, with one audit row per write. No factors or inventory values
are fabricated. Both tenants must pass browser login and PDF download,
authenticated PDF/XLSX/CSV bytes, own-tenant positive reads and foreign-tenant
negative reads via **both API and PostgREST**. The PDF starts Chromium inside the
actual API image. The web exercise tests its compiled project/API URLs and CORS.
This is smoke coverage, not the complete table-by-table RLS or lifecycle suite.
Hosted fixture geographies use `UK`, in the current `UK/TR/EU` vocabulary.
Both profiles are active
English-language super_admin users, not the QA team's role accounts. Empty-tenant
exports exercise the current report query/byte contract, not factorless record
content or retained report-artifact storage. Runbook 06's Water / Electricity
journey and runbook 11's four-role and retained-PDF checks close those separate
acceptance items. Do not claim this smoke establishes them. Runbook 11's
`hosted_smoke.py` runs the same smoke from a pinned Linux container.

The ID-only journal is written **before** Auth creation. Each run closes browser
sessions, deletes only its exact Auth IDs after matching email and synthetic
metadata, then proves those IDs absent. Application rows and append-only audit
rows remain as labelled evidence; there is no broad cleanup or audit deletion.
Only after smoke, final ARM readback and cleanup pass is
`smoke-r001.json.passed.json` written, binding evidence to the candidate/release.
Retain it together with the release manifest and migration results.

If interrupted (including a lost Auth-create response), keep the journal and run:

```bash
python3 infra/scripts/cloud_smoke.py --candidate .infra-local/staging/candidate-download/candidate.json --inputs .infra-local/staging/release-r001.json --journal .infra-local/staging/smoke-r001.json --cleanup-only
```

Cleanup attempts both exact accounts even if one fails; any mismatch/failure
keeps the command red. A cleanup-only run never emits passed-smoke evidence.
After cleanup, use a **new journal** for a fresh qualification attempt. No local
`db:seed`, `rls:probe`, E2E setup/teardown or demo credentials target cloud. The
RLS demo harness now refuses all non-loopback targets before its first request.

### Rollback

Use runbook 05's reviewed compatible-schema rollback manifest and repeat the smoke
afterwards. Preserve previous image digests and exact secret versions. An image rollback
cannot undo a data migration.

The offline checks of this path are in [infra/README.md](../README.md#offline-validation).

## 3.5 API SMTP parameters (LP4-01)

**Provider: Azure Communication Services Email** (decided 2026-10-27; data location
Europe). Host `smtp.azurecomm.net`, port `587`, `secure: false` (STARTTLS; the API
enforces `requireTLS`), `user` = the ACS SMTP Username (bound to an Entra application
whose client secret is the password), `from` = the sending domain's sender address — an
Azure-managed `*.azurecomm.net` domain for QA's first days (5/min, 10/h, not raisable),
then a verified custom domain (SPF/DKIM/DMARC). The ACS resources are created by the
foundation root (#253); the Entra application and its secret are created by the
owner outside Terraform (runbook 01 §1.4). Supabase does not deliver the
pilot's invitation/reset templates: the API uses `generateLink` and its TR/EN
renderer (K5). Do not enter these credentials into Supabase SMTP settings.

The optional `release.mail` object in `infra/config/application.example.json` is
all-or-none. Replace every placeholder with the selected provider's public
`host`, integer `port`, boolean `secure`, `user`, `from`, and exact
`password_secret_version`. `user` must be a nonsecret username: the manifest is
shown to release reviewers. Passwords belong only in Key Vault. Remove the entire
`mail` object until the ACS resources and the `smtp-password` secret exist; no SMTP or `APP_URL` environment
field is then emitted, and API invitation/reset attempts fail observably with
`mail_not_configured`. That state does **not** pass onboarding acceptance.

Owner sequence, after foundation creation and before an SMTP-enabled release:

Complete [runbook 01 §1.4](01-azure.md#14-acs-email-identity-and-domain-preparation):
Entra app/SP before foundation, actual public `email_contract` readback after
foundation, then a client secret with expiry at most 90 days. The vault must
already exist. The initial managed domain needs no Namecheap DNS; the optional
custom sender requires DNS verification and the owner-reviewed
`custom_domain_verified` transition before selecting its `mail.from`.

1. Store the password through a private interactive terminal, using an existing
   valid release manifest without `mail` for initial storage:

   ```bash
   python3 infra/scripts/release_secrets.py store --inputs .infra-local/staging/release-r001.json --name smtp-password
   ```

   Hidden input is memory-only. Copy only the returned version ID's final segment
   into a **new** release manifest's `mail.password_secret_version`.
2. Set `config.smtp_secret_ready=true` in the private foundation input and apply
   the foundation through runbook 01 (owner-run). This grants only the API identity
   Secrets User on the named `smtp-password` secret. Web and deployer have no
   direct secret grant. The Storage verification job **shares the API identity**
   and therefore can read this secret, although its template does not reference
   it. The deployer's existing Managed Identity Operator permission also permits
   indirect use of the API identity and its secrets. These are existing trust
   boundaries, not isolation supplied by the missing template reference.
   Keep `runtime_secrets_ready` and other existing grants unchanged.
3. Verify selected versions with `release_secrets.py verify --inputs <new-manifest>`;
   deploy through this runbook's existing path with a new `release_id`. Independent
   ARM readback requires all seven mail env fields, no inline password, the exact
   vault version and API identity, and no mail env fields on web.
4. With separate owner approval to send mail, run runbook 04's invitation/reset
   acceptance against controlled QA recipients. Require an invitation and password
   reset to arrive from the selected sender, valid links on this release's web
   origin, TR/EN rendering, successful acceptance/reset and durable delivery status.
   Confirm TLS/STARTTLS and the ACS username/domain status; a nonempty vault secret
   or a successful TCP connection is not SMTP authentication/delivery acceptance.
   Retain only time, release/digest, sender domain and pass/fail (never links,
   tokens, addresses or raw provider messages). Repeat after a custom-domain
   change or secret rotation; failure blocks QA account handover.

Container parameters are `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`,
`SMTP_PASSWORD` (a Key Vault reference), `MAIL_FROM`, and `APP_URL` (derived from
this foundation's exact web origin, never a separately supplied redirect).
`secure=false` uses **mandatory STARTTLS** off loopback; `secure=true` uses implicit
TLS (normally port 465). Never disable certificate validation or point cloud SMTP
at loopback. The API's `readMailConfig` requires `SMTP_HOST`, `MAIL_FROM`, `APP_URL`
together and pairs the username/password. The per-IP reset quota,
`AUTH_EMAIL_PER_IP_PER_MINUTE` (default 5), is a registered runtime limit since
LP4-05 PR C (`infra/config/runtime-limits.json`): a release overrides it like any
other limit, and an empty or non-positive value stops the API at start.

**Production** has its own mail identity, sending subdomain and vault secret. Its values are in
`infra/config/production-settings.json` and change through
[runbook 17](17-production-deploy.md#change-a-setting), never through this section.

For SMTP rotation, repeat hidden storage, select the new exact version in a new
release, deploy/read back and smoke it; retain the previous enabled version only
for the approved rollback window. For image rollback preserve compatible mail
parameters, secret versions and Auth policy. Removing `mail` disables delivery;
it is never evidence of successful onboarding or a reason to enable GoTrue email.

## 3.6 Self-service registration code (OpenSpec `registration-hosted-config`)

Self-service registration (`/register`, `POST /auth/registration`) is **off unless
the release names it**. The API's switch is its `REGISTRATION_CODE` setting: exactly
five letters or digits, case-sensitive, shared by hand with the companies invited to
register. Without it both routes answer 404 `registration_unavailable`.

The optional `release.registration` object in `infra/config/application.example.json`
is all-or-none and holds no secret:

- `code_secret_version` — the exact version of the Key Vault secret
  `registration-code`. Never the code itself: a manifest is shown to release
  reviewers, and a five-character value where 32 hex are required is refused.
- `allow_placeholder_consent` — whether this environment may register over the
  **placeholder** KVKK notice. `true` is accepted on `staging` only; a production
  manifest that says `true` is refused by `terraform_run.py` and again by the
  application root's variable validation. The check reads the foundation's
  `environment` label: it protects an environment that is labelled `production`,
  and nothing protects one built for customers under the label `staging`. With a code set and the allowance off,
  the API refuses to start while the shipped notice is still a placeholder — so a
  production release names this block only once the reviewed notice has shipped,
  and then with `false`.

Remove the whole object to keep registration off; no registration setting is then
emitted and the plan does not change.

Owner sequence, on a clean checkout of `main` with `QA deploy` disabled
(`gh workflow disable "QA deploy" -R tonyaiukco/TonyAI-mono-repo`), as for any owner
release. **Disabling does not stop a deploy or rollback that has already started:**
before step 1, wait until none is running or queued (runbook 11, "Owner Terraform
releases", gives the check, which must print nothing), and never
cancel one part-way. A deploy that is still running patches the template it read
earlier and would remove the registration settings this release adds. Export the
manifest of step 3 only after that wait.

1. **Choose the code and type it; do not paste it.** Five letters or digits, mixed
   case. Keep it in the owner's password manager. It is short enough to type, and
   typing is the rule since the 2026-11-08 incident, where a copied command replaced
   a copied password on the clipboard (runbook 11). Store it at the hidden prompt,
   using an existing valid release manifest (one without the block is fine):

   ```bash
   python3 infra/scripts/release_secrets.py store --inputs <manifest> --name registration-code
   ```

   A code of any other shape is refused and nothing is stored, and so is `local`,
   the development default this repository publishes. The prompt asks once: a
   mistyped code of the right shape is stored as typed and shows only when the
   registration at the end is refused, so type it with care. Hidden input is
   memory-only; the tool prints only the stored version's identifier. Keep the
   identifier's final segment (32 hex).
2. **Grant.** Copy the last applied foundation input, set
   `config.registration_secret_ready=true` and change nothing else; plan, read the
   plan (exactly one role assignment added: the API identity, Key Vault Secrets
   User, on `…/secrets/registration-code`), apply (runbook 01). As for
   `smtp-password` (§3.5), two others can read it in practice: the Storage
   verification job **shares the API identity**, and the deployer's Managed
   Identity Operator permission permits indirect use of that identity. These are
   existing trust boundaries, not isolation this grant adds.
3. **Release.** Write the live manifest (`qa_autodeploy.py inputs`, runbook 11),
   give it a new `release_id`, and add:

   ```json
   "registration": { "code_secret_version": "<the 32-hex segment>", "allow_placeholder_consent": true }
   ```

   Then `release_secrets.py verify --inputs <new-manifest>` — it checks the named
   version exists, is enabled and holds a code of the right shape, without printing
   it — and `terraform_run.py application plan`. Read the plan: the API gains one
   secret reference and two settings, the revision suffix and `release` tag change,
   the images do not. Apply with
   `bash infra/scripts/deploy-apps.sh --backend <backend file> --inputs <new-manifest>` (with `--candidate <candidate.json>` while a [release capability](11-qa-hosted.md#enabling-a-release-capability-on-hosted-qa) is on).
4. **Read back.** `bash infra/scripts/deploy-apps.sh --backend <backend file> --inputs <new-manifest> --verify-only` requires the `registration-code`
   reference at the exact version on the API identity, `REGISTRATION_CODE` as a
   reference and never a value, `REGISTRATION_ALLOW_PLACEHOLDER_CONSENT` exactly as
   released, and no registration setting on the web app. Then
   `GET <api origin>/api/v1/auth/registration` answers 200 with `consentVersion` and
   `consentIsPlaceholder`. Re-enable `QA deploy`.

Do the grant before the release: an API revision that references a secret its
identity cannot read does not become ready.

**Rotate** (the code has spread, or wrong-code refusals in the API log show a
guessing run): repeat step 1 for a new version, name it in a new manifest under a
new `release_id`, verify, plan, apply, read back. The old code stops working when
the new revision takes traffic; disable the old version once nothing references it.

**Switch off, or back out a registration release:** release a manifest without the
`registration` object **under a fresh `release_id`** — never the previous manifest
unchanged: its API revision still exists, inactive, and the deploy refuses an
intended revision that exists but is inactive (runbook 05 says the same of any
earlier manifest). Then verify, plan, deploy and read back as above. The secret and
its grant may stay; nothing references them.

**Close an unaccepted registration:** registrations whose invitation is never
accepted leave their organisation in place. `pnpm onboarding offboard` (runbook 04
§4.6) closes one; it does not free the address (docs/architecture/security.md,
"Known limits").

Automatic deploys keep these settings: `deploy-qa.yml` changes image digests only,
from the live template. `qa_autodeploy.py inputs` reads the block back from the live
API, so a manifest exported after this release already names it.

## 3.7 Evidence assistant switch and tolerance (OpenSpec `inc29-evidence-assistant`, D8)

The evidence assistant reads fuel invoices at a batch upload and compares them in
the review queue. It is **off unless a release switches it on** (phase3: Bug Report
v5 item 15 moves the evidence-reading indicators to the next phase, so hosted QA's
release leaves it off; it was on by default before). Off, no file is read or split,
the comparison route answers `{ "enabled": false }`, the panel is not shown, and
evidence and every approval step work as before.

The optional `release.evidence_assistant` object in
`infra/config/application.example.json` holds two plain values, no secret:

- `enabled` — `true` or `false`; the API's `EVIDENCE_ASSISTANT` is `on` or `off`.
- `tolerance_percent` — a number from 0 to 100 with at most two decimals (`1`,
  `1.25`); the API's `EVIDENCE_ASSISTANT_TOLERANCE_PERCENT`. `1.255`, `100.5` or a
  negative number is refused by `terraform_run.py` and again by the application
  root's variable validation, as the API would refuse it at boot.

Without the object no setting is emitted and the API's defaults apply (off, 1%).
With it, both settings are always emitted, so the readback compares exact values.

**Switch off** (the assistant misbehaves on hosted QA). Owner sequence, on a clean
checkout of `main`, as for any owner release:

1. `gh workflow disable "QA deploy" -R tonyaiukco/TonyAI-mono-repo`, then wait until
   no `QA deploy` or `QA rollback` run is running or queued (runbook 11, "Owner
   Terraform releases": the check must print nothing). A deploy still running writes
   its older template back over this release and removes the settings it adds.
2. Only then write the live manifest with `qa_autodeploy.py inputs` (runbook 11) and
   give it a new `release_id`. If the export already names `evidence_assistant` (an
   earlier release did), set its `enabled` to `false` and keep its `tolerance_percent`;
   a second copy of the block is a duplicate key Terraform refuses at plan. Otherwise add:

   ```json
   "evidence_assistant": { "enabled": false, "tolerance_percent": 1 }
   ```

3. `python3 infra/scripts/terraform_run.py application plan --backend <backend file> --inputs <new-manifest>`.
   Read the plan: the API gains (or changes) the two settings
   `EVIDENCE_ASSISTANT=off` and `EVIDENCE_ASSISTANT_TOLERANCE_PERCENT`; the revision
   suffix and `release` tag change; the images and secrets do not.
4. `bash infra/scripts/deploy-apps.sh --backend <backend file> --inputs <new-manifest>` (with `--candidate <candidate.json>` while a [release capability](11-qa-hosted.md#enabling-a-release-capability-on-hosted-qa) is on),
   then `--verify-only` once the outgoing revision has gone. The readback requires
   both settings on the API as released — the switch exactly, the tolerance as the same
   number in any form the API accepts — as plain values, and none on the web app; it
   fails on a setting the release does not name.
5. **Proof.** The boot line, in the workspace's Logs view:

   ```kusto
   ContainerAppConsoleLogs
   | where ContainerAppName endswith "-staging-api"
   | where TimeGenerated > ago(30m)
   | where Log has "evidence_assistant_"
   | project TimeGenerated, Log
   | take 5
   ```

   The `evidence_assistant_policy` entry's `enabled` is `false` and its `tolerancePercent` the released value (the
   API logs JSON on hosted QA). Then, signed in as a reviewer,
   open a fuel batch in the review queue: no assistant panel is shown, and
   `GET <api origin>/api/v1/fuel-batches/<id>/evidence-assistant` with that session's
   token answers `{"enabled":false}`. Re-enable `QA deploy`.

**Switch on again, or change the tolerance:** the same steps, editing the exported
block to `"enabled": true` (or the new `tolerance_percent`) under a fresh `release_id`.
On, the policy line's `enabled` is `true`, and the same query shows
`evidence_assistant_reader available: isolation proven` (it may come first: the reader's
self-test runs before the API listens); a reader that fails its isolation self-test logs
`evidence_assistant_reader unavailable` instead and every file is stored unread.

**Back out** (return to the defaults): delete the `evidence_assistant` object the export
wrote and release that manifest under a fresh `release_id` — never the previous manifest
unchanged (§3.6 gives the reason). The plan removes both settings; the readback then
fails on any assistant setting left on the API.

Automatic deploys keep these settings: `deploy-qa.yml` changes image digests only,
from the live template, and `qa_autodeploy.py inputs` reads the block back from the
live API (refusing one setting without the other, a secret reference, or a value the
API would refuse; a tolerance written `1.10` is carried as 1.1), so a manifest exported after this release names it and the
assistant stays as the owner left it.
