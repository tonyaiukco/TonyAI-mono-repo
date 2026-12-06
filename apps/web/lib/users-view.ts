import { ApiError } from "@/lib/api";
import { companiesInView, viewedCompanyId } from "@/lib/select-company-view";
import {
  ACCESS_ASSIGNABLE_ROLES,
  CATEGORIES,
  COMPANY_ROLES,
  INVITABLE_ROLES,
  ROLE_CHANGE_TARGETS,
  can,
  holdsRecords,
  isCompanyRole,
  isUserRole,
  type AuthUser,
  type Category,
  type CompanyRole,
  type CompanyTreeNodeDTO,
  type CompanyTreePersonDTO,
  type ControlKind,
  type NodeType,
  type InviteUserRequest,
  type Locale,
  type ReplaceUserAccessRequest,
  type UserAccessGrantDTO,
  type UserAccessRowDTO,
  type UserRole,
  type UserSummaryDTO,
} from "@/lib/types";

/**
 * The users screen's decisions (LP4-01; the four roles of
 * inc26-roles-approval-chain, design Decision 9), out of the component so
 * they are tested (`users-view.spec.ts`). Keys are in the `users` namespace.
 * The API enforces every rule here; the screen only offers what it would
 * accept, so a refusal is the exception rather than the way to learn a rule.
 */

/** Who reads the screen: the signed-in account, as `GET /me` answers it. */
export type Reader = Pick<AuthUser, "id" | "role" | "accessibleSubsidiaryIds"> & Partial<Pick<AuthUser, "memberships" | "selectedMembership">>;

/**
 * Whether the reader may edit central reporter grants on this screen (owner
 * decision 2026-12-01, option B): a grant spans companies and its write
 * replaces it whole, so with one company selected it is shown read-only and
 * edited only with the whole organisation selected.
 */
export function mayEditGrantsHere(reader: Reader | null | undefined): boolean {
  if (!reader || !can(reader.role, "central_reporter.grant")) return false;
  return readerViewedCompanyId(reader) === null;
}

/**
 * The one company the reader works in on this screen (`viewedCompanyId`), or
 * null with the whole organisation selected, the central reporter membership,
 * or no selection. With one company selected the access editor shows, offers
 * and saves that company alone (second owner review, 2026-12-01).
 */
export function readerViewedCompanyId(reader: Reader | null | undefined): string | null {
  if (!reader) return null;
  return viewedCompanyId({ memberships: reader.memberships ?? [], selectedMembership: reader.selectedMembership ?? null });
}

// --- Invitations ----------------------------------------------------------

export type InvitationNote =
  | { key: "deliveryFailed" | "invitationPending"; values?: undefined }
  | { key: "invitationSent"; values: { date: string } };

/** The line under an invited member's status: delivered, on its way, or failed. */
export function invitationNote(user: UserSummaryDTO): InvitationNote | null {
  const invitation = user.invitation;
  if (!invitation || user.status === "disabled") return null;
  if (invitation.status === "pending") {
    return invitation.lastErrorStep ? { key: "deliveryFailed" } : { key: "invitationPending" };
  }
  if (invitation.status === "sent" && invitation.sentAt) return { key: "invitationSent", values: { date: invitation.sentAt } };
  return null;
}

/** An invitation not yet accepted, on an enabled account, can be re-sent. */
export function canResend(user: UserSummaryDTO): boolean {
  return user.status !== "disabled" && user.invitation !== null && user.invitation.status !== "accepted";
}

// --- Roles the reader may hand out -----------------------------------------

/** One empty list, so a component depending on the answer does not see a new one each render. */
const NO_ROLES: readonly UserRole[] = Object.freeze([]);

/**
 * The roles the invite dialog offers its sender: a masterkey every role
 * (Masterkey, Super Admin, Standard User, Auditor — Phase 3, item 02), a
 * super_admin Standard User alone, anyone else none.
 */
export function invitableRoles(reader: Pick<Reader, "role"> | null | undefined): readonly UserRole[] {
  if (!reader || !can(reader.role, "users.invite")) return NO_ROLES;
  return INVITABLE_ROLES[reader.role] ?? NO_ROLES;
}

/**
 * The role the invite dialog starts on: the first offered role that is not
 * Masterkey (Super Admin for a masterkey), so an invitation never starts as the
 * most powerful role; Masterkey only when nothing else is offered.
 */
export function initialInviteRole(roles: readonly UserRole[]): UserRole | null {
  return roles.find((r) => r !== "masterkey") ?? roles[0] ?? null;
}

/** The organisation-wide targets of a role change, frozen once. */
const ORGANISATION_ROLE_TARGETS: readonly UserRole[] = Object.freeze(
  ROLE_CHANGE_TARGETS.filter((r) => can(r, "scope.organisation")),
);

/**
 * The roles a role change offers: a masterkey's targets; nobody else changes
 * roles. A role change moves an account to or from an organisation-wide role
 * (phase3 design D1): an account that holds company roles is offered the
 * organisation-wide roles alone — its role in a company is changed in the
 * access editor — as the API refuses the rest (`access_role_mismatch`).
 */
export function roleChangeOptions(
  reader: Pick<Reader, "role"> | null | undefined,
  target?: Pick<UserSummaryDTO, "access"> | null,
): readonly UserRole[] {
  if (!reader || !can(reader.role, "users.set_role")) return NO_ROLES;
  if (target && target.access.some((g) => g.kind !== "central_reporter")) return ORGANISATION_ROLE_TARGETS;
  return ROLE_CHANGE_TARGETS;
}

/** The role the role-change select starts on: the account's own when it is offered, else none chosen. */
export function initialRoleChoice(target: Pick<UserSummaryDTO, "role">, options: readonly UserRole[]): UserRole | null {
  return options.includes(target.role) ? target.role : null;
}

// --- Row actions -------------------------------------------------------------

export interface RowActions {
  /** "Edit access" in the access cell (and in the menu). */
  editAccess: boolean;
  /** The central reporter grant (a masterkey, on a standard user's row;
   *  inc26-central-reporter-onboarding). */
  centralReporter: boolean;
  changeRole: boolean;
  /** Disable or enable, whichever the account's state calls for. */
  toggleEnabled: boolean;
  resend: boolean;
  /** Whether the row's action menu has anything in it. */
  menu: boolean;
}

/**
 * Whose company roles the reader sets (phase3 design D1): a masterkey anyone's
 * who holds company roles, or may (a super_admin's and a standard user's
 * account); a super_admin a person who holds a standard user's role in one of
 * its companies — the role held THERE decides, never the account's.
 */
export function mayEditAccess(
  reader: Reader | null | undefined,
  member: Pick<UserSummaryDTO, "id" | "role"> & Partial<Pick<UserSummaryDTO, "access">>,
): boolean {
  if (!reader || member.id === reader.id || !can(reader.role, "users.set_access")) return false;
  const assignable = ACCESS_ASSIGNABLE_ROLES[reader.role] ?? [];
  if (assignable.includes(member.role)) return true;
  const access = member.access ?? [];
  return access.some((g) => {
    if (g.kind === "central_reporter") return false;
    const role = companyRoleOf(g, member);
    return role !== null && assignable.includes(role);
  });
}

/**
 * What a row offers its reader (design Decision 9): nothing on their own row;
 * role changes and disabling a masterkey's alone; a re-send to whoever may
 * invite the account's role (`reopenInvitation`'s rule).
 */
export function rowActions(reader: Reader | null | undefined, member: UserSummaryDTO): RowActions {
  const none: RowActions = { editAccess: false, centralReporter: false, changeRole: false, toggleEnabled: false, resend: false, menu: false };
  if (!reader || member.id === reader.id) return none;
  const editAccess = mayEditAccess(reader, member);
  // Only a masterkey gives the grant (`central_reporter.grant`); a super_admin
  // or a standard user may take it, a masterkey or an auditor never (phase3
  // design D8: `access_role_mismatch`).
  // A disabled person is given no grant (phase3-follow-ups-group-a, D8: the
  // disabling withdrew it, and the API refuses a new one with `user_disabled`).
  const centralReporter = mayEditGrantsHere(reader) && mayHoldGrant(member) && member.disabledAt === null;
  const changeRole = can(reader.role, "users.set_role");
  const toggleEnabled = can(reader.role, "users.disable");
  const resend = canResend(member) && invitableRoles(reader).includes(member.role);
  return {
    editAccess, centralReporter, changeRole, toggleEnabled, resend,
    menu: editAccess || centralReporter || changeRole || toggleEnabled || resend,
  };
}

// --- The access column -------------------------------------------------------

/** How many granted subsidiaries the users list names before it says "+N more". */
export const ACCESS_NAMES_SHOWN = 3;

/** A central reporter grant as the access column states it, apart from the main company. */
export interface GrantSummary {
  /** At most {@link ACCESS_NAMES_SHOWN} company names, in name order. */
  names: string[];
  overflow: number;
  all: string[];
  /** The grant's one category list, in the product's order. */
  categories: Category[];
}

export type AccessSummary =
  | { key: "wholeOrganisation" | "noAccess" }
  | {
      key: "named";
      /** At most {@link ACCESS_NAMES_SHOWN} names, in name order — the
       *  assigned companies (a standard user's main company). */
      names: string[];
      /** Grants not named in `names`, including any whose subsidiary is not in the map. */
      overflow: number;
      /** Every resolvable name, in name order, for the row's tooltip. */
      all: string[];
      /** The central reporter grant, stated apart (a super_admin reader sees
       *  only its own companies of it); null when there is none. */
      grant: GrantSummary | null;
    };

/**
 * A masterkey and an auditor read the whole parent company; a super_admin and
 * a standard user work in their grants, named — never only counted — sorted
 * for the UI's locale, or marked as having none. A grant whose subsidiary is
 * missing from `names` (a list loaded before it was added) is counted in the
 * overflow, never shown as an id.
 */
export function accessSummary(
  user: UserSummaryDTO,
  names: ReadonlyMap<string, string>,
  localeTag: string,
): AccessSummary {
  if (!can(user.role, "scope.granted")) return { key: "wholeOrganisation" };
  if (user.access.length === 0) return { key: "noAccess" };
  const collator = new Intl.Collator(localeTag, { sensitivity: "base" });
  const named = (rows: readonly UserAccessRowDTO[]) => {
    const all = rows
      .map((grant) => names.get(grant.subsidiaryId))
      .filter((name): name is string => name !== undefined)
      .sort(collator.compare);
    const shown = all.slice(0, ACCESS_NAMES_SHOWN);
    return { names: shown, overflow: rows.length - shown.length, all };
  };
  const assigned = user.access.filter((g) => g.kind !== "central_reporter");
  const grantRows = user.access.filter((g) => g.kind === "central_reporter");
  const grant = grantRows.length > 0
    ? { ...named(grantRows), categories: canonicalCategories(grantRows.flatMap((g) => g.categories)) }
    : null;
  return { key: "named", ...named(assigned), grant };
}

// --- Roles by company (phase3 design D1) ----------------------------------------

/** Whether the account may take a central reporter grant: not a masterkey, not an auditor. */
export function mayHoldGrant(member: Pick<UserSummaryDTO, "role">): boolean {
  return !can(member.role, "scope.organisation");
}

/**
 * The role a person holds in one company: the row's own `role` as the API
 * answers it; for a row that names none, the account's role when that can only
 * be the role held there — a standard user's account holds no super_admin row
 * (its derived role would be super_admin otherwise). Null when it cannot be
 * told: a super_admin's account may also hold standard user rows.
 */
export function companyRoleOf(
  row: Pick<UserAccessGrantDTO, "role">,
  member: Pick<UserSummaryDTO, "role">,
): CompanyRole | null {
  if (row.role && isCompanyRole(row.role)) return row.role;
  return member.role === "standard_user" ? "standard_user" : null;
}

/** Whether every company row of the account states the role held there (see `companyRoleOf`). */
export function rolesReadable(member: Pick<UserSummaryDTO, "role" | "access">): boolean {
  return member.access.every((g) => g.kind === "central_reporter" || companyRoleOf(g, member) !== null);
}

/** One company of a person as the users list states it: the company, the role held there, a standard user's categories. */
export interface CompanyRoleLine {
  subsidiaryId: string;
  name: string;
  /** Null when the API's answer does not tell it (see `companyRoleOf`). */
  role: CompanyRole | null;
  /** A standard user's categories, in the product's order; empty otherwise. */
  categories: Category[];
}

/**
 * The person's companies with the role held in each (spec "The users list
 * states each person's roles by company"), by name, at most
 * {@link ACCESS_NAMES_SHOWN}; `overflow` counts the rest and any company the
 * name map does not hold. A super_admin reader is answered only its own
 * companies' rows by the API, so it never sees the others.
 */
export function companyRoleLines(
  member: Pick<UserSummaryDTO, "role" | "access">,
  names: ReadonlyMap<string, string>,
  localeTag: string,
): { shown: CompanyRoleLine[]; overflow: number } {
  const collator = new Intl.Collator(localeTag, { sensitivity: "base" });
  const rows = member.access.filter((g) => g.kind !== "central_reporter");
  const lines = rows
    .map((g): CompanyRoleLine | null => {
      const name = names.get(g.subsidiaryId);
      if (name === undefined) return null;
      const role = companyRoleOf(g, member);
      return { subsidiaryId: g.subsidiaryId, name, role, categories: role === "standard_user" ? canonicalCategories(g.categories) : [] };
    })
    .filter((line): line is CompanyRoleLine => line !== null)
    .sort((a, b) => collator.compare(a.name, b.name));
  const shown = lines.slice(0, ACCESS_NAMES_SHOWN);
  return { shown, overflow: rows.length - shown.length };
}

/**
 * The Role column: an organisation-wide role, or each company role the person
 * holds (super_admin before standard user); the account's role when no
 * company row tells it (none yet, or only a central reporter grant).
 */
export function roleSummary(member: Pick<UserSummaryDTO, "role" | "access">): UserRole[] {
  if (can(member.role, "scope.organisation")) return [member.role];
  const held = new Set(
    member.access.filter((g) => g.kind !== "central_reporter").map((g) => companyRoleOf(g, member)),
  );
  const roles = COMPANY_ROLES.filter((r) => held.has(r));
  return roles.length > 0 ? roles : [member.role];
}

/** The access editor's rows: one company each, with the role held there and a standard user's categories. */
export type CompanyRolesDraft = (UserAccessGrantDTO & { role: CompanyRole })[];

/**
 * The editor's starting rows: the person's company roles as the reader sees
 * them; never a grant's row. With one company viewed (`readerViewedCompanyId`),
 * that company's row alone: a role held elsewhere is neither shown nor saved.
 */
export function initialCompanyRoles(member: Pick<UserSummaryDTO, "role" | "access">, viewedId: string | null = null): CompanyRolesDraft {
  return member.access
    .filter((g) => g.kind !== "central_reporter" && (viewedId === null || g.subsidiaryId === viewedId))
    .map((g) => {
      const role = companyRoleOf(g, member) ?? (isCompanyRole(member.role) ? member.role : "standard_user");
      return { subsidiaryId: g.subsidiaryId, role, categories: role === "standard_user" ? canonicalCategories(g.categories) : [] };
    });
}

/**
 * The roles the reader sets in one company (phase3 design D1): a masterkey
 * either company role; a super_admin a standard user's alone. Empty: the row
 * is read-only for this reader (a super_admin's row, before a super_admin).
 */
export function editableRoles(reader: Pick<Reader, "role"> | null | undefined, held: CompanyRole | null): readonly CompanyRole[] {
  if (!reader || !can(reader.role, "users.set_access")) return [];
  const assignable = (ACCESS_ASSIGNABLE_ROLES[reader.role] ?? []).filter((r): r is CompanyRole => isCompanyRole(r));
  if (held !== null && !assignable.includes(held)) return [];
  return assignable;
}

/** Adds a company with a role; a standard user's starts with no category ticked. */
export function addCompanyRole(draft: CompanyRolesDraft, subsidiaryId: string, role: CompanyRole): CompanyRolesDraft {
  if (draft.some((g) => g.subsidiaryId === subsidiaryId)) return draft;
  return [...draft, { subsidiaryId, role, categories: [] }];
}

/**
 * The companies the editor's "Add company" offers: those the reader may assign
 * and the draft does not hold; with one company viewed, that company alone (a
 * role elsewhere is never offered from it — it would overwrite the role held
 * there unseen).
 */
export function companiesToAdd<S extends { id: string }>(
  reader: Reader | null | undefined,
  assignable: readonly S[],
  draft: CompanyRolesDraft,
): S[] {
  const viewedId = readerViewedCompanyId(reader);
  return assignable.filter((s) => (viewedId === null || s.id === viewedId) && !draft.some((g) => g.subsidiaryId === s.id));
}

/**
 * Adds a company from the editor's menu: one the person held when the editor
 * opened comes back with the role and categories held there (when the reader
 * may set that role); any other starts as a standard user's with nothing
 * ticked, or the reader's only role.
 */
export function addCompanyToDraft(
  draft: CompanyRolesDraft,
  initial: CompanyRolesDraft,
  subsidiaryId: string,
  newRoles: readonly CompanyRole[],
): CompanyRolesDraft {
  if (draft.some((g) => g.subsidiaryId === subsidiaryId)) return draft;
  const held = initial.find((g) => g.subsidiaryId === subsidiaryId);
  if (held && newRoles.includes(held.role)) return [...draft, { ...held, categories: [...held.categories] }];
  const role = newRoles.includes("standard_user") ? "standard_user" : newRoles[0];
  return role ? addCompanyRole(draft, subsidiaryId, role) : draft;
}

/** Changes the role held in one company; a super_admin's row carries no category list. */
export function setCompanyRole(draft: CompanyRolesDraft, subsidiaryId: string, role: CompanyRole): CompanyRolesDraft {
  return draft.map((g) =>
    g.subsidiaryId !== subsidiaryId || g.role === role ? g : { ...g, role, categories: role === "standard_user" ? g.categories : [] },
  );
}

/** Ticks or unticks one category of a standard user's company row. */
export function toggleRowCategory(draft: CompanyRolesDraft, subsidiaryId: string, category: Category, checked: boolean): CompanyRolesDraft {
  return draft.map((g) =>
    g.subsidiaryId !== subsidiaryId
      ? g
      : { ...g, categories: canonicalCategories(checked ? [...g.categories, category] : g.categories.filter((c) => c !== category)) },
  );
}

/** Withdraws the role held in one company. */
export function removeCompanyRole(draft: CompanyRolesDraft, subsidiaryId: string): CompanyRolesDraft {
  return draft.filter((g) => g.subsidiaryId !== subsidiaryId);
}

/**
 * `PUT /users/:id/access` from the editor: every row with its role, a
 * standard user's categories in the product's order, a super_admin's none (a
 * super_admin reader sends a super_admin's row unchanged, which the API
 * leaves as it is). With one company viewed, that company's row alone: the API
 * refuses a row naming another company there.
 */
export function companyRolesPayload(draft: CompanyRolesDraft, viewedId: string | null = null): UserAccessGrantDTO[] {
  const seen = new Set<string>();
  const out: UserAccessGrantDTO[] = [];
  for (const g of draft) {
    if (seen.has(g.subsidiaryId) || (viewedId !== null && g.subsidiaryId !== viewedId)) continue;
    seen.add(g.subsidiaryId);
    out.push({ subsidiaryId: g.subsidiaryId, role: g.role, categories: g.role === "standard_user" ? canonicalCategories(g.categories) : [] });
  }
  return out;
}

// --- The invitation's answers (phase3 design D5) ------------------------------------

/**
 * Whether an invitation's 201 created an account (an invitation went out) or
 * added a company role to an account of the organisation (no invitation; the
 * person is emailed that they were added). The answer is the member as they
 * now stand: an account the list already held, one with no invitation or an
 * accepted one, or one created before the request was sent is an addition.
 */
export function inviteOutcome(
  created: Pick<UserSummaryDTO, "id" | "invitation" | "createdAt">,
  knownIds: ReadonlySet<string>,
  sentAt: number,
): "invited" | "added" {
  if (knownIds.has(created.id)) return "added";
  if (created.invitation === null || created.invitation.status === "accepted") return "added";
  const createdAt = Date.parse(created.createdAt);
  // A minute's grace for a clock that runs ahead of the API's.
  return Number.isFinite(createdAt) && createdAt < sentAt - 60_000 ? "added" : "invited";
}

/**
 * What the invite dialog says about a 409 of the registered-address branch:
 * - `confirmReplace`: the person holds another role in the company (or an
 *   organisation-wide role); a masterkey is asked whether to replace it and
 *   resends with `replaceRole: true`;
 * - `heldMasterkeyChanges`: the same, before a reader who may not change
 *   roles (a super_admin) — it is told a masterkey changes it;
 * - `exists`: the person already holds the role there; nothing was written.
 * Null for any other error.
 */
export type InviteConflict =
  | { kind: "confirmReplace"; held: UserRole; wanted: UserRole }
  | { kind: "heldMasterkeyChanges"; held: UserRole }
  | { kind: "exists"; role: UserRole };

export function inviteConflict(
  reader: Pick<Reader, "role"> | null | undefined,
  error: unknown,
  wanted: UserRole,
): InviteConflict | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const param = error.params?.role;
  const role = typeof param === "string" && isUserRole(param) ? param : null;
  if (error.code === "membership_exists") return { kind: "exists", role: role ?? wanted };
  if (error.code !== "membership_role_conflict" || role === null) return null;
  return reader && can(reader.role, "users.set_role")
    ? { kind: "confirmReplace", held: role, wanted }
    : { kind: "heldMasterkeyChanges", held: role };
}

// --- The picker ----------------------------------------------------------------

/** What the dialog shows for a role: several companies, one company with its categories, or the whole-parent-company note. */
export type PickerKind = "companies" | "singleCompany" | "wholeOrganisation";

export function pickerKind(role: UserRole): PickerKind {
  if (can(role, "scope.categories")) return "singleCompany";
  if (can(role, "scope.granted")) return "companies";
  return "wholeOrganisation";
}

/**
 * The companies the reader may assign, in the list's order: a masterkey the
 * organisation's, a super_admin its own grants, anyone else none. The
 * subsidiaries list is already scoped by the API; this keeps the picker to
 * the reader's grants even if it is not.
 */
export function assignableCompanies<S extends { id: string; nodeType: NodeType; control: ControlKind }>(
  reader: Reader | null | undefined,
  subsidiaries: readonly S[],
): S[] {
  if (!reader || !can(reader.role, "users.set_access")) return [];
  // No account is assigned to an associate or a sector group (inc26-group-tree):
  // the API refuses one with `subsidiary_not_assignable`.
  const open = subsidiaries.filter((s) => holdsRecords(s));
  if (can(reader.role, "scope.organisation")) return open;
  const own = new Set(reader.accessibleSubsidiaryIds);
  return open.filter((s) => own.has(s.id));
}

/**
 * The companies this screen offers to assign (the invitation, the access
 * editor): `assignableCompanies`, collapsed to the viewed company when one is
 * selected (second owner review, 2026-12-01) — a role in another company is
 * given with the whole organisation selected.
 */
export function assignableHere<S extends { id: string; nodeType: NodeType; control: ControlKind }>(
  reader: Reader | null | undefined,
  subsidiaries: readonly S[],
): S[] {
  return companiesInView(assignableCompanies(reader, subsidiaries), readerViewedCompanyId(reader));
}

/** A selection being edited: the grants the request will send. */
export type AccessDraft = UserAccessGrantDTO[];

/** The grant's rows the access editor shows read-only, as the reader sees them. */
export function grantRowsOf(member: Pick<UserSummaryDTO, "access">): UserAccessRowDTO[] {
  return member.access.filter((g) => g.kind === "central_reporter");
}

/**
 * An account carried over from the earlier role model with several companies
 * (ruling R6): its companies are shown as held — each can be withdrawn or
 * have its categories changed — and no further company can be added.
 */
export function isCarriedOver(role: UserRole, initial: readonly UserAccessGrantDTO[]): boolean {
  return pickerKind(role) === "singleCompany" && initial.length > 1;
}

function canonicalCategories(list: readonly Category[]): Category[] {
  const ticked = new Set(list);
  return CATEGORIES.filter((c) => ticked.has(c));
}

// Several companies (a super_admin) ------------------------------------------

/** Ticks or unticks one company of a super_admin's selection, keeping the rest in order. */
export function toggleCompany(draft: AccessDraft, id: string, checked: boolean): AccessDraft {
  const rest = draft.filter((g) => g.subsidiaryId !== id);
  return checked ? [...rest, { subsidiaryId: id, categories: [] }] : rest;
}

/**
 * Every listed company, ticked. A ticked id the list does not hold (a grant
 * on a subsidiary added after the list loaded) is kept, so "select all" never
 * withdraws a grant the screen cannot show.
 */
export function selectAllCompanies(draft: AccessDraft, listed: readonly { id: string }[]): AccessDraft {
  const known = new Set(listed.map((s) => s.id));
  return [...draft.filter((g) => !known.has(g.subsidiaryId)), ...listed.map((s) => ({ subsidiaryId: s.id, categories: [] }))];
}

export interface SelectionState {
  /** Listed entries that are ticked; an id the list does not hold is not counted. */
  count: number;
  total: number;
  allSelected: boolean;
  noneSelected: boolean;
}

function selection(ticked: ReadonlySet<string>, listed: readonly string[]): SelectionState {
  const count = listed.filter((id) => ticked.has(id)).length;
  return { count, total: listed.length, allSelected: listed.length > 0 && count === listed.length, noneSelected: count === 0 };
}

/** What the company picker says: "n of m selected", and whether select-all or clear would change anything. */
export function companySelection(draft: AccessDraft, listed: readonly { id: string }[]): SelectionState {
  return selection(new Set(draft.map((g) => g.subsidiaryId)), listed.map((s) => s.id));
}

// One company with categories (a standard user) ------------------------------

/**
 * Chooses the one company of a standard user: the others are unselected. The
 * company already chosen keeps its categories; a newly chosen one starts with
 * nothing ticked.
 */
export function chooseCompany(draft: AccessDraft, id: string): AccessDraft {
  const held = draft.find((g) => g.subsidiaryId === id);
  return [held ?? { subsidiaryId: id, categories: [] }];
}

/** Withdraws one company (a held one of a carried-over account, or the chosen one). */
export function withdrawCompany(draft: AccessDraft, id: string): AccessDraft {
  return draft.filter((g) => g.subsidiaryId !== id);
}

/** Puts a withdrawn held company back with the categories it held, in its original place. */
export function restoreCompany(draft: AccessDraft, initial: readonly UserAccessGrantDTO[], id: string): AccessDraft {
  if (draft.some((g) => g.subsidiaryId === id)) return draft;
  const kept = new Set([...draft.map((g) => g.subsidiaryId), id]);
  const current = new Map(draft.map((g) => [g.subsidiaryId, g]));
  return initial
    .filter((g) => kept.has(g.subsidiaryId))
    .map((g) => current.get(g.subsidiaryId) ?? { subsidiaryId: g.subsidiaryId, categories: canonicalCategories(g.categories) });
}

function mapGrant(draft: AccessDraft, id: string, change: (categories: Category[]) => Category[]): AccessDraft {
  return draft.map((g) => (g.subsidiaryId === id ? { ...g, categories: canonicalCategories(change(g.categories)) } : g));
}

/** Ticks or unticks one category of a company's grant; the list stays in the product's order. */
export function toggleCategory(draft: AccessDraft, id: string, category: Category, checked: boolean): AccessDraft {
  return mapGrant(draft, id, (list) => (checked ? [...list, category] : list.filter((c) => c !== category)));
}

export function selectAllCategories(draft: AccessDraft, id: string): AccessDraft {
  return mapGrant(draft, id, () => [...CATEGORIES]);
}

export function clearCategories(draft: AccessDraft, id: string): AccessDraft {
  return mapGrant(draft, id, () => []);
}

/** A company's category checklist: "n of m selected", select all, clear. */
export function categorySelection(grant: Pick<UserAccessGrantDTO, "categories">): SelectionState {
  return selection(new Set<string>(grant.categories), [...CATEGORIES]);
}

// Warnings: never a refusal --------------------------------------------------

export interface AccessWarnings {
  /** No company is selected: the user cannot work until one is. */
  noCompany: boolean;
  /** The reader has no company to assign at all ("0 of 0"). */
  noneAssignable: boolean;
  /** Ticked companies of a standard user with no category, in the draft's order. */
  companiesWithoutCategory: string[];
}

/** What the picker warns about. Saving and inviting stay allowed whatever it says. */
export function accessWarnings(role: UserRole, draft: AccessDraft, assignable: readonly { id: string }[]): AccessWarnings {
  const kind = pickerKind(role);
  if (kind === "wholeOrganisation") return { noCompany: false, noneAssignable: false, companiesWithoutCategory: [] };
  return {
    noCompany: draft.length === 0,
    noneAssignable: assignable.length === 0,
    companiesWithoutCategory: kind === "singleCompany" ? draft.filter((g) => g.categories.length === 0).map((g) => g.subsidiaryId) : [],
  };
}

// Requests --------------------------------------------------------------------

/** The `access` a request sends for a role: a super_admin's with no category list, a standard user's in the product's order. */
export function accessPayload(role: UserRole, draft: AccessDraft): UserAccessGrantDTO[] {
  const kind = pickerKind(role);
  if (kind === "wholeOrganisation") return [];
  const seen = new Set<string>();
  const out: UserAccessGrantDTO[] = [];
  for (const g of draft) {
    if (seen.has(g.subsidiaryId)) continue;
    seen.add(g.subsidiaryId);
    out.push({ subsidiaryId: g.subsidiaryId, categories: kind === "singleCompany" ? canonicalCategories(g.categories) : [] });
  }
  return out;
}

/** The invite dialog's selection, one per role that has a picker, so switching roles and back keeps what was chosen. */
export type InviteDrafts = Partial<Record<UserRole, AccessDraft>>;

export interface InviteForm {
  email: string;
  fullName: string;
  role: UserRole;
  language: Locale;
  drafts: InviteDrafts;
}

/** `POST /users/invitations`: `access` only for a role that holds grants (an auditor's carries none). */
export function invitePayload(form: InviteForm): InviteUserRequest {
  const base = { email: form.email.trim(), fullName: form.fullName.trim(), role: form.role, language: form.language };
  if (pickerKind(form.role) === "wholeOrganisation") return base;
  return { ...base, access: accessPayload(form.role, form.drafts[form.role] ?? []) };
}

/**
 * Whether the dialog may send the invitation (`send`) or confirm its role
 * replacement (`confirm`) — phase3-follow-ups-group-a, design D2, the API's
 * 400 mirrored: a super_admin's invitation names a company, and so does a
 * confirmed replacement to a company role. A masterkey's unconfirmed
 * invitation may name none; the picker's warning stays (`access-roles`).
 */
export function inviteSendable(
  reader: Pick<Reader, "role"> | null | undefined,
  form: Pick<InviteForm, "role" | "drafts">,
  step: "send" | "confirm",
): boolean {
  if (pickerKind(form.role) === "wholeOrganisation") return true;
  if (accessPayload(form.role, form.drafts[form.role] ?? []).length > 0) return true;
  if (step === "confirm" || !reader) return false;
  return !can(reader.role, "scope.granted");
}

/**
 * Whether the disable confirmation says the person's central reporter grant
 * is withdrawn with the disabling and not given back on enabling
 * (phase3-follow-ups-group-a, D8): only for a person who holds one.
 */
export function disableWithdrawsGrant(member: Pick<UserSummaryDTO, "access">): boolean {
  return member.access.some((g) => g.kind === "central_reporter");
}

// After a role change ------------------------------------------------------------

/**
 * What follows a masterkey's role change (spec "A role change to a granted
 * role leads to the access choice"): to Super Admin or Standard User, the
 * access editor opens (companies, or one company and its categories);
 * anything else, nothing more.
 */
export type RoleChangeFollowUp = "openAccessEditor" | "none";

export function roleChangeFollowUp(reader: Reader | null | undefined, before: UserRole, after: UserSummaryDTO): RoleChangeFollowUp {
  if (before === after.role) return "none";
  return mayEditAccess(reader, after) ? "openAccessEditor" : "none";
}

// List updates ---------------------------------------------------------------------

/** Replaces one member in a loaded list with the API's fresh copy (every action answers one). */
export function replaceUser(list: UserSummaryDTO[], updated: UserSummaryDTO): UserSummaryDTO[] {
  return list.map((u) => (u.id === updated.id ? updated : u));
}

/** Appends a page, dropping any member already shown (a page boundary that moved). */
export function appendPage(list: UserSummaryDTO[], page: UserSummaryDTO[]): UserSummaryDTO[] {
  const seen = new Set(list.map((u) => u.id));
  return [...list, ...page.filter((u) => !seen.has(u.id))];
}

/**
 * After an access save, whether the screen re-reads the list rather than
 * putting the answer in the row (owner's review): a super_admin who withdraws
 * the last grant it can see may have taken the account out of its list — it
 * may still hold a grant elsewhere, which this reader is never shown — so the
 * API decides whether the account stays listed. With one company viewed, the
 * same when the person no longer holds a role there, for any reader (second
 * owner review): that company's list may no longer hold them. A masterkey at
 * the root sees every account and every grant, so its answer is always the row.
 */
export function reloadAfterAccessSave(
  reader: Reader | null | undefined,
  before: Pick<UserSummaryDTO, "access">,
  after: Pick<UserSummaryDTO, "access">,
): boolean {
  if (!reader) return false;
  const viewedId = readerViewedCompanyId(reader);
  if (viewedId !== null && !after.access.some((g) => g.kind !== "central_reporter" && g.subsidiaryId === viewedId)) return true;
  if (can(reader.role, "scope.organisation")) return false;
  return before.access.length > 0 && after.access.length === 0;
}


// The company page's accounts (Phase 3, Bug Report v5 item 10) ---------------------

/**
 * The accounts that hold access to one company, as the reader's users list
 * shows them (design D9): a grant for the company of any kind, a main company
 * or a central reporter's. Read from that list, so a super_admin sees exactly
 * the accounts it administers there and no other; by name.
 */
export function companyAccounts<U extends Pick<UserSummaryDTO, "fullName" | "access">>(
  users: readonly U[],
  subsidiaryId: string,
  locale: string,
): U[] {
  return users
    .filter((u) => u.access.some((g) => g.subsidiaryId === subsidiaryId))
    .sort((a, b) => a.fullName.localeCompare(b.fullName, locale, { sensitivity: "base" }));
}


// --- The company tree's role panel (items 22/26) ----------------------------

/** What a person row in the tree's side panel offers its reader. */
export interface TreePersonActions {
  /** The person's role in this company (super_admin or standard_user). */
  changeRole: boolean;
  /** The person's access in this company (a standard user's categories, the role held there). */
  editAccess: boolean;
}

const NO_TREE_PERSON_ACTIONS: TreePersonActions = Object.freeze({ changeRole: false, editAccess: false });

/**
 * "Change role" and "Edit access" on a person at a company of the Users tree
 * (spec `organisation-hierarchy` "Role panel", "Other roles"): an ACTIVE
 * company role (never a central reporter grant) held at the selected company, where the node offers
 * `manage_people` (a masterkey anywhere, a super_admin in its own companies),
 * never on the reader's own row, and — with one company selected for the
 * session — only at that company (the editor saves that company alone).
 * Edit access follows `mayEditAccess` on the role held THERE; Change role
 * where the reader may set more than one company role (a masterkey).
 */
export function treePersonActions(
  reader: Reader | null | undefined,
  node: Pick<CompanyTreeNodeDTO, "kind" | "id" | "actions">,
  person: Pick<CompanyTreePersonDTO, "profileId" | "subsidiaryId" | "role" | "state" | "kind">,
): TreePersonActions {
  if (!reader || node.kind !== "company" || !node.actions.includes("manage_people")) return NO_TREE_PERSON_ACTIONS;
  // A central reporter grant is no company role: only a masterkey changes it, from its own dialog (review N6).
  if (person.kind !== "assigned") return NO_TREE_PERSON_ACTIONS;
  if (person.state !== "active" || person.subsidiaryId !== node.id || person.profileId === reader.id) return NO_TREE_PERSON_ACTIONS;
  if (!isCompanyRole(person.role)) return NO_TREE_PERSON_ACTIONS;
  const viewedId = readerViewedCompanyId(reader);
  if (viewedId !== null && viewedId !== node.id) return NO_TREE_PERSON_ACTIONS;
  const editAccess = mayEditAccess(reader, { id: person.profileId, role: person.role });
  return { editAccess, changeRole: editAccess && editableRoles(reader, person.role).length > 1 };
}

/**
 * What the tree's panel changes at its one company: the role held there
 * ("Change role"), or the row as the focused access editor left it ("Edit
 * access"; null when the role there was withdrawn).
 */
export type FocusedAccessEdit = { kind: "role"; role: CompanyRole } | { kind: "row"; row: CompanyRolesDraft[number] | null };

/**
 * `PUT /users/:id/access` for a change made at ONE company from the tree's
 * panel (review N1). The API replaces every company row, and the dialog may
 * stay open while another administrator changes another company, so the
 * payload is built at save time from the person read AGAIN (`fresh`): every
 * company row as it now stands (as the reader sees them; with one company
 * viewed, that one alone), and the focused company's row as edited — a
 * standard user's categories in the product's order, a super_admin's none.
 * A grant row is never sent.
 *
 * `expectedAccess` is the rows read again, the ones the payload is built
 * from: should another administrator change them between that read and the
 * write, the API answers 409 `access_changed` and writes nothing (review P1).
 *
 * Null (nothing is written; the dialog is reopened): the focused company's
 * row is not what the dialog read when it opened (`opened`) — withdrawn,
 * given, or changed meanwhile — or the person's roles are not readable now.
 */
export function focusedAccessPayload(input: {
  opened: Pick<UserSummaryDTO, "role" | "access">;
  fresh: Pick<UserSummaryDTO, "role" | "access">;
  focusId: string;
  edit: FocusedAccessEdit;
  viewedId?: string | null;
}): Required<ReplaceUserAccessRequest> | null {
  const { opened, fresh, focusId, edit } = input;
  const viewedId = input.viewedId ?? null;
  if (viewedId !== null && focusId !== viewedId) return null;
  if (!rolesReadable(fresh)) return null;
  const openedRow = initialCompanyRoles(opened, viewedId).find((g) => g.subsidiaryId === focusId) ?? null;
  const freshRows = initialCompanyRoles(fresh, viewedId);
  const freshRow = freshRows.find((g) => g.subsidiaryId === focusId) ?? null;
  if (!sameCompanyRow(openedRow, freshRow)) return null;
  let edited: CompanyRolesDraft[number] | null;
  if (edit.kind === "role") {
    if (!openedRow) return null;
    edited = setCompanyRole([openedRow], focusId, edit.role)[0];
  } else {
    if (edit.row !== null && edit.row.subsidiaryId !== focusId) return null;
    edited = edit.row;
  }
  const rows = freshRows.filter((g) => g.subsidiaryId !== focusId);
  const at = freshRows.findIndex((g) => g.subsidiaryId === focusId);
  if (edited) rows.splice(at === -1 ? rows.length : at, 0, edited);
  const expectedAccess = expectedAccessOf(fresh, viewedId);
  if (!expectedAccess) return null;
  return { access: companyRolesPayload(rows, viewedId), expectedAccess };
}

/** One company row a `PUT /users/:id/access` is based on (`ReplaceUserAccessRequest.expectedAccess`). */
export type ExpectedAccessRow = NonNullable<ReplaceUserAccessRequest["expectedAccess"]>[number];

/**
 * The person's assigned company rows as the API reported them, sent with an
 * access write as the rows it is based on (review P1): the API answers 409
 * `access_changed` and writes nothing when they no longer stand. A central
 * reporter grant's row is never among them. With one company viewed, that
 * company's row alone — the payload's scope. Null when a row's role is not
 * readable (`rolesReadable`): no basis can be stated.
 */
export function expectedAccessOf(
  member: Pick<UserSummaryDTO, "role" | "access">,
  viewedId: string | null = null,
): ExpectedAccessRow[] | null {
  const out: ExpectedAccessRow[] = [];
  for (const g of member.access) {
    if (g.kind === "central_reporter" || (viewedId !== null && g.subsidiaryId !== viewedId)) continue;
    const role = companyRoleOf(g, member);
    if (role === null) return null;
    out.push({ subsidiaryId: g.subsidiaryId, role, categories: canonicalCategories(g.categories) });
  }
  return out;
}

/** Whether an access write was refused because the person's company rows changed since they were read (409 `access_changed`). */
export function isAccessChanged(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === "access_changed";
}

function sameCompanyRow(a: CompanyRolesDraft[number] | null, b: CompanyRolesDraft[number] | null): boolean {
  if (a === null || b === null) return a === b;
  const cats = (row: CompanyRolesDraft[number]) => (row.role === "standard_user" ? canonicalCategories(row.categories).join("|") : "");
  return a.role === b.role && cats(a) === cats(b);
}

/** The role a person holds in one company, as the editor reads it; null where they hold none. */
export function companyRoleIn(member: Pick<UserSummaryDTO, "role" | "access">, subsidiaryId: string): CompanyRole | null {
  return initialCompanyRoles(member).find((g) => g.subsidiaryId === subsidiaryId)?.role ?? null;
}
