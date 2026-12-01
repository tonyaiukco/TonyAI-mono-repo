import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BadRequestException, HttpException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { XLS_MAX_BYTES, XLS_WORKER_PATH, readXls, type XlsReadRequest } from './xls-reader';

/**
 * The `.xls` reader (Phase 3 D9, task 8.2): SheetJS in a child process, its
 * cells in the worksheet reader's shape. `bulk-file-reader.spec.ts` holds the
 * file step's view (types, header, limits, termination); this holds what a
 * BIFF cell reads as.
 */

const request = (over: Partial<XlsReadRequest> = {}): XlsReadRequest => ({
  keepRows: 100,
  timeoutMs: 30_000,
  timedOut: () => new BadRequestException('timed out'),
  ...over,
});

function biff(sheet: XLSX.WorkSheet, name = 'Data'): Buffer {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, name);
  return XLSX.write(book, { bookType: 'biff8', type: 'buffer' }) as Buffer;
}

describe('readXls — what a cell reads as', () => {
  it('reads text, a number, a date, a boolean, an error and a formula as the .xlsx reader does', async () => {
    const sheet = XLSX.utils.aoa_to_sheet([['Şişli İğdır ı', 1200.5]]);
    sheet.C1 = { t: 'n', v: 45747.993055555555, z: 'dd.mm.yyyy hh:mm' };
    sheet.D1 = { t: 'b', v: true };
    sheet.E1 = { t: 'e', v: 0x17 };
    // A formula cell is its cached result; the formula is neither read nor run.
    sheet.F1 = { t: 'n', v: 3, f: 'SUM(1,2)' };
    sheet.G1 = { t: 's', v: '0071234' };
    sheet['!ref'] = 'A1:G1';
    const read = await readXls(biff(sheet), request());
    expect(read.rows).toEqual([
      {
        row: 1,
        cells: [
          { column: 1, value: 'Şişli İğdır ı', kind: 'text' },
          { column: 2, value: '1200.5', kind: 'number' },
          { column: 3, value: '2025-03-31T23:50:00.000Z', kind: 'date' },
          { column: 4, value: 'true', kind: 'boolean' },
          { column: 5, value: '#REF!', kind: 'error' },
          { column: 6, value: '3', kind: 'number' },
          { column: 7, value: '0071234', kind: 'text' },
        ],
      },
    ]);
  });

  it('keeps a date no calendar has as its serial, for the row reading it to refuse', async () => {
    const sheet = XLSX.utils.aoa_to_sheet([['Date']]);
    sheet.A2 = { t: 'n', v: 1e12, z: 'yyyy-mm-dd' };
    sheet['!ref'] = 'A1:A2';
    const read = await readXls(biff(sheet), request());
    expect(read.rows[1]!.cells).toEqual([{ column: 1, value: '1000000000000', kind: 'date' }]);
  });

  it('leaves out blank cells and rows, numbering rows as Excel does', async () => {
    const sheet = XLSX.utils.aoa_to_sheet([['a'], [], ['   ', null, 'c']]);
    const read = await readXls(biff(sheet), request());
    expect(read.rows).toEqual([
      { row: 1, cells: [{ column: 1, value: 'a', kind: 'text' }] },
      { row: 3, cells: [{ column: 3, value: 'c', kind: 'text' }] },
    ]);
    expect(read.populated).toBe(2);
  });

  it('returns the first rows it is asked to keep and counts the rest', async () => {
    const sheet = XLSX.utils.aoa_to_sheet(Array.from({ length: 50 }, (_, i) => [`row ${i + 1}`]));
    const read = await readXls(biff(sheet), request({ keepRows: 5 }));
    expect(read.rows.map((r) => r.row)).toEqual([1, 2, 3, 4, 5]);
    expect(read.populated).toBe(50);
  });

  it('refuses at once, starting no thread, when no time is left', async () => {
    await expect(readXls(biff(XLSX.utils.aoa_to_sheet([['a']])), request({ timeoutMs: 0 }))).rejects.toThrow('timed out');
  });
});

/** What a refusal says: its status and its body. */
async function refusalOf(promise: Promise<unknown>): Promise<{ status: number; code?: string; params?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    const body = error.getResponse() as { code?: string; params?: Record<string, unknown> };
    return { status: error.getStatus(), code: body.code, params: body.params };
  }
  throw new Error('expected a refusal');
}

/** Whether a process is still running (signal 0 asks, sends nothing). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('readXls — the parser is a child process the API outlives', () => {
  let dir: string;
  const script = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, body);
    return path;
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'xls-child-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('ships the worker beside the reader', () => {
    expect(XLS_WORKER_PATH.endsWith('xls-reader.worker.mjs')).toBe(true);
    expect(existsSync(XLS_WORKER_PATH)).toBe(true);
  });

  it('kills a child that never answers at the deadline, and refuses the file as too slow', async () => {
    const pidFile = join(dir, 'hang.pid');
    const hang = script('hang.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nfor (;;) {}\n`);
    const started = performance.now();
    await expect(readXls(biff(XLSX.utils.aoa_to_sheet([['a']])), request({ workerPath: hang, timeoutMs: 400 }))).rejects.toThrow('timed out');
    expect(performance.now() - started).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    // Settled only once the child has gone: nothing is left running.
    expect(alive(pid)).toBe(false);
  });

  it('a child that runs out of heap aborts alone: the file is refused as too large, this process carries on', async () => {
    const hog = script('hog.mjs', 'const keep = [];\nfor (;;) keep.push(new Array(100_000).fill({ a: 1 }));\n');
    const refusal = await refusalOf(readXls(biff(XLSX.utils.aoa_to_sheet([['a']])), request({ workerPath: hog, heapMb: 32 })));
    expect(refusal).toEqual({ status: 400, code: 'bulk_xls_too_large', params: { limitMb: XLS_MAX_BYTES / 1024 / 1024 } });
    expect(alive(process.pid)).toBe(true);
  });

  it('the real parser out of heap on a real workbook is the same clean refusal', async () => {
    const big = XLSX.utils.aoa_to_sheet(Array.from({ length: 5_000 }, (_, r) => Array.from({ length: 10 }, (_, c) => `r${r}c${c}`)));
    const refusal = await refusalOf(readXls(biff(big), request({ heapMb: 16 })));
    expect(refusal).toMatchObject({ status: 400, code: 'bulk_xls_too_large' });
  });

  it('kills a child whose resident memory passes its cap (buffers a heap cap does not count)', async () => {
    const pidFile = join(dir, 'rss.pid');
    const swell = script(
      'swell.mjs',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconst keep = [];\nsetInterval(() => keep.push(Buffer.alloc(16 * 1024 * 1024, 1)), 10);\nprocess.on('message', () => undefined);\n`,
    );
    const refusal = await refusalOf(readXls(biff(XLSX.utils.aoa_to_sheet([['a']])), request({ workerPath: swell, rssMb: 160, timeoutMs: 20_000 })));
    expect(refusal).toMatchObject({ status: 400, code: 'bulk_xls_too_large' });
    expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });

  it('refuses a file over the .xls limit before any child starts', async () => {
    const marker = join(dir, 'started');
    const witness = script('witness.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'x');\n`);
    const oversize = Buffer.alloc(XLS_MAX_BYTES + 1);
    const refusal = await refusalOf(readXls(oversize, request({ workerPath: witness })));
    expect(refusal).toEqual({ status: 400, code: 'bulk_xls_too_large', params: { limitMb: 8 } });
    expect(existsSync(marker)).toBe(false);
  });

  it('runs one parse at a time: a second, while one runs, is refused at once with the capacity answer', async () => {
    const hang = script('busy.mjs', 'for (;;) {}\n');
    const book = biff(XLSX.utils.aoa_to_sheet([['a']]));
    const first = readXls(book, request({ workerPath: hang, timeoutMs: 1_500 }));
    const started = performance.now();
    const second = await refusalOf(readXls(book, request()));
    expect(second.status).toBe(429);
    expect(second.code).toBe('rate_limited');
    expect(performance.now() - started).toBeLessThan(500);
    await expect(first).rejects.toThrow('timed out');
    // The first one's end, a refusal, frees the slot.
    const third = await readXls(book, request());
    expect(third.rows).toEqual([{ row: 1, cells: [{ column: 1, value: 'a', kind: 'text' }] }]);
  });

  it('starts the child with an empty environment, in /', async () => {
    const tell = script(
      'tell.mjs',
      "process.once('message', () => process.send({ ok: true, sheets: [{ name: JSON.stringify({ env: Object.keys(process.env), cwd: process.cwd() }), index: 0, worksheet: true }], chosen: 0, rows: [], populated: 0, formats: [] }));\n",
    );
    const read = await readXls(biff(XLSX.utils.aoa_to_sheet([['a']])), request({ workerPath: tell }));
    const seen = JSON.parse(read.sheet.name) as { env: string[]; cwd: string };
    // macOS sets its text-encoding variable on every process; nothing else.
    expect(seen.env.filter((name) => name !== '__CF_USER_TEXT_ENCODING')).toEqual([]);
    expect(seen.cwd).toBe('/');
  });

  it('two reads in a row each get a fresh child, the first one gone', async () => {
    const pidFile = join(dir, 'pid.txt');
    const once = script(
      'once.mjs',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.once('message', () => process.send({ ok: true, sheets: [{ name: 'S', index: 0, worksheet: true }], chosen: 0, rows: [], populated: 0, formats: [] }));\n`,
    );
    await readXls(biff(XLSX.utils.aoa_to_sheet([['a']])), request({ workerPath: once }));
    const first = Number(readFileSync(pidFile, 'utf8'));
    await until(() => !alive(first));
    await readXls(biff(XLSX.utils.aoa_to_sheet([['a']])), request({ workerPath: once }));
    expect(Number(readFileSync(pidFile, 'utf8'))).not.toBe(first);
  });
});
