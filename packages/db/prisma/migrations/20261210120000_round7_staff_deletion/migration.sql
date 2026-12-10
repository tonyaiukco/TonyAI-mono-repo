BEGIN;

-- Roles are cluster-wide, including when replaying the chain in a shadow DB.
DO $role$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_organisation_deleter') THEN
    CREATE ROLE tonyai_organisation_deleter NOLOGIN NOINHERIT;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_organisation_deleter'
             AND (rolcanlogin OR rolinherit OR rolbypassrls OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication))
     OR EXISTS (SELECT FROM pg_auth_members WHERE member = 'tonyai_organisation_deleter'::regrole)
     OR EXISTS (SELECT FROM pg_auth_members WHERE roleid = 'tonyai_organisation_deleter'::regrole
                -- PostgreSQL 16+ can grant the non-superuser creator ADMIN
                -- without the right to SET or inherit the newly created role.
                AND NOT (member = (SELECT relowner FROM pg_class WHERE oid = 'public.organisations'::regclass)
                         AND admin_option AND NOT inherit_option AND NOT set_option)) THEN
    RAISE EXCEPTION 'Invalid organisation deletion role privileges';
  END IF;
END
$role$;

-- The migration owner needs SET permission only for the ownership transfer.
-- Superuser migrations already have it. Use a quoted, concrete role name
-- for managed PostgreSQL role administration.
DO $membership$
BEGIN
  IF NOT pg_has_role(current_user, 'tonyai_organisation_deleter', 'SET') THEN
    EXECUTE format('GRANT tonyai_organisation_deleter TO %I WITH SET TRUE, INHERIT FALSE', current_user);
  END IF;
END
$membership$;
GRANT USAGE, CREATE ON SCHEMA public TO tonyai_organisation_deleter;

-- The login check remains authoritative on ordinary statements. The single
-- SECURITY DEFINER entry point below runs with this non-login effective role.
CREATE OR REPLACE FUNCTION "public"."organisations_delete_owner_only"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user <> 'tonyai_organisation_deleter' AND session_user <>
     (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN
    RAISE EXCEPTION USING ERRCODE = 'TA004', MESSAGE = format('organisation %s is deleted by the database owner alone (the operator), not by %s', OLD.id, session_user);
  END IF;
  RETURN OLD;
END
$fn$;

-- Audit has deliberately no tenant FK. A durable review decision, including
-- one whose source record has since gone, serializes with tenant deletion.
CREATE FUNCTION "public"."lock_review_audit_organisation"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- An owner replay may restore immutable history after the tenant has
  -- already been removed. Ordinary application writes still require a tenant.
  IF current_setting('session_replication_role') = 'replica'
    AND session_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF NEW.organisation_id IS NULL OR NEW.action NOT IN ('approve','self_approve','reject')
    OR NEW.entity NOT IN ('activity_record','fuel_batch') THEN
    RETURN NEW;
  END IF;
  PERFORM FROM public.organisations WHERE id = NEW.organisation_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Review decision requires a live organisation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER lock_review_audit_organisation BEFORE INSERT ON public.audit_log
FOR EACH ROW
EXECUTE FUNCTION public.lock_review_audit_organisation();
ALTER TABLE public.audit_log ENABLE ALWAYS TRIGGER lock_review_audit_organisation;
REVOKE ALL ON FUNCTION public.lock_review_audit_organisation() FROM PUBLIC;

-- RLS also applies to the routine owner. Grants bound each table operation.
DO $policies$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['profiles','platform_staff','organisations','subsidiaries','activity_records',
    'fuel_batches','import_batches','evidence','review_assignments','report_datasets','report_issuances',
    'reporting_year_closures','audit_log','storage_intents','subsidiary_logos','platform_organisation_events',
    'fuel_accounts','boundary_declarations','user_subsidiary_access','issued_organisation_ids']
  LOOP
    EXECUTE format('CREATE POLICY staff_delete_routine ON public.%I TO tonyai_organisation_deleter USING (true) WITH CHECK (true)', target);
  END LOOP;
END
$policies$;

GRANT SELECT ON public.profiles, public.platform_staff, public.organisations, public.subsidiaries,
  public.activity_records, public.fuel_batches, public.import_batches, public.evidence, public.review_assignments,
  public.report_datasets, public.report_issuances, public.reporting_year_closures, public.audit_log,
  public.subsidiary_logos, public.fuel_accounts, public.boundary_declarations, public.user_subsidiary_access,
  public.issued_organisation_ids TO tonyai_organisation_deleter;
-- Row-level locks require an UPDATE grant on at least one column.
GRANT UPDATE (id) ON public.profiles, public.organisations, public.subsidiaries TO tonyai_organisation_deleter;
GRANT UPDATE (user_id) ON public.platform_staff TO tonyai_organisation_deleter;
GRANT UPDATE (subsidiary_id) ON public.subsidiary_logos TO tonyai_organisation_deleter;
GRANT INSERT (id, kind, bucket, object_path, reason, organisation_id, subsidiary_id),
  SELECT (bucket, object_path, kind), UPDATE (claimed_until, next_attempt_at)
  ON public.storage_intents TO tonyai_organisation_deleter;
GRANT INSERT ON public.audit_log, public.platform_organisation_events TO tonyai_organisation_deleter;
GRANT DELETE ON public.organisations, public.fuel_accounts, public.boundary_declarations,
  public.user_subsidiary_access TO tonyai_organisation_deleter;

CREATE FUNCTION public.delete_setup_organisation(p_actor_id uuid, p_organisation_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  event_name text;
  previous_actor text := current_setting('tonyai.actor_id', true);
BEGIN
  -- Each post-lock statement must see transactions that committed while this
  -- routine waited, including a company that just acquired a protected item.
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '25000', MESSAGE = 'Staff deletion requires READ COMMITTED';
  END IF;
  PERFORM FROM public.platform_staff s JOIN public.profiles p ON p.id = s.user_id
    WHERE s.user_id = p_actor_id AND p.disabled_at IS NULL FOR SHARE OF s, p;
  IF NOT FOUND THEN RAISE EXCEPTION 'staff_required'; END IF;

  SELECT legal_name INTO event_name FROM public.organisations WHERE id = p_organisation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'organisation_not_found'; END IF;
  IF NOT EXISTS (SELECT FROM public.issued_organisation_ids WHERE id = p_organisation_id) THEN
    RAISE EXCEPTION 'Missing permanent organisation ID reservation';
  END IF;
  PERFORM FROM public.subsidiaries WHERE organisation_id = p_organisation_id ORDER BY id FOR UPDATE;
  PERFORM FROM public.subsidiary_logos l JOIN public.subsidiaries s ON s.id = l.subsidiary_id
    WHERE s.organisation_id = p_organisation_id ORDER BY s.id FOR UPDATE OF l;

  IF EXISTS (SELECT FROM public.activity_records a JOIN public.subsidiaries s ON s.id = a.subsidiary_id WHERE s.organisation_id = p_organisation_id)
    OR EXISTS (SELECT FROM public.evidence e JOIN public.subsidiaries s ON s.id = e.subsidiary_id WHERE s.organisation_id = p_organisation_id)
    OR EXISTS (SELECT FROM public.fuel_batches WHERE organisation_id = p_organisation_id)
    OR EXISTS (SELECT FROM public.import_batches WHERE organisation_id = p_organisation_id)
    OR EXISTS (SELECT FROM public.review_assignments WHERE organisation_id = p_organisation_id)
    OR EXISTS (SELECT FROM public.audit_log WHERE organisation_id = p_organisation_id
               AND entity IN ('activity_record','fuel_batch') AND action IN ('approve','self_approve','reject'))
    OR EXISTS (SELECT FROM public.report_datasets WHERE organisation_id = p_organisation_id)
    OR EXISTS (SELECT FROM public.report_issuances WHERE organisation_id = p_organisation_id)
    OR EXISTS (SELECT FROM public.reporting_year_closures WHERE organisation_id = p_organisation_id AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'deletion_has_inventory';
  END IF;

  INSERT INTO public.storage_intents(id, kind, bucket, object_path, reason, organisation_id, subsidiary_id)
    SELECT gen_random_uuid(), 'delete', 'company-logos', l.storage_path, 'logo.company_deleted', p_organisation_id, s.id
      FROM public.subsidiary_logos l JOIN public.subsidiaries s ON s.id = l.subsidiary_id
     WHERE s.organisation_id = p_organisation_id
    ON CONFLICT (bucket, object_path) DO UPDATE
      SET claimed_until = NULL, next_attempt_at = now()
      WHERE storage_intents.kind = 'delete';
  DELETE FROM public.boundary_declarations WHERE organisation_id = p_organisation_id;
  DELETE FROM public.fuel_accounts WHERE organisation_id = p_organisation_id;

  -- Capture exactly the rows this transaction withdrew. The access-removal
  -- trigger also sees the staff actor while it writes its restoration record.
  PERFORM set_config('tonyai.actor_id', p_actor_id::text, true);
  WITH removed AS (
    DELETE FROM public.user_subsidiary_access WHERE organisation_id = p_organisation_id
    RETURNING user_id, subsidiary_id, kind, categories
  )
  INSERT INTO public.audit_log(id, user_id, organisation_id, action, entity, entity_id, diff)
    SELECT gen_random_uuid(), p_actor_id, p_organisation_id, 'delete', 'subsidiary_access', user_id::text,
           jsonb_build_object('subsidiaryId', subsidiary_id, 'reason', 'organisation deleted')
           || CASE WHEN kind = 'central_reporter'
                   THEN jsonb_build_object('kind', kind, 'categories', ARRAY(SELECT c FROM unnest(categories) c ORDER BY c))
                   ELSE '{}'::jsonb END
      FROM removed;
  PERFORM set_config('tonyai.actor_id', coalesce(previous_actor, ''), true);

  INSERT INTO public.audit_log(id, user_id, organisation_id, action, entity, entity_id)
    VALUES (gen_random_uuid(), p_actor_id, p_organisation_id, 'delete', 'organisation', p_organisation_id::text);
  INSERT INTO public.platform_organisation_events(id, actor_id, organisation_id, organisation_name, action)
    VALUES (gen_random_uuid(), p_actor_id, p_organisation_id, event_name, 'delete');
  DELETE FROM public.organisations WHERE id = p_organisation_id;
END
$fn$;

REVOKE ALL ON FUNCTION public.delete_setup_organisation(uuid,uuid) FROM PUBLIC;
DO $acl$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.lock_review_audit_organisation(), public.delete_setup_organisation(uuid,uuid)
      FROM anon, authenticated, service_role;
  END IF;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.delete_setup_organisation(uuid,uuid) TO tonyai_runtime;
ALTER FUNCTION public.delete_setup_organisation(uuid,uuid) OWNER TO tonyai_organisation_deleter;
REVOKE CREATE ON SCHEMA public FROM tonyai_organisation_deleter;
DO $membership$
BEGIN
  IF EXISTS (SELECT FROM pg_auth_members
             WHERE roleid = 'tonyai_organisation_deleter'::regrole AND member = current_user::regrole AND set_option) THEN
    EXECUTE format('REVOKE tonyai_organisation_deleter FROM %I', current_user);
  END IF;
END
$membership$;

COMMIT;
