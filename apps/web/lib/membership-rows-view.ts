import {
  ACCESS_ASSIGNABLE_ROLES,
  CATEGORIES,
  COMPANY_ROLES,
  can,
  isCompanyRole,
  type AccessRemovalDTO,
  type AuthUser,
  type Category,
  type CompanyRole,
  type GrantKind,
  type MembershipRowDTO,
  type RestoreAccessRequest,
  type UserAccessGrantDTO,
  type UserSummaryDTO,
} from "@/lib/types";

/**
 * The Users screen's membership rows (phase3-round2 PR2, task 2.3; spec
 * `company-memberships` "Restore membership access from its last verified
 * removal", "Seven-day invitations grant exactly one membership"): one row per
 * person and node with its state, the invitation's real expiry and only the
 * actions that state and the reader's role allow. The API enforces every rule
 * here; the screen offers only what it would accept. Keys are in the `users`
 * namespace. Tested in `membership-rows-view.spec.ts`.
 */

/** Who reads the screen. */
export type MembershipReader = Pick<AuthUser, "id" | "role">;

/**
 * The Users screen's views. The company tree (task 3.3) is added here as
 * another view when its component lands; the page renders one per entry.
 */
/** PR2: the list, the per-company rows, and the shared company tree with its people. */
export const USERS_VIEWS = ["people", "memberships", "tree"] as const;
export type UsersView = (typeof USERS_VIEWS)[number];

export function isUsersView(value: string): value is UsersView {
  return (USERS_VIEWS as readonly string[]).includes(value);
}

// --- Rows --------------------------------------------------------------------

/** A row's identity in the list: a person at a node, by kind. */
export function membershipRowKey(row: Pick<MembershipRowDTO, "profileId" | "subsidiaryId" | "kind">): string {
  return `${row.profileId}:${row.subsidiaryId ?? "organisation"}:${row.kind ?? "-"}`;
}

/** Appends a page, dropping a row already shown (one that moved between pages). */
export function appendMembershipRows(list: readonly MembershipRowDTO[], page: readonly MembershipRowDTO[]): MembershipRowDTO[] {
  const seen = new Set(list.map(membershipRowKey));
  return [...list, ...page.filter((row) => !seen.has(membershipRowKey(row)))];
}

/**
 * The API's answer to a restore is the person's rows as they now stand: they
 * replace that person's rows where the first of them stood, so the list does
 * not jump; a person not shown yet is put first.
 */
export function replacePersonRows(
  list: readonly MembershipRowDTO[],
  profileId: string,
  rows: readonly MembershipRowDTO[],
): MembershipRowDTO[] {
  const at = list.findIndex((row) => row.profileId === profileId);
  const rest = list.filter((row) => row.profileId !== profileId);
  if (at < 0) return [...rows, ...rest];
  const before = list.slice(0, at).filter((row) => row.profileId !== profileId);
  return [...before, ...rows, ...rest.slice(before.length)];
}

/** The line under a row's state badge: the invitation's real expiry, or when access was removed. */
export type MembershipNote =
  | { key: "memberships.expires" | "memberships.expired" | "memberships.removedOn"; date: string }
  | { key: "memberships.legacyLink" };

export function membershipNote(row: Pick<MembershipRowDTO, "state" | "invitation" | "removal">): MembershipNote | null {
  if (row.state === "invitation_pending" || row.state === "invitation_expired") {
    if (!row.invitation) return null;
    // An invitation issued before PR2 has no stored expiry: its sign-in link kept its own lifetime.
    if (row.invitation.expiresAt === null) return { key: "memberships.legacyLink" };
    return { key: row.state === "invitation_pending" ? "memberships.expires" : "memberships.expired", date: row.invitation.expiresAt };
  }
  if (row.state === "access_removed" && row.removal) return { key: "memberships.removedOn", date: row.removal.removedAt };
  return null;
}

// --- Actions -----------------------------------------------------------------

export interface MembershipRowActions {
  resend: boolean;
  cancel: boolean;
  /** A restore is offered (one click or the form). */
  restore: boolean;
  /** The removal records everything: one click restores it as it was. */
  restoreOneClick: boolean;
  menu: boolean;
}

const NO_ACTIONS: MembershipRowActions = Object.freeze({ resend: false, cancel: false, restore: false, restoreOneClick: false, menu: false });

/**
 * Whether the reader manages every invitation of the organisation (a
 * masterkey), or only those it issued itself (a super_admin).
 */
function managesEveryInvitation(reader: MembershipReader): boolean {
  return can(reader.role, "users.invite") && can(reader.role, "scope.organisation");
}

/**
 * The actions a row offers. A pending or expired invitation is re-sent or
 * cancelled by a masterkey, or by the super_admin that issued it. A removed
 * access with a kept plan is restored by whoever may give that access back: a
 * masterkey any of it, a super_admin only an ordinary standard user's
 * (never a central reporter grant, never a super_admin role). Nothing on
 * one's own row, and nothing on an active one (the people view edits those).
 */
export function membershipRowActions(
  reader: MembershipReader | null | undefined,
  row: MembershipRowDTO,
  accountStatus?: UserSummaryDTO["status"],
): MembershipRowActions {
  if (!reader || row.profileId === reader.id) return NO_ACTIONS;
  let resend = false;
  let cancel = false;
  if ((row.state === "invitation_pending" || row.state === "invitation_expired") && row.invitation) {
    const mine = row.invitation.issuedBy !== null && row.invitation.issuedBy === reader.id;
    const allowed = can(reader.role, "users.invite") && (managesEveryInvitation(reader) || mine);
    resend = allowed;
    cancel = allowed;
  }
  let restore = false;
  let restoreOneClick = false;
  if (row.state === "access_removed" && row.removal?.plan && accountStatus !== "disabled") {
    const removal = row.removal;
    const kinds = restoreKindOptions(reader);
    const kindOk = removal.kind === null ? kinds.length > 0 : kinds.includes(removal.kind);
    const roles = restoreRoleOptions(reader, removal.kind ?? "assigned");
    const roleOk = removal.role === null ? roles.length > 0 : roles.includes(removal.role);
    restore = can(reader.role, "users.set_access") && kindOk && roleOk;
    restoreOneClick = restore && removal.plan!.ready;
  }
  return { resend, cancel, restore, restoreOneClick, menu: resend || cancel || restore };
}

// --- The restore form ----------------------------------------------------------

/** The kinds of access the reader may give back: a grant only by a masterkey (`central_reporter.grant`). */
export function restoreKindOptions(reader: Pick<MembershipReader, "role"> | null | undefined): GrantKind[] {
  if (!reader || !can(reader.role, "users.set_access")) return [];
  return can(reader.role, "central_reporter.grant") ? ["assigned", "central_reporter"] : ["assigned"];
}

/**
 * The roles a restore may give for a kind: a company row the roles the reader
 * assigns (a masterkey super_admin or standard user, a super_admin standard
 * user); a grant the role it names (either company role, masterkey only).
 */
export function restoreRoleOptions(reader: Pick<MembershipReader, "role"> | null | undefined, kind: GrantKind): CompanyRole[] {
  if (!restoreKindOptions(reader).includes(kind)) return [];
  if (kind === "central_reporter") return [...COMPANY_ROLES];
  return (ACCESS_ASSIGNABLE_ROLES[reader!.role] ?? []).filter((r): r is CompanyRole => isCompanyRole(r));
}

/** Whether a kind and role hold categories: a super_admin's company row covers every category. */
export function holdsCategories(kind: GrantKind | null, role: CompanyRole | null): boolean {
  return !(kind === "assigned" && role === "super_admin");
}

/**
 * The administrator's choices. `categories` null: not chosen yet — never
 * "none"; an explicit empty list is "no category" (a standard user's row only).
 */
export interface RestoreDraft {
  kind: GrantKind | null;
  role: CompanyRole | null;
  categories: Category[] | null;
}

type Removal = Pick<AccessRemovalDTO, "id" | "kind" | "role" | "categories">;

/** The draft a restore starts from: what the removal recorded; a single permitted kind is chosen for the reader. */
export function initialRestoreDraft(reader: Pick<MembershipReader, "role"> | null | undefined, removal: Removal): RestoreDraft {
  const kinds = restoreKindOptions(reader);
  const kind = removal.kind ?? (kinds.length === 1 ? kinds[0] : null);
  return { kind, role: removal.role, categories: removal.categories === null ? null : [...removal.categories] };
}

/** Whether the draft still gives back exactly what was recorded (kind and role). */
function asRecorded(removal: Removal, draft: Pick<RestoreDraft, "kind" | "role">): boolean {
  return removal.kind !== null && removal.role !== null && draft.kind === removal.kind && draft.role === removal.role;
}

/**
 * Another kind or role: the recorded categories stay only while the draft is
 * on the recorded kind and role — a super_admin's recorded `[]` means every
 * category, never a standard user's "none" — else they are asked again.
 */
export function chooseRestoreKind(removal: Removal, draft: RestoreDraft, kind: GrantKind): RestoreDraft {
  const next = { ...draft, kind };
  return { ...next, categories: asRecorded(removal, next) ? removal.categories && [...removal.categories] : null };
}

export function chooseRestoreRole(removal: Removal, draft: RestoreDraft, role: CompanyRole): RestoreDraft {
  const next = { ...draft, role };
  return { ...next, categories: asRecorded(removal, next) ? removal.categories && [...removal.categories] : null };
}

/** Ticks or unticks a category; ticking one ends an explicit "no category". */
export function toggleRestoreCategory(draft: RestoreDraft, category: Category, on: boolean): RestoreDraft {
  const held = new Set(draft.categories ?? []);
  if (on) held.add(category);
  else held.delete(category);
  return { ...draft, categories: CATEGORIES.filter((c) => held.has(c)) };
}

/** The explicit "no category" choice (a standard user's company row only). */
export function chooseNoCategory(draft: RestoreDraft): RestoreDraft {
  return { ...draft, categories: [] };
}

export interface RestoreForm {
  /** The removal did not record the kind: it is asked. */
  askKind: boolean;
  kindOptions: GrantKind[];
  /** The removal did not record the role: it is asked (the select is always offered, to choose another role). */
  roleMissing: boolean;
  roleOptions: CompanyRole[];
  /** Categories are asked: not recorded, or another kind or role was chosen. */
  askCategories: boolean;
  /** "No category" may be chosen explicitly: a company row; a grant needs at least one. */
  noneAllowed: boolean;
  /** Why the form cannot be sent yet, or null. */
  block: "kind" | "role" | "categories" | null;
}

/** What the restore form asks, from the removal's plan and the draft. */
export function restoreForm(reader: Pick<MembershipReader, "role"> | null | undefined, removal: Removal, draft: RestoreDraft): RestoreForm {
  const kindOptions = restoreKindOptions(reader);
  const roleOptions = restoreRoleOptions(reader, draft.kind ?? "assigned");
  const needs = holdsCategories(draft.kind, draft.role);
  const askCategories = needs && (removal.categories === null || !asRecorded(removal, draft));
  const noneAllowed = draft.kind === "assigned";
  let block: RestoreForm["block"] = null;
  if (draft.kind === null || !kindOptions.includes(draft.kind)) block = "kind";
  else if (draft.role === null || !roleOptions.includes(draft.role)) block = "role";
  else if (askCategories && (draft.categories === null || (!noneAllowed && draft.categories.length === 0))) block = "categories";
  return { askKind: removal.kind === null, kindOptions, roleMissing: removal.role === null, roleOptions, askCategories, noneAllowed, block };
}

/**
 * `POST /users/:id/access/restore`: the removal, and only what the
 * administrator supplied or changed — a missing kind, another or a missing
 * role, and the categories whenever they are asked (an explicit `[]`
 * included). A draft equal to the recorded removal sends the removal alone.
 */
export function restoreRequest(reader: Pick<MembershipReader, "role"> | null | undefined, removal: Removal, draft: RestoreDraft): RestoreAccessRequest {
  const form = restoreForm(reader, removal, draft);
  const body: RestoreAccessRequest = { removalId: removal.id };
  if (removal.kind === null && draft.kind !== null) body.kind = draft.kind;
  if (draft.role !== null && draft.role !== removal.role) body.role = draft.role;
  if (form.askCategories && draft.categories !== null) body.categories = [...draft.categories];
  return body;
}

// --- Withdrawal confirmation -----------------------------------------------------

/**
 * The companies a save of the access editor withdraws: held when it opened,
 * gone from the draft. Saving them away needs a confirmation that access is
 * lost (records and history stay, and it can be restored).
 */
export function withdrawnCompanies(
  initial: readonly Pick<UserAccessGrantDTO, "subsidiaryId">[],
  draft: readonly Pick<UserAccessGrantDTO, "subsidiaryId">[],
): string[] {
  const kept = new Set(draft.map((row) => row.subsidiaryId));
  return initial.map((row) => row.subsidiaryId).filter((id) => !kept.has(id));
}

// --- "Manage people" from the company tree (items 22/26) --------------------

/**
 * The Access-by-company rows "Manage people" at a tree node narrows to
 * (spec `organisation-hierarchy` "Role panel"): a company's rows
 * (`subsidiaryId`), or the organisation's own (`null`: its masterkeys and
 * auditors). `name` is the node's, for the filter chip.
 */
export interface MembershipFilter {
  subsidiaryId: string | null;
  name: string;
}

/** The filter for a node; none for a location, which holds no membership. */
export function membershipFilterFor(node: { kind: "organisation" | "company" | "location"; id: string; name: string }): MembershipFilter | null {
  if (node.kind === "location") return null;
  return { subsidiaryId: node.kind === "organisation" ? null : node.id, name: node.name };
}

/** The rows the filter keeps, in their order; every row without one. */
export function filterMembershipRows<R extends Pick<MembershipRowDTO, "subsidiaryId">>(rows: readonly R[], filter: MembershipFilter | null): R[] {
  return filter ? rows.filter((row) => row.subsidiaryId === filter.subsidiaryId) : [...rows];
}
