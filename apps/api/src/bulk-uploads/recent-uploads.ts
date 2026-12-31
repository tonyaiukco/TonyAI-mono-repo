import type { Prisma } from '@tonyai/db';
import {
  BULK_OPEN_UPLOADS_FIRST_PAGE,
  BULK_RECENT_UPLOADS_LIMIT,
  can,
  type BulkOpenUploadsPage,
  type BulkRecentUploadDTO,
  type BulkRecentUploadsDTO,
  type CursorPageParams,
  type FuelBatchStatus,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import {
  cursorBinding,
  decodeCursor,
  encodeCursor,
  keysetOrderBy,
  keysetWhere,
  type KeysetSort,
  type KeyValue,
} from '../common/keyset-cursor';
import { inFuelBatchScope } from '../fuel-batches/fuel-batch-scope';
import { ownUploadsUnderMembership } from './upload-membership';

/** How many uploads "Son yüklemeler" lists, newest first, beside the caller's open ones. */
export const RECENT_UPLOADS_LIMIT = BULK_RECENT_UPLOADS_LIMIT;

/**
 * The caller's own draft and unfinished uploads, a keyset page at a time
 * (owner review 2, P2): a fixed bound let 200 newer open drafts hide an older
 * interrupted send from "Resume". Newest first, the id breaking a tie, as the
 * users list pages (`USERS_SORT`); `import_batches.created_at` is
 * `TIMESTAMP(3)` (`keyset-columns.int.spec.ts`).
 */
export const OPEN_UPLOADS_SORT: KeysetSort = {
  endpoint: 'bulk-uploads.open',
  table: 'import_batches',
  name: 'newest',
  keys: [
    { field: 'createdAt', kind: 'timestamp3', direction: 'desc' },
    { field: 'id', kind: 'uuid', direction: 'desc' },
  ],
};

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
    select: { id: true, subsidiaryId: true, locationId: true, status: true, category: true, createdBy: true },
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  },
} satisfies Prisma.ImportBatchSelect;

/** The cursor binds the list and its one filter: a cursor of another category is refused. */
const openBinding = (category: string) => cursorBinding(OPEN_UPLOADS_SORT, { category });
const keyOf = (u: { createdAt: Date; id: string }): KeyValue[] => [u.createdAt, u.id];
const newestFirst = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }) =>
  b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * One page of the caller's own open uploads of the category under its current
 * membership — drafts, and sends not completed — whatever its role reads
 * otherwise: only its uploader resumes an upload.
 */
async function openPage(db: Reader, user: RequestUser, category: string, limit: number, cursor?: string) {
  const binding = openBinding(category);
  const after = cursor !== undefined ? decodeCursor(OPEN_UPLOADS_SORT, binding, cursor) : null;
  const rows = await db.importBatch.findMany({
    where: {
      organisationId: user.organisationId ?? NIL_UUID,
      source: 'bulk',
      category,
      ...ownUploadsUnderMembership(user),
      AND: [
        { OR: [{ state: 'draft' }, { state: 'sent', status: { not: 'completed' } }] },
        ...(after ? [keysetWhere(OPEN_UPLOADS_SORT, after) as Prisma.ImportBatchWhereInput] : []),
      ],
    },
    orderBy: keysetOrderBy(OPEN_UPLOADS_SORT) as Prisma.ImportBatchOrderByWithRelationInput[],
    take: limit + 1,
    select: UPLOAD_SELECT,
  });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > limit && last ? encodeCursor(OPEN_UPLOADS_SORT, binding, keyOf(last)) : null;
  return { page, nextCursor };
}

/**
 * "Son yüklemeler" (phase3 bulk-upload spec, "Recent uploads are listed under
 * the box"): the caller's own uploads of the category under its current
 * membership (`upload-membership.ts`), or every upload of the
 * organisation for a reader of every import (`import_batch.read_all`), newest
 * first, with their packages and status. A discarded draft is left out.
 *
 * The latest `RECENT_UPLOADS_LIMIT`, and beside them the first page
 * (`BULK_OPEN_UPLOADS_FIRST_PAGE`) of the caller's own drafts and unfinished
 * uploads under its membership, whatever their age (owner review P2), with
 * `openNextCursor` to page on through the rest (`listOpenUploads`; owner
 * review 2, P2) — so an interrupted send can always be reached and resumed —
 * only its uploader resumes it. One list, newest first, each once.
 */
export async function listRecentUploads(db: Reader, user: RequestUser, category: string): Promise<BulkRecentUploadsDTO> {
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
      orderBy: keysetOrderBy(OPEN_UPLOADS_SORT) as Prisma.ImportBatchOrderByWithRelationInput[],
      take: RECENT_UPLOADS_LIMIT,
      select: UPLOAD_SELECT,
    }),
    openPage(db, user, category, BULK_OPEN_UPLOADS_FIRST_PAGE),
  ]);
  const byId = new Map([...latest, ...open.page].map((u) => [u.id, u]));
  const uploads = [...byId.values()].sort(newestFirst);
  return { items: await toRecentUploads(db, user, category, uploads), openNextCursor: open.nextCursor };
}

/**
 * `GET /bulk-uploads?category=&open=true`: the caller's own open uploads, a
 * page at a time (`BulkOpenUploadsPage`); the first page's cursor is the
 * recent list's `openNextCursor`. A cursor of another category, or not one
 * this list wrote, is 400 `validation_failed`.
 */
export async function listOpenUploads(
  db: Reader,
  user: RequestUser,
  category: string,
  params: CursorPageParams,
): Promise<BulkOpenUploadsPage> {
  const limit = params.limit ?? BULK_OPEN_UPLOADS_FIRST_PAGE;
  const { page, nextCursor } = await openPage(db, user, category, limit, params.cursor);
  return { items: await toRecentUploads(db, user, category, page), limit, nextCursor };
}

type UploadRow = Prisma.ImportBatchGetPayload<{ select: typeof UPLOAD_SELECT }>;

/** The uploads as the list shows them: uploader's name, status, staged rows and packages. */
async function toRecentUploads(db: Reader, user: RequestUser, category: string, uploads: UploadRow[]): Promise<BulkRecentUploadDTO[]> {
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
    // An upload outlives the scope it was made in (a role lowered since, a
    // narrower selection, one from before its membership was kept): only the
    // packages the caller may open are named, while the status counts all.
    packages: u.fuelBatches.filter((b) => inFuelBatchScope(user, b)).map((b) => ({
      fuelBatchId: b.id,
      subsidiaryId: b.subsidiaryId,
      locationId: b.locationId,
      status: b.status as FuelBatchStatus,
    })),
  }));
}
