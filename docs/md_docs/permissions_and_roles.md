# Technical Spec: Permissions and Role Based Access Control
**Document ID:** `TONY-TECH-001`  
**Application Area:** Global UI Logic, API Authorisation, Data Visibility

## 1. Purpose
This document defines role based access control for TonyAI Enterprise. It governs:
- UI visibility
- action permissions
- API access enforcement
- data perimeter rules
- audit responsibilities

This document must be used as the single source of truth for permission logic across frontend and backend workflows.

---

## 2. Role Definitions

TonyAI uses the four roles of INC-2.6 §1 (`inc26-roles-approval-chain`, 2026-11-25); the canonical list is `USER_ROLES` in `@tonyai/shared-types`. Until 2026-11-25 the roles were `super_admin` (organisation-wide, now `masterkey`), `consultant` and `executive_viewer` (now `auditor`) and `data_entry` (now `standard_user`); audit rows keep the names they were written with (see `docs/architecture/data-model.md`, "Roles (RBAC)").

| Role | Responsibility | Data Scope |
| :--- | :--- | :--- |
| `masterkey` | The organisation's administrator: its group tree (companies, their control, the consolidation approach), facilities, period locks, targets, the inventory boundary, report capture and issue, users and roles | The whole organisation; holds no grant. There is no platform-wide administrator (D18) |
| `super_admin` | Enters records and decides a standard user's records in its companies; manages their facilities; creates a `child_company` under one of its companies (and is granted it); writes its companies' inventory-boundary declarations in the open version; invites standard users into its companies | The companies it is explicitly assigned and, under the selected membership, every company and location beneath it in the current tree (Phase 3 Round 6 item 40). The stored grant still names one company; the branch is read from the tree on each request, so a company moved out of the branch leaves the scope |
| `standard_user` | Enters, edits, submits and bulk-uploads records in its ticked categories | One main company (its `assigned` grant), plus the companies of a central reporter grant a masterkey may give it (`central_reporter.grant`); narrowed to the categories ticked on each grant ([D-20261126-01](../decisions/log/2026-11.md#d-20261126-01), [D-20261130-01](../decisions/log/2026-11.md#d-20261130-01)) |
| `auditor` | Reads everything, changes nothing | The whole organisation; holds no grant |

No account is assigned to an associate or a sector group (`subsidiary_not_assignable`, `inc26-group-tree`).

---

## 3. Functional Permissions Matrix

Every row is a capability of `ROLE_CAPABILITIES` in `@tonyai/shared-types`, asked as `can(role, capability)`; `packages/shared-types/src/roles.spec.ts` pins each cell. M = `masterkey`, S = `super_admin`, U = `standard_user`, A = `auditor`. Scope (which companies) is not a row: a scoped role's grants bound every read and write.

| Capability | What it allows | M | S | U | A |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `scope.organisation` | Reads the whole organisation, holds no grant | ✅ | ❌ | ❌ | ✅ |
| `scope.granted` | Works only in granted companies (a super_admin: the selected company's branch) | ❌ | ✅ | ✅ | ❌ |
| `scope.categories` | Further narrowed by the categories ticked on each grant | ❌ | ❌ | ✅ | ❌ |
| `record.author` | Create, edit, delete, submit and recall records, attach evidence (own records only — D02, Decisions 2026-11-12) | ✅ | ✅ | ✅ | ❌ |
| `record.decide` | Take into review, return and approve — routed by `recordApprover`; never a record one created unless a masterkey (D01) | ✅ | ✅ | ❌ | ❌ |
| `record.void` | Void an approved record | ✅ | ❌ | ❌ | ❌ |
| `record.delete_any_draft` | Delete a draft or returned record someone else created | ✅ | ❌ | ❌ | ❌ |
| `record.copy_any_voided` | Copy a voided record someone else created into a new draft | ✅ | ❌ | ❌ | ❌ |
| `company.write` | Create any node of the group tree; change, move or delete a company; set its control | ✅ | ❌ | ❌ | ❌ |
| `company.create_child` | Create a `child_company` under a `company` or `child_company` in scope (a super_admin: its selected branch), granted to its creator in the same step | ✅ | ✅ | ❌ | ❌ |
| `consolidation.write` | Set the organisation's consolidation approach | ✅ | ❌ | ❌ | ❌ |
| `location.write` | Create, edit and delete facilities (a super_admin in its selected branch; renaming a facility is the masterkey's alone) | ✅ | ✅ | ❌ | ❌ |
| `period_lock.write` | Lock and unlock a period | ✅ | ❌ | ❌ | ❌ |
| `target.write` · `intensity.write` | Targets and intensity denominators | ✅ | ❌ | ❌ | ❌ |
| `boundary.write` | Open, confirm and delete an inventory-boundary version | ✅ | ❌ | ❌ | ❌ |
| `boundary.write_granted` | Write and withdraw a company's declaration in the open version (a super_admin for its selected branch) | ✅ | ✅ | ❌ | ❌ |
| `dataset.capture` · `dataset.capture_open_boundary` | Capture a report dataset (freezing an open version) | ✅ | ❌ | ❌ | ❌ |
| `report.issue` · `report.issue_final` | Issue a report, and a final | ✅ | ❌ | ❌ | ❌ |
| `dataset.read` | Read captured datasets and issued reports | ✅ | ❌ | ❌ | ✅ |
| `report.generate` | Live reports and exports (a super_admin within its companies) | ✅ | ✅ | ❌ | ✅ |
| `import_batch.read_all` | Every import batch of the organisation (the others see their own) | ✅ | ❌ | ❌ | ✅ |
| `audit.read` | The organisation-wide audit trail | ✅ | ❌ | ❌ | ✅ |
| `record_trail.read_any` | Any readable record's and fuel batch's history (a standard user reads its own records' and batches') | ✅ | ✅ | ❌ | ✅ |
| `users.list` · `users.invite` · `users.set_access` | List, invite and set the access of accounts (`INVITABLE_ROLES`, `ACCESS_ASSIGNABLE_ROLES`: a masterkey super_admins and auditors, a super_admin standard users in its companies) | ✅ | ✅ | ❌ | ❌ |
| `users.set_role` · `users.disable` | Change a role, disable or enable an account (never one's own) | ✅ | ❌ | ❌ | ❌ |
| `onboarding.run` | Run a new organisation's setup wizard and finish it (INC-2.6 §7.1; `POST /organisation/onboarding/complete`) | ✅ | ❌ | ❌ | ❌ |
| `central_reporter.grant` | Give, change or withdraw a standard user's central reporter grant: one category list over several owning companies, beside the user's one main company (INC-2.6 §4.1; `PUT /users/:id/central-reporter-grant`) | ✅ | ❌ | ❌ | ❌ |

Everyone resets their own password from the sign-in page and changes their own language and theme.

---

## 4. UI Logic and Behaviour Rules

## 4.1 Conditional Rendering Rules
The UI must show or hide navigation, pages, buttons, and actions based on role.

### Sidebar Rules
- `User Management` (`/users`) is usable by a masterkey and a super_admin (`users.list`, `users.invite`, `users.set_access`); only a masterkey changes roles or disables accounts. Like every item, it renders for every role and the page tells the others who may use it; the API answers 403 (a missing item read as a bug to testers, LP4-01)
- Every sidebar item renders for every role. `Audit Trail` (`/audit`) is usable by a masterkey and an auditor (`audit.read`), and `Review` by whoever may decide a record (`record.decide`). Each page tells any other role who may use it

### Action Button Rules
- `Add company` renders for a masterkey (`company.write`); a super_admin sees `Add child company` under a company of its selected branch (`company.create_child`)
- `Approve` and `Return` render for the record's approver (`recordApprover`): a super_admin of the record's company for anyone else's record; the masterkey for a super_admin's record and as the fallback when the company has no active super_admin. A masterkey's own record is decided by that masterkey alone (self-approval, R1); nobody else decides a record they created (D01; [D-20261125-06](../decisions/log/2026-11.md#d-20261125-06), [D-20261125-05](../decisions/log/2026-11.md#d-20261125-05))
- Only a masterkey locks or unlocks a period (`period_lock.write`) or voids an approved record (`record.void`)
- `Save Draft` and `Submit for Review` render for every role that authors records (`record.author`: masterkey, super_admin, standard_user); `Submit for Review` only on the viewer's own record (D02)

### Form Rules
If record status is `submitted`, `approved`, or `locked`:
- the form switches to read-only for every role
- file upload controls must be disabled
- audit visibility remains available

---

## 5. Action Protection Rules

## 5.1 Submit Button
The Submit button must be disabled when:
- required fields are incomplete
- required evidence is missing
- anomaly comment is required but empty
- record is locked
- user lacks permission

## 5.2 Approval Button
The Approve button must only be enabled for the record's approver (`recordApprover`, §4.1), when record status is:
- `submitted`
- `under_review`

The approver is a super_admin of the record's company for anyone else's record, and the masterkey for a super_admin's record and as the fallback when the company has no active super_admin. A masterkey's own record is decided by that masterkey alone (self-approval, R1); nobody else decides a record they created (decision D01, 2026-09-29; the API answers 403 otherwise). Since Phase 3 Round 6 (item 40) each submission stores its receiving company, and the decider is a super_admin whose selected membership is that company. With the hosted switch `review_ancestor_routing` off (the default) the receiver is the record's own company, as above; once the owner turns it on, a fresh attempt goes to the nearest company above the record's owner, the owner first, with an active, explicitly assigned super_admin, and to the masterkeys when there is none or when the author is a reviewer anywhere in the organisation. A pending attempt keeps the receiver it was submitted to ([security](../architecture/security.md#record-lifecycle-who-decides-a-record)). Only the author may submit (D02), so the creator and the submitter are the same person.

## 5.2a Concurrent changes
Two people acting on one record at once are serialised by the API (LP1-01): the second request runs after the first commits and is re-checked against the result. If it no longer holds — the record was approved while a reviewer was opening it, submitted while its author was still editing — the API answers 409 "This record was changed by someone else while your request was in progress. Reload it and try again." and changes nothing.

## 5.3 Lock Rule
Only a masterkey locks or unlocks a period (`period_lock.write`) or voids an approved record (`record.void`).

---

## 6. Data Visibility and Access Perimeter

## 6.1 Server Side Authorisation Rule
All requests must be authorised using the authenticated user session or token.

The backend must enforce:
- user identity
- role
- organisation access
- subsidiary access
- record level constraints where relevant

Frontend visibility rules alone are not sufficient for security.

## 6.2 Access Scope Rule
A user may only retrieve or mutate data that belongs to their assigned scope.

### Example
If a `standard_user` attempts to access a record for a `subsidiaryId` outside their assigned list:
- the backend must return **`404 Not Found`**

**Decision 2026-07-30 — 404 for tenancy, 403 for role.** An earlier draft of this
document said `403 Forbidden` here, but a 403 confirms that the row exists, which
hands an attacker a tenant-enumeration oracle. The implemented rule is:

| Situation | Status |
| --- | --- |
| Resource belongs to another tenant (outside `accessibleSubsidiaryIds`) | `404 Not Found` — indistinguishable from "does not exist" |
| Resource is visible to you, but your **role** may not perform the action | `403 Forbidden` |
| Resource is visible and you may act, but its **state** forbids it (locked period, wrong status) | `400` / `409` |

List endpoints never 404: they return only the rows in scope.

¹ **Narrowed 2026-07-30 (WP7).** The shipped `audit_log` RLS policy admits a
masterkey and an auditor of the same organisation only (`audit_log_select_scoped`).
Per-record scoping has no column to hang on — audit rows are
scoped by organisation, not by subsidiary. Widening it later is a policy change
plus a scoping decision (which subsidiary does a `report` row with a null
`entityId` belong to?), so it is deliberately out of scope for the WP7 viewer. One record's history
is a separate read since WP5, built by the API from an allow-list and keyed by
the record and the caller's organisation; the policy above is unchanged.

## 6.3 Context Filtering Rule
All list and search results must be filtered by the user’s authorised organisation and subsidiary scope before being returned to the frontend.

## 6.4 Personal Data in Tenant-Scoped Reads

**Decision 2026-08-16 — the reporting contact is visible to every role in the
tenant, deliberately.**

WP16 PR 2a added `contactEmail` and `contactPhone` to `Subsidiary` and returned
them through `toDTO`. `SubsidiariesService.list()` carries no role gate — it is
tenant-scoped only — so `GET /subsidiaries` now hands a named individual's work
email and phone to every role in the organisation's scope (`standard_user`,
`super_admin`, `auditor`), not just the `masterkey`. That was a side effect of adding fields to a shared serialiser
rather than a decision, and it is a wider surface than the audit-trail question
that PR did consider. Recorded here so it reads as intended rather than
accidental.

**Why it is intended.** The point of recording a reporting contact is that
people can reach them. A `standard_user` preparing figures for a subsidiary
needs to know who owns them; an `auditor` reading a dashboard needs to
know who to ask.

**The non-obvious part is the external advisor.** An external advisor now holds
the read-only `auditor` seat (R2), so this decision discloses a named employee's
work contact to that advisor, within the engagement. It is still the right call:
reviewing data is exactly the work that requires asking the preparer a question. It is disclosure to an
engaged professional within the scope of that engagement, not publication.

**Scope of the disclosure.** Work contact details of an identified individual
acting in a professional capacity, within one tenant. Not private contact
details, not visible across organisations (RLS `subsidiaries_select_scoped` is
row-level and organisation-bounded — its explicit-grant branch too since LP1-03,
which also makes a cross-organisation grant impossible at the database; verified
by the containment probes in `scripts/rls-probes.mjs`).

**What follows from it:**
- UI labels must say **"work contact"**, and placeholder text should steer users
  toward a role mailbox (`esg@company.com`) rather than a personal mobile. These
  values also land in the append-only `audit_log`, where there is no erasure
  path once written.
- RLS is **not** the control here and never could be: the policy is row-level
  with no column list, so it contains cross-tenant exposure only. Narrowing this
  later means a projection change in `toDTO` — a partial DTO or a second
  serialiser, since `list()` and `get()` share it — not a policy change.
- `audit_log` retention and the lawful basis for keeping these values
  indefinitely are still unrecorded, and must be settled before staging holds
  real customer data.

---

## 6a. Account Lifecycle (LP4-01)

How an account starts, recovers access and ends. The design is Decisions 2026-10-10 (second), K3–K6 ([D-20261010-02](../decisions/log/2026-10.md#d-20261010-02)), with sub-decisions S1–S12 ([D-20261010-03](../decisions/log/2026-10.md#d-20261010-03)).

| Step | Who | What happens |
| :--- | :--- | :--- |
| Provision an organisation and its first `masterkey` | Operator (`pnpm onboarding provision`, owner connection) | Organisation, its default subsidiary (the company itself, so a facility can be added at once — UAT round 2, K1; none for `--organisation-id`), profile and invitation created in one transaction, audited with a null `userId` and the operator in the diff; the invitation email follows. Re-run, it completes what failed and re-sends an unaccepted invitation; a dry run unless `--apply` |
| Register | Anyone with the registration code (`/register`) | Creates an organisation and becomes its masterkey |
| Invite | `masterkey`, `super_admin` (`/users`) | A masterkey invites super_admins and auditors; a super_admin invites standard users into its companies (`INVITABLE_ROLES`; [D-20261130-03](../decisions/log/2026-11.md#d-20261130-03)). Profile (role, language), grants and invitation created first, audited; then the Supabase Auth user (same id) and the TR/EN email. A failed step is recorded on the invitation and shown on the screen; **Re-send** retries it with a fresh link |
| Accept | The invitee | Opens the emailed link → `/auth/confirm` (a click, then `verifyOtp`) → invitation `accepted` (audited as the invitee) → chooses a password (≥ 12 characters) |
| Reset a password | Anyone, signed out | `/forgot-password`: the same answer for every address; an enabled account gets a link in its own language, at most once per 5 minutes per address, audited |
| Change role or access | `masterkey` (role; a super_admin's companies; a standard user's central reporter grant, `central_reporter.grant`); `super_admin` (a standard user's company and categories within its own grants, `users.set_access`) | Never one's own role. Any role change withdraws every grant the account holds, each withdrawal audited |
| Disable / enable | `masterkey` | Refused from the account's **next request** (401 `account_disabled`; the web signs it out), banned in Supabase Auth with every session revoked (its password replaced); no session from before the enable — begun before the disable or while disabled, refreshed or not — survives it (401 `session_revoked`); an open invitation is revoked. A re-enabled person chooses a new password ("Forgot your password?"). Never one's own account, so the organisation keeps an active `masterkey`. A Supabase Auth step that fails is retried by `pnpm onboarding reconcile` |
| Offboard an organisation | Operator (`pnpm onboarding offboard`) | `offboarded_at` set (D21's 90-day clock), every member disabled and banned, audited. Nothing is deleted until the lawyer confirms D21/D24 |

One organisation per account (D17): an address with a profile anywhere cannot be invited again. Known residual (K4, Open questions): a disabled account's live access token can still read its own organisation through PostgREST until it expires (≤ 1 hour); the API refuses it at once.

---

## 7. Audit Trail Requirements

Every significant action must be logged.

### Required Audit Fields
- `userId`
- `role`
- `actionType`
- `resourceType`
- `resourceId`
- `timestamp`
- `comment` where applicable

### Example actionType values
- `create`
- `edit`
- `submit`
- `approve`
- `reject`
- `lock`
- `delete`
- `login`
- `request_unlock`
- LP4-01's lifecycle verbs: `invite`, `accept`, `disable`, `enable`, `offboard`, `password_reset` (the current taxonomy is `AUDIT_ACTIONS` in `@tonyai/shared-types`). Rows no person performed — the operator CLI's, a reset requested through the public endpoint — carry a null `userId`; the operator is named in the diff. A diff never holds an invited person's address or name

### Example JSON shape
```json
{
  "userId": "user_001",
  "role": "standard_user",
  "actionType": "submit",
  "resourceType": "activity_record",
  "resourceId": "record_001",
  "timestamp": "2026-04-14T10:12:00Z",
  "comment": "Submitted for review"
}