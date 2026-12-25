# Open questions — Phase 3 Round 6 PR 3

**Phase 3 Round 6 PR 3 follow-ups (2026-12-09; item 41, the horizontal company chart, PR #434; implemented by Codex and reviewed by Claude Code after merge; filed per the pre-pilot rule).** #434 changes the web only: no API contract, migration or image binding beyond the web. It fixed its own review findings before merge (`441b7937`: the sector group lists in the company form and the chart refresh after a group is created). What follows was not a correctness, security or data-integrity defect. The differences from the owner's Round 6 brief are ruled ([D-20261209-02](../../decisions/log/2026-12.md#d-20261209-02)); the palette size is under [PR 1](2026-12-09-phase3-round6-pr1.md).

## Usability (deferred in #434's description)

- **Wheel.** The mouse wheel always zooms and blocks page scrolling while the pointer is over the chart.
- **Camera.** Folding, unfolding or a data refresh re-fits the chart instead of keeping the view.
- **Sector group feedback.** Creating a group shows no success message, and the group form also appears on Users › Company tree.
- **Group panel.** A sector group's own panel does not list its member companies; they appear under the holding's "Alt şirketler".
