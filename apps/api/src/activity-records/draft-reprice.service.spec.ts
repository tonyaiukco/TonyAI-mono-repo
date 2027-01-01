import { BadRequestException } from '@nestjs/common';
import { Prisma, ActivityRecordStatus, type ActivityRecord } from '@tonyai/db';
import type { CalculationResultV3 } from '@tonyai/shared-types';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service';
import type { CalculationsService } from '../calculations/calculations.service';
import legacy from '../calculations/refrigerant-sum-rule.fixtures.json';
import type { PrismaService } from '../prisma/prisma.service';
import { DraftRepriceService, DraftRepriceUnread } from './draft-reprice.service';

// Specification v2.1 restored the sum: the recalculation is the first sum
// rule's snapshot (129.6 t); a stored snapshot written while a refill
// replaced the estimate is marked and holds 126 t (calc-engine-v2-1-conformance).
const fresh = legacy.bothMasses as CalculationResultV3;
const old: CalculationResultV3 = {
  ...fresh, normalizedValue: 35, kgCo2e: 126000, tCo2e: 126,
  refrigerantTerms: fresh.refrigerantTerms?.map((term) => ({ ...term, pricedBy: 'refill' })) ?? [],
};
const parameters = {
  equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 50, refillKg: 35, leakRateChoice: 'default' }],
};

function row(id: string, status: ActivityRecordStatus = 'draft', calculation: unknown = old): ActivityRecord {
  return {
    id, status, calculation, parameters, category: 'Refrigerants', activityType: 'HFC-227ea',
    subsidiaryId: 'sub-1', locationId: null, reportingYear: 2025, reportingPeriod: 'annual',
    periodValue: 'Annual', activityValue: 50, activityUnit: 'kg', scope: 1, subsidiary: { organisationId: 'org-1' },
  } as unknown as ActivityRecord;
}

function harness(rows: readonly ActivityRecord[] = [row('open')]) {
  const currently = new Map(rows.map((record) => [record.id, record]));
  // The audit rows a write left, by the id its attempt chose.
  const written = new Map<string, string>();
  const periodLock = { findFirst: vi.fn().mockResolvedValue(null) };
  const reportingYearClosure = { findFirst: vi.fn().mockResolvedValue(null) };
  const tx = {
    periodLock,
    reportingYearClosure,
    $executeRaw: vi.fn().mockResolvedValue([]),
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
    auditLog: { findFirst: vi.fn(async ({ where }) => (written.get(where.id) === where.entityId ? { id: where.id } : null)) },
    activityRecord: {
      findUnique: vi.fn(async ({ where }) => {
        const record = currently.get(where.id);
        return record ?? null;
      }),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(async ({ where, data }) => {
        const record = { ...currently.get(where.id)!, ...data };
        currently.set(where.id, record);
        return record;
      }),
    },
  };
  const db = {
    periodLock,
    reportingYearClosure,
    activityRecord: { findMany: vi.fn(async () => [...currently.values()]) },
    subsidiary: { findUnique: vi.fn().mockResolvedValue({ geographyCode: 'TR' }) },
    $transaction: vi.fn(async (fn) => fn(tx)),
  };
  const audit = { recordSystem: vi.fn(async (entry: { entityId: string }, _tx: unknown, id: string) => { written.set(id, entry.entityId); }) };
  const engine = { compute: vi.fn().mockResolvedValue(fresh), gasRule: 'v2.1', readingThrough: () => engine as unknown };
  // A read has a transaction of its own; `db.$transaction` stands for the writes and the look after one.
  const reads = vi.fn(async (work) => work({ ...db, $executeRaw: vi.fn() }));
  const prisma = { $transaction: (work: unknown, options: { isolationLevel?: string }) => (options.isolationLevel === 'RepeatableRead' ? reads(work) : db.$transaction(work)) };
  const service = new DraftRepriceService(
    prisma as unknown as PrismaService, engine as unknown as CalculationsService, audit as unknown as AuditService,
  );
  return { service, db, tx, audit, engine, currently, reads };
}

describe('the operator draft reprice service', () => {
  it('never writes the former gas formula over a v3.1 figure, and names the rule it priced by', async () => {
    const v31 = { ...fresh, parameters: [{ name: 'normalisedVolumeSm3', value: 1232.11, origin: 'derived' }] };
    const h = harness([row('draft', 'draft', v31), row('review', 'submitted', v31)]);
    const report = await h.service.run(true);
    expect(report.gasRule).toBe('v2.1');
    expect(report.records).toEqual([expect.objectContaining({ id: 'draft', outcome: 'refused', reason: 'newer_gas_rule' })]);
    expect(report.reviewQueue).toEqual({ stale: [], uncomparable: [expect.objectContaining({ id: 'review', reason: 'newer_gas_rule' })] });
    expect(h.engine.compute).not.toHaveBeenCalled();
    expect(h.tx.activityRecord.update).not.toHaveBeenCalled();
    h.engine.gasRule = 'v3.1';
    expect(await h.service.run(true)).toMatchObject({ gasRule: 'v3.1', counts: { refused: 0, repriced: 1 } });
  });

  it('uses a dry run to predict figures without locks, writes or audits', async () => {
    const h = harness();
    const report = await h.service.run(false);
    expect(report.records).toEqual([
      { id: 'open', status: 'draft', beforeTCo2e: 126, afterTCo2e: 129.6, outcome: 'would_reprice' },
    ]);
    expect(h.db.subsidiary.findUnique).toHaveBeenCalledWith({ where: { id: 'sub-1' } });
    expect(h.db.$transaction).not.toHaveBeenCalled();
    expect(h.tx.activityRecord.update).not.toHaveBeenCalled();
    expect(h.audit.recordSystem).not.toHaveBeenCalled();
  });

  it('continues after a tenant archives between the scan and the write', async () => {
    const h = harness([row('archiving'), row('active')]);
    const archived = new Prisma.PrismaClientKnownRequestError('archived', { code: 'P2010', clientVersion: 'test', meta: { code: 'TA036', message: 'archived' } });
    h.db.$transaction.mockRejectedValueOnce(archived);
    const report = await h.service.run(true);
    expect(h.db.activityRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ subsidiary: { organisation: { archivedAt: null } } }) }));
    expect(report.records).toMatchObject([{ id: 'archiving', outcome: 'skipped', reason: 'organisation_archived' }, { id: 'active', outcome: 'repriced' }]);
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(1);
  });

  it.each([['P2028', undefined], ['P2034', undefined], ['P2010', '40P01']])('skips a record whose locks are held too long (%s), and goes on', async (code, sqlstate) => {
    const h = harness([row('held'), row('last')]);
    h.db.$transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('held', { code, clientVersion: 'test', meta: { code: sqlstate, message: 'held' } }));
    expect((await h.service.run(true)).records).toMatchObject([{ id: 'held', outcome: 'skipped', reason: 'busy' }, { id: 'last', outcome: 'repriced' }]);
  });

  const known = (code: string, meta?: Record<string, unknown>) => new Prisma.PrismaClientKnownRequestError('gone', { code, clientVersion: 'test', meta });
  // As the installed driver words a connection that is lost, ended by the server or not to be had.
  const SILENT: [string, () => Error][] = [
    ...['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2037'].map((code) => [code, () => known(code)] as [string, () => Error]),
    ['57P01, raw', () => known('P2010', { code: '57P01', message: 'FATAL: terminating connection due to administrator command' })],
    ['57P01, model', () => new Prisma.PrismaClientUnknownRequestError('PostgresError { code: "57P01", message: "terminating connection due to administrator command"', { clientVersion: 'test' })],
    ...['terminating connection due to administrator command', 'the database system is starting up'].map((text) => [`uncoded: ${text}`,
      () => new Prisma.PrismaClientUnknownRequestError(`Error in connector: Error querying the database: FATAL: ${text}`, { clientVersion: 'test' })] as [string, () => Error]),
    ['P1001 at start', () => new Prisma.PrismaClientInitializationError('gone', 'test', 'P1001')],
  ];

  it.each(SILENT)('keeps the report when the look after a write gets no answer (%s), and goes on', async (_name, gone) => {
    const h = harness([row('first'), row('last')]);
    const commit = h.db.$transaction.getMockImplementation()!;
    h.db.$transaction
      .mockImplementationOnce(async (fn) => { await commit(fn); throw known('P2028'); })
      .mockRejectedValueOnce(gone());
    const report = await h.service.run(true);
    expect(report.records).toMatchObject([{ id: 'first', outcome: 'skipped', reason: 'write_unconfirmed' }, { id: 'last', outcome: 'repriced' }]);
    expect(report.counts).toMatchObject({ repriced: 1, skipped: 1 });
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(2);
  });

  it.each(SILENT)('asks the history about a write that got no answer (%s): made, or not made', async (_name, gone) => {
    const h = harness([row('made'), row('undone'), row('last')]);
    const commit = h.db.$transaction.getMockImplementation()!;
    h.db.$transaction
      .mockImplementationOnce(async (fn) => { await commit(fn); throw gone(); })
      .mockImplementationOnce(commit)
      .mockRejectedValueOnce(gone());
    expect((await h.service.run(true)).records).toMatchObject([
      { id: 'made', outcome: 'repriced', afterTCo2e: 129.6 }, { id: 'undone', outcome: 'skipped', reason: 'busy' }, { id: 'last', outcome: 'repriced' },
    ]);
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(2);
  });

  it('leaves a record busy when its reads get no answer, in review too, and writes nothing for it', async () => {
    const h = harness([row('unread'), row('last'), row('review', 'submitted')]);
    const read = h.reads.getMockImplementation()!;
    h.reads.mockImplementationOnce(read).mockRejectedValueOnce(known('P1017')).mockImplementationOnce(read).mockRejectedValueOnce(known('P2010', { code: '55P03', message: 'lock timeout' }));
    const report = await h.service.run(true);
    expect(report.records).toMatchObject([{ id: 'unread', outcome: 'skipped', reason: 'busy' }, { id: 'last', outcome: 'repriced' }]);
    expect(report.reviewQueue).toEqual({ stale: [], uncomparable: [expect.objectContaining({ id: 'review', reason: 'busy' })] });
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(1);
  });

  it('says that nothing was written when the open records cannot be read at all', async () => {
    const h = harness();
    for (const error of [known('P2010', { code: '55P03', message: 'lock timeout' }), known('P1017')]) {
      h.reads.mockRejectedValueOnce(error);
      await expect(h.service.run(true)).rejects.toBeInstanceOf(DraftRepriceUnread);
    }
    h.reads.mockRejectedValueOnce(new TypeError('not a function'));
    await expect(h.service.run(true)).rejects.toBeInstanceOf(TypeError);
    expect(h.db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['a defect', () => new TypeError('not a function')],
    ['another database error', () => known('P2002')],
    ['an uncoded one', () => new Prisma.PrismaClientUnknownRequestError('Error in connector: Error querying the database: ERROR: division by zero', { clientVersion: 'test' })],
    ['a wrong password', () => new Prisma.PrismaClientInitializationError('denied', 'test', 'P1000')],
  ])('never hides %s, in a read, a write or the look after it', async (_name, wrong) => {
    const h = harness();
    h.db.$transaction.mockRejectedValueOnce(wrong());
    await expect(h.service.run(true)).rejects.toThrow(wrong().message);
    h.db.$transaction.mockRejectedValueOnce(known('P2028')).mockRejectedValueOnce(wrong());
    await expect(h.service.run(true)).rejects.toThrow(wrong().message);
    h.reads.mockImplementationOnce(h.reads.getMockImplementation()!).mockRejectedValueOnce(wrong());
    await expect(h.service.run(true)).rejects.toThrow(wrong().message);
  });

  it('reports a write whose commit was answered too late as made, and one it cannot check as unconfirmed', async () => {
    const h = harness([row('late'), row('unknown'), row('last')]);
    const late = () => new Prisma.PrismaClientKnownRequestError('late', { code: 'P2028', clientVersion: 'test' });
    const commit = h.db.$transaction.getMockImplementation()!;
    h.db.$transaction
      .mockImplementationOnce(async (fn) => { await commit(fn); throw late(); })
      .mockImplementationOnce(commit)
      .mockRejectedValueOnce(late()).mockRejectedValueOnce(late());
    const report = await h.service.run(true);
    expect(report.records).toMatchObject([
      { id: 'late', outcome: 'repriced', beforeTCo2e: 126, afterTCo2e: 129.6 },
      { id: 'unknown', outcome: 'skipped', reason: 'write_unconfirmed' },
      { id: 'last', outcome: 'repriced' },
    ]);
    expect(report.counts).toMatchObject({ repriced: 2, skipped: 1 });
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(2);
    const [entry, , attempt] = h.audit.recordSystem.mock.calls[0];
    expect(h.tx.auditLog.findFirst.mock.calls).toEqual([[{
      where: { id: attempt, action: 'reprice', entity: 'activity_record', entityId: 'late', organisationId: 'org-1' }, select: { id: true },
    }]]);
    expect(JSON.stringify(entry)).not.toContain(attempt);
    expect(new Set(h.audit.recordSystem.mock.calls.map((call) => call[2])).size).toBe(2);
  });

  it('bounds every lock wait before it asks for one, in the write and in the look after it', async () => {
    const h = harness([row('late')]);
    const commit = h.db.$transaction.getMockImplementation()!;
    h.db.$transaction.mockImplementationOnce(async (fn) => { await commit(fn); throw new Prisma.PrismaClientKnownRequestError('late', { code: 'P2028', clientVersion: 'test' }); });
    const order: string[] = [];
    h.tx.$executeRaw.mockImplementation(async (sql: TemplateStringsArray, ...values: unknown[]) => { order.push(`${sql.join('?')} ${values.join()}`); return []; });
    h.tx.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => { order.push(sql.join('?')); return [{ id: 'locked' }]; });
    h.tx.auditLog.findFirst.mockImplementation(async () => { order.push('audit row'); return null; });
    await h.service.run(true);
    const bounds = order.flatMap((sql, i) => (sql.includes("set_config('lock_timeout'") ? [i] : []));
    expect(bounds).toHaveLength(2);
    expect(bounds[0]).toBe(0);
    // The row's lock comes before the look: a commit still under way holds it.
    expect(order.slice(bounds[1] + 1)).toEqual([expect.stringContaining('FOR UPDATE'), 'audit row']);
    // For this transaction alone: the connection goes back to the pool.
    expect(order[0]).toMatch(/set_config\('lock_timeout', \?, true\) 3000$/);
  });

  it('names a closed year in the dry run, and continues after one that closes between the scan and the write', async () => {
    const h = harness([row('first'), row('closing'), row('last')]);
    const closed = new Prisma.PrismaClientKnownRequestError('closed', { code: 'P2010', clientVersion: 'test', meta: { code: 'TA033', message: 'reporting_year_closed' } });
    const write = h.db.$transaction.getMockImplementation()!;
    h.db.$transaction.mockImplementationOnce(write).mockRejectedValueOnce(closed);
    expect((await h.service.run(true)).records).toMatchObject([
      { id: 'first', outcome: 'repriced' }, { id: 'closing', outcome: 'skipped', reason: 'closed_year', afterTCo2e: 126 }, { id: 'last', outcome: 'repriced' },
    ]);
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(2);

    h.db.reportingYearClosure.findFirst.mockResolvedValue({ id: 'closure' });
    h.engine.compute.mockClear();
    expect((await h.service.run(false)).records.map((r) => [r.outcome, r.reason])).toEqual(Array(3).fill(['skipped', 'closed_year']));
    expect(h.db.reportingYearClosure.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { organisationId: 'org-1', reportingYear: 2025, scope: 'organisation', reopenedAt: null },
    }));
    expect(h.engine.compute).not.toHaveBeenCalled();
  });

  it('writes only allowed columns and one tenant-scoped system audit per open or rejected record', async () => {
    const h = harness([row('open'), row('returned', 'rejected')]);
    const report = await h.service.run(true);
    expect(report.counts.repriced).toBe(2);
    expect(h.tx.activityRecord.update).toHaveBeenCalledWith({
      where: { id: 'returned', status: 'rejected' },
      data: { calculation: fresh, anomalyFlag: false, anomalyBaselinePriorCount: 0, anomalyBaselineTCo2e: null },
    });
    expect(h.audit.recordSystem).toHaveBeenCalledWith({
      action: 'reprice', entity: 'activity_record', entityId: 'returned', organisationId: 'org-1',
      diff: { before: { tCo2e: 126 }, after: { tCo2e: 129.6 } },
    }, h.tx, expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(h.tx.activityRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ subsidiaryId: 'sub-1' }),
    }));
    expect((await h.service.run(true)).counts.up_to_date).toBe(2);
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(2);
  });

  it('lists stale review-queue records, and apart those it cannot compare or recalculate, writing none', async () => {
    const legacySnapshot = { tCo2e: 1, factorId: 'f-old', geographyCode: 'TR' };
    const h = harness([
      row('stale', 'submitted'), row('current', 'under_review', fresh), row('refused', 'submitted'),
      row('legacy', 'under_review', legacySnapshot), row('committed', 'approved'), row('locked', 'locked'), row('voided', 'voided'),
    ]);
    h.engine.compute.mockReset();
    h.engine.compute
      .mockResolvedValueOnce(fresh) // stale
      .mockResolvedValueOnce(fresh) // current
      .mockRejectedValueOnce(new BadRequestException({ code: 'record_parameters_invalid' })) // refused
      .mockResolvedValueOnce(fresh); // legacy
    const report = await h.service.run(true);
    expect(report.reviewQueue.stale).toEqual([{ id: 'stale', status: 'submitted', tCo2e: 126 }]);
    expect(report.reviewQueue.uncomparable).toEqual([
      { id: 'refused', status: 'submitted', tCo2e: 126, reason: 'record_parameters_invalid' },
      { id: 'legacy', status: 'under_review', tCo2e: 1, reason: 'legacy_snapshot' },
    ]);
    expect(report.counts).toMatchObject({ stale_review: 1, uncomparable_review: 2, repriced: 0 });
    expect(report.records).toEqual([]);
    expect(h.engine.compute).toHaveBeenCalledTimes(4);
    expect(h.db.$transaction).not.toHaveBeenCalled();
    expect(h.audit.recordSystem).not.toHaveBeenCalled();
  });

  it('selects every Türkiye category, by the geography its figure was priced in, and nothing uncalculated', async () => {
    const diesel = { ...fresh, category: 'Mobile Combustion', refrigerantTerms: null } as CalculationResultV3;
    const h = harness([
      row('tr-diesel', 'draft', { ...diesel, version: 'withdrawn edition' }),
      row('uk', 'draft', { ...old, geographyCode: 'UK' }),
      row('uncalculated', 'draft', { snapshotSchema: 1, reasonCode: 'no_emission_factor', geographyCode: 'TR' }),
    ]);
    h.engine.compute.mockResolvedValue(diesel);
    const report = await h.service.run(false);
    expect(report.records.map((r) => [r.id, r.outcome])).toEqual([['tr-diesel', 'would_reprice']]);
  });

  it('re-prices a fuel batch\'s draft inside a step of its batch, its figure alone', async () => {
    const h = harness([{ ...row('batched'), fuelBatchId: 'batch-1' } as ActivityRecord]);
    const report = await h.service.run(true);
    expect(report.records).toEqual([{ id: 'batched', status: 'draft', beforeTCo2e: 126, afterTCo2e: 129.6, outcome: 'repriced' }]);
    expect(h.tx.activityRecord.update).toHaveBeenCalledWith({ where: { id: 'batched', status: 'draft' }, data: { calculation: fresh } });
    // The batch step is declared after the row lock, inside the same transaction.
    const declared = h.tx.$queryRaw.mock.calls.find((call) => String(call[0]).includes('tonyai.fuel_batch_step'));
    expect(declared).toBeDefined();
    expect(declared![1]).toBe('batch-1');
    expect(h.audit.recordSystem).toHaveBeenCalledTimes(1);
  });

  it('reports locked periods and engine refusals without a write', async () => {
    const h = harness();
    h.db.periodLock.findFirst.mockResolvedValueOnce({ id: 'period' });
    expect((await h.service.run(true)).records[0]).toMatchObject({ outcome: 'skipped', reason: 'locked_period' });
    h.engine.compute.mockRejectedValueOnce(new BadRequestException({ code: 'record_parameters_invalid' }));
    expect((await h.service.run(true)).records[0]).toMatchObject({ outcome: 'refused', reason: 'record_parameters_invalid' });
    expect(h.db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'submitted' }, 'skipped', 'no_longer_open'],
    [{ activityValue: 51 }, 'skipped', 'inputs_changed'],
    [{ periodValue: 'another' }, 'skipped', 'inputs_changed'],
    [{ calculation: { ...old, version: 'changed' } }, 'skipped', 'snapshot_changed'],
    [{ calculation: fresh }, 'up_to_date', undefined],
  ])('rechecks the locked record after %o', async (changed, outcome, reason) => {
    const h = harness();
    h.engine.compute.mockImplementationOnce(async () => {
      h.currently.set('open', { ...h.currently.get('open')!, ...changed } as ActivityRecord);
      return fresh;
    });
    const [item] = (await h.service.run(true)).records;
    expect(item.outcome).toBe(outcome);
    expect(item.reason).toBe(reason);
    expect(h.tx.activityRecord.update).not.toHaveBeenCalled();
    expect(h.audit.recordSystem).not.toHaveBeenCalled();
  });

  it('takes the year, the period and then the row, and checks again under them', async () => {
    const h = harness();
    h.db.periodLock.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'just-locked' });
    expect((await h.service.run(true)).records[0]).toMatchObject({ outcome: 'skipped', reason: 'locked_period' });
    const [[, period], [year, record]] = [h.tx.$executeRaw, h.tx.$queryRaw].map((query) => query.mock.invocationCallOrder);
    expect([year, period, record]).toEqual([year, period, record].sort((a, b) => a - b));
    expect(String(h.tx.$queryRaw.mock.calls[0][0])).toContain('tonyai.year:');
    expect(h.tx.activityRecord.update).not.toHaveBeenCalled();

    const closing = harness();
    closing.db.reportingYearClosure.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'just-closed' });
    expect((await closing.service.run(true)).records[0]).toMatchObject({ outcome: 'skipped', reason: 'closed_year' });
    expect(closing.tx.activityRecord.update).not.toHaveBeenCalled();
  });
});

it('explicitly reprices an open company-priced snapshot and preserves committed snapshots', async () => {
  const released = { ...fresh, category: 'Fugitive Gas', refrigerantTerms: null, parameters: [
    { name: 'networkGasDensityKgPerSm3', value: 0.7409, origin: 'default' },
  ] } as CalculationResultV3;
  const historical = { ...released, kgCo2e: 1, tCo2e: 0.001, parameters: [
    { name: 'networkGasDensityKgPerSm3', value: 0.75, origin: 'company_profile' },
  ] };
  const h = harness([row('open', 'draft', historical), row('committed', 'approved', historical)]);
  h.engine.compute.mockResolvedValue(released);
  expect((await h.service.run(true)).records).toEqual([expect.objectContaining({ id: 'open', outcome: 'repriced' })]);
  expect(h.currently.get('committed')?.calculation).toEqual(historical);
  expect(h.audit.recordSystem).toHaveBeenCalledTimes(1);
});
