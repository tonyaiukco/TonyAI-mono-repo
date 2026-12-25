# Prepare the empty production Supabase project

**Completed** for production's project. Use it only to create a production project from nothing.
[Runbook 17](17-production-deploy.md#change-the-auth-policy) uses step 2 below when the Auth policy
changes.

Only the owner runs this procedure after verifying the independent production Azure
foundation. Obtain explicit approval for **each** operation. Confirm Stockholm
capacity, organization Pro billing, spend limit and compute budget before creating
the project. The billing flag acknowledges the approved budget for this operation.
It grants no permission for later operations, data transfer or customer access.

1. Record the existing QA project reference independently from the QA dashboard
   and compare it to the reviewed production policy's `qa_project_ref`. Stop on
   disagreement. Keep the QA journal, vault, credentials and deployment variables
   unchanged. Confirm that the production vault is new and empty on first use.
2. From a private owner terminal restore the production foundation without a
   journal for initial setup. Verify the subscription, tenant, vault and
   `WEB_ORIGIN` against Azure. Prepare a separate password-manager entry and a
   scoped management token for production. Include organization read access for
   the [organization check](https://supabase.com/docs/reference/api/v1-get-an-organization).
   If the plan cannot be confirmed as Pro, stop.
3. Copy [the example](../config/supabase.production.example.json) into
   `.infra-local/production/supabase.json`. Fill `organization_id`, `organization_slug`
   and `name` from the confirmed organization and a fresh unique
   `tonyaiprod-production-` name. Compare them against `supabase_org`,
   `supabase_slug` and `supabase_name` in the independently reviewed policy.
   Set `vault` and `web_origin` to the verified production vault name and generated
   HTTPS web origin. Omit `public_web_host`. Custom domains and TLS belong to the
   later release.
4. Run from the repository root. Enter the token only at the hidden prompt.

```bash
python3 infra/scripts/supabase_setup.py \
  --config .infra-local/production/supabase.json \
  --foundation .infra-local/production/foundation.json \
  --journal .infra-local/production/supabase-journal.json \
  --billing-approved
```

Keep one private working copy and back up the journal securely. If interrupted,
inspect the dashboard and journal before a separately approved resume with the
same inputs and command. Never delete pending intent, rename the project, copy
the QA journal or launch a second writer. A lost create reply can reconcile only
one matching Stockholm project. On missing, duplicate, conflicting or unrecorded
resources, stop and reconcile with the provider. Never force another POST or
adopt a pre-existing project. Wait for `ACTIVE_HEALTHY` before continuing.
After completion, a separately approved Auth repair uses the same command plus
`--reconcile-auth-only`. This can patch Auth settings without transferring
credentials or rotating keys.

## Owner evidence and release boundary

Verify the distinct reference, organization, Pro plan, `eu-north-1`, database
version, session pooler and Key Vault version IDs in provider readbacks. Check
that the bootstrap copy is disabled, the owner URL and backend key are confined
to the production vault, and runtime grants remain off. Confirm signup is
disabled, the generated site URL and redirects are production-only and the active
asymmetric signing key matches this project's public JWKS. Verify the buckets below.

## Read back the empty buckets

After owner approval, open the Supabase dashboard and match the selected
project reference to the completed production journal. Stop if it differs or
matches QA. In that project's SQL Editor, run this single read-only query
as the project owner with visibility of all Storage rows. Runbook 04's
`cloud_ops.py buckets` reconciles settings and is blocked for production.
This check needs no vault access or test uploads.

```sql
SELECT b.id, b.name, b.public, b.file_size_limit, b.allowed_mime_types,
       (SELECT count(*) FROM storage.objects AS o WHERE o.bucket_id = b.id) AS object_count
FROM storage.buckets AS b
ORDER BY b.id;
```

Expect exactly these four rows with matching ID and name, `public = false`
and `object_count = 0` in every row. Compare MIME types as sets. Stop on any
missing, extra, null or mismatched value and reconcile with the owner.

| ID and name | Limit in bytes | Allowed MIME types |
| --- | ---: | --- |
| company-logos | 1048576 | `image/png`, `image/jpeg` |
| evidence | 10485760 | `application/pdf`, `image/jpeg`, `image/png`, `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `text/csv` |
| import-sources | 33554432 | `text/csv`, `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `application/vnd.ms-excel` |
| report-artifacts | 20971520 | `application/pdf` |

Hand the release owner the nonsecret reference, verified generated origin,
version IDs, Auth policy digest, bucket checks and outstanding readbacks.
Keep secret values out of logs, chat, Git and Terraform. Stop here. No seed,
QA copy, migrations, runtime activation, DNS change, mail setup, release or
customer invitation occurs in this procedure. The release owner must separately
verify those prerequisites and approve the release.
