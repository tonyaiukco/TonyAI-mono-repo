import { SHORT_MONTH } from './completeness-view';
import { PERIOD_VALUES, type DashboardCounts } from './types';

export function calendarSpan(year: number, asOf: string, period: (month: string) => string) {
  const [y, m, d] = asOf.split('-').map(Number);
  const end = Math.min(12, (y - year) * 12 + m - (d >= 15 ? 1 : 2));
  if (end < 1) return '';
  const month = (i: number) => SHORT_MONTH(period(PERIOD_VALUES.monthly[i]));
  return end === 1 ? month(0) : month(0) + '–' + month(end - 1);
}

export function untilIstanbulMidnight(now: Date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Istanbul',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
    .format(now)
    .split(':')
    .map(Number);
  return (86400 - parts[0] * 3600 - parts[1] * 60 - parts[2]) * 1000 - now.getMilliseconds();
}

export function fraction(c: DashboardCounts, annual = false) {
  if (annual || !c.due) return c.expectedYear ? c.completedYear + ' / ' + c.expectedYear : '—';
  return c.completedDue + ' / ' + c.due;
}
