import { periodsOf } from '../inventory-boundary/boundary-snapshot';
import type { Obligation } from './dashboard-obligations';
import { isTrueZero, DASHBOARD_OBLIGATION_KINDS, canonicalPeriodValue, type ReportingPeriod, type DashboardObligation } from '@tonyai/shared-types';
import type { ActivityRecord } from '@tonyai/db';

export type DashboardCandidate = Pick<ActivityRecord, 'status' | 'category' | 'activityValue' | 'parameters'> & {
  _count: { evidenceLinks: number };
};

export function dashboardCredit(record: DashboardCandidate): boolean {
  return (record.status === 'approved' || record.status === 'locked')
    && (record._count.evidenceLinks > 0 || isTrueZero(record));
}

export type DashboardRecord = DashboardCandidate & Pick<ActivityRecord,
  'id' | 'subsidiaryId' | 'locationId' | 'reportingYear' | 'reportingPeriod' | 'periodValue' | 'activityType'>;

type EntitySource = Pick<DashboardRecord, 'reportingYear' | 'subsidiaryId' | 'locationId' | 'category'>;
function recordKey(row: EntitySource, period: string) {
  return JSON.stringify([row.reportingYear, row.subsidiaryId, row.locationId, row.category, period]);
}

/** Build only from records already scoped to the selected membership. */
export function indexDashboardRecords(records: DashboardRecord[]) {
  const index = new Map<string, DashboardRecord[]>();
  for (const row of records) {
    if (row.status === 'voided' || !Object.hasOwn(DASHBOARD_OBLIGATION_KINDS, row.category)) continue;
    const period = canonicalPeriodValue(row.reportingPeriod, row.periodValue);
    if (!period) continue;
    const annual = DASHBOARD_OBLIGATION_KINDS[row.category as DashboardObligation['category']] === 'company_year';
    if (!annual && row.reportingPeriod !== 'monthly') continue;
    const key = recordKey(row, annual ? 'Annual' : period);
    const bucket = index.get(key) ?? [];
    bucket.push(row);
    index.set(key, bucket);
  }
  return ({ target, firstMonth, lastMonth }: Obligation) => {
    const candidates = index.get(recordKey(target, target.period)) ?? [];
    if (target.period !== 'Annual') return candidates;
    return candidates.filter(row => {
      const period = periodsOf(row.reportingPeriod as ReportingPeriod)
        .find(p => p.periodValue === canonicalPeriodValue(row.reportingPeriod, row.periodValue));
      return period && period.firstMonth <= lastMonth && period.lastMonth >= firstMonth;
    });
  };
}
