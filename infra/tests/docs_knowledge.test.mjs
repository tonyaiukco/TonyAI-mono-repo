// Structure of the repository's planning knowledge and documentation.
//
// Guards what docs/README.md and CLAUDE.md promise: the session-start status
// snapshot stays small and date-free, relative links resolve, every document
// is indexed with a class and a purpose, every decision is reachable by its
// identifier, the cited sources neither move nor change, the instruction
// surfaces name only what exists, and the retired planning file stays retired.
// Node built-ins only; the file list comes from `git ls-files`. How to run it
// and how a new edition of a signed source is added: docs/development/testing.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const STATUS = 'docs/status/STATUS.md';
const LAUNCH_PLAN = 'docs/plan/launch-plan.md';
const EXECUTION_RULES = 'docs/plan/execution-rules.md';
const DOCS_INDEX = 'docs/README.md';
const DECISIONS_INDEX = 'docs/decisions/README.md';
const RETIRED_FILE = 'docs/roadmap_docs/project_status_roadmap_phases.md';
const RETIRED_NAME = 'project_status_roadmap_phases';

const STATUS_MAX_LINES = 80;
const STATUS_MAX_BYTES = 6000;
const STATUS_MAX_LINE_CHARS = 300;
const STATUS_SECTIONS = ['Release', 'In flight', 'Owed', 'Next', 'Sequence', 'Where to look'];

const CLASSES = ['living', 'source record', 'archive'];

// Paths stored in sealed factor releases, seed rows or a test. They never move.
const FROZEN_PATHS = [
  'docs/md_docs/Revision MD.md',
  'docs/md_docs/calculation_logic.md',
];
// The reviewer-signed source, pinned as the redacted copy the owner approved
// (D-20261225-09): the customer's names are examples, the figures as signed.
// A correction is a new edition in a new file; these digests never change.
const SIGNED_DIGESTS = {
  'docs/md_docs/Revision MD.md': '93530bc0cf1122aa16183d457204570d3b9b515084791842776794d8e3aadace',
};
// The signed original, which the owner keeps; the copy states its digest.
const ORIGINAL_DIGESTS = {
  'docs/md_docs/Revision MD.md': '3a0ff1f5d4e72657b00ee38d24b1b3311879a510f723490f1e03dec5e56fb749',
};

// Links into these homes must name a fragment the target defines.
const PLANNING_HOMES = [DOCS_INDEX, 'docs/status/', 'docs/plan/', 'docs/decisions/'];

const RETIRED_ROLES = ['consultant', 'data_entry', 'executive_viewer'];
const RULE_FILES = ['CLAUDE.md', 'AGENTS.md', STATUS, LAUNCH_PLAN, EXECUTION_RULES];

const MONTHS =
  'January|February|March|April|May|June|July|August|September|October|November|December|' +
  'Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec';
const DATE_PATTERNS = [
  /\b\d{4}-\d{2}-\d{2}\b/,
  /\b(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/,
  /\b\d{1,2}[./]\d{1,2}[./]\d{4}\b/,
  new RegExp(`\\b\\d{1,2}(st|nd|rd|th)?\\s+(${MONTHS})\\b`),
  new RegExp(`\\b(${MONTHS})\\s+\\d{1,2}(st|nd|rd|th)?\\b`),
  new RegExp(`\\b(${MONTHS})\\s+\\d{4}\\b`),
];

// ---------- helpers ----------

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter(Boolean).filter((p) => existsSync(join(ROOT, p)));
}

const TRACKED = trackedFiles();
const TRACKED_SET = new Set(TRACKED);
const TRACKED_DIRS = new Set();
for (const file of TRACKED) {
  let dir = posix.dirname(file);
  while (dir !== '.' && !TRACKED_DIRS.has(dir)) {
    TRACKED_DIRS.add(dir);
    dir = posix.dirname(dir);
  }
}

const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const exists = (path) => TRACKED_SET.has(path) || TRACKED_DIRS.has(path);

/** Lines of a Markdown file with fenced code blanked out (line numbers kept). */
function withoutFences(text) {
  let fence = null;
  return text.split('\n').map((line) => {
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && !line.trim().slice(open[1].length).trim()) fence = null;
      return '';
    }
    if (open) {
      fence = open[1];
      return '';
    }
    return line;
  });
}

const withoutCodeSpans = (line) => line.replace(/(`+)[^`]*?\1/g, '');

/** GitHub's heading slug. */
function slug(heading) {
  return heading
    .replace(/<[^>]+>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

const fragmentCache = new Map();
/** Fragments a Markdown file defines: explicit anchors and heading slugs. */
function fragmentsOf(path) {
  if (fragmentCache.has(path)) return fragmentCache.get(path);
  const explicit = new Map();
  const headings = new Set();
  const seen = new Map();
  for (const line of withoutFences(read(path))) {
    for (const m of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) explicit.set(m[1], (explicit.get(m[1]) ?? 0) + 1);
    const h = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    if (h) {
      const base = slug(h[1]);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      headings.add(n === 0 ? base : `${base}-${n}`);
    }
  }
  const result = { explicit, headings };
  fragmentCache.set(path, result);
  return result;
}

const LINK = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(\s*(<[^>]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REF_DEF = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/;

/** Relative links of a Markdown file: { line, target, path, fragment }. */
function linksOf(file) {
  const links = [];
  withoutFences(read(file)).forEach((raw, i) => {
    const line = withoutCodeSpans(raw);
    const targets = [...line.matchAll(LINK)].map((m) => m[1]);
    const ref = line.match(REF_DEF);
    if (ref) targets.push(ref[1]);
    for (let target of targets) {
      target = target.replace(/^<|>$/g, '');
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const hash = target.indexOf('#');
      const rawPath = hash === -1 ? target : target.slice(0, hash);
      const fragment = hash === -1 ? '' : target.slice(hash + 1);
      let decoded;
      try {
        decoded = decodeURIComponent(rawPath);
      } catch {
        decoded = rawPath;
      }
      const path = !decoded
        ? file
        : posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(file), decoded)).replace(/\/$/, '');
      links.push({ line: i + 1, target, path, fragment });
    }
  });
  return links;
}

const isMarkdown = (p) => p.endsWith('.md');
const inPlanningHomes = (p) => PLANNING_HOMES.some((home) => (home.endsWith('/') ? p.startsWith(home) : p === home));

/** Table rows of a Markdown file as arrays of cells, with their line numbers. */
function tableRows(file) {
  const rows = [];
  let header = null;
  withoutFences(read(file)).forEach((line, i) => {
    if (!line.trim().startsWith('|')) {
      header = null;
      return;
    }
    const cells = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
    if (cells.every((c) => /^:?-{3,}:?$/.test(c))) return;
    if (!header) {
      header = cells.map((c) => c.toLowerCase());
      return;
    }
    rows.push({ line: i + 1, cells, header });
  });
  return rows;
}

function report(errors, what) {
  assert.equal(errors.length, 0, `${what}: ${errors.length} problem(s)\n  ${errors.slice(0, 60).join('\n  ')}`);
}

// ---------- 1. Snapshot ----------

function dateFindings(file) {
  const found = [];
  read(file).split('\n').forEach((raw, i) => {
    const line = withoutCodeSpans(raw)
      .replace(/\]\([^)]*\)/g, ']()')
      .replace(/<a\s[^>]*>/g, '');
    for (const pattern of DATE_PATTERNS) {
      const m = line.match(pattern);
      if (m) {
        found.push(`${file}:${i + 1}: calendar date "${m[0]}"`);
        break;
      }
    }
  });
  return found;
}

test('1. the status snapshot stays within its budget, keeps its sections and states no calendar date', () => {
  assert.ok(existsSync(join(ROOT, STATUS)), `${STATUS} is missing — it is the only planning file read at session start`);
  const text = read(STATUS);
  const lines = text.replace(/\n$/, '').split('\n');
  const errors = [];
  if (lines.length > STATUS_MAX_LINES) errors.push(`${STATUS}: ${lines.length} lines, the limit is ${STATUS_MAX_LINES}`);
  const bytes = Buffer.byteLength(text);
  if (bytes > STATUS_MAX_BYTES) errors.push(`${STATUS}: ${bytes} bytes, the limit is ${STATUS_MAX_BYTES}`);
  lines.forEach((line, i) => {
    const chars = [...line].length;
    if (chars > STATUS_MAX_LINE_CHARS) errors.push(`${STATUS}:${i + 1}: ${chars} characters, the limit is ${STATUS_MAX_LINE_CHARS}`);
  });
  const headings = lines.map((l) => l.match(/^## (.+?)\s*$/)?.[1]).filter(Boolean);
  let cursor = -1;
  for (const section of STATUS_SECTIONS) {
    const at = headings.indexOf(section);
    if (at === -1) errors.push(`${STATUS}: section "## ${section}" is missing`);
    else if (at < cursor) errors.push(`${STATUS}: section "## ${section}" is out of order`);
    else cursor = at;
  }
  for (const file of [STATUS, LAUNCH_PLAN]) {
    if (existsSync(join(ROOT, file))) errors.push(...dateFindings(file));
    else errors.push(`${file} is missing`);
  }
  report(errors, 'status snapshot');
});

// ---------- 2. Links ----------

const LINK_SCOPE = TRACKED.filter(
  (p) => isMarkdown(p) && (/^(docs|infra|\.claude|\.github)\//.test(p) || !p.includes('/')),
);

test('2. relative links resolve, and links into the planning homes name a fragment that exists', (t) => {
  const errors = [];
  const unresolvedElsewhere = [];
  for (const file of LINK_SCOPE) {
    for (const link of linksOf(file)) {
      if (link.path.startsWith('..') || !exists(link.path)) {
        errors.push(`${file}:${link.line}: link target "${link.target}" does not exist`);
        continue;
      }
      if (!link.fragment || !isMarkdown(link.path) || !TRACKED_SET.has(link.path)) continue;
      const { explicit, headings } = fragmentsOf(link.path);
      let fragment = link.fragment;
      try {
        fragment = decodeURIComponent(fragment);
      } catch {
        // keep as written
      }
      if (explicit.has(fragment) || headings.has(fragment.toLowerCase())) continue;
      if (inPlanningHomes(link.path) || /^d-\d{8}-\d{2}$/.test(fragment)) {
        errors.push(`${file}:${link.line}: "${link.target}" names fragment "#${fragment}", which ${link.path} does not define`);
      } else {
        unresolvedElsewhere.push(`${file}:${link.line}: ${link.target}`);
      }
    }
  }
  t.diagnostic(`heading fragments outside the planning homes that do not resolve (reported, not enforced): ${unresolvedElsewhere.length}`);
  for (const example of unresolvedElsewhere.slice(0, 10)) t.diagnostic(`  ${example}`);
  report(errors, 'links');
});

// ---------- 3. Index ----------

test('3. every document under docs/ is indexed, and every row of docs/README.md has a class and a purpose', () => {
  assert.ok(existsSync(join(ROOT, DOCS_INDEX)), `${DOCS_INDEX} is missing — it indexes every document`);
  const errors = [];
  const indexed = new Set();
  const delegated = [];
  for (const row of tableRows(DOCS_INDEX)) {
    const classAt = row.header.indexOf('class');
    const purposeAt = row.header.indexOf('purpose');
    if (classAt === -1 || purposeAt === -1) continue;
    const cls = (row.cells[classAt] ?? '').replace(/[*`_]/g, '').trim().toLowerCase();
    if (!CLASSES.includes(cls)) errors.push(`${DOCS_INDEX}:${row.line}: class "${row.cells[classAt] ?? ''}" is not one of ${CLASSES.join(', ')}`);
    if (!(row.cells[purposeAt] ?? '').trim()) errors.push(`${DOCS_INDEX}:${row.line}: the purpose is empty`);
    for (const m of row.cells.join(' | ').matchAll(LINK)) {
      const target = m[1].replace(/^<|>$/g, '').split('#')[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const path = posix.normalize(posix.join('docs', decodeURIComponent(target)));
      indexed.add(path);
      if (posix.basename(path) === 'README.md' && path !== DOCS_INDEX) delegated.push(path);
    }
  }
  const delegatedDirs = [];
  for (const index of delegated) {
    if (!TRACKED_SET.has(index)) continue;
    delegatedDirs.push(posix.dirname(index) + '/');
    for (const link of linksOf(index)) indexed.add(link.path);
  }
  for (const file of TRACKED.filter((p) => p.startsWith('docs/') && p !== DOCS_INDEX)) {
    if (indexed.has(file)) continue;
    const owner = delegatedDirs.find((d) => file.startsWith(d));
    errors.push(owner ? `${file}: not listed by ${owner}README.md` : `${file}: no row in ${DOCS_INDEX}`);
  }
  report(errors, 'document index');
});

// ---------- 4. Decision chain ----------

test('4. every decision identifier leads to its own entry, and every entry has one index row', () => {
  assert.ok(existsSync(join(ROOT, DECISIONS_INDEX)), `${DECISIONS_INDEX} is missing — it lists every decision`);
  const errors = [];
  const rows = new Map();
  for (const row of tableRows(DECISIONS_INDEX)) {
    const m = row.cells.join(' | ').match(/\[(D-(\d{4})(\d{2})(\d{2})-\d{2})\]\(([^)#]+)#([^)]+)\)/);
    if (!m) continue;
    const [, id, y, mo, d, file, anchor] = m;
    if (rows.has(id)) {
      errors.push(`${DECISIONS_INDEX}:${row.line}: ${id} has more than one row`);
      continue;
    }
    rows.set(id, row.line);
    const log = posix.normalize(posix.join('docs/decisions', file));
    if (log !== `docs/decisions/log/${y}-${mo}.md`) errors.push(`${DECISIONS_INDEX}:${row.line}: ${id} links ${log}, not the log of ${y}-${mo}`);
    if (anchor !== id.toLowerCase()) errors.push(`${DECISIONS_INDEX}:${row.line}: ${id} links anchor #${anchor}`);
    if (!TRACKED_SET.has(log)) {
      errors.push(`${DECISIONS_INDEX}:${row.line}: ${id} links ${log}, which does not exist`);
      continue;
    }
    const lines = read(log).split('\n');
    const at = lines.flatMap((l, i) => (l.includes(`<a id="${anchor}"></a>`) ? [i] : []));
    if (at.length !== 1) {
      errors.push(`${DECISIONS_INDEX}:${row.line}: ${id}: anchor #${anchor} occurs ${at.length} times in ${log}`);
      continue;
    }
    const entry = (lines[at[0] + 1] ?? '').replace(/^\s*(?:[-*]\s+)?\**/, '');
    if (!entry.startsWith(`${y}-${mo}-${d}`)) errors.push(`${log}:${at[0] + 2}: the entry after #${anchor} does not start with ${y}-${mo}-${d}`);
  }
  for (const log of TRACKED.filter((p) => /^docs\/decisions\/log\/\d{4}-\d{2}\.md$/.test(p))) {
    read(log).split('\n').forEach((line, i) => {
      for (const m of line.matchAll(/<a id="(d-\d{8}-\d{2})"><\/a>/g)) {
        if (!rows.has(m[1].toUpperCase())) errors.push(`${log}:${i + 1}: anchor #${m[1]} has no row in ${DECISIONS_INDEX}`);
      }
    });
  }
  report(errors, 'decision chain');
});

// ---------- 5. Sources ----------

test('5. the cited sources stay at their paths, and the signed sources stay byte for byte as approved', () => {
  const errors = [];
  for (const path of FROZEN_PATHS) if (!TRACKED_SET.has(path)) errors.push(`${path}: missing — sealed releases, seed rows or a test cite this path`);
  for (const [path, digest] of Object.entries(SIGNED_DIGESTS)) {
    if (!TRACKED_SET.has(path)) continue;
    const actual = createHash('sha256').update(readFileSync(join(ROOT, path))).digest('hex');
    if (actual !== digest) errors.push(`${path}: SHA-256 ${actual} is not the approved ${digest}; a correction is a new edition in a new file`);
    if (!read(path).includes(ORIGINAL_DIGESTS[path])) errors.push(`${path}: does not name its signed original's SHA-256`);
  }
  report(errors, 'sources');
});

// ---------- 6. Instruction surfaces ----------

const INSTRUCTION_SURFACES = TRACKED.filter(
  (p) =>
    ['CLAUDE.md', 'AGENTS.md', 'README.md', STATUS, LAUNCH_PLAN, EXECUTION_RULES].includes(p) ||
    /^(\.claude\/agents|\.claude\/skills|\.github|docs\/development)\//.test(p),
);

test('6. instruction surfaces name only documents that exist, never the retired file or a retired role', () => {
  const errors = [];
  for (const file of INSTRUCTION_SURFACES) {
    const buffer = readFileSync(join(ROOT, file));
    if (buffer.includes(0) || statSync(join(ROOT, file)).size > 4 * 1024 * 1024) continue;
    const ruleFile = RULE_FILES.includes(file);
    buffer.toString('utf8').split('\n').forEach((line, i) => {
      if (line.includes(RETIRED_NAME)) errors.push(`${file}:${i + 1}: names the retired planning file`);
      for (const m of line.matchAll(/(?<![\w/.-])docs\/[^\s)\]`'"<>|*{}]+?\.md\b/g)) {
        let path = m[0];
        try {
          path = decodeURIComponent(path);
        } catch {
          // keep as written
        }
        if (!exists(path)) errors.push(`${file}:${i + 1}: names ${path}, which does not exist`);
      }
      if (ruleFile) {
        for (const role of RETIRED_ROLES) {
          if (new RegExp(`\\b${role}\\b`).test(line)) errors.push(`${file}:${i + 1}: names the retired role "${role}"`);
        }
      }
    });
  }
  report(errors, 'instruction surfaces');
});

// ---------- 7. Retired file ----------

test('7. the retired planning file stays retired', () => {
  assert.ok(
    !existsSync(join(ROOT, RETIRED_FILE)),
    `${RETIRED_FILE} exists; its content lives in docs/status, docs/plan and docs/decisions, its history in the tag planning-file-final`,
  );
});

// ---------- 8. Live guidance and historical evidence ----------

test('8. private acceptance inputs stay outside Git even in a fresh clone', () => {
  assert.ok(read('.gitignore').split(/\r?\n/).includes('/docs/uat/'));
  assert.deepEqual(TRACKED.filter((file) => file.startsWith('docs/uat/')), []);
});

test('9. the endpoint table separates current declarations from retired version writers', () => {
  const rows = tableRows('docs/api/endpoints.md').map(({ cells }) => cells);
  const current = rows.find(([, path]) => path === '`/boundary-declarations/:year/cells`');
  assert.equal(current?.[0], '`PUT`');
  const versions = rows.filter(([, path]) => path?.startsWith('`/inventory-boundaries'));
  const operations = [];
  for (const [methods, paths, description] of versions) {
    for (const method of methods.replaceAll('`', '').split(' · ')) {
      for (const path of paths.replaceAll('`', '').split(' · ')) {
        operations.push(method + ' ' + path);
        if (method !== 'GET') assert.match(description, /\b410\b/, path);
      }
    }
  }
  assert.deepEqual(operations.sort(), [
    'DELETE /inventory-boundaries/:id',
    'DELETE /inventory-boundaries/:id/subsidiaries/:subsidiaryId',
    'GET /inventory-boundaries/:id',
    'GET /inventory-boundaries?reportingYear=',
    'POST /inventory-boundaries',
    'POST /inventory-boundaries/:id/confirm',
    'PUT /inventory-boundaries/:id/subsidiaries/:subsidiaryId',
  ]);
});

test('10. LP5-04 dependencies agree in the ledger and the card', () => {
  const file = 'docs/plan/backlog.md';
  const ledger = tableRows(file).find(({ cells }) => cells[0] === 'LP5-04');
  const card = read(file).split('#### LP5-04 ')[1]?.split('\n#### ')[0];
  const dependencyLine = card?.split('\n').find((line) => line.startsWith('- **Depends on:**'));
  const expected = ['LP2-04', 'LP5-01', 'LP5-03'];
  for (const field of [ledger?.cells[6]?.split('(')[0], dependencyLine]) {
    assert.ok(field, 'Missing LP5-04 dependency list');
    const ids = field.replace(/(LP\d-)(\d{2}(?:\/\d{2})+)/g, (_, prefix, values) =>
      values.split('/').map((value) => prefix + value).join(', '));
    assert.deepEqual(ids.match(/LP\d-\d{2}/g)?.sort(), expected, field);
  }
});

test('11. later decisions are discoverable from the earlier rule', () => {
  const index = read(DECISIONS_INDEX).split('\n');
  for (const [earlier, later] of [
    ['D-20261028-01', 'D-20261210-03'],
    ['D-20261112-01', 'D-20261201-03'],
    ['D-20261130-02', 'D-20261230-05'],
    ['D-20261202-05', 'D-20261230-04'],
  ]) {
    assert.ok(index.some((line) => line.includes('[' + earlier + ']') &&
      line.indexOf('[' + later + ']') > line.indexOf('[' + earlier + ']')), earlier + ' → ' + later);
  }
});

test('12. operating instructions point to the current production runbook', () => {
  for (const path of ['docs/development/testing.md', 'docs/status/releases.md', 'AGENTS.md', 'CLAUDE.md']) {
    assert.match(read(path), /infra\/runbooks\/17-production-deploy\.md/, path);
  }
  assert.doesNotMatch(read('docs/development/testing.md'), /use the owner command .rehearse./i);
});
