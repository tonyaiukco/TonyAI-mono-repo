import { removableSetupCounts } from './removable-setup-counts';
import { hasStoredCalculation } from './deletion-calculations';
import type { Prisma } from '@tonyai/db';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { lockSiteYears } from '../inventory-boundary/year-closure';
import { lockAndReadSelectorActor } from '../auth/access-admin.service';
import { can } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import type { DeletionPreviewDTO, DeletionTarget, ProtectedInventoryKind } from '@tonyai/shared-types';

type NodeTarget = Exclude<DeletionTarget, { kind: 'organisation' }>;

/** A closure protects only nodes identified in evidence for its own year and scope. */
export async function hasClosedYear(tx: Prisma.TransactionClient, target: NodeTarget): Promise<boolean> {
  const company = target.subsidiaryId;
  const site = target.kind === 'location' ? target.locationId : null;
  const [row] = await tx.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT FROM reporting_year_closures c
       WHERE c.organisation_id = ${target.organisationId}::uuid AND c.reopened_at IS NULL
         AND (c.scope = 'organisation' OR c.subsidiary_id = ${company}::uuid)
         AND (
           (${site}::uuid IS NULL AND (c.subsidiary_id = ${company}::uuid OR EXISTS (
             SELECT FROM reporting_year_closure_exclusions x WHERE x.closure_id = c.id AND x.subsidiary_id = ${company}::uuid)))
           OR EXISTS (
             SELECT FROM boundary_declarations d
              WHERE d.organisation_id = c.organisation_id AND d.reporting_year = c.reporting_year
                AND (EXISTS (SELECT FROM boundary_declaration_entities e WHERE e.declaration_id = d.id
                             AND e.subsidiary_id = ${company}::uuid AND (${site}::uuid IS NULL OR e.location_id = ${site}::uuid))
                  OR EXISTS (SELECT FROM boundary_declaration_cells e WHERE e.declaration_id = d.id
                             AND e.subsidiary_id = ${company}::uuid AND (${site}::uuid IS NULL OR e.location_id = ${site}::uuid))
                  OR EXISTS (SELECT FROM boundary_declaration_sources e WHERE e.declaration_id = d.id
                             AND e.subsidiary_id = ${company}::uuid AND (${site}::uuid IS NULL OR e.location_id = ${site}::uuid))
                  OR (${site}::uuid IS NULL AND EXISTS (SELECT FROM boundary_declaration_policies p
                             WHERE p.declaration_id = d.id AND p.subsidiary_id = ${company}::uuid))))
           OR EXISTS (
             SELECT FROM inventory_boundaries b JOIN inventory_boundary_subsidiaries s ON s.boundary_id = b.id
              WHERE b.organisation_id = c.organisation_id AND b.reporting_year = c.reporting_year AND b.frozen_at <= c.closed_at
                AND s.subsidiary_id = ${company}::uuid AND (${site}::uuid IS NULL OR EXISTS (
                  SELECT FROM inventory_boundary_sites l WHERE l.boundary_id = b.id AND l.subsidiary_id = s.subsidiary_id AND l.location_id = ${site}::uuid)))
           OR EXISTS (
             SELECT FROM activity_records a WHERE a.reporting_year = c.reporting_year AND a.subsidiary_id = ${company}::uuid
               AND (${site}::uuid IS NULL OR a.location_id = ${site}::uuid))
         )
    ) AS found`;
  return row!.found;
}

async function retainedNodeEvidence(tx: Prisma.TransactionClient, target: NodeTarget) {
  const location = target.kind === 'location';
  const fields = location ? ['locationId'] : ['subsidiaryId', 'reportedBySubsidiaryId'];
  const key = location ? target.locationId : target.subsidiaryId;
  // Deletion snapshots retain the association after the original subject disappears.
  const snapshots = await tx.auditLog.findMany({
    where: { organisationId: target.organisationId, entity: { in: ['activity_record', 'fuel_batch'] },
      OR: fields.flatMap(field => [[field], ['before', field], ['after', field]].map(path => ({ diff: { path, equals: key } }))) },
    select: { entity: true, entityId: true }, distinct: ['entity', 'entityId'],
  });
  if (!snapshots.length) return { decision: false, repriced: false };
  const subjects = ['activity_record', 'fuel_batch'].map(entity => ({
    entity, entityId: { in: snapshots.filter(row => row.entity === entity).flatMap(row => row.entityId ? [row.entityId] : []) },
  }));
  const events = await tx.auditLog.findMany({
    where: { organisationId: target.organisationId, OR: subjects }, select: { entity: true, entityId: true, diff: true, action: true },
    orderBy: [{ entity: 'asc' }, { entityId: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  // Fill an unknown early scope only from the first subsequent before-image.
  // An after-image of a move establishes the new scope, never the prior one.
  type Event = typeof events[number];
  function value(json: Prisma.JsonValue | undefined, field: string): Prisma.JsonValue | undefined {
    if (json && typeof json === 'object' && !Array.isArray(json)) return json[field];
  }
  function protects(history: Event[], field: string, kind: 'decision' | 'reprice') {
    let scope: Prisma.JsonValue | undefined;
    let unresolvedDecision = false;
    for (const event of history) {
      const before = value(value(event.diff, 'before'), field);
      const after = value(value(event.diff, 'after'), field);
      if (before !== undefined) {
        if (unresolvedDecision && before === key) return true;
        scope = before;
        unresolvedDecision = false;
      }
      const direct = value(event.diff, field);
      const next = after === undefined ? direct : after;
      if (next !== undefined) {
        scope = next;
        unresolvedDecision = false;
      }
      const transition = value(value(event.diff, 'transition'), 'to');
      const priced = event.action === 'reprice' && ['before', 'after'].some(side =>
        typeof value(value(event.diff, side), 'tCo2e') === 'number');
      const decided = ['approve', 'self_approve', 'reject'].includes(event.action) ||
          (event.entity === 'activity_record' && event.action === 'update' && (transition === 'approved' || transition === 'rejected'));
      if (kind === 'decision' ? decided : priced) {
        if (scope === key) return true;
        if (scope === undefined) unresolvedDecision = true;
      }
    }
    return false;
  }
  const histories = new Map<string, Event[]>();
  for (const event of events) {
    const subject = event.entity + '/' + event.entityId;
    const history = histories.get(subject);
    if (history) history.push(event);
    else histories.set(subject, [event]);
  }
  const any = (kind: 'decision' | 'reprice') => [...histories.values()].some(history => fields.some(field => protects(history, field, kind)));
  return { decision: any('decision'), repriced: any('reprice') };
}

export async function nodeDeletionPreview(tx: Prisma.TransactionClient, target: NodeTarget, creatorId: string | null, authorised: boolean): Promise<DeletionPreviewDTO> {
  if (!authorised) return {
    target, creatorId: null, counts: { companies: 0, locations: 0, assignments: 0, invitations: 0, reductionTargets: 0, intensityDenominators: 0, periodLocks: 0, boundaryRows: 0, networkGasCompositions: 0, bulkMappings: 0 },
    decision: { allowed: false, reason: 'deletion_forbidden' },
  };
  const { organisationId, subsidiaryId } = target;
  const site = target.kind === 'location' ? target.locationId : null;
  const companyOwner = { OR: [{ subsidiaryId }, { reportedBySubsidiaryId: subsidiaryId }] };
  const activities = site ? { locationId: site } : companyOwner;
  const batches = site ? { organisationId, locationId: site } : { organisationId, ...companyOwner };
  const datasetScope = site
    ? { content: { contains: '"locationId":' + JSON.stringify(site) } }
    : { referencedSubsidiaryIds: { has: subsidiaryId } };
  const [companies, locations, assignments, reductionTargets, intensityDenominators, periodLocks,
    activity, batch, bulkRows, fuelRows, imports, evidence, review, dataset, publication, closed, historical, calculated] = await Promise.all([
    site ? 0 : tx.subsidiary.count({ where: { organisationId, parentId: subsidiaryId } }),
    site ? 0 : tx.location.count({ where: { subsidiaryId } }),
    site ? 0 : tx.userSubsidiaryAccess.count({ where: { organisationId, subsidiaryId } }),
    site ? 0 : tx.target.count({ where: { subsidiaryId } }),
    site ? 0 : tx.subsidiaryDenominator.count({ where: { subsidiaryId } }),
    site ? 0 : tx.periodLock.count({ where: { subsidiaryId } }),
    tx.activityRecord.findFirst({ where: activities, select: { id: true, importBatchId: true } }),
    tx.fuelBatch.findFirst({ where: batches, select: { id: true } }),
    tx.bulkRow.findFirst({ where: { organisationId, subsidiaryId, ...(site && { locationId: site }) }, select: { id: true } }),
    site ? null : tx.fuelRow.findFirst({ where: { organisationId, subsidiaryId }, select: { id: true } }),
    tx.importBatch.findFirst({ where: { organisationId, OR: [
      ...(site ? [] : [{ subsidiaryIds: { has: subsidiaryId } }]),
      { records: { some: activities } },
    ] }, select: { id: true } }),
    tx.evidence.findFirst({ where: site ? { links: { some: { activityRecord: activities } } } : { subsidiaryId }, select: { id: true } }),
    tx.reviewAssignment.findFirst({ where: { organisationId, OR: [
      ...(site ? [] : [{ subsidiaryId }, { receivingSubsidiaryId: subsidiaryId }]),
      { activityRecord: activities }, { fuelBatch: batches },
    ] }, select: { id: true } }),
    tx.reportDataset.findFirst({ where: { organisationId, ...datasetScope }, select: { id: true } }),
    tx.reportIssuance.findFirst({ where: { organisationId, dataset: datasetScope }, select: { id: true } }),
    hasClosedYear(tx, target), retainedNodeEvidence(tx, target), hasStoredCalculation(tx, target),
  ]);
  const inventory: ProtectedInventoryKind[] = [];
  if (activity) inventory.push('activity');
  if (batch || bulkRows || fuelRows || imports) inventory.push('bulkPackage');
  if (evidence) inventory.push('evidence');
  if (review || historical.decision) inventory.push('approvalDecision');
  if (calculated || historical.repriced || dataset) inventory.push('calculation');
  if (publication) inventory.push('publishedReport');
  if (closed) inventory.push('closedYear');
  const counts = { companies, locations, assignments, invitations: 0, reductionTargets, intensityDenominators, periodLocks, ...await removableSetupCounts(tx, target) };
  if (companies || locations) return { target, creatorId, counts, decision: { allowed: false, reason: 'deletion_has_children' } };
  return { target, creatorId, counts, decision: inventory.length
    ? { allowed: false, reason: 'deletion_has_inventory', protected: inventory } : { allowed: true } };
}

export async function nodeCreator(tx: Prisma.TransactionClient, target: NodeTarget, creatorId: string | null) {

  if (creatorId) return creatorId;
  const evidence = await tx.auditLog.findMany({
    where: {
      organisationId: target.organisationId, entity: target.kind === 'company' ? 'subsidiary' : 'location',
      entityId: target.kind === 'company' ? target.subsidiaryId : target.locationId, action: 'create',
    },
    select: { userId: true }, take: 2,
  });
  return evidence.length === 1 ? evidence[0]!.userId : null;
}

/** Scope and authorship are read together for the preview and the destructive request. */
export async function inspectNode(tx: Prisma.TransactionClient, user: RequestUser, target: NodeTarget, deleting: boolean): Promise<{ actor: RequestUser; preview: DeletionPreviewDTO }> {
  const actor = await lockAndReadSelectorActor(tx, user, target.organisationId);
  const missing = target.kind === 'company' ? 'subsidiary_not_found' : 'location_not_found';
  if (actor.scope && !actor.scope.has(target.subsidiaryId)) throw new ResourceNotFoundError(missing);
  if (deleting && !can(actor.role, 'organisation_node.delete')) {
    throw new ForbiddenException(errorBody('deletion_forbidden', 'You cannot delete this item.'));
  }
  if (deleting) {
    // Match closure lock order before taking any tenant or site row lock.
    if (target.kind === 'location') await lockSiteYears(tx, target.organisationId);
    // Serialise tenant FK writers (closures, reports, imports) as well as direct node FK writers.
    await tx.$queryRaw`SELECT id FROM organisations WHERE id = ${target.organisationId}::uuid FOR UPDATE`;
    const company = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM subsidiaries
      WHERE id = ${target.subsidiaryId}::uuid AND organisation_id = ${target.organisationId}::uuid FOR UPDATE`;
    if (!company.length) throw new ResourceNotFoundError(missing);
    if (target.kind === 'location') await tx.$queryRaw`SELECT id FROM locations
      WHERE id = ${target.locationId}::uuid AND subsidiary_id = ${target.subsidiaryId}::uuid FOR UPDATE`;
  }
  const node = target.kind === 'company'
    ? await tx.subsidiary.findFirst({ where: { id: target.subsidiaryId, organisationId: target.organisationId }, select: { creatorId: true } })
    : await tx.location.findFirst({ where: { id: target.locationId, subsidiaryId: target.subsidiaryId, subsidiary: { organisationId: target.organisationId } }, select: { creatorId: true } });
  if (!node) throw new ResourceNotFoundError(missing);
  const creatorId = await nodeCreator(tx, target, node.creatorId);
  const authorised = can(actor.role, 'organisation_node.delete') && (can(actor.role, 'organisation_node.delete_any') || actor.id === creatorId);
  if (deleting && !authorised) throw new ForbiddenException(errorBody('deletion_forbidden', 'You cannot delete this item.'));
  const preview = await nodeDeletionPreview(tx, target, creatorId, authorised);
  if (deleting && !preview.decision.allowed) throw new ConflictException(errorBody(preview.decision.reason, 'This item has dependent rows.'));
  if (deleting) {
    // lockAndReadSelectorActor set the actor ID in this transaction. The parent
    // DELETE trigger uses the freshly resolved role when auditing removed setup.
    await tx.$executeRaw`SELECT set_config('tonyai.node_delete_role', ${actor.role}, true)`;
  }
  return { preview, actor };
}
