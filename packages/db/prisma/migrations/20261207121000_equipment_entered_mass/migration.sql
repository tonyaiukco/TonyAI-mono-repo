BEGIN;

ALTER TABLE "activity_records"
  DROP CONSTRAINT "activity_records_parameters_check";
ALTER TABLE "activity_records"
  ADD CONSTRAINT "activity_records_parameters_check" CHECK (
    "parameters" IS NULL
    OR CASE
      WHEN jsonb_typeof("parameters") <> 'object' THEN false
      WHEN "category" = 'Natural Gas' THEN (
        "parameters" - ARRAY['ncvKcalPerSm3', 'billedGcvKcalPerSm3', 'volumeCorrectionFactor', 'cvBasis'] = '{}'::jsonb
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
      )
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

COMMIT;
