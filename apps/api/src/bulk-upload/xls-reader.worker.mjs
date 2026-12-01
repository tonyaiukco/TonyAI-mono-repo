// The bulk upload's `.xls` (BIFF) parser (Phase 3, design D9; task 8.2).
//
// SheetJS Community Edition 0.20.3, from the vendor tarball (task 7.1), runs
// here and nowhere else: `xls-reader.ts` forks this file as a CHILD PROCESS
// with its own V8 heap cap, an empty environment and an IPC channel, sends it
// one job, and kills it (SIGKILL) at the read's deadline, past its memory
// cap, or as soon as the answer has arrived. `XLSX.read` is one synchronous
// call that nothing could interrupt, and an isolate that reaches its heap
// limit aborts the whole process it lives in — so it lives in this one, never
// in the API's.
//
// The file is read for values only: no formula text (a formula cell gives its
// cached result, which SheetJS never recomputes), no HTML, no styles, no VBA.
// Only the chosen worksheet's populated rows travel back, the first
// `keepRows` of them; past that they are counted, not kept.
//
// Plain ESM, the shape `nest-cli.json` copies to `dist` (`**/*.worker.mjs`);
// the CommonJS build of SheetJS is loaded so its codepage tables come with it
// (an Excel 95 workbook's text is in a Windows codepage, not UTF-16).

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** BIFF8's own grid: 65,536 rows. */
const XLS_MAX_ROWS = 65_536;

// Linux: if the container runs out of memory, the kernel picks this process
// first, never the API beside it (raising one's own score needs no privilege).
try {
  writeFileSync('/proc/self/oom_score_adj', '1000');
} catch {
  // Not Linux, or no procfs: the heap cap and the parent's sampling still hold.
}

function isWorksheet(sheet) {
  if (sheet === undefined || sheet === null) return false;
  const type = sheet['!type'];
  return type === undefined || type === 'sheet';
}

function blank(cell) {
  if (cell === undefined || cell === null) return true;
  if (cell.t === 'z') return true;
  if (cell.t === 's') return typeof cell.v !== 'string' || cell.v.trim() === '';
  return cell.v === undefined || cell.v === null;
}

function run({ bytes, sheetIndex, sheetName, keepRows }) {
  const XLSX = require('xlsx');
  const workbook = XLSX.read(bytes, {
    type: 'array',
    dense: true,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    cellText: false,
    cellDates: false,
    cellNF: true,
    bookVBA: false,
    bookDeps: false,
    bookFiles: false,
    sheetRows: XLS_MAX_ROWS,
  });
  const names = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : [];
  const sheets = names.map((name, index) => ({
    name: String(name),
    index,
    worksheet: isWorksheet(workbook.Sheets?.[name]),
  }));
  const date1904 = Boolean(workbook.Workbook?.WBProps?.date1904);

  let chosen = -1;
  if (sheetIndex !== null) {
    if (sheets[sheetIndex]?.worksheet) chosen = sheetIndex;
  } else if (typeof sheetName === 'string') {
    // Excel's tab names are unique regardless of case (the .xlsx reader's rule).
    const wanted = sheetName.toLowerCase();
    chosen = sheets.findIndex((sheet) => sheet.worksheet && sheet.name.toLowerCase() === wanted);
  } else {
    chosen = sheets.findIndex((sheet) => sheet.worksheet);
  }
  if (chosen < 0) return { ok: true, sheets, date1904, chosen: null, rows: [], populated: 0, formats: [] };

  const data = workbook.Sheets[names[chosen]]['!data'] ?? [];
  const formats = [];
  const formatIndex = new Map();
  const rows = [];
  let populated = 0;
  for (let r = 0; r < data.length; r += 1) {
    const line = data[r];
    if (!Array.isArray(line)) continue;
    const cells = [];
    for (let c = 0; c < line.length; c += 1) {
      const cell = line[c];
      if (blank(cell)) continue;
      let format = -1;
      if (typeof cell.z === 'string') {
        format = formatIndex.get(cell.z) ?? -1;
        if (format < 0) {
          format = formats.length;
          formats.push(cell.z);
          formatIndex.set(cell.z, format);
        }
      }
      const value = cell.v instanceof Date ? cell.v.toISOString() : cell.v;
      cells.push(c + 1, String(cell.t), value, format);
    }
    if (cells.length === 0) continue;
    populated += 1;
    if (populated <= keepRows) rows.push([r + 1, cells]);
  }
  return { ok: true, sheets, date1904, chosen, rows, populated, formats };
}

// One job per process. The answer is sent and the process waits: the parent
// kills it once the answer has arrived, so no exit can race the message.
process.once('message', (job) => {
  let answer;
  try {
    answer = run(job);
  } catch {
    // Whatever SheetJS throws on — not a BIFF workbook, a password, a broken
    // stream — the file cannot be read; its message never leaves this process.
    answer = { ok: false };
  }
  process.send(answer, () => undefined);
});
// The parent is gone (it crashed or shut down): nothing is waiting for an answer.
process.once('disconnect', () => process.exit(0));
