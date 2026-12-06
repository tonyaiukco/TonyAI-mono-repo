import { describe, expect, it } from 'vitest';
import { accessRestorePlan, type AccessRemovalDTO, type MembershipRowDTO, type UserRole } from '@/lib/types';
import {
  appendMembershipRows,
  chooseNoCategory,
  chooseRestoreKind,
  chooseRestoreRole,
  initialRestoreDraft,
  isUsersView,
  membershipNote,
  membershipRowActions,
  membershipRowKey,
  replacePersonRows,
  restoreForm,
  restoreKindOptions,
  restoreRequest,
  restoreRoleOptions,
  toggleRestoreCategory,
  withdrawnCompanies,
} from './membership-rows-view';

/**
 * The Users screen's membership rows (phase3-round2 PR2, task 2.3): state,
 * the invitation's real expiry, state-specific actions per reader, and the
 * restore form asking exactly what the removal did not record.
 */

const masterkey = { id: 'mk', role: 'masterkey' as UserRole };
const superAdmin = { id: 'sa', role: 'super_admin' as UserRole };
const auditor = { id: 'au', role: 'auditor' as UserRole };
const standardUser = { id: 'su', role: 'standard_user' as UserRole };

function removal(over: Partial<AccessRemovalDTO> = {}): AccessRemovalDTO {
  return {
    id: 'rem-1',
    subsidiaryId: 'A',
    kind: 'assigned',
    role: 'standard_user',
    categories: ['Electricity'],
    removedAt: '2026-12-01T10:00:00.000Z',
    removedBy: 'mk',
    source: 'removal',
    restoredAt: null,
    ...over,
  };
}

function removedRow(over: Partial<AccessRemovalDTO> = {}, row: Partial<MembershipRowDTO> = {}): MembershipRowDTO {
  const r = removal(over);
  return {
    profileId: 'p1',
    fullName: 'Pat',
    email: 'pat@example.test',
    subsidiaryId: r.subsidiaryId,
    role: r.role,
    kind: r.kind,
    state: 'access_removed',
    invitation: null,
    removal: { ...r, plan: accessRestorePlan(r) },
    ...row,
  };
}

function invitedRow(state: 'invitation_pending' | 'invitation_expired', issuedBy: string | null, expiresAt: string | null = '2026-12-10T09:00:00.000Z'): MembershipRowDTO {
  return {
    profileId: 'p2',
    fullName: 'Ines',
    email: 'ines@example.test',
    subsidiaryId: 'A',
    role: 'standard_user',
    kind: 'assigned',
    state,
    invitation: { id: 'iss-1', state: state === 'invitation_pending' ? 'open' : 'expired', expiresAt, expiryBasis: expiresAt ? 'issuance' : 'auth_link', issuedBy },
    removal: null,
  };
}

describe('a withdrawal on the People tab', () => {
  it('offers restoration for an invited or accepted member, subject to the reader’s permission', () => {
    const row = removedRow();
    for (const status of ['invited', 'active'] as const) {
      expect(membershipRowActions(masterkey, row, status).restore).toBe(true);
      expect(membershipRowActions(auditor, row, status).restore).toBe(false);
    }
    expect(membershipRowActions(masterkey, row, 'disabled').restore).toBe(false);
  });
});

describe('the views of the Users screen', () => {
  it('knows its views: the list, the per-company rows and the shared company tree (PR2, task 3.3)', () => {
    expect(isUsersView('people')).toBe(true);
    expect(isUsersView('memberships')).toBe(true);
    expect(isUsersView('tree')).toBe(true);
    expect(isUsersView('register')).toBe(false);
  });
});

describe('row notes: the real expiry', () => {
  it('a pending invitation shows the date it expires; an expired one the date it expired', () => {
    expect(membershipNote(invitedRow('invitation_pending', 'mk'))).toEqual({ key: 'memberships.expires', date: '2026-12-10T09:00:00.000Z' });
    expect(membershipNote(invitedRow('invitation_expired', 'mk'))).toEqual({ key: 'memberships.expired', date: '2026-12-10T09:00:00.000Z' });
  });

  it('an invitation from before PR2 has no stored expiry and says so, never a made-up date', () => {
    expect(membershipNote(invitedRow('invitation_pending', 'mk', null))).toEqual({ key: 'memberships.legacyLink' });
  });

  it('a removed access shows when it was removed; an active row nothing', () => {
    expect(membershipNote(removedRow())).toEqual({ key: 'memberships.removedOn', date: '2026-12-01T10:00:00.000Z' });
    expect(membershipNote({ state: 'active', invitation: null, removal: null })).toBeNull();
  });
});

describe('row actions per state and reader', () => {
  it('a masterkey resends and cancels any pending or expired invitation', () => {
    for (const state of ['invitation_pending', 'invitation_expired'] as const) {
      const actions = membershipRowActions(masterkey, invitedRow(state, 'someone-else'));
      expect(actions).toMatchObject({ resend: true, cancel: true, restore: false, menu: true });
    }
  });

  it('a super_admin only its own invitations', () => {
    expect(membershipRowActions(superAdmin, invitedRow('invitation_pending', 'sa'))).toMatchObject({ resend: true, cancel: true });
    expect(membershipRowActions(superAdmin, invitedRow('invitation_pending', 'mk'))).toMatchObject({ resend: false, cancel: false, menu: false });
    expect(membershipRowActions(superAdmin, invitedRow('invitation_pending', null))).toMatchObject({ resend: false, cancel: false });
  });

  it('an auditor and a standard user act on nothing', () => {
    for (const reader of [auditor, standardUser]) {
      expect(membershipRowActions(reader, invitedRow('invitation_pending', reader.id)).menu).toBe(false);
      expect(membershipRowActions(reader, removedRow()).menu).toBe(false);
    }
  });

  it('nothing on an active row or on the reader\'s own row', () => {
    const active: MembershipRowDTO = { ...removedRow(), state: 'active', removal: null };
    expect(membershipRowActions(masterkey, active).menu).toBe(false);
    expect(membershipRowActions(masterkey, removedRow({}, { profileId: 'mk' })).menu).toBe(false);
    expect(membershipRowActions(null, removedRow()).menu).toBe(false);
  });

  it('a complete removal restores in one click; an incomplete one through the form', () => {
    expect(membershipRowActions(masterkey, removedRow())).toMatchObject({ restore: true, restoreOneClick: true });
    expect(membershipRowActions(masterkey, removedRow({ categories: null }))).toMatchObject({ restore: true, restoreOneClick: false });
  });

  it('a removal already restored (no plan) offers nothing', () => {
    const row = removedRow({ restoredAt: '2026-12-02T00:00:00.000Z' });
    expect(row.removal?.plan).toBeNull();
    expect(membershipRowActions(masterkey, row).restore).toBe(false);
  });

  it("a super_admin restores its own standard users, never a super_admin role or a reporter grant", () => {
    expect(membershipRowActions(superAdmin, removedRow()).restore).toBe(true);
    expect(membershipRowActions(superAdmin, removedRow({ role: 'super_admin', categories: [] })).restore).toBe(false);
    expect(membershipRowActions(superAdmin, removedRow({ kind: 'central_reporter' })).restore).toBe(false);
    // A legacy removal with no role: the super_admin supplies standard user.
    expect(membershipRowActions(superAdmin, removedRow({ role: null })).restore).toBe(true);
  });

  it('a masterkey restores a reporter grant', () => {
    expect(membershipRowActions(masterkey, removedRow({ kind: 'central_reporter' }))).toMatchObject({ restore: true, restoreOneClick: true });
  });
});

describe('the restore form asks exactly what is missing', () => {
  it('kind and role options per reader', () => {
    expect(restoreKindOptions(masterkey)).toEqual(['assigned', 'central_reporter']);
    expect(restoreKindOptions(superAdmin)).toEqual(['assigned']);
    expect(restoreKindOptions(auditor)).toEqual([]);
    expect(restoreRoleOptions(masterkey, 'assigned')).toEqual(['super_admin', 'standard_user']);
    expect(restoreRoleOptions(masterkey, 'central_reporter')).toEqual(['super_admin', 'standard_user']);
    expect(restoreRoleOptions(superAdmin, 'assigned')).toEqual(['standard_user']);
    expect(restoreRoleOptions(superAdmin, 'central_reporter')).toEqual([]);
  });

  it('a complete removal asks nothing and sends the removal alone', () => {
    const r = removal();
    const draft = initialRestoreDraft(masterkey, r);
    const form = restoreForm(masterkey, r, draft);
    expect(form).toMatchObject({ askKind: false, roleMissing: false, askCategories: false, block: null });
    expect(restoreRequest(masterkey, r, draft)).toEqual({ removalId: 'rem-1' });
  });

  it('a recorded empty category list restores as it was — known, not missing', () => {
    const r = removal({ categories: [] });
    const draft = initialRestoreDraft(masterkey, r);
    expect(restoreForm(masterkey, r, draft)).toMatchObject({ askCategories: false, block: null });
    expect(restoreRequest(masterkey, r, draft)).toEqual({ removalId: 'rem-1' });
  });

  it('missing categories are asked; "no category" is an explicit, sendable choice', () => {
    const r = removal({ categories: null });
    let draft = initialRestoreDraft(masterkey, r);
    expect(restoreForm(masterkey, r, draft)).toMatchObject({ askCategories: true, noneAllowed: true, block: 'categories' });
    draft = chooseNoCategory(draft);
    expect(restoreForm(masterkey, r, draft).block).toBeNull();
    expect(restoreRequest(masterkey, r, draft)).toEqual({ removalId: 'rem-1', categories: [] });
    draft = toggleRestoreCategory(draft, 'Water', true);
    draft = toggleRestoreCategory(draft, 'Electricity', true);
    expect(restoreRequest(masterkey, r, draft)).toEqual({ removalId: 'rem-1', categories: ['Electricity', 'Water'] });
  });

  it('a missing role is asked among the permitted roles', () => {
    const r = removal({ role: null });
    let draft = initialRestoreDraft(superAdmin, r);
    const form = restoreForm(superAdmin, r, draft);
    expect(form).toMatchObject({ roleMissing: true, roleOptions: ['standard_user'], block: 'role' });
    draft = chooseRestoreRole(r, draft, 'standard_user');
    // The recorded categories were for an unknown role: asked again.
    expect(restoreForm(superAdmin, r, draft)).toMatchObject({ askCategories: true, block: 'categories' });
    draft = toggleRestoreCategory(draft, 'Electricity', true);
    expect(restoreRequest(superAdmin, r, draft)).toEqual({ removalId: 'rem-1', role: 'standard_user', categories: ['Electricity'] });
  });

  it('a missing kind is asked; a super_admin reader has one kind, chosen for it', () => {
    const r = removal({ kind: null });
    expect(initialRestoreDraft(superAdmin, r).kind).toBe('assigned');
    const draft = initialRestoreDraft(masterkey, r);
    expect(draft.kind).toBeNull();
    expect(restoreForm(masterkey, r, draft)).toMatchObject({ askKind: true, block: 'kind' });
    const chosen = toggleRestoreCategory(chooseRestoreKind(r, draft, 'assigned'), 'Water', true);
    expect(restoreRequest(masterkey, r, chosen)).toEqual({ removalId: 'rem-1', kind: 'assigned', categories: ['Water'] });
  });

  it('a grant needs at least one category: no explicit "none"', () => {
    const r = removal({ kind: 'central_reporter', categories: null });
    let draft = chooseNoCategory(initialRestoreDraft(masterkey, r));
    expect(restoreForm(masterkey, r, draft)).toMatchObject({ noneAllowed: false, block: 'categories' });
    draft = toggleRestoreCategory(draft, 'Mobile Combustion', true);
    expect(restoreForm(masterkey, r, draft).block).toBeNull();
  });

  it("another role may be chosen: a super_admin's recorded [] (every category) never becomes a standard user's none", () => {
    const r = removal({ role: 'super_admin', categories: [] });
    let draft = initialRestoreDraft(masterkey, r);
    expect(restoreForm(masterkey, r, draft)).toMatchObject({ askCategories: false, block: null });
    draft = chooseRestoreRole(r, draft, 'standard_user');
    expect(draft.categories).toBeNull();
    expect(restoreForm(masterkey, r, draft).block).toBe('categories');
    draft = toggleRestoreCategory(draft, 'Water', true);
    expect(restoreRequest(masterkey, r, draft)).toEqual({ removalId: 'rem-1', role: 'standard_user', categories: ['Water'] });
    // Back to the recorded role: as recorded again.
    draft = chooseRestoreRole(r, draft, 'super_admin');
    expect(restoreRequest(masterkey, r, draft)).toEqual({ removalId: 'rem-1' });
  });

  it('a standard user restored as super_admin sends no categories (every category)', () => {
    const r = removal();
    const draft = chooseRestoreRole(r, initialRestoreDraft(masterkey, r), 'super_admin');
    expect(restoreForm(masterkey, r, draft)).toMatchObject({ askCategories: false, block: null });
    expect(restoreRequest(masterkey, r, draft)).toEqual({ removalId: 'rem-1', role: 'super_admin' });
  });
});

describe('the list', () => {
  const a = removedRow({}, { profileId: 'p1', subsidiaryId: 'A' });
  const b = removedRow({ subsidiaryId: 'B' }, { profileId: 'p1', subsidiaryId: 'B' });
  const c = invitedRow('invitation_pending', 'mk');

  it('appends a page without repeating a row', () => {
    expect(appendMembershipRows([a, c], [c, b]).map(membershipRowKey)).toEqual([a, c, b].map(membershipRowKey));
  });

  it("a restore's answer replaces the person's rows where they stood", () => {
    const restored: MembershipRowDTO = { ...a, state: 'active', removal: null };
    const list = replacePersonRows([c, a, b], 'p1', [restored, b]);
    expect(list.map((r) => `${r.profileId}:${r.subsidiaryId}:${r.state}`)).toEqual(['p2:A:invitation_pending', 'p1:A:active', 'p1:B:access_removed']);
    expect(replacePersonRows([c], 'p9', [restored])[0]).toBe(restored);
  });
});

describe('the withdrawal confirmation', () => {
  it('names the companies a save withdraws, nothing for a save that keeps them', () => {
    expect(withdrawnCompanies([{ subsidiaryId: 'A' }, { subsidiaryId: 'B' }], [{ subsidiaryId: 'B' }, { subsidiaryId: 'C' }])).toEqual(['A']);
    expect(withdrawnCompanies([{ subsidiaryId: 'A' }], [{ subsidiaryId: 'A' }])).toEqual([]);
  });
});
