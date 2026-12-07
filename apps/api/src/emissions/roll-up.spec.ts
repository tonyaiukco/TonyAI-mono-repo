import { undeclaredInventoryWhere } from '../../test/fixtures/company-declaration';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmissionsService } from './emissions.service';
import type { PrismaService } from '../prisma/prisma.service';
import { makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin } from '../../test/helpers';

/** GET /emissions/roll-up (inc26-group-tree, task 5.3, INC-2.6 §5.2). DB-free. */

const node = (id: string, parentId: string | null, nodeType: string, control = 'controlled') => ({ id, parentId, nodeType, control });
const release = (id: string, status: string) => ({ id, publisher: 'p', title: 't', edition: 'e', ordinal: 1, status, sourceUrl: null, licence: null, publishedAt: null, gwpSet: null });
/** A figure from a factor of the release given — authoritative unless said otherwise. */
const snapshot = (tCo2e: number, factorRelease = release('auth', 'authoritative')) => ({
  tCo2e, factorId: `f-${tCo2e}`, factorValue: 1, factorUnit: 'kgCO2e/kWh', methodology: 'm', source: 's', version: 'e',
  geographyCode: 'TR', snapshotSchema: 2, activityType: 'grid_electricity', gas: 'CO2e', gasCoverage: 'all_ghg',
  calorificBasis: 'not_applicable', scope2Method: 'location', dataYear: 2025, yearPolicy: 'exact', factorRelease, conversion: null,
});
const record = (subsidiaryId: string, scope: number, tCo2e: number, category = scope === 1 ? 'Natural Gas' : scope === 2 ? 'Electricity' : 'Business Travel') => ({
  subsidiaryId, scope, category, reportingYear: 2026, reportingPeriod: 'annual', periodValue: 'Annual',
  calculation: snapshot(tCo2e),
});
const t = (scope1: number, scope2 = 0, nonAuthoritativeRecordCount = 0, uncalculatedRecordCount = 0) => ({ scope1, scope2, total: scope1 + scope2, nonAuthoritativeRecordCount, uncalculatedRecordCount });

// The spec's example: holding H 5 t, company A under it 10 t, child company B under A 3 t
// (and 4 t of Scope 3 that changes nothing); a sector group G holding company C 7 t; an
// associate X under the root.
const TREE = [
  node('H', null, 'holding'),
  node('A', 'H', 'company'),
  node('B', 'A', 'child_company'),
  node('G', 'H', 'sector_group'),
  node('C', 'G', 'company'),
  node('X', 'H', 'company', 'associate'),
];
const RECORDS = [record('H', 1, 5), record('A', 2, 10), record('B', 1, 3), record('B', 3, 4), record('C', 1, 2), record('C', 2, 5)];

function build() {
  const prisma = {
    boundaryDeclaration: { findMany: vi.fn().mockResolvedValue([]) },
    subsidiary: { findMany: vi.fn() },
    activityRecord: { findMany: vi.fn() },
    factorRelease: { findMany: vi.fn().mockResolvedValue([]) },
    // One snapshot for the tree, its records and the releases (owner's fourth review).
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  return { prisma, service: new EmissionsService(prisma as unknown as PrismaService) };
}

describe('EmissionsService.rollUp', () => {
  let w: ReturnType<typeof build>;
  beforeEach(() => {
    w = build();
  });

  it('carries the not-authoritative count up the tree, Scope 1 and 2 only, as the main total counts it (owner review of WP7, P1)', async () => {
    w.prisma.subsidiary.findMany.mockResolvedValue(TREE);
    w.prisma.activityRecord.findMany.mockResolvedValue([
      record('H', 1, 5),
      // A placeholder factor under the child company…
      { ...record('B', 2, 3), calculation: snapshot(3, release('demo', 'placeholder')) },
      // …a release withdrawn since, on the company…
      { ...record('A', 2, 10), calculation: snapshot(10, release('gone', 'authoritative')) },
      // …and a Scope 3 placeholder, outside these figures.
      { ...record('B', 3, 4), calculation: snapshot(4, release('demo', 'placeholder')) },
    ]);
    w.prisma.factorRelease.findMany.mockResolvedValue([{ id: 'gone' }]);
    const rows = new Map((await w.service.rollUp(makeMasterkey({ accessibleSubsidiaryIds: TREE.map((n) => n.id) }), { reportingYear: 2026 }))
      .rows.map((r) => [r.subsidiaryId, r]));
    expect(rows.get('B')?.own).toEqual(t(0, 3, 1));
    expect(rows.get('A')?.own).toEqual(t(0, 10, 1));
    expect(rows.get('A')?.rollUp).toEqual(t(0, 13, 2));
    expect(rows.get('H')?.own).toEqual(t(5, 0, 0));
    expect(rows.get('H')?.rollUp).toEqual(t(5, 13, 2));
  });

  /** The tree and the records a caller reads: what the database would answer within `ids`. */
  function readable(ids: string[]) {
    w.prisma.subsidiary.findMany.mockResolvedValue(TREE.filter((n) => ids.includes(n.id)));
    w.prisma.activityRecord.findMany.mockResolvedValue(RECORDS.filter((r) => ids.includes(r.subsidiaryId)));
  }

  it('reads own plus the children for a masterkey: 5 / 10 / 3 → 18, and the sector group sums its company', async () => {
    readable(TREE.map((n) => n.id));
    const { rows } = await w.service.rollUp(makeMasterkey({ accessibleSubsidiaryIds: TREE.map((n) => n.id) }), { reportingYear: 2026 });
    const by = Object.fromEntries(rows.map((r) => [r.subsidiaryId, r]));
    expect(by.B).toMatchObject({ own: t(3), rollUp: t(3) });
    expect(by.A).toMatchObject({ own: t(0, 10), rollUp: t(3, 10) });
    expect(by.C).toMatchObject({ own: t(2, 5), rollUp: t(2, 5) });
    expect(by.G).toMatchObject({ own: null, rollUp: t(2, 5) });
    expect(by.X).toMatchObject({ own: null, rollUp: null, control: 'associate' });
    // The root agrees with the main total (Scope 1 + 2: 5 + 10 + 3 + 7), and Scope 3 changes nothing.
    expect(by.H).toMatchObject({ parentId: null, nodeType: 'holding', own: t(5), rollUp: t(10, 15) });
    expect(by.H.rollUp!.total).toBe(25);
  });

  it('reads the counted statuses of the year, within the record scope, for the accessible set only', async () => {
    readable(['A']);
    await w.service.rollUp(makeStandardUser({ accessibleSubsidiaryIds: ['A'], categoryGrants: { A: ['Electricity'] } }), { reportingYear: 2026 });
    const where = w.prisma.activityRecord.findMany.mock.calls[0][0].where;
    expect(where.subsidiaryId).toEqual({ in: ['A'] });
    expect(where.reportingYear).toBe(2026);
    expect(where.status).toEqual({ in: ['submitted', 'under_review', 'approved', 'locked'] });
    expect(where.AND).toHaveLength(2);
    expect(where.AND[1]).toEqual(undeclaredInventoryWhere);
    // …and in the reader's own organisation, for the nodes and the records (owner's fifth review, P2).
    expect(w.prisma.subsidiary.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['A'] }, organisationId: 'org-1' });
    expect(where.subsidiary).toEqual({ organisationId: 'org-1' });
    // Scope 1 and 2 only, before the row budget; one REPEATABLE READ snapshot
    // for the tree, the records and the releases (owner's fourth review, P2).
    expect(where.scope).toEqual({ in: [1, 2] });
    expect(w.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: 'RepeatableRead' }));
  });

  it("a super_admin granted a parent only: the parent reads its own figure, and nothing refers to the child", async () => {
    readable(['A']);
    const res = await w.service.rollUp(makeSuperAdmin({ accessibleSubsidiaryIds: ['A'] }), { reportingYear: 2026 });
    expect(res.rows).toEqual([
      { subsidiaryId: 'A', parentId: null, nodeType: 'company', control: 'controlled', own: t(0, 10), rollUp: t(0, 10) },
    ]);
    expect(JSON.stringify(res)).not.toMatch(/"B"|"H"/);
  });

  it('a super_admin granted both: A rolls up B, and B names A as its parent', async () => {
    readable(['A', 'B']);
    const { rows } = await w.service.rollUp(makeSuperAdmin({ accessibleSubsidiaryIds: ['A', 'B'] }), { reportingYear: 2026 });
    const by = Object.fromEntries(rows.map((r) => [r.subsidiaryId, r]));
    expect(by.A).toMatchObject({ parentId: null, rollUp: t(3, 10) });
    expect(by.B).toMatchObject({ parentId: 'A', rollUp: t(3) });
  });

  it('answers an empty set with no rows, reading nothing', async () => {
    const res = await w.service.rollUp(makeSuperAdmin({ accessibleSubsidiaryIds: [] }), { reportingYear: 2026 });
    expect(res).toEqual({ reportingYear: 2026, rows: [] });
    expect(w.prisma.subsidiary.findMany).not.toHaveBeenCalled();
    expect(w.prisma.activityRecord.findMany).not.toHaveBeenCalled();
  });

  it('adds nothing for a record with no figure, as the main total does — and counts it, up the tree, Scope 1 and 2 only (owner review of WP7, P2)', async () => {
    w.prisma.subsidiary.findMany.mockResolvedValue([node('H', null, 'holding'), node('A', 'H', 'company')]);
    const none = (subsidiaryId: string, scope: number) => ({
      ...record(subsidiaryId, scope, 0),
      calculation: { category: 'Electricity', scope, inputValue: 1, inputUnit: 'kWh', reasonCode: 'no_emission_factor', reason: 'r' },
    });
    w.prisma.activityRecord.findMany.mockResolvedValue([record('H', 2, 10), none('H', 2), none('A', 1), none('A', 1), none('A', 3)]);
    const rows = new Map((await w.service.rollUp(makeMasterkey({ accessibleSubsidiaryIds: ['H', 'A'] }), { reportingYear: 2026 })).rows.map((r) => [r.subsidiaryId, r]));
    // A's records all lack a figure: not a measured zero.
    expect(rows.get('A')?.own).toEqual(t(0, 0, 0, 2));
    expect(rows.get('H')?.own).toEqual(t(0, 10, 0, 1));
    expect(rows.get('H')?.rollUp).toEqual(t(0, 10, 0, 3));
  });

  describe('the selected company (phase3 design D3)', () => {
    const ALL = TREE.map((n) => n.id);
    /** What the database answers within the ids each query names. */
    beforeEach(() => {
      w.prisma.subsidiary.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => TREE.filter((n) => where.id.in.includes(n.id)));
      w.prisma.activityRecord.findMany.mockImplementation(async ({ where }: { where: { subsidiaryId: { in: string[] } } }) =>
        RECORDS.filter((r) => where.subsidiaryId.in.includes(r.subsidiaryId)));
    });
    const ids = (res: Awaited<ReturnType<typeof w.service.rollUp>>) => res.rows.map((r) => r.subsidiaryId);

    it('a masterkey or an auditor with A selected reads A alone, as a root with its own figure', async () => {
      const res = await w.service.rollUp(makeMasterkey({ accessibleSubsidiaryIds: ALL, viewSubsidiaryId: 'A' }), { reportingYear: 2026 });
      expect(res.rows).toEqual([{ subsidiaryId: 'A', parentId: null, nodeType: 'company', control: 'controlled', own: t(0, 10), rollUp: t(0, 10) }]);
      expect(w.prisma.activityRecord.findMany.mock.calls[0][0].where.subsidiaryId).toEqual({ in: ['A'] });
      const auditor = await w.service.rollUp(makeAuditor({ accessibleSubsidiaryIds: ALL, viewSubsidiaryId: 'A' }), { reportingYear: 2026 });
      expect(ids(auditor)).toEqual(['A']);
    });

    it('with no selection (the root company) reads the group: the root agrees with the main total', async () => {
      const res = await w.service.rollUp(makeMasterkey({ accessibleSubsidiaryIds: ALL, viewSubsidiaryId: null }), { reportingYear: 2026 });
      expect(ids(res).sort()).toEqual([...ALL].sort());
      expect(res.rows.find((r) => r.subsidiaryId === 'H')!.rollUp!.total).toBe(25);
    });

    it('a company role (no view) reads its granted companies, unchanged', async () => {
      const res = await w.service.rollUp(makeSuperAdmin({ accessibleSubsidiaryIds: ['A', 'B'] }), { reportingYear: 2026 });
      expect(ids(res).sort()).toEqual(['A', 'B']);
    });
  });
});
