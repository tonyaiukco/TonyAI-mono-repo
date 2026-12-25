# 1. Backend and Azure foundation

> **QA's environment.** These are the procedures that built hosted QA (Supabase Cloud in
> Stockholm, Azure Container Apps in Sweden Central, groups `tonyai-qatmp-*`, prefix
> `tonyaiqt`, environment `staging`). They stay for operating it and for building such an
> environment again. QA's ordinary releases deploy themselves
> ([runbook 11](11-qa-hosted.md#automatic-deploy-on-merge)); production has its own runbooks,
> 12 to 17. Each live operation needs the owner's approval. The route and the labels L1 to
> L10 are explained in the [hosted roadmap](../../docs/plan/hosted-roadmap.md).
> Section 1.1.1 is the one part written for production.

The owner approves subscription, Sweden capacity, budget/alerts and billing
before provisioning. No budget ceiling or provisioning approval is implied.

Before L2, reconcile the exact hosted exception in
`infra/config/hosted-qa-exception.json` with the reviewed nonsecret inputs:
the real subscription, `tonyai-qatmp-apps`, prefix `tonyaiqt`, environment
`staging`, `tonyai-qatmp-tfstate` and its dedicated globally unique backend
account. The foundation and application writers use separate state containers;
the application consumes only `application_contract`, never foundation state.
Placeholders must fail closed. Never use another backend or alter
`deployment-policy.json` / the frozen subscription refusal to make a target pass.

## 1.1 Bootstrap the Entra-only backend

Fill `backend.json`: distinct staging account, owner object ID, explicit public
owner egress IPv4 (`/32`), empty `application_object_id` until OIDC is established.
No broad firewall range, trusted-service bypass or storage keys.

Set backend `location` to `swedencentral`, matching the code default and
foundation contract.
Existing backend resources cannot be relocated by changing this field.

```bash
python3 infra/scripts/bootstrap_backend.py --config .infra-local/staging/backend.json
```

Expected `PASS`: account in Sweden Central (the configured `location`), two
private containers
(`foundation`, `application`), Entra-only data plane, deny-default IP firewall,
versioning and 30-day deletion retention, deletion lock. A timeout is resumable
with the same config/IDs. The bootstrap checks ownership tags and readbacks;
inspect inherited Azure roles and record least-privilege evidence separately.
Do not use a shared production account. Storage RBAC propagation may take time;
wait and rerun, never enable Shared Key as a workaround.

### 1.1.1 Production state only

After independent review of `infra/config/hosted-production.local.json`, copy
`infra/config/backend.production.example.json` to `.infra-local/production/backend.json`.
Enter the matching subscription, tenant, signed-in owner object ID and unique
storage account. Set only the owner's current public IPv4 /32. Keep
`production`, `swedencentral`, `tonyai-prod-tfstate` and an empty string for
`application_object_id`. Check the Azure CLI tenant, subscription and owner.
Stop on a name conflict, unexpected existing resource or inherited access by
QA automation. With separate owner approval for this operation, run

```bash
python3 infra/scripts/bootstrap_backend.py --config .infra-local/production/backend.json
```

Verify the same firewall, recovery and lock settings as in section 1.1. Inspect
effective RBAC at the subscription, group, account and both containers. Only
the owner should have state access. Expect a Blob Data Contributor assignment
for that user on each private container. The foundation uses
`foundation/production.tfstate`. Keep `application` empty for the later
`application/production.tfstate`. Never copy, move or unlock QA state.
The production runner isolates its local Terraform metadata per invocation.
Use `terraform_run.py foundation output` with both production input paths for
readback. A direct `terraform output` may still point at QA.

## 1.2 Foundation apply

Start with `runtime_secrets_ready=false`, `apps_ready=false`, and an empty
deployer ID. Select globally unique names. Record the reviewed infrastructure
SHA in `release_sha`. The region is fixed by code to `swedencentral`
(`terraform/foundation/variables.tf`). Complete section 1.4 identity preparation
before planning: SMTP Entra IDs are foundation inputs. Keep
`smtp_secret_ready=false` until the vault secret exists, and
`registration_secret_ready=false` (the default) until `registration-code` has been
stored (runbook 03 §3.6): each flag grants the API identity Secrets User on that one
named secret.

```bash
python3 infra/scripts/terraform_run.py foundation plan --backend .infra-local/staging/backend.json --inputs .infra-local/staging/foundation.json
python3 infra/scripts/terraform_run.py foundation apply --backend .infra-local/staging/backend.json --inputs .infra-local/staging/foundation.json
terraform -chdir=infra/terraform/foundation output -json application_contract > .infra-local/staging/foundation-contract.json
source infra/scripts/restore-session.sh '<subscription-uuid>' '<staging-resource-group>'
```

Expected: ACR Basic/admin disabled, Consumption environment, workspace with
30-day retention, Azure Monitor diagnostics, RBAC/purge-protected vault, separate
API/web identities, registry pull grants and owner Secrets Officer. Review every
Terraform plan before typing `yes`. No Container App is created yet. Terraform
owns the RG and shared resources; do not edit them with alternate templates.
Copy the **public** contract into `release-r001.json.foundation`; verify names
against restoration. Never give the deployer access to foundation state.

Foundation `plan` does not save a binary plan. A separately approved `apply`
replans and asks for `yes`; compare its complete actions and outputs with the
reviewed plan before answering. Stop on any scope or security-setting change.
A successful plan does not establish that Azure will accept every create.

**Partial-apply recovery:** preserve the same backend, state and private inputs.
Read back the state resource set, actual ARM resources and lease status before
requesting another operation. Do not destroy, import, adopt or rename existing
resources to work around a failed create. The 2026-10-29 L3 attempt created 17
resources but ACS rejected the SMTP child because its resource name equalled
its login. The owner-approved correction uses `tonyaiqt-staging-smtp-user` for
the missing ARM child and retains login `tonyaiqt-staging-smtp`. The child list
was empty, state contained no SMTP child, and the lease was unlocked. A corrected
source still needs its own reviewed plan and separately approved apply; review
all updates, including any explicit provenance-tag change, rather than assuming
only one create. Record the execution SHA separately from the RG's initial
`releaseSha` provenance. No email contract is accepted until the actual SMTP
child and its client/tenant/username have been read back.

ARM may return canonical subscription-level custom-role definition IDs while
assignments remain resource-scoped; verify the role GUID, subscription,
permissions and actual assignment/assignable scopes. On this L3 readback,
console/system logging was enabled for the intended workspace, but
`logAnalyticsDestinationType` returned `null` instead of requested `Dedicated`;
the vault was public/RBAC-enabled but returned no `networkAcls` object. Keep
these exact-value differences open; do not claim explicit `Dedicated` or
`AzureServices` readback or silently rewrite the desired security policy.
Verify actual log ingestion/table routing at the later workload acceptance gate.
Measured 2026-11-04 on hosted QA over 26 hours: the field still reads `null`, both
dedicated tables hold rows and `AzureDiagnostics` holds none (`monitoring_readback.py`
prints these; receipts in runbook 11).

## 1.3 GitHub/Entra federation

QA's deploy identity is `tonyai-qa-github-deploy`, trusted by the GitHub environment `qa`:
[runbook 11, one-time owner setup](11-qa-hosted.md#automatic-deploy-on-merge). Production's is
`tonyai-production-github-deploy`: [runbook 17](17-production-deploy.md#one-time-setup-owner).
Neither has a client secret.

Three rules apply to any such identity:

- The environment subject does not itself restrict branches. The GitHub environment must admit
  `main` only, and it must exist before the federated credential does.
- A deployer can replace API code and so use the API's runtime credentials, even without a
  vault role of its own. Keep the owner credential out of every workload and disable historical
  owner-backed runtime versions (runbook 05).
- Grant it no foundation state, no role-assignment writer and no group-wide role.

`infra/scripts/configure_oidc.py` and `github_environment.py` were written for a staging lane
with just-in-time runners that was never used
([D-20261130-05](../../docs/decisions/log/2026-11.md#d-20261130-05)). Do not run them, and do not
delete `configure_oidc.py`: other scripts import its `az` helper.

## 1.4 ACS Email identity and domain preparation

**L1b, before foundation:** in the approved tenant, the owner creates a dedicated
SMTP Entra application and service principal, separate from any OIDC deployer.
Prepare the packet only after L1's required inputs are verified or explicitly
accepted by the owner. Bind it to the exact tenant, subscription, signed-in owner
object ID and owner-selected display name. The owner approves **both named
identity creations** for L1b; approval does not include any other cloud operation.
Use a clean reviewed checkout, no tracing/debug/transcript, and preserve only
public IDs, operation time and nonsecret readback in the private owner record.

Hosted QA was built with these public inputs (2026-10-28). They approve nothing by
themselves:

| Input | Exact value |
|---|---|
| Tenant | `7fbd1f02-0b21-492b-a23c-4b46ce9d0d22` |
| Subscription | `cb7efc2f-37a7-4672-b62c-93c207bcd33d` |
| Signed-in owner object ID | `9d92febc-c0da-46e2-9498-a3d6c1829c48` |
| SMTP application display name | `tonyaiqt-staging-smtp` |

Compare all three identity/context readbacks below with this table immediately
before creation. Backend `tonyaiqtqabe` is the L2 target, not an L1b side effect.

Before either create, read the active context and check for name collisions:

```bash
az account show --query '{subscription:id,tenant:tenantId}' -o json
az ad signed-in-user show --query id -o tsv
az ad app list --display-name 'tonyaiqt-staging-smtp' \
  --query '[].{clientId:appId,objectId:id,displayName:displayName}' -o json
az ad sp list --display-name 'tonyaiqt-staging-smtp' \
  --query '[].{clientId:appId,principalId:id,displayName:displayName}' -o json
```

Stop on an identity/context mismatch, failed read or any same-name candidate.
An empty successful inventory is required for a new creation, but is not a
concurrency lock: use one owner session and prohibit parallel creation. Azure AD
commands use the active **tenant**; `--subscription` alone does not bind Graph.
If needed, the owner signs in to the exact tenant and selects the subscription,
then repeats these reads. Do not paste the following as an unattended batch:
inspect and record the application result before creating its service principal.
Neither command creates a password:

```bash
az ad app create --display-name 'tonyaiqt-staging-smtp' --sign-in-audience AzureADMyOrg --query '{clientId:appId,objectId:id}' -o json
az ad sp create --id '<returned-application-client-id>' --query id -o tsv
az ad app show --id '<returned-application-client-id>' --query '{clientId:appId,objectId:id,displayName:displayName,audience:signInAudience,passwordCount:length(passwordCredentials),certificateCount:length(keyCredentials),apiPermissionCount:length(requiredResourceAccess)}' -o json
az ad sp show --id '<returned-application-client-id>' --query '{clientId:appId,principalId:id,tenant:appOwnerOrganizationId,passwordCount:length(passwordCredentials),certificateCount:length(keyCredentials)}' -o json
az ad app owner list --id '<returned-application-client-id>' --query '[].id' -o json
az ad sp owner list --id '<returned-application-client-id>' --query '[].id' -o json
```

Expected: one single-tenant application and one service principal in the approved
tenant; matching client IDs, distinct object IDs, zero credentials and zero app
API permissions. Review owner IDs against the intended owner; an unexpected or
empty owner list requires reconciliation, not an automatic owner/role mutation.
No ACS resource, RBAC role, federation, consent, backend, secret, DNS change or
email is part of L1b. Record only these public identifiers. Put the application **client ID** in
`config.email.client_id`, the **service-principal object ID** in `principal_id`
and the verified tenant ID in `tenant_id`. Never substitute the application
object ID for either. An ambiguous create outcome requires owner reconciliation
before retrying; do not create duplicate identities. On an app timeout, stop all
writes, retain the attempted name/time and rerun only the inventory above.
Reconcile the exact app through Entra audit/provenance and owner metadata; a
matching name alone is not ownership proof. If the app is known but SP creation
is uncertain, use `az ad sp show --id '<recorded-client-id>'`. An error is not
proof of absence: allow for visibility/permission failures and obtain owner
reconciliation before another create. Never automatically adopt/delete a
candidate, choose a different name to retry, or use `create-for-rbac` or
credential-reset commands. The foundation owns the
Communication-resource-scoped SMTP role, username and ACS resources, with data
location Europe. Do not add subscription-wide mail roles in the portal.

**L3:** start with `custom_domain=null`, `custom_domain_verified=false` and
`smtp_secret_ready=false`. Foundation creates the Azure-managed domain and vault.
Read the public output after apply:

```bash
terraform -chdir=infra/terraform/foundation output -json email_contract
```

The ARM child name (`${prefix}-${environment}-smtp-user`) differs from the SMTP
login (`${prefix}-${environment}-smtp`); ACS rejects equality. `enabled.username`
and `enabled.sender` are public configuration, not proof that creation succeeded:
read back the SMTP child and managed domain before accepting them. Never guess
the generated domain. `host`, `port` and `secure` must be
`smtp.azurecomm.net`, `587` and `false` (mandatory STARTTLS). This is public
configuration, not a password. Confirm the SMTP username is ready in ACS.

**L7, only after the vault and valid release manifest exist:** use Entra's
Certificates & secrets page to create a client secret with a custom expiry
**no more than 90 days** after creation. In a private unrecorded session, save
the value directly to the owner's password manager, then enter it at runbook
03 §3.5's hidden `smtp-password` prompt. Never use a CLI command that prints
the generated password, put it in argv, JSON, Terraform, a screenshot, a log or
chat. Record only credential ID/expiry and the returned vault version; schedule
owner rotation before expiry. Terraform must never create/read that secret.

### Optional custom sending domain (Namecheap)

This is a separately approved DNS/foundation change; the Azure-managed sender
can be used for initial QA. Set the actual `config.email.custom_domain`, leave
`custom_domain_verified=false`, then review/apply foundation to create the domain
without linking it. Read `email_contract.enabled.custom_domain_verification` and
the ACS domain's verification page. In Namecheap, confirm authoritative DNS is
hosted there, then Domain List → Manage → Advanced DNS → Host Records. Copy the
**actual ACS record types, hosts and values** for domain verification, SPF and
both DKIM selectors. Use relative hosts in Namecheap (do not append the domain
twice); merge an existing SPF record instead of creating a second one. Preserve
unrelated DNS/MX records. Configure the owner's DMARC policy for this sending
domain; do not invent DNS values or a policy on the owner's behalf.

Wait for DNS propagation and trigger ACS verification for ownership, SPF and
DKIM/DKIM2. Only after every required status succeeds, set
`custom_domain_verified=true` and review/apply foundation. The flag is an owner
attestation, not a DNS verifier. Read back the linked domain and new public
sender, update a new release's `mail.from`, then perform §3.5's SMTP acceptance.
Keep the Azure-managed domain; do not delete it during transition. If verification
fails, keep the flag false and the existing sender. If delivery fails after
cutover, use a new owner-reviewed release with the previously qualified sender.

References: [ACS SMTP authentication](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/send-email-smtp/smtp-authentication)
and [Namecheap host record types](https://www.namecheap.com/support/knowledgebase/article.aspx/579/2237/which-record-type-option-should-i-choose-for-the-information-im-about-to-enter/).
