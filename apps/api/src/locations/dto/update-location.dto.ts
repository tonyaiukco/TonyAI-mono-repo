import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { blankToNull } from '../../common/blank-to-null';
import { GEOGRAPHY_CODES, OFFERED_LOCATION_TYPES, SUBSIDIARY_TEXT_MAX_LENGTH, type OfferedLocationType } from '@tonyai/shared-types';

/** Body of PATCH /api/v1/locations/:id — all optional; `subsidiaryId` is
 * immutable (a location cannot move between subsidiaries). */
export class UpdateLocationDto {
  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MinLength(1)
  name?: string;

  @IsOptional()
  @IsString()
  @IsIn(GEOGRAPHY_CODES as readonly string[])
  geographyCode?: string;

  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  address?: string | null;

  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  authorizedPerson?: string | null;

  /** One of the offered types (Phase 3, item 09); absent leaves it, so a
   *  stored facility without a type is saved without choosing one; `null`
   *  clears it. */
  @IsOptional()
  @IsIn(OFFERED_LOCATION_TYPES as readonly string[])
  locationType?: OfferedLocationType | null;

  /** Optional city (Phase 3, item 09); `null` or blank clears it. */
  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  city?: string | null;
}
