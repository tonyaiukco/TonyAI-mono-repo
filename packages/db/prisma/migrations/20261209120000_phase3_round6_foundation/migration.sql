BEGIN;

ALTER TABLE review_assignments
  ADD COLUMN receiving_subsidiary_id uuid,
  ADD CONSTRAINT review_assignments_receiver_fkey
    FOREIGN KEY (receiving_subsidiary_id, organisation_id)
    REFERENCES subsidiaries (id, organisation_id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  ADD CONSTRAINT review_assignments_receiver_queue_check
    CHECK (receiving_subsidiary_id IS NULL OR queue = 'company_super_admins');

CREATE TABLE chart_sector_ordinals (
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  label text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (organisation_id, label),
  UNIQUE (organisation_id, ordinal)
);
ALTER TABLE chart_sector_ordinals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chart_sector_ordinals FROM PUBLIC, tonyai_runtime;
GRANT SELECT ON chart_sector_ordinals TO tonyai_runtime;
CREATE POLICY chart_sector_ordinals_runtime ON chart_sector_ordinals
  FOR SELECT TO tonyai_runtime USING (true);

-- Allocate from labels actually introduced by this tree, including an empty
-- sector group and a company's own sector becoming visible after a move.
CREATE FUNCTION public.allocate_chart_sectors(org uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('tonyai.chart_sector_ordinals'), hashtext(org::text));
  WITH RECURSIVE tree AS (
    SELECT s.id, s.node_type, s.sector, NULL::text AS group_label
    FROM public.subsidiaries s WHERE s.organisation_id = org AND s.parent_id IS NULL
    UNION ALL
    SELECT s.id, s.node_type, s.sector,
      CASE WHEN s.node_type = 'sector_group' THEN coalesce(nullif(s.trading_name, ''), s.legal_name)
        ELSE t.group_label END
    FROM tree t JOIN public.subsidiaries s ON s.parent_id = t.id AND s.organisation_id = org
  ), labels AS (
    SELECT DISTINCT coalesce(group_label, nullif(btrim(sector), '')) AS label
    FROM tree WHERE node_type IN ('company', 'child_company', 'sector_group')
  ), additions AS (
    SELECT l.label, (coalesce((SELECT max(ordinal) FROM public.chart_sector_ordinals WHERE organisation_id = org), -1)
      + row_number() OVER (ORDER BY l.label COLLATE "C"))::integer AS ordinal
    FROM labels l WHERE l.label IS NOT NULL AND NOT EXISTS (
      SELECT FROM public.chart_sector_ordinals o WHERE o.organisation_id = org AND o.label = l.label
    )
  ), added AS (
    INSERT INTO public.chart_sector_ordinals(organisation_id, label, ordinal)
    SELECT org, label, ordinal FROM additions RETURNING ordinal, label
  )
  INSERT INTO public.audit_log(id, organisation_id, action, entity, entity_id, diff)
  SELECT gen_random_uuid(), org, 'update', 'organisation', org::text, jsonb_build_object('chartSectorOrdinal', ordinal, 'label', label)
  FROM added;
END;
$$;
REVOKE ALL ON FUNCTION public.allocate_chart_sectors(uuid) FROM PUBLIC, tonyai_runtime;

CREATE FUNCTION "public"."subsidiary_chart_sectors"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM public.allocate_chart_sectors(NEW.organisation_id);
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.subsidiary_chart_sectors() FROM PUBLIC, tonyai_runtime;
-- Plain PostgreSQL migration checks have no Supabase API roles.
DO $$
DECLARE api_role text;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON public.chart_sector_ordinals FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.allocate_chart_sectors(uuid), public.subsidiary_chart_sectors() FROM %I', api_role);
  END LOOP;
END;
$$;

CREATE TRIGGER subsidiaries_chart_sectors
AFTER INSERT OR UPDATE OF sector, legal_name, trading_name, node_type, parent_id, organisation_id ON subsidiaries
FOR EACH ROW EXECUTE FUNCTION public.subsidiary_chart_sectors();
ALTER TABLE subsidiaries ENABLE ALWAYS TRIGGER subsidiaries_chart_sectors;

SELECT public.allocate_chart_sectors(id) FROM organisations ORDER BY id;

COMMIT;
