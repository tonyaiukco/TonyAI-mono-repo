BEGIN;

-- Explicitly remove setup under the parent DELETE's lock. Runtime keeps its
-- existing table grants. This function can only run as a trigger on OLD.
CREATE FUNCTION "public"."audit_removed_node_setup"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := NULLIF(current_setting('tonyai.actor_id', true), '')::uuid;
  actor_role text := NULLIF(current_setting('tonyai.node_delete_role', true), '');
  tenant uuid;
  col text;
  reason text;
  dependency record;
  company uuid;
  affected bigint;
  constraint_sql text;
BEGIN
  IF TG_TABLE_NAME = 'locations' THEN
    SELECT organisation_id INTO STRICT tenant FROM public.subsidiaries WHERE id = OLD.subsidiary_id;
    company := OLD.subsidiary_id;
    col := 'location_id';
    reason := 'location deleted';
  ELSE
    tenant := OLD.organisation_id;
    company := OLD.id;
    col := 'subsidiary_id';
    reason := 'company deleted';
  END IF;
  -- Lock open version headers in the same order as boundary_remove_open_node.
  -- Once locked, frozen snapshots and their former node IDs are left intact.
  PERFORM FROM public.inventory_boundaries b JOIN public.inventory_boundary_subsidiaries s ON s.boundary_id = b.id
    WHERE b.organisation_id = tenant AND s.subsidiary_id = company AND b.frozen_at IS NULL
    ORDER BY b.id FOR UPDATE OF b;
  FOR dependency IN SELECT * FROM (VALUES
    ('inventory_sources', 'inventory_boundary', true),
    ('inventory_applicability_cells', 'inventory_boundary', true),
    ('inventory_attribution_policies', 'inventory_boundary', false),
    ('inventory_boundary_sites', 'inventory_boundary', true),
    ('inventory_boundary_subsidiaries', 'inventory_boundary', false),
    ('boundary_declaration_sources', 'inventory_boundary', true),
    ('boundary_declaration_cells', 'inventory_boundary', true),
    ('boundary_declaration_entities', 'inventory_boundary', true),
    ('boundary_declaration_policies', 'inventory_boundary', false),
    ('bulk_mappings', 'bulk_mapping', true),
    ('network_gas_compositions', 'network_gas_composition', false),
    ('period_locks', 'period_lock', false),
    ('targets', 'target', false),
    ('subsidiary_denominators', 'denominator', false)
  ) AS deps(tbl, entity, has_site)
    WHERE col = 'subsidiary_id' OR has_site
  LOOP
    constraint_sql := CASE WHEN dependency.tbl IN ('inventory_sources', 'inventory_applicability_cells',
      'inventory_attribution_policies', 'inventory_boundary_sites', 'inventory_boundary_subsidiaries')
      THEN ' AND EXISTS (SELECT FROM public.inventory_boundaries b WHERE b.id = r.boundary_id AND b.organisation_id = $4 AND b.frozen_at IS NULL)'
      ELSE '' END;
    EXECUTE format($statement$
      WITH removed AS (
        DELETE FROM public.%I AS r WHERE r.%I = $1 AND r.subsidiary_id = $8 %s RETURNING to_jsonb(r) AS image
      )
      INSERT INTO public.audit_log (id, user_id, role, organisation_id, action, entity, entity_id, diff)
      SELECT gen_random_uuid(), $2, $3, $4, CASE WHEN $5 = 'period_lock' THEN 'unlock' ELSE 'delete' END,
             $5, coalesce(image->>'id', image->>'declaration_id', image->>'boundary_id'),
             jsonb_build_object('before', CASE WHEN $5 = 'bulk_mapping' THEN image - 'folded_key' - 'value' ELSE image END,
               'table', $6, 'reason', $7)
        FROM removed
    $statement$, dependency.tbl, col, constraint_sql)
    USING OLD.id, actor, actor_role, tenant, dependency.entity, dependency.tbl, reason, company;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected > 0 AND (actor IS NULL OR actor_role IS NULL) THEN
      RAISE EXCEPTION 'Node setup removal requires an audited actor' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION public.audit_removed_node_setup() FROM PUBLIC, tonyai_runtime;
CREATE TRIGGER audit_removed_setup BEFORE DELETE ON public.subsidiaries
  FOR EACH ROW WHEN (current_user = 'tonyai_runtime') EXECUTE FUNCTION public.audit_removed_node_setup();
CREATE TRIGGER audit_removed_setup BEFORE DELETE ON public.locations
  FOR EACH ROW WHEN (current_user = 'tonyai_runtime') EXECUTE FUNCTION public.audit_removed_node_setup();

ALTER TABLE public.subsidiaries ENABLE ALWAYS TRIGGER audit_removed_setup;
ALTER TABLE public.locations ENABLE ALWAYS TRIGGER audit_removed_setup;

-- Selector preferences survive loss of access and archive for future restoration.
-- Direct reads must check the current caller's selectable target as the API does.
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE FUNCTION public.can_read_selector_preference(org uuid, company uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
      SELECT EXISTS (
        SELECT FROM public.organisation_memberships m
        JOIN public.profiles p ON p.id = m.profile_id
        JOIN public.organisations o ON o.id = m.organisation_id
        WHERE (SELECT public.current_identity_has_reviewed_notices()) AND m.profile_id = (SELECT auth.uid()) AND m.organisation_id = org
          AND p.disabled_at IS NULL AND o.archived_at IS NULL AND o.offboarded_at IS NULL
          AND m.accepted_at IS NOT NULL AND m.removed_at IS NULL
          AND (company IS NULL OR EXISTS (
            SELECT FROM public.subsidiaries s WHERE s.id = company AND s.organisation_id = org AND s.retired_at IS NULL
            AND ((m.role IN ('masterkey','auditor') AND (s.parent_id IS NULL OR (s.node_type <> 'sector_group' AND s.control <> 'associate')))
              OR EXISTS (SELECT FROM public.user_subsidiary_access g WHERE g.user_id = m.profile_id
                AND g.subsidiary_id = s.id AND g.organisation_id = org AND g.kind = 'assigned'))
          ))
      )
    $body$;
    REVOKE ALL ON FUNCTION public.can_read_selector_preference(uuid,uuid) FROM PUBLIC, anon, service_role;
    GRANT EXECUTE ON FUNCTION public.can_read_selector_preference(uuid,uuid) TO authenticated;
    ALTER POLICY hidden_companies_self ON public.hidden_companies
      USING (user_id = (SELECT auth.uid()) AND public.can_read_selector_preference(organisation_id, subsidiary_id));
    ALTER POLICY hidden_organisations_self ON public.hidden_organisations
      USING (user_id = (SELECT auth.uid()) AND public.can_read_selector_preference(organisation_id, NULL));
    REVOKE ALL ON FUNCTION public.audit_removed_node_setup() FROM anon, authenticated, service_role;
  END IF;
END $migration$;

COMMIT;
