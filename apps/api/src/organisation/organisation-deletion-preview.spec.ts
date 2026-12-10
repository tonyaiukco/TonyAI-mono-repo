import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@tonyai/db';
import { organisationDeletionPreview } from './organisation-deletion-preview';

function data() {
  const none = () => ({ findFirst: vi.fn(async (): Promise<{ id: string } | null> => null) });
  const count = (n: number) => ({ count: vi.fn(async () => n) });
  return {
    $queryRaw: vi.fn(async () => [{ found: false }]),
    organisation: { findUnique: vi.fn(async (): Promise<{ id: string } | null> => ({ id: 'org' })) },
    subsidiary: count(2), location: count(3), userSubsidiaryAccess: count(3), organisationMembership: count(1),
    boundaryDeclarationSource: count(0),
    boundaryDeclarationPolicy: count(0),
    boundaryDeclarationCell: count(0),
    boundaryDeclarationEntity: count(0),
    networkGasComposition: count(0),
    bulkMapping: count(0),
    inventorySource: count(0),
    inventoryApplicabilityCell: count(0),
    inventoryAttributionPolicy: count(0),
    inventoryBoundarySite: count(0),
    inventoryBoundarySubsidiary: count(0),
    target: count(4), subsidiaryDenominator: count(5), periodLock: count(6),
    activityRecord: none(), fuelBatch: none(), importBatch: none(), evidence: none(), reviewAssignment: none(),
    auditLog: none(), reportDataset: none(), reportIssuance: none(), reportingYearClosure: none(),
    platformOrganisationEvent: { findFirst: async () => ({ actorId: 'staff' }) },
  };
}

describe('staff organisation deletion preview', () => {
  it('counts removable setup even when all seven counts are positive', async () => {
    const db = data();
    expect(await organisationDeletionPreview(db as unknown as Prisma.TransactionClient, 'org')).toEqual({
      target: { kind: 'organisation', organisationId: 'org' }, creatorId: 'staff', decision: { allowed: true },
      counts: { companies: 2, locations: 3, assignments: 4, invitations: 1, reductionTargets: 4, intensityDenominators: 5, periodLocks: 6, boundaryRows: 0, networkGasCompositions: 0, bulkMappings: 0 },
    });
    expect(db.organisationMembership.count).toHaveBeenCalledWith({ where: { organisationId: 'org', removedAt: null, acceptedAt: { not: null } } });
    expect(db.reportingYearClosure.findFirst).toHaveBeenCalledWith({ where: { organisationId: 'org', reopenedAt: null }, select: { id: true } });
  });
  it.each([
    ['activityRecord', ['activity']], ['fuelBatch', ['bulkPackage']], ['importBatch', ['bulkPackage']],
    ['evidence', ['evidence']], ['reviewAssignment', ['approvalDecision']], ['auditLog', ['approvalDecision']],
    ['reportDataset', ['calculation']], ['reportIssuance', ['publishedReport']], ['reportingYearClosure', ['closedYear']],
  ] as const)('blocks evidence from %s independently', async (model, kinds) => {
    const db = data();
    db[model].findFirst.mockResolvedValueOnce({ id: 'protected' });
    const result = await organisationDeletionPreview(db as unknown as Prisma.TransactionClient, 'org');
    expect(result.decision).toEqual({ allowed: false, reason: 'deletion_has_inventory', protected: kinds });
  });
  it('checks the target exists before disclosing any count', async () => {
    const db = data();
    db.organisation.findUnique.mockResolvedValue(null);
    await expect(organisationDeletionPreview(db as unknown as Prisma.TransactionClient, 'missing')).rejects.toThrow();
    expect(db.location.count).not.toHaveBeenCalled();
  });
});
