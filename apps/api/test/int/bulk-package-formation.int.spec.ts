import { declareEntryCategories } from './entry-declaration-fixture';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UserRole } from '@tonyai/db';
import type { Category } from '@tonyai/shared-types';
import type { RequestUser } from '../../src/auth/auth.types';
import { AuditService } from '../../src/audit/audit.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { BulkPackageFormationService } from '../../src/bulk-uploads/package-formation.service';
import { addMember, connect, connectOwner, createTenant, type Tenant } from './db';
import { lifecycleServices } from './services';
import { loadTrReleases } from './tr-releases';

/**
 * phase3 task 9.6, against the real schema, triggers and TR factor releases:
 * packages formed from staged rows through the record cores, and the PROBE
 * the design's risk list asks for — a yearly depot file beside monthly card
 * files for the same company, category and year — recording what the period
 * rule (TA026, between parties), the one-record-per-slot index (per package)
 * and `assertNotExactDuplicate` (per package) refuse, and what stands.
 * Findings are written up in the change's pr-notes ("Task 9.6 — the yearly
 * beside the monthly probe").
 */

let runtime: PrismaService;
let owner: PrismaService;
let tenant: Tenant;
const MC = 'Mobile Combustion';

beforeAll(async () => {
  runtime = connect(3);
  owner = connectOwner();
  await loadTrReleases();
});
afterAll(async () => {
  await Promise.all([runtime, owner].map((c) => c.$disconnect()));
});
beforeEach(async () => {
  tenant = await createTenant();
  await declareEntryCategories(owner, tenant, [2025], ['Mobile Combustion']);
  await owner.subsidiary.updateMany({ where: { organisationId: tenant.organisationId }, data: { geographyCode: 'TR' } });
});
afterEach(async () => {
  await tenant.cleanup();
});

const S = () => tenant.subsidiaryId;

function formation(prisma: PrismaService = runtime) {
  const { records } = lifecycleServices(prisma);
  return { formation: new BulkPackageFormationService(prisma, new AuditService(prisma), records), records };
}

async function masterkey(): Promise<RequestUser> {
  const companies = await owner.subsidiary.findMany({ where: { organisationId: tenant.organisationId }, select: { id: true } });
  return { ...tenant.users.masterkey, accessibleSubsidiaryIds: companies.map((c) => c.id) };
}

/** A person with no company role holding a central reporter grant for Mobile Combustion at `companies`, as the guard builds it. */
async function centralReporter(companies: string[]): Promise<RequestUser> {
  const person = await addMember(owner, tenant, UserRole.standard_user);
  await owner.userSubsidiaryAccess.createMany({
    data: companies.map((subsidiaryId) => ({
      userId: person.id, subsidiaryId, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC],
    })),
  });
  return {
    ...person, accessibleSubsidiaryIds: [...companies].sort(), categoryGrants: Object.fromEntries(companies.map((c) => [c, [MC as Category]])),
    grantKinds: Object.fromEntries(companies.map((c) => [c, 'central_reporter' as const])), membership: { kind: 'central_reporter' },
  };
}

interface Staged {
  locationId?: string | null;
  fuel: 'diesel' | 'petrol';
  usage: 'on_road' | 'off_road';
  plate: string;
  quantity: string;
  year: number;
  /** Absent: a yearly row (a file given the year). */
  month?: number;
}

/**
 * A sent upload of `rows` by `uploader`, as the send leaves it: an
 * `import_batches` row `sent`, and every row `staged` with its company,
 * period, quantity, fields and a keyed digest (a random one: the digest's
 * key is the send's concern, `bulk-uploads.service.spec.ts`).
 */
async function sentUpload(uploader: RequestUser, rows: Staged[], subsidiaryId = S()): Promise<string> {
  const id = randomUUID();
  const sha256 = createHash('sha256').update(id).digest('hex');
  await owner.importBatch.create({
    data: {
      id, organisationId: tenant.organisationId, uploadedBy: uploader.id, subsidiaryIds: [], fileName: `probe-${id.slice(0, 8)}.xlsx`,
      fileFormat: 'xlsx', sizeBytes: 1, sha256, storagePath: `${tenant.organisationId}/${id}/source.xlsx`, totalRows: rows.length,
      source: 'bulk', state: 'sent', category: MC,
    },
  });
  await owner.bulkRow.createMany({
    data: rows.map((r, i) => ({
      organisationId: tenant.organisationId, importBatchId: id, category: MC, uploadedBy: uploader.id, rowNumber: i + 2,
      subsidiaryId, locationId: r.locationId ?? null, state: 'staged',
      periodKind: r.month === undefined ? 'annual' : 'monthly', year: r.year, month: r.month ?? null, quantity: r.quantity,
      fields: { plate: r.plate, fuel: r.fuel, usage: r.usage, product: r.fuel === 'diesel' ? 'MOTORIN' : 'BENZIN' },
      dedupeDigest: createHash('sha256').update(`${id}|${i}`).digest('hex'),
    })),
  });
  return id;
}

/** The company's live Mobile Combustion records of 2025, as the year's total reads them. */
async function liveRecords(subsidiaryId = S()) {
  return owner.activityRecord.findMany({
    where: { subsidiaryId, category: MC, reportingYear: 2025, status: { not: 'voided' } },
    select: { reportingPeriod: true, periodValue: true, activityType: true, activityValue: true, fuelBatchId: true, locationId: true, entryParty: true },
    orderBy: [{ reportingPeriod: 'asc' }, { periodValue: 'asc' }, { activityType: 'asc' }],
  });
}

const total = (records: Array<{ activityValue: unknown }>) => records.reduce((s, r) => s + Number(r.activityValue), 0);

describe('bulk package formation against the database (task 9.6)', () => {
  it('forms one package per entity with one record per fuel, usage and period, its rows packaged, and is idempotent', async () => {
    const mk = await masterkey();
    const depot = await owner.location.create({ data: { subsidiaryId: S(), name: 'Depo', geographyCode: 'TR' }, select: { id: true } });
    const upload = await sentUpload(mk, [
      { fuel: 'diesel', usage: 'on_road', plate: '34ABC101', quantity: '100.5', year: 2025, month: 3 },
      { fuel: 'diesel', usage: 'on_road', plate: '34ABC102', quantity: '50', year: 2025, month: 3 },
      { fuel: 'diesel', usage: 'off_road', plate: '01006128', quantity: '30', year: 2025, month: 3 },
      { fuel: 'petrol', usage: 'on_road', plate: '34ABC101', quantity: '20', year: 2025, month: 3 },
      { locationId: depot.id, fuel: 'diesel', usage: 'on_road', plate: '06XY99', quantity: '10', year: 2025, month: 3 },
    ]);
    const { formation: f } = formation();
    const out = await f.formPackages(mk, upload);
    expect(out).toMatchObject({ formed: 2, stagedRows: 0, refused: [], unfinished: true });
    const packages = await owner.fuelBatch.findMany({ where: { importBatchId: upload }, orderBy: { locationId: 'asc' } });
    expect(packages.map((p) => [p.source, p.subsidiaryId, p.locationId, p.status, p.fuelAccountId, p.invoiceRef, p.usage])).toEqual(
      expect.arrayContaining([
        ['bulk', S(), null, 'draft', null, null, null],
        ['bulk', S(), depot.id, 'draft', null, null, null],
      ]),
    );
    const records = await liveRecords();
    expect(records.map((r) => [r.locationId, r.periodValue, r.activityType, Number(r.activityValue)])).toEqual(
      expect.arrayContaining([
        [null, 'March', 'off_road_diesel', 30],
        [null, 'March', 'on_road_diesel', 150.5],
        [null, 'March', 'on_road_petrol', 20],
        [depot.id, 'March', 'on_road_diesel', 10],
      ]),
    );
    expect(records).toHaveLength(4);
    expect(await owner.bulkRow.count({ where: { importBatchId: upload, state: 'packaged', fuelBatchId: { not: null } } })).toBe(5);
    // A plate reaches no record and no audit row.
    const trail = await owner.auditLog.findMany({ where: { organisationId: tenant.organisationId, entity: { in: ['fuel_batch', 'activity_record'] } } });
    expect(JSON.stringify(trail)).not.toMatch(/34ABC10|01006128|06XY99/);

    // Called again: nothing staged, nothing formed twice.
    const again = await f.formPackages(mk, upload);
    expect(again).toMatchObject({ formed: 0, stagedRows: 0 });
    expect(await owner.fuelBatch.count({ where: { importBatchId: upload } })).toBe(2);
  });

  it('a central reporter’s grant for one company withdrawn after the send: that company’s rows skip as outside_access, the other’s package forms', async () => {
    const T = tenant.otherSubsidiaryId;
    const reporter = await centralReporter([S(), T]);
    const upload = await sentUpload(reporter, [{ fuel: 'diesel', usage: 'on_road', plate: '34ABC101', quantity: '5', year: 2025, month: 1 }]);
    await owner.bulkRow.create({
      data: {
        organisationId: tenant.organisationId, importBatchId: upload, category: MC, uploadedBy: reporter.id, rowNumber: 99, subsidiaryId: T,
        state: 'staged', periodKind: 'monthly', year: 2025, month: 1, quantity: '7.5', fields: { plate: '34ABC102', fuel: 'diesel', usage: 'on_road' },
        dedupeDigest: createHash('sha256').update(`${upload}|T`).digest('hex'),
      },
    });
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id, subsidiaryId: T } });
    const out = await formation().formation.formPackages(reporter, upload);
    expect(out).toMatchObject({ formed: 1, stagedRows: 0, refused: [], outsideAccess: { rows: 1, quantity: '7.5' } });
    expect((await owner.fuelBatch.findMany({ where: { importBatchId: upload } })).map((p) => p.subsidiaryId)).toEqual([S()]);
    expect(await owner.bulkRow.findFirst({ where: { importBatchId: upload, subsidiaryId: T }, select: { state: true, skipReason: true } })).toEqual({
      state: 'skipped', skipReason: 'outside_access',
    });
    expect((await liveRecords())[0]!.entryParty).toBe('central_reporter');
  });
});

describe('PROBE: a yearly depot file beside monthly card files, one company, category and year (task 9.6)', () => {
  it('the same uploader (no entry party, or one party): the yearly record STANDS beside the months, and the year counts both', async () => {
    const mk = await masterkey();
    const { formation: f } = formation();
    const january = await sentUpload(mk, [{ fuel: 'diesel', usage: 'on_road', plate: '34ABC101', quantity: '100', year: 2025, month: 1 }]);
    const february = await sentUpload(mk, [{ fuel: 'diesel', usage: 'on_road', plate: '34ABC101', quantity: '200', year: 2025, month: 2 }]);
    expect((await f.formPackages(mk, january)).formed).toBe(1);
    expect((await f.formPackages(mk, february)).formed).toBe(1);

    // The depot's yearly file: same company, category, fuel, usage and year.
    const yearly = await sentUpload(mk, [{ fuel: 'diesel', usage: 'on_road', plate: 'DEPO1', quantity: '1200', year: 2025 }]);
    const out = await f.formPackages(mk, yearly);
    expect(out).toMatchObject({ formed: 1, refused: [] });

    // A second, different yearly file with the same figure: another package, another yearly record — it stands too
    // (the slot index and the exact-repeat check are per package).
    const yearlyAgain = await sentUpload(mk, [{ fuel: 'diesel', usage: 'on_road', plate: 'DEPO1', quantity: '1200', year: 2025 }]);
    expect(await f.formPackages(mk, yearlyAgain)).toMatchObject({ formed: 1, refused: [] });

    // One file holding both a yearly row and monthly rows of the same fuel and usage: one package, both kinds of record.
    const mixed = await sentUpload(mk, [
      { fuel: 'diesel', usage: 'on_road', plate: '34ABC101', quantity: '10', year: 2025, month: 3 },
      { fuel: 'diesel', usage: 'on_road', plate: 'DEPO1', quantity: '90', year: 2025 },
    ]);
    expect(await f.formPackages(mk, mixed)).toMatchObject({ formed: 1, refused: [] });

    // A manual yearly record in the same slot (no package): stands as well.
    const { records } = formation();
    await records.create(mk, {
      subsidiaryId: S(), locationId: null, reportingYear: 2025, reportingPeriod: 'annual', periodValue: 'Annual', category: MC,
      activityType: 'on_road_diesel', activityValue: 1200, activityUnit: 'litres',
    } as never);

    const live = await liveRecords();
    const shape = (r: (typeof live)[number]) => [r.reportingPeriod, r.periodValue, Number(r.activityValue), r.fuelBatchId === null ? 'manual' : 'package'];
    expect(live.map(shape)).toEqual(
      expect.arrayContaining([
        ['annual', 'Annual', 1200, 'package'],
        ['annual', 'Annual', 90, 'package'],
        ['annual', 'Annual', 1200, 'manual'],
        ['monthly', 'January', 100, 'package'],
        ['monthly', 'February', 200, 'package'],
        ['monthly', 'March', 10, 'package'],
      ]),
    );
    expect(live.filter((r) => r.reportingPeriod === 'annual' && Number(r.activityValue) === 1200 && r.fuelBatchId !== null)).toHaveLength(2);
    expect(live).toHaveLength(7);
    // Nothing refused: the year's Mobile Combustion diesel total counts the depot beside the cards.
    expect(total(live)).toBe(100 + 200 + 1200 + 1200 + 10 + 90 + 1200);
    expect(new Set(live.map((r) => r.entryParty))).toEqual(new Set([null]));
  });

  it('two parties: monthly cards by the company’s own user, the yearly file by a central reporter — the period rule REFUSES the year', async () => {
    const entry = { ...tenant.users.standardUser, categoryGrants: { [S()]: ['Mobile Combustion' as Category] } };
    const { formation: f } = formation();
    const cards = await sentUpload(entry, [{ fuel: 'diesel', usage: 'on_road', plate: '34ABC101', quantity: '100', year: 2025, month: 1 }]);
    expect((await f.formPackages(entry, cards)).formed).toBe(1);
    expect((await liveRecords())[0]!.entryParty).toBe('company_user');

    // A central reporter for S's Mobile Combustion (a person with no role in S).
    const reporter = await centralReporter([S()]);
    const yearly = await sentUpload(reporter, [{ fuel: 'diesel', usage: 'on_road', plate: 'DEPO1', quantity: '1200', year: 2025 }]);
    const out = await f.formPackages(reporter, yearly);
    expect(out).toMatchObject({ formed: 0, stagedRows: 1, unfinished: true, refused: [{ subsidiaryId: S(), code: 'single_entry_period_conflict' }] });
    expect(await owner.fuelBatch.count({ where: { importBatchId: yearly } })).toBe(0);
    expect(await owner.bulkRow.findFirst({ where: { importBatchId: yearly }, select: { state: true } })).toEqual({ state: 'staged' });

    // A monthly file by the reporter for a month the company's user did not enter (June, another quarter):
    // TA026 judges overlap by period (the same period, the year with any period, a month with its quarter),
    // so a month of another quarter is not an overlap.
    const june = await sentUpload(reporter, [{ fuel: 'diesel', usage: 'on_road', plate: '34ABC101', quantity: '50', year: 2025, month: 6 }]);
    expect(await f.formPackages(reporter, june)).toMatchObject({ formed: 1, refused: [] });
    // January again by the reporter, the company user's month: refused.
    const january = await sentUpload(reporter, [{ fuel: 'diesel', usage: 'on_road', plate: '34ABC109', quantity: '5', year: 2025, month: 1 }]);
    expect(await f.formPackages(reporter, january)).toMatchObject({ formed: 0, refused: [{ code: 'single_entry_period_conflict' }] });
  });
});
