BEGIN;

DO $runtime$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN RETURN; END IF;
  REVOKE INSERT, DELETE ON public.network_gas_compositions FROM tonyai_runtime;
REVOKE UPDATE (density_kg_per_sm3, methane_share, updated_by, updated_at)
  ON public.network_gas_compositions FROM tonyai_runtime;
END
$runtime$;

-- Approval reads the sealed contributors under the shared counterpart.
CREATE FUNCTION "public"."lock_factor_release_standing"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('tonyai.approval.release_standing'), 0);
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.lock_factor_release_standing() FROM PUBLIC;
DO $clients$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.lock_factor_release_standing() FROM anon, authenticated, service_role;
  END IF;
END
$clients$;
CREATE TRIGGER lock_factor_release_standing
BEFORE INSERT OR UPDATE OF status, sealed_at OR DELETE ON public.factor_releases
FOR EACH STATEMENT EXECUTE FUNCTION public.lock_factor_release_standing();

ALTER TABLE public.factor_releases ENABLE ALWAYS TRIGGER lock_factor_release_standing;

COMMIT;
