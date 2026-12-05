-- phase3-round2-access-tree-and-upload (PR2 of Phase 3 Round 2), part 1:
-- the membership becomes the administrative key (design Decisions 1 and 3;
-- tasks 1.2–1.4).
--
-- Order:
--   1. a membership records its acceptance (`accepted_at`, `acceptance`),
--      back-filled from the facts PR1 kept: a used invitation generation, or
--      no generation at all (a seeded or provisioned account);
--   2. the role is the membership's: the API writes `organisation_memberships.role`
--      and a trigger mirrors the HOME membership's role onto `profiles.role`
--      for the readers that still use it; a direct `profiles.role` write that
--      disagrees with the home membership is refused (`home_role_write_refused`);
--      a profile created with a home still creates that membership (the
--      first member of a registration, an invitation or a provisioning);
--   3. an invitation generation records its audience, the digest of its
--      one-use link, its email language and its own delivery state; the
--      legacy rows keep their Auth link's lifetime and the `new_account`
--      audience;
--   4. `invitations_issuance_bridge` is retired: the API is the one writer of
--      `invitation_issuances`, and `invitations` is frozen (kept for history,
--      refused to every writer) — a previous-revision writer still running
--      during the rollout is refused rather than writing beside the API;
--   5. the runtime role's grants.
--
-- Hand-written. It drops no index: the raw NULLS NOT DISTINCT index
-- "activity_records_reporting_entity_period_category_key" is untouched.
-- `audit_log` is not touched.

SET LOCAL lock_timeout = '5s';

-- No write of the previous revision falls between a back-fill below and the
-- trigger change that would otherwise have carried it.
LOCK TABLE "profiles", "invitations" IN SHARE ROW EXCLUSIVE MODE;
-- The two tables this migration alters are taken in the mode the ALTERs need,
-- up front: never a lock upgrade mid-migration (architect review P3).
LOCK TABLE "organisation_memberships", "invitation_issuances" IN ACCESS EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------
-- 1. A membership's acceptance
-- ---------------------------------------------------------------------------

ALTER TABLE "organisation_memberships"
  ADD COLUMN "accepted_at" TIMESTAMPTZ(6),
  ADD COLUMN "acceptance" TEXT;

-- Accepted where a generation of this membership was used (the previous
-- revision's "invitation accepted"), at the latest use.
UPDATE "organisation_memberships" m
   SET "accepted_at" = u."used_at", "acceptance" = 'migration'
  FROM (SELECT x."profile_id", x."organisation_id", max(x."used_at") AS "used_at"
          FROM "invitation_issuances" x
         WHERE x."used_at" IS NOT NULL
         GROUP BY x."profile_id", x."organisation_id") u
 WHERE u."profile_id" = m."profile_id" AND u."organisation_id" = m."organisation_id";

-- Accepted where the membership never had an invitation (the previous
-- revision's "no invitation row": a seeded or provisioned-before-LP4-01
-- account), from its creation.
UPDATE "organisation_memberships" m
   SET "accepted_at" = m."created_at", "acceptance" = 'migration'
 WHERE m."accepted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "invitation_issuances" x
                    WHERE x."profile_id" = m."profile_id" AND x."organisation_id" = m."organisation_id");

-- `direct`: created accepted (a seeded account, a creator of an organisation);
-- `invitation`: accepted through a generation; `migration`: back-filled above.
ALTER TABLE "organisation_memberships"
  ADD CONSTRAINT "organisation_memberships_acceptance_check" CHECK (
    ("accepted_at" IS NULL AND "acceptance" IS NULL)
    OR ("accepted_at" IS NOT NULL AND "acceptance" IN ('direct', 'invitation', 'migration')));

-- ---------------------------------------------------------------------------
-- 2. The membership owns the role; the profile mirrors the home membership
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION "public"."profiles_home_membership"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."organisation_id" IS DISTINCT FROM OLD."organisation_id" AND OLD."organisation_id" IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM "public"."user_subsidiary_access" u
                WHERE u."user_id" = OLD."id" AND u."organisation_id" = OLD."organisation_id") THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'update or delete on table "profiles" violates foreign key constraint "user_subsidiary_access_user_id_organisation_id_fkey" on table "user_subsidiary_access"',
        DETAIL = format('Profile %s still holds access rows in organisation %s.', OLD."id", OLD."organisation_id");
    END IF;
    IF NEW."organisation_id" IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'update on table "profiles" violates foreign key constraint "organisation_memberships_profile_id_fkey": a profile''s home organisation is fixed',
        DETAIL = format('Profile %s cannot move from organisation %s to %s.', OLD."id", OLD."organisation_id", NEW."organisation_id");
    END IF;
    UPDATE "public"."organisation_memberships"
       SET "removed_at" = COALESCE("removed_at", pg_catalog.transaction_timestamp())
     WHERE "profile_id" = OLD."id" AND "organisation_id" = OLD."organisation_id";
    RETURN NULL;
  END IF;
  IF NEW."organisation_id" IS NULL THEN
    RETURN NULL;
  END IF;
  -- A role write on the profile: the home membership owns the role. The
  -- mirror below writes the membership's role here; any other writer may
  -- only restate it.
  IF TG_OP = 'UPDATE' AND NEW."organisation_id" IS NOT DISTINCT FROM OLD."organisation_id" THEN
    IF pg_catalog.current_setting('tonyai.home_role_mirror', true) = 'on' THEN
      RETURN NULL;
    END IF;
    IF EXISTS (SELECT 1 FROM "public"."organisation_memberships" m
                WHERE m."profile_id" = NEW."id" AND m."organisation_id" = NEW."organisation_id"
                  AND m."role" IS DISTINCT FROM NEW."role") THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = format('home_role_write_refused: the role of profile %s is written on its membership of organisation %s', NEW."id", NEW."organisation_id");
    END IF;
    RETURN NULL;
  END IF;
  -- Given a home (created with one, or placed from none): a membership of that
  -- organisation held already keeps its own role and is refused unless the
  -- two agree. A new one is accepted at once unless the writer opens it as an
  -- invitation (`tonyai.membership_pending`, set by the API's invitation
  -- writer for its own transaction).
  IF EXISTS (SELECT 1 FROM "public"."organisation_memberships" m
              WHERE m."profile_id" = NEW."id" AND m."organisation_id" = NEW."organisation_id"
                AND m."role" IS DISTINCT FROM NEW."role") THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = format('home_membership_role_mismatch: profile %s holds another role in organisation %s', NEW."id", NEW."organisation_id");
  END IF;
  IF pg_catalog.current_setting('tonyai.membership_pending', true) = 'on' THEN
    INSERT INTO "public"."organisation_memberships" ("profile_id", "organisation_id", "role")
    VALUES (NEW."id", NEW."organisation_id", NEW."role")
    ON CONFLICT ("profile_id", "organisation_id") DO NOTHING;
  ELSE
    INSERT INTO "public"."organisation_memberships" ("profile_id", "organisation_id", "role", "accepted_at", "acceptance")
    VALUES (NEW."id", NEW."organisation_id", NEW."role", pg_catalog.transaction_timestamp(), 'direct')
    ON CONFLICT ("profile_id", "organisation_id") DO NOTHING;
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."profiles_home_membership"() FROM PUBLIC;

-- The mirror: a role written on a person's HOME membership is carried to
-- `profiles.role` in the same statement; any other membership's role stays
-- its own.
CREATE FUNCTION "public"."organisation_memberships_home_mirror"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NULL;
  END IF;
  IF NEW."role" IS NOT DISTINCT FROM OLD."role" THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "public"."profiles" p
                  WHERE p."id" = NEW."profile_id" AND p."organisation_id" = NEW."organisation_id"
                    AND p."role" IS DISTINCT FROM NEW."role") THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('tonyai.home_role_mirror', 'on', true);
  UPDATE "public"."profiles" SET "role" = NEW."role", "updated_at" = pg_catalog.now()
   WHERE "id" = NEW."profile_id" AND "organisation_id" = NEW."organisation_id";
  PERFORM pg_catalog.set_config('tonyai.home_role_mirror', 'off', true);
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION "public"."organisation_memberships_home_mirror"() FROM PUBLIC;

CREATE TRIGGER "organisation_memberships_home_mirror"
  AFTER UPDATE OF "role" ON "organisation_memberships"
  FOR EACH ROW EXECUTE FUNCTION "public"."organisation_memberships_home_mirror"();
ALTER TABLE "organisation_memberships" ENABLE ALWAYS TRIGGER "organisation_memberships_home_mirror";

-- ---------------------------------------------------------------------------
-- 3. Invitation generations: audience, verifier, language, delivery
-- ---------------------------------------------------------------------------

ALTER TABLE "invitation_issuances"
  ADD COLUMN "audience" TEXT NOT NULL DEFAULT 'new_account',
  ADD COLUMN "verifier_digest" TEXT,
  ADD COLUMN "language" TEXT,
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_attempt_at" TIMESTAMPTZ(6),
  ADD COLUMN "sent_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_error_step" TEXT,
  ADD COLUMN "last_error_code" TEXT;
-- Every later generation names its audience.
ALTER TABLE "invitation_issuances" ALTER COLUMN "audience" DROP DEFAULT;

ALTER TABLE "invitation_issuances"
  ADD CONSTRAINT "invitation_issuances_audience_check" CHECK ("audience" IN ('new_account', 'existing_identity')),
  -- An application link exists only for a generation dated by its issuance;
  -- a legacy (Auth-link) generation never gains one, so never gains validity.
  ADD CONSTRAINT "invitation_issuances_verifier_check" CHECK ("verifier_digest" IS NULL OR "expiry_basis" = 'issuance'),
  ADD CONSTRAINT "invitation_issuances_error_step_check" CHECK ("last_error_step" IS NULL OR "last_error_step" IN ('auth', 'email'));
CREATE UNIQUE INDEX "invitation_issuances_verifier_digest_key" ON "invitation_issuances"("verifier_digest");

-- The legacy row's language for every generation of its home membership, and
-- its delivery state for the open one (the only one the legacy row describes).
UPDATE "invitation_issuances" x
   SET "language" = i."language"
  FROM "invitations" i
  JOIN "profiles" p ON p."id" = i."profile_id"
 WHERE x."profile_id" = i."profile_id" AND x."organisation_id" = p."organisation_id";
UPDATE "invitation_issuances" x
   SET "attempts" = i."attempts",
       "last_attempt_at" = i."last_attempt_at",
       "sent_at" = i."sent_at",
       "last_error_step" = i."last_error_step",
       "last_error_code" = i."last_error_code"
  FROM "invitations" i
  JOIN "profiles" p ON p."id" = i."profile_id"
 WHERE x."profile_id" = i."profile_id" AND x."organisation_id" = p."organisation_id"
   AND x."open_key" IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. The bridge is retired; `invitations` is frozen
-- ---------------------------------------------------------------------------

DROP TRIGGER "invitations_issuance_bridge" ON "invitations";
DROP FUNCTION "public"."invitations_issuance_bridge"();

CREATE FUNCTION "public"."invitations_retired"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF pg_catalog.current_setting('session_replication_role') = 'replica' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = '55000',
    MESSAGE = 'invitations_retired: invitation generations are written by the API in invitation_issuances';
END
$fn$;
REVOKE ALL ON FUNCTION "public"."invitations_retired"() FROM PUBLIC;

CREATE TRIGGER "invitations_retired"
  BEFORE INSERT OR UPDATE ON "invitations"
  FOR EACH ROW EXECUTE FUNCTION "public"."invitations_retired"();
ALTER TABLE "invitations" ENABLE ALWAYS TRIGGER "invitations_retired";

-- ---------------------------------------------------------------------------
-- 5. Grants
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping round 2 identity function revokes';
    RETURN;
  END IF;
  REVOKE ALL ON FUNCTION "public"."organisation_memberships_home_mirror"() FROM anon, authenticated, service_role;
  REVOKE ALL ON FUNCTION "public"."invitations_retired"() FROM anon, authenticated, service_role;
END
$$;

-- runtime-role.mjs RUNTIME_TABLE_PRIVILEGES / RUNTIME_COLUMN_INSERTS /
-- RUNTIME_COLUMN_UPDATES. The API writes a membership (an invitation of an
-- existing identity, a created organisation's first member), its role, its
-- acceptance and its end; it writes invitation generations; it no longer
-- writes `profiles.role` (the mirror does, as its definer) nor `invitations`.
REVOKE UPDATE ("role") ON "profiles" FROM "tonyai_runtime";
REVOKE INSERT, UPDATE ON "invitations" FROM "tonyai_runtime";
GRANT INSERT ("profile_id", "organisation_id", "role", "accepted_at", "acceptance") ON "organisation_memberships" TO "tonyai_runtime";
GRANT UPDATE ("role", "accepted_at", "acceptance") ON "organisation_memberships" TO "tonyai_runtime";
GRANT INSERT ("id", "profile_id", "organisation_id", "recipient_email", "issued_by", "issued_at", "expiry_basis", "expires_at",
              "used_at", "supersedes_id", "origin", "open_key", "audience", "verifier_digest", "language")
  ON "invitation_issuances" TO "tonyai_runtime";
GRANT UPDATE ("used_at", "cancelled_at", "superseded_at", "open_key", "verifier_digest", "attempts", "last_attempt_at",
              "sent_at", "last_error_step", "last_error_code")
  ON "invitation_issuances" TO "tonyai_runtime";
