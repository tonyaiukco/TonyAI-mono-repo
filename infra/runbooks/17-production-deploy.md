# 17 — Deploy Production (GitHub Actions)

An ordinary release reaches `app.tonyai.io` through the workflow **Deploy
Production** (`.github/workflows/deploy-production.yml`,
`infra/scripts/production_deploy.py`; [D-20261225-01](../../docs/decisions/log/2026-12.md#d-20261225-01)).
It is started by hand and waits for an approval by `tonyaiukco` or `dnzbekts`
([D-20261225-02](../../docs/decisions/log/2026-12.md#d-20261225-02)). A merge to `main`
deploys QA only.

It changes four things: the database schema (pending migrations), the API image, the
web image, and the settings of the two apps. The settings come from the reviewed record
`infra/config/production-settings.json` on `main` ([Change a setting](#change-a-setting),
[D-20261225-04](../../docs/decisions/log/2026-12.md#d-20261225-04)). It never copies QA
data, seeds, or touches Auth, DNS or a secret's value; production's users, files and
records stay as they are.

## Release to production

1. Merge to `main` and wait until **QA deploy** is green. Test on `qa.tonyai.io`.
2. GitHub → **Actions** → **Deploy Production** → **Run workflow**, branch `main`.
   Leave the field empty for the release QA serves now, or paste the **run ID** of
   the QA deploy you tested (the number in that run's URL, not `#216`).
3. Open the run and read the summary of **prepare**: the release, the pull requests
   production would receive, the database migrations, **every setting that would change**
   with its old and new value, and deploy tooling on `main` that is newer than the
   release (it runs in this deploy).
   If it lists migrations, check in Supabase that today's production backup exists.
4. **Review deployments** → `production` → **Approve and deploy**. To stop, reject.
5. Wait for **deploy** to turn green. The API is unavailable for a few minutes
   while its one process is replaced (about four on QA), so choose a quiet moment.

Reject a run you will not approve. A waiting run holds the queue for up to 30 days: a
second run waits behind it, and a third cancels the second.

Do not cancel a run once **migrate** or **rollout** has started. Do not change the two
apps in the portal while a run works: the rollout replaces what it read at its start. Merging to `main`
while a run waits or works does not change what it deploys. After the approval every
step refuses a release other than the one described.

The images come from the QA release you chose. The settings come from `main` as it was
when the run started. A setting can therefore reach production before the code that
reads it, or after: keep a new setting optional in the code until both are live.

## Change a setting

`infra/config/production-settings.json` is the only place. Do not change the two apps in
the Azure portal or with `az`: the next run stops on it.

1. Change the value in a pull request. CI refuses an unknown name, a value outside its
   limits and anything that is not an exact secret version. Never put a secret in it.
2. After the merge, wait for **QA deploy** and start **Deploy Production** as above.
   With no newer release, the run applies the setting to the release production already
   serves; the API is still unavailable for a few minutes.
3. Read the **Settings** list in the summary. It must contain your change and nothing
   else. A red box means the storage cleanup would be released, which deletes files. If an
   earlier deploy failed, the summary also compares with what that one may have left behind.
4. Approve. A failed rollout restores the previous images **and** the previous settings. It
   does not bring back a file the released cleanup already deleted.

| Field | What it sets |
| --- | --- |
| `web_replicas` | how many copies of the web app run: `min` 0–2, `max` 1–2. `min` 0 lets it sleep, and the first visitor waits for it to start |
| `storage_cleanup_hold` | `true` holds every deletion of stored files |
| `storage_sweep_interval_seconds` | how often the API looks for files to clean up |
| `runtime_limits` | the API's optional limits (names and ranges in `infra/scripts/runtime_limits.py`); `SHUTDOWN_GRACE_MS` at most 300000, so that a failed deploy has time to restore |
| `mail` | mail server, sender and the version of its password |
| `review_ancestor_routing` | optional switch: reviews go to the next company up; leave out for the default |
| `evidence_assistant` | optional block for the evidence assistant (`infra/scripts/evidence_assistant_settings.py`); leave out to keep it off |
| `enabled_capabilities` | optional list of release capabilities to switch on (`infra/scripts/release_capabilities.py`); leave out for none. Enable one only once the release that knows it is live: `check` refuses a run whose release, or the one it would restore, has no marker for it |
| `database_secret_version`, `backend_secret_version` | exact Key Vault versions |

**Not in the record.** A run leaves these as they are and does not compare them: the
ingress (public hosts, certificates, traffic and CORS rules), health probes and the web
app's scaling rule. It stops on an address rule, and on anything these apps never had: an
extra or init container, a volume, a start command, a service binding, Dapr, another
registry, identity or revision mode.
The apps' size and the API's single copy are fixed in `infra/scripts/production_settings.py`:
a run checks and applies them, and a pull request changes them. Registration, monitoring,
the vault and the registry belong to the foundation. When a release changes such a file, the
summary warns; reject the run if production needs that change, because no run applies it.

A **new** setting needs code first: `production_settings.py` writes it, and a test keeps
its names equal to the Terraform module QA uses.

### The storage cleanup hold

`storage_cleanup_hold` is **still on** in production. While it is on, no file is removed from
Storage: the eleven deletions that were due when QA's data was copied are waiting, and every later
deletion joins them. Releasing the hold deletes those files for good, so it is the owner's
decision. Before it:

1. List what is waiting, read-only, in production's Supabase SQL editor:

   ```sql
   SELECT kind, bucket, object_path, reason, organisation_id, attempts, created_at
   FROM storage_intents ORDER BY created_at;
   ```

   Review every `delete` row. Review every `upload` row older than 15 minutes too: the first
   sweep abandons such an upload and removes its file, so more than the eleven files can go.
2. In the API container run `node dist/storage/reconcile.cli.js --verify --allow-remote` for missing or
   changed files. Its orphan list does **not** contain the waiting deletions, only their number,
   so an empty list does not mean that nothing will be deleted. Do not use `--sweep`, `--apply`
   or `--forget-uploads` here.
3. Set the field to `false` as above. The summary shows a red box, which is expected this once.

### Rotate a secret

The record names an exact version, so a new version in the vault changes nothing until a
run applies it. The order for each secret is in
[runbook 05](05-rotation.md#rotate-a-production-secret).

### Give the API a new secret

The API's identity may read only the secrets it was granted by name. A new version of an
existing secret needs no grant. For a new name, first add it to the code as above, then
store it in the vault and grant it before the run (owner):

```bash
(
set -eu
NAME=new-secret-name
GROUP="/subscriptions/cb7efc2f-37a7-4672-b62c-93c207bcd33d/resourceGroups/tonyai-prod-apps/providers"
API=$(az identity show --ids "$GROUP/Microsoft.ManagedIdentity/userAssignedIdentities/tonyaiprod-production-api" --query principalId -o tsv)
az role assignment create --assignee-object-id "$API" --assignee-principal-type ServicePrincipal \
  --role 'Key Vault Secrets User' --scope "$GROUP/Microsoft.KeyVault/vaults/tonyaiprodkv01/secrets/$NAME" --output none
)
```

Without the grant the new API revision does not start and the run restores the old one.

### Compare production with the record

Read-only, from a checkout of `main`, signed in to `az` and `gh`:

```bash
(
set -eu
value() { gh variable get "$1" --env production; }
export AZURE_SUBSCRIPTION_ID=$(value AZURE_SUBSCRIPTION_ID) AZURE_TENANT_ID=$(value AZURE_TENANT_ID)
export ACA_DEFAULT_DOMAIN=$(value PRODUCTION_ACA_DEFAULT_DOMAIN) ACR_NAME=$(value PRODUCTION_ACR_NAME)
export VAULT_NAME=$(value PRODUCTION_VAULT_NAME) SUPABASE_PROJECT_REF=$(value PRODUCTION_SUPABASE_PROJECT_REF)
python3 infra/scripts/production_deploy.py settings
)
```

It names what differs and never prints a value. A merged change that no run has applied
yet shows up as a difference.

## What the run checks

| Step | Stops when |
| --- | --- |
| prepare (no cloud access) | `production` has no reviewer or admits another branch; the QA deploy did not succeed on `main`; its release differs from its commit; it is older than production; or, with the field empty, the last QA deploy is still running, failed, was repeated without deploying or was followed by a rollback |
| Auth policy (before the Azure login) | the policy recorded in `PRODUCTION_AUTH_POLICY_DIGEST` is not this release's |
| Compare with live production | the live apps serve unrelated commits, use another Supabase project or are restricted by address; the release is older than what either live app serves; or the summary started from a release newer than the live one, so changes were left out |
| Settings | the live settings of an app are none of those the summary compared with: the last successful deploy's, an unfinished later one's, or the ones this run applies. Checked again just before the rollout, on the very reading the rollout replaces. If an unfinished deploy's settings could not be read for the summary, they are not accepted: start a new run. The message names the settings, not their values |
| Images | the imported API digest is not the one QA served; the browser key is wrong; the web bundle contains QA's settings |
| Migrations | a bucket differs from its contract; the ledger is not a prefix of the release's; the database lacks a migration the approval summary did not list (nothing is applied); the owner privilege check fails |
| Rollout | the public smoke fails: `/api/v1/health`, `/api/v1/health/ready`, the closed synthetic route and `/login` |

The revision suffix is `p<run number>-<attempt>`. Each successful run publishes its
record as the artifact `production-release-<number>-<attempt>` (90 days).

## Change the Auth policy

Sign-in rules live in `infra/scripts/auth_settings.py`. QA gets them first. For production
the owner applies them from a private terminal, in the checkout of the release that will be
deployed:

1. In `.infra-local/production/supabase.json` set `"public_web_host": "app.tonyai.io"`.
   Without it, or with another host, the command stops before it asks for the token: the
   policy would otherwise take `app.tonyai.io` out of the sign-in and reset links.
   Then copy `.infra-local/production/foundation.json` to `foundation-auth.json` beside it and
   set `"public_hosts": {"web": "app.tonyai.io", "api": "api.tonyai.io", "certificates": true}`
   in the copy. Leave the original alone: the first setup of
   [runbook 13](13-production-supabase.md) accepts only an empty foundation, and this command
   only an open one.
2. Restore the production session as in runbook 13 step 2, then run:

   ```bash
   python3 infra/scripts/supabase_setup.py --reconcile-auth-only --billing-approved \
     --config .infra-local/production/supabase.json \
     --foundation .infra-local/production/foundation-auth.json \
     --journal .infra-local/production/supabase-journal.json
   ```

3. It lists the **names** of the settings that differ and waits. Type `yes` only if the list
   is what the release changes. Anything else stops with production unchanged. Without a
   difference it writes nothing and asks nothing.
4. Set the printed digest as `PRODUCTION_AUTH_POLICY_DIGEST` in the environment
   `production`, sign in once on `app.tonyai.io`, and start the deploy.

The new policy applies at once, before the new release serves. The first use is attended.

## When a run fails

- **Before migrate:** production is unchanged. Fix the cause and start again.
- **In migrate:** the apps still serve the previous release. Applied migrations stay.
  An ordinary (expand-only) migration is compatible with it. A forward-only one is
  not: the previous release may fail on the new schema, so fix and run again at once.
  P3009 means that a migration failed earlier: [recover it](03-deploy.md#recover-a-failed-migration) first.
- **Production's live settings differ from every version the summary compared with:** someone
  changed an app outside this workflow, and this run did not change the apps. If the
  **rollout** step says so, the migrations are already applied: after a forward-only one,
  settle it at once, because the old release may fail on the new schema. Find out who and why. To keep the
  live value, put it into the record in a pull request; to drop it, set the named setting back
  in the Azure portal to the record's value and check with the command
  [above](#compare-production-with-the-record). Then start a new run. The very first run with
  the record accepts only settings equal to it, so no change to the record may be merged
  before that run is green.
- **In rollout:** the previous images and settings are restored automatically and the message
  says `rolled back`. If it says `ROLLBACK INCOMPLETE`, one app is still on the new release:
  run the workflow again. If it says the smoke still fails after the rollback, look at
  shared services such as Supabase. A release is not restored when it crosses a migration marked
  `-- tonyai:forward-only`: production is down until a fixed
  release is deployed, and the new settings stay too. The approval summary marks such a migration. The next run accepts
  the half-updated pair and repairs it forward.
- **The database lacks a migration the approval did not list:** nothing was applied and
  the apps are unchanged. The database is behind the release the apps already serve, for
  example after a restore from a backup. Do not run again, the answer stays the same;
  find out how the database fell behind and settle its state first.
- **The summary left changes out:** production was changed outside this workflow and is
  older than the last recorded release. Find out why before anything else; a new run
  gives the same answer until production and the record agree.
- **After a green run:** there is no on-demand rollback. Revert on `main`, let QA
  deploy it, and run Deploy Production again. To contain an incident meanwhile, follow
  the containment steps in [runbook 16](16-production-qualification.md#contain-an-incident).

Re-running a failed run needs a new approval.

## One-time setup (owner)

Do the steps in this order. GitHub creates a missing environment **without**
protection the first time a workflow names it, so `production` must exist before
the Azure identity trusts it. `prepare` checks this on every run.

1. **GitHub environment.** Settings → Environments → **New environment** →
   `production`. Add `tonyaiukco` and `dnzbekts` as **required reviewers**; one of
   them is enough. The script's `APPROVERS` names the same accounts, so change both together. Deployment branches:
   **Selected branches**, exactly `main`. Clear **Allow administrators to bypass
   configured protection rules**. Leave
   **Prevent self-review** off: either account may approve a run it started. Then, signed in to `gh` as an admin:

   ```bash
   python3 infra/scripts/production_deploy.py check-github
   ```

2. **Azure identity.** It is separate from QA's, and QA's identity gets nothing in
   production. The grants are made here and not in Terraform, whose production policy
   requires an empty `deployer_object_id`.

   ```bash
   (
   set -eu
   SUB=cb7efc2f-37a7-4672-b62c-93c207bcd33d
   ACR=tonyaiprodacr01
   VAULT=tonyaiprodkv01
   GROUP="/subscriptions/$SUB/resourceGroups/tonyai-prod-apps/providers"
   QA_ACR="/subscriptions/$SUB/resourceGroups/tonyai-qatmp-apps/providers/Microsoft.ContainerRegistry/registries/tonyaiacr"
   APP_ID=$(az ad app create --display-name tonyai-production-github-deploy --query appId -o tsv)
   SP_ID=$(az ad sp show --id "$APP_ID" --query id -o tsv 2>/dev/null || az ad sp create --id "$APP_ID" --query id -o tsv)
   az ad app federated-credential show --id "$APP_ID" --federated-credential-id github-production --output none 2>/dev/null ||
     az ad app federated-credential create --id "$APP_ID" --output none --parameters '{"name":"github-production","issuer":"https://token.actions.githubusercontent.com","subject":"repo:tonyaiukco/TonyAI-mono-repo:environment:production","audiences":["api://AzureADTokenExchange"]}'
   grant() {
     az role assignment create --subscription "$SUB" --assignee-object-id "$SP_ID" \
       --assignee-principal-type ServicePrincipal --role "$1" --scope "$2" --output none
   }
   for app in api web; do
     grant 'Container Apps Contributor' "$GROUP/Microsoft.App/containerApps/tonyaiprod-production-$app"
     grant 'Managed Identity Operator' "$GROUP/Microsoft.ManagedIdentity/userAssignedIdentities/tonyaiprod-production-$app"
   done
   grant Reader "$GROUP/Microsoft.App/managedEnvironments/tonyaiprod-production-env"
   grant "tonyaiprod-production-environment-join-$ACR" "$GROUP/Microsoft.App/managedEnvironments/tonyaiprod-production-env"
   grant AcrPush "$GROUP/Microsoft.ContainerRegistry/registries/$ACR"
   grant 'Container Registry Data Importer and Data Reader' "$GROUP/Microsoft.ContainerRegistry/registries/$ACR"
   grant 'Key Vault Secrets User' "$GROUP/Microsoft.KeyVault/vaults/$VAULT/secrets/direct-url"
   grant AcrPull "$QA_ACR"
   grant Reader "$QA_ACR"
   echo "AZURE_CLIENT_ID=$APP_ID"
   )
   ```

   **What this identity can do.** Treat an approved run as full access to production's
   data. It reads the owner database URL used for migrations. `Container Apps
   Contributor` lets it change or delete the two apps, and an image it deploys runs with
   the API's own identity, which reads the API's secrets (database, Supabase backend key,
   mail). It can push to production's registry. It cannot change QA, grant access or
   read the vault's other secrets itself. The protection is the approval and what
   reaches `main`: read the tooling list in the summary before approving.

3. **GitHub variables** on the environment `production` (not secrets: they are public
   identifiers, and run logs are public). Repository collaborators may be able to edit
   them, so `PRODUCTION_AUTH_POLICY_DIGEST` is a reminder, not proof:

   | Variable | Value |
   | --- | --- |
   | `AZURE_CLIENT_ID` | printed by step 2 |
   | `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | as in the environment `qa` |
   | `PRODUCTION_ACA_DEFAULT_DOMAIN` | the Container Apps environment's default domain |
   | `PRODUCTION_ACR_NAME`, `PRODUCTION_VAULT_NAME` | `tonyaiprodacr01`, `tonyaiprodkv01` |
   | `PRODUCTION_SUPABASE_PROJECT_REF` | production's project reference |
   | `PRODUCTION_SUPABASE_PUBLIC_KEY` | production's browser key, never `service_role` |
   | `PRODUCTION_DIRECT_URL_SECRET_VERSION` | the exact Key Vault version of `direct-url` |
   | `PRODUCTION_AUTH_POLICY_DIGEST` | the digest of the Auth policy verified on production |

4. **First run.** Leave the field empty and watch every step. If production already
   serves QA's release, the run redeploys the same commit: a full proof with no change
   for users beyond the short API gap. Proven only live: the registry import with
   AcrPull and Reader on QA's registry, the PATCH with this identity, and `az acr login`.

## Keep current

- **`direct-url` rotated:** update `PRODUCTION_DIRECT_URL_SECRET_VERSION`.
- **Auth policy changed in a release:** the run stops at the Auth policy step until the
  [Auth policy](#change-the-auth-policy) is applied.
- **The summary warns about configuration the record does not cover:** approve only if
  production does not need it (for example a QA-only file). See
  [Change a setting](#change-a-setting).
- **Ruleset, reviewers or environment changed:** run `check-github` again.
