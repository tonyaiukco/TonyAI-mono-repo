BEGIN;
-- Sending a file writes staged rows before its packages or records exist.
-- A skipped source occurrence carries no submitted activity.
CREATE OR REPLACE FUNCTION "public"."guard_packaged_row_reporting_year"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' AND (OLD.fuel_batch_id IS NOT NULL OR OLD.state = 'staged') THEN
    PERFORM public.check_reporting_year_open(OLD.organisation_id, OLD.year);
  END IF;
  IF TG_OP <> 'DELETE' AND (NEW.fuel_batch_id IS NOT NULL OR NEW.state = 'staged') THEN
    PERFORM public.check_reporting_year_open(NEW.organisation_id, NEW.year);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;

CREATE FUNCTION "public"."guard_evidence_reporting_year"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM public.check_reporting_year_open(s.organisation_id, r.reporting_year)
      FROM public.activity_records r JOIN public.subsidiaries s ON s.id = r.subsidiary_id
      WHERE r.id = OLD.activity_record_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM public.check_reporting_year_open(s.organisation_id, r.reporting_year)
      FROM public.activity_records r JOIN public.subsidiaries s ON s.id = r.subsidiary_id
      WHERE r.id = NEW.activity_record_id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.guard_evidence_reporting_year() FROM PUBLIC;
DO $clients$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.guard_evidence_reporting_year() FROM anon, authenticated, service_role;
  END IF;
END;
$clients$;
CREATE TRIGGER guard_evidence_reporting_year BEFORE INSERT OR UPDATE OR DELETE ON public.activity_record_evidence
  FOR EACH ROW EXECUTE FUNCTION public.guard_evidence_reporting_year();
ALTER TABLE public.activity_record_evidence ENABLE ALWAYS TRIGGER guard_evidence_reporting_year;
-- Exclusions belong to the transaction that creates the closure. Neither a
-- later insert nor reopening can append an explanation to that history.
CREATE FUNCTION "public"."guard_year_exclusion_insert"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.reporting_year_closures c
    WHERE c.id = NEW.closure_id AND c.organisation_id = NEW.organisation_id
      AND c.scope = 'organisation' AND c.reopened_at IS NULL
      AND c.xmin = pg_current_xact_id()::xid
  ) THEN RAISE EXCEPTION 'A closure and its exclusions must be recorded together'; END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.guard_year_exclusion_insert() FROM PUBLIC;
DO $clients$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.guard_year_exclusion_insert() FROM anon, authenticated, service_role;
  END IF;
END;
$clients$;
CREATE TRIGGER guard_year_exclusion_insert BEFORE INSERT ON public.reporting_year_closure_exclusions
  FOR EACH ROW EXECUTE FUNCTION public.guard_year_exclusion_insert();
ALTER TABLE public.reporting_year_closure_exclusions ENABLE ALWAYS TRIGGER guard_year_exclusion_insert;
COMMIT;
