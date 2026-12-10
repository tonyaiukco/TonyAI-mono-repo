import { BadRequestException } from '@nestjs/common';
import { Prisma, ActivityRecordStatus, type ActivityRecord } from '@tonyai/db';
import type { CalculationResultV3 } from '@tonyai/shared-types';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service';
import type { CalculationsService } from '../calculations/calculations.service';
import legacy from '../calculations/refrigerant-sum-rule.fixtures.json';
import type { PrismaService } from '../prisma/prisma.service';
import { DraftRepriceService } from './draft-reprice.service';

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
    periodValue: 'Annual', activityValue: 50, activityUnit: 'kg', scope: 1,
  } as unknown as ActivityRecord;
}

function harness(rows: readonly ActivityRecord[] = [row('open')]) {
  const currently = new Map(rows.map((record) => [record.id, record]));
  const periodLock = { findFirst: vi.fn().mockResolvedValue(null) };
  const tx = {
    periodLock,
    $executeRaw: vi.fn().mockResolvedValue([]),
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
    activityRecord: {
      findUnique: vi.fn(async ({ where }) => {
        const record = currently.get(where.id);
        return record ? { ...record, subsidiary: { organisationId: 'org-1' } } : null;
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
    activityRecord: { findMany: vi.fn(async () => [...currently.values()]) },
    subsidiary: { findUnique: vi.fn().mockResolvedValue({ geographyCode: 'TR' }) },
    $transaction: vi.fn(async (fn) => fn(tx)),
  };
  const audit = { recordSystem: vi.fn().mockResolvedValue(undefined) };
  const engine = { compute: vi.fn().mockResolvedValue(fresh) };
  const service = new DraftRepriceService(
    db as unknown as PrismaService, engine as unknown as CalculationsService, audit as unknown as AuditService,
  );
  return { service, db, tx, audit, engine, currently };
}

describe('the operator draft reprice service', () => {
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
    }, h.tx);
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

  it('checks again after taking the period and row locks', async () => {
    const h = harness();
    h.db.periodLock.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'just-locked' });
    expect((await h.service.run(true)).records[0]).toMatchObject({ outcome: 'skipped', reason: 'locked_period' });
    expect(h.tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(h.tx.$queryRaw.mock.invocationCallOrder[0]);
    expect(h.tx.activityRecord.update).not.toHaveBeenCalled();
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
