import { BadRequestException, Controller, Get, Param, ParseIntPipe } from '@nestjs/common';
import {
  CATEGORIES, holdsRecords, mayAuthorRecords, type EntryCategoriesDTO, can, REPORTING_YEAR_MAX, REPORTING_YEAR_MIN, type BoundaryDeclarationDTO, type DeclarationApplicability,
  type InventoryCategory,
} from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ResourceNotFoundError, errorBody } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';

import { closureDTO } from './year-closure';

import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { CreateRoleRefusedError } from '../activity-records/errors';
import { grantedCategories } from '../activity-records/record-scope';
import { categoryIncluded, readEntryDeclarations } from './entry-eligibility';

@Controller('boundary-declarations')
export class CurrentDeclarationController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(':year/companies/:id/entry-categories')
  async entryCategories(@CurrentUser() user: RequestUser, @Param('year', ParseIntPipe) year: number,
    @Param('id', ParseUuidParamPipe) subsidiaryId: string): Promise<EntryCategoriesDTO> {
    if (year < REPORTING_YEAR_MIN || year > REPORTING_YEAR_MAX) throw new BadRequestException(errorBody('validation_failed', 'Invalid reporting year.'));
    if (!mayAuthorRecords(user)) throw new CreateRoleRefusedError();
    const organisationId = user.organisationId;
    if (!organisationId || !user.accessibleSubsidiaryIds.includes(subsidiaryId) || (user.viewSubsidiaryId && user.viewSubsidiaryId !== subsidiaryId)) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    return this.prisma.$transaction(async tx => {
      const company = await tx.subsidiary.findFirst({ where: { id: subsidiaryId, organisationId, retiredAt: null },
        select: { nodeType: true, control: true } });
      if (!company || !holdsRecords(company)) throw new ResourceNotFoundError('subsidiary_not_found');
      const [declaration] = await readEntryDeclarations(tx, organisationId, [subsidiaryId], [year]);
      const grants = grantedCategories(user, subsidiaryId);
      const closed = user.closedCategories?.[subsidiaryId] ?? [];
      const categories = CATEGORIES.filter(category => categoryIncluded(declaration, subsidiaryId, category)
        && (!can(user.role, 'scope.categories') || (grants.includes(category) && !closed.includes(category))));
      return { subsidiaryId, reportingYear: year, categories };
    }, { isolationLevel: 'RepeatableRead' });
  }

  @Get(':year')
  async get(@CurrentUser() user: RequestUser, @Param('year', ParseIntPipe) year: number): Promise<BoundaryDeclarationDTO> {
    if (year < REPORTING_YEAR_MIN || year > REPORTING_YEAR_MAX) throw new BadRequestException(errorBody('validation_failed', 'Invalid reporting year.'));
    if (!user.organisationId) throw new ResourceNotFoundError('boundary_not_found');
    const organisationId = user.organisationId;
    const visible = user.viewSubsidiaryId
      ? user.accessibleSubsidiaryIds.filter(id => id === user.viewSubsidiaryId)
      : user.accessibleSubsidiaryIds;
    const scope = !user.viewSubsidiaryId && can(user.role, 'scope.organisation') ? {} : { subsidiaryId: { in: visible } };
    return this.prisma.$transaction(async tx => {
      const current = await tx.boundaryDeclaration.findUnique({
        where: { organisationId_reportingYear: { organisationId, reportingYear: year } },
        include: {
          entities: { where: scope, orderBy: [{ subsidiaryId: 'asc' }, { locationKey: 'asc' }] },
          policies: { where: scope, orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }] },
          cells: { where: scope, orderBy: [{ subsidiaryId: 'asc' }, { locationKey: 'asc' }, { category: 'asc' }] },
          sources: { where: scope, orderBy: [{ subsidiaryId: 'asc' }, { sourceKey: 'asc' }] },
        },
      });
      const closures = await tx.reportingYearClosure.findMany({
        where: { organisationId, reportingYear: year, scope: 'organisation' },
        include: { exclusions: { where: scope, orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }] } },
        orderBy: [{ closedAt: 'asc' }, { id: 'asc' }],
      });
      return {
        id: current?.id ?? null, organisationId, reportingYear: year,
        source: current?.sourceBoundaryId && current.sourceVersion !== null ? { boundaryId: current.sourceBoundaryId, version: current.sourceVersion,
          decision: current.sourceDecision as 'confirmed' | 'unconfirmed' } : null,
        entities: (current?.entities ?? []).map(({ subsidiaryId, locationId, firstMonth, lastMonth, waterSelected }) => ({
          subsidiaryId, locationId, firstMonth, lastMonth, ...(locationId === null ? { waterSelected } : {}),
        })),
        policies: (current?.policies ?? []).map(({ subsidiaryId, category, level, reportingPeriod }) => ({
          subsidiaryId, category: category as InventoryCategory, level: level as 'company' | 'sites', reportingPeriod,
        })),
        cells: (current?.cells ?? []).map(({ subsidiaryId, locationId, category, applicability, reason }) => ({
          subsidiaryId, locationId, category: category as InventoryCategory, applicability: applicability as DeclarationApplicability, reason,
        })),
        sources: (current?.sources ?? []).map(({ sourceKey, subsidiaryId, locationId, name, scope: sourceScope, mapping,
          category, activityType, unsupportedReason, applicability, reason, reportingPeriod, evidenceReportingPeriod }) => ({
          sourceKey, subsidiaryId, locationId, name, scope: sourceScope, mapping: mapping as 'mapped' | 'unsupported',
          category: category as InventoryCategory | null, activityType, unsupportedReason,
          applicability: applicability as DeclarationApplicability, reason, reportingPeriod, evidenceReportingPeriod,
        })),
        closures: closures.map(closureDTO),
      };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
