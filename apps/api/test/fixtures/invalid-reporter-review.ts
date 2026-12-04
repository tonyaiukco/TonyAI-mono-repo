import type { CentralReporterGrantInput, InventoryCategory } from '@tonyai/shared-types';

type Rows = NonNullable<CentralReporterGrantInput['preview']>['eligibleRows'];

export function reporterBoundaryRows(a: string, b: string): Array<{ subsidiaryId: string; categories: InventoryCategory[] }> {
  return [
    { subsidiaryId: a, categories: ['Electricity', 'Mobile Combustion'] },
    { subsidiaryId: b, categories: ['Mobile Combustion'] },
  ];
}

export const invalidReviews = [
  'selecting an unticked pair',
  'omitting one eligible pair',
  'repeating a company',
  'repeating a company with a different UUID case',
  'selecting a company with no categories',
] as const;

export function invalidReporterGrant(a: string, b: string, reason: typeof invalidReviews[number]): CentralReporterGrantInput {
  const eligibleRows = reporterBoundaryRows(a, b);
  const selectedRows: Rows = [{ subsidiaryId: a, categories: ['Electricity'] }];
  switch (reason) {
    case 'selecting an unticked pair':
      selectedRows.push({ subsidiaryId: b, categories: ['Electricity'] });
      break;
    case 'omitting one eligible pair':
      eligibleRows[0] = { subsidiaryId: a, categories: ['Electricity'] };
      break;
    case 'repeating a company':
    case 'repeating a company with a different UUID case':
      selectedRows.push({ subsidiaryId: reason === 'repeating a company' ? a : a.toUpperCase(), categories: ['Mobile Combustion'] });
      break;
    case 'selecting a company with no categories':
      selectedRows.push({ subsidiaryId: b, categories: [] });
      break;
  }
  return { role: 'standard_user', subsidiaryIds: [a, b], categories: ['Electricity', 'Mobile Combustion'],
    preview: { reportingYear: 2026, eligibleRows, selectedRows } };
}
