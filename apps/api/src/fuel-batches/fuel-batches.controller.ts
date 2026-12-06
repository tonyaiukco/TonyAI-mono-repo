import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, StreamableFile } from '@nestjs/common';
import { EvidenceService } from '../evidence/evidence.service';
import type { BulkSubmitFuelBatchesResultDTO, EvidenceAssistantDTO, FuelBatchAuditTrailDTO, FuelBatchDetailDTO, FuelBatchDTO, FuelBatchMetadataDTO, FuelBatchRowDTO, FuelPackageRowsDTO } from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { ApproveActivityRecordDto, StartReviewActivityRecordDto } from '../activity-records/dto/approve-activity-record.dto';
import { RejectActivityRecordDto } from '../activity-records/dto/reject-activity-record.dto';
import { BulkSubmitFuelBatchesDto, FuelBatchFiltersDto, FuelBatchRowsQueryDto, FuelPackageRowsQueryDto, SubmitFuelBatchDto, UpdateFuelBatchDeclarationsDto, WithdrawFuelBatchDto } from './dto/fuel-batch.dto';
import { FuelBatchesService } from './fuel-batches.service';
import { EvidenceAssistantService } from '../evidence-assistant/evidence-assistant.service';
import { FuelBatchAuditTrailService } from './fuel-batch-audit-trail.service';

/** Fuel batches: the review unit (inc28-fuel-bulk D9, D10). */
@Controller('fuel-batches')
export class FuelBatchesController {
  constructor(
    private readonly batches: FuelBatchesService,
    private readonly evidence: EvidenceService,
    private readonly assistant: EvidenceAssistantService,
    private readonly trail: FuelBatchAuditTrailService,
  ) {}

  /**
   * The evidence assistant's comparison (inc29-evidence-assistant, D6, D7):
   * the batch's invoice beside its rows, per fuel. A read in the READ group;
   * scoped as the batch is (404 outside it), `{ enabled: false }` when off.
   */
  @Get(':id/evidence-assistant')
  evidenceAssistant(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<EvidenceAssistantDTO> {
    return this.assistant.forBatch(user, id);
  }

  /** A file taken off the batch: every record of it at once (D11). */
  @Delete(':id/evidence/:evidenceId')
  detachEvidence(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Param('evidenceId', ParseUuidParamPipe) evidenceId: string,
  ): Promise<{ fileDeleted: boolean }> {
    return this.evidence.detachFromFuelBatch(user, id, evidenceId);
  }

  @Get()
  list(@CurrentUser() user: RequestUser, @Query() filters: FuelBatchFiltersDto): Promise<FuelBatchDTO[]> {
    return this.batches.list(user, filters);
  }

  @Get('metadata')
  metadata(@CurrentUser() user: RequestUser, @Query() filters: FuelBatchFiltersDto): Promise<FuelBatchMetadataDTO> {
    return this.batches.metadata(user, filters);
  }

  @Post('bulk-submit')
  @HttpCode(200)
  bulkSubmit(@CurrentUser() user: RequestUser, @Body() body: BulkSubmitFuelBatchesDto): Promise<BulkSubmitFuelBatchesResultDTO> {
    return this.batches.bulkSubmit(user, body.batchIds);
  }

  @Get(':id')
  detail(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Query('compact') compact?: string): Promise<FuelBatchDetailDTO> {
    return this.batches.detail(user, id, compact === 'true');
  }

  /**
   * The batch's history (INC-2.6 §1.2): its audit rows as a timeline, oldest
   * first. Scoped as the batch is (404 outside it); a standard user reads only
   * a batch they formed (403).
   */
  @Get(':id/audit-trail')
  auditTrail(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<FuelBatchAuditTrailDTO> {
    return this.trail.read(user, id);
  }

  @Get(':id/summary')
  summary(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string) {
    return this.batches.summary(user, id);
  }

  @Get(':id/rows')
  rows(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Query() page: FuelBatchRowsQueryDto,
  ): Promise<{ rows: FuelBatchRowDTO[]; total: number }> {
    return this.batches.rows(user, id, page);
  }

  /** An upload's package's rows, filtered, with the total of every row the filter keeps (phase3 D9, D11). */
  @Get(':id/package-rows')
  packageRows(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Query() query: FuelPackageRowsQueryDto,
  ): Promise<FuelPackageRowsDTO> {
    return this.batches.packageRows(user, id, query);
  }

  @Get(':id/package-rows.xlsx')
  async exportRows(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Query() query: FuelPackageRowsQueryDto,
  ): Promise<StreamableFile> {
    return new StreamableFile(await this.batches.exportRows(user, id, query), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="package-${id}.xlsx"`,
    });
  }

  @Post(':id/submit')
  @HttpCode(200)
  submit(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: SubmitFuelBatchDto): Promise<FuelBatchDetailDTO> {
    return this.batches.submit(user, id, body.varianceReason);
  }

  @Post(':id/recall')
  @HttpCode(200)
  recall(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<FuelBatchDetailDTO> {
    return this.batches.recall(user, id);
  }

  @Post(':id/review')
  @HttpCode(200)
  review(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: StartReviewActivityRecordDto = {}, @Query('compact') compact?: string): Promise<FuelBatchDetailDTO> {
    return this.batches.startReview(user, id, body?.seenSubmittedAt, compact === 'true');
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: ApproveActivityRecordDto = {}): Promise<FuelBatchDetailDTO> {
    return this.batches.approve(user, id, body?.seenSubmittedAt);
  }

  @Post(':id/reject')
  @HttpCode(200)
  reject(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: RejectActivityRecordDto): Promise<FuelBatchDetailDTO> {
    return this.batches.reject(user, id, body.varianceReason, body.seenSubmittedAt);
  }

  @Patch(':id/declarations')
  declarations(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() body: UpdateFuelBatchDeclarationsDto,
  ): Promise<FuelBatchDetailDTO> {
    return this.batches.changeDeclarations(user, id, body);
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  withdraw(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string, @Body() body: WithdrawFuelBatchDto): Promise<FuelBatchDetailDTO> {
    return this.batches.withdraw(user, id, body.reason);
  }
}
