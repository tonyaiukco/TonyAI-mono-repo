import { declareEntryCategories } from './entry-declaration-fixture';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserRole } from '@tonyai/db';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { addMember, attachEvidence, connectOwner, createTenant, type Tenant } from './db';
import { formedBatchRecord } from './fuel-batch-fixture';
import { startHttpApp, type HttpApp } from './http-app';
import { loadTrReleases } from './tr-releases';

let http: HttpApp;
let owner: PrismaService;
let tenant: Tenant;

beforeAll(async () => {
  await loadTrReleases();
  http = await startHttpApp();
  owner = connectOwner(2);
}, 120_000);
beforeEach(async () => {
  tenant = await createTenant();
  await declareEntryCategories(owner, tenant, [2025], ['Mobile Combustion']);
  await owner.subsidiary.update({ where: { id: tenant.subsidiaryId }, data: { geographyCode: 'TR' } });
});
afterEach(async () => { await tenant?.cleanup(); });
afterAll(async () => { await http?.close(); await owner?.$disconnect(); });

describe('masterkey package decisions', () => {
  it.each(['approve', 'reject', 'compete', 'sole'] as const)('%s resolves the same package in every masterkey queue', async mode => {
    const author = tenant.users.masterkey;
    const reviewer = mode === 'sole' ? author : await addMember(owner, tenant, UserRole.masterkey);
    const { batchId, recordId } = await formedBatchRecord(owner, tenant);
    await attachEvidence(owner, tenant, [recordId]);
    const route = '/fuel-batches/' + batchId;
    const submitted = await http.call(author.id, 'POST', route + '/submit', { varianceReason: 'Verified against the invoice' });
    expect(submitted.json, submitted.text).toMatchObject({ status: 'submitted' });
    const body = { seenSubmittedAt: submitted.json.submittedAt };
    async function checkQueues(present: boolean) {
      for (const id of new Set([author.id, reviewer.id])) {
        const res = await http.call(id, 'GET', '/fuel-batches?queue=masterkey&awaitingMyDecision=true');
        expect(res.status, res.text).toBe(200);
        expect(res.json.some((row: { id: string }) => row.id === batchId)).toBe(present);
      }
    }
    await checkQueues(true);
    const approve = () => http.call(author.id, 'POST', route + '/approve', body);
    const reject = () => http.call(reviewer.id, 'POST', route + '/reject', { ...body, varianceReason: 'Check invoice quantity' });
    const decisions = mode === 'compete' ? await Promise.all([approve(), reject()]) : [await (mode === 'reject' ? reject() : approve())];
    const winners = decisions.filter(res => res.status >= 200 && res.status < 300);
    expect(winners, JSON.stringify(decisions.map(r => [r.status, r.json.code]))).toHaveLength(1);
    if (mode === 'compete') expect(decisions.find(res => res.status === 409)?.json.code).toBe('record_changed');
    await checkQueues(false);
    const final = await owner.fuelBatch.findUniqueOrThrow({ where: { id: batchId } });
    const action = final.status === 'approved' ? 'self_approve' : 'reject';
    expect(winners[0]!.json.status).toBe(final.status);
    const audit = await owner.auditLog.findMany({ where: { entity: 'fuel_batch', entityId: batchId, action: { in: ['self_approve', 'approve', 'reject'] } } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action, userId: final.status === 'approved' ? author.id : reviewer.id });
    if (action === 'self_approve') {
      const page = await http.call(tenant.users.auditor.id, 'GET', '/audit?entity=fuel_batch&action=self_approve');
      expect(page.status, page.text).toBe(200);
      expect(page.json.items).toEqual(expect.arrayContaining([expect.objectContaining({ entityId: batchId, action })]));
    }
  });
});

it('routes a submitted central-reporter package and its member to one ancestor, then decides with writing disabled', async () => {
  const target = tenant.otherSubsidiaryId;
  const root = tenant.subsidiaryId;
  const author = tenant.users.standardUser;
  await owner.subsidiary.update({ where: { id: target }, data: { geographyCode: 'TR' } });
  await owner.userSubsidiaryAccess.create({ data: {
    organisationId: tenant.organisationId, userId: author.id, subsidiaryId: target,
    kind: 'central_reporter', role: 'standard_user', categories: ['Mobile Combustion'],
  } });
  const actor = { ...author, membership: { kind: 'central_reporter' as const }, accessibleSubsidiaryIds: [target] };
  const fixture = { ...tenant, subsidiaryId: target };
  const { batchId, recordId } = await formedBatchRecord(owner, fixture, actor);
  await attachEvidence(owner, fixture, [recordId]);
  const route = '/fuel-batches/' + batchId;
  try {
    vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'true');
    const sent = await http.call(author.id, 'POST', route + '/submit', { varianceReason: 'Verified against the invoice' }, 'central_reporter');
    expect(sent.json, sent.text).toMatchObject({ status: 'submitted' });
    const batch = await owner.reviewAssignment.findFirstOrThrow({ where: { fuelBatchId: batchId, subject: 'package' } });
    const member = await owner.reviewAssignment.findFirstOrThrow({ where: { activityRecordId: recordId } });
    expect(batch).toMatchObject({ subsidiaryId: target, receivingSubsidiaryId: root, queue: 'company_super_admins' });
    expect(member).toMatchObject({ packageAssignmentId: batch.id, subsidiaryId: target, receivingSubsidiaryId: root, queue: batch.queue, reason: batch.reason });
    vi.stubEnv('REVIEW_ANCESTOR_ROUTING', 'false');
    const reviewer = tenant.users.superAdmin.id;
    const queue = await http.call(reviewer, 'GET', '/fuel-batches?awaitingMyDecision=true', undefined, root);
    expect(queue.json).toEqual(expect.arrayContaining([expect.objectContaining({ id: batchId })]));
    const approval = await http.call(reviewer, 'POST', route + '/approve', { seenSubmittedAt: sent.json.submittedAt }, root);
    expect(approval.json, approval.text).toMatchObject({ status: 'approved', subsidiaryId: target });
  } finally {
    vi.unstubAllEnvs();
  }
});
