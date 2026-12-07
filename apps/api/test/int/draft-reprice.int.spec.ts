import { declareEntryCategories } from './entry-declaration-fixture';
import { ActivityRecordStatus, type Prisma } from '@tonyai/db';
import type { CalculationResultV3 } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DraftRepriceService } from '../../src/activity-records/draft-reprice.service';
import { AuditService } from '../../src/audit/audit.service';
import { CalculationsService } from '../../src/calculations/calculations.service';
import legacy from '../../src/calculations/refrigerant-sum-rule.fixtures.json';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { attachEvidence, connect, connectOwner, createRecord, createTenant, deferred, type Tenant } from './db';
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
function operator() {
  const db = runtime.$extends({
    query: {
      activityRecord: {
        findMany({ args, query }) {
          return query({ ...args, where: { AND: [args.where ?? {}, { subsidiaryId: tenant.subsidiaryId }] } });
        },
      },
    },
  }) as unknown as PrismaService;
  const engine = new CalculationsService(db, INT_FACTOR_POLICY);
  return { engine, service: new DraftRepriceService(db, engine, new AuditService(db)) };
}

async function stored(status: ActivityRecordStatus, calculation = oldSnapshot, atCompany = false) {
  const site = atCompany ? null : await owner.location.create({
    data: { subsidiaryId: tenant.subsidiaryId, name: `Repricing fixture ${status}`, geographyCode: 'TR' },
  });
  return createRecord(runtime, tenant, {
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

  it('two runs that saw the same snapshot commit one write and one audit', async () => {
    const draft = await stored('draft');
    const { service, engine } = operator();
    const gate = deferred();
    const compute = engine.compute.bind(engine);
    let arrived = 0;
    vi.spyOn(engine, 'compute').mockImplementation(async (...args) => {
      const calculated = await compute(...args);
      if (++arrived === 2) gate.resolve();
      await gate.promise;
      return calculated;
    });

    const reports = await Promise.all([service.run(true), service.run(true)]);
    expect(reports.map((report) => report.records[0].outcome).sort()).toEqual(['repriced', 'up_to_date']);
    expect(await read(draft.id)).toMatchObject({ calculation: newSnapshot });
    expect(await audit(draft.id)).toHaveLength(1);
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
