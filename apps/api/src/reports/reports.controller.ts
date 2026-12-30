import type { ReportingContext, ReportingMetaResponse } from '@tonyai/shared-types';
import { ReportingContextQueryDto, reportingContext } from '../common/reporting-context-query.dto';
import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AnswersFile, fileAnswer } from '../common/file-answer';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ReportsService } from './reports.service';
import { ExportGetOnlyGuard } from './export-get-only.guard';
import { ReportMetaQueryDto, ReportQueryDto, ReportingExportQueryDto } from './dto/report-query.dto';

export function filename(q: ReportQueryDto & Pick<ReportingContext, 'scope' | 'category'>, ext: string): string {
  // Sanitize: a legacy subsidiaryId is only length-bounded (seed ids aren't RFC-4122
  // UUIDs), and a quote/CRLF here would corrupt the Content-Disposition header.
  const sub = q.subsidiaryId
    ? `-${q.subsidiaryId.replace(/[^A-Za-z0-9-]/g, '').slice(0, 8)}`
    : '';
  const scope = q.scope !== undefined ? `-scope${q.scope}` : '';
  const category = q.category ? `-${q.category.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '';
  // `live` in the name (LP4-03 K8): a saved file says it is not an issued report.
  return `tonyai-live-${q.template}-${q.year}${sub}${scope}${category}.${ext}`;
}

@Controller('reports')
export class ReportsController {
  constructor(private readonly service: ReportsService) {}

  @Get('context/meta')
  async contextMeta(@CurrentUser() user: RequestUser, @Query() q: ReportingContextQueryDto): Promise<ReportingMetaResponse> {
    const context = reportingContext(q);
    return { context, data: await this.service.meta(user, q.year, q.subsidiaryId, context) };
  }

  @Get('context/pdf')
  @AnswersFile()
  @UseGuards(ExportGetOnlyGuard)
  contextPdf(@CurrentUser() user: RequestUser, @Query() q: ReportingExportQueryDto) {
    return this.pdf(user, q);
  }

  @Get('context/excel')
  @AnswersFile()
  @UseGuards(ExportGetOnlyGuard)
  contextExcel(@CurrentUser() user: RequestUser, @Query() q: ReportingExportQueryDto) {
    return this.excel(user, q);
  }

  @Get('context/csv')
  @AnswersFile()
  @UseGuards(ExportGetOnlyGuard)
  contextCsv(@CurrentUser() user: RequestUser, @Query() q: ReportingExportQueryDto) {
    return this.csv(user, q);
  }

  /** Completeness/status meta for the preview badge + data warning. */
  @Get('meta')
  meta(@CurrentUser() user: RequestUser, @Query() q: ReportMetaQueryDto) {
    return this.service.meta(user, q.year, q.subsidiaryId);
  }

  /** Audit-ready branded PDF (FR §5.1). Streams as a download. */
  @Get('pdf')
  @AnswersFile()
  @UseGuards(ExportGetOnlyGuard)
  async pdf(
    @CurrentUser() user: RequestUser,
    @Query() q: ReportQueryDto,
  ) {
    const buffer = await this.service.generatePdf(user, q);
    return fileAnswer(buffer, 'application/pdf', filename(q, 'pdf'));
  }

  /** Multi-sheet Excel export: Summary / Raw Activity Data / Factors Used (FR §5.2). */
  @Get('excel')
  @AnswersFile()
  @UseGuards(ExportGetOnlyGuard)
  async excel(
    @CurrentUser() user: RequestUser,
    @Query() q: ReportQueryDto,
  ) {
    const buffer = await this.service.generateExcel(user, q);
    return fileAnswer(buffer, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename(q, 'xlsx'));
  }

  /** CSV export of the committed records ledger (FR §5.2). */
  @Get('csv')
  @AnswersFile()
  @UseGuards(ExportGetOnlyGuard)
  async csv(
    @CurrentUser() user: RequestUser,
    @Query() q: ReportQueryDto,
  ) {
    const csv = await this.service.generateCsv(user, q);
    return fileAnswer(csv, 'text/csv; charset=utf-8', filename(q, 'csv'));
  }
}
