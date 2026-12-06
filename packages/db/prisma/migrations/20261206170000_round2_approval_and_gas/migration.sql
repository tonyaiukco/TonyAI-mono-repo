BEGIN;

REVOKE INSERT, DELETE ON public.network_gas_compositions FROM tonyai_runtime;
REVOKE UPDATE (density_kg_per_sm3, methane_share, updated_by, updated_at)
  ON public.network_gas_compositions FROM tonyai_runtime;

-- Approval reads the sealed contributors under the shared counterpart.
CREATE FUNCTION "public"."lock_factor_release_standing"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('tonyai.approval.release_standing'), 0);
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.lock_factor_release_standing() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER lock_factor_release_standing
BEFORE INSERT OR UPDATE OF status, sealed_at OR DELETE ON public.factor_releases
FOR EACH STATEMENT EXECUTE FUNCTION public.lock_factor_release_standing();

ALTER TABLE public.factor_releases ENABLE ALWAYS TRIGGER lock_factor_release_standing;

COMMIT;
