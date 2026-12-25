# 17 — Deploy Production (GitHub Actions)

An ordinary release reaches `app.tonyai.io` through the workflow **Deploy
Production** (`.github/workflows/deploy-production.yml`,
`infra/scripts/production_deploy.py`; [D-20261225-01](../../docs/decisions/log/2026-12.md#d-20261225-01)).
It is started by hand and waits for an approval by `tonyaiukco` or `dnzbekts`
([D-20261225-02](../../docs/decisions/log/2026-12.md#d-20261225-02)). A merge to `main`
deploys QA only.

It changes three things: the database schema (pending migrations), the API image
and the web image. It never copies QA data, seeds, or touches Auth, DNS, secrets
or app settings; production's users, files and records stay as they are.

**Configuration changes have no supported path yet.** The terminal tool
([runbook 14](14-production-release.md#later-production-releases)) accepts only a new
release ID, source and image digests, and refuses any other production change. If a
release needs a new setting on production, do not approve it: the tool has to learn
that change first ([open question](../../docs/plan/open-questions/2026-12-16-lp2-04-production-foundation.md)).

## Release to production

1. Merge to `main` and wait until **QA deploy** is green. Test on `qa.tonyai.io`.
2. GitHub → **Actions** → **Deploy Production** → **Run workflow**, branch `main`.
   Leave the field empty for the release QA serves now, or paste the **run ID** of
   the QA deploy you tested (the number in that run's URL, not `#216`).
3. Open the run and read the summary of **prepare**: the release, the pull requests
   production would receive, the database migrations, any configuration change, and
   deploy tooling on `main` that is newer than the release (it runs in this deploy).
   If it lists migrations, check in Supabase that today's production backup exists.
4. **Review deployments** → `production` → **Approve and deploy**. To stop, reject.
5. Wait for **deploy** to turn green. The API is unavailable for a few minutes
   while its one process is replaced (about four on QA), so choose a quiet moment.

Reject a run you will not approve. A waiting run holds the queue for up to 30 days: a
second run waits behind it, and a third cancels the second.

Do not cancel a run once **migrate** or **rollout** has started. Merging to `main`
while a run waits or works does not change what it deploys. After the approval every
step refuses a release other than the one described.

## What the run checks

| Step | Stops when |
| --- | --- |
| prepare (no cloud access) | `production` has no reviewer or admits another branch; the QA deploy did not succeed on `main`; its release differs from its commit; it is older than production; or, with the field empty, the last QA deploy is still running, failed, was repeated without deploying or was followed by a rollback |
| Auth policy (before the Azure login) | the policy recorded in `PRODUCTION_AUTH_POLICY_DIGEST` is not this release's |
| Compare with live production | the live apps serve unrelated commits, use another Supabase project or are restricted by address; the release is older than what either live app serves; or the summary started from a release newer than the live one, so changes were left out |
| Images | the imported API digest is not the one QA served; the browser key is wrong; the web bundle contains QA's settings |
| Migrations | a bucket differs from its contract; the ledger is not a prefix of the release's; the database lacks a migration the approval summary did not list (nothing is applied); the owner privilege check fails |
| Rollout | the public smoke fails: `/api/v1/health`, `/api/v1/health/ready`, the closed synthetic route and `/login` |

The revision suffix is `p<run number>-<attempt>`. Each successful run publishes its
record as the artifact `production-release-<number>-<attempt>` (90 days).

## When a run fails

- **Before migrate:** production is unchanged. Fix the cause and start again.
- **In migrate:** the apps still serve the previous release. Applied migrations stay.
  An ordinary (expand-only) migration is compatible with it. A forward-only one is
  not: the previous release may fail on the new schema, so fix and run again at once.
- **In rollout:** the previous images are restored automatically and the message says
  `rolled back`. If it says `ROLLBACK INCOMPLETE`, one app is still on the new image:
  run the workflow again. If it says the smoke still fails after the rollback, look at
  shared services such as Supabase. A release is not restored when it crosses a migration marked
  `-- tonyai:forward-only`: production is down until a fixed
  release is deployed. The approval summary marks such a migration. The next run accepts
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
  the containment steps in [runbook 16](16-production-qualification.md).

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
- **Auth policy changed in a release:** the run stops at the Auth policy step. Do
  **not** run `supabase_setup.py --reconcile-auth-only` against production: it knows
  only the generated Azure address and would take `app.tonyai.io` out of the sign-in
  and reset links. The tool needs the public host first; then apply, verify and update
  `PRODUCTION_AUTH_POLICY_DIGEST`.
- **A configuration change is listed in the summary:** approve only if production does
  not need it (for example a QA-only setting). See the note at the top of this runbook.
- **Ruleset, reviewers or environment changed:** run `check-github` again.
