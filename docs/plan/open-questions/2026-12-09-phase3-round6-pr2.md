# Open questions — Phase 3 Round 6 PR 2

**Phase 3 Round 6 PR 2 follow-ups (2026-12-09; OpenSpec `phase3-round6-descendant-access-and-review-routing`, PRs #429, #431 and #432; implemented by Codex and reviewed by Claude Code; filed per the pre-pilot rule).** The reviews' material points were fixed before merge: #429 added branch reads for the remaining company inputs and inventory declarations (`c6012c28`, `bf139391`) and corrected the security text; #432 added the routing tests for task 4.2 (a reviewer author, a grandparent receiver past an unstaffed parent, a receiver that loses its last reviewer), documented `REVIEW_ANCESTOR_ROUTING`, gave the location rename refusal a stable code and the `access_changed` message a retry sentence. What follows was not a correctness, security or data-integrity defect.

## Activation

- **The routing switch is off on QA.** `ci165-2` serves the receiver-aware readers with `review_ancestor_routing` unset, so fresh attempts still go to the owner company. The owner turns it on with a fresh release ID after QA has checked a queue, a badge and a decision on a pending owner assignment ([runbook](../../../infra/runbooks/11-qa-hosted.md)). After that, every rollback image must read stored receivers, even with the switch off again. **Done (2026-12-09):** the owner turned it on; the active API revision `ci167-1` carries `REVIEW_ANCESTOR_ROUTING=true`.
- **Browser flows outside CI.** The Chromium flows for the Ahlatcı fixture, the selected reviewer's approval, the API refusal of other deciders and the masterkey queue ran locally only (#432's description); `e2e.yml` is dispatched by hand and has not run on `4de1c048`.

## API

- **Fail-fast locks.** `lockHierarchy` and `lockReviewAuthority` take shared try-locks. A super admin's write or any review decision, a masterkey's included, answers 409 `access_changed` while a tree write or an access administration write holds the organisation's lock, instead of waiting for it. The web asks the user to refresh and try again; the frequency on QA is unmeasured.
- **Shared refusal wording.** `access_changed` now reads as a retry for every flow that returns it, the access administration screens included, where the earlier wording named a change to that person's access.
- **Generic rename code.** A location rename by a super admin answers 403 with the generic `forbidden` code and an English sentence. The form makes the name read-only for everyone but a masterkey, so only a direct API caller sees it.

## Database

- **Receiver index (carried from [PR 1](2026-12-09-phase3-round6-pr1.md)).** `review_assignments(receiving_subsidiary_id, organisation_id)` still has no index. Queue and badge filters now read the receiver, and a company delete scans the table for its `NO ACTION` key.
