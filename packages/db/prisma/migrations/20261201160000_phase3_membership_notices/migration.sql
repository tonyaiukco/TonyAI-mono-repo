-- phase3-memberships-and-bulk-upload (design D5, task 4.3): the email that
-- tells a person a company role was added to their existing account ("you
-- were added to <company> as <role>"). The role is committed first; this row,
-- written in the same transaction, says the email is owed, and records whether
-- it went out (`sent`) or why not (`failed`, a short machine code — never a
-- provider's message, which can echo the address). A failed delivery never
-- undoes the role. Expand-only: one new table, nothing else changes.
--
-- Hand-written: `prisma migrate dev` re-proposes dropping the raw NULLS NOT
-- DISTINCT index "activity_records_reporting_entity_period_category_key" on
-- every generation (CLAUDE.md). This migration drops no index.

CREATE TABLE "membership_notices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "profile_id" UUID NOT NULL,
    "subsidiary_ids" UUID[] NOT NULL,
    "role" "UserRole" NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "last_error_code" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),
    CONSTRAINT "membership_notices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "membership_notices_status_check" CHECK ("status" IN ('pending', 'sent', 'failed')),
    CONSTRAINT "membership_notices_companies_check" CHECK (cardinality("subsidiary_ids") > 0)
);

CREATE INDEX "membership_notices_profile_id_idx" ON "membership_notices"("profile_id");

-- The person and the notice stay in one organisation, as an access row does.
ALTER TABLE "membership_notices"
  ADD CONSTRAINT "membership_notices_profile_id_organisation_id_fkey"
  FOREIGN KEY ("profile_id", "organisation_id") REFERENCES "profiles"("id", "organisation_id")
  ON DELETE CASCADE ON UPDATE NO ACTION;

-- No client reads a notice directly: RLS on, and no policy.
ALTER TABLE "membership_notices" ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT ON "membership_notices" TO "tonyai_runtime";
GRANT UPDATE ("status", "last_error_code", "sent_at") ON "membership_notices" TO "tonyai_runtime";
