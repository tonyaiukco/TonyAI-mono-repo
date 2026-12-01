import { isUtf8 } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { BadRequestException } from '@nestjs/common';
import Papa from 'papaparse';
import {
  BULK_FILE_MAX_ROWS,
  BULK_FILE_MAX_SIZE_BYTES,
  BULK_FILE_READ_TIMEOUT_MS,
  BULK_HEADER_SEARCH_ROWS,
  foldBulkHeader,
  isBlankBulkCell,
  readBulkDate,
  type BulkCategoryDefinition,
  type BulkCell,
  type BulkHeaderColumn,
} from '@tonyai/shared-types';
import { errorBody } from '../common/api-error';
import { checkParserDeadline, withParserDeadlineMs } from '../common/work-deadline';
import { extensionOf, requireUtf8 } from './parse-rows';
import { readXls } from './xls-reader';
import { readWorksheet, type SheetCell, type WorkbookSheet } from './xlsx-reader';
import { unreadableWorkbook } from './zip-reader';

/**
 * The bulk upload's file step (Phase 3, design D9; task 8.2): one reader for
 * `.xlsx`, `.xls` and `.csv`, returning one shape whatever the type, so the
 * pure reading rules in `@tonyai/shared-types` (`bulk-reading.ts`) apply
 * unchanged.
 *
 * - **Type.** By extension AND by content: an `.xlsx` is a zip, an `.xls` an
 *   OLE2 compound file, a `.csv` UTF-8 text. A file whose content is one of
 *   the other two types is refused as renamed (`bulk_file_type`); content that
 *   is none of them is refused by its extension's own reader — except that an
 *   `.xls` that is no OLE2 file never reaches SheetJS (unreadable).
 * - **Readers.** `.xlsx` through the streaming reader (`xlsx-reader.ts`,
 *   every defence it has: the unpack budget, the XML bounds, UTF-8, the time
 *   checks between slices); `.csv` through papaparse as the template import
 *   reads it (UTF-8 and NUL refused, the BOM dropped, the delimiter guessed),
 *   in chunks yielding to the event loop; `.xls` through SheetJS in a child
 *   process (`xls-reader.ts`), one at a time, killed at the deadline or past
 *   its memory caps, a file over `XLS_MAX_BYTES` refused before it starts.
 * - **Limits.** The same for every type, checked before a byte is parsed
 *   (size) and while reading (rows, time): `BULK_FILE_LIMITS`.
 * - **Header.** Found among the first `BULK_HEADER_SEARCH_ROWS` populated rows
 *   (`detectBulkHeaderRow`: the row naming the most of the category's known
 *   headers, else by shape), or chosen by the caller; the detected row and
 *   the next few are returned as candidates for a screen to offer.
 *
 * Cells are `BulkCell`s with their column (the worksheet reader's
 * `SheetCell`): a CSV cell is text as written; a spreadsheet's number, date,
 * boolean or error cell keeps that kind, a date-formatted serial reading as
 * its UTC instant with kind `date`, as `readBulkDate` expects. Blank cells and
 * rows are left out.
 */

export type BulkFileType = 'xlsx' | 'xls' | 'csv';

/** One cell: its 1-based column, its value as the user sees it, what the file stored it as. */
export type BulkFileCell = BulkCell & { column: number };

export interface BulkFileRow {
  /** 1-based, as the user's editor numbers it (for a CSV, the record's number). */
  row: number;
  /** The row's non-blank cells, in column order. */
  cells: BulkFileCell[];
}

export interface BulkFileRead {
  type: BulkFileType;
  /** Every tab (a CSV is one, named after the file). */
  sheets: WorkbookSheet[];
  /** The tab read. */
  sheet: WorkbookSheet;
  /** The 1904 date system, for `readBulkDate` on a serial in a number cell. */
  date1904: boolean;
  /** The row found by `detectBulkHeaderRow`; null when none looks like a header. */
  detectedHeaderRow: number | null;
  /** The header row used: the caller's, else the detected one, else the first populated row; null for an empty sheet. */
  headerRow: number | null;
  /** The detected header (else the first populated row) and the next few populated rows, for a screen to offer. */
  headerCandidates: BulkFileRow[];
  /** The header row's columns (1-based `index`), each marked `empty` when no row below holds a value in it. */
  columns: BulkHeaderColumn[];
  /** The populated rows below the header row. */
  rows: BulkFileRow[];
}

export interface BulkFileLimits {
  /** Refused before anything is parsed. */
  maxSizeBytes: number;
  /** Populated rows below the header row. */
  maxRows: number;
  /** The whole read, every type. */
  timeoutMs: number;
  /** What an `.xlsx` may unpack across every part it opens. */
  maxUnpackedBytes: number;
}

/**
 * The published limits (`@tonyai/shared-types` `BULK_FILE_MAX_SIZE_BYTES`,
 * `BULK_FILE_MAX_ROWS`, `BULK_FILE_READ_TIMEOUT_MS`: 32 MB, 60,000 rows and
 * 30 s, the retired fuel upload's, set by the measurement of a file of the
 * documented scale, 44,902 rows) and that upload's unpack budget (128 MiB),
 * which the same measurement set with a sixfold margin.
 */
export const BULK_FILE_LIMITS: Readonly<BulkFileLimits> = Object.freeze({
  maxSizeBytes: BULK_FILE_MAX_SIZE_BYTES,
  maxRows: BULK_FILE_MAX_ROWS,
  timeoutMs: BULK_FILE_READ_TIMEOUT_MS,
  maxUnpackedBytes: 128 * 1024 * 1024,
});

/** The header is looked for among this many populated rows at the top of the sheet (shared-types). */
export { BULK_HEADER_SEARCH_ROWS };
/** Header candidates returned: the detected row and the populated rows after it. */
export const BULK_HEADER_CANDIDATES = 5;

/** An `.xlsx` sheet is parsed in slices of this size, yielding between them (the fuel file's). */
const XLSX_SLICE_BYTES = 64 * 1024;
/** A CSV is handed to papaparse in chunks of this size, yielding between them. */
const CSV_CHUNK_BYTES = 256 * 1024;
/** Excel's own grid and cell limits, applied to a CSV as to a workbook. */
const MAX_COLUMN = 16_384;
const MAX_CELL_TEXT = 32_767;

export interface BulkFileReadOptions {
  /** 0-based tab position (`WorkbookSheet.index`); absent: the first worksheet. Ignored for a CSV. */
  sheetIndex?: number;
  /**
   * The tab by its name, as an earlier read listed it (a stored draft
   * re-read); `sheetIndex` wins when both are given. Ignored for a CSV.
   */
  sheetName?: string;
  /** 1-based header row chosen by the user: one of the first `BULK_HEADER_SEARCH_ROWS` populated rows. */
  headerRow?: number;
  /**
   * The category's known header names (`bulkKnownHeaders`): the row naming
   * the most of them (at least two) is the detected header. Absent or empty:
   * the header is found by the shape of the rows alone.
   */
  knownHeaders?: readonly string[];
  /** Tighter limits (the specs); absent: `BULK_FILE_LIMITS`. */
  limits?: Partial<BulkFileLimits>;
  /** Another `.xls` worker file (the specs that prove termination). */
  xlsWorkerPath?: string;
}

const MIB = 1024 * 1024;
const EXTENSION_TYPES: Readonly<Record<string, BulkFileType>> = { '.xlsx': 'xlsx', '.xls': 'xls', '.csv': 'csv' };
const ZIP_MAGIC = [0x50, 0x4b];
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

const startsWith = (buffer: Buffer, magic: readonly number[]) =>
  buffer.length >= magic.length && magic.every((byte, i) => buffer[i] === byte);

/**
 * What the content is, whatever the name says: a zip (`PK`: an `.xlsx`), an
 * OLE2 compound file (an `.xls`), UTF-8 text without a NUL (a `.csv`), or
 * none of them.
 */
export function sniffBulkFileType(buffer: Buffer): BulkFileType | null {
  if (startsWith(buffer, OLE2_MAGIC)) return 'xls';
  if (startsWith(buffer, ZIP_MAGIC)) return 'xlsx';
  if (isUtf8(buffer) && !buffer.includes(0)) return 'csv';
  return null;
}

const TYPE_LABEL: Readonly<Record<BulkFileType, string>> = {
  xlsx: 'an .xlsx workbook',
  xls: 'an .xls workbook',
  csv: 'text',
};

/**
 * The type to read the file as: its extension's, refused when the extension
 * is not one of the three (`bulk_file_type`) or the content is another of the
 * three (a renamed file, `bulk_file_type`).
 */
export function bulkFileTypeOf(fileName: string, buffer: Buffer): BulkFileType {
  const extension = extensionOf(fileName);
  const type = extension === null ? undefined : EXTENSION_TYPES[extension];
  if (type === undefined) {
    throw new BadRequestException(errorBody('bulk_file_type', 'Upload an .xlsx, .xls or .csv file.'));
  }
  const content = sniffBulkFileType(buffer);
  if (content !== null && content !== type) {
    throw new BadRequestException(
      errorBody(
        'bulk_file_type',
        `The file is named .${type} but holds ${TYPE_LABEL[content]}. Open it in Excel, save it as .xlsx and upload it again.`,
      ),
    );
  }
  // SheetJS reads far more than BIFF (Lotus, SYLK, DIF, a bare BIFF2 stream…);
  // only an OLE2 compound file reaches it, so `.xls` means Excel 97–2003.
  if (type === 'xls' && content !== 'xls') throw unreadableWorkbook();
  return type;
}

/** The file is over the upload size: its own code, since `bulk_workbook_too_large` speaks of the unpacked size. */
export function fileTooLarge(limitBytes: number): BadRequestException {
  const limitMb = limitBytes / MIB;
  return new BadRequestException(
    errorBody('bulk_file_too_large', `The file is larger than the ${limitMb} MB limit.`, { limitMb }),
  );
}

export function tooManyBulkRows(rows: number, max: number): BadRequestException {
  return new BadRequestException(
    errorBody('bulk_too_many_rows', `The file has ${rows} rows; the limit is ${max}. Split it and upload the parts.`, {
      rows,
      max,
    }),
  );
}

export function readTooSlow(timeoutMs: number): BadRequestException {
  const seconds = Math.ceil(timeoutMs / 1000);
  return new BadRequestException(
    errorBody(
      'bulk_read_too_slow',
      `Reading the file took longer than the ${seconds}-second limit. Split it into smaller files.`,
      { seconds },
    ),
  );
}

export const HEADER_ROW_NOT_OFFERED = (row: number) =>
  `Row ${row} is not one of the first ${BULK_HEADER_SEARCH_ROWS} filled rows a header is chosen from.`;

export function headerRowNotOffered(row: number): BadRequestException {
  return new BadRequestException(
    errorBody('bulk_header_row_not_offered', HEADER_ROW_NOT_OFFERED(row), { row, max: BULK_HEADER_SEARCH_ROWS }),
  );
}

/**
 * Reads a bulk upload's file: the sheet chosen (else the first worksheet), its
 * header row found or chosen, its rows below — under `BULK_FILE_LIMITS`.
 */
export async function readBulkFile(
  buffer: Buffer,
  fileName: string,
  options: BulkFileReadOptions = {},
): Promise<BulkFileRead> {
  const limits: BulkFileLimits = { ...BULK_FILE_LIMITS, ...options.limits };
  // Size first: nothing — not even the type — is looked at past it.
  if (buffer.length > limits.maxSizeBytes) throw fileTooLarge(limits.maxSizeBytes);
  if (buffer.length === 0) throw new BadRequestException(errorBody('bulk_file_empty', 'The file is empty.'));
  const type = bulkFileTypeOf(fileName, buffer);

  const started = performance.now();
  const expired = () => performance.now() - started >= limits.timeoutMs;
  try {
    return await withParserDeadlineMs(limits.timeoutMs, () => readByType(type, buffer, fileName, options, limits, started));
  } catch (error) {
    // The deadline's own refusal carries no code and no limit; a refusal that
    // does is passed on as it is (an `.xls` refused as busy is a 429, not a 400).
    if (error instanceof BadRequestException && expired() && !hasCode(error)) throw readTooSlow(limits.timeoutMs);
    throw error;
  }
}

function hasCode(error: BadRequestException): boolean {
  const body = error.getResponse();
  return typeof body === 'object' && body !== null && 'code' in body;
}

/** Populated rows as they stream in: the first ones kept, every one counted. */
class RowCollector {
  readonly kept: BulkFileRow[] = [];
  populated = 0;

  constructor(private readonly keep: number) {}

  add(row: number, cells: readonly SheetCell[]): void {
    const filled: BulkFileCell[] = [];
    for (const cell of cells) {
      if (isBlankBulkCell(cell)) continue;
      filled.push({
        column: cell.column,
        value: cell.value,
        kind: cell.kind,
        ...(cell.written === undefined ? {} : { written: cell.written }),
      });
    }
    if (filled.length === 0) return;
    this.populated += 1;
    if (this.populated <= this.keep) this.kept.push({ row, cells: filled });
  }
}

async function readByType(
  type: BulkFileType,
  buffer: Buffer,
  fileName: string,
  options: BulkFileReadOptions,
  limits: BulkFileLimits,
  started: number,
): Promise<BulkFileRead> {
  // Above the header row at most `BULK_HEADER_SEARCH_ROWS` populated rows
  // stand, so keeping that many more than the limit is enough to know.
  const collector = new RowCollector(limits.maxRows + BULK_HEADER_SEARCH_ROWS);
  let sheets: WorkbookSheet[];
  let sheet: WorkbookSheet;
  let date1904 = false;
  let populated: number;
  let kept: BulkFileRow[];

  if (type === 'xlsx') {
    const read = await readWorksheet(
      buffer,
      {
        row: (rowNumber, cells) => collector.add(rowNumber, cells),
        merge() {},
      },
      {
        ...sheetChoice(options),
        maxUnpackedBytes: limits.maxUnpackedBytes,
        keepUnreadableDates: true,
        asyncInflate: true,
        sliceBytes: XLSX_SLICE_BYTES,
      },
    );
    ({ sheets, sheet, date1904 } = read);
    ({ populated, kept } = collector);
  } else if (type === 'xls') {
    const read = await readXls(buffer, {
      ...(options.sheetIndex === undefined ? {} : { sheetIndex: options.sheetIndex }),
      ...(options.sheetIndex === undefined && options.sheetName !== undefined ? { sheetName: options.sheetName } : {}),
      keepRows: limits.maxRows + BULK_HEADER_SEARCH_ROWS,
      timeoutMs: limits.timeoutMs - (performance.now() - started),
      timedOut: () => readTooSlow(limits.timeoutMs),
      ...(options.xlsWorkerPath === undefined ? {} : { workerPath: options.xlsWorkerPath }),
    });
    ({ sheets, sheet, date1904 } = read);
    for (let i = 0; i < read.rows.length; i += 1) {
      if (i % 4_096 === 0) {
        checkParserDeadline();
        if (i > 0) await yieldToEventLoop();
      }
      const { row, cells } = read.rows[i]!;
      collector.add(row, cells);
    }
    kept = collector.kept;
    populated = read.populated;
  } else {
    await readCsv(buffer, collector);
    sheet = { name: baseName(fileName), index: 0, worksheet: true };
    sheets = [sheet];
    ({ populated, kept } = collector);
  }

  return shape({
    type,
    sheets,
    sheet,
    date1904,
    populated,
    kept,
    limits,
    headerRow: options.headerRow,
    knownHeaders: options.knownHeaders,
  });
}

/** The worksheet reader's sheet option: by position, by name, else the first worksheet. */
function sheetChoice(options: BulkFileReadOptions): { sheetIndex: number } | { sheetName: string } | { firstWorksheet: true } {
  if (options.sheetIndex !== undefined) return { sheetIndex: options.sheetIndex };
  if (options.sheetName !== undefined) return { sheetName: options.sheetName };
  return { firstWorksheet: true };
}

function baseName(fileName: string): string {
  const name = fileName.slice(Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** U+FEFF, built rather than typed (a typed one can arrive as the character itself). */
const BOM = String.fromCharCode(0xfeff);

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

/**
 * The CSV path of the template import (`parse-rows.ts`): UTF-8 without a NUL
 * or refused, the BOM dropped, papaparse without header mode, the delimiter
 * guessed. Fed to papaparse a chunk at a time, pausing between chunks so the
 * event loop runs, the deadline checked on each, and no table built: each
 * record is counted, and kept while the collector keeps.
 */
async function readCsv(buffer: Buffer, collector: RowCollector): Promise<void> {
  requireUtf8(buffer);
  const decoded = buffer.toString('utf8');
  const text = decoded.startsWith(BOM) ? decoded.slice(1) : decoded;
  await new Promise<void>((resolve, reject) => {
    let record = 0;
    let failed = false;
    Papa.parse<string[]>(text, {
      header: false,
      skipEmptyLines: false,
      chunkSize: CSV_CHUNK_BYTES,
      chunk(results, parser) {
        try {
          checkParserDeadline();
          for (const values of results.data) {
            record += 1;
            collector.add(record, csvCells(values));
          }
        } catch (error) {
          failed = true;
          parser.abort();
          reject(error);
          return;
        }
        parser.pause();
        setImmediate(() => parser.resume());
      },
      complete() {
        if (!failed) resolve();
      },
      error() {
        failed = true;
        reject(unreadableWorkbook());
      },
    });
  });
}

function csvCells(values: readonly string[]): SheetCell[] {
  const cells: SheetCell[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i] ?? '';
    if (value.trim() === '') continue;
    // A workbook's own bounds: a row wider than Excel's grid, or a cell longer
    // than Excel holds, is not a spreadsheet's export.
    if (i >= MAX_COLUMN || value.length > MAX_CELL_TEXT) throw unreadableWorkbook();
    cells.push({ column: i + 1, value, kind: 'text' });
  }
  return cells;
}

// ── The header ──────────────────────────────────────────────────────────────

/** A run of digits with separators: `1.234,56`, `-12`, `45 %`. Linear: one class, no nesting. */
const NUMBER_LIKE = /^[-+]?[\d\s.,]+%?$/;

/**
 * Whether a cell reads as a column name: text that is neither a number nor a
 * date written as text (a CSV's cells are all text).
 */
export function looksLikeHeaderCell(cell: BulkCell): boolean {
  if (cell.kind !== 'text') return false;
  const text = cell.value.trim();
  if (text === '' || (NUMBER_LIKE.test(text) && /\d/.test(text))) return false;
  return readBulkDate(cell) === null;
}

/** At least two non-blank cells, more than half of them header-like. */
function headerLike(row: BulkFileRow): boolean {
  if (row.cells.length < 2) return false;
  const named = row.cells.filter(looksLikeHeaderCell).length;
  return named * 2 > row.cells.length;
}

/** A row must name at least this many known headers to be chosen by them. */
export const BULK_KNOWN_HEADER_MIN_MATCHES = 2;

/** Every known header of a category's fields, in field order (`BulkFieldDefinition.knownHeaders`). */
export function bulkKnownHeaders(definition: BulkCategoryDefinition | null): string[] {
  return definition === null ? [] : definition.fields.flatMap((f) => [...f.knownHeaders]);
}

/** How many of a row's cells are, folded, exactly one of the known headers. */
function knownHeaderMatches(row: BulkFileRow, known: ReadonlySet<string>): number {
  let matches = 0;
  for (const cell of row.cells) {
    if (cell.kind !== 'text') continue;
    const folded = foldBulkHeader(cell.value);
    if (folded.length > 0 && known.has(folded)) matches += 1;
  }
  return matches;
}

/**
 * The header row, among the first `BULK_HEADER_SEARCH_ROWS` populated rows.
 *
 * - **By known headers first.** The row with the most cells equal (folded,
 *   exactly — `foldBulkHeader`) to one of `knownHeaders`, when it has at least
 *   `BULK_KNOWN_HEADER_MIN_MATCHES`; on a tie the earlier row. Real fuel files'
 *   data rows are mostly text (company, plate, fuel, a date written as text),
 *   so the shape of a row alone can pick a title or a data row.
 * - **Else by shape.** The first row that looks like a header — at least two
 *   non-blank cells, more than half of them text that is no number and no
 *   date — and is followed by data: the next populated row does not look like
 *   a header. Title rows above it (one cell, or a block of label rows) are
 *   passed over.
 *
 * Null when no row qualifies.
 */
export function detectBulkHeaderRow(rows: readonly BulkFileRow[], knownHeaders: readonly string[] = []): number | null {
  const searched = rows.slice(0, BULK_HEADER_SEARCH_ROWS);
  if (knownHeaders.length > 0) {
    const known = new Set(knownHeaders.map(foldBulkHeader).filter((h) => h.length > 0));
    let best: BulkFileRow | null = null;
    let bestMatches = BULK_KNOWN_HEADER_MIN_MATCHES - 1;
    for (const row of searched) {
      const matches = knownHeaderMatches(row, known);
      if (matches > bestMatches) {
        best = row;
        bestMatches = matches;
      }
    }
    if (best !== null) return best.row;
  }
  const window = rows.slice(0, BULK_HEADER_SEARCH_ROWS + 1);
  for (let i = 0; i < Math.min(window.length - 1, BULK_HEADER_SEARCH_ROWS); i += 1) {
    if (headerLike(window[i]!) && !headerLike(window[i + 1]!)) return window[i]!.row;
  }
  return null;
}

function shape(read: {
  type: BulkFileType;
  sheets: WorkbookSheet[];
  sheet: WorkbookSheet;
  date1904: boolean;
  populated: number;
  kept: BulkFileRow[];
  limits: BulkFileLimits;
  headerRow: number | undefined;
  knownHeaders: readonly string[] | undefined;
}): BulkFileRead {
  const { kept, limits } = read;
  const detectedHeaderRow = detectBulkHeaderRow(kept, read.knownHeaders);
  const offered = kept.slice(0, BULK_HEADER_SEARCH_ROWS);

  let headerIndex: number;
  if (read.headerRow !== undefined) {
    headerIndex = offered.findIndex((row) => row.row === read.headerRow);
    if (headerIndex < 0) throw headerRowNotOffered(read.headerRow);
  } else if (detectedHeaderRow !== null) {
    headerIndex = offered.findIndex((row) => row.row === detectedHeaderRow);
  } else {
    headerIndex = kept.length > 0 ? 0 : -1;
  }

  // The limit counts the populated rows below the header row.
  const dataRows = headerIndex < 0 ? 0 : read.populated - (headerIndex + 1);
  if (dataRows > limits.maxRows) throw tooManyBulkRows(dataRows, limits.maxRows);

  const candidateStart = detectedHeaderRow === null ? 0 : offered.findIndex((row) => row.row === detectedHeaderRow);
  const header = headerIndex < 0 ? null : kept[headerIndex]!;
  const rows = headerIndex < 0 ? [] : kept.slice(headerIndex + 1);
  return {
    type: read.type,
    sheets: read.sheets,
    sheet: read.sheet,
    date1904: read.date1904,
    detectedHeaderRow,
    headerRow: header?.row ?? null,
    headerCandidates: offered.slice(candidateStart, candidateStart + BULK_HEADER_CANDIDATES),
    columns: header === null ? [] : headerColumns(header, rows),
    rows,
  };
}

/** The header's columns, and any column holding data the header leaves unnamed, in column order. */
function headerColumns(header: BulkFileRow, rows: readonly BulkFileRow[]): BulkHeaderColumn[] {
  const names = new Map<number, string>();
  for (const cell of header.cells) names.set(cell.column, cell.value);
  const filled = new Set<number>();
  for (const row of rows) for (const cell of row.cells) filled.add(cell.column);
  const columns = [...new Set([...names.keys(), ...filled])].sort((a, b) => a - b);
  return columns.map((index) => ({ index, header: names.get(index) ?? '', empty: !filled.has(index) }));
}
