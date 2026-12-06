import { Length } from 'class-validator';
import { AcceptNoticeDto } from '../../auth/notices.controller';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  Equals,
  IsArray,
  IsInt,
  IsObject,
  Min,
  Max,
  ValidateIf,
  IsEmail,
  IsIn,
  IsBoolean,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';
import {
  CATEGORIES,
  COMPANY_ROLES,
  REPORTING_YEAR_MIN,
  REPORTING_YEAR_MAX,
  REGISTRATION_COMPANY_NAME_MIN, REGISTRATION_FIELD_MAX,
  SUPPORTED_LOCALES,
  type InviteUserRequest,
  type ListUsersParams,
  type Locale,
  type PasswordResetRequest,
  type RegistrationRequest,
  type ReplaceUserAccessRequest,
  type Category,
  type CentralReporterGrantInput,
  type CompanyRole,
  type ExpectedUserAccessRow,
  type UpdateUserRoleRequest,
  type UserAccessGrantDTO,
  type UserRole,
  USER_ROLES,
  type AcceptInvitationRequest,
  type RestoreAccessRequest,
  type InvitationOpenRequest,
} from '@tonyai/shared-types';
import { CursorPageQueryDto } from '../../common/cursor-page-query.dto';
import { canonicalUuid, UUID_SHAPE } from '../../common/parse-uuid-param.pipe';


/** The canonical `user_role` (CLAUDE.md) — Prisma's enum holds the same four;
 *  one list, in shared-types (LP4-04 slice 2 PR C). */
export { USER_ROLES };

/** RFC 5321's longest deliverable address. */
const MAX_EMAIL_LENGTH = 254;
/** A subsidiary set no organisation reaches in the pilot; bounds the request. */
const MAX_GRANTS = 500;

/** One company grant: the company and, for a standard user, its ticked
 *  categories (each one of `CATEGORIES`; the service sorts and dedupes, and
 *  refuses categories for any other role). */
export class AccessGrantDto implements UserAccessGrantDTO {
  @Transform(({ value }: { value: unknown }) => canonicalUuid(value) ?? value)
  // The 8-4-4-4-12 shape, not `@IsUUID`: the seed's fixed ids are not RFC 4122
  // conformant (see `ParseUuidParamPipe`).
  @Matches(UUID_SHAPE, { message: 'subsidiaryId must be an id' })
  subsidiaryId!: string;

  @IsArray()
  @ArrayMaxSize(CATEGORIES.length)
  @IsIn(CATEGORIES, { each: true })
  categories!: Category[];

  /** The role held in this company (phase3 design D1). */
  @IsOptional()
  @IsIn(COMPANY_ROLES)
  role?: CompanyRole;
}

/** POST /api/v1/users/invitations */
export class InviteUserDto implements InviteUserRequest {
  @IsEmail()
  @MaxLength(MAX_EMAIL_LENGTH)
  email!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  // The database counts code points (invitation_issuances_invited_name_check);
  // MaxLength does not count every one (surrogate pairs, variation selectors).
  @Matches(/^[\s\S]{1,200}$/u, { message: 'fullName must be at most 200 characters' })
  @Matches(/\S/, { message: 'fullName must not be blank' })
  fullName!: string;

  @IsIn(USER_ROLES)
  role!: UserRole;

  @IsIn(SUPPORTED_LOCALES)
  language!: Locale;

  /** super_admin (companies) or standard_user (one company, categories). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_GRANTS)
  @ValidateNested({ each: true })
  @Type(() => AccessGrantDto)
  access?: AccessGrantDto[];

  /** A masterkey's confirmed replacement of another role (phase3 design D5). */
  @IsOptional()
  @IsBoolean()
  replaceRole?: boolean;
}

/** PATCH /api/v1/users/:id/role */
export class UpdateUserRoleDto implements UpdateUserRoleRequest {
  @IsIn(USER_ROLES)
  role!: UserRole;
}

/** One row of `expectedAccess`: the company, the role held there and its categories. */
export class ExpectedAccessRowDto implements ExpectedUserAccessRow {
  @Transform(({ value }: { value: unknown }) => canonicalUuid(value) ?? value)
  @Matches(UUID_SHAPE, { message: 'subsidiaryId must be an id' })
  subsidiaryId!: string;

  @IsIn(COMPANY_ROLES)
  role!: CompanyRole;

  @IsArray()
  @ArrayMaxSize(CATEGORIES.length)
  @IsIn(CATEGORIES, { each: true })
  categories!: Category[];
}

/** PUT /api/v1/users/:id/access — the complete set within the actor's scope. */
export class ReplaceUserAccessDto implements ReplaceUserAccessRequest {
  @IsArray()
  @ArrayMaxSize(MAX_GRANTS)
  @ValidateNested({ each: true })
  @Type(() => AccessGrantDto)
  access!: AccessGrantDto[];

  /** The assigned company rows the edit was based on (PR2 review, P1). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_GRANTS)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ExpectedAccessRowDto)
  expectedAccess?: ExpectedAccessRowDto[];
}

/** A grant that names companies names at least one category (§4.1). */
@ValidatorConstraint({ name: 'grantNamesCategories' })
class GrantNamesCategories implements ValidatorConstraintInterface {
  validate(categories: unknown, args: ValidationArguments): boolean {
    const ids = (args.object as { subsidiaryIds?: unknown }).subsidiaryIds;
    return !(Array.isArray(ids) && ids.length > 0) || (Array.isArray(categories) && categories.length > 0);
  }

  defaultMessage(): string {
    return 'a central reporter grant that names companies names at least one category';
  }
}

class ReporterSelectionRowDto {
  @Transform(({ value }: { value: unknown }) => canonicalUuid(value) ?? value)
  @Matches(UUID_SHAPE)
  subsidiaryId!: string;

  @IsArray()
  @ArrayMaxSize(CATEGORIES.length)
  @IsIn(CATEGORIES, { each: true })
  categories!: Category[];
}

class ReporterGrantPreviewDto {
  @IsInt()
  @Min(REPORTING_YEAR_MIN)
  @Max(REPORTING_YEAR_MAX)
  reportingYear!: number;

  @IsArray()
  @ArrayMaxSize(MAX_GRANTS)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ReporterSelectionRowDto)
  eligibleRows!: ReporterSelectionRowDto[];

  @IsArray()
  @ArrayMaxSize(MAX_GRANTS)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ReporterSelectionRowDto)
  selectedRows!: ReporterSelectionRowDto[];
}

/**
 * PUT /api/v1/users/:id/central-reporter-grant — the whole grant
 * (inc26-central-reporter-onboarding D6; phase3 design D8): the role it names,
 * the companies and the one category list. No company withdraws it; companies
 * with no category are invalid input.
 */
export class CentralReporterGrantDto implements CentralReporterGrantInput {
  @ValidateIf((_object, value) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => ReporterGrantPreviewDto)
  preview?: ReporterGrantPreviewDto;

  @IsIn(COMPANY_ROLES)
  role!: CompanyRole;

  @IsArray()
  @ArrayMaxSize(MAX_GRANTS)
  @Transform(({ value }: { value: unknown }) => (Array.isArray(value) ? value.map((v) => canonicalUuid(v) ?? v) : value))
  @Matches(UUID_SHAPE, { each: true, message: 'each subsidiaryId must be an id' })
  subsidiaryIds!: string[];

  @IsArray()
  @ArrayMaxSize(CATEGORIES.length)
  @IsIn(CATEGORIES, { each: true })
  @Validate(GrantNamesCategories)
  categories!: Category[];
}

/** GET /api/v1/users — `CursorPage` bounds (LP4-05's contract). */
export class ListUsersQueryDto extends CursorPageQueryDto implements ListUsersParams {}

/** POST /api/v1/auth/password-reset — public. */
export class PasswordResetDto implements PasswordResetRequest {
  @IsEmail()
  @MaxLength(MAX_EMAIL_LENGTH)
  email!: string;
}

/**
 * The address shape Supabase Auth (GoTrue) accepts — the HTML5 one: an
 * unquoted ASCII local part and dot-separated ASCII labels. Measured against
 * the local stack's Auth on 2026-11-12 with eighteen edge forms (quoted,
 * commented, address-literal, spaced, doubled and leading dots, every allowed
 * symbol): Auth's answer matched this expression on each.
 */
export const AUTH_EMAIL_SHAPE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

/** A typed value with the space around it removed; anything else is left for the validators. */
const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** POST /api/v1/auth/registration — public, behind the registration code. */
export class RegistrationDto implements RegistrationRequest {
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(REGISTRATION_FIELD_MAX.firstName)
  firstName!: string;

  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(REGISTRATION_FIELD_MAX.lastName)
  lastName!: string;

  // Two characters at least: the default subsidiary carries the name, and a
  // subsidiary's legal name may be no shorter (UAT round 2, K1).
  @Transform(trimmed)
  @IsString()
  @MinLength(REGISTRATION_COMPANY_NAME_MIN)
  @MaxLength(REGISTRATION_FIELD_MAX.companyName)
  companyName!: string;

  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(REGISTRATION_FIELD_MAX.jobTitle)
  jobTitle!: string;

  // Only an address Supabase Auth accepts: it refuses any other after the
  // organisation would already exist, leaving an administrator no email can
  // ever reach (`ayşe@…` typed on a Turkish keyboard; a quoted local part).
  // `AUTH_EMAIL_SHAPE` is what Auth was measured to accept; `@IsEmail` adds
  // the length and top-level-domain rules, so the two together never admit
  // an address Auth refuses.
  @IsEmail({ allow_utf8_local_part: false })
  @Matches(AUTH_EMAIL_SHAPE, { message: 'email must be a plain address: letters, digits and . ! # $ % & \' * + / = ? ^ _ ` { | } ~ - before the @' })
  @MaxLength(REGISTRATION_FIELD_MAX.email)
  email!: string;

  // Only bounded here: a code of any wrong shape is a wrong code (403), told
  // apart from a right one in constant time by the service.
  @IsString()
  @MaxLength(64)
  registrationCode!: string;

  @Equals(true, { message: 'consent must be accepted' })
  consent!: true;

  // The one notice this API serves: a consent to any other text is refused.
  @IsString() @Length(1, 80)
  consentVersion!: string;

  @IsOptional() @IsArray() @ArrayMaxSize(2) @ValidateNested({ each: true }) @Type(() => AcceptNoticeDto)
  notices?: AcceptNoticeDto[];

  @IsIn(SUPPORTED_LOCALES)
  language!: Locale;
}

/** POST /api/v1/invitations/open — public (PR2). The link's secret, opaque. */
export class InvitationOpenDto implements InvitationOpenRequest {
  @IsString()
  @MaxLength(128)
  token!: string;
}

/** POST /api/v1/invitations/accept (PR2): the link's secret; absent for a legacy invitation. */
export class AcceptInvitationDto implements AcceptInvitationRequest {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  token?: string;
}

/** POST /api/v1/users/:id/access/restore (PR2, item 22). */
export class RestoreAccessDto implements RestoreAccessRequest {
  @IsString()
  @Matches(UUID_SHAPE, { message: 'removalId must be an id' })
  removalId!: string;

  @IsOptional()
  @IsIn(['assigned', 'central_reporter'])
  kind?: 'assigned' | 'central_reporter';

  @IsOptional()
  @IsIn(COMPANY_ROLES)
  role?: CompanyRole;

  /** An explicit empty list is kept as given: a standard user with no category ticked. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CATEGORIES.length)
  @IsIn(CATEGORIES, { each: true })
  categories?: Category[];
}
