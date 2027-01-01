/**
 * The `activity_records` triggers as the migrations leave them (LP3-03, and
 * LP4-01's K5 without the location exemption), read as text and pinned to the
 * API they back: K5's editable statuses are the service's EDITABLE_STATUSES,
 * the SQLSTATEs are the ones `recordTriggerCode` maps, and the slot-kind check
 * compares exactly the unique index's first six columns. A drift in either
 * place fails here, in `pnpm test`, before `test:int`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EDITABLE_STATUSES } from './activity-records.service';

const migrations = resolve(__dirname, '../../../../packages/db/prisma/migrations');
const dirs = readdirSync(migrations).filter((d) => /^\d/.test(d)).sort();
const read = (d: string) => readFileSync(join(migrations, d, 'migration.sql'), 'utf8');
const sql = read(dirs.find((d) => d.endsWith('_lp3_03_factor_model')) ?? 'missing');
const lp401 = read(dirs.find((d) => d.endsWith('_lp4_01_cascade_guard')) ?? 'missing');
const guards = read(dirs.find((d) => d.endsWith('_lp4_02_record_write_guards')) ?? 'missing');

/** The guarded table's owner, as the triggers look it up. */
const OWNER = '(SELECT pg_catalog.pg_get_userbyid(c."relowner") FROM "pg_catalog"."pg_class" c WHERE c."oid" = TG_RELID)';
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The body the LAST definition of `name` gives it — the last migration that
 * defines it, and the last definition inside that one: what the database runs,
 * read the way `runtime-role.mjs`'s `expectedTriggerFunctionBodies` reads it.
 */
function functionBody(name: string): string {
  let body: string | undefined;
  const definition = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION "public"\\."${name}"\\(\\)`, 'g');
  for (const d of dirs) {
    const text = read(d);
    for (const m of text.matchAll(definition)) body = text.slice(m.index, text.indexOf('$fn$;', m.index));
  }
  if (body === undefined) throw new Error(`no function ${name}`);
  return body;
}

/**
 * K5's body in two: the one-time gas recalculation block (natural gas v3.1,
 * D-20261231-01), which a later migration removes, and everything else, which
 * must stay what it was. When the block is gone, `gasException` is ''.
 */
function snapshotGuard(): { gasException: string; rest: string } {
  const body = functionBody('activity_records_snapshot_immutable');
  const start = body.indexOf('  -- The one-time recalculation of approved 2026 natural gas records');
  if (start < 0) return { gasException: '', rest: body };
  const end = body.indexOf('  IF OLD."status" NOT IN (', start);
  return { gasException: body.slice(start, end), rest: body.slice(0, start) + body.slice(end) };
}

describe('the activity_records integrity triggers', () => {
  it('K5 lets exactly EDITABLE_STATUSES change a snapshot', () => {
    const body = functionBody('activity_records_snapshot_immutable');
    const list = /OLD\."status" NOT IN \(([^)]*)\)/.exec(body)?.[1] ?? '';
    const statuses = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(statuses.sort()).toEqual([...EDITABLE_STATUSES].sort());
  });

  it('K5 tests OLD, and guards the snapshot and every input it was computed from — its site included, for every writer', () => {
    const { rest: body } = snapshotGuard();
    expect(body).toContain('CREATE OR REPLACE FUNCTION'); // LP4-01's, not LP3-03's
    for (const column of [
      'calculation', 'activity_type', 'category', 'activity_value', 'activity_unit', 'parameters', 'scope',
      'reporting_year', 'reporting_period', 'period_value', 'subsidiary_id', 'location_id',
    ]) {
      expect(body).toContain(`NEW."${column}" IS DISTINCT FROM OLD."${column}"`);
    }
    // LP4-01: the site's key is RESTRICT, so no ON DELETE SET NULL detaches
    // it, and no writer — the owner included — is exempt any more.
    expect(body).not.toContain('current_user');
    expect(body).not.toContain('SELECT ');
    expect(body).not.toContain('SECURITY DEFINER');
  });

  it("LP4-01 changes only K5's location test: otherwise LP3-03's body, word for word, with LP4-02's parameters and the recall step", () => {
    const original = sql.slice(
      sql.indexOf('CREATE FUNCTION "public"."activity_records_snapshot_immutable"()'),
      sql.indexOf('$fn$;', sql.indexOf('CREATE FUNCTION "public"."activity_records_snapshot_immutable"()')),
    );
    const { rest: current } = snapshotGuard();
    const lines = (text: string) => text.split('\n').slice(1); // past the CREATE line
    const removed = lines(original).filter((l) => !lines(current).includes(l));
    const added = lines(current).filter((l) => !lines(original).includes(l));
    expect(removed).toEqual([
      "SET search_path = ''",
      '    OR (NEW."location_id" IS DISTINCT FROM OLD."location_id"',
      `        AND (NEW."location_id" IS NOT NULL OR current_user <> ${OWNER}))`,
    ]);
    // Since then: the pinned search path (LP3-04), LP4-02's parameters (D3),
    // the author's recall (BUG-R2-03) and the variable of the natural gas exception.
    expect(added).toEqual([
      'SET search_path = pg_catalog, pg_temp',
      'DECLARE',
      '  others "public"."activity_records"%ROWTYPE;',
      '    OR NEW."parameters" IS DISTINCT FROM OLD."parameters"',
      '    OR NEW."location_id" IS DISTINCT FROM OLD."location_id"',
      "       'submitted>draft',",
    ]);
  });

  it("K5's one exception names every condition, and falls through to the refusal when one fails (natural gas v3.1, D-20261231-01)", () => {
    const { gasException: block } = snapshotGuard();
    const conditions = block
      .split('\n')
      .map((line) => line.trim().replace(/^(IF|AND) /, '').replace(/ THEN$/, ''))
      .filter((line) => line !== '' && !line.startsWith('--'));
    expect(conditions).toEqual([
      `OLD."status" = 'approved' AND NEW."calculation" IS DISTINCT FROM OLD."calculation"`,
      "pg_catalog.current_setting('tonyai.gas_recalculation', true) = pg_catalog.pg_current_xact_id()::text",
      // The new row with the old calculation is the old row, byte for byte: nothing else is freed.
      'others := NEW;',
      'others."calculation" := OLD."calculation";',
      `session_user = ${OWNER}`,
      'current_user = session_user',
      `OLD."category" = 'Natural Gas'`,
      'OLD."reporting_year" = 2026',
      `jsonb_typeof(OLD."calculation") = 'object'`,
      `jsonb_typeof(NEW."calculation") = 'object'`,
      `OLD."calculation"->>'geographyCode' = 'TR'`,
      `NEW."calculation"->>'geographyCode' = 'TR'`,
      'others *= OLD',
      'RETURN NEW;',
      'END IF;',
      'END IF;',
    ]);
  });

  it("LP4-01: every parent key refuses a delete and a key change, so no referential action — which runs as the owner — writes a record", () => {
    expect(lp401).toMatch(
      /ADD CONSTRAINT "activity_records_location_id_subsidiary_id_fkey"\s+FOREIGN KEY \("location_id", "subsidiary_id"\) REFERENCES "locations"\("id", "subsidiary_id"\) ON DELETE RESTRICT ON UPDATE RESTRICT;/,
    );
    expect(lp401).toMatch(
      /ADD CONSTRAINT "activity_records_subsidiary_id_fkey"\s+FOREIGN KEY \("subsidiary_id"\) REFERENCES "subsidiaries"\("id"\) ON DELETE RESTRICT ON UPDATE RESTRICT;/,
    );
    expect(lp401).toMatch(
      /ADD CONSTRAINT "activity_records_import_batch_id_fkey"\s+FOREIGN KEY \("import_batch_id"\) REFERENCES "import_batches"\("id"\) ON DELETE NO ACTION ON UPDATE NO ACTION;/,
    );
    expect(lp401).toContain('DROP CONSTRAINT "activity_records_location_id_fkey";');
  });

  it("LP4-01: a record is born with the status the service creates, and only the API's login or the owner moves it", () => {
    // `create` writes ActivityRecordStatus.draft and nothing else; the
    // lifecycle's moves (submit, review, approve, reject, void, lock, unlock)
    // run on the API's DATABASE_URL — the runtime login, `tonyai_runtime`.
    const body = functionBody('activity_records_lifecycle_writer');
    const born = [...(/IF NEW\."status" <> '([a-z_]+)'/.exec(body) ?? [])][1];
    expect(born).toBe('draft');
    expect([...EDITABLE_STATUSES]).toContain(born);
    expect(body).toMatch(new RegExp(`ELSIF session_user <> 'tonyai_runtime'\\s+AND session_user <> ${escape(OWNER)} THEN`));
    expect(body).toContain("ERRCODE = 'TA005'");
    expect(body).not.toContain('current_user');
    expect(lp401).toContain('ENABLE ALWAYS TRIGGER "activity_records_lifecycle_writer"');
  });

  it("K11 (LP4-02): only the API's login or the owner rewrites what a draft says — every input K5 freezes once it is committed, and any record's input", () => {
    const body = functionBody('activity_records_lifecycle_writer');
    const frozen = [...functionBody('activity_records_snapshot_immutable').matchAll(/NEW\."([a-z_]+)" IS DISTINCT FROM OLD\."\1"/g)]
      .map((m) => m[1])
      .filter((column) => column !== 'id' && column !== 'status');
    expect(frozen).toContain('calculation');
    for (const column of frozen) expect(body).toContain(`NEW."${column}" IS DISTINCT FROM OLD."${column}"`);
    // The same editable statuses the service writes in, and the free-form input at any status.
    const editable = /OLD\."status" IN \(([^)]*)\)/.exec(body)?.[1].split(',').map((s) => s.trim().replace(/'/g, ''));
    expect(editable?.sort()).toEqual([...EDITABLE_STATUSES].sort());
    expect(body).toMatch(/IF NEW\."input" IS DISTINCT FROM OLD\."input"\s+OR NEW\."created_by" IS DISTINCT FROM OLD\."created_by"\s+OR \(OLD\."status" IN/);
    expect(body).toContain("ERRCODE = 'TA006'");
    // Nor deletes one to insert it again under its id: a draft or rejected
    // record goes through the API (or the owner) only.
    const del = functionBody('activity_records_committed_delete');
    expect(del).toMatch(
      new RegExp(`IF OLD\\."status" IN \\('draft', 'rejected'\\)\\s+AND session_user <> 'tonyai_runtime'\\s+AND session_user <> ${escape(OWNER)} THEN\\s+RAISE EXCEPTION USING\\s+ERRCODE = 'TA006'`),
    );
  });

  it("LP4-02 (29): a record is inserted by the API's login or the owner alone — a direct client's new draft carries forged inputs K11 cannot see (TA006)", () => {
    const body = functionBody('activity_records_lifecycle_writer');
    const insert = body.slice(body.indexOf("IF TG_OP = 'INSERT' THEN"), body.indexOf('ELSIF '));
    expect(insert).toMatch(
      new RegExp(
        `IF session_user <> 'tonyai_runtime'\\s+AND pg_catalog\\.current_setting\\('session_replication_role'\\) <> 'replica'\\s+AND session_user <> ${escape(OWNER)} THEN\\s+RAISE EXCEPTION USING\\s+ERRCODE = 'TA006'`,
      ),
    );
    // The born-a-draft rule still answers first (TA005), for the owner's exemption too.
    expect(insert.indexOf("ERRCODE = 'TA005'")).toBeGreaterThan(-1);
    expect(insert.indexOf("ERRCODE = 'TA005'")).toBeLessThan(insert.indexOf("ERRCODE = 'TA006'"));
  });

  it("LP4-02 (27): a subsidiary's or a site's geography — the factor every draft under it is priced with — changes in the API's (audited) session or the owner's alone (TA015)", () => {
    const body = functionBody('geography_code_writer');
    expect(body).toMatch(
      new RegExp(
        `IF NEW\\."geography_code" IS DISTINCT FROM OLD\\."geography_code"\\s+AND session_user <> 'tonyai_runtime'\\s+AND session_user <> ${escape(OWNER)} THEN\\s+RAISE EXCEPTION USING\\s+ERRCODE = 'TA015'`,
      ),
    );
    expect(body).not.toContain('current_user');
    expect(body).not.toContain('SECURITY DEFINER');
    for (const table of ['subsidiaries', 'locations']) {
      expect(guards).toMatch(
        new RegExp(`CREATE TRIGGER "${table}_geography_writer"\\s+BEFORE UPDATE ON "${table}"\\s+FOR EACH ROW EXECUTE FUNCTION "public"\\."geography_code_writer"\\(\\);`),
      );
      expect(guards).toContain(`ALTER TABLE "${table}" ENABLE ALWAYS TRIGGER "${table}_geography_writer";`);
    }
  });

  it('K5 freezes the id in every status, before it looks at the status at all', () => {
    const body = functionBody('activity_records_snapshot_immutable');
    const id = body.indexOf('IF NEW."id" IS DISTINCT FROM OLD."id" THEN');
    expect(id).toBeGreaterThan(-1);
    expect(id).toBeLessThan(body.indexOf('OLD."status" NOT IN'));
  });

  it('never trusts pg_trigger_depth(), which any role can raise with a temp-table trigger — only the owner itself deletes a committed record', () => {
    for (const name of ['activity_records_snapshot_immutable', 'activity_records_committed_delete', 'activity_records_slot_kind']) {
      expect(functionBody(name), name).not.toContain('pg_trigger_depth');
    }
    const del = functionBody('activity_records_committed_delete');
    expect(del).toMatch(new RegExp(`OLD\\."status" NOT IN \\('draft', 'rejected'\\)\\s+AND current_user <> ${escape(OWNER)} THEN`));
  });

  it('the slot rule steps aside only for a restore\'s inserts (replica mode, the owner\'s alone)', () => {
    const body = functionBody('activity_records_slot_kind');
    expect(body).toContain(`IF TG_OP = 'INSERT' AND pg_catalog.current_setting('session_replication_role') = 'replica' THEN\n    RETURN NEW;`);
    expect(body.match(/session_replication_role/g)).toHaveLength(1);
  });

  it("K5 allows exactly the review lifecycle's status changes — the API's gates, and nothing a rewind needs", () => {
    const body = functionBody('activity_records_snapshot_immutable');
    const list = /= ANY \(ARRAY\[([^\]]*)\]\)/.exec(body)?.[1] ?? '';
    const allowed = [...list.matchAll(/'([a-z_]+>[a-z_]+)'/g)].map((m) => m[1]).sort();
    // Each from the service's own gate: submit (draft | rejected), recall
    // (submitted, BUG-R2-03), startReview (submitted), approve and reject
    // (submitted | under_review), void (approved), and the period lock's bulk
    // lock and unlock.
    expect(allowed).toEqual(
      [
        'draft>submitted', 'rejected>submitted',
        'submitted>draft',
        'submitted>under_review',
        'submitted>approved', 'under_review>approved',
        'submitted>rejected', 'under_review>rejected',
        'approved>voided', 'approved>locked', 'locked>approved',
      ].sort(),
    );
    // The only way into draft after creation is the author's recall, and only
    // from submitted — never from review or a committed figure. Every other way
    // back to an editable status passes through review's rejection.
    expect(allowed.filter((t) => t.endsWith('>draft'))).toEqual(['submitted>draft']);
    expect(allowed.filter((t) => [...EDITABLE_STATUSES].some((e) => t.endsWith(`>${e}`))).sort()).toEqual([
      'submitted>draft',
      'submitted>rejected',
      'under_review>rejected',
    ]);
  });

  it('raise the SQLSTATEs the service maps to 409', () => {
    expect(functionBody('activity_records_snapshot_immutable')).toContain("ERRCODE = 'TA001'");
    expect(functionBody('activity_records_slot_kind')).toContain("ERRCODE = 'TA002'");
    for (const name of ['activity_records_snapshot_immutable', 'activity_records_slot_kind']) {
      expect(sql).toContain(`ENABLE ALWAYS TRIGGER "${name}"`);
    }
  });

  it("compare a slot on exactly the unique index's first six columns", () => {
    const index = /ON "activity_records" \(([^)]*)\)\s*NULLS NOT DISTINCT/.exec(sql)?.[1] ?? '';
    const columns = [...index.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(columns.at(-1)).toBe('activity_type');
    const body = functionBody('activity_records_slot_kind');
    const compared = [...body.matchAll(/r\."([a-z_]+)" (?:=|IS NOT DISTINCT FROM) NEW\."\1"/g)].map((m) => m[1]);
    expect(compared).toEqual(columns.slice(0, 6));
    // The early return — "same slot, same kind, nothing to check" — must test
    // the same six columns, or an update moving a row to another slot would
    // skip the check.
    const early = [...body.matchAll(/NEW\."([a-z_]+)" (?:=|IS NOT DISTINCT FROM) OLD\."\1"/g)].map((m) => m[1]);
    expect(early).toEqual(columns.slice(0, 6));
  });
});

/**
 * phase3 (design D7): a record's entry party, stored and frozen by TA025 and
 * compared by TA026, as the last migrations leave them — and TA024 retired.
 */
describe('the entry party triggers (TA025, TA026; phase3 design D7)', () => {
  const phase3 = read(dirs.find((d) => d.endsWith('_phase3_company_roles')) ?? 'missing');
  const ta025 = functionBody('activity_records_reporting_entity');
  const ta026 = functionBody('activity_records_single_entry');

  it('TA025 refuses a supplied party the access does not give, and refuses any change of it on update before anything else', () => {
    expect(ta025).toContain("entry_party_mismatch:");
    expect(ta025).toMatch(/IF NEW\."entry_party" IS NOT NULL AND NEW\."entry_party" IS DISTINCT FROM computed THEN/);
    const update = ta025.slice(ta025.indexOf("IF TG_OP = 'UPDATE' THEN"));
    // The frozen-party check comes first in the update branch, before the
    // early return that skips unchanged reporting columns.
    expect(update.indexOf('entry_party_fixed:')).toBeGreaterThan(-1);
    expect(update.indexOf('entry_party_fixed:')).toBeLessThan(update.indexOf('RETURN NEW;'));
  });

  it("TA025 reads the author's company row and grant row in the record's company, FOR SHARE, and names no reporting company on a new record", () => {
    expect(ta025.match(/FOR SHARE;/g)?.length).toBe(2);
    expect(ta025).toContain(`u."kind" = 'assigned'`);
    expect(ta025).toContain(`u."kind" = 'central_reporter'`);
    expect(ta025).toContain(`NEW."reported_by_subsidiary_id" := NULL;`);
    expect(ta025).not.toContain('central_reporter_needs_main_entity');
  });

  it("TA026 compares the parties stored on the records, never an author's current role", () => {
    expect(ta026).not.toMatch(/profiles/);
    expect(ta026).toContain(`r."entry_party" <> NEW."entry_party"`);
    expect(ta026).toMatch(/NEW\."entry_party" IS NULL THEN\s+RETURN NEW;/);
    // The early return of an unchanged identity includes the party.
    expect(ta026).toContain(`AND NEW."entry_party" IS NOT DISTINCT FROM OLD."entry_party" THEN`);
  });

  it('TA024 is dropped, and no later migration defines it again', () => {
    expect(phase3).toContain('DROP FUNCTION "public"."user_subsidiary_access_single_entry"();');
    const later = dirs.slice(dirs.findIndex((d) => d.endsWith('_phase3_company_roles')) + 1);
    for (const d of later) expect(read(d)).not.toContain('user_subsidiary_access_single_entry"()');
  });
});
