import type { InventoryCategory, PERIOD_VALUES, ReportingContextResponse } from './index';

export interface DashboardCounts {
  completedDue: number;
  due: number;
  completedYear: number;
  expectedYear: number;
  /** Unrounded completedDue / due, null when nothing is due. */
  rate: number | null;
}

export type DashboardState = 'not_applicable' | 'missing' | 'incomplete' | 'current' | 'complete';
export type DashboardCategory = Exclude<InventoryCategory, 'Fugitive Gas'> | 'Water';
export interface DashboardCell extends DashboardCounts {
  displayCategory: DashboardCategory;
  state: DashboardState;
}

export interface DashboardRowKey {
  rowKind: 'company' | 'group';
  rowId: string;
}
export interface DashboardRow extends DashboardRowKey {
  name: string;
  parentId: string | null;
  cells: DashboardCell[];
  totals: DashboardCounts;
}

export interface DashboardLocation {
  subsidiaryId: string;
  subsidiaryName: string;
  locationId: string;
  locationName: string;
}
export interface DashboardSummary {
  reportingYear: number;
  asOf: string;
  /** Company rows count own obligations. Group rows include the visible subtree. */
  rows: DashboardRow[];
  /** Count each visible company's own periods once. */
  totals: DashboardCounts;
  unconfirmedLocations: DashboardLocation[];
}
export type DashboardResponse = ReportingContextResponse<DashboardSummary>;

type Month = typeof PERIOD_VALUES.monthly[number];
type CompanyTarget = { locationId: null; locationName: null };
type SiteTarget = Pick<DashboardLocation, 'locationId' | 'locationName'>;

export type DashboardObligation = {
  reportingYear: number;
  subsidiaryId: string;
  subsidiaryName: string;
  entry: 'eligible' | 'read_only' | 'reopen_required';
} & (
  | ({ kind: 'location_month'; category: 'Electricity' | 'Natural Gas' | 'Water'; period: Month;
       activityType: string | null } & (SiteTarget | CompanyTarget))
  | ({ kind: 'company_month'; category: 'Mobile Combustion'; period: Month; activityType: string | null } & CompanyTarget)
  | ({ kind: 'company_year'; period: 'Annual' } & CompanyTarget & (
      | { category: 'Fuel' | 'Refrigerants' | 'Fire Suppression'; activityType: string | null }
      | { category: 'Fugitive Gas'; activityType: 'gas_network_leakage' }
    ))
);

export interface DashboardDetailSelector extends DashboardRowKey {
  displayCategory: DashboardCategory;
}
export interface DashboardDetailParams extends DashboardDetailSelector {
  cursor?: string;
}
export interface DashboardDetails extends DashboardDetailSelector {
  reportingYear: number;
  /** Disjoint lists, oldest first. One opaque cursor continues both lists. */
  missing: DashboardObligation[];
  pending: DashboardObligation[];
  nextCursor: string | null;
}
export type DashboardDetailResponse = ReportingContextResponse<DashboardDetails>;

export function validDashboardCounts(counts: DashboardCounts): boolean {
  if (!counts) return false;
  const { completedDue, due, completedYear, expectedYear, rate } = counts;
  return [completedDue, due, completedYear, expectedYear].every(n => Number.isSafeInteger(n) && n >= 0)
    && completedDue <= due && completedDue <= completedYear && due <= expectedYear
    && completedYear - completedDue <= expectedYear - due
    && rate === (due ? completedDue / due : null);
}

export function validDashboardCell(cell: DashboardCell): boolean {
  if (!validDashboardCounts(cell)) return false;
  const { completedDue, due, completedYear, expectedYear } = cell;
  switch (cell.state) {
    case 'not_applicable': return expectedYear === 0;
    case 'missing': return expectedYear > 0 && completedYear === 0;
    case 'incomplete': return completedYear > 0 && completedDue < due;
    case 'current': return completedYear > 0 && completedDue === due;
    case 'complete': return expectedYear > 0 && completedYear === expectedYear;
    default: return false;
  }
}
