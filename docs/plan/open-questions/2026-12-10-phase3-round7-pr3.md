# Open questions — Phase 3 Round 7 PR 3

**Phase 3 Round 7 PR 3 follow-ups (2026-12-10; item 45, the organisation lifecycle, PRs #442–#445, #447 and #448; implemented by Codex, #448 reviewed by Claude Code in two rounds before merge; filed per the pre-pilot rule).** #448's review findings (1–12, then R1–R4) were fixed before merge; the owner's rulings taken on the way are [D-20261210-04](../../decisions/log/2026-12.md#d-20261210-04). What follows was not a correctness, security or data-integrity defect.

## Hosted QA

- **No personnel on QA.** `platform_staff` is empty after the migration, writable by the database owner only, and no seed, CLI or runbook adds a row. Until the owner adds one, the staff organisation screen is unreachable on QA and QA cannot retest item 45's staff half. A runbook step (owner-run, read back after) would make this repeatable for the pilot.
- **The test organisation (item 45.6).** The test organisation that carries the customer's group name (written here as "EXAMPLE HOLDING") stays on QA until the owner deletes it: through the staff screen once a personnel row exists, with its verified UUID and a fresh deletion preview; the deletion is written to the platform history.

## Deferred in #448's description

- **Staff page states.** The staff organisation page's loading and error presentation is minimal.
- **Selector preference failures.** When hiding or restoring a selector entry fails, the selector fails closed and offers a retry; no richer recovery.
- **Language select.** The first-customer invitation uses the browser's native select for the language, not the design system's.
- **Unused blocker rendering and legacy codes.** Some deletion blocker renderings are unused, and compatibility with the legacy error codes is kept rather than retired.

## Rollout note

- **Mixed-version window.** The migration runs before the API image; during a rollout an older API without the audit context is refused when deleting a node with removable setup. Retrying from the new revision succeeds. Relevant to every future rollback image.
