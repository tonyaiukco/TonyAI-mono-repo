import {
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  type ApiErrorParams,
  type CalculationRefusalBody,
  type CalculationRefusalCode,
  type CoverageKey,
} from '@tonyai/shared-types';

/**
 * The refusal codes of each HTTP class. `CALCULATION_REFUSAL_STATUS` types its
 * values as the union, so the split is written out — and `errors.spec.ts`
 * checks every code lands in the class its status names.
 */
export type InputRefusalCode = Extract<
  CalculationRefusalCode,
  | 'unit_unknown'
  | 'unit_blocked'
  | 'unit_not_for_category'
  | 'activity_type_not_for_category'
  | 'activity_type_required'
  | 'record_parameters_invalid'
  | 'reporting_period_not_annual'
  | 'equipment_sum_mismatch'
  | 'parameters_required'
  | 'parameters_not_applicable'
  | 'billed_gcv_out_of_range'
  | 'ncv_out_of_range'
  | 'volume_correction_out_of_range'
  | 'gas_input_confirmation_required'
>;
export type CoverageRefusalCode = Extract<
  CalculationRefusalCode,
  'no_factor' | 'placeholder_refused' | 'no_conversion' | 'calorific_basis_mismatch'
>;
export type LibraryRefusalCode = Extract<CalculationRefusalCode, 'ambiguous_factor' | 'factor_scope_mismatch' | 'parameter_missing'>;

export const INPUT_REFUSAL_CODES: readonly InputRefusalCode[] = [
  'unit_unknown',
  'unit_blocked',
  'unit_not_for_category',
  'activity_type_not_for_category',
  'activity_type_required',
  'record_parameters_invalid',
  'reporting_period_not_annual',
  'equipment_sum_mismatch',
  'parameters_required',
  'parameters_not_applicable',
  'billed_gcv_out_of_range',
  'ncv_out_of_range',
  'volume_correction_out_of_range',
  'gas_input_confirmation_required',
];
export const COVERAGE_REFUSAL_CODES: readonly CoverageRefusalCode[] = [
  'no_factor',
  'placeholder_refused',
  'no_conversion',
  'calorific_basis_mismatch',
];
export const LIBRARY_REFUSAL_CODES: readonly LibraryRefusalCode[] = ['ambiguous_factor', 'factor_scope_mismatch', 'parameter_missing'];

/**
 * The calculation refused what the caller sent (400): a unit the engine does
 * not know or cannot calculate, a unit or activity type the category does not
 * have, or a typed category's new record naming no activity type. The body
 * carries the machine-readable `code` (`CalculationRefusalBody`); `message`
 * stays the sentence every existing reader shows. `params` are the code's
 * registered ones (`API_ERROR_PARAMS`): `parameters_required` names its input.
 */
export class CalculationInputError extends BadRequestException {
  readonly code: InputRefusalCode;

  constructor(code: InputRefusalCode, message: string, params?: ApiErrorParams) {
    super({
      statusCode: 400,
      error: 'Bad Request',
      message,
      code,
      ...(params ? { params } : {}),
    } satisfies CalculationRefusalBody);
    this.code = code;
  }
}

/**
 * No factor path covers this lookup (422, calculation spec v2.4 §1.1;
 * Decisions 2026-11-20, D4): none at all (`no_factor`), only non-authoritative
 * ones where placeholders are refused (`placeholder_refused`), a factor whose
 * sourced conversion nobody loaded (`no_conversion`), or only the other
 * calorific basis (`calorific_basis_mismatch`). The record and the route exist;
 * the request cannot be processed against the library, so it is not a 404.
 *
 * The class, not the status, is the bulk importer's contract: it must tell a
 * row the factor library cannot price yet (`no_factor`) from a reporting entity
 * the caller may not name (`not_found`), and every coverage refusal is this
 * class, whatever its code. The status map (`CALCULATION_REFUSAL_STATUS`) and
 * this class change together: the error filter keeps a code only when it is
 * thrown at its registered status.
 *
 * `coverage` is the exact lookup, built by the engine from validated canonical
 * values only — and only after the record path's tenant checks have passed, so
 * a foreign subsidiary still gets the plain 404 with nothing about the library.
 */
export class NoEmissionFactorError extends UnprocessableEntityException {
  readonly code: CoverageRefusalCode;
  readonly coverage: CoverageKey | undefined;

  constructor(message: string, options: { code?: CoverageRefusalCode; coverage?: CoverageKey } = {}) {
    const code = options.code ?? 'no_factor';
    super({
      statusCode: 422,
      error: 'Unprocessable Entity',
      message,
      code,
      ...(options.coverage ? { coverage: options.coverage } : {}),
    } satisfies CalculationRefusalBody);
    this.code = code;
    this.coverage = options.coverage;
  }
}

/**
 * The factor library contradicts itself (409): two releases claim one key at
 * the same rank (`ambiguous_factor`), the resolved factor's scope is not its
 * category's (`factor_scope_mismatch`), or a TR rule reads a parameter its release
 * does not hold (`parameter_missing`). A defect a person settles in the
 * library, never a silent pick.
 */
export class FactorLibraryConflictError extends ConflictException {
  readonly code: LibraryRefusalCode;

  constructor(code: LibraryRefusalCode, message: string) {
    super({ statusCode: 409, error: 'Conflict', message, code } satisfies CalculationRefusalBody);
    this.code = code;
  }
}

/**
 * A Türkiye Mobile Combustion record that names no vehicle mode (422,
 * specification v2.1 §2.3; calc-engine-v2-1-conformance design decision 8):
 * the mode chooses the per-litre chain, so the record cannot be processed
 * without it. The code is `activity_type_required`, as for every other typed
 * category, which answers it with 400 (`CalculationInputError`); the second
 * status is registered in `API_ERROR_ALSO_STATUS`.
 */
export class ActivityTypeRequiredError extends UnprocessableEntityException {
  readonly code = 'activity_type_required' as const;

  constructor(message: string) {
    super({ statusCode: 422, error: 'Unprocessable Entity', message, code: 'activity_type_required' } satisfies CalculationRefusalBody);
  }
}
