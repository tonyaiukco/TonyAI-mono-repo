import { describe, expect, it } from 'vitest';
import enUsers from '../messages/en/users.json';
import { ApiError } from '@/lib/api';
import { copyFor } from '@/lib/i18n/testing';
import {
  CATEGORIES,
  type Category,
  type InvitationStateDTO,
  type UserAccessGrantDTO,
  type UserAccessRowDTO,
  type UserRole,
  type UserSummaryDTO,
} from '@/lib/types';
import {
  mayEditGrantsHere,
  accessPayload,
  accessSummary,
  accessWarnings,
  appendPage,
  assignableCompanies,
  canResend,
  categorySelection,
  chooseCompany,
  clearCategories,
  companySelection,
  initialDraft,
  initialRoleChoice,
  invitableRoles,
  invitationNote,
  invitePayload,
  inviteSendable,
  disableWithdrawsGrant,
  isCarriedOver,
  mayEditAccess,
  pickerKind,
  replaceUser,
  restoreCompany,
  roleChangeFollowUp,
  initialInviteRole,
  companyAccounts,
  roleChangeOptions,
  rowActions,
  selectAllCategories,
  selectAllCompanies,
  toggleCategory,
  toggleCompany,
  withdrawCompany,
  addCompanyRole,
  companyRoleLines,
  companyRoleOf,
  companyRolesPayload,
  editableRoles,
  initialCompanyRoles,
  inviteConflict,
  inviteOutcome,
  removeCompanyRole,
  roleSummary,
  rolesReadable,
  setCompanyRole,
  toggleRowCategory,
  type InviteForm,
  type Reader,
  reloadAfterAccessSave,
  addCompanyToDraft,
  companiesToAdd,
  readerViewedCompanyId,
  assignableHere,
} from './users-view';

const invitation = (over: Partial<InvitationStateDTO> = {}): InvitationStateDTO => ({
  status: 'sent', language: 'en', attempts: 1, lastErrorStep: null, lastErrorCode: null,
  lastAttemptAt: '2026-10-10T10:00:00.000Z', sentAt: '2026-10-10T10:00:00.000Z', acceptedAt: null, ...over,
});
/** A listed account; an access row with no kind is an assigned one (inc26-central-reporter-onboarding). */
type MemberOver = Partial<Omit<UserSummaryDTO, 'access'>> & { access?: (UserAccessGrantDTO & { kind?: UserAccessRowDTO['kind'] })[] };
const member = (over: MemberOver = {}): UserSummaryDTO => ({
  id: 'u1', email: 'a@b.test', fullName: 'A', role: 'standard_user', language: 'en', status: 'invited',
  disabledAt: null, authSyncPending: false, invitation: invitation(), createdAt: '2026-10-10T09:00:00.000Z',
  ...over,
  access: (over.access ?? []).map((g) => ({ kind: 'assigned' as const, ...g })),
});
const grant = (subsidiaryId: string, categories: Category[] = []) => ({ subsidiaryId, categories });
/** An access row as the API answers it (inc26-central-reporter-onboarding): assigned unless named. */
const row = (subsidiaryId: string, kind: UserAccessRowDTO['kind'] = 'assigned', categories: Category[] = []): UserAccessRowDTO => ({ subsidiaryId, categories, kind });
const companies = (...ids: string[]) =>
  ids.map((id) => ({ id, legalName: id.toUpperCase(), nodeType: 'company' as const, control: 'controlled' as const }));

const masterkey: Reader = { id: 'mk', role: 'masterkey', accessibleSubsidiaryIds: ['a', 'b', 'c'] };
const superAdmin = (...ids: string[]): Reader => ({ id: 'sa', role: 'super_admin', accessibleSubsidiaryIds: ids });
const reader = (role: UserRole): Reader => ({ id: 'r', role, accessibleSubsidiaryIds: [] });

const en = copyFor('users', 'en').t;
const tr = copyFor('users', 'tr').t;
const form = (over: Partial<InviteForm>): InviteForm => ({
  email: ' new@b.test ', fullName: ' New ', role: 'super_admin', language: 'en', drafts: {}, ...over,
});

describe('invitationNote', () => {
  it('says when it was sent, that it is on its way, or that it failed', () => {
    expect(invitationNote(member())).toEqual({ key: 'invitationSent', values: { date: '2026-10-10T10:00:00.000Z' } });
    expect(invitationNote(member({ invitation: invitation({ status: 'pending', sentAt: null }) }))).toEqual({ key: 'invitationPending' });
    expect(
      invitationNote(member({ invitation: invitation({ status: 'pending', lastErrorStep: 'email', lastErrorCode: 'smtp_failed' }) })),
    ).toEqual({ key: 'deliveryFailed' });
  });

  it('says nothing once accepted, for a disabled account, or with no invitation', () => {
    expect(invitationNote(member({ status: 'active', invitation: invitation({ status: 'accepted', acceptedAt: 'x' }) }))).toBeNull();
    expect(invitationNote(member({ status: 'disabled', invitation: invitation({ status: 'revoked' }) }))).toBeNull();
    expect(invitationNote(member({ status: 'active', invitation: null }))).toBeNull();
  });
});

describe('canResend', () => {
  it('only an invitation not yet accepted, on an enabled account', () => {
    expect(canResend(member())).toBe(true);
    expect(canResend(member({ invitation: invitation({ status: 'pending' }) }))).toBe(true);
    expect(canResend(member({ status: 'active', invitation: invitation({ status: 'accepted' }) }))).toBe(false);
    expect(canResend(member({ status: 'disabled', invitation: invitation({ status: 'revoked' }) }))).toBe(false);
    expect(canResend(member({ status: 'active', invitation: null }))).toBe(false);
  });
});

describe('The users list states each account\'s access', () => {
  const names = new Map([
    ['den', 'Denizli Dağıtım'],
    ['cor', 'Çorum Dağıtım'],
    ['ank', 'Ankara Dağıtım'],
    ['izm', 'İzmir Dağıtım'],
    ['bur', 'Bursa Dağıtım'],
  ]);

  it('A super_admin with five companies: three names in name order, "+2 more", the full five on the row', () => {
    const row = member({ role: 'super_admin', access: ['izm', 'den', 'cor', 'bur', 'ank'].map((id) => grant(id)) });
    expect(accessSummary(row, names, 'tr-TR')).toEqual({
      key: 'named',
      names: ['Ankara Dağıtım', 'Bursa Dağıtım', 'Çorum Dağıtım'],
      overflow: 2,
      all: ['Ankara Dağıtım', 'Bursa Dağıtım', 'Çorum Dağıtım', 'Denizli Dağıtım', 'İzmir Dağıtım'],
      grant: null,
    });
    expect(en('accessMore', { count: '2' })).toBe('+2 more');
    expect(tr('accessMore', { count: '2' })).toBe('+2 daha');
  });

  it('A standard user with no grant: "None granted" as a warning, beside the edit access action', () => {
    const row = member({ id: 'su', role: 'standard_user', access: [] });
    expect(accessSummary(row, names, 'tr-TR')).toEqual({ key: 'noAccess' });
    expect(rowActions(superAdmin('den'), row).editAccess).toBe(true);
    expect(en('noAccess')).toBe('None granted');
    expect(tr('noAccess')).toBe('Erişim verilmedi');
    // A super_admin with no grant is marked the same way.
    expect(accessSummary(member({ role: 'super_admin' }), names, 'en-GB')).toEqual({ key: 'noAccess' });
  });

  it('An auditor row: "Whole parent company" and no edit access action', () => {
    for (const role of ['auditor', 'masterkey'] as const) {
      const row = member({ id: 'x', role, access: [grant('den')] });
      expect(accessSummary(row, names, 'tr-TR')).toEqual({ key: 'wholeOrganisation' });
      expect(rowActions(masterkey, row).editAccess).toBe(false);
    }
    expect(en('wholeOrganisation')).toBe('Whole parent company');
    expect(tr('wholeOrganisation')).toBe('Ana şirketin tamamı');
  });

  it('counts a grant whose subsidiary is not loaded instead of showing its id', () => {
    const summary = accessSummary(member({ access: [grant('den'), grant('unknown-id')] }), names, 'tr-TR');
    expect(summary).toEqual({ key: 'named', names: ['Denizli Dağıtım'], overflow: 1, all: ['Denizli Dağıtım'], grant: null });
    expect(JSON.stringify(summary)).not.toContain('unknown-id');
  });
});

describe('Access is edited from the row', () => {
  it('A masterkey edits a super_admin\'s companies: the action is on the row, a further company is sent', () => {
    const row = member({ id: 's1', role: 'super_admin', access: [grant('a'), grant('b')] });
    expect(rowActions(masterkey, row)).toMatchObject({ editAccess: true, menu: true });
    const draft = toggleCompany(initialDraft(row), 'c', true);
    expect(accessPayload('super_admin', draft)).toEqual([grant('a'), grant('b'), grant('c')]);
  });

  it('A masterkey on a standard user row: names the companies and edits the access (Phase 3, item 02)', () => {
    const row = member({ id: 'su', role: 'standard_user', access: [grant('a', ['Electricity'])] });
    expect(accessSummary(row, new Map([['a', 'Alpha']]), 'en-GB')).toMatchObject({ key: 'named', names: ['Alpha'] });
    expect(mayEditAccess(masterkey, row)).toBe(true);
    expect(rowActions(masterkey, row).editAccess).toBe(true);
  });

  it('nobody edits their own access', () => {
    expect(mayEditAccess(superAdmin('a'), member({ id: 'sa', role: 'super_admin' }))).toBe(false);
  });

  // phase3-follow-ups-group-a, item 11a (design D8).
  it('a disabled person is offered no central reporter grant; an enabled one is', () => {
    const enabled = member({ id: 'su', role: 'standard_user', status: 'active' });
    expect(rowActions(masterkey, enabled).centralReporter).toBe(true);
    const disabled = member({ id: 'su', role: 'standard_user', status: 'disabled', disabledAt: '2026-12-01T10:00:00.000Z' });
    expect(rowActions(masterkey, disabled)).toMatchObject({ centralReporter: false, toggleEnabled: true, menu: true });
  });

  it('the disable confirmation says the grant is withdrawn only for a person who holds one', () => {
    expect(disableWithdrawsGrant(member({ access: [{ subsidiaryId: 'a', categories: ['Electricity'], kind: 'central_reporter' }] }))).toBe(true);
    expect(disableWithdrawsGrant(member({ access: [grant('a', ['Electricity'])] }))).toBe(false);
    expect(en('disableDialog.grantWithdrawn')).toMatch(/central reporter grant/i);
    expect(tr('disableDialog.grantWithdrawn')).toMatch(/merkezi raportör/i);
  });
});

describe('The access picker shows and changes the whole selection', () => {
  it('Select all companies: ten ticked, "10 of 10 selected"', () => {
    const ten = companies(...'abcdefghij'.split(''));
    const listed = assignableCompanies(masterkey, ten);
    expect(listed).toHaveLength(10);
    const draft = selectAllCompanies([], listed);
    const state = companySelection(draft, listed);
    expect(state).toEqual({ count: 10, total: 10, allSelected: true, noneSelected: false });
    expect(tr('picker.selectedCount', { count: '10', total: '10' })).toBe('10 / 10 seçili');
    expect(en('picker.selectedCount', { count: '10', total: '10' })).toBe('10 of 10 selected');
  });

  it('lists neither an associate nor a sector group — the eight companies only (inc26-group-tree)', () => {
    const eight = companies(...'abcdefgh'.split(''));
    const org = [
      ...eight,
      { id: 'assoc', legalName: 'Associate', nodeType: 'company' as const, control: 'associate' as const },
      { id: 'group', legalName: 'Sector group', nodeType: 'sector_group' as const, control: 'controlled' as const },
    ];
    expect(assignableCompanies(masterkey, org).map((s) => s.id)).toEqual('abcdefgh'.split(''));
    // Even if a scoped reader's list somehow held one.
    expect(assignableCompanies(superAdmin('a', 'assoc', 'group'), org).map((s) => s.id)).toEqual(['a']);
  });

  it('select all keeps a grant the list does not show, and counts only listed companies', () => {
    const listed = companies('a', 'b', 'c');
    expect(selectAllCompanies([grant('added-later'), grant('a')], listed).map((g) => g.subsidiaryId)).toEqual(['added-later', 'a', 'b', 'c']);
    expect(companySelection([grant('a'), grant('gone')], listed)).toEqual({ count: 1, total: 3, allSelected: false, noneSelected: false });
    expect(toggleCompany([grant('a'), grant('b')], 'b', true).map((g) => g.subsidiaryId)).toEqual(['a', 'b']);
    expect(toggleCompany([grant('a'), grant('b')], 'a', false).map((g) => g.subsidiaryId)).toEqual(['b']);
  });

  it('A super_admin\'s picker: lists its two companies only, and choosing one unselects the other', () => {
    const ten = companies(...'abcdefghij'.split(''));
    const listed = assignableCompanies(superAdmin('c', 'f'), ten);
    expect(listed.map((s) => s.id)).toEqual(['c', 'f']);
    expect(pickerKind('standard_user')).toBe('singleCompany');
    const first = chooseCompany([], 'c');
    expect(chooseCompany(first, 'f')).toEqual([grant('f')]);
    // Neither an auditor nor a standard user assigns anything.
    expect(assignableCompanies(reader('auditor'), ten)).toEqual([]);
    expect(assignableCompanies(reader('standard_user'), ten)).toEqual([]);
  });

  it('Categories for the chosen company: nothing ticked, select all ticks every category, clear empties it', () => {
    const draft = chooseCompany([], 'a');
    expect(draft).toEqual([grant('a', [])]);
    expect(categorySelection(draft[0])).toMatchObject({ count: 0, total: CATEGORIES.length, noneSelected: true });
    const all = selectAllCategories(draft, 'a');
    expect(all[0].categories).toEqual([...CATEGORIES]);
    expect(categorySelection(all[0])).toMatchObject({ allSelected: true, count: CATEGORIES.length });
    expect(clearCategories(all, 'a')[0].categories).toEqual([]);
    // Choosing the company already chosen keeps its categories.
    expect(chooseCompany(all, 'a')).toEqual(all);
  });

  it('A carried-over account with two companies: both held with their categories, each withdrawable or editable, none addable', () => {
    const row = member({ id: 'co', role: 'standard_user', access: [grant('a', ['Fuel', 'Electricity']), grant('c', ['Waste'])] });
    const initial = initialDraft(row);
    expect(isCarriedOver('standard_user', initial)).toBe(true);
    expect(initial).toEqual([grant('a', ['Electricity', 'Fuel']), grant('c', ['Waste'])]);
    const edited = toggleCategory(initial, 'c', 'Water', true);
    expect(edited).toEqual([grant('a', ['Electricity', 'Fuel']), grant('c', ['Waste', 'Water'])]);
    const withdrawn = withdrawCompany(edited, 'a');
    expect(withdrawn).toEqual([grant('c', ['Waste', 'Water'])]);
    expect(restoreCompany(withdrawn, initial, 'a')).toEqual([grant('a', ['Electricity', 'Fuel']), grant('c', ['Waste', 'Water'])]);
    // The held list is the only one: a company it never held cannot be put in.
    expect(restoreCompany(withdrawn, initial, 'b')).toEqual(withdrawn);
    // A single-company account, a super_admin and an invitation are not carried over.
    expect(isCarriedOver('standard_user', [grant('a')])).toBe(false);
    expect(isCarriedOver('super_admin', [grant('a'), grant('c')])).toBe(false);
    expect(isCarriedOver('standard_user', [])).toBe(false);
  });
});

describe('An empty selection is warned, not refused', () => {
  it('Inviting with no company ticked: the warning shows and the invitation is still built, with no grant', () => {
    const listed = companies('a', 'b');
    expect(accessWarnings('super_admin', [], listed)).toEqual({ noCompany: true, noneAssignable: false, companiesWithoutCategory: [] });
    expect(invitePayload(form({ role: 'super_admin' }))).toEqual({
      email: 'new@b.test', fullName: 'New', role: 'super_admin', language: 'en', access: [],
    });
    expect(accessSummary(member({ role: 'super_admin', access: [] }), new Map(), 'en-GB')).toEqual({ key: 'noAccess' });
  });

  it('A company with no category: the picker warns and the grant is sent with no category', () => {
    const draft = chooseCompany([], 'a');
    expect(accessWarnings('standard_user', draft, companies('a'))).toEqual({
      noCompany: false, noneAssignable: false, companiesWithoutCategory: ['a'],
    });
    expect(accessPayload('standard_user', draft)).toEqual([grant('a', [])]);
    expect(en('picker.noCategoryWarning', { name: 'Alpha' })).toContain('Alpha');
  });

  it('No company exists yet: "0 of 0 selected", the none-yet line and the warning, and inviting still works', () => {
    const listed = assignableCompanies(masterkey, []);
    expect(companySelection([], listed)).toEqual({ count: 0, total: 0, allSelected: false, noneSelected: true });
    expect(accessWarnings('super_admin', [], listed)).toEqual({ noCompany: true, noneAssignable: true, companiesWithoutCategory: [] });
    expect(accessWarnings('standard_user', [], assignableCompanies(superAdmin(), companies('a')))).toMatchObject({
      noCompany: true, noneAssignable: true,
    });
    expect(tr('picker.selectedCount', { count: '0', total: '0' })).toBe('0 / 0 seçili');
    expect(en('picker.selectedCount', { count: '0', total: '0' })).toBe('0 of 0 selected');
    expect(invitePayload(form({ role: 'standard_user' })).access).toEqual([]);
  });

  it('an auditor has no picker and so nothing to warn about', () => {
    expect(accessWarnings('auditor', [], [])).toEqual({ noCompany: false, noneAssignable: false, companiesWithoutCategory: [] });
  });

  // phase3-follow-ups-group-a, item 11b (design D2).
  it('A super_admin ticks no company: the invitation cannot be sent; with one it can', () => {
    expect(inviteSendable(superAdmin('a'), form({ role: 'standard_user' }), 'send')).toBe(false);
    expect(inviteSendable(superAdmin('a'), form({ role: 'standard_user', drafts: { standard_user: [grant('a', [])] } }), 'send')).toBe(true);
    expect(inviteSendable(null, form({ role: 'standard_user' }), 'send')).toBe(false);
  });

  it('A masterkey ticks no company: the invitation is still sent, but its role replacement is not confirmed', () => {
    for (const role of ['super_admin', 'standard_user'] as const) {
      expect(inviteSendable(masterkey, form({ role }), 'send')).toBe(true);
      expect(inviteSendable(masterkey, form({ role }), 'confirm')).toBe(false);
      expect(inviteSendable(masterkey, form({ role, drafts: { [role]: [grant('a', [])] } }), 'confirm')).toBe(true);
    }
    // An organisation-wide role names no company, sent or confirmed.
    expect(inviteSendable(masterkey, form({ role: 'auditor' }), 'send')).toBe(true);
    expect(inviteSendable(masterkey, form({ role: 'auditor' }), 'confirm')).toBe(true);
    // A draft for another role does not count.
    expect(inviteSendable(masterkey, form({ role: 'super_admin', drafts: { standard_user: [grant('a', [])] } }), 'confirm')).toBe(false);
  });
});

describe('The invitation offers the roles its sender may assign', () => {
  it('A masterkey opens the dialog: exactly Masterkey, Super Admin, Standard User and Auditor; a standard user and an auditor nothing', () => {
    expect(invitableRoles(masterkey)).toEqual(['masterkey', 'super_admin', 'standard_user', 'auditor']);
    expect(invitableRoles(reader('standard_user'))).toEqual([]);
    expect(invitableRoles(reader('auditor'))).toEqual([]);
    expect(invitableRoles(null)).toEqual([]);
    // Masterkey to nobody but a masterkey.
    for (const role of ['super_admin', 'standard_user', 'auditor'] as const) {
      expect(invitableRoles(reader(role))).not.toContain('masterkey');
    }
  });

  it('the dialog starts on Super Admin for a masterkey, never on Masterkey, and on Standard User for a super_admin', () => {
    expect(initialInviteRole(invitableRoles(masterkey))).toBe('super_admin');
    expect(initialInviteRole(invitableRoles(superAdmin('a')))).toBe('standard_user');
    expect(initialInviteRole(['masterkey'])).toBe('masterkey');
    expect(initialInviteRole([])).toBeNull();
  });

  it('A masterkey chooses Standard User: one company and its categories, and no note that a super_admin assigns', () => {
    expect(pickerKind('standard_user')).toBe('singleCompany');
    expect(Object.keys(enUsers.inviteDialog)).not.toContain('standardUserNote');
  });

  it('Choosing Masterkey: the whole-parent-company note in place of the picker, and no access sent', () => {
    expect(pickerKind('masterkey')).toBe('wholeOrganisation');
    expect(invitePayload(form({ role: 'masterkey', drafts: { super_admin: [grant('a')] } }))).toEqual({
      email: 'new@b.test', fullName: 'New', role: 'masterkey', language: 'en',
    });
    expect(en('roleAccessNote.masterkey')).toContain('every subsidiary of the parent company');
    expect(tr('roleAccessNote.masterkey')).toContain('tüm bağlı şirketlerini');
  });

  it('Choosing Auditor: the whole-parent-company note in place of the picker, and no access sent', () => {
    expect(pickerKind('auditor')).toBe('wholeOrganisation');
    expect(invitePayload(form({ role: 'auditor', drafts: { super_admin: [grant('a')] } }))).toEqual({
      email: 'new@b.test', fullName: 'New', role: 'auditor', language: 'en',
    });
    expect(en('roleAccessNote.auditor')).toContain('every subsidiary of the parent company');
  });

  it('Back to Super Admin: the picker reappears with the selection made before', () => {
    const drafts = { super_admin: [grant('a'), grant('b')] };
    expect(pickerKind('super_admin')).toBe('companies');
    // The dialog keeps one selection per role; switching to Auditor touches none of it.
    expect(invitePayload(form({ role: 'super_admin', drafts })).access).toEqual([grant('a'), grant('b')]);
  });

  it('A super_admin opens the dialog: Standard User alone', () => {
    expect(invitableRoles(superAdmin('a'))).toEqual(['standard_user']);
  });

  it('A masterkey opens the role change: Masterkey, Super Admin, Standard User and Auditor', () => {
    expect(roleChangeOptions(masterkey)).toEqual(['masterkey', 'super_admin', 'standard_user', 'auditor']);
    expect(roleChangeOptions(superAdmin('a'))).toEqual([]);
    expect(initialRoleChoice(member({ role: 'masterkey' }), roleChangeOptions(masterkey))).toBe('masterkey');
    expect(initialRoleChoice(member({ role: 'auditor' }), roleChangeOptions(masterkey))).toBe('auditor');
  });

  it('the role lists are stable between renders (a dialog depending on them does not reset)', () => {
    expect(invitableRoles(reader('auditor'))).toBe(invitableRoles(reader('standard_user')));
    expect(roleChangeOptions(masterkey)).toBe(roleChangeOptions(masterkey));
  });
});

describe('A role change to a granted role leads to the access choice', () => {
  it('An auditor becomes a super_admin: the access editor opens with no company ticked and the warning', () => {
    const after = member({ id: 'x', role: 'super_admin', access: [] });
    expect(roleChangeFollowUp(masterkey, 'auditor', after)).toBe('openAccessEditor');
    const draft = initialDraft(after);
    expect(draft).toEqual([]);
    expect(accessWarnings('super_admin', draft, companies('a')).noCompany).toBe(true);
  });

  it('Closing without choosing: the role stays Super Admin and the list marks no access', () => {
    const before = member({ id: 'x', role: 'auditor' });
    const after = member({ id: 'x', role: 'super_admin', access: [] });
    const [row] = replaceUser([before], after);
    expect(row.role).toBe('super_admin');
    expect(accessSummary(row, new Map(), 'en-GB')).toEqual({ key: 'noAccess' });
  });

  it('An auditor becomes a standard user: the access editor opens, asking for one company and its categories', () => {
    const after = member({ id: 'x', role: 'standard_user', access: [] });
    expect(roleChangeFollowUp(masterkey, 'auditor', after)).toBe('openAccessEditor');
    expect(pickerKind('standard_user')).toBe('singleCompany');
    // A change to auditor needs nothing more.
    expect(roleChangeFollowUp(masterkey, 'super_admin', member({ id: 'x', role: 'auditor' }))).toBe('none');
  });
});

describe('A standard user is assigned one company', () => {
  it('An invitation for two companies: the picker holds one', () => {
    const draft = chooseCompany(chooseCompany([], 'a'), 'b');
    expect(invitePayload(form({ role: 'standard_user', drafts: { standard_user: draft } })).access).toEqual([grant('b')]);
  });

  it('A second company for an assigned user: choosing B replaces A, never adds to it', () => {
    const row = member({ id: 'su', role: 'standard_user', access: [grant('a', ['Electricity'])] });
    expect(isCarriedOver('standard_user', initialDraft(row))).toBe(false);
    expect(accessPayload('standard_user', chooseCompany(initialDraft(row), 'b'))).toEqual([grant('b')]);
  });

  it('Moving a user to another company: A unticked, B ticked, sent as B alone', () => {
    const moved = chooseCompany([grant('a', ['Electricity'])], 'b');
    expect(accessPayload('standard_user', toggleCategory(moved, 'b', 'Fuel', true))).toEqual([grant('b', ['Fuel'])]);
  });

  it('A carried-over account keeps its companies: a category change on A sends A and C', () => {
    const initial = initialDraft(member({ role: 'standard_user', access: [grant('a', [...CATEGORIES]), grant('c', [...CATEGORIES])] }));
    const edited = toggleCategory(initial, 'a', 'Waste', false);
    expect(accessPayload('standard_user', edited).map((g) => g.subsidiaryId)).toEqual(['a', 'c']);
    expect(edited[0].categories).not.toContain('Waste');
    expect(edited[1].categories).toEqual([...CATEGORIES]);
  });

  it('A carried-over account gets no third company: the held list adds none', () => {
    const initial = [grant('a'), grant('c')];
    expect(restoreCompany(initial, initial, 'b')).toEqual(initial);
  });
});

describe('A standard user\'s grant names categories', () => {
  it('Two categories ticked: exactly those two, in the product\'s order', () => {
    let draft = chooseCompany([], 'a');
    draft = toggleCategory(draft, 'a', 'Natural Gas', true);
    draft = toggleCategory(draft, 'a', 'Electricity', true);
    draft = toggleCategory(draft, 'a', 'Electricity', true);
    expect(accessPayload('standard_user', draft)).toEqual([grant('a', ['Electricity', 'Natural Gas'])]);
  });

  it('An unknown category: the checklist offers only the product\'s categories, and a stray name is never sent', () => {
    const stray = initialDraft(member({ access: [grant('a', ['Steam' as Category, 'Fuel'])] }));
    expect(stray).toEqual([grant('a', ['Fuel'])]);
    expect(CATEGORIES).not.toContain('Steam');
  });

  it('No category ticked: the grant is sent with an empty list', () => {
    expect(accessPayload('standard_user', [grant('a')])).toEqual([grant('a', [])]);
  });

  it('Categories sent for a super_admin: the request carries none (never access_role_mismatch)', () => {
    const row = member({ role: 'super_admin', access: [grant('a', ['Fuel'])] });
    expect(initialDraft(row)).toEqual([grant('a')]);
    expect(accessPayload('super_admin', [grant('a', ['Fuel']), grant('a')])).toEqual([grant('a')]);
  });
});

describe('The masterkey administers super_admins and auditors', () => {
  it('A super_admin is invited for two companies', () => {
    const drafts = { super_admin: selectAllCompanies([], companies('a', 'b')) };
    expect(invitePayload(form({ role: 'super_admin', drafts }))).toEqual({
      email: 'new@b.test', fullName: 'New', role: 'super_admin', language: 'en', access: [grant('a'), grant('b')],
    });
  });

  it('A super_admin\'s companies are changed: C added to A and B', () => {
    expect(accessPayload('super_admin', toggleCompany([grant('a'), grant('b')], 'c', true))).toEqual([grant('a'), grant('b'), grant('c')]);
  });

  it('A masterkey invites a standard user: offered (Phase 3, item 02)', () => {
    expect(invitableRoles(masterkey)).toContain('standard_user');
  });

  it('A masterkey changes their own role: their own row offers nothing', () => {
    expect(rowActions(masterkey, member({ id: 'mk', role: 'masterkey' }))).toEqual({
      editAccess: false, centralReporter: false, changeRole: false, toggleEnabled: false, resend: false, menu: false,
    });
    expect(rowActions(masterkey, member({ id: 'other', role: 'masterkey' }))).toMatchObject({ changeRole: true, toggleEnabled: true });
  });

  it('A super_admin invites an auditor: not offered', () => {
    expect(invitableRoles(superAdmin('a'))).not.toContain('auditor');
  });
});

describe('A super_admin assigns standard users in their own companies', () => {
  it('A standard user is invited for A with Electricity', () => {
    const drafts = { standard_user: toggleCategory(chooseCompany([], 'a'), 'a', 'Electricity', true) };
    expect(invitePayload(form({ role: 'standard_user', drafts }))).toMatchObject({
      role: 'standard_user', access: [grant('a', ['Electricity'])],
    });
  });

  it('A company outside the super_admin\'s scope is not listed', () => {
    expect(assignableCompanies(superAdmin('a'), companies('a', 'c')).map((s) => s.id)).toEqual(['a']);
  });

  it('Editing leaves other companies\' grants alone: only the grants the reader sees are sent', () => {
    // The API answers a super_admin granted A with the user's grant for A alone.
    const row = member({ role: 'standard_user', access: [grant('a', ['Fuel'])] });
    expect(accessPayload('standard_user', withdrawCompany(initialDraft(row), 'a'))).toEqual([]);
  });

  it('A super_admin changes a role: not offered, nor disabling or enabling', () => {
    const row = member({ id: 'su', role: 'standard_user', status: 'active', invitation: null });
    expect(rowActions(superAdmin('a'), row)).toEqual({
      editAccess: true, centralReporter: false, changeRole: false, toggleEnabled: false, resend: false, menu: true,
    });
    expect(roleChangeOptions(superAdmin('a'))).toEqual([]);
  });

  it('re-sends an invitation only to a role the reader may invite', () => {
    expect(rowActions(superAdmin('a'), member({ id: 'su', role: 'standard_user' })).resend).toBe(true);
    expect(rowActions(masterkey, member({ id: 'su', role: 'standard_user' })).resend).toBe(true);
    expect(rowActions(masterkey, member({ id: 's1', role: 'super_admin' })).resend).toBe(true);
  });
});

describe('The users list shows the accounts its reader administers', () => {
  it('A super_admin\'s list: the standard users are editable, the first shown with company A alone', () => {
    const first = member({ id: 'u1', role: 'standard_user', access: [grant('a')] });
    const third = member({ id: 'u3', role: 'standard_user', access: [] });
    expect(accessSummary(first, new Map([['a', 'Alpha']]), 'en-GB')).toEqual({ key: 'named', names: ['Alpha'], overflow: 0, all: ['Alpha'], grant: null });
    expect(accessSummary(third, new Map(), 'en-GB')).toEqual({ key: 'noAccess' });
    for (const row of [first, third]) expect(rowActions(superAdmin('a'), row).editAccess).toBe(true);
    // A row the API would not list for them offers nothing either.
    expect(rowActions(superAdmin('a'), member({ id: 'mk2', role: 'masterkey' })).menu).toBe(false);
  });

  it('A standard user lists users: nothing to invite and no row action (the API answers 403)', () => {
    expect(invitableRoles(reader('standard_user'))).toEqual([]);
    expect(rowActions(reader('standard_user'), member({ id: 'x' })).menu).toBe(false);
    expect(en('forbiddenTitle')).toMatch(/masterkey or a super admin/);
  });
});

describe('list updates', () => {
  it('replaces one member with the API answer and appends pages without repeating anyone', () => {
    const a = member({ id: 'a' });
    const b = member({ id: 'b' });
    expect(replaceUser([a, b], { ...b, fullName: 'B2' }).map((u) => u.fullName)).toEqual(['A', 'B2']);
    expect(appendPage([a], [a, b]).map((u) => u.id)).toEqual(['a', 'b']);
  });
});

describe("reloadAfterAccessSave (owner's review: a withdrawn last visible grant re-reads the list)", () => {
  const sa = { id: "sa", role: "super_admin" as const, accessibleSubsidiaryIds: ["A"] };
  const mk = { id: "mk", role: "masterkey" as const, accessibleSubsidiaryIds: ["A", "C"] };

  it("re-reads when a super_admin's save leaves the row with no grant it can see", () => {
    expect(reloadAfterAccessSave(sa, { access: [row("A")] }, { access: [] })).toBe(true);
  });
  it("keeps the row when a grant it can see remains, or when there was none to withdraw", () => {
    expect(reloadAfterAccessSave(sa, { access: [row("A")] }, { access: [row("A")] })).toBe(false);
    expect(reloadAfterAccessSave(sa, { access: [] }, { access: [row("A")] })).toBe(false);
  });
  it("never re-reads for a masterkey, who sees every account and grant", () => {
    expect(reloadAfterAccessSave(mk, { access: [row("A")] }, { access: [] })).toBe(false);
  });
});

describe('the company page lists the accounts that hold access to it (Phase 3, item 10)', () => {
  it('names the accounts with a grant for the company, whatever its kind, by name', () => {
    const users = [
      member({ id: 'b', fullName: 'Burak', role: 'standard_user', access: [grant('a', ['Electricity'])] }),
      member({ id: 'z', fullName: 'Zeynep', role: 'super_admin', access: [grant('b')] }),
      member({ id: 'a', fullName: 'Ayşe', role: 'super_admin', access: [grant('a'), grant('b')] }),
      member({ id: 'm', fullName: 'Mert', role: 'auditor', access: [] }),
    ];
    expect(companyAccounts(users, 'a', 'tr').map((u) => u.id)).toEqual(['a', 'b']);
    expect(companyAccounts(users, 'c', 'tr')).toEqual([]);
  });
});

// --- phase3 task 4.4: roles by company, the invitation's answers, the editor ---------

describe('the users list states each person\'s roles by company (spec company-memberships)', () => {
  const names = new Map([['a', 'Alpha'], ['b', 'Beta'], ['c', 'Gamma']]);
  const mixed = member({
    role: 'super_admin',
    access: [{ ...grant('b', ['Water']), role: 'standard_user' }, { ...grant('a'), role: 'super_admin' }],
  });

  it('one row per person: A as super_admin, B as standard user with its categories', () => {
    expect(companyRoleLines(mixed, names, 'en-GB')).toEqual({
      shown: [
        { subsidiaryId: 'a', name: 'Alpha', role: 'super_admin', categories: [] },
        { subsidiaryId: 'b', name: 'Beta', role: 'standard_user', categories: ['Water'] },
      ],
      overflow: 0,
    });
    expect(roleSummary(mixed)).toEqual(['super_admin', 'standard_user']);
  });

  it("a super_admin reader is answered its own company's row alone, and sees only that", () => {
    const seen = member({ role: 'super_admin', access: [{ ...grant('b', ['Water']), role: 'standard_user' }] });
    expect(companyRoleLines(seen, names, 'en-GB').shown.map((l) => [l.name, l.role])).toEqual([['Beta', 'standard_user']]);
    expect(roleSummary(seen)).toEqual(['standard_user']);
  });

  it('an organisation-wide role, and an account whose rows tell no role, show the account role', () => {
    expect(roleSummary(member({ role: 'auditor' }))).toEqual(['auditor']);
    expect(roleSummary(member({ role: 'super_admin', access: [] }))).toEqual(['super_admin']);
    expect(roleSummary(member({ role: 'super_admin', access: [{ ...grant('a'), kind: 'central_reporter' }] }))).toEqual(['super_admin']);
  });

  it('a row with no role: a standard user\'s account can only hold standard user rows; a super_admin\'s cannot be told', () => {
    expect(companyRoleOf({}, { role: 'standard_user' })).toBe('standard_user');
    expect(companyRoleOf({}, { role: 'super_admin' })).toBeNull();
    expect(companyRoleOf({ role: 'super_admin' }, { role: 'standard_user' })).toBe('super_admin');
    expect(rolesReadable(member({ role: 'super_admin', access: [grant('a')] }))).toBe(false);
    expect(rolesReadable(member({ role: 'standard_user', access: [grant('a')] }))).toBe(true);
    expect(rolesReadable(mixed)).toBe(true);
  });

  it('more companies than shown: the rest counted, never named', () => {
    const many = member({ access: ['a', 'b', 'c', 'd'].map((id) => grant(id)) });
    expect(companyRoleLines(many, names, 'en-GB')).toMatchObject({ overflow: 1 });
    expect(companyRoleLines(many, names, 'en-GB').shown.map((l) => l.name)).toEqual(['Alpha', 'Beta', 'Gamma']);
  });
});

describe('the access editor per company (phase3 design D1)', () => {
  const mixed = member({
    id: 'p', role: 'super_admin',
    access: [{ ...grant('a'), role: 'super_admin' }, { ...grant('b', ['Water', 'Electricity']), role: 'standard_user' }, { ...grant('c', ['Fuel']), kind: 'central_reporter' }],
  });

  it('starts from the company roles, never the grant rows', () => {
    expect(initialCompanyRoles(mixed)).toEqual([
      { subsidiaryId: 'a', role: 'super_admin', categories: [] },
      { subsidiaryId: 'b', role: 'standard_user', categories: ['Electricity', 'Water'] },
    ]);
  });

  it('a masterkey sets either role in a company; categories only on a standard user\'s row', () => {
    expect(editableRoles(masterkey, 'super_admin')).toEqual(['super_admin', 'standard_user']);
    const draft = setCompanyRole(initialCompanyRoles(mixed), 'b', 'super_admin');
    expect(companyRolesPayload(draft)).toEqual([
      { subsidiaryId: 'a', role: 'super_admin', categories: [] },
      { subsidiaryId: 'b', role: 'super_admin', categories: [] },
    ]);
    const back = setCompanyRole(setCompanyRole(initialCompanyRoles(mixed), 'a', 'standard_user'), 'a', 'standard_user');
    expect(companyRolesPayload(toggleRowCategory(back, 'a', 'Fuel', true))[0]).toEqual({ subsidiaryId: 'a', role: 'standard_user', categories: ['Fuel'] });
  });

  it('changing one company leaves the others as they are', () => {
    const draft = toggleRowCategory(initialCompanyRoles(mixed), 'b', 'Water', false);
    expect(companyRolesPayload(draft)).toEqual([
      { subsidiaryId: 'a', role: 'super_admin', categories: [] },
      { subsidiaryId: 'b', role: 'standard_user', categories: ['Electricity'] },
    ]);
  });

  it("a super_admin sets a standard user's row only; a super_admin's row is read-only and saved as it is", () => {
    expect(editableRoles(superAdmin('a'), 'standard_user')).toEqual(['standard_user']);
    expect(editableRoles(superAdmin('a'), 'super_admin')).toEqual([]);
    expect(editableRoles(superAdmin('a'), null)).toEqual(['standard_user']);
    expect(editableRoles(reader('standard_user'), null)).toEqual([]);
    expect(companyRolesPayload(initialCompanyRoles(mixed))[0]).toEqual({ subsidiaryId: 'a', role: 'super_admin', categories: [] });
  });

  it('adds a company once, with nothing ticked, and withdraws one', () => {
    const added = addCompanyRole(initialCompanyRoles(mixed), 'c', 'standard_user');
    expect(added.at(-1)).toEqual({ subsidiaryId: 'c', role: 'standard_user', categories: [] });
    expect(addCompanyRole(added, 'c', 'super_admin')).toBe(added);
    expect(companyRolesPayload(removeCompanyRole(added, 'a')).map((g) => g.subsidiaryId)).toEqual(['b', 'c']);
  });

  it('a super_admin edits a person who holds a standard user\'s role in its company, whatever the account role', () => {
    const seen = member({ id: 'p', role: 'super_admin', access: [{ ...grant('a', ['Water']), role: 'standard_user' }] });
    expect(mayEditAccess(superAdmin('a'), seen)).toBe(true);
    expect(mayEditAccess(superAdmin('a'), member({ id: 'p', role: 'super_admin', access: [{ ...grant('a'), role: 'super_admin' }] }))).toBe(false);
  });

  it('a role change offers only the organisation-wide roles to an account holding company roles', () => {
    expect(roleChangeOptions(masterkey, mixed)).toEqual(['masterkey', 'auditor']);
    expect(roleChangeOptions(masterkey, member({ role: 'auditor' }))).toEqual(['masterkey', 'super_admin', 'standard_user', 'auditor']);
    // A grant's rows alone are no company role.
    expect(roleChangeOptions(masterkey, member({ access: [{ ...grant('c'), kind: 'central_reporter' }] }))).toHaveLength(4);
    expect(roleChangeOptions(superAdmin('a'), mixed)).toEqual([]);
  });
});

describe("the invitation's answers for a registered address (phase3 design D5)", () => {
  const conflict = new ApiError('x', 409, 'membership_role_conflict', { role: 'standard_user' });
  const exists = new ApiError('x', 409, 'membership_exists', { role: 'standard_user' });

  it('a masterkey is asked whether to replace the role held, in Turkish and English', () => {
    const found = inviteConflict(masterkey, conflict, 'super_admin');
    expect(found).toEqual({ kind: 'confirmReplace', held: 'standard_user', wanted: 'super_admin' });
    const role = (t: typeof en, r: UserRole) => t(`roles.${r}`);
    expect(tr('inviteConflict.confirmReplace', { role: role(tr, 'standard_user'), newRole: role(tr, 'super_admin') })).toBe(
      'Bu kişinin bu şirkette Standart Kullanıcı rolü var. Süper Yönetici olarak değiştirilsin mi?',
    );
    expect(en('inviteConflict.confirmReplace', { role: role(en, 'standard_user'), newRole: role(en, 'super_admin') })).toBe(
      'This person holds the role Standard User in this company. Change it to Super Admin?',
    );
  });

  it('an organisation-wide role held is a conflict too, named', () => {
    expect(inviteConflict(masterkey, new ApiError('x', 409, 'membership_role_conflict', { role: 'auditor' }), 'standard_user'))
      .toEqual({ kind: 'confirmReplace', held: 'auditor', wanted: 'standard_user' });
  });

  it('a super_admin is not offered the replacement: it is told a masterkey changes it', () => {
    expect(inviteConflict(superAdmin('a'), new ApiError('x', 409, 'membership_role_conflict', { role: 'super_admin' }), 'standard_user'))
      .toEqual({ kind: 'heldMasterkeyChanges', held: 'super_admin' });
    expect(en('inviteConflict.heldMasterkeyChanges', { role: 'Super Admin' })).toBe(
      'This person already holds the role Super Admin in this company. Only a Masterkey changes it.',
    );
  });

  it('the same role: "already" — nothing to confirm', () => {
    expect(inviteConflict(masterkey, exists, 'standard_user')).toEqual({ kind: 'exists', role: 'standard_user' });
    expect(tr('inviteConflict.exists', { role: tr('roles.standard_user') })).toBe('Bu kişi bu şirkette zaten Standart Kullanıcı.');
  });

  it('any other error is not a conflict', () => {
    expect(inviteConflict(masterkey, new ApiError('x', 409, 'email_unavailable'), 'standard_user')).toBeNull();
    expect(inviteConflict(masterkey, new ApiError('x', 409, 'membership_role_conflict', { role: 'consultant' }), 'standard_user')).toBeNull();
    expect(inviteConflict(masterkey, new Error('x'), 'standard_user')).toBeNull();
  });

  it('a registered address answered: a role added, not an invitation', () => {
    const sentAt = Date.parse('2026-12-01T10:00:00.000Z');
    const fresh = member({ id: 'n', createdAt: '2026-12-01T10:00:01.000Z', invitation: invitation() });
    expect(inviteOutcome(fresh, new Set(), sentAt)).toBe('invited');
    expect(inviteOutcome(fresh, new Set(['n']), sentAt)).toBe('added');
    expect(inviteOutcome({ ...fresh, invitation: null }, new Set(), sentAt)).toBe('added');
    expect(inviteOutcome({ ...fresh, invitation: invitation({ status: 'accepted' }) }, new Set(), sentAt)).toBe('added');
    expect(inviteOutcome({ ...fresh, createdAt: '2026-11-01T10:00:00.000Z' }, new Set(), sentAt)).toBe('added');
    expect(en('added', { email: 'p@x.test', role: 'Standard User' })).toBe(
      'p@x.test was added as Standard User. No invitation was sent: they sign in with their existing account.',
    );
  });
});

describe('central reporter grants are edited with the whole organisation selected (owner decision 2026-12-01)', () => {
  const company = (key: string, root = false) => ({ key, kind: 'company' as const, subsidiaryId: key, shortName: key, hasLogo: false, role: 'masterkey' as const, root });
  const masterkey = (selected: string | null) => ({
    id: 'mk', role: 'masterkey' as const, accessibleSubsidiaryIds: ['root', 'b'],
    memberships: [company('root', true), company('b')], selectedMembership: selected,
  });
  it('editable at the root or with no selection, read-only with one company selected', () => {
    expect(mayEditGrantsHere(masterkey('root'))).toBe(true);
    expect(mayEditGrantsHere(masterkey(null))).toBe(true);
    expect(mayEditGrantsHere(masterkey('b'))).toBe(false);
  });
  it('never for a role without the grant power', () => {
    expect(mayEditGrantsHere({ id: 'sa', role: 'super_admin', accessibleSubsidiaryIds: ['b'] })).toBe(false);
  });
});

// Second owner review (2026-12-01) ------------------------------------------------------

const viewing = (role: 'masterkey' | 'super_admin', selected: string | null, ids: string[]) => ({
  id: 'reader', role, accessibleSubsidiaryIds: ids,
  memberships: [
    { key: 'root', kind: 'company' as const, subsidiaryId: 'root', shortName: 'root', hasLogo: false, role, root: true },
    ...ids.map((id) => ({ key: id, kind: 'company' as const, subsidiaryId: id, shortName: id, hasLogo: false, role, root: false })),
  ],
  selectedMembership: selected,
});

describe('with one company selected the access editor offers and saves that company only (second owner review, P2)', () => {
  // A person who is super_admin in A and standard_user in B.
  const person = member({ role: 'super_admin', access: [{ ...grant('A'), role: 'super_admin' }, { ...grant('B', ['Electricity']), role: 'standard_user' }] });

  it('names the viewed company, or none at the root and with no selection', () => {
    expect(readerViewedCompanyId(viewing('masterkey', 'B', ['A', 'B']))).toBe('B');
    expect(readerViewedCompanyId(viewing('masterkey', 'root', ['A', 'B']))).toBeNull();
    expect(readerViewedCompanyId(viewing('masterkey', null, ['A', 'B']))).toBeNull();
    expect(readerViewedCompanyId({ id: 'x', role: 'masterkey', accessibleSubsidiaryIds: [] })).toBeNull();
  });

  it('starts from the viewed company\'s row only, even when the answer holds another company\'s', () => {
    expect(initialCompanyRoles(person, 'B')).toEqual([{ subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity'] }]);
    expect(initialCompanyRoles(person, null).map((g) => g.subsidiaryId)).toEqual(['A', 'B']);
  });

  it('never offers another company to add in a company view; offers the viewed one back once it is withdrawn', () => {
    const reader = viewing('masterkey', 'B', ['A', 'B']);
    const listed = companies('A', 'B', 'C');
    const draft = initialCompanyRoles(person, 'B');
    expect(companiesToAdd(reader, listed, draft)).toEqual([]);
    expect(companiesToAdd(reader, listed, removeCompanyRole(draft, 'B')).map((s) => s.id)).toEqual(['B']);
  });

  it('the invitation offers the viewed company alone too; every assignable company at the root', () => {
    const listed = companies('A', 'B', 'C');
    expect(assignableHere(viewing('masterkey', 'B', ['A', 'B']), listed).map((s) => s.id)).toEqual(['B']);
    expect(assignableHere(viewing('masterkey', 'root', ['A', 'B']), listed).map((s) => s.id)).toEqual(['A', 'B', 'C']);
    expect(assignableHere(viewing('super_admin', 'B', ['A', 'B']), listed).map((s) => s.id)).toEqual(['B']);
  });

  it('offers every company not in the draft at the root, as before', () => {
    const reader = viewing('masterkey', 'root', ['A', 'B']);
    expect(companiesToAdd(reader, companies('A', 'B', 'C'), initialCompanyRoles(person, null)).map((s) => s.id)).toEqual(['C']);
  });

  it('a company added back keeps the role and categories held there, not the defaults', () => {
    const initial = initialCompanyRoles(person, null);
    const withdrawn = removeCompanyRole(initial, 'A');
    expect(addCompanyToDraft(withdrawn, initial, 'A', ['super_admin', 'standard_user'])).toContainEqual({ subsidiaryId: 'A', role: 'super_admin', categories: [] });
    expect(addCompanyToDraft(initial, initial, 'C', ['super_admin', 'standard_user'])).toContainEqual({ subsidiaryId: 'C', role: 'standard_user', categories: [] });
    // A held role the reader may not set is not put back by an add: the default is.
    expect(addCompanyToDraft(withdrawn, initial, 'A', ['standard_user'])).toContainEqual({ subsidiaryId: 'A', role: 'standard_user', categories: [] });
  });

  it('the save body names only the viewed company in a company view, every row at the root', () => {
    const draft = addCompanyRole(initialCompanyRoles(person, null), 'C', 'standard_user');
    expect(companyRolesPayload(draft, 'B')).toEqual([{ subsidiaryId: 'B', role: 'standard_user', categories: ['Electricity'] }]);
    expect(companyRolesPayload(draft, null).map((g) => g.subsidiaryId)).toEqual(['A', 'B', 'C']);
    expect(companyRolesPayload(draft).map((g) => g.subsidiaryId)).toEqual(['A', 'B', 'C']);
  });
});

describe('a person who no longer holds the viewed company leaves its list (second owner review, P3)', () => {
  const mk = viewing('masterkey', 'B', ['A', 'B']);

  it('re-reads the list when a masterkey in a company view withdraws the person\'s last role there', () => {
    expect(reloadAfterAccessSave(mk, { access: [row('B')] }, { access: [] })).toBe(true);
    // The answer names another company only: still gone from this one.
    expect(reloadAfterAccessSave(mk, { access: [row('B')] }, { access: [row('A')] })).toBe(true);
    // A central reporter grant row is not a role held there: the API decides whether the person stays listed.
    expect(reloadAfterAccessSave(mk, { access: [row('B')] }, { access: [row('B', 'central_reporter')] })).toBe(true);
  });

  it('keeps the row when the person still holds the viewed company', () => {
    expect(reloadAfterAccessSave(mk, { access: [row('B')] }, { access: [row('B', 'assigned', ['Electricity'])] })).toBe(false);
  });

  it('keeps today\'s rule at the root: a masterkey never re-reads', () => {
    expect(reloadAfterAccessSave(viewing('masterkey', 'root', ['A', 'B']), { access: [row('B')] }, { access: [] })).toBe(false);
  });

  it('a super_admin in a company view re-reads on the same rule', () => {
    const sa = viewing('super_admin', 'B', ['A', 'B']);
    expect(reloadAfterAccessSave(sa, { access: [row('B')] }, { access: [] })).toBe(true);
    expect(reloadAfterAccessSave(sa, { access: [row('B')] }, { access: [row('B')] })).toBe(false);
  });
});
