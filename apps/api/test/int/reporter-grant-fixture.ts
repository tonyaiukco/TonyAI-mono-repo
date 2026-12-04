import { tickDeclaration, type CentralReporterGrantInput, type InventoryCategory } from '@tonyai/shared-types';
import { AuditService } from '../../src/audit/audit.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { InventoryBoundariesService } from '../../src/inventory-boundary/inventory-boundaries.service';
import type { PrismaService } from '../../src/prisma/prisma.service';

export async function declareReporterBoundary(
  db: PrismaService, admin: RequestUser, rows: Array<{ subsidiaryId: string; categories: InventoryCategory[] }>,
) {
  const boundaries = new InventoryBoundariesService(db, new AuditService(db));
  const { id } = await boundaries.create(admin, { reportingYear: 2026 });
  for (const row of rows) {
    await boundaries.putSubsidiary(admin, id, row.subsidiaryId, tickDeclaration(row.categories));
  }
  return id;
}

export function reviewedGrant(subsidiaryId: string, categories: InventoryCategory[]): CentralReporterGrantInput {
  const rows = [{ subsidiaryId, categories }];
  return { role: 'standard_user', subsidiaryIds: [subsidiaryId], categories, preview: { reportingYear: 2026, eligibleRows: rows, selectedRows: rows } };
}
