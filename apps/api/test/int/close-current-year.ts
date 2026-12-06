import { declarationSelection, INVENTORY_CATEGORIES } from '@tonyai/shared-types';
import { AuditService } from '../../src/audit/audit.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { CurrentDeclarationController } from '../../src/inventory-boundary/current-declaration';
import { YearClosureController } from '../../src/inventory-boundary/year-closure';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { INT_FACTOR_POLICY } from './services';

/** Close through the public contract after constructing the test year's facts. */
export async function closeCurrentYear(db: PrismaService, admin: RequestUser, year: number) {
  const current = await new CurrentDeclarationController(db).get(admin, year);
  if (current.closures.some(row => !row.reopened)) return;
  const calculations = new CalculationsService(db, INT_FACTOR_POLICY);
  const { entries } = await calculations.coverage();
  const companies = await db.subsidiary.findMany({ where: { organisationId: admin.organisationId!, nodeType: { not: 'sector_group' }, control: { not: 'associate' } } });
  const pairs = companies.flatMap(c => {
    const offer = entries.find(entry => entry.reportingYear === year && entry.geographyCode === c.geographyCode);
    return INVENTORY_CATEGORIES.filter(category => offer?.categories.includes(category) && declarationSelection(current, c.id, category) === 'excluded')
      .map(category => ({ subsidiaryId: c.id, category }));
  });
  await new YearClosureController(db, calculations, new AuditService(db)).close(admin, {
    scope: 'organisation', reportingYear: year, exclusions: pairs.length ? [{ reason: 'Outside the test inventory', pairs }] : [],
  });
}
