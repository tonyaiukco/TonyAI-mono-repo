import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@tonyai/db';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import { ResourceNotFoundError, errorBody } from '../common/api-error';
import { closureDTO, lockReportingYear } from '../inventory-boundary/year-closure';
import type { PrismaService } from '../prisma/prisma.service';

async function declarationRevision(tx: Prisma.TransactionClient, id: string, org: string) {
  const [row] = await tx.$queryRaw<Array<{ revision: string }>>`
    SELECT xmin::text AS revision FROM public.boundary_declarations WHERE id = ${id}::uuid AND organisation_id = ${org}::uuid`;
  return row?.revision;
}

export async function freezeDeclaration(prisma: PrismaService, audit: AuditService, user: RequestUser, org: string, boundaryId: string,
  validate: (tx: Prisma.TransactionClient, id: string) => Promise<void>) {
  return prisma.$transaction(async tx => {
    const requested = await tx.boundaryDeclaration.findFirst({ where: { id: boundaryId, organisationId: org }, select: { reportingYear: true } })
      ?? await tx.inventoryBoundary.findFirst({ where: { id: boundaryId, organisationId: org }, select: { reportingYear: true } });
    if (!requested) throw new ResourceNotFoundError('boundary_not_found');
    const year = requested.reportingYear;
    await lockReportingYear(tx, org, year);
    const declaration = await tx.boundaryDeclaration.findUnique({
      where: { organisationId_reportingYear: { organisationId: org, reportingYear: year } },
      include: { entities: true, policies: true, cells: true, sources: true },
    });
    if (!declaration || !declaration.entities.length || declaration.entities.some(entity => !user.accessibleSubsidiaryIds.includes(entity.subsidiaryId))) {
      throw new ResourceNotFoundError('boundary_not_found');
    }
    const active = await tx.reportingYearClosure.findFirst({
      where: { organisationId: org, reportingYear: year, scope: 'organisation', reopenedAt: null },
      include: { exclusions: { orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }] } },
    });
    if (active?.exclusions.some(pair => !user.accessibleSubsidiaryIds.includes(pair.subsidiaryId))) throw new ResourceNotFoundError('boundary_not_found');
    const id = randomUUID();
    const last = await tx.inventoryBoundary.aggregate({ where: { organisationId: org, reportingYear: year }, _max: { version: true } });
    const version = (last._max.version ?? 0) + 1;
    await tx.$executeRaw`SELECT set_config('tonyai.capture_declaration', 'on', true)`;
    await tx.inventoryBoundary.create({ data: { id, organisationId: org, reportingYear: year, version, createdBy: user.id } });
    await tx.inventoryBoundarySubsidiary.createMany({ data: declaration.entities.filter(e => !e.locationId).map(e => ({
      boundaryId: id, organisationId: org, subsidiaryId: e.subsidiaryId, firstMonth: e.firstMonth, lastMonth: e.lastMonth,
    })) });
    await tx.inventoryBoundarySite.createMany({ data: declaration.entities.flatMap(e => e.locationId ? [{
      boundaryId: id, subsidiaryId: e.subsidiaryId, locationId: e.locationId, firstMonth: e.firstMonth, lastMonth: e.lastMonth,
    }] : []) });
    await tx.inventoryAttributionPolicy.createMany({ data: declaration.policies.map(({ subsidiaryId, category, level, reportingPeriod }) =>
      ({ boundaryId: id, subsidiaryId, category, level, reportingPeriod })) });
    const explicitlyExcluded = new Set(declaration.cells.filter(c => c.locationId === null && c.applicability !== 'included').map(c => c.subsidiaryId + ':' + c.category));
    // The frozen version format represents unticked categories without a reason by absence.
    await tx.inventoryApplicabilityCell.createMany({ data: declaration.cells.filter(c =>
      (c.applicability === 'included' || c.reason) && (!c.locationId || !explicitlyExcluded.has(c.subsidiaryId + ':' + c.category)),
    ).map(({ subsidiaryId, locationId, locationKey, category, applicability, reason }) =>
      ({ boundaryId: id, subsidiaryId, locationId, locationKey, category, applicability, reason })) });
    await tx.inventorySource.createMany({ data: declaration.sources.filter(s => !s.category || !explicitlyExcluded.has(s.subsidiaryId + ':' + s.category))
      .map(({ declarationId: _decl, organisationId: _org, sourceKey: _key, ...source }) => ({
        ...source, id: randomUUID(), boundaryId: id,
        includedActivityKey: source.mapping === 'mapped' && source.applicability === 'included' ? source.activityType ?? '' : null,
      })) });
    await tx.inventoryBoundary.update({ where: { id }, data: {
      frozenAt: new Date(), ...(active && { decision: 'confirmed', decidedBy: active.closedBy, decidedAt: active.closedAt }),
    } });
    await validate(tx, id);
    const closure = active ? closureDTO(active) : null;
    await audit.record(user, { action: 'freeze', entity: 'inventory_boundary', entityId: id,
      diff: { cause: 'capture', reportingYear: year, version, declarationId: declaration.id, closure } }, tx);
    return { boundaryId: id, declarationId: declaration.id, year, revision: await declarationRevision(tx, declaration.id, org), closure };
  }, { isolationLevel: 'ReadCommitted', timeout: 15000 });
}

/** Match both sides of the READ COMMITTED freeze / repeatable-read capture boundary. */
export async function verifyDeclarationFreeze(tx: Prisma.TransactionClient, org: string, capture: Awaited<ReturnType<typeof freezeDeclaration>>) {
  const active = await tx.reportingYearClosure.findFirst({ where: { organisationId: org, reportingYear: capture.year, scope: 'organisation', reopenedAt: null }, select: { id: true } });
  if (active?.id !== capture.closure?.id || await declarationRevision(tx, capture.declarationId, org) !== capture.revision) {
    throw new ConflictException(errorBody('conflict', 'The declaration changed during report capture. Retry the capture.'));
  }
}
