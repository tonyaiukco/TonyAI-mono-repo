-- phase3-memberships-and-bulk-upload, migration B (design D9, D10, D11): one
-- upload pipeline — a stored draft, generic staged rows, saved choices, and
-- the existing fuel batch as the package.
--
-- Expand-only. Two new tables; new nullable or defaulted columns on
-- `import_batches` and `fuel_batches`; four `fuel_batches` columns made
-- nullable and its CHECKs restated so that every stored batch still meets them
-- (each one is a provider batch, which the shape CHECK below holds to every
-- column it had to carry before); `import_batches`' source CHECKs widened by
-- one source. No row is rewritten: every stored import reads `sent` from its
-- default. The previous API image keeps working: it writes only provider
-- batches and template or fuel imports, all of which pass the restated CHECKs.
--
-- Order:
--   1. the auth.uid() shim for a database without Supabase Auth;
--   2. `import_batches`: the `bulk` source, its draft/sent/discarded state,
--      category and the sheet and header row read; one sent file per
--      organisation and category;
--   3. `fuel_batches`: the provider-only columns relaxed, the upload and the
--      location added, one package per upload and entity;
--   4. `bulk_rows`: the staged rows (D9, D11), the live-row dedupe index;
--   5. `bulk_mappings`: the saved choices (D9, D10);
--   6. RLS and the client roles' grants;
--   7. the runtime role's grants.
--
-- Hand-written: `prisma migrate dev` re-proposes dropping the raw NULLS NOT
-- DISTINCT index "activity_records_reporting_entity_period_category_key" on
-- every generation (CLAUDE.md). This migration drops no index. The partial
-- unique indexes below are invisible to Prisma, like `fuel_rows_live_dedupe_key`.

-- ALTER TABLE takes ACCESS EXCLUSIVE locks until commit; queued behind a long
-- transaction it would stall every request. Give up instead, and let the
-- deploy be retried.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. auth.uid() for a database without Supabase Auth (the shadow database)
-- ---------------------------------------------------------------------------

CREATE SCHEMA IF NOT EXISTS "auth";
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'auth'
      AND p.proname = 'uid'
  ) THEN
    EXECUTE $shim$
      CREATE FUNCTION "auth"."uid"() RETURNS uuid
      LANGUAGE sql STABLE
      AS $body$
        SELECT NULLIF(
          current_setting('request.jwt.claim.sub', true),
          ''
        )::uuid
      $body$
    $shim$;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. import_batches: the stored draft of a bulk upload (D9)
-- ---------------------------------------------------------------------------
-- A bulk upload is stored once, as a `draft` holding its file and no row; it
-- is `sent` when its rows are applied, or `discarded` by its uploader, which
-- removes the file (`storage_path` back to null; the row stays as the trace
-- the audit row names). Every import of today is `sent`. `status` keeps its
-- meaning — `processing` until the sent upload's packages are all formed and
-- submitted (an unfinished send), then `completed` — and a draft or a
-- discarded upload never leaves `processing` or carries counts.

-- AlterTable
ALTER TABLE "import_batches" ADD COLUMN "state" TEXT NOT NULL DEFAULT 'sent',
ADD COLUMN "category" TEXT,
ADD COLUMN "sheet_name" TEXT,
ADD COLUMN "header_row" INTEGER;

-- What an import is (`IMPORT_SOURCES`): + `bulk`, the generic upload.
ALTER TABLE "import_batches" DROP CONSTRAINT "import_batches_source_check";
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_source_check"
  CHECK ("source" IN ('template', 'shell', 'petrol_ofisi', 'tanker', 'bulk'));

-- A fuel import keeps no file (C19) and names no company; a bulk upload keeps
-- its file and names no company either — its rows do. Restates
-- `import_batches_fuel_import_check` for the new source; a template or fuel
-- import passes it exactly as before.
ALTER TABLE "import_batches" DROP CONSTRAINT "import_batches_fuel_import_check";
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_source_shape_check"
  CHECK (
    "source" = 'template'
    OR (COALESCE(cardinality("subsidiary_ids"), 0) = 0 AND ("source" = 'bulk' OR "storage_path" IS NULL))
  );

-- A bulk upload names its category (`BULK_CATEGORY_DEFINITIONS`: Mobile
-- Combustion only in this phase); no other import does. The sheet and header
-- row read are a bulk upload's only.
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_bulk_check"
  CHECK (
    ("source" = 'bulk') = ("category" IS NOT NULL)
    AND ("category" IS NULL OR "category" IN ('Mobile Combustion'))
    AND ("source" = 'bulk' OR ("sheet_name" IS NULL AND "header_row" IS NULL))
    AND ("header_row" IS NULL OR "header_row" >= 1)
  );

-- The upload states (`IMPORT_UPLOAD_STATES`): only a bulk upload is ever a
-- draft or discarded. A draft holds its file; a discarded upload none; a sent
-- bulk upload keeps its original. Neither a draft nor a discarded upload has
-- been processed.
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_state_check"
  CHECK (COALESCE(
    "state" IN ('draft', 'sent', 'discarded')
    AND (
      ("state" = 'sent' AND ("source" <> 'bulk' OR "storage_path" IS NOT NULL))
      OR ("source" = 'bulk' AND "status" = 'processing'
        AND "accepted_count" IS NULL AND "rejected_count" IS NULL AND "completed_at" IS NULL
        AND (("state" = 'draft' AND "storage_path" IS NOT NULL) OR ("state" = 'discarded' AND "storage_path" IS NULL)))
    ),
    false
  ));

-- Target of `bulk_rows`' key: a row's upload is of its organisation, its
-- category and its uploader.
-- CreateIndex
CREATE UNIQUE INDEX "import_batches_id_organisation_id_category_uploaded_by_key" ON "import_batches"("id", "organisation_id", "category", "uploaded_by");

-- "This file was uploaded before" (bulk-upload spec): one sent file per
-- organisation and category, whoever sends it, even under two concurrent
-- sends. Drafts and discarded uploads may repeat a file.
CREATE UNIQUE INDEX "import_batches_sent_file_key"
  ON "import_batches" ("organisation_id", "category", "sha256")
  WHERE "source" = 'bulk' AND "state" = 'sent';

-- ---------------------------------------------------------------------------
-- 3. fuel_batches: the package of an upload's entity (D9)
-- ---------------------------------------------------------------------------
-- A package is one upload's rows of one entity — a company, or one of its
-- locations — and holds one record per fuel, usage and period, so it has no
-- account, invoice, sequence or single usage. Its source is `bulk`. A
-- provider batch keeps every column it had to carry (the shape CHECK), so
-- every stored batch still holds the old NOT NULLs. TA028, TA029, the status
-- and withdrawal CHECKs, and the records' (fuel_batch_id, subsidiary_id) key
-- are unchanged.

-- AlterTable
ALTER TABLE "fuel_batches" ADD COLUMN "import_batch_id" UUID,
ADD COLUMN "location_id" UUID,
ALTER COLUMN "fuel_account_id" DROP NOT NULL,
ALTER COLUMN "invoice_ref" DROP NOT NULL,
ALTER COLUMN "sequence" DROP NOT NULL,
ALTER COLUMN "usage" DROP NOT NULL;

ALTER TABLE "fuel_batches" DROP CONSTRAINT "fuel_batches_source_check";
ALTER TABLE "fuel_batches" ADD CONSTRAINT "fuel_batches_source_check"
  CHECK ("source" IN ('shell', 'petrol_ofisi', 'tanker', 'bulk'));

-- D6's category rule, unchanged for a batch with a usage; a package (no
-- single usage) is of a fuel category too, as its records must be
-- (`activity_records_fuel_batch_typed_check`).
ALTER TABLE "fuel_batches" DROP CONSTRAINT "fuel_batches_category_check";
ALTER TABLE "fuel_batches" ADD CONSTRAINT "fuel_batches_category_check"
  CHECK (
    "category" IN ('Mobile Combustion', 'Fuel')
    AND ("usage" IS NULL OR ("usage" = 'stationary') = ("category" = 'Fuel'))
  );

-- The two kinds of batch. A provider batch: its account, invoice, sequence
-- and usage, no upload and no location (every stored row). A package: its
-- upload, none of the four.
ALTER TABLE "fuel_batches" ADD CONSTRAINT "fuel_batches_shape_check"
  CHECK (
    ("source" <> 'bulk'
      AND "fuel_account_id" IS NOT NULL AND "invoice_ref" IS NOT NULL AND "sequence" IS NOT NULL AND "usage" IS NOT NULL
      AND "import_batch_id" IS NULL AND "location_id" IS NULL)
    OR ("source" = 'bulk'
      AND "fuel_account_id" IS NULL AND "invoice_ref" IS NULL AND "sequence" IS NULL AND "usage" IS NULL
      AND "import_batch_id" IS NOT NULL)
  );

-- CreateIndex
CREATE INDEX "fuel_batches_import_batch_id_idx" ON "fuel_batches"("import_batch_id");

-- CreateIndex
CREATE INDEX "fuel_batches_location_id_idx" ON "fuel_batches"("location_id");

-- Target of `bulk_rows`' package key: a row's package is of its upload, its
-- company and its category.
-- CreateIndex
CREATE UNIQUE INDEX "fuel_batches_id_import_batch_id_subsidiary_id_category_key" ON "fuel_batches"("id", "import_batch_id", "subsidiary_id", "category");

-- AddForeignKey
ALTER TABLE "fuel_batches" ADD CONSTRAINT "fuel_batches_import_batch_id_organisation_id_fkey" FOREIGN KEY ("import_batch_id", "organisation_id") REFERENCES "import_batches"("id", "organisation_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "fuel_batches" ADD CONSTRAINT "fuel_batches_location_id_subsidiary_id_fkey" FOREIGN KEY ("location_id", "subsidiary_id") REFERENCES "locations"("id", "subsidiary_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- One package per upload and entity, whatever its status (a resumed send
-- forms no package twice): a company's own package, and each location's.
CREATE UNIQUE INDEX "fuel_batches_upload_company_key"
  ON "fuel_batches" ("import_batch_id", "subsidiary_id")
  WHERE "import_batch_id" IS NOT NULL AND "location_id" IS NULL;
CREATE UNIQUE INDEX "fuel_batches_upload_location_key"
  ON "fuel_batches" ("import_batch_id", "location_id")
  WHERE "import_batch_id" IS NOT NULL AND "location_id" IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. bulk_rows: an upload's rows, stored when it is sent (D9, D11)
-- ---------------------------------------------------------------------------
-- One row per file row read, the skipped ones included (the upload's record
-- states their reasons, and out-of-scope rows' number and quantity). `fields`
-- holds the row's mapped values; the plate or unit number is stored there in
-- normalised form, and only there (D11). `dedupe_digest` =
-- HMAC-SHA256(the organisation's `fuel_dedupe_keys` key, the row's repeat
-- key), unique among the organisation's counted rows of a category.

-- CreateTable
CREATE TABLE "bulk_rows" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "import_batch_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "uploaded_by" UUID NOT NULL,
    "row_number" INTEGER NOT NULL,
    "subsidiary_id" UUID,
    "location_id" UUID,
    "state" TEXT NOT NULL,
    "skip_reason" TEXT,
    "period_kind" TEXT,
    "year" INTEGER,
    "month" INTEGER,
    "quantity" DECIMAL,
    "fields" JSONB NOT NULL,
    "dedupe_digest" CHAR(64),
    "fuel_batch_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "bulk_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bulk_rows_import_batch_id_row_number_key" ON "bulk_rows"("import_batch_id", "row_number");

-- CreateIndex
CREATE INDEX "bulk_rows_import_batch_id_state_idx" ON "bulk_rows"("import_batch_id", "state");

-- CreateIndex
CREATE INDEX "bulk_rows_fuel_batch_id_idx" ON "bulk_rows"("fuel_batch_id");

-- CreateIndex
CREATE INDEX "bulk_rows_subsidiary_id_state_idx" ON "bulk_rows"("subsidiary_id", "state");

-- CreateIndex
CREATE INDEX "bulk_rows_location_id_idx" ON "bulk_rows"("location_id");

-- AddForeignKey
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A row's upload is of its organisation, category and uploader.
-- AddForeignKey
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_import_batch_fkey" FOREIGN KEY ("import_batch_id", "organisation_id", "category", "uploaded_by") REFERENCES "import_batches"("id", "organisation_id", "category", "uploaded_by") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A row's location is of its company.
-- AddForeignKey
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_location_id_subsidiary_id_fkey" FOREIGN KEY ("location_id", "subsidiary_id") REFERENCES "locations"("id", "subsidiary_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A packaged row's package is of its upload, company and category.
-- AddForeignKey
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_fuel_batch_fkey" FOREIGN KEY ("fuel_batch_id", "import_batch_id", "subsidiary_id", "category") REFERENCES "fuel_batches"("id", "import_batch_id", "subsidiary_id", "category") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The row states (`BULK_ROW_STATES`) and the columns each holds. A counted
-- row — `staged` (applied, waiting for its package), `packaged`, or
-- `withdrawn` with its package — has its company, period, quantity and digest
-- and no skip reason; a `skipped` row its reason and no package. Wrapped in
-- COALESCE(…, false): a CHECK passes on NULL.
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_state_check"
  CHECK (COALESCE(
    ("state" IN ('staged', 'packaged', 'withdrawn')
      AND "skip_reason" IS NULL AND "subsidiary_id" IS NOT NULL AND "period_kind" IS NOT NULL
      AND "quantity" IS NOT NULL AND "quantity" >= 0 AND "quantity" <= 1000000000000
      AND "dedupe_digest" IS NOT NULL
      AND ("fuel_batch_id" IS NULL) = ("state" = 'staged'))
    OR ("state" = 'skipped' AND "skip_reason" IS NOT NULL AND "fuel_batch_id" IS NULL),
    false
  ));

-- Why a row is not sent (`BULK_SKIP_REASONS`, the preview's reasons). An
-- out-of-scope row names no entity: its name was answered out of scope.
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_skip_reason_check"
  CHECK (
    "skip_reason" IS NULL
    OR ("skip_reason" IN ('missing_field', 'invalid_number', 'no_date', 'repeat', 'total_row', 'out_of_scope',
          'not_valid_for_category', 'outside_access', 'not_fuel', 'skipped_by_user')
      AND ("skip_reason" <> 'out_of_scope' OR ("subsidiary_id" IS NULL AND "location_id" IS NULL)))
  );

-- A month of a year, or a year (`BULK_PERIOD_KINDS`); none for a row skipped
-- before its period was read.
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_period_check"
  CHECK (COALESCE(
    ("period_kind" IS NULL AND "year" IS NULL AND "month" IS NULL)
    OR ("period_kind" = 'monthly' AND "year" BETWEEN 2000 AND 2100 AND "month" BETWEEN 1 AND 12)
    OR ("period_kind" = 'annual' AND "year" BETWEEN 2000 AND 2100 AND "month" IS NULL),
    false
  ));

-- The values every row holds to: a file row number, an object of fields, a
-- lowercase hex digest, a finite quantity, and a location only with its company.
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_values_check"
  CHECK (COALESCE(
    "row_number" >= 1
    AND jsonb_typeof("fields") = 'object'
    AND ("dedupe_digest" IS NULL OR "dedupe_digest" ~ '^[0-9a-f]{64}$')
    AND ("quantity" IS NULL OR ("quantity" > '-Infinity'::numeric AND "quantity" < 'Infinity'::numeric))
    AND ("location_id" IS NULL OR "subsidiary_id" IS NOT NULL),
    false
  ));

-- A row's repeat key is stored once among the organisation's counted rows of
-- a category, for every writer: a row withdrawn with its package leaves its
-- key free, and a skipped row (a repeat among them) never holds it.
CREATE UNIQUE INDEX "bulk_rows_live_dedupe_key"
  ON "bulk_rows" ("organisation_id", "category", "dedupe_digest")
  WHERE "state" IN ('staged', 'packaged');

-- ---------------------------------------------------------------------------
-- 5. bulk_mappings: the organisation's saved choices (D9, D10)
-- ---------------------------------------------------------------------------
-- One saved answer per organisation, category, kind, field and folded key
-- (`BULK_MAPPING_KINDS`):
--   column_set  the column map of a header sequence (key: its sha256 hex);
--               `value` is the map, an object;
--   entity      a company or unit name: its entity (`subsidiary_id`, and
--               `location_id` for a location — composite keys keep both in
--               the organisation) or "out_of_scope" in `value`;
--   value       a value of a field (`field_key`): the allowed value or the
--               skip answer, a string;
--   usage       a unit number's usage, on-road or off-road.
-- Saved on send; corrected or deleted on the saved mappings screen only, one
-- audit row each. A company or location deleted takes its answers with it
-- (the next upload asks again).

-- CreateTable
CREATE TABLE "bulk_mappings" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "field_key" TEXT,
    "folded_key" TEXT NOT NULL,
    "value" JSONB,
    "subsidiary_id" UUID,
    "location_id" UUID,
    "saved_by" UUID NOT NULL,
    "saved_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(6),

    CONSTRAINT "bulk_mappings_pkey" PRIMARY KEY ("id")
);

-- The choice's key. NULLS NOT DISTINCT: only a `value` answer has a field, and
-- the others must still be one per key.
-- CreateIndex
CREATE UNIQUE INDEX "bulk_mappings_choice_key" ON "bulk_mappings"("organisation_id", "category", "kind", "field_key", "folded_key") NULLS NOT DISTINCT;

-- CreateIndex
CREATE INDEX "bulk_mappings_subsidiary_id_idx" ON "bulk_mappings"("subsidiary_id");

-- CreateIndex
CREATE INDEX "bulk_mappings_location_id_idx" ON "bulk_mappings"("location_id");

-- AddForeignKey
ALTER TABLE "bulk_mappings" ADD CONSTRAINT "bulk_mappings_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "bulk_mappings" ADD CONSTRAINT "bulk_mappings_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "bulk_mappings" ADD CONSTRAINT "bulk_mappings_location_id_subsidiary_id_fkey" FOREIGN KEY ("location_id", "subsidiary_id") REFERENCES "locations"("id", "subsidiary_id") ON DELETE CASCADE ON UPDATE RESTRICT;

ALTER TABLE "bulk_mappings" ADD CONSTRAINT "bulk_mappings_category_check"
  CHECK ("category" IN ('Mobile Combustion'));

-- Each kind's key and answer. Wrapped in COALESCE(…, false): a CHECK passes on NULL.
ALTER TABLE "bulk_mappings" ADD CONSTRAINT "bulk_mappings_kind_check"
  CHECK (COALESCE(
    length("folded_key") BETWEEN 1 AND 512
    AND ("location_id" IS NULL OR "subsidiary_id" IS NOT NULL)
    AND (
      ("kind" = 'column_set' AND "field_key" IS NULL AND "subsidiary_id" IS NULL
        AND "folded_key" ~ '^[0-9a-f]{64}$' AND jsonb_typeof("value") = 'object')
      OR ("kind" = 'entity' AND "field_key" IS NULL
        AND (("subsidiary_id" IS NOT NULL AND "value" IS NULL)
          OR ("subsidiary_id" IS NULL AND "value" = '"out_of_scope"'::jsonb)))
      OR ("kind" = 'value' AND "field_key" ~ '^[a-z][A-Za-z0-9]{0,63}$' AND "subsidiary_id" IS NULL
        AND jsonb_typeof("value") = 'string')
      OR ("kind" = 'usage' AND "field_key" IS NULL AND "subsidiary_id" IS NULL
        AND "value" IN ('"on_road"'::jsonb, '"off_road"'::jsonb))
    ),
    false
  ));

-- A correction names who made it and when, together.
ALTER TABLE "bulk_mappings" ADD CONSTRAINT "bulk_mappings_updated_check"
  CHECK (("updated_by" IS NULL) = ("updated_at" IS NULL));

-- ---------------------------------------------------------------------------
-- 6. RLS — ENABLE, never FORCE; SELECT-only, auth.uid()-keyed
-- ---------------------------------------------------------------------------
-- The API runs as tonyai_runtime (BYPASSRLS) and scopes every query itself;
-- these confine a direct PostgREST client. The organisation-wide branch is a
-- masterkey's and an auditor's (`scope.organisation`). The grant branch reads
-- the reader's access row in the row's company, of the same organisation
-- (design D2): a super_admin's company row (`kind = 'assigned'`) reads the
-- company in full; any other row — a standard user's company row, a central
-- reporter's grant row — the row's category when the access row holds it,
-- and the reader's own uploads. A row with no entity (skipped before one was
-- known, or out of scope) is read by its uploader only.

ALTER TABLE "bulk_rows" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bulk_mappings" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "bulk_rows_select_scoped" ON "bulk_rows" FOR SELECT TO authenticated USING (
  EXISTS (
    SELECT 1 FROM "profiles" p
    WHERE p."id" = (SELECT auth.uid())
      AND p."organisation_id" = "bulk_rows"."organisation_id"
      AND p."role" = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])
  )
  OR ("bulk_rows"."subsidiary_id" IS NULL
    AND "bulk_rows"."uploaded_by" = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM "profiles" p
      WHERE p."id" = (SELECT auth.uid())
        AND p."organisation_id" = "bulk_rows"."organisation_id"
    ))
  OR EXISTS (
    SELECT 1 FROM "user_subsidiary_access" usa
    JOIN "profiles" p ON p."id" = usa."user_id"
    JOIN "subsidiaries" s ON s."id" = usa."subsidiary_id"
    WHERE usa."user_id" = (SELECT auth.uid())
      AND usa."subsidiary_id" = "bulk_rows"."subsidiary_id"
      AND p."organisation_id" = "bulk_rows"."organisation_id"
      AND s."organisation_id" = "bulk_rows"."organisation_id"
      AND (
        (usa."kind" = 'assigned' AND usa."role" = 'super_admin'::"UserRole")
        OR "bulk_rows"."category" = ANY (usa."categories")
        OR "bulk_rows"."uploaded_by" = (SELECT auth.uid())
      )
  )
);

-- Saved choices are the organisation's, not a company's: read by the
-- organisation-wide readers, and by a central reporter of the organisation
-- (the saved mappings screen, `bulk_mapping.manage`) for a category its grant
-- holds. A company role never reads them directly.
CREATE POLICY "bulk_mappings_select_scoped" ON "bulk_mappings" FOR SELECT TO authenticated USING (
  EXISTS (
    SELECT 1 FROM "profiles" p
    WHERE p."id" = (SELECT auth.uid())
      AND p."organisation_id" = "bulk_mappings"."organisation_id"
      AND p."role" = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])
  )
  OR EXISTS (
    SELECT 1 FROM "user_subsidiary_access" usa
    JOIN "profiles" p ON p."id" = usa."user_id"
    JOIN "subsidiaries" s ON s."id" = usa."subsidiary_id"
    WHERE usa."user_id" = (SELECT auth.uid())
      AND usa."kind" = 'central_reporter'
      AND p."organisation_id" = "bulk_mappings"."organisation_id"
      AND s."organisation_id" = "bulk_mappings"."organisation_id"
      AND "bulk_mappings"."category" = ANY (usa."categories")
  )
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping bulk_rows and bulk_mappings client grants';
    RETURN;
  END IF;
  REVOKE ALL ON "bulk_rows", "bulk_mappings" FROM anon, authenticated, service_role;
  GRANT SELECT ON "bulk_rows", "bulk_mappings" TO anon, authenticated, service_role;
END
$$;

-- ---------------------------------------------------------------------------
-- 7. Runtime grants (runtime-role.mjs RUNTIME_TABLE_PRIVILEGES, RUNTIME_COLUMN_UPDATES)
-- ---------------------------------------------------------------------------
-- A staged row is never deleted (a draft holds none): it is packaged, skipped
-- when the authority check at formation refuses it, or withdrawn with its
-- package. Its upload, company, period, quantity, fields and digest never
-- change. A saved choice is inserted on send, corrected (its answer and who
-- corrected it) or deleted on the saved mappings screen; its key never
-- changes. `import_batches`' and `fuel_batches`' new columns are covered by
-- those tables' existing grants (table-wide INSERT and UPDATE on
-- `import_batches`; INSERT on `fuel_batches`, whose new columns are written
-- once, at insert).

GRANT SELECT, INSERT ON "bulk_rows" TO "tonyai_runtime";
GRANT UPDATE ("state", "skip_reason", "fuel_batch_id", "updated_at") ON "bulk_rows" TO "tonyai_runtime";
GRANT SELECT, INSERT, DELETE ON "bulk_mappings" TO "tonyai_runtime";
GRANT UPDATE ("value", "subsidiary_id", "location_id", "updated_by", "updated_at") ON "bulk_mappings" TO "tonyai_runtime";
