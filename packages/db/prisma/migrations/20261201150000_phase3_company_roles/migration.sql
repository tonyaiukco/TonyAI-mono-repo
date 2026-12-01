-- phase3-memberships-and-bulk-upload, migration A (design D1, D2, D7): a role
-- held per company, every database reader of the grant branch reading the
-- access row's role, and a record's entry party stored when it is written.
--
-- Forward-only. The previous API image is unsafe against the new key and the
-- restated policies: a failed deploy rolls forward (design "Migration Plan" 4).
--
-- Order:
--   1. `user_subsidiary_access.role`, back-filled from the account's role; an
--      access row of a masterkey or an auditor (none is written by the API) is
--      withdrawn with an audit row; the role's CHECK and the key
--      (user_id, subsidiary_id, kind), so a person holds a company role and a
--      central reporter row for the same company;
--   2. the access table's own guard: no company row for an organisation-wide
--      role, and a super_admin row presupposes the organisation's masterkey
--      (moved from `profiles`); the profile's guard: an account holding access
--      rows is not made a masterkey or an auditor;
--   3. the grant branch of seven SELECT policies reads the row's role (only a
--      company row, never a grant row, gives a super_admin's full read);
--   4. `activity_records.entry_party`, back-filled from today's data, TA025
--      rewritten to set and freeze it, TA026 to compare stored parties, TA024
--      dropped (a category given to a central reporter now closes for the
--      company's standard users at read time, design D7);
--   5. the runtime role's column grants: a role changed in place, a kind never.
--
-- Hand-written: `prisma migrate dev` re-proposes dropping the raw NULLS NOT
-- DISTINCT index "activity_records_reporting_entity_period_category_key" on
-- every generation (CLAUDE.md). This migration drops no index. `audit_log` is
-- append-only: INSERT is the only statement run on it.

-- ALTER TABLE and ALTER POLICY take ACCESS EXCLUSIVE locks until commit; queued
-- behind a long transaction they would stall every request. Give up instead,
-- and let the deploy be retried.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. The role on the access row
-- ---------------------------------------------------------------------------

ALTER TABLE "user_subsidiary_access" ADD COLUMN "role" "UserRole";

-- A masterkey or an auditor reads the whole organisation and holds no company
-- row (design D1). Such a row is withdrawn, one audit row each; the API never
-- wrote one, so this is expected to touch nothing.
INSERT INTO "audit_log" ("id", "user_id", "action", "entity", "entity_id", "diff", "created_at", "organisation_id", "role")
SELECT
  gen_random_uuid(),
  NULL,
  'access_withdrawn',
  'user_subsidiary_access',
  u."user_id"::text,
  jsonb_build_object(
    'subsidiaryId', u."subsidiary_id",
    'kind', u."kind",
    'reason', 'organisation_wide_role_holds_no_company_row',
    'role', p."role"::text
  ),
  timezone('UTC', now()),
  u."organisation_id",
  NULL
FROM "user_subsidiary_access" u
JOIN "profiles" p ON p."id" = u."user_id"
WHERE p."role" IN ('masterkey'::"UserRole", 'auditor'::"UserRole");

DELETE FROM "user_subsidiary_access" u
USING "profiles" p
WHERE p."id" = u."user_id"
  AND p."role" IN ('masterkey'::"UserRole", 'auditor'::"UserRole");

-- Every remaining row takes the role its account held: one role per account
-- until now, so the back-fill states exactly what each row meant.
UPDATE "user_subsidiary_access" u
   SET "role" = p."role"
  FROM "profiles" p
 WHERE p."id" = u."user_id";

ALTER TABLE "user_subsidiary_access" ALTER COLUMN "role" SET NOT NULL;
ALTER TABLE "user_subsidiary_access"
  ADD CONSTRAINT "user_subsidiary_access_role_check"
  CHECK ("role" IN ('super_admin'::"UserRole", 'standard_user'::"UserRole"));

ALTER TABLE "user_subsidiary_access" DROP CONSTRAINT "user_subsidiary_access_pkey";
ALTER TABLE "user_subsidiary_access"
  ADD CONSTRAINT "user_subsidiary_access_pkey" PRIMARY KEY ("user_id", "subsidiary_id", "kind");

-- ---------------------------------------------------------------------------
-- 2. Who holds an access row
-- ---------------------------------------------------------------------------

-- TA030: an access row belongs to an account with company roles. The profile
-- is read FOR SHARE, so a concurrent change of the account to an
-- organisation-wide role either commits first and is seen here, or waits for
-- this row and then meets it (`profiles_org_role_holds_no_company`). A
-- super_admin row presupposes its organisation's masterkey, who appoints it
-- (INC-2.6 §6), as the profile's check did before the role moved here.
CREATE FUNCTION "public"."user_subsidiary_access_role_holder"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  holder_role text;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW."user_id" IS NOT DISTINCT FROM OLD."user_id"
     AND NEW."organisation_id" IS NOT DISTINCT FROM OLD."organisation_id"
     AND NEW."role" IS NOT DISTINCT FROM OLD."role" THEN
    RETURN NEW;
  END IF;
  SELECT p."role"::text INTO holder_role
    FROM "public"."profiles" p
   WHERE p."id" = NEW."user_id"
     FOR SHARE;
  IF holder_role IN ('masterkey', 'auditor') THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA030',
      MESSAGE = format('access_role_mismatch: %s is a %s of the whole organisation and holds no company row (subsidiary %s)',
        NEW."user_id", holder_role, NEW."subsidiary_id");
  END IF;
  IF NEW."role" = 'super_admin'::"public"."UserRole" AND NOT EXISTS (
       SELECT 1 FROM "public"."profiles" m
        WHERE m."organisation_id" = NEW."organisation_id"
          AND m."role" = 'masterkey'::"public"."UserRole"
     ) THEN
    RAISE EXCEPTION 'A super_admin needs a masterkey in its organisation'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."user_subsidiary_access_role_holder"() FROM PUBLIC;

CREATE TRIGGER "user_subsidiary_access_role_holder"
  BEFORE INSERT OR UPDATE ON "user_subsidiary_access"
  FOR EACH ROW EXECUTE FUNCTION "public"."user_subsidiary_access_role_holder"();
ALTER TABLE "user_subsidiary_access" ENABLE ALWAYS TRIGGER "user_subsidiary_access_role_holder";

-- The profile's role is now organisation-wide or derived from the company rows
-- (design D1): the masterkey a super_admin needs is checked on the row that
-- makes one. An account that still holds access rows is not made a masterkey
-- or an auditor: its rows are withdrawn first, in the same transaction
-- (AccessAdminService).
DROP TRIGGER "profiles_super_admin_needs_masterkey" ON "profiles";
DROP FUNCTION "profiles_super_admin_needs_masterkey"();

CREATE FUNCTION "public"."profiles_org_role_holds_no_company"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  IF NEW."role" IN ('masterkey'::"public"."UserRole", 'auditor'::"public"."UserRole")
     AND EXISTS (SELECT 1 FROM "public"."user_subsidiary_access" u WHERE u."user_id" = NEW."id") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA030',
      MESSAGE = format('access_role_mismatch: %s holds company rows and is not made a %s before they are withdrawn',
        NEW."id", NEW."role");
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."profiles_org_role_holds_no_company"() FROM PUBLIC;

CREATE TRIGGER "profiles_org_role_holds_no_company"
  BEFORE INSERT OR UPDATE OF "role" ON "profiles"
  FOR EACH ROW EXECUTE FUNCTION "public"."profiles_org_role_holds_no_company"();
ALTER TABLE "profiles" ENABLE ALWAYS TRIGGER "profiles_org_role_holds_no_company";

-- ---------------------------------------------------------------------------
-- 3. The grant branch reads the row's role (design D2)
-- ---------------------------------------------------------------------------
-- Each USING clause is the stored definition with one change: the branch that
-- joins the reader's access row tests that row's role, and only a company row
-- (`kind = 'assigned'`) gives a super_admin's full read; a central reporter's
-- row, whatever role its grant names, reads its categories and the reader's
-- own records only. The organisation-wide branch is untouched. In `fuel_rows`
-- the holder branch ("the holder is a standard user") reads whether the holder
-- holds a standard user's row, in any company, as the account's role said.

ALTER POLICY "activity_record_evidence_select_scoped" ON "activity_record_evidence" USING (
(EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = activity_record_evidence.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN profiles p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (EXISTS ( SELECT 1
                   FROM activity_records ar
                  WHERE ((ar.id = activity_record_evidence.activity_record_id) AND ((ar.category = ANY (usa.categories)) OR (ar.created_by = ( SELECT auth.uid() AS uid)))))))))) OR (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))))
);

ALTER POLICY "activity_records_select_scoped" ON "activity_records" USING (
(EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = activity_records.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN profiles p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (activity_records.category = ANY (usa.categories)) OR (activity_records.created_by = ( SELECT auth.uid() AS uid)))))) OR (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))))
);

ALTER POLICY "evidence_select_scoped" ON "evidence" USING (
(EXISTS ( SELECT 1
   FROM subsidiaries s
  WHERE ((s.id = evidence.subsidiary_id) AND ((EXISTS ( SELECT 1
           FROM (user_subsidiary_access usa
             JOIN profiles p ON ((p.id = usa.user_id)))
          WHERE ((usa.subsidiary_id = s.id) AND (usa.user_id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = s.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (evidence.uploaded_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
                   FROM (activity_record_evidence l
                     JOIN activity_records ar ON ((ar.id = l.activity_record_id)))
                  WHERE ((l.evidence_id = evidence.id) AND ((ar.category = ANY (usa.categories)) OR (ar.created_by = ( SELECT auth.uid() AS uid)))))))))) OR (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])) AND (p.organisation_id = s.organisation_id))))))))
);

ALTER POLICY "fuel_accounts_select_scoped" ON "fuel_accounts" USING (
((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_accounts.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN profiles p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_accounts.subsidiary_id) AND ((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) AND (p.organisation_id = fuel_accounts.organisation_id) AND (s.organisation_id = fuel_accounts.organisation_id)))))
);

ALTER POLICY "fuel_batches_select_scoped" ON "fuel_batches" USING (
((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_batches.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN profiles p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_batches.subsidiary_id) AND (p.organisation_id = fuel_batches.organisation_id) AND (s.organisation_id = fuel_batches.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (fuel_batches.category = ANY (usa.categories)) OR (fuel_batches.created_by = ( SELECT auth.uid() AS uid)))))))
);

ALTER POLICY "fuel_rows_select_scoped" ON "fuel_rows" USING (
((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_rows.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR ((fuel_batch_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM fuel_batches b
  WHERE ((b.id = fuel_rows.fuel_batch_id) AND (b.organisation_id = fuel_rows.organisation_id))))) OR ((fuel_batch_id IS NULL) AND ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = fuel_rows.organisation_id) AND (fuel_rows.holder_id = p.id) AND ((fuel_rows.subsidiary_id IS NULL) OR (EXISTS ( SELECT 1
           FROM user_subsidiary_access hu
          WHERE ((hu.user_id = p.id) AND (hu.role = 'standard_user'::"UserRole")))))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN profiles p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = fuel_rows.subsidiary_id) AND (p.organisation_id = fuel_rows.organisation_id) AND (s.organisation_id = fuel_rows.organisation_id) AND (((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) OR (
        CASE
            WHEN (fuel_rows.usage = 'stationary'::text) THEN 'Fuel'::text
            ELSE 'Mobile Combustion'::text
        END = ANY (usa.categories)))))))))
);

ALTER POLICY "network_gas_compositions_select_scoped" ON "network_gas_compositions" USING (
((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.organisation_id = network_gas_compositions.organisation_id) AND (p.role = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"]))))) OR (EXISTS ( SELECT 1
   FROM ((user_subsidiary_access usa
     JOIN profiles p ON ((p.id = usa.user_id)))
     JOIN subsidiaries s ON ((s.id = usa.subsidiary_id)))
  WHERE ((usa.user_id = ( SELECT auth.uid() AS uid)) AND (usa.subsidiary_id = network_gas_compositions.subsidiary_id) AND ((usa.kind = 'assigned'::text) AND (usa.role = 'super_admin'::"UserRole")) AND (p.organisation_id = network_gas_compositions.organisation_id) AND (s.organisation_id = network_gas_compositions.organisation_id)))))
);

-- ---------------------------------------------------------------------------
-- 4. A record's entry party (design D7)
-- ---------------------------------------------------------------------------

ALTER TABLE "activity_records" ADD COLUMN "entry_party" TEXT;
ALTER TABLE "activity_records"
  ADD CONSTRAINT "activity_records_entry_party_check"
  CHECK ("entry_party" IN ('company_user', 'central_reporter'));

-- The back-fill states what TA026 read on the fly until now: a record naming a
-- reporting company other than its own is a central reporter's; one of an
-- author who is a standard user is a company user's; any other names no
-- party. The old TA025 and TA026 return at once on an update that moves no
-- company, period or reporting entity, and a fuel batch's record is written
-- inside a declared step of its batch (TA029), one batch at a time.
DO $backfill$
DECLARE
  batch uuid;
BEGIN
  UPDATE "activity_records" r
     SET "entry_party" = CASE
           WHEN r."reported_by_subsidiary_id" IS NOT NULL
                AND r."reported_by_subsidiary_id" <> r."subsidiary_id" THEN 'central_reporter'
           WHEN (SELECT p."role"::text FROM "profiles" p WHERE p."id" = r."created_by") = 'standard_user' THEN 'company_user'
         END
   WHERE r."fuel_batch_id" IS NULL
     AND ((r."reported_by_subsidiary_id" IS NOT NULL AND r."reported_by_subsidiary_id" <> r."subsidiary_id")
          OR (SELECT p."role"::text FROM "profiles" p WHERE p."id" = r."created_by") = 'standard_user');

  FOR batch IN
    SELECT DISTINCT r."fuel_batch_id" FROM "activity_records" r WHERE r."fuel_batch_id" IS NOT NULL
  LOOP
    PERFORM pg_catalog.set_config('tonyai.fuel_batch_step',
      batch::text || ':' || pg_catalog.pg_current_xact_id()::text, true);
    UPDATE "activity_records" r
       SET "entry_party" = CASE
             WHEN r."reported_by_subsidiary_id" IS NOT NULL
                  AND r."reported_by_subsidiary_id" <> r."subsidiary_id" THEN 'central_reporter'
             WHEN (SELECT p."role"::text FROM "profiles" p WHERE p."id" = r."created_by") = 'standard_user' THEN 'company_user'
           END
     WHERE r."fuel_batch_id" = batch
       AND ((r."reported_by_subsidiary_id" IS NOT NULL AND r."reported_by_subsidiary_id" <> r."subsidiary_id")
            OR (SELECT p."role"::text FROM "profiles" p WHERE p."id" = r."created_by") = 'standard_user');
  END LOOP;
  PERFORM pg_catalog.set_config('tonyai.fuel_batch_step', '', true);
END
$backfill$;

-- TA025: the entry party is worked out from the author's access in the
-- record's company when the record is stored, and never changes afterwards.
-- The author's company row and central reporter row there are read FOR SHARE,
-- so a concurrent withdrawal either commits first and is seen here, or waits
-- for this record.
--   * a central reporter row and no company row: `central_reporter`;
--   * a standard user's company row: `company_user`;
--   * a super_admin's company row, or no row (a masterkey): no party;
--   * a company row beside a central reporter row: the writer states which
--     access it writes under; `central_reporter` is accepted, anything else is
--     read from the company row.
-- A supplied party that the access does not give is refused, so a grant
-- withdrawn before the record is stored refuses the API's write. New records
-- name no reporting company (the column stays NULL, the record's own
-- company); a record stored before this release keeps the one it names, and
-- neither its company nor that column ever changes.
CREATE OR REPLACE FUNCTION "public"."activity_records_reporting_entity"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  company_role text;
  has_grant boolean;
  computed text;
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."entry_party" IS DISTINCT FROM OLD."entry_party" THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA025',
        MESSAGE = format('entry_party_fixed: record %s keeps the entry party it was stored with (%s)',
          OLD."id", COALESCE(OLD."entry_party", 'none'));
    END IF;
    IF NEW."subsidiary_id" IS NOT DISTINCT FROM OLD."subsidiary_id"
       AND NEW."reported_by_subsidiary_id" IS NOT DISTINCT FROM OLD."reported_by_subsidiary_id" THEN
      RETURN NEW;
    END IF;
    IF NEW."subsidiary_id" IS DISTINCT FROM OLD."subsidiary_id"
       OR (NEW."reported_by_subsidiary_id" IS DISTINCT FROM OLD."reported_by_subsidiary_id"
           AND NEW."reported_by_subsidiary_id" IS DISTINCT FROM COALESCE(OLD."reported_by_subsidiary_id", OLD."subsidiary_id")) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'TA025',
        MESSAGE = format('reporting_entity_fixed: record %s keeps its company and the reporting entity it was stored with (%s)',
          OLD."id", COALESCE(OLD."reported_by_subsidiary_id", OLD."subsidiary_id"));
    END IF;
    -- The same effective entity, spelt the stored way.
    NEW."reported_by_subsidiary_id" := OLD."reported_by_subsidiary_id";
    RETURN NEW;
  END IF;

  SELECT u."role"::text INTO company_role
    FROM "public"."user_subsidiary_access" u
   WHERE u."user_id" = NEW."created_by"
     AND u."subsidiary_id" = NEW."subsidiary_id"
     AND u."kind" = 'assigned'
     FOR SHARE;
  SELECT true INTO has_grant
    FROM "public"."user_subsidiary_access" u
   WHERE u."user_id" = NEW."created_by"
     AND u."subsidiary_id" = NEW."subsidiary_id"
     AND u."kind" = 'central_reporter'
     FOR SHARE;
  has_grant := COALESCE(has_grant, false);

  IF company_role IS NULL AND has_grant THEN
    computed := 'central_reporter';
  ELSIF company_role IS NOT NULL AND has_grant AND NEW."entry_party" = 'central_reporter' THEN
    computed := 'central_reporter';
  ELSIF company_role = 'standard_user' THEN
    computed := 'company_user';
  ELSE
    computed := NULL;
  END IF;

  IF NEW."entry_party" IS NOT NULL AND NEW."entry_party" IS DISTINCT FROM computed THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA025',
      MESSAGE = format('entry_party_mismatch: a record for subsidiary %s by %s is entered as %s, not the supplied %s',
        NEW."subsidiary_id", NEW."created_by", COALESCE(computed, 'no party'), NEW."entry_party");
  END IF;
  NEW."entry_party" := computed;

  IF NEW."reported_by_subsidiary_id" IS NOT NULL
     AND NEW."reported_by_subsidiary_id" IS DISTINCT FROM NEW."subsidiary_id" THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA025',
      MESSAGE = format('reporting_entity_mismatch: a record for subsidiary %s names no other reporting company, not the supplied %s',
        NEW."subsidiary_id", NEW."reported_by_subsidiary_id");
  END IF;
  NEW."reported_by_subsidiary_id" := NULL;
  RETURN NEW;
END
$fn$;

-- TA026: one party per owning company, category and overlapping period,
-- compared on the parties stored on the records (TA025), so the answer never
-- changes when an author's access changes later. A record with no party (a
-- super_admin's, a masterkey's) is not bound by the rule.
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
   LIMIT 1;
  IF other_id IS NOT NULL THEN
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

-- TA024 is retired: an access row no longer refuses a category a central
-- reporter holds; the API closes it for the company's standard users at read
-- time (design D7), and the period rule above keeps the figures single.
DROP TRIGGER "user_subsidiary_access_single_entry" ON "user_subsidiary_access";
DROP FUNCTION "public"."user_subsidiary_access_single_entry"();

-- ---------------------------------------------------------------------------
-- 5. The runtime role's column grants
-- ---------------------------------------------------------------------------

-- A company role is changed in place (one UPDATE, one audit row). A row's kind
-- is no longer converted in place: `kind` is part of the key, and the
-- carried-over account's conversion it served is retired.
GRANT UPDATE ("role") ON "user_subsidiary_access" TO "tonyai_runtime";
REVOKE UPDATE ("kind") ON "user_subsidiary_access" FROM "tonyai_runtime";
