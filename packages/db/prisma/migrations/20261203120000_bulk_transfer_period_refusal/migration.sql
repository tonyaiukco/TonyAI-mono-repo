-- tonyai:forward-only
-- Older writers cannot enforce assignments once this release activates handover.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE bulk_rows DROP CONSTRAINT bulk_rows_skip_reason_check;
ALTER TABLE "bulk_rows" ADD CONSTRAINT "bulk_rows_skip_reason_check"
  CHECK (
    "skip_reason" IS NULL
    OR ("skip_reason" IN ('missing_field', 'invalid_number', 'no_date', 'repeat', 'total_row', 'out_of_scope',
          'not_valid_for_category', 'outside_access', 'not_fuel', 'skipped_by_user', 'single_entry_period_conflict')
      AND ("skip_reason" <> 'out_of_scope' OR ("subsidiary_id" IS NULL AND "location_id" IS NULL)))
  ) NOT VALID;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE bulk_rows VALIDATE CONSTRAINT bulk_rows_skip_reason_check;
COMMIT;
