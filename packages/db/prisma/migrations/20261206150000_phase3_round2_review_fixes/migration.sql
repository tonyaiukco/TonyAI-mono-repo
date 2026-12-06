-- phase3-round2-access-tree-and-upload (PR2), part 4: the independent
-- security-rls and architect reviews' database findings.
--
--   1. `tenant_principal()` reads ACCEPTED memberships only: a pending
--      invitation grants a direct client nothing, and no longer hides the
--      person's one accepted organisation (security-rls P1-1, architect P2-2);
--   2. what an invitation generation, a membership's acceptance and a kept
--      withdrawal's restore record is final — a used, cancelled or superseded
--      generation never reopens, a link's verifier changes only while its
--      generation is open, an acceptance and a restore are set once
--      (architect P2-3; "never replay invitations");
--   3. a retired company takes no child company and no facility, from any
--      writer (architect P2-1);
--   4. the inviter's own spelling of an invited name is kept on the
--      generation, so an identity invited from another organisation shows
--      what its inviter gave until it accepts (security-rls P2);
--   5. CHECKs on the generation's own columns (architect P3).
--
-- Hand-written. It drops no index: the raw NULLS NOT DISTINCT index
-- "activity_records_reporting_entity_period_category_key" is untouched.

SET LOCAL lock_timeout = '5s';
-- invitation_issuances gains a column and CHECKs below (ACCESS EXCLUSIVE):
-- take that lock first, so the trigger's SHARE ROW EXCLUSIVE is never
-- upgraded mid-migration against a live reader (architect re-review).
LOCK TABLE "invitation_issuances" IN ACCESS EXCLUSIVE MODE;

-- 1. The direct client's principal: one ACCEPTED, standing membership.
CREATE OR REPLACE FUNCTION "public"."tenant_principal"() RETURNS TABLE ("id" uuid, "organisation_id" uuid, "role" "public"."UserRole")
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
       AND m."accepted_at" IS NOT NULL
       AND m."removed_at" IS NULL
       AND p."disabled_at" IS NULL
       AND o."offboarded_at" IS NULL
  )
  SELECT a."profile_id", a."organisation_id", a."role"
    FROM active a
   WHERE (SELECT count(*) FROM active) = 1
$fn$;
REVOKE ALL ON FUNCTION "public"."tenant_principal"() FROM PUBLIC;

-- 2. Final states.
CREATE FUNCTION "public"."invitation_issuances_final"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF (OLD."used_at" IS NOT NULL AND NEW."used_at" IS DISTINCT FROM OLD."used_at")
     OR (OLD."cancelled_at" IS NOT NULL AND NEW."cancelled_at" IS DISTINCT FROM OLD."cancelled_at")
     OR (OLD."superseded_at" IS NOT NULL AND NEW."superseded_at" IS DISTINCT FROM OLD."superseded_at")
     OR (OLD."open_key" IS NULL AND NEW."open_key" IS NOT NULL)
     OR (OLD."open_key" IS NULL AND NEW."verifier_digest" IS DISTINCT FROM OLD."verifier_digest") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA032',
      MESSAGE = format('invitation_closed: generation %s is closed and stays as it ended', OLD."id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."invitation_issuances_final"() FROM PUBLIC;

CREATE TRIGGER "invitation_issuances_final"
  BEFORE UPDATE ON "invitation_issuances"
  FOR EACH ROW EXECUTE FUNCTION "public"."invitation_issuances_final"();
ALTER TABLE "invitation_issuances" ENABLE ALWAYS TRIGGER "invitation_issuances_final";

CREATE FUNCTION "public"."organisation_memberships_acceptance_final"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF OLD."accepted_at" IS NOT NULL
     AND (NEW."accepted_at" IS DISTINCT FROM OLD."accepted_at" OR NEW."acceptance" IS DISTINCT FROM OLD."acceptance") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA032',
      MESSAGE = format('membership_accepted: the acceptance of %s in %s is set once', OLD."profile_id", OLD."organisation_id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."organisation_memberships_acceptance_final"() FROM PUBLIC;

CREATE TRIGGER "organisation_memberships_acceptance_final"
  BEFORE UPDATE OF "accepted_at", "acceptance" ON "organisation_memberships"
  FOR EACH ROW EXECUTE FUNCTION "public"."organisation_memberships_acceptance_final"();
ALTER TABLE "organisation_memberships" ENABLE ALWAYS TRIGGER "organisation_memberships_acceptance_final";

CREATE FUNCTION "public"."membership_access_removals_restore_final"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF OLD."restored_at" IS NOT NULL
     AND (NEW."restored_at" IS DISTINCT FROM OLD."restored_at" OR NEW."restored_by" IS DISTINCT FROM OLD."restored_by") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA032',
      MESSAGE = format('removal_restored: removal %s was restored once', OLD."id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."membership_access_removals_restore_final"() FROM PUBLIC;

CREATE TRIGGER "membership_access_removals_restore_final"
  BEFORE UPDATE OF "restored_at", "restored_by" ON "membership_access_removals"
  FOR EACH ROW EXECUTE FUNCTION "public"."membership_access_removals_restore_final"();
ALTER TABLE "membership_access_removals" ENABLE ALWAYS TRIGGER "membership_access_removals_restore_final";

-- 3. A retired company takes no child company and no facility.
CREATE FUNCTION "public"."subsidiaries_parent_active"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF NEW."parent_id" IS NULL
     OR (TG_OP = 'UPDATE' AND NEW."parent_id" IS NOT DISTINCT FROM OLD."parent_id") THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM "public"."subsidiaries" s WHERE s."id" = NEW."parent_id" AND s."retired_at" IS NOT NULL) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA021',
      MESSAGE = format('node_placement_invalid: company %s is retired and takes no child company', NEW."parent_id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."subsidiaries_parent_active"() FROM PUBLIC;

CREATE TRIGGER "subsidiaries_parent_active"
  BEFORE INSERT OR UPDATE OF "parent_id" ON "subsidiaries"
  FOR EACH ROW EXECUTE FUNCTION "public"."subsidiaries_parent_active"();
ALTER TABLE "subsidiaries" ENABLE ALWAYS TRIGGER "subsidiaries_parent_active";

CREATE OR REPLACE FUNCTION "public"."locations_company_holds_records"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  node_type_v text;
  retired_v timestamptz;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."subsidiary_id" IS NOT DISTINCT FROM OLD."subsidiary_id" THEN
    RETURN NEW;
  END IF;
  -- A facility stays with its company (owner review of WP7, P1): moving it
  -- away would empty a company for a delete the API refuses (RD9). PR2: the
  -- masterkey's tree move names the one facility it moves, for its own
  -- transaction.
  IF TG_OP = 'UPDATE'
     AND pg_catalog.current_setting('tonyai.location_move', true) IS DISTINCT FROM NEW."id"::text THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA021',
      MESSAGE = format('node_placement_invalid: facility %s stays with its company', NEW."id");
  END IF;
  SELECT s."node_type"::text, s."retired_at" INTO node_type_v, retired_v
    FROM "public"."subsidiaries" s
   WHERE s."id" = NEW."subsidiary_id";
  IF node_type_v = 'sector_group' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA021',
      MESSAGE = format('node_placement_invalid: subsidiary %s is a sector group and holds no facility', NEW."subsidiary_id");
  END IF;
  -- PR2: a retired company takes no new facility, by insert or by move.
  IF retired_v IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA021',
      MESSAGE = format('node_placement_invalid: subsidiary %s is retired and takes no facility', NEW."subsidiary_id");
  END IF;
  RETURN NEW;
END
$fn$;

-- 4 and 5. The generation's own columns.
ALTER TABLE "invitation_issuances" ADD COLUMN "invited_name" TEXT;
ALTER TABLE "invitation_issuances"
  ADD CONSTRAINT "invitation_issuances_language_check" CHECK ("language" IS NULL OR "language" IN ('en', 'tr')),
  ADD CONSTRAINT "invitation_issuances_attempts_check" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "invitation_issuances_error_pair_check" CHECK (("last_error_step" IS NULL) = ("last_error_code" IS NULL)),
  ADD CONSTRAINT "invitation_issuances_invited_name_check" CHECK ("invited_name" IS NULL OR length("invited_name") BETWEEN 1 AND 200);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping review-fix function revokes';
    RETURN;
  END IF;
  REVOKE ALL ON FUNCTION "public"."tenant_principal"() FROM anon, service_role;
  GRANT EXECUTE ON FUNCTION "public"."tenant_principal"() TO authenticated;
  REVOKE ALL ON FUNCTION "public"."invitation_issuances_final"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."organisation_memberships_acceptance_final"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."membership_access_removals_restore_final"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."subsidiaries_parent_active"() FROM anon, authenticated, service_role;
END
$$;

-- runtime-role.mjs RUNTIME_COLUMN_INSERTS: the inviter's spelling is written with the generation.
GRANT INSERT ("invited_name") ON "invitation_issuances" TO "tonyai_runtime";
