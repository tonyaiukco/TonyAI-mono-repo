import type { Prisma } from '@tonyai/db';
import type { StoredDeclarationRows, VersionRows } from './boundary-declaration';
import type { BoundaryHeaderRow, BoundaryRows } from './boundary-snapshot';

/** What a boundary's rows are read through: a transaction's client, or a
 * capture's snapshot (`CaptureSnapshot.txOf`). */
export type BoundaryRowsReader = Pick<
  Prisma.TransactionClient,
  | 'subsidiary'
  | 'location'
  | 'inventoryBoundary'
  | 'inventoryBoundarySubsidiary'
  | 'inventoryBoundarySite'
  | 'inventoryAttributionPolicy'
  | 'inventoryApplicabilityCell'
  | 'inventorySource'
>;

/**
 * A version's rows as `buildBoundarySnapshot` takes them — the one reading
 * both readers share: the capture's (`readInventoryBoundary`, whole or
 * nothing) and the routes' (`boundary-version.ts`, a data_entry user's part
 * included). Open versions read current names and geography. A frozen
 * version reads its own copies, including for deleted live nodes. Sequential, so a caller's
 * one connection serves it.
 */
export async function readBoundaryRows(db: BoundaryRowsReader, header: BoundaryHeaderRow): Promise<BoundaryRows> {
  const where = { boundaryId: header.id };
  const subsidiaries = await db.inventoryBoundarySubsidiary.findMany({ where });
  const sites = await db.inventoryBoundarySite.findMany({ where });
  const companies = header.frozenAt === null && subsidiaries.length > 0
    ? await db.subsidiary.findMany({
      where: { organisationId: header.organisationId, id: { in: subsidiaries.map(s => s.subsidiaryId) } },
      select: { id: true, tradingName: true, legalName: true, geographyCode: true },
    }) : [];
  const locations = header.frozenAt === null && sites.length > 0
    ? await db.location.findMany({
      where: { subsidiary: { organisationId: header.organisationId }, id: { in: sites.map(s => s.locationId) } },
      select: { id: true, name: true, geographyCode: true },
    }) : [];
  const liveCompanies = new Map(companies.map(c => [c.id, c]));
  const liveSites = new Map(locations.map(l => [l.id, l]));
  const policies = await db.inventoryAttributionPolicy.findMany({ where });
  const cells = await db.inventoryApplicabilityCell.findMany({ where });
  const sources = await db.inventorySource.findMany({ where });

  return {
    header,
    subsidiaries: subsidiaries.map((s) => ({
      subsidiaryId: s.subsidiaryId,
      firstMonth: s.firstMonth,
      lastMonth: s.lastMonth,
      frozenName: s.subsidiaryName,
      frozenGeographyCode: s.geographyCode,
      // The name reports use: trading, else legal — as the freeze copies it.
      liveName: liveCompanies.get(s.subsidiaryId)?.tradingName || liveCompanies.get(s.subsidiaryId)?.legalName || null,
      liveGeographyCode: liveCompanies.get(s.subsidiaryId)?.geographyCode ?? null,
    })),
    sites: sites.map((s) => ({
      subsidiaryId: s.subsidiaryId,
      locationId: s.locationId,
      firstMonth: s.firstMonth,
      lastMonth: s.lastMonth,
      frozenName: s.locationName,
      frozenGeographyCode: s.geographyCode,
      liveName: liveSites.get(s.locationId)?.name ?? null,
      liveGeographyCode: liveSites.get(s.locationId)?.geographyCode ?? null,
    })),
    policies,
    cells,
    sources,
  };
}

/** A version's rows as stored, for a copy (`copiedRows`). */
export async function readVersionRows(db: BoundaryRowsReader, boundaryId: string): Promise<VersionRows> {
  const where = { boundaryId };
  const subsidiaries = await db.inventoryBoundarySubsidiary.findMany({ where });
  const sites = await db.inventoryBoundarySite.findMany({ where });
  const policies = await db.inventoryAttributionPolicy.findMany({ where });
  const cells = await db.inventoryApplicabilityCell.findMany({ where });
  const sources = await db.inventorySource.findMany({ where });
  return { subsidiaries, sites, policies, cells, sources };
}

/** One subsidiary's stored declaration in a version, or null when the version
 * does not declare it — an audit row's "before". */
export async function readDeclaration(
  db: BoundaryRowsReader,
  boundaryId: string,
  subsidiaryId: string,
): Promise<(StoredDeclarationRows & { subsidiaryId: string }) | null> {
  const subsidiary = await db.inventoryBoundarySubsidiary.findUnique({
    where: { boundaryId_subsidiaryId: { boundaryId, subsidiaryId } },
  });
  if (subsidiary === null) return null;
  // The stored spelling from here on, not the route's.
  const where = { boundaryId, subsidiaryId: subsidiary.subsidiaryId };
  const sites = await db.inventoryBoundarySite.findMany({ where });
  const policies = await db.inventoryAttributionPolicy.findMany({ where });
  const cells = await db.inventoryApplicabilityCell.findMany({ where });
  const sources = await db.inventorySource.findMany({ where });
  return { subsidiaryId: subsidiary.subsidiaryId, subsidiary, sites, policies, cells, sources };
}
