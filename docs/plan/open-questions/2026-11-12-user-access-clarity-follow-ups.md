# Open questions — User access clarity follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1963–1967 at tag planning-file-final; only relative link targets were recomputed. -->

**User access clarity follow-ups (2026-11-12, `uat2-user-access-clarity`'s `qa-auditor` seat; filed per the pre-pilot rule):**

- **A failed subsidiary read on `/users` misleads:** if `GET /subsidiaries` fails after the users list loads, a Data Entry row shows only "+N more" and the access picker says the parent company has no subsidiaries. An error toast is shown and saving re-sends the grants unchanged, so nothing is lost; a "could not load subsidiaries" state would be clearer.
- **The full grant list is only a hover title:** past three names, the rest of a Data Entry user's subsidiaries are in the access cell's `title`, which keyboard and touch users cannot reach (the edit access dialog does show every ticked subsidiary). A popover or an expandable cell would serve them.

