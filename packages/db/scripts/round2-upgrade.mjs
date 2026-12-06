#!/usr/bin/env node
// phase3-round2-foundation (tasks 1.2, 6.1): what the foundation migration
// must carry over, measured before it and compared after it.
//
//   node packages/db/scripts/round2-upgrade.mjs measure --out before.json
//   (apply the migration: pnpm db:deploy)
//   node packages/db/scripts/round2-upgrade.mjs compare --before before.json
//
// Reads DIRECT_URL (the owner). Read-only: `measure` and `compare` write
// nothing to the database. `measure` digests every legacy table over the
// columns it has at that moment, so `compare` recomputes each digest over the
// SAME columns — a column the migration adds never counts as a change. Run it
// on an isolated stack whose legacy state was built by
// `apps/api/test/upgrade/round2-legacy.fixture.ts` (or any copy of real data).
import { readFileSync, writeFileSync } from 'node:fs';
import { PrismaClient } from '../generated/client/index.js';

/** Every table whose rows the foundation must leave byte-identical. */
export const LEGACY_TABLES = [
  'organisations', 'profiles', 'user_subsidiary_access', 'invitations', 'consents', 'membership_notices', 'audit_log',
  'subsidiaries', 'locations', 'activity_records', 'activity_record_evidence', 'evidence', 'fuel_batches', 'fuel_rows',
  'bulk_rows', 'import_batches', 'period_locks', 'inventory_boundaries', 'inventory_boundary_subsidiaries',
  'inventory_boundary_sites', 'inventory_attribution_policies', 'inventory_applicability_cells', 'inventory_sources',
  'report_datasets', 'report_issuances',
];

const quote = (name) => `"${name.replaceAll('"', '""')}"`;

async function columnsOf(db, table) {
  const rows = await db.$queryRawUnsafe(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    table,
  );
  return rows.map((r) => r.column_name);
}

async function digest(db, table, columns) {
  const list = columns.map(quote).join(', ');
  const [row] = await db.$queryRawUnsafe(
    `SELECT count(*)::int AS rows, md5(coalesce(string_agg(r, E'\\n' ORDER BY r), '')) AS md5
       FROM (SELECT row(${list})::text AS r FROM public.${quote(table)}) t`,
  );
  return row;
}

/** The facts read back field by field, beside the digests. */
async function facts(db) {
  const q = (sql) => db.$queryRawUnsafe(sql);
  return {
    profiles: await q(`SELECT id, email, role::text, organisation_id, disabled_at IS NOT NULL AS disabled FROM profiles ORDER BY id`),
    grants: await q(`SELECT user_id, subsidiary_id, organisation_id, kind, role::text, categories FROM user_subsidiary_access ORDER BY 1, 2, 4`),
    pending: await q(`SELECT 'record' AS kind, id, status::text, submitted_at, submission_count FROM activity_records WHERE status IN ('submitted', 'under_review')
                      UNION ALL SELECT 'package', id, status, submitted_at, submission_count FROM fuel_batches WHERE status IN ('submitted', 'under_review') ORDER BY 1, 2`),
    calculations: await q(`SELECT id, md5(calculation::text) AS calculation FROM activity_records ORDER BY id`),
    datasets: await q(`SELECT id, boundary_id, fingerprint_hex, md5(content) AS content FROM report_datasets ORDER BY id`),
    issuances: await q(`SELECT id, dataset_id, dataset_fingerprint_hex, sha256, storage_path, issued_at FROM report_issuances ORDER BY id`),
    boundaries: await q(`SELECT id, organisation_id, reporting_year, version, decision, frozen_at IS NOT NULL AS frozen FROM inventory_boundaries ORDER BY 2, 3, 4`),
    invitations: await q(`SELECT profile_id, status::text, sent_at, accepted_at, revoked_at FROM invitations ORDER BY 1`),
    periodLocks: await q(`SELECT subsidiary_id, reporting_year, reporting_period, period_value FROM period_locks ORDER BY 1, 2, 3, 4`),
  };
}

export async function measure(db) {
  const tables = {};
  for (const table of LEGACY_TABLES) {
    const columns = await columnsOf(db, table);
    if (columns.length === 0) throw new Error(`no table ${table}`);
    tables[table] = { columns, ...(await digest(db, table, columns)) };
  }
  const [{ migration }] = await db.$queryRawUnsafe(
    `SELECT max(migration_name) AS migration FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  return { migration, tables, facts: await facts(db) };
}

const json = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x));

/** Each legacy table against its measured digest, over its measured columns. */
export async function compareLegacy(db, before) {
  const problems = [];
  for (const [table, was] of Object.entries(before.tables)) {
    const now = await digest(db, table, was.columns);
    if (now.rows !== was.rows || now.md5 !== was.md5) problems.push(`${table}: ${was.rows} rows ${was.md5} → ${now.rows} rows ${now.md5}`);
  }
  const nowFacts = JSON.parse(json(await facts(db)));
  for (const [name, rows] of Object.entries(before.facts)) {
    if (json(rows) !== json(nowFacts[name])) problems.push(`facts.${name} changed`);
  }
  return problems;
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const arg = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const url = process.env.DIRECT_URL;
  if (!url) throw new Error('DIRECT_URL (the owner) is required');
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    if (mode === 'measure') {
      const out = arg('out');
      const snapshot = JSON.parse(json(await measure(db)));
      if (out) writeFileSync(out, `${JSON.stringify(snapshot, null, 1)}\n`);
      const total = Object.values(snapshot.tables).reduce((n, t) => n + t.rows, 0);
      console.log(`measured ${Object.keys(snapshot.tables).length} tables, ${total} rows, at ${snapshot.migration}`);
    } else if (mode === 'compare' || mode === 'compare-retained') {
      const before = JSON.parse(readFileSync(arg('before'), 'utf8'));
      const problems = await compareLegacy(db, before);
      if (mode === 'compare') {
        const { foundationChecks } = await import('./round2-upgrade.checks.mjs');
        problems.push(...(await foundationChecks(db, before)));
      }
      for (const p of problems) console.log(`FAIL ${p}`);
      console.log(problems.length === 0 ? 'PASS: all requested upgrade checks passed' : `${problems.length} problem(s)`);
      process.exitCode = problems.length === 0 ? 0 : 1;
    } else {
      throw new Error('usage: round2-upgrade.mjs measure --out <file> | compare|compare-retained --before <file>');
    }
  } finally {
    await db.$disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
