-- calc-engine-v2-1-conformance, task 3.1 (TONY-CALC-ENGINE-SPEC-V2.1 §1 row 4,
-- §2.4; design decision 4): a company's own network gas density and methane
-- share for one reporting year, read when its Fugitive Gas records of that year
-- are priced. A year with no row is priced with the factor release's default
-- parameters (network_gas_density, network_gas_methane_share).
--   - One row per company and year; the composite key keeps a row in its
--     company's organisation, whoever writes it, and the row goes with its
--     company (as subsidiary_denominators do).
--   - A CHECK holds what the API's DTO refuses, so a direct writer cannot store
--     a density of zero or a share written as a percentage (92).
--   - RLS enabled, never forced, select-only: the masterkey and auditors of
--     the organisation, and a super_admin granted the company. A standard user
--     reads none (the API refuses it as forbidden). Writes go through the API
--     only: a super_admin granted the company (network_gas_composition.write).
--   - The runtime role reads, inserts, deletes (a withdrawal) and updates the
--     values and who changed them; never the company, year or creator.

-- CreateTable
CREATE TABLE "network_gas_compositions" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "subsidiary_id" UUID NOT NULL,
    "reporting_year" INTEGER NOT NULL,
    "density_kg_per_sm3" DOUBLE PRECISION NOT NULL,
    "methane_share" DOUBLE PRECISION NOT NULL,
    "created_by" UUID NOT NULL,
    "updated_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "network_gas_compositions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "network_gas_compositions_organisation_id_idx" ON "network_gas_compositions"("organisation_id");

-- CreateIndex
CREATE UNIQUE INDEX "network_gas_compositions_subsidiary_id_reporting_year_key" ON "network_gas_compositions"("subsidiary_id", "reporting_year");

-- AddForeignKey
ALTER TABLE "network_gas_compositions" ADD CONSTRAINT "network_gas_compositions_subsidiary_id_organisation_id_fkey" FOREIGN KEY ("subsidiary_id", "organisation_id") REFERENCES "subsidiaries"("id", "organisation_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- The values, one flat condition. NaN
-- fails both: NaN sorts above infinity, and above 1.
-- ---------------------------------------------------------------------------
ALTER TABLE "network_gas_compositions"
  ADD CONSTRAINT "network_gas_compositions_values_check" CHECK (
    "density_kg_per_sm3" > 0 AND "density_kg_per_sm3" < 'infinity'::double precision
    AND "methane_share" > 0 AND "methane_share" <= 1
  );

-- ---------------------------------------------------------------------------
-- Row Level Security (rls-for-table)
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS "auth";
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'auth' AND p.proname = 'uid'
  ) THEN
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;
  END IF;
END $$;

ALTER TABLE "network_gas_compositions" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "network_gas_compositions_select_scoped" ON "network_gas_compositions" FOR SELECT TO authenticated USING (
  EXISTS (
    SELECT 1 FROM "profiles" p
    WHERE p."id" = (SELECT auth.uid())
      AND p."organisation_id" = "network_gas_compositions"."organisation_id"
      AND p."role" = ANY (ARRAY['masterkey'::"UserRole", 'auditor'::"UserRole"])
  )
  OR EXISTS (
    SELECT 1 FROM "user_subsidiary_access" usa
    JOIN "profiles" p ON p."id" = usa."user_id"
    JOIN "subsidiaries" s ON s."id" = usa."subsidiary_id"
    WHERE usa."user_id" = (SELECT auth.uid())
      AND usa."subsidiary_id" = "network_gas_compositions"."subsidiary_id"
      AND p."role" = 'super_admin'::"UserRole"
      AND p."organisation_id" = "network_gas_compositions"."organisation_id"
      AND s."organisation_id" = "network_gas_compositions"."organisation_id"
  )
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE NOTICE 'Supabase client roles absent (shadow database): skipping client grants';
    RETURN;
  END IF;
  REVOKE ALL ON "network_gas_compositions" FROM anon, authenticated, service_role;
  GRANT SELECT ON "network_gas_compositions" TO anon, authenticated, service_role;
END
$$;

-- ---------------------------------------------------------------------------
-- Runtime grants (runtime-role.mjs RUNTIME_TABLE_PRIVILEGES, RUNTIME_COLUMN_UPDATES)
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT, DELETE ON "network_gas_compositions" TO "tonyai_runtime";
GRANT UPDATE ("density_kg_per_sm3", "methane_share", "updated_by", "updated_at")
  ON "network_gas_compositions" TO "tonyai_runtime";
