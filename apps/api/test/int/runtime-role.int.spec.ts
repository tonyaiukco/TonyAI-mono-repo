import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { CATALOGUE_READERS } from '../../src/storage/storage-intents.service';
import {
  FACTOR_LOADER_ROLE,
  INTEGRITY_CHECKS,
  INTEGRITY_TRIGGERS,
  RUNTIME_CATALOGUE_READERS,
  RUNTIME_ROLE,
  checkAll,
  checkFactorLoaderRole,
  checkIntegrityTriggers,
  checkLibraryWriters,
  checkRuntimeRole,
  checkFunctionExecutors,
  checkFunctionSearchPaths,
  checkReachableDefiners,
  checkTableLevelGrants,
  checkTenantInvariants,
  factorLibraryReport,
  factorLoaderExposures,
  platformDefaultPrivileges,
  runtimeRoleExposures,
} from '../../../../packages/db/scripts/runtime-role.mjs';
import { connect, connectLoader, connectOwner, createTenant, withRollback, type Tenant } from './db';

/**
 * LP1-03 (F06): the least-privileged runtime role. Every other spec in this
 * suite runs its services on it (`connect()`), which proves the grants are
 * enough; this one proves they are no more than intended — first against the
 * catalogue, then by trying each forbidden operation for real. Every attempt
 * runs in a transaction that is rolled back, so a privilege that wrongly
 * exists fails the test without changing anything.
 */

let runtime: PrismaService;
let owner: PrismaService;

beforeAll(() => {
  runtime = connect();
  owner = connectOwner();
});

afterAll(async () => {
  await Promise.all([runtime.$disconnect(), owner.$disconnect()]);
});

/** Runs `sql` as the runtime role, rolled back; resolves to the error it raised, or null. */
async function attempt(sql: string): Promise<string | null> {
  try {
    await withRollback(runtime, (tx) => tx.$executeRawUnsafe(sql));
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const DENIED = /42501|permission denied|must be owner|must have admin option/i;

describe('the runtime role', () => {
  it('is what the services connect as — not the owner', async () => {
    const [{ user }] = await runtime.$queryRaw<{ user: string }[]>`SELECT current_user AS "user"`;
    expect(user).toBe(RUNTIME_ROLE);
  });

  it('holds exactly the intended privileges (catalogue check, the same one `runtime-role.mjs check` runs)', async () => {
    const problems = await checkRuntimeRole((sql) => runtime.$queryRawUnsafe(sql));
    expect(problems).toEqual([]);
  });

  it('no grant in the data crosses an organisation (what a restore could bring back past the keys)', async () => {
    expect(await checkTenantInvariants((sql) => runtime.$queryRawUnsafe(sql))).toEqual([]);
  });

  it("reaches nothing outside its grants except what PUBLIC holds — and the check notices a grant of ours there", async () => {
    // Whatever the platform grants to PUBLIC (pg_net's queue) is reported,
    // not failed: the owner cannot revoke it.
    const exposures = await runtimeRoleExposures((sql) => runtime.$queryRawUnsafe(sql));
    for (const e of exposures) expect(e).toMatch(/\(via PUBLIC\)$/);
    // A grant made by us outside public is a problem, not an exposure.
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('GRANT USAGE ON SCHEMA storage TO tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT SELECT ON storage.buckets TO tonyai_runtime');
      return checkRuntimeRole((sql) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        'tonyai_runtime was granted USAGE on schema storage',
        'tonyai_runtime was granted SELECT on storage.buckets',
      ]),
    );
  });

  it("rejects Storage grants and detects an unsafe definer made reachable by schema USAGE", async () => {
    const { role, definers, all } = await withRollback(owner, async (tx) => {
      // Newer Storage releases removed the old prefix helpers. The application
      // owner cannot CREATE in storage, so model schema-USAGE reachability in
      // its own rolled-back schema without changing platform ownership/grants.
      await tx.$executeRawUnsafe('CREATE SCHEMA zz_runtime_definer_fixture');
      await tx.$executeRawUnsafe(
        'CREATE FUNCTION zz_runtime_definer_fixture.unpinned() RETURNS integer LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$',
      );
      await tx.$executeRawUnsafe('REVOKE ALL ON FUNCTION zz_runtime_definer_fixture.unpinned() FROM PUBLIC');
      await tx.$executeRawUnsafe('GRANT EXECUTE ON FUNCTION zz_runtime_definer_fixture.unpinned() TO tonyai_runtime');
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      expect(await checkReachableDefiners(query)).toEqual([]);
      await tx.$executeRawUnsafe('GRANT USAGE ON SCHEMA zz_runtime_definer_fixture TO tonyai_runtime');
      // What LP1-03 granted, before `20261020120000_runtime_storage_readers`.
      await tx.$executeRawUnsafe('GRANT USAGE ON SCHEMA storage TO tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT SELECT ON storage.objects TO tonyai_runtime');
      return {
        role: await checkRuntimeRole(query),
        definers: await checkReachableDefiners(query),
        all: (await checkAll(query)).problems,
      };
    });
    const granted = ['tonyai_runtime was granted USAGE on schema storage', 'tonyai_runtime was granted SELECT on storage.objects'];
    expect(role).toEqual(expect.arrayContaining(granted));
    const synthetic = "tonyai_runtime can run SECURITY DEFINER zz_runtime_definer_fixture.unpinned(), by calling it, and it does not pin its search_path with pg_temp last (config []) — a temporary type of the caller's would run as its owner";
    expect(definers).toContain(synthetic);
    // The unchanged local stack may still expose its legacy Storage helpers.
    expect(definers.every((d) => d === synthetic || d.startsWith('tonyai_runtime can run SECURITY DEFINER storage.'))).toBe(true);
    expect(all).toEqual(expect.arrayContaining([...granted, ...definers]));
  });

  it('follows each way a definer runs — DDL an event trigger watches, a write a trigger answers — not only a call', async () => {
    const tail = "and it does not pin its search_path with pg_temp last (config []) — a temporary type of the caller's would run as its owner";
    // pg_graphql's event triggers run its schema-version bump as supabase_admin
    // after every DDL statement, a login's temporary objects included: only its
    // reviewed body lets it pass.
    // The candidate bundles pg_graphql but disables it by default. Install it
    // only in this rolled-back transaction; never change runtime startup.
    const events = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS pg_graphql');
      const [extension] = await tx.$queryRaw<{ body: string }[]>`
        SELECT md5(p.prosrc) AS body
        FROM pg_extension e, pg_proc p
        WHERE e.extname = 'pg_graphql'
          AND p.oid = 'graphql.increment_schema_version()'::regprocedure`;
      // Bind the reviewed body, as the production check does; the Claude-owned
      // local stack need not share the candidate's extension version string.
      expect(extension).toEqual({ body: 'cf541948e5ba6c830440b810d5601e44' });
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      expect(await checkReachableDefiners(query)).toEqual([]);
      return checkReachableDefiners(query, {});
    });
    expect(events).toEqual(
      [FACTOR_LOADER_ROLE, RUNTIME_ROLE].flatMap((role) =>
        ['graphql_watch_ddl', 'graphql_watch_drop'].map(
          (trigger) =>
            `${role} can run SECURITY DEFINER graphql.increment_schema_version(), by running DDL (event trigger ${trigger}), ${tail}`,
        ),
      ),
    );
    // An unpinned definer trigger on tables the runtime role writes — whole
    // (storage_intents) or column by column (profiles); it may not call it.
    const written = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe(
        `CREATE FUNCTION public.zz_unpinned_trigger() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN NEW; END $$`,
      );
      for (const table of ['storage_intents', 'profiles']) {
        await tx.$executeRawUnsafe(
          `CREATE TRIGGER zz_unpinned BEFORE UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.zz_unpinned_trigger()`,
        );
      }
      return checkReachableDefiners((sql) => tx.$queryRawUnsafe(sql));
    });
    expect(written).toEqual(
      ['profiles', 'storage_intents'].map(
        (table) => `${RUNTIME_ROLE} can run SECURITY DEFINER public.zz_unpinned_trigger(), by writing public.${table}, ${tail}`,
      ),
    );
  });

  it("reads Storage's catalogue through its two readers alone — and the check notices one missing, made an invoker, or not its to run", async () => {
    // The sweeper's visibility check and `check` name the same two.
    expect([...CATALOGUE_READERS]).toEqual([...RUNTIME_CATALOGUE_READERS]);
    // The readers answer the runtime role, which may not read storage.objects itself.
    const [{ has, keys }] = await runtime.$queryRaw<{ has: boolean; keys: number }[]>`
      SELECT storage_catalogue_has('evidence', 'no/such/object') AS has,
             (SELECT count(*)::int FROM storage_catalogue_page('evidence', '', '', 'infinity', 1)) AS keys`;
    expect(has).toBe(false);
    expect(keys).toBeLessThanOrEqual(1);
    const changed = async (sql: string) =>
      withRollback(owner, async (tx) => {
        await tx.$executeRawUnsafe(sql);
        return checkRuntimeRole((q) => tx.$queryRawUnsafe(q));
      });
    expect(await changed('DROP FUNCTION storage_catalogue_has(text, text)')).toContain(
      'public.storage_catalogue_has(text, text) is missing — tonyai_runtime requires it',
    );
    expect(await changed('ALTER FUNCTION storage_catalogue_has(text, text) SECURITY INVOKER')).toContain(
      'public.storage_catalogue_has(text, text) is not SECURITY DEFINER',
    );
    expect(
      await changed('REVOKE EXECUTE ON FUNCTION storage_catalogue_page(text, text, text, timestamptz, integer) FROM tonyai_runtime'),
    ).toContain('tonyai_runtime lacks EXECUTE on public.storage_catalogue_page(text, text, text, timestamp with time zone, integer)');
    // The runtime login may call only its explicitly registered definers.
    expect(
      await changed('GRANT EXECUTE ON FUNCTION public.report_datasets_guard() TO tonyai_runtime'),
    ).toContain('tonyai_runtime was granted EXECUTE on SECURITY DEFINER public.report_datasets_guard()');
  });

  it('a grant of ours cannot hide behind PUBLIC, a per-database setting, CREATE elsewhere or a Storage column (`security-rls` round 2)', async () => {
    const { problems, exposures } = await withRollback(owner, async (tx) => {
      // A schema and table PUBLIC can use and read — and then OUR extra grants on them.
      await tx.$executeRawUnsafe('CREATE SCHEMA lp103_probe');
      await tx.$executeRawUnsafe('GRANT USAGE ON SCHEMA lp103_probe TO PUBLIC');
      await tx.$executeRawUnsafe('CREATE TABLE lp103_probe.t (id int)');
      await tx.$executeRawUnsafe('GRANT SELECT ON lp103_probe.t TO PUBLIC');
      await tx.$executeRawUnsafe('GRANT INSERT ON lp103_probe.t TO tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA lp103_probe TO tonyai_runtime');
      await tx.$executeRawUnsafe(
        `DO $$ BEGIN EXECUTE format('ALTER ROLE tonyai_runtime IN DATABASE %I SET search_path = public', current_database()); END $$`,
      );
      await tx.$executeRawUnsafe('GRANT USAGE ON SCHEMA storage TO tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT UPDATE (name) ON storage.objects TO tonyai_runtime');
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      return { problems: await checkRuntimeRole(query), exposures: await runtimeRoleExposures(query) };
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        'tonyai_runtime was granted INSERT on lp103_probe.t',
        'tonyai_runtime was granted CREATE on schema lp103_probe',
        'tonyai_runtime carries role settings for a database: search_path=public',
        'tonyai_runtime was granted UPDATE (column-level) on storage.objects',
      ]),
    );
    // What PUBLIC itself holds stays a warning.
    expect(exposures).toEqual(expect.arrayContaining(['SELECT on lp103_probe.t (via PUBLIC)']));
  });

  it('notices column-level grants, which has_table_privilege does not see (`qa-auditor`)', async () => {
    const problems = await withRollback(owner, async (tx) => {
      // LP4-01's profile INSERT is per column: one column beyond its list is
      // reported, and so is a listed one taken away.
      await tx.$executeRawUnsafe('GRANT INSERT (disabled_at) ON profiles TO tonyai_runtime');
      await tx.$executeRawUnsafe('REVOKE INSERT (organisation_id) ON profiles FROM tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT INSERT (organisation_id) ON audit_log TO tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT SELECT (migration_name) ON _prisma_migrations TO tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT UPDATE (organisation_id) ON subsidiaries TO tonyai_runtime');
      await tx.$executeRawUnsafe('GRANT UPDATE (profile_id) ON invitations TO tonyai_runtime');
      return checkRuntimeRole((sql) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        'tonyai_runtime can INSERT public.profiles.disabled_at',
        'tonyai_runtime cannot INSERT public.profiles.organisation_id',
        'tonyai_runtime has column-level SELECT on public._prisma_migrations',
        'tonyai_runtime can UPDATE public.subsidiaries.organisation_id',
        'tonyai_runtime can UPDATE public.invitations.profile_id',
      ]),
    );
    // A table already granted INSERT whole is not re-checked per column.
    expect(problems.filter((p) => p.includes('audit_log'))).toEqual([]);
  });

  it('cannot move a subsidiary to another organisation — every other column of it, it can edit', async () => {
    expect(await attempt('UPDATE subsidiaries SET organisation_id = organisation_id WHERE false')).toMatch(DENIED);
    expect(await attempt('UPDATE subsidiaries SET id = id WHERE false')).toMatch(DENIED);
    expect(await attempt(`UPDATE subsidiaries SET legal_name = legal_name, updated_at = now() WHERE false`)).toBeNull();
  });

  it('sees every row (BYPASSRLS) — the API and the Storage sweeper act for every tenant', async () => {
    const tenant = await createTenant();
    try {
      expect(await runtime.subsidiary.count({ where: { id: tenant.subsidiaryId } })).toBe(1);
      expect(await runtime.userSubsidiaryAccess.count({ where: { userId: tenant.users.standardUser.id } })).toBe(1);
    } finally {
      await tenant.cleanup();
    }
  });

  it('may append to the audit trail and read it', async () => {
    const [{ id }] = await owner.$queryRaw<{ id: string }[]>`SELECT id::text FROM profiles LIMIT 1`;
    const inserted = await withRollback(runtime, (tx) =>
      tx.auditLog.create({ data: { userId: id, action: 'create', entity: 'subsidiary' } }),
    );
    expect(inserted.id).toBeTruthy();
  });
});

describe('the factor model is in force on this database (LP3-03)', () => {
  it('holds every integrity trigger, ENABLE ALWAYS, on its events, with its migration\'s function body; every key CHECK', async () => {
    const [{ version }] = await runtime.$queryRaw<{ version: string }[]>`SELECT current_setting('server_version') AS version`;
    expect(version).toMatch(/^17\./);
    expect(await checkIntegrityTriggers((sql: string) => runtime.$queryRawUnsafe(sql))).toEqual([]);
    process.stdout.write(`Integrity catalog pins checked on PostgreSQL ${version}\n`);
  });

  it('leaves the table-level verbs (TRIGGER, TRUNCATE, REFERENCES, MAINTAIN) to the owners alone, now and by default', async () => {
    expect(await checkTableLevelGrants((sql: string) => owner.$queryRawUnsafe(sql))).toEqual([]);
  });

  it("lets no role but the owner EXECUTE (so attach, or call through /rpc) a function in public, now or by default — but the runtime role its catalogue readers", async () => {
    expect(await checkFunctionExecutors((sql: string) => owner.$queryRawUnsafe(sql))).toEqual([]);
  });

  it('pins every CHECK on a guarded table — a new or renamed one cannot go unwatched', async () => {
    const guarded = [...new Set(INTEGRITY_TRIGGERS.map((t) => t.table))];
    const rows = await owner.$queryRawUnsafe<{ key: string }[]>(
      `SELECT c.conrelid::regclass::text || '.' || c.conname AS key
         FROM pg_constraint c
        WHERE c.contype = 'c' AND c.conrelid::regclass::text IN (${guarded.map((t) => `'${t}'`).join(', ')})`,
    );
    const pinned = new Set(INTEGRITY_CHECKS.map(([table, name]) => `${table}.${name}`));
    expect(rows.map((r) => r.key).filter((k) => !pinned.has(k))).toEqual([]);
    expect(rows.length).toBe(INTEGRITY_CHECKS.length);
  });

  it('reports the seed\'s placeholder releases as notices, and no unspecified row under an authoritative release', async () => {
    const report = await factorLibraryReport((sql: string) => owner.$queryRawUnsafe(sql));
    expect(report.problems).toEqual([]);
    expect(report.skipped).toEqual([]);
    expect(report.notices.some((n: string) => n.startsWith('placeholder release TonyAI prototype 2026.1'))).toBe(true);
  });

  it('cannot reconcile the library\'s record as the runtime role, which may not read it — and says so', async () => {
    const report = await factorLibraryReport((sql: string) => runtime.$queryRawUnsafe(sql));
    expect(report.problems).toEqual([]);
    expect(report.skipped).toEqual([
      "the library's record was not reconciled: tonyai_runtime cannot read factor_release_events — run this check through the owner (DIRECT_URL)",
    ]);
  });
});

/**
 * Open questions, LP3-03 PR B (14): a function a migration adds to `public`
 * is born executable by its owner alone, and the check fails when one is not.
 * Locally `pnpm db:reset` has dropped Supabase's per-schema defaults, so the
 * negative cases set the defaults they need themselves; CI keeps Supabase's.
 */
describe('the factor loader role (LP4-02)', () => {
  let loader: PrismaService;
  beforeAll(() => {
    loader = connectLoader();
  });
  afterAll(async () => {
    await loader.$disconnect();
  });

  it('is a login of its own — what the loader CLI connects as, never the owner or the runtime role', async () => {
    const [who] = await loader.$queryRaw<{ session: string; current: string }[]>`SELECT session_user AS "session", current_user AS "current"`;
    expect(who).toEqual({ session: FACTOR_LOADER_ROLE, current: FACTOR_LOADER_ROLE });
  });

  it('holds exactly the intended privileges, and is the library\'s one writer besides the owner (the checks `check` runs)', async () => {
    for (const client of [loader, runtime, owner]) {
      const query = (sql: string) => client.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      expect(await checkFactorLoaderRole(query)).toEqual([]);
      expect(await checkLibraryWriters(query)).toEqual([]);
    }
    for (const e of await factorLoaderExposures((sql) => loader.$queryRawUnsafe(sql))) expect(e).toMatch(/\(via PUBLIC\)$/);
  });

  it('notices the loader given more — a delete, another column, another table, a membership, BYPASSRLS, a setting', async () => {
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe(`GRANT DELETE ON emission_factors TO ${FACTOR_LOADER_ROLE}`);
      await tx.$executeRawUnsafe(`GRANT UPDATE (title) ON factor_releases TO ${FACTOR_LOADER_ROLE}`);
      await tx.$executeRawUnsafe(`REVOKE UPDATE (sealed_at) ON factor_releases FROM ${FACTOR_LOADER_ROLE}`);
      await tx.$executeRawUnsafe(`GRANT SELECT ON profiles TO ${FACTOR_LOADER_ROLE}`);
      await tx.$executeRawUnsafe(`GRANT ${RUNTIME_ROLE} TO ${FACTOR_LOADER_ROLE}`);
      await tx.$executeRawUnsafe(`ALTER ROLE ${FACTOR_LOADER_ROLE} BYPASSRLS`);
      await tx.$executeRawUnsafe(
        `DO $$ BEGIN EXECUTE format('ALTER ROLE ${FACTOR_LOADER_ROLE} IN DATABASE %I SET search_path = public', current_database()); END $$`,
      );
      return checkFactorLoaderRole((sql) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        `${FACTOR_LOADER_ROLE} has DELETE on public.emission_factors`,
        `${FACTOR_LOADER_ROLE} can UPDATE public.factor_releases.title`,
        `${FACTOR_LOADER_ROLE} cannot UPDATE public.factor_releases.sealed_at`,
        `${FACTOR_LOADER_ROLE} has SELECT on public.profiles`,
        `${FACTOR_LOADER_ROLE} is a member of ${RUNTIME_ROLE}`,
        `${FACTOR_LOADER_ROLE} has BYPASSRLS — its policies would no longer bound it`,
        `${FACTOR_LOADER_ROLE} carries role settings for a database: search_path=public`,
      ]),
    );
  });

  it('holds every function in public to pg_catalog, pg_temp — an invoker helper and an unregistered one too, through check (LP3-04 PR C)', async () => {
    const { before, after, all } = await withRollback(owner, async (tx) => {
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      const clean = await checkFunctionSearchPaths(query);
      // Codex's P1: the factor event recorders' invoker helper, run as their owner.
      await tx.$executeRawUnsafe(`ALTER FUNCTION public.factor_release_events_actor_role() SET search_path = ''`);
      await tx.$executeRawUnsafe(`CREATE FUNCTION public.zz_unpinned_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'`);
      return { before: clean, after: await checkFunctionSearchPaths(query), all: (await checkAll(query)).problems };
    });
    const unpinned = [
      `function public.factor_release_events_actor_role() is not pinned to search_path=pg_catalog, pg_temp (config ["search_path=\\"\\""])`,
      'function public.zz_unpinned_probe() is not pinned to search_path=pg_catalog, pg_temp (config [])',
    ];
    expect(before).toEqual([]);
    expect(after).toEqual(unpinned);
    expect(all).toEqual(expect.arrayContaining(unpinned));
  });

  it('names every other writer of the library, at table or column level — and a client that can act as the loader', async () => {
    const { writers, executors, loaderCheck, all } = await withRollback(owner, async (tx) => {
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      await tx.$executeRawUnsafe('GRANT INSERT ON emission_factors TO service_role');
      await tx.$executeRawUnsafe('GRANT UPDATE (status) ON factor_releases TO authenticated');
      await tx.$executeRawUnsafe(`GRANT DELETE ON unit_conversions TO ${RUNTIME_ROLE}`);
      await tx.$executeRawUnsafe(`GRANT ${FACTOR_LOADER_ROLE} TO anon`);
      return {
        writers: await checkLibraryWriters(query),
        executors: await checkFunctionExecutors(query),
        loaderCheck: await checkFactorLoaderRole(query),
        all: (await checkAll(query)).problems,
      };
    });
    const alone = 'the factor library is written by its loader and the owner alone';
    expect(writers).toEqual([
      `service_role may INSERT public.emission_factors — ${alone}`,
      `authenticated may UPDATE public.factor_releases (column-level) — ${alone}`,
      `${RUNTIME_ROLE} may DELETE public.unit_conversions — ${alone}`,
    ]);
    expect(executors).toContain(
      `anon can act as ${FACTOR_LOADER_ROLE} (a member — inherited, by SET ROLE or by ADMIN), the factor library's loader — it loads, seals and withdraws releases; no client may be`,
    );
    expect(loaderCheck).toContain(`anon may act as ${FACTOR_LOADER_ROLE} (INHERIT or SET)`);
    // And `check` runs them all.
    expect(all).toEqual(expect.arrayContaining([...writers, ...executors.filter((e) => e.includes(FACTOR_LOADER_ROLE)), ...loaderCheck]));
  });

  it('holds a table that references a release to the library\'s writers — one added later is born writable by the service role', async () => {
    const writers = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('CREATE TABLE public.int_factor_notes (id uuid PRIMARY KEY, release_id uuid NOT NULL REFERENCES factor_releases (id))');
      await tx.$executeRawUnsafe('GRANT INSERT ON public.int_factor_notes TO service_role');
      return checkLibraryWriters((sql) => tx.$queryRawUnsafe(sql));
    });
    expect(writers).toContain('service_role may INSERT public.int_factor_notes — the factor library is written by its loader and the owner alone');
  });

  it('names PUBLIC as a writer of the library, table or column level', async () => {
    const writers = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('GRANT DELETE ON emission_factors TO PUBLIC');
      await tx.$executeRawUnsafe('GRANT UPDATE (title) ON factor_releases TO PUBLIC');
      return checkLibraryWriters((sql) => tx.$queryRawUnsafe(sql));
    });
    const alone = 'the factor library is written by its loader and the owner alone';
    expect(writers).toEqual([
      `PUBLIC may DELETE public.emission_factors — ${alone}`,
      `PUBLIC may UPDATE public.factor_releases (column-level) — ${alone}`,
    ]);
  });

  it('reports a release left unsealed (a restore), and a seal check no longer deferred to the commit', async () => {
    const library = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.$executeRawUnsafe(
        `INSERT INTO factor_releases (id, publisher, title, edition, ordinal, status) VALUES (gen_random_uuid(), 'TonyAI test fixture', 'x', 'int-unsealed', 999999, 'fixture')`,
      );
      return (await factorLibraryReport((sql) => tx.$queryRawUnsafe(sql))).problems;
    });
    // Apart: a table with a pending deferred event cannot have its triggers altered.
    const triggers = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('DROP TRIGGER factor_releases_sealed_at_commit ON factor_releases');
      await tx.$executeRawUnsafe(
        `CREATE CONSTRAINT TRIGGER factor_releases_sealed_at_commit AFTER INSERT ON factor_releases DEFERRABLE INITIALLY IMMEDIATE
         FOR EACH ROW EXECUTE FUNCTION public.factor_releases_sealed_at_commit()`,
      );
      await tx.$executeRawUnsafe('ALTER TABLE factor_releases ENABLE ALWAYS TRIGGER factor_releases_sealed_at_commit');
      return checkIntegrityTriggers((sql) => tx.$queryRawUnsafe(sql));
    });
    expect(library).toContain('1 factor release(s) not sealed — a release is sealed in the transaction that loads it, and pricing ignores an unsealed one');
    expect(triggers).toEqual([
      'trigger factor_releases_sealed_at_commit on factor_releases is not DEFERRABLE INITIALLY DEFERRED — it must run at the commit, once the load is in',
    ]);
  });
});

describe('no function in public is born executable by a client (OQ 14)', () => {
  const probe = `CREATE FUNCTION public.oq14_probe() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
    AS $$ BEGIN RETURN NULL; END $$`;
  const executors = `SELECT r.role, pg_catalog.has_function_privilege(r.role, 'public.oq14_probe()', 'EXECUTE') AS "may"
    FROM unnest(ARRAY['public', 'anon', 'authenticated', 'service_role', '${RUNTIME_ROLE}']) AS r(role) ORDER BY 1`;
  let creator: string;
  const actsAs = (client: string, role: string) =>
    `${client} can act as ${role} (a member — inherited, by SET ROLE or by ADMIN), an owner in public or of the database — it may alter, disable or drop what that role owns; no client may be`;
  const ownsSomething = (client: string) =>
    `${client} owns the database, the schema public or something in it — it may alter, disable or drop it; no client may own one`;
  const ownedBy = (fn: string, role: string) =>
    `public.${fn} is owned by ${role} — who may run, attach, alter and drop it; only the owner of the schema's tables may own one`;
  const mayCreate = (client: string, via?: string) =>
    `${client} may create in public${via ? ` as ${via}` : ''} — a function it creates there is its own to run, attach and grant; no client may`;

  beforeAll(async () => {
    [{ creator }] = await owner.$queryRaw<{ creator: string }[]>`SELECT current_user AS "creator"`;
  });

  it('a SECURITY DEFINER trigger function created now: EXECUTE for its owner alone, and the check stays clean', async () => {
    const { may, problems } = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe(probe);
      return {
        may: await tx.$queryRawUnsafe<{ role: string; may: boolean }[]>(executors),
        problems: await checkFunctionExecutors((sql: string) => tx.$queryRawUnsafe(sql)),
      };
    });
    expect(may.filter((r) => r.may)).toEqual([]);
    expect(problems).toEqual([]);
  });

  it('fails when the default grants EXECUTE again — naming the default and the function born with it, whoever runs the check', async () => {
    const { problems, asAnotherRole } = await withRollback(owner, async (tx) => {
      // PUBLIC: back to PostgreSQL's built-in default (the global row goes);
      // anon: what Supabase's per-schema default gives.
      await tx.$executeRawUnsafe('ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC');
      await tx.$executeRawUnsafe('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon');
      await tx.$executeRawUnsafe(probe);
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      const asOwner = await checkFunctionExecutors(query);
      // `check` and `rls:probe` run as the runtime role where DATABASE_URL is
      // it: the owner's defaults stay the owner's, not the caller's.
      await tx.$executeRawUnsafe('SET LOCAL ROLE service_role');
      return { problems: asOwner, asAnotherRole: await checkFunctionExecutors(query) };
    });
    expect(asAnotherRole).toEqual(problems);
    expect(problems).toEqual(
      expect.arrayContaining([
        `PUBLIC may EXECUTE every new public function ${creator} creates — only its owner may`,
        `anon may EXECUTE every new public function ${creator} creates — only its owner may`,
        'PUBLIC may EXECUTE public.oq14_probe() — attach it to a table of its own; only its owner may',
        'anon may EXECUTE public.oq14_probe() — attach it to a table of its own; only its owner may',
      ]),
    );
  });

  it('names a function called through /rpc, with its arguments — not only trigger functions', async () => {
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe(
        `CREATE FUNCTION public.oq14_rpc(p_id uuid, p_note text) RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = '' AS 'SELECT 1'`,
      );
      await tx.$executeRawUnsafe('GRANT EXECUTE ON FUNCTION public.oq14_rpc(uuid, text) TO anon');
      return checkFunctionExecutors((sql: string) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual(['anon may EXECUTE public.oq14_rpc(p_id uuid, p_note text) — call it, through /rpc too; only its owner may']);
  });

  it('names a function in public that another role owns — its owner may run, attach, alter and drop it', async () => {
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe(probe);
      // A new owner needs CREATE on the schema; taken back at once, so only ownership remains.
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO service_role');
      await tx.$executeRawUnsafe('ALTER FUNCTION public.oq14_probe() OWNER TO service_role');
      await tx.$executeRawUnsafe('REVOKE CREATE ON SCHEMA public FROM service_role');
      return checkFunctionExecutors((sql: string) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual([
      ownedBy('oq14_probe()', 'service_role'),
      // PostgREST's login may SET ROLE service_role, so it reaches the function too.
      actsAs('authenticator', 'service_role'),
      ownsSomething('service_role'),
    ]);
  });

  it('names a procedure and an aggregate a client may run — not only functions', async () => {
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe(`CREATE PROCEDURE public.oq14_proc() LANGUAGE sql AS 'SELECT 1'`);
      await tx.$executeRawUnsafe('CREATE AGGREGATE public.oq14_agg(integer) (SFUNC = int4pl, STYPE = integer)');
      await tx.$executeRawUnsafe('GRANT EXECUTE ON PROCEDURE public.oq14_proc() TO anon');
      await tx.$executeRawUnsafe('GRANT EXECUTE ON FUNCTION public.oq14_agg(integer) TO authenticated');
      return checkFunctionExecutors((sql: string) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual([
      'authenticated may EXECUTE public.oq14_agg(integer) — call it, through /rpc too; only its owner may',
      'anon may EXECUTE public.oq14_proc() — call it, through /rpc too; only its owner may',
    ]);
  });

  it('names a procedure and an aggregate another role owns — and the clients that can act as it', async () => {
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL createrole_self_grant = 'set, inherit'");
      await tx.$executeRawUnsafe('CREATE ROLE oq14_owner NOLOGIN');
      await tx.$executeRawUnsafe(`CREATE PROCEDURE public.oq14_proc() LANGUAGE sql AS 'SELECT 1'`);
      await tx.$executeRawUnsafe('CREATE AGGREGATE public.oq14_agg(integer) (SFUNC = int4pl, STYPE = integer)');
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO oq14_owner');
      await tx.$executeRawUnsafe('ALTER PROCEDURE public.oq14_proc() OWNER TO oq14_owner');
      await tx.$executeRawUnsafe('ALTER AGGREGATE public.oq14_agg(integer) OWNER TO oq14_owner');
      await tx.$executeRawUnsafe('REVOKE CREATE ON SCHEMA public FROM oq14_owner');
      await tx.$executeRawUnsafe('GRANT oq14_owner TO anon WITH INHERIT FALSE, SET TRUE');
      return checkFunctionExecutors((sql: string) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual([
      ownedBy('oq14_agg(integer)', 'oq14_owner'),
      ownedBy('oq14_proc()', 'oq14_owner'),
      actsAs('anon', 'oq14_owner'),
      actsAs('authenticator', 'oq14_owner'),
    ]);
  });

  it('names a client that may create in public — by its own CREATE, or by SET ROLE or ADMIN in a role that has it, transitively (Codex P2-2)', async () => {
    const { direct, viaRole } = await withRollback(owner, async (tx) => {
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO authenticated');
      const direct = await checkFunctionExecutors(query);
      await tx.$executeRawUnsafe('REVOKE CREATE ON SCHEMA public FROM authenticated');
      // SET only, no INHERIT: has_schema_privilege('anon', …) stays false, and
      // authenticator reaches it through its own SET-only grant of anon.
      await tx.$executeRawUnsafe('CREATE ROLE oq14_creator NOLOGIN');
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO oq14_creator');
      await tx.$executeRawUnsafe('GRANT oq14_creator TO anon WITH INHERIT FALSE, SET TRUE');
      // ADMIN alone: it may grant itself SET.
      await tx.$executeRawUnsafe('GRANT oq14_creator TO service_role WITH ADMIN TRUE, INHERIT FALSE, SET FALSE');
      return { direct, viaRole: await checkFunctionExecutors(query) };
    });
    expect(direct).toEqual([mayCreate('authenticated'), mayCreate('authenticator', 'authenticated')]);
    expect(viaRole).toEqual([mayCreate('anon', 'oq14_creator'), mayCreate('authenticator', 'oq14_creator'), mayCreate('service_role', 'oq14_creator')]);
  });

  it('names a client that can act as an owner in public — by INHERIT, or by ADMIN alone, and transitively (Codex P2-1)', async () => {
    const problems = await withRollback(owner, async (tx) => {
      // The owner may become the role it creates, so that it can hand it a function.
      await tx.$executeRawUnsafe("SET LOCAL createrole_self_grant = 'set, inherit'");
      await tx.$executeRawUnsafe('CREATE ROLE oq14_owner NOLOGIN');
      await tx.$executeRawUnsafe(probe);
      // A new owner needs CREATE on the schema; taken back at once, so only ownership remains.
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO oq14_owner');
      await tx.$executeRawUnsafe('ALTER FUNCTION public.oq14_probe() OWNER TO oq14_owner');
      await tx.$executeRawUnsafe('REVOKE CREATE ON SCHEMA public FROM oq14_owner');
      await tx.$executeRawUnsafe('GRANT oq14_owner TO service_role WITH INHERIT TRUE, SET FALSE');
      await tx.$executeRawUnsafe('GRANT oq14_owner TO authenticated WITH ADMIN TRUE, INHERIT FALSE, SET FALSE');
      return checkFunctionExecutors((sql: string) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual([
      ownedBy('oq14_probe()', 'oq14_owner'),
      actsAs('authenticated', 'oq14_owner'),
      // PostgREST's login reaches it through its SET-only grant of authenticated.
      actsAs('authenticator', 'oq14_owner'),
      actsAs('service_role', 'oq14_owner'),
    ]);
  });

  it("names a client that owns a table in public, or can act as a table's owner (security-rls, re-review)", async () => {
    const { member, owns } = await withRollback(owner, async (tx) => {
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      await tx.$executeRawUnsafe("SET LOCAL createrole_self_grant = 'set, inherit'");
      await tx.$executeRawUnsafe('CREATE ROLE oq14_tabowner NOLOGIN');
      await tx.$executeRawUnsafe('CREATE TABLE public.oq14_t (x integer)');
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO oq14_tabowner');
      await tx.$executeRawUnsafe('ALTER TABLE public.oq14_t OWNER TO oq14_tabowner');
      await tx.$executeRawUnsafe('REVOKE CREATE ON SCHEMA public FROM oq14_tabowner');
      await tx.$executeRawUnsafe('GRANT oq14_tabowner TO anon WITH INHERIT TRUE, SET FALSE');
      const member = await checkFunctionExecutors(query);
      await tx.$executeRawUnsafe('REVOKE oq14_tabowner FROM anon');
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO service_role');
      await tx.$executeRawUnsafe('ALTER TABLE public.oq14_t OWNER TO service_role');
      await tx.$executeRawUnsafe('REVOKE CREATE ON SCHEMA public FROM service_role');
      return { member, owns: await checkFunctionExecutors(query) };
    });
    expect(member).toEqual([actsAs('anon', 'oq14_tabowner'), actsAs('authenticator', 'oq14_tabowner')]);
    expect(owns).toEqual([actsAs('authenticator', 'service_role'), ownsSomething('service_role')]);
  });

  it("names a client that owns a type in public, or can act as a type's owner — an enum's values are the roles (security-rls, verification pass)", async () => {
    const { member, owns } = await withRollback(owner, async (tx) => {
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      await tx.$executeRawUnsafe("SET LOCAL createrole_self_grant = 'set, inherit'");
      await tx.$executeRawUnsafe('CREATE ROLE oq14_typowner NOLOGIN');
      await tx.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO oq14_typowner, service_role');
      await tx.$executeRawUnsafe('ALTER TYPE public."ActivityRecordStatus" OWNER TO oq14_typowner');
      await tx.$executeRawUnsafe('ALTER TYPE public."UserRole" OWNER TO service_role');
      await tx.$executeRawUnsafe('REVOKE CREATE ON SCHEMA public FROM oq14_typowner, service_role');
      const owns = await checkFunctionExecutors(query);
      await tx.$executeRawUnsafe('ALTER TYPE public."UserRole" OWNER TO CURRENT_USER');
      await tx.$executeRawUnsafe('GRANT oq14_typowner TO anon WITH INHERIT FALSE, SET TRUE');
      return { owns, member: await checkFunctionExecutors(query) };
    });
    expect(owns).toEqual([actsAs('authenticator', 'service_role'), ownsSomething('service_role')]);
    expect(member).toEqual([actsAs('anon', 'oq14_typowner'), actsAs('authenticator', 'oq14_typowner')]);
  });

  it('names a client that can act as the runtime role — ADMIN alone, directly or transitively (security-rls, re-review)', async () => {
    const { direct, transitive } = await withRollback(owner, async (tx) => {
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      await tx.$executeRawUnsafe(`GRANT ${RUNTIME_ROLE} TO authenticated WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
      const direct = await checkFunctionExecutors(query);
      await tx.$executeRawUnsafe(`REVOKE ${RUNTIME_ROLE} FROM authenticated`);
      await tx.$executeRawUnsafe('CREATE ROLE oq14_mid NOLOGIN');
      await tx.$executeRawUnsafe(`GRANT ${RUNTIME_ROLE} TO oq14_mid WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
      await tx.$executeRawUnsafe('GRANT oq14_mid TO anon');
      return { direct, transitive: await checkFunctionExecutors(query) };
    });
    const asRuntime = (client: string) =>
      `${client} can act as ${RUNTIME_ROLE} (a member — inherited, by SET ROLE or by ADMIN), the API's role — BYPASSRLS and its every grant; no client may be`;
    expect(direct).toEqual([asRuntime('authenticated'), asRuntime('authenticator')]);
    expect(transitive).toEqual([asRuntime('anon'), asRuntime('authenticator')]);
  });

  it('reads only: every reader `check` runs works in a READ ONLY transaction, as the runtime role', async () => {
    // `checkAll` — the list `runtime-role.mjs check` runs, and no other.
    const { problems, exposures, platformDefaults } = await withRollback(runtime, async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      return checkAll((sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql));
    });
    expect(problems).toEqual([]);
    expect(Array.isArray(exposures) && Array.isArray(platformDefaults)).toBe(true);
  });

  it('covers every function in public — not only the integrity functions it names', async () => {
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('GRANT EXECUTE ON FUNCTION public.organisations_remove_access_before_delete() TO authenticated');
      return checkFunctionExecutors((sql: string) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual([
      'authenticated may EXECUTE public.organisations_remove_access_before_delete() — attach it to a table of its own; only its owner may',
    ]);
  });

  it("reads the owner's global table default too, not only its per-schema one", async () => {
    const problems = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('ALTER DEFAULT PRIVILEGES GRANT TRIGGER ON TABLES TO anon');
      return checkTableLevelGrants((sql: string) => tx.$queryRawUnsafe(sql));
    });
    expect(problems).toEqual([`anon is granted TRIGGER on every new public table ${creator} creates — only its owner may hold it`]);
  });

  it("names another creator's defaults as the platform's — they fail neither check", async () => {
    const { problems, notices } = await withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('ALTER DEFAULT PRIVILEGES FOR ROLE service_role IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon');
      await tx.$executeRawUnsafe('ALTER DEFAULT PRIVILEGES FOR ROLE service_role IN SCHEMA public GRANT TRIGGER ON TABLES TO anon');
      const query = (sql: string) => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql);
      return {
        problems: [...(await checkFunctionExecutors(query)), ...(await checkTableLevelGrants(query))],
        notices: await platformDefaultPrivileges(query),
      };
    });
    expect(problems).toEqual([]);
    expect(notices).toEqual(
      expect.arrayContaining([
        'anon is granted TRIGGER on every new public table service_role creates',
        'anon is granted EXECUTE on every new public function service_role creates',
      ]),
    );
  });
});

describe('the runtime role is refused', () => {
  it.each([
    ['rewriting the audit trail', `UPDATE audit_log SET action = 'forged' WHERE id = gen_random_uuid()`],
    ['deleting from the audit trail', 'DELETE FROM audit_log WHERE id = gen_random_uuid()'],
    ['truncating the audit trail', 'TRUNCATE audit_log'],
    ['truncating tenant data (TRUNCATE ignores RLS)', 'TRUNCATE activity_records CASCADE'],
    ['reading the migration history', 'SELECT 1 FROM _prisma_migrations LIMIT 1'],
    [
      'forging the migration history',
      `INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, applied_steps_count)
       VALUES (gen_random_uuid()::text, 'x', 'forged', now(), 0)`,
    ],
    ['creating a table', 'CREATE TABLE public.lp1_03_probe (id int)'],
    ['altering a policy', 'ALTER POLICY subsidiaries_select_scoped ON subsidiaries USING (true)'],
    ['dropping a policy', 'DROP POLICY subsidiaries_select_scoped ON subsidiaries'],
    ['turning RLS off', 'ALTER TABLE subsidiaries DISABLE ROW LEVEL SECURITY'],
    ['forcing RLS on', 'ALTER TABLE subsidiaries FORCE ROW LEVEL SECURITY'],
    // Self-service registration creates an organisation (a column-level
    // INSERT), but never one born offboarded, and never changes or removes one.
    ['creating an organisation born offboarded', `INSERT INTO organisations (id, legal_name, country, geography_code, updated_at, offboarded_at) VALUES (gen_random_uuid(), 'x', 'GB', 'UK', now(), now())`],
    ['renaming an organisation', `UPDATE organisations SET legal_name = 'x' WHERE false`],
    ['changing an organisation currency', `UPDATE organisations SET reporting_currency = 'EUR' WHERE false`],
    ['deleting an organisation', 'DELETE FROM organisations WHERE false'],
    // A consent is inserted and read: never rewritten, removed or backdated.
    ['rewriting a consent', `UPDATE consents SET text_version = 'x' WHERE false`],
    ['deleting a consent', 'DELETE FROM consents WHERE false'],
    ['backdating a consent', `INSERT INTO consents (id, profile_id, kind, text_version, language, accepted_at) SELECT gen_random_uuid(), id, 'kvkk_registration', 'x', 'en', now() - interval '1 year' FROM profiles LIMIT 1`],
    ['rewriting a job title', `UPDATE profiles SET job_title = 'x' WHERE id = gen_random_uuid()`],
    // LP4-01: an invitation creates its profile, but never one born disabled
    // or carrying the Auth or reset bookkeeping.
    ['creating a profile born disabled', `INSERT INTO profiles (id, email, full_name, updated_at, disabled_at) VALUES (gen_random_uuid(), 'x@x.test', 'x', now(), now())`],
    ['creating a profile with Auth bookkeeping', `INSERT INTO profiles (id, email, full_name, updated_at, auth_sync_pending_since) VALUES (gen_random_uuid(), 'x@x.test', 'x', now(), now())`],
    ['creating a profile already in a reset cooldown', `INSERT INTO profiles (id, email, full_name, updated_at, recovery_sent_at) VALUES (gen_random_uuid(), 'x@x.test', 'x', now(), now())`],
    ['creating a profile with its sessions already revoked', `INSERT INTO profiles (id, email, full_name, updated_at, sessions_revoked_at) VALUES (gen_random_uuid(), 'x@x.test', 'x', now(), now())`],
    ['deleting an invitation (a withdrawn one is revoked)', 'DELETE FROM invitations WHERE false'],
    ['re-pointing an invitation', 'UPDATE invitations SET profile_id = profile_id WHERE false'],
    ['rewriting who invited', 'UPDATE invitations SET invited_by = NULL WHERE false'],
    ['rewriting an invitation language', `UPDATE invitations SET language = 'en' WHERE false`],
    ['marking an organisation offboarded (the operator CLI does)', 'UPDATE organisations SET offboarded_at = now() WHERE false'],
    ['moving a profile to another organisation (D17)', 'UPDATE profiles SET organisation_id = NULL WHERE id = gen_random_uuid()'],
    ['rewriting a profile identity', `UPDATE profiles SET email = 'x@x.test' WHERE id = gen_random_uuid()`],
    ['deleting a profile', 'DELETE FROM profiles WHERE id = gen_random_uuid()'],
    ['editing a grant in place', 'UPDATE user_subsidiary_access SET organisation_id = organisation_id WHERE false'],
    ['writing reference factors', 'DELETE FROM emission_factors WHERE false'],
    // LP3-03: the factor library is read-only to the API — loaded on the owner
    // connection by the seed and LP4-02's loader, never through the runtime.
    [
      'loading a factor release',
      `INSERT INTO factor_releases (id, publisher, title, edition, ordinal, status) VALUES (gen_random_uuid(), 'TonyAI test fixture', 'x', 'x', 999999, 'fixture')`,
    ],
    ['withdrawing a factor release', `UPDATE factor_releases SET status = 'withdrawn' WHERE false`],
    ['sealing a factor release (LP4-02: the loader and the owner do)', 'UPDATE factor_releases SET sealed_at = now() WHERE false'],
    ['deleting a factor release', 'DELETE FROM factor_releases WHERE false'],
    [
      'loading a factor',
      `INSERT INTO emission_factors (id, release_id, category, activity_type, gas, geography_code, reporting_year, data_year, scope, scope2_method, calorific_basis, factor_value, factor_unit, normalized_unit, methodology, source, version, updated_at)
       SELECT gen_random_uuid(), id, 'Waste', 'unspecified', 'CO2e', 'UK', 2026, 2026, 3, 'not_applicable', 'not_applicable', 1, 'x', 'kg', 'x', 'x', 'x', now() FROM factor_releases LIMIT 1`,
    ],
    [
      'loading a unit conversion',
      `INSERT INTO unit_conversions (id, release_id, category, activity_type, geography_code, reporting_year, data_year, from_unit, to_unit, multiplier, calorific_basis, basis)
       SELECT gen_random_uuid(), id, 'Natural Gas', 'natural_gas', 'UK', 2031, 2031, 'cubic_metres', 'kWh', 1, 'gross', 'x' FROM factor_releases LIMIT 1`,
    ],
    ['rewriting a unit conversion', 'UPDATE unit_conversions SET multiplier = 1 WHERE false'],
    [
      "forging the factor library's record",
      `INSERT INTO factor_release_events (id, release_id, publisher, edition, release_status, event, db_role)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'x', 'x', 'x', 'loaded', 'x')`,
    ],
    ["erasing the factor library's record", 'DELETE FROM factor_release_events WHERE false'],
    ["reading the factor library's record (no reader yet)", 'SELECT 1 FROM factor_release_events LIMIT 1'],
    ['truncating the factor library', 'TRUNCATE factor_releases CASCADE'],
    ['assuming a client role', 'SET LOCAL ROLE authenticated'],
    ['assuming the owner', 'SET LOCAL ROLE postgres'],
    ['creating a role', 'CREATE ROLE lp1_03_probe'],
    ['writing Storage metadata', 'DELETE FROM storage.objects WHERE false'],
    // Its readers in public are its only way to the catalogue.
    ["reading Storage's catalogue directly", 'SELECT 1 FROM storage.objects LIMIT 1'],
    ["calling Storage's own helpers (they rewrite its prefix index as Storage's owner)", `SELECT storage.delete_prefix('evidence', 'x/y')`],
  ])('%s', async (_label, sql) => {
    expect(await attempt(sql)).toMatch(DENIED);
  });

  it('granting itself more: PostgreSQL only warns, and nothing is granted', async () => {
    const after = await withRollback(runtime, async (tx) => {
      await tx.$executeRawUnsafe('GRANT UPDATE, DELETE ON audit_log TO tonyai_runtime');
      return tx.$queryRaw<{ update: boolean; delete: boolean }[]>`
        SELECT has_table_privilege(current_user, 'audit_log', 'UPDATE') AS update,
               has_table_privilege(current_user, 'audit_log', 'DELETE') AS delete`;
    }).catch((err: unknown) => (DENIED.test(String(err)) ? [{ update: false, delete: false }] : Promise.reject(err)));
    expect(after).toEqual([{ update: false, delete: false }]);
  });

  it('…while the profile columns it may change still change (control for the refusals above)', async () => {
    // PR2: the role is the membership's — written there (the home one mirrored onto the profile by its trigger).
    expect(await attempt('UPDATE organisation_memberships SET role = role, accepted_at = accepted_at, acceptance = acceptance WHERE false')).toBeNull();
    // LP3-01: the UI language, the user's own (PATCH /me/preferences).
    expect(await attempt(`UPDATE profiles SET language = 'tr' WHERE id = gen_random_uuid()`)).toBeNull();
    // LP4-01: disabling (D19), Auth's catch-up (K4), the reset cooldown.
    expect(
      await attempt('UPDATE profiles SET disabled_at = now(), sessions_revoked_at = now(), auth_sync_pending_since = now(), auth_sync_generation = auth_sync_generation + 1, recovery_sent_at = now() WHERE id = gen_random_uuid()'),
    ).toBeNull();
    // An invitation's profile, and the state it moves through.
    expect(
      await attempt(`INSERT INTO profiles (id, email, full_name, role, language, theme, auth_sync_generation, organisation_id, created_at, updated_at) SELECT gen_random_uuid(), 'x@x.test', 'x', 'standard_user', 'en', 'light', 0, NULL, now(), now() WHERE false`),
    ).toBeNull();
    // PR2: the state an invitation generation moves through (the legacy `invitations` row is frozen).
    expect(
      await attempt(`UPDATE invitation_issuances SET attempts = attempts + 1, sent_at = now(), last_attempt_at = now(), last_error_step = NULL, last_error_code = NULL, verifier_digest = NULL, used_at = now(), cancelled_at = NULL, superseded_at = NULL, open_key = NULL WHERE false`),
    ).toBeNull();
  });

  it('PR2: the runtime role writes neither profiles.role nor the frozen invitations table', async () => {
    expect(await attempt('UPDATE profiles SET role = role WHERE id = gen_random_uuid()')).toMatch(/permission denied/);
    expect(await attempt(`UPDATE invitations SET status = 'sent' WHERE false`)).toMatch(/permission denied/);
    expect(await attempt(`INSERT INTO invitations (profile_id, language, updated_at) SELECT gen_random_uuid(), 'en', now() WHERE false`)).toMatch(/permission denied/);
  });

  it('an address is stored in one spelling — trimmed, lower-case — whoever writes it (LP4-01)', async () => {
    for (const email of ['Mixed@x.test', ' padded@x.test']) {
      expect(
        await attempt(`INSERT INTO profiles (id, email, full_name, updated_at) VALUES (gen_random_uuid(), '${email}', 'x', now())`),
      ).toMatch(/profiles_email_normalised/);
    }
  });

  it('a language the product does not speak is refused by the column itself (LP3-01)', async () => {
    expect(
      await attempt(`UPDATE profiles SET language = 'de' WHERE id = (SELECT id FROM profiles LIMIT 1)`),
    ).toMatch(/profiles_language_supported/);
  });
});

describe("a fresh runtime login cannot run its code as Storage's owner (storage definers, after LP3-04 PR C)", () => {
  // Supabase's SECURITY DEFINER storage helpers pin no search_path, and a
  // session's temporary schema is searched first for type names: a
  // `pg_temp.text` domain whose CHECK calls the caller's own function makes a
  // helper run that function as `supabase_storage_admin`, which may update
  // storage.buckets and delete storage.objects. The helpers themselves rewrite
  // Storage's prefix index as that role. Each attempt is a new login, rolled back.
  const ARM = [
    `CREATE FUNCTION pg_temp.probe(v pg_catalog.text) RETURNS boolean LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'probe ran as %', current_user; END $$`,
    'CREATE DOMAIN pg_temp.text AS pg_catalog.text CHECK (pg_temp.probe(VALUE))',
  ];

  it.each([
    ['storage.add_prefixes', `SELECT storage.add_prefixes('evidence', 'a/b/c')`],
    ['storage.delete_prefix', `SELECT storage.delete_prefix('evidence', 'a/b/c')`],
    ['storage.lock_top_prefixes', `SELECT storage.lock_top_prefixes(ARRAY['evidence'], ARRAY['a/b/c'])`],
    ['storage.delete_leaf_prefixes', `SELECT storage.delete_leaf_prefixes(ARRAY['evidence'], ARRAY['a/b/c'])`],
  ])('%s is out of its reach', async (_name, call) => {
    const fresh = connect();
    try {
      const { armed, outcome } = await withRollback(fresh, async (tx) => {
        for (const sql of ARM) await tx.$executeRawUnsafe(sql);
        // Control: the trap is set — the caller's own cast runs the probe.
        await tx.$executeRawUnsafe('SAVEPOINT armed');
        const armedBy = await tx.$executeRawUnsafe(`SELECT 'x'::text`).then(
          () => null,
          (err: unknown) => String(err),
        );
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT armed');
        const result = await tx.$executeRawUnsafe(call).then(
          () => 'it ran',
          (err: unknown) => String(err),
        );
        return { armed: armedBy, outcome: result };
      });
      expect(armed).toMatch(/probe ran as tonyai_runtime/);
      expect(outcome).not.toMatch(/probe ran as/);
      expect(outcome).toMatch(DENIED);
    } finally {
      await fresh.$disconnect();
    }
  });
});

/**
 * phase3-follow-ups-group-a, item 6 (design D3): the runtime role updates only
 * the columns of `activity_records` and `import_batches` the API writes, and a
 * kept file's location changes only to empty (TA031), for every writer.
 */
describe('the runtime role updates only the columns the API writes (phase3-follow-ups-group-a, item 6)', () => {
  const FROZEN_RECORD = ['id', 'subsidiary_id', 'created_by', 'import_batch_id', 'reported_by_subsidiary_id', 'entry_party', 'fuel_batch_id', 'created_at'];
  const GRANTED_RECORD = [
    'reporting_year', 'category', 'scope', 'activity_value', 'activity_unit', 'anomaly_flag', 'anomaly_baseline_prior_count',
    'anomaly_baseline_tco2e', 'calculation', 'location_id', 'reporting_period', 'activity_type', 'period_value', 'input', 'parameters',
    'variance_reason', 'status', 'review_note', 'reviewed_by', 'reviewed_at', 'submitted_at', 'submission_count', 'void_reason',
    'voided_by', 'voided_at', 'updated_at',
  ];
  const FROZEN_BATCH = ['id', 'organisation_id', 'uploaded_by', 'subsidiary_ids', 'file_name', 'file_format', 'size_bytes', 'sha256', 'source', 'category', 'membership_key', 'created_at'];
  const GRANTED_BATCH = ['status', 'accepted_count', 'rejected_count', 'completed_at', 'sheet_name', 'header_row', 'total_rows', 'state', 'storage_path', 'updated_at'];

  it.each(FROZEN_RECORD)('a record\'s %s is refused for lack of privilege', async (column) => {
    expect(await attempt(`UPDATE activity_records SET ${column} = ${column} WHERE false`)).toMatch(DENIED);
  });

  it.each(FROZEN_BATCH)('an upload\'s %s is refused for lack of privilege', async (column) => {
    expect(await attempt(`UPDATE import_batches SET ${column} = ${column} WHERE false`)).toMatch(DENIED);
  });

  it('…while every column the API writes still updates (control)', async () => {
    expect(await attempt(`UPDATE activity_records SET ${GRANTED_RECORD.map((c) => `${c} = ${c}`).join(', ')} WHERE false`)).toBeNull();
    expect(await attempt(`UPDATE import_batches SET ${GRANTED_BATCH.map((c) => `${c} = ${c}`).join(', ')} WHERE false`)).toBeNull();
    // The row locks the API takes need UPDATE on one column only.
    expect(await attempt('SELECT 1 FROM activity_records WHERE false FOR UPDATE')).toBeNull();
    expect(await attempt('SELECT 1 FROM import_batches WHERE false FOR UPDATE')).toBeNull();
  });

  describe("a kept file's location", () => {
    let tenant: Tenant;
    let batchId: string;
    beforeAll(async () => {
      tenant = await createTenant();
      batchId = randomUUID();
      await owner.importBatch.create({
        data: {
          id: batchId, organisationId: tenant.organisationId, uploadedBy: tenant.users.masterkey.id, subsidiaryIds: [],
          fileName: 'probe.csv', fileFormat: 'csv', sizeBytes: 1, sha256: createHash('sha256').update(batchId).digest('hex'),
          storagePath: `${tenant.organisationId}/${batchId}/source.csv`, totalRows: 1, source: 'bulk', state: 'draft', category: 'Mobile Combustion',
        },
      });
    }, 60_000);
    afterAll(async () => {
      await owner.importBatch.deleteMany({ where: { id: batchId } });
      await tenant?.cleanup();
    }, 60_000);

    it('is refused when pointed at another object, by the runtime role and the owner alike (TA031)', async () => {
      const other = `UPDATE import_batches SET storage_path = '${tenant.organisationId}/${randomUUID()}/source.csv' WHERE id = '${batchId}'`;
      expect(await attempt(other)).toMatch(/TA031/);
      const byOwner = await withRollback(owner, (tx) => tx.$executeRawUnsafe(other)).then(() => null, (err: unknown) => String(err));
      expect(byOwner).toMatch(/TA031/);
    });

    // Security review F1 (owner's choice 2026-12-01): a new row names its own
    // file, `<organisation>/<id>/source.<csv|xlsx|xls>`, or none.
    it("is refused on insert when it names another row's or an unclaimed object, by the runtime role and the owner (TA031)", async () => {
      const insert = (id: string, path: string) =>
        `INSERT INTO import_batches (id, organisation_id, uploaded_by, subsidiary_ids, file_name, file_format, size_bytes, sha256, storage_path, total_rows, source, state, category, updated_at)
         VALUES ('${id}', '${tenant.organisationId}', '${tenant.users.masterkey.id}', '{}', 'probe.csv', 'csv', 1, '${'a'.repeat(64)}', ${path}, 1, 'bulk', 'draft', 'Mobile Combustion', now())`;
      const id = randomUUID();
      for (const path of [
        `'${tenant.organisationId}/${randomUUID()}/source.csv'`, // another upload's file
        `'${randomUUID()}/${id}/source.csv'`, // another organisation's
        `'${tenant.organisationId}/${id}/other.csv'`,
        `'${tenant.organisationId}/${id}/source.pdf'`,
        `'bulk/${tenant.organisationId}/${id}.xlsx'`,
      ]) {
        expect(await attempt(insert(id, path)), path).toMatch(/TA031/);
        const byOwner = await withRollback(owner, (tx) => tx.$executeRawUnsafe(insert(id, path))).then(() => null, (err: unknown) => String(err));
        expect(byOwner, path).toMatch(/TA031/);
      }
      for (const ext of ['csv', 'xlsx', 'xls']) {
        expect(await attempt(insert(id, `'${tenant.organisationId}/${id}/source.${ext}'`)), ext).toBeNull();
      }
    });

    // External review of group A, P2: clearing the file is the discard alone.
    it("is not cleared by anything but a draft's discard: a sent upload or import keeps its file (TA031)", async () => {
      const template = randomUUID();
      await owner.importBatch.create({
        data: {
          id: template, organisationId: tenant.organisationId, uploadedBy: tenant.users.masterkey.id, subsidiaryIds: [tenant.subsidiaryId],
          fileName: 'probe.csv', fileFormat: 'csv', sizeBytes: 1, sha256: createHash('sha256').update(template).digest('hex'),
          storagePath: `${tenant.organisationId}/${template}/source.csv`, totalRows: 1, source: 'template', state: 'sent', status: 'completed',
        },
      });
      expect(await attempt(`UPDATE import_batches SET storage_path = NULL WHERE id = '${template}'`)).toMatch(/TA031/);
      const byOwner = await withRollback(owner, (tx) => tx.$executeRawUnsafe(`UPDATE import_batches SET storage_path = NULL WHERE id = '${template}'`))
        .then(() => null, (err: unknown) => String(err));
      expect(byOwner).toMatch(/TA031/);
      // A draft cleared without being discarded, too.
      expect(await attempt(`UPDATE import_batches SET storage_path = NULL WHERE id = '${batchId}'`)).toMatch(/TA031/);
    });

    // External review 2 of group A, P2: a recorded upload's state moves only
    // forward (draft to sent, draft to discarded), so a sent upload cannot be
    // turned back into a draft and then discarded to drop its original.
    it('a sent upload is never turned back into a draft, nor a discarded one revived (TA031)', async () => {
      const sent = randomUUID();
      await owner.importBatch.create({
        data: {
          id: sent, organisationId: tenant.organisationId, uploadedBy: tenant.users.masterkey.id, subsidiaryIds: [],
          fileName: 'probe.csv', fileFormat: 'csv', sizeBytes: 1, sha256: createHash('sha256').update(sent).digest('hex'),
          storagePath: `${tenant.organisationId}/${sent}/source.csv`, totalRows: 1, source: 'bulk', state: 'sent', category: 'Mobile Combustion',
        },
      });
      expect(await attempt(`UPDATE import_batches SET state = 'draft' WHERE id = '${sent}'`)).toMatch(/TA031/);
      const byOwner = await withRollback(owner, (tx) => tx.$executeRawUnsafe(`UPDATE import_batches SET state = 'draft' WHERE id = '${sent}'`))
        .then(() => null, (err: unknown) => String(err));
      expect(byOwner).toMatch(/TA031/);
      // The draft's own steps still pass: sent, or discarded with its file.
      expect(await attempt(`UPDATE import_batches SET state = 'sent' WHERE id = '${batchId}'`)).toBeNull();
      const revived = await withRollback(runtime, async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE import_batches SET storage_path = NULL, state = 'discarded' WHERE id = '${batchId}'`);
        await tx.$executeRawUnsafe(`UPDATE import_batches SET state = 'draft' WHERE id = '${batchId}'`);
      }).then(() => null, (err: unknown) => String(err));
      expect(revived).toMatch(/TA031/);
    });

    it('is cleared by a discard', async () => {
      // As `BulkUploadsService.discard` writes it: the state and the location together.
      expect(await attempt(`UPDATE import_batches SET storage_path = NULL, state = 'discarded' WHERE id = '${batchId}'`)).toBeNull();
      // Unchanged is no change.
      expect(await attempt(`UPDATE import_batches SET storage_path = storage_path, state = state WHERE id = '${batchId}'`)).toBeNull();
      // Once cleared it stays cleared: not even its own path comes back (security re-review).
      const restored = await withRollback(runtime, async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE import_batches SET storage_path = NULL, state = 'discarded' WHERE id = '${batchId}'`);
        await tx.$executeRawUnsafe(`UPDATE import_batches SET storage_path = '${tenant.organisationId}/${batchId}/source.csv', state = 'sent' WHERE id = '${batchId}'`);
      }).then(() => null, (err: unknown) => String(err));
      expect(restored).toMatch(/TA031/);
    });
  });
});

it('permits only the Water column update on declaration entities', async () => {
  expect(await attempt('UPDATE boundary_declaration_entities SET water_selected = false WHERE false')).toBeNull();
  expect(await attempt('UPDATE boundary_declaration_entities SET first_month = 1 WHERE false')).toMatch(DENIED);
});

it('keeps scoped locations and private declaration entities under RLS without FORCE', async () => {
  const tables = await owner.$queryRaw`
    SELECT relname::text AS name, relrowsecurity AND NOT relforcerowsecurity AS scoped
    FROM pg_class WHERE relnamespace = 'public'::regnamespace
      AND relname IN ('locations', 'boundary_declaration_entities') ORDER BY relname`;
  expect(tables).toEqual([
    { name: 'boundary_declaration_entities', scoped: true },
    { name: 'locations', scoped: true },
  ]);
});

it('denies direct client updates even without a SELECT predicate', async () => {
  const grants = await owner.$queryRaw`
    SELECT role_name AS role,
      has_column_privilege(role_name, 'public.boundary_declaration_entities', 'water_selected', 'UPDATE') AS water,
      has_any_column_privilege(role_name, 'public.boundary_declaration_entities', 'UPDATE') AS writable
    FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS roles(role_name)
    ORDER BY role_name`;
  expect(grants).toEqual(['anon', 'authenticated', 'service_role'].map(role => ({ role, water: false, writable: false })));
});
