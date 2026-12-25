# QA acceptance checklist

What QA still has to check by hand on hosted QA for the v4 sprint and the general bulk upload. No result is recorded
yet. The later rounds (Phase 3 Rounds 3–7, O7) have their own checklists, listed in [`STATUS.md`](../status/STATUS.md).

**This repository is public.** The real files, company names, unit numbers, litres and emission results stay with the
owner, in QA's list `16_Bulk_Acceptance_Tests.md` (T1–T9) and its addition `16b_Ek_Testler_T10_T11.md`. Never copy them here.

## How to record a result

- Test the release hosted QA serves ([`STATUS.md`](../status/STATUS.md)) and note its revision.
- Give every line PASS, FAIL (with a defect report) or N/A (with a reason the owner accepts).
- Keep screenshots in the owner's private store and write only their reference. Never record a password, token, link or
  personal data.
- A difference comes back as a fix; nothing is corrected in the database by hand.

<a id="row-9-the-real-file-tests"></a>

## 1. The real-file tests (required)

Automated tests use made-up files, so only this round shows that the customer's own files are read correctly. Two later
changes also wait for it: removing the old template import, and dropping the old fuel tables
([D-20261202-02](../decisions/log/2026-12.md#d-20261202-02)).

Before the round: every group company exists under Subsidiaries, companies outside the group's control are not in the
tree, and each package gets at least one evidence file. "As listed" means the exact figure in the owner's list.

| # | File | Expected | Result |
|---|---|---|---|
| T1 | The Petrol Ofisi sales list | The six columns are suggested; no row is refused; the product names become diesel and petrol; units without a plate are asked for their usage once; the companies outside the group are out of scope; one package per company. Rows and litres as listed | |
| T2 | The first Shell export | One package, all on-road. Rows and litres per fuel as listed | |
| T3 | The other Shell exports | The column choices are remembered and nothing is asked again. Totals as listed | |
| T4 | The Petrol Ofisi tanker purchases | A unit number is entered for the file, then its usage, fuel and year once. The last row, the total, is not taken. One package, rows and litres as listed | |
| T5 | T1's file again | Refused with "This file was uploaded before and adds no new row" | |
| T6 | A hand-made file with other column names, another order and extra columns | Columns are chosen from the lists; a second file with the same headers asks nothing | |
| T7 | A file with AdBlue and motor oil rows | Those rows are "Not fuel", count for nothing and are shown apart in the preview | |
| T8 | A package without evidence | It cannot be sent. One PDF attached to two packages opens for both approvers | |
| T9 | The Electricity page | No bulk upload | |
| T10 | The emissions of T1 and T2 | As listed | |
| T11 | T4's file before the fuel, usage and year are answered | No figure is shown and nothing can be sent | |

## 2. One walk through the screens (short)

Automated browser or API tests cover these. One pass by a person on hosted QA is enough.

| # | Check | Expected | Result |
|---|---|---|---|
| S1 | Sign-in | Registration and sign-in are separate screens; the password can be shown; after one idle hour the person signs in again | |
| S2 | Natural gas in kWh, Türkiye | The invoice's gross kWh is preselected and the net figure is shown; 1,000 kWh gross gives 0.1822 t | |
| S3 | Fire suppression | Device and gas are separate lists; dry powder or foam gives 0; the amount starts in grams | |
| S4 | Data Entry | A control at the top goes to the entries list; the invoice number and supplier are optional and reach the review sheet | |
| S5 | Submit, recall, return, submit again | Opening a record for review closes recall; a second submission reads "Revised"; History shows each step with the value before and after | |
| S6 | Who approves | A standard user's record goes to the company's super_admin, or to the nearest company above that has one, or else to the masterkey; a super_admin's record goes to the masterkey; an auditor only reads | |
| S7 | A central reporter and a company user, same company, category and overlapping period | The second entry is refused | |
| S8 | A package's History, as its approver and as its author | Every step, the reason of a return and the file names are shown | |

## 3. Waiting: the invoice reader

The evidence assistant is off ([D-20261201-08](../decisions/log/2026-12.md#d-20261201-08)). When a release switches it on
([runbook 11](../../infra/runbooks/11-qa-hosted.md)), QA first runs it on the owner's 27 real invoices and one shared
invoice. The expected figures are restated before that, because the old ones were per provider package, which is no longer formed.

## Sign-off

Claude Code records QA's result in [`releases.md`](../status/releases.md): the release, the date, and the lines that failed or were N/A.
