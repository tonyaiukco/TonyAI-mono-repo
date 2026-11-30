# Open questions — WP10 PR A follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1704–1712 at tag planning-file-final; only relative link targets were recomputed. -->

**WP10 PR A follow-ups (2026-11-28, `inc29-evidence-assistant`, the review pass of PR A; filed per the pre-pilot rule):**

- **A tanker invoice's date as its delivery's period** (C8, Decisions 2026-11-28): INC-2.8 §5 states it; not built (no tanker invoice layout is known). Open until a layout is.
- **Linking a Duman invoice by an account code** (C9, Decisions 2026-11-28): if QA's run on the real set shows a `DAU` invoice prints the Shell customer code, the other invoices of a multi-invoice PDF could reach their batches by code; a follow-up.
- ~~**A stored timeout**~~ → **decided** (owner, Decisions 2026-11-28 (second)): stored only when the read ran with its whole job limit; a budget-shortened one is transient.
- **Answers the contract has no value for:** ~~no unread reason for an unavailable reader~~ → **decided**, `reader_unavailable` (owner, Decisions 2026-11-28 (second)); the record route's answer for a record it does not compare stays with task 11.1 (group 11, the owner's cut decision).
- ~~**Contract tidiness**~~ → **done in PR B**: `invoiceLevelLitres`' doc comment (the panel labels it "this invoice's rows in all packages"), `EVIDENCE_INVOICE_SERIES` exported and read by `invoice-layout.ts`; the merged migration's `BEGIN; … COMMIT;` stays (a merged migration is never edited).
- ~~**D9's audit verb**~~ → **done in PR B** (task 8.2): `read` in `AUDIT_ACTIONS`, worded "Invoice read" / "Fatura okundu" on the audit page.

