import { can } from '@tonyai/shared-types';
import { closedRecordIds } from '../activity-records/closed-periods';
import { lockActivityRecordRows, lockPeriodsShared } from '../activity-records/lifecycle-lock';
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import type { Category, HandoverItemDTO, HandoverRecipientDTO } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import type { AuditService } from '../audit/audit.service';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { HandoverRecipientIneligible, HandoverRevisionConflict } from './handover-errors';

export const itemDetails = {
  record: { select: { reviewNote: true, location: { select: { name: true } }, periodValue: true, reportingYear: true, createdBy: true, category: true, status: true } },
  package: { select: { location: { select: { name: true } }, invoiceRef: true, reviewNote: true, createdBy: true, category: true, status: true, records: {
    where: { status: { not: 'voided' } }, distinct: ['category', 'reportingYear', 'periodValue'], select: { category: true, reportingYear: true, periodValue: true },
  } } },
} satisfies Prisma.WorkHandoverItemInclude;

export type StoredItem = Prisma.WorkHandoverItemGetPayload<{ include: typeof itemDetails }>;

export function describeItem(item: StoredItem): HandoverItemDTO {
  const target = item.record ?? item.package!;
  return {
    label: item.record?.location?.name ?? item.package?.invoiceRef ?? item.package?.location?.name ?? null,
    period: item.record ? { value: item.record.periodValue, year: item.record.reportingYear } : null,
    reviewNote: target.reviewNote,
    ...(target.status === 'draft' || target.status === 'rejected' ? { status: target.status } : {}),
    ...(item.package ? { periods: [...new Map(item.package.records.map(r =>
      [r.reportingYear + '|' + r.periodValue, { value: r.periodValue, year: r.reportingYear }])).values()] } : {}),
    id: item.id, subsidiaryId: item.subsidiaryId, revision: item.revision,
    target: item.recordId ? { kind: 'record', id: item.recordId } : { kind: 'package', id: item.packageId! },
    createdBy: target.createdBy, assigneeId: item.assigneeId,
    categories: [...new Set([target.category, ...(item.package?.records.map(r => r.category) ?? [])])] as Category[],
  };
}

export const editableItems: Prisma.WorkHandoverItemWhereInput = {
  OR: [
    { record: { status: { in: ['draft', 'rejected'] } } },
    { package: { status: { in: ['draft', 'rejected'] } } },
  ],
};

export async function recipientFilter(tx: Prisma.TransactionClient, organisationId: string, subsidiaryId: string, categories: Category[]): Promise<Prisma.ProfileWhereInput> {
  const active = { disabledAt: null, OR: [{ invitation: null }, { invitation: { status: 'accepted' as const } }] };
  const grants = await tx.userSubsidiaryAccess.findMany({
    where: { organisationId, subsidiaryId, kind: 'central_reporter', categories: { hasSome: categories }, profile: { disabledAt: null } },
    select: { categories: true },
  });
  const central = new Set(grants.flatMap(g => g.categories));
  const allCentral = categories.every(category => central.has(category));
  if (!allCentral && categories.some(category => central.has(category))) return { id: { in: [] } };
  return {
    organisationId, ...active,
    subsidiaryAccess: { some: {
      organisationId, subsidiaryId, categories: { hasEvery: categories },
      ...(allCentral ? { kind: 'central_reporter' } : { kind: 'assigned', role: 'standard_user' }),
    } },
  };
}

export async function recipients(
  tx: Prisma.TransactionClient, org: string, item: HandoverItemDTO, after: string | undefined, take: number,
): Promise<HandoverRecipientDTO[]> {
  const where = await recipientFilter(tx, org, item.subsidiaryId, item.categories);
  const people = await tx.profile.findMany({
    where: { AND: [where, { id: { gt: after } }] }, orderBy: { id: 'asc' }, take, select: { id: true, fullName: true },
  });
  return people.map(p => ({ id: p.id, displayName: p.fullName }));
}

export async function setOperator(
  tx: Prisma.TransactionClient, audit: AuditService, actor: RequestUser, item: StoredItem, recipientId: string | null, reason: string,
) {
  const before = describeItem(item);
  if (before.assigneeId === recipientId) return before;
  const next = await tx.workHandoverItem.update({
    where: { id: item.id, revision: before.revision, organisationId: actor.organisationId! },
    data: { assigneeId: recipientId, revision: { increment: 1 } }, include: itemDetails,
  });
  await audit.record(actor, {
    action: 'update', entity: item.recordId ? 'activity_record' : 'fuel_batch', entityId: before.target.id,
    diff: { operation: 'handover_assignment', reason, before: { assigneeId: before.assigneeId, revision: before.revision },
      after: { assigneeId: recipientId, revision: next.revision }, createdBy: before.createdBy },
  }, tx);
  return describeItem(next);
}

export async function lockEditableTarget(tx: Prisma.TransactionClient, target: { recordId: string | null; packageId: string | null }) {
  if (target.packageId) {
    await tx.$queryRaw`SELECT id FROM fuel_batches WHERE id = ${target.packageId}::uuid FOR UPDATE`;
  }
  const whereRecord = target.recordId ? { id: target.recordId } : { fuelBatchId: target.packageId!, status: { not: 'voided' as const } };
  const select = { id: true, subsidiaryId: true, reportingYear: true, reportingPeriod: true, periodValue: true, status: true } as const;
  const observed = await tx.activityRecord.findMany({ where: whereRecord, select, orderBy: { id: 'asc' } });
  await lockPeriodsShared(tx, observed);
  await lockActivityRecordRows(tx, observed.map(r => r.id));
  const held = await tx.activityRecord.findMany({ where: whereRecord, select, orderBy: { id: 'asc' } });
  if (JSON.stringify(observed) !== JSON.stringify(held)) throw new HandoverRevisionConflict();
  return held.every(r => r.status === 'draft' || r.status === 'rejected') && !(await closedRecordIds(tx, held)).size;
}

export async function assignWork(
  tx: Prisma.TransactionClient, audit: AuditService, actor: RequestUser, id: string, recipientId: string, revision: number,
) {
  if (!can(actor.role, 'handover.assign') || !actor.organisationId) throw new ForbiddenException(errorBody('forbidden', 'Only a masterkey assigns work.'));
  const whereItem = { id, organisationId: actor.organisationId, ...editableItems };
  const target = await tx.workHandoverItem.findFirst({ where: whereItem, select: { recordId: true, packageId: true } });
  if (!target) throw new ResourceNotFoundError('record_not_found');
  if (!await lockEditableTarget(tx, target)) throw new ResourceNotFoundError('record_not_found');
  const item = await tx.workHandoverItem.findFirst({ where: whereItem, include: itemDetails });
  if (!item) throw new ResourceNotFoundError('record_not_found');
  if (item.revision !== revision && !(item.revision === revision + 1 && recipientId === item.assigneeId)) throw new HandoverRevisionConflict(item.revision);
  const where = await recipientFilter(tx, item.organisationId, item.subsidiaryId, describeItem(item).categories);
  if (!await tx.profile.count({ where: { AND: [where, { id: recipientId }] } })) throw new HandoverRecipientIneligible();
  return setOperator(tx, audit, actor, item, recipientId, 'masterkey assignment');
}
