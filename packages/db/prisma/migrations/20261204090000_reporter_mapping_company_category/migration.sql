SET LOCAL lock_timeout = '5s';

-- The same grant row must cover both the mapping category and its target company.
ALTER POLICY "bulk_mappings_select_scoped" ON "bulk_mappings" USING (
  EXISTS (
    SELECT 1 FROM "profiles" p
    WHERE p."id" = (SELECT auth.uid())
      AND p."organisation_id" = "bulk_mappings"."organisation_id"
      AND p."role" = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])
  )
  OR EXISTS (
    SELECT 1 FROM "user_subsidiary_access" usa
    JOIN "profiles" p ON p."id" = usa."user_id"
    JOIN "subsidiaries" s ON s."id" = usa."subsidiary_id" AND s."organisation_id" = usa."organisation_id"
    WHERE usa."user_id" = (SELECT auth.uid())
      AND usa."kind" = 'central_reporter'
      AND usa."organisation_id" = "bulk_mappings"."organisation_id"
      AND p."organisation_id" = "bulk_mappings"."organisation_id"
      AND "bulk_mappings"."category" = ANY (usa."categories")
      AND ("bulk_mappings"."subsidiary_id" IS NULL OR "bulk_mappings"."subsidiary_id" = usa."subsidiary_id")
  )
);
