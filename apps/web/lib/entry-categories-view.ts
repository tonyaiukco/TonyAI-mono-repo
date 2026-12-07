import { can, CATEGORIES, centralReporterGrantOf, CENTRAL_REPORTER_MEMBERSHIP, holdsRecords, opensBulkUpload, type AuthUser, type Category, type ControlKind, type NodeType } from '@/lib/types';
import type { ViewCopy } from '@/lib/i18n/view-translator';

/**
 * Which categories Data Entry offers (inc26-roles-approval-chain, design
 * Decision 6; spec "Data Entry offers a standard user only granted
 * categories"). A standard user (`scope.categories`) is offered, for the
 * chosen company, only the categories ticked on their grant for it, in the
 * product's order; every other role every category, as before. The API
 * refuses the rest (`category_not_granted`); this decides what is offered.
 */
export type EntryUser = Pick<AuthUser, 'role' | 'access'> & Partial<Pick<AuthUser, 'closedCategories'>>;

export type CategoryGate =
  /** The form is shown; its picker offers `categories`. */
  | { kind: 'open'; categories: readonly Category[] }
  /** Nothing is ticked for this company: the not-assigned message, no form. */
  | { kind: 'none' }
  /** The page was asked for a category not ticked for this company (a link):
   *  the not-assigned message for it, no form; the picker offers `categories`. */
  | { kind: 'not_granted'; category: Category; categories: readonly Category[] }
  /** A central reporter enters this category for this company (phase3 design
   *  D7): the notice, no form; the picker offers `categories`, and the user's
   *  earlier records of it stay listed. */
  | { kind: 'closed'; category: Category; categories: readonly Category[] };

/**
 * The categories a central reporter enters for `subsidiaryId`, closed for the
 * company's own standard user (`GET /me`'s `closedCategories`, answered under
 * the selected company membership); none for anyone else.
 */
export function closedCategories(user: EntryUser | null, subsidiaryId: string): readonly Category[] {
  if (!user || !subsidiaryId) return [];
  const closed = new Set<string>((user.closedCategories ?? []).filter((c) => c.subsidiaryId === subsidiaryId).flatMap((c) => c.categories));
  return CATEGORIES.filter((c) => closed.has(c));
}

/** The categories `user` may enter for `subsidiaryId`, in the product's order. */
export function offeredCategories(user: EntryUser | null, subsidiaryId: string): readonly Category[] {
  if (!user || !can(user.role, 'scope.categories')) return CATEGORIES;
  const ticked = new Set<string>(
    (user.access ?? []).filter((grant) => grant.subsidiaryId === subsidiaryId).flatMap((grant) => grant.categories),
  );
  return CATEGORIES.filter((category) => ticked.has(category));
}

/**
 * What Data Entry shows for this user, company and requested category (the
 * category a link named, null for none). No company chosen yet decides
 * nothing: the form waits for one as before.
 */
export function categoryGate(
  user: EntryUser | null,
  subsidiaryId: string,
  requested: Category | null,
  /** The category the form holds: a closed one shows the notice in its place. */
  current: Category | null = null,
  categories: readonly Category[] = offeredCategories(user, subsidiaryId),
): CategoryGate {
  if (!subsidiaryId) return { kind: 'open', categories };
  const shown = requested ?? current;
  if (shown !== null && closedCategories(user, subsidiaryId).includes(shown) && (requested === null || offeredCategories(user, subsidiaryId).includes(shown))) {
    return { kind: 'closed', category: shown, categories };
  }
  if (categories.length === 0) return { kind: 'none' };
  if (requested !== null && !categories.includes(requested)) return { kind: 'not_granted', category: requested, categories };
  return { kind: 'open', categories };
}

/**
 * The category the form moves to when the one it holds is not offered — the
 * first one offered — or null to keep it (it is offered, or the page shows
 * the not-assigned message instead of the form).
 */
export function fallbackCategory(gate: CategoryGate, current: Category, closed: readonly Category[] = []): Category | null {
  if (gate.kind !== 'open' || gate.categories.length === 0 || gate.categories.includes(current)) return null;
  // One the user enters, before one a central reporter enters.
  return gate.categories.find((c) => !closed.includes(c)) ?? gate.categories[0];
}

export type CategoryGateKey = 'categoryGate.none' | 'categoryGate.notGranted' | 'categoryGate.closed';

/**
 * The not-assigned message, naming the company and, for a link, the category
 * (already in the user's language); null while the form is shown.
 */
export function categoryGateMessage(
  gate: CategoryGate,
  names: { company: string; category: (value: Category) => string },
  { t }: Pick<ViewCopy<CategoryGateKey>, 't'>,
): string | null {
  if (gate.kind === 'none') return t('categoryGate.none', { company: names.company });
  if (gate.kind === 'not_granted') {
    return t('categoryGate.notGranted', { company: names.company, category: names.category(gate.category) });
  }
  if (gate.kind === 'closed') return t('categoryGate.closed');
  return null;
}

/**
 * The companies Data Entry offers (inc26-group-tree): the user's nodes that can
 * hold records — never an associate (outside Scope 1 and 2) or a sector group
 * (a label). The API refuses a record for either with
 * `entity_closed_to_data_entry`; the picker does not offer them.
 */
export function entryCompanies<S extends { nodeType: NodeType; control: ControlKind }>(subsidiaries: readonly S[]): S[] {
  return subsidiaries.filter((s) => holdsRecords(s));
}

/** Whether the session works under the central reporter membership ("Merkezi raportör"; phase3 design D3). */
export function isCentralReporterSession(user: Pick<AuthUser, 'selectedMembership'> | null | undefined): boolean {
  return user?.selectedMembership === CENTRAL_REPORTER_MEMBERSHIP;
}

/**
 * The central reporter membership's Data Entry (spec `central-reporting` "A
 * central reporter works from a separate tile"): one box per category of the
 * grant, in the product's order, each with Manual entry, and Mobile
 * Combustion with Bulk upload as well. Empty under any other membership.
 *
 * With a company selected (phase3-round2 PR2, task 4.1; design Decision 5)
 * the boxes are that company's granted categories alone: the categories (and
 * the locations, which are the company's) follow the selected owning company,
 * and Bulk upload is offered only where it grants Mobile Combustion.
 */
export interface GrantEntryBox {
  category: Category;
  bulk: boolean;
}

export function grantEntryBoxes(
  user: (Pick<AuthUser, 'access' | 'selectedMembership'>) | null | undefined,
  subsidiaryId?: string,
): GrantEntryBox[] {
  if (!user || !isCentralReporterSession(user)) return [];
  const rows = (user.access ?? []).filter((row) => !subsidiaryId || row.subsidiaryId === subsidiaryId);
  const grant = centralReporterGrantOf(rows);
  if (!grant) return [];
  const held = new Set(grant.categories);
  return CATEGORIES.filter((c) => held.has(c)).map((category) => ({ category, bulk: opensBulkUpload(category) }));
}

/**
 * A write under the central reporter membership refused because the grant
 * changed while the form was open (task 4.1, spec "Changed grant"): the pair
 * was withdrawn (`category_not_granted`), the company left the grant or the
 * grant ended (`subsidiary_not_found`), or the company's own users hold the
 * category now (`category_entered_by_central_reporter`). The refusal is shown
 * in the reader's language and the grant is read again (`GET /me`).
 */
const GRANT_CHANGED_CODES: ReadonlySet<string> = new Set([
  'category_not_granted',
  'subsidiary_not_found',
  'category_entered_by_central_reporter',
]);

export function refusalRefreshesGrant(
  user: Pick<AuthUser, 'selectedMembership'> | null | undefined,
  error: unknown,
): boolean {
  if (!isCentralReporterSession(user)) return false;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && GRANT_CHANGED_CODES.has(code);
}

/**
 * The company the form moves to after the grant was read again: the selected
 * one while the grant still names it, else the first company the grant names
 * now, else none.
 */
export function companyAfterGrantChange<S extends { id: string }>(selectable: readonly S[], current: string): string {
  if (selectable.some((c) => c.id === current)) return current;
  return selectable[0]?.id ?? '';
}

/**
 * The companies Data Entry offers under the central reporter membership: the
 * grant's companies alone (the API answers no other; this keeps the picker to
 * them even if it did). Any other membership: the list as given.
 */
export function grantCompaniesInView<S extends { id: string }>(
  companies: readonly S[],
  user: Pick<AuthUser, 'access' | 'selectedMembership'> | null | undefined,
  category?: string,
): S[] {
  if (!user || !isCentralReporterSession(user)) return [...companies];
  const grant = new Set((user.access ?? []).filter(row =>
    row.kind === 'central_reporter' && (category === undefined || row.categories.some(c => c === category)),
  ).map(row => row.subsidiaryId));
  return companies.filter((c) => grant.has(c.id));
}
