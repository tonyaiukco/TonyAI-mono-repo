BEGIN;
-- Take the legacy writer locks before disconnecting the PR1 bridge. Older
-- requests either finish their synchronized write first or meet the fence.
LOCK TABLE public.inventory_boundaries, public.inventory_boundary_subsidiaries,
  public.inventory_boundary_sites, public.inventory_attribution_policies,
  public.inventory_applicability_cells, public.inventory_sources IN ACCESS EXCLUSIVE MODE;

CREATE FUNCTION "public"."guard_legacy_boundary_writer"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_user = 'tonyai_runtime' AND current_setting('tonyai.capture_declaration', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION USING ERRCODE = 'TA034', MESSAGE = 'The versioned boundary writer has retired';
  END IF;
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.guard_legacy_boundary_writer() FROM PUBLIC;
DO $cutover$
DECLARE
  tab text;
  op text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['inventory_boundaries','inventory_boundary_subsidiaries','inventory_boundary_sites',
                             'inventory_attribution_policies','inventory_applicability_cells','inventory_sources'] LOOP
    FOREACH op IN ARRAY ARRAY['insert','update','delete'] LOOP
      EXECUTE format('DROP TRIGGER %I ON public.%I', 'boundary_declarations_sync_' || op, tab);
    END LOOP;
    EXECUTE format('CREATE TRIGGER guard_legacy_boundary_writer BEFORE INSERT OR UPDATE OR DELETE ON public.%I
      FOR EACH STATEMENT EXECUTE FUNCTION public.guard_legacy_boundary_writer()', tab);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER guard_legacy_boundary_writer', tab);
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.guard_legacy_boundary_writer() FROM anon, authenticated, service_role;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN
    GRANT UPDATE (synced_at) ON public.boundary_declarations TO tonyai_runtime;
    GRANT INSERT (organisation_id, reporting_year) ON public.boundary_declarations TO tonyai_runtime;
    GRANT INSERT ON public.boundary_declaration_entities, public.boundary_declaration_policies, public.boundary_declaration_cells TO tonyai_runtime;
    GRANT UPDATE (applicability, reason) ON public.boundary_declaration_cells TO tonyai_runtime;
  END IF;
END;
$cutover$;
DROP FUNCTION public.boundary_declarations_sync_versions();
DROP FUNCTION public.boundary_declarations_sync_rows();
DROP FUNCTION public.boundary_declaration_refresh(uuid, integer);
COMMIT;
