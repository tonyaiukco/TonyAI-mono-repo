import { Injectable } from '@nestjs/common';
import { dashboardState, MONTH_NAMES, type DashboardCategory, type DashboardCell, type DashboardCounts } from '@tonyai/shared-types';
import { dashboardCredit, type indexDashboardRecords } from './dashboard-credit';
import type { Obligation } from './dashboard-obligations';

const calendar = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit',
});

@Injectable()
export class DashboardClock {
  today(instant = new Date()) {
    return calendar.format(instant);
  }
}

export function dueDate({ target }: Obligation) {
  const year = target.reportingYear;
  if (target.period === 'Annual') return `${year}-01-01`;
  const month = MONTH_NAMES.indexOf(target.period) + 1;
  return `${month === 12 ? year + 1 : year}-${String(month % 12 + 1).padStart(2, '0')}-15`;
}

export function sumCounts(parts: DashboardCounts[]): DashboardCounts {
  const total: DashboardCounts = { completedDue: 0, due: 0, completedYear: 0, expectedYear: 0, rate: null };
  for (const part of parts) {
    total.completedDue += part.completedDue;
    total.due += part.due;
    total.completedYear += part.completedYear;
    total.expectedYear += part.expectedYear;
  }
  if (total.due) total.rate = total.completedDue / total.due;
  return total;
}

export function evaluateCell(displayCategory: DashboardCategory, year: number, asOf: string, obligations: Obligation[],
  candidates: ReturnType<typeof indexDashboardRecords>): DashboardCell {
  const counts = sumCounts([]);
  for (const obligation of obligations) {
    const due = asOf >= dueDate(obligation);
    counts.expectedYear++;
    if (due) counts.due++;
    if (candidates(obligation).some(dashboardCredit)) {
      counts.completedYear++;
      if (due) counts.completedDue++;
    }
  }
  counts.rate = counts.due ? counts.completedDue / counts.due : null;
  return { ...counts, displayCategory, state: dashboardState(counts, asOf, year) };
}
