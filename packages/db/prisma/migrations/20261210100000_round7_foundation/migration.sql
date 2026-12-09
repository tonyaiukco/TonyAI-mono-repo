BEGIN;
-- AlterTable
ALTER TABLE "organisations" ADD COLUMN     "archived_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "subsidiaries" ADD COLUMN     "creator_id" UUID;

-- AlterTable
ALTER TABLE "locations" ADD COLUMN     "creator_id" UUID;

-- CreateTable
CREATE TABLE "hidden_organisations" (
    "user_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,

    CONSTRAINT "hidden_organisations_pkey" PRIMARY KEY ("user_id","organisation_id")
);

-- CreateTable
CREATE TABLE "hidden_companies" (
    "user_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,

    CONSTRAINT "hidden_companies_pkey" PRIMARY KEY ("user_id","subsidiary_id")
);

-- CreateTable
CREATE TABLE "platform_staff" (
    "user_id" UUID NOT NULL,

    CONSTRAINT "platform_staff_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "platform_organisation_events" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "organisation_name" TEXT NOT NULL,
    "actor_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_organisation_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "issued_organisation_ids" (
    "id" UUID NOT NULL,

    CONSTRAINT "issued_organisation_ids_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "platform_organisation_events_organisation_id_created_at_idx" ON "platform_organisation_events"("organisation_id", "created_at");

-- AddForeignKey
ALTER TABLE "hidden_organisations" ADD CONSTRAINT "hidden_organisations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hidden_organisations" ADD CONSTRAINT "hidden_organisations_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hidden_companies" ADD CONSTRAINT "hidden_companies_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hidden_companies" ADD CONSTRAINT "hidden_companies_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_staff" ADD CONSTRAINT "platform_staff_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public.platform_organisation_events ADD CONSTRAINT platform_organisation_events_action_check
  CHECK (action IN ('create', 'archive', 'restore', 'delete'));

-- A creation event proves the individual actor only for its exact entity and tenant.
-- Multiple events, system-created nodes and nodes without history remain unknown.
WITH creators AS (
  SELECT entity_id, organisation_id, min(user_id::text)::uuid AS actor
  FROM public.audit_log WHERE entity = 'subsidiary' AND action = 'create'
  GROUP BY entity_id, organisation_id HAVING count(*) = 1 AND count(user_id) = 1
)
UPDATE public.subsidiaries s SET creator_id = c.actor
FROM creators c WHERE c.entity_id = s.id::text AND c.organisation_id = s.organisation_id;

WITH creators AS (
  SELECT entity_id, organisation_id, min(user_id::text)::uuid AS actor
  FROM public.audit_log WHERE entity = 'location' AND action = 'create'
  GROUP BY entity_id, organisation_id HAVING count(*) = 1 AND count(user_id) = 1
)
UPDATE public.locations l SET creator_id = c.actor
FROM creators c, public.subsidiaries s
WHERE c.entity_id = l.id::text AND s.id = l.subsidiary_id AND c.organisation_id = s.organisation_id;

-- Reserve existing and historically evidenced tenant IDs. The registry has no
-- foreign key so deleting a tenant cannot release its identity for reuse.
INSERT INTO public.issued_organisation_ids (id)
SELECT id FROM public.organisations UNION SELECT organisation_id FROM public.audit_log WHERE organisation_id IS NOT NULL;

CREATE FUNCTION "public"."claim_organisation_identity"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO public.issued_organisation_ids (id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TA035', MESSAGE = 'organisation_id_retired';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER claim_organisation_identity AFTER INSERT ON public.organisations
FOR EACH ROW EXECUTE FUNCTION public.claim_organisation_identity();
ALTER TABLE public.organisations ENABLE ALWAYS TRIGGER claim_organisation_identity;

CREATE FUNCTION "public"."organisation_identity_fixed"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION USING ERRCODE = 'TA035', MESSAGE = 'Organisation identity is immutable';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER organisation_identity_fixed BEFORE UPDATE OF id ON public.organisations
FOR EACH ROW EXECUTE FUNCTION public.organisation_identity_fixed();
ALTER TABLE public.organisations ENABLE ALWAYS TRIGGER organisation_identity_fixed;

ALTER TABLE public.hidden_companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hidden_organisations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_organisation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.issued_organisation_ids ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.hidden_companies, public.hidden_organisations, public.platform_staff,
  public.platform_organisation_events, public.issued_organisation_ids FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_organisation_identity(), public.organisation_identity_fixed() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.hidden_companies, public.hidden_organisations, public.platform_staff,
      public.platform_organisation_events, public.issued_organisation_ids FROM anon, authenticated, service_role;
    REVOKE ALL ON FUNCTION public.claim_organisation_identity(), public.organisation_identity_fixed() FROM anon, authenticated, service_role;
    GRANT SELECT ON public.hidden_companies, public.hidden_organisations TO authenticated;
    CREATE POLICY reviewed_notice_access ON public.hidden_companies AS RESTRICTIVE FOR ALL TO authenticated
      USING ((SELECT public.current_identity_has_reviewed_notices()))
      WITH CHECK ((SELECT public.current_identity_has_reviewed_notices()));
    CREATE POLICY reviewed_notice_access ON public.hidden_organisations AS RESTRICTIVE FOR ALL TO authenticated
      USING ((SELECT public.current_identity_has_reviewed_notices()))
      WITH CHECK ((SELECT public.current_identity_has_reviewed_notices()));
    CREATE POLICY hidden_companies_self ON public.hidden_companies FOR SELECT TO authenticated
      USING (user_id = (SELECT auth.uid()));
    CREATE POLICY hidden_organisations_self ON public.hidden_organisations FOR SELECT TO authenticated
      USING (user_id = (SELECT auth.uid()));
  END IF;
END $$;

GRANT SELECT, INSERT, DELETE ON public.hidden_companies, public.hidden_organisations TO tonyai_runtime;
GRANT SELECT ON public.platform_staff TO tonyai_runtime;
GRANT SELECT, INSERT ON public.platform_organisation_events TO tonyai_runtime;
GRANT UPDATE (archived_at) ON public.organisations TO tonyai_runtime;
COMMIT;
