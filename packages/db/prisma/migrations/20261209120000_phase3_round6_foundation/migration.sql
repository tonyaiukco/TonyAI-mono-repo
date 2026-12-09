BEGIN;

ALTER TABLE review_assignments
  ADD COLUMN receiving_subsidiary_id uuid,
  ADD CONSTRAINT review_assignments_receiver_fkey
    FOREIGN KEY (receiving_subsidiary_id, organisation_id)
    REFERENCES subsidiaries (id, organisation_id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  ADD CONSTRAINT review_assignments_receiver_queue_check
    CHECK (receiving_subsidiary_id IS NULL OR queue = 'company_super_admins');

CREATE TABLE chart_sector_colours (
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  label text NOT NULL,
  active boolean NOT NULL,
  palette_slot integer NOT NULL CHECK (palette_slot BETWEEN 0 AND 11),
  PRIMARY KEY (organisation_id, label)
);
ALTER TABLE chart_sector_colours ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chart_sector_colours FROM PUBLIC, tonyai_runtime;
GRANT SELECT ON chart_sector_colours TO tonyai_runtime;
CREATE POLICY chart_sector_colours_runtime ON chart_sector_colours
  FOR SELECT TO tonyai_runtime USING (true);

-- Compare Turkish and English spellings the same way in the allocator and
-- tree projection. Keep accents, punctuation and the displayed name intact.
CREATE FUNCTION public.chart_sector_key(label text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT lower(translate(normalize(btrim(label)), 'Iİı', 'iii') COLLATE pg_catalog."und-x-icu");
$$;
REVOKE ALL ON FUNCTION public.chart_sector_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.chart_sector_key(text) TO tonyai_runtime;

-- Reconcile colours with the current tree while holding one lock per
-- organisation. Active labels reserve colours first. Empty groups and retired-only labels
-- keep a preference, but cannot take a colour needed by an active company.
CREATE FUNCTION public.allocate_chart_sectors(org uuid, renamed_from text DEFAULT NULL, renamed_to text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  active_labels text[];
  retired_labels text[];
  labels text[];
  previous jsonb;
  previously_active text[];
  desired jsonb := '{}';
  uses integer[] := array_fill(0, ARRAY[12], ARRAY[0]);
  label_name text;
  slot integer;
  tier integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('tonyai.chart_sector_colours'), hashtext(org::text));
  IF NOT EXISTS (SELECT FROM public.organisations WHERE id = org) THEN RETURN; END IF;

  WITH RECURSIVE tree AS (
    SELECT s.id, s.node_type, s.sector, s.retired_at, s.reporting_status, NULL::text AS group_label
    FROM public.subsidiaries s WHERE s.organisation_id = org AND s.parent_id IS NULL
    UNION ALL
    SELECT s.id, s.node_type, s.sector, s.retired_at, s.reporting_status,
      CASE WHEN s.node_type = 'sector_group' THEN coalesce(nullif(s.trading_name, ''), s.legal_name)
        ELSE t.group_label END
    FROM tree t JOIN public.subsidiaries s ON s.parent_id = t.id AND s.organisation_id = org
  ), sectors AS (
    SELECT public.chart_sector_key(coalesce(group_label, nullif(btrim(sector), ''))) AS label,
      bool_or(node_type IN ('company', 'child_company') AND retired_at IS NULL AND reporting_status = 'active') AS active
    FROM tree WHERE node_type IN ('company', 'child_company', 'sector_group')
    GROUP BY 1
  )
  SELECT coalesce(array_agg(label ORDER BY label COLLATE "C") FILTER (WHERE active), '{}'),
         coalesce(array_agg(label ORDER BY label COLLATE "C") FILTER (WHERE NOT active), '{}')
  INTO active_labels, retired_labels FROM sectors WHERE label IS NOT NULL;

  SELECT coalesce(jsonb_object_agg(label, palette_slot), '{}'),
         coalesce(array_agg(label) FILTER (WHERE active), '{}')
  INTO previous, previously_active
  FROM public.chart_sector_colours WHERE organisation_id = org;
  -- Transfer the group's colour on a pure rename. Splitting a shared label
  -- creates a distinct sector; merging with an existing label uses its colour.
  renamed_from := public.chart_sector_key(renamed_from);
  renamed_to := public.chart_sector_key(renamed_to);
  IF renamed_from IS DISTINCT FROM renamed_to AND previous ? renamed_from
     AND NOT (renamed_from = ANY(active_labels || retired_labels))
     AND NOT (previous ? renamed_to) THEN
    previous := previous || jsonb_build_object(renamed_to, previous -> renamed_from);
    IF renamed_from = ANY(previously_active) THEN
      previously_active := array_append(previously_active, renamed_to);
    END IF;
  END IF;

  -- A reactivated label can share a slot with a still-active label. Reserve
  -- the latter first so an activation cannot displace a surviving sector.
  SELECT coalesce(array_agg(name ORDER BY (name = ANY(previously_active)) DESC, name COLLATE "C"), '{}')
  INTO active_labels FROM unnest(active_labels) name;

  FOR tier IN 1..2 LOOP
    labels := CASE WHEN tier = 1 THEN active_labels ELSE retired_labels END;
    -- Reserve surviving colours before assigning new labels or resolving
    -- collisions left by an earlier tree with more than twelve sectors.
    FOREACH label_name IN ARRAY labels LOOP
      slot := (previous ->> label_name)::integer;
      IF slot IS NOT NULL AND uses[slot] = 0 THEN
        desired := desired || jsonb_build_object(label_name, slot);
        uses[slot] := 1;
      END IF;
    END LOOP;
    FOREACH label_name IN ARRAY labels LOOP
      IF desired ? label_name THEN CONTINUE; END IF;
      slot := (previous ->> label_name)::integer;
      IF slot IS NULL OR 0 = ANY(uses) THEN
        SELECT i INTO slot FROM generate_series(0, 11) i ORDER BY uses[i], i LIMIT 1;
      END IF;
      desired := desired || jsonb_build_object(label_name, slot);
      uses[slot] := uses[slot] + 1;
    END LOOP;
  END LOOP;

  WITH removed AS (
    DELETE FROM public.chart_sector_colours WHERE organisation_id = org AND NOT (desired ? label)
    RETURNING label, palette_slot, active
  ), changed AS (
    INSERT INTO public.chart_sector_colours AS c (organisation_id, label, palette_slot, active)
    SELECT org, key, value::integer, key = ANY(active_labels) FROM jsonb_each_text(desired)
    ON CONFLICT (organisation_id, label) DO UPDATE SET palette_slot = excluded.palette_slot, active = excluded.active
      WHERE (c.palette_slot, c.active) IS DISTINCT FROM (excluded.palette_slot, excluded.active)
    RETURNING label, palette_slot, active
  ), events AS (
    SELECT label, palette_slot, active, 'released' AS operation FROM removed
    UNION ALL SELECT label, palette_slot, active, 'assigned' FROM changed
  )
  INSERT INTO public.audit_log(id, organisation_id, action, entity, entity_id, diff)
  SELECT gen_random_uuid(), org, 'update', 'organisation', org::text,
    jsonb_build_object('chartSectorColour', operation, 'paletteSlot', palette_slot, 'label', label, 'active', active)
  FROM events;
END;
$$;
REVOKE ALL ON FUNCTION public.allocate_chart_sectors(uuid, text, text) FROM PUBLIC, tonyai_runtime;

CREATE FUNCTION "public"."subsidiary_chart_sectors"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.allocate_chart_sectors(OLD.organisation_id);
  ELSIF TG_OP = 'UPDATE' AND NEW.node_type = 'sector_group' AND NEW.organisation_id = OLD.organisation_id THEN
    PERFORM public.allocate_chart_sectors(NEW.organisation_id,
      coalesce(nullif(OLD.trading_name, ''), OLD.legal_name),
      coalesce(nullif(NEW.trading_name, ''), NEW.legal_name));
  ELSE
    PERFORM public.allocate_chart_sectors(NEW.organisation_id);
    IF TG_OP = 'UPDATE' AND OLD.organisation_id <> NEW.organisation_id THEN
      PERFORM public.allocate_chart_sectors(OLD.organisation_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.subsidiary_chart_sectors() FROM PUBLIC, tonyai_runtime;
-- Plain PostgreSQL migration checks have no Supabase API roles.
DO $$
DECLARE api_role text;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON public.chart_sector_colours FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.chart_sector_key(text), public.allocate_chart_sectors(uuid, text, text), public.subsidiary_chart_sectors() FROM %I', api_role);
  END LOOP;
END;
$$;

CREATE TRIGGER subsidiaries_chart_sectors
AFTER INSERT OR DELETE OR UPDATE OF sector, legal_name, trading_name, node_type, parent_id, organisation_id, retired_at, reporting_status ON subsidiaries
FOR EACH ROW EXECUTE FUNCTION public.subsidiary_chart_sectors();
ALTER TABLE subsidiaries ENABLE ALWAYS TRIGGER subsidiaries_chart_sectors;

SELECT public.allocate_chart_sectors(id) FROM organisations ORDER BY id;

COMMIT;
