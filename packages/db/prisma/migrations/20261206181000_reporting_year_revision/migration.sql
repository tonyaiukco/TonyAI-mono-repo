BEGIN;
-- A repeatable-read transaction may have obtained its snapshot before a year
-- closed. Locking its revision row raises a serialization failure if that row
-- changed since the snapshot. This preserves ordinary same-slot record edits at
-- stronger isolation without ever accepting a stale view of an open year.
CREATE TABLE public.reporting_year_revisions (
  organisation_id uuid NOT NULL REFERENCES public.organisations(id) ON DELETE CASCADE,
  reporting_year integer NOT NULL,
  revision bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (organisation_id, reporting_year)
);
ALTER TABLE public.reporting_year_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reporting_year_revisions FROM PUBLIC;
DO $roles$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.reporting_year_revisions FROM anon, authenticated, service_role;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN
    GRANT SELECT ON public.reporting_year_revisions TO tonyai_runtime;
  END IF;
END;
$roles$;
CREATE FUNCTION "public"."advance_reporting_year_revision"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.reopened_at IS NOT NULL OR NEW.reopened_at IS NULL) THEN
    RAISE EXCEPTION 'A closure can only be updated once to record its reopening';
  END IF;
  IF NEW.scope <> 'organisation' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('tonyai.year:' || NEW.organisation_id::text), NEW.reporting_year);
  INSERT INTO public.reporting_year_revisions AS r (organisation_id, reporting_year, revision)
    VALUES (NEW.organisation_id, NEW.reporting_year, 1)
    ON CONFLICT (organisation_id, reporting_year) DO UPDATE SET revision = r.revision + 1;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.advance_reporting_year_revision() FROM PUBLIC;
DO $clients$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.advance_reporting_year_revision() FROM anon, authenticated, service_role;
  END IF;
END;
$clients$;
CREATE TRIGGER advance_reporting_year_revision BEFORE INSERT OR UPDATE ON public.reporting_year_closures
  FOR EACH ROW EXECUTE FUNCTION public.advance_reporting_year_revision();
ALTER TABLE public.reporting_year_closures ENABLE ALWAYS TRIGGER advance_reporting_year_revision;
CREATE OR REPLACE FUNCTION "public"."check_reporting_year_open"(org uuid, yr integer) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF org IS NULL OR yr IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || org::text), yr);
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    INSERT INTO public.reporting_year_revisions (organisation_id, reporting_year)
      VALUES (org, yr) ON CONFLICT DO NOTHING;
    PERFORM FROM public.reporting_year_revisions WHERE organisation_id = org AND reporting_year = yr FOR SHARE;
  END IF;
  IF EXISTS (SELECT FROM public.reporting_year_closures
             WHERE organisation_id = org AND reporting_year = yr AND scope = 'organisation' AND reopened_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'TA033', MESSAGE = 'reporting_year_closed';
  END IF;
END;
$fn$;
COMMIT;
