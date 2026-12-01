import { HttpException } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import type { ApiErrorBody } from '@tonyai/shared-types';
import { describe, expect, it } from 'vitest';
import { errorCodeOf } from '../common/api-error';
import {
  accessTriggerRefusal,
  recordCentralReportingRefusal,
} from './central-reporting-errors';

/** A trigger's RAISE on a model query, framed as Prisma 6's engine reports it. */
const modelQuery = (sqlstate: string, message: string) =>
  new Prisma.PrismaClientUnknownRequestError(
    `Error occurred during query execution: ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlstate}", message: "${message}", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`,
    { clientVersion: 'test' },
  );
/** The same RAISE on a raw query: P2010 with both in `meta`. */
const rawQuery = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError('Raw query failed', { code: 'P2010', clientVersion: 'test', meta: { code, message } });

const bodyOf = (e: HttpException | null) => (e === null ? null : (e.getResponse() as ApiErrorBody));
const period = { category: 'Electricity' as const, reportingYear: 2026, periodValue: 'March' };

describe('accessTriggerRefusal (TA030, phase3 design D1)', () => {
  it('maps an access row of an organisation-wide role to access_role_mismatch, on both framings', () => {
    const message = 'access_role_mismatch: x is a masterkey of the whole organisation and holds no company row (subsidiary y)';
    for (const e of [modelQuery('TA030', message), rawQuery('TA030', message)]) {
      expect(bodyOf(accessTriggerRefusal(e))).toMatchObject({ statusCode: 409, code: 'access_role_mismatch' });
    }
  });

  it('trusts no other SQLSTATE or message, and no longer reads the retired TA024', () => {
    for (const e of [
      modelQuery('TA020', 'access_role_mismatch: x'),
      modelQuery('TA030', 'A super_admin needs a masterkey in its organisation'),
      modelQuery('TA024', 'single_entry_conflict: side=company_users'),
      new Error('access_role_mismatch: x'),
    ]) {
      expect(accessTriggerRefusal(e)).toBeNull();
    }
  });
});

describe('recordCentralReportingRefusal (TA025, TA026)', () => {
  it('maps TA026 to single_entry_period_conflict with the period of the record being written', () => {
    const message = 'single_entry_period_conflict: side=company_users; subsidiary x already holds record y';
    for (const e of [modelQuery('TA026', message), rawQuery('TA026', message)]) {
      const mapped = recordCentralReportingRefusal(e, period);
      expect(errorCodeOf(mapped!)).toBe('single_entry_period_conflict');
      expect(bodyOf(mapped)?.params).toEqual({ side: 'company_users', category: 'Electricity', year: 2026, period: 'March' });
    }
  });

  it("maps TA025's entry party the access no longer gives to an unknown company (a grant withdrawn meanwhile)", () => {
    const message = 'entry_party_mismatch: a record for subsidiary x by y is entered as no party, not the supplied central_reporter';
    for (const e of [modelQuery('TA025', message), rawQuery('TA025', message)]) {
      expect(bodyOf(recordCentralReportingRefusal(e, period))).toMatchObject({ statusCode: 404, code: 'subsidiary_not_found' });
    }
  });

  it('leaves every other refusal to its own mapping', () => {
    for (const e of [
      modelQuery('TA025', 'reporting_entity_fixed: record x'),
      modelQuery('TA025', 'entry_party_fixed: record x'),
      modelQuery('TA025', 'central_reporter_needs_main_entity: the author x'),
      modelQuery('TA026', 'write activity records under READ COMMITTED'),
      modelQuery('TA001', 'single_entry_period_conflict: side=company_users'),
      modelQuery('TA024', 'single_entry_conflict: side=company_users'),
    ]) {
      expect(recordCentralReportingRefusal(e, period)).toBeNull();
    }
  });
});
