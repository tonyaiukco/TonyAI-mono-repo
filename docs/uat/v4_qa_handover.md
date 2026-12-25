# UAT v4 sprint: QA handover (2026-11-29)

The v4 sprint ([`Pilot_launch_v4.md`](../plan/Pilot_launch_v4.md)) is built and merged: work packages 1–10
(WP11 was dropped), the fix after WP10 (#371) and a fuel batch's history (#372). This note lists what QA retests
and accepts on hosted QA, package by package. No result is recorded yet. Corrected 2026-12-25 for the decisions
of December (rows 6, 8 and 9, the evidence assistant). Each row states what its bug asked for; the bug numbers are
those of QA's bug report v4, which was removed on 2026-12-25 ([list](../README.md#removed-documents)). The increments
INC-2.6 and INC-2.9, which the rows cite, are the owner's documents; the same list names what replaced them here.

**Release.** Run every row on the release hosted QA serves ([`STATUS.md`](../status/STATUS.md)) and write its
revision in the row.

## Rules for every row

- Fill in **every** row: PASS, FAIL (with a defect report) or N/A (with a reason the owner accepts).
- A difference QA finds comes back to Claude Code as a fix (v4 §7); it is never patched in the database.
- **Evidence:** a screenshot or the request's correlation ID, kept in the owner's private store; write only its
  reference here. Never record passwords, tokens, links, signed URLs or real personal data, here or in a
  screenshot.
- The real fuel files and invoices stay **outside the repository** (they carry real company data).

## What is expected, not a defect

- **UK categories are not calculated:** no UK factor release is loaded, so UK sites show "Not calculated". Never
  ask for placeholder factors.
- **Older fuel batches' histories:** a batch submit written before 2026-11-28 (the WP9 and WP10 batches already on
  QA) shows no variance reason, and its submits are numbered by their order.
- **The evidence assistant is off** by default ([D-20261201-08](../decisions/log/2026-12.md#d-20261201-08)), so row 10
  needs a release that switches it on first ([runbook 11](../../infra/runbooks/11-qa-hosted.md)). Approval never waits for it.
- **Self-generation stays as it is** (WP11 dropped, owner 2026-11-24).

## Checklist

| # | Package | What QA checks | Expected | Release | Result | Evidence |
|---|---|---|---|---|---|---|
| 1 | WP1 `uat4-quick-fixes` (#355) | BUG-09, BUG-10, BUG-11, BUG-15 (screen part), BUG-16 | **09:** the password field has a show/hide button. **10:** the browser tab shows TonyAI's title and icon. **11:** natural gas can be entered in kWh; the invoice's gross kWh is preselected, the correction to net (× 0.9011) is shown, and 1,000 kWh gross for Türkiye gives 0.1822 t. **15:** a control at the top of the page goes to the entries list. **16:** the invoice number and the supplier are optional fields on the form and show on the review sheet | | | |
| 2 | WP2 `uat4-refill-rule` (#356, #358) | BUG-17: a refrigerant or fire-suppression refill above the leak estimate | The engine, the preview and the refill ceiling agree. Specification v2.1 (§2.5 A, GV-9; calc-engine-v2-1-conformance) restored the sum, so the reference vector is 129.60 t again (50 × 0.02 + 35 = 36 kg), not the 126.00 t of the bug report. Retest passed on `ci93-1`; rerun on the handover release | | | |
| 3 | WP3 `uat4-fire-suppression-entry` (#360) | BUG-12: fire suppression as its own Scope 1 entry; device and gas dropdowns; "dry powder / foam — no greenhouse gas"; g/kg selector defaulting to grams | Priced from the loaded `tr-fire-2026-11` edition. QA also decides Fire Suppression in a new boundary version | | | |
| 4 | WP4 `uat4-idle-session` (#362) | BUG-13: registration and sign-in on separate screens; one hour idle in the web | The two screens differ, and neither signs in the last user by itself. Signed out after 1 h idle in the web, with no silent resume of the saved session; the hosted Auth inactivity setting (2 h) is the server's backstop | | | |
| 5 | WP5 `uat4-review-resubmit` (#363) | BUG-15 workflow: open a submitted record as its approver; recall it as its author; resubmit after a change; return with a note; a recall and an approval pressed at the same moment | Opening takes it into review and closes recall; of the two simultaneous steps only one succeeds; "Revised" on a resubmission; the History shows each step and the field's value before → after; the return's wording | | | |
| 6 | WP6 `inc26-roles-approval-chain` (#364) | INC-2.6 §1, §6 and BUG-14: the four roles; a super_admin over several companies; a standard user limited by category; who approves whose record | The record's approver follows its author's role, with the masterkey as the fallback; any masterkey decides a masterkey's record ([D-20261201-01](../decisions/log/2026-12.md#d-20261201-01)), and a masterkey approving its own is audited `self_approve`; auditors read and never decide | | | |
| 7 | WP7 `inc26-group-tree` (#365) | INC-2.6 §2, §3, §5: the group tree, node types, controlled and associate companies, consolidation and roll-up | One root per organisation; associates closed to data entry; a super_admin creates child companies under its own and writes its companies' boundary | | | |
| 8 | WP8 `inc26-central-reporter-onboarding` (#366) | INC-2.6 §4, §7: the owning company, the central reporter as a membership with companies and categories ([D-20261201-06](../decisions/log/2026-12.md#d-20261201-06): new records name no reporting company), single entry, who decides a central reporter's package, the masterkey's wizard | A company user and a central reporter cannot both enter the same company, category and period, overlapping periods included (#371); a central reporter's package goes to the owning company's super_admin, and without one to the nearest company above that has one, or else the masterkey; the wizard completes | | | |
| 9 | WP9 `inc28-fuel-bulk` (#367, #368), then the general bulk upload (#381, #400–#407) | T1–T11 [below](#row-9-the-real-file-tests), with the real 2025 files | Each test's figure exactly | | | |
| 10 | WP10 `inc29-evidence-assistant` (#369, #370) | INC-2.9 §4–§5: **the reader's gate with the real invoices** (4 OZK and 23 Shell dealer invoices, and one shared invoice) | **Waits until the assistant is switched on.** The figures of A9–A11 are per provider package, which is no longer formed, so they are restated first. The panel beside the batch shows the invoice's reading and one of the three soft states; the period-shift and shared-invoice rules; a multi-invoice PDF splits. Approval never waits for it | | | |
| 11 | #372 fuel batch history | Open a batch from the review queue as its approver and as its author; press History | Every step of the batch, the return's reason, a declaration's change before → after, a file by its name; a standard user reads only a batch they formed | | | |
| 12 | #371 single entry over overlapping periods | A company user's month and a central reporter's quarter or year of the same company and category | The second entry is refused ("…or a period overlapping it"). The pre-pilot read answered `"pairs": 0` on `ci107-1` (owner, 2026-11-28) | | | |

## Row 9: the real-file tests

T1–T9 are item 16 of QA's Phase 3 Fixes v3 list; that document, with the company names and unit numbers, stays
with the owner, because this repository is public. T10 and T11 come from the older list A1–A15 ([D-20261225-06](../decisions/log/2026-12.md#d-20261225-06)). Before the round: every group
company exists under Subsidiaries, companies outside the group's control are not in the tree, and each package gets
at least one evidence file.

| # | File | Expected |
|---|---|---|
| T1 | The Petrol Ofisi sales list (57 columns) | The six columns are suggested. 44,902 rows, 1,793,572.28 L, none refused. Six product names become two fuels: diesel 26,063 rows, 1,063,985.33 L; petrol 18,839 rows, 729,586.95 L. Seven unit numbers (474 rows, 26,307.21 L) are asked for their usage once. Four companies are out of scope (6,249 rows, 272,535.82 L). Sent: 38,653 rows, 1,521,036.46 L, one package per company |
| T2 | The first Shell export | 1,483 rows, 57,034.28 L: diesel 1,416 rows, 54,506.97 L; petrol 67 rows, 2,527.31 L. All on-road. One package |
| T3 | The other seven Shell exports | The column choices are remembered and nothing is asked again. All eight exports: 6,433 rows, 263,209.80 L |
| T4 | The Petrol Ofisi tanker purchases | A unit number is entered for the file, then its usage, fuel and year (2025) once. 52 rows; the last one, the total, is not taken: 51 rows, 1,219,635 L. One package |
| T5 | T1's file again | Refused with "This file was uploaded before and adds no new row" |
| T6 | A hand-made file with other column names, another order and extra columns | Columns are chosen from the lists; a second file with the same headers asks nothing |
| T7 | A file with AdBlue and motor oil rows | Those rows are "Not fuel", count for nothing and are shown apart in the preview |
| T8 | A package without evidence | It cannot be sent. One PDF attached to two packages opens for both approvers |
| T9 | The Electricity page | No bulk upload |
| T10 | The emissions of T1 and T2 | T1, with every asked unit answered as on-road: 3,860 tCO2e to the nearest tonne (A4). T2: 151.16 tCO2e, calculated on 2026-12-25 from the loaded Türkiye factors (petrol 2.3078, diesel 2.6662 kgCO2e/L), not yet seen on QA |
| T11 | T4's file before the fuel, usage and year are answered | No figure is shown and nothing can be sent (A8) |

**Where the rest of A1–A15 went.** A1–A3 and A6–A8 are in T1, T2, T4 and T5, except their half-month packages per
invoice (also A5), which the product no longer forms. A9–A11 wait in row 10. A12 is rows 1 and 2 and the
specification v2.1 round, whose refill figure is 129.60 t. A13 is rows 5, 6 and 8, A14 row 4, and A15 rows 1 to 6.

## Sign-off

QA's approval of the full acceptance test is recorded in [`releases.md`](../status/releases.md) by Claude Code, with the release, the
date and the rows that failed or were accepted as N/A.
