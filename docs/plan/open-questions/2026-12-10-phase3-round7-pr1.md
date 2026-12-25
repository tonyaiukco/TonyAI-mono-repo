# Open questions — Phase 3 Round 7 PR 1

**Phase 3 Round 7 PR 1 follow-ups (2026-12-10; items 42 and 45, contracts and schema, PR #438; implemented by Codex and reviewed by Claude Code before merge; filed per the pre-pilot rule).** The review's F1 (platform history could not say which organisation was deleted) was fixed before merge by the owner's ruling [D-20261210-02](../../decisions/log/2026-12.md#d-20261210-02), and F2 (missing verification evidence) was closed with the full CI, integration and repeated probe runs. What follows was not a correctness, security or data-integrity defect.

## Review nits

- **One SQLSTATE for two guards (F3).** `claim_organisation_identity` (a retired id) and `organisation_identity_fixed` (an id change) both raise `TA035`. Only the first can fire on the creation path today, but a later handler catching `TA035` could not tell them apart; a separate code for the id change would.
- **Error registry comment (F5).** The seven new codes in `DOMAIN_ERROR_STATUS` sit between the doc comment of `organisation_not_found` and its key, so that comment now reads as the description of `current_organisation_hide_forbidden`.
- **Unexported presentation types (F6).** `projectCategoryPresentation` answers `PresentationScope[]`, but `PresentationNode` and `PresentationScope` are not exported, so a consumer cannot name them.
- **Unpinned CHECK (F7).** `platform_organisation_events_action_check` is not pinned in `INTEGRITY_CHECKS`, unlike the other CHECK constraints the guarantees rest on.
