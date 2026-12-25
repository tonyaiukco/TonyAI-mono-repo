# Open questions — Specification v2.1 follow-ups

<!-- Moved from docs/roadmap_docs/project_status_roadmap_phases.md lines 1694–1703 at tag planning-file-final; closed entries were removed on 2026-12-25. -->

**Specification v2.1 follow-ups (2026-11-29, `calc-engine-v2-1-conformance`, the review pass; filed per the pre-pilot rule):**

- **The staleness class a composition change reports** (`architect` P3-1): it compares as `input`, the class documented for a direct writer's rewrite, so the K11 log line reads like tampering. Log only.
- **The composition card's default for a company priced through a site of another geography** (review of `fbe36698`, P3): the card reads the default in the company's geography, the engine in the site's, so a non-Türkiye company's Türkiye site is priced at 0.7409 / 0.92 while the card says no default. The figure is right; the card's wording waits until after the pilot.
- **`draft-reprice` reads every open and in-review record of every organisation** with its full snapshot (`architect` P3-4): fine at QA's size; a cursor or a geography filter before production.
- **The external reviewer's list gains the erratum values** as specification v2.1 gives them (R-410A 2,255.5, SF6 24,300, R-600a 3.0, R-123 77.0, R-1234yf 1.0 written `R-134yf` — confirm the reading —, FK-5-1-12 0.114), the default composition 0.7409 / 0.92, and a plausibility range for a company's composition.
