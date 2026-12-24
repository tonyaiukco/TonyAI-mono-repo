-- Extend the owner-only first load. Keep normal trigger paths, ownership,
-- grants, trigger modes and every historical row unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION owner_transfer.install_history() RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  library CONSTANT text[] := ARRAY['factor_releases','emission_factors','unit_conversions',
                                   'factor_parameters','factor_release_events'];
  relations CONSTANT text[] := library || ARRAY['invitations','reviewed_notices','inventory_boundaries',
    'inventory_boundary_subsidiaries','inventory_boundary_sites','inventory_attribution_policies',
    'inventory_applicability_cells','inventory_sources','report_datasets','report_issuances',
    'activity_records'];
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

CREATE OR REPLACE FUNCTION "public"."activity_records_fuel_batch_step"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  batch_id uuid;
  declared text;
  probe "public"."activity_records";
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    batch_id := NEW."fuel_batch_id";
  ELSIF TG_OP = 'UPDATE' THEN
    batch_id := COALESCE(OLD."fuel_batch_id", NEW."fuel_batch_id");
  ELSE
    batch_id := OLD."fuel_batch_id";
  END IF;
  IF batch_id IS NULL THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  -- A bulk upload names its company on the batch. Only the direct owner
  -- loading authenticated staging into an unused destination may retain it.
  -- Runtime roles have no access to the private installer schema.
  IF TG_OP = 'INSERT' AND current_user = session_user AND current_setting('role') = 'none'
     AND session_user::regrole = (SELECT relowner FROM pg_class WHERE oid=TG_RELID) THEN
    IF owner_transfer.installing(TG_RELID) THEN
      IF NEW.import_batch_id IS NOT NULL OR NOT EXISTS (
        SELECT FROM public.fuel_batches b
        JOIN public.import_batches i ON i.id=b.import_batch_id AND i.organisation_id=b.organisation_id
        WHERE b.id=batch_id AND b.source='bulk' AND i.source='bulk' AND i.state='sent'
          AND b.subsidiary_id=NEW.subsidiary_id AND b.category=NEW.category AND i.category=b.category
          AND b.location_id IS NOT DISTINCT FROM NEW.location_id
          AND b.reported_by_subsidiary_id IS NOT DISTINCT FROM NEW.reported_by_subsidiary_id
      ) THEN
        RAISE EXCEPTION USING ERRCODE='TA029', MESSAGE='Unmatched bulk activity history';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  declared := pg_catalog.current_setting('tonyai.fuel_batch_step', true);
  IF declared IS NOT NULL
     AND declared = batch_id::text || ':' || pg_catalog.pg_current_xact_id()::text THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    probe := NEW;
    IF OLD."status" <> 'voided' AND NEW."status" = 'voided' THEN
      probe."status" := OLD."status";
      probe."void_reason" := OLD."void_reason";
      probe."voided_by" := OLD."voided_by";
      probe."voided_at" := OLD."voided_at";
      probe."updated_at" := OLD."updated_at";
      IF probe IS NOT DISTINCT FROM OLD THEN
        RETURN NEW;
      END IF;
    ELSIF (OLD."status" = 'approved' AND NEW."status" = 'locked')
       OR (OLD."status" = 'locked' AND NEW."status" = 'approved') THEN
      probe."status" := OLD."status";
      probe."updated_at" := OLD."updated_at";
      IF probe IS NOT DISTINCT FROM OLD THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = 'TA029',
    MESSAGE = format('record_in_batch: a record of fuel batch %s is written only by a step of that batch (%s)',
      batch_id, lower(TG_OP));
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
  installing boolean := false;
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
  ELSE
    installing := owner_transfer.installing(TG_RELID);
    IF NOT installing THEN NEW."issued_at" := pg_catalog.now(); END IF;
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
        -- A schema-2 final could predate the included-obligation rule.
        -- Never use the destination migration time as the source cutoff.
        AND ((installing AND NEW.issued_at < timestamptz '2026-11-09 00:00:00+00'
              AND doc->'schemaVersion' = '2'::jsonb
              AND doc->'coverage'->'obligations' = '[]'::jsonb
              AND NEW.gaps::jsonb = '[]'::jsonb
              AND EXISTS (SELECT FROM public.report_datasets d WHERE d.id=NEW.dataset_id
                          AND d.schema_version=2 AND d.captured_at <= NEW.issued_at))
          OR pg_catalog.jsonb_array_length(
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
