import { expect, it, vi } from 'vitest';
import { validDashboardSummary } from '@tonyai/shared-types';
import { recordScopeSql } from '../activity-records/record-scope';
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
  const sources = ['a', 'b'].map(subsidiaryId => ({ subsidiaryId, category: 'Electricity' }));
  const entities = sources.flatMap(({ subsidiaryId }) => Array.from({ length: count || 1 }, (_, i) => ({
    subsidiaryId, locationId: count ? subsidiaryId + i : null, location: count ? { name: 'Plant' } : null,
    firstMonth: 1, lastMonth: count ? 12 : subsidiaryId === 'a' ? 1 : 3,
  })));
  const declaration = { reportingYear: 2025, entities, sources: [],
    cells: sources.map(p => ({ ...p, locationId: null, applicability: 'included' })) };
  const records = sources.map(p => ({ ...p, id: p.subsidiaryId, locationId: null, reportingYear: 2025, reportingPeriod: 'monthly',
    periodValue: 'January', status: 'approved', documented: true, credited: true }));
  const db = {
    subsidiary: { findMany: vi.fn().mockResolvedValue(tree) },
    boundaryDeclaration: { findUnique: vi.fn().mockResolvedValue(declaration) },
    location: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn().mockResolvedValue(records),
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

it('uses six Prisma reads for each page even with 2400 outstanding obligations', async () => {
  const { service, db } = build(nodes, 100);
  const selector = { rowId: 'root', rowKind: 'group', displayCategory: 'Electricity' } as const;
  const context = { year: 2025 };
  const first = (await service.read(user, context, selector)).details!;
  expect(first.missing).toHaveLength(50);
  expect(JSON.stringify(first).length).toBeLessThan(20000);
  const cursor = first.nextCursor!;
  const second = (await service.read(user, context, { ...selector, cursor })).details!;
  expect(second.missing).toHaveLength(50);
  for (const table of Object.values(db)) expect(typeof table === 'function' ? table : Object.values(table)[0]).toHaveBeenCalledTimes(2);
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

it('applies both record scope and category grants before aggregating', async () => {
  const { db, service, prisma } = build();
  const actor: RequestUser = { ...user, role: 'standard_user', categoryGrants: { a: ['Electricity'] } };
  await service.read(actor, { year: 2025 });
  expect(db.$queryRaw).toHaveBeenCalledOnce();
  const [parts, ...values] = db.$queryRaw.mock.calls[0];
  const scope = recordScopeSql(actor, 'a');
  expect(values).toContainEqual(scope);
  expect(parts.join(' ')).toContain('bool_or');
  expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead', timeout: 15000 });
  const start = parts.findIndex((part: string) => part.includes('JOIN unnest('));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(values.slice(start, start + 6)).toEqual([['a'], [''], ['Electricity'], ['location_month'], [1], [1]]);
});
