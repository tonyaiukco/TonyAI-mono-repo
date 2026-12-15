import type { LocationDTO } from './types';
export function istanbulMonth(date: Date) {
  return new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    timeZone: 'Europe/Istanbul',
  }).format(date);
}
export function operatingBounds(site: Pick<LocationDTO, 'createdAt' | 'retiredAt'>, now = new Date()) {
  return {
    min: ['2000-01', istanbulMonth(new Date(site.createdAt))].sort()[1],
    max: [
      '2100-12',
      istanbulMonth(now),
      ...(site.retiredAt ? [istanbulMonth(new Date(site.retiredAt))] : []),
    ].sort()[0],
  };
}
export function closureLabel(closed: string, month: string | null | undefined, locale: string) {
  if (!month) return closed;
  const text = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(month + '-01T00:00:00Z'),
  );
  return closed + ' · ' + text[0].toLocaleUpperCase(locale) + text.slice(1);
}
