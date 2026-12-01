import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import {
  BULK_FILE_MAX_ROWS,
  BULK_FILE_MAX_SIZE_BYTES,
  BULK_FILE_READ_TIMEOUT_MS,
  FUEL_UPLOAD_MAX_ROWS,
  FUEL_UPLOAD_MAX_SIZE_BYTES,
  MOBILE_COMBUSTION_BULK_DEFINITION,
  readBulkDate,
} from '@tonyai/shared-types';
import { OFFICE_RELATIONSHIPS, PACKAGE_RELATIONSHIPS, SPREADSHEETML, row, xlsx } from '../../test/xlsx';
import {
  BULK_FILE_LIMITS,
  BULK_HEADER_CANDIDATES,
  BULK_HEADER_SEARCH_ROWS,
  HEADER_ROW_NOT_OFFERED,
  bulkKnownHeaders,
  detectBulkHeaderRow,
  looksLikeHeaderCell,
  readBulkFile,
  readTooSlow,
  sniffBulkFileType,
  type BulkFileRead,
  type BulkFileReadOptions,
  type BulkFileRow,
} from './bulk-file-reader';
import { FILE_NOT_UTF8 } from './parse-rows';
import { WORKBOOK_UNREADABLE } from './zip-reader';

/**
 * The bulk upload's file step (Phase 3 D9, task 8.2): `.xlsx`, `.csv` and
 * `.xls` read into one shape, the header found or chosen, every limit held.
 * Each fixture is built here — the `.xlsx` by the archive helper the reader's
 * own specs use, the `.xls` by SheetJS itself writing BIFF8.
 */

// ── Fixtures: one table in three files ──────────────────────────────────────
//
// Two title rows (one cell; then a label and a value, which looks like a
// header but is followed by one), a blank row, the header on row 4, three
// data rows and a total row.

const SERIAL_2025_01_15 = 45672;

function xlsxTable(dataRows = 3): Buffer {
  const rows = [
    row(1, ['Fuel report 2025']),
    row(2, ['Company:', 'TonyAI Energy']),
    row(4, ['Plate', 'Fuel', 'Litres', 'Date']),
  ];
  for (let i = 0; i < dataRows; i += 1) {
    const r = 5 + i;
    rows.push(
      `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>34 AB ${100 + i}</t></is></c>` +
        `<c r="B${r}" t="inlineStr"><is><t>Motorin</t></is></c><c r="C${r}"><v>${120.5 + i}</v></c>` +
        `<c r="D${r}" s="1"><v>${SERIAL_2025_01_15 + i}</v></c></row>`,
    );
  }
  return xlsx({
    styles: '<cellXfs count="2"><xf/><xf numFmtId="14"/></cellXfs>',
    sheetData: rows.join(''),
  });
}

function csvTable(dataRows = 3, newline = '\r\n'): Buffer {
  const lines = ['Fuel report 2025', 'Company:;TonyAI Energy', '', 'Plate;Fuel;Litres;Date'];
  for (let i = 0; i < dataRows; i += 1) lines.push(`34 AB ${100 + i};Motorin;1.120,5${i};15.01.2025`);
  return Buffer.from(`${lines.join(newline)}${newline}`, 'utf8');
}

function xlsBook(sheets: [string, XLSX.WorkSheet][], date1904 = false): Buffer {
  const book = XLSX.utils.book_new();
  for (const [name, sheet] of sheets) XLSX.utils.book_append_sheet(book, sheet, name);
  if (date1904) book.Workbook = { WBProps: { date1904: true } };
  return XLSX.write(book, { bookType: 'biff8', type: 'buffer' }) as Buffer;
}

function xlsSheet(dataRows = 3): XLSX.WorkSheet {
  const table: (string | number | null)[][] = [
    ['Fuel report 2025'],
    ['Company:', 'TonyAI Energy'],
    [],
    ['Plate', 'Fuel', 'Litres', 'Date'],
  ];
  for (let i = 0; i < dataRows; i += 1) table.push([`34 AB ${100 + i}`, 'Motorin', 120.5 + i, SERIAL_2025_01_15 + i]);
  const sheet = XLSX.utils.aoa_to_sheet(table);
  for (let i = 0; i < dataRows; i += 1) sheet[`D${5 + i}`]!.z = 'dd.mm.yyyy';
  return sheet;
}

const xlsTable = (dataRows = 3) => xlsBook([['Data', xlsSheet(dataRows)]]);

const FILES = {
  xlsx: (dataRows?: number) => ({ name: 'fuel.xlsx', buffer: xlsxTable(dataRows) }),
  csv: (dataRows?: number) => ({ name: 'fuel.csv', buffer: csvTable(dataRows) }),
  xls: (dataRows?: number) => ({ name: 'fuel.xls', buffer: xlsTable(dataRows) }),
} as const;
const TYPES = Object.keys(FILES) as (keyof typeof FILES)[];

async function readFile(type: keyof typeof FILES, options: BulkFileReadOptions = {}, dataRows?: number) {
  const file = FILES[type](dataRows);
  return readBulkFile(file.buffer, file.name, options);
}

async function refusalOf(promise: Promise<unknown>): Promise<{ code: unknown; message: string; params: unknown }> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BadRequestException);
  const body = (error as BadRequestException).getResponse() as { code?: unknown; params?: unknown };
  return { code: body.code, message: (error as Error).message, params: body.params };
}

const values = (r: BulkFileRow) => r.cells.map((cell) => cell.value);

/** Mobile Combustion's known headers, as the bulk uploads service passes them. */
const KNOWN = bulkKnownHeaders(MOBILE_COMBUSTION_BULK_DEFINITION);

// ── Each type ───────────────────────────────────────────────────────────────

describe('readBulkFile — one shape for .xlsx, .csv and .xls', () => {
  it.each(TYPES)('%s: finds the header on row 4 below the title rows, and reads the rows under it', async (type) => {
    const read = await readFile(type);
    expect(read.type).toBe(type);
    expect(read.detectedHeaderRow).toBe(4);
    expect(read.headerRow).toBe(4);
    expect(read.columns).toEqual([
      { index: 1, header: 'Plate', empty: false },
      { index: 2, header: 'Fuel', empty: false },
      { index: 3, header: 'Litres', empty: false },
      { index: 4, header: 'Date', empty: false },
    ]);
    expect(read.rows.map((r) => r.row)).toEqual([5, 6, 7]);
    expect(read.sheet.worksheet).toBe(true);
    expect(read.sheets).toEqual([read.sheet]);
  });

  it('xlsx and xls: a number cell stays a number, a date-formatted serial is a date the reading rules read', async () => {
    for (const type of ['xlsx', 'xls'] as const) {
      const [first] = (await readFile(type)).rows;
      expect(first!.cells).toEqual([
        { column: 1, value: '34 AB 100', kind: 'text' },
        { column: 2, value: 'Motorin', kind: 'text' },
        { column: 3, value: '120.5', kind: 'number' },
        { column: 4, value: '2025-01-15T00:00:00.000Z', kind: 'date' },
      ]);
      expect(readBulkDate(first!.cells[3])).toEqual({ year: 2025, month: 1, day: 15, hour: 0, minute: 0, second: 0, hasTime: false });
    }
  });

  it('csv: every cell is text exactly as written, for the number and date rules to read', async () => {
    const [first] = (await readFile('csv')).rows;
    expect(first!.cells).toEqual([
      { column: 1, value: '34 AB 100', kind: 'text' },
      { column: 2, value: 'Motorin', kind: 'text' },
      { column: 3, value: '1.120,50', kind: 'text' },
      { column: 4, value: '15.01.2025', kind: 'text' },
    ]);
    expect(readBulkDate(first!.cells[3])).toMatchObject({ year: 2025, month: 1, day: 15 });
  });

  it('csv: names its one sheet after the file, drops a BOM, and reads a comma file as well', async () => {
    const text = '\uFEFFPlate,Litres\n34 AB 123,"1,234.5"\n';
    const read = await readBulkFile(Buffer.from(text, 'utf8'), 'C:\\exports\\march fuel.csv');
    expect(read.sheets).toEqual([{ name: 'march fuel', index: 0, worksheet: true }]);
    expect(read.columns.map((c) => c.header)).toEqual(['Plate', 'Litres']);
    expect(values(read.rows[0]!)).toEqual(['34 AB 123', '1,234.5']);
  });

  it('xls: reads a 1904-date workbook as that date system, and says so', async () => {
    const read = await readBulkFile(xlsBook([['Data', xlsSheet(1)]], true), 'old.xls');
    expect(read.date1904).toBe(true);
    // The same serial, 1,462 days later — the conversion the .xlsx reader applies.
    expect(read.rows[0]!.cells[3]).toEqual({ column: 4, value: '2029-01-16T00:00:00.000Z', kind: 'date' });
  });

  it('returns the detected header and the next populated rows as candidates', async () => {
    for (const type of TYPES) {
      const read = await readFile(type, {}, 10);
      expect(read.headerCandidates.map((r) => r.row)).toEqual([4, 5, 6, 7, 8]);
      expect(read.headerCandidates).toHaveLength(BULK_HEADER_CANDIDATES);
      expect(values(read.headerCandidates[0]!)).toEqual(['Plate', 'Fuel', 'Litres', 'Date']);
    }
  });

  it.each(TYPES)('%s: reads the header row the user chose instead, the rows under it as data', async (type) => {
    const read = await readFile(type, { headerRow: 2 });
    expect(read.detectedHeaderRow).toBe(4);
    expect(read.headerRow).toBe(2);
    expect(read.columns.slice(0, 2)).toEqual([
      { index: 1, header: 'Company:', empty: false },
      { index: 2, header: 'TonyAI Energy', empty: false },
    ]);
    // Columns with data below that the chosen header leaves unnamed are still listed.
    expect(read.columns.map((c) => c.index)).toEqual([1, 2, 3, 4]);
    expect(read.rows.map((r) => r.row)).toEqual([4, 5, 6, 7]);
  });

  it.each(TYPES)('%s: refuses a chosen header row that is not one of the rows offered', async (type) => {
    for (const headerRow of [3, 999]) {
      const refusal = await refusalOf(readFile(type, { headerRow }));
      expect(refusal.message).toBe(HEADER_ROW_NOT_OFFERED(headerRow));
      expect(refusal).toMatchObject({ code: 'bulk_header_row_not_offered', params: { row: headerRow, max: BULK_HEADER_SEARCH_ROWS } });
    }
  });

  it('reads an empty sheet as no header and no rows, leaving the caller to say so', async () => {
    const read = await readBulkFile(Buffer.from('\r\n , \r\n', 'utf8'), 'blank.csv');
    expect(read).toMatchObject({ headerRow: null, detectedHeaderRow: null, rows: [], columns: [], headerCandidates: [] });
  });

  it('falls back to the first populated row when no row looks like a header', async () => {
    const read = await readBulkFile(Buffer.from('1;2\n3;4\n', 'utf8'), 'numbers.csv');
    expect(read.detectedHeaderRow).toBeNull();
    expect(read.headerRow).toBe(1);
    expect(read.rows.map((r) => r.row)).toEqual([2]);
  });
});

// ── Sheets ──────────────────────────────────────────────────────────────────

describe('readBulkFile — a workbook of several sheets', () => {
  const notes = XLSX.utils.aoa_to_sheet([['Read me'], ['Nothing here', 'to import']]);
  const second = XLSX.utils.aoa_to_sheet([
    ['Plate', 'Litres'],
    ['06 XY 999', 80],
  ]);

  it('xls: lists the three sheets, reads the first by default and another by its position', async () => {
    const buffer = xlsBook([
      ['Data', xlsSheet(2)],
      ['Notes', notes],
      ['Second', second],
    ]);
    const first = await readBulkFile(buffer, 'three.xls');
    expect(first.sheets).toEqual([
      { name: 'Data', index: 0, worksheet: true },
      { name: 'Notes', index: 1, worksheet: true },
      { name: 'Second', index: 2, worksheet: true },
    ]);
    expect(first.sheet.name).toBe('Data');
    const other = await readBulkFile(buffer, 'three.xls', { sheetIndex: 2 });
    expect(other.sheet).toEqual({ name: 'Second', index: 2, worksheet: true });
    expect(other.headerRow).toBe(1);
    expect(other.rows[0]!.cells).toEqual([
      { column: 1, value: '06 XY 999', kind: 'text' },
      { column: 2, value: '80', kind: 'number' },
    ]);
    const refusal = await refusalOf(readBulkFile(buffer, 'three.xls', { sheetIndex: 3 }));
    expect(refusal.message).toMatch(/no worksheet at position 4/);
  });

  it('xlsx: lists a chart sheet in front as no worksheet and reads the first worksheet', async () => {
    const sheetXml = (text: string) =>
      `<worksheet xmlns="${SPREADSHEETML}"><sheetData>${row(1, [text, 'Litres'])}${row(2, ['x', 1])}</sheetData></worksheet>`;
    const buffer = xlsx({
      sheetXml: sheetXml('Plate'),
      workbookXml: `<workbook xmlns="${SPREADSHEETML}" xmlns:r="${OFFICE_RELATIONSHIPS}"><sheets><sheet name="Chart" sheetId="3" r:id="rId7"/><sheet name="Records" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId8"/></sheets></workbook>`,
      workbookRelsXml: `<Relationships xmlns="${PACKAGE_RELATIONSHIPS}"><Relationship Id="rId1" Type="${OFFICE_RELATIONSHIPS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId7" Type="${OFFICE_RELATIONSHIPS}/chartsheet" Target="chartsheets/sheet1.xml"/><Relationship Id="rId8" Type="${OFFICE_RELATIONSHIPS}/worksheet" Target="worksheets/notes.xml"/></Relationships>`,
      extraParts: [{ name: 'xl/worksheets/notes.xml', data: sheetXml('Vehicle') }],
    });
    const read = await readBulkFile(buffer, 'charts.xlsx');
    expect(read.sheets.map((s) => [s.name, s.worksheet])).toEqual([
      ['Chart', false],
      ['Records', true],
      ['Notes', true],
    ]);
    expect(read.sheet.name).toBe('Records');
    expect(read.columns[0]!.header).toBe('Plate');
    expect((await readBulkFile(buffer, 'charts.xlsx', { sheetIndex: 2 })).columns[0]!.header).toBe('Vehicle');
  });
});

// ── Unreadable and renamed files ────────────────────────────────────────────

describe('readBulkFile — a file that is not what it says', () => {
  it('refuses an .xlsx that is no workbook, a broken .xls and a .csv that is not UTF-8', async () => {
    const zipJunk = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(64, 7)]);
    expect((await refusalOf(readBulkFile(zipJunk, 'broken.xlsx'))).message).toBe(WORKBOOK_UNREADABLE);
    const ole2Junk = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600, 3)]);
    expect(await refusalOf(readBulkFile(ole2Junk, 'broken.xls'))).toMatchObject({
      code: 'bulk_workbook_unreadable',
      message: WORKBOOK_UNREADABLE,
    });
    const cp1254 = Buffer.from([0x50, 0x6c, 0x61, 0x74, 0x65, 0x3b, 0xfe, 0x0a]);
    expect(await refusalOf(readBulkFile(cp1254, 'cp1254.csv'))).toMatchObject({
      code: 'bulk_file_encoding',
      message: FILE_NOT_UTF8,
    });
  });

  it('never hands SheetJS anything but an OLE2 file: a bare BIFF2 stream named .xls is unreadable', async () => {
    // A BIFF2 BOF record, as SheetJS's own BIFF2 writer starts a file.
    const biff2 = Buffer.from([0x09, 0x00, 0x04, 0x00, 0x02, 0x00, 0x10, 0x00, 0x00, 0x00]);
    expect((await refusalOf(readBulkFile(biff2, 'old.xls'))).code).toBe('bulk_workbook_unreadable');
  });

  it('refuses a renamed file whose content is another of the three types', async () => {
    const cases: [Buffer, string][] = [
      [xlsTable(), 'renamed.xlsx'],
      [xlsxTable(), 'renamed.xls'],
      [xlsxTable(), 'renamed.csv'],
      [csvTable(), 'renamed.xlsx'],
      // An "xls" that is an HTML or XML export is text, not BIFF.
      [Buffer.from('<table><tr><td>Plate</td></tr></table>'), 'export.xls'],
    ];
    for (const [buffer, name] of cases) {
      const refusal = await refusalOf(readBulkFile(buffer, name));
      expect(refusal.code).toBe('bulk_file_type');
      expect(refusal.message).toMatch(/^The file is named \.(xlsx|xls|csv) but holds /);
    }
  });

  it('refuses an extension that is none of the three, and an empty file', async () => {
    expect((await refusalOf(readBulkFile(csvTable(), 'fuel.txt'))).code).toBe('bulk_file_type');
    expect((await refusalOf(readBulkFile(csvTable(), 'no-extension'))).code).toBe('bulk_file_type');
    expect((await refusalOf(readBulkFile(Buffer.alloc(0), 'empty.xlsx'))).code).toBe('bulk_file_empty');
  });

  it('sniffs each type by its first bytes', () => {
    expect(sniffBulkFileType(xlsxTable())).toBe('xlsx');
    expect(sniffBulkFileType(xlsTable())).toBe('xls');
    expect(sniffBulkFileType(csvTable())).toBe('csv');
    expect(sniffBulkFileType(Buffer.from([0x50, 0x00, 0xff]))).toBeNull();
  });
});

// ── Limits ──────────────────────────────────────────────────────────────────

describe('readBulkFile — the size, row and time limits, the same for every type', () => {
  it('publishes the fuel upload limits, from their shared-types home', () => {
    expect(BULK_FILE_LIMITS).toMatchObject({ maxSizeBytes: 32 * 1024 * 1024, maxRows: 60_000, timeoutMs: 30_000 });
    expect(BULK_FILE_LIMITS).toMatchObject({
      maxSizeBytes: BULK_FILE_MAX_SIZE_BYTES,
      maxRows: BULK_FILE_MAX_ROWS,
      timeoutMs: BULK_FILE_READ_TIMEOUT_MS,
    });
    expect([BULK_FILE_MAX_SIZE_BYTES, BULK_FILE_MAX_ROWS]).toEqual([FUEL_UPLOAD_MAX_SIZE_BYTES, FUEL_UPLOAD_MAX_ROWS]);
  });

  it.each(TYPES)('%s: refuses a file over the size limit before reading a byte of it', async (type) => {
    const file = FILES[type]();
    const refusal = await refusalOf(
      readBulkFile(file.buffer, file.name, { limits: { maxSizeBytes: file.buffer.length - 1 } }),
    );
    // Its own code: `bulk_workbook_too_large` speaks of the unpacked size.
    expect(refusal.code).toBe('bulk_file_too_large');
    expect(refusal.params).toEqual({ limitMb: (file.buffer.length - 1) / 1024 / 1024 });
    // A file over the limit is not even typed: a renamed one gets the same refusal.
    const renamed = await refusalOf(readBulkFile(file.buffer, 'renamed.txt', { limits: { maxSizeBytes: 10 } }));
    expect(renamed.code).toBe('bulk_file_too_large');
  });

  it.each(TYPES)('%s: counts the rows below the header against the row limit, not the title rows', async (type) => {
    // Three data rows and a header after three title rows: at the limit of three.
    await expect(readFile(type, { limits: { maxRows: 3 } }, 3)).resolves.toMatchObject({ headerRow: 4 });
    const refusal = await refusalOf(readFile(type, { limits: { maxRows: 3 } }, 4));
    expect(refusal).toMatchObject({ code: 'bulk_too_many_rows', params: { rows: 4, max: 3 } });
    expect(refusal.message).toContain('the limit is 3');
  });

  it.each(TYPES)('%s: names the real count of a file far over the row limit, holding only the limit', async (type) => {
    const refusal = await refusalOf(readFile(type, { limits: { maxRows: 3 } }, 100));
    expect(refusal.params).toEqual({ rows: 100, max: 3 });
  });

  it.each(TYPES)('%s: refuses a read that outlasts the time limit, naming it', async (type) => {
    const refusal = await refusalOf(readFile(type, { limits: { timeoutMs: 0 } }));
    expect(refusal.message).toBe(readTooSlow(0).message);
    expect(refusal).toMatchObject({ code: 'bulk_read_too_slow', params: { seconds: 0 } });
    expect(readTooSlow(30_000).message).toContain('30-second limit');
  });
});

describe('readBulkFile — choosing the sheet again by name (a stored draft re-read)', () => {
  it.each(['xlsx', 'xls'] as const)('%s: reads the sheet named, and refuses a position past the last as bulk_sheet_not_found', async (type) => {
    const buffer =
      type === 'xls'
        ? xlsBook([['Notes', XLSX.utils.aoa_to_sheet([['n/a']])], ['Data', xlsSheet(2)]])
        : xlsx({ sheetData: [row(1, ['Plate', 'Fuel']), row(2, ['34 AB 1', 'Motorin'])].join('') });
    const name = type === 'xls' ? 'Data' : 'Records';
    const read = await readBulkFile(buffer, `f.${type}`, { sheetName: name.toUpperCase() });
    expect(read.sheet.name).toBe(name);
    const refusal = await refusalOf(readBulkFile(buffer, `f.${type}`, { sheetIndex: 9 }));
    expect(refusal).toMatchObject({ code: 'bulk_sheet_not_found', params: { position: 10 } });
  });
});

describe('readBulkFile — reading time', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'xls-worker-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('xls: terminates a parser that never returns, at the limit, and refuses the file', async () => {
    const hang = join(dir, 'hang.worker.mjs');
    writeFileSync(hang, 'for (;;) {}\n');
    const started = performance.now();
    const refusal = await refusalOf(
      readBulkFile(xlsTable(), 'stuck.xls', { xlsWorkerPath: hang, limits: { timeoutMs: 300 } }),
    );
    expect(refusal.message).toBe(readTooSlow(300).message);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('xls: a parser that dies without answering is an unreadable file, not a 500', async () => {
    const crash = join(dir, 'crash.worker.mjs');
    writeFileSync(crash, "throw new Error('boom');\n");
    const refusal = await refusalOf(readBulkFile(xlsTable(), 'crash.xls', { xlsWorkerPath: crash }));
    expect(refusal.code).toBe('bulk_workbook_unreadable');
  });

  it('xls: the real parser is stopped by a limit shorter than its own start-up', async () => {
    const refusal = await refusalOf(readFile('xls', { limits: { timeoutMs: 1 } }, 2_000));
    expect(refusal.message).toBe(readTooSlow(1).message);
  });

  it('csv: reads a large file in chunks while a timer keeps firing', async () => {
    const lines = ['Plate;Fuel;Litres;Date'];
    for (let i = 0; i < 300_000; i += 1) lines.push(`34 AB ${i % 1000};Motorin;${i % 500},25;15.01.2025`);
    const buffer = Buffer.from(lines.join('\n'), 'utf8');
    const ticks: number[] = [];
    const timer = setInterval(() => ticks.push(performance.now()), 5);
    const started = performance.now();
    let read: BulkFileRead;
    try {
      read = await readBulkFile(buffer, 'big.csv', { limits: { maxRows: 300_000 } });
    } finally {
      clearInterval(timer);
    }
    const ended = performance.now();
    expect(read.rows).toHaveLength(300_000);
    const marks = [started, ...ticks, ended];
    const gaps = marks.slice(1).map((mark, i) => mark - marks[i]!);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...gaps)).toBeLessThan(Math.max(250, (ended - started) / 3));
  }, 60_000);
});

// ── The header rule ─────────────────────────────────────────────────────────

describe('detectBulkHeaderRow', () => {
  const text = (rowNumber: number, ...cells: string[]): BulkFileRow => ({
    row: rowNumber,
    cells: cells.map((value, i) => ({ column: i + 1, value, kind: 'text' as const })),
  });

  it('judges a cell a column name only when it is text that is no number and no date', () => {
    expect(looksLikeHeaderCell({ value: 'Miktar (LT)', kind: 'text' })).toBe(true);
    for (const value of ['1.234,56', '-12', '45 %', '15.01.2025', '2025-01-15']) {
      expect(looksLikeHeaderCell({ value, kind: 'text' })).toBe(false);
    }
    expect(looksLikeHeaderCell({ value: '12', kind: 'number' })).toBe(false);
  });

  it('passes over a one-cell title and a label block, and needs data under the header', () => {
    expect(
      detectBulkHeaderRow([
        text(1, 'Report'),
        text(2, 'Company:', 'Acme'),
        text(3, 'Period:', 'March'),
        text(5, 'Plate', 'Litres'),
        text(6, '34 AB 1', '12,5'),
      ]),
    ).toBe(5);
    // A header with nothing under it is not found.
    expect(detectBulkHeaderRow([text(1, 'Plate', 'Litres')])).toBeNull();
  });

  it('looks only among the first rows', () => {
    const rows = Array.from({ length: BULK_HEADER_SEARCH_ROWS }, (_, i) => text(i + 1, 'only'));
    rows.push(text(BULK_HEADER_SEARCH_ROWS + 1, 'Plate', 'Litres'), text(BULK_HEADER_SEARCH_ROWS + 2, 'x', '1'));
    expect(detectBulkHeaderRow(rows)).toBeNull();
    // Known headers below the searched rows are not looked at either.
    rows.push(text(BULK_HEADER_SEARCH_ROWS + 3, 'Plaka', 'Miktar', 'Tarih'));
    expect(detectBulkHeaderRow(rows, KNOWN)).toBeNull();
  });

  it('prefers the row naming the most known headers, folded and exact, the earlier on a tie', () => {
    const rows = [
      text(1, 'Plaka', 'Miktar', 'x'),
      text(2, 'PLAKA', ' miktar ', 'TARİH'),
      text(3, 'Plaka', 'Miktar', 'Tarih'),
      text(4, '34 AB 1', 'Motorin', '12,5'),
    ];
    expect(detectBulkHeaderRow(rows, KNOWN)).toBe(2);
    // Two rows of two matches each: the earlier.
    expect(detectBulkHeaderRow([text(1, 'x'), text(2, 'Plaka', 'Tarih'), text(3, 'Miktar', 'Tip')], KNOWN)).toBe(2);
    // A resemblance is no match: 'Plaka No:' and 'Miktarı' are not known headers.
    expect(detectBulkHeaderRow([text(1, 'Plaka No:', 'Miktarı'), text(2, '34 AB 1', '12')], KNOWN)).toBe(1);
  });

  it('falls back to the shape of the rows when no row names two known headers', () => {
    const rows = [text(1, 'Report'), text(2, 'Firma', 'Acme'), text(3, 'Plate', 'Litres'), text(4, '34 AB 1', '12,5')];
    expect(detectBulkHeaderRow(rows, KNOWN)).toBe(3);
    expect(detectBulkHeaderRow(rows, [])).toBe(3);
  });

  it('lists every field’s known headers for a category, none for no category', () => {
    expect(KNOWN).toEqual(expect.arrayContaining(['Filo', 'Plaka', 'Tip', 'Miktar', 'Tarih', 'Satış ID', 'Müşteri Adı', 'Ürün']));
    expect(bulkKnownHeaders(null)).toEqual([]);
  });
});

// ── The header by known names: the acceptance files' shapes (bug report v5 §16) ──

describe('readBulkFile — the header found by the category’s known headers', () => {
  /** T1 (Petrol Ofisi `SatisListesi`): 57 columns, the known names among unrelated ones. */
  const T1_HEADER = Array.from({ length: 57 }, (_, i) => `Alan ${i + 1}`);
  const T1_KNOWN: Record<number, string> = { 2: 'Filo', 5: 'Plaka', 9: 'Tip', 14: 'Miktar', 20: 'Tarih', 31: 'Satış ID' };
  for (const [index, name] of Object.entries(T1_KNOWN)) T1_HEADER[Number(index)] = name;
  const t1Data = (n: number) =>
    T1_HEADER.map((name, i) =>
      ({
        Filo: 'Alpha Lojistik A.Ş.',
        Plaka: `34 ABC ${100 + n}`,
        Tip: 'Motorin',
        Miktar: `${100 + n},5`,
        Tarih: `1${n}.01.2025 08:41`,
        'Satış ID': `SAT-${1000 + n}`,
      })[name] ?? (i % 3 === 0 ? 'İstanbul' : i % 3 === 1 ? 'Kadıköy İstasyonu' : 'Taşıt Tanıma'),
    );
  const t1Csv = () =>
    Buffer.from(
      ['Petrol Ofisi Satış Listesi', 'Dönem:;Ocak 2025', T1_HEADER.join(';'), ...[1, 2, 3].map((n) => t1Data(n).join(';'))].join('\r\n') +
        '\r\n',
      'utf8',
    );

  it('T1: passes the title rows and the text-heavy data rows to the 57-column header', async () => {
    const read = await readBulkFile(t1Csv(), 'SatisListesi.csv', { knownHeaders: KNOWN });
    expect(read.detectedHeaderRow).toBe(3);
    expect(read.headerRow).toBe(3);
    expect(read.columns).toHaveLength(57);
    expect(read.columns[2]).toEqual({ index: 3, header: 'Filo', empty: false });
    expect(read.rows.map((r) => r.row)).toEqual([4, 5, 6]);
    expect(read.headerCandidates[0]!.row).toBe(3);
    // By shape alone the header is passed over: the data rows under it are text too.
    const byShape = await readBulkFile(t1Csv(), 'SatisListesi.csv');
    expect(byShape.detectedHeaderRow).not.toBe(3);
  });

  it('T2 (.xlsx, Shell): finds the header under a title row', async () => {
    const buffer = xlsx({
      sheetData: [
        row(1, ['Shell Filo Raporu']),
        row(2, ['Müşteri Adı', 'Plaka', 'Ürün', 'Miktar (LT)', 'İşlem Tarihi', 'İstasyon', 'Tutar (TL)']),
        row(3, ['Beta Taşımacılık', '06 XYZ 77', 'V-Power Diesel', '45,20', '02.02.2025 14:10', 'Ankara Eskişehir Yolu', '2.150,00']),
        row(4, ['Beta Taşımacılık', '06 XYZ 78', 'FuelSave Diesel', '38,00', '03.02.2025 09:05', 'Ankara Çankaya', '1.810,00']),
      ].join(''),
    });
    const read = await readBulkFile(buffer, 'shell.xlsx', { knownHeaders: KNOWN });
    expect(read.detectedHeaderRow).toBe(2);
    expect(read.columns.map((c) => c.header).slice(0, 5)).toEqual(['Müşteri Adı', 'Plaka', 'Ürün', 'Miktar (LT)', 'İşlem Tarihi']);
    expect(read.rows.map((r) => r.row)).toEqual([3, 4]);
  });

  const t4Xls = () =>
    xlsBook([
      [
        'Tanker',
        XLSX.utils.aoa_to_sheet([
          ['TANKER DOLUM LİSTESİ'],
          ['Firma', 'Gamma İnşaat'],
          ['Dönem:', 'Mart 2025'],
          [],
          ['SIRA', 'TARİH', 'EVRAK NO', 'AÇIKLAMA', 'MİKTAR'],
          ['1', '03.03.2025', 'EV-1001', 'Şantiye jeneratörü', '1.250'],
          ['2', '10.03.2025', 'EV-1002', 'İş makinesi deposu', '2.500'],
          ['TOPLAM', null, null, null, '3.750'],
        ]),
      ],
    ]);

  it('T4 (.xls, tanker): passes the title rows, one naming a single known header, and reads the total row as a row', async () => {
    const read = await readBulkFile(t4Xls(), 'tanker.xls', { knownHeaders: KNOWN });
    expect(read.detectedHeaderRow).toBe(5);
    expect(read.columns.map((c) => c.header)).toEqual(['SIRA', 'TARİH', 'EVRAK NO', 'AÇIKLAMA', 'MİKTAR']);
    expect(read.rows.map((r) => r.row)).toEqual([6, 7, 8]);
    expect(values(read.rows[2]!)).toEqual(['TOPLAM', '3.750']);
  });

  it.each(TYPES)('%s: a file naming no known header falls back to the shape of its rows, as before', async (type) => {
    const read = await readFile(type, { knownHeaders: KNOWN });
    expect(read.detectedHeaderRow).toBe(4);
    expect(read.headerRow).toBe(4);
  });

  it('the header row the user chose still wins over the known headers', async () => {
    const read = await readBulkFile(t1Csv(), 'SatisListesi.csv', { knownHeaders: KNOWN, headerRow: 2 });
    expect(read.detectedHeaderRow).toBe(3);
    expect(read.headerRow).toBe(2);
    expect(read.rows.map((r) => r.row)).toEqual([3, 4, 5, 6]);
    const t4 = await readBulkFile(t4Xls(), 'tanker.xls', { knownHeaders: KNOWN, headerRow: 1 });
    expect(t4.headerRow).toBe(1);
  });
});
