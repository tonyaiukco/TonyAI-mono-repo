import { declarationSelection, INVENTORY_CATEGORIES, type BoundaryDeclarationDTO } from '@/lib/types';
import {
  CATEGORIES,
  can,
  centralReporterGrantOf,
  holdsRecords,
  isCompanyRole,
  tickedCategories,
  type Category,
  type CentralReporterGrantInput,
  type CompanyRole,
  type ControlKind,
  type InventoryBoundarySnapshot,
  type InventoryBoundaryVersionSummary,
  type Locale,
  type NodeType,
  type InviteUserRequest,
  type UserSummaryDTO,
} from '@/lib/types';

/**
 * The central reporter assignment (phase3 design D8; spec `central-reporting`
 * "The assignment screen takes a person, a role, categories and companies"
 * and "The categories and companies offered follow the inventory boundary"),
 * shared by the users screen and the setup wizard's step 7, out of the dialog
 * so it is tested (`users-central-reporter-view.spec.ts`). The API decides
 * every rule; this decides what the dialog offers and sends.
 */

// --- The boundary the offer is read from ------------------------------------------

/**
 * The version of the reporting year whose ticks the assignment offers: the
 * open version (not confirmed, not frozen), else the newest confirmed one;
 * null when the year has neither. `versions` in any order.
 */
export function grantBoundaryVersion<V extends Pick<InventoryBoundaryVersionSummary, 'version' | 'decision' | 'frozenAt'>>(
  versions: readonly V[],
): V | null {
  const newest = [...versions].sort((a, b) => b.version - a.version);
  return (
    newest.find((v) => v.decision === 'unconfirmed' && v.frozenAt === null)
    ?? newest.find((v) => v.decision === 'confirmed')
    ?? null
  );
}

type Company = { id: string; nodeType: NodeType; control: ControlKind };

/**
 * The categories the boundary ticks, each with the companies it is ticked
 * for, in the companies list's order. Only companies that hold records and
 * that the list holds are counted.
 */
export interface BoundaryOffer {
  /** Ticked for at least one company, in the product's order. */
  categories: Category[];
  /** For each such category, the companies it is ticked for. */
  companiesFor: ReadonlyMap<Category, readonly string[]>;
}

export const NO_OFFER: BoundaryOffer = Object.freeze({ categories: [], companiesFor: new Map() }) as BoundaryOffer;

export function boundaryOffer(
  boundary: BoundaryDeclarationDTO | Pick<InventoryBoundarySnapshot, 'subsidiaryIds' | 'applicability' | 'sources'> | null,
  companies: readonly Company[],
): BoundaryOffer {
  if (!boundary) return NO_OFFER;
  const byCategory = new Map<Category, string[]>();
  for (const company of companies) {
    if (!holdsRecords(company)) continue;
    const included = 'cells' in boundary
      ? INVENTORY_CATEGORIES.filter(category => declarationSelection(boundary, company.id, category) === 'included')
      : tickedCategories(boundary as InventoryBoundarySnapshot, company.id) ?? [];
    for (const category of included) {
      const list = byCategory.get(category) ?? [];
      list.push(company.id);
      byCategory.set(category, list);
    }
  }
  return { categories: CATEGORIES.filter((c) => byCategory.has(c)), companiesFor: byCategory };
}

// --- The person -------------------------------------------------------------------

/** The people a grant may be given to: anyone but a masterkey or an auditor, and not a disabled account; by name. */
export function grantPeople<U extends Pick<UserSummaryDTO, 'role' | 'status' | 'fullName'>>(users: readonly U[], locale: string): U[] {
  return users
    .filter((u) => !can(u.role, 'scope.organisation') && u.status !== 'disabled')
    .sort((a, b) => a.fullName.localeCompare(b.fullName, locale, { sensitivity: 'base' }));
}

/** A central reporter already assigned, as the wizard's step and the dialog list them. */
export interface AssignedReporter<U> {
  user: U;
  role: CompanyRole;
  categories: Category[];
  subsidiaryIds: string[];
}

/** The role a standing grant names, read from its rows; a standard user's when the answer names none. */
function grantRole(user: Pick<UserSummaryDTO, 'access'>): CompanyRole {
  const named = user.access.find((g) => g.kind === 'central_reporter' && g.role && isCompanyRole(g.role))?.role;
  return named && isCompanyRole(named) ? named : 'standard_user';
}

/** Every person holding a grant, by name, with its role, categories and companies. */
export function assignedReporters<U extends Pick<UserSummaryDTO, 'access' | 'fullName'>>(users: readonly U[], locale: string): AssignedReporter<U>[] {
  return users
    .flatMap((user) => {
      const grant = centralReporterGrantOf(user.access);
      if (!grant) return [];
      const ticked = new Set(grant.categories);
      return [{ user, role: grantRole(user), categories: CATEGORIES.filter((c) => ticked.has(c)), subsidiaryIds: grant.subsidiaryIds }];
    })
    .sort((a, b) => a.user.fullName.localeCompare(b.user.fullName, locale, { sensitivity: 'base' }));
}

/** The account with this address among those listed, ignoring case and edge spaces; null for none. */
export function userByEmail<U extends Pick<UserSummaryDTO, 'email'>>(users: readonly U[], email: string): U | null {
  const wanted = email.trim().toLowerCase();
  if (!wanted) return null;
  return users.find((u) => u.email.trim().toLowerCase() === wanted) ?? null;
}

// --- The draft ----------------------------------------------------------------------

/**
 * The dialog's four fields. The person is an account of the organisation
 * (`personId`) or, in `invite` mode, an address to invite first. The
 * companies are those the chosen categories are ticked for, all selected
 * unless unticked (`excluded`); a standing grant's companies and categories
 * are kept even when the boundary no longer ticks them (`standing`).
 */
export interface AssignmentDraft {
  mode: 'existing' | 'invite';
  personId: string | null;
  email: string;
  fullName: string;
  language: Locale;
  role: CompanyRole;
  categories: Category[];
  excluded: string[];
  excludedPairs: Record<string, Category[]>;
  /** The grant the chosen person holds now; null for none. */
  standing: { categories: Category[]; subsidiaryIds: string[]; rows: NonNullable<CentralReporterGrantInput['preview']>['selectedRows'] } | null;
}

export function emptyDraft(language: Locale): AssignmentDraft {
  return { mode: 'existing', personId: null, email: '', fullName: '', language, role: 'standard_user', categories: [], excluded: [], excludedPairs: {}, standing: null };
}

/**
 * The draft for a chosen person: their standing grant as it is (its role,
 * categories and companies — any company the boundary would add for those
 * categories starts unticked), or for a person with none, the role kept and
 * nothing ticked.
 */
export function choosePerson(
  draft: AssignmentDraft,
  person: Pick<UserSummaryDTO, 'id' | 'access'>,
  offer: BoundaryOffer,
  companies: readonly Company[],
): AssignmentDraft {
  const grant = centralReporterGrantOf(person.access);
  const base = { ...draft, mode: 'existing' as const, personId: person.id };
  if (!grant) return { ...base, categories: [], excluded: [], excludedPairs: {}, standing: null };
  const ticked = new Set(grant.categories);
  const standing = { categories: CATEGORIES.filter((c) => ticked.has(c)), subsidiaryIds: [...grant.subsidiaryIds],
    rows: person.access.filter(row => row.kind === 'central_reporter'),
  };
  const held = new Set(standing.subsidiaryIds);
  const offered = offeredCompanies({ ...base, categories: standing.categories, standing }, offer, companies);
  return {
    ...base,
    role: grantRole(person),
    categories: standing.categories,
    excludedPairs: Object.fromEntries(person.access.filter(row => row.kind === 'central_reporter').map(row => [
      row.subsidiaryId, standing.categories.filter(category => !row.categories.includes(category)),
    ])),
    excluded: offered.filter((id) => !held.has(id)),
    standing,
  };
}

/** The categories offered: the boundary's, and a standing grant's, in the product's order. */
export function offeredCategories(draft: Pick<AssignmentDraft, 'standing'>, offer: BoundaryOffer): Category[] {
  const offered = new Set<Category>([...offer.categories, ...(draft.standing?.categories ?? [])]);
  return CATEGORIES.filter((c) => offered.has(c));
}

/**
 * The companies offered for the chosen categories, in the companies list's
 * order: each a chosen category is ticked for, and a standing grant's.
 */
export function offeredCompanies(
  draft: Pick<AssignmentDraft, 'categories' | 'standing'>,
  offer: BoundaryOffer,
  companies: readonly Pick<Company, 'id'>[],
): string[] {
  const ids = new Set<string>(draft.standing?.subsidiaryIds ?? []);
  for (const category of draft.categories) for (const id of offer.companiesFor.get(category) ?? []) ids.add(id);
  const ordered = companies.map((c) => c.id).filter((id) => ids.has(id));
  // A standing grant's company the list does not hold is kept, after the rest.
  return [...ordered, ...[...ids].filter((id) => !ordered.includes(id))];
}

/** The companies the save names: those offered and not unticked. */
export function selectedCompanies(draft: AssignmentDraft, offer: BoundaryOffer, companies: readonly Pick<Company, 'id'>[]): string[] {
  const excluded = new Set(draft.excluded);
  return offeredCompanies(draft, offer, companies).filter((id) => !excluded.has(id));
}

export function toggleAssignmentCategory(draft: AssignmentDraft, category: Category, checked: boolean): AssignmentDraft {
  const next = new Set(draft.categories);
  if (checked) next.add(category);
  else next.delete(category);
  return { ...draft, categories: CATEGORIES.filter((c) => next.has(c)) };
}

export function toggleAssignmentPair(draft: AssignmentDraft, id: string, category: Category, checked: boolean): AssignmentDraft {
  const excluded = (draft.excludedPairs[id] ?? []).filter(c => c !== category);
  if (!checked) excluded.push(category);
  return { ...draft, excludedPairs: { ...draft.excludedPairs, [id]: excluded } };
}

export function eligibleCategories(draft: AssignmentDraft, offer: BoundaryOffer, id: string): Category[] {
  return draft.categories.filter(c => offer.companiesFor.get(c)?.includes(id));
}

export function toggleAssignmentCompany(draft: AssignmentDraft, subsidiaryId: string, checked: boolean): AssignmentDraft {
  const excluded = draft.excluded.filter((id) => id !== subsidiaryId);
  return { ...draft, excluded: checked ? excluded : [...excluded, subsidiaryId] };
}

// --- Saving -------------------------------------------------------------------------

export type AssignmentBlock = 'person' | 'name' | 'categories' | 'companies' | null;

/**
 * Whether the dialog may save, and what it waits for. A save with no company
 * withdraws a standing grant (the API's rule); for a person without one it
 * would give nothing, so it waits for a company.
 */
export function assignmentBlock(draft: AssignmentDraft, offer: BoundaryOffer, companies: readonly Pick<Company, 'id'>[]): AssignmentBlock {
  if (draft.mode === 'existing' ? draft.personId === null : !/^\S+@\S+\.\S+$/.test(draft.email.trim())) return 'person';
  if (draft.mode === 'invite' && draft.fullName.trim() === '') return 'name';
  if (draft.standing !== null && draft.mode === 'existing') return null;
  if (draft.categories.length === 0) return 'categories';
  if (!selectedCompanies(draft, offer, companies).some(id =>
    eligibleCategories(draft, offer, id).some(c => !draft.excludedPairs[id]?.includes(c)))) return 'companies';
  return null;
}

export function assignmentPayload(
  draft: AssignmentDraft, offer: BoundaryOffer, companies: readonly Pick<Company, 'id'>[], reportingYear: number,
): CentralReporterGrantInput {
  const subsidiaryIds = selectedCompanies(draft, offer, companies);
  if (!subsidiaryIds.length) return { role: draft.role, subsidiaryIds: [], categories: [] };
  const eligibleRows = subsidiaryIds.map(subsidiaryId => ({
    subsidiaryId, categories: eligibleCategories(draft, offer, subsidiaryId),
  })).filter(row => row.categories.length > 0);
  const selectedRows = eligibleRows.map(row => ({
    ...row, categories: row.categories.filter(c => !draft.excludedPairs[row.subsidiaryId]?.includes(c)),
  })).filter(row => row.categories.length > 0);
  if (selectedRows.length === 0) return { role: draft.role, subsidiaryIds: [], categories: [] };
  return { role: draft.role, subsidiaryIds, categories: [...draft.categories], preview: { reportingYear, eligibleRows, selectedRows } };
}

/**
 * `POST /users/invitations` for a person invited on the dialog: the grant's
 * role, no company — the grant is saved on the new account right after.
 */
export function assignmentInvitation(draft: AssignmentDraft): InviteUserRequest {
  return { email: draft.email.trim(), fullName: draft.fullName.trim(), role: draft.role, language: draft.language };
}
