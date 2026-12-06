import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type {
  BulkColumnsDTO,
  BulkMappingDTO,
  BulkOpenUploadsPage,
  BulkPackagesResultDTO,
  BulkPreviewDTO,
  BulkRecentUploadsDTO,
  BulkReleaseResultDTO,
  BulkSendResultDTO,
  BulkUploadDTO,
  BulkValuesDTO,
  EvidenceUrlDTO,
} from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { BULK_FILE_MULTIPART_LIMITS } from '../common/multipart-limits';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { RuntimeUploadWorkInterceptor } from '../common/runtime-request';
import { BulkMappingsService } from './bulk-mappings.service';
import { BulkUploadsService } from './bulk-uploads.service';
import { BulkPackageFormationService } from './package-formation.service';
import { listOpenUploads, listRecentUploads } from './recent-uploads';
import { errorBody } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import {
  BulkChoicesDto,
  BulkSendDto,
  BulkMappingsQueryDto,
  BulkRecentUploadsQueryDto,
  BulkReleaseDto,
  BulkValuesRequestDto,
  CreateBulkUploadFieldsDto,
  UpdateBulkMappingDto,
  UpdateBulkUploadDto,
} from './dto/bulk-upload.dto';

/**
 * The generic bulk upload (phase3 design D9; tasks 9.2–9.4). The file is
 * posted once (`POST /bulk-uploads`, the import group's quota and permit,
 * under the bulk file's body cap) and kept as a draft; every later step names
 * the draft by id, so navigating between steps sends no file and spends no
 * import quota. Columns, values and preview store nothing.
 */
@Controller('bulk-uploads')
export class BulkUploadsController {
  constructor(
    private readonly uploads: BulkUploadsService,
    private readonly packages: BulkPackageFormationService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * "Son yüklemeler": the caller's uploads of a category (every upload for
   * `import_batch.read_all`), newest first, with the first page of its open
   * uploads (`BulkRecentUploadsDTO`); with `open=true`, its open uploads a
   * page at a time (`BulkOpenUploadsPage`; owner review 2, P2).
   */
  @Get(':id/summary')
  summary(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string) {
    return this.uploads.summary(user, id);
  }

  @Get()
  async recent(
    @CurrentUser() user: RequestUser,
    @Query() query: BulkRecentUploadsQueryDto,
  ): Promise<BulkRecentUploadsDTO | BulkOpenUploadsPage> {
    if (query.open === 'true') {
      return listOpenUploads(this.prisma, user, query.category, { limit: query.limit, cursor: query.cursor });
    }
    if (query.limit !== undefined || query.cursor !== undefined) {
      throw new BadRequestException(errorBody('validation_failed', ['cursor and limit page the open uploads: add open=true']));
    }
    return listRecentUploads(this.prisma, user, query.category);
  }

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: BULK_FILE_MULTIPART_LIMITS, defParamCharset: 'utf8' }), RuntimeUploadWorkInterceptor)
  create(
    @CurrentUser() user: RequestUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() fields: CreateBulkUploadFieldsDto,
  ): Promise<BulkUploadDTO> {
    return this.uploads.create(user, file, fields);
  }

  @Get(':id')
  get(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<BulkUploadDTO> {
    return this.uploads.get(user, id);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() body: UpdateBulkUploadDto,
  ): Promise<BulkUploadDTO> {
    return this.uploads.update(user, id, body);
  }

  @Delete(':id')
  discard(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<BulkUploadDTO> {
    return this.uploads.discard(user, id);
  }

  @Get(':id/file')
  file(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<EvidenceUrlDTO> {
    return this.uploads.fileUrl(user, id);
  }

  @Get(':id/columns')
  columns(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<BulkColumnsDTO> {
    return this.uploads.columns(user, id);
  }

  @Post(':id/values')
  @HttpCode(200)
  values(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() body: BulkValuesRequestDto,
  ): Promise<BulkValuesDTO> {
    return this.uploads.values(user, id, body);
  }

  @Post(':id/preview')
  @HttpCode(200)
  preview(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() body: BulkChoicesDto,
  ): Promise<BulkPreviewDTO> {
    return this.uploads.preview(user, id, body);
  }

  @Post(':id/send')
  @HttpCode(200)
  send(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() body: BulkSendDto,
  ): Promise<BulkSendResultDTO> {
    return this.uploads.send(user, id, body);
  }

  /**
   * Forms the packages of a sent upload's staged rows (task 9.6): the send's
   * own second step, and how an interrupted send is resumed. Idempotent — a
   * package is formed once per upload and entity — so calling it again after
   * a dropped connection or a deadline forms only what remains.
   */
  @Post(':id/packages')
  @HttpCode(200)
  formPackages(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<BulkPackagesResultDTO> {
    return this.packages.formPackages(user, id);
  }

  /**
   * The uploader gives up an entity's staged rows that formation keeps
   * refusing (owner decision 2026-12-01): they become skipped
   * (`skipped_by_user`) and the upload can complete.
   */
  @Post(':id/release')
  @HttpCode(200)
  release(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() body: BulkReleaseDto,
  ): Promise<BulkReleaseResultDTO> {
    return this.packages.releaseStaged(user, id, { subsidiaryId: body.subsidiaryId, locationId: body.locationId ?? null });
  }
}

/**
 * The saved mappings screen (phase3 design D9, D10; task 9.5): the
 * organisation's saved column and value choices, read, corrected and deleted
 * by a masterkey (`bulk_mapping.manage`) or under the central reporter
 * membership (`manageScope`). Every correction and deletion is audited.
 */
@Controller('bulk-mappings')
export class BulkMappingsController {
  constructor(private readonly mappings: BulkMappingsService) {}

  @Get()
  list(@CurrentUser() user: RequestUser, @Query() query: BulkMappingsQueryDto): Promise<BulkMappingDTO[]> {
    return this.mappings.list(user, query.category);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() body: UpdateBulkMappingDto,
  ): Promise<BulkMappingDTO> {
    return this.mappings.update(user, id, body);
  }

  @Delete(':id')
  remove(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<{ id: string }> {
    return this.mappings.remove(user, id);
  }
}

