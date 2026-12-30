# Open questions — O7 dashboard completeness

**O7 follow-ups (2026-12-15; sections 1 and 2 of the owner's brief, the dashboard's completeness rule and location closure; PRs #450, #451 and #452, implemented by Codex and reviewed by Claude Code before each merge; filed per the pre-pilot rule).** The review findings fixed before merge are listed in each pull request's description; the owner's rulings taken on the way are [D-20261215-01](../../decisions/log/2026-12.md#d-20261215-01). What follows was not fixed in those changes.

## Hosted acceptance

- **Owner and QA acceptance on hosted QA.** Counted done for now under [D-20261230-02](../../decisions/log/2026-12.md#d-20261230-02); no pass is claimed and a new finding reopens it. Acceptance references on `ci185-1`: 1.4.1 (group and holding totals with a filtered parent), AC2 (one documented credit across thirteen sites), AC3 (approval increments and refresh), AC4 (156 / 156 at year end), AC5 (zeros before and after approval, positive control), AC6 (one Mobile company-month), AC7 (first Refrigerants approval; two approved periods in one annual source count once), AC8 (12 / 13 with the missing leakage item). Open gap: no integration assertion proves that an approved nonzero record without evidence earns no credit (AC5's undocumented nonzero half).

## Security

- **F-30, `service_role` on `locations`.** It holds UPDATE and can change `retired_at`, `retired_by` and `last_operating_month` without an audit event. Options: replace the table-wide grant with narrow column grants and a `has_column_privilege` matrix in the runtime-role check, or a BEFORE UPDATE trigger guarding closed years; either needs the owner's approval after measuring inherited privileges and writers.

## Owner questions from #452

- **B1, entry hint precedence.** An approved record without evidence can offer an eligible "Required evidence missing" link that Data Entry then refuses (`evidence_record_not_editable`); a draft or rejected reason can be masked by missing evidence. Should the API return `read_only` or a separate reason and give draft and rejected precedence?
- **B2, silent refresh.** One failed focus, midnight or refresh read replaces the table with an error and closes the side panel; before, three failures were tolerated with a badge. Keep the old data with a warning?
- **B3 / K7, enclosing locks.** A deep-linked draft checks only its own period; an enclosing quarter or year lock leaves the form editable until the server refuses the save.
- **B4.** Is BUG-R2-06's "View record history" removed for good? Section 1.6 does not ask for it and a test asserts its absence.
- **B5.** Stale deep links fail closed silently; a 401 can cause up to four navigations or notices; the Due total shows the annual fraction when nothing is due; a company-month or company-year record check omits the period, so another month of the same company opens by record ID within existing access.
- **K15.** A lone early approval with no due period can show green; flag against section 1 and AC2.
- **K16.** Whether missing months up to an inclusive closure cutoff allow entry without reopening.
- **K4.** Annual rows and the side panel show the legal name; the emissions view prefers the trading name.
- **F-77.** Whether the shared equipment zero rule accepts zero refill with positive capacity (D-20261215-01 (5)).
- **F-86.** The future-year display and the previous year's 1–14 January grace are read from sections 1.3 and 1.4; owner to confirm.

## Locks and concurrency (from #451)

- Bounded year-lock waits for the Water write, declaration cells and `freezeDeclaration`; shared year locks for company deletion; shared or nonblocking locks for location close and confirm. A BEFORE UPDATE guard on `locations.created_at` needs its own approval. Reopening may bring newly registered sites into scope, as documented.

## Small items

- The annual side panel reuses `dashboard.strip.noData` ("Veri yok") for an absent emissions row, the same words as the red state; a dedicated key would separate them.
- The full E2E setup sweep can remove fixtures of a focused annual run on a shared local database; run those suites separately.
- The repository has no configured formatter; #452's touched helpers were aligned with a temporary Prettier.
