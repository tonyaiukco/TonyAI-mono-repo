# TonyAI cloud infrastructure

QA and production run the database, Auth and Storage on **Supabase Cloud (Pro)** in Stockholm
(`eu-north-1`) and the web and API on **Azure Container Apps** in Sweden Central
(`swedencentral`). What the route is, its rules and what is open:
[hosted roadmap](../docs/plan/hosted-roadmap.md). Every live operation is run or approved by the
owner, except QA's automatic deploy.

| Path | What it holds |
|---|---|
| `terraform/foundation` | the resource group's shared resources: registry, vault, logs, identities, mail, certificates, monitoring |
| `terraform/application` | the two Container Apps |
| `config/` | example inputs, limits, the pinned targets and production's settings (`production-settings.json`) |
| `scripts/` | the owner's helpers and the two deploy programs |
| `runbooks/` | procedures (next section) |
| `tests/` | offline tests; none of them touches a cloud |

QA's exact target is pinned in `config/hosted-qa-exception.json` and checked by both Terraform roots
and the Python entry points; its example file is a template that refuses to run. The backend
bootstrap accepts only the pinned backend. `config/deployment-policy.json` and the original
subscription refusal stay unchanged. Example inputs are placeholders, not live contracts.

## Runbooks

**In daily use**

| Runbook | Use it to |
|---|---|
| [11 — Hosted QA](runbooks/11-qa-hosted.md) | understand or stop QA's automatic deploy, roll back, change a switch, check a release |
| [17 — Deploy Production](runbooks/17-production-deploy.md) | release to production, change a setting, change the Auth policy |
| [05 — Rotation](runbooks/05-rotation.md) | rotate a secret, run the owner reconciliation check, use the factor loader's login, recover state or a vault |
| [06 — Operations](runbooks/06-operations.md) | read readiness and alerts, plan a migration's compatibility |
| [18 — Gas recalculation](runbooks/18-gas-recalculation.md) | enable the v3.1 natural gas rule in an environment and correct its approved 2026 records, once |

**Building or restoring an environment** (QA was built with these)

| Runbook | Use it to |
|---|---|
| [00 — Session](runbooks/00-session.md) | open a safe owner session |
| [01 — Azure](runbooks/01-azure.md) | bootstrap the Terraform backend, apply the foundation, prepare mail |
| [02 — Supabase](runbooks/02-supabase.md) | create the project, Auth policy, keys and buckets |
| [03 — Deploy](runbooks/03-deploy.md) | build images, migrate, make an owner release, recover a failed migration |
| [04 — Verify](runbooks/04-verify.md) | collect acceptance evidence, restore a database, create the first organisation |

**Completed once, for production.** Not to be run against today's production. They stay for building
such an environment again and as the description of what was done.

| Runbook | What it was |
|---|---|
| [12 — Production foundation](runbooks/12-production-foundation.md) | the empty Azure foundation |
| [13 — Production Supabase](runbooks/13-production-supabase.md) | the empty Supabase project |
| [14 — First release and copy](runbooks/14-production-release.md) | the first release, the one copy of QA's data and the opening |
| [15 — Relational transfer](runbooks/15-production-relational.md) | the copy's contract, table by table |
| [16 — Qualification](runbooks/16-production-qualification.md) | DNS, TLS, mail and Auth checks. Its [incident containment](runbooks/16-production-qualification.md#contain-an-incident) is current |

Runbooks 07 to 10 belonged to the retired self-hosted route and are gone.

## Mail, registration and the evidence assistant

Foundation's `email` block accepts only the owner's existing Entra client ID,
service-principal object ID and tenant ID, plus optional domain settings. ACS Email
and Communication Services use `location = global`, `dataLocation = Europe`.
`email_contract` outputs the public SMTP username, sender and STARTTLS settings
(`smtp.azurecomm.net:587`); it never outputs credentials. The owner creates the
Entra client secret separately and stores it directly as Key Vault `smtp-password`.
Self-service registration is switched on per environment by an optional
`release.registration` block: the exact version of the Key Vault secret
`registration-code` (the API's `REGISTRATION_CODE`, by reference only) and
`allow_placeholder_consent`, accepted as `true` on staging only. The owner stores
the code with `release_secrets.py store --name registration-code`, which accepts
only the shape the API accepts; `config.registration_secret_ready` grants the API
identity Secrets User on that one secret. Without the block a release plans no
change and registration stays off (runbook 03 §3.6).
The evidence assistant's switch and tolerance are an optional
`release.evidence_assistant` block (`enabled`, `tolerance_percent`: 0 to 100, at most
two decimals), plain values the API reads as `EVIDENCE_ASSISTANT` and
`EVIDENCE_ASSISTANT_TOLERANCE_PERCENT`. Without it the API's defaults apply (off, 1%);
`qa_autodeploy.py inputs` carries the live block into an exported manifest, and the
readback holds the API to it (the tolerance by value; runbook 03 §3.7).
The SMTP role has only the [three documented authentication actions](https://learn.microsoft.com/azure/communication-services/quickstarts/email/send-email-smtp/smtp-authentication)
and is assignable and assigned only on the hosted Communication resource, never the
subscription or group. Azure supports [resource-instance assignable scopes](https://learn.microsoft.com/azure/role-based-access-control/role-definitions#assignablescopes);
this single-purpose role deliberately uses that narrow scope.
Start with the Azure-managed sender. To add a custom domain, set `custom_domain`,
create it through the separately approved foundation operation, complete DNS
verification, then set `custom_domain_verified = true` in a reviewed follow-up input.
The service also enforces verification when linking; an unverified domain remains
unlinked. Entra provisioning, DNS and every cloud operation remain owner-run.

## Tools and secrets

Offline checks include `python3 infra/tests/check_hosted_terraform.py` after both
hosted roots have been initialized with `-backend=false`: it tests the exact target,
six wrong-target cases per root and ACS residency/RBAC mutations in disposable copies.
Local mocks do not establish cloud acceptance.

Use Terraform **1.13.3**, AzAPI **2.6.1**, Node **22**, pnpm **11.9.0**, Python **3.10+**,
Azure CLI, GitHub CLI (`gh`) and Docker/buildx. Run from a clean, reviewed checkout. Terraform provider
locks belong with each root; no Supabase or secret-reading Terraform provider
is used. Hosted helper secrets stay in memory and Key Vault.
Secret payloads never enter tfvars, state, plan files, logs, repository files or chat.

## Storage buckets and smoke

Provisioning/readback, readiness and scheduled verification cover `evidence`
(10 MiB), `import-sources` (32 MiB: CSV, XLSX, XLS), `report-artifacts` (20 MiB,
PDF only) and `company-logos` (1 MiB: PNG, JPEG). The first two probes use CSV,
the report probe PDF and the logo probe PNG. All buckets are private; the QA
deploy's Storage preflight refuses a bucket whose limit or MIME list lags this
contract, and `cloud_ops.py buckets` updates an existing bucket in place.
Smoke uses two synthetic masterkey tenants with canonical hosted geography;
all-role, factorless lifecycle and retained-PDF acceptance are separate owner checks.

## Authoritative writers

| Surface | Sole writer | Access |
|---|---|---|
| Each environment's backend (`tonyai-qatmp-tfstate`, `tonyai-prod-tfstate` and their accounts): group/account, firewall, containers, recovery/lock and backend RBAC | `bootstrap_backend.py` (accepts only the pinned pairs) | Owner only; no Terraform state needed |
| Azure resource group, registry, logs, environment, diagnostics, vault, managed identities, Azure role assignments | `terraform/foundation` | Owner; `foundation` blob container only |
| Scheduled verification job and operator alert delivery | `terraform/foundation` optional `config.monitoring` | Owner only; pinned runtime image/secret references, no deployer grant |
| Entra apps, service principals and federation (mail, the two deploy identities) | The owner, by hand as runbooks 01, 11 and 17 describe | Owner Graph access |
| QA's Container Apps: settings, secret references, ingress | `terraform/application`, through `deploy-apps.sh` | Owner, with `QA deploy` stopped (runbook 11); `application` blob container |
| QA's image digests, revision suffix and release tags | `qa_autodeploy.py`, in `deploy-qa.yml` and `rollback-qa.yml` | QA's deploy identity, on every merge |
| Production's image digests and app settings | `production_deploy.py`, in `deploy-production.yml`, from `config/production-settings.json` | Production's deploy identity, after an approval. Terraform's application root is never applied to production again |
| Supabase project, Auth/signing keys, buckets | `supabase_setup.py`, journaled Management API calls | Owner management token entered with hidden input |
| Key Vault secret **values** | Supabase transfer or explicit `release_secrets.py store` rotation | Owner; no Terraform secret resource/data source |
| Builds and Prisma migrations | Build/migration helpers | Outside Terraform |

One account per environment, two state containers, no workspaces as an isolation
boundary, no application remote-state data source. The deployer receives no
foundation-state access and cannot create arbitrary apps/jobs or change RBAC.
The owner exports a small public contract (resource names/domain/tenant) for the
application root. `database-url` is the runtime role and `direct-url` is owner-only for migrations
and controlled fixture provisioning. Bootstrap writes only `direct-url`; runbook
05 activates runtime login before workload access. Rotate the credentials
independently and disable historical owner-backed runtime versions. Enforced GitHub environment protections are required.

## Offline validation

```bash
python3 -m venv /private/tmp/tonyai-infra-venv
source /private/tmp/tonyai-infra-venv/bin/activate
python3 -m pip install --only-binary=:all: --require-hashes -r infra/tests/requirements.txt
python3 -m unittest discover -s infra/tests -v
python3 infra/tests/check_mutations.py
python3 infra/scripts/check_terraform_policy.py
terraform fmt -check -recursive infra/terraform
for root in foundation application; do
  terraform -chdir="infra/terraform/$root" init -backend=false -input=false -lockfile=readonly
  terraform -chdir="infra/terraform/$root" validate
  terraform -chdir="infra/terraform/$root" test
done
python3 infra/tests/check_grant_mutations.py
python3 infra/tests/check_docker_context.py
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

`check_mutations.py` checks mail suppression, then runs the full infrastructure
suite once. Each regression mutation runs a clean control and the changed code in
a disposable copy. Both runs select the same test method or module. Only assertion
failures count as detections. The [testing guide](../docs/development/testing.md)
explains how to choose a selector and reproduce one of the four CI shards.
Terraform and Docker checks run in parallel with the Python baseline.

For a checkout already bound to a live backend, run offline init/validate/test
in a disposable source copy with a separate local `TF_DATA_DIR` and
`-backend=false`; preserve the original backend metadata and remote state.
This isolated test directory is not a deployment state.

Terraform tests use **mock providers**. They test expressions/guards and do not
establish permissions, region availability, provisioning, pricing, OIDC, TLS,
secret resolution or health. Infrastructure CI has no cloud credentials and never
applies resources.

See [provider/state security review](terraform/README.md). API `/health` is process liveness after Nest startup; `/health/ready` checks
bounded DB connectivity and all four private Storage buckets. `/health/synthetic`
requires a real authenticated profile. Full lifecycle acceptance remains owner-run. The included CA under
`infra/certs/` remains in the API Docker context; other infra files and all
Terraform/owner artifacts are excluded.

Hosted migration transport is documented in [runbook 03 §3.2](runbooks/03-deploy.md#32-deploy-migrations-separately).
`hosted_migrate.py` separates reviewed helper SHA from immutable application SHA,
uses a checksum-pinned Linux schema-engine over memory-only JSON-RPC, and refuses
remote Docker endpoints. `verify` is offline; `probe`, `migrate`, `owner-check` and
`runtime-check` each require separate live approval. Both checkers use the selected
source inside a read-only transaction; platform-default findings need owner review. The legacy `cloud_ops.py migrate` refuses before secret
access. No local proof authorizes hosted migration, runtime activation or deploy.

## Production target

| Target | Environment | Group / state group | Prefix | Web / API |
| --- | --- | --- | --- | --- |
| QA | staging | tonyai-qatmp-apps / tonyai-qatmp-tfstate | tonyaiqt | qa.tonyai.io / api.qa.tonyai.io |
| Production | production | tonyai-prod-apps / tonyai-prod-tfstate | tonyaiprod | app.tonyai.io / api.tonyai.io |

Production's exact target is a private, untracked policy file on the owner's machine. To create it
for a new environment, leave the tracked QA exception and deployment policy intact. With a private
umask (077), copy `infra/config/hosted-production.example.json` to
`infra/config/hosted-production.local.json` from the repository root.
Independently review subscription, tenant,
owner user ID, organisation ID and slug, new project name and existing QA
project reference against the owner's records. Select three distinct available
Azure names starting with `tonyaiprod` plus 4–14 lowercase letters or digits.
Replace every angle-bracket field. Missing or incomplete policy blocks production
and leaves QA usable. Keep real backend, foundation, Supabase inputs and the
journal under `.infra-local/production/`. Back up privately. Both directories
are excluded from image builds. Never derive the policy from a deployment request.
