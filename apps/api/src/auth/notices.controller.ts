import { Body, Controller, Get, Post, HttpCode } from '@nestjs/common';
import { Equals, IsIn, IsString, Length } from 'class-validator';
import { SUPPORTED_LOCALES, type AcceptNoticeRequest, type Locale } from '@tonyai/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from './current-user.decorator';
import type { RequestUser } from './auth.types';
import { AllowUnselected, NoticeBootstrap } from './public.decorator';
import { currentNotices, recordNotice } from './reviewed-notices';

export class AcceptNoticeDto implements AcceptNoticeRequest {
  @IsIn(['kvkk_disclosure', 'kvkk_explicit_consent']) kind!: AcceptNoticeRequest['kind'];
  @IsString() @Length(1, 80) version!: string;
  @IsIn(SUPPORTED_LOCALES) language!: Locale;
  @Equals(true) accepted!: true;
}

@Controller('me/notices')
@AllowUnselected()
@NoticeBootstrap()
export class NoticesController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Get()
  current(@CurrentUser() user: RequestUser) {
    return currentNotices(this.prisma, user.id);
  }

  @Post()
  @HttpCode(200)
  accept(@CurrentUser() user: RequestUser, @Body() body: AcceptNoticeDto) {
    return this.prisma.$transaction(tx => recordNotice(tx, this.audit, user, body));
  }
}
