import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addMember, attachEvidence, connect, connectOwner, createRecord, createTenant, type Tenant } from '../../test/int/db';

import { approversFor, assertRecordApprover, awaitingDecisionWhere } from '../activity-records/record-approver';
import { assertSingleEntryPeriod } from './record-entities';
import { BulkSubmitService } from '../bulk-upload/bulk-submit.service';
import { BulkPackageFormationService } from '../bulk-uploads/package-formation.service';
import { FuelBatchesService } from '../fuel-batches/fuel-batches.service';
import { randomUUID, createHash } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { AccessAdminService } from '../auth/access-admin.service';
import { reconcileHandovers } from './reconcile-handovers';
import { WorkHandoverController } from './handover.controller';
import { lifecycleServices, pdfFile } from '../../test/int/services';

const refusal = (status: number, code: string) => ({ status, response: { code } });

describe('central work transfer period guard', () => {
  const db = connectOwner();
  const runtime = connect(4);
  let tenant: Tenant;
  beforeEach(async () => { tenant = await createTenant(); });
  afterEach(() => tenant.cleanup());
  afterAll(async () => { await Promise.all([db.$disconnect(), runtime.$disconnect()]); });

  it.each(['draft', 'approved'] as const)('opens distinct March slots alongside a covered %s', async status => {
    const { organisationId, subsidiaryId } = tenant;
    const reporter = await addMember(db, tenant, 'standard_user');
    await db.userSubsidiaryAccess.create({ data: {
      userId: reporter.id, subsidiaryId, organisationId, kind: 'central_reporter',
      role: 'standard_user', categories: ['Electricity'],
    } });
    const site = (name: string) => db.location.create({ data: { subsidiaryId, name, geographyCode: 'UK' } });
    const ankara = await site('Ankara');
    const izmir = await site('Izmir');
    const central = await createRecord(db, tenant, {
      createdBy: reporter.id, locationId: ankara.id, periodValue: 'March', status,
    });
    const companyEntry = (locationId: string, periodValue = 'March') => createRecord(db, tenant, { locationId, periodValue });
    await expect(companyEntry(izmir.id)).rejects.toThrow(/TA026|single_entry_period_conflict/);
    await db.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id, kind: 'central_reporter' } });
    const scope = { organisationId, subsidiaryId, category: 'Electricity' };
    const transfer = await db.workTransferEvent.create({ data: {
      ...scope, entryParty: 'company_user', generation: 1, reason: 'withdrawal',
    } });
    await db.workTransferCoverage.create({ data: { organisationId, subsidiaryId, transferId: transfer.id, recordId: central.id } });
    await expect(companyEntry(izmir.id)).resolves.toMatchObject({ entryParty: 'company_user' });
    await expect(companyEntry(ankara.id)).rejects.toMatchObject({ code: 'P2002' });
    if (status === 'draft') {
      const third = await site('Bursa');
      await createRecord(db, tenant, { locationId: izmir.id, periodValue: 'April' });
      await expect(db.activityRecord.update({ where: { id: central.id }, data: { locationId: third.id, periodValue: 'April' } }))
        .resolves.toMatchObject({ id: central.id, entryParty: 'central_reporter' });
    }
    await db.userSubsidiaryAccess.create({ data: { userId: reporter.id, subsidiaryId, organisationId,
      role: 'standard_user', categories: ['Electricity'], kind: 'central_reporter' } });
    await expect(companyEntry((await site('Samsun')).id, status === 'draft' ? 'April' : 'March')).rejects.toThrow(/TA026|single_entry_period_conflict/);
    await db.workTransferEvent.create({ data: {
      ...scope, entryParty: 'central_reporter', generation: 2, reason: 'regrant',
    } });
    await expect(companyEntry((await site('Adana')).id, status === 'draft' ? 'April' : 'March')).rejects.toThrow(/TA026|single_entry_period_conflict/);

  });
  it.each(['old replica withdrawal', 'new generation alone'])('ends prior coverage on a new authority generation: %s', async scenario => {
    const { organisationId, subsidiaryId } = tenant;
    const reporter = await addMember(db, tenant, 'standard_user');
    const grant = { userId: reporter.id, organisationId, subsidiaryId, kind: 'central_reporter',
      role: 'standard_user' as const, categories: ['Electricity'] };
    await db.userSubsidiaryAccess.create({ data: grant });
    const record = await createRecord(db, tenant, { createdBy: reporter.id });
    await db.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id } });
    const scope = { organisationId, subsidiaryId, category: 'Electricity' };
    const event = await db.workTransferEvent.create({ data: { ...scope, entryParty: 'company_user', generation: 1, reason: 'withdrawal' } });
    await db.workTransferCoverage.create({ data: { organisationId, subsidiaryId, recordId: record.id, transferId: event.id } });
    const authority = () => runtime.$queryRaw<{ transferred: boolean }[]>`SELECT public.central_record_transferred(
      ${record.id}::uuid, ${subsidiaryId}::uuid, 'Electricity') AS transferred`;
    expect(await authority()).toEqual([{ transferred: true }]);
    if (scenario === 'old replica withdrawal') await db.userSubsidiaryAccess.create({ data: grant });
    await db.workTransferEvent.create({ data: { ...scope, entryParty: 'central_reporter', generation: 2, reason: 'regrant' } });
    if (scenario === 'old replica withdrawal') await db.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id } });
    expect(await authority()).toEqual([{ transferred: false }]);
  });

  it.each([true, false])('rejects overlapping granularity and activity type at the covered site (named site: %s)', async named => {
    const { organisationId, subsidiaryId } = tenant;
    const central = await addMember(db, tenant, 'standard_user');
    const site = async (name: string) => (await db.location.create({ data: { subsidiaryId, name, geographyCode: 'UK' } })).id;
    const locationId = named ? await site('Ankara') : null;
    const other = await site('Izmir');
    const category = 'Fuel';
    await db.userSubsidiaryAccess.create({ data: { userId: central.id, organisationId, subsidiaryId,
      kind: 'central_reporter', role: 'standard_user', categories: [category] } });
    await createRecord(db, tenant, { locationId, createdBy: central.id, category, activityType: 'diesel', activityUnit: 'litres' });
    const audit = new AuditService(runtime);
    await new AccessAdminService(runtime, audit).setCentralReporterGrant(tenant.users.masterkey, central.id,
      { subsidiaryIds: [], categories: [], role: 'standard_user' });
    for (const [reportingPeriod, periodValue] of [['quarterly', 'Q1'], ['annual', 'Annual'], ['monthly', 'January']] as const) {
      const data = { subsidiaryId, category, locationId, reportingYear: 2026, reportingPeriod, periodValue,
        activityType: 'petrol', activityValue: 100, activityUnit: 'litres' } as const;
      await expect(createRecord(db, tenant, data)).rejects.toThrow(/TA026/);
      await expect(assertSingleEntryPeriod(runtime, 'company_user', data)).rejects.toMatchObject(refusal(409, 'single_entry_period_conflict'));
      await expect(lifecycleServices(runtime).records.create(tenant.users.standardUser, data)).rejects.toMatchObject(refusal(409, 'single_entry_period_conflict'));
      await expect(createRecord(db, tenant, { ...data, locationId: other })).resolves.toMatchObject({ locationId: other });
    }
  });

  it('routes a delegated submission by its sender and excludes both participants from independent decisions', async () => {
    const { subsidiaryId, users } = tenant;
    const { standardUser, superAdmin, masterkey } = users;
    const queue = async (user: typeof masterkey, id: string) =>
      db.activityRecord.count({ where: { id, AND: [(await awaitingDecisionWhere(runtime, user))!] } });
    const independent = await addMember(db, tenant, 'super_admin', { grants: [subsidiaryId] });
    const bySupervisor = await createRecord(db, tenant, { createdBy: standardUser.id, submittedBy: superAdmin.id, status: 'submitted' });
    expect((await approversFor(runtime, [bySupervisor])).get(bySupervisor.id)).toBe('masterkey');
    await expect(assertRecordApprover(runtime, superAdmin, bySupervisor, 'approve')).rejects.toMatchObject(refusal(403, 'self_approval_forbidden'));
    await expect(assertRecordApprover(runtime, independent, bySupervisor, 'reject')).rejects.toMatchObject(refusal(403, 'not_record_approver'));
    expect(await queue(independent, bySupervisor.id)).toBe(0);
    const byOperator = await createRecord(db, tenant, { createdBy: superAdmin.id, submittedBy: standardUser.id, periodValue: 'April', status: 'submitted' });
    expect(await assertRecordApprover(runtime, independent, byOperator, 'reject')).toBe('super_admin');
    await expect(assertRecordApprover(runtime, superAdmin, byOperator, 'review')).rejects.toMatchObject(refusal(403, 'self_review_forbidden'));
    expect(await queue(superAdmin, byOperator.id)).toBe(0);
    expect(await queue(independent, byOperator.id)).toBe(1);
    await db.userSubsidiaryAccess.deleteMany({ where: { userId: independent.id, subsidiaryId } });
    expect((await approversFor(runtime, [byOperator])).get(byOperator.id)).toBe('masterkey');
    await expect(assertRecordApprover(runtime, superAdmin, byOperator, 'reject')).rejects.toMatchObject(refusal(403, 'not_record_approver'));
    expect(await queue(superAdmin, byOperator.id)).toBe(0);
    expect(await queue(masterkey, byOperator.id)).toBe(1);
    expect(await assertRecordApprover(runtime, masterkey, byOperator, 'approve')).toBe('masterkey');
  });

  it.each(['online', 'historical'])('returns an in-flight March Mobile Combustion package to one eligible operator (%s withdrawal)', async mode => {
    const category = 'Mobile Combustion';
    const { organisationId, subsidiaryId } = tenant;
    await db.subsidiary.update({ where: { id: subsidiaryId }, data: { geographyCode: 'TR' } });
    const person = await addMember(db, tenant, 'standard_user');
    const reporter = { ...person, membership: { kind: 'central_reporter' as const }, accessibleSubsidiaryIds: [subsidiaryId],
      categoryGrants: { [subsidiaryId]: [category] }, grantKinds: { [subsidiaryId]: 'central_reporter' as const } } as typeof person;
    await db.userSubsidiaryAccess.create({ data: { organisationId, subsidiaryId, userId: reporter.id,
      role: 'standard_user', categories: [category], kind: 'central_reporter' } });
    const upload = randomUUID();
    await db.importBatch.create({
      data: {
        id: upload, organisationId: tenant.organisationId, uploadedBy: reporter.id, subsidiaryIds: [], fileName: 'fixture.xlsx',
        fileFormat: 'xlsx', sizeBytes: 1, sha256: createHash('sha256').update(upload).digest('hex'),
        storagePath: `${tenant.organisationId}/${upload}/source.xlsx`, totalRows: 1, source: 'bulk', state: 'sent', category,
      },
    });
    await db.bulkRow.create({
      data: {
        organisationId: tenant.organisationId, importBatchId: upload, category, uploadedBy: reporter.id, rowNumber: 2,
        subsidiaryId: tenant.subsidiaryId, locationId: null, state: 'staged', periodKind: 'monthly', year: 2025, month: 3,
        quantity: '100', fields: { plate: '34RP001', fuel: 'diesel', usage: 'on_road', product: 'MOTORIN' },
        dedupeDigest: createHash('sha256').update(`${upload}|fixture`).digest('hex'),
      },
    });
    const audit = new AuditService(runtime);
    const { records, evidence } = lifecycleServices(runtime);
    const packages = new FuelBatchesService(runtime, audit, records, evidence);
    const formation = new BulkPackageFormationService(runtime, audit, records);
    await formation.formPackages(reporter, upload);
    const batch = await db.fuelBatch.findFirstOrThrow({ where: { importBatchId: upload } });
    const record = await db.activityRecord.findFirstOrThrow({ where: { fuelBatchId: batch.id } });
    expect(record.entryParty).toBe('central_reporter');
    await attachEvidence(db, tenant, [record.id]);
    const first = await packages.submit(reporter, batch.id);
    const admin = tenant.users.masterkey;
    const controller = new WorkHandoverController(runtime, audit);
    if (mode === 'online') {
      await new AccessAdminService(runtime, audit).setCentralReporterGrant(admin, reporter.id, { role: 'standard_user', categories: [], subsidiaryIds: [] });
    } else {
      await db.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id, kind: 'central_reporter' } });
      await audit.record(admin, { action: 'delete', entity: 'subsidiary_access', entityId: reporter.id,
        diff: { kind: 'central_reporter', subsidiaryId, categories: [category] } });
      const snapshot = () => db.activityRecord.findUnique({ where: { id: record.id }, include: { evidenceLinks: { include: { evidence: true } } } });
      const original = await snapshot();
      const reconcile = () => runtime.$transaction(tx => reconcileHandovers(tx, audit, organisationId, true));
      expect(await reconcile()).toMatchObject({ events: 1, items: 1, covered: 1, ambiguous: [] });
      expect(await reconcile()).toMatchObject({ events: 0, items: 0, covered: 0, ambiguous: [] });
      expect(await snapshot()).toEqual(original);
    }
    expect((await controller.pending(admin, {})).items).toEqual([]);
    await packages.reject(tenant.users.superAdmin, batch.id, 'Please attach the corrected invoice', first.submittedAt);
    const [item] = (await controller.pending(admin, {})).items;
    expect(item.target).toEqual({ kind: 'package', id: batch.id });
    const operator = tenant.users.standardUser;
    const children = () => db.activityRecord.findMany({ where: { fuelBatchId: batch.id }, include: { evidenceLinks: true } });
    const before = await children();
    await controller.assign(admin, item.id, { recipientId: operator.id, revision: item.revision });
    expect(await children()).toEqual(before);
    const closed = await db.periodLock.create({ data: { subsidiaryId, reportingYear: record.reportingYear,
      reportingPeriod: record.reportingPeriod, periodValue: record.periodValue, lockedBy: admin.id } });
    await expect(packages.submit(operator, batch.id)).rejects.toMatchObject(refusal(409, 'period_locked'));
    expect(await children()).toEqual(before);
    await db.periodLock.delete({ where: { id: closed.id } });
    await evidence.uploadForFuelBatch(operator, batch.id, pdfFile());
    const sent = await packages.submit(operator, batch.id);
    expect(sent).toMatchObject({ id: batch.id, createdBy: reporter.id, submittedBy: operator.id, submissionCount: 2 });
    const approved = await packages.approve(tenant.users.superAdmin, batch.id, sent.submittedAt);
    expect(approved.status).toBe('approved');
    expect((await children())[0]).toMatchObject({ id: record.id, status: 'approved', submittedBy: operator.id });
  });

  it('reconciles a documented historical withdrawal once and reports an unsupported one', async () => {
    const { organisationId, subsidiaryId } = tenant;
    const reporter = await addMember(db, tenant, 'standard_user');
    await db.userSubsidiaryAccess.create({ data: {
      userId: reporter.id, organisationId, subsidiaryId, kind: 'central_reporter',
      role: 'standard_user', categories: ['Electricity', 'Water'],
    } });
    const known = await createRecord(db, tenant, { createdBy: reporter.id });
    const unknown = await createRecord(db, tenant, { createdBy: reporter.id, category: 'Water', activityUnit: 'm3' });
    await attachEvidence(db, tenant, [known.id]);
    const snapshot = async () => db.activityRecord.findMany({ where: { subsidiaryId }, include: { evidenceLinks: true }, orderBy: { id: 'asc' } });
    const before = await snapshot();
    const audit = new AuditService(runtime);
    await db.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id, kind: 'central_reporter' } });
    await audit.record(tenant.users.masterkey, { action: 'delete', entity: 'subsidiary_access', entityId: reporter.id,
      diff: { subsidiaryId, kind: 'central_reporter', categories: ['Electricity'] } });
    const reconcile = (apply: boolean) => runtime.$transaction(tx => reconcileHandovers(tx, audit, organisationId, apply));
    const expected = { covered: 1, items: 1, events: 1, ambiguous: [unknown.id] };
    expect(await reconcile(false)).toEqual(expected);
    expect(await reconcile(true)).toEqual(expected);
    const audits = await db.auditLog.count({ where: { organisationId } });
    expect(await reconcile(true)).toEqual({ covered: 0, items: 0, events: 0, ambiguous: [unknown.id] });
    expect(await db.auditLog.count({ where: { organisationId } })).toBe(audits);
    expect(await snapshot()).toEqual(before);
  });

  it('serialises competing assignments, scopes recipients to the tenant', async () => {
    const { organisationId, subsidiaryId } = tenant;
    const reporter = await addMember(db, tenant, 'standard_user');
    await db.userSubsidiaryAccess.create({ data: {
      userId: reporter.id, organisationId, subsidiaryId, kind: 'central_reporter',
      role: 'standard_user', categories: ['Electricity'],
    } });
    const draft = await createRecord(db, tenant, { createdBy: reporter.id, periodValue: 'March' });
    const nextDraft = await createRecord(db, tenant, { createdBy: reporter.id, periodValue: 'April' });
    const audit = new AuditService(runtime);
    const controller = new WorkHandoverController(runtime, audit);
    const admin = tenant.users.masterkey;
    const secondAdmin = await addMember(db, tenant, 'masterkey');
    const colleague = await addMember(db, tenant, 'standard_user', { grants: [subsidiaryId] });
    const foreign = await createTenant();
    try {
      await new AccessAdminService(runtime, audit).setCentralReporterGrant(admin, reporter.id, {
        role: 'standard_user', categories: [], subsidiaryIds: [],
        assignments: [{ target: { kind: 'record', id: draft.id }, recipientId: foreign.users.standardUser.id }],
      });
      const first = await controller.pending(admin, { limit: 1 });
      const second = await controller.pending(admin, { limit: 1, cursor: first.nextCursor! });
      expect(second.nextCursor).toBeNull();
      const items = [...first.items, ...second.items];
      expect(items.map(i => i.target.id).sort()).toEqual([draft.id, nextDraft.id].sort());
      const item = items.find(i => i.target.id === draft.id)!;
      const limited = await addMember(db, tenant, 'standard_user', { grants: [subsidiaryId], categories: ['Water'] });
      for (const person of [tenant.users.auditor, tenant.users.superAdmin, limited]) {
        await expect(controller.assign(admin, item.id, { revision: item.revision, recipientId: person.id }))
          .rejects.toMatchObject(refusal(409, 'handover_recipient_ineligible'));
      }
      expect(await db.workHandoverItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ revision: item.revision, assigneeId: null });
      const closed = await db.periodLock.create({ data: { subsidiaryId, reportingYear: draft.reportingYear,
        reportingPeriod: draft.reportingPeriod, periodValue: draft.periodValue, lockedBy: admin.id } });
      await expect(controller.assign(admin, item.id, { recipientId: colleague.id, revision: item.revision }))
        .rejects.toMatchObject(refusal(404, 'record_not_found'));
      await db.periodLock.delete({ where: { id: closed.id } });
      const page = await controller.eligible(admin, item.id, { limit: 1 });
      expect(page.nextCursor).toBeTruthy();
      const following = await controller.eligible(admin, item.id, { limit: 1, cursor: page.nextCursor! });
      expect(following.items[0].id).not.toBe(page.items[0].id);
      expect((await controller.pending(foreign.users.masterkey, {})).items).toEqual([]);
      const input = { recipientId: colleague.id, revision: item.revision };
      await expect(controller.assign(foreign.users.masterkey, item.id, input)).rejects.toMatchObject({ status: 404 });
      await expect(controller.assign(colleague, item.id, input)).rejects.toMatchObject({ status: 403 });
      const results = await Promise.allSettled([
        controller.assign(admin, item.id, input),
        controller.assign(secondAdmin, item.id, { ...input, recipientId: tenant.users.standardUser.id }),
      ]);
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    } finally {
      await foreign.cleanup();
    }
  });

  it('previews partial withdrawal, keeps remaining coverage central, and clears a lost assignment', async () => {
    const { organisationId, subsidiaryId } = tenant;
    const grants = async (categories: string[]) => {
      const person = await addMember(db, tenant, 'standard_user');
      await db.userSubsidiaryAccess.create({ data: { userId: person.id, organisationId, subsidiaryId,
        role: 'standard_user', kind: 'central_reporter', categories } });
      return person;
    };
    const original = await grants(['Electricity', 'Water']);
    const remaining = await grants(['Electricity']);
    const draft = await createRecord(db, tenant, { createdBy: original.id });
    const admin = tenant.users.masterkey;
    const operator = tenant.users.standardUser;
    const access = new AccessAdminService(runtime, new AuditService(runtime));
    const controller = new WorkHandoverController(runtime, new AuditService(runtime));
    const water = { categories: ['Water' as const], subsidiaryIds: [subsidiaryId], role: 'standard_user' as const };
    const input = { action: 'replace_grant' as const, grant: water };
    const impact = await controller.impact(admin, original.id, input);
    expect(impact.scopes).toMatchObject([{ category: 'Electricity', entryParty: 'central_reporter' }]);
    expect(impact.items[0].recipients.map(p => p.id)).toEqual([remaining.id]);
    await access.setCentralReporterGrant(admin, original.id, { ...water, assignments: [{ target: { id: draft.id, kind: 'record' }, recipientId: remaining.id }] });
    expect(await db.workHandoverItem.findUnique({ where: { recordId: draft.id } })).toMatchObject({ assigneeId: remaining.id });
    const changed = await access.disableMember(admin, remaining.id);
    expect(changed.handover?.scopes).toMatchObject([{ entryParty: 'company_user' }]);
    const [pending] = (await controller.pending(admin, {})).items;
    expect(pending.target.id).toBe(draft.id);
    await access.enableMember(admin, remaining.id);
    expect(await db.userSubsidiaryAccess.count({ where: { userId: remaining.id, kind: 'central_reporter' } })).toBe(0);
    await controller.assign(admin, pending.id, { recipientId: operator.id, revision: pending.revision });
    // Pause the access transaction after its audit insert while it still owns the profile.
    let reached!: () => void;
    let release!: () => void;
    const locked = new Promise<void>(resolve => { reached = resolve; });
    const finish = new Promise<void>(resolve => { release = resolve; });
    const gatedAudit = new AuditService(runtime);
    const insert = gatedAudit.record.bind(gatedAudit);
    vi.spyOn(gatedAudit, 'record').mockImplementation(async (...args) => {
      await insert(...args);
      reached();
      await finish;
    });
    const withdrawal = new AccessAdminService(runtime, gatedAudit).replaceSubsidiaryAccess(admin, operator.id,
      [{ subsidiaryId, role: 'standard_user', categories: ['Water'] }]);
    await locked;
    const attempted = lifecycleServices(runtime).records.update(operator, draft.id, { activityValue: 4321 });
    const refused = expect(attempted).rejects.toMatchObject(refusal(409, 'record_changed'));
    try {
      await vi.waitFor(async () => {
        const [wait] = await db.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND usename = 'tonyai_runtime') AS waiting`;
        expect(wait.waiting).toBe(true);
      }, { timeout: 2000, interval: 15 });
    } finally { release(); }
    await withdrawal;
    await refused;
    expect((await db.activityRecord.findUniqueOrThrow({ where: { id: draft.id } })).activityValue).not.toBe(4321);
    expect((await controller.pending(admin, {})).items.map(i => i.id)).toContain(pending.id);
    await expect(lifecycleServices(runtime).records.update(operator, draft.id, { activityValue: 101 })).rejects.toMatchObject({ status: 403 });
  });

  it('lets the assigned company operator edit and submit the original record', async () => {
    const { organisationId, subsidiaryId } = tenant;
    const original = await addMember(db, tenant, 'standard_user');
    await db.userSubsidiaryAccess.create({ data: {
      userId: original.id, organisationId, subsidiaryId, kind: 'central_reporter',
      role: 'standard_user', categories: ['Electricity'],
    } });
    const ankara = await db.location.create({ data: { name: 'Ankara', subsidiaryId, geographyCode: 'UK' } });
    const izmir = await db.location.create({ data: { name: 'Izmir', subsidiaryId, geographyCode: 'UK' } });
    const central = await createRecord(db, tenant, { createdBy: original.id, locationId: ankara.id, periodValue: 'March' }, { priced: true });
    await attachEvidence(db, tenant, [central.id]);
    const audit = new AuditService(runtime);
    const controller = new WorkHandoverController(runtime, audit);
    const access = new AccessAdminService(runtime, audit);
    const admin = tenant.users.masterkey;
    await access.replaceSubsidiaryAccess(admin, original.id, [{ subsidiaryId, role: 'standard_user', categories: ['Electricity'] }]);
    const formerAuthor = { ...original, accessibleSubsidiaryIds: [subsidiaryId], categoryGrants: { [subsidiaryId]: ['Electricity' as const] },
      membership: { kind: 'company' as const, subsidiaryId } };
    const result = await access.setCentralReporterGrant(admin, original.id, { role: 'standard_user', categories: [], subsidiaryIds: [] });
    expect(result.scopes).toMatchObject([{ entryParty: 'company_user', editableRecords: 1 }]);
    const pending = await controller.pending(admin, {});
    const item = pending.items.find(i => i.target.id === central.id)!;
    expect(item.assigneeId).toBeNull();
    const { records, evidence } = lifecycleServices(runtime);
    const operator = tenant.users.standardUser;
    await expect(records.update(formerAuthor, central.id, { activityValue: 500 })).rejects.toMatchObject({ status: 403 });
    await expect(records.remove(formerAuthor, central.id)).rejects.toMatchObject({ status: 403 });
    await expect(records.update(operator, central.id, { activityValue: 101 })).rejects.toMatchObject({ status: 403 });
    const colleague = await addMember(db, tenant, 'standard_user', { grants: [subsidiaryId] });

    const company = await records.create(operator, {
      subsidiaryId, locationId: izmir.id, category: 'Electricity', activityValue: 100, activityUnit: 'kWh',
      reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'March',
    });
    await attachEvidence(db, tenant, [company.id]);
    await records.submit(operator, company.id);
    const before = await db.activityRecord.findMany({ where: { subsidiaryId }, orderBy: { id: 'asc' } });
    await controller.assign(admin, item.id, { recipientId: operator.id, revision: item.revision });
    expect(await db.activityRecord.findMany({ where: { subsidiaryId }, orderBy: { id: 'asc' } })).toEqual(before);
    const audits = await db.auditLog.count({ where: { organisationId } });
    await controller.assign(admin, item.id, { recipientId: operator.id, revision: item.revision });
    expect(await db.auditLog.count({ where: { organisationId } })).toBe(audits);
    for (const viewer of [colleague, formerAuthor]) {
      expect((await records.get(viewer, central.id)).canCompleteHandover).toBe(false);
      await expect(records.update(viewer, central.id, { activityValue: 110 })).rejects.toMatchObject(refusal(403, 'record_author_forbidden'));
      const link = await db.activityRecordEvidence.findFirstOrThrow({ where: { activityRecordId: central.id } });
      await expect(evidence.remove(viewer, link.evidenceId)).rejects.toMatchObject(refusal(403, 'record_author_forbidden'));
      await expect(evidence.upload(viewer, central.id, pdfFile())).rejects.toMatchObject(refusal(403, 'record_author_forbidden'));
    }
    expect((await records.get(operator, central.id)).canCompleteHandover).toBe(true);
    const temporaryFile = await evidence.upload(operator, central.id, pdfFile());
    await evidence.remove(operator, temporaryFile.id);
    const own = await createRecord(db, tenant, { createdBy: colleague.id, periodValue: 'December', category: 'Water', activityUnit: 'm3' });
    await expect(evidence.uploadForRecords(colleague, [own.id, central.id], pdfFile())).rejects.toMatchObject(refusal(400, 'evidence_records_refused'));
    const shared = await attachEvidence(db, tenant, [own.id, central.id]);
    await expect(evidence.remove(colleague, shared.id)).rejects.toMatchObject(refusal(409, 'evidence_backs_locked_records'));
    await db.activityRecordEvidence.deleteMany({ where: { evidenceId: shared.id } });
    const otherSite = await db.location.create({ data: { name: 'Bursa', subsidiaryId, geographyCode: 'UK' } });
    const closedPeriod = await db.periodLock.create({ data: { subsidiaryId, reportingYear: 2026,
      reportingPeriod: 'monthly', periodValue: 'May', lockedBy: admin.id } });
    await expect(records.update(operator, central.id, { locationId: otherSite.id, periodValue: 'May' })).rejects.toMatchObject({ status: 409 });
    await db.periodLock.delete({ where: { id: closedPeriod.id } });
    await records.update(operator, central.id, { locationId: otherSite.id, periodValue: 'April' });
    const edited = await records.update(operator, central.id, { locationId: ankara.id, periodValue: 'March', activityValue: 101 });
    expect(edited).toMatchObject({ id: central.id, createdBy: original.id, status: 'draft' });
    await expect(records.update(operator, central.id, { category: 'Water', activityUnit: 'm3' })).rejects.toMatchObject(refusal(403, 'record_author_forbidden'));
    await evidence.upload(operator, central.id, pdfFile());
    expect(await db.activityRecordEvidence.count({ where: { activityRecordId: central.id } })).toBe(2);
    const bulk = await new BulkSubmitService(runtime, records, audit).submitIds(operator, [central.id]);
    expect(bulk.submitted).toHaveLength(1);
    expect((await records.recall(operator, central.id)).status).toBe('draft');
    const sent = await records.submit(operator, central.id);
    expect(sent).toMatchObject({ id: central.id, createdBy: original.id, submittedBy: operator.id, status: 'submitted' });
    const reviewed = await records.approve(tenant.users.superAdmin, central.id, sent.submittedAt);
    expect(reviewed.status).toBe('approved');
    const regrant = { role: 'standard_user' as const, subsidiaryIds: [subsidiaryId], categories: ['Electricity' as const] };
    const impact = await controller.impact(admin, original.id, { action: 'replace_grant', grant: regrant });
    expect(impact.scopes).toMatchObject([{ category: 'Electricity', existingCompanyRecords: 1 }]);
    await access.replaceSubsidiaryAccess(admin, original.id, []);
    await access.setCentralReporterGrant(admin, original.id, regrant);
    await expect(createRecord(db, tenant, { createdBy: original.id, locationId: otherSite.id, periodValue: 'March' })).rejects.toThrow(/TA026|single_entry_period_conflict/);
  });

  it('returns assigned work to the queue on regrant and follows current categories on reads', async () => {
    const { organisationId, subsidiaryId, users } = tenant;
    const reporter = await addMember(db, tenant, 'standard_user');
    const audit = new AuditService(runtime);
    const controller = new WorkHandoverController(runtime, audit);
    const access = new AccessAdminService(runtime, audit);
    const grant = { subsidiaryIds: [subsidiaryId], categories: ['Electricity' as const], role: 'standard_user' as const };
    await access.setCentralReporterGrant(users.masterkey, reporter.id, grant);
    const draft = await createRecord(db, tenant, { createdBy: reporter.id }, { priced: true });
    await access.setCentralReporterGrant(users.masterkey, reporter.id, { ...grant, subsidiaryIds: [], categories: [] });
    const [item] = (await controller.pending(users.masterkey, {})).items;
    const operator = users.standardUser;
    await controller.assign(users.masterkey, item.id, { recipientId: operator.id, revision: item.revision });
    const where = { organisationId, subsidiaryId, userId: operator.id, kind: 'assigned' };
    expect((await controller.assigned(operator, {})).items.map(i => i.id)).toContain(item.id);
    // Old writers may have narrowed a membership without clearing the assignment.
    await db.userSubsidiaryAccess.updateMany({ where, data: { categories: ['Water'] } });
    expect((await controller.assigned(operator, {})).items).toEqual([]);
    await db.userSubsidiaryAccess.updateMany({ where, data: { categories: ['Electricity'] } });
    const records = lifecycleServices(runtime).records;
    const closed = { ...operator, closedCategories: { [subsidiaryId]: ['Electricity' as const] } };
    expect((await records.get(closed, draft.id)).canCompleteHandover).toBe(false);
    await access.setCentralReporterGrant(users.masterkey, reporter.id, grant);
    expect((await controller.pending(users.masterkey, {})).items).toEqual([expect.objectContaining({ id: item.id, assigneeId: null })]);
    await expect(records.update(operator, draft.id, { activityValue: 110 })).rejects.toMatchObject(refusal(403, 'record_author_forbidden'));
    await expect(records.submit(operator, draft.id)).rejects.toMatchObject(refusal(403, 'record_author_forbidden'));
    await expect(createRecord(db, tenant, { createdBy: reporter.id, periodValue: 'April' })).resolves.toMatchObject({ entryParty: 'central_reporter' });
  });

});
