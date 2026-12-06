import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { Prisma, type FuelBatch } from '@tonyai/db';
import type { RequestUser } from '../auth/auth.types';
import type { AuditService } from '../audit/audit.service';
import type { ApiErrorCode } from '@tonyai/shared-types';
import { errorBody, errorCodeOf } from '../common/api-error';
import type { ActivityRecordsService } from '../activity-records/activity-records.service';
import type { EvidenceService } from '../evidence/evidence.service';
import type { PrismaService } from '../prisma/prisma.service';
import { FuelBatchesService } from './fuel-batches.service';
import { lockAuthorAccess } from '../central-reporting/record-entities';
import { deciderFor } from '../activity-records/record-approver';

// The author's standing re-read under lock is mocked here; only when it is
// asked. (Its database proof went with `fuel-batch-lifecycle.int.spec.ts`,
// phase3 task 9.8.)
vi.mock('../central-reporting/record-entities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../central-reporting/record-entities')>()),
  lockAuthorAccess: vi.fn(async () => null),
}));
// The decider as the record cores verify it: the request's user unless a test says otherwise.
vi.mock('../activity-records/record-approver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../activity-records/record-approver')>()),
  deciderFor: vi.fn(async (_tx: unknown, user: unknown) => user),
  // Who decides is the record rule's own (`record-approver.spec.ts`); the package read only carries it.
  approversFor: vi.fn(async () => new Map()),
}));

/**
 * DB-free: the refusals the batch step owns (inc28-fuel-bulk D9; task 7.1) —
 * a batch no longer open, a submitter who is not its author, a decision
 * without the capability, a stale or missing submission, an empty return
 * reason, a batch or its record set changed since the read — and that a
 * refusal raised by a record's own core stops the step before the batch row
 * or its audit row is written. The record cores' own refusals at a batch's
 * step (evidence, approver) are proven against the database in
 * `test/int/bulk-upload-flow.int.spec.ts` and
 * `test/int/legacy-provider-batch.int.spec.ts`.
 */

const ORG = '00000000-0000-4000-8000-0000000000aa';
const COMPANY = '00000000-0000-4000-8000-000000000001';
const BATCH = '00000000-0000-4000-8000-0000000000b1';
const AUTHOR = '00000000-0000-4000-8000-0000000000f1';
const SUBMITTED_AT = new Date('2026-11-20T10:00:00.000Z');

const user = (role: RequestUser['role'], id = AUTHOR): RequestUser => ({
  id,
  email: 'x@tonyai.test',
  fullName: 'X',
  role,
  organisationId: ORG,
  accessibleSubsidiaryIds: [COMPANY],
  categoryGrants: {},
});

const batchOf = (over: Partial<FuelBatch> = {}): FuelBatch =>
  ({
    id: BATCH,
    organisationId: ORG,
    subsidiaryId: COMPANY,
    category: 'Mobile Combustion',
    reportedBySubsidiaryId: null,
    status: 'draft',
    createdBy: AUTHOR,
    submittedAt: null,
    submissionCount: 0,
    reviewNote: null,
    ...over,
  }) as FuelBatch;

const record = (id: string) => ({
  id,
  subsidiaryId: COMPANY,
  reportingYear: 2025,
  reportingPeriod: 'monthly',
  periodValue: 'March',
  status: 'submitted',
  submittedAt: SUBMITTED_AT,
});

function harness(seen: FuelBatch, options: { locked?: FuelBatch; recordsNow?: string[]; recordRefusal?: Error; live?: string[] } = {}) {
  const seenRecords = (options.live ?? ['r1', 'r2']).map(record);
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: BATCH }]),
    $executeRaw: vi.fn(async () => 1),
    fuelBatch: {
      findUniqueOrThrow: vi.fn(async () => options.locked ?? seen),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...seen, ...data })),
    },
    activityRecord: {
      findMany: vi.fn(async () => (options.recordsNow ?? seenRecords.map((r) => r.id)).map((id) => ({ id }))),
    },
    // phase3-round2-foundation: a submit's package review assignment — the
    // approver rule's facts (no author or super_admin known here: the fallback
    // queue) and the row it writes.
    subsidiary: { findUniqueOrThrow: vi.fn(async () => ({ organisationId: 'org-1' })) },
    profile: { findMany: vi.fn(async () => []) },
    userSubsidiaryAccess: { findMany: vi.fn(async () => []) },
    reviewAssignment: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: 'package-assignment' })),
      findMany: vi.fn(async () => []),
    },
  };
  const prisma = {
    $queryRaw: vi.fn(async () => []),
    fuelBatch: { findFirst: vi.fn(async () => seen) },
    activityRecord: { findMany: vi.fn(async () => seenRecords) },
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const refuse = async () => {
    if (options.recordRefusal) throw options.recordRefusal;
  };
  const records = {
    lockSeenRecord: vi.fn(async (_tx: unknown, r: { id: string }) => ({ ...r, location: null })),
    recomputeFor: vi.fn(async () => ({})),
    submitLocked: vi.fn(refuse),
    recallLocked: vi.fn(refuse),
    startReviewLocked: vi.fn(refuse),
    approveLocked: vi.fn(refuse),
    rejectLocked: vi.fn(refuse),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const service = new FuelBatchesService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    records as unknown as ActivityRecordsService,
    {} as EvidenceService,
  );
  vi.spyOn(service, 'detail').mockResolvedValue({ id: BATCH } as never);
  return { service, tx, prisma, records, audit };
}

const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => errorCodeOf(e) ?? (e as { getStatus?: () => number }).getStatus?.());

describe('FuelBatchesService — the step’s own refusals (task 7.1)', () => {
  it.each(['submitted', 'under_review', 'approved', 'withdrawn'])('refuses to submit a %s batch and writes nothing', async (status) => {
    const h = harness(batchOf({ status }));
    expect(await codeOf(h.service.submit(user('masterkey'), BATCH))).toBe('fuel_batch_not_open');
    expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.records.submitLocked).not.toHaveBeenCalled();
  });

  it('refuses a submit by anyone but the batch’s author, a masterkey included', async () => {
    const h = harness(batchOf());
    expect(await codeOf(h.service.submit(user('masterkey', '00000000-0000-4000-8000-0000000000f9'), BATCH))).toBe('record_submit_forbidden');
    expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
  });

  it('never moves a batch with no live record (every one voided), whatever the step', async () => {
    const approved = batchOf({ status: 'approved', submittedAt: SUBMITTED_AT, submissionCount: 1 });
    for (const step of [
      (h: ReturnType<typeof harness>) => h.service.startReview(user('super_admin', 'r'), BATCH, SUBMITTED_AT.toISOString()),
      (h: ReturnType<typeof harness>) => h.service.reject(user('super_admin', 'r'), BATCH, 'why', SUBMITTED_AT.toISOString()),
      (h: ReturnType<typeof harness>) => h.service.approve(user('super_admin', 'r'), BATCH, SUBMITTED_AT.toISOString()),
    ]) {
      const h = harness(approved, { live: [], recordsNow: [] });
      expect(await codeOf(step(h))).toBe('fuel_batch_not_open');
      expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
      expect(h.audit.record).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['review', 'approved'], ['review', 'under_review'], ['approve', 'approved'], ['reject', 'approved'], ['reject', 'draft'],
  ] as const)('refuses to %s a batch that is %s, before any record is touched', async (action, status) => {
    const h = harness(batchOf({ status, submittedAt: SUBMITTED_AT, submissionCount: 1 }));
    const reviewer = user('super_admin', 'r');
    const run = action === 'review'
      ? h.service.startReview(reviewer, BATCH, SUBMITTED_AT.toISOString())
      : action === 'approve'
        ? h.service.approve(reviewer, BATCH, SUBMITTED_AT.toISOString())
        : h.service.reject(reviewer, BATCH, 'why', SUBMITTED_AT.toISOString());
    expect(await codeOf(run)).toBe('record_changed');
    expect(h.records.startReviewLocked).not.toHaveBeenCalled();
    expect(h.records.approveLocked).not.toHaveBeenCalled();
    expect(h.records.rejectLocked).not.toHaveBeenCalled();
    expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
  });

  it('refuses a recall by anyone but the batch’s author, before any record is touched', async () => {
    const h = harness(batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1 }));
    expect(await codeOf(h.service.recall(user('masterkey', '00000000-0000-4000-8000-0000000000f9'), BATCH))).toBe('record_author_forbidden');
    expect(h.records.recallLocked).not.toHaveBeenCalled();
    expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
  });

  it.each(['standard_user', 'auditor'] as const)('refuses a %s any decision before reading the batch', async (role) => {
    const h = harness(batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT }));
    for (const step of [
      h.service.startReview(user(role, 'f'), BATCH),
      h.service.approve(user(role, 'f'), BATCH, SUBMITTED_AT.toISOString()),
      h.service.reject(user(role, 'f'), BATCH, 'reason', SUBMITTED_AT.toISOString()),
    ]) {
      expect(await step.catch((e: unknown) => e)).toBeInstanceOf(ForbiddenException);
    }
    expect(h.prisma.fuelBatch.findFirst).not.toHaveBeenCalled();
  });

  it.each(['', '   ', '\n'])('refuses a return with the reason %j before reading the batch', async (reason) => {
    const h = harness(batchOf({ status: 'under_review', submittedAt: SUBMITTED_AT }));
    expect(await codeOf(h.service.reject(user('super_admin', 'r'), BATCH, reason, SUBMITTED_AT.toISOString()))).toBe('validation_failed');
    expect(h.prisma.fuelBatch.findFirst).not.toHaveBeenCalled();
  });

  it('refuses an approval or a return naming another submission, or none', async () => {
    const seen = batchOf({ status: 'under_review', submittedAt: SUBMITTED_AT, submissionCount: 1 });
    for (const stale of ['2026-11-19T10:00:00.000Z', null, undefined]) {
      const h = harness(seen);
      expect(await codeOf(h.service.approve(user('super_admin', 'r'), BATCH, stale))).toBe('record_changed');
      expect(await codeOf(h.service.reject(user('super_admin', 'r'), BATCH, 'why', stale))).toBe('record_changed');
      expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
      expect(h.records.approveLocked).not.toHaveBeenCalled();
    }
  });

  it('refuses a step when the batch moved between the read and the lock (recalled and resubmitted)', async () => {
    const seen = batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1 });
    const h = harness(seen, { locked: batchOf({ status: 'submitted', submittedAt: new Date(), submissionCount: 2 }) });
    expect(await codeOf(h.service.approve(user('super_admin', 'r'), BATCH, SUBMITTED_AT.toISOString()))).toBe('record_changed');
    expect(h.records.approveLocked).not.toHaveBeenCalled();
  });

  it('refuses a step when a record was added to or removed from the batch since the read', async () => {
    for (const now of [['r1'], ['r1', 'r2', 'r3']]) {
      const h = harness(batchOf(), { recordsNow: now });
      expect(await codeOf(h.service.submit(user('masterkey'), BATCH))).toBe('record_changed');
      expect(h.records.submitLocked).not.toHaveBeenCalled();
      expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
    }
  });

  it.each<[ApiErrorCode, number]>([
    ['not_record_approver', 403],
    ['evidence_required', 409],
    ['variance_reason_required', 422],
  ])('lets a record core’s %s stop the step before the batch row and its audit row', async (code, status) => {
    const refusal = Object.assign(new Error(code), { getResponse: () => errorBody(code, code), getStatus: () => status });
    const h = harness(batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1 }), { recordRefusal: refusal });
    expect(await h.service.approve(user('masterkey', 'm'), BATCH, SUBMITTED_AT.toISOString()).catch((e: unknown) => e)).toBe(refusal);
    expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('records a masterkey’s approval of a batch it formed as a self-approval, and another’s as an approval', async () => {
    const pending = batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1 });
    const own = harness(pending);
    await own.service.approve(user('masterkey', AUTHOR), BATCH, SUBMITTED_AT.toISOString());
    expect(own.audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'self_approve', entity: 'fuel_batch' }), own.tx);
    const other = harness(pending);
    await other.service.approve(user('super_admin', 'r'), BATCH, SUBMITTED_AT.toISOString());
    expect(other.audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'approve' }), other.tx);
  });

  it('records a second masterkey’s approval of a masterkey’s batch as an approval, not a self-approval (Phase 3, item 04)', async () => {
    const pending = batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1 });
    const second = harness(pending);
    await second.service.approve(user('masterkey', '00000000-0000-4000-8000-0000000000f9'), BATCH, SUBMITTED_AT.toISOString());
    expect(second.audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'approve', entity: 'fuel_batch' }), second.tx);
    expect(second.audit.record).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'self_approve' }), second.tx);
  });
});

describe('FuelBatchesService — the author’s standing at the write (WP9 PR B review, P1)', () => {
  it('refuses an author since made an auditor before reading anything: submit, recall, declarations, withdraw', async () => {
    const h = harness(batchOf());
    const auditor = user('auditor');
    expect(await codeOf(h.service.submit(auditor, BATCH))).toBe('record_submit_forbidden');
    expect(await codeOf(h.service.recall(auditor, BATCH))).toBe(403);
    expect(await codeOf(h.service.changeDeclarations(auditor, BATCH, { usage: 'on_road' }))).toBe(403);
    expect(await codeOf(h.service.withdraw(auditor, BATCH, 'why'))).toBe(403);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    expect(h.prisma.fuelBatch.findFirst).not.toHaveBeenCalled();
  });

  it('re-reads the author’s access to the batch’s company and category inside submit and recall, never inside a decision', async () => {
    vi.mocked(lockAuthorAccess).mockClear();
    const h = harness(batchOf());
    expect(await codeOf(h.service.submit(user('standard_user'), BATCH))).toBe('ok');
    expect(lockAuthorAccess).toHaveBeenCalledWith(h.tx, user('standard_user'), COMPANY, 'Mobile Combustion', 'edit');
    const submitted = batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1 });
    vi.mocked(lockAuthorAccess).mockClear();
    expect(await codeOf(harness(submitted).service.recall(user('standard_user'), BATCH))).toBe('ok');
    expect(lockAuthorAccess).toHaveBeenCalledTimes(1);
    vi.mocked(lockAuthorAccess).mockClear();
    expect(await codeOf(harness(submitted).service.startReview(user('super_admin', 'r'), BATCH, SUBMITTED_AT.toISOString()))).toBe('ok');
    expect(lockAuthorAccess).not.toHaveBeenCalled();
  });

  it('stops the step when the re-read refuses (a grant withdrawn since the request): no record, batch or audit row moves', async () => {
    vi.mocked(lockAuthorAccess).mockRejectedValueOnce(new ForbiddenException('Your role may not modify activity records'));
    const h = harness(batchOf());
    expect(await codeOf(h.service.submit(user('standard_user'), BATCH))).toBe(403);
    expect(h.records.submitLocked).not.toHaveBeenCalled();
    expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

describe('taking a batch into review names the submission shown (WP9 PR B review, P2)', () => {
  it('refuses a review that names no submission, or another one, and moves nothing', async () => {
    const submitted = batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1 });
    for (const seen of [undefined, '2026-11-19T10:00:00.000Z']) {
      const h = harness(submitted);
      expect(await codeOf(h.service.startReview(user('super_admin', 'r'), BATCH, seen))).toBe('record_changed');
      expect(h.records.startReviewLocked).not.toHaveBeenCalled();
      expect(h.tx.fuelBatch.update).not.toHaveBeenCalled();
    }
  });
});

describe('a declarations rebuild takes single entry’s year locks first (review of the single-entry fix)', () => {
  it('locks every year it will write, in one order, before its first new record', async () => {
    const h = harness(batchOf({ source: 'petrol_ofisi', usage: 'on_road' } as Partial<FuelBatch>));
    const tx = h.tx as Record<string, unknown>;
    tx.fuelRow = { findMany: vi.fn(async () => [
      { fuel: 'petrol', year: 2026, month: 1, litres: new Prisma.Decimal('5') },
      { fuel: 'diesel', year: 2025, month: 12, litres: new Prisma.Decimal('7') },
    ]) };
    (h.tx.activityRecord.findMany as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    (h.tx.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    const stop = new Error('stop at the first new record');
    (h.records as Record<string, unknown>).previewCreate = vi.fn(async () => { throw stop; });
    const rebuild = (h.service as unknown as { rebuild(t: unknown, u: RequestUser, b: FuelBatch): Promise<unknown> }).rebuild.bind(h.service);
    await expect(rebuild(h.tx, user('standard_user'), batchOf({ source: 'petrol_ofisi', usage: 'on_road' } as Partial<FuelBatch>))).rejects.toBe(stop);
    const sqlOf = (s: unknown) => (Array.isArray(s) ? s.join('?') : String(s));
    const yearLocks = h.tx.$executeRaw.mock.calls
      .map((call, i) => ({ sql: sqlOf((call as unknown[])[0]), values: (call as unknown[]).slice(1), order: h.tx.$executeRaw.mock.invocationCallOrder[i]! }))
      .filter((c) => c.sql.includes("hashtext('tonyai.single_entry_period')"));
    expect(yearLocks.map((l) => l.values[2])).toEqual([2025, 2026]);
    const firstCreate = ((h.records as Record<string, unknown>).previewCreate as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(yearLocks.every((l) => l.order < firstCreate)).toBe(true);
  });
});

describe('a tanker declaration change is audited whole (WP9 PR B review, P2)', () => {
  it('names the fuel, usage, year and month before and after, the unchanged ones included', async () => {
    const h = harness(batchOf({ source: 'tanker', usage: 'stationary' } as Partial<FuelBatch>));
    (h.tx as Record<string, unknown>).$queryRaw = vi.fn(async (strings: unknown) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
      return sql.includes('DISTINCT fuel') ? [{ fuel: 'diesel', year: 2025, month: 3 }] : [{ id: BATCH }];
    });
    (h.tx as Record<string, unknown>).fuelRow = { updateMany: vi.fn(async () => ({ count: 1 })) };
    vi.spyOn(h.service as unknown as { rebuild: () => Promise<unknown[]> }, 'rebuild').mockResolvedValue([]);
    await h.service.changeDeclarations(user('standard_user'), BATCH, { usage: 'stationary', month: 4 });
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.anything(),
      {
        action: 'update',
        entity: 'fuel_batch',
        entityId: BATCH,
        diff: {
          declarations: {
            before: { usage: 'stationary', fuel: 'diesel', year: 2025, month: 3 },
            after: { usage: 'stationary', fuel: 'diesel', year: 2025, month: 4 },
          },
        },
      },
      h.tx,
    );
  });
});

describe('a batch decision’s audit row names the verified decider (second review of the branch, P2)', () => {
  it('stamps the role the record cores verified in the transaction, not the request’s', async () => {
    const submitted = batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1, createdBy: 'someone-else' });
    const h = harness(submitted);
    const requested = user('masterkey', 'r');
    vi.mocked(deciderFor).mockImplementationOnce(async (_tx, u) => ({ ...u, role: 'super_admin' }));
    await h.service.approve(requested, BATCH, SUBMITTED_AT.toISOString());
    // PR2: with the package's current attempt, so its stored route decides.
    expect(deciderFor).toHaveBeenCalledWith(h.tx, requested, expect.objectContaining({
      createdBy: 'someone-else', subsidiaryId: COMPANY, submissionCount: 1, status: 'submitted', subject: 'package',
    }), 'approve');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ role: 'super_admin' }), expect.objectContaining({ action: 'approve' }), h.tx);
  });
});

describe('a decision holds its decider’s profile for the whole step (third review of the branch, P2)', () => {
  const sqlOf = (call: unknown[]) => (Array.isArray(call[0]) ? (call[0] as string[]).join('?') : String(call[0]));
  it('locks the decider’s profile row before the records are decided, and an author’s step does not', async () => {
    const submitted = batchOf({ status: 'submitted', submittedAt: SUBMITTED_AT, submissionCount: 1, createdBy: 'someone-else' });
    const h = harness(submitted);
    await h.service.approve(user('super_admin', 'r'), BATCH, SUBMITTED_AT.toISOString());
    const calls = h.tx.$queryRaw.mock.calls.map((c) => sqlOf(c as unknown[]));
    const profileLock = calls.findIndex((sql) => /FROM profiles .*FOR SHARE/s.test(sql));
    expect(profileLock).toBeGreaterThan(-1);
    expect(h.records.lockSeenRecord.mock.invocationCallOrder[0]!).toBeGreaterThan(h.tx.$queryRaw.mock.invocationCallOrder[profileLock]!);
    const author = harness(batchOf());
    await author.service.submit(user('standard_user'), BATCH);
    expect(author.tx.$queryRaw.mock.calls.map((c) => sqlOf(c as unknown[])).some((sql) => /FROM profiles/.test(sql))).toBe(false);
  });
});

describe('a bulk submit takes its outcome from the step’s commit (fourth review of the branch, P2)', () => {
  it('reports a committed batch as submitted even when reading it afterwards would fail, and never reads it', async () => {
    const h = harness(batchOf());
    const detail = vi.spyOn(h.service, 'detail').mockRejectedValue(new Error('read failed'));
    const out = await h.service.bulkSubmit(user('standard_user'), [BATCH]);
    expect(out).toEqual({ submitted: [BATCH], failed: [] });
    expect(h.tx.fuelBatch.update).toHaveBeenCalled();
    expect(detail).not.toHaveBeenCalled();
  });
});

describe('a batch step\'s audit row, as the batch\'s history reads it (INC-2.6 §1.2)', () => {
  it('names the stored id whatever the path\'s spelling, and a submit carries its number and variance reason', async () => {
    const h = harness(batchOf({ submissionCount: 1 } as Partial<FuelBatch>));
    await h.service.submit(user('standard_user'), BATCH.toUpperCase(), '  New generator  ');
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'submit',
        entityId: BATCH,
        diff: expect.objectContaining({ submission: 2, varianceReason: 'New generator' }),
      }),
      h.tx,
    );
  });
});

describe('FuelBatchesService — the selected company (phase3 design D3, D6)', () => {
  // ROOT, A and B of one organisation, one submitted batch each; the masterkey has selected B.
  const ROOT = '00000000-0000-4000-8000-0000000000c0';
  const A = '00000000-0000-4000-8000-0000000000ca';
  const B = '00000000-0000-4000-8000-0000000000cb';
  const ORG_WIDE = [ROOT, A, B];
  const batchIn = (subsidiaryId: string) => batchOf({ id: `00000000-0000-4000-8000-000000000${subsidiaryId.slice(-2)}d`, subsidiaryId, status: 'submitted' });
  const BATCHES = ORG_WIDE.map(batchIn);

  type Where = Record<string, unknown>;
  /** The `where` shapes `filterWhere` and `visible` build: AND, OR, equality and `in`. */
  const matches = (row: Record<string, unknown>, where: Where): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'AND') return (cond as Where[]).every((w) => matches(row, w));
      if (key === 'OR') return (cond as Where[]).some((w) => matches(row, w));
      if (cond !== null && typeof cond === 'object') {
        const op = cond as { in?: unknown[] };
        if (!op.in) throw new Error(`unsupported condition on ${key}: ${JSON.stringify(cond)}`);
        return op.in.includes(row[key]);
      }
      return row[key] === cond;
    });

  function directory() {
    const pick = (where: Where) => BATCHES.filter((b) => matches(b as unknown as Record<string, unknown>, where));
    const prisma = {
      fuelBatch: {
        findMany: vi.fn(async ({ where }: { where: Where }) => pick(where)),
        count: vi.fn(async ({ where }: { where: Where }) => pick(where).length),
        findFirst: vi.fn(async ({ where }: { where: Where }) => pick(where)[0] ?? null),
      },
    };
    const service = new FuelBatchesService(prisma as unknown as PrismaService, {} as AuditService, {} as ActivityRecordsService, {} as EvidenceService);
    // The row shaping is not under test here: each batch as its company.
    vi.spyOn(service, 'dtos').mockImplementation(async (_u, batches) => batches.map((b) => ({ id: b.id, subsidiaryId: b.subsidiaryId })) as never);
    return { service, prisma };
  }
  const companies = (rows: Array<{ subsidiaryId: string }>) => rows.map((r) => r.subsidiaryId);
  const masterkey = (viewSubsidiaryId: string | null): RequestUser => ({ ...user('masterkey'), accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId });

  it('a masterkey with B selected lists and counts B\'s batches only', async () => {
    const { service } = directory();
    expect(companies(await service.list(masterkey(B), {}))).toEqual([B]);
    expect(await service.metadata(masterkey(B), {})).toEqual({ total: 1 });
  });

  it('with no selection lists the organisation', async () => {
    const { service } = directory();
    expect(companies(await service.list(masterkey(null), {})).sort()).toEqual([...ORG_WIDE].sort());
  });

  it('A requested while viewing B is empty', async () => {
    const { service } = directory();
    expect(await service.list(masterkey(B), { subsidiaryId: A })).toEqual([]);
    expect(await service.metadata(masterkey(B), { subsidiaryId: A })).toEqual({ total: 0 });
  });

  it('a company role (no view) is unaffected', async () => {
    const { service } = directory();
    const superAdmin: RequestUser = { ...user('super_admin'), accessibleSubsidiaryIds: [A, B] };
    expect(companies(await service.list(superAdmin, {})).sort()).toEqual([A, B].sort());
  });

  it('the masterkey queue from a masterkey ignores the view; from a super_admin it does not', async () => {
    const { service } = directory();
    expect(companies(await service.list(masterkey(B), { queue: 'masterkey' })).sort()).toEqual([...ORG_WIDE].sort());
    expect(companies(await service.list(masterkey(B), { queue: 'company' }))).toEqual([B]);
    // A view on a super_admin is never set by the guard; set here to prove the flag alone cannot widen.
    const superAdmin: RequestUser = { ...user('super_admin'), accessibleSubsidiaryIds: [A, B], viewSubsidiaryId: B };
    expect(companies(await service.list(superAdmin, { queue: 'masterkey' }))).toEqual([B]);
  });

  it('a single read by id still answers A\'s batch while B is selected', async () => {
    const { service } = directory();
    await expect(service.visible(masterkey(B), batchIn(A).id)).resolves.toMatchObject({ subsidiaryId: A });
  });
});

// ── phase3 task 9.7: an upload's package ────────────────────────────────────

const UPLOAD = '00000000-0000-4000-8000-0000000000c1';
const LOCATION = '00000000-0000-4000-8000-0000000000d1';
const UPLOADER = '00000000-0000-4000-8000-0000000000f9';

const packageOf = (over: Partial<FuelBatch> = {}): FuelBatch =>
  batchOf({
    source: 'bulk',
    fuelAccountId: null,
    invoiceRef: null,
    sequence: null,
    usage: null,
    importBatchId: UPLOAD,
    locationId: LOCATION,
    createdBy: UPLOADER,
    reviewedBy: null,
    withdrawnBy: null,
    createdAt: new Date('2026-12-01T09:00:00.000Z'),
    updatedAt: new Date('2026-12-01T09:00:00.000Z'),
    ...over,
  } as Partial<FuelBatch>);

const sqlText = (strings: unknown) => (Array.isArray(strings) ? (strings as string[]).join('?') : String(strings));

function readHarness(batch: FuelBatch) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const prisma = {
    fuelBatch: { findFirst: vi.fn(async () => batch), findMany: vi.fn(async () => [batch]) },
    subsidiary: { findMany: vi.fn(async () => [{ id: COMPANY, legalName: 'Alpha Lojistik A.Ş.', tradingName: 'Alpha' }]) },
    fuelAccount: { findMany: vi.fn(async () => []) },
    location: { findMany: vi.fn(async () => [{ id: LOCATION, name: 'Gebze Depo' }]) },
    importBatch: { findMany: vi.fn(async () => [{ id: UPLOAD, fileName: 'filo-2025.xlsx', uploadedBy: UPLOADER }]) },
    profile: { findMany: vi.fn(async () => [{ id: UPLOADER, email: 'u@tonyai.test', fullName: 'Uploader' }]) },
    activityRecord: {
      findMany: vi.fn(async () => [
        { id: 'r1', fuelBatchId: batch.id, calculation: { factorId: 'f1', tCo2e: 1.5 }, reportedBySubsidiaryId: null, createdBy: UPLOADER, subsidiaryId: COMPANY, status: 'draft', entryParty: 'central_reporter' },
        { id: 'r2', fuelBatchId: batch.id, calculation: { factorId: 'f1', tCo2e: 0.25 }, reportedBySubsidiaryId: null, createdBy: UPLOADER, subsidiaryId: COMPANY, status: 'draft', entryParty: 'central_reporter' },
      ]),
    },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlText(strings);
      queries.push({ sql, values });
      if (sql.includes("fields->>'fuel' AS fuel, count(*)")) {
        return [
          { id: batch.id, fuel: 'diesel', rows: 3, quantity: '150.5' },
          { id: batch.id, fuel: 'petrol', rows: 1, quantity: '20' },
        ];
      }
      if (sql.includes('SELECT DISTINCT fuel_batch_id::text AS id, year, CASE')) {
        return [
          { id: batch.id, year: 2025, month: null },
          { id: batch.id, year: 2025, month: 1 },
          { id: batch.id, year: 2025, month: 3 },
        ];
      }
      if (sql.includes("(skip_reason = 'out_of_scope') AS out_of_scope")) {
        return [
          { id: batch.id, out_of_scope: true, rows: 6249, quantity: '272535.82' },
          { id: batch.id, out_of_scope: false, rows: 3, quantity: null },
        ];
      }
      if (sql.includes('FROM evidence e') && sql.includes('ANY(')) return [{ batch: batch.id, id: 'e1', fileName: 'statement.pdf' }];
      if (sql.includes('FROM bulk_rows') && sql.includes('ORDER BY row_number, id')) {
        return [
          { id: 'row-1', row: 2, fields: { plate: '34ABC101', product: 'Motorin', fuel: 'diesel', usage: 'on_road', at: '2025-03-14T08:41:00' }, period_kind: 'monthly', year: 2025, month: 3, quantity: '100.50', state: 'packaged' },
          { id: 'row-2', row: 9, fields: { plate: 'DEPO1', fuel: 'diesel', usage: 'off_road' }, period_kind: 'annual', year: 2025, month: null, quantity: '30', state: 'packaged' },
        ];
      }
      if (sql.includes('FROM bulk_rows') && sql.includes('count(*)::int AS total')) return [{ total: 2, quantity: '130.50' }];
      return [];
    }),
  };
  const service = new FuelBatchesService(
    prisma as unknown as PrismaService,
    { record: vi.fn(async () => undefined) } as unknown as AuditService,
    {} as ActivityRecordsService,
    {} as EvidenceService,
  );
  return { service, prisma, queries };
}

describe('FuelBatchesService — an upload’s package read (phase3 task 9.7)', () => {
  it('states the entity, the period range, rows, totals by fuel, tCO2e, evidence, the uploader and the entity’s attributed skips', async () => {
    const h = readHarness(packageOf());
    const [dto] = await h.service.dtos(user('masterkey'), [packageOf()]);
    expect(dto).toMatchObject({
      source: 'bulk',
      subsidiaryName: 'Alpha',
      accountId: null,
      invoiceRef: null,
      sequence: null,
      usage: null,
      hasSiblings: false,
      rowCount: 4,
      litres: '170.5',
      tCo2e: 1.75,
      uploaders: [{ id: UPLOADER, name: 'Uploader' }],
      periods: [{ year: 2025, month: 1 }, { year: 2025, month: 3 }],
      package: {
        uploadId: UPLOAD,
        fileName: 'filo-2025.xlsx',
        locationId: LOCATION,
        locationName: 'Gebze Depo',
        entityName: 'Gebze Depo',
        uploader: { id: UPLOADER, name: 'Uploader' },
        enteredByCentralReporter: true,
        periodRange: { first: { year: 2025, month: null }, last: { year: 2025, month: 3 } },
        unit: 'litres',
        totalsByFuel: [
          { fuel: 'diesel', rows: 3, quantity: '150.5' },
          { fuel: 'petrol', rows: 1, quantity: '20' },
        ],
        evidence: [{ id: 'e1', fileName: 'statement.pdf' }],
        upload: { outOfScope: { rows: 6249, quantity: '272535.82' }, skipped: { rows: 3, quantity: null } },
      },
    });
    // A package never reads provider rows or accounts.
    expect(h.prisma.fuelAccount.findMany).not.toHaveBeenCalled();
  });

  it('names a company’s own package by the company, and a provider batch carries no package', async () => {
    const h = readHarness(packageOf({ locationId: null }));
    const [own] = await h.service.dtos(user('masterkey'), [packageOf({ locationId: null })]);
    expect(own!.package).toMatchObject({ locationId: null, locationName: null, entityName: 'Alpha' });

    const provider = batchOf({ source: 'shell', fuelAccountId: 'acc-1', invoiceRef: '2025-03-1', sequence: 1, usage: 'on_road', importBatchId: null, locationId: null, createdAt: new Date(), updatedAt: new Date() } as Partial<FuelBatch>);
    const p = readHarness(provider);
    const [dto] = await p.service.dtos(user('masterkey'), [provider]);
    expect(dto).toMatchObject({ source: 'shell', invoiceRef: '2025-03-1', sequence: 1, usage: 'on_road', package: null });
  });

  it('answers the package’s rows with the plate, filtered, and the total of every row the filter keeps', async () => {
    const h = readHarness(packageOf());
    const out = await h.service.packageRows(user('masterkey'), BATCH, { fuel: 'diesel', usage: 'on_road', year: 2025, month: 3, plate: '34 abc', limit: 10 });
    expect(out).toMatchObject({ total: 2, quantity: '130.5', unit: 'litres' });
    expect(out.rows[0]).toEqual({
      id: 'row-1', row: 2, at: '2025-03-14T08:41:00', plate: '34ABC101', product: 'Motorin', fuel: 'diesel', usage: 'on_road',
      period: { year: 2025, month: 3 }, quantity: '100.5', recordNo: null, invoiceNo: null, state: 'packaged',
    });
    expect(out.rows[1]!.period).toEqual({ year: 2025, month: null });
    const page = h.queries.find((q) => q.sql.includes('ORDER BY row_number, id'))!;
    // Every filter is a bound value, the plate in its normalised form; the package itself scopes the rows.
    const filter = page.values[0] as Prisma.Sql;
    expect(filter.sql).toContain('fuel_batch_id =');
    expect(filter.values).toEqual([BATCH, 'diesel', 'on_road', 2025, 3, '%34ABC%']);
    expect((page.values[1] as Prisma.Sql).values).toEqual([10, 0]);
    // The total is of the same filter, unpaged.
    expect(h.queries.find((q) => q.sql.includes('AS total'))!.values[0]).toBe(filter);
  });

  it('refuses the package rows of a provider batch as unknown, and a package outside the reader’s scope as unknown', async () => {
    const provider = batchOf({ source: 'shell', fuelAccountId: 'acc-1', invoiceRef: 'X', sequence: 1, usage: 'on_road', importBatchId: null } as Partial<FuelBatch>);
    expect(await codeOf(readHarness(provider).service.packageRows(user('masterkey'), BATCH, {}))).toBe('fuel_batch_not_found');
    const h = readHarness(packageOf());
    h.prisma.fuelBatch.findFirst.mockResolvedValueOnce(null as never);
    expect(await codeOf(h.service.packageRows(user('standard_user'), BATCH, {}))).toBe('fuel_batch_not_found');
  });

  it('refuses a declarations change on a package: its fuel, usage and period are settled by its upload', async () => {
    const h = readHarness(packageOf({ createdBy: AUTHOR }));
    expect(await codeOf(h.service.changeDeclarations(user('standard_user'), BATCH, { usage: 'off_road' }))).toBe('validation_failed');
  });
});

describe('FuelBatchesService — a package’s lifecycle settles its upload (phase3 D9)', () => {
  it('a submit of an upload’s package asks, in the step, whether the upload’s send is finished', async () => {
    const h = harness(packageOf({ createdBy: AUTHOR }));
    await h.service.submit(user('standard_user'), BATCH);
    const calls = h.tx.$executeRaw.mock.calls as unknown as unknown[][];
    const settle = calls.find(([strings]) => sqlText(strings).includes("UPDATE import_batches i SET status = 'completed'"));
    expect(settle).toBeDefined();
    expect(settle!.slice(1)).toEqual([UPLOAD]);
  });

  it('a provider batch’s submit touches no upload', async () => {
    const h = harness(batchOf());
    await h.service.submit(user('standard_user'), BATCH);
    expect((h.tx.$executeRaw.mock.calls as unknown as unknown[][]).some(([strings]) => sqlText(strings).includes('import_batches'))).toBe(false);
  });

  it('a withdrawal takes the package’s rows with it, freeing their repeat keys, and audits their count', async () => {
    const executed: string[] = [];
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = sqlText(strings);
        executed.push(sql);
        if (sql.includes('FOR UPDATE')) return [{ id: BATCH }];
        if (sql.includes('UPDATE bulk_rows')) return [{ rows: 4, litres: '170.5' }];
        if (sql.includes('UPDATE fuel_rows')) return [{ rows: 0, litres: null }];
        return [];
      }),
      $executeRaw: vi.fn(async (strings: TemplateStringsArray) => void executed.push(sqlText(strings))),
      fuelBatch: { findUniqueOrThrow: vi.fn(async () => packageOf({ createdBy: AUTHOR })), update: vi.fn(async () => ({})) },
      activityRecord: { findMany: vi.fn(async () => []) },
    };
    const audit = { record: vi.fn(async () => undefined) };
    const service = new FuelBatchesService(
      { fuelBatch: { findFirst: vi.fn(async () => packageOf({ createdBy: AUTHOR })) }, $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) } as unknown as PrismaService,
      audit as unknown as AuditService,
      {} as ActivityRecordsService,
      { removeBlobs: vi.fn() } as unknown as EvidenceService,
    );
    vi.spyOn(service, 'detail').mockResolvedValue({ id: BATCH } as never);
    await service.withdraw(user('standard_user'), BATCH, 'Wrong file');
    const withdrawRows = executed.find((sql) => sql.includes('UPDATE bulk_rows'))!;
    expect(withdrawRows).toContain("SET state = 'withdrawn'");
    expect(withdrawRows).toContain("state = 'packaged'");
    expect(executed.some((sql) => sql.includes("UPDATE import_batches i SET status = 'completed'"))).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'retract', diff: expect.objectContaining({ rows: 4, litres: '170.5' }) }),
      tx,
    );
  });
});
