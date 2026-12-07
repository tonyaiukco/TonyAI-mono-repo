import { INVENTORY_CATEGORIES } from '@tonyai/shared-types';

export function companyDeclaration(reportingYear: number, subsidiaries: string[]) {
  return { reportingYear, sources: [], policies: [],
    entities: subsidiaries.map(subsidiaryId => ({ subsidiaryId, locationId: null, firstMonth: 1, lastMonth: 12 })),
    cells: subsidiaries.flatMap(subsidiaryId => INVENTORY_CATEGORIES.map(category =>
      ({ subsidiaryId, category, locationId: null, applicability: 'included' }))),
  };
}

/** Inventory readers still count Scope 3 without a declaration and withhold pending bulk packages. */
export const undeclaredInventoryWhere = {
  OR: [{ scope: 3 }],
  NOT: { fuelBatch: { source: 'bulk' }, status: { in: ['submitted', 'under_review'] } },
};
