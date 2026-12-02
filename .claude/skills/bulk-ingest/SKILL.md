---
name: bulk-ingest
description: Import many rows from an uploaded CSV/XLSX/XLS into an existing TonyAI resource — parsing in memory, routing every row through the resource's own create service (never a bulk upsert), reporting row-level errors, and offering a dry run that provably persists nothing; or, for large files of the user's own layout, the generic bulk upload (a kept file, staged rows, packages). Use when a feature must accept a file of records rather than one record at a time. Not for single-file attachments (supabase-storage), new resources (tenant-api-module) or analytics (aggregation-endpoint).
---

# bulk-ingest

Accept a file of rows and turn each into a normal domain record. The **canonical
exemplar** is `apps/api/src/bulk-upload/` (WP8): activity records from CSV/XLSX.

## When to use
A feature where the user hands over many records at once — historical activity
data, a supplier list, a factor set. If the file IS the deliverable (an evidence
attachment), use `supabase-storage` instead. A file of many thousands of rows
that must wait on a decision, or be reviewed as groups, follows the variant
below ("Variant: the generic bulk upload").

## Rules (must hold)

- **Never bulk-upsert. Route every row through the resource's own create
  service.** Each row then gets its own factor snapshot (immutable, and the
  reason a historic figure is reproducible), its own lifecycle gates and its
  own audit row. `createMany` has none of those and writes past every rule the
  single-record path enforces.
- **The dry run must be a read-only code path, and a spec must PROVE it** by
  asserting the write spies were never called. Do not reach for a rolled-back
  transaction without checking one is available: `ActivityRecordsService` opens
  none, and an interactive transaction would not survive a thousand-row loop.
  Extract a read-only half of `create` instead (`previewCreate`).
- **The preview cannot see uniqueness conflicts** — Postgres raises them on the
  insert, so a dry run reports a thousand clean rows and the apply returns
  conflicts, which is worse than no dry run. You need BOTH: an in-memory `Set`
  for row-vs-row, and ONE up-front query for row-vs-stored. Mirror the index's
  own predicate — TonyAI's excludes `voided`, so a withdrawn figure does not
  hold its slot.
- **Key every segment in the DATABASE's spelling, and accept ONE spelling of an
  id.** A typed column accepts several spellings of one value and returns one;
  a JS `Set` compares text. Take the hyphenated shape in either case and
  lowercase it at the boundary — `canonicalUuid` beside `UUID_SHAPE`, applied
  by the DTO's `@Transform` + `@Matches` and called directly by the two readers
  of a RAW cell (the tenant check and the stored-slot query); key everything
  else off the validated DTO. Refuse `{…}`,
  `urn:uuid:…` and the unhyphenated form as `invalid` on their own row. Do NOT
  fold them — that was tried (#113) and needed a hand-measured grammar table
  and a probe to keep it honest, for spellings nobody types. Two consequences:
  only a cell that IS an id goes into a tenant check or a Prisma `IN` list (a
  non-uuid there is a P2023, outside every catch), and a blank optional id
  stays blank. Test with ids containing hex LETTERS — seeded ids are all
  digits, so `toUpperCase()` is a no-op on them.
- **Parse strictly; never coerce.** `Number('')` is `0`, and a zero is a
  REPORTED quantity that enters the inventory. Refuse `''`, `'1,200'`
  (ambiguous across locales), `'1e3'` and `'0x10'`. A strict numeric regex also
  kills `=SUM(A1)` as a type error, with no allow-list and no false positives.
  A refusal the user can act on gets its own row code, not `invalid`: a comma
  figure is `wrong_decimal_separator` (`isCommaFigure`), and a DTO constraint
  declared with `codedConstraint` keeps its code on the row (`rowCodeOf` —
  `activity_value_too_large`). A screen that shows the code gets its TR/EN
  label in that screen's catalogue (`localise-ui`).
- **Show what was read (D15).** The preview's accepted row carries the number
  and unit the write will store (`activityValue`, `storedUnit(activityUnit)`),
  taken from the validated DTO, never the cell's text — a dot-decimal file's
  `1.234` must be SEEN as 1.234 before anyone applies it.
  Do **not** fix this with `@Type(() => Number)`: that repairs the CSV case by
  breaking the live HTTP one.
- **Several file rows, one record: group before the duplicate check.** When a
  record holds a list (a refrigerant's equipment lines, LP4-02 PR4), one row
  per item is grouped into its record by the record's key — ids case-blind,
  the period canonical — before `duplicate_in_file` asks, and the stored-slot
  query reads the grouped records. Write the record whole or not at all: its
  one refusal sits on the line and column at fault and names every line's row,
  so `accepted + errors === totalRows` still counts records
  (`record-inputs.ts`). A derived quantity (the sum of the lines) is never also
  typed on the line: refuse a filled cell rather than reconcile two figures.
- **Formula handling is asymmetric.** On parse, flag the row in the report —
  never reject it, and never prefix on the way in: a stored apostrophe is
  re-neutralised on the next export and corrupts the value permanently, and a
  leading `-` is an ordinary variance reason. Neutralise on the way OUT. Both
  helpers — `isFormulaLead` in, `csvField` out — live in
  `apps/api/src/common/csv-cell.ts`. Import from there, **never from
  `reports/`**, which has a lookalike `csvField`; an ESLint rule forbids that,
  naming this case.
- **Validate through the resource's real DTO**, with `main.ts`'s pipe options
  (`whitelist`, `forbidNonWhitelisted`) reproduced by hand — the global
  `ValidationPipe` does not run inside a loop.
- **Tenant-check the whole file before writing anything.** A file naming an
  entity the caller cannot reach is the wrong file; importing the rows that
  happen to match is worse than refusing all of them. Name the offending ROW
  NUMBERS, not the ids.
- **A partial import must be enumerable.** No transaction spans the batch, so a
  lock landing mid-file leaves rows 1..N written. List accepted rows
  individually — a report that says only "failed" turns that into a
  data-integrity incident.
- **One audit row for the batch under its OWN verb**, plus the per-row rows the
  create path already writes: `bulk_import` / `bulk_submit` with
  `entityId: null` and a `diff.bulk` summary, never an existing verb with a
  null id, which made a refusal indistinguishable from a created record. The
  new verb is one member in `AUDIT_ACTIONS` (shared-types) plus one entry in
  the web audit
  page's exhaustive colour map — that compile error is the point of the map.
  Write the batch row on a dry run and on an apply, even when every row failed.
  Of the pre-flight refusals, audit only the ones that say something about the
  CALLER (a role that may not write, a file naming another tenant's entity),
  never a malformed file (bad header, wrong extension, empty, oversized, too
  many rows, bytes that are not UTF-8): that is a 400 that touched nothing, and auditing it
  fills an append-only table with caller-controlled text at the throttle's rate.
- **An applied import is a batch entity, not an audit row**, if users must come
  back to "the records from that file" after a refresh: a table
  (`import_batches`: owner organisation, uploader, the subsidiaries the file
  names, file name/format/size/sha256, storage key, status and counts), a
  nullable FK on the created records, and RLS by the `rls-for-table` skill.
  Create the batch row BEFORE the loop so each record carries its id — through
  a server-side argument to `create`, never a DTO field — and close it after
  (`completed`, or `failed` when the loop aborts; a leftover `processing` is an
  honest "interrupted"). Store the source file first and remove it if the row
  cannot be written. A dry run creates nothing. Scope a batch's readers by the
  subsidiaries the FILE names, not the rows accepted: the file holds refused
  rows too.
- **Cap rows and bytes explicitly.** Nest's 100 KB JSON body limit does **not**
  apply to a multipart upload. Derive the row cap from the per-row query budget
  and write the arithmetic down beside the constant.
- **The extension is the gate; the MIME type is advisory.** Windows browsers
  send `.csv` as `application/vnd.ms-excel` (and sometimes
  `application/octet-stream`), so a MIME rule — which is what `evidence` has —
  refuses an ordinary spreadsheet export. The declared type is client-controlled and buys no
  security: the extension picks the parser, and the parser refuses what is not
  a spreadsheet.
- **The file's bytes must be UTF-8, or the file is refused whole.** The decode
  is lossy and silent, so anything else reaches a free-text column as U+FFFD on
  a row nobody can edit. Guard the CSV buffer and each XLSX part; never
  transcode. See TRAPS.md — this one has a second door.
- **Strip the BOM** — belt and braces, since this product's own CSV export
  writes one (#91) and re-importing a TonyAI file is the first thing a user
  tries. Measure before claiming it is the mechanism: `trim()` already removes
  U+FEFF, so a header matcher that trims is protected either way.

## Steps

1. **Contract** — add `XxxUploadReportDTO`, a row-issue interface, a closed
   issue-code union, the column list, and the caps to
   `packages/shared-types/src/index.ts`; `pnpm --filter @tonyai/shared-types build`.
2. **Seam** — if the target service has no read-only half, extract one first,
   **in its own PR**: it changes a shipped write path and needs its own review.
3. **Parser** — `parse-rows.ts`: extension sniff → papaparse (CSV) /
   `readFirstWorksheet` (XLSX — never exceljs's reader, see the traps) →
   `Record<Column, string>` per row, carrying the file's own line
   number (header = 1, so it matches what Excel shows). Map headers by NAME,
   case- and space-insensitively; refuse unknown, missing and duplicated
   columns rather than dropping them.
4. **Service** — batch pre-flight (role FIRST, then file, parse, row cap,
   tenant — all inside the audited refusal), one query for
   stored keys, then the loop: flag → map → validate → dedupe → preview or
   create, catching per row and continuing.
5. **Controller** — `FileInterceptor('file', { limits, defParamCharset: 'utf8' })`
   and a route-scoped `ThrottlerGuard`; never a second `APP_GUARD`. The storage
   is the library's own and needs `@nestjs/throttler` >= 6.7.0 (earlier releases
   stopped every other key's hits from expiring when any one block ended);
   `common/throttler-storage.contract.spec.ts` pins that. No forked internals.
6. **Specs** — DB-free, and THREE files, not one. A service spec (the dry-run
   proof, the dedupe pair, the error-code mapping, the partial-batch
   enumeration, a strict-parse table, and an assertion that the cell's number
   is the number written). A **route-metadata controller spec** in the
   `subsidiaries.controller.spec.ts` style — a Nest testing module cannot
   resolve these controllers, because vitest/esbuild emits no
   `design:paramtypes` — because hardcoding the dry-run flag in the controller
   otherwise passes the entire suite. And an **options-DTO spec**, because the
   flag that decides whether a thousand writes happen is one boolean. The
   multipart FIELD NAME is reachable from neither; it needs e2e.

7. **Throw a class, branch on `instanceof`, never on a sentence.** If two
   failures would arrive as the same Nest exception, give each its own subclass
   in the THROWER's module (`activity-records/errors.ts`,
   `calculations/errors.ts`, `bulk-upload/errors.ts`) and let the mapper check
   the class. Keep the
   sentence as the class's default message — the web mirrors some of them —
   but never read it. Binding an exported message constant was the previous
   rule and it still left the coupling in the text; a spec that retypes the
   literal tests the matcher against a string the spec owns.

## The loop

```ts
for (const parsed of rows) {
  const rowWarnings = [];                           // published only with an accepted row
  try {
    if (isFormulaLead(cells.freeText)) rowWarnings.push(flag(row, 'formula_lead'));  // FLAG only
    const mapped = mapRow(cells);                                   // strict parse
    if ('issue' in mapped) { error(row, mapped.issue); continue; }
    const dto = plainToInstance(CreateXxxDto, mapped.dto);
    const failures = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
    if (failures.length) { error(row, failures.length === 1 ? rowCodeOf(failures[0]) : 'invalid', failures[0]); continue; }

    // Canonicalise BEFORE keying — the stored spelling is the slot's identity.
    // Skip the dedupe when the value names no period; the service's own 400
    // is the right answer there.
    const canonical = canonicalPeriodValue(dto.reportingPeriod, dto.periodValue);
    if (canonical === null) { /* fall through to the service */ }
    const key = slotKey(dto, canonical);            // the unique index's columns
    if (seenInFile.has(key)) { error(row, 'duplicate_in_file'); continue; }
    seenInFile.add(key);
    if (storedKeys.has(key)) { error(row, 'duplicate_existing'); continue; }

    if (dryRun) { const p = await svc.previewCreate(user, dto); accept(row, null, p); }
    else        { const r = await svc.create(user, dto);        accept(row, r.id, r); }   // value + unit from r (as stored)
    warnings.push(...rowWarnings);                  // only now: the row exists, or would
  } catch (e) {
    if (e instanceof ForbiddenException) throw e;   // backstop: the role is refused in the audited pre-flight
    error(row, mapException(e));                    // continue — never abort
  }
}
```

## Variant: the generic bulk upload (staged rows, packages, a kept file)

Use this shape instead of "one row → one record" when a file holds far more
rows than the records a screen can carry (a year of fuel card fills is ~45,000
rows), when the file's layout is the user's and not ours (any provider, any
headers, extra columns), or when review must act on a group, not a record.
The exemplar is phase3 design D9–D11: `apps/api/src/bulk-uploads/` (the draft,
columns, values, preview, send, formation, saved choices, recent uploads,
release), `apps/api/src/bulk-upload/bulk-file-reader.ts` (+ `xlsx-reader.ts`,
`xls-reader.ts` and its worker) and `apps/api/src/fuel-batches/` (the package
lifecycle). The field definition is shared: `bulkDefinitionFor(category)` in
`@tonyai/shared-types` (`bulk-fields.ts`, `bulk-reading.ts`,
`mobile-combustion-bulk.ts`). The rules above still hold — every record is
written by the record service's own create core. What changes is that **the
file's rows are not records**, and **the file is kept**.

1. **One component, driven by the category's field definition.** A category
   opens bulk upload by having a definition: its fields are the manual entry
   form's fields (required marks, allowed values, units, known headers per
   field). Never per-provider adapters: suggest a column only on an exact
   known header (or the column set saved for this header sequence), and let
   the user choose every other one; a field the file lacks takes one value for
   the whole file (an entity, a fuel, a period).
2. **The file step stores a draft, never rows.** `POST /bulk-uploads` keeps the
   original in the private `import-sources` bucket through storage intents
   (whole or nothing — `supabase-storage`), as an `import_batches` row in state
   `draft`. Every later step names the draft by id and re-reads the stored file:
   going back never asks for the file again, and only the file step spends the
   import quota. A file already SENT for the organisation and category is
   stored as a draft too: the preview notes it (`uploadedBefore`) and the send
   refuses it (`bulk_file_uploaded_before`, nothing stored) only when it adds
   no new row, under an advisory lock on (organisation, category, sha256). The
   same file over the caller's own draft answers that draft.
3. **Read under fixed bounds, by the reader that fits the format.** `.csv`
   through papaparse, `.xlsx` through the streaming reader (zip, unpacked-size
   and UTF-8 defences), `.xls` through SheetJS CE from the pinned vendor
   tarball (never the npm registry's stale `xlsx`), in a `worker_threads`
   worker with a capped heap, terminated at the deadline. Size, rows and time
   are shared-types constants (`BULK_FILE_MAX_SIZE_BYTES`, `BULK_FILE_MAX_ROWS`,
   `BULK_FILE_READ_TIMEOUT_MS`). Find the header row by the definition's known
   headers (`BULK_KNOWN_HEADER_MIN_MATCHES`) among the leading rows, offer the
   candidates, and let the user pick another — text-heavy data rows beat a
   "most filled row" rule.
4. **Reading rules are pure functions in shared-types**, each with a spec:
   one number format per column decided by the column's own cells (Turkish
   when nothing decides, and say so); the date forms with and without time,
   wall clock, no zone; the two total-row rules (a `TOPLAM` label, or a
   quantity equal to the sum of the rows before it); plate normalisation and
   the road-plate test; fuel recognition with the not-fuel words first.
5. **Each distinct value is settled once, and the answer is saved.** The values
   step lists every distinct entity name, fuel name and unit number with its
   mark (`recognised`, `saved`, `unknown`). An entity is assigned automatically
   only on an exact match with the company register, and only among entities
   the uploader may write. The send saves the answers (`bulk_mappings`, per
   organisation and category, attributed); a saved answer never overrides one
   given now; a masterkey or a central reporter corrects them on the saved
   mappings routes, each correction audited.
6. **Preview stores nothing; send stores every row in ONE transaction.** The
   preview answers rows read, to send and skipped with a reason each, the file
   total beside the total to send, the packages it would form and non-blocking
   notes (a yearly figure beside monthly ones of the same slot). The send
   re-reads the uploader, plans again, and stores each row in `bulk_rows` —
   `staged` with its keyed digest, or `skipped` with the reason — the upload
   `sent`, the choices saved, one audit row. A row's repeat key is its record
   number when the file has one, else every field; a row with neither a record
   number nor a time-bearing date adds its occurrence in the file (equal rows
   of one file are never repeats of each other; earlier files still dedupe
   them as a multiset). The digest is
   HMAC-SHA256 under the organisation's key, unique among live rows (a partial
   unique index), so a concurrent upload's row lands as a `repeat`.
7. **Plates are stored, in the staged rows only (D11).** The normalised plate
   or unit number lives in `bulk_rows.fields` and is part of the repeat key; it
   is returned only by the upload's and the package's row reads, and never
   copied to records, audit rows (count rows, never list plates), logs (the
   observability redaction list names the field) or reports.
8. **Packages are formed in bounded, idempotent steps.** One package
   (`fuel_batches`, `source = 'bulk'`) per upload and entity; one record per
   fuel, usage and period, each through `previewCreate` + `createInTransaction`
   under the lifecycle lock order (`lockPeriodsShared`, the single-entry year
   locks, `declareFuelBatchStep` for TA029). One entity is one transaction; a
   unique key on (upload, entity) makes a repeated step form only what is still
   staged, so the resume route (`POST /bulk-uploads/:id/packages`) is the same
   call. Re-read the uploader's authority at every step: a lost company skips
   its rows `outside_access`; any other refusal leaves them staged and names
   the code, and the uploader may release them (`skipped_by_user`). Settle the
   upload `completed` only when no row is staged and no package is a
   never-submitted draft.
9. **Evidence per package, one copy each.** "Add to all packages" stores one
   copy per package under that package's company, so each approver opens its
   own; a package without evidence is not submitted (`evidence_required`), and
   the upload stays unfinished until it is.

Specs: DB-free for the pure rules (shared-types), the reader, the plan, the
service (draft, preview stores nothing, the send's single transaction, repeats,
a withdrawn grant between preview and send), formation (idempotence, refusals,
release) and the routes' groups; the transactions, triggers, RLS and races
against a real database (`apps/api/test/int/bulk-*.int.spec.ts`), on synthetic
fixtures shaped like the real files (never a real provider file).

The provider pipeline it replaced (`inc28-fuel-bulk`: adapters, `fuel_rows`,
`fuel_accounts`, a holder and a takeover, batches per invoice) is retired:
its tables are no longer written and not dropped, and a batch formed before
phase3 stays decidable on the `/fuel-batches` routes.

## Traps this skill exists to record

They are in **[TRAPS.md](TRAPS.md)**, beside this file — fifteen of them, each a
measured incident: the lossy UTF-8 decode, exceljs's out-of-memory abort, how to
prove a defence (and the two ways of proving one that do not work), quoting the
file's own text, `dryRun` coercion, role-first, and batch logging.

Read it before writing the parser, the service loop, or any refusal sentence. It is a separate file
so that this one stays the recipe: the rules and the loop are what you follow
every time, the traps are what you check yourself against once.

## Verify

```bash
pnpm --filter @tonyai/shared-types build
pnpm --filter @tonyai/api typecheck && pnpm --filter @tonyai/api test
```
