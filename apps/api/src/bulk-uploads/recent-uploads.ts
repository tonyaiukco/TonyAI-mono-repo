import type { Prisma } from '@tonyai/db';
import { can, type BulkRecentUploadDTO, type FuelBatchStatus } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { ownUploadsUnderMembership } from './upload-membership';

/** How many uploads "Son yüklemeler" lists, newest first, beside the caller's open ones. */
export const RECENT_UPLOADS_LIMIT = 20;
/**
 * The caller's own draft and unfinished uploads listed whatever their age
 * (owner review P2: "An interrupted send is resumed" from the list). A bound,
 * not a page: each is a stored file the caller uploaded under the import
 * quota, and one person holds far fewer open at once.
 */
export const OPEN_UPLOADS_LIMIT = 200;

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

type Reader = Pick<Prisma.TransactionClient, 'importBatch' | 'profile' | 'bulkRow'>;

const UPLOAD_SELECT = {
  id: true,
  category: true,
  fileName: true,
  createdAt: true,
  uploadedBy: true,
  state: true,
  status: true,
  fuelBatches: {
    select: { id: true, subsidiaryId: true, locationId: true, status: true },
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  },
} satisfies Prisma.ImportBatchSelect;

/**
 * "Son yüklemeler" (phase3 bulk-upload spec, "Recent uploads are listed under
 * the box"): the caller's own uploads of the category under its current
 * membership (`upload-membership.ts`), or every upload of the
 * organisation for a reader of every import (`import_batch.read_all`), newest
 * first, with their packages and status. A discarded draft is left out.
 *
 * The latest `RECENT_UPLOADS_LIMIT`, and beside them every draft and
 * unfinished upload of the caller's own under its membership, whatever its
 * age (owner review P2), so an interrupted send can always be resumed from
 * the list — only its uploader resumes it. One list, newest first, each once.
 */
export async function listRecentUploads(db: Reader, user: RequestUser, category: string): Promise<BulkRecentUploadDTO[]> {
  const base = { organisationId: user.organisationId ?? NIL_UUID, source: 'bulk', category };
  const [latest, open] = await Promise.all([
    db.importBatch.findMany({
      where: {
        ...base,
        state: { in: ['draft', 'sent'] },
        // A reader of every import lists them all; anyone else its own uploads
        // made under the current membership (review F2), and its uploads from
        // before the membership was kept.
        ...(can(user.role, 'import_batch.read_all') ? {} : ownUploadsUnderMembership(user)),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: RECENT_UPLOADS_LIMIT,
      select: UPLOAD_SELECT,
    }),
    db.importBatch.findMany({
      where: {
        ...base,
        ...ownUploadsUnderMembership(user),
        AND: [{ OR: [{ state: 'draft' }, { state: 'sent', status: { not: 'completed' } }] }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: OPEN_UPLOADS_LIMIT,
      select: UPLOAD_SELECT,
    }),
  ]);
  const byId = new Map([...latest, ...open].map((u) => [u.id, u]));
  const uploads = [...byId.values()].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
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
