import { type CentralReporterGrantInput, type InventoryCategory } from '@tonyai/shared-types';
import { AuditService } from '../../src/audit/audit.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { DeclarationCellsController } from '../../src/inventory-boundary/declaration-cells';
import type { PrismaService } from '../../src/prisma/prisma.service';

export async function declareReporterBoundary(
  db: PrismaService, admin: RequestUser, rows: Array<{ subsidiaryId: string; categories: InventoryCategory[] }>, year = 2026,
) {
  const cells = new DeclarationCellsController(db, new AuditService(db));
  for (const row of rows) {
    for (const category of row.categories) {
      await cells.put(admin, year, { subsidiaryId: row.subsidiaryId, locationId: null, category, applicability: 'included' });
    }
  }
  return (await db.boundaryDeclaration.findUniqueOrThrow({
    where: { organisationId_reportingYear: { organisationId: admin.organisationId!, reportingYear: year } },
  })).id;
}

export function reviewedGrant(subsidiaryId: string, categories: InventoryCategory[]): CentralReporterGrantInput {
  const rows = [{ subsidiaryId, categories }];
  return { role: 'standard_user', subsidiaryIds: [subsidiaryId], categories, preview: { reportingYear: 2026, eligibleRows: rows, selectedRows: rows } };
}
