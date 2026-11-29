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
| `super_admin` | Enters records and decides a standard user's records in its companies; manages their facilities; creates a `child_company` under one of its companies (and is granted it); writes its companies' inventory-boundary declarations in the open version; invites standard users into its companies | The companies it is granted — a grant covers the node it names, never one beneath it (`inc26-group-tree`, RD2) |
| `standard_user` | Enters, edits, submits and bulk-uploads records in its ticked categories | One granted company, narrowed to the categories ticked on the grant |
| `auditor` | Reads everything, changes nothing | The whole organisation; holds no grant |

No account is assigned to an associate or a sector group (`subsidiary_not_assignable`, `inc26-group-tree`).

---

## 3. Functional Permissions Matrix

Every row is a capability of `ROLE_CAPABILITIES` in `@tonyai/shared-types`, asked as `can(role, capability)`; `packages/shared-types/src/roles.spec.ts` pins each cell. M = `masterkey`, S = `super_admin`, U = `standard_user`, A = `auditor`. Scope (which companies) is not a row: a scoped role's grants bound every read and write.

| Capability | What it allows | M | S | U | A |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `scope.organisation` | Reads the whole organisation, holds no grant | ✅ | ❌ | ❌ | ✅ |
| `scope.granted` | Works only in granted companies | ❌ | ✅ | ✅ | ❌ |
| `scope.categories` | Further narrowed by the categories ticked on each grant | ❌ | ❌ | ✅ | ❌ |
| `record.author` | Create, edit, delete, submit and recall records, attach evidence (own records only — D02, Decisions 2026-11-12) | ✅ | ✅ | ✅ | ❌ |
| `record.decide` | Take into review, return and approve — routed by `recordApprover`; never a record one created unless a masterkey (D01) | ✅ | ✅ | ❌ | ❌ |
| `record.void` | Void an approved record | ✅ | ❌ | ❌ | ❌ |
| `record.delete_any_draft` | Delete a draft or returned record someone else created | ✅ | ❌ | ❌ | ❌ |
| `record.copy_any_voided` | Copy a voided record someone else created into a new draft | ✅ | ❌ | ❌ | ❌ |
| `company.write` | Create any node of the group tree; change, move or delete a company; set its control | ✅ | ❌ | ❌ | ❌ |
| `company.create_child` | Create a `child_company` under a granted `company` or `child_company`, granted to its creator in the same step | ✅ | ✅ | ❌ | ❌ |
| `consolidation.write` | Set the organisation's consolidation approach | ✅ | ❌ | ❌ | ❌ |
| `location.write` | Create, edit and delete facilities (a super_admin in its granted companies) | ✅ | ✅ | ❌ | ❌ |
| `period_lock.write` | Lock and unlock a period | ✅ | ❌ | ❌ | ❌ |
| `target.write` · `intensity.write` | Targets and intensity denominators | ✅ | ❌ | ❌ | ❌ |
| `boundary.write` | Open, confirm and delete an inventory-boundary version | ✅ | ❌ | ❌ | ❌ |
| `boundary.write_granted` | Write and withdraw a company's declaration in the open version (a super_admin for its granted companies) | ✅ | ✅ | ❌ | ❌ |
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
- `User Management` (`/users`) is usable only by `super_admin`. Like `Audit Trail`, the item renders for every role and the page tells any other role who may use it — the API refuses them (403) either way, and a missing item read as a bug to testers (LP4-01)
- `Audit and Approvals` must render for `super_admin`
- `Audit and Approvals` may render for `consultant` in review mode if enabled
- `data_entry` and `executive_viewer` must not see admin only navigation items

### Action Button Rules
- `Add Supplier` renders only for `super_admin`
- `Add Subsidiary` renders only for `super_admin`
- `Approve` renders for `super_admin` and `consultant`, never on a record the viewer created (D01)
- `Lock`, `Unlock` and `Void` render only for `super_admin`
- `Flag for Revision` renders for `super_admin` and `consultant`
- `Save Draft` and `Submit for Review` render for `data_entry` and `super_admin`; `Submit for Review` only on the viewer's own record (D02)

### Form Rules
If record status is `submitted`, `approved`, or `locked`:
- `data_entry` fields must switch to read only mode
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
The Approve button must only be enabled for `super_admin` or `consultant`, on a record the viewer did not create (D01), when record status is:
- `submitted`
- `under_review`

and the record was created by someone else: the approver is neither the record's creator nor its submitter (decision D01, 2026-09-29; the API answers 403 otherwise). Only the author may submit (D02), so the creator and the submitter are the same person.

## 5.2a Concurrent changes
Two people acting on one record at once are serialised by the API (LP1-01): the second request runs after the first commits and is re-checked against the result. If it no longer holds — the record was approved while a reviewer was opening it, submitted while its author was still editing — the API answers 409 "This record was changed by someone else while your request was in progress. Reload it and try again." and changes nothing.

## 5.3 Lock Rule
Only `super_admin` can lock records or close reporting periods.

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
If a `data_entry` user attempts to access a record for a `subsidiaryId` outside their assigned list:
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

¹ **Narrowed 2026-07-30 (WP7).** The shipped `audit_log` RLS policy is
`super_admin` **and same-organisation** only. The earlier "consultant ✅ /
data_entry limited / executive_viewer limited" promise was never implemented and
the per-record scoping it implied has no column to hang on — audit rows are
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
email and phone to `data_entry`, `consultant` and `executive_viewer`, not just
`super_admin`. That was a side effect of adding fields to a shared serialiser
rather than a decision, and it is a wider surface than the audit-trail question
that PR did consider. Recorded here so it reads as intended rather than
accidental.

**Why it is intended.** The point of recording a reporting contact is that
people can reach them. A `data_entry` user preparing figures for a subsidiary
needs to know who owns them; an `executive_viewer` reading a dashboard needs to
know who to ask.

**The non-obvious part is `consultant`.** That seat is typically filled from
*outside* the holding company — it is why approval stays with the client's own
`super_admin` (§3, and the rationale in `activity-records.service.ts`). So this
decision does disclose a named employee's work contact to an external advisor.
It is still the right call: reviewing data and flagging anomalies is exactly the
work that requires asking the preparer a question. It is disclosure to an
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

How an account starts, recovers access and ends. The design is Decisions 2026-10-10 (second), K3–K6 with sub-decisions S1–S12, in the planning file.

| Step | Who | What happens |
| :--- | :--- | :--- |
| Provision an organisation and its first `super_admin` | Operator (`pnpm onboarding provision`, owner connection) | Organisation, its default subsidiary (the company itself, so a facility can be added at once — UAT round 2, K1; none for `--organisation-id`), profile and invitation created in one transaction, audited with a null `userId` and the operator in the diff; the invitation email follows. Re-run, it completes what failed and re-sends an unaccepted invitation; a dry run unless `--apply` |
| Invite | `super_admin` (`/users`) | Profile (role, language), data_entry grants and invitation created first, audited; then the Supabase Auth user (same id) and the TR/EN email. A failed step is recorded on the invitation and shown on the screen; **Re-send** retries it with a fresh link |
| Accept | The invitee | Opens the emailed link → `/auth/confirm` (a click, then `verifyOtp`) → invitation `accepted` (audited as the invitee) → chooses a password (≥ 12 characters) |
| Reset a password | Anyone, signed out | `/forgot-password`: the same answer for every address; an enabled account gets a link in its own language, at most once per 5 minutes per address, audited |
| Change role or access | `super_admin` | Never one's own role. A data_entry user leaving the role loses its grants, each audited |
| Disable / enable | `super_admin` | Refused from the account's **next request** (401 `account_disabled`; the web signs it out), banned in Supabase Auth with every session revoked (its password replaced); no session from before the enable — begun before the disable or while disabled, refreshed or not — survives it (401 `session_revoked`); an open invitation is revoked. A re-enabled person chooses a new password ("Forgot your password?"). Never one's own account, so the organisation keeps an active `super_admin`. A Supabase Auth step that fails is retried by `pnpm onboarding reconcile` |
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
  "role": "data_entry",
  "actionType": "submit",
  "resourceType": "activity_record",
  "resourceId": "record_001",
  "timestamp": "2026-04-14T10:12:00Z",
  "comment": "Submitted for review"
}