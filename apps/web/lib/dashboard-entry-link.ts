import {
  CATEGORY_ACTIVITY_TYPES,
  DASHBOARD_OBLIGATION_KINDS,
  canonicalPeriodValue,
  type ActivityRecordDTO,
  type DashboardObligation,
} from './types';
import { parseReportingYearParam } from './reporting-context-url';

export function dashboardEntryLink(x: DashboardObligation) {
  const params = new URLSearchParams({
    from: 'dashboard-completeness',
    subsidiaryId: x.subsidiaryId,
    year: String(x.reportingYear),
    category: x.category,
    period: x.kind === 'company_year' ? 'annual' : 'monthly',
    periodValue: x.period,
  });
  for (const key of ['locationId', 'activityType', 'recordId'] as const) if (x[key]) params.set(key, x[key]);
  return '/data-entry?' + params;
}

export function parseDashboardEntry(p: URLSearchParams) {
  const keys = [
    'from',
    'subsidiaryId',
    'year',
    'category',
    'period',
    'periodValue',
    'locationId',
    'activityType',
    'recordId',
  ];
  for (const key of p.keys())
    if (!keys.includes(key) || p.getAll(key).length !== 1 || !p.get(key)?.trim()) return null;
  const subsidiaryId = p.get('subsidiaryId'),
    year = parseReportingYearParam(p.get('year') ?? ''),
    source = p.get('category'),
    periodValue = p.get('periodValue');
  if (
    p.get('from') !== 'dashboard-completeness' ||
    !subsidiaryId ||
    year == null ||
    !source ||
    !Object.hasOwn(DASHBOARD_OBLIGATION_KINDS, source) ||
    !periodValue
  )
    return null;
  const category = source as DashboardObligation['category'];
  const kind = DASHBOARD_OBLIGATION_KINDS[category];
  const period = kind === 'company_year' ? 'annual' : 'monthly';
  const locationId = p.get('locationId'),
    activityType = p.get('activityType');
  if (
    p.get('period') !== period ||
    canonicalPeriodValue(period, periodValue) !== periodValue ||
    (locationId && kind !== 'location_month')
  )
    return null;
  if (activityType && !CATEGORY_ACTIVITY_TYPES[category]?.types.some((a) => a.value === activityType))
    return null;
  if (category === 'Fugitive Gas' && activityType !== 'gas_network_leakage') return null;
  return {
    year,
    category,
    subsidiaryId,
    locationId,
    activityType,
    period: period as 'annual' | 'monthly',
    periodValue,
    kind,
    recordId: p.get('recordId'),
  };
}
export function matchesDashboardRecord(
  x: NonNullable<ReturnType<typeof parseDashboardEntry>>,
  r: ActivityRecordDTO,
) {
  return (
    r.id === x.recordId &&
    r.subsidiaryId === x.subsidiaryId &&
    r.reportingYear === x.year &&
    r.category === x.category &&
    (x.kind !== 'location_month' ||
      ((r.locationId ?? null) === x.locationId &&
        canonicalPeriodValue(r.reportingPeriod, r.periodValue) === x.periodValue))
  );
}
