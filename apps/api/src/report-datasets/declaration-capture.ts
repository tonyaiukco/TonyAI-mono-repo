import { effectiveDeclarationRows } from '../inventory-boundary/declared-records';
import { ConflictException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@tonyai/db';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import { ResourceNotFoundError, errorBody } from '../common/api-error';
import { closureDTO, lockReportingYear } from '../inventory-boundary/year-closure';
import type { PrismaService } from '../prisma/prisma.service';

function readDeclaration(tx: Prisma.TransactionClient, org: string, year: number) {
  return tx.boundaryDeclaration.findUnique({
    where: { organisationId_reportingYear: { organisationId: org, reportingYear: year } },
    include: {
      entities: {
        // Water is outside the frozen inventory. Preserve the original JSON fingerprint.
        omit: { waterSelected: true },
        orderBy: [{ subsidiaryId: 'asc' }, { locationKey: 'asc' }],
        include: { subsidiary: { select: { legalName: true, tradingName: true, geographyCode: true } },
          location: { select: { name: true, geographyCode: true } } },
      },
      policies: { orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }] },
      cells: { orderBy: [{ subsidiaryId: 'asc' }, { locationKey: 'asc' }, { category: 'asc' }] },
      sources: { orderBy: { sourceKey: 'asc' } },
    },
  });
}

function fingerprint(declaration: Awaited<ReturnType<typeof readDeclaration>>, closureId?: string) {
  return createHash('sha256').update(JSON.stringify([declaration, closureId ?? null])).digest('hex');
}

export async function freezeDeclaration(prisma: PrismaService, audit: AuditService, user: RequestUser, org: string, boundaryId: string,
  validate: (tx: Prisma.TransactionClient, id: string) => Promise<void>) {
  return prisma.$transaction(async tx => {
    const requested = await tx.boundaryDeclaration.findFirst({ where: { id: boundaryId, organisationId: org }, select: { reportingYear: true } })
      ?? await tx.inventoryBoundary.findFirst({ where: { id: boundaryId, organisationId: org }, select: { reportingYear: true } });
    if (!requested) throw new ResourceNotFoundError('boundary_not_found');
    const year = requested.reportingYear;
    await lockReportingYear(tx, org, year);
    // The freeze trigger copies live company and site labels. Pin those rows
    // until the fingerprint and the immutable copy have committed together.
    await tx.$queryRaw`SELECT s.id FROM public.subsidiaries s
      WHERE s.organisation_id = ${org}::uuid AND EXISTS (
        SELECT FROM public.boundary_declaration_entities e JOIN public.boundary_declarations d ON d.id = e.declaration_id
        WHERE d.organisation_id = s.organisation_id AND d.reporting_year = ${year} AND e.subsidiary_id = s.id)
      ORDER BY s.id FOR SHARE OF s`;
    await tx.$queryRaw`SELECT l.id FROM public.locations l WHERE EXISTS (
        SELECT FROM public.boundary_declaration_entities e JOIN public.boundary_declarations d ON d.id = e.declaration_id
        WHERE d.organisation_id = ${org}::uuid AND d.reporting_year = ${year} AND e.location_id = l.id)
      ORDER BY l.id FOR SHARE OF l`;
    const declaration = await readDeclaration(tx, org, year);
    if (!declaration || !declaration.entities.length || declaration.entities.some(entity => !user.accessibleSubsidiaryIds.includes(entity.subsidiaryId))) {
      throw new ResourceNotFoundError('boundary_not_found');
    }
    const active = await tx.reportingYearClosure.findFirst({
      where: { organisationId: org, reportingYear: year, scope: 'organisation', reopenedAt: null },
      include: { exclusions: { orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }] } },
    });
    if (active?.exclusions.some(pair => !user.accessibleSubsidiaryIds.includes(pair.subsidiaryId))) throw new ResourceNotFoundError('boundary_not_found');
    const closure = active ? closureDTO(active) : null;
    const revision = fingerprint(declaration, active?.id);
    const capture = { year, declarationId: declaration.id, revision, closure };
    const previous = await tx.auditLog.findFirst({
      where: { organisationId: org, action: 'freeze', entity: 'inventory_boundary',
        diff: { path: ['declarationFingerprint'], equals: revision } }, select: { entityId: true },
    });
    if (previous?.entityId) {
      await validate(tx, previous.entityId);
      return { ...capture, boundaryId: previous.entityId };
    }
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
    const effective = effectiveDeclarationRows(declaration.cells, declaration.sources);
    await tx.inventoryApplicabilityCell.createMany({ data: effective.cells.map(({ subsidiaryId, locationId, locationKey, category, applicability, reason }) =>
      ({ boundaryId: id, subsidiaryId, locationId, locationKey, category, applicability, reason })) });
    await tx.inventorySource.createMany({ data: effective.sources
      .map(({ declarationId: _decl, organisationId: _org, sourceKey: _key, ...source }) => ({
        ...source, id: randomUUID(), boundaryId: id,
        includedActivityKey: source.mapping === 'mapped' && source.applicability === 'included' ? source.activityType ?? '' : null,
      })) });
    const frozen = await tx.inventoryBoundary.update({ where: { id }, data: {
      frozenAt: new Date(), ...(active && { decision: 'confirmed', decidedBy: active.closedBy, decidedAt: active.closedAt }),
    } });
    await validate(tx, id);
    await audit.record(user, { action: 'freeze', entity: 'inventory_boundary', entityId: id,
      diff: { cause: 'capture', reportingYear: year, version, declarationId: declaration.id, declarationFingerprint: revision, frozenAt: frozen.frozenAt!.toISOString(), closure } }, tx);
    return { ...capture, boundaryId: id };
  }, { isolationLevel: 'ReadCommitted', timeout: 15000 });
}

/** Match both sides of the READ COMMITTED freeze / repeatable-read capture boundary. */
export async function verifyDeclarationFreeze(tx: Prisma.TransactionClient, org: string, capture: Awaited<ReturnType<typeof freezeDeclaration>>) {
  const active = await tx.reportingYearClosure.findFirst({ where: { organisationId: org, reportingYear: capture.year, scope: 'organisation', reopenedAt: null }, select: { id: true } });
  if (fingerprint(await readDeclaration(tx, org, capture.year), active?.id) !== capture.revision) {
    throw new ConflictException(errorBody('conflict', 'The declaration changed during report capture. Retry the capture.'));
  }
}
