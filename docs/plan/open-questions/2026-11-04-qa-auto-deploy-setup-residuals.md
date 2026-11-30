# Open questions — QA auto-deploy setup residuals

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2087–2093 at tag planning-file-final; only relative link targets were recomputed. -->

**QA auto-deploy setup residuals (2026-11-04; #268/#269; LP2-HQ/LP2-02; owner follow-up):**

- **Outside Terraform:** owner/Claude reports deploy-principal `Key Vault Secrets User` on the exact `direct-url` secret and `Reader` on `tonyaiacr`. Preserve their scope/custody; no live assignment readback was performed by this reconciliation.
- **`join_grant` permanent plan noise:** owner/Claude identifies the one `roleDefinitionId` spelling difference at `infra/terraform/foundation/access.tf:60`; no permission change is reported. Expect that one change, but examine any additional delta or destroy. Record the normalization finding here; do not automatically import/replace/apply to hide it.
- **Scheduled verifier stays at r004:** foundation `monitoring.api_digest` pins `storage-verify` to the r004 API image and exact secret versions; QA auto-deploy updates API/web only. A later contract migration could break the nightly old-image job and produce false alarms. Review compatibility against the job before merging a narrowing migration; schedule any job image update as a separate owner-approved foundation operation. A job success is not new-app-image acceptance.
- **Missing stale-input warning in runbook 11:** setup step 3 does not warn against the old `hosted-qa-preflight/.infra-local/staging/foundation.json`. Owner confirms it has `runtime_secrets_ready=false`, `smtp_secret_ready=false` and no monitoring block; applying it would remove API Key Vault grants and monitoring resources. Use `~/tonyai-evidence-backup/qa-autodeploy/foundation-deployer.json` for foundation plans, preserving complete current monitoring/readiness/secret-version settings. Inspect any change beyond the known join-role spelling difference, especially destroys. The warning remains a runbook gap; this change records it rather than editing operational code/runbooks or applying a plan.

