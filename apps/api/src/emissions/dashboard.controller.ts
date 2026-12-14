import { Controller, Get, Query } from '@nestjs/common';
import { IsIn, IsString, Matches } from 'class-validator';
import type { DashboardCategory, DashboardDetailParams } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { PageCursor } from '../common/cursor-page-query.dto';
import { UUID_SHAPE } from '../common/parse-uuid-param.pipe';
import { ReportingContextQueryDto, reportingContext } from '../common/reporting-context-query.dto';
import { DashboardService } from './dashboard.service';

export class DashboardDetailsQuery extends ReportingContextQueryDto implements DashboardDetailParams {
  @IsIn(['company', 'group']) rowKind!: 'company' | 'group';
  @Matches(UUID_SHAPE) rowId!: string;
  @IsString() displayCategory!: DashboardCategory;
  @PageCursor() cursor?: string;
}

@Controller('emissions/context/dashboard-completeness')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get()
  async summary(@CurrentUser() user: RequestUser, @Query() query: ReportingContextQueryDto) {
    const context = reportingContext(query);
    return { context, data: (await this.dashboard.read(user, context)).summary };
  }

  @Get('details')
  async details(@CurrentUser() user: RequestUser, @Query() query: DashboardDetailsQuery) {
    const context = reportingContext(query);
    const { rowKind, rowId, displayCategory, cursor } = query;
    return { context, data: (await this.dashboard.read(user, context, { rowKind, rowId, displayCategory, cursor })).details };
  }
}
