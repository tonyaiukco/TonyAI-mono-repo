# Open questions — UAT round 2 / K3 notes

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2030–2035 at tag planning-file-final; resolved text reduced 2026-12-30, full text at 08f57e64. -->

**UAT round 2 / K3 notes (2026-11-10; filed per the pre-pilot rule):**

- **Untested corners:** no e2e test that a Waste record submits in one click; the e2e test does not assert the form reset, the Turkish note or the note for Refrigerants and Fugitive Gas; the bulk send-drafts action is tested through its query on the database and its where-shape, not end to end.
- **Evidence copy for estimated refrigerant records** — resolved 2026-11-12 (K5, `uat2-team-decisions-copy`): the refrigerant Evidence card lists the accepted documents.
- **`gates.spec.ts` no longer shows the API's single-record `evidence_required` toast**: the pre-check answers first. The copy stays covered by the web error tests, and the refusal by the integration and bulk e2e tests.

