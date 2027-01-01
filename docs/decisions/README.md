# Decisions

Every decision the owner has taken, one row each, newest first. The text of each decision is in the log of its month under [`log/`](log/2026-11.md); this table is the way in: find the row, follow its link, read that one entry. Do not read a whole log.

**Identifiers.** `D-YYYYMMDD-NN` is the day the decision was taken and its number that day, counted from the earliest. They were derived mechanically when the logs were split from the former planning file and reproduce every ordinal label it used, so an older reference such as "Decisions 2026-11-24 (third)" is `D-20261124-03`. A reference that names only a day ("Decisions 2026-11-24") names that day's first decision when the day has one entry; otherwise use the titles to tell the entries apart. A number in brackets that is not an ordinal word, such as "Decisions 2026-11-09 (10)", usually names an item inside an entry rather than the tenth entry of the day: open the day's entries and find the numbered item.

**Recording a decision.** Add it at the top of the log of its month: an anchor line `<a id="d-YYYYMMDD-NN"></a>` with the next number of its day, then the entry, starting `**YYYY-MM-DD — <title>.**`. Add its row at the top of this table. A recorded decision is never rewritten; a reversal is a new decision that names the one it replaces. The orchestrator is the only writer. `infra/tests/docs_knowledge.test.mjs` checks that every identifier leads to its own entry.

"Superseded" is filled only where the entry's own text says it was superseded; a later decision that replaces an earlier one says so in its own row.

**Partly replaced by a later decision.** These earlier entries still stand in part; read the later decision beside them. Each pair is taken from the later decision's own row or text; the logs are not rewritten.

- [D-20260929-01](log/2026-09.md#d-20260929-01) D04: for approved 2026 gas records by [D-20261231-01](log/2026-12.md#d-20261231-01); the lock part of D03 and D04 by [D-20261231-02](log/2026-12.md#d-20261231-02), once change 15 is released.
- [D-20260715-02](log/2026-07.md#d-20260715-02): by [D-20261231-02](log/2026-12.md#d-20261231-02), once change 15 is released.
- [D-20261028-01](log/2026-10.md#d-20261028-01): the paused self-hosted route by [D-20261210-03](log/2026-12.md#d-20261210-03); "Codex runs the project" by [D-20261107-02](log/2026-11.md#d-20261107-02).
- [D-20261105-01](log/2026-11.md#d-20261105-01) (3), the billed-GCV part: by [D-20261230-05](log/2026-12.md#d-20261230-05).
- [D-20261109-02](log/2026-11.md#d-20261109-02): the production deferral by [D-20261216-01](log/2026-12.md#d-20261216-01).
- [D-20261112-01](log/2026-11.md#d-20261112-01): K1's screen name by [D-20261201-03](log/2026-12.md#d-20261201-03).
- [D-20261120-01](log/2026-11.md#d-20261120-01) D2: by [D-20261230-05](log/2026-12.md#d-20261230-05).
- [D-20261125-06](log/2026-11.md#d-20261125-06): R1 by [D-20261201-01](log/2026-12.md#d-20261201-01), [D-20261201-02](log/2026-12.md#d-20261201-02) and [D-20261201-04](log/2026-12.md#d-20261201-04); R3 by [D-20261201-02](log/2026-12.md#d-20261201-02); R6 by [D-20261201-04](log/2026-12.md#d-20261201-04).
- [D-20261126-01](log/2026-11.md#d-20261126-01): C2, C3 and C6 by [D-20261201-06](log/2026-12.md#d-20261201-06); C7 by [D-20261201-05](log/2026-12.md#d-20261201-05).
- [D-20261127-01](log/2026-11.md#d-20261127-01): C19 by [D-20261201-07](log/2026-12.md#d-20261201-07).
- [D-20261127-02](log/2026-11.md#d-20261127-02): A1–A15 as QA's acceptance list by [D-20261225-06](log/2026-12.md#d-20261225-06) (T1–T11).
- [D-20261128-01](log/2026-11.md#d-20261128-01): the default of C2's switch by [D-20261201-08](log/2026-12.md#d-20261201-08).
- [D-20261130-01](log/2026-11.md#d-20261130-01): by [D-20261201-05](log/2026-12.md#d-20261201-05).
- [D-20261130-02](log/2026-11.md#d-20261130-02) (1): by [D-20261230-05](log/2026-12.md#d-20261230-05).
- [D-20261130-03](log/2026-11.md#d-20261130-03): by [D-20261201-02](log/2026-12.md#d-20261201-02).
- [D-20261202-02](log/2026-12.md#d-20261202-02): item 27 settled by [D-20261214-01](log/2026-12.md#d-20261214-01).
- [D-20261202-05](log/2026-12.md#d-20261202-05) (3), "merges alone and first": named exceptions for changes 01–08 in [D-20261230-04](log/2026-12.md#d-20261230-04).
- [D-20261206-03](log/2026-12.md#d-20261206-03): (2) by [D-20261206-05](log/2026-12.md#d-20261206-05); the separate period locks of (1) by [D-20261231-02](log/2026-12.md#d-20261231-02), once change 15 is released.
- [D-20261223-02](log/2026-12.md#d-20261223-02) (4): by [D-20261225-01](log/2026-12.md#d-20261225-01).
- [D-20261225-01](log/2026-12.md#d-20261225-01): (2) by [D-20261225-02](log/2026-12.md#d-20261225-02); (5) by [D-20261225-04](log/2026-12.md#d-20261225-04).
- [D-20261230-01](log/2026-12.md#d-20261230-01) (4), the open retests: by [D-20261230-02](log/2026-12.md#d-20261230-02).
- [D-20261230-03](log/2026-12.md#d-20261230-03) (2): 09 and 15 by [D-20261231-04](log/2026-12.md#d-20261231-04).
- [D-20261230-05](log/2026-12.md#d-20261230-05) (5): for approved 2026 gas records by [D-20261231-01](log/2026-12.md#d-20261231-01).
- [D-20261230-06](log/2026-12.md#d-20261230-06) (1), a company that moves during a formation step: exception in [D-20261230-08](log/2026-12.md#d-20261230-08).

| Identifier | Date | Decision | Superseded |
|---|---|---|---|
| [D-20261231-10](log/2026-12.md#d-20261231-10) | 2026-12-31 | An open gas record with meter indexes or reading dates does not move outside Türkiye until they are cleared (owner) |  |
| [D-20261231-09](log/2026-12.md#d-20261231-09) | 2026-12-31 | After a draft is saved the location and the draft both stay; only a submission clears the entry (owner; reads item 50) |  |
| [D-20261231-08](log/2026-12.md#d-20261231-08) | 2026-12-31 | Approved gross energy gas records are recalculated with the others and counted apart (owner; details D-20261231-01 (1)) |  |
| [D-20261231-07](log/2026-12.md#d-20261231-07) | 2026-12-31 | An approved gas record with a billed value of exactly 8,250 is listed for the owner and left unchanged (owner; adds to D-20261231-05 (3)) |  |
| [D-20261231-06](log/2026-12.md#d-20261231-06) | 2026-12-31 | Production receives change 02 alone and finishes its recalculation before the migration that removes the TA001 exception is merged (owner; details D-20261231-01 (3), (6)) |  |
| [D-20261231-05](log/2026-12.md#d-20261231-05) | 2026-12-31 | A natural gas record whose input can be read in two ways is confirmed and saved again by its author; an approved one goes to the owner on a separate list and does not change meanwhile (owner; settles D-20261231-01 (7)) |  |
| [D-20261231-04](log/2026-12.md#d-20261231-04) | 2026-12-31 | Changes 09 and 15 of the product package plan enter the pre-G6 scope; 10–12 and 14 wait for the reviewer's documents and 13 stays blocked; the order is revised (owner; amends D-20261230-03 (2)) |  |
| [D-20261231-03](log/2026-12.md#d-20261231-03) | 2026-12-31 | A company-wide and a location record may share a month with a notice; D11 stands, so no final report until the mix is corrected (owner) |  |
| [D-20261231-02](log/2026-12.md#d-20261231-02) | 2026-12-31 | Period locks are retired and only the year closes; a final report requires the closed year; change 15, a pull request of its own (owner; replaces D-20260715-02 once released) |  |
| [D-20261231-01](log/2026-12.md#d-20261231-01) | 2026-12-31 | Approved 2026 natural gas records are recalculated once with their approval kept; the audit log keeps both values (owner; replaces D-20261230-05 (5) for these records) |  |
| [D-20261230-08](log/2026-12.md#d-20261230-08) | 2026-12-30 | Packages already formed stand when a company of the file moves during a formation step; the remaining rows wait and the next step is refused (owner; exception to D-20261230-06 (1)) |  |
| [D-20261230-07](log/2026-12.md#d-20261230-07) | 2026-12-30 | A company marked inactive but not retired stays selectable and open to entry; only retirement closes it (owner) |  |
| [D-20261230-06](log/2026-12.md#d-20261230-06) | 2026-12-30 | A bulk upload with rows of companies outside the selected company, but inside the assignment, is refused with 409 instead of skipping those rows; the message is approved (owner) |  |
| [D-20261230-05](log/2026-12.md#d-20261230-05) | 2026-12-30 | Natural gas follows specification v3.1 (billed GCV raises energy; gross kWh ÷ 10.64), in code only, accepting that results differ from the assured file; not built yet (owner; replaces D-20261130-02 (1), D-20261120-01 D2 and the billed-GCV part of D-20261105-01 (3)) |  |
| [D-20261230-04](log/2026-12.md#d-20261230-04) | 2026-12-30 | Changes 01–08 of the product package plan may each carry their migrations and contract changes in one pull request (owner; named exceptions under D-20261202-05 (3)) |  |
| [D-20261230-03](log/2026-12.md#d-20261230-03) | 2026-12-30 | The product package v1.1 plan is approved: 13 pull requests, 01–08 before G6, 09–13 blocked on their decisions (owner) |  |
| [D-20261230-02](log/2026-12.md#d-20261230-02) | 2026-12-30 | Every QA round counts as done for now, the retests of Rounds 3–7 and O7 included; no pass is claimed (owner; amends D-20261230-01 (4)) |  |
| [D-20261230-01](log/2026-12.md#d-20261230-01) | 2026-12-30 | QA's tests of the v4 sprint are done and the QA checklist is removed; findings come with the new bug list; LP4-08 is done (owner) |  |
| [D-20261225-11](log/2026-12.md#d-20261225-11) | 2026-12-25 | The QA team's round on specification v2.1 is closed without a result; the new calculation specification's round replaces it (owner) |  |
| [D-20261225-10](log/2026-12.md#d-20261225-10) | 2026-12-25 | Specification v2.1 is removed before the owner's new calculation specification; the engine and the factors stay as they are (owner) |  |
| [D-20261225-09](log/2026-12.md#d-20261225-09) | 2026-12-25 | The two reviewer-signed sources become copies with the customer's names redacted, the owner keeps the originals; tests carry made-up names and numbers (owner) |  |
| [D-20261225-08](log/2026-12.md#d-20261225-08) | 2026-12-25 | Only specification v2.1 stays under `docs/uat/v4/`; customer details in documents become examples; the two signed originals wait for the owner (owner) |  |
| [D-20261225-07](log/2026-12.md#d-20261225-07) | 2026-12-25 | Six finished reports under `docs/uat/` are removed; the QA handover, specification v2.1, INC-2.6, INC-2.9 and increment v2.5 stay (owner) | in part by D-20261225-08 |
| [D-20261225-06](log/2026-12.md#d-20261225-06) | 2026-12-25 | QA runs T1–T11 with the real files instead of A1–A15; the rule that defers minor review findings ends at G6 (owner) |  |
| [D-20261225-05](log/2026-12.md#d-20261225-05) | 2026-12-25 | Obsolete documents are deleted or cut down (git keeps them); `Pilot_launch_v4.md` becomes an archive; the owner states that the first copy's encrypted archive and its key are destroyed (owner) |  |
| [D-20261225-04](log/2026-12.md#d-20261225-04) | 2026-12-25 | Production's app settings live in the reviewed file `infra/config/production-settings.json` and change only with an approved Deploy Production run; Terraform no longer owns their live values; the terminal promotion path is retired; one web copy keeps running (owner; amends D-20261225-01 (5)) |  |
| [D-20261225-03](log/2026-12.md#d-20261225-03) | 2026-12-25 | LP2-04 accepted after the owner's check of `app.tonyai.io`; `main` keeps a pull request and green CI without a required review, also for `.github/` and `infra/` (owner) |  |
| [D-20261225-02](log/2026-12.md#d-20261225-02) | 2026-12-25 | `dnzbekts` may approve production deploys beside `tonyaiukco`; one approval is enough; `main` only and no administrator bypass stay (owner; amends D-20261225-01 (2)) |  |
| [D-20261225-01](log/2026-12.md#d-20261225-01) | 2026-12-25 | Production is open; ordinary production releases run from a manually started, owner-approved GitHub workflow with its own Azure identity: QA's API image, a web rebuild, pending migrations; no QA data copied; configuration unchanged by the workflow (owner; amends D-20261223-02 (4)) |  |
| [D-20261223-02](log/2026-12.md#d-20261223-02) | 2026-12-23 | LP2-04 reduced to copying QA's running release with its data to `app.tonyai.io` and opening it; access review, D-04 (KVKK basis included), D-07, rest of D-01–D-10, rehearsals, restore drill, production probes, no-demo check and availability stage waived at the owner's risk; QA auto-deploys from `main`, production only by manual owner promotion (owner) |  |
| [D-20261223-01](log/2026-12.md#d-20261223-01) | 2026-12-23 | LP2-04 first production cutover: QA data, existing passwords, UUIDs and `platform_staff` rows preserved; R-30 and D-05 removed; no per-account activation; no image rollback helper (contain and fix forward); production Auth closed until the opening; no live operation authorised (owner; #476, #477) |  |
| [D-20261216-01](log/2026-12.md#d-20261216-01) | 2026-12-16 | LP2-04 production reopened as two PRs: an empty owner-only production foundation (separate Azure state and groups, a fresh Supabase Pro project in Stockholm), then a manual release of QA's approved revision with a one-time full copy of QA's data; QA stays; replaces the production deferral of D-20261109-02 and §7's "migrations and factor releases only" (owner) |  |
| [D-20261215-01](log/2026-12.md#d-20261215-01) | 2026-12-15 | O7 dashboard completeness and location closure rulings: counting units per the brief's §1.1 table; Water only by a company-year declaration choice, outside the fingerprint; last operating month not before creation; approval-dependent acceptance on hosted QA; equipment zero with capacity (F-77) left open (owner; #450–#452) |  |
| [D-20261214-01](log/2026-12.md#d-20261214-01) | 2026-12-14 | The hand-over of a disabled central reporter's records (follow-up item 27) is cancelled; #399, #421 and #422 closed unmerged; settles what D-20261202-02 left open (owner) |  |
| [D-20261210-04](log/2026-12.md#d-20261210-04) | 2026-12-10 | Round 7 PR 3 rulings: personnel open an organisation by inviting its first customer masterkey (F4); deletion through a dedicated role; archived intake files kept, expiry resumes on restore; node deletion removes open-year declarations, a closed year blocks it, frozen versions retained (owner; item 45, #442–#448) |  |
| [D-20261210-03](log/2026-12.md#d-20261210-03) | 2026-12-10 | The self-hosted Supabase route is retired: `tonyai-staging-data` and `tonyai-staging-state` deleted by hand without a backup; its code, workflows and runbooks removed; replaces D-20261028-01's "paused, nothing deleted" (owner) |  |
| [D-20261210-02](log/2026-12.md#d-20261210-02) | 2026-12-10 | Platform organisation history keeps the event-time legal name beside the UUID; staff-only, D20 unchanged for tenant audit (owner, F1 option A; Round 7 item 45, PR #438) |  |
| [D-20261210-01](log/2026-12.md#d-20261210-01) | 2026-12-10 | Round 7 organisation lifecycle: personnel open independent organisations, archive and delete them; setup audit survives deletion; issued ids reserved forever, retry refused 409 `organisation_id_retired`; creator only from unambiguous evidence (owner; item 45, PR #438) |  |
| [D-20261209-03](log/2026-12.md#d-20261209-03) | 2026-12-09 | Every Turkish screen says "konum", never "lokasyon": the bulk upload's seven strings follow the chart (owner) |  |
| [D-20261209-02](log/2026-12.md#d-20261209-02) | 2026-12-09 | The company chart says "konum" (location count, search); "{count} gizli" for a folded branch, retired locations in the count and "Kullanımdan kaldır" accepted as built (owner; Round 6 item 41, PR #434) |  |
| [D-20261209-01](log/2026-12.md#d-20261209-01) | 2026-12-09 | Chart sector colours are organisation-wide (one colour per sector across views, renames, case and Turkish I); the tree discloses sector metadata for authorised companies only; the indirect inference by a scoped super_admin creating a child company is accepted (owner; Round 6 item 41, PR #428) |  |
| [D-20261207-02](log/2026-12.md#d-20261207-02) | 2026-12-07 | Issued reports count approved and locked records only from dataset schema 8; submitted and under-review records are listed as awaiting approval and keep their gaps; earlier captures unchanged; live screens keep the counted statuses (owner; Round 4 item 33, K1, PR #426) |  |
| [D-20261207-01](log/2026-12.md#d-20261207-01) | 2026-12-07 | A bulk fuel package counts in totals and the pending indicator only on approval; manual records keep their counted statuses (owner; Round 5 item 37.5, PR #423) |  |
| [D-20261206-05](log/2026-12.md#d-20261206-05) | 2026-12-06 | Sealed release defaults price new leakage until a masterkey explicitly selects company/year values in the separate editor from Data Entry; the API merged first; every QA factor is sealed (owner; Round 3 S12, S4; replaces D-20261206-03 (2)'s "no company value is entered") |  |
| [D-20261206-04](log/2026-12.md#d-20261206-04) | 2026-12-06 | Item 28's departure from specification v2.1 §2.4 (company gas composition) is accepted, and only the Water case of an uncalculated record is approvable (owner; Round 2 PR3 review S1, S2) |  |
| [D-20261206-03](log/2026-12.md#d-20261206-03) | 2026-12-06 | One year closure per organisation and reporting year; new leakage pricing reads the sealed release's parameters; a fresh uncalculated Water invoice is approvable (owner; Round 2 PR3, K2, S10) |  |
| [D-20261206-02](log/2026-12.md#d-20261206-02) | 2026-12-06 | An upload names an inaccessible company only for a unique exact match the uploader can already read; another organisation's names are unknown; a final zero makes no draft (owner; Round 2 item 29) |  |
| [D-20261206-01](log/2026-12.md#d-20261206-01) | 2026-12-06 | One central reporter tile per organisation opens the common entry form for the granted pairs; ordinary company roles keep their tiles (owner; Round 2 item 27, K5) |  |
| [D-20261204-03](log/2026-12.md#d-20261204-03) | 2026-12-04 | A bulk row with a record number is a repeat when the mapped record-number column's header and its full number match, within the organisation and category; the company is not in the key; number-only digests stored earlier still match (owner; Phase 3 Fixes v3 item 15, option C, PR #407) |  |
| [D-20261204-02](log/2026-12.md#d-20261204-02) | 2026-12-04 | A unique exact register match keeps its precedence over a saved answer, a saved "out of scope" answer included; no code change, the risk filed (owner; Phase 3 Fixes v3 item 13, PR #405) |  |
| [D-20261204-01](log/2026-12.md#d-20261204-01) | 2026-12-04 | Phase 3 Fixes v3: Codex implements four sequential pull requests, Claude Code only reviews them, and one records pull request follows; PR #399 waits until the four finish (owner) |  |
| [D-20261202-05](log/2026-12.md#d-20261202-05) | 2026-12-02 | No slot is needed to start contract or migration work; concurrent writes stay coordinated, migration order is reviewed and no parallel migration generation on one database; a contract or migration change still merges alone and first (owner) |  |
| [D-20261202-04](log/2026-12.md#d-20261202-04) | 2026-12-02 | The repository cleanup ships as one PR, an exception to "contract changes merge alone and first" for that change only; the template import's web layer is retired, its API kept (owner) |  |
| [D-20261202-03](log/2026-12.md#d-20261202-03) | 2026-12-02 | LP2-05 handed to Codex in three PRs; task 5.1 evaluated on one full main run (22m32s, over the 20-minute tuning target); serial E2E CI kept and the shard pilot waived (owner) |  |
| [D-20261202-02](log/2026-12.md#d-20261202-02) | 2026-12-02 | The rest of group B of the phase3 follow-ups: 7, 10 and 17 closed; 1, 2, 3, 8, 9, 16 and 23 tied to their work; 4, 12, 13 and 15 external; item 27 left open until the owner has talked with the team (owner) |  |
| [D-20261202-01](log/2026-12.md#d-20261202-01) | 2026-12-02 | Group B of the phase3 follow-ups: only a manager of saved choices saves an answer that hides rows; a central reporter is not listed a saved answer outside its grant; Reports names an unavailable selection so and disables its export (owner; items 14, 19, 28) |  |
| [D-20261201-12](log/2026-12.md#d-20261201-12) | 2026-12-01 | An in-flight upload claimable with the runtime credentials is accepted for the pilot; storing the upload's row before its bytes is left to LP5-02 (owner; external review P1 of phase3 follow-ups group A) |  |
| [D-20261201-11](log/2026-12.md#d-20261201-11) | 2026-12-01 | D14's "explicitly selected subsidiary" includes the company of a company membership: a company role reads its own company's physical intensity metrics without naming it; a central reporter and the whole organisation stay on revenue (owner; phase3 follow-ups group A, item 25) |  |
| [D-20261201-10](log/2026-12.md#d-20261201-10) | 2026-12-01 | Three answers after the owner's review of the phase3 branch: the bulk choice routes verify the bearer before reading their 24 MiB body; a company's screens list only reports about it; a central reporter grant is edited with the whole organisation selected | — |
| [D-20261201-09](log/2026-12.md#d-20261201-09) | 2026-12-01 | The generic bulk upload replaces the provider fuel files, with five rules the owner answered: a yearly-beside-monthly note, releasing stuck rows, repeats (option A), the same file again (option C), `.xls` up to 8 MiB (owner; Bug Report v5 items 11–16) |  |
| [D-20261201-08](log/2026-12.md#d-20261201-08) | 2026-12-01 | The evidence assistant is off by default (owner; Bug Report v5 item 15; changes only the default of C2's switch in D-20261128-01) |  |
| [D-20261201-07](log/2026-12.md#d-20261201-07) | 2026-12-01 | Plates are stored in clear, in the staged rows only, and the uploaded file is kept (owner; design D11; replaces C19 of D-20261127-01; D24 owns it) |  |
| [D-20261201-06](log/2026-12.md#d-20261201-06) | 2026-12-01 | A central reporter is a membership with a role, categories and companies; the reporting company is retired for new records; an assigned category closes for the company's own users (owner; Bug Report v5 item 05; replaces C2, C3 and C6 of D-20261126-01) |  |
| [D-20261201-05](log/2026-12.md#d-20261201-05) | 2026-12-01 | The three carried-over accounts on hosted QA need no conversion (owner; replaces D-20261130-01 and C7 of D-20261126-01) |  |
| [D-20261201-04](log/2026-12.md#d-20261201-04) | 2026-12-01 | A role is held per company, and the selected company bounds what a person sees and does (owner; Bug Report v5 items 01 and 03; replaces R1's one role per account and R6 in D-20261125-06; narrows D17 and S10 for the same organisation) |  |
| [D-20261201-03](log/2026-12.md#d-20261201-03) | 2026-12-01 | On screens a location is "Konum" / "Location"; reports keep "İşletme / Tesis" for now (owner; Bug Report v5 item 09; replaces K1's screen name in D-20261112-01) |  |
| [D-20261201-02](log/2026-12.md#d-20261201-02) | 2026-12-01 | A masterkey invites every role, assigns a standard user directly and may make a masterkey; the last masterkey stays (owner; Bug Report v5 item 02; replaces D-20261130-03 and parts of R1 and R3 in D-20261125-06) |  |
| [D-20261201-01](log/2026-12.md#d-20261201-01) | 2026-12-01 | A masterkey's record is decided by any masterkey (owner; Bug Report v5 item 04; replaces part of R1 in D-20261125-06) |  |
| [D-20261130-05](log/2026-11.md#d-20261130-05) | 2026-11-30 | The planning knowledge is split by lifetime and the single planning file is retired (owner, in chat; OpenSpec `reorganise-repo-knowledge`) |  |
| [D-20261130-04](log/2026-11.md#d-20261130-04) | 2026-11-30 | Target dates leave the repository; G5 closes without LP5-02 (owner, in chat) |  |
| [D-20261130-03](log/2026-11.md#d-20261130-03) | 2026-11-30 | Who invites a standard user stays as the documents say (owner, in chat) |  |
| [D-20261130-02](log/2026-11.md#d-20261130-02) | 2026-11-30 | Two confirms of the go-live readiness review closed (owner, in chat) |  |
| [D-20261130-01](log/2026-11.md#d-20261130-01) | 2026-11-30 | Ruling R6's carried-over accounts: no lasting exception (owner, in chat, accepting Claude Code's recommendation from the v4 documents; read… |  |
| [D-20261129-02](log/2026-11.md#d-20261129-02) | 2026-11-29 | Specification v2.1's review follow-ups (owner, in chat, 2026-11-29, accepting Claude Code's recommendations; `calc-engine-v2-1-conformance`) |  |
| [D-20261129-01](log/2026-11.md#d-20261129-01) | 2026-11-29 | The calculation engine follows specification v2.1 (owner, in chat, 2026-11-29; OpenSpec `calc-engine-v2-1-conformance`, `design.md` decisio… |  |
| [D-20261128-04](log/2026-11.md#d-20261128-04) | 2026-11-28 | A fuel batch's history is built before the pilot (owner, in chat, 2026-11-28) |  |
| [D-20261128-03](log/2026-11.md#d-20261128-03) | 2026-11-28 | WP10 PR B: groups 10 and 11 are kept, and a shared invoice's period shift (owner, in chat, 2026-11-28) |  |
| [D-20261128-02](log/2026-11.md#d-20261128-02) | 2026-11-28 | WP10 PR B: the reader's isolation, a timeout's storage, an unavailable reader (owner, in chat, 2026-11-28) |  |
| [D-20261128-01](log/2026-11.md#d-20261128-01) | 2026-11-28 | WP10 `inc29-evidence-assistant`: K1 = B, C1–C11 approved as written, two PRs (owner, in chat, 2026-11-27 and 2026-11-28; OpenSpec `inc29-ev… |  |
| [D-20261127-04](log/2026-11.md#d-20261127-04) | 2026-11-27 | WP9 PR B: the fuel dedupe digest is keyed per organisation (owner, in chat) |  |
| [D-20261127-03](log/2026-11.md#d-20261127-03) | 2026-11-27 | WP9 PR B: task 6.1 narrowed (owner, in chat) |  |
| [D-20261127-02](log/2026-11.md#d-20261127-02) | 2026-11-27 | WP9: the real fuel files and A1–A15 are QA's acceptance test, not inputs to the build (owner, in chat) |  |
| [D-20261127-01](log/2026-11.md#d-20261127-01) | 2026-11-27 | WP9 `inc28-fuel-bulk`: C1–C20 approved as written, two PRs (owner, in chat) |  |
| [D-20261126-01](log/2026-11.md#d-20261126-01) | 2026-11-26 | WP8 `inc26-central-reporter-onboarding`: the documents decide, nothing beyond them (owner, in chat) |  |
| [D-20261125-08](log/2026-11.md#d-20261125-08) | 2026-11-25 | WP7 `inc26-group-tree`: the v4 documents decide every open point (owner, in chat); where they are silent, the narrowest reading consistent… |  |
| [D-20261125-07](log/2026-11.md#d-20261125-07) | 2026-11-25 | WP6: evidence files are read within a standard user's categories (owner, in chat; OpenSpec `inc26-roles-approval-chain`, design Decision 6… |  |
| [D-20261125-06](log/2026-11.md#d-20261125-06) | 2026-11-25 | WP6 `inc26-roles-approval-chain`: six rulings (owner, in chat, after the five v4 documents were read again; OpenSpec `inc26-roles-approval-… |  |
| [D-20261125-05](log/2026-11.md#d-20261125-05) | 2026-11-25 | WP5 `uat4-review-resubmit`: three rulings (owner, in chat, from the v4 documents; OpenSpec `uat4-review-resubmit`) |  |
| [D-20261125-04](log/2026-11.md#d-20261125-04) | 2026-11-25 | No separate records PR for WP3 and WP4 (owner, in chat) |  |
| [D-20261125-03](log/2026-11.md#d-20261125-03) | 2026-11-25 | WP4: a 2 h server inactivity backstop (owner, in chat, on the round-1 review of #362) |  |
| [D-20261125-02](log/2026-11.md#d-20261125-02) | 2026-11-25 | WP4 `uat4-idle-session` goes to Codex (owner, in chat) |  |
| [D-20261125-01](log/2026-11.md#d-20261125-01) | 2026-11-25 | OpenSpec is kept locally only (owner, in chat) |  |
| [D-20261124-05](log/2026-11.md#d-20261124-05) | 2026-11-24 | WP3: fire suppression as its own category (BUG-12), and its factor edition (owner, in chat, `/opsx:apply`; OpenSpec `uat4-fire-suppression-… |  |
| [D-20261124-04](log/2026-11.md#d-20261124-04) | 2026-11-24 | WP2: the refrigerant refill rule (BUG-17), and its handover to Codex (owner, in chat) |  |
| [D-20261124-03](log/2026-11.md#d-20261124-03) | 2026-11-24 | UAT round 4: the v4 documents are followed as written, and the sprint has its own tracking file (owner, in chat) |  |
| [D-20261124-02](log/2026-11.md#d-20261124-02) | 2026-11-24 | G4 is met, on the owner's word (owner, in chat) |  |
| [D-20261124-01](log/2026-11.md#d-20261124-01) | 2026-11-24 | D05 and the independent check are met inside G4's QA run (owner, in chat) |  |
| [D-20261123-01](log/2026-11.md#d-20261123-01) | 2026-11-23 | UAT round 3's remnants: the D9 hosted retest is dropped and S1 is closed (owner, in chat) |  |
| [D-20261120-01](log/2026-11.md#d-20261120-01) | 2026-11-20 | UAT round 3: the spec v2.5 increment (natural gas in kWh; self-generation behind the meter, Case A) and the round's remnants (owner, in cha… |  |
| [D-20261113-03](log/2026-11.md#d-20261113-03) | 2026-11-13 | The gas on `/review` covers every typed category (owner, in chat, `/opsx:propose`; OpenSpec `uat2-review-shows-gas`) |  |
| [D-20261113-02](log/2026-11.md#d-20261113-02) | 2026-11-13 | The multi-gas refrigerant form's design (K5 option B, LP7-07): the owner's answers to its approach questions (in chat, `/opsx:propose`; Ope… |  |
| [D-20261113-01](log/2026-11.md#d-20261113-01) | 2026-11-13 | The first-period typo ceiling (K4-3a option B): the owner's answers on its edges (in chat, `/opsx:propose`; OpenSpec `uat2-anomaly-typo-cei… |  |
| [D-20261112-01](log/2026-11.md#d-20261112-01) | 2026-11-12 | UAT round 2 team decisions (K1, K2, K4, K5, S1–S3) and the owner's follow-ups (team memo of 2026-11-11 from the CEO and COO, `docs/uat/Kara… |  |
| [D-20261111-03](log/2026-11.md#d-20261111-03) | 2026-11-11 | Self-service registration: the owner's decisions (in chat via `/opsx:explore`; OpenSpec `self-service-registration`) |  |
| [D-20261111-02](log/2026-11.md#d-20261111-02) | 2026-11-11 | Data Entry layout (BUG-R2-05): four decisions (owner, in chat; OpenSpec `uat2-data-entry-layout`) |  |
| [D-20261111-01](log/2026-11.md#d-20261111-01) | 2026-11-11 | Anomaly check on short history (BUG-R2-07, tier 2): seven decisions (owner, in chat via `/opsx:explore`; OpenSpec `uat2-anomaly-short-histo… |  |
| [D-20261110-04](log/2026-11.md#d-20261110-04) | 2026-11-10 | Record edit (BUG-R2-03): seven decisions and the evidence rule (owner, in chat via `/opsx:explore`; OpenSpec `uat2-record-edit`) |  |
| [D-20261110-03](log/2026-11.md#d-20261110-03) | 2026-11-10 | K3's design: evidence at submit and approve (owner, in chat; OpenSpec `uat2-evidence-scope12`) |  |
| [D-20261110-02](log/2026-11.md#d-20261110-02) | 2026-11-10 | UAT round 2: the plan's decisions, and marine gas oil in the pilot (owner, in chat; OpenSpec `uat2-mgo-factor-edition`) |  |
| [D-20261110-01](log/2026-11.md#d-20261110-01) | 2026-11-10 | The root SPF record ends in `-all` (owner, during the LP2-04 cutover) |  |
| [D-20261109-02](log/2026-11.md#d-20261109-02) | 2026-11-09 | LP2-04 on hosted QA only: domain, hostnames, sender and availability tests (owner, in chat; OpenSpec `lp2-04-qa-domain-mail`) |  |
| [D-20261109-01](log/2026-11.md#d-20261109-01) | 2026-11-09 | After G2: the order of work, the pilot's main total and the gate audit's rulings (owner, in chat; every recommendation taken) |  |
| [D-20261108-01](log/2026-11.md#d-20261108-01) | 2026-11-08 | G2's scope, RPO/RTO and how its evidence counts (owner, in chat, 2026-11-07 and 2026-11-08) |  |
| [D-20261107-02](log/2026-11.md#d-20261107-02) | 2026-11-07 | Claude Code orchestrates and plans; Codex implements assigned tasks (owner, in chat) |  |
| [D-20261107-01](log/2026-11.md#d-20261107-01) | 2026-11-07 | L10 8.8: evidence by attestation, a full rerun, mail rows carried, drills kept short (owner, in chat) |  |
| [D-20261106-02](log/2026-11.md#d-20261106-02) | 2026-11-06 | Year pickers show the current year and the ten before it; unit labels are bare symbols; the L10 UI fixes ship in one PR (owner, in chat) |  |
| [D-20261106-01](log/2026-11.md#d-20261106-01) | 2026-11-06 | L10 closure re-planned; the TR factor load moves inside L10 (owner, in chat) |  |
| [D-20261105-04](log/2026-11.md#d-20261105-04) | 2026-11-05 | The golden tests load the real TR releases (owner, in chat, option A) |  |
| [D-20261105-03](log/2026-11.md#d-20261105-03) | 2026-11-05 | Billed GCV acceptance range (owner, in chat, in place of the COO's approval) |  |
| [D-20261105-02](log/2026-11.md#d-20261105-02) | 2026-11-05 | LP4-02 PR2 review decisions (owner, in chat) |  |
| [D-20261105-01](log/2026-11.md#d-20261105-01) | 2026-11-05 | LP4-02 proceeds from the TR factor package as written; QA deploy re-enabled (owner, in chat) |  |
| [D-20261104-01](log/2026-11.md#d-20261104-01) | 2026-11-04 | L10 closes on ci4-1 functional/operational acceptance; temporary single writer (owner, in chat) |  |
| [D-20261102-09](log/2026-11.md#d-20261102-09) | 2026-11-02 | Close existing L9 onboarding scope; consolidate later acceptance |  |
| [D-20261102-08](log/2026-11.md#d-20261102-08) | 2026-11-02 | A4 consultant owner positive read observed; next A5 only |  |
| [D-20261102-07](log/2026-11.md#d-20261102-07) | 2026-11-02 | A3 owner positive read observed; next A4 only |  |
| [D-20261102-06](log/2026-11.md#d-20261102-06) | 2026-11-02 | A2 positive read observed; remaining roles separately scoped |  |
| [D-20261102-05](log/2026-11.md#d-20261102-05) | 2026-11-02 | R004-A1 subset observed; R004-A2 route chosen |  |
| [D-20261102-04](log/2026-11.md#d-20261102-04) | 2026-11-02 | r004 source selected; acceptance rebound and operation approvals retained |  |
| [D-20261102-03](log/2026-11.md#d-20261102-03) | 2026-11-02 | A4D1 one-attempt approval consumed |  |
| [D-20261102-02](log/2026-11.md#d-20261102-02) | 2026-11-02 | A4D1 preparation and source separation |  |
| [D-20261102-01](log/2026-11.md#d-20261102-01) | 2026-11-02 | Owner-authorized deployment split |  |
| [D-20261101-37](log/2026-11.md#d-20261101-37) | 2026-11-01 | A2 failure does not authorize a replay |  |
| [D-20261101-36](log/2026-11.md#d-20261101-36) | 2026-11-01 | First-admin execution reuses source business logic with bounded owner controls |  |
| [D-20261101-35](log/2026-11.md#d-20261101-35) | 2026-11-01 | First-admin preflight must not be mistaken for creation authority |  |
| [D-20261101-34](log/2026-11.md#d-20261101-34) | 2026-11-01 | A0R1 closes only Auth/collation; A1 must contain SDK retries and cleanup |  |
| [D-20261101-33](log/2026-11.md#d-20261101-33) | 2026-11-01 | A0 failure does not establish a bootstrap or credential cause |  |
| [D-20261101-32](log/2026-11.md#d-20261101-32) | 2026-11-01 | L9 owner inputs and read-only prerequisite boundary |  |
| [D-20261101-31](log/2026-11.md#d-20261101-31) | 2026-11-01 | L8 closes at the controlled synthetic-QA deployment/dependency boundary |  |
| [D-20261101-30](log/2026-11.md#d-20261101-30) | 2026-11-01 | Link presence is not a pagination contract for the login HTML page |  |
| [D-20261101-29](log/2026-11.md#d-20261101-29) | 2026-11-01 | LC2 incomplete web check retains the full acceptance gate |  |
| [D-20261101-28](log/2026-11.md#d-20261101-28) | 2026-11-01 | LC1 POST415 requires a transport correction, not weaker acceptance |  |
| [D-20261101-27](log/2026-11.md#d-20261101-27) | 2026-11-01 | Finish L8 with one combined acceptance operation, not another deployment |  |
| [D-20261101-26](log/2026-11.md#d-20261101-26) | 2026-11-01 | WD1 establishes a current null collection shape, not the historical AR1 cause |  |
| [D-20261101-25](log/2026-11.md#d-20261101-25) | 2026-11-01 | WD1 diagnoses the current web response without repairing or accepting it |  |
| [D-20261101-24](log/2026-11.md#d-20261101-24) | 2026-11-01 | AR1 readback reached web source validation but remains incomplete |  |
| [D-20261101-23](log/2026-11.md#d-20261101-23) | 2026-11-01 | AR1 scopes representation handling to two exact application readbacks |  |
| [D-20261101-22](log/2026-11.md#d-20261101-22) | 2026-11-01 | AD1 observed the known display region without changing the original guard |  |
| [D-20261101-21](log/2026-11.md#d-20261101-21) | 2026-11-01 | AD1 separates current API diagnostics from deployment acceptance |  |
| [D-20261101-20](log/2026-11.md#d-20261101-20) | 2026-11-01 | AA2 APPLY succeeded but deployment readback did not complete |  |
| [D-20261101-19](log/2026-11.md#d-20261101-19) | 2026-11-01 | Prepare AA2 as a conditional exact AP2 deployment |  |
| [D-20261101-18](log/2026-11.md#d-20261101-18) | 2026-11-01 | AP2 executed once and produced the new r003 saved plan |  |
| [D-20261101-17](log/2026-11.md#d-20261101-17) | 2026-11-01 | Prepare AP2 against the existing application backend |  |
| [D-20261101-16](log/2026-11.md#d-20261101-16) | 2026-11-01 | SV3 executed once under explicit approval |  |
| [D-20261101-15](log/2026-11.md#d-20261101-15) | 2026-11-01 | Bind r003 offline; keep SV3 separate from deployment |  |
| [D-20261101-14](log/2026-11.md#d-20261101-14) | 2026-11-01 | IB2 approved and produced a new candidate |  |
| [D-20261101-13](log/2026-11.md#d-20261101-13) | 2026-11-01 | Prepare IB2 as a new immutable build operation |  |
| [D-20261101-12](log/2026-11.md#d-20261101-12) | 2026-11-01 | ED1 approved and collected once |  |
| [D-20261101-11](log/2026-11.md#d-20261101-11) | 2026-11-01 | Prepare L8-ED1 instead of replaying the build |  |
| [D-20261101-10](log/2026-11.md#d-20261101-10) | 2026-11-01 | IB1 approved once, stopped at environment binding |  |
| [D-20261101-09](log/2026-11.md#d-20261101-09) | 2026-11-01 | Prepare L8-IB1 local builds under a new approval |  |
| [D-20261101-08](log/2026-11.md#d-20261101-08) | 2026-11-01 | INT-D1 approved and completed once |  |
| [D-20261101-07](log/2026-11.md#d-20261101-07) | 2026-11-01 | Prepare separate Integration qualification operation |  |
| [D-20261101-06](log/2026-11.md#d-20261101-06) | 2026-11-01 | NC-G1 bounded proposed-source observation |  |
| [D-20261101-05](log/2026-11.md#d-20261101-05) | 2026-11-01 | Owner selects new candidate under existing release gates |  |
| [D-20261101-04](log/2026-11.md#d-20261101-04) | 2026-11-01 | E2E-D1 observation and qualification constraint |  |
| [D-20261101-03](log/2026-11.md#d-20261101-03) | 2026-11-01 | Explicit same-scope AA1 retry and separate E2E-D1 diagnostic preparation |  |
| [D-20261101-02](log/2026-11.md#d-20261101-02) | 2026-11-01 | L8-AA1 approved once and stopped before Azure authentication |  |
| [D-20261101-01](log/2026-11.md#d-20261101-01) | 2026-11-01 | L8-AA1 conditional initial deployment chosen after offline gate assessment |  |
| [D-20261031-07](log/2026-10.md#d-20261031-07) | 2026-10-31 | L8-AP1 approved once; saved application PLAN accepted by executor |  |
| [D-20261031-06](log/2026-10.md#d-20261031-06) | 2026-10-31 | L8-AP1 prepared for separate saved PLAN approval |  |
| [D-20261031-05](log/2026-10.md#d-20261031-05) | 2026-10-31 | L8-PRE1 approved once and observations collected; no PLAN authority |  |
| [D-20261031-04](log/2026-10.md#d-20261031-04) | 2026-10-31 | L8-PRE1 chosen before application PLAN |  |
| [D-20261031-03](log/2026-10.md#d-20261031-03) | 2026-10-31 | L8-SV2 approved once and passed; no deployment authority |  |
| [D-20261031-02](log/2026-10.md#d-20261031-02) | 2026-10-31 | L8-SV2 preparation after offline audience-contract investigation |  |
| [D-20261031-01](log/2026-10.md#d-20261031-01) | 2026-10-31 | L8-TD1 approved once; diagnostic classified, audience guard rejected |  |
| [D-20261030-13](log/2026-10.md#d-20261030-13) | 2026-10-30 | L8-TD1 prepared offline; no live authority |  |
| [D-20261030-12](log/2026-10.md#d-20261030-12) | 2026-10-30 | L8-SV1 approved once and failed; approval consumed |  |
| [D-20261030-11](log/2026-10.md#d-20261030-11) | 2026-10-30 | L8-SV1 preparation continues offline; no live authorization |  |
| [D-20261030-10](log/2026-10.md#d-20261030-10) | 2026-10-30 | L8-M1 approved and executed once; collection accepted, findings open |  |
| [D-20261030-09](log/2026-10.md#d-20261030-09) | 2026-10-30 | L8 offline scope prepared; no owner live approval yet |  |
| [D-20261030-08](log/2026-10.md#d-20261030-08) | 2026-10-30 | L7-SG-A1 approved and applied once |  |
| [D-20261030-07](log/2026-10.md#d-20261030-07) | 2026-10-30 | L7-SG-P1 accepted; L7-SG-A1 prepared, unapproved |  |
| [D-20261030-06](log/2026-10.md#d-20261030-06) | 2026-10-30 | L7-SG-P1 prepared, no live authority |  |
| [D-20261030-05](log/2026-10.md#d-20261030-05) | 2026-10-30 | L7-RG-A1 approved and applied once |  |
| [D-20261030-04](log/2026-10.md#d-20261030-04) | 2026-10-30 | L7-RG-A1 prepared; live approval pending |  |
| [D-20261030-03](log/2026-10.md#d-20261030-03) | 2026-10-30 | L7-RG-P2 accepted, approval consumed |  |
| [D-20261030-02](log/2026-10.md#d-20261030-02) | 2026-10-30 | L7 merged-source PLAN preparation |  |
| [D-20261030-01](log/2026-10.md#d-20261030-01) | 2026-10-30 | L7 rejected PLAN and local foundation normalization |  |
| [D-20261029-04](log/2026-10.md#d-20261029-04) | 2026-10-29 | L6 local transport repair and immutable release preservation |  |
| [D-20261029-03](log/2026-10.md#d-20261029-03) | 2026-10-29 | L3 partial foundation and recovery scope |  |
| [D-20261029-02](log/2026-10.md#d-20261029-02) | 2026-10-29 | L1b provenance reconciled and service principal completed |  |
| [D-20261029-01](log/2026-10.md#d-20261029-01) | 2026-10-29 | L1b approval and unexpected application stop |  |
| [D-20261028-05](log/2026-10.md#d-20261028-05) | 2026-10-28 | LP2-HQ L1 owner inputs and evidence boundary |  |
| [D-20261028-04](log/2026-10.md#d-20261028-04) | 2026-10-28 | WP-3 execution order clarification; O1–O7 unchanged |  |
| [D-20261028-03](log/2026-10.md#d-20261028-03) | 2026-10-28 | WP-2 implementation boundary, owner in chat |  |
| [D-20261028-02](log/2026-10.md#d-20261028-02) | 2026-10-28 | THE HOSTED PHASE'S DECISIONS O1–O7 AS RECOMMENDED (owner, in chat: "continue with your recommendations", after a full documentation sweep a… |  |
| [D-20261028-01](log/2026-10.md#d-20261028-01) | 2026-10-28 | QA AND THE PILOT ON SUPABASE CLOUD + AZURE; THE SELF-HOSTED ROUTE PAUSED, NOTHING DELETED; CODEX RUNS THE PROJECT (owner, in chat, in two m… |  |
| [D-20261027-03](log/2026-10.md#d-20261027-03) | 2026-10-27 | THE BRIDGE'S REMAINING DECISIONS D1, D3, D4 AS RECOMMENDED (owner, in chat: all decisions approved, the open ones as recommended) |  |
| [D-20261027-02](log/2026-10.md#d-20261027-02) | 2026-10-27 | THE BRIDGE'S TERRAFORM SCOPE: OPTION A (owner, in chat, choosing between A — all Azure in Terraform, Supabase Cloud on the reviewed scripts… |  |
| [D-20261027-01](log/2026-10.md#d-20261027-01) | 2026-10-27 | EMAIL PROVIDER: AZURE COMMUNICATION SERVICES EMAIL, NOT RESEND (owner, in chat: use Azure's SMTP product instead of Resend in every documen… |  |
| [D-20261026-04](log/2026-10.md#d-20261026-04) | 2026-10-26 | A TEMPORARY HOSTED-SUPABASE QA BRIDGE; CLAUDE CODE BUILDS IT, CODEX TAKES R3 (owner, in chat: QA must be handed over within two to three da… |  |
| [D-20261026-03](log/2026-10.md#d-20261026-03) | 2026-10-26 | R3 OPTION C PR-C1b: K1–K6 AS RECOMMENDED (owner, in chat: "K1–K6 as you recommended: K1 yes, K2 yes, K3 pull in, K4 U1, K5 yes, K6 the prof… |  |
| [D-20261026-02](log/2026-10.md#d-20261026-02) | 2026-10-26 | #233: THE DB REPLACEMENT-REGRESSION PAYLOAD IN PUBLIC GIT ACCEPTED (owner, in chat, confirming that the merge was the acceptance the PR ask… |  |
| [D-20261026-01](log/2026-10.md#d-20261026-01) | 2026-10-26 | AZURE LANES SPLIT AGAIN: R3 STAYS WITH CLAUDE CODE, CODEX PREPARES THE APPLICATION DEPLOYMENT (owner, in chat, after Codex's limits were ra… |  |
| [D-20261025-05](log/2026-10.md#d-20261025-05) | 2026-10-25 | ALL REMAINING AZURE/LP2 WORK TO CLAUDE CODE WHILE R3 IS OPEN (owner, in chat: continue R3 if Supabase QA needs it) | superseded 2026-10-26 (its own text; see D-20261026-01) |
| [D-20261025-04](log/2026-10.md#d-20261025-04) | 2026-10-25 | R3 OPTION C: D1–D22 AS RECOMMENDED (owner, in chat: "continue with the recommendations for the rest", after a checkpoint that named D12 and… |  |
| [D-20261025-03](log/2026-10.md#d-20261025-03) | 2026-10-25 | R3 B COLLECTOR RULES (owner, in chat; implemented by #226) |  |
| [D-20261025-02](log/2026-10.md#d-20261025-02) | 2026-10-25 | LP4-04: THE TURKISH DOMAIN-LANGUAGE REVIEW APPROVED (owner, in chat: "Türkçe incelemeyi onaylıyorum işaretleyebilirsin") |  |
| [D-20261025-01](log/2026-10.md#d-20261025-01) | 2026-10-25 | LP4-04 SLICE 2 PR C: P1–P11, ALL AS RECOMMENDED (owner, in chat: "onaylıyorum önerilenlerle başla"; drafted by Claude Code from a read-only… |  |
| [D-20261024-07](log/2026-10.md#d-20261024-07) | 2026-10-24 | LP4-04 SLICE 2 PR B: N1–N12, ALL AS RECOMMENDED (owner, in chat: "önerilerle başla"; drafted by Claude Code from a read-only survey of PR B… |  |
| [D-20261024-06](log/2026-10.md#d-20261024-06) | 2026-10-24 | LP4-04 SLICE 2, THE PILOT SCREENS' TR/EN: M1–M10, ALL AS RECOMMENDED (owner, in chat: "onaylıyorum önerilerle devam et"; slots: README and… |  |
| [D-20261024-05](log/2026-10.md#d-20261024-05) | 2026-10-24 | LP4-03 PR C'S EDITOR: D1–D10, ALL AS RECOMMENDED (owner, in chat: "önerilenlerle devam et onaylıyorum"; no shared-types, API or migration s… |  |
| [D-20261024-04](log/2026-10.md#d-20261024-04) | 2026-10-24 | LP4-03 PR B'S SCREENS: P1–P9, ALL AS RECOMMENDED; P2 OPTION A (owner, in chat: "Önerilerle devam et") |  |
| [D-20261024-03](log/2026-10.md#d-20261024-03) | 2026-10-24 | LP4-03'S PLAN: K1–K13, ALL AS RECOMMENDED (owner, in chat: "Önerilerle devam et"; the shared-types slot granted, no migration slot needed) |  |
| [D-20261024-02](log/2026-10.md#d-20261024-02) | 2026-10-24 | LP4-04'S FIRST SLICE: K1–K10, ALL AS RECOMMENDED (owner, in chat; "every permission you asked for": the shared-types slot, the contract in… |  |
| [D-20261024-01](log/2026-10.md#d-20261024-01) | 2026-10-24 | LP3-02 N1 DONE ON THE NIGHTLY E2E (owner, in chat) |  |
| [D-20261023-01](log/2026-10.md#d-20261023-01) | 2026-10-23 | LP4-05 PR C: K1–K12, ALL AS RECOMMENDED (owner, in chat; Codex had no PR C work — a fresh start; slots granted: the migration slot, `apps/w… |  |
| [D-20261022-01](log/2026-10.md#d-20261022-01) | 2026-10-22 | LP3-02 N1: K1–K8, ALL (a) AS RECOMMENDED (owner, in chat; the shared slots granted — shared-types and `api.ts` comments only, no migration) |  |
| [D-20261021-01](log/2026-10.md#d-20261021-01) | 2026-10-21 | LP3-04 PR D'S ISSUANCE: K1–K5, ALL AS RECOMMENDED (owner, in chat; the migration and shared-types slots granted) |  |
| [D-20261020-01](log/2026-10.md#d-20261020-01) | 2026-10-20 | THE SECOND AND THIRD R3 DISPOSABLE ATTEMPTS (owner; recorded by Claude Code under rule 7 from the runs' public records and #195's and #196'… |  |
| [D-20261019-01](log/2026-10.md#d-20261019-01) | 2026-10-19 | THE FIRST R3 DISPOSABLE ATTEMPT (owner; recorded by Claude Code under rule 7 from Codex's private dispatch records) |  |
| [D-20261018-01](log/2026-10.md#d-20261018-01) | 2026-10-18 | THE PRE-R2 DATABASE IMAGE, THE INTERNAL-QA SCOPE AND R2'S APPLY (owner; recorded by Claude Code under rule 7 from #187's description and th… |  |
| [D-20261017-01](log/2026-10.md#d-20261017-01) | 2026-10-17 | THE RUNTIME ROLE'S REACH INTO SUPABASE'S `storage`: CLOSURE (b) (owner, in chat) |  |
| [D-20261015-09](log/2026-10.md#d-20261015-09) | 2026-10-15 | LP3-04 PR C'S CAPTURE: V1–V12, ALL AS RECOMMENDED (owner, in chat; the shared-types slot granted and lanes rule 2 waived for this PR) |  |
| [D-20261015-08](log/2026-10.md#d-20261015-08) | 2026-10-15 | AZURE QA IN SWEDEN CENTRAL, QA BY 2026-11-15 (owner; recorded by Claude Code under rule 7 from #178's description) |  |
| [D-20261015-07](log/2026-10.md#d-20261015-07) | 2026-10-15 | LP3-04'S SERVICE AND ROUTES: THE PLAN, ALL AS RECOMMENDED (1A, 2A; owner, in chat), AND WHAT ITS REVIEW ADDED |  |
| [D-20261015-06](log/2026-10.md#d-20261015-06) | 2026-10-15 | AN OWNER-RUN SELF-HOSTED SUPABASE QA IN SWEDEN CENTRAL (owner; recorded by Claude Code under rule 7 from #175's description) |  |
| [D-20261015-05](log/2026-10.md#d-20261015-05) | 2026-10-15 | LP3-04'S WRITE PATH: ITS CONTRACT (E1–E9), ALL AS RECOMMENDED (owner, in chat) |  |
| [D-20261015-04](log/2026-10.md#d-20261015-04) | 2026-10-15 | LP4-02 B2'S RECORD-LIFECYCLE FOLLOW-UPS (W12'S PR), ALL AS RECOMMENDED (D1a–D4a; owner, in chat), AND WHAT ITS REVIEW ADDED |  |
| [D-20261015-03](log/2026-10.md#d-20261015-03) | 2026-10-15 | WHAT LP3-04 PR B'S IMPLEMENTATION AND REVIEW ADDED TO W1–W13 (Claude Code, within the approved scope; recorded for the owner; (5), a rule W… |  |
| [D-20261015-02](log/2026-10.md#d-20261015-02) | 2026-10-15 | LP3-04 PR B'S PLAN, ALL AS RECOMMENDED (W1–W13; owner, in chat) |  |
| [D-20261015-01](log/2026-10.md#d-20261015-01) | 2026-10-15 | THIS WEEK'S LANES: CODEX STAYS ON THE AZURE STAGING, CLAUDE CODE TAKES THE REST (owner) |  |
| [D-20261013-01](log/2026-10.md#d-20261013-01) | 2026-10-13 | LP4-02 PR B2'S PLAN, ALL AS RECOMMENDED (C1–C7; owner, in chat), C8 REVISED TO OPTION (a), AND WHAT ITS REVIEW ADDED |  |
| [D-20261011-03](log/2026-10.md#d-20261011-03) | 2026-10-11 | WHAT LP4-02 PR B1'S REVIEW ADDED TO P1–P10 (Claude Code, within the approved scope; recorded for the owner) |  |
| [D-20261011-02](log/2026-10.md#d-20261011-02) | 2026-10-11 | LP4-02 PR B'S PLAN, ALL AS RECOMMENDED (P1–P10; owner, in chat), AND ITS GRANTS |  |
| [D-20261011-01](log/2026-10.md#d-20261011-01) | 2026-10-11 | LP4-02'S PLAN, ALL AS RECOMMENDED (L1–L9; owner, in chat); LP4-01 DONE ON TREE EQUALITY |  |
| [D-20261010-03](log/2026-10.md#d-20261010-03) | 2026-10-10 | LP4-01 PR B's SUB-DECISIONS, ALL AS RECOMMENDED (S1–S12; owner, in chat) |  |
| [D-20261010-02](log/2026-10.md#d-20261010-02) | 2026-10-10 | LP4-01's DESIGN, ALL AS RECOMMENDED (K1–K9; owner, in chat) |  |
| [D-20261010-01](log/2026-10.md#d-20261010-01) | 2026-10-10 | CI PULLS DOCKER HUB'S IMAGES THROUGH ITS ECR PUBLIC MIRROR (owner) |  |
| [D-20261009-01](log/2026-10.md#d-20261009-01) | 2026-10-09 | THE ONE-TOOL WEEK ENDS; OQ 14's CHOICES, ALL AS RECOMMENDED |  |
| [D-20261008-01](log/2026-10.md#d-20261008-01) | 2026-10-08 | LP3-01: THE FOUNDATION'S CHOICES, ALL AS RECOMMENDED (K1–K6) |  |
| [D-20261007-01](log/2026-10.md#d-20261007-01) | 2026-10-07 | #154's INDEPENDENT REVIEW: NO SESSIONS IN A RESTORE; LP3-03 DONE ON TREE EQUALITY |  |
| [D-20261006-02](log/2026-10.md#d-20261006-02) | 2026-10-06 | LP3-03 FOLLOW-UPS (#154): WHERE THE RESTORE LIVES, WHAT STAGING ACCEPTS |  |
| [D-20261006-01](log/2026-10.md#d-20261006-01) | 2026-10-06 | PR B: THE CASCADE PATH IS ACCEPTED WITH A DATE (independent review F2) |  |
| [D-20261005-01](log/2026-10.md#d-20261005-01) | 2026-10-05 | ONE-TOOL WEEK: CLAUDE CODE CARRIES BOTH LANES; PR B's INDEPENDENT REVIEW |  |
| [D-20261004-03](log/2026-10.md#d-20261004-03) | 2026-10-04 | LP3-03 PR B: TWO OWNER DECISIONS, GRANTS AND IMPLEMENTATION DEFAULTS |  |
| [D-20261004-02](log/2026-10.md#d-20261004-02) | 2026-10-04 | LP3-03: SIX OWNER DECISIONS AND EIGHT DEFAULTS |  |
| [D-20261004-01](log/2026-10.md#d-20261004-01) | 2026-10-04 | LP1-03: NO CODEX REVIEW (owner) |  |
| [D-20261003-03](log/2026-10.md#d-20261003-03) | 2026-10-03 | LP1-03: THE RUNTIME ROLE AND THE GRANT INVARIANT (implementation decisions, Claude Code; for the owner to confirm at merge) |  |
| [D-20261003-02](log/2026-10.md#d-20261003-02) | 2026-10-03 | LP1-02: FIVE OWNER DECISIONS (ALL AS RECOMMENDED), AND HOW STORAGE BECAME RECOVERABLE |  |
| [D-20261003-01](log/2026-10.md#d-20261003-01) | 2026-10-03 | LP1-01: HOW THE LIFECYCLE IS SERIALISED (implementation decisions, Claude Code; for the owner to confirm at merge) |  |
| [D-20260929-01](log/2026-09.md#d-20260929-01) | 2026-09-29 | LP0-02: THE PILOT DECISIONS, ALL AS RECOMMENDED (D01–D23); D24 OPEN |  |
| [D-20260927-02](log/2026-09.md#d-20260927-02) | 2026-09-27 | TWO PARALLEL LANES; PILOT AS EARLY AS THE GATES ALLOW; ONE WRITER FOR THIS FILE |  |
| [D-20260927-01](log/2026-09.md#d-20260927-01) | 2026-09-27 | ONE PLANNING FILE; PILOT 2027-02-15; PILOT EMAIL = INVITATION + RESET |  |
| [D-20260921-01](log/2026-09.md#d-20260921-01) | 2026-09-21 | LAUNCH SCOPE AND SEQUENCE: THREE USER DECISIONS |  |
| [D-20260919-03](log/2026-09.md#d-20260919-03) | 2026-09-19 | PR7 (EVIDENCE MANY-TO-MANY): NINE CALLS, ALL AS RECOMMENDED |  |
| [D-20260919-02](log/2026-09.md#d-20260919-02) | 2026-09-19 | `caller-text` KEEPS ITS QUOTING GRAMMAR; ONLY ITS COMMENTS ARE TRIMMED |  |
| [D-20260919-01](log/2026-09.md#d-20260919-01) | 2026-09-19 | THE XLSX READER'S DATE MACHINERY STAYS; RETROSPECTIVE DECISION 1a IS AMENDED TO "KEEP", NOT "KEEP AND TRIM" |  |
| [D-20260917-02](log/2026-09.md#d-20260917-02) | 2026-09-17 | WP8 RETROSPECTIVE: FIVE CALLS |  |
| [D-20260917-01](log/2026-09.md#d-20260917-01) | 2026-09-17 | EVERY QUOTED CELL IN A REFUSAL IS DELIMITED, AND THE DELIMITER IS NAMED |  |
| [D-20260916-02](log/2026-09.md#d-20260916-02) | 2026-09-16 | A QUOTE NAMES EVERY INVISIBLE CHARACTER, EVEN ONE THE RULE KEEPS, AND IS BOUNDED SO THE AUDIT ROW STORES IT WHOLE |  |
| [D-20260916-01](log/2026-09.md#d-20260916-01) | 2026-09-16 | CALLER TEXT DROPS EVERY FORMAT CHARACTER, NOT EVERY INVISIBLE ONE; A REFUSAL NAMES WHAT IT DROPS; THE HEADER MATCH STAYS STRICT |  |
| [D-20260913-01](log/2026-09.md#d-20260913-01) | 2026-09-13 | FIX THE WP8 DEFECTS BEFORE HANDING UAT ROUND 2 OVER, NOT DURING IT |  |
| [D-20260901-01](log/2026-09.md#d-20260901-01) | 2026-09-01 | A REPORT DISCLOSES THE WITHDRAWER AS AN OPAQUE UUID, NOT A NAME |  |
| [D-20260831-01](log/2026-08.md#d-20260831-01) | 2026-08-31 | STACKED PRs MUST BE MERGED ONE AT A TIME, WITH THE BASE BRANCH DELETED IN BETWEEN |  |
| [D-20260827-01](log/2026-08.md#d-20260827-01) | 2026-08-27 | WP21: the anomaly baseline is scored strictly, and a re-score never touches a closed period (user, two answers). (1) Three priors or the ru… |  |
| [D-20260823-01](log/2026-08.md#d-20260823-01) | 2026-08-23 | WP20: reports disclose withdrawals by name, and the CSV keeps one table (user, two answers). (1) A named listing, not a bare count — the re… |  |
| [D-20260821-02](log/2026-08.md#d-20260821-02) | 2026-08-21 | `periodValue` is canonicalised in the SERVICE, and the invariant stays app-side. Two calls, both deliberate |  |
| [D-20260821-01](log/2026-08.md#d-20260821-01) | 2026-08-21 | WP19: the review gate applies to every cell (user, three answers). The question WP17 PR 4 deferred rather than smuggled in |  |
| [D-20260816-02](log/2026-08.md#d-20260816-02) | 2026-08-16 | WP17 product decisions (user) + what PR 1's review round changed. (1) Completeness granularity is an explicit per-subsidiary setting, not a… |  |
| [D-20260816-01](log/2026-08.md#d-20260816-01) | 2026-08-16 | WP16 design decisions, settled while the package was built rather than after |  |
| [D-20260731-01](log/2026-07.md#d-20260731-01) | 2026-07-31 | UAT round-1 triage + the four product decisions. Feedback arrived as a developer handoff that deliberately left prioritisation to us; four… |  |
| [D-20260730-03](log/2026-07.md#d-20260730-03) | 2026-07-30 | WP7 decisions (user: "proceed with your recommendations"), settled before any UI was written because all four reshape data or contracts |  |
| [D-20260730-02](log/2026-07.md#d-20260730-02) | 2026-07-30 | WP7 PR 1 review pass (`security-rls` + `qa-auditor` in parallel; both returned no-merge as first committed, both were right) |  |
| [D-20260730-01](log/2026-07.md#d-20260730-01) | 2026-07-30 | Consultant is review-only (user decision, closing the contradiction the review surfaced) |  |
| [D-20260729-02](log/2026-07.md#d-20260729-02) | 2026-07-29 | Four-seat phase-plan review (`architect` + `qa-auditor` + `security-rls` + `data-factors`, per the user's request after the Azure switch) —… |  |
| [D-20260729-01](log/2026-07.md#d-20260729-01) | 2026-07-29 | Cloud provider switched: GCP → Azure (user decision — no credit agreement was reached with GCP; Azure credits are expected) |  |
| [D-20260722-01](log/2026-07.md#d-20260722-01) | 2026-07-22 | Phase 3 started before Phase 2 (confirmed with the user): the GCP credit application is still pending, Phase 2's deploy target is blocked,… |  |
| [D-20260719-01](log/2026-07.md#d-20260719-01) | 2026-07-19 | WP6 design (confirmed with the user): PDF via Puppeteer inside the API — an HTML template string rendered with `page.setContent`, never pri… |  |
| [D-20260718-01](log/2026-07.md#d-20260718-01) | 2026-07-18 | WP5 design (confirmed with the user): targets are subsidiary-level (reuses every RLS/tenant/probe/progress pattern; report spec expects per… |  |
| [D-20260702-04](log/2026-07.md#d-20260702-04) | 2026-07-02 | Analytics aggregation is computed server-side (`GET /emissions/summary`), not in the browser: single source of truth, reusable by Reports l… |  |
| [D-20260702-03](log/2026-07.md#d-20260702-03) | 2026-07-02 | Analytics counts only committed statuses (`submitted`, `under_review`, `approved`, `locked`); drafts and rejected records are excluded |  |
| [D-20260702-02](log/2026-07.md#d-20260702-02) | 2026-07-02 | Demo activity records are seeded (approved, monthly 2024, Scope 1 & 2 only) so analytics is demoable; provenance labelled prototype/DEMO_SO… |  |
| [D-20260702-01](log/2026-07.md#d-20260702-01) | 2026-07-02 | Features without a real backend (targets, intensity) show an explicit "not yet available" state instead of mock numbers |  |
| [D-20260703-01](log/2026-07.md#d-20260703-01) | 2026-07-03 | Agent/skill review before resuming Phase 1: the 7 subagents cover everything through Phase 2 (no additions/removals); revisit at Phase 3 fo… |  |
| [D-20260704-01](log/2026-07.md#d-20260704-01) | 2026-07-04 | Tracking-matrix statuses (FR §2.2 interpretation): `under_review` counts as committed/green (it is submitted data in review); the anomaly f… |  |
| [D-20260706-02](log/2026-07.md#d-20260706-02) | 2026-07-06 | Evidence upload scope + architecture (both confirmed with the user): full scope = capability + enforcement (matrix green + submit-gate need… |  |
| [D-20260707-01](log/2026-07.md#d-20260707-01) | 2026-07-07 | WP1 uniqueness design (confirmed with the user): a single `NULLS NOT DISTINCT` unique index over `(subsidiary, location, year, period, peri… |  |
| [D-20260708-01](log/2026-07.md#d-20260708-01) | 2026-07-08 | WP2 anomaly semantics follow VAR §4 over the looser brief (confirmed with the user): baseline = rolling average of up to 3 prior committed… |  |
| [D-20260715-02](log/2026-07.md#d-20260715-02) | 2026-07-15 | WP3 period-lock semantics (granularity/status-sync/UI confirmed with the user; review-pass hardening): lock unit = one subsidiary's specifi… |  |
| [D-20260715-01](log/2026-07.md#d-20260715-01) | 2026-07-15 | Phase-1 scope + WP4 shape (confirmed with the user in the WP4 plan review): Targets/intensity and Reports stay in Phase 1, not deferred to… |  |
| [D-20260706-01](log/2026-07.md#d-20260706-01) | 2026-07-06 | Post-#11 plan review (all three confirmed with the user): (1) Remaining Phase 1 reordered into 4 work packages — linkage first (data model… |  |
| [D-20260914-01](log/2026-09.md#d-20260914-01) | 2026-09-14 | The XLSX load crash is fixed with our own bounded reader, not exceljs's streaming `WorkbookReader` (user decision) |  |
| [D-20260915-01](log/2026-09.md#d-20260915-01) | 2026-09-15 | *(superseded 2026-09-19 by #126: `@nestjs/throttler` 6.7.0 keeps timers per key, the workaround is deleted and a contract spec pins the beh… | superseded 2026-09-19 by #126 (its own text) |
