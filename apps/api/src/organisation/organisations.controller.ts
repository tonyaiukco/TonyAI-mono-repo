import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import type { CreateOrganisationResponse } from '@tonyai/shared-types';
import { StaffOnly } from '../auth/public.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { CreateOrganisationDto } from './dto/create-organisation.dto';
import { OrganisationCreationService } from './organisation-creation.service';

/** Independent organisations opened by TonyAI personnel. */
@StaffOnly()
@Controller('organisations')
export class OrganisationsController {
  constructor(private readonly creation: OrganisationCreationService) {}

  /** 201 with the new organisation and its root company; customer access begins on invitation acceptance. */
  @Post()
  @HttpCode(201)
  create(@CurrentUser() user: RequestUser, @Body() dto: CreateOrganisationDto): Promise<CreateOrganisationResponse> {
    return this.creation.create(user, dto);
  }
}
