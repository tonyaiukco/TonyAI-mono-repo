import { can } from '@tonyai/shared-types';
import { HandoverImpactDto } from '../users/dto/users.dto';
import { readHandoverImpact } from './handover-impact';
import { closedRecordIds } from '../activity-records/closed-periods';
import { Body, Controller, ForbiddenException, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { IsInt, IsOptional, Matches, Min } from 'class-validator';
import type { AssignedHandoverListParams, AssignHandoverRequest, CursorPageParams } from '@tonyai/shared-types';
import type { Prisma } from '@tonyai/db';
import { AuditService } from '../audit/audit.service';
import { lockAndReadActor } from '../auth/access-admin.service';
import type { RequestUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { currentReader } from '../bulk-uploads/current-reader';
import { ResourceNotFoundError } from '../common/api-error';
import { CursorPageQueryDto } from '../common/cursor-page-query.dto';
import { cursorBinding, decodeCursor, pageLimit, toCursorPage, type KeysetSort } from '../common/keyset-cursor';
import { UUID_SHAPE } from '../common/parse-uuid-param.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { CanonicalIdPipe } from '../users/canonical-id.pipe';
import { assignWork, describeItem, editableItems, itemDetails, recipients, type StoredItem } from './handover-items';

class AssignedQuery extends CursorPageQueryDto implements AssignedHandoverListParams {
  @IsOptional()
  @Matches(UUID_SHAPE)
  subsidiaryId?: string;
}

class AssignmentDto implements AssignHandoverRequest {
  @Matches(UUID_SHAPE)
  recipientId!: string;

  @IsInt()
  @Min(1)
  revision!: number;
}

function pagination(endpoint: string, table: string, query: CursorPageParams, filters: object) {
  const sort: KeysetSort = { endpoint, table, name: 'id', keys: [{ field: 'id', kind: 'uuid', direction: 'asc' }] };
  const binding = cursorBinding(sort, filters);
  const after = query.cursor ? String(decodeCursor(sort, binding, query.cursor)[0]) : undefined;
  return { sort, binding, after, limit: pageLimit(query.limit) };
}

@Controller()
export class WorkHandoverController {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService) {}

  @Post('users/:id/handover-impact')
  @HttpCode(200)
  impact(@CurrentUser() user: RequestUser, @Param('id', CanonicalIdPipe) id: string, @Body() input: HandoverImpactDto) {
    if (!user.organisationId) throw new ForbiddenException();
    return this.db.$transaction(tx => readHandoverImpact(tx, user, id, input.action === 'replace_grant' ? input.grant : undefined));
  }

  @Get('work-handovers/pending')
  pending(@CurrentUser() user: RequestUser, @Query() query: CursorPageQueryDto) {
    return this.list(user, query, false);
  }

  @Get('work-handovers/assigned')
  assigned(@CurrentUser() user: RequestUser, @Query() query: AssignedQuery) {
    return this.list(user, query, true);
  }

  private async list(user: RequestUser, query: AssignedQuery, mine: boolean) {
    if (!user.organisationId || !can(user.role, mine ? 'handover.complete' : 'handover.read')) throw new ForbiddenException();
    const actor = await currentReader(this.db, user);
    const p = pagination(mine ? 'assigned' : 'pending', 'work_handover_items', query, {
      organisation: actor.organisationId, user: actor.id, membership: actor.membership, subsidiaryId: query.subsidiaryId,
    });
    const companies = actor.accessibleSubsidiaryIds.map(subsidiaryId => {
      const categories = [...(actor.categoryGrants?.[subsidiaryId] ?? [])]
        .filter(category => !actor.closedCategories?.[subsidiaryId]?.includes(category));
      return { subsidiaryId, OR: [
        { record: { category: { in: categories } } },
        { package: { category: { in: categories }, records: { none: { status: { not: 'voided' as const }, category: { notIn: categories } } } } },
      ] };
    });
    const scope: Prisma.WorkHandoverItemWhereInput = mine
      ? { assigneeId: actor.id, subsidiaryId: query.subsidiaryId, OR: companies }
      : { assigneeId: null };
    const rows: StoredItem[] = [];
    let after = p.after;
    while (rows.length <= p.limit) {
      const page = await this.db.workHandoverItem.findMany({
        where: { AND: [scope, editableItems], organisationId: user.organisationId, id: { gt: after } },
        include: itemDetails, orderBy: { id: 'asc' }, take: p.limit + 1,
      });
      if (!page.length) break;
      const records = await this.db.activityRecord.findMany({
        where: { OR: [{ id: { in: page.flatMap(i => i.recordId ? [i.recordId] : []) } },
          { fuelBatchId: { in: page.flatMap(i => i.packageId ? [i.packageId] : []) } }], status: { not: 'voided' } },
        select: { id: true, fuelBatchId: true, status: true, subsidiaryId: true, reportingPeriod: true, reportingYear: true, periodValue: true },
      });
      const closed = await closedRecordIds(this.db, records);
      const blocked = new Set(records.filter(r => closed.has(r.id) || !['draft','rejected'].includes(r.status)).map(r => r.fuelBatchId ?? r.id));
      rows.push(...page.filter(i => !blocked.has((i.packageId ?? i.recordId)!)));
      if (page.length <= p.limit) break;
      after = page[page.length - 1].id;
    }
    return toCursorPage(rows, p.limit, p.sort, p.binding, r => [r.id], describeItem);
  }

  @Get('work-handovers/:id/recipients')
  async eligible(@CurrentUser() user: RequestUser, @Param('id', CanonicalIdPipe) id: string, @Query() query: CursorPageQueryDto) {
    if (!can(user.role, 'handover.read') || !user.organisationId) throw new ForbiddenException();
    const item = await this.db.workHandoverItem.findFirst({ where: { id, organisationId: user.organisationId, ...editableItems }, include: itemDetails });
    if (!item) throw new ResourceNotFoundError('record_not_found');
    const p = pagination('handover-recipients', 'profiles', query, { id, revision: item.revision, organisation: user.organisationId });
    const rows = await recipients(this.db, user.organisationId, describeItem(item), p.after, p.limit + 1);
    return toCursorPage(rows, p.limit, p.sort, p.binding, r => [r.id], r => r);
  }

  @Put('work-handovers/:id/assignment')
  async assign(@CurrentUser() user: RequestUser, @Param('id', CanonicalIdPipe) id: string, @Body() body: AssignmentDto) {
    if (!user.organisationId || !can(user.role, 'handover.assign')) throw new ForbiddenException();
    return this.db.$transaction(async tx => {
      const actor = await lockAndReadActor(tx, user, user.organisationId!, 'central_reporter.grant');
      return assignWork(tx, this.audit, actor, id, body.recipientId.toLowerCase(), body.revision);
    });
  }
}
