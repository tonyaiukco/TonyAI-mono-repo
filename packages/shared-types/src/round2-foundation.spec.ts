/**
 * phase3-round2-foundation (tasks 2.5–2.7, 3.1, 4.3, 4.4, 5.1, 5.2): the
 * published contracts PR2 and PR3 build on — their pure rules, and typed
 * fixtures that must keep compiling against them.
 */
import { describe, expect, it } from 'vitest';
import {
  accessRestorePlan,
  approverOfQueue,
  expandYearClosure,
  invitationExpiresAt,
  invitationIssuanceState,
  mayAcceptInvitation,
  mayProceedToPreview,
  membershipStateOf,
  receiptFor,
  recordApprover,
  reviewAssignmentRoute,
  treeActionsFor,
  INVITATION_ISSUANCE_STATES,
  NOTICE_KIND_PURPOSE,
  type BulkEligibilityDTO,
  type BulkEligibilityValueDTO,
  type BulkUploadSummaryDTO,
  type FuelPackageSummaryDTO,
  type InvitationIssuanceFacts,
} from './index';

const at = (iso: string) => new Date(iso);

describe('membership states (item 22)', () => {
  const none = { effective: false, invitation: null, removed: false, membershipRemoved: false };
  it('reads each of the four states from the stored facts, at a company and at the organisation alike', () => {
    expect(membershipStateOf({ ...none, effective: true })).toBe('active');
    expect(membershipStateOf({ ...none, effective: true, invitation: { state: 'used' } })).toBe('active');
    // An invited masterkey: effective at the organisation from the invitation on.
    expect(membershipStateOf({ ...none, effective: true, invitation: { state: 'open' } })).toBe('invitation_pending');
    expect(membershipStateOf({ ...none, effective: true, invitation: { state: 'expired' } })).toBe('invitation_expired');
    expect(membershipStateOf({ ...none, removed: true })).toBe('access_removed');
    expect(membershipStateOf(none)).toBeNull();
  });
  it('an ended organisation membership is removed, whatever rows were left', () => {
    expect(membershipStateOf({ ...none, effective: true, membershipRemoved: true })).toBe('access_removed');
    expect(membershipStateOf({ ...none, membershipRemoved: true })).toBe('access_removed');
  });
});

describe('restoring withdrawn access (item 22, PR2 preconditions)', () => {
  const base = { subsidiaryId: 'c-1', restoredAt: null };
  it('restores a recorded standard user grant as it was', () => {
    expect(accessRestorePlan({ ...base, kind: 'assigned', role: 'standard_user', categories: ['Electricity'] })).toEqual({
      ready: true, grant: { subsidiaryId: 'c-1', kind: 'assigned', role: 'standard_user', categories: ['Electricity'] },
    });
  });
  it('restores a recorded empty category list as it was: known, not missing', () => {
    expect(accessRestorePlan({ ...base, kind: 'assigned', role: 'standard_user', categories: [] })).toEqual({
      ready: true, grant: { subsidiaryId: 'c-1', kind: 'assigned', role: 'standard_user', categories: [] },
    });
  });
  it("restores a super_admin's company row, which needs no categories", () => {
    expect(accessRestorePlan({ ...base, kind: 'assigned', role: 'super_admin', categories: [] })).toMatchObject({ ready: true });
  });
  it('never guesses what a legacy audit row did not record: it asks for it', () => {
    expect(accessRestorePlan({ ...base, kind: null, role: 'standard_user', categories: null })).toEqual({ ready: false, missing: ['kind', 'categories'] });
    expect(accessRestorePlan({ ...base, kind: 'assigned', role: null, categories: null })).toEqual({ ready: false, missing: ['role', 'categories'] });
  });
  it('offers nothing once restored', () => {
    expect(accessRestorePlan({ ...base, kind: 'assigned', role: 'standard_user', categories: ['Fuel'], restoredAt: '2026-12-05T00:00:00Z' })).toBeNull();
  });
});

describe('invitation issuances (item 19)', () => {
  const open: InvitationIssuanceFacts = {
    expiryBasis: 'issuance', issuedAt: at('2026-12-01T09:00:00Z'), expiresAt: invitationExpiresAt(at('2026-12-01T09:00:00Z')),
    usedAt: null, cancelledAt: null, supersededAt: null,
  };
  it('a new issuance is valid for seven days, to the millisecond', () => {
    expect(open.expiresAt!.toISOString()).toBe('2026-12-08T09:00:00.000Z');
    expect(invitationIssuanceState(open, at('2026-12-08T08:59:59.999Z'), 3600)).toBe('open');
    expect(invitationIssuanceState(open, at('2026-12-08T09:00:00.000Z'), 3600)).toBe('expired');
  });
  it('a legacy link keeps its Auth link lifetime: the migration extends nothing', () => {
    const legacy: InvitationIssuanceFacts = { ...open, expiryBasis: 'auth_link', expiresAt: null };
    expect(invitationIssuanceState(legacy, at('2026-12-01T09:59:59Z'), 3600)).toBe('open');
    expect(invitationIssuanceState(legacy, at('2026-12-01T10:00:00Z'), 3600)).toBe('expired');
  });
  it('use, cancellation and supersession are terminal and preclude acceptance, as expiry does', () => {
    const states = [
      invitationIssuanceState({ ...open, usedAt: at('2026-12-02T00:00:00Z') }, at('2026-12-03T00:00:00Z'), 3600),
      invitationIssuanceState({ ...open, cancelledAt: at('2026-12-02T00:00:00Z') }, at('2026-12-03T00:00:00Z'), 3600),
      invitationIssuanceState({ ...open, supersededAt: at('2026-12-02T00:00:00Z') }, at('2026-12-03T00:00:00Z'), 3600),
      invitationIssuanceState(open, at('2026-12-09T00:00:00Z'), 3600),
    ];
    expect(states).toEqual(['used', 'cancelled', 'superseded', 'expired']);
    expect(INVITATION_ISSUANCE_STATES.filter(mayAcceptInvitation)).toEqual(['open']);
  });
});

describe('notice receipts (item 18)', () => {
  const receipts = [{ kind: 'kvkk_registration' as const, version: 'placeholder-1' }];
  it('a placeholder receipt answers only its own version', () => {
    expect(receiptFor(receipts, { kind: 'kvkk_registration', version: 'placeholder-1' })).toBe(receipts[0]);
    expect(receiptFor(receipts, { kind: 'kvkk_registration', version: 'v1' })).toBeNull();
  });
  it('the registration receipt is an acknowledgement, never a consent', () => {
    expect(NOTICE_KIND_PURPOSE.kvkk_registration).toBe('acknowledgement');
  });
});

describe('review assignment routes (items 26, 27)', () => {
  it('names the queue recordApprover names, for every combination of facts', () => {
    for (const authorRole of ['masterkey', 'super_admin', 'standard_user', 'auditor', null]) {
      for (const authorDisabled of [false, true]) {
        for (const companyHasActiveSuperAdmin of [false, true]) {
          const facts = { authorRole, authorDisabled, companyHasActiveSuperAdmin };
          expect(approverOfQueue(reviewAssignmentRoute(facts).queue), JSON.stringify(facts)).toBe(recordApprover(facts));
        }
      }
    }
  });
  it('tells the fallback from a reviewer author', () => {
    expect(reviewAssignmentRoute({ authorRole: 'super_admin', authorDisabled: false, companyHasActiveSuperAdmin: true }))
      .toEqual({ queue: 'organisation_masterkeys', reason: 'author_is_organisation_reviewer' });
    expect(reviewAssignmentRoute({ authorRole: 'standard_user', authorDisabled: false, companyHasActiveSuperAdmin: false }))
      .toEqual({ queue: 'organisation_masterkeys', reason: 'no_active_company_super_admin' });
    expect(reviewAssignmentRoute({ authorRole: 'standard_user', authorDisabled: false, companyHasActiveSuperAdmin: true }))
      .toEqual({ queue: 'company_super_admins', reason: 'company_super_admin' });
  });
});

describe('year closure (item 20, K2)', () => {
  it('maps one shared reason to every named pair', () => {
    const out = expandYearClosure({
      reportingYear: 2025, scope: 'organisation',
      exclusions: [{ pairs: [{ subsidiaryId: 'c-1', category: 'Refrigerants' }, { subsidiaryId: 'c-2', category: 'Refrigerants' }], reason: '  No cooling equipment ' }],
    });
    expect(out).toEqual({ ok: true, rows: [
      { subsidiaryId: 'c-1', category: 'Refrigerants', reason: 'No cooling equipment' },
      { subsidiaryId: 'c-2', category: 'Refrigerants', reason: 'No cooling equipment' },
    ] });
  });
  it("refuses, for a company's closure, an exclusion of another company", () => {
    const out = expandYearClosure({
      reportingYear: 2025, scope: 'company', subsidiaryId: 'c-1',
      exclusions: [{ pairs: [{ subsidiaryId: 'c-1', category: 'Fuel' }, { subsidiaryId: 'c-2', category: 'Fuel' }], reason: 'No generator' }],
    });
    expect(out).toEqual({ ok: false, problems: [{ code: 'pair_outside_scope', subsidiaryId: 'c-2', category: 'Fuel' }] });
  });
  it('refuses a scope without its company, a blank reason, an unknown category and a pair named twice', () => {
    const out = expandYearClosure({
      reportingYear: 2025, scope: 'company',
      exclusions: [
        { pairs: [{ subsidiaryId: 'c-1', category: 'Fuel' }], reason: ' ' },
        { pairs: [{ subsidiaryId: 'c-1', category: 'Fuel' }, { subsidiaryId: 'c-1', category: 'Waste' as never }], reason: 'x' },
      ],
    });
    expect(out).toEqual({ ok: false, problems: [
      { code: 'scope_company_missing' },
      { code: 'reason_blank', group: 0 },
      { code: 'pair_repeated', subsidiaryId: 'c-1', category: 'Fuel' },
      { code: 'category_unknown', group: 1, category: 'Waste' },
    ] });
  });
});

describe('tree actions (item 26), from the capabilities', () => {
  const company = { kind: 'company' as const, id: 'c-1', parentId: 'root' };
  const location = { kind: 'location' as const, id: 'l-1', parentId: 'c-1' };
  const organisation = { kind: 'organisation' as const, id: 'o', parentId: null };
  it('gives a masterkey the structure and the people', () => {
    const mk = { role: 'masterkey' as const, companyIds: [] };
    expect(treeActionsFor(mk, organisation)).toEqual(['add_company', 'manage_people']);
    expect(treeActionsFor(mk, company)).toEqual(['add_company', 'add_location', 'rename', 'move', 'retire', 'manage_people']);
    expect(treeActionsFor(mk, location)).toEqual(['rename', 'move', 'retire']);
  });
  it('gives a super_admin additions and its people in its own companies — never a rename, a move or a retirement (item 26)', () => {
    const sa = { role: 'super_admin' as const, companyIds: ['c-1'] };
    expect(treeActionsFor(sa, company)).toEqual(['add_company', 'add_location', 'manage_people']);
    expect(treeActionsFor(sa, location)).toEqual([]);
    expect(treeActionsFor(sa, organisation)).toEqual([]);
    expect(treeActionsFor({ role: 'super_admin', companyIds: ['c-2'] }, company)).toEqual([]);
    expect(treeActionsFor({ role: 'super_admin', companyIds: ['c-2'] }, location)).toEqual([]);
  });
  it('gives a read-only auditor and a standard user no action, user administration included', () => {
    for (const role of ['auditor', 'standard_user'] as const) {
      for (const node of [company, organisation, location]) {
        expect(treeActionsFor({ role, companyIds: ['c-1'] }, node)).toEqual([]);
      }
    }
  });
});

describe('bulk eligibility (item 29)', () => {
  it('tells a final zero from an unanswered file and a sendable one', () => {
    const unanswered: BulkEligibilityDTO = { state: 'unresolved', sourceRows: 1871, pendingValues: 1, values: [] };
    const none: BulkEligibilityDTO = { state: 'eligible', sourceRows: 1871, rows: 0, notTaken: [{ reason: 'outside_access', rows: 1871 }], values: [] };
    const some: BulkEligibilityDTO = { state: 'eligible', sourceRows: 1871, rows: 12, notTaken: [], values: [] };
    expect([unanswered, none, some].map(mayProceedToPreview)).toEqual([false, false, true]);
  });
  it('types an inaccessible same-organisation match without its identity, a foreign-only name as unknown, and an authorised exact match', () => {
    const fixtures: BulkEligibilityValueDTO[] = [
      { key: 'sinamaci holding', name: 'SINAMACI HOLDİNG', rows: 1871, mark: 'outside_access', target: null, label: null },
      { key: 'xeno', name: 'XENO A.Ş.', rows: 3, mark: 'unknown', target: null, label: null },
      { key: 'acme trade', name: 'Acme Trade', rows: 40, mark: 'recognised', target: { subsidiaryId: 'c-1', locationId: null }, label: 'Acme Trade' },
    ];
    expect(fixtures.filter((f) => f.target !== null).map((f) => f.mark)).toEqual(['recognised']);
  });
});

describe('package summary (item 25)', () => {
  it('holds a 6,000-row package as summary lines, with no source-row array', () => {
    const line = (rows: number, litres: string | null, tCo2e: number | null) => ({ rows, litres: { quantity: litres, unit: 'L' }, tCo2e });
    const summary: FuelPackageSummaryDTO = {
      fuelBatchId: 'b-1', unit: 'L',
      byPeriodAndFuel: [
        { year: 2025, month: 1, fuel: 'diesel', ...line(5000, '100000', 268.1) },
        // An annual-only row stays annual.
        { year: 2025, month: null, fuel: 'petrol', ...line(1000, '20000', 46.2) },
      ],
      byUsage: [{ usage: 'on_road', ...line(5600, '110000', 290) }, { usage: 'off_road', ...line(400, '10000', 24.3) }],
      byLocation: [],
      unitNumberRows: line(400, '10000', 24.3),
      notTaken: [{ reason: 'total_row', rows: 2 }],
      sourceVersusSent: { source: { quantity: '120500', unit: 'L' }, sent: { quantity: '120000', unit: 'L' } },
      total: line(6000, '120000', 314.3),
    };
    expect(Object.values(summary).some((v) => Array.isArray(v) && v.length > 100)).toBe(false);
    expect(summary.byPeriodAndFuel.reduce((n, l) => l.rows === null ? NaN : n + l.rows, 0)).toBe(summary.total.rows);
  });
  it('expresses an unavailable historical figure apart from a measured zero, keeping what is known', () => {
    const legacy: FuelPackageSummaryDTO['total'] = { rows: 120, litres: { quantity: null, unit: 'L' }, tCo2e: null };
    const zero: FuelPackageSummaryDTO['total'] = { rows: 0, litres: { quantity: '0', unit: 'L' }, tCo2e: 0 };
    expect([legacy.litres.quantity, legacy.tCo2e, legacy.rows]).toEqual([null, null, 120]);
    expect([zero.litres.quantity, zero.tCo2e]).toEqual(['0', 0]);
  });
  it('withholds the upload-wide total and sibling companies from a restricted reviewer', () => {
    const restricted: BulkUploadSummaryDTO = {
      uploadId: 'u-1', unit: 'L', excluded: [{ reason: 'repeat', rows: 4 }], uploadTotal: null, withheld: 2,
      companies: [{ subsidiaryId: 'c-1', packages: 1, total: { rows: 10, litres: { quantity: '500', unit: 'L' }, tCo2e: 1.3 } }],
    };
    expect([restricted.uploadTotal, restricted.withheld, restricted.companies.length]).toEqual([null, 2, 1]);
  });
});
