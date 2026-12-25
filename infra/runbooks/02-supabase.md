# 2. Supabase Cloud setup (North EU — Stockholm)

> **QA's environment.** These are the procedures that built hosted QA (Supabase Cloud in
> Stockholm, Azure Container Apps in Sweden Central, groups `tonyai-qatmp-*`, prefix
> `tonyaiqt`, environment `staging`). They stay for operating it and for building such an
> environment again. QA's ordinary releases deploy themselves
> ([runbook 11](11-qa-hosted.md#automatic-deploy-on-merge)); production has its own runbooks,
> 12 to 17. Each live operation needs the owner's approval. The route and the labels L1 to
> L10 are explained in the [hosted roadmap](../../docs/plan/hosted-roadmap.md).

First restore the owner session. Complete `supabase.json` with organization ID
**and slug**, a unique staging/recreation name, the foundation vault and exact
`WEB_ORIGIN`. Obtain a scoped Supabase management token in the owner's secure
session; never save it in the repository or Terraform/GitHub inputs. Billing is
organization-level; selecting a `plan` on project creation is deprecated/ignored.
The owner approves budget and the Pro plan separately. The helper requests the exact
`eu-north-1` region (North EU — Stockholm), not a broad
smart-region group.

```bash
python3 infra/scripts/supabase_setup.py --config .infra-local/staging/supabase.json --journal .infra-local/staging/supabase-journal.json --foundation .infra-local/staging/foundation.json --billing-approved
```

Enter the token at the hidden prompt. The helper:

1. Generates a DB bootstrap password and transfers it directly to owner-only
   Key Vault `bootstrap-db-password` before project creation.
2. Saves nonsecret creation intent before POST. On retry, a unique project with
   matching name, organization and region (`eu-north-1`) is recovered. Existing
   unrecorded projects, duplicate matches and unknown outcomes stop safely.
3. Waits for `ACTIVE_HEALTHY` by returning a resumable message; rerun the **same**
   command/journal after provisioning finishes. It does not create a second project.
4. Reads existing keys into memory, preferring `sb_publishable_` / `sb_secret_`.
   Legacy anon/service-role JWTs are a fallback only when that modern key type is
   absent. Ambiguous inventories stop for owner reconciliation; no keys are created.
   Both keys must pass live probes against this exact project before any transfer.
   Only the backend key enters Key Vault. Pooler host comes from the Management API.
   Its literal `[YOUR-PASSWORD]` marker is normalized only for host discovery;
   the stored owner URL uses the bootstrap password read privately from Key Vault.
5. Stores only owner `direct-url` (session 5432, `postgres.<ref>`), with
   region/project binding (`eu-north-1`), `/postgres`, strict CA verification and an allowlist
   of query parameters. It never writes an owner credential to `database-url`.
   The journal checkpoints `direct_url_version` before disabling the bootstrap
   password version. On interruption it reuses that exact owner URL and repeats
   the disable without reading the disabled password or making replacement URLs.
   This disables a vault copy, not the owner's database password. Runtime login
   setup and independent rotation are in runbook 05.
6. Reconciles all four private buckets (`evidence`: 10 MiB, `import-sources`: 32 MiB,
   CSV, XLSX and XLS, `report-artifacts`: 20 MiB, PDF only, `company-logos`: 1 MiB,
   PNG and JPEG), limits/MIME types and readback. An existing bucket is updated
   in place, so a rerun applies a changed limit. Disables signup/anonymous/phone/SAML/passkeys/unused providers,
   keeps the email provider enabled for password sign-in, sets the LP4-01 password/
   link/email policy, and pins site URL and redirects to `WEB_ORIGIN`,
   `WEB_ORIGIN/login` and `WEB_ORIGIN/auth/confirm`.
7. Uses an existing active ES256/RS256 key or creates one journaled ES256 standby,
   activates it and verifies the active public JWKS ID. Ambiguous signing-key
   creation stops; subsequent runs reconcile the recorded key, never POST blindly.

Expected final `PASS`, public project reference and exact vault versions in the
journal. Secret values never enter the journal. A completed initial setup is a
no-op on ordinary retry. For existing-project Auth policy changes use
`--reconcile-auth-only` and the [runbook 04 verification](04-verify.md#46-lp4-01-hosted-auth-and-first-organisation-owner-run);
future credential changes use runbook 05. Preserve the journal
before closing the terminal and prohibit simultaneous setup from different
machines/journal copies; the helper locks its local journal, not the remote account.

On a timeout with no visible project/key: wait for eventual visibility and retry.
If it remains absent, reconcile the request with Supabase using operation time,
project name and organization, then have the owner review the journal recovery.
Do not delete `project_pending` or `signing_before_ids` simply to retry. If the
journal is lost, stop automatic creation/adoption and reconstruct IDs/ownership
from provider evidence. No automated project/key deletion is implemented.

The script creates this project from scratch; there is no dashboard-project
adoption path. Recovery of its own journaled creation intent is not adoption.
If a dashboard-made empty project exists, stop for the owner's separately approved
resolution; do not delete or adopt it automatically.

**L4a go/no-go, after creation:** restore public project variables using runbook 00.
Read back the project ref, Stockholm region, PostgreSQL 17 version and exact
`aws-<n>-eu-north-1.pooler.supabase.com` host from Connect; compare with CI's
`infra/config/database-image-policy.json` pin and record any minor-version gap.
Use runbook 05's owner-psql session to prove the bundled CA and rolled-back
privilege probe. These are not pre-creation facts. Failure stops L5–L10; resolve
with Supabase support, never weaken RLS, runtime isolation or migration guards. Keep foundation
`runtime_secrets_ready=false` until the runtime handoff in runbooks 03/05 is complete.
Record `versions.direct_url_version` for owner migrations and fixtures and
`versions.backend_secret_version` for the release. Runbook 05 prepares the
runtime secret/version, applies the migration prerequisites, and activates the
runtime login before any application deployment or workload vault grant.
Only then set `runtime_secrets_ready=true` and run foundation plan/apply again.
API identity gets Secrets User on `database-url` and `supabase-service-role-key`
at individual-secret scopes. `direct-url` and the disabled bootstrap copy have
no API/web/deployer read grant. A journal from the old shared-owner setup may
still contain `database_url_version`: do not deploy that version; replace it via
runbook 05 and disable every old owner-backed `database-url` version before
runtime secret access is granted (the grant covers all versions of that name).

```bash
python3 infra/scripts/cloud_ops.py probe-storage --vault "$VAULT_NAME" --project-ref "$SUPABASE_PROJECT_REF" --source-sha '<reviewed-helper-full-sha>' --secret-version '<selected-backend-secret-version>'
```

Use `versions.backend_secret_version` from the completed setup journal, or the
backend version from the selected release after rotation; never select latest.

Expected for all four buckets (CSV probes for evidence/import-sources, PDF for
report-artifacts, PNG for company-logos): upload, public denial, 60-second signed download byte
match, and a deletion acknowledgment for the exact probe prefix. This is an API
acknowledgment, not an independent absence readback. In the Storage dashboard
confirm no objects remain under `lp2-foundation-probe/` before recording cleanup
evidence; inspect/remove only these synthetic probes if cleanup was interrupted. Inspect `infra/supabase/verify.sql` through the secure SQL editor after
migrations: no demo users/tenants/factors; private buckets and expected RLS. Never
run local seed or local RLS/E2E fixtures against cloud. Assess Supabase network
restrictions against actual ACA egress; don't claim a fixed egress allowlist on
plain Consumption. SMTP/invitation acceptance is required for hosted QA (runbooks 01/03/04).

API contract reviewed against [Supabase Management API](https://supabase.com/docs/reference/api/introduction)
and its public OpenAPI schema on 2026-10-03. Region availability, actual API
responses, key propagation and the bundled CA chain remain owner-run evidence.

## LP4-02 loader handoff (per environment; owner-run)

After `20261011120000_lp4_02_loader`, provision the separate
`tonyai_factor_loader` login using [runbook 05](05-rotation.md#provision-the-loader-login-per-environment).
The owner uses `\password tonyai_factor_loader`, then
`ALTER ROLE tonyai_factor_loader LOGIN`; no member login or `SET ROLE` substitute
satisfies the session-based TA013 guard. The migration creates it NOLOGIN and
NOBYPASSRLS. Never run the loopback-only `provision-loader` helper against hosted
projects or a tunnel to one. QA's loader was provisioned this way and its releases are loaded.
Production received QA's factor history with the data copy.

Use the project's Stockholm (`eu-north-1`) **session pooler, port 5432**, with user
`tonyai_factor_loader.<project-ref>` and the same strict CA verification as the
runtime URL. Qualify the chosen endpoint with runbook 05's read-only transaction
lasting at least 300 seconds through many short statements, recording statement,
idle-in-transaction and transaction timeouts without overriding them. A single
300-second statement does not represent a loader transaction. Transaction port
6543 is not qualified for this procedure. Verify the two bare identities with `infra/scripts/loader-identity.mjs`
before any load; retain hosted timeout/endpoint evidence separately.

Store each environment's credential as its **own private password-manager
secret**, separate from the owner and runtime entries. There is no new Azure
resource. Never put it in `database-url`, `direct-url`, a release manifest, the
API Container App environment, or any Key Vault reference the API can read.
Never log it. Runbook 05 covers strict TLS, the read-only release mount, dry-run
and apply evidence, rotation and revocation. Between loads set NOLOGIN, terminate
all open loader sessions and verify fresh-login refusal; password expiry or
NOLOGIN alone does not close an existing session. Provision again after moving
to a new Supabase project; a data-only dump does not carry this login/password.
