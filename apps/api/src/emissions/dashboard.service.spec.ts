import { expect, it, vi } from 'vitest';
import { validDashboardSummary } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
import { DashboardClock } from './dashboard-evaluation';
import { DashboardService } from './dashboard.service';

const user: RequestUser = { id: 'actor', email: '', fullName: '', role: 'masterkey', organisationId: 'org',
  accessibleSubsidiaryIds: ['root', 'a', 'b'] };
const node = (id: string, parentId: string | null) => ({ id, parentId, legalName: id,
  nodeType: id === 'root' ? 'sector_group' : 'company', control: 'controlled', retiredAt: null });
const nodes = [node('root', null), node('a', 'root'), node('b', 'a')];

function build(tree = nodes, count = 0) {
  const policies = ['a', 'b'].map(subsidiaryId => ({ subsidiaryId, category: 'Electricity', level: count ? 'sites' : 'company' }));
  const entities = policies.flatMap(({ subsidiaryId }) => Array.from({ length: count || 1 }, (_, i) => ({
    subsidiaryId, locationId: count ? subsidiaryId + i : null, location: count ? { name: 'Plant' } : null,
    firstMonth: 1, lastMonth: count ? 12 : subsidiaryId === 'a' ? 1 : 3,
  })));
  const declaration = { reportingYear: 2025, entities, policies, sources: [],
    cells: policies.map(p => ({ ...p, locationId: null, applicability: 'included' })) };
  const records = policies.map(p => ({ ...p, id: p.subsidiaryId, locationId: null, reportingYear: 2025, reportingPeriod: 'monthly',
    periodValue: 'January', status: 'approved', activityValue: 0, _count: { evidenceLinks: 0 } }));
  const db = {
    subsidiary: { findMany: vi.fn().mockResolvedValue(tree) },
    boundaryDeclaration: { findUnique: vi.fn().mockResolvedValue(declaration) },
    activityRecord: { findMany: vi.fn().mockResolvedValue(records) },
    periodLock: { findMany: vi.fn().mockResolvedValue([]) },
    reportingYearClosure: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const prisma = { $transaction: vi.fn(fn => fn(db)) };
  const service = new DashboardService(prisma as unknown as PrismaService, { today: () => '2026-01-15' } as DashboardClock);
  return { service, db, prisma };
}

it('folds a nested own 1/1 and child 1/3 into 2/4 once, including zero categories', async () => {
  const { service } = build();
  const context = { year: 2025 };
  const { summary } = await service.read(user, context);
  expect(validDashboardSummary(summary, context)).toBe(true);
  expect(summary.totals).toMatchObject({ completedDue: 2, due: 4, rate: 0.5 });
  expect(summary.rows.filter(r => r.rowId === 'a')).toHaveLength(2);
  for (const group of summary.rows.filter(r => r.rowKind === 'group')) {
    expect(group.totals).toEqual(summary.totals);
    expect(group.cells.find(c => c.displayCategory === 'Water')?.state).toBe('not_applicable');
  }
});

it('uses five reads for each page even with 2400 outstanding obligations', async () => {
  const { service, db } = build(nodes, 100);
  const selector = { rowId: 'root', rowKind: 'group', displayCategory: 'Electricity' } as const;
  const context = { year: 2025 };
  const first = (await service.read(user, context, selector)).details!;
  expect(first.missing).toHaveLength(50);
  expect(JSON.stringify(first).length).toBeLessThan(20000);
  const cursor = first.nextCursor!;
  const second = (await service.read(user, context, { ...selector, cursor })).details!;
  expect(second.missing).toHaveLength(50);
  for (const table of Object.values(db)) expect(Object.values(table)[0]).toHaveBeenCalledTimes(2);
  await expect(service.read(user, context, { ...selector, cursor: 'bad' })).rejects.toMatchObject({ status: 400 });
  await expect(service.read(user, context, { ...selector, rowId: 'a', cursor })).rejects.toMatchObject({ status: 400 });
});

it('rejects cycles and duplicate nodes and skips reads outside the selected view', async () => {
  for (const tree of [[...nodes, nodes[1]], [node('a', 'b'), node('b', 'a')]]) {
    await expect(build(tree).service.read(user, { year: 2025 })).rejects.toThrow('hierarchy');
  }
  const { service, prisma } = build();
  await service.read({ ...user, viewSubsidiaryId: 'a' }, { year: 2025, subsidiaryId: 'b' });
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

it('refuses a broad record read instead of presenting partial totals', async () => {
  const { db, service } = build();
  db.activityRecord.findMany.mockImplementation(async ({ take }) => Array(take).fill({}));
  await expect(service.read(user, { year: 2025 })).rejects.toMatchObject({ status: 422 });
});
