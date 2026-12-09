# Open questions — Phase 3 Round 6 PR 3

**Phase 3 Round 6 PR 3 follow-ups (2026-12-09; item 41, the horizontal company chart, PR #434; implemented by Codex and reviewed by Claude Code after merge; filed per the pre-pilot rule).** #434 changes the web only: no API contract, migration or image binding beyond the web. It fixed its own review findings before merge (`441b7937`: the sector group lists in the company form and the chart refresh after a group is created). What follows was not a correctness, security or data-integrity defect. The points where the screen differs from the owner's Round 6 brief are listed for the owner's ruling before QA files them.

## Differences from the Round 6 brief

**Ruled 2026-12-09 ([D-20261209-02](../../decisions/log/2026-12.md#d-20261209-02)):** the location wording is fixed, the chart now says "konum"; the other three are accepted as built.

- **Location wording.** A card reads "{count} lokasyon"; the side panel and the brief say "konum".
- **Folded branch.** A folded card reads "{count} gizli" (every hidden descendant company); the brief shows "+5".
- **Retired locations counted.** The card's count includes retired locations, because `GET /company-tree` returns them; the brief asks for the company's own locations.
- **Retire label.** The panel action is "Kullanımdan kaldır"; the brief says "pasife alma".

## Usability (deferred in #434's description)

- **Wheel.** The mouse wheel always zooms and blocks page scrolling while the pointer is over the chart.
- **Camera.** Folding, unfolding or a data refresh re-fits the chart instead of keeping the view.
- **Sector group feedback.** Creating a group shows no success message, and the group form also appears on Users › Company tree.
- **Group panel.** A sector group's own panel does not list its member companies; they appear under the holding's "Alt şirketler".

## Carried from [PR 1](2026-12-09-phase3-round6-pr1.md)

- **Palette size.** The twelve slots are still fixed separately in the database and in the web's `chartPalette`; `@tonyai/shared-types` has no shared constant.
