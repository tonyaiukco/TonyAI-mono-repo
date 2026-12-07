import { declareEntryCategories } from './entry-declaration-fixture';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RequestUser } from '../../src/auth/auth.types';
import { AuditService } from '../../src/audit/audit.service';
import { errorCodeOf } from '../../src/common/api-error';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { EvidenceService } from '../../src/evidence/evidence.service';
import { EvidenceAssistantRuntime } from '../../src/evidence-assistant/evidence-assistant-runtime';
import { EvidenceAssistantService } from '../../src/evidence-assistant/evidence-assistant.service';
import { READER_VERSION } from '../../src/evidence-assistant/invoice-layout';
import { PdfReaderService } from '../../src/evidence-assistant/pdf-reader.service';
import { UploadReadingService } from '../../src/evidence-assistant/upload-reading';
import { StorageIntentsService } from '../../src/storage/storage-intents.service';
import type { StorageService } from '../../src/storage/storage.service';
import { invoicesPdf, singleInvoice } from '../fixtures/invoices/generate';
import { connect, connectOwner, createRecord, createTenant, type Tenant } from './db';
import { formedBatchRecord } from './fuel-batch-fixture';
import { storageStub } from './services';
import { loadTrReleases } from './tr-releases';

/**
 * inc29-evidence-assistant task 8.2: the comparison against the real schema
 * and the real reader. The cases of a provider batch formed through the
 * retired provider upload went with it (phase3 task 9.8); a manual fuel
 * record's comparison, and a package's absence of one, stay.
 */

const INVOICES = join(__dirname, '..', 'fixtures', 'invoices');
const pdf = (buffer: Buffer, name = 'invoice.pdf') =>
  ({ fieldname: 'file', originalname: name, encoding: '7bit', mimetype: 'application/pdf', size: buffer.length, buffer }) as Express.Multer.File;

let runtime: PrismaService;
let owner: PrismaService;
let tenant: Tenant;
let reader: PdfReaderService;
/** The bytes every stored object was written with, by path: what `download` answers. */
const objects = new Map<string, Buffer>();

beforeAll(async () => {
  runtime = connect(4);
  owner = connectOwner();
  await loadTrReleases();
  reader = new PdfReaderService();
  expect(await reader.start()).toBe('available');
}, 60_000);
afterAll(async () => {
  reader.onModuleDestroy();
  await Promise.all([runtime, owner].map((c) => c.$disconnect()));
});
beforeEach(async () => {
  tenant = await createTenant();
  await declareEntryCategories(owner, tenant, [2025], ['Mobile Combustion']);
  await owner.subsidiary.updateMany({ where: { organisationId: tenant.organisationId }, data: { geographyCode: 'TR' } });
});
afterEach(async () => {
  await tenant.cleanup();
});

function wired(opts: { enabled?: boolean; reader?: PdfReaderService } = {}) {
  const storage = storageStub();
  storage.upload.mockImplementation(async (_b: string, path: string, body: Buffer) => {
    objects.set(path, body);
  });
  const download = async (_b: string, path: string) => objects.get(path) ?? Buffer.from('%PDF-1.4\n');
  const store = { ...storage, download } as unknown as StorageService;
  const audit = new AuditService(runtime);
  const assistant = new EvidenceAssistantRuntime(opts.reader ?? reader, { enabled: opts.enabled ?? true, tolerancePercent: '1' });
  const evidence = new EvidenceService(runtime, store, audit, new StorageIntentsService(runtime, store), new UploadReadingService(assistant));
  return { evidence, compare: new EvidenceAssistantService(runtime, audit, store, assistant) };
}

async function masterkey(): Promise<RequestUser> {
  const companies = await owner.subsidiary.findMany({ where: { organisationId: tenant.organisationId }, select: { id: true } });
  return { ...tenant.users.masterkey, accessibleSubsidiaryIds: companies.map((c) => c.id) };
}

const invoicePdf = (name: string) => readFileSync(join(INVOICES, name));

describe('a manual fuel record compared as a package of one (C6, task 11.1)', () => {
  const manual = (data: Record<string, unknown> = {}) => createRecord(owner, tenant, {
    category: 'Mobile Combustion', activityType: 'on_road_diesel', activityUnit: 'litres', activityValue: 1200,
    createdBy: tenant.users.masterkey.id, ...data,
  });
  const invoice = (invoiceNo: string, lines: Array<{ product: string; litres: string }>) => ({ ...singleInvoice(), invoiceNo, lines });

  it('shows a 1200-litre diesel record beside its invoice read as 1200.00 litres as consistent; read once and audited', async () => {
    const user = await masterkey();
    const record = await manual({ input: { invoice_no: 'OZK0000000000091' } });
    const { evidence, compare } = wired();
    const file = await evidence.upload(user, record.id, pdf(await invoicesPdf([invoice('OZK0000000000091', [{ product: 'Motorin Med', litres: '1200.00' }, { product: 'Kurşunsuz 95', litres: '40.00' }])])));
    // A single-record upload reads nothing (D4): the comparison reads it, once.
    expect(await owner.evidenceReading.count({ where: { evidenceId: file.id } })).toBe(0);
    const dto = await compare.forRecord(user, record.id);
    expect(dto).toMatchObject({
      enabled: true, tolerancePercent: 1, level: 'package',
      invoice: { invoiceNo: 'OZK0000000000091', series: 'OZK', file: { id: file.id } },
      lines: [{ fuel: 'diesel', invoiceLitres: '1200.00', packageLitres: '1200', state: 'consistent', periodShift: false }],
      otherLines: [{ product: 'Kurşunsuz 95', litres: '40.00' }],
    });
    await compare.forRecord(user, record.id);
    expect(await owner.evidenceReading.count({ where: { evidenceId: file.id, readerVersion: READER_VERSION } })).toBe(1);
    const reads = await owner.auditLog.findMany({ where: { entity: 'evidence', action: 'read', entityId: file.id } });
    expect(reads).toHaveLength(1);
    expect(reads[0]!.diff).toMatchObject({ activityRecordId: record.id });
  }, 120_000);

  it('takes the invoice its number names, the sole one with no number, and none of two with no number', async () => {
    const user = await masterkey();
    const { evidence, compare } = wired();
    const two = await invoicesPdf([invoice('OZK0000000000092', [{ product: 'Motorin Med', litres: '500.00' }]), invoice('OZK0000000000093', [{ product: 'Motorin Med', litres: '1200.00' }])]);
    const named = await manual({ input: { invoice_no: 'ozk0000000000093' } });
    await evidence.upload(user, named.id, pdf(two));
    expect(await compare.forRecord(user, named.id)).toMatchObject({ invoice: { invoiceNo: 'OZK0000000000093' }, lines: [{ state: 'consistent' }] });
    // The spec's scenario: two read invoices and no number — not read.
    const unnamed = await manual({ periodValue: 'February' });
    await evidence.upload(user, unnamed.id, pdf(two, 'two.pdf'));
    expect(await compare.forRecord(user, unnamed.id)).toEqual({ enabled: true, tolerancePercent: 1, unread: { reason: 'several_matching_invoices' } });
    const sole = await manual({ activityValue: 480, periodValue: 'March' });
    await evidence.upload(user, sole.id, pdf(await invoicesPdf([invoice('OZK0000000000094', [{ product: 'Motorin Med', litres: '500.00' }])])));
    expect(await compare.forRecord(user, sole.id)).toMatchObject({ lines: [{ invoiceLitres: '500.00', packageLitres: '480', state: 'possible_difference' }] });
    // An explicit number with no matching reading: the manual check.
    const missing = await manual({ input: { invoice_no: 'OZK0000000000099' }, periodValue: 'April' });
    await evidence.upload(user, missing.id, pdf(two, 'other.pdf'));
    expect(await compare.forRecord(user, missing.id)).toEqual({ enabled: true, tolerancePercent: 1, unread: { reason: 'no_matching_invoice' } });
  }, 120_000);

  it('gives no comparison to an LPG record in kilograms or a batch’s record, and 404 outside the reader’s scope', async () => {
    const user = await masterkey();
    const { evidence, compare } = wired();
    const lpg = await manual({ category: 'Fuel', activityType: 'lpg', activityUnit: 'kg', activityValue: 300 });
    await evidence.upload(user, lpg.id, pdf(invoicePdf('ozk-single.pdf')));
    expect(await compare.forRecord(user, lpg.id)).toEqual({ enabled: false });
    expect(await owner.evidenceReading.count({ where: { evidence: { subsidiaryId: tenant.subsidiaryId } } })).toBe(0);
    // A package's record is compared through its package, and a package formed
    // by the bulk upload has no invoice to compare (phase3 D9): no comparison.
    const { batchId, recordId } = await formedBatchRecord(owner, tenant);
    expect(await compare.forRecord(user, recordId)).toEqual({ enabled: false });
    expect(await compare.forBatch(user, batchId)).toEqual({ enabled: false });
    // A super_admin granted company A does not reach a record of company B; off, the same 404.
    const foreign = await manual({ subsidiaryId: tenant.otherSubsidiaryId });
    for (const assistant of [compare, wired({ enabled: false }).compare]) {
      expect(errorCodeOf(await assistant.forRecord(tenant.users.superAdmin, foreign.id).catch((e: unknown) => e))).toBe('record_not_found');
    }
    // Off, a manual litres record in scope answers { enabled: false } and reads nothing.
    const mine = await manual({ input: { invoice_no: 'OZK0000000000002' } });
    await evidence.upload(user, mine.id, pdf(invoicePdf('ozk-single.pdf')));
    expect(await wired({ enabled: false }).compare.forRecord(user, mine.id)).toEqual({ enabled: false });
    expect(await owner.evidenceReading.count({ where: { evidence: { subsidiaryId: tenant.subsidiaryId } } })).toBe(0);
  }, 120_000);
});
