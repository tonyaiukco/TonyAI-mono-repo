-- Türkiye natural gas under specification v3.1 (product package plan, change 02).
--
-- 1. The parameter check takes four optional natural gas inputs: the meter's first
--    and last index (0 or more; a last one below the first is a replaced meter) and
--    the first and last reading date (real dates from 1900 to 2099, in order). The
--    natural gas branch is wrapped in COALESCE(..., false), as the others are, so a
--    predicate that yields NULL refuses. The other branches are copied verbatim.
--    Every row the former check accepted is accepted, so the previous image keeps
--    working against this schema.
--
-- 2. TA001 gains one exception, for one operator command (`gas-recalculation`): the
--    calculation of an approved Türkiye natural gas record of reporting year 2026,
--    when nothing else of the row changes. It asks for the table owner's own login,
--    which could replace this function anyway, so no login gains a power it did not
--    have; the API's login stays refused whatever it sets. The transaction-local
--    setting guards the owner against an accidental UPDATE and is no authority.
--    A later migration removes the exception once the runs are verified
--    (D-20261231-01).

BEGIN;

-- The new CHECK locks the table while it is added: give up rather than hold every reader behind a long transaction.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "activity_records"
  DROP CONSTRAINT "activity_records_parameters_check";
ALTER TABLE "activity_records"
  ADD CONSTRAINT "activity_records_parameters_check" CHECK (
    "parameters" IS NULL
    OR CASE
      WHEN jsonb_typeof("parameters") <> 'object' THEN false
      WHEN "category" = 'Natural Gas' THEN COALESCE((
        "parameters" - ARRAY['ncvKcalPerSm3', 'billedGcvKcalPerSm3', 'volumeCorrectionFactor', 'cvBasis',
          'meterIndexFirst', 'meterIndexLast', 'readingDateFirst', 'readingDateLast'] = '{}'::jsonb
        AND NOT ("parameters"->>'ncvKcalPerSm3' IS NOT NULL AND "parameters"->>'billedGcvKcalPerSm3' IS NOT NULL)
        AND CASE COALESCE(jsonb_typeof("parameters"->'ncvKcalPerSm3'), 'null')
          WHEN 'number' THEN ("parameters"->>'ncvKcalPerSm3')::numeric BETWEEN 1e-300 AND 1e300
          WHEN 'null' THEN true
          ELSE false
        END
        AND CASE COALESCE(jsonb_typeof("parameters"->'billedGcvKcalPerSm3'), 'null')
          WHEN 'number' THEN ("parameters"->>'billedGcvKcalPerSm3')::numeric BETWEEN 1e-300 AND 1e300
          WHEN 'null' THEN true
          ELSE false
        END
        AND CASE COALESCE(jsonb_typeof("parameters"->'volumeCorrectionFactor'), 'null')
          WHEN 'number' THEN ("parameters"->>'volumeCorrectionFactor')::numeric BETWEEN 1e-300 AND 1e300
          WHEN 'null' THEN true
          ELSE false
        END
        AND CASE COALESCE(jsonb_typeof("parameters"->'cvBasis'), 'null')
          WHEN 'string' THEN "parameters"->>'cvBasis' IN ('net', 'gross')
          WHEN 'null' THEN true
          ELSE false
        END
        AND CASE COALESCE(jsonb_typeof("parameters"->'meterIndexFirst'), 'null')
          WHEN 'number' THEN ("parameters"->>'meterIndexFirst')::numeric BETWEEN 0 AND 1e300
          WHEN 'null' THEN true
          ELSE false
        END
        AND CASE COALESCE(jsonb_typeof("parameters"->'meterIndexLast'), 'null')
          WHEN 'number' THEN ("parameters"->>'meterIndexLast')::numeric BETWEEN 0 AND 1e300
          WHEN 'null' THEN true
          ELSE false
        END
        AND CASE COALESCE(jsonb_typeof("parameters"->'readingDateFirst'), 'null')
          WHEN 'string' THEN CASE
            WHEN "parameters"->>'readingDateFirst' ~ '^(19|20)[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
              THEN substr("parameters"->>'readingDateFirst', 9, 2)::int <= EXTRACT(DAY FROM
                make_date(substr("parameters"->>'readingDateFirst', 1, 4)::int, substr("parameters"->>'readingDateFirst', 6, 2)::int, 1) + interval '1 month' - interval '1 day')
            ELSE false
          END
          WHEN 'null' THEN true
          ELSE false
        END
        AND CASE COALESCE(jsonb_typeof("parameters"->'readingDateLast'), 'null')
          WHEN 'string' THEN CASE
            WHEN "parameters"->>'readingDateLast' ~ '^(19|20)[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
              THEN substr("parameters"->>'readingDateLast', 9, 2)::int <= EXTRACT(DAY FROM
                make_date(substr("parameters"->>'readingDateLast', 1, 4)::int, substr("parameters"->>'readingDateLast', 6, 2)::int, 1) + interval '1 month' - interval '1 day')
            ELSE false
          END
          WHEN 'null' THEN true
          ELSE false
        END
        AND ("parameters"->>'readingDateFirst' IS NULL OR "parameters"->>'readingDateLast' IS NULL
          OR ("parameters"->>'readingDateFirst') COLLATE "C" <= ("parameters"->>'readingDateLast') COLLATE "C")
      ), false)
      WHEN "category" = 'Refrigerants' THEN COALESCE((
        "parameters" - ARRAY['equipment'] = '{}'::jsonb
        AND CASE jsonb_typeof("parameters"->'equipment')
          WHEN 'array' THEN (
            jsonb_array_length("parameters"->'equipment') >= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (exists(@.keyvalue() ? (@.key == "capacityEntered")))'))
              = jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (@.capacityEntered.type() == "object")
                ? (!exists(@.capacityEntered.keyvalue() ? (@.key != "unit" && @.key != "value")))
                ? (@.capacityEntered.value.type() == "number" && @.capacityEntered.unit.type() == "string")
                ? ((@.capacityEntered.unit == "kg" && @.capacityEntered.value == @.capacityKg)
                  || (@.capacityEntered.unit == "g" && @.capacityEntered.value == @.capacityKg * 1000))'))
            AND jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (exists(@.keyvalue() ? (@.key == "refillEntered")))'))
              = jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (@.refillEntered.type() == "object")
                ? (!exists(@.refillEntered.keyvalue() ? (@.key != "unit" && @.key != "value")))
                ? (@.refillEntered.value.type() == "number" && @.refillEntered.unit.type() == "string")
                ? ((@.refillEntered.unit == "kg" && @.refillEntered.value == @.refillKg)
                  || (@.refillEntered.unit == "g" && @.refillEntered.value == @.refillKg * 1000))'))
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.type() == "object") ? (@.equipmentType.type() == "string" && @.leakRateChoice.type() == "string") ? (@.equipmentType == "fire_suppression_system" || @.equipmentType == "fire_extinguisher" || @.equipmentType == "transformer_breaker" || @.equipmentType == "split_air_conditioner" || @.equipmentType == "water_dispenser" || @.equipmentType == "refrigerator" || @.equipmentType == "chiller" || @.equipmentType == "mobile_air_conditioner" || @.equipmentType == "portable_air_conditioner") ? (@.capacityKg.type() == "number" && @.capacityKg >= 0 && @.capacityKg <= 1e12) ? (@.refillKg.type() == "number" && @.refillKg >= 0 && @.refillKg <= 1e12) ? (@.capacityKg > 0 || @.refillKg > 0) ? (@.leakRateChoice == "default" || (@.leakRateChoice == "alternative" && (@.equipmentType == "split_air_conditioner" || @.equipmentType == "chiller"))) ? (!exists(@.keyvalue() ? (@.key != "equipmentType" && @.key != "capacityKg" && @.key != "refillKg" && @.key != "leakRateChoice" && @.key != "capacityEntered" && @.key != "refillEntered")))')) = jsonb_array_length("parameters"->'equipment')
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "fire_suppression_system")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "fire_extinguisher")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "transformer_breaker")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "split_air_conditioner")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "water_dispenser")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "refrigerator")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "chiller")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "mobile_air_conditioner")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "portable_air_conditioner")')) <= 1
          )
          ELSE false
        END
      ), false)
      WHEN "category" = 'Fire Suppression' THEN COALESCE((
        "parameters" - ARRAY['equipment'] = '{}'::jsonb
        AND CASE jsonb_typeof("parameters"->'equipment')
          WHEN 'array' THEN (
            jsonb_array_length("parameters"->'equipment') >= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (exists(@.keyvalue() ? (@.key == "capacityEntered")))'))
              = jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (@.capacityEntered.type() == "object")
                ? (!exists(@.capacityEntered.keyvalue() ? (@.key != "unit" && @.key != "value")))
                ? (@.capacityEntered.value.type() == "number" && @.capacityEntered.unit.type() == "string")
                ? ((@.capacityEntered.unit == "kg" && @.capacityEntered.value == @.capacityKg)
                  || (@.capacityEntered.unit == "g" && @.capacityEntered.value == @.capacityKg * 1000))'))
            AND jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (exists(@.keyvalue() ? (@.key == "refillEntered")))'))
              = jsonb_array_length(jsonb_path_query_array("parameters",
              'strict $.equipment[*] ? (@.refillEntered.type() == "object")
                ? (!exists(@.refillEntered.keyvalue() ? (@.key != "unit" && @.key != "value")))
                ? (@.refillEntered.value.type() == "number" && @.refillEntered.unit.type() == "string")
                ? ((@.refillEntered.unit == "kg" && @.refillEntered.value == @.refillKg)
                  || (@.refillEntered.unit == "g" && @.refillEntered.value == @.refillKg * 1000))'))
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.type() == "object") ? (@.equipmentType.type() == "string" && @.leakRateChoice.type() == "string") ? (@.equipmentType == "fire_suppression_system" || @.equipmentType == "fire_extinguisher" || @.equipmentType == "transformer_breaker") ? (@.capacityKg.type() == "number" && @.capacityKg >= 0 && @.capacityKg <= 1e12) ? (@.refillKg.type() == "number" && @.refillKg >= 0 && @.refillKg <= 1e12) ? (@.capacityKg > 0 || @.refillKg > 0) ? (@.leakRateChoice == "default") ? (!exists(@.keyvalue() ? (@.key != "equipmentType" && @.key != "capacityKg" && @.key != "refillKg" && @.key != "leakRateChoice" && @.key != "capacityEntered" && @.key != "refillEntered")))')) = jsonb_array_length("parameters"->'equipment')
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "fire_suppression_system")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "fire_extinguisher")')) <= 1
            AND jsonb_array_length(jsonb_path_query_array("parameters", 'strict $.equipment[*] ? (@.equipmentType == "transformer_breaker")')) <= 1
          )
          ELSE false
        END
      ), false)
      WHEN "category" = 'Electricity' THEN COALESCE((
        "parameters" - ARRAY['generationTopology', 'selfGenerationSource', 'selfGeneratedKwh', 'exportedToGridKwh', 'facilityConsumptionKwh'] = '{}'::jsonb
        AND CASE
          WHEN COALESCE(jsonb_typeof("parameters"->'generationTopology'), 'null') = 'null'
            AND COALESCE(jsonb_typeof("parameters"->'selfGenerationSource'), 'null') = 'null'
            AND COALESCE(jsonb_typeof("parameters"->'selfGeneratedKwh'), 'null') = 'null'
            AND COALESCE(jsonb_typeof("parameters"->'exportedToGridKwh'), 'null') = 'null'
            AND COALESCE(jsonb_typeof("parameters"->'facilityConsumptionKwh'), 'null') = 'null'
            THEN true
          WHEN COALESCE(jsonb_typeof("parameters"->'generationTopology'), 'null') <> 'string'
            OR COALESCE(jsonb_typeof("parameters"->'selfGenerationSource'), 'null') <> 'string'
            OR COALESCE(jsonb_typeof("parameters"->'selfGeneratedKwh'), 'null') <> 'number'
            THEN false
          ELSE (
            "parameters"->>'generationTopology' = 'A'
            AND "parameters"->>'selfGenerationSource' IN ('solar', 'wind', 'natural_gas_chp', 'diesel_generator')
            AND ("parameters"->>'selfGeneratedKwh')::numeric BETWEEN 0 AND 1e300
            AND CASE COALESCE(jsonb_typeof("parameters"->'exportedToGridKwh'), 'null')
              WHEN 'number' THEN ("parameters"->>'exportedToGridKwh')::numeric BETWEEN 0 AND ("parameters"->>'selfGeneratedKwh')::numeric
              WHEN 'null' THEN true
              ELSE false
            END
            AND CASE COALESCE(jsonb_typeof("parameters"->'facilityConsumptionKwh'), 'null')
              WHEN 'number' THEN ("parameters"->>'facilityConsumptionKwh')::numeric BETWEEN 1e-300 AND 1e300
              WHEN 'null' THEN true
              ELSE false
            END
          )
        END
      ), false)
      ELSE false
    END
  );

CREATE OR REPLACE FUNCTION "public"."activity_records_snapshot_immutable"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  others "public"."activity_records"%ROWTYPE;
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id" THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA001',
      MESSAGE = format('activity record %s cannot change its id', OLD."id");
  END IF;
  -- The one-time recalculation of approved 2026 natural gas records (temporary:
  -- a later migration removes this block). See the header of the migration.
  IF OLD."status" = 'approved' AND NEW."calculation" IS DISTINCT FROM OLD."calculation"
     AND pg_catalog.current_setting('tonyai.gas_recalculation', true) = pg_catalog.pg_current_xact_id()::text THEN
    -- Every other column byte for byte: a text form would follow the session's
    -- `extra_float_digits` and let a changed number through.
    others := NEW;
    others."calculation" := OLD."calculation";
    IF session_user = (SELECT pg_catalog.pg_get_userbyid(c."relowner") FROM "pg_catalog"."pg_class" c WHERE c."oid" = TG_RELID)
       AND current_user = session_user
       AND OLD."category" = 'Natural Gas'
       AND OLD."reporting_year" = 2026
       AND jsonb_typeof(OLD."calculation") = 'object'
       AND jsonb_typeof(NEW."calculation") = 'object'
       AND OLD."calculation"->>'geographyCode' = 'TR'
       AND NEW."calculation"->>'geographyCode' = 'TR'
       AND others *= OLD THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD."status" NOT IN ('draft', 'rejected') AND (
       NEW."calculation" IS DISTINCT FROM OLD."calculation"
    OR NEW."activity_type" IS DISTINCT FROM OLD."activity_type"
    OR NEW."category" IS DISTINCT FROM OLD."category"
    OR NEW."activity_value" IS DISTINCT FROM OLD."activity_value"
    OR NEW."activity_unit" IS DISTINCT FROM OLD."activity_unit"
    OR NEW."parameters" IS DISTINCT FROM OLD."parameters"
    OR NEW."scope" IS DISTINCT FROM OLD."scope"
    OR NEW."reporting_year" IS DISTINCT FROM OLD."reporting_year"
    OR NEW."reporting_period" IS DISTINCT FROM OLD."reporting_period"
    OR NEW."period_value" IS DISTINCT FROM OLD."period_value"
    OR NEW."subsidiary_id" IS DISTINCT FROM OLD."subsidiary_id"
    OR NEW."location_id" IS DISTINCT FROM OLD."location_id"
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA001',
      MESSAGE = format('activity record %s is %s: its calculation and the inputs it was computed from cannot change', OLD."id", OLD."status");
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status"
     AND NOT ((OLD."status"::text || '>' || NEW."status"::text) = ANY (ARRAY[
       'draft>submitted', 'rejected>submitted',
       'submitted>draft',
       'submitted>under_review',
       'submitted>approved', 'under_review>approved',
       'submitted>rejected', 'under_review>rejected',
       'approved>voided', 'approved>locked', 'locked>approved'
     ])) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'TA001',
      MESSAGE = format('activity record %s cannot move from %s to %s: not a step of the review lifecycle', OLD."id", OLD."status", NEW."status");
  END IF;
  RETURN NEW;
END
$fn$;

COMMIT;
