-- Identify old declarations by the category migration in this database.
-- A company that already decided the category keeps its recorded decision.
DO $backfill$
BEGIN
  -- An empty schema replay has no source versions and no deployment ledger.
  IF NOT EXISTS (SELECT FROM public.boundary_declarations WHERE source_boundary_id IS NOT NULL) THEN
    RETURN;
  END IF;
  INSERT INTO public.boundary_declaration_cells
    (declaration_id, organisation_id, subsidiary_id, location_key, category, applicability, reason)
  SELECT d.id, d.organisation_id, e.subsidiary_id, e.location_key, introduction.category,
         'undetermined', 'The source declaration predates this category.'
  FROM public.boundary_declarations d
  JOIN public.inventory_boundaries b ON b.id = d.source_boundary_id
  JOIN public.boundary_declaration_entities e ON e.declaration_id = d.id AND e.location_id IS NULL
  CROSS JOIN (VALUES
    ('Fugitive Gas', '20261105120000_lp4_02_tr_publishers'),
    ('Fire Suppression', '20261124204348_uat4_fire_suppression')
  ) AS introduction(category, migration)
  JOIN public._prisma_migrations m ON m.migration_name = introduction.migration
    AND m.finished_at IS NOT NULL AND m.rolled_back_at IS NULL
  WHERE b.created_at < m.finished_at
    AND NOT EXISTS (SELECT FROM public.boundary_declaration_policies p
      WHERE p.declaration_id = d.id AND p.subsidiary_id = e.subsidiary_id AND p.category = introduction.category)
    AND NOT EXISTS (SELECT FROM public.boundary_declaration_sources s
      WHERE s.declaration_id = d.id AND s.subsidiary_id = e.subsidiary_id AND s.category = introduction.category)
    AND NOT EXISTS (SELECT FROM public.boundary_declaration_cells c
      WHERE c.declaration_id = d.id AND c.subsidiary_id = e.subsidiary_id AND c.category = introduction.category)
  ON CONFLICT DO NOTHING;
END;
$backfill$;
