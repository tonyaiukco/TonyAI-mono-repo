# TonyAI cloud foundation (LP2-01)

**Hosted phase (owner decision 2026-10-28).** For the next two to three months QA and
the pilot run the database, Auth and Storage on **Supabase Cloud (Pro), North EU —
Stockholm (`eu-north-1`)** and the web and API on **Azure Container Apps in Sweden Central
(`swedencentral`)**, built from scratch through the reviewed hosted
path (runbooks 00–06; the `terraform/foundation` and `terraform/application` roots). Claude Code orchestrates it ([D-20261107-02](../docs/decisions/log/2026-11.md#d-20261107-02)); every live operation is owner-run or
owner-approved. Plan, work packages and live operations:
[`docs/plan/hosted-roadmap.md`](../docs/plan/hosted-roadmap.md).
The staging deployment runbook (LP2-01) that used to sit in the root README:
[`staging-deployment.md`](staging-deployment.md).
The self-hosted Supabase route (Sweden Central: runbooks 07–10, the `selfhost` and
`qa` Terraform roots, the `r3_*`, `replacement*` and Sweden `qa_*` helpers and their
workflows) was retired by [D-20261210-03](../docs/decisions/log/2026-12.md#d-20261210-03):
its Azure groups were deleted on 2026-12-10 and its files removed. History is in git.

The **hosted reference** below (runbooks 00–06) targets Azure Sweden Central
(`swedencentral`) and Supabase North EU — Stockholm (`eu-north-1`). WP-2 (#253) added the
exact hosted-QA exception and ACS Email foundation. WP-3 (#254) supplies all three private
buckets, hosted smoke fixtures and runbooks 00–06/11; cloud acceptance remains owner-run.
Example inputs remain placeholders, not live contracts.

**Hosted phase (owner decision 2026-10-26, extended to the pilot on 2026-10-28; Codex).**
The lane uses `tonyai-qatmp-apps`, `tonyai-qatmp-tfstate`, prefix `tonyaiqt` and
environment `staging`, with no VNet. `config/hosted-qa-exception.json` binds the reviewed
subscription to owner-selected dedicated backend `tonyaiqtqabe`. Its example file
remains a fail-closed template. L1's read-only name-availability result is not a
reservation; recheck before provisioning. L1/L1b and the owner-run L2 backend
completed on 2026-10-29. L3's first apply stopped at the SMTP child-name
collision. Its separately approved recovery on `6bceba82` completed with
18 resources and an unlocked lease; `*-smtp-user` is distinct from the public
`*-smtp` login. L4/L4a and L5 completed. L6's first migration stopped at Prisma
TLS; the local Linux transport repair is not a live retry. Session restoration
uses verified subscription/group/registry identifiers. Diagnostics destination
and vault ACL findings remain open. Follow the central LP2-HQ record and
[runbook 03](runbooks/03-deploy.md#32-deploy-migrations-separately) for separate
probe, migration and owner/runtime approvals.
Both hosted Terraform roots and the Python entrypoints check the same exact tuple;
backend bootstrap and hosted Terraform invocation also bind the backend group/account.
The shared backend shape validator remains; the hosted writer accepts only the pinned
hosted backend. `config/deployment-policy.json` and the
original subscription-refusal condition stay unchanged. Plan:
[`docs/plan/hosted-roadmap.md`](../docs/plan/hosted-roadmap.md).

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

Offline checks include `python3 infra/tests/check_hosted_terraform.py` after both
hosted roots have been initialized with `-backend=false`: it tests the exact target,
six wrong-target cases per root and ACS residency/RBAC mutations in disposable copies.
Local mocks do not establish cloud acceptance.

Use Terraform **1.13.3**, AzAPI **2.6.1**, Node **22**, pnpm **11.9.0**, Python **3.10+**,
Azure CLI, GitHub CLI (`gh`) and Docker/buildx. Run from a clean, reviewed checkout. Terraform provider
locks belong with each root; no Supabase or secret-reading Terraform provider
is used. Hosted helper secrets stay in memory and Key Vault.
Secret payloads never enter tfvars, state, plan files, logs, repository files or chat.

## Hosted route for QA and the pilot (00–06)

Supabase Cloud `eu-north-1` + Azure `swedencentral`, built from scratch. WP-2 is merged; WP-3 is local preparation, not live evidence.
Follow the hosted plan's L1–L10 dependency order: project creation at L4, actual
privilege/readback go/no-go at L4a, then migrations/deploy. Entra IDs precede
foundation; SMTP secret storage follows vault creation.

1. [Restore a safe session](runbooks/00-session.md).
2. [Prepare SMTP identities, bootstrap backend and apply foundation; OIDC deferred to WP-6](runbooks/01-azure.md).
3. [Create/resume Supabase, configure Auth/JWKS and private buckets](runbooks/02-supabase.md).
4. [Build immutable images, migrate, deploy one release](runbooks/03-deploy.md).
5. [Collect live acceptance and fresh-recreation evidence; restore a database](runbooks/04-verify.md).
6. [Rotate, roll back or recover state/vault; run the owner reconciliation check](runbooks/05-rotation.md).
7. [Prove readiness, alert delivery and staging acceptance](runbooks/06-operations.md).
8. [Issue QA access and record hosted acceptance](runbooks/11-qa-hosted.md).

Provisioning/readback, readiness and scheduled verification cover `evidence`
(10 MiB), `import-sources` (32 MiB: CSV, XLSX, XLS), `report-artifacts` (20 MiB,
PDF only) and `company-logos` (1 MiB: PNG, JPEG). The first two probes use CSV,
the report probe PDF and the logo probe PNG. All buckets are private; the QA
deploy's Storage preflight refuses a bucket whose limit or MIME list lags this
contract, and `cloud_ops.py buckets` updates an existing bucket in place.
Smoke uses two synthetic masterkey tenants with canonical hosted geography;
all-role, factorless lifecycle and retained-PDF acceptance are separate owner checks.

## Authoritative writers: the hosted path

| Surface | Sole writer | Access |
|---|---|---|
| The hosted phase's own backend (`tonyai-qatmp-tfstate` and its account): group/account, firewall, containers, recovery/lock and backend RBAC | `bootstrap_backend.py` (pinned to that pair by WP-2) | Owner only; no Terraform state needed |
| Azure resource group, registry, logs, environment, diagnostics, vault, managed identities, Azure role assignments | `terraform/foundation` | Owner; `foundation` blob container only |
| Scheduled verification job and operator alert delivery | `terraform/foundation` optional `config.monitoring` | Owner only; pinned runtime image/secret references, no deployer grant |
| Entra app/SP/federation and RG `githubClientId`/`githubPrincipalId` recovery markers | Reviewed `configure_oidc.py` | Owner Graph access; these two tag fields are explicitly excluded from Terraform ownership |
| Both Container Apps, revisions, ingress, image digests, secret references | `terraform/application`, through `deploy-apps.sh` | First create by owner; then app-scoped deployer and `application` blob container |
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

Bicep is retired from the active tree. Its reviewed baseline remains in Git at
`40ed0f9` (#139); there is no second Azure writer to apply. The original Bicep-to-Terraform transition was designed for an empty legacy
state. **The hosted phase starts from that empty state** in its own new backend
account.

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

`check_mutations.py` runs a full infrastructure baseline once, then uses the
relevant test module for each of its 119 regression mutants, retaining a clean
control in every disposable copy. This avoids repeatedly invoking unrelated
loader mutations and subprocess fixtures. Progress includes the mutant name,
test selector and control/mutant/total durations, flushed as each result arrives.
Syntax failures, process failures and test errors are invalid evidence; a mutant
must cause an assertion failure. The separate Terraform checks still run.

For a checkout already bound to a live backend, run offline init/validate/test
in a disposable source copy with a separate local `TF_DATA_DIR` and
`-backend=false`; preserve the original backend metadata and remote state.
This isolated test directory is not a deployment state.

Terraform tests use **mock providers**. They test expressions/guards and do not
establish permissions, region availability, provisioning, pricing, OIDC, TLS,
secret resolution or health. Infrastructure CI has no cloud credentials and never
applies resources. D22 keeps per-PR E2E nongating; full release-candidate E2E and
flow-changing manual runs remain required elsewhere.

See [provider/state security review](terraform/README.md). API `/health` is process liveness after Nest startup; `/health/ready` checks
bounded DB connectivity and all three private Storage buckets. `/health/synthetic`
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

## Empty production foundation

Follow the owner procedures for the [Azure foundation](runbooks/12-production-foundation.md)
and then the [Supabase project](runbooks/13-production-supabase.md).
Both targets use the protected subscription and Sweden Central.
Continue with [manual production release](runbooks/14-production-release.md),
[relational transfer](runbooks/15-production-relational.md) and
[qualification and activation](runbooks/16-production-qualification.md).
Ordinary production releases use the approved GitHub workflow
[Deploy Production](runbooks/17-production-deploy.md).
Each provider operation and expense requires separate owner approval.

| Target | Environment | Group / state group | Prefix | Web / API |
| --- | --- | --- | --- | --- |
| QA | staging | tonyai-qatmp-apps / tonyai-qatmp-tfstate | tonyaiqt | qa.tonyai.io / api.qa.tonyai.io |
| Production | production | tonyai-prod-apps / tonyai-prod-tfstate | tonyaiprod | app.tonyai.io / api.tonyai.io |

Leave the tracked QA exception and deployment policy intact. With a private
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
