import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import type { CreateOrganisationResponse } from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { CreateOrganisationDto } from './dto/create-organisation.dto';
import { OrganisationCreationService } from './organisation-creation.service';

/** PR2 (item 23): independent organisations a masterkey opens. */
@Controller('organisations')
export class OrganisationsController {
  constructor(private readonly creation: OrganisationCreationService) {}

  /** 201 with the new organisation and its root company; the caller selects it next. */
  @Post()
  @HttpCode(201)
  create(@CurrentUser() user: RequestUser, @Body() dto: CreateOrganisationDto): Promise<CreateOrganisationResponse> {
    return this.creation.create(user, dto);
  }
}
