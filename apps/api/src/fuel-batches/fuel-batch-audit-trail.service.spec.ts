import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { RECORD_TRAIL_MAX_EVENTS } from '@tonyai/shared-types';
import { ResourceNotFoundError } from '../common/api-error';
import { FuelBatchAuditTrailService } from './fuel-batch-audit-trail.service';
import type { RequestUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
import type { FuelBatchesService } from './fuel-batches.service';

const BATCH = { id: 'batch-1', subsidiaryId: 'sub-1', createdBy: 'u-entry' };
const EVIDENCE = '9b0f5a52-1d1e-4c39-9a51-2b7c3f0d8e11';

function user(role: RequestUser['role'], id = `u-${role}`, organisationId: string | null = 'org-1'): RequestUser {
  return { id, role, organisationId, email: `${id}@example.test`, fullName: id } as RequestUser;
}

function auditRow(i: number, action = 'submit', diff: unknown = { transition: { from: 'draft', to: 'submitted' } }) {
  return { id: `audit-${String(i).padStart(4, '0')}`, action, userId: 'u-entry', role: 'standard_user', diff, createdAt: new Date(Date.UTC(2026, 10, 28, 0, 0, i)) };
}

function build({
  rows = [auditRow(0, 'create', { fuelBatch: { rowsAdded: 1, litresAdded: '10' } })],
  visible = vi.fn().mockResolvedValue(BATCH),
  uploads = [] as Array<{ entityId: string; diff: unknown }>,
} = {}) {
  const prisma = {
    auditLog: {
      findMany: vi.fn((args: { where: { entity: string }; take?: number }) =>
        args.where.entity === 'fuel_batch'
          ? Promise.resolve([...rows].reverse().slice(0, args.take))
          : Promise.resolve(uploads),
      ),
      // The batch's submits older than the window, as the service's OR reads them.
      count: vi.fn((args: { where: { action: string; OR: [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }] } }) => {
        const [older, sameTime] = args.where.OR;
        return Promise.resolve(
          rows.filter(
            (r) =>
              r.action === args.where.action &&
              (r.createdAt < older.createdAt.lt || (r.createdAt.getTime() === sameTime.createdAt.getTime() && r.id < sameTime.id.lt)),
          ).length,
        );
      }),
      create: vi.fn(),
      createMany: vi.fn(),
    },
    profile: { findMany: vi.fn().mockResolvedValue([{ id: 'u-entry', fullName: 'Entry User' }]) },
    organisation: { findUnique: vi.fn().mockResolvedValue({ roleModelChangedAt: null }) },
  };
  const batches = { visible };
  const service = new FuelBatchAuditTrailService(prisma as unknown as PrismaService, batches as unknown as FuelBatchesService);
  return { prisma, batches, service };
}

describe('FuelBatchAuditTrailService — who reads a fuel batch\'s history (INC-2.6 §1.2)', () => {
  it.each(['masterkey', 'auditor', 'super_admin'] as const)('a %s reads a batch another user formed', async (role) => {
    const { batches, service } = build();
    const trail = await service.read(user(role), 'batch-1');
    expect(trail).toMatchObject({ batchId: 'batch-1', truncated: false });
    expect(trail.events.map((e) => e.kind)).toEqual(['created']);
    // Through the batch's own scoped read, as the caller.
    expect(batches.visible).toHaveBeenCalledWith(expect.objectContaining({ role }), 'batch-1');
  });

  it('a standard user reads the batch they formed, and is refused a colleague\'s', async () => {
    await expect(build().service.read(user('standard_user', 'u-entry'), 'batch-1')).resolves.toMatchObject({ batchId: 'batch-1' });
    const { prisma, service } = build();
    await expect(service.read(user('standard_user', 'u-colleague'), 'batch-1')).rejects.toBeInstanceOf(ForbiddenException);
    // Refused before any audit row is read.
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('a batch outside the caller\'s scope is refused as its read is (404), before any audit row is read', async () => {
    const { prisma, service } = build({ visible: vi.fn().mockRejectedValue(new ResourceNotFoundError('fuel_batch_not_found')) });
    await expect(service.read(user('super_admin'), 'batch-1')).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('an organisation-less caller is refused even in a role that reads any batch', async () => {
    const { prisma, service } = build();
    await expect(service.read(user('masterkey', 'u-mk', null), 'batch-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('reads the batch\'s rows and the files\' names keyed by the caller\'s organisation', async () => {
    const rows = [auditRow(0, 'attach', { evidenceId: EVIDENCE.toUpperCase(), records: 2 })];
    const uploads = [{ entityId: EVIDENCE, diff: { after: { fileName: 'opet.pdf' } } }];
    const { prisma, service } = build({ rows, uploads });
    const trail = await service.read(user('super_admin'), 'batch-1');
    expect(trail.events[0]).toMatchObject({ kind: 'evidence_attached', changes: [{ field: 'file', before: null, after: 'opet.pdf' }] });
    const [batchQuery, fileQuery] = prisma.auditLog.findMany.mock.calls.map((c) => c[0]);
    expect(batchQuery.where).toEqual({ entity: 'fuel_batch', entityId: { equals: 'batch-1', mode: 'insensitive' }, organisationId: 'org-1' });
    expect(fileQuery.where).toEqual({ entity: 'evidence', action: 'create', entityId: { in: [EVIDENCE] }, organisationId: 'org-1' });
    expect(prisma.profile.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['u-entry'] }, organisationId: 'org-1' } }));
  });

  it('names a removed file from its upload row even when only the detach is in view', async () => {
    const rows = [auditRow(0, 'detach', { evidenceId: EVIDENCE, records: 2 })];
    const uploads = [{ entityId: EVIDENCE, diff: { after: { fileName: 'opet.pdf' } } }];
    const trail = await build({ rows, uploads }).service.read(user('auditor'), 'batch-1');
    expect(trail.events[0]).toMatchObject({ kind: 'evidence_detached', changes: [{ field: 'file', before: 'opet.pdf', after: null }] });
  });

  it('exactly the cap is not cut', async () => {
    const rows = Array.from({ length: RECORD_TRAIL_MAX_EVENTS }, (_, i) => auditRow(i));
    const trail = await build({ rows }).service.read(user('auditor'), 'batch-1');
    expect(trail.truncated).toBe(false);
    expect(trail.events).toHaveLength(RECORD_TRAIL_MAX_EVENTS);
  });

  it('a trail cut at the cap numbers an unnumbered submit after the submits outside its window', async () => {
    // Row 0, the first submit, falls outside the window; row 1 (the second) is its first event.
    // Neither carries a stored number (written before 2026-11-28).
    const rows = Array.from({ length: RECORD_TRAIL_MAX_EVENTS + 1 }, (_, i) => auditRow(i, i < 2 ? 'submit' : 'review', {}));
    const { prisma, service } = build({ rows });
    const trail = await service.read(user('auditor'), 'batch-1');
    expect(trail.truncated).toBe(true);
    expect(trail.events[0]).toMatchObject({ id: 'audit-0001', kind: 'resubmitted', submission: 2 });
    expect(prisma.auditLog.count).toHaveBeenCalledWith({
      where: {
        entity: 'fuel_batch',
        entityId: { equals: 'batch-1', mode: 'insensitive' },
        organisationId: 'org-1',
        action: 'submit',
        OR: [{ createdAt: { lt: rows[1].createdAt } }, { createdAt: rows[1].createdAt, id: { lt: 'audit-0001' } }],
      },
    });
  });

  it('an uncut trail counts nothing outside it', async () => {
    const { prisma, service } = build({ rows: [auditRow(0), auditRow(1)] });
    const trail = await service.read(user('auditor'), 'batch-1');
    expect(trail.events.map((e) => [e.kind, e.submission])).toEqual([
      ['submitted', 1],
      ['resubmitted', 2],
    ]);
    expect(prisma.auditLog.count).not.toHaveBeenCalled();
  });

  it('keeps the newest events up to the cap, oldest first, and says so', async () => {
    const rows = Array.from({ length: RECORD_TRAIL_MAX_EVENTS + 2 }, (_, i) => auditRow(i));
    const trail = await build({ rows }).service.read(user('auditor'), 'batch-1');
    expect(trail.truncated).toBe(true);
    expect(trail.events).toHaveLength(RECORD_TRAIL_MAX_EVENTS);
    expect(trail.events[0].id).toBe('audit-0002');
    expect(trail.events.at(-1)!.id).toBe(`audit-${String(RECORD_TRAIL_MAX_EVENTS + 1).padStart(4, '0')}`);
  });
});
