import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  BULK_FILE_MAX_ROWS,
  BULK_NOT_FUEL,
  BULK_OUT_OF_SCOPE,
  BULK_PERIOD_KINDS,
  BULK_SKIP_ANSWER,
  MOBILE_COMBUSTION_BULK_FUELS,
  MOBILE_COMBUSTION_BULK_USAGES,
  type CursorPageParams,
} from '@tonyai/shared-types';
import { PageCursor, PageLimit } from '../../common/cursor-page-query.dto';
import { ID_SHAPE_MESSAGE, UUID_SHAPE, lowercaseUuid } from '../../common/parse-uuid-param.pipe';
import { BULK_KEY_MAX } from '../plan';

/**
 * The bulk upload's requests (phase3 design D9). The file step is multipart;
 * every later step names the stored draft by its id and carries the user's
 * choices, which are held on the screen until send — nothing is stored before.
 */

/** Excel's grid: 16,384 columns. */
const MAX_COLUMN = 16_384;
/**
 * The keys a question names: exactly the bound every key the values step
 * returns is cut to (`boundedBulkKey`), so each is accepted back;
 * `bulk_mappings.folded_key` holds as many.
 */
const KEY_MAX = BULK_KEY_MAX;
/**
 * Answers of one kind: a file holds at most `BULK_FILE_MAX_ROWS` rows, so at
 * most as many distinct values of a kind can be asked (owner review P2).
 */
const ANSWERS_MAX = BULK_FILE_MAX_ROWS;

/**
 * The multipart fields beside the file. Text here (multipart has no types);
 * the service reads the two numbers strictly.
 */
export class CreateBulkUploadFieldsDto {
  @IsString() @MinLength(1) @MaxLength(64) category!: string;
  @IsOptional() @IsString() @Matches(/^\d{1,4}$/) sheetIndex?: string;
  @IsOptional() @IsString() @Matches(/^\d{1,7}$/) headerRow?: string;
}

/** Another sheet or header row for a draft (the file step, again). */
export class UpdateBulkUploadDto {
  @IsOptional() @IsInt() @Min(0) @Max(1023) sheetIndex?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1_048_576) headerRow?: number;
}

/** The file column chosen for each field (1-based), or null/absent for none. */
export class BulkColumnChoiceDto {
  @IsOptional() @IsInt() @Min(1) @Max(MAX_COLUMN) entity?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_COLUMN) plate?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_COLUMN) fuel?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_COLUMN) quantity?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_COLUMN) period?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_COLUMN) recordNo?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_COLUMN) invoiceNo?: number | null;
}

export class BulkEntityRefDto {
  /** An entity's key: the location's id for a location, else the company's. */
  @Transform(lowercaseUuid) @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE }) entityKey!: string;
}

export class BulkFilePeriodDto {
  @IsIn(BULK_PERIOD_KINDS) kind!: (typeof BULK_PERIOD_KINDS)[number];
  @IsInt() @Min(2000) @Max(2100) year!: number;
  @IsOptional() @IsInt() @Min(1) @Max(12) month?: number;
}

/** One value for every row, for a field the file has no column for. */
export class BulkFileValuesDto {
  @IsOptional() @ValidateNested() @Type(() => BulkEntityRefDto) entity?: BulkEntityRefDto;
  /** A unit number (or plate) for a file with no plate column, such as a depot's name. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) plate?: string;
  @IsOptional() @IsIn(MOBILE_COMBUSTION_BULK_FUELS) fuel?: string;
  @IsOptional() @ValidateNested() @Type(() => BulkFilePeriodDto) period?: BulkFilePeriodDto;
}

export const ENTITY_ANSWERS = ['entity', BULK_OUT_OF_SCOPE, BULK_SKIP_ANSWER] as const;

export class BulkEntityAnswerDto {
  /** The value's key as the values step answered it (its folded name). */
  @IsString() @MinLength(1) @MaxLength(KEY_MAX) key!: string;
  @IsIn(ENTITY_ANSWERS) answer!: (typeof ENTITY_ANSWERS)[number];
  /** For `entity`: the entity's key. */
  @IsOptional() @Transform(lowercaseUuid) @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE }) entityKey?: string;
}

export const FUEL_ANSWERS = [...MOBILE_COMBUSTION_BULK_FUELS, BULK_NOT_FUEL, BULK_SKIP_ANSWER] as const;

export class BulkFuelAnswerDto {
  @IsString() @MinLength(1) @MaxLength(KEY_MAX) key!: string;
  @IsIn(FUEL_ANSWERS) answer!: string;
}

export class BulkUsageAnswerDto {
  /** The plate or unit number, normalised as the values step returned it. */
  @IsString() @MinLength(1) @MaxLength(KEY_MAX) key!: string;
  @IsIn(MOBILE_COMBUSTION_BULK_USAGES) usage!: string;
}

export class BulkAnswersDto {
  @IsOptional() @IsArray() @ArrayMaxSize(ANSWERS_MAX) @ValidateNested({ each: true }) @Type(() => BulkEntityAnswerDto)
  entities?: BulkEntityAnswerDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(ANSWERS_MAX) @ValidateNested({ each: true }) @Type(() => BulkFuelAnswerDto)
  fuels?: BulkFuelAnswerDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(ANSWERS_MAX) @ValidateNested({ each: true }) @Type(() => BulkUsageAnswerDto)
  usages?: BulkUsageAnswerDto[];
}

/** The values step's request: the column choice (and file values), nothing stored. */
export class BulkValuesRequestDto {
  @IsObject() @ValidateNested() @Type(() => BulkColumnChoiceDto) columns!: BulkColumnChoiceDto;
  @IsOptional() @ValidateNested() @Type(() => BulkFileValuesDto) fileValues?: BulkFileValuesDto;
  /** PR2 (item 29): the answers given so far, so the values step's verdict counts them. */
  @IsOptional() @ValidateNested() @Type(() => BulkAnswersDto) answers?: BulkAnswersDto;
}

/** The preview's and the send's request: every choice the screen holds. */
export class BulkChoicesDto extends BulkValuesRequestDto {}

/** The token returned with the preview that the uploader reviewed. */
export class BulkSendDto extends BulkChoicesDto {
  @IsOptional() @Matches(/^[0-9a-f]{64}$/) previewToken?: string;
}

/** A saved choice corrected on the saved mappings screen; which fields apply depends on its kind. */
export class UpdateBulkMappingDto {
  /** An entity answer: the entity (location id for a location, else company id). */
  @IsOptional() @Transform(lowercaseUuid) @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE }) entityKey?: string;
  /** An entity answer: out of scope instead of an entity. */
  @IsOptional() @IsBoolean() outOfScope?: boolean;
  /** A field value's answer, or a unit number's usage. */
  @IsOptional() @IsString() @MaxLength(64) value?: string;
  /** A column set's map. */
  @IsOptional() @ValidateNested() @Type(() => BulkColumnChoiceDto) columns?: BulkColumnChoiceDto;
}

export class BulkReleaseDto {
  // The repo's one id spelling (`UUID_SHAPE`), not `@IsUUID()`: seed and
  // imported ids need not carry an RFC version nibble.
  @Transform(lowercaseUuid) @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE }) subsidiaryId!: string;
  /** The entity's location, or null for the company itself. */
  @IsOptional() @Transform(lowercaseUuid) @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE }) locationId?: string | null;
}

/**
 * `GET /bulk-uploads?category=` — the recent list; with `open=true`, the
 * caller's open uploads a keyset page at a time (`cursor`, `limit`; owner
 * review 2, P2). `cursor` and `limit` without `open=true` are refused.
 */
export class BulkRecentUploadsQueryDto implements CursorPageParams {
  @IsString() @MinLength(1) @MaxLength(64) category!: string;
  @IsOptional() @IsIn(['true']) open?: 'true';
  @PageLimit() limit?: number;
  @PageCursor() cursor?: string;
}

export class BulkMappingsQueryDto {
  @IsOptional() @IsString() @MaxLength(64) category?: string;
}
