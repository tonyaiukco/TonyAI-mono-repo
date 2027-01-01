import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  type ActivityRecordDTO,
  type CalculationResult,
  BULK_SUBMIT_MAX_IDS,
  BULK_UPLOAD_MAX_ROWS,
} from '@tonyai/shared-types';
import { BulkSubmitService } from './bulk-submit.service';
import { CalculationInputError, FactorLibraryConflictError, NoEmissionFactorError } from '../calculations/errors';
import { ActivityRecordsService } from '../activity-records/activity-records.service';
import {
  CalculationStaleError,
  EVIDENCE_REFUSAL_FRAGMENT,
  EvidenceRequiredError,
  PeriodLockedError,
  RecordInBatchError,
  RecordChangedError,
  SUBMIT_ROLE_REFUSAL,
  SubmitAuthorRefusedError,
  SubmitRoleRefusedError,
  VARIANCE_REFUSAL,
  CEILING_VARIANCE_REFUSAL,
  VarianceReasonRequiredError,
} from '../activity-records/errors';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestUser } from '../auth/auth.types';
import { everyCategoryOn } from '../../test/helpers';
import { CategoryNotGrantedError } from '../activity-records/record-scope';

/**
 * The LOOP and its pre-flight are under test, not the gate:
 * `ActivityRecordsService.submit` owns every precondition and has its own
 * suite. What this file holds to account is what the batch does around it —
 * which caller it hands over, which ids it declines to hand over at all, in
 * what order, and what it does with what comes back.
 *
 * Two shapes of assertion are deliberate here, both because their absence was
 * caught by a mutation sweep. **Arguments, not call counts:** forging the role
 * on the call into `submit` passed 921 tests, and that call is where the whole
 * guard chain is handed over. **Values that are not the fixture's defaults:**
 * asserting `periodValue === 'January'` when the fixture's default is
 * `'January'` proves the mapping only by coincidence.
 */
const SNAPSHOT: CalculationResult = {
  category: 'Natural Gas',
  geographyCode: 'UK',
  reportingYear: 2019,
  scope: 1,
  inputValue: 900,
  inputUnit: 'kWh',
  normalizedValue: 900,
  normalizedUnit: 'kWh',
  conversionApplied: false,
  kgCo2e: 165,
  tCo2e: 0.165,
  factorId: 'factor-9',
  factorValue: 0.18,
  factorUnit: 'kgCO2e/kWh',
  methodology: 'location-based',
  source: 'demo',
  version: '2019.1',
};

/** Deliberately nothing like the defaults a lazy assertion would match. */
function record(over: Partial<ActivityRecordDTO> = {}): ActivityRecordDTO {
  return {
    id: 'rec-7',
    subsidiaryId: 'sub-7',
    locationId: 'loc-9',
    reportingYear: 2019,
    reportingPeriod: 'quarterly',
    periodValue: 'Q3',
    category: 'Natural Gas',
    calculation: SNAPSHOT,
    anomalyFlag: true,
    ...over,
  } as ActivityRecordDTO;
}

/** A row as the pre-flight's `select` returns it. */
function candidate(over: Record<string, unknown> = {}) {
  return {
    id: 'a',
    status: 'draft',
    createdBy: 'user-entry',
    reportingYear: 2024,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    ...over,
  };
}

/** A standard user granted `sub-1`, every category ticked unless `categoryGrants` is overridden. */
function standardUser(over: Partial<RequestUser> = {}): RequestUser {
  const accessibleSubsidiaryIds = over.accessibleSubsidiaryIds ?? ['sub-1'];
  return {
    id: 'user-entry',
    email: 'entry@tonyai.local',
    fullName: 'Entry User',
    role: 'standard_user',
    organisationId: 'org-1',
    accessibleSubsidiaryIds,
    categoryGrants: everyCategoryOn(accessibleSubsidiaryIds),
    ...over,
  };
}

function build(rows: Record<string, unknown>[] = [candidate()]) {
  const prisma = {
    activityRecord: { findMany: vi.fn().mockResolvedValue(rows) },
  };
  const records = {
    submit: vi
      .fn()
      .mockImplementation((_user, id: string) => Promise.resolve(record({ id }))),
  };
  const auditRecord = vi.fn();
  const audit = { record: auditRecord, finalize: vi.fn(async (user, entry, close?) => {
    if (close) await close(prisma);
    return auditRecord(user, entry);
  }) };
  const service = new BulkSubmitService(
    prisma as unknown as PrismaService,
    records as unknown as ActivityRecordsService,
    audit as unknown as AuditService,
  );
  return { prisma, records, audit, service };
}

/**
 * A real uuid, because these tests are about its SPELLING. Every other id in
 * this file is a short label like `'a'`; `canonicalUuid` leaves those exactly
 * as written, which is what keeps the rest of the suite passing.
 *
 * Hex LETTERS, and the guard below is not decoration: swapped for a seed-style
 * all-digit id (`2222…0001`), `toUpperCase()` returns the same string and BOTH
 * case tests pass against the unfixed service — measured, not feared. The
 * import's spec and the isolation E2E carry the same warning.
 */
const RECORD_ID = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
/** Mixed case, the spelling a hand-edited request most plausibly carries. */
const MIXED_CASE_ID = 'A0eeBC99-9c0B-4ef8-BB6d-6bb9BD380a11';

const ids = (...v: string[]) => ({ recordIds: v });

/**
 * Runs `body` with `Logger.error` captured, and restores the spy even if it
 * throws — `vitest.config.ts` sets `clearMocks`, which clears CALLS but leaves
 * the implementation installed, so a spy leaked by a throwing test would
 * swallow every later test's logging in this file.
 */
async function captureErrors<T>(
  body: () => Promise<T>,
): Promise<{ result: T; logged: { message: string; trace: unknown }[] }> {
  const logged: { message: string; trace: unknown }[] = [];
  const spy = vi
    .spyOn(Logger.prototype, 'error')
    .mockImplementation((message: unknown, trace?: unknown) => {
      logged.push({ message: String(message), trace });
    });
  try {
    return { result: await body(), logged };
  } finally {
    spy.mockRestore();
  }
}

/** How many times a stack header appears in the one attached trace. */
const stackCount = (trace: unknown, header: string) =>
  String(trace).split(header).length - 1;

beforeEach(() => vi.clearAllMocks());

describe('BulkSubmitService — what it hands to submit', () => {
  it('passes the caller through, untouched, with each id', async () => {
    // The assertion a mutation sweep showed was missing, and the one that
    // matters most: forging `role: 'masterkey'`, widening
    // `accessibleSubsidiaryIds`, or swapping `id` on this call each passed the
    // entire suite. That single call is where the tenant boundary, the author
    // gate and the role gate are all handed over.
    const user = standardUser();
    const { records, service } = build([
      candidate({ id: 'a' }),
      candidate({ id: 'b', periodValue: 'February' }),
    ]);

    await service.submitMany(user, ids('a', 'b'));

    expect(records.submit.mock.calls).toEqual([
      [user, 'a'],
      [user, 'b'],
    ]);
  });

  it('maps every field of a submitted record from the record itself', async () => {
    // Five of these were hardcodable without a single test failing, because
    // the old fixture's values WERE the asserted values.
    const { service } = build();

    const [accepted] = (await service.submitMany(standardUser(), ids('a'))).submitted;

    expect(accepted).toEqual({
      recordId: 'a',
      subsidiaryId: 'sub-7',
      locationId: 'loc-9',
      reportingYear: 2019,
      reportingPeriod: 'quarterly',
      periodValue: 'Q3',
      category: 'Natural Gas',
      tCo2e: 0.165,
      anomalous: true,
    });
  });

  it('reports no figure — not a zero — for a category that is not calculated', async () => {
    const { records, service } = build();
    records.submit.mockResolvedValue(
      record({ id: 'a', calculation: { category: 'Water' } as never }),
    );

    const [accepted] = (await service.submitMany(standardUser(), ids('a'))).submitted;

    expect(accepted.tCo2e).toBeNull();
  });
});

describe('BulkSubmitService — the pre-flight declines what submit would not', () => {
  it('refuses a record someone else created', async () => {
    // `submit` gates only a RESUBMISSION, so a draft is submittable by any
    // colleague who can see the subsidiary. At a thousand ids in one call that
    // is a way to sweep someone's half-finished month into review, where they
    // can no longer edit it and only a reviewer can send it back.
    const { records, service } = build([
      candidate({ id: 'mine' }),
      candidate({ id: 'theirs', createdBy: 'user-colleague' }),
    ]);

    const report = await service.submitMany(standardUser(), ids('mine', 'theirs'));

    expect(report.submitted.map((r) => r.recordId)).toEqual(['mine']);
    // The MESSAGE as well as the code, and deliberately: the panel renders it
    // verbatim under the row, and until this line the sentence was pinned
    // nowhere but `e2e/bulk-submit-refusals.spec.ts` — one spec away from
    // being unowned, at the slowest layer in the suite. The sibling table
    // further down pins the mapped EXCEPTIONS the same way; this is the
    // branch that builds the refusal itself.
    expect(report.failed).toEqual([
      expect.objectContaining({
        recordId: 'theirs',
        code: 'not_author',
        message: 'Someone else created this record.',
      }),
    ]);
    expect(records.submit).toHaveBeenCalledTimes(1);
  });

  it('refuses a masterkey someone else’s draft too — only the author submits (D02)', async () => {
    const { records, service } = build([
      candidate({ id: 'theirs', createdBy: 'user-colleague' }),
    ]);

    const report = await service.submitMany(
      standardUser({ role: 'masterkey' }),
      ids('theirs'),
    );

    expect(report.submitted).toEqual([]);
    expect(report.failed).toEqual([
      expect.objectContaining({ recordId: 'theirs', code: 'not_author' }),
    ]);
    expect(records.submit).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'submitted', 'approved', 'locked', 'voided'])(
    'refuses a %s record — bulk takes drafts only',
    async (status) => {
      // `rejected` most of all: resubmitting reverses a reviewer's decision,
      // and a route that flips a thousand of them at once is a mass-reversal
      // endpoint, which is not what "the other half of an import" means.
      const { records, service } = build([candidate({ id: 'a', status })]);

      const report = await service.submitMany(standardUser(), ids('a'));

      expect(report.failed[0]).toMatchObject({ code: 'not_submittable' });
      expect(report.failed[0].message).toContain(status);
      expect(records.submit).not.toHaveBeenCalled();
    },
  );

  it('scopes the lookup to what the caller can reach', async () => {
    const { prisma, service } = build([]);

    await service.submitMany(
      standardUser({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] }),
      ids('a'),
    );

    expect(prisma.activityRecord.findMany.mock.calls[0][0].where).toMatchObject({
      subsidiaryId: { in: ['sub-1', 'sub-2'] },
    });
  });

  it('preflights inside a standard user\'s record scope: a record of another category answers as not_found, never its status', async () => {
    const { prisma, service } = build([]);
    const user = standardUser({ accessibleSubsidiaryIds: ['sub-1'], categoryGrants: { 'sub-1': ['Electricity'] } });

    const { result: report } = await captureErrors(() => service.submitMany(user, ids('hidden')));

    expect(prisma.activityRecord.findMany.mock.calls[0][0].where).toMatchObject({
      AND: [{ OR: [{ subsidiaryId: 'sub-1', category: { in: ['Electricity'] } }, { subsidiaryId: { in: ['sub-1'] }, createdBy: user.id }] }],
    });
    expect(report.failed).toEqual([expect.objectContaining({ recordId: 'hidden', code: 'not_found' })]);
  });

  it('does not disclose whether an unreachable record exists', async () => {
    // Asserted as a PROPERTY, not against a blocklist of four words: an
    // inaccessible id and an absent one must be byte-identical apart from the
    // id itself, or the endpoint is an existence oracle for another tenant.
    const { service } = build([]);

    const report = await service.submitMany(standardUser(), ids('absent', 'foreign'));

    const [first, second] = report.failed;
    expect({ ...first, recordId: '' }).toEqual({ ...second, recordId: '' });
    expect(first.code).toBe('not_found');
  });

  it('submits in chronological order, whatever order the caller sent', async () => {
    // `submitted` is in COUNTED_STATUSES, so record N's write enters record
    // N+1's anomaly baseline: the verdict is order-dependent WITHIN a batch.
    // December-first would evaluate December against no priors at all and
    // store `anomalyFlag: false` for it. Sorted, the gate is strongest and the
    // outcome is reproducible.
    const { records, service } = build([
      candidate({ id: 'dec', periodValue: 'December' }),
      candidate({ id: 'jan', periodValue: 'January' }),
      candidate({ id: 'prev', periodValue: 'June', reportingYear: 2023 }),
    ]);

    await service.submitMany(standardUser(), ids('dec', 'jan', 'prev'));

    expect(records.submit.mock.calls.map((c) => c[1])).toEqual([
      'prev',
      'jan',
      'dec',
    ]);
  });

  it('de-duplicates, so an id cannot fail against its own success', async () => {
    const { records, service } = build();

    const report = await service.submitMany(standardUser(), ids('a', 'a'));

    expect(records.submit).toHaveBeenCalledTimes(1);
    expect(report.requested).toBe(1);
    expect(report.failed).toEqual([]);
  });

  /**
   * A uuid has more than one spelling and the database returns exactly one.
   * The route's id check is case-insensitive, so an UPPERCASE id passes the
   * DTO and is a valid request — and it used to be answered with "this record
   * does not exist, or it is not yours" about the caller's OWN draft, because
   * the pre-flight keys Prisma's rows (canonical) and looked them up with the
   * caller's raw text.
   *
   * The fixture guard belongs to every test below it.
   */
  it('has a fixture that can tell the two cases apart', () => {
    expect(RECORD_ID).not.toBe(RECORD_ID.toUpperCase());
    expect(MIXED_CASE_ID).not.toBe(RECORD_ID);
    expect(MIXED_CASE_ID.toLowerCase()).toBe(RECORD_ID);
  });

  it.each([
    ['uppercase', RECORD_ID.toUpperCase()],
    ['mixed case', MIXED_CASE_ID],
  ])('submits a record whose id the caller spelled in %s', async (_, spelt) => {
    const { prisma, records, service } = build([candidate({ id: RECORD_ID })]);

    const report = await service.submitMany(standardUser(), ids(spelt));

    // The QUERY, not only the map: the two agreeing on one spelling is the
    // whole point, and asserting the lookup alone left `where.id` free —
    // deleting the clause entirely, or sending `['nope']`, passed the suite.
    expect(prisma.activityRecord.findMany.mock.calls[0][0].where).toMatchObject(
      { id: { in: [RECORD_ID] }, subsidiaryId: { in: ['sub-1'] } },
    );
    expect(records.submit.mock.calls.map((c) => c[1])).toEqual([RECORD_ID]);
    expect(report.failed).toEqual([]);
  });

  it('counts two spellings of one id as one request, in the report and the audit row', async () => {
    const { records, audit, service } = build([candidate({ id: RECORD_ID })]);

    const report = await service.submitMany(
      standardUser(),
      ids(RECORD_ID, RECORD_ID.toUpperCase()),
    );

    // Two spellings are one record. `requested: 2` both reported the caller's
    // own id as `not_found` against its own success a moment earlier, and put
    // that inflated count in the append-only batch row. `received` keeps what
    // was typed, which `requested` alone can no longer show.
    expect(report.requested).toBe(1);
    expect(records.submit).toHaveBeenCalledTimes(1);
    expect(report.failed).toEqual([]);
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      requested: 1,
      received: 2,
      submittedCount: 1,
      failedCount: 0,
    });
  });

  it.each([
    ['not_found', candidate({ id: 'something-else' })],
    ['not_submittable', candidate({ id: RECORD_ID, status: 'approved' })],
    ['not_author', candidate({ id: RECORD_ID, createdBy: 'someone-else' })],
  ])('reports %s against the stored spelling, not the typed one', async (code, row) => {
    const { service } = build([row]);

    const report = await service.submitMany(
      standardUser(),
      ids(RECORD_ID.toUpperCase()),
    );

    // An issue echoing `A0EE…` could not be joined to the record or to its
    // audit rows, which is the whole reason the accepted half echoes stored
    // ids as well.
    expect(report.failed).toEqual([
      { recordId: RECORD_ID, code, message: expect.any(String) },
    ]);
  });

  it('accounts for every id it was given', async () => {
    const { service } = build([candidate({ id: 'a' })]);

    const report = await service.submitMany(standardUser(), ids('a', 'gone'));

    // Every requested id lands in exactly one list — a loop that `break`s
    // instead of `continue`s would violate it while each count looked fine.
    expect(report.submitted.length + report.failed.length).toBe(report.requested);
    expect(report.requested).toBe(2);
  });
});

describe('BulkSubmitService — a role refusal is one 403, and it is recorded', () => {
  it.each(['auditor'] as const)(
    'refuses the whole request for %s',
    async (role) => {
      const { prisma, records, service } = build();

      await expect(
        service.submitMany(standardUser({ role }), ids('a', 'b')),
      ).rejects.toThrow(SUBMIT_ROLE_REFUSAL);
      expect(records.submit).not.toHaveBeenCalled();
      expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    },
  );

  it('writes an audit row for a refused request', async () => {
    // The regression the import already fixed once: its batch row used to be
    // written after the loop, so a seat probing the write surface left no
    // trace at all on an append-only compliance trail.
    const { audit, service } = build();

    await expect(
      service.submitMany(
        standardUser({ role: 'auditor' }),
        ids(RECORD_ID, RECORD_ID.toUpperCase(), 'a'),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(audit.record).toHaveBeenCalledTimes(1);
    // Its counts too, and they were unasserted: this is the row that records
    // a seat probing the write surface, so HOW MUCH it asked for is the part
    // worth keeping. Two spellings of one id and one other, so the
    // de-duplicated count and the typed count cannot be confused.
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      bulk: true,
      refused: true,
      requested: 2,
      received: 3,
    });
  });

  it('lets every authoring role through', async () => {
    for (const role of ['standard_user', 'super_admin', 'masterkey'] as const) {
      const { records, service } = build();
      await service.submitMany(standardUser({ role }), ids('a'));
      expect(records.submit).toHaveBeenCalledTimes(1);
    }
  });
});

describe('BulkSubmitService — every refusal maps to its own code and sentence', () => {
  it.each([
    [new EvidenceRequiredError('Electricity'), 'evidence_required', /evidence file/i],
    [new VarianceReasonRequiredError(), 'variance_reason_required', /variance/i],
    [
      new PeriodLockedError(
        'Reporting period January 2024 is locked — a masterkey must unlock it.',
        { periodValue: 'January', reportingYear: 2024 },
      ),
      'period_locked',
      /locked/i,
    ],
    [new SubmitAuthorRefusedError(false), 'not_author', /only submit activity records you created/i],
    [new SubmitAuthorRefusedError(true), 'not_author', /resubmit/i],
    // Changed by someone else between the batch's read and the record's lock.
    [new RecordChangedError(), 'not_submittable', /reload it and try again/i],
    // K11 (LP4-02 B2): a ConflictException, which the fallbacks below would
    // read as `unexpected` — and a recompute that refused (a 422 or a 400 from
    // the engine) arrives as this class too, never as `not_found`.
    [new CalculationStaleError(), 'calculation_stale', /save the draft again/i],
    // Natural gas v3.1: a 400 as `activity_type_required` is, but its own issue.
    [
      new CalculationInputError('gas_input_confirmation_required', 'Check the invoice and enter the gas as m³.', { shape: 'sm3_ncv' }),
      'gas_input_confirmation_required',
      /check the invoice/i,
    ],
    // inc28-fuel-bulk D9: a ConflictException too — a fuel batch's record is
    // named as one, never `unexpected`.
    [new RecordInBatchError(), 'record_in_batch', /fuel batch/i],
    // calc-refusal-422 (design D2): a library refusal that escapes the
    // wrapper is the same stale issue — never `not_found`, never `unexpected`.
    [
      new NoEmissionFactorError('No emission factor found', { code: 'no_factor' }),
      'calculation_stale',
      /save the draft again/i,
    ],
    [
      new NoEmissionFactorError('Placeholder only', { code: 'placeholder_refused' }),
      'calculation_stale',
      /save the draft again/i,
    ],
    [new FactorLibraryConflictError('ambiguous_factor', 'Two releases claim it'), 'calculation_stale', /save the draft again/i],
    // C8 (LP4-02 B2): an untyped record of a typed category is not committed;
    // its sentence names the remedy.
    [
      new CalculationInputError('activity_type_required', 'A Fuel record must name its activity type. Accepted: diesel.'),
      'not_submittable',
      /must name its activity type/i,
    ],
    [new NotFoundException('Activity record not found'), 'not_found', /does not exist/i],
  ])('%s', async (error, code, messagePattern) => {
    // The MESSAGE is asserted as well as the code: the panel renders it
    // verbatim under the label, so junking it is a user-facing regression the
    // code assertion alone cannot see.
    const { records, service } = build();
    records.submit.mockRejectedValue(error);

    const report = await service.submitMany(standardUser(), ids('a'));

    expect(report.failed[0].code).toBe(code);
    expect(report.failed[0].message).toMatch(messagePattern);
    expect(report.submitted).toEqual([]);
  });

  it('a stale record is one issue: the batch goes on, and nothing is logged as unexpected', async () => {
    const { records, service } = build([candidate({ id: 'a' }), candidate({ id: 'b' })]);
    records.submit.mockImplementation((_user, id: string) =>
      id === 'a' ? Promise.reject(new CalculationStaleError()) : Promise.resolve(record({ id })),
    );
    const { result: report, logged } = await captureErrors(() =>
      service.submitMany(standardUser(), ids('a', 'b')),
    );
    expect(report.failed).toEqual([
      { recordId: 'a', code: 'calculation_stale', message: expect.stringMatching(/save the draft again/i) },
    ]);
    expect(report.submitted.map((r) => r.recordId)).toEqual(['b']);
    expect(logged).toEqual([]);
  });

  it('a draft whose category was withdrawn is refused on its own: it stays a draft, the batch goes on, no whole-request 403', async () => {
    // access-roles / activity-data-entry, "Submitting after the category was
    // withdrawn": `submit` raises CategoryNotGrantedError (a Forbidden) for
    // that record; only a ROLE refusal may abort the request, and the record
    // is reported with the single-record submit's own code.
    const { records, service } = build([candidate({ id: 'a' }), candidate({ id: 'b' })]);
    records.submit.mockImplementation((_user, id: string) =>
      id === 'a' ? Promise.reject(new CategoryNotGrantedError('Fuel')) : Promise.resolve(record({ id })),
    );

    const { result: report } = await captureErrors(() =>
      service.submitMany(standardUser({ categoryGrants: { 'sub-1': ['Electricity'] } }), ids('a', 'b')),
    );

    expect(report.failed.map((f) => f.recordId)).toEqual(['a']);
    expect(report.failed[0].code).toBe('category_not_granted');
    expect(report.failed[0].message).toContain('Fuel');
    expect(report.submitted.map((r) => r.recordId)).toEqual(['b']);
  });

  it('sends an unrecognised Forbidden to `unexpected`, not to `not_author`', async () => {
    // "Anything that is not X is Y" is the shape that goes wrong silently: it
    // would tell a user they do not own a record they wrote.
    const { records, service } = build();
    records.submit.mockRejectedValue(new ForbiddenException('Something else entirely'));

    const report = await service.submitMany(standardUser(), ids('a'));

    expect(report.failed[0].code).toBe('unexpected');
  });

  it('sends an unrecognised Conflict to `unexpected`, not to `period_locked`', async () => {
    const { records, service } = build();
    records.submit.mockRejectedValue(new ConflictException('Something else entirely'));

    const report = await service.submitMany(standardUser(), ids('a'));

    expect(report.failed[0].code).toBe('unexpected');
  });

  it('re-throws a role refusal rather than calling it an authorship problem', async () => {
    const { records, service } = build();
    records.submit.mockRejectedValue(new SubmitRoleRefusedError());

    await expect(service.submitMany(standardUser(), ids('a'))).rejects.toThrow(
      SUBMIT_ROLE_REFUSAL,
    );
  });

  it('reads a validation message that arrives as an array, and does not mistake it for a typed refusal', async () => {
    // `BadRequestException` carries `message` as a string[] when it comes from
    // the validation pipe, and `error.message` is then the useless
    // "Bad Request Exception". The sentence is read whole — but a plain
    // BadRequestException carrying the evidence SENTENCE is not an
    // `EvidenceRequiredError`, so its code is `not_submittable`.
    const { records, service } = build();
    records.submit.mockRejectedValue(
      new BadRequestException([`Category "Fuel" ${EVIDENCE_REFUSAL_FRAGMENT}.`]),
    );

    const report = await service.submitMany(standardUser(), ids('a'));

    expect(report.failed[0]).toMatchObject({
      code: 'not_submittable',
      message: `Category "Fuel" ${EVIDENCE_REFUSAL_FRAGMENT}.`,
    });
  });

  it('classifies by class, not by sentence', async () => {
    // Reverting the mapper to message matching fails every line here: a plain
    // ForbiddenException carrying the role SENTENCE is not re-thrown, a plain
    // ConflictException that says "is locked" is not a lock, and a plain
    // BadRequestException carrying the variance sentence is not that refusal.
    const { records, service } = build([
      candidate({ id: 'a' }),
      candidate({ id: 'b', periodValue: 'February' }),
      candidate({ id: 'c', periodValue: 'March' }),
    ]);
    records.submit
      .mockRejectedValueOnce(new ForbiddenException(SUBMIT_ROLE_REFUSAL))
      .mockRejectedValueOnce(new ConflictException('Reporting period is locked'))
      .mockRejectedValueOnce(new BadRequestException(VARIANCE_REFUSAL));

    const report = await service.submitMany(standardUser(), ids('a', 'b', 'c'));

    expect(report.failed.map((f) => f.code)).toEqual([
      'unexpected',
      'unexpected',
      'not_submittable',
    ]);
  });

  it('refuses an unexpected failure without echoing it back', async () => {
    const { records, service } = build();
    records.submit.mockRejectedValue(
      new Error('connect ECONNREFUSED 10.0.0.5:5432 while running SELECT "secret"'),
    );

    const report = await service.submitMany(standardUser(), ids('a'));

    expect(report.failed[0].code).toBe('unexpected');
    expect(report.failed[0].message).not.toMatch(/ECONNREFUSED|SELECT|10\.0\.0\.5/);
    expect(report.failed[0].message).toMatch(/unchanged/i);
  });

  it('logs ONE line for a batch of unexpected failures, not one per record', async () => {
    // The same shape the importer had: `unexpected` is reached from three
    // places in the mapper, and each one logged the error and its stack. A
    // full batch of the maximum ids is a megabyte of duplicated frames.
    const candidates = Array.from({ length: 50 }, (_, i) =>
      candidate({ id: `rec-${i}` }),
    );
    const { records, service } = build(candidates);
    records.submit.mockRejectedValue(
      Object.assign(new Error('the connection pool timed out'), { code: 'P2024' }),
    );

    const { result: report, logged } = await captureErrors(() =>
      service.submitMany(
        standardUser(),
        ids(...candidates.map((c) => c.id as string)),
      ),
    );

    expect(report.failed).toHaveLength(50);
    expect(report.failed.every((f) => f.code === 'unexpected')).toBe(true);
    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain('bulk submit: 50 records failed unexpectedly');
    expect(logged[0].message).toContain('first: Error P2024: the connection pool timed out');
    expect(logged[0].message).toContain('rec-0, rec-1');
    // ONE stack, COUNTED. `toContain` passes just as happily on fifty.
    expect(stackCount(logged[0].trace, 'Error: the connection pool timed out')).toBe(1);
  });

  it('folds in every mapper branch that falls through to unexpected', async () => {
    // Three of the four sites, one per branch: an unrecognised Forbidden, an
    // unrecognised Conflict, and anything else. The existing tests for the
    // first two assert only the row CODE, so a branch that stopped folding in
    // would be invisible — and each one is a class an operator needs named.
    const { records, service } = build([
      candidate({ id: 'f' }),
      candidate({ id: 'c' }),
      candidate({ id: 'p' }),
    ]);
    records.submit.mockImplementation((_user, id: string) => {
      if (id === 'f') return Promise.reject(new ForbiddenException('Something else'));
      if (id === 'c') return Promise.reject(new ConflictException('Something else'));
      return Promise.reject(new TypeError('records.submit is not a function'));
    });

    const { result: report, logged } = await captureErrors(() =>
      service.submitMany(standardUser(), ids('f', 'c', 'p')),
    );

    expect(report.failed.map((r) => r.code)).toEqual([
      'unexpected',
      'unexpected',
      'unexpected',
    ]);
    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain(
      'bulk submit: 3 records failed unexpectedly (f, c, p)',
    );
    // All three are COUNTED and named by ref; the line describes the first.
    expect(logged[0].message).toContain('first: ForbiddenException: Something else');
  });

  it('logs the batch line even when a role refusal aborts the loop', async () => {
    // `toIssue` rethrows `SUBMIT_ROLE_REFUSAL` rather than mapping it. Without
    // the `finally` the failures before it would leave no trace at all.
    const { records, service } = build([
      candidate({ id: 'a' }),
      candidate({ id: 'b' }),
    ]);
    records.submit.mockImplementation((_user, id: string) =>
      Promise.reject(
        id === 'a'
          ? new Error('driver said no')
          : new SubmitRoleRefusedError(),
      ),
    );

    const logged: string[] = [];
    const spy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((message: unknown) => {
        logged.push(String(message));
      });
    try {
      await expect(
        service.submitMany(standardUser(), ids('a', 'b')),
      ).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      spy.mockRestore();
    }

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('bulk submit: 1 record failed unexpectedly (a)');
  });

  it('keeps one batch per call — the accumulator is not shared between calls', async () => {
    // `BatchFailureLog` is a local because the service is a Nest singleton.
    // Hoisted to a field it would mix two tenants' record ids into one line.
    const { records, service } = build([candidate({ id: 'a' })]);
    records.submit.mockRejectedValue(new Error('driver said no'));

    const { logged } = await captureErrors(async () => {
      await service.submitMany(standardUser(), ids('a'));
      await service.submitMany(standardUser(), ids('a'));
    });

    expect(logged).toHaveLength(2);
    expect(logged[0].message).toContain('bulk submit: 1 record failed unexpectedly (a)');
    expect(logged[1].message).toContain('bulk submit: 1 record failed unexpectedly (a)');
  });

  it('logs nothing at all when every failure is one it understands', async () => {
    const { records, service } = build([
      candidate({ id: 'a' }),
      candidate({ id: 'b', periodValue: 'February' }),
    ]);
    records.submit.mockRejectedValue(
      new PeriodLockedError('Period 2024 January is locked.', { periodValue: 'January', reportingYear: 2024 }),
    );

    const { result: report, logged } = await captureErrors(() =>
      service.submitMany(standardUser(), ids('a', 'b')),
    );

    expect(report.failed.map((f) => f.code)).toEqual([
      'period_locked',
      'period_locked',
    ]);
    expect(logged).toEqual([]);
  });

  it('never logs a pre-flight rejection — those records were never attempted', async () => {
    // `preflight` declines an id before the loop; nothing about it is a defect
    // in this system, so nothing about it belongs at ERROR level.
    const { service } = build([candidate({ id: 'a' })]);

    const { result: report, logged } = await captureErrors(() =>
      service.submitMany(standardUser(), ids('a', 'gone', 'also-gone')),
    );

    expect(report.submitted).toHaveLength(1);
    expect(report.failed.map((f) => f.code)).toEqual(['not_found', 'not_found']);
    expect(logged).toEqual([]);
  });

  it('keeps going past a failure, and says exactly which records moved', async () => {
    const { records, service } = build([
      candidate({ id: 'a', periodValue: 'January' }),
      candidate({ id: 'b', periodValue: 'February' }),
      candidate({ id: 'c', periodValue: 'March' }),
    ]);
    records.submit
      .mockResolvedValueOnce(record({ id: 'a' }))
      .mockRejectedValueOnce(new NotFoundException('gone'))
      .mockResolvedValueOnce(record({ id: 'c' }));

    const report = await service.submitMany(standardUser(), ids('a', 'b', 'c'));

    expect(report.submitted.map((r) => r.recordId)).toEqual(['a', 'c']);
    expect(report.failed[0].recordId).toBe('b');
  });

  it('sends the first period of a new series and holds back the second for its variance reason', async () => {
    // BUG-R2-07: one earlier period is enough for the rule to run, so within
    // ONE batch January's submit is the history February is judged against.
    // Sent February-first on purpose: the order that makes that true is this
    // service's, not the caller's.
    const { records, service } = build([
      candidate({ id: 'feb', periodValue: 'February' }),
      candidate({ id: 'jan', periodValue: 'January' }),
    ]);
    records.submit.mockImplementation(async (_user: unknown, id: string) => {
      if (id === 'feb') throw new VarianceReasonRequiredError();
      return record({ id });
    });

    const report = await service.submitMany(standardUser(), ids('feb', 'jan'));

    expect(records.submit.mock.calls.map((c) => c[1])).toEqual(['jan', 'feb']);
    expect(report.submitted.map((r) => r.recordId)).toEqual(['jan']);
    expect(report.failed).toEqual([
      expect.objectContaining({ recordId: 'feb', code: 'variance_reason_required' }),
    ]);
  });

  it('refuses a ceiling-flagged first period with a message that names the ceiling (BUG-R2-07 tier 3)', async () => {
    // The bulk report carries the server's sentence; its label ("Needs a
    // variance reason") is true for both bases, the sentence must say which.
    const { records, service } = build([candidate({ id: 'jan', periodValue: 'January' })]);
    records.submit.mockRejectedValue(new VarianceReasonRequiredError('ceiling'));

    const report = await service.submitMany(standardUser(), ids('jan'));

    expect(report.failed).toEqual([
      expect.objectContaining({
        recordId: 'jan',
        code: 'variance_reason_required',
        message: CEILING_VARIANCE_REFUSAL,
      }),
    ]);
  });

  it('sends a new series in period order, refusing January for its ceiling and sending February', async () => {
    // January is the first period: its ceiling refuses it. February is judged
    // against history — and with January refused, it is a first period too,
    // so its own ceiling applies; here it is under it and goes through.
    const { records, service } = build([
      candidate({ id: 'feb', periodValue: 'February' }),
      candidate({ id: 'jan', periodValue: 'January' }),
    ]);
    records.submit.mockImplementation(async (_user: unknown, id: string) => {
      if (id === 'jan') throw new VarianceReasonRequiredError('ceiling');
      return record({ id });
    });

    const report = await service.submitMany(standardUser(), ids('feb', 'jan'));

    expect(records.submit.mock.calls.map((c) => c[1])).toEqual(['jan', 'feb']);
    expect(report.submitted.map((r) => r.recordId)).toEqual(['feb']);
    expect(report.failed).toEqual([
      expect.objectContaining({ recordId: 'jan', message: CEILING_VARIANCE_REFUSAL }),
    ]);
  });
});

describe('BulkSubmitService — the audit row', () => {
  it('is written as the CALLER, and counts what happened', async () => {
    // The actor was unasserted, and forging it to `undefined` passed every
    // test — while in production `AuditService` would throw on `user.id`, the
    // catch below would swallow it, and bulk submits would write no batch row
    // at all, silently.
    const user = standardUser();
    const { records, audit, service } = build([
      candidate({ id: 'a' }),
      candidate({ id: 'b', periodValue: 'February' }),
    ]);
    records.submit
      .mockResolvedValueOnce(record({ id: 'a' }))
      .mockRejectedValueOnce(new NotFoundException('gone'));

    await service.submitMany(user, ids('a', 'b'));

    expect(audit.record).toHaveBeenCalledWith(
      user,
      expect.objectContaining({
        action: 'bulk_submit',
        entity: 'activity_record',
        entityId: null,
      }),
    );
  });

  it('names the records it moved, so the per-record rows can be tied to it', async () => {
    const { audit, service } = build([candidate({ id: 'a' })]);

    await service.submitMany(standardUser(), ids('a', 'gone'));

    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      bulk: true,
      requested: 2,
      submittedCount: 1,
      failedCount: 1,
      recordIds: ['a'],
    });
  });

  it('is written even when every record failed', async () => {
    const { records, audit, service } = build();
    records.submit.mockRejectedValue(new NotFoundException('gone'));

    await service.submitMany(standardUser(), ids('a'));

    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({ submittedCount: 0 });
  });

  it('does not take the report down with it', async () => {
    const { audit, service } = build();
    audit.record.mockRejectedValueOnce(new Error('audit_log unavailable'));

    const report = await service.submitMany(standardUser(), ids('a'));

    expect(report.submitted).toHaveLength(1);
  });
});

describe('BulkSubmitService — ids named by an import batch', () => {
  it('records the batch on the audit row, and runs the same gates as a body of ids', async () => {
    const { records, audit, service } = build([candidate({ id: 'a' })]);
    records.submit.mockResolvedValueOnce(record({ id: 'a' }));

    const report = await service.submitIds(standardUser(), ['a'], { batchId: 'batch-1' });

    expect(report.submitted.map((r) => r.recordId)).toEqual(['a']);
    expect(audit.record.mock.calls[0][1]).toMatchObject({
      action: 'bulk_submit',
      diff: { batchId: 'batch-1', submittedCount: 1 },
    });
  });

  it('refuses a role that may not submit, and records which batch it tried', async () => {
    const { audit, service } = build();

    await expect(
      service.submitIds(standardUser({ role: 'auditor' }), [], { batchId: 'batch-1' }),
    ).rejects.toThrow('Your role may not submit activity records');

    expect(audit.record.mock.calls[0][1].diff).toMatchObject({ refused: true, batchId: 'batch-1' });
  });

  it('can carry a whole batch in one request: the two caps stay equal', () => {
    // A batch holds at most BULK_UPLOAD_MAX_ROWS records and its submit is one
    // bulk submit; widening the import cap alone would leave the tail of a
    // large batch unsubmittable from its own button.
    expect(BULK_SUBMIT_MAX_IDS).toBe(BULK_UPLOAD_MAX_ROWS);
  });
});

describe('bulk submit cooperative deadline', () => {
  it('settles a started mutation and returns every unstarted normalized id', async () => {
    const { performance } = await import('node:perf_hooks');
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
    try {
      const { service, records, audit } = build([candidate({ id: 'a' }), candidate({ id: 'b' })]);
      records.submit.mockImplementation(async (_user, id) => { time = 60_000; return record({ id }); });
      const report = await service.submitMany(standardUser(), ids('a', 'b'));
      expect(report.completion).toBe('deadline_exceeded');
      expect(report.submitted.map((r) => r.recordId)).toEqual(['a']);
      expect(report.failed).toEqual([{ recordId: 'b', code: 'not_processed_deadline', message: expect.any(String) }]);
      expect(records.submit).toHaveBeenCalledTimes(1);
      expect(audit.record.mock.calls[0][1].diff).toMatchObject({ completion: 'deadline_exceeded', notProcessedCount: 1, submittedCount: 1, failedCount: 1 });
    } finally { clock.mockRestore(); }
  });
  it('does not disclose preflight results when the deadline expires during the query', async () => {
    const { performance } = await import('node:perf_hooks');
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
    try {
      const { service, prisma, records } = build([]);
      prisma.activityRecord.findMany.mockImplementation(async () => { time = 60_000; return []; });
      const report = await service.submitMany(standardUser(), ids('missing', 'foreign'));
      expect(report.failed.map((r) => r.code)).toEqual(['not_processed_deadline', 'not_processed_deadline']);
      expect(records.submit).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
});
