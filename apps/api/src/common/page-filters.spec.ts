import { describe, expect, it } from 'vitest';
import { makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin } from '../../test/helpers';
import { readsMasterkeyQueue, scopedSubsidiaryIds, viewedSubsidiaryIds } from './page-filters';

/**
 * phase3 design D3: an organisation-wide role views one company at a time on
 * the company screens' lists; the masterkey queue (D6) ignores the view.
 */

const ROOT = 'root';
const A = 'sub-a';
const B = 'sub-b';
const ORG_WIDE = [ROOT, A, B];

describe('viewedSubsidiaryIds', () => {
  it('a masterkey or an auditor with company B selected views B only', () => {
    expect(viewedSubsidiaryIds(makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: B }))).toEqual([B]);
    expect(viewedSubsidiaryIds(makeAuditor({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: B }))).toEqual([B]);
  });

  it('no selection (null or absent) is the whole organisation', () => {
    expect(viewedSubsidiaryIds(makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: null }))).toEqual(ORG_WIDE);
    expect(viewedSubsidiaryIds(makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE }))).toEqual(ORG_WIDE);
  });

  it('a view never widens access: a company outside the accessible set views nothing', () => {
    expect(viewedSubsidiaryIds(makeMasterkey({ accessibleSubsidiaryIds: [A], viewSubsidiaryId: 'foreign' }))).toEqual([]);
  });

  it('returns a copy, never the caller\'s own array', () => {
    const user = makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE });
    const viewed = viewedSubsidiaryIds(user);
    viewed.pop();
    expect(user.accessibleSubsidiaryIds).toEqual(ORG_WIDE);
  });

  it('a company role (no view) is its granted companies, unchanged', () => {
    expect(viewedSubsidiaryIds(makeSuperAdmin({ accessibleSubsidiaryIds: [A, B] }))).toEqual([A, B]);
    expect(viewedSubsidiaryIds(makeStandardUser({ accessibleSubsidiaryIds: [A] }))).toEqual([A]);
  });
});

describe('scopedSubsidiaryIds', () => {
  const viewingB = makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: B });

  it('with applyView: viewing B lists B; an explicitly requested A is empty; B requested is B', () => {
    expect(scopedSubsidiaryIds(viewingB, undefined, { applyView: true })).toEqual([B]);
    expect(scopedSubsidiaryIds(viewingB, A, { applyView: true })).toEqual([]);
    expect(scopedSubsidiaryIds(viewingB, B, { applyView: true })).toEqual([B]);
  });

  it('without applyView (the default) the view is ignored: the organisation, and A when requested', () => {
    expect(scopedSubsidiaryIds(viewingB, undefined)).toEqual(ORG_WIDE);
    expect(scopedSubsidiaryIds(viewingB, A)).toEqual([A]);
  });

  it('with applyView and no selection: the whole organisation', () => {
    const noView = makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: null });
    expect(scopedSubsidiaryIds(noView, undefined, { applyView: true })).toEqual(ORG_WIDE);
  });

  it('a company role is unaffected by applyView', () => {
    const superAdmin = makeSuperAdmin({ accessibleSubsidiaryIds: [A, B] });
    expect(scopedSubsidiaryIds(superAdmin, undefined, { applyView: true })).toEqual([A, B]);
    expect(scopedSubsidiaryIds(superAdmin, A, { applyView: true })).toEqual([A]);
  });
});

describe('readsMasterkeyQueue', () => {
  it('is true only for a masterkey asking queue=masterkey', () => {
    expect(readsMasterkeyQueue(makeMasterkey(), 'masterkey')).toBe(true);
    expect(readsMasterkeyQueue(makeMasterkey(), 'company')).toBe(false);
    expect(readsMasterkeyQueue(makeMasterkey(), undefined)).toBe(false);
    expect(readsMasterkeyQueue(makeSuperAdmin(), 'masterkey')).toBe(false);
    expect(readsMasterkeyQueue(makeAuditor(), 'masterkey')).toBe(false);
    expect(readsMasterkeyQueue(makeStandardUser(), 'masterkey')).toBe(false);
  });
});
