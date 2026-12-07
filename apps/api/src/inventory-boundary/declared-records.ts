import type { Prisma } from '@tonyai/db';
import { declarationSelection, INVENTORY_CATEGORIES, PENDING_REVIEW_STATUSES } from '@tonyai/shared-types';

/** The company/year pairs admitted by the current inventory. A site's
 * records inherit the company selection; existing status and access filters
 * are applied alongside this predicate by each reader. */
export async function declaredRecords(
  db: Pick<Prisma.TransactionClient, 'boundaryDeclaration'>, organisationId: string | null,
  subsidiaries: readonly string[], year?: number,
): Promise<Prisma.ActivityRecordWhereInput> {
  if (!organisationId || !subsidiaries.length) return { id: { in: [] } };
  const scope = { subsidiaryId: { in: [...subsidiaries] } };
  const declarations = await db.boundaryDeclaration.findMany({
    where: { organisationId, reportingYear: year },
    select: { reportingYear: true,
      cells: { where: scope, select: { subsidiaryId: true, locationId: true, category: true, applicability: true } },
      sources: { where: scope, select: { subsidiaryId: true, mapping: true, category: true, applicability: true } },
    },
  });
  const allowed: Prisma.ActivityRecordWhereInput[] = [{ scope: 3 }];
  for (const declaration of declarations) {
    const byCompany = new Map<string, { cells: typeof declaration.cells; sources: typeof declaration.sources }>();
    for (const cell of declaration.cells) {
      const company = byCompany.get(cell.subsidiaryId) ?? { cells: [], sources: [] };
      company.cells.push(cell);
      byCompany.set(cell.subsidiaryId, company);
    }
    for (const source of declaration.sources) {
      const company = byCompany.get(source.subsidiaryId) ?? { cells: [], sources: [] };
      company.sources.push(source);
      byCompany.set(source.subsidiaryId, company);
    }
    for (const [subsidiaryId, company] of byCompany) {
      const categories = INVENTORY_CATEGORIES.filter(category => declarationSelection(company, subsidiaryId, category) === 'included');
      if (categories.length) allowed.push({ subsidiaryId, reportingYear: declaration.reportingYear, category: { in: categories } });
    }
  }
  // Bulk packages enter the inventory at approval. Keep the individual-record
  // review lifecycle and the historical withdrawal rows visible to their readers.
  return { OR: allowed, NOT: { fuelBatch: { source: 'bulk' }, status: { in: [...PENDING_REVIEW_STATUSES] } } };
}

/** Apply explicit company decisions before projecting an inherited site or source. */
export function effectiveDeclarationRows<
  C extends { subsidiaryId: string; category: string; locationId: string | null; applicability: string; reason: string | null },
  S extends { subsidiaryId: string; category: string | null },
>(cells: readonly C[], sources: readonly S[]) {
  const excluded = new Set(cells.filter(c => c.locationId === null && c.applicability !== 'included')
    .map(c => c.subsidiaryId + ':' + c.category));
  return {
    cells: cells.filter(c => (c.applicability === 'included' || c.reason) && (!c.locationId || !excluded.has(c.subsidiaryId + ':' + c.category))),
    sources: sources.filter(s => !s.category || !excluded.has(s.subsidiaryId + ':' + s.category)),
  };
}
