-- Run after the Round 7 foundation in a disposable, populated-upgrade database.
\set ON_ERROR_STOP on
\set migration_owner :USER
SELECT gen_random_uuid() AS org, gen_random_uuid() AS legacy, gen_random_uuid() AS first_customer,
       gen_random_uuid() AS staff, gen_random_uuid() AS original \gset
INSERT INTO organisations (id, legal_name, country, geography_code, updated_at)
VALUES (:'org', 'Bootstrap migration fixture', 'GB', 'UK', now());
INSERT INTO profiles (id, organisation_id, email, full_name, updated_at)
VALUES (:'legacy', :'org', :'legacy' || '@example.test', 'Legacy', now()),
       (:'first_customer', :'org', :'first_customer' || '@example.test', 'First customer', now());
\connect :DBNAME tonyai_runtime
INSERT INTO invitation_issuances
    (profile_id, organisation_id, recipient_email, issued_at, expiry_basis, used_at, origin, audience)
VALUES (:'legacy', :'org', :'legacy' || '@example.test', now(), 'auth_link', now(), 'migration', 'new_account');
\connect :DBNAME :migration_owner

\ir ../../../../packages/db/prisma/migrations/20261210110000_round7_bootstrap_invitation/migration.sql

\connect :DBNAME tonyai_runtime
INSERT INTO invitation_issuances
    (id, profile_id, organisation_id, recipient_email, issued_by, issued_at, expiry_basis, expires_at,
     origin, open_key, audience, is_bootstrap)
VALUES (:'original', :'first_customer', :'org', :'first_customer' || '@example.test', :'staff', now(), 'issuance',
        now() + interval '7 days', 'invitation', :'first_customer' || ':' || :'org', 'existing_identity', true);

-- A normal resend leaves the original marked and follows the membership-scoped FK.
UPDATE invitation_issuances SET superseded_at = now(), open_key = NULL WHERE id = :'original';
INSERT INTO invitation_issuances
    (profile_id, organisation_id, recipient_email, issued_by, issued_at, expiry_basis, expires_at,
     origin, open_key, audience, supersedes_id)
VALUES (:'first_customer', :'org', :'first_customer' || '@example.test', :'staff', now(), 'issuance', now() + interval '7 days',
        'resend', :'first_customer' || ':' || :'org', 'existing_identity', :'original');
UPDATE invitation_issuances SET used_at = now(), open_key = NULL WHERE supersedes_id = :'original';

-- A different recipient with a free open key cannot replace the bootstrap recipient.
DO $$
DECLARE original invitation_issuances%ROWTYPE;
DECLARE other invitation_issuances%ROWTYPE;
DECLARE failed_constraint text;
BEGIN
  SELECT * INTO STRICT original FROM invitation_issuances WHERE is_bootstrap;
  SELECT * INTO STRICT other FROM invitation_issuances
    WHERE organisation_id = original.organisation_id AND origin = 'migration';
  BEGIN
    INSERT INTO invitation_issuances
        (profile_id, organisation_id, recipient_email, issued_by, issued_at, expiry_basis,
         expires_at, origin, open_key, audience, is_bootstrap)
    VALUES (other.profile_id, other.organisation_id, other.recipient_email, original.issued_by,
            now(), 'issuance', now() + interval '7 days', 'invitation',
            other.profile_id::text || ':' || other.organisation_id::text, 'existing_identity', true);
    RAISE EXCEPTION 'Second bootstrap invitation was accepted';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    IF failed_constraint <> 'invitation_issuances_one_bootstrap_per_organisation' THEN RAISE; END IF;
  END;
END $$;

SELECT (SELECT count(*) = 1 FROM invitation_issuances WHERE organisation_id = :'org' AND is_bootstrap)
   AND (SELECT NOT is_bootstrap FROM invitation_issuances WHERE profile_id = :'legacy')
   AND (SELECT is_bootstrap AND profile_id = :'first_customer' FROM invitation_issuances WHERE id = :'original')
   AND (SELECT NOT is_bootstrap AND used_at IS NOT NULL FROM invitation_issuances WHERE supersedes_id = :'original')
   AND NOT has_column_privilege(current_user, 'invitation_issuances', 'is_bootstrap', 'UPDATE')
   AS verified \gset
\if :verified
\echo 'Legacy invitation, immutable bootstrap link and ordinary resend verified.'
\else
DO $$ BEGIN RAISE EXCEPTION 'Bootstrap upgrade assertion failed'; END $$;
\endif
\connect :DBNAME :migration_owner
