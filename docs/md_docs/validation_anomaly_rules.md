# Technical Spec: Validation and Anomaly Detection Rules
**Document ID:** `TONY-TECH-004`  
**Application Area:** Data Entry, API Validation, Quality Assurance

## 1. Purpose
The rules that protect data integrity in activity records: validation, anomaly detection and boundary checks. The API enforces every one of them; the web app mirrors them so the author hears of a problem early.

---

## 2. Validation Levels

### 2.1 Draft Save Validation
A draft is saved without evidence or a variance reason, but never malformed: the API validates its body, period, unit and category inputs.


### 2.2 Submit Validation
Before a record enters review the API also checks that:
- the period is open and the caller is the record's author
- required evidence is attached unless the inputs [prove a true zero](data_entry_page.md#validation-rule)
- the anomaly verdict, recomputed at that moment, is clear or carries a variance reason

---

## 3. Hard Validation Rules

Refusals carry a stable code; the wording is the web app's (`apps/web/messages/*/errors.json`).

| Field | Rule |
| :--- | :--- |
| Reporting period | One canonical period value of the chosen granularity and year. A record holds a period, not a start and an end date. |
| Activity value | A number from 0 up to `ACTIVITY_VALUE_MAX`. |
| Unit | One the category accepts for the site's geography. |
| Evidence | Required on submit for the categories listed in [`data_entry_page.md`](data_entry_page.md) §6. |

---


## 4. Anomaly Detection Logic

The system compares current input against historical baselines to identify unusual but technically valid values.

### 4.1 Baseline Calculation
The baseline is the rolling average of the previous 3 comparable periods for the same **reporting entity**:
- `subsidiaryId`
- `locationId` — **including `NULL`**, which is its own pool (see the deviation below)
- `categoryKey`
- `activityType` — diesel and petrol of one site are separate series (LP3-03); an untyped record pools only with untyped ones
- `reportingPeriod` (the granularity: monthly, quarterly, annual)

**The window is the three most recent earlier periods; one figure in it is
enough for the rule to run** (owner decision 2026-11-11, BUG-R2-07). What the
window holds decides the verdict's basis:

| Figures in the window | Verdict |
|---|---|
| 3 | Full history: compared with their average. |
| 1 or 2 | **Limited history**: compared with the average of those, under the same threshold. |
| 0 | **First period**: no history to compare with. Checked against the first-period typo ceiling (below); *not evaluated* when it is not above it. |

A limited-history verdict is a weaker claim than a full one, and *not evaluated*
is a different claim from *not anomalous*. Every surface must say which of the
three it is showing, with the number of periods for a limited verdict. The
record carries `anomalyBaselinePriorCount` (0–3) and `anomalyBaselineTCo2e` (the average, or
null when the rule did not run) beside `anomalyFlag` for exactly that reason.

An average of **zero** yields no ratio, whatever the count, so history cannot
judge the record. Since 2026-11-13 it is held to its typo ceiling instead, as a
first period is (below), and flagged only above it; otherwise it is *not
evaluated*.

A prior that carries **no figure** — an invoice-tracked category with no seeded
factor — occupies one of the three slots and is then dropped rather than
zero-filled (zero-filling would deflate the average and manufacture a false
anomaly). The rule does not reach further back to refill the slot, so such a
window is judged on limited history. The window has no age limit: when nothing
newer exists, a period from two years ago is still the history.

#### First-period typo ceiling (K4-3a option B, Decisions 2026-11-12)
A record with a figure and **no earlier period** is compared with a fixed
ceiling for its category and unit, independent of the facility type. **Strictly
above** the ceiling, it is flagged exactly as a history flag is: a variance
reason is required before submit. At or below it, the record stays *not
evaluated* and is named a first-period record. The ceilings are plausibility
guards against an extra zero, not factors; no calculation reads them. The team
set them from the largest facilities in the pilot holding's V8-2 inventory with
a safety margin; the owner set the kg, marine gas oil and Fuel rows and may
revise any of them.

| Category | Ceiling |
|---|---|
| Electricity | 1,000,000 kWh |
| Natural Gas | 250,000 Sm³ or std m³, or 2,500,000 kWh |
| Mobile Combustion | 100,000 L, or 100,000 kg |
| Mobile Combustion, marine gas oil | 1,000 t (checked instead of the kg row) |
| Fugitive Gas | 200,000 Sm³ |
| Refrigerants and Fire Suppression | 500 kg installed capacity on any **one** equipment line |
| Refrigerants and Fire Suppression, refill | on any **one** line, more than 125% of that line's capacity, capped at 500 kg; 500 kg for a line with no capacity |
| Fuel | 100,000 L, or 150,000 kg |

- **Other units** reach the same ceiling through exact definitional
  equivalences only (owner, 2026-11-13): MWh, GJ and therms to kWh, UK and US
  gallons to litres, tonnes to kg. A **metered m³** of natural gas that carries
  its own volume correction factor (the TR rules) is held to the Sm³ ceiling as
  m³ × factor, the corrected volume (owner, 2026-11-13); a billed gross
  calorific value, which v3.1 then prices, does not move this check; without a
  factor it is held to the Sm³ number, as a guard.
- **Refrigerants** are checked line by line; the record's totals are never
  compared. A line is above its ceiling when its capacity is over 500 kg or its
  refill is over its refill ceiling (owner, 2026-11-13). The refill limit
  follows US EPA 40 CFR 82.157's reporting trigger, a leak of 125% or more of
  the full charge in a calendar year, used as a yardstick. A line's emission is
  capacity × leak rate + refill (specification v2.1 §2.5 A), so a refill typo
  moves the figure most.
  A refrigerant record without equipment lines (outside TR) has no ceiling.
- **Fire Suppression** records are checked exactly as Refrigerants are (UAT
  round 4, BUG-12), dry powder and foam included: line by line, on the stored
  kilogram figures, whatever unit the Data Entry form took the line in. A
  figure typed in grams with the selector on kilograms is 1,000 times too large
  and, past 500 kg, is caught here; the reverse error (kilograms typed as
  grams) is 1,000 times too small and no check catches it, so the form shows
  each gram figure's kilograms beside it.
- **Only where history cannot judge.** A first period, or a window whose
  figures average zero (owner, 2026-11-13: a January of 0 must not let a
  February typo through). Once the window holds a figure above zero, the
  history rule alone applies. Scope 3 categories have no ceiling.
- **A refrigerant "line" is one equipment type in a record**, not one device:
  200 split air conditioners of 3 kg are one 600 kg line, which is flagged and
  needs one sentence of reason. The data model holds no device count, so a
  per-device ceiling is not possible (owner, 2026-11-13).
- **Stored** as `anomalyFlag` true beside the count and average history gave —
  a count of 0 and a null average, or an average of 0 — a state no earlier
  rule wrote; the basis (`ceiling`) is derived, and the record
  counts as evaluated. The submit refusal `variance_reason_required` carries
  `params.basis` = `ceiling` (or `history`).
- **Verdicts scored before the ceilings** (unflagged, above a ceiling, with the
  count and average history still gives — count 0 and no average, or an
  average of 0; any other stored average is drift)
  are kept on committed records and reported by the consistency tools as a
  known difference; a draft or a rejected record meets the ceiling at its next
  save.

A reviewer has no manual "suspicious" flag (K4-3b): a doubtful first-period
figure is returned with a comment.

#### Verdicts written before 2026-11-11
From 2026-08-27 to 2026-11-11 the rule needed three figures, and a record with
one or two was stored as *not evaluated*: a count of 1 or 2 beside a null
average. Those verdicts are **kept, not re-scored** — a committed record would
otherwise gain a flag its author never saw and never explained. Such a record
says that it was scored before the short-history check existed. A draft or a
rejected record is checked under the current rule at its next save or submit.
`pnpm anomaly:probe` lists the kept verdicts as a known difference, not as
drift, and `pnpm anomaly:recompute` leaves them alone on committed records.

#### The re-score tool never hands a reviewer an unanswered flag
`pnpm anomaly:recompute` repairs a stored verdict whose history has moved. On a
record waiting for review it does so with one exception (owner decision
2026-11-11): if the rule would now flag the record and it carries no variance
reason, the tool reports it and leaves it. A flagged record cannot be submitted
without a reason, so a flag written afterwards is a warning its author never
saw. It arises when an earlier period is committed after a later one was
submitted, which one earlier period is now enough to cause. The reviewer who
doubts the figure rejects it, and the resubmit asks for the reason.

Only records in a **counted** status (`submitted`, `under_review`, `approved`,
`locked`) seed a baseline — an unreviewed draft would add noise, and a withdrawn
(`voided`) figure has been taken out of the inventory. The window is **not**
year-scoped: the year enters only through the period's ordinal, so December
seeds the following January.

#### A record that was not evaluated does NOT cap the completeness cell (decision 2026-08-27)
A record the rule did not run on is not "clean", but it does not turn its
tracking-matrix cell amber either. Capping on it would paint every new site's
first period amber, and a warning that is always on is not a warning. The cell
reports `notEvaluatedRecordCount` instead and the surfaces state it, which is
the disclosure without the false alarm. Since 2026-11-11 that count holds only
records with no earlier period (below their ceiling), a zero average, or a
verdict kept from before the short-history check. A first-period **ceiling
flag** turns the cell amber and is not counted as not evaluated. A **flag** on limited history turns the cell amber and
raises the dashboard alert exactly as a full-history flag does.

#### Why the key holds these fields
- **`locationId`**: comparing a site meter against a whole-company roll-up would
  flag a change of **scope** as a change of consumption. The cost: a series whose
  attribution changes **restarts its history**, and `pnpm anomaly:probe` makes
  those periods visible.
- **`reportingPeriod`**: an ordinal is only comparable within one granularity, so a
  quarter never seeds a month's baseline.

### 4.2 Trigger Threshold
An anomaly is triggered when the current calculated result differs by more than 50 percent from the rolling average baseline.

### 4.3 System Response
If an anomaly is triggered:

1. the form displays the appropriate warning from the [anomaly catalogue](../../apps/web/messages/en/anomaly.json) with the average when available
2. the Reason for Variance (`varianceReason`) becomes mandatory before submit
3. the API computes and stores `anomalyFlag` itself; a client never sends it

---

## 5. Unit Normalization and Boundary Checks

### 5.1 Boundary Checks
The one upper bound is the fixed typo ceiling per category and unit (§4.1). Thresholds configurable by category and entity type do not exist.

### 5.2 Unit Change Safety
If a user changes the selected unit, the calculation preview refreshes and never shows the previous unit's result.

---

## 6. Checks at Approval

Approval rechecks the same [evidence rule](data_entry_page.md#validation-rule) as submission. A proven true zero is exempt. Otherwise, a missing required file blocks approval (`approval_evidence_missing`). The API also recomputes the figure from the current library and refuses a mismatch (`calculation_stale`). Türkiye natural gas inputs that can be read in two ways under specification v3.1 are refused at both steps with `gas_input_confirmation_required` instead: saving again would not settle them, so the author checks the invoice and chooses the unit, and a reviewer returns the record. See [natural gas in Türkiye](calculation_logic.md).

---

## 7. Rejection

A reviewer who doubts a record rejects it with a mandatory reason. The record returns to its author with that note; no email is sent.

---

## 8. Notes for Development
- draft save and submit validation are not the same thing
- anomaly detection is a warning, never an automatic rejection
- validation logic exists in both layers, and the backend is the final enforcement layer
