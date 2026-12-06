-- phase3-round2-access-tree-and-upload (PR2), part 3: two integrity
-- triggers taught the PR2 transitions (found by the integration suite).
--
--   1. TA031 (`import_batches_storage_path_fixed`): an upload's state still
--      only moves forward, now also from `intake` — to `draft` (its values
--      gave a positive count) or to `discarded` (by its uploader, a final
--      zero's retirement, or its expiry), which alone clears its file;
--   2. TA021 (`locations_company_holds_records`): a facility still stays with
--      its company, except in the masterkey's tree move of that facility
--      (`POST /company-tree/move`), which names it for its own transaction
--      (`tonyai.location_move`) after checking that nothing refers to it; the
--      destination is never a sector group. A record or a package of the
--      facility still holds it there through their composite keys.
--
-- Hand-written. It drops no index: the raw NULLS NOT DISTINCT index
-- "activity_records_reporting_entity_period_category_key" is untouched.

SET LOCAL lock_timeout = '5s';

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
  -- A recorded upload's state only moves forward: an intake becomes a draft
  -- or is discarded (PR2), a draft is sent or discarded, and nothing else
  -- changes it (external review 2, P2: a sent upload turned back into a
  -- draft could then be discarded, dropping its file).
  IF NEW."state" IS DISTINCT FROM OLD."state"
     AND NOT (OLD."state" = 'draft' AND NEW."state" IN ('sent', 'discarded'))
     AND NOT (OLD."state" = 'intake' AND NEW."state" IN ('draft', 'discarded')) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA031',
      MESSAGE = format('storage_path_fixed: upload %s moves only from intake to draft or discarded, or from draft to sent or discarded', OLD."id");
  END IF;
  IF NEW."storage_path" IS DISTINCT FROM OLD."storage_path"
     AND (NEW."storage_path" IS NOT NULL OR OLD."state" NOT IN ('intake', 'draft') OR NEW."state" <> 'discarded') THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA031',
      MESSAGE = format('storage_path_fixed: the file of upload %s is not moved; only a discard clears it', OLD."id");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."import_batches_storage_path_fixed"() FROM PUBLIC;

CREATE OR REPLACE FUNCTION "public"."locations_company_holds_records"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  node_type_v text;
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
  SELECT s."node_type"::text INTO node_type_v
    FROM "public"."subsidiaries" s
   WHERE s."id" = NEW."subsidiary_id";
  IF node_type_v = 'sector_group' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA021',
      MESSAGE = format('node_placement_invalid: subsidiary %s is a sector group and holds no facility', NEW."subsidiary_id");
  END IF;
  RETURN NEW;
END
$fn$;
