BEGIN;
CREATE FUNCTION "public"."guard_declaration_year"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  yr integer;
BEGIN
  IF TG_TABLE_NAME = 'boundary_declarations' THEN
    IF TG_OP <> 'INSERT' THEN PERFORM public.check_reporting_year_open(OLD.organisation_id, OLD.reporting_year); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM public.check_reporting_year_open(NEW.organisation_id, NEW.reporting_year); END IF;
  ELSE
    IF TG_OP <> 'INSERT' THEN
      SELECT reporting_year INTO yr FROM public.boundary_declarations WHERE id = OLD.declaration_id AND organisation_id = OLD.organisation_id;
      PERFORM public.check_reporting_year_open(OLD.organisation_id, yr);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM FROM public.subsidiaries s WHERE s.id = NEW.subsidiary_id AND s.organisation_id = NEW.organisation_id
        AND s.node_type <> 'sector_group' AND s.control <> 'associate' FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'TA022', MESSAGE = 'boundary_subsidiary_not_reportable';
      END IF;
      SELECT reporting_year INTO yr FROM public.boundary_declarations WHERE id = NEW.declaration_id AND organisation_id = NEW.organisation_id;
      PERFORM public.check_reporting_year_open(NEW.organisation_id, yr);
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.guard_declaration_year() FROM PUBLIC;
DO $guards$
DECLARE tab text;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.guard_declaration_year() FROM anon, authenticated, service_role;
  END IF;
  FOREACH tab IN ARRAY ARRAY['boundary_declarations','boundary_declaration_entities','boundary_declaration_cells','boundary_declaration_policies','boundary_declaration_sources'] LOOP
    EXECUTE format('CREATE TRIGGER guard_declaration_year BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.guard_declaration_year()', tab);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER guard_declaration_year', tab);
  END LOOP;
END;
$guards$;
COMMIT;
