-- tonyai:forward-only
BEGIN;
SET LOCAL lock_timeout = '5s';

-- TA025 preserves the origin. The latest authority generation determines
-- whether a covered central record can share its period with company work.
CREATE FUNCTION public.central_record_transferred(record_id uuid, company_id uuid, category_name text)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $authority$
  SELECT EXISTS (
    SELECT FROM public.work_transfer_coverage c
    JOIN public.work_transfer_events e ON e.id = c.transfer_id
    WHERE c.record_id = $1 AND c.subsidiary_id = $2 AND e.category = $3
      AND e.entry_party = 'company_user'
      -- A grant written by an older API has no new generation yet.
      AND NOT EXISTS (
        SELECT FROM public.user_subsidiary_access g
        JOIN public.profiles p ON p.id = g.user_id
        WHERE g.subsidiary_id = $2 AND g.kind = 'central_reporter'
          AND $3 = ANY(g.categories) AND p.disabled_at IS NULL
      )
      AND NOT EXISTS (
        SELECT FROM public.work_transfer_events newer
        WHERE newer.subsidiary_id = $2 AND newer.category = $3
          AND newer.generation > e.generation
      )
  );
$authority$;

REVOKE ALL ON FUNCTION public.central_record_transferred(uuid, uuid, text) FROM PUBLIC;
DO $roles$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tonyai_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.central_record_transferred(uuid, uuid, text) TO tonyai_runtime;
  END IF;
END
$roles$;

CREATE OR REPLACE FUNCTION "public"."activity_records_single_entry"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  other_id uuid;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW."subsidiary_id" IS NOT DISTINCT FROM OLD."subsidiary_id"
     -- TA001 freezes the site of every committed record. Let that guard
     -- return its established refusal before TA026 reads transfer coverage.
     AND (NEW.location_id IS NOT DISTINCT FROM OLD.location_id OR OLD.status NOT IN ('draft', 'rejected'))
     AND NEW."category" IS NOT DISTINCT FROM OLD."category"
     AND NEW."reporting_year" IS NOT DISTINCT FROM OLD."reporting_year"
     AND NEW."reporting_period" IS NOT DISTINCT FROM OLD."reporting_period"
     AND NEW."period_value" IS NOT DISTINCT FROM OLD."period_value"
     AND NEW."created_by" IS NOT DISTINCT FROM OLD."created_by"
     AND NEW."entry_party" IS NOT DISTINCT FROM OLD."entry_party" THEN
    -- A status step changes no party and no period, and a voided record never
    -- comes back: records are judged when they are entered and when their
    -- identity moves, never again on a submit, a decision, a lock or a void.
    RETURN NEW;
  END IF;
  IF NEW."status"::text = 'voided' OR NEW."entry_party" IS NULL THEN
    RETURN NEW;
  END IF;

  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA026',
      MESSAGE = 'write activity records under READ COMMITTED: a stricter isolation level cannot see a record committed meanwhile';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtext('tonyai.reported_category'),
    pg_catalog.hashtext(pg_catalog.concat_ws('|', NEW.subsidiary_id, NEW.category)));
  -- One lock per company, category and year: records of overlapping periods
  -- (a month and its quarter, any period and the year) take the same lock, so
  -- two parties racing in different granularities are decided one after the
  -- other.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tonyai.single_entry_period'),
    pg_catalog.hashtext(pg_catalog.concat_ws('|', NEW."subsidiary_id", NEW."category",
      NEW."reporting_year")));

  -- A new statement under READ COMMITTED: it reads every record committed
  -- while this one waited for the lock.
  SELECT r."id" INTO other_id
    FROM "public"."activity_records" r
   WHERE r."subsidiary_id" = NEW."subsidiary_id"
     AND r."category" = NEW."category"
     AND r."reporting_year" = NEW."reporting_year"
     AND (
           (r."reporting_period" = NEW."reporting_period" AND r."period_value" = NEW."period_value")
           OR r."reporting_period" = 'annual'
           OR NEW."reporting_period" = 'annual'
           OR (r."reporting_period" = 'monthly' AND NEW."reporting_period" = 'quarterly'
               AND CASE WHEN r."period_value" IN ('January', 'February', 'March') THEN 'Q1'
                   WHEN r."period_value" IN ('April', 'May', 'June') THEN 'Q2'
                   WHEN r."period_value" IN ('July', 'August', 'September') THEN 'Q3'
                   WHEN r."period_value" IN ('October', 'November', 'December') THEN 'Q4' END = NEW."period_value")
           OR (r."reporting_period" = 'quarterly' AND NEW."reporting_period" = 'monthly'
               AND CASE WHEN NEW."period_value" IN ('January', 'February', 'March') THEN 'Q1'
                   WHEN NEW."period_value" IN ('April', 'May', 'June') THEN 'Q2'
                   WHEN NEW."period_value" IN ('July', 'August', 'September') THEN 'Q3'
                   WHEN NEW."period_value" IN ('October', 'November', 'December') THEN 'Q4' END = r."period_value")
         )
     AND r."id" <> NEW."id"
     AND r."status"::text <> 'voided'
     AND r."entry_party" IS NOT NULL
     AND r."entry_party" <> NEW."entry_party"
     AND NOT (r.location_id IS DISTINCT FROM NEW.location_id AND public.central_record_transferred(
       CASE WHEN NEW.entry_party = 'central_reporter' THEN NEW.id ELSE r.id END,
       NEW.subsidiary_id, NEW.category))
   LIMIT 1;
  IF other_id IS NOT NULL THEN
    -- Preserve the unique-index refusal for an exact repeat of a covered slot.
    -- The query above has already matched the company, category and year.
    IF EXISTS (
      SELECT FROM public.activity_records r WHERE r.id = other_id
        AND (r.location_id, r.reporting_period, r.period_value, r.activity_type, r.fuel_batch_id)
          IS NOT DISTINCT FROM (NEW.location_id, NEW.reporting_period, NEW.period_value, NEW.activity_type, NEW.fuel_batch_id)
        AND public.central_record_transferred(
          CASE WHEN NEW.entry_party = 'central_reporter' THEN NEW.id ELSE r.id END,
          NEW.subsidiary_id, NEW.category)
    ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING
      ERRCODE = 'TA026',
      MESSAGE = format('single_entry_period_conflict: side=%s; subsidiary %s already holds record %s of %s for %s %s %s %s',
        CASE NEW."entry_party" WHEN 'central_reporter' THEN 'company_users' ELSE 'central_reporter' END,
        NEW."subsidiary_id", other_id,
        CASE NEW."entry_party" WHEN 'central_reporter' THEN 'its own standard users' ELSE 'a central reporter' END,
        NEW."category", NEW."reporting_year", NEW."reporting_period", NEW."period_value");
  END IF;
  RETURN NEW;
END
$fn$;

COMMIT;
