import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  ValidateNested,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  IsNumber,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  GEOGRAPHY_CODES,
  MAX_LOCATIONS_PER_CREATE,
  WRITABLE_SUBSIDIARY_STATUSES,
  type WritableSubsidiaryStatus,
  SUBSIDIARY_TEXT_MAX_LENGTH,
  TRACKING_GRANULARITIES,
  type SubsidiaryStatus,
  type TrackingGranularity,
  CONTROL_KINDS,
  NACE_CODE_MAX_LENGTH,
  NACE_CODE_PATTERN,
  NODE_TYPES,
  type ControlKind,
  type NodeType,
} from '@tonyai/shared-types';
import { blankToNull } from '../../common/blank-to-null';
import { ID_SHAPE_MESSAGE, lowercaseUuid, UUID_SHAPE } from '../../common/parse-uuid-param.pipe';
// Owned by the locations module — it is a location shape, and the module edge
// already runs subsidiaries → locations.
import { CreateSubsidiaryLocationDto } from '../../locations/dto/create-location.dto';


export class CreateSubsidiaryDto {
  // All six free-text descriptors are bounded, not just the names: one class
  // of field, every one unbounded `text` in Postgres, every one reaching a
  // PDF, an Excel sheet and a CSV cell verbatim. #81 decided what such a cell
  // may start with; this decides how long it may be.
  @IsString()
  @MinLength(2)
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  legalName!: string;

  /** The short name: required of every node but a sector group (Phase 3,
   *  Bug Report v5 items 06 and 08). */
  @ValidateIf((o: CreateSubsidiaryDto) => o.nodeType !== 'sector_group' || o.tradingName !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  tradingName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  location?: string;

  /** Required for every node but a sector group, which takes its parent's
   *  geography whatever is sent (D10; owner review of WP7, P2). */
  @ValidateIf((o: CreateSubsidiaryDto) => o.nodeType !== 'sector_group' || o.geographyCode !== undefined)
  @IsString()
  @IsIn(GEOGRAPHY_CODES as readonly string[])
  geographyCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  businessArea?: string;

  /** Required of a company and a child company (Phase 3, item 08: the form's
   *  sector); optional for the root, a sub-holding and a sector group. */
  @ValidateIf((o: CreateSubsidiaryDto) => o.nodeType === undefined || o.nodeType === 'company' || o.nodeType === 'child_company' || o.sector !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  sector?: string;

  @IsOptional()
  @IsString()
  @MaxLength(SUBSIDIARY_TEXT_MAX_LENGTH)
  designatedPerson?: string;

  /**
   * Bounded and format-checked, unlike the free-text fields above. These are
   * the only columns on this entity a human is expected to act on — someone
   * reads the address off the panel and sends an email — so a value that only
   * looks like an address is worse than an empty one. `MaxLength` because both
   * are unbounded `text` in Postgres and both are rendered verbatim.
   *
   * Phone stays a string, deliberately: there is no international format this
   * product can assume, and normalising would mangle extensions.
   *
   * `| null` is not decoration — `@IsOptional()` skips validation for null, and
   * the service's `!== undefined` check turns an explicit null into a cleared
   * column. Without it in the type, the DTO would claim the endpoint refuses
   * the only way a contact can ever be REMOVED once set. (The older optional
   * fields on this DTO still carry that mismatch against
   * `CreateSubsidiaryInput`, which does say `| null`; not widened here because
   * it is unrelated to this change.)
   */
  @IsOptional()
  @Transform(blankToNull)
  @IsEmail()
  @MaxLength(320)
  contactEmail?: string | null;

  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  contactPhone?: string | null;

  /** `active` (the default) or `inactive`; `pending` is refused (Phase 3, item 08). */
  @IsOptional()
  @IsIn(WRITABLE_SUBSIDIARY_STATUSES as readonly string[])
  reportingStatus?: WritableSubsidiaryStatus;

  /** Only the three GHG Protocol scopes exist. Unbounded integers were accepted
   *  and stored (`[99]` returned 200), which the Edit dialog now makes a
   *  first-class UI path rather than an API-only curiosity. */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @IsIn([1, 2, 3], { each: true })
  includedScopes?: number[];

  /**
   * Locations to create alongside the subsidiary, in one transaction (round-1
   * UAT SUB-3).
   *
   * Optional at this layer on purpose. The create FORM requires at least one —
   * a subsidiary's locations are its operational borders, and WP17's
   * completeness denominator is that count — but making it mandatory here would
   * be a breaking contract change for every existing caller, and a holding
   * entity with no distinct site is a real thing.
   *
   * `@ValidateNested` + `@Type` are load-bearing: without them the global
   * `whitelist` pipe strips these into bare objects and the per-location rules
   * never run.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LOCATIONS_PER_CREATE)
  @ValidateNested({ each: true })
  @Type(() => CreateSubsidiaryLocationDto)
  locations?: CreateSubsidiaryLocationDto[];

  /**
   * How completeness is measured (WP17). `location` requires at least one
   * location in `locations[]` above — validated in the service, where both
   * write paths can state the same invariant.
   */
  @IsOptional()
  @IsIn(TRACKING_GRANULARITIES as readonly string[])
  trackingGranularity?: TrackingGranularity;

  // ---- The group tree (inc26-group-tree) ----------------------------------

  /**
   * The parent node. Omitted: the node is stored as a `company` under the organisation's root, or as the root when there is none (RD14). A parent the caller cannot read
   * answers `subsidiary_not_found`, exactly as an unknown company.
   */
  // The shape, not RFC 4122's version bits: the seed's fixed ids are not
  // version-conformant (`ParseUuidParamPipe` says why).
  @IsOptional()
  @Transform(lowercaseUuid)
  @IsString()
  @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE })
  parentId?: string | null;

  /** Defaults to `company` (the root: `holding`); placement follows `allowedChildTypes`. */
  @IsOptional()
  @IsIn(NODE_TYPES as readonly string[])
  nodeType?: NodeType;

  /** `controlled` only: no company is made an associate through the product
   *  (Phase 3, item 08). A share percent is no longer accepted: the property
   *  is absent, so the global pipe (`forbidNonWhitelisted`) refuses it. */
  @IsOptional()
  @IsIn(['controlled'])
  control?: 'controlled';

  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(NACE_CODE_MAX_LENGTH)
  @Matches(NACE_CODE_PATTERN)
  naceCode?: string | null;
}
