import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { CurrentUser } from '../auth/current-user.decorator';
import { StaffOnly } from '../auth/public.decorator';
import type { RequestUser } from '../auth/auth.types';
import { CanonicalIdPipe } from '../users/canonical-id.pipe';
import { StaffOrganisationsService } from './staff-organisations.service';

class ArchiveRequest {
  @IsBoolean()
  archived!: boolean;
}

@StaffOnly()
@Controller('staff/organisations')
export class StaffOrganisationsController {
  constructor(private readonly service: StaffOrganisationsService) {}

  @Get()
  list(@CurrentUser() actor: RequestUser) {
    return this.service.list(actor.id);
  }

  @Get(':id/deletion-preview')
  preview(@CurrentUser() actor: RequestUser, @Param('id', CanonicalIdPipe) id: string) {
    return this.service.preview(actor.id, id);
  }

  @Delete(':id')
  remove(@CurrentUser() actor: RequestUser, @Param('id', CanonicalIdPipe) id: string) {
    return this.service.remove(actor.id, id);
  }

  @Put(':id/archive')
  archive(@CurrentUser() actor: RequestUser, @Param('id', CanonicalIdPipe) id: string, @Body() body: ArchiveRequest) {
    return this.service.archive(actor.id, id, body.archived);
  }

  @Post(':id/first-customer-invitation/resend')
  @HttpCode(200)
  resend(@CurrentUser() actor: RequestUser, @Param('id', CanonicalIdPipe) id: string) {
    return this.service.resend(actor.id, id);
  }
}
