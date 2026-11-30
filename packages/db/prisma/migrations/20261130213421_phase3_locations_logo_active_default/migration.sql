-- Phase 3, organisation and review fixes (Bug Report v5 items 08 and 09).
--   - location_type gains `station` and `other` (item 09). ADD VALUE cannot be
--     used by the transaction that adds it; nothing below reads the values.
--   - locations.city, optional: a facility from before the release has none.
--   - subsidiaries.reporting_status defaults to `active`, and rows stored as
--     `pending` become `active` (item 08: a new company is active; nothing
--     reads `pending` as a rule, and the update is not reversed on rollback).
--   - subsidiary_logos: one logo per company, the bytes in the private
--     `company-logos` bucket (supabase-storage). RLS enabled, never forced,
--     select-only, readable exactly as the company is. Writes go through the
--     API only. The runtime role reads, inserts and deletes (a replace is a
--     delete and an insert in one transaction); it never updates a row.

-- AlterEnum
ALTER TYPE "location_type" ADD VALUE 'station';
ALTER TYPE "location_type" ADD VALUE 'other';

-- AlterTable
ALTER TABLE "locations" ADD COLUMN     "city" TEXT;

-- AlterTable
ALTER TABLE "subsidiaries" ALTER COLUMN "reporting_status" SET DEFAULT 'active';
UPDATE "subsidiaries" SET "reporting_status" = 'active' WHERE "reporting_status" = 'pending';

-- CreateTable
CREATE TABLE "subsidiary_logos" (
    "subsidiary_id" UUID NOT NULL,
    "storage_path" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "uploaded_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subsidiary_logos_pkey" PRIMARY KEY ("subsidiary_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "subsidiary_logos_storage_path_key" ON "subsidiary_logos"("storage_path");

-- AddForeignKey
ALTER TABLE "subsidiary_logos" ADD CONSTRAINT "subsidiary_logos_subsidiary_id_fkey" FOREIGN KEY ("subsidiary_id") REFERENCES "subsidiaries"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- What the API checks, held for every writer: a PNG or JPEG of 1 byte to 1 MiB,
-- a lowercase hex SHA-256, a non-blank key and name.
-- ---------------------------------------------------------------------------
ALTER TABLE "subsidiary_logos"
  ADD CONSTRAINT "subsidiary_logos_mime_type_check" CHECK ("mime_type" IN ('image/png', 'image/jpeg')),
  ADD CONSTRAINT "subsidiary_logos_size_check" CHECK ("size_bytes" BETWEEN 1 AND 1048576),
  ADD CONSTRAINT "subsidiary_logos_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "subsidiary_logos_storage_path_check" CHECK (btrim("storage_path") <> ''),
  ADD CONSTRAINT "subsidiary_logos_file_name_check" CHECK (btrim("file_name") <> '');

-- ---------------------------------------------------------------------------
-- Row Level Security (rls-for-table): readable as its company is.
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

ALTER TABLE "subsidiary_logos" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "subsidiary_logos_select_scoped" ON "subsidiary_logos" FOR SELECT TO authenticated USING (
  EXISTS (
    SELECT 1 FROM "subsidiaries" s
    WHERE s."id" = "subsidiary_logos"."subsidiary_id"
      AND (
        EXISTS (
          SELECT 1 FROM "user_subsidiary_access" usa
          JOIN "profiles" p ON p."id" = usa."user_id"
          WHERE usa."subsidiary_id" = s."id"
            AND usa."user_id" = (SELECT auth.uid())
            AND p."organisation_id" = s."organisation_id"
        )
        OR EXISTS (
          SELECT 1 FROM "profiles" p
          WHERE p."id" = (SELECT auth.uid())
            AND p."role" = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])
            AND p."organisation_id" = s."organisation_id"
        )
      )
  )
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping client grants';
    RETURN;
  END IF;
  REVOKE ALL ON "subsidiary_logos" FROM anon, authenticated, service_role;
  GRANT SELECT ON "subsidiary_logos" TO anon, authenticated, service_role;
END
$$;

-- ---------------------------------------------------------------------------
-- Runtime grants (runtime-role.mjs RUNTIME_TABLE_PRIVILEGES)
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT, DELETE ON "subsidiary_logos" TO "tonyai_runtime";
