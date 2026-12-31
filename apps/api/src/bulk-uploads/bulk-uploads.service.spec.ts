import { companyDeclaration } from '../../test/fixtures/company-declaration';
import { authorityRows } from '../../test/helpers';
import { ForbiddenException, Logger, PayloadTooLargeException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@tonyai/db';
import { BULK_OUT_OF_SCOPE, foldCompanyName, type UserRole } from '@tonyai/shared-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import type { RequestUser } from '../auth/auth.types';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageIntentsService } from '../storage/storage-intents.service';
import { StorageObjectTooLargeError, type StorageService } from '../storage/storage.service';
import { BulkMappingsService } from './bulk-mappings.service';
import { BulkUploadsService } from './bulk-uploads.service';
import type { BulkChoicesDto } from './dto/bulk-upload.dto';
import type { BulkPackageFormationService } from './package-formation.service';

/**
 * The bulk upload's API (phase3 design D9–D11; tasks 9.2–9.5), DB-free over
 * an in-memory organisation: the draft stored whole or not at all, discarded
 * with its file, another organisation answered as unknown, the preview
 * writing nothing, overlapping files adding only new rows, a grant withdrawn
 * before sending forming nothing for its company, the same file again sending
 * only rows not stored (refused "uploaded before" when it adds none), equal
 * rows with no record number and no time all sent, and the saved choices — refused to a standard
 * user, corrected for the next upload, never read across organisations.
 */

const ORG = '0a0a0a0a-0000-4000-8000-000000000001';
const OTHER_ORG = '0b0b0b0b-0000-4000-8000-000000000002';
const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const C = 'cccccccc-0000-4000-8000-00000000000c';
const X = 'dddddddd-0000-4000-8000-00000000000d'; // another organisation's company
const MASTERKEY = '11111111-0000-4000-8000-000000000001';
const REPORTER = '22222222-0000-4000-8000-000000000002';
const STANDARD = '33333333-0000-4000-8000-000000000003';
const AUDITOR = '44444444-0000-4000-8000-000000000004';
const OUTSIDER = '55555555-0000-4000-8000-000000000005';

const MC = 'Mobile Combustion';

// ── The in-memory database ──────────────────────────────────────────────────

type Row = Record<string, any>;

interface Db {
  importBatches: Row[];
  bulkRows: Row[];
  bulkMappings: Row[];
  dedupeKeys: Row[];
  profiles: Row[];
  subsidiaries: Row[];
  locations: Row[];
  activityRecords: Row[];
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if (k === 'organisation') return matches(row.organisation ?? { archivedAt: null }, v);
      if ('in' in v) return (v.in as unknown[]).includes(row[k]);
      if ('not' in v) return row[k] !== v.not;
      if ('notIn' in v) return !(v.notIn as unknown[]).includes(row[k]);
      if ('lt' in v) return row[k] instanceof Date && v.lt instanceof Date && row[k].getTime() < v.lt.getTime();
    }
    // A column the fixture leaves out reads as SQL NULL (PR2: `retiredAt`).
    if (v === null) return row[k] === null || row[k] === undefined;
    return row[k] === v;
  });
}

function sqlOf(strings: TemplateStringsArray | string[]): string {
  return Array.from(strings).join('?').replace(/\s+/g, ' ');
}

function fakePrisma(db: Db) {
  let seq = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, seq++));
  const client: Row = {
    importBatch: {
      // PR2: stale intakes to expire — none by default.
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async ({ where }: Row) => db.importBatches.filter((r) => matches(r, where)).at(-1) ?? null),
      findUniqueOrThrow: vi.fn(async ({ where }: Row) => {
        const r = db.importBatches.find((x) => x.id === where.id);
        if (!r) throw new Error('not found');
        return { ...r };
      }),
      create: vi.fn(async ({ data }: Row) => {
        const row = { status: 'processing', acceptedCount: null, rejectedCount: null, completedAt: null, createdAt: now(), updatedAt: now(), ...data };
        db.importBatches.push(row);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const hit = db.importBatches.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      update: vi.fn(async ({ where, data }: Row) => {
        // No sent-file index any more (owner decision 2026-12-01, option C): a file may be sent twice.
        const r = db.importBatches.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return { ...r };
      }),
    },
    bulkMapping: {
      findMany: vi.fn(async ({ where }: Row) => db.bulkMappings.filter((r) => matches(r, where)).map((r) => ({ ...r }))),
      findFirst: vi.fn(async ({ where }: Row) => db.bulkMappings.find((r) => matches(r, where)) ?? null),
      findUniqueOrThrow: vi.fn(async ({ where }: Row) => ({ ...db.bulkMappings.find((r) => r.id === where.id)! })),
      // The insert skips a key already saved (`skipDuplicates`) and returns only what it stored.
      createManyAndReturn: vi.fn(async ({ data }: Row) => {
        const stored: Row[] = [];
        for (const d of data as Row[]) {
          const dup = db.bulkMappings.some(
            (m) => m.organisationId === d.organisationId && m.category === d.category && m.kind === d.kind && (m.fieldKey ?? null) === (d.fieldKey ?? null) && m.foldedKey === d.foldedKey,
          );
          if (dup) continue;
          const row: Row = { id: `map-${db.bulkMappings.length + 1}`, fieldKey: null, value: null, subsidiaryId: null, locationId: null, savedAt: now(), updatedBy: null, updatedAt: null, ...d };
          db.bulkMappings.push(row);
          stored.push({ kind: row.kind });
        }
        return stored;
      }),
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const hit = db.bulkMappings.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, { ...data, value: data.value === Prisma.DbNull ? null : (data.value ?? r.value) }));
        return { count: hit.length };
      }),
      deleteMany: vi.fn(async ({ where }: Row) => {
        const before = db.bulkMappings.length;
        db.bulkMappings = db.bulkMappings.filter((r) => !matches(r, where));
        return { count: before - db.bulkMappings.length };
      }),
    },

    boundaryDeclaration: { findMany: vi.fn(async ({ where, select }) =>
      where.reportingYear.in.map((year: number) => companyDeclaration(year, select.entities.where.subsidiaryId.in))) },
    subsidiary: {
      findMany: vi.fn(async ({ where }: Row) => db.subsidiaries.filter((r) => matches(r, where)).map((r) => ({ ...r }))),
    },
    location: {
      findMany: vi.fn(async ({ where }: Row) => db.locations.filter((r) => matches(r, where)).map((r) => ({ ...r }))),
    },
    profile: {
      findUnique: vi.fn(async ({ where }: Row) => {
        const p = db.profiles.find((x) => x.id === where.id);
        // Each access row carries its organisation, as the table does.
        return p ? { ...p, subsidiaryAccess: p.subsidiaryAccess.map((a: Row) => ({ organisationId: p.organisationId, ...a })) } : null;
      }),
    },
    // phase3-round2-foundation: each profile's one membership, in its organisation.
    organisationMembership: {
      findUnique: vi.fn(async ({ where }: Row) => {
        const key = where.profileId_organisationId;
        const p = db.profiles.find((x) => x.id === key.profileId && x.organisationId === key.organisationId);
        return p ? { organisationId: p.organisationId, role: p.role, acceptedAt: new Date('2026-01-01'), removedAt: null, organisation: { offboardedAt: null } } : null;
      }),
    },
    fuelDedupeKey: {
      findUnique: vi.fn(async ({ where }: Row) => db.dedupeKeys.find((k) => k.organisationId === where.organisationId) ?? null),
      createMany: vi.fn(async ({ data }: Row) => {
        const d = (data as Row[])[0]!;
        if (db.dedupeKeys.some((k) => k.organisationId === d.organisationId)) return { count: 0 };
        db.dedupeKeys.push(d);
        return { count: 1 };
      }),
    },
    fuelRow: { findFirst: vi.fn(async () => null) },
    activityRecord: {
      findMany: vi.fn(async ({ where }: Row) =>
        db.activityRecords.filter(
          (r) =>
            r.category === where.category &&
            where.subsidiaryId.in.includes(r.subsidiaryId) &&
            where.reportingYear.in.includes(r.reportingYear) &&
            where.activityType.in.includes(r.activityType) &&
            where.reportingPeriod.in.includes(r.reportingPeriod) &&
            r.status !== where.status.not,
        ),
      ),
    },
    bulkRow: {
      findFirst: vi.fn(async ({ where }: Row) => db.bulkRows.find((r) => r.organisationId === where.organisationId && r.dedupeDigest) ?? null),
      groupBy: vi.fn(async ({ where }: Row) => {
        const groups = new Map<string, Row>();
        for (const r of db.bulkRows.filter((x) => matches(x, where))) {
          const key = `${r.subsidiaryId}|${r.locationId}`;
          const g = groups.get(key) ?? { subsidiaryId: r.subsidiaryId, locationId: r.locationId, _count: { _all: 0 }, _sum: { quantity: 0 } };
          g._count._all += 1;
          g._sum.quantity += Number(r.quantity);
          groups.set(key, g);
        }
        return [...groups.values()].map((g) => ({ ...g, _sum: { quantity: { toString: () => String(g._sum.quantity) } } }));
      }),
    },
    // PR2 (item 29): whether an upload was promoted — answered from the audit
    // rows the (mocked) audit service was asked to write.
    auditLog: {
      findFirst: vi.fn(async ({ where }: Row) => {
        const hit = audit.record.mock.calls.some((c) => {
          const entry = c[1] as Row;
          return entry.entity === where.entity && entry.entityId === where.entityId && entry.action === where.action
            && entry.diff?.bulk?.state?.after === where.diff.equals;
        });
        return hit ? { id: 'audit-promotion' } : null;
      }),
    },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      if (sql.includes('pg_try_advisory_xact_lock_shared')) return [{ held: true }];
      // The authority snapshot of the person in the organisation.
      if (sql.includes('WITH member')) {
        const person = db.profiles.find((p) => values.includes(p.id) && values.includes(p.organisationId) && p.disabledAt === null);
        return authorityRows(person?.role ?? null, db.subsidiaries.filter((s) => s.organisationId === person?.organisationId) as never, person?.subsidiaryAccess ?? []);
      }
      // Whether a central reporter enters the category, held for a standard user's step.
      if (/FROM (organisations|subsidiaries)/.test(sql) && sql.includes('FOR KEY SHARE')) return [];
      if (sql.includes('FROM user_subsidiary_access g') && sql.includes('FOR SHARE')) return [];
      if (sql.includes('FROM import_batches') && sql.includes('FOR UPDATE')) {
        const r = db.importBatches.find((x) => x.id === values[0] && x.organisationId === values[1]);
        return r ? [{ state: r.state, sheetName: r.sheetName, headerRow: r.headerRow, storagePath: r.storagePath }] : [];
      }
      if (sql.includes('tonyai.year:')) return [];
      if (sql.includes('FROM profiles') && sql.includes('FOR SHARE')) return [];
      if (sql.includes('FROM organisation_memberships') && sql.includes('FOR SHARE')) return [];
      // A saved choice's lock before its correction or deletion (bulk-mappings.service).
      if (sql.includes('FROM bulk_mappings') && sql.includes('FOR UPDATE')) return db.bulkMappings.some((m) => m.id === values[0]) ? [{ found: 1 }] : [];
      if (sql.startsWith(' SELECT dedupe_digest FROM bulk_rows') || sql.includes('SELECT dedupe_digest FROM bulk_rows')) {
        const [organisationId, category, digests] = values as [string, string, string[]];
        return db.bulkRows
          .filter((r) => r.organisationId === organisationId && r.category === category && ['staged', 'packaged'].includes(r.state) && digests.includes(r.dedupeDigest))
          .map((r) => ({ dedupe_digest: r.dedupeDigest }));
      }
      if (sql.includes('INSERT INTO bulk_rows')) return insertRows(values, true);
      // PR2: whether anything was formed from an upload (a legacy empty draft's retirement).
      if (sql.includes(') AS held')) return [{ held: db.bulkRows.some((r) => r.importBatchId === values[0]) }];
      throw new Error(`unexpected query: ${sql}`);
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (sqlOf(strings).includes('INSERT INTO bulk_rows')) return insertRows(values, false).length;
      if (sqlOf(strings).includes('pg_advisory_xact_lock')) return 1;
      throw new Error('unexpected statement');
    }),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(client)),
  };

  function insertRows(values: unknown[], keyed: boolean): Row[] {
    const [organisationId, importBatchId, category, uploadedBy, json] = values as [string, string, string, string, string];
    const back: Row[] = [];
    for (const r of JSON.parse(json) as Row[]) {
      const digest = keyed ? r.digest : null;
      if (digest && db.bulkRows.some((x) => x.organisationId === organisationId && x.category === category && ['staged', 'packaged'].includes(x.state) && x.dedupeDigest === digest)) continue;
      db.bulkRows.push({
        organisationId,
        importBatchId,
        category,
        uploadedBy,
        rowNumber: r.row_number,
        subsidiaryId: r.subsidiary_id,
        locationId: r.location_id,
        state: r.state,
        skipReason: r.skip_reason,
        quantity: r.quantity,
        fields: r.fields,
        dedupeDigest: digest,
      });
      back.push({ row_number: r.row_number });
    }
    return back;
  }

  return client;
}

// ── The organisation and its people ─────────────────────────────────────────

function freshDb(): Db {
  return {
    importBatches: [],
    activityRecords: [],
    bulkRows: [],
    bulkMappings: [],
    dedupeKeys: [],
    subsidiaries: [
      { id: A, organisationId: ORG, legalName: 'Alpha Enerji A.Ş.', tradingName: 'Alpha', nodeType: 'company', control: 'controlled', parentId: 'root' },
      { id: B, organisationId: ORG, legalName: 'Beta Lojistik A.Ş.', tradingName: 'Beta', nodeType: 'company', control: 'controlled', parentId: 'root' },
      { id: C, organisationId: ORG, legalName: 'Gamma Gıda A.Ş.', tradingName: 'Gamma', nodeType: 'company', control: 'controlled', parentId: 'root' },
      { id: X, organisationId: OTHER_ORG, legalName: 'Xeno A.Ş.', tradingName: 'Xeno', nodeType: 'company', control: 'controlled', parentId: 'root2' },
    ],
    locations: [],
    profiles: [
      { id: MASTERKEY, organisationId: ORG, role: 'masterkey', disabledAt: null, subsidiaryAccess: [] },
      { id: AUDITOR, organisationId: ORG, role: 'auditor', disabledAt: null, subsidiaryAccess: [] },
      { id: OUTSIDER, organisationId: OTHER_ORG, role: 'masterkey', disabledAt: null, subsidiaryAccess: [] },
      {
        id: REPORTER,
        organisationId: ORG,
        role: 'standard_user',
        disabledAt: null,
        subsidiaryAccess: [
          { subsidiaryId: A, kind: 'central_reporter', role: 'standard_user', categories: [MC] },
          { subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: [MC] },
        ],
      },
    ],
  };
}

const person = (id: string, role: UserRole, organisationId: string, rest: Partial<RequestUser>): RequestUser => ({
  id,
  email: `${id}@example.test`,
  fullName: 'Test',
  role,
  organisationId,
  accessibleSubsidiaryIds: [],
  ...rest,
});
const masterkey = person(MASTERKEY, 'masterkey', ORG, { accessibleSubsidiaryIds: [A, B, C], membership: { kind: 'organisation', subsidiaryId: null } });
const auditor = person(AUDITOR, 'auditor', ORG, { accessibleSubsidiaryIds: [A, B, C], membership: { kind: 'organisation', subsidiaryId: null } });
const outsider = person(OUTSIDER, 'masterkey', OTHER_ORG, { accessibleSubsidiaryIds: [X], membership: { kind: 'organisation', subsidiaryId: null } });
const reporter = person(REPORTER, 'standard_user', ORG, {
  accessibleSubsidiaryIds: [A, B],
  categoryGrants: { [A]: [MC], [B]: [MC] },
  membership: { kind: 'central_reporter' },
});
const standard = person(STANDARD, 'standard_user', ORG, {
  accessibleSubsidiaryIds: [A],
  categoryGrants: { [A]: [MC] },
  membership: { kind: 'company', subsidiaryId: A, authorityRootId: A },
});

// ── Files ───────────────────────────────────────────────────────────────────

const HEADER = 'Filo;Plaka;Tip;Miktar;Tarih';
function csv(lines: string[], header = HEADER): Express.Multer.File {
  const buffer = Buffer.from([header, ...lines].join('\r\n') + '\r\n', 'utf8');
  return { buffer, size: buffer.length, originalname: 'fuel-card.csv', mimetype: 'text/csv' } as Express.Multer.File;
}
const JAN = 'Alpha;34 ABC 101;Motorin;100,5;14.01.2025 08:41';
const FEB_A = 'Alpha;34 ABC 102;Motorin;60;14.02.2025 09:00';
const FEB_B = 'Beta;06 XY 42;Benzin;33,25;15.02.2025 10:00';
const MAR = 'Alpha;34 ABC 103;Motorin;71;14.03.2025 11:00';

/** A workbook of named sheets, each a table of rows (`.xlsx`, written by SheetJS). */
function workbook(sheets: [string, (string | number)[][]][]): Express.Multer.File {
  const book = XLSX.utils.book_new();
  for (const [name, table] of sheets) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(table), name);
  const buffer = XLSX.write(book, { bookType: 'xlsx', type: 'buffer' }) as Buffer;
  return { buffer, size: buffer.length, originalname: 'fuel-card.xlsx' } as Express.Multer.File;
}
const tableOf = (lines: string[]) => [HEADER, ...lines].map((line) => line.split(';'));

const COLUMNS = { entity: 1, plate: 2, fuel: 3, quantity: 4, period: 5 };
const choices = (extra: Partial<BulkChoicesDto> = {}): BulkChoicesDto => ({ columns: COLUMNS, ...extra }) as BulkChoicesDto;

// ── Wiring ──────────────────────────────────────────────────────────────────

let db: Db;
let prisma: Row;
let objects: Map<string, Buffer>;
let storage: { upload: ReturnType<typeof vi.fn>; download: ReturnType<typeof vi.fn>; createSignedUrl: ReturnType<typeof vi.fn> };
let intents: Record<string, ReturnType<typeof vi.fn>>;
let audit: { record: ReturnType<typeof vi.fn> };
let service: BulkUploadsService;
async function sendReviewed(user: RequestUser, id: string, body: BulkChoicesDto) {
  const { previewToken } = await service.preview(user, id, body);
  return service.send(user, id, { ...body, previewToken });
}
let mappings: BulkMappingsService;
let formation: { priceAllocation: ReturnType<typeof vi.fn>; formPackages: ReturnType<typeof vi.fn> };
let order: string[];

beforeEach(() => {
  db = freshDb();
  prisma = fakePrisma(db);
  objects = new Map();
  order = [];
  storage = {
    upload: vi.fn(async (_bucket: string, path: string, body: Buffer) => {
      order.push('upload');
      objects.set(path, Buffer.from(body));
    }),
    download: vi.fn(async (_bucket: string, path: string) => objects.get(path)!),
    createSignedUrl: vi.fn(async () => 'https://signed.example/x'),
  };
  intents = {
    beginUpload: vi.fn(async () => {
      order.push('begin');
      return 'intent-1';
    }),
    adoptUpload: vi.fn(async () => {
      order.push('adopt');
    }),
    abandonUnadoptedUpload: vi.fn(async (_id: string, ref: { path: string }) => {
      objects.delete(ref.path);
    }),
    abandonUpload: vi.fn(async (_id: string, ref: { path: string }) => {
      objects.delete(ref.path);
    }),
    enqueueDeletes: vi.fn(async () => undefined),
    runNow: vi.fn(async (refs: { path: string }[]) => {
      for (const ref of refs) objects.delete(ref.path);
    }),
  };
  audit = { record: vi.fn(async () => undefined) };
  // Formation is its own service (`package-formation.service.spec.ts`); here, only that the send starts it.
  formation = {
    priceAllocation: vi.fn().mockResolvedValue({ state: 'settled', companies: [] }),
    formPackages: vi.fn(async (_user: unknown, uploadId: string) => ({
      uploadId, packages: [], formed: 0, outsideAccess: { rows: 0, quantity: '0' }, refused: [], stagedRows: 0, unfinished: false,
    })),
  };
  service = new BulkUploadsService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    storage as unknown as StorageService,
    intents as unknown as StorageIntentsService,
    formation as unknown as BulkPackageFormationService,
  );
  mappings = new BulkMappingsService(prisma as unknown as PrismaService, audit as unknown as AuditService);
});

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const body = (e as { getResponse?: () => unknown }).getResponse?.() as { code?: string } | undefined;
    return { status: (e as { getStatus?: () => number }).getStatus?.(), code: body?.code };
  }
  throw new Error('expected a refusal');
};

// ── 9.2 The draft ───────────────────────────────────────────────────────────

describe('the draft upload (9.2)', () => {
  it('stores the file and its draft row together, through an intent adopted first in the row\'s transaction', async () => {
    const draft = await service.create(masterkey, csv([JAN, FEB_A]), { category: MC });
    expect(order).toEqual(['begin', 'upload', 'adopt']);
    // PR2 (item 29): an intake until its values give a positive count.
    expect(draft).toMatchObject({ state: 'intake', fileType: 'csv', mine: true, existingDraft: false });
    expect(draft.file).toMatchObject({ headerRow: 1, dataRows: 2, sheets: [{ index: 0 }] });
    expect(draft.file!.columns.map((c) => c.header)).toEqual(['Filo', 'Plaka', 'Tip', 'Miktar', 'Tarih']);
    expect(db.importBatches).toHaveLength(1);
    expect(db.importBatches[0]).toMatchObject({ source: 'bulk', state: 'intake', category: MC, sheetName: 'fuel-card', headerRow: 1 });
    expect(objects.size).toBe(1);
    expect(db.bulkRows).toHaveLength(0);
    // Its audit row names no file name and no cell.
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain('fuel-card');
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain('34 ABC');
  });

  it('a file Storage refuses for its size is payload_too_large (413): no upload, the intent abandoned, one error naming the bucket (phase3-follow-ups-group-a, item 18)', async () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      storage.upload.mockRejectedValueOnce(new StorageObjectTooLargeError('import-sources'));
      const refusal = await service.create(masterkey, csv([JAN]), { category: MC }).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(PayloadTooLargeException);
      expect((refusal as PayloadTooLargeException).getStatus()).toBe(413);
      expect(intents.abandonUnadoptedUpload).toHaveBeenCalledTimes(1);
      expect(db.importBatches).toHaveLength(0);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toContain('import-sources');
      expect(String(logged.mock.calls[0][0])).not.toContain('fuel-card');
    } finally { logged.mockRestore(); }
  });

  it('is whole or nothing: a failed upload leaves no row, a failed row leaves no object', async () => {
    storage.upload.mockRejectedValueOnce(new Error('storage down'));
    await expect(service.create(masterkey, csv([JAN]), { category: MC })).rejects.toThrow('storage down');
    expect(intents.abandonUnadoptedUpload).toHaveBeenCalledTimes(1);
    expect(db.importBatches).toHaveLength(0);

    prisma.importBatch.create.mockRejectedValueOnce(new Error('db down'));
    await expect(service.create(masterkey, csv([JAN]), { category: MC })).rejects.toThrow('db down');
    expect(intents.abandonUpload).toHaveBeenCalledTimes(1);
    expect(db.importBatches).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it('stores a workbook whose first sheet holds no data on the first sheet that does, in order (owner review P2)', async () => {
    const file = workbook([
      ['Cover', [['Fuel card report 2025']]],
      ['Blank', []],
      ['Data', tableOf([JAN, FEB_A])],
      ['Later', tableOf([MAR])],
    ]);
    const draft = await service.create(masterkey, file, { category: MC });
    expect(draft.file).toMatchObject({ sheet: { name: 'Data', index: 2 }, headerRow: 1, dataRows: 2 });
    // Every tab is offered, so the screen's sheet picker can move to another.
    expect(draft.file!.sheets.map((s) => s.name)).toEqual(['Cover', 'Blank', 'Data', 'Later']);
    expect(db.importBatches[0]).toMatchObject({ state: 'intake', sheetName: 'Data', totalRows: 2 });
    // Every later step re-reads the stored sheet.
    expect((await service.get(masterkey, draft.id)).file).toMatchObject({ sheet: { name: 'Data' }, dataRows: 2 });
    // The sheet picker still moves the draft to a sheet with data, and refuses one without.
    expect(await codeOf(service.update(masterkey, draft.id, { sheetIndex: 0 }))).toEqual({ status: 400, code: 'bulk_no_rows' });
    await expect(service.update(masterkey, draft.id, { sheetIndex: 3 })).resolves.toMatchObject({ file: { sheet: { name: 'Later' }, dataRows: 1 } });
  });

  it('refuses a workbook in which no sheet holds data, and a sheet named that holds none, storing nothing', async () => {
    const empty = workbook([['Cover', [['Fuel card report 2025']]], ['Blank', []]]);
    expect(await codeOf(service.create(masterkey, empty, { category: MC }))).toEqual({ status: 400, code: 'bulk_no_rows' });
    // A sheet the caller names is read as named: no other is taken for it.
    const named = workbook([['Cover', [['Fuel card report 2025']]], ['Data', tableOf([JAN])]]);
    expect(await codeOf(service.create(masterkey, named, { category: MC, sheetIndex: '0' }))).toEqual({ status: 400, code: 'bulk_no_rows' });
    expect(intents.beginUpload).not.toHaveBeenCalled();
    expect(db.importBatches).toHaveLength(0);
  });

  it('refuses an unreadable file whole and stores nothing', async () => {
    const buffer = Buffer.from('not a workbook');
    const file = { buffer, size: buffer.length, originalname: 'x.xlsx' } as Express.Multer.File;
    expect(await codeOf(service.create(masterkey, file, { category: MC }))).toMatchObject({ status: 400 });
    expect(intents.beginUpload).not.toHaveBeenCalled();
    expect(db.importBatches).toHaveLength(0);
  });

  it('opens Mobile Combustion only, and refuses a role that enters nothing', async () => {
    expect(await codeOf(service.create(masterkey, csv([JAN]), { category: 'Electricity' }))).toEqual({ status: 400, code: 'bulk_category_closed' });
    await expect(service.create(auditor, csv([JAN]), { category: MC })).rejects.toBeInstanceOf(ForbiddenException);
    const noMc = { ...reporter, categoryGrants: { [A]: ['Electricity' as const], [B]: ['Electricity' as const] } };
    expect(await codeOf(service.create(noMc, csv([JAN]), { category: MC }))).toEqual({ status: 403, code: 'category_not_granted' });
    expect(intents.beginUpload).not.toHaveBeenCalled();
  });

  it('answers the same file uploaded again by its uploader with the draft it already holds', async () => {
    const first = await service.create(masterkey, csv([JAN]), { category: MC });
    const again = await service.create(masterkey, csv([JAN]), { category: MC });
    expect(again).toMatchObject({ id: first.id, existingDraft: true });
    expect(db.importBatches).toHaveLength(1);
    expect(storage.upload).toHaveBeenCalledTimes(1);
  });

  it('discards a draft — its uploader only — removing the file and keeping the row as discarded', async () => {
    const draft = await service.create(reporter, csv([JAN]), { category: MC });
    await expect(service.discard(masterkey, draft.id)).rejects.toBeInstanceOf(ForbiddenException);
    const discarded = await service.discard(reporter, draft.id);
    expect(discarded.state).toBe('discarded');
    expect(db.importBatches[0]).toMatchObject({ state: 'discarded', storagePath: null });
    expect(intents.enqueueDeletes).toHaveBeenCalledTimes(1);
    expect(intents.runNow).toHaveBeenCalledTimes(1);
    expect(objects.size).toBe(0);
    expect(audit.record).toHaveBeenLastCalledWith(reporter, expect.objectContaining({ action: 'delete', entity: 'import_batch', entityId: draft.id }), prisma);
    expect(await codeOf(service.discard(reporter, draft.id))).toEqual({ status: 409, code: 'bulk_upload_not_draft' });
  });

  it('answers another organisation\'s upload, and another person\'s draft, as unknown', async () => {
    const draft = await service.create(reporter, csv([JAN]), { category: MC });
    for (const caller of [outsider, standard]) {
      expect(await codeOf(service.get(caller, draft.id))).toEqual({ status: 404, code: 'bulk_upload_not_found' });
      expect(await codeOf(service.columns(caller, draft.id))).toEqual({ status: 404, code: 'bulk_upload_not_found' });
      expect(await codeOf(service.fileUrl(caller, draft.id))).toEqual({ status: 404, code: 'bulk_upload_not_found' });
    }
    // A masterkey reads it (and its original), but works on no one else's draft.
    await expect(service.get(masterkey, draft.id)).resolves.toMatchObject({ id: draft.id, mine: false, file: null });
    await expect(service.fileUrl(masterkey, draft.id)).resolves.toMatchObject({ expiresIn: 60 });
    await expect(service.preview(masterkey, draft.id, choices())).rejects.toBeInstanceOf(ForbiddenException);
  });
});

// ── The upload's membership (security review 11.3, F2) ──────────────────────

describe("the upload's membership (security review 11.3, F2)", () => {
  // The reporter's own company role in A: the same person, another membership.
  const reporterInA = person(REPORTER, 'standard_user', ORG, {
    accessibleSubsidiaryIds: [A],
    categoryGrants: { [A]: [MC] },
    membership: { kind: 'company', subsidiaryId: A, authorityRootId: A },
  });
  // Each write reads the person again: the rows both memberships rest on.
  const IN_A = { subsidiaryId: A, kind: 'assigned', role: 'standard_user', categories: [MC] };
  beforeEach(() => {
    db.profiles.find((p) => p.id === REPORTER)!.subsidiaryAccess.push(IN_A);
    db.profiles.push({ id: STANDARD, organisationId: ORG, role: 'standard_user', disabledAt: null, subsidiaryAccess: [IN_A] });
  });

  it('keeps the membership a draft was made under: a company role\'s company, the central reporter, none for a masterkey', async () => {
    await service.create(reporter, csv([JAN]), { category: MC });
    await service.create(standard, csv([FEB_A]), { category: MC });
    await service.create(masterkey, csv([MAR]), { category: MC });
    expect(db.importBatches.map((u) => [u.uploadedBy, u.membershipKey])).toEqual([
      [REPORTER, 'central_reporter'],
      [STANDARD, A],
      [MASTERKEY, null],
    ]);
  });

  it('refuses every draft step and the send under another membership of the uploader, storing nothing', async () => {
    const draft = await service.create(reporter, csv([JAN, FEB_A]), { category: MC });
    for (const step of [
      () => service.columns(reporterInA, draft.id),
      () => service.values(reporterInA, draft.id, choices()),
      () => service.preview(reporterInA, draft.id, choices()),
      () => service.update(reporterInA, draft.id, { headerRow: 1 }),
      () => service.send(reporterInA, draft.id, choices()),
    ]) {
      expect(await codeOf(step())).toEqual({ status: 409, code: 'bulk_upload_other_membership' });
    }
    expect(db.bulkRows).toHaveLength(0);
    expect(db.importBatches[0]).toMatchObject({ state: 'intake' });
    expect(formation.formPackages).not.toHaveBeenCalled();
    // Read and given up under any membership of its uploader.
    await expect(service.get(reporterInA, draft.id)).resolves.toMatchObject({ id: draft.id, mine: true });
    await expect(service.discard(reporterInA, draft.id)).resolves.toMatchObject({ state: 'discarded' });
  });

  it('answers the same file under another membership with a draft of its own', async () => {
    const first = await service.create(reporter, csv([JAN]), { category: MC });
    const other = await service.create(reporterInA, csv([JAN]), { category: MC });
    expect(other.id).not.toBe(first.id);
    expect(other.existingDraft).toBe(false);
    expect(db.importBatches.map((u) => u.membershipKey)).toEqual(['central_reporter', A]);
  });

  it('lets a draft stored before the membership was kept go on under any membership of its uploader', async () => {
    const draft = await service.create(reporter, csv([JAN]), { category: MC });
    db.importBatches[0]!.membershipKey = null;
    await expect(service.preview(reporterInA, draft.id, choices())).resolves.toMatchObject({ uploadId: draft.id });
  });
});

// ── Another company of the same authority root (LP4-10, change 01) ───────────

describe('a draft resumed under another company of its authority root', () => {
  const SUPER = '00000000-0000-4000-8000-00000000005a';
  const S = '00000000-0000-4000-8000-00000000005b';
  const at = (subsidiaryId: string, accessibleSubsidiaryIds: string[]) =>
    person(SUPER, 'super_admin', ORG, { accessibleSubsidiaryIds, membership: { kind: 'company', subsidiaryId, authorityRootId: A } });
  // Assigned to A; B and C are below it, S is its sibling.
  const inA = at(A, [A, B, C]);
  const inB = at(B, [B]);
  const ROW_B = 'Beta;34 ABC 201;Motorin;10;14.01.2025';
  const ROW_C = 'Gamma;34 ABC 202;Motorin;20;14.01.2025';
  const ROW_S = 'Sigma;34 ABC 203;Motorin;30;14.01.2025';
  const refusal = { status: 409, code: 'bulk_upload_outside_selected_company' };

  beforeEach(() => {
    db.profiles.push({ id: SUPER, organisationId: ORG, role: 'super_admin', disabledAt: null, subsidiaryAccess: [{ subsidiaryId: A, kind: 'assigned', role: 'super_admin', categories: [] }] });
    for (const id of [B, C]) db.subsidiaries.find((s) => s.id === id)!.parentId = A;
    db.subsidiaries.push({ id: S, organisationId: ORG, legalName: 'Sigma A.Ş.', tradingName: 'Sigma', nodeType: 'company', control: 'controlled', parentId: 'root' });
  });

  it("belongs to the root: B's rows started with A selected are the same draft, previewed and sent, with B selected", async () => {
    const draft = await service.create(inA, csv([ROW_B]), { category: MC });
    expect(db.importBatches[0]!.membershipKey).toBe(A);
    expect(await service.create(inB, csv([ROW_B]), { category: MC })).toMatchObject({ id: draft.id, existingDraft: true });
    await service.values(inB, draft.id, choices());
    expect(await sendReviewed(inB, draft.id, choices())).toMatchObject({ state: 'sent', rowsStaged: 1, rowsSkipped: 0 });
  });

  it('rows of a sibling below the same root: every step refused with nothing stored or retired, then sent whole with A selected', async () => {
    const draft = await service.create(inA, csv([ROW_B, ROW_C]), { category: MC });
    await service.values(inA, draft.id, choices());
    const { previewToken } = await service.preview(inA, draft.id, choices());
    const before = structuredClone(db.importBatches);
    const audits = audit.record.mock.calls.length;
    for (const step of [
      () => service.values(inB, draft.id, choices()),
      () => service.preview(inB, draft.id, choices()),
      () => service.send(inB, draft.id, { ...choices(), previewToken } as never),
    ]) expect(await codeOf(step())).toEqual(refusal);
    expect(db.importBatches).toEqual(before);
    expect([db.bulkRows.length, audit.record.mock.calls.length]).toEqual([0, audits]);
    expect(await service.send(inA, draft.id, { ...choices(), previewToken } as never)).toMatchObject({ rowsStaged: 2, rowsSkipped: 0 });
  });

  it("a draft holding only the sibling's rows is never retired as an empty one", async () => {
    const draft = await service.create(inA, csv([ROW_C]), { category: MC });
    // Stored before intakes existed: a final zero would discard it with its file.
    db.importBatches[0]!.state = 'draft';
    expect(await codeOf(service.values(inB, draft.id, choices()))).toEqual(refusal);
    expect(db.importBatches[0]).toMatchObject({ state: 'draft', storagePath: expect.any(String) });
    expect(objects.size).toBe(1);
  });

  it('a name two companies outside the selection share, and a saved answer naming one, are refused too', async () => {
    db.subsidiaries.find((s) => s.id === C)!.tradingName = 'Ortak';
    db.locations.push({ id: '00000000-0000-4000-8000-00000000005c', name: 'Ortak', subsidiaryId: C });
    const shared = await service.create(inA, csv(['Ortak;34 ABC 204;Motorin;5;14.01.2025', ROW_B]), { category: MC });
    expect(await codeOf(service.preview(inB, shared.id, choices()))).toEqual(refusal);
    db.bulkMappings.push({ id: 'map-c', organisationId: ORG, category: MC, kind: 'entity', fieldKey: null, foldedKey: foldCompanyName('Eski Ad'), value: null, subsidiaryId: C, locationId: null });
    const saved = await service.create(inA, csv(['Eski Ad;34 ABC 205;Motorin;5;14.01.2025', ROW_B]), { category: MC });
    expect(await codeOf(service.preview(inB, saved.id, choices()))).toEqual(refusal);
  });

  it.each([
    ['another company', B],
    ['out of scope', null],
  ])('a name saved as %s that is now exactly a sibling company is that company\'s at the root: refused, B\'s own row beside it', async (_label, savedFor) => {
    const draft = await service.create(inA, csv([ROW_B, 'Delta;34 ABC 206;Motorin;8;14.01.2025']), { category: MC });
    db.bulkMappings.push({
      id: 'map-d', organisationId: ORG, category: MC, kind: 'entity', fieldKey: null, foldedKey: foldCompanyName('Delta'),
      value: savedFor ? null : BULK_OUT_OF_SCOPE, subsidiaryId: savedFor, locationId: null,
    });
    // While no company is called Delta the saved answer stands.
    const { previewToken } = await service.preview(inB, draft.id, choices());
    db.subsidiaries.find((s) => s.id === C)!.tradingName = 'Delta';
    const before = structuredClone(db.importBatches);
    for (const step of [
      () => service.values(inB, draft.id, choices()),
      () => service.preview(inB, draft.id, choices()),
      () => service.send(inB, draft.id, { ...choices(), previewToken } as never),
    ]) expect(await codeOf(step())).toEqual(refusal);
    expect(db.importBatches).toEqual(before);
    expect(db.bulkRows).toHaveLength(0);
    // Under the root the name is Gamma's own.
    expect(await sendReviewed(inA, draft.id, choices())).toMatchObject({ rowsStaged: 2 });
    expect(db.bulkRows.map((r) => r.subsidiaryId).sort()).toEqual([B, C].sort());
  });

  it('a name saved for a sibling retired since is refused here, and skipped only at the root', async () => {
    const draft = await service.create(inA, csv([ROW_B, 'Eski Ad;34 ABC 208;Motorin;5;14.01.2025']), { category: MC });
    db.bulkMappings.push({ id: 'map-r', organisationId: ORG, category: MC, kind: 'entity', fieldKey: null, foldedKey: foldCompanyName('Eski Ad'), value: null, subsidiaryId: C, locationId: null });
    db.subsidiaries.find((s) => s.id === C)!.retiredAt = new Date();
    for (const step of [() => service.values(inB, draft.id, choices()), () => service.preview(inB, draft.id, choices())]) expect(await codeOf(step())).toEqual(refusal);
    expect(await sendReviewed(inA, draft.id, choices())).toMatchObject({ rowsStaged: 1, rowsSkipped: 1 });
  });

  describe('the access changes while a step waits for the upload\'s row', () => {
    /** Runs `meanwhile` once, as the step takes the upload's row. */
    function whileWaiting(meanwhile: () => void) {
      const real = prisma.$queryRaw.getMockImplementation()!;
      let done = false;
      prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = sqlOf(strings);
        if (!done && sql.includes('FROM import_batches') && sql.includes('FOR UPDATE')) { done = true; meanwhile(); }
        return real(strings, ...values);
      });
    }
    const withdraw = () => { db.profiles.find((p) => p.id === SUPER)!.subsidiaryAccess = []; };
    const D = '00000000-0000-4000-8000-00000000005d';
    const ROW_D = 'Dokuz;34 ABC 207;Motorin;8;14.01.2025';
    beforeEach(() => {
      db.subsidiaries.push({ id: D, organisationId: ORG, legalName: 'Dokuz A.Ş.', tradingName: 'Dokuz', nodeType: 'company', control: 'controlled', parentId: B });
    });
    const inBD = at(B, [B, D]);
    const moveD = () => { db.subsidiaries.find((s) => s.id === D)!.parentId = C; };

    it.each([
      ['values', (id: string) => service.values(inBD, id, choices())],
      ['preview', (id: string) => service.preview(inBD, id, choices())],
    ] as const)('%s promotes no intake', async (_step, run) => {
      for (const [meanwhile, told] of [[moveD, refusal], [withdraw, { status: 403 }]] as const) {
        const draft = await service.create(inBD, csv([ROW_D, `${ROW_D}${meanwhile === moveD ? '' : ' '}`]), { category: MC });
        const audits = audit.record.mock.calls.length;
        whileWaiting(meanwhile);
        expect(await codeOf(run(draft.id))).toMatchObject(told);
        expect(db.importBatches.find((b) => b.id === draft.id)).toMatchObject({ state: 'intake' });
        expect(audit.record.mock.calls.length).toBe(audits);
        db.subsidiaries.find((s) => s.id === D)!.parentId = B;
      }
    });

    it('a final zero counted before an assignment change retires no draft, and one no longer true asks for the preview again', async () => {
      const draft = await service.create(inBD, csv([ROW_S]), { category: MC });
      db.importBatches[0]!.state = 'draft';
      whileWaiting(() => { db.subsidiaries.find((s) => s.id === S)!.parentId = B; });
      expect(await codeOf(service.values(inBD, draft.id, choices()))).toEqual({ status: 409, code: 'bulk_preview_required' });
      db.subsidiaries.find((s) => s.id === S)!.parentId = 'root';
      whileWaiting(withdraw);
      expect(await codeOf(service.values(inBD, draft.id, choices()))).toMatchObject({ status: 403 });
      expect(db.importBatches[0]).toMatchObject({ state: 'draft', storagePath: expect.any(String) });
      expect(objects.size).toBe(1);
    });

    it('nothing is created, changed or discarded by an uploader whose assignment is gone', async () => {
      const draft = await service.create(inBD, csv([ROW_D]), { category: MC });
      const before = structuredClone(db.importBatches);
      withdraw();
      expect(await codeOf(service.create(inBD, csv([ROW_B]), { category: MC }))).toMatchObject({ status: 403 });
      expect(await codeOf(service.update(inBD, draft.id, { headerRow: 1 }))).toMatchObject({ status: 403 });
      expect(await codeOf(service.discard(inBD, draft.id))).toMatchObject({ status: 403 });
      expect(db.importBatches).toEqual(before);
      expect(objects.size).toBe(1);
    });
  });

  it('a company outside the root as well is skipped as before, under either company', async () => {
    const draft = await service.create(inA, csv([ROW_B, ROW_S]), { category: MC });
    for (const caller of [inA, inB]) {
      expect(await service.preview(caller, draft.id, choices())).toMatchObject({ rowsToSend: 1, skipped: [{ reason: 'outside_access' }] });
    }
  });

  it('another assignment is another membership; a selection withdrawn or under a changed root before the send stores nothing', async () => {
    const draft = await service.create(inA, csv([ROW_B]), { category: MC });
    const explicitB = person(SUPER, 'super_admin', ORG, { accessibleSubsidiaryIds: [B], membership: { kind: 'company', subsidiaryId: B, authorityRootId: B } });
    expect(await codeOf(service.preview(explicitB, draft.id, choices()))).toEqual({ status: 409, code: 'bulk_upload_other_membership' });
    const { previewToken } = await service.preview(inB, draft.id, choices());
    const send = () => codeOf(service.send(inB, draft.id, { ...choices(), previewToken } as never));
    const profile = db.profiles.find((p) => p.id === SUPER)!;
    // Assigned to B itself meanwhile: B now answers under another root.
    profile.subsidiaryAccess = [...profile.subsidiaryAccess, { subsidiaryId: B, kind: 'assigned', role: 'super_admin', categories: [] }];
    expect(await send()).toMatchObject({ status: 403 });
    // Moved out of A.
    profile.subsidiaryAccess = [{ subsidiaryId: A, kind: 'assigned', role: 'super_admin', categories: [] }];
    db.subsidiaries.find((s) => s.id === B)!.parentId = 'root';
    expect(await send()).toMatchObject({ status: 403 });
    // The assignment withdrawn.
    profile.subsidiaryAccess = [];
    expect(await send()).toMatchObject({ status: 403 });
    expect(db.bulkRows).toHaveLength(0);
  });
});

// ── 9.3 Columns and values ──────────────────────────────────────────────────

describe('columns and values (9.3)', () => {
  it('suggests columns by exact known header, and the saved set of the same header sequence', async () => {
    const draft = await service.create(masterkey, csv([JAN]), { category: MC });
    const cols = await service.columns(masterkey, draft.id);
    const byKey = Object.fromEntries(cols.fields.map((f) => [f.key, [f.column, f.source]]));
    expect(byKey).toMatchObject({
      entity: [1, 'known_header'],
      plate: [2, 'known_header'],
      fuel: [3, 'known_header'],
      quantity: [4, 'known_header'],
      period: [5, 'known_header'],
      recordNo: [null, null],
      usage: [null, null],
    });
    expect(cols.savedColumnSet).toBe(false);
  });

  it('lists the values with their marks and an entity outside the authority skipped', async () => {
    const draft = await service.create(reporter, csv([JAN, 'Gamma Gıda A.Ş.;34 ABC 104;Motorin;5;16.01.2025', 'Delta;01000001;V-Power;9;17.01.2025']), { category: MC });
    const values = await service.values(reporter, draft.id, { columns: COLUMNS } as never);
    expect(values.entities.map((e) => e.key).sort()).toEqual([A, B].sort());
    const marks = Object.fromEntries(values.entityValues.map((v) => [v.name, v.mark]));
    expect(marks).toEqual({ Alpha: 'recognised', 'Gamma Gıda A.Ş.': 'outside_access', Delta: 'unknown' });
    expect(values.entityValues.find((v) => v.name === 'Gamma Gıda A.Ş.')).toMatchObject({ target: null, suggestions: [] });
    expect(values.fuelValues.map((v) => [v.name, v.mark, v.answer])).toEqual([
      ['Motorin', 'recognised', 'diesel'],
      ['V-Power', 'unknown', null],
    ]);
    expect(values.usageValues.find((v) => v.key === '01000001')).toMatchObject({ roadPlate: false, mark: 'unknown' });
  });

  it('refuses a column the file does not have, or one column for two fields', async () => {
    const draft = await service.create(masterkey, csv([JAN]), { category: MC });
    expect(await codeOf(service.values(masterkey, draft.id, { columns: { ...COLUMNS, recordNo: 9 } } as never))).toEqual({ status: 400, code: 'bulk_columns_invalid' });
    expect(await codeOf(service.values(masterkey, draft.id, { columns: { ...COLUMNS, recordNo: 1 } } as never))).toEqual({ status: 400, code: 'bulk_columns_invalid' });
  });
});

// ── 9.4 Preview and send ────────────────────────────────────────────────────

describe('preview and send (9.4)', () => {
  it('previews without writing anything', async () => {
    const draft = await service.create(masterkey, csv([JAN, FEB_A, FEB_B, 'Delta;34 ABC 105;Motorin;7;18.01.2025']), { category: MC });
    const writes = [
      prisma.$executeRaw,
      prisma.importBatch.create,
      prisma.importBatch.update,
      prisma.importBatch.updateMany,
      prisma.bulkMapping.createManyAndReturn,
      prisma.fuelDedupeKey.createMany,
      storage.upload,
      intents.beginUpload,
      audit.record,
    ];
    // PR2: the values step with a positive count makes the intake the draft;
    // the preview after it stores nothing.
    await service.values(masterkey, draft.id, choices({ answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } as never }));
    for (const spy of writes) spy.mockClear();
    const preview = await service.preview(masterkey, draft.id, choices({ answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } as never }));
    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
    expect(prisma.$queryRaw.mock.calls.every(([s]: [TemplateStringsArray]) => !sqlOf(s).includes('INSERT'))).toBe(true);
    expect(db.bulkRows).toHaveLength(0);
    expect(preview).toMatchObject({
      rowsRead: 4,
      rowsToSend: 3,
      rowsSkipped: 1,
      fileTotal: '200.75',
      totalToSend: '193.75',
      byReason: { out_of_scope: { rows: 1, quantity: '7' } },
      skipped: [{ row: 5, reason: 'out_of_scope', field: null }],
      numberFormat: { format: 'tr', basis: 'values' },
    });
    expect(preview.packages.map((p) => [p.subsidiaryId, p.rows, p.quantity]).sort()).toEqual([
      [A, 2, '160.5'],
      [B, 1, '33.25'],
    ]);
  });

  it('sends in one transaction: staged rows with keyed digests, the upload sent, the choices saved, one audit row without a plate', async () => {
    // No header row is named: the header is found by the category's known names.
    const draft = await service.create(masterkey, csv([JAN, 'Delta;01000001;V-Power;9;17.01.2025']), { category: MC });
    const sent = await sendReviewed(
      masterkey,
      draft.id,
      choices({
        answers: {
          entities: [{ key: foldCompanyName('Delta'), answer: 'entity', entityKey: B }],
          fuels: [{ key: 'vpower', answer: 'diesel' }],
          usages: [{ key: '01000001', usage: 'off_road' }],
        },
      } as never),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(4); // the intake's, its promotion at the preview, the preview's confirmation, then the send's
    expect(sent).toMatchObject({ state: 'sent', rowsRead: 2, rowsStaged: 2, rowsSkipped: 0, savedChoices: { columnSet: true, entities: 1, values: 1, usages: 1 } });
    expect(sent.groups.map((g) => g.subsidiaryId).sort()).toEqual([A, B].sort());
    expect(db.importBatches[0]!.state).toBe('sent');
    expect(db.bulkRows.every((r) => r.state === 'staged' && /^[0-9a-f]{64}$/.test(r.dedupeDigest))).toBe(true);
    expect(db.bulkRows.map((r) => r.fields.plate).sort()).toEqual(['01000001', '34ABC101']);
    const sendAudit = audit.record.mock.calls.find(([, e]) => e.action === 'bulk_import')!;
    expect(JSON.stringify(sendAudit)).not.toMatch(/34ABC101|01000001|Delta|Alpha/);
    expect(db.bulkMappings.map((m) => m.kind).sort()).toEqual(['column_set', 'entity', 'usage', 'value']);
    // Packages are formed right after the rows' transaction, by the sender.
    expect(formation.formPackages).toHaveBeenCalledWith(masterkey, draft.id);
    expect(sent.formation).toMatchObject({ uploadId: draft.id });
  });

  it('answers a send whose package formation stopped as sent, with no formation: the rows stay staged for the resume route', async () => {
    formation.formPackages.mockRejectedValueOnce(new Error('connection dropped'));
    const draft = await service.create(masterkey, csv([JAN]), { category: MC });
    const sent = await sendReviewed(masterkey, draft.id, choices());
    expect(sent).toMatchObject({ state: 'sent', formation: null });
    expect(db.importBatches[0]!.state).toBe('sent');
    expect(db.bulkRows.length).toBeGreaterThan(0);
    expect(db.bulkRows.every((r) => r.state === 'staged')).toBe(true);
  });

  it('notes, without refusing, a yearly row beside live monthly records of the same company, fuel and year', async () => {
    db.activityRecords.push(
      { subsidiaryId: A, category: MC, reportingYear: 2025, reportingPeriod: 'monthly', activityType: 'on_road_diesel', status: 'approved' },
      // Another year, a voided record and another fuel are not met.
      { subsidiaryId: A, category: MC, reportingYear: 2024, reportingPeriod: 'monthly', activityType: 'on_road_diesel', status: 'approved' },
      { subsidiaryId: A, category: MC, reportingYear: 2025, reportingPeriod: 'monthly', activityType: 'on_road_petrol', status: 'approved' },
    );
    const draft = await service.create(masterkey, csv(['Alpha;34 ABC 101;Motorin;1200;']), { category: MC });
    const preview = await service.preview(masterkey, draft.id, choices({ columns: { entity: 1, plate: 2, fuel: 3, quantity: 4 }, fileValues: { period: { kind: 'annual', year: 2025 } } } as Partial<BulkChoicesDto>));
    expect(preview.rowsToSend).toBe(1);
    expect(preview.periodOverlaps).toEqual([{ subsidiaryId: A, fuel: 'diesel', usage: 'on_road', year: 2025, uploaded: 'annual', foundIn: 'records' }]);
    const sent = await sendReviewed(masterkey, draft.id, choices({ columns: { entity: 1, plate: 2, fuel: 3, quantity: 4 }, fileValues: { period: { kind: 'annual', year: 2025 } } } as Partial<BulkChoicesDto>));
    expect(sent.rowsStaged).toBe(1);
  });

  it('notes no overlap for monthly rows beside monthly records, nor a voided yearly record', async () => {
    db.activityRecords.push(
      { subsidiaryId: A, category: MC, reportingYear: 2025, reportingPeriod: 'monthly', activityType: 'on_road_diesel', status: 'approved' },
      { subsidiaryId: A, category: MC, reportingYear: 2025, reportingPeriod: 'annual', activityType: 'on_road_diesel', status: 'voided' },
    );
    const draft = await service.create(masterkey, csv([JAN, MAR]), { category: MC });
    const preview = await service.preview(masterkey, draft.id, choices());
    expect(preview.periodOverlaps).toEqual([]);
  });

  it('refuses exchanged row destinations even when both package totals stay equal', async () => {
    const draft = await service.create(masterkey, csv([
      'North;34 ABC 101;Motorin;10;14.01.2025', 'South;34 ABC 102;Motorin;10;14.01.2025',
    ]), { category: MC });
    const assign = (north: string, south: string) => choices({ answers: { entities: [
      { key: foldCompanyName('North'), answer: 'entity', entityKey: north },
      { key: foldCompanyName('South'), answer: 'entity', entityKey: south },
    ] } } as Partial<BulkChoicesDto>);
    const first = await service.preview(masterkey, draft.id, assign(A, B));
    const swapped = await service.preview(masterkey, draft.id, assign(B, A));
    expect(first.packages).toHaveLength(2);
    expect(swapped.packages).toEqual(expect.arrayContaining(first.packages));
    expect(await codeOf(service.send(masterkey, draft.id, { ...assign(B, A), previewToken: first.previewToken })))
      .toEqual({ status: 409, code: 'bulk_preview_required' });
    expect(db.bulkRows).toHaveLength(0);
  });

  it('refuses a send while a value is unanswered', async () => {
    const draft = await service.create(masterkey, csv(['Delta;34 ABC 105;Motorin;7;18.01.2025']), { category: MC });
    // PR2 (item 29): the preview before it is refused — no final count yet.
    expect(await codeOf(sendReviewed(masterkey, draft.id, choices()))).toEqual({ status: 409, code: 'bulk_upload_not_eligible' });
    expect(db.importBatches[0]!.state).toBe('intake');
    expect(db.bulkRows).toHaveLength(0);
  });

  it('adds only the new rows of an overlapping file, listing the others as repeats', async () => {
    const first = await service.create(masterkey, csv([JAN, FEB_A]), { category: MC });
    await sendReviewed(masterkey, first.id, choices());
    const second = await service.create(masterkey, csv([FEB_A, MAR]), { category: MC });
    const preview = await service.preview(masterkey, second.id, choices());
    expect(preview).toMatchObject({ rowsToSend: 1, byReason: { repeat: { rows: 1 } } });
    const sent = await sendReviewed(masterkey, second.id, choices());
    expect(sent).toMatchObject({ rowsStaged: 1, rowsSkipped: 1, byReason: { repeat: { rows: 1, quantity: '60' } } });
    expect(db.bulkRows.filter((r) => r.state === 'staged')).toHaveLength(3);
  });

  it('refuses a reviewed send when one of its two rows has since become a stored repeat', async () => {
    db.dedupeKeys.push({ organisationId: ORG, secret: Buffer.alloc(32) });
    const draft = await service.create(masterkey, csv([JAN, FEB_A]), { category: MC });
    const preview = await service.preview(masterkey, draft.id, choices());
    expect(preview).toMatchObject({ rowsToSend: 2, rowsSkipped: 0 });
    const query = prisma.$queryRaw.getMockImplementation()!;
    prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray, ...args: unknown[]) => {
      if (sqlOf(sql).includes('SELECT dedupe_digest FROM bulk_rows')) {
        const digests = args[2] as string[];
        expect(digests).toHaveLength(2);
        return [{ dedupe_digest: digests[0] }];
      }
      return query(sql, ...args);
    });
    // The preview promoted the intake (an update); the send must write nothing.
    audit.record.mockClear();
    prisma.importBatch.update.mockClear();
    expect(await codeOf(service.send(masterkey, draft.id, { ...choices(), previewToken: preview.previewToken })))
      .toEqual({ status: 409, code: 'bulk_preview_required' });
    expect(prisma.importBatch.update).not.toHaveBeenCalled();
    expect(db.bulkRows).toHaveLength(0);
    expect(db.bulkMappings).toHaveLength(0);
    expect(audit.record).not.toHaveBeenCalled();
    expect(formation.formPackages).not.toHaveBeenCalled();
  });

  it.each([{ sheetName: 'Another sheet' }, { headerRow: 2 }])(
    'refuses a reviewed send when the locked draft has changed: %o', async change => {
      const draft = await service.create(masterkey, csv([JAN]), { category: MC });
      const preview = await service.preview(masterkey, draft.id, choices());
      expect(preview.rowsToSend).toBe(1);
      const query = prisma.$queryRaw.getMockImplementation()!;
      prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray, ...args: unknown[]) => {
        const rows = await query(sql, ...args);
        if (sqlOf(sql).includes('FROM import_batches') && sqlOf(sql).includes('FOR UPDATE')) {
          return [{ ...rows[0], ...change }];
        }
        return rows;
      });
      // The preview promoted the intake (an update); the send must write nothing.
      audit.record.mockClear();
      prisma.importBatch.update.mockClear();
      expect(await codeOf(service.send(masterkey, draft.id, { ...choices(), previewToken: preview.previewToken })))
        .toEqual({ status: 409, code: 'bulk_preview_required' });
      expect(prisma.importBatch.update).not.toHaveBeenCalled();
      expect(db.bulkRows).toHaveLength(0);
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it('requires a new preview when another upload inserts a row between the check and the insert', async () => {
    const draft = await service.create(masterkey, csv([JAN, FEB_A]), { category: MC });
    // The stored-key check sees nothing; the insert then meets the live-row index.
    const { previewToken } = await service.preview(masterkey, draft.id, choices());
    const real = prisma.$queryRaw.getMockImplementation()!;
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (sqlOf(strings).includes('SELECT dedupe_digest FROM bulk_rows')) {
        const digests = values[2] as string[];
        db.bulkRows.push({ organisationId: ORG, category: MC, state: 'staged', dedupeDigest: digests[0], rowNumber: 99, importBatchId: 'other' });
        return [];
      }
      return real(strings, ...values);
    });
    expect(await codeOf(service.send(masterkey, draft.id, { ...choices(), previewToken })))
      .toEqual({ status: 409, code: 'bulk_preview_required' });
  });

  it('forms no group for a company whose grant was withdrawn after the preview', async () => {
    const draft = await service.create(reporter, csv([FEB_A, FEB_B]), { category: MC });
    const preview = await service.preview(reporter, draft.id, choices());
    expect(preview.packages.map((p) => p.subsidiaryId).sort()).toEqual([A, B].sort());
    // The masterkey withdraws B from the grant before the send.
    db.profiles.find((p) => p.id === REPORTER)!.subsidiaryAccess = [{ subsidiaryId: A, kind: 'central_reporter', role: 'standard_user', categories: [MC] }];
    expect(await codeOf(service.send(reporter, draft.id, { ...choices(), previewToken: preview.previewToken })))
      .toEqual({ status: 409, code: 'bulk_preview_required' });
    const current: RequestUser = { ...reporter, accessibleSubsidiaryIds: [A], categoryGrants: { [A]: [MC] } };
    const sent = await sendReviewed(current, draft.id, choices());
    expect(sent.groups.map((g) => g.subsidiaryId)).toEqual([A]);
    expect(sent.byReason).toMatchObject({ outside_access: { rows: 1 } });
    expect(db.bulkRows.find((r) => r.rowNumber === 3)).toMatchObject({ state: 'skipped', skipReason: 'outside_access', subsidiaryId: null });
  });

});

describe('the same file again (owner decision 2026-12-01, option C)', () => {
  it('stores the same file again as a draft, notes it in the preview, and refuses its send when it adds no new row, storing nothing', async () => {
    const first = await service.create(masterkey, csv([JAN]), { category: MC });
    const fresh = await service.preview(masterkey, first.id, choices());
    expect(fresh.uploadedBefore).toBe(false);
    await sendReviewed(masterkey, first.id, choices());

    const again = await service.create(reporter, csv([JAN]), { category: MC });
    expect(again).toMatchObject({ state: 'intake', existingDraft: false });
    expect(db.importBatches).toHaveLength(2);
    for (let step = 0; step < 2; step++) {
      const values = await service.values(reporter, again.id, choices());
      expect(values.eligibility).toMatchObject({ state: 'eligible', rows: 1 });
      expect(db.importBatches.find(u => u.id === again.id)!.state).toBe('draft');
      expect(formation.priceAllocation.mock.lastCall?.[1]).toMatchObject([{ outcome: 'skipped', reason: 'repeat' }]);
    }
    const preview = await service.preview(reporter, again.id, choices());
    expect(preview).toMatchObject({ uploadedBefore: true, rowsToSend: 0, byReason: { repeat: { rows: 1 } } });

    const rows = db.bulkRows.length;
    audit.record.mockClear();
    expect(await codeOf(sendReviewed(reporter, again.id, choices()))).toEqual({ status: 409, code: 'bulk_file_uploaded_before' });
    expect(db.bulkRows).toHaveLength(rows);
    expect(db.importBatches.find((u) => u.id === again.id)!.state).toBe('draft');
    expect(audit.record.mock.calls.some(([, e]) => e.action === 'bulk_import')).toBe(false);
    expect(formation.formPackages).toHaveBeenCalledTimes(1);
  });

  it('still answers the caller\'s own draft of the same file', async () => {
    const draft = await service.create(masterkey, csv([JAN]), { category: MC });
    const same = await service.create(masterkey, csv([JAN]), { category: MC });
    expect(same).toMatchObject({ id: draft.id, existingDraft: true });
  });

  it('sends only the rows of the earlier upload that no longer count as stored, after its package was withdrawn', async () => {
    const first = await service.create(masterkey, csv([JAN, FEB_A, FEB_B]), { category: MC });
    await sendReviewed(masterkey, first.id, choices());
    // Alpha's package withdrawn: its rows no longer count (the live-row index frees them).
    for (const r of db.bulkRows.filter((x) => x.subsidiaryId === A)) r.state = 'withdrawn';

    const again = await service.create(masterkey, csv([JAN, FEB_A, FEB_B]), { category: MC });
    const preview = await service.preview(masterkey, again.id, choices());
    expect(preview).toMatchObject({ uploadedBefore: true, rowsToSend: 2, byReason: { repeat: { rows: 1, quantity: '33.25' } } });
    const sent = await sendReviewed(masterkey, again.id, choices());
    expect(sent).toMatchObject({ state: 'sent', rowsStaged: 2, rowsSkipped: 1 });
    expect(db.bulkRows.filter((r) => r.importBatchId === again.id && r.state === 'staged').map((r) => r.subsidiaryId)).toEqual([A, A]);
    // Both copies are sent now: a second sent copy of a file is allowed.
    expect(db.importBatches.filter((u) => u.state === 'sent')).toHaveLength(2);
  });

  it('refuses a second draft of a file sent meanwhile at its send: it adds no new row', async () => {
    const mine = await service.create(masterkey, csv([JAN]), { category: MC });
    const theirs = await service.create(reporter, csv([JAN]), { category: MC });
    await sendReviewed(reporter, theirs.id, choices());
    expect(await codeOf(sendReviewed(masterkey, mine.id, choices()))).toEqual({ status: 409, code: 'bulk_file_uploaded_before' });
  });

  it('serialises the sends of one file on an advisory lock keyed by organisation, category and file, taken before the sent-copy check', async () => {
    const file = csv([JAN]);
    const draft = await service.create(masterkey, file, { category: MC });
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const { previewToken } = await service.preview(masterkey, draft.id, choices());
    const calls: string[] = [];
    prisma.$executeRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      if (sql.includes('tonyai.approval.release_standing')) return 1;
      if (sql.includes('pg_advisory_xact_lock')) {
        calls.push('lock');
        expect(sql).toContain("hashtext('tonyai.bulk_upload_file')");
        expect(values).toEqual([`${ORG}|${MC}|${sha256}`]);
        return 1;
      }
      throw new Error('unexpected statement');
    });
    const findFirst = prisma.importBatch.findFirst.getMockImplementation()!;
    prisma.importBatch.findFirst.mockImplementation(async (args: Row) => {
      if (args.where?.state === 'sent') calls.push('sent-check');
      return findFirst(args);
    });
    await service.send(masterkey, draft.id, { ...choices(), previewToken });
    expect(calls).toEqual(['lock', 'sent-check']);
  });
});

describe('annual boundary and old-client skip reasons', () => {
  it('retains a known aggregate reason and identifies only authorised company-years in the additional breakdown', async () => {
    prisma.boundaryDeclaration.findMany.mockResolvedValue([companyDeclaration(2025, [A])]);
    const upload = await service.create(masterkey, csv([JAN, FEB_B]), { category: MC });
    const values = await service.values(masterkey, upload.id, choices());
    const preview = await service.preview(masterkey, upload.id, choices());
    expect(values.boundaryExclusions).toEqual([{ subsidiaryId: B, reportingYear: 2025, rows: 1 }]);
    expect(preview.boundaryExclusions).toEqual(values.boundaryExclusions);
    expect(preview.rowsToSend).toBe(1);
    expect(preview.byReason.out_of_scope?.rows).toBe(1);
    expect(preview.skipped).toEqual([expect.objectContaining({ reason: 'out_of_scope' })]);
    prisma.boundaryDeclaration.findMany.mockResolvedValue([]);
    expect(await codeOf(service.send(masterkey, upload.id, { ...choices(), previewToken: preview.previewToken })))
      .toEqual({ status: 409, code: 'bulk_preview_required' });
    expect(db.bulkRows).toHaveLength(0);
  });
});

describe('repeats with no record number and no time (owner decision 2026-12-01, option A)', () => {
  const DEPOT = { columns: { entity: 1, fuel: 3, quantity: 4 }, fileValues: { plate: 'DEPO', period: { kind: 'annual', year: 2025 } }, answers: { usages: [{ key: 'DEPO', usage: 'off_road' }] } };
  const depot = () => choices(DEPOT as Partial<BulkChoicesDto>);
  const depotLine = (quantity: string) => `Alpha;;Motorin;${quantity};`;

  it('sends every row of a depot file with no date column: 5000, 5000 and 3000 send 13000', async () => {
    const draft = await service.create(masterkey, csv(['5000', '5000', '3000'].map(depotLine)), { category: MC });
    const preview = await service.preview(masterkey, draft.id, depot());
    expect(preview).toMatchObject({ rowsToSend: 3, totalToSend: '13000', rowsSkipped: 0 });
    const sent = await sendReviewed(masterkey, draft.id, depot());
    expect(sent).toMatchObject({ rowsStaged: 3, rowsSkipped: 0 });
    expect(new Set(db.bulkRows.map((r) => r.dedupeDigest)).size).toBe(3);
  });

  it('finds the same depot rows sent again (other bytes) all stored, and adds only the third of three equal rows later', async () => {
    const first = await service.create(masterkey, csv(['5000', '5000', '3000'].map(depotLine)), { category: MC });
    await sendReviewed(masterkey, first.id, depot());

    // The same rows with an extra blank column: another file, the same rows.
    const again = await service.create(masterkey, csv(['5000', '5000', '3000'].map((q) => `${depotLine(q)};`), `${HEADER};Not`), { category: MC });
    const preview = await service.preview(masterkey, again.id, depot());
    expect(preview).toMatchObject({ uploadedBefore: false, rowsToSend: 0, byReason: { repeat: { rows: 3, quantity: '13000' } } });
    await sendReviewed(masterkey, again.id, depot());

    const later = await service.create(masterkey, csv(['5000', '5000', '5000'].map(depotLine)), { category: MC });
    const sent = await sendReviewed(masterkey, later.id, depot());
    expect(sent).toMatchObject({ rowsStaged: 1, rowsSkipped: 2, byReason: { repeat: { rows: 2, quantity: '10000' } } });
    expect(db.bulkRows.filter((r) => r.state === 'staged').map((r) => Number(r.quantity)).reduce((a, b) => a + b, 0)).toBe(18000);
  });

  it('sends two equal 50 L fills of one plate on a date-only day', async () => {
    const fill = 'Alpha;34 ABC 101;Motorin;50;14.01.2025';
    const draft = await service.create(masterkey, csv([fill, fill]), { category: MC });
    const sent = await sendReviewed(masterkey, draft.id, choices());
    expect(sent).toMatchObject({ rowsStaged: 2, rowsSkipped: 0 });
  });

  it('still takes the second of two equal rows at the same minute as a repeat', async () => {
    const fill = 'Alpha;34 ABC 101;Motorin;50;14.01.2025 08:41';
    const draft = await service.create(masterkey, csv([fill, fill]), { category: MC });
    const sent = await sendReviewed(masterkey, draft.id, choices());
    expect(sent).toMatchObject({ rowsStaged: 1, rowsSkipped: 1, byReason: { repeat: { rows: 1, quantity: '50' } } });
  });
});

// ── 9.5 Saved choices ───────────────────────────────────────────────────────

describe('saved choices (9.5)', () => {
  async function sendDelta(user: RequestUser, entityKey: string) {
    const draft = await service.create(user, csv(['Delta Filo;34 ABC 105;Motorin;7;18.01.2025']), { category: MC });
    return sendReviewed(user, draft.id, choices({ answers: { entities: [{ key: foldCompanyName('Delta Filo'), answer: 'entity', entityKey }] } } as never));
  }

  it('refuses a standard user and an auditor, and answers a masterkey and a central reporter', async () => {
    await expect(mappings.list(standard)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(mappings.list(auditor)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(mappings.list(masterkey)).resolves.toEqual([]);
    await expect(mappings.list(reporter, MC)).resolves.toEqual([]);
  });

  it('applies a correction to the next upload, with one audit row, and a later answer never overwrites it', async () => {
    await sendDelta(masterkey, A);
    const saved = (await mappings.list(masterkey, MC)).find((m) => m.kind === 'entity')!;
    expect(saved).toMatchObject({ key: foldCompanyName('Delta Filo'), target: { subsidiaryId: A, locationId: null }, targetName: 'Alpha' });

    audit.record.mockClear();
    await mappings.update(masterkey, saved.id, { entityKey: B });
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(masterkey, expect.objectContaining({ action: 'update', entity: 'bulk_mapping', entityId: saved.id }), prisma);

    const next = await service.create(masterkey, csv(['Delta Filo;34 ABC 106;Motorin;8;19.01.2025']), { category: MC });
    const values = await service.values(masterkey, next.id, { columns: COLUMNS } as never);
    expect(values.entityValues[0]).toMatchObject({ mark: 'saved', target: { subsidiaryId: B, locationId: null } });
    // An answer given on this upload for the saved name changes nothing.
    await sendReviewed(masterkey, next.id, choices({ answers: { entities: [{ key: foldCompanyName('Delta Filo'), answer: 'entity', entityKey: C }] } } as never));
    expect(db.bulkRows.find((r) => r.importBatchId === next.id)).toMatchObject({ subsidiaryId: B });
    expect(db.bulkMappings.find((m) => m.id === saved.id)).toMatchObject({ subsidiaryId: B });

    await mappings.remove(masterkey, saved.id);
    expect(db.bulkMappings.some((m) => m.id === saved.id)).toBe(false);
    expect(audit.record).toHaveBeenLastCalledWith(masterkey, expect.objectContaining({ action: 'delete', entity: 'bulk_mapping' }), prisma);
  });

  it('never reads another organisation\'s choices, and lets a central reporter move an answer only within the grant', async () => {
    await sendDelta(masterkey, C);
    const saved = db.bulkMappings.find((m) => m.kind === 'entity')!;
    await expect(mappings.list(outsider)).resolves.toEqual([]);
    expect(await codeOf(mappings.update(outsider, saved.id, { outOfScope: true }))).toEqual({ status: 404, code: 'bulk_mapping_not_found' });
    expect(await codeOf(mappings.remove(outsider, saved.id))).toEqual({ status: 404, code: 'bulk_mapping_not_found' });
    // C is outside the reporter's grant: neither moved nor deleted by it.
    await expect(mappings.update(reporter, saved.id, { entityKey: A })).rejects.toBeInstanceOf(ForbiddenException);
    const usage = db.bulkMappings.find((m) => m.kind === 'column_set')!;
    expect(await codeOf(mappings.update(reporter, usage.id, { value: 'on_road' }))).toEqual({ status: 422, code: 'bulk_mapping_target_invalid' });
    // And the audit row of a correction never holds a unit number.
    await mappings.update(masterkey, saved.id, { outOfScope: true });
    expect(db.bulkMappings.find((m) => m.id === saved.id)).toMatchObject({ subsidiaryId: null, value: 'out_of_scope' });
  });
});

// ── Group B of the phase3 follow-ups (owner decisions 2026-12-02) ──────────

describe('an answer that leaves rows out is saved by a manager of the saved choices only (item 14)', () => {
  const SUPER = '66666666-0000-4000-8000-000000000006';
  const superAdmin = person(SUPER, 'super_admin', ORG, { accessibleSubsidiaryIds: [A], membership: { kind: 'company', subsidiaryId: A, authorityRootId: A } });

  beforeEach(() => {
    db.profiles.push(
      { id: STANDARD, organisationId: ORG, role: 'standard_user', disabledAt: null, subsidiaryAccess: [{ subsidiaryId: A, kind: 'assigned', role: 'standard_user', categories: [MC] }] },
      { id: SUPER, organisationId: ORG, role: 'super_admin', disabledAt: null, subsidiaryAccess: [{ subsidiaryId: A, kind: 'assigned', role: 'super_admin', categories: [] }] },
    );
  });

  // One name assigned to a company, one out of scope; one product a fuel, one skipped, one not fuel; one unit number's usage.
  const FILE = [
    'Delta Filo;01000001;V-Power;9;17.01.2025',
    'Epsilon;34 ABC 105;Motorin;7;18.01.2025',
    'Alpha;34 ABC 107;Ultimate Pro;9;17.01.2025',
    'Alpha;34 ABC 108;Kahve Makinesi;3;17.01.2025',
  ];

  async function sendEveryAnswer(user: RequestUser) {
    const draft = await service.create(user, csv(FILE), { category: MC });
    const values = await service.values(user, draft.id, choices());
    const fuel = (name: string) => values.fuelValues.find((v) => v.name === name)!.key;
    const sent = await sendReviewed(
      user,
      draft.id,
      choices({
        answers: {
          entities: [
            { key: foldCompanyName('Delta Filo'), answer: 'entity', entityKey: A },
            { key: foldCompanyName('Epsilon'), answer: 'out_of_scope' },
          ],
          fuels: [
            { key: fuel('V-Power'), answer: 'diesel' },
            { key: fuel('Ultimate Pro'), answer: 'skip' },
            { key: fuel('Kahve Makinesi'), answer: 'not_fuel' },
          ],
          usages: [{ key: '01000001', usage: 'off_road' }],
        },
      } as never),
    );
    return { sent, keys: { vpower: fuel('V-Power'), ultimate: fuel('Ultimate Pro'), kahve: fuel('Kahve Makinesi') } };
  }

  const savedOf = () =>
    db.bulkMappings
      .filter((m) => m.kind !== 'column_set')
      .map((m) => [m.kind, m.foldedKey, m.subsidiaryId ?? m.value])
      .sort();

  for (const [label, uploader] of [
    ['a standard user', () => standard],
    ['a super_admin', () => superAdmin],
  ] as const) {
    it(`applies ${label}'s out of scope, skip and not fuel to the upload only, and saves its assignments`, async () => {
      const { sent, keys } = await sendEveryAnswer(uploader());
      // Applied: the three rows are left out of this upload.
      expect(sent).toMatchObject({ rowsRead: 4, rowsStaged: 1, rowsSkipped: 3 });
      expect(Object.keys(sent.byReason).sort()).toEqual(['not_fuel', 'out_of_scope', 'skipped_by_user']);
      // Saved: the company, the fuel and the usage; never an answer that hides rows.
      expect(savedOf()).toEqual(
        [
          ['entity', foldCompanyName('Delta Filo'), A],
          ['usage', '01000001', 'off_road'],
          ['value', keys.vpower, 'diesel'],
        ].sort(),
      );
      expect(sent.savedChoices).toEqual({ columnSet: true, entities: 1, values: 1, usages: 1 });
      const sendAudit = audit.record.mock.calls.find(([, e]) => e.action === 'bulk_import')!;
      expect(sendAudit[1].diff.bulk.savedChoices).toBe(4);

      // A masterkey's next upload of the same names asks the three again.
      const next = await service.create(masterkey, csv(FILE.map((l) => l.replace('2025', '2024'))), { category: MC });
      const again = await service.values(masterkey, next.id, choices());
      expect(again.entityValues.find((v) => v.key === foldCompanyName('Epsilon'))).toMatchObject({ mark: 'unknown' });
      expect(again.fuelValues.find((v) => v.key === keys.ultimate)).toMatchObject({ mark: 'unknown', answer: null });
      expect(again.fuelValues.find((v) => v.key === keys.kahve)).toMatchObject({ mark: 'unknown', answer: null });
      expect(again.fuelValues.find((v) => v.key === keys.vpower)).toMatchObject({ mark: 'saved', answer: 'diesel' });
    });
  }

  for (const [label, uploader] of [
    ['a masterkey', () => masterkey],
    ["the category's central reporter", () => reporter],
  ] as const) {
    it(`saves ${label}'s every answer, as before`, async () => {
      const { sent, keys } = await sendEveryAnswer(uploader());
      expect(sent).toMatchObject({ rowsStaged: 1, rowsSkipped: 3 });
      expect(savedOf()).toEqual(
        [
          ['entity', foldCompanyName('Delta Filo'), A],
          ['entity', foldCompanyName('Epsilon'), 'out_of_scope'],
          ['usage', '01000001', 'off_road'],
          ['value', keys.kahve, 'not_fuel'],
          ['value', keys.ultimate, 'skip'],
          ['value', keys.vpower, 'diesel'],
        ].sort(),
      );
      expect(sent.savedChoices).toEqual({ columnSet: true, entities: 2, values: 3, usages: 1 });
    });
  }

  it('saves no row-hiding answer from a person who holds a central reporter grant but uploads under its company membership', async () => {
    // The person's company role in A, not the central reporter membership: a company uploader.
    db.profiles.find((p) => p.id === REPORTER)!.subsidiaryAccess.push({ subsidiaryId: C, kind: 'assigned', role: 'standard_user', categories: [MC] });
    const reporterInC = person(REPORTER, 'standard_user', ORG, { accessibleSubsidiaryIds: [C], categoryGrants: { [C]: [MC] }, membership: { kind: 'company', subsidiaryId: C, authorityRootId: C } });
    const draft = await service.create(
      reporterInC,
      csv(['Gamma;34 ABC 109;Motorin;4;19.01.2025', 'Epsilon;34 ABC 105;Motorin;7;18.01.2025', 'Gamma;34 ABC 110;Ultimate Pro;5;19.01.2025', 'Gamma;34 ABC 111;Kahve Makinesi;1;19.01.2025']),
      { category: MC },
    );
    const values = await service.values(reporterInC, draft.id, choices());
    const fuel = (name: string) => values.fuelValues.find((v) => v.name === name)!.key;
    const sent = await sendReviewed(
      reporterInC,
      draft.id,
      choices({
        answers: {
          entities: [{ key: foldCompanyName('Epsilon'), answer: 'out_of_scope' }],
          fuels: [{ key: fuel('Ultimate Pro'), answer: 'skip' }, { key: fuel('Kahve Makinesi'), answer: 'not_fuel' }],
        },
      } as never),
    );
    expect(sent).toMatchObject({ rowsStaged: 1, rowsSkipped: 3 });
    expect(db.bulkMappings.filter((m) => m.kind !== 'column_set')).toEqual([]);
  });
});

describe('the count of saved choices is what was stored (group B, design D1)', () => {
  it('counts no column set, and no answer, that an earlier send already saved — in the answer and the audit row alike', async () => {
    const first = await service.create(masterkey, csv([JAN, 'Delta;01000001;V-Power;9;17.01.2025']), { category: MC });
    const answers = {
      entities: [{ key: foldCompanyName('Delta'), answer: 'entity', entityKey: B }],
      fuels: [{ key: 'vpower', answer: 'diesel' }],
      usages: [{ key: '01000001', usage: 'off_road' }],
    };
    expect((await sendReviewed(masterkey, first.id, choices({ answers } as never))).savedChoices).toEqual({ columnSet: true, entities: 1, values: 1, usages: 1 });

    // The same headers again: the column set is applied from the saved one and not stored a second time.
    audit.record.mockClear();
    const second = await service.create(masterkey, csv([MAR]), { category: MC });
    const sent = await sendReviewed(masterkey, second.id, choices());
    expect(sent.savedChoices).toEqual({ columnSet: false, entities: 0, values: 0, usages: 0 });
    const sendAudit = audit.record.mock.calls.find(([, e]) => e.action === 'bulk_import')!;
    expect(sendAudit[1].diff.bulk.savedChoices).toBe(0);
    expect(db.bulkMappings.filter((m) => m.kind === 'column_set')).toHaveLength(1);
  });

  it('counts only the answers the insert stored when another send saved the same key meanwhile', async () => {
    const draft = await service.create(masterkey, csv(['Delta;01000001;V-Power;9;17.01.2025']), { category: MC });
    // Another send stored the fuel answer between this send's plan and its insert.
    prisma.bulkMapping.createManyAndReturn.mockImplementationOnce(async ({ data }: Row) => {
      const rows = (data as Row[]).filter((d) => d.kind !== 'value');
      rows.forEach((d, i) => db.bulkMappings.push({ id: `race-${i}`, ...d }));
      return rows.map((d) => ({ kind: d.kind }));
    });
    const sent = await sendReviewed(
      masterkey,
      draft.id,
      choices({ answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'entity', entityKey: B }], fuels: [{ key: 'vpower', answer: 'diesel' }], usages: [{ key: '01000001', usage: 'off_road' }] } } as never),
    );
    expect(sent.savedChoices).toEqual({ columnSet: true, entities: 1, values: 0, usages: 1 });
  });
});

describe("a central reporter's saved mappings list (item 19)", () => {
  const LOC_A = 'aaaaaaaa-1111-4000-8000-00000000000a';
  const LOC_C = 'cccccccc-1111-4000-8000-00000000000c';
  // The reporter is granted A and B; C is outside its grant.
  const answer = (id: string, key: string, rest: Row) => ({
    id, organisationId: ORG, category: MC, kind: 'entity', fieldKey: null, foldedKey: key, value: null, subsidiaryId: null, locationId: null,
    savedBy: MASTERKEY, savedAt: new Date(Date.UTC(2026, 0, 1)), updatedBy: null, updatedAt: null, ...rest,
  });

  beforeEach(() => {
    db.locations.push({ id: LOC_A, name: 'Depo A', subsidiaryId: A }, { id: LOC_C, name: 'Depo C', subsidiaryId: C });
    db.bulkMappings.push(
      answer('m-a', 'alphafilo', { subsidiaryId: A }),
      answer('m-loc-a', 'depoa', { subsidiaryId: A, locationId: LOC_A }),
      answer('m-c', 'gammafilo', { subsidiaryId: C }),
      answer('m-loc-c', 'depoc', { subsidiaryId: C, locationId: LOC_C }),
      answer('m-out', 'epsilon', { value: 'out_of_scope' }),
      answer('m-fuel', 'vpower', { kind: 'value', fieldKey: 'fuel', value: 'diesel' }),
      answer('m-usage', '01000001', { kind: 'usage', value: 'off_road' }),
    );
  });

  it('lists the answers for its companies, their locations and out of scope, and none that points outside the grant', async () => {
    const ids = (await mappings.list(reporter, MC)).map((m) => m.id).sort();
    expect(ids).toEqual(['m-a', 'm-fuel', 'm-loc-a', 'm-out', 'm-usage']);
    expect((await mappings.list(reporter)).map((m) => m.id).sort()).toEqual(ids);
  });

  it('lists every saved choice to a masterkey', async () => {
    expect((await mappings.list(masterkey, MC)).map((m) => m.id).sort()).toEqual(['m-a', 'm-c', 'm-fuel', 'm-loc-a', 'm-loc-c', 'm-out', 'm-usage']);
  });

  it('still refuses the reporter a change or deletion of an answer it is not listed, leaving it unchanged', async () => {
    for (const id of ['m-c', 'm-loc-c']) {
      await expect(mappings.update(reporter, id, { outOfScope: true })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(mappings.remove(reporter, id)).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(db.bulkMappings.find((m) => m.id === 'm-c')).toMatchObject({ subsidiaryId: C, value: null });
    expect(db.bulkMappings.some((m) => m.id === 'm-loc-c')).toBe(true);
    expect(audit.record).not.toHaveBeenCalled();
  });
});

// ── PR2 (item 29): the values step's verdict and the intake ──────────────────

describe('final eligibility determines whether a draft exists (PR2, item 29)', () => {
  it('a file whose rows are all outside the uploader\'s access is a final zero: preview refused, no draft, the intake unlisted', async () => {
    const draft = await service.create(masterkey, csv(['Delta;34 ABC 105;Motorin;7;18.01.2025']), { category: MC });
    const values = await service.values(masterkey, draft.id, choices({ answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } as never }));
    expect(values.eligibility).toMatchObject({ state: 'eligible', rows: 0, sourceRows: 1, notTaken: [{ reason: 'out_of_scope', rows: 1 }] });
    expect(db.importBatches[0]!.state).toBe('intake');
    expect(await codeOf(service.preview(masterkey, draft.id, choices({ answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } as never }))))
      .toEqual({ status: 409, code: 'bulk_upload_not_eligible' });
  });

  it('unresolved is separate from zero; a positive count makes the intake the draft once, with one audit row', async () => {
    const draft = await service.create(masterkey, csv(['Delta;34 ABC 105;Motorin;7;18.01.2025']), { category: MC });
    const pending = await service.values(masterkey, draft.id, choices());
    expect(pending.eligibility).toMatchObject({ state: 'unresolved', sourceRows: 1 });
    expect(pending.eligibility!.state === 'unresolved' && pending.eligibility!.pendingValues).toBeGreaterThan(0);
    expect(db.importBatches[0]!.state).toBe('intake');
    const answered = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'entity', entityKey: B }], fuels: [{ key: 'motorin', answer: 'diesel' }] } } as never;
    audit.record.mockClear();
    const positive = await service.values(masterkey, draft.id, choices(answered));
    expect(positive.eligibility).toMatchObject({ state: 'eligible', rows: 1 });
    expect(db.importBatches[0]!.state).toBe('draft');
    await service.values(masterkey, draft.id, choices(answered));
    const promotions = audit.record.mock.calls.filter((c) => JSON.stringify(c[1]).includes('"after":"draft"'));
    expect(promotions).toHaveLength(1);
  });
});

describe('the intake lifecycle in full (PR2, item 29; qa-auditor review)', () => {
  const unanswered = 'Delta;34 ABC 105;Motorin;7;18.01.2025';
  const answered = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'entity', entityKey: B }], fuels: [{ key: 'motorin', answer: 'diesel' }] } } as never;

  it('a draft (pre-PR2) sent while a value is unanswered is still refused bulk_values_unanswered, nothing stored', async () => {
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    db.importBatches[0]!.state = 'draft';
    expect(await codeOf(service.send(masterkey, draft.id, choices()))).toEqual({ status: 400, code: 'bulk_values_unanswered' });
    expect(db.bulkRows).toHaveLength(0);
    expect(db.importBatches[0]!.state).toBe('draft');
  });

  it('two values steps at once promote the intake once: one audit row', async () => {
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    audit.record.mockClear();
    await Promise.all([service.values(masterkey, draft.id, choices(answered)), service.values(masterkey, draft.id, choices(answered))]);
    expect(db.importBatches[0]!.state).toBe('draft');
    expect(audit.record.mock.calls.filter((c) => JSON.stringify(c[1]).includes('"after":"draft"'))).toHaveLength(1);
  });

  it('a promoted draft whose answer turns to a final zero goes back to an intake, its file kept; a positive answer promotes the same upload again (review: item 29 data loss)', async () => {
    const out = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } } as never;
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    const path = db.importBatches[0]!.storagePath as string;
    audit.record.mockClear();
    await service.values(masterkey, draft.id, choices(answered));
    expect(db.importBatches[0]!.state).toBe('draft');
    const zero = await service.values(masterkey, draft.id, choices(out));
    expect(zero.eligibility).toMatchObject({ state: 'eligible', rows: 0 });
    expect(db.importBatches[0]).toMatchObject({ state: 'intake', storagePath: path });
    expect(objects.has(path)).toBe(true);
    expect(intents.enqueueDeletes).not.toHaveBeenCalled();
    // Restoring the answer: the same id, no re-upload, promoted again.
    const again = await service.values(masterkey, draft.id, choices(answered));
    expect(again).toMatchObject({ uploadId: draft.id, eligibility: { state: 'eligible', rows: 1 } });
    expect(db.importBatches).toHaveLength(1);
    expect(db.importBatches[0]).toMatchObject({ state: 'draft', storagePath: path });
    const transitions = audit.record.mock.calls.map((c) => (c[1] as Row).diff?.bulk?.state).filter(Boolean);
    expect(transitions).toEqual([
      { before: 'intake', after: 'draft' },
      { before: 'draft', after: 'intake' },
      { before: 'intake', after: 'draft' },
    ]);
    // A zero again on the intake changes nothing more.
    await service.values(masterkey, draft.id, choices(out));
    await service.values(masterkey, draft.id, choices(out));
    expect(db.importBatches[0]!.state).toBe('intake');
    expect(audit.record.mock.calls.filter((c) => JSON.stringify(c[1]).includes('"after":"intake"'))).toHaveLength(2);
    expect(objects.has(path)).toBe(true);
  });

  /** Runs `meanwhile` once, as the first upload lock is taken: another values step that committed between this request's first read and its lock. */
  function atLock(meanwhile: () => void) {
    const real = prisma.$queryRaw.getMockImplementation()!;
    let done = false;
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!done && sqlOf(strings).includes('FROM import_batches') && sqlOf(strings).includes('FOR UPDATE')) {
        done = true;
        meanwhile();
      }
      return real(strings, ...values);
    });
  }

  it('a final zero read as an intake but promoted by another request before the lock is demoted on the locked state (PR2 review)', async () => {
    const out = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } } as never;
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    audit.record.mockClear();
    atLock(() => {
      db.importBatches[0]!.state = 'draft';
      void audit.record(masterkey, { action: 'update', entity: 'import_batch', entityId: draft.id, diff: { bulk: { state: { before: 'intake', after: 'draft' } } } });
    });
    const zero = await service.values(masterkey, draft.id, choices(out));
    expect(zero).toMatchObject({ uploadId: draft.id, eligibility: { state: 'eligible', rows: 0 } });
    expect(db.importBatches[0]!.state).toBe('intake');
    expect(audit.record.mock.calls.map((c) => (c[1] as Row).diff?.bulk?.state)).toEqual([
      { before: 'intake', after: 'draft' },
      { before: 'draft', after: 'intake' },
    ]);
    expect(intents.enqueueDeletes).not.toHaveBeenCalled();
  });

  it('a positive verdict read as a draft but demoted by another request before the lock is promoted on the locked state (PR2 review)', async () => {
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    await service.values(masterkey, draft.id, choices(answered));
    expect(db.importBatches[0]!.state).toBe('draft');
    audit.record.mockClear();
    atLock(() => { db.importBatches[0]!.state = 'intake'; });
    const positive = await service.values(masterkey, draft.id, choices(answered));
    expect(positive).toMatchObject({ uploadId: draft.id, eligibility: { state: 'eligible', rows: 1 } });
    expect(db.importBatches[0]!.state).toBe('draft');
    expect(audit.record.mock.calls.map((c) => (c[1] as Row).diff?.bulk?.state)).toEqual([{ before: 'intake', after: 'draft' }]);
  });

  // The changes below replace the stored row with a copy: the mock's findFirst
  // hands out the stored row itself, and this request's own read must stay as it was.
  it.each([{ sheetName: 'Another sheet' }, { headerRow: 2 }])(
    'a final zero computed on a sheet or header row changed before the lock changes nothing: 409 bulk_preview_required (%o)', async (change) => {
      const out = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } } as never;
      const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
      await service.values(masterkey, draft.id, choices(answered));
      expect(db.importBatches[0]!.state).toBe('draft');
      audit.record.mockClear();
      prisma.importBatch.update.mockClear();
      atLock(() => { db.importBatches[0] = { ...db.importBatches[0]!, ...change }; });
      expect(await codeOf(service.values(masterkey, draft.id, choices(out)))).toEqual({ status: 409, code: 'bulk_preview_required' });
      expect(db.importBatches[0]!.state).toBe('draft');
      expect(prisma.importBatch.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it.each([{ sheetName: 'Another sheet' }, { headerRow: 2 }])(
    'a legacy draft whose zero was computed on a sheet or header row changed before the lock keeps its file (%o)', async (change) => {
      const out = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } } as never;
      const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
      const path = db.importBatches[0]!.storagePath as string;
      db.importBatches[0]!.state = 'draft';
      audit.record.mockClear();
      atLock(() => { db.importBatches[0] = { ...db.importBatches[0]!, ...change }; });
      expect(await codeOf(service.values(masterkey, draft.id, choices(out)))).toEqual({ status: 409, code: 'bulk_preview_required' });
      expect(db.importBatches[0]).toMatchObject({ state: 'draft', storagePath: path });
      expect(objects.has(path)).toBe(true);
      expect(intents.enqueueDeletes).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it('a positive verdict computed on a sheet changed before the lock leaves the intake unpromoted: 409 bulk_preview_required', async () => {
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    audit.record.mockClear();
    atLock(() => { db.importBatches[0] = { ...db.importBatches[0]!, sheetName: 'Another sheet' }; });
    expect(await codeOf(service.values(masterkey, draft.id, choices(answered)))).toEqual({ status: 409, code: 'bulk_preview_required' });
    expect(db.importBatches[0]!.state).toBe('intake');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each([{ sheetName: 'Another sheet' }, { headerRow: 2 }])(
    'a preview whose count was computed on a sheet or header row changed before the lock leaves the intake unpromoted: 409 bulk_preview_required (%o)', async (change) => {
      const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
      audit.record.mockClear();
      prisma.importBatch.update.mockClear();
      prisma.importBatch.updateMany.mockClear();
      atLock(() => { db.importBatches[0] = { ...db.importBatches[0]!, ...change }; });
      expect(await codeOf(service.preview(masterkey, draft.id, choices(answered)))).toEqual({ status: 409, code: 'bulk_preview_required' });
      expect(db.importBatches[0]).toMatchObject({ state: 'intake', ...change });
      expect(prisma.importBatch.update).not.toHaveBeenCalled();
      expect(prisma.importBatch.updateMany).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it('a preview whose sheet and header row are unchanged at the lock promotes the intake once, as before', async () => {
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    const { sheetName, headerRow } = db.importBatches[0]!;
    audit.record.mockClear();
    atLock(() => { Object.assign(db.importBatches[0]!, { sheetName, headerRow }); });
    const preview = await service.preview(masterkey, draft.id, choices(answered));
    expect(preview).toMatchObject({ uploadId: draft.id, rowsToSend: 1 });
    expect(db.importBatches[0]!.state).toBe('draft');
    expect(audit.record.mock.calls.map((c) => (c[1] as Row).diff?.bulk?.state)).toEqual([{ before: 'intake', after: 'draft' }]);
  });

  it('a verdict whose sheet and header row are unchanged at the lock settles as before', async () => {
    const out = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } } as never;
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    const { sheetName, headerRow } = db.importBatches[0]!;
    atLock(() => { Object.assign(db.importBatches[0]!, { sheetName, headerRow }); });
    await service.values(masterkey, draft.id, choices(answered));
    expect(db.importBatches[0]!.state).toBe('draft');
    atLock(() => { Object.assign(db.importBatches[0]!, { sheetName, headerRow }); });
    await service.values(masterkey, draft.id, choices(out));
    expect(db.importBatches[0]!.state).toBe('intake');
  });

  it('a file that is a final zero from the start never becomes a draft', async () => {
    const out = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } } as never;
    const draft = await service.create(masterkey, csv([unanswered]), { category: MC });
    audit.record.mockClear();
    await service.values(masterkey, draft.id, choices(out));
    expect(db.importBatches[0]!.state).toBe('intake');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('a pre-PR2 draft whose verdict is a final zero is retired (file removed, row discarded) — unless something was formed from it', async () => {
    const out = { answers: { entities: [{ key: foldCompanyName('Delta'), answer: 'out_of_scope' }] } } as never;
    const first = await service.create(masterkey, csv([unanswered]), { category: MC });
    db.importBatches[0]!.state = 'draft';
    await service.values(masterkey, first.id, choices(out));
    expect(db.importBatches[0]).toMatchObject({ state: 'discarded', storagePath: null });
    // Held: a package or row formed from it keeps it.
    const second = await service.create(reporter, csv([unanswered]), { category: MC });
    const row = db.importBatches.find((r) => r.id === second.id)!;
    row.state = 'draft';
    db.bulkRows.push({ ...(db.bulkRows[0] ?? {}), importBatchId: second.id } as never);
    await service.values(reporter, second.id, choices(out));
    expect(row.state).toBe('draft');
  });

  it('expiry takes intakes older than a day, of the organisation asked or of every one, oldest first, bounded', async () => {
    const now = new Date('2026-12-06T12:00:00.000Z');
    prisma.importBatch.findMany.mockClear();
    await service.expireIntakes('org-x', now);
    await service.expireIntakes(undefined, now);
    const [[scoped], [global]] = prisma.importBatch.findMany.mock.calls as [{ where: Row; take: number; orderBy: Row }][];
    expect(scoped).toMatchObject({ where: { organisationId: 'org-x', source: 'bulk', state: 'intake', createdAt: { lt: new Date('2026-12-05T12:00:00.000Z') }, updatedAt: { lt: new Date('2026-12-05T12:00:00.000Z') } }, take: 20, orderBy: { createdAt: 'asc' } });
    expect(global.where).not.toHaveProperty('organisationId');
    expect(global.where).toMatchObject({ organisation: { archivedAt: null }, storagePath: { not: null }, createdAt: { lt: new Date('2026-12-05T12:00:00.000Z') }, updatedAt: { lt: new Date('2026-12-05T12:00:00.000Z') } });
  });

  it('expiry asks the age again at the discard: an intake renewed after it was read keeps its row and file (PR2 review, N4)', async () => {
    const now = new Date('2026-12-06T12:00:00.000Z');
    const old = new Date('2026-12-04T12:00:00.000Z');
    const stalePath = 'org-x/stale.csv';
    const renewedPath = 'org-x/renewed.csv';
    db.importBatches.push(
      { id: 'b-stale', organisationId: 'org-x', source: 'bulk', state: 'intake', storagePath: stalePath, createdAt: old, updatedAt: old },
      // Read as stale, then demoted again (a changed answer) before its discard.
      { id: 'b-renewed', organisationId: 'org-x', source: 'bulk', state: 'intake', storagePath: renewedPath, createdAt: old, updatedAt: new Date('2026-12-06T11:59:00.000Z') },
    );
    prisma.importBatch.findMany.mockResolvedValueOnce([
      { id: 'b-stale', organisationId: 'org-x', storagePath: stalePath },
      { id: 'b-renewed', organisationId: 'org-x', storagePath: renewedPath },
    ]);
    const recordSystem = vi.fn(async () => undefined);
    Object.assign(audit, { recordSystem });
    intents.enqueueDeletes.mockClear();
    intents.runNow.mockClear();
    expect(await service.expireIntakes('org-x', now)).toBe(1);
    expect(recordSystem.mock.calls.map((c) => (c as unknown as [Row])[0].entityId)).toEqual(['b-stale']);
    expect(db.importBatches.find((r) => r.id === 'b-stale')).toMatchObject({ state: 'discarded', storagePath: null });
    expect(db.importBatches.find((r) => r.id === 'b-renewed')).toMatchObject({ state: 'intake', storagePath: renewedPath });
    expect(intents.enqueueDeletes).toHaveBeenCalledTimes(1);
    expect(intents.enqueueDeletes.mock.calls[0]![1]).toEqual([{ bucket: expect.any(String), path: stalePath }]);
    expect(intents.runNow.mock.calls).toEqual([[[{ bucket: expect.any(String), path: stalePath }]]]);
  });
});
