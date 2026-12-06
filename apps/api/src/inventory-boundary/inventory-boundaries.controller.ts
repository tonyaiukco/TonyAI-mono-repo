import { GoneException, Controller, Delete, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import type {
  InventoryBoundaryVersionDTO,
  InventoryBoundaryVersionSummary,
} from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { BoundaryWriterGuard, DeclarationWriterGuard } from './boundary-writer.guard';
import { ListInventoryBoundariesQueryDto } from './dto/inventory-boundary.dto';
import { InventoryBoundariesService } from './inventory-boundaries.service';

/** LP3-04's write path (E1): a year's boundary versions and one subsidiary's
 * declaration at a time. Roles and refusals are the service's; a write is also
 * refused before its body is validated (`boundary-writer.guard.ts`). */
@Controller('inventory-boundaries')
export class InventoryBoundariesController {
  constructor(private readonly service: InventoryBoundariesService) {}

  @Get()
  list(@CurrentUser() user: RequestUser, @Query() query: ListInventoryBoundariesQueryDto): Promise<InventoryBoundaryVersionSummary[]> {
    return this.service.list(user, query);
  }

  @Get(':id')
  get(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string): Promise<InventoryBoundaryVersionDTO> {
    return this.service.get(user, id);
  }

  @Post()
  @UseGuards(BoundaryWriterGuard)
  create(): never { return this.retired(); }

  @Put(':id/subsidiaries/:subsidiaryId')
  @UseGuards(DeclarationWriterGuard)
  putSubsidiary(): never { return this.retired(); }

  @Delete(':id/subsidiaries/:subsidiaryId')
  @UseGuards(DeclarationWriterGuard)
  deleteSubsidiary(): never { return this.retired(); }

  @Post(':id/confirm')
  @UseGuards(BoundaryWriterGuard)
  confirm(): never { return this.retired(); }

  @Delete(':id')
  @UseGuards(BoundaryWriterGuard)
  remove(): never { return this.retired(); }

  private retired(): never {
    throw new GoneException('Edit the current reporting-year declaration.');
  }
}
