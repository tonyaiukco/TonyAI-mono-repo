import { INVENTORY_CATEGORIES, tickDeclaration, type InventoryCategory } from '@tonyai/shared-types';
import type { PrismaService } from '../../src/prisma/prisma.service';
import type { Tenant } from './db';

/** An explicit, full-year company tick for record-writing integration fixtures. */
export async function declareEntryCategories(owner: PrismaService, tenant: Tenant, years: readonly number[],
  categories: readonly InventoryCategory[] = INVENTORY_CATEGORIES) {
  const organisationId = tenant.organisationId;
  const locationKey = '00000000-0000-0000-0000-000000000000';
  for (const reportingYear of years) {
    await owner.$transaction(async tx => {
      const { id: declarationId } = await tx.boundaryDeclaration.upsert({
        where: { organisationId_reportingYear: { organisationId, reportingYear } },
        create: { organisationId, reportingYear }, update: {}, select: { id: true },
      });
      const entities = [tenant.subsidiaryId, tenant.otherSubsidiaryId].map(subsidiaryId =>
        ({ declarationId, organisationId, subsidiaryId, locationKey, firstMonth: 1, lastMonth: 12 }));
      await tx.boundaryDeclarationEntity.createMany({ data: entities, skipDuplicates: true });
      const pairs = entities.flatMap(({ subsidiaryId }) => categories.map(category =>
        ({ declarationId, organisationId, subsidiaryId, category })));
      await tx.boundaryDeclarationPolicy.createMany({ data: pairs.map(pair => ({ ...pair, level: 'company',
        reportingPeriod: tickDeclaration([pair.category]).attribution[0]!.reportingPeriod })), skipDuplicates: true });
      await tx.boundaryDeclarationCell.createMany({ data: pairs.map(pair =>
        ({ ...pair, locationKey, applicability: 'included' })), skipDuplicates: true });
    });
  }
}
