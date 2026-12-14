import { BadRequestException, Body, ConflictException, Controller, Param, ParseIntPipe, Put, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, Max, Min, ValidateIf } from 'class-validator';
import { holdsRecords, REPORTING_YEAR_MIN, REPORTING_YEAR_MAX, type AnnualWaterResult, type SetAnnualWaterRequest } from '@tonyai/shared-types';
import { recordScopeWhere } from '../activity-records/record-scope';
import { AuditService } from '../audit/audit.service';
import { lockAndReadActor } from '../auth/access-admin.service';
import type { RequestUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { boundarySubsidiaryNotReportable } from '../subsidiaries/tree-errors';
import { DeclarationWriterGuard } from './boundary-writer.guard';
import { ReportingYearClosedError } from './errors';
import { lockReportingYear } from './year-closure';

class WaterBody implements SetAnnualWaterRequest {
  @IsBoolean() selected!: boolean;
  @IsIn([null, true, false]) expectedSelected!: boolean | null;
  @ValidateIf((_body, value) => value !== undefined)
  @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER) confirmAffectedRecords?: number;
}

@Controller('boundary-declarations')
export class AnnualWaterController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Put(':year/companies/:id/water') @UseGuards(DeclarationWriterGuard)
  async put(@CurrentUser() user: RequestUser, @Param('year', ParseIntPipe) reportingYear: number,
    @Param('id', ParseUuidParamPipe) subsidiaryId: string, @Body() body: WaterBody): Promise<AnnualWaterResult> {
    const { selected, expectedSelected, confirmAffectedRecords } = body;
    if (reportingYear < REPORTING_YEAR_MIN || reportingYear > REPORTING_YEAR_MAX || (selected && confirmAffectedRecords !== undefined)) {
      throw new BadRequestException(errorBody('validation_failed', 'Invalid annual Water selection.'));
    }
    const organisationId = user.organisationId;
    if (!organisationId || !user.accessibleSubsidiaryIds.includes(subsidiaryId)
      || (user.viewSubsidiaryId && user.viewSubsidiaryId !== subsidiaryId)) throw new ResourceNotFoundError('subsidiary_not_found');
    return this.prisma.$transaction(async tx => {
      const actor = await lockAndReadActor(tx, user, organisationId, 'boundary.write_granted');
      if (actor.scope && !actor.scope.has(subsidiaryId)) throw new ResourceNotFoundError('subsidiary_not_found');
      const company = await tx.subsidiary.findFirst({ where: { id: subsidiaryId, organisationId }, select: { nodeType: true, control: true } });
      if (!company) throw new ResourceNotFoundError('subsidiary_not_found');
      if (!holdsRecords(company)) throw boundarySubsidiaryNotReportable();
      await lockReportingYear(tx, organisationId, reportingYear);
      if (await tx.reportingYearClosure.findFirst({ where: { organisationId, reportingYear, reopenedAt: null,
        OR: [{ subsidiaryId: null }, { subsidiaryId }] } })) throw new ReportingYearClosedError();
      const locationKey = '00000000-0000-0000-0000-000000000000';
      const [current] = await tx.$queryRaw<{ declarationId: string; before: boolean | null }[]>`
        SELECT e.declaration_id AS "declarationId", e.water_selected AS "before"
        FROM boundary_declaration_entities e
        JOIN boundary_declarations d ON d.id = e.declaration_id AND d.organisation_id = e.organisation_id
        WHERE d.organisation_id = ${organisationId}::uuid AND d.reporting_year = ${reportingYear}
          AND e.subsidiary_id = ${subsidiaryId}::uuid AND e.location_id IS NULL AND e.location_key = ${locationKey}::uuid
        FOR UPDATE OF e`;
      if (!current) throw new ResourceNotFoundError('boundary_not_found');
      const { declarationId, before } = current;
      if (before !== expectedSelected) throw new ConflictException(errorBody('conflict', 'The Water selection changed.'));
      const result = { subsidiaryId, reportingYear, status: 'applied', selected } as const;
      if (before === selected) return result;
      if (!selected) {
        const affectedRecords = await tx.activityRecord.count({ where: { subsidiaryId, reportingYear, category: 'Water', status: { not: 'voided' },
          subsidiary: { organisationId }, AND: [recordScopeWhere(user)] } });
        if (affectedRecords && affectedRecords !== confirmAffectedRecords) {
          return { status: 'confirmation_required', selected, subsidiaryId, reportingYear, affectedRecords };
        }
      }
      await tx.boundaryDeclarationEntity.update({
        where: { declarationId_subsidiaryId_locationKey: { declarationId, subsidiaryId, locationKey } },
        data: { waterSelected: selected },
      });
      await this.audit.record(actor, { action: 'update', entity: 'inventory_boundary', entityId: declarationId,
        diff: { subsidiaryId, reportingYear, before: { waterSelected: before }, after: { waterSelected: selected } } }, tx);
      return result;
    });
  }
}
