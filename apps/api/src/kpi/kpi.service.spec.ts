import { describe, it, expect, beforeEach } from 'vitest';
import { KpiService } from './kpi.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  createPrismaMock,
  makeSubsidiary,
  makeAuditor,
  makeMasterkey,
  makeStandardUser,
  makeSuperAdmin,
  type PrismaMock,
} from '../../test/helpers';

describe('KpiService.summary', () => {
  let prisma: PrismaMock;
  let service: KpiService;

  beforeEach(() => {
    prisma = createPrismaMock();
    prisma.location.count.mockResolvedValue(0);
    service = new KpiService(prisma as unknown as PrismaService);
  });

  it('scopes the queries to the caller\'s accessible subsidiary ids', async () => {
    const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] });
    prisma.subsidiary.findMany.mockResolvedValue([]);

    await service.summary(user);

    expect(prisma.subsidiary.findMany).toHaveBeenCalledWith({
      // Only nodes that hold records (inc26-group-tree): no sector group, no associate.
      where: { id: { in: ['sub-1', 'sub-2'] }, ...{ nodeType: { not: 'sector_group' }, control: 'controlled' } },
      select: { reportingStatus: true, geographyCode: true },
    });
    expect(prisma.location.count).toHaveBeenCalledWith({
      where: { subsidiaryId: { in: ['sub-1', 'sub-2'] }, subsidiary: { nodeType: { not: 'sector_group' }, control: 'controlled' } },
    });
  });

  it('counts locations across the accessible subsidiaries', async () => {
    const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] });
    prisma.subsidiary.findMany.mockResolvedValue([]);
    prisma.location.count.mockResolvedValue(7);

    const kpi = await service.summary(user);

    expect(kpi.totalLocations).toBe(7);
  });

  it('counts total/active/pending and breaks down geography (known input -> known output)', async () => {
    const user = makeMasterkey();
    prisma.subsidiary.findMany.mockResolvedValue([
      makeSubsidiary({ reportingStatus: 'active', geographyCode: 'UK' }),
      makeSubsidiary({ reportingStatus: 'active', geographyCode: 'UK' }),
      makeSubsidiary({ reportingStatus: 'pending', geographyCode: 'TR' }),
      makeSubsidiary({ reportingStatus: 'inactive', geographyCode: 'EU' }),
      makeSubsidiary({ reportingStatus: 'pending', geographyCode: 'UK' }),
    ]);

    const kpi = await service.summary(user);

    expect(kpi.totalSubsidiaries).toBe(5);
    expect(kpi.activeSubsidiaries).toBe(2);
    expect(kpi.pendingSubsidiaries).toBe(2);
    // inactive is neither active nor pending — verify it is not miscounted
    expect(kpi.activeSubsidiaries + kpi.pendingSubsidiaries).toBe(4);

    const breakdown = Object.fromEntries(
      kpi.geographyBreakdown.map((g) => [g.geographyCode, g.count]),
    );
    expect(breakdown).toEqual({ UK: 3, TR: 1, EU: 1 });
  });

  it('returns all-zero KPIs for an empty accessible set', async () => {
    const user = makeStandardUser({ accessibleSubsidiaryIds: [] });
    prisma.subsidiary.findMany.mockResolvedValue([]);

    const kpi = await service.summary(user);

    expect(kpi).toEqual({
      totalSubsidiaries: 0,
      activeSubsidiaries: 0,
      pendingSubsidiaries: 0,
      totalLocations: 0,
      geographyBreakdown: [],
    });
  });

  it('reflects tenant scope: a standard user only sees their own subset counts', async () => {
    // A standard user can see 2 of the org's subsidiaries — KPIs must reflect
    // only those, never the full org.
    const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] });
    prisma.subsidiary.findMany.mockResolvedValue([
      makeSubsidiary({ reportingStatus: 'active', geographyCode: 'UK' }),
      makeSubsidiary({ reportingStatus: 'pending', geographyCode: 'TR' }),
    ]);

    const kpi = await service.summary(user);

    expect(kpi.totalSubsidiaries).toBe(2);
    expect(kpi.activeSubsidiaries).toBe(1);
    expect(kpi.pendingSubsidiaries).toBe(1);
  });

  it('scopes a super_admin to its granted companies only — it is not an organisation-wide reader', async () => {
    const user = makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-2'] });
    prisma.subsidiary.findMany.mockResolvedValue([]);

    await service.summary(user);

    expect(prisma.subsidiary.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['sub-2'] }, ...{ nodeType: { not: 'sector_group' }, control: 'controlled' } });
    expect(prisma.location.count.mock.calls[0][0].where).toEqual({ subsidiaryId: { in: ['sub-2'] }, subsidiary: { nodeType: { not: 'sector_group' }, control: 'controlled' } });
  });

  describe('the selected company (phase3 design D3)', () => {
    const ORG_WIDE = ['root', 'sub-a', 'sub-b'];
    const readIds = () => [
      prisma.subsidiary.findMany.mock.calls[0][0].where.id,
      prisma.location.count.mock.calls[0][0].where.subsidiaryId,
    ];

    beforeEach(() => prisma.subsidiary.findMany.mockResolvedValue([]));

    it('a masterkey or an auditor with B selected reads B only', async () => {
      await service.summary(makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: 'sub-b' }));
      expect(readIds()).toEqual([{ in: ['sub-b'] }, { in: ['sub-b'] }]);
      prisma.subsidiary.findMany.mockClear();
      prisma.location.count.mockClear();
      await service.summary(makeAuditor({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: 'sub-b' }));
      expect(readIds()).toEqual([{ in: ['sub-b'] }, { in: ['sub-b'] }]);
    });

    it('with no selection (the root company) reads the whole organisation', async () => {
      await service.summary(makeMasterkey({ accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: null }));
      expect(readIds()).toEqual([{ in: ORG_WIDE }, { in: ORG_WIDE }]);
    });

    it('a company role (no view) reads its granted companies, unchanged', async () => {
      await service.summary(makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-a', 'sub-b'] }));
      expect(readIds()).toEqual([{ in: ['sub-a', 'sub-b'] }, { in: ['sub-a', 'sub-b'] }]);
    });
  });
});
