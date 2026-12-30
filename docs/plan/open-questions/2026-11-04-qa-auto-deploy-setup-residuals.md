# Open questions — QA auto-deploy setup residuals

<!-- Moved from docs/roadmap_docs/project_status_roadmap_phases.md lines 2087–2093 at tag planning-file-final; a closed entry was removed on 2026-12-25. -->

**QA auto-deploy setup residuals (2026-11-04; #268/#269; LP2-HQ/LP2-02; owner follow-up):**

- **Outside Terraform:** owner/Claude reports deploy-principal `Key Vault Secrets User` on the exact `direct-url` secret and `Reader` on `tonyaiacr`. Preserve their scope/custody; no live assignment readback was performed by this reconciliation.
- **`join_grant` permanent plan noise:** owner/Claude identifies the one `roleDefinitionId` spelling difference at `infra/terraform/foundation/access.tf:60`; no permission change is reported. Expect that one change, but examine any additional delta or destroy. Record the normalization finding here; do not automatically import/replace/apply to hide it. *(Same finding as the [G2 closure notes](2026-11-08-g2-closure-notes.md)' "Foundation plan is never zero-diff"; one issue, kept in both places.)*
- **Scheduled verifier stays at r004** *(historical: the G2 drill 2a re-pinned the `storage_verify` image on 2026-11-08, [runbook 11](../../../infra/runbooks/11-qa-hosted.md#g2-closure-2026-11-08); the risk that remains, a pin left behind by auto-deploy, is the [G2 closure notes](2026-11-08-g2-closure-notes.md)' "`storage-verify` pin")*: foundation `monitoring.api_digest` pins `storage-verify` to the r004 API image and exact secret versions; QA auto-deploy updates API/web only. A later contract migration could break the nightly old-image job and produce false alarms. Review compatibility against the job before merging a narrowing migration; schedule any job image update as a separate owner-approved foundation operation. A job success is not new-app-image acceptance.

