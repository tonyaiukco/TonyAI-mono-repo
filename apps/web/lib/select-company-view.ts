import {
  can,
  GEOGRAPHY_CODES,
  SUBSIDIARY_TEXT_MAX_LENGTH,
  type AuthUser,
  type CreateOrganisationRequest,
  type MembershipDTO,
  type OrganisationContextDTO,
  type UserRole,
} from '@/lib/types';
import type { ViewCopy } from '@/lib/i18n/view-translator';
import { companyInitials } from './company-logo-view';
import { isWizardPath, onboardingRedirect } from './onboarding-view';

/**
 * The company picker and the company a session works in (phase3 design D3,
 * D4; spec `company-selection`), out of the screens so it is tested
 * (`select-company-view.spec.ts`). Keys are in the `companySelection`
 * namespace. The API enforces the boundary for company roles; this decides
 * what the screens offer and where the gate sends a person.
 */

/** The picker's route: in front of every protected screen, behind the wizard. */
export const SELECT_COMPANY_PATH = '/select-company';

export function isSelectCompanyPath(pathname: string): boolean {
  return pathname === SELECT_COMPANY_PATH || pathname.startsWith(`${SELECT_COMPANY_PATH}/`);
}

type MembershipSelection = Pick<AuthUser, 'memberships' | 'selectedMembership'>;

/**
 * The account as the picker reads it. phase3-round2 (task 3.1): the
 * organisations the person may select and the one `/me` was read in, and the
 * role there; all optional, so an answer from before Round 2 reads as one
 * organisation.
 */
export type MembershipAccount = MembershipSelection & Pick<AuthUser, 'accessibleSubsidiaryIds'> &
  Partial<Pick<AuthUser, 'organisations' | 'selectedOrganisationId' | 'role'>>;

/** The organisations `/me` lists; empty for an answer from before Round 2. */
export function organisationsOf(user: MembershipAccount | null | undefined): OrganisationContextDTO[] {
  return user?.organisations ?? [];
}

/**
 * Whether the person may open an independent organisation ("Add company",
 * `organisation.create`): a masterkey in the selected organisation. The API
 * refuses everyone else; this only decides what is offered.
 */
export function mayCreateOrganisation(user: MembershipAccount | null | undefined): boolean {
  return !!user?.role && can(user.role, 'organisation.create');
}

/**
 * Whether the picker has anything to offer the person: several memberships,
 * several organisations, "Add company" (a masterkey), or — once `/me` lists
 * organisations — none at all (it then says to ask an administrator).
 */
function pickerOffered(user: MembershipAccount): boolean {
  const organisations = user.organisations;
  return (
    user.memberships.length > 1 ||
    (organisations?.length ?? 0) > 1 ||
    mayCreateOrganisation(user) ||
    (organisations !== undefined && organisations.length === 0)
  );
}

/**
 * Where the gate sends a signed-in account after the wizard's check (D4;
 * phase3-round2 task 3.1). The picker, from any address (a direct link
 * included) and before any tenant data, when:
 *  - several organisations and none selected;
 *  - several memberships in the selected one and none selected;
 *  - a sole membership of a masterkey who can create an organisation and has
 *    chosen nothing in this tab yet (`storedKey === null`; spec "A person with
 *    one membership goes straight to its dashboard" — unless they can create);
 *  - no organisation at all (the picker's empty state).
 * Otherwise never: a sole ordinary membership goes straight through, and the
 * picker's own address leads to the dashboard. Null to stay. The wizard's own
 * path is left to the wizard's rule, which runs first. `storedKey`: the tab's
 * selected key — `undefined` when the caller does not know it.
 */
export function companySelectionRedirect(user: MembershipAccount | null, pathname: string, storedKey?: string | null): string | null {
  if (!user || isWizardPath(pathname)) return null;
  // Retired companies lose their picker tiles but remain readable through /me.
  if (user.organisations !== undefined && user.memberships.length === 0 && user.accessibleSubsidiaryIds.length === 0) {
    return isSelectCompanyPath(pathname) ? null : SELECT_COMPANY_PATH;
  }
  if (isSelectCompanyPath(pathname)) return pickerOffered(user) ? null : '/';
  const organisations = user.organisations;
  if (organisations !== undefined && organisations.length === 0) return SELECT_COMPANY_PATH;
  if ((organisations?.length ?? 0) > 1 && !user.selectedOrganisationId) return SELECT_COMPANY_PATH;
  if (user.memberships.length > 1 && !user.selectedMembership) return SELECT_COMPANY_PATH;
  if (user.memberships.length === 1 && mayCreateOrganisation(user) && storedKey === null) return SELECT_COMPANY_PATH;
  return null;
}

export function setupOrCompanyRedirect(
  user: (MembershipAccount & Pick<AuthUser, 'role' | 'onboardingPending'>) | null,
  pathname: string,
  justFinished: boolean,
  storedKey?: string | null,
): string | null {
  const wizardTarget = onboardingRedirect(user, pathname, justFinished);
  if (wizardTarget === '/subsidiaries' && companySelectionRedirect(user, wizardTarget, storedKey)) {
    return `${SELECT_COMPANY_PATH}?after=onboarding`;
  }
  return wizardTarget ?? companySelectionRedirect(user, pathname, storedKey);
}

/** Where a chosen tile leads (spec "A person with several memberships chooses one"). */
export type TileDestination = '/' | '/subsidiaries' | '/data-entry';

/**
 * The screen a choice opens: the setup's company tree after the wizard; the
 * central reporter's entry workspace; Companies (the tree) for a company
 * chosen with an administrative or auditor role; the dashboard for a
 * standard user's company.
 */
export function tileDestination(tile: Pick<MembershipDTO, 'kind' | 'role'> | null, after: string | null): TileDestination {
  if (after === 'onboarding') return '/subsidiaries';
  if (!tile) return '/';
  if (tile.kind === 'central_reporter') return '/data-entry';
  return tile.role === 'standard_user' ? '/' : '/subsidiaries';
}

/** Kept for the wizard's Finish (`?after=onboarding`), which opens the tree. */
export function afterCompanySelection(after: string | null): string {
  return after === 'onboarding' ? '/subsidiaries' : '/';
}

/**
 * The membership selected for the person without asking: their only one, when
 * the tab does not hold it yet (spec "A person with one membership goes
 * straight to its dashboard"). Null when there is nothing to store. A
 * masterkey who can create an organisation chooses on the picker instead —
 * except on the setup wizard (`pathname`), which works in the only company.
 */
export function automaticMembership(user: MembershipAccount | null, storedKey: string | null, pathname?: string): string | null {
  if (!user || user.memberships.length !== 1) return null;
  if (mayCreateOrganisation(user) && pathname !== undefined && !isWizardPath(pathname)) return null;
  const only = user.memberships[0]!.key;
  return storedKey === only ? null : only;
}

/** The selected membership, as `/me` answered it; null when none is. */
export function selectedMembershipOf(user: MembershipSelection | null | undefined): MembershipDTO | null {
  if (!user?.selectedMembership) return null;
  return user.memberships.find((m) => m.key === user.selectedMembership) ?? null;
}

/**
 * The one company the company screens (dashboard, data entry, review) offer,
 * or null to keep today's list (D4): the selected company, unless it is the
 * organisation's root (a masterkey or an auditor then sees the whole
 * organisation) or the central reporter membership (its scope is the grant's
 * companies, which the API already lists).
 */
export function viewedCompanyId(user: MembershipSelection | null | undefined): string | null {
  const selected = selectedMembershipOf(user);
  if (!selected || selected.kind !== 'company' || selected.root) return null;
  return selected.subsidiaryId;
}

/** A company list collapsed to the viewed company (`viewedCompanyId`). */
export function companiesInView<S extends { id: string }>(companies: readonly S[], viewedId: string | null): S[] {
  return viewedId ? companies.filter((c) => c.id === viewedId) : [...companies];
}

/**
 * "Şirket değiştir" in the top menu: offered whenever the picker offers a
 * choice — more than one membership or organisation, or "Add company" for a
 * masterkey (phase3-round2 task 3.1: Companies and Switch company share it).
 */
export function maySwitchCompany(user: MembershipAccount | null | undefined): boolean {
  if (!user) return false;
  return user.memberships.length > 1 || organisationsOf(user).length > 1 || mayCreateOrganisation(user);
}

export type SelectCompanyKey = 'centralReporter' | 'wholeOrganisation';

export interface MembershipTile {
  key: string;
  kind: MembershipDTO['kind'];
  subsidiaryId: string | null;
  /** The short name, or "Merkezi raportör" for the central reporter membership. */
  name: string;
  /** What stands in for a missing (or unreadable) logo: the initial of the
   *  short name; null for the central reporter tile, which shows an icon. */
  initials: string | null;
  hasLogo: boolean;
  /** The role held under it, by its label. */
  role: string;
  /** The role itself, which decides where the tile leads (`tileDestination`). */
  roleKey: UserRole;
  /** The root company of an organisation-wide role: "the whole organisation". */
  note: string | null;
  /** The membership the session works under now. */
  current: boolean;
}

/** One tile per membership, in the order `/me` lists them (the root first). */
export function membershipTiles(
  user: MembershipAccount,
  roleLabel: (role: UserRole) => string,
  { t }: Pick<ViewCopy<SelectCompanyKey>, 't'>,
): MembershipTile[] {
  return user.memberships.map((m) => {
    const reporter = m.kind === 'central_reporter';
    const name = reporter ? t('centralReporter') : (m.shortName?.trim() || '—');
    return {
      key: m.key,
      kind: m.kind,
      subsidiaryId: m.subsidiaryId,
      name,
      initials: reporter ? null : companyInitials(m.shortName, name),
      hasLogo: !reporter && m.hasLogo,
      role: roleLabel(m.role),
      roleKey: m.role,
      note: m.root ? t('wholeOrganisation') : null,
      current: m.key === user.selectedMembership,
    };
  });
}

/**
 * Whether a company the caller just created is a membership of its own the
 * session must switch to (phase3 design D3): a super_admin working in one
 * company creates a child under it and is granted the child alone, so the
 * child is outside the selected company's scope. An organisation-wide reader
 * (masterkey, auditor) keeps its selection — the whole organisation is its scope.
 */
export function childNeedsOwnMembership(
  user: MembershipAccount & Pick<AuthUser, 'role'>,
  createdId: string,
): boolean {
  if (!can(user.role, 'scope.granted')) return false;
  const selected = selectedMembershipOf(user);
  return selected?.kind === 'company' && selected.subsidiaryId !== createdId && !user.accessibleSubsidiaryIds.includes(createdId);
}

/**
 * One organisation on the picker (phase3-round2 task 3.1). The selected one
 * holds its membership tiles; another is one tile that selects it, after
 * which its own companies are read (`/me` lists the memberships of the
 * organisation it was read in only).
 */
export interface OrganisationGroup {
  organisationId: string;
  /** Its short name: the trading name, else the legal name. */
  name: string;
  initials: string;
  /** The person's role there, by its label. */
  role: string;
  current: boolean;
  /** The selected organisation's tiles; null for another organisation. */
  tiles: MembershipTile[] | null;
}

/**
 * The picker's groups, in `/me`'s order. Null with at most one organisation:
 * the picker then shows its tiles alone, as before Round 2.
 */
export function organisationGroups(
  user: MembershipAccount,
  roleLabel: (role: UserRole) => string,
  copy: Pick<ViewCopy<SelectCompanyKey>, 't'>,
): OrganisationGroup[] | null {
  const organisations = organisationsOf(user);
  if (organisations.length <= 1) return null;
  const selectedId = user.selectedOrganisationId ?? null;
  return organisations.map((o) => {
    const name = o.tradingName?.trim() || o.legalName.trim() || '—';
    const current = o.organisationId === selectedId;
    return {
      organisationId: o.organisationId,
      name,
      initials: companyInitials(o.tradingName, o.legalName),
      role: roleLabel(o.role),
      current,
      tiles: current ? membershipTiles(user, roleLabel, copy) : null,
    };
  });
}

/**
 * The picker's empty state: the person holds no company to work in — no
 * organisation, or none of the selected one's memberships — and cannot
 * create one. They are told to ask an administrator for access.
 */
export function pickerIsEmpty(user: MembershipAccount): boolean {
  const organisations = organisationsOf(user);
  if (organisations.length > 1 && !user.selectedOrganisationId) return false;
  if (user.organisations !== undefined && organisations.length === 0) return true;
  return user.memberships.length === 0 && user.accessibleSubsidiaryIds.length === 0 && !mayCreateOrganisation(user) && organisations.length <= 1;
}

/**
 * What choosing another organisation does next: its only membership is
 * selected and opened (unless the person may create an organisation there,
 * who then sees its tile and "Add company"); otherwise the picker shows its
 * tiles. `null`: stay on the picker.
 */
export function membershipAfterOrganisation(user: MembershipAccount): MembershipDTO | null {
  if (user.memberships.length !== 1 || mayCreateOrganisation(user)) return null;
  return user.memberships[0]!;
}

/**
 * Whether leaving the picker for `nextOrganisationId` crosses organisations:
 * the screen is then opened with a full navigation, so nothing read in the
 * previous organisation — page state, a request still in flight — survives.
 */
export function crossesOrganisation(previousOrganisationId: string | null | undefined, nextOrganisationId: string | null | undefined): boolean {
  return (previousOrganisationId ?? null) !== (nextOrganisationId ?? null);
}

/** "Add company": the new organisation's form (phase3-round2 task 3.2). */
export interface OrganisationForm {
  legalName: string;
  tradingName: string;
  /** ISO 3166-1 alpha-2, as typed. */
  country: string;
  /** '' until one is chosen. */
  geographyCode: string;
}

export const EMPTY_ORGANISATION_FORM: OrganisationForm = { legalName: '', tradingName: '', country: '', geographyCode: '' };

/** The form's refusals, under `companySelection.addCompany`. */
export type OrganisationFormRefusal = 'legalNameMissing' | 'nameTooLong' | 'countryInvalid' | 'geographyMissing';

/**
 * What "Add company" sends, as the API validates it: a legal name of at least
 * two characters, an optional trading name, a two-letter country (upper-cased)
 * and one of the geographies. `requestId` is the form's own, chosen once, so a
 * retry answers the same organisation.
 */
export function organisationCreateBody(
  form: OrganisationForm,
  requestId: string,
): { refusal: OrganisationFormRefusal; body?: never } | { refusal?: never; body: CreateOrganisationRequest } {
  const legalName = form.legalName.trim();
  const tradingName = form.tradingName.trim();
  const country = form.country.trim().toUpperCase();
  if (legalName.length < 2) return { refusal: 'legalNameMissing' };
  if (legalName.length > SUBSIDIARY_TEXT_MAX_LENGTH || tradingName.length > SUBSIDIARY_TEXT_MAX_LENGTH) return { refusal: 'nameTooLong' };
  if (!/^[A-Z]{2}$/.test(country)) return { refusal: 'countryInvalid' };
  if (!(GEOGRAPHY_CODES as readonly string[]).includes(form.geographyCode)) return { refusal: 'geographyMissing' };
  return { body: { legalName, tradingName: tradingName || null, country, geographyCode: form.geographyCode, requestId } };
}
