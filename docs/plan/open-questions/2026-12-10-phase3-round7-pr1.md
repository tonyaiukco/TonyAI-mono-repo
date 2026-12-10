# Open questions — Phase 3 Round 7 PR 1

**Phase 3 Round 7 PR 1 follow-ups (2026-12-10; items 42 and 45, contracts and schema, PR #438; implemented by Codex and reviewed by Claude Code before merge; filed per the pre-pilot rule).** The review's F1 (platform history could not say which organisation was deleted) was fixed before merge by the owner's ruling [D-20261210-02](../../decisions/log/2026-12.md#d-20261210-02), and F2 (missing verification evidence) was closed with the full CI, integration and repeated probe runs. What follows was not a correctness, security or data-integrity defect.

## Owner question before PR 3

**Ruled 2026-12-10 ([D-20261210-04](../../decisions/log/2026-12.md#d-20261210-04)):** personnel invite the first customer masterkey; implemented in #442 and #448.

- **The first customer masterkey of a personnel-created organisation (F4).** `POST /organisations` today requires a selected organisation where the caller is a masterkey, and makes the creator the new organisation's masterkey. Personnel hold no tenant membership ([D-20261210-01](../../decisions/log/2026-12.md#d-20261210-01)), so PR 3 must replace both assumptions. How the first customer masterkey is chosen and provisioned (an invitation from the staff screen, or another path) is the owner's decision; PR 3 tests independent staff authority, the customer bootstrap and idempotent retries.

## Review nits

- **One SQLSTATE for two guards (F3).** `claim_organisation_identity` (a retired id) and `organisation_identity_fixed` (an id change) both raise `TA035`. Only the first can fire on the creation path today, but a later handler catching `TA035` could not tell them apart; a separate code for the id change would.
- **Error registry comment (F5).** The seven new codes in `DOMAIN_ERROR_STATUS` sit between the doc comment of `organisation_not_found` and its key, so that comment now reads as the description of `current_organisation_hide_forbidden`.
- **Unexported presentation types (F6).** `projectCategoryPresentation` answers `PresentationScope[]`, but `PresentationNode` and `PresentationScope` are not exported, so a consumer cannot name them.
- **Unpinned CHECK (F7).** `platform_organisation_events_action_check` is not pinned in `INTEGRITY_CHECKS`, unlike the other CHECK constraints the guarantees rest on.

## Carried to PR 3 (from PR #438's description)

All five were implemented in #442–#448 (Round 7 PR 3).

- The authorised deletion mechanism: `organisations_delete_owner_only` still refuses the runtime role.
- The staff check on every staff route, independent of membership.
- A transaction-time re-check for inventory written after the preview.
- Each platform event written in the lifecycle operation's transaction, with the persisted legal name.
- `creator_id` set on creation, and the creators of nodes opened during the rollout window resolved from proven creation events only.
