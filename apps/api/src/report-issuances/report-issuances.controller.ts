import { Body, Controller, Get, Param, Post, Query, UseGuards, type StreamableFile } from '@nestjs/common';
import type { ReportIssuance, ReportIssuanceList, ReportIssuancePreview } from '@tonyai/shared-types';
import { AnswersFile, fileAnswer } from '../common/file-answer';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { IssueReportDto, ListReportIssuancesQueryDto } from './dto/issue-report.dto';
import { IssuanceReaderGuard, IssuerGuard } from './issuance-role.guard';
import { ReportIssuancesService } from './report-issuances.service';

/** LP3-04 PR D: issue a retained dataset as a PDF, list a year's issuances, read one, download its PDF. */
@Controller('report-issuances')
export class ReportIssuancesController {
  constructor(private readonly service: ReportIssuancesService) {}

  @Post()
  @UseGuards(IssuerGuard)
  issue(@CurrentUser() user: RequestUser, @Body() dto: IssueReportDto): Promise<ReportIssuance> {
    return this.service.issue(user, dto);
  }

  @Get()
  @UseGuards(IssuanceReaderGuard)
  list(@CurrentUser() user: RequestUser, @Query() query: ListReportIssuancesQueryDto): Promise<ReportIssuanceList> {
    return this.service.list(user, query.year, query.status);
  }

  @Get(':id')
  @UseGuards(IssuanceReaderGuard)
  get(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<ReportIssuance> {
    return this.service.get(user, id);
  }

  /** The retained bytes, verified — never rendered again. */
  @Get(':id/pdf')
  @AnswersFile()
  @UseGuards(IssuanceReaderGuard)
  async pdf(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
  ): Promise<StreamableFile> {
    const { bytes, filename } = await this.service.pdfOf(user, id);
    return fileAnswer(bytes, 'application/pdf', filename);
  }

  /** The issuance's retained dataset as a workbook (K5) — written on request, the PDF's figures exactly. */
  @Get(':id/xlsx')
  @AnswersFile()
  @UseGuards(IssuanceReaderGuard)
  async xlsx(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
  ): Promise<StreamableFile> {
    const { body, filename } = await this.service.tablesOf(user, id, 'xlsx');
    return fileAnswer(body, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename);
  }

  /** The issuance's retained dataset as CSV (K5): identity on every row, English machine headers. */
  @Get(':id/csv')
  @AnswersFile()
  @UseGuards(IssuanceReaderGuard)
  async csv(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
  ): Promise<StreamableFile> {
    const { body, filename } = await this.service.tablesOf(user, id, 'csv');
    return fileAnswer(body, 'text/csv; charset=utf-8', filename);
  }
}

/**
 * `GET /report-datasets/:id/issuance-preview` (K7): what issuing a retained
 * dataset would derive, nothing written. Declared here, beside the gate it
 * runs, under the datasets' path.
 */
@Controller('report-datasets')
export class IssuancePreviewController {
  constructor(private readonly service: ReportIssuancesService) {}

  @Get(':id/issuance-preview')
  @UseGuards(IssuerGuard)
  preview(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<ReportIssuancePreview> {
    return this.service.preview(user, id);
  }
}
