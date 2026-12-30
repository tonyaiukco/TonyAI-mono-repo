import { QueryTooBroadError } from '../common/api-error';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import { IntensityService } from './intensity.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmissionsService } from '../emissions/emissions.service';
import type { RequestUser } from '../auth/auth.types';
import { makeAuditor, makeStandardUser, makeSuperAdmin } from '../../test/helpers';

import { AuditService } from '../audit/audit.service';

/**
 * Audit writes go through the shared AuditService. A single shared spy lets the
 * specs assert WHAT was audited; the row shape it stamps (actor role +
 * organisation) is covered by audit.service.spec.ts.
 */
const audit = { record: vi.fn() };
const auditMock = () => audit as unknown as AuditService;

const now = new Date('2026-01-01T00:00:00.000Z');

function makeDenominator(overrides: Record<string, unknown> = {}) {
  return {
    id: 'den-1',
    subsidiaryId: 'sub-1',
    year: 2024,
    metric: 'revenue',
    value: 320,
    unit: 'M EUR',
    createdBy: 'admin-1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createPrismaMock() {
  const tx = {
    subsidiaryDenominator: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    tx,
    // The reporting set (inc26-group-tree): by default every id asked holds
    // records; a case that has a closed node says so.
    subsidiary: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id }))),
    },
    subsidiaryDenominator: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
    },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
}
type PrismaMock = ReturnType<typeof createPrismaMock>;

const admin: RequestUser = {
  id: 'admin-1',
  role: 'masterkey',
  accessibleSubsidiaryIds: ['sub-1', 'sub-2'],
} as RequestUser;

const entry: RequestUser = {
  id: 'entry-1',
  role: 'standard_user',
  accessibleSubsidiaryIds: ['sub-1'],
} as RequestUser;

const createInput = {
  subsidiaryId: 'sub-1',
  year: 2024,
  metric: 'revenue' as const,
  value: 320,
  unit: 'M EUR',
};

const NO_SCOPE3 = { calculatedRecordCount: 0, uncalculatedRecordCount: 0, nonAuthoritativeRecordCount: 0 };
const summaryOf = (total: number, uncalculatedRecordCount = 0) => ({
  totals: { total },
  uncalculatedRecordCount,
  calculatedRecordCount: 1,
  nonAuthoritativeRecordCount: 0,
  scope3Records: NO_SCOPE3,
});

describe('IntensityService', () => {
  let prisma: PrismaMock;
  let emissions: { summary: ReturnType<typeof vi.fn> };
  let service: IntensityService;

  beforeEach(() => {

    audit.record.mockClear();
    prisma = createPrismaMock();
    emissions = { summary: vi.fn() };
    service = new IntensityService(
      prisma as unknown as PrismaService,
      emissions as unknown as EmissionsService,
      auditMock(),
    );
  });

  it('a denominator page is tenant-scoped, ordered year DESC, metric ASC, id ASC, and fetches one row more', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([makeDenominator()]);
    const page = await service.listDenominatorPage(admin, { year: 2024, limit: 10 });
    expect(prisma.subsidiaryDenominator.findMany).toHaveBeenCalledWith({
      where: { subsidiaryId: { in: ['sub-1', 'sub-2'] }, year: 2024 },
      orderBy: [{ year: 'desc' }, { metric: 'asc' }, { id: 'asc' }],
      take: 11,
    });
    expect(page).toMatchObject({ limit: 10, nextCursor: null });
  });

  it.each([
    ['subsidiaryId', { subsidiaryId: undefined }],
    ['year', { year: 2023 }],
  ])('a denominator cursor is bound to %s (qa-auditor P2-1)', async (_label, change) => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValueOnce(
      [1, 2].map((n) => makeDenominator({ id: `00000000-0000-4000-8000-00000000000${n}` })),
    );
    const base = { subsidiaryId: 'sub-1', year: 2024 };
    const { nextCursor } = await service.listDenominatorPage(admin, { ...base, limit: 1 });
    await expect(service.listDenominatorPage(admin, { ...base, ...change, limit: 1, cursor: nextCursor! })).rejects.toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'validation_failed' }) }),
    );
  });

  it('a denominator page for an inaccessible subsidiary is empty without a query', async () => {
    const page = await service.listDenominatorPage({ ...admin, accessibleSubsidiaryIds: ['sub-1'] }, { subsidiaryId: 'sub-9' });
    expect(page).toEqual({ items: [], limit: 50, nextCursor: null });
    expect(prisma.subsidiaryDenominator.findMany).not.toHaveBeenCalled();
  });

  it('createDenominator is forbidden for non-masterkey', async () => {
    await expect(
      service.createDenominator(entry, createInput),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each([
    ['a scoped super_admin, even in its granted company', makeSuperAdmin()],
    ['an auditor', makeAuditor()],
    ['a standard_user', entry],
  ])('refuses %s every denominator write before reading anything (intensity.write)', async (_who, user) => {
    prisma.subsidiaryDenominator.findUnique.mockResolvedValue({ id: 'den-1', subsidiaryId: 'sub-1' });
    for (const write of [
      () => service.createDenominator(user, createInput),
      () => service.updateDenominator(user, 'den-1', { value: 1 }),
      () => service.removeDenominator(user, 'den-1'),
    ]) {
      const e = await write().catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect((e as Error).message).toBe('Only a masterkey may manage intensity denominators');
    }
    expect(prisma.subsidiaryDenominator.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('createDenominator rejects a subsidiary outside the accessible set (404)', async () => {
    await expect(
      service.createDenominator(admin, { ...createInput, subsidiaryId: 'sub-999' }),
    ).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
  });

  it('update/remove answer one coded 404 for a foreign denominator and a missing one', async () => {
    prisma.subsidiaryDenominator.findUnique.mockResolvedValue(makeDenominator({ subsidiaryId: 'sub-999' }));
    const foreign = await service.removeDenominator(admin, 'den-1').catch((e: NotFoundException) => e.getResponse());
    prisma.subsidiaryDenominator.findUnique.mockResolvedValue(null);
    const missing = await service
      .updateDenominator(admin, 'den-1', { value: 1 })
      .catch((e: NotFoundException) => e.getResponse());
    expect(foreign).toEqual({ statusCode: 404, error: 'Not Found', message: 'Denominator not found', code: 'denominator_not_found' });
    expect(missing).toEqual(foreign);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('createDenominator maps a unique clash to 409', async () => {
    prisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
      }),
    );
    await expect(
      service.createDenominator(admin, createInput),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(service.createDenominator(admin, createInput)).rejects.toMatchObject({
      response: { code: 'denominator_duplicate' },
    });
  });

  it('createDenominator writes the row and an audit row (entity denominator)', async () => {
    prisma.tx.subsidiaryDenominator.create.mockResolvedValue(makeDenominator());
    await service.createDenominator(admin, createInput);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.any(String) }),
      expect.objectContaining({ action: 'create', entity: 'denominator' }),
      prisma.tx,
    );
  });

  it('intensity returns no metrics when the year is omitted', async () => {
    const res = await service.intensity(admin, undefined);
    expect(res.metrics).toEqual([]);
    expect(prisma.subsidiaryDenominator.findMany).not.toHaveBeenCalled();
  });

  it('intensity returns no metrics when nothing is configured', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([]);
    const res = await service.intensity(admin, 2024);
    expect(res.metrics).toEqual([]);
  });

  it('intensity divides emissions of the configured subsidiaries by their denominators', async () => {
    // revenue on sub-1 (320) and sub-2 (480) → denominatorTotal 800
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([
      makeDenominator({ subsidiaryId: 'sub-1', value: 320 }),
      makeDenominator({ id: 'den-2', subsidiaryId: 'sub-2', value: 480 }),
    ]);
    // emissions: sub-1 = 200, sub-2 = 600 → total 800
    emissions.summary
      .mockResolvedValueOnce(summaryOf(200, 0))
      .mockResolvedValueOnce(summaryOf(600, 0));
    const res = await service.intensity(admin, 2024);
    expect(res.metrics).toHaveLength(1);
    const revenue = res.metrics[0];
    expect(revenue.metric).toBe('revenue');
    expect(revenue.denominatorTotal).toBe(800);
    expect(revenue.emissionsTotal).toBe(800);
    expect(revenue.intensity).toBeCloseTo(1, 5); // 800 / 800
  });

  it('intensity keeps mixed units for the same metric as separate entries', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([
      makeDenominator({ subsidiaryId: 'sub-1', value: 320, unit: 'M EUR' }),
      makeDenominator({ id: 'den-2', subsidiaryId: 'sub-2', value: 480, unit: 'M USD' }),
    ]);
    emissions.summary.mockResolvedValue(summaryOf(100, 0));
    const res = await service.intensity(admin, 2024);
    expect(res.metrics).toHaveLength(2);
    expect(new Set(res.metrics.map((m) => m.unit))).toEqual(new Set(['M EUR', 'M USD']));
  });
  it.each([{ ids: [] }, { ids: ['sub-1'] }])('keeps empty or inaccessible context selections empty (%j)', async ({ ids }) => {
    const context = { year: 2027, subsidiaryId: 'foreign', scope: 1 as const, category: 'Fuel' as const };
    expect(await service.contextIntensity({ ...admin, accessibleSubsidiaryIds: ids }, context)).toEqual({
      context, data: { selectedSubsidiaryIds: [], metrics: [] },
    });
    expect(prisma.subsidiaryDenominator.findMany).not.toHaveBeenCalled();
    expect(emissions.summary).not.toHaveBeenCalled();
  });

  it('discloses the authorized selection even with no configured denominator', async () => {
    expect(await service.contextIntensity(admin, { year: 2027 })).toEqual({
      context: { year: 2027 }, data: { selectedSubsidiaryIds: ['sub-1', 'sub-2'], metrics: [] },
    });
  });

  it('leaves a sector group and an associate out of the selection the coverage ratio reads (owner review of WP7, P2)', async () => {
    prisma.subsidiary.findMany.mockResolvedValue([{ id: 'sub-1' }]);
    const user = { ...admin, accessibleSubsidiaryIds: ['sub-1', 'sector', 'associate'] };
    expect((await service.contextIntensity(user, { year: 2027 })).data.selectedSubsidiaryIds).toEqual(['sub-1']);
    expect(prisma.subsidiary.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['sub-1', 'sector', 'associate'] }, nodeType: { not: 'sector_group' }, control: 'controlled' },
      select: { id: true },
    });
    expect(prisma.subsidiaryDenominator.findMany.mock.calls[0][0].where.subsidiaryId).toEqual({ in: ['sub-1'] });
  });

  it('reads the company a masterkey or an auditor selected (phase3 D3), on both routes, and nothing outside it', async () => {
    for (const who of [admin, makeAuditor({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] })]) {
      prisma.subsidiaryDenominator.findMany.mockClear();
      const viewing = { ...who, viewSubsidiaryId: 'sub-2' } as RequestUser;
      // The year alone: the selected company, never the whole organisation.
      await service.intensity(viewing, 2027);
      expect((await service.contextIntensity(viewing, { year: 2027 })).data.selectedSubsidiaryIds).toEqual(['sub-2']);
      for (const [query] of prisma.subsidiaryDenominator.findMany.mock.calls) {
        expect(query.where.subsidiaryId).toEqual({ in: ['sub-2'] });
      }
      // Another company named on the selected company's screen reads nothing,
      // as the emissions numerator (`EmissionsService.summary`) does.
      prisma.subsidiaryDenominator.findMany.mockClear();
      expect(await service.intensity(viewing, 2027, 'sub-1')).toEqual({ year: 2027, metrics: [] });
      expect((await service.contextIntensity(viewing, { year: 2027, subsidiaryId: 'sub-1' })).data.selectedSubsidiaryIds).toEqual([]);
      expect(prisma.subsidiaryDenominator.findMany).not.toHaveBeenCalled();
    }
    // The root (no selection) is the whole organisation.
    expect((await service.contextIntensity({ ...admin, viewSubsidiaryId: null } as RequestUser, { year: 2027 })).data.selectedSubsidiaryIds)
      .toEqual(['sub-1', 'sub-2']);
  });

  // phase3-follow-ups-group-a, item 25 (design D6): a company membership's
  // company is the one selected company, picked or held alone.
  it.each([
    ['a super_admin', makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-1'], membership: { kind: 'company', subsidiaryId: 'sub-1', authorityRootId: 'sub-1' } })],
    ['a standard user', makeStandardUser({ accessibleSubsidiaryIds: ['sub-1'], membership: { kind: 'company', subsidiaryId: 'sub-1', authorityRootId: 'sub-1' } })],
  ])('%s working in one company reads its physical metrics with the year alone, on both routes', async (_label, user) => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([makeDenominator({ subsidiaryId: 'sub-1', metric: 'headcount', value: 10, unit: 'FTE' })]);
    emissions.summary.mockResolvedValue(summaryOf(30, 0));
    const context = await service.contextIntensity(user, { year: 2027 });
    await service.intensity(user, 2027);
    for (const [query] of prisma.subsidiaryDenominator.findMany.mock.calls) {
      expect(query.where).toEqual({ subsidiaryId: { in: ['sub-1'] }, subsidiary: { nodeType: { not: 'sector_group' }, control: 'controlled' }, year: 2027 });
    }
    expect(context.data.metrics.map((m) => m.metric)).toEqual(['headcount']);
  });

  it('a central reporter, whose membership names no one company, keeps the revenue-only rule', async () => {
    const user = makeStandardUser({ membership: { kind: 'central_reporter' } });
    await service.contextIntensity(user, { year: 2027 });
    await service.intensity(user, 2027);
    for (const [query] of prisma.subsidiaryDenominator.findMany.mock.calls) {
      expect(query.where).toMatchObject({ metric: { in: ['revenue'] } });
    }
  });

  it('restricts group intensity to revenue, including a single accessible subsidiary and the legacy route', async () => {
    const user = { ...admin, accessibleSubsidiaryIds: ['sub-1'] };
    await service.contextIntensity(user, { year: 2027 });
    await service.intensity(user, 2027);
    await service.intensity(user, 2027, '');
    expect(prisma.subsidiaryDenominator.findMany).toHaveBeenCalledTimes(3);
    for (const [query] of prisma.subsidiaryDenominator.findMany.mock.calls) {
      expect(query.where).toEqual({ subsidiaryId: { in: ['sub-1'] }, subsidiary: { nodeType: { not: 'sector_group' }, control: 'controlled' }, year: 2027, metric: { in: ['revenue'] } });
    }
  });

  it.each(['', '  '])('uses the group predicate consistently for a blank internal selector %j', async (subsidiaryId) => {
    await service.contextIntensity(admin, { year: 2027, subsidiaryId });
    expect(prisma.subsidiaryDenominator.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { subsidiaryId: { in: ['sub-1', 'sub-2'] }, subsidiary: { nodeType: { not: 'sector_group' }, control: 'controlled' }, year: 2027, metric: { in: ['revenue'] } },
    }));
  });

  it('keeps denominators annual and numerator coverage specific to each unit and contributing set', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([
      makeDenominator({ value: 20, unit: 'M EUR' }),
      makeDenominator({ id: 'den-2', subsidiaryId: 'sub-2', value: 40, unit: 'M USD' }),
    ]);
    emissions.summary
      .mockResolvedValueOnce(summaryOf(100, 2))
      .mockResolvedValueOnce(summaryOf(120, 1));
    const context = { year: 2027, scope: 1 as const, category: 'Fuel' as const };
    const result = await service.contextIntensity({ ...admin, accessibleSubsidiaryIds: ['sub-1', 'sub-2', 'sub-3'] }, context);
    expect(result).toEqual({ context, data: {
      selectedSubsidiaryIds: ['sub-1', 'sub-2', 'sub-3'],
      metrics: [
        { metric: 'revenue', unit: 'M EUR', denominatorTotal: 20, emissionsTotal: 100, intensity: 5, contributingSubsidiaryIds: ['sub-1'], uncalculatedRecordCount: 2, calculatedRecordCount: 1, nonAuthoritativeRecordCount: 0, contributingWithFigureCount: 1 },
        { metric: 'revenue', unit: 'M USD', denominatorTotal: 40, emissionsTotal: 120, intensity: 3, contributingSubsidiaryIds: ['sub-2'], uncalculatedRecordCount: 1, calculatedRecordCount: 1, nonAuthoritativeRecordCount: 0, contributingWithFigureCount: 1 },
      ],
    } });
    expect(emissions.summary.mock.calls.map(([, query]) => query)).toEqual([
      { ...context, subsidiaryId: 'sub-1' }, { ...context, subsidiaryId: 'sub-2' },
    ]);
    // Each numerator is bounded like a report's (LP4-05 PR C).
    expect(emissions.summary.mock.calls.map(([, , limit]) => limit)).toEqual([5_000, 5_000]);
  });

  it('summarises a subsidiary once however many metrics it has a denominator for', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([
      makeDenominator({ metric: 'employees', value: 10, unit: 'FTE' }),
      makeDenominator({ id: 'den-2', metric: 'revenue', value: 20, unit: 'M EUR' }),
    ]);
    emissions.summary.mockResolvedValue(summaryOf(40, 0));
    const result = await service.contextIntensity(admin, { year: 2027, subsidiaryId: 'sub-1' });
    expect(emissions.summary).toHaveBeenCalledTimes(1);
    expect(result.data.metrics.map((m) => m.intensity)).toEqual([4, 2]);
  });

  it('answers query_too_broad whole when one subsidiary-year is past the budget', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([makeDenominator()]);
    emissions.summary.mockRejectedValue(new QueryTooBroadError());
    await expect(service.contextIntensity(admin, { year: 2027 })).rejects.toBeInstanceOf(QueryTooBroadError);
  });

  it('leaves out a metric with no Scope 1 or 2 figure, and counts its numerator without Scope 3', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([
      makeDenominator({ value: 20, unit: 'M EUR' }),
      makeDenominator({ id: 'den-2', subsidiaryId: 'sub-2', value: 40, unit: 'M USD' }),
    ]);
    emissions.summary
      .mockResolvedValueOnce({
        totals: { total: 100 }, calculatedRecordCount: 4, uncalculatedRecordCount: 2, nonAuthoritativeRecordCount: 3,
        scope3Records: { calculatedRecordCount: 2, uncalculatedRecordCount: 1, nonAuthoritativeRecordCount: 2 },
      })
      .mockResolvedValueOnce({
        totals: { total: 0 }, calculatedRecordCount: 3, uncalculatedRecordCount: 0, nonAuthoritativeRecordCount: 0,
        scope3Records: { calculatedRecordCount: 3, uncalculatedRecordCount: 0, nonAuthoritativeRecordCount: 0 },
      });

    const result = await service.contextIntensity({ ...admin, accessibleSubsidiaryIds: ['sub-1', 'sub-2'] }, { year: 2027 });

    expect(result.data.metrics).toHaveLength(1);
    expect(result.data.metrics[0]).toMatchObject({
      unit: 'M EUR', emissionsTotal: 100, calculatedRecordCount: 2, uncalculatedRecordCount: 1, nonAuthoritativeRecordCount: 1,
    });
  });

  it('keeps a subsidiary with no Scope 1 or 2 figure in the denominator, and states how many have one (D14)', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([
      makeDenominator({ value: 20, unit: 'M EUR' }),
      makeDenominator({ id: 'den-2', subsidiaryId: 'sub-2', value: 80, unit: 'M EUR' }),
    ]);
    const onlyScope3 = { calculatedRecordCount: 3, uncalculatedRecordCount: 0, nonAuthoritativeRecordCount: 0 };
    emissions.summary
      .mockResolvedValueOnce(summaryOf(100))
      .mockResolvedValueOnce({ ...summaryOf(0), calculatedRecordCount: 3, scope3Records: onlyScope3 });

    const result = await service.contextIntensity({ ...admin, accessibleSubsidiaryIds: ['sub-1', 'sub-2'] }, { year: 2027 });

    expect(result.data.metrics).toEqual([expect.objectContaining({
      denominatorTotal: 100, emissionsTotal: 100, intensity: 1,
      contributingSubsidiaryIds: ['sub-1', 'sub-2'], contributingWithFigureCount: 1,
    })]);
  });

  it('keeps a card for records waiting for a figure, so they stay disclosed', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([makeDenominator({ value: 20, unit: 'M EUR' })]);
    emissions.summary.mockResolvedValue({
      totals: { total: 0 }, calculatedRecordCount: 0, uncalculatedRecordCount: 2, nonAuthoritativeRecordCount: 0, scope3Records: NO_SCOPE3,
    });

    const result = await service.contextIntensity({ ...admin, accessibleSubsidiaryIds: ['sub-1'] }, { year: 2027 });

    expect(result.data.metrics).toEqual([expect.objectContaining({ calculatedRecordCount: 0, uncalculatedRecordCount: 2 })]);
    // The older response cannot say so, so it reads no metric rather than a 0.
    expect((await service.intensity({ ...admin, accessibleSubsidiaryIds: ['sub-1'] }, 2027)).metrics).toEqual([]);
  });

  it('reads a selected company\'s physical metrics with the year alone, as its numerator is that company (owner review 2, P2)', async () => {
    for (const who of [admin, makeAuditor({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] })]) {
      prisma.subsidiaryDenominator.findMany.mockReset();
      prisma.subsidiaryDenominator.findMany.mockResolvedValue([makeDenominator({ subsidiaryId: 'sub-2', metric: 'employees', value: 10, unit: 'FTE' })]);
      emissions.summary.mockReset();
      emissions.summary.mockResolvedValue(summaryOf(30, 0));
      const viewing = { ...who, viewSubsidiaryId: 'sub-2' } as RequestUser;
      const context = await service.contextIntensity(viewing, { year: 2027 });
      const legacy = await service.intensity(viewing, 2027);
      for (const [query] of prisma.subsidiaryDenominator.findMany.mock.calls) {
        // The company the picker selected: no group rule (revenue only) on its own metrics.
        expect(query.where).toEqual({ subsidiaryId: { in: ['sub-2'] }, subsidiary: { nodeType: { not: 'sector_group' }, control: 'controlled' }, year: 2027 });
      }
      expect(context.data.metrics.map((m) => [m.metric, m.intensity, m.contributingSubsidiaryIds])).toEqual([['employees', 3, ['sub-2']]]);
      expect(legacy.metrics.map((m) => m.metric)).toEqual(['employees']);
      // The numerator is the same company.
      for (const [, ctx] of emissions.summary.mock.calls) expect(ctx).toMatchObject({ subsidiaryId: 'sub-2' });
    }
    // The root (no selection) keeps the group rule.
    prisma.subsidiaryDenominator.findMany.mockClear();
    await service.contextIntensity({ ...admin, viewSubsidiaryId: null } as RequestUser, { year: 2027 });
    expect(prisma.subsidiaryDenominator.findMany.mock.calls[0]![0].where).toMatchObject({ metric: { in: ['revenue'] } });
  });

  it('lists the selected company\'s denominators only, as the intensity beside them reads (owner review 2, P2)', async () => {
    for (const who of [admin, makeAuditor({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] })]) {
      prisma.subsidiaryDenominator.findMany.mockClear();
      const viewing = { ...who, viewSubsidiaryId: 'sub-2' } as RequestUser;
      await service.listDenominatorPage(viewing, { year: 2027 });
      expect(prisma.subsidiaryDenominator.findMany.mock.calls[0]![0].where).toEqual({ subsidiaryId: { in: ['sub-2'] }, year: 2027 });
      // Another company named on the selected company's screen lists nothing, without a query.
      prisma.subsidiaryDenominator.findMany.mockClear();
      expect(await service.listDenominatorPage(viewing, { subsidiaryId: 'sub-1' })).toEqual({ items: [], limit: 50, nextCursor: null });
      expect(prisma.subsidiaryDenominator.findMany).not.toHaveBeenCalled();
    }
    // The root lists the organisation's.
    await service.listDenominatorPage({ ...admin, viewSubsidiaryId: null } as RequestUser, {});
    expect(prisma.subsidiaryDenominator.findMany.mock.calls[0]![0].where).toEqual({ subsidiaryId: { in: ['sub-1', 'sub-2'] } });
    // A read or a write by id is not narrowed by the view: a masterkey viewing
    // sub-2 still corrects sub-1's figure by its id.
    prisma.subsidiaryDenominator.findUnique.mockResolvedValue(makeDenominator({ subsidiaryId: 'sub-1' }));
    prisma.tx.subsidiaryDenominator.update.mockResolvedValue(makeDenominator({ subsidiaryId: 'sub-1', value: 1 }));
    await expect(service.updateDenominator({ ...admin, viewSubsidiaryId: 'sub-2' } as RequestUser, 'den-1', { value: 1, unit: 'M EUR' }))
      .resolves.toMatchObject({ subsidiaryId: 'sub-1', value: 1 });
  });

  it('permits physical intensity only for an explicit subsidiary', async () => {
    prisma.subsidiaryDenominator.findMany.mockResolvedValue([makeDenominator({ metric: 'employees', value: 10, unit: 'FTE' })]);
    emissions.summary.mockResolvedValue(summaryOf(30, 0));
    const result = await service.contextIntensity(admin, { year: 2027, subsidiaryId: 'sub-1', scope: 2 });
    expect(prisma.subsidiaryDenominator.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { subsidiaryId: { in: ['sub-1'] }, subsidiary: { nodeType: { not: 'sector_group' }, control: 'controlled' }, year: 2027 },
    }));
    expect(result.data.selectedSubsidiaryIds).toEqual(['sub-1']);
    expect(result.data.metrics[0]).toMatchObject({ metric: 'employees', intensity: 3, contributingSubsidiaryIds: ['sub-1'] });
  });

});
