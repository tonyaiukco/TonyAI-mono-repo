import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addMember, attachEvidence, connect, connectOwner, createRecord, createTenant, type Tenant } from '../../test/int/db';

import { AuditService } from '../audit/audit.service';
import { AccessAdminService } from '../auth/access-admin.service';
import { reconcileHandovers } from './reconcile-handovers';
import { WorkHandoverController } from './handover.controller';
import { lifecycleServices, pdfFile } from '../../test/int/services';

describe('central work transfer period guard', () => {
  const db = connectOwner();
  const runtime = connect();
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
    await db.workTransferEvent.create({ data: {
      ...scope, entryParty: 'central_reporter', generation: 2, reason: 'regrant',
    } });
    await expect(companyEntry((await site('Adana')).id, status === 'draft' ? 'April' : 'March')).rejects.toThrow(/TA026|single_entry_period_conflict/);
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
      const [item] = (await controller.pending(admin, {})).items;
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
    const result = await access.setCentralReporterGrant(admin, original.id, { role: 'standard_user', categories: [], subsidiaryIds: [] });
    expect(result.scopes).toMatchObject([{ entryParty: 'company_user', editableRecords: 1 }]);
    const pending = await controller.pending(admin, {});
    const item = pending.items.find(i => i.target.id === central.id)!;
    expect(item.assigneeId).toBeNull();
    const { records, evidence } = lifecycleServices(runtime);
    const operator = tenant.users.standardUser;
    await expect(records.update(operator, central.id, { activityValue: 101 })).rejects.toMatchObject({ status: 403 });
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
    const edited = await records.update(operator, central.id, { activityValue: 101 });
    expect(edited).toMatchObject({ id: central.id, createdBy: original.id, status: 'draft' });
    await expect(records.update(operator, central.id, { category: 'Water' })).rejects.toBeDefined();
    await evidence.upload(operator, central.id, pdfFile());
    expect(await db.activityRecordEvidence.count({ where: { activityRecordId: central.id } })).toBe(2);
    const sent = await records.submit(operator, central.id);
    expect(sent).toMatchObject({ id: central.id, createdBy: original.id, submittedBy: operator.id, status: 'submitted' });
    const reviewed = await records.approve(tenant.users.superAdmin, central.id, sent.submittedAt);
    expect(reviewed.status).toBe('approved');
  });

});
