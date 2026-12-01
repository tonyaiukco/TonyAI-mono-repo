import { describe, expect, it } from 'vitest';
import { makeAuditor, makeMasterkey, makeSuperAdmin } from '../../test/helpers';
import { normaliseRecordFilters, recordFilterWhere } from './record-page';

/**
 * phase3 design D3 and D6: the records list shows the company a masterkey or
 * an auditor selected; a masterkey's own queue (`queue=masterkey`) shows the
 * organisation whatever is selected, and the flag widens nothing for anyone else.
 */

const ROOT = 'root';
const A = 'sub-a';
const B = 'sub-b';
const ORG_WIDE = [ROOT, A, B];

const listed = (where: ReturnType<typeof recordFilterWhere>) => (where === null ? null : where.subsidiaryId);

describe('recordFilterWhere — the selected company (phase3 D3)', () => {
  const viewingB = makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: B });

  it('a masterkey or an auditor with B selected lists B only', () => {
    expect(listed(recordFilterWhere(viewingB, normaliseRecordFilters({})))).toEqual({ in: [B] });
    const auditor = makeAuditor({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: B });
    expect(listed(recordFilterWhere(auditor, normaliseRecordFilters({})))).toEqual({ in: [B] });
  });

  it('with no selection lists the whole organisation', () => {
    const noView = makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: null });
    expect(listed(recordFilterWhere(noView, normaliseRecordFilters({})))).toEqual({ in: ORG_WIDE });
  });

  it('an explicitly requested A while viewing B is the empty set', () => {
    expect(recordFilterWhere(viewingB, normaliseRecordFilters({ subsidiaryId: A }))).toBeNull();
  });

  it('a company role is unaffected: its granted companies, and A when requested', () => {
    const superAdmin = makeSuperAdmin({ accessibleSubsidiaryIds: [A, B] });
    expect(listed(recordFilterWhere(superAdmin, normaliseRecordFilters({})))).toEqual({ in: [A, B] });
    expect(listed(recordFilterWhere(superAdmin, normaliseRecordFilters({ subsidiaryId: A })))).toEqual({ in: [A] });
  });
});

describe('recordFilterWhere — the masterkey queue (phase3 D6)', () => {
  it('normalises only queue=masterkey; the company queue is the default', () => {
    expect(normaliseRecordFilters({ queue: 'masterkey' })).toMatchObject({ queue: 'masterkey' });
    expect(normaliseRecordFilters({ queue: 'company' }).queue).toBeUndefined();
    expect(normaliseRecordFilters({}).queue).toBeUndefined();
  });

  it('a masterkey viewing B reads the organisation in its own queue', () => {
    const viewingB = makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: B });
    expect(listed(recordFilterWhere(viewingB, normaliseRecordFilters({ queue: 'masterkey' })))).toEqual({ in: ORG_WIDE });
    // A requested company still narrows the queue, inside the caller's access.
    expect(listed(recordFilterWhere(viewingB, normaliseRecordFilters({ queue: 'masterkey', subsidiaryId: A })))).toEqual({ in: [A] });
  });

  it('the flag from a super_admin or an auditor does not lift the view', () => {
    // A view on a super_admin is never set by the guard; set here to prove the flag alone cannot widen.
    const superAdmin = makeSuperAdmin({ accessibleSubsidiaryIds: [A, B], viewSubsidiaryId: B });
    expect(listed(recordFilterWhere(superAdmin, normaliseRecordFilters({ queue: 'masterkey' })))).toEqual({ in: [B] });
    const auditor = makeAuditor({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: B });
    expect(listed(recordFilterWhere(auditor, normaliseRecordFilters({ queue: 'masterkey' })))).toEqual({ in: [B] });
  });

  it('a super_admin with no view asking queue=masterkey reads exactly its company queue', () => {
    const superAdmin = makeSuperAdmin({ accessibleSubsidiaryIds: [A, B] });
    expect(recordFilterWhere(superAdmin, normaliseRecordFilters({ queue: 'masterkey' })))
      .toEqual(recordFilterWhere(superAdmin, normaliseRecordFilters({})));
  });
});
