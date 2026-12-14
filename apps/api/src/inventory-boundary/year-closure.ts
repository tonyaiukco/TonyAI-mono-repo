import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, HttpCode, Param, Post, UseGuards,
} from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { ArrayNotEmpty, Equals, IsOptional, IsArray, IsIn, IsInt, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Prisma } from '@tonyai/db';
import {
  declarationSelection, expandYearClosure, INVENTORY_CATEGORIES, INVENTORY_REASON_MAX_LENGTH, REPORTING_YEAR_MIN, REPORTING_YEAR_MAX,
  type InventoryCategory, type YearClosureDTO,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockAndReadActor } from '../auth/access-admin.service';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { CalculationsService } from '../calculations/calculations.service';
import { triggerRaise } from '../common/trigger-raise';
import { ResourceNotFoundError, errorBody } from '../common/api-error';
import { ParseUuidParamPipe, UUID_SHAPE, lowercaseUuid } from '../common/parse-uuid-param.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { BoundaryWriterGuard } from './boundary-writer.guard';

class ExcludedPair {
  @Transform(lowercaseUuid) @Matches(UUID_SHAPE) subsidiaryId!: string;
  @IsIn(INVENTORY_CATEGORIES) category!: InventoryCategory;
}
class ExclusionGroup {
  @IsArray() @ArrayNotEmpty() @ValidateNested({ each: true }) @Type(() => ExcludedPair) pairs!: ExcludedPair[];
  @IsString() @Matches(/^[^\r\n]*\S[^\r\n]*$/u) @MaxLength(INVENTORY_REASON_MAX_LENGTH) reason!: string;
}
class CloseYear {
  @IsInt() @Min(REPORTING_YEAR_MIN) @Max(REPORTING_YEAR_MAX) reportingYear!: number;
  @IsIn(['organisation']) scope!: 'organisation';
  @IsOptional() @Equals(null) subsidiaryId?: null;
  @IsArray() @ValidateNested({ each: true }) @Type(() => ExclusionGroup) exclusions!: ExclusionGroup[];
}
class ReopenYear {
  @IsString() @Matches(/^[^\r\n]*\S[^\r\n]*$/u) @MaxLength(INVENTORY_REASON_MAX_LENGTH) reason!: string;
}

type Closure = Prisma.ReportingYearClosureGetPayload<{ include: { exclusions: true } }>;
export function closureDTO(row: Closure): YearClosureDTO {
  return {
    id: row.id, organisationId: row.organisationId, reportingYear: row.reportingYear, scope: 'organisation', subsidiaryId: null,
    closedBy: row.closedBy, closedAt: row.closedAt.toISOString(),
    reopened: row.reopenedAt ? { at: row.reopenedAt.toISOString(), by: row.reopenedBy!, reason: row.reopenReason! } : null,
    exclusions: row.exclusions.map(({ subsidiaryId, category, reason }) => ({ subsidiaryId, category: category as InventoryCategory, reason })),
  };
}

/** Bound waits before the actor and year locks. Translate only known lock
 * conflicts, leaving transaction and audit failures to the normal handler. */
export async function withYearLockTimeout<T>(prisma: PrismaService, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      return write(tx);
    });
  } catch (error) {
    if (triggerRaise(error, ['55P03', '40P01']) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034')) {
      throw new ConflictException(errorBody('conflict', 'A concurrent change is in progress. Retry the operation.'));
    }
    throw error;
  }
}

/** Sample after locking. Transaction start can precede a closure we waited for. */
export async function reportingChangeTime(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<{ instant: Date }[]>`SELECT clock_timestamp() AS instant`;
  return row.instant;
}

/** Exclude concurrent year changes while allowing record writers to finish. */
export async function lockSiteYears(tx: Prisma.TransactionClient, org: string, from = REPORTING_YEAR_MIN): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || ${org}::text), y)
    FROM (SELECT generate_series(${Math.max(from, REPORTING_YEAR_MIN)}::integer, ${REPORTING_YEAR_MAX}::integer) AS y ORDER BY y) years`;
}

/** The same transaction lock as the write guards in PostgreSQL. */
export async function lockReportingYear(tx: Prisma.TransactionClient, org: string, year: number, through = year): Promise<void> {
  if (through > year) {
    // Use the same two-part lock in ascending order, without a round trip per year.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.year:' || ${org}::text), y)
      FROM (SELECT generate_series(${year}::integer, ${through}::integer) AS y ORDER BY y) years`;
    return;
  }
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('tonyai.year:' || ${org}::text), ${year}::integer)`;
}

@Controller('year-closures')
@UseGuards(BoundaryWriterGuard)
export class YearClosureController {
  constructor(private readonly prisma: PrismaService, private readonly calculations: CalculationsService, private readonly audit: AuditService) {}

  @Post()
  async close(@CurrentUser() user: RequestUser, @Body() body: CloseYear): Promise<YearClosureDTO> {
    const org = this.organisation(user);
    const expanded = expandYearClosure(body);
    const invalidPairs = () => new BadRequestException(errorBody('validation_failed', 'Supply one reason for each applicable excluded company and category.'));
    if (!expanded.ok) throw invalidPairs();
    const year = body.reportingYear;
    const key = org + ':' + year + ':organisation';
    return withYearLockTimeout(this.prisma, async tx => {
      const actor = await lockAndReadActor(tx, user, org, 'boundary.write');
      await lockReportingYear(tx, org, year);
      if (await tx.reportingYearClosure.findUnique({ where: { openKey: key } })) {
        throw new ConflictException(errorBody('conflict', 'The reporting year is already closed.'));
      }
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtext('tonyai.approval.release_standing'), 0)`;
      const coverage = await this.calculations.coverage(tx);
      const companies = await tx.subsidiary.findMany({ where: { organisationId: org, nodeType: { not: 'sector_group' }, control: { not: 'associate' } }, select: { id: true, geographyCode: true } });
      const declaration = await tx.boundaryDeclaration.findUnique({
        where: { organisationId_reportingYear: { organisationId: org, reportingYear: year } },
        include: { cells: true, sources: true, entities: {
          where: { organisationId: org, locationId: null }, select: { subsidiaryId: true, waterSelected: true },
        } },
      });
      if (!declaration && !expanded.rows.length) throw invalidPairs();
      const provided = new Set(expanded.rows.map(pair => pair.subsidiaryId + ':' + pair.category));
      for (const company of companies) {
        const offered = coverage.entries.find(entry => entry.reportingYear === year && entry.geographyCode === company.geographyCode);
        for (const category of INVENTORY_CATEGORIES) {
          const pair = company.id + ':' + category;
          const state = declaration ? declarationSelection(declaration, company.id, category) : 'excluded';
          if (state === 'undetermined') throw invalidPairs();
          if (offered?.categories.includes(category) && state !== 'included' && !provided.delete(pair)) throw invalidPairs();
        }
      }
      if (provided.size) throw invalidPairs();
      if (!declaration) {
        const native = await tx.boundaryDeclaration.create({ data: { organisationId: org, reportingYear: year } });
        const companyKey = '00000000-0000-0000-0000-000000000000';
        const ids = [...new Set(expanded.rows.map(pair => pair.subsidiaryId))];
        await tx.boundaryDeclarationEntity.createMany({ data: ids.map(subsidiaryId => ({
          declarationId: native.id, organisationId: org, subsidiaryId, locationKey: companyKey, firstMonth: 1, lastMonth: 12,
        })) });
        for (const { subsidiaryId, category, reason } of expanded.rows) {
          const cell = { subsidiaryId, category, applicability: 'excluded', reason };
          await tx.boundaryDeclarationCell.create({ data: { ...cell, declarationId: native.id, organisationId: org, locationKey: companyKey } });
          await this.audit.record(actor, { action: 'update', entity: 'inventory_boundary', entityId: native.id,
            diff: { reportingYear: year, subsidiaryId, category, before: null, after: { applicability: 'excluded', reason } } }, tx);
        }
      }
      // The runtime role cannot supply closed_at. Its database default is
      // transaction_timestamp(), which can predate a site committed while we
      // waited for the actor or year lock. A retry gets a fresh timestamp.
      if (declaration) {
        const inherited = declaration.entities.filter(({ subsidiaryId, waterSelected }) => waterSelected
          || declarationSelection(declaration, subsidiaryId, 'Electricity') === 'included'
          || declarationSelection(declaration, subsidiaryId, 'Natural Gas') === 'included').map(e => e.subsidiaryId);
        if (inherited.length) {
          const [race] = await tx.$queryRaw<{ changed: boolean }[]>`
            SELECT EXISTS (
              SELECT FROM locations l JOIN subsidiaries s ON s.id = l.subsidiary_id
              WHERE s.organisation_id = ${org}::uuid AND l.subsidiary_id = ANY(${inherited}::uuid[])
                AND l.created_at > (transaction_timestamp() AT TIME ZONE 'UTC')
                AND l.created_at <= (clock_timestamp() AT TIME ZONE 'UTC')
            ) AS changed`;
          if (race.changed) throw new ConflictException(errorBody('conflict', 'A site was registered during year closure. Retry the operation.'));
        }
      }
      const closure = await tx.reportingYearClosure.create({ data: { organisationId: org, reportingYear: year, scope: 'organisation', closedBy: user.id, openKey: key } });
      if (expanded.rows.length) await tx.reportingYearClosureExclusion.createMany({ data: expanded.rows.map(pair => ({ ...pair, organisationId: org, closureId: closure.id })) });
      const result: YearClosureDTO = { id: closure.id, organisationId: org, reportingYear: year, scope: 'organisation', subsidiaryId: null, closedBy: user.id, closedAt: closure.closedAt.toISOString(), reopened: null, exclusions: expanded.rows };
      await this.audit.record(actor, { action: 'lock', entity: 'period_lock', entityId: closure.id, diff: result }, tx);
      return result;
    });
  }

  @Post(':id/reopen') @HttpCode(200)
  async reopen(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: ReopenYear): Promise<YearClosureDTO> {
    const org = this.organisation(user);
    return withYearLockTimeout(this.prisma, async tx => {
      const actor = await lockAndReadActor(tx, user, org, 'boundary.write');
      const where = { id, organisationId: org, scope: 'organisation' as const };
      const year = await tx.reportingYearClosure.findFirst({ where, select: { reportingYear: true } });
      if (!year) throw new ResourceNotFoundError('period_lock_not_found');
      await lockReportingYear(tx, org, year.reportingYear);
      const active = await tx.reportingYearClosure.findFirst({ where: { ...where, reopenedAt: null }, select: { id: true } });
      if (!active) throw new ConflictException(errorBody('conflict', 'The reporting year has already reopened.'));
      const result = closureDTO(await tx.reportingYearClosure.update({
        where: { id, organisationId: org, reopenedAt: null },
        data: { reopenedBy: user.id, reopenedAt: await reportingChangeTime(tx), reopenReason: body.reason.trim(), openKey: null },
        include: { exclusions: { orderBy: [{ subsidiaryId: 'asc' }, { category: 'asc' }] } },
      }));
      await this.audit.record(actor, { action: 'unlock', entity: 'period_lock', entityId: id, diff: result }, tx);
      return result;
    });
  }

  private organisation(user: RequestUser): string {
    if (!user.organisationId || user.viewSubsidiaryId || user.role !== 'masterkey') throw new ForbiddenException('Select the organisation as a masterkey.');
    return user.organisationId;
  }
}
