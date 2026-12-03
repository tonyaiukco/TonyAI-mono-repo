import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addMember, connectOwner, createRecord, createTenant, type Tenant } from '../../test/int/db';

describe('central work transfer period guard', () => {
  const db = connectOwner();
  let tenant: Tenant;
  beforeEach(async () => { tenant = await createTenant(); });
  afterEach(async () => {
    await db.workTransferCoverage.deleteMany({ where: { organisationId: tenant.organisationId } });
    await db.workTransferEvent.deleteMany({ where: { organisationId: tenant.organisationId } });
    await tenant.cleanup();
  });
  afterAll(() => db.$disconnect());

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
});
