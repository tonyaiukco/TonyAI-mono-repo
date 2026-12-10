import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { LocationsService } from './locations.service';
import { CreateLocationDto } from './dto/create-location.dto';
import { UpdateLocationDto } from './dto/update-location.dto';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { errorBody } from '../common/api-error';

/** `includeRetired`: absent for entry (the default), `true` for history; any
 *  other value is refused rather than read as either. */
export function parseIncludeRetired(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value === 'true') return true;
  throw new BadRequestException(errorBody('validation_failed', ['includeRetired must be true when given']));
}

@Controller('locations')
export class LocationsController {
  constructor(private readonly service: LocationsService) {}

  @Get()
  list(
    @CurrentUser() user: RequestUser,
    @Query('subsidiaryId') subsidiaryId?: string,
    @Query('includeRetired') includeRetired?: string,
  ) {
    return this.service.list(user, subsidiaryId, { includeRetired: parseIncludeRetired(includeRetired) });
  }

  @Get(':id')
  get(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string) {
    return this.service.get(user, id);
  }

  @Post()
  create(@CurrentUser() user: RequestUser, @Body() dto: CreateLocationDto) {
    return this.service.create(user, dto);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Body() dto: UpdateLocationDto,
  ) {
    return this.service.update(user, id, dto);
  }

  @Get(':id/deletion-preview')
  preview(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string) {
    return this.service.deletionPreview(user, id);
  }

  @Delete(':id')
  remove(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string) {
    return this.service.remove(user, id);
  }
}
