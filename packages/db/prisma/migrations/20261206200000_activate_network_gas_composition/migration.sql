BEGIN;
-- Historical entries become eligible only after an explicit selection for this company and year.
ALTER TABLE public.network_gas_compositions ADD COLUMN active boolean NOT NULL DEFAULT false;
CREATE TRIGGER guard_gas_reporting_year BEFORE INSERT OR UPDATE ON public.network_gas_compositions
  FOR EACH ROW EXECUTE FUNCTION public.guard_record_reporting_year();
ALTER TABLE public.network_gas_compositions ENABLE ALWAYS TRIGGER guard_gas_reporting_year;

DO $runtime$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN RETURN; END IF;
  GRANT INSERT ON public.network_gas_compositions TO tonyai_runtime;
  GRANT UPDATE (active, density_kg_per_sm3, methane_share, updated_by, updated_at)
    ON public.network_gas_compositions TO tonyai_runtime;
END
$runtime$;
COMMIT;
