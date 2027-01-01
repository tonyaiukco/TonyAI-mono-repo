import { declareEntryCategories } from './entry-declaration-fixture';
import { ActivityRecordStatus, type Prisma } from '@tonyai/db';
import type { CalculationResultV3 } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DraftRepriceService } from '../../src/activity-records/draft-reprice.service';
import { LIFECYCLE_TX, lockActivityRecordRow, lockPeriodExclusive } from '../../src/activity-records/lifecycle-lock';
import { AuditService } from '../../src/audit/audit.service';
import { CalculationsService } from '../../src/calculations/calculations.service';
import legacy from '../../src/calculations/refrigerant-sum-rule.fixtures.json';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { attachEvidence, backendPid, connect, connectOwner, connectSlowed, createRecord, createTenant, deferred, settledOrBlocked, SLOWED_LINE, type Tenant } from './db';
import { INT_FACTOR_POLICY, lifecycleServices } from './services';
import { formedBatchRecord } from './fuel-batch-fixture';
import { loadTrReleases } from './tr-releases';

const YEAR = 2025;
const equipment = [{ equipmentType: 'fire_suppression_system', capacityKg: 50, refillKg: 35, leakRateChoice: 'default' }];
const input = { category: 'Refrigerants', activityType: 'HFC-227ea', geographyCode: 'TR',
  reportingYear: YEAR, reportingPeriod: 'annual', value: 50, unit: 'kg', parameters: { equipment } };

let owner: PrismaService;
let runtime: PrismaService;
let tenant: Tenant;
let oldSnapshot: Prisma.InputJsonValue;
let newSnapshot: Prisma.InputJsonValue;

beforeAll(async () => {
  owner = connectOwner();
  runtime = connect();
  await loadTrReleases();
  const current = (await new CalculationsService(runtime, INT_FACTOR_POLICY).compute(
    input as Parameters<CalculationsService['compute']>[0],
  )) as CalculationResultV3;
  // Specification v2.1 restored the sum: 50 × 0.02 + 35 = 36 kg, 129.6 t. The
  // stored snapshot is one written while a refill replaced the estimate (BUG-17).
  expect(current.tCo2e).toBe(129.6);
  expect(current.refrigerantTerms).toEqual(legacy.bothMasses.refrigerantTerms);
  oldSnapshot = {
    ...current, normalizedValue: 35, kgCo2e: 126000, tCo2e: 126,
    refrigerantTerms: current.refrigerantTerms?.map((term) => ({ ...term, pricedBy: 'refill' })),
  } as unknown as Prisma.InputJsonValue;
  newSnapshot = current as unknown as Prisma.InputJsonValue;
});

beforeEach(async () => {
  tenant = await createTenant();
  await declareEntryCategories(owner, tenant, [YEAR], ['Refrigerants', 'Mobile Combustion']);
  await owner.subsidiary.update({ where: { id: tenant.subsidiaryId }, data: { geographyCode: 'TR' } });
});
afterEach(async () => { await tenant?.cleanup(); });
afterAll(async () => { await Promise.all([owner.$disconnect(), runtime.$disconnect()]); });

// The operator intentionally scans the whole database. The integration test
// confines that discovery query to its synthetic data instead of re-pricing
// another developer's local drafts. All locks, recalculations and writes are real.
function confined(client: PrismaService, tenants: readonly Tenant[]): PrismaService {
  // An extension reaches into the client's transactions, where a proxy would not.
  return client.$extends({
    query: {
      activityRecord: {
        findMany({ args, query }) {
          return query({ ...args, where: { AND: [args.where ?? {}, { subsidiaryId: { in: tenants.map((t) => t.subsidiaryId) } }] } });
        },
      },
    },
  }) as unknown as PrismaService;
}
function operator(tenants: readonly Tenant[] = [tenant], client: PrismaService = runtime) {
  const db = confined(client, tenants);
  const engine = new CalculationsService(db, INT_FACTOR_POLICY);
  return { engine, service: new DraftRepriceService(db, engine, new AuditService(db)) };
}

async function stored(status: ActivityRecordStatus, calculation = oldSnapshot, atCompany = false, of: Tenant = tenant) {
  const site = atCompany ? null : await owner.location.create({
    data: { subsidiaryId: of.subsidiaryId, name: `Repricing fixture ${status}`, geographyCode: 'TR' },
  });
  return createRecord(runtime, of, {
    status, locationId: site?.id ?? null, category: input.category, activityType: input.activityType,
    scope: 1, reportingYear: YEAR, reportingPeriod: 'annual', periodValue: 'Annual',
    activityValue: 50, activityUnit: 'kg', parameters: { equipment }, calculation,
    anomalyFlag: true, anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: 1000,
  });
}

const read = (id: string) => owner.activityRecord.findUniqueOrThrow({ where: { id } });
const audit = (id: string) => owner.auditLog.findMany({ where: { entityId: id, action: 'reprice' } });

describe('draft repricing with PostgreSQL lifecycle locks', () => {
  it('re-prices draft and rejected figures, preserves all committed statuses and submits the new draft', async () => {
    const draft = await stored('draft');
    const rejected = await stored('rejected');
    const untouched: Array<Awaited<ReturnType<typeof stored>>> = [];
    for (const status of ['approved', 'locked', 'voided', 'submitted', 'under_review'] as const) {
      untouched.push(await stored(status));
    }
    const pricedReview = await stored('submitted', newSnapshot);
    const { service } = operator();

    const dry = await service.run(false);
    expect(dry.counts.would_reprice).toBe(2);
    expect(await read(draft.id)).toEqual(draft);
    expect(await audit(draft.id)).toEqual([]);
    const applied = await service.run(true);
    expect(applied.counts.repriced).toBe(2);
    expect(applied.reviewQueue.stale.map((entry) => entry.id).sort())
      .toEqual(untouched.filter((row) => ['submitted', 'under_review'].includes(row.status)).map((row) => row.id).sort());

    for (const before of [draft, rejected]) {
      const after = await read(before.id);
      expect(after).toMatchObject({
        status: before.status, createdBy: before.createdBy, parameters: before.parameters,
        activityValue: before.activityValue, calculation: newSnapshot, anomalyFlag: false,
        anomalyBaselinePriorCount: 0, anomalyBaselineTCo2e: null,
      });
      expect(await audit(before.id)).toMatchObject([{
        userId: null, organisationId: tenant.organisationId,
        diff: { before: { tCo2e: 126 }, after: { tCo2e: 129.6 } },
      }]);
    }
    for (const entry of [...untouched, pricedReview]) {
      expect(await read(entry.id)).toEqual(entry);
      expect(await audit(entry.id)).toEqual([]);
    }
    expect((await service.run(true)).counts.up_to_date).toBe(2);
    expect(await audit(draft.id)).toHaveLength(1);

    const approved = untouched.find((row) => row.status === 'approved')!;
    await expect(runtime.activityRecord.update({
      where: { id: approved.id }, data: { calculation: newSnapshot },
    })).rejects.toThrow(/TA001/);
    await attachEvidence(runtime, tenant, [draft.id]);
    await expect(lifecycleServices(runtime).records.submit(tenant.users.standardUser, draft.id))
      .resolves.toMatchObject({ status: 'submitted' });
  });

  it('skips an open record in a locked period', async () => {
    const draft = await stored('draft', oldSnapshot, true);
    await owner.periodLock.create({ data: {
      subsidiaryId: tenant.subsidiaryId, reportingYear: YEAR, reportingPeriod: 'annual', periodValue: 'Annual',
      lockedBy: tenant.users.masterkey.id,
    } });
    expect((await operator().service.run(true)).records).toMatchObject([
      { id: draft.id, outcome: 'skipped', reason: 'locked_period' },
    ]);
    expect(await read(draft.id)).toEqual(draft);
    expect(await audit(draft.id)).toEqual([]);
  });

  describe('beside a closed reporting year', () => {
    let others: Tenant[];
    const close = (client: Pick<PrismaService, 'reportingYearClosure'>) =>
      client.reportingYearClosure.create({
        data: { organisationId: tenant.organisationId, scope: 'organisation', reportingYear: YEAR, closedBy: tenant.users.masterkey.id, openKey: `${tenant.organisationId}:${YEAR}:organisation` },
      });
    beforeEach(async () => {
      others = [await createTenant('TR'), await createTenant('TR')];
      for (const other of others) await declareEntryCategories(owner, other, [YEAR], ['Refrigerants']);
    });
    afterEach(async () => { for (const other of others) await other.cleanup(); });

    /** One stale draft per tenant, the closing tenant's between the two others in the run's order. */
    async function drafts() {
      const rows = [await stored('draft', oldSnapshot, false, others[0]), await stored('draft'), await stored('draft', oldSnapshot, false, others[1])];
      // The run goes by id: the ids are random, so the closing one is put in the middle.
      const ids = rows.map((r) => r.id).sort();
      if (rows[1].id === ids[1]) return rows;
      await owner.activityRecord.deleteMany({ where: { id: { in: ids } } });
      return drafts();
    }

    it('names the closed year in the dry run, writes the other tenants and leaves the closed one', async () => {
      const [first, closed, last] = await drafts();
      await close(owner);
      const outcomes = (report: Awaited<ReturnType<DraftRepriceService['run']>>) => new Map(report.records.map((r) => [r.id, r.reason ?? r.outcome]));
      const { service } = operator([tenant, ...others]);
      expect(outcomes(await service.run(false))).toEqual(new Map([[first.id, 'would_reprice'], [closed.id, 'closed_year'], [last.id, 'would_reprice']]));
      expect(outcomes(await service.run(true))).toEqual(new Map([[first.id, 'repriced'], [closed.id, 'closed_year'], [last.id, 'repriced']]));
      expect(await read(closed.id)).toEqual(closed);
      expect(await audit(closed.id)).toEqual([]);
      expect([await audit(first.id), await audit(last.id)].map((a) => a.length)).toEqual([1, 1]);
    });

    it('waits for a year that is closing, skips its draft and goes on to the next tenant', async () => {
      const [first, closing, last] = await drafts();
      const writer = connect(1);
      const closer = connectOwner(1);
      const [reached, gate] = [deferred(), deferred()];
      try {
        const pid = await backendPid(writer);
        const closure = closer.$transaction(async (tx) => {
          await close(tx as unknown as PrismaService);
          reached.resolve();
          await gate.promise;
        }, { timeout: 30_000 });
        await reached.promise;
        const run = operator([tenant, ...others], writer).service.run(true);
        expect(await settledOrBlocked(run, pid, owner)).toBe('blocked');
        gate.resolve();
        await closure;
        expect((await run).records).toMatchObject([
          { id: [first.id, last.id].sort()[0], outcome: 'repriced' },
          { id: closing.id, outcome: 'skipped', reason: 'closed_year' },
          { id: [first.id, last.id].sort()[1], outcome: 'repriced' },
        ]);
        expect(await read(closing.id)).toEqual(closing);
      } finally {
        gate.resolve();
        await Promise.all([writer.$disconnect(), closer.$disconnect()]);
      }
    });
  });

  it('two runs that saw the same snapshot commit one write and one audit', async () => {
    const draft = await stored('draft');
    const pair = connect(2);
    const { service } = operator([tenant], pair);
    const gate = deferred();
    // The prototype's: each record is priced by an engine over its own bounded reads.
    const compute = CalculationsService.prototype.compute;
    let arrived = 0;
    const spy = vi.spyOn(CalculationsService.prototype, 'compute').mockImplementation(async function (this: CalculationsService, ...args) {
      const calculated = await compute.apply(this, args);
      if (++arrived === 2) gate.resolve();
      await gate.promise;
      return calculated;
    });

    const reports = await Promise.all([service.run(true), service.run(true)]).finally(() => spy.mockRestore());
    await pair.$disconnect();
    expect(reports.map((report) => report.records[0].outcome).sort()).toEqual(['repriced', 'up_to_date']);
    expect(await read(draft.id)).toMatchObject({ calculation: newSnapshot });
    expect(await audit(draft.id)).toHaveLength(1);
  });
});

/** A lock another writer keeps until `release`, whatever the command does meanwhile. */
async function holding(take: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  const holder = connectOwner(1);
  const [taken, gate] = [deferred(), deferred()];
  const held = holder.$transaction(async (tx) => {
    await take(tx);
    taken.resolve();
    await gate.promise;
  }, { timeout: 60_000 });
  await Promise.race([taken.promise, held]);
  let open = true;
  return {
    stillHeld: () => open,
    release: async () => {
      open = false;
      gate.resolve();
      await held;
      await holder.$disconnect();
    },
  };
}
const outcomes = (report: Awaited<ReturnType<DraftRepriceService['run']>>) => new Map(report.records.map((r) => [r.id, r.reason ?? r.outcome]));

describe('a lock another writer keeps (F17)', () => {
  const period = { reportingYear: YEAR, reportingPeriod: 'annual', periodValue: 'Annual' };
  const locks: [string, (id: string) => (tx: Prisma.TransactionClient) => Promise<unknown>][] = [
    ['the record', (id) => (tx) => lockActivityRecordRow(tx, id)],
    ['the period', () => (tx) => lockPeriodExclusive(tx, { subsidiaryId: tenant.subsidiaryId, ...period })],
    ['the year', () => (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.year:' || ${tenant.organisationId}::text), ${YEAR}::integer)`],
  ];
  it('gives a table up that its reads need, writes nothing and ends while it is still held', async () => {
    const drafts = [await stored('draft'), await stored('rejected'), await stored('submitted')];
    const lock = await holding((tx) => tx.$executeRaw`LOCK TABLE emission_factors IN ACCESS EXCLUSIVE MODE`);
    try {
      const started = Date.now();
      const report = await operator().service.run(true);
      expect(lock.stillHeld()).toBe(true);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(outcomes(report)).toEqual(new Map(drafts.slice(0, 2).map((r) => [r.id, 'busy'])));
      expect(report.reviewQueue.uncomparable).toMatchObject([{ id: drafts[2].id, reason: 'busy' }]);
      for (const draft of drafts) expect(await read(draft.id)).toEqual(draft);
    } finally {
      await lock.release();
    }
    // The bound stayed with its transactions: the pooled connection waits as before.
    expect(await runtime.$queryRaw`SELECT current_setting('lock_timeout') AS bound`).toEqual([{ bound: '0' }]);
    expect((await operator().service.run(true)).counts).toMatchObject({ repriced: 2, stale_review: 1, skipped: 0 });
  }, 60_000);

  it.each(locks)('gives %s up while it is still held, writes nothing there and goes on', async (_name, take) => {
    const other = await createTenant('TR');
    await declareEntryCategories(owner, other, [YEAR], ['Refrigerants']);
    const [held, free] = [await stored('draft'), await stored('draft', oldSnapshot, false, other)];
    const lock = await holding(take(held.id));
    try {
      const started = Date.now();
      const report = await operator([tenant, other]).service.run(true);
      expect(lock.stillHeld()).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(outcomes(report)).toEqual(new Map([[held.id, 'busy'], [free.id, 'repriced']]));
      expect(await read(held.id)).toEqual(held);
      expect(await audit(held.id)).toEqual([]);
    } finally {
      await lock.release();
    }
    expect(outcomes(await operator([tenant, other]).service.run(true))).toEqual(new Map([[held.id, 'repriced'], [free.id, 'up_to_date']]));
    expect(await audit(held.id)).toHaveLength(1);
    await other.cleanup();
  });
});

describe('a write whose answer comes after its time, or never (F6)', () => {
  /**
   * The installed driver's own P2028 on the first write: its COMMIT is made at
   * once and answered late, or never sent as the callback outlasts its time.
   * Or its P1017: the line drops after the COMMIT (`cut`) or before it
   * (`cut early`), and with `cutLook` while the command looks.
   * `meanwhile` runs before the command looks again.
   */
  async function lateWrite(kind: 'answer' | 'callback' | 'cut' | 'cut early', meanwhile: () => Promise<unknown> | void, { cutLook = false } = {}) {
    const line = await connectSlowed();
    const codes: string[] = [];
    let first = true;
    let looked = !cutLook;
    const service = (() => {
      const client = new Proxy(confined(line.client, [tenant]), {
        get(target, key) {
          const value = Reflect.get(target, key, target) as unknown;
          if (key !== '$transaction') return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          return async (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: object) => {
            // The calculation reads its factors in transactions of its own.
            const write = (options as { timeout?: number } | undefined)?.timeout === LIFECYCLE_TX.timeout;
            if (write && !first && !looked) {
              looked = true;
              setTimeout(line.cut, 500);
              return target.$transaction(work, options).catch((error: { code: string }) => { codes.push(error.code); throw error; });
            }
            if (!first || !write) return target.$transaction(work, options);
            first = false;
            try {
              return await target.$transaction(async (tx) => {
                const result = await work(tx);
                if (kind === 'answer' || kind === 'cut') line.slow(2_500);
                if (kind === 'cut') setTimeout(line.cut, 800);
                if (kind === 'cut early') line.cut();
                if (kind === 'callback') await new Promise((r) => setTimeout(r, 2_500));
                return result;
              }, { ...options, timeout: kind.startsWith('cut') ? LIFECYCLE_TX.timeout : 1_500 });
            } catch (error) {
              codes.push((error as { code: string }).code);
              throw error;
            } finally {
              line.slow(0);
              await meanwhile();
            }
          };
        },
      }) as PrismaService;
      return new DraftRepriceService(client, new CalculationsService(client, INT_FACTOR_POLICY), new AuditService(client));
    })();
    return { service, codes, atNext: line.atNext, close: line.close };
  }
  /** Two stale drafts, in the run's order. */
  const two = async () => [await stored('draft'), await stored('draft')].sort((a, b) => (a.id < b.id ? -1 : 1));

  it.each([
    ['left alone', async () => undefined],
    ['edited by its author', (id: string) => owner.activityRecord.update({ where: { id }, data: { activityValue: 1500, calculation: oldSnapshot } })],
    ['deleted by its author', (id: string) => owner.activityRecord.delete({ where: { id } })],
  ] as [string, (id: string) => Promise<unknown>][])('reports a committed write as made when the record is %s before it looks', async (_name, change) => {
    const [first, second] = await two();
    const late = await lateWrite('answer', () => change(first.id));
    try {
      expect(outcomes(await late.service.run(true))).toEqual(new Map([[first.id, 'repriced'], [second.id, 'repriced']]));
      expect(late.codes).toEqual(['P2028']);
      expect([await audit(first.id), await audit(second.id)].map((rows) => rows.length)).toEqual([1, 1]);
    } finally {
      await late.close();
    }
  });

  it('reports a write as made whose connection was lost after the COMMIT, and claims none that was lost before it', async () => {
    for (const [kind, outcome, rows] of [['cut', 'repriced', 1], ['cut early', 'busy', 0]] as const) {
      const [first, second] = await two();
      const late = await lateWrite(kind, async () => undefined);
      try {
        const report = outcomes(await late.service.run(true));
        expect(late.codes).toEqual(['P1017']);
        expect([report.get(first.id), report.get(second.id)]).toEqual([outcome, 'repriced']);
        expect([await audit(first.id), await audit(second.id)].map((r) => r.length)).toEqual([rows, 1]);
      } finally {
        await late.close();
      }
    }
  });

  it('keeps its report when the connection is lost while it looks, and goes on over a new one', async () => {
    const [first, second] = await two();
    let lock: Awaited<ReturnType<typeof holding>> | undefined;
    const late = await lateWrite('answer', async () => { lock = await holding((tx) => lockActivityRecordRow(tx, first.id)); }, { cutLook: true });
    try {
      const report = await late.service.run(true);
      expect(late.codes).toEqual(['P2028', 'P1017']);
      expect(outcomes(report)).toEqual(new Map([[first.id, 'write_unconfirmed'], [second.id, 'repriced']]));
      expect(await audit(first.id)).toHaveLength(1);
    } finally {
      await lock?.release();
      await late.close();
    }
    expect(outcomes(await operator().service.run(true))).toEqual(new Map([[first.id, 'up_to_date'], [second.id, 'up_to_date']]));
    expect(await audit(first.id)).toHaveLength(1);
  });

  it('keeps its report when the server ends the session as it begins to look', async () => {
    const [first, second, third] = [...(await two()), await stored('draft')].sort((a, b) => (a.id < b.id ? -1 : 1));
    const ended: number[] = [];
    // The driver's own BEGIN is under way, so the server's FATAL reaches it without a code.
    const late = await lateWrite('answer', async () => late.atNext(async () => {
      const rows = await owner.$queryRaw<{ pid: number }[]>`
        SELECT pid, pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${SLOWED_LINE}`;
      ended.push(...rows.map((r) => r.pid));
    }));
    try {
      const report = outcomes(await late.service.run(true));
      expect(late.codes).toEqual(['P2028']);
      expect(ended).toHaveLength(1);
      // The next one still meets the dead connection, and nothing is written for it.
      expect(report).toEqual(new Map([[first.id, 'write_unconfirmed'], [second.id, 'busy'], [third.id, 'repriced']]));
      expect([await audit(first.id), await audit(second.id), await audit(third.id)].map((r) => r.length)).toEqual([1, 0, 1]);
    } finally {
      await late.close();
    }
    expect(outcomes(await operator().service.run(true))).toEqual(new Map([[first.id, 'up_to_date'], [second.id, 'repriced'], [third.id, 'up_to_date']]));
  });

  it('claims nothing for a write that was undone, though another writer left the same figure', async () => {
    const [first, second] = await two();
    const late = await lateWrite('callback', () => owner.activityRecord.update({ where: { id: first.id }, data: { calculation: newSnapshot } }));
    try {
      expect(outcomes(await late.service.run(true))).toEqual(new Map([[first.id, 'busy'], [second.id, 'repriced']]));
      expect(late.codes).toEqual(['P2028']);
      expect(await audit(first.id)).toEqual([]);
      expect(outcomes(await operator().service.run(true))).toEqual(new Map([[first.id, 'up_to_date'], [second.id, 'up_to_date']]));
      expect(await audit(first.id)).toEqual([]);
    } finally {
      await late.close();
    }
  });

  it('says it does not know while another writer keeps the record, goes on, and a repeat settles it', async () => {
    const [first, second] = await two();
    let lock: Awaited<ReturnType<typeof holding>> | undefined;
    const late = await lateWrite('answer', async () => { lock = await holding((tx) => lockActivityRecordRow(tx, first.id)); });
    try {
      const report = await late.service.run(true);
      expect(lock!.stillHeld()).toBe(true);
      expect(outcomes(report)).toEqual(new Map([[first.id, 'write_unconfirmed'], [second.id, 'repriced']]));
      expect(late.codes).toEqual(['P2028']);
    } finally {
      await lock?.release();
      await late.close();
    }
    expect(outcomes(await operator().service.run(true))).toEqual(new Map([[first.id, 'up_to_date'], [second.id, 'up_to_date']]));
    expect(await audit(first.id)).toHaveLength(1);
  });
});

// calc-engine-v2-1-conformance, task 7.3: after both errata of specification
// v2.1 load, the command re-prices every open Türkiye record they or the
// restored sum made stale — not only refrigerant lines — once each.
describe('draft repricing after the errata of specification v2.1', () => {
  const SEALED = 'TONYAI-EF-TR-UK-2026.11-AR6-SEALED';

  /** The snapshot the engine wrote before the erratum: the same input, priced by the sealed edition's row. */
  async function beforeErratum(calculation: CalculationResultV3): Promise<Prisma.InputJsonValue> {
    const sealed = await owner.factorRelease.findFirstOrThrow({ where: { publisher: 'IPCC', edition: SEALED } });
    const row = await owner.emissionFactor.findFirstOrThrow({
      where: {
        releaseId: sealed.id, category: calculation.category === 'Fire Suppression' ? 'Refrigerants' : calculation.category,
        activityType: calculation.activityType, reportingYear: calculation.reportingYear, gas: 'CO2e',
      },
    });
    const kgCo2e = calculation.normalizedValue * row.factorValue;
    return {
      ...calculation, factorId: row.id, factorValue: row.factorValue, kgCo2e, tCo2e: kgCo2e / 1000,
      version: sealed.edition, parameters: calculation.category === 'Fugitive Gas' ? [] : calculation.parameters,
      parameterRows: calculation.category === 'Fugitive Gas' ? [] : calculation.parameterRows,
      factorRelease: {
        ...calculation.factorRelease, id: sealed.id, title: sealed.title, edition: sealed.edition, ordinal: sealed.ordinal,
        publishedAt: sealed.publishedAt?.toISOString().slice(0, 10) ?? null,
      },
    } as unknown as Prisma.InputJsonValue;
  }

  async function draftOf(over: Record<string, unknown>, calculation: Prisma.InputJsonValue) {
    // A record with no parameters stores SQL NULL, never a JSON null (the CHECK).
    const { parameters, ...rest } = over;
    return createRecord(runtime, tenant, {
      status: 'draft', locationId: null, scope: 1, reportingYear: YEAR, reportingPeriod: 'annual', periodValue: 'Annual',
      calculation, ...rest, ...(parameters ? { parameters } : {}),
    } as never);
  }

  it('re-prices an R-410A draft at 2,256, an on-road diesel and a leakage draft of the withdrawn edition and a marked draft, once each', async () => {
    const { engine, service } = operator();
    const r410a = { category: 'Refrigerants', activityType: 'R-410A', activityValue: 100, activityUnit: 'kg',
      parameters: { equipment: [{ equipmentType: 'chiller', capacityKg: 100, refillKg: 0, leakRateChoice: 'default' }] } };
    const diesel = { category: 'Mobile Combustion', activityType: 'on_road_diesel', activityValue: 3784.51, activityUnit: 'litres', parameters: null };
    const leakage = { category: 'Fugitive Gas', activityType: null, activityValue: 84783.36, activityUnit: 'standard_cubic_metres', parameters: null };
    const priced = async (over: typeof r410a | typeof diesel | typeof leakage) => (await engine.compute({
      category: over.category, activityType: over.activityType, geographyCode: 'TR', reportingYear: YEAR, reportingPeriod: 'annual',
      value: over.activityValue, unit: over.activityUnit, parameters: over.parameters, subsidiaryId: tenant.subsidiaryId,
    } as never, { organisationId: tenant.organisationId })) as CalculationResultV3;

    const now = { r410a: await priced(r410a), diesel: await priced(diesel), leakage: await priced(leakage) };
    expect(now.r410a.factorValue).toBe(2255.5);
    const drafts = {
      r410a: await draftOf(r410a, await beforeErratum(now.r410a)),
      diesel: await draftOf(diesel, await beforeErratum(now.diesel)),
      leakage: await draftOf(leakage, await beforeErratum(now.leakage)),
      marked: await stored('draft', oldSnapshot, true),
    };
    expect((drafts.r410a.calculation as unknown as CalculationResultV3).factorValue).toBe(2256);

    const dry = await service.run(false);
    expect(dry.records.map((r) => r.outcome)).toEqual(['would_reprice', 'would_reprice', 'would_reprice', 'would_reprice']);
    const applied = await service.run(true);
    expect(applied.counts.repriced).toBe(4);
    for (const [name, draft] of Object.entries(drafts)) {
      const after = await read(draft.id);
      const snapshot = after.calculation as unknown as CalculationResultV3;
      expect([name, snapshot.factorRelease.edition]).toEqual([name, name === 'marked' ? snapshot.factorRelease.edition : 'TONYAI-EF-TR-2026.11-AR6-V2.1']);
      expect(await audit(draft.id)).toHaveLength(1);
    }
    expect((await read(drafts.r410a.id)).calculation).toMatchObject({ factorValue: 2255.5 });
    // The diesel row is unchanged in value: the figure stays, the provenance moves.
    expect((await read(drafts.diesel.id)).calculation).toMatchObject({ factorValue: now.diesel.factorValue });
    expect((await audit(drafts.r410a.id))[0].diff).toMatchObject({ before: { tCo2e: 4.512 }, after: { tCo2e: 4.511 } });
    expect((await read(drafts.marked.id)).calculation).toMatchObject({ tCo2e: 129.6 });
    expect((await service.run(true)).counts).toMatchObject({ repriced: 0, up_to_date: 4 });
  });

  // Task 7.1: a fuel batch stores no figure of its own, and TA029 refuses any
  // write of its record outside a step of its batch. The command re-prices a
  // batch's open record inside such a step, as the batch's own rebuild does
  // (`updateBatchQuantityLocked`): the record's figure alone; the batch's
  // status, submission and history do not move.
  it('re-prices a fuel batch\'s stale draft inside a step of its batch, and leaves the batch as it was', async () => {
    const { batchId, recordId } = await formedBatchRecord(owner, tenant);
    const record = await read(recordId);
    const stale = await beforeErratum(record.calculation as unknown as CalculationResultV3);
    // Made stale as the owner, in a declared step of its batch (no writer may do it otherwise).
    await owner.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', ${batchId}::text || ':' || pg_current_xact_id()::text, true)`;
      await tx.activityRecord.update({ where: { id: recordId }, data: { calculation: stale } });
    });
    const batchBefore = await owner.fuelBatch.findUniqueOrThrow({ where: { id: batchId } });
    const staleRecord = await read(recordId);

    const report = await operator().service.run(true);
    expect(report.records).toMatchObject([{ id: recordId, outcome: 'repriced' }]);
    const after = await read(recordId);
    expect(after.calculation).toEqual(record.calculation);
    expect(after).toMatchObject({
      status: staleRecord.status, activityValue: staleRecord.activityValue, fuelBatchId: batchId,
      anomalyFlag: staleRecord.anomalyFlag, anomalyBaselinePriorCount: staleRecord.anomalyBaselinePriorCount,
    });
    expect(await owner.fuelBatch.findUniqueOrThrow({ where: { id: batchId } })).toEqual(batchBefore);
    expect(await audit(recordId)).toHaveLength(1);
    // Without the declaration the database still refuses the write (TA029).
    await expect(runtime.activityRecord.update({ where: { id: recordId }, data: { calculation: stale } })).rejects.toThrow(/TA029/);
  });
});
