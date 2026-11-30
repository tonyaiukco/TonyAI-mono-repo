# Open questions — Go-Live Readiness Review Rev.3 against the repository

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1685–1693 at tag planning-file-final; only relative link targets were recomputed. -->

**Go-Live Readiness Review Rev.3 against the repository (2026-11-30, Claude Code's audit at `fd875796` with code-review-graph; filed per the pre-pilot rule):** `docs/uat/v4/TONYAI_GoLive_Readiness_Review.md` is met in code for B1–B5 and S1–S18, apart from what later owner rulings changed (tanker declarations per delivery, the golden-invoice gate on QA's run, the refill sum of specification v2.1, a gross kWh gas bill still converted). Left:

- **The real-file acceptance (§4):** A1–A15 and the reader's gate on the 27 golden invoices plus a shared one have no recorded result; recorded when QA reports.
- **O7, the dashboard's AI reader and a more traceable dashboard** (review §7, decision 7): not tracked before this entry; the owner elaborates; outside the pilot unless the owner says otherwise.
- ~~**The BOTAŞ GCV correction's direction** (review §6, flagged 2026-11-16): specification v2.1 (§1 row 3, §2.2 A) states the assured file applies `8,250 × 9,155 / GCV` on all 1,991 rows, which the engine does; closing the review's confirm is the owner's word, and the external reviewer's entry below stays until then.~~ → **closed** (owner, Decisions 2026-11-30 (second) (1)).
- ~~**The BUG Report v4 still reads 126.00 t** for the FM200 refill vector (lines 38 and 72, "refill if known, else estimate"); specification v2.1 restored the sum (129.60 t, Decisions 2026-11-29). It is the owner's original: corrected by the owner, or read as superseded.~~ → **decided** (owner, Decisions 2026-11-30 (second) (2)): left as written, superseded by specification v2.1.
- **Two of the go-live pack's documents are not in the repository** (the Developer Handoff Index and the Program Roadmap), so their §5 rows were not checked.
- **Minor:** a private buyer's TCKN is not read (S17; the buyer is display only); a batch is per card account (B2), so one company's two accounts on one invoice give two batches; tanker batches are not compared with an invoice (WP10 follow-ups below).

