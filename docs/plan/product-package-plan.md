# Product package v1.1 development plan

**Approved by the owner** ([D-20261230-03](../decisions/log/2026-12.md#d-20261230-03)). Task card: [LP4-10](backlog.md#lp4-10--product-package-v11). The decisions still pending are in the [register](#pending-decision-register).

Base reviewed on local `main` at `5ddc1a108a5dc47c427c99ca7e43f10ec289ca04`.

The proposed delivery unit is a working feature with its tests and documentation. The first four changes deliver company selection and the digital evidence workflow. Changes 05–08 cover tracking, periods, support and equipment. Changes 09–14 wait for domain or privacy decisions. The numbers are local to this plan and give no order for 09–14.

**The 14-PR target is conditional.** The plan was approved with 13. Process emissions left 09 and became 14 when the calculation reviewer's process specification v1.0 arrived, which used one of the four contingencies counted then. [D-20261230-04](../decisions/log/2026-12.md#d-20261230-04) grants the workflow exceptions for 01–08. With the same exceptions for 09–14, the planning maximum stays 17 if each of the three remaining contingencies adds one PR. These are late clearance of item 55, separate AI approvals, and separate upload and consolidation delivery in 12. None is scheduled as a split. Industry modules left out of the first release of 14 are later work outside this count. If the exceptions are declined for 09–14, re-estimate those changes under the existing rule. Changes 01–08 may start in order, each once its “Start” decisions are settled. The approval covers no blocked change, release or historical correction.

## Delivery principles

**Technical constraints.** Preserve tenant and category scope, four-eyes review, closed periods, append-only audit, sealed releases, approved calculations and issued reports. Apply `recordScopeWhere` or `recordScopeSql` to records and derived data. Enforce capabilities in the API, which bypasses RLS, and test direct access independently. Every new table needs explicit least-privilege runtime grants, a `runtime-role.mjs` entry, RLS without `FORCE`, and tenant-safe keys where applicable. Update the pinned definitions in `packages/db/scripts/runtime-role.mjs` alongside every changed CHECK, trigger and trigger function, especially in 02, 05 and 06. Deny client access to private tables. Record each mutation in its transaction, keeping protected payloads out of audit diffs.

**Deployment.** An eligible merge to main automatically deploys hosted QA after CI. The [workflow](../../.github/workflows/deploy-qa.yml) applies migrations before rolling out API and web. Keep migrations additive and compatible with the previous image through that window and any automatic restore. Forward-only migrations suppress automatic restore. After a successful rollout the [QA rollback tool](../../infra/scripts/qa_autodeploy.py) refuses to cross any migration. For migrated changes stop affected writers where possible and fix forward. Never undo a migration or delete history to restore service.

**Release controls.** In the first PR that needs a switch (normally 02), introduce one closed list of enabled capabilities following `REVIEW_ANCESTOR_ROUTING` and the release reader-capability check. Later PRs extend the same list. Require default-off switches only for incompatible writers, private or external processing and Scope 3 activation. Cover entry, imports and jobs. Deploy readers first. Prove the fallback image can read persisted data before enabling an incompatible writer. For 05, 06, 09, 11, 12 and 14, replace the single capture constant in `report-datasets.service.ts:267–270` with the enabled writer version for both assessment and capture. Keep prior formats readable and issuable. Refuse capture of data the enabled version cannot represent.

A shadow comparison is a read-only operator command with no stored result.

**Storage.** For every new bucket below, register its owner in `storage/buckets.ts`, extend reconciliation, deletion, the hosted MIME and size contract, probes and preflight. The owner provisions each private bucket in each environment before deploying the first image that lists it. Start an upload intent before writing bytes and adopt it in the owning row's transaction within the 15-minute grace period. Long builds start upload only when ready. Queue deletion transactionally on expiry and verify physical removal.

**Workflow.** The [execution rules](execution-rules.md#b33-shared-resources-that-need-coordination) and [D-20261202-05](../decisions/log/2026-12.md#d-20261202-05) require a migration or shared contract change to merge alone and first. [D-20261230-04](../decisions/log/2026-12.md#d-20261230-04) grants each of 01–08 its own named exception for migrations, `packages/shared-types/src/index.ts`, `apps/web/lib/api.ts` and the error registry as applicable. Add 09–14 by name as they unblock. Serialise shared writes and migration generation. Use one isolated checkout per change. Define DTOs in shared types, use the web API client, localise UI and registered errors in TR/EN and update the appropriate API and architecture documents.

The [launch plan](launch-plan.md) limits pre-G6 follow-ups. [D-20261230-03](../decisions/log/2026-12.md#d-20261230-03) places 01–08 in pre-G6 scope. Changes 09–14 need their own scope decision. Keep the [backlog](backlog.md) authoritative for assignment. Owner approval of scope, merge, production release and each manual cloud operation are separate decisions. Claude Code records each later decision in the log and updates the register here. When the package closes, reclassify this file as archive in the index.

## Proposed PRs

| ID | Branch | Deliverable | Hard PR dependencies | Preferred order |
|---|---|---|---|---|
| 01 | `fix/dynamic-company-selection` | Live company selection | None | None |
| 02 | `feat/natural-gas-v31` | Gas normalisation, entry and impact list | None | None |
| 03 | `feat/record-tracking-evidence-management` | History, downloads, late evidence and anomaly retirement | None | After 01 |
| 04 | `feat/evidence-compliance-check` | Digital electricity and gas checks | 02 for gas, 03 for delivery and visibility | None |
| 05 | `feat/monthly-tracking-dashboard` | Monthly tracking, declarations and dashboard | None | After 03 and 04 |
| 06 | `feat/reporting-periods-consumption` | Half years, custom ranges and consumption | 05, plus 02 for gas | May swap with 07 |
| 07 | `feat/help-feedback-center` | Support channel | None | May swap with 06 |
| 08 | `feat/equipment-inventory` | Equipment and optionally annual leakage | 05 for refill entry | None |
| 09 | `feat/engine-domain-corrections` | Blocked · engine corrections | None | Coordinate with 02, 05 and 08 |
| 10 | `feat/scope3-foundation` | Blocked · taxonomy, reference data and calculation | 02 for sold gas | After 05 |
| 11 | `feat/scope3-entry` | Blocked · boundaries, entry and results | 10 and 05, plus 04 for water | None |
| 12 | `feat/scope3-bulk-consolidation-reports` | Blocked · bulk entry, consolidation and reports | 11 | None |
| 13 | `feat/ai-evidence-dashboard-assistant` | Blocked · semantic reading and dashboard assistance | 04 and 05 | None |
| 14 | `feat/process-emissions` | Blocked · Scope 1 process emissions | None | After 02 and 05, coordinate with 09 |

### 01 — Dynamic company selection

**Scope** — Item 53. **Risk** — High, privilege changes. **Hard dependencies** — None. **Preferred order** — None. **Reviewers** — security-rls, qa-auditor, architect for contract or policy changes.

1. **Database and contract.** Resolve the authenticated authority root and selected company once per request. Rebuild eligible tiles from the current tree on opening. Derive defaults for requests without a selection from stored assignments and the central grant only. Keep the existing single-choice, multiple-choice and unselected behaviour. Create no synthetic grants.
2. **Authority.** Engineering default for the working view only — prefer an explicit role on its own tile, otherwise the nearest active assigned super-admin ancestor. Never combine roles or inherit central grants. Tile precedence provides no security boundary. Enforce actual grants and selected branch at each operation. Pass the root to entry-party selection, author locks, `actingRole` and receiver checks. Revalidate root and path under lock. Use the assigned root for `super-admin-root` even on a descendant.
3. **Routing.** Align selector, tree, Data Entry, hidden preferences, administration, record and batch approval, counts and web receiver. Require the actual assigned receiver. Bind bulk drafts to author, organisation and authority root. Permit resume across tiles of that root only when the current scope covers the draft. Recheck on resume and apply, preserving legacy membership checks.

**Rollout and rollback.** No grant backfill. The [selector policy](../../packages/db/prisma/migrations/20261210180000_round7_node_cleanup_and_selector_scope/migration.sql) checks direct assignments. If direct preference reads must match inherited tiles, include a narrow policy migration. Otherwise keep direct reads restricted and document API-only inherited preferences. Invalidate stale selections on failure, preserve hidden choices and restore direct selection where compatible.

**Acceptance and tests.** Exercise masterkey, auditor, super-admin, standard user and central reporter sessions. Add a descendant after assignment, select it without signing in again, approve a correctly routed record and refuse self-approval. Confirm it disappears when moved outside scope. Revoke the root concurrently, verify hidden choices stay hidden across refresh and reassignment, and test mixed roles, retired nodes, direct reads and cross-organisation denial. Assert equal eligible company sets before hiding tiles. Exercise inherited create, edit, evidence, bulk resume across permitted tiles, denial across roots and requests without a selection.

### 02 — Natural gas normalisation and entry

**Scope** — Items 49, 54 and 50, gas modes 1–4. **Risk** — High, reported quantities. **Hard dependencies** — None. **Preferred order** — None. **Reviewers** — data-factors, architect, security-rls, qa-auditor. Include devops-cloud when introducing the shared switches.

1. **Database and contract.** The sealed `reference_gcv` methodology describes the inverse calculation. The v3.1 §1 gross-energy constant is absent from current releases and calculation code. Change the formula in code only, with a cited constant, under the narrow exception of [D-20261230-05](../decisions/log/2026-12.md#d-20261230-05). Record the superseded text and correct it in the first applicable edition in 09. Never edit sealed data. Keep the global snapshot schema. Add a distinct std m³ token and store optional indexes and dates in validated structured input. Expanding the [parameter check](../../packages/db/prisma/migrations/20261207121000_equipment_entered_mass/migration.sql) requires a migration.
2. **Calculation.** Require K without a default for billed m³. Multiply by K once, then normalise corrected volume by billed GCV divided by reference GCV. Blank GCV uses 9,155. Derive the default label from absence and add no input to the unchanged default path. Mode 3 retains editable NCV pending B17. Convert gross kWh through the divisor of 10.64 kWh per Sm³, then apply the reference net calorific value. Preserve net energy. Use full precision, record named inputs including intermediate Sm³ only on changed paths and show corrected volume and billed energy. Route std m³ directly to the K4 volume ceiling. Keep comparing metered m³ × K under D-20261113-01 (6) pending review.
3. **Entry.** Default to billed m³. Use a valid index difference only for a blank value. Offer explicit replacement on a manual mismatch and require manual volume after rollover. Prefer document-billed volume over a differing index delta. Hide NCV for billed and corrected volume. Hide K and indexes for corrected volume. Keep hand-entered fields. Validate on submission and preserve the chosen location after save or submit while clearing completed activity and evidence inputs.
4. **Transition.** Legacy interpretation is display-only. Refuse recomputation, submission and approval of stored Sm³ with billed GCV or m³ with typed NCV until the author confirms the intended mode and resaves. Exclude both from automatic draft and returned-record repricing, including review recomputation. Report them as needing author action. List inverse GCV calculations, possible NCV-as-GCV entries and legacy gross-energy rows separately in a private read-only inventory, with status, mixed years and explicit empty groups.

**Rollout and rollback.** Compare previews in shadow mode. Enable new gas writes after reader compatibility. Reconcile affected submissions once after release by return, author confirmation, resave and resubmission. Separate pre-existing staleness. Preserve approved snapshots. Stop incompatible writes on failure and retain both readers.

**Acceptance and tests.** Match `GV-NG-M3-01` and `GV-NG-KWH-01` at six decimal places in the private run. Verify corrected-volume parity, blank versus explicit reference GCV, increasing energy with increasing GCV, net energy, invalid K, a K4 route for every accepted gas unit, refusal of both ambiguous legacy shapes without automatic mutation, import and preview parity, unchanged unrelated snapshots and the impact list. A plausible GCV alone cannot establish an input error.

### 03 — Record tracking and evidence management

**Scope** — Equipment brief §4, items 51–52, evidence §9(a) historical deviation rule. **Risk** — High, archived access and approvals. **Hard dependencies** — None. **Preferred order** — After 01. **Reviewers** — security-rls, qa-auditor, architect. Add devops-cloud for stored exports or hosted jobs.

1. **Contract and UI.** Extend record and fuel-package history with pending, returned, approved and all filters, scoped company, location, category and period, tab counts, document count and decision date. Keep the pending switch and waiting time specific to pending work. Make decided entries read-only. Use Turkish natural collation across location lists with the company-wide option first. Verify the Turkish record panel contains no English UI text.
2. **Downloads.** Replace the [signed URL route](../../apps/api/src/evidence/evidence.controller.ts) with authenticated streaming for opening and original-file download. Recheck access before serving bytes. Record each authorised delivery per file, distinguishing attempts from confirmed completion. Narrowly extend the [archive guard](../../packages/db/prisma/migrations/20261210140000_round7_archived_tenant_writes/migration.sql) for these audit inserts. This exception permits audit inserts alone.
3. **ZIP.** Bound count, bytes, elapsed time and concurrency. Recheck every file at build and delivery, audit each file, reject unsafe paths and disambiguate duplicate names. Group by company, location, category and type, then period. Include shared files under each authorised record. For large selections propose durable jobs, expiring `evidence-exports` objects owned by `evidence_exports` with the shared intent and reconciliation rules and an in-app ready notice. A capped-only alternative needs product approval.
4. **Evidence lifecycle.** Authors retain access to their own files. Show auditors only approved, counted records in this view. Propose an append-only first link for an eligible approver other than the author or submitter. Under lock, enforce zero files, approved status and open period and year in the API and a database guard. The brief closes late evidence only in a closed year. This plan also refuses it in a locked period, which the owner confirms before 03 starts. Preserve normal author-only editing. Exclude fuel packages and their individual records from late attachments pending a package-specific decision. Correct a wrong attachment by the audited D04 void and re-entry procedure, with authorised unlock if needed. Record history. Reassess dashboard credit and future captures while preserving approvals, calculation snapshots and stored datasets.
5. **Anomaly retirement.** Remove the rolling 50% verdict and its reason requirement from entry, submit, batch, reprice, approval displays, tracking and alerts. Remove both permanent detail boxes. Keep factorless status, approval eligibility and historical flags. Retain the minimum history lookup needed for K4, its existing ceiling, reason and eligibility rules.

**Rollout and rollback.** Deploy authenticated readers before retiring signed delivery. On failure preserve audit enforcement and links, stop any stored export processing and correct the failing path.

**Acceptance and tests.** Run §4 across both tabs, old files, actor scopes, archived reads and denied direct URLs. Race two first attachments against each other and against closure. Verify ZIP limits, interrupted streams and revocation during build. Test zero, missing and nonzero history, K4 submission and unchanged issued reports.

### 04 — Evidence compliance check

**Scope** — Evidence §§1–8, §9(a), appendices A–C. **Risk** — High, file processing and disclosure. **Hard dependencies** — 02 for gas, 03 for delivery and visibility. **Preferred order** — None. **Reviewers** — security-rls, qa-auditor, architect, devops-cloud.

1. **Database and contract.** Bind private `evidence-intakes` objects to `evidence_intakes` by uploader and tenant on upload under the shared storage contract. On save adopt a permanent `evidence` copy and link it atomically, then retire the temporary object. Refuse expired reads or adoption after 24 hours even in archives. Propose a narrow archived cleanup exception to delete expired intakes on time. Block activation until physical deletion is proven. Keep readings, identities, history and frozen checks API-only behind a dedicated capability. Exclude results from record DTOs, action names, audit diffs, exports, datasets and logs.
2. **Read once.** Reuse the [isolated text reader](../../apps/api/src/evidence-assistant/pdf-reader.service.ts) with bounded resources, no record values or network, and an independent switch. Keep fuel behaviour and its flag. Reserve reader capacity or priority for fuel splitting within the resource budget. Handle `reader_busy` with bounded retry and manual fallback. Split multi-document PDFs, preserve page boxes, handle mixed number formats and soft hyphens, and use a safe client preview.
3. **Validate.** Read active electricity consumption without double-counting subtotals or exports. Distinguish billed, meter, corrected and normalised gas. Check all available independent arithmetic using rounding allowance or 1%, whichever is larger. Ambiguity or no corroboration leaves manual entry. Select invoices by reading-day coverage and printed period, require complete unambiguous sets for aggregates, and exclude unrelated pages.
4. **Compare.** Check type and amount in comparable units with configurable 1% tolerance, covered period and duplicate use. Index the full case-insensitive ETTN, then issuer and external invoice number, or issuer, subscriber and period for notices. Compare SHA-256 even for unreadable files. Exclude voided records. Never match across organisations. Reveal no inaccessible record identity, link or details. Treat duplicates as differences even when unreadable.
5. **Present and freeze.** Upload on selection. Show evidence beside activity, highlight the source line, fill only verified empty fields when all checks pass and offer explicit replacement. Save source, edits, warning events and versions privately. Re-evaluate pending links on changes and resubmission. Warn inline without a second submission prompt. Show consistent, possible difference or manual check with text and icon, side-by-side comparison, old and edited values and an editable return suggestion. Keep the suggestion quoting both values and any edits in the private author/reviewer channel. Use a neutral reason in the auditor-readable review note and audit trail. Never copy the private text there. Freeze the displayed result in the approval transaction, including a pending reading. Late completion cannot rewrite it.

**Rollout and rollback.** Test expiry while archived. Disable private reading, fill, warnings and card together without disabling manual submission, required evidence, approval, cleanup or fuel operations.

**Acceptance and tests.** Exercise §§1–8 in both languages with synthetic PDFs, uncertain and zero readings, duplicate and inaccessible files, multi-invoice selection, draft restore, client preview, fuel splitting under concurrent electricity and gas load, return-note isolation, late completion and disabled mode. Reading never blocks a decision. Auditors must fail API and PostgREST result reads. Run private digital layouts locally before acceptance. Water activates in 11 and semantic reading in 13.

### 05 — Monthly tracking and dashboard

**Scope** — Items 46–48, round S1 for existing periods, dashboard §§1–2. **Risk** — High, changed totals and coverage. **Hard dependencies** — None. **Preferred order** — After 03 and 04. **Reviewers** — architect, data-factors, security-rls, qa-auditor.

1. **Database and contract.** Add nullable `entry_ref` to the null-safe `activity_records_reporting_entity_period_category_key` index. Use stable references only for repeatable refill events and reject replay. Keep `no_activity` (default false) outside the key. CHECK that declarations carry zero activity with no measurements, equipment, activity type or event reference. Update TA001, TA002, TA006, the [index check](../../infra/scripts/check_migration_diff.py), runtime grants and pins together. Exempt valid declarations from TA002's typed/untyped exclusion only. Preserve legacy uniqueness.
2. **Entry and calculation.** Default to monthly. For monthly fire suppression and refrigerants require refill mass, with the brief's one-line instruction to enter a refill or choose no activity when blank. Never price capacity monthly. Serialise competing writes in the database by locking the common company, year, category and gas key exclusively. Reject a live annual record and monthly refill with overlapping location scope in either order, including edits. Company-wide conflicts with every location. Preserve annual snapshots. Until B3 is resolved disclose the omitted annual estimate in Scope 1 reports, including equipment without refills. Require owner acceptance before activation.
3. **Declarations.** Allow monthly no activity only for those two types and other stationary fuels. Hide measurements, exempt the activity type, allow optional evidence and notes and require approval. Define a deterministic calculated-zero snapshot with a declaration marker, reproduced by recomputation and recognised as a declaration without inventing a factor. Exempt it from evidence gaps in assessment and issuance. Align `isTrueZero`, `true-zero.sql.ts`, submission and approval. Show zero in emissions and reports. Warn on conflicts and mark for review where submission is allowed. Preserve TA026 and prevent competing records from counting. Check same-party overlap under lock for months, quarters and years, including records with null entry party. Distinguish independent refills from duplicate coverage.
4. **Coverage.** D11 limits each company-year-category to one attribution level and granularity. From the effective year propose a successor boundary version with location-month obligations for the three declaration types, preserving confirmed versions and issued datasets. Treat eligible legacy annual records, and every company-wide record of the three declaration types including new monthly ones, as coverage of the applicable months and locations once, without duplicating amounts or mixing sources. Use one collision and coverage rule in [dashboard credit](../../apps/api/src/emissions/dashboard-credit.ts), tracking matrix and dataset assessment for both named sources and category ticks. Count mobile combustion and network gas leaks per company-month, electricity, gas and enabled water per active location-month, and one location for a company without locations. Preserve past status, closures, reopening and exclusions.
5. **Presentation.** On the following month's 15th require approval and evidence, except eligible approved zeros. Keep five states, legend and identical card totals. Use a rounded 4 px bar capped at full, positive minimum 4 px and 3:1 contrast. Omit it outside the boundary. Show exact counts in up to three lines after 1.5 seconds, on focus or long press, with equivalent accessible text. Group missing tags by location or company, mark pending work and open the oldest missing month. Add [dataset](../../packages/shared-types/src/report-dataset.ts) schema 9 under the capture switch for new disclosures and zero markers. Preserve versions 1–8.

**Rollout and rollback.** Compare all three assessments in shadow mode. Enable new record and dataset writers for the agreed year after compatibility checks. On failure halt incompatible writes and keep version-aware reads and disclosures.

**Acceptance and tests.** Cover items 46–48 with clock, boundary, keyboard, screen-reader and touch tests. Reconcile counters with annual carryover, missing documents, pending review and late attachments. Race repeat refills, declarations, duplicate submissions and annual versus monthly writes in both orders, including opposite and null entry parties. Verify declaration CHECKs, zero recomputation, evidence parity and named-source versus tick reconciliation. Verify no monthly estimate, no retroactive status change and no loss of TA026.

### 06 — Reporting periods and consumption

**Scope** — Item 56, round S1 extension, equipment §§2–3. **Risk** — High, overlapping periods and double counting. **Hard dependencies** — 05, plus 02 for gas. **Preferred order** — May swap with 07. **Reviewers** — architect, security-rls, qa-auditor, data-factors.

1. **Database and contract.** Use inclusive calendar bounds as the canonical representation. Derive legacy bounds on read or through a projection. Avoid ordinary updates to [closed years](../../packages/db/prisma/migrations/20261206173000_year_closure_guard/migration.sql). Extend constraints, slot identity, filters, imports, errors, pinned definitions, report readers and ZIP folder names for both halves and ranges. Offer both calendar halves wherever quarters are allowed, label the selector by period type and offer custom ranges across categories, with explicit handling of monthly-only declarations and annual-only calculations.
2. **Allocation.** Store exact months, quarters, halves and years as those types. Reject reversed ranges and spans over 366 inclusive days. Share intersection, coverage and proration with 10. Allocate quantity by inclusive days at full precision, reconciling rounding to the original. For monthly display allocate emissions only within the year. Credit each touched eligible month once and match evidence by overlapping reading dates.
3. **Integrity.** Extend 05's common rule to every period pair, including null parties, company-wide coverage and boundary versions. Locks currently match exactly. Decide new overlap semantics and treatment of existing locks before activating affected writes. Lock all affected keys in order and recheck closure atomically. Refuse cross-year ranges pending joint confirmation without delaying same-year delivery. The brief splits a calculated result. Under D07 recommend linked yearly quantities priced separately with each year's factors, a common source and evidence, and atomic submit, approval, return and void. Recompute each part on submission and approval. Prevent duplicate evidence warnings between linked parts.
4. **Consumption.** Add approved-only reporting by year, month range, company, location and category under existing report permissions. Implement the missing month and location filters. Sum company-wide quantities once, separate from location detail. Convert electricity to kWh, water to m³ once enabled, refill mass to kg by gas and natural gas to Sm³ from the correct calculation trace, including net and gross energy paths. Mark unavailable legacy conversions explicitly. Keep fuels and leakage by native unit. Show declared zeros. Preserve current tCO₂e outputs and exports.

**Rollout and rollback.** Deploy compatible readers before period and dataset writers. On failure stop incompatible writes and retain range-aware locks, reads and rendering.

**Acceptance and tests.** Reproduce the package scenarios using synthetic inputs, including leap days, partial months, exact halves, year-boundary refusal and, if approved, linked parts with differing factor years, report filters and invoice overlap. Verify quantity conservation and within-year emissions conservation, unit isolation, old reports, simultaneous overlapping submissions, existing and new lock semantics and year closure.

### 07 — Help and feedback centre

**Scope** — Help §§1–6 and S1–S4. **Risk** — High, personal data and staff privileges. **Hard dependencies** — None. **Preferred order** — May swap with 06. **Reviewers** — security-rls, qa-auditor, architect for schema, devops-cloud.

1. **Help.** Add a top-bar panel with three to six contextual topics on the five priority screens, fallback elsewhere, keyboard dismissal and preserved form state. For unexpected failures issue a server code correlated with its log entry. For a lost connection issue a client code labelled absent from server logs. Offer reporting with the code. Expected refusals keep their registered API errors and get no support code or report action.
2. **Database and contract.** Use private feedback, attachment, reply, assignment, read state and staff access history tables outside the tenant audit log. Require a separate support permission on every support route. Enrolment must confer neither platform staff status nor organisation archive or deletion powers. Record every open and change in that history. Return a sequential reference without allowing enumeration. Accept one topic and a required description up to 2,000 characters. Preview sanitised context and the current user's recent error codes from the preceding 15 minutes. Exclude secrets, values and evidence.
3. **Privacy.** Support paste and up to three encrypted PNG or JPEG images of at most 5 MB each. Validate decoded type, dimensions, pixels and size server-side. Strip metadata. Use private `feedback-images` owned by `feedback_attachments` under the shared storage contract. Run retryable retention and deletion with verification for bytes, context and history under the approved policy. Keep screenshots separate from evidence.
4. **Workflow.** Allow all five roles to submit and read their own threads. Allow additions only to open threads. Require a new report after closure. Show three states and unread replies. Provide support-only filtering, assignment, internal notes, human replies and minimal team mail. Keep record links inert unless independently authorised. No AI processing or tenant-wide access.

**Rollout and rollback.** Help development can proceed before counsel review. Enable private collection only after counsel clearance, retention and access tests. Verify authorised mail delivery before sending. Stop collection on failure while preserving authorised reads and deletion.

**Acceptance and tests.** Test every role, another submitter, staff-only notes, archive handling, support-only denial on archive and deletion, open and closed replies, offline codes, expected refusals, error redaction, image bombs, reference guessing, unread state, mail content and recovery from failed deletion.

### 08 — Equipment inventory

**Scope** — Equipment §1 and S1–S4, conditional item 55 and B3. **Risk** — High, historical drift and omitted or repeated leakage. **Hard dependencies** — 05 for refill entry. **Preferred order** — None. **Reviewers** — architect, security-rls, qa-auditor, data-factors for 55.

1. **Database and contract.** Use one new record per device and refill event with exactly one equipment line under the proposed D-20261105-02 (5) amendment. Keep legacy multi-line records readable. Add equipment with composite tenant and location keys, unique local code, device, gas, capacity, unit, notes, retirement, RLS and runtime grants. Add nullable `equipment_id` with a scope-safe foreign key. Freeze the reference and copied device, type and capacity with the other approved inputs.
2. **Inventory.** Add a location tab, inline creation, locked selected fields and manual fallback. Permit authorised entry roles to edit with audit history and no approval. Give auditors read-only access. Retire referenced devices. Exclude non-GHG equipment and support an explicit per-type location exemption across both counters and dataset assessment. Warn on excess refill in entry and review without blocking.
3. **Annual treatment.** Include 55 only with signed B3 rules for refill versus estimate, equipment coverage, changes in service, existing annual pricing, legacy overlap and annual approval. Reconcile by equipment-year and enforce idempotence. Otherwise keep the disclosure from 05 and schedule 55 separately.

**Rollout and rollback.** Deliver inventory independently of 55. Preserve references and historical readers on failure and correct forward. Never recalculate approved records from edited inventory.

**Acceptance and tests.** Test duplicate codes, tenant isolation, concurrent retirement, inline add, gram conversion, repeated refills, exemptions and unchanged old records. For 55 prove exactly the approved annual contribution with and without refills.

### 09 — Engine corrections

**Scope** — B2, B4, B5, B11, B14, B16. **Risk** — High, inventory boundaries and factor provenance. **Hard dependencies** — None. **Preferred order** — Coordinate with 02, 05 and 08. **Reviewers** — data-factors, architect, security-rls, qa-auditor. Blocked by source and calculation decisions for each affected item.

1. **Database and contract.** Group approved corrections into one sealed successor per affected edition with source, years, units and provenance. Correct the superseded gas text at the first applicable publication. Extend validation, selection, category contracts, snapshots and dataset readers. Superseding one row withdraws its entire edition. Before publication list all affected open records, approved calculations and future finals, including those using unchanged factors in the edition.
2. **Corrections.** Separate LNG from NGL and verify mass versus volume. Separate controlled gases from counted emissions, reconcile refrigerant names and GWP bases, distinguish coal grades, reconcile B16 against the sealed mass-based `tr-mgo-2026-11/ipcc-mgo.json` release before adding any missing parameters and define the Scope 2 market-based result and evidence alongside location-based reporting. Reconcile D08 and D-20261120-01 D7 before adding market results. Keep the two bases separate and enforce D09.

**Rollout and rollback.** Compare editions in shadow mode. Ship the approved subset only. Leave unresolved additions unavailable and existing methods unchanged. Revalidate stale open records. The owner must choose retained approval with withdrawal disclosure or audited void and re-entry. Counting a withdrawn reference in a new capture forces partial issuance under the current gate. Preserve issued reports. Fix a defective publication with another edition. Never restore a withdrawn release by rewriting history.

**Acceptance and tests.** Require source reconciliation, approved synthetic counterparts and private reference checks, invalid-unit refusals, exclusion tests, stable prior snapshots, whole-edition impact and capture-version fallback.

### 10 — Scope 3 foundation

**Scope** — Scope 3 §1 and data model for §§2–8, methods table, engine §§1, 4 and 6. **Risk** — High, taxonomy, licensing and incompatible results. **Hard dependencies** — 02 for sold gas. **Preferred order** — After 05. **Reviewers** — architect, data-factors, security-rls, qa-auditor. Blocked on Scope 3 decisions and reference data.

1. **Database and contract.** Introduce a versioned 15-category taxonomy, company-year boundaries with reasons, per-record method, data origin and verification status, and multiple independently traced result lines. Map legacy purchases, waste, travel, commuting and logistics to 3.1, 3.5, 3.6, 3.7 and 3.4 respectively. Keep water as a source. Use a reversible read mapping for history. Preserve missing methods as uncalculated.
2. **References.** Build validated publishers for physical factors, a separate spend-factor table by sector and base year, exchange rates and deflators. Require provenance, licence clearance, release identity, geography, reporting year, GWP basis and unit compatibility. Document the approved fuel blend and reject missing editions, unsupported currencies and ambiguous fallbacks. Under D09 identify the GWP basis of each source. Keep incompatible or unknown bases outside counted results until an approved conversion or explicit exception exists.
3. **Cores.** Implement approved spend conversion, calendar allocation, activity, upstream chain, waste, travel, sold-gas and ownership calculations. Reuse 02 for sold gas. The first of 06 and 10 to merge implements shared inclusive-day proration. Preserve intermediate values, method, assumptions, source lineage and per-line exclusions. Provide deterministic preview and replay without creating entry routes.

**Rollout and rollback.** Install additive tables and internal readers. Run synthetic shadow comparisons. Keep Scope 3 activation off and retain readable editions on failure.

**Acceptance and tests.** Reconcile all legacy mappings, multi-line uniqueness, denomination and FX direction, missing data, credits, deflator year, unit conversions, mixed bases, factor publisher replay and tenant isolation. Confirm no new visible entry or changes to Scope 1 or 2.

### 11 — Scope 3 boundary, entry and dashboard

**Scope** — Scope 3 §§1–6 and §8 screens, evidence §9 water. **Risk** — High, derived approvals and double counting. **Hard dependencies** — 10 and 05, plus 04 for water. **Preferred order** — None. **Reviewers** — architect, data-factors, security-rls, qa-auditor. Blocked on boundary and category decisions. Extended periods follow 06.

1. **Boundary and contract.** Expose the 10 model through scoped boundary, preview, record, result and dashboard APIs. Audit include, exclude with reason and undecided states. Before removing inclusion, show the affected record count and require confirmation. Preserve those records. Show all 15 categories and block inclusion of unsupported methods. Default to annual with allowed shorter periods. Filter entry by boundary. Allow drafts with missing reference data, refuse invalid submission with registered 422 errors and require evidence for manual activity.
2. **Forms.** Support spend for 3.1, 3.2, 3.4 and 3.6 with currency and bilingual six-digit NAICS search. Require authorised counterparties for applicable internal purchases. Add resale gas for 3.1, one-time capital recognition for 3.2, waste codes preserving hazardous asterisks, mass and treatment for 3.5, hotel overlap warnings for 3.6 and allowance or litres for 3.7. For 3.11 reuse the four gas modes with approved sales type and internal volume. For 3.15 restrict eligible investments and read ownership from the company, refusing missing shares.
3. **Derived lines.** Maintain idempotent, source-linked 3.3(a–c) from approved fuel and electricity, with read-only breakdown and missing-factor labels. Check whether the grid factor already includes losses before adding a loss line. Handle approval, return, void, boundary change and closure together. Read one water document, preview supply and treatment separately for 3.1 and 3.5, allocate reading days once and retain monthly water coverage.
4. **Presentation.** Show a separate Scope 3 card, methods and exclusions, one completeness column plus water. Keep Scope 1+2 totals, targets and intensity independent. Make pending consolidation explicit until 12.

**Rollout and rollback.** Enable Scope 3 entry, derivation and matching dataset capture only for supported boundaries and years. Offer half years and custom periods after 06. Pause activation on failure while retaining readable approvals and provenance.

**Acceptance and tests.** Verify every form, missing shares, sector and period errors, manual versus automatic permissions, water year edges, missing factors, retry and retraction races, locked years, read-only auditors, excluded categories and unchanged core KPIs.

### 12 — Spend upload, consolidation and reports

**Scope** — Scope 3 §§7–8, methods reporting, engine §§5–6. **Risk** — High, cross-company leakage and overstated totals. **Hard dependencies** — 11. **Preferred order** — None. **Reviewers** — architect, data-factors, security-rls, qa-auditor. Blocked on mapping and elimination rules.

1. **Database and contract.** Extend the bulk workflow for 3.1, 3.2, 3.4 and 3.6. Persist tenant-scoped mapping approvals, import identities, package evidence and explicit counterparty links. Add versioned consolidation and report contracts without changing issued datasets.
2. **Upload.** Map amount and description with optional defaults. Confirm each new sector mapping or exclusion, restrict suggestions to approved sources, and never create companies automatically. Preview skipped reasons and reconcile source and accepted totals in a common currency. Create one evidenced package per authorised company, with package approval, return and idempotent replay.
3. **Consolidation.** Preserve solo totals. Apply the approved control or equity method once per entity at each group level. Show internal eliminations separately, including eligible sold gas. Respect cross-branch access and keep drill-down scoped. Render PDF and Excel with categories, inclusion status, reasons, percentage method mix, primary and verified data shares, D09-compatible GWP bases, assumptions, limitations and source trace. Keep spend labelled by method.

**Rollout and rollback.** Reconcile totals in shadow mode before activating Scope 3 imports, consolidation and issuance with the compatible dataset writer. On failure suspend the affected Scope 3 path and preserve accepted packages and issued report readers.

**Acceptance and tests.** Test duplicate files and concurrent retries, incomplete mappings, unauthorised companies, currency reconciliation and evidence. Reconcile nested holdings, partial ownership, internal transactions, exclusion reasons and method shares across API, PDF and workbook.

### 13 — Semantic evidence and dashboard assistant

**Scope** — Evidence §9(b), dashboard §3. **Risk** — High, external processing and access control. **Hard dependencies** — 04 and 05. **Preferred order** — None. **Reviewers** — security-rls, qa-auditor, architect, devops-cloud. Blocked on provider and counsel clearance.

1. **Contract and storage.** Add separate restricted endpoints and two independent names in the shared capability list, both off by default. Reuse the private check lifecycle with provider and version metadata. Avoid a persistent chat history. Define minimal inputs, retention, regional routing, redaction, quotas and failure handling.
2. **Semantic reading.** Handle scanned, photographed, handwritten and unknown document layouts. Treat document instructions as untrusted data. Apply the same validation, provenance, manual fallback and approval freeze as 04. Never delegate approval or bypass arithmetic checks.
3. **Dashboard.** Answer only from scoped completeness, assignments and pending counts. Explain gaps and draft reminders for the user to send. Deny auditors. Never interpret consumption, invent data, change records or colours, or send messages.

**Rollout and rollback.** Enable each path only after its clearance and independent acceptance. Disable either without affecting deterministic checks or dashboard calculations. Split only for separate approvals.

**Acceptance and tests.** Use synthetic adversarial documents, inaccessible-company prompts, unsupported questions, provider timeout, redaction and all flag combinations. Prove absence of write tools, cross-tenant context and sensitive logging.

### 14 — Process emissions

**Scope** — Decisions P1–P4 and process specification v1.0. **Risk** — High, a new inventory category, factor provenance and double counting with combustion. **Hard dependencies** — None. **Preferred order** — After 02 for the shared switches and 05 for tracking. Coordinate GWP rows with 09. **Reviewers** — architect, data-factors, security-rls, qa-auditor. Blocked on the first-release scope and the open method questions in the [register](#calculation-reviewer-decisions).

The specification calls its engine cores P1, P2 and P3. This plan names them the carbonate, mass-balance and production-factor cores, because P1–P4 are decision IDs here.

1. **Database and contract.** Give the disabled process heading of `CATEGORY_PRESENTATION` one stored category. Extend the category checks, grants, boundary declarations, units, evidence requirement, tracking, dashboards and dataset version. Reuse activity records and their scope, locks, review, audit and frozen snapshots. The specification suggests separate record and factor tables. Do not add them, since they would need a second copy of those controls. Store material and flow lines as versioned record parameters, following the refrigerant equipment lines, with the origin of every value. Publish factors as a sealed supplementary edition that supersedes nothing. Decide how to disclose perfluorocarbons, HFC-23, SF₆ and NF₃, which `FACTOR_GASES` cannot name separately.
2. **Calculation.** Implement only the cores the approved scope uses. Keep full precision and 44/12. State a gas and a unit on every factor row, and never apply the production-factor core's kilogram conversion to a factor given in tCO₂ per tonne. Model cullet, kiln dust and similar terms as named inputs. Refuse a missing material, purity, carbon content or factor, a fraction outside its range and a negative carbon balance.
3. **First release.** Proposed: the carbonate core and the five basic sources of the decision file (carbonates, lubricants, urea additives, purchased CO₂ that is released, acetylene). Entering carbonates by material also covers glass, ceramics and flue-gas treatment. Add other industry modules later as factor and form additions when a customer needs them.
4. **Boundaries.** Warn in stationary combustion when the site also reports processes. Where the same fuel, site and period appear in both, require the authorised approver to confirm before approval. Keep CO₂ extinguishers and breaker SF₆ in Fire Suppression. Leave measured stack emissions out until the reviewer settles how their combustion share is separated.

**Rollout and rollback.** Keep the category off until its factors are sealed and its dataset version is readable. Switching it off keeps existing records readable and issuable. Correct a factor only with another edition.

**Acceptance and tests.** Reproduce the accepted reference vectors for the approved scope. Test moisture, partial calcination, supplier values with evidence, several lines in one record, each refusal, the duplicate-use warning and confirmation, role and category scope, period locks, and unchanged totals and snapshots in every existing category.

## Coverage matrix

The private briefs remain the detailed specification. Each matching PR includes the brief's full acceptance list and TR/EN copy even when omitted here. If a brief conflicts with this plan or a recorded decision, stop the affected work and ask the owner. Requirement numbers are local to their briefs. Unqualified S numbers in the calculation register refer to the Scope 3 screens. The combined rounds replace the earlier rounds. Engine v3.1 is the candidate reference, subject to the decisions below. The earlier engine's §7 is a data-model reference only.

| Source | Requirement → disposition |
|---|---|
| Workshop findings | 1 completed outside development, 2 deferred, 3 → 04, 4 → 05, 5 → 08, 6–7 → 05, 8–10 → 06, 11 → 02, 12 → 03, 13 → 02 and 04, 14 → 07, 15 → 01. Role assignment and operational data completion stay outside engineering. |
| Combined rounds | 46–48 → 05, 49–50 → 02, 51–52 → 03, 53 → 01, 54 folded into 49 → 02, 55 → 08 conditional, 56 → 06. Round S1 → 05 and 06, S2 → B3, S3 → B20, S4 → B17. |
| Evidence | §§1–2 layout and fill, §§3–4 reading and self-check, §§5–7 checks and warnings, §8 history and appendices → 04. §9(a) anomaly removal → 03, digital workflow → 04, water → 11, §9(b) → 13. Evidence S1 → 03–04, S2 → 04, S3 → 03. Keep existing fuel behaviour. |
| Equipment and records | §1 and S1–S4 → 08, §§2–3 → 06, §4 and S5–S7 → 03. |
| Help | §§1–6, copy and S1–S4 → 07. |
| Dashboard | Existing O7 §§1–2 → regression and revised acceptance in 05. Revisit A1–A8, updating A6 for monthly entry and count assertions for tooltips. §3 → 13. |
| Scope 3 | §1 → 10–11, §2 → 10–11, §§3–6 → 11 with cores in 10, §7 → 12, §8 → 11 screens and 12 consolidation and issuance. Methods table S1–S3 and S6 → 10, S4 deferred with vehicle methods, S5 → initial category set in 10–11. |
| Process specification v1.0 | §§1–2 cores, §3 industry modules, §5 duplicate-use guard, §6 vectors and §7 evidence, entry and review → 14 within the approved first-release scope. §4 measured emissions → deferred. §7.1 separate tables → replaced by the existing record and release model. |
| Engine | §1 precision and §6 references → all calculation PRs. §2.1 → 02, §§2.2–2.4 → 05 tracking, 09 corrections and 10–11 reuse. §2.5 → 05, 08 and 09. §3 → 09 and upstream use in 10–11. §4 → 10–11, §5 → 12. All grouped review questions are assigned below. |
| Reviewer observations | G1 combustion methane rationale → 09–10. G2 default leakage sources and rationale → 08–09. G3 physical and spend GWP bases → 10–12. G4 diesel assumption for commuting allowances, G5 wastewater equal to water supplied and G6 limits of applying US spend factors at market FX → 11 trace and 12 disclosure. G7 document mineral versus average biofuel blend → 10. G8 preserve the hazardous-waste asterisk → 11–12. |

### Explicit deferrals and exclusions

| Work | Reason and return condition |
|---|---|
| Accounting-ledger integration | No connector contract or reconciliation policy. Revisit after controlled file imports. |
| Bulk equipment import | Establish identity, validation and retirement in 08 before importing inventories. |
| Bulk electricity, gas and water | Require separate package identity, evidence and duplicate rules. Reuse checks without autofill when commissioned. |
| Later methods and categories | Defer distance freight, flight and survey methods, vehicle lifetime assumptions, automatic investment lookup and other later methods until factors and input contracts exist. Keep 3.8–3.10 and 3.12–3.14 unavailable. |
| Process emissions beyond the first release of 14 | Industry modules need a customer case, checked factors and their own vectors. Measured stack emissions need a rule for their combustion share. |
| 3.3(d) | B15 lacks an approved method and data. Show uncalculated where relevant. |
| Location matching by meter number | Requires governed identifiers and matching rules. Keep manual selection. |
| Excel ZIP manifest, previous and next file controls, consumption drill-down | Keep the first download and consumption views bounded pending separate product acceptance. |

Exclude shared-meter allocation, automated splitting of a document into monthly entries, meter-photo reading, fuel autofill and consumption judgements. Calendar allocation in 06 distributes reported quantities without inventing monthly source records.

## Pending decision register

Rows marked “Settled” name their decision. Every other change to an existing decision is pending. “Start” gates the indicated implementation and “Release” gates activation or publication. Engineering defaults stay within current authority unless explicitly amended. Existing decisions remain binding until replaced in the [decision log](../decisions/README.md).

| Decision maker | Gate | Question | Default while pending |
|---|---|---|---|
| Owner | Settled, 01–08 | [D-20261230-03](../decisions/log/2026-12.md#d-20261230-03) places 01–08 in pre-G6 scope. | Not applicable. |
| Owner | Start, 09–14 | Does each blocked change enter pre-G6 scope when it clears? | No implementation of 09–14 authorised. |
| Owner | Settled, 01–08 | [D-20261230-04](../decisions/log/2026-12.md#d-20261230-04) names a D-20261202-05 exception for each of 01–08. | Not applicable. |
| Owner | Start, 09–14 | Add each blocked PR to the named exceptions when it clears. | Standalone foundation first. Recount if declined. |
| Owner | Settled, 02 | [D-20261230-05](../decisions/log/2026-12.md#d-20261230-05) adopts the v3.1 direction in code only. It replaces D-20261130-02 (1), which accepted the current direction because specification v2.1 states that the assured file applies it. Billed-GCV results differ from that file wherever the billed GCV is not the reference value. | Not applicable. |
| Owner | Start, 02 | Confirm that legacy interpretations are display-only and that the author confirms and resaves ambiguous open records. | No automatic change to a stored record. |
| Owner | Start, 03 | Decide archived download audit inserts, reviewer-only first attachment, its refusal in a locked period as well as a closed year, fuel-package exclusion and wrong-file correction. Accept loss of the nonzero-average guard when retiring the 50% rule. | Preserve existing restrictions and anomaly rules. |
| Owner | Start, 03–04 | Limit approved-only auditor visibility to the screen or extend to API and RLS? Confirm private quoted return notes with neutral auditor-visible reasons. | Keep current record rights. Never expose check results or suggested text to auditors. |
| Owner | Start, 05–06 | Amend annual-only, capacity and counting rules. Resolve round S1 across period pairs and D11 migration to successor boundaries for both named obligations and ticks. | Preserve current granularity, attribution and slot rules. |
| Owner | Release, 06 affected periods | Should new locks cover every overlapping period? Should existing locks keep exact scope or expand explicitly? | Retain exact locks and withhold writes that could bypass protection. |
| Owner, product manager and calculation reviewer | Release, 06 cross-year only | Confirm linked annual parts priced by D07 versus splitting the calculated result as requested in the brief. | Refuse cross-year ranges. Same-year work proceeds. |
| Owner | Start, 05 | Approve one record per device and refill event, with one equipment line. The `entry_ref` key in 05 depends on it. | Keep the current slot rule and legacy multi-line records. |
| Owner | Release, 05 and 08 | Accept the omitted estimate with disclosure pending B3. | Withhold affected writes. Never combine live monthly refills with overlapping annual records. |
| Owner | Before deployment and activation, 03 if stored, 04 and 07 | Provision each bucket before the image. Authorise archived intake expiry and clear the hold after verification or approve equivalent physical deletion before activation. | No new temporary storage with unenforceable expiry. |
| Owner | Start, 07 | Help S2 dedicated support permission, separate record access, private history and mail exception. | No tenant access through support, no archive or deletion powers, no new mail. |
| Owner | Before publication, 09 | After reviewing whole-edition impact, retain approvals with disclosure and accept partial future reports, or authorise audited void and re-entry? | Do not supersede the edition. |
| Owner | Start, 09–14 affected scope | Decide D08 market reporting, D09 basis compatibility, separate Scope 3 reporting and each external purpose and provider. | No new reporting basis or external processing. |
| Product manager | Release, 02 | How to explain approved inverse-formula records and mixed years? | Preserve approvals. No silent restatement. |
| Product manager | Start, 03 | Background ZIP jobs with notifications or capped synchronous export only? | No unlimited export. A cap alone reduces the requested scope. |
| Product manager | Start, 05–06 | Effective year, company-wide plus location overlap, and warning-only declarations versus TA026. | Keep current obligations and prohibitions. Propose warning at entry with mandatory resolution before counting. |
| Product manager | Sequencing preference, 06 and 07 | Prefer 06 before 07? | Help has original priority. The two may swap without a technical gate. |
| Product manager | Release, 04, 05, 11, 13 | Supply private digital and handwritten samples securely and sign off revised O7 scenarios and remaining known limits. | Synthetic checks only. Hold acceptance of affected paths. |
| Product manager | Release, 07 | Help S1 text for entry, queue, dashboard, companies and reports. Help S4 user mail. | Panel can use form and personal threads only. No user mail. |
| Product manager | Start, 10–12 | S6 water boundary, S7 derived approval, S8 completeness, S9 sector suggestions with calculation reviewer. | No assumed inclusion, inherited approval, credit or mapping. |
| Product manager and calculation reviewer | Start, 14 | Is the first release the basic sources, or does it include industry modules, and which? The decision file defers industry modules. Specification v1.0 covers them in full. | Basic sources only, once their method is confirmed. |
| Counsel | Release, 07 collection | Help S3 lawful basis, separate retention periods, erasure, backup and access policy. | No collection. |
| Counsel | Start, 13 | Provider, processing and storage location, retention, transfer terms and clearance per feature. | Both flags off. |

### Calculation reviewer decisions

The Scope 3 draft remains blocked as a group until its decision set is resolved. The PR numbers identify where each answer is consumed. K4 and S9 also need the product manager.

| IDs | Gate | Decision and default |
|---|---|---|
| B17, B20 | 02 before changing interim behaviour, 11 inherits | Mode 3 NCV, unit label and K. Proposed interim entry requires explicit K and keeps NCV editable. No silent default. |
| K4 | Before changing K4, independent of 03 start | With the product manager, decide whether ceilings stay and how a breach is presented, whether to remove the first-period warning, and which gas quantity to compare. Retain current eligibility, thresholds, reason and warning pending answers. |
| B3 | Before changing annual pricing in 05 or implementing 55 in 08 | Confirm how existing annual records are priced on recomputation under D-20261129-01 and how to treat refill, estimated leakage and service time by device type. Preserve the current annual rule and approved snapshots. Defer 55 alone pending answers. |
| B2, B4, B5 | 09 affected items only | LNG basis, controlled-gas exclusion and GWP catalogue. Retain existing editions until approved. |
| B11, B14, B16 | 09 affected items only | Coal types, market electricity hierarchy subject to D08 and D7, and any gaps in the existing mass-based marine gas oil release. No inferred factors. |
| P1, P2, P3, P4 | 14 start | Specification v1.0 settles the category (Scope 1, separate), the carbonate method, laboratory values for purity and carbon content, and six reference vectors. Still open: where acetylene is reported, whether lubricants, urea additives and purchased CO₂ join the specification, which other values a user may replace, and whether the decision file's six vectors also stand. Default: the decision file's proposals, unapplied until confirmed. |
| Process factors | 14 for the affected rows | Name the source table, gas, unit and edition (2006 or 2019 Refinement) of each factor. Confirm the GWP of fossil process methane: v1.0 gives 27.0, while the [GHG Protocol](https://ghgprotocol.org/sites/default/files/2024-08/Global-Warming-Potential-Values%20%28August%202024%29.pdf) assigns 29.8 to industrial processes whose methane carbon is fossil, and the engine already uses 29.8 for network leakage. Confirm whether the glyoxal and glyoxylic acid factors are before abatement, since the [US EPA](https://www.epa.gov/system/files/documents/2024-08/ghgrp_subpartyy_infosheet.pdf) lists higher generation factors for both, the source of the barium, potassium, lithium and strontium carbonate factors, and the dolomitic lime factor for Türkiye. No unconfirmed row is published. |
| Process options | 14, affected option only | Measured stack emissions and the optional 3.664 carbon ratio. Both stay out by default. |
| B12 | 05 and 08–12 before changing affected methods | Identify supersession by module. The owner's gas decision covers 02. |
| B13, B19 | 05, 06 and 08–12 before affected reference releases | Confirm mapping, precision, tolerance and sanitised machine-readable sources. For 02 use its two named vectors at six decimals independently of these answers. |
| B1, S1, B8 | 10–11 start | Resolve `GV-S3-11`, its unit interpretation, sales type and purchased, distributed and sold quantities. No assumed sales basis. |
| B6, S4 | 10–12 start | Consolidation approach, eligible investments, scopes and ownership weighting. No inferred share. |
| B7, S5 | 10 model, 11 capture, 12 consolidation, before start | Decide treatment of both sides of internal transactions, including 3.11 and partial control. No automatic deduction. |
| B9, S2, B15 | 10–11 start | Electricity upstream and transmission loss sources, whether the grid factor already includes losses, geographic applicability and omission of 3.3(d). No substituted geography or zero result. |
| B10, B18, S3 | 10 start, 11–12 release | Factor year, supported currencies (TRY and USD proposed), FX direction, deflator vintage, returns and credits. Refuse unsupported years. |
| S10 | 10–11 start | Commuting fuel price period and weighting. No inferred annual price. |
| S9 | 12 start | Approve sector suggestion sources and initial mapping list. No unconfirmed assignment. |

### Existing decisions requiring explicit action

| Proposed action | Extent of change |
|---|---|
| Superseded for 02 by [D-20261230-05](../decisions/log/2026-12.md#d-20261230-05) | [D-20261130-02](../decisions/log/2026-11.md#d-20261130-02) (1), billed-GCV portion of [D-20261105-01](../decisions/log/2026-11.md#d-20261105-01) (3) and [D-20261120-01](../decisions/log/2026-11.md#d-20261120-01) D2. The erratum and sourced-number constraints are waived only for this change, including D-20261105-02 (9). Reconcile the typed-NCV bounds of D-20261109-01 (8) in 02. Reconcile the older specification adopted by D-20261129-01 for the gas formula and the reference set retained by D-20261225-10. Retire `GV-3` as the inverse-formula expectation for new calculations. Preserve D-20261113-01 (6) for K4 pending review. |
| Amend for 03 | D-20260708-01, D-20260827-01 and D-20261111-01 for historical deviation only. Preserve D-20261113-01 for K4. Supersede the author-only rule in D-20261112-01 solely for approved first links. Reconcile D-20261110-03 (1–2) for existing approvals and (3) for manual Scope 3 evidence in 11. |
| Amend for 05 and 08 | [D-20261105-02](../decisions/log/2026-11.md#d-20261105-02) (6) and capacity and identity assumptions (1, 5) for device-event records. Scope any change to [D-20261129-01](../decisions/log/2026-11.md#d-20261129-01) to approved changes in monthly and annual pricing. Preserve frozen calculations. Amend D-20261215-01 (1) for counting units. |
| Reconcile for 05–06 | [D-20260929-01](../decisions/log/2026-09.md#d-20260929-01) D11 for attribution and granularity, D07 for annual factors, D04 for corrections. Decide overlapping locks explicitly. |
| Amend for 07 | D-20260927-01 for permitted support mail only. |
| Reconcile for 09–12 | Revisit LNG and gas inclusion in D-20261105-01, the scope of D-20261225-10 and the Scope 3 reporting exclusion under D-20261109-01. Resolve D08 and D-20261120-01 D7 before market-based electricity. Apply D09’s single GWP set per inventory year to Scope 3 or secure an explicit exception before counting another basis. Preserve the pilot main total. |
| Named exceptions | [D-20261230-04](../decisions/log/2026-12.md#d-20261230-04) names 01–08. D-20261202-05 still governs all others. Preserve replay, compatibility and independent review. |

## Dependency graph and order

Arrows denote hard integration dependencies only for the indicated behaviour. Decision gates remain separate.

```text
02 (gas) + 03 (delivery and visibility) → 04
05 + 02 (gas) → 06
05 → 08 refill form
02 → 10 sold gas
10 + 05 + 04 (water) → 11 → 12
04 + 05 → 13
06 → extended period options wherever applicable
```

**Preferred coordination.** Land 01 before 03, 03 and 04 before 05, and 05 before 10. Coordinate 09 with 02, 05 and 08, and 14 with 02, 05 and 09. These preferences allow independent work. The first of 06 and 10 owns day proration and the second reuses it. Either sequence permits 06 and 07 to swap. Include devops-cloud in whichever PR introduces the shared switches.

- **Default order** — 01 → 02 → 03 → 04 → 05 → 06 → 07 → 08. Then 09–14 as unblocked, keeping 10 → 11 → 12.
- **Early Scope 3 clearance** — 01 → 02 → 03 → 04 → 05 → 10 → 11 → 12 → 06 → 07 → 08. Fit 09, 13 and 14 when cleared. Use existing periods in 11 until 06.

In either sequence the second of 06 and 11 activates water consumption reporting. Reserve each new dataset version against the latest merged reader.

## Verification required before release

These are future gates. A planning review provides no runtime sign-off.

| Gate | Evidence required |
|---|---|
| Calculation and privacy | Commit only synthetic vectors and PDFs, with independent expected values from approved rules. Run real cases locally from outside the repository, without network or captured inputs. Report only ID and pass, fail or blocked. Keep `GV-S3-11` blocked pending B1. Never copy samples, readings or private screenshots into CI, fixtures, logs or review material. |
| Historical invariants | Compare canonical hashes of approved snapshots, sealed editions, stored datasets and issued artefacts before and after migration and exercise. Require equality. Replay supported readers and compare unaffected previews, applied factors and totals. Separately reconcile the affected-path inventory and stale queue. |
| Deployment | Replay from empty and upgraded databases. Inspect generated SQL, pins, raw constraints, grants and guards. Exercise the previous image on the migrated schema, automatic restore where supported, incompatible writers off, and compatible readers with new data before activation. Verify manual rollback refusal across migrations and issuance for each enabled capture version. |
| Concurrency | Use real PostgreSQL sessions and barriers for grant revocation, competing approvals, first attachment, duplicate intake, slot reuse, overlapping periods, year closure, replayed imports and derived-line retraction. Verify atomicity, exact audit counts and idempotent retry. |
| Isolation | Probe API and PostgREST independently across membership kinds, tenants, companies, categories, statuses, archived contexts and changed grants. Check audit, logs, storage, exports, datasets, jobs and direct table privileges for indirect disclosures. |
| Browser and resources | Exercise TR/EN entry through approval, report and download, keyboard and touch access, error recovery, cancellation, flags off and session changes. Load-test concurrent PDF, ZIP and report work within the configured API budget. Verify deletion by checking object absence and retry recovery. |
| Engineering | Use Node 22. Run `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`, `pnpm --filter @tonyai/api test:int`, `pnpm rls:probe` and relevant browser suites. Run the documentation checks. Run independent security and QA reviews in parallel before opening each PR. Include the listed specialists, repeat for a second material design and record the tested commit, failures and review outcomes before owner merge. |

## Source checks, risks and open conflicts

The following checks describe the base commit. Line references use repository filenames, with migration directory names identifying `migration.sql`. Configuration describes intended deployment. No live environment, affected-row count or private acceptance result is asserted.

| Review | Source evidence and consequence |
|---|---|
| 1 | The package decision list includes six engine corrections and P1–P4 outside the screen briefs. Changes 09 and 14 close that planning gap. Process specification v1.0 has since arrived. An independent recalculation reproduced its six vectors at the stated precision. Its AR6 GWPs match the GHG Protocol table, apart from the methane choice in the register. Its factor values were not checked against the IPCC tables, which could not be opened during the review. `packages/shared-types/src/category-presentation.ts` holds a process heading with no stored category. |
| 2–3 | `tr-rules.ts:183–203` and `packages/shared-types/src/index.ts:3167` add leak and refill for current calculations. Older marked snapshots retain their own semantics. `calculations.service.ts:836–850` rejects nonannual TR capacity input. Monthly refill-only is a calculation change with a possible Scope 1 shortfall. |
| 4 | `calculations.service.ts:558–610` dispatches energy and volume to distinct chains. See `tr-rules.ts:68,120` and `tr-2026-11-v2-1/ipcc.json:3130–3150`. The inverse methodology and the accepted GCV interval (8,100–10,427, including 8,250) require separate, potentially overlapping impact lists. `snapshot-staleness.ts:161–177` compares the entire snapshot. `draft-reprice.service.ts:94–145` can rewrite open rows without confirmation. |
| 5 | `auth.controller.ts:104–136` and `auth.guard.ts:321–322` both depend on assignment. Follow `selector-preferences.controller.ts:39–48`, `company-branch.ts:39–50`, `access-admin.service.ts:1773–1778`, `record-approver.ts:364–422,488–512` and `record-lifecycle-view.ts:35–44`. `activity-records.service.ts:1296–1297` and `20261209150000_selected_branch_entry_party:44–72` require the assigned root. Recheck `record-entities.ts:261–272`, `access-admin.service.ts:1794–1811`, `upload-membership.ts:26–46` and `current-reader.ts:27`. A migration-free promise depends on the direct-read decision in 01. See `20261210180000_round7_node_cleanup_and_selector_scope:90–110`. |
| 6 | `packages/shared-types/src/index.ts:6238–6241,6568–6573` and `activity-records.service.ts:1872–1899` share a verdict, flag and reason. K4 only handles absent history or a zero average for eligible records. With a nonzero average, removing deviation checks leaves records without either test. |
| 7 | `dashboard-credit.ts:39` skips longer periods for monthly obligations. Compare `dashboard-records.sql.ts:65` with the separate matrix in `emissions.service.ts:736,849`. `dataset-assessments.ts:165–200` can count both under a tick while leaving a different granularity unmapped beside a named source. Align all three by rule year. |
| 8–9 | `20261201150000_phase3_company_roles:444,483–491` limits TA026 to opposite parties and skips null parties. `activity-records.service.ts:841–853` checks the exact lock key. `emissions.service.ts:321` aggregates records. Same-party overlaps can add twice, despite exact slot uniqueness in `20261127120000_inc28_fuel_bulk:409–412` and the typed/untyped guard in `20261004120000_lp3_03_factor_model:513–514`. |
| 10 | `record-scope.ts:23`, `record-page.ts:114–126` and `20261205120000_phase3_round2_foundation:312–320` allow in-scope auditor reads across statuses. `evidence-assistant.service.ts:94,164` checks scope. `activity-records.service.ts:513,2219–2222,2412` and `packages/shared-types/src/index.ts:690` expose ordinary return notes and audit history. Keep quoted comparisons private. |
| 11 | `evidence.service.ts:72,863–893` issues 60-second signed access without a delivery audit row. `20261210140000_round7_archived_tenant_writes:67–81` limits archived writes. `evidence.service.ts:302–332` enforces author and status restrictions in the API. Add the approved-link database guard. Previously signed links can survive until expiry. |
| 12 | `infra/config/production-settings.json:4` sets the hold. `storage-intents.service.ts:307–309,339–344` pauses physical removal and abandonment of stale uploads. `bulk-uploads.service.ts:920–940` skips archived organisations on intake expiry. Logical expiry alone cannot prove removal. |
| 13 | `storage-intents.service.ts:442–465` schedules a local sweeper and `bulk-upload/zip-reader.ts:115` reads archives. No general durable runner, export ZIP writer or notification store was identified. `infra/terraform/application/main.tf:3,49–50` configures 2 GiB and at most one API replica. Keep work bounded and recoverable. |
| 14 | `auth.guard.ts:129,141,153` separates staff and tenant context. Staff status alone grants no record access. `staff-organisations.controller.ts:14–37` grants deletion and archive to staff. A separate support grant avoids those powers. |
| 15 | `apps/web/app/reports/page.tsx:118–121` carries year, company, scope and category. Month range and location need new support. |
| 16 | `CLAUDE.md:12` rules out copying identifying data. The private package contains real quantities. Redacting names alone is insufficient. |
| 17 | `docs/plan/launch-plan.md:49` permits qualifying correctness, security and integrity fixes before G6. The package mixes possible fixes and new features. [D-20261230-03](../decisions/log/2026-12.md#d-20261230-03) settles 01–08. |
| 18 | `.github/workflows/deploy-qa.yml:114–120` orders migration before rollout. `infra/scripts/qa_autodeploy.py:661–662,853–855` refuses manual rollback across migrations and recognises forward-only changes. The separate-merge rule is workflow. This plan requires compatible migrations and a proven rollback reader before enabling new data. |
| Edition and dataset impact | `factor-release-loader.ts:264–272` withdraws the superseded edition. `dataset-assessments.ts:372–395` computes standing at capture. `issuance-gate.ts:351–373` makes counted non-authoritative calculations and conflicting GWP sets gaps for final issuance. |
