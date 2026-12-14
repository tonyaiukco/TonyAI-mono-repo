import { CATEGORY_ACTIVITY_TYPES, CATEGORY_SCOPE_MAP, isIsoDate, PERIOD_VALUES, type ReportingContext, type ReportingContextResponse } from './index';
import type { InventoryCategory } from './inventory-boundary';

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
  /** Only a visible group can be a parent. A scoped root has no parent. */
  parent: DashboardRowKey | null;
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

type DashboardTarget = {
  reportingYear: number;
  subsidiaryId: string;
  subsidiaryName: string;
  /** Opens the appropriate entry context. Does not confer create permission. */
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

export type MissingDashboardObligation = DashboardTarget & (
  | { reason: 'no_record'; recordId?: never; requiredInput?: 'site_month' | 'month' }
  | { reason: 'draft' | 'rejected' | 'evidence_missing'; recordId: string }
);
export type PendingDashboardObligation = DashboardTarget & { recordId: string; reason?: 'evidence_missing' };
export type DashboardObligation = MissingDashboardObligation | PendingDashboardObligation;

export interface DashboardDetailSelector extends DashboardRowKey {
  displayCategory: DashboardCategory;
}
export interface DashboardDetailParams extends DashboardDetailSelector {
  cursor?: string;
}
export interface DashboardDetails extends DashboardDetailSelector {
  reportingYear: number;
  /** Disjoint lists, oldest first. One opaque cursor continues both lists. */
  missing: MissingDashboardObligation[];
  /** Submitted and under-review records. */
  pending: PendingDashboardObligation[];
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

/** Compare the server's calendar date directly. December 31 is still in the year. */
export function yearEnded(asOf: string, year: number): boolean {
  return asOf > `${year}-12-31`;
}

export function validDashboardCell(cell: DashboardCell, asOf: string, year: number): boolean {
  if (!validDashboardCounts(cell) || !isIsoDate(asOf)) return false;
  return cell.state === dashboardState(cell, asOf, year);
}

export function dashboardState(counts: DashboardCounts, asOf: string, year: number): DashboardState {
  const { completedDue, due, completedYear, expectedYear } = counts;
  if (!expectedYear) return 'not_applicable';
  if (!completedYear || (due > 0 && completedDue === 0)) return 'missing';
  if (completedDue < due) return 'incomplete';
  // December can still be outstanding during the January grace period.
  if (completedYear === expectedYear && yearEnded(asOf, year)) return 'complete';
  return 'current';
}

export const DASHBOARD_OBLIGATION_KINDS = {
  Electricity: 'location_month', 'Natural Gas': 'location_month', Water: 'location_month',
  'Mobile Combustion': 'company_month', Fuel: 'company_year', Refrigerants: 'company_year',
  'Fire Suppression': 'company_year', 'Fugitive Gas': 'company_year',
} as const satisfies Record<DashboardObligation['category'], DashboardObligation['kind']>;

/** Intersect these source categories with the selected membership before aggregating. */
export function dashboardSourceCategories(display: DashboardCategory, context: ReportingContext): DashboardObligation['category'][] {
  if (typeof display !== 'string' || !Object.hasOwn(DASHBOARD_OBLIGATION_KINDS, display) || (display as string) === 'Fugitive Gas') return [];
  if (context.scope && CATEGORY_SCOPE_MAP[display] !== context.scope) return [];
  if (display === 'Natural Gas') {
    if (context.category === 'Fugitive Gas') return ['Fugitive Gas'];
    if (!context.category || context.category === display) return ['Natural Gas', 'Fugitive Gas'];
    return [];
  }
  return !context.category || context.category === display ? [display] : [];
}

export function validDashboardDisplay(display: DashboardCategory, context: ReportingContext): boolean {
  return dashboardSourceCategories(display, context).length > 0;
}

const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export function validDashboardTarget(item: DashboardObligation, context: ReportingContext, selector: DashboardDetailSelector) {
  if (!item || item.reportingYear !== context.year || !present(item.subsidiaryId) || !present(item.subsidiaryName)
    || (context.subsidiaryId !== undefined && context.subsidiaryId !== item.subsidiaryId)
    || (selector.rowKind === 'company' && selector.rowId !== item.subsidiaryId)
    || !dashboardSourceCategories(selector.displayCategory, context).includes(item.category)
    || DASHBOARD_OBLIGATION_KINDS[item.category] !== item.kind
    || !['eligible', 'read_only', 'reopen_required'].includes(item.entry)
    || (item.activityType !== null && !CATEGORY_ACTIVITY_TYPES[item.category]?.types.some(t => t.value === item.activityType))
    || (item.reason === 'no_record'
      ? item.recordId !== undefined
      : !present(item.recordId) || (item.reason !== undefined && !['draft', 'rejected', 'evidence_missing'].includes(item.reason)))) return false;
  if ('requiredInput' in item && (item.reason !== 'no_record' || item.kind === 'company_year'
    || item.requiredInput !== (item.locationId ? 'site_month' : 'month'))) return false;
  const company = item.locationId === null && item.locationName === null;
  const site = present(item.locationId) && present(item.locationName);
  if (site && item.kind !== 'location_month') return false;
  if (!site && (!company || item.entry === 'reopen_required')) return false;
  if (item.kind === 'company_year') {
    return item.period === 'Annual'
      && (item.category !== 'Fugitive Gas' || item.activityType === 'gas_network_leakage');
  }
  return PERIOD_VALUES.monthly.includes(item.period);
}

/** Source identity is independent of the display cell and entry permissions. */
export function dashboardObligationKey(item: DashboardObligation): string {
  return JSON.stringify([item.reportingYear, item.subsidiaryId, item.locationId, item.category, item.kind, item.period]);
}

export function validDashboardDetails(data: DashboardDetails, context: ReportingContext, selector: DashboardDetailSelector): boolean {
  if (!data || data.reportingYear !== context.year || data.rowKind !== selector.rowKind
    || data.rowId !== selector.rowId || data.displayCategory !== selector.displayCategory
    || !(data.nextCursor === null || present(data.nextCursor))
    || !Array.isArray(data.missing) || !Array.isArray(data.pending)) return false;
  const seen = new Set<string>();
  function distinctTarget(item: DashboardObligation) {
    if (!validDashboardTarget(item, context, selector)) return false;
    const key = dashboardObligationKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }
  return data.missing.every(item => distinctTarget(item) && item.reason !== undefined)
    && data.pending.every(item => distinctTarget(item) && (item.reason === undefined || item.reason === 'evidence_missing'));
}

const countKeys = ['completedDue', 'due', 'completedYear', 'expectedYear'] as const;
function matchesSum(total: DashboardCounts, parts: DashboardCounts[]) {
  return validDashboardCounts(total) && countKeys.every(key =>
    total[key] === parts.reduce((sum, part) => sum + part[key], 0));
}

/** Validate each group against its direct children. Only company rows contribute to the KPI. */
export function validDashboardRollup(rows: DashboardRow[], totals: DashboardCounts): boolean {
  if (!Array.isArray(rows)) return false;
  const companies = new Set<string>();
  const groups = new Set<string>();
  const children = new Map<string, DashboardRow[]>();
  for (const row of rows) {
    if (!row || !Array.isArray(row.cells) || row.cells.some(cell => !cell)) return false;
    if (row.rowKind === 'group') {
      if (groups.has(row.rowId)) return false;
      groups.add(row.rowId);
    } else {
      if (companies.has(row.rowId)) return false;
      companies.add(row.rowId);
    }
    if (!matchesSum(row.totals, row.cells)
      || new Set(row.cells.map(cell => cell.displayCategory)).size !== row.cells.length) return false;
    if (row.parent !== null) {
      if (row.parent?.rowKind !== 'group' || !present(row.parent.rowId)) return false;
      const siblings = children.get(row.parent.rowId) ?? [];
      siblings.push(row);
      children.set(row.parent.rowId, siblings);
    }
  }
  const own = rows.filter(row => row.rowKind === 'company');
  if (own.some(row => groups.has(row.rowId) && row.parent?.rowId !== row.rowId)) return false;
  if (!matchesSum(totals, own.map(row => row.totals))) return false;
  // Visiting from visible roots also rejects cycles and references to hidden parents.
  const queue = rows.filter(row => row.parent === null);
  for (const group of queue) {
    if (group.rowKind !== 'group') continue;
    const direct = children.get(group.rowId) ?? [];
    const sources = new Map<DashboardCategory, DashboardCounts[]>();
    for (const child of direct) {
      queue.push(child);
      for (const cell of child.cells) {
        const parts = sources.get(cell.displayCategory) ?? [];
        parts.push(cell);
        sources.set(cell.displayCategory, parts);
      }
    }
    for (const cell of group.cells) {
      if (!matchesSum(cell, sources.get(cell.displayCategory) ?? [])) return false;
      sources.delete(cell.displayCategory);
    }
    if (sources.size) return false;
  }
  return queue.length === rows.length;
}

export function validDashboardSummary(data: DashboardSummary, context: ReportingContext): boolean {
  return !!data && data.reportingYear === context.year && isIsoDate(data.asOf)
    && Array.isArray(data.rows)
    && data.rows.every(row => row && ['company', 'group'].includes(row.rowKind)
      && (context.subsidiaryId === undefined || context.subsidiaryId === row.rowId)
      && present(row.rowId) && present(row.name) && Array.isArray(row.cells)
      && row.cells.every(cell => validDashboardCell(cell, data.asOf, context.year)
        && validDashboardDisplay(cell.displayCategory, context)))
    && validDashboardRollup(data.rows, data.totals)
    && Array.isArray(data.unconfirmedLocations) && data.unconfirmedLocations.every(site => site
      && (context.subsidiaryId === undefined || context.subsidiaryId === site.subsidiaryId)
      && present(site.subsidiaryId) && present(site.subsidiaryName) && present(site.locationId) && present(site.locationName));
}
