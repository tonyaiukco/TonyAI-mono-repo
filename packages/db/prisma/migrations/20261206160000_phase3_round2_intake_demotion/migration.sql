-- phase3-round2-access-tree-and-upload (PR2, review fix): an upload the
-- values step promoted to a draft returns to an intake when a changed answer
-- leaves a final zero, so the file and its handle are kept and a later
-- positive count promotes it again (bulk-uploads.service.ts settleZeroDraft).
--
-- TA031 (`import_batches_storage_path_fixed`) gains exactly one transition:
-- draft -> intake. The function is repeated from
-- 20261206140000_phase3_round2_intake_and_location_move with only the state
-- clause and its message changed; the storage-path clause is unchanged, so a
-- demotion cannot move or clear the file. Its grants and trigger stay as they
-- are (CREATE OR REPLACE keeps the function's owner and ACL).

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
     AND NOT (OLD."state" = 'draft' AND NEW."state" IN ('sent', 'discarded', 'intake'))
     AND NOT (OLD."state" = 'intake' AND NEW."state" IN ('draft', 'discarded')) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA031',
      MESSAGE = format('storage_path_fixed: upload %s moves only from intake to draft or discarded, or from draft to intake, sent or discarded', OLD."id");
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
