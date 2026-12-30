# Open questions — Phase 3 Fixes v3

**Phase 3 Fixes v3 follow-ups (2026-12-04; the QA team's 17-item list, implemented by Codex as #400–#407 and reviewed by Claude Code, [D-20261204-01](../../decisions/log/2026-12.md#d-20261204-01); filed per the pre-pilot rule).** These are the review notes that the pull request which raised them did not fix. Each keeps its review identifier and was checked again on `main` at `06017e2e`. Every finding (F) of every round was fixed before its pull request merged, F1–F3 of #407 included. QA's real-file tests, now T1–T11 ([D-20261225-06](../../decisions/log/2026-12.md#d-20261225-06)), are finished by the owner's statement ([D-20261230-01](../../decisions/log/2026-12.md#d-20261230-01)); no result was given, so no pass is recorded.

### Items 01–05 (#401–#404)

- **#402/#403 N4 — `rls:probe` cannot tell the saved mapping read policies apart.** entry@'s only central reporter grant holds every category (`scripts/rls-probes.mjs:1354-1356`), and the probe's one narrowing moves the whole grant to Electricity (1424-1431). So the probe has no reporter with Mobile Combustion at one company and only Electricity at another. Only `apps/api/test/int/bulk-schema.int.spec.ts:1385-1394` covers that case.
- **#404 N1 — The last masterkey's refusal is asserted only by its code.** `last_masterkey` has catalogue text (`apps/web/messages/tr/errors.json:81`), but no web or e2e test shows it on screen.
- **#404 N2 — `record_changed` after a concurrent approval is not asserted in Turkish on screen.**
  - `e2e/review-queue.spec.ts:850-870` checks only the code at the API.
  - `e2e/review-queue-races.spec.ts:246-248` asserts the English text only when the screen's request loses.
  - `e2e/fuel-batch-review.spec.ts:343` asserts the English text for packages.
  - Nothing asserts the Turkish text of `record_changed` (`tr/errors.json:49`).
- **#404 N3 — There is no notifications screen.** That a notice belongs to the selected company is proven only through the Dashboard's action items (`e2e/rbac-tenant.spec.ts:370-397`).
- **#404 N4 — A central reporter grant carries no year, and its audit row names no boundary version.**
  - Unticking a category at the inventory boundary later does not withdraw a standing grant. `apps/web/lib/central-reporter-assignment-view.ts:128-129` keeps the grant, and `apps/api/src/inventory-boundary` never reads grants.
  - The audit rows (`access-admin.service.ts:1066-1072`, `1166-1181`) hold the company, kind, role and categories, but not the boundary version that authorised them.
  - The grants already on hosted QA were not inspected.
- **#404 N5 — Edit mode opens a blank company select when the record's company and category pair was withdrawn.** Data Entry sets the record's company (`apps/web/app/data-entry/page.tsx:1467`), but the options leave out the withdrawn pair (`apps/web/lib/entry-categories-view.ts:142-146`). The API refuses the edit anyway.
- **#404 N6 — A company in a standing grant that no longer holds records blocks every save of the grant.** The dialog still offers the company (`central-reporter-assignment-view.ts:197-201`), and the API refuses it with `subsidiaryNotAssignable` (`access-admin.service.ts:376`, 1012) until it is unticked.
- **#404 N7 — The `pairsRemoved` warning has no test and no `data-testid`** (`apps/web/components/users/central-reporter-dialog.tsx:417-423`).

### Items 11–14 (#406, #405)

- **PR 3 N2 — Only an e2e test covers the expired-preview step on the web.** The 409 `bulk_preview_required` handler (`apps/web/components/bulk-upload/bulk-upload-box.tsx:137-141`) and its reducer case (`apps/web/lib/bulk-flow-view.ts:239-240`) have no unit or component test. Only `e2e/bulk-upload.spec.ts:317-327` covers them.
- **PR 3 N4 — Two overlapping uploads sent at the same time give one of the uploaders a 409.** The advisory lock is keyed by the file's hash (`apps/api/src/bulk-uploads/bulk-uploads.service.ts:509`), so it does not serialise two different files. The later insert meets `ON CONFLICT … DO NOTHING` (803), and the send answers 409 `bulk_preview_required` (807) and rolls everything back. If the other upload committed first, the allocation token check (529) answers the same 409. A fresh preview then shows those rows as repeats. Nothing is counted twice.
- **PR 3 S2 — A saved "out of scope" answer gives way to a later exact match ([D-20261204-02](../../decisions/log/2026-12.md#d-20261204-02)).**
  - The recognised entity is returned before the saved answer is read (`apps/api/src/bulk-uploads/entities.ts:179`, 181-182).
  - The Values step shows recognised values as text, with no control (`apps/web/components/bulk-upload/step-values.tsx:230-242`). Correcting the saved answer in Saved mappings has no effect on that name.
  - The accepted risk: a location registered under a name that was meant to stay out of scope pulls that name's rows into its company's package, until the approver returns the package.

### Items 15–16 (#407)

- **#407 N1 (PR 3 N3) — A stale-preview refusal drops the held evidence without saying so.**
  - After a 409 `bulk_preview_required`, the client clears the held files (`bulk-upload-box.tsx:139`) and goes back to the values step. The fresh preview asks for evidence again for each package.
  - The toast says only "Review the current upload preview before sending." (`apps/web/messages/en/errors.json:178`).
  - The e2e 409 case (`e2e/bulk-upload.spec.ts:317-327`) holds no files, so nothing tests the clearing.
- **#407 N2 — Only a unit test covers T6's "an unknown company name in three rows is asked once".** That test is `apps/api/src/bulk-uploads/plan.spec.ts:313-330`. The e2e test asks a brand that appears in one row (`e2e/bulk-upload.spec.ts:186-189`).
- **#407 N3 — No e2e test checks the package card's out-of-scope row count.** The card renders it (`apps/web/components/fuel-packages/package-card.tsx:124`), but no spec names `card.outOfScope`. `e2e/bulk-upload.spec.ts:280` checks the skipped label, and `e2e/fuel-batch-review.spec.ts:218` checks "Skipped: 1 row". At review time the gap looked narrower (asserted by label only); on `06017e2e` it is wider.
- **#407 N4 — `createBulkPrincipal` can create an account with no access and not complain.** An empty `memberships` array, or a `from` that the model account does not hold, inserts zero access rows without failing (`e2e/helpers.ts:2074-2081`). Only the profile insert is count-checked (2073).
- **#407 N5 — `docs/development/testing.md` does not mention `e2e/bulk-shared-evidence.spec.ts`,** neither in its bulk upload paragraph nor in its spec table.
- **#407 N6 — Unverified: the CI HTML report may list the disposable password.**
  - `e2e/bulk-shared-evidence.spec.ts:14` turns traces off. Failure screenshots show the password field masked.
  - The HTML reporter runs only under CI (`playwright.config.ts:114`). Nobody checked whether its step list shows a `fill` value; no CI report of this spec was inspected.
  - If it does, the exposure is small: the account exists only on a local, disposable stack and is deleted when the test ends.
- **#407 N7 — No screen test covers the package evidence picker's CSV refusal.** Only `addHeldFiles` is unit-tested (`apps/web/lib/held-evidence.spec.ts:39-45`), not its call with `PACKAGE_EVIDENCE_MIME_TYPES` (`apps/web/components/bulk-upload/step-preview.tsx:62`). The server refuses CSV package evidence on both package routes, and a unit test covers that.
- **#407 N8 — Only the integration test covers the lookup of number-only digests.** No unit spec covers `markRepeats`, which also looks up the number-only digest (`bulk-uploads.service.ts:749-768`, 754). Only `apps/api/test/int/bulk-upload-flow.int.spec.ts:406` covers it. A unit test with a stubbed `$queryRaw` would catch both mutants the review built here (the lookup dropped, and the legacy key cut short).
- **#407 N9 — Resolved.** The entry "What an uploader learns (9.10)" in [Phase 3 memberships and bulk upload](2026-12-01-phase3-memberships-and-bulk-upload.md) now records the header-qualified key of [D-20261204-03](../../decisions/log/2026-12.md#d-20261204-03).
- **#407 N10 — The accepted consequence of option C ([D-20261204-03](../../decisions/log/2026-12.md#d-20261204-03)).**
  - Two companies whose files use the same record-number header with independent numbering (for example "Fatura No" 1, 2, …) collide, and the later row is skipped as a repeat. This under-counts. It happens within one file (`plan.spec.ts:222-228` expects `send`, then `repeat`) and against stored rows.
  - A row stored before #407 blocks its number under any header.
