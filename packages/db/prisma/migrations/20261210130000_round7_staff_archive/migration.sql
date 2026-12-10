BEGIN;

-- Hold both authority rows until commit. The caller cannot modify personnel
-- membership or acquire the staff table's write privileges.
CREATE FUNCTION public.require_enabled_staff(p_actor_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM FROM public.platform_staff s JOIN public.profiles p ON p.id = s.user_id
    WHERE s.user_id = p_actor_id AND p.disabled_at IS NULL FOR SHARE OF s, p;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff_required';
  END IF;
END
$fn$;

-- Archive and authorised deletion fence tenant writers before inspecting
-- the organisation. The deletion role can take this lock without gaining
-- any UPDATE privilege on the permanent registry itself.
CREATE FUNCTION public.lock_organisation_lifecycle(p_organisation_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM FROM public.issued_organisation_ids WHERE id = p_organisation_id FOR UPDATE;
END
$fn$;

-- Trusted HTTP callers pass their verified identity. Lock and read the name
-- in the same transaction as the transition and the immutable platform event.
CREATE FUNCTION public.set_organisation_archive(p_actor_id uuid, p_organisation_id uuid, p_archived boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  event_name text;
  previous_archive timestamptz;
BEGIN
  PERFORM public.require_enabled_staff(p_actor_id);
  IF p_archived IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22004', MESSAGE = 'Archive state is required';
  END IF;
  PERFORM public.lock_organisation_lifecycle(p_organisation_id);
  SELECT legal_name, archived_at INTO event_name, previous_archive
    FROM public.organisations WHERE id = p_organisation_id FOR NO KEY UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'organisation_not_found'; END IF;
  IF (previous_archive IS NOT NULL) = p_archived THEN RETURN; END IF;
  UPDATE public.organisations
     SET archived_at = CASE WHEN p_archived THEN transaction_timestamp() END, updated_at = transaction_timestamp()
   WHERE id = p_organisation_id;
  INSERT INTO public.platform_organisation_events(id, actor_id, organisation_id, organisation_name, action)
    VALUES (gen_random_uuid(), p_actor_id, p_organisation_id, event_name,
            CASE WHEN p_archived THEN 'archive' ELSE 'restore' END);
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
  RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'Organisation archive transition conflicted with a concurrent write';
END
$fn$;

-- Preserve the owner restore and the narrowly privileged, atomic staff delete.
-- Other direct writers may not change the archive state even if they have
-- table-wide UPDATE privileges on organisations.
CREATE FUNCTION "public"."guard_organisation_archive_state"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.archived_at IS NULL) OR
     (TG_OP = 'UPDATE' AND NEW.archived_at IS NOT DISTINCT FROM OLD.archived_at) THEN
    RETURN NEW;
  END IF;
  IF current_user <> pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = TG_RELID))
     AND current_user <> 'tonyai_organisation_deleter' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Archive state requires the staff procedure';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER guard_organisation_archive_state BEFORE INSERT OR UPDATE ON public.organisations
FOR EACH ROW EXECUTE FUNCTION public.guard_organisation_archive_state();
ALTER TABLE public.organisations ENABLE ALWAYS TRIGGER guard_organisation_archive_state;

REVOKE UPDATE (archived_at) ON public.organisations FROM tonyai_runtime;
REVOKE ALL ON FUNCTION public.require_enabled_staff(uuid), public.set_organisation_archive(uuid,uuid,boolean),
  public.guard_organisation_archive_state(), public.lock_organisation_lifecycle(uuid) FROM PUBLIC;
DO $clients$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.require_enabled_staff(uuid), public.set_organisation_archive(uuid,uuid,boolean),
      public.guard_organisation_archive_state(), public.lock_organisation_lifecycle(uuid) FROM anon, authenticated, service_role;
  END IF;
END
$clients$;
GRANT EXECUTE ON FUNCTION public.lock_organisation_lifecycle(uuid) TO tonyai_organisation_deleter;
GRANT EXECUTE ON FUNCTION public.require_enabled_staff(uuid), public.set_organisation_archive(uuid,uuid,boolean)
  TO tonyai_runtime;

COMMIT;
