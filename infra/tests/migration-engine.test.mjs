import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, checkHistory, execute, safeCode, stopReport } from '../scripts/migration-engine.mjs';

const names = ['001_first', '002_second'];
const current = { hasMigrationsTable: true, history: null, failedMigrationNames: [], editedMigrationNames: [] };
const behind = { ...current, history: { diagnostic: 'databaseIsBehind', unappliedMigrationNames: names } };
const bundle = { schema: 'public schema fixture', lockfile: 'provider = "postgresql"', migrations: names.map((name) => ({ name, sql: 'SELECT 1;' })) };

test('history rejects failure, edits, divergence, missing fields and non-suffixes', () => {
  for (const value of [null, {}, { ...current, hasMigrationsTable: false },
    { ...current, failedMigrationNames: ['x'] }, { ...current, editedMigrationNames: ['x'] },
    { ...current, history: {} }, { ...current, history: { diagnostic: 'historiesDiverge' } },
    { ...behind, history: { diagnostic: 'databaseIsBehind', unappliedMigrationNames: [names[0]] } },
    { ...current, errorInUnappliedMigration: {} }, { ...current, drift: {} }]) {
    assert.throws(() => checkHistory(value, names));
  }
  assert.deepEqual(checkHistory(current, names, true), []);
  assert.deepEqual(checkHistory(behind, names), names);
  assert.throws(() => checkHistory(behind, names, true));
});

test('probe cannot dispatch apply, status, arbitrary SQL or shadow database work', async () => {
  const calls = [];
  const result = await execute({ request: async (...args) => { calls.push(args); } }, bundle, 'probe');
  assert.equal(result.status, 'READ_ONLY_QUERY_SUCCEEDED');
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'dbExecute');
  assert.equal(calls[0][1].script, 'BEGIN READ ONLY; SELECT 1; ROLLBACK;');
  await assert.rejects(execute({}, bundle, 'reset'));
});

test('apply requires exact pending list, preserves SQL, and verifies final history', async () => {
  const calls = []; const results = [behind, { appliedMigrationNames: names }, current];
  const result = await execute({ request: async (...args) => { calls.push(args); return results.shift(); } }, bundle, 'migrate');
  assert.deepEqual(calls.map(([method]) => method), ['diagnoseMigrationHistory', 'applyMigrations', 'diagnoseMigrationHistory']);
  assert.equal(result.applied_count, 2);
  assert.equal(calls[0][1].optInToShadowDatabase, false);
  assert.equal(calls[1][1].migrationsList.migrationDirectories[0].migrationFile.content.value, 'SELECT 1;');
  for (const applied of [[], [names[0]], [...names, names[0]], ['unknown']]) {
    const responses = [behind, { appliedMigrationNames: applied }, current];
    await assert.rejects(execute({ request: async () => responses.shift() }, bundle, 'migrate'));
  }
});

test('a pending migration outside the approved list stops before anything is applied', async () => {
  for (const approved of [[], [names[0]], ['other']]) {
    const calls = [];
    const error = await execute({ request: async (method) => { calls.push(method); return behind; } }, bundle, 'migrate', approved)
      .then(() => assert.fail('applied'), (caught) => caught);
    assert.deepEqual(calls, ['diagnoseMigrationHistory']);
    const unapproved = names.filter((name) => !approved.includes(name));
    assert.deepEqual(stopReport(error), { status: 'STOPPED', prisma_code: null, retry: false, unapproved });
  }
  // The approved list may name more than the database lacks.
  const responses = [behind, { appliedMigrationNames: names }, current];
  assert.equal((await execute({ request: async () => responses.shift() }, bundle, 'migrate', ['000_older', ...names])).applied_count, 2);
  assert.equal((await execute({ request: async (method) => method === 'applyMigrations' ? { appliedMigrationNames: [] } : current }, bundle, 'migrate', [])).applied_count, 0);
  for (const invalid of ['x', null, {}]) {
    const calls = [];
    await assert.rejects(execute({ request: async (method) => { calls.push(method); return behind; } }, bundle, 'migrate', invalid));
    assert.deepEqual(calls, []);
  }
});

test('failed history prevents apply; failed apply is never retried', async () => {
  const calls = [];
  await assert.rejects(execute({ request: async (method) => { calls.push(method); return { ...current, failedMigrationNames: ['x'] }; } }, bundle, 'migrate'));
  assert.deepEqual(calls, ['diagnoseMigrationHistory']);
  let count = 0;
  await assert.rejects(execute({ request: async () => { if (++count === 1) return behind; throw new Error('fixture'); } }, bundle, 'migrate'));
  assert.equal(count, 2);
});

test('engine child argv is secret-free; stderr and print callbacks never escape', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migration-engine-test-'));
  const binary = join(dir, 'fake-engine');
  writeFileSync(binary, `#!${process.execPath}\nimport('node:readline').then(({createInterface}) => {
    const lines=createInterface({input:process.stdin});
    lines.on('line', line => { const r=JSON.parse(line); if(!r.method)return;
      console.error('SECRET_FIXTURE');
      console.log(JSON.stringify({jsonrpc:'2.0',id:900,method:'print',params:{content:'SECRET_FIXTURE'}}));
      console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{ok:true}}));
    });
  });\n`, { mode: 0o755 });
  const engine = new Engine(binary, '/public/schema.prisma', 'SECRET_FIXTURE');
  try {
    assert.deepEqual(engine.child.spawnargs, [binary, '--datamodels', '/public/schema.prisma']);
    assert.deepEqual(await engine.request('probe', {}), { ok: true });
  } finally { await engine.stop(); rmSync(dir, { recursive: true }); }
});

test('structured error classifier accepts only finite Prisma code format', () => {
  assert.equal(safeCode({ data: { error_code: 'P1011' } }), 'P1011');
  for (const error_code of ['P1011 postgresql://secret', 'secret', null, 1011]) assert.equal(safeCode({ data: { error_code } }), null);
});

test('privilege checker pins identity and uses read-only transaction, preserving findings', async () => {
  const { checkRoles } = await import('../scripts/migration-role-check.mjs');
  const calls = [];
  let identity = 'postgres';
  const client = { $transaction: async (fn, options) => {
    assert.equal(options.timeout, 600_000);
    return fn({ $executeRawUnsafe: async (sql) => calls.push(sql),
      $queryRawUnsafe: async (sql) => { calls.push(sql); return [{ current_user: identity, session_user: identity }]; } });
  } };
  const good = { problems: [], exposures: [], platformDefaults: ['finding'], library: { notices: [], skipped: [] } };
  const result = await checkRoles(client, async () => good, 'owner-check');
  assert.equal(calls[0], 'SET TRANSACTION READ ONLY');
  assert.equal(result.identity, 'postgres');
  assert.equal(result.platform_default_findings, 1);
  assert.equal(result.findings_require_owner_review, true);
  identity = 'tonyai_runtime';
  await assert.rejects(checkRoles(client, async () => good, 'owner-check'));
  assert.equal((await checkRoles(client, async () => ({ ...good, library: { notices: [], skipped: ['owner reconciliation required'] } }), 'runtime-check')).library_skipped, 1);
  identity = 'postgres';
  for (const report of [{ ...good, problems: ['bad'] }, { ...good, exposures: ['public'] },
    { ...good, library: { notices: ['factor fixture'], skipped: [] } },
    { ...good, library: { notices: [], skipped: ['owner incomplete'] } }]) {
    await assert.rejects(checkRoles(client, async () => report, 'owner-check'));
  }
});

test('a stop reports only a well-formed Prisma code', () => {
  assert.deepEqual(stopReport(Object.assign(new Error('postgresql://secret'), { prismaCode: 'P2028' })), { status: 'STOPPED', prisma_code: 'P2028', retry: false });
  for (const prismaCode of [undefined, null, 'P2028 postgresql://secret', 'P4000', 2028]) {
    assert.deepEqual(stopReport(Object.assign(new Error('secret'), { prismaCode })), { status: 'STOPPED', prisma_code: null, retry: false });
  }
});

test('privilege checker reports a Prisma code for a timeout and nothing else from the error', async () => {
  const { checkRoles } = await import('../scripts/migration-role-check.mjs');
  const failing = (error) => ({ $transaction: async () => { throw error; } });
  const timeout = Object.assign(new Error('Transaction already closed: postgresql://secret'), { code: 'P2028' });
  await assert.rejects(checkRoles(failing(timeout), async () => ({}), 'owner-check'), (error) => error.prismaCode === 'P2028');
  for (const code of ['P2028 postgresql://secret', 'secret', undefined, 2028]) {
    const other = Object.assign(new Error('refused'), { code });
    await assert.rejects(checkRoles(failing(other), async () => ({}), 'owner-check'), (error) => error.prismaCode === undefined);
  }
});

test('QA storage preflight requires every candidate bucket to be private and reconciled', async () => {
  const { checkPrivateBuckets } = await import('../scripts/migration-role-check.mjs');
  const { BUCKETS: contract } = await import('../scripts/hosted-storage-probe.mjs');
  const row = (id, changes = {}) => ({ id, public: false, file_size_limit: BigInt(contract[id].limit),
    allowed_mime_types: [...contract[id].mimes].reverse(), ...changes });
  const clientOf = (rows) => ({ $queryRaw: async ([sql]) => {
    assert.equal(sql, 'SELECT id, public, file_size_limit, allowed_mime_types FROM storage.buckets');
    return rows;
  } });
  const all = Object.keys(contract);
  const ok = { status: 'PRIVATE_BUCKETS_VERIFIED' };
  assert.deepEqual(await checkPrivateBuckets(clientOf([row('evidence')]), ['evidence'], contract), ok);
  assert.deepEqual(await checkPrivateBuckets(clientOf(all.map((id) => row(id))), all, contract), ok);
  await assert.rejects(checkPrivateBuckets(clientOf([row('evidence')]), ['evidence', 'company-logos'], contract));
  await assert.rejects(checkPrivateBuckets(clientOf([row('evidence')]), [], contract));
  await assert.rejects(checkPrivateBuckets(clientOf([row('evidence')]), ['evidence'], undefined));
  // A bucket the API needs but the hosted contract does not describe stops the deploy.
  await assert.rejects(checkPrivateBuckets(clientOf([{ id: 'other', public: false }]), ['other'], contract));
  // Phase 3 (D9): QA's pre-phase-3 import-sources bucket (2 MiB, csv/xlsx) is not reconciled.
  const stale = row('import-sources', { file_size_limit: 2097152n,
    allowed_mime_types: ['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] });
  await assert.rejects(checkPrivateBuckets(clientOf([stale]), ['import-sources'], contract));
  for (const changes of [{ public: true }, { public: null }, { file_size_limit: null }, { file_size_limit: 1n },
    { allowed_mime_types: null }, { allowed_mime_types: ['text/csv'] }]) {
    await assert.rejects(checkPrivateBuckets(clientOf([row('import-sources', changes)]), ['import-sources'], contract));
  }
});
