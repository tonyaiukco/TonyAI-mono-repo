-- First copy only. No grants, RLS changes, trigger mode changes or persistent staging.
-- The owner invokes this inside the locked relational transaction. All input
-- comes from its typed, authenticated staging projection, never a caller's SQL.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Prisma resets public alone. Only reuse a private namespace we own.
CREATE SCHEMA IF NOT EXISTS owner_transfer;
DO $acl$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='owner_transfer'
                 AND nspowner=current_user::regrole)
    OR EXISTS (SELECT FROM pg_namespace n, LATERAL aclexplode(n.nspacl) a
               WHERE n.nspname='owner_transfer' AND a.grantee <> n.nspowner)
  THEN RAISE EXCEPTION 'Unexpected transfer namespace privileges'; END IF;
END
$acl$;
REVOKE ALL ON SCHEMA owner_transfer FROM PUBLIC;

-- A custom setting alone cannot authorise an insert. Require the original
-- owner login, owner privileges, a top-level trigger and the active installer.
-- The latter is checked inside the backend, independent of any input values.
CREATE OR REPLACE FUNCTION owner_transfer.installing(target oid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  stack text;
BEGIN
  GET DIAGNOSTICS stack = PG_CONTEXT;
  RETURN current_user = session_user AND current_setting('role') = 'none'
    AND current_setting('session_replication_role') = 'origin' AND pg_trigger_depth() = 1
    AND EXISTS (SELECT FROM pg_class WHERE oid = target AND relowner = session_user::regrole)
    AND stack ~ E'\nPL/pgSQL function owner_transfer[.]install_history[(][)] line [0-9]+ at EXECUTE$';
END
$body$;
REVOKE ALL ON FUNCTION owner_transfer.installing(oid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION owner_transfer.install_history() RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  library CONSTANT text[] := ARRAY['factor_releases','emission_factors','unit_conversions',
                                   'factor_parameters','factor_release_events'];
  relations CONSTANT text[] := library || ARRAY['invitations','reviewed_notices','inventory_boundaries',
    'inventory_boundary_subsidiaries','inventory_boundary_sites','inventory_attribution_policies',
    'inventory_applicability_cells','inventory_sources','report_datasets','report_issuances'];
  rel text;
  stage text;
  fields text;
  projection text;
  serial text;
  actual text;
  expected text;
  different boolean;
  populated boolean;
  existing_library boolean;
BEGIN
  IF session_user <> current_user OR current_setting('role') <> 'none'
     OR current_setting('session_replication_role') <> 'origin'
     OR current_setting('transaction_isolation') <> 'read committed'
     OR pg_trigger_depth() <> 0
     OR NOT EXISTS (SELECT FROM pg_class WHERE oid='public.organisations'::regclass
                    AND relowner=session_user::regrole) THEN
    RAISE EXCEPTION 'History requires the direct owner transaction';
  END IF;
  LOCK TABLE public.organisations, public.issued_organisation_ids, public.profiles
    IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT FROM public.organisations WHERE xmin <> pg_current_xact_id()::xid)
     OR EXISTS (SELECT FROM public.issued_organisation_ids WHERE xmin <> pg_current_xact_id()::xid)
     OR EXISTS (SELECT FROM public.profiles WHERE xmin <> pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'History requires an unused destination';
  END IF;

  IF NOT EXISTS (SELECT FROM pg_class WHERE relnamespace=pg_my_temp_schema()
      AND relname='x_history_manifest' AND relkind='r' AND relpersistence='t'
      AND relowner=session_user::regrole)
     OR (SELECT count(*) FROM pg_temp.x_history_manifest) <> cardinality(relations)
  THEN RAISE EXCEPTION 'Missing history manifest'; END IF;
  FOREACH rel IN ARRAY relations LOOP
    EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE NOWAIT', rel);
    stage := 'x_public_' || rel;
    IF NOT EXISTS (SELECT FROM pg_class WHERE relnamespace=pg_my_temp_schema()
          AND relname=stage AND relkind='r' AND relpersistence='t' AND relowner=session_user::regrole)
       OR NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
          AND relname=rel AND relowner=session_user::regrole AND relkind='r') THEN
      RAISE EXCEPTION 'Missing owner staging or unexpected relation';
    END IF;
  END LOOP;
  existing_library := EXISTS (SELECT FROM public.factor_releases)
    OR EXISTS (SELECT FROM public.factor_release_events) OR EXISTS (SELECT FROM public.emission_factors)
    OR EXISTS (SELECT FROM public.unit_conversions) OR EXISTS (SELECT FROM public.factor_parameters);

  FOREACH rel IN ARRAY relations LOOP
    stage := 'x_public_' || rel;
    SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum),
           string_agg(format('%I::text',attname), ',' ORDER BY attnum)
      , string_agg(format('coalesce(encode(convert_to(%I::text,''UTF8''),''hex''),''-'')',attname),
                   ' || '':'' || ' ORDER BY attname::text COLLATE "C")
      INTO fields, projection, serial FROM pg_attribute
      WHERE attrelid=format('public.%I',rel)::regclass AND attnum>0 AND NOT attisdropped;
    -- The manifest comes independently from the authenticated source. Hash
    -- sorted row digests with multiplicity. NULL, empty text and delimiters
    -- have distinct encodings. No raw payload or per-row digest is returned.
    SELECT value INTO STRICT expected FROM pg_temp.x_history_manifest WHERE relation=rel;
    EXECUTE format($digest$
      SELECT encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),''),'UTF8')),'hex')
        FROM (SELECT encode(sha256(convert_to(%s,'UTF8')),'hex') h FROM pg_temp.%I) rows
      $digest$, serial, stage) INTO actual;
    IF actual IS DISTINCT FROM expected THEN RAISE EXCEPTION 'History manifest mismatch'; END IF;
    EXECUTE format('SELECT EXISTS (SELECT FROM public.%I)',rel) INTO populated;
    IF populated AND NOT (rel = ANY(library) OR rel IN ('invitations','reviewed_notices')) THEN
      RAISE EXCEPTION 'History cannot merge existing rows';
    END IF;
    IF NOT populated AND NOT (existing_library AND rel = ANY(library)) THEN
      EXECUTE format('INSERT INTO public.%I (%s) SELECT %s FROM pg_temp.%I%s',
        rel, fields, fields, stage,
        CASE WHEN rel='reviewed_notices' THEN ' ORDER BY (kind=''kvkk_explicit_consent'')' ELSE '' END);
    END IF;
    EXECUTE format('SELECT EXISTS (
        (SELECT %1$s FROM public.%2$I EXCEPT ALL SELECT %1$s FROM pg_temp.%3$I)
        UNION ALL
        (SELECT %1$s FROM pg_temp.%3$I EXCEPT ALL SELECT %1$s FROM public.%2$I))',
        projection, rel, stage) INTO different;
    IF different THEN RAISE EXCEPTION 'History differs from staged originals'; END IF;
  END LOOP;
  IF EXISTS (
    SELECT FROM public.factor_releases r
    WHERE r.sealed_at IS NULL
       OR NOT EXISTS (SELECT FROM public.factor_release_events e
         WHERE e.release_id=r.id AND e.event='loaded' AND e.publisher=r.publisher AND e.edition=r.edition)
       OR NOT EXISTS (SELECT FROM public.factor_release_events e
         WHERE e.release_id=r.id AND e.event='sealed' AND (e.detail->>'sealed_at')::timestamptz=r.sealed_at)
       OR (r.status='withdrawn' AND NOT EXISTS (SELECT FROM public.factor_release_events e
         WHERE e.release_id=r.id AND e.event='withdrawn'
           AND (e.detail->>'withdrawn_at')::timestamptz=r.withdrawn_at))
  ) OR EXISTS (
    WITH held AS (
      SELECT release_id,'emission_factors' table_name,count(*) n FROM public.emission_factors GROUP BY release_id
      UNION ALL SELECT release_id,'unit_conversions',count(*) FROM public.unit_conversions GROUP BY release_id
      UNION ALL SELECT release_id,'factor_parameters',count(*) FROM public.factor_parameters GROUP BY release_id
    ), recorded AS (
      SELECT release_id,table_name,sum(CASE event WHEN 'rows_added' THEN row_count ELSE -row_count END) n
      FROM public.factor_release_events WHERE event IN ('rows_added','rows_deleted') GROUP BY release_id,table_name
    )
    SELECT FROM held h FULL JOIN recorded r USING(release_id,table_name)
    WHERE coalesce(h.n,0) <> coalesce(r.n,0)
  ) THEN RAISE EXCEPTION 'Incomplete factor provenance'; END IF;
END
$body$;
REVOKE ALL ON FUNCTION owner_transfer.install_history() FROM PUBLIC;
DO $acl$
BEGIN
  IF EXISTS (SELECT FROM pg_proc p, LATERAL aclexplode(p.proacl) a
             WHERE p.pronamespace='owner_transfer'::regnamespace AND a.grantee <> p.proowner)
  THEN RAISE EXCEPTION 'Unexpected transfer function privileges'; END IF;
END
$acl$;

-- Preserve the existing trigger identities, ownership, execution modes and
-- normal write paths. Only an INSERT issued by the installer can qualify.

CREATE OR REPLACE FUNCTION "public"."factor_releases_before_insert"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT'
     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) THEN
      RETURN NEW;
    END IF;
  END IF;
  -- A data-only restore (session_replication_role = replica, a setting only
  -- the owner can use — the same trust as disabling a trigger) re-inserts
  -- what was already accepted, withdrawn releases included: the load-time
  -- rules and the record's writers stand aside; every change-guard does not.
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  -- The ordinal and withdrawal reads below must see a release committed while
  -- this statement waited on the publisher's lock; a REPEATABLE READ or
  -- SERIALIZABLE snapshot would not.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA011',
      MESSAGE = 'load a factor release under READ COMMITTED: a stricter isolation level cannot see a concurrent load';
  END IF;
  IF NEW."status" = 'withdrawn' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA011',
      MESSAGE = 'a release cannot be loaded as withdrawn: withdrawal is the change a loaded release accepts';
  END IF;
  IF NEW."sealed_at" IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA011',
      MESSAGE = 'a release is loaded unsealed: its seal closes it once its rows are in, in the same transaction';
  END IF;
  NEW."created_at" := pg_catalog.now();
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tonyai.factor_release_publisher'),
    pg_catalog.hashtext(NEW."publisher"));
  IF EXISTS (
    SELECT 1 FROM "public"."factor_releases" r
     WHERE r."publisher" = NEW."publisher" AND r."ordinal" >= NEW."ordinal"
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA011',
      MESSAGE = format('release ordinal %s of %s does not exceed the publisher''s latest; an erratum is a new release with the next ordinal', NEW."ordinal", NEW."publisher");
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."factor_releases_record_event"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  r record;
  happened text;
  detail jsonb;
BEGIN
  IF TG_OP = 'INSERT'
     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) THEN
      RETURN NULL;
    END IF;
  END IF;
  -- It writes as the owner, so it answers for one table only: attached to
  -- any other, it would record whatever that table held.
  IF TG_RELID <> 'public.factor_releases'::pg_catalog.regclass THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA010',
      MESSAGE = 'factor_releases_record_event records public.factor_releases only';
  END IF;
  -- A data-only restore carries its own record; writing it again would
  -- attribute every restored load to the restoring role.
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  -- An authoritative release names who loaded it (a firm or role), not only
  -- the database role.
  IF TG_OP = 'INSERT' AND r."status" = 'authoritative'
     AND NULLIF(pg_catalog.current_setting('tonyai.actor', true), '') IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA011',
      MESSAGE = 'load an authoritative release with tonyai.actor set (SET LOCAL tonyai.actor = ''<firm or role>'')';
  END IF;
  -- Nested: an INSERT has no OLD to compare.
  IF TG_OP = 'INSERT' THEN
    happened := 'loaded';
  ELSIF TG_OP = 'DELETE' THEN
    happened := 'deleted';
  ELSIF NEW."sealed_at" IS DISTINCT FROM OLD."sealed_at" THEN
    happened := 'sealed';
    detail := pg_catalog.jsonb_build_object('sealed_at', NEW."sealed_at");
  ELSE
    happened := 'withdrawn';
    detail := pg_catalog.jsonb_build_object(
      'withdrawn_at', NEW."withdrawn_at", 'withdrawn_by', NEW."withdrawn_by", 'withdrawal_reason', NEW."withdrawal_reason");
  END IF;
  INSERT INTO "public"."factor_release_events"
    ("id", "release_id", "publisher", "edition", "release_status", "event", "detail", "db_role", "actor", "occurred_at")
  VALUES (
    gen_random_uuid(), r."id", r."publisher", r."edition", r."status", happened, detail,
    "public"."factor_release_events_actor_role"(),
    NULLIF(pg_catalog.current_setting('tonyai.actor', true), ''),
    -- The wall clock, not the transaction's start: a load's events order.
    pg_catalog.clock_timestamp()
  );
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."factor_rows_before_insert"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  restoring boolean := false;
  release_status text;
  release_edition text;
  release_sealed_at timestamptz;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  -- The status read below must see a withdrawal committed while this
  -- statement waited on the lock; a REPEATABLE READ or SERIALIZABLE snapshot
  -- would not.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA012',
      MESSAGE = 'load factor-library rows under READ COMMITTED: a stricter isolation level cannot see a concurrent withdrawal';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtext('tonyai.factor_release'), pg_catalog.hashtext(NEW."release_id"::text));
  SELECT r."status", r."edition", r."sealed_at" INTO release_status, release_edition, release_sealed_at
    FROM "public"."factor_releases" r WHERE r."id" = NEW."release_id";
  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA012',
      MESSAGE = format('release %s does not exist', NEW."release_id");
  END IF;
  -- When the row joined the library: the database's clock, never the loader's.
  IF session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    restoring := owner_transfer.installing(TG_RELID);
  END IF;
  IF NOT restoring THEN NEW."created_at" := pg_catalog.now(); END IF;
  -- Nested, not `AND`: PL/pgSQL evaluates an expression whole, and a
  -- conversion row has no `version` column to read.
  IF TG_TABLE_NAME = 'emission_factors' THEN
    IF NEW."version" IS DISTINCT FROM release_edition THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA012',
        MESSAGE = format('a factor''s version must be its release''s edition (%s)', release_edition);
    END IF;
  END IF;
  IF NOT restoring AND release_status = 'withdrawn' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA012',
      MESSAGE = format('release %s is withdrawn: nothing can be added to it', NEW."release_id");
  END IF;
  IF NOT restoring AND release_sealed_at IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA012',
      MESSAGE = format('release %s is sealed: nothing can be added to it — an erratum is a new release', NEW."release_id");
  END IF;
  -- Nested for the same reason: a parameter row has no `activity_type`.
  IF TG_TABLE_NAME <> 'factor_parameters' THEN
    IF release_status = 'authoritative' AND NEW."activity_type" = 'unspecified' THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA012',
        MESSAGE = format('an authoritative release cannot carry an unspecified activity type (%s, %s)', TG_TABLE_NAME, NEW."category");
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."factor_rows_record_event"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  touched int;
  recorded int;
BEGIN
  IF TG_OP = 'INSERT'
     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) THEN
      RETURN NULL;
    END IF;
  END IF;
  -- It writes as the owner, so it answers for the three row tables only.
  IF TG_RELID NOT IN ('public.emission_factors'::pg_catalog.regclass, 'public.unit_conversions'::pg_catalog.regclass, 'public.factor_parameters'::pg_catalog.regclass) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA010',
      MESSAGE = 'factor_rows_record_event records public.emission_factors, public.unit_conversions and public.factor_parameters only';
  END IF;
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.count(DISTINCT "release_id")::int INTO touched FROM new_rows;
  ELSE
    SELECT pg_catalog.count(DISTINCT "release_id")::int INTO touched FROM old_rows;
  END IF;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO "public"."factor_release_events"
      ("id", "release_id", "publisher", "edition", "release_status", "event", "table_name", "row_count", "db_role", "actor", "occurred_at")
    SELECT gen_random_uuid(), r."id", r."publisher", r."edition", r."status", 'rows_added', TG_TABLE_NAME, n."rows",
           "public"."factor_release_events_actor_role"(), NULLIF(pg_catalog.current_setting('tonyai.actor', true), ''),
           pg_catalog.clock_timestamp()
      FROM (SELECT "release_id", pg_catalog.count(*)::int AS "rows" FROM new_rows GROUP BY "release_id") n
      JOIN "public"."factor_releases" r ON r."id" = n."release_id";
  ELSE
    INSERT INTO "public"."factor_release_events"
      ("id", "release_id", "publisher", "edition", "release_status", "event", "table_name", "row_count", "db_role", "actor", "occurred_at")
    SELECT gen_random_uuid(), r."id", r."publisher", r."edition", r."status", 'rows_deleted', TG_TABLE_NAME, o."rows",
           "public"."factor_release_events_actor_role"(), NULLIF(pg_catalog.current_setting('tonyai.actor', true), ''),
           pg_catalog.clock_timestamp()
      FROM (SELECT "release_id", pg_catalog.count(*)::int AS "rows" FROM old_rows GROUP BY "release_id") o
      JOIN "public"."factor_releases" r ON r."id" = o."release_id";
  END IF;
  -- Every release the statement touched has its event, or the statement
  -- fails: a release deleted in the same statement (a data-modifying CTE)
  -- would otherwise drop its rows' event silently.
  GET DIAGNOSTICS recorded = ROW_COUNT;
  IF recorded <> touched THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA010',
      MESSAGE = format('%s rows of %s release(s) changed but %s could be recorded: delete a release''s rows before the release', TG_TABLE_NAME, touched, recorded);
  END IF;
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."factor_release_events_before_insert"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT'
     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF pg_catalog.pg_trigger_depth() < 2
     AND pg_catalog.current_setting('session_replication_role') <> 'replica' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA010',
      MESSAGE = 'factor_release_events is written by the factor library''s own triggers only';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."invitations_retired"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT'
     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = '55000',
    MESSAGE = 'invitations_retired: invitation generations are written by the API in invitation_issuances';
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."inventory_boundaries_frozen"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  changing CONSTANT text[] := ARRAY['decision', 'decided_by', 'decided_at', 'frozen_at'];
  stamped timestamptz;
BEGIN
  IF TG_OP = 'INSERT'
     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."frozen_at" IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA014',
        MESSAGE = format('inventory boundary %s is created unfrozen: a version freezes once its declarations are in', NEW."id");
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD."frozen_at" IS NOT NULL
       AND EXISTS (SELECT 1 FROM "public"."organisations" o WHERE o."id" = OLD."organisation_id") THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA014',
        MESSAGE = format('inventory boundary %s is frozen: it is deleted only with its organisation', OLD."id");
    END IF;
    RETURN OLD;
  END IF;
  IF OLD."frozen_at" IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA014',
      MESSAGE = format('inventory boundary %s is frozen: new facts make a new version', OLD."id");
  END IF;
  -- Every other column, a later migration's included, is the version's
  -- identity: compared as JSON minus the four that change (LP4-02's way).
  IF (pg_catalog.to_jsonb(NEW) - changing) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - changing) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA014',
      MESSAGE = format('inventory boundary %s keeps its organisation, year, version and author', OLD."id");
  END IF;
  IF NEW."frozen_at" IS NOT NULL THEN
    -- W8: in READ COMMITTED each statement below reads what is committed once
    -- this row's lock is held — every row writer's share lock released — so
    -- the copy names every row the version holds. A stricter snapshot, taken
    -- before that wait, misses a row committed meanwhile, with no
    -- serialization failure (its lock was a share lock), and freezes it
    -- unnamed (the review seats' finding, reproduced).
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA014',
        MESSAGE = format('inventory boundary %s freezes in a READ COMMITTED transaction of its own (W8), not at %s',
                         OLD."id", pg_catalog.current_setting('transaction_isolation'));
    END IF;
    -- The moment the freeze ran, not its transaction's start: the version
    -- may hold rows committed after that.
    stamped := pg_catalog.clock_timestamp();
    NEW."frozen_at" := stamped;
    IF NEW."decision" = 'confirmed' THEN
      NEW."decided_at" := stamped;
    END IF;
    -- W7: the names and geography the version is reported with, as they are
    -- now (the reports' own choice of name: trading, else legal). The copy
    -- updates every declared subsidiary, so the rows' guard checks each one's
    -- sites against its months once more, now: two writers who each passed it
    -- cannot freeze a site outside its subsidiary's months between them.
    UPDATE "public"."inventory_boundary_subsidiaries" bs
       SET "subsidiary_name" = COALESCE(NULLIF(s."trading_name", ''), s."legal_name"),
           "geography_code" = s."geography_code"
      FROM "public"."subsidiaries" s
     WHERE bs."boundary_id" = OLD."id"
       AND s."id" = bs."subsidiary_id";
    UPDATE "public"."inventory_boundary_sites" bl
       SET "location_name" = l."name",
           "geography_code" = l."geography_code"
      FROM "public"."locations" l
     WHERE bl."boundary_id" = OLD."id"
       AND l."id" = bl."location_id";
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."inventory_boundary_rows_frozen"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  boundary uuid;
  frozen timestamptz;
  restoring boolean := false;
  keys text[];
  declared_first integer;
  declared_last integer;
BEGIN
  keys := CASE TG_TABLE_NAME
    WHEN 'inventory_boundary_subsidiaries' THEN ARRAY['boundary_id', 'organisation_id', 'subsidiary_id']
    WHEN 'inventory_boundary_sites' THEN ARRAY['boundary_id', 'subsidiary_id', 'location_id']
    WHEN 'inventory_attribution_policies' THEN ARRAY['boundary_id', 'subsidiary_id', 'category']
    WHEN 'inventory_applicability_cells' THEN ARRAY['boundary_id', 'subsidiary_id', 'location_id', 'location_key', 'category']
    WHEN 'inventory_sources' THEN ARRAY['id', 'boundary_id', 'subsidiary_id', 'location_id', 'location_key']
  END;
  -- Fail closed: a table this function does not know is no row of a version.
  IF keys IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA014',
      MESSAGE = format('%s is not a table of an inventory boundary version', TG_TABLE_NAME);
  END IF;
  -- Written in READ COMMITTED only, as activity records are (TA003): the
  -- months rule reads the other table, and a stricter writer reads it in a
  -- snapshot taken before it waited on another writer's share lock — a site
  -- committed meanwhile stays unseen (Codex's B9 review, reproduced). Deletes
  -- read nothing of the sort.
  IF TG_OP <> 'DELETE' AND pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA014',
      MESSAGE = format('%s rows of an inventory boundary version are written in READ COMMITTED only, not %s',
                       TG_TABLE_NAME, pg_catalog.current_setting('transaction_isolation'));
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (SELECT pg_catalog.jsonb_object_agg(k, pg_catalog.to_jsonb(NEW) -> k) FROM pg_catalog.unnest(keys) AS k)
       IS DISTINCT FROM (SELECT pg_catalog.jsonb_object_agg(k, pg_catalog.to_jsonb(OLD) -> k) FROM pg_catalog.unnest(keys) AS k) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA014',
        MESSAGE = format('%s keeps its key in its inventory boundary version: delete the row and add another', TG_TABLE_NAME);
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    boundary := OLD."boundary_id";
  ELSE
    boundary := NEW."boundary_id";
  END IF;
  SELECT b."frozen_at" INTO frozen
    FROM "public"."inventory_boundaries" b
   WHERE b."id" = boundary
     FOR SHARE;
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT'
     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    restoring := owner_transfer.installing(TG_RELID);
  END IF;
  IF frozen IS NOT NULL AND NOT restoring THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA014',
      MESSAGE = format('inventory boundary %s is frozen: %s takes no change', boundary, TG_TABLE_NAME);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF TG_TABLE_NAME = 'inventory_boundary_sites' THEN
      -- Its subsidiary's months, read FOR SHARE: a writer narrowing them
      -- waits for this one, then sees this site and refuses (review round 2).
      SELECT bs."first_month", bs."last_month" INTO declared_first, declared_last
        FROM "public"."inventory_boundary_subsidiaries" bs
       WHERE bs."boundary_id" = NEW."boundary_id" AND bs."subsidiary_id" = NEW."subsidiary_id"
         FOR SHARE;
      IF FOUND AND (NEW."first_month" < declared_first OR NEW."last_month" > declared_last) THEN
        RAISE EXCEPTION USING
          ERRCODE = 'TA014',
          MESSAGE = format('site %s operates outside its subsidiary''s months in inventory boundary %s', NEW."location_id", boundary);
      END IF;
    ELSIF TG_TABLE_NAME = 'inventory_boundary_subsidiaries' AND TG_OP = 'UPDATE' THEN
      IF EXISTS (
        SELECT 1 FROM "public"."inventory_boundary_sites" bl
         WHERE bl."boundary_id" = NEW."boundary_id" AND bl."subsidiary_id" = NEW."subsidiary_id"
           AND (bl."first_month" < NEW."first_month" OR bl."last_month" > NEW."last_month")
      ) THEN
        RAISE EXCEPTION USING
          ERRCODE = 'TA014',
          MESSAGE = format('subsidiary %s has a site operating outside its months in inventory boundary %s', NEW."subsidiary_id", boundary);
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'inventory_boundary_subsidiaries' THEN
      IF NOT EXISTS (SELECT 1 FROM "public"."subsidiaries" s WHERE s."id" = OLD."subsidiary_id") THEN
        RAISE EXCEPTION USING
          ERRCODE = 'TA014',
          MESSAGE = format('subsidiary %s is declared in inventory boundary %s: remove it from the version first', OLD."subsidiary_id", boundary);
      END IF;
    ELSIF TG_TABLE_NAME = 'inventory_boundary_sites' THEN
      IF NOT EXISTS (SELECT 1 FROM "public"."locations" l WHERE l."id" = OLD."location_id") THEN
        RAISE EXCEPTION USING
          ERRCODE = 'TA014',
          MESSAGE = format('site %s is declared in inventory boundary %s: remove it from the version first', OLD."location_id", boundary);
      END IF;
    END IF;
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."inventory_boundary_subsidiaries_reportable"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  node_type_v text;
  control_v text;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."subsidiary_id" IS NOT DISTINCT FROM OLD."subsidiary_id" THEN
    RETURN NEW;
  END IF;
  SELECT s."node_type"::text, s."control"::text INTO node_type_v, control_v
    FROM "public"."subsidiaries" s
   WHERE s."id" = NEW."subsidiary_id"
     FOR SHARE;
  -- A previous version can name a company that has since become an associate.
  IF TG_OP = 'INSERT' AND control_v = 'associate' AND node_type_v <> 'sector_group'

     AND session_user = current_user AND pg_catalog.current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) AND EXISTS (
      SELECT FROM public.inventory_boundaries b JOIN public.inventory_boundaries newer
        ON newer.organisation_id=b.organisation_id AND newer.reporting_year=b.reporting_year
       AND newer.version>b.version WHERE b.id=NEW.boundary_id
    ) THEN RETURN NEW; END IF;
  END IF;
  IF node_type_v = 'sector_group' OR control_v = 'associate' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA022',
      MESSAGE = format('boundary_subsidiary_not_reportable: subsidiary %s (a %s %s) is outside the inventory boundary', NEW."subsidiary_id", control_v, node_type_v);
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION "public"."report_issuances_guard"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  dataset_year integer;
  dataset_canonicalization text;
  dataset_fingerprint text;
  dataset_referenced uuid[];
  dataset_selection text;
  doc jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "public"."organisations" o WHERE o."id" = OLD."organisation_id") THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA017',
        MESSAGE = format('report issuance %s is retained: it is deleted only with its organisation', OLD."id");
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA017',
      MESSAGE = format('report issuance %s is retained as issued: a correction is a new capture or issuance', OLD."id");
  END IF;
  -- A data-only restore writes what the dump holds (session_replication_role =
  -- replica, a setting only a privileged role may change), so a retained row,
  -- an all-excluded final from before this rule included, and its issued_at stay
  -- as they were (infra/runbooks/04-verify.md).
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  -- The database's clock, whatever the insert says.
  IF session_user <> current_user OR pg_catalog.current_setting('role') <> 'none'
     OR session_user::regrole <> (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID) THEN
    NEW."issued_at" := pg_catalog.now();
  ELSIF NOT owner_transfer.installing(TG_RELID) THEN
    NEW."issued_at" := pg_catalog.now();
  END IF;
  SELECT d."reporting_year", d."canonicalization", d."fingerprint_hex", d."referenced_subsidiary_ids", d."selection"
    INTO dataset_year, dataset_canonicalization, dataset_fingerprint, dataset_referenced, dataset_selection
  FROM "public"."report_datasets" d
  WHERE d."id" = NEW."dataset_id"
    AND d."organisation_id" = NEW."organisation_id";
  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA017',
      MESSAGE = format('report issuance %s issues a retained dataset of its own organisation only', NEW."id");
  END IF;
  -- The dataset's own identity and read rule; NULL on either side fails closed.
  IF (NEW."reporting_year" = dataset_year
      AND NEW."canonicalization" = dataset_canonicalization
      AND NEW."dataset_fingerprint_hex" = dataset_fingerprint
      AND pg_catalog.cardinality(NEW."referenced_subsidiary_ids") = pg_catalog.cardinality(dataset_referenced)
      AND NEW."referenced_subsidiary_ids" OPERATOR(pg_catalog.@>) dataset_referenced
      AND NEW."referenced_subsidiary_ids" OPERATOR(pg_catalog.<@) dataset_referenced) IS NOT TRUE THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA017',
      MESSAGE = format('report issuance %s: its columns and its dataset disagree', NEW."id");
  END IF;
  -- Every gap an object naming one of the contract's codes (a non-array is
  -- the CHECK's to refuse, after this trigger).
  IF EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_array_elements(
      CASE WHEN pg_catalog.jsonb_typeof(NEW."gaps") = 'array' THEN NEW."gaps" END
    ) AS g
    WHERE pg_catalog.jsonb_typeof(g) IS DISTINCT FROM 'object'
       OR (g->>'code') IS NULL
       OR (g->>'code') NOT IN ('filtered_extract', 'coverage_gap', 'unapproved_record', 'unlocked_period',
                               'non_authoritative_calculation', 'gwp_set_mismatch',
                               'no_included_obligation')
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA017',
      MESSAGE = format('report issuance %s: a gap names no issuance gap code', NEW."id");
  END IF;
  -- A final: of an inventory, its boundary confirmed, at least one included
  -- obligation — or, from dataset schema 5 (Phase 3, design D10), a counted
  -- Scope 1 or 2 record, which a tick holds with no named obligation — its
  -- coverage without a gap — as the dataset stored them. The API derives and
  -- refuses the rest (approval, locks, provenance, GWP sets); this holds the
  -- floor for every writer.
  IF NEW."status" = 'final' THEN
    doc := (SELECT d."content"::jsonb FROM "public"."report_datasets" d WHERE d."id" = NEW."dataset_id");
    IF (dataset_selection = 'inventory'
        AND doc->'boundary'->>'decision' = 'confirmed'
        AND (pg_catalog.jsonb_array_length(
              CASE WHEN pg_catalog.jsonb_typeof(doc->'coverage'->'obligations') = 'array' THEN doc->'coverage'->'obligations' END
            ) > 0
          OR (pg_catalog.jsonb_typeof(doc->'schemaVersion') = 'number'
            AND (doc->>'schemaVersion')::integer >= 5
            AND EXISTS (
              SELECT 1 FROM pg_catalog.jsonb_array_elements(
                CASE WHEN pg_catalog.jsonb_typeof(doc->'scopes') = 'array' THEN doc->'scopes' END
              ) AS s
              WHERE s->>'scope' IN ('1', '2')
                AND pg_catalog.jsonb_typeof(s->'countedRecordIds') = 'array'
                AND pg_catalog.jsonb_array_length(s->'countedRecordIds') > 0)))
        AND pg_catalog.jsonb_array_length(
              CASE WHEN pg_catalog.jsonb_typeof(doc->'coverage'->'gaps') = 'array' THEN doc->'coverage'->'gaps' END
            ) = 0) IS NOT TRUE THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA017',
        MESSAGE = format('report issuance %s: a final issues a confirmed inventory with an included obligation and without a coverage gap only', NEW."id");
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

COMMIT;
