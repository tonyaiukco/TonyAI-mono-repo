# Empty production foundation in Sweden Central

**Completed** for `tonyaiprod`. Use it only to build a production foundation from nothing. The live
foundation has [no ordinary change path](../terraform/README.md#changing-productions-foundation).

Each cloud read, paid operation and change needs separate owner approval.
Use a clean owner terminal without service principal, OIDC or QA environment
variables. Record the current QA revision and compare it again after setup.
Keep the existing automatic QA deployment and rollback paths unchanged.

1. Complete the [independent target record](../README.md#production-target).
   Check regional capacity and cost, name availability including soft-deleted
   vaults, subscription and tenant, and the signed-in user. Check effective
   Azure access including inherited assignments and group membership at
   subscription and both resource groups. Stop if QA automation or a QA
   identity can write production, assume its identities or read state or secrets.
2. Follow [section 1.1.1](01-azure.md#111-production-state-only). Verify the new
   state account ID and empty containers independently before Terraform init.
3. Copy `infra/config/foundation.production.example.json` to
   `.infra-local/production/foundation.json`. Enter the reviewed identifiers,
   repository and full reviewed infrastructure SHA. Leave all readiness flags
   false, deployer empty, mail and monitoring absent and public hosts null.
   Use Terraform 1.13.3 from the repository root. Review each command separately.

```bash
p=.infra-local/production
python3 infra/scripts/terraform_run.py foundation plan --backend "$p/backend.json" --inputs "$p/foundation.json"
python3 infra/scripts/terraform_run.py foundation apply --backend "$p/backend.json" --inputs "$p/foundation.json"
python3 infra/scripts/terraform_run.py foundation output --backend "$p/backend.json" --inputs "$p/foundation.json"
```

Inspect both the first plan and the interactive apply plan. Expect only new
production resources under `tonyai-prod-apps`, including the registry, vault,
`tonyaiprod-production-logs`, `tonyaiprod-production-env`, API and web identities,
diagnostics and scoped grants. Stop on QA references, imports, changes to
existing resources, replacement, deletion, apps, deployment grants or runtime
secret grants. After apply, reconcile resource IDs, tags, region, generated
domain and effective access at each resource with Azure. Verify owner vault
access, runtime image pull scopes and absence of inherited QA permissions.
Expect a repeat plan with no changes and only foundation state populated.

For any later recovery use the same input files and the same state account.
Confirm DNS control for app.tonyai.io and api.tonyai.io. If reviewing the DNS
contract, use only that web/API pair with certificates and monitoring off.
Leave all records and Auth redirects alone. Keep QA DNS and mail intact.

Restore the owner session from the reviewed record.

```bash
subscription=$(python3 -c 'import json; print(json.load(open("infra/config/hosted-production.local.json"))["subscription_id"])')
source infra/scripts/restore-session.sh "$subscription" tonyai-prod-apps
```

Compare generated origins
with the verified environment. Continue with the [Stockholm project](13-production-supabase.md).
Keep private evidence of resource IDs, effective access, state separation,
project reference, bucket and key status and pending DNS checks. No release
or customer access follows from this checklist.

On failure stop, retain inputs, state, locks and journals, and reconcile only
the production resources with the owner. Never destroy, transplant state or
redirect QA.
