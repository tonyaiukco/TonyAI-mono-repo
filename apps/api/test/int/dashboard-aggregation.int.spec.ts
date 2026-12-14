import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@tonyai/db';
import { isTrueZero, MONTH_NAMES, SELF_GENERATION_KEYS } from '@tonyai/shared-types';
import { afterAll, expect, it } from 'vitest';
import { trueZero } from '../../src/activity-records/true-zero.sql';
import { DashboardService } from '../../src/emissions/dashboard.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { connectOwner, createRecord, createTenant, recordInput } from './db';
import { declareEntryCategories } from './entry-declaration-fixture';

const runtime = new PrismaService({
  datasourceUrl: process.env.INT_RUNTIME_DATABASE_URL,
  log: [{ level: 'query', emit: 'event' }],
});
const events: Pick<Prisma.QueryEvent, 'query' | 'duration'>[] = [];
// PrismaService's inherited generic defaults omit log events even when enabled.
runtime.$on('query' as never, (event: Prisma.QueryEvent) => {
  events.push({ query: event.query.trim(), duration: event.duration });
});
afterAll(async () => { await runtime.$disconnect(); });

it('matches isTrueZero for absent, malformed, mixed and canonical parameters', async () => {
  const cases = [
    ...[null, [], {}, ...SELF_GENERATION_KEYS.flatMap(key => [{ [key]: null }, { [key]: 0 }])]
      .map(parameters => ({ category: 'Electricity', parameters })),
    ...['Refrigerants', 'Fire Suppression'].flatMap(category =>
      [null, {}, { equipment: {} }, { equipment: [] }, { equipment: [null] },
        { equipment: [{ refillKg: 0 }, { refillKg: 0 }] }, { equipment: [{ refillKg: '0' }] },
        { equipment: [{ refillKg: 0 }, { refillKg: 1 }] }].map(parameters => ({ category, parameters }))),
    { category: 'Fuel', parameters: null },
  ].flatMap(row => [undefined, 0, 1].map(activityValue => ({ ...row, activityValue })));
  const values = cases.map(({ category, parameters, activityValue }, i) =>
    Prisma.sql`(${i}::int, ${category}::text, ${activityValue ?? null}::float8, ${JSON.stringify(parameters)}::jsonb)`);
  const actual = await runtime.$queryRaw<{ zero: boolean }[]>`
    SELECT ${trueZero} AS zero FROM (VALUES ${Prisma.join(values)})
      AS a(i, category, activity_value, parameters) ORDER BY i`;
  expect(actual.map(row => row.zero)).toEqual(cases.map(isTrueZero));
});

it.each(['Mobile Combustion', 'Electricity'] as const)(
  'uses one activity query and constant total reads across 5,000+ in-scope %s records', async category => {
  const tenant = await createTenant('UK');
  const owner = connectOwner();
  try {
    const { subsidiaryId } = tenant;
    const bySite = category === 'Electricity';
    const context = { year: 2025, subsidiaryId, category } as const;
    const selection = { rowId: subsidiaryId, rowKind: 'company', displayCategory: category } as const;
    const service = new DashboardService(runtime, { today: () => '2026-01-15' });
    await declareEntryCategories(owner, tenant, [context.year], [category]);
    const sites = Array.from({ length: 418 }, (_, i) =>
      ({ id: randomUUID(), name: 'Depot ' + i, createdAt: new Date('2025-01-01'), geographyCode: 'UK', subsidiaryId }));
    await owner.location.createMany({ data: sites });
    const input = { reportingYear: context.year, category, ...(bySite ? {} : { activityType: 'on_road_diesel', activityUnit: 'litres' }) };
    await createRecord(owner, tenant, { ...input, locationId: sites[0].id, status: 'approved', activityValue: 0 });
    const pending = await createRecord(owner, tenant, { ...input, locationId: sites[0].id, status: 'submitted', periodValue: 'February' });
    const read = async (details: boolean, records = 2) => {
      events.length = 0;
      const result = await service.read(tenant.users.masterkey, context, details ? selection : undefined);
      // Prisma may check an idle connection with SELECT 1 before BEGIN.
      // Ignore only that preflight, counting every other read, even outside the transaction.
      const begin = events.findIndex(e => e.query === 'BEGIN');
      expect(begin).toBeGreaterThanOrEqual(0);
      const queries = events.filter(({ query }, index) =>
        /^(SELECT|WITH)\b/i.test(query) && !(index < begin && query === 'SELECT 1'));
      const activity = queries.filter(q => /\bactivity_records\b/.test(q.query));
      expect(activity).toHaveLength(1);
      if (records > 5000) {
        const budgetMs = 5000;
        const duration = activity[0].duration;
        process.stdout.write(`Dashboard ${category} ${details ? 'details' : 'summary'}: ${records} records, ${queries.length} reads, activity SQL ${duration} ms (budget < ${budgetMs} ms)\n`);
        expect(duration).toBeLessThan(budgetMs);
      }
      expect(queries.length).toBeLessThanOrEqual(12);
      return { count: queries.length, ...result };
    };
    const baseline = await read(false);
    const page = await read(true);
    const drafts = sites.slice(1).flatMap(site => MONTH_NAMES.map(periodValue =>
      recordInput(tenant, { ...input, locationId: site.id, periodValue })));
    expect(drafts.length).toBeGreaterThan(5000);
    for (let i = 0; i < drafts.length; i += 500) {
      await owner.activityRecord.createMany({ data: drafts.slice(i, i + 500) });
    }
    const full = await read(false, drafts.length + 2);
    expect(full.count).toBe(baseline.count);
    const expected = bySite ? sites.length * 12 : 12;
    expect(full.summary.totals).toMatchObject({ completedYear: 1, expectedYear: expected, completedDue: 1, due: expected });
    const { count, details } = await read(true, drafts.length + 2);
    expect(count).toBe(page.count);
    if (bySite) {
      expect(details?.missing).toHaveLength(50);
      expect(details?.missing.every(row => row.locationId && row.period === 'January' && row.reason === 'evidence_missing')).toBe(true);
      expect(details?.nextCursor).toBeTruthy();
      return;
    }
    expect(details?.pending).toMatchObject([{ recordId: pending.id, period: 'February', locationId: null }]);
    expect(details?.missing).toHaveLength(10);
    expect(details?.missing.every(row => row.reason === 'evidence_missing')).toBe(true);
  } finally {
    await owner.$disconnect();
    await tenant.cleanup();
  }
}, 90000);
