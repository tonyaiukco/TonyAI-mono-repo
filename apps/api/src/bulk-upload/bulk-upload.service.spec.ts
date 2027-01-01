import { beforeEach, describe, expect, it, vi } from 'vitest';
import ExcelJS from 'exceljs';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ACTIVITY_UNIT_MAX_LENGTH,
  BULK_UPLOAD_MAX_ROWS,
  BULK_UPLOAD_MAX_SIZE_BYTES,
  BULK_UPLOAD_COLUMNS,
  BULK_UPLOAD_MESSAGE_MAX_LENGTH,
  CATEGORIES,
  recordActivityTypesFor,
  type BulkUploadColumn,
  type CalculationResult,
} from '@tonyai/shared-types';
import {
  AUDIT_REASON_MAX_LENGTH,
  BulkUploadService,
} from './bulk-upload.service';
import { QUOTED_FRAGMENTS } from './parse-rows';
import { CALLER_TEXT_QUOTE_MAX_CODE_POINTS } from '../common/caller-text';
import { ActivityRecordsService } from '../activity-records/activity-records.service';
import {
  CreateRoleRefusedError,
  DUPLICATE_RECORD_MESSAGE,
  DuplicateActivityRecordError,
  PeriodLockedError,
  EntityClosedToDataEntryError,
  SLOT_HOLDS_TYPED_MESSAGE,
  SLOT_HOLDS_UNTYPED_MESSAGE,
} from '../activity-records/errors';
import { CalculationInputError, FactorLibraryConflictError, NoEmissionFactorError } from '../calculations/errors';
import { InaccessibleEntityError } from './errors';
import { errorCodeOf, QueryTooBroadError } from '../common/api-error';
import { AuditService } from '../audit/audit.service';
import { blockedUnitReason } from '../calculations/normalization';
import { PrismaService } from '../prisma/prisma.service';
import { StorageObjectTooLargeError, StorageService } from '../storage/storage.service';
import type { StorageIntentsService } from '../storage/storage-intents.service';
import type { RequestUser } from '../auth/auth.types';
import { row as sheetRow, xlsx } from '../../test/xlsx';
import { everyCategoryOn } from '../../test/helpers';
import { assertCategoryGranted } from '../activity-records/record-scope';

// Reporting-entity ids in the one spelling the boundary accepts (hyphenated;
// the DTO lowercases). Hex LETTERS in each, so a case test is never vacuous.
const SUB_1 = 'a1111111-1111-4111-8111-11111111111a';
const SUB_9 = 'a9999999-9999-4999-8999-99999999999a';
const SUB_99 = 'a9999999-9999-4999-8999-9999999999ff';
const LOC_1 = 'b1111111-1111-4111-8111-11111111111b';
const LOC_9 = 'b9999999-9999-4999-8999-99999999999b';
const LOC_A = 'baaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const LOC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const HEADER =
  'subsidiaryId,locationId,reportingYear,reportingPeriod,periodValue,category,activityType,activityValue,activityUnit,varianceReason';

const row = (over: Partial<Record<string, string>> = {}) => {
  const cells = {
    subsidiaryId: SUB_1,
    locationId: '',
    reportingYear: '2024',
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category: 'Electricity',
    activityType: '',
    activityValue: '1200',
    activityUnit: 'kWh',
    varianceReason: '',
    ...over,
  };
  return [
    cells.subsidiaryId,
    cells.locationId,
    cells.reportingYear,
    cells.reportingPeriod,
    cells.periodValue,
    cells.category,
    cells.activityType,
    cells.activityValue,
    cells.activityUnit,
    cells.varianceReason,
  ].join(',');
};

function csvFile(
  lines: string[],
  over: Partial<Express.Multer.File> = {},
): Express.Multer.File {
  const buffer = Buffer.from([HEADER, ...lines].join('\n'));
  return {
    originalname: 'data.csv',
    mimetype: 'text/csv',
    size: buffer.length,
    buffer,
    ...over,
  } as Express.Multer.File;
}

/** `csvFile`, with cp1254 bytes in the free-text cell no vocabulary guards. */
function nonUtf8File(): Express.Multer.File {
  const buffer = Buffer.concat([
    Buffer.from([HEADER, row()].join('\n')),
    Buffer.from([0xd6, 0x6c, 0xe7, 0xfc, 0x6d]),
  ]);
  return {
    originalname: 'data.csv',
    mimetype: 'text/csv',
    size: buffer.length,
    buffer,
  } as Express.Multer.File;
}

const SNAPSHOT: CalculationResult = {
  category: 'Electricity',
  geographyCode: 'TR',
  reportingYear: 2024,
  scope: 2,
  inputValue: 1200,
  inputUnit: 'kWh',
  normalizedValue: 1200,
  normalizedUnit: 'kWh',
  conversionApplied: false,
  kgCo2e: 528,
  tCo2e: 0.528,
  factorId: 'factor-1',
  factorValue: 0.44,
  factorUnit: 'kgCO2e/kWh',
  methodology: 'location-based',
  source: 'demo',
  version: '2024.1',
};

/**
 * A standard user (INC-2.6 §1) granted SUB_1 by default, with every category
 * ticked on each granted company unless `categoryGrants` is overridden — so a
 * case about something else is never narrowed by categories by accident.
 */
function standardUser(over: Partial<RequestUser> = {}): RequestUser {
  const accessibleSubsidiaryIds = over.accessibleSubsidiaryIds ?? [SUB_1];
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

let seq = 0;

function build() {
  const prisma = {
    // The closed companies: none. The named companies' organisation (owner's
    // fourth review of WP8): the caller's, unless a test moves one.
    subsidiary: { findMany: vi.fn().mockImplementation(async (args?: { where?: { id?: { in?: string[] } }; select?: { organisationId?: boolean } }) =>
      args?.select?.organisationId ? (args.where?.id?.in ?? []).map((id) => ({ id, organisationId: 'org-1' })) : []) },
    // The pre-flight's location query is scoped by the access set; by default
    // every location a file names belongs to the first accessible subsidiary,
    // as a template-shaped file's would. The template's own query (no
    // `where.id`) gets none. A test that needs a foreign location overrides it.
    location: {
      findMany: vi.fn().mockImplementation(({ where }: { where?: any }) =>
        Promise.resolve(
          where?.id?.in
            ? where.id.in.map((id: string) => ({ id, subsidiaryId: where.subsidiaryId.in[0] }))
            : [],
        ),
      ),
    },
    importBatch: {
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
    // `create` is spied even though this service never calls it: asserting
    // "the dry run wrote nothing" against a mock that lacks the method only
    // works by accident (the call throws a TypeError, which becomes an
    // `unexpected` row error, which fails a length assertion with a
    // misleading message). With the spy present the assertion says what it
    // means.
    activityRecord: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn() },
    // The batch row and its source file's intent adoption commit together;
    // the transaction client is this same mock.
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const records = {
    previewCreate: vi.fn().mockResolvedValue({
      subsidiaryId: SUB_1,
      locationId: null,
      periodValue: 'January',
      calculation: SNAPSHOT,
      scope: 2,
      verdict: { anomalous: false, priorCount: 0, baseline: null },
    }),
    // ECHOES the dto it was handed, because the real service does
    // (`varianceReason: dto.varianceReason ?? null`). A fixed `null` made the
    // apply path's `warnIfUnsubmittable` untestable AND would have agreed
    // with a defect there: it reads `created.varianceReason`, a different
    // source from the dry-run path's `dto.varianceReason`.
    create: vi.fn().mockImplementation((_user, dto) => {
      seq += 1;
      return Promise.resolve({
        id: `rec-${seq}`,
        calculation: SNAPSHOT,
        anomalyFlag: false,
        periodValue: dto.periodValue,
        varianceReason: dto.varianceReason ?? null,
        activityValue: dto.activityValue,
        activityUnit: dto.activityUnit,
        parameters: dto.parameters ?? null,
      });
    }),
  };
  const auditRecord = vi.fn();
  const audit = { record: auditRecord, finalize: vi.fn(async (user, entry, close?) => {
    if (close) await close(prisma);
    return auditRecord(user, entry);
  }) };
  const storage = {
    upload: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  // The protocol itself runs against real PostgreSQL in
  // test/int/storage-recovery.int.spec.ts; here, which step was asked for.
  const intents = {
    beginUpload: vi.fn().mockResolvedValue('intent-1'),
    adoptUpload: vi.fn().mockResolvedValue(undefined),
    abandonUpload: vi.fn().mockResolvedValue(undefined),
    abandonUnadoptedUpload: vi.fn().mockResolvedValue(undefined),
  };
  const service = new BulkUploadService(
    prisma as unknown as PrismaService,
    records as unknown as ActivityRecordsService,
    audit as unknown as AuditService,
    storage as unknown as StorageService,
    intents as unknown as StorageIntentsService,
  );
  return { prisma, records, audit, storage, intents, service };
}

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

const NOTHING = { dryRun: false };
const DRY = { dryRun: true };

beforeEach(() => {
  seq = 0;
});

describe('BulkUploadService — the dry run writes nothing', () => {
  it('previews every row and creates none', async () => {
    const { records, service } = build();

    const report = await service.import(standardUser(), csvFile([row(), row({ periodValue: 'February' })]), DRY);

    expect(records.previewCreate).toHaveBeenCalledTimes(2);
    // The whole point of the feature, and the whole point of PR 1's seam.
    expect(records.create).not.toHaveBeenCalled();
    expect(report.dryRun).toBe(true);
    expect(report.accepted).toHaveLength(2);
    // No id, because there is no record — not a placeholder id.
    expect(report.accepted.every((a) => a.recordId === null)).toBe(true);
    expect(report.accepted[0].tCo2e).toBe(0.528);
  });

  it('still writes ONE audit row, saying it was a dry run', async () => {
    // `audit_log` is append-only and is the only record that a file was ever
    // pointed at this tenant's inventory. A dry run is still an act.
    const { audit, service } = build();

    await service.import(standardUser(), csvFile([row()]), DRY);

    expect(audit.record).toHaveBeenCalledTimes(1);
    const [, entry] = audit.record.mock.calls[0];
    expect(entry).toMatchObject({
      action: 'bulk_import',
      entity: 'activity_record',
      entityId: null,
    });
    expect(entry.diff).toMatchObject({
      bulk: true,
      dryRun: true,
      acceptedCount: 1,
      rejectedCount: 0,
    });
  });
});

describe('BulkUploadService — applying', () => {
  it('creates one record per row, through the record service', async () => {
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' })]),
      NOTHING,
    );

    expect(records.create).toHaveBeenCalledTimes(2);
    // Never a bulk write: each row must get its own factor snapshot, gates
    // and audit row.
    expect(report.accepted.map((a) => a.recordId)).toEqual(['rec-1', 'rec-2']);
  });

  it('treats a blank locationId as the whole company, not a missing value', async () => {
    const { records, service } = build();

    await service.import(standardUser(), csvFile([row({ locationId: '' })]), NOTHING);

    const [, dto] = records.create.mock.calls[0];
    // Absent, not `''` — an empty string would fail `@MinLength(1)` and
    // refuse every company-level row in the file.
    expect(dto.locationId).toBeUndefined();
  });

  it('passes a location through when the row names one', async () => {
    const { records, service } = build();

    await service.import(standardUser(), csvFile([row({ locationId: LOC_9 })]), NOTHING);

    expect(records.create.mock.calls[0][1].locationId).toBe(LOC_9);
  });
});

describe('BulkUploadService — the invoice number and the supplier (inc28-fuel-bulk D18)', () => {
  const REF_HEADER = `${HEADER},invoiceNo,supplier`;
  const refFile = (lines: string[]) => csvFile([], { buffer: Buffer.from([REF_HEADER, ...lines].join('\n')) });
  const refRow = (over: Partial<Record<string, string>>, invoiceNo: string, supplier: string) => `${row(over)},${invoiceNo},${supplier}`;
  const DIESEL = { category: 'Fuel', activityType: 'diesel', activityValue: '1168', activityUnit: 'litres' };

  it('pins the template import’s limits: 2 MiB and 1,000 rows', () => {
    expect(BULK_UPLOAD_MAX_SIZE_BYTES).toBe(2 * 1024 * 1024);
    expect(BULK_UPLOAD_MAX_ROWS).toBe(1000);
  });

  it('stores both in input as the form does; the rest of the record is the same as without them', async () => {
    const { records, service } = build();
    await service.import(standardUser(), refFile([refRow(DIESEL, ' OZK2025000000123 ', 'Petrol Ofisi'), refRow({ ...DIESEL, periodValue: 'February' }, '', '')]), NOTHING);
    const [[, withRefs], [, without]] = records.create.mock.calls;
    expect(withRefs.input).toEqual({ invoice_no: 'OZK2025000000123', supplier: 'Petrol Ofisi' });
    expect(without.input).toBeUndefined();
    const { input: _a, periodValue: _p1, ...restWith } = withRefs;
    const { input: _b, periodValue: _p2, ...restWithout } = without;
    expect(restWith).toEqual(restWithout);
  });

  it('stores an Electricity row’s supplier as its utility provider', async () => {
    const { records, service } = build();
    await service.import(standardUser(), refFile([refRow({}, 'INV-1', 'Enerjisa')]), NOTHING);
    expect(records.create.mock.calls[0][1].input).toEqual({ invoice_no: 'INV-1', utility_provider: 'Enerjisa' });
  });

  it('imports an earlier template without the columns as before', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);
    expect(report.errors).toEqual([]);
    expect(records.create.mock.calls[0][1].input).toBeUndefined();
  });

  it('refuses a row whose invoice number has 65 characters, naming the column, and reads the other rows', async () => {
    const { records, service } = build();
    const report = await service.import(
      standardUser(),
      refFile([refRow({}, 'X'.repeat(65), ''), refRow({ periodValue: 'February' }, 'X'.repeat(64), ''), refRow({ periodValue: 'March' }, '', 'S'.repeat(201))]),
      NOTHING,
    );
    expect(report.errors.map((e) => [e.row, e.column, e.code])).toEqual([[2, 'invoiceNo', 'invalid'], [4, 'supplier', 'invalid']]);
    // Nothing the caller wrote is quoted back.
    expect(report.errors.every((e) => !e.message.includes('XXXX') && !e.message.includes('SSSS'))).toBe(true);
    expect(records.create).toHaveBeenCalledTimes(1);
    expect(records.create.mock.calls[0][1].input).toEqual({ invoice_no: 'X'.repeat(64) });
  });
});

describe('BulkUploadService — duplicate slots the preview cannot see', () => {
  it('refuses the second row claiming the same slot in one file', async () => {
    // Postgres raises this on the INSERT, so a dry run would otherwise report
    // both rows clean and the apply would return a conflict.
    const { records, service } = build();

    const report = await service.import(standardUser(), csvFile([row(), row()]), DRY);

    expect(report.accepted).toHaveLength(1);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({ row: 3, code: 'duplicate_in_file' });
    expect(records.previewCreate).toHaveBeenCalledTimes(1);
  });

  it('refuses a row whose slot a stored record already holds', async () => {
    const { prisma, records, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([
      {
        subsidiaryId: SUB_1,
        locationId: null,
        reportingYear: 2024,
        reportingPeriod: 'monthly',
        periodValue: 'January',
        category: 'Electricity',
      },
    ]);

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.errors[0]).toMatchObject({ code: 'duplicate_existing' });
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('answers a row outside the user\'s categories as category_not_granted, never as a stored slot (no oracle for hidden records)', async () => {
    const { prisma, records, service } = build();
    // A colleague's Electricity January record holds the slot.
    prisma.activityRecord.findMany.mockResolvedValue([
      {
        subsidiaryId: SUB_1,
        locationId: null,
        reportingYear: 2024,
        reportingPeriod: 'monthly',
        periodValue: 'January',
        category: 'Electricity',
      },
    ]);

    const report = await service.import(standardUser({ categoryGrants: { [SUB_1]: ['Fuel'] } }), csvFile([row()]), DRY);

    expect(report.errors).toEqual([expect.objectContaining({ code: 'category_not_granted', column: 'category' })]);
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('matches the stored slot on the CANONICAL spelling', async () => {
    // The vocabulary is case-insensitive on the way in and exact on the way
    // out. A file saying "january" claims the same slot as a stored "January",
    // and a check on the raw string would miss it.
    const { prisma, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([
      {
        subsidiaryId: SUB_1,
        locationId: null,
        reportingYear: 2024,
        reportingPeriod: 'monthly',
        periodValue: 'January',
        category: 'Electricity',
      },
    ]);

    const report = await service.import(
      standardUser(),
      csvFile([row({ periodValue: '  january ' })]),
      DRY,
    );

    expect(report.errors[0]).toMatchObject({ code: 'duplicate_existing' });
  });

  it('excludes withdrawn records from the slots it considers taken', async () => {
    // The uniqueness index is `WHERE status <> 'voided'` — a withdrawn figure
    // does not hold its slot, and treating it as if it did would refuse the
    // restatement that is meant to replace it.
    const { prisma, service } = build();

    await service.import(standardUser(), csvFile([row()]), DRY);

    const [args] = prisma.activityRecord.findMany.mock.calls[0];
    expect(args.where.status).toEqual({ not: 'voided' });
  });

  it('asks the database once, not once per row', async () => {
    const { prisma, service } = build();

    await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' }), row({ periodValue: 'March' })]),
      DRY,
    );

    expect(prisma.activityRecord.findMany).toHaveBeenCalledTimes(1);
    const [args] = prisma.activityRecord.findMany.mock.calls[0];
    expect(args.where.subsidiaryId).toEqual({ in: [SUB_1] });
    // By the file's own slots — one branch each — not by entity × year.
    expect(args.where.OR.map((b: { periodValue: string }) => b.periodValue)).toEqual(['January', 'February', 'March']);
    expect(args.where).not.toHaveProperty('reportingYear');
  });
});

describe('BulkUploadService — the batch pre-flight', () => {
  it('refuses the WHOLE file when a row names an entity the user cannot reach', async () => {
    const { records, prisma, service } = build();

    await expect(
      service.import(standardUser(), csvFile([row(), row({ subsidiaryId: SUB_99 })]), NOTHING),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Nothing at all happened — not even the row that would have been fine.
    expect(records.create).not.toHaveBeenCalled();
    expect(records.previewCreate).not.toHaveBeenCalled();
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
  });

  it('names the offending rows so the user can find them', async () => {
    const { service } = build();

    await expect(
      service.import(standardUser(), csvFile([row(), row({ subsidiaryId: SUB_99 })]), NOTHING),
    ).rejects.toThrow(/Row\(s\) 3\b/);
  });

  it.each([
    ['no file', undefined, /No file/, 'bulk_file_missing'],
    ['a renamed executable', csvFile([row()], { originalname: 'x.exe' }), /csv or \.xlsx/, 'bulk_file_type'],
    // Unreachable over HTTP (multer answers 413 first), so left uncoded.
    ['an oversized file', csvFile([row()], { size: 99_000_000 }), /larger than/, undefined],
    // cp1254 bytes, which is Excel's plain "CSV" export on a Turkish Windows.
    // A whole-file refusal like the others: an encoding is a property of the
    // file, so there is no such thing as one bad row to report.
    [
      'a file that is not UTF-8',
      nonUtf8File(),
      /not UTF-8 text/,
      'bulk_file_encoding',
    ],
  ])('refuses %s', async (_label, file, pattern, code) => {
    const { service } = build();
    const error = await service
      .import(standardUser(), file as Express.Multer.File | undefined, NOTHING)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toMatch(pattern);
    expect(errorCodeOf(error)).toBe(code);
  });

  it('accepts the MIME type Windows sends for a .csv', async () => {
    // Exact-MIME-matching alone (which is what the evidence module does)
    // rejects an ordinary Excel "Save as CSV" on Windows.
    const { service } = build();
    const file = csvFile([row()], { mimetype: 'application/vnd.ms-excel' });

    const report = await service.import(standardUser(), file, DRY);

    expect(report.accepted).toHaveLength(1);
  });

  it('refuses a file over the row cap without importing any of it', async () => {
    const { records, service } = build();
    const rows = Array.from({ length: 1001 }, (_, i) =>
      row({ periodValue: 'January', reportingYear: String(2000 + (i % 100)) }),
    );

    await expect(
      service.import(standardUser(), csvFile(rows), NOTHING),
    ).rejects.toThrow(/limit is 1000/);
    expect(records.create).not.toHaveBeenCalled();
  });
});

describe('BulkUploadService — a row for a node closed to data entry (inc26-group-tree)', () => {
  const closed = () => new EntityClosedToDataEntryError();

  it("refuses every row naming a closed company for that reason — a repeat of one is not duplicate_in_file (owner's fourth review, P2)", async () => {
    for (const mode of [NOTHING, DRY]) {
      const { prisma, records, service } = build();
      // The caller's closed companies, read once per file.
      prisma.subsidiary.findMany.mockImplementation((async (args?: { where?: { NOT?: unknown; id?: { in?: string[] } }; select?: { organisationId?: boolean } }) =>
        args?.select?.organisationId
          ? (args.where?.id?.in ?? []).map((id) => ({ id, organisationId: 'org-1' }))
          : args?.where?.NOT !== undefined ? [{ id: SUB_1 }] : []) as never);
      const report = await service.import(standardUser(), csvFile([row(), row()]), mode);
      expect(report.errors).toEqual([
        expect.objectContaining({ row: 2, column: null, code: 'entity_closed_to_data_entry', message: closed().message }),
        expect.objectContaining({ row: 3, column: null, code: 'entity_closed_to_data_entry' }),
      ]);
      expect(records.create).not.toHaveBeenCalled();
    }
  });

  it('imports the other two rows and reports the associate row in the record API\'s words', async () => {
    const { records, service } = build();
    records.create
      .mockResolvedValueOnce({ id: 'rec-1', calculation: SNAPSHOT, anomalyFlag: false, varianceReason: null })
      .mockRejectedValueOnce(closed())
      .mockResolvedValueOnce({ id: 'rec-3', calculation: SNAPSHOT, anomalyFlag: false, varianceReason: null });

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' }), row({ periodValue: 'March' })]),
      NOTHING,
    );

    expect(report.accepted.map((a) => a.row)).toEqual([2, 4]);
    expect(report.errors).toEqual([
      expect.objectContaining({ row: 3, column: null, code: 'entity_closed_to_data_entry', message: closed().message }),
    ]);
  });

  it('reports the same row the same way in the dry run, which writes nothing', async () => {
    const { records, service } = build();
    const preview = records.previewCreate.getMockImplementation();
    records.previewCreate.mockImplementation(async (user: never, dto: { periodValue: string }) => {
      if (dto.periodValue === 'February') throw closed();
      return preview!(user, dto);
    });

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' }), row({ periodValue: 'March' })]),
      DRY,
    );

    expect(report.accepted.map((a) => a.row)).toEqual([2, 4]);
    expect(report.errors).toEqual([expect.objectContaining({ row: 3, code: 'entity_closed_to_data_entry' })]);
    expect(records.create).not.toHaveBeenCalled();
  });
});

describe('BulkUploadService — a bad row does not abort the batch', () => {
  it('keeps going, and the report says exactly which rows were written', async () => {
    // No transaction spans the batch, so a partial import is real. A report
    // that said only "failed" would make that a data-integrity incident.
    const { records, service } = build();
    records.create
      .mockResolvedValueOnce({ id: 'rec-1', calculation: SNAPSHOT, anomalyFlag: false, varianceReason: null })
      .mockRejectedValueOnce(new PeriodLockedError('Reporting period February 2024 is locked', { periodValue: 'January', reportingYear: 2024 }))
      .mockResolvedValueOnce({ id: 'rec-3', calculation: SNAPSHOT, anomalyFlag: false, varianceReason: null });

    const report = await service.import(
      standardUser(),
      csvFile([
        row(),
        row({ periodValue: 'February' }),
        row({ periodValue: 'March' }),
      ]),
      NOTHING,
    );

    expect(report.accepted.map((a) => a.row)).toEqual([2, 4]);
    expect(report.accepted.map((a) => a.recordId)).toEqual(['rec-1', 'rec-3']);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({ row: 3, code: 'period_locked' });
  });

  it.each([
    [new NotFoundException('Subsidiary not found'), 'not_found'],
    [new PeriodLockedError('Reporting period January 2024 is locked', { periodValue: 'January', reportingYear: 2024 }), 'period_locked'],
    [new DuplicateActivityRecordError(), 'duplicate_existing'],
    [new BadRequestException('"Michaelmas" is not a period'), 'invalid'],
  ])('maps %s onto a row code', async (error, code) => {
    // By CLASS: the record service throws typed refusals, and rewording any
    // of their sentences changes nothing here. (The two conflicts used to be
    // told apart by their message, and a duplicate once reported as a locked
    // period for a whole release.)
    const { records, service } = build();
    records.create.mockRejectedValueOnce(error);

    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);

    expect(report.errors[0].code).toBe(code);
  });

  it('refuses an unexpected failure without echoing it back', async () => {
    // A raw driver error can carry a query, a path or a column name.
    const { records, service } = build();
    records.create.mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 10.0.0.5:5432 while running SELECT "secret"'),
    );

    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);

    expect(report.errors[0].code).toBe('unexpected');
    expect(report.errors[0].message).not.toMatch(/ECONNREFUSED|SELECT|10\.0\.0\.5/);
  });

  it('logs ONE line for a batch of unexpected failures, not one per row', async () => {
    // Measured: 50 rows carrying a 2,001-character `locationId` wrote 148,542
    // bytes of stderr — fifty Prisma stacks with code frames — which the
    // 1,000-row cap puts near 3 MB for one request, five of which a user may
    // send each minute. The row-level refusal is unchanged; the log is not.
    const { records, service } = build();
    records.create.mockRejectedValue(
      Object.assign(new Error('value too long for the column locationId'), {
        code: 'P2000',
      }),
    );
    // Distinct years, or the in-file duplicate check would refuse rows 2-50
    // before they ever reach `create`.
    const rows = Array.from({ length: 50 }, (_, i) =>
      row({ reportingYear: String(2000 + i) }),
    );

    const { result: report, logged } = await captureErrors(() =>
      service.import(standardUser(), csvFile(rows), NOTHING),
    );

    // Every row still gets its own refusal, with the constant message.
    expect(report.errors).toHaveLength(50);
    expect(report.errors.every((e) => e.code === 'unexpected')).toBe(true);
    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain('bulk import: 50 rows failed unexpectedly');
    expect(logged[0].message).toContain('first: Error P2000: value too long');
    // WHICH rows — spreadsheet numbering, so the header is row 1. Reporting
    // every failure against one row is worse than reporting none.
    expect(logged[0].message).toContain(
      '(2, 3, 4, 5, 6, 7, 8, 9, 10, 11 and 40 more)',
    );
    // ONE stack, COUNTED. `toContain` passes just as happily on fifty.
    expect(stackCount(logged[0].trace, 'Error: value too long')).toBe(1);
  });

  it('logs the batch line even when the Forbidden backstop aborts the import', async () => {
    // The backstop fires only while `accepted.length === 0` — which is exactly
    // the state a run of unexpected failures leaves behind. Without the
    // `finally` the 3-row driver incident would vanish with the throw.
    const { records, service } = build();
    records.create
      .mockRejectedValueOnce(new Error('driver said no'))
      .mockRejectedValueOnce(new Error('driver said no'))
      .mockRejectedValueOnce(new Error('driver said no'))
      .mockRejectedValueOnce(new CreateRoleRefusedError());
    const rows = Array.from({ length: 4 }, (_, i) =>
      row({ reportingYear: String(2000 + i) }),
    );

    const logged: { message: string; trace: unknown }[] = [];
    const spy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((message: unknown, trace?: unknown) => {
        logged.push({ message: String(message), trace });
      });
    try {
      await expect(
        service.import(standardUser(), csvFile(rows), NOTHING),
      ).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      spy.mockRestore();
    }

    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain('bulk import: 3 rows failed unexpectedly');
  });

  it('keeps one batch per import — the accumulator is not shared between calls', async () => {
    // `BatchFailureLog` is a local because the service is a Nest singleton.
    // Hoisted to a field it would mix two tenants' row numbers into one line.
    const { records, service } = build();
    records.create.mockRejectedValue(new Error('driver said no'));

    const { logged } = await captureErrors(async () => {
      await service.import(standardUser(), csvFile([row()]), NOTHING);
      await service.import(standardUser(), csvFile([row()]), NOTHING);
    });

    expect(logged).toHaveLength(2);
    expect(logged[0].message).toContain('bulk import: 1 row failed unexpectedly');
    expect(logged[1].message).toContain('bulk import: 1 row failed unexpectedly');
  });

  it('counts a batch that fails two different ways, and describes the first', async () => {
    // The mixed batch: one accepted row, one refusal it understands, and two
    // unexpected failures of different classes.
    const { records, service } = build();
    records.create
      .mockRejectedValueOnce(new PeriodLockedError('Period 2001 January is locked.', { periodValue: 'January', reportingYear: 2024 }))
      .mockRejectedValueOnce(new Error('driver said no'))
      .mockRejectedValueOnce(new TypeError('records.create is not a function'));
    const rows = Array.from({ length: 4 }, (_, i) =>
      row({ reportingYear: String(2000 + i) }),
    );

    const { result: report, logged } = await captureErrors(() =>
      service.import(standardUser(), csvFile(rows), NOTHING),
    );

    expect(report.accepted).toHaveLength(1);
    expect(report.errors.map((e) => e.code)).toEqual([
      'period_locked',
      'unexpected',
      'unexpected',
    ]);
    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain('bulk import: 2 rows failed unexpectedly (3, 4)');
    // Both are counted and named by row; the line describes the FIRST.
    expect(logged[0].message).toContain('first: Error: driver said no');
    // The mapped refusal is reported, never logged.
    expect(logged[0].message).not.toContain('locked');
  });

  it('folds a dry run’s unexpected failures too — the path `create` never sees', async () => {
    const { records, service } = build();
    records.previewCreate.mockRejectedValue(new Error('preview said no'));

    const { result: report, logged } = await captureErrors(() =>
      service.import(standardUser(), csvFile([row(), row({ reportingYear: '2023' })]), DRY),
    );

    expect(records.create).not.toHaveBeenCalled();
    expect(report.errors).toHaveLength(2);
    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain('bulk import: 2 rows failed unexpectedly (2, 3)');
  });

  it('logs nothing at all when every failure is one it understands', async () => {
    // A closed period or a taken slot is reported, never logged: they are the
    // ordinary answer to an ordinary file, and ERROR level is not for them.
    const { records, service } = build();
    records.create.mockRejectedValue(
      new PeriodLockedError('Period 2024 January is locked.', { periodValue: 'January', reportingYear: 2024 }),
    );

    const { result: report, logged } = await captureErrors(() =>
      service.import(
        standardUser(),
        csvFile([row(), row({ reportingYear: '2023' })]),
        NOTHING,
      ),
    );

    expect(report.errors.map((e) => e.code)).toEqual([
      'period_locked',
      'period_locked',
    ]);
    expect(logged).toEqual([]);
  });

  it('answers the role before the file — an unreadable one still gets the 403', async () => {
    const { service } = build();

    await expect(
      service.import(
        standardUser({ role: 'auditor' }),
        csvFile([row()], { originalname: 'x.exe' }),
        DRY,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a role that may not author records before parsing its file — and audits it', async () => {
    // It used to be refused only by the record service inside the loop, so
    // the 403 was thrown past the audited pre-flight and before the batch row:
    // an auditor's import attempt left no trace at all. A READABLE file on
    // purpose: without the gate, every "not called" below would fail.
    const { audit, prisma, records, service } = build();

    await expect(
      service.import(standardUser({ role: 'auditor' }), csvFile([row()]), DRY),
    ).rejects.toThrow(new ForbiddenException('Your role may not create activity records'));

    expect(records.previewCreate).not.toHaveBeenCalled();
    expect(records.create).not.toHaveBeenCalled();
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0][0]).toMatchObject({ role: 'auditor' });
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      refused: true,
      dryRun: true,
      reason: 'Your role may not create activity records',
    });
  });

  it.each(['auditor'] as const)(
    'refuses a %s even when no row would have reached the record service',
    async (role) => {
      // Every row fails validation, so the loop's own role check never ran and
      // this caller used to get a 200 report instead of a refusal.
      const { service } = build();

      await expect(
        service.import(standardUser({ role }), csvFile([row({ activityValue: 'abc' })]), DRY),
      ).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  it('still rethrows a role refusal the record service raises mid-file as one 403', async () => {
    // A backstop, not the gate — but a thousand identical "forbidden" row
    // errors would still be a worse answer than one 403.
    const { records, service } = build();
    records.previewCreate.mockRejectedValue(new CreateRoleRefusedError());

    await expect(
      service.import(standardUser(), csvFile([row(), row({ periodValue: 'February' })]), DRY),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('does not abort on a Forbidden nobody typed — that row is unexpected, the batch goes on', async () => {
    // The backstop fires on the CLASS. A `ForbiddenException` from elsewhere
    // in the graph is not a role refusal, and re-throwing it would discard the
    // report for every row after it.
    const { records, service } = build();
    records.previewCreate
      .mockRejectedValueOnce(new ForbiddenException('not yours'))
      .mockResolvedValueOnce({
        subsidiaryId: SUB_1,
        locationId: null,
        periodValue: 'February',
        calculation: SNAPSHOT,
        scope: 2,
        verdict: { anomalous: false, priorCount: 0, baseline: null },
      });

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' })]),
      DRY,
    );

    expect(report.errors).toEqual([expect.objectContaining({ row: 2, code: 'unexpected' })]);
    expect(report.accepted.map((a) => a.row)).toEqual([3]);
  });
});

describe('BulkUploadService — warnings', () => {
  it('warns that an anomalous row with no reason cannot then be submitted', async () => {
    // The one thing a dry run can say that validation cannot. Without it a
    // user imports a thousand rows and discovers half are stuck later.
    const { records, service } = build();
    records.previewCreate.mockResolvedValue({
      subsidiaryId: SUB_1,
      locationId: null,
      periodValue: 'January',
      calculation: SNAPSHOT,
      scope: 2,
      verdict: { anomalous: true, priorCount: 3, baseline: 0.1 },
    });

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.accepted).toHaveLength(1);
    // Found by code, not by index: an Electricity row also carries the
    // evidence warning, and indexing would pin the order of two independent
    // rules together.
    expect(
      report.warnings.find((w) => w.code === 'would_block_submit'),
    ).toMatchObject({ row: 2, column: 'varianceReason' });
  });

  it('warns the same way when the row is anomalous against ONE earlier period', async () => {
    // BUG-R2-07: a limited-history flag blocks submit exactly as a full one
    // does, so the dry run has to say so for the second month of a new series.
    const { records, service } = build();
    records.previewCreate.mockResolvedValue({
      subsidiaryId: SUB_1,
      locationId: null,
      periodValue: 'February',
      calculation: SNAPSHOT,
      scope: 2,
      verdict: { anomalous: true, priorCount: 1, baseline: 0.1 },
    });

    const report = await service.import(
      standardUser(),
      csvFile([row({ periodValue: 'February' })]),
      DRY,
    );

    expect(report.accepted).toHaveLength(1);
    expect(
      report.warnings.find((w) => w.code === 'would_block_submit'),
    ).toMatchObject({ row: 2, column: 'varianceReason' });
  });

  it('names the first-period ceiling when the row has no history (BUG-R2-07 tier 3)', async () => {
    // A first period has no baseline to deviate from; "deviates from its
    // baseline" would send the user looking for a history that is not there.
    const { records, service } = build();
    records.previewCreate.mockResolvedValue({
      subsidiaryId: SUB_1,
      locationId: null,
      periodValue: 'January',
      calculation: SNAPSHOT,
      scope: 2,
      verdict: { anomalous: true, priorCount: 0, baseline: null },
    });

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    const warning = report.warnings.find((w) => w.code === 'would_block_submit');
    expect(warning).toMatchObject({ row: 2, column: 'varianceReason' });
    expect(warning?.message).toMatch(/no usable history to compare with and is above the plausibility ceiling/);
    expect(warning?.message).not.toMatch(/baseline/);
  });

  it('keeps the history wording for a history flag', async () => {
    const { records, service } = build();
    records.previewCreate.mockResolvedValue({
      subsidiaryId: SUB_1,
      locationId: null,
      periodValue: 'January',
      calculation: SNAPSHOT,
      scope: 2,
      verdict: { anomalous: true, priorCount: 1, baseline: 0.1 },
    });

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.warnings.find((w) => w.code === 'would_block_submit')?.message).toMatch(
      /deviates from its baseline/,
    );
  });

  it('names the ceiling on an applied import too, from the stored flag', async () => {
    const { records, service } = build();
    records.create.mockResolvedValueOnce({
      id: 'rec-big',
      calculation: SNAPSHOT,
      anomalyFlag: true,
      anomalyBaselinePriorCount: 0,
      anomalyBaselineTCo2e: null,
      periodValue: 'January',
      varianceReason: null,
    });

    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);

    expect(report.warnings.find((w) => w.code === 'would_block_submit')?.message).toMatch(
      /plausibility ceiling/,
    );
  });

  it('stays quiet about a ceiling flag the row explains', async () => {
    const { records, service } = build();
    records.previewCreate.mockResolvedValue({
      subsidiaryId: SUB_1,
      locationId: null,
      periodValue: 'January',
      calculation: SNAPSHOT,
      scope: 2,
      verdict: { anomalous: true, priorCount: 0, baseline: null },
    });

    const report = await service.import(
      standardUser(),
      csvFile([row({ varianceReason: 'New plant; meter read checked' })]),
      DRY,
    );

    expect(report.warnings.find((w) => w.code === 'would_block_submit')).toBeUndefined();
  });

  it('stays quiet when the anomalous row explains itself', async () => {
    const { records, service } = build();
    records.previewCreate.mockResolvedValue({
      subsidiaryId: SUB_1,
      locationId: null,
      periodValue: 'January',
      calculation: SNAPSHOT,
      scope: 2,
      verdict: { anomalous: true, priorCount: 3, baseline: 0.1 },
    });

    const report = await service.import(
      standardUser(),
      csvFile([
        row({
          // Not an evidence-required category: this case asserts the ABSENCE
          // of a warning, so it must not also trip the evidence one.
          category: 'Business Travel',
          activityUnit: 'km',
          varianceReason: 'Second meter commissioned',
        }),
      ]),
      DRY,
    );

    expect(report.warnings).toHaveLength(0);
  });

  it('FLAGS a formula-leading reason and imports it unchanged', async () => {
    // Never neutralise on the way in: an apostrophe stored here would be
    // re-neutralised on the next export and corrupt the text permanently.
    // Never refuse either — "-15% after a line shutdown" leads with `-`.
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ varianceReason: '-15% after a line shutdown' })]),
      NOTHING,
    );

    expect(report.warnings[0]).toMatchObject({ row: 2, code: 'formula_lead' });
    expect(report.accepted).toHaveLength(1);
    expect(records.create.mock.calls[0][1].varianceReason).toBe(
      '-15% after a line shutdown',
    );
  });

  it('reports warnings only for rows that are, or would be, imported', async () => {
    // A warning says what happens before a row "can be submitted", which is
    // noise on a row that will never exist — and counted into the verdict it
    // told a user importing one row of ten that five needed attention.
    const { service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([
        row(), // row 2: imports, and carries the evidence warning
        row({ periodValue: 'February', activityValue: 'abc', varianceReason: '=SUM(A1)' }), // row 3: invalid
      ]),
      DRY,
    );

    expect(report.accepted.map((a) => a.row)).toEqual([2]);
    expect(report.errors.map((e) => [e.row, e.code])).toEqual([[3, 'invalid']]);
    expect(report.warnings.map((w) => [w.row, w.code])).toEqual([[2, 'evidence_required']]);
  });

  it.each([
    ['Mobile Combustion', { category: 'Mobile Combustion', activityType: 'on_road_diesel', activityUnit: 'litres' }],
    ['Fugitive Gas', { category: 'Fugitive Gas', activityUnit: 'standard_cubic_metres' }],
  ])('warns that a %s row needs an evidence file before it can be submitted (K3)', async (_label, fields) => {
    // Every Scope 1–2 category is evidence-required since K3 (2026-11-10);
    // the warning reads the shared list, so these rows carry it as an
    // electricity row does.
    const { service } = build();
    const report = await service.import(standardUser(), csvFile([row(fields)]), DRY);
    expect(report.errors).toEqual([]);
    expect(report.warnings.map((w) => [w.row, w.code])).toEqual([[2, 'evidence_required']]);
  });

  it('omits the evidence warning only for the true zero in a mixed preview', async () => {
    const { service } = build();
    const report = await service.import(standardUser(), csvFile([
      row({ activityValue: '0' }), row({ periodValue: 'February' }),
    ]), DRY);
    expect(report.errors).toEqual([]);
    expect(report.warnings.filter(w => w.code === 'evidence_required').map(w => w.row)).toEqual([3]);
  });

  it('does not warn on a Waste row, which needs no evidence (Scope 3)', async () => {
    const { service } = build();
    const report = await service.import(
      standardUser(),
      csvFile([row({ category: 'Waste', activityUnit: 'tonnes' })]),
      DRY,
    );
    expect(report.warnings.filter((w) => w.code === 'evidence_required')).toEqual([]);
  });

  it('drops a row’s warnings when the preview refuses it', async () => {
    // The measured shape: an electricity row the record service refuses (a
    // period its granularity does not have) AFTER the evidence warning had
    // already been pushed.
    const { records, service } = build();
    records.previewCreate.mockRejectedValueOnce(
      new BadRequestException('"Q5" is not a valid period for a quarterly record.'),
    );

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.errors).toHaveLength(1);
    expect(report.warnings).toEqual([]);
  });

  it('drops a row’s warnings when the write itself refuses it', async () => {
    const { records, service } = build();
    records.create.mockRejectedValueOnce(
      new NoEmissionFactorError(
        'No emission factor found for category "Electricity", geography "TR", year 2019',
      ),
    );

    const report = await service.import(
      standardUser(),
      csvFile([row({ varianceReason: '=1+1' })]),
      NOTHING,
    );

    expect(report.errors[0]).toMatchObject({ row: 2, code: 'no_factor' });
    expect(report.warnings).toEqual([]);
  });
});

describe('BulkUploadService — row validation reaches the real DTO rules', () => {
  it.each([
    ['a negative consumption figure', { activityValue: '-5' }, 'activityValue'],
    ['a category that does not exist', { category: 'Vibes' }, 'category'],
    ['a unit the calc engine does not know', { activityUnit: 'furlongs' }, 'activityUnit'],
    ['a year outside the allowed range', { reportingYear: '1066' }, 'reportingYear'],
  ])('refuses %s', async (_label, over, column) => {
    // Routed through `CreateActivityRecordDto` rather than a bespoke row
    // validator, so the importer cannot drift from what the API accepts.
    const { records, service } = build();

    const report = await service.import(standardUser(), csvFile([row(over)]), NOTHING);

    expect(report.errors[0]).toMatchObject({ code: 'invalid', column });
    expect(records.create).not.toHaveBeenCalled();
  });

  it('refuses a figure past ACTIVITY_VALUE_MAX with its own code — the record API\'s (LP4-02 (33), LP4-04 (35))', async () => {
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ activityValue: '1000000000001' }), row({ periodValue: 'February', activityValue: '1000000000000' })]),
      DRY,
    );

    expect(report.errors).toEqual([
      {
        row: 2,
        column: 'activityValue',
        code: 'activity_value_too_large',
        message: 'activityValue must not be greater than 1000000000000',
      },
    ]);
    // The bound itself is a figure, not a refusal.
    expect(report.accepted.map((a) => [a.row, a.activityValue])).toEqual([[3, 1e12]]);
    expect(records.create).not.toHaveBeenCalled();
  });

  it.each([
    ['the over-bound value listed first', { activityValue: '1000000000001', activityUnit: 'furlongs' }],
    ['another field listed first', { reportingYear: '1066', activityValue: '1000000000001' }],
  ])('keeps invalid when another field is refused too — %s, as the record API answers it', async (_, over) => {
    const { service } = build();

    const report = await service.import(standardUser(), csvFile([row(over)]), DRY);

    expect(report.errors[0]).toMatchObject({ code: 'invalid' });
  });

  it('keeps invalid for a row whose first refusal is another field, even with an over-bound value', async () => {
    // The row carries ONE error; it is the first failure's, and its code
    // must not borrow the value's.
    const { service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ reportingYear: '1066', activityValue: '1000000000001' })]),
      DRY,
    );

    expect(report.errors[0]).toMatchObject({ code: 'invalid', column: 'reportingYear' });
  });

  it('refuses a blank consumption cell rather than importing a zero', async () => {
    // The defect this importer exists to avoid: `Number('')` is 0, and a zero
    // is a REPORTED quantity that enters the inventory.
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ activityValue: '' })]),
      NOTHING,
    );

    expect(report.errors[0]).toMatchObject({
      code: 'invalid',
      column: 'activityValue',
    });
    expect(records.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Everything below closes a mutation that survived the first review.
// ---------------------------------------------------------------------------

describe('BulkUploadService — the figures that reach the write', () => {
  it('writes the cell values, unchanged', async () => {
    // `activityValue * 2` in the row mapper passed all 68 tests: `2400` still
    // satisfies `@Min(0)`, and `create` is mocked, so every emissions figure
    // in the file could be doubled on its way into the inventory with CI
    // green. In a product whose CLAUDE.md calls wrong numbers a liability, this
    // is the assertion that has to exist.
    const { records, service } = build();

    await service.import(
      standardUser(),
      csvFile([
        row({
          locationId: LOC_9,
          reportingYear: '2023',
          reportingPeriod: 'quarterly',
          periodValue: 'Q3',
          category: 'Natural Gas',
          activityValue: '1234.5',
          activityUnit: 'm3',
          varianceReason: 'Boiler replaced',
        }),
      ]),
      NOTHING,
    );

    expect(records.create.mock.calls[0][1]).toMatchObject({
      subsidiaryId: SUB_1,
      locationId: LOC_9,
      reportingYear: 2023,
      reportingPeriod: 'quarterly',
      periodValue: 'Q3',
      category: 'Natural Gas',
      activityValue: 1234.5,
      activityUnit: 'm3',
      varianceReason: 'Boiler replaced',
    });
  });

  it('reports the whole identity of an accepted row', async () => {
    // A preview that carried only `{row, tCo2e}` would force the browser to
    // re-parse the file to name the entity — a second implementation of row
    // semantics.
    const { service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ periodValue: '  january ' })]),
      DRY,
    );

    expect(report.accepted[0]).toEqual({
      row: 2,
      recordId: null,
      subsidiaryId: SUB_1,
      locationId: null,
      reportingYear: 2024,
      reportingPeriod: 'monthly',
      // The CANONICAL spelling the server will store, not the file's.
      periodValue: 'January',
      category: 'Electricity',
      // Part of the row's identity since K1; an untyped category names none.
      activityType: null,
      // What the server read and will store (D15) — the number, not the text.
      activityValue: 1200,
      activityUnit: 'kWh',
      parameters: null,
      // The company the record reports for: here its own (WP8).
      reportedBySubsidiaryId: SUB_1,
      tCo2e: 0.528,
      anomalous: false,
    });
  });

  it('reports no figure — not a zero — for a category that is not calculated', async () => {
    // Water is tracked by invoice and never calculated. `0` would be a
    // REPORTED quantity entering the inventory.
    const { records, service } = build();
    const uncalculated = {
      category: 'Water',
      reportingYear: 2024,
      inputValue: 100,
      inputUnit: 'm3',
    } as unknown as CalculationResult;
    records.create.mockResolvedValueOnce({
      id: 'rec-water',
      calculation: uncalculated,
      anomalyFlag: false,
      periodValue: 'January',
      varianceReason: null,
    });

    const report = await service.import(
      standardUser(),
      csvFile([row({ category: 'Water', activityUnit: 'm3' })]),
      NOTHING,
    );

    expect(report.accepted[0].tCo2e).toBeNull();
  });
});

describe('BulkUploadService — the slot key is the whole key', () => {
  it('lets two locations report the same period and category', async () => {
    // Dropping `locationId` from the key survived every duplicate test,
    // because they all used `locationId: null`. The defect it hides: a second
    // site's consumption silently refused as a duplicate and dropped from the
    // inventory.
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ locationId: LOC_A }), row({ locationId: LOC_B })]),
      NOTHING,
    );

    expect(report.errors).toHaveLength(0);
    expect(records.create).toHaveBeenCalledTimes(2);
  });

  it('does not treat a site record as taking the whole company’s slot', async () => {
    const { prisma, records, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([
      {
        subsidiaryId: SUB_1,
        locationId: LOC_A,
        reportingYear: 2024,
        reportingPeriod: 'monthly',
        periodValue: 'January',
        category: 'Electricity',
      },
    ]);

    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);

    expect(report.errors).toHaveLength(0);
    expect(records.create).toHaveBeenCalledTimes(1);
  });
});

describe('BulkUploadService — an id is accepted in one spelling, in either case', () => {
  // Postgres and Prisma resolve `{…}`, `urn:uuid:…` and the unhyphenated form
  // of a uuid, and the importer once folded all of them onto the stored
  // spelling (#113) — a hand-measured grammar table, a probe to keep it honest
  // and a rewrite of the caller's cells, for spellings nobody types: every id
  // the system shows is hyphenated. The boundary now accepts the hyphenated
  // shape, lowercases it, and refuses the rest on the row.
  const SUB = 'a1111111-1111-4111-8111-1111111111aa';
  /** Hex LETTERS: an all-digit id makes the case tests vacuous. */
  const LOC = '09ed17d3-aef5-4da2-89c1-3b001ac50e94';
  const OTHER_LOC = '09ed17d3-aef5-4da2-89c1-3b001ac50e95';
  const FOREIGN = 'f0000000-0000-4000-8000-00000000000f';
  const MISSPELT = [
    ['braced', `{${LOC}}`],
    ['urn', `urn:uuid:${LOC}`],
    ['unhyphenated', LOC.replace(/-/g, '')],
    ['mis-grouped', '09ed17d3a-ef5-4da2-89c1-3b001ac50e94'],
  ] as const;
  const entry = () => standardUser({ accessibleSubsidiaryIds: [SUB] });
  const stored = (locationId: string | null) => ({
    subsidiaryId: SUB,
    locationId,
    reportingYear: 2024,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category: 'Electricity',
  });

  it('claims ONE slot for the two cases of the same location', async () => {
    const { records, service } = build();

    const report = await service.import(
      entry(),
      csvFile([LOC, LOC.toUpperCase()].map((locationId) => row({ subsidiaryId: SUB, locationId }))),
      DRY,
    );

    expect(report.accepted).toHaveLength(1);
    expect(report.errors.map((e) => e.code)).toEqual(['duplicate_in_file']);
    expect(records.previewCreate).toHaveBeenCalledTimes(1);
  });

  it('keeps two DIFFERENT ids in two slots', async () => {
    const { records, service } = build();

    const report = await service.import(
      entry(),
      csvFile([
        row({ subsidiaryId: SUB, locationId: LOC.toUpperCase() }),
        row({ subsidiaryId: SUB, locationId: OTHER_LOC }),
      ]),
      NOTHING,
    );

    expect(report.errors).toHaveLength(0);
    expect(records.create).toHaveBeenCalledTimes(2);
  });

  it.each(MISSPELT)('refuses a %s locationId on its own row, naming the column', async (_label, locationId) => {
    const { records, service } = build();

    const report = await service.import(
      entry(),
      csvFile([row({ subsidiaryId: SUB, locationId }), row({ subsidiaryId: SUB, periodValue: 'February' })]),
      DRY,
    );

    expect(report.errors).toEqual([
      expect.objectContaining({ row: 2, column: 'locationId', code: 'invalid' }),
    ]);
    // The good row is unaffected, and the bad id never reached the service.
    expect(report.accepted.map((a) => a.row)).toEqual([3]);
    expect(records.previewCreate).toHaveBeenCalledTimes(1);
  });

  it.each(MISSPELT)('refuses a %s subsidiaryId on its own row — a typo is not a foreign entity', async (_label, spelt) => {
    // The spelling of the caller's OWN subsidiary. Refusing the whole file
    // with "does not exist or is not yours" would be wrong and unfindable.
    const subsidiaryId = spelt.replace(LOC, SUB).replace(LOC.replace(/-/g, ''), SUB.replace(/-/g, ''));
    const { audit, prisma, records, service } = build();

    const report = await service.import(entry(), csvFile([row({ subsidiaryId })]), DRY);

    expect(report.errors).toEqual([
      expect.objectContaining({ row: 2, column: 'subsidiaryId', code: 'invalid' }),
    ]);
    expect(records.previewCreate).not.toHaveBeenCalled();
    // Never sent to Postgres: a non-uuid in an `IN` list is a P2023, and that
    // query runs outside every catch.
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    // A dry run that ran to completion: one batch row, not a refusal.
    expect(audit.record.mock.calls[0][1].diff).not.toHaveProperty('refused');
  });

  it('matches a stored slot the file spells in the other case', async () => {
    const { prisma, records, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([stored(LOC)]);

    const report = await service.import(
      entry(),
      csvFile([row({ subsidiaryId: SUB.toUpperCase(), locationId: LOC.toUpperCase() })]),
      DRY,
    );

    expect(report.errors.map((e) => e.code)).toEqual(['duplicate_existing']);
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('reports the stored spelling back, asks the database for it, and persists it', async () => {
    const { prisma, records, service } = build();

    const report = await service.import(
      entry(),
      csvFile([row({ subsidiaryId: SUB.toUpperCase(), locationId: LOC.toUpperCase() })]),
      NOTHING,
    );

    expect(report.accepted[0]).toMatchObject({ subsidiaryId: SUB, locationId: LOC });
    expect(prisma.activityRecord.findMany.mock.calls[0][0].where.subsidiaryId).toEqual({
      in: [SUB],
    });
    expect(records.create.mock.calls[0][1]).toMatchObject({ subsidiaryId: SUB, locationId: LOC });
  });

  it('refuses the WHOLE file for a foreign entity id, in either case — and only for an id', async () => {
    for (const foreign of [FOREIGN, FOREIGN.toUpperCase()]) {
      const { records, service } = build();
      await expect(
        service.import(
          entry(),
          csvFile([row({ subsidiaryId: SUB }), row({ subsidiaryId: foreign, periodValue: 'February' })]),
          DRY,
        ),
      ).rejects.toBeInstanceOf(InaccessibleEntityError);
      expect(records.previewCreate).not.toHaveBeenCalled();
    }

    // A foreign id in a spelling the boundary does not accept is never
    // resolved at all: it is a row error like any other typo, and nothing
    // about it is looked up.
    const { prisma, service } = build();
    const report = await service.import(entry(), csvFile([row({ subsidiaryId: `{${FOREIGN}}` })]), DRY);
    expect(report.errors).toEqual([
      expect.objectContaining({ row: 2, column: 'subsidiaryId', code: 'invalid' }),
    ]);
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
  });

  it('takes a padded id cell, and asks the database for one entity once however it is cased', async () => {
    const { prisma, service } = build();

    const report = await service.import(
      entry(),
      csvFile([
        row({ subsidiaryId: ` ${SUB} ` }),
        row({ subsidiaryId: SUB.toUpperCase(), periodValue: 'February' }),
      ]),
      DRY,
    );

    expect(report.errors).toHaveLength(0);
    expect(report.accepted.map((a) => a.subsidiaryId)).toEqual([SUB, SUB]);
    expect(prisma.activityRecord.findMany.mock.calls[0][0].where.subsidiaryId).toEqual({
      in: [SUB],
    });
  });

  it('does not let a blank location collide with a named one, or be refused as misspelt', async () => {
    // A blank `locationId` means the whole company. It is not an id, and the
    // shape rule must not turn every company-level row into an error.
    const { records, service } = build();

    const report = await service.import(
      entry(),
      csvFile([row({ subsidiaryId: SUB }), row({ subsidiaryId: SUB, locationId: LOC })]),
      DRY,
    );

    expect(report.errors).toHaveLength(0);
    expect(records.previewCreate).toHaveBeenCalledTimes(2);
  });
});

describe('BulkUploadService — the audit row tells the truth', () => {
  it('says an apply was an apply, and counts it', async () => {
    // Hardcoding `dryRun: true` in the diff survived every test: only the dry
    // run's audit row was ever asserted. An append-only trail claiming "dry
    // run" for a batch that wrote records is a compliance defect.
    const { audit, service } = build();

    await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' }), row({ activityValue: 'x' })]),
      NOTHING,
    );

    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      bulk: true,
      dryRun: false,
      fileName: 'data.csv',
      totalRows: 3,
      acceptedCount: 2,
      rejectedCount: 1,
    });
  });

  it('records a refusal that never reached the loop', async () => {
    // The event most worth keeping used to leave no trace at all: the batch
    // row was written after a loop the refusal prevented.
    const { audit, records, service } = build();

    await expect(
      service.import(standardUser(), csvFile([row({ subsidiaryId: SUB_99 })]), NOTHING),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(records.create).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({ refused: true });
  });

  it('truncates a filename rather than storing it whole', async () => {
    // Caller-controlled, ~16 KB of it allowed by busboy, routinely carrying a
    // person's name, into a table with no delete path.
    const { audit, service } = build();
    const long = `${'n'.repeat(4000)}.csv`;

    await service.import(standardUser(), csvFile([row()], { originalname: long }), DRY);

    expect(
      (audit.record.mock.calls[0][1].diff as { fileName: string }).fileName.length,
    ).toBe(255);
  });

  it('still returns the report when the batch audit row cannot be written', async () => {
    // By then the records exist. Throwing would hand the caller a 500 with no
    // report — a partial import nobody can enumerate, which is precisely what
    // this module's design exists to prevent.
    const { audit, service } = build();
    audit.record.mockRejectedValueOnce(new Error('audit_log unavailable'));

    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);

    expect(report.accepted).toHaveLength(1);
    expect(report.accepted[0].recordId).toBe('rec-1');
  });
});

describe('BulkUploadService — the remaining refusals', () => {
  it('reports a missing emission factor as its own thing, not as an access problem', async () => {
    // The archetypal use of this feature: importing 2019 history for a
    // category whose factors start in 2021. Reported as `not_found` it told
    // the user they had a permissions problem.
    const { records, service } = build();
    records.create.mockRejectedValueOnce(
      new NoEmissionFactorError(
        'No emission factor found for category "Electricity", geography "TR", year 2019',
      ),
    );

    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);

    expect(report.errors[0]).toMatchObject({ code: 'no_factor' });
    expect(report.errors[0].message).toMatch(/emission factor/i);
  });

  it('warns that an evidence-required category cannot be submitted after import', async () => {
    const { service } = build();

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.warnings.find((w) => w.code === 'evidence_required')).toMatchObject({
      row: 2,
      column: 'category',
    });
  });

  it('reports a BLANK reporting entity on its own row, not as a foreign one', async () => {
    // One empty cell in row 400 used to refuse all 1,000 rows, saying the
    // entity "does not exist or is not yours" — wrong, and unfindable.
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ subsidiaryId: '' })]),
      NOTHING,
    );

    expect(report.accepted).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({ row: 3, code: 'invalid' });
    expect(records.create).toHaveBeenCalledTimes(1);
  });

  it('keeps an out-of-range year away from the database', async () => {
    // `strictNumber` accepts any digit string and this query runs OUTSIDE the
    // per-row try/catch, so `99999999999` used to reach Prisma as an INT4
    // conversion error — a 500 with no report and no audit row, from one cell.
    const { prisma, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ reportingYear: '99999999999' })]),
      NOTHING,
    );

    // Out of range, so it never enters the `in` list — and with no usable
    // year the pre-check skips the query entirely rather than sending one it
    // knows matches nothing.
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    expect(report.errors[0]).toMatchObject({ code: 'invalid', column: 'reportingYear' });
  });

  it('refuses a file that is only a header', async () => {
    const { service } = build();
    await expect(
      service.import(standardUser(), csvFile([]), NOTHING),
    ).rejects.toThrow(/no data rows/);
    await expect(service.import(standardUser(), csvFile([]), NOTHING)).rejects.toMatchObject({
      response: { code: 'bulk_no_rows' },
    });
  });

  it('accepts a spreadsheet whatever type the browser claims it is', async () => {
    // The extension is the gate; the declared MIME type is advisory, because
    // it is client-controlled and browsers disagree about spreadsheets.
    const { service } = build();

    for (const mimetype of ['application/octet-stream', 'text/x-csv', '']) {
      const report = await service.import(
        standardUser(),
        csvFile([row()], { mimetype }),
        DRY,
      );
      expect(report.accepted).toHaveLength(1);
    }
  });

  it('refuses anything that is not a spreadsheet, whatever type it claims', async () => {
    const { service } = build();
    await expect(
      service.import(
        standardUser(),
        csvFile([row()], { originalname: 'payload.exe', mimetype: 'text/csv' }),
        DRY,
      ),
    ).rejects.toThrow(/csv or \.xlsx/);
  });

  it('tolerates a space after a comma in a hand-edited file', async () => {
    // `sub-1 ,,2024,…` refused the WHOLE file with "does not exist or is not
    // yours" if any one of the three `.trim()` calls was dropped — and
    // dropping only one of them makes `storedKeys` silently stop matching.
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ subsidiaryId: ` ${SUB_1} ` })]),
      NOTHING,
    );

    expect(report.errors).toHaveLength(0);
    expect(records.create.mock.calls[0][1].subsidiaryId).toBe(SUB_1);
  });
});

describe('BulkUploadService — a dry run touches no write API at all', () => {
  it('calls neither the record service nor Prisma to write', async () => {
    const { prisma, records, service } = build();

    await service.import(standardUser(), csvFile([row(), row({ periodValue: 'March' })]), DRY);

    expect(records.create).not.toHaveBeenCalled();
    // Explicit, rather than relying on the mock lacking the method: without a
    // spy a stray write throws a TypeError that the row catch turns into an
    // `unexpected` error, and the suite fails for the wrong reason.
    expect(prisma.activityRecord.create).not.toHaveBeenCalled();
  });
});

/** Two tenants in one database, so an unscoped query has something to leak. */
const ALL_SUBSIDIARIES = [
  { id: SUB_1, legalName: 'Mine Ltd.', tradingName: null, geographyCode: 'TR' },
  { id: SUB_9, legalName: 'Other Tenant Ltd.', tradingName: null, geographyCode: 'UK' },
];
const ALL_LOCATIONS = [
  { id: LOC_1, subsidiaryId: SUB_1, name: 'My Site', geographyCode: 'TR' },
  { id: LOC_9, subsidiaryId: SUB_9, name: 'Their Site', geographyCode: 'UK' },
];

/** Everything the reference sheet of a generated template says. */
async function referenceTextOf(buffer: Buffer): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheet = workbook.worksheets[1];
  const lines: string[] = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell) =>
      cells.push(String(cell.value ?? '')),
    );
    lines.push(cells.join(' | '));
  });
  return lines.join('\n');
}

describe('BulkUploadService — the template', () => {
  /** Filters like a real database would, so an unscoped query returns BOTH. */
  function twoTenants(prisma: ReturnType<typeof build>['prisma']): void {
    prisma.subsidiary.findMany.mockImplementation(
      ({ where }: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          ALL_SUBSIDIARIES.filter((s) => where?.id?.in?.includes(s.id) ?? true),
        ),
    );
    prisma.location.findMany.mockImplementation(
      ({ where }: { where?: { subsidiaryId?: { in?: string[] } } }) =>
        Promise.resolve(
          ALL_LOCATIONS.filter(
            (l) => where?.subsidiaryId?.in?.includes(l.subsidiaryId) ?? true,
          ),
        ),
    );
  }

  it('names only what this caller can reach — asserted on the FILE', async () => {
    // Asserting the `where` of `calls[0]` proved only the shape of one query.
    // A mutant that kept that query untouched and merged a SECOND, unscoped
    // one passed all 53 service tests, handing every user an XLSX naming
    // every subsidiary and location in the database — the quietest possible
    // tenant leak, in a file people email around. The bytes are the only
    // assertion that survives that.
    const { prisma, service } = build();
    twoTenants(prisma);

    const text = await referenceTextOf(
      await service.template(standardUser({ accessibleSubsidiaryIds: [SUB_1] })),
    );

    expect(text).toContain(SUB_1);
    expect(text).toContain('Mine Ltd.');
    expect(text).toContain('My Site');
    expect(text).not.toContain(SUB_9);
    expect(text).not.toContain('Other Tenant Ltd.');
    expect(text).not.toContain('Their Site');
  });

  it('drops a location whose parent this caller cannot reach', async () => {
    // Defence in depth inside the builder: even handed a foreign location it
    // renders none, because it walks subsidiaries and looks locations up
    // under them.
    const { prisma, service } = build();
    prisma.subsidiary.findMany.mockResolvedValue([ALL_SUBSIDIARIES[0]]);
    prisma.location.findMany.mockResolvedValue(ALL_LOCATIONS);

    const text = await referenceTextOf(await service.template(standardUser()));

    expect(text).toContain('My Site');
    expect(text).not.toContain('Their Site');
  });

  it('scopes both queries to the accessible set, and to the nodes that hold records (inc26-group-tree)', async () => {
    const { prisma, service } = build();

    await service.template(standardUser({ accessibleSubsidiaryIds: [SUB_1] }));

    // Neither a sector group nor an associate is offered, nor an associate's facility.
    const open = { nodeType: { not: 'sector_group' }, control: 'controlled' };
    expect(prisma.subsidiary.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [SUB_1] },
      ...open,
    });
    expect(prisma.location.findMany.mock.calls[0][0].where).toEqual({
      subsidiaryId: { in: [SUB_1] },
      subsidiary: open,
    });
  });

  it('returns a workbook the importer can read back', async () => {
    const { prisma, service } = build();
    prisma.subsidiary.findMany.mockResolvedValue([
      {
        id: SUB_1,
        legalName: 'Sub One',
        tradingName: null,
        geographyCode: 'TR',
      },
    ]);

    const buffer = await service.template(standardUser());

    // Magic bytes: a real .xlsx is a zip, and a caller that got JSON here
    // would find out only when Excel refused the download.
    expect(buffer.subarray(0, 2).toString()).toBe('PK');
    expect(buffer.length).toBeGreaterThan(1000);
  });

  it('describes natural gas by the rule in force', async () => {
    const { records, service } = build();
    expect(await referenceTextOf(await service.template(standardUser()))).not.toContain('corrected_cubic_metres, standard_cubic_metres');
    Object.assign(records, { gasRule: 'v3.1' });
    expect(await referenceTextOf(await service.template(standardUser()))).toContain('corrected_cubic_metres, standard_cubic_metres');
  });

  it('writes nothing', async () => {
    const { prisma, records, audit, service } = build();

    await service.template(standardUser());

    expect(records.create).not.toHaveBeenCalled();
    expect(prisma.activityRecord.create).not.toHaveBeenCalled();
    // No audit row either: a download is not a mutation, and audit_log has no
    // correction path for rows written on a read.
    expect(audit.record).not.toHaveBeenCalled();
  });
});

describe('BulkUploadService — what the UAT-prep review passes found', () => {
  it.each(['standard_user', 'super_admin', 'masterkey'] as const)('lets a %s through the role gate', async (role) => {
    // The gate is the record service's own rule. Narrowing it to one role
    // passed every test until this one.
    const { audit, service } = build();

    const report = await service.import(standardUser({ role }), csvFile([row()]), DRY);

    expect(report.accepted).toHaveLength(1);
    expect(audit.record.mock.calls[0][1].diff).not.toHaveProperty('refused');
  });

  it('states the entity refusal as its reason alone', async () => {
    // The panel prints "Nothing was imported." under every whole-file refusal;
    // the sentence saying it as well put it on screen twice.
    const { service } = build();

    await expect(
      service.import(standardUser(), csvFile([row(), row({ subsidiaryId: SUB_99 })]), NOTHING),
    ).rejects.toThrow(
      new BadRequestException(
        'Row(s) 3 name a reporting entity that does not exist or is not yours.',
      ),
    );
  });

  it('neither leaks a refused row’s warning into the next row nor repeats one', async () => {
    const { service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([
        row(),
        row({ periodValue: 'February', activityValue: 'abc', varianceReason: '=SUM(A1)' }),
        row({ periodValue: 'March' }),
      ]),
      DRY,
    );

    expect(report.accepted.map((a) => a.row)).toEqual([2, 4]);
    expect(report.warnings.map((w) => [w.row, w.code])).toEqual([
      [2, 'evidence_required'],
      [4, 'evidence_required'],
    ]);
  });

  it.each([[''], [null], [undefined], [0]])(
    'refuses a non-boolean dryRun (%s) instead of importing',
    async (value) => {
      // The DTO makes it a boolean over HTTP. Every other caller used to reach a
      // branch that writes records whenever the flag is not truthy.
      const { audit, records, service } = build();

      const error = await service
        .import(standardUser(), csvFile([row()]), { dryRun: value as unknown as boolean })
        .catch((e: unknown) => e);
      // The class as well as the words: `toThrow(instance)` compares messages
      // only, and a plain Error here would reach the caller as a 500.
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toBe('dryRun must be true or false.');
      expect(records.create).not.toHaveBeenCalled();
      expect(records.previewCreate).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it('reports a refusal raised after a row was written on its row, not as a bare 403', async () => {
    // No transaction spans the batch: rethrowing here would hand the caller a
    // 403 for a file that was partly imported, with no report and no batch row.
    const { audit, records, service } = build();
    records.create
      .mockImplementationOnce((_user, dto) =>
        Promise.resolve({
          id: 'rec-1',
          calculation: SNAPSHOT,
          anomalyFlag: false,
          periodValue: dto.periodValue,
          varianceReason: null,
        }),
      )
      .mockRejectedValueOnce(new CreateRoleRefusedError());

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' })]),
      NOTHING,
    );

    expect(report.accepted.map((a) => a.recordId)).toEqual(['rec-1']);
    expect(report.errors.map((e) => e.row)).toEqual([3]);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({ acceptedCount: 1, rejectedCount: 1 });
  });

  it('stores a filename Postgres will accept — no NUL, no half of a character', async () => {
    // Either shape made the audit write fail, and a failed write is swallowed
    // by design — so the refusal the row exists to keep left no trace at all.
    const { audit, service } = build();

    await expect(
      service.import(
        standardUser({ role: 'auditor' }),
        csvFile([row()], { originalname: 'probe\u0000.csv' }),
        DRY,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({ fileName: 'probe.csv' });

    // 254 characters and an emoji: a UTF-16 slice to 255 kept half of it.
    const long = `${'a'.repeat(254)}😀.csv`;
    await service.import(standardUser(), csvFile([row()], { originalname: long }), DRY);
    expect(audit.record.mock.calls[1][1].diff).toMatchObject({
      fileName: `${'a'.repeat(254)}😀`,
    });
  });

  it('does not audit a header refusal — a malformed file is a 400, not an event about the caller', async () => {
    // These used to be audited, and the reason then carried the file's own
    // header text into an append-only table at five rows a minute per user.
    const { audit, service } = build();
    // A plain unknown column: a raw NUL would stop at `requireUtf8`, before the
    // header is ever mapped, and leave this refusal untested.
    const file = {
      ...csvFile([]),
      buffer: Buffer.from(`${HEADER},badcol\n${row()}`),
    } as Express.Multer.File;

    const refused = service.import(standardUser(), file, DRY);
    await expect(refused).rejects.toBeInstanceOf(BadRequestException);
    await expect(refused).rejects.toThrow('Unrecognised column(s): "badcol"');

    expect(audit.record).not.toHaveBeenCalled();
  });

  describe('an applied XLSX whose later cell decodes to a NUL', () => {
    async function workbookFile(lastCell: string): Promise<Express.Multer.File> {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Data');
      sheet.addRow(HEADER.split(','));
      sheet.addRow([SUB_1, '', 2024, 'monthly', 'January', 'Electricity', '', 1200, 'kWh', '']);
      sheet.addRow([SUB_1, '', 2024, 'monthly', 'February', 'Electricity', '', 1200, 'kWh', lastCell]);
      const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
      return {
        originalname: 'data.xlsx',
        mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: buffer.length,
        buffer,
      } as Express.Multer.File;
    }

    it('writes nothing, not even the valid row before it', async () => {
      const { prisma, records, audit, storage, intents, service } = build();

      await expect(
        service.import(standardUser(), await workbookFile('x_x0000_y'), NOTHING),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.importBatch.create).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(records.create).not.toHaveBeenCalled();
      expect(storage.upload).not.toHaveBeenCalled();
      expect(intents.beginUpload).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(audit.finalize).not.toHaveBeenCalled();
    });

    it('applies the same file without the NUL, so the refusal is what stopped the writes', async () => {
      const { prisma, records, storage, service } = build();

      const report = await service.import(standardUser(), await workbookFile('x'), NOTHING);

      expect(report.errors).toEqual([]);
      expect(prisma.importBatch.create).toHaveBeenCalledOnce();
      expect(storage.upload).toHaveBeenCalledOnce();
      expect(records.create).toHaveBeenCalledTimes(2);
    });
  });

  it('a Storage size refusal is not mapped here: the template importer, reached from no screen, still answers a 500 (phase3-follow-ups-group-a, D5)', async () => {
    const { storage, service } = build();
    const cause = new StorageObjectTooLargeError('import-sources');
    storage.upload.mockRejectedValueOnce(cause);
    // A non-HTTP error: the exception filter answers it 500.
    await expect(service.import(standardUser(), csvFile([row()]), NOTHING)).rejects.toBe(cause);
  });

  it('rethrows an unexpected pre-flight failure without auditing it', async () => {
    // Only the two refusals that are ABOUT the caller are recorded. A failure
    // nobody typed — here the multer buffer itself throwing — is not one.
    const { audit, service } = build();
    const file = csvFile([row()]);
    // Defined after `csvFile` builds the object: its spread would call a getter.
    Object.defineProperty(file, 'buffer', {
      get() {
        throw new Error('boom');
      },
    });

    await expect(service.import(standardUser(), file, DRY)).rejects.toThrow(/^boom/);

    expect(audit.record).not.toHaveBeenCalled();
  });

  it('drops the characters that disguise a name in the audit drawer', async () => {
    // Rendered, `invoice_<U+202E>fdp.xlsx` read as a PDF, and a zero-width
    // space made two different names look identical.
    const { audit, service } = build();

    await service.import(
      standardUser(),
      csvFile([row()], { originalname: 'invoice_\u202Efdp\u200B.csv' }),
      DRY,
    );

    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      fileName: 'invoice_fdp.csv',
    });
  });

  it('refuses a header of disguised cells with a sentence that keeps every marker whole — and writes no audit row', async () => {
    // A marker is one unit but many code points; a sentence cut in units can
    // end `a<U+20`, a label that reads as a space. Header refusals used to be
    // audited and this pinned the STORED sentence; they are not audited any
    // more (a malformed file says nothing about the caller), so what is
    // pinned is the sentence the caller gets back.
    const { audit, service } = build();
    const cell = `a${String.fromCodePoint(0x2063).repeat(40)}`.repeat(20);
    const header = `${HEADER},${[cell, cell, cell, cell, cell, 'x'].join(',')}`;
    const file = {
      ...csvFile([]),
      buffer: Buffer.from([header, row()].join('\n')),
    } as Express.Multer.File;

    const error = await service.import(standardUser(), file, DRY).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toContain('Unrecognised column(s)');
    expect((error as Error).message).not.toMatch(/<U\+[0-9A-F]*$/);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('cannot build a header refusal longer than the audit reason bound', async () => {
    // Derived from the sentence `mapHeader` really throws, not from a copy of
    // its template: every quoted cell at its code-point bound, and then the
    // largest "(+N more)" a header row can carry — an unknown cell costs at
    // least two bytes, so a file cannot name more cells than half its size.
    // Header refusals are no longer audited, so the bound is now a ceiling on
    // the sentence the caller gets back; it is kept so that widening a quote
    // bound or adding a column is a deliberate act.
    const { service } = build();
    const cell = `aaa${String.fromCodePoint(0x200b)}`.repeat(6);
    const header = `${HEADER},${[
      ...Array.from({ length: QUOTED_FRAGMENTS }, () => cell),
      'x',
    ].join(',')}`;
    const file = {
      ...csvFile([]),
      buffer: Buffer.from([header, row()].join('\n')),
    } as Express.Multer.File;

    const error = await service.import(standardUser(), file, DRY).catch((e: unknown) => e);

    const message = (error as Error).message;
    const fragment = `${'aaa<U+200B>'.repeat(5)}aaa…`;
    // Two quoted cells since the seven input columns (LP4-02 PR4): at three
    // the worst case left 9 of the 10 to spare, at four it reached 554; at
    // five it had reached 504 with ten columns.
    expect(QUOTED_FRAGMENTS).toBe(2);
    // A worst case only if every quote is as long as its bound allows.
    expect([...fragment].length).toBe(CALLER_TEXT_QUOTE_MAX_CODE_POINTS + 1);
    expect(message).toContain(`"${fragment}", "${fragment}"`);
    const digits = String(Math.floor(BULK_UPLOAD_MAX_SIZE_BYTES / 2)).length;
    const longest = message.replace(' (+1 more)', ` (+${'9'.repeat(digits)} more)`);

    expect([...longest].length).toBeLessThanOrEqual(AUDIT_REASON_MAX_LENGTH);
    // And with room to spare, deliberately. With nine columns and five quotes
    // the ceiling was 490 at a 58 code-point quote, 495 at 59 and exactly 500
    // at 60; the tenth column cost 14 and was paid for with the fifth quote,
    // and the seven input columns cost 104, paid for with the fourth and third.
    expect(AUDIT_REASON_MAX_LENGTH - [...longest].length).toBeGreaterThanOrEqual(10);
  });

  it('drops every format character from the file name, and names none of them', async () => {
    // A name is stored, not quoted: markers belong to a refusal's sentence.
    // An invisible operator, a tag character and U+2028 all passed the old
    // rule.
    const { audit, service } = build();
    const hidden = [0x2063, 0xe0041, 0x2028]
      .map((code) => String.fromCodePoint(code))
      .join('');

    await service.import(
      standardUser(),
      csvFile([row()], { originalname: `invoice${hidden}.csv` }),
      DRY,
    );

    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      fileName: 'invoice.csv',
    });
  });

  it('does not retry an audit write the database refused a value in — it logs it and still answers', async () => {
    // A retry that re-wrote the row without the caller's text once lived here.
    // The filename is sanitised before it reaches the row and the audited
    // reasons carry no caller text, so a refusal that still happens is a bug
    // to see in the log, not to write around.
    const { audit, service } = build();
    audit.record.mockRejectedValueOnce(
      Object.assign(new Error('unsupported Unicode escape sequence'), { code: '22P05' }),
    );

    const { result: report, logged } = await captureErrors(() =>
      service.import(standardUser(), csvFile([row(), row({ periodValue: 'February' })]), NOTHING),
    );

    expect(report.accepted).toHaveLength(2);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(logged).toHaveLength(1);
    expect(logged[0].message).toContain('finalization failed');
  });

  it.each([0x01, 0x0a, 0x1f, 0x7f, 0x80, 0x9f, 0xd800])(
    'drops code unit %d from a stored name',
    async (code) => {
      // Every control character and an unpaired surrogate, not just U+0000:
      // the docblock promises all of them.
      const { audit, service } = build();

      await service.import(
        standardUser(),
        csvFile([row()], { originalname: `x${String.fromCharCode(code)}.csv` }),
        DRY,
      );

      expect(audit.record.mock.calls[0][1].diff).toMatchObject({ fileName: 'x.csv' });
    },
  );

  it('does not retry a refusal’s audit write either — a failure that could have committed would write the row twice', async () => {
    // A dropped connection or a timeout can fail AFTER the insert committed,
    // and `audit_log` has no delete path for the duplicate.
    const { audit, service } = build();
    audit.record.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

    await expect(
      service.import(standardUser({ role: 'auditor' }), csvFile([row()]), DRY),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it.each([[''], ['   ']])(
    'keeps a blank reporting entity (%j) out of the stored-slot query',
    async (blank) => {
      // Postgres refuses '' as a uuid (P2023). This query runs outside every
      // catch, so one blank cell was a 500 with no report and no audit row. The
      // mock says no the way the database does — a mock that cannot say no is
      // not a test. Whitespace too: a filter placed before the trim would let
      // '   ' through, to reach Postgres as ''.
      const { prisma, service } = build();
      prisma.activityRecord.findMany.mockImplementation(
        (args: { where: { subsidiaryId: { in: string[] } } }) =>
          args.where.subsidiaryId.in.includes('')
            ? Promise.reject(new Error('P2023: Error creating UUID, invalid length'))
            : Promise.resolve([]),
      );

      const report = await service.import(
        standardUser(),
        csvFile([row(), row({ subsidiaryId: blank })]),
        DRY,
      );

      expect(report.accepted).toHaveLength(1);
      expect(report.errors[0]).toMatchObject({ row: 3, code: 'invalid' });
    },
  );
});

describe('BulkUploadService — what the report repeats back', () => {
  // Built from code points, never typed: escape sequences typed into this repo
  // have arrived in files as the literal, invisible character.
  // `nul` is still here, but no longer in a CSV CELL: `requireUtf8` fails a
  // file whose bytes carry one. Stated precisely, because an earlier version
  // of this comment was not — on the XLSX side a raw NUL was already refused
  // by saxes before this repo guarded anything, and `_x0000_` still decodes
  // to one after the parse (filed as its own task). What the guard changed is
  // the CSV path.
  //
  // A NUL still reaches the quoter through an exception message and through a
  // filename, neither of which either guard reads, and that is what the
  // fixtures below use it for. `caller-text.spec.ts` pins `<U+0000>` itself,
  // at the layer that owns the naming.
  const nul = String.fromCharCode(0);
  const rlo = String.fromCharCode(0x202e);
  const zwsp = String.fromCharCode(0x200b);

  it.each([
    ['reportingYear', 'is not a whole year.'],
    ['activityValue', 'is not a number. Use a plain figure with no thousands separator.'],
  ])('quotes a refused %s cell, naming what it cannot show', async (column, tail) => {
    // The disguises lead the cell. Named, they cost the quote one marker and
    // the value still shows; dropped in silence, the sentence refused a value
    // it then printed as though nothing were wrong with it.
    const { service } = build();
    const cell = `${rlo}${zwsp}${'9'.repeat(20)}${'x'.repeat(40_000)}`;

    const report = await service.import(
      standardUser(),
      csvFile([row({ [column]: cell })]),
      DRY,
    );

    expect(report.errors).toEqual([
      {
        row: 2,
        column,
        code: 'invalid',
        message: `"<U+202E U+200B>${'9'.repeat(20)}${'x'.repeat(19)}…" ${tail}`,
      },
    ]);
  });

  it('stays small when one shared string backs a refused cell on every row', async () => {
    // The measured shape: one 32,000-character string in the year cell of a
    // thousand rows, with no entity id (a blank one passes the pre-flight).
    // A 12,416-byte workbook came back as a 32,092,008-byte report.
    const { service } = build();
    const dataRows = Array.from(
      { length: BULK_UPLOAD_MAX_ROWS },
      (_, i) => `<row r="${i + 2}"><c r="C${i + 2}" t="s"><v>0</v></c></row>`,
    );
    const buffer = xlsx({
      // `_x202E_` is how a workbook writes U+202E; the reader decodes it.
      sharedStrings: [`<t>_x202E_${'Y'.repeat(32_000)}</t>`],
      sheetData: [sheetRow(1, HEADER.split(',')), ...dataRows].join(''),
    });
    const file = {
      originalname: 'history.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: buffer.length,
      buffer,
    } as Express.Multer.File;

    const report = await service.import(standardUser(), file, DRY);

    const message = `"<U+202E>${'Y'.repeat(39)}…" is not a whole year.`;
    expect(report.errors).toHaveLength(BULK_UPLOAD_MAX_ROWS);
    expect(report.errors.filter((e) => e.message !== message)).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(200_000);
  });

  it.each([
    [
      'a refusal passed through from the record service',
      () => new BadRequestException(`${rlo}${'x'.repeat(10_000)}`),
      'invalid',
      `${'x'.repeat(BULK_UPLOAD_MESSAGE_MAX_LENGTH)}…`,
    ],
    [
      'a missing factor, classified by its class whatever its text',
      () => new NoEmissionFactorError(`${'z'.repeat(600)}${nul}`),
      'no_factor',
      `${'z'.repeat(BULK_UPLOAD_MESSAGE_MAX_LENGTH)}…`,
    ],
    [
      'a closed period, told apart from a taken slot by its class',
      () => new PeriodLockedError(`${nul}${'p'.repeat(10_000)}`, { periodValue: 'January', reportingYear: 2024 }),
      'period_locked',
      `${'p'.repeat(BULK_UPLOAD_MESSAGE_MAX_LENGTH)}…`,
    ],
  ])('bounds and cleans %s', async (_label, error, code, message) => {
    const { records, service } = build();
    records.previewCreate.mockRejectedValueOnce(error());

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.errors).toEqual([{ row: 2, column: null, code, message }]);
  });

  it('answers a huge unit cell with the cap’s own sentence, which quotes nothing', async () => {
    // `@MaxLength` is the bottom decorator, so class-validator registers it
    // first and the report publishes ITS sentence. The vocabulary's quoted one
    // — which used to come back 100,053 characters long — is built either way,
    // because every constraint on a property is evaluated. Pinned as the whole
    // issue: swapping the two decorators, or taking the last constraint
    // instead of the first, changes what a user reads and nothing else caught
    // it.
    const { service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ activityUnit: `${rlo}${'k'.repeat(100_000)}` })]),
      DRY,
    );

    expect(report.errors).toEqual([
      {
        row: 2,
        column: 'activityUnit',
        code: 'invalid',
        message: `activityUnit must be shorter than or equal to ${ACTIVITY_UNIT_MAX_LENGTH} characters`,
      },
    ]);
  });

  it('strips a KNOWN unit’s padding rather than refusing the row', async () => {
    // What the cap was reaching for, done by the transform instead. This case
    // was written to stop the row being "priced and written, with the padding
    // stored verbatim and frozen into an immutable snapshot" — and the cap
    // bought that only above 32 characters, while a single interior carriage
    // return sailed through at ten. `storableUnit` collapses the run at the
    // boundary, so the padding reaches no service at ANY length, and a
    // spreadsheet cell with a sloppy unit imports as the unit it plainly means
    // instead of costing the user a row.
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ activityUnit: `cubic${' '.repeat(40)}metres` })]),
      DRY,
    );

    expect(report.errors).toEqual([]);
    expect(report.accepted).toHaveLength(1);
    expect(records.previewCreate).toHaveBeenCalledTimes(1);
    expect(records.previewCreate.mock.calls[0][1].activityUnit).toBe('cubic metres');
  });

  it('returns the file name by the audit row’s own rule', async () => {
    // Only the audit copy was cleaned: the report returned a 417-character name
    // carrying U+202E and U+0000 as it arrived.
    const { audit, service } = build();
    // A non-ASCII letter the rule keeps, in an English word: the cut counts
    // code points, and a cedilla must survive both the cleaning and the cut.
    const name = `Façade_${rlo}${nul}${zwsp}${'n'.repeat(300)}.csv`;

    const report = await service.import(
      standardUser(),
      csvFile([row()], { originalname: name }),
      DRY,
    );

    expect(report.fileName).toBe(`Façade_${'n'.repeat(248)}`);
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({
      fileName: report.fileName,
    });
  });

  it('gives every data row one outcome, so the row cap bounds the error count', async () => {
    // What BULK_UPLOAD_MESSAGE_MAX_LENGTH's arithmetic rests on: a row is
    // accepted, or refused once, however many things are wrong with it.
    const { records, service } = build();
    records.previewCreate.mockRejectedValueOnce(
      new BadRequestException('"Q5" is not a valid period for a quarterly record.'),
    );

    const report = await service.import(
      standardUser(),
      csvFile([
        row({ periodValue: 'February' }),
        row({ reportingYear: 'soon', activityValue: '1,2', category: 'Vibes' }),
        row({ category: 'Vibes', activityUnit: 'furlongs' }),
        row({ periodValue: 'March' }),
        row({ periodValue: 'March' }),
        row({ periodValue: 'April', varianceReason: '=1+1' }),
      ]),
      DRY,
    );

    const refused = report.errors.map((e) => e.row);
    expect(refused).toEqual([2, 3, 4, 6]);
    expect(report.accepted.map((a) => a.row)).toEqual([5, 7]);
    expect(report.accepted.length + refused.length).toBe(report.totalRows);
  });

  it('keeps whole the longest sentences a row can be refused with', async () => {
    // Pinned as a literal, because a bound derived from the constant under test
    // passes however far it is widened; and checked against the sentences a
    // tighter bound would cut.
    expect(BULK_UPLOAD_MESSAGE_MAX_LENGTH).toBe(500);
    const { service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([row({ category: 'Vibes' })]),
      DRY,
    );

    // The category refusal ends with the whole vocabulary.
    expect(report.errors[0].message).toContain(CATEGORIES.join(', '));
    for (const unit of ['normal_cubic_metres']) {
      const reason = blockedUnitReason(unit) ?? '';
      expect(reason).not.toBe('');
      expect(Array.from(reason).length).toBeLessThanOrEqual(
        BULK_UPLOAD_MESSAGE_MAX_LENGTH,
      );
    }
  });
});

describe('BulkUploadService — what is audited, and under which verb', () => {
  // Measured 2026-09-17 before this rule: five live imports left 37 audit
  // rows for 5 records, every refusal written as `action: 'create'` with a
  // null id — indistinguishable from a record that was created, and carrying
  // the file's own header text into an append-only table.

  it.each([
    ['an empty file', () => csvFile([])],
    ['a wrong extension', () => csvFile([row()], { originalname: 'x.exe' })],
    [
      'an unrecognised header',
      () =>
        ({
          ...csvFile([]),
          buffer: Buffer.from(`${HEADER},extra\n${row()}`),
        }) as Express.Multer.File,
    ],
    [
      'too many rows',
      () => csvFile(Array.from({ length: BULK_UPLOAD_MAX_ROWS + 1 }, () => row())),
    ],
  ])('does not audit %s — it says something about the file, not the caller', async (_label, file) => {
    const { audit, records, service } = build();

    await expect(service.import(standardUser(), file(), DRY)).rejects.toBeInstanceOf(
      BadRequestException,
    );

    expect(records.previewCreate).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a role that may not author',
      () => standardUser({ role: 'auditor' }),
      () => csvFile([row()]),
      CreateRoleRefusedError,
      'Your role may not create activity records',
    ],
    [
      'a file naming an entity outside the tenant',
      () => standardUser(),
      () => csvFile([row({ subsidiaryId: SUB_99 })]),
      InaccessibleEntityError,
      // Row numbers only: no caller text reaches the row.
      'Row(s) 2 name a reporting entity that does not exist or is not yours.',
    ],
  ] as const)('audits %s under bulk_import, with a reason that carries no caller text', async (_label, user, file, cls, reason) => {
    const { audit, service } = build();

    await expect(service.import(user(), file(), DRY)).rejects.toBeInstanceOf(cls);

    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0][1]).toMatchObject({
      action: 'bulk_import',
      entity: 'activity_record',
      entityId: null,
      diff: { bulk: true, dryRun: true, refused: true, reason },
    });
  });

  it('classifies a row failure by class, not by sentence', async () => {
    // A `ConflictException` carrying the duplicate SENTENCE but not the class
    // is an unexpected failure; a `PeriodLockedError` is a lock whatever it
    // says; a `NotFoundException` that merely mentions a factor is an access
    // problem. Reverting the mapper to message matching fails all three.
    const { records, service } = build();
    records.create
      .mockRejectedValueOnce(new ConflictException(DUPLICATE_RECORD_MESSAGE))
      .mockRejectedValueOnce(new PeriodLockedError('closed', { periodValue: 'January', reportingYear: 2024 }))
      .mockRejectedValueOnce(
        new NotFoundException('No emission factor found for anything at all'),
      );

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' }), row({ periodValue: 'March' })]),
      NOTHING,
    );

    expect(report.errors.map((e) => e.code)).toEqual([
      'unexpected',
      'period_locked',
      'not_found',
    ]);
  });
});

describe('BulkUploadService — import batches', () => {
  it('a dry run creates no batch, stores no file and passes no provenance', async () => {
    const { prisma, storage, records, audit, service } = build();

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.batchId).toBeNull();
    expect(prisma.importBatch.create).not.toHaveBeenCalled();
    expect(prisma.importBatch.update).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
    expect(records.create).not.toHaveBeenCalled();
    expect(audit.record.mock.calls[0][1]).toMatchObject({
      entity: 'activity_record',
      entityId: null,
    });
  });

  it('an apply stores the file, opens the batch, links every record to it, then closes it', async () => {
    const { prisma, storage, records, audit, service } = build();
    const order: string[] = [];
    storage.upload.mockImplementation(async () => void order.push('upload'));
    prisma.importBatch.create.mockImplementation(async () => void order.push('batch'));
    records.create.mockImplementation(async (_u: unknown, dto: any, provenance: any) => {
      order.push(`create:${provenance?.importBatchId ? 'linked' : 'unlinked'}`);
      return { id: `rec-${order.length}`, calculation: SNAPSHOT, anomalyFlag: false, periodValue: dto.periodValue, varianceReason: null };
    });
    prisma.importBatch.update.mockImplementation(async () => void order.push('close'));

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' }), row({ activityValue: 'x' })]),
      NOTHING,
    );

    expect(order).toEqual(['upload', 'batch', 'create:linked', 'create:linked', 'close']);
    const created = prisma.importBatch.create.mock.calls[0][0].data;
    expect(report.batchId).toBe(created.id);
    expect(created).toMatchObject({
      organisationId: 'org-1',
      uploadedBy: 'user-entry',
      subsidiaryIds: [SUB_1],
      fileName: 'data.csv',
      fileFormat: 'csv',
      totalRows: 3,
    });
    expect(created.sha256).toMatch(/^[0-9a-f]{64}$/);
    // The key holds no part of the caller's file name.
    expect(created.storagePath).toBe(`org-1/${created.id}/source.csv`);
    expect(storage.upload.mock.calls[0][0]).toBe('import-sources');
    expect(prisma.importBatch.update.mock.calls[0][0]).toMatchObject({
      where: { id: created.id },
      data: { status: 'completed', acceptedCount: 2, rejectedCount: 1 },
    });
    expect(audit.record.mock.calls[0][1]).toMatchObject({
      action: 'bulk_import',
      entity: 'import_batch',
      entityId: created.id,
      diff: { batchId: created.id, acceptedCount: 2 },
    });
  });

  it('abandons the stored file\'s intent and writes no record when the batch row cannot be written', async () => {
    const { prisma, storage, intents, records, service } = build();
    prisma.importBatch.create.mockRejectedValue(new Error('db down'));

    await expect(service.import(standardUser(), csvFile([row()]), NOTHING)).rejects.toThrow('db down');

    // Abandoned, not removed directly: a removal that fails stays a retryable
    // intent (it used to be a swallowed `.catch(() => undefined)`). The
    // transaction ran — it may have committed: the conditional abandonment.
    expect(intents.abandonUnadoptedUpload).not.toHaveBeenCalled();
    expect(intents.abandonUpload).toHaveBeenCalledWith(
      'intent-1',
      { bucket: 'import-sources', path: storage.upload.mock.calls[0][1] },
      expect.anything(),
      { organisationId: 'org-1' },
    );
    expect(storage.remove).not.toHaveBeenCalled();
    expect(records.create).not.toHaveBeenCalled();
  });

  it('names the source file in an intent before storing it, and adopts it with the batch row', async () => {
    const { prisma, storage, intents, service } = build();

    await service.import(standardUser(), csvFile([row()]), NOTHING);

    const path = storage.upload.mock.calls[0][1];
    expect(intents.beginUpload).toHaveBeenCalledWith(
      { bucket: 'import-sources', path },
      { reason: 'import.source', organisationId: 'org-1' },
    );
    expect(intents.beginUpload.mock.invocationCallOrder[0]).toBeLessThan(
      storage.upload.mock.invocationCallOrder[0],
    );
    expect(intents.adoptUpload).toHaveBeenCalledWith(prisma, 'intent-1');
    expect(intents.adoptUpload.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.importBatch.create.mock.invocationCallOrder[0],
    );
    expect(intents.abandonUpload).not.toHaveBeenCalled();
  });

  it('abandons the intent as unadopted and opens no batch when the file cannot be stored — no row can own it', async () => {
    const { prisma, storage, intents, service } = build();
    storage.upload.mockRejectedValue(new Error('storage down'));

    await expect(service.import(standardUser(), csvFile([row()]), NOTHING)).rejects.toThrow('storage down');

    expect(intents.abandonUnadoptedUpload).toHaveBeenCalledWith(
      'intent-1',
      { bucket: 'import-sources', path: storage.upload.mock.calls[0][1] },
      { organisationId: 'org-1' },
    );
    expect(intents.abandonUpload).not.toHaveBeenCalled();
    expect(prisma.importBatch.create).not.toHaveBeenCalled();
  });

  it('marks the batch failed when the loop aborts on the role backstop', async () => {
    const { prisma, records, service } = build();
    records.create.mockRejectedValue(new CreateRoleRefusedError());

    await expect(service.import(standardUser(), csvFile([row()]), NOTHING)).rejects.toBeInstanceOf(
      CreateRoleRefusedError,
    );

    expect(prisma.importBatch.update.mock.calls[0][0].data).toMatchObject({ status: 'failed' });
  });

  it('records every subsidiary the file names, a location counted by its owner', async () => {
    const { prisma, service } = build();
    const user = standardUser({ accessibleSubsidiaryIds: [SUB_1, SUB_9] });
    prisma.location.findMany.mockImplementation(({ where }: any) =>
      Promise.resolve(where?.id?.in ? [{ id: LOC_1, subsidiaryId: SUB_9 }] : []),
    );

    await service.import(
      user,
      csvFile([row({ subsidiaryId: SUB_1 }), row({ subsidiaryId: SUB_9, locationId: LOC_1 })]),
      NOTHING,
    );

    expect(prisma.importBatch.create.mock.calls[0][0].data.subsidiaryIds).toEqual(
      [SUB_1, SUB_9].sort(),
    );
  });

  it('names a location\'s owner even when no row names that subsidiary itself', async () => {
    // The row says SUB_1 and a location of SUB_9. Whatever the row's fate, the
    // FILE holds SUB_9's location id and values, so SUB_9 decides who may read
    // it: without it, an uploader who later loses SUB_9 could still download
    // the file. (The other test cannot see this: there SUB_9 is named by a
    // subsidiary cell too.)
    const { prisma, service } = build();
    prisma.location.findMany.mockImplementation(({ where }: any) =>
      Promise.resolve(where?.id?.in ? [{ id: LOC_1, subsidiaryId: SUB_9 }] : []),
    );

    await service.import(
      standardUser({ accessibleSubsidiaryIds: [SUB_1, SUB_9] }),
      csvFile([row({ subsidiaryId: SUB_1, locationId: LOC_1 })]),
      NOTHING,
    );

    expect(prisma.importBatch.create.mock.calls[0][0].data.subsidiaryIds).toEqual(
      [SUB_1, SUB_9].sort(),
    );
  });

  it('refuses a caller with no organisation before reading the file, and audits it', async () => {
    const { audit, storage, service } = build();

    await expect(
      service.import(standardUser({ organisationId: null }), csvFile([row()]), NOTHING),
    ).rejects.toBeInstanceOf(CreateRoleRefusedError);

    expect(storage.upload).not.toHaveBeenCalled();
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({ refused: true });
  });
});

describe('BulkUploadService — a location outside the tenant refuses the whole file', () => {
  it.each([
    ["another tenant's location", 'absent from the access-scoped query'],
    ['a location that does not exist', 'absent all the same'],
  ])('%s — %s, with one sentence and an audit row', async () => {
    // Both are simply absent from a query scoped by the access set, so the two
    // cannot be told apart: no existence oracle.
    const { prisma, records, audit, storage, service } = build();
    prisma.location.findMany.mockResolvedValue([]);

    await expect(
      service.import(
        standardUser(),
        csvFile([row(), row({ periodValue: 'February', locationId: LOC_9 })]),
        NOTHING,
      ),
    ).rejects.toThrow(
      'Row(s) 3 name a reporting entity that does not exist or is not yours.',
    );

    expect(prisma.location.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [LOC_9] },
      subsidiaryId: { in: [SUB_1] },
    });
    expect(records.previewCreate).not.toHaveBeenCalled();
    expect(records.create).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
    expect(audit.record.mock.calls[0][1]).toMatchObject({
      action: 'bulk_import',
      entityId: null,
      diff: { refused: true },
    });
  });

  it('asks nothing when no row names a location', async () => {
    const { prisma, service } = build();

    await service.import(standardUser(), csvFile([row()]), DRY);

    expect(prisma.location.findMany).not.toHaveBeenCalled();
  });
});

describe('BulkUploadService — activity types (LP3-03, LP4-02)', () => {
  const FUEL = { category: 'Fuel', activityUnit: 'litres' };
  /** A stored record in the default row's month, of this category and type. */
  const storedIn = (category: string, activityType: string | null) => ({
    subsidiaryId: SUB_1,
    locationId: null,
    reportingYear: 2024,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category,
    activityType,
  });

  it('refuses a typed-category row that names no activity type, on its column, before the duplicate check', async () => {
    // Reported for what it is — not as "another row already reports this
    // slot", which the second row would otherwise be told.
    const { records, service } = build();
    const fuel = row(FUEL);

    const report = await service.import(standardUser(), csvFile([fuel, fuel]), DRY);

    expect(report.errors).toEqual([
      expect.objectContaining({ row: 2, code: 'invalid', column: 'activityType' }),
      expect.objectContaining({ row: 3, code: 'invalid', column: 'activityType' }),
    ]);
    expect(report.errors[0].message).toBe(
      'A Fuel record must name its activity type in the activityType column (download the current template if the file has none): diesel, petrol, gas_oil, fuel_oil, burning_oil, lpg, lng or coal.',
    );
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('refuses Mobile Combustion and Refrigerants rows without one the same way', async () => {
    const { service } = build();
    const report = await service.import(
      standardUser(),
      csvFile([
        row({ category: 'Mobile Combustion', activityUnit: 'litres' }),
        row({ category: 'Refrigerants', activityUnit: 'kg', periodValue: 'February' }),
      ]),
      DRY,
    );
    expect(report.errors.map((e) => [e.code, e.column])).toEqual([
      ['invalid', 'activityType'],
      ['invalid', 'activityType'],
    ]);
  });

  it('hands a named activity type, trimmed, to the record service — and none for a blank cell', async () => {
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([
        row({ ...FUEL, activityType: ' diesel ' }),
        row({ category: 'Refrigerants', activityType: 'R-410A', activityUnit: 'kg' }),
        row({ periodValue: 'February' }),
      ]),
      DRY,
    );

    expect(report.errors).toEqual([]);
    const dtos = records.previewCreate.mock.calls.map(([, dto]) => dto);
    expect(dtos.map((d) => d.activityType)).toEqual(['diesel', 'R-410A', undefined]);
    // The preview tells a diesel row from a gas oil one in the same month.
    expect(report.accepted.map((a) => a.activityType)).toEqual(['diesel', 'R-410A', null]);
  });

  it('applies a typed row through create, with its activity type', async () => {
    const { records, service } = build();
    const report = await service.import(
      standardUser(),
      csvFile([row({ ...FUEL, activityType: 'gas_oil' })]),
      { dryRun: false },
    );
    expect(report.errors).toEqual([]);
    expect(records.create).toHaveBeenCalledTimes(1);
    expect(records.create.mock.calls[0][1]).toMatchObject({ category: 'Fuel', activityType: 'gas_oil' });
    expect(report.accepted).toEqual([expect.objectContaining({ recordId: 'rec-' + seq, activityType: 'gas_oil' })]);
  });

  it('applies a marine gas oil row in tonnes through create, as the form would (UAT2 BUG-R2-11)', async () => {
    const { records, service } = build();
    const report = await service.import(
      standardUser(),
      csvFile([row({ category: 'Mobile Combustion', activityType: 'marine_gas_oil', activityUnit: 'tonnes', activityValue: '12.5' })]),
      { dryRun: false },
    );
    expect(report.errors).toEqual([]);
    expect(records.create).toHaveBeenCalledTimes(1);
    expect(records.create.mock.calls[0][1]).toMatchObject({
      category: 'Mobile Combustion', activityType: 'marine_gas_oil', activityUnit: 'tonnes', activityValue: 12.5,
    });
    expect(report.accepted).toEqual([expect.objectContaining({ activityType: 'marine_gas_oil' })]);
  });

  it('refuses an activity type its category does not have, on its column, before any service call', async () => {
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([
        row({ ...FUEL, activityType: 'R-32' }),
        row({ ...FUEL, activityType: 'cng', periodValue: 'February' }),
        row({ activityType: 'grid_electricity', periodValue: 'March' }),
      ]),
      DRY,
    );

    expect(report.errors).toEqual([
      expect.objectContaining({ row: 2, code: 'invalid', column: 'activityType' }),
      expect.objectContaining({ row: 3, code: 'invalid', column: 'activityType' }),
      expect.objectContaining({ row: 4, code: 'invalid', column: 'activityType' }),
    ]);
    expect(report.errors[0].message).toBe(
      '"R-32" is not an activity type of Fuel. Use one of: diesel, petrol, gas_oil, fuel_oil, burning_oil, lpg, lng or coal.',
    );
    // An implicit category names none: the column stays blank.
    expect(report.errors[2].message).toBe(
      '"grid_electricity" is not an activity type of Electricity. Leave the activityType column blank for Electricity.',
    );
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('refuses a malformed activity type through the DTO, on its column', async () => {
    const { records, service } = build();
    const report = await service.import(
      standardUser(),
      csvFile([row({ ...FUEL, activityType: 'diesel;drop' })]),
      DRY,
    );
    expect(report.errors).toEqual([
      expect.objectContaining({ row: 2, code: 'invalid', column: 'activityType' }),
    ]);
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('keys the slot on the activity type: two fuels in one month are two records, one fuel twice a duplicate', async () => {
    const { records, service } = build();

    const report = await service.import(
      standardUser(),
      csvFile([
        row({ ...FUEL, activityType: 'diesel' }),
        row({ ...FUEL, activityType: 'gas_oil' }),
        row({ ...FUEL, activityType: 'diesel' }),
      ]),
      DRY,
    );

    expect(report.accepted.map((a) => a.row)).toEqual([2, 3]);
    expect(report.errors).toEqual([
      {
        row: 4,
        column: null,
        code: 'duplicate_in_file',
        message: 'Another row in this file already reports this entity, period, category and activity type.',
      },
    ]);
    expect(records.previewCreate).toHaveBeenCalledTimes(2);
  });

  it('reads the stored slots with their activity type — the seventh key column', async () => {
    const { prisma, records, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([storedIn('Fuel', 'diesel')]);

    const report = await service.import(
      standardUser(),
      csvFile([row({ ...FUEL, activityType: 'diesel' }), row({ ...FUEL, activityType: 'gas_oil' })]),
      DRY,
    );

    const [args] = prisma.activityRecord.findMany.mock.calls[0];
    expect(args.select).toHaveProperty('activityType', true);
    expect(report.errors).toEqual([
      {
        row: 2,
        column: null,
        code: 'duplicate_existing',
        message:
          'A record already exists for this entity, period, category and activity type. Edit it instead of importing it again.',
      },
    ]);
    expect(report.accepted.map((a) => a.row)).toEqual([3]);
    expect(records.previewCreate).toHaveBeenCalledTimes(1);
  });

  it('refuses a typed row in a slot a stored untyped record holds — the TA002 the dry run could not see', async () => {
    // A pre-LP3-03 Fuel record names no fuel and holds its month against
    // typed ones (Open questions, "LP3-03 PR B" (5)). The database refuses the
    // insert (TA002); the dry run must say so too, with the record service's
    // own sentence.
    const { prisma, records, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([storedIn('Fuel', null)]);

    const report = await service.import(
      standardUser(),
      csvFile([row({ ...FUEL, activityType: 'diesel' })]),
      DRY,
    );

    expect(report.errors).toEqual([
      { row: 2, column: null, code: 'duplicate_existing', message: SLOT_HOLDS_UNTYPED_MESSAGE },
    ]);
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('reads the slot in its canonical spelling, as the insert would', async () => {
    // "january" is accepted and stored as "January". Keyed on the cell as
    // written, the dry run passed this row and the apply hit TA002 — the
    // disagreement the pre-check exists to remove (qa-auditor, a survivor).
    const { prisma, records, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([storedIn('Fuel', null)]);

    const report = await service.import(
      standardUser(),
      csvFile([row({ ...FUEL, activityType: 'diesel', periodValue: 'january' })]),
      DRY,
    );

    expect(report.errors).toEqual([
      { row: 2, column: null, code: 'duplicate_existing', message: SLOT_HOLDS_UNTYPED_MESSAGE },
    ]);
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  it('answers the second copy of a row as the file\'s own duplicate, after the slot refused the first', async () => {
    const { prisma, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([storedIn('Fuel', null)]);
    const typed = row({ ...FUEL, activityType: 'diesel' });

    const report = await service.import(standardUser(), csvFile([typed, typed]), DRY);

    expect(report.errors.map((e) => [e.row, e.code])).toEqual([
      [2, 'duplicate_existing'],
      [3, 'duplicate_in_file'],
    ]);
  });

  it('refuses an untyped row in a slot stored typed records hold — the other half of TA002', async () => {
    const { prisma, records, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([storedIn('Electricity', 'grid_electricity')]);

    const report = await service.import(standardUser(), csvFile([row()]), DRY);

    expect(report.errors).toEqual([
      { row: 2, column: null, code: 'duplicate_existing', message: SLOT_HOLDS_TYPED_MESSAGE },
    ]);
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  describe('the stored-slot check covers the file\'s own slots, whole (Codex F1)', () => {
    type Stored = ReturnType<typeof storedIn> & { status: string };
    /**
     * Prisma's `findMany` over an in-memory table, for exactly the operators
     * the importer uses (`in`, `not`, an `OR` of equalities, `take`), in table
     * order — so a query that matches too much loses rows the way the real one
     * would.
     */
    const table = (rows: Stored[]) => ({ where, take }: { where: Record<string, any>; take?: number }) => {
      const holds = (r: Record<string, unknown>, field: string, cond: any): boolean =>
        field === 'OR'
          ? cond.some((branch: Record<string, unknown>) => Object.entries(branch).every(([f, v]) => r[f] === v))
          : cond !== null && typeof cond === 'object' && 'in' in cond
            ? cond.in.includes(r[field])
            : cond !== null && typeof cond === 'object' && 'not' in cond
              ? r[field] !== cond.not
              : r[field] === cond;
      const matched = rows.filter((r) => Object.entries(where).every(([f, c]) => holds(r, f, c)));
      return Promise.resolve(matched.slice(0, take ?? matched.length));
    };
    const legacyFuel: Stored = { ...storedIn('Fuel', null), status: 'draft' };
    /** Records of this entity and year in a slot the file does not claim. */
    const elsewhere = (n: number): Stored[] =>
      Array.from({ length: n }, (_, i) => ({
        ...storedIn('Refrigerants', `t${i}`),
        periodValue: 'February',
        status: 'draft',
      }));

    it('finds the conflict however many unrelated records the entity and year hold', async () => {
      // Ten thousand records elsewhere used to fill the capped query, and the
      // legacy record holding this row's slot fell off its end: the dry run
      // passed the row and the apply hit TA002.
      const { prisma, records, service } = build();
      prisma.activityRecord.findMany.mockImplementation(table([...elsewhere(BULK_UPLOAD_MAX_ROWS * 10), legacyFuel]));

      const report = await service.import(
        standardUser(),
        csvFile([row({ ...FUEL, activityType: 'diesel' })]),
        DRY,
      );

      expect(report.errors).toEqual([
        { row: 2, column: null, code: 'duplicate_existing', message: SLOT_HOLDS_UNTYPED_MESSAGE },
      ]);
      expect(records.previewCreate).not.toHaveBeenCalled();
    });

    it('asks for exactly the slots the file claims, in the database\'s spelling', async () => {
      const { prisma, service } = build();

      await service.import(
        standardUser(),
        csvFile([
          row({ ...FUEL, activityType: 'diesel', periodValue: ' january ', locationId: LOC_A.toUpperCase() }),
          row({ ...FUEL, activityType: 'gas_oil', periodValue: 'January', locationId: LOC_A }),
          row({ periodValue: 'March' }),
        ]),
        DRY,
      );

      expect(prisma.activityRecord.findMany).toHaveBeenCalledTimes(1);
      const [{ where, take }] = prisma.activityRecord.findMany.mock.calls[0];
      expect(where.status).toEqual({ not: 'voided' });
      // One branch per slot: the two fuels of one month share theirs.
      expect(where.OR).toEqual([
        { subsidiaryId: SUB_1, locationId: LOC_A, reportingYear: 2024, reportingPeriod: 'monthly', periodValue: 'January', category: 'Fuel' },
        { subsidiaryId: SUB_1, locationId: null, reportingYear: 2024, reportingPeriod: 'monthly', periodValue: 'March', category: 'Electricity' },
      ]);
      // The cap follows the contract: a thousand slots, each holding at most
      // one record per activity type of its category, or one untyped record.
      const perSlot = Math.max(...CATEGORIES.map((c) => recordActivityTypesFor(c).length)) + 1;
      expect(take).toBe(BULK_UPLOAD_MAX_ROWS * perSlot + 1);
    });

    // Each neighbour differs from X in one slot column only. Folded into X's
    // branch — by the dedupe key, the scope, or a row the claim skips — X's
    // stored conflict is never read, the false clean dry run again
    // (qa-auditor's survivors, re-review).
    const X = row({ ...FUEL, activityType: 'diesel' });
    it.each([
      ['site', { locationId: LOC_A }],
      ['year', { reportingYear: '2025' }],
      ['month', { periodValue: 'February' }],
      ['category', { category: 'Mobile Combustion' }],
      ['entity', { subsidiaryId: SUB_99 }],
    ])('keeps a neighbour in another %s apart from the conflicting row, in either order', async (_column, neighbour) => {
      const Y = row({ ...FUEL, activityType: 'diesel', ...neighbour });
      for (const [lines, conflictRow] of [[[X, Y], 2], [[Y, X], 3]] as const) {
        const { prisma, service } = build();
        prisma.activityRecord.findMany.mockImplementation(table([legacyFuel]));

        const report = await service.import(
          standardUser({ accessibleSubsidiaryIds: [SUB_1, SUB_99] }),
          csvFile([...lines]),
          DRY,
        );

        expect(report.errors.filter((e) => e.code === 'duplicate_existing').map((e) => e.row)).toEqual([conflictRow]);
      }
    });

    it('claims the slot of a row with a variance reason too', async () => {
      const { prisma, service } = build();
      prisma.activityRecord.findMany.mockImplementation(table([legacyFuel]));

      const report = await service.import(
        standardUser(),
        csvFile([row({ ...FUEL, activityType: 'diesel', varianceReason: 'Meter replaced' })]),
        DRY,
      );

      expect(report.errors.map((e) => e.code)).toEqual(['duplicate_existing']);
    });

    it('asks only about entities the caller may read, whatever reaches it', async () => {
      // The whole-file access check runs first and refuses a foreign id, so
      // this is defence in depth: were that order ever to change, the query
      // must still not say whether another entity's slot is taken.
      const { prisma, service } = build();
      const cells = (over: Partial<Record<BulkUploadColumn, string>>) =>
        Object.fromEntries(
          BULK_UPLOAD_COLUMNS.map((c) => [c, { subsidiaryId: SUB_1, reportingYear: '2024', reportingPeriod: 'monthly', periodValue: 'January', category: 'Electricity', activityValue: '1', activityUnit: 'kWh', ...over }[c] ?? '']),
        ) as Record<BulkUploadColumn, string>;
      const load = (service as unknown as {
        loadStoredSlots(user: RequestUser, rows: { row: number; cells: Record<BulkUploadColumn, string> }[]): Promise<unknown>;
      }).loadStoredSlots.bind(service);

      await load(standardUser(), [{ row: 2, cells: cells({ subsidiaryId: SUB_99 }) }]);
      expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();

      await load(standardUser(), [
        { row: 2, cells: cells({ subsidiaryId: SUB_99 }) },
        { row: 3, cells: cells({}) },
      ]);
      const [{ where }] = prisma.activityRecord.findMany.mock.calls[0];
      expect(where.subsidiaryId).toEqual({ in: [SUB_1] });
      expect(where.OR.map((b: { subsidiaryId: string }) => b.subsidiaryId)).toEqual([SUB_1]);
    });

    it('refuses the whole file rather than check part of it, when its own slots hold more than the cap', async () => {
      // Through the API a slot holds at most one record per activity type
      // (fourteen refrigerants since specification v2.1), so this takes
      // records written around it. A partial answer would be the false clean
      // dry run again.
      const { prisma, records, service } = build();
      const widest = Math.max(...CATEGORIES.map((c) => recordActivityTypesFor(c).length));
      expect(widest).toBe(14);
      const junk = elsewhere(BULK_UPLOAD_MAX_ROWS * (widest + 1) + 1).map((r) => ({ ...r, periodValue: 'January' }));
      prisma.activityRecord.findMany.mockImplementation(table(junk));

      for (const options of [DRY, { dryRun: false }]) {
        await expect(
          service.import(
            standardUser(),
            csvFile([row({ category: 'Refrigerants', activityType: 'R-32', activityUnit: 'kg' })]),
            options,
          ),
        ).rejects.toBeInstanceOf(QueryTooBroadError);
      }
      expect(records.previewCreate).not.toHaveBeenCalled();
      expect(records.create).not.toHaveBeenCalled();
      expect(prisma.importBatch.create).not.toHaveBeenCalled();
    });
  });

  it('applies the slot-kind rule per slot: an untyped record in another month, site or category refuses nothing', async () => {
    const { prisma, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([
      { ...storedIn('Fuel', null), periodValue: 'February' },
      { ...storedIn('Fuel', null), locationId: LOC_1 },
      { ...storedIn('Natural Gas', null) },
    ]);

    const report = await service.import(
      standardUser(),
      csvFile([row({ ...FUEL, activityType: 'diesel' })]),
      DRY,
    );

    expect(report.errors).toEqual([]);
  });

  it('reports every coverage refusal, and a factor-library conflict, as no_factor with its own sentence', async () => {
    const { records, service } = build();
    records.previewCreate
      .mockRejectedValueOnce(new NoEmissionFactorError('Only placeholder factors cover it.', { code: 'placeholder_refused' }))
      .mockRejectedValueOnce(new FactorLibraryConflictError('ambiguous_factor', 'Two releases claim it.'));

    const report = await service.import(
      standardUser(),
      csvFile([row(), row({ periodValue: 'February' })]),
      DRY,
    );

    expect(report.errors).toEqual([
      expect.objectContaining({ row: 2, code: 'no_factor', message: 'Only placeholder factors cover it.' }),
      expect.objectContaining({ row: 3, code: 'no_factor', message: 'Two releases claim it.' }),
    ]);
  });
});

describe('import cooperative deadline', () => {
  it.each([false, true])('accounts for unstarted rows on dryRun=%s', async (dryRun) => {
    const { performance } = await import('node:perf_hooks');
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
    try {
      const { service, records, audit, prisma } = build();
      const original = (dryRun ? records.previewCreate : records.create).getMockImplementation()!;
      (dryRun ? records.previewCreate : records.create).mockImplementation(async (...args: any[]) => {
        const result = await (original as (...args: any[]) => unknown)(...args);
        time = 60_000;
        return result;
      });
      const report = await service.import(standardUser(), csvFile([row(), row({ periodValue: 'February' })]), { dryRun });
      expect(report.completion).toBe('deadline_exceeded');
      expect(report.accepted).toHaveLength(1);
      expect(report.errors).toMatchObject([{ row: 3, code: 'not_processed_deadline' }]);
      expect(audit.record.mock.calls[0][1].diff).toMatchObject({ acceptedCount: 1, rejectedCount: 0, notProcessedCount: 1, completion: 'deadline_exceeded' });
      if (dryRun) expect(prisma.importBatch.update).not.toHaveBeenCalled();
      else expect(prisma.importBatch.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'failed', acceptedCount: 1, rejectedCount: 0 }) }));
    } finally { clock.mockRestore(); }
  });
});

describe('review regression import', () => {
  it('M8: a deadline that passes during the final row still reports completed', async () => {
    const { performance } = await import('node:perf_hooks');
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
    try {
      const { service, records, audit } = build();
      const original = records.create.getMockImplementation()!;
      records.create.mockImplementation(async (...args: Parameters<typeof records.create>) => {
        const result = await (original as (...a: Parameters<typeof records.create>) => unknown)(...args);
        time = 60_000;
        return result;
      });
      const report = await service.import(standardUser(), csvFile([row()]), { dryRun: false });
      expect(report.errors).toEqual([]);
      expect(report.completion).toBe('completed');
      expect(audit.record.mock.calls[0][1].diff).toMatchObject({ completion: 'completed', notProcessedCount: 0 });
    } finally { clock.mockRestore(); }
  });
  it('M12: the import path applies the parser deadline', async () => {
    const { performance } = await import('node:perf_hooks');
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (time += 1));
    vi.stubEnv('IMPORT_PARSE_TIMEOUT_MS', '1');
    try {
      const { service } = build();
      await expect(service.import(standardUser(), csvFile([row()]), { dryRun: true })).rejects.toMatchObject({ status: 400 });
    } finally { clock.mockRestore(); vi.unstubAllEnvs(); }
  });
});

it('closes the import through the final audit transaction client, never the root client', async () => {
  const { service, audit, prisma } = build();
  const tx = { importBatch: { update: vi.fn().mockResolvedValue({}) } };
  audit.finalize.mockImplementation(async (_user, _entry, close) => { await close?.(tx); });
  await service.import(standardUser(), csvFile([row()]), { dryRun: false });
  expect(tx.importBatch.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'completed', acceptedCount: 1, rejectedCount: 0 }) }));
  expect(prisma.importBatch.update).not.toHaveBeenCalled();
});

describe('BulkUploadService — the figure the file is read as (LP4-04, D15, F09)', () => {
  // A file's numbers are dot-decimal in every language. The preview shows the
  // number read, so a Turkish `1.234` (meant as a thousand) is seen as 1.234
  // before it is applied; a comma is refused, never guessed.
  async function xlsxFile(activityValue: ExcelJS.CellValue, activityUnit = 'kWh'): Promise<Express.Multer.File> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Data');
    sheet.addRow(HEADER.split(','));
    sheet.addRow([SUB_1, '', 2024, 'monthly', 'January', 'Electricity', '', activityValue, activityUnit, '']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    return {
      originalname: 'data.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: buffer.length,
      buffer,
    } as Express.Multer.File;
  }

  const csvWith = (activityValue: string, activityUnit = 'kWh') =>
    // Quoted, as a spreadsheet writes a cell holding a comma.
    csvFile([row({ activityValue: `"${activityValue}"`, activityUnit })]);

  it('reads a CSV 1.234 as 1.234 and says so in the dry run, with the unit as stored', async () => {
    const { records, service } = build();

    const report = await service.import(standardUser(), csvWith('1.234', 'KWH'), DRY);

    expect(report.errors).toEqual([]);
    expect(report.accepted[0]).toMatchObject({ activityValue: 1.234, activityUnit: 'kWh' });
    // The preview priced the same number the row reports.
    expect(records.previewCreate.mock.calls[0][1]).toMatchObject({ activityValue: 1.234 });
  });

  it('reads an XLSX text cell 1.234 as 1.234 — the same rule as a CSV cell', async () => {
    const { service } = build();

    const report = await service.import(standardUser(), await xlsxFile('1.234'), DRY);

    expect(report.errors).toEqual([]);
    expect(report.accepted[0]).toMatchObject({ activityValue: 1.234, activityUnit: 'kWh' });
  });

  it.each([
    ['a CSV cell', 'csv'],
    ['an XLSX text cell', 'xlsx-text'],
    ['an XLSX numeric cell', 'xlsx-number'],
  ])('reports every digit of %s, on the dry run and the apply', async (_, kind) => {
    // 15 significant digits: a rounding to 7 or to 3 places must fail here.
    for (const options of [DRY, NOTHING]) {
      const { service } = build();
      const file =
        kind === 'csv' ? csvWith('1234.56789012345')
        : await xlsxFile(kind === 'xlsx-text' ? '1234.56789012345' : 1234.56789012345);
      const report = await service.import(standardUser(), file, options);
      expect(report.accepted[0].activityValue).toBe(1234.56789012345);
    }
  });

  it.each([
    ['0.000000000000000000015', 'csv'],
    ['0.000000000000000000015', 'xlsx-text'],
    ['0.0000012345678901234567', 'csv'],
    ['0.0000012345678901234567', 'xlsx-text'],
  ])('reports a small figure %s from a %s cell as the exact number read (Codex B9, #208)', async (raw, kind) => {
    const { service } = build();
    const file = kind === 'csv' ? csvWith(raw) : await xlsxFile(raw);

    const report = await service.import(standardUser(), file, DRY);

    expect(report.errors).toEqual([]);
    expect(report.accepted[0].activityValue).toBe(Number(raw));
  });

  it('never imports an unquoted comma figure — the CSV splits it into two cells, and the row is refused', async () => {
    // A hand-typed `…,1,5,kWh,`: the comma is the CSV's own separator. Safe
    // today because the shifted cells fail; pinned so no lenient parser joins
    // them back into a number.
    const { records, service } = build();
    const line = [SUB_1, '', '2024', 'monthly', 'January', 'Electricity', '', '1', '5', 'kWh'].join(',');

    const report = await service.import(standardUser(), csvFile([line]), NOTHING);

    expect(report.accepted).toEqual([]);
    expect(report.errors).toHaveLength(1);
    expect(records.create).not.toHaveBeenCalled();
  });

  it('takes a numeric XLSX cell as the number it holds', async () => {
    const { service } = build();

    const report = await service.import(standardUser(), await xlsxFile(1234.5), DRY);

    expect(report.accepted[0]).toMatchObject({ activityValue: 1234.5 });
  });

  it('reports the same figure on an apply as on the dry run', async () => {
    const { service } = build();

    const report = await service.import(standardUser(), csvWith('1.234'), NOTHING);

    expect(report.accepted[0]).toMatchObject({ activityValue: 1.234, activityUnit: 'kWh' });
  });

  it('reports what the created record holds on an apply, not what the row sent', async () => {
    // The write keeps 16 significant digits: 0.30000000000000004 lands as 0.3.
    const { records, service } = build();
    records.create.mockImplementationOnce((_user: unknown, dto: { periodValue: string }) =>
      Promise.resolve({
        id: 'rec-x', calculation: null, anomalyFlag: false, periodValue: dto.periodValue,
        varianceReason: null, activityValue: 0.3, activityUnit: 'kWh',
      }),
    );

    const report = await service.import(standardUser(), csvWith('0.30000000000000004', 'KWH'), NOTHING);

    expect(report.accepted[0]).toMatchObject({ recordId: 'rec-x', activityValue: 0.3, activityUnit: 'kWh' });
  });

  it.each([
    ['CSV', '1.234,5'],
    ['CSV', '1,5'],
    ['CSV', '1,200'],
    ['CSV', '-1,5'],
    ['XLSX', '1.234,5'],
    ['XLSX', '1,5'],
  ])('refuses a %s comma figure %s with wrong_decimal_separator, writing nothing', async (kind, raw) => {
    const { records, service } = build();
    const file = kind === 'CSV' ? csvWith(raw) : await xlsxFile(raw);

    const report = await service.import(standardUser(), file, NOTHING);

    expect(report.accepted).toEqual([]);
    expect(report.errors).toEqual([
      {
        row: 2,
        column: 'activityValue',
        code: 'wrong_decimal_separator',
        message: `"${raw}" uses a comma. Write the figure with a point for decimals and no thousands separator, such as 1234.5.`,
      },
    ]);
    expect(records.create).not.toHaveBeenCalled();
  });

  it.each(['1,5 kWh', 'abc,d', ',', '1e3'])('keeps invalid for %s — not a figure at all', async (raw) => {
    const { service } = build();

    const report = await service.import(standardUser(), csvWith(raw), DRY);

    expect(report.errors[0]).toMatchObject({ code: 'invalid', column: 'activityValue' });
  });

  it('refuses a numeric XLSX cell past what a plain figure can spell as not a number (pinned; filed)', async () => {
    // exceljs hands 1e21 back as "1e+21", which strictNumber refuses as text.
    const { service } = build();

    const report = await service.import(standardUser(), await xlsxFile(1e21), DRY);

    expect(report.errors[0]).toMatchObject({ code: 'invalid', column: 'activityValue' });
  });
});

describe('BulkUploadService — calculation inputs (LP4-02 PR4)', () => {
  const INPUT_HEADER = [
    'subsidiaryId', 'locationId', 'reportingYear', 'reportingPeriod', 'periodValue', 'category', 'activityType',
    'activityValue', 'activityUnit', 'varianceReason', 'ncvKcalPerSm3', 'billedGcvKcalPerSm3', 'volumeCorrectionFactor',
    'cvBasis', 'equipmentType', 'capacityKg', 'refillKg', 'leakRateChoice',
  ] as const;
  type Cells = Partial<Record<(typeof INPUT_HEADER)[number], string>>;
  const line = (over: Cells = {}) => {
    const cells: Cells = {
      subsidiaryId: SUB_1, reportingYear: '2025', reportingPeriod: 'annual', periodValue: 'Annual',
      category: 'Refrigerants', activityType: 'R-410A', activityUnit: 'kg',
      equipmentType: 'split_air_conditioner', capacityKg: '10', refillKg: '0', ...over,
    };
    return INPUT_HEADER.map((c) => cells[c] ?? '').join(',');
  };
  const gasRow = (over: Cells = {}) => line({
    category: 'Natural Gas', activityType: '', activityValue: '100', activityUnit: 'standard_cubic_metres',
    reportingPeriod: 'monthly', periodValue: 'January', equipmentType: '', capacityKg: '', refillKg: '', ...over,
  });
  const file = (...lines: string[]) => csvFile([], { buffer: Buffer.from([INPUT_HEADER.join(','), ...lines].join('\n')) });

  it('builds one refrigerant record from its equipment lines: their capacities summed, the lines as parameters', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      line(),
      line({ equipmentType: 'chiller', capacityKg: '20.5', refillKg: '1.25', leakRateChoice: 'alternative' }),
    ), DRY);
    expect(report.errors).toEqual([]);
    expect(report.totalRows).toBe(1);
    expect(records.previewCreate).toHaveBeenCalledTimes(1);
    const dto = records.previewCreate.mock.calls[0][1];
    expect(dto.activityValue).toBe(30.5);
    expect(dto.parameters).toEqual({ equipment: [
      { equipmentType: 'split_air_conditioner', capacityKg: 10, refillKg: 0, leakRateChoice: 'default' },
      { equipmentType: 'chiller', capacityKg: 20.5, refillKg: 1.25, leakRateChoice: 'alternative' },
    ] });
    expect(report.accepted).toHaveLength(1);
    expect(report.accepted[0]).toMatchObject({ row: 2, lineRows: [2, 3], activityValue: 30.5, parameters: dto.parameters });
  });

  it('imports an Electricity row as a plain grid record, with no parameters (self-gen-model)', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(line({
      category: 'Electricity', activityType: '', activityValue: '600000', activityUnit: 'kWh',
      reportingPeriod: 'monthly', periodValue: 'January', equipmentType: '', capacityKg: '', refillKg: '',
    })), DRY);
    expect(report.errors).toEqual([]);
    expect(records.previewCreate).toHaveBeenCalledTimes(1);
    expect(records.previewCreate.mock.calls[0][1].parameters ?? null).toBeNull();
    expect(report.accepted[0]).toMatchObject({ category: 'Electricity', activityValue: 600000, parameters: null });
  });

  it('keeps a record of one line as a record of one row, and accepts a refill alone', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(line({ capacityKg: '0', refillKg: '2' })), DRY);
    expect(report.errors).toEqual([]);
    expect(records.previewCreate.mock.calls[0][1].activityValue).toBe(0);
    expect(report.accepted[0].lineRows).toBeUndefined();
  });

  it('groups lines across spellings of one record, and keeps two gases apart', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      line(),
      line({ subsidiaryId: SUB_1.toUpperCase(), periodValue: 'annual', equipmentType: 'chiller' }),
      line({ activityType: 'R-32' }),
    ), DRY);
    expect(report.errors).toEqual([]);
    expect(report.totalRows).toBe(2);
    expect(records.previewCreate).toHaveBeenCalledTimes(2);
    expect(report.accepted.map((a) => a.lineRows ?? [a.row])).toEqual([[2, 3], [4]]);
  });

  it('refuses a refrigerant record whole, on the line at fault, naming every line', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      line(),
      line({ equipmentType: 'refrigerator', leakRateChoice: 'alternative' }),
    ), DRY);
    expect(records.previewCreate).not.toHaveBeenCalled();
    expect(report.accepted).toEqual([]);
    expect(report.errors).toEqual([expect.objectContaining({ row: 3, column: 'leakRateChoice', code: 'invalid' })]);
    expect(report.errors[0].message).toMatch(/^Rows 2, 3 are one gas's record, and none was imported\. /);
    expect(report.totalRows).toBe(1);
  });

  it.each([
    ['a quantity on a line', { activityValue: '10' }, 'activityValue'],
    ['an unknown equipment type', { equipmentType: 'kettle' }, 'equipmentType'],
    ['a missing refill', { refillKg: '' }, 'refillKg'],
    ['a comma figure', { capacityKg: '"1,5"' }, 'capacityKg'],
    ['a negative capacity', { capacityKg: '-1' }, 'capacityKg'],
    ['neither a capacity nor a refill', { capacityKg: '0', refillKg: '0' }, 'capacityKg'],
    ['an unknown leak rate choice', { leakRateChoice: 'lowest' }, 'leakRateChoice'],
    ['a gas input on a refrigerant line', { ncvKcalPerSm3: '8100' }, 'ncvKcalPerSm3'],
    // ng-kwh-engine: the basis column is a gas input too, never silently dropped.
    ['a calorific basis on a refrigerant line', { cvBasis: 'net' }, 'cvBasis'],
  ])('refuses %s on its own cell', async (_case, over, column) => {
    const { service } = build();
    const report = await service.import(standardUser(), file(line(over as Cells)), DRY);
    expect(report.errors).toEqual([expect.objectContaining({ row: 2, column })]);
    expect(report.errors[0].code).toBe((over as Cells).capacityKg === '"1,5"' ? 'wrong_decimal_separator' : 'invalid');
  });

  it('refuses a second line of one equipment type, and lines that disagree on the record', async () => {
    const { service } = build();
    const repeated = await service.import(standardUser(), file(line(), line()), DRY);
    expect(repeated.errors).toEqual([expect.objectContaining({ row: 3, column: 'equipmentType' })]);
    const units = await service.import(standardUser(), file(line(), line({ equipmentType: 'chiller', varianceReason: 'other' })), DRY);
    expect(units.errors).toEqual([expect.objectContaining({ row: 3, column: 'varianceReason' })]);
  });

  // UAT round 4, BUG-12: Fire Suppression rows use the same columns, in kilograms.
  const fireRow = (over: Cells = {}) => line({
    category: 'Fire Suppression', activityType: 'CO2', equipmentType: 'fire_extinguisher', capacityKg: '6', ...over,
  });

  it('builds one Fire Suppression record of 51 kg from a CO2 extinguisher and a CO2 system', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      fireRow(),
      fireRow({ equipmentType: 'fire_suppression_system', capacityKg: '45' }),
    ), DRY);
    expect(report.errors).toEqual([]);
    expect(report.totalRows).toBe(1);
    const dto = records.previewCreate.mock.calls[0][1];
    expect(dto).toMatchObject({ category: 'Fire Suppression', activityType: 'CO2', activityValue: 51 });
    expect(dto.parameters).toEqual({ equipment: [
      { equipmentType: 'fire_extinguisher', capacityKg: 6, refillKg: 0, leakRateChoice: 'default' },
      { equipmentType: 'fire_suppression_system', capacityKg: 45, refillKg: 0, leakRateChoice: 'default' },
    ] });
    expect(report.accepted[0]).toMatchObject({ row: 2, lineRows: [2, 3], activityValue: 51 });
  });

  it('keeps a Fire Suppression record apart from a Refrigerants record of the same gas and slot', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      fireRow({ activityType: 'HFC-227ea', equipmentType: 'fire_suppression_system', capacityKg: '40' }),
      line({ activityType: 'HFC-227ea', equipmentType: 'fire_suppression_system', capacityKg: '30' }),
    ), DRY);
    expect(report.errors).toEqual([]);
    expect(report.totalRows).toBe(2);
    expect(records.previewCreate.mock.calls.map((c) => [c[1].category, c[1].activityValue])).toEqual([
      ['Fire Suppression', 40],
      ['Refrigerants', 30],
    ]);
  });

  it.each([
    ['a split air conditioner', { equipmentType: 'split_air_conditioner' }, 'equipmentType', /split_air_conditioner is not a Fire Suppression equipment type\. Use one of: fire_extinguisher, fire_suppression_system, transformer_breaker\./],
    ['the alternative rate', { leakRateChoice: 'alternative' }, 'leakRateChoice', /fire_suppression_system has no alternative leak rate/],
  ])('refuses a Fire Suppression record whole when a line names %s, on its row, writing nothing', async (_what, over, column, message) => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      fireRow(),
      fireRow({ equipmentType: 'fire_suppression_system', capacityKg: '45', ...(over as Cells) }),
    ), NOTHING);
    expect(records.create).not.toHaveBeenCalled();
    expect(report.accepted).toEqual([]);
    expect(report.errors).toEqual([expect.objectContaining({ row: 3, column, code: 'invalid' })]);
    expect(report.errors[0].message).toMatch(message);
  });

  // PR #360 review: two independent records. The bulk contract (WP8) writes
  // record by record, so the valid CO2 record is written and the refused SF6
  // record writes none of its lines.
  it('refuses a Fire Suppression record with a cooling device whole, beside a valid record of another gas', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      fireRow(),
      fireRow({ activityType: 'SF6', equipmentType: 'transformer_breaker', capacityKg: '10' }),
      fireRow({ activityType: 'SF6', equipmentType: 'split_air_conditioner', capacityKg: '5' }),
    ), NOTHING);
    expect(report.errors).toEqual([expect.objectContaining({ row: 4, column: 'equipmentType', code: 'invalid' })]);
    expect(report.errors[0].message).toMatch(/^Rows 3, 4 are one gas's record, and none was imported\. /);
    expect(records.create).toHaveBeenCalledTimes(1);
    expect(records.create.mock.calls[0][1]).toMatchObject({ category: 'Fire Suppression', activityType: 'CO2', activityValue: 6 });
    expect(records.create.mock.calls.some((c) => c[1].activityType === 'SF6')).toBe(false);
    expect(report.accepted.map((a) => a.row)).toEqual([2]);
  });

  it('checks a refrigerant record against the stored slots and the rest of the file', async () => {
    const { prisma, service } = build();
    prisma.activityRecord.findMany.mockResolvedValue([{
      subsidiaryId: SUB_1, locationId: null, reportingYear: 2025, reportingPeriod: 'annual', periodValue: 'Annual',
      category: 'Refrigerants', activityType: 'R-410A',
    }]);
    const stored = await service.import(standardUser(), file(line(), line({ equipmentType: 'chiller' })), DRY);
    expect(stored.errors).toEqual([expect.objectContaining({ row: 2, code: 'duplicate_existing' })]);
  });

  it('reads the Natural Gas inputs and echoes them', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      gasRow({ billedGcvKcalPerSm3: '9349.174' }),
      gasRow({ periodValue: 'February', activityUnit: 'cubic_metres', volumeCorrectionFactor: '0.97', ncvKcalPerSm3: '8100' }),
    ), DRY);
    expect(report.errors).toEqual([]);
    expect(records.previewCreate.mock.calls.map(([, dto]) => dto.parameters)).toEqual([
      { billedGcvKcalPerSm3: 9349.174 },
      { ncvKcalPerSm3: 8100, volumeCorrectionFactor: 0.97 },
    ]);
    expect(report.accepted.map((a) => a.parameters)).toEqual([
      { billedGcvKcalPerSm3: 9349.174 },
      { ncvKcalPerSm3: 8100, volumeCorrectionFactor: 0.97 },
    ]);
  });

  it('a CSV decimal read as a small NCV is refused in the dry run, naming the range, and nothing is written', async () => {
    const { prisma, records, service } = build();
    const sentence = 'A typed net calorific value must be between 7300 and 9396 kcal/Sm³, the range the factor release accepts.';
    records.previewCreate.mockRejectedValue(new CalculationInputError('ncv_out_of_range', sentence));

    const report = await service.import(standardUser(), file(gasRow({ ncvKcalPerSm3: '8.250' } as Cells)), DRY);

    expect(records.previewCreate.mock.calls[0][1].parameters).toEqual({ ncvKcalPerSm3: 8.25 });
    expect(report.errors).toEqual([{ row: 2, column: null, code: 'invalid', message: sentence }]);
    expect(prisma.importBatch.create).not.toHaveBeenCalled();
    expect(records.create).not.toHaveBeenCalled();
  });

  it.each([
    ['both calorific values', { ncvKcalPerSm3: '8100', billedGcvKcalPerSm3: '9300' }, 'billedGcvKcalPerSm3'],
    ['a zero', { volumeCorrectionFactor: '0' }, 'volumeCorrectionFactor'],
    ['text', { ncvKcalPerSm3: 'default' }, 'ncvKcalPerSm3'],
    ['a gas input on Electricity', { category: 'Electricity', activityUnit: 'kWh', ncvKcalPerSm3: '8100' }, 'ncvKcalPerSm3'],
    ['an equipment column on Natural Gas', { equipmentType: 'chiller' }, 'equipmentType'],
  ])('refuses %s on its own cell, before the record service sees it', async (_case, over, column) => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(gasRow(over as Cells)), DRY);
    expect(report.errors).toEqual([expect.objectContaining({ row: 2, column, code: 'invalid' })]);
    expect(records.previewCreate).not.toHaveBeenCalled();
  });

  describe('a bill in kWh or MWh and its calorific basis (ng-kwh-engine)', () => {
    const billRow = (over: Cells = {}) => gasRow({ activityUnit: 'kWh', activityValue: '1000', ...over });

    it('reads the basis in any letter case, sends it lower-case, and echoes it', async () => {
      const { records, service } = build();
      const report = await service.import(standardUser(), file(
        billRow({ cvBasis: 'GROSS' }),
        billRow({ periodValue: 'February', activityUnit: 'MWh', activityValue: '1', cvBasis: ' Net ' }),
      ), DRY);
      expect(report.errors).toEqual([]);
      expect(records.previewCreate.mock.calls.map(([, dto]) => dto.parameters)).toEqual([{ cvBasis: 'gross' }, { cvBasis: 'net' }]);
      expect(report.accepted.map((a) => a.parameters)).toEqual([{ cvBasis: 'gross' }, { cvBasis: 'net' }]);
    });

    it('reads a missing basis as the engine\'s input refusal, `invalid` with its sentence, never `no_factor`', async () => {
      const { prisma, records, service } = build();
      const sentence = 'A natural gas bill in kWh in Türkiye states its calorific basis, net or gross.';
      records.previewCreate.mockRejectedValue(new CalculationInputError('parameters_required', sentence, { input: 'cvBasis' }));
      const report = await service.import(standardUser(), file(billRow()), DRY);
      expect(records.previewCreate.mock.calls[0][1].parameters).toBeUndefined();
      expect(report.errors).toEqual([{ row: 2, column: null, code: 'invalid', message: sentence }]);
      expect(prisma.importBatch.create).not.toHaveBeenCalled();
      expect(records.create).not.toHaveBeenCalled();
    });

    it.each([
      ['a basis that is not net or gross', { cvBasis: 'brut' }],
      ['a basis given as a number', { cvBasis: '1' }],
    ])('refuses %s on its own cell, naming both values', async (_case, over) => {
      const { records, service } = build();
      const report = await service.import(standardUser(), file(billRow(over as Cells)), DRY);
      expect(report.errors).toEqual([expect.objectContaining({ row: 2, column: 'cvBasis', code: 'invalid' })]);
      expect(report.errors[0].message).toMatch(/net or gross/);
      expect(records.previewCreate).not.toHaveBeenCalled();
    });

    it('refuses a basis on an Electricity row, as any gas input there', async () => {
      const { records, service } = build();
      const report = await service.import(standardUser(), file(gasRow({ category: 'Electricity', activityUnit: 'kWh', cvBasis: 'net' })), DRY);
      expect(report.errors).toEqual([expect.objectContaining({ row: 2, column: 'cvBasis', code: 'invalid' })]);
      expect(records.previewCreate).not.toHaveBeenCalled();
    });

    it('writes the basis on the import, and nothing on the dry run', async () => {
      const { prisma, records, service } = build();
      const dry = await service.import(standardUser(), file(billRow({ cvBasis: 'gross' })), DRY);
      expect(dry.errors).toEqual([]);
      expect(records.create).not.toHaveBeenCalled();
      expect(prisma.importBatch.create).not.toHaveBeenCalled();
      await service.import(standardUser(), file(billRow({ cvBasis: "gross" })), NOTHING);
      expect(records.create.mock.calls[0][1].parameters).toEqual({ cvBasis: 'gross' });
    });
  });

  it('passes a row with no inputs as before, its parameters null', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(gasRow()), DRY);
    expect(records.previewCreate.mock.calls[0][1].parameters).toBeUndefined();
    expect(report.accepted[0].parameters).toBeNull();
  });

  it('keeps one record whole across spellings of its year (review finding)', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(
      line(),
      line({ reportingYear: '2025.0', equipmentType: 'chiller' }),
      line({ reportingYear: '02025', equipmentType: 'refrigerator' }),
    ), DRY);
    expect(report.errors).toEqual([]);
    expect(report.totalRows).toBe(1);
    expect(records.previewCreate.mock.calls[0][1].parameters.equipment).toHaveLength(3);
  });

  it('names every line of a record the record service refuses, before the bound can cut it', async () => {
    const { records, service } = build();
    records.previewCreate.mockRejectedValueOnce(new BadRequestException('A refrigerant record in Türkiye is annual: its leak rates are yearly.'));
    const report = await service.import(standardUser(), file(line(), line({ equipmentType: 'chiller' })), DRY);
    expect(report.errors).toEqual([expect.objectContaining({ row: 2, code: 'invalid' })]);
    expect(report.errors[0].message).toMatch(/^Rows 2, 3 are one gas's record, and none was imported\. A refrigerant record/);
  });

  it('refuses a line with no equipment type, saying the column is required', async () => {
    const { service } = build();
    const report = await service.import(standardUser(), file(line({ equipmentType: '', capacityKg: '5' })), DRY);
    expect(report.errors).toEqual([expect.objectContaining({ row: 2, column: 'equipmentType' })]);
    expect(report.errors[0].message).toMatch(/^equipmentType is required on an equipment line/);
  });

  it('names every line of a record the deadline stops (review finding)', async () => {
    const { performance } = await import('node:perf_hooks');
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
    try {
      const { records, service } = build();
      const original = records.previewCreate.getMockImplementation()!;
      records.previewCreate.mockImplementation(async (...args: any[]) => {
        const result = await (original as (...a: any[]) => unknown)(...args);
        time = 60_000;
        return result;
      });
      const report = await service.import(standardUser(), file(
        gasRow(),
        line(),
        line({ equipmentType: 'chiller' }),
      ), DRY);
      expect(report.totalRows).toBe(2);
      expect(report.errors).toEqual([expect.objectContaining({ row: 3, code: 'not_processed_deadline' })]);
      expect(report.errors[0].message).toMatch(/^Rows 3, 4 are one gas's record/);
    } finally {
      clock.mockRestore();
    }
  });

  // Codex review of #281 (P2): a sibling row of the same record with no
  // equipment cell split off, so the equipment group was written alone.
  const bare = (over: Cells = {}) => line({ equipmentType: '', capacityKg: '', refillKg: '', leakRateChoice: '', activityValue: '20', ...over });
  it.each([
    ['an equipment line, then a bare row', () => [line(), bare()], 3],
    ['a bare row, then an equipment line', () => [bare(), line()], 2],
    ['an equipment line, then a row with every equipment cell blank and no quantity', () => [line(), bare({ activityValue: '' })], 3],
  ])('refuses the whole record for %s of the same gas, on either path', async (_case, rows, faultRow) => {
    for (const dryRun of [true, false]) {
      const { records, service } = build();
      const report = await service.import(standardUser(), file(...rows()), { dryRun });
      expect(records.previewCreate).not.toHaveBeenCalled();
      expect(records.create).not.toHaveBeenCalled();
      expect(report.accepted).toEqual([]);
      expect(report.totalRows).toBe(1);
      expect(report.errors).toEqual([expect.objectContaining({ row: faultRow, code: 'invalid', lineRows: [2, 3] })]);
      expect(report.errors[0].message).toMatch(/^Rows 2, 3 are one gas's record, and none was imported\. /);
    }
  });

  it('keeps a legacy Refrigerants row with no equipment anywhere in its record as before', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(bare({ reportingPeriod: 'monthly', periodValue: 'January' })), DRY);
    expect(report.errors).toEqual([]);
    expect(records.previewCreate.mock.calls[0][1]).toMatchObject({ activityValue: 20 });
    expect(records.previewCreate.mock.calls[0][1].parameters).toBeUndefined();
  });

  it('applies a refrigerant record once, and reports what the record stores', async () => {
    const { records, service } = build();
    const report = await service.import(standardUser(), file(line(), line({ equipmentType: 'chiller' })), { dryRun: false });
    expect(records.create).toHaveBeenCalledTimes(1);
    expect(report.accepted).toEqual([expect.objectContaining({ lineRows: [2, 3], activityValue: 20 })]);
  });
});

describe('BulkUploadService — a standard user\'s categories (INC-2.6 §1, §7.3)', () => {
  // Spec: activity-data-entry, "Bulk upload refuses rows outside a standard
  // user's categories" — scenario "A mixed file".
  const ELECTRICITY_ONLY = { [SUB_1]: ['Electricity'] } as RequestUser['categoryGrants'];
  const fuelRow = () => row({ category: 'Fuel', activityType: 'diesel', activityUnit: 'litres' });

  /**
   * The record service's own category gate in front of the stubbed preview
   * and create — the REAL `assertCategoryGranted`, so what is asserted is the
   * gate's error travelling through the bulk issue mapper, not a stand-in.
   */
  function gated() {
    const built = build();
    const preview = built.records.previewCreate.getMockImplementation()!;
    const create = built.records.create.getMockImplementation()!;
    built.records.previewCreate.mockImplementation(async (user: RequestUser, dto: any) => {
      assertCategoryGranted(user, dto.subsidiaryId, dto.category);
      return preview(user, dto);
    });
    built.records.create.mockImplementation(async (user: RequestUser, dto: any, provenance?: any) => {
      assertCategoryGranted(user, dto.subsidiaryId, dto.category);
      return create(user, dto, provenance);
    });
    return built;
  }

  it('dry run: reports the Fuel row category_not_granted on its category column, the Electricity row valid, and stores nothing', async () => {
    const { prisma, records, storage, service } = gated();

    const report = await service.import(
      standardUser({ categoryGrants: ELECTRICITY_ONLY }),
      csvFile([row(), fuelRow()]),
      DRY,
    );

    expect(report.accepted.map((a) => a.row)).toEqual([2]);
    expect(report.errors).toEqual([
      expect.objectContaining({ row: 3, column: 'category', code: 'category_not_granted' }),
    ]);
    // The refusal names the category, as the record API's 403 does.
    expect(report.errors[0].message).toContain('"Fuel"');
    expect(records.create).not.toHaveBeenCalled();
    expect(prisma.activityRecord.create).not.toHaveBeenCalled();
    expect(prisma.importBatch.create).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('dry run: a file of ungranted rows only is a report of row errors, not one whole-file 403', async () => {
    // `CategoryNotGrantedError` is a ForbiddenException; only the ROLE
    // refusal may abort the loop, so a first-row category refusal must not.
    const { service } = gated();

    const report = await service.import(
      standardUser({ categoryGrants: ELECTRICITY_ONLY }),
      csvFile([fuelRow(), row({ category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', periodValue: 'February' })]),
      DRY,
    );

    expect(report.accepted).toEqual([]);
    expect(report.errors.map((e) => [e.row, e.column, e.code])).toEqual([
      [2, 'category', 'category_not_granted'],
      [3, 'category', 'category_not_granted'],
    ]);
  });

  it('apply: creates only the granted row; the Fuel row is the same row error, and the batch counts it', async () => {
    const { prisma, records, audit, service } = gated();

    const report = await service.import(
      standardUser({ categoryGrants: ELECTRICITY_ONLY }),
      csvFile([row(), fuelRow()]),
      NOTHING,
    );

    expect(report.accepted).toEqual([expect.objectContaining({ row: 2, recordId: 'rec-1', category: 'Electricity' })]);
    expect(report.errors).toEqual([
      expect.objectContaining({ row: 3, column: 'category', code: 'category_not_granted' }),
    ]);
    // Exactly one record came out of the write path: the ungranted row is
    // refused before its slot checks and never reaches `create` (security
    // review: a slot check first would tell whether a hidden record exists).
    expect(seq).toBe(1);
    expect(records.create).toHaveBeenCalledTimes(1);
    expect(prisma.importBatch.update.mock.calls[0][0]).toMatchObject({
      data: { status: 'completed', acceptedCount: 1, rejectedCount: 1 },
    });
    expect(audit.record.mock.calls[0][1].diff).toMatchObject({ acceptedCount: 1, rejectedCount: 1 });
  });

  it('a category ticked on ANOTHER company does not open it on this one', async () => {
    const { service } = gated();

    const report = await service.import(
      standardUser({
        accessibleSubsidiaryIds: [SUB_1, SUB_9],
        categoryGrants: { [SUB_1]: ['Electricity'], [SUB_9]: ['Fuel'] },
      }),
      csvFile([fuelRow()]),
      DRY,
    );

    expect(report.accepted).toEqual([]);
    expect(report.errors).toEqual([expect.objectContaining({ row: 2, code: 'category_not_granted' })]);
  });

  it.each([
    ['super_admin', {}],
    ['masterkey', {}],
  ] as const)('a %s\'s same file is not narrowed by category, in the dry run and the apply', async (role, categoryGrants) => {
    for (const dryRun of [true, false]) {
      seq = 0;
      const { records, service } = gated();

      const report = await service.import(
        standardUser({ role, categoryGrants }),
        csvFile([row(), fuelRow()]),
        { dryRun },
      );

      expect(report.errors).toEqual([]);
      expect(report.accepted.map((a) => a.row)).toEqual([2, 3]);
      expect((dryRun ? records.previewCreate : records.create)).toHaveBeenCalledTimes(2);
    }
  });
});

describe("BulkUploadService — the reporting company before an apply (owner review of WP8, P2)", () => {
  it("a dry run names each row's reporting company: the preview's, or the row's own when it answers none", async () => {
    const { records, service } = build();
    records.previewCreate
      .mockResolvedValueOnce({ subsidiaryId: SUB_1, locationId: null, periodValue: 'January', calculation: SNAPSHOT, scope: 2, verdict: { anomalous: false, priorCount: 0, baseline: null }, reportedBySubsidiaryId: 'main-co' })
      .mockResolvedValueOnce({ subsidiaryId: SUB_1, locationId: null, periodValue: 'February', calculation: SNAPSHOT, scope: 2, verdict: { anomalous: false, priorCount: 0, baseline: null }, reportedBySubsidiaryId: null });
    const report = await service.import(standardUser(), csvFile([row(), row({ periodValue: 'February' })]), DRY);
    expect(report.accepted.map((a) => a.reportedBySubsidiaryId)).toEqual(['main-co', SUB_1]);
  });

  it("an apply names the stored record's", async () => {
    const { records, service } = build();
    records.create.mockImplementationOnce((_user: unknown, dto: { periodValue: string; activityValue: number; activityUnit: string }) =>
      Promise.resolve({ id: 'rec-x', calculation: SNAPSHOT, anomalyFlag: false, periodValue: dto.periodValue, varianceReason: null, activityValue: dto.activityValue, activityUnit: dto.activityUnit, parameters: null, reportedBySubsidiaryId: 'main-co' }));
    const report = await service.import(standardUser(), csvFile([row()]), NOTHING);
    expect(report.accepted[0]?.reportedBySubsidiaryId).toBe('main-co');
  });
});

describe("BulkUploadService — a company moved to another organisation (owner's fourth review of WP8, P2)", () => {
  it("answers its rows as unknown, never with that organisation's stored slots — dry run and apply", async () => {
    for (const mode of [DRY, NOTHING]) {
      const { prisma, records, service } = build();
      // The slot read sees a stored record (the other organisation's); the later read shows the move.
      prisma.activityRecord.findMany.mockResolvedValue([
        { subsidiaryId: SUB_1, locationId: null, reportingYear: 2024, reportingPeriod: 'monthly', periodValue: 'January', category: 'Electricity', activityType: null },
      ]);
      prisma.subsidiary.findMany.mockImplementation((async (args?: { where?: { id?: { in?: string[] } }; select?: { organisationId?: boolean } }) =>
        args?.select?.organisationId ? (args.where?.id?.in ?? []).map((id) => ({ id, organisationId: 'org-elsewhere' })) : []) as never);
      const report = await service.import(standardUser(), csvFile([row()]), mode);
      expect(report.errors).toEqual([expect.objectContaining({ row: 2, code: 'not_found' })]);
      expect(records.previewCreate).not.toHaveBeenCalled();
      expect(records.create).not.toHaveBeenCalled();
    }
  });
});
