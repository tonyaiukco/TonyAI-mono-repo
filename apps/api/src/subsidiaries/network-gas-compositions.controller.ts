import {
  BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Put, type PipeTransform,
} from '@nestjs/common';
import { REPORTING_YEAR_MAX, REPORTING_YEAR_MIN } from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { PutNetworkGasCompositionDto } from './dto/put-network-gas-composition.dto';
import { NetworkGasCompositionsService } from './network-gas-compositions.service';

/** A reporting year in the API's range (2000–2100), or a 400. */
class ReportingYearPipe implements PipeTransform<number, number> {
  transform(value: number): number {
    if (!Number.isInteger(value) || value < REPORTING_YEAR_MIN || value > REPORTING_YEAR_MAX) {
      throw new BadRequestException(`year must be a reporting year, ${REPORTING_YEAR_MIN}–${REPORTING_YEAR_MAX}`);
    }
    return value;
  }
}

/** A company's network gas composition per year (calc-engine-v2-1-conformance). */
@Controller('subsidiaries/:id/network-gas-compositions')
export class NetworkGasCompositionsController {
  constructor(private readonly service: NetworkGasCompositionsService) {}

  @Get()
  list(@CurrentUser() user: RequestUser, @Param('id', ParseUuidParamPipe) id: string) {
    return this.service.list(user, id);
  }

  @Put(':year')
  put(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Param('year', ParseIntPipe, ReportingYearPipe) year: number,
    @Body() dto: PutNetworkGasCompositionDto,
  ) {
    return this.service.put(user, id, year, dto);
  }

  @Delete(':year')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUuidParamPipe) id: string,
    @Param('year', ParseIntPipe, ReportingYearPipe) year: number,
  ) {
    return this.service.remove(user, id, year);
  }
}
