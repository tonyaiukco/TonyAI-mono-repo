// The decorators need the metadata shim that `main.ts` normally loads.
import 'reflect-metadata';
import { plainToInstance, type ClassConstructor } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_UNITS,
  ACTIVITY_UNIT_MAX_LENGTH,
  ACTIVITY_VALUE_MAX,
  EVIDENCE_DETACH_MAX_IDS,
  EXPLANATION_MAX_LENGTH,
  PERIOD_VALUE_MAX_LENGTH,
} from '@tonyai/shared-types';
import { CodedValidationPipe, GLOBAL_VALIDATION_OPTIONS } from '../../common/coded-validation.pipe';
import { CreateActivityRecordDto } from './create-activity-record.dto';
import { UpdateActivityRecordDto } from './update-activity-record.dto';
import { canonicalEquipmentParameters, recordParametersIssues } from './record-parameters.dto';

/**
 * Both write DTOs, asserted together — hence the topic name rather than one
 * file per class.
 *
 * `UpdateActivityRecordDto` does not extend the create one; the two are
 * hand-maintained twins, and this repo has already paid for that: a validator
 * added to one side only shipped a field the UI offered, the seed wrote and
 * the API rejected, with the suite green.
 *
 * These fields were unbounded `text` with no `@MaxLength` at all until WP8.
 * Over HTTP that was theoretical — a human types into a box. A bulk importer
 * reads cells out of a file it did not write, which is where the
 * multi-megabyte cell actually arrives, so the bound has to exist BEFORE the
 * endpoint that would meet one.
 */
type WriteDto = {
  periodValue?: string;
  activityUnit?: string;
  varianceReason?: string | null;
  input?: Record<string, unknown> | null;
};

const DTOS: [string, ClassConstructor<WriteDto>][] = [
  ['CreateActivityRecordDto', CreateActivityRecordDto],
  ['UpdateActivityRecordDto', UpdateActivityRecordDto],
];

/**
 * A complete valid body PER CLASS, because the two do not accept the same one.
 * `subsidiaryId` is omitted from the update surface deliberately — a record
 * cannot be moved between subsidiaries — so sending it under the real pipe
 * options is a `whitelistValidation` error, not a pass. An earlier version of
 * this file shared one body and validated with DEFAULT options, which made it
 * assert a shape the HTTP layer refuses; worse, ADDING `subsidiaryId` back to
 * the update DTO would have made it greener.
 */
const VALID: Record<string, Record<string, unknown>> = {
  CreateActivityRecordDto: {
    subsidiaryId: '22222222-2222-2222-2222-222222220001',
    reportingYear: 2026,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category: 'Electricity',
    activityValue: 1200,
    activityUnit: 'kWh',
  },
  UpdateActivityRecordDto: {
    reportingYear: 2026,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category: 'Electricity',
    activityValue: 1200,
    activityUnit: 'kWh',
  },
};

/** The options `main.ts` actually installs on the global ValidationPipe. */
const PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true };

function parse(Dto: ClassConstructor<WriteDto>, body: Record<string, unknown>) {
  const dto = plainToInstance(Dto, { ...VALID[Dto.name], ...body });
  return { dto, errors: validateSync(dto as object, PIPE_OPTIONS) };
}

/**
 * Validate EXACTLY the given body — no complete-body merge.
 *
 * `parse` above spreads `VALID` over every case, which is what makes the
 * boundary tests readable and also what hid `@IsOptional`: every body it has
 * ever built is complete, so removing `@IsOptional` from any field on either
 * class left the whole suite green (verified). A PATCH omitting that field
 * would then have started 400-ing with nothing to say so.
 */
function parseExactly(Dto: ClassConstructor<WriteDto>, body: Record<string, unknown>) {
  return validateSync(plainToInstance(Dto, body) as object, PIPE_OPTIONS);
}

function constraintsOn(
  Dto: ClassConstructor<WriteDto>,
  body: Record<string, unknown>,
  property: string,
) {
  const hit = parse(Dto, body).errors.find((e) => e.property === property);
  return Object.keys(hit?.constraints ?? {});
}

/**
 * The values, pinned as literals.
 *
 * Every other case here derives its boundary from the constant under test
 * (`'x'.repeat(CAP + 1)`), which is pinning a constant to itself: a mutant
 * raising `PERIOD_VALUE_MAX_LENGTH` to 32,000 left the entire 735-test suite
 * green. That is the defect `void-view.spec.ts` already records, and this is
 * the three lines that close it. Changing a number here should be a deliberate
 * edit to a test, not a silent widening.
 */
describe('the caps have the values they claim', () => {
  it('pins them', () => {
    expect(PERIOD_VALUE_MAX_LENGTH).toBe(32);
    expect(ACTIVITY_UNIT_MAX_LENGTH).toBe(32);
    expect(EXPLANATION_MAX_LENGTH).toBe(2000);
    expect(ACTIVITY_VALUE_MAX).toBe(1e12);
  });
});

describe.each(DTOS)('%s — bounded free text', (_name, Dto) => {
  it('accepts every canonical period token', () => {
    for (const value of ['January', 'September', 'Q1', 'Q4', 'Annual']) {
      expect(parse(Dto, { periodValue: value }).errors).toHaveLength(0);
    }
  });

  it('refuses a periodValue past the cap', () => {
    expect(
      parse(Dto, { periodValue: 'x'.repeat(PERIOD_VALUE_MAX_LENGTH) }).errors,
    ).toHaveLength(0);
    expect(
      constraintsOn(
        Dto,
        { periodValue: 'x'.repeat(PERIOD_VALUE_MAX_LENGTH + 1) },
        'periodValue',
      ),
    ).toContain('maxLength');
  });

  it('still refuses an empty periodValue', () => {
    // The cap bounds the other end; it must not have displaced `@MinLength(1)`.
    expect(constraintsOn(Dto, { periodValue: '' }, 'periodValue')).toContain(
      'minLength',
    );
  });

  it('accepts every unit the vocabulary offers, and its longest spelling', () => {
    // The cap must never refuse a unit the engine knows.
    for (const value of [
      ...ACTIVITY_UNITS.map((unit) => unit.value),
      'normal_cubic_metres',
      'standard cubic metres',
    ]) {
      expect(parse(Dto, { activityUnit: value }).errors).toHaveLength(0);
    }
  });

  it('refuses an activityUnit past the cap', () => {
    // This case used to say "even one the vocabulary knows" and reached the
    // cap by padding. It no longer can: `storableUnit` collapses every
    // whitespace run to one space before the cap is measured, and nothing the
    // engine knows is near 32 once normalised — `standard_cubic_metres` is 21.
    // So the cap now refuses only long text that is NOT a unit, which is the
    // honest claim for it. What the cap was reaching for — padding stored
    // verbatim and frozen into an immutable snapshot — the transform removes
    // at any length rather than only above 32.
    expect(
      constraintsOn(
        Dto,
        { activityUnit: 'x'.repeat(ACTIVITY_UNIT_MAX_LENGTH + 1) },
        'activityUnit',
      ),
    ).toEqual(expect.arrayContaining(['maxLength']));
  });

  it('never refuses a spelling the vocabulary accepts, however it is spaced', () => {
    // The other half, and the one that would catch a cap set too low.
    for (const value of [
      'standard_cubic_metres',
      'standard cubic metres',
      `kW${' '.repeat(ACTIVITY_UNIT_MAX_LENGTH * 4)}h`,
    ]) {
      expect(parse(Dto, { activityUnit: value }).errors).toHaveLength(0);
    }
  });

  it('normalises the unit’s whitespace, interior characters included', () => {
    // Built from code points, never typed: escape sequences typed into this
    // repo have arrived in files as the literal, invisible character.
    const char = (code: number) => String.fromCharCode(code);

    // Every one of these is `\s` to JavaScript and so invisible to
    // `canonicalUnit`, which trims AND collapses `\s+` to `_` before it looks
    // a unit up. A run does not have to vanish to be ignored — it maps onto
    // the `_` of a multi-word key — so `us`, a carriage return and `gallons`
    // was a valid TEN-character `us_gallons`, comfortably under the cap, whose
    // raw form was written to `activity_records.activity_unit`, frozen into
    // the immutable calculation snapshot as `inputUnit`, copied into
    // `audit_log` and printed into the PDF, Excel and CSV exports. The cap
    // could not see it and a trim could not reach it.
    for (const code of [0x0d, 0x0a, 0x09, 0x0b, 0x0c, 0x2028, 0x00a0, 0xfeff]) {
      const interior = parse(Dto, { activityUnit: `us${char(code)}gallons` });
      expect(interior.errors).toHaveLength(0);
      expect(interior.dto.activityUnit).toBe('us gallons');

      const surrounding = parse(Dto, { activityUnit: `${char(code)}kWh${char(code)}` });
      expect(surrounding.errors).toHaveLength(0);
      expect(surrounding.dto.activityUnit).toBe('kWh');
    }
  });

  it('leaves case and alias exactly as the user wrote them', () => {
    // The DTO must not lowercase or resolve the alias: the service prices the
    // spelling that was entered and the snapshot keeps it as `inputUnit`.
    // Resolving to the vocabulary's value happens once, at the write —
    // `storedUnit`, covered in `calculations/storable-unit.spec.ts`.
    for (const value of ['kWh', 'm³', 'Sm³', 'kW h', 'standard cubic metres']) {
      expect(parse(Dto, { activityUnit: value }).dto.activityUnit).toBe(value);
    }
  });

  it('still refuses an activityUnit that is only whitespace', () => {
    // The normalisation must not have turned a blank into something
    // `@MinLength(1)` stops seeing: it collapses to '', which fails both rules.
    expect(constraintsOn(Dto, { activityUnit: '   ' }, 'activityUnit')).toEqual(
      expect.arrayContaining(['minLength']),
    );
  });

  it('bounds varianceReason at the shared explanation length', () => {
    expect(
      parse(Dto, { varianceReason: 'x'.repeat(EXPLANATION_MAX_LENGTH) }).errors,
    ).toHaveLength(0);
    expect(
      constraintsOn(
        Dto,
        { varianceReason: 'x'.repeat(EXPLANATION_MAX_LENGTH + 1) },
        'varianceReason',
      ),
    ).toContain('maxLength');
  });

  it('collapses a blank varianceReason to null and trims a real one', () => {
    // An empty cell is the archetypal bulk-import value. Without the
    // transform the column holds three spellings of "no explanation", and the
    // submit gate's `.trim()` is then the only thing telling them apart.
    expect(parse(Dto, { varianceReason: '   ' }).dto.varianceReason).toBeNull();
    expect(parse(Dto, { varianceReason: '' }).dto.varianceReason).toBeNull();
    expect(parse(Dto, { varianceReason: '  Meter replaced  ' }).dto.varianceReason).toBe(
      'Meter replaced',
    );
  });

  it('leaves varianceReason optional — most records never carry one', () => {
    expect(parse(Dto, {}).errors).toHaveLength(0);
    expect(parse(Dto, { varianceReason: undefined }).errors).toHaveLength(0);
  });

  it('refuses a negative activityValue', () => {
    // `@Min(0)` is hand-copied across the twins with no constant to bind them,
    // and a bulk importer is exactly where the first negative cell arrives.
    expect(constraintsOn(Dto, { activityValue: -1 }, 'activityValue')).toContain(
      'min',
    );
    expect(parse(Dto, { activityValue: 0 }).errors).toHaveLength(0);
  });

  it('bounds activityValue at ACTIVITY_VALUE_MAX — the bound the database CHECK holds every writer to', () => {
    // LP4-02 (33): refused here, at the door, before the engine prices it.
    expect(parse(Dto, { activityValue: ACTIVITY_VALUE_MAX }).errors).toHaveLength(0);
    expect(constraintsOn(Dto, { activityValue: ACTIVITY_VALUE_MAX + 1 }, 'activityValue')).toContain('max');
  });

  it('accepts a unit the engine understands, "kW h" included', () => {
    // The refusal a user actually hit was raised HERE, not in the engine:
    // `@IsActivityUnit` asks `isKnownUnit`, whose alias table could not reach
    // its own `kw h` entry, so an ordinary spelling of kWh was rejected at
    // validation with "is not a unit this system understands" — before any
    // calculation ran. Pinned on the DTO because this is the contract the
    // browser and the bulk importer both meet; the engine's own specs cannot
    // see whether the decorator is still wired to it.
    expect(parse(Dto, { activityUnit: 'kW h' }).errors).toHaveLength(0);
    expect(parse(Dto, { activityUnit: 'kWh' }).errors).toHaveLength(0);
    expect(
      constraintsOn(Dto, { activityUnit: 'furlongs' }, 'activityUnit'),
    ).toContain('isActivityUnit');
  });
});

describe.each(DTOS)('%s — input\'s invoice number and supplier (uat4-quick-fixes, BUG-16)', (_name, Dto) => {
  it('accepts both, either, and neither', () => {
    expect(parse(Dto, { input: { invoice_no: 'OZK2025000000123', supplier: 'Petrol Ofisi' } }).errors).toHaveLength(0);
    expect(parse(Dto, { input: { invoice_no: 'OZK2025000000123' } }).errors).toHaveLength(0);
    expect(parse(Dto, { input: { supplier: 'Petrol Ofisi' } }).errors).toHaveLength(0);
    expect(parse(Dto, { input: {} }).errors).toHaveLength(0);
    expect(parse(Dto, { input: null }).errors).toHaveLength(0);
    expect(parse(Dto, {}).errors).toHaveLength(0);
  });

  // Literals, not the constants: a raised limit must fail here.
  it('takes 64 characters of invoice number and 200 of supplier, and refuses one more', () => {
    expect(parse(Dto, { input: { invoice_no: 'x'.repeat(64), supplier: 'y'.repeat(200) } }).errors).toHaveLength(0);
    expect(constraintsOn(Dto, { input: { invoice_no: 'x'.repeat(65) } }, 'input')).toEqual(['ValidRecordReferences']);
    expect(constraintsOn(Dto, { input: { supplier: 'y'.repeat(201) } }, 'input')).toEqual(['ValidRecordReferences']);
  });

  it('names the key and its limit in the refusal, and quotes nothing back', () => {
    const hit = parse(Dto, { input: { invoice_no: 'SECRET'.repeat(20) } }).errors.find((e) => e.property === 'input');
    expect(hit?.constraints).toEqual({ ValidRecordReferences: 'input.invoice_no must be at most 64 characters' });
    expect(JSON.stringify(hit?.constraints)).not.toContain('SECRET');
  });

  it.each([
    ['a number', 2025000011923],
    ['a boolean', true],
    ['an object', { no: 'A-1' }],
    ['a list', ['A-1']],
  ])('refuses %s under either key', (_case, value) => {
    expect(constraintsOn(Dto, { input: { invoice_no: value } }, 'input')).toEqual(['ValidRecordReferences']);
    expect(constraintsOn(Dto, { input: { supplier: value } }, 'input')).toEqual(['ValidRecordReferences']);
  });

  it('trims both, and stores a blank one as absent', () => {
    expect(parse(Dto, { input: { invoice_no: '  A-1 ', supplier: ' Shell ' } }).dto.input).toEqual({ invoice_no: 'A-1', supplier: 'Shell' });
    expect(parse(Dto, { input: { invoice_no: '   ', supplier: 'Shell' } }).dto.input).toEqual({ supplier: 'Shell' });
    expect(parse(Dto, { input: { invoice_no: '', supplier: '' } }).dto.input).toBeNull();
    // Padding is not length: 64 kept characters inside spaces are accepted.
    expect(parse(Dto, { input: { invoice_no: ` ${'x'.repeat(64)} ` } }).errors).toHaveLength(0);
  });

  // `utility_provider` is an Electricity record's supplier, and its bound is the
  // service's, not the DTO's: it needs the effective category and the stored
  // value, so that an old record's long one is left alone while a new or changed
  // one is refused (`assertElectricitySupplier`, pinned in the service spec).
  it('leaves every other key of input as sent: a record written before this rule still saves', () => {
    const before = { utility_provider: 'z'.repeat(5000), total_kwh: 12, notes: '  as typed  ', quantity_unit: 'Liters', anything: { nested: [1, 2] } };
    const { dto, errors } = parse(Dto, { input: before });
    expect(errors).toHaveLength(0);
    expect(dto.input).toEqual(before);
  });

  it('still refuses an input that is not an object', () => {
    expect(constraintsOn(Dto, { input: 'invoice_no=A-1' }, 'input')).toContain('isObject');
    expect(constraintsOn(Dto, { input: [{ invoice_no: 'A-1' }] }, 'input')).toContain('isObject');
  });
});

describe('the two write DTOs agree, rule for rule', () => {
  /**
   * Honest about what this does and does not prove.
   *
   * For the two CAPS it proves little: both classes import the same constant,
   * so parity is structural — the `describe.each` cases above already fail if
   * either class swaps in a literal. It is kept because it is the cheap thing
   * that would notice such a swap as DIVERGENCE rather than as one class's bug.
   *
   * For `@Min(0)` it is the real test: that rule is duplicated by hand, with
   * no constant making the two agree, so deleting it from one class alone is a
   * mutation nothing else here catches.
   */
  it.each([
    ['periodValue', { periodValue: 'x'.repeat(PERIOD_VALUE_MAX_LENGTH + 1) }],
    ['activityUnit', { activityUnit: 'x'.repeat(ACTIVITY_UNIT_MAX_LENGTH + 1) }],
    ['varianceReason', { varianceReason: 'x'.repeat(EXPLANATION_MAX_LENGTH + 1) }],
    ['activityValue', { activityValue: -0.0001 }],
    ['activityValue', { activityValue: ACTIVITY_VALUE_MAX + 1 }],
    ['input', { input: { invoice_no: 'x'.repeat(65) } }],
    ['input', { input: { supplier: 'x'.repeat(201) } }],
    ['input', { input: { invoice_no: 7 } }],
  ])('%s is refused by both classes', (field, body) => {
    for (const [, Dto] of DTOS) {
      expect(constraintsOn(Dto, body, field).length).toBeGreaterThan(0);
    }
  });
});

describe('what each class lets you leave out', () => {
  it('takes an empty PATCH — every field on the update DTO is optional', () => {
    // The update surface's contract: a PATCH changes what it names and nothing
    // else. `{}` is the degenerate case and it must validate, or `@IsOptional`
    // has gone missing from something.
    expect(parseExactly(UpdateActivityRecordDto, {})).toHaveLength(0);
  });

  it.each([
    ['locationId', '33333333-3333-3333-3333-333333330001'],
    ['reportingYear', 2026],
    ['reportingPeriod', 'monthly'],
    ['periodValue', 'January'],
    ['category', 'Electricity'],
    ['activityValue', 1200],
    ['activityUnit', 'kWh'],
    ['input', { invoiceNo: 'A-1' }],
    ['varianceReason', 'Meter replaced'],
  ])('takes a PATCH carrying only %s', (field, value) => {
    expect(parseExactly(UpdateActivityRecordDto, { [field]: value })).toHaveLength(0);
  });

  it.each(['reportingYear', 'reportingPeriod', 'periodValue', 'category', 'activityValue', 'activityUnit'])(
    'refuses a PATCH that sets %s to null: the column cannot be null, and null is not "absent" (pre-pilot defects)',
    (field) => {
      expect(parseExactly(UpdateActivityRecordDto, { [field]: null }).map((e) => e.property)).toEqual([field]);
    },
  );

  it.each(['locationId', 'activityType', 'input', 'parameters', 'varianceReason'])(
    'still takes a PATCH that clears %s with null',
    (field) => {
      expect(parseExactly(UpdateActivityRecordDto, { [field]: null })).toHaveLength(0);
    },
  );

  it.each(['locationId', 'input', 'varianceReason'])(
    'creates a record without %s',
    (field) => {
      // The create DTO's three genuinely optional fields. Its required ones are
      // asserted by every other case here, which all send them.
      const body = { ...VALID.CreateActivityRecordDto };
      delete body[field];
      expect(parseExactly(CreateActivityRecordDto, body)).toHaveLength(0);
    },
  );
});

describe('reporting-entity ids — one spelling, lowercased at the boundary', () => {
  const SUB = 'a2222222-2222-4222-8222-22222222000a';
  const LOC = 'b3333333-3333-4333-8333-33333333000b';

  it('lowercases an UPPERCASE subsidiaryId, which used to miss the access set as a 404', () => {
    const { dto, errors } = parse(CreateActivityRecordDto, { subsidiaryId: SUB.toUpperCase() });
    expect(errors).toHaveLength(0);
    expect((dto as CreateActivityRecordDto).subsidiaryId).toBe(SUB);
  });

  it.each([
    ['braced', `{${SUB}}`],
    ['urn', `urn:uuid:${SUB}`],
    ['unhyphenated', SUB.replace(/-/g, '')],
    ['free text', 'sub-1'],
  ])('refuses a %s subsidiaryId as a 400 — it used to reach Prisma as a P2023, a 500', (_label, subsidiaryId) => {
    expect(constraintsOn(CreateActivityRecordDto, { subsidiaryId }, 'subsidiaryId')).toEqual(
      expect.arrayContaining(['matches']),
    );
  });

  it.each(DTOS)('%s lowercases a locationId, refuses a misspelt one, and still takes none', (_name, Dto) => {
    const upper = parse(Dto, { locationId: LOC.toUpperCase() });
    expect(upper.errors).toHaveLength(0);
    expect((upper.dto as { locationId?: string | null }).locationId).toBe(LOC);

    expect(constraintsOn(Dto, { locationId: `{${LOC}}` }, 'locationId')).toEqual(
      expect.arrayContaining(['matches']),
    );
    // Null / absent means the whole company, and `@IsOptional` must still win.
    expect(parse(Dto, { locationId: null }).errors).toHaveLength(0);
    expect(parse(Dto, {}).errors).toHaveLength(0);
  });

  it('names the field in the sentence, and quotes nothing back', () => {
    const { errors } = parse(CreateActivityRecordDto, { subsidiaryId: '{nope}' });
    const message = Object.values(errors[0].constraints ?? {}).join(' ');
    expect(message).toContain('subsidiaryId is not an id');
    expect(message).not.toContain('nope');
  });
});

describe('import provenance is not a caller field', () => {
  it.each(DTOS)('%s refuses an importBatchId key in the body', (_name, Dto) => {
    // Set only by the importer, server-side (`create(user, dto, provenance)`).
    const { errors } = parse(Dto, { importBatchId: 'a1111111-1111-4111-8111-11111111111a' });
    expect(errors.map((e) => e.property)).toContain('importBatchId');
  });
});

describe.each(DTOS)('%s — activityType (LP3-03)', (_name, Dto) => {
  it('accepts a token, null and its absence', () => {
    for (const activityType of ['diesel', 'R-410A', 'gas_oil', 'x'.repeat(32), null, undefined]) {
      expect(parse(Dto, { activityType }).errors, String(activityType)).toHaveLength(0);
    }
  });

  it('refuses a malformed or overlong token before any service quotes it back', () => {
    for (const activityType of ['die sel', 'diesel;', '', 'x'.repeat(33), 'dïesel', 'R 410A']) {
      expect(constraintsOn(Dto, { activityType }, 'activityType'), activityType).toContain('matches');
    }
    expect(constraintsOn(Dto, { activityType: 7 }, 'activityType')).toContain('isString');
  });
});

describe.each(DTOS)('%s — parameters (LP4-02, D3, D7)', (_name, Dto) => {
  const refused = (body: Record<string, unknown>) => parse(Dto, body).errors.map((e) => e.property);
  const line = (over: Record<string, unknown> = {}) => ({
    equipmentType: 'chiller', capacityKg: 5, refillKg: 1, leakRateChoice: 'default', ...over,
  });
  const refrigerant = (equipment: unknown, category = 'Refrigerants') => ({ category, activityType: 'R-410A', parameters: { equipment } });

  it.each(['Refrigerants', 'Fire Suppression'])('preserves both entered masses for %s', (category) => {
    const device = { equipmentType: 'fire_extinguisher', leakRateChoice: 'default' };
    const original = { capacityEntered: { value: 850, unit: 'g' }, refillEntered: { value: 0.85, unit: 'kg' } };
    const source = { equipment: [{ ...device, ...original }] };
    expect(refused({ category, parameters: source })).not.toContain('parameters');
    const stored = canonicalEquipmentParameters(source);
    const kgLine = { ...device, capacityKg: 0.85, refillKg: 0.85 };
    expect(stored).toEqual({ equipment: [{ ...kgLine, ...original }] });
    expect(canonicalEquipmentParameters({ equipment: [kgLine] }, stored)).toEqual(stored);
    expect(refused({ category, parameters: { equipment: [{ ...kgLine, ...original, capacityKg: 850 }] } })).toContain('parameters');
  });

  it.each([
    { value: 850, unit: 'lb' }, { value: -1, unit: 'g' }, { value: 1e16, unit: 'g' },
    { value: '850', unit: 'g' }, { value: 0, unit: 'kg', extra: true }, null,
  ])('refuses invalid original equipment mass %o', mass => {
    expect(refused(refrigerant([line({ capacityEntered: mass })]))).toContain('parameters');
  });

  it('accepts null and its absence', () => {
    expect(refused({ parameters: null })).not.toContain('parameters');
    expect(refused({})).not.toContain('parameters');
  });

  it('accepts valid Natural Gas parameters', () => {
    for (const parameters of [
      { ncvKcalPerSm3: 8100 }, { billedGcvKcalPerSm3: 9349.174 }, { ncvKcalPerSm3: 8100, volumeCorrectionFactor: 0.97 },
      // ng-kwh-engine: an energy bill's basis, and an explicit null as an absent one.
      { cvBasis: 'net' }, { cvBasis: 'gross' }, { cvBasis: null }, { cvBasis: null, ncvKcalPerSm3: 8100 },
    ]) {
      expect(refused({ category: 'Natural Gas', parameters })).not.toContain('parameters');
    }
  });

  it('accepts the meter indexes and reading dates, a last index below the first included', () => {
    for (const parameters of [
      { volumeCorrectionFactor: 1.2, meterIndexFirst: 1000, meterIndexLast: 2000 },
      // A replaced or rolled-over meter.
      { volumeCorrectionFactor: 1.2, meterIndexFirst: 99_990, meterIndexLast: 12 },
      { meterIndexFirst: 0 }, { meterIndexLast: 12.5 }, { meterIndexFirst: null, meterIndexLast: null },
      { readingDateFirst: '2026-01-31', readingDateLast: '2026-02-28' }, { readingDateFirst: '2026-01-31', readingDateLast: '2026-01-31' },
      { readingDateLast: '2026-02-28' }, { readingDateFirst: null },
    ]) {
      expect(refused({ category: 'Natural Gas', parameters })).not.toContain('parameters');
    }
  });

  it('refuses reading dates in the wrong order', () => {
    expect(refused({ category: 'Natural Gas', parameters: { readingDateFirst: '2026-02-28', readingDateLast: '2026-01-31' } })).toContain('parameters');
  });

  it('refuses both calorific values', () => {
    expect(refused({ category: 'Natural Gas', parameters: { ncvKcalPerSm3: 8100, billedGcvKcalPerSm3: 9000 } })).toContain('parameters');
  });

  it.each([
    ['ncvKcalPerSm3', 0],
    ['billedGcvKcalPerSm3', 0],
    ['volumeCorrectionFactor', 0],
    ['ncvKcalPerSm3', -1],
    ['ncvKcalPerSm3', '8250'],
    ['ncvKcalPerSm3', 1e301],
    ['ncvKcalPerSm3', 1e-301],
    ['cvBasis', 'lower'],
    ['cvBasis', 'NET'],
    ['cvBasis', 1],
    ['cvBasis', true],
    ['meterIndexFirst', -1],
    ['meterIndexLast', '12'],
    ['meterIndexLast', 1e301],
    ['readingDateFirst', '2026-02-30'],
    ['readingDateFirst', '31.01.2026'],
    ['readingDateLast', '2026-01-31T00:00:00Z'],
    ['readingDateLast', 20260131],
    ['readingDateLast', '0999-01-01'],
  ])('refuses Natural Gas %s of %s', (field, value) => {
    expect(refused({ category: 'Natural Gas', parameters: { [field]: value } })).toContain('parameters');
  });

  it('accepts two equipment types of one gas, a refill-only line and a capacity-only line', () => {
    expect(refused(refrigerant([line(), line({ equipmentType: 'split_air_conditioner', leakRateChoice: 'alternative' })]))).not.toContain('parameters');
    expect(refused(refrigerant([line({ capacityKg: 0 })]))).not.toContain('parameters');
    expect(refused(refrigerant([line({ refillKg: 0 })]))).not.toContain('parameters');
  });

  it.each([
    ['no list', () => refrigerant(undefined)],
    ['an empty list', () => refrigerant([])],
    ['a line that is no object', () => refrigerant(['chiller'])],
    ['a repeated equipment type', () => refrigerant([line(), line()])],
    ['a line with neither capacity nor refill', () => refrigerant([line({ capacityKg: 0, refillKg: 0 })])],
    ['an unknown equipment type', () => refrigerant([line({ equipmentType: 'kettle' })])],
    ['a missing field', () => refrigerant([{ equipmentType: 'chiller', capacityKg: 5 }])],
    ['a negative capacity', () => refrigerant([line({ capacityKg: -5 })])],
    ['a negative refill', () => refrigerant([line({ refillKg: -1 })])],
    ['a capacity past the activity value bound', () => refrigerant([line({ capacityKg: 1e12 + 1 })])],
    ['a refill past the activity value bound', () => refrigerant([line({ refillKg: 1e12 + 1 })])],
    ['an alternative rate where none is defined', () => refrigerant([line({ equipmentType: 'refrigerator', leakRateChoice: 'alternative' })])],
    ['a key the line does not define', () => refrigerant([line({ gwp: 1 })])],
    ['a capacity beside the list', () => ({ category: 'Refrigerants', parameters: { equipment: [line()], installedCapacityKg: 5 } })],
    ['the old flat shape', () => ({ category: 'Refrigerants', parameters: line() })],
    ["another category's fields", () => ({ category: 'Refrigerants', parameters: { ncvKcalPerSm3: 1 } })],
  ])('refuses a refrigerant record with %s', (_what, body) => {
    expect(refused(body())).toContain('parameters');
  });

  // UAT round 4, BUG-12: a Fire Suppression record holds its three devices,
  // each once, always at the default rate; Refrigerants keeps the nine.
  const fire = (equipment: unknown) => ({ category: 'Fire Suppression', activityType: 'CO2', parameters: { equipment } });
  const fireLine = (over: Record<string, unknown> = {}) =>
    line({ equipmentType: 'fire_extinguisher', capacityKg: 6, refillKg: 0, ...over });

  it('accepts a Fire Suppression record of the three fire devices at their default rates', () => {
    expect(
      refused(fire([
        fireLine(),
        fireLine({ equipmentType: 'fire_suppression_system', capacityKg: 50, refillKg: 35 }),
        fireLine({ equipmentType: 'transformer_breaker', capacityKg: 10 }),
      ])),
    ).not.toContain('parameters');
  });

  it.each([
    ['an air conditioner', () => fire([fireLine({ equipmentType: 'split_air_conditioner' })])],
    ['a chiller', () => fire([fireLine({ equipmentType: 'chiller' })])],
    ['an alternative rate', () => fire([fireLine({ leakRateChoice: 'alternative' })])],
    ['the alternative rate on a device that has one elsewhere', () => fire([fireLine({ equipmentType: 'chiller', leakRateChoice: 'alternative' })])],
    ['a repeated device', () => fire([fireLine(), fireLine({ capacityKg: 9 })])],
    ['no list', () => fire(undefined)],
    ['an empty list', () => fire([])],
    ['a line with neither capacity nor refill', () => fire([fireLine({ capacityKg: 0 })])],
  ])('refuses a Fire Suppression record with %s', (_what, body) => {
    expect(refused(body())).toContain('parameters');
  });

  it('accepts a Refrigerants record with a fire device, as before (design decision 7)', () => {
    const body = { category: 'Refrigerants', activityType: 'HFC-227ea', parameters: { equipment: [fireLine({ equipmentType: 'fire_suppression_system' })] } };
    expect(refused(body)).not.toContain('parameters');
  });

  it('names the refusal: a device outside the category, and no alternative rate on Fire Suppression', () => {
    expect(recordParametersIssues('Fire Suppression', { equipment: [fireLine({ equipmentType: 'split_air_conditioner' })] }).join(' '))
      .toMatch(/split_air_conditioner is not a Fire Suppression device/);
    expect(recordParametersIssues('Fire Suppression', { equipment: [fireLine({ leakRateChoice: 'alternative' })] }).join(' '))
      .toMatch(/a Fire Suppression line has no alternative leak rate/);
    expect(recordParametersIssues('Refrigerants', { equipment: [fireLine({ equipmentType: 'fire_extinguisher' })] })).toEqual([]);
  });

  it('refuses a key Natural Gas does not define, and an array or a scalar', () => {
    expect(refused({ category: 'Natural Gas', parameters: { ncvKcalPerSm3: 8250, gwp: 1 } })).toContain('parameters');
    for (const parameters of [[], 'x', 1, true]) {
      expect(refused({ category: 'Natural Gas', parameters })).toContain('parameters');
    }
  });

  it('refuses parameters for categories that take none', () => {
    expect(refused({ category: 'Fuel', activityType: 'diesel', parameters: { equipment: [line()] } })).toContain('parameters');
    expect(refused({ category: 'Water', parameters: { selfGeneratedKwh: 1 } })).toContain('parameters');
  });

  // self-gen-model: Electricity's self-generation block (design 3).
  const block = (over: Record<string, unknown> = {}) => ({
    generationTopology: 'A', selfGenerationSource: 'solar', selfGeneratedKwh: 400_000, ...over,
  });
  const electricity = (parameters: unknown) => ({ category: 'Electricity', parameters });

  it('accepts a valid self-generation block and a block of nulls on Electricity', () => {
    for (const parameters of [
      block(),
      block({ exportedToGridKwh: 50_000, facilityConsumptionKwh: 1_000_000 }),
      block({ selfGeneratedKwh: 0, exportedToGridKwh: 0, selfGenerationSource: 'diesel_generator' }),
      block({ exportedToGridKwh: null, facilityConsumptionKwh: null }),
      { generationTopology: null, selfGenerationSource: null, selfGeneratedKwh: null, exportedToGridKwh: null, facilityConsumptionKwh: null },
      {},
    ]) {
      expect(refused(electricity(parameters)), JSON.stringify(parameters)).not.toContain('parameters');
    }
  });

  it('leaves the block rules to the engine: topology B and C, a missing field, exports above generation', () => {
    for (const parameters of [
      block({ generationTopology: 'B' }),
      block({ generationTopology: 'C' }),
      { generationTopology: 'A', selfGeneratedKwh: 1 },
      { exportedToGridKwh: 1 },
      block({ exportedToGridKwh: 500_000 }),
    ]) {
      expect(refused(electricity(parameters)), JSON.stringify(parameters)).not.toContain('parameters');
    }
  });

  it.each([
    ['an unknown source', block({ selfGenerationSource: 'biogas' })],
    ['an unknown topology', block({ generationTopology: 'D' })],
    ['a negative generation', block({ selfGeneratedKwh: -1 })],
    ['negative exports', block({ exportedToGridKwh: -1 })],
    ['a facility consumption of 0', block({ facilityConsumptionKwh: 0 })],
    ['a generation as a string number', block({ selfGeneratedKwh: '400000' })],
    ['a key the block does not define', block({ avoidedKgCo2e: 1 })],
    ['a gas key', { ncvKcalPerSm3: 1 }],
    ['a gas key beside a block', block({ cvBasis: 'net' })],
    ['an equipment list', { equipment: [line()] }],
  ])('refuses %s on Electricity', (_what, parameters) => {
    expect(refused(electricity(parameters))).toContain('parameters');
  });
});

describe.each(DTOS)('%s — a refused block answers record_parameters_invalid through the real pipe (self-gen-model)', (name, Dto) => {
  const pipe = new CodedValidationPipe(GLOBAL_VALIDATION_OPTIONS);
  const codeOf = async (parameters: unknown) => {
    try {
      await pipe.transform({ ...VALID[name], parameters }, { type: 'body', metatype: Dto as never });
      return null;
    } catch (e) {
      return (e as { getResponse(): { code: string } }).getResponse().code;
    }
  };

  it.each([
    ['an unknown source', { generationTopology: 'A', selfGenerationSource: 'biogas', selfGeneratedKwh: 1 }],
    ['a negative generation', { generationTopology: 'A', selfGenerationSource: 'solar', selfGeneratedKwh: -1 }],
    ['a gas key', { ncvKcalPerSm3: 8250 }],
  ])('%s', async (_what, parameters) => {
    expect(await codeOf(parameters)).toBe('record_parameters_invalid');
  });

  it('admits a valid block', async () => {
    expect(await codeOf({ generationTopology: 'A', selfGenerationSource: 'wind', selfGeneratedKwh: 10 })).toBeNull();
  });

  it('stays validation_failed when another field is refused too', async () => {
    try {
      await pipe.transform(
        { ...VALID[name], activityValue: -1, parameters: { ncvKcalPerSm3: 1 } },
        { type: 'body', metatype: Dto as never },
      );
      expect.unreachable();
    } catch (e) {
      expect((e as { getResponse(): { code: string } }).getResponse().code).toBe('validation_failed');
    }
  });
});

describe('UpdateActivityRecordDto — seenUpdatedAt (self-gen-model review of 1802e22e)', () => {
  it('accepts an ISO instant, and its absence', () => {
    expect(parseExactly(UpdateActivityRecordDto, { seenUpdatedAt: '2026-11-23T10:00:00.123Z' })).toEqual([]);
    expect(parseExactly(UpdateActivityRecordDto, {})).toEqual([]);
  });

  it('refuses anything that is not an ISO instant', () => {
    for (const seenUpdatedAt of ['yesterday', '2026-13-01T00:00:00Z', 1, null, '']) {
      expect(parseExactly(UpdateActivityRecordDto, { seenUpdatedAt }).map((e) => e.property), String(seenUpdatedAt)).toContain('seenUpdatedAt');
    }
  });
});

describe('UpdateActivityRecordDto — parameters with no category named', () => {
  it('leaves the category rule to the service, which knows the effective one', () => {
    expect(parseExactly(UpdateActivityRecordDto, { parameters: { ncvKcalPerSm3: 8500 } })).toEqual([]);
  });

  it("still refuses what is no category's object", () => {
    expect(parseExactly(UpdateActivityRecordDto, { parameters: 'x' }).map((e) => e.property)).toEqual(['parameters']);
  });
});

describe('detachEvidenceIds — the files an edit takes off its record (BUG-R2-03)', () => {
  const EV = 'c4444444-4444-4444-8444-44444444000c';

  it('is optional on update, and lowercased like every other id', () => {
    expect(parseExactly(UpdateActivityRecordDto, { activityValue: 1 })).toHaveLength(0);
    const { dto, errors } = parse(UpdateActivityRecordDto, { detachEvidenceIds: [EV.toUpperCase()] });
    expect(errors).toHaveLength(0);
    expect((dto as UpdateActivityRecordDto).detachEvidenceIds).toEqual([EV]);
  });

  it.each([
    ['not an array', EV],
    ['a non-UUID entry', [EV, 'ev-1']],
    ['a non-string entry', [42]],
    ['more ids than the cap', Array.from({ length: EVIDENCE_DETACH_MAX_IDS + 1 }, () => EV)],
  ])('refuses %s', (_name, value) => {
    expect(parse(UpdateActivityRecordDto, { detachEvidenceIds: value }).errors.length).toBeGreaterThan(0);
  });

  it('is not part of a create', () => {
    expect(parse(CreateActivityRecordDto, { detachEvidenceIds: [EV] }).errors.length).toBeGreaterThan(0);
  });
});

// calc-engine-v2-1-conformance (review of 3547cd7e): a leakage record that names
// the gas composition is refused at the door — neither value is a record
// parameter — through the real pipe, as an API client meets it.
describe('a Fugitive Gas record naming a gas composition, through the real pipe', () => {
  const pipe = new CodedValidationPipe(GLOBAL_VALIDATION_OPTIONS);
  const body = (parameters: unknown) => ({
    subsidiaryId: '22222222-2222-2222-2222-222222220001', reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'January',
    category: 'Fugitive Gas', activityValue: 100, activityUnit: 'standard_cubic_metres', parameters,
  });
  const codeOf = async (parameters: unknown) =>
    pipe.transform(body(parameters), { type: 'body', metatype: CreateActivityRecordDto as never }).then(
      () => null,
      (e: { getStatus(): number; getResponse(): { code: string } }) => `${e.getStatus()} ${e.getResponse().code}`,
    );

  it.each([
    ['a density', { networkGasDensityKgPerSm3: 0.75 }],
    ['a methane share', { networkGasMethaneShare: 0.96 }],
  ])('refuses %s with 400 record_parameters_invalid', async (_what, parameters) => {
    expect(await codeOf(parameters)).toBe('400 record_parameters_invalid');
  });

  it('admits the record without parameters', async () => {
    expect(await codeOf(undefined)).toBeNull();
  });
});
