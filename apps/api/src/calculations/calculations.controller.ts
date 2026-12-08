import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import type {
  ActivityCalculationSnapshot,
  EmissionFactorDetailDTO,
  FactorCoverageDTO,
  ReleaseParametersDTO,
  SealedFactorReleaseDTO,
} from '@tonyai/shared-types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.types';
import { ResourceNotFoundError } from '../common/api-error';
import { recordActivityTypesFor, usesTrCalculationRules } from '@tonyai/shared-types';
import { ActivityTypeRequiredError } from './errors';
import { assertCategoryGranted } from '../activity-records/record-scope';
import { canonicalEquipmentParameters } from '../activity-records/dto/record-parameters.dto';
import { CalculationsService } from './calculations.service';
import { CalculationInputDto } from './dto/calculation-input.dto';
import { ListFactorsQueryDto } from './dto/list-factors-query.dto';
import { ReleaseParametersQueryDto } from './dto/release-parameters-query.dto';

// Auth is enforced globally by SupabaseAuthGuard (APP_GUARD). Every route is
// read-only (preview + reference-data listing), so no RBAC/audit is required.
@Controller()
export class CalculationsController {
  constructor(private readonly service: CalculationsService) {}

  @Post('calculations/preview')
  @HttpCode(HttpStatus.OK)
  // The preview mirrors what would be STORED, so it returns the same union the
  // record does: an invoice-tracked category with no factor previews as the
  // explicit "not calculated" shape rather than refusing the Data Entry form.
  // A named company is the caller's own or answered as unknown, so no preview
  // reads another company's gas composition (calc-engine-v2-1-conformance).
  // A standard user previews only a category ticked on its grant of that
  // company, as it saves (review of 3547cd7e): the company's gas composition
  // is the provenance of its own records, never of a category it cannot enter.
  preview(@CurrentUser() user: RequestUser, @Body() dto: CalculationInputDto): Promise<ActivityCalculationSnapshot> {
    // In the save's order (review of fbe36698): the company, then the
    // category, then what the record must name — so a company the caller
    // cannot reach is the plain 404 and an unticked category the 403, never
    // masked by the 422 below.
    let subsidiaryId: string | undefined;
    if (dto.subsidiaryId) {
      subsidiaryId = dto.subsidiaryId.toLowerCase();
      if (!user.accessibleSubsidiaryIds.includes(subsidiaryId)) {
        throw new ResourceNotFoundError('subsidiary_not_found');
      }
      assertCategoryGranted(user, subsidiaryId, dto.category);
    }
    // Specification v2.1 §2.3: a preview is of a record to be saved, and a new
    // Türkiye mobile record names its mode — 422, as the save answers, never
    // `no_factor`. Asked here, not in the engine: a pre-LP3-03 draft may still
    // be edited untyped in its own category (review of 75f16994).
    if (dto.category === 'Mobile Combustion' && !dto.activityType && usesTrCalculationRules(dto.geographyCode)) {
      const types = recordActivityTypesFor(dto.category).map((t) => t.value);
      throw new ActivityTypeRequiredError(`A ${dto.category} record must name its activity type. Accepted: ${types.join(', ')}.`);
    }
    const input = dto.parameters ? { ...dto, parameters: canonicalEquipmentParameters(dto.parameters) } : dto;
    if (subsidiaryId) {
      return this.service.compute({ ...input, subsidiaryId }, { organisationId: user.organisationId ?? null });
    }
    return this.service.compute(input);
  }

  @Get('factors')
  listFactors(@Query() query: ListFactorsQueryDto): Promise<EmissionFactorDetailDTO[]> {
    return this.service.listFactors(query);
  }

  // Reference data like the listing above: the values Data Entry shows beside
  // a TR record's inputs (8,250, a leak rate) before a preview can price one.
  @Get('factors/parameters')
  releaseParameters(@Query() query: ReleaseParametersQueryDto): Promise<ReleaseParametersDTO> {
    return this.service.releaseParameters(query);
  }

  // Reference data too: the geographies and years the library prices under
  // this API's placeholder policy — the Data Entry legend (BUG-R2-09).
  @Get('factors/coverage')
  coverage(): Promise<FactorCoverageDTO> {
    return this.service.coverage();
  }

  // Reference data: each sealed release with its database-set seal date, which
  // the screens show beside the release a figure names (UAT round 2, S2).
  @Get('factors/releases')
  listSealedReleases(): Promise<SealedFactorReleaseDTO[]> {
    return this.service.listSealedReleases();
  }
}
