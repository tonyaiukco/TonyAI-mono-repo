import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import {
  CATEGORY_ACTIVITY_TYPES, dashboardObligationKey, isTrueZero, DEFAULT_PAGE_LIMIT,
  type DashboardDetailParams, type DashboardDetails, type ReportingContext,
} from '@tonyai/shared-types';
import { errorBody } from '../common/api-error';
import type { RequestUser } from '../auth/auth.types';
import { dashboardCredit, type DashboardRecord } from './dashboard-credit';
import { dueDate } from './dashboard-evaluation';
import type { Obligation } from './dashboard-obligations';

export type Outstanding = { date: string } & (
  | { item: DashboardDetails['pending'][number]; pending: true }
  | { item: DashboardDetails['missing'][number]; pending: false }
);
const pending = (r: DashboardRecord) => r.status === 'submitted' || r.status === 'under_review';
const undocumented = (r: DashboardRecord) => !r._count.evidenceLinks && !isTrueZero(r);

export function outstanding(obligation: Obligation, candidates: DashboardRecord[], asOf: string, locked: (period: string) => boolean): Outstanding | null {
  if (candidates.some(dashboardCredit)) return null;
  const date = dueDate(obligation);
  const visible = candidates.filter(r => r.status !== 'voided').sort((a, b) =>
    Number(pending(b)) - Number(pending(a)) || a.id.localeCompare(b.id));
  const record = visible[0];
  const waiting = !!record && pending(record);
  if (date > asOf && !waiting) return null;
  const { target } = obligation;
  const base = { ...target, entry: locked(target.period) || (record && locked(record.periodValue)) ? 'read_only' as const : target.entry };
  if (!record) return { date, item: base, pending: false };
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
  const binding = JSON.stringify([1, user.organisationId, user.id, user.role, user.membership, user.viewSubsidiaryId, context, selector]);
  const ordered = outstanding.map(row => ({ ...row, key: dashboardObligationKey(row.item) }))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Only an anchor still present in this authorised result can resume a page.
  const anchor = (key: string) => createHash('sha256').update(binding).update(key).digest('base64url');
  const start = cursor === undefined ? 0 : ordered.findIndex(row => anchor(row.key) === cursor) + 1;
  if (cursor !== undefined && start === 0) throw new BadRequestException(errorBody('validation_failed', 'Invalid dashboard cursor.'));
  const page = ordered.slice(start, start + DEFAULT_PAGE_LIMIT);
  const result: DashboardDetails = { ...selector, reportingYear: context.year, missing: [], pending: [],
    nextCursor: start + page.length < ordered.length ? anchor(page[page.length - 1].key) : null };
  for (const { item, pending } of page) {
    if (pending) result.pending.push(item);
    else result.missing.push(item);
  }
  return result;
}
