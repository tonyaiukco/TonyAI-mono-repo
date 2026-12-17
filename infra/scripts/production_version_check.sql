-- One independently approved read per migrated project. Never publish the result.
-- Compare the full catalog under the same session settings as the relational capture.
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL bytea_output = 'hex';
SET LOCAL extra_float_digits = 3;
SET LOCAL lock_timeout = '5s';
WITH inventory AS (
SELECT jsonb_build_object(
      'version', current_setting('server_version_num'),
      'auth_version', (SELECT max(version) FROM auth.schema_migrations),
      'migrations', (SELECT jsonb_agg(jsonb_build_array(migration_name, checksum)
                     ORDER BY migration_name) FROM public._prisma_migrations
                     WHERE rolled_back_at IS NULL AND finished_at IS NOT NULL),
      'pending', EXISTS(SELECT FROM public._prisma_migrations
                        WHERE rolled_back_at IS NULL AND finished_at IS NULL),
      'columns', (SELECT jsonb_object_agg(relation, cols) FROM (
          SELECT n.nspname || '.' || c.relname relation,
                 jsonb_object_agg(a.attname, format_type(a.atttypid, a.atttypmod)) cols
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
           WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p','f','m')
           GROUP BY n.nspname,c.relname) inventory),
      'sequences', (SELECT count(*) FROM pg_sequences WHERE schemaname='public'),
      'foreign_keys', (SELECT jsonb_agg(jsonb_build_array(n.nspname||'.'||c.relname,
            p.nspname||'.'||d.relname, pg_get_constraintdef(k.oid), k.convalidated)
            ORDER BY n.nspname,c.relname,k.conname)
          FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
          JOIN pg_class d ON d.oid=k.confrelid JOIN pg_namespace n ON n.oid=c.relnamespace
          JOIN pg_namespace p ON p.oid=d.relnamespace
          WHERE k.contype='f' AND n.nspname IN ('public','auth')),
      'triggers', (SELECT jsonb_agg(jsonb_build_array(n.nspname||'.'||c.relname,
            t.tgname, t.tgenabled, pg_get_triggerdef(t.oid), md5(pg_get_functiondef(t.tgfoid)))
            ORDER BY n.nspname,c.relname,t.tgname)
          FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
          JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE NOT t.tgisinternal AND n.nspname IN ('public','auth')),
      'privileges', (SELECT jsonb_agg(jsonb_build_array(c.relname,c.relrowsecurity,c.relforcerowsecurity,
            c.relacl::text) ORDER BY c.relname) FROM pg_class c
            WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'),
      'origin', current_setting('session_replication_role')='origin'
    ) AS evidence
)
SELECT evidence->>'version' AS postgres_version,
       evidence->>'auth_version' AS auth_version,
       (evidence->>'pending')::boolean AS pending_migrations,
       encode(sha256(convert_to(evidence::text,'UTF8')),'hex') AS catalog_sha256
  FROM inventory;
COMMIT;
