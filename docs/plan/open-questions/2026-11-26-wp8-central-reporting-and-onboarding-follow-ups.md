# Open questions — WP8 central reporting and onboarding follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1762–1776 at tag planning-file-final; closed text reduced 2026-12-30, full text at 08f57e64. -->

**WP8 central reporting and onboarding follow-ups (2026-11-26, `inc26-central-reporter-onboarding`; filed per the pre-pilot rule):**

- **WP9 (INC-2.8 §5), a bulk file's reporting entity when the uploader has none** — closed 2026-11-27 by C11: the record's own company.
- **INC-2.6 §7.3 — a standard user's first screen.** The text reads "Login → … → veri girişi"; this package moves no role's landing page. The owner's reading to give.
- **C3's consequence for the owner's ruling:** "period" is the stored granularity, so a company user's monthly January–March records and a central reporter's quarterly Q1 record for the same category can both stand, and Q1 is counted twice. The architect seat named it; the documents do not decide it.
- **A refusal can in principle word two sides under one `side`** (`singleEntryConflicts` can answer both; `assertSingleEntry` takes the first). Unreachable today — the same write's main row is always consistent already — a contract weak spot, not a defect (architect, P3-5).
- **Rollback to the previous image after a first grant** can re-categorise one grant row in place, withdraw a reporter's main company or delete a main company with no record; TA025 then refuses that reporter's records (unworded) until a main company is assigned again. No data goes wrong (architect, P3-3; design "Migration Plan" 4).
- **A role written outside `setRole`** (security P3-4): TA024 judges access rows only, so an owner-connection role change of a stray grant holder can leave both parties open at a company. The API's one path withdraws every row (design Risks).
- **The previous image after a first grant** (security P3-3): its access editor treats grant rows as ordinary rows in a super_admin's scope — "only the masterkey changes a grant" is the new image's rule. A rollback runbook note, with the architect's P3-3 above.
- **A super_admin learns that an account holds a grant** (security note): editing a central reporter's main company can answer `central_reporter_needs_main_entity` or `standard_user_single_company`, never which companies.
- **Submit on the access at the write** (security reviews of the owner-review rounds): a create and an edit re-read the author's profile and access inside the write (C10); `submit` and bulk submit still judge the category on the access read at request start, so a submit racing a withdrawal can pass, and recall, draft delete and void judge the request's role. The documents ask for the write rule (C10 names the write); whether a submit counts as one is the owner's call.
- **A super_admin invitation with no company** (owner review of WP8): the wizard's step 6 asks for one or more companies (§7.1), but `POST /users/invitations` still accepts a super_admin with an empty list, as the users screen always has. Whether the API should refuse it too is the owner's call.
- **The registered root's geography** (left to this package by WP7's RD10): no document asks for a rule in the wizard; registration writes `TR`, which is priced.
- **Web component tests.** The tasks asked for component tests of the grant dialog, the access editor and the onboarding gate; `apps/web` has no component-test runner (Vitest in a node environment, `lib/**/*.spec.ts` only — a deliberate earlier decision). The decisions are tested in the view models (`lib/users-view.ts`, `lib/onboarding-view.ts`) and the rendering in e2e (`central-reporter.spec.ts`, `onboarding-wizard.spec.ts`). Adding jsdom and a testing library is the owner's call.

