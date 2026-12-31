import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import type { RequestUser } from '../auth/auth.types';
import { AccessChangedError } from '../auth/access-errors';
import type { AuditService } from '../audit/audit.service';
import type { ActivityRecordsService } from '../activity-records/activity-records.service';
import { PeriodLockedError } from '../activity-records/errors';
import { CategoryEnteredByCentralReporterError, CategoryNotGrantedError } from '../activity-records/record-scope';
import { errorCodeOf, ResourceNotFoundError } from '../common/api-error';
import type { PrismaService } from '../prisma/prisma.service';
import { lockedReader, rootCompanies } from './current-reader';
import { BulkPackageFormationService, recordSums } from './package-formation.service';

/**
 * DB-free: what package formation builds from an upload's staged rows (phase3
 * design D9; task 9.6) — one package per entity (a company, and one of its
 * locations apart), inside it one record per fuel, usage and period through
 * the record cores (monthly, or the year for a yearly file, never split into
 * months), the rows marked `packaged`; the uploader's authority re-judged at
 * formation (an entity outside it forms nothing, its rows skipped as
 * `outside_access`); a refusal of the record path leaving the entity's rows
 * staged for the resumed step. The stored side is probed in
 * `test/int/bulk-package-formation.int.spec.ts`.
 */

const ORG = '00000000-0000-4000-8000-0000000000aa';
const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const L = '00000000-0000-4000-8000-0000000000d1';
const UPLOAD = '00000000-0000-4000-8000-0000000000c1';
const UPLOADER = '00000000-0000-4000-8000-0000000000f1';

const uploader: RequestUser = {
  id: UPLOADER,
  email: 'x@tonyai.test',
  fullName: 'X',
  role: 'masterkey',
  organisationId: ORG,
  accessibleSubsidiaryIds: [A, B],
  categoryGrants: {},
};

let authorised = new Set<string>([A, B]);
/** What the uploader's authority root reaches, when it works in a company below it. */
let reached: Set<string> | null = null;
vi.mock('./current-reader', () => ({
  currentReader: vi.fn(async (_p: unknown, user: unknown) => user),
  // Its own locks and their order: current-reader.spec.ts.
  lockedReader: vi.fn(async (_tx: unknown, user: unknown) => user),
  rootCompanies: vi.fn(async () => reached),
}));
vi.mock('./entities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./entities')>()),
  loadRegister: vi.fn(async () => ({ entities: [], byKey: new Map() })),
  authorisedCompanies: vi.fn(() => authorised),
}));

interface StagedRow {
  id: string;
  subsidiaryId: string;
  locationId: string | null;
  fuel: string;
  usage: string;
  period_kind: 'monthly' | 'annual';
  year: number;
  month: number | null;
  quantity: string;
}

let n = 0;
const row = (subsidiaryId: string, locationId: string | null, fuel: string, usage: string, quantity: string, period: { year: number; month?: number }): StagedRow => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  subsidiaryId,
  locationId,
  fuel,
  usage,
  period_kind: period.month === undefined ? 'annual' : 'monthly',
  year: period.year,
  month: period.month ?? null,
  quantity,
});

const sqlOf = (strings: TemplateStringsArray | unknown) => (Array.isArray(strings) ? (strings as string[]).join('?') : String(strings));
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => errorCodeOf(e) ?? (e as { getStatus?: () => number }).getStatus?.());

function harness(staged: StagedRow[], options: { refuse?: (dto: Record<string, unknown>) => Error | undefined; upload?: Record<string, unknown> | null; treeBusy?: boolean } = {}) {
  const rows = staged.map((r) => ({ ...r, state: 'staged' as string, fuelBatchId: null as string | null, skipReason: null as string | null }));
  const batches: Array<Record<string, unknown>> = [];
  const records: Array<Record<string, unknown>> = [];
  const order: string[] = [];
  const audits: unknown[] = [];
  const live = () => rows.filter((r) => r.state === 'staged');
  const bulkRow = {
    // The seam's own grouping, over the rows still staged.
    groupBy: vi.fn(async () => {
      const groups = new Map<string, { subsidiaryId: string; locationId: string | null; _count: { _all: number }; _sum: { quantity: { toString: () => string } } }>();
      for (const r of live()) {
        const key = `${r.subsidiaryId}|${r.locationId}`;
        const g = groups.get(key) ?? { subsidiaryId: r.subsidiaryId, locationId: r.locationId, _count: { _all: 0 }, _sum: { quantity: { toString: () => '0' } } };
        g._count._all += 1;
        groups.set(key, g);
      }
      return [...groups.values()].sort((x, y) => (`${x.subsidiaryId}|${x.locationId}` < `${y.subsidiaryId}|${y.locationId}` ? -1 : 1));
    }),
    count: vi.fn(async () => live().length),
    findFirst: vi.fn(async ({ where }: { where: { subsidiaryId: { in: string[] } } }) => live().find((r) => where.subsidiaryId.in.includes(r.subsidiaryId)) ?? null),
  };
  const tx = {
    bulkRow,
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      if (sql.includes('FROM import_batches') && sql.includes('FOR NO KEY UPDATE')) { order.push('upload'); return [{ state: options.upload?.state ?? 'sent' }]; }
      if (sql.includes("skip_reason = 'outside_access'")) {
        const [ids] = values as [string[]];
        const hit = live().filter((r) => ids.includes(r.id));
        for (const r of hit) Object.assign(r, { state: 'skipped', skipReason: 'outside_access' });
        return [{ rows: hit.length, quantity: hit.length ? String(hit.reduce((s, r) => s + Number(r.quantity), 0)) : null }];
      }
      if (sql.includes("skip_reason = 'skipped_by_user'")) {
        const [, subsidiaryId, locationId] = values as [string, string, string | null];
        const hit = live().filter((r) => r.subsidiaryId === subsidiaryId && r.locationId === locationId);
        for (const r of hit) Object.assign(r, { state: 'skipped', skipReason: 'skipped_by_user' });
        return [{ rows: hit.length, quantity: hit.length ? String(hit.reduce((sum, r) => sum + Number(r.quantity), 0)) : null }];
      }
      if (sql.includes('pg_try_advisory_xact_lock_shared')) { order.push('hierarchy'); return [{ held: options.treeBusy !== true }]; }
      if (sql.includes('FROM bulk_rows') && sql.includes('FOR UPDATE')) {
        const [, subsidiaryId, locationId] = values;
        return live()
          .filter((r) => r.subsidiaryId === subsidiaryId && r.locationId === locationId)
          .map(({ id, fuel, usage, period_kind, year, month, quantity }) => ({ id, fuel, usage, period_kind, year, month, quantity }));
      }
      if (sql.includes('tonyai.fuel_batch_step')) order.push('declare');
      return [];
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      if (sql.includes('pg_advisory_xact_lock') && sql.includes('single_entry_period')) order.push('single-entry-year');
      else if (sql.includes('pg_advisory_xact_lock')) order.push('period');
      if (sql.includes("state = 'packaged'")) {
        const [batchId, ids] = values as [string, string[]];
        for (const r of rows) if (ids.includes(r.id) && r.state === 'staged') Object.assign(r, { state: 'packaged', fuelBatchId: batchId });
        order.push('rows-packaged');
      }
      return 1;
    }),
    fuelBatch: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        batches.push({ ...data, status: 'draft', submissionCount: 0, records: [] });
        order.push('package');
        return data;
      }),
      findMany: vi.fn(async () => batches.map((b) => ({ id: b.id, subsidiaryId: b.subsidiaryId, locationId: b.locationId, status: b.status, submissionCount: b.submissionCount, category: b.category, createdBy: b.createdBy }))),
    },
  };
  const prisma = {
    importBatch: {
      findFirst: vi.fn(async () =>
        options.upload === null ? null : { id: UPLOAD, organisationId: ORG, uploadedBy: UPLOADER, category: 'Mobile Combustion', state: 'sent', ...options.upload }),
      findUniqueOrThrow: vi.fn(async () => ({ status: live().length === 0 && batches.every((b) => b.submissionCount !== 0) ? 'completed' : 'processing' })),
    },
    bulkRow,
    fuelBatch: {
      count: vi.fn(async () => batches.filter((b) => b.status === 'draft' && b.submissionCount === 0).length),
    },
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      const before = batches.length;
      const snapshot = rows.map((r) => ({ ...r }));
      try {
        return await fn(tx);
      } catch (error) {
        // Rolled back: nothing of the entity is kept.
        batches.splice(before);
        rows.forEach((r, i) => Object.assign(r, snapshot[i]));
        records.splice(0, records.length, ...records.filter((rec) => batches.some((b) => b.id === rec.fuelBatchId)));
        throw error;
      }
    }),
  };
  const recordCores = {
    previewCreate: vi.fn(async () => ({ prepared: true })),
    createInTransaction: vi.fn(async (_tx: unknown, user: RequestUser, dto: Record<string, unknown>, _p: unknown, provenance: { fuelBatchId: string }) => {
      order.push('record');
      const refusal = options.refuse?.(dto);
      if (refusal) throw refusal;
      records.push({ ...dto, fuelBatchId: provenance.fuelBatchId, author: user.id });
    }),
    createRefusal: vi.fn((error: unknown) => error),
  };
  const audit = { record: vi.fn(async (...args: unknown[]) => void audits.push(args)) };
  const service = new BulkPackageFormationService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    recordCores as unknown as ActivityRecordsService,
  );
  return { service, rows, batches, records, audits, order, recordCores, prisma };
}

describe('package formation: one package per entity, one record per fuel, usage and period (task 9.6)', () => {
  it('forms a company, a location of it, road and off-road in one month, and a yearly file — each through the record cores', async () => {
    authorised = new Set([A, B]);
    const h = harness([
      // Company A, March 2025: diesel on the road twice, diesel off the road, petrol on the road.
      row(A, null, 'diesel', 'on_road', '100', { year: 2025, month: 3 }),
      row(A, null, 'diesel', 'on_road', '50.5', { year: 2025, month: 3 }),
      row(A, null, 'diesel', 'off_road', '30', { year: 2025, month: 3 }),
      row(A, null, 'petrol', 'on_road', '20', { year: 2025, month: 3 }),
      // A's location L, the same month: its own package.
      row(A, L, 'diesel', 'on_road', '10', { year: 2025, month: 3 }),
      // Company B, a file given the year 2025: one yearly record, never months.
      row(B, null, 'diesel', 'on_road', '700', { year: 2025 }),
      row(B, null, 'diesel', 'on_road', '500.25', { year: 2025 }),
    ]);
    const out = await h.service.formPackages(uploader, UPLOAD);

    expect(out).toMatchObject({ uploadId: UPLOAD, formed: 3, stagedRows: 0, refused: [], outsideAccess: { rows: 0, quantity: '0' }, unfinished: true });
    expect(h.batches.map((b) => [b.subsidiaryId, b.locationId, b.source, b.importBatchId, b.category, b.createdBy])).toEqual([
      // The seam's order: by company, then location, a company's own (no location) last.
      [A, L, 'bulk', UPLOAD, 'Mobile Combustion', UPLOADER],
      [A, null, 'bulk', UPLOAD, 'Mobile Combustion', UPLOADER],
      [B, null, 'bulk', UPLOAD, 'Mobile Combustion', UPLOADER],
    ]);
    // A provider batch's columns are never written for a package (fuel_batches_shape_check).
    for (const b of h.batches) expect(b).not.toHaveProperty('fuelAccountId');

    const recordsOf = (subsidiaryId: string, locationId: string | null) =>
      h.records
        .filter((r) => r.subsidiaryId === subsidiaryId && r.locationId === locationId)
        .map((r) => [r.activityType, r.reportingPeriod, r.periodValue, r.reportingYear, r.activityValue, r.activityUnit]);
    // Road and off-road in one month: two diesel records; petrol its own.
    expect(recordsOf(A, null)).toEqual([
      ['off_road_diesel', 'monthly', 'March', 2025, 30, 'litres'],
      ['on_road_diesel', 'monthly', 'March', 2025, 150.5, 'litres'],
      ['on_road_petrol', 'monthly', 'March', 2025, 20, 'litres'],
    ]);
    expect(recordsOf(A, L)).toEqual([['on_road_diesel', 'monthly', 'March', 2025, 10, 'litres']]);
    // The yearly file: one yearly record for 2025, the rows' sum.
    expect(recordsOf(B, null)).toEqual([['on_road_diesel', 'annual', 'Annual', 2025, 1200.25, 'litres']]);
    // Every record in its own package, written by the uploader, in Mobile Combustion.
    for (const r of h.records) {
      const batch = h.batches.find((b) => b.id === r.fuelBatchId)!;
      expect([r.subsidiaryId, r.locationId, r.category, r.author]).toEqual([batch.subsidiaryId, batch.locationId, 'Mobile Combustion', UPLOADER]);
    }
    expect(h.recordCores.previewCreate).toHaveBeenCalledTimes(5);
    // Every row packaged into its entity's package.
    expect(h.rows.every((r) => r.state === 'packaged')).toBe(true);
    for (const r of h.rows) {
      const batch = h.batches.find((b) => b.id === r.fuelBatchId)!;
      expect([batch.subsidiaryId, batch.locationId]).toEqual([r.subsidiaryId, r.locationId]);
    }
    expect(out.packages.map((p) => [p.subsidiaryId, p.locationId, p.status])).toEqual([
      [A, L, 'draft'],
      [A, null, 'draft'],
      [B, null, 'draft'],
    ]);
  });

  it('declares the package and takes the periods and single-entry years before the first record, and marks the rows after the last', async () => {
    authorised = new Set([A]);
    const h = harness([row(A, null, 'diesel', 'on_road', '1', { year: 2025, month: 12 }), row(A, null, 'diesel', 'on_road', '1', { year: 2026, month: 1 })]);
    await h.service.formPackages(uploader, UPLOAD);
    const firstRecord = h.order.indexOf('record');
    expect(h.order.indexOf('declare')).toBeLessThan(h.order.indexOf('package'));
    expect(h.order.lastIndexOf('period')).toBeLessThan(firstRecord);
    expect(h.order.filter((o) => o === 'single-entry-year')).toHaveLength(2);
    expect(h.order.lastIndexOf('single-entry-year')).toBeLessThan(firstRecord);
    expect(h.order.indexOf('rows-packaged')).toBeGreaterThan(h.order.lastIndexOf('record'));
  });

  it('audits each package with counts and totals only — no plate, product or name', async () => {
    authorised = new Set([A]);
    const h = harness([row(A, null, 'diesel', 'on_road', '12.5', { year: 2025, month: 3 })]);
    await h.service.formPackages(uploader, UPLOAD);
    expect(h.audits).toHaveLength(1);
    const [, entry] = h.audits[0] as [unknown, { action: string; entity: string; diff: { fuelPackage: Record<string, unknown> } }];
    expect(entry).toMatchObject({ action: 'create', entity: 'fuel_batch' });
    expect(entry.diff.fuelPackage).toEqual({ importId: UPLOAD, subsidiaryId: A, locationId: null, rows: 1, quantity: '12.5', records: 1 });
  });
});

describe('package formation: the uploader’s authority judged again (design D10)', () => {
  it('forms no package for a company no longer in the uploader’s authority; its rows are skipped as outside_access', async () => {
    authorised = new Set([A]);
    const h = harness([row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 }), row(B, null, 'diesel', 'on_road', '7.5', { year: 2025, month: 3 })]);
    const out = await h.service.formPackages(uploader, UPLOAD);
    expect(h.batches.map((b) => b.subsidiaryId)).toEqual([A]);
    expect(h.rows.find((r) => r.subsidiaryId === B)).toMatchObject({ state: 'skipped', skipReason: 'outside_access', fuelBatchId: null });
    expect(out.outsideAccess).toEqual({ rows: 1, quantity: '7.5' });
    expect(h.records.every((r) => r.subsidiaryId === A)).toBe(true);
  });

  it.each([
    ['a grant withdrawn', CategoryNotGrantedError], ['the category given to a central reporter (Codex round 4, F37)', CategoryEnteredByCentralReporterError],
  ] as const)('%s after A’s package is formed: A’s package stays, B’s rows are skipped (central-reporting spec)', async (_what, Refusal) => {
    authorised = new Set([A, B]);
    // The record core's own re-read under lock refuses B: the withdrawal committed after the step's re-read.
    const h = harness(
      [row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 }), row(B, null, 'diesel', 'on_road', '5', { year: 2025, month: 3 })],
      { refuse: (dto) => {
        if (dto.subsidiaryId !== B) return undefined;
        authorised = new Set([A]);
        return new Refusal('Mobile Combustion');
      } },
    );
    const out = await h.service.formPackages(uploader, UPLOAD);
    expect(h.batches.map((b) => b.subsidiaryId)).toEqual([A]);
    expect(h.rows.find((r) => r.subsidiaryId === A)).toMatchObject({ state: 'packaged' });
    expect(h.rows.find((r) => r.subsidiaryId === B)).toMatchObject({ state: 'skipped', skipReason: 'outside_access' });
    expect(out).toMatchObject({ formed: 1, outsideAccess: { rows: 1, quantity: '5' }, refused: [], stagedRows: 0 });
  });

  it('a refusal of the record path keeps nothing of the entity and leaves its rows staged for the resumed step', async () => {
    authorised = new Set([A, B]);
    let locked = true;
    const h = harness(
      [row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 }), row(B, null, 'diesel', 'on_road', '5', { year: 2025, month: 3 })],
      { refuse: (dto) => (locked && dto.subsidiaryId === B ? new PeriodLockedError('locked', { periodValue: 'March', reportingYear: 2025 }) : undefined) },
    );
    const first = await h.service.formPackages(uploader, UPLOAD);
    expect(first).toMatchObject({ formed: 1, stagedRows: 1, unfinished: true, refused: [{ subsidiaryId: B, locationId: null, rows: 1, code: 'period_locked' }] });
    expect(h.batches.map((b) => b.subsidiaryId)).toEqual([A]);
    expect(h.rows.find((r) => r.subsidiaryId === B)).toMatchObject({ state: 'staged', fuelBatchId: null });

    // The period unlocked, the step resumed: only B's package is formed; A's is neither repeated nor changed.
    locked = false;
    const aPackage = { ...h.batches[0] };
    const second = await h.service.formPackages(uploader, UPLOAD);
    expect(second).toMatchObject({ formed: 1, stagedRows: 0, refused: [] });
    expect(h.batches.map((b) => b.subsidiaryId)).toEqual([A, B]);
    expect(h.batches[0]).toEqual(aPackage);
    expect(h.records.filter((r) => r.subsidiaryId === A)).toHaveLength(1);
  });

  it('a step repeated with nothing staged forms nothing', async () => {
    authorised = new Set([A]);
    const h = harness([row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 })]);
    await h.service.formPackages(uploader, UPLOAD);
    const again = await h.service.formPackages(uploader, UPLOAD);
    expect(again).toMatchObject({ formed: 0, stagedRows: 0, refused: [] });
    expect(again.packages).toHaveLength(1);
    expect(h.batches).toHaveLength(1);
  });
});

describe('package formation: who forms', () => {
  it('only the uploader: another reader of the upload is refused; another organisation’s upload answers as unknown', async () => {
    const h = harness([row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 })], { upload: { uploadedBy: '00000000-0000-4000-8000-0000000000f2' } });
    expect(await codeOf(h.service.formPackages(uploader, UPLOAD))).toBe(403);
    const auditor = { ...uploader, role: 'auditor' as const };
    expect(await codeOf(harness([], {}).service.formPackages(auditor, UPLOAD))).toBe(403);
    expect(await codeOf(harness([], { upload: null }).service.formPackages(uploader, UPLOAD))).toBe('bulk_upload_not_found');
    expect(h.batches).toHaveLength(0);
  });
});

describe('the upload\'s membership (security review 11.3, F2)', () => {
  // A person who uploaded under the central reporter membership, now acting
  // under its company role in A: the rows would be judged by another authority.
  const asCompany: RequestUser = {
    ...uploader,
    role: 'standard_user',
    accessibleSubsidiaryIds: [A],
    categoryGrants: { [A]: ['Mobile Combustion'] },
    membership: { kind: 'company', subsidiaryId: A, authorityRootId: A },
  };
  const asReporter: RequestUser = { ...asCompany, accessibleSubsidiaryIds: [A, B], categoryGrants: { [A]: ['Mobile Combustion'], [B]: ['Mobile Combustion'] }, membership: { kind: 'central_reporter' } };

  it('forms and releases nothing under another membership of the uploader: 409, every row still staged', async () => {
    const h = harness([row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 }), row(B, null, 'diesel', 'on_road', '4', { year: 2025, month: 3 })], {
      upload: { membershipKey: 'central_reporter' },
    });
    expect(await codeOf(h.service.formPackages(asCompany, UPLOAD))).toBe('bulk_upload_other_membership');
    expect(await codeOf(h.service.releaseStaged(asCompany, UPLOAD, { subsidiaryId: A, locationId: null }))).toBe('bulk_upload_other_membership');
    // A masterkey's key is null: it is not the reporter's membership either.
    expect(await codeOf(h.service.formPackages(uploader, UPLOAD))).toBe('bulk_upload_other_membership');
    expect(h.rows.map((r) => r.state)).toEqual(['staged', 'staged']);
    expect(h.batches).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
  });

  it('forms under the membership the upload was made under, and an upload from before the key was kept under any', async () => {
    const h = harness([row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 })], { upload: { membershipKey: 'central_reporter' } });
    expect((await h.service.formPackages(asReporter, UPLOAD)).formed).toBe(1);
    const legacy = harness([row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 })], { upload: { membershipKey: null } });
    expect((await legacy.service.formPackages(asCompany, UPLOAD)).formed).toBe(1);
  });
});

describe('an upload continued under a company below its authority root (LP4-10, change 01)', () => {
  const R = '00000000-0000-4000-8000-0000000000e1';
  const OUTSIDE = '00000000-0000-4000-8000-0000000000e2';
  // Assigned to R, working in A; B is A's sibling under R.
  const inA: RequestUser = { ...uploader, role: 'super_admin', accessibleSubsidiaryIds: [A], membership: { kind: 'company', subsidiaryId: A, authorityRootId: R } };
  const upload = { upload: { membershipKey: R } };
  const diesel = (company: string) => row(company, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 });
  const under = (root: string[] | null) => {
    authorised = new Set([A]);
    reached = root && new Set(root);
  };
  afterEach(() => { reached = null; authorised = new Set([A, B]); });

  it('covered: every staged row is of the selected company, and its package is formed', async () => {
    under([R, A, B]);
    const h = harness([diesel(A)], upload);
    expect(await h.service.formPackages(inA, UPLOAD)).toMatchObject({ formed: 1, refused: [], stagedRows: 0 });
  });

  it('not covered: formation and release are refused before the first group, every row still staged', async () => {
    under([R, A, B]);
    const h = harness([diesel(A), diesel(B)], upload);
    expect(await codeOf(h.service.formPackages(inA, UPLOAD))).toBe('bulk_upload_outside_selected_company');
    for (const subsidiaryId of [A, B]) {
      expect(await codeOf(h.service.releaseStaged(inA, UPLOAD, { subsidiaryId, locationId: null }))).toBe('bulk_upload_outside_selected_company');
    }
    expect(h.rows.map((r) => r.state)).toEqual(['staged', 'staged']);
    expect([h.batches.length, h.audits.length]).toEqual([0, 0]);
  });

  it('a failed read of the root is an error, never a lost assignment: nothing is skipped', async () => {
    under([R, A, B]);
    const down = new Error('pool timeout');
    const before = harness([diesel(A), diesel(B)], upload);
    vi.mocked(rootCompanies).mockRejectedValueOnce(down);
    await expect(before.service.formPackages(inA, UPLOAD)).rejects.toBe(down);
    expect(before.rows.map((r) => r.state)).toEqual(['staged', 'staged']);

    const during = harness([diesel(A)], {
      ...upload,
      refuse: () => { vi.mocked(rootCompanies).mockRejectedValueOnce(down); return new ResourceNotFoundError('subsidiary_not_found'); },
    });
    await expect(during.service.formPackages(inA, UPLOAD)).rejects.toBe(down);
    expect(during.rows.map((r) => r.state)).toEqual(['staged']);
  });

  it('a release holds the upload, then the uploader, before it judges the rows', async () => {
    under([R, A, B]);
    const covered = harness([diesel(A)], upload);
    vi.mocked(lockedReader).mockImplementationOnce(async (_tx, user) => { covered.order.push('uploader'); return user; });
    expect((await covered.service.releaseStaged(inA, UPLOAD, { subsidiaryId: A, locationId: null })).released.rows).toBe(1);
    expect(covered.order).toEqual(['upload', 'uploader']);

    // The assignment withdrawn after the guard, or a move under way.
    for (const [error, told] of [[new ForbiddenException(), 403], [new AccessChangedError(), 'access_changed']] as const) {
      const h = harness([diesel(A)], upload);
      vi.mocked(lockedReader).mockRejectedValueOnce(error);
      expect(await codeOf(h.service.releaseStaged(inA, UPLOAD, { subsidiaryId: A, locationId: null }))).toBe(told);
      expect([h.rows[0]!.state, h.audits.length]).toEqual(['staged', 0]);
    }
  });

  it('releases nothing of an upload not sent yet', async () => {
    under([R, A, B]);
    const h = harness([diesel(A)], { upload: { ...upload.upload, state: 'draft' } });
    expect((await h.service.releaseStaged(inA, UPLOAD, { subsidiaryId: A, locationId: null })).released).toEqual({ rows: 0, quantity: '0' });
    expect([h.rows[0]!.state, h.audits.length]).toEqual(['staged', 0]);
  });

  it('two entities of one company, refused for two reasons: each keeps its own', async () => {
    authorised = new Set([A]);
    const at = (locationId: string | null) => row(A, locationId, 'diesel', 'on_road', '10', { year: 2025, month: 3 });
    const h = harness([at(null), at(L), at(L)], {
      refuse: (dto) => (dto.locationId === L ? new PeriodLockedError('locked', { periodValue: 'March', reportingYear: 2025 }) : new AccessChangedError()),
    });
    const { refused } = await h.service.formPackages(uploader, UPLOAD);
    expect(refused).toHaveLength(2);
    expect(refused).toEqual(expect.arrayContaining([
      { subsidiaryId: A, locationId: null, rows: 1, code: 'access_changed' }, { subsidiaryId: A, locationId: L, rows: 2, code: 'period_locked' },
    ]));
  });

  it('an entity refused for a reason of its own ends nothing: the ones after it are formed (Codex round 3, F24)', async () => {
    authorised = new Set([A, B]);
    const h = harness([diesel(A), diesel(B)], { refuse: (dto) => (dto.subsidiaryId === A ? new PeriodLockedError('locked', { periodValue: 'March', reportingYear: 2025 }) : undefined) });
    expect(await h.service.formPackages(uploader, UPLOAD)).toMatchObject({ formed: 1, stagedRows: 1, refused: [{ subsidiaryId: A, code: 'period_locked' }] });
  });

  it('the step ended by a company that left the branch: every entity left is told so, one refused before for a reason of its own too (D-20261230-08; Codex round 5, F39)', async () => {
    const [D, E, F] = ['f3', 'f4', 'f5'].map((end) => `00000000-0000-4000-8000-0000000000${end}`) as [string, string, string];
    // The company refused before is the one that moves, or the one whose turn it is.
    for (const gone of [E, F]) {
      under([R, A, D, E, F]);
      authorised = new Set([D, E, F]);
      const h = harness([diesel(D), diesel(E), diesel(E), diesel(F)], {
        ...upload,
        refuse: (dto) => (dto.subsidiaryId === E ? new PeriodLockedError('locked', { periodValue: 'March', reportingYear: 2025 }) : undefined),
      });
      const reads = [[D, E, F], [D, E, F], [D, E, F].filter((id) => id !== gone)];
      for (const accessibleSubsidiaryIds of reads) vi.mocked(lockedReader).mockImplementationOnce(async (_tx, user) => ({ ...user, accessibleSubsidiaryIds }));
      const out = await h.service.formPackages({ ...inA, accessibleSubsidiaryIds: [D, E, F] }, UPLOAD);
      expect([out.formed, out.stagedRows]).toEqual([1, 3]);
      expect(out.refused).toEqual([
        { subsidiaryId: E, locationId: null, rows: 2, code: 'bulk_upload_outside_selected_company' },
        { subsidiaryId: F, locationId: null, rows: 1, code: 'bulk_upload_outside_selected_company' },
      ]);
      expect(h.rows.map((r) => r.state)).toEqual(['packaged', 'staged', 'staged', 'staged']);
    }
  });

  it('a company outside the root as well keeps the permanent skip', async () => {
    under([R, A, B]);
    const h = harness([diesel(A), diesel(OUTSIDE)], upload);
    expect(await h.service.formPackages(inA, UPLOAD)).toMatchObject({ formed: 1, outsideAccess: { rows: 1 } });
    expect(h.rows.map((r) => r.skipReason)).toEqual([null, 'outside_access']);
  });

  it.each([
    ['still below the root: the step is refused, its rows staged for one there', [R, A, B], [], 'staged', null, 'bulk_upload_outside_selected_company'],
    ['outside the root as well: skipped', [R, B], [], 'skipped', 'outside_access', []],
    ['and back before the skip: its rows wait', [R, A, B], [A], 'staged', null, ['access_changed']],
  ] as const)('a company moved out while its package is formed, %s', async (_label, root, selected, state, skipReason, codes) => {
    under([R, A, B]);
    const h = harness([diesel(A)], {
      ...upload,
      refuse: () => { reached = new Set(root); authorised = new Set(selected); return new ResourceNotFoundError('subsidiary_not_found'); },
    });
    // At the package A is still in the selected branch; at the skip it is there again, or outside it.
    vi.mocked(lockedReader).mockImplementationOnce(async (_tx, user) => user)
      .mockImplementationOnce(async (_tx, user) => ({ ...user, accessibleSubsidiaryIds: [...selected] }));
    const out = await h.service.formPackages(inA, UPLOAD).then((r) => r.refused.map((g) => g.code), (error: unknown) => errorCodeOf(error));
    expect(out).toEqual(codes);
    expect(h.rows[0]).toMatchObject({ state, skipReason });
    expect(h.batches).toHaveLength(0);
  });

  it('the root assignment withdrawn, or the read failed, while a package is formed: the step is refused and nothing is skipped', async () => {
    const down = new Error('pool timeout');
    // Before the package is formed, and before its rows are skipped.
    for (const [error, atSkip] of [[new ForbiddenException(), false], [new ForbiddenException(), true], [down, true]] as const) {
      under([R, A, B]);
      const h = harness([diesel(A)], { ...upload, refuse: () => new ResourceNotFoundError('subsidiary_not_found') });
      if (atSkip) vi.mocked(lockedReader).mockImplementationOnce(async (_tx, user) => user);
      vi.mocked(lockedReader).mockRejectedValueOnce(error);
      await expect(h.service.formPackages(inA, UPLOAD)).rejects.toBe(error);
      expect([h.rows[0]!.state, h.batches.length]).toEqual(['staged', 0]);
    }
  });

  it('a move under way at the skip leaves the rows staged', async () => {
    under([R, A]);
    const h = harness([diesel(A), diesel(OUTSIDE)], { ...upload, treeBusy: true });
    expect(await h.service.formPackages(inA, UPLOAD)).toMatchObject({ formed: 1, refused: [{ subsidiaryId: OUTSIDE, code: 'access_changed' }] });
    expect(h.rows.map((r) => r.state)).toEqual(['packaged', 'staged']);
  });

  it('names only the packages the uploader may open now, and counts them all', async () => {
    under([R, A]);
    const h = harness([diesel(A)], upload);
    h.batches.push({ id: 'b-other', subsidiaryId: B, locationId: null, status: 'draft', submissionCount: 0, category: 'Mobile Combustion', createdBy: UPLOADER });
    const out = await h.service.formPackages(inA, UPLOAD);
    expect(out.packages.map((p) => p.subsidiaryId)).toEqual([A]);
    // The role at the root lowered since (the upload's key is still the root's),
    // or an upload from before the key was kept, continued under a company role.
    const lowered: RequestUser = { ...inA, role: 'standard_user', categoryGrants: { [A]: ['Electricity'] }, membership: { kind: 'company', subsidiaryId: A, authorityRootId: A } };
    const own = h.batches.find((b) => b.subsidiaryId === A)!;
    for (const membershipKey of [A, null]) {
      const kept = harness([], { upload: { membershipKey } });
      kept.batches.push(...h.batches, { ...own, id: 'b-another', createdBy: '00000000-0000-4000-8000-0000000000f2' });
      const read = await kept.service.formPackages(lowered, UPLOAD);
      // Its own package of A: not B's, nor another author's in a category it does not hold.
      expect(read.packages.map((p) => p.fuelBatchId)).toEqual([own.id]);
      expect(read.unfinished).toBe(true);
    }
  });
});

describe('releasing staged rows (owner decision 2026-12-01)', () => {
  it('skips only the named entity\'s staged rows as skipped_by_user, audited, and answers whether work remains', async () => {
    const h = harness([
      row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 }),
      row(A, null, 'diesel', 'on_road', '5', { year: 2025, month: 4 }),
      row(B, null, 'petrol', 'on_road', '7', { year: 2025, month: 3 }),
    ]);
    const first = await h.service.releaseStaged(uploader, UPLOAD, { subsidiaryId: A, locationId: null });
    expect(first).toEqual({ uploadId: UPLOAD, released: { rows: 2, quantity: '15' }, unfinished: true });
    expect(h.rows.map((r) => [r.subsidiaryId, r.state, r.skipReason])).toEqual([
      [A, 'skipped', 'skipped_by_user'],
      [A, 'skipped', 'skipped_by_user'],
      [B, 'staged', null],
    ]);
    expect(h.audits).toHaveLength(1);
    const last = await h.service.releaseStaged(uploader, UPLOAD, { subsidiaryId: B, locationId: null });
    expect(last.unfinished).toBe(false);
    // Nothing left to release: no audit row.
    const none = await h.service.releaseStaged(uploader, UPLOAD, { subsidiaryId: B, locationId: null });
    expect(none.released).toEqual({ rows: 0, quantity: '0' });
    expect(h.audits).toHaveLength(2);
  });

  it('only the uploader; another organisation\'s upload answers as unknown', async () => {
    const h = harness([row(A, null, 'diesel', 'on_road', '10', { year: 2025, month: 3 })], { upload: { uploadedBy: '00000000-0000-4000-8000-0000000000f2' } });
    expect(await codeOf(h.service.releaseStaged(uploader, UPLOAD, { subsidiaryId: A, locationId: null }))).toBe(403);
    expect(await codeOf(harness([], { upload: null }).service.releaseStaged(uploader, UPLOAD, { subsidiaryId: A, locationId: null }))).toBe('bulk_upload_not_found');
    expect(h.rows[0]!.state).toBe('staged');
  });
});

describe('recordSums', () => {
  it('keeps a yearly row out of the year’s months and refuses a row the category does not take', () => {
    const sums = recordSums([
      { fuel: 'diesel', usage: 'on_road', period_kind: 'annual', year: 2025, month: null, quantity: '5' },
      { fuel: 'diesel', usage: 'on_road', period_kind: 'monthly', year: 2025, month: 1, quantity: '2' },
    ]);
    expect(sums.map((s) => [s.annual, s.month, s.quantities])).toEqual([
      [false, 1, ['2']],
      [true, null, ['5']],
    ]);
    expect(() => recordSums([{ fuel: 'lpg', usage: 'off_road', period_kind: 'monthly', year: 2025, month: 1, quantity: '1' }])).toThrow();
    expect(() => recordSums([{ fuel: 'coal', usage: 'on_road', period_kind: 'monthly', year: 2025, month: 1, quantity: '1' }])).toThrow();
  });
});
