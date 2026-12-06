import { describe, expect, it } from 'vitest';
import type { CompanyTreeNodeDTO, CompanyTreePersonDTO, MembershipRowDTO, UserRole, UserSummaryDTO } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { ApiError } from '@/lib/api';
import { companyRoleIn, expectedAccessOf, focusedAccessPayload, isAccessChanged, treePersonActions, type Reader } from './users-view';
import { filterMembershipRows, membershipFilterFor } from './membership-rows-view';

/**
 * The Users tree's role panel (phase3-round2 PR2, items 22/26; spec
 * `organisation-hierarchy` "Role panel", "Other roles"): "Manage people"
 * narrows Access by company to the node, and each active person at the
 * selected company offers Change role and Edit access where the reader may.
 */

const node = (id: string, actions: CompanyTreeNodeDTO['actions'] = ['manage_people'], kind: CompanyTreeNodeDTO['kind'] = 'company'): CompanyTreeNodeDTO => ({
  kind, id, parentId: kind === 'organisation' ? null : 'org', name: id.toUpperCase(), nodeType: null, active: true, holdsRecords: false, actions,
});
const person = (over: Partial<CompanyTreePersonDTO> = {}): CompanyTreePersonDTO => ({
  profileId: 'p', fullName: 'P', email: 'p@x.test', subsidiaryId: 'A', role: 'standard_user', state: 'active', kind: 'assigned', ...over,
});
const masterkey: Reader = { id: 'mk', role: 'masterkey', accessibleSubsidiaryIds: ['A', 'B'] };
const superAdmin: Reader = { id: 'sa', role: 'super_admin', accessibleSubsidiaryIds: ['A'] };
const viewing = (role: UserRole, selected: string): Reader => ({
  id: 'r', role, accessibleSubsidiaryIds: ['A', 'B'],
  memberships: [
    { key: 'root', kind: 'company', subsidiaryId: 'root', shortName: 'root', hasLogo: false, role, root: true },
    { key: 'A', kind: 'company', subsidiaryId: 'A', shortName: 'A', hasLogo: false, role, root: false },
    { key: 'B', kind: 'company', subsidiaryId: 'B', shortName: 'B', hasLogo: false, role, root: false },
  ],
  selectedMembership: selected,
});

describe('the role panel: who offers Change role and Edit access', () => {
  it('a masterkey: both, on an active standard user or super_admin of the selected company', () => {
    expect(treePersonActions(masterkey, node('A'), person())).toEqual({ changeRole: true, editAccess: true });
    expect(treePersonActions(masterkey, node('A'), person({ role: 'super_admin' }))).toEqual({ changeRole: true, editAccess: true });
  });

  it('a super_admin: Edit access on a standard user of its own company only, never Change role', () => {
    expect(treePersonActions(superAdmin, node('A'), person())).toEqual({ changeRole: false, editAccess: true });
    expect(treePersonActions(superAdmin, node('A'), person({ role: 'super_admin' }))).toEqual({ changeRole: false, editAccess: false });
    // Another company: the tree offers no manage_people there.
    expect(treePersonActions(superAdmin, node('B', []), person({ subsidiaryId: 'B' }))).toEqual({ changeRole: false, editAccess: false });
  });

  it('an auditor or a reader without the node action: nothing', () => {
    const auditor: Reader = { id: 'au', role: 'auditor', accessibleSubsidiaryIds: ['A'] };
    expect(treePersonActions(auditor, node('A', []), person())).toEqual({ changeRole: false, editAccess: false });
    expect(treePersonActions(null, node('A'), person())).toEqual({ changeRole: false, editAccess: false });
  });

  it('nothing on an invitation, a removed access, the reader’s own row, an organisation role or a role held elsewhere', () => {
    for (const state of ['invitation_pending', 'invitation_expired', 'access_removed'] as const) {
      expect(treePersonActions(masterkey, node('A'), person({ state }))).toEqual({ changeRole: false, editAccess: false });
    }
    expect(treePersonActions(masterkey, node('A'), person({ profileId: 'mk' }))).toEqual({ changeRole: false, editAccess: false });
    expect(treePersonActions(masterkey, node('org', ['manage_people'], 'organisation'), person({ subsidiaryId: null, role: 'auditor' }))).toEqual({ changeRole: false, editAccess: false });
    expect(treePersonActions(masterkey, node('A'), person({ subsidiaryId: 'B' }))).toEqual({ changeRole: false, editAccess: false });
  });

  it('nothing on a central reporter grant: it is no company role (review N6)', () => {
    const reporter = person({ kind: 'central_reporter' });
    expect(treePersonActions(masterkey, node('A'), reporter)).toEqual({ changeRole: false, editAccess: false });
    expect(treePersonActions(superAdmin, node('A'), reporter)).toEqual({ changeRole: false, editAccess: false });
    expect(treePersonActions(viewing('masterkey', 'A'), node('A'), reporter)).toEqual({ changeRole: false, editAccess: false });
    // The same person's company role there still offers both.
    expect(treePersonActions(masterkey, node('A'), person({ kind: 'assigned' }))).toEqual({ changeRole: true, editAccess: true });
  });

  it('with one company selected for the session, only at that company', () => {
    expect(treePersonActions(viewing('masterkey', 'A'), node('A'), person())).toEqual({ changeRole: true, editAccess: true });
    expect(treePersonActions(viewing('masterkey', 'A'), node('B'), person({ subsidiaryId: 'B' }))).toEqual({ changeRole: false, editAccess: false });
    expect(treePersonActions(viewing('masterkey', 'root'), node('B'), person({ subsidiaryId: 'B' }))).toEqual({ changeRole: true, editAccess: true });
  });
});

describe('a change at one company from the panel', () => {
  type Row = UserSummaryDTO['access'][number];
  const member = (access: Row[], role: UserRole = 'super_admin'): Pick<UserSummaryDTO, 'role' | 'access'> => ({ role, access });
  const aSuperAdmin = (): Row => ({ subsidiaryId: 'A', categories: [], kind: 'assigned', role: 'super_admin' });
  const bStandard = (categories: Row['categories'] = ['Water', 'Electricity']): Row => ({ subsidiaryId: 'B', categories, kind: 'assigned', role: 'standard_user' });
  const cGrant = (): Row => ({ subsidiaryId: 'C', categories: ['Water'], kind: 'central_reporter' });
  const both = member([aSuperAdmin(), bStandard(), cGrant()]);
  const same = (focusId: string, edit: Parameters<typeof focusedAccessPayload>[0]['edit'], viewedId: string | null = null) =>
    focusedAccessPayload({ opened: both, fresh: both, focusId, edit, viewedId })?.access ?? null;

  it('Change role: sets that company’s role and keeps every other company row as it is; a grant row is never sent', () => {
    expect(same('B', { kind: 'role', role: 'super_admin' })).toEqual([
      { subsidiaryId: 'A', role: 'super_admin', categories: [] },
      { subsidiaryId: 'B', role: 'super_admin', categories: [] },
    ]);
    expect(same('A', { kind: 'role', role: 'standard_user' })).toEqual([
      { subsidiaryId: 'A', role: 'standard_user', categories: [] },
      { subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity', 'Water'] },
    ]);
  });

  it('with one company viewed, that company alone; none where the person holds no role', () => {
    expect(same('B', { kind: 'role', role: 'super_admin' }, 'B')).toEqual([{ subsidiaryId: 'B', role: 'super_admin', categories: [] }]);
    expect(same('A', { kind: 'role', role: 'standard_user' }, 'B')).toBeNull();
    expect(same('C', { kind: 'role', role: 'super_admin' })).toBeNull();
  });

  it('Edit access: the focused row as edited, or left out when it was withdrawn', () => {
    expect(same('B', { kind: 'row', row: { subsidiaryId: 'B', role: 'standard_user', categories: ['Water'] } })).toEqual([
      { subsidiaryId: 'A', role: 'super_admin', categories: [] },
      { subsidiaryId: 'B', role: 'standard_user', categories: ['Water'] },
    ]);
    expect(same('B', { kind: 'row', row: null })).toEqual([{ subsidiaryId: 'A', role: 'super_admin', categories: [] }]);
    // A row of another company is never taken for the focused one.
    expect(same('B', { kind: 'row', row: { subsidiaryId: 'A', role: 'standard_user', categories: [] } })).toBeNull();
  });

  // Review N1: the dialog stays open while another administrator changes another company.
  describe('read again at save time', () => {
    it('a grant at another company withdrawn meanwhile is not sent back', () => {
      const fresh = member([aSuperAdmin(), cGrant()]);
      const opened = member([aSuperAdmin(), bStandard()]);
      // The panel was opened at A; B was withdrawn by someone else before Save.
      expect(focusedAccessPayload({ opened, fresh, focusId: 'A', edit: { kind: 'role', role: 'standard_user' } })?.access).toEqual([
        { subsidiaryId: 'A', role: 'standard_user', categories: [] },
      ]);
    });

    it('a role given at another company meanwhile is kept', () => {
      const fresh = member([aSuperAdmin(), bStandard(), { subsidiaryId: 'D', categories: ['Fuel'], kind: 'assigned', role: 'standard_user' }]);
      expect(
        focusedAccessPayload({ opened: both, fresh, focusId: 'B', edit: { kind: 'row', row: { subsidiaryId: 'B', role: 'standard_user', categories: ['Water'] } } })?.access,
      ).toEqual([
        { subsidiaryId: 'A', role: 'super_admin', categories: [] },
        { subsidiaryId: 'B', role: 'standard_user', categories: ['Water'] },
        { subsidiaryId: 'D', role: 'standard_user', categories: ['Fuel'] },
      ]);
    });

    it('the focused company changed meanwhile (withdrawn, role or categories changed, or given): nothing is written', () => {
      const withoutB = member([aSuperAdmin()]);
      const bPromoted = member([aSuperAdmin(), { subsidiaryId: 'B', categories: [], kind: 'assigned', role: 'super_admin' }]);
      const bOtherCats = member([aSuperAdmin(), bStandard(['Water'])]);
      for (const fresh of [withoutB, bPromoted, bOtherCats]) {
        const row = { subsidiaryId: 'B', role: 'standard_user', categories: ['Water'] } as const;
        expect(focusedAccessPayload({ opened: both, fresh, focusId: 'B', edit: { kind: 'row', row: { ...row, categories: [...row.categories] } } })).toBeNull();
        expect(focusedAccessPayload({ opened: both, fresh, focusId: 'B', edit: { kind: 'role', role: 'super_admin' } })).toBeNull();
      }
      // Given at B meanwhile, where the dialog read none.
      expect(focusedAccessPayload({ opened: withoutB, fresh: both, focusId: 'B', edit: { kind: 'row', row: null } })).toBeNull();
      // Categories read in another order are the same row.
      const reordered = member([aSuperAdmin(), bStandard(['Electricity', 'Water'])]);
      expect(focusedAccessPayload({ opened: both, fresh: reordered, focusId: 'B', edit: { kind: 'role', role: 'super_admin' } })).not.toBeNull();
    });

    it('roles no longer readable: nothing is written', () => {
      const unreadable = member([{ subsidiaryId: 'A', categories: [], kind: 'assigned' }, bStandard()]);
      expect(focusedAccessPayload({ opened: both, fresh: unreadable, focusId: 'B', edit: { kind: 'role', role: 'super_admin' } })).toBeNull();
    });
  });

  // Review P1: the rows read again are sent as the basis; the API refuses the write when they changed after that read.
  describe('the rows the write is based on (expectedAccess)', () => {
    it('are the fresh assigned rows the payload was built from, never a grant row nor the dialog’s first read', () => {
      const opened = member([aSuperAdmin(), bStandard()]);
      const fresh = member([aSuperAdmin(), bStandard(['Water', 'Electricity']), { subsidiaryId: 'D', categories: ['Fuel'], kind: 'assigned', role: 'standard_user' }, cGrant()]);
      const body = focusedAccessPayload({ opened, fresh, focusId: 'B', edit: { kind: 'row', row: { subsidiaryId: 'B', role: 'standard_user', categories: ['Water'] } } });
      expect(body?.expectedAccess).toEqual([
        { subsidiaryId: 'A', role: 'super_admin', categories: [] },
        { subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity', 'Water'] },
        { subsidiaryId: 'D', role: 'standard_user', categories: ['Fuel'] },
      ]);
      expect(body?.access.map((g) => g.subsidiaryId)).toEqual(['A', 'B', 'D']);
    });

    it('Change role sends the rows as they stood before the change', () => {
      const body = focusedAccessPayload({ opened: both, fresh: both, focusId: 'B', edit: { kind: 'role', role: 'super_admin' } });
      expect(body?.access).toEqual([
        { subsidiaryId: 'A', role: 'super_admin', categories: [] },
        { subsidiaryId: 'B', role: 'super_admin', categories: [] },
      ]);
      expect(body?.expectedAccess).toEqual([
        { subsidiaryId: 'A', role: 'super_admin', categories: [] },
        { subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity', 'Water'] },
      ]);
    });

    it('with one company viewed, that company’s row alone — the payload’s scope', () => {
      const body = focusedAccessPayload({ opened: both, fresh: both, focusId: 'B', edit: { kind: 'row', row: null }, viewedId: 'B' });
      expect(body).toEqual({ access: [], expectedAccess: [{ subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity', 'Water'] }] });
    });

    it('the People view’s editor states the rows it opened with; none readable, none stated', () => {
      expect(expectedAccessOf(both)).toEqual([
        { subsidiaryId: 'A', role: 'super_admin', categories: [] },
        { subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity', 'Water'] },
      ]);
      expect(expectedAccessOf(both, 'A')).toEqual([{ subsidiaryId: 'A', role: 'super_admin', categories: [] }]);
      expect(expectedAccessOf(member([cGrant()]))).toEqual([]);
      expect(expectedAccessOf(member([{ subsidiaryId: 'A', categories: [], kind: 'assigned' }, bStandard()]))).toBeNull();
    });

    it('a 409 access_changed is told apart from any other refusal', () => {
      expect(isAccessChanged(new ApiError('changed', 409, 'access_changed'))).toBe(true);
      expect(isAccessChanged(new ApiError('conflict', 409, 'membership_exists'))).toBe(false);
      expect(isAccessChanged(new ApiError('forbidden', 403, 'access_changed'))).toBe(false);
      expect(isAccessChanged(new Error('access_changed'))).toBe(false);
    });
  });

  it('reads the role held in a company', () => {
    expect(companyRoleIn(both, 'A')).toBe('super_admin');
    expect(companyRoleIn(both, 'B')).toBe('standard_user');
    expect(companyRoleIn(both, 'C')).toBeNull();
  });
});

describe('"Manage people" narrows Access by company to the node', () => {
  const rows = [{ subsidiaryId: 'A' }, { subsidiaryId: null }, { subsidiaryId: 'B' }, { subsidiaryId: 'A' }] as Pick<MembershipRowDTO, 'subsidiaryId'>[];

  it('a company: its rows; the organisation: its own; a location: no filter', () => {
    const a = membershipFilterFor(node('A'));
    expect(a).toEqual({ subsidiaryId: 'A', name: 'A' });
    expect(filterMembershipRows(rows, a)).toHaveLength(2);
    const org = membershipFilterFor(node('org', [], 'organisation'));
    expect(org).toEqual({ subsidiaryId: null, name: 'ORG' });
    expect(filterMembershipRows(rows, org)).toEqual([{ subsidiaryId: null }]);
    expect(membershipFilterFor(node('L', [], 'location'))).toBeNull();
    expect(filterMembershipRows(rows, null)).toEqual(rows);
  });

  it('the chip names the company in both languages', () => {
    expect(MESSAGES.en.users.memberships.filter.showing).toContain('{company}');
    expect(MESSAGES.tr.users.memberships.filter.showing).toContain('{company}');
    expect(MESSAGES.tr.subsidiaries.companyTree.changeRoleFor).toContain('{company}');
  });
});
