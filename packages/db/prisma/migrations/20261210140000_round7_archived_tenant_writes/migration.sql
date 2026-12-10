BEGIN;

-- Only lifecycle transitions advance the version of the permanent identity
-- reservation. Tenant writers lock it without contending on ordinary edits to
-- the organisation, including renames during a repeatable-read report capture.
CREATE FUNCTION "public"."guard_archived_tenant_write"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  old_org uuid;
  new_org uuid;
  old_explicit_org uuid;
  new_explicit_org uuid;
  found_new_org boolean := false;
  found_explicit_org boolean := false;
  old_company uuid;
  new_company uuid;
  company record;
  tenant_id uuid;
  tenant_archived_at timestamptz;
BEGIN
  -- Owner data-only restores replay rows in dump order, including immutable
  -- history from organisations that no longer exist.
  IF current_setting('session_replication_role') = 'replica'
     AND session_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_TABLE_NAME = 'organisations' THEN
    -- UPDATE already holds this tuple's exclusive writer lock. The separate
    -- archive transition guard restricts which effective roles may change
    -- archived_at. Restoring must not carry unrelated business changes.
    IF TG_OP = 'UPDATE' THEN
      IF OLD.archived_at IS NOT NULL AND (NEW.archived_at IS NOT NULL OR
         (to_jsonb(NEW) - 'archived_at' - 'updated_at') <> (to_jsonb(OLD) - 'archived_at' - 'updated_at')) THEN
        RAISE EXCEPTION USING ERRCODE = 'TA036', MESSAGE = 'organisation_archived';
      END IF;
      IF NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
        -- A new MVCC version, even when the id itself is unchanged. A
        -- repeatable reader with a pre-transition snapshot must retry.
        UPDATE public.issued_organisation_ids SET id = id WHERE id = NEW.id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Missing permanent organisation ID reservation'; END IF;
      END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN
      -- A pre-deletion repeatable-read snapshot must not authorise a late
      -- upload for a tenant whose active row only survives in that snapshot.
      UPDATE public.issued_organisation_ids SET id = id WHERE id = OLD.id;
    END IF;
    -- INSERT creates the tenant and DELETE has the independent owner gate.
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_TABLE_NAME = 'profiles' AND TG_OP = 'UPDATE' THEN
    -- Language, credentials, notice receipt and Auth bookkeeping belong to
    -- the identity. The tenant role/home mirror remains a tenant mutation.
    IF NEW.organisation_id IS NOT DISTINCT FROM OLD.organisation_id AND NEW.role = OLD.role THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'storage_intents' THEN
    -- A write starts with a durable upload intent, then rechecks archive in
    -- the transaction that adopts the bytes into a tenant row. The sweeper
    -- must still be able to clean up or retry already-scheduled effects.
    IF TG_OP = 'DELETE' OR NEW.kind = 'delete' THEN RETURN COALESCE(NEW, OLD); END IF;
    IF TG_OP = 'UPDATE' AND OLD.kind = 'upload' AND NEW.bucket = OLD.bucket
       AND NEW.object_path = OLD.object_path AND NEW.organisation_id IS NOT DISTINCT FROM OLD.organisation_id
       AND NEW.subsidiary_id IS NOT DISTINCT FROM OLD.subsidiary_id THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'audit_log' AND TG_OP = 'INSERT' THEN
    -- Existing identity flows append to the caller's own history. Reading
    -- an existing report may also produce a generation audit. Inserts into
    -- tenant tables behind capture, issuance or invitation remain guarded.
    IF (NEW.entity = 'report' AND NEW.action = 'generate') OR
       (NEW.entity_id = NEW.user_id::text AND (
         (NEW.entity = 'consent' AND NEW.action = 'create') OR
         (NEW.entity = 'profile' AND (NEW.action = 'password_set' OR
           (NEW.action = 'update' AND jsonb_typeof(NEW.diff->'before') = 'object'
            AND jsonb_typeof(NEW.diff->'after') = 'object'
            AND (NEW.diff->'before') - 'language' = '{}'::jsonb
            AND (NEW.diff->'after') - 'language' = '{}'::jsonb))))) THEN
      RETURN NEW;
    END IF;
  END IF;

  IF TG_TABLE_NAME IN ('storage_intents', 'locations', 'activity_records', 'evidence', 'evidence_readings', 'activity_record_evidence',
      'period_locks', 'targets', 'subsidiary_denominators', 'subsidiary_logos', 'inventory_boundary_sites',
      'inventory_attribution_policies', 'inventory_applicability_cells', 'inventory_sources') THEN
    IF TG_TABLE_NAME = 'storage_intents' THEN
      old_explicit_org := OLD.organisation_id;
      new_explicit_org := NEW.organisation_id;
    END IF;
    old_company := OLD.subsidiary_id;
    new_company := NEW.subsidiary_id;
    FOR company IN SELECT id, organisation_id FROM public.subsidiaries
         WHERE id IN (old_company, new_company) ORDER BY id FOR SHARE LOOP
      IF company.id = old_company THEN old_org := company.organisation_id; END IF;
      IF company.id = new_company THEN new_org := company.organisation_id; END IF;
    END LOOP;
    IF new_company IS NOT NULL AND new_org IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Tenant write requires an existing company';
    END IF;
  ELSE
    old_org := OLD.organisation_id;
    new_org := NEW.organisation_id;
  END IF;

  FOR tenant_id IN SELECT id FROM public.issued_organisation_ids
      WHERE id IN (old_org, new_org, old_explicit_org, new_explicit_org) ORDER BY id FOR SHARE LOOP
    -- A separate statement sees the committed transition after a lock wait
    -- at READ COMMITTED. Retired IDs may still own audit and cleanup rows.
    SELECT archived_at INTO tenant_archived_at FROM public.organisations WHERE id = tenant_id;
    IF FOUND THEN
      IF tenant_id = new_org THEN found_new_org := true; END IF;
      IF tenant_id = new_explicit_org THEN found_explicit_org := true; END IF;
    END IF;
    IF tenant_archived_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'TA036', MESSAGE = 'organisation_archived';
    END IF;
  END LOOP;
  -- Inserts with an FK wait for a concurrent parent insertion. A tenant
  -- write must already have inspected and locked the new parent, never
  -- rely on an FK that will only resolve after this trigger has returned.
  IF new_org IS NOT NULL AND NOT found_new_org THEN
    -- Historical audit rows can legitimately outlive their tenant.
    IF TG_TABLE_NAME <> 'audit_log' THEN
      RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Tenant write requires an existing organisation';
    END IF;
  END IF;
  IF new_explicit_org IS NOT NULL AND NOT found_explicit_org THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Tenant upload requires an existing organisation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$fn$;

REVOKE ALL ON FUNCTION public.guard_archived_tenant_write() FROM PUBLIC;
DO $acl$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.guard_archived_tenant_write() FROM anon, authenticated, service_role;
  END IF;
END
$acl$;

DO $tables$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'organisations', 'profiles', 'subsidiaries', 'locations', 'activity_records', 'import_batches', 'evidence',
    'subsidiary_logos', 'evidence_readings', 'activity_record_evidence', 'period_locks', 'targets',
    'subsidiary_denominators', 'network_gas_compositions', 'user_subsidiary_access', 'audit_log', 'storage_intents',
    'inventory_boundaries', 'inventory_boundary_subsidiaries', 'inventory_boundary_sites', 'inventory_attribution_policies',
    'inventory_applicability_cells', 'inventory_sources', 'report_datasets', 'report_issuances', 'fuel_accounts',
    'fuel_batches', 'fuel_dedupe_keys', 'fuel_rows', 'bulk_rows', 'bulk_mappings', 'membership_notices',
    'organisation_memberships', 'membership_access_removals', 'invitation_issuances', 'review_assignments',
    'boundary_declarations', 'boundary_declaration_entities', 'boundary_declaration_policies', 'boundary_declaration_cells',
    'boundary_declaration_sources', 'reporting_year_closures', 'reporting_year_closure_exclusions',
    'reporting_year_revisions', 'chart_sector_colours'
  ] LOOP
    -- AFTER ensures native RLS WITH CHECK has admitted this row before the
    -- definer examines the tenant. A refusal rolls back the whole statement.
    EXECUTE format('CREATE TRIGGER guard_archived_tenant_write AFTER INSERT OR UPDATE OR DELETE ON public.%I
        FOR EACH ROW EXECUTE FUNCTION public.guard_archived_tenant_write()', target);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER guard_archived_tenant_write', target);
  END LOOP;
END
$tables$;

-- Revise the already-owned function as its restricted owner. Schema CREATE
-- and SET are temporary; the final role has no DDL or client membership.
GRANT UPDATE (archived_at) ON public.organisations TO tonyai_organisation_deleter;
GRANT CREATE ON SCHEMA public TO tonyai_organisation_deleter;
CREATE TEMPORARY TABLE round7_deleter_prior_membership ON COMMIT DROP AS
  SELECT admin_option, inherit_option, set_option FROM pg_auth_members
  WHERE roleid = 'tonyai_organisation_deleter'::regrole AND member = current_user::regrole
    AND grantor = current_user::regrole;
DO $membership$
BEGIN
  IF NOT pg_has_role(current_user, 'tonyai_organisation_deleter', 'SET') THEN
    EXECUTE format('GRANT tonyai_organisation_deleter TO %I WITH SET TRUE, INHERIT FALSE', current_user);
  END IF;
END
$membership$;

SET LOCAL ROLE tonyai_organisation_deleter;
CREATE OR REPLACE FUNCTION public.delete_setup_organisation(p_actor_id uuid, p_organisation_id uuid) RETURNS void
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

  -- A writer may already hold an FK or company lock when its AFTER trigger
  -- reaches the lifecycle fence. If so, release the fence through a retry.
  PERFORM public.lock_organisation_lifecycle(p_organisation_id);
  SELECT legal_name INTO event_name FROM public.organisations WHERE id = p_organisation_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'organisation_not_found'; END IF;
  IF NOT EXISTS (SELECT FROM public.issued_organisation_ids WHERE id = p_organisation_id) THEN
    RAISE EXCEPTION 'Missing permanent organisation ID reservation';
  END IF;
  PERFORM FROM public.subsidiaries WHERE organisation_id = p_organisation_id ORDER BY id FOR UPDATE NOWAIT;
  PERFORM FROM public.subsidiary_logos l JOIN public.subsidiaries s ON s.id = l.subsidiary_id
    WHERE s.organisation_id = p_organisation_id ORDER BY s.id FOR UPDATE OF l NOWAIT;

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

  -- Child-row cleanup and the triggers it invokes apply the archive write
  -- guard as well. Clear the marker only inside this validated deletion;
  -- the FOR UPDATE lock prevents any other transaction from seeing this
  -- intermediate state. Failure restores the archive together with its data.
  UPDATE public.organisations SET archived_at = NULL
   WHERE id = p_organisation_id AND archived_at IS NOT NULL;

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
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
  RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'Organisation deletion conflicted with a concurrent write';
END
$fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM tonyai_organisation_deleter;
DO $membership$
BEGIN
  IF EXISTS (SELECT FROM pg_temp.round7_deleter_prior_membership WHERE NOT set_option)
     AND EXISTS (SELECT FROM pg_auth_members WHERE roleid = 'tonyai_organisation_deleter'::regrole
          AND member = current_user::regrole AND grantor = current_user::regrole AND set_option) THEN
    EXECUTE format('REVOKE SET OPTION FOR tonyai_organisation_deleter FROM %I', current_user);
  ELSIF NOT EXISTS (SELECT FROM pg_temp.round7_deleter_prior_membership)
     AND EXISTS (SELECT FROM pg_auth_members WHERE roleid = 'tonyai_organisation_deleter'::regrole
          AND member = current_user::regrole AND grantor = current_user::regrole AND set_option) THEN
    EXECUTE format('REVOKE tonyai_organisation_deleter FROM %I', current_user);
  END IF;
END
$membership$;

COMMIT;
