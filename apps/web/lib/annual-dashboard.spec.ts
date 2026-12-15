import { describe, it, expect } from 'vitest';
import { calendarSpan, untilIstanbulMidnight } from './dashboard-calendar';
import { operatingBounds, closureLabel } from './location-closure';
import { dashboardEntryLink, parseDashboardEntry, matchesDashboardRecord } from './dashboard-entry-link';
import { checkActivityValue } from './i18n/number';
import { evidenceCell } from './records-table-view';
import { type ActivityRecordDTO, isTrueZero, needsEvidenceBeforeSubmit } from './types';
import { cellFace } from '../components/dashboard/annual-matrix';
import tr from '../messages/tr/dashboard.json';
import en from '../messages/en/dashboard.json';
import trInvoice from '../messages/tr/completeness.json';
import enInvoice from '../messages/en/completeness.json';
import locations from '../messages/tr/subsidiaries.json';

describe('§1.4 presentation', () => {
  it.each([
    ['2025-02-15', 'Jan'],
    ['2025-12-14', 'Jan–Oct'],
    ['2025-12-15', 'Jan–Nov'],
    ['2026-01-14', 'Jan–Nov'],
    ['2026-01-15', 'Jan–Dec'],
    ['2027-05-01', 'Jan–Dec'],
    ['2024-12-31', ''],
  ])('%s', (date, expected) => expect(calendarSpan(2025, date, (x) => x)).toBe(expected));
  it('uses the Istanbul day boundary', () =>
    expect(untilIstanbulMidnight(new Date('2026-12-14T20:59:59.500Z'))).toBe(500));
  it('keeps the gas calendar only for consumption filters', () => {
    const cell = {
      displayCategory: 'Natural Gas',
      state: 'incomplete',
      due: 13,
      completedDue: 12,
      expectedYear: 13,
      completedYear: 12,
      rate: 12 / 13,
    } as const;
    expect(cellFace(cell, { year: 2025 }, '2026-02-01', 'Incomplete', (x) => x)).toBe(
      'Incomplete · Jan–Dec · 12 / 13',
    );
    expect(
      cellFace(cell, { year: 2025, category: 'Fugitive Gas' }, '2026-02-01', 'Incomplete', (x) => x),
    ).toBe('Incomplete · 12 / 13');
  });
  it('keeps labels and invoice descriptions distinct', () => {
    expect(Object.values(tr.annual.state)).toEqual([
      'Sınır dışı',
      'Veri yok',
      'Eksik',
      'Güncel',
      'Tamamlandı',
    ]);
    expect(tr.annual.pending).toBe('Onay bekliyor');
    expect(tr.annual.entry.reopenRequired).toBe('Yeniden aç gerekir');
    expect(en.annual.entry.reopenRequired).toBe('Reopening required');
    expect([trInvoice.slot.open, tr.grid.open, tr.grid.clickMissing]).toEqual([
      'fatura yok',
      'fatura yok',
      'Girmek için faturası olmayan bir aya tıklayın.',
    ]);
    expect([enInvoice.slot.open, en.grid.open, en.grid.clickMissing]).toEqual([
      'no invoice',
      'no invoice',
      'Click a month with no invoice to enter it.',
    ]);
  });
});
it('§2.1 bounds use Istanbul creation, retirement and supported months', () => {
  expect(
    operatingBounds(
      { createdAt: '2026-02-28T21:00:00Z', retiredAt: '2026-03-12T12:00:00Z' },
      new Date('2026-04-01'),
    ),
  ).toEqual({ min: '2026-03', max: '2026-03' });
  expect(operatingBounds({ createdAt: '1999-01-01', retiredAt: null }, new Date('2101-01-01'))).toEqual({
    min: '2000-01',
    max: '2100-12',
  });
  expect(locations.closure).toMatchObject({
    question: 'Son faaliyet ayı?',
    close: 'Konumu kapat',
    reopen: 'Yeniden aç',
  });
  expect(closureLabel(locations.closure.closed, '2026-03', 'tr')).toBe('Kapandı · Mart 2026');
});
it('§1.2 accepts zero in both locales while preserving evidence checks', () => {
  for (const locale of ['tr', 'en'] as const)
    expect(checkActivityValue('0', locale)).toMatchObject({ ok: true, value: 0 });
  const row = { category: 'Electricity', activityValue: 0, evidenceCount: 0, status: 'draft' } as const;
  expect(evidenceCell(row)).toEqual({ kind: 'count', count: 0 });
  expect(isTrueZero({ ...row, parameters: { selfGeneratedKwh: 1 } })).toBe(false);
  expect(isTrueZero(row)).toBe(true);
  expect(needsEvidenceBeforeSubmit(row)).toBe(false);
  expect(
    needsEvidenceBeforeSubmit({
      ...row,
      category: 'Refrigerants',
      parameters: { equipment: [{ refillKg: 1 }] },
    }),
  ).toBe(true);
});
it('keeps an explicit company fallback and rejects mixed or corrupted targets', () => {
  const link = dashboardEntryLink({
    entry: 'eligible',
    kind: 'location_month',
    reason: 'no_record',
    category: 'Electricity',
    period: 'January',
    reportingYear: 2025,
    subsidiaryId: 'A',
    subsidiaryName: 'Name',
    activityType: null,
    locationId: null,
    locationName: null,
  });
  const query = link.split('?')[1];
  expect(parseDashboardEntry(new URLSearchParams(query))).toMatchObject({
    locationId: null,
    year: 2025,
    periodValue: 'January',
  });
  for (const extra of ['copyFrom=a', 'year=2026', 'locationId=', 'activityType=unknown'])
    expect(parseDashboardEntry(new URLSearchParams(query + '&' + extra))).toBeNull();
});

it('validates the saved identity separately from the period of a company obligation', () => {
  const base = 'from=dashboard-completeness&year=2025&subsidiaryId=A&recordId=R&';
  const parse = (fields: string) => parseDashboardEntry(new URLSearchParams(base + fields));
  const monthly = 'period=monthly&periodValue=January&category=';
  const annual = 'period=annual&periodValue=Annual&category=';
  const site = parse(monthly + 'Electricity&locationId=S')!;
  const saved = {
    id: 'R',
    subsidiaryId: 'A',
    locationId: 'S',
    reportingYear: 2025,
    category: 'Electricity',
    reportingPeriod: 'monthly',
    periodValue: 'January',
  } as ActivityRecordDTO;
  expect(matchesDashboardRecord(site, saved)).toBe(true);
  for (const change of [
    { id: 'other' },
    { subsidiaryId: 'B' },
    { locationId: null },
    { reportingYear: 2024 },
    { category: 'Water' },
    { periodValue: 'March' },
  ]) {
    expect(matchesDashboardRecord(site, { ...saved, ...change } as ActivityRecordDTO)).toBe(false);
  }
  expect(matchesDashboardRecord(parse(monthly + 'Electricity')!, saved)).toBe(false);
  for (const fields of [
    monthly + 'Mobile+Combustion',
    annual + 'Fuel',
    annual + 'Fugitive+Gas&activityType=gas_network_leakage',
  ]) {
    const target = parse(fields)!;
    expect(
      matchesDashboardRecord(target, { ...saved, category: target.category, periodValue: 'March' }),
    ).toBe(true);
  }
  expect(parse(annual + 'Fugitive+Gas')).toBeNull();
  expect(parse(monthly + 'Fuel')).toBeNull();
  expect(parse(monthly + 'Mobile+Combustion&locationId=S')).toBeNull();
  expect(
    parseDashboardEntry(new URLSearchParams(base.replace('2025', '02025') + monthly + 'Water')),
  ).toBeNull();
});
