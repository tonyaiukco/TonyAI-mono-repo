import { removableSetupCounts } from './removable-setup-counts';
import { hasStoredCalculation } from './deletion-calculations';
import type { Prisma } from '@tonyai/db';
import type { DeletionPreviewDTO, ProtectedInventoryKind } from '@tonyai/shared-types';
import { ResourceNotFoundError } from '../common/api-error';

export function protectedDecision(tx: Prisma.TransactionClient, organisationId: string) {
  return tx.auditLog.findFirst({ where: { organisationId, OR: [
      { entity: { in: ['activity_record', 'fuel_batch'] }, action: { in: ['approve', 'self_approve', 'reject'] } },
      ...['approved', 'rejected'].map(status => ({ entity: 'activity_record', action: 'update', diff: { path: ['transition', 'to'], equals: status } })),
    ] }, select: { id: true } });
}

/** Use a single transaction snapshot for counts and evidence. The deletion routine rechecks under lock. */
export async function organisationDeletionPreview(tx: Prisma.TransactionClient, organisationId: string): Promise<DeletionPreviewDTO> {
  const org = await tx.organisation.findUnique({ where: { id: organisationId }, select: { id: true } });
  if (!org) throw new ResourceNotFoundError('organisation_not_found');
  const company = { subsidiary: { organisationId } };
  const tenant = { organisationId };
  const [companies, locations, grants, memberships, invitations, reductionTargets, intensityDenominators, periodLocks,
    activity, fuel, imports, evidence, reviews, decisions, datasets, reports, closures, creation, calculated] = await Promise.all([
    tx.subsidiary.count({ where: tenant }),
    tx.location.count({ where: company }),
    tx.userSubsidiaryAccess.count({ where: tenant }),
    tx.organisationMembership.count({ where: { organisationId, removedAt: null, acceptedAt: { not: null } } }),
    tx.organisationMembership.count({ where: { organisationId, removedAt: null, acceptedAt: null, invitationIssuances: { some: { openKey: { not: null } } } } }),
    tx.target.count({ where: company }), tx.subsidiaryDenominator.count({ where: company }), tx.periodLock.count({ where: company }),
    tx.activityRecord.findFirst({ where: company, select: { id: true } }),
    tx.fuelBatch.findFirst({ where: tenant, select: { id: true } }),
    tx.importBatch.findFirst({ where: tenant, select: { id: true } }),
    tx.evidence.findFirst({ where: company, select: { id: true } }),
    tx.reviewAssignment.findFirst({ where: tenant, select: { id: true } }),
    protectedDecision(tx, organisationId),
    tx.reportDataset.findFirst({ where: tenant, select: { id: true } }),
    tx.reportIssuance.findFirst({ where: tenant, select: { id: true } }),
    tx.reportingYearClosure.findFirst({ where: { organisationId, reopenedAt: null }, select: { id: true } }),
    tx.platformOrganisationEvent.findFirst({ where: { organisationId, action: 'create' }, select: { actorId: true } }),
    hasStoredCalculation(tx, { kind: 'organisation', organisationId }),
  ]);
  const inventory: ProtectedInventoryKind[] = [];
  if (activity) inventory.push('activity');
  if (fuel || imports) inventory.push('bulkPackage');
  if (evidence) inventory.push('evidence');
  if (reviews || decisions) inventory.push('approvalDecision');
  if (calculated || datasets) inventory.push('calculation');
  if (reports) inventory.push('publishedReport');
  if (closures) inventory.push('closedYear');
  return {
    target: { kind: 'organisation', organisationId },
    creatorId: creation?.actorId ?? null,
    counts: { companies, locations, assignments: grants + memberships, invitations, reductionTargets, intensityDenominators, periodLocks, ...await removableSetupCounts(tx, { kind: 'organisation', organisationId }) },
    decision: inventory.length ? { allowed: false, reason: 'deletion_has_inventory', protected: inventory } : { allowed: true },
  };
}
