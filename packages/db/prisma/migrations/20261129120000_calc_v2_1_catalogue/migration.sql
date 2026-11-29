-- calc-engine-v2-1-conformance, task 1.3 (TONY-CALC-ENGINE-SPEC-V2.1, design
-- decision 9). Expand-only: two CHECKs that spell shared-types' lists out in SQL
-- are dropped and re-created exactly as their last migration left them, with
-- only the additions:
--   - factor_parameters_value_check (20261107120000_lp4_02_billed_gcv_range):
--     the default network gas composition (specification v2.1 §2.4) as two
--     release parameters, `network_gas_density` in kg/Sm3 and
--     `network_gas_methane_share` as a fraction of at most 1, each with no
--     subject. The import validator holds them as a pair and checks the TR
--     leakage factor against them;
--   - inventory_sources_mapping_check (20261124204348_uat4_fire_suppression):
--     R-600a and R-123 join the refrigerant types and FK-5-1-12 (Novec 1230)
--     the fire suppression types (specification v2.1 §2.5 D).
-- No stored row changes, every row the old definitions admit the new ones
-- admit, and no table, column or grant changes. The constraints' md5s are
-- pinned in packages/db/scripts/runtime-role.mjs (INTEGRITY_CHECKS).

ALTER TABLE "factor_parameters" DROP CONSTRAINT "factor_parameters_value_check";

ALTER TABLE "factor_parameters"
  ADD CONSTRAINT "factor_parameters_value_check" CHECK (
    "value" > 0 AND "value" < 'infinity'::double precision
    AND CASE "key"
      WHEN 'billed_gcv_max' THEN "unit" = 'kcal/Sm3' AND "subject" IS NULL
      WHEN 'billed_gcv_min' THEN "unit" = 'kcal/Sm3' AND "subject" IS NULL
      WHEN 'leak_rate' THEN "unit" = 'fraction' AND "value" <= 1 AND "subject" IS NOT NULL
      WHEN 'network_gas_density' THEN "unit" = 'kg/Sm3' AND "subject" IS NULL
      WHEN 'network_gas_methane_share' THEN "unit" = 'fraction' AND "value" <= 1 AND "subject" IS NULL
      WHEN 'reference_gcv' THEN "unit" = 'kcal/Sm3' AND "subject" IS NULL
      WHEN 'reference_ncv' THEN "unit" = 'kcal/Sm3' AND "subject" IS NULL
      ELSE false
    END
  );

ALTER TABLE "inventory_sources"
  DROP CONSTRAINT "inventory_sources_mapping_check";
ALTER TABLE "inventory_sources"
  ADD CONSTRAINT "inventory_sources_mapping_check" CHECK (
    ("mapping" = 'mapped'
      -- Said, not left to IN: a NULL category makes this branch NULL, and a
      -- CHECK admits NULL (review round 2).
      AND "category" IS NOT NULL
      AND "category" IN ('Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion', 'Refrigerants', 'Fire Suppression',
        'Fugitive Gas')
      AND "unsupported_reason" IS NULL
      AND "scope" = CASE "category" WHEN 'Electricity' THEN 2 ELSE 1 END
      AND CASE "category"
            WHEN 'Fuel' THEN "activity_type" IS NOT NULL
              AND "activity_type" IN ('diesel', 'petrol', 'gas_oil', 'fuel_oil', 'burning_oil', 'lpg', 'lng', 'coal')
            WHEN 'Mobile Combustion' THEN "activity_type" IS NOT NULL
              AND "activity_type" IN ('diesel', 'petrol', 'lpg', 'cng',
                'on_road_petrol', 'on_road_diesel', 'on_road_lpg', 'off_road_petrol', 'off_road_diesel',
                'marine_gas_oil')
            WHEN 'Refrigerants' THEN "activity_type" IS NOT NULL
              AND "activity_type" IN ('R-22', 'R-32', 'R-134a', 'R-404A', 'R-407C', 'R-407F', 'R-410A', 'R-448A', 'R-449A', 'R-1234yf', 'R-600a', 'R-123', 'HFC-227ea', 'SF6')
            WHEN 'Fire Suppression' THEN "activity_type" IS NOT NULL
              AND "activity_type" IN ('CO2', 'HFC-227ea', 'FK-5-1-12', 'SF6', 'dry_powder_or_foam')
            ELSE "activity_type" IS NULL
          END)
    OR ("mapping" = 'unsupported'
      AND "category" IS NULL
      AND "activity_type" IS NULL
      AND "scope" IN (1, 2)
      AND "unsupported_reason" IS NOT NULL
      AND ("unsupported_reason" IS NFC NORMALIZED AND char_length("unsupported_reason") BETWEEN 1 AND 500
        AND "unsupported_reason" !~ '^[[:space:]]|[[:space:]]$|[[:cntrl:]]|[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ￹-￻\U000E0000-\U000E0FFF]'))
  );
