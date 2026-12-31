# Execution rules

How a task card is assigned, worked, handed off and called done: the start-here steps, the fixed pilot scope and the architectural rules, the working agreement, the phase map, the definition of done and the copyable templates. The section numbers (B1–B4, B8, B9) are kept from the former planning file so that older references still resolve; the task cards (formerly B5) are in the [backlog](backlog.md). Repository conventions are in [`CLAUDE.md`](../../CLAUDE.md), which governs where the two differ.

## B1. Start here

1. Read [`CLAUDE.md`](../../CLAUDE.md), [`docs/status/STATUS.md`](../status/STATUS.md), your task card in [`docs/plan/backlog.md`](backlog.md), this file's sections B1–B4 and B8–B9, the assessment findings your card cites in [`docs/plan/architecture-assessment-2026-09-27.md`](architecture-assessment-2026-09-27.md) (section C5, F01–F18), and the gates and the order of the milestones in [`docs/plan/launch-plan.md`](launch-plan.md). Then inspect the code. `CLAUDE.md` holds the repository conventions whatever your platform is called; your platform's own system and user instructions still govern how you execute.
2. Read further only what your card points to. A decision cited by identifier (`D-YYYYMMDD-NN`) or by date: find its row in [`docs/decisions/README.md`](../decisions/README.md) and check the index for later amendments and open the applicable entries. Earlier review follow-ups of your package: open its one file from [`docs/plan/open-questions/README.md`](open-questions/README.md); when the index lists none, run `grep -l <card ID> docs/plan/open-questions/*.md` and open only the files it names (a card can be mentioned in another package's group). Read a large group file with `grep` and `offset`/`limit`, not whole. Never read a whole decision log or the whole open-questions directory, and do not treat a dated document as a substitute for checking the code at your base commit.
3. Receive **one task ID** from the orchestrator, with a base commit, a branch and an isolated checkout, an allowed file list and a test environment. Do not choose work another worker may already own.
4. Check that your dependencies are merged, their contracts are identified and no other open branch writes the shared files you need (§ B3.3; no slot is needed to start, [D-20261202-05](../decisions/log/2026-12.md#d-20261202-05)). If you cannot start, prepare a bounded design or test proposal and name the blocker; never invent a missing API or factor value.
5. Work within the assigned task and preserve existing changes. Ask the orchestrator before editing a file outside your allowed files.
6. Deliver code or a reviewable patch, tests, limitations and the handoff of section B9 in your pull-request description. A chat message saying "done" is not release evidence. A design-only task returns its design in the handoff; a durable artefact (a test plan, a runbook) goes in the living document of its subject, never in a new status or handoff file.
7. Commit and push only when the owner has authorised it. The owner merges pull requests; never self-merge. Do not resolve another worker's merge or change a shared checkout on its behalf.
8. Planning state has one writer, the orchestrator ([§ B3](#b3-working-agreement)). Unless you are the orchestrator, do not edit `docs/status/`, `docs/plan/backlog.md`, `docs/decisions/` or `docs/plan/open-questions/`; your status goes in your pull-request description.

**Access note.** A repository-connected tool starts from the starter prompt in section B9. A chat-only tool receives this file, the relevant finding excerpts and the assigned source files; its output is a proposal or a patch until an implementing worker applies and verifies it. Never claim that local commands or cloud checks ran without access to that environment.

## B2. Fixed pilot scope and architectural rules

### Pilot must deliver

- One real holding company, with its subsidiaries and applicable locations.
- Authoritative Türkiye factors for the agreed reporting years; UK factors are out of scope ([D-20261105-01](../decisions/log/2026-11.md#d-20261105-01)).
- Applicable Scope 1 and Scope 2 sources, including mobile combustion and refrigerants.
- Turkish and English journeys, messages and reports, with explicit numeric-input rules.
- All four roles: `masterkey`, `super_admin`, `standard_user`, `auditor` (`USER_ROLES` in `packages/shared-types`). The selected membership determines company and category scope. A central reporter has a separate membership with explicit grants; every role-keyed power is a row of `ROLE_CAPABILITIES`, asked through `can(role, …)`.
- Tenant provisioning and the user lifecycle without ad hoc database edits.
- Account mail includes invitations, password reset and membership notices for existing accounts. Workflow notifications remain post-pilot (LP7-05).
- Consistent, traceable inventory reports; reliable evidence, audit and correction paths.
- A repeatable deployment, tested recovery, operational ownership and signed pilot acceptance.

### Outside the pilot

UK factors, Scope 3, suppliers, report sharing, advanced analytics, dark mode, extra report templates and workflow notification emails. A Scope 3 record stays recordable and is shown separately and labelled, outside the main total ([D-20261109-01](../decisions/log/2026-11.md#d-20261109-01)). Full linked-revision UX is deferred unless the pilot domain owner requires it; the pilot still needs a documented and tested correction procedure. Do not introduce these features as prerequisites without a recorded scope decision.

### Preserve these boundaries

- Keep the Next.js web, the modular NestJS API and PostgreSQL on Supabase.
- `apps/web` calls the backend only through `apps/web/lib/api.ts`; no browser database bypass.
- Shared contracts live in `packages/shared-types`; the web imports them through `@/lib/types`.
- Persist application data only through Prisma (`@tonyai/db`); controllers do not become business-logic containers.
- The API runs as `tonyai_runtime` with BYPASSRLS. Resolve the selected membership in the guard and enforce its scope in each service. For activity records and derived figures, use [recordScopeWhere or recordScopeSql](../../apps/api/src/activity-records/record-scope.ts). Company IDs alone omit category restrictions and the own-record exception. RLS confines direct PostgREST clients. Never `FORCE` RLS.
- Never weaken RLS, role checks, snapshot immutability, period controls or the append-only `audit_log` to make tests pass.
- Never invent emission factors. Record authoritative provenance, version, methodology and permitted use; never present a placeholder value as authoritative.
- Inspect every generated migration for an accidental `DROP` of the raw `NULLS NOT DISTINCT` uniqueness index. Preserve composite evidence tenant constraints.
- Keep code, identifiers, comments and documents English. The exceptions are the ones `CLAUDE.md` lists: the `tr` message catalogue and Turkish test fixtures, and the reviewer-signed TR factor package source, kept as a redacted copy.
- Use an existing library where appropriate; do not replace the bounded XLSX parser or add microservices or queues as unrelated cleanup.
- Do not run seed, reset or E2E cleanup against customer production. A local test helper is not automatically cloud-safe.

## B3. Working agreement

**Who does what** ([D-20261107-02](../decisions/log/2026-11.md#d-20261107-02)). Claude Code is the orchestrator: it defines, sequences and does the work itself, and it is the only writer of planning state. It hands a task to Codex only when the owner explicitly asks, with a self-contained task card built from the starter prompt below. Codex then works on its own branch and pull request, following [`AGENTS.md`](../../AGENTS.md), and puts its status in its pull-request description; the orchestrator reviews that pull request and records it after it merges. The owner decides, reviews and merges.

### B3.1 Responsibilities are portable between platforms

| Responsibility | Owns | Typical output |
|---|---|---|
| Orchestrator / integrator | Task assignment, base commits, dependency order, shared-file reservations, planning state, final integration evidence | Assignment, conflict-resolution plan, updated `STATUS.md` and backlog row |
| Integrity worker | Record and evidence transactions, concurrency and tenant invariants | Small backend pull requests and real-database failure and race tests |
| Cloud worker | Infrastructure, deployment, environment configuration and recovery | Reproducible environment, exact-image smoke, operational evidence |
| Product worker | Reporting context, customer flows and localisation | UI/API integration and role and locale acceptance |
| Domain/data worker | Factor model, sources, inventory boundaries and golden calculations | Reviewed contracts, source manifest, imports and domain examples |
| Independent reviewer / QA | Security, domain-contract and acceptance review | Findings with file references and reproducible evidence |

These are roles, not a statement that one model is more capable. One platform may take different roles in separate tasks. A sensitive change needs a review independent of its implementation, by the review seats `CLAUDE.md` requires. Domain, customer, legal and launch decisions stay with the people who own them.

### B3.2 Isolation rules

1. **One task, one branch, one isolated worktree or clone.** Start from the orchestrator's exact commit. Branch prefixes follow `CLAUDE.md`: `feat/`, `chore/`, `fix/`.
2. **No simultaneous writers in one checkout.** Read-only reviews may share source access; implementation uses isolated checkouts.
3. **One owner per shared resource.** The orchestrator agrees a reservation; it is not acquired by racing edits. Independent chats do not synchronise with each other.
4. **Test data needs isolation too.** Use separate database or Supabase instances, storage namespaces, ports and environment files where feasible; otherwise reserve the shared test stack and serialise data-changing tests. Separate worktrees alone do not isolate a database.
5. **Use stable interfaces.** A consumer starts executable integration after its dependency's contract has merged. Before that it may prepare a design or a clearly labelled fixture against an agreed draft, but cannot claim end-to-end completion.
6. **Recheck after integration.** Individually green branches can break when combined. Merge one change at a time, update the next branch and rerun the affected checks on the combined commit.
7. **No automatic takeover.** A stalled owner hands off, or the orchestrator reassigns the task. Inactivity does not permit a second implementation.

### B3.3 Shared resources that need coordination

No slot is needed to start work on the contract surface (`packages/shared-types/src/index.ts`, `apps/web/lib/api.ts`, the error-code registry) or on a migration ([D-20261202-05](../decisions/log/2026-12.md#d-20261202-05)). Such a change still merges alone and first, before its consumers, except for an explicit owner decision. [D-20261230-04](../decisions/log/2026-12.md#d-20261230-04) allows each named LP4-10 change 01–08 to include its own contract and migration in its feature PR. Changes 09–15 have no such exception yet. The table below states the default rules. Concurrent writes to any shared file in this table are coordinated through the orchestrator (§ B3.2, rule 3). A shared test stack is still reserved, and its data-changing tests serialised (§ B3.2, rule 4). The other rows keep their own rule.

| Resource | Why it conflicts | Coordination rule |
|---|---|---|
| Prisma schema, migration directory and seed | Several tasks reshape related data and raw SQL constraints | One writer at a time through the orchestrator; review the migration order against `main` before merging and test the full chain. Never run concurrent schema generation on a shared database. A migration merges alone and first. |
| `packages/shared-types/src/index.ts` | Roles, factors, reports, pagination and errors share one contract surface | Publish a small contract change alone and first; one writer at a time; give consumers its commit. |
| `apps/web/lib/api.ts`, the auth store, the shared shell | Most UI tasks need them | Coordinate concurrent writes through the orchestrator; an `api.ts` contract change merges alone and first, and foundation changes integrate before consumers. |
| Record, evidence and period services | Their checks, locks and transactions share one protocol | No independent competing lifecycle refactor. |
| Report and emissions services and pages | Coverage, dataset, year and localisation touch the same paths | Land context and contracts first; localise a feature's final copy with its owner. |
| Root package manifests and lockfile | Tool and dependency additions conflict | Batch dependency decisions through one owner; never resolve by deleting lockfile sections. |
| CI, Dockerfiles, shared test setup | Every worker depends on them | The cloud or QA owner reserves edits; consumers receive the changed commit or configuration. |
| Planning state (`docs/status/`, `docs/plan/backlog.md`, `docs/decisions/`, `docs/plan/open-questions/`) and `README.md` | Every worker could rewrite the status | The orchestrator updates them in the pull request of its own change and records a delegated task's merged pull request from its description in its next change. No one else edits them. |

### B3.4 Status and ownership protocol

Use `BACKLOG → READY → IN_PROGRESS → IN_REVIEW → INTEGRATED → DONE`. Use `BLOCKED` with a named dependency or decision; use `DEFERRED` only for approved exclusions or post-pilot work.

- `READY`: dependencies integrated, relevant decisions settled, owner and resources assigned.
- `IN_REVIEW`: implementation and handoff available, required checks stated honestly.
- `INTEGRATED`: the owner has merged the change; combined verification is pending.
- `DONE`: acceptance criteria pass on the integrated commit, required reviews are closed and documentation is current.
- An accepted contract can release its consumers before every task in its broader phase finishes.
- Pilot task cards begin **unassigned / BACKLOG**; LP7 expansion cards begin **DEFERRED**. No checkbox implies that work has been run.

The orchestrator keeps the one assignment ledger, in [`docs/plan/backlog.md`](backlog.md). The owner named in a `BACKLOG` row is a suggestion from earlier planning; the orchestrator names the owner at dispatch, and Codex only when the owner asks ([D-20261107-02](../decisions/log/2026-11.md#d-20261107-02)). There is no external tracker and there are no handoff files; workers keep no competing status boards. A handoff goes in the task's pull-request description. A finished card is reduced to one line naming the card, its outcome and its pull requests.

## B4. Phase overview and dependency map

**IDs use `LP` to avoid confusion with the old Phase 0–5 and WP numbers.** LP0 is launch coordination, not a rebuild of the foundation already delivered. Phase numbers group work; they do not require the phases to run one after another.

| Phase | Outcome | Start condition | Parallel opportunity | Exit gate |
|---|---|---|---|---|
| LP0 | Clean baseline, ownership and pilot decisions | Immediately | Domain and access preparation, read-only investigation | G0: assignable, agreed work |
| LP1 | Reliable record, evidence and tenant invariants | LP0-01; relevant policies from LP0-02 | LP2 and foundation work in LP3 | G1: integrity demonstrated |
| LP2 | Reproducible controlled staging | LP0-01; cloud access | LP1 and LP3 | G2: labelled staging works |
| LP3 | Published contracts and product foundations | LP0-01; relevant decisions | Disjoint foundation tasks with reserved shared files | G3: downstream contracts stable |
| LP4 | Complete pilot product | Task-specific LP1/LP3 dependencies | Separate customer, factor and report tasks | G4: complete agreed pilot scope |
| LP5 | Qualified release candidate | Integrated LP1–LP4 | Independent assessments on isolated environments | G5: production go/no-go evidence |
| LP6 | One customer live and first close reconciled | G5 and the owner's launch approval | Support, monitoring and controlled fixes | G6: pilot validated |
| LP7 | Post-pilot expansion / GA | G6 and prioritisation | Only with isolated contracts and resources | G7: separately agreed GA scope |

```mermaid
flowchart TD
    LP0[LP0: baseline and decisions] --> LP1[LP1: integrity]
    LP0 --> LP2[LP2: staging]
    LP0 --> LP3[LP3: foundations and contracts]
    LP1 --> LP4[LP4: pilot product]
    LP3 --> LP4
    LP2 --> LP5[LP5: release qualification]
    LP1 --> LP5
    LP4 --> LP5
    LP5 --> LP6[LP6: controlled pilot]
    LP6 --> LP7[LP7: GA and expansion]
```

The diagram is phase-level. **The `Depends on` field of each card is the executable dependency list.** A task may be split into several pull requests that keep the parent ID and its acceptance gate; the parent is not done because its first pull request merged. Which gates are met, and the owner's order of the remaining milestones, are in the [launch plan](launch-plan.md).

## B8. Traceability and definition of done

| Assessment finding ([C5](architecture-assessment-2026-09-27.md#c5-prioritised-findings)) | Delivery tasks |
|---|---|
| F01 — authoritative factors/model | LP0-02, LP3-03, LP4-02 |
| F02 — audit atomicity | LP0-03, LP1-01, LP1-02 |
| F03 — lifecycle/period/evidence races | LP0-03, LP1-01, LP1-02 |
| F04 — consistent report dataset | LP3-04, LP4-03 |
| F05 — approval versus completeness | LP0-02, LP3-04, LP4-03 |
| F06 — tenant trust boundary/grants | LP1-03, LP5-02 |
| F07 — provisioning/user lifecycle | LP4-01, LP2-04 |
| F08 — reporting context/year | LP3-02 |
| F09 — localisation/numeric correctness | LP3-01, LP4-01/02/03, LP4-04 |
| F10 — release checks | LP2-02, LP5-01, LP5-04 |
| F11 — deployment/readiness/rollback | LP2-01/02/03/04, LP5-03/04 |
| F12 — recovery of DB and files | LP1-02, LP2-04, LP5-03 |
| F13 — resource bounds | LP4-05, LP5-02/03 |
| F14 — recoverable file operations | LP1-02, LP5-02/03 |
| F15 — boundary/governance policies | LP0-02, LP3-04, LP4-03, LP5-02 |
| F16 — UAT/documentation drift | LP4-04, LP5-01/04 |
| F17 — XLSX escape follow-up | LP1-04: verify current implementation first |
| F18 — maintainability | LP7-04; required lint-scope fix is LP2-02 |

Every implementation task is done only when:

1. Its acceptance criteria are satisfied, with proof appropriate to the claim.
2. Tests cover meaningful failures as well as successful behaviour. Mock tests do not establish database isolation, browser wiring, Storage recovery or actual cloud configuration.
3. The relevant checks pass: `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`; live API, browser, E2E or RLS checks when the affected risk calls for them (`CLAUDE.md`, "Risk-based verification"). Use uncached affected tests when cache freshness is uncertain, and label cached results honestly.
4. Schema and contract changes receive an architecture review; calculation, auth/RLS, tenancy and lifecycle changes receive the `security-rls` and `qa-auditor` reviews `CLAUDE.md` requires. Reviewers state what they verified and any environment they could not use.
5. Results name the tested commit, environment, commands, outcome and limitations. No copied historical test count is presented as current verification.
6. The owner-approved integration is verified. The orchestrator updates planning state in the pull request of its own change; a delegated task's status is in its pull-request description and the orchestrator records it. There are no unrelated code changes, secret values, generated artefacts or destructive cleanup of another worker's data.

A documentation-only task needs link, identifier, dependency and consistency verification (`infra/tests/docs_knowledge.test.mjs` checks links, the index, the decision chain and the instruction surfaces); it does not require booting the product to prove prose was written. Cloud operations and externally visible actions follow the owner's actual authorisation and the platform's permissions, never blanket authority inferred from this plan.

## B9. Assignment and handoff templates

### Starter prompt — give this to the assigned worker

```text
Work on TonyAI task <TASK_ID>.

Read, in this order: CLAUDE.md; docs/status/STATUS.md; your task card in
docs/plan/backlog.md; docs/plan/execution-rules.md sections B1-B4 and B8-B9;
the findings your card cites in docs/plan/architecture-assessment-2026-09-27.md;
the gates and the order of the milestones in docs/plan/launch-plan.md.
For a decision cited by identifier or by date, find its row in
docs/decisions/README.md and check later amendments and open the relevant entries. For earlier review
follow-ups of your package, open its one file listed in
docs/plan/open-questions/README.md; if none is listed, open only the files
that `grep -l <TASK_ID> docs/plan/open-questions/*.md` names. Check current code and accepted decisions;
do not rely on another chat's memory.

Orchestrator: <NAME>
Your role and session: <ROLE / ID>
Mode: <IMPLEMENTATION | READ_ONLY_REVIEW | DESIGN_ONLY>
Base commit: <EXACT_SHA>
Branch and isolated checkout: <BRANCH / PATH>
Allowed files: <EXACT FILES OR NARROW DIRECTORIES>
Shared files this task writes: <FILES; apply B3.3 including named exceptions>
Test environment: <LOCAL ISOLATED STACK / RESERVED STACK; NO SECRETS IN PROMPT>
Dependencies and contract commits: <TASK IDS / SHAS>
Relevant decision IDs: <D-YYYYMMDD-NN, ...>
Acceptance criteria: <COPY THE CARD'S CRITERIA + ANY APPROVED REFINEMENTS>
Git and external action authorisation: <WHAT THE OWNER HAS ACTUALLY AUTHORISED>

Implement only this task, or perform only the assigned read-only or design work.
Before writing outside your allowed files, ask the orchestrator.
Do not duplicate a task already fixed or owned by someone else.
Do not edit docs/status/, docs/plan/backlog.md, docs/decisions/ or
docs/plan/open-questions/; your status goes in your pull-request description.
Do not merge, reset, seed a shared or customer database or alter another
worker's checkout. If access or a decision is missing, name the exact
dependency and continue only independent authorised work. Never fabricate
factors, test runs or cloud results. Return the handoff below; distinguish
implementation, integration and verification.
```

### Handoff — worker to orchestrator and reviewer

Put this in the pull-request description. A read-only or design task that opens no pull request returns it to the orchestrator in the session; the orchestrator records what matters.

```text
Task ID / title:
Owner / platform / session:
State: <IN_REVIEW | BLOCKED | other accurate state>
Base SHA / tested SHA / branch / checkout:
Pull request or patch location (if authorised and created):

Delivered behaviour:
Changed files:
Contract/schema/migration changes and compatibility:
Decision IDs applied:
Dependencies used, including contract commit IDs:

Acceptance evidence:
- Criterion -> command/scenario -> result -> environment/SHA -> evidence location
Cached checks:
Checks not run and why:
Known risks, open findings and required retests:
Reviewer findings and resolution:

Integration order and conflicts to expect:
Deployment/rollback implications:
Status for the orchestrator to record (STATUS.md, backlog row, releases.md, open questions):
Next owner action:
Resources to release or keep reserved:
```

### Independent review prompt

```text
Review TonyAI task <TASK_ID> without modifying the implementation.
Use base <SHA> and candidate <SHA/DIFF>; read its task card in
docs/plan/backlog.md and its handoff in the pull-request description.
Review role: <SECURITY | QA | ARCHITECTURE/CONTRACT | DOMAIN>.
Check the acceptance criteria, negative cases and interaction with integrated work.
Do not treat mocked tests or historical green runs as proof of live guarantees.
Return prioritised findings with file/line evidence, reproduction or reasoning,
what you actually verified, what you could not verify, and the conditions for closure.
Do not expand into unrelated refactors or declare a release approved on the owner's behalf.
```

### Orchestrator resume prompt

```text
Resume TonyAI launch coordination. Read CLAUDE.md and docs/status/STATUS.md;
the ledger and the task cards are in docs/plan/backlog.md, the gates in
docs/plan/launch-plan.md. Inspect the current integration state and the
open pull requests; do not assume prior chats are synchronised. Reconcile
task state with actual commits and acceptance evidence. Identify ready tasks,
blocked decisions and file or test-stack conflicts. Propose the next bounded
assignments and integration order. Preserve ongoing work; merges and
deployment require the owner's actual authorisation.
```

Dispatch one bounded card at a time with the templates above: the worker receives a specific job and its proof requirements, never a request to "finish the whole project".
