import { Transform, Type } from 'class-transformer';
import { IsDefined, IsEmail, IsIn, IsObject, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, ValidateNested } from 'class-validator';
import { GEOGRAPHY_CODES, SUBSIDIARY_TEXT_MAX_LENGTH, SUPPORTED_LOCALES, type Locale, type CreateOrganisationRequest } from '@tonyai/shared-types';

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

class FirstCustomerDto {
  @Transform(trimmed)
  @IsString()
  @Matches(/^[\s\S]{1,200}$/u)
  @Matches(/\S/)
  fullName!: string;

  @Transform(trimmed)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsIn(SUPPORTED_LOCALES)
  language!: Locale;
}

/** POST /api/v1/organisations (PR2). */
export class CreateOrganisationDto implements CreateOrganisationRequest {
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => FirstCustomerDto)
  firstCustomer!: FirstCustomerDto;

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
