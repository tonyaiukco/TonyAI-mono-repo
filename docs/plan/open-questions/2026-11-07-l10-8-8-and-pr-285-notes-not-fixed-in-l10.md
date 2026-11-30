# Open questions — L10 8.8 and PR #285 notes not fixed in L10

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 2061–2070 at tag planning-file-final; only relative link targets were recomputed. -->

**L10 8.8 and PR #285 notes not fixed in L10 (2026-11-07; filed per the pre-pilot rule):**

- **Mail deliverability:** invitation and reset mail from the Azure-managed ACS domain lands in Gmail's spam folder (delivered, per ACS's metric). A verified custom sender domain (SPF/DKIM/DMARC) before the pilot. **Closed 2026-11-10 (LP2-04 cutover):** invitation and reset mail from `no-reply@tonyai.io` arrive in the inbox with SPF, DKIM and DMARC `pass` (owner's report).
- **LP2-04 review follow-ups (2026-11-09, `security-rls`, `devops-cloud`; none blocking):**
  - **DMARC.** Moving DMARC from `p=none` to `quarantine` once `dmarc=pass` has been seen. `dmarc=pass` was seen on the cutover's reset and invitation (2026-11-09/10); the move is the owner's call.
  - **SPF.** Settled: ACS did not verify with `~all`, and the owner chose `-all` (Decisions 2026-11-10).
  - **Tests and local auth.** Settled: the standard test records results with `DisableLocalAuth` (every result since step 2 passed, in the workspace's `AppAvailabilityResults`).
- **The Emissions trends warning** counts every category and scope, ignoring the chart's category filter (warns more, never less).
- **Cosmetic:** the TR "read as" note prints `1234,5` without grouping; the Review Queue sheet's labels and buttons sit flush against its left edge.

