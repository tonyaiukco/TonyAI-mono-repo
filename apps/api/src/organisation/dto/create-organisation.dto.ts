import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import { GEOGRAPHY_CODES, SUBSIDIARY_TEXT_MAX_LENGTH, type CreateOrganisationRequest } from '@tonyai/shared-types';

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

/** POST /api/v1/organisations (PR2). */
export class CreateOrganisationDto implements CreateOrganisationRequest {
  @Transform(trimmed)
  @IsString()
  @Length(2, SUBSIDIARY_TEXT_MAX_LENGTH)
  legalName!: string;

  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  tradingName?: string | null;

  @Transform(upper)
  @Matches(/^[A-Z]{2}$/)
  country!: string;

  @Transform(upper)
  @IsIn(GEOGRAPHY_CODES)
  geographyCode!: string;

  @IsOptional()
  @IsUUID()
  requestId?: string;
}
