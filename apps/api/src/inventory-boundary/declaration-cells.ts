import { BadRequestException, Body, ConflictException, Controller, Param, ParseIntPipe, Put, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { Equals, IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import type { Prisma } from '@tonyai/db';
import {
  holdsRecords, INVENTORY_CATEGORIES, INVENTORY_REASON_MAX_LENGTH, REPORTING_YEAR_MAX, REPORTING_YEAR_MIN,
  tickDeclaration, type DeclarationApplicability, type InventoryCategory, type PutDeclarationCellResult,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockAndReadActor } from '../auth/access-admin.service';
import type { RequestUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { ResourceNotFoundError, errorBody } from '../common/api-error';
import { UUID_SHAPE, lowercaseUuid } from '../common/parse-uuid-param.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { boundarySubsidiaryNotReportable } from '../subsidiaries/tree-errors';
import { DeclarationWriterGuard } from './boundary-writer.guard';
import { ReportingYearClosedError } from './errors';
import { lockReportingYear } from './year-closure';

const companyKey = '00000000-0000-0000-0000-000000000000';
class ChangeCell {
  @Transform(lowercaseUuid) @Matches(UUID_SHAPE) subsidiaryId!: string;
  @Equals(null) locationId!: null;
  @IsIn(INVENTORY_CATEGORIES) category!: InventoryCategory;
  @IsIn(['included', 'excluded', 'undetermined']) applicability!: DeclarationApplicability;
  @IsOptional() @IsString() @MaxLength(INVENTORY_REASON_MAX_LENGTH) reason?: string | null;
  @IsOptional() @IsInt() @Min(0) confirmAffectedRecords?: number;
  @IsOptional() @IsIn(['included', 'excluded', 'undetermined']) expectedApplicability?: DeclarationApplicability | null;
}

function readCell(tx: Prisma.TransactionClient, org: string, year: number, body: ChangeCell) {
  return tx.boundaryDeclarationCell.findFirst({
    where: { organisationId: org, declaration: { reportingYear: year }, subsidiaryId: body.subsidiaryId, locationKey: companyKey, category: body.category },
    select: { applicability: true, reason: true },
  });
}

@Controller('boundary-declarations')
export class DeclarationCellsController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Put(':year/cells') @UseGuards(DeclarationWriterGuard)
  async put(@CurrentUser() user: RequestUser, @Param('year', ParseIntPipe) year: number, @Body() body: ChangeCell): Promise<PutDeclarationCellResult> {
    if (year < REPORTING_YEAR_MIN || year > REPORTING_YEAR_MAX) throw new BadRequestException(errorBody('validation_failed', 'Invalid reporting year.'));
    const org = user.organisationId;
    const { subsidiaryId, category, applicability } = body;
    if (!org || (user.viewSubsidiaryId && user.viewSubsidiaryId !== subsidiaryId)
      || (user.role !== 'masterkey' && !user.accessibleSubsidiaryIds.includes(subsidiaryId))) throw new ResourceNotFoundError('subsidiary_not_found');
    const reason = body.reason?.trim() || null;
    if (reason && applicability === 'included') throw new BadRequestException(errorBody('validation_failed', 'An included cell cannot have an exclusion reason.'));
    const cell = { subsidiaryId, locationId: null, category, applicability, reason };
    return this.prisma.$transaction(async tx => {
      const observed = await readCell(tx, org, year, body);
      const actor = await lockAndReadActor(tx, user, org, 'boundary.write_granted');
      if (actor.scope && !actor.scope.has(subsidiaryId)) throw new ResourceNotFoundError('subsidiary_not_found');
      const company = await tx.subsidiary.findFirst({ where: { id: subsidiaryId, organisationId: org }, select: { nodeType: true, control: true } });
      if (!company) throw new ResourceNotFoundError('subsidiary_not_found');
      if (!holdsRecords(company)) throw boundarySubsidiaryNotReportable();
      await lockReportingYear(tx, org, year);
      if (await tx.reportingYearClosure.findFirst({ where: { organisationId: org, reportingYear: year, scope: 'organisation', reopenedAt: null } })) throw new ReportingYearClosedError();
      const before = await readCell(tx, org, year, body);
      if (before?.applicability === applicability && before.reason === reason) return { applied: true, cell };
      if ((body.expectedApplicability !== undefined && body.expectedApplicability !== (before?.applicability ?? null))
          || before?.applicability !== observed?.applicability || before?.reason !== observed?.reason) {
        throw new ConflictException(errorBody('conflict', 'The declaration changed during this edit.'));
      }
      if (applicability !== 'included') {
        const affectedRecords = await tx.activityRecord.count({ where: { subsidiaryId, category, reportingYear: year } });
        if (affectedRecords && body.confirmAffectedRecords !== affectedRecords) return { applied: false, affectedRecords, requiresConfirmation: true };
      }
      const declaration = await tx.boundaryDeclaration.upsert({ where: { organisationId_reportingYear: { organisationId: org, reportingYear: year } },
        create: { organisationId: org, reportingYear: year }, update: {}, select: { id: true } });
      const key = { declarationId: declaration.id, subsidiaryId, locationKey: companyKey };
      await tx.boundaryDeclarationEntity.upsert({ where: { declarationId_subsidiaryId_locationKey: key },
        create: { ...key, organisationId: org, firstMonth: 1, lastMonth: 12 }, update: {} });
      if (applicability === 'included') {
        const policyKey = { declarationId: declaration.id, subsidiaryId, category };
        const { reportingPeriod } = tickDeclaration([category]).attribution[0]!;
        await tx.boundaryDeclarationPolicy.upsert({ where: { declarationId_subsidiaryId_category: policyKey },
          create: { ...policyKey, organisationId: org, level: 'company', reportingPeriod }, update: {} });
      }
      await tx.boundaryDeclarationCell.upsert({ where: { declarationId_subsidiaryId_locationKey_category: { ...key, category } },
        create: { ...key, ...cell, organisationId: org }, update: { applicability, reason } });
      await tx.boundaryDeclaration.update({ where: { id: declaration.id }, data: { syncedAt: new Date() } });
      await this.audit.record(actor, { action: 'update', entity: 'inventory_boundary', entityId: declaration.id,
        diff: { reportingYear: year, subsidiaryId, category, before, after: { applicability, reason } } }, tx);
      return { applied: true, cell };
    });
  }
}
