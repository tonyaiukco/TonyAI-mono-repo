BEGIN;

CREATE OR REPLACE FUNCTION "public"."organisations_delete_owner_only"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user <> 'tonyai_organisation_deleter' AND session_user <>
     (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN
    RAISE EXCEPTION USING ERRCODE = 'TA004', MESSAGE = format('organisation %s is deleted by the database owner alone (the operator), not by %s', OLD.id, session_user);
  END IF;
  -- The staff routine also reaches this trigger after it has locked the tenant.
  -- Earlier releases retained review decisions as update transitions even
  -- when a rejected manual record was later deleted.
  IF current_user = 'tonyai_organisation_deleter' AND EXISTS (
    SELECT FROM public.audit_log
    WHERE organisation_id = OLD.id AND entity = 'activity_record' AND (
      (action = 'update' AND diff #>> '{transition,to}' IN ('approved', 'rejected'))
      OR EXISTS (
        SELECT FROM (VALUES (diff->'before'), (diff->'after')) AS snapshots(image)
        WHERE (jsonb_typeof(image #> '{calculation,factorId}') = 'string'
          AND image #>> '{calculation,factorId}' <> ''
          AND jsonb_typeof(image #> '{calculation,tCo2e}') = 'number')
          OR (action = 'reprice' AND jsonb_typeof(image->'tCo2e') = 'number')
      )
    )
  ) THEN
    RAISE EXCEPTION 'deletion_has_inventory';
  END IF;
  RETURN OLD;
END
$fn$;

-- Audit has deliberately no tenant FK. A durable review decision, including
-- one whose source record has since gone, serializes with tenant deletion.
CREATE OR REPLACE FUNCTION "public"."lock_review_audit_organisation"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- An owner replay may restore immutable history after the tenant has
  -- already been removed. Ordinary application writes still require a tenant.
  IF current_setting('session_replication_role') = 'replica'
    AND session_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF NEW.organisation_id IS NULL OR (
    (NEW.entity IN ('activity_record', 'fuel_batch') AND NEW.action IN ('approve', 'self_approve', 'reject'))
    OR (NEW.entity = 'activity_record' AND NEW.action = 'update' AND NEW.diff #>> '{transition,to}' IN ('approved', 'rejected'))
    OR (NEW.entity = 'activity_record' AND EXISTS (
      SELECT FROM (VALUES (NEW.diff->'before'), (NEW.diff->'after')) AS snapshots(image)
      WHERE (jsonb_typeof(image #> '{calculation,factorId}') = 'string'
        AND image #>> '{calculation,factorId}' <> ''
        AND jsonb_typeof(image #> '{calculation,tCo2e}') = 'number')
        OR (NEW.action = 'reprice' AND jsonb_typeof(image->'tCo2e') = 'number')
    ))
  ) IS NOT TRUE THEN
    RETURN NEW;
  END IF;
  PERFORM FROM public.organisations WHERE id = NEW.organisation_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Retained inventory evidence requires a live organisation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMIT;
