/** A calendar month with no timezone or implicit date conversion. */
export function isOperatingMonth(value: unknown): value is string {
  return typeof value === 'string' && /^(?:20[0-9]{2}|2100)-(?:0[1-9]|1[0-2])$/.test(value);
}

export interface CloseLocationRequest { lastOperatingMonth: string }
export type ConfirmLocationClosureRequest = CloseLocationRequest;
export interface ReopenLocationRequest { expectedLastOperatingMonth?: string | null }
/** Historical retirements may lack an actor. Confirmation preserves that null. */
export type LocationClosure =
  | { state: 'open'; lastOperatingMonth: null; retiredAt: null; retiredBy: null; actions: 'close'[] }
  | { state: 'confirmation_required'; lastOperatingMonth: null; retiredAt: string; retiredBy: string | null;
      actions: ('confirm' | 'reopen')[] }
  | { state: 'closed'; lastOperatingMonth: string; retiredAt: string; retiredBy: string | null; actions: 'reopen'[] };

export interface LocationClosureResult {
  locationId: string;
  closure: LocationClosure;
}

export interface SetAnnualWaterRequest {
  selected: boolean;
  /** The observed value, including null for an unset choice. */
  expectedSelected: boolean | null;
  /** Resubmit the exact count observed before excluding Water. */
  confirmAffectedRecords?: number;
}

export type AnnualWaterResult = { subsidiaryId: string; reportingYear: number } & (
  | { status: 'applied'; selected: boolean }
  | { status: 'confirmation_required'; selected: false; affectedRecords: number }
);
