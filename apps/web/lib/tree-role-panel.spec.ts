import { describe, expect, it } from 'vitest';
import type { CompanyTreeNodeDTO, CompanyTreePersonDTO, MembershipRowDTO, UserRole, UserSummaryDTO } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { companyRoleChangePayload, companyRoleIn, treePersonActions, type Reader } from './users-view';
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
  profileId: 'p', fullName: 'P', email: 'p@x.test', subsidiaryId: 'A', role: 'standard_user', state: 'active', ...over,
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

  it('with one company selected for the session, only at that company', () => {
    expect(treePersonActions(viewing('masterkey', 'A'), node('A'), person())).toEqual({ changeRole: true, editAccess: true });
    expect(treePersonActions(viewing('masterkey', 'A'), node('B'), person({ subsidiaryId: 'B' }))).toEqual({ changeRole: false, editAccess: false });
    expect(treePersonActions(viewing('masterkey', 'root'), node('B'), person({ subsidiaryId: 'B' }))).toEqual({ changeRole: true, editAccess: true });
  });
});

describe('a role changed in one company from the panel', () => {
  const member = (access: UserSummaryDTO['access'], role: UserRole = 'super_admin'): Pick<UserSummaryDTO, 'role' | 'access'> => ({ role, access });
  const both = member([
    { subsidiaryId: 'A', categories: [], kind: 'assigned', role: 'super_admin' },
    { subsidiaryId: 'B', categories: ['Water', 'Electricity'], kind: 'assigned', role: 'standard_user' },
    { subsidiaryId: 'C', categories: ['Water'], kind: 'central_reporter' },
  ]);

  it('sets that company’s role and keeps every other company row as it is; a grant row is never sent', () => {
    expect(companyRoleChangePayload(both, 'B', 'super_admin')).toEqual([
      { subsidiaryId: 'A', role: 'super_admin', categories: [] },
      { subsidiaryId: 'B', role: 'super_admin', categories: [] },
    ]);
    expect(companyRoleChangePayload(both, 'A', 'standard_user')).toEqual([
      { subsidiaryId: 'A', role: 'standard_user', categories: [] },
      { subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity', 'Water'] },
    ]);
  });

  it('with one company viewed, that company alone; none where the person holds no role', () => {
    expect(companyRoleChangePayload(both, 'B', 'super_admin', 'B')).toEqual([{ subsidiaryId: 'B', role: 'super_admin', categories: [] }]);
    expect(companyRoleChangePayload(both, 'C', 'super_admin')).toBeNull();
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
