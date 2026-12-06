import { createApprovalTenant } from './tr-releases';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActivityRecordStatus, UserRole, type Prisma } from '@tonyai/db';
import {
  EvidenceRequiredError,
  PeriodLockedError,
  RecordChangedError,
} from '../../src/activity-records/errors';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { BulkSubmitService } from '../../src/bulk-upload/bulk-submit.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import {
  addMember,
  attachEvidence,
  backendPid,
  connect,
  connectOwner,
  createRecord,
  deferred,
  holdBefore,
  settledOrBlocked,
  type Tenant,
} from './db';
import { lifecycleServices, pdfFile, storageStub } from './services';

/**
 * F03 (Part C): lifecycle, period and evidence writers race.
 *
 * Each test holds request A just before its write — after every read and
 * check it makes — starts request B, and releases A once B has either
 * finished or is waiting on a lock. Under the lifecycle protocol
 * (`lifecycle-lock.ts`) B must be WAITING: A holds the period or row lock B
 * needs, so B's own checks run after A commits and see A's result. Each pair
 * runs in both orders. Every test asserts the final state is one a serial
 * order of the two calls could produce, that the loser got a typed refusal
 * (never a raw database error), and that the audit trail has one row per
 * successful call.
 *
 * Without the protocol B is not blocked: it finishes while A is held, A then
 * writes over B's result, and the final state is invalid — a submitted record
 * in a locked period, a record created into a closed period, a submitted
 * record whose evidence was detached, an edit landing on an approved record.
 */

let a: PrismaService;
let b: PrismaService;
let observer: PrismaService;
let owner: PrismaService;
let tenant: Tenant;
/** A second super_admin of the company: a standard user's record is decided
 *  by its company's super_admins (INC-2.6 §1.1), so two racing deciders of
 *  one record are two of them. */
let secondSuperAdmin: RequestUser;

beforeAll(() => {
  a = connect();
  b = connect();
  observer = connect();
  owner = connectOwner();
});

afterAll(async () => {
  await Promise.all([a, b, observer, owner].map((c) => c.$disconnect()));
});

beforeEach(async () => {
  tenant = await createApprovalTenant();
  secondSuperAdmin = await addMember(owner, tenant, UserRole.super_admin, { grants: [tenant.subsidiaryId] });
});

afterEach(async () => {
  await tenant.cleanup();
});

type Services = ReturnType<typeof lifecycleServices>;
type Outcome = 'ok' | unknown;

const outcome = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    () => 'ok' as const,
    (err: unknown) => err,
  );

/**
 * A is held just before its first `model.operation`; B runs; A is released
 * when B has settled or is blocked on a lock. Returns both outcomes and which
 * of the two B did.
 */
async function race(
  hold: [Prisma.ModelName, string | string[]],
  first: (s: Services) => Promise<unknown>,
  second: (s: Services) => Promise<unknown>,
) {
  const held = holdBefore(a, hold[0], hold[1]);
  const pidB = await backendPid(b);
  const firstOutcome = outcome(first(lifecycleServices(held.client)));
  await held.reached();
  const secondPromise = second(lifecycleServices(b));
  const secondOutcome = outcome(secondPromise);
  const how = await settledOrBlocked(secondPromise, pidB, observer);
  held.release();
  return { first: await firstOutcome, second: await secondOutcome, how };
}

async function statusOf(id: string) {
  return (await observer.activityRecord.findUniqueOrThrow({ where: { id } })).status;
}

async function auditActions(entityId: string) {
  const rows = await observer.auditLog.findMany({ where: { entityId }, select: { action: true } });
  return rows.map((r) => r.action).sort();
}

async function linkCount(recordId: string) {
  return observer.activityRecordEvidence.count({ where: { activityRecordId: recordId } });
}

async function lockCount() {
  return observer.periodLock.count({ where: { subsidiaryId: tenant.subsidiaryId } });
}

const january = {
  reportingYear: 2026,
  reportingPeriod: 'monthly',
  periodValue: 'January',
} as const;

const lockJanuary = (s: Services) =>
  s.periodLocks.lock(tenant.users.masterkey, { subsidiaryId: tenant.subsidiaryId, ...january });

/**
 * A draft the data-entry user can submit: an evidence-required category with
 * its file, and the engine's own figure (K11 recomputes it at submit).
 */
async function submittableDraft(data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {}) {
  const record = await createRecord(a, tenant, data, { priced: true });
  const file = await attachEvidence(a, tenant, [record.id]);
  return { record, file };
}

describe('F03 — edit, submit and approve', () => {
  // Water: an edit recomputes the calculation, and Water is the one category
  // that may be stored without an emission factor — so these tests do not
  // depend on the seed's factor library.
  const water = { category: 'Water', activityUnit: 'cubic_metres' };

  it('an edit held before its write: the submit waits, then is a lost race — the author submits the edited figure again', async () => {
    const { record } = await submittableDraft(water);
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.update(tenant.users.standardUser, record.id, { activityValue: 250 }),
      (s) => s.records.submit(tenant.users.standardUser, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    // K11 (LP4-02 B2, C2-A): the submit recomputed the figure it READ, before
    // the lock; the edit changed the inputs under it, so that verdict does not
    // describe the record as locked. Before K11 this submit went ahead with
    // the edited figure; now it is a lost race and nothing moves.
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.draft);

    await lifecycleServices(b).records.submit(tenant.users.standardUser, record.id);
    await lifecycleServices(b).records.approve(tenant.users.superAdmin, record.id);
    const final = await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect(final.status).toBe(ActivityRecordStatus.approved);
    expect(final.activityValue).toBe(250);
    expect(await auditActions(record.id)).toEqual(['approve', 'submit', 'update']);
    // The edit landed on the DRAFT, before the submit — not on the submitted
    // record after it, which is the same final row with an edit nobody
    // reviewed in between (what this interleaving did before LP1-01).
    const edit = await observer.auditLog.findFirstOrThrow({
      where: { entityId: record.id, action: 'update' },
    });
    expect((edit.diff as { after: { status: string } }).after.status).toBe(
      ActivityRecordStatus.draft,
    );
  });

  it('a submit held before its write: the edit waits, then is refused — the approved figure is the one submitted', async () => {
    const { record } = await submittableDraft(water);
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.submit(tenant.users.standardUser, record.id),
      (s) => s.records.update(tenant.users.standardUser, record.id, { activityValue: 250 }),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);

    await lifecycleServices(b).records.approve(tenant.users.superAdmin, record.id);
    const final = await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect(final.status).toBe(ActivityRecordStatus.approved);
    expect(final.activityValue).toBe(record.activityValue);
    expect(await auditActions(record.id)).toEqual(['approve', 'submit']);
  });
});

describe('BUG-R2-03 — recall and review', () => {
  const water = { category: 'Water', activityUnit: 'cubic_metres' };

  /** A record its author has submitted — the only status recall accepts. */
  async function submittedRecord() {
    const { record } = await submittableDraft(water);
    await lifecycleServices(b).records.submit(tenant.users.standardUser, record.id);
    return record;
  }

  it('a recall held before its write: the review waits, then is a lost race — the record is the author\'s draft again', async () => {
    const record = await submittedRecord();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.recall(tenant.users.standardUser, record.id),
      (s) => s.records.startReview(tenant.users.superAdmin, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.draft);
    expect(await auditActions(record.id)).toEqual(['recall', 'submit']);
    const final = await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect(final.submittedAt).toBeNull();
    expect(final.activityValue).toBe(record.activityValue);
  });

  it('a review held before its write: the recall waits, then is a lost race — the record stays under review', async () => {
    const record = await submittedRecord();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.startReview(tenant.users.superAdmin, record.id),
      (s) => s.records.recall(tenant.users.standardUser, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.under_review);
    expect(await auditActions(record.id)).toEqual(['review', 'submit']);
  });

  it('a recall held before its write: the approval waits, then is a lost race — nothing approved that its author took back', async () => {
    const record = await submittedRecord();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.recall(tenant.users.standardUser, record.id),
      (s) => s.records.approve(tenant.users.superAdmin, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.draft);
    expect(await auditActions(record.id)).toEqual(['recall', 'submit']);
  });

  it('an approval held before its write: the recall waits, then is a lost race — the approved figure stays', async () => {
    const record = await submittedRecord();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.approve(tenant.users.superAdmin, record.id),
      (s) => s.records.recall(tenant.users.standardUser, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.approved);
    expect(await auditActions(record.id)).toEqual(['approve', 'submit']);
  });

  it('the recalled draft is edited and submitted again with the new figure', async () => {
    const record = await submittedRecord();
    const countOf = async () =>
      (await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } })).submissionCount;
    expect(await countOf()).toBe(1);
    const svc = lifecycleServices(b).records;
    await svc.recall(tenant.users.standardUser, record.id);
    // WP5: a recall leaves the count; only a submit raises it.
    expect(await countOf()).toBe(1);
    await svc.update(tenant.users.standardUser, record.id, { activityValue: 321 });
    expect(await countOf()).toBe(1);
    await svc.submit(tenant.users.standardUser, record.id);
    const final = await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect(final.status).toBe(ActivityRecordStatus.submitted);
    expect(final.activityValue).toBe(321);
    expect(final.submittedAt).not.toBeNull();
    expect(final.submissionCount).toBe(2);
    expect(await auditActions(record.id)).toEqual(['recall', 'submit', 'submit', 'update']);
    const submits = await observer.auditLog.findMany({
      where: { entityId: record.id, action: 'submit' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { diff: true },
    });
    expect(submits.map((row) => (row.diff as { submission?: number }).submission)).toEqual([1, 2]);
  });
});

describe('WP5 — two submits of one draft', () => {
  it('a submit held before its write: the second submit waits, then is a lost race — the count is raised once', async () => {
    const { record } = await submittableDraft({ category: 'Water', activityUnit: 'cubic_metres' });
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.submit(tenant.users.standardUser, record.id),
      (s) => s.records.submit(tenant.users.standardUser, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    const final = await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect(final.status).toBe(ActivityRecordStatus.submitted);
    expect(final.submissionCount).toBe(1);
    expect(await auditActions(record.id)).toEqual(['submit']);
  });
});

describe('F03 — submit and period lock', () => {
  it('a submit held before its write: the lock waits, then counts the submitted record and refuses', async () => {
    const { record } = await submittableDraft();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.submit(tenant.users.standardUser, record.id),
      lockJanuary,
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(ConflictException);
    expect((r.second as Error).message).toMatch(/awaiting review/);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.submitted);
    expect(await lockCount()).toBe(0);
  });

  it('a lock held before its write: the submit waits, then finds the period closed', async () => {
    const { record } = await submittableDraft();
    const r = await race(['PeriodLock', 'create'], lockJanuary, (s) =>
      s.records.submit(tenant.users.standardUser, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(PeriodLockedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.draft);
    expect(await lockCount()).toBe(1);
    expect(await auditActions(record.id)).toEqual([]);
  });
});

describe('F03 — create and period lock (a period with no lock row yet)', () => {
  const createWater = (s: Services) =>
    s.records.create(tenant.users.standardUser, {
      subsidiaryId: tenant.subsidiaryId,
      ...january,
      category: 'Water',
      activityValue: 10,
      activityUnit: 'cubic_metres',
    });

  it('a create held before its insert: the lock waits, then closes the period over the new draft', async () => {
    const r = await race(['ActivityRecord', 'create'], createWater, lockJanuary);
    expect(r.how).toBe('blocked');
    expect(r).toMatchObject({ first: 'ok', second: 'ok' });
    // Serial order create → lock: a draft does not block a lock (only the
    // review queue and rejected records do), and it stays a draft.
    const records = await observer.activityRecord.findMany({ where: { subsidiaryId: tenant.subsidiaryId } });
    expect(records.map((x) => x.status)).toEqual([ActivityRecordStatus.draft]);
    expect(await lockCount()).toBe(1);
  });

  it('a lock held before its write: the create waits, then is refused — nothing is written into the closed period', async () => {
    const r = await race(['PeriodLock', 'create'], lockJanuary, createWater);
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(PeriodLockedError);
    expect(await observer.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(0);
    expect(await lockCount()).toBe(1);
  });
});

describe('F03 — detach and submit', () => {
  it('a submit held before its write: the detach waits, then is refused — the record keeps the file it was submitted with', async () => {
    const { record, file } = await submittableDraft();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.submit(tenant.users.standardUser, record.id),
      (s) => s.evidence.detach(tenant.users.standardUser, record.id, file.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.submitted);
    expect(await linkCount(record.id)).toBe(1);
  });

  it('a detach held before its write: the submit waits, then counts no file and refuses', async () => {
    const { record, file } = await submittableDraft();
    const r = await race(
      ['ActivityRecordEvidence', 'deleteMany'],
      (s) => s.evidence.detach(tenant.users.standardUser, record.id, file.id),
      (s) => s.records.submit(tenant.users.standardUser, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(EvidenceRequiredError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.draft);
    expect(await linkCount(record.id)).toBe(0);
  });
});

describe('F03 — deleting a shared file while one of its records goes to approval', () => {
  async function sharedFile() {
    const first = await createRecord(a, tenant, {}, { priced: true });
    const second = await createRecord(a, tenant, { periodValue: 'February' }, { priced: true });
    const file = await attachEvidence(a, tenant, [first.id, second.id]);
    return { first, second, file };
  }

  it('a submit held before its write: the delete waits, then is refused — the record is approved with its file', async () => {
    const { first, file } = await sharedFile();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.submit(tenant.users.standardUser, first.id),
      (s) => s.evidence.remove(tenant.users.standardUser, file.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);

    await lifecycleServices(b).records.approve(tenant.users.superAdmin, first.id);
    expect(await statusOf(first.id)).toBe(ActivityRecordStatus.approved);
    expect(await linkCount(first.id)).toBe(1);
    expect(await observer.evidence.count({ where: { id: file.id } })).toBe(1);
  });

  it('a delete held before its write: the submit waits, then counts no file and refuses', async () => {
    const { first, second, file } = await sharedFile();
    const r = await race(
      ['Evidence', ['delete', 'deleteMany']],
      (s) => s.evidence.remove(tenant.users.standardUser, file.id),
      (s) => s.records.submit(tenant.users.standardUser, first.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(EvidenceRequiredError);
    expect(await statusOf(first.id)).toBe(ActivityRecordStatus.draft);
    expect(await linkCount(first.id)).toBe(0);
    expect(await linkCount(second.id)).toBe(0);
  });
});

describe('F03 — void and period lock', () => {
  it('a lock held before its write: the void waits, then is refused — a locked figure is never voided', async () => {
    const record = await createRecord(a, tenant, { status: ActivityRecordStatus.approved }, { priced: true });
    const r = await race(['PeriodLock', 'create'], lockJanuary, (s) =>
      s.records.void(tenant.users.masterkey, record.id, 'Entered in error'),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.locked);
  });

  it('a void held before its write: the lock waits, then closes the period without the voided figure', async () => {
    const record = await createRecord(a, tenant, { status: ActivityRecordStatus.approved }, { priced: true });
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.void(tenant.users.masterkey, record.id, 'Entered in error'),
      lockJanuary,
    );
    expect(r.how).toBe('blocked');
    expect(r).toMatchObject({ first: 'ok', second: 'ok' });
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.voided);
    expect(await lockCount()).toBe(1);
  });
});

describe('F03 — a record moved to another period between an upload\'s read and its locks', () => {
  it('the upload is refused as a lost race — it never writes under a period lock it did not take', async () => {
    // The upload reads the record (January) and stores the blob BEFORE its
    // transaction; the author moves the record to February meanwhile. The
    // upload's transaction then shares JANUARY — the period it read — so
    // nothing stops a lock of FEBRUARY committing before the link does: a
    // draft would gain a file inside a closed period. The locked re-read has
    // to notice the move and refuse.
    const record = await createRecord(a, tenant, {}, { priced: true });
    const storage = storageStub();
    const blobStored = deferred();
    const letUploadContinue = deferred();
    storage.upload.mockImplementation(async () => {
      blobStored.resolve();
      await letUploadContinue.promise;
    });
    const held = holdBefore(a, 'Evidence', 'create');

    const upload = outcome(
      lifecycleServices(held.client, storage).evidence.upload(
        tenant.users.standardUser,
        record.id,
        pdfFile(),
      ),
    );
    await blobStored.promise;
    await lifecycleServices(b).records.update(tenant.users.standardUser, record.id, {
      periodValue: 'February',
    });
    letUploadContinue.resolve();

    // Without the check the upload reaches its insert; lock February there,
    // which nothing in the upload's locks prevents, then let it commit.
    const first = await Promise.race([upload.then(() => 'settled' as const), held.reached().then(() => 'held' as const)]);
    if (first === 'held') {
      await lifecycleServices(b).periodLocks.lock(tenant.users.masterkey, {
        subsidiaryId: tenant.subsidiaryId,
        reportingYear: 2026,
        reportingPeriod: 'monthly',
        periodValue: 'February',
      });
      held.release();
    }

    expect(await upload).toBeInstanceOf(RecordChangedError);
    expect(await linkCount(record.id)).toBe(0);
    expect(await observer.evidence.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(0);
    // The blob stored before the transaction is removed again.
    expect(storage.remove).toHaveBeenCalledWith('evidence', [storage.upload.mock.calls[0][1]]);
  });
});

describe('F03 — a REJECTED record moved into a period being locked (D03)', () => {
  // An edit moving a record takes the TARGET period's lock too. Without it, a
  // rejected record could land in a period whose lock had already counted it
  // out — a locked period holding a record its author can no longer fix.
  const rejectedInFebruary = () =>
    createRecord(a, tenant, {
      category: 'Water',
      activityUnit: 'cubic_metres',
      periodValue: 'February',
      status: ActivityRecordStatus.rejected,
    });
  const moveToJanuary = (id: string) => (s: Services) =>
    s.records.update(tenant.users.standardUser, id, { periodValue: 'January' });

  it('a lock held before its write: the move waits, then finds January closed', async () => {
    const record = await rejectedInFebruary();
    const r = await race(['PeriodLock', 'create'], lockJanuary, moveToJanuary(record.id));
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(PeriodLockedError);
    expect((await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } })).periodValue).toBe(
      'February',
    );
  });

  it('a move held before its write: the lock waits, then refuses over the rejected record', async () => {
    const record = await rejectedInFebruary();
    const r = await race(['ActivityRecord', ['update', 'updateMany']], moveToJanuary(record.id), lockJanuary);
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(ConflictException);
    expect((r.second as Error).message).toMatch(/returned record/);
    expect(await lockCount()).toBe(0);
  });
});

describe('F03 — approve, reject and submit, against each other', () => {
  // With its invoice: approve checks it (K3), and a record under review holds one.
  const underReview = async () => {
    const record = await createRecord(a, tenant, { status: ActivityRecordStatus.under_review }, { priced: true });
    await attachEvidence(a, tenant, [record.id]);
    return record;
  };

  it('a reject held before its write: the approve waits, then is a lost race — nothing is approved unresubmitted', async () => {
    const record = await underReview();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.reject(tenant.users.superAdmin, record.id, 'Wrong meter'),
      (s) => s.records.approve(secondSuperAdmin, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.rejected);
    expect(await auditActions(record.id)).toEqual(['reject']);
  });

  it('an approve held before its write: the reject waits, then is a lost race — the approval is not regressed', async () => {
    const record = await underReview();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.approve(tenant.users.superAdmin, record.id),
      (s) => s.records.reject(secondSuperAdmin, record.id, 'Wrong meter'),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.approved);
    expect(await auditActions(record.id)).toEqual(['approve']);
  });

  it('a double submit: the second waits, then is a lost race — one transition, one audit row', async () => {
    const { record } = await submittableDraft();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.submit(tenant.users.standardUser, record.id),
      (s) => s.records.submit(tenant.users.standardUser, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    expect(await auditActions(record.id)).toEqual(['submit']);
  });
});

describe('F03 — two requests unlinking the last links of one shared file', () => {
  // Each must see the other's unlink, or both find a link still there and
  // neither deletes the file: an evidence row no record holds. The file's row
  // lock is what serialises them; held here just before the first one's audit
  // row, i.e. after its unlink and its "any links left?" read.
  async function sharedFile() {
    const first = await createRecord(a, tenant, {}, { priced: true });
    const second = await createRecord(a, tenant, { periodValue: 'February' }, { priced: true });
    const file = await attachEvidence(a, tenant, [first.id, second.id]);
    return { first, second, file };
  }

  it('two detaches: the second waits, then deletes the file', async () => {
    const { first, second, file } = await sharedFile();
    const r = await race(
      ['AuditLog', 'create'],
      (s) => s.evidence.detach(tenant.users.standardUser, first.id, file.id),
      (s) => s.evidence.detach(tenant.users.standardUser, second.id, file.id),
    );
    expect(r.how).toBe('blocked');
    expect(r).toMatchObject({ first: 'ok', second: 'ok' });
    expect(await observer.evidence.count({ where: { id: file.id } })).toBe(0);
  });

  it('a record delete and a detach of the other link: the second waits, then deletes the file', async () => {
    const { first, second, file } = await sharedFile();
    const r = await race(
      ['AuditLog', 'create'],
      (s) => s.records.remove(tenant.users.standardUser, first.id),
      (s) => s.evidence.detach(tenant.users.standardUser, second.id, file.id),
    );
    expect(r.how).toBe('blocked');
    expect(r).toMatchObject({ first: 'ok', second: 'ok' });
    expect(await observer.evidence.count({ where: { id: file.id } })).toBe(0);
  });
});

describe('F03 — the importer reuses these paths (bulk submit)', () => {
  it('a lock held before its write: the bulk submit waits, then reports the record as period_locked', async () => {
    const { record } = await submittableDraft();
    const held = holdBefore(a, 'PeriodLock', 'create');
    const pidB = await backendPid(b);
    const lock = outcome(lockJanuary(lifecycleServices(held.client)));
    await held.reached();
    const bulk = new BulkSubmitService(b, lifecycleServices(b).records, new AuditService(b));
    const report = bulk.submitIds(tenant.users.standardUser, [record.id]);
    const how = await settledOrBlocked(report, pidB, observer);
    held.release();

    expect(how).toBe('blocked');
    expect(await lock).toBe('ok');
    expect((await report).failed).toEqual([
      expect.objectContaining({ recordId: record.id, code: 'period_locked' }),
    ]);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.draft);
  });

  it('counts each accepted record once and leaves a refused one alone (WP5)', async () => {
    const { record: one } = await submittableDraft();
    const { record: two } = await submittableDraft({ periodValue: 'February' });
    // No file attached: the evidence gate refuses it inside the bulk submit.
    const refused = await createRecord(a, tenant, { periodValue: 'March' }, { priced: true });
    const bulk = new BulkSubmitService(b, lifecycleServices(b).records, new AuditService(b));

    const report = await bulk.submitIds(tenant.users.standardUser, [one.id, two.id, refused.id]);

    expect(report.failed).toEqual([expect.objectContaining({ recordId: refused.id })]);
    const counts = await observer.activityRecord.findMany({
      where: { id: { in: [one.id, two.id, refused.id] } },
      select: { id: true, submissionCount: true },
    });
    expect(Object.fromEntries(counts.map((c) => [c.id, c.submissionCount]))).toEqual({
      [one.id]: 1,
      [two.id]: 1,
      [refused.id]: 0,
    });
  });
});

describe('INC-2.6 §1.1 — approvers of one record, and an approver losing the company (task 7.6)', () => {
  const pendingRecord = async (status: ActivityRecordStatus = ActivityRecordStatus.submitted) => {
    const record = await createRecord(a, tenant, { status, submittedAt: new Date() }, { priced: true });
    await attachEvidence(a, tenant, [record.id]);
    return record;
  };

  it('two approvers approve one record at once: one decision, the other a lost race', async () => {
    const record = await pendingRecord();
    const r = await race(
      ['ActivityRecord', ['update', 'updateMany']],
      (s) => s.records.approve(tenant.users.superAdmin, record.id),
      (s) => s.records.approve(secondSuperAdmin, record.id),
    );
    expect(r.how).toBe('blocked');
    expect(r.first).toBe('ok');
    expect(r.second).toBeInstanceOf(RecordChangedError);
    const final = await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect([final.status, final.reviewedBy]).toEqual([ActivityRecordStatus.approved, tenant.users.superAdmin.id]);
    expect(await auditActions(record.id)).toEqual(['approve']);
  });

  it('an approver whose grant is withdrawn after authentication is refused as for an unknown record — nothing changes', async () => {
    const record = await pendingRecord();
    // The request authenticated with the grant (the RequestUser still lists
    // the company); a masterkey then withdraws it through the one boundary.
    await new AccessAdminService(b, new AuditService(b)).replaceSubsidiaryAccess(tenant.users.masterkey, tenant.users.superAdmin.id, []);
    const refusal = await lifecycleServices(b).records.approve(tenant.users.superAdmin, record.id).then(() => null, (e: unknown) => e);
    expect(refusal).toBeInstanceOf(NotFoundException);
    expect((refusal as NotFoundException).getResponse()).toMatchObject({ code: 'record_not_found' });
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.submitted);
    expect(await auditActions(record.id)).toEqual([]);
  });

  it('an approve held after its scoped read while the grant is withdrawn: the decision re-reads the grant and is refused', async () => {
    const record = await pendingRecord();
    // Held at the approver check's first profile read — after the scoped read
    // and the recompute, inside the decision's transaction.
    const held = holdBefore(a, 'Profile', ['findUnique', 'findUniqueOrThrow', 'findFirst']);
    const approve = outcome(lifecycleServices(held.client).records.approve(tenant.users.superAdmin, record.id));
    await held.reached();
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: tenant.users.superAdmin.id } });
    held.release();
    const refusal = await approve;
    expect(refusal).toBeInstanceOf(NotFoundException);
    expect(await statusOf(record.id)).toBe(ActivityRecordStatus.submitted);
    expect(await auditActions(record.id)).toEqual([]);
  });

  it('a decision started by an approver who then lost the company is finished by another approver of it', async () => {
    const record = await pendingRecord();
    await lifecycleServices(b).records.startReview(tenant.users.superAdmin, record.id);
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: tenant.users.superAdmin.id } });
    await lifecycleServices(b).records.approve(secondSuperAdmin, record.id);
    const final = await observer.activityRecord.findUniqueOrThrow({ where: { id: record.id } });
    expect([final.status, final.reviewedBy]).toEqual([ActivityRecordStatus.approved, secondSuperAdmin.id]);
    expect(await auditActions(record.id)).toEqual(['approve', 'review']);
  });
});
