import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/messages';
import type { UserAccessRowDTO, UserSummaryDTO } from '@/lib/types';
import { assignedReporters, grantPeople } from './central-reporter-assignment-view';
import {
  GATE_AUTO_RETRIES,
  retriesOnAuthEvent,
  ONBOARDING_STEPS,
  approachWrite,
  organisationAction,
  rootOf,
  derivedAffiliated,
  maySeeStep,
  nextStep,
  onboardingRedirect,
  previousStep,
  unusedSuggestions,
  type OnboardingStep,
  type WizardNode,
} from './onboarding-view';

/** The setup wizard's decisions (inc26-central-reporter-onboarding, tasks 8.3–8.7). */

const node = (id: string, nodeType: WizardNode['nodeType'], over: Partial<WizardNode> = {}): WizardNode => ({
  id, parentId: nodeType === 'holding' ? null : 'root', nodeType, control: 'controlled', legalName: id, tradingName: null, ...over,
});

describe('the gate (D9)', () => {
  it('holds a masterkey of an unfinished organisation on the wizard from every protected path', () => {
    for (const path of ['/', '/data-entry', '/users', '/subsidiaries/abc']) {
      expect(onboardingRedirect({ role: 'masterkey', onboardingPending: true }, path)).toBe('/onboarding');
    }
    expect(onboardingRedirect({ role: 'masterkey', onboardingPending: true }, '/onboarding')).toBeNull();
  });

  it.each(['super_admin', 'standard_user', 'auditor'] as const)('never holds a %s, and sends it from the wizard to the dashboard', (role) => {
    expect(onboardingRedirect({ role, onboardingPending: false }, '/data-entry')).toBeNull();
    expect(onboardingRedirect({ role, onboardingPending: false }, '/onboarding')).toBe('/');
    // Even a stray true from an API answer holds only a masterkey.
    expect(onboardingRedirect({ role, onboardingPending: true }, '/users')).toBeNull();
  });

  it("a finished masterkey opening the wizard's address later goes to the dashboard, and is held nowhere", () => {
    expect(onboardingRedirect({ role: 'masterkey', onboardingPending: false }, '/onboarding')).toBe('/');
    expect(onboardingRedirect({ role: 'masterkey', onboardingPending: false }, '/users')).toBeNull();
  });

  it("this tab's Finish leads to the company tree; for no other role", () => {
    expect(onboardingRedirect({ role: 'masterkey', onboardingPending: false }, '/onboarding', true)).toBe('/subsidiaries');
    expect(onboardingRedirect({ role: 'super_admin', onboardingPending: false }, '/onboarding', true)).toBe('/');
    expect(onboardingRedirect({ role: 'masterkey', onboardingPending: true }, '/onboarding', true)).toBeNull();
  });

  it('decides nothing before the account is known', () => {
    expect(onboardingRedirect(null, '/users')).toBeNull();
  });
});

describe('the steps, one per screen, in a fixed order (Phase 3, Bug Report v5 item 07)', () => {
  it('runs organisation, sector groups, companies and locations, boundaries, consolidation, users, central reporter, finish', () => {
    expect(ONBOARDING_STEPS).toEqual(['organisation', 'sectorGroups', 'companies', 'boundaries', 'approach', 'users', 'centralReporter', 'finish']);
    expect(nextStep('organisation')).toBe('sectorGroups');
    // Consolidation sits between the boundaries and the users.
    expect(nextStep('boundaries')).toBe('approach');
    expect(nextStep('approach')).toBe('users');
    expect(nextStep('finish')).toBeNull();
    expect(previousStep('organisation')).toBeNull();
  });

  it('shows a step only after every step before it is passed; a return starts at step 1', () => {
    const passed = new Set<OnboardingStep>(['organisation', 'sectorGroups']);
    expect(maySeeStep('companies', passed)).toBe(true);
    expect(maySeeStep('boundaries', passed)).toBe(false);
    expect(maySeeStep('organisation', new Set())).toBe(true);
    expect(maySeeStep('sectorGroups', new Set())).toBe(false);
  });
});

describe('step 1: the organisation (Phase 3, Bug Report v5 item 06)', () => {
  const form = { legalName: 'Holding', tradingName: 'Hold', sector: 'Energy', geographyCode: 'TR', naceCode: '' };
  const root = { ...form, naceCode: null, id: 'root' };

  it.each([
    ['legalName', ' ', 'legalNameMissing'], ['tradingName', '', 'tradingNameMissing'],
    ['sector', '', 'sectorMissing'], ['geographyCode', 'UK', 'geographyMissing'],
    ['naceCode', '!@', 'naceInvalid'],
  ])('refuses invalid %s', (key, value, missing) => {
    expect(organisationAction(null, { ...form, [key]: value }, ['TR'])).toEqual({ kind: 'invalid', missing });
  });

  it('requires coverage and creates a root with optional NACE', () => {
    expect(organisationAction(null, form, []).kind).toBe('invalid');
    expect(organisationAction(null, form, ['TR'])).toEqual({ kind: 'create', fields: { ...form, naceCode: null } });
  });

  it('preserves an unchanged root and patches only edited fields on the same company', () => {
    expect(organisationAction(root, form, ['TR'])).toEqual({ kind: 'none' });
    expect(organisationAction(root, { ...form, tradingName: ' Hold ' }, ['TR'])).toEqual({ kind: 'none' });
    const legacy = { ...root, sector: ' Energy ', legalName: ' Holding ', tradingName: ' Hold ' };
    expect(organisationAction(legacy, { ...legacy, naceCode: '12.34' }, ['TR'])).toEqual({
      kind: 'update', id: root.id, changes: { naceCode: '12.34' },
    });
    expect(organisationAction({ ...root, sector: null, naceCode: '12.34' }, form, ['TR'])).toEqual({
      kind: 'update', id: 'root', changes: { sector: 'Energy', naceCode: null },
    });
  });

  it('updates the geography of the existing root when coverage permits the new value', () => {
    expect(organisationAction(root, { ...form, geographyCode: 'UK' }, ['TR', 'UK'])).toEqual({
      kind: 'update', id: root.id, changes: { geographyCode: 'UK' },
    });
  });

  it('finds the holding after a company in the node list', () => {
    const holding = node('root', 'holding');
    expect(rootOf([node('a', 'company'), holding])).toBe(holding);
  });

  it('names wizard steps three and four in both catalogues', () => {
    expect(MESSAGES.tr.onboarding.steps).toMatchObject({ companies: 'Ana şirketler ve konumlar', boundaries: 'Üst envanter sınırları' });
    expect(MESSAGES.en.onboarding.steps).toMatchObject({ companies: 'Main companies and locations', boundaries: 'Top-level inventory boundaries' });
  });

  it('derives "Do you have affiliated companies?": Yes once a company other than the root exists, else asked again', () => {
    const root = node('root', 'holding');
    expect(derivedAffiliated([root])).toBeNull();
    expect(derivedAffiliated([root, node('g', 'sector_group')])).toBeNull();
    expect(derivedAffiliated([root, node('c', 'company')])).toBe('yes');
  });
});

describe('step 2: the approach (8.5)', () => {
  it('a return after choosing financial control shows it and writes nothing; a changed choice is written', () => {
    expect(approachWrite('financial_control', 'financial_control')).toBeNull();
    expect(approachWrite('operational_control', 'financial_control')).toBe('financial_control');
  });
});

describe('steps 3 to 5: groups, companies, boundaries (8.6, 8.7)', () => {
  const nodes = [
    node('root', 'holding'),
    node('Banking', 'sector_group'),
    node('A', 'company'),
    node('Assoc', 'company', { control: 'associate' }),
  ];

  it("offers the ten suggestions not yet used, in the reader's language", () => {
    const label = (k: string) => ({ banking: 'Banking', mining: 'Mining' } as Record<string, string>)[k] ?? k;
    expect(unusedSuggestions(nodes, label, 'en')).not.toContain('banking');
    expect(unusedSuggestions(nodes, label, 'en')).toContain('mining');
    expect(unusedSuggestions(nodes, label, 'en')).toHaveLength(9);
  });
});

describe("the gate's automatic retry (owner review of WP8, P2)", () => {
  it('any Auth event but a sign-out retries — INITIAL_SESSION included — up to the bound', () => {
    for (const event of ['INITIAL_SESSION', 'SIGNED_IN', 'TOKEN_REFRESHED', 'USER_UPDATED']) {
      expect(retriesOnAuthEvent(event, 0)).toBe(true);
      expect(retriesOnAuthEvent(event, GATE_AUTO_RETRIES - 1)).toBe(true);
      expect(retriesOnAuthEvent(event, GATE_AUTO_RETRIES)).toBe(false);
    }
  });

  it('a sign-out never does', () => {
    expect(retriesOnAuthEvent('SIGNED_OUT', 0)).toBe(false);
  });
});

describe('step 7 assigns central reporters and may be skipped (phase3 task 6.3)', () => {
  const row = (subsidiaryId: string, kind: UserAccessRowDTO['kind'], role?: UserAccessRowDTO['role']): UserAccessRowDTO =>
    ({ subsidiaryId, categories: ['Mobile Combustion'], kind, ...(role ? { role } : {}) });
  const account = (id: string, fullName: string, role: UserSummaryDTO['role'], access: UserAccessRowDTO[]): UserSummaryDTO => ({
    id, email: `${id}@x.test`, fullName, role, language: 'en', status: 'invited', access,
    disabledAt: null, authSyncPending: false, invitation: null, createdAt: '2026-12-01T09:00:00.000Z',
  });

  it('comes after the users step and before finishing, and is marked optional', () => {
    expect(nextStep('users')).toBe('centralReporter');
    expect(nextStep('centralReporter')).toBe('finish');
    expect(MESSAGES.en.onboarding.steps.centralReporter).toContain('optional');
  });

  it('lists the reporters already assigned, and only those', () => {
    const invited = account('inv', 'Invited Reporter', 'standard_user', [row('a', 'central_reporter'), row('b', 'central_reporter')]);
    const admin = account('sa', 'Admin Reporter', 'super_admin', [row('t', 'assigned'), row('a', 'central_reporter', 'super_admin')]);
    const plain = account('pl', 'Plain', 'standard_user', [row('t', 'assigned')]);
    expect(assignedReporters([plain, invited, admin], 'en').map((r) => [r.user.id, r.role, r.subsidiaryIds])).toEqual([
      ['sa', 'super_admin', ['a']],
      ['inv', 'standard_user', ['a', 'b']],
    ]);
  });

  it('a super_admin and a person with no company may take a grant; a masterkey and an auditor may not', () => {
    const people = [
      account('sa', 'B', 'super_admin', []), account('su', 'A', 'standard_user', []),
      account('mk', 'C', 'masterkey', []), account('au', 'D', 'auditor', []),
    ];
    expect(grantPeople(people, 'en').map((u) => u.id)).toEqual(['su', 'sa']);
  });

  it('shows no fuel-card account and no warning box', () => {
    for (const locale of ['en', 'tr'] as const) {
      const step = MESSAGES[locale].onboarding.centralReporter;
      expect(Object.keys(step).sort()).toEqual(['assign', 'description', 'edit']);
      expect(JSON.stringify(step)).not.toMatch(/fuel|yakıt/i);
    }
  });
});
