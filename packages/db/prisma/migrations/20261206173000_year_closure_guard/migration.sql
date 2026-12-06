BEGIN;

-- Close/reopen and declaration confirmation take the exclusive counterpart in
-- the same transaction as the decision and audit. Ordinary writes share the
-- year lock. At READ COMMITTED the query after waiting sees the committer.
CREATE FUNCTION "public"."check_reporting_year_open"(org uuid, yr integer) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF org IS NULL OR yr IS NULL THEN RETURN; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'TA003', MESSAGE = 'Reporting-year writes require READ COMMITTED';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || org::text), yr);
  IF EXISTS (SELECT FROM public.reporting_year_closures
             WHERE organisation_id = org AND reporting_year = yr AND scope = 'organisation' AND reopened_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'TA033', MESSAGE = 'reporting_year_closed';
  END IF;
END;
$fn$;

CREATE FUNCTION "public"."guard_record_reporting_year"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT organisation_id INTO org FROM public.subsidiaries WHERE id = OLD.subsidiary_id;
    PERFORM public.check_reporting_year_open(org, OLD.reporting_year);
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (OLD.subsidiary_id, OLD.reporting_year) IS DISTINCT FROM (NEW.subsidiary_id, NEW.reporting_year)) THEN
    SELECT organisation_id INTO org FROM public.subsidiaries WHERE id = NEW.subsidiary_id;
    PERFORM public.check_reporting_year_open(org, NEW.reporting_year);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
CREATE TRIGGER guard_record_reporting_year BEFORE INSERT OR UPDATE OR DELETE ON public.activity_records
  FOR EACH ROW EXECUTE FUNCTION public.guard_record_reporting_year();
ALTER TABLE public.activity_records ENABLE ALWAYS TRIGGER guard_record_reporting_year;

CREATE FUNCTION "public"."guard_package_reporting_year"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  yr integer;
BEGIN
  FOR yr IN
    SELECT reporting_year FROM public.activity_records WHERE fuel_batch_id = OLD.id
    UNION SELECT year FROM public.bulk_rows WHERE fuel_batch_id = OLD.id AND year IS NOT NULL
    UNION SELECT year FROM public.fuel_rows WHERE fuel_batch_id = OLD.id
    ORDER BY 1
  LOOP
    PERFORM public.check_reporting_year_open(OLD.organisation_id, yr);
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
CREATE TRIGGER guard_package_reporting_year BEFORE UPDATE OR DELETE ON public.fuel_batches
  FOR EACH ROW EXECUTE FUNCTION public.guard_package_reporting_year();
ALTER TABLE public.fuel_batches ENABLE ALWAYS TRIGGER guard_package_reporting_year;

CREATE FUNCTION "public"."guard_packaged_row_reporting_year"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.fuel_batch_id IS NOT NULL THEN
    PERFORM public.check_reporting_year_open(OLD.organisation_id, OLD.year);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.fuel_batch_id IS NOT NULL THEN
    PERFORM public.check_reporting_year_open(NEW.organisation_id, NEW.year);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
CREATE TRIGGER guard_packaged_row_reporting_year BEFORE INSERT OR UPDATE OR DELETE ON public.fuel_rows
  FOR EACH ROW EXECUTE FUNCTION public.guard_packaged_row_reporting_year();
ALTER TABLE public.fuel_rows ENABLE ALWAYS TRIGGER guard_packaged_row_reporting_year;
CREATE TRIGGER guard_packaged_row_reporting_year BEFORE INSERT OR UPDATE OR DELETE ON public.bulk_rows
  FOR EACH ROW EXECUTE FUNCTION public.guard_packaged_row_reporting_year();
ALTER TABLE public.bulk_rows ENABLE ALWAYS TRIGGER guard_packaged_row_reporting_year;

REVOKE ALL ON FUNCTION public.check_reporting_year_open(uuid, integer), public.guard_record_reporting_year(),
  public.guard_package_reporting_year(), public.guard_packaged_row_reporting_year() FROM PUBLIC;
DO $clients$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.check_reporting_year_open(uuid, integer), public.guard_record_reporting_year(),
      public.guard_package_reporting_year(), public.guard_packaged_row_reporting_year() FROM anon, authenticated, service_role;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN
    GRANT INSERT (organisation_id, reporting_year, scope, closed_by, open_key),
      UPDATE (reopened_by, reopened_at, reopen_reason, open_key) ON public.reporting_year_closures TO tonyai_runtime;
    GRANT INSERT ON public.reporting_year_closure_exclusions TO tonyai_runtime;
  END IF;
END;
$clients$;

COMMIT;
