# Open questions — r004 rollout and migration compatibility

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2098–2099 at tag planning-file-final; only relative link targets were recomputed. -->

**r004 rollout and migration compatibility (2026-11-02; #263/#264):** Drain downtime of approximately 2 min 40 s does not guarantee exclusivity; decide the pilot strategy under LP5-03, with no implied choice implemented here. Every migration must accommodate old code running for roughly one minute. Paused qa_* has independent drain/readback and may need equivalent changes after resumption; qa_readback.py:68 retains the same null-secret bug. No paused-path execution/change now. #264 settle has not been exercised by a real deployment; first rollout validation is next release. --verify-only never waits and may transiently fail immediately after apply. Transport spelling/probe ordering are known cosmetic plan drift, not evidence a new apply is needed. A4D1 overlaps rollout and has no API release attribution; preserve unexplained DB history.

