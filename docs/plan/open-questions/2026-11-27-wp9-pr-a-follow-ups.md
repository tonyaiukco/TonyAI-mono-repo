# Open questions — WP9 PR A follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1752–1761 at tag planning-file-final; only relative link targets were recomputed. -->

**WP9 PR A follow-ups (2026-11-27, `inc28-fuel-bulk`, the review pass of PR A; filed per the pre-pilot rule — each asks for a rule the documents do not state, or belongs to PR B):**

- **The holder's read of a row with a company (D14).** D14 gives a standard user a row "of a granted company and category, or as its holder", and also says "a withdrawn grant closes its batches and rows at once". PR A reads both as: the holder reads its rows **while they are in no batch** (a held row outside its scope stays visible to it; a batched row follows its batch). The owner's confirmation of that reading is asked (`security-rls` P2-1).
- **What the database does not hold of a batch:** a record's category and a row's usage against their batch's (D13 rewrites them in steps; the services hold them). Moving them into the database is the owner's call (`security-rls` P3-6, `architect` P3-1).
- **Evidence links in the rollback state:** TA029 guards `activity_records` only; an earlier API image can attach or detach a file on one record of a batch, which breaks D11's "same files" (K3 still holds per record). A database guard on `activity_record_evidence` is not stated by the documents (`security-rls` P3-3, `qa-auditor` P3-9, `architect` P3-7).
- **A proposal blocks deleting the company it names** (`architect` P2): a C4 proposal "changes nothing until confirmed", yet its foreign key keeps the company; PR A answers `subsidiary_in_use` (`fuelAccounts`). Whether a proposal is cleared instead is the owner's call.
- **Credit rows** (`architect` P3-6): `litres > 0` cannot store a return row; the documents say nothing, and QA's acceptance test on the real files answers it (Decisions 2026-11-27 (second)). (The litres' precision is settled: the owner's review made the column an unconstrained `numeric`, as fuel-file-upload states.)
- **A fuel uploader cannot read its own import through PostgREST** (`security-rls` P3-5): `import_batches`' uploader branch needs a named company, and a fuel import names none. Stricter than D14, not a leak; the API's own scope (PR B) answers "own uploads".
- **For PR B:** `anomaly:recompute` updates records and must declare a batch for a batch's records (task 6.4); the audit verbs for a withdrawal, a takeover and a preview are chosen with their routes (`withdraw` is kept out of `AUDIT_ACTIONS` by an earlier decision, BUG-R2-03); `fuelBatchId` on the evidence upload request comes with 7.3.

