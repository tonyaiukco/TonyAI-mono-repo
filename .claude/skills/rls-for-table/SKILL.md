---
name: rls-for-table
description: Add Supabase Row Level Security to a new tenant table as defense-in-depth, via a Prisma migration — ENABLE (never FORCE) RLS, auth.uid()-keyed SELECT-only policies scoped by tenant (grant branch same-organisation), the Prisma shadow-DB auth-schema shim, the least-privileged runtime role's grants, and verification queries. Use when a new table is added to packages/db and needs RLS.
---

# rls-for-table

RLS confines **direct database clients** (PostgREST / anon / authenticated). The API connects as the
least-privileged runtime role `tonyai_runtime` (LP1-03), which **bypasses RLS** — so RLS never filters the
API's queries; the NestJS guard and each service's `accessibleSubsidiaryIds` scoping do. Migrations and the
seed run as the owner (`DIRECT_URL`). Every new table therefore needs THREE things: RLS + policies (client
roles), client-role grants, and the runtime role's grants (step 2c).

## Hard rules
- `ENABLE ROW LEVEL SECURITY` — **never `FORCE`** (it breaks the owner's migrations and seed, and filters nothing useful for the runtime role, whose queries carry no user context).
- App tables: **SELECT-only** policies for the `authenticated` role, keyed on `auth.uid()`. Writes go through
  the API (runtime role) — do **not** add INSERT/UPDATE/DELETE policies for client roles.
- Every branch reads the caller through **`public.tenant_principal()`**, never `profiles`: it answers the
  caller's one accepted, standing organisation membership, and no row when the account is disabled or belongs
  to several organisations (direct reads then fail closed). The grant branch also requires the
  same organisation (`p.organisation_id = s.organisation_id`), even though the composite keys already refuse
  cross-organisation grants.
- Audit-style tables: SELECT only for the organisation-wide readers (`masterkey`, `auditor`, as
  `audit_log_select_scoped`); append-only (never any UPDATE/DELETE policy).
- **Roles in a policy:** the organisation-wide branch names exactly `masterkey` and `auditor`. A company role is
  the grant's own `usa.role`, never `p.role`: one person may hold different roles in different companies. A
  condition that NARROWS one role names the role that passes whole (`usa.role = 'super_admin'`), so a role
  added later fails closed. The role lists mirror `ROLE_CAPABILITIES['scope.organisation']` and
  `['scope.granted']` in `@tonyai/shared-types`.
- A client-readable table also carries the RESTRICTIVE `reviewed_notice_access` policy: no read before the
  caller has reviewed the current notices.

## Steps
1. Create an empty migration:
   ```bash
   pnpm --filter @tonyai/db exec prisma migrate dev --create-only --name rls_<table>
   ```
2. Edit `packages/db/prisma/migrations/<ts>_rls_<table>/migration.sql`:

   **(a) Prepend the shadow-DB shim.** Prisma validates migrations against a vanilla DB that lacks Supabase's
   `auth` schema. This shim is a no-op on real Supabase. Do **not** use `CREATE OR REPLACE` (it would clobber
   Supabase's real `auth.uid()`):
   ```sql
   CREATE SCHEMA IF NOT EXISTS "auth";
   DO $$ BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'auth' AND p.proname = 'uid'
     ) THEN
       CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;
     END IF;
   END $$;
   ```

   **(b) Enable RLS, revoke, grant and add the policies** (example for a child of `subsidiaries` whose rows
   carry a category and an author, modelled on `activity_records`; pattern for the block:
   `20261210100000_round7_foundation`, for the branch policy: `20261209130000_descendant_company_reads`):
   ```sql
   ALTER TABLE public."<table>" ENABLE ROW LEVEL SECURITY;
   REVOKE ALL ON public."<table>" FROM PUBLIC;

   DO $$
   BEGIN
     IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN RETURN; END IF;
     REVOKE ALL ON public."<table>" FROM anon, authenticated, service_role;
     GRANT SELECT ON public."<table>" TO authenticated;

     CREATE POLICY reviewed_notice_access ON public."<table>" AS RESTRICTIVE FOR ALL TO authenticated
       USING ((SELECT public.current_identity_has_reviewed_notices()))
       WITH CHECK ((SELECT public.current_identity_has_reviewed_notices()));

     CREATE POLICY "<table>_select_scoped" ON public."<table>" FOR SELECT TO authenticated
     USING (EXISTS (
       SELECT 1 FROM public.subsidiaries s
       WHERE s.id = "<table>".subsidiary_id
         AND (
           EXISTS (SELECT 1 FROM public.user_subsidiary_access usa
                     JOIN public.tenant_principal() p ON p.id = usa.user_id
                    WHERE usa.subsidiary_id = s.id
                      AND usa.user_id = (SELECT auth.uid())
                      AND p.organisation_id = s.organisation_id
                      AND (   -- the company role; no category or author column: see below the block
                        (usa.kind = 'assigned' AND usa.role = 'super_admin'::"UserRole")
                        OR ("<table>".category = ANY (usa.categories)
                            AND (usa.kind <> 'assigned'
                                 OR NOT category_entered_by_central_reporter(usa.subsidiary_id, "<table>".category)))
                        OR "<table>".created_by = (SELECT auth.uid())
                      ))
           OR EXISTS (SELECT 1 FROM public.tenant_principal() p   -- the organisation-wide branch
                       WHERE p.id = (SELECT auth.uid())
                         AND p.role = ANY (ARRAY['masterkey','auditor']::"UserRole"[])
                         AND p.organisation_id = s.organisation_id)
         )
     ));

     -- A super_admin also reads the companies beneath each one it is assigned.
     CREATE POLICY "<table>_branch_read" ON public."<table>" FOR SELECT TO authenticated
       USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
   END $$;
   ```
   **Rows without a category:** drop the category line. Leave the whole role clause out only if every standard
   user and central reporter of the company may read the row (`targets`, `locations`); otherwise keep
   `(usa.kind = 'assigned' AND usa.role = 'super_admin')` alone, as `network_gas_compositions_select_scoped`
   does. Drop the `created_by` line when the table has no such column, or the policy does not compile. Where the
   table has `organisation_id`, the branch policy compares `(organisation_id, subsidiary_id)`.

   Compare the scoped policy with the live one before copying it:
   `SELECT qual FROM pg_policies WHERE policyname = 'activity_records_select_scoped';`. A table only the API
   reads gets no grant to `authenticated` and no client policy (see "A table only the API reads" below).

   **(c) Grant the runtime role exactly what the API does with the table** — never `ALL`, never TRUNCATE;
   an append-only table gets `SELECT, INSERT` only; a table the API row-locks (`FOR UPDATE`) needs UPDATE:
   ```sql
   GRANT SELECT, INSERT, UPDATE, DELETE ON "<table>" TO "tonyai_runtime";
   ```
   and add the same list to `RUNTIME_TABLE_PRIVILEGES` in `packages/db/scripts/runtime-role.mjs`. Until both
   agree, `test:int` (`runtime-role.int.spec.ts`), `pnpm rls:probe` and `runtime-role.mjs check` fail — a table
   with no decision fails closed instead of coming up unreachable or over-granted.
3. Apply:
   ```bash
   pnpm --filter @tonyai/db exec prisma migrate dev
   ```

## Verify (paste the output)
```sql
SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = '<table>';  -- expect t, f
SELECT tablename, policyname, cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = '<table>';
```
Then prove containment via PostgREST as the seeded `standard_user` (`entry@tonyai.local`) and the seeded
`super_admin` (`approver@tonyai.local`, which is not granted TonyAI Trading) (anon key + Bearer token): a
cross-tenant row, and a row of a company outside the user's grants, must return `[]`, while the API (runtime role) still sees all rows. Check the runtime grants:
```bash
set -a; source packages/db/.env; set +a; node packages/db/scripts/runtime-role.mjs check
```
and add the table to `SCOPED` in `apps/api/test/int/tenant-invariants.int.spec.ts` (RLS with a planted
cross-organisation grant) and, if it has routes, to `apps/api/test/int/tenant-isolation.int.spec.ts`.

**Learned on LP3-04 PR B (the inventory boundary):**
- **A table the seed leaves empty** cannot join `rls:probe`'s `TENANT_TABLES` loop (it asserts the seeded
  entry user sees > 0). Plant its rows in the probe as the owner (`ownerDb()`), found again by a sentinel,
  count each role through PostgREST, and remove them in the `finally` — before any parent they keep
  (`probeBoundaries`). Never seed demo rows that could read as authoritative.
- **One trigger function on several tables:** a condition naming a column only some tables have fails to
  plan on the others (42703) even behind `TG_TABLE_NAME = …  AND`. Nest it: `IF TG_TABLE_NAME = … THEN IF …`.
- **A key from a parent the organisation's deletion also reaches:** `NO ACTION` is checked when its event
  runs, and the organisation's cascades run in trigger order — a sibling cascade queued later can leave
  the check failing (LP1-03 measured it for `user_subsidiary_access`). Prefer `CASCADE` and let a guard
  refuse the cascades it must (`inventory_boundary_rows_frozen`: refused while the parent row is gone and
  the version stands; admitted once the version itself is).

**Learned on LP3-04 PR C (the retained report datasets):**
- **A table only the API reads** (`report_datasets`, `invitations`, `storage_intents`): RLS on with NO client
  policy, and `REVOKE ALL … FROM anon, authenticated, service_role` inside the roles-exist `DO` block — the
  service role has BYPASSRLS and gets every new table by default privilege, so it must be revoked by name.
  Add a `tonyai_runtime` policy (`FOR ALL … USING (true)`) so the table keeps working should BYPASSRLS go.
- **Prove "no client access" by privilege, not by "0 rows":** `rls:probe` reads and writes as anon, a user and
  the service role and expects 42501. Do not plant rows in an append-only, guarded table — nothing could
  remove them. In an int spec, `SET LOCAL ROLE x` first proves the role was taken (`SELECT current_user`):
  a refused `SET ROLE` is a 42501 too, and would pass for the refusal you meant.
- **Every function in `public` pins `SET search_path = pg_catalog, pg_temp`, never `''` — definer or
  invoker:** with `''` PostgreSQL still searches `pg_temp` FIRST for type and relation names, so any login
  (TEMP is PUBLIC's) can `CREATE DOMAIN pg_temp.jsonb … CHECK (pg_temp.f(VALUE))` and have `f` run as
  whoever the function runs as. A definer runs as its owner — and so does an invoker it calls, or a trigger
  an owner-run statement or an FK cascade fires (LP3-04 PR C: the factor event recorders' invoker SQL helper
  ran the loader's domain as postgres). `runtime-role.mjs` (`checkFunctionSearchPaths`) holds every function
  in `public` to the path. Probe from a FRESH session as the real login: PL/pgSQL resolves types once per
  session, at the first call. **Outside `public` the platform's definers are not ours to pin**, so our logins
  must not reach them: grant no USAGE on a Supabase schema (`storage`, `auth`, `graphql`, …) — read what you
  need through a pinned definer in `public` instead, as `storage_catalogue_page`/`_has` read Storage's
  catalogue — and `checkReachableDefiners` fails on any SECURITY DEFINER the runtime or loader login can call,
  fire by a write, or fire by DDL (an event trigger) that does not pin `pg_temp` last. Grant roles to a login by
  its name in probes ([open questions, triaged list](../../../docs/plan/open-questions/2026-09-21-triaged-list.md), "Supabase's own definers and the runtime and loader logins" (1)).
- **Fingerprinted JSON goes in a `text` column, not `jsonb`:** Prisma rounds a double to 16 significant
  digits on a jsonb write (and jsonb reorders keys), so a hash recomputed from the stored value would not
  match. Keep small, guard-checked jsonb copies (a `context`) for SQL filters only.

## Columns are not tables

A new **table** comes up invisible to client roles until its migration grants
them: default privileges are granted to `service_role` only. A new **column**
needs nothing — grants in this database are table-level for every client role
(`pg_attribute.attacl` is null on every column in `public` but
`user_subsidiary_access.categories`, where the runtime role holds a column-level
UPDATE since `inc26-roles-approval-chain`, which changes no read, and there is no such thing as a default
privilege for a future column), and RLS is row-level, so an existing policy
governs a new column identically the instant `ALTER TABLE` commits.

The consequence worth remembering: **you cannot add a private column.** Anything
added to a tenant table is readable by every role that can already read the row.
Verified against the live database when WP21 added `anomaly_baseline_*` to
`activity_records` — a JWT of the role then called `data_entry` (today's `standard_user`) read both new columns with no grant in
the migration, and `anon` read none.

**Learned on LP3-04 PR D (the report issuances, a row bound to a parent row):**
- **A child row that repeats its parent's identity** (`report_issuances` repeats its dataset's year, fingerprint and
  referenced set) is held to it by the guard, reading the parent as a SECURITY DEFINER — and a timestamp the row
  must not choose is stamped there (`NEW.issued_at := pg_catalog.now()`), whatever the insert says.
- **Keep every new CHECK one flat condition** (or a flat AND list) so `pg_dump`/`pg_restore` prints the text
  `runtime-role.mjs` pins (PR C follow-up (10)); compute the pins from `md5(pg_get_constraintdef(oid))` on a
  migrated database and add the table to `INTEGRITY_CHECKS`, `INTEGRITY_TRIGGERS` and `GUARDED_TABLES`.
- **A trigger runs before the CHECKs:** a guard that walks a jsonb array must not assume the CHECK already held
  (`jsonb_array_elements` of an object raises 22023) — guard it with `CASE WHEN jsonb_typeof(…) = 'array'`.
