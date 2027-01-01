import { ActivityRecordStatus } from '@tonyai/db';
import { BULK_UPLOAD_COLUMNS, type CalculationResultV3, type GasConfirmationShape } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DraftRepriceService } from '../../src/activity-records/draft-reprice.service';
import { AuditService } from '../../src/audit/audit.service';
import { BulkSubmitService } from '../../src/bulk-upload/bulk-submit.service';
import { BulkUploadService } from '../../src/bulk-upload/bulk-upload.service';
import { CalculationsService } from '../../src/calculations/calculations.service';
import type { EnabledCapabilities } from '../../src/common/release-capabilities';
import type { PrismaService } from '../../src/prisma/prisma.service';
import type { StorageService } from '../../src/storage/storage.service';
import { attachEvidence, connect, connectOwner, type Tenant } from './db';
import { INT_FACTOR_POLICY, lifecycleServices, storageStub } from './services';
import { createApprovalTenant } from './tr-releases';

/**
 * Türkiye natural gas under specification v3.1 (product package plan, change
 * 02), against the real database and the loaded TR editions: one figure by
 * every route, and the three stored shapes only the invoice can settle, refused
 * by every route that would price or commit them. The former rule writes those
 * shapes here, as it did before the capability was enabled.
 */

const YEAR = 2026;
const ENABLED: EnabledCapabilities = new Set(['natural_gas_v31'] as const);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June'] as const;

const SHAPES = [
  ['sm3_billed_gcv', 'standard_cubic_metres', { billedGcvKcalPerSm3: 9400 }],
  ['sm3_ncv', 'standard_cubic_metres', { ncvKcalPerSm3: 8100 }],
  ['m3_ncv', 'cubic_metres', { volumeCorrectionFactor: 1.2, ncvKcalPerSm3: 8250 }],
] as const satisfies readonly (readonly [GasConfirmationShape, string, object])[];

let runtime: PrismaService;
let owner: PrismaService;
let tenant: Tenant;

beforeAll(() => {
  runtime = connect(3);
  owner = connectOwner();
});
beforeEach(async () => {
  tenant = await createApprovalTenant();
});
afterEach(async () => {
  await tenant?.cleanup();
});
afterAll(async () => {
  await Promise.all([runtime.$disconnect(), owner.$disconnect()]);
});

const before = () => lifecycleServices(runtime);
const now = () => lifecycleServices(runtime, storageStub(), ENABLED);
const engine = () => new CalculationsService(runtime, INT_FACTOR_POLICY, ENABLED);
const read = (id: string) => owner.activityRecord.findUniqueOrThrow({ where: { id } });
const failure = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (e: { getStatus?: () => number; getResponse?: () => { code?: string; params?: unknown } }) => ({
      status: e.getStatus?.(), code: e.getResponse?.().code, params: e.getResponse?.().params,
    }),
  );
const asks = (shape: GasConfirmationShape) => ({ status: 400, code: 'gas_input_confirmation_required', params: { shape } });

const body = (unit: string, parameters: unknown, over: Record<string, unknown> = {}) => ({
  subsidiaryId: tenant.subsidiaryId, reportingYear: YEAR, reportingPeriod: 'monthly', periodValue: 'January',
  category: 'Natural Gas', activityValue: 1000, activityUnit: unit, parameters, ...over,
}) as never;

/** A draft with its evidence, saved under the former rule. */
async function storedBefore(unit: string, parameters: unknown, over: Record<string, unknown> = {}) {
  const record = await before().records.create(tenant.users.standardUser, body(unit, parameters, over));
  await attachEvidence(runtime, tenant, [record.id]);
  return record;
}

function importer(enabled: EnabledCapabilities | undefined = ENABLED): BulkUploadService {
  const store = storageStub();
  const { records, intents } = lifecycleServices(runtime, store, enabled);
  return new BulkUploadService(runtime, records, new AuditService(runtime), store as unknown as StorageService, intents);
}
type Cells = Partial<Record<(typeof BULK_UPLOAD_COLUMNS)[number], string>>;
function file(...rows: Cells[]): Express.Multer.File {
  const line = (r: Cells) => {
    const cells: Cells = { subsidiaryId: tenant.subsidiaryId, reportingYear: String(YEAR), reportingPeriod: 'monthly', category: 'Natural Gas', ...r };
    return BULK_UPLOAD_COLUMNS.map((c) => cells[c] ?? '').join(',');
  };
  const buffer = Buffer.from([BULK_UPLOAD_COLUMNS.join(','), ...rows.map(line)].join('\n'));
  return { originalname: 'gas.csv', mimetype: 'text/csv', size: buffer.length, buffer } as Express.Multer.File;
}

describe('one figure by every route', () => {
  const CASES = [
    ['m³', 'cubic_metres', 1000, { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 }, '2.388248'],
    ['std m³', 'corrected_cubic_metres', 1200, { billedGcvKcalPerSm3: 9400 }, '2.388248'],
    ['gross kWh', 'kWh', 12000, { cvBasis: 'gross' }, '2.186091'],
  ] as const;

  it.each(CASES)('%s: preview, form and file agree, and a dry run stores nothing', async (_name, unit, value, parameters, expected) => {
    const preview = (await engine().compute({
      category: 'Natural Gas', geographyCode: 'TR', reportingYear: YEAR, value, unit, parameters,
    } as never)) as CalculationResultV3;
    expect(preview.tCo2e.toFixed(6)).toBe(expected);

    const row: Cells = {
      periodValue: 'February', activityValue: String(value), activityUnit: unit,
      ...Object.fromEntries(Object.entries(parameters).map(([k, v]) => [k, String(v)])),
    };
    const dry = await importer().import(tenant.users.standardUser, file(row), { dryRun: true });
    expect(dry.errors).toEqual([]);
    expect(await owner.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(0);

    const created = await now().records.create(tenant.users.standardUser, body(unit, parameters, { activityValue: value }));
    const applied = await importer().import(tenant.users.standardUser, file(row), { dryRun: false });
    expect(applied.errors).toEqual([]);
    const imported = await owner.activityRecord.findFirstOrThrow({ where: { subsidiaryId: tenant.subsidiaryId, periodValue: 'February' } });
    for (const calculation of [created.calculation, imported.calculation]) {
      expect((calculation as unknown as CalculationResultV3).tCo2e).toBeCloseTo(preview.tCo2e, 12);
    }
    expect(imported.activityUnit).toBe(unit);
  });

  it('reads the invoice\'s own spelling of the unit from a file', async () => {
    const applied = await importer().import(
      tenant.users.standardUser,
      file({ periodValue: 'January', activityValue: '1200', activityUnit: 'std m³', billedGcvKcalPerSm3: '9400' }, { periodValue: 'February', activityValue: '1200', activityUnit: 'Sm³' }),
      { dryRun: false },
    );
    expect(applied.errors).toEqual([]);
    const units = await owner.activityRecord.findMany({ where: { subsidiaryId: tenant.subsidiaryId }, orderBy: { periodValue: 'desc' }, select: { activityUnit: true } });
    expect(units.map((u) => u.activityUnit)).toEqual(['corrected_cubic_metres', 'standard_cubic_metres']);
  });

  it('keeps the indexes and reading dates of a record through submission and approval', async () => {
    const parameters = {
      volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400, meterIndexFirst: 1000, meterIndexLast: 2000,
      readingDateFirst: '2025-12-31', readingDateLast: '2026-01-31',
    };
    const { records } = now();
    const record = await records.create(tenant.users.standardUser, body('cubic_metres', parameters));
    await attachEvidence(runtime, tenant, [record.id]);
    await records.submit(tenant.users.standardUser, record.id);
    await records.approve(tenant.users.superAdmin, record.id);
    expect(await read(record.id)).toMatchObject({ status: 'approved', parameters });
  });

  it.each([
    ['std m³', 'corrected_cubic_metres', {}, 'unit_not_for_category'],
    ['a meter index', 'cubic_metres', { volumeCorrectionFactor: 1.2, meterIndexFirst: 1 }, 'parameters_not_applicable'],
    ['a reading date', 'cubic_metres', { volumeCorrectionFactor: 1.2, readingDateLast: '2026-01-31' }, 'parameters_not_applicable'],
  ] as const)('without the capability refuses %s on every route', async (_name, unit, parameters, code) => {
    const user = tenant.users.standardUser;
    const { records } = before();
    const given = Object.keys(parameters).length > 0 ? parameters : null;
    const former = new CalculationsService(runtime, INT_FACTOR_POLICY, new Set());
    const input = { category: 'Natural Gas', geographyCode: 'TR', reportingYear: YEAR, value: 1000, unit, parameters: given };
    expect(await failure(former.compute(input as never)), 'preview').toMatchObject({ status: 400 });
    expect(await failure(records.create(user, body(unit, given))), 'create').toMatchObject({ code });
    // A file has no column for an index or a date: the unit is all it can bring.
    if (given === null) {
      for (const dryRun of [true, false]) {
        const report = await importer(new Set()).import(user, file({ periodValue: 'January', activityValue: '1000', activityUnit: unit }), { dryRun });
        expect(report, 'import').toMatchObject({ accepted: [], errors: [{ row: 2, code: 'invalid' }] });
      }
    } else {
      expect(BULK_UPLOAD_COLUMNS.filter((c) => /index|reading/i.test(c))).toEqual([]);
    }
    expect(await owner.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(0);

    // An edit into them, and what was stored while the capability was on.
    const plain = await storedBefore('cubic_metres', { volumeCorrectionFactor: 1.2 });
    const [draft, submitted] = [
      await now().records.create(user, body(unit, given, { periodValue: 'February' })),
      await now().records.create(user, body(unit, given, { periodValue: 'March' })),
    ];
    await attachEvidence(runtime, tenant, [draft.id, submitted.id]);
    await now().records.submit(user, submitted.id);
    const ids = [plain.id, draft.id, submitted.id];
    const was = await Promise.all(ids.map(read));
    expect(await failure(records.update(user, plain.id, { activityUnit: unit, parameters: given } as never)), 'edit').toMatchObject({ code });
    expect(await failure(records.update(user, draft.id, { activityValue: 1001 } as never)), 'edit of a stored one').toMatchObject({ code });
    // Priced by the other rule: its figure is stale here, whatever its inputs.
    expect(await failure(records.submit(user, draft.id)), 'submit').toMatchObject({ code: 'calculation_stale' });
    const batch = await new BulkSubmitService(runtime, records, new AuditService(runtime)).submitIds(user, [draft.id]);
    expect(batch, 'batch submit').toMatchObject({ submitted: [], failed: [{ recordId: draft.id, code: 'calculation_stale' }] });
    expect(await failure(records.approve(tenant.users.superAdmin, submitted.id)), 'approve').toMatchObject({ code: 'calculation_stale' });
    expect(await Promise.all(ids.map(read))).toEqual(was);
  });
});

describe('gas inputs with two meanings wait for their author', () => {
  it.each(SHAPES)('%s: preview, create, edit and import refuse it, and store nothing', async (shape, unit, parameters) => {
    expect(await failure(engine().compute({ category: 'Natural Gas', geographyCode: 'TR', reportingYear: YEAR, value: 1000, unit, parameters } as never))).toEqual(asks(shape));
    const { records } = now();
    expect(await failure(records.create(tenant.users.standardUser, body(unit, parameters)))).toEqual(asks(shape));
    const row: Cells = {
      periodValue: 'January', activityValue: '1000', activityUnit: unit,
      ...Object.fromEntries(Object.entries(parameters).map(([k, v]) => [k, String(v)])),
    };
    for (const dryRun of [true, false]) {
      const report = await importer().import(tenant.users.standardUser, file(row), { dryRun });
      expect(report.accepted).toEqual([]);
      expect(report.errors).toMatchObject([{ row: 2, code: 'invalid', message: expect.stringMatching(/check the invoice/i) }]);
    }
    expect(await owner.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(0);

    // An edit of another field leaves the shape in place, and an edit into it is one too.
    const stored = await storedBefore(unit, parameters);
    const untouched = await read(stored.id);
    expect(await failure(records.update(tenant.users.standardUser, stored.id, { activityValue: 1001 } as never))).toEqual(asks(shape));
    expect(await failure(records.update(tenant.users.standardUser, stored.id, { varianceReason: 'A new meter' } as never))).toEqual(asks(shape));
    expect(await read(stored.id)).toEqual(untouched);
  });

  it.each(SHAPES)('%s: submit, batch submit and approval refuse it and leave the record as it was', async (shape, unit, parameters) => {
    const draft = await storedBefore(unit, parameters);
    const submitted = await storedBefore(unit, parameters, { periodValue: 'February' });
    await before().records.submit(tenant.users.standardUser, submitted.id);
    const { records } = now();
    const was = [await read(draft.id), await read(submitted.id)];

    expect(await failure(records.submit(tenant.users.standardUser, draft.id))).toEqual(asks(shape));
    const batch = await new BulkSubmitService(runtime, records, new AuditService(runtime)).submitIds(tenant.users.standardUser, [draft.id]);
    expect(batch.submitted).toEqual([]);
    expect(batch.failed).toMatchObject([{ recordId: draft.id, code: 'gas_input_confirmation_required', message: expect.stringMatching(/check the invoice/i) }]);
    expect(await failure(records.approve(tenant.users.superAdmin, submitted.id))).toEqual(asks(shape));
    expect([await read(draft.id), await read(submitted.id)]).toEqual(was);

    // The figure reads as stored, and the reviewer can still return it.
    expect((await records.get(tenant.users.superAdmin, submitted.id)).calculation).toEqual(was[1].calculation);
    await records.reject(tenant.users.superAdmin, submitted.id, 'Check the invoice: which volume is this?');
    expect((await read(submitted.id)).status).toBe(ActivityRecordStatus.rejected);
  });

  it('is priced under the current rule once its author has chosen the unit, with both inputs in its history', async () => {
    const record = await storedBefore('standard_cubic_metres', { billedGcvKcalPerSm3: 9400 }, { activityValue: 1200 });
    const { records } = now();
    const saved = await records.update(tenant.users.standardUser, record.id, {
      activityUnit: 'corrected_cubic_metres', activityValue: 1200, parameters: { billedGcvKcalPerSm3: 9400 },
    } as never);
    expect((saved.calculation as CalculationResultV3).tCo2e.toFixed(6)).toBe('2.388248');
    const audit = await owner.auditLog.findFirstOrThrow({ where: { entityId: record.id, action: 'update' }, orderBy: { createdAt: 'desc' } });
    expect(audit.diff).toMatchObject({ before: { activityUnit: 'standard_cubic_metres' }, after: { activityUnit: 'corrected_cubic_metres' } });
    await records.submit(tenant.users.standardUser, record.id);
    await records.approve(tenant.users.superAdmin, record.id);
    expect((await read(record.id)).status).toBe(ActivityRecordStatus.approved);
  });

  it('is named by the operator reprice as refused, and not written, while a clear draft is repriced', async () => {
    const waiting: string[] = [];
    for (const [i, [, unit, parameters]] of SHAPES.entries()) waiting.push((await storedBefore(unit, parameters, { periodValue: MONTHS[i] })).id);
    const clear = await storedBefore('cubic_metres', { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 }, { periodValue: 'June' });
    const was = await Promise.all(waiting.map(read));
    // Confined to this tenant: the command itself scans every organisation.
    const db = runtime.$extends({
      query: { activityRecord: { findMany: ({ args, query }) => query({ ...args, where: { AND: [args.where ?? {}, { subsidiaryId: tenant.subsidiaryId }] } }) } },
    }) as unknown as PrismaService;
    const report = await new DraftRepriceService(db, new CalculationsService(db, INT_FACTOR_POLICY, ENABLED), new AuditService(db)).run(true);
    expect(report.counts).toMatchObject({ refused: 3, repriced: 1 });
    expect(report.records.filter((r) => r.outcome === 'refused').map((r) => [r.id, r.reason]).sort())
      .toEqual(waiting.map((id) => [id, 'gas_input_confirmation_required']).sort());
    expect(await Promise.all(waiting.map(read))).toEqual(was);
    expect(((await read(clear.id)).calculation as unknown as CalculationResultV3).tCo2e.toFixed(6)).toBe('2.388248');
  });
});

