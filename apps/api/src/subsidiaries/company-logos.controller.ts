import { Controller, Delete, Get, HttpCode, Param, Put, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { SubsidiaryLogoUrlDTO } from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { LOGO_MULTIPART_LIMITS } from '../common/multipart-limits';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { RuntimeUploadWorkInterceptor } from '../common/runtime-request';
import { CompanyLogosService } from './company-logos.service';

/**
 * A company's logo (Phase 3, Bug Report v5 item 08): read by whoever may read
 * the company, set, replaced and removed by a masterkey. Multipart field
 * `file`; UTF-8 file names (multer's default is latin1).
 */
@Controller('subsidiaries/:id/logo')
export class CompanyLogosController {
  constructor(private readonly service: CompanyLogosService) {}

  @Get()
  read(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<SubsidiaryLogoUrlDTO> {
    return this.service.signedUrl(user, id);
  }

  @Put()
  @UseInterceptors(FileInterceptor('file', { limits: LOGO_MULTIPART_LIMITS, defParamCharset: 'utf8' }), RuntimeUploadWorkInterceptor)
  upload(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<SubsidiaryLogoUrlDTO> {
    return this.service.upload(user, id, file);
  }

  @Delete()
  @HttpCode(204)
  async remove(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<void> {
    await this.service.remove(user, id);
  }
}
