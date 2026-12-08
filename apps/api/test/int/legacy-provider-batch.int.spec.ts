import { declareEntryCategories } from './entry-declaration-fixture';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PdfReaderService } from '../../src/evidence-assistant/pdf-reader.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import type { StorageService } from '../../src/storage/storage.service';
import { SINGLE_INVOICE, invoicesPdf, singleInvoice } from '../fixtures/invoices/generate';
import { connect, connectOwner, createTenant, type Tenant } from './db';
import { startHttpApp, type HttpApp } from './http-app';
import { legacyProviderBatch } from './legacy-provider-batch-fixture';
import { localStorage, removeTenantObjects } from './storage';
import { loadTrReleases } from './tr-releases';

/**
 * phase3 task 9.9, the gap task 9.8 left: a provider fuel batch formed BEFORE
 * this release — its account, rows and record written as the retired fuel
 * file upload wrote them (`legacy-provider-batch-fixture.ts`, as the owner) —
 * stays readable and decidable through the routes that remain: its rows on
 * `GET /fuel-batches/:id/rows` (and none on the package rows), evidence,
 * submit (refused without evidence), review, approve, return and withdrawal;
 * and, with `EVIDENCE_ASSISTANT=on`, the evidence assistant still compares its
 * Petrol Ofisi invoice with its rows. Through the real application, Storage
 * and PDF reader.
 */

const MC = 'Mobile Combustion';
let http: HttpApp;
let owner: PrismaService;
let observer: PrismaService;
let storage: StorageService;
let tenant: Tenant;
const others: Tenant[] = [];

beforeAll(async () => {
  await loadTrReleases();
  http = await startHttpApp({ EVIDENCE_ASSISTANT: 'on' });
  // The reader proves its isolation in the background at boot; wait for it.
  expect(await http.app.get(PdfReaderService).start()).toBe('available');
  owner = connectOwner(2);
  observer = connect(2);
  storage = localStorage();
}, 120_000);

afterAll(async () => {
  await Promise.all([owner, observer].map((c) => c?.$disconnect()));
  await http?.close();
});

beforeEach(async () => {
  tenant = await createTenant();
  await declareEntryCategories(owner, tenant, [2025], ['Mobile Combustion']);
  await owner.subsidiary.updateMany({ where: { organisationId: tenant.organisationId }, data: { geographyCode: 'TR' } });
});

afterEach(async () => {
  for (const t of [tenant, ...others.splice(0)]) {
    await removeTenantObjects(observer, storage, { subsidiaryId: t.subsidiaryId, organisationId: t.organisationId });
    await t.cleanup();
  }
});

function ok(answer: { status: number; text: string; json: any }, status = 200): any {
  if (answer.status !== status) throw new Error(`expected ${status}, got ${answer.status}: ${answer.text}`);
  return answer.json;
}

const pdf = (bytes: Buffer, name = 'fatura.pdf') => ({ bytes, name, type: 'application/pdf' });

describe('a provider batch formed before phase3 stays readable and decidable (fuel-batch-review)', () => {
  it('reads its rows, refuses a submit without evidence, compares its invoice (assistant on), and is reviewed and approved', async () => {
    const author = tenant.users.standardUser;
    const approver = tenant.users.superAdmin;
    const legacy = await legacyProviderBatch(owner, tenant, { source: 'petrol_ofisi', invoiceRef: SINGLE_INVOICE, litres: '1168.00', day: 14, authorId: author.id });

    // Its card and rows, to its author and to its company's approver.
    for (const user of [author, approver]) {
      const card = ok(await http.call(user.id, 'GET', `/fuel-batches/${legacy.batchId}`));
      expect(card).toMatchObject({
        id: legacy.batchId, source: 'petrol_ofisi', invoiceRef: SINGLE_INVOICE, sequence: 1, usage: 'on_road', category: MC,
        status: 'draft', accountId: legacy.accountId, records: [{ id: legacy.recordId, activityType: 'on_road_diesel', status: 'draft' }],
      });
      const rows = ok(await http.call(user.id, 'GET', `/fuel-batches/${legacy.batchId}/rows`));
      expect(rows).toEqual({
        total: 1,
        rows: [{ id: legacy.rowId, importId: legacy.importId, row: 2, transactionAt: '2025-03-14T10:00:00', year: 2025, month: 3, rawFuel: 'Motorin Med', fuel: 'diesel', litres: '1168', state: 'assigned' }],
      });
    }
    // A provider batch has no package rows; another organisation reaches nothing of it.
    expect((await http.call(author.id, 'GET', `/fuel-batches/${legacy.batchId}/package-rows`)).json).toMatchObject({ code: 'fuel_batch_not_found' });
    const foreign = await createTenant();
    others.push(foreign);
    for (const path of [`/fuel-batches/${legacy.batchId}`, `/fuel-batches/${legacy.batchId}/rows`, `/fuel-batches/${legacy.batchId}/evidence-assistant`]) {
      expect((await http.call(foreign.users.masterkey.id, 'GET', path)).status, path).toBe(404);
    }

    // No evidence: the submit is refused and nothing moves; the assistant says so.
    const bare = await http.call(author.id, 'POST', `/fuel-batches/${legacy.batchId}/submit`, {});
    expect(bare.json, bare.text).toMatchObject({ code: 'evidence_required' });
    expect(ok(await http.call(author.id, 'GET', `/fuel-batches/${legacy.batchId}/evidence-assistant`))).toEqual({
      enabled: true, tolerancePercent: 1, unread: { reason: 'no_evidence' },
    });

    // Its invoice attached to the batch; the comparison reads it beside the batch's rows.
    const attached = await http.upload(author.id, '/evidence', pdf(await invoicesPdf([singleInvoice()])), { fuelBatchId: legacy.batchId });
    expect(attached.status, attached.text).toBe(201);
    expect(await owner.activityRecordEvidence.count({ where: { activityRecordId: legacy.recordId } })).toBe(1);
    const comparison = ok(await http.call(approver.id, 'GET', `/fuel-batches/${legacy.batchId}/evidence-assistant`));
    expect(comparison).toMatchObject({
      enabled: true, tolerancePercent: 1, level: 'package',
      invoice: { invoiceNo: SINGLE_INVOICE, series: 'OZK' },
      lines: [{ fuel: 'diesel', invoiceLitres: '1168.00', packageLitres: '1168', state: 'consistent' }],
    });

    // The lifecycle: submitted by its author, taken into review and approved by the company's super_admin.
    const submitted = ok(await http.call(author.id, 'POST', `/fuel-batches/${legacy.batchId}/submit`, {}));
    expect(submitted).toMatchObject({ status: 'submitted', submissionCount: 1, approver: 'super_admin' });
    // Not the author's to decide.
    expect((await http.call(author.id, 'POST', `/fuel-batches/${legacy.batchId}/approve`, { seenSubmittedAt: submitted.submittedAt })).status).toBe(403);
    expect(ok(await http.call(approver.id, 'POST', `/fuel-batches/${legacy.batchId}/review`, { seenSubmittedAt: submitted.submittedAt }))).toMatchObject({ status: 'under_review' });
    const approved = ok(await http.call(approver.id, 'POST', `/fuel-batches/${legacy.batchId}/approve`, { seenSubmittedAt: submitted.submittedAt }));
    expect(approved).toMatchObject({ status: 'approved', reviewedBy: approver.id, records: [{ status: 'approved' }] });
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: legacy.recordId } })).status).toBe('approved');
    // Each step audited on the batch (the evidence attached first); its rows unchanged.
    const steps = await owner.auditLog.findMany({ where: { entity: 'fuel_batch', entityId: legacy.batchId }, orderBy: { createdAt: 'asc' } });
    expect(steps.map((s) => s.action)).toEqual(['attach', 'submit', 'review', 'approve']);
    expect((await owner.fuelRow.findUniqueOrThrow({ where: { id: legacy.rowId } })).state).toBe('assigned');
    const trail = ok(await http.call(approver.id, 'GET', `/fuel-batches/${legacy.batchId}/audit-trail`));
    expect(JSON.stringify(trail)).toContain('approve');
  }, 180_000);

  it('is returned by its approver, then withdrawn by its author: its record removed, its rows withdrawn and kept', async () => {
    const author = tenant.users.standardUser;
    const approver = tenant.users.superAdmin;
    const legacy = await legacyProviderBatch(owner, tenant, { source: 'shell', invoiceRef: '2025-03-2', litres: '250.5', day: 20, authorId: author.id });
    expect(ok(await http.call(author.id, 'GET', `/fuel-batches/${legacy.batchId}/rows`))).toMatchObject({ total: 1, rows: [{ litres: '250.5', state: 'assigned' }] });
    ok(await http.upload(author.id, '/evidence', pdf(Buffer.from('%PDF-1.4\n% synthetic\n'), 'dekont.pdf'), { fuelBatchId: legacy.batchId }), 201);
    const submitted = ok(await http.call(author.id, 'POST', `/fuel-batches/${legacy.batchId}/submit`, {}));
    // A return needs a reason.
    expect((await http.call(approver.id, 'POST', `/fuel-batches/${legacy.batchId}/reject`, { varianceReason: ' ', seenSubmittedAt: submitted.submittedAt })).status).toBe(400);
    const returned = ok(await http.call(approver.id, 'POST', `/fuel-batches/${legacy.batchId}/reject`, { varianceReason: 'Half-month total looks short', seenSubmittedAt: submitted.submittedAt }));
    expect(returned).toMatchObject({ status: 'rejected', reviewNote: 'Half-month total looks short' });
    // The approver may not withdraw the author's batch.
    expect((await http.call(approver.id, 'POST', `/fuel-batches/${legacy.batchId}/withdraw`, { reason: 'not mine' })).status).toBeGreaterThanOrEqual(400);
    const withdrawn = ok(await http.call(author.id, 'POST', `/fuel-batches/${legacy.batchId}/withdraw`, { reason: 'Re-entered by hand' }));
    expect(withdrawn).toMatchObject({ status: 'withdrawn', withdrawnBy: author.id, withdrawnReason: 'Re-entered by hand' });
    expect(await owner.activityRecord.count({ where: { id: legacy.recordId } })).toBe(0);
    expect(await owner.fuelRow.findUniqueOrThrow({ where: { id: legacy.rowId } })).toMatchObject({ state: 'withdrawn', withdrawnState: 'assigned', withdrawnBy: author.id });
    // Its rows still read, as withdrawn.
    expect(ok(await http.call(author.id, 'GET', `/fuel-batches/${legacy.batchId}/rows`))).toMatchObject({ total: 1, rows: [{ state: 'withdrawn' }] });
  }, 180_000);
});
