-- phase3-follow-ups-group-a, item 6 (design D3): the application's database
-- role updates only the columns of `activity_records` and `import_batches`
-- the API writes, and a kept file's location changes only to empty.
--
-- Until now `tonyai_runtime` held table-wide UPDATE on both. TA006 freezes a
-- record's `created_by` for every session except the runtime role and the
-- owner, and TA025 guards its entry party and its two company columns, so a
-- runtime session could still rewrite who entered a record; and it could point
-- an upload's `storage_path` at another object, which the download then signs.
--
-- The column lists were re-derived from every writer before this migration
-- was written: each Prisma `update`/`updateMany` on the two models in
-- `apps/api/src`, the one raw `UPDATE import_batches` (`settle-upload.ts`:
-- `status`, `completed_at`), and `packages/db/scripts/anomaly-recompute.lib.mjs`
-- (the anomaly columns). No `upsert`, nested write or invoker trigger updates
-- either table. They match design D3 exactly; no difference to record.
-- INSERT and SELECT stay table-wide (Prisma sends schema defaults on insert),
-- and `SELECT … FOR UPDATE` needs UPDATE on one column only, which both keep.
--
-- No table, column, index or data change. Rollback: GRANT UPDATE ON both
-- tables TO "tonyai_runtime" and drop the trigger and its function.

-- ---------------------------------------------------------------------------
-- 1. Column-level UPDATE grants
-- ---------------------------------------------------------------------------
REVOKE UPDATE ON "activity_records", "import_batches" FROM "tonyai_runtime";

-- Never: id, subsidiary_id, created_by, import_batch_id,
-- reported_by_subsidiary_id, entry_party, fuel_batch_id, created_at.
GRANT UPDATE ("reporting_year", "category", "scope", "activity_value", "activity_unit", "anomaly_flag",
  "anomaly_baseline_prior_count", "anomaly_baseline_tco2e", "calculation", "location_id", "reporting_period",
  "activity_type", "period_value", "input", "parameters", "variance_reason", "status", "review_note", "reviewed_by",
  "reviewed_at", "submitted_at", "submission_count", "void_reason", "voided_by", "voided_at", "updated_at")
  ON "activity_records" TO "tonyai_runtime";

-- Never: id, organisation_id, uploaded_by, subsidiary_ids, file_name,
-- file_format, size_bytes, sha256, source, category, membership_key, created_at.
GRANT UPDATE ("status", "accepted_count", "rejected_count", "completed_at", "sheet_name", "header_row", "total_rows",
  "state", "storage_path", "updated_at")
  ON "import_batches" TO "tonyai_runtime";

-- ---------------------------------------------------------------------------
-- 2. A kept file is the upload's own, and its location changes only to empty
--    (TA031)
-- ---------------------------------------------------------------------------
-- A new row names its own file — `<organisation_id>/<id>/source.<csv|xlsx|xls>`,
-- the one shape the API writes (`BulkUploadsService.create`, the template
-- importer) — or none, so no row can claim another upload's object (security
-- review F1, owner's choice 2026-12-01). An object written but not yet recorded
-- can still be claimed by a writer holding the runtime role's credentials: the
-- database cannot tell two such writers apart (accepted for the pilot,
-- D-20261201-12; LP5-02). Afterwards only a draft's discard clears it — `draft` to
-- `discarded` with the location (`BulkUploadsService.discard`), so the column
-- stays granted; a sent upload or import keeps its original, and any other
-- change is refused (external review P2). A recorded upload's state moves only
-- from draft to sent or discarded, so a sent upload is never made a draft again
-- to be discarded (external review 2, P2). Both bind every writer, the owner included. Existing rows are not
-- re-checked. No replica-mode exception: a restore's rows were written by the
-- API, in that shape.
CREATE OR REPLACE FUNCTION "public"."import_batches_storage_path_fixed"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  own text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    own := NEW."organisation_id"::text || '/' || NEW."id"::text || '/source.';
    IF NEW."storage_path" IS NOT NULL
       AND NEW."storage_path" NOT IN (own || 'csv', own || 'xlsx', own || 'xls') THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA031',
        MESSAGE = format('storage_path_fixed: upload %s names a file that is not its own', NEW."id");
    END IF;
    RETURN NEW;
  END IF;
  -- A recorded upload's state only moves forward: a draft is sent or
  -- discarded, and nothing else changes it (external review 2, P2: a sent
  -- upload turned back into a draft could then be discarded, dropping its file).
  IF NEW."state" IS DISTINCT FROM OLD."state"
     AND NOT (OLD."state" = 'draft' AND NEW."state" IN ('sent', 'discarded')) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA031',
      MESSAGE = format('storage_path_fixed: upload %s moves only from draft to sent or discarded', OLD."id");
  END IF;
  IF NEW."storage_path" IS DISTINCT FROM OLD."storage_path"
     AND (NEW."storage_path" IS NOT NULL OR OLD."state" <> 'draft' OR NEW."state" <> 'discarded') THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA031',
      MESSAGE = format('storage_path_fixed: the file of upload %s is not moved; only a draft''s discard clears it', OLD."id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."import_batches_storage_path_fixed"() FROM PUBLIC;

DROP TRIGGER IF EXISTS "import_batches_storage_path_fixed" ON "import_batches";
CREATE TRIGGER "import_batches_storage_path_fixed"
  BEFORE INSERT OR UPDATE OF "storage_path", "state" ON "import_batches"
  FOR EACH ROW EXECUTE FUNCTION "public"."import_batches_storage_path_fixed"();
ALTER TABLE "import_batches" ENABLE ALWAYS TRIGGER "import_batches_storage_path_fixed";
