import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { nodeDeletionPreview } from '../../src/organisation/node-deletion-preview';
import { connectOwner, createTenant, withRollback, type Tenant } from './db';

const owner = connectOwner();
let tenant: Tenant;
beforeAll(async () => { tenant = await createTenant(); });
afterAll(async () => { try { await tenant?.cleanup(); } finally { await owner.$disconnect(); } });

it('protects the declared location and leaves unreferenced locations and companies eligible during closure', async () => {
  await withRollback(owner, async tx => {
    const { organisationId, subsidiaryId } = tenant;
    const makeSite = (name: string) => tx.location.create({ data: { name, geographyCode: 'UK', subsidiaryId } });
    const declared = await makeSite('Declared site');
    await tx.location.update({ where: { id: declared.id }, data: {
      retiredBy: tenant.users.masterkey.id, retiredAt: new Date(), lastOperatingMonth: new Date('2026-03-01'),
    } });
    const earlier = await makeSite('Pre-existing unrelated site');
    const declaration = await tx.boundaryDeclaration.create({ data: { organisationId, reportingYear: 2026 } });
    await tx.boundaryDeclarationEntity.create({ data: { organisationId, declarationId: declaration.id, subsidiaryId,
      locationId: declared.id, locationKey: declared.id, firstMonth: 1, lastMonth: 12 } });
    await tx.boundaryDeclarationEntity.create({ data: { organisationId, declarationId: declaration.id, subsidiaryId,
      locationKey: '00000000-0000-0000-0000-000000000000', firstMonth: 1, lastMonth: 12, waterSelected: true } });
    const cellOnly = await makeSite('Site named only by a cell');
    const otherYear = await makeSite('Site declared for a different year');
    await tx.boundaryDeclarationCell.create({ data: { organisationId, declarationId: declaration.id, subsidiaryId,
      locationId: cellOnly.id, locationKey: cellOnly.id, category: 'fuel', applicability: 'included' } });
    const nextYear = await tx.boundaryDeclaration.create({ data: { organisationId, reportingYear: 2027 } });
    await tx.boundaryDeclarationEntity.create({ data: { organisationId, declarationId: nextYear.id, subsidiaryId,
      locationId: otherYear.id, locationKey: otherYear.id, firstMonth: 1, lastMonth: 12 } });
    const closure = await tx.reportingYearClosure.create({ data: { organisationId, scope: 'organisation', reportingYear: 2026,
      closedBy: tenant.users.masterkey.id, openKey: `${organisationId}:2026:organisation` } });
    const later = await makeSite('New unrelated site');
    const company = await tx.subsidiary.create({ data: { organisationId, parentId: subsidiaryId, legalName: 'Unrelated company', geographyCode: 'UK' } });
    const previewSite = (locationId: string) => nodeDeletionPreview(tx, { kind: 'location', organisationId, subsidiaryId, locationId }, null, true);
    expect((await previewSite(declared.id)).decision).toEqual({ allowed: false, reason: 'deletion_has_inventory', protected: ['closedYear'] });
    expect((await previewSite(cellOnly.id)).decision).toMatchObject({ allowed: false, protected: ['closedYear'] });
    for (const site of [earlier, later, otherYear]) expect((await previewSite(site.id)).decision).toEqual({ allowed: true });
    expect((await nodeDeletionPreview(tx, { kind: 'company', organisationId, subsidiaryId: company.id }, null, true)).decision).toEqual({ allowed: true });
    await tx.reportingYearClosure.update({ where: { id: closure.id }, data: { reopenedAt: new Date(), reopenedBy: tenant.users.masterkey.id, reopenReason: 'Fixture reopened', openKey: null } });
    expect((await previewSite(declared.id)).decision).toEqual({ allowed: true });
  });
});

it('retains the site of a historical decision after a draft move and deletion', async () => {
  await withRollback(owner, async tx => {
    const { organisationId, subsidiaryId } = tenant;
    const create = (name: string) => tx.location.create({ data: { name, geographyCode: 'UK', subsidiaryId } });
    const a = await create('Draft site');
    const b = await create('Reviewed site');
    const entityId = randomUUID();
    const entries = [
      { action: 'create', diff: { after: { subsidiaryId, locationId: a.id } } },
      { action: 'update', diff: { before: { locationId: a.id }, after: { locationId: b.id } } },
      { action: 'update', diff: { transition: { to: 'rejected' } } },
      { action: 'delete', diff: { before: { subsidiaryId, locationId: b.id } } },
    ];
    for (const [n, entry] of entries.entries()) {
      await tx.auditLog.create({ data: { ...entry, entityId, entity: 'activity_record', organisationId,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)), userId: tenant.users.masterkey.id } });
    }
    const preview = (locationId: string) => nodeDeletionPreview(tx, { kind: 'location', organisationId, subsidiaryId, locationId }, null, true);
    expect((await preview(a.id)).decision).toEqual({ allowed: true });
    expect((await preview(b.id)).decision).toEqual({ allowed: false, reason: 'deletion_has_inventory', protected: ['approvalDecision'] });
  });
});


it('attributes retained calculations to the location of the result, including a zero-valued repricing', async () => {
  await withRollback(owner, async tx => {
    const { organisationId, subsidiaryId } = tenant;
    const makeSite = (name: string) => tx.location.create({ data: { name, geographyCode: 'UK', subsidiaryId } });
    const original = await makeSite('Priced site');
    const moved = await makeSite('Unpriced site');
    const entityId = randomUUID();
    const events = [
      { action: 'create', diff: { after: { subsidiaryId, locationId: original.id } } },
      { action: 'reprice', diff: { before: { tCo2e: 0 }, after: { tCo2e: null } } },
      { action: 'update', diff: { before: { locationId: original.id }, after: { locationId: moved.id } } },
      { action: 'delete', diff: { before: { subsidiaryId, locationId: moved.id, calculation: { factorId: null, tCo2e: null } } } },
    ];
    for (const [i, event] of events.entries()) {
      await tx.auditLog.create({ data: { ...event, organisationId, entityId, entity: 'activity_record',
        createdAt: new Date(Date.UTC(2026, 1, 1, 0, i)), userId: tenant.users.masterkey.id } });
    }
    const preview = (locationId: string) => nodeDeletionPreview(tx, { kind: 'location', organisationId, subsidiaryId, locationId }, null, true);
    expect((await preview(original.id)).decision).toMatchObject({ allowed: false, protected: ['calculation'] });
    expect((await preview(moved.id)).decision).toEqual({ allowed: true });
  });
});


it('recognises a priced audit image at its own location and company', async () => {
  await withRollback(owner, async tx => {
    const { organisationId } = tenant;
    const { id: subsidiaryId } = await tx.subsidiary.create({
      data: { organisationId, parentId: tenant.subsidiaryId, legalName: 'Historical result only', geographyCode: 'UK' },
    });
    const priced = randomUUID();
    const unpriced = randomUUID();
    await tx.auditLog.create({ data: { organisationId, entity: 'activity_record', entityId: randomUUID(), action: 'update',
      diff: { before: { subsidiaryId, locationId: priced, calculation: { factorId: 'fixture-factor', tCo2e: 0 } },
        after: { subsidiaryId, locationId: unpriced, calculation: { factorId: '', tCo2e: 0 } } },
    } });
    const site = (locationId: string) => nodeDeletionPreview(tx, { kind: 'location', organisationId, subsidiaryId, locationId }, null, true);
    expect((await site(priced)).decision).toMatchObject({ protected: ['calculation'] });
    expect((await site(unpriced)).decision).toEqual({ allowed: true });
    expect((await nodeDeletionPreview(tx, { kind: 'company', organisationId, subsidiaryId }, null, true)).decision).toMatchObject({ protected: ['calculation'] });
  });
});
