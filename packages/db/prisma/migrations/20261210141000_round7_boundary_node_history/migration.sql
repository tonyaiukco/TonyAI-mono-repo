BEGIN;

-- The version owns these stable identifiers. After a freeze its copied labels
-- and geography remain readable even after the live node has been retired.
-- All FKs within the version, including the same-tenant header FK, remain.
ALTER TABLE public.inventory_boundary_subsidiaries DROP CONSTRAINT inventory_boundary_subsidiaries_subsidiary_id_organisation_fkey;
ALTER TABLE public.inventory_boundary_sites DROP CONSTRAINT inventory_boundary_sites_location_id_subsidiary_id_fkey;

-- The native annual declaration is live setup. Its entities already follow
-- the site's composite key; cells and sources must follow the same site.
-- Preserve any pre-existing detached setup. PostgreSQL enforces these keys
-- for every new write and cascades every future site deletion.
ALTER TABLE public.boundary_declaration_cells
  ADD CONSTRAINT boundary_declaration_cells_location_id_subsidiary_id_fkey
  FOREIGN KEY (location_id, subsidiary_id) REFERENCES public.locations(id, subsidiary_id)
  ON DELETE CASCADE ON UPDATE NO ACTION NOT VALID;
ALTER TABLE public.boundary_declaration_sources
  ADD CONSTRAINT boundary_declaration_sources_location_id_subsidiary_id_fkey
  FOREIGN KEY (location_id, subsidiary_id) REFERENCES public.locations(id, subsidiary_id)
  ON DELETE CASCADE ON UPDATE NO ACTION NOT VALID;

DO $validate$
BEGIN
  BEGIN
    ALTER TABLE public.boundary_declaration_cells VALIDATE CONSTRAINT boundary_declaration_cells_location_id_subsidiary_id_fkey;
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE NOTICE 'Legacy annual declaration cells have detached sites; future writes enforce the site key';
  END;
  BEGIN
    ALTER TABLE public.boundary_declaration_sources VALIDATE CONSTRAINT boundary_declaration_sources_location_id_subsidiary_id_fkey;
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE NOTICE 'Legacy annual declaration sources have detached sites; future writes enforce the site key';
  END;
END
$validate$;

CREATE FUNCTION "public"."boundary_require_live_node"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_setting('session_replication_role') = 'replica' AND session_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'inventory_boundary_subsidiaries' THEN
    PERFORM FROM public.subsidiaries WHERE id = NEW.subsidiary_id AND organisation_id = NEW.organisation_id FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Declared company does not belong to the organisation' USING ERRCODE = '23503',
        CONSTRAINT = 'inventory_boundary_subsidiaries_subsidiary_id_organisation_fkey';
    END IF;
  ELSE
    PERFORM FROM public.locations WHERE id = NEW.location_id AND subsidiary_id = NEW.subsidiary_id FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Declared site does not belong to the company' USING ERRCODE = '23503',
        CONSTRAINT = 'inventory_boundary_sites_location_id_subsidiary_id_fkey';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- Like the former FK, these INSERT checks admit a trusted owner's replica
-- restore: a frozen declaration can legitimately have no surviving live node.
-- The existing ALWAYS version-row trigger independently refuses every re-key.
CREATE TRIGGER boundary_require_live_node BEFORE INSERT ON public.inventory_boundary_subsidiaries
FOR EACH ROW EXECUTE FUNCTION public.boundary_require_live_node();
CREATE TRIGGER boundary_require_live_node BEFORE INSERT ON public.inventory_boundary_sites
FOR EACH ROW EXECUTE FUNCTION public.boundary_require_live_node();

CREATE FUNCTION "public"."boundary_remove_open_node"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF current_setting('session_replication_role') = 'replica' AND session_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN RETURN OLD; END IF;
  -- Each post-lock statement must see declarations committed while the
  -- deleting transaction waited for this node or its version headers.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'Deleting a boundary node requires READ COMMITTED' USING ERRCODE = '25000';
  END IF;
  IF TG_TABLE_NAME = 'subsidiaries' THEN
    PERFORM FROM public.inventory_boundaries b
      JOIN public.inventory_boundary_subsidiaries s ON s.boundary_id = b.id
      WHERE s.subsidiary_id = OLD.id AND s.organisation_id = OLD.organisation_id AND b.frozen_at IS NULL
      ORDER BY b.id FOR UPDATE OF b;
    DELETE FROM public.inventory_boundary_subsidiaries s USING public.inventory_boundaries b
      WHERE b.id = s.boundary_id AND s.subsidiary_id = OLD.id AND s.organisation_id = OLD.organisation_id AND b.frozen_at IS NULL;
  ELSE
    PERFORM FROM public.inventory_boundaries b JOIN public.inventory_boundary_sites s ON s.boundary_id = b.id
      WHERE s.location_id = OLD.id AND s.subsidiary_id = OLD.subsidiary_id AND b.frozen_at IS NULL
      ORDER BY b.id FOR UPDATE OF b;
    DELETE FROM public.inventory_boundary_sites s USING public.inventory_boundaries b
      WHERE b.id = s.boundary_id AND s.location_id = OLD.id AND s.subsidiary_id = OLD.subsidiary_id AND b.frozen_at IS NULL;
  END IF;
  RETURN OLD;
END
$fn$;
CREATE TRIGGER boundary_remove_open_node BEFORE DELETE ON public.subsidiaries
FOR EACH ROW EXECUTE FUNCTION public.boundary_remove_open_node();
CREATE TRIGGER boundary_remove_open_node BEFORE DELETE ON public.locations
FOR EACH ROW EXECUTE FUNCTION public.boundary_remove_open_node();

-- AFTER INSERT waits for the live PK check, including an overlapping delete
-- of the original node. A retained snapshot reserves its UUID across tenants.
CREATE FUNCTION "public"."boundary_preserve_node_identity"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  previous_id uuid;
  referenced boolean;
BEGIN
  IF current_setting('session_replication_role') = 'replica' AND session_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID) THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'subsidiaries' THEN
      IF (OLD.id, OLD.organisation_id) IS NOT DISTINCT FROM (NEW.id, NEW.organisation_id) THEN RETURN NULL; END IF;
    ELSE
      IF (OLD.id, OLD.subsidiary_id) IS NOT DISTINCT FROM (NEW.id, NEW.subsidiary_id) THEN RETURN NULL; END IF;
    END IF;
    previous_id := OLD.id;
  END IF;
  -- After a concurrent delete releases the PK, the lookup must also see a
  -- declaration frozen since this transaction's first statement.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'Allocating a boundary node identity requires READ COMMITTED' USING ERRCODE = '25000';
  END IF;
  IF TG_TABLE_NAME = 'subsidiaries' THEN
    SELECT EXISTS (SELECT FROM public.inventory_boundary_subsidiaries WHERE subsidiary_id IN (previous_id, NEW.id)) INTO referenced;
  ELSE
    SELECT EXISTS (SELECT FROM public.inventory_boundary_sites WHERE location_id IN (previous_id, NEW.id)) INTO referenced;
  END IF;
  IF referenced THEN
    RAISE EXCEPTION 'An inventory boundary retains this node identity' USING ERRCODE = '23503';
  END IF;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER boundary_preserve_node_identity AFTER INSERT OR UPDATE ON public.subsidiaries
FOR EACH ROW EXECUTE FUNCTION public.boundary_preserve_node_identity();
CREATE TRIGGER boundary_preserve_node_identity AFTER INSERT OR UPDATE ON public.locations
FOR EACH ROW EXECUTE FUNCTION public.boundary_preserve_node_identity();

ALTER TABLE public.inventory_boundary_subsidiaries ENABLE ALWAYS TRIGGER boundary_require_live_node;
ALTER TABLE public.inventory_boundary_sites ENABLE ALWAYS TRIGGER boundary_require_live_node;
ALTER TABLE public.subsidiaries ENABLE ALWAYS TRIGGER boundary_remove_open_node;
ALTER TABLE public.locations ENABLE ALWAYS TRIGGER boundary_remove_open_node;
ALTER TABLE public.subsidiaries ENABLE ALWAYS TRIGGER boundary_preserve_node_identity;
ALTER TABLE public.locations ENABLE ALWAYS TRIGGER boundary_preserve_node_identity;

REVOKE ALL ON FUNCTION public.boundary_require_live_node(), public.boundary_remove_open_node(),
  public.boundary_preserve_node_identity() FROM PUBLIC;
DO $acl$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.boundary_require_live_node(), public.boundary_remove_open_node(),
      public.boundary_preserve_node_identity() FROM anon, authenticated, service_role;
  END IF;
END
$acl$;
COMMIT;
