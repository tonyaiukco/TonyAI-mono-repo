import { parseNaceCode } from '@/lib/subsidiaries-view';
import { can, type SubsidiaryDTO, type UpdateSubsidiaryInput, type AuthUser, type ConsolidationApproach, type ControlKind, type NodeType } from '@/lib/types';

/**
 * The masterkey's setup wizard (inc26-central-reporter-onboarding, INC-2.6
 * Rev.3 §7.1; design D9, D10), out of the screens so it is tested
 * (`onboarding-view.spec.ts`). Every step is a view over endpoints that
 * already exist; nothing here writes. Keys are in the `onboarding` namespace.
 */

/** The eight steps, one per screen, in the order of Bug Report v5 item 07
 *  (Phase 3): organisation, sector groups, companies and locations, inventory
 *  boundaries, consolidation approach, roles and users, central reporter, finish. */
export const ONBOARDING_STEPS = [
  'organisation',
  'sectorGroups',
  'companies',
  'boundaries',
  'approach',
  'users',
  'centralReporter',
  'finish',
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** The route the wizard lives on; it mounts no sidebar. */
export const ONBOARDING_PATH = '/onboarding';

/**
 * Where the gate sends a signed-in account (D9): a masterkey of an unfinished
 * organisation to the wizard from any other protected path; anyone else —
 * a masterkey whose organisation is finished included — away from the wizard
 * to the dashboard (spec "Only a masterkey is given the wizard"); null to
 * stay. `justFinished`: this tab's Finish, which leads to the company tree
 * instead (§7.1 step 8) — a later visit to the wizard's address does not.
 */
export function onboardingRedirect(
  user: Pick<AuthUser, 'role' | 'onboardingPending'> | null,
  pathname: string,
  justFinished = false,
): string | null {
  if (!user) return null;
  const onWizard = isWizardPath(pathname);
  const held = can(user.role, 'onboarding.run') && user.onboardingPending === true;
  if (held && !onWizard) return ONBOARDING_PATH;
  if (!held && onWizard) return justFinished && can(user.role, 'onboarding.run') ? '/subsidiaries' : '/';
  return null;
}

export function isWizardPath(pathname: string): boolean {
  return pathname === ONBOARDING_PATH || pathname.startsWith(`${ONBOARDING_PATH}/`);
}

/** The automatic retries a run of failed account reads may take. */
export const GATE_AUTO_RETRIES = 3;

/**
 * The gate's automatic retry of a failed account read (owner review of WP8,
 * P2): on an Auth event while the read is failed — any but a sign-out, the
 * `INITIAL_SESSION` its one subscription is handed included, since a sign-in
 * that settled before the gate mounted leaves only that event — and at most
 * `GATE_AUTO_RETRIES` times in a run of failures. No event, no retry: a
 * failure that persists stays on screen, and only "Try again" reads again.
 */
export function retriesOnAuthEvent(event: string, retriesSoFar: number): boolean {
  return event !== 'SIGNED_OUT' && retriesSoFar < GATE_AUTO_RETRIES;
}

/**
 * The steps passed so far decide which can be shown: a step only after every
 * step before it is passed (§7.1, "one step per screen"); a return always
 * starts at step 1 (C8). Only step 1 has a condition — a holding with a
 * trading name — every other step is passed by moving on (C5: no minimum).
 */
export function maySeeStep(step: OnboardingStep, passed: ReadonlySet<OnboardingStep>): boolean {
  const index = ONBOARDING_STEPS.indexOf(step);
  return ONBOARDING_STEPS.slice(0, index).every((s) => passed.has(s));
}

export function nextStep(step: OnboardingStep): OnboardingStep | null {
  const index = ONBOARDING_STEPS.indexOf(step);
  return index >= 0 && index < ONBOARDING_STEPS.length - 1 ? ONBOARDING_STEPS[index + 1]! : null;
}

export function previousStep(step: OnboardingStep): OnboardingStep | null {
  const index = ONBOARDING_STEPS.indexOf(step);
  return index > 0 ? ONBOARDING_STEPS[index - 1]! : null;
}

/** A node as the wizard reads it from `GET /subsidiaries`. */
export interface WizardNode {
  id: string;
  parentId: string | null;
  nodeType: NodeType;
  control: ControlKind;
  legalName: string;
  tradingName: string | null;
}

/** The organisation's root — its one holding — or null when it has none (C11). */
export function rootOf<N extends Pick<WizardNode, 'parentId' | 'nodeType'>>(nodes: readonly N[]): N | null {
  return nodes.find((n) => n.parentId === null && n.nodeType === 'holding') ?? nodes.find((n) => n.parentId === null) ?? null;
}

type RootFields = Partial<Pick<SubsidiaryDTO, 'businessArea'>> & Pick<SubsidiaryDTO, 'legalName' | 'tradingName' | 'sector' | 'geographyCode' | 'naceCode'>;
export type RootRefusal = 'legalNameMissing' | 'tradingNameMissing' | 'sectorMissing' | 'geographyMissing' | 'naceInvalid';

export function organisationAction(
  root: (RootFields & { id: string }) | null,
  form: { businessArea?: string; legalName: string; tradingName: string; sector: string; geographyCode: string; naceCode: string },
  geographies: readonly string[],
) {
  const legalName = form.legalName.trim();
  const tradingName = form.tradingName.trim();
  const sector = form.sector.trim();
  const geographyCode = form.geographyCode;
  const naceCode = parseNaceCode(form.naceCode);
  if (legalName.length < 2) return { kind: 'invalid', missing: 'legalNameMissing' } as const;
  if (!tradingName) return { kind: 'invalid', missing: 'tradingNameMissing' } as const;
  if (!sector) return { kind: 'invalid', missing: 'sectorMissing' } as const;
  if (!geographyCode || !geographies.includes(geographyCode)) return { kind: 'invalid', missing: 'geographyMissing' } as const;
  if (naceCode === 'invalid') return { kind: 'invalid', missing: 'naceInvalid' } as const;
  if (!root) return { kind: 'create', fields: { legalName, tradingName, sector, geographyCode, naceCode, ...(form.businessArea?.trim() ? { businessArea: form.businessArea.trim() } : {}) } } as const;
  const changes: UpdateSubsidiaryInput = {};
  if (form.legalName !== root.legalName && legalName !== root.legalName) changes.legalName = legalName;
  if (form.tradingName !== root.tradingName && tradingName !== root.tradingName) changes.tradingName = tradingName;
  if (form.sector !== root.sector && sector !== root.sector) changes.sector = sector;
  if (form.businessArea !== undefined && form.businessArea.trim() !== (root.businessArea ?? '')) changes.businessArea = form.businessArea.trim() || null;
  if (root.geographyCode !== geographyCode) changes.geographyCode = geographyCode;
  if (form.naceCode !== (root.naceCode ?? '') && naceCode !== root.naceCode) changes.naceCode = naceCode;
  return Object.keys(changes).length === 0 ? { kind: 'none' } as const : { kind: 'update', id: root.id, changes } as const;
}

/**
 * The answer to "Do you have affiliated companies?" (design D4): never stored.
 * Yes whenever a company other than the root exists — and No is then not
 * offered; otherwise null, asked again on return (the answer creates nothing).
 */
export function derivedAffiliated(nodes: readonly Pick<WizardNode, 'nodeType'>[]): 'yes' | null {
  return companiesOf(nodes).length > 0 ? 'yes' : null;
}

/** Step 2: the stored approach, written only when the choice differs (C8). */
export function approachWrite(stored: ConsolidationApproach, chosen: ConsolidationApproach): ConsolidationApproach | null {
  return stored === chosen ? null : chosen;
}

/** Step 3's suggestions: the ten names of §7.1, as catalogue keys. */
export const SECTOR_GROUP_SUGGESTIONS = [
  'naturalGas',
  'banking',
  'mining',
  'retail',
  'refinery',
  'finance',
  'food',
  'automotive',
  'construction',
  'renewables',
] as const;
export type SectorGroupSuggestion = (typeof SECTOR_GROUP_SUGGESTIONS)[number];

/** The suggestions not yet used as a sector group's name (compared without case). */
export function unusedSuggestions(
  nodes: readonly Pick<WizardNode, 'nodeType' | 'legalName'>[],
  label: (key: SectorGroupSuggestion) => string,
  locale: string,
): SectorGroupSuggestion[] {
  const taken = new Set(nodes.filter((n) => n.nodeType === 'sector_group').map((n) => n.legalName.toLocaleLowerCase(locale)));
  return SECTOR_GROUP_SUGGESTIONS.filter((key) => !taken.has(label(key).toLocaleLowerCase(locale)));
}

/** Step 3's and 4's lists, read from the API: the sector groups, and the companies. */
export function sectorGroupsOf<N extends Pick<WizardNode, 'nodeType'>>(nodes: readonly N[]): N[] {
  return nodes.filter((n) => n.nodeType === 'sector_group');
}
export function companiesOf<N extends Pick<WizardNode, 'nodeType'>>(nodes: readonly N[]): N[] {
  return nodes.filter((n) => n.nodeType === 'company' || n.nodeType === 'child_company' || n.nodeType === 'sub_holding');
}
