-- phase3-round2-access-tree-and-upload (PR2 of Phase 3 Round 2), part 2:
-- restore, the shared tree and the upload intake (tasks 2.2, 3.2, 3.4, 5.2).
--
--   1. a kept withdrawal is marked restored by the access writer (item 22);
--   2. a company can be retired from future selection and entry, its
--      history kept (`retired_at`, `retired_by`; a location has them since
--      PR1) — only a masterkey's `tree.restructure` writes them; TA019
--      refuses a new record on a retired company or location for every writer;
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

-- TA019, extended: a retired company or location takes no new activity
-- record, and no record is moved onto one — from any writer. A record
-- already held keeps it (history), and its other edits pass.
CREATE OR REPLACE FUNCTION "public"."activity_records_entity_open"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  node_type_v text;
  control_v text;
  retired_v timestamptz;
  location_retired_v timestamptz;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."subsidiary_id" IS NOT DISTINCT FROM OLD."subsidiary_id"
     AND NEW."location_id" IS NOT DISTINCT FROM OLD."location_id" THEN
    RETURN NEW;
  END IF;
  SELECT s."node_type"::text, s."control"::text, s."retired_at" INTO node_type_v, control_v, retired_v
    FROM "public"."subsidiaries" s
   WHERE s."id" = NEW."subsidiary_id"
     FOR SHARE;
  IF node_type_v = 'sector_group' OR control_v = 'associate' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA019',
      MESSAGE = format('entity_closed_to_data_entry: subsidiary %s is outside the Scope 1 and 2 inventory (a %s %s) and takes no activity record', NEW."subsidiary_id", control_v, node_type_v);
  END IF;
  IF retired_v IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."subsidiary_id" IS DISTINCT FROM OLD."subsidiary_id") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA019',
      MESSAGE = format('entity_closed_to_data_entry: subsidiary %s is retired and takes no new activity record', NEW."subsidiary_id");
  END IF;
  IF NEW."location_id" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."location_id" IS DISTINCT FROM OLD."location_id") THEN
    SELECT l."retired_at" INTO location_retired_v
      FROM "public"."locations" l
     WHERE l."id" = NEW."location_id"
       FOR SHARE;
    IF location_retired_v IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA019',
        MESSAGE = format('entity_closed_to_data_entry: location %s is retired and takes no new activity record', NEW."location_id");
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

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
