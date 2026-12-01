# Open questions — Phase 3 organisation and review

**Phase 3 organisation and review follow-ups (2026-12-01, `phase3-organisation-and-review-fixes`; filed per the pre-pilot rule):** what the change left for a later decision, and the review findings that are not a correctness, security or data-integrity defect.

- **Whether reports adopt "Konum" / "Location".** Screens rename a location to "Konum" / "Location" ([D-20261201-03](../../decisions/log/2026-12.md#d-20261201-03)); the PDF and XLSX reports and the bulk-upload template keep "İşletme / Tesis" / "Facility". Changing a report's wording is a report-renderer revision with its own golden files, so it waits for the owner's word at that revision.
- **`e2e/record-audit-trail.spec.ts` ("the audit page opens a record event…") is timing-sensitive.** After a reload it clicks the audit list's first row before the list is known to hold the newest event; on the local full run it failed once in 349, and passed in two of three reruns. This change touches neither the spec nor the audit page. Waiting for the newest row (by its record id) before the click would remove the race.
