# Open questions — G2 closure notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2055–2060 at tag planning-file-final; only relative link targets were recomputed. -->

**G2 closure notes (2026-11-08; filed per the pre-pilot rule):**

- **`storage-verify` pin:** auto-deploy does not move the job's image or secret versions. The job matches the live release today; after the next image-affecting deploy, the monitoring readback's image link fails until a foundation plan re-pins it (owner apply, runbook 06). *(Same issue as the [QA auto-deploy setup residuals](2026-11-04-qa-auto-deploy-setup-residuals.md)' "Scheduled verifier", whose r004 pin is historical.)*
- **Foundation plan is never zero-diff:** `join_grant[0]` re-sends the same role GUID on every apply, so a recreation readback reads "no drift beyond the intended change and this recorded difference". *(Same finding as the [QA auto-deploy setup residuals](2026-11-04-qa-auto-deploy-setup-residuals.md)' "`join_grant` permanent plan noise".)*
- **Rotation helper is private:** the G2 owner steps ran through `~/tonyai-evidence-backup/g2/rotation.py`. The procedure is in runbook 11, but the helper's no-paste repair and stored-verifier check are not in the repository. Version them if rotation becomes routine (LP2-04).

