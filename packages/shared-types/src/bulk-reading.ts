/**
 * Bulk upload's reading rules (Phase 3, design D9; bug report v5 item 12,
 * reading rules): how a header is compared, how a column's numbers are
 * read, how a cell becomes a date and a period, and which rows are total rows.
 * Pure functions over cells, the same for every category, so the API's
 * preview, its send and the web's columns step read one file one way.
 *
 * No runtime import from `./index`: `index.ts` re-exports this module. The
 * reporting-year bounds are spelled out below; `bulk-reading.spec.ts` pins
 * them to `REPORTING_YEAR_MIN` / `REPORTING_YEAR_MAX`.
 */

// ── Cells ───────────────────────────────────────────────────────────────────

/** What the file stored a cell as; the worksheet reader's `SheetCellKind`. */
export type BulkCellKind = 'number' | 'date' | 'text' | 'boolean' | 'error';

/**
 * One cell as the worksheet reader returns it (structurally its `SheetCell`):
 * `value` is the cell as the user sees it — a number cell's number, a date
 * cell's instant as ISO text in UTC — and `written` an ISO date cell's text as
 * the file wrote it.
 */
export interface BulkCell {
  value: string;
  kind: BulkCellKind;
  written?: string;
}

/** A cell that is absent or holds only white space. */
export function isBlankBulkCell(cell: BulkCell | null | undefined): boolean {
  return cell === null || cell === undefined || cell.value.trim().length === 0;
}

// ── Folding ─────────────────────────────────────────────────────────────────

/**
 * Text folded for comparison: lower case, Turkish letter variants made equal
 * (ı/I/İ → i, ş → s, ğ → g, ü → u, ö → o, ç → c, and any other Latin
 * diacritic dropped), white space runs made one space, surrounding space
 * trimmed. Punctuation is kept: "Miktar (LT)" is not "Miktar LT".
 */
export function foldBulkText(text: string): string {
  return text
    .normalize('NFD')
    // Latin diacritics only, after a Latin letter (as `foldCompanyName`).
    .replace(/(\p{Script=Latin})[̀-ͯ]+/gu, '$1')
    .normalize('NFC')
    .replace(/ı/g, 'i')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
}

// ── Headers ─────────────────────────────────────────────────────────────────

/** A header folded for comparison (`foldBulkText`). */
export function foldBulkHeader(header: string): string {
  return foldBulkText(header);
}

/**
 * Whether a file's header IS one of the known names: equality of the folded
 * texts, never a resemblance, a prefix or a substring.
 */
export function isKnownBulkHeader(header: string, knownHeaders: readonly string[]): boolean {
  const folded = foldBulkHeader(header);
  return folded.length > 0 && knownHeaders.some((known) => foldBulkHeader(known) === folded);
}

/** One column of a file as the columns step sees it. */
export interface BulkHeaderColumn {
  /** The column's position in the file (0- or 1-based, the caller's choice; returned as given). */
  index: number;
  header: string;
  /** Whether the column holds no value below its header: an empty column is never suggested. */
  empty?: boolean;
}

/**
 * The column suggested for a field: the first known name, in priority order,
 * that a non-empty column's header equals (the leftmost such column); null
 * when none does. `taken` columns are already suggested for another field.
 */
export function suggestBulkColumn(
  knownHeaders: readonly string[],
  columns: readonly BulkHeaderColumn[],
  taken: ReadonlySet<number> = new Set(),
): number | null {
  for (const known of knownHeaders) {
    const wanted = foldBulkHeader(known);
    const column = columns.find(
      (c) => c.empty !== true && !taken.has(c.index) && foldBulkHeader(c.header) === wanted,
    );
    if (column !== undefined) return column.index;
  }
  return null;
}

// ── Numbers ─────────────────────────────────────────────────────────────────

/** How a column's text numbers are written: Turkish 1.234,56 or English 1,234.56. */
export const BULK_NUMBER_FORMATS = ['tr', 'en'] as const;
export type BulkNumberFormat = (typeof BULK_NUMBER_FORMATS)[number];

/** Turkish: dots group thousands (optional, in threes), a comma before the decimals. */
const TR_NUMBER = /^(-?)(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/;
/** English: commas group thousands (optional, in threes), a point before the decimals. */
const EN_NUMBER = /^(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/;
/** `[-]digits[.digits]e[±]digits`, as `String(number)` writes a very large or small one. */
const EXPONENT = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i;
const PLAIN = /^(-?)(\d+)(?:\.(\d+))?$/;

interface Digits {
  negative: boolean;
  integer: string;
  fraction: string;
}

/** Plain decimal text: no leading zeros, the fraction as given, no sign on zero. */
function decimalText({ negative, integer, fraction }: Digits): string {
  const whole = integer.replace(/^0+(?=\d)/, '');
  const zero = !/[1-9]/.test(whole + fraction);
  const body = fraction.length > 0 ? `${whole}.${fraction}` : whole;
  return negative && !zero ? `-${body}` : body;
}

function plainDigits(text: string): Digits | null {
  const plain = PLAIN.exec(text);
  if (plain) return { negative: plain[1] === '-', integer: plain[2]!, fraction: plain[3] ?? '' };
  const exponent = EXPONENT.exec(text);
  if (!exponent) return null;
  const digits = `${exponent[2]}${exponent[3] ?? ''}`;
  const point = exponent[2]!.length + Number(exponent[4]);
  if (!Number.isSafeInteger(point) || Math.abs(point) > 400) return null;
  const negative = exponent[1] === '-';
  if (point <= 0) return { negative, integer: '0', fraction: '0'.repeat(-point) + digits };
  if (point >= digits.length) return { negative, integer: digits + '0'.repeat(point - digits.length), fraction: '' };
  return { negative, integer: digits.slice(0, point), fraction: digits.slice(point) };
}

/** A text number in one format, as plain decimal text; null when it is not one in that format. */
function parseTextNumber(text: string, format: BulkNumberFormat): string | null {
  const match = (format === 'tr' ? TR_NUMBER : EN_NUMBER).exec(text.trim());
  if (!match) return null;
  const group = format === 'tr' ? /\./g : /,/g;
  return decimalText({ negative: match[1] === '-', integer: match[2]!.replace(group, ''), fraction: match[3] ?? '' });
}

/**
 * The one format a text cell can only be read in: "1.234,56" and "987,5" are
 * Turkish, "1,234.56" and "987.5" English. A text both formats read alike
 * ("1234") or differently ("1.234", "1,234") tells nothing; neither does a
 * text that is no number.
 */
function textFormatVote(text: string): BulkNumberFormat | null {
  const tr = parseTextNumber(text, 'tr');
  const en = parseTextNumber(text, 'en');
  if (tr !== null && en === null) return 'tr';
  if (en !== null && tr === null) return 'en';
  return null;
}

/** The format a column is read in, and why. */
export interface BulkNumberFormatDecision {
  format: BulkNumberFormat;
  /**
   * `values`: the column's text cells chose it, by a majority of the cells
   * only one format reads. `fallback`: no cell told the formats apart, or the
   * two tied, and the caller's fallback was taken — the preview states it.
   */
  basis: 'values' | 'fallback';
  /** Text cells only the Turkish format reads. */
  turkishCells: number;
  /** Text cells only the English format reads. */
  englishCells: number;
}

/**
 * Decides a column's number format once, from its text cells (number cells
 * are read as they are and take no part). The majority of the cells that only
 * one format can read decides, so a stray cell in the other format does not
 * turn the column: it is then an invalid number in its row alone.
 */
export function decideBulkNumberFormat(
  cells: Iterable<BulkCell | null | undefined>,
  fallback: BulkNumberFormat = 'tr',
): BulkNumberFormatDecision {
  let turkishCells = 0;
  let englishCells = 0;
  for (const cell of cells) {
    if (cell === null || cell === undefined || cell.kind !== 'text') continue;
    const vote = textFormatVote(cell.value);
    if (vote === 'tr') turkishCells += 1;
    else if (vote === 'en') englishCells += 1;
  }
  if (turkishCells === englishCells) return { format: fallback, basis: 'fallback', turkishCells, englishCells };
  return { format: turkishCells > englishCells ? 'tr' : 'en', basis: 'values', turkishCells, englishCells };
}

/** A cell read as a number: plain decimal text (`-1234.56`), exact, with the precision the file gives. */
export type BulkNumberRead = { ok: true; decimal: string } | { ok: false; reason: 'empty' | 'invalid_number' };

/**
 * A cell read as a number: a number cell as its number (to the 15 significant
 * digits Excel shows); a text cell in the column's format only; a date, a
 * boolean or an error is no number. A blank cell is `empty`, not invalid.
 */
export function readBulkNumber(cell: BulkCell | null | undefined, format: BulkNumberFormat): BulkNumberRead {
  if (isBlankBulkCell(cell)) return { ok: false, reason: 'empty' };
  const { kind, value } = cell!;
  if (kind === 'number') {
    const number = Number(value);
    const digits = Number.isFinite(number) ? plainDigits(String(Number(number.toPrecision(15)))) : null;
    return digits === null ? { ok: false, reason: 'invalid_number' } : { ok: true, decimal: decimalText(digits) };
  }
  if (kind === 'text') {
    const decimal = parseTextNumber(value, format);
    return decimal === null ? { ok: false, reason: 'invalid_number' } : { ok: true, decimal };
  }
  return { ok: false, reason: 'invalid_number' };
}

// ── Exact decimal arithmetic ────────────────────────────────────────────────

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

function scaled(decimal: string, scale: number): bigint {
  const match = DECIMAL.exec(decimal);
  if (!match) throw new Error(`not a plain decimal: ${decimal}`);
  const fraction = match[3] ?? '';
  const units = BigInt(match[2]! + fraction.padEnd(scale, '0'));
  return match[1] === '-' ? -units : units;
}

const scaleOf = (decimal: string): number => {
  const point = decimal.indexOf('.');
  return point < 0 ? 0 : decimal.length - point - 1;
};

function fromScaled(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const body = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${body}` : body;
}

/**
 * The exact sum of plain decimals, with as many decimals as the most precise
 * term (`'0'` for none): a file's total of 45,000 rows is never a float sum.
 */
export function sumBulkDecimals(values: Iterable<string>): string {
  const terms = [...values];
  if (terms.length === 0) return '0';
  const scale = Math.max(...terms.map(scaleOf));
  return fromScaled(terms.reduce((total, term) => total + scaled(term, scale), 0n), scale);
}

/** Whether two plain decimals differ by at most `tolerance` (inclusive), exactly. */
export function bulkDecimalsWithin(a: string, b: string, tolerance: string): boolean {
  const scale = Math.max(scaleOf(a), scaleOf(b), scaleOf(tolerance));
  const difference = scaled(a, scale) - scaled(b, scale);
  return (difference < 0n ? -difference : difference) <= scaled(tolerance, scale);
}

// ── Dates and periods ───────────────────────────────────────────────────────

/** `REPORTING_YEAR_MIN` / `MAX`, spelled out (no runtime import from `./index`; a spec pins them equal). */
const YEAR_MIN = 2000;
const YEAR_MAX = 2100;

/** A date and time as the file writes it, with no time-zone shift. */
export interface BulkDateTime {
  year: number;
  /** 1–12. */
  month: number;
  /** 1–31. */
  day: number;
  hour: number;
  minute: number;
  second: number;
  /**
   * Whether the cell carries a time of day (owner decision 2026-12-01): a text
   * date with a written time part (`14.03.2025 08:41`, `2025-03-14T00:00`),
   * a serial number with a fractional day, or a date cell whose time is not
   * midnight. A date cell at exactly midnight carries none — a spreadsheet
   * stores a date-only cell as midnight. The bulk repeat rule keys a row with
   * no time and no record number by its occurrence in the file.
   */
  hasTime: boolean;
}

/** `dd.mm.yyyy`, day and month of one or two digits, optional time to the second (a fraction ignored). */
const DOTTED_DATE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?$/;
/** `yyyy-mm-dd`, optional time (`T` or a space) to the second, optional zone (ignored). */
const ISO_DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?$/i;

/** `written`: a time part was written (text), or null to take a non-midnight time as one (a date cell, a serial). */
function dateTime(fields: readonly number[], written: boolean | null): BulkDateTime | null {
  const [year, month, day, hour, minute, second] = fields as [number, number, number, number, number, number];
  if (year < YEAR_MIN || year > YEAR_MAX || month < 1 || month > 12 || day < 1) return null;
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const hasTime = written ?? (hour !== 0 || minute !== 0 || second !== 0);
  return { year, month, day, hour, minute, second, hasTime };
}

/** `textTime`: true for a text cell (a written time part is a time), false for a date cell's written text (midnight is none). */
function fromIsoText(text: string, textTime: boolean): BulkDateTime | null {
  const iso = ISO_DATE.exec(text.trim());
  if (!iso) return null;
  // The zone is ignored, but only a zone that is one: +99:99 is not.
  if (iso[7] !== undefined && (Number(iso[7]) > 23 || Number(iso[8]) > 59)) return null;
  return dateTime(
    [1, 2, 3, 4, 5, 6].map((i) => Number(iso[i] ?? 0)),
    textTime ? iso[4] !== undefined : null,
  );
}

/** The UTC fields of an instant, rounded to the second (a serial's float noise); a non-midnight time is a time. */
function fromInstant(ms: number): BulkDateTime | null {
  if (!Number.isFinite(ms)) return null;
  const at = new Date(Math.round(ms / 1000) * 1000);
  if (Number.isNaN(at.getTime())) return null;
  return dateTime([
    at.getUTCFullYear(),
    at.getUTCMonth() + 1,
    at.getUTCDate(),
    at.getUTCHours(),
    at.getUTCMinutes(),
    at.getUTCSeconds(),
  ], null);
}

/** Serial 25569 is 1970-01-01 (exceljs's conversion, the 1900 system); a 1904 workbook is 1462 days later. */
const SERIAL_EPOCH = 25569;
const DATE1904_OFFSET = 1462;

/**
 * A cell read as a date and time, the wall clock as the file writes it, no
 * zone shift: a spreadsheet date (a date cell, or an Excel serial number in
 * the date column), a `dd.mm.yyyy` text, or a `yyyy-mm-dd` text — each with
 * or without a time (`hasTime` says which). Null for anything else, for a
 * day the calendar does not have, and for a year the manual form refuses
 * (outside 2000–2100): the row has no date.
 */
export function readBulkDate(cell: BulkCell | null | undefined, options: { date1904?: boolean } = {}): BulkDateTime | null {
  if (isBlankBulkCell(cell)) return null;
  const { kind, value, written } = cell!;
  if (kind === 'date') {
    // An ISO date cell as written; else the reader's UTC instant of the serial,
    // whose UTC fields are the ones the file shows (Excel stores no zone).
    if (written !== undefined) return fromIsoText(written, false);
    return /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value) ? fromInstant(Date.parse(value)) : null;
  }
  if (kind === 'number') {
    const serial = Number(value);
    if (!Number.isFinite(serial) || serial <= 0) return null;
    const days = serial - SERIAL_EPOCH + (options.date1904 === true ? DATE1904_OFFSET : 0);
    return fromInstant(days * 86_400_000);
  }
  if (kind !== 'text') return null;
  const text = value.trim();
  const dotted = DOTTED_DATE.exec(text);
  if (dotted)
    return dateTime(
      [dotted[3], dotted[2], dotted[1], dotted[4], dotted[5], dotted[6]].map((v) => Number(v ?? 0)),
      dotted[4] !== undefined,
    );
  return fromIsoText(text, true);
}

/** The cadences a bulk period takes: a row's month, or one month or one year for the whole file. */
export const BULK_PERIOD_KINDS = ['monthly', 'annual'] as const;
export type BulkPeriodKind = (typeof BULK_PERIOD_KINDS)[number];

/** A row's period: the month of its date, or the file's month or year. */
export type BulkPeriod = { kind: 'monthly'; year: number; month: number } | { kind: 'annual'; year: number };

/** A row's period from its date: the date's month. */
export function bulkPeriodOfDate(date: BulkDateTime): BulkPeriod {
  return { kind: 'monthly', year: date.year, month: date.month };
}

/**
 * A period chosen once for a file, checked: a year the manual form takes
 * (2000–2100) and, for a month, 1–12. Null otherwise.
 */
export function bulkFilePeriod(kind: BulkPeriodKind, year: number, month?: number | null): BulkPeriod | null {
  if (!Number.isInteger(year) || year < YEAR_MIN || year > YEAR_MAX) return null;
  if (kind === 'annual') return month === undefined || month === null ? { kind, year } : null;
  if (kind !== 'monthly' || typeof month !== 'number' || !Number.isInteger(month) || month < 1 || month > 12) return null;
  return { kind, year, month };
}

// ── Total rows ──────────────────────────────────────────────────────────────

/** The labels of a total row, as the bug report writes them. */
export const BULK_TOTAL_LABELS = Object.freeze(['TOPLAM', 'GENEL TOPLAM', 'TOTAL'] as const);

/** The last row equals the sum of the rows before it within this many units (±0.01). */
export const BULK_TOTAL_TOLERANCE = '0.01';

const labelKey = (text: string): string =>
  foldBulkText(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const TOTAL_LABEL_KEYS: ReadonlySet<string> = new Set(BULK_TOTAL_LABELS.map(labelKey));

/** Whether a text reads exactly as a total label ("Genel Toplam:", "TOTAL"), case, Turkish letters and punctuation aside. */
export function isBulkTotalLabel(text: string): boolean {
  return TOTAL_LABEL_KEYS.has(labelKey(text));
}

/**
 * Whether a row says it is a total: its first non-blank cell is a text that
 * reads exactly TOPLAM, GENEL TOPLAM or TOTAL. Only the row's label position
 * counts and only the whole cell, so a station or brand cell such as "TOTAL"
 * or "Total Oil" in the middle of an ordinary row never turns it into one.
 */
export function rowSaysTotal(cells: readonly (BulkCell | null | undefined)[]): boolean {
  const first = cells.find((cell) => !isBlankBulkCell(cell));
  return first !== undefined && first !== null && first.kind === 'text' && isBulkTotalLabel(first.value);
}

/** One data row as the total-row rules see it, in file order. */
export interface BulkTotalRowInput {
  cells: readonly (BulkCell | null | undefined)[];
  /** The row's quantity as plain decimal text, or null when it has none readable. */
  quantity: string | null;
}

export type BulkTotalRule = 'label' | 'sum';

/**
 * The file's total rows, which are not taken and are shown in the preview:
 * every row that says TOPLAM, GENEL TOPLAM or TOTAL (`rowSaysTotal`), and the
 * LAST row when its quantity equals the sum of the quantities before it
 * within ±0.01. The sum counts the earlier rows with a readable quantity that
 * are not themselves labelled total rows, and needs at least two of them and
 * a positive last quantity — a last row equal to the one row before it is a
 * repeated fill-up, not a total.
 */
export function findBulkTotalRows(rows: readonly BulkTotalRowInput[]): { index: number; rule: BulkTotalRule }[] {
  const labelled = rows.map((row) => rowSaysTotal(row.cells));
  const found: { index: number; rule: BulkTotalRule }[] = [];
  labelled.forEach((isLabel, index) => {
    if (isLabel) found.push({ index, rule: 'label' });
  });
  const last = rows.length - 1;
  const lastQuantity = last >= 0 ? rows[last]!.quantity : null;
  if (last >= 0 && !labelled[last] && lastQuantity !== null && !/^-|^[0.]+$/.test(lastQuantity)) {
    const before = rows
      .slice(0, last)
      .filter((row, index) => !labelled[index] && row.quantity !== null)
      .map((row) => row.quantity!);
    if (before.length >= 2 && bulkDecimalsWithin(lastQuantity, sumBulkDecimals(before), BULK_TOTAL_TOLERANCE)) {
      found.push({ index: last, rule: 'sum' });
    }
  }
  return found;
}
