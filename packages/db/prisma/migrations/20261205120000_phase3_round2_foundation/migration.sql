-- phase3-round2-foundation (PR1 of Phase 3 Round 2): the durable facts and
-- contracts the Round 2 workflows build on, additive and backwards compatible
-- with the previous application revision (design "Migration Plan").
--
-- Order:
--   1. `organisation_memberships`: one row per person and organisation,
--      back-filled from every profile that has an organisation; the
--      `profiles_home_membership` bridge keeps the home membership's role in
--      step with every later write of `profiles.role` (both revisions);
--   2. the access rows and the membership notices are keyed to the membership
--      (the composite FKs that pointed at `profiles(id, organisation_id)`);
--   3. TA030 reads the holder's role in the row's own organisation;
--   4. `tenant_principal()`: every client read policy that read `profiles`
--      reads the caller's ONE active membership instead (none when the
--      identity is disabled, the membership removed, the organisation
--      offboarded, or the identity holds several — direct clients cannot
--      select one, so they fail closed);
--   5. `membership_access_removals`, written by a trigger on every access-row
--      delete, back-filled from legacy removal audit rows (unknown categories
--      stay unknown);
--   6. `invitation_issuances`, bridged from `invitations` and back-filled
--      (no outstanding link gains validity: every one keeps its Auth link's
--      own lifetime);
--   7. a consent receipt is unique per person, kind and notice version;
--   8. `review_assignments` (written by the API in the submit transaction);
--   9. `boundary_declarations` and their rows, initialised from each
--      organisation-year's highest version and kept identical to it by
--      statement triggers on the six version tables;
--  10. `reporting_year_closures` and their exclusions (no writer: K2, PR3);
--  11. `locations.retired_at` / `retired_by` (no writer: PR2);
--  12. RLS on, client privileges off, the runtime role's grants.
--
-- Hand-written around `prisma migrate diff` output. It drops no index: the raw
-- NULLS NOT DISTINCT index "activity_records_reporting_entity_period_category_key"
-- is untouched. `audit_log` is append-only and is only READ here.

SET LOCAL lock_timeout = '5s';

-- Every table a back-fill below copies, and whose later writes a trigger below
-- carries, is closed to writes for the migration's transaction (reads go on):
-- no write of the previous revision can fall between a back-fill and the
-- trigger that would have carried it.
LOCK TABLE "profiles", "invitations", "user_subsidiary_access", "inventory_boundaries", "inventory_boundary_subsidiaries",
  "inventory_boundary_sites", "inventory_attribution_policies", "inventory_applicability_cells", "inventory_sources"
  IN SHARE ROW EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------
-- 1. Organisation memberships
-- ---------------------------------------------------------------------------

CREATE TABLE "organisation_memberships" (
    "profile_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "role" "UserRole" NOT NULL,
    "removed_at" TIMESTAMPTZ(6),
    "removed_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT transaction_timestamp(),

    CONSTRAINT "organisation_memberships_pkey" PRIMARY KEY ("profile_id","organisation_id")
);
CREATE INDEX "organisation_memberships_organisation_id_idx" ON "organisation_memberships"("organisation_id");
ALTER TABLE "organisation_memberships" ADD CONSTRAINT "organisation_memberships_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "organisation_memberships" ADD CONSTRAINT "organisation_memberships_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- Every profile that belongs to an organisation holds its membership, with
-- the role it holds there today; a profile without one (none in the product)
-- gains nothing. Re-running the statement adds nothing.
INSERT INTO "organisation_memberships" ("profile_id", "organisation_id", "role", "created_at")
SELECT p."id", p."organisation_id", p."role", p."created_at"
  FROM "profiles" p
 WHERE p."organisation_id" IS NOT NULL
ON CONFLICT ("profile_id", "organisation_id") DO NOTHING;

-- The bridge: `profiles.role` and `profiles.organisation_id` are the home
-- membership's mirror, and every writer of them (this revision and the
-- previous one) carries a role change there in the same statement. A
-- profile's home organisation is fixed: no product path moves one, and a move
-- would hand the target organisation's membership the home role. A profile is
-- given its home once (created with it, or placed from none) and loses it only
-- by the organisation's deletion — refused while that organisation's access
-- rows exist (the 23503 the old composite key raised), and otherwise ending the
-- old home membership with it.
CREATE FUNCTION "public"."profiles_home_membership"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."organisation_id" IS DISTINCT FROM OLD."organisation_id" AND OLD."organisation_id" IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM "public"."user_subsidiary_access" u
                WHERE u."user_id" = OLD."id" AND u."organisation_id" = OLD."organisation_id") THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'update or delete on table "profiles" violates foreign key constraint "user_subsidiary_access_user_id_organisation_id_fkey" on table "user_subsidiary_access"',
        DETAIL = format('Profile %s still holds access rows in organisation %s.', OLD."id", OLD."organisation_id");
    END IF;
    IF NEW."organisation_id" IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'update on table "profiles" violates foreign key constraint "organisation_memberships_profile_id_fkey": a profile''s home organisation is fixed',
        DETAIL = format('Profile %s cannot move from organisation %s to %s.', OLD."id", OLD."organisation_id", NEW."organisation_id");
    END IF;
    UPDATE "public"."organisation_memberships"
       SET "removed_at" = COALESCE("removed_at", pg_catalog.transaction_timestamp())
     WHERE "profile_id" = OLD."id" AND "organisation_id" = OLD."organisation_id";
    RETURN NULL;
  END IF;
  IF NEW."organisation_id" IS NULL THEN
    RETURN NULL;
  END IF;
  -- A role change touches the role alone: an ended membership stays ended.
  IF TG_OP = 'UPDATE' AND NEW."organisation_id" IS NOT DISTINCT FROM OLD."organisation_id" THEN
    UPDATE "public"."organisation_memberships" m
       SET "role" = NEW."role"
     WHERE m."profile_id" = NEW."id" AND m."organisation_id" = NEW."organisation_id"
       AND m."role" IS DISTINCT FROM NEW."role";
    RETURN NULL;
  END IF;
  -- Given a home (created with one, or placed from none): a membership of that
  -- organisation held already keeps its own role — the profile's is not copied
  -- over it — and is refused unless the two agree.
  IF EXISTS (SELECT 1 FROM "public"."organisation_memberships" m
              WHERE m."profile_id" = NEW."id" AND m."organisation_id" = NEW."organisation_id"
                AND m."role" IS DISTINCT FROM NEW."role") THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = format('home_membership_role_mismatch: profile %s holds another role in organisation %s', NEW."id", NEW."organisation_id");
  END IF;
  INSERT INTO "public"."organisation_memberships" ("profile_id", "organisation_id", "role")
  VALUES (NEW."id", NEW."organisation_id", NEW."role")
  ON CONFLICT ("profile_id", "organisation_id") DO NOTHING;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."profiles_home_membership"() FROM PUBLIC;

CREATE TRIGGER "profiles_home_membership"
  AFTER INSERT OR UPDATE OF "role", "organisation_id" ON "profiles"
  FOR EACH ROW EXECUTE FUNCTION "public"."profiles_home_membership"();
ALTER TABLE "profiles" ENABLE ALWAYS TRIGGER "profiles_home_membership";

-- ---------------------------------------------------------------------------
-- 2. Access rows and membership notices belong to a membership
-- ---------------------------------------------------------------------------

ALTER TABLE "user_subsidiary_access" DROP CONSTRAINT "user_subsidiary_access_user_id_organisation_id_fkey";
ALTER TABLE "user_subsidiary_access" ADD CONSTRAINT "user_subsidiary_access_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "user_subsidiary_access" ADD CONSTRAINT "user_subsidiary_access_user_id_organisation_id_fkey" FOREIGN KEY ("user_id", "organisation_id") REFERENCES "organisation_memberships"("profile_id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "membership_notices" DROP CONSTRAINT "membership_notices_profile_id_organisation_id_fkey";
ALTER TABLE "membership_notices" ADD CONSTRAINT "membership_notices_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "profiles"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "membership_notices" ADD CONSTRAINT "membership_notices_profile_id_organisation_id_fkey" FOREIGN KEY ("profile_id", "organisation_id") REFERENCES "organisation_memberships"("profile_id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- ---------------------------------------------------------------------------
-- 3. TA030 in the row's own organisation
-- ---------------------------------------------------------------------------

-- The holder's role is the role of the membership the row belongs to, read
-- FOR SHARE as the profile was: a concurrent change of that membership to an
-- organisation-wide role commits first and is seen, or waits for this row.
-- The masterkey a super_admin row presupposes is the organisation's own. A
-- definer now: the memberships it reads are API-only, and TA030 holds for
-- every writer (the service role's included), as it did reading profiles.
CREATE OR REPLACE FUNCTION "public"."user_subsidiary_access_role_holder"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  holder_role text;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW."user_id" IS NOT DISTINCT FROM OLD."user_id"
     AND NEW."organisation_id" IS NOT DISTINCT FROM OLD."organisation_id"
     AND NEW."role" IS NOT DISTINCT FROM OLD."role" THEN
    RETURN NEW;
  END IF;
  SELECT m."role"::text INTO holder_role
    FROM "public"."organisation_memberships" m
   WHERE m."profile_id" = NEW."user_id"
     AND m."organisation_id" = NEW."organisation_id"
     FOR SHARE;
  IF holder_role IN ('masterkey', 'auditor') THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA030',
      MESSAGE = format('access_role_mismatch: %s is a %s of the whole organisation and holds no company row (subsidiary %s)',
        NEW."user_id", holder_role, NEW."subsidiary_id");
  END IF;
  IF NEW."role" = 'super_admin'::"public"."UserRole" AND NOT EXISTS (
       SELECT 1 FROM "public"."organisation_memberships" k
        WHERE k."organisation_id" = NEW."organisation_id"
          AND k."role" = 'masterkey'::"public"."UserRole"
     ) THEN
    RAISE EXCEPTION 'A super_admin needs a masterkey in its organisation'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;

-- The profile's role is its home membership's: only that organisation's rows count.
CREATE OR REPLACE FUNCTION "public"."profiles_org_role_holds_no_company"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF NEW."role" IN ('masterkey'::"public"."UserRole", 'auditor'::"public"."UserRole")
     AND EXISTS (SELECT 1 FROM "public"."user_subsidiary_access" u
                  WHERE u."user_id" = NEW."id" AND u."organisation_id" IS NOT DISTINCT FROM NEW."organisation_id") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA030',
      MESSAGE = format('access_role_mismatch: %s holds company rows and is not made a %s before they are withdrawn',
        NEW."id", NEW."role");
  END IF;
  RETURN NEW;
END
$fn$;

-- The same rule on the membership itself, for every organisation.
CREATE FUNCTION "public"."organisation_memberships_role_holder"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF NEW."role" IN ('masterkey'::"public"."UserRole", 'auditor'::"public"."UserRole")
     AND EXISTS (SELECT 1 FROM "public"."user_subsidiary_access" u
                  WHERE u."user_id" = NEW."profile_id" AND u."organisation_id" = NEW."organisation_id") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA030',
      MESSAGE = format('access_role_mismatch: %s holds company rows in %s and is not made a %s there before they are withdrawn',
        NEW."profile_id", NEW."organisation_id", NEW."role");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."organisation_memberships_role_holder"() FROM PUBLIC;

CREATE TRIGGER "organisation_memberships_role_holder"
  BEFORE INSERT OR UPDATE OF "role" ON "organisation_memberships"
  FOR EACH ROW EXECUTE FUNCTION "public"."organisation_memberships_role_holder"();
ALTER TABLE "organisation_memberships" ENABLE ALWAYS TRIGGER "organisation_memberships_role_holder";

-- ---------------------------------------------------------------------------
-- 4. Client read policies resolve one active membership
-- ---------------------------------------------------------------------------

-- The caller's principal for a direct (PostgREST) read: the membership of
-- `auth.uid()` that is active — not removed, the identity not disabled, the
-- organisation not offboarded — when it is the ONLY active one. A direct
-- client sends no organisation selection, so an identity with several active
-- memberships reads nothing through these policies (fail closed). Same
-- columns as the profile it replaces in each policy: id, organisation_id, role.
CREATE FUNCTION "public"."tenant_principal"() RETURNS TABLE ("id" uuid, "organisation_id" uuid, "role" "public"."UserRole")
LANGUAGE sql
STABLE
SECURITY DEFINER
ROWS 1
SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH active AS (
    SELECT m."profile_id", m."organisation_id", m."role"
      FROM "public"."organisation_memberships" m
      JOIN "public"."profiles" p ON p."id" = m."profile_id"
      JOIN "public"."organisations" o ON o."id" = m."organisation_id"
     WHERE m."profile_id" = (SELECT "auth"."uid"())
       AND m."removed_at" IS NULL
       AND p."disabled_at" IS NULL
       AND o."offboarded_at" IS NULL
  )
  SELECT a."profile_id", a."organisation_id", a."role"
    FROM active a
   WHERE (SELECT count(*) FROM active) = 1
$fn$;
REVOKE ALL ON FUNCTION "public"."tenant_principal"() FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping tenant_principal grants';
    RETURN;
  END IF;
  REVOKE ALL ON FUNCTION "public"."tenant_principal"() FROM anon, service_role;
  GRANT EXECUTE ON FUNCTION "public"."tenant_principal"() TO authenticated;
END
$$;

-- Each policy below is its current text with `profiles p` read as
-- `public.tenant_principal() p`; nothing else changes.
ALTER POLICY activity_record_evidence_select_scoped ON "public".activity_record_evidence
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = activity_record_evidence.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (EXISTS ( SELECT 1
                   FROM activity_records ar
                  WHERE ((ar.id = activity_record_evidence.activity_record_id) AND (((ar.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT category_entered_by_central_reporter(usa.subsidiary_id, ar.category)))) OR (ar.created_by = ( SELECT auth.uid() AS uid)))))))))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY activity_records_select_scoped ON "public".activity_records
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = activity_records.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((activity_records.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT category_entered_by_central_reporter(usa.subsidiary_id, activity_records.category)))) OR (activity_records.created_by = ( SELECT auth.uid() AS uid)))))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY audit_log_select_scoped ON "public".audit_log
  USING (EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id IS NOT NULL) AND (p.organisation_id = audit_log.organisation_id))));

ALTER POLICY bulk_mappings_select_scoped ON "public".bulk_mappings
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = bulk_mappings.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON (((s.id = usa.subsidiary_id) AND (s.organisation_id = usa.organisation_id))))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.kind = 'central_reporter'::text) AND (usa.organisation_id = bulk_mappings.organisation_id) AND (p.organisation_id = bulk_mappings.organisation_id) AND (bulk_mappings.category = ANY (usa.categories)) AND ((bulk_mappings.subsidiary_id IS NULL) OR (bulk_mappings.subsidiary_id = usa.subsidiary_id))))));

ALTER POLICY bulk_rows_select_scoped ON "public".bulk_rows
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = bulk_rows.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR ((subsidiary_id IS NULL) AND (uploaded_by = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = bulk_rows.organisation_id))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = bulk_rows.subsidiary_id) AND (p.organisation_id = bulk_rows.organisation_id) AND (s.organisation_id = bulk_rows.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((bulk_rows.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT category_entered_by_central_reporter(usa.subsidiary_id, bulk_rows.category)))) OR (bulk_rows.uploaded_by = ( SELECT auth.uid() AS uid)))))));

ALTER POLICY evidence_select_scoped ON "public".evidence
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = evidence.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (evidence.uploaded_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
                   FROM (activity_record_evidence l
                     JOIN activity_records ar ON ((ar.id = l.activity_record_id)))
                  WHERE ((l.evidence_id = evidence.id) AND (((ar.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT category_entered_by_central_reporter(usa.subsidiary_id, ar.category)))) OR (ar.created_by = ( SELECT auth.uid() AS uid)))))))))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY fuel_accounts_select_scoped ON "public".fuel_accounts
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_accounts.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_accounts.subsidiary_id) AND ((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) AND (p.organisation_id = fuel_accounts.organisation_id) AND (s.organisation_id = fuel_accounts.organisation_id)))));

ALTER POLICY fuel_batches_select_scoped ON "public".fuel_batches
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_batches.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_batches.subsidiary_id) AND (p.organisation_id = fuel_batches.organisation_id) AND (s.organisation_id = fuel_batches.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((fuel_batches.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT category_entered_by_central_reporter(usa.subsidiary_id, fuel_batches.category)))) OR (fuel_batches.created_by = ( SELECT auth.uid() AS uid)))))));

ALTER POLICY fuel_rows_select_scoped ON "public".fuel_rows
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_rows.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR ((fuel_batch_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM fuel_batches b
  WHERE ((b.id = fuel_rows.fuel_batch_id) AND (b.organisation_id = fuel_rows.organisation_id))))) OR ((fuel_batch_id IS NULL) AND ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_rows.organisation_id) AND (fuel_rows.holder_id = p.id) AND ((fuel_rows.subsidiary_id IS NULL) OR (EXISTS ( SELECT 1
           FROM user_subsidiary_access hu
          WHERE ((hu.user_id = p.id) AND (hu.role = 'standard_user'::"UserRole")))))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_rows.subsidiary_id) AND (p.organisation_id = fuel_rows.organisation_id) AND (s.organisation_id = fuel_rows.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((
        CASE
            WHEN (fuel_rows.usage = 'stationary'::text) THEN 'Fuel'::text
            ELSE 'Mobile Combustion'::text
        END = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT category_entered_by_central_reporter(usa.subsidiary_id,
        CASE
            WHEN (fuel_rows.usage = 'stationary'::text) THEN 'Fuel'::text
            ELSE 'Mobile Combustion'::text
        END)))))))))));

ALTER POLICY import_batches_select_scoped ON "public".import_batches
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = import_batches.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR ((uploaded_by = ( SELECT auth.uid() AS uid)) AND (cardinality(subsidiary_ids) > 0) AND (EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = import_batches.organisation_id)))) AND (NOT (EXISTS ( SELECT 1
   FROM unnest(import_batches.subsidiary_ids) sid(sid)
  WHERE (NOT (EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
          WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = sid.sid) AND (s.organisation_id = import_batches.organisation_id))))))))));

ALTER POLICY inventory_applicability_cells_select_scoped ON "public".inventory_applicability_cells
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = inventory_applicability_cells.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY inventory_attribution_policies_select_scoped ON "public".inventory_attribution_policies
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = inventory_attribution_policies.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY inventory_boundaries_select_scoped ON "public".inventory_boundaries
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = inventory_boundaries.organisation_id)))) OR (EXISTS ( SELECT 1
   FROM ((inventory_boundary_subsidiaries bs
     JOIN user_subsidiary_access usa ON ((usa.subsidiary_id = bs.subsidiary_id)))
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
  WHERE ((bs.boundary_id = inventory_boundaries.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = inventory_boundaries.organisation_id)))));

ALTER POLICY inventory_boundary_sites_select_scoped ON "public".inventory_boundary_sites
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = inventory_boundary_sites.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY inventory_boundary_subsidiaries_select_scoped ON "public".inventory_boundary_subsidiaries
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = inventory_boundary_subsidiaries.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY inventory_sources_select_scoped ON "public".inventory_sources
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = inventory_sources.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY locations_select_scoped ON "public".locations
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = locations.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY network_gas_compositions_select_scoped ON "public".network_gas_compositions
  USING ((EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = network_gas_compositions.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = network_gas_compositions.subsidiary_id) AND ((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) AND (p.organisation_id = network_gas_compositions.organisation_id) AND (s.organisation_id = network_gas_compositions.organisation_id)))));

ALTER POLICY organisations_select_own_org ON "public".organisations
  USING (id = ( SELECT p.organisation_id
   FROM public.tenant_principal() p
  WHERE (p.id = ( SELECT auth.uid() AS uid))));

ALTER POLICY period_locks_select_scoped ON "public".period_locks
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = period_locks.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY subsidiaries_select_scoped ON "public".subsidiaries
  USING ((EXISTS ( SELECT 1
   FROM (user_subsidiary_access usa
     JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
  WHERE ((usa.subsidiary_id = subsidiaries.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = subsidiaries.organisation_id)))) OR (EXISTS ( SELECT 1
   FROM public.tenant_principal() p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = subsidiaries.organisation_id)))));

ALTER POLICY subsidiary_denominators_select_scoped ON "public".subsidiary_denominators
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = subsidiary_denominators.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY subsidiary_logos_select_scoped ON "public".subsidiary_logos
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = subsidiary_logos.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

ALTER POLICY targets_select_scoped ON "public".targets
  USING (EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = targets.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN public.tenant_principal() p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id)))) OR (EXISTS ( SELECT 1
           FROM public.tenant_principal() p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))));

-- A person's own access rows: those of the one active membership only — two
-- active memberships, or an ended one, show none through a direct client.
ALTER POLICY "user_subsidiary_access_select_own" ON "public"."user_subsidiary_access"
  USING (("user_id" = (SELECT "auth"."uid"())) AND ("organisation_id" = (SELECT p."organisation_id" FROM "public"."tenant_principal"() p)));

-- The closed-category mask answers only a caller whose one active membership
-- is the company's organisation (a row kept from an ended membership answers
-- nothing).
CREATE OR REPLACE FUNCTION "public"."category_entered_by_central_reporter"(subsidiary uuid, category text)
  RETURNS boolean
  LANGUAGE sql STABLE STRICT SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT EXISTS (
           SELECT 1 FROM "public"."user_subsidiary_access" own
            WHERE own."user_id" = (SELECT "auth"."uid"())
              AND own."subsidiary_id" = subsidiary
              AND own."kind" = 'assigned'
              AND own."organisation_id" = (SELECT p."organisation_id" FROM "public"."tenant_principal"() p)
         )
     AND EXISTS (
           SELECT 1 FROM "public"."user_subsidiary_access" g
            WHERE g."subsidiary_id" = subsidiary
              AND g."kind" = 'central_reporter'
              AND category = ANY (g."categories")
         )
$fn$;

-- ---------------------------------------------------------------------------
-- 5. Withdrawn access, kept apart from the effective grants
-- ---------------------------------------------------------------------------

CREATE TABLE "membership_access_removals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "profile_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "kind" TEXT,
    "role" "UserRole",
    "categories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "categories_known" BOOLEAN NOT NULL,
    "source" TEXT NOT NULL,
    "audit_log_id" UUID,
    "removed_at" TIMESTAMPTZ(6) NOT NULL,
    "removed_by" UUID,
    "restored_at" TIMESTAMPTZ(6),
    "restored_by" UUID,

    CONSTRAINT "membership_access_removals_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "membership_access_removals_audit_log_id_key" ON "membership_access_removals"("audit_log_id");
CREATE INDEX "membership_access_removals_profile_id_organisation_id_subsi_idx" ON "membership_access_removals"("profile_id", "organisation_id", "subsidiary_id");
CREATE INDEX "membership_access_removals_subsidiary_id_organisation_id_idx" ON "membership_access_removals"("subsidiary_id", "organisation_id");
ALTER TABLE "membership_access_removals" ADD CONSTRAINT "membership_access_removals_profile_id_organisation_id_fkey" FOREIGN KEY ("profile_id", "organisation_id") REFERENCES "organisation_memberships"("profile_id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "membership_access_removals" ADD CONSTRAINT "membership_access_removals_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "membership_access_removals"
  ADD CONSTRAINT "membership_access_removals_kind_check" CHECK ("kind" IS NULL OR "kind" IN ('assigned', 'central_reporter')),
  ADD CONSTRAINT "membership_access_removals_role_check" CHECK ("role" IS NULL OR "role" IN ('super_admin'::"UserRole", 'standard_user'::"UserRole")),
  ADD CONSTRAINT "membership_access_removals_categories_check" CHECK ("categories" IS NOT NULL AND ("categories_known" OR "categories" = '{}'::text[])),
  ADD CONSTRAINT "membership_access_removals_source_check" CHECK (
    ("source" = 'removal' AND "audit_log_id" IS NULL AND "kind" IS NOT NULL AND "role" IS NOT NULL AND "categories_known")
    OR ("source" = 'audit_backfill' AND "audit_log_id" IS NOT NULL)),
  ADD CONSTRAINT "membership_access_removals_restored_check" CHECK ("restored_by" IS NULL OR "restored_at" IS NOT NULL);

-- Every access-row delete, by any writer: the row's own role, kind and
-- categories, in the deleting transaction. The actor is the one the writer
-- named for its transaction (`set_config('tonyai.actor_id', …, true)`), else
-- unknown. A row deleted with its membership (the person's or the
-- organisation's deletion) leaves nothing to restore and records nothing.
CREATE FUNCTION "public"."user_subsidiary_access_removed"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  actor text;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  actor := pg_catalog.current_setting('tonyai.actor_id', true);
  INSERT INTO "public"."membership_access_removals"
    ("profile_id", "organisation_id", "subsidiary_id", "kind", "role", "categories", "categories_known", "source", "removed_at", "removed_by")
  SELECT OLD."user_id", OLD."organisation_id", OLD."subsidiary_id", OLD."kind", OLD."role", COALESCE(OLD."categories", '{}'::text[]), true,
         'removal', pg_catalog.transaction_timestamp(),
         CASE WHEN actor ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN actor::uuid END
   WHERE EXISTS (SELECT 1 FROM "public"."organisation_memberships" m
                  WHERE m."profile_id" = OLD."user_id" AND m."organisation_id" = OLD."organisation_id")
     AND EXISTS (SELECT 1 FROM "public"."subsidiaries" s
                  WHERE s."id" = OLD."subsidiary_id" AND s."organisation_id" = OLD."organisation_id");
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."user_subsidiary_access_removed"() FROM PUBLIC;

CREATE TRIGGER "user_subsidiary_access_removed"
  AFTER DELETE ON "user_subsidiary_access"
  FOR EACH ROW EXECUTE FUNCTION "public"."user_subsidiary_access_removed"();
ALTER TABLE "user_subsidiary_access" ENABLE ALWAYS TRIGGER "user_subsidiary_access_removed";

-- Legacy removals: every `delete` of a `subsidiary_access` audit row whose
-- company and membership still exist and whose grant is not held again now.
-- Only what the row states is kept: a role or kind it does not name is null,
-- categories it does not list are unknown; its own time and actor stand.
INSERT INTO "membership_access_removals"
  ("profile_id", "organisation_id", "subsidiary_id", "kind", "role", "categories", "categories_known", "source", "audit_log_id", "removed_at", "removed_by")
SELECT m."profile_id", a."organisation_id", s."id",
       CASE WHEN a."diff"->>'kind' IN ('assigned', 'central_reporter') THEN a."diff"->>'kind' END,
       CASE WHEN a."diff"->>'role' IN ('super_admin', 'standard_user') THEN (a."diff"->>'role')::"UserRole" END,
       CASE WHEN jsonb_typeof(a."diff"->'categories') = 'array'
            THEN ARRAY(SELECT DISTINCT c FROM jsonb_array_elements_text(a."diff"->'categories') c ORDER BY c)
            ELSE '{}'::text[] END,
       COALESCE(jsonb_typeof(a."diff"->'categories') = 'array', false),
       'audit_backfill', a."id", a."created_at", a."user_id"
  FROM "audit_log" a
  JOIN "organisation_memberships" m
    ON m."profile_id"::text = a."entity_id" AND m."organisation_id" = a."organisation_id"
  JOIN "subsidiaries" s
    ON s."id"::text = a."diff"->>'subsidiaryId' AND s."organisation_id" = a."organisation_id"
 WHERE a."action" = 'delete'
   AND a."entity" = 'subsidiary_access'
   AND NOT EXISTS (
     SELECT 1 FROM "user_subsidiary_access" u
      WHERE u."user_id" = m."profile_id" AND u."subsidiary_id" = s."id"
        AND (a."diff"->>'kind' IS NULL OR u."kind" = a."diff"->>'kind'))
ON CONFLICT ("audit_log_id") DO NOTHING;

-- ---------------------------------------------------------------------------
-- 6. Invitation issuances
-- ---------------------------------------------------------------------------

CREATE TABLE "invitation_issuances" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "profile_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "recipient_email" TEXT NOT NULL,
    "issued_by" UUID,
    "issued_at" TIMESTAMPTZ(6) NOT NULL,
    "expiry_basis" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(6),
    "used_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "superseded_at" TIMESTAMPTZ(6),
    "supersedes_id" UUID,
    "origin" TEXT NOT NULL,
    "open_key" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT transaction_timestamp(),

    CONSTRAINT "invitation_issuances_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "invitation_issuances_open_key_key" ON "invitation_issuances"("open_key");
CREATE INDEX "invitation_issuances_profile_id_organisation_id_issued_at_idx" ON "invitation_issuances"("profile_id", "organisation_id", "issued_at");
CREATE UNIQUE INDEX "invitation_issuances_id_profile_id_organisation_id_key" ON "invitation_issuances"("id", "profile_id", "organisation_id");
CREATE UNIQUE INDEX "invitation_issuances_supersedes_id_profile_id_organisation__key" ON "invitation_issuances"("supersedes_id", "profile_id", "organisation_id");
ALTER TABLE "invitation_issuances" ADD CONSTRAINT "invitation_issuances_profile_id_organisation_id_fkey" FOREIGN KEY ("profile_id", "organisation_id") REFERENCES "organisation_memberships"("profile_id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "invitation_issuances" ADD CONSTRAINT "invitation_issuances_supersedes_id_profile_id_organisation_fkey" FOREIGN KEY ("supersedes_id", "profile_id", "organisation_id") REFERENCES "invitation_issuances"("id", "profile_id", "organisation_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "invitation_issuances"
  ADD CONSTRAINT "invitation_issuances_origin_check" CHECK ("origin" IN ('migration', 'invitation', 'resend', 'acceptance')),
  ADD CONSTRAINT "invitation_issuances_expiry_check" CHECK (
    ("expiry_basis" = 'auth_link' AND "expires_at" IS NULL)
    OR ("expiry_basis" = 'issuance' AND "expires_at" IS NOT NULL AND "expires_at" > "issued_at")),
  ADD CONSTRAINT "invitation_issuances_terminal_check" CHECK (
    (("used_at" IS NOT NULL)::int + ("cancelled_at" IS NOT NULL)::int + ("superseded_at" IS NOT NULL)::int) <= 1),
  ADD CONSTRAINT "invitation_issuances_supersedes_check" CHECK ("supersedes_id" IS NULL OR "origin" = 'resend'),
  ADD CONSTRAINT "invitation_issuances_open_check" CHECK (
    "open_key" IS NOT DISTINCT FROM CASE
      WHEN "used_at" IS NULL AND "cancelled_at" IS NULL AND "superseded_at" IS NULL
      THEN "profile_id"::text || ':' || "organisation_id"::text END);

-- Every invitation row as it stands: pending or sent is the open generation,
-- accepted is used, revoked is cancelled — each at its own recorded time. A
-- legacy link keeps its Auth link's lifetime (`auth_link`): nothing extends it.
-- It is dated from the invitation's creation, the earliest any of its links
-- can have been made: the legacy row keeps neither the delivering attempt's
-- time (`last_attempt_at` may be an overlapping later attempt's) nor the
-- link's, and `sent_at` is the provider's answer, after the link.
INSERT INTO "invitation_issuances"
  ("profile_id", "organisation_id", "recipient_email", "issued_by", "issued_at", "expiry_basis", "used_at", "cancelled_at", "origin", "open_key")
SELECT i."profile_id", p."organisation_id", p."email", i."invited_by",
       i."created_at", 'auth_link',
       CASE WHEN i."status" = 'accepted' THEN COALESCE(i."accepted_at", i."updated_at") END,
       CASE WHEN i."status" = 'revoked' THEN COALESCE(i."revoked_at", i."updated_at") END,
       'migration',
       CASE WHEN i."status" IN ('pending', 'sent') THEN i."profile_id"::text || ':' || p."organisation_id"::text END
  FROM "invitations" i
  JOIN "profiles" p ON p."id" = i."profile_id"
 WHERE p."organisation_id" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "invitation_issuances" x WHERE x."profile_id" = i."profile_id" AND x."organisation_id" = p."organisation_id");

-- The bridge from the legacy row (both revisions): a new invitation opens a
-- generation; moving INTO `pending` from another status (a resend, a
-- re-registration, an operator resend) supersedes the open one with a new
-- one; a retry while pending is the same generation; acceptance uses it;
-- revocation cancels it. The invitations row lock serialises two resends.
CREATE FUNCTION "public"."invitations_issuance_bridge"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  org uuid;
  address text;
  open_id uuid;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  SELECT p."organisation_id", p."email" INTO org, address
    FROM "public"."profiles" p WHERE p."id" = NEW."profile_id";
  IF org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT x."id" INTO open_id
    FROM "public"."invitation_issuances" x
   WHERE x."open_key" = NEW."profile_id"::text || ':' || org::text
     FOR UPDATE;
  IF TG_OP = 'INSERT' THEN
    IF open_id IS NULL AND NEW."status" IN ('pending', 'sent') THEN
      INSERT INTO "public"."invitation_issuances"
        ("profile_id", "organisation_id", "recipient_email", "issued_by", "issued_at", "expiry_basis", "origin", "open_key")
      VALUES (NEW."profile_id", org, address, NEW."invited_by", pg_catalog.transaction_timestamp(), 'auth_link', 'invitation',
              NEW."profile_id"::text || ':' || org::text);
    END IF;
    RETURN NULL;
  END IF;
  IF NEW."status" IS NOT DISTINCT FROM OLD."status" THEN
    RETURN NULL;
  END IF;
  IF NEW."status" = 'accepted' THEN
    IF open_id IS NOT NULL THEN
      UPDATE "public"."invitation_issuances"
         SET "used_at" = COALESCE(NEW."accepted_at", pg_catalog.transaction_timestamp()), "open_key" = NULL
       WHERE "id" = open_id;
    ELSE
      -- Accepted with no open generation (after a revocation, a disable then
      -- an enable — the account accepted, by a reset link, say): the
      -- acceptance is recorded as a generation of its own, used at once; a
      -- cancelled generation keeps its cancellation.
      INSERT INTO "public"."invitation_issuances"
        ("profile_id", "organisation_id", "recipient_email", "issued_by", "issued_at", "expiry_basis", "used_at", "origin", "open_key")
      VALUES (NEW."profile_id", org, address, NEW."invited_by", COALESCE(NEW."accepted_at", pg_catalog.transaction_timestamp()), 'auth_link',
              COALESCE(NEW."accepted_at", pg_catalog.transaction_timestamp()), 'acceptance', NULL);
    END IF;
  ELSIF NEW."status" = 'revoked' THEN
    UPDATE "public"."invitation_issuances"
       SET "cancelled_at" = COALESCE(NEW."revoked_at", pg_catalog.transaction_timestamp()), "open_key" = NULL
     WHERE "id" = open_id;
  ELSIF NEW."status" = 'sent' AND OLD."status" = 'pending' THEN
    -- Delivered: the link this generation's lifetime runs from was made by the
    -- attempt that delivered it (a delivery retried later makes a fresh one).
    -- The delivering attempt writes its own stamp back with `sent` (an
    -- overlapping attempt may have stamped later meanwhile); a stamp precedes
    -- its link, so the estimate errs early, never open past the link.
    UPDATE "public"."invitation_issuances"
       SET "issued_at" = COALESCE(NEW."last_attempt_at", NEW."sent_at", pg_catalog.transaction_timestamp())
     WHERE "id" = open_id;
  ELSIF NEW."status" = 'pending' THEN
    UPDATE "public"."invitation_issuances"
       SET "open_key" = NULL, "superseded_at" = pg_catalog.transaction_timestamp()
     WHERE "id" = open_id;
    INSERT INTO "public"."invitation_issuances"
      ("profile_id", "organisation_id", "recipient_email", "issued_by", "issued_at", "expiry_basis", "origin", "supersedes_id", "open_key")
    VALUES (NEW."profile_id", org, address, NEW."invited_by", pg_catalog.transaction_timestamp(), 'auth_link', 'resend', open_id,
            NEW."profile_id"::text || ':' || org::text);
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."invitations_issuance_bridge"() FROM PUBLIC;

CREATE TRIGGER "invitations_issuance_bridge"
  AFTER INSERT OR UPDATE OF "status" ON "invitations"
  FOR EACH ROW EXECUTE FUNCTION "public"."invitations_issuance_bridge"();
ALTER TABLE "invitations" ENABLE ALWAYS TRIGGER "invitations_issuance_bridge";

-- ---------------------------------------------------------------------------
-- 7. One receipt per person, kind and notice version
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX "consents_profile_id_kind_text_version_key" ON "consents"("profile_id", "kind", "text_version");

-- ---------------------------------------------------------------------------
-- 8. Review assignments
-- ---------------------------------------------------------------------------

CREATE TABLE "review_assignments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "subject" TEXT NOT NULL,
    "activity_record_id" UUID,
    "fuel_batch_id" UUID,
    "package_assignment_id" UUID,
    "submission_count" INTEGER NOT NULL,
    "submitted_at" TIMESTAMPTZ(6) NOT NULL,
    "submitted_by" UUID NOT NULL,
    "queue" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT transaction_timestamp(),

    CONSTRAINT "review_assignments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "review_assignments_organisation_id_queue_idx" ON "review_assignments"("organisation_id", "queue");
CREATE INDEX "review_assignments_subsidiary_id_organisation_id_idx" ON "review_assignments"("subsidiary_id", "organisation_id");
CREATE INDEX "review_assignments_package_assignment_id_idx" ON "review_assignments"("package_assignment_id");
CREATE UNIQUE INDEX "review_assignments_activity_record_id_submission_count_key" ON "review_assignments"("activity_record_id", "submission_count");
CREATE UNIQUE INDEX "review_assignments_fuel_batch_id_submission_count_key" ON "review_assignments"("fuel_batch_id", "submission_count");
CREATE UNIQUE INDEX "review_assignments_id_subsidiary_id_key" ON "review_assignments"("id", "subsidiary_id");
ALTER TABLE "review_assignments" ADD CONSTRAINT "review_assignments_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "review_assignments" ADD CONSTRAINT "review_assignments_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "review_assignments" ADD CONSTRAINT "review_assignments_activity_record_id_subsidiary_id_fkey" FOREIGN KEY ("activity_record_id", "subsidiary_id") REFERENCES "activity_records"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "review_assignments" ADD CONSTRAINT "review_assignments_fuel_batch_id_subsidiary_id_fkey" FOREIGN KEY ("fuel_batch_id", "subsidiary_id") REFERENCES "fuel_batches"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "review_assignments" ADD CONSTRAINT "review_assignments_package_assignment_id_subsidiary_id_fkey" FOREIGN KEY ("package_assignment_id", "subsidiary_id") REFERENCES "review_assignments"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "review_assignments"
  ADD CONSTRAINT "review_assignments_subject_check" CHECK (
    ("subject" = 'record' AND "activity_record_id" IS NOT NULL AND "fuel_batch_id" IS NULL)
    OR ("subject" = 'package' AND "fuel_batch_id" IS NOT NULL AND "activity_record_id" IS NULL AND "package_assignment_id" IS NULL)),
  ADD CONSTRAINT "review_assignments_queue_check" CHECK ("queue" IN ('company_super_admins', 'organisation_masterkeys')),
  ADD CONSTRAINT "review_assignments_reason_check" CHECK (
    ("queue" = 'company_super_admins' AND "reason" = 'company_super_admin')
    OR ("queue" = 'organisation_masterkeys' AND "reason" IN ('author_is_organisation_reviewer', 'no_active_company_super_admin'))),
  ADD CONSTRAINT "review_assignments_submission_count_check" CHECK ("submission_count" >= 1);

-- ---------------------------------------------------------------------------
-- 9. The current boundary declaration of each organisation-year
-- ---------------------------------------------------------------------------

CREATE TABLE "boundary_declarations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "reporting_year" INTEGER NOT NULL,
    "source_boundary_id" UUID NOT NULL,
    "source_version" INTEGER NOT NULL,
    "source_decision" TEXT NOT NULL,
    "synced_at" TIMESTAMPTZ(6) NOT NULL DEFAULT transaction_timestamp(),

    CONSTRAINT "boundary_declarations_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "boundary_declarations_source_boundary_id_organisation_id_idx" ON "boundary_declarations"("source_boundary_id", "organisation_id");
CREATE UNIQUE INDEX "boundary_declarations_organisation_id_reporting_year_key" ON "boundary_declarations"("organisation_id", "reporting_year");
CREATE UNIQUE INDEX "boundary_declarations_id_organisation_id_key" ON "boundary_declarations"("id", "organisation_id");
ALTER TABLE "boundary_declarations" ADD CONSTRAINT "boundary_declarations_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "boundary_declarations" ADD CONSTRAINT "boundary_declarations_source_boundary_id_organisation_id_fkey" FOREIGN KEY ("source_boundary_id", "organisation_id") REFERENCES "inventory_boundaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
CREATE TABLE "boundary_declaration_entities" (
    "declaration_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "location_id" UUID,
    "location_key" UUID NOT NULL,
    "first_month" INTEGER NOT NULL,
    "last_month" INTEGER NOT NULL,

    CONSTRAINT "boundary_declaration_entities_pkey" PRIMARY KEY ("declaration_id","subsidiary_id","location_key")
);
CREATE INDEX "boundary_declaration_entities_subsidiary_id_organisation_id_idx" ON "boundary_declaration_entities"("subsidiary_id", "organisation_id");
CREATE INDEX "boundary_declaration_entities_location_id_subsidiary_id_idx" ON "boundary_declaration_entities"("location_id", "subsidiary_id");
ALTER TABLE "boundary_declaration_entities" ADD CONSTRAINT "boundary_declaration_entities_declaration_id_organisation__fkey" FOREIGN KEY ("declaration_id", "organisation_id") REFERENCES "boundary_declarations"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "boundary_declaration_entities" ADD CONSTRAINT "boundary_declaration_entities_subsidiary_id_organisation_i_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "boundary_declaration_entities" ADD CONSTRAINT "boundary_declaration_entities_location_id_subsidiary_id_fkey" FOREIGN KEY ("location_id", "subsidiary_id") REFERENCES "locations"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE NO ACTION;
CREATE TABLE "boundary_declaration_policies" (
    "declaration_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "reporting_period" TEXT NOT NULL,

    CONSTRAINT "boundary_declaration_policies_pkey" PRIMARY KEY ("declaration_id","subsidiary_id","category")
);
CREATE INDEX "boundary_declaration_policies_subsidiary_id_organisation_id_idx" ON "boundary_declaration_policies"("subsidiary_id", "organisation_id");
ALTER TABLE "boundary_declaration_policies" ADD CONSTRAINT "boundary_declaration_policies_declaration_id_organisation__fkey" FOREIGN KEY ("declaration_id", "organisation_id") REFERENCES "boundary_declarations"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "boundary_declaration_policies" ADD CONSTRAINT "boundary_declaration_policies_subsidiary_id_organisation_i_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
CREATE TABLE "boundary_declaration_cells" (
    "declaration_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "location_key" UUID NOT NULL,
    "location_id" UUID,
    "category" TEXT NOT NULL,
    "applicability" TEXT NOT NULL,
    "reason" TEXT,

    CONSTRAINT "boundary_declaration_cells_pkey" PRIMARY KEY ("declaration_id","subsidiary_id","location_key","category")
);
CREATE INDEX "boundary_declaration_cells_subsidiary_id_organisation_id_idx" ON "boundary_declaration_cells"("subsidiary_id", "organisation_id");
ALTER TABLE "boundary_declaration_cells" ADD CONSTRAINT "boundary_declaration_cells_declaration_id_organisation_id_fkey" FOREIGN KEY ("declaration_id", "organisation_id") REFERENCES "boundary_declarations"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "boundary_declaration_cells" ADD CONSTRAINT "boundary_declaration_cells_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
CREATE TABLE "boundary_declaration_sources" (
    "declaration_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "source_key" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "location_id" UUID,
    "location_key" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "scope" INTEGER NOT NULL,
    "mapping" TEXT NOT NULL,
    "category" TEXT,
    "activity_type" TEXT,
    "unsupported_reason" TEXT,
    "applicability" TEXT NOT NULL,
    "reason" TEXT,
    "reporting_period" TEXT,
    "evidence_reporting_period" TEXT,

    CONSTRAINT "boundary_declaration_sources_pkey" PRIMARY KEY ("declaration_id","source_key")
);
CREATE INDEX "boundary_declaration_sources_subsidiary_id_organisation_id_idx" ON "boundary_declaration_sources"("subsidiary_id", "organisation_id");
ALTER TABLE "boundary_declaration_sources" ADD CONSTRAINT "boundary_declaration_sources_declaration_id_organisation_i_fkey" FOREIGN KEY ("declaration_id", "organisation_id") REFERENCES "boundary_declarations"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "boundary_declaration_sources" ADD CONSTRAINT "boundary_declaration_sources_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "boundary_declarations"
  ADD CONSTRAINT "boundary_declarations_source_decision_check" CHECK ("source_decision" IN ('unconfirmed', 'confirmed'));
ALTER TABLE "boundary_declaration_entities"
  ADD CONSTRAINT "boundary_declaration_entities_months_check" CHECK ("first_month" BETWEEN 1 AND 12 AND "last_month" BETWEEN "first_month" AND 12),
  ADD CONSTRAINT "boundary_declaration_entities_location_key_check" CHECK ("location_key" = COALESCE("location_id", '00000000-0000-0000-0000-000000000000'::uuid));
ALTER TABLE "boundary_declaration_cells"
  ADD CONSTRAINT "boundary_declaration_cells_applicability_check" CHECK ("applicability" IN ('included', 'excluded', 'undetermined')),
  ADD CONSTRAINT "boundary_declaration_cells_location_key_check" CHECK ("location_key" = COALESCE("location_id", '00000000-0000-0000-0000-000000000000'::uuid));
ALTER TABLE "boundary_declaration_sources"
  ADD CONSTRAINT "boundary_declaration_sources_applicability_check" CHECK ("applicability" IN ('included', 'excluded', 'undetermined')),
  ADD CONSTRAINT "boundary_declaration_sources_mapping_check" CHECK ("mapping" IN ('mapped', 'unsupported')),
  ADD CONSTRAINT "boundary_declaration_sources_location_key_check" CHECK ("location_key" = COALESCE("location_id", '00000000-0000-0000-0000-000000000000'::uuid));
ALTER TABLE "boundary_declaration_policies"
  ADD CONSTRAINT "boundary_declaration_policies_level_check" CHECK ("level" IN ('company', 'sites'));

-- One organisation-year's declaration rebuilt from its highest version — the
-- deterministic rule, so a repeat or a retry writes the same rows. No version
-- left (an open one removed): no declaration.
CREATE FUNCTION "public"."boundary_declaration_refresh"(org uuid, yr integer) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  src record;
  decl uuid;
BEGIN
  -- One rebuild of an organisation-year at a time, the source read after the
  -- lock: a rebuild that waited never applies a version older than the one
  -- committed before it.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('tonyai.boundary_declaration'), pg_catalog.hashtext(org::text || ':' || yr::text));
  SELECT b."id", b."version", b."decision" INTO src
    FROM "public"."inventory_boundaries" b
   WHERE b."organisation_id" = org AND b."reporting_year" = yr
   ORDER BY b."version" DESC
   LIMIT 1;
  IF NOT FOUND THEN
    DELETE FROM "public"."boundary_declarations" d WHERE d."organisation_id" = org AND d."reporting_year" = yr;
    RETURN;
  END IF;
  INSERT INTO "public"."boundary_declarations" AS d ("organisation_id", "reporting_year", "source_boundary_id", "source_version", "source_decision")
  VALUES (org, yr, src."id", src."version", src."decision")
  ON CONFLICT ("organisation_id", "reporting_year") DO UPDATE
    SET "source_boundary_id" = EXCLUDED."source_boundary_id", "source_version" = EXCLUDED."source_version",
        "source_decision" = EXCLUDED."source_decision", "synced_at" = pg_catalog.transaction_timestamp()
  RETURNING d."id" INTO decl;
  DELETE FROM "public"."boundary_declaration_entities" WHERE "declaration_id" = decl;
  DELETE FROM "public"."boundary_declaration_policies" WHERE "declaration_id" = decl;
  DELETE FROM "public"."boundary_declaration_cells" WHERE "declaration_id" = decl;
  DELETE FROM "public"."boundary_declaration_sources" WHERE "declaration_id" = decl;
  INSERT INTO "public"."boundary_declaration_entities"
    ("declaration_id", "organisation_id", "subsidiary_id", "location_id", "location_key", "first_month", "last_month")
  SELECT decl, org, s."subsidiary_id", NULL, '00000000-0000-0000-0000-000000000000'::uuid, s."first_month", s."last_month"
    FROM "public"."inventory_boundary_subsidiaries" s WHERE s."boundary_id" = src."id"
  UNION ALL
  SELECT decl, org, t."subsidiary_id", t."location_id", t."location_id", t."first_month", t."last_month"
    FROM "public"."inventory_boundary_sites" t WHERE t."boundary_id" = src."id";
  INSERT INTO "public"."boundary_declaration_policies"
    ("declaration_id", "organisation_id", "subsidiary_id", "category", "level", "reporting_period")
  SELECT decl, org, a."subsidiary_id", a."category", a."level", a."reporting_period"
    FROM "public"."inventory_attribution_policies" a WHERE a."boundary_id" = src."id";
  INSERT INTO "public"."boundary_declaration_cells"
    ("declaration_id", "organisation_id", "subsidiary_id", "location_key", "location_id", "category", "applicability", "reason")
  SELECT decl, org, c."subsidiary_id", c."location_key", c."location_id", c."category", c."applicability", c."reason"
    FROM "public"."inventory_applicability_cells" c WHERE c."boundary_id" = src."id";
  INSERT INTO "public"."boundary_declaration_sources"
    ("declaration_id", "organisation_id", "source_key", "subsidiary_id", "location_id", "location_key", "name", "scope", "mapping",
     "category", "activity_type", "unsupported_reason", "applicability", "reason", "reporting_period", "evidence_reporting_period")
  SELECT decl, org, x."id", x."subsidiary_id", x."location_id", x."location_key", x."name", x."scope", x."mapping",
         x."category", x."activity_type", x."unsupported_reason", x."applicability", x."reason", x."reporting_period", x."evidence_reporting_period"
    FROM "public"."inventory_sources" x WHERE x."boundary_id" = src."id";
END
$fn$;
REVOKE ALL ON FUNCTION "public"."boundary_declaration_refresh"(uuid, integer) FROM PUBLIC;

-- Statement triggers (a version's rows are written many at a time): each
-- names its transition table `changed` and refreshes every organisation-year
-- the statement touched, once.
CREATE FUNCTION "public"."boundary_declarations_sync_versions"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  r record;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  FOR r IN SELECT DISTINCT c."organisation_id", c."reporting_year" FROM changed c ORDER BY 1, 2 LOOP
    PERFORM "public"."boundary_declaration_refresh"(r."organisation_id", r."reporting_year");
  END LOOP;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."boundary_declarations_sync_versions"() FROM PUBLIC;

CREATE FUNCTION "public"."boundary_declarations_sync_rows"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  r record;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  FOR r IN SELECT DISTINCT b."organisation_id", b."reporting_year"
             FROM changed c JOIN "public"."inventory_boundaries" b ON b."id" = c."boundary_id"
            ORDER BY 1, 2 LOOP
    PERFORM "public"."boundary_declaration_refresh"(r."organisation_id", r."reporting_year");
  END LOOP;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."boundary_declarations_sync_rows"() FROM PUBLIC;

CREATE TRIGGER "boundary_declarations_sync_insert"
  AFTER INSERT ON "inventory_boundaries" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_versions"();
ALTER TABLE "inventory_boundaries" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_insert";

CREATE TRIGGER "boundary_declarations_sync_insert"
  AFTER INSERT ON "inventory_boundary_subsidiaries" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_boundary_subsidiaries" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_insert";

CREATE TRIGGER "boundary_declarations_sync_insert"
  AFTER INSERT ON "inventory_boundary_sites" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_boundary_sites" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_insert";

CREATE TRIGGER "boundary_declarations_sync_insert"
  AFTER INSERT ON "inventory_attribution_policies" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_attribution_policies" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_insert";

CREATE TRIGGER "boundary_declarations_sync_insert"
  AFTER INSERT ON "inventory_applicability_cells" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_applicability_cells" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_insert";

CREATE TRIGGER "boundary_declarations_sync_insert"
  AFTER INSERT ON "inventory_sources" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_sources" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_insert";

CREATE TRIGGER "boundary_declarations_sync_update"
  AFTER UPDATE ON "inventory_boundaries" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_versions"();
ALTER TABLE "inventory_boundaries" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_update";

CREATE TRIGGER "boundary_declarations_sync_update"
  AFTER UPDATE ON "inventory_boundary_subsidiaries" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_boundary_subsidiaries" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_update";

CREATE TRIGGER "boundary_declarations_sync_update"
  AFTER UPDATE ON "inventory_boundary_sites" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_boundary_sites" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_update";

CREATE TRIGGER "boundary_declarations_sync_update"
  AFTER UPDATE ON "inventory_attribution_policies" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_attribution_policies" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_update";

CREATE TRIGGER "boundary_declarations_sync_update"
  AFTER UPDATE ON "inventory_applicability_cells" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_applicability_cells" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_update";

CREATE TRIGGER "boundary_declarations_sync_update"
  AFTER UPDATE ON "inventory_sources" REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_sources" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_update";

CREATE TRIGGER "boundary_declarations_sync_delete"
  AFTER DELETE ON "inventory_boundaries" REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_versions"();
ALTER TABLE "inventory_boundaries" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_delete";

CREATE TRIGGER "boundary_declarations_sync_delete"
  AFTER DELETE ON "inventory_boundary_subsidiaries" REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_boundary_subsidiaries" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_delete";

CREATE TRIGGER "boundary_declarations_sync_delete"
  AFTER DELETE ON "inventory_boundary_sites" REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_boundary_sites" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_delete";

CREATE TRIGGER "boundary_declarations_sync_delete"
  AFTER DELETE ON "inventory_attribution_policies" REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_attribution_policies" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_delete";

CREATE TRIGGER "boundary_declarations_sync_delete"
  AFTER DELETE ON "inventory_applicability_cells" REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_applicability_cells" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_delete";

CREATE TRIGGER "boundary_declarations_sync_delete"
  AFTER DELETE ON "inventory_sources" REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."boundary_declarations_sync_rows"();
ALTER TABLE "inventory_sources" ENABLE ALWAYS TRIGGER "boundary_declarations_sync_delete";

-- Initialise: every organisation-year that has a version, from its highest.
SELECT "public"."boundary_declaration_refresh"(y."organisation_id", y."reporting_year")
  FROM (SELECT DISTINCT "organisation_id", "reporting_year" FROM "inventory_boundaries") y;

-- ---------------------------------------------------------------------------
-- 10. Reporting year closures
-- ---------------------------------------------------------------------------

CREATE TABLE "reporting_year_closures" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "reporting_year" INTEGER NOT NULL,
    "scope" TEXT NOT NULL,
    "subsidiary_id" UUID,
    "closed_by" UUID NOT NULL,
    "closed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT transaction_timestamp(),
    "reopened_by" UUID,
    "reopened_at" TIMESTAMPTZ(6),
    "reopen_reason" TEXT,
    "open_key" TEXT,

    CONSTRAINT "reporting_year_closures_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "reporting_year_closures_open_key_key" ON "reporting_year_closures"("open_key");
CREATE INDEX "reporting_year_closures_organisation_id_reporting_year_idx" ON "reporting_year_closures"("organisation_id", "reporting_year");
CREATE UNIQUE INDEX "reporting_year_closures_id_organisation_id_key" ON "reporting_year_closures"("id", "organisation_id");
ALTER TABLE "reporting_year_closures" ADD CONSTRAINT "reporting_year_closures_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "reporting_year_closures" ADD CONSTRAINT "reporting_year_closures_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
CREATE TABLE "reporting_year_closure_exclusions" (
    "closure_id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "reason" TEXT NOT NULL,

    CONSTRAINT "reporting_year_closure_exclusions_pkey" PRIMARY KEY ("closure_id","subsidiary_id","category")
);
CREATE INDEX "reporting_year_closure_exclusions_subsidiary_id_organisatio_idx" ON "reporting_year_closure_exclusions"("subsidiary_id", "organisation_id");
ALTER TABLE "reporting_year_closure_exclusions" ADD CONSTRAINT "reporting_year_closure_exclusions_closure_id_organisation__fkey" FOREIGN KEY ("closure_id", "organisation_id") REFERENCES "reporting_year_closures"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "reporting_year_closure_exclusions" ADD CONSTRAINT "reporting_year_closure_exclusions_subsidiary_id_organisati_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "reporting_year_closures"
  ADD CONSTRAINT "reporting_year_closures_open_check" CHECK (
    "open_key" IS NOT DISTINCT FROM CASE WHEN "reopened_at" IS NULL
      THEN "organisation_id"::text || ':' || "reporting_year"::text || ':' || COALESCE("subsidiary_id"::text, 'organisation') END),
  ADD CONSTRAINT "reporting_year_closures_scope_check" CHECK (
    ("scope" = 'organisation' AND "subsidiary_id" IS NULL) OR ("scope" = 'company' AND "subsidiary_id" IS NOT NULL)),
  ADD CONSTRAINT "reporting_year_closures_reopen_check" CHECK (
    ("reopened_at" IS NULL AND "reopened_by" IS NULL AND "reopen_reason" IS NULL)
    OR ("reopened_at" IS NOT NULL AND "reopened_by" IS NOT NULL AND "reopen_reason" IS NOT NULL
        AND btrim("reopen_reason") <> '' AND char_length("reopen_reason") <= 500 AND "reopened_at" >= "closed_at"));
ALTER TABLE "reporting_year_closure_exclusions"
  ADD CONSTRAINT "reporting_year_closure_exclusions_category_check" CHECK ("category" IN ('Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion', 'Refrigerants', 'Fire Suppression', 'Fugitive Gas')),
  ADD CONSTRAINT "reporting_year_closure_exclusions_reason_check" CHECK (btrim("reason") <> '' AND char_length("reason") <= 500);

-- A company's closure excludes that company's categories only (the keys hold
-- the organisation; this holds the company), and a closure's year and scope
-- never change once written.
CREATE FUNCTION "public"."reporting_year_closure_exclusions_in_scope"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  closure record;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  SELECT c."scope", c."subsidiary_id" INTO closure
    FROM "public"."reporting_year_closures" c WHERE c."id" = NEW."closure_id" FOR SHARE;
  IF closure."scope" = 'company' AND NEW."subsidiary_id" IS DISTINCT FROM closure."subsidiary_id" THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = format('closure_exclusion_outside_scope: closure %s closes company %s, not %s', NEW."closure_id", closure."subsidiary_id", NEW."subsidiary_id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."reporting_year_closure_exclusions_in_scope"() FROM PUBLIC;

CREATE TRIGGER "reporting_year_closure_exclusions_in_scope"
  BEFORE INSERT OR UPDATE ON "reporting_year_closure_exclusions"
  FOR EACH ROW EXECUTE FUNCTION "public"."reporting_year_closure_exclusions_in_scope"();
ALTER TABLE "reporting_year_closure_exclusions" ENABLE ALWAYS TRIGGER "reporting_year_closure_exclusions_in_scope";

CREATE FUNCTION "public"."reporting_year_closures_scope_fixed"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF NEW."organisation_id" IS DISTINCT FROM OLD."organisation_id" OR NEW."reporting_year" IS DISTINCT FROM OLD."reporting_year"
     OR NEW."scope" IS DISTINCT FROM OLD."scope" OR NEW."subsidiary_id" IS DISTINCT FROM OLD."subsidiary_id" THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = format('closure_scope_fixed: closure %s keeps its organisation, year and scope', OLD."id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."reporting_year_closures_scope_fixed"() FROM PUBLIC;

CREATE TRIGGER "reporting_year_closures_scope_fixed"
  BEFORE UPDATE ON "reporting_year_closures"
  FOR EACH ROW EXECUTE FUNCTION "public"."reporting_year_closures_scope_fixed"();
ALTER TABLE "reporting_year_closures" ENABLE ALWAYS TRIGGER "reporting_year_closures_scope_fixed";

-- ---------------------------------------------------------------------------
-- 11. Retired locations
-- ---------------------------------------------------------------------------

ALTER TABLE "locations" ADD COLUMN     "retired_at" TIMESTAMPTZ(6),
ADD COLUMN     "retired_by" UUID;
ALTER TABLE "locations"
  ADD CONSTRAINT "locations_retired_check" CHECK ("retired_by" IS NULL OR "retired_at" IS NOT NULL);

-- ---------------------------------------------------------------------------
-- 12. RLS, client privileges, the runtime role's grants
-- ---------------------------------------------------------------------------

ALTER TABLE "organisation_memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "membership_access_removals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invitation_issuances" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "review_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "boundary_declarations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "boundary_declaration_entities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "boundary_declaration_policies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "boundary_declaration_cells" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "boundary_declaration_sources" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reporting_year_closures" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reporting_year_closure_exclusions" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping round 2 foundation client revokes';
    RETURN;
  END IF;
  REVOKE ALL ON "organisation_memberships", "membership_access_removals", "invitation_issuances", "review_assignments", "boundary_declarations", "boundary_declaration_entities", "boundary_declaration_policies", "boundary_declaration_cells", "boundary_declaration_sources", "reporting_year_closures", "reporting_year_closure_exclusions" FROM anon, authenticated, service_role;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping function revokes';
    RETURN;
  END IF;
  REVOKE ALL ON FUNCTION "public"."profiles_home_membership"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."organisation_memberships_role_holder"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."user_subsidiary_access_role_holder"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."user_subsidiary_access_removed"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."invitations_issuance_bridge"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."boundary_declaration_refresh"(uuid, integer) FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."boundary_declarations_sync_versions"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."boundary_declarations_sync_rows"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."reporting_year_closure_exclusions_in_scope"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."reporting_year_closures_scope_fixed"() FROM anon, authenticated, service_role;
END
$$;

-- runtime-role.mjs RUNTIME_TABLE_PRIVILEGES / RUNTIME_COLUMN_UPDATES. The
-- triggers above write the membership mirror, the removals, the issuances and
-- the declarations as their definer: the runtime role reads them. It inserts
-- an assignment in the submit transaction, and ends a membership (the
-- operator's offboarding of one organisation); FOR SHARE on a membership
-- (TA030, the in-transaction authority reads) needs that UPDATE grant.
GRANT SELECT ON "organisation_memberships", "membership_access_removals", "invitation_issuances", "review_assignments", "boundary_declarations", "boundary_declaration_entities", "boundary_declaration_policies", "boundary_declaration_cells", "boundary_declaration_sources", "reporting_year_closures", "reporting_year_closure_exclusions" TO "tonyai_runtime";
GRANT INSERT ON "review_assignments" TO "tonyai_runtime";
GRANT UPDATE ("removed_at", "removed_by") ON "organisation_memberships" TO "tonyai_runtime";
