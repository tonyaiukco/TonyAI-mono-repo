-- Run in a fresh disposable database after deploying the preceding migrations.
\set ON_ERROR_STOP on
SELECT gen_random_uuid() AS org, gen_random_uuid() AS actor, gen_random_uuid() AS company,
       gen_random_uuid() AS absent, gen_random_uuid() AS ambiguous, gen_random_uuid() AS proven \gset
INSERT INTO organisations(id, legal_name, country, geography_code, updated_at)
VALUES (:'org', 'Upgrade fixture', 'GB', 'UK', now());
INSERT INTO subsidiaries(id, organisation_id, legal_name, geography_code, updated_at)
VALUES (:'company', :'org', 'Fixture company', 'UK', now());
INSERT INTO locations(id, subsidiary_id, name, geography_code, updated_at)
VALUES (:'absent', :'company', 'Absent', 'UK', now()), (:'ambiguous', :'company', 'Ambiguous', 'UK', now()),
       (:'proven', :'company', 'Proven', 'UK', now());
INSERT INTO audit_log(id, user_id, organisation_id, action, entity, entity_id)
VALUES (gen_random_uuid(), :'actor', :'org', 'create', 'subsidiary', :'company'),
       (gen_random_uuid(), :'actor', :'org', 'create', 'location', :'proven'),
       (gen_random_uuid(), :'actor', :'org', 'create', 'location', :'ambiguous'),
       (gen_random_uuid(), gen_random_uuid(), :'org', 'create', 'location', :'ambiguous');
INSERT INTO activity_records(id, subsidiary_id, reporting_year, reporting_period, period_value, category, scope,
  activity_value, activity_unit, calculation, created_by, updated_at)
VALUES (gen_random_uuid(), :'company', 2025, 'monthly', 'January', 'Electricity', 2,
  10, 'kWh', '{"fixture":"retained snapshot"}', :'actor', now());
CREATE TEMP TABLE old_audit AS TABLE audit_log;
CREATE TEMP TABLE old_records AS TABLE activity_records;
\ir ../../../../packages/db/prisma/migrations/20261210100000_round7_foundation/migration.sql
SELECT (SELECT creator_id = :'actor' FROM subsidiaries WHERE id = :'company')
   AND (SELECT creator_id = :'actor' FROM locations WHERE id = :'proven')
   AND (SELECT count(*) = 2 FROM locations WHERE id IN (:'absent', :'ambiguous') AND creator_id IS NULL)
   AND (SELECT archived_at IS NULL FROM organisations WHERE id = :'org')
   AND NOT EXISTS (SELECT FROM platform_staff)
   AND NOT EXISTS (SELECT FROM hidden_companies)
   AND NOT EXISTS (SELECT FROM hidden_organisations)
   AND NOT EXISTS (SELECT * FROM old_audit EXCEPT ALL SELECT * FROM audit_log)
   AND NOT EXISTS (SELECT * FROM audit_log EXCEPT ALL SELECT * FROM old_audit)
   AND NOT EXISTS (SELECT * FROM old_records EXCEPT ALL SELECT * FROM activity_records)
   AND NOT EXISTS (SELECT * FROM activity_records EXCEPT ALL SELECT * FROM old_records)
   AND to_regclass('activity_records_reporting_entity_period_category_key') IS NOT NULL AS verified \gset
\if :verified
\echo 'Creator attribution, retained records, defaults and raw index verified.'
\else
DO $$ BEGIN RAISE EXCEPTION 'Round 7 upgrade assertion failed'; END $$;
\endif
-- The preceding application's inserts can still omit the additive columns.
INSERT INTO organisations(id, legal_name, country, geography_code, updated_at)
VALUES (gen_random_uuid(), 'Legacy writer', 'GB', 'UK', now());
