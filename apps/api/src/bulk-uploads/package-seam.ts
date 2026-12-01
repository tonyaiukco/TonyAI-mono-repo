import type { Prisma } from '@tonyai/db';
import type { BulkStagedGroupDTO } from '@tonyai/shared-types';

/**
 * The seam between a send and package formation (phase3 design D9; task 9.6).
 *
 * A send leaves an upload's rows to send `staged`, each with its entity (a
 * company, or one of its locations), period, quantity and fields. Formation
 * reads them here — grouped by entity, one package per group — and turns each
 * group into a package of records through the record cores, checking the
 * uploader's authority again (design D10). Nothing else reads staged rows to
 * form packages; this function is the one input formation starts from.
 */
export async function stagedEntityGroups(
  client: Pick<Prisma.TransactionClient, 'bulkRow'>,
  organisationId: string,
  importBatchId: string,
): Promise<BulkStagedGroupDTO[]> {
  const groups = await client.bulkRow.groupBy({
    by: ['subsidiaryId', 'locationId'],
    where: { organisationId, importBatchId, state: 'staged' },
    _count: { _all: true },
    _sum: { quantity: true },
    orderBy: [{ subsidiaryId: 'asc' }, { locationId: 'asc' }],
  });
  return groups
    .filter((g) => g.subsidiaryId !== null)
    .map((g) => ({
      subsidiaryId: g.subsidiaryId!,
      locationId: g.locationId,
      rows: g._count._all,
      quantity: g._sum.quantity?.toString() ?? '0',
    }));
}
