import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import {
  PERIOD_VALUES, CATEGORY_ACTIVITY_TYPES, dashboardObligationKey, DEFAULT_PAGE_LIMIT,
  type DashboardDetailParams, type DashboardDetails, type ReportingContext,
} from '@tonyai/shared-types';
import { errorBody } from '../common/api-error';
import type { RequestUser } from '../auth/auth.types';
import { dashboardCredit, dashboardDocumented, type DashboardRecord } from './dashboard-credit';
import { dueDate } from './dashboard-evaluation';
import type { Obligation } from './dashboard-obligations';

export type Outstanding = { date: string } & (
  | { item: DashboardDetails['pending'][number]; pending: true }
  | { item: DashboardDetails['missing'][number]; pending: false }
);
const pending = (r: DashboardRecord) => r.status === 'submitted' || r.status === 'under_review';
const undocumented = (r: DashboardRecord) => !dashboardDocumented(r);

export const staleCursor = () => new BadRequestException(errorBody('dashboard_cursor_stale', 'Restart dashboard pagination.'));

function periodLocked(period: string, locked: (value: string) => boolean) {
  const month = PERIOD_VALUES.monthly.findIndex(value => value === period);
  return locked(period) || (period !== 'Annual' && locked('Annual'))
    || (month >= 0 && locked(PERIOD_VALUES.quarterly[Math.floor(month / 3)]));
}

export function outstanding(obligation: Obligation, candidates: DashboardRecord[], asOf: string, locked: (period: string) => boolean): Outstanding | null {
  if (candidates.some(dashboardCredit)) return null;
  const date = dueDate(obligation);
  // SQL returns one representative per slot, preferring pending records.
  const record = candidates.find(r => r.status !== 'voided');
  const waiting = !!record && pending(record);
  if (date > asOf && !waiting) return null;
  const { target } = obligation;
  const base = { ...target, entry: periodLocked(target.period, locked) || (record && periodLocked(record.periodValue, locked)) ? 'read_only' as const : target.entry };
  if (!record) {
    if (target.period === 'Annual') return { date, item: base, pending: false };
    const requiredInput = target.locationId ? 'site_month' : 'month';
    return { date, item: { ...base, requiredInput }, pending: false };
  }
  const activityType = CATEGORY_ACTIVITY_TYPES[target.category]?.types.find(t => t.value === record.activityType)?.value ?? null;
  const hinted = base.category === 'Fugitive Gas' ? base : { ...base, activityType };
  if (waiting) {
    return { date, pending: true, item: { ...hinted, recordId: record.id,
      ...(undocumented(record) ? { reason: 'evidence_missing' as const } : { reason: undefined }) } };
  }
  const reason = undocumented(record) ? 'evidence_missing' : record.status === 'rejected' ? 'rejected' : 'draft';
  return { date, pending: false, item: { ...hinted, recordId: record.id, reason } };
}

export function detailPage(user: RequestUser, context: ReportingContext, selection: DashboardDetailParams,
  outstanding: Outstanding[]): DashboardDetails {
  const { cursor, ...selector } = selection;
  // The membership's shape from before the authority root was added, so a page
  // opened on the previous release keeps its cursor.
  const membership = user.membership?.kind === 'company'
    ? { kind: user.membership.kind, subsidiaryId: user.membership.subsidiaryId } : user.membership;
  const binding = JSON.stringify([1, user.organisationId, user.id, user.role, membership, user.viewSubsidiaryId, context, selector]);
  const ordered = outstanding.map(row => ({ ...row, key: dashboardObligationKey(row.item) }))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Only an anchor still present in this authorised result can resume a page.
  const anchor = (key: string) => createHash('sha256').update(binding).update(key).digest('base64url');
  const start = cursor === undefined ? 0 : ordered.findIndex(row => anchor(row.key) === cursor) + 1;
  if (cursor !== undefined && start === 0) throw staleCursor();
  const page = ordered.slice(start, start + DEFAULT_PAGE_LIMIT);
  const result: DashboardDetails = { ...selector, reportingYear: context.year, missing: [], pending: [],
    nextCursor: start + page.length < ordered.length ? anchor(page[page.length - 1].key) : null };
  for (const { item, pending } of page) {
    if (pending) result.pending.push(item);
    else result.missing.push(item);
  }
  return result;
}
