import type { Prisma } from '@tonyai/db';
import { can, type BulkRecentUploadDTO, type FuelBatchStatus } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { ownUploadsUnderMembership } from './upload-membership';

/** How many uploads "Son yüklemeler" lists. */
export const RECENT_UPLOADS_LIMIT = 20;

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

type Reader = Pick<Prisma.TransactionClient, 'importBatch' | 'profile' | 'bulkRow'>;

/**
 * "Son yüklemeler" (phase3 bulk-upload spec, "Recent uploads are listed under
 * the box"): the caller's own uploads of the category under its current
 * membership (`upload-membership.ts`), or every upload of the
 * organisation for a reader of every import (`import_batch.read_all`), newest
 * first, with their packages and status. A discarded draft is left out.
 */
export async function listRecentUploads(db: Reader, user: RequestUser, category: string): Promise<BulkRecentUploadDTO[]> {
  const uploads = await db.importBatch.findMany({
    where: {
      organisationId: user.organisationId ?? NIL_UUID,
      source: 'bulk',
      category,
      state: { in: ['draft', 'sent'] },
      // A reader of every import lists them all; anyone else its own uploads
      // made under the current membership (review F2), and its uploads from
      // before the membership was kept.
      ...(can(user.role, 'import_batch.read_all') ? {} : ownUploadsUnderMembership(user)),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: RECENT_UPLOADS_LIMIT,
    select: {
      id: true,
      category: true,
      fileName: true,
      createdAt: true,
      uploadedBy: true,
      state: true,
      status: true,
      fuelBatches: {
        select: { id: true, subsidiaryId: true, locationId: true, status: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  });
  if (uploads.length === 0) return [];
  const ids = uploads.map((u) => u.id);
  const [people, staged] = await Promise.all([
    db.profile.findMany({
      where: { id: { in: [...new Set(uploads.map((u) => u.uploadedBy))] }, organisationId: user.organisationId ?? NIL_UUID },
      select: { id: true, fullName: true },
    }),
    db.bulkRow.groupBy({ by: ['importBatchId'], where: { importBatchId: { in: ids }, state: 'staged' }, _count: { _all: true } }),
  ]);
  const names = new Map(people.map((p) => [p.id, p.fullName]));
  const stagedBy = new Map(staged.map((g) => [g.importBatchId, g._count._all]));
  return uploads.map((u) => ({
    id: u.id,
    category: u.category ?? category,
    fileName: u.fileName,
    createdAt: u.createdAt.toISOString(),
    uploadedBy: u.uploadedBy,
    uploaderName: names.get(u.uploadedBy) ?? '',
    mine: u.uploadedBy === user.id,
    status: u.state === 'draft' ? 'draft' : u.status === 'completed' ? 'completed' : 'unfinished',
    stagedRows: stagedBy.get(u.id) ?? 0,
    packages: u.fuelBatches.map((b) => ({
      fuelBatchId: b.id,
      subsidiaryId: b.subsidiaryId,
      locationId: b.locationId,
      status: b.status as FuelBatchStatus,
    })),
  }));
}
