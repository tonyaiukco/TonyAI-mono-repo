import {
  IsIn,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateBy,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
  registerDecorator,
  ValidationOptions,
  validateSync,
} from 'class-validator';
import { Prisma } from '@tonyai/db';
import { plainToInstance, type ClassConstructor } from 'class-transformer';
import {
  ACTIVITY_VALUE_MAX,
  CV_BASES,
  EQUIPMENT_TYPES,
  EQUIPMENT_TYPES_WITH_ALTERNATIVE,
  GENERATION_TOPOLOGIES,
  LEAK_RATE_CHOICES,
  SELF_GENERATION_SOURCES,
  isReadingDate,
  recordParameterShape,
  acceptedEquipmentTypes,
  allowsAlternativeLeakRate,
  type RecordParameters,
  type CvBasis,
  type EquipmentType,
  type GenerationTopology,
  type LeakRateChoice,
  type SelfGenerationSource,
} from '@tonyai/shared-types';

/** The bounds of the shape CHECK, so a figure it refuses is a 400, never a 500. */
const CALORIFIC_MIN = 1e-300;
const CALORIFIC_MAX = 1e300;

/** A real date, `YYYY-MM-DD`: `2026-02-30` is refused here as the CHECK refuses it. */
function IsReadingDate() {
  return ValidateBy({
    name: 'isReadingDate',
    validator: {
      validate: isReadingDate,
      defaultMessage: (args) => `${args?.property} must be a calendar date, YYYY-MM-DD`,
    },
  });
}

/**
 * Natural Gas parameters (D3). A calorific value or a correction factor of
 * zero has no meaning, and the billed GCV divides (D5), so all three are
 * positive, from the CHECK's floor up. Whether the unit requires the correction factor is the engine's
 * refusal (D5), because only the engine sees the unit it prices.
 */
class NaturalGasParametersDto {
  @IsOptional()
  @IsNumber()
  @Min(CALORIFIC_MIN)
  @Max(CALORIFIC_MAX)
  ncvKcalPerSm3?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(CALORIFIC_MIN)
  @Max(CALORIFIC_MAX)
  billedGcvKcalPerSm3?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(CALORIFIC_MIN)
  @Max(CALORIFIC_MAX)
  volumeCorrectionFactor?: number | null;

  /**
   * An energy bill's calorific basis (ng-kwh-engine). `null` is an absent
   * basis, as for the fields above and in the shape CHECK; which unit takes
   * it, and which requires it, is the engine's rule.
   */
  @IsOptional()
  @IsIn(CV_BASES)
  cvBasis?: CvBasis | null;

  /** A meter index may be zero, never negative. That they belong to m³ alone is the engine's rule, as `cvBasis`'s unit is. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(CALORIFIC_MAX)
  meterIndexFirst?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(CALORIFIC_MAX)
  meterIndexLast?: number | null;

  @IsOptional()
  @IsReadingDate()
  readingDateFirst?: string | null;

  @IsOptional()
  @IsReadingDate()
  readingDateLast?: string | null;
}

/**
 * Electricity's self-generation block (self-gen-model, design 3): each field's
 * type and range, and the named values. Topologies `B` and `C` pass here; the
 * engine refuses them (`parameters_not_applicable`), as it names a missing
 * required field (`parameters_required`) and refuses exports above the
 * generation (`selfGenerationIssue`). Every kWh field is kWh whatever the
 * record's unit. `null` is an absent field, as in the shape CHECK.
 */
class ElectricityParametersDto {
  @IsOptional()
  @IsIn(GENERATION_TOPOLOGIES)
  generationTopology?: GenerationTopology | null;

  @IsOptional()
  @IsIn(SELF_GENERATION_SOURCES)
  selfGenerationSource?: SelfGenerationSource | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(CALORIFIC_MAX)
  selfGeneratedKwh?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(CALORIFIC_MAX)
  exportedToGridKwh?: number | null;

  /** Above zero, from the CHECK's floor up: a facility that consumed nothing has no balance to check. */
  @IsOptional()
  @IsNumber()
  @Min(CALORIFIC_MIN)
  @Max(CALORIFIC_MAX)
  facilityConsumptionKwh?: number | null;
}

/** One equipment line (D3, D7). A mass may be zero, but not both. */
class EquipmentLineDto {
  @IsIn(EQUIPMENT_TYPES)
  equipmentType!: EquipmentType;

  @IsNumber()
  @Min(0)
  @Max(ACTIVITY_VALUE_MAX)
  capacityKg!: number;

  @IsNumber()
  @Min(0)
  @Max(ACTIVITY_VALUE_MAX)
  refillKg!: number;

  @IsIn(LEAK_RATE_CHOICES)
  leakRateChoice!: LeakRateChoice;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Materialise kg for the engine and retain the magnitude printed on the source document. */
function equipmentMasses(line: Record<string, unknown>, previous?: Record<string, unknown>) {
  const canonical = { ...line };
  const issues: string[] = [];
  for (const field of ['capacity', 'refill'] as const) {
    const kgKey = `${field}Kg`;
    const enteredKey = `${field}Entered`;
    if (!(enteredKey in line)) {
      if (previous && previous[kgKey] === line[kgKey] && previous[enteredKey] !== undefined) {
        canonical[enteredKey] = previous[enteredKey];
      }
      continue;
    }
    const mass = line[enteredKey];
    if (!plainObject(mass) || Object.keys(mass).length !== 2 ||
        (mass.unit !== 'g' && mass.unit !== 'kg') ||
        typeof mass.value !== 'number' || !Number.isFinite(mass.value) || mass.value < 0) {
      issues.push(`${enteredKey} requires a nonnegative value in g or kg`);
      continue;
    }
    const exact = new Prisma.Decimal(mass.value).div(mass.unit === 'g' ? 1000 : 1);
    const kg = exact.toNumber();
    if (!exact.equals(kg) || (kgKey in line && line[kgKey] !== kg)) {
      issues.push(`${enteredKey} must agree with ${kgKey}`);
    }
    canonical[kgKey] = kg;
  }
  return { canonical, issues };
}

export function canonicalEquipmentParameters(parameters: unknown, stored?: unknown): RecordParameters | null {
  if (!plainObject(parameters) || !Array.isArray(parameters.equipment)) {
    return (parameters ?? null) as RecordParameters | null;
  }
  const previous = plainObject(stored) && Array.isArray(stored.equipment) ? stored.equipment : [];
  return {
    equipment: parameters.equipment.map((line) => plainObject(line)
      ? equipmentMasses(line, previous.find((item) => plainObject(item) && item.equipmentType === line.equipmentType)).canonical
      : line),
  };
}

/**
 * The equipment lines of a capacity-method record (D7): its category's accepted
 * devices (`acceptedEquipmentTypes`), each once, the alternative rate only where
 * the category and the device allow one. A Fire Suppression line is always at
 * its device's default rate (UAT round 4, BUG-12).
 */
function refrigerantIssues(category: string, value: object): string[] {
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'equipment') return ['refrigerant parameters must be { equipment: [...] }'];
  const { equipment } = value as { equipment: unknown };
  if (!Array.isArray(equipment) || equipment.length === 0) return ['equipment must be a non-empty list'];
  const issues: string[] = [];
  const seen = new Set<unknown>();
  equipment.forEach((line: unknown, i) => {
    if (line === null || typeof line !== 'object' || Array.isArray(line)) {
      issues.push(`equipment[${i}] must be an object`);
      return;
    }
    const { canonical, issues: masses } = equipmentMasses(line as Record<string, unknown>);
    const { capacityEntered: _capacity, refillEntered: _refill, ...fieldsInKg } = canonical;
    const { dto, issues: fields } = fieldIssues(EquipmentLineDto, fieldsInKg);
    issues.push(...masses.map((issue) => `equipment[${i}]: ${issue}`));
    issues.push(...fields.map((issue) => `equipment[${i}]: ${issue}`));
    const accepted = acceptedEquipmentTypes(category);
    if ((EQUIPMENT_TYPES as readonly unknown[]).includes(dto.equipmentType) && !accepted.includes(dto.equipmentType)) {
      issues.push(`equipment[${i}]: ${String(dto.equipmentType)} is not a ${category} device: equipmentType must be one of ${accepted.join(', ')}`);
    }
    if (seen.has(dto.equipmentType)) issues.push(`equipment[${i}] repeats ${String(dto.equipmentType)}`);
    seen.add(dto.equipmentType);
    if (dto.leakRateChoice === 'alternative' && !allowsAlternativeLeakRate(category)) {
      issues.push(`equipment[${i}]: a ${category} line has no alternative leak rate: leakRateChoice must be 'default'`);
    } else if (dto.leakRateChoice === 'alternative' && !EQUIPMENT_TYPES_WITH_ALTERNATIVE.includes(dto.equipmentType)) {
      issues.push(`${String(dto.equipmentType)} has no alternative leak rate: leakRateChoice must be 'default'`);
    }
    if (dto.capacityKg === 0 && dto.refillKg === 0) issues.push(`equipment[${i}] has neither a capacity nor a refill`);
  });
  return issues;
}

function fieldIssues<T extends object>(Dto: ClassConstructor<T>, value: object): { dto: T; issues: string[] } {
  const dto = plainToInstance(Dto, value);
  // Nested by hand, so the request pipe's whitelist does not reach this object:
  // without these two options an unknown key would be stored as if it were an input.
  const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
  return { dto, issues: errors.flatMap((e) => Object.values(e.constraints ?? {})) };
}

/**
 * What is wrong with `value` as a `category` record's parameters (D3), empty
 * when nothing is. The one rule both callers ask: the DTO, for a request that
 * names its category, and the service, against the effective category of every
 * write. The category decides the shape (`recordParameterShape`).
 */
export function recordParametersIssues(category: string, value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return ['parameters must be an object or null'];

  switch (recordParameterShape(category)) {
    case 'natural_gas': {
      const { dto, issues } = fieldIssues(NaturalGasParametersDto, value);
      if (dto.ncvKcalPerSm3 != null && dto.billedGcvKcalPerSm3 != null) {
        issues.push('ncvKcalPerSm3 and billedGcvKcalPerSm3 are mutually exclusive: provide at most one');
      }
      // Two well-formed dates compare as text. The indexes are not ordered: a
      // last one below the first is a replaced meter.
      if (isReadingDate(dto.readingDateFirst) && isReadingDate(dto.readingDateLast) && dto.readingDateLast < dto.readingDateFirst) {
        issues.push('readingDateLast must not be before readingDateFirst');
      }
      return issues;
    }
    case 'refrigerant':
      return refrigerantIssues(category, value);
    case 'electricity':
      return fieldIssues(ElectricityParametersDto, value).issues;
    default:
      return [`${category} does not accept record parameters`];
  }
}

/**
 * An edit that does not name its category leaves the category rule to the
 * service, which knows the effective one; the DTO then asks only for an object.
 */
function issuesFor(args: ValidationArguments): string[] {
  const { category } = args.object as { category?: unknown };
  if (typeof category === 'string') return recordParametersIssues(category, args.value);
  const { value } = args;
  return value === null || value === undefined || (typeof value === 'object' && !Array.isArray(value))
    ? []
    : ['parameters must be an object or null'];
}

@ValidatorConstraint({ name: 'ValidRecordParameters', async: false })
class ValidRecordParametersConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    return issuesFor(args).length === 0;
  }

  defaultMessage(args: ValidationArguments): string {
    return issuesFor(args).join('; ');
  }
}

/**
 * The record's `parameters` hold to its category's rule (`recordParametersIssues`).
 * A body whose only failure is its parameters answers `record_parameters_invalid`,
 * the code the service's own check throws (self-gen-model, design 3).
 */
export function IsValidRecordParameters(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      target: object.constructor,
      propertyName,
      options: { context: { code: 'record_parameters_invalid' }, ...validationOptions },
      constraints: [],
      validator: ValidRecordParametersConstraint,
    });
  };
}
