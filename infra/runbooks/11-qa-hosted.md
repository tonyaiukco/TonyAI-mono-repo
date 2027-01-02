# 11. Hosted QA operations

For the owner and the QA team. Hosted QA serves `https://qa.tonyai.io` and
`https://api.qa.tonyai.io` from Supabase Cloud Pro in Stockholm and Azure Container Apps in
Sweden Central ([hosted roadmap](../../docs/plan/hosted-roadmap.md)). The running release is in
[STATUS](../../docs/status/STATUS.md). Production has its own procedure
([runbook 17](17-production-deploy.md)).

## Access and URLs

Sign-in is at `https://qa.tonyai.io/login`; the API is under
`https://api.qa.tonyai.io/api/v1`. Give testers these addresses only, never a guessed host, a
local demo URL or vault access.

To add a test organisation, the owner uses [runbook 04 §4.6](04-verify.md#46-lp4-01-hosted-auth-and-first-organisation-owner-run)
to provision one synthetic holding and its first masterkey (the holding starts
with one default subsidiary named after itself; rename it or add the others). The
masterkey invites a super_admin (ticking its companies) and an auditor; the
super_admin invites a standard user into one of its companies and ticks the
user's categories (INC-2.6 §6; `inc26-roles-approval-chain`). Use individual
accounts and private invitations; never share passwords or reuse `@tonyai.local`
demo accounts.

| Role | QA responsibility |
|---|---|
| Masterkey | Manage synthetic subsidiaries, super_admins and auditors, locks and reports; decides super_admin records, its own (a self-approval) and the fallback for a company with no super_admin |
| Super admin | Works in its granted companies only; invites standard users there and sets their company and categories; decides its standard users' records, never its own |
| Standard user | Author/submit in its one company and ticked categories; other companies and categories must answer as unknown |
| Auditor | Read the whole organisation, the audit log included; every attempted mutation and decision must be refused |

Sections below that record earlier runs (before 2026-11-25) use the role names
of their time: `super_admin` there is today's `masterkey`, `data_entry` today's
`standard_user`, and `consultant` and `executive_viewer` are today's `auditor`.

Use a second synthetic holding for isolation acceptance. The automated smoke
creates two random-ID masterkey tenants itself; it does **not** issue QA team
accounts or prove the four-role matrix. Its Auth accounts are removed after each
run; application rows and append-only audit remain labelled smoke evidence.

## Limits

- **Synthetic data only.** Never enter real company or personal data on QA, and never load the
  demo seed or a placeholder factor there. Figures come from the authoritative releases loaded
  through the factor-release loader.
- Mail quotas are the provider's: pace a batch of invitations. A failed send is a failed
  onboarding result.
- Local tests prove nothing about cloud access, mail delivery or recovery.

## Automatic deploy on merge

**Owner decision 2026-11-03:** QA is internal and fixes must reach it quickly, so
every merge to `main` whose **CI** workflow passes deploys to hosted QA with no
approval step, **migrations included**. E2E (nightly) and Integration
(path-filtered) are not gates for QA. `.github/workflows/deploy-qa.yml` starts on
the push itself and runs `infra/scripts/qa_autodeploy.py` on a GitHub-hosted runner
in the `qa` environment. It builds the images **while CI runs**, then waits for
CI; nothing touches the database or the apps until CI has passed for that exact
commit. Every Azure call is `az rest` at API version `2025-01-01`, with no CLI
extension. Measured on 2026-11-03, CI on `main` takes 3–7 minutes.

1. **head (before Azure login):** if a newer commit has reached `main`, the run
   stops without a token, because the newer commit deploys instead. If `main`'s head
   then fails CI, QA keeps the last deployed commit until the next green merge.
   **auth-policy (before Azure login too; `pre-g5-security-hardening`):** the run
   stops unless the QA variable `QA_AUTH_POLICY_DIGEST` equals this release's
   managed Auth policy digest (`auth_settings.auth_policy_digest()`), including the two-hour Auth inactivity backstop measured from the last refresh. Only the owner
   applies and verifies that policy, with runbook 04's
   `supabase_setup.py --reconcile-auth-only`, which prints the digest after its
   private readback passed; the owner then sets the variable (GitHub → Settings →
   Environments → `qa` → Variables) and re-runs the deploy. It runs before **plan**,
   so a commit that changes only the policy also stops here, by design, until the
   owner has applied it. The deploy holds no Supabase management token.
2. **plan:** skip when every file changed since the deployed source (the apps'
   `source` tag; `git diff --no-renames`) is under `docs/`, `infra/` (except
   `infra/certs/`, which the API image copies), `e2e/`, `openspec/`, `.github/`,
   `.claude/`, `.codex/` or a top-level `*.md`. A manual dispatch from `main` always deploys.
3. **build (in parallel with CI):** `build-images.sh` builds, pushes and scans
   both images at that SHA. `BUILD_CACHE=registry` reuses layers from
   `<registry>/tonyai/buildcache:{api,web}`; owner builds leave it unset. Image
   digests still come from the build itself. A manual dispatch builds without the
   cache. A red CI leaves pushed but never deployed images. To discard a suspect
   cache, run
   `az acr repository delete -n <registry> --repository tonyai/buildcache --yes`.
4. **CI gate:** `wait-ci` polls CI's latest push run for this exact SHA on `main`
   in this repository. Red stops the deploy; green re-checks that the commit is
   still `main`'s head and logs in to Azure again for fresh tokens.
5. **migrate:** the same pinned schema-engine transport as `hosted_migrate.py`
   (checksum-bound engine, read-only container, strict TLS). It reads **only**
   `direct-url`, at the exact version in `QA_DIRECT_URL_SECRET_VERSION`, and first checks that every bucket required by
   the candidate API exists, is private and has the hosted contract's size limit
   and MIME types (`hosted-storage-probe.mjs`, the same as `cloud_ops.py`). The
   check only reads: a bucket whose limit was raised in a release (phase 3:
   `import-sources` from 2 to 32 MiB, plus XLS) fails it until the owner runs
   the bucket reconciliation, which updates the existing bucket. A failed Storage preflight stops
   before migrations and API drain. Verify the target and reconcile its buckets
   using [runbook 04 §4.3](04-verify.md#43-acceptance-matrix)
   with owner approval. After the Storage check it applies pending migrations and runs
   runbook 03's read-only `owner-check`. Any privilege problem, PUBLIC exposure or
   factor-library notice stops the deploy before rollout. The log reports
   platform-default findings for owner review. With no migration pending, zero are
   applied.
6. **rollout:** drain the API (one process for process-local quotas, so expect a
   1–2 minute API gap). JSON-merge-PATCH only the template (image digest and
   revision suffix `ci<run>-<attempt>`) and the `release`/`source` tags, then the web
   app. Each app must be ready on the new revision and identical to before apart
   from its image. Then the smoke check: liveness 200, readiness 200,
   `/api/v1/health/synthetic` 401, web `/login` 200. The forward rollout has a
   35-minute budget so the step keeps time to roll back.
7. **rollback:** any rollout, verification, smoke, budget or cancel failure
   redeploys the previous images (web first, suffix `…-rb`) and smoke-checks
   again. The run fails either way. `ROLLBACK INCOMPLETE` in the log names the app
   that still needs attention; recover with **Run workflow** on `QA deploy` from
   `main`. "Rollback applied but smoke is still failing" points at a shared
   dependency such as Supabase. Every `az` call has a 3-minute timeout. Do not
   cancel a running rollout step: GitHub kills the process within seconds, so a
   cancel or a step timeout can leave the API drained, and only a re-run repairs
   that.
   Migrations are not rolled back, so keep them additive (expand first, contract
   in a later release).
   Container Apps listings (revisions, replicas, apps) are read page by page:
   Azure pages revisions at 20, and each app keeps up to 100 inactive ones. Each
   `nextLink` must be the listing's own next page on `management.azure.com`, at
   the pinned api-version with a skip token. A foreign link, a repeated page or
   more than 20 pages is refused as an incomplete listing. Until 2026-11-10 any
   `nextLink` was refused: once the API app passed 20 revisions, run 42889302849
   failed with `Incomplete Container Apps listing` and `ROLLBACK INCOMPLETE for
   api`. That run left the new API image serving and the web on the previous
   release; a re-run was bound to fail the same way until the fix.

Migrations apply without an owner's preflight. If one refuses certain existing rows,
check for them in `owner-psql` before you merge.

**Owner Terraform releases.** Terraform still owns every setting, but the live
image, revision suffix and tags now drift from its state, and azapi shows them as
an in-place update. Before you prepare or apply an owner application release,
disable the workflow, and enable it again afterwards:

```bash
gh workflow disable "QA deploy" -R tonyaiukco/TonyAI-mono-repo
gh workflow enable "QA deploy" -R tonyaiukco/TonyAI-mono-repo
```

**Disabling does not stop a run that has already started, so wait for it.** A
deploy or rollback that is running or queued keeps going after the workflow is
disabled, and an owner's Terraform apply is outside GitHub's `qa-deploy`
concurrency group. The rollout patches the template it read when it began: if the
owner's release lands in between, the patch writes the older template back over
it — the rollout then sees the difference and restores, and the settings the owner
added are gone (reproduced for a registration release: the secret stayed, the two
settings did not). After disabling, and **before exporting a manifest or planning**,
walk the whole run history of both workflows and print every run that is not finished:

```bash
for wf in deploy-qa.yml rollback-qa.yml; do
  gh api --paginate "repos/tonyaiukco/TonyAI-mono-repo/actions/workflows/$wf/runs?per_page=100" \
    --jq '.workflow_runs[] | select(.status != "completed") | "\(.id) \(.status) \(.head_sha[0:7]) \(.created_at)"'
done
```

It must print **nothing**. Three things make this the check, each learned the hard way:

- **By file name, not display name.** While a workflow is disabled its display name
  does not resolve; `gh run list --workflow "QA deploy"`
  then fails instead of answering.
- **The whole history, not the latest runs.** `--paginate` reads every page, and each
  run's own `status` is tested. A list of the latest 20 filtered afterwards misses a
  long deploy that newer, finished runs have pushed off the page.
- **Not GitHub's `status=` filter.** On 2026-11-12 `…/runs?status=in_progress` answered
  a total of 1 for `deploy-qa.yml` an hour after its last run had completed, and 0 on
  six repeats. A count that can be stale in one direction is not trusted in the other.

The history is short (44 deploy runs on 2026-11-12); GitHub serves at most 1,000 runs
to one listing, which leaves room for years at this rate. If a run is printed, let it
finish — never cancel a rollout part-way, which can leave the API drained — and run
the check again. Only then export the manifest: one exported while a
deploy was still running describes a release that is about to change.

That release takes its digests and `source_sha` from the live `source` tag or the
latest `qa-candidate-<run>-<attempt>` artifact (public digests and migration
hashes only), uses a fresh `release_id`, and should find no migration pending.

**Foundation input.** Start every foundation plan from the input of the **most recent** apply: the
newest file beside its receipts in `~/tonyai-evidence-backup/` on the owner's machine.
`qa-autodeploy/foundation-deployer.json` is only the first of them. The public hosts, the mail
domain, the availability test and registration came later, and a plan from that file would remove
them. Never use the file in the `hosted-qa-preflight` worktree or any input whose readiness flags
are all false. Stop on **any** destroy, and on any change other than the intended one and the known
`join_grant` spelling difference.

**One-time owner setup — in this order.** It is done for QA; repeat it only for a new
environment. The GitHub side needs a repository
admin; the Azure side needs the subscription owner. No client secret or GitHub
secret is created.

1. **GitHub first: protect `main`, then create `qa`.** CI is now the only gate
   between a push to `main` and QA, which includes migrations run as the database
   owner.
   - Add an active ruleset on the default branch, with no bypass actors, that:
     - requires a pull request;
     - requires the CI jobs `build`, `docker-build`, `rls-probe` and
       `migration-diff`;
     - blocks deletion and force pushes.
   - Then create the environment `qa` with a deployment-branch policy of exactly
     `main` and no required reviewers. Do both before the federated credential
     exists: GitHub creates a missing environment with no branch policy the first
     time a workflow names it, and a branch workflow could then obtain the token.
   - Verify both, signed in to `gh` as a repository admin. Only admins can see a
     ruleset's bypass actors, so the check refuses anyone else.

   ```bash
   python3 infra/scripts/qa_autodeploy.py check-github
   ```

   The check asks GitHub which active rules actually apply to `main`
   (`GET /repos/{repo}/rules/branches/main`). It never interprets a ruleset's
   include or exclude patterns itself. Each required rule counts only when it
   comes from a ruleset with no bypass actors. A ruleset that targets the default
   branch but excludes `main` therefore fails the check.

   Limits to know:
   - A pull request with zero required approvals passes; PRs are required, not
     reviews.
   - A required check is matched by job name from any GitHub Actions workflow,
     so a PR could add its own job named `build`. This is a GitHub-wide limit of
     status-check rules.
   - The check runs once, here. Run it again after any change to rulesets or to
     the `qa` environment.

2. **Azure identity.** Create the identity once `check-github` passes:

   ```bash
   SUB='cb7efc2f-37a7-4672-b62c-93c207bcd33d'; REPO='tonyaiukco/TonyAI-mono-repo'
   ACR='<foundation registry_name>'; VAULT='<foundation vault_name>'
   APP_ID=$(az ad app create --display-name tonyai-qa-github-deploy --query appId -o tsv)
   SP_ID=$(az ad sp create --id "$APP_ID" --query id -o tsv)
   az ad app federated-credential create --id "$APP_ID" --parameters "{\"name\":\"github-qa\",\"issuer\":\"https://token.actions.githubusercontent.com\",\"subject\":\"repo:${REPO}:environment:qa\",\"audiences\":[\"api://AzureADTokenExchange\"]}"
   # Outside Terraform; record both. Only the migration secret, at secret scope:
   az role assignment create --assignee-object-id "$SP_ID" --assignee-principal-type ServicePrincipal \
     --role 'Key Vault Secrets User' \
     --scope "$(az keyvault show --subscription "$SUB" -n "$VAULT" --query id -o tsv)/secrets/direct-url"
   # az acr login looks the registry up through ARM; AcrPush has no registries/read:
   az role assignment create --assignee-object-id "$SP_ID" --assignee-principal-type ServicePrincipal \
     --role Reader --scope "$(az acr show --subscription "$SUB" -n "$ACR" --query id -o tsv)"
   ```

3. **Foundation grants.** Set the foundation input `deployer_object_id` to `$SP_ID`
   (empty in a new environment; changing it moves every deployer grant) with
   `apps_ready: true`, then PLAN/APPLY as usual. Expect grant creates only:
   - AcrPush
   - Managed Identity Operator on both app identities
   - environment Reader and the custom join role
   - Container Apps Contributor on the two apps

   Container Apps may re-check the identity and environment links on a PATCH, so
   keep all of them.

4. **GitHub variables.** Add these environment variables to `qa`. They are public
   identifiers, never secret values:
   - `AZURE_CLIENT_ID` (`$APP_ID`)
   - `AZURE_TENANT_ID`
   - `AZURE_SUBSCRIPTION_ID`
   - `QA_RESOURCE_GROUP`
   - `QA_PREFIX` (`tonyaiqt`)
   - `QA_ACA_DEFAULT_DOMAIN`
   - `QA_ACR_NAME`
   - `QA_VAULT_NAME`
   - `QA_SUPABASE_PROJECT_REF`
   - `QA_SUPABASE_PUBLIC_KEY` (the browser key, never `service_role`)
   - `QA_DIRECT_URL_SECRET_VERSION`

   Rotating `direct-url` means updating that last variable. The repository is
   public, so run logs and the candidate artifact are public as well; they carry
   identifiers only.

5. **First run.** Click **Run workflow** on `QA deploy` from `main` and watch every
   step. Three behaviours are proven only live: the PATCH body, `az acr login` and
   web readiness. If the vault or the Supabase project restricts network access,
   the run fails at **migrate**; decide on the rule explicitly. In any run, a P3009 in **migrate**
   means a migration failed earlier: [recover it](03-deploy.md#recover-a-failed-migration). An owner
   check that stops with `(P2028)` ran out of time: find the cause, then rerun the failed job. The plan step reads
   `main` anonymously, so making the repository private needs a token there first.

## On-demand rollback

**Dashboard foundation compatibility.** After migration `20261214133609_dashboard_completeness_foundation`, the pre-foundation runtime checker rejects the column grant on `boundary_declaration_entities.water_selected`. Use a forward fix if the candidate lacks that grant in its runtime allowlist. Keep both nullable columns, the grant and existing data. Verify the candidate's runtime-role check against the migrated catalogue before choosing an image.

`.github/workflows/rollback-qa.yml` (**QA rollback**, owner decision 2026-11-04)
moves QA to the candidate an earlier **successful** QA deploy from `main`
published, or redeploys the live release under a new suffix. It changes images
only, through the same `rollout` as a deploy: drain, API then web, verify,
smoke, and automatic restore of the previous images on any failure. It never
migrates or builds. Disabling `QA deploy` leaves it available; the shared
`qa-deploy` concurrency group stops it from overlapping a deploy.

**Who:** the owner dispatches it. The accepted boundary (owner decision 2026-11-04) is the
same as `QA deploy`: any repository writer *can* dispatch it, but only main's own
successful deploy candidates can be served.

Dispatch it from `main` with the deploy **run ID** (the number in the run's URL,
not the run number) and a mode:

```bash
gh workflow run "QA rollback" -R tonyaiukco/TonyAI-mono-repo -f candidate_run_id=<deploy run ID> -f mode=candidate
```

- `fetch-candidate` (before any Azure token) accepts only a completed, successful
  `deploy-qa.yml` run on `main` of this repository and requires the downloaded
  `qa-candidate-<number>-<attempt>` to name that run's commit. A run that skipped
  published no candidate and is refused.
- `rollback` refuses before draining when the candidate's source is not on `main`,
  its provenance (migrations, lockfile, origins, registry) differs from its commit's
  git objects, it is already live (`candidate` mode) or it is not the live release
  (`same-image` mode), or **the migrations of the live source and the candidate
  differ in either direction**. Migrations are never rolled back.
- The new revision suffix is `rb<run number>-<attempt>`; the `source` tag names the
  candidate's commit. A failed rollback leaves the previous release serving.
- **Concurrency:** GitHub keeps at most one *pending* run per concurrency group.
  When a rollback is dispatched while a deploy runs, it replaces any pending push
  deploy, and a later push replaces a pending rollback. After a rollback, check the
  `QA deploy` history: if a pending deploy was cancelled, dispatch `QA deploy` from
  `main` once the drill is over. Since 2026-11-05 `QA deploy` runs on every merge
  again (owner decision), so check that no deploy is running or pending before you
  dispatch a drill.
- The migration guard compares migration chains in **code** (live source against
  candidate), not the database. If an earlier deploy migrated and then rolled its
  images back, the database is already ahead of both. The guard does not make that
  situation worse, and it does not detect it either. Check the deploy history before
  a drill.
- **Forward-only migrations** (a `migration.sql` carrying `-- tonyai:forward-only`,
  first `20261125180000_inc26_roles_approval_chain`): the previous image cannot run
  on the schema they leave. `rollout` never rolls back across one, and `rollback`
  refuses any target that lacks one main already carries — the database may hold it
  even when the live `source` tag is older (a run that migrated and stopped before
  its rollout). Recovery is forward: dispatch `QA deploy` from `main`. A
  `same-image` rollback needs a published candidate, which a first rollout that
  failed never produced.

**Drill.** Announce two API gaps of about 2.5 minutes. Dispatch `mode=candidate` with the run
ID of an earlier deploy that has the same migrations, then again with the live release's. When
no compatible earlier release exists, dispatch `mode=same-image` with the live release's run and
record that a cross-version rollback was not rehearsed. Confirm each with `inputs` below. Stop on
the first failure; there is no automatic retry.

## Live release inputs and monitoring readback

The hosted probes take an inputs file describing the live release. Never write it
by hand; read it from ARM. Run as the owner after `az login`, from a clean checkout
of `main`, with the QA variables of the `qa` environment exported. The variable names
are the same as `deploy-qa.yml`'s job environment: `AZURE_SUBSCRIPTION_ID`,
`AZURE_TENANT_ID`, `RESOURCE_GROUP`, `PREFIX`, `ACR_NAME`, `VAULT_NAME`,
`ACA_DEFAULT_DOMAIN`, `SUPABASE_PROJECT_REF`, and the public hosts `WEB_HOST` and
`API_HOST`, which the workflow reads from `QA_WEB_HOST` and `QA_API_HOST`. Without the
last two the candidate's origins do not match and the export is refused. In a new shell:

```bash
unset HOSTS_BOUND
az login --tenant '<tenant ID>'; az account set --subscription '<subscription ID>'
gh auth status
for name in AZURE_SUBSCRIPTION_ID AZURE_TENANT_ID; do
  export "$name=$(gh variable get "$name" --env qa -R tonyaiukco/TonyAI-mono-repo)"
done
for name in RESOURCE_GROUP PREFIX ACR_NAME VAULT_NAME ACA_DEFAULT_DOMAIN SUPABASE_PROJECT_REF WEB_HOST API_HOST; do
  export "$name=$(gh variable get "QA_$name" --env qa -R tonyaiukco/TonyAI-mono-repo)"
done
```

Each must hold a value. Then:

```bash
mkdir -m 700 -p ~/tonyai-evidence-backup/<release>
gh run download <deploy run ID> -R tonyaiukco/TonyAI-mono-repo -n qa-candidate-<number>-<attempt> -D ~/tonyai-evidence-backup/<release>/candidate
python3 infra/scripts/qa_autodeploy.py inputs --candidate ~/tonyai-evidence-backup/<release>/candidate/candidate.json --out ~/tonyai-evidence-backup/<release>/inputs-$(date -u +%Y%m%dT%H%M%SZ).json
python3 infra/scripts/monitoring_readback.py --hours 26
```

`inputs` refuses unless both apps serve one source and one revision suffix and the
images equal the candidate. It adds the live `mail` block (SMTP settings and the
`smtp-password` version), the live `registration` block when registration is
enabled (the `registration-code` version and the placeholder allowance), the live
`evidence_assistant` block when the API holds the assistant's settings (its switch and
tolerance; one without the other, or a value the API would refuse, is refused) and
`runtime_limits`, recomputes the candidate from the
source commit's git objects, and runs the read-only release verifier before it
writes. The file is new (never overwritten) and mode 0600. It holds Key Vault
version identifiers, never values. Rerun it before every probe: a merge while QA
deploys are enabled moves the release.

`monitoring_readback.py` reads the environment's log destination, the
`container-logs` diagnostic setting, the console and system log row counts, the
`storage_verify` results, whether the `storage-verify` job runs the live API image,
the operator action group, and the three alert rules. It prints PASS/FAIL per link
with counts only and exits 1 on any FAIL. It changes nothing. A FAIL is fixed only
by an inspected foundation plan and owner apply (runbook 06). That same apply
re-pins the job to the live API image.

ARM reads `logAnalyticsDestinationType` back as `null` although the foundation
requests `Dedicated` (runbook 01), and Terraform sees no difference, so an apply
cannot change it. The diagnostic-setting link therefore prints the value and accepts
`null` only on measured routing inside the window: rows in both dedicated tables and
zero rows in `AzureDiagnostics`. Any other value fails. Every count must be exactly one
integer with no partial error, so a workspace without `AzureDiagnostics` fails closed.
This shows where the window's rows landed in the workspace. It is neither a `Dedicated`
readback nor proof of routing newer than ingestion latency.

## Public hosts and mail domain (LP2-04)

**Completed on 2026-11-10.** The steps stay for renaming a host, undoing the cutover or
building the environment again; code comments refer to them by number.

**Goal.** Hosted QA moves to `qa.tonyai.io` (web) and `api.qa.tonyai.io` (API), each with a free ACA managed certificate. Invitation and reset mail moves to `no-reply@tonyai.io` on the verified root domain. Two availability tests alert the operator. The design is OpenSpec `lp2-04-qa-domain-mail`.

**What stays the same.**
- DNS stays at Namecheap, and the owner enters every record.
- Google Workspace keeps the root MX, its SPF include and `google._domainkey`.
- The generated `*.azurecontainerapps.io` hosts keep serving throughout. Until step 7, nothing user-visible changes.

### Inputs (owner-local, never committed)

Each step names the field it flips. Everything else in the files stays as it was.

| File | Field | Final value |
|---|---|---|
| `foundation.json` | `config.email.custom_domain` | `"tonyai.io"` |
| `foundation.json` | `config.email.custom_domain_verified` | `false` → `true` at step 4 |
| `foundation.json` | `config.email.sender_username` | `"no-reply"` |
| `foundation.json` | `config.availability_tests` | `true` from step 2. It is opt-in, so no unrelated foundation apply creates the tests. |
| `foundation.json` | `config.public_hosts` | `{ "web": "qa.tonyai.io", "api": "api.qa.tonyai.io", "certificates": false, "monitored": false }`; `certificates: true` at step 6, `monitored: true` at step 9 |
| Application release manifest | `foundation.public_hosts` | `{ "web": …, "api": …, "bound": false }` at step 5, `true` at step 7 |
| Application release manifest | `release.mail.from` | `"no-reply@tonyai.io"` at step 5 |
| Application release manifest | `release.release_id` | a new value for each apply |
| `supabase.json` | `public_web_host` | `"qa.tonyai.io"` at step 7. The journal stays bound to the original five keys. |

### DNS records (Namecheap → Advanced DNS)

| Host | Type | Value | Source |
|---|---|---|---|
| `@` | TXT | ACS `Domain` record (`ms-domain-verification=…`), **added beside** `google-site-verification` | `dns_contract.email` |
| `@` | TXT (SPF) | **Edit the existing record** to `v=spf1 include:_spf.google.com include:spf.protection.outlook.com -all`. Never add a second `v=spf1` record. It ends in `-all` (Decisions 2026-11-10). | ACS `SPF` record |
| `selector1-azurecomm-prod-net._domainkey` | CNAME | ACS `DKIM` value | `dns_contract.email` |
| `selector2-azurecomm-prod-net._domainkey` | CNAME | ACS `DKIM2` value | `dns_contract.email` |
| `qa` | CNAME | `<stem>-web.<default domain>` | `dns_contract.hosts.web.cname` |
| `api.qa` | CNAME | `<stem>-api.<default domain>` | `dns_contract.hosts.api.cname` |
| `asuid.qa`, `asuid.api.qa` | TXT | the environment's verification ID | see below |

Read the selector host names and values from the output, not from this table.

The CNAMEs must point straight at the app hosts. An intermediate CNAME blocks certificate issuance.

`dmarc@tonyai.io` and `no-reply@tonyai.io` already exist as Google Groups. DMARC is `p=none` (added 2026-11-09).

Read the verification ID read-only. It is the same for every app in the environment:

```bash
az containerapp env show -g tonyai-qatmp-apps -n tonyaiqt-staging-env --query properties.customDomainConfiguration.customDomainVerificationId -o tsv
```

After each DNS change, Claude Code reads the records from Namecheap's own servers (`dig @dns1.registrar-servers.com`) before the next step.

### Cutover (each step announced; plan read before every apply)

**Before you start.**
- The `az communication` commands need the extension: `az extension add --name communication`.
- If `tonyai.io` ever gains CAA records, they must allow DigiCert, ACA's certificate issuer.
- After every foundation apply, run the plan once more. It must show no changes. A difference that is only ID casing goes to Claude Code; it is never re-applied blindly.

**The steps.**

1. **Merge the PR.** Nothing changes: no input is set yet, and `monitoring_readback.py` checks the availability links only with `--availability`.
2. **Foundation apply** with the custom domain, `sender_username`, `availability_tests: true` and `public_hosts` (`certificates: false`).
   - From now on, run `monitoring_readback.py --availability`. Between step 7 and step 9, and in the middle of a rollback after `monitored: false`, it reports the API availability test as FAIL. In that window the readback expects the public host while the test still targets the generated one. Re-run it after step 9.
   - The plan must add exactly this: the CustomerManaged domain, the App Insights component, one web test (the API's `/api/v1/health/ready`) and its metric alert. Nothing else.
   - `terraform_run.py foundation output` prints `application_contract`, then `dns_contract`.
   ```bash
   python3 infra/scripts/terraform_run.py foundation plan --backend .infra-local/staging/backend.json --inputs .infra-local/staging/foundation.json
   python3 infra/scripts/terraform_run.py foundation apply --backend .infra-local/staging/backend.json --inputs .infra-local/staging/foundation.json
   python3 infra/scripts/terraform_run.py foundation output --backend .infra-local/staging/backend.json --inputs .infra-local/staging/foundation.json
   ```
   Within 30 minutes the portal's Availability blade must show results for the test, still on the generated API host. If no result appears, the component's `DisableLocalAuth` is the first suspect: stop and report it.
3. **Enter the DNS records** from the table. Claude Code confirms them on the authoritative servers.
4. **Verify the domain in ACS**, one call per record type, then confirm all four are `Verified`:
   ```bash
   for t in Domain SPF DKIM DKIM2; do az communication email domain initiate-verification -g tonyai-qatmp-apps --email-service-name tonyaiqt-staging-email --domain-name tonyai.io --verification-type $t; done
   az communication email domain show -g tonyai-qatmp-apps --email-service-name tonyaiqt-staging-email --domain-name tonyai.io --query properties.verificationStates
   ```
   - ACS's SPF verification failed with Google's `~all`. The owner moved the root to `-all` (Decisions 2026-11-10), and then all four records read `Verified`. A service other than Google Workspace or ACS that sends as `tonyai.io` now fails SPF, so its include goes into the one root record first.
   - Then a foundation apply with `custom_domain_verified: true`. That apply links the domain and creates the `no-reply` sender.
5. **Application apply** (`deploy-apps.sh`, new `release_id`, same images) with `public_hosts.bound: false` and `mail.from: no-reply@tonyai.io`.
   - Disable `QA deploy` around it, as for any owner release.
   - Until step 7, an owner shell running `qa_autodeploy.py inputs` or a probe exports `WEB_HOST`, `API_HOST` and `HOSTS_BOUND=false`. Without them, the readback refuses the live `Disabled` domains.
   - Each app gains its host with binding `Disabled`, and the readback checks that stage.
   - Send one reset to a synthetic account. It must arrive from `no-reply@tonyai.io`, in the inbox.
6. **Foundation apply** with `public_hosts.certificates: true`. Then wait until both certificates read `Succeeded`. The output never refreshes state, so read them live:
   ```bash
   az containerapp env certificate list -g tonyai-qatmp-apps -n tonyaiqt-staging-env --managed-certificates-only --query "[].{name:name, subject:properties.subjectName, state:properties.provisioningState}" -o table
   ```
   The availability tests stay on the generated hosts. A `Disabled` host serves ACA's default certificate, which would fail the TLS check.
7. **Application apply** with `bound: true`. From here the owner shell drops `HOSTS_BOUND` (it defaults to `true`).
   - Both hosts switch to `SniEnabled`, `APP_URL` becomes `https://qa.tonyai.io`, and `WEB_ORIGIN` lists both web origins. The readback checks that exact list.
   - Then set `public_web_host` (it must equal the foundation's web host, whose certificate exists) and run runbook 02's `supabase_setup.py --reconcile-auth-only`.
   - Tell QA users they will sign in again once on the new host.
8. **GitHub `qa` environment:** set `QA_WEB_HOST=qa.tonyai.io` and `QA_API_HOST=api.qa.tonyai.io`, then dispatch `QA deploy`.
   - The web image is rebuilt with `api.qa.tonyai.io`, and smoke runs on the public hosts.
   - From now on, export `WEB_HOST` / `API_HOST` beside the other QA variables for `qa_autodeploy.py inputs` and `monitoring_readback.py`.
9. **Foundation apply** with `public_hosts.monitored: true`. It moves the availability test to `api.qa.tonyai.io`. Make it the same apply that re-pins `storage-verify` to step 8's API image (`monitoring.api_digest`).
10. **Acceptance:**
    - One invitation and one reset arrive in the inbox, not spam. The owner's written report is the evidence, and the headers show `spf=pass`, `dkim=pass` and `dmarc=pass` for `tonyai.io`.
    - `monitoring_readback.py` shows every link PASS, including the availability test on `api.qa.tonyai.io` and its alert.
    - The hosted no-demo check passes.

**Alerting.** An availability alert fires only when all three locations fail within 15 minutes. A deploy's short API drain therefore does not page the operator.

**Cost.** One test, 3 locations × 4 runs an hour: about 8,800 executions a month, a few USD. There is no web test (owner decision 2026-11-09, option B): it would have kept the web app warm, which scaled to zero then, for roughly 25–40 USD a month. The web app now keeps one replica running. Every QA deploy's smoke already checks `/login`.

### Hosted no-demo check

`infra/scripts/hosted_no_demo_check.sql` is a single read-only `SELECT`, so the SQL editor shows its rows. Run it in the Supabase SQL editor, or through the owner `psql` in runbook 05's Linux container on macOS. Every row must read `0` / `PASS`. A `FAIL` names what to remove, which is an owner-reviewed cleanup and never part of this runbook.

### Rollback

Undo in reverse order, one foundation or application apply per row:

| To undo | Do this |
|---|---|
| The tests on the public hosts | Foundation apply with `monitored: false` |
| The web build | Clear the two GitHub variables, then dispatch `QA deploy` |
| Public origins | Application apply with `bound: false`, or without `public_hosts` |
| The certificates | Foundation apply with `certificates: false`. Only after unbinding: a bound certificate cannot be removed. |
| The sender | Set `mail.from` back to the managed `DoNotReply@…` address |

- **Rolling back across the cutover.** `QA rollback` binds a candidate's origins to the live inputs, so it refuses a pre-cutover candidate (generated origins) once the GitHub variables are set, and the reverse. To return to a pre-cutover image, undo the public origins first (rows above), then roll back.
- **Renaming a host** follows the same order. Unbind it, remove its certificate, then add the new name.
- **DNS records** are harmless while unbound. If the QA environment is ever deleted, delete the `qa` and `api.qa` CNAMEs and their `asuid` records too, so the names cannot be claimed elsewhere.
- **Mail posture.** `dmarc=pass` has been observed, and DMARC stays `p=none` until the owner rules on `quarantine`.

**Learned at the cutover.** ACS refused the SPF record while it ended in `~all`; the owner moved the
root to `-all`. `.infra-local/staging/supabase.json` in the `hosted-qa-preflight` worktree is an
unfilled template: the real configuration equals the Supabase journal's target. A reset mail sent
before step 7 keeps its generated-host link, and Gmail threads it with later mails, so check a
mail's own date before reading its link.

## Reset, maintenance and announcements

Application deploys follow [Automatic deploy on merge](#automatic-deploy-on-merge) and need no per-deploy approval;
QA sees a short API gap on each one. For every other change, the owner approves each reset or deployment and names the affected environment,
scope, window, retained evidence and recovery path. Notify QA through the agreed
channel before the window and again when the exact release is accepted; pause
submissions meanwhile. Preserve bug evidence and the selected release/journals.
No broad cleanup script, seed, local RLS/E2E harness or audit deletion targets
cloud. A reset requires a separately reviewed recreation/retention procedure,
not a database reset command. Smoke cleanup deletes only matched random Auth IDs;
its retained application/audit rows are intentional. Failed cleanup blocks a pass.
Do not promise data retention across an announced synthetic-environment reset.

## Reporting a defect

Include environment/web origin, release ID/source SHA, time with timezone, role,
locale, reproducible steps, expected/actual result, HTTP status/error code and
request/correlation ID when available. Include synthetic record/subsidiary IDs
and export format where relevant. Redact screenshots and logs: no passwords,
tokens, invitation/reset links, signed URLs, secret versions' values, real personal
data or raw provider errors. Report suspected cross-tenant exposure privately to
the owner immediately, stop that test and preserve minimal sanitized evidence.

## ci4-1 L10 acceptance (from 2026-11-04)

**Closed on 2026-11-07** on the final release `ci17-1` (source `d2a5f9b`). It covered functional
and operational acceptance. Numerical acceptance belonged to LP4-02 and consistent recovery
belongs to LP5-03. The full record is in git:
`git show 4224974f:infra/runbooks/11-qa-hosted.md`; receipts are private, under
`~/tonyai-evidence-backup/l10-ci4-1/` and `l10-ci17-1/`.

| Control | Result |
|---|---|
| Hosted checklist (lifecycle, roles, locks, audit, evidence, reports, TR/EN, mail, isolation) | 41 PASS, one not applicable |
| Two-tenant smoke and live binding | PASS on `rb1-1`, which serves `ci17-1`'s images |
| Storage probe, backup metadata | PASS on `ci4-1`. No restore is claimed |
| Log to alert chain | PASS: a failing `storage-verify` run, alert, operator's acknowledgement |
| Rollback drill | PASS, same image, run 42361513330. A cross-version rollback was not rehearsed |

Four `LP2 smoke` organisations with their subsidiaries, profiles and audit rows stay on QA from
the two smoke attempts, by design.

### Checking a release by hand

The same probes check any later release. The owner approves one package of them for a stated
window. Stop on any unexpected result, without an automatic retry, and keep secrets, tokens,
links and signed URLs out of every record. Bind each result to its UTC time, source SHA, release
ID and both digests.

1. Disable `QA deploy` and wait until no run is unfinished
   ([Owner Terraform releases](#automatic-deploy-on-merge)). While it is disabled,
   `gh workflow view "QA deploy"` cannot resolve the name: read the state with
   `gh workflow list --all` and the runs with `--workflow deploy-qa.yml --all`.
2. Write the inputs file and run the monitoring readback
   ([previous section](#live-release-inputs-and-monitoring-readback)). Read the inputs again
   before every probe, and stop if the release moved.
3. Pull the API image by digest once, because the probes never pull. Use a clean checkout of the
   release's source as the application source. Run the probes from a clean main checkout that has
   the Playwright dependency, at the helper SHA.
4. Run the probes:
   - **A, two-tenant smoke:** `hosted_smoke.py --helper-sha <sha> --application-source <checkout> --candidate <candidate.json> --inputs <inputs.json> --journal <receipts>/smoke.json --direct-secret-version "$QA_DIRECT_URL_SECRET_VERSION"`.
     Run `--verify-only` first. Wake the web with one `curl` of `/login` just before: a cold
     start took 26 s once, and Playwright's navigation limit is 30 s.
   - **C, Storage:** `hosted_storage_probe.py` with the same helper, source, candidate and
     inputs, and `--journal <receipts>/storage.json`. Its hidden prompts take the browser key and
     one approved synthetic account's UUID and fresh access token, held in memory only. The probe
     changes no account.
   - **Backup metadata:** `hosted_backup_evidence.py` with the same flags and `--receipt`. It
     needs a hidden `backups_read` Management token and records metadata only.

   A journal or receipt name works once, except that `--cleanup-only` reuses its journal. A repeat
   needs a new name and the owner's word.
5. If the readback fails, read a foundation plan that fixes it and apply it only on the owner's
   word. Then enable `QA deploy` again.

## G2 closure (2026-11-08)

G2 is met on hosted QA. Release at the time, `rot1-1`: `ci17-1`'s images (API `sha256:c3a2d20c…`, web
`sha256:3e2ee87b…`), source `d2a5f9b`, runtime secret version `b4ca2b9d…`. Planning (archived):
`close-g2-hosted-staging` (archived 2026-11-08). Receipts are private, under
`~/tonyai-evidence-backup/g2/receipts/`; hashes below are the first 16 hex characters of SHA-256.

| Drill | Outcome | Receipt |
|---|---|---|
| 2a foundation re-pin and recreation readback | `0 added, 2 changed, 0 destroyed`: `storage_verify` image and the recorded `join_grant` difference | `foundation-plan-2a.txt` `63b30c96f2471459`, `foundation-apply-2a.txt` `2ff98f84e8ac1946` |
| 2a job on the new image | Execution `m2lvjtx` `Succeeded`; every monitoring link PASS | `monitoring-2a-20261108T152845Z.txt` `5eed11adb394159d` |
| 2b new runtime identity and privileges | `tonyai_runtime` on both; privileges as intended | `rotation-identity-20261108T214207Z.txt` `4b6b20bc58e88fa5` |
| 2b deploy | `0 added, 2 changed, 0 destroyed`; readback PASS; readiness 200 | `application-plan-rot1-2.txt` `4fe6a6881326359b`, `rotation-deploy-20261108T214559Z.txt` `f4130a53295cf058` |
| 2b job on the new version | Execution `a0m5bsm` `Succeeded`; every monitoring link PASS | `foundation-plan-rot1.txt` `e01462dfd18a6a9e`, `rotation-foundation-apply-20261108T215247Z.txt` `6d21962f3bd348b4`, `monitoring-rot1-20261108T215854Z.txt` `5f51cf6de381239d` |
| 2b probe A on `rot1-1` | PASS: two-tenant login and exports, cleanup included | `smoke-20261108T215659Z.json` `20dde30a7f4d0677` |
| 2b old password | `FATAL: password authentication failed` through Supavisor; new version connects; old version disabled | `rotation-old-refused-20261108T215944Z.txt` `cbbc22b07c80e509` |
| 2c Sentry | CLI exit 0 from the live image. Owner's report: event, release and environment visible in the EU region, alert email received | `sentry-check-20261108T220910Z.txt` `3850a717aba017d5` |
| 2d dependency loss, local | Results in [runbook 06](06-operations.md#readiness-and-authenticated-synthetic-checks) | `dep-loss-20261108T222114Z/report.txt` `23e78459a8837680`, `sink.txt` `cd9947becb500746` |

**Not claimed.** A consistent DB+Storage restore (LP5-03), ACA ingress during an outage, and
how ACA restarts a failed boot. Backups were not restored; RPO and RTO are targets until LP5-03 measures them.

### Rotating the runtime credential on hosted QA

Runbook 05's order, with these hosted specifics. Run from a clean checkout at the live source.

1. `gh workflow disable "QA deploy" -R tonyaiukco/TonyAI-mono-repo`, then wait until no `QA deploy`
   or `QA rollback` run is running or queued ("Owner Terraform releases", above).
2. Write a manifest with `qa_autodeploy.py inputs` and give it a new `release_id`. Build the new
   URL from the selected version's URL, changing only the password.
3. `release_secrets.py store`, select the returned version in the manifest, then
   `release_secrets.py verify`. Nothing live has changed yet.
4. `terraform_run.py application plan`: only the secret version, revision suffix and `release` tag
   may differ, plus the cosmetic `transport` casing and startup-probe order that auto-deploy's PATCHes
   leave behind. Do this before the password changes.
5. Change the password (runbook 05 step 5). Run the identity and privilege evidence in the exact
   API image, because Prisma on macOS refuses the Supabase pooler certificate and the URL's
   `sslcert` already names the image's path. Mount `infra/scripts/runtime-identity.mjs`,
   `packages/db/scripts/runtime-role.mjs` and `packages/db/prisma/migrations` read-only at the same
   paths under `/app`, and pass `DATABASE_URL` with `-e` by name only.
6. `bash infra/scripts/deploy-apps.sh --backend <file> --inputs <manifest> --candidate <candidate.json>`. The API drains first.
7. Copy the last foundation input, changing only `config.monitoring.database_secret_version`.
   Plan and apply it before the job's next 02:00 UTC run, or that run fails and fires the alert.
   Start one execution, then run `monitoring_readback.py --hours 26`.
8. Run probe A.
9. Try the old password once through Supavisor, reading it from its vault version so that a typo
   cannot pass as a refusal. Confirm that nothing references the old version, disable it, then
   `gh workflow enable "QA deploy" -R tonyaiukco/TonyAI-mono-repo`.

### Single entry over overlapping periods: the pre-pilot read

Migration `20261128200000_single_entry_overlapping_periods` makes single entry
(INC-2.6 §4.2) treat overlapping periods as one, but it judges a record only when
it is entered or its identity moves — never on a status step — so a pair stored
before it (a company user's month and a central reporter's quarter or year of the
same company and category) can still be submitted and approved, and an approved
pair counts twice. Read hosted QA once, after the deploy that carries the
migration and before the pilot's acceptance. Read-only, no switches:

```bash
az containerapp exec -g tonyai-qatmp-apps -n tonyaiqt-staging-api --command "node /app/apps/api/dist/central-reporting/single-entry-overlaps.cli.js"
```

From a shell with no TTY, wrap it as for any `containerapp exec`
(`script -q /dev/null … < /dev/null`). The answer is JSON. `"pairs": 0` (exit 0)
is the acceptance evidence: record the count, the revision and the time. Each pair
it names (exit 2) is settled with the owner through the record lifecycle, never in
the database, on the record of whichever of the two parties should not have entered
the period. The read counts every status but `voided`, so a returned record still
counts until it changes:

- a draft or a returned record: its author corrects its period or deletes it;
- a submitted or under-review record: its decider returns it (a submitted one its
  author may recall instead), then its author corrects or deletes it as above;
- an approved record: a masterkey voids it with a reason;
- a locked record (its period closed): a masterkey unlocks the period (the
  record goes back to approved), voids it with a reason, and locks the period
  again. A locked record cannot be voided as it stands.

**A record that belongs to a fuel batch** (`activity_records.fuel_batch_id` set)
is acted on through its batch: editing, deleting, submitting, recalling or
deciding the record alone is refused (`409 record_in_batch`). Find the batch
(`GET /api/v1/activity-records/:id` names it), then:

- the batch open (draft or returned) or brought back to it (its decider returns
  it; a submitted one its author may recall): on a tanker batch its author may
  move the declared year or month off the overlap (`PATCH
  /fuel-batches/:id/declarations`; its records are rebuilt); otherwise its
  author, or a masterkey, withdraws the batch with a reason. A withdrawal takes
  **every** record of the batch, not only the overlapping one, so settle the
  batch's other records with the owner first; rows that should stay are entered
  again afterwards;
- the batch approved: a masterkey voids the overlapping record with a reason
  (a void is not refused for a batched record), unlocking its period first if
  it is locked, as above.

Then run the read again, until it answers 0.

### Switching the evidence assistant off on hosted QA

Runbook 03 §3.7 is the whole procedure; QA has no specifics beyond it. The assistant
is off by default from the phase3 deploy on, with no release (it was on by default
before). Switch it on, or off again after a release switched it on, only through a
release that names the `"evidence_assistant"` block — never by editing the container
app by hand: `inputs`
carries a hand-set pair into the next exported manifest as if it had been released (a
flip nobody released), and a single hand-set setting makes every export refuse
("incomplete") until it is removed.
Approval never waits for the assistant (INC-2.9 §5), so switching it off changes no
reviewer's work beyond checking the invoice by eye.

### Enabling self-service registration on hosted QA

Runbook 03 §3.6, with these hosted specifics. Registration on QA runs over the
**placeholder** KVKK notice, so its manifest says `allow_placeholder_consent: true`;
QA is `staging`, the only environment where that is accepted.

1. `gh workflow disable "QA deploy" -R tonyaiukco/TonyAI-mono-repo`, then wait until no
   `QA deploy` or `QA rollback` run is running or queued ("Owner Terraform releases",
   above: the check prints nothing). A deploy still running would write its older
   template back over this release and remove the registration settings.
2. Only then write a manifest with `qa_autodeploy.py inputs` (above). `release_secrets.py store
   --inputs <that manifest> --name registration-code`; type the code at the hidden
   prompt. Note the version identifier's last segment.
3. Foundation: copy the last applied foundation input — never the stale file in
   `hosted-qa-preflight` — and set only `config.registration_secret_ready=true`. Plan,
   read (one role assignment added, plus the known cosmetic `join_grant`
   difference), apply.
4. In the manifest set a new `release_id` and add the `registration` block.
   `release_secrets.py verify`, then `terraform_run.py application plan`: the API gains
   the `registration-code` reference and two settings; besides the revision suffix
   and `release` tag, only the cosmetic `transport` casing and startup-probe order
   that auto-deploy's PATCHes leave behind may differ.
5. `bash infra/scripts/deploy-apps.sh --backend <file> --inputs <manifest> --candidate <candidate.json>`, then
   `--verify-only` once the outgoing revision has gone.
6. `curl -s https://api.qa.tonyai.io/api/v1/auth/registration` answers 200 with
   `"consentIsPlaceholder":true`. `gh workflow enable "QA deploy" -R tonyaiukco/TonyAI-mono-repo`.
7. Register one company at `https://qa.tonyai.io/register` with an address the owner
   reads; a wrong code is refused on the page, the right one leads to the email, the
   link, a password and a first sign-in as `super_admin` of a new organisation whose
   one subsidiary bears the company's name (an organisation registered before
   `uat2-standalone-default-subsidiary` deployed has none).
   Record the release id and the secret's version identifier — never the code.

**Backing out.** The manifest that was live before cannot be applied again as it
is: its API revision still exists, inactive, and the deploy refuses an intended
revision that exists but is inactive. Copy that manifest — the one exported in
step 2, without the `registration` block — give it a **fresh `release_id`**, then
`release_secrets.py verify`, plan, `deploy-apps.sh` and `--verify-only`, with
`QA deploy` disabled and the check above printing nothing. Registration is then off
again; the secret and its grant may stay.

The Storage verification job is untouched: this release changes no image and no
database or backend secret version.

### Switching ancestor review routing on hosted QA

The switch is **on** on QA (`REVIEW_ANCESTOR_ROUTING=true`, by the owner's release of 2026-12-09).
Automatic deploys keep it. Turning it off, or on in a recreated environment, is an owner release.

Deploy the receiver-aware API and web with the optional release field `review_ancestor_routing` omitted or false. Verify the selected membership's queue, badge and decision on a pending owner assignment. After both images pass QA, the owner can assign a fresh release ID and set the field to true in the hosted release binding and use the normal reviewed application plan, apply and readback procedure. The API revision receives `REVIEW_ANCESTOR_ROUTING=true`. Verify one fresh descendant submission, its receiver's queue and its owner's unchanged totals. Applying a fresh release ID with the field set to false stops new ancestor assignments. Keep both images receiver-aware for every rollback after activation, including after turning the switch off. Existing assignments remain immutable.

### Enabling a release capability on hosted QA

A release that writes a new kind of data is deployed with its capability off. The names are a closed
list in `infra/scripts/release_capabilities.py`; the API refuses to start on any other.

1. Deploy the release and read it back with the capability off.
2. In a new shell at the root of a clean checkout of `main` with full history, log in and set the
   variables as in [live release inputs](#live-release-inputs-and-monitoring-readback). You also need the
   application root's backend file. Terraform 1.13.3 must be installed.
3. Disable `QA deploy`, wait until no run of either workflow is unfinished, and only then download the
   served release's candidate and export the manifest, as in
   [owner Terraform releases](#automatic-deploy-on-merge): a deploy that is still running
   would write the older settings back.
4. With the owner's go-ahead, copy the export to a new file. Change only `release.release_id`, to a fresh
   one, and `release.enabled_capabilities`, to a list that holds the name. Then:

   ```bash
   python3 infra/scripts/release_secrets.py verify --inputs <manifest>
   python3 infra/scripts/terraform_run.py application plan --backend <file> --inputs <manifest>
   bash infra/scripts/deploy-apps.sh --backend <file> --inputs <manifest> --candidate <candidate.json>
   bash infra/scripts/deploy-apps.sh --backend <file> --inputs <manifest> --verify-only
   ```

   The plan changes `ENABLED_CAPABILITIES`, the revision suffix and the `release` tag, beside the known
   cosmetic differences. The API's start log prints `enabled_capabilities`. For `natural_gas_v31`, follow
   [runbook 18](18-gas-recalculation.md) around this step.
5. Enable `QA deploy` again; for `natural_gas_v31`, only when runbook 18 step 8 is done. Automatic deploys keep the value, and the input export carries it. A
   manifest exported before this step would drop it, so the manual deploy refuses such a release unless
   `--ack-disable-capability` is given.

While a capability is live or asked for, every deploy checks that the release can read what it writes,
by its marker under `infra/config/release-capabilities/`: the automatic deploy before it migrates, the
rollback tool, and `deploy-apps.sh`. The last one needs `--candidate` for that, the build record that ties
the images to the source SHA. `--ack-disable-capability` allows a live capability to go off and nothing
else. Enabling one also needs a release that reads it already live. Leaving the field out again stops new
writes; it does not change data already written. From then on the live setting no longer names that data,
so deploy no release without the marker: the remedy is a fix forward. `deploy-apps.sh` refuses one while
the served release has the marker. `--ack-older-reader` lifts that, and is right only where the capability
was never on, as for a rollback before it is first enabled.

### Incident: the wrong password stored at step 5

**What happened.** On 2026-11-08 our instructions put the password on the clipboard and also gave
`\password tonyai_runtime` as a command to copy. Copying it replaced the clipboard, so the command's
text was pasted at both hidden prompts and stored. The first identity check failed, as it should.

**Effect.** The BYPASSRLS runtime role held that guessable text for about 10 minutes, ending about
21:41 UTC. The API lost new connections and was unavailable from about 21:38 until the deploy,
with QA idle. The owner read Supabase's logs for the window and reported nothing wrong.

**Recovery, with no paste.** As the owner, compare the verifier in `pg_authid.rolpassword` with the
selected password offline. Send `ALTER ROLE tonyai_runtime PASSWORD '<client-side SCRAM verifier>'`
over stdin, which is the same statement `\password` sends. Compare again and require a match, then
run one identity check. Reselect no old manifest.
