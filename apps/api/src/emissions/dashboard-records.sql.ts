import { DASHBOARD_OBLIGATION_KINDS } from '@tonyai/shared-types';
import { Prisma } from '@tonyai/db';
import { trueZero } from '../activity-records/true-zero.sql';
import { recordScopeSql } from '../activity-records/record-scope';
import type { RequestUser } from '../auth/auth.types';
import { periodsOf } from '../inventory-boundary/boundary-snapshot';
import type { DashboardRecord } from './dashboard-credit';
import type { Obligation } from './dashboard-obligations';

// Give PostgreSQL an equality join on site as well as company and category.
// An empty string cannot collide with a physical UUID.
const siteCategories = Object.entries(DASHBOARD_OBLIGATION_KINDS)
  .filter(([, kind]) => kind === 'location_month').map(([category]) => category);

const calendar = (['monthly', 'quarterly', 'annual'] as const).flatMap(cadence =>
  periodsOf(cadence).map(({ periodValue, firstMonth, lastMonth }) =>
    ({ cadence, period: periodValue, first_month: firstMonth, last_month: lastMonth })));

/** Only granted, declared sources reach the join. Send one window per entity
 * and source, independent of the number of monthly obligations or records. */
export async function readDashboardRecords(tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  user: RequestUser, year: number, obligations: Obligation[]) {
  if (!obligations.length) return [];
  const windows = new Map<string, Obligation>();
  for (const obligation of obligations) {
    const { subsidiaryId, locationId, category } = obligation.target;
    windows.set(JSON.stringify([subsidiaryId, locationId, category]), obligation);
  }
  const rows = [...windows.values()];
  const companies = [...new Set(rows.map(r => r.target.subsidiaryId))];
  const categories = [...new Set(rows.map(r => r.target.category))];
  // Materialise the narrow authorised set once. With fresh bulk inserts the
  // planner can otherwise rescan every company record for each site window.
  // activity_records_period_value_check guarantees canonical period equality.
  // A credit wins over every outstanding hint. Otherwise prefer a pending
  // record, then the smallest UUID, keeping the selected record's lock period.
  return tx.$queryRaw<DashboardRecord[]>`
    WITH scoped AS MATERIALIZED (
      SELECT a.id, a.subsidiary_id, a.category, a.reporting_year, a.reporting_period,
        a.status, a.activity_type, ${trueZero} AS zero,
        CASE WHEN a.category = ANY(${siteCategories}::text[])
          THEN coalesce(a.location_id::text, '') ELSE '' END AS site_key,
        a.period_value
      FROM activity_records a
      JOIN subsidiaries s ON s.id = a.subsidiary_id AND s.organisation_id = ${user.organisationId}::uuid
      WHERE a.subsidiary_id = ANY(${companies}::uuid[]) AND a.reporting_year = ${year}
        AND a.category = ANY(${categories}::text[]) AND a.status <> 'voided' AND ${recordScopeSql(user, 'a')}
    ), eligible AS (
      SELECT a.id, a.subsidiary_id, nullif(w.site_key, '')::uuid AS site, a.category, w.kind, a.reporting_year,
        a.reporting_period, p.period, a.status, a.activity_type,
        CASE WHEN w.kind = 'company_year' THEN 'Annual' ELSE p.period END AS slot,
        a.status IN ('submitted', 'under_review') AS pending,
        (a.zero OR EXISTS (SELECT FROM activity_record_evidence e WHERE e.activity_record_id = a.id
          AND e.subsidiary_id = a.subsidiary_id)) AS documented
      FROM scoped a
      JOIN unnest(${rows.map(r => r.target.subsidiaryId)}::uuid[], ${rows.map(r => r.target.locationId ?? '')}::text[],
        ${rows.map(r => r.target.category)}::text[], ${rows.map(r => r.target.kind)}::text[],
        ${rows.map(r => r.firstMonth)}::int[], ${rows.map(r => r.lastMonth)}::int[])
        w(company, site_key, category, kind, first_month, last_month)
        ON w.company = a.subsidiary_id AND w.category = a.category AND w.site_key = a.site_key
      JOIN (VALUES ${Prisma.join(calendar.map(p =>
        Prisma.sql`(${p.cadence}::text, ${p.period}::text, ${p.first_month}::int, ${p.last_month}::int)`))})
        p(cadence, period, first_month, last_month)
        ON p.cadence = a.reporting_period AND p.period = a.period_value
        AND (w.kind = 'company_year' OR p.cadence = 'monthly')
        AND p.first_month <= w.last_month AND p.last_month >= w.first_month
    ), ranked AS (
      SELECT *, bool_or(status IN ('approved', 'locked') AND documented) OVER obligation AS credited,
        row_number() OVER (obligation ORDER BY pending DESC, id) AS hint
      FROM eligible
      WINDOW obligation AS (PARTITION BY subsidiary_id, site, category, kind, slot)
    )
    SELECT id, subsidiary_id AS "subsidiaryId", site AS "locationId", category, reporting_year AS "reportingYear",
      reporting_period AS "reportingPeriod", period AS "periodValue", status::text, activity_type AS "activityType",
      documented, credited
    FROM ranked WHERE hint = 1
  `;
}
