import { EmissionsService } from '../../src/emissions/emissions.service';
import { ReportDatasetsService } from '../../src/report-datasets/report-datasets.service';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { CurrentDeclarationController } from '../../src/inventory-boundary/current-declaration';
import { DeclarationCellsController } from '../../src/inventory-boundary/declaration-cells';
import { YearClosureController } from '../../src/inventory-boundary/year-closure';
import { INVENTORY_CATEGORIES } from '@tonyai/shared-types';
import { connect, connectOwner, createRecord, createTenant, INT_FACTOR_POLICY, type Tenant } from './db';

describe('current declaration and organisation year closure', () => {
  const runtime = connect();
  const owner = connectOwner();
  const audit = new AuditService(runtime);
  const calculations = new CalculationsService(runtime, INT_FACTOR_POLICY);
  const declarations = new CurrentDeclarationController(runtime);
  const cells = new DeclarationCellsController(runtime, audit);
  const closures = new YearClosureController(runtime, calculations, audit);
  let a: Tenant;
  let b: Tenant;
  beforeAll(async () => { a = await createTenant(); b = await createTenant(); });
  afterAll(async () => { await a?.cleanup(); await b?.cleanup(); await runtime.$disconnect(); await owner.$disconnect(); });

  it('requires an explicit decision even for a migrated category with no offered factor', async () => {
    const actor = a.users.masterkey;
    const year = 2099;
    const cell = { subsidiaryId: a.subsidiaryId, locationId: null, category: 'Fugitive Gas' } as const;
    await cells.put(actor, year, { ...cell, applicability: 'undetermined', reason: 'The source declaration predates this category.' });
    const close = { scope: 'organisation' as const, reportingYear: year, exclusions: [] };
    await expect(closures.close(actor, close)).rejects.toMatchObject({ status: 400 });
    await cells.put(actor, year, { ...cell, expectedApplicability: 'undetermined', applicability: 'excluded' });
    const closed = await closures.close(actor, close);
    expect(closed.reportingYear).toBe(year);
    await closures.reopen(actor, closed.id, { reason: 'Test completed' });
  });

  it('counts retained company and site records, scopes writes and preserves its independent exact lock on reopen', async () => {
    const year = 2026;
    const actor = a.users.masterkey;
    const base = { subsidiaryId: a.subsidiaryId, locationId: null, category: 'Electricity' } as const;
    const set = { ...base, applicability: 'included' } as const;
    expect((await declarations.get(actor, year)).source).toBeNull();
    await expect(cells.put(a.users.superAdmin, year, { ...set, subsidiaryId: a.otherSubsidiaryId })).rejects.toMatchObject({ status: 404 });
    await cells.put(a.users.superAdmin, year, set);
    const countAudit = () => owner.auditLog.count({ where: { organisationId: a.organisationId, entity: 'inventory_boundary' } });
    const audits = await countAudit();
    await cells.put(actor, year, set);
    expect(await countAudit()).toBe(audits);
    const location = await owner.location.create({ data: { subsidiaryId: a.subsidiaryId, name: 'Meter', geographyCode: 'UK' } });
    const january = await createRecord(owner, a, { reportingYear: year, status: 'approved' }, { priced: true });
    const tonnes = (january.calculation as { tCo2e: number }).tCo2e;
    const emissions = new EmissionsService(runtime);
    const total = async () => (await emissions.summary(actor, { year, subsidiaryId: a.subsidiaryId })).totals.total;
    expect(tonnes).toBeGreaterThan(0);
    expect(await total()).toBe(tonnes);
    await createRecord(owner, a, { reportingYear: year, locationId: location.id, periodValue: 'February' });
    const clear = { ...base, applicability: 'excluded' } as const;
    expect(await cells.put(actor, year, clear)).toEqual({ applied: false, affectedRecords: 2, requiresConfirmation: true });
    await createRecord(owner, a, { reportingYear: year, periodValue: 'March' });
    expect(await cells.put(actor, year, { ...clear, confirmAffectedRecords: 2 })).toMatchObject({ applied: false, affectedRecords: 3 });
    expect(await cells.put(actor, year, { ...clear, confirmAffectedRecords: 3 })).toMatchObject({ applied: true });
    expect(await owner.activityRecord.findUnique({ where: { id: january.id } })).toEqual(january);
    expect(await total()).toBe(0);
    const declaration = await declarations.get(actor, year);
    const cellAudit = await owner.auditLog.findMany({ where: { entity: 'inventory_boundary', entityId: declaration.id!,
      organisationId: a.organisationId, userId: actor.id, action: 'update' } });
    expect(cellAudit).toEqual([expect.objectContaining({ createdAt: expect.any(Date), role: 'masterkey', diff: {
      reportingYear: year, subsidiaryId: a.subsidiaryId, category: 'Electricity',
      before: { applicability: 'included', reason: null }, after: { applicability: 'excluded', reason: null },
    } })]);
    await cells.put(actor, year, set);
    expect(await total()).toBe(tonnes);
    const offered = (await calculations.coverage()).entries.find(entry => entry.geographyCode === 'UK' && entry.reportingYear === year);
    expect(offered?.categories).toContain('Electricity');
    const pairs = [a.subsidiaryId, a.otherSubsidiaryId].flatMap(subsidiaryId =>
      INVENTORY_CATEGORIES.filter(category => offered!.categories.includes(category) && !(subsidiaryId === a.subsidiaryId && category === 'Electricity')).map(category => ({ subsidiaryId, category })));
    const close = { scope: 'organisation' as const, reportingYear: year, exclusions: [{ reason: 'Outside the inventory', pairs }] };
    await expect(closures.close(a.users.auditor, close)).rejects.toMatchObject({ status: 403 });
    await expect(closures.close(actor, { ...close, exclusions: [] })).rejects.toMatchObject({ status: 400 });
    const tuple = await owner.periodLock.create({ data: { subsidiaryId: a.subsidiaryId, reportingYear: year, reportingPeriod: 'monthly', periodValue: 'February', lockedBy: actor.id } });
    const current = await declarations.get(actor, year);
    const reports = new ReportDatasetsService(runtime, audit);
    const openDataset = await reports.capture(actor, { boundaryId: current.id! });
    expect(JSON.parse(await reports.get(actor, openDataset.datasetId))).toMatchObject({ schemaVersion: 8, yearClosure: null });
    const closed = await closures.close(actor, close);
    let retained: string | undefined;
    let datasetId: string | undefined;
    try {
      expect(closed.exclusions).toHaveLength(pairs.length);
      datasetId = (await reports.capture(actor, { boundaryId: current.id! })).datasetId;
      retained = await reports.get(actor, datasetId);
      expect(JSON.parse(retained)).toMatchObject({ schemaVersion: 8, yearClosure: { id: closed.id, closedAt: closed.closedAt } });
      await expect(cells.put(actor, year, clear)).rejects.toMatchObject({ status: 409 });
      await expect(closures.close(actor, close)).rejects.toMatchObject({ status: 409 });
      await expect(createRecord(owner, a, { reportingYear: year, periodValue: 'April' })).rejects.toThrow('reporting_year_closed');
      await createRecord(owner, b, { reportingYear: year });
      await expect(closures.reopen(b.users.masterkey, closed.id, { reason: 'Correction' })).rejects.toMatchObject({ status: 404 });
    } finally {
      const results = await Promise.allSettled([1, 2].map(() => closures.reopen(actor, closed.id, { reason: 'Inventory correction' })));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { status: 409, response: { code: 'conflict' } } }]);
    }
    const lockEvents = await owner.auditLog.findMany({ where: { entity: 'period_lock', entityId: closed.id }, orderBy: { createdAt: 'asc' } });
    const common = { organisationId: a.organisationId, userId: actor.id, role: 'masterkey', createdAt: expect.any(Date) };
    expect(closed.exclusions).toEqual(expect.arrayContaining(pairs.map(pair => ({ ...pair, reason: 'Outside the inventory' }))));
    expect(lockEvents).toEqual([
      expect.objectContaining({ ...common, action: 'lock', diff: closed }),
      expect.objectContaining({ ...common, action: 'unlock', diff: { ...closed, exclusions: expect.arrayContaining(closed.exclusions),
        reopened: { at: expect.any(String), by: actor.id, reason: 'Inventory correction' } } }),
    ]);
    expect(await reports.get(actor, datasetId!)).toBe(retained);
    expect(await owner.periodLock.findUnique({ where: { id: tuple.id } })).toEqual(tuple);
    await createRecord(owner, a, { reportingYear: year, periodValue: 'April' });
    expect((await declarations.get(actor, year)).closures[0]?.reopened?.reason).toBe('Inventory correction');
  });
});
