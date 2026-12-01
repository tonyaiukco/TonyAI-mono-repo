import { ConflictException, type HttpException } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import {
  SINGLE_ENTRY_SIDES,
  type Category,
  type SingleEntrySide,
} from '@tonyai/shared-types';
import { AccessRoleMismatchError } from '../auth/access-errors';
import { ResourceNotFoundError, errorBody } from '../common/api-error';

/**
 * Central reporting's refusals (inc26-central-reporter-onboarding, design
 * "Error codes"). One factory per code, so the services, the database-refusal
 * mapping and the registry spec (`api-error.spec.ts`) build the same body.
 */

/** The canonical period a record names, as a refusal's params carry it. */
export interface SingleEntryPeriod {
  category: Category;
  reportingYear: number;
  periodValue: string;
}

/**
 * §4.2, §5.3: the other party already entered this category for this company
 * and period. `side` is the party that entered it.
 */
export class SingleEntryPeriodConflictError extends ConflictException {
  constructor(side: SingleEntrySide, period: SingleEntryPeriod) {
    super(
      errorBody(
        'single_entry_period_conflict',
        `${side === 'company_users' ? "The company's own users" : 'A central reporter'} already entered ${period.category} for ${period.periodValue} ${period.reportingYear}, or a period overlapping it, at this company, so ${
          side === 'company_users' ? 'a central reporter' : 'its own users'
        } cannot enter it in that period.`,
        { side, category: period.category, year: period.reportingYear, period: period.periodValue },
      ),
    );
  }
}

/** A trigger's SQLSTATE and message, from either framing Prisma 6 gives a RAISE. */
function triggerRaise(e: unknown, codes: readonly string[]): { sqlstate: string; message: string } | null {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2010') {
    const meta = e.meta as { code?: unknown; message?: unknown } | undefined;
    if (typeof meta?.code === 'string' && codes.includes(meta.code) && typeof meta.message === 'string') {
      return { sqlstate: meta.code, message: meta.message };
    }
    return null;
  }
  if (e instanceof Prisma.PrismaClientUnknownRequestError) {
    // Anchored on the engine's own framing, so text elsewhere in the message
    // cannot be read as a code.
    const match = /PostgresError \{ code: "(TA02[5-7]|TA030)", message: "([^"]*)"/.exec(e.message);
    if (match && codes.includes(match[1]!)) return { sqlstate: match[1]!, message: match[2]! };
  }
  return null;
}

/** The `side=` a single-entry trigger names, when it is one the contract knows. */
function sideIn(message: string): SingleEntrySide | null {
  const side = /side=([a-z_]+)/.exec(message)?.[1];
  return side && (SINGLE_ENTRY_SIDES as readonly string[]).includes(side) ? (side as SingleEntrySide) : null;
}

/**
 * The refusal an access trigger raised (TA030: an access row for an account
 * with an organisation-wide role, or such a role for an account holding rows),
 * as the API's own exception, or null for any other error. The API checks
 * first; this answers when a concurrent change got there first.
 */
export function accessTriggerRefusal(e: unknown): HttpException | null {
  const raised = triggerRaise(e, ['TA030']);
  if (!raised || !raised.message.startsWith('access_role_mismatch:')) return null;
  return new AccessRoleMismatchError();
}

/**
 * The refusal a record trigger raised for central reporting (TA025's entry
 * party, TA026's period rule) as the API's own exception, or null. The
 * period's params come from the record the caller was writing. An entry party
 * the author's access no longer gives — a grant withdrawn and committed while
 * the write waited — is refused as for an unknown company, as the API's own
 * scope check would have answered it (phase3 design D7).
 */
export function recordCentralReportingRefusal(e: unknown, period: SingleEntryPeriod): HttpException | null {
  const raised = triggerRaise(e, ['TA025', 'TA026']);
  if (!raised) return null;
  if (raised.sqlstate === 'TA026' && raised.message.startsWith('single_entry_period_conflict:')) {
    const side = sideIn(raised.message);
    return side ? new SingleEntryPeriodConflictError(side, period) : null;
  }
  if (raised.sqlstate === 'TA025' && raised.message.startsWith('entry_party_mismatch:')) {
    return new ResourceNotFoundError('subsidiary_not_found');
  }
  return null;
}
