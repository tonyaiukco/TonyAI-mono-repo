import {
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

type MembershipSelection = Pick<AuthUser, 'memberships' | 'selectedMembership'> & Partial<Pick<AuthUser, 'accessibleSubsidiaryIds'>>;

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

/** Signed-in users can visit the picker to manage their personal list. */
export function companySelectionRedirect(user: MembershipAccount | null, pathname: string, _storedKey?: string | null, dropped = false): string | null {
  if (!user || isWizardPath(pathname)) return null;
  // The company worked in left the person's access: they choose the next one,
  // whatever `/me` selected by default.
  if (dropped) return isSelectCompanyPath(pathname) ? null : SELECT_COMPANY_PATH;
  // An explicitly selected archived organisation is readable but absent from the selector.
  if (user.selectedOrganisationId && user.organisations && !user.organisations.some(org => org.organisationId === user.selectedOrganisationId)) return null;
  // Retired companies lose their picker tiles but remain readable through /me.
  if (user.organisations !== undefined && user.memberships.length === 0 && user.accessibleSubsidiaryIds.length === 0) {
    return isSelectCompanyPath(pathname) ? null : SELECT_COMPANY_PATH;
  }
  if (isSelectCompanyPath(pathname)) return null;
  const organisations = user.organisations;
  if (organisations !== undefined && organisations.length === 0) return SELECT_COMPANY_PATH;
  if ((organisations?.length ?? 0) > 1 && !user.selectedOrganisationId) return SELECT_COMPANY_PATH;
  if (user.memberships.length > 1 && !user.selectedMembership) return SELECT_COMPANY_PATH;
  return null;
}

export function setupOrCompanyRedirect(
  user: (MembershipAccount & Pick<AuthUser, 'role' | 'onboardingPending'>) | null,
  pathname: string,
  justFinished: boolean,
  storedKey?: string | null,
  dropped = false,
): string | null {
  const wizardTarget = onboardingRedirect(user, pathname, justFinished);
  if (wizardTarget === '/subsidiaries' && companySelectionRedirect(user, wizardTarget, storedKey, dropped)) {
    return `${SELECT_COMPANY_PATH}?after=onboarding`;
  }
  return wizardTarget ?? companySelectionRedirect(user, pathname, storedKey, dropped);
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
 * The person's only stored membership, or null with none or several. A super
 * admin's inherited companies (an authority root above the company) are tiles
 * to choose from, never a second membership (LP4-10, change 01); an API from
 * before they were listed names no root.
 */
function onlyAssignedMembership(user: MembershipAccount): MembershipDTO | null {
  const assigned = user.memberships.filter((m) => !m.authorityRootId || m.authorityRootId === m.subsidiaryId);
  return assigned.length === 1 ? assigned[0]! : null;
}

/**
 * Select the sole stored membership in this tab while keeping the personal
 * selector available. A company the person chose stays: an inherited tile, or
 * a retired company, which has no tile and is still answered as selected.
 * Nothing is selected for them once their company was dropped.
 */
export function automaticMembership(user: MembershipAccount | null, storedKey: string | null, _pathname?: string, dropped = false): string | null {
  if (!user || dropped || user.memberships.some((m) => m.key === storedKey)) return null;
  if (storedKey !== null && user.selectedMembership === storedKey) return null;
  return onlyAssignedMembership(user)?.key ?? null;
}

/**
 * Whether `/me` answered without the membership asked for: the company left
 * the person's access since its tile was read. The picker then says so and
 * stays open — the answer's own selection is a default, not their choice.
 */
export function selectionDropped(requestedKey: string | null, me: Pick<AuthUser, 'selectedMembership'>): boolean {
  return requestedKey !== null && me.selectedMembership !== requestedKey;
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
  if (selected.role === 'super_admin' && user?.accessibleSubsidiaryIds?.length !== 1) return null;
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
  return user.memberships.length > 0 || organisationsOf(user).length > 0;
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
  if (!organisations.length || (organisations.length === 1 && organisations[0]!.organisationId === user.selectedOrganisationId)) return null;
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
  if (organisations.some(org => org.organisationId !== user.selectedOrganisationId)) return false;
  if (user.organisations !== undefined && organisations.length === 0) return true;
  return user.memberships.length === 0 && user.accessibleSubsidiaryIds.length === 0 && organisations.length <= 1;
}

/**
 * What choosing another organisation does next: its only stored membership is
 * selected and opened (unless the person may create an organisation there,
 * who then sees its tile and "Add company"); otherwise the picker shows its
 * tiles. `null`: stay on the picker.
 */
export function membershipAfterOrganisation(user: MembershipAccount): MembershipDTO | null {
  return onlyAssignedMembership(user);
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
