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
  const windows = new Map<string, object>();
  for (const { target, firstMonth, lastMonth } of obligations) {
    const { subsidiaryId, locationId, category, kind } = target;
    windows.set(JSON.stringify([subsidiaryId, locationId, category]), {
      company: subsidiaryId, site: locationId, category, kind, first_month: firstMonth, last_month: lastMonth,
    });
  }
  // A credit wins over every outstanding hint. Otherwise prefer a pending
  // record, then the smallest UUID, keeping the selected record's lock period.
  return tx.$queryRaw<DashboardRecord[]>`
    WITH eligible AS (
      SELECT a.id, a.subsidiary_id, w.site, a.category, w.kind, a.reporting_year,
        a.reporting_period, p.period, a.status, a.activity_type,
        CASE WHEN w.kind = 'company_year' THEN 'Annual' ELSE p.period END AS slot,
        a.status IN ('submitted', 'under_review') AS pending,
        (EXISTS (SELECT FROM activity_record_evidence e WHERE e.activity_record_id = a.id
          AND e.subsidiary_id = a.subsidiary_id) OR ${trueZero}) AS documented
      FROM activity_records a
      JOIN subsidiaries s ON s.id = a.subsidiary_id AND s.organisation_id = ${user.organisationId}::uuid
      JOIN jsonb_to_recordset(${JSON.stringify([...windows.values()])}::jsonb)
        w(company uuid, site uuid, category text, kind text, first_month int, last_month int)
        ON w.company = a.subsidiary_id AND w.category = a.category
        AND coalesce(w.site::text, '') = CASE WHEN a.category = ANY(${siteCategories}::text[])
          THEN coalesce(a.location_id::text, '') ELSE '' END
      JOIN jsonb_to_recordset(${JSON.stringify(calendar)}::jsonb)
        p(cadence text, period text, first_month int, last_month int)
        ON p.cadence = a.reporting_period AND lower(p.period) = lower(btrim(a.period_value, ${' \t\n\r\f\v'}))
        AND (w.kind = 'company_year' OR p.cadence = 'monthly')
        AND p.first_month <= w.last_month AND p.last_month >= w.first_month
      WHERE a.reporting_year = ${year} AND a.status <> 'voided' AND ${recordScopeSql(user, 'a')}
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
