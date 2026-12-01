import { describe, expect, it } from 'vitest';
import {
  BULK_TOTAL_LABELS,
  bulkDecimalsWithin,
  bulkFilePeriod,
  bulkPeriodOfDate,
  decideBulkNumberFormat,
  findBulkTotalRows,
  foldBulkHeader,
  isBulkTotalLabel,
  isKnownBulkHeader,
  readBulkDate,
  readBulkNumber,
  rowSaysTotal,
  suggestBulkColumn,
  sumBulkDecimals,
  type BulkCell,
} from './bulk-reading';
import { REPORTING_YEAR_MAX, REPORTING_YEAR_MIN } from './index';

const text = (value: string): BulkCell => ({ value, kind: 'text' });
const num = (value: number | string): BulkCell => ({ value: String(value), kind: 'number' });
const dateCell = (value: string, written?: string): BulkCell => ({ value, kind: 'date', ...(written ? { written } : {}) });

describe('header comparison (item 12: exact known header, never fuzzy)', () => {
  it('folds case, Turkish letters and surrounding spaces only', () => {
    expect(foldBulkHeader('  MİKTAR ')).toBe('miktar');
    expect(foldBulkHeader('İŞLEM TARİHİ')).toBe(foldBulkHeader('işlem tarihi'));
    expect(foldBulkHeader('Müşteri  Adı')).toBe('musteri adi');
    expect(isKnownBulkHeader('MİKTAR', ['Miktar'])).toBe(true);
    expect(isKnownBulkHeader('MIKTAR (LT)', ['Miktar (LT)'])).toBe(true);
  });

  it('never matches a resemblance, a prefix or other punctuation', () => {
    expect(isKnownBulkHeader('Miktar LT', ['Miktar (LT)'])).toBe(false);
    expect(isKnownBulkHeader('Miktarı', ['Miktar'])).toBe(false);
    expect(isKnownBulkHeader('Toplam Miktar', ['Miktar'])).toBe(false);
    expect(isKnownBulkHeader('Mktar', ['Miktar'])).toBe(false);
    expect(isKnownBulkHeader('', [''])).toBe(false);
  });

  it('suggests by priority order, skips empty and taken columns, else nothing', () => {
    const columns = [
      { index: 0, header: 'Filo' },
      { index: 1, header: 'FİRMA' },
      { index: 2, header: 'Şirket', empty: true },
    ];
    // "Firma" precedes "Filo" in the list; "Şirket" precedes both but its column is empty.
    expect(suggestBulkColumn(['Şirket', 'Firma', 'Filo'], columns)).toBe(1);
    expect(suggestBulkColumn(['Şirket', 'Firma', 'Filo'], columns, new Set([1]))).toBe(0);
    expect(suggestBulkColumn(['Unvan'], columns)).toBeNull();
  });
});

describe('numbers: one format per column', () => {
  it('reads a Turkish text column (spec scenario: "1.234,56" and "987,5")', () => {
    const cells = [text('1.234,56'), text('987,5')];
    const decision = decideBulkNumberFormat(cells);
    expect(decision).toEqual({ format: 'tr', basis: 'values', turkishCells: 2, englishCells: 0 });
    expect(cells.map((c) => readBulkNumber(c, decision.format))).toEqual([
      { ok: true, decimal: '1234.56' },
      { ok: true, decimal: '987.5' },
    ]);
  });

  it('reads an English text column', () => {
    const cells = [text('1,234.56'), text('987.5'), text('12')];
    const decision = decideBulkNumberFormat(cells);
    expect(decision.format).toBe('en');
    expect(decision.basis).toBe('values');
    expect(cells.map((c) => readBulkNumber(c, 'en'))).toEqual([
      { ok: true, decimal: '1234.56' },
      { ok: true, decimal: '987.5' },
      { ok: true, decimal: '12' },
    ]);
  });

  it('tolerates a stray cell: the majority decides, the stray row alone is invalid', () => {
    const cells = [text('1.234,56'), text('45,10'), text('987,5'), text('3.5'), text('abc')];
    const decision = decideBulkNumberFormat(cells);
    expect(decision).toMatchObject({ format: 'tr', basis: 'values', turkishCells: 3, englishCells: 1 });
    expect(readBulkNumber(text('3.5'), 'tr')).toEqual({ ok: false, reason: 'invalid_number' });
    expect(readBulkNumber(text('abc'), 'tr')).toEqual({ ok: false, reason: 'invalid_number' });
    expect(readBulkNumber(text('45,10'), 'tr')).toEqual({ ok: true, decimal: '45.10' });
  });

  it('never decides from an ambiguous cell, and says so when it falls back', () => {
    // "1.234" is 1234 in Turkish and 1.234 in English; "1234" reads alike in both.
    const cells = [text('1.234'), text('1,234'), text('1234')];
    expect(decideBulkNumberFormat(cells)).toEqual({ format: 'tr', basis: 'fallback', turkishCells: 0, englishCells: 0 });
    expect(decideBulkNumberFormat(cells, 'en').format).toBe('en');
    // A tie falls back too.
    expect(decideBulkNumberFormat([text('1,5'), text('1.5')], 'en')).toMatchObject({ format: 'en', basis: 'fallback' });
  });

  it('reads Excel numbers as they are, whatever the column format, and ignores them in the decision', () => {
    expect(decideBulkNumberFormat([num(1234.56), num(3)]).basis).toBe('fallback');
    expect(readBulkNumber(num(1234.56), 'tr')).toEqual({ ok: true, decimal: '1234.56' });
    expect(readBulkNumber(num(1234.56), 'en')).toEqual({ ok: true, decimal: '1234.56' });
    // A formula's float noise is the number Excel shows.
    expect(readBulkNumber(num(3 * 1.1), 'tr')).toEqual({ ok: true, decimal: '3.3' });
    expect(readBulkNumber(num(1e-7), 'tr')).toEqual({ ok: true, decimal: '0.0000001' });
  });

  it('refuses malformed grouping, blanks and non-number cells', () => {
    expect(readBulkNumber(text('1.23,5'), 'tr')).toEqual({ ok: false, reason: 'invalid_number' });
    expect(readBulkNumber(text('12,34.5'), 'en')).toEqual({ ok: false, reason: 'invalid_number' });
    expect(readBulkNumber(text('1 234,5'), 'tr')).toEqual({ ok: false, reason: 'invalid_number' });
    expect(readBulkNumber(text('   '), 'tr')).toEqual({ ok: false, reason: 'empty' });
    expect(readBulkNumber(null, 'tr')).toEqual({ ok: false, reason: 'empty' });
    expect(readBulkNumber({ value: 'TRUE', kind: 'boolean' }, 'tr')).toEqual({ ok: false, reason: 'invalid_number' });
    expect(readBulkNumber(dateCell('2025-03-14T00:00:00.000Z'), 'tr')).toEqual({ ok: false, reason: 'invalid_number' });
  });

  it('keeps a sign (the form decides a negative), and no sign on zero', () => {
    expect(readBulkNumber(text('-12,5'), 'tr')).toEqual({ ok: true, decimal: '-12.5' });
    expect(readBulkNumber(text('-0,00'), 'tr')).toEqual({ ok: true, decimal: '0.00' });
    expect(readBulkNumber(text('007'), 'en')).toEqual({ ok: true, decimal: '7' });
  });
});

describe('exact decimals', () => {
  it('sums exactly and compares within a tolerance', () => {
    expect(sumBulkDecimals(['0.1', '0.2'])).toBe('0.3');
    expect(sumBulkDecimals(['1063985.33', '729586.95'])).toBe('1793572.28');
    expect(sumBulkDecimals(['5', '-7.25'])).toBe('-2.25');
    expect(sumBulkDecimals([])).toBe('0');
    expect(bulkDecimalsWithin('100.01', '100', '0.01')).toBe(true);
    expect(bulkDecimalsWithin('100', '100.011', '0.01')).toBe(false);
  });
});

describe('dates and periods', () => {
  it('pins the year bounds to the manual form', () => {
    expect(readBulkDate(text('31.12.1999'))).toBeNull();
    expect(readBulkDate(text(`01.01.${REPORTING_YEAR_MIN}`))).not.toBeNull();
    expect(readBulkDate(text(`31.12.${REPORTING_YEAR_MAX}`))).not.toBeNull();
    expect(readBulkDate(text(`01.01.${REPORTING_YEAR_MAX + 1}`))).toBeNull();
    expect(bulkFilePeriod('annual', REPORTING_YEAR_MIN - 1)).toBeNull();
  });

  it('reads an ISO date (spec scenario: "2025-03-14" is March 2025)', () => {
    const date = readBulkDate(text('2025-03-14'));
    expect(date).toEqual({ year: 2025, month: 3, day: 14, hour: 0, minute: 0, second: 0, hasTime: false });
    expect(bulkPeriodOfDate(date!)).toEqual({ kind: 'monthly', year: 2025, month: 3 });
  });

  it('reads dd.mm.yyyy with a time (spec scenario: "14.03.2025 08:41" is March 2025)', () => {
    expect(readBulkDate(text('14.03.2025 08:41'))).toEqual({ year: 2025, month: 3, day: 14, hour: 8, minute: 41, second: 0, hasTime: true });
    expect(readBulkDate(text('4.3.2025'))).toMatchObject({ year: 2025, month: 3, day: 4 });
    expect(readBulkDate(text('2025-03-14 08:41:07'))).toMatchObject({ hour: 8, minute: 41, second: 7 });
    expect(readBulkDate(text('2025-03-14T08:41:07+03:00'))).toMatchObject({ day: 14, hour: 8 });
  });

  it('reads an Excel serial date, with and without a time, in both date systems', () => {
    expect(readBulkDate(num(45730))).toEqual({ year: 2025, month: 3, day: 14, hour: 0, minute: 0, second: 0, hasTime: false });
    expect(readBulkDate(num(45730 + 521 / 1440))).toEqual({ year: 2025, month: 3, day: 14, hour: 8, minute: 41, second: 0, hasTime: true });
    expect(readBulkDate(num(45730 - 1462), { date1904: true })).toMatchObject({ year: 2025, month: 3, day: 14 });
  });

  it('reads a date cell as the file shows it, with no zone shift', () => {
    // The reader writes a serial's fields as a UTC instant.
    expect(readBulkDate(dateCell('2025-03-31T23:50:00.000Z'))).toMatchObject({ month: 3, day: 31, hour: 23, minute: 50 });
    // An ISO date cell as written: its zone ignored, so March stays March.
    expect(readBulkDate(dateCell('2025-03-31T20:50:00.000Z', '2025-03-31T23:50:00+03:00'))).toMatchObject({ month: 3, day: 31, hour: 23 });
  });

  it('says whether a date carries a time (owner decision 2026-12-01: repeats key by time, else by occurrence)', () => {
    // Text: a written time part is a time, midnight included.
    expect(readBulkDate(text('14.03.2025'))!.hasTime).toBe(false);
    expect(readBulkDate(text('14.03.2025 08:41'))!.hasTime).toBe(true);
    expect(readBulkDate(text('14.03.2025 00:00'))!.hasTime).toBe(true);
    expect(readBulkDate(text('2025-03-14'))!.hasTime).toBe(false);
    expect(readBulkDate(text('2025-03-14T00:00:00'))!.hasTime).toBe(true);
    expect(readBulkDate(text('2025-03-14 08:41:07+03:00'))!.hasTime).toBe(true);
    // A serial: a fractional day is a time; a whole day is none.
    expect(readBulkDate(num(45730))!.hasTime).toBe(false);
    expect(readBulkDate(num(45730.5))!.hasTime).toBe(true);
    // A date cell stores a date-only value as midnight: midnight is no time.
    expect(readBulkDate(dateCell('2025-03-14T00:00:00.000Z'))!.hasTime).toBe(false);
    expect(readBulkDate(dateCell('2025-03-14T08:41:00.000Z'))!.hasTime).toBe(true);
    expect(readBulkDate(dateCell('2025-03-13T21:00:00.000Z', '2025-03-14T00:00:00+03:00'))!.hasTime).toBe(false);
    expect(readBulkDate(dateCell('2025-03-14T05:41:00.000Z', '2025-03-14T08:41:00+03:00'))!.hasTime).toBe(true);
  });

  it('has no date for other shapes, impossible days and non-date cells', () => {
    for (const value of ['14/03/2025', '03-14-2025', '2025.03.14', '32.01.2025', '29.02.2025', '14.03.2025 24:00', 'mart', '45730']) {
      expect(readBulkDate(text(value)), value).toBeNull();
    }
    expect(readBulkDate(text('2025-03-14T08:41+99:00'))).toBeNull();
    expect(readBulkDate(num(-3))).toBeNull();
    expect(readBulkDate({ value: 'TRUE', kind: 'boolean' })).toBeNull();
    expect(readBulkDate(null)).toBeNull();
  });

  it('checks a period chosen for the file', () => {
    expect(bulkFilePeriod('annual', 2025)).toEqual({ kind: 'annual', year: 2025 });
    expect(bulkFilePeriod('monthly', 2025, 3)).toEqual({ kind: 'monthly', year: 2025, month: 3 });
    expect(bulkFilePeriod('monthly', 2025)).toBeNull();
    expect(bulkFilePeriod('monthly', 2025, 13)).toBeNull();
    expect(bulkFilePeriod('annual', 2025, 3)).toBeNull();
    expect(bulkFilePeriod('annual', 2025.5)).toBeNull();
  });
});

describe('total rows', () => {
  const row = (label: string | null, quantity: string | null) => ({
    cells: [label === null ? null : text(label), quantity === null ? null : text(quantity)],
    quantity,
  });

  it('knows the three labels, case, Turkish letters and punctuation aside', () => {
    expect(BULK_TOTAL_LABELS).toEqual(['TOPLAM', 'GENEL TOPLAM', 'TOTAL']);
    for (const label of ['TOPLAM', 'toplam', 'Genel Toplam:', 'GENEL  TOPLAM', 'Total']) {
      expect(isBulkTotalLabel(label), label).toBe(true);
    }
    for (const label of ['Toplam Miktar', 'Total Oil', 'ARA TOPLAM X', 'TOPLAMA']) {
      expect(isBulkTotalLabel(label), label).toBe(false);
    }
  });

  it('takes a TOPLAM row as a total wherever it stands, by its label position only', () => {
    expect(rowSaysTotal([null, text(' '), text('GENEL TOPLAM'), num(5)])).toBe(true);
    // A brand cell "TOTAL" in an ordinary row is not a label.
    expect(rowSaysTotal([text('34ABC123'), text('TOTAL'), num(5)])).toBe(false);
    const rows = [row('ACME', '10'), row('TOPLAM', '10'), row('ACME', '20'), row('ACME', '7')];
    expect(findBulkTotalRows(rows)).toEqual([{ index: 1, rule: 'label' }]);
  });

  it('takes the last row equal to the sum of the rows before it within 0.01 (spec: 52 rows → 51 taken)', () => {
    const rows = Array.from({ length: 51 }, (_, i) => row('Depo', `${1000 + i},25`.replace(',', '.')));
    const sum = sumBulkDecimals(rows.map((r) => r.quantity!));
    expect(findBulkTotalRows([...rows, row(null, sum)])).toEqual([{ index: 51, rule: 'sum' }]);
    // Within ±0.01, both ways.
    const plus = sumBulkDecimals([sum, '0.01']);
    const minus = sumBulkDecimals([sum, '-0.01']);
    expect(findBulkTotalRows([...rows, row(null, plus)])).toEqual([{ index: 51, rule: 'sum' }]);
    expect(findBulkTotalRows([...rows, row(null, minus)])).toEqual([{ index: 51, rule: 'sum' }]);
  });

  it('keeps a last row that is not the sum', () => {
    const rows = [row('A', '10'), row('A', '20'), row('A', '30.02')];
    expect(findBulkTotalRows(rows)).toEqual([]);
    expect(findBulkTotalRows([row('A', '10'), row('A', '20'), row('A', '29.98')])).toEqual([]);
  });

  it('keeps a last row equal to the one row before it, and a zero last row', () => {
    expect(findBulkTotalRows([row('A', '50'), row('A', '50')])).toEqual([]);
    expect(findBulkTotalRows([row('A', '0'), row('A', '0'), row('A', '0')])).toEqual([]);
    expect(findBulkTotalRows([])).toEqual([]);
  });

  it('leaves labelled rows and unreadable quantities out of the sum', () => {
    const rows = [row('A', '10'), row('A', null), row('A', '20'), row('TOPLAM', '30'), row(null, '30')];
    expect(findBulkTotalRows(rows)).toEqual([
      { index: 3, rule: 'label' },
      { index: 4, rule: 'sum' },
    ]);
  });
});
