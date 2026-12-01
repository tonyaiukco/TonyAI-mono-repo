-- Group B of the phase3 follow-ups, item 19 (owner decision 2026-12-02): a
-- central reporter reads no saved answer that points at a company outside
-- its grant, or at one of that company's locations.
--
-- The API lists a central reporter the saved choices of the categories its
-- grant names, less an entity answer whose company it holds no grant row for
-- (`BulkMappingsService.list`, the same test that refuses a change of it).
-- The read policy gave a direct client every row of a granted category, so
-- such a client read what the API hides. The policy is the stored definition
-- (`20261201170000_phase3_bulk_upload`) with one clause added to the central
-- reporter branch: a row that names a company (`subsidiary_id`; a location
-- answer carries its company there) is read only under a central reporter row
-- of the reader for that company, whatever category that row names, as in the
-- API. The masterkey and auditor branch is unchanged. A row naming no company
-- (out of scope, a fuel, a usage, a column set) reads as before.
--
-- The reader's own RLS on `user_subsidiary_access` shows it its own rows,
-- which is all the added clause asks for, so no SECURITY DEFINER helper.
--
-- Hand-written: `prisma migrate dev` re-proposes dropping the raw NULLS NOT
-- DISTINCT index "activity_records_reporting_entity_period_category_key" on
-- every generation (CLAUDE.md). This migration drops no index.

SET LOCAL lock_timeout = '5s';

-- auth.uid() for a database without Supabase Auth (the shadow database).
CREATE SCHEMA IF NOT EXISTS "auth";
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'auth' AND p.proname = 'uid'
  ) THEN
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;
  END IF;
END $$;

DROP POLICY "bulk_mappings_select_scoped" ON "bulk_mappings";

-- Saved choices are the organisation's, not a company's: read by the
-- organisation-wide readers, and by a central reporter of the organisation
-- (the saved mappings screen, `bulk_mapping.manage`) for a category its grant
-- holds, less an answer that points at a company it holds no grant row for.
-- A company role never reads them directly.
CREATE POLICY "bulk_mappings_select_scoped" ON "bulk_mappings" FOR SELECT TO authenticated USING (
  EXISTS (
    SELECT 1 FROM "profiles" p
    WHERE p."id" = (SELECT auth.uid())
      AND p."organisation_id" = "bulk_mappings"."organisation_id"
      AND p."role" = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])
  )
  OR (
    EXISTS (
      SELECT 1 FROM "user_subsidiary_access" usa
      JOIN "profiles" p ON p."id" = usa."user_id"
      JOIN "subsidiaries" s ON s."id" = usa."subsidiary_id"
      WHERE usa."user_id" = (SELECT auth.uid())
        AND usa."kind" = 'central_reporter'
        AND p."organisation_id" = "bulk_mappings"."organisation_id"
        AND s."organisation_id" = "bulk_mappings"."organisation_id"
        AND "bulk_mappings"."category" = ANY (usa."categories")
    )
    AND (
      "bulk_mappings"."subsidiary_id" IS NULL
      OR EXISTS (
        SELECT 1 FROM "user_subsidiary_access" own
        WHERE own."user_id" = (SELECT auth.uid())
          AND own."kind" = 'central_reporter'
          AND own."subsidiary_id" = "bulk_mappings"."subsidiary_id"
          AND own."organisation_id" = "bulk_mappings"."organisation_id"
      )
    )
  )
);
