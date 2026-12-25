# Functional Requirements: TonyAI Enterprise

## 1. Multi-Entity Management

### 1.1 Hierarchy
The platform organises each organisation as a group tree: a holding at the root, with sub-holdings, sector groups, companies and child companies beneath it (`NODE_TYPES`), a company either controlled or an associate, and operational locations (facilities) under a company.

### 1.2 Context Switching
Changing the reporting context (company, year, scope, category) must refresh and filter:

- dashboard metrics
- tracking matrix
- emissions analysis
- historical records
- reports
- subsidiaries

### 1.3 Data Isolation
A masterkey and an auditor read the whole organisation; a super_admin works in the company of its selected membership and every company and location beneath it in the current tree (Phase 3 Round 6 item 40); a standard user works only in the companies it is granted, narrowed to the categories ticked on each grant. A standard user's or central reporter's grant never passes down the group tree.

---

## 2. Tracking Matrix Logic

### 2.1 Purpose
The Tracking Matrix must provide a subsidiary level view of category completeness for the selected reporting period.

### 2.2 Cell Status Rules

#### Red: Missing
Show red when:
- no data record exists for the selected category, reporting period, and organisation or subsidiary
- or every record in the cell has been **withdrawn** (`voided`). A withdrawn figure counts towards nothing, so the cell reports what is actually there. The withdrawn rows are still reported as a count, so the cell can say what happened rather than look like it lost track

#### Yellow: Incomplete
Show yellow when:
- a data record exists but is still in `draft` or `rejected` status
- or required evidence is missing
- or a record carries an **anomaly flag** — this is what "flagged for review" means here: the automated variance check in [`validation_anomaly_rules.md`](validation_anomaly_rules.md), not the human review queue
- or any committed record in the cell is still **awaiting review** (`submitted` or `under_review`)

#### Green: Complete
Show green when:
- a valid data record exists
- required evidence is attached where applicable
- and **every** committed record in the cell has been accepted by a person — status `approved` or `locked`

The completion percentage therefore answers how much has been accepted, not how much
has been keyed in. `submitted` records still count towards the emissions **inventory**:
completeness and inventory are separate claims, computed separately.

#### The invoice rule — an additional condition, not a different one
A cell measured **by invoice** must also have every required monthly invoice in place
before it can be green. That measurement applies when all three of these hold:

- the subsidiary's `trackingGranularity` is `location`, **and**
- the category is Electricity, Natural Gas or Water, **and**
- the matrix is scoped to a single reporting year

Required invoices = `locations × 12` per category. A cell failing any one of the three is judged by the rules
above alone — which is most of the matrix rather than a rare edge, because a subsidiary
measured as a whole has no per-site denominator to count against. Any statement of this
rule as "the three utility categories are stricter" is wrong: the category is only one
of its three conditions.

### 2.3 Drill Down
Clicking a matrix cell must open a targeted drawer or route that passes:

- `organisationId`
- `subsidiaryId` where relevant
- `categoryKey`
- `reportingYear`
- `reportingPeriod`

This must allow users to inspect history or enter data directly into the relevant category workflow.

---

## 3. Emissions Calculation Logic

### 3.1 Real Time Preview
As users enter valid data in Data Entry, the UI must update the emissions preview in real time using the relevant conversion and factor rules.

### 3.2 Core Formula
Where applicable, use:

`kgCo2e = normalizedValue × factorValue`

`tCo2e = kgCo2e / 1000`

### 3.3 Regional Logic
The system must select factors based on the registered geography of the subsidiary or organisation. Authoritative releases exist for Türkiye only. UK and EU have placeholder rows, priced only where `ALLOW_PLACEHOLDER_FACTORS=true` on a local database ([D-20261105-01](../decisions/log/2026-11.md#d-20261105-01)).

A change of a company's or a facility's geography is confirmed before it is saved, never saved silently: the geography decides which factor set the records entered from then on resolve against, while a calculation already made keeps its factor snapshot.

### 3.4 Input Normalisation
Inputs must be normalised to the correct calculation basis for the selected category before factor application.

Examples:
- natural gas may convert from `cubic_metres` to `kwh`
- electricity in `mwh` may convert to `kwh`
- travel and waste categories should use their own category relevant units without forced energy conversion

### 3.5 Factor Traceability
Each calculated result must store or display:
- factor identifier
- factor value
- factor unit
- methodology
- geography code
- conversion note if applied

---

## 4. Data Integrity and Audit Rules

### 4.1 Evidence Linking
For categories configured as evidence required, a record cannot reach complete status unless at least one supporting file is linked.

Examples of evidence may include:
- invoice
- receipt
- meter record
- fuel log
- waste note
- travel document
- uploaded spreadsheet

One file can evidence several records of the same subsidiary — a quarterly invoice behind three monthly records, or one statement behind the drafts of an import — and is uploaded once for all of them (WP8 decision 3a, 2026-09-17). Rules:
- a file belongs to one subsidiary and can only back that subsidiary's records (the database refuses anything else);
- attaching or removing a file follows the record's own rules: its author only, a super_admin included (Decisions 2026-11-12), while the record is a draft or rejected, and while its period is open;
- the upload names every record it backs and is all or nothing;
- wherever the file is shown it says that it backs other records: the evidence vault and the review panel name them, so the reviewer can judge whether one document honestly covers all of them, and the PDF's evidence summary marks the file with how many other records it backs and how many of those are in the report;
- removing a file from one record leaves it on the others; a file is deleted only when its last record lets go of it, and deleting it outright requires every record it backs to be editable.

### 4.2 Period Locking
Once a masterkey locks a reporting period (`period_lock.write`), the period's approved records become `locked` and no record can be created, edited, deleted or submitted in it. A period holding records that await review or were rejected cannot be locked. Unlocking the period is the masterkey's own audited step.

### 4.3 Revision Rule
An approved or locked figure is never edited. It is corrected by withdrawal and re-entry (decision D04): a masterkey unlocks the period where it is locked, voids the approved record (`record.void`), and the corrected figure is entered as a new record, which follows the normal review path. The voided record keeps:
- the mandatory reason
- who withdrew it
- when
- its original value and calculation snapshot, visible


### 4.4 Anomaly Detection
A record whose figure deviates by more than 50 percent from its history, or that exceeds its typo ceiling where history cannot judge it, is flagged. A flagged record shows a warning, needs a Reason for Variance before submission, and stores the flag. A record the rule did not run on is **not evaluated** rather than clean, and the surface says so. The rule itself is `validation_anomaly_rules.md` §4.1.

---

## 5. Reporting and Export

### 5.1 PDF Reporting
The system must support generation of a branded executive summary report showing:
- Scope 1 total
- Scope 2 total
- Scope 3 total
- category breakdown
- reporting period
- organisation identity
- methodology notes

### 5.2 CSV and Excel Export
The system must support export of emissions history and related records in CSV and Excel format for review, audit, and third party assurance.

### 5.3 Filter Aware Export
An export covers the reporting context the user selected and says which one it is ([`reporting-context.md`](../api/reporting-context.md)).

### 5.4 Restatement Disclosure and Reporting Entity
Every generated artifact (PDF, Excel, CSV) must:
- **Disclose withdrawn figures.** A record withdrawn from the inventory
  (`voided`, §4.3) counts towards no figure in a report, and the report must say so rather than omit it silently: the count, and per record the reporting entity,
  category, period, the tCO2e that left, when it was withdrawn and the reason
  recorded at the time. A restatement a reader cannot see is not a restatement
  (ISO 14064-1 §9.3.1 traceability).
- **Name the reporting entity of every ledger row** — the operational location
  the figure is attributed to, or the whole company. Uniqueness includes
  `location_id`, so without it two figures for one month are indistinguishable in
  the ledger an auditor keeps.

Withdrawn records are NEVER counted in a total. In the flat CSV, where they share
one table with the committed ledger, `status` is the authoritative discriminator
(`voided`), and **every column a reader could aggregate** — not only tCO2e —
carries a text marker on those rows, so summing any column of the export
reproduces the report's own figures. Activity quantity is itself a reported
datapoint (GRI 302-1, CSRD E1-5), so protecting the tCO2e column alone is not
enough. What was withdrawn is reported in the `voided_*` columns, where summing
answers a different question on purpose.

The disclosure obligation belongs to the **artifact**: a file leaves the system
and is read by someone who cannot click through to the record history. On-screen
aggregates state the exclusion structurally instead (`statusesIncluded`) — but a
screen that starts printing record COUNTS beside its totals inherits this rule.

**Export column contract.** Consumers must key on column NAMES: a new column may
be appended at any time. New columns are **appended, never inserted**.

---

## 6. User Workflow States

### 6.1 Draft
- the record is editable by its author
- it is not included in final reporting outputs

### 6.2 Submitted
- the record is read only for every role and appears in the review queue
- its author can recall it to draft until a reviewer takes it into review

### 6.3 Under Review
- a reviewer has taken the record; the reviewer approves it or returns it

### 6.4 Approved
- the record is accepted as final for the open reporting cycle and included in reporting outputs

### 6.5 Rejected
- the record is returned to its author for correction, with a mandatory reason the author can read

### 6.6 Locked
- the record belongs to a closed reporting period and cannot change while the period is closed

### 6.7 Voided
- an approved record a masterkey withdrew (§4.3); it stays visible, counts towards nothing and frees its slot for the corrected record
- the state is final
