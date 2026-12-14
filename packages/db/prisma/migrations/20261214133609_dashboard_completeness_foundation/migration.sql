-- AlterTable
ALTER TABLE "boundary_declaration_entities" ADD COLUMN     "water_selected" BOOLEAN;

-- AlterTable
ALTER TABLE "locations" ADD COLUMN     "last_operating_month" DATE;

ALTER TABLE "boundary_declaration_entities"
  ADD CONSTRAINT "boundary_declaration_entities_water_company_check"
  CHECK ("water_selected" IS NULL OR "location_id" IS NULL);

-- Retain locations_retired_check. Legacy closures have no confirmed month.
ALTER TABLE "locations"
  ADD CONSTRAINT "locations_last_operating_month_check"
  CHECK ("last_operating_month" IS NULL OR (
    "retired_at" IS NOT NULL
    AND "last_operating_month" BETWEEN DATE '2000-01-01' AND DATE '2100-12-01'
    AND EXTRACT(DAY FROM "last_operating_month") = 1
  ));

GRANT UPDATE ("water_selected") ON TABLE "public"."boundary_declaration_entities" TO "tonyai_runtime";
