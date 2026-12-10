import { undeclaredInventoryWhere } from '../../test/fixtures/company-declaration';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import ExcelJS from 'exceljs';
import puppeteer from 'puppeteer';
import { ReportsService } from './reports.service';
import { PdfRenderer } from '../common/pdf-renderer';
import { buildReportHtml } from './report-html';
import {
  activityTypeLabel,
  BODY_COLUMNS,
  DISCLOSURE_COLUMNS,
  MARKED_WITHOUT_DISCLOSURE,
  csvHeader,
  csvLedgerRow,
  csvWithdrawnRow,
  pdfClass,
  pdfLedgerHeadRow,
  pdfLedgerRow,
  pdfWithdrawnHeadRow,
  pdfWithdrawnRow,
  excelLedgerHeader,
  excelWithdrawnHeader,
  excelWithdrawnRow,
  excelWithdrawnTotalRow,
  excelLedgerRow,
} from './report-columns';
import type { ReportLedgerRow, ReportWithdrawnRow } from './report-data';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestUser } from '../auth/auth.types';
import type { ReportQueryDto } from './dto/report-query.dto';
import type { ActivityRecordStatus, ReportingContext } from '@tonyai/shared-types';
import { COUNTED_STATUSES } from '@tonyai/shared-types';

import { AuditService } from '../audit/audit.service';

/**
 * Audit writes go through the shared AuditService. A single shared spy lets the
 * specs assert WHAT was audited; the row shape it stamps (actor role +
 * organisation) is covered by audit.service.spec.ts.
 */
/**
 * A stubbed browser — not a launched one.
 *
 * The rule this module has always followed is "never launch Chromium in a unit
 * test", and it stands. But it left `generatePdf` with NO unit coverage at all,
 * so the PDF path could log a zero into the append-only generation log — the
 * one place a report's restatement count survives — with the suite green and
 * the E2E, which only checks that bytes arrive, none the wiser. Stubbing the
 * launch pins what the PDF path DOES without paying for what it renders with.
 */
const pdfPage = {
  setJavaScriptEnabled: vi.fn(async () => undefined),
  setRequestInterception: vi.fn(async () => undefined),
  on: vi.fn(),
  setContent: vi.fn(),
  createPDFStream: vi.fn(async () => new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('%PDF-1.4 stub')); controller.close(); } })),
  close: vi.fn(async () => undefined),
};
vi.mock('puppeteer', () => ({
  TimeoutError: class extends Error {},
  default: {
    launch: vi.fn(async () => ({
      connected: true,
      version: vi.fn(async () => 'HeadlessChrome/stub'),
      newPage: vi.fn(async () => pdfPage),
      close: vi.fn(),
    })),
  },
}));

const audit = { record: vi.fn() };
const auditMock = () => audit as unknown as AuditService;

const now = new Date('2026-01-01T00:00:00.000Z');


/** The `<th>` labels of the table under a given `<h2>`, in document order.
 *  Module scope because two blocks read it: the column-order goldens, and the
 *  cell-binding assertions that zip these against the row beneath them. */
function headersUnder(html: string, heading: string): string[] {
  const start = html.indexOf(`<h2>${heading}</h2>`);
  expect(start).toBeGreaterThan(-1);
  const thead = html.slice(start, html.indexOf('</thead>', start));
  // `<th(?:\s…)?>` and not `<th[^>]*>`: the latter also matches the opening
  // `<thead>`, which swallows the first real header.
  return [...thead.matchAll(/<th(?:\s[^>]*)?>([\s\S]*?)<\/th>/g)].map((m) => m[1]);
}

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rec-1',
    subsidiaryId: 'sub-1',
    locationId: null,
    reportingYear: 2024,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category: 'Electricity',
    scope: 2,
    status: 'approved',
    activityValue: 1000,
    activityUnit: 'kWh',
    input: null,
    calculation: {
      tCo2e: 0.44,
      factorId: 'f-1',
      factorValue: 0.44,
      factorUnit: 'kgCO2e/kWh',
      methodology: 'location-based',
      source: 'demo',
      version: '2024.1',
      geographyCode: 'TR',
    },
    createdBy: 'admin-1',
    anomalyFlag: false,
    // Defaulted to an EVALUATED verdict, the common case for a committed record
    // with a figure. Left undefined these read as "the rule never ran", which
    // silently turns every fixture in the file into a not-evaluated record.
    anomalyBaselinePriorCount: 3,
    anomalyBaselineTCo2e: 10,
    varianceReason: null,
    // Always present on a row Prisma returns — null for a company-level record
    // that was never withdrawn, which is the overwhelmingly common case.
    location: null,
    voidReason: null,
    voidedAt: null,
    voidedBy: null,
    evidenceLinks: [{ evidence: { id: 'ev-jan', fileName: 'invoice-jan.pdf', _count: { links: 1 } } }],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/**
 * A report reads in ONE REPEATABLE READ snapshot (LP4-03 K2): `$transaction`
 * hands the callback a client without `$transaction` (an interactive
 * transaction's), whose `$queryRaw` answers the isolation check and the clock.
 * Every model mock is the SAME object on both, so a test that stubs
 * `prisma.activityRecord.findMany` stubs what the snapshot reads.
 */
function createPrismaMock() {
  const tx = createTxMock();
  return Object.assign(Object.create(null) as Record<string, never>, tx, {
    $transaction: vi.fn(async (read: (client: typeof tx) => Promise<unknown>, options?: unknown) => {
      void options;
      return read(tx);
    }),
  }) as typeof tx & { $transaction: ReturnType<typeof vi.fn> };
}

function createTxMock() {
  return {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) =>
      strings.join('').includes('transaction_isolation') ? [{ isolation: 'repeatable read' }] : [{ at: '2026-10-24 12:00' }]),
    profile: { findUnique: vi.fn().mockResolvedValue({ language: 'en' }) },
    boundaryDeclaration: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue(null) },
    inventoryBoundary: { findFirst: vi.fn().mockResolvedValue(null) },
    activityRecord: {
      groupBy: vi.fn().mockResolvedValue([]),
      findMany: vi.fn().mockResolvedValue([]),
      // inc28-fuel-bulk D17: the card-fuel attribution's count; none unless a case says so.
      count: vi.fn().mockResolvedValue(0),
    },
    organisation: {
      findUnique: vi.fn().mockResolvedValue({ legalName: 'TonyAI Holding Ltd.', tradingName: 'TonyAI Holding' }),
    },
    subsidiary: {
      // The names of the selection; the associates' read (inc26-group-tree)
      // finds none unless a case says so.
      findMany: vi.fn(async (args?: { where?: { control?: string } }): Promise<{ id?: string; legalName: string; tradingName: string | null }[]> =>
        args?.where?.control === 'associate'
          ? []
          : [
              { id: 'sub-1', legalName: 'Energy Legal', tradingName: 'Energy' },
              { id: 'sub-2', legalName: 'Gas Legal', tradingName: 'Gas' },
            ]),
    },
    auditLog: { create: vi.fn() },
    activityRecordEvidence: { findMany: vi.fn().mockResolvedValue([]) },
    // The releases a report's figures rest on, as they stand now (LP3-03).
    factorRelease: { findMany: vi.fn().mockResolvedValue([]) },
  };
}
type PrismaMock = ReturnType<typeof createPrismaMock>;

/**
 * Answer `findMany` the way the database does: by status.
 *
 * `assemble` runs two reads — the committed ledger and the withdrawn set — and
 * a mock that returns one array to both makes every approved record show up as
 * withdrawn as well. That is not a harmless fixture detail: the PDF's
 * "withdrawn" section would then be exercised by tests that never voided
 * anything, and a writer that leaked voided rows into the ledger would look
 * correct here.
 */
function stubRecords(prisma: PrismaMock, records: Record<string, unknown>[]): void {
  prisma.activityRecordEvidence.findMany.mockImplementation(async (args) =>
    records.filter((r) => args.where.activityRecordId.in.includes(r.id))
      .flatMap((r) => ((r.evidenceLinks ?? []) as Array<{ evidence: unknown }>)
        .map((link) => ({ activityRecordId: r.id, evidence: link.evidence }))));
  prisma.activityRecord.findMany.mockImplementation((args: unknown) => {
    const q = args as {
      where?: { status?: { in?: string[] }; subsidiaryId?: string | { in: string[] }; reportingYear?: number; scope?: number | { in: number[] }; category?: string };
      include?: { evidenceLinks?: unknown; location?: unknown };
    };
    const wanted = q?.where?.status?.in ?? [];
    const include = q?.include ?? {};
    return Promise.resolve(
      records
        .filter((r) => wanted.includes(r.status as string))
        .filter((r) => {
          const where = q.where!;
          const ids = typeof where.subsidiaryId === 'string' ? [where.subsidiaryId] : where.subsidiaryId?.in;
          return (!ids || ids.includes(r.subsidiaryId as string)) &&
            (where.reportingYear === undefined || r.reportingYear === where.reportingYear) &&
            (where.scope === undefined || (typeof where.scope === 'number' ? r.scope === where.scope : where.scope.in.includes(r.scope as number))) &&
            (where.category === undefined || r.category === where.category);
        })
        .map((r) => ({
          ...r,
          // Prisma hands back a relation only when the query ASKED for it.
          // Returning it regardless made both includes untestable: deleting
          // `location: { select: { name: true } }` from the query — which turns
          // every row in every export into "Whole subsidiary" — killed nothing in
          // 657 tests, and the same held for the evidence relation, under a
          // spec named "truthful evidence counts".
          evidenceLinks: include.evidenceLinks ? r.evidenceLinks : undefined,
          location: include.location ? r.location : undefined,
        })),
    );
  });
}

const admin: RequestUser = {
  id: 'admin-1',
  email: 'admin@tonyai.local',
  fullName: 'Admin User',
  role: 'masterkey',
  organisationId: 'org-1',
  accessibleSubsidiaryIds: ['sub-1', 'sub-2'],
} as RequestUser;

const q: ReportQueryDto = {
  template: 'ghg_protocol_detail',
  year: 2024,
} as ReportQueryDto;

describe('ReportsService', () => {
  let prisma: PrismaMock;
  let service: ReportsService;

  beforeEach(() => {

    audit.record.mockClear();
    prisma = createPrismaMock();
    service = new ReportsService(
      prisma as unknown as PrismaService,
      auditMock(),
      new PdfRenderer(),
    );
  });

  it('uses one context for metadata, summary, both ledgers, appendices, artifact labels and audit', async () => {
    const context: ReportingContext = { year: 2024, subsidiaryId: 'sub-1', scope: 2, category: 'Electricity' };
    const selected = { ...q, ...context, includeEvidenceSummary: true };
    const records = [
      makeRecord({ id: 'selected' }),
      makeRecord({ id: 'withdrawn', periodValue: 'February', status: 'voided', voidedAt: now, voidReason: 'Correction', voidedBy: 'admin-1' }),
      makeRecord({ id: 'other-year', reportingYear: 2023 }),
      makeRecord({ id: 'other-subsidiary', subsidiaryId: 'sub-2' }),
      makeRecord({ id: 'foreign', subsidiaryId: 'foreign' }),
      makeRecord({ id: 'other-category', category: 'Fuel', scope: 1,
        calculation: { ...makeRecord().calculation, factorId: 'excluded-factor', source: 'excluded-source' },
        evidenceLinks: [{ evidence: { id: 'excluded-evidence', fileName: 'excluded.pdf', _count: { links: 1 } } }],
      }),
      makeRecord({ id: 'other-withdrawal', category: 'Fuel', scope: 1, status: 'voided' }),
    ];
    stubRecords(prisma, records);
    prisma.activityRecord.groupBy.mockResolvedValue([
      { status: 'approved', _count: { _all: 1 } }, { status: 'voided', _count: { _all: 1 } },
    ]);
    const data = await service.assemble(admin, selected);
    expect(data.context).toEqual(context);
    expect(prisma.subsidiary.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['sub-1'] } }, select: { id: true, legalName: true, tradingName: true },
    });
    expect(data.records.map((row) => row.periodValue)).toEqual(['January']);
    expect(data.withdrawn.map((row) => row.periodValue)).toEqual(['February']);
    expect(data.summary.recordCount).toBe(1);
    expect(data.summary.totals.total).toBe(0.44);
    expect(data.withdrawnTotals.count).toBe(1);
    expect(data.evidenceSummary).toHaveLength(1);
    expect(data.evidenceSummary.flatMap((row) => row.fileNames)).toEqual(['invoice-jan.pdf']);
    expect(data.factors.map((factor) => factor.source)).not.toContain('excluded-source');
    expect(prisma.activityRecord.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      // The caller's record scope rides along (a masterkey's is its companies).
      where: { subsidiaryId: { in: ['sub-1'] }, reportingYear: 2024, scope: 2, category: 'Electricity', AND: [{ subsidiaryId: { in: ['sub-1', 'sub-2'] } }, undeclaredInventoryWhere] },
    }));
    for (const [args] of prisma.activityRecord.findMany.mock.calls) {
      expect(args.where).toMatchObject({ reportingYear: 2024, scope: 2, category: 'Electricity' });
    }
    const html = buildReportHtml(data);
    expect(html).toContain('Scope filter: Scope 2');
    expect(html).toContain('Category filter: Electricity');
    expect(html).toContain('Subsidiary filter: Energy');
    // Scope 2 is location-based, and says no market-based figure exists (D08, LP4-02 PR5).
    expect(html).toContain('Scope 2 (location-based)');
    expect(html).toContain('No market-based result');
    const bytes = await service.generateExcel(admin, selected);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    const rows: unknown[][] = [];
    workbook.getWorksheet('Summary')!.eachRow((row) => rows.push(row.values as unknown[]));
    expect(rows).toContainEqual([undefined, 'Scope filter', 'Scope 2']);
    expect(rows).toContainEqual([undefined, 'Category filter', 'Electricity']);
    expect(rows).toContainEqual([undefined, 'Scope 2, market-based', 'No market-based result']);
    const csv = await service.generateCsv(admin, selected);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.trim().split('\n')).toHaveLength(3);
    expect(csv.trim().split('\n')[0]).toBe(csvHeader());
    // Every Scope 2 row, counted or withdrawn, carries the statement last.
    for (const line of csv.trim().split('\n').slice(1)) expect(line.endsWith(',No market-based result')).toBe(true);
    for (const [, event] of audit.record.mock.calls) {
      expect(event.diff).toMatchObject({ year: 2024, subsidiaryId: 'sub-1', scope: 2, category: 'Electricity', recordCount: 1, voidedCount: 1 });
    }
  });

  it('labels an empty legacy subsidiary selector as all accessible in HTML, XLSX and audit', async () => {
    stubRecords(prisma, [makeRecord()]);
    const query = { ...q, subsidiaryId: '' };
    const data = await service.assemble(admin, query);
    expect(data.context).toEqual({ year: 2024 });
    expect(buildReportHtml(data)).toContain('Subsidiary filter: All accessible subsidiaries');
    const bytes = await service.generateExcel(admin, query);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    // Row 5: the first row is the live notice (LP4-03 K8).
    expect(workbook.getWorksheet('Summary')!.getRow(5).getCell(2).value).toBe('All accessible subsidiaries');
    expect(audit.record).toHaveBeenCalledWith(admin, expect.objectContaining({ diff: expect.objectContaining({ subsidiaryId: null }) }));
  });

  it('preserves an inaccessible requested selection in labels instead of claiming all subsidiaries', async () => {
    prisma.subsidiary.findMany.mockResolvedValue([]);
    const data = await service.assemble(admin, { ...q, subsidiaryId: 'foreign', category: 'Fuel' });
    expect(data.context).toEqual({ year: 2024, subsidiaryId: 'foreign', category: 'Fuel' });
    expect(buildReportHtml(data)).toContain('Selected subsidiary (foreign)');
    // Nothing is read for a selection the caller cannot see — not even names.
    expect(prisma.subsidiary.findMany).not.toHaveBeenCalled();
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    expect(prisma.activityRecord.groupBy).not.toHaveBeenCalled();
  });

  it('escapes hostile subsidiary labels in PDF HTML and stores them as XLSX string cells', async () => {
    const hostile = '=HYPERLINK("https://example.invalid","<script>alert(1)</script>")\r\nInjected';
    prisma.subsidiary.findMany.mockResolvedValue([{ id: 'sub-1', legalName: hostile, tradingName: hostile }]);
    const selected = { ...q, subsidiaryId: 'sub-1' };
    const data = await service.assemble(admin, selected);
    const html = buildReportHtml(data);
    expect(html).toContain('Subsidiary filter: =HYPERLINK("https://example.invalid","&lt;script&gt;alert(1)&lt;/script&gt;")\r\nInjected');
    expect(html).not.toContain('<script>');
    const bytes = await service.generateExcel(admin, selected);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    const cell = workbook.getWorksheet('Summary')!.getRow(5).getCell(2);
    expect(cell.type).toBe(ExcelJS.ValueType.String);
    // XLSX XML normalizes CRLF to LF on readback; it must remain string data.
    expect(cell.value).toBe(hostile.replace('\r\n', '\n'));
    expect(cell.formula).toBeUndefined();
  });

  // --- meta / status --------------------------------------------------------

  it('meta reads a standard user\'s records inside its record scope: no other category counts (security review P1)', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([]);
    const narrowed: RequestUser = {
      id: 'user-entry', email: 'entry@tonyai.local', fullName: 'Entry User', role: 'standard_user',
      organisationId: 'org-1', accessibleSubsidiaryIds: ['sub-1'], categoryGrants: { 'sub-1': ['Electricity'] },
    };
    await service.meta(narrowed, 2024);
    const scope = { OR: [{ subsidiaryId: 'sub-1', category: { in: ['Electricity'] } }, { subsidiaryId: { in: ['sub-1'] }, createdBy: narrowed.id }] };
    expect(prisma.activityRecord.groupBy).toHaveBeenCalled();
    for (const [args] of prisma.activityRecord.groupBy.mock.calls) expect(args.where.AND).toEqual([scope, undeclaredInventoryWhere]);
    for (const [args] of prisma.activityRecord.findMany.mock.calls) expect(args.where.AND).toEqual([scope, undeclaredInventoryWhere]);
  });

  it('meta answers a category-narrowed caller\'s coverage as not_readable: the company-wide assessment is not read for it', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([{ status: 'approved', _count: { _all: 1 } }]);
    const narrowed: RequestUser = {
      id: 'user-entry', email: 'entry@tonyai.local', fullName: 'Entry User', role: 'standard_user',
      organisationId: 'org-1', accessibleSubsidiaryIds: ['sub-1'], categoryGrants: { 'sub-1': ['Electricity'] },
    };
    const m = await service.meta(narrowed, 2024);
    expect((m as { coverage?: unknown }).coverage).toEqual({ state: 'not_readable' });
  });

  it('meta reports approved when every record is approved/locked', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([
      { status: 'approved', _count: { _all: 10 } },
      { status: 'locked', _count: { _all: 2 } },
    ]);
    const m = await service.meta(admin, 2024);
    expect(m.status).toBe('approved');
    expect(m.totalCount).toBe(12);
    expect(m.incompleteRatio).toBe(0);
  });

  it('leaves withdrawn records out of the denominator, so the ratio still means something', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([
      { status: 'approved', _count: { _all: 10 } },
      { status: 'draft', _count: { _all: 2 } },
      { status: 'voided', _count: { _all: 5 } },
    ]);

    const m = await service.meta(admin, 2024);

    // `committed + incomplete` is meant to EXHAUST `totalCount` — that identity
    // is what makes `incompleteRatio` a ratio of anything. A voided record
    // belongs to neither, and the report's own ledger does not contain it, so
    // leaving it in the denominator would dilute the data-quality figure with
    // records the document never shows.
    expect(m.totalCount).toBe(12);
    expect(m.committedCount + m.incompleteCount).toBe(m.totalCount);
    expect(m.incompleteRatio).toBeCloseTo(2 / 12);
  });

  it('does not call a year approved when every record in it was withdrawn', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([
      { status: 'voided', _count: { _all: 3 } },
    ]);

    // Nothing is reported for the year, so "approved" would be a compliance
    // claim about an empty inventory.
    const m = await service.meta(admin, 2024);
    expect(m.totalCount).toBe(0);
    expect(m.status).toBe('contains_incomplete_data');
  });

  it('meta reports draft when records await review (none incomplete)', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([
      { status: 'approved', _count: { _all: 8 } },
      { status: 'submitted', _count: { _all: 2 } },
    ]);
    const m = await service.meta(admin, 2024);
    expect(m.status).toBe('draft');
    expect(m.pendingCount).toBe(2);
  });

  it('meta reports contains_incomplete_data with drafts + the honest ratio', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([
      { status: 'approved', _count: { _all: 6 } },
      { status: 'draft', _count: { _all: 3 } },
      { status: 'rejected', _count: { _all: 1 } },
    ]);
    const m = await service.meta(admin, 2024);
    expect(m.status).toBe('contains_incomplete_data');
    expect(m.incompleteCount).toBe(4);
    expect(m.incompleteRatio).toBeCloseTo(0.4, 5);
  });

  it('meta is tenant-scoped and empty for an out-of-scope subsidiary', async () => {
    const m = await service.meta(admin, 2024, 'sub-999');
    // Every count, not just the total: the empty shape is hand-written, so a
    // field left behind there reports a number for a tenant we cannot see.
    expect(m).toMatchObject({
      totalCount: 0,
      committedCount: 0,
      incompleteCount: 0,
      pendingCount: 0,
      incompleteRatio: 0,
      voidedCount: 0,
    });
    expect(prisma.activityRecord.groupBy).not.toHaveBeenCalled();
  });

  // --- assembly -------------------------------------------------------------

  it('assemble scopes the ledger to the accessible subsidiaries and committed statuses', async () => {
    stubRecords(prisma, [makeRecord()]);
    await service.assemble(admin, q);
    expect(prisma.activityRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          subsidiaryId: { in: ['sub-1', 'sub-2'] },
          reportingYear: 2024,
          status: { in: ['submitted', 'under_review', 'approved', 'locked'] },
        }),
      }),
    );
  });

  it('assemble returns an empty ledger for an out-of-scope subsidiary (no query)', async () => {
    const data = await service.assemble(admin, { ...q, subsidiaryId: 'sub-999' } as ReportQueryDto);
    expect(data.records).toEqual([]);
    // Both reads, not just the ledger: the withdrawn set is tenant-scoped by the
    // same intersection and must not fall outside the empty-scope early return.
    expect(data.withdrawn).toEqual([]);
    expect(data.withdrawnTotals).toEqual({ count: 0, tCo2e: 0, uncalculatedCount: 0 });
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
  });

  it('assemble deduplicates factor snapshots by factorId and reports truthful evidence counts', async () => {
    stubRecords(prisma, [
      makeRecord(),
      makeRecord({ id: 'rec-2', periodValue: 'February', evidenceLinks: [] }),
      makeRecord({
        id: 'rec-3',
        category: 'Natural Gas',
        calculation: { tCo2e: 1, factorId: 'f-2', factorValue: 0.18, factorUnit: 'kgCO2e/kWh', methodology: 'standard', source: 'demo', version: '2024.1', geographyCode: 'TR' },
      }),
    ]);
    const data = await service.assemble(admin, q);
    expect(data.factors).toHaveLength(2); // f-1 (deduped) + f-2
    expect(data.records[0].evidenceCount).toBe(1);
    expect(data.records[1].evidenceCount).toBe(0);
  });

  it('assemble includes the evidence appendix only when requested, listing file names', async () => {
    stubRecords(prisma, [makeRecord()]);
    const withOut = await service.assemble(admin, q);
    expect(withOut.evidenceSummary).toEqual([]);
    const withIn = await service.assemble(admin, { ...q, includeEvidenceSummary: true } as ReportQueryDto);
    expect(withIn.evidenceSummary).toEqual([
      expect.objectContaining({ fileCount: 1, fileNames: ['invoice-jan.pdf'], alsoBacks: [0], alsoBacksHere: [0] }),
    ]);
    expect(withIn.evidenceFileTotal).toBe(1);
  });

  it('tells files apart by id, not by name, and counts no withdrawn record as in the report', async () => {
    // Two different invoices both called invoice.pdf are not one shared file;
    // a file also linked to a VOIDED record backs one other record, none of
    // them in this ledger — the withdrawn figure counts towards nothing here.
    stubRecords(prisma, [
      makeRecord({ id: 'rec-1', periodValue: 'January', evidenceLinks: [{ evidence: { id: 'ev-a', fileName: 'invoice.pdf', _count: { links: 1 } } }] }),
      makeRecord({
        id: 'rec-2',
        periodValue: 'February',
        evidenceLinks: [
          { evidence: { id: 'ev-b', fileName: 'invoice.pdf', _count: { links: 1 } } },
          { evidence: { id: 'ev-c', fileName: 'c.pdf', _count: { links: 2 } } },
        ],
      }),
      makeRecord({
        id: 'rec-v',
        periodValue: 'March',
        status: 'voided',
        evidenceLinks: [{ evidence: { id: 'ev-c', fileName: 'c.pdf', _count: { links: 2 } } }],
      }),
    ]);

    const data = await service.assemble(admin, { ...q, includeEvidenceSummary: true } as ReportQueryDto);

    expect(data.evidenceFileTotal).toBe(3);
    expect(data.evidenceSummary.map((e) => e.alsoBacks)).toEqual([[0], [0, 1]]);
    expect(data.evidenceSummary.map((e) => e.alsoBacksHere)).toEqual([[0], [0, 0]]);
  });

  it('a file backing several records is listed under each, marked, and counted once', async () => {
    // WP8 PR7: one quarterly invoice evidencing three months. Per record the
    // ledger still says "1 file" — that is true of each — while the appendix
    // marks the sharing for the reader and the total counts the file once.
    const shared = { evidence: { id: 'ev-q1', fileName: 'q1-invoice.pdf', _count: { links: 3 } } };
    // A Dec–Feb invoice: it backs three records, only one of them this year's.
    const acrossYears = { evidence: { id: 'ev-winter', fileName: 'winter.pdf', _count: { links: 3 } } };
    stubRecords(prisma, [
      makeRecord({ id: 'rec-1', periodValue: 'January', evidenceLinks: [shared] }),
      makeRecord({ id: 'rec-2', periodValue: 'February', evidenceLinks: [shared] }),
      makeRecord({
        id: 'rec-3',
        periodValue: 'March',
        evidenceLinks: [shared, { evidence: { id: 'ev-meter', fileName: 'meter.jpg', _count: { links: 1 } } }],
      }),
      makeRecord({ id: 'rec-4', periodValue: 'December', evidenceLinks: [acrossYears] }),
    ]);

    const data = await service.assemble(admin, { ...q, includeEvidenceSummary: true } as ReportQueryDto);

    expect(data.records.map((r) => r.evidenceCount)).toEqual([1, 1, 2, 1]);
    expect(data.evidenceFileTotal).toBe(3);
    expect(data.evidenceSummary.map((e) => e.alsoBacks)).toEqual([[2], [2], [2, 0], [2]]);
    expect(data.evidenceSummary.map((e) => e.alsoBacksHere)).toEqual([[2], [2], [2, 0], [0]]);
    const html = buildReportHtml(data);
    expect(html).toContain('q1-invoice.pdf <span class="note">(also backs 2 other records; all in this report)</span>');
    // Shared outside this report is still shared — the marker does not vanish.
    expect(html).toContain('winter.pdf <span class="note">(also backs 2 other records; 0 in this report)</span>');
    expect(html).toContain('meter.jpg</td>');
    expect(html).toContain('3 distinct files back these records');
  });

  // --- CSV + audit ----------------------------------------------------------

  it('generateCsv emits a header + one quoted row per committed record and audits the generation', async () => {
    stubRecords(prisma, [
      makeRecord({ activityValue: 12.5 }),
      makeRecord({ id: 'rec-2', periodValue: 'Feb, "cold"' }), // needs quoting
    ]);
    const csv = await service.generateCsv(admin, q);
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('subsidiary,reporting_entity,category');
    expect(lines[2]).toContain('"Feb, ""cold"""');
    expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ id: expect.any(String) }),
        expect.objectContaining({
          entity: 'report',
          action: 'generate',
          diff: expect.objectContaining({ exportType: 'csv' }),
        }),
      );
  });

  it('the anomaly column says "not evaluated" instead of leaving a blank the rule never earned', async () => {
    // A blank in that column has always meant "checked, nothing unusual". A
    // blank that also covered "never checked" would make that claim inside the
    // artifact an auditor keeps. Same instinct as `Not calculated`.
    stubRecords(prisma, [
      makeRecord({ id: 'rec-clean' }),
      makeRecord({ id: 'rec-flagged', periodValue: 'February', anomalyFlag: true }),
      // A count without an average: scored before the short-history check
      // (2026-11-11), when two priors were not evaluated. Kept, not re-scored.
      makeRecord({
        id: 'rec-scored-before',
        periodValue: 'March',
        anomalyBaselinePriorCount: 2,
        anomalyBaselineTCo2e: null,
      }),
      makeRecord({
        id: 'rec-first',
        periodValue: 'June',
        anomalyBaselinePriorCount: 0,
        anomalyBaselineTCo2e: null,
      }),
      makeRecord({
        id: 'rec-limited-flagged',
        periodValue: 'July',
        anomalyFlag: true,
        anomalyBaselinePriorCount: 1,
        anomalyBaselineTCo2e: 4,
      }),
      makeRecord({
        id: 'rec-limited-clean',
        periodValue: 'August',
        anomalyBaselinePriorCount: 2,
        anomalyBaselineTCo2e: 9,
      }),
      makeRecord({
        id: 'rec-limited-zero',
        periodValue: 'September',
        anomalyBaselinePriorCount: 1,
        anomalyBaselineTCo2e: 0,
      }),
      makeRecord({
        id: 'rec-ceiling',
        periodValue: 'October',
        anomalyFlag: true,
        anomalyBaselinePriorCount: 0,
        anomalyBaselineTCo2e: null,
      }),
      makeRecord({
        id: 'rec-no-figure',
        periodValue: 'April',
        anomalyBaselinePriorCount: null,
        anomalyBaselineTCo2e: null,
      }),
      makeRecord({
        id: 'rec-zero-window',
        periodValue: 'May',
        anomalyBaselinePriorCount: 3,
        anomalyBaselineTCo2e: 0,
      }),
    ]);

    const rows = (await service.generateCsv(admin, q)).trim().split('\n');
    const cellFor = (period: string) =>
      rows.find((r) => r.includes(period))!.split(',');

    // Checked and clean: still a blank, as it always was.
    expect(cellFor('January')).toContain('');
    const february = cellFor('February');
    expect(february).toContain('yes');
    // A full-history flag carries no qualifier.
    expect(february.join(',')).not.toContain('limited history');
    // ...and the absences each say which one they are, because "no figure to
    // compare" and "no earlier period" have different remedies.
    expect(rows.find((r) => r.includes('March'))).toContain(
      'Not evaluated (scored before the short-history check)',
    );
    expect(rows.find((r) => r.includes('April'))).toContain('Not evaluated (no figure)');
    // A window that averages zero yields no ratio — reported as its own
    // absence rather than by its count, which would read as evaluated.
    expect(rows.find((r) => r.includes('May'))).toContain('Not evaluated (baseline is zero)');
    expect(rows.find((r) => r.includes('September'))).toContain('Not evaluated (baseline is zero)');
    expect(rows.find((r) => r.includes('June'))).toContain('Not evaluated (no earlier period)');
    // BUG-R2-07 tier 3: a first period above its typo ceiling is a flag, and
    // says what it was judged against.
    expect(rows.find((r) => r.includes('October'))).toContain('yes (above the first-period ceiling)');
    // BUG-R2-07: a verdict on one or two periods names its basis on BOTH
    // outcomes — a blank would claim a full-history check that did not happen.
    expect(rows.find((r) => r.includes('July'))).toContain('yes (limited history: 1 period)');
    expect(rows.find((r) => r.includes('August'))).toContain(
      'within range (limited history: 2 periods)',
    );
  });

  // --- HTML builder (pure) --------------------------------------------------

  it('buildReportHtml renders totals, status and the data warning honestly', async () => {
    stubRecords(prisma, [makeRecord()]);
    prisma.activityRecord.groupBy.mockResolvedValue([
      { status: 'approved', _count: { _all: 6 } },
      { status: 'draft', _count: { _all: 4 } }, // 40% incomplete → warning
    ]);
    const data = await service.assemble(admin, q);
    const html = buildReportHtml(data);
    expect(html).toContain('TonyAI Holding');
    expect(html).toContain('Contains incomplete data');
    expect(html).toContain('Data warning');
    // The report's own sum of its ledger (LP4-03 K2), labelled for what it is (K4).
    expect(html).toContain('<div class="l">Scope 1 + 2 total</div><div class="v">0.4 tCO₂e</div>');
    expect(html).toContain('Activity records ledger'); // detail template section
    expect(html).toContain('location-based'); // factor appendix
  });

  it('buildReportHtml escapes HTML in user-influenced names', async () => {
    prisma.subsidiary.findMany.mockResolvedValue([
      { id: 'sub-1', legalName: '<script>alert(1)</script>', tradingName: null },
    ]);
    stubRecords(prisma, [makeRecord()]);
    const data = await service.assemble(admin, q);
    const html = buildReportHtml(data);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  // --- review-pass hardening (qa-auditor findings) --------------------------

  it('meta never reports approved for a zero-record year (no fake approval)', async () => {
    prisma.activityRecord.groupBy.mockResolvedValue([]);
    const m = await service.meta(admin, 2023);
    expect(m.totalCount).toBe(0);
    expect(m.status).toBe('contains_incomplete_data');
  });

  it('generation is forbidden for a standard_user — every format, nothing read or audited (report.generate)', async () => {
    const entry = { ...admin, role: 'standard_user' } as RequestUser;
    for (const generate of [
      () => service.generateCsv(entry, q),
      () => service.generateExcel(entry, q),
      () => service.generatePdf(entry, q),
    ]) {
      const e = await generate().catch((err: unknown) => err);
      expect(e).toMatchObject({ status: 403 });
      expect((e as Error).message).toBe('Only a masterkey, an auditor or a super_admin may generate or export reports');
    }
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  describe('live reports by role (INC-2.6 §6)', () => {
    // Granted sub-1 and sub-2 only; sub-3 is the same organisation's.
    const superAdmin = { ...admin, id: 'sa-1', role: 'super_admin', accessibleSubsidiaryIds: ['sub-1', 'sub-2'] } as RequestUser;
    const auditor = { ...admin, id: 'au-1', role: 'auditor', accessibleSubsidiaryIds: ['sub-1', 'sub-2', 'sub-3'] } as RequestUser;
    const records = () => [
      makeRecord({ id: 'rec-granted', subsidiaryId: 'sub-1', periodValue: 'GrantedPeriod' }),
      makeRecord({ id: 'rec-ungranted', subsidiaryId: 'sub-3', periodValue: 'UngrantedPeriod' }),
    ];

    it("lets a scoped super_admin export — confined to its granted companies' records", async () => {
      stubRecords(prisma, records());
      const csv = await service.generateCsv(superAdmin, q);
      expect(csv).toContain('GrantedPeriod');
      expect(csv).not.toContain('UngrantedPeriod');
      for (const [args] of prisma.activityRecord.findMany.mock.calls) {
        expect(args.where.subsidiaryId).toEqual({ in: ['sub-1', 'sub-2'] });
      }
      expect(audit.record).toHaveBeenCalledWith(
        superAdmin,
        expect.objectContaining({ entity: 'report', action: 'generate', diff: expect.objectContaining({ exportType: 'csv' }) }),
      );
    });

    it('answers a super_admin who names an ungranted company of its organisation with an empty export, reading no record', async () => {
      stubRecords(prisma, records());
      const data = await service.assemble(superAdmin, { ...q, subsidiaryId: 'sub-3' } as ReportQueryDto);
      expect(data.records).toEqual([]);
      expect(data.withdrawn).toEqual([]);
      expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
      const csv = await service.generateCsv(superAdmin, { ...q, subsidiaryId: 'sub-3' } as ReportQueryDto);
      expect(csv).not.toContain('UngrantedPeriod');
    });

    it('lets an auditor export the organisation it reads', async () => {
      stubRecords(prisma, records());
      const csv = await service.generateCsv(auditor, q);
      expect(csv).toContain('GrantedPeriod');
      expect(csv).toContain('UngrantedPeriod');
    });
  });

  describe('the selected company (phase3 design D3)', () => {
    // sub-1 is "A", sub-2 "B", root the organisation's root company.
    const ORG_WIDE = ['root', 'sub-1', 'sub-2'];
    const viewing = (subsidiaryId: string | null, role: RequestUser['role'] = 'masterkey') =>
      ({ ...admin, role, accessibleSubsidiaryIds: ORG_WIDE, viewSubsidiaryId: subsidiaryId }) as RequestUser;
    const records = () => [
      makeRecord({ id: 'rec-a', subsidiaryId: 'sub-1', periodValue: 'PeriodA' }),
      makeRecord({ id: 'rec-b', subsidiaryId: 'sub-2', periodValue: 'PeriodB' }),
    ];
    const periods = (data: { records: Array<{ periodValue: string }> }) => data.records.map((r) => r.periodValue).sort();

    it('a masterkey or an auditor with B selected reports B only, in the ledger and the preview', async () => {
      stubRecords(prisma, records());
      expect(periods(await service.assemble(viewing('sub-2'), q))).toEqual(['PeriodB']);
      expect(periods(await service.assemble(viewing('sub-2', 'auditor'), q))).toEqual(['PeriodB']);
      prisma.activityRecord.groupBy.mockResolvedValue([]);
      await service.meta(viewing('sub-2'), 2024);
      expect(prisma.activityRecord.groupBy).toHaveBeenCalled();
      for (const [args] of prisma.activityRecord.groupBy.mock.calls) expect(args.where.subsidiaryId).toEqual({ in: ['sub-2'] });
    });

    it('with no selection reports the organisation', async () => {
      stubRecords(prisma, records());
      expect(periods(await service.assemble(viewing(null), q))).toEqual(['PeriodA', 'PeriodB']);
    });

    it('A requested while viewing B is the empty report, reading no record', async () => {
      stubRecords(prisma, records());
      const data = await service.assemble(viewing('sub-2'), { ...q, subsidiaryId: 'sub-1' } as ReportQueryDto);
      expect(data.records).toEqual([]);
      expect(data.withdrawn).toEqual([]);
      expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
      const m = await service.meta(viewing('sub-2'), 2024, 'sub-1');
      expect(m).toMatchObject({ totalCount: 0, committedCount: 0 });
      expect(prisma.activityRecord.groupBy).not.toHaveBeenCalled();
    });

    it('a company role (no view) reports its granted companies, unchanged', async () => {
      stubRecords(prisma, records());
      const superAdmin = { ...admin, id: 'sa-1', role: 'super_admin', accessibleSubsidiaryIds: ['sub-1', 'sub-2'] } as RequestUser;
      expect(periods(await service.assemble(superAdmin, q))).toEqual(['PeriodA', 'PeriodB']);
      expect(periods(await service.assemble(superAdmin, { ...q, subsidiaryId: 'sub-1' } as ReportQueryDto))).toEqual(['PeriodA']);
    });
  });

  describe('category summaries in PDF HTML and workbooks', () => {
    const summaryFor = async (query: ReportQueryDto) => {
      const html = buildReportHtml(await service.assemble(admin, query));
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(await service.generateExcel(admin, query) as unknown as ArrayBuffer);
      const rows: ExcelJS.CellValue[][] = [];
      workbook.worksheets[0].eachRow(row => rows.push([1, 2, 3].map(column => row.getCell(column).value)));
      return { html, rows };
    };

    it('orders scope and family headings, preserves numeric zero and gives Process a text dash', async () => {
      const electricity = makeRecord();
      stubRecords(prisma, [
        { ...electricity, calculation: { ...electricity.calculation, tCo2e: 0 } },
        makeRecord({ id: 'fuel', category: 'Fuel', scope: 1 }),
      ]);
      const { html, rows } = await summaryFor(q);
      const sequence = ['Scope 1', 'Stationary combustion', 'Other fuels', 'Process emissions', 'Scope 2', 'Electricity'];
      const categoryTable = html.slice(html.indexOf('<tr><th colspan="5">Scope 1'));
      let offset = 0;
      for (const label of sequence) {
        const tag = ['Scope 1', 'Scope 2', 'Stationary combustion'].includes(label)
          ? `<th colspan="5">${label}</th>` : `<td>${label}</td>`;
        const next = categoryTable.indexOf(tag, offset);
        expect(next).toBeGreaterThanOrEqual(offset);
        offset = next + tag.length;
      }
      expect(html).toContain('<td>Process emissions</td><td></td><td class="num">—</td>');
      const first = rows.findIndex(row => row[0] === 'Stationary combustion');
      expect(rows.slice(first - 1, first + 5).map(row => row[0])).toEqual(sequence);
      expect(rows).toContainEqual(['Process emissions', null, '—']);
      expect(rows).toContainEqual(['Other fuels', 1, 0.44]);
      expect(rows).toContainEqual(['Electricity', 2, 0]);
    });

    it.each([{ scope: 2 }, { category: 'Electricity' }] as const)('omits Process for %o', async filter => {
      stubRecords(prisma, [makeRecord()]);
      const { html, rows } = await summaryFor({ ...q, ...filter });
      expect(html).not.toContain('<td>Process emissions</td>');
      expect(rows.some(row => row[0] === 'Process emissions')).toBe(false);
      expect(rows).toContainEqual(['Electricity', 2, 0.44]);
    });

    it('shows the empty-state message without a Process-only table', async () => {
      stubRecords(prisma, []);
      const { html, rows } = await summaryFor(q);
      expect(html).toContain('No committed data for this selection.');
      expect(html).not.toContain('<td>Process emissions</td>');
      expect(rows).toContainEqual(['No committed data for this selection.', null, null]);
      expect(rows.some(row => row[0] === 'Process emissions')).toBe(false);
    });
  });

  it('generateExcel builds the three audit sheets', async () => {
    stubRecords(prisma, [makeRecord()]);
    const buffer = await service.generateExcel(admin, q);
    expect(buffer.length).toBeGreaterThan(1000);
    expect(buffer.subarray(0, 2).toString()).toBe('PK'); // valid zip/xlsx magic
    const ExcelJS = await import('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Summary',
      'Raw Activity Data',
      // Present even with nothing withdrawn: a sheet list that depends on the
      // data cannot be consumed by anything automated.
      'Withdrawn Records',
      'Factors Used',
    ]);
  });

  describe('a record with no emission factor (WP17)', () => {
    // The snapshot a factor-less record stores: no tCo2e, no factorId. A Scope 1
    // record since LP4-03 (K4): Water is Scope 3, which a live report discloses
    // and never lists (the "Scope 3 is not covered" specs below). The summary
    // is the report's own sum of these rows (K2), so the tile reconciles by
    // construction rather than by a fixture.
    const waterRecord = () =>
      makeRecord({
        id: 'rec-uncalculated',
        category: 'Fuel',
        scope: 1,
        activityValue: 250,
        activityUnit: 'litres',
        evidenceLinks: [{ evidence: { id: 'ev-fuel', fileName: 'fuel-jan.pdf', _count: { links: 1 } } }],
        calculation: {
          category: 'Fuel',
          geographyCode: 'TR',
          reportingYear: 2024,
          scope: 1,
          inputValue: 250,
          inputUnit: 'litres',
          reasonCode: 'no_emission_factor',
          reason: 'No emission factor is available for "Fuel"',
        },
      });

    it('the ledger carries null, not 0 — a report must not assert an unmeasured zero', async () => {
      stubRecords(prisma, [waterRecord()]);

      const meta = await service.assemble(admin, q);
      const row = meta.records.find((r) => r.category === 'Fuel');

      expect(row).toBeDefined();
      expect(row!.tCo2e).toBeNull();
      // The distinction that matters: `0` and `null` are both falsy, so a test
      // asserting "not truthy" would pass on the very bug this replaces.
      expect(row!.tCo2e).not.toBe(0);
    });

    it('the CSV writes "Not calculated" for the water row and a NUMBER for the calculated one', async () => {
      // Two records on purpose. Asserting only that the water row says the
      // label passes just as happily against a writer that prints the label for
      // EVERY row — i.e. against a destroyed tCO₂e column.
      stubRecords(prisma, [makeRecord(), waterRecord()]);

      const csv = await service.generateCsv(admin, q);
      const lines = csv.trim().split('\n');
      const electricity = lines.find((l) => l.includes('Electricity'))!;
      const water = lines.find((l) => l.includes('Fuel'))!;

      expect(water).toContain('Not calculated');
      expect(electricity).not.toContain('Not calculated');
      expect(electricity.split(',')).toContain('0.44');
      // Positional, not a blanket "no empty cells": the withdrawal columns are
      // legitimately empty on a counted row, so the old `/,,/` guard would now
      // fail for a reason that has nothing to do with a dropped figure. What
      // must hold is that the tCO₂e COLUMN itself is never blank — an empty
      // cell there sums as zero downstream, the same misstatement in a hat.
      const header = lines[0].split(',');
      const tco2e = header.indexOf('tco2e');
      expect(water.split(',')[tco2e]).toBe('Not calculated');
      expect(electricity.split(',')[tco2e]).toBe('0.44');
    });

    it('the Excel ledger writes the label for water and a numeric cell for the calculated row', async () => {
      stubRecords(prisma, [makeRecord(), waterRecord()]);

      const buffer = await service.generateExcel(admin, q);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
      const sheet = wb.getWorksheet('Raw Activity Data')!;

      const cellsByCategory = new Map<string, ExcelJS.CellValue>();
      sheet.eachRow((row, i) => {
        if (i === 1) return; // header
        // Columns 3 and 8 since WP20 inserted `Reporting entity` at 2.
        cellsByCategory.set(String(row.getCell(3).value), row.getCell(8).value);
      });

      expect(cellsByCategory.get('Other fuels')).toBe('Not calculated');
      // The one that was silently broken: `?? 0` here writes a literal 0 into
      // an audit spreadsheet, and `?? ''` leaves a blank that SUMs as zero.
      expect(cellsByCategory.get('Electricity')).toBe(0.44);
      expect(typeof cellsByCategory.get('Electricity')).toBe('number');
    });

    it('a negative figure stays a NUMBER in both flat formats, so the two files agree', async () => {
      // The branch `neutraliseCell` exists for, pinned above the pure function
      // because its justification is a claim about TWO writers. `-` leads a
      // formula and every negative number: stringify first and the CSV ships
      // `'-12.5`, which Excel's SUM skips, while the xlsx writes a real numeric
      // cell for the same column — one query, two files, two different totals.
      //
      // Built through the calculation snapshot, not the create path: `@Min(0)`
      // on the DTO refuses a negative today, which is exactly why this closes
      // the branch BEFORE bulk upload (WP8) parses figures out of a user's
      // spreadsheet and makes it reachable.
      const negative = makeRecord({
        calculation: { ...makeRecord().calculation, tCo2e: -12.5 },
      });
      stubRecords(prisma, [negative]);
      const csv = await service.generateCsv(admin, q);
      const header = csv.trim().split('\n')[0].split(',');
      const cell = csv.trim().split('\n')[1].split(',')[header.indexOf('tco2e')];

      expect(cell).toBe('-12.5');
      expect(cell.startsWith("'")).toBe(false);

      stubRecords(prisma, [negative]);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const excel = wb.getWorksheet('Raw Activity Data')!.getRow(2).getCell(8).value;

      expect(typeof excel).toBe('number');
      // The property that matters is not either value alone: it is that the
      // two files say the same thing about the same figure.
      expect(cell).toBe(String(excel));
    });

    it('the PDF prints the label for water, a number for the calculated row, and reconciles its own tile', async () => {
      stubRecords(prisma, [makeRecord(), waterRecord()]);
      const data = await service.assemble(admin, {
        ...q,
        template: 'ghg_protocol_detail',
      } as typeof q);

      const html = buildReportHtml(data);

      // The PDF is the artifact an auditor keeps, so the absence has to be
      // legible in it — not just correct in the object behind it.
      expect(html).toContain('Not calculated');
      // ...in exactly one LEDGER CELL: a writer that labelled every row would
      // satisfy the assertion above while destroying the whole tCO₂e column.
      // Matched on the cell, not the bare string, because the reconciliation
      // note above the table quotes the same label.
      const labelledCells = html.match(
        /<td class="num"><span class="note">Not calculated<\/span><\/td>/g,
      );
      expect(labelledCells).toHaveLength(1);
      // 0.44 rounded by the report's own 1-decimal formatter.
      expect(html).toContain('<td class="num">0.4</td>');
      // The "Committed records" tile counts every committed row, so it must not
      // disagree with the ledger printed directly beneath it.
      expect(data.summary.recordCount).toBe(2);
      expect(data.records).toHaveLength(2);
      expect(html).toContain('carry no emissions figure');
    });

    it('a factor-less record contributes no row to the Factors Used appendix', async () => {
      stubRecords(prisma, [waterRecord()]);

      const meta = await service.assemble(admin, q);

      // Nothing to be traceable to — an appendix row here would claim a
      // provenance the figure never had.
      expect(meta.factors).toHaveLength(0);
    });
  });

  it('generateCsv neutralizes spreadsheet formula injection', async () => {
    stubRecords(prisma, [
      makeRecord({ periodValue: '=HYPERLINK("evil")' }),
    ]);
    const csv = await service.generateCsv(admin, q);
    expect(csv).toContain(`"'=HYPERLINK`);
  });
  // --- WP20: the restatement disclosure -------------------------------------

  describe('withdrawn records are disclosed, not silently omitted', () => {
    const voidedRecord = (overrides: Record<string, unknown> = {}) =>
      makeRecord({
        id: 'rec-void',
        status: 'voided',
        periodValue: 'February',
        activityValue: 900,
        voidReason: 'Duplicate of the Istanbul HQ invoice for the same month.',
        voidedAt: new Date('2026-02-03T09:30:00.000Z'),
        voidedBy: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        ...overrides,
      });

    /** A withdrawn record in a category with no emission factor (WP17 — Water):
     *  nothing was removed from the totals by withdrawing it, and no writer may
     *  print a 0 that claims otherwise. */
    const voidedWaterRecord = () =>
      voidedRecord({
        id: 'rec-void-water',
        category: 'Water',
        activityValue: 250,
        activityUnit: 'cubic_metres',
        periodValue: 'April',
        calculation: { category: 'Water', reason: 'no_factor_for_category' },
        voidReason: 'Meter read against the wrong building.',
      });

    const columns = (csv: string) => {
      const lines = csv.trim().split('\n');
      const header = lines[0].split(',');
      const at = (line: string, name: string) => line.split(',')[header.indexOf(name)];
      // A strict numeric test: `Number('')` is 0 AND finite, so filtering on
      // `Number.isFinite` treats a BLANK cell as a legitimate zero — which is
      // exactly the dropped-figure bug these sums exist to catch.
      const numeric = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : null);
      const sum = (name: string, rows = lines.slice(1)) =>
        rows
          .map((l) => numeric(at(l, name)))
          .filter((n): n is number => n !== null)
          .reduce((a, b) => a + b, 0);
      return { lines, header, at, numeric, sum };
    };

    it('meta reports the withdrawn count without letting it back into the ratio', async () => {
      prisma.activityRecord.groupBy.mockResolvedValue([
        { status: 'approved', _count: { _all: 6 } },
        { status: 'submitted', _count: { _all: 2 } },
        { status: 'under_review', _count: { _all: 1 } },
        { status: 'draft', _count: { _all: 2 } },
        { status: 'voided', _count: { _all: 4 } },
      ] as unknown as { status: ActivityRecordStatus; _count: { _all: number } }[]);

      const m = await service.meta(admin, 2024);

      // Pending rows are in the fixture on purpose: without them, a count that
      // swept `submitted` in with `voided` would report queued records as
      // withdrawn, drop them from `totalCount` AND inflate the data-quality
      // ratio — three compliance figures wrong at once — with the suite green.
      expect(m.voidedCount).toBe(4);
      expect(m.pendingCount).toBe(3);
      expect(m.totalCount).toBe(11);
      expect(m.committedCount).toBe(9);
      expect(m.incompleteCount).toBe(2);
      expect(m.committedCount + m.incompleteCount).toBe(m.totalCount);
      expect(m.incompleteRatio).toBeCloseTo(2 / 11);
    });

    it('reports zero withdrawals for a year with no records at all', async () => {
      prisma.activityRecord.groupBy.mockResolvedValue([]);
      expect((await service.meta(admin, 2023)).voidedCount).toBe(0);
    });

    it('reads the withdrawn set separately and keeps voided rows out of the ledger', async () => {
      stubRecords(prisma, [makeRecord(), voidedRecord()]);

      const data = await service.assemble(admin, q);

      expect(prisma.activityRecord.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            subsidiaryId: { in: ['sub-1', 'sub-2'] },
            reportingYear: 2024,
            status: { in: ['voided'] },
          }),
          // The include is half the feature: without the location join every
          // row in every export reads "Whole subsidiary", and without evidence the
          // ledger's file counts are all zero. `objectContaining` on `where`
          // alone constrains neither.
          include: {
            location: { select: { name: true } },
          },
        }),
      );
      // The ledger is the committed set and nothing else — a voided row leaking
      // into it would put a withdrawn figure back into every total that sums it.
      expect(data.records.map((r) => r.status)).toEqual(['approved']);
      expect(data.withdrawn).toHaveLength(1);
      expect(data.withdrawn[0]).toMatchObject({
        category: 'Electricity',
        periodValue: 'February',
        status: 'voided',
        voidReason: 'Duplicate of the Istanbul HQ invoice for the same month.',
        voidedAt: '2026-02-03 09:30',
      });
      expect(data.withdrawnTotals).toEqual({ count: 1, tCo2e: 0.44, uncalculatedCount: 1 - 1 });
    });

    it('sums what left in tonnes, and says how many rows had nothing to remove', async () => {
      stubRecords(prisma, [makeRecord(), voidedRecord(), voidedWaterRecord()]);

      const { withdrawnTotals } = await service.assemble(admin, q);

      // Materiality is measured in tonnes, not rows — and a factor-less row
      // must not be folded in silently, or "0.44 tCO₂e withdrawn" beside two
      // rows implies both carried tonnage.
      expect(withdrawnTotals).toEqual({ count: 2, tCo2e: 0.44, uncalculatedCount: 1 });
    });

    it('names the reporting entity on every row — committed and withdrawn alike', async () => {
      stubRecords(prisma, [
        makeRecord({ locationId: 'loc-1', location: { name: 'Istanbul HQ' } }),
        makeRecord({ id: 'rec-2', periodValue: 'March' }),
        voidedRecord({ locationId: 'loc-2', location: { name: 'Izmir Freight Hub' } }),
      ]);

      const csv = await service.generateCsv(admin, q);
      const { lines, at } = columns(csv);
      const site = lines.find((l) => l.includes('January'))!;
      const company = lines.find((l) => l.includes('March'))!;
      const withdrawn = lines.find((l) => l.includes('February'))!;

      expect(at(site, 'reporting_entity')).toBe('Istanbul HQ');
      expect(at(company, 'reporting_entity')).toBe('Whole subsidiary');
      // The withdrawn row too, and asserted beside `subsidiary`: the two halves
      // of a double-counted month differ ONLY in the reporting entity, and
      // naming the wrong one in the disclosure defeats the feature. A swap of
      // the two cells passes any assertion that checks one of them alone.
      expect(at(withdrawn, 'reporting_entity')).toBe('Izmir Freight Hub');
      expect(at(withdrawn, 'subsidiary')).toBe('Energy');
    });

    it('binds each withdrawal to its OWN actor, in all three formats', async () => {
      // The property the eighth PDF column exists for, and the one nothing
      // asserted. Every withdrawn fixture in this file carried the same id (or
      // none), so stamping withdrawal #1's actor onto every withdrawn row —
      // in the service mapper or at any of the three writer call sites —
      // passed all 129 tests. A filed report that attributes a withdrawal to
      // the wrong person is a worse artifact than one with no actor column,
      // and it is the exact failure the column was chosen over a section note
      // to avoid.
      const ALICE = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
      const BOB = 'c0ffee00-dead-4bee-9f00-123456789abc';
      stubRecords(prisma, [
        makeRecord(),
        voidedRecord({ id: 'v-alice', periodValue: 'February', voidedBy: ALICE }),
        voidedRecord({ id: 'v-bob', periodValue: 'March', voidedBy: BOB }),
      ]);

      const { lines, at } = columns(await service.generateCsv(admin, q));
      expect(at(lines.find((l) => l.includes('February'))!, 'voided_by')).toBe(ALICE);
      expect(at(lines.find((l) => l.includes('March'))!, 'voided_by')).toBe(BOB);

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const ws = wb.getWorksheet('Withdrawn Records')!;
      const head = (ws.getRow(1).values as string[]).slice(1);
      const actor = head.indexOf('Withdrawn by (user id)');
      const period = head.indexOf('Period');
      const sheet = [2, 3].map((n) => (ws.getRow(n).values as unknown[]).slice(1));
      expect(sheet.find((r) => r[period] === 'February')![actor]).toBe(ALICE);
      expect(sheet.find((r) => r[period] === 'March')![actor]).toBe(BOB);

      const html = buildReportHtml(await service.assemble(admin, q));
      const rowFor = (p: string) =>
        [...html.matchAll(/<tr>[\s\S]*?<\/tr>/g)].map((m) => m[0]).find((tr) => tr.includes(`>${p}<`))!;
      expect(rowFor('February')).toContain(ALICE);
      expect(rowFor('February')).not.toContain(BOB);
      expect(rowFor('March')).toContain(BOB);
      expect(rowFor('March')).not.toContain(ALICE);
    });

    it('discloses a withdrawal in the same table without adding it to any total', async () => {
      stubRecords(prisma, [
        makeRecord(),
        makeRecord({ id: 'rec-2', periodValue: 'March', activityValue: 2000 }),
        voidedRecord(),
      ]);

      const csv = await service.generateCsv(admin, q);
      const { lines, at, sum } = columns(csv);
      const withdrawn = lines.find((l) => l.includes('February'))!;
      const counted = lines.find((l) => l.includes('January'))!;

      expect(at(withdrawn, 'status')).toBe('voided');
      expect(at(withdrawn, 'void_reason')).toContain('Duplicate of the Istanbul HQ');
      expect(at(withdrawn, 'voided_at_utc')).toBe('2026-02-03 09:30');
      // What left is stated — in its OWN columns.
      expect(at(withdrawn, 'voided_tco2e')).toBe('0.44');
      expect(at(withdrawn, 'voided_activity_value')).toBe('900');
      // The actor, so this fixture's `voidedBy` is load-bearing rather than
      // decoration: without this line the CSV has no value assertion for the
      // column anywhere in the service-level suite.
      expect(at(withdrawn, 'voided_by')).toBe('7c9e6679-7425-40de-944b-e07fc1f90ae7');
      // ...and EVERY column a reader could aggregate carries the marker on a
      // withdrawn row. Protecting tCO₂e alone still overstated total energy
      // consumption — itself a reported figure (GRI 302-1, CSRD E1-5) — and
      // made the CSV disagree with the Excel from the same request.
      for (const column of ['tco2e', 'activity_value', 'evidence_files', 'anomaly_flag']) {
        expect(at(withdrawn, column)).toBe('Withdrawn');
      }
      expect(sum('tco2e')).toBe(0.88);
      expect(sum('activity_value')).toBe(3000);
      expect(sum('evidence_files')).toBe(2);
      // The voided block is empty on a counted row: it was never withdrawn.
      for (const column of ['void_reason', 'voided_tco2e', 'voided_activity_value', 'voided_at_utc']) {
        expect(at(counted, column)).toBe('');
      }
    });

    it('Excel: the total row is exactly as wide as the header, and its note lands under Reason', async () => {
      stubRecords(prisma, [makeRecord(), voidedRecord(), voidedWaterRecord()]);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const sheet = wb.getWorksheet('Withdrawn Records')!;
      const header = (sheet.getRow(1).values as string[]).slice(1);
      const total = (sheet.getRow(4).values as unknown[]).slice(1);

      // ARITY, asserted independently of the header's own derivation — and this
      // is the assertion the refactor needed rather than deserved. Deriving the
      // total row from the LEDGER's list instead of the withdrawn sheet's (the
      // plausible copy-paste, twelve lines up) passed all 61 tests: the tonnage
      // sits at index 7 in both lists by coincidence, so every name lookup
      // agreed, while the row ran one cell past the last column and dropped the
      // uncalculated-count disclosure entirely.
      expect(total).toHaveLength(header.length);

      const at = (name: string) => total[header.indexOf(name)];
      expect(at('tCO₂e removed')).toBe(0.44);
      // The note is a factual claim about the file, and nothing held it: saying
      // "3 of these carry no emissions figure" when one does is a misstatement
      // in an artifact an auditor keeps.
      expect(at('Reason')).toBe('1 of these carry no emissions figure');
      // ...and every other column is blank, so a stray total on another atom —
      // an activity figure summing kWh and cubic metres, say — cannot appear.
      expect(header.filter((h) => total[header.indexOf(h)] !== '')).toEqual([
        'Subsidiary', 'tCO₂e removed', 'Reason',
      ]);
    });

    it('Excel: the withdrawn sheet is header-only when nothing was withdrawn', async () => {
      stubRecords(prisma, [makeRecord()]);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const sheet = wb.getWorksheet('Withdrawn Records')!;
      // The sheet is deliberately always present — a workbook whose sheet list
      // depends on the data cannot be read by anything automated. But a clean
      // year must not get a "Total withdrawn … 0" row, which reads as a
      // measured zero rather than as nothing having been withdrawn.
      expect(sheet.rowCount).toBe(1);
      expect(String(sheet.getRow(1).getCell(1).value)).toBe('Subsidiary');
    });

    it('says "Not calculated" for a withdrawn row that never had a figure', async () => {
      stubRecords(prisma, [makeRecord(), voidedWaterRecord()]);

      const csv = await service.generateCsv(admin, q);
      const { lines, at } = columns(csv);
      const water = lines.find((l) => l.includes('Water'))!;

      // `?? 0` here writes a literal zero into the removed-tonnage column, and
      // `?? ''` leaves a blank that SUMs as one — the unmeasured zero, in the
      // disclosure this time.
      expect(at(water, 'voided_tco2e')).toBe('Not calculated');

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const sheet = wb.getWorksheet('Withdrawn Records')!;
      expect(sheet.getRow(2).getCell(8).value).toBe('Not calculated');

      const html = buildReportHtml(await service.assemble(admin, q));
      expect(html).toContain('Total withdrawn');
      expect(html).toContain('carry no emissions figure');
      expect(html).not.toMatch(/<td class="num">0<\/td>\s*<td>2026-02/);
    });

    it('quotes a separator, a carriage return and a formula inside the reason', async () => {
      stubRecords(prisma, [
        voidedRecord({ voidReason: '=HYPERLINK("evil"), and a comma' }),
        voidedRecord({ id: 'rec-void-2', periodValue: 'May', voidReason: 'split\rrow' }),
      ]);

      const csv = await service.generateCsv(admin, q);

      // The reason is free text a user typed, so it needs the same treatment
      // every other user-influenced column already gets.
      expect(csv).toContain(`"'=HYPERLINK(""evil""), and a comma"`);
      // A BARE carriage return ends a record in most parsers: unquoted, the
      // tail of a reason becomes a fabricated ledger row that no database row
      // and no audit entry stands behind.
      expect(csv).toContain('"split\rrow"');
      expect(csv.trim().split('\n')).toHaveLength(3); // header + 2 rows, not 3
    });

    it('carries the withdrawn records on their own Excel sheet, with the total', async () => {
      stubRecords(prisma, [
        makeRecord({ locationId: 'loc-1', location: { name: 'Istanbul HQ' } }),
        voidedRecord({ locationId: 'loc-2', location: { name: 'Izmir Freight Hub' } }),
        voidedRecord({ id: 'rec-void-2', periodValue: 'May' }),
      ]);

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const sheet = wb.getWorksheet('Withdrawn Records')!;
      const ledger = wb.getWorksheet('Raw Activity Data')!;
      const summary = wb.getWorksheet('Summary')!;

      // Two withdrawals, not one: a writer that listed only the first would
      // satisfy any single-row fixture, and a restatement that discloses one of
      // two is worse than none — it reads as complete.
      expect(sheet.rowCount).toBe(4); // header + 2 withdrawals + total
      expect(String(sheet.getRow(1).getCell(8).value)).toBe('tCO₂e removed');
      expect(String(sheet.getRow(1).getCell(9).value)).toBe('Withdrawn (UTC)');
      expect(sheet.getRow(2).getCell(2).value).toBe('Izmir Freight Hub');
      expect(sheet.getRow(2).getCell(8).value).toBe(0.44);
      expect(String(sheet.getRow(2).getCell(9).value)).toBe('2026-02-03 09:30');
      expect(String(sheet.getRow(2).getCell(10).value)).toContain('Duplicate of the Istanbul HQ');
      expect(sheet.getRow(3).getCell(5).value).toBe('May');
      expect(String(sheet.getRow(4).getCell(1).value)).toBe('Total withdrawn');
      expect(sheet.getRow(4).getCell(8).value).toBeCloseTo(0.88);

      // The ledger's own entity column, and the Summary line's VALUE — a label
      // assertion alone lets Summary say "0 withdrawn" beside a sheet listing
      // two, which is this feature's failure mode one sheet over.
      expect(String(ledger.getRow(1).getCell(2).value)).toBe('Reporting entity');
      expect(ledger.getRow(2).getCell(2).value).toBe('Istanbul HQ');
      const summaryRow = (summary.getSheetValues() as unknown[][]).find(
        (row) => Array.isArray(row) && String(row[1] ?? '').startsWith('Withdrawn records'),
      )!;
      expect(summaryRow[2]).toBe(2);
      expect(String(summaryRow[3])).toContain('0.88');
    });

    it('states the restatement in the PDF — count, tonnage, and every row', async () => {
      stubRecords(prisma, [
        makeRecord(),
        makeRecord({ id: 'rec-2', periodValue: 'March' }),
        makeRecord({ id: 'rec-3', periodValue: 'June' }),
        voidedRecord(),
        voidedRecord({ id: 'rec-void-2', periodValue: 'May', voidReason: 'Second withdrawal.' }),
      ]);

      const html = buildReportHtml(await service.assemble(admin, q));

      // THREE committed against TWO withdrawn, deliberately unequal: on a
      // balanced fixture a banner built from `records.length` prints the right
      // number for the wrong reason, and the assertion below cannot tell.
      expect(html).toContain('2 records were withdrawn from this reporting year');
      expect(html).toContain('0.9 tCO₂e</strong> from the inventory');
      // The HEADING, not the phrase: the banner above quotes the section title,
      // so a bare `toContain('Withdrawn from this inventory')` is satisfied by
      // the banner alone and passes with the section renamed or gone.
      expect(html).toContain('<h2>Withdrawn from this inventory</h2>');
      expect(html).toContain('tCO₂e removed');
      expect(html).toContain('Withdrawn (UTC)');
      // The column's VALUE, not only its header: a restatement whose date is a
      // dash tells the reader nothing about when the inventory changed.
      expect(html).toContain('<td>2026-02-03 09:30</td>');
      expect(html).toContain('Reporting entity');
      // Both rows listed, not just the first.
      expect(html).toContain('Duplicate of the Istanbul HQ');
      expect(html).toContain('Second withdrawal.');
      expect(html).toContain('Total withdrawn');
    });

    it('discloses the restatement in the executive summary too, not only the detail template', async () => {
      stubRecords(prisma, [makeRecord(), voidedRecord()]);

      const html = buildReportHtml(
        await service.assemble(admin, { ...q, template: 'executive_summary' } as typeof q),
      );

      // The template the UI downloads by default, and the one a board reads.
      // Gating the disclosure on `isDetail` — as the ledger IS gated — would
      // hide it exactly where it matters most, and every other HTML spec in
      // this file uses the detail template, so nothing else would notice.
      expect(html).not.toContain('Activity records ledger');
      expect(html).toContain('Restatement:');
      expect(html).toContain('<h2>Withdrawn from this inventory</h2>');
    });

    it('escapes what the user wrote, in the ledger and in the disclosure', async () => {
      stubRecords(prisma, [
        makeRecord({ locationId: 'loc-1', location: { name: '<b>Istanbul</b>' } }),
        voidedRecord({
          locationId: 'loc-2',
          location: { name: '<i>Izmir</i>' },
          voidReason: '<script>alert(1)</script> misread invoice',
        }),
      ]);

      const html = buildReportHtml(await service.assemble(admin, q));

      // Location names are user-authored (`POST /locations`) and now print in
      // BOTH tables; the reason is 2,000 characters of free text.
      expect(html).not.toContain('<b>Istanbul</b>');
      expect(html).not.toContain('<i>Izmir</i>');
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;b&gt;Istanbul');
      expect(html).toContain('&lt;i&gt;Izmir');
      expect(html).toContain('&lt;script&gt;');
    });

    it('isolates the page before the document is set: no script, every request aborted (pre-g5-security-hardening)', async () => {
      stubRecords(prisma, [makeRecord()]);
      pdfPage.setJavaScriptEnabled.mockClear();
      pdfPage.setRequestInterception.mockClear();
      pdfPage.on.mockClear();
      pdfPage.setContent.mockClear();

      await service.generatePdf(admin, q);

      expect(pdfPage.setJavaScriptEnabled).toHaveBeenCalledWith(false);
      expect(pdfPage.setRequestInterception).toHaveBeenCalledWith(true);
      const setContentAt = pdfPage.setContent.mock.invocationCallOrder[0];
      expect(pdfPage.setJavaScriptEnabled.mock.invocationCallOrder[0]).toBeLessThan(setContentAt);
      expect(pdfPage.setRequestInterception.mock.invocationCallOrder[0]).toBeLessThan(setContentAt);
      const [event, handler] = pdfPage.on.mock.calls[0] as unknown as [string, (r: { abort: (reason: string) => Promise<void> }) => void];
      expect(event).toBe('request');
      const abort = vi.fn(async () => undefined);
      handler({ abort });
      expect(abort).toHaveBeenCalledWith('blockedbyclient');
    });

    it('renders the disclosure into the document the PDF is printed from', async () => {
      stubRecords(prisma, [makeRecord(), voidedRecord()]);

      const pdf = await service.generatePdf(admin, q);

      // The bytes come from a stub, so what is asserted is the HTML the real
      // Chromium would have been handed — the E2E proves a real PDF arrives,
      // and nothing before this proved what was inside it.
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
      const html = pdfPage.setContent.mock.calls.at(-1)?.[0] as string;
      expect(html).toContain('Restatement:');
      expect(html).toContain('<h2>Withdrawn from this inventory</h2>');
    });

    it('says nothing about withdrawals when nothing was withdrawn', async () => {
      stubRecords(prisma, [makeRecord()]);

      const html = buildReportHtml(await service.assemble(admin, q));

      // An empty disclosure is a claim of its own; a clean year should read as
      // a clean year rather than as a report with an empty restatement table.
      expect(html).not.toContain('Restatement:');
      expect(html).not.toContain('Withdrawn from this inventory');
    });

    it('records what each artifact disclosed in the generation log', async () => {
      stubRecords(prisma, [makeRecord(), voidedRecord()]);
      const scoped = { ...q, subsidiaryId: 'sub-1' } as typeof q;

      await service.generateCsv(admin, scoped);
      await service.generateExcel(admin, scoped);
      await service.generatePdf(admin, scoped);

      // The record set moves afterwards, so this is not recoverable later: it
      // is the only place a generated report's restatement count survives.
      // Asserted for ALL THREE formats — pinning one leaves the others free to
      // log a zero — and with the scope, which makes the count meaningful.
      for (const exportType of ['csv', 'excel', 'pdf']) {
        expect(audit.record).toHaveBeenCalledWith(
          expect.objectContaining({ id: expect.any(String) }),
          expect.objectContaining({
            entity: 'report',
            action: 'generate',
            diff: expect.objectContaining({
              exportType,
              voidedCount: 1,
              // The summary's count — the report's own sum of its ledger
              // (LP4-03 K2) — one expression for all three formats, so two
              // exports of one selection cannot write different counts into an
              // append-only compliance log.
              recordCount: 1,
              subsidiaryId: 'sub-1',
              year: 2024,
              // LP4-03: the snapshot's clock, the badge and the coverage it
              // printed; the language for the two formats that have one.
              readAt: '2026-10-24 12:00',
              status: expect.any(String),
              coverage: { state: 'no_boundary' },
              ...(exportType === 'csv' ? {} : { language: 'en' }),
            }),
          }),
        );
      }
    });
  });

  // --- the column order every writer commits to -----------------------------

  /**
   * Golden assertions on column ORDER and MEMBERSHIP — one per format, per
   * table, plus the two total rows whose alignment is positional.
   *
   * They exist because the report writers hold THIRTEEN hand-maintained
   * literals (the PDF's `<th>`s and its `<td>`s, the Excel header and its rows,
   * the CSV header and its rows — once for the ledger and again for withdrawn
   * records — plus an Excel and a PDF total row) and nothing pinned their
   * order. Measured before writing these: a change that silently REORDERED
   * columns passed the whole suite. The CSV assertions read by column name, so
   * everything after position 3 was free to move; the PDF assertions are
   * label-based `toContain` over one HTML string, so its order was entirely
   * unconstrained; the Excel sheets pinned only a handful of positions.
   *
   * The three formats deliberately do NOT agree with one another. The PDF is a
   * printed A4 page: it drops the unit and anomaly columns and merges value
   * with unit, while carrying `Normalised` — which the other two lack — because
   * ISO 14064-1 §9.3.1 asks the reader to be able to recompute the figure. The
   * CSV alone carries the `voided_*` suffix, because its two row kinds share
   * one table rather than getting a second file. Every one of those divergences
   * is load-bearing, which is precisely why each writer needs its own golden:
   * there is no cross-format invariant to fall back on.
   */
  describe('the column order every writer commits to', () => {
    const withdrawnFixture = () =>
      makeRecord({
        id: 'rec-void',
        status: 'voided',
        periodValue: 'February',
        activityValue: 900,
        voidReason: 'Duplicate of the Istanbul HQ invoice for the same month.',
        voidedAt: new Date('2026-02-03T09:30:00.000Z'),
        voidedBy: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      });

    /** The `<tr>` containing a given phrase, whole. */
    const rowContaining = (html: string, phrase: string): string => {
      const i = html.indexOf(phrase);
      expect(i).toBeGreaterThan(-1);
      return html.slice(html.lastIndexOf('<tr>', i), html.indexOf('</tr>', i));
    };

    const excelHeader = async (sheetName: string): Promise<string[]> => {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const values = wb.getWorksheet(sheetName)!.getRow(1).values as string[];
      return values.slice(1); // exceljs pads index 0
    };

    it('CSV: the ledger header, in full and in order', async () => {
      stubRecords(prisma, [makeRecord(), withdrawnFixture()]);
      const csv = await service.generateCsv(admin, q);

      // Full-array equality, not a prefix. The previous assertion covered the
      // first three names, which left the twelve that carry every number.
      expect(csv.trim().split('\n')[0].split(',')).toEqual([
        'subsidiary', 'reporting_entity', 'category', 'reporting_period',
        'period_value', 'activity_value', 'activity_unit', 'tco2e', 'status',
        'evidence_files', 'anomaly_flag', 'voided_activity_value',
        'voided_tco2e', 'voided_at_utc', 'void_reason', 'voided_by',
        // LP3-03, appended after the disclosure so no column moved.
        'activity_type', 'calculation_inputs', 'scope2_market_based',
      ]);
    });

    it('CSV: the file opens with a UTF-8 BOM, before the first header byte', async () => {
      stubRecords(prisma, [makeRecord()]);
      const csv = await service.generateCsv(admin, q);

      // NOT trimmed, and that is the entire point of this test. Every other CSV
      // assertion in this file calls `.trim()` first, and `String.prototype.trim()`
      // strips U+FEFF — so before this existed, deleting the BOM left the whole
      // suite green and the only thing that would have failed was one Playwright
      // line. Asserted on BYTES, because what fails without it is a byte-level
      // decode: the response header says `charset=utf-8`, but that is gone once
      // the file is on disk, and Excel-on-Windows then reads a double-clicked
      // .csv with the ANSI codepage and mojibakes every Turkish name in it.
      expect(Buffer.from(csv, 'utf8').subarray(0, 3)).toEqual(
        Buffer.from([0xef, 0xbb, 0xbf]),
      );

      // ...and it is the WRITER's BOM, not the vocabulary's: inside `csvHeader()`
      // it would land within the first FIELD, where `csvField` re-examines it.
      expect(csvHeader().startsWith('subsidiary,')).toBe(true);
      expect(csv.slice(1).startsWith('subsidiary,')).toBe(true);
    });

    it('CSV: every row has exactly as many cells as the header, on both row kinds', async () => {
      stubRecords(prisma, [makeRecord(), withdrawnFixture()]);
      const lines = (await service.generateCsv(admin, q)).trim().split('\n');

      // The withdrawn row's four `Withdrawn` markers are placed by POSITION,
      // with nothing tying a marker to its column name. An arity check is what
      // catches a marker gained or lost when the columns move: the fixture is
      // comma-free on purpose, so a plain split is exact here.
      const width = lines[0].split(',').length;
      expect(width).toBe(19);
      for (const line of lines.slice(1)) {
        expect(line.split(',')).toHaveLength(width);
      }
    });

    it('Excel: the ledger sheet header, in full and in order', async () => {
      stubRecords(prisma, [makeRecord()]);
      expect(await excelHeader('Raw Activity Data')).toEqual([
        'Subsidiary', 'Reporting entity', 'Category', 'Reporting period',
        'Period', 'Activity value', 'Unit', 'tCO₂e', 'Status',
        'Evidence files', 'Anomaly flag', 'Activity type', 'Calculation inputs', 'Scope 2 market-based',
      ]);
    });

    it('Excel: the withdrawn sheet header, in full and in order', async () => {
      stubRecords(prisma, [makeRecord(), withdrawnFixture()]);
      expect(await excelHeader('Withdrawn Records')).toEqual([
        'Subsidiary', 'Reporting entity', 'Category', 'Reporting period',
        'Period', 'Activity value', 'Unit', 'tCO₂e removed',
        'Withdrawn (UTC)', 'Reason', 'Withdrawn by (user id)', 'Activity type', 'Calculation inputs', 'Scope 2 market-based',
      ]);
    });

    it('Excel: the total row lands under the column it totals', async () => {
      stubRecords(prisma, [makeRecord(), withdrawnFixture()]);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
      const sheet = wb.getWorksheet('Withdrawn Records')!;
      const header = (sheet.getRow(1).values as string[]).slice(1);
      const total = (sheet.getRow(3).values as unknown[]).slice(1);

      // The total row is seven empty strings and a number in a hand-counted
      // slot. Asserting the tonnage sits under `tCO₂e removed` — rather than at
      // literal index 8 — is what survives the columns being reordered, and
      // what fails if the padding stops matching the header.
      expect(total[0]).toBe('Total withdrawn');
      expect(total[header.indexOf('tCO₂e removed')]).toBe(0.44);
    });

    it('PDF: the ledger table headers, in full and in order', async () => {
      stubRecords(prisma, [makeRecord()]);
      const html = buildReportHtml(await service.assemble(admin, q));

      // Narrower than the other two BY DESIGN: no standalone unit column (it is
      // merged into Activity) and no anomaly column, because this is an A4
      // page. `Normalised` is here and nowhere else — ISO 14064-1 §9.3.1.
      expect(headersUnder(html, 'Activity records ledger')).toEqual([
        'Subsidiary', 'Reporting entity', 'Category', 'Period', 'Activity',
        'Normalised', 'tCO₂e', 'Status', 'Evidence',
      ]);
    });

    it('PDF: the withdrawn table headers, in full and in order', async () => {
      stubRecords(prisma, [makeRecord(), withdrawnFixture()]);
      const html = buildReportHtml(await service.assemble(admin, q));
      expect(headersUnder(html, 'Withdrawn from this inventory')).toEqual([
        'Subsidiary', 'Reporting entity', 'Category', 'Period', 'tCO₂e removed',
        'Withdrawn (UTC)', 'Reason', 'Withdrawn by',
      ]);
    });

    it('PDF: the total figure lands under the column it totals, formatted', async () => {
      stubRecords(prisma, [
        makeRecord(),
        makeRecord({ id: 'rec-void', status: 'voided', periodValue: 'February',
          voidReason: 'Duplicate of the Istanbul HQ invoice for the same month.',
          voidedAt: new Date('2026-02-03T09:30:00.000Z') }),
      ]);
      const html = buildReportHtml(await service.assemble(admin, q));
      const headers = headersUnder(html, 'Withdrawn from this inventory');
      const row = rowContaining(html, 'Total withdrawn');

      // The span arithmetic was asserted; where the figure LANDS was not. `4/1/2`
      // and `3/1/3` both sum to seven, and the second puts the tonnage under
      // "Period". Walk the spans to find the figure's real column index.
      let index = 0;
      let landed: string | null = null;
      for (const m of row.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)) {
        const span = Number(/colspan="(\d+)"/.exec(m[1])?.[1] ?? 1);
        if (m[2].includes('<strong>') && !m[2].includes('Total withdrawn')) {
          landed = headers[index];
        }
        index += span;
      }
      expect(landed).toBe('tCO₂e removed');

      // ...and it is the right number, formatted like every other figure on the
      // page. Printing `count` here made the footer contradict the banner three
      // lines above it, with the whole suite green.
      expect(row).toContain('<strong>0.4</strong>');
      // Right-aligned, like the column it sits under.
      expect(row).toMatch(/<td class="num"[^>]*><strong>0\.4<\/strong><\/td>/);
    });

    it('PDF: every numeric column is right-aligned, head and cell alike', async () => {
      stubRecords(prisma, [
        makeRecord({
          calculation: {
            tCo2e: 0.2071, factorId: 'f-gas', factorValue: 0.18227,
            factorUnit: 'kgCO2e/kWh', methodology: 'location-based',
            source: 'demo', version: '2024.1', geographyCode: 'TR',
            normalizedValue: 1136, normalizedUnit: 'kWh', conversionFactor: 11.36,
          },
        }),
      ]);
      const html = buildReportHtml(await service.assemble(admin, q));
      const start = html.indexOf('<h2>Activity records ledger</h2>');
      const thead = html.slice(start, html.indexOf('</thead>', start));
      const bodyStart = html.indexOf('<tbody>', start);
      const firstRow = html.slice(bodyStart, html.indexOf('</tr>', bodyStart));

      // `class="num"` has to be on BOTH, and the cell-binding tests check index
      // rather than class — so a mismatch between the two literals was invisible.
      // Sourcing them from one descriptor is the fix; this is what says so.
      // Only `tCO₂e` was pinned before, so dropping `num` from the other three
      // was silent.
      const heads = [...thead.matchAll(/<th(?:\s[^>]*)?>([\s\S]*?)<\/th>/g)];
      const cells = [...firstRow.matchAll(/<td([^>]*)>/g)];
      expect(cells).toHaveLength(heads.length);
      const NUMERIC = ['Activity', 'Normalised', 'tCO₂e', 'Evidence'];
      heads.forEach((h, i) => {
        const wantNum = NUMERIC.includes(h[1]);
        expect(h[0].includes('class="num"')).toBe(wantNum);
        expect(cells[i][1].includes('class="num"')).toBe(wantNum);
      });
    });

    it('PDF: the total row spans exactly the width of the table above it', async () => {
      stubRecords(prisma, [makeRecord(), withdrawnFixture()]);
      const html = buildReportHtml(await service.assemble(admin, q));
      const width = headersUnder(html, 'Withdrawn from this inventory').length;

      // The trailing span is DERIVED (`PDF_WITHDRAWN.length - 5`), so adding a
      // column moves both sides of this equality together and it cannot fail
      // from that any more — the eighth column proved it by landing green. What
      // it still holds: the derivation being replaced by a literal, and the
      // leading `4` drifting. What it did NOT hold until the line below, since
      // both keep the sum at the table's width: widening the tonnage to two
      // columns while shortening the filler to match, which straddles the
      // bolded figure across two columns of a filed page.
      const spanned = [...rowContaining(html, 'Total withdrawn').matchAll(/<td([^>]*)>/g)]
        .map((m) => Number(/colspan="(\d+)"/.exec(m[1])?.[1] ?? 1))
        .reduce((a, b) => a + b, 0);
      expect(spanned).toBe(width);
      expect(/<td class="num"([^>]*)>/.exec(rowContaining(html, 'Total withdrawn'))![1]).not.toContain(
        'colspan',
      );
    });
  });

  // --- the cells, bound to the headers above them ----------------------------

  /**
   * What #72's goldens do NOT reach, measured before writing this: the PDF's
   * `<td>` order is pinned by nothing at all. Every existing PDF cell assertion
   * is `toContain` over the whole document, and the goldens extract `<th>`
   * only — so swapping two cells in the row template puts a period value under
   * the Category heading with the entire suite green, including all three PDF
   * goldens.
   *
   * These bind cell INDEX to header INDEX. They read by name, which is what
   * makes them legible, but the lookup is positional, which is what makes them
   * bite. This is the prerequisite for consolidating the column literals: the
   * PDF half of that refactor is unverifiable without it.
   */
  describe('the cells sit under the headers they belong to', () => {
    /** Inner text of the first data row's `<td>`s, in document order. */
    const firstRowCells = (html: string, heading: string): string[] => {
      const start = html.indexOf(`<h2>${heading}</h2>`);
      expect(start).toBeGreaterThan(-1);
      const bodyStart = html.indexOf('<tbody>', start);
      const row = html.slice(bodyStart, html.indexOf('</tr>', bodyStart));
      return [...row.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].map((m) =>
        m[1].replace(/\s+/g, ' ').trim(),
      );
    };

    /** Header label -> the cell rendered beneath it. Fails loudly on a width
     *  mismatch rather than silently zipping the shorter of the two. */
    const cellsByHeader = (html: string, heading: string): Record<string, string> => {
      const headers = headersUnder(html, heading);
      const cells = firstRowCells(html, heading);
      expect(cells).toHaveLength(headers.length);
      return Object.fromEntries(headers.map((h, i) => [h, cells[i]]));
    };

    /** A record whose unit needs converting, so the `Normalised` column takes
     *  its REAL branch. No fixture in this file set these three fields, so
     *  every test that has ever run took the `&mdash;` path — the one column
     *  that exists for a named compliance reason (ISO 14064-1 §9.3.1) had zero
     *  cell coverage. */
    const convertedRecord = () =>
      makeRecord({
        category: 'Natural Gas',
        activityValue: 100,
        activityUnit: 'cubic_metres',
        calculation: {
          tCo2e: 0.2071,
          factorId: 'f-gas',
          factorValue: 0.18227,
          factorUnit: 'kgCO2e/kWh',
          methodology: 'location-based',
          source: 'demo',
          version: '2024.1',
          geographyCode: 'TR',
          normalizedValue: 1136,
          normalizedUnit: 'kWh',
          conversionFactor: 11.36,
        },
      });

    it('PDF ledger: every value under its own heading', async () => {
      stubRecords(prisma, [convertedRecord()]);
      const cells = cellsByHeader(
        buildReportHtml(await service.assemble(admin, q)),
        'Activity records ledger',
      );

      expect(cells['Subsidiary']).toBe('Energy');
      expect(cells['Category']).toBe('Natural Gas');
      expect(cells['Period']).toBe('January');
      expect(cells['Status']).toBe('approved');
      expect(cells['Evidence']).toBe('1');
      // Value AND unit in one cell: the PDF merges them because it is a
      // printed A4 page, which is why it has no standalone Unit column.
      expect(cells['Activity']).toBe('100 cubic_metres');
      // The compliance column, on its real branch at last. ISO 14064-1 §9.3.1
      // asks a reader to be able to recompute the figure, so the multiplier is
      // part of the cell and not decoration.
      expect(cells['Normalised']).toContain('1,136 kWh');
      expect(cells['Normalised']).toContain('11.36');
      // ONE decimal, because the PDF's formatter is `maximumFractionDigits: 1`
      // while the CSV emits full precision (0.2071). A real cross-format
      // divergence, pinned so a consolidation cannot quietly unify the two —
      // changing the printed rounding changes an artifact an auditor keeps.
      expect(cells['tCO₂e']).toBe('0.2');
    });

    it('PDF ledger: an unconvertible unit renders a dash, not a zero', async () => {
      stubRecords(prisma, [makeRecord()]);
      const cells = cellsByHeader(
        buildReportHtml(await service.assemble(admin, q)),
        'Activity records ledger',
      );
      // kWh needs no conversion, so there is nothing to state. A `0` here would
      // assert a measured quantity of zero.
      expect(cells['Normalised']).toBe('&mdash;');
      expect(cells['Activity']).toBe('1,000 kWh');
    });

    it('PDF withdrawn: every value under its own heading', async () => {
      stubRecords(prisma, [
        makeRecord(),
        makeRecord({
          id: 'rec-void',
          status: 'voided',
          periodValue: 'February',
          voidReason: 'Duplicate of the Istanbul HQ invoice for the same month.',
          voidedAt: new Date('2026-02-03T09:30:00.000Z'),
          voidedBy: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        }),
      ]);
      const cells = cellsByHeader(
        buildReportHtml(await service.assemble(admin, q)),
        'Withdrawn from this inventory',
      );

      expect(cells['Subsidiary']).toBe('Energy');
      expect(cells['Category']).toBe('Electricity');
      expect(cells['Period']).toBe('February');
      expect(cells['tCO₂e removed']).toBe('0.4'); // one decimal, as above
      expect(cells['Withdrawn (UTC)']).toBe('2026-02-03 09:30');
      expect(cells['Reason']).toContain('Duplicate of the Istanbul HQ');
      // The opaque id, printed verbatim and never resolved to a name.
      expect(cells['Withdrawn by']).toBe('7c9e6679-7425-40de-944b-e07fc1f90ae7');
      // The withdrawn table carries no activity quantity at all — an A4-width
      // decision, and the reason this table is 8 columns where Excel is 11.
      expect(Object.keys(cells)).not.toContain('Activity');
    });

    it('PDF withdrawn: an absent actor prints the em dash, not an empty cell', async () => {
      // `voided_by` is nullable in the schema (no FK, by design), so the branch
      // exists and needs a defined rendering. It takes the em dash because its
      // two siblings in this table do — where the CSV and Excel take `''` — and
      // an empty printed cell reads as a column the writer forgot rather than
      // as an actor the record does not carry.
      stubRecords(prisma, [
        makeRecord(),
        makeRecord({
          id: 'rec-void',
          status: 'voided',
          periodValue: 'February',
          voidReason: 'Duplicate of the Istanbul HQ invoice for the same month.',
          voidedAt: new Date('2026-02-03T09:30:00.000Z'),
          voidedBy: null,
        }),
      ]);
      const cells = cellsByHeader(
        buildReportHtml(await service.assemble(admin, q)),
        'Withdrawn from this inventory',
      );

      expect(cells['Withdrawn by']).toBe('—');
    });

    it('Excel: every data cell under its own header, both sheets', async () => {
      stubRecords(prisma, [
        convertedRecord(),
        makeRecord({
          id: 'rec-void',
          status: 'voided',
          periodValue: 'February',
          activityValue: 900,
          voidReason: 'Meter read against the wrong building.',
          voidedAt: new Date('2026-02-03T09:30:00.000Z'),
          voidedBy: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        }),
      ]);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);

      // #72 pinned row 1 — the HEADER — in full on both sheets. The DATA rows
      // were pinned at three positions on the ledger and four on withdrawn, so
      // a header and a row built by two traversals could fall out of step and
      // put Status under Evidence files with nothing failing.
      const pairs = (sheet: string) => {
        const ws = wb.getWorksheet(sheet)!;
        const header = (ws.getRow(1).values as string[]).slice(1);
        const data = (ws.getRow(2).values as unknown[]).slice(1);
        expect(data).toHaveLength(header.length);
        return Object.fromEntries(header.map((h, i) => [h, data[i]]));
      };

      const ledger = pairs('Raw Activity Data');
      expect(ledger['Subsidiary']).toBe('Energy');
      expect(ledger['Category']).toBe('Natural Gas');
      expect(ledger['Reporting period']).toBe('monthly');
      expect(ledger['Period']).toBe('January');
      expect(ledger['Unit']).toBe('cubic_metres');
      expect(ledger['Status']).toBe('approved');
      expect(ledger['Evidence files']).toBe(1);
      // Numbers, not strings: a stringified tCO₂e stops summing in the
      // workbook an auditor opens.
      expect(ledger['Activity value']).toBe(100);
      expect(typeof ledger['tCO₂e']).toBe('number');

      const withdrawn = pairs('Withdrawn Records');
      expect(withdrawn['Subsidiary']).toBe('Energy');
      expect(withdrawn['Period']).toBe('February');
      expect(withdrawn['Unit']).toBe('kWh');
      expect(withdrawn['Activity value']).toBe(900);
      expect(withdrawn['Withdrawn (UTC)']).toBe('2026-02-03 09:30');
      expect(withdrawn['Reason']).toContain('wrong building');
      expect(withdrawn['Withdrawn by (user id)']).toBe('7c9e6679-7425-40de-944b-e07fc1f90ae7');
      expect(typeof withdrawn['tCO₂e removed']).toBe('number');
    });
  });


});

/**
 * The column vocabulary, and the guarantees that are types rather than tests.
 *
 * `apps/api/tsconfig.json` does not extend the root config and does not set
 * `strict`, so `strictFunctionTypes` is OFF in this package and parameters are
 * checked bivariantly — the usual "contravariance rejects the wrong row type"
 * protection does not exist here. What does hold is the writers' concrete
 * signatures, and these probes are what keep them honest: `pnpm typecheck`
 * includes `src`, so a `@ts-expect-error` that stops erroring FAILS THE BUILD
 * the day the guarantee is lost. That is the whole reason they are here rather
 * than in a comment.
 */
describe('report column descriptors', () => {
  const ledgerRow: ReportLedgerRow = {
    subsidiaryName: 'Energy', locationId: null, locationName: null,
    category: 'Electricity', periodValue: 'January', reportingPeriod: 'monthly',
    activityType: null,
    factorStanding: { code: 'pre_release', text: 'Not authoritative (written before factor releases)' },
    activityValue: 1000, activityUnit: 'kWh', calculationInputs: '', calculationInputsCsv: '', tCo2e: 0.44, status: 'approved',
    evidenceCount: 1, anomalyFlag: false, anomalyEvaluated: true, anomalyLegacy: false, anomalyCeiling: false,
    anomalyBaselinePriorCount: 3,
  };
  const withdrawnRow: ReportWithdrawnRow = {
    ...ledgerRow, status: 'voided', voidReason: 'Duplicate invoice.',
    voidedAt: '2026-02-03 09:30', voidedBy: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  };

  it('refuses a withdrawn row in the ledger writer, at compile time', () => {
    // @ts-expect-error `'voided'` is not in `Exclude<ActivityRecordStatus, 'voided'>`.
    // This is the guarantee `ReportLedgerRow.status` exists to provide: a
    // withdrawn figure written as a counted ledger row is back inside every
    // total the record was deliberately taken out of.
    csvLedgerRow(withdrawnRow);
    // The right way round still compiles, so the probe above is about the
    // status and not about some unrelated shape mismatch.
    expect(csvLedgerRow(ledgerRow).split(',')[csvHeader().split(',').indexOf('status')]).toBe('approved');
  });

  it('refuses a withdrawn row in the EXCEL ledger writer too', () => {
    // F1 shipped three writer entry points with one probe; F2 added three more
    // with none, so the "concrete signatures plus `@ts-expect-error`" guarantee
    // was half-applied. Widening `excelLedgerRow` to accept both row kinds
    // typechecked clean and passed the whole suite — a second door into the
    // counted ledger sheet.
    // @ts-expect-error `'voided'` is not in `Exclude<ActivityRecordStatus, 'voided'>`.
    excelLedgerRow(withdrawnRow);
    expect(excelLedgerRow(ledgerRow)[excelLedgerHeader().indexOf('Status')]).toBe('approved');
  });

  it('marks every aggregatable column on a withdrawn row, and only those', () => {
    const header = csvHeader().split(',');
    const cells = csvWithdrawnRow(withdrawnRow).split(',');
    const at = (name: string) => cells[header.indexOf(name)];

    // Hand-written, NOT derived from `BODY_COLUMNS`. Deriving it would make the
    // assertion "the marker appears wherever the descriptor says it should",
    // which is a tautology that passes with `anomaly_flag` dropped from the
    // set. This list is the independent statement of the requirement.
    for (const column of ['activity_value', 'tco2e', 'evidence_files', 'anomaly_flag']) {
      expect(at(column)).toBe('Withdrawn');
    }
    // ...and ONLY those. Every other body column keeps its real value, which is
    // what proves "aggregatable" and not "on a withdrawn row" is the rule. The
    // first cut of this test asserted two of the nine and called itself "only
    // those": marking `reporting_period` passed the entire suite.
    const unmarked: Record<string, string> = {
      subsidiary: 'Energy', reporting_entity: 'Whole subsidiary',
      category: 'Electricity', reporting_period: 'monthly',
      period_value: 'January', activity_unit: 'kWh', status: 'voided',
    };
    for (const [column, value] of Object.entries(unmarked)) {
      expect(at(column)).toBe(value);
    }
    // ...and the disclosure block is never marked: blanking it would leave a
    // file saying a figure was withdrawn and refusing to say what.
    expect(at('voided_activity_value')).toBe('1000');
    expect(at('voided_tco2e')).toBe('0.44');
    // Including the actor: it is a disclosure, so the marker rule must not
    // reach it either. A `WITHDRAWN` here would name no one while looking like
    // an answer.
    expect(at('voided_by')).toBe('7c9e6679-7425-40de-944b-e07fc1f90ae7');
  });

  it('accounts for every marker, so deleting the compile-time guard fails here too', () => {
    // `_markerParity` can be deleted outright: it compiles, and the suite stays
    // green. This restates the same accounting invariant at runtime so the
    // guard cannot be removed silently.
    //
    // NOT the harmful tautology the sibling test avoids: that one would derive
    // the EXPECTED MARKER SET from `BODY_COLUMNS` and assert the writer matches
    // it. This asserts that every aggregatable column is either restated by a
    // disclosure column or listed as deliberately undisclosed — a claim about
    // the declarations' consistency, which is what the type check states.
    const restated = new Set<string>(
      DISCLOSURE_COLUMNS.map((d) => d.restates).filter((k) => k !== null),
    );
    const exempt = new Set<string>(MARKED_WITHOUT_DISCLOSURE);
    for (const column of BODY_COLUMNS.filter((c) => c.aggregatable)) {
      const key: string = column.key;
      expect(restated.has(key) || exempt.has(key)).toBe(true);
    }
    // And nothing is exempted that is not actually marked — an unbounded escape
    // hatch would let a column be excused from a rule it never had.
    for (const key of MARKED_WITHOUT_DISCLOSURE) {
      expect(BODY_COLUMNS.find((c) => (c.key as string) === key)?.aggregatable).toBe(true);
    }
  });

  it('leaves the disclosure block empty on a counted row', () => {
    const header = csvHeader().split(',');
    const cells = csvLedgerRow(ledgerRow).split(',');
    for (const column of [
      'voided_activity_value', 'voided_tco2e', 'voided_at_utc', 'void_reason', 'voided_by',
    ]) {
      expect(cells[header.indexOf(column)]).toBe('');
    }
  });

  /**
   * The printed actor column's wrap opt-in.
   *
   * `brk` is a one-word flag whose whole effect lives in CSS, which makes it the
   * kind of thing a later cleanup deletes ("this class isn't in the stylesheet
   * I'm reading"). Nothing else fails when it goes: the column still renders,
   * every golden still passes, and the only symptom is a 36-char id with
   * nowhere to break widening the withdrawn table off the A4 page — in a PDF
   * nobody re-renders during review.
   */
  it('marks the actor column as breakable, on both the header and the cell', () => {
    expect(pdfWithdrawnHeadRow()).toContain('<th class="brk">Withdrawn by</th>');
    expect(pdfWithdrawnRow(withdrawnRow)).toContain(
      `<td class="brk">${withdrawnRow.voidedBy}</td>`,
    );
    // ...and nowhere else: it is the only column whose value is an unbreakable
    // token, and applying it broadly is what narrows unrelated columns. The
    // LEDGER is the table that regression was measured on (Status 67px → 57px),
    // so it is the one this has to check — the withdrawn table alone let
    // `brk: true` on a ledger column through.
    expect(pdfWithdrawnHeadRow().match(/class="brk"/g)).toHaveLength(1);
    expect(pdfLedgerHeadRow()).not.toContain('brk');
    expect(pdfLedgerRow(ledgerRow)).not.toContain('brk');
  });

  it('derives the withdrawn total row from the withdrawn sheet, not the body columns', () => {
    // Until the actor column landed, this was held by an arity assertion: the
    // sheet had 10 slots against 11 excel-bearing body columns, so the
    // copy-paste from `excelLedgerRow` produced a row of the wrong length. The
    // eleventh column made both lists 11 and that check stopped discriminating
    // — silently, with the suite green. The `Reason` slot carries the
    // uncalculated-count note and exists on THIS list only, so reading it by
    // name is what distinguishes the two derivations. The totals are built
    // here rather than taken from a fixture: the surviving assertion elsewhere
    // only fires when a fixture happens to include an uncalculated record.
    const header = excelWithdrawnHeader();
    const total = excelWithdrawnTotalRow({ count: 2, tCo2e: 1.5, uncalculatedCount: 1 });

    expect(total).toHaveLength(header.length);
    expect(total[header.indexOf('tCO₂e removed')]).toBe(1.5);
    expect(total[header.indexOf('Reason')]).toBe('1 of these carry no emissions figure');
    expect(total[header.indexOf('Withdrawn by (user id)')]).toBe('');
  });

  it('leaves the actor cell empty in the data formats when a withdrawal carries none', () => {
    // The PDF's em dash was pinned; its CSV and Excel counterparts were not, so
    // `?? ''` could become `?? 'unknown'` — a filed artifact naming an actor
    // nobody is — or lose the guard entirely, which prints the literal `null`
    // through `csvField(String(null))`. The divergence between the two
    // renderings is deliberate and now pinned on both sides of it.
    const noActor = { ...withdrawnRow, voidedBy: null };
    const header = csvHeader().split(',');

    expect(csvWithdrawnRow(noActor).split(',')[header.indexOf('voided_by')]).toBe('');
    expect(
      excelWithdrawnRow(noActor)[excelWithdrawnHeader().indexOf('Withdrawn by (user id)')],
    ).toBe('');
    expect(pdfWithdrawnRow(noActor)).toContain('<td class="brk">—</td>');
  });

  it('emits one class attribute however many flags a column sets', () => {
    // `<td class="num" class="brk">` is valid-looking HTML where the browser
    // keeps the first and drops the rest, so the second flag would do nothing.
    // No shipped column sets both, which is exactly why this is asserted on the
    // helper rather than on a rendered row.
    const slot = (num?: boolean, brk?: boolean) => ({ label: 'x', num, brk, cell: () => 'v' });
    expect(pdfClass(slot(true, true))).toBe(' class="num brk"');
    expect(pdfClass(slot(true, false))).toBe(' class="num"');
    expect(pdfClass(slot(false, true))).toBe(' class="brk"');
    expect(pdfClass(slot())).toBe('');
  });
});

/**
 * The forged-ledger-row control, held on EVERY column rather than on two.
 *
 * A per-column bypass sweep measured the gap before this test existed: routing
 * one column around the cell writer failed something for only 2 of the 15 —
 * `period_value` and `void_reason`. `subsidiary`, `reporting_entity` and all
 * four `voided_*` columns were silent, and the first two are user-supplied free
 * text. A location named `Warehouse\rTotal,,,,,,,,,,999999,,,,` puts a
 * fabricated row in a filed CSV behind no database row and no audit entry.
 *
 * RE-MEASURED on this branch, because the figure above is about `main` and a
 * stale coverage number reads as a current one: the ledger now catches **6 of
 * 16** (`subsidiary`, `reporting_entity`, `category`, `reporting_period`,
 * `period_value`, `activity_unit`) and the withdrawn row **7 of 16** (those six
 * plus `void_reason`) — up from 2, which is what the withdrawn matrix below
 * bought. The ten and nine that survive are `activity_value`, `tco2e`,
 * `status`, `evidence_files`, `anomaly_flag`, the `voided_*` block and the
 * `WITHDRAWN` markers: every one is system-generated, and none can carry a
 * character a user typed. Every column that CAN is covered in both writers.
 *
 * The shipped writer is uniform, so this is coverage rather than a defect. It
 * lands here because THIS package created the structure the risk needs: on
 * `main` all fifteen cells were inline expressions in one array literal inside
 * `generateCsv`, visible in a screenful; they are now eleven lambdas in another
 * file, and F2/F3 add per-format renderers where a different escaper (HTML for
 * the PDF) is genuinely needed. That is the moment someone puts escaping inside
 * a renderer, and 14 of 16 columns would not notice.
 */
describe('no column can opt out of CSV neutralisation', () => {
  /** Simultaneously a formula, a field-splitter and a record-splitter. */
  const HOSTILE = '=HYPERLINK("evil"),\rTotal,,,999999';

  /**
   * The same attack behind whitespace. A spreadsheet skips leading whitespace
   * before deciding a cell is a formula, so a guard anchored at index 0 sees a
   * harmless space and lets the payload through — unprefixed AND, carrying no
   * separator of its own here, unquoted.
   */
  const PAYLOADS = [
    ['bare', HOSTILE],
    ['space-led', `   ${HOSTILE}`],
    ['tab-led', `\t${HOSTILE}`],
    ['nbsp-led', `\u00A0@SUM(A1)`],
    // The pure shape of the defect, and the reason it was invisible: no
    // separator of its own, so the quote test does not catch it either and the
    // payload reaches the file completely untouched. The three above all carry
    // HOSTILE's `,` and `\r`, so they are quoted whatever the guard does.
    ['space-led, no separator', '   =SUM(A1)'],
  ] as const;

  /**
   * Would a spreadsheet execute this cell on open?
   *
   * It strips leading whitespace FIRST, and that is the whole point: asserting
   * `/^[=+\-@]/` against the raw cell asks the writer's own regex about the
   * writer, and `   =SUM(A1)` passes it while executing.
   */
  const executable = (cell: string) => /^[=+\-@]/.test(cell.replace(/^\s+/, ''));

  /** A minimal RFC-4180 reader, written independently of the writer: counting
   *  `\n` would miss exactly the `\r` forgery this exists to catch. */
  const records = (csv: string): string[][] => {
    const out: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < csv.length; i++) {
      const c = csv[i];
      if (quoted) {
        if (c === '"' && csv[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\r' || c === '\n') {
        if (c === '\r' && csv[i + 1] === '\n') i++;
        row.push(field); out.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); out.push(row); }
    return out;
  };

  const base: ReportLedgerRow = {
    subsidiaryName: 'Energy', locationId: null, locationName: null,
    category: 'Electricity', periodValue: 'January', reportingPeriod: 'monthly',
    activityType: null,
    factorStanding: { code: 'pre_release', text: 'Not authoritative (written before factor releases)' },
    activityValue: 1000, activityUnit: 'kWh', calculationInputs: '', calculationInputsCsv: '', tCo2e: 0.44, status: 'approved',
    evidenceCount: 1, anomalyFlag: false, anomalyEvaluated: true, anomalyLegacy: false, anomalyCeiling: false,
    anomalyBaselinePriorCount: 3,
  };

  /**
   * Every string-typed field that can reach a cell.
   *
   * `locationName` is the one that does not mean what its case names say: it
   * reaches the cell through `entityLabel`, which calls `.trim()`, and JS
   * `trim()` strips space, tab, NBSP and BOM — so its four payloads all arrive
   * at the writer identical to `bare`. Kept because the bare case is real
   * coverage of the column; do not read its whitespace variants as evidence
   * that the whitespace path is exercised there.
   */
  const STRING_FIELDS = [
    'subsidiaryName', 'locationName', 'category', 'periodValue',
    'reportingPeriod', 'activityUnit',
  ] as const;

  it.each(
    STRING_FIELDS.flatMap((field) =>
      PAYLOADS.map(([label, payload]) => [field, label, payload] as const),
    ),
  )('neutralises a %s payload arriving through %s', (field, _label, payload) => {
    const row = { ...base, [field]: payload } as ReportLedgerRow;
    const csv = `${csvHeader()}\n${csvLedgerRow(row)}\n`;
    const parsed = records(csv);

    // ONE header and ONE data row. A bare `\r` reaching the file unquoted
    // splits the row, and the extra line is a ledger entry nobody wrote.
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toHaveLength(csvHeader().split(',').length);
    // ...and nothing a spreadsheet would execute on open.
    for (const cell of parsed[1]) expect(executable(cell)).toBe(false);
  });

  /**
   * The withdrawn writer takes the SAME matrix, and it earned it: a measured
   * bypass sweep on the one hand-built case this replaces caught 2 columns of
   * 15, against the ledger's 6. `reporting_entity`, `category`, `period_value`
   * and `activity_unit` all carry user free text on a withdrawn row and none
   * of them was covered. The realistic regression — escaping migrating into a
   * `CsvSlot.cell` — hits both writers, so the ledger case would catch it; a
   * withdrawn-only special case would not, and this file already contains one
   * (the `WITHDRAWN` marker).
   */
  const WITHDRAWN_FIELDS = [...STRING_FIELDS, 'voidReason'] as const;

  it.each(
    WITHDRAWN_FIELDS.flatMap((field) =>
      PAYLOADS.map(([label, payload]) => [field, label, payload] as const),
    ),
  )('neutralises a %s payload arriving through %s on the withdrawn row', (field, _label, payload) => {
    const row = {
      ...base, status: 'voided', voidReason: 'superseded',
      voidedAt: '2026-02-03 09:30', [field]: payload,
    } as ReportWithdrawnRow;
    const parsed = records(`${csvHeader()}\n${csvWithdrawnRow(row)}\n`);
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toHaveLength(csvHeader().split(',').length);
    for (const cell of parsed[1]) expect(executable(cell)).toBe(false);
  });
});


describe('ReportsService — activity types and factor standing (LP3-03)', () => {
  let prisma: PrismaMock;
  let service: ReportsService;
  const placeholderRelease = { id: 'rel-p', publisher: 'TonyAI prototype', title: 't', edition: '2026.1', ordinal: 202601, status: 'placeholder', sourceUrl: null, licence: null, publishedAt: null, gwpSet: null };
  const authoritativeRelease = { ...placeholderRelease, id: 'rel-a', publisher: 'DESNZ', edition: '2026', ordinal: 1, status: 'authoritative' };
  const v2 = (overrides: Record<string, unknown>) => ({
    tCo2e: 0.0268, factorId: 'f-diesel', factorValue: 2.6841, factorUnit: 'kgCO2e/litre', methodology: 'standard-factor (diesel)',
    source: 'demo', version: '2026.1', geographyCode: 'UK', snapshotSchema: 2, activityType: 'diesel', gas: 'CO2e',
    gasCoverage: 'all_ghg', calorificBasis: 'not_applicable', scope2Method: 'not_applicable', dataYear: 2026, yearPolicy: 'exact',
    factorRelease: placeholderRelease, conversion: null, ...overrides,
  });

  beforeEach(() => {
    prisma = createPrismaMock();
    service = new ReportsService(
      prisma as unknown as PrismaService,
      auditMock(),
      new PdfRenderer(),
    );
  });

  it('names a typed record\'s activity in every format, on both row kinds — and its standing', async () => {
    const diesel = makeRecord({ id: 'rec-d', category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', calculation: v2({}) });
    const voidedDiesel = makeRecord({
      id: 'rec-v', category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', periodValue: 'March', status: 'voided',
      voidReason: 'Entered twice for the same month.', voidedAt: new Date('2026-04-01T00:00:00Z'), voidedBy: 'u-1',
      calculation: v2({}),
    });
    // An authoritative electricity figure beside it: one of two is not.
    const grid = makeRecord({ id: 'rec-e', calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity', factorRelease: authoritativeRelease }) });
    stubRecords(prisma, [diesel, grid, voidedDiesel]);
    const noNotes = { ...q, includeMethodologyNotes: false } as ReportQueryDto;

    // CSV: activity_type then factor_standing, last on BOTH row kinds — the
    // withdrawn row keeps them (identifying, never marked).
    const csv = (await service.generateCsv(admin, noNotes)).trim().split('\n');
    // Before LP4-02 PR5's two trailing columns (calculation inputs, Scope 2 market-based).
    const tail = (line: string) => line.split(',').at(-3);
    expect(csv.slice(1).map(tail)).toEqual(['diesel', '', 'diesel']);

    // Excel: the label and the sentence, last on the ledger and the withdrawn sheet.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await service.generateExcel(admin, noNotes)) as unknown as ArrayBuffer);
    const lastTwo = (sheet: string, row: number) => {
      const header = wb.getWorksheet(sheet)!.getRow(1).values as unknown[];
      const at = header.indexOf('Activity type');
      return (wb.getWorksheet(sheet)!.getRow(row).values as unknown[]).slice(at, at + 1);
    };
    expect(lastTwo('Raw Activity Data', 2)).toEqual(['Diesel']);
    expect(lastTwo('Withdrawn Records', 2)).toEqual(['Diesel']);

    // PDF: the ledger's Category cell, with no appendix to borrow the text from.
    const data = await service.assemble(admin, noNotes);
    const html = buildReportHtml(data);
    expect(html).toContain('<td>Other fuels (Diesel)</td>');
    // No appendix, so the note does not point at one.
    expect(html).not.toContain('1 of 2 calculated figures is computed from emission factors or unit conversions that are NOT authoritative');
    expect(html).not.toContain('standing is in the appendix');
  });

  it('prints the appendix\'s release and standing cells, and the zero-figure note', async () => {
    stubRecords(prisma, [makeRecord({ id: 'r1', category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', calculation: v2({}) })]);
    const html = buildReportHtml(await service.assemble(admin, q));
    expect(html).toContain('<td>TonyAI prototype 2026.1 (2026.1)</td><td></td>');
    // The appendix row names the activity too (Category, then Geography).
    expect(html).toContain('<tr><td>Other fuels (Diesel)</td><td>UK</td>');
    expect(html).not.toContain('Each factor’s standing is in the appendix.');
    // An implicit category's own activity adds nothing to the label.
    stubRecords(prisma, [makeRecord({ calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity' }) })]);
    // The appendix row (Category, then Geography) — not the summary table's.
    expect(buildReportHtml(await service.assemble(admin, q))).toMatch(/<tr><td>Electricity<\/td><td>UK<\/td>/);
    // No calculated figure at all.
    stubRecords(prisma, [makeRecord({ calculation: { reasonCode: 'no_emission_factor', reason: 'r', snapshotSchema: 1 } })]);
    expect(buildReportHtml(await service.assemble(admin, q))).not.toContain('<tr><td>Other fuels (Diesel)</td>');
  });

  it('retains the source citation and demo designation of historical seed calculations', async () => {
    const source = 'Fixture citation — 2026 demo placeholder, NOT an authoritative value';
    stubRecords(prisma, [makeRecord({ calculation: v2({ source }) })]);
    const report = await service.assemble(admin, q);
    expect(report.factors[0].source).toBe('Fixture citation — 2026 demo placeholder');
    expect(buildReportHtml(report)).not.toContain('NOT an authoritative value');
  });

  it('labels a factor\'s `unspecified` lookup "Not specified", and an unknown token as itself', () => {
    expect(activityTypeLabel({ category: 'Fuel', activityType: 'unspecified' })).toBe('Not specified');
    expect(activityTypeLabel({ category: 'Fuel', activityType: 'kerosene_x' })).toBe('kerosene_x');
    expect(activityTypeLabel({ category: 'Fuel', activityType: null })).toBe('');
  });

  it('states each factor\'s standing by the whole path, and the report\'s factor note by its figures', async () => {
    stubRecords(prisma, [
      makeRecord({ id: 'r1', category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', calculation: v2({}) }),
      makeRecord({
        id: 'r2', category: 'Natural Gas', periodValue: 'February',
        calculation: v2({ factorId: 'f-gas', activityType: 'natural_gas', factorRelease: authoritativeRelease,
          conversion: { id: 'c', fromUnit: 'cubic_metres', toUnit: 'kWh', multiplier: 11.36, calorificBasis: 'gross', referenceConditions: null, basis: 'b', dataYear: 2026, release: placeholderRelease } }),
      }),
      makeRecord({ id: 'r3', periodValue: 'March', calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity', factorRelease: authoritativeRelease }) }),
      makeRecord({ id: 'r4', periodValue: 'April' }),
    ]);
    const data = await service.assemble(admin, q);
    const standing = data.factors.map((f) => [f.category, f.standing, f.release, f.activityType]);
    expect(standing).toEqual([
      ['Fuel', 'Not authoritative (placeholder)', 'TonyAI prototype 2026.1', 'diesel'],
      // An authoritative factor behind a placeholder conversion is not authoritative.
      ['Natural Gas', 'Not authoritative (placeholder conversion)', 'DESNZ 2026', 'natural_gas'],
      ['Electricity', 'Authoritative', 'DESNZ 2026', 'grid_electricity'],
      // The fixture's default record: a snapshot written before releases.
      ['Electricity', 'Not authoritative (written before factor releases)', 'Pre-release prototype library', null],
    ]);
    expect([data.calculatedRecords, data.nonAuthoritativeRecords]).toEqual([4, 3]);
    const html = buildReportHtml(data);
    expect(html).not.toContain('3 of 4 calculated figures are computed from emission factors or unit conversions that are NOT authoritative');
    expect(html).not.toContain('prototype demo emission factors');
  });

  it('gives a gross energy bill its own appendix line, so its gross-to-net step is neither hidden nor stated for net bills (ng-kwh-engine)', async () => {
    const bill = (id: string, periodValue: string, gross: boolean) => makeRecord({
      id, category: 'Natural Gas', periodValue, activityUnit: 'kWh',
      calculation: {
        ...v2({ factorId: 'f-tr-gas', activityType: 'natural_gas', geographyCode: 'TR', calorificBasis: 'net', factorRelease: authoritativeRelease }),
        snapshotSchema: 3, refrigerantTerms: null,
        parameters: gross ? [{ name: 'grossToNetRatio', value: 8250 / 9155, origin: 'derived' }] : [],
        parameterRows: [],
        ...(gross ? { conversionApplied: true, conversionFactor: 8250 / 9155, conversionBasis: 'gross to net calorific basis × reference_ncv / reference_gcv' } : {}),
      },
    });
    for (const order of [[false, true], [true, false]]) {
      stubRecords(prisma, [bill('r-a', 'January', order[0]), bill('r-b', 'February', order[1])]);
      const data = await service.assemble(admin, q);
      const lines = data.factors.filter((f) => f.category === 'Natural Gas');
      expect(lines).toHaveLength(2);
      expect(lines.filter((f) => f.conversionBasis?.includes('gross to net'))).toHaveLength(1);
    }
  });

  it('gives kWh and MWh records of one factor a line each, in either order, so MWh\'s ×1,000 is never lent to kWh or lost (ng-kwh-engine review)', async () => {
    const MWH = 'definitional — 1 MWh = 1,000 kWh (exact)';
    const reading = (id: string, periodValue: string, unit: 'kWh' | 'MWh') => makeRecord({
      id, periodValue, activityUnit: unit,
      calculation: v2({
        factorId: 'f-el', activityType: 'grid_electricity', factorRelease: authoritativeRelease,
        ...(unit === 'MWh' ? { conversionApplied: true, conversionFactor: 1000, conversionBasis: MWH } : {}),
      }),
    });
    for (const units of [['kWh', 'MWh'], ['MWh', 'kWh']] as const) {
      stubRecords(prisma, [reading('r-1', 'January', units[0]), reading('r-2', 'February', units[1])]);
      const lines = (await service.assemble(admin, q)).factors.filter((f) => f.category === 'Electricity');
      expect(lines).toHaveLength(2);
      expect(lines.filter((f) => f.conversionBasis === MWH)).toHaveLength(1);
      expect(lines.filter((f) => f.conversionBasis === undefined)).toHaveLength(1);
    }
  });

  // calc-engine-v2-1-conformance (architect review P2-2): a leakage figure scaled
  // by a company's gas composition is named as that, never as a unit conversion.
  it('names a company gas composition as such in the factor appendix, beside a figure at the default', async () => {
    const BASIS = "The company's network gas composition, 0.75 kg/Sm³ and methane share 0.96, over the release's default 0.7409 kg/Sm³ and 0.92 (specification v2.1 §2.4)";
    const leak = (id: string, periodValue: string, company: boolean) => makeRecord({
      id, category: 'Fugitive Gas', periodValue, activityUnit: 'standard_cubic_metres',
      calculation: {
        ...v2({ factorId: 'f-tr-leak', activityType: 'gas_network_leakage', geographyCode: 'TR', factorRelease: authoritativeRelease }),
        snapshotSchema: 3, refrigerantTerms: null, parameterRows: [],
        parameters: [
          { name: 'networkGasDensityKgPerSm3', value: company ? 0.75 : 0.7409, origin: company ? 'company_profile' : 'default' },
          { name: 'networkGasMethaneShare', value: company ? 0.96 : 0.92, origin: company ? 'company_profile' : 'default' },
        ],
        ...(company ? { conversionApplied: true, conversionFactor: (0.75 * 0.96) / (0.7409 * 0.92), conversionBasis: BASIS } : {}),
      },
    });
    stubRecords(prisma, [leak('r-a', 'January', true), leak('r-b', 'February', false)]);
    const data = await service.assemble(admin, q);
    const lines = data.factors.filter((f) => f.category === 'Fugitive Gas');
    expect(lines.map((f) => [f.conversionBasis ?? null, f.gasComposition ?? false]).sort()).toEqual([[BASIS, true], [null, false]].sort());
    const html = buildReportHtml(data);
    expect(html).toMatch(/Scaled by the company(&#39;|&#x27;|'|’)s network gas composition before this factor/);
    expect(html).not.toContain('Unit conversion applied before this factor');
  });

  it('calls a snapshot written before releases not authoritative, and says so when every figure is', async () => {
    stubRecords(prisma, [makeRecord()]);
    const data = await service.assemble(admin, q);
    expect(data.factors[0]).toMatchObject({ standing: 'Not authoritative (written before factor releases)', release: 'Pre-release prototype library', activityType: null });
    expect(buildReportHtml(data)).not.toContain('Every calculated figure is computed from emission factors or unit conversions that are NOT authoritative');
  });

  it('says every figure is authoritative only when every path is', async () => {
    stubRecords(prisma, [makeRecord({ calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity', factorRelease: authoritativeRelease }) })]);
    prisma.factorRelease.findMany.mockResolvedValue([{ id: 'rel-a', status: 'authoritative', sealedAt: new Date('2025-03-01T00:00:00Z'), withdrawnAt: null, withdrawalReason: null }]);
    const report = await service.assemble(admin, q);
    expect(report.nonAuthoritativeRecords).toBe(0);
    expect(report.factors[0].sealedAt).toBe('2025-03-01T00:00:00.000Z');
    expect(report.records[0].factorStanding?.code).toBe('authoritative');
    expect(buildReportHtml(report)).not.toContain('using authoritative emission-factor releases');
  });

  it('reports a figure whose release was withdrawn since as withdrawn — never by the status frozen in its snapshot', async () => {
    stubRecords(prisma, [makeRecord({ calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity', factorRelease: authoritativeRelease }) })]);
    prisma.factorRelease.findMany.mockResolvedValue([
      { id: 'rel-a', status: 'withdrawn', sealedAt: new Date('2025-05-01T00:00:00Z'), withdrawnAt: new Date('2027-03-01T10:00:00Z'), withdrawalReason: 'Erratum: superseded by 2026.2' },
    ]);
    const data = await service.assemble(admin, q);
    expect(data.factors[0].sealedAt).toBe('2025-05-01T00:00:00.000Z');
    expect(data.factors[0].standing).toBe('Factor release DESNZ 2026 withdrawn on 2027-03-01 — not authoritative: Erratum: superseded by 2026.2');
    expect(data.records[0].factorStanding?.code).toBe('withdrawn');
    expect(data.nonAuthoritativeRecords).toBe(1);
    expect(prisma.factorRelease.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['rel-a'] } },
      select: { id: true, status: true, sealedAt: true, withdrawnAt: true, withdrawalReason: true },
    });
    const html = buildReportHtml(data);
    expect(html).not.toContain('using authoritative emission-factor releases');
    // Stated as of now, and never recalculated — in the note and the appendix.
    expect(html).toContain('<td>2025-05-01</td>');
  });

  it('codes a fixture path as fixture, and looks up the releases of withdrawn (voided) records too', async () => {
    const fixtureRelease = { ...placeholderRelease, id: 'rel-f', publisher: 'TonyAI test fixture', edition: '0000-E2E', ordinal: 1, status: 'fixture' };
    const voidedOnAuthoritative = makeRecord({
      id: 'rec-v', periodValue: 'March', status: 'voided', voidReason: 'Entered twice.', voidedAt: new Date('2026-04-01T00:00:00Z'), voidedBy: 'u-1',
      calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity', factorRelease: { ...authoritativeRelease, id: 'rel-v' } }),
    });
    stubRecords(prisma, [makeRecord({ calculation: v2({ factorRelease: fixtureRelease }) }), voidedOnAuthoritative]);
    prisma.factorRelease.findMany.mockResolvedValue([{ id: 'rel-v', status: 'withdrawn', sealedAt: new Date('2025-05-01T00:00:00Z'), withdrawnAt: new Date('2027-01-05T00:00:00Z'), withdrawalReason: 'Erratum' }]);
    const data = await service.assemble(admin, q);
    expect(data.records[0].factorStanding).toEqual({ code: 'fixture', text: 'Not authoritative (fixture)' });
    expect(prisma.factorRelease.findMany.mock.calls[0][0].where.id.in).toEqual(expect.arrayContaining(['rel-f', 'rel-v']));
    expect(data.withdrawn[0].factorStanding).toMatchObject({ code: 'withdrawn', text: expect.stringContaining('Factor release DESNZ 2026 withdrawn on 2027-01-05') });
  });

  it('names the conversion\'s release when only the conversion\'s was withdrawn — not the factor\'s the Release column shows', async () => {
    const conversionRelease = { ...authoritativeRelease, id: 'rel-c', publisher: 'Conversion publisher', edition: '2026-gas' };
    stubRecords(prisma, [
      makeRecord({
        category: 'Natural Gas', activityUnit: 'cubic_metres',
        calculation: v2({
          factorId: 'f-gas', activityType: 'natural_gas', factorRelease: authoritativeRelease,
          conversion: { id: 'c', fromUnit: 'cubic_metres', toUnit: 'kWh', multiplier: 11.2, calorificBasis: 'gross', referenceConditions: 'r', basis: 'b', dataYear: 2026, release: conversionRelease },
        }),
      }),
    ]);
    prisma.factorRelease.findMany.mockResolvedValue([
      { id: 'rel-a', status: 'authoritative', sealedAt: new Date('2025-03-01T00:00:00Z'), withdrawnAt: null, withdrawalReason: null },
      { id: 'rel-c', status: 'withdrawn', sealedAt: new Date('2025-05-01T00:00:00Z'), withdrawnAt: new Date('2027-05-02T00:00:00Z'), withdrawalReason: 'Wrong reference conditions' },
    ]);
    const data = await service.assemble(admin, q);
    for (const language of ['en', 'tr'] as const) {
      const query = { ...q, language };
      const page = buildReportHtml(await service.assemble(admin, query));
      expect(page).toContain('DESNZ 2026 (2026.1)</td><td>2025-03-01</td>');
      expect(page).toContain('<td>Conversion publisher</td><td>2026-gas</td><td>2025-05-01</td>');
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load((await service.generateExcel(admin, query)) as unknown as ArrayBuffer);
      const factors = workbook.worksheets.at(-1)!;
      expect(factors.getRow(2).values).toEqual(expect.arrayContaining(['DESNZ 2026', '2025-03-01', 'Conversion publisher', '2026-gas', '2025-05-01']));
    }
    expect(data.factors[0]).toMatchObject({
      release: expect.stringContaining('DESNZ 2026'),
      sealedAt: '2025-03-01T00:00:00.000Z',
      conversionRelease: { publisher: 'Conversion publisher', edition: '2026-gas', sealedAt: '2025-05-01T00:00:00.000Z' },
      standing: 'Conversion release Conversion publisher 2026-gas withdrawn on 2027-05-02 — not authoritative: Wrong reference conditions',
    });
    expect(data.records[0].factorStanding?.code).toBe('withdrawn');
    expect(data.nonAuthoritativeRecords).toBe(1);
  });

  it('lists one appendix line per PATH — the same factor reached directly and through a conversion — and names the weak link', async () => {
    const authoritativeConversion = { id: 'c-a', fromUnit: 'cubic_metres', toUnit: 'kWh', multiplier: 10.6, calorificBasis: 'gross', referenceConditions: null, basis: 'b', dataYear: 2026, release: authoritativeRelease };
    stubRecords(prisma, [
      makeRecord({ id: 'g1', category: 'Natural Gas', calculation: v2({ factorId: 'f-gas', activityType: 'natural_gas' }) }),
      makeRecord({ id: 'g2', category: 'Natural Gas', periodValue: 'February', calculation: v2({ factorId: 'f-gas', activityType: 'natural_gas', conversion: authoritativeConversion }) }),
    ]);
    const data = await service.assemble(admin, q);
    // A placeholder factor behind an authoritative conversion: the factor is the weak link.
    expect(data.factors.map((f) => f.standing)).toEqual(['Not authoritative (placeholder)', 'Not authoritative (placeholder)']);
    expect(data.factors).toHaveLength(2);
  });

  it('lists the factor appendix\'s activity, release and standing last on its Excel sheet', async () => {
    stubRecords(prisma, [makeRecord({ id: 'r1', category: 'Fuel', activityType: 'diesel', activityUnit: 'litres', calculation: v2({}) })]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
    const sheet = wb.getWorksheet('Factors Used')!;
    // Read by position: `Conversion` is appended after them (ng-kwh-engine review).
    expect((sheet.getRow(1).values as unknown[]).slice(8, 11)).toEqual(['Activity type', 'Release', 'Seal date']);
    expect((sheet.getRow(2).values as unknown[]).slice(8, 11)).toEqual(['Diesel', 'TonyAI prototype 2026.1', '']);
  });

  it('tells one factor\'s Excel lines apart by their conversion steps (ng-kwh-engine review)', async () => {
    const MWH = 'definitional — 1 MWh = 1,000 kWh (exact)';
    stubRecords(prisma, [
      makeRecord({ id: 'r1', periodValue: 'January', calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity', factorRelease: authoritativeRelease }) }),
      makeRecord({ id: 'r2', periodValue: 'February', activityUnit: 'MWh', calculation: v2({ factorId: 'f-el', activityType: 'grid_electricity', factorRelease: authoritativeRelease, conversionApplied: true, conversionFactor: 1000, conversionBasis: MWH }) }),
    ]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await service.generateExcel(admin, q)) as unknown as ArrayBuffer);
    const sheet = wb.getWorksheet('Factors Used')!;
    expect((sheet.getRow(1).values as unknown[])[11]).toBe('Conversion');
    const conversions = [2, 3].map((n) => (sheet.getRow(n).values as unknown[])[11] ?? '');
    expect(conversions.sort()).toEqual(['', MWH].sort());
  });
});

describe('server-configured report budgets', () => {
  it('advertises the limit and refuses combined committed/voided counts before loading or aggregation', async () => {
    vi.stubEnv('REPORT_RECORD_LIMIT', '2');
    try {
      const prisma = createPrismaMock();
      prisma.activityRecord.groupBy.mockResolvedValue([{ status: 'approved', _count: { _all: 2 } }, { status: 'voided', _count: { _all: 1 } }]);
      const service = new ReportsService(prisma as never, auditMock(), new PdfRenderer());
      expect((await service.meta(admin, 2024)).recordLimit).toBe(2);
      // The preview reads its own figures (LP4-03 K2); the export below must
      // refuse on the counts alone, before any record is loaded.
      prisma.activityRecord.findMany.mockClear();
      await expect(service.assemble(admin, q)).rejects.toMatchObject({ status: 422 });
      expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
  it('accepts the exact combined row limit and rejects concurrent growth detected by bounded reads', async () => {
    vi.stubEnv('REPORT_RECORD_LIMIT', '2');
    try {
      const prisma = createPrismaMock();
      const service = new ReportsService(prisma as never, auditMock(), new PdfRenderer());
      stubRecords(prisma, [makeRecord({ id: 'a' }), makeRecord({ id: 'b' })]);
      expect((await service.assemble(admin, q)).records).toHaveLength(2);
      // The two ledger reads omit the unused input; the Scope 3 disclosure
      // selects its one column (K4). Every read is bounded.
      const ledgerReads = prisma.activityRecord.findMany.mock.calls.filter(([args]) => args.include !== undefined);
      expect(ledgerReads).toHaveLength(2);
      for (const [args] of ledgerReads) expect(args.omit).toEqual({ input: true });
      expect(prisma.activityRecord.findMany.mock.calls.every(([args]) => args.take === 3)).toBe(true);
      stubRecords(prisma, [makeRecord({ id: 'a' }), makeRecord({ id: 'b' }), makeRecord({ id: 'c' })]);
      await expect(service.assemble(admin, q)).rejects.toMatchObject({ status: 422 });
    } finally { vi.unstubAllEnvs(); }
  });
  it('bounds aggregate evidence links independently of record count', async () => {
    vi.stubEnv('REPORT_EVIDENCE_LINK_LIMIT', '1');
    try {
      const prisma = createPrismaMock();
      const service = new ReportsService(prisma as never, auditMock(), new PdfRenderer());
      stubRecords(prisma, [makeRecord({ evidenceLinks: [{ evidence: { id: 'e1', fileName: 'invoice.pdf', _count: { links: 1 } } }] })]);
      expect((await service.assemble(admin, q)).records[0].evidenceCount).toBe(1);
      await expect(service.assemble(admin, q)).resolves.toBeDefined();
      prisma.activityRecordEvidence.findMany.mockResolvedValue([{ evidence: {} }, { evidence: {} }]);
      await expect(service.assemble(admin, q)).rejects.toMatchObject({ status: 422 });
    } finally { vi.unstubAllEnvs(); }
  });
});


describe('PDF renderer ownership and output limits', () => {
  it('accepts exactly the output ceiling and cancels an oversized stream before audit', async () => {
    vi.stubEnv('REPORT_MAX_BYTES', '100000');
    const cancel = vi.fn();
    const service = new ReportsService(createPrismaMock() as never, auditMock(), new PdfRenderer());
    try {
      pdfPage.createPDFStream.mockImplementationOnce(async () => new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(100000)); controller.close(); },
      }));
      expect((await service.generatePdf(admin, q)).length).toBe(100000);
      audit.record.mockClear(); pdfPage.close.mockClear();
      pdfPage.createPDFStream.mockImplementationOnce(async () => new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(100001)); }, cancel,
      }));
      await expect(service.generatePdf(admin, q)).rejects.toMatchObject({ status: 422 });
      expect(cancel).toHaveBeenCalled(); expect(pdfPage.close).toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
  it('rejects a second render even when export concurrency is raised, kills a timed-out render and frees ownership', async () => {
    vi.stubEnv('REPORT_CONCURRENCY', '2'); vi.stubEnv('PDF_TIMEOUT_MS', '10'); vi.useFakeTimers();
    let rejectRender: (error: Error) => void = () => undefined;
    const kill = vi.fn(() => rejectRender(new Error('browser disconnected')));
    vi.mocked(puppeteer.launch).mockResolvedValueOnce({
      connected: true, version: async () => 'HeadlessChrome/stub', newPage: async () => pdfPage, process: () => ({ kill }), close: async () => undefined,
    } as never);
    pdfPage.createPDFStream.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRender = reject; }));
    const service = new ReportsService(createPrismaMock() as never, auditMock(), new PdfRenderer());
    audit.record.mockClear();
    try {
      const first = service.generatePdf(admin, q);
      const refused = expect(first).rejects.toMatchObject({ status: 422 });
      await vi.advanceTimersByTimeAsync(0);
      await expect(service.generatePdf(admin, q)).rejects.toMatchObject({ status: 429 });
      await vi.advanceTimersByTimeAsync(10); await refused;
      expect(kill).toHaveBeenCalledWith('SIGKILL'); expect(audit.record).not.toHaveBeenCalled();
      await expect(service.generatePdf(admin, q)).resolves.toBeInstanceOf(Buffer);
    } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
  });
});

describe('review regression reports', () => {
  it('M11: accepts exactly the record limit at the metadata stage', async () => {
    vi.stubEnv('REPORT_RECORD_LIMIT', '2');
    try {
      const prisma = createPrismaMock();
      prisma.activityRecord.groupBy.mockResolvedValue([{ status: 'approved', _count: { _all: 2 } }]);
      const service = new ReportsService(prisma as never, auditMock(), new PdfRenderer());
      stubRecords(prisma, [makeRecord({ id: 'a' }), makeRecord({ id: 'b' })]);
      expect((await service.assemble(admin, q)).records).toHaveLength(2);
      for (const [args] of prisma.activityRecord.findMany.mock.calls.filter(([a]) => a.include !== undefined)) {
        expect(args.omit).toEqual({ input: true });
      }
    } finally { vi.unstubAllEnvs(); }
  });
  it('M14: refuses source rows over the byte budget', async () => {
    vi.stubEnv('REPORT_MAX_BYTES', '100');
    try {
      const prisma = createPrismaMock();
      const service = new ReportsService(prisma as never, auditMock(), new PdfRenderer());
      stubRecords(prisma, [makeRecord({ id: 'a' })]);
      await expect(service.assemble(admin, q)).rejects.toMatchObject({ status: 422 });
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('export byte boundaries independently of source budgets', () => {
  it('accepts exact CSV bytes and refuses one byte above before audit', async () => {
    const initial = new ReportsService(createPrismaMock() as never, auditMock(), new PdfRenderer());
    const data = await initial.assemble(admin, q);
    vi.spyOn(initial, 'assemble').mockResolvedValue(data);
    const bytes = Buffer.byteLength(await initial.generateCsv(admin, q));
    try {
      for (const limit of [bytes, bytes - 1]) {
        vi.stubEnv('REPORT_MAX_BYTES', String(limit));
        const service = new ReportsService(createPrismaMock() as never, auditMock(), new PdfRenderer());
        vi.spyOn(service, 'assemble').mockResolvedValue(data); audit.record.mockClear();
        if (limit === bytes) expect(Buffer.byteLength(await service.generateCsv(admin, q))).toBe(bytes);
        else { await expect(service.generateCsv(admin, q)).rejects.toMatchObject({ status: 422 }); expect(audit.record).not.toHaveBeenCalled(); }
      }
    } finally { vi.unstubAllEnvs(); }
  });
  it('accepts exact XLSX bytes and refuses one byte above before audit', async () => {
    const initial = new ReportsService(createPrismaMock() as never, auditMock(), new PdfRenderer());
    const data = await initial.assemble(admin, q);
    vi.stubEnv('REPORT_MAX_BYTES', '100');
    const writeBuffer = vi.fn().mockResolvedValueOnce(Buffer.alloc(100)).mockResolvedValueOnce(Buffer.alloc(101));
    const xlsx = vi.spyOn(ExcelJS.Workbook.prototype, 'xlsx', 'get').mockReturnValue({ writeBuffer } as never);
    try {
      const service = new ReportsService(createPrismaMock() as never, auditMock(), new PdfRenderer());
      vi.spyOn(service, 'assemble').mockResolvedValue(data);
      expect((await service.generateExcel(admin, q)).length).toBe(100); audit.record.mockClear();
      await expect(service.generateExcel(admin, q)).rejects.toMatchObject({ status: 422 });
      expect(audit.record).not.toHaveBeenCalled();
    } finally { xlsx.mockRestore(); vi.unstubAllEnvs(); }
  });
});

it('accepts the exact serialized source budget and rejects one byte less', async () => {
  const record = makeRecord({ evidenceLinks: [] });
  const bytes = Buffer.byteLength(JSON.stringify(record));
  try {
    for (const maximum of [bytes, bytes - 1]) {
      vi.stubEnv('REPORT_MAX_BYTES', String(maximum));
      const prisma = createPrismaMock(); stubRecords(prisma, [record]);
      const service = new ReportsService(prisma as never, auditMock(), new PdfRenderer());
      if (maximum === bytes) await expect(service.assemble(admin, q)).resolves.toMatchObject({ records: expect.any(Array) });
      else await expect(service.assemble(admin, q)).rejects.toMatchObject({ status: 422 });
    }
  } finally { vi.unstubAllEnvs(); }
});

describe('ReportsService — the methodology text states the stored approach (inc26-group-tree, 5.5)', () => {
  let prisma: PrismaMock;
  let service: ReportsService;

  beforeEach(() => {
    prisma = createPrismaMock();
    service = new ReportsService(prisma as unknown as PrismaService, auditMock(), new PdfRenderer());
  });

  const withAssociate = (name: string) =>
    prisma.subsidiary.findMany.mockImplementation((async (args?: { where?: { control?: string } }) =>
      args?.where?.control === 'associate'
        ? [{ legalName: name, tradingName: null }]
        : [{ id: 'sub-1', legalName: 'Energy Legal', tradingName: 'Energy' }]) as never);
  const approach = (value: string) =>
    prisma.organisation.findUnique.mockResolvedValue({ legalName: 'TonyAI Holding Ltd.', tradingName: null, consolidationApproach: value });

  it.each([
    ['operational_control', 'en', 'Consolidation approach: operational control.', /financial control/],
    ['financial_control', 'en', 'Consolidation approach: financial control.', /operational control/],
    ['financial_control', 'tr', 'Konsolidasyon yaklaşımı: finansal kontrol.', /operasyonel kontrol/],
  ])('under %s, in %s, names it and never the other', async (value, language, sentence, other) => {
    approach(value);
    const html = buildReportHtml(await service.assemble(admin, { ...q, language } as ReportQueryDto));
    expect(html).toContain(sentence);
    expect(html).not.toMatch(other);
    expect(html).not.toMatch(/Boundary: operational control|Sınır: operasyonel kontrol/);
  });

  it('names an associate the reader may read as left outside Scope 1 and 2, escaped', async () => {
    approach('operational_control');
    withAssociate('Dünya <b>Katılım</b>');
    const html = buildReportHtml(await service.assemble(admin, q));
    expect(html).toContain('Left outside Scope 1 and 2 as associates (equity, not consolidated): Dünya &lt;b&gt;Katılım&lt;/b&gt;.');
    const read = prisma.subsidiary.findMany.mock.calls.find((c) => (c[0] as { where?: { control?: string } })?.where?.control === 'associate');
    expect((read![0] as { where: unknown }).where).toEqual({ id: { in: ['sub-1', 'sub-2'] }, organisationId: 'org-1', control: 'associate' });
  });

  it('names the approach and the associates on every live report — a PDF without its methodology notes, and the workbook summary (owner review of WP7, P2)', async () => {
    approach('financial_control');
    withAssociate('Bosphorus Associates');
    const plain = { ...q, includeMethodologyNotes: false } as ReportQueryDto;
    const html = buildReportHtml(await service.assemble(admin, plain));
    expect(html).toContain('Consolidation approach: financial control.');
    expect(html).toContain('Left outside Scope 1 and 2 as associates (equity, not consolidated): Bosphorus Associates.');
    const summaryRows = async () => {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load((await service.generateExcel(admin, plain)) as unknown as Parameters<typeof workbook.xlsx.load>[0]);
      const rows: unknown[][] = [];
      workbook.getWorksheet('Summary')!.eachRow((row) => rows.push(row.values as unknown[]));
      return rows;
    };
    let rows = await summaryRows();
    expect(rows).toContainEqual([undefined, 'Consolidation approach', 'financial control']);
    expect(rows).toContainEqual([undefined, 'Associates outside Scope 1 and 2', 'Bosphorus Associates']);
    prisma.subsidiary.findMany.mockImplementation((async (args?: { where?: { control?: string } }) =>
      args?.where?.control === 'associate' ? [] : [{ id: 'sub-1', legalName: 'Energy Legal', tradingName: 'Energy' }]) as never);
    rows = await summaryRows();
    expect(rows).toContainEqual([undefined, 'Associates outside Scope 1 and 2', 'None']);
  });

  it("the preview's meta carries the approach and the associates, read with its figures (owner review of WP7, P2)", async () => {
    approach('financial_control');
    withAssociate('Bosphorus Associates');
    expect(await service.meta(admin, 2024)).toMatchObject({
      consolidationApproach: 'financial_control',
      excludedAssociates: ['Bosphorus Associates'],
    });
  });

  it('names no associate where there is none', async () => {
    approach('operational_control');
    const html = buildReportHtml(await service.assemble(admin, q));
    expect(html).not.toMatch(/associates \(equity/);
  });

  it("states the approach in a super_admin's report and names no associate (its scope holds none)", async () => {
    approach('financial_control');
    const superAdmin = { ...admin, id: 'sa-1', role: 'super_admin', accessibleSubsidiaryIds: ['sub-1'] } as RequestUser;
    const data = await service.assemble(superAdmin, q);
    expect(data.consolidationApproach).toBe('financial_control');
    expect(data.excludedAssociates).toEqual([]);
    // Not even read: ids taken when the request arrived could name a company
    // withdrawn from it and ticked associate since (owner's third review, P2).
    withAssociate('Withdrawn Since');
    expect((await service.assemble(superAdmin, q)).excludedAssociates).toEqual([]);
    const read = prisma.subsidiary.findMany.mock.calls.find((c) => (c[0] as { where?: { control?: string } })?.where?.control === 'associate');
    expect(read).toBeUndefined();
  });
});

describe('ReportsService — the card-fuel attribution (inc28-fuel-bulk D17)', () => {
  let prisma: PrismaMock;
  let service: ReportsService;
  const EN = 'For statements imported under the previous method, fuel consumption is attributed to the company that held the card. This allocation does not change total group emissions. New uploads use the company invoiced on the statement.';
  const TR = 'Eski yöntemle yüklenen ekstrelerde yakıt tüketimi kartın bağlı olduğu şirkete yazılır. Bu dağılım grubun toplam emisyonunu değiştirmez. Yeni yüklemelerde ekstrede faturanın kesildiği şirket esas alınır.';

  beforeEach(() => {
    prisma = createPrismaMock();
    service = new ReportsService(prisma as unknown as PrismaService, auditMock(), new PdfRenderer());
  });
  const countWhere = () => (prisma.activityRecord.count.mock.calls.at(-1)?.[0] as { where: Record<string, unknown> } | undefined)?.where;

  it('states it in the methodology note, in the report language, when the selection counts a card batch record', async () => {
    prisma.activityRecord.count.mockResolvedValue(2);
    expect((await service.meta(admin, 2026)).cardFuelAttribution).toBe(true);
    expect(buildReportHtml(await service.assemble(admin, q))).toContain(EN);
    expect(buildReportHtml(await service.assemble(admin, { ...q, language: 'tr' } as ReportQueryDto))).toContain(TR);
  });

  it('prints nothing without the methodology note, and nothing when no counted card batch record is selected', async () => {
    prisma.activityRecord.count.mockResolvedValue(2);
    expect(buildReportHtml(await service.assemble(admin, { ...q, includeMethodologyNotes: false } as ReportQueryDto))).not.toContain(EN);
    prisma.activityRecord.count.mockResolvedValue(0);
    expect((await service.meta(admin, 2026)).cardFuelAttribution).toBe(false);
    expect(buildReportHtml(await service.assemble(admin, q))).not.toContain(EN);
  });

  it('counts only what the selection reads: its companies, Scope 1/2 or its scope, its category, counted, of a card file', async () => {
    await service.meta(admin, 2026, 'sub-2', { scope: 1, category: 'Mobile Combustion' });
    expect(countWhere()).toMatchObject({
      subsidiaryId: { in: ['sub-2'] },
      reportingYear: 2026,
      category: 'Mobile Combustion',
      scope: 1,
      status: { in: [...COUNTED_STATUSES] },
      fuelBatch: { source: { in: ['shell', 'petrol_ofisi'] } },
    });
    // A Scope 3 selection reads no Scope 1/2 record: nothing is counted and nothing stated.
    prisma.activityRecord.count.mockClear();
    expect((await service.meta(admin, 2026, undefined, { scope: 3 })).cardFuelAttribution).toBe(false);
    expect(prisma.activityRecord.count).not.toHaveBeenCalled();
  });
});
