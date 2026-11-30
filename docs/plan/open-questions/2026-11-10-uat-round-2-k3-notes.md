# Open questions — UAT round 2 / K3 notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2030–2035 at tag planning-file-final; only relative link targets were recomputed. -->

**UAT round 2 / K3 notes (2026-11-10; filed per the pre-pilot rule):**

- **Untested corners:** no e2e test that a Waste record submits in one click; the e2e test does not assert the form reset, the Turkish note or the note for Refrigerants and Fugitive Gas; the bulk send-drafts action is tested through its query on the database and its where-shape, not end to end.
- ~~**Estimated refrigerant records have no receipt:** for a capacity-method record, an equipment register or a method note is the evidence. The vault accepts any file type, so this works, but the copy does not say it.~~ *Resolved 2026-11-12 (K5, Decisions 2026-11-12): the refrigerant Evidence card lists the four accepted documents (`uat2-team-decisions-copy`).*
- **`gates.spec.ts` no longer shows the API's single-record `evidence_required` toast**: the pre-check answers first. The copy stays covered by the web error tests, and the refusal by the integration and bulk e2e tests.

