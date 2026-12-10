import type { Prisma } from '@tonyai/db';
import type { DeletionTarget } from '@tonyai/shared-types';

export async function removableSetupCounts(tx: Prisma.TransactionClient, target: DeletionTarget) {
  const company = target.kind === 'organisation' ? {} : { subsidiaryId: target.subsidiaryId };
  const site = target.kind === 'location' ? { locationId: target.locationId } : {};
  const scope = { organisationId: target.organisationId, ...company, ...site };
  const boundary = { organisationId: target.organisationId, ...(target.kind === 'organisation' ? {} : { frozenAt: null }) };
  const version = { ...company, ...site, subsidiary: { boundary } };
  const versionCounts = await Promise.all([
    tx.inventorySource.count({ where: version }), tx.inventoryApplicabilityCell.count({ where: version }),
    tx.inventoryBoundarySite.count({ where: version }),
    target.kind === 'location' ? 0 : tx.inventoryAttributionPolicy.count({ where: version }),
    target.kind === 'location' ? 0 : tx.inventoryBoundarySubsidiary.count({ where: { ...company, boundary } }),
  ]);
  const [entities, policies, cells, sources, networkGasCompositions, bulkMappings] = await Promise.all([
    tx.boundaryDeclarationEntity.count({ where: scope }),
    target.kind === 'location' ? 0 : tx.boundaryDeclarationPolicy.count({ where: scope }),
    tx.boundaryDeclarationCell.count({ where: scope }),
    tx.boundaryDeclarationSource.count({ where: scope }),
    target.kind === 'location' ? 0 : tx.networkGasComposition.count({ where: scope }),
    tx.bulkMapping.count({ where: scope }),
  ]);
  return { boundaryRows: entities + policies + cells + sources + versionCounts.reduce((sum, n) => sum + n, 0), networkGasCompositions, bulkMappings };
}
