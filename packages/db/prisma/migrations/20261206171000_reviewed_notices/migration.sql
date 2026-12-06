BEGIN;

-- The reviewed bilingual edition is installed by migration after legal review.
-- No reviewed edition is supplied with this schema.
CREATE TABLE public.reviewed_notices (
  kind text NOT NULL CHECK (kind IN ('kvkk_disclosure','kvkk_explicit_consent')),
  version text NOT NULL CHECK (length(btrim(version)) BETWEEN 1 AND 80 AND version NOT ILIKE 'placeholder%'),
  published_at timestamptz NOT NULL,
  tr text NOT NULL CHECK (length(btrim(tr)) > 0),
  en text NOT NULL CHECK (length(btrim(en)) > 0),
  PRIMARY KEY (kind, version),
  UNIQUE (kind, published_at)
);
ALTER TABLE public.reviewed_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consents ADD COLUMN registration_origin boolean NOT NULL DEFAULT false;
REVOKE ALL ON public.reviewed_notices FROM PUBLIC;
DO $roles$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN
    GRANT SELECT ON public.reviewed_notices TO tonyai_runtime;
    GRANT INSERT (registration_origin) ON public.consents TO tonyai_runtime;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.reviewed_notices FROM anon, authenticated, service_role;
  END IF;
END
$roles$;

CREATE FUNCTION "public"."reviewed_notice_publication"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'A reviewed edition is immutable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('tonyai.notice.publication'), 0);
  IF NEW.kind = 'kvkk_explicit_consent' AND NOT EXISTS (SELECT FROM public.reviewed_notices WHERE kind = 'kvkk_disclosure') THEN
    RAISE EXCEPTION 'Publish the disclosure before the separate consent';
  END IF;
  IF NEW.published_at > statement_timestamp() THEN
    RAISE EXCEPTION 'Publication must take effect in the publishing transaction';
  END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.reviewed_notice_publication() FROM PUBLIC;
DO $clients$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.reviewed_notice_publication() FROM anon, authenticated, service_role;
  END IF;
END
$clients$;
CREATE TRIGGER reviewed_notice_publication BEFORE INSERT OR UPDATE OR DELETE ON public.reviewed_notices
FOR EACH ROW EXECUTE FUNCTION public.reviewed_notice_publication();
ALTER TABLE public.reviewed_notices ENABLE ALWAYS TRIGGER reviewed_notice_publication;

ALTER TABLE public.consents DROP CONSTRAINT consents_kind_known;
ALTER TABLE public.consents ADD CONSTRAINT consents_kind_known
  CHECK (kind IN ('kvkk_registration','kvkk_disclosure','kvkk_explicit_consent'));

-- The direct client's own signed identity is the only argument. The receipt
-- table stays private, including for an identity with multiple memberships.
DO $install$
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    RETURN;
  END IF;
  EXECUTE $ddl$
CREATE FUNCTION public.current_identity_has_reviewed_notices() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
  SELECT NOT EXISTS (
    SELECT 1 FROM (
      SELECT DISTINCT ON (kind) kind, version
      FROM public.reviewed_notices ORDER BY kind, published_at DESC
    ) AS current WHERE NOT EXISTS (
      SELECT 1 FROM public.consents AS c WHERE c.profile_id = (SELECT auth.uid())
        AND c.kind = current.kind AND c.text_version = current.version
    )
  )
$body$
  $ddl$;
REVOKE ALL ON FUNCTION public.current_identity_has_reviewed_notices() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.current_identity_has_reviewed_notices() TO authenticated;
END
$install$;

-- Keep each existing tenant policy. A protected direct read or write also
-- requires the identity's current receipts. API bootstrap uses the runtime role.
DO $policy$
DECLARE target record;
BEGIN
  FOR target IN SELECT DISTINCT schemaname, tablename FROM pg_catalog.pg_policies
    WHERE (schemaname = 'public' OR (schemaname = 'storage' AND tablename = 'objects'))
      AND (roles && ARRAY['authenticated','public']::name[])
  LOOP
    EXECUTE format('CREATE POLICY reviewed_notice_access ON %I.%I AS RESTRICTIVE FOR ALL TO authenticated
      USING ((SELECT public.current_identity_has_reviewed_notices()))
      WITH CHECK ((SELECT public.current_identity_has_reviewed_notices()))', target.schemaname, target.tablename);
  END LOOP;
END
$policy$;

COMMIT;
