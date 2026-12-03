import { can } from '@tonyai/shared-types';
import type { ActivityRecord, Prisma } from '@tonyai/db';
import type { RequestUser } from '../auth/auth.types';
import { lockAuthorAccess } from './record-entities';

type Target = Pick<ActivityRecord, 'id' | 'fuelBatchId' | 'entryParty' | 'subsidiaryId' | 'createdBy' | 'category'>;

/** The assignment is effective only under the selected entry membership. */
export function mayCompleteHandover(user: RequestUser, subsidiaryId: string, category: string, assigneeId: string | null) {
  return assigneeId === user.id && can(user.role, 'handover.complete') && user.accessibleSubsidiaryIds.includes(subsidiaryId) &&
    user.categoryGrants?.[subsidiaryId]?.some(c => c === category) === true &&
    !user.closedCategories?.[subsidiaryId]?.some(c => c === category);
}

/** A pending assignment has no operator. Ordinary work keeps its creator. */
export async function workOperator(
  db: Prisma.TransactionClient,
  user: RequestUser,
  target: Target,
  lock: boolean,
): Promise<{ authorised: boolean; revision: number | null }> {
  const ordinary = { authorised: target.createdBy === user.id, revision: null };
  if (target.entryParty !== 'central_reporter' || !user.organisationId) return ordinary;
  const where = {
    organisationId: user.organisationId, subsidiaryId: target.subsidiaryId,
    ...(target.fuelBatchId ? { packageId: target.fuelBatchId } : { recordId: target.id }),
  };
  const item = await db.workHandoverItem.findFirst({ where, select: { id: true, revision: true, assigneeId: true } });
  if (!item) return ordinary;
  if (!mayCompleteHandover(user, target.subsidiaryId, target.category, item.assigneeId)) {
    return { authorised: false, revision: item.revision };
  }
  if (lock) {
    await lockAuthorAccess(db, user, target.subsidiaryId, target.category, 'edit');
    const held = await db.$queryRaw<{ revision: number }[]>`
      SELECT revision FROM work_handover_items
      WHERE id = ${item.id}::uuid AND organisation_id = ${user.organisationId}::uuid
        AND assignee_id = ${user.id}::uuid AND revision = ${item.revision}
      FOR SHARE`;
    if (!held.length) return { authorised: false, revision: item.revision };
  }
  return { authorised: true, revision: item.revision };
}
