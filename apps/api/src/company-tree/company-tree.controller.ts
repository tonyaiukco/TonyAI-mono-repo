import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import type { CompanyTreeDTO } from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { CompanyTreeService } from './company-tree.service';
import { MoveTreeNodeDto, RetireTreeNodeDto } from './dto/company-tree.dto';

/** The selected organisation's company tree (PR2, items 23 and 26). */
@Controller('company-tree')
export class CompanyTreeController {
  constructor(private readonly tree: CompanyTreeService) {}

  @Get()
  read(@CurrentUser() user: RequestUser): Promise<CompanyTreeDTO> {
    return this.tree.read(user);
  }

  /** A masterkey's move of a record-free company or location; answers the tree. */
  @Post('move')
  @HttpCode(200)
  move(@CurrentUser() user: RequestUser, @Body() dto: MoveTreeNodeDto): Promise<CompanyTreeDTO> {
    return this.tree.move(user, dto);
  }

  /** A masterkey retires a company or a location from future entry; answers the tree. */
  @Post('retire')
  @HttpCode(200)
  retire(@CurrentUser() user: RequestUser, @Body() dto: RetireTreeNodeDto): Promise<CompanyTreeDTO> {
    return this.tree.retire(user, dto);
  }
}
