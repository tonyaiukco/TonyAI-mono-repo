import { createApprovalTenant } from './tr-releases';
/**
 * phase3-round2-access-tree-and-upload (PR2): the second review round's
 * routing, reconciliation, upload and disclosure fixes on the real database,
 * the services on the RUNTIME role and the routes through the real
 * application:
 *  3. item 27 — a company-queue item whose author became the company's ONLY
 *     active super_admin falls back to the masterkeys (records and packages);
 *     with another super_admin there, that one decides;
 *  4. S11 — the operator's routing proof binds the submit row to the current
 *     attempt: an earlier attempt's row never proves it, and an unnumbered
 *     (pre-WP5) row proves only a first attempt or an item's only submit row;
 *  5. item 29 — a promoted upload whose answers turn to a final zero goes back
 *     to an intake, its file kept, and a positive answer promotes the same
 *     upload again; a final zero from the start never makes a draft; a legacy
 *     draft (never promoted) is still retired; an intake renewed between the
 *     expiry's read and its discard keeps its row and file (re-review N4); a
 *     verdict computed on a sheet or header row changed before the upload's
 *     lock changes nothing (409 `bulk_preview_required`);
 *  6. disclosure — the tree's `holdsRecords` for a super_admin reads only the
 *     records it may read.
 * Synthetic tenants only, removed after each test with their Storage objects.
 */
import { createHash, randomUUID } from 'node:crypto';
import { ActivityRecordStatus, UserRole } from '@tonyai/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { BulkUploadsService } from '../../src/bulk-uploads/bulk-uploads.service';
import { BulkPackageFormationService } from '../../src/bulk-uploads/package-formation.service';
import { errorCodeOf } from '../../src/common/api-error';
import { OnboardingOperator } from '../../src/onboarding/onboarding-operator';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { StorageIntentsService } from '../../src/storage/storage-intents.service';
import type { StorageService } from '../../src/storage/storage.service';
import { at, CARD_COLUMN, cardWorkbook, type CardRow } from '../fixtures/bulk/mobile-combustion';
import { addMember, attachEvidence, connect, connectOwner, createRecord, type Tenant } from './db';
import { startHttpApp, XLSX, type Answer, type HttpApp } from './http-app';
import { lifecycleServices } from './services';
import { localStorage, objectExists, removeTenantObjects } from './storage';
import { loadTrReleases } from './tr-releases';

let runtime: PrismaService;
let owner: PrismaService;
let http: HttpApp;
let storage: StorageService;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  await loadTrReleases();
  runtime = connect(4);
  owner = connectOwner(2);
  storage = localStorage();
  http = await startHttpApp();
}, 120_000);

afterAll(async () => {
  await http?.close();
  await Promise.all([runtime?.$disconnect(), owner?.$disconnect()]);
});

beforeEach(async () => {
  A = await createApprovalTenant();
  B = await createApprovalTenant();
});

afterEach(async () => {
  for (const t of [A, B]) {
    if (!t) continue;
    for (const subsidiaryId of [t.subsidiaryId, t.otherSubsidiaryId]) {
      await removeTenantObjects(runtime, storage, { subsidiaryId, organisationId: t.organisationId });
    }
  }
  await Promise.all([A?.cleanup(), B?.cleanup()]);
}, 60_000);

const access = () => new AccessAdminService(runtime, new AuditService(runtime));
const codeOf = async (p: Promise<unknown>) => errorCodeOf(await p.then(() => null, (e: unknown) => e));
const ok = (answer: Answer, status = 200): any => {
  if (answer.status !== status) throw new Error(`expected ${status}, got ${answer.status}: ${answer.text}`);
  return answer.json;
};

// ── 3 ────────────────────────────────────────────────────────────────────────

describe("3. the author promoted to the company's only active super_admin (item 27)", () => {
  const s = () => lifecycleServices(runtime);
  async function submitted(author: RequestUser, periodValue: string) {
    const record = await createRecord(runtime, A, { createdBy: author.id, periodValue }, { priced: true });
    await attachEvidence(runtime, A, [record.id]);
    const dto = await s().records.submit(author, record.id);
    return { id: record.id, submittedAt: dto.submittedAt ?? null };
  }
  const awaiting = async (user: RequestUser) => {
    const page = await s().records.listPage(user, { awaitingMyDecision: true, limit: 100 } as never);
    const meta = await s().records.metadata(user, { awaitingMyDecision: true } as never);
    expect(meta.total).toBe(page.items.length);
    return page.items.map((r) => r.id).sort();
  };
  const approverOf = async (user: RequestUser, id: string) =>
    (await s().records.listPage(user, { limit: 100 } as never)).items.find((r) => r.id === id)?.approver;
  const queueOf = async (where: { activityRecordId?: string; fuelBatchId?: string }) =>
    (await owner.reviewAssignment.findMany({ where, select: { queue: true, reason: true } }));
  /** The reporter made a super_admin of A's company, and A's own super_admin withdrawn: the author is its only one. */
  async function promoteToOnlySuperAdmin(reporter: RequestUser): Promise<RequestUser> {
    await access().replaceSubsidiaryAccess(A.users.masterkey, reporter.id, [{ subsidiaryId: A.subsidiaryId, categories: [], role: 'super_admin' } as never]);
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: A.users.superAdmin.id } });
    expect(await owner.userSubsidiaryAccess.findMany({ where: { subsidiaryId: A.subsidiaryId, role: 'super_admin', kind: 'assigned' }, select: { userId: true } }))
      .toEqual([{ userId: reporter.id }]);
    return { ...reporter, role: UserRole.super_admin, accessibleSubsidiaryIds: [A.subsidiaryId] };
  }

  it('a record: the masterkey decides it; lists, counts, the approver field and the decision check agree; the stored route is not rewritten', async () => {
    const reporter = A.users.standardUser;
    const item = await submitted(reporter, 'September');
    const stored = await queueOf({ activityRecordId: item.id });
    expect(stored).toEqual([{ queue: 'company_super_admins', reason: 'company_super_admin' }]);
    const promoted = await promoteToOnlySuperAdmin(reporter);

    expect(await queueOf({ activityRecordId: item.id })).toEqual(stored);
    expect(await awaiting(A.users.masterkey)).toEqual([item.id]);
    expect(await awaiting(promoted)).toEqual([]);
    expect(await approverOf(A.users.masterkey, item.id)).toBe('masterkey');
    expect(await codeOf(s().records.approve(promoted, item.id, item.submittedAt))).toBe('self_approval_forbidden');
    expect((await s().records.approve(A.users.masterkey, item.id, item.submittedAt)).status).toBe(ActivityRecordStatus.approved);
  });

  it('with another active super_admin still there, that one decides and the masterkey is refused', async () => {
    const reporter = A.users.standardUser;
    const item = await submitted(reporter, 'October');
    await access().replaceSubsidiaryAccess(A.users.masterkey, reporter.id, [{ subsidiaryId: A.subsidiaryId, categories: [], role: 'super_admin' } as never]);
    expect(await awaiting(A.users.superAdmin)).toEqual([item.id]);
    expect(await awaiting(A.users.masterkey)).toEqual([]);
    expect(await approverOf(A.users.masterkey, item.id)).toBe('super_admin');
    expect(await codeOf(s().records.approve(A.users.masterkey, item.id, item.submittedAt))).toBe('not_record_approver');
    expect((await s().records.approve(A.users.superAdmin, item.id, item.submittedAt)).status).toBe(ActivityRecordStatus.approved);
  });

  it("a package: the masterkey's package queue holds it and the masterkey approves it with its records", async () => {
    await owner.subsidiary.update({ where: { id: A.subsidiaryId }, data: { geographyCode: 'TR' } });
    const reporter = A.users.standardUser;
    const { batchId, recordId } = await packageBy(reporter);
    await attachEvidence(runtime, A, [recordId]);
    const { FuelBatchesService } = await import('../../src/fuel-batches/fuel-batches.service');
    const services = lifecycleServices(runtime);
    const batches = new FuelBatchesService(runtime, new AuditService(runtime), services.records, services.evidence);
    await batches.submit(reporter, batchId, undefined);
    expect(await queueOf({ fuelBatchId: batchId })).toEqual([{ queue: 'company_super_admins', reason: 'company_super_admin' }]);
    const promoted = await promoteToOnlySuperAdmin(reporter);
    const masterkey = { ...A.users.masterkey, accessibleSubsidiaryIds: [A.subsidiaryId, A.otherSubsidiaryId] };

    const mine = await batches.list(masterkey, { awaitingMyDecision: true } as never);
    expect(mine.map((b) => b.id)).toEqual([batchId]);
    expect(mine[0]).toMatchObject({ approver: 'masterkey' });
    expect(await batches.list(promoted, { awaitingMyDecision: true } as never)).toEqual([]);
    expect(await awaiting(A.users.masterkey)).toEqual([recordId]);
    const seen = (await owner.fuelBatch.findUniqueOrThrow({ where: { id: batchId }, select: { submittedAt: true } })).submittedAt!.toISOString();
    await expect(batches.approve(promoted, batchId, seen)).rejects.toThrow();
    expect(await batches.approve(masterkey, batchId, seen)).toMatchObject({ status: 'approved' });
    expect(await queueOf({ fuelBatchId: batchId })).toEqual([{ queue: 'company_super_admins', reason: 'company_super_admin' }]);
  });

  /** One formed package of A's company authored by `author` (as `formedBatchRecord`, which forms the masterkey's). */
  async function packageBy(author: RequestUser): Promise<{ batchId: string; recordId: string }> {
    const formingDb = connect(3);
    try {
      const upload = randomUUID();
      const MC = 'Mobile Combustion';
      await owner.importBatch.create({
        data: {
          id: upload, organisationId: A.organisationId, uploadedBy: author.id, subsidiaryIds: [], fileName: 'fixture.xlsx',
          fileFormat: 'xlsx', sizeBytes: 1, sha256: createHash('sha256').update(upload).digest('hex'),
          storagePath: `${A.organisationId}/${upload}/source.xlsx`, totalRows: 1, source: 'bulk', state: 'sent', category: MC,
        },
      });
      await owner.bulkRow.create({
        data: {
          organisationId: A.organisationId, importBatchId: upload, category: MC, uploadedBy: author.id, rowNumber: 2,
          subsidiaryId: A.subsidiaryId, locationId: null, state: 'staged', periodKind: 'monthly', year: 2025, month: 3,
          quantity: '100', fields: { plate: '34RP001', fuel: 'diesel', usage: 'on_road', product: 'MOTORIN' },
          dedupeDigest: createHash('sha256').update(`${upload}|fixture`).digest('hex'),
        },
      });
      const formation = new BulkPackageFormationService(formingDb, new AuditService(formingDb), lifecycleServices(formingDb).records);
      const out = await formation.formPackages(author, upload);
      const batch = await owner.fuelBatch.findFirst({ where: { organisationId: A.organisationId, importBatchId: upload } });
      if (!batch) throw new Error(`no package formed: ${JSON.stringify(out)}`);
      expect(batch.createdBy).toBe(author.id);
      const record = await owner.activityRecord.findFirstOrThrow({ where: { fuelBatchId: batch.id } });
      return { batchId: batch.id, recordId: record.id };
    } finally {
      await formingDb.$disconnect();
    }
  }
});

// ── 4 ────────────────────────────────────────────────────────────────────────

describe("4. the operator's routing proof names the current attempt (S11)", () => {
  const operator = () => new OnboardingOperator(owner, 'ops@tonyai.test', {} as never, { apply: async () => false } as never);
  const submitRow = (recordId: string, createdAt: Date, submission?: number) => owner.auditLog.create({ data: {
    userId: A.users.standardUser.id, role: 'standard_user', organisationId: A.organisationId, action: 'submit',
    entity: 'activity_record', entityId: recordId, createdAt,
    ...(submission !== undefined ? { diff: { transition: { from: 'draft', to: 'submitted' }, submission } } : {}),
  } });

  it("an earlier attempt's submit row — inside the window or long before — never proves the current attempt; the attempt's own row does", async () => {
    const submittedAt = new Date(Date.now() - 3_600_000);
    const record = await createRecord(owner, A, {
      createdBy: A.users.standardUser.id, status: ActivityRecordStatus.submitted, submittedAt, submissionCount: 2, periodValue: 'November',
    }, { priced: true });
    // Attempt 1, long before: outside the window (no lower bound used to take it).
    await submitRow(record.id, new Date(submittedAt.getTime() - 2 * 3_600_000));
    let report = await operator().routing(A.organisationId, true);
    expect(report).toMatchObject({ legacy: 1, resolved: 0, written: 0 });
    expect(report.items).toEqual([expect.objectContaining({ id: record.id, queue: null, unresolved: 'no_submission_record' })]);

    // Attempt 1 again, numbered, inside the window: it names another attempt.
    await submitRow(record.id, new Date(submittedAt.getTime() - 30_000), 1);
    report = await operator().routing(A.organisationId, true);
    expect(report.items).toEqual([expect.objectContaining({ id: record.id, queue: null, unresolved: 'no_submission_record' })]);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: record.id } })).toBe(0);

    // The current attempt's own row proves it.
    await submitRow(record.id, submittedAt, 2);
    report = await operator().routing(A.organisationId, true);
    expect(report).toMatchObject({ legacy: 1, resolved: 1, written: 1 });
    expect(await owner.reviewAssignment.findMany({ where: { activityRecordId: record.id }, select: { submissionCount: true, queue: true } }))
      .toEqual([{ submissionCount: 2, queue: 'company_super_admins' }]);
  });

  it('an unnumbered (pre-WP5) submit row proves a first attempt only; never a later attempt, not even as the item\'s only submit row', async () => {
    const submittedAt = new Date(Date.now() - 3_600_000);
    const record = (periodValue: string, submissionCount: number) => createRecord(owner, A, {
      createdBy: A.users.standardUser.id, status: ActivityRecordStatus.submitted, submittedAt, submissionCount, periodValue,
    }, { priced: true });
    const first = await record('August', 1);
    const twice = await record('July', 2);
    const only = await record('June', 2);
    await submitRow(first.id, submittedAt);
    // Two attempts close together, neither numbered: the nearest proves no one.
    await submitRow(twice.id, new Date(submittedAt.getTime() - 20_000));
    await submitRow(twice.id, submittedAt);
    // A later attempt with one unnumbered row in all: the earlier attempt may
    // have left no row of its own, so it proves no one either.
    await submitRow(only.id, submittedAt);
    const report = await operator().routing(A.organisationId, true);
    const byId = new Map(report.items.map((i) => [i.id, i]));
    expect(byId.get(first.id)).toMatchObject({ queue: 'company_super_admins', unresolved: null });
    expect(byId.get(twice.id)).toMatchObject({ queue: null, unresolved: 'no_submission_record' });
    expect(byId.get(only.id)).toMatchObject({ queue: null, unresolved: 'no_submission_record' });
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: { in: [twice.id, only.id] } } })).toBe(0);
    expect(await owner.reviewAssignment.count({ where: { activityRecordId: first.id } })).toBe(1);
  });

  it('a bulk submit batch row (no entity) proves nothing', async () => {
    const submittedAt = new Date(Date.now() - 3_600_000);
    const record = await createRecord(owner, A, {
      createdBy: A.users.standardUser.id, status: ActivityRecordStatus.submitted, submittedAt, submissionCount: 1, periodValue: 'December',
    }, { priced: true });
    await owner.auditLog.create({ data: {
      userId: A.users.standardUser.id, role: 'standard_user', organisationId: A.organisationId, action: 'bulk_submit',
      entity: 'activity_record', entityId: null, createdAt: submittedAt, diff: { requested: 1 },
    } });
    const report = await operator().routing(A.organisationId, false);
    expect(report.items).toEqual([expect.objectContaining({ id: record.id, queue: null, unresolved: 'no_submission_record' })]);
  });
});

// ── 5 ────────────────────────────────────────────────────────────────────────

describe('5. a promoted upload whose answers turn to a final zero (item 29)', () => {
  const MC = 'Mobile Combustion';
  const LOJISTIK = 'Örnek Lojistik';
  const COLUMNS = {
    entity: CARD_COLUMN['Şirket'], plate: CARD_COLUMN['Plaka'], fuel: CARD_COLUMN['Ürün'],
    quantity: CARD_COLUMN['Miktar (LT)'], period: CARD_COLUMN['Tarih'], recordNo: CARD_COLUMN['Satış ID'],
  };
  const row = (company: string, plate: string, when: Date, quantity: string): CardRow => ({ company, plate, product: 'MOTORİN', at: when, quantity });
  const upload = async (user: RequestUser, bytes: Buffer) =>
    ok(await http.upload(user.id, '/bulk-uploads', { bytes, name: 'kart.xlsx', type: XLSX }, { category: MC }), 201);
  const values = async (user: RequestUser, id: string, answers?: unknown) =>
    ok(await http.call(user.id, 'POST', `/bulk-uploads/${id}/values`, { columns: COLUMNS, ...(answers ? { answers } : {}) }));
  const recent = async (user: RequestUser) =>
    (ok(await http.call(user.id, 'GET', `/bulk-uploads?category=${encodeURIComponent(MC)}`)).items as { id: string }[]).map((u) => u.id);
  const transitions = async (id: string) =>
    (await owner.auditLog.findMany({ where: { entityId: id, entity: 'import_batch', action: { in: ['update', 'delete'] } }, orderBy: { createdAt: 'asc' }, select: { diff: true } }))
      .map((r) => (r.diff as { bulk?: { state?: unknown } } | null)?.bulk?.state);
  const stateOf = (id: string) => owner.importBatch.findUniqueOrThrow({ where: { id }, select: { state: true, storagePath: true } });

  beforeEach(async () => {
    await owner.subsidiary.update({ where: { id: A.subsidiaryId }, data: { geographyCode: 'TR', tradingName: LOJISTIK } });
  });

  /** One file whose only company is unknown: answered to A's company it counts, out of scope it is a final zero. */
  async function unknownFile(user: RequestUser, plate: string) {
    const created = await upload(user, await cardWorkbook([row('Bilinmeyen Ltd', plate, at(2025, 4, 3, 8, 0), '11,00')]));
    const first = await values(user, created.id);
    const key = (first.entityValues as { name: string; key: string }[]).find((v) => v.name === 'Bilinmeyen Ltd')!.key;
    return {
      id: created.id as string,
      positive: { entities: [{ key, answer: 'entity', entityKey: A.subsidiaryId }], fuels: [], usages: [] },
      zero: { entities: [{ key, answer: 'out_of_scope' }], fuels: [], usages: [] },
    };
  }

  it('positive → zero → positive on the same file: no re-upload, one promotion audit row per promotion, the file kept throughout', async () => {
    const user = A.users.standardUser;
    const file = await unknownFile(user, '34 ABC 501');
    expect((await values(user, file.id, file.positive)).eligibility).toMatchObject({ state: 'eligible', rows: 1 });
    const draft = await stateOf(file.id);
    expect(draft.state).toBe('draft');
    expect(await recent(user)).toEqual([file.id]);

    expect((await values(user, file.id, file.zero)).eligibility).toMatchObject({ state: 'eligible', rows: 0 });
    expect(await stateOf(file.id)).toEqual({ state: 'intake', storagePath: draft.storagePath });
    expect(await objectExists(runtime, 'import-sources', draft.storagePath!)).toBe(true);
    expect(await recent(user)).toEqual([]);

    const again = await values(user, file.id, file.positive);
    expect(again).toMatchObject({ uploadId: file.id, eligibility: { state: 'eligible', rows: 1 } });
    expect(await stateOf(file.id)).toEqual({ state: 'draft', storagePath: draft.storagePath });
    expect(await owner.importBatch.count({ where: { organisationId: A.organisationId, source: 'bulk' } })).toBe(1);
    expect(await transitions(file.id)).toEqual([
      { before: 'intake', after: 'draft' },
      { before: 'draft', after: 'intake' },
      { before: 'intake', after: 'draft' },
    ]);
    expect(ok(await http.call(user.id, 'POST', `/bulk-uploads/${file.id}/preview`, { columns: COLUMNS, answers: file.positive }))).toMatchObject({ rowsToSend: 1 });
    expect(await objectExists(runtime, 'import-sources', draft.storagePath!)).toBe(true);
  });

  it('a draft uploaded days ago and demoted now is kept a day from its demotion: the next upload does not discard it (security re-review S1)', async () => {
    const user = A.users.standardUser;
    const file = await unknownFile(user, '34 ABC 505');
    expect((await values(user, file.id, file.positive)).eligibility).toMatchObject({ state: 'eligible', rows: 1 });
    await owner.$executeRaw`UPDATE import_batches SET created_at = now() - interval '2 days', updated_at = now() - interval '2 days' WHERE id = ${file.id}::uuid`;
    const { storagePath } = await stateOf(file.id);
    expect((await values(user, file.id, file.zero)).eligibility).toMatchObject({ state: 'eligible', rows: 0 });
    expect(await stateOf(file.id)).toEqual({ state: 'intake', storagePath });
    // Another upload sweeps stale intakes first: this one was idle for minutes, not a day.
    await upload(user, await cardWorkbook([row(LOJISTIK, '34 ABC 506', at(2025, 4, 4, 8, 0), '12,00')]));
    expect(await stateOf(file.id)).toEqual({ state: 'intake', storagePath });
    expect(await objectExists(runtime, 'import-sources', storagePath!)).toBe(true);
    expect((await values(user, file.id, file.positive)).eligibility).toMatchObject({ state: 'eligible', rows: 1 });
    expect((await stateOf(file.id)).state).toBe('draft');
  });

  it('an intake renewed between the expiry\'s read and its discard keeps its row and its file; the idle one is discarded (re-review N4)', async () => {
    const user = A.users.standardUser;
    const idle = await unknownFile(user, '34 ABC 507');
    const renewed = await unknownFile(user, '34 ABC 508');
    await owner.$executeRaw`UPDATE import_batches SET created_at = now() - interval '2 days', updated_at = now() - interval '2 days'
                             WHERE id IN (${idle.id}::uuid, ${renewed.id}::uuid)`;
    const idlePath = (await stateOf(idle.id)).storagePath!;
    const renewedPath = (await stateOf(renewed.id)).storagePath!;
    // The expiry reads both as stale; a promotion and demotion renews one before its discard.
    const racing = new Proxy(runtime, {
      get(target, prop) {
        if (prop === 'importBatch') {
          const real = target.importBatch;
          return new Proxy(real, {
            get(delegate, key) {
              if (key !== 'findMany') return Reflect.get(delegate, key);
              return async (args: Parameters<typeof real.findMany>[0]) => {
                const rows = await real.findMany(args);
                await owner.$executeRaw`UPDATE import_batches SET updated_at = now() WHERE id = ${renewed.id}::uuid`;
                return rows;
              };
            },
          });
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaService;
    const service = new BulkUploadsService(racing, new AuditService(runtime), storage, new StorageIntentsService(runtime, storage), {} as never);
    expect(await service.expireIntakes(A.organisationId)).toBe(1);
    expect(await stateOf(idle.id)).toEqual({ state: 'discarded', storagePath: null });
    expect(await objectExists(runtime, 'import-sources', idlePath)).toBe(false);
    expect(await stateOf(renewed.id)).toEqual({ state: 'intake', storagePath: renewedPath });
    expect(await objectExists(runtime, 'import-sources', renewedPath)).toBe(true);
    expect(await owner.auditLog.count({ where: { entityId: renewed.id, entity: 'import_batch', action: 'delete' } })).toBe(0);
    expect((await values(user, renewed.id, renewed.positive)).eligibility).toMatchObject({ state: 'eligible', rows: 1 });
  });

  /** The service over a client that changes the upload's sheet or header row (as another tab's PATCH would) right after this request's first read of it. */
  /**
   * The service is called directly, with no selected membership: the upload is
   * made membership-less (as an upload stored before memberships), so the
   * membership check passes and the race alone decides (test-only).
   */
  const detach = (id: string) => owner.$executeRaw`UPDATE import_batches SET membership_key = NULL WHERE id = ${id}::uuid`;

  function changedAfterRead(id: string, change: 'sheet' | 'header'): BulkUploadsService {
    let done = false;
    const racing = new Proxy(runtime, {
      get(target, prop) {
        if (prop === 'importBatch') {
          const real = target.importBatch;
          return new Proxy(real, {
            get(delegate, key) {
              if (key !== 'findFirst') return Reflect.get(delegate, key);
              return async (args: Parameters<typeof real.findFirst>[0]) => {
                const found = await real.findFirst(args);
                if (!done && found?.id === id) {
                  done = true;
                  if (change === 'sheet') await owner.$executeRaw`UPDATE import_batches SET sheet_name = 'Another sheet' WHERE id = ${id}::uuid`;
                  else await owner.$executeRaw`UPDATE import_batches SET header_row = COALESCE(header_row, 1) + 1 WHERE id = ${id}::uuid`;
                }
                return found;
              };
            },
          });
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaService;
    return new BulkUploadsService(racing, new AuditService(runtime), storage, new StorageIntentsService(runtime, storage), {} as never);
  }

  it.each(['sheet', 'header'] as const)('a final zero computed on a %s changed before the lock changes nothing: 409 bulk_preview_required, the draft and its file kept (PR2 review)', async (change) => {
    const user = A.users.standardUser;
    const file = await unknownFile(user, change === 'sheet' ? '34 ABC 509' : '34 ABC 510');
    expect((await values(user, file.id, file.positive)).eligibility).toMatchObject({ state: 'eligible', rows: 1 });
    const draft = await stateOf(file.id);
    expect(draft.state).toBe('draft');
    const before = await transitions(file.id);
    await detach(file.id);
    expect(await codeOf(changedAfterRead(file.id, change).values(user, file.id, { columns: COLUMNS, answers: file.zero } as never))).toBe('bulk_preview_required');
    expect(await stateOf(file.id)).toEqual(draft);
    expect(await transitions(file.id)).toEqual(before);
    expect(await objectExists(runtime, 'import-sources', draft.storagePath!)).toBe(true);
  });

  it('a legacy draft whose final zero was computed on a sheet changed before the lock is not retired: 409, its file kept (PR2 review)', async () => {
    const user = A.users.standardUser;
    const file = await unknownFile(user, '34 ABC 511');
    await owner.importBatch.update({ where: { id: file.id }, data: { state: 'draft' } });
    const path = (await stateOf(file.id)).storagePath!;
    await detach(file.id);
    expect(await codeOf(changedAfterRead(file.id, 'sheet').values(user, file.id, { columns: COLUMNS, answers: file.zero } as never))).toBe('bulk_preview_required');
    expect(await stateOf(file.id)).toEqual({ state: 'draft', storagePath: path });
    expect(await objectExists(runtime, 'import-sources', path)).toBe(true);
    expect(await transitions(file.id)).toEqual([]);
  });

  it.each(['sheet', 'header'] as const)('a preview whose positive count was computed on a %s changed before the lock leaves the intake unpromoted: 409 bulk_preview_required (PR2 review)', async (change) => {
    const user = A.users.standardUser;
    const file = await unknownFile(user, change === 'sheet' ? '34 ABC 512' : '34 ABC 513');
    const before = await stateOf(file.id);
    expect(before.state).toBe('intake');
    await detach(file.id);
    expect(await codeOf(changedAfterRead(file.id, change).preview(user, file.id, { columns: COLUMNS, answers: file.positive } as never))).toBe('bulk_preview_required');
    expect(await stateOf(file.id)).toEqual(before);
    expect(await transitions(file.id)).toEqual([]);
    expect(await recent(user)).toEqual([]);
    expect(await objectExists(runtime, 'import-sources', before.storagePath!)).toBe(true);
  });

  it('a final zero from the start leaves no draft and no transition', async () => {
    const user = A.users.standardUser;
    const file = await unknownFile(user, '34 ABC 502');
    expect((await values(user, file.id, file.zero)).eligibility).toMatchObject({ state: 'eligible', rows: 0 });
    expect((await stateOf(file.id)).state).toBe('intake');
    expect(await transitions(file.id)).toEqual([]);
    expect(await recent(user)).toEqual([]);
  });

  it('a legacy draft (stored before PR2, never promoted) at a final zero is still retired, its file removed', async () => {
    const user = A.users.standardUser;
    const file = await unknownFile(user, '34 ABC 503');
    // As the previous revision stored it: a draft with no promotion row.
    await owner.importBatch.update({ where: { id: file.id }, data: { state: 'draft' } });
    const path = (await stateOf(file.id)).storagePath!;
    await values(user, file.id, file.zero);
    expect(await stateOf(file.id)).toEqual({ state: 'discarded', storagePath: null });
    expect(await objectExists(runtime, 'import-sources', path)).toBe(false);
  });
});

// ── 6 ────────────────────────────────────────────────────────────────────────

describe("6. the tree's holdsRecords reads only the reader's records", () => {
  const tree = async (user: RequestUser, membership?: string) => ok(await http.call(user.id, 'GET', '/company-tree', undefined, membership));
  const holds = (answer: { nodes: { id: string; holdsRecords: boolean }[] }) => Object.fromEntries(answer.nodes.map((n) => [n.id, n.holdsRecords]));

  it('a super_admin of an empty company sees false everywhere after a sibling it cannot read gets a record; the masterkey sees the organisation', async () => {
    const H = A.subsidiaryId;
    const O = A.otherSubsidiaryId;
    const X = (await owner.subsidiary.create({ data: { organisationId: A.organisationId, legalName: 'Int-test X', geographyCode: 'UK', nodeType: 'company', parentId: H }, select: { id: true } })).id;
    const admin = await addMember(owner, A, UserRole.super_admin, { grants: [X] });
    const before = holds(await tree(admin, X));
    expect(Object.values(before).every((v) => v === false)).toBe(true);
    expect(before).toHaveProperty(X);

    await createRecord(runtime, A, { subsidiaryId: O, createdBy: A.users.masterkey.id });
    const after = holds(await tree(admin, X));
    expect(after).toEqual(before);

    const full = holds(await tree(A.users.masterkey));
    expect(full).toMatchObject({ [A.organisationId]: true, [O]: true, [X]: false });
  });
});
