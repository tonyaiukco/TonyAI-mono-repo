# UAT v4 sprint: QA handover (2026-11-29)

The v4 sprint ([`Pilot_launch_v4.md`](../plan/Pilot_launch_v4.md)) is built and merged: work packages 1–10
(WP11 was dropped), the fix after WP10 (#371) and a fuel batch's history (#372). This note lists what QA retests
and accepts on hosted QA, package by package. No result is recorded yet. Corrected 2026-12-25 for the decisions
of December (rows 6, 8 and 9, the evidence assistant). The sources are the v4
documents in [`docs/uat/v4/`](v4/); the bug numbers are
[`TonyAI_BUG_Report_v4.md`](v4/TonyAI_BUG_Report_v4.md)'s.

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
| 1 | WP1 `uat4-quick-fixes` (#355) | BUG-09 (show/hide password), BUG-10 (TonyAI tab title and favicon), BUG-11 (gas basis: gross preselected, its wording), BUG-15 screen part (the entries list anchor), BUG-16 (invoice number and supplier on the form and the review sheet) | Each as its bug describes the fix | | | |
| 2 | WP2 `uat4-refill-rule` (#356, #358) | BUG-17: a refrigerant or fire-suppression refill above the leak estimate | The engine, the preview and the refill ceiling agree. Specification v2.1 (§2.5 A, GV-9; calc-engine-v2-1-conformance) restored the sum, so the reference vector is 129.60 t again (50 × 0.02 + 35 = 36 kg), not the 126.00 t the BUG report's §5 lists. Retest passed on `ci93-1`; rerun on the handover release | | | |
| 3 | WP3 `uat4-fire-suppression-entry` (#360) | BUG-12: fire suppression as its own Scope 1 entry; device and gas dropdowns; "dry powder / foam — no greenhouse gas"; g/kg selector defaulting to grams | Priced from the loaded `tr-fire-2026-11` edition. QA also decides Fire Suppression in a new boundary version | | | |
| 4 | WP4 `uat4-idle-session` (#362) | BUG-13: one hour idle in the web | Signed out after 1 h idle in the web, with no silent resume of the saved session; the hosted Auth inactivity setting (2 h) is the server's backstop | | | |
| 5 | WP5 `uat4-review-resubmit` (#363) | BUG-15 workflow: open a submitted record as its approver; recall it as its author; resubmit after a change; return with a note | Opening takes it into review and closes recall; "Revised" on a resubmission; the History shows each step and the field's value before → after; the return's wording | | | |
| 6 | WP6 `inc26-roles-approval-chain` (#364) | INC-2.6 §1, §6 and BUG-14: the four roles; a super_admin over several companies; a standard user limited by category; who approves whose record | The record's approver follows its author's role, with the masterkey as the fallback; any masterkey decides a masterkey's record ([D-20261201-01](../decisions/log/2026-12.md#d-20261201-01)), and a masterkey approving its own is audited `self_approve`; auditors read and never decide | | | |
| 7 | WP7 `inc26-group-tree` (#365) | INC-2.6 §2, §3, §5: the group tree, node types, controlled and associate companies, consolidation and roll-up | One root per organisation; associates closed to data entry; a super_admin creates child companies under its own and writes its companies' boundary | | | |
| 8 | WP8 `inc26-central-reporter-onboarding` (#366) | INC-2.6 §4, §7: the owning company, the central reporter as a membership with companies and categories ([D-20261201-06](../decisions/log/2026-12.md#d-20261201-06): new records name no reporting company), single entry, the masterkey's wizard | A company user and a central reporter cannot both enter the same company, category and period, overlapping periods included (#371); the wizard completes | | | |
| 9 | WP9 `inc28-fuel-bulk` (#367, #368) | INC-2.8: **A1–A15 with the real files** (the 8 Shell exports, the Petrol Ofisi `SatisListesi`, the tanker file) | The provider upload was replaced by the general bulk upload ([D-20261201-09](../decisions/log/2026-12.md#d-20261201-09)); T1–T9 ([follow-ups](../plan/open-questions/2026-12-04-phase3-fixes-v3.md)) test it with the same files. Whether A1–A15 is still run beside them is the owner's to say | | | |
| 10 | WP10 `inc29-evidence-assistant` (#369, #370) | INC-2.9 §4–§5, INC-2.8 §7: **the reader's gate with the real invoices** (4 OZK and 23 Duman invoices, and a shared invoice such as `OZK2025000011923`) | The panel beside the batch shows the invoice's reading and one of the three soft states; the period-shift and shared-invoice rules; a multi-invoice PDF splits. Approval never waits for it | | | |
| 11 | #372 fuel batch history | Open a batch from the review queue as its approver and as its author; press History | Every step of the batch, the return's reason, a declaration's change before → after, a file by its name; a standard user reads only a batch they formed | | | |
| 12 | #371 single entry over overlapping periods | A company user's month and a central reporter's quarter or year of the same company and category | The second entry is refused ("…or a period overlapping it"). The pre-pilot read answered `"pairs": 0` on `ci107-1` (owner, 2026-11-28) | | | |

## Sign-off

QA's approval of the full acceptance test is recorded in [`releases.md`](../status/releases.md) by Claude Code, with the release, the
date and the rows that failed or were accepted as N/A.
