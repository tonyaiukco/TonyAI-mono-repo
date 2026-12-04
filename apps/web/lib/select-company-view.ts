import { can, type AuthUser, type MembershipDTO, type UserRole } from '@/lib/types';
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

export type MembershipAccount = Pick<AuthUser, 'memberships' | 'selectedMembership'>;

/**
 * Where the gate sends a signed-in account after the wizard's check (D4):
 * several memberships and none selected — the picker, from any address, a
 * direct link included; one membership or none — never the picker (away from
 * it, to the dashboard). Null to stay. The wizard's own path is left to the
 * wizard's rule, which runs first.
 */
export function companySelectionRedirect(user: MembershipAccount | null, pathname: string): string | null {
  if (!user || isWizardPath(pathname)) return null;
  const several = user.memberships.length > 1;
  if (isSelectCompanyPath(pathname)) return several ? null : '/';
  return several && !user.selectedMembership ? SELECT_COMPANY_PATH : null;
}

export function setupOrCompanyRedirect(
  user: (MembershipAccount & Pick<AuthUser, 'role' | 'onboardingPending'>) | null,
  pathname: string,
  justFinished: boolean,
): string | null {
  const wizardTarget = onboardingRedirect(user, pathname, justFinished);
  if (wizardTarget === '/subsidiaries' && companySelectionRedirect(user, wizardTarget)) {
    return `${SELECT_COMPANY_PATH}?after=onboarding`;
  }
  return wizardTarget ?? companySelectionRedirect(user, pathname);
}

export function afterCompanySelection(after: string | null): string {
  return after === 'onboarding' ? '/subsidiaries' : '/';
}

/**
 * The membership selected for the person without asking: their only one, when
 * the tab does not hold it yet (spec "A person with one membership goes
 * straight to its dashboard"). Null when there is nothing to store.
 */
export function automaticMembership(user: MembershipAccount | null, storedKey: string | null): string | null {
  if (!user || user.memberships.length !== 1) return null;
  const only = user.memberships[0]!.key;
  return storedKey === only ? null : only;
}

/** The selected membership, as `/me` answered it; null when none is. */
export function selectedMembershipOf(user: MembershipAccount | null | undefined): MembershipDTO | null {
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
export function viewedCompanyId(user: MembershipAccount | null | undefined): string | null {
  const selected = selectedMembershipOf(user);
  if (!selected || selected.kind !== 'company' || selected.root) return null;
  return selected.subsidiaryId;
}

/** A company list collapsed to the viewed company (`viewedCompanyId`). */
export function companiesInView<S extends { id: string }>(companies: readonly S[], viewedId: string | null): S[] {
  return viewedId ? companies.filter((c) => c.id === viewedId) : [...companies];
}

/** "Şirket değiştir" in the top menu: offered to a person with more than one membership only. */
export function maySwitchCompany(user: MembershipAccount | null | undefined): boolean {
  return (user?.memberships.length ?? 0) > 1;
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
  user: MembershipAccount & Pick<AuthUser, 'accessibleSubsidiaryIds' | 'role'>,
  createdId: string,
): boolean {
  if (!can(user.role, 'scope.granted')) return false;
  const selected = selectedMembershipOf(user);
  return selected?.kind === 'company' && selected.subsidiaryId !== createdId && !user.accessibleSubsidiaryIds.includes(createdId);
}
