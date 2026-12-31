import { declareEntryCategories } from './entry-declaration-fixture';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as SheetJS from 'xlsx';
import { UserRole } from '@tonyai/db';
import { foldCompanyName, mobileCombustionBulkTarget } from '@tonyai/shared-types';
import type { RequestUser } from '../../src/auth/auth.types';
import { DeclarationCellsController } from '../../src/inventory-boundary/declaration-cells';
import { ActivityRecordsService } from '../../src/activity-records/activity-records.service';
import { NoEmissionFactorError } from '../../src/calculations/errors';
import { AuditService } from '../../src/audit/audit.service';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import { bulkDigest, readDedupeKey } from '../../src/bulk-uploads/digest';
import { errorCodeOf } from '../../src/common/api-error';
import { BulkUploadsService } from '../../src/bulk-uploads/bulk-uploads.service';
import { BulkPackageFormationService } from '../../src/bulk-uploads/package-formation.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import type { StorageService } from '../../src/storage/storage.service';
import { CARD_COLUMN, CARD_HEADER_ROW, at, cardWorkbook, depotWorkbook, type CardRow } from '../fixtures/bulk/mobile-combustion';
import { addMember, backendPid, connect, connectOwner, createTenant, holdBefore, pausing, pricedCalculation, recordInput, type Tenant } from './db';
import { declareReporterBoundary, reviewedGrant } from './reporter-grant-fixture';
import { startHttpApp, XLSX, type Answer, type HttpApp } from './http-app';
import { localStorage, objectExists, removeTenantObjects } from './storage';
import { loadTrReleases } from './tr-releases';

/**
 * phase3 task 9.9: the generic bulk upload end to end, through the real
 * application on the real schema, triggers, Storage and TR factor releases —
 * the flow that replaced the provider fuel files (design D9–D11). A synthetic
 * Mobile Combustion card export (Turkish headers above a title, unmapped
 * columns, plates, a TOPLAM row, AdBlue and ÜRE, Turkish numbers) is uploaded,
 * its columns and values answered, previewed and sent; its packages are
 * formed per entity, given evidence, submitted and approved. Around it: the
 * same file refused at its send when it adds no new row (and sent again, only
 * the freed rows, after a withdrawal; two concurrent sends storing it once),
 * equal rows with no record number and no time all sent, an overlapping file
 * storing only its new rows, a withdrawal freeing the repeat keys, a formation refused and resumed (and
 * idempotent under two concurrent calls), a refused entity released, the
 * recent uploads' statuses, the yearly-beside-monthly note, a central
 * reporter's rows outside its grant, and another organisation's reader
 * (404 everywhere). A plate stays in `bulk_rows.fields` and the upload's and
 * package's row reads only.
 */

const MC = 'Mobile Combustion';
const MC_QUERY = `category=${encodeURIComponent(MC)}`;
const LOJISTIK = 'Örnek Lojistik';
const ENERJI = 'Örnek Enerji';
const DEPOT = 'Ankara Depo';

/** The card export's columns for each field, as the columns step suggests them. */
const COLUMNS = {
  entity: CARD_COLUMN['Şirket'],
  plate: CARD_COLUMN['Plaka'],
  fuel: CARD_COLUMN['Ürün'],
  quantity: CARD_COLUMN['Miktar (LT)'],
  period: CARD_COLUMN['Tarih'],
  recordNo: CARD_COLUMN['Satış ID'],
};

const PDF = { bytes: Buffer.from('%PDF-1.4\n% synthetic evidence for the int suite\n'), name: 'fatura.pdf', type: 'application/pdf' };

let http: HttpApp;
let owner: PrismaService;
let observer: PrismaService;
let storage: StorageService;
let tenant: Tenant;
let S: string;
let T: string;
let depot: string;
const others: Tenant[] = [];

beforeAll(async () => {
  await loadTrReleases();
  http = await startHttpApp();
  owner = connectOwner(2);
  observer = connect(2);
  storage = localStorage();
}, 90_000);

afterAll(async () => {
  await Promise.all([owner, observer].map((c) => c?.$disconnect()));
  await http?.close();
});

beforeEach(async () => {
  tenant = await createTenant();
  await declareEntryCategories(owner, tenant, [2022, 2025, 2026], ['Mobile Combustion']);
  S = tenant.subsidiaryId;
  T = tenant.otherSubsidiaryId;
  await owner.subsidiary.update({ where: { id: S }, data: { geographyCode: 'TR', tradingName: LOJISTIK } });
  await owner.subsidiary.update({ where: { id: T }, data: { geographyCode: 'TR', tradingName: ENERJI } });
  depot = (await owner.location.create({ data: { subsidiaryId: S, name: DEPOT, geographyCode: 'TR' }, select: { id: true } })).id;
});

afterEach(async () => {
  for (const t of [tenant, ...others.splice(0)]) {
    for (const subsidiaryId of [t.subsidiaryId, t.otherSubsidiaryId]) {
      await removeTenantObjects(observer, storage, { subsidiaryId, organisationId: t.organisationId });
    }
    await t.cleanup();
  }
});

// ── Helpers ─────────────────────────────────────────────────────────────────

function ok(answer: Answer, status = 200): any {
  if (answer.status !== status) throw new Error(`expected ${status}, got ${answer.status}: ${answer.text}`);
  return answer.json;
}

async function draft(user: RequestUser, bytes: Buffer, name = 'kart-hareketleri.xlsx'): Promise<any> {
  return ok(await http.upload(user.id, '/bulk-uploads', { bytes, name, type: XLSX }, { category: MC }), 201);
}

interface Picks {
  /** By the name the file writes: `out_of_scope`, `skip`, or an entity key. */
  entities?: Record<string, string>;
  /** By the product name the file writes: a fuel, `not_fuel` or `skip`. */
  fuels?: Record<string, string>;
  /** By the normalised unit number: `on_road` or `off_road`. */
  usages?: Record<string, string>;
}

/** The answers to the values step's open questions, keyed as it keys them. */
function answersFor(values: any, picks: Picks) {
  const entities = (values.entityValues as any[])
    .filter((v) => v.mark === 'unknown' && picks.entities?.[v.name] !== undefined)
    .map((v) => {
      const pick = picks.entities![v.name]!;
      return pick === 'out_of_scope' || pick === 'skip' ? { key: v.key, answer: pick } : { key: v.key, answer: 'entity', entityKey: pick };
    });
  const fuels = (values.fuelValues as any[])
    .filter((v) => v.mark === 'unknown' && picks.fuels?.[v.name] !== undefined)
    .map((v) => ({ key: v.key, answer: picks.fuels![v.name] }));
  const usages = (values.usageValues as any[])
    .filter((v) => v.mark === 'unknown' && picks.usages?.[v.key] !== undefined)
    .map((v) => ({ key: v.key, usage: picks.usages![v.key] }));
  return { entities, fuels, usages };
}

/** Draft, values, send: the send's answer and the upload's id. */
async function sendFile(
  user: RequestUser,
  bytes: Buffer,
  picks: Picks = {},
  choice: { columns?: Record<string, number>; fileValues?: Record<string, unknown> } = {},
): Promise<{ id: string; send: any; preview: any }> {
  const upload = await draft(user, bytes);
  const request = { columns: choice.columns ?? COLUMNS, ...(choice.fileValues ? { fileValues: choice.fileValues } : {}) };
  const values = ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/values`, request));
  const body = { ...request, answers: answersFor(values, picks) };
  const preview = ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/preview`, body));
  const send = ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/send`, { ...body, previewToken: preview.previewToken }));
  return { id: upload.id, send, preview };
}

/** Draft, values, preview and send of a file, the send's raw answer kept (it may be refused). */
async function trySend(user: RequestUser, bytes: Buffer, picks: Picks = {}, choice: { columns?: Record<string, number>; fileValues?: Record<string, unknown> } = {}) {
  const upload = await draft(user, bytes);
  const request = { columns: choice.columns ?? COLUMNS, ...(choice.fileValues ? { fileValues: choice.fileValues } : {}) };
  const values = ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/values`, request));
  const body = { ...request, answers: answersFor(values, picks) };
  const preview = ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/preview`, body));
  return { id: upload.id, preview, body, send: () => http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/send`, { ...body, previewToken: preview.previewToken }) };
}

const row = (company: string | null, plate: string | null, product: string | null, when: Date | null, quantity: string | null, saleId?: string): CardRow => ({
  company, plate, product, at: when, quantity, ...(saleId === undefined ? {} : { saleId }),
});

async function recent(user: RequestUser): Promise<any[]> {
  // The recent list and the first page of the caller's open uploads (owner review 2, P2).
  return (ok(await http.call(user.id, 'GET', `/bulk-uploads?${MC_QUERY}`)) as { items: any[] }).items;
}

async function bulkRows(uploadId: string) {
  return owner.bulkRow.findMany({
    where: { importBatchId: uploadId },
    orderBy: { rowNumber: 'asc' },
    select: { rowNumber: true, state: true, skipReason: true, subsidiaryId: true, locationId: true, fuelBatchId: true, fields: true, dedupeDigest: true },
  });
}

/** The tenant's company user, as the guard builds it, granted the company with every category. */
const entry = () => tenant.users.standardUser;

/** The card export of the main flow: three company rows, two depot rows, and every reason a row is not sent. */
const CARD: CardRow[] = [
  row('ÖRNEK LOJİSTİK', '34 ABC 101', 'MOTORİN', at(2025, 2, 14, 8, 10), '1.168,50'),
  row(LOJISTIK, '34ABC102', 'Motorin EuroDiesel', at(2025, 2, 20, 17, 45), '31,86'),
  row(LOJISTIK, '34 ABC 101', 'KURŞUNSUZ 95', at(2025, 3, 3, 9, 0), '45,20'),
  row(LOJISTIK, '34 ABC 101', 'AdBlue', at(2025, 3, 3, 9, 5), '10,00'),
  row(LOJISTIK, '06 XY 999', 'ÜRE', at(2025, 3, 4, 10, 0), '5,00'),
  row(DEPOT, 'FORKLIFT-07', 'MOTORİN', at(2025, 3, 10, 7, 30), '120,00'),
  row(DEPOT, '06 DEF 45', 'V-Power', at(2025, 3, 11, 12, 0), '60,00'),
  row(ENERJI, '35 KL 300', 'MOTORİN', at(2025, 3, 12, 13, 0), '80,00'),
  row('Bilinmeyen Taşeron Ltd', '41 AA 100', 'MOTORİN', at(2025, 3, 12, 14, 0), '15,00'),
  row(LOJISTIK, null, 'MOTORİN', at(2025, 3, 13, 8, 0), '7,00'),
  row(LOJISTIK, '34 ABC 103', 'MOTORİN', null, '12,00'),
  row(LOJISTIK, '34 ABC 104', 'MOTORİN', at(2025, 3, 14, 8, 0), 'abc'),
];
const CARD_TOTAL = '1.554,56';
/** Every plate and unit number of the card, as written and normalised. */
const PLATES = /34 ?ABC ?10[1-4]|06 ?XY ?999|FORKLIFT|06 ?DEF ?45|35 ?KL ?300|41 ?AA ?100/i;
const MAIN_PICKS = (): Picks => ({ entities: { 'Bilinmeyen Taşeron Ltd': 'out_of_scope' }, fuels: { 'V-Power': 'petrol' }, usages: { FORKLIFT07: 'off_road' } });

// ── The flow ────────────────────────────────────────────────────────────────

describe('a Mobile Combustion card file, from upload to approval (bulk-upload, fuel-batch-review)', () => {
  it('serves entry categories for the selected company, year and role over HTTP', async () => {
    const route = (year: number) => '/boundary-declarations/' + year + '/companies/' + S + '/entry-categories';
    expect(ok(await http.call(tenant.users.masterkey.id, 'GET', route(2025))).categories).toContain(MC);
    expect(ok(await http.call(entry().id, 'GET', route(2024))).categories).not.toContain(MC);
    expect((await http.call(tenant.users.auditor.id, 'GET', route(2025))).status).toBe(403);
    expect((await http.call(tenant.users.masterkey.id, 'GET', route(1000))).status).toBe(400);
  });

  it.each(['send', 'approve'] as const)('%s waits for an in-flight boundary removal and rolls back', async action => {
    const actor = tenant.users.masterkey;
    const bytes = await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 5, 8, 0), '12,00')]);
    const reviewed = await trySend(actor, bytes);
    let batchId: string | undefined;
    let submittedAt: string | undefined;
    if (action === 'approve') {
      ok(await reviewed.send());
      batchId = (await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: reviewed.id } })).id;
      ok(await http.upload(actor.id, '/evidence', PDF, { fuelBatchIds: JSON.stringify([batchId]) }), 201);
      submittedAt = ok(await http.call(actor.id, 'POST', `/fuel-batches/${batchId}/submit`, {})).submittedAt;
    }
    const editor = connect();
    const pid = await backendPid(editor);
    const held = holdBefore(editor, 'BoundaryDeclarationCell', 'upsert');
    const edit = new DeclarationCellsController(held.client, new AuditService(held.client)).put(actor, 2025, {
      subsidiaryId: S, locationId: null, category: MC, applicability: 'excluded', confirmAffectedRecords: batchId ? 1 : 0,
    });
    let pending: Promise<Answer> | undefined;
    try {
      await held.reached();
      pending = batchId ? http.call(actor.id, 'POST', `/fuel-batches/${batchId}/approve`, { seenSubmittedAt: submittedAt }) : reviewed.send();
      await vi.waitFor(async () => {
        const [row] = await owner.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE ${pid}::integer = ANY(pg_blocking_pids(pid))
        ) AS waiting`;
        expect(row.waiting).toBe(true);
      }, { timeout: 5000 });
      held.release();
      await edit;
      const result = await pending;
      expect(result.json).toMatchObject({ code: batchId ? 'category_outside_boundary' : 'bulk_preview_required' });
      if (batchId) {
        expect(await owner.activityRecord.count({ where: { fuelBatchId: batchId, status: 'approved' } })).toBe(0);
        expect((await owner.fuelBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe('submitted');
      } else {
        expect(await owner.bulkRow.count({ where: { importBatchId: reviewed.id } })).toBe(0);
        expect((await owner.importBatch.findUniqueOrThrow({ where: { id: reviewed.id } })).state).toBe('draft');
      }
    } finally {
      held.release();
      await Promise.allSettled(pending ? [pending, edit] : [edit]);
      await editor.$disconnect();
    }
  });

  it('requires another preview when the pricing factor changes at the same amount or becomes unavailable', async () => {
    const actor = tenant.users.masterkey;
    const upload = await trySend(actor, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 5, 8, 0), '12,00')]));
    const price = ActivityRecordsService.prototype.pricePackageRecord;
    const changed = vi.spyOn(ActivityRecordsService.prototype, 'pricePackageRecord');
    try {
      changed.mockImplementationOnce(async function (this: ActivityRecordsService, user, dto) {
        const result = await price.call(this, user, dto);
        return { ...result, calculation: { ...result.calculation, factorId: randomUUID() } };
      });
      expect((await upload.send()).json.code).toBe('bulk_preview_required');
      changed.mockRejectedValue(new NoEmissionFactorError('No price for this test selection'));
      expect((await upload.send()).json.code).toBe('bulk_preview_required');
      const root = '/bulk-uploads/' + upload.id;
      const preview = ok(await http.call(actor.id, 'POST', root + '/preview', upload.body));
      expect(preview.pricing).toEqual({ state: 'unavailable' });
      expect((await http.call(actor.id, 'POST', root + '/send', { ...upload.body, previewToken: preview.previewToken })).json.code)
        .toBe('bulk_pricing_unavailable');
      expect(await owner.bulkRow.count({ where: { importBatchId: upload.id } })).toBe(0);
    } finally {
      changed.mockRestore();
    }
  });

  it('releases a staged group when formation prices it differently from its reviewed send', async () => {
    const actor = tenant.users.masterkey;
    const price = ActivityRecordsService.prototype.pricePackageRecord;
    const reference = randomUUID();
    const override = vi.spyOn(ActivityRecordsService.prototype, 'pricePackageRecord').mockImplementation(
      async function (this: ActivityRecordsService, user, dto) {
        const result = await price.call(this, user, dto);
        return { ...result, calculation: { ...result.calculation, factorId: reference } };
      });
    try {
      const upload = await trySend(actor, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 5, 8, 0), '12,00')]));
      const result = ok(await upload.send());
      expect(result.formation).toMatchObject({ formed: 0, refused: [{ code: 'bulk_staged_pricing_changed' }] });
      expect(await owner.fuelBatch.count({ where: { importBatchId: upload.id } })).toBe(0);
      expect(ok(await http.call(actor.id, 'POST', '/bulk-uploads/' + upload.id + '/release', { subsidiaryId: S })))
        .toMatchObject({ released: { rows: 1 }, unfinished: false });
    } finally {
      override.mockRestore();
    }
  });

  it('reconciles a mixed file against package review, approved emissions and a newly captured report', async () => {
    const user = tenant.users.masterkey;
    const diesel = row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 5, 8, 0), '12,00', 'sale-1');
    const bytes = await cardWorkbook([
      diesel, diesel,
      row(LOJISTIK, 'FORKLIFT-07', 'MOTORİN', at(2025, 3, 6, 8, 0), '10,00'),
      row(ENERJI, '35 KL 300', 'KURŞUNSUZ 95', at(2025, 3, 7, 8, 0), '20,00'),
      row(ENERJI, '35 KL 301', 'LPG', at(2025, 3, 8, 8, 0), '30,00'),
      row(ENERJI, '35 KL 303', 'MOTORİN', at(2024, 3, 8, 8, 0), '40,00'),
    ]);
    const upload = await draft(user, bytes);
    const root = `/bulk-uploads/${upload.id}`;
    const first = ok(await http.call(user.id, 'POST', root + '/values', { columns: COLUMNS }));
    const answers = answersFor(first, { usages: { FORKLIFT07: 'off_road' }, fuels: { LPG: 'lpg' } });
    const body = { columns: COLUMNS, answers };
    const values = ok(await http.call(user.id, 'POST', root + '/values', body));
    const preview = ok(await http.call(user.id, 'POST', root + '/preview', body));
    expect(values.pricing).toEqual(preview.pricing);
    expect(preview.pricing.state).toBe('settled');
    expect(preview.byReason.repeat.rows).toBe(1);
    expect(preview.boundaryExclusions).toEqual([{ subsidiaryId: T, reportingYear: 2024, rows: 1 }]);
    const expected = new Map<string, number>();
    for (const company of preview.pricing.companies) {
      expected.set(company.subsidiaryId, company.tCo2e);
      expect(company.litres).toBe(company.subsidiaryId === S ? '22' : '50');
      expect(Object.fromEntries(company.fuels.map((f: { fuel: string; litres: string }) => [f.fuel, f.litres])))
        .toEqual(company.subsidiaryId === S ? { diesel: '22', petrol: '0' } : { diesel: '0', petrol: '20', lpg: '30' });
    }
    expect(expected.size).toBe(2);
    const matrixCell = async () => {
      const response = ok(await http.call(user.id, 'GET', `/emissions/context/tracking-matrix?year=2025&subsidiaryId=${S}&category=${encodeURIComponent(MC)}`));
      return response.data.rows[0].cells[0];
    };
    const empty = await matrixCell();
    const sent = ok(await http.call(user.id, 'POST', root + '/send', { ...body, previewToken: preview.previewToken }));
    expect(sent.formation).toMatchObject({ formed: 2, refused: [] });
    expect(sent.boundaryExclusions).toEqual(preview.boundaryExclusions);
    // A bulk draft alone creates no tracking presence and changes no verdict.
    expect(await matrixCell()).toEqual(empty);
    const cells = new DeclarationCellsController(owner, new AuditService(owner));
    expect((await cells.put(user, 2024, { subsidiaryId: T, locationId: null, category: MC, applicability: 'included' })).applied).toBe(true);
    expect(ok(await http.call(user.id, 'GET', root + '/summary')).boundaryExclusions).toEqual(preview.boundaryExclusions);
    expect(ok(await http.call(entry().id, 'GET', root + '/summary')).boundaryExclusions).toEqual([]);
    const exclusionsFor = async (reader: RequestUser, membership?: string) =>
      ok(await http.call(reader.id, 'GET', root + '/summary', undefined, membership)).boundaryExclusions;
    expect(await exclusionsFor(tenant.users.superAdmin)).toEqual(preview.boundaryExclusions);
    expect(await exclusionsFor(tenant.users.auditor)).toEqual(preview.boundaryExclusions);
    const otherView = await owner.subsidiary.create({ data: {
      organisationId: tenant.organisationId, parentId: S, legalName: 'Scoped summary company', geographyCode: 'TR',
    } });
    expect(await exclusionsFor(tenant.users.auditor, otherView.id)).toEqual([]);
    const siblingReviewer = await addMember(owner, tenant, UserRole.super_admin, { grants: [otherView.id] });
    const outsideSummary = await http.call(siblingReviewer.id, 'GET', root + '/summary', undefined, otherView.id);
    expect(outsideSummary).toMatchObject({ status: 404, json: { code: 'bulk_upload_not_found' } });
    const central = await addMember(owner, tenant, UserRole.standard_user);
    await owner.userSubsidiaryAccess.createMany({ data: [
      { userId: central.id, subsidiaryId: S, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC] },
      { userId: central.id, subsidiaryId: T, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: ['Electricity'] },
    ] });
    expect(await exclusionsFor(central, 'central_reporter')).toEqual([]);
    const batches = await owner.fuelBatch.findMany({ where: { importBatchId: upload.id } });
    ok(await http.upload(user.id, '/evidence', PDF, { fuelBatchIds: JSON.stringify(batches.map(b => b.id)) }), 201);
    for (const batch of batches) {
      const summary = ok(await http.call(user.id, 'GET', `/fuel-batches/${batch.id}/summary`));
      expect(summary.total.tCo2e).toBeCloseTo(expected.get(batch.subsidiaryId)!, 12);
      ok(await http.call(user.id, 'POST', `/fuel-batches/${batch.id}/submit`, {}));
    }
    const totals = async () => {
      const emissions = ok(await http.call(user.id, 'GET', '/emissions/summary?year=2025'));
      const dashboard = ok(await http.call(user.id, 'GET', '/emissions/context/summary?year=2025'));
      return [emissions.totals.total, dashboard.data.totals.total];
    };
    expect(await totals()).toEqual([0, 0]);
    expect(await matrixCell()).toEqual(empty);
    const batchS = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: upload.id, subsidiaryId: S } });
    ok(await http.call(user.id, 'POST', `/fuel-batches/${batchS.id}/reject`, {
      seenSubmittedAt: batchS.submittedAt?.toISOString(), varianceReason: 'Please verify the allocation.',
    }));
    expect(await matrixCell()).toEqual(empty);
    ok(await http.call(user.id, 'POST', `/fuel-batches/${batchS.id}/submit`, {}));
    const manual = ok(await http.call(user.id, 'POST', '/activity-records', { subsidiaryId: S, category: MC, activityType: 'on_road_diesel',
      reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'April', activityValue: 10, activityUnit: 'litres' }), 201);
    // Pending manual plus pending packages: only the manual record is visible.
    expect(await matrixCell()).toMatchObject({ status: 'incomplete', recordCount: 1 });

    for (const batch of batches) {
      const submitted = await owner.fuelBatch.findUniqueOrThrow({ where: { id: batch.id } });
      ok(await http.call(user.id, 'POST', `/fuel-batches/${batch.id}/approve`, { seenSubmittedAt: submitted.submittedAt?.toISOString() }));
    }
    const approved = await owner.activityRecord.count({ where: { fuelBatchId: batchS.id, status: 'approved' } });
    expect(approved).toBeGreaterThan(0);
    const approvedCell = await matrixCell();
    expect(approvedCell.recordCount).toBe(approved + 1);
    expect(approvedCell.tCo2e).toBeCloseTo(expected.get(S)!, 12);
    const total = [...expected.values()].reduce((a, b) => a + b);
    for (const figure of await totals()) expect(figure).toBeCloseTo(total, 12);
    const { id: boundaryId } = ok(await http.call(user.id, 'GET', '/boundary-declarations/2025'));
    const capture = ok(await http.call(user.id, 'POST', '/report-datasets', { boundaryId }), 201);
    const report = ok(await http.call(user.id, 'GET', `/report-datasets/${capture.datasetId}`));
    expect(report.scopes.find((scope: { scope: number }) => scope.scope === 1).tCo2e).toBeCloseTo(total, 12);
    ok(await http.upload(user.id, '/evidence', PDF, { recordIds: JSON.stringify([manual.id]) }), 201);
    ok(await http.call(user.id, 'POST', '/activity-records/' + manual.id + '/submit', {}));
    for (const figure of await totals()) expect(figure).toBeCloseTo(total + manual.calculation.tCo2e, 12);
  });

  it('rolls back the whole package when one submitted record uses a fixture release', async () => {
    const release = await owner.$transaction(async tx => {
      const publisher = 'TonyAI test fixture';
      const latest = await tx.factorRelease.aggregate({ where: { publisher }, _max: { ordinal: true } });
      const edition = 'int-mixed-package-' + randomUUID();
      const fixture = await tx.factorRelease.create({ data: { publisher, title: 'Mixed package integration test', edition, ordinal: (latest._max.ordinal ?? 0) + 1, status: 'fixture' } });
      const { id: _id, createdAt: _created, updatedAt: _updated, ...factor } = await tx.emissionFactor.findFirstOrThrow({
        where: { geographyCode: 'TR', reportingYear: 2025, activityType: 'on_road_diesel', gas: 'CO2e', release: { status: 'authoritative' } },
      });
      await tx.emissionFactor.create({ data: { ...factor, releaseId: fixture.id, version: edition, reportingYear: 2022,
        source: 'Integration test fixture', methodology: 'Copied for the package rollback test' } });
      await tx.factorRelease.update({ where: { id: fixture.id }, data: { sealedAt: new Date() } });
      return fixture;
    });
    try {
      const upload = await sendFile(entry(), await cardWorkbook([
        row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 5, 8, 0), '12,00'),
      ]));
      const batch = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: upload.id } });
      // Every generated v4 UUID sorts before this fixture UUID. The real
      // approval writes the authoritative record first, then rolls it back.
      const fixtureId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
      const data = { id: fixtureId, createdBy: entry().id, reportingYear: 2022, periodValue: 'March',
        category: MC, activityType: 'on_road_diesel', activityValue: 14, activityUnit: 'litres', fuelBatchId: batch.id };
      const calculation = await pricedCalculation(owner, tenant, data);
      await owner.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', ${batch.id}::text || ':' || pg_current_xact_id()::text, true)`;
        await tx.activityRecord.create({ data: recordInput(tenant, { ...data, calculation }) });
      });
      ok(await http.upload(entry().id, '/evidence', PDF, { fuelBatchIds: JSON.stringify([batch.id]) }), 201);
      const submitted = ok(await http.call(entry().id, 'POST', `/fuel-batches/${batch.id}/submit`, {}));
      const records = () => owner.activityRecord.findMany({ where: { fuelBatchId: batch.id }, orderBy: { reportingYear: 'asc' } });
      const before = await records();
      expect(before.map(r => r.reportingYear)).toEqual([2022, 2025]);
      expect(before[1].id < before[0].id).toBe(true);
      expect(JSON.stringify(before[0].calculation)).toContain(release.id);
      expect(JSON.stringify(before[1].calculation)).not.toContain(release.id);
      const auditCount = () => owner.auditLog.count({ where: { organisationId: tenant.organisationId, action: { in: ['approve', 'self_approve'] } } });
      const audits = await auditCount();
      const result = await http.call(tenant.users.superAdmin.id, 'POST', `/fuel-batches/${batch.id}/approve`, { seenSubmittedAt: submitted.submittedAt });
      expect([result.status, result.json.code]).toEqual([409, 'non_authoritative_approval_refused']);
      expect(await records()).toEqual(before);
      expect((await owner.fuelBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe('submitted');
      expect(await auditCount()).toBe(audits);
    } finally {
      await owner.emissionFactor.deleteMany({ where: { releaseId: release.id } });
      await owner.factorRelease.delete({ where: { id: release.id } });
    }
  });

  it('excludes a workbook total from source litres and preserves unknown quantities on attributed skips', async () => {
    const upload = await sendFile(entry(), await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 5), '100,00'),
      row(DEPOT, '34 ABC 102', 'MOTORİN', at(2025, 3, 6), '180,00'),
      row(DEPOT, '34 ABC 103', 'MOTORİN', at(2025, 3, 7), null),
    ], { total: '280,00' }));
    const batches = await owner.fuelBatch.findMany({ where: { importBatchId: upload.id } });
    ok(await http.upload(entry().id, '/evidence', PDF, { fuelBatchIds: JSON.stringify(batches.map(b => b.id)) }), 201);
    for (const batch of batches) ok(await http.call(entry().id, 'POST', `/fuel-batches/${batch.id}/submit`, {}));
    // Current imports keep totals at upload scope. Exercise a retained company-attributed total as well.
    const attributed = await owner.bulkRow.updateMany({ where: { importBatchId: upload.id, skipReason: 'total_row' }, data: { subsidiaryId: S } });
    expect(attributed.count).toBe(1);
    const summary = async (locationId: string | null) => {
      const batch = batches.find(b => b.locationId === locationId)!;
      return ok(await http.call(entry().id, 'GET', `/fuel-batches/${batch.id}/summary`));
    };
    const company = await summary(null);
    expect(company.notTaken).toContainEqual({ reason: 'total_row', rows: 1 });
    expect(company.sourceVersusSent).toMatchObject({ source: { quantity: '100' }, sent: { quantity: '100' } });
    expect((await summary(depot)).sourceVersusSent).toMatchObject({ source: { quantity: null }, sent: { quantity: '180' } });
    const combined = ok(await http.call(tenant.users.masterkey.id, 'GET', `/bulk-uploads/${upload.id}/summary`));
    expect(combined.sourceVersusSent).toMatchObject({ source: { quantity: null }, sent: { quantity: '280' } });
  });

  it('preserves unknown source litres beside a second package with full source history', async () => {
    const upload = await sendFile(entry(), await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 5, 8, 0), '100,00'),
      row(DEPOT, '34 ABC 102', 'MOTORİN', at(2025, 3, 6, 8, 0), '180,00'),
    ]));
    const read = async () => ok(await http.call(tenant.users.masterkey.id, 'GET', `/bulk-uploads/${upload.id}/summary`));
    expect((await read()).sourceVersusSent).toMatchObject({ source: { quantity: '280' }, sent: { quantity: '0' } });
    const batches = await owner.fuelBatch.findMany({ where: { importBatchId: upload.id } });
    ok(await http.upload(entry().id, '/evidence', PDF, { fuelBatchIds: JSON.stringify(batches.map(b => b.id)) }), 201);
    for (const batch of batches) ok(await http.call(entry().id, 'POST', `/fuel-batches/${batch.id}/submit`, {}));
    expect((await read()).sourceVersusSent).toMatchObject({ source: { quantity: '280' }, sent: { quantity: '280' } });
    const missing = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: upload.id, locationId: depot } });
    const card = async () => ok(await http.call(entry().id, 'GET', `/fuel-batches/${missing.id}`));
    expect((await card()).package.upload.skipped).toEqual({ rows: 0, quantity: '0' });
    await owner.bulkRow.deleteMany({ where: { fuelBatchId: missing.id } });
    expect((await card()).package.upload.skipped).toEqual({ rows: null, quantity: null });
    const partial = ok(await http.call(entry().id, 'GET', `/fuel-batches/${missing.id}/summary`));
    expect(partial.sourceVersusSent).toMatchObject({ source: { quantity: null }, sent: { quantity: '180' } });
    const total = await read();
    expect(total.uploadTotal).toMatchObject({ rows: null, litres: { quantity: '280' } });
    expect(total.sourceVersusSent).toMatchObject({ source: { quantity: null }, sent: { quantity: '280' } });
  });

  it('drafts, suggests, asks, previews, sends, forms a package per entity, takes evidence once for all, and is approved', async () => {
    const bytes = await cardWorkbook(CARD, { total: CARD_TOTAL });

    // The draft: the file kept privately, the header found below the title.
    const upload = await draft(entry(), bytes);
    // PR2 (item 29): an intake until its values give a final, positive count.
    expect(upload).toMatchObject({ category: MC, state: 'intake', fileType: 'xlsx', mine: true, existingDraft: false });
    expect(upload.file).toMatchObject({ detectedHeaderRow: CARD_HEADER_ROW, headerRow: CARD_HEADER_ROW, dataRows: CARD.length + 1 });
    const stored = await owner.importBatch.findUniqueOrThrow({ where: { id: upload.id } });
    expect(stored).toMatchObject({ source: 'bulk', state: 'intake', status: 'processing', storagePath: `${tenant.organisationId}/${upload.id}/source.xlsx` });
    expect(await objectExists(observer, 'import-sources', stored.storagePath!)).toBe(true);
    expect(await owner.bulkRow.count({ where: { importBatchId: upload.id } })).toBe(0);
    // The same file again over its own draft answers that draft, storing no second copy.
    expect(await draft(entry(), bytes)).toMatchObject({ id: upload.id, existingDraft: true });

    // Columns: each field's known header, the unmapped columns left alone.
    const columns = ok(await http.call(entry().id, 'GET', `/bulk-uploads/${upload.id}/columns`));
    expect(columns.savedColumnSet).toBe(false);
    const suggested = Object.fromEntries((columns.fields as any[]).filter((f) => f.column !== null).map((f) => [f.key, f.column]));
    expect(suggested).toEqual(COLUMNS);

    // Values: names settled by the register, products by their words, plates by the road plate rule; the rest asked.
    const values = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/values`, { columns: COLUMNS }));
    const entityMarks = Object.fromEntries((values.entityValues as any[]).map((v) => [v.name, [v.mark, v.target]]));
    expect(entityMarks).toEqual({
      'ÖRNEK LOJİSTİK': ['recognised', { subsidiaryId: S, locationId: null }],
      [DEPOT]: ['recognised', { subsidiaryId: S, locationId: depot }],
      [ENERJI]: ['outside_access', null],
      'Bilinmeyen Taşeron Ltd': ['unknown', null],
    });
    expect((values.entities as any[]).map((e) => e.key).sort()).toEqual([S, depot].sort());
    const fuelMarks = Object.fromEntries((values.fuelValues as any[]).map((v) => [v.name, [v.mark, v.answer]]));
    expect(fuelMarks).toMatchObject({
      MOTORİN: ['recognised', 'diesel'],
      'Motorin EuroDiesel': ['recognised', 'diesel'],
      'KURŞUNSUZ 95': ['recognised', 'petrol'],
      AdBlue: ['recognised', 'not_fuel'],
      ÜRE: ['recognised', 'not_fuel'],
      'V-Power': ['unknown', null],
    });
    expect((values.usageValues as any[]).filter((v) => v.mark === 'unknown').map((v) => v.key)).toEqual(['FORKLIFT07']);

    // Unanswered: PR2 (item 29) re-meaning — the values step says so (no count is final), the
    // preview is refused 409 (it answered the unanswered counts before), the upload stays an intake,
    // and the send is refused, storing nothing.
    expect(values.eligibility).toMatchObject({ state: 'unresolved', sourceRows: CARD.length + 1, pendingValues: 3 });
    const unanswered = await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/preview`, { columns: COLUMNS });
    expect([unanswered.status, unanswered.json?.code]).toEqual([409, 'bulk_upload_not_eligible']);
    expect((await owner.importBatch.findUniqueOrThrow({ where: { id: upload.id } })).state).toBe('intake');
    const early = await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/send`, { columns: COLUMNS });
    // PR2: an intake is not a draft yet — refused before its answers are read (400 bulk_values_unanswered before).
    expect([early.status, early.json?.code]).toEqual([409, 'bulk_upload_not_eligible']);
    expect(await owner.bulkRow.count({ where: { importBatchId: upload.id } })).toBe(0);

    // The preview with every answer: the file total beside the total to send, a reason for each skipped row.
    const body = { columns: COLUMNS, answers: answersFor(values, MAIN_PICKS()) };
    const preview = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/preview`, body));
    expect(preview).toMatchObject({
      unit: 'litres', numberFormat: { format: 'tr' }, rowsToSend: 5, rowsUnanswered: 0,
      unanswered: { entities: 0, fuels: 0, usages: 0 }, fileTotal: '1554.56', totalToSend: '1425.56', periodOverlaps: [],
    });
    const header = CARD_HEADER_ROW;
    expect(Object.fromEntries((preview.skipped as any[]).map((s) => [s.row - header, s.reason]))).toEqual({
      4: 'not_fuel', 5: 'not_fuel', 8: 'outside_access', 9: 'out_of_scope', 10: 'missing_field', 11: 'no_date', 12: 'invalid_number', 13: 'total_row',
    });
    expect(preview.byReason).toMatchObject({ not_fuel: { rows: 2, quantity: '15.00' }, outside_access: { rows: 1, quantity: '80.00' }, out_of_scope: { rows: 1, quantity: '15.00' } });
    expect(preview.packages.map((p: any) => [p.subsidiaryId, p.locationId, p.name, p.rows, p.quantity]).sort()).toEqual(
      [[S, null, LOJISTIK, 3, '1245.56'], [S, depot, DEPOT, 2, '180.00']].sort(),
    );
    expect(JSON.stringify(preview)).not.toMatch(PLATES);

    // The send: every row stored once with its state, one package per entity formed right after.
    const sent = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/send`, { ...body, previewToken: preview.previewToken }));
    expect(sent).toMatchObject({ state: 'sent', rowsStaged: 5, rowsSkipped: 8, formation: { formed: 2, stagedRows: 0, refused: [], unfinished: true } });
    // A company user's "out of scope" applies to this upload only (group B item 14): the fuel and the usage are saved.
    expect(sent.savedChoices).toMatchObject({ columnSet: true, entities: 0, values: 1, usages: 1 });
    expect(JSON.stringify(sent)).not.toMatch(PLATES);
    const rows = await bulkRows(upload.id);
    expect(rows).toHaveLength(CARD.length + 1);
    expect(rows.filter((r) => r.state === 'packaged')).toHaveLength(5);
    expect(rows.filter((r) => r.state === 'skipped').map((r) => r.skipReason).sort()).toEqual(
      ['invalid_number', 'missing_field', 'no_date', 'not_fuel', 'not_fuel', 'out_of_scope', 'outside_access', 'total_row'],
    );
    // An out-of-scope or outside-access row names no entity; a skipped row holds no repeat key.
    for (const r of rows.filter((x) => x.skipReason === 'out_of_scope' || x.skipReason === 'outside_access')) expect([r.subsidiaryId, r.locationId]).toEqual([null, null]);
    expect(rows.filter((r) => r.state === 'skipped' && r.dedupeDigest !== null)).toEqual([]);
    expect(rows.find((r) => r.rowNumber === header + 1)!.fields).toMatchObject({ plate: '34ABC101', fuel: 'diesel', usage: 'on_road', product: 'MOTORİN' });
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: upload.id }, select: { state: true, status: true } })).toEqual({ state: 'sent', status: 'processing' });

    const packages = await owner.fuelBatch.findMany({ where: { importBatchId: upload.id } });
    expect(packages.map((p) => [p.source, p.subsidiaryId, p.locationId, p.status, p.createdBy]).sort()).toEqual(
      [['bulk', S, null, 'draft', entry().id], ['bulk', S, depot, 'draft', entry().id]].sort(),
    );
    const own = packages.find((p) => p.locationId === null)!;
    const atDepot = packages.find((p) => p.locationId === depot)!;
    const records = await owner.activityRecord.findMany({ where: { fuelBatchId: { in: packages.map((p) => p.id) } } });
    expect(records.map((r) => [r.fuelBatchId === own.id ? 'own' : 'depot', r.locationId, r.periodValue, r.activityType, Number(r.activityValue), r.entryParty]).sort()).toEqual(
      [
        ['depot', depot, 'March', 'off_road_diesel', 120, 'company_user'],
        ['depot', depot, 'March', 'on_road_petrol', 60, 'company_user'],
        ['own', null, 'February', 'on_road_diesel', 1200.36, 'company_user'],
        ['own', null, 'March', 'on_road_petrol', 45.2, 'company_user'],
      ].sort(),
    );

    const depotBatch = packages.find(batch => batch.locationId === depot)!;
    const depotSummary = ok(await http.call(entry().id, 'GET', `/fuel-batches/${depotBatch.id}/summary`));
    expect(depotSummary).toMatchObject({
      total: { rows: 2, litres: { quantity: '180' } },
      unitNumberRows: { rows: 1, litres: { quantity: '120' } },
      byUsage: expect.arrayContaining([{ usage: 'off_road', rows: 1, litres: { unit: 'litres', quantity: '120' }, tCo2e: expect.any(Number) },
        { usage: 'on_road', rows: 1, litres: { unit: 'litres', quantity: '60' }, tCo2e: expect.any(Number) }]),
      byLocation: [expect.objectContaining({ locationId: depot, rows: 2 })],
    });
    const ownSummary = ok(await http.call(entry().id, 'GET', `/fuel-batches/${own.id}/summary`));
    expect(ownSummary.byPeriodAndFuel).toMatchObject([
      { year: 2025, month: 2, fuel: 'diesel', rows: 2, litres: { quantity: '1200.36' } },
      { year: 2025, month: 3, fuel: 'petrol', rows: 1, litres: { quantity: '45.2' } },
    ]);
    const uploadSummary = ok(await http.call(tenant.users.masterkey.id, 'GET', `/bulk-uploads/${upload.id}/summary`));
    expect(uploadSummary).toMatchObject({ companies: [{ subsidiaryId: S, packages: 2, total: { rows: 5, litres: { quantity: '1425.56' } } }],
      uploadTotal: { rows: 5, litres: { quantity: '1425.56' } }, withheld: 0 });
    expect(uploadSummary.uploadTotal.tCo2e).toBeCloseTo(ownSummary.total.tCo2e + depotSummary.total.tCo2e, 10);

    // The package's rows, with their plates, on its own read.
    const packageRows = ok(await http.call(entry().id, 'GET', `/fuel-batches/${own.id}/package-rows`));
    expect(packageRows).toMatchObject({ total: 3, quantity: '1245.56', unit: 'litres' });
    expect((packageRows.rows as any[]).map((r) => r.plate).sort()).toEqual(['34ABC101', '34ABC101', '34ABC102']);
    const filtered = ok(await http.call(entry().id, 'GET', `/fuel-batches/${own.id}/package-rows?fuel=petrol`));
    expect(filtered).toMatchObject({ total: 1, quantity: '45.2' });
    // Recent uploads: sent, with packages never submitted — unfinished.
    expect((await recent(entry())).find((u) => u.id === upload.id)).toMatchObject({ status: 'unfinished', stagedRows: 0 });

    // A package without evidence is refused at submit; nothing moves.
    const bare = await http.call(entry().id, 'POST', `/fuel-batches/${own.id}/submit`, {});
    expect(bare.status, bare.text).toBeGreaterThanOrEqual(400);
    expect(bare.json).toMatchObject({ code: 'evidence_required' });
    expect((await owner.fuelBatch.findUniqueOrThrow({ where: { id: own.id } })).status).toBe('draft');

    // One document for every package: one copy each, under the package's company.
    const evidence = ok(await http.upload(entry().id, '/evidence', PDF, { fuelBatchIds: JSON.stringify([own.id, atDepot.id]) }), 201);
    expect(evidence.failed).toEqual([]);
    expect((evidence.attached as any[]).map((a) => a.fuelBatchId).sort()).toEqual([own.id, atDepot.id].sort());
    expect(new Set((evidence.attached as any[]).map((a) => a.evidenceId)).size).toBe(2);
    for (const p of [own, atDepot]) {
      const links = await owner.activityRecordEvidence.count({ where: { activityRecord: { fuelBatchId: p.id } } });
      expect(links, p.id).toBe(records.filter((r) => r.fuelBatchId === p.id).length);
    }

    // Submitted by the uploader; the last submit completes the upload.
    const submitted: Record<string, any> = {};
    for (const p of [own, atDepot]) {
      submitted[p.id] = ok(await http.call(entry().id, 'POST', `/fuel-batches/${p.id}/submit`, {}));
      expect(submitted[p.id].status).toBe('submitted');
    }
    expect((await recent(entry())).find((u) => u.id === upload.id)).toMatchObject({ status: 'completed' });
    // Only the routed approver decides: the uploader cannot approve its own package.
    const self = await http.call(entry().id, 'POST', `/fuel-batches/${own.id}/approve`, { seenSubmittedAt: submitted[own.id].submittedAt });
    expect(self.status).toBe(403);
    for (const p of [own, atDepot]) {
      const approved = ok(await http.call(tenant.users.superAdmin.id, 'POST', `/fuel-batches/${p.id}/approve`, { seenSubmittedAt: submitted[p.id].submittedAt }));
      expect(approved.status).toBe('approved');
    }
    expect(new Set((await owner.activityRecord.findMany({ where: { fuelBatchId: { in: [own.id, atDepot.id] } } })).map((r) => r.status))).toEqual(new Set(['approved']));

    // The same file again (owner decision 2026-12-01, option C): stored as a
    // draft and noted in the preview. For its uploader every row it may send is
    // stored, so the send adds no new row and is refused, storing nothing.
    const storedRows = await owner.bulkRow.count({ where: { organisationId: tenant.organisationId } });
    const again = await trySend(entry(), bytes, MAIN_PICKS());
    expect(again.preview).toMatchObject({ uploadedBefore: true, rowsToSend: 0 });
    const refused = await again.send();
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'bulk_file_uploaded_before' });
    expect((await owner.importBatch.findUniqueOrThrow({ where: { id: again.id } })).state).toBe('draft');
    expect(await owner.importBatch.count({ where: { organisationId: tenant.organisationId, source: 'bulk', state: 'sent' } })).toBe(1);
    expect(await owner.bulkRow.count({ where: { organisationId: tenant.organisationId } })).toBe(storedRows);
    // For the masterkey the row skipped outside the uploader's access is not
    // stored: the same file would send it, and only it (noted, not refused).
    const wider = await trySend(tenant.users.masterkey, bytes, MAIN_PICKS());
    expect(wider.preview).toMatchObject({ uploadedBefore: true, rowsToSend: 1, totalToSend: '80.00' });
    expect((wider.preview.packages as any[]).map((p) => p.subsidiaryId)).toEqual([T]);

    // A plate is in bulk_rows.fields and the row reads only: no record, no audit row, no package card holds one.
    const trail = await owner.auditLog.findMany({ where: { OR: [{ organisationId: tenant.organisationId }, { userId: { in: tenant.profileIds } }] } });
    expect(trail.length).toBeGreaterThan(0);
    expect(JSON.stringify(trail)).not.toMatch(PLATES);
    const allRecords = await owner.activityRecord.findMany({ where: { subsidiary: { organisationId: tenant.organisationId } } });
    expect(JSON.stringify(allRecords)).not.toMatch(PLATES);
    for (const p of [own, atDepot]) {
      const card = await http.call(tenant.users.superAdmin.id, 'GET', `/fuel-batches/${p.id}`);
      expect(card.status).toBe(200);
      expect(card.text).not.toMatch(PLATES);
      const history = await http.call(tenant.users.superAdmin.id, 'GET', `/fuel-batches/${p.id}/audit-trail`);
      expect(history.text).not.toMatch(PLATES);
    }
    expect(JSON.stringify(await recent(entry()))).not.toMatch(PLATES);
    // The audit trail holds plates nowhere, though the rows kept them (the regex is no vacuous pass).
    expect(JSON.stringify((await bulkRows(upload.id)).map((r) => r.fields))).toMatch(PLATES);
  }, 120_000);

  it('counts the same number once per mapped header, including both quantities', async () => {
    const first = await sendFile(entry(), await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'Motorin', at(2025, 2, 1), '12', '77')]));
    const second = await sendFile(entry(), await cardWorkbook(
      [row(LOJISTIK, '34 ABC 101', 'Motorin', at(2025, 2, 1), '18', '77')], { recordHeader: 'EVRAK NO' },
    ));
    expect(first.preview.rowsToSend).toBe(1);
    expect(second.preview.rowsToSend).toBe(1);
    const counted = await owner.bulkRow.aggregate({
      where: { organisationId: tenant.organisationId, category: MC, state: 'packaged' },
      _count: true, _sum: { quantity: true },
    });
    expect(counted._count).toBe(2);
    expect(counted._sum.quantity?.toString()).toBe('30');
  });

  it('a corrected company answer does not count a numbered sale twice', async () => {
    const user = tenant.users.masterkey;
    const alias = 'Fleet West';
    const rows = [row(alias, '34 ABC 101', 'Motorin', at(2025, 2, 1), '12', '77')];
    const first = await sendFile(user, await cardWorkbook(rows), { entities: { [alias]: S } });
    const mapping = await owner.bulkMapping.findFirstOrThrow({ where: { organisationId: tenant.organisationId, kind: 'entity', subsidiaryId: S } });
    const corrected = ok(await http.call(user.id, 'PATCH', `/bulk-mappings/${mapping.id}`, { entityKey: T }));
    expect(corrected.target.subsidiaryId).toBe(T);
    const overlap = await sendFile(user, await cardWorkbook(rows, { extra: 'overlap' }));
    expect(overlap.preview.rowsToSend).toBe(0);
    expect((await bulkRows(overlap.id))[0]).toMatchObject({ state: 'skipped', skipReason: 'repeat' });
    expect((await bulkRows(first.id))[0]).toMatchObject({ state: 'packaged', subsidiaryId: S });
  });

  it('an existing number-only digest blocks both identical and overlapping files', async () => {
    const number = '7'.repeat(260);
    const rows = [row(LOJISTIK, '34 ABC 101', 'Motorin', at(2025, 2, 1), '12', number)];
    const bytes = await cardWorkbook(rows);
    const first = await sendFile(entry(), bytes);
    // Recreate the live digest written by the previous release, using the full source number.
    const key = await readDedupeKey(owner, tenant.organisationId);
    const original = await owner.bulkRow.findFirstOrThrow({ where: { importBatchId: first.id } });
    await owner.bulkRow.update({ where: { id: original.id }, data: {
      dedupeDigest: bulkDigest(key!, MC, JSON.stringify(['record', number])),
    } });
    const identical = await trySend(entry(), bytes);
    expect(identical.preview).toMatchObject({ uploadedBefore: true, rowsToSend: 0 });
    expect((await identical.send()).json).toMatchObject({ code: 'bulk_file_uploaded_before' });
    const overlap = await sendFile(entry(), await cardWorkbook(rows, { recordHeader: 'EVRAK NO' }));
    expect(overlap.preview.rowsToSend).toBe(0);
    expect((await bulkRows(overlap.id))[0]).toMatchObject({ state: 'skipped', skipReason: 'repeat' });
    expect(await owner.bulkRow.count({ where: { organisationId: tenant.organisationId, state: 'packaged' } })).toBe(1);
  });

  it('an overlapping file stores only its new rows; the earlier rows are repeats, and the saved choices answer for it', async () => {
    const february = [
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 2, 3, 8, 0), '100,00', 'S-100001'),
      row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 2, 4, 8, 0), '200,00', 'S-100002'),
      row(DEPOT, 'FORKLIFT-07', 'V-Power', at(2025, 2, 5, 8, 0), '30,00', 'S-100003'),
    ];
    const first = await sendFile(entry(), await cardWorkbook(february), { fuels: { 'V-Power': 'petrol' }, usages: { FORKLIFT07: 'off_road' } });
    expect(first.send).toMatchObject({ rowsStaged: 3, formation: { formed: 2 } });

    const march = row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '50,00', 'S-100004');
    const bytes = await cardWorkbook([...february, march]);
    const second = await draft(entry(), bytes);
    // The column set saved for this header sequence is offered; the V-Power and forklift answers are saved.
    const columns = ok(await http.call(entry().id, 'GET', `/bulk-uploads/${second.id}/columns`));
    expect(columns.savedColumnSet).toBe(true);
    const values = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${second.id}/values`, { columns: COLUMNS }));
    expect((values.fuelValues as any[]).find((v) => v.name === 'V-Power')).toMatchObject({ mark: 'saved', answer: 'petrol' });
    expect((values.usageValues as any[]).find((v) => v.key === 'FORKLIFT07')).toMatchObject({ mark: 'saved', usage: 'off_road' });

    const preview = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${second.id}/preview`, { columns: COLUMNS }));
    expect(preview).toMatchObject({ rowsToSend: 1, totalToSend: '50.00', fileTotal: '380.00', byReason: { repeat: { rows: 3, quantity: '330.00' } } });
    const sent = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${second.id}/send`, { columns: COLUMNS, previewToken: preview.previewToken }));
    expect(sent).toMatchObject({ rowsStaged: 1, byReason: { repeat: { rows: 3 } }, formation: { formed: 1 } });
    const rows = await bulkRows(second.id);
    expect(rows.map((r) => [r.state, r.skipReason])).toEqual([
      ['skipped', 'repeat'], ['skipped', 'repeat'], ['skipped', 'repeat'], ['packaged', null],
    ]);
    // Only March went into the second upload's package.
    const pkg = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: second.id } });
    const records = await owner.activityRecord.findMany({ where: { fuelBatchId: pkg.id } });
    expect(records.map((r) => [r.periodValue, Number(r.activityValue)])).toEqual([['March', 50]]);
  }, 120_000);

  it('a package withdrawn frees its rows’ repeat keys: a later file sends them again, the other package’s rows stay repeats', async () => {
    const rows = [
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 4, 3, 8, 0), '100,00', 'S-200001'),
      row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 4, 4, 8, 0), '40,00', 'S-200002'),
      row(DEPOT, '06 DEF 45', 'MOTORİN', at(2025, 4, 5, 8, 0), '25,00', 'S-200003'),
    ];
    const bytes = await cardWorkbook(rows);
    const first = await sendFile(entry(), bytes);
    const packages = await owner.fuelBatch.findMany({ where: { importBatchId: first.id } });
    const own = packages.find((p) => p.locationId === null)!;

    // A reason is required; then the package and its rows are withdrawn, its records removed.
    expect((await http.call(entry().id, 'POST', `/fuel-batches/${own.id}/withdraw`, { reason: '   ' })).status).toBe(400);
    const withdrawn = ok(await http.call(entry().id, 'POST', `/fuel-batches/${own.id}/withdraw`, { reason: 'Wrong month in the export' }));
    expect(withdrawn.status).toBe('withdrawn');
    expect((await bulkRows(first.id)).map((r) => [r.locationId, r.state])).toEqual([[null, 'withdrawn'], [null, 'withdrawn'], [depot, 'packaged']]);
    expect(await owner.activityRecord.count({ where: { fuelBatchId: own.id, status: { not: 'voided' } } })).toBe(0);

    // The very same file again (owner decision 2026-12-01, option C): accepted,
    // noted as uploaded before; the withdrawn rows are new again, the depot's a repeat.
    const second = await sendFile(entry(), bytes);
    expect(second.preview).toMatchObject({ uploadedBefore: true, rowsToSend: 2, totalToSend: '140.00', byReason: { repeat: { rows: 1, quantity: '25.00' } } });
    expect(second.send).toMatchObject({ rowsStaged: 2, formation: { formed: 1, refused: [] } });
    const again = await owner.fuelBatch.findMany({ where: { importBatchId: second.id } });
    expect(again.map((p) => [p.subsidiaryId, p.locationId])).toEqual([[S, null]]);
    // Each digest is held once among the organisation's counted rows.
    const live = await owner.bulkRow.findMany({ where: { organisationId: tenant.organisationId, state: { in: ['staged', 'packaged'] } }, select: { dedupeDigest: true } });
    expect(new Set(live.map((r) => r.dedupeDigest)).size).toBe(live.length);
    // Both copies of the file are sent: no one-sent-copy index any more.
    expect(await owner.importBatch.count({ where: { organisationId: tenant.organisationId, source: 'bulk', state: 'sent' } })).toBe(2);
    // Sent a third time, it adds nothing: refused, storing nothing.
    const third = await trySend(entry(), bytes);
    expect(third.preview).toMatchObject({ uploadedBefore: true, rowsToSend: 0 });
    expect((await third.send()).json).toMatchObject({ code: 'bulk_file_uploaded_before' });
  }, 120_000);

  it('refuses a reviewed send when a different file has since stored just one of its rows', async () => {
    const shared = row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 5, 3, 8, 0), '100,00', 'S-300001');
    const remaining = row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 5, 4, 8, 0), '40,00', 'S-300002');
    const user = entry();
    const reviewed = await trySend(user, await cardWorkbook([shared, remaining]));
    expect(reviewed.preview).toMatchObject({ rowsToSend: 2, rowsSkipped: 0 });
    const other = await sendFile(user, await cardWorkbook([shared]));
    expect(other.send.rowsStaged).toBe(1);

    const refused = await reviewed.send();
    expect([refused.status, refused.json?.code]).toEqual([409, 'bulk_preview_required']);
    expect(await bulkRows(reviewed.id)).toEqual([]);
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: reviewed.id } })).toMatchObject({ state: 'draft' });
    expect(await owner.fuelBatch.count({ where: { importBatchId: reviewed.id } })).toBe(0);

    const path = `/bulk-uploads/${reviewed.id}`;
    const fresh = ok(await http.call(user.id, 'POST', `${path}/preview`, reviewed.body));
    expect(fresh).toMatchObject({ uploadedBefore: false, rowsToSend: 1, rowsSkipped: 1, byReason: { repeat: { rows: 1, quantity: '100.00' } } });
    const sent = ok(await http.call(user.id, 'POST', `${path}/send`, { ...reviewed.body, previewToken: fresh.previewToken }));
    expect(sent).toMatchObject({ rowsStaged: 1, rowsSkipped: 1, formation: { formed: 1 } });
    expect((await bulkRows(reviewed.id)).map(r => [r.state, r.skipReason])).toEqual([['skipped', 'repeat'], ['packaged', null]]);
  });

  it('two concurrent sends of the same file by two people store its rows once: the other is refused, storing nothing', async () => {
    const bytes = await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 5, 3, 8, 0), '100,00'),
      row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 5, 4, 8, 0), '40,00'),
    ]);
    const mine = await trySend(entry(), bytes);
    const theirs = await trySend(tenant.users.masterkey, bytes);
    expect([mine.preview.uploadedBefore, theirs.preview.uploadedBefore]).toEqual([false, false]);
    let answers = await Promise.all([mine.send(), theirs.send()]);
    // One parse per replica (the import permit, task 11.1): the second send
    // is refused 429 at the door while the first parses — or, when the two do
    // not overlap there, meets the first's stored rows under the file lock.
    // Sent again, the loser is refused 409: the file adds no row.
    const loser = answers.findIndex((a) => a.status === 429);
    if (loser >= 0) {
      expect(answers.map((a) => a.status).sort()).toEqual([200, 429]);
      answers = [answers[1 - loser]!, await (loser === 0 ? mine : theirs).send()];
    }
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)!.json).toMatchObject({ code: 'bulk_file_uploaded_before' });
    expect(answers.find((a) => a.status === 200)!.json).toMatchObject({ rowsStaged: 2 });
    expect(await owner.importBatch.count({ where: { organisationId: tenant.organisationId, source: 'bulk', state: 'sent' } })).toBe(1);
    const live = await owner.bulkRow.findMany({ where: { organisationId: tenant.organisationId, state: { in: ['staged', 'packaged'] } }, select: { dedupeDigest: true } });
    expect(live).toHaveLength(2);
    expect(await owner.bulkRow.count({ where: { organisationId: tenant.organisationId } })).toBe(2);
  }, 120_000);
});

describe('an answer that leaves rows out is saved by a manager of the saved choices only (group B of the phase3 follow-ups, item 14)', () => {
  /** Draft and values of a file: the upload and its values step. */
  async function valuesOf(user: RequestUser, bytes: Buffer) {
    const upload = await draft(user, bytes);
    const values = ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/values`, { columns: COLUMNS }));
    const send = async (picks: Picks) => {
      const body = { columns: COLUMNS, answers: answersFor(values, picks) };
      const preview = ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/preview`, body));
      return ok(await http.call(user.id, 'POST', `/bulk-uploads/${upload.id}/send`, { ...body, previewToken: preview.previewToken }));
    };
    return { upload, values, send };
  }
  const mark = (values: any, kind: 'entityValues' | 'fuelValues', name: string) => (values[kind] as any[]).find((v) => v.name === name);

  it('uses a newly registered location on an open upload even after its name was saved as out of scope', async () => {
    const name = 'Yeni Depo';
    const first = await sendFile(tenant.users.masterkey, await cardWorkbook([
      row(LOJISTIK, '34 ABC 201', 'MOTORİN', at(2025, 5, 2, 8, 0), '10,00'),
      row(name, '34 ABC 202', 'MOTORİN', at(2025, 5, 3, 8, 0), '11,00'),
    ]), { entities: { [name]: 'out_of_scope' } });
    expect(first.send.savedChoices.entities).toBe(1);
    // A sendable row beside the saved out-of-scope name, so a real preview (and its token) exists before the location does.
    const upload = await draft(entry(), await cardWorkbook([
      row(LOJISTIK, '34 ABC 204', 'MOTORİN', at(2025, 6, 3, 8, 0), '9,00', 'S-OLD-COMPANY'),
      row(name, '34 ABC 203', 'MOTORİN', at(2025, 6, 4, 8, 0), '12,00', 'S-NEW-LOCATION'),
    ]));
    const step = async (name: string) => ok(await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/${name}`, { columns: COLUMNS }));
    const saved = await step('values');
    expect(mark(saved, 'entityValues', name)).toMatchObject({ mark: 'saved', target: 'out_of_scope' });
    expect(saved.eligibility).toMatchObject({ state: 'eligible', rows: 1, sourceRows: 2 });
    const previous = await step('preview');
    expect(previous).toMatchObject({ rowsToSend: 1, rowsSkipped: 1 });
    const site = await owner.location.create({ data: { subsidiaryId: S, name, geographyCode: 'TR' } });
    const target = { subsidiaryId: S, locationId: site.id };
    const values = await step('values');
    expect(values.entities).toContainEqual(expect.objectContaining({ key: site.id, ...target }));
    expect(mark(values, 'entityValues', name)).toMatchObject({ mark: 'recognised', target });
    expect(values.eligibility).toMatchObject({ state: 'eligible', rows: 2 });
    const send = (previewToken?: string) => http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/send`, { columns: COLUMNS, previewToken });
    const sends = () => owner.auditLog.count({ where: { entityId: upload.id, action: 'bulk_import' } });
    const before = await sends();
    // The earlier preview's REAL token, made stale by the new location, and no token at all: both refused, nothing stored.
    for (const token of [previous.previewToken as string, undefined]) {
      const refused = await send(token);
      expect([refused.status, refused.json?.code], String(token)).toEqual([409, 'bulk_preview_required']);
      expect(await bulkRows(upload.id)).toEqual([]);
      expect(await sends()).toBe(before);
      expect(await owner.fuelBatch.count({ where: { importBatchId: upload.id } })).toBe(0);
      expect(await owner.importBatch.findUniqueOrThrow({ where: { id: upload.id } })).toMatchObject({ state: 'draft' });
    }
    const current = await step('preview');
    expect(current.previewToken).not.toBe(previous.previewToken);
    expect(current.packages).toEqual(expect.arrayContaining([expect.objectContaining(target), expect.objectContaining({ subsidiaryId: S, locationId: null })]));
    expect(ok(await send(current.previewToken))).toMatchObject({ rowsStaged: 2, formation: { formed: 2 } });
    expect((await bulkRows(upload.id)).map((r) => [r.locationId, r.state])).toEqual([[null, 'packaged'], [site.id, 'packaged']]);
  });

  it("a standard user's skip and out of scope apply to its upload only and are asked again of a masterkey; a masterkey's not fuel is saved and settles a standard user's next upload", async () => {
    const masterkey = tenant.users.masterkey;
    const SUBCONTRACTOR = 'Bilinmeyen Taşeron Ltd';

    // The company user skips a product and puts a name out of scope.
    const first = await valuesOf(entry(), await cardWorkbook([
      row(LOJISTIK, '34 ABC 201', 'MOTORİN', at(2025, 5, 2, 8, 0), '10,00'),
      row(LOJISTIK, '34 ABC 202', 'Ultimate Pro', at(2025, 5, 3, 8, 0), '11,00'),
      row(SUBCONTRACTOR, '34 ABC 203', 'MOTORİN', at(2025, 5, 4, 8, 0), '12,00'),
    ]));
    expect(mark(first.values, 'fuelValues', 'Ultimate Pro')).toMatchObject({ mark: 'unknown' });
    const mine = await first.send({ entities: { [SUBCONTRACTOR]: 'out_of_scope' }, fuels: { 'Ultimate Pro': 'skip' } });
    expect(mine).toMatchObject({ rowsStaged: 1, rowsSkipped: 2, byReason: { out_of_scope: { rows: 1 }, skipped_by_user: { rows: 1 } } });
    expect(mine.savedChoices).toMatchObject({ entities: 0, values: 0 });
    expect(await owner.bulkMapping.count({ where: { organisationId: tenant.organisationId, kind: { in: ['entity', 'value'] } } })).toBe(0);

    // The masterkey's next upload asks both again; it marks a product not fuel, and that is saved.
    const second = await valuesOf(masterkey, await cardWorkbook([
      row(LOJISTIK, '34 ABC 204', 'Ultimate Pro', at(2025, 6, 2, 8, 0), '13,00'),
      row(SUBCONTRACTOR, '34 ABC 205', 'MOTORİN', at(2025, 6, 3, 8, 0), '14,00'),
      row(LOJISTIK, '34 ABC 206', 'Kahve Makinesi', at(2025, 6, 4, 8, 0), '1,00'),
    ]));
    expect(mark(second.values, 'entityValues', SUBCONTRACTOR)).toMatchObject({ mark: 'unknown', target: null });
    expect(mark(second.values, 'fuelValues', 'Ultimate Pro')).toMatchObject({ mark: 'unknown', answer: null });
    expect(mark(second.values, 'fuelValues', 'Kahve Makinesi')).toMatchObject({ mark: 'unknown', answer: null });
    const theirs = await second.send({ entities: { [SUBCONTRACTOR]: 'out_of_scope' }, fuels: { 'Ultimate Pro': 'diesel', 'Kahve Makinesi': 'not_fuel' } });
    expect(theirs.savedChoices).toMatchObject({ entities: 1, values: 2 });

    // The company user's next upload: every answer settled from the masterkey's, nothing asked.
    const third = await valuesOf(entry(), await cardWorkbook([
      row(LOJISTIK, '34 ABC 207', 'Kahve Makinesi', at(2025, 7, 2, 8, 0), '2,00'),
      row(LOJISTIK, '34 ABC 208', 'Ultimate Pro', at(2025, 7, 3, 8, 0), '15,00'),
      row(SUBCONTRACTOR, '34 ABC 209', 'MOTORİN', at(2025, 7, 4, 8, 0), '16,00'),
    ]));
    expect(mark(third.values, 'fuelValues', 'Kahve Makinesi')).toMatchObject({ mark: 'saved', answer: 'not_fuel' });
    expect(mark(third.values, 'fuelValues', 'Ultimate Pro')).toMatchObject({ mark: 'saved', answer: 'diesel' });
    expect(mark(third.values, 'entityValues', SUBCONTRACTOR)).toMatchObject({ mark: 'saved', target: 'out_of_scope' });
    const settled = await third.send({});
    expect(settled).toMatchObject({ rowsStaged: 1, rowsSkipped: 2, byReason: { not_fuel: { rows: 1 }, out_of_scope: { rows: 1 } } });
  });
});

describe('equal rows with no record number and no time (owner decision 2026-12-01, option A)', () => {
  const depotColumns = { entity: 1, plate: 2, fuel: 3, quantity: 4 };
  const fileValues = { period: { kind: 'annual', year: 2025 } };
  const tank = (quantity: string) => ({ company: LOJISTIK, plate: 'DEPO TANK 1', product: 'MOTORİN', quantity });
  /** The card's columns without its record number (the card export writes one on every row). */
  const { recordNo: _recordNo, ...unnumbered } = COLUMNS;

  it('a depot file of 5000, 5000 and 3000 sends 13000; the same rows again are repeats; three 5000 rows later add one', async () => {
    const user = entry();
    const picks = { usages: { DEPOTANK1: 'off_road' } };
    const first = await sendFile(user, await depotWorkbook(['5.000,00', '5.000,00', '3.000,00'].map(tank)), picks, { columns: depotColumns, fileValues });
    expect(first.preview).toMatchObject({ rowsToSend: 3, totalToSend: '13000.00' });
    expect(first.send).toMatchObject({ rowsStaged: 3, rowsSkipped: 0, formation: { formed: 1 } });
    const pkg = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: first.id } });
    const records = await owner.activityRecord.findMany({ where: { fuelBatchId: pkg.id } });
    expect(records.reduce((sum, r) => sum + Number(r.activityValue), 0)).toBe(13000);

    // The same rows in another file (the quantities written another way): all three stored.
    const again = await trySend(user, await depotWorkbook(['5000', '5000', '3000'].map(tank)), {}, { columns: depotColumns, fileValues });
    expect(again.preview).toMatchObject({ uploadedBefore: false, rowsToSend: 0, byReason: { repeat: { rows: 3 } } });

    const later = await sendFile(user, await depotWorkbook(['5.000,00', '5.000,00', '5.000,00'].map(tank)), {}, { columns: depotColumns, fileValues });
    expect(later.send).toMatchObject({ rowsStaged: 1, byReason: { repeat: { rows: 2 } } });
    const live = await owner.bulkRow.findMany({ where: { organisationId: tenant.organisationId, state: { in: ['staged', 'packaged'] } }, select: { dedupeDigest: true } });
    expect(live).toHaveLength(4);
    expect(new Set(live.map((r) => r.dedupeDigest)).size).toBe(4);
  }, 120_000);

  it('two equal fills of one plate on a date-only day both send; two at the same minute are one fill and a repeat', async () => {
    const day = await sendFile(entry(), await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 6, 10), '50,00'),
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 6, 10), '50,00'),
    ]), {}, { columns: unnumbered });
    expect(day.send).toMatchObject({ rowsStaged: 2, rowsSkipped: 0 });
    const minute = await sendFile(entry(), await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 6, 11, 8, 41), '50,00'),
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 6, 11, 8, 41), '50,00'),
    ]), {}, { columns: unnumbered });
    expect(minute.send).toMatchObject({ rowsStaged: 1, byReason: { repeat: { rows: 1, quantity: '50.00' } } });
  }, 120_000);
});

describe('formation refused, resumed and released; the recent uploads (bulk-upload)', () => {
  const lockMarch = (subsidiaryId: string) =>
    owner.periodLock.create({
      data: { subsidiaryId, reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'March', lockedBy: tenant.users.masterkey.id },
    });

  it('a locked period stops one entity’s package: its rows stay staged; resumed after the unlock — twice at once — it forms once', async () => {
    const mk = tenant.users.masterkey;
    const lock = await lockMarch(S);
    const { id, send } = await sendFile(mk, await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00'),
      row(LOJISTIK, '34 ABC 102', 'KURŞUNSUZ 95', at(2025, 3, 4, 8, 0), '20,00'),
      row(ENERJI, '35 KL 300', 'MOTORİN', at(2025, 3, 5, 8, 0), '70,00'),
    ]));
    expect(send.formation).toMatchObject({ formed: 1, stagedRows: 2, unfinished: true, refused: [{ subsidiaryId: S, locationId: null, rows: 2, code: 'period_locked' }] });
    expect((await recent(mk)).find((u) => u.id === id)).toMatchObject({ status: 'unfinished', stagedRows: 2 });
    expect(await owner.activityRecord.count({ where: { subsidiaryId: S, category: MC } })).toBe(0);

    // Still locked: a resume refuses the same way and forms nothing.
    expect(ok(await http.call(mk.id, 'POST', `/bulk-uploads/${id}/packages`))).toMatchObject({ formed: 0, stagedRows: 2, refused: [{ code: 'period_locked' }] });

    await owner.periodLock.delete({ where: { id: lock.id } });
    // Two resumes at the same moment (a retried request beside the first): the
    // API admits one write of a user at a time (429 for the other), so the
    // pair is driven on the application's own formation service, under it.
    const formation = http.app.get(BulkPackageFormationService);
    const companies = await owner.subsidiary.findMany({ where: { organisationId: tenant.organisationId }, select: { id: true } });
    const asGuard: RequestUser = { ...mk, accessibleSubsidiaryIds: companies.map((c) => c.id) };
    const [a, b] = await Promise.all([formation.formPackages(asGuard, id), formation.formPackages(asGuard, id)]);
    expect(a.formed + b.formed).toBe(1);
    for (const answer of [a, b]) expect(answer.packages).toHaveLength(2);
    const packages = await owner.fuelBatch.findMany({ where: { importBatchId: id } });
    expect(packages.map((p) => p.subsidiaryId).sort()).toEqual([S, T].sort());
    const records = await owner.activityRecord.findMany({ where: { subsidiaryId: S, category: MC } });
    expect(records.map((r) => [r.activityType, Number(r.activityValue)]).sort()).toEqual([['on_road_diesel', 100], ['on_road_petrol', 20]]);
    // And once more, nothing left: nothing formed twice.
    expect(ok(await http.call(mk.id, 'POST', `/bulk-uploads/${id}/packages`))).toMatchObject({ formed: 0, stagedRows: 0, refused: [] });
    expect(await owner.fuelBatch.count({ where: { importBatchId: id } })).toBe(2);
    expect(await owner.bulkRow.count({ where: { importBatchId: id, state: 'staged' } })).toBe(0);
  }, 120_000);

  it('the uploader releases a refused entity’s rows: skipped by the user, audited, the upload completed; no one else may', async () => {
    const user = entry();
    await lockMarch(S);
    const { id, send } = await sendFile(user, await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00'),
      row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 3, 4, 8, 0), '20,50'),
    ]));
    expect(send.formation).toMatchObject({ formed: 0, stagedRows: 2, refused: [{ code: 'period_locked' }] });

    // Another reader of the organisation (the masterkey reads every upload) may not release it.
    expect((await http.call(tenant.users.masterkey.id, 'POST', `/bulk-uploads/${id}/release`, { subsidiaryId: S })).status).toBe(403);
    const released = ok(await http.call(user.id, 'POST', `/bulk-uploads/${id}/release`, { subsidiaryId: S }));
    expect(released).toEqual({ uploadId: id, released: { rows: 2, quantity: '120.50' }, unfinished: false });
    expect((await bulkRows(id)).map((r) => [r.state, r.skipReason])).toEqual([['skipped', 'skipped_by_user'], ['skipped', 'skipped_by_user']]);
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id }, select: { status: true } })).toEqual({ status: 'completed' });
    // PR2: besides the release, the one intake→draft promotion of its values step.
    const updates = await owner.auditLog.findMany({ where: { entity: 'import_batch', entityId: id, action: 'update', userId: user.id }, select: { diff: true } });
    const promotion = (d: unknown) => (d as { bulk?: { state?: { before?: string; after?: string } } })?.bulk?.state?.before === 'intake';
    expect(updates.filter((r) => promotion(r.diff))).toEqual([{ diff: { bulk: { state: { before: 'intake', after: 'draft' } } } }]);
    expect(updates).toHaveLength(2);
    expect(await owner.fuelBatch.count({ where: { importBatchId: id } })).toBe(0);
    // Released keys are free: the rows may be sent again in another file once the period opens.
    expect(await owner.bulkRow.count({ where: { importBatchId: id, dedupeDigest: { not: null }, state: { in: ['staged', 'packaged'] } } })).toBe(0);
  }, 120_000);

  it('lists the caller’s recent uploads newest first: a draft, an unfinished send and a completed one; a discarded draft is left out', async () => {
    const user = entry();
    const mine = (await recent(user)).length;
    expect(mine).toBe(0);
    const unfinished = await sendFile(user, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 5, 3, 8, 0), '10,00')]));
    await lockMarch(S);
    const completed = await sendFile(user, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 9, 8, 0), '11,00')]));
    ok(await http.call(user.id, 'POST', `/bulk-uploads/${completed.id}/release`, { subsidiaryId: S }));
    const stillDraft = await draft(user, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 6, 3, 8, 0), '12,00', 'draft-june')]));
    // PR2 (item 29): a draft once its values give a positive count; an intake not yet answered is not listed.
    expect(ok(await http.call(user.id, 'POST', `/bulk-uploads/${stillDraft.id}/values`, { columns: COLUMNS })).eligibility).toMatchObject({ state: 'eligible', rows: 1 });
    const intake = await draft(user, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 8, 3, 8, 0), '14,00')]));
    expect(intake.state).toBe('intake');
    const discarded = await draft(user, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 7, 3, 8, 0), '13,00')]));
    ok(await http.call(user.id, 'DELETE', `/bulk-uploads/${discarded.id}`));

    const list = await recent(user);
    expect(list.map((u) => [u.id, u.status])).toEqual([
      [stillDraft.id, 'draft'],
      [completed.id, 'completed'],
      [unfinished.id, 'unfinished'],
    ]);
    expect(list.find((u) => u.id === unfinished.id).packages).toHaveLength(1);
    // Another standard user of the company lists none of them; the masterkey (every import) lists all three.
    const colleague = await addMember(owner, tenant, UserRole.standard_user, { grants: [S] });
    expect(await recent(colleague)).toEqual([]);
    expect((await recent(tenant.users.masterkey)).map((u) => u.id)).toEqual(list.map((u) => u.id));
  }, 120_000);
});

describe('the yearly-beside-monthly note, and a central reporter’s rows outside its grant (bulk-upload, D10)', () => {
  it('a yearly depot file beside monthly records of the same company, fuel and year: noted in the preview, never refused', async () => {
    const user = entry();
    await sendFile(user, await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 1, 10, 8, 0), '100,00'),
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 2, 10, 8, 0), '200,00'),
    ]));
    const depotColumns = { entity: 1, plate: 2, fuel: 3, quantity: 4 };
    const fileValues = { period: { kind: 'annual', year: 2025 } };
    const { send, preview } = await sendFile(
      user,
      await depotWorkbook([{ company: LOJISTIK, plate: 'DEPO TANK 1', product: 'MOTORİN', quantity: '1.200,00' }]),
      { usages: { DEPOTANK1: 'on_road' } },
      { columns: depotColumns, fileValues },
    );
    expect(preview.periodOverlaps).toEqual([{ subsidiaryId: S, fuel: 'diesel', usage: 'on_road', year: 2025, uploaded: 'annual', foundIn: 'records' }]);
    expect(send).toMatchObject({ state: 'sent', rowsStaged: 1, formation: { formed: 1, refused: [] } });
    const live = await owner.activityRecord.findMany({ where: { subsidiaryId: S, category: MC, reportingYear: 2025 }, orderBy: { activityValue: 'asc' } });
    expect(live.map((r) => [r.reportingPeriod, r.periodValue, Number(r.activityValue)])).toEqual([
      ['monthly', 'January', 100], ['monthly', 'February', 200], ['annual', 'Annual', 1200],
    ]);
  }, 120_000);

  it('a central reporter’s file naming a company outside its grant: those rows skipped outside_access, the granted company’s package formed', async () => {
    const reporter = await addMember(owner, tenant, UserRole.standard_user);
    await owner.userSubsidiaryAccess.create({
      data: { userId: reporter.id, subsidiaryId: S, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC] },
    });
    const upload = await draft(reporter, await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00'),
      row(ENERJI, '35 KL 300', 'MOTORİN', at(2025, 3, 4, 8, 0), '70,00'),
      row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 3, 5, 8, 0), '30,00'),
    ]));
    const values = ok(await http.call(reporter.id, 'POST', `/bulk-uploads/${upload.id}/values`, { columns: COLUMNS }));
    expect((values.entities as any[]).map((e) => e.subsidiaryId)).not.toContain(T);
    expect((values.entityValues as any[]).find((v) => v.name === ENERJI)).toMatchObject({ mark: 'outside_access', target: null });
    const preview = ok(await http.call(reporter.id, 'POST', `/bulk-uploads/${upload.id}/preview`, { columns: COLUMNS }));
    expect(preview).toMatchObject({ rowsToSend: 2, byReason: { outside_access: { rows: 1, quantity: '70.00' } } });
    const send = ok(await http.call(reporter.id, 'POST', `/bulk-uploads/${upload.id}/send`, { columns: COLUMNS, previewToken: preview.previewToken }));
    expect(send).toMatchObject({ rowsStaged: 2, formation: { formed: 1, refused: [] } });
    expect((await bulkRows(upload.id)).map((r) => [r.state, r.skipReason, r.subsidiaryId])).toEqual([
      ['packaged', null, S], ['skipped', 'outside_access', null], ['packaged', null, S],
    ]);
    const records = await owner.activityRecord.findMany({ where: { fuelBatch: { importBatchId: upload.id } } });
    expect(records.map((r) => [r.subsidiaryId, Number(r.activityValue), r.entryParty, r.createdBy])).toEqual([[S, 130, 'central_reporter', reporter.id]]);
    expect(await owner.activityRecord.count({ where: { subsidiaryId: T } })).toBe(0);
  }, 120_000);
});

describe("the upload's membership (security review 11.3, F2)", () => {
  it('updates upload mapping targets as a company enters and leaves the selected reviewer branch', async () => {
    const reviewer = await addMember(owner, tenant, UserRole.super_admin, { grants: [T] });
    const sibling = await owner.subsidiary.create({ data: {
      organisationId: tenant.organisationId, parentId: S, legalName: 'Sibling operator', geographyCode: 'TR',
    } });
    const moving = await owner.subsidiary.create({ data: {
      organisationId: tenant.organisationId, parentId: sibling.id, nodeType: 'child_company',
      legalName: 'Moving station operator', geographyCode: 'TR',
    } });
    const bytes = await cardWorkbook([
      row(ENERJI, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00'),
      row(moving.legalName, '34 ABC 102', 'MOTORİN', at(2025, 3, 5, 8, 0), '30,00'),
    ]);
    const upload = ok(await http.upload(reviewer.id, '/bulk-uploads', { bytes, name: 'kart.xlsx', type: XLSX }, { category: MC }, T), 201);
    const values = async () => ok(await http.call(reviewer.id, 'POST', `/bulk-uploads/${upload.id}/values`, { columns: COLUMNS }, T));
    const outside = { name: moving.legalName, mark: 'outside_access', target: null };
    expect((await values()).entityValues).toContainEqual(expect.objectContaining(outside));
    await owner.subsidiary.update({ where: { id: moving.id }, data: { parentId: T } });
    expect((await values()).entities).toContainEqual(expect.objectContaining({ subsidiaryId: moving.id }));
    await owner.subsidiary.update({ where: { id: moving.id }, data: { parentId: sibling.id } });
    const after = await values();
    expect(after.entities).not.toContainEqual(expect.objectContaining({ subsidiaryId: moving.id }));
    expect(after.entityValues).toContainEqual(expect.objectContaining(outside));
  });

  it('a person with two memberships works on an upload only under the one it was made under; the other lists it not and is refused 409', async () => {
    // A standard user of T (Mobile Combustion ticked) who is also S's central reporter.
    const person = await addMember(owner, tenant, UserRole.standard_user, { grants: [T], categories: [MC] });
    await owner.userSubsidiaryAccess.create({
      data: { userId: person.id, subsidiaryId: S, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC] },
    });
    const REPORTER_KEY = 'central_reporter';
    const bytes = await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00'),
      row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 3, 5, 8, 0), '30,00'),
    ]);
    const upload = ok(await http.upload(person.id, '/bulk-uploads', { bytes, name: 'kart.xlsx', type: XLSX }, { category: MC }, REPORTER_KEY), 201);
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: upload.id }, select: { membershipKey: true } })).toEqual({ membershipKey: REPORTER_KEY });
    // PR2 (item 29): listed once its values (under its own membership) make it a draft.
    ok(await http.call(person.id, 'POST', `/bulk-uploads/${upload.id}/values`, { columns: COLUMNS }, REPORTER_KEY));
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: upload.id }, select: { state: true } })).toEqual({ state: 'draft' });

    // Under its company role in T: not listed, and every step that works on it refused.
    const listed = async (membership: string) =>
      (ok(await http.call(person.id, 'GET', `/bulk-uploads?${MC_QUERY}`, undefined, membership)) as { items: { id: string }[] }).items.map((u) => u.id);
    expect(await listed(T)).toEqual([]);
    expect(await listed(REPORTER_KEY)).toEqual([upload.id]);
    for (const [method, path, body] of [
      ['POST', `/bulk-uploads/${upload.id}/values`, { columns: COLUMNS }],
      ['POST', `/bulk-uploads/${upload.id}/preview`, { columns: COLUMNS }],
      ['POST', `/bulk-uploads/${upload.id}/send`, { columns: COLUMNS }],
    ] as const) {
      const refused = await http.call(person.id, method, path, body, T);
      expect([path, refused.status, refused.json?.code]).toEqual([path, 409, 'bulk_upload_other_membership']);
    }
    expect(await owner.bulkRow.count({ where: { importBatchId: upload.id } })).toBe(0);

    // Sent under the reporter's membership; S's period locked, so its package waits staged.
    await owner.periodLock.create({
      data: { subsidiaryId: S, reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'March', lockedBy: tenant.users.masterkey.id },
    });
    const reviewed = ok(await http.call(person.id, 'POST', `/bulk-uploads/${upload.id}/preview`, { columns: COLUMNS }, REPORTER_KEY));
    const send = ok(await http.call(person.id, 'POST', `/bulk-uploads/${upload.id}/send`, { columns: COLUMNS, previewToken: reviewed.previewToken }, REPORTER_KEY));
    expect(send).toMatchObject({ rowsStaged: 2, formation: { formed: 0 } });
    for (const [path, body] of [
      [`/bulk-uploads/${upload.id}/packages`, undefined],
      [`/bulk-uploads/${upload.id}/release`, { subsidiaryId: S }],
    ] as const) {
      const refused = await http.call(person.id, 'POST', path, body, T);
      expect([path, refused.status, refused.json?.code]).toEqual([path, 409, 'bulk_upload_other_membership']);
    }
    // Nothing was skipped as outside the other membership's access: the rows wait for their own.
    expect((await bulkRows(upload.id)).map((r) => [r.state, r.skipReason])).toEqual([['staged', null], ['staged', null]]);
    const released = ok(await http.call(person.id, 'POST', `/bulk-uploads/${upload.id}/release`, { subsidiaryId: S }, REPORTER_KEY));
    expect(released).toMatchObject({ released: { rows: 2 } });
  }, 120_000);
});

/**
 * LP4-10, change 01: a draft belongs to the authority root — the company of the
 * uploader's stored assignment — and is worked on under any selected company
 * that covers it. Tree: S (outside) > T (assigned) > { B > D, C }.
 */
describe('a draft under a company below the assigned one (bulk-upload)', () => {
  let reviewer: RequestUser;
  const companies: Record<'B' | 'C' | 'D', { id: string; name: string }> = {} as never;
  beforeEach(async () => {
    reviewer = await addMember(owner, tenant, UserRole.super_admin, { grants: [T] });
    const add = async (key: 'B' | 'C' | 'D', parentId: string, name: string) => {
      const { id } = await owner.subsidiary.create({ data: {
        organisationId: tenant.organisationId, parentId, nodeType: 'child_company', legalName: name, tradingName: name, geographyCode: 'TR',
      }, select: { id: true } });
      companies[key] = { id, name };
    };
    await add('B', T, 'Example Haulage');
    await add('C', T, 'Example Quarry');
    await add('D', companies.B.id, 'Example Haulage North');
    await declareEntryCategories(owner, { ...tenant, subsidiaryId: companies.B.id, otherSubsidiaryId: companies.C.id }, [2025], ['Mobile Combustion']);
    await declareEntryCategories(owner, { ...tenant, subsidiaryId: companies.D.id, otherSubsidiaryId: companies.D.id }, [2025], ['Mobile Combustion']);
  });

  const line = (company: string, plate: string, day: number) => row(company, plate, 'MOTORİN', at(2025, 3, day, 8, 0), '100,00');
  const call = (membership: string, method: string, path: string, body?: unknown) => http.call(reviewer.id, method, `/bulk-uploads/${path}`, body, membership);
  const upload = async (membership: string, rows: CardRow[]): Promise<string> =>
    ok(await http.upload(reviewer.id, '/bulk-uploads', { bytes: await cardWorkbook(rows), name: 'kart.xlsx', type: XLSX }, { category: MC }, membership), 201).id;
  const OUTSIDE = [409, 'bulk_upload_outside_selected_company'];
  const told = (answer: Answer) => [answer.status, answer.json?.code];
  /** Lock March of each company, so a send leaves its rows staged. */
  const lockMarch = (...ids: string[]) => owner.periodLock.createMany({ data: ids.map((subsidiaryId) =>
    ({ subsidiaryId, reportingYear: 2025, reportingPeriod: 'monthly', periodValue: 'March', lockedBy: tenant.users.masterkey.id })) });
  const states = async (id: string) => (await bulkRows(id)).map((r) => [r.subsidiaryId, r.state, r.skipReason]);
  /** Everything a refused step must leave as it was. */
  const kept = async (id: string) => ({
    batch: await owner.importBatch.findUniqueOrThrow({ where: { id }, select: { state: true, status: true, membershipKey: true } }),
    rows: await states(id), packages: await owner.fuelBatch.count({ where: { importBatchId: id } }),
    audit: await owner.auditLog.count({ where: { organisationId: tenant.organisationId } }),
  });

  it('is stored under the root, resumed under every covering company, and refused under a narrower one until a covering one is selected', async () => {
    const { B, C } = companies;
    const id = await upload(B.id, [line(B.name, '34 ABC 101', 3), line(C.name, '34 ABC 102', 4), line(LOJISTIK, '34 ABC 103', 5)]);
    const values = ok(await call(T, 'POST', `${id}/values`, { columns: COLUMNS }));
    expect((await kept(id)).batch.membershipKey).toBe(T);
    expect(values.entityValues).toContainEqual(expect.objectContaining({ name: LOJISTIK, mark: 'outside_access' }));
    for (const selected of [B.id, C.id, T]) {
      expect(ok(await http.call(reviewer.id, 'GET', `/bulk-uploads?${MC_QUERY}`, undefined, selected)).items.map((u: any) => u.id)).toEqual([id]);
    }
    const preview = ok(await call(T, 'POST', `${id}/preview`, { columns: COLUMNS }));
    const send = { columns: COLUMNS, previewToken: preview.previewToken };

    const before = await kept(id);
    for (const [step, body] of [['values', { columns: COLUMNS }], ['preview', { columns: COLUMNS }], ['send', send]] as const) {
      expect([step, ...told(await call(B.id, 'POST', `${id}/${step}`, body))]).toEqual([step, ...OUTSIDE]);
    }
    expect(await kept(id)).toEqual(before);

    // March locked for C alone: B's package forms, C's rows wait staged; S, outside the root too, is skipped for good.
    await lockMarch(C.id);
    expect(ok(await call(T, 'POST', `${id}/send`, send)).formation.formed).toBe(1);
    expect(await states(id)).toEqual([[B.id, 'packaged', null], [C.id, 'staged', null], [null, 'skipped', 'outside_access']]);

    const staged = await kept(id);
    expect(told(await call(B.id, 'POST', `${id}/packages`))).toEqual(OUTSIDE);
    expect(told(await call(B.id, 'POST', `${id}/release`, { subsidiaryId: C.id }))).toEqual(OUTSIDE);
    expect(await kept(id)).toEqual(staged);

    await owner.periodLock.deleteMany({ where: { subsidiaryId: C.id } });
    expect(ok(await call(T, 'POST', `${id}/packages`)).formed).toBe(1);
    expect(await states(id)).toEqual([[B.id, 'packaged', null], [C.id, 'packaged', null], [null, 'skipped', 'outside_access']]);

    // Both packages wait for evidence: each selection is shown its own companies' only, the upload unfinished under both.
    for (const [selected, shown] of [[T, [B.id, C.id]], [B.id, [B.id]], [C.id, [C.id]]] as const) {
      const [listed] = ok(await http.call(reviewer.id, 'GET', `/bulk-uploads?${MC_QUERY}`, undefined, selected)).items;
      const resumed = ok(await call(selected, 'POST', `${id}/packages`));
      for (const answer of [listed, resumed]) expect(answer.packages.map((p: any) => p.subsidiaryId).sort()).toEqual([...shown].sort());
      expect([listed.status, resumed.unfinished]).toEqual(['unfinished', true]);
    }
    // B's own package submitted: the upload still waits for C's, and says so under B too.
    const mine = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: id, subsidiaryId: B.id } });
    ok(await http.upload(reviewer.id, '/evidence', PDF, { fuelBatchIds: JSON.stringify([mine.id]) }, B.id), 201);
    ok(await http.call(reviewer.id, 'POST', `/fuel-batches/${mine.id}/submit`, { varianceReason: 'Verified against the invoice' }, B.id));
    const after = ok(await call(B.id, 'POST', `${id}/packages`));
    expect([after.packages.map((p: any) => p.status), after.unfinished]).toEqual([['submitted'], true]);
    // This read is how the web learns whether the whole upload is finished (Codex round 5, F40): C is in it nowhere, and it forms nothing.
    expect(JSON.stringify(after)).not.toContain(C.id);
    expect([after.formed, after.stagedRows, after.refused]).toEqual([0, 0, []]);
    const theirs = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: id, subsidiaryId: C.id } });
    ok(await http.upload(reviewer.id, '/evidence', PDF, { fuelBatchIds: JSON.stringify([theirs.id]) }, C.id), 201);
    ok(await http.call(reviewer.id, 'POST', `/fuel-batches/${theirs.id}/submit`, { varianceReason: 'Verified against the invoice' }, C.id));
    for (const selected of [B.id, C.id, T]) {
      expect([selected, ok(await call(selected, 'POST', `${id}/packages`)).unfinished]).toEqual([selected, false]);
    }
    expect(await owner.fuelBatch.count({ where: { importBatchId: id } })).toBe(2);
  }, 120_000);

  it.each(['the assignment is withdrawn', 'the selected company moves out of the root'] as const)('%s between the preview and the send: nothing is sent, and the upload stays a draft', async (change) => {
    const { B, D } = companies;
    const id = await upload(B.id, [line(D.name, '34 ABC 102', 4)]);
    ok(await call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }));
    const preview = ok(await call(B.id, 'POST', `${id}/preview`, { columns: COLUMNS }));
    const before = await kept(id);
    if (change === 'the assignment is withdrawn') await owner.userSubsidiaryAccess.deleteMany({ where: { userId: reviewer.id, subsidiaryId: T } });
    else {
      const elsewhere = await owner.subsidiary.create({ data: { organisationId: tenant.organisationId, parentId: S, legalName: 'Example Sibling', geographyCode: 'TR' }, select: { id: true } });
      await owner.subsidiary.update({ where: { id: B.id }, data: { parentId: elsewhere.id } });
    }
    const sent = await call(B.id, 'POST', `${id}/send`, { columns: COLUMNS, previewToken: preview.previewToken });
    expect([403, 404], sent.text).toContain(sent.status);
    expect(await kept(id)).toEqual(before);
  }, 120_000);

  it('a file of the selected branch is previewed and sent under it, a company outside the root being skipped as before', async () => {
    const { B, D } = companies;
    const id = await upload(B.id, [line(B.name, '34 ABC 101', 3), line(D.name, '34 ABC 102', 4), line(LOJISTIK, '34 ABC 103', 5)]);
    ok(await call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }));
    const preview = ok(await call(B.id, 'POST', `${id}/preview`, { columns: COLUMNS }));
    const sent = ok(await call(B.id, 'POST', `${id}/send`, { columns: COLUMNS, previewToken: preview.previewToken }));
    expect(sent.formation.formed).toBe(2);
    expect(await states(id)).toEqual([[B.id, 'packaged', null], [D.id, 'packaged', null], [null, 'skipped', 'outside_access']]);

    // The packages are B's branch's: opened under B and T, not under the sibling.
    const pkg = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: id, subsidiaryId: D.id } });
    for (const [selected, status] of [[B.id, 200], [T, 200], [companies.C.id, 404]] as const) {
      expect([selected, (await http.call(reviewer.id, 'GET', `/fuel-batches/${pkg.id}`, undefined, selected)).status]).toEqual([selected, status]);
    }
  }, 120_000);

  /** Runs `meanwhile` while `request` waits on what `hold` locked in a session of its own. */
  async function duringWait(hold: (tx: Pick<PrismaService, '$queryRaw'>) => Promise<unknown>, request: () => Promise<Answer>, meanwhile: () => Promise<unknown>): Promise<Answer> {
    const holder = connectOwner(1);
    let pending: Promise<Answer> | undefined;
    try {
      const pid = await backendPid(holder);
      await holder.$transaction(async (tx) => {
        await hold(tx);
        pending = request();
        await vi.waitFor(async () => {
          const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          expect(waiting).toBeGreaterThan(0);
        }, { timeout: 10_000, interval: 20 });
        await meanwhile();
      }, { timeout: 20_000 });
      return await pending!;
    } finally {
      await holder.$disconnect();
      await pending?.catch(() => undefined);
    }
  }
  const holdUpload = (id: string) => (tx: Pick<PrismaService, '$queryRaw'>) => tx.$queryRaw`SELECT 1 FROM import_batches WHERE id = ${id}::uuid FOR UPDATE`;
  const holdRows = (id: string) => (tx: Pick<PrismaService, '$queryRaw'>) => tx.$queryRaw`SELECT 1 FROM bulk_rows WHERE import_batch_id = ${id}::uuid FOR UPDATE`;
  const withdraw = () => owner.userSubsidiaryAccess.deleteMany({ where: { userId: reviewer.id, subsidiaryId: T } });
  const move = (id: string, parentId: string) => owner.subsidiary.update({ where: { id }, data: { parentId } });
  const elsewhere = async () => (await owner.subsidiary.create({ data: { organisationId: tenant.organisationId, parentId: S, legalName: 'Example Sibling', geographyCode: 'TR' }, select: { id: true } })).id;
  /** An upload sent under `membership`, its rows staged behind March's lock, the lock then removed. */
  const stagedUnder = async (membership: string, rows: CardRow[], locked: string[]) => {
    await lockMarch(...locked);
    const id = await upload(membership, rows);
    ok(await call(membership, 'POST', `${id}/values`, { columns: COLUMNS }));
    const preview = ok(await call(membership, 'POST', `${id}/preview`, { columns: COLUMNS }));
    ok(await call(membership, 'POST', `${id}/send`, { columns: COLUMNS, previewToken: preview.previewToken }));
    await owner.periodLock.deleteMany({ where: { subsidiaryId: { in: locked } } });
    return id;
  };

  it.each(['another company', 'out of scope'] as const)('a name saved as %s that is now the sibling\'s own is refused under the selected company, B\'s row beside it (Codex F1)', async (saved) => {
    const { B, C } = companies;
    await owner.bulkMapping.create({ data: {
      organisationId: tenant.organisationId, category: MC, kind: 'entity', foldedKey: foldCompanyName('Example Newcomer'), savedBy: tenant.users.masterkey.id,
      ...(saved === 'out of scope' ? { value: 'out_of_scope' } : { subsidiaryId: B.id }),
    } });
    const id = await upload(B.id, [line(B.name, '34 ABC 101', 3), line('Example Newcomer', '34 ABC 102', 4)]);
    ok(await call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }));
    const { previewToken } = ok(await call(B.id, 'POST', `${id}/preview`, { columns: COLUMNS }));
    await owner.subsidiary.update({ where: { id: C.id }, data: { tradingName: 'Example Newcomer' } });
    const before = await kept(id);
    for (const [step, body] of [['values', { columns: COLUMNS }], ['preview', { columns: COLUMNS }], ['send', { columns: COLUMNS, previewToken }]] as const) {
      expect([step, ...told(await call(B.id, 'POST', `${id}/${step}`, body))]).toEqual([step, ...OUTSIDE]);
    }
    expect(await kept(id)).toEqual(before);
    const atRoot = ok(await call(T, 'POST', `${id}/preview`, { columns: COLUMNS }));
    expect(atRoot.packages.map((p: any) => p.subsidiaryId).sort()).toEqual([B.id, C.id].sort());
  }, 120_000);

  it('an assignment withdrawn while a package is formed: refused, its rows still staged (Codex F2)', async () => {
    const { B, D } = companies;
    const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4)], [D.id]);
    const formed = await duringWait(holdRows(id), () => call(B.id, 'POST', `${id}/packages`), withdraw);
    expect(formed.status).toBe(403);
    expect(await states(id)).toEqual([[D.id, 'staged', null]]);
    expect(await owner.fuelBatch.count({ where: { importBatchId: id } })).toBe(0);
  }, 120_000);

  it('a company outside the root while a move is under way is not skipped; back below the root it waits for a covering selection (Codex F2)', async () => {
    const { B, C, D } = companies;
    const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4)], [D.id]);
    await move(D.id, await elsewhere());
    const mover = connectOwner(1);
    try {
      await mover.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.subsidiary_tree'), hashtext(${tenant.organisationId}))`;
        await tx.subsidiary.update({ where: { id: D.id }, data: { parentId: C.id } });
        const formed = await call(B.id, 'POST', `${id}/packages`);
        // The guard's own reads are not held; the skip is, whatever it read before.
        expect(formed.json?.code ?? formed.json?.refused?.[0]?.code, formed.text).toBe('access_changed');
      }, { timeout: 20_000 });
    } finally {
      await mover.$disconnect();
    }
    expect(await states(id)).toEqual([[D.id, 'staged', null]]);
    expect(told(await call(B.id, 'POST', `${id}/packages`))).toEqual(OUTSIDE);
    expect(ok(await call(T, 'POST', `${id}/packages`)).formed).toBe(1);
  }, 120_000);

  it.each([
    ['values', 'the assignment is withdrawn'], ['values', 'a company of the file moves to the sibling'],
    ['preview', 'the assignment is withdrawn'], ['preview', 'a company of the file moves to the sibling'],
  ] as const)('%s, waiting for the upload while %s, keeps the intake as it was (Codex F3)', async (step, change) => {
    const { B, C, D } = companies;
    const id = await upload(B.id, [line(D.name, '34 ABC 102', 4)]);
    const before = await kept(id);
    const answer = await duringWait(holdUpload(id), () => call(B.id, 'POST', `${id}/${step}`, { columns: COLUMNS }),
      () => (change === 'the assignment is withdrawn' ? withdraw() : move(D.id, C.id)));
    if (change === 'the assignment is withdrawn') expect(answer.status).toBe(403);
    else expect(told(answer)).toEqual(OUTSIDE);
    expect(await kept(id)).toEqual(before);
    expect(before.batch.state).toBe('intake');
  }, 120_000);

  it.each(['zero verdict', 'header change', 'discard'] as const)('%s of a draft, waiting while the assignment is withdrawn, changes nothing and keeps its file (Codex F3)', async (step) => {
    const { B, D } = companies;
    const id = await upload(B.id, [line(step === 'zero verdict' ? LOJISTIK : D.name, '34 ABC 102', 4)]);
    // A draft from before intakes existed, whose final count may be zero.
    await owner.importBatch.update({ where: { id }, data: { state: 'draft' } });
    const before = await kept(id);
    const { storagePath } = await owner.importBatch.findUniqueOrThrow({ where: { id }, select: { storagePath: true } });
    const run = {
      'zero verdict': () => call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }),
      'header change': () => call(B.id, 'PATCH', id, { headerRow: CARD_HEADER_ROW }),
      discard: () => call(B.id, 'DELETE', id),
    }[step];
    expect((await duringWait(holdUpload(id), run, withdraw)).status).toBe(403);
    expect(await kept(id)).toEqual(before);
    expect((await owner.importBatch.findUniqueOrThrow({ where: { id }, select: { storagePath: true } })).storagePath).toBe(storagePath);
  }, 120_000);

  it.each(['the root\'s key', 'no key, from before it was kept'] as const)('after the role at the root is lowered, an upload with %s names no package of a company below it (Codex F4)', async (key) => {
    const { B, C } = companies;
    const id = await upload(T, [line(B.name, '34 ABC 101', 3), line(C.name, '34 ABC 102', 4)]);
    ok(await call(T, 'POST', `${id}/values`, { columns: COLUMNS }));
    const preview = ok(await call(T, 'POST', `${id}/preview`, { columns: COLUMNS }));
    expect(ok(await call(T, 'POST', `${id}/send`, { columns: COLUMNS, previewToken: preview.previewToken })).formation.packages).toHaveLength(2);
    await owner.userSubsidiaryAccess.updateMany({ where: { userId: reviewer.id, subsidiaryId: T }, data: { role: 'standard_user', categories: [MC] } });
    if (key !== 'the root\'s key') await owner.importBatch.update({ where: { id }, data: { membershipKey: null } });
    const [listed] = ok(await http.call(reviewer.id, 'GET', `/bulk-uploads?${MC_QUERY}`, undefined, T)).items;
    const formed = ok(await call(T, 'POST', `${id}/packages`));
    // The upload is the person's own and unfinished; its packages are not theirs to read.
    expect([listed.id, listed.packages, listed.status]).toEqual([id, [], 'unfinished']);
    expect([formed.packages, formed.unfinished]).toEqual([[], true]);
  }, 120_000);

  it('a release under the company below, on another replica, waits for a send under the root and then sees its rows (Codex F9)', async () => {
    const { B, C } = companies;
    // Another replica: its own service and connection, outside this one's per-person permit.
    const replica = connect(2);
    const releasing = new BulkPackageFormationService(replica, new AuditService(replica), {} as ActivityRecordsService);
    const inB: RequestUser = { ...reviewer, accessibleSubsidiaryIds: [B.id, companies.D.id], membership: { kind: 'company', subsidiaryId: B.id, authorityRootId: T } };
    const holder = connectOwner(1);
    const id = await upload(T, [line(B.name, '34 ABC 101', 3), line(C.name, '34 ABC 102', 4)]);
    ok(await call(T, 'POST', `${id}/values`, { columns: COLUMNS }));
    const preview = ok(await call(T, 'POST', `${id}/preview`, { columns: COLUMNS }));
    await lockMarch(B.id, C.id);
    const blockedBy = async (pid: number) =>
      (await owner.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).map((r) => r.pid);
    let send: Promise<Answer> | undefined;
    let release: Promise<unknown> | undefined;
    try {
      const pid = await backendPid(holder);
      await holder.$transaction(async (tx) => {
        // The send stops here, past its checks, its rows not yet stored.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tonyai.approval.release_standing'), 0)`;
        send = call(T, 'POST', `${id}/send`, { columns: COLUMNS, previewToken: preview.previewToken });
        const sender = await vi.waitFor(async () => { const [first] = await blockedBy(pid); expect(first).toBeDefined(); return first!; }, { timeout: 10_000, interval: 20 });
        release = releasing.releaseStaged(inB, id, { subsidiaryId: C.id, locationId: null }).catch((error: unknown) => errorCodeOf(error));
        await vi.waitFor(async () => expect(await blockedBy(sender)).toHaveLength(1), { timeout: 10_000, interval: 20 });
      }, { timeout: 30_000 });
      expect(ok(await send!)).toMatchObject({ rowsStaged: 2 });
      expect(await release).toBe('bulk_upload_outside_selected_company');
      expect(await states(id)).toEqual([[B.id, 'staged', null], [C.id, 'staged', null]]);
    } finally {
      await holder.$disconnect();
      await Promise.allSettled([send, release]);
      await replica.$disconnect();
    }
  }, 120_000);

  it('a retired sibling\'s staged rows are refused under the narrower company, and released under the root (Codex F10)', async () => {
    const { B, C } = companies;
    const id = await stagedUnder(T, [line(B.name, '34 ABC 101', 3), line(C.name, '34 ABC 102', 4)], [B.id, C.id]);
    ok(await http.call(tenant.users.masterkey.id, 'POST', '/company-tree/retire', { target: { kind: 'company', id: C.id } }));
    const before = await kept(id);
    expect(told(await call(B.id, 'POST', `${id}/packages`))).toEqual(OUTSIDE);
    for (const subsidiaryId of [B.id, C.id]) expect(told(await call(B.id, 'POST', `${id}/release`, { subsidiaryId }))).toEqual(OUTSIDE);
    expect(await kept(id)).toEqual(before);
    expect(ok(await call(T, 'POST', `${id}/release`, { subsidiaryId: C.id })).released.rows).toBe(1);
    expect(ok(await call(B.id, 'POST', `${id}/packages`)).formed).toBe(1);
    expect(await states(id)).toEqual([[B.id, 'packaged', null], [C.id, 'skipped', 'skipped_by_user']]);
  }, 120_000);

  it('a package routed to the assigned company is reviewed and approved from the company below it, not from the sibling', async () => {
    const { B, C } = companies;
    vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'true');
    try {
      const author = await addMember(owner, tenant, UserRole.standard_user, { grants: [B.id], categories: [MC] });
      const sent = await sendFile(author, await cardWorkbook([line(B.name, '34 ABC 101', 3)]));
      const { id } = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: sent.id } });
      ok(await http.upload(author.id, '/evidence', PDF, { fuelBatchIds: JSON.stringify([id]) }), 201);
      const submitted = ok(await http.call(author.id, 'POST', `/fuel-batches/${id}/submit`, { varianceReason: 'Verified against the invoice' }));
      expect(await owner.reviewAssignment.findFirstOrThrow({ where: { fuelBatchId: id, subject: 'package' }, select: { receivingSubsidiaryId: true } })).toEqual({ receivingSubsidiaryId: T });
      const waiting = async (selected: string) =>
        ok(await http.call(reviewer.id, 'GET', '/fuel-batches?awaitingMyDecision=true', undefined, selected)).map((b: any) => b.id);
      expect([await waiting(T), await waiting(B.id), await waiting(C.id)]).toEqual([[id], [id], []]);
      const decide = (selected: string, step: string) =>
        http.call(reviewer.id, 'POST', `/fuel-batches/${id}/${step}`, { seenSubmittedAt: submitted.submittedAt }, selected);
      expect((await decide(C.id, 'approve')).status).toBe(404);
      expect(ok(await decide(B.id, 'review')).status).toBe('under_review');
      expect(ok(await decide(B.id, 'approve')).status).toBe('approved');
      expect([await waiting(T), await waiting(B.id)]).toEqual([[], []]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  /** A second company below B, so that a file may hold two packages of one selection. */
  const addE = async (name = 'Example Haulage South') => {
    const { id } = await owner.subsidiary.create({ data: {
      organisationId: tenant.organisationId, parentId: companies.B.id, nodeType: 'child_company', legalName: name, tradingName: name, geographyCode: 'TR',
    }, select: { id: true } });
    await declareEntryCategories(owner, { ...tenant, subsidiaryId: id, otherSubsidiaryId: id }, [2025], ['Mobile Combustion']);
    return { id, name };
  };
  const holdRowsOf = (id: string, subsidiaryId: string) => (tx: Pick<PrismaService, '$queryRaw'>) =>
    tx.$queryRaw`SELECT 1 FROM bulk_rows WHERE import_batch_id = ${id}::uuid AND subsidiary_id = ${subsidiaryId}::uuid FOR UPDATE`;

  it.each(['after', 'before'] as const)('two packages, the company formed %s the other moving to the sibling before anything is written: 409, and nothing of the file is formed (Codex F14)', async (moved) => {
    const { B, C, D } = companies;
    const E = await addE();
    const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4), line(E.name, '34 ABC 103', 5)], [D.id, E.id]);
    // The step takes the companies in id order: it waits at the first.
    const [first, second] = [D.id, E.id].sort();
    const mover = moved === 'after' ? second! : first!;
    const before = await kept(id);
    const answer = await duringWait(holdRowsOf(id, first!), () => call(B.id, 'POST', `${id}/packages`), () => move(mover, C.id));
    expect(told(answer), answer.text).toEqual(OUTSIDE);
    expect(await kept(id)).toEqual(before);
    expect(await owner.activityRecord.count({ where: { subsidiaryId: { in: [D.id, E.id] } } })).toBe(0);
    expect(ok(await call(T, 'POST', `${id}/packages`)).formed).toBe(2);
  }, 120_000);

  it('a company that left the root is not skipped by a step in which another moves to the sibling (Codex F14)', async () => {
    const { B, C, D } = companies;
    const E = await addE();
    const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4), line(E.name, '34 ABC 103', 5)], [D.id, E.id]);
    const [first, second] = [D.id, E.id].sort();
    await move(first!, await elsewhere());
    const before = await kept(id);
    // The skip waits at the person's row, past the step's first reading.
    const answer = await duringWait((tx) => tx.$queryRaw`SELECT 1 FROM profiles WHERE id = ${reviewer.id}::uuid FOR UPDATE`,
      () => call(B.id, 'POST', `${id}/packages`), () => move(second!, C.id));
    expect(told(answer), answer.text).toEqual(OUTSIDE);
    expect(await kept(id)).toEqual(before);
  }, 120_000);

  it('a company that moves to the sibling once a package is formed: that package stands, the rest is reported and waits', async () => {
    const { B, C, D } = companies;
    const E = await addE();
    const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4), line(E.name, '34 ABC 103', 5)], [D.id, E.id]);
    const [first, second] = [D.id, E.id].sort();
    const formed = ok(await duringWait(holdRowsOf(id, second!), () => call(B.id, 'POST', `${id}/packages`), () => move(second!, C.id)));
    expect([formed.formed, formed.packages.map((p: any) => p.subsidiaryId), formed.stagedRows]).toEqual([1, [first], 1]);
    expect(formed.refused).toEqual([expect.objectContaining({ subsidiaryId: second, code: 'bulk_upload_outside_selected_company' })]);
    expect(told(await call(B.id, 'POST', `${id}/packages`))).toEqual(OUTSIDE);
    expect(ok(await call(T, 'POST', `${id}/packages`)).formed).toBe(1);
  }, 120_000);

  it.each([['values', 'intake'], ['values', 'draft'], ['preview', 'intake'], ['preview', 'draft']] as const)('%s of an %s, waiting while one of two companies leaves the root, answers the file as it is judged now (Codex F15)', async (step, state) => {
    const { B, D } = companies;
    const id = await upload(B.id, [line(B.name, '34 ABC 101', 3), line(D.name, '34 ABC 102', 4)]);
    if (state === 'draft') ok(await call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }));
    const outside = await elsewhere();
    const answer = ok(await duringWait(holdUpload(id), () => call(B.id, 'POST', `${id}/${step}`, { columns: COLUMNS }), () => move(D.id, outside)));
    const now = ok(await call(B.id, 'POST', `${id}/${step}`, { columns: COLUMNS }));
    expect(answer).toEqual(now);
    if (step === 'values') {
      expect(answer.eligibility).toMatchObject({ rows: 1 });
      expect(answer.entities.map((e: any) => e.subsidiaryId)).not.toContain(D.id);
      expect(answer.pricing.companies.map((c: any) => c.subsidiaryId)).toEqual([B.id]);
    } else expect([answer.rowsToSend, answer.packages.map((p: any) => p.subsidiaryId)]).toEqual([1, [B.id]]);
    expect((await kept(id)).batch.state).toBe('draft');
  }, 120_000);

  it.each(['values', 'preview'] as const)('%s of a draft, waiting while a company of the file moves to the sibling, is refused as an intake\'s is (Codex F15)', async (step) => {
    const { B, C, D } = companies;
    const id = await upload(B.id, [line(B.name, '34 ABC 101', 3), line(D.name, '34 ABC 102', 4)]);
    ok(await call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }));
    const before = await kept(id);
    expect(before.batch.state).toBe('draft');
    expect(told(await duringWait(holdUpload(id), () => call(B.id, 'POST', `${id}/${step}`, { columns: COLUMNS }), () => move(D.id, C.id)))).toEqual(OUTSIDE);
    expect(await kept(id)).toEqual(before);
  }, 120_000);

  it.each([['values', 'discarded'], ['values', 'sent'], ['preview', 'discarded'], ['preview', 'sent']] as const)('%s of a draft that is %s while the step waits is refused, not answered from the file read before (review of F15)', async (step, state) => {
    const id = await upload(companies.B.id, [line(companies.B.name, '34 ABC 101', 3)]);
    ok(await call(companies.B.id, 'POST', `${id}/values`, { columns: COLUMNS }));
    const meanwhile = (tx: Pick<PrismaService, '$queryRaw'>) => tx.$queryRaw`
      UPDATE import_batches SET state = ${state}, storage_path = CASE WHEN ${state} = 'sent' THEN storage_path END WHERE id = ${id}::uuid RETURNING id`;
    const answer = await duringWait(meanwhile, () => call(companies.B.id, 'POST', `${id}/${step}`, { columns: COLUMNS }), async () => undefined);
    expect(told(answer)).toEqual([409, 'bulk_upload_not_draft']);
    expect((await kept(id)).batch.state).toBe(state);
  }, 120_000);

  it.each(['the company moves to the sibling and is packaged under the root', 'the assignment is withdrawn', 'the role is lowered'] as const)('formation answers the packages the caller may read when it answers: %s meanwhile (Codex F16)', async (change) => {
    const { B, C, D } = companies;
    const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4)], [D.id]);
    // Another replica, stopped between its last entity (refused) and its answer.
    const replica = connect(2);
    let stopped = false;
    const pausing = new Proxy(replica, { get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key !== '$transaction' || stopped) return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        try {
          return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        } finally {
          if (!stopped) {
            stopped = true;
            if (change === 'the assignment is withdrawn') await withdraw();
            else {
              if (change !== 'the role is lowered') await move(D.id, C.id);
              expect(ok(await call(T, 'POST', `${id}/packages`)).formed).toBe(1);
              if (change === 'the role is lowered') await owner.userSubsidiaryAccess.updateMany({ where: { userId: reviewer.id, subsidiaryId: T }, data: { role: 'standard_user', categories: [MC] } });
            }
          }
        }
      };
    } });
    const refusing = { previewCreate: async () => { throw new Error('not now'); } } as unknown as ActivityRecordsService;
    const inB: RequestUser = { ...reviewer, accessibleSubsidiaryIds: [B.id, D.id], membership: { kind: 'company', subsidiaryId: B.id, authorityRootId: T } };
    try {
      const answer = await new BulkPackageFormationService(pausing, new AuditService(replica), refusing).formPackages(inB, id)
        .then((result) => result.packages.map((p) => p.subsidiaryId), (error: { getStatus?: () => number }) => error.getStatus?.());
      expect(stopped).toBe(true);
      expect(answer).toEqual(change === 'the company moves to the sibling and is packaged under the root' ? [] : 403);
    } finally {
      await replica.$disconnect();
    }
  }, 120_000);

  it.each(['a name\'s answer', 'the file\'s company', 'a location as a name\'s answer', 'a location as the file\'s company'] as const)('a retired sibling given as %s is the root\'s to skip, not the narrower company\'s; one outside the root is skipped as before (Codex F21)', async (given) => {
    const { B, C } = companies;
    const yard = await owner.location.create({ data: { subsidiaryId: C.id, name: 'Example Yard', geographyCode: 'TR' }, select: { id: true } });
    const forFile = given.endsWith('the file\'s company');
    const { entity: _entity, ...withoutEntity } = COLUMNS;
    const target = given.startsWith('a location') ? yard.id : C.id;
    const body = (entityKey: string) => (forFile
      ? { columns: withoutEntity, fileValues: { entity: { entityKey } } }
      : { columns: COLUMNS, answers: { entities: [{ key: foldCompanyName('Example Unknown'), answer: 'entity', entityKey }] } });
    const id = await upload(T, [line(B.name, '34 ABC 101', 3), line('Example Unknown', '34 ABC 102', 4)]);
    ok(await call(T, 'POST', `${id}/values`, body(target)));
    const { previewToken } = ok(await call(T, 'POST', `${id}/preview`, body(target)));
    ok(await http.call(tenant.users.masterkey.id, 'POST', '/company-tree/retire', { target: { kind: 'company', id: C.id } }));
    const before = await kept(id);
    for (const [step, extra] of [['values', {}], ['preview', {}], ['send', { previewToken }]] as const) {
      expect([step, ...told(await call(B.id, 'POST', `${id}/${step}`, { ...body(target), ...extra }))]).toEqual([step, ...OUTSIDE]);
    }
    expect(await kept(id)).toEqual(before);
    // An id outside the root says nothing of itself: a company of the
    // organisation, another's and none at all are answered alike.
    const foreign = await createTenant();
    others.push(foreign);
    const answers: unknown[] = [];
    for (const key of [S, depot, foreign.subsidiaryId, randomUUID()]) {
      const answer = await call(B.id, 'POST', `${id}/preview`, body(key));
      answers.push(answer.status === 200 || answer.status === 201 ? answer.json.byReason : told(answer));
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]).not.toEqual(OUTSIDE);
  }, 120_000);

  it.each([
    ['release', 'after'], ['release', 'before'], ['skip', 'after'],
  ] as const)('a %s that comes %s a formation of the same rows, stored in another order than their ids, waits and never deadlocks', async (step, order) => {
    const { B, D } = companies;
    const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4)], [D.id]);
    const [low, high] = [randomUUID(), randomUUID()].sort();
    // The higher id is stored first.
    for (const [rowId, number] of [[high, 1001], [low, 1002]] as const) {
      await owner.$executeRaw`
        INSERT INTO bulk_rows (id, organisation_id, import_batch_id, category, uploaded_by, row_number, subsidiary_id, location_id, state, period_kind, year, month, quantity, fields, dedupe_digest, created_at, updated_at)
        SELECT ${rowId}::uuid, organisation_id, import_batch_id, category, uploaded_by, ${number}::int, subsidiary_id, location_id, state, period_kind, year, month, quantity, fields,
               encode(sha256(${rowId}::bytea), 'hex'), created_at, updated_at FROM bulk_rows WHERE import_batch_id = ${id}::uuid AND row_number < 1000`;
    }
    await owner.bulkRow.deleteMany({ where: { importBatchId: id, rowNumber: { lt: 1000 } } });
    const inB: RequestUser = { ...reviewer, accessibleSubsidiaryIds: [B.id, D.id], membership: { kind: 'company', subsidiaryId: B.id, authorityRootId: T } };
    const replicas = [connect(2), connect(2)] as const;
    const priced = vi.fn(async () => { throw new Error('not now'); });
    const refusing = { previewCreate: priced } as unknown as ActivityRecordsService;
    const [forming, other] = replicas.map((client) => new BulkPackageFormationService(client, new AuditService(client), refusing));
    const holder = connectOwner(1);
    const waiting = async (count: number) => vi.waitFor(async () => {
      const [{ n }] = await owner.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND query ILIKE '%bulk_rows%'`;
      expect(n).toBe(count);
    }, { timeout: 10_000, interval: 20 });
    const message = (error: Error) => error.message;
    // Its rows locked, the formation stops at its price: they stay staged.
    const steps = {
      form: () => forming!.formPackages(inB, id).then((r) => r.refused.map((x) => x.code), message),
      other: () => (step === 'release' ? other!.releaseStaged(inB, id, { subsidiaryId: D.id, locationId: null }).then((r) => r.released.rows)
        : other!.formPackages(inB, id).then((r) => r.outsideAccess.rows)).catch(message),
    };
    const running: Promise<unknown>[] = [];
    try {
      await holder.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM bulk_rows WHERE id = ${low}::uuid FOR UPDATE`;
        const [first, second] = order === 'after' ? [steps.form, steps.other] : [steps.other, steps.form];
        running.push(first());
        await waiting(1);
        if (step === 'skip') await move(D.id, await elsewhere());
        running.push(second());
        await waiting(2);
      }, { timeout: 30_000 });
      const answers = await Promise.all(running);
      // Neither is a deadlock's victim: a formation that comes first has all its
      // rows when it stops at the price, and one that comes second finds no
      // staged row left.
      const [formed, others] = order === 'after' ? answers : answers.reverse();
      expect([formed, priced.mock.calls.length]).toEqual(order === 'after' ? [['unexpected'], 1] : [[], 0]);
      expect(others).toBe(2);
      expect(await states(id)).toEqual(Array(2).fill([D.id, 'skipped', step === 'release' ? 'skipped_by_user' : 'outside_access']));
    } finally {
      await Promise.allSettled(running);
      await Promise.all([holder, ...replicas].map((client) => client.$disconnect()));
    }
  }, 120_000);

  it('the formation\'s answer is of one moment: a company that moves to the sibling and is packaged under the root between any two of its reads is not named (Codex round 3, F31)', async () => {
    const { B, C } = companies;
    const replica = connect(2);
    const refusing = { previewCreate: async () => { throw new Error('not now'); } } as unknown as ActivityRecordsService;
    /** A company of its own for each pause: one that holds a record moves no more. */
    const answer = async (after: number) => {
      const name = `Example Haulage ${100 + after}`;
      const { id: company } = await owner.subsidiary.create({ data: {
        organisationId: tenant.organisationId, parentId: B.id, nodeType: 'child_company', legalName: name, tradingName: name, geographyCode: 'TR',
      }, select: { id: true } });
      await declareEntryCategories(owner, { ...tenant, subsidiaryId: company, otherSubsidiaryId: company }, [2025], ['Mobile Combustion']);
      const id = await stagedUnder(B.id, [row(name, `34 ABC ${200 + after}`, 'MOTORİN', at(2025, 3, 4, 8, 0), '100,00', `S-${900_000 + after}`)], [company]);
      let changed = false;
      let transactions = 0;
      let reads = 0;
      // The step's transactions are its one package's and then its answer's.
      const client = new Proxy(replica, { get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== '$transaction') return typeof value === 'function' ? value.bind(target) : value;
        return async (...args: Parameters<PrismaService['$transaction']>) => {
          transactions += 1;
          if (transactions !== 2) return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          const paused = pausing(target, after, async () => {
            await move(company, C.id);
            expect(ok(await call(T, 'POST', `${id}/packages`)).formed).toBe(1);
            changed = true;
          });
          const out = await (paused.client.$transaction as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
          reads = paused.reads();
          return out;
        };
      } });
      const inB: RequestUser = { ...reviewer, accessibleSubsidiaryIds: [B.id, company], membership: { kind: 'company', subsidiaryId: B.id, authorityRootId: T } };
      const result = await new BulkPackageFormationService(client, new AuditService(replica), refusing).formPackages(inB, id);
      return { named: result.packages.map((p) => p.subsidiaryId), changed, reads, transactions };
    };
    try {
      const { reads, transactions } = await answer(-1);
      expect([transactions, reads >= 3]).toEqual([2, true]);
      for (let after = 0; after < reads; after += 1) {
        expect(await answer(after), `paused after read ${after}`).toMatchObject({ named: [], changed: true });
      }
    } finally {
      await replica.$disconnect();
    }
  }, 180_000);

  describe('a company moves to the sibling once something of the file is written (D-20261230-08; Codex round 3, F24)', () => {
    it.each([
      ['formed', 'the deadline passes'], ['formed', 'it comes back'], ['skipped', 'the deadline passes'], ['skipped', 'it comes back'],
    ] as const)('the first company %s, the second gone, %s: the step ends there, and names every company left', async (wrote, then) => {
      const { B, C, D } = companies;
      const E = await addE();
      const F = await addE('Example Haulage West');
      const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4), line(E.name, '34 ABC 103', 5), line(F.name, '34 ABC 104', 6)], [D.id, E.id, F.id]);
      const [first, second, third] = [D.id, E.id, F.id].sort() as [string, string, string];
      if (wrote === 'skipped') await move(first, await elsewhere());
      if (then === 'the deadline passes') vi.stubEnv('BULK_DEADLINE_MS', '3000');
      const last = connectOwner(1);
      try {
        const lastPid = await backendPid(last);
        let answer: Promise<Answer> | undefined;
        await last.$transaction(async (tx) => {
          if (then === 'it comes back') await holdRowsOf(id, third)(tx);
          answer = duringWait(holdRowsOf(id, second), () => call(B.id, 'POST', `${id}/packages`), async () => {
            await move(second, C.id);
            if (then === 'the deadline passes') await new Promise((resolve) => setTimeout(resolve, 3_100));
          });
          if (then !== 'it comes back') return;
          // Either the step is over, or it waits at the third company's rows.
          let over = false;
          void answer.finally(() => { over = true; });
          await vi.waitFor(async () => {
            const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${lastPid}::int = ANY(pg_blocking_pids(pid))`;
            expect(over || waiting > 0).toBe(true);
          }, { timeout: 15_000, interval: 20 });
          await move(second, B.id);
        }, { timeout: 40_000 });
        const formed = ok(await answer!);
        expect([formed.formed, formed.outsideAccess.rows, formed.stagedRows]).toEqual(wrote === 'formed' ? [1, 0, 2] : [0, 1, 2]);
        expect(formed.refused.map((r: any) => [r.subsidiaryId, r.code])).toEqual([second, third].map((company) => [company, 'bulk_upload_outside_selected_company']));
        expect((await owner.bulkRow.findMany({ where: { importBatchId: id, state: 'staged' } })).map((r) => r.subsidiaryId).sort()).toEqual([second, third]);
      } finally {
        vi.unstubAllEnvs();
        await last.$disconnect();
      }
    }, 120_000);

    it.each(['the one refused before', 'the one whose turn it is'] as const)('a company refused for a locked month, then %s leaves: both are told of the company that left (Codex round 5, F39)', async (which) => {
      const { B, C, D } = companies;
      const E = await addE();
      const F = await addE('Example Haulage West');
      const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4), line(E.name, '34 ABC 103', 5), line(F.name, '34 ABC 104', 6)], [D.id, E.id, F.id]);
      const [first, second, third] = [D.id, E.id, F.id].sort() as [string, string, string];
      await lockMarch(second);
      const formed = ok(await duringWait(holdRowsOf(id, third), () => call(B.id, 'POST', `${id}/packages`), () => move(which === 'the one refused before' ? second : third, C.id)));
      expect([formed.formed, formed.stagedRows]).toEqual([1, 2]);
      expect(formed.packages).toEqual([expect.objectContaining({ subsidiaryId: first, locationId: null, status: 'draft', rows: 1, quantity: '100.00' })]);
      expect(formed.refused).toEqual([second, third].map((subsidiaryId) => ({ subsidiaryId, locationId: null, rows: 1, code: 'bulk_upload_outside_selected_company' })));
      expect((await owner.bulkRow.findMany({ where: { importBatchId: id, state: 'staged' } })).map((r) => r.subsidiaryId).sort()).toEqual([second, third]);
      expect(told(await call(B.id, 'POST', `${id}/packages`))).toEqual(OUTSIDE);
    }, 120_000);

    it.each(['released', 'formed'] as const)('the last company is %s by another step before the second is judged gone: only the company still waiting is named (Codex round 4, F35)', async (other) => {
      const { B, C, D } = companies;
      const E = await addE();
      const F = await addE('Example Haulage West');
      const id = await stagedUnder(B.id, [line(D.name, '34 ABC 102', 4), line(E.name, '34 ABC 103', 5), line(F.name, '34 ABC 104', 6)], [D.id, E.id, F.id]);
      const [first, second, third] = [D.id, E.id, F.id].sort() as [string, string, string];
      const service = http.app.get(BulkPackageFormationService, { strict: false });
      const seam = service as unknown as { formGroup: (...args: any[]) => Promise<boolean> };
      const formGroup = seam.formGroup.bind(service);
      let met = false;
      const spy = vi.spyOn(seam, 'formGroup').mockImplementation(async (...args) => {
        if (!met && args[3].subsidiaryId === second) {
          met = true;
          // Another replica's step, as the same person: this one's permit for them is taken.
          if (other === 'released') expect(await service.releaseStaged(args[0], id, { subsidiaryId: third, locationId: null })).toMatchObject({ released: { rows: 1 } });
          else {
            // March closed for the second alone: the other step forms the third past it.
            await lockMarch(second);
            expect(await service.formPackages(args[0], id)).toMatchObject({ formed: 1, stagedRows: 1, refused: [{ subsidiaryId: second, code: 'period_locked' }] });
          }
          await move(second, C.id);
        }
        return formGroup(...args);
      });
      try {
        const formed = ok(await call(B.id, 'POST', `${id}/packages`));
        expect([met, formed.formed, formed.stagedRows]).toEqual([true, 1, 1]);
        expect(formed.refused).toEqual([{ subsidiaryId: second, locationId: null, rows: 1, code: 'bulk_upload_outside_selected_company' }]);
        expect(formed.packages.map((p: any) => p.subsidiaryId)).toEqual(other === 'released' ? [first] : [first, third]);
        expect(told(await call(B.id, 'POST', `${id}/packages`))).toEqual(OUTSIDE);
      } finally {
        spy.mockRestore();
      }
    }, 120_000);
  });

  /**
   * F33: a preview's and the values' further reads (the overlap notes, the
   * prices) follow the verdict's transaction. Whatever D became after it left
   * is in no answer.
   */
  describe('a company leaves the scope once the file is judged (Codex round 4, F33)', () => {
    /** A year of diesel on the road, beside the file's March. */
    const YEARLY = { reportingYear: 2025, reportingPeriod: 'annual', periodValue: 'Annual', category: MC, activityUnit: 'litres', activityType: mobileCombustionBulkTarget('diesel', 'on_road')!.activityType } as const;
    /** `run` with the bulk service's reads through a client made of its own. */
    const through = async <T>(make: (prisma: PrismaService) => PrismaService, run: () => Promise<T>): Promise<T> => {
      const service = http.app.get(BulkUploadsService, { strict: false });
      const { prisma } = service as unknown as { prisma: PrismaService };
      Object.assign(service, { prisma: make(prisma) });
      try {
        return await run();
      } finally {
        Object.assign(service, { prisma });
      }
    };

    it.each([['the sibling', 'values'], ['the sibling', 'preview'], ['outside the root', 'values'], ['outside the root', 'preview']] as const)('to %s, before any read of the %s: no later record, name or price of it is answered', async (to, step) => {
      const { B, C, D } = companies;
      const outside = await elsewhere();
      const id = await upload(B.id, [line(B.name, '34 ABC 101', 3), line(D.name, '34 ABC 102', 4)]);
      const ask = () => call(B.id, 'POST', `${id}/${step}`, { columns: COLUMNS });
      const whole = ok(await ask());
      const pricesOf = (answer: any) => (answer.pricing.companies ?? []).filter((c: any) => c.subsidiaryId === D.id);
      expect(pricesOf(whole)).toHaveLength(1);
      /** D moved, and recorded in, after the request's `after`-th read; not while the verdict holds the tree. */
      const paused = async (after: number) => {
        let count = () => 0;
        let moved = false;
        const answer = await through((prisma) => {
          const { client, reads } = pausing(prisma, after, async () => {
            moved = await owner.$transaction(async (tx) => {
              await tx.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
              await tx.subsidiary.update({ where: { id: D.id }, data: { parentId: to === 'the sibling' ? C.id : outside, geographyCode: 'GB' } });
              await tx.activityRecord.create({ data: recordInput({ ...tenant, subsidiaryId: D.id }, { ...YEARLY, createdBy: reviewer.id }) });
              return true;
            }).catch((error: unknown) => { if (String(error).includes('55P03') || /lock timeout/.test(String(error))) return false; throw error; });
          });
          count = reads;
          return client;
        }, ask);
        return { answer, moved, reads: count() };
      };
      const { reads } = await paused(-1);
      const codes = new Set<string>();
      let answered = 0;
      // The verdict's own transaction holds the tree: a move after a move that waited follows it.
      let held = false;
      let refusedAfterVerdict = 0;
      for (let after = 0; after <= reads; after += 1) {
        const { answer, moved } = await paused(after);
        const at = `paused after read ${after}: ${answer.text.slice(0, 200)}`;
        if (answer.status === 200) {
          answered += 1;
          expect(answer.json.periodOverlaps ?? [], at).toEqual([]);
          expect([[], pricesOf(whole)], at).toContainEqual(pricesOf(answer.json));
          expect(answer.json.pricing.state, at).toBe('settled');
        } else {
          expect([moved, answer.status], at).toEqual([true, 409]);
          codes.add(answer.json.code);
        }
        if (!moved) { held = true; continue; }
        if (held && answer.status !== 200) refusedAfterVerdict += 1;
        await owner.activityRecord.deleteMany({ where: { subsidiaryId: D.id } });
        await owner.subsidiary.update({ where: { id: D.id }, data: { parentId: B.id, geographyCode: 'TR' } });
      }
      expect([answered > 0, refusedAfterVerdict > 0]).toEqual([true, true]);
      // Below the root the person is sent to a company that covers it; outside it, asked to try again.
      expect([...codes]).toEqual([to === 'the sibling' ? 'bulk_upload_outside_selected_company' : 'access_changed']);
    }, 240_000);

    /** `run` with `change` made just before the first read of `at` that follows the verdict. */
    const before = async (at: 'fuelDedupeKey.findUnique' | 'activityRecord.findMany', change: () => Promise<unknown>, run: () => Promise<Answer>): Promise<Answer> => {
      const [model, method] = at.split('.');
      let made = false;
      const answer = await through((prisma) => new Proxy(prisma, { get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== model) return typeof value === 'function' ? value.bind(target) : value;
        return new Proxy(value as object, { get(delegate, name) {
          const read = Reflect.get(delegate, name) as (...args: unknown[]) => Promise<unknown>;
          return name !== method ? read : async (...args: unknown[]) => { if (!made) { made = true; await change(); } return read.apply(delegate, args); };
        } });
      } }), run);
      expect(made).toBe(true);
      return answer;
    };
    const recordedIn = (subsidiaryId: string) => owner.activityRecord.create({ data: recordInput({ ...tenant, subsidiaryId }, { ...YEARLY, createdBy: reviewer.id }) });
    const grantTo = (userId: string, subsidiaryId: string) => owner.userSubsidiaryAccess.create({ data: { userId, organisationId: tenant.organisationId, subsidiaryId, kind: 'central_reporter', role: 'standard_user', categories: [MC] } });

    it('its category is closed by a central reporter instead: a standard user is not told of the record entered since', async () => {
      const { B } = companies;
      const person = await addMember(owner, tenant, UserRole.standard_user, { grants: [B.id], categories: [MC] });
      const central = await addMember(owner, tenant, UserRole.standard_user);
      const { id } = ok(await http.upload(person.id, '/bulk-uploads', { bytes: await cardWorkbook([line(B.name, '34 ABC 101', 3)]), name: 'kart.xlsx', type: XLSX }, { category: MC }, B.id), 201);
      const preview = () => http.call(person.id, 'POST', `/bulk-uploads/${id}/preview`, { columns: COLUMNS }, B.id);
      expect(ok(await preview()).periodOverlaps).toEqual([]);
      expect(told(await before('activityRecord.findMany', async () => { await grantTo(central.id, B.id); await recordedIn(B.id); }, preview))).toEqual([403, 'category_entered_by_central_reporter']);
    }, 120_000);

    it.each(['the category unticked for one of a central reporter\'s two companies', 'a company retired', 'a company deleted before its price is read'] as const)('%s: the preview is refused and names nothing of it', async (change) => {
      const { B, D } = companies;
      const central = change.startsWith('the category');
      const person = central ? await addMember(owner, tenant, UserRole.standard_user) : reviewer;
      if (central) for (const company of [B, D]) await grantTo(person.id, company.id);
      const key = central ? 'central_reporter' : B.id;
      const { id } = ok(await http.upload(person.id, '/bulk-uploads', { bytes: await cardWorkbook([line(B.name, '34 ABC 101', 3), line(D.name, '34 ABC 102', 4)]), name: 'kart.xlsx', type: XLSX }, { category: MC }, key), 201);
      const preview = () => http.call(person.id, 'POST', `/bulk-uploads/${id}/preview`, { columns: COLUMNS }, key);
      expect(ok(await preview()).packages).toHaveLength(2);
      const answer = change === 'a company deleted before its price is read'
        ? await before('fuelDedupeKey.findUnique', () => owner.subsidiary.delete({ where: { id: D.id } }), preview)
        : await before('activityRecord.findMany', async () => {
          await recordedIn(D.id);
          if (central) await owner.userSubsidiaryAccess.updateMany({ where: { userId: person.id, subsidiaryId: D.id }, data: { categories: ['Electricity'] } });
          else await owner.subsidiary.update({ where: { id: D.id }, data: { retiredAt: new Date() } });
        }, preview);
      expect(told(answer), answer.text).toEqual([409, 'access_changed']);
      expect(answer.text).not.toContain(D.id);
    }, 120_000);
  });

  it('the values of a file still asking a question name no company by what it became after it left the selected one (Codex round 3, F26)', async () => {
    const { B, D } = companies;
    const NEW_NAME = 'Example Haulage Renamed';
    const id = await upload(B.id, [line(B.name, '34 ABC 101', 3), line('Example Haulage Unknown', '34 ABC 102', 4)]);
    const outside = await elsewhere();
    const service = http.app.get(BulkUploadsService, { strict: false });
    const { prisma } = service as unknown as { prisma: PrismaService };
    const answer = async (after: number) => {
      const paused = pausing(prisma, after, async () => { await owner.subsidiary.update({ where: { id: D.id }, data: { parentId: outside, legalName: NEW_NAME, tradingName: NEW_NAME } }); });
      Object.assign(service, { prisma: paused.client });
      try {
        return { answer: await call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }), reads: paused.reads() };
      } finally {
        Object.assign(service, { prisma });
      }
    };
    const { answer: whole, reads } = await answer(-1);
    expect([ok(whole).eligibility.state === 'eligible', whole.text.includes(D.name)]).toEqual([false, true]);
    for (let after = 0; after <= reads; after += 1) {
      const { answer: given } = await answer(after);
      expect([given.status, given.text.includes(NEW_NAME)], `paused after read ${after}`).toEqual([200, false]);
      await owner.subsidiary.update({ where: { id: D.id }, data: { parentId: B.id, legalName: D.name, tradingName: D.name } });
    }
  }, 120_000);

  /**
   * F28: Mobile Combustion is ticked on the person's row in B and entered there
   * by a central reporter. What a step decides on that grant is decided with
   * the grant held as read, as a record's own write is.
   */
  describe('a central reporter\'s grant changes while a standard user\'s step waits (Codex round 3, F28)', () => {
    let person: RequestUser;
    let central: RequestUser;
    let writer: PrismaService;
    const grant = (input: Parameters<AccessAdminService['setCentralReporterGrant']>[2]) =>
      new AccessAdminService(writer, new AuditService(writer)).setCentralReporterGrant(tenant.users.masterkey, central.id, input);
    const give = () => grant(reviewedGrant(companies.B.id, [MC]));
    const withdrawGrant = () => grant({ role: 'standard_user', subsidiaryIds: [], categories: [] });
    const asPerson = (method: string, path: string, body?: unknown) => http.call(person.id, method, `/bulk-uploads/${path}`, body, companies.B.id);
    beforeEach(async () => {
      writer = connect(1);
      person = await addMember(owner, tenant, UserRole.standard_user, { grants: [companies.B.id], categories: [MC] });
      central = await addMember(owner, tenant, UserRole.standard_user);
      await declareReporterBoundary(owner, tenant.users.masterkey, [{ subsidiaryId: companies.B.id, categories: [MC] }]);
    });
    afterEach(() => writer.$disconnect());
    const previewed = async () => {
      const { id } = ok(await http.upload(person.id, '/bulk-uploads', { bytes: await cardWorkbook([line(companies.B.name, '34 ABC 101', 3)]), name: 'kart.xlsx', type: XLSX }, { category: MC }, companies.B.id), 201);
      ok(await asPerson('POST', `${id}/values`, { columns: COLUMNS }));
      return { id: id as string, previewToken: ok(await asPerson('POST', `${id}/preview`, { columns: COLUMNS })).previewToken as string };
    };
    /** Whether `change` commits while `request` waits on `hold`; both are over when this answers. */
    const overtakes = async (hold: Parameters<typeof duringWait>[0], request: () => Promise<Answer>, change: () => Promise<unknown>) => {
      let first: 'settled' | 'waits' = 'waits';
      let changing: Promise<unknown> = Promise.resolve();
      const pid = await backendPid(writer);
      const answer = await duringWait(hold, request, async () => {
        changing = change();
        let over = false;
        void changing.finally(() => { over = true; }).catch(() => undefined);
        await vi.waitFor(async () => {
          const [{ blocked }] = await owner.$queryRaw<{ blocked: boolean }[]>`SELECT cardinality(pg_blocking_pids(${pid}::int)) > 0 AS blocked`;
          expect(over || blocked).toBe(true);
        }, { timeout: 10_000, interval: 20 });
        if (over) first = 'settled';
      });
      await changing;
      return { answer, first };
    };

    /**
     * `change` begun as a transaction of `Service` is about to write `at` (a
     * statement's text, or a model's method), when all it decides on is read:
     * whether it commits before that transaction does.
     */
    const midway = async (Service: typeof BulkPackageFormationService | typeof BulkUploadsService, at: string, request: () => Promise<Answer>, change: () => Promise<unknown>) => {
      const service = http.app.get<object>(Service as never, { strict: false });
      const { prisma } = service as { prisma: PrismaService };
      const pid = await backendPid(writer);
      let first: 'settled' | 'waits' | null = null;
      let changing: Promise<unknown> = Promise.resolve();
      const between = async () => {
        if (first !== null) return;
        first = 'waits';
        let over = false;
        changing = change();
        void changing.finally(() => { over = true; }).catch(() => undefined);
        await vi.waitFor(async () => {
          const [{ blocked }] = await owner.$queryRaw<{ blocked: boolean }[]>`SELECT cardinality(pg_blocking_pids(${pid}::int)) > 0 AS blocked`;
          expect(over || blocked).toBe(true);
        }, { timeout: 2_500, interval: 20 });
        if (over) first = 'settled';
      };
      const [model, method] = at.split('.') as [string, string | undefined];
      const watched = (tx: object): object => new Proxy(tx, { get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (method !== undefined && key === model) {
          return new Proxy(value as object, { get(delegate, name) {
            const call = Reflect.get(delegate, name) as (...a: unknown[]) => Promise<unknown>;
            return name === method ? async (...args: unknown[]) => { await between(); return call.apply(delegate, args); } : call;
          } });
        }
        if (method === undefined && key === '$queryRaw') {
          return async (sql: TemplateStringsArray, ...args: unknown[]) => { if (sql.join('?').includes(at)) await between(); return (value as (...a: unknown[]) => Promise<unknown>).call(target, sql, ...args); };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      const client = new Proxy(prisma, { get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key === '$transaction') return (work: (tx: object) => Promise<unknown>, options?: object) => (value as (...a: unknown[]) => Promise<unknown>).call(target, (tx: object) => work(watched(tx)), options);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      Object.assign(service, { prisma: client });
      try {
        const answer = await request();
        await changing;
        return { answer, first };
      } finally {
        Object.assign(service, { prisma });
        await changing.catch(() => undefined);
      }
    };

    it('withdrawn while the skip waits for the rows: they are open to the person again, and wait staged', async () => {
      const { id, previewToken } = await previewed();
      await lockMarch(companies.B.id);
      ok(await asPerson('POST', `${id}/send`, { columns: COLUMNS, previewToken }));
      await owner.periodLock.deleteMany({ where: { subsidiaryId: companies.B.id } });
      await give();
      const { answer, first } = await overtakes(holdRows(id), () => asPerson('POST', `${id}/packages`), withdrawGrant);
      // A skip is for good: it follows the grant as it stands when it is made.
      expect([first, await states(id)], answer.text).toEqual(['settled', [[companies.B.id, 'staged', null]]]);
      expect(ok(answer).refused).toEqual([expect.objectContaining({ code: 'access_changed' })]);
      expect(ok(await asPerson('POST', `${id}/packages`)).formed).toBe(1);
    }, 120_000);

    it.each(['before the step', 'while the step waits for the rows', 'while the step waits, and withdrawn before the skip'] as const)('given %s: the rows follow the grant as it stands when they are decided (Codex round 4, F37)', async (when) => {
      const { id, previewToken } = await previewed();
      await lockMarch(companies.B.id);
      ok(await asPerson('POST', `${id}/send`, { columns: COLUMNS, previewToken }));
      await owner.periodLock.deleteMany({ where: { subsidiaryId: companies.B.id } });
      const packages = () => asPerson('POST', `${id}/packages`);
      let answer: Answer;
      if (when === 'before the step') {
        await give();
        answer = await packages();
      } else if (when === 'while the step waits for the rows') {
        answer = await duringWait(holdRows(id), packages, give);
      } else {
        // The skip's own reading of the rows is the first thing it does.
        const skip = await midway(BulkPackageFormationService, 'SELECT id::text FROM bulk_rows', () => duringWait(holdRows(id), packages, give), withdrawGrant);
        expect(skip.first).toBe('settled');
        answer = skip.answer;
      }
      const formed = ok(answer);
      expect(formed.formed).toBe(0);
      if (when === 'while the step waits, and withdrawn before the skip') {
        expect(formed).toMatchObject({ stagedRows: 1, outsideAccess: { rows: 0 }, refused: [{ subsidiaryId: companies.B.id, code: 'access_changed' }] });
        expect(await states(id)).toEqual([[companies.B.id, 'staged', null]]);
        expect(ok(await packages()).formed).toBe(1);
      } else {
        expect(formed).toMatchObject({ stagedRows: 0, outsideAccess: { rows: 1 }, refused: [] });
        expect(await states(id)).toEqual([[companies.B.id, 'skipped', 'outside_access']]);
      }
    }, 120_000);

    it('the company is deleted while a send judges the file: the delete waits and is refused for what was stored (review of F28)', async () => {
      const { id, previewToken } = await previewed();
      let deleting: Promise<Answer> | undefined;
      const answer = await duringWait((tx) => tx.$queryRaw`SELECT 1 AS held FROM pg_advisory_xact_lock(hashtext('tonyai.year:' || ${tenant.organisationId}::text), 2025)`,
        () => asPerson('POST', `${id}/send`, { columns: COLUMNS, previewToken }), async () => {
          deleting = http.call(tenant.users.masterkey.id, 'DELETE', `/subsidiaries/${companies.B.id}`);
          await vi.waitFor(async () => {
            const [{ n }] = await owner.$queryRaw<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND query ILIKE '%FOR UPDATE%' AND query ~* 'organisations|subsidiaries'`;
            expect(n).toBe(1);
          }, { timeout: 10_000, interval: 20 });
        });
      expect(ok(answer).rowsStaged).toBe(1);
      expect((await deleting!).status).toBe(409);
      expect(await owner.subsidiary.count({ where: { id: companies.B.id } })).toBe(1);
    }, 120_000);

    it('withdrawn once the skip has read it: it waits for the skip', async () => {
      const { id, previewToken } = await previewed();
      await lockMarch(companies.B.id);
      ok(await asPerson('POST', `${id}/send`, { columns: COLUMNS, previewToken }));
      await owner.periodLock.deleteMany({ where: { subsidiaryId: companies.B.id } });
      await give();
      expect(await midway(BulkPackageFormationService, "skip_reason = 'outside_access'", () => asPerson('POST', `${id}/packages`), withdrawGrant)).toMatchObject({ first: 'waits', answer: { status: 200 } });
      expect(await states(id)).toEqual([[companies.B.id, 'skipped', 'outside_access']]);
    }, 120_000);

    it('given once the values\' verdict has read it: it waits for the verdict', async () => {
      const { id } = ok(await http.upload(person.id, '/bulk-uploads', { bytes: await cardWorkbook([line(companies.B.name, '34 ABC 101', 3)]), name: 'kart.xlsx', type: XLSX }, { category: MC }, companies.B.id), 201);
      const { first, answer } = await midway(BulkUploadsService, 'importBatch.update', () => asPerson('POST', `${id}/values`, { columns: COLUMNS }), give);
      expect([first, ok(answer).eligibility.state]).toEqual(['waits', 'eligible']);
    }, 120_000);

    it('grant writes behind a longer step answer 409 and change nothing, never a timeout: also one that waits for another first', async () => {
      const { id, previewToken } = await previewed();
      await give();
      await withdrawGrant();
      const removal = await owner.membershipAccessRemoval.findFirstOrThrow({ where: { profileId: central.id }, select: { id: true } });
      const others = [connect(1), connect(1)] as const;
      const on = (client: PrismaService) => new AccessAdminService(client, new AuditService(client));
      let refused: unknown[] = [];
      try {
        ok(await duringWait((tx) => tx.$queryRaw`SELECT 1 AS held FROM pg_advisory_xact_lock(hashtext('tonyai.approval.release_standing'), 0)`,
          () => asPerson('POST', `${id}/send`, { columns: COLUMNS, previewToken }), async () => {
            const told = (write: Promise<unknown>) => write.then(() => 'written', (error: { response?: { code?: string } }) => error.response?.code ?? error);
            refused = await Promise.all([
              told(give()),
              told(on(others[0]).setCentralReporterGrant(tenant.users.masterkey, central.id, reviewedGrant(companies.B.id, [MC]))),
            ]);
            refused.push(await told(on(others[1]).restoreAccess(tenant.users.masterkey, central.id, { removalId: removal.id })));
          }));
      } finally {
        await Promise.all(others.map((client) => client.$disconnect()));
      }
      expect(refused).toEqual(['access_changed', 'access_changed', 'access_changed']);
      expect(await owner.userSubsidiaryAccess.count({ where: { userId: central.id } })).toBe(0);
    }, 120_000);

    it('given while a send stores its rows: it waits for the send', async () => {
      const { id, previewToken } = await previewed();
      const { answer, first } = await overtakes((tx) => tx.$queryRaw`SELECT 1 AS held FROM pg_advisory_xact_lock(hashtext('tonyai.approval.release_standing'), 0)`,
        () => asPerson('POST', `${id}/send`, { columns: COLUMNS, previewToken }), give);
      expect([first, ok(answer).rowsStaged]).toEqual(['waits', 1]);
      // Entered by the central reporter from then on.
      expect((await asPerson('POST', `${id}/packages`)).status).toBe(200);
      expect(await owner.activityRecord.count({ where: { subsidiaryId: companies.B.id, entryParty: 'central_reporter' } })).toBe(0);
    }, 120_000);
  });

  it.each([
    ['leaves the selected company and stays below the root: its rows stay staged for a covering selection', 'C'],
    ['leaves the root: its rows are skipped for good', 'S'],
  ] as const)('a company that moves while its package is formed %s', async (_, to) => {
    const { B, C, D } = companies;
    const sibling = await owner.subsidiary.create({ data: { organisationId: tenant.organisationId, parentId: S, legalName: 'Example Sibling', geographyCode: 'TR' }, select: { id: true } });
    await lockMarch(D.id);
    const id = await upload(B.id, [line(D.name, '34 ABC 102', 4)]);
    ok(await call(B.id, 'POST', `${id}/values`, { columns: COLUMNS }));
    const preview = ok(await call(B.id, 'POST', `${id}/preview`, { columns: COLUMNS }));
    ok(await call(B.id, 'POST', `${id}/send`, { columns: COLUMNS, previewToken: preview.previewToken }));
    expect(await states(id)).toEqual([[D.id, 'staged', null]]);
    await owner.periodLock.deleteMany({ where: { subsidiaryId: D.id } });

    // Another session holds D's staged row; formation, past its reading of the register, waits on it while D moves.
    const holder = connectOwner(1);
    let pending: Promise<Answer> | undefined;
    try {
      const pid = await backendPid(holder);
      await holder.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM bulk_rows WHERE import_batch_id = ${id}::uuid FOR UPDATE`;
        pending = call(B.id, 'POST', `${id}/packages`);
        for (const deadline = Date.now() + 10_000; ;) {
          const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          if (waiting > 0) break;
          if (Date.now() > deadline) throw new Error('formation never reached the held row');
          await new Promise((r) => setTimeout(r, 20));
        }
        await tx.subsidiary.update({ where: { id: D.id }, data: { parentId: to === 'C' ? C.id : sibling.id } });
      }, { timeout: 20_000 });
    } finally {
      await holder.$disconnect();
    }
    const formed = await pending!;
    expect(await owner.fuelBatch.count({ where: { importBatchId: id } })).toBe(0);
    if (to === 'C') {
      expect(told(formed)).toEqual(OUTSIDE);
      expect(await states(id)).toEqual([[D.id, 'staged', null]]);
      expect(ok(await call(T, 'POST', `${id}/packages`)).formed).toBe(1);
      expect(await states(id)).toEqual([[D.id, 'packaged', null]]);
    } else {
      expect(ok(formed)).toMatchObject({ formed: 0, outsideAccess: { rows: 1 } });
      expect(await states(id)).toEqual([[D.id, 'skipped', 'outside_access']]);
    }
  }, 120_000);
});

describe('tenant isolation and roles (bulk-upload)', () => {
  it('another organisation’s masterkey, and a colleague who did not upload it, meet an unknown upload everywhere', async () => {
    const sent = await sendFile(entry(), await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00')]));
    const pkg = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: sent.id } });
    const open = await draft(entry(), await cardWorkbook([row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 3, 4, 8, 0), '10,00')]));

    const foreign = await createTenant();
    others.push(foreign);
    const colleague = await addMember(owner, tenant, UserRole.standard_user, { grants: [S] });
    for (const [who, user] of [['foreign masterkey', foreign.users.masterkey], ['colleague', colleague]] as const) {
      for (const id of [sent.id, open.id]) {
        for (const [method, path, body] of [
          ['GET', `/bulk-uploads/${id}`, undefined],
          ['GET', `/bulk-uploads/${id}/file`, undefined],
          ['GET', `/bulk-uploads/${id}/columns`, undefined],
          ['POST', `/bulk-uploads/${id}/values`, { columns: COLUMNS }],
          ['POST', `/bulk-uploads/${id}/preview`, { columns: COLUMNS }],
          ['POST', `/bulk-uploads/${id}/send`, { columns: COLUMNS }],
          ['POST', `/bulk-uploads/${id}/packages`, undefined],
          ['POST', `/bulk-uploads/${id}/release`, { subsidiaryId: S }],
          ['DELETE', `/bulk-uploads/${id}`, undefined],
        ] as const) {
          const answer = await http.call(user.id, method, path, body);
          expect(answer.status, `${who} ${method} ${path}: ${answer.text}`).toBe(404);
          expect(answer.json, `${who} ${method} ${path}`).toMatchObject({ code: 'bulk_upload_not_found' });
        }
      }
      expect(await recent(user)).toEqual([]);
    }
    // The foreign masterkey reaches neither the package nor its rows.
    for (const path of [`/fuel-batches/${pkg.id}`, `/fuel-batches/${pkg.id}/package-rows`]) {
      expect((await http.call(foreign.users.masterkey.id, 'GET', path)).status, path).toBe(404);
    }
    // Nothing changed: the open upload is still an intake (PR2: never promoted by a stranger's values call) holding no row, the sent upload's rows untouched.
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: open.id }, select: { state: true } })).toEqual({ state: 'intake' });
    expect(await owner.bulkRow.count({ where: { importBatchId: open.id } })).toBe(0);
    expect((await bulkRows(sent.id)).map((r) => r.state)).toEqual(['packaged']);
    // The same file in the other organisation is its own: not "uploaded before".
    const bytes = await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00')]);
    expect((await http.upload(foreign.users.masterkey.id, '/bulk-uploads', { bytes, name: 'x.xlsx', type: XLSX }, { category: MC })).status).toBe(201);
  }, 120_000);

  it('an auditor uploads nothing (403); a category that does not open bulk upload is refused', async () => {
    const bytes = await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 3, 3, 8, 0), '100,00')]);
    expect((await http.upload(tenant.users.auditor.id, '/bulk-uploads', { bytes, name: 'x.xlsx', type: XLSX }, { category: MC })).status).toBe(403);
    const closed = await http.upload(entry().id, '/bulk-uploads', { bytes, name: 'x.xlsx', type: XLSX }, { category: 'Electricity' });
    expect(closed.status).toBe(400);
    expect(closed.json).toMatchObject({ code: 'bulk_category_closed' });
    expect(await owner.importBatch.count({ where: { organisationId: tenant.organisationId } })).toBe(0);
  }, 60_000);
});

// ── Owner review P2 (2026-12-01) ────────────────────────────────────────────

describe('owner review P2: a long record number or value, a cover sheet, a file of many answers, an old interrupted send', () => {
  it('two record numbers sharing their first 256 characters are two rows; a product name past the key bound is answered by its key', async () => {
    const shared = 'S'.repeat(256);
    const longProduct = `${'Kartli Akaryakit Kalemi '.repeat(30)}Ek`;
    const bytes = await cardWorkbook([
      row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 4, 1, 8, 0), '10,00', `${shared}1`),
      row(LOJISTIK, '34 ABC 102', 'MOTORİN', at(2025, 4, 1, 9, 0), '15,00', `${shared}2`),
      row(LOJISTIK, '34 ABC 103', longProduct, at(2025, 4, 1, 10, 0), '5,00'),
    ]);
    // The values step shows the name cut to 256 code points; its key is within the DTO's bound.
    const shown = [...longProduct].slice(0, 256).join('');
    const { id, preview } = await sendFile(entry(), bytes, { fuels: { [shown]: 'diesel' } });
    expect(preview).toMatchObject({ rowsRead: 3, rowsToSend: 3, rowsSkipped: 0, unanswered: { entities: 0, fuels: 0, usages: 0 } });
    expect(preview.totalToSend).toBe(preview.fileTotal);
    const stored = await bulkRows(id);
    expect(stored.map((r) => r.skipReason)).toEqual([null, null, null]);
    expect(new Set(stored.map((r) => r.dedupeDigest)).size).toBe(3);
  }, 120_000);

  it('a workbook whose first sheet is a cover is stored on the first sheet with data; one with none is refused', async () => {
    const book = (sheets: [string, (string | number)[][]][]) => {
      const wb = SheetJS.utils.book_new();
      for (const [name, table] of sheets) SheetJS.utils.book_append_sheet(wb, SheetJS.utils.aoa_to_sheet(table), name);
      return SheetJS.write(wb, { bookType: 'xlsx', type: 'buffer' }) as Buffer;
    };
    const data: (string | number)[][] = [['Şirket', 'Plaka', 'Ürün', 'Miktar (LT)', 'Tarih'], [LOJISTIK, '34 ABC 101', 'MOTORİN', '10,00', '01.04.2025']];
    const upload = await draft(entry(), book([['Kapak', [['Kart Hareketleri Raporu']]], ['Hareketler', data]]));
    expect(upload.file).toMatchObject({ sheet: { name: 'Hareketler', index: 1 }, dataRows: 1 });
    expect(upload.file.sheets.map((s: { name: string }) => s.name)).toEqual(['Kapak', 'Hareketler']);
    expect(await owner.importBatch.findUniqueOrThrow({ where: { id: upload.id }, select: { sheetName: true } })).toEqual({ sheetName: 'Hareketler' });
    ok(await http.call(entry().id, 'GET', `/bulk-uploads/${upload.id}/columns`));
    const none = await http.upload(entry().id, '/bulk-uploads', { bytes: book([['Kapak', [['Kart Hareketleri Raporu']]]]), name: 'x.xlsx', type: XLSX }, { category: MC });
    expect(none.status).toBe(400);
    expect(none.json).toMatchObject({ code: 'bulk_no_rows' });
  }, 120_000);

  it('a file of 3,000 unit numbers is answered whole: values, preview and send bodies past the global cap are admitted', async () => {
    const units = Array.from({ length: 3_000 }, (_, i) => row(DEPOT, `JENERATOR-${String(i).padStart(5, '0')}`, 'MOTORİN', at(2025, 4, 2, 8, 0), '1,00', `U-${i}`));
    const upload = await draft(entry(), await cardWorkbook(units));
    const values = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/values`, { columns: COLUMNS }));
    const asked = (values.usageValues as any[]).filter((v) => v.mark === 'unknown');
    expect(asked).toHaveLength(3_000);
    const body = { columns: COLUMNS, answers: { usages: asked.map((v) => ({ key: v.key, usage: 'off_road' })) } };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(102_400);
    const preview = ok(await http.call(entry().id, 'POST', `/bulk-uploads/${upload.id}/preview`, body));
    expect(preview).toMatchObject({ rowsToSend: 3_000, unanswered: { entities: 0, fuels: 0, usages: 0 } });
  }, 180_000);

  it('lists an interrupted send however many uploads came after it, so it can be resumed', async () => {
    const user = entry();
    const unfinished = await sendFile(user, await cardWorkbook([row(LOJISTIK, '34 ABC 101', 'MOTORİN', at(2025, 5, 3, 8, 0), '10,00')]));
    const now = Date.now();
    await owner.importBatch.createMany({
      data: Array.from({ length: 25 }, (_, i) => {
        const id = randomUUID();
        return {
          id, organisationId: tenant.organisationId, uploadedBy: user.id, subsidiaryIds: [], fileName: `later-${i}.xlsx`, fileFormat: 'xlsx',
          sizeBytes: 1, sha256: createHash('sha256').update(id).digest('hex'), storagePath: `${tenant.organisationId}/${id}/source.xlsx`,
          status: 'completed' as const, totalRows: 1, source: 'bulk', state: 'sent', category: MC, sheetName: 'Hareketler', headerRow: 1,
          createdAt: new Date(now + 60_000 + i * 1_000),
        };
      }),
    });
    const list = await recent(user);
    expect(list).toHaveLength(21);
    expect(list.at(-1)).toMatchObject({ id: unfinished.id, status: 'unfinished' });
    expect(list.slice(0, 20).every((u) => u.status === 'completed')).toBe(true);
    // Resumed from the list: formation answers for it.
    ok(await http.call(user.id, 'POST', `/bulk-uploads/${unfinished.id}/packages`));
  }, 120_000);
});
