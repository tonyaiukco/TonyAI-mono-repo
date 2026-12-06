import { expect, it } from 'vitest';
import { CalculationStaleError } from '../../src/activity-records/errors';
import { connect, connectOwner } from '../int/db';
import { lifecycleServices } from '../int/services';

/** Run only after comparing the retained rows in the disposable two-revision rehearsal. */
it('explicitly reprices the old writer’s open leakage record and preserves the approved calculation', async () => {
  const db = connectOwner();
  const runtime = connect();
  try {
    const where = { category: 'Fugitive Gas', reportingYear: 2025,
      subsidiary: { organisation: { legalName: { startsWith: 'Upgrade fixture org A ' } } } };
    const draft = await db.activityRecord.findFirstOrThrow({ where: { ...where, status: 'draft', periodValue: 'February' } });
    const approved = await db.activityRecord.findFirstOrThrow({ where: { ...where, subsidiaryId: draft.subsidiaryId, status: 'approved' } });
    expect(draft.calculation).toMatchObject({ parameters: expect.arrayContaining([expect.objectContaining({ origin: 'company_profile' })]) });
    const author = await db.profile.findUniqueOrThrow({ where: { id: draft.createdBy },
      select: { id: true, fullName: true, role: true, email: true, organisationId: true } });
    const user = { ...author, accessibleSubsidiaryIds: [draft.subsidiaryId], categoryGrants: { [draft.subsidiaryId]: ['Fugitive Gas' as const] } };
    // The historical fixture has no supporting file. Supply the ordinary
    // invoice prerequisite so that the decision reaches its pricing check.
    const evidence = await db.evidence.create({ data: { subsidiaryId: draft.subsidiaryId,
      storagePath: `${draft.subsidiaryId}/round2-reprice-${draft.id}.pdf`, fileName: 'leakage.pdf',
      mimeType: 'application/pdf', sizeBytes: 4, uploadedBy: author.id } });
    await db.activityRecordEvidence.create({ data: { activityRecordId: draft.id, evidenceId: evidence.id,
      subsidiaryId: draft.subsidiaryId, linkedBy: author.id } });
    const { records } = lifecycleServices(runtime);
    await expect(records.submit(user, draft.id)).rejects.toBeInstanceOf(CalculationStaleError);
    expect((await db.activityRecord.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('draft');
    await records.update(user, draft.id, { activityValue: Number(draft.activityValue) });
    const current = await db.activityRecord.findUniqueOrThrow({ where: { id: draft.id } });
    expect(current.calculation).toMatchObject({ parameters: [expect.objectContaining({ origin: 'default' }), expect.objectContaining({ origin: 'default' })] });
    const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: draft.id, action: 'update' }, orderBy: { createdAt: 'desc' } });
    expect(audit.diff).toMatchObject({ before: { calculation: draft.calculation }, after: { calculation: current.calculation } });
    expect((await db.activityRecord.findUniqueOrThrow({ where: { id: approved.id } })).calculation).toEqual(approved.calculation);
  } finally {
    await Promise.all([db.$disconnect(), runtime.$disconnect()]);
  }
});
