BEGIN;

DO $install$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    RETURN;
  END IF;

  CREATE POLICY fuel_accounts_branch_read ON public.fuel_accounts FOR SELECT TO authenticated
    USING ((organisation_id, subsidiary_id) IN (SELECT organisation_id, subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY network_gas_compositions_branch_read ON public.network_gas_compositions FOR SELECT TO authenticated
    USING ((organisation_id, subsidiary_id) IN (SELECT organisation_id, subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY period_locks_branch_read ON public.period_locks FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY targets_branch_read ON public.targets FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY subsidiary_denominators_branch_read ON public.subsidiary_denominators FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY subsidiary_logos_branch_read ON public.subsidiary_logos FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY inventory_boundary_subsidiaries_branch_read ON public.inventory_boundary_subsidiaries FOR SELECT TO authenticated
    USING ((organisation_id, subsidiary_id) IN (SELECT organisation_id, subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY inventory_boundary_sites_branch_read ON public.inventory_boundary_sites FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY inventory_attribution_policies_branch_read ON public.inventory_attribution_policies FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY inventory_applicability_cells_branch_read ON public.inventory_applicability_cells FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));
  CREATE POLICY inventory_sources_branch_read ON public.inventory_sources FOR SELECT TO authenticated
    USING (subsidiary_id IN (SELECT subsidiary_id FROM public.current_company_branches()));

  -- An open header lets a reviewer start a declaration. Frozen headers require
  -- a declaration in scope. Detail rows have their own company predicates.
  CREATE POLICY inventory_boundaries_branch_read ON public.inventory_boundaries FOR SELECT TO authenticated
    USING (EXISTS (
      SELECT FROM public.current_company_branches() branch
      WHERE branch.organisation_id = inventory_boundaries.organisation_id
        AND (frozen_at IS NULL OR EXISTS (
          SELECT FROM public.inventory_boundary_subsidiaries d
          WHERE d.boundary_id = inventory_boundaries.id AND d.subsidiary_id = branch.subsidiary_id
        ))
    ));

  -- A source file covers every company in its manifest. Each must be visible
  -- under subsidiary RLS, whether explicitly assigned or in a granted branch.
  CREATE POLICY import_batches_branch_read ON public.import_batches FOR SELECT TO authenticated
    USING (uploaded_by = (SELECT auth.uid()) AND cardinality(subsidiary_ids) > 0
      AND organisation_id IN (SELECT organisation_id FROM public.current_company_branches())
      AND NOT EXISTS (
        SELECT FROM unnest(subsidiary_ids) AS named(id)
        WHERE NOT EXISTS (
          SELECT FROM public.subsidiaries s
          WHERE s.organisation_id = import_batches.organisation_id AND s.id = named.id
        )
      ));
END
$install$;

COMMIT;
