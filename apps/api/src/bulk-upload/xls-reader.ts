import { execFile, fork, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { errorBody } from '../common/api-error';
import { CapacityError } from '../common/runtime-limits';
import {
  FIRST_SHEET_NOT_A_WORKSHEET,
  SHEET_MISSING,
  WORKBOOK_HAS_NO_SHEETS,
  sheetPositionMissing,
  isDateFormatCode,
  type SheetCell,
  type WorkbookRead,
  type WorkbookSheet,
} from './xlsx-reader';
import { unreadableWorkbook } from './zip-reader';

/**
 * The bulk upload's `.xls` reader (Phase 3, design D9; task 8.2): SheetJS
 * Community Edition, pinned to 0.20.3 from its vendor tarball (task 7.1), run
 * in a child process (`xls-reader.worker.mjs`, forked) so a file built to
 * stall or bloat the parser costs that process, never the API's. (A worker
 * thread was not enough: an isolate that reaches its heap limit can abort the
 * whole process — security review F1 measured a 30 MB `.xls` taking the API
 * down with it.)
 *
 * - **Time.** `XLSX.read` is one synchronous call; no deadline check can run
 *   inside it. The child is killed (SIGKILL) when the read's time budget runs
 *   out, whatever it is doing, and the file is refused naming the limit.
 * - **Memory.** Before anything is parsed, a file over `XLS_MAX_BYTES` is
 *   refused as too large: SheetJS holds the whole workbook in memory, and
 *   that is the largest file measured to fit. Past it, the child's V8 heap is
 *   capped (`XLS_WORKER_HEAP_MB`) and its resident memory sampled from
 *   outside (`XLS_WORKER_RSS_MB`, which counts buffers a heap cap does not);
 *   reaching either ends the child — an out-of-memory abort included — and
 *   the file is refused as too large. On Linux the child also volunteers as
 *   the container's first out-of-memory victim (`oom_score_adj`).
 * - **One at a time.** A process runs one `.xls` parse; a second, while one
 *   runs, is refused at once with the API's capacity answer (429, Retry-After)
 *   rather than queued — the bulk read permits bound how many could wait.
 * - **Size and rows.** The caller refuses an over-size file before this runs;
 *   SheetJS stops at BIFF8's grid (65,536 rows), and only the first
 *   `keepRows` populated rows travel back, the rest counted.
 * - **Values only.** No formula text, HTML, styles or VBA are read; a formula
 *   cell gives its cached result and is never evaluated. The child has an
 *   empty environment (no database URL or service key) and `/` as its cwd.
 *
 * Cells come back in the worksheet reader's shape (`SheetCell`), with the same
 * conversions: a number as `String(n)`, a date-formatted serial as its UTC
 * instant (or its serial as written when no calendar has it), a boolean as
 * `true`/`false`, an error as its code.
 */

/** The parser child's V8 heap, in MiB: past it the child ends and the file is refused. */
// The API container has 1 GiB and the API's own isolate a 768 MB heap cap
// (NODE_OPTIONS, infra/terraform/application/qa). The child is a separate
// process, so its abort is never the API's; its caps are what keep the two
// together under the container's memory: the child stays under
// `XLS_WORKER_RSS_MB` resident, the evidence reader's child's own cap.
export const XLS_WORKER_HEAP_MB = 256;

/** The child's V8 young generation, per semi-space, in MiB. */
const XLS_WORKER_SEMI_SPACE_MB = 16;

/**
 * The child's resident memory, in MiB, sampled from outside: the heap, its
 * young generation, Node itself and the file's bytes (off-heap). Past it the
 * child is killed and the file refused as too large.
 */
export const XLS_WORKER_RSS_MB = 384;

/**
 * The largest `.xls` read, in bytes: past it the file is refused as too
 * large before a child starts. SheetJS holds the whole workbook as objects,
 * about 30 MB of resident memory per MB of BIFF. Measured under the caps above
 * (node 22.23.3, security review F1's follow-up): 8.0 MB (7,000 rows × 57
 * columns, or 12,000 × 30) reads in 0.6 s at 316–321 MB resident; 10.2 MB
 * (9,000 × 57) at 348 MB; 10.8 MB (16,000 × 30) and larger end in the
 * child's out-of-memory abort. A larger workbook is read as an `.xlsx`, whose
 * streaming reader takes the full 32 MB and 60,000 rows.
 */
export const XLS_MAX_BYTES = 8 * 1024 * 1024;

/** How often the child's resident memory is sampled. */
const RSS_SAMPLE_MS = process.platform === 'linux' ? 50 : 100;

/** The child's stderr kept, to tell an out-of-memory abort from a crash. */
const STDERR_KEPT = 8 * 1024;

export const XLS_WORKER_PATH = join(__dirname, 'xls-reader.worker.mjs');

export interface XlsReadRequest {
  /** 0-based tab position; absent: the first worksheet. */
  sheetIndex?: number;
  /** The tab by name (a stored draft re-read); ignored when `sheetIndex` is given. */
  sheetName?: string;
  /** Populated rows to return; the rest are counted. */
  keepRows: number;
  /** How long the parse may take before the child is killed. */
  timeoutMs: number;
  /** The refusal when the time runs out (the caller names its limit). */
  timedOut: () => BadRequestException;
  /** Another worker file, for the specs that prove termination and isolation. */
  workerPath?: string;
  /** Tighter heap and resident caps, in MiB (the specs). */
  heapMb?: number;
  rssMb?: number;
}

export interface XlsRead extends WorkbookRead {
  rows: { row: number; cells: SheetCell[] }[];
  /** Every populated row of the sheet, including those not returned. */
  populated: number;
}

interface WorkerAnswer {
  ok: boolean;
  sheets?: WorkbookSheet[];
  date1904?: boolean;
  chosen?: number | null;
  rows?: [number, (string | number | boolean)[]][];
  populated?: number;
  formats?: string[];
}

/** BIFF's error codes, as Excel shows them. */
const XLS_ERRORS = new Map<number, string>([
  [0x00, '#NULL!'],
  [0x07, '#DIV/0!'],
  [0x0f, '#VALUE!'],
  [0x17, '#REF!'],
  [0x1d, '#NAME?'],
  [0x24, '#NUM!'],
  [0x2a, '#N/A'],
  [0x2b, '#GETTING_DATA'],
]);

const MIB = 1024 * 1024;

/** Too large to read as an `.xls`: named by the largest file that is read. */
export function xlsTooLarge(): BadRequestException {
  const limitMb = XLS_MAX_BYTES / MIB;
  return new BadRequestException(
    errorBody(
      'bulk_xls_too_large',
      `An .xls workbook can be read up to ${limitMb} MB. Open it in Excel, save it as an Excel Workbook (.xlsx) and upload it again: .xlsx files are read up to 32 MB and 60,000 rows.`,
      { limitMb },
    ),
  );
}

/** Whether a parse is running in this process (one at a time). */
let parsing = false;

export async function readXls(buffer: Buffer, request: XlsReadRequest): Promise<XlsRead> {
  if (request.timeoutMs <= 0) throw request.timedOut();
  if (buffer.length > XLS_MAX_BYTES) throw xlsTooLarge();
  if (parsing) throw new CapacityError();
  parsing = true;
  let answer: WorkerAnswer;
  try {
    answer = await runChild(buffer, request);
  } finally {
    parsing = false;
  }
  if (!answer.ok || !Array.isArray(answer.sheets)) throw unreadableWorkbook();
  const sheets = answer.sheets;
  if (sheets.length === 0) {
    throw new BadRequestException(errorBody('bulk_workbook_no_sheets', WORKBOOK_HAS_NO_SHEETS));
  }
  const chosen = answer.chosen ?? null;
  if (chosen === null) {
    if (request.sheetIndex !== undefined) throw sheetPositionMissing(request.sheetIndex);
    if (request.sheetName !== undefined) {
      throw new BadRequestException(errorBody('fuel_file_sheet_missing', SHEET_MISSING(request.sheetName)));
    }
    throw new BadRequestException(errorBody('bulk_workbook_first_sheet_not_worksheet', FIRST_SHEET_NOT_A_WORKSHEET));
  }
  const sheet = sheets[chosen] ?? fail();
  const date1904 = answer.date1904 === true;
  const formats = answer.formats ?? [];
  const dateFormats = formats.map((code) => isDateFormatCode(code));
  const rows = (answer.rows ?? []).map(([row, flat]) => ({ row, cells: toCells(flat, dateFormats, date1904) }));
  return { sheets, sheet, date1904, rows, populated: answer.populated ?? rows.length };
}

function fail(): never {
  throw unreadableWorkbook();
}

/** The child's resident memory in KiB, or null when it cannot be read here. */
function residentKb(pid: number): Promise<number | null> {
  if (process.platform === 'linux') {
    try {
      const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
      return Promise.resolve(match ? Number(match[1]) : null);
    } catch {
      return Promise.resolve(null);
    }
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      execFile('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 1_000 }, (error, stdout) => {
        const kb = Number(String(stdout).trim());
        resolve(error || !Number.isFinite(kb) || kb <= 0 ? null : kb);
      });
    });
  }
  return Promise.resolve(null);
}

/**
 * One job in one child. Settles only once the child has exited, so the next
 * parse never starts beside a dying one; whatever ends it — the answer, the
 * deadline, a cap, an abort — the child is killed and the outcome is a value
 * or a 4xx refusal, never the API's own failure.
 */
function runChild(buffer: Buffer, request: XlsReadRequest): Promise<WorkerAnswer> {
  const heapMb = request.heapMb ?? XLS_WORKER_HEAP_MB;
  const rssKb = (request.rssMb ?? XLS_WORKER_RSS_MB) * 1024;
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = fork(request.workerPath ?? XLS_WORKER_PATH, [], {
        execArgv: [`--max-old-space-size=${heapMb}`, `--max-semi-space-size=${XLS_WORKER_SEMI_SPACE_MB}`],
        env: {},
        cwd: '/',
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    } catch {
      reject(new CapacityError());
      return;
    }
    let outcome: (() => void) | null = null;
    let done = false;
    let stderr = '';
    const stop = () => {
      clearTimeout(timer);
      clearInterval(sampler);
    };
    const end = (why: () => void) => {
      outcome ??= why;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => end(() => reject(request.timedOut())), request.timeoutMs);
    const sampler = setInterval(() => {
      if (child.pid === undefined || outcome) return;
      void residentKb(child.pid).then((kb) => {
        if (kb !== null && kb > rssKb) end(() => reject(xlsTooLarge()));
      });
    }, RSS_SAMPLE_MS);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_KEPT);
    });
    child.once('message', (message: WorkerAnswer) => end(() => resolve(message)));
    child.on('error', () => {
      // Not started (no pid): no close follows — the host is short of
      // processes or memory, the capacity answer. Otherwise the close decides.
      if (child.pid !== undefined || done) return;
      done = true;
      stop();
      reject(new CapacityError());
    });
    child.once('close', (_code, signal) => {
      if (done) return;
      done = true;
      stop();
      if (outcome) return outcome();
      // Ended on its own without an answer: an out-of-memory abort (V8 names
      // it on stderr and the process dies by a signal) is a file too large;
      // anything else is a file that cannot be read.
      const outOfMemory = signal !== null || /heap out of memory|Reached heap limit|allocation failed/i.test(stderr);
      reject(outOfMemory ? xlsTooLarge() : unreadableWorkbook());
    });
    child.send(
      {
        bytes: buffer,
        sheetIndex: request.sheetIndex ?? null,
        sheetName: request.sheetIndex === undefined ? (request.sheetName ?? null) : null,
        keepRows: request.keepRows,
      },
      // A child that died before reading it is decided by its close.
      () => undefined,
    );
  });
}

/** Excel's serial as an instant (`xlsx-reader.ts`'s `excelDate`, exceljs's conversion). */
function serialInstant(serial: number, date1904: boolean): string | null {
  const date = new Date(Math.round((serial - 25569 + (date1904 ? 1462 : 0)) * 86_400_000));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toCells(flat: readonly (string | number | boolean)[], dateFormats: readonly boolean[], date1904: boolean): SheetCell[] {
  const cells: SheetCell[] = [];
  for (let i = 0; i + 3 < flat.length; i += 4) {
    const column = flat[i] as number;
    const type = flat[i + 1];
    const value = flat[i + 2];
    const format = flat[i + 3] as number;
    switch (type) {
      case 's':
        if (typeof value !== 'string') fail();
        cells.push({ column, value, kind: 'text' });
        break;
      case 'n': {
        if (typeof value !== 'number' || !Number.isFinite(value)) fail();
        if (format >= 0 && dateFormats[format] === true) {
          // A date that no calendar has keeps its serial as written, for the
          // row reading it to refuse — one bad cell stops no other row.
          cells.push({ column, value: serialInstant(value, date1904) ?? String(value), kind: 'date' });
        } else {
          cells.push({ column, value: String(value), kind: 'number' });
        }
        break;
      }
      case 'b':
        cells.push({ column, value: value === true ? 'true' : 'false', kind: 'boolean' });
        break;
      case 'e':
        cells.push({ column, value: (typeof value === 'number' ? XLS_ERRORS.get(value) : undefined) ?? '#VALUE!', kind: 'error' });
        break;
      case 'd':
        if (typeof value !== 'string') fail();
        cells.push({ column, value, kind: 'date' });
        break;
      default:
        fail();
    }
  }
  return cells;
}
