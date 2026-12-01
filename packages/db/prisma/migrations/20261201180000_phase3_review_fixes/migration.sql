-- phase3-memberships-and-bulk-upload, review fixes (security review 11.3,
-- findings F2 and F3).
--
-- Expand-only and forward-only. Order:
--   1. the auth.uid() shim for a database without Supabase Auth;
--   2. F3: the closed-category mask of design D7 in the database. The API
--      masks, for a company's own standard users, every category a central
--      reporter's grant names for that company (`auth.guard.ts`); the grant
--      branch of the SELECT policies did not, so a direct client read what the
--      API refuses. A helper answers "a central reporter enters this category
--      for this company" — a SECURITY DEFINER, because the reader's own RLS on
--      `user_subsidiary_access` shows it its own rows only — and the category
--      clause of each policy that reads `usa.categories` for a company row
--      (`kind = 'assigned'`) now also asks it. A central reporter's own grant
--      row is not masked; the reader's own records, evidence, batches and
--      uploads stay readable through their own branches, as in the API. Each
--      policy is the stored definition with that one clause changed.
--      `bulk_mappings_select_scoped` reads grant rows only and is unchanged;
--   3. F2: `import_batches.membership_key`, the membership a bulk upload was
--      made under (the guard's `X-TonyAI-Membership` value: a company id or
--      `central_reporter`); null for an organisation-wide reader and for every
--      upload stored before this migration. Covered by the runtime role's
--      table-wide INSERT and UPDATE on `import_batches`.
--
-- Hand-written: `prisma migrate dev` re-proposes dropping the raw NULLS NOT
-- DISTINCT index "activity_records_reporting_entity_period_category_key" on
-- every generation (CLAUDE.md). This migration drops no index.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. auth.uid() for a database without Supabase Auth (the shadow database)
-- ---------------------------------------------------------------------------

CREATE SCHEMA IF NOT EXISTS "auth";
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'auth' AND p.proname = 'uid'
  ) THEN
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. F3: the closed-category mask (design D7) in the SELECT policies
-- ---------------------------------------------------------------------------

-- Whether a central reporter's grant names `category` for company
-- `subsidiary` — answered only to a caller holding a company row there, so
-- through `/rpc` it tells nothing the caller's `GET /me` (`closedCategories`)
-- does not, and nothing about another company or organisation. Read as its
-- owner (the owner of the tables, which RLS does not filter), never written.
CREATE FUNCTION "public"."category_entered_by_central_reporter"(subsidiary uuid, category text)
  RETURNS boolean
  LANGUAGE sql STABLE STRICT SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT EXISTS (
           SELECT 1 FROM "public"."user_subsidiary_access" own
            WHERE own."user_id" = (SELECT "auth"."uid"())
              AND own."subsidiary_id" = subsidiary
              AND own."kind" = 'assigned'
         )
     AND EXISTS (
           SELECT 1 FROM "public"."user_subsidiary_access" g
            WHERE g."subsidiary_id" = subsidiary
              AND g."kind" = 'central_reporter'
              AND category = ANY (g."categories")
         )
$fn$;
REVOKE ALL ON FUNCTION "public"."category_entered_by_central_reporter"(uuid, text) FROM PUBLIC;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping the mask helper''s client grant';
    RETURN;
  END IF;
  REVOKE ALL ON FUNCTION "public"."category_entered_by_central_reporter"(uuid, text) FROM anon, authenticated, service_role;
  -- The policies below call it for the reading role (CLIENT_CALLABLE_FUNCTIONS).
  GRANT EXECUTE ON FUNCTION "public"."category_entered_by_central_reporter"(uuid, text) TO authenticated;
END
$$;

ALTER POLICY "activity_record_evidence_select_scoped" ON "activity_record_evidence" USING (
(EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = activity_record_evidence.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN profiles p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (EXISTS ( SELECT 1
                   FROM activity_records ar
                  WHERE ((ar.id = activity_record_evidence.activity_record_id) AND (((ar.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT public.category_entered_by_central_reporter(usa.subsidiary_id, ar.category)))) OR (ar.created_by = ( SELECT auth.uid() AS uid)))))))))) OR (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))))
);

ALTER POLICY "activity_records_select_scoped" ON "activity_records" USING (
(EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = activity_records.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN profiles p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((activity_records.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT public.category_entered_by_central_reporter(usa.subsidiary_id, activity_records.category)))) OR (activity_records.created_by = ( SELECT auth.uid() AS uid)))))) OR (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))))
);

ALTER POLICY "evidence_select_scoped" ON "evidence" USING (
(EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = evidence.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN profiles p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (evidence.uploaded_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
                   FROM (activity_record_evidence l
                     JOIN activity_records ar ON ((ar.id = l.activity_record_id)))
                  WHERE ((l.evidence_id = evidence.id) AND (((ar.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT public.category_entered_by_central_reporter(usa.subsidiary_id, ar.category)))) OR (ar.created_by = ( SELECT auth.uid() AS uid)))))))))) OR (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))))
);

ALTER POLICY "fuel_batches_select_scoped" ON "fuel_batches" USING (
((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_batches.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN profiles p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_batches.subsidiary_id) AND (p.organisation_id = fuel_batches.organisation_id) AND (s.organisation_id = fuel_batches.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((fuel_batches.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT public.category_entered_by_central_reporter(usa.subsidiary_id, fuel_batches.category)))) OR (fuel_batches.created_by = ( SELECT auth.uid() AS uid)))))))
);

ALTER POLICY "bulk_rows_select_scoped" ON "bulk_rows" USING (
((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = bulk_rows.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR ((subsidiary_id IS NULL) AND (uploaded_by = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = bulk_rows.organisation_id))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN profiles p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = bulk_rows.subsidiary_id) AND (p.organisation_id = bulk_rows.organisation_id) AND (s.organisation_id = bulk_rows.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((bulk_rows.category = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT public.category_entered_by_central_reporter(usa.subsidiary_id, bulk_rows.category)))) OR (bulk_rows.uploaded_by = ( SELECT auth.uid() AS uid)))))))
);

ALTER POLICY "fuel_rows_select_scoped" ON "fuel_rows" USING (
((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_rows.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR ((fuel_batch_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM fuel_batches b
  WHERE ((b.id = fuel_rows.fuel_batch_id) AND (b.organisation_id = fuel_rows.organisation_id))))) OR ((fuel_batch_id IS NULL) AND ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_rows.organisation_id) AND (fuel_rows.holder_id = p.id) AND ((fuel_rows.subsidiary_id IS NULL) OR (EXISTS ( SELECT 1
           FROM user_subsidiary_access hu
          WHERE ((hu.user_id = p.id) AND (hu.role = 'standard_user'::"UserRole")))))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN profiles p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_rows.subsidiary_id) AND (p.organisation_id = fuel_rows.organisation_id) AND (s.organisation_id = fuel_rows.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR ((CASE WHEN (fuel_rows.usage = 'stationary'::text) THEN 'Fuel'::text ELSE 'Mobile Combustion'::text END = ANY (usa.categories)) AND ((usa.kind <> 'assigned'::text) OR (NOT public.category_entered_by_central_reporter(usa.subsidiary_id, CASE WHEN (fuel_rows.usage = 'stationary'::text) THEN 'Fuel'::text ELSE 'Mobile Combustion'::text END)))))))))))
);

-- ---------------------------------------------------------------------------
-- 3. F2: the membership a bulk upload was made under
-- ---------------------------------------------------------------------------

ALTER TABLE "import_batches" ADD COLUMN "membership_key" TEXT;
