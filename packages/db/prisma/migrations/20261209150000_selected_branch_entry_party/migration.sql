BEGIN;

CREATE OR REPLACE FUNCTION "public"."activity_records_reporting_entity"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  company_role text;
  has_grant boolean;
  computed text;
  selected_root uuid;
  owner_org uuid;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."entry_party" IS DISTINCT FROM OLD."entry_party" THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA025',
        MESSAGE = format('entry_party_fixed: record %s keeps the entry party it was stored with (%s)',
          OLD."id", COALESCE(OLD."entry_party", 'none'));
    END IF;
    IF NEW."subsidiary_id" IS NOT DISTINCT FROM OLD."subsidiary_id"
       AND NEW."reported_by_subsidiary_id" IS NOT DISTINCT FROM OLD."reported_by_subsidiary_id" THEN
      RETURN NEW;
    END IF;
    IF NEW."subsidiary_id" IS DISTINCT FROM OLD."subsidiary_id"
       OR (NEW."reported_by_subsidiary_id" IS DISTINCT FROM OLD."reported_by_subsidiary_id"
           AND NEW."reported_by_subsidiary_id" IS DISTINCT FROM COALESCE(OLD."reported_by_subsidiary_id", OLD."subsidiary_id")) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA025',
        MESSAGE = format('reporting_entity_fixed: record %s keeps its company and the reporting entity it was stored with (%s)',
          OLD."id", COALESCE(OLD."reported_by_subsidiary_id", OLD."subsidiary_id"));
    END IF;
    -- The same effective entity, spelt the stored way.
    NEW."reported_by_subsidiary_id" := OLD."reported_by_subsidiary_id";
    RETURN NEW;
  END IF;

  -- Only a new writer supplies this per-row selector. It is consumed before
  -- CHECK constraints, TA026 and RETURNING see the canonical stored party.
  IF starts_with(NEW.entry_party, 'super-admin-root:') THEN
    IF NEW.entry_party !~ '^super-admin-root:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$' THEN
      RAISE EXCEPTION USING ERRCODE = 'TA025', MESSAGE = 'entry_party_mismatch: invalid company membership';
    END IF;
    selected_root := split_part(NEW.entry_party, ':', 2)::uuid;
    SELECT s.organisation_id INTO owner_org FROM public.subsidiaries s WHERE s.id = NEW.subsidiary_id;

    -- TA018 takes the exclusive side before changing an edge. Do not wait
    -- behind a move after earlier record triggers have locked the target.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'TA025', MESSAGE = 'branch entry requires READ COMMITTED';
    END IF;
    IF NOT pg_try_advisory_xact_lock_shared(hashtext('tonyai.subsidiary_tree'), hashtext(owner_org::text)) THEN
      RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'company hierarchy is changing; retry the transaction';
    END IF;
    PERFORM 1
      FROM public.user_subsidiary_access a
      JOIN public.organisation_memberships m ON m.profile_id = a.user_id AND m.organisation_id = a.organisation_id
      JOIN public.profiles p ON p.id = m.profile_id
      JOIN public.organisations o ON o.id = m.organisation_id
     WHERE a.user_id = NEW.created_by AND a.organisation_id = owner_org
       AND a.subsidiary_id = selected_root AND a.kind = 'assigned' AND a.role = 'super_admin'
       AND m.accepted_at IS NOT NULL AND m.removed_at IS NULL AND p.disabled_at IS NULL AND o.offboarded_at IS NULL
       AND NEW.subsidiary_id IN (SELECT * FROM public.company_branch(owner_org, selected_root))
       FOR SHARE OF p, m, o, a;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'TA025', MESSAGE = 'entry_party_mismatch: company membership cannot author this record';
    END IF;
    NEW.entry_party := NULL;
  ELSE
    SELECT u."role"::text INTO company_role
      FROM "public"."user_subsidiary_access" u
     WHERE u."user_id" = NEW."created_by"
       AND u."subsidiary_id" = NEW."subsidiary_id"
       AND u."kind" = 'assigned'
       FOR SHARE;
    SELECT true INTO has_grant
      FROM "public"."user_subsidiary_access" u
     WHERE u."user_id" = NEW."created_by"
       AND u."subsidiary_id" = NEW."subsidiary_id"
       AND u."kind" = 'central_reporter'
       FOR SHARE;
    has_grant := COALESCE(has_grant, false);

    IF company_role IS NULL AND has_grant THEN
      computed := 'central_reporter';
    ELSIF company_role IS NOT NULL AND has_grant AND NEW."entry_party" = 'central_reporter' THEN
      computed := 'central_reporter';
    ELSIF company_role = 'standard_user' THEN
      computed := 'company_user';
    ELSE
      computed := NULL;
    END IF;

    IF NEW."entry_party" IS NOT NULL AND NEW."entry_party" IS DISTINCT FROM computed THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA025',
        MESSAGE = format('entry_party_mismatch: a record for subsidiary %s by %s is entered as %s, not the supplied %s',
          NEW."subsidiary_id", NEW."created_by", COALESCE(computed, 'no party'), NEW."entry_party");
    END IF;
    NEW."entry_party" := computed;
  END IF;

  IF NEW."reported_by_subsidiary_id" IS NOT NULL
     AND NEW."reported_by_subsidiary_id" IS DISTINCT FROM NEW."subsidiary_id" THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA025',
      MESSAGE = format('reporting_entity_mismatch: a record for subsidiary %s names no other reporting company, not the supplied %s',
        NEW."subsidiary_id", NEW."reported_by_subsidiary_id");
  END IF;
  NEW."reported_by_subsidiary_id" := NULL;
  RETURN NEW;
END
$fn$;

COMMIT;
