import { Controller, Delete, Get, GoneException, Param, Put } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { NetworkGasCompositionsService } from './network-gas-compositions.service';

@Controller('subsidiaries/:id/network-gas-compositions')
export class NetworkGasCompositionsController {
  constructor(private readonly service: NetworkGasCompositionsService) {}

  @Get()
  list(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string) {
    return this.service.list(user, id);
  }

  @Put(':year')
  put(): never {
    throw new GoneException('Company gas composition settings are retired.');
  }

  @Delete(':year')
  remove(): never {
    throw new GoneException('Company gas composition settings are retired.');
  }
}
