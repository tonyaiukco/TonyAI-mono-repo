BEGIN;

-- The API supplies its verified organisation and selected company. UNION visits
-- each company once even if a historical parent chain contains a cycle.
CREATE FUNCTION public.company_branch(org uuid, root_id uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  WITH RECURSIVE branch(id) AS (
    SELECT s.id FROM public.subsidiaries s
    WHERE s.organisation_id = org AND s.id = root_id
    UNION
    SELECT child.id FROM public.subsidiaries child JOIN branch ON child.parent_id = branch.id
    WHERE child.organisation_id = org
  )
  SELECT id FROM branch;
$$;
REVOKE ALL ON FUNCTION public.company_branch(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.company_branch(uuid, uuid) TO tonyai_runtime;

DO $install$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    RETURN;
  END IF;
  REVOKE ALL ON FUNCTION public.company_branch(uuid, uuid) FROM anon, authenticated, service_role;

  -- Policy evaluation cannot recurse through the subsidiaries policy. Direct
  -- RPC calls must meet the same identity and notice checks as table reads.
  CREATE FUNCTION public.current_company_branches()
  RETURNS TABLE (organisation_id uuid, subsidiary_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
    SELECT DISTINCT p.organisation_id, branch.id
    FROM public.tenant_principal() p
    JOIN public.user_subsidiary_access a
      ON a.user_id = p.id AND a.organisation_id = p.organisation_id
    CROSS JOIN LATERAL public.company_branch(p.organisation_id, a.subsidiary_id) branch(id)
    WHERE a.kind = 'assigned' AND a.role = 'super_admin'
      AND (SELECT public.current_identity_has_reviewed_notices());
  $body$;
  REVOKE ALL ON FUNCTION public.current_company_branches() FROM PUBLIC, anon, service_role, tonyai_runtime;
  GRANT EXECUTE ON FUNCTION public.current_company_branches() TO authenticated;

  CREATE POLICY subsidiaries_branch_read ON public.subsidiaries FOR SELECT TO authenticated
    USING ((organisation_id, id) IN (SELECT organisation_id, subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY locations_branch_read ON public.locations FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY activity_records_branch_read ON public.activity_records FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY evidence_branch_read ON public.evidence FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY activity_record_evidence_branch_read ON public.activity_record_evidence FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY bulk_rows_branch_read ON public.bulk_rows FOR SELECT TO authenticated
    USING ((organisation_id, subsidiary_id) IN (SELECT organisation_id, subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY fuel_batches_branch_read ON public.fuel_batches FOR SELECT TO authenticated
    USING ((organisation_id, subsidiary_id) IN (SELECT organisation_id, subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY fuel_rows_branch_read ON public.fuel_rows FOR SELECT TO authenticated
    USING (fuel_batch_id IS NULL AND (organisation_id, subsidiary_id) IN (SELECT organisation_id, subsidiary_id FROM public.current_company_branches()));
END
$install$;

COMMIT;
