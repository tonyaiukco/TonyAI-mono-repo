-- phase3-round2-access-tree-and-upload (PR2 of Phase 3 Round 2), part 2:
-- restore, the shared tree and the upload intake (tasks 2.2, 3.2, 3.4, 5.2).
--
--   1. a kept withdrawal is marked restored by the access writer (item 22);
--   2. a company can be retired from future selection and entry, its
--      history kept (`retired_at`, `retired_by`; a location has them since
--      PR1) — only a masterkey's `tree.restructure` writes them;
--   3. a created organisation may name its trading name (item 23);
--   4. a bulk upload is an `intake` while its values are being answered: it
--      holds its source file, is never listed, resumed, matched as a repeat
--      or formed into packages, and becomes a `draft` only once a positive
--      number of rows is eligible (item 29) — a final zero discards it.
--
-- Hand-written. It drops no index: the raw NULLS NOT DISTINCT index
-- "activity_records_reporting_entity_period_category_key" is untouched.

SET LOCAL lock_timeout = '5s';

-- 2. Company retirement
ALTER TABLE "subsidiaries"
  ADD COLUMN "retired_at" TIMESTAMPTZ(6),
  ADD COLUMN "retired_by" UUID;
ALTER TABLE "subsidiaries"
  ADD CONSTRAINT "subsidiaries_retired_check" CHECK ("retired_by" IS NULL OR "retired_at" IS NOT NULL);

-- 4. The upload intake
ALTER TABLE "import_batches" DROP CONSTRAINT "import_batches_state_check";
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_state_check"
  CHECK (COALESCE(
    "state" IN ('intake', 'draft', 'sent', 'discarded')
    AND (
      ("state" = 'sent' AND ("source" <> 'bulk' OR "storage_path" IS NOT NULL))
      OR ("source" = 'bulk' AND "status" = 'processing'
        AND "accepted_count" IS NULL AND "rejected_count" IS NULL AND "completed_at" IS NULL
        AND (("state" IN ('intake', 'draft') AND "storage_path" IS NOT NULL) OR ("state" = 'discarded' AND "storage_path" IS NULL)))
    ),
  false));

-- runtime-role.mjs RUNTIME_COLUMN_UPDATES / RUNTIME_COLUMN_INSERTS.
GRANT UPDATE ("restored_at", "restored_by") ON "membership_access_removals" TO "tonyai_runtime";
GRANT UPDATE ("retired_at", "retired_by") ON "subsidiaries" TO "tonyai_runtime";
GRANT INSERT ("trading_name") ON "organisations" TO "tonyai_runtime";
