"""Opt-in disposable PostgreSQL 17 rehearsal. Never accepts a database URL."""

import ast
import hashlib
import json
import os
import re
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'infra/scripts'))
import production_relational as rel
from pooler import SafeFailure


def _provider_fixture():
    # Only synthetic Auth tables. A matching GoTrue rehearsal is a separate gate.
    ddl = []
    for name in rel.AUTH:
        fields = []
        for col in (rel.AUTH[name] + ' ' + rel.OMIT[name]).split():
            typ = {
                'id': 'uuid PRIMARY KEY',
                'user_id': 'uuid REFERENCES auth.users(id)',
                'banned_until': 'timestamptz',
                'is_super_admin': 'boolean',
                'is_sso_user': 'boolean',
                'is_anonymous': 'boolean',
            }.get(col, 'text')
            fields.append(col + ' ' + typ)
        ddl.append(f'CREATE TABLE auth.{name} ({",".join(fields)});')
    for name in ['sessions', 'refresh_tokens', 'one_time_tokens', 'flow_state', 'mfa_factors']:
        ddl.append(f'CREATE TABLE auth.{name} (id uuid);')
    ddl.extend(
        [
            'CREATE TABLE auth.schema_migrations(version text);',
            "INSERT INTO auth.schema_migrations VALUES ('synthetic');",
            'CREATE TABLE public._prisma_migrations(migration_name text, checksum text, '
            'finished_at timestamptz, rolled_back_at timestamptz);',
        ]
    )
    for file in sorted((ROOT / 'packages/db/prisma/migrations').glob('*/migration.sql')):
        digest = hashlib.sha256(file.read_bytes()).hexdigest()
        ddl.append(
            f"INSERT INTO public._prisma_migrations VALUES ('{file.parent.name}','{digest}',now(),NULL);"
        )
    return '\n'.join(ddl)


def _library():
    packages = [json.loads(p.read_text()) for p in (ROOT / 'packages/db/factor-releases').glob('tr*/*.json')]
    sql = []

    def literal(v):
        return 'NULL' if v is None else "'" + str(v).replace("'", "''") + "'"

    for package in sorted(packages, key=lambda p: (p['release']['publisher'], p['release']['ordinal'])):
        release = dict(package['release'], id=str(uuid4()))
        sql += ['BEGIN;', "SET LOCAL tonyai.actor = 'local synthetic restore rehearsal';"]
        for table, records in [
            ('factor_releases', [release]),
            ('emission_factors', package['factors']),
            ('unit_conversions', package['conversions']),
            ('factor_parameters', package['parameters']),
        ]:
            for record in records:
                if table != 'factor_releases':
                    record.update(id=str(uuid4()), release_id=release['id'])
                if table == 'emission_factors':
                    record.update(updated_at='2026-11-05', version=release['edition'])
                cols = ','.join(re.sub('[A-Z]', lambda m: '_' + m[0].lower(), k) for k in record)
                sql.append(
                    f'INSERT INTO public.{table} ({cols}) VALUES ({",".join(map(literal, record.values()))});'
                )
        sql.append(
            'UPDATE public.factor_releases SET sealed_at=now() WHERE id=' + literal(release['id']) + ';'
        )
        previous = {4: 1, 5: 3}.get(release['ordinal'])
        if previous:
            sql.append(
                "UPDATE public.factor_releases SET status='withdrawn', withdrawn_at=now(), "
                "withdrawn_by='synthetic reviewer', withdrawal_reason='synthetic erratum' "
                'WHERE publisher=' + literal(release['publisher']) + ' AND ordinal=' + str(previous) + ';'
            )
        sql.append('COMMIT;')
    return '\n'.join(sql)


FIXTURE = """
INSERT INTO auth.users (id, aud, role, email, encrypted_password, recovery_token,
  raw_app_meta_data,raw_user_meta_data,is_sso_user,is_anonymous,email_confirmed_at)
VALUES ('10000000-0000-4000-8000-000000000001','authenticated','authenticated','fixture@example.invalid',
 'synthetic-credential','synthetic-recovery','{"provider":"email","providers":["email"]}','{}',false,false,'2026-11-01');
INSERT INTO auth.identities (id,user_id,provider,provider_id,identity_data)
SELECT gen_random_uuid(),id,'email',id::text,jsonb_build_object('sub',id,'email',email)::text FROM auth.users;
INSERT INTO public.organisations (id,legal_name,country,geography_code,updated_at)
VALUES ('20000000-0000-4000-8000-000000000001','Isolated test','TR','TR',now());
INSERT INTO public.profiles (id,email,full_name,role,organisation_id,updated_at,disabled_at)
SELECT id,email,'Fixture','standard_user','20000000-0000-4000-8000-000000000001',now(),now() FROM auth.users;
INSERT INTO public.subsidiaries (id,organisation_id,legal_name,geography_code,node_type,updated_at)
SELECT '30000000-0000-4000-8000-000000000001',id,'Holding','TR','holding',now() FROM public.organisations;
INSERT INTO public.subsidiaries (id,organisation_id,legal_name,geography_code,node_type,parent_id,updated_at,sector)
SELECT '30000000-0000-4000-8000-000000000002',id,'Company','TR','company',
 '30000000-0000-4000-8000-000000000001',now(),'Fixture sector' FROM public.organisations;
INSERT INTO public.user_subsidiary_access(user_id,subsidiary_id,organisation_id,role,categories)
SELECT id,'30000000-0000-4000-8000-000000000002',organisation_id,role,ARRAY['Electricity'] FROM public.profiles;
INSERT INTO public.fuel_dedupe_keys (organisation_id,secret)
SELECT id,decode(repeat('ab',32),'hex') FROM public.organisations;
INSERT INTO public.activity_records (id,subsidiary_id,reporting_year,reporting_period,period_value,
  category,scope,status,activity_value,activity_unit,calculation,created_by,updated_at,submission_count)
SELECT gen_random_uuid(),subsidiary_id,2025,'monthly','January',
       'Electricity',2,'locked',1,'kWh','{"fixture":"unchanged"}',user_id,now(),1
  FROM public.user_subsidiary_access;
INSERT INTO public.period_locks(id,subsidiary_id,reporting_year,reporting_period,period_value,locked_by)
SELECT gen_random_uuid(),subsidiary_id,2025,'monthly','January',user_id FROM public.user_subsidiary_access;
INSERT INTO public.audit_log(id,user_id,organisation_id,action,entity,diff)
SELECT gen_random_uuid(),id,organisation_id,'create','profile','{"fixture":true}' FROM public.profiles;
UPDATE public.organisations SET archived_at=now();
"""


def validate_matrix(doc, names):
    tests = {
        node.name
        for file in (ROOT / 'infra/tests').glob('test_production_*.py')
        for node in ast.walk(ast.parse(file.read_text()))
        if isinstance(node, ast.FunctionDef)
    }
    pairs = []
    for line in doc.splitlines():
        if not line.startswith('| `'):
            continue
        table, trigger, _, _, test = [v.strip().strip('`') for v in line.strip('|').split('|')]
        if test not in tests or not test.startswith('test_'):
            raise AssertionError('Missing matrix test ' + test)
        pairs.append(table + '|' + trigger)
    if sorted(pairs) != sorted(names.splitlines()):
        raise AssertionError(
            'INSERT trigger matrix mismatch ' + str(sorted(set(names.splitlines()) ^ set(pairs)))
        )


@unittest.skipUnless(os.getenv('TONYAI_LOCAL_PG_REHEARSAL') == '1', 'requires cached isolated PostgreSQL 17')
class LocalRelationalRehearsal(unittest.TestCase):
    def docker(self, *args, sql=None):
        cmd = ['docker', '--host', self.host, *args]
        result = subprocess.run(
            cmd,
            input=sql,
            text=True,
            capture_output=True,
            timeout=90,
            env={k: os.environ[k] for k in ('PATH', 'HOME')},
        )
        if result.returncode:
            # All data are generated in this process. No COPY payload in a test failure.
            reason = next((l for l in result.stderr.splitlines() if l.startswith('ERROR:')), 'Docker failure')
            raise RuntimeError(reason)
        return result.stdout.strip()

    def database(self, name, sql):
        return self.docker(
            'exec',
            '-i',
            self.cid,
            'psql',
            '-XqAt',
            '-v',
            'ON_ERROR_STOP=1',
            '-U',
            'postgres',
            '-d',
            name,
            sql=sql,
        )

    def setUp(self):
        sock = Path.home() / '.docker/run/docker.sock'
        self.host = 'unix://' + str(sock if sock.is_socket() else '/var/run/docker.sock')
        self.cid = self.docker(
            'run',
            '-d',
            '--rm',
            '--pull=never',
            '--network',
            'none',
            '--tmpfs',
            '/var/lib/postgresql/data:rw,size=500m',
            '-e',
            'POSTGRES_HOST_AUTH_METHOD=trust',
            'postgres:17',
        )
        self.addCleanup(self.docker, 'stop', '--timeout', '2', self.cid)
        self.docker(
            'exec',
            self.cid,
            'sh',
            '-ec',
            'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -U postgres; do sleep 0.2; done',
        )
        self.database(
            'postgres',
            """CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role;
                                     CREATE DATABASE base;""",
        )
        files = sorted((ROOT / 'packages/db/prisma/migrations').glob('*/migration.sql'))
        migrations = ['BEGIN;\n' + f.read_text() + '\nCOMMIT;' for f in files]
        split = len(files)
        if self._testMethodName == 'test_historical_refusal':
            # Create genuine historical rows while the invitation bridge still exists.
            split = [f.parent.name for f in files].index('20261206120000_phase3_round2_identity')
        self.database('base', '\n'.join(migrations[:split]))
        self.database('base', _provider_fixture())
        self.database('postgres', 'CREATE DATABASE source TEMPLATE base; CREATE DATABASE dest TEMPLATE base;')
        if self._testMethodName == 'test_isolated_factor_restore':
            self.database('source', _library())
            sql = FIXTURE.replace(
                """'{"fixture":"unchanged"}'""",
                """(SELECT jsonb_build_object(
                  'factorId',f.id,'factorRelease',jsonb_build_object('id',r.id),
                  'factorValue',f.factor_value,'activityValue',1,'tCO2e',f.factor_value/1000)
                  FROM public.emission_factors f JOIN public.factor_releases r ON r.id=f.release_id
                  WHERE r.publisher='ETKB' AND f.reporting_year=2025 LIMIT 1)""",
            )
        elif self._testMethodName == 'test_historical_refusal':
            sql = FIXTURE.split('UPDATE public.organisations')[0]
            account, sql = sql.split('INSERT INTO public.subsidiaries', 1)
            self.database(
                'source',
                account + """
                INSERT INTO public.invitations(profile_id,language,status,attempts,sent_at,updated_at)
                  SELECT id,'en','sent',1,now(),now() FROM public.profiles;
                UPDATE public.invitations SET status='accepted',accepted_at=now(),updated_at=now();
                """,
            )
            for database in ('source', 'dest'):
                self.database(database, '\n'.join(migrations[split:]))
            sql = 'INSERT INTO public.subsidiaries' + sql
            sql = (
                sql.replace(
                    'INSERT INTO public.activity_records',
                    """
                INSERT INTO public.locations(id,subsidiary_id,name,geography_code,updated_at)
                SELECT '40000000-0000-4000-8000-000000000001',subsidiary_id,'Fixture site','TR',now()
                FROM public.user_subsidiary_access;
                INSERT INTO public.activity_records""",
                )
                .replace('submission_count)', 'submission_count,location_id)')
                .replace('user_id,now(),1', "user_id,now(),1,'40000000-0000-4000-8000-000000000001'")
            )
        elif self._testMethodName in {
            'test_audit_restore_and_orphan_refusal',
            'test_fuel_batch_refusal',
            'test_entry_party_refusal',
            'test_unassignable_grant_refusal',
            'test_insert_trigger_matrix',
            'test_admission_matches_origin_restore',
        }:
            sql = FIXTURE.split('UPDATE public.organisations')[0]
        else:
            sql = FIXTURE
        self.database('source', sql)

    def snapshot(self, database):
        return rel.capture(lambda sql: json.loads(self.database(database, sql)))

    def test_migrated_restore(self):
        source = self.snapshot('source')
        target = self.snapshot('dest')
        self.assertNotIn('synthetic-credential', json.dumps(source))
        self.assertNotIn('synthetic-recovery', json.dumps(source))
        rel.restore(source, target, lambda sql: self.database('dest', sql))
        actual = self.snapshot('dest')
        rel.reconcile(source, actual)
        self.assertEqual(actual['tables']['auth.users'][0]['banned_until'], rel.HOLD)
        self.assertTrue(actual['tables']['public.profiles'][0]['disabled_at'])
        self.assertTrue(actual['tables']['public.chart_sector_colours'])
        self.assertEqual(actual['tables']['public.activity_records'][0]['status'], 'locked')
        with self.assertRaisesRegex(SafeFailure, 'Unexpected target content'):
            rel.validate_target(source, actual)

    def test_isolated_factor_restore(self):
        source = self.snapshot('source')
        target = self.snapshot('dest')
        with self.assertRaisesRegex(SafeFailure, 'Historical restore blocked by public.emission_factors'):
            rel.validate_target(source, target)
        # Test-only, fixed local container. No production option or input path.
        library = [
            'factor_releases',
            'emission_factors',
            'unit_conversions',
            'factor_parameters',
            'factor_release_events',
        ]
        statements = ['BEGIN;', rel.SETTINGS, 'SET LOCAL session_replication_role = replica;']
        for name in library:
            table = 'public.' + name
            statements += [
                rel._stage(table, source['tables'][table]),
                rel._insert(table),
                rel._equal_sql(table),
            ]
        # A missing parent must abort the entire transfer even with FK triggers
        # suspended, without leaving factor or event rows behind.
        wrong = deepcopy(source['tables']['public.emission_factors'])
        wrong[0]['release_id'] = str(uuid4())
        broken = list(statements)
        broken[6] = rel._stage('public.emission_factors', wrong)
        broken += [rel.CHECK_FKS, 'COMMIT;']
        with self.assertRaisesRegex(RuntimeError, 'Foreign key verification failed'):
            self.database('dest', '\n'.join(broken))
        rel.reconcile(target, self.snapshot('dest'))
        self.database('dest', '\n'.join(statements + [rel.CHECK_FKS, 'COMMIT;']))
        baseline = self.snapshot('dest')
        rel.restore(source, baseline, lambda sql: self.database('dest', sql))
        rel.reconcile(source, self.snapshot('dest'))

        self.assertTrue(source['tables']['public.unit_conversions'])
        self.assertTrue(source['tables']['public.factor_parameters'])
        self.assertEqual(len(source['tables']['public.factor_releases']), 6)
        self.assertEqual(
            sum(r['status'] == 'withdrawn' for r in source['tables']['public.factor_releases']), 2
        )
        self.assertEqual(
            self.database(
                'dest',
                """SELECT count(*) FROM public.activity_records a
                JOIN public.emission_factors f ON a.calculation->>'factorId'=f.id::text
                WHERE a.calculation->'factorRelease'->>'id'=f.release_id::text;""",
            ),
            '1',
        )
        subprocess.run(
            ['node', str(ROOT / 'infra/tests/production_owner_check.mjs'), self.host, self.cid],
            cwd=ROOT,
            env={'PATH': os.environ['PATH'], 'HOME': os.environ['HOME']},
            check=True,
            timeout=150,
        )

    def test_historical_refusal(self):
        self.database(
            'source',
            """
        BEGIN;
        SET LOCAL tonyai.actor_id='10000000-0000-4000-8000-000000000001';
        WITH granted AS (
          INSERT INTO user_subsidiary_access(user_id,subsidiary_id,organisation_id,role,categories,kind)
          SELECT user_id,subsidiary_id,organisation_id,role,categories,'central_reporter' FROM user_subsidiary_access
          RETURNING *
        )
        INSERT INTO audit_log(id,user_id,organisation_id,action,entity,entity_id,diff)
        SELECT gen_random_uuid(),user_id,organisation_id,'create','subsidiary_access',subsidiary_id::text,
               jsonb_build_object('after',to_jsonb(granted)) FROM granted;
        WITH removed AS (
          DELETE FROM user_subsidiary_access WHERE kind='central_reporter' RETURNING *
        )
        INSERT INTO audit_log(id,user_id,organisation_id,action,entity,entity_id,diff)
        SELECT gen_random_uuid(),user_id,organisation_id,'delete','subsidiary_access',subsidiary_id::text,
               jsonb_build_object('before',to_jsonb(removed)) FROM removed;
        COMMIT;
        UPDATE public.locations SET retired_at=now(),retired_by=(SELECT id FROM profiles);
        UPDATE public.subsidiaries SET retired_at=now(),retired_by=(SELECT id FROM profiles) WHERE node_type='company';
        INSERT INTO subsidiaries(id,organisation_id,legal_name,geography_code,node_type,parent_id,updated_at,sector)
        SELECT '30000000-0000-4000-8000-000000000003',organisation_id,'Other','TR','company',
        id,now(),'Other' FROM subsidiaries WHERE node_type='holding';
        INSERT INTO inventory_boundaries(id,organisation_id,reporting_year,version,created_by)
        SELECT gen_random_uuid(),organisation_id,2024,1,id FROM profiles;
        INSERT INTO inventory_boundary_subsidiaries(boundary_id,organisation_id,subsidiary_id,first_month,last_month)
        SELECT id,organisation_id,'30000000-0000-4000-8000-000000000003',1,12 FROM inventory_boundaries;
        UPDATE inventory_boundaries SET frozen_at=now(),decision='confirmed',decided_by=created_by;
        INSERT INTO inventory_boundaries(id,organisation_id,reporting_year,version,created_by)
        SELECT gen_random_uuid(),organisation_id,2024,2,id FROM profiles;
        UPDATE subsidiaries SET control='associate' WHERE legal_name='Other';
        BEGIN;
        INSERT INTO reporting_year_closures(organisation_id,reporting_year,scope,closed_by,open_key)
        SELECT organisation_id,2024,'organisation',id,organisation_id::text||':2024:organisation' FROM profiles;
        INSERT INTO reporting_year_closure_exclusions(closure_id,organisation_id,subsidiary_id,category,reason)
        SELECT id,organisation_id,'30000000-0000-4000-8000-000000000002','Electricity','Synthetic exclusion'
          FROM reporting_year_closures;
        UPDATE reporting_year_closures SET reopened_at=now(),reopened_by=(SELECT id FROM profiles),
                                          reopen_reason='Synthetic reopening',open_key=NULL;
        INSERT INTO reporting_year_closures(organisation_id,reporting_year,scope,closed_by,open_key)
        SELECT organisation_id,2024,'organisation',id,organisation_id::text||':2024:organisation' FROM profiles;
        INSERT INTO reporting_year_closure_exclusions(closure_id,organisation_id,subsidiary_id,category,reason)
        SELECT id,organisation_id,'30000000-0000-4000-8000-000000000002','Electricity','Second exclusion'
          FROM reporting_year_closures WHERE reopened_at IS NULL;
        COMMIT;""",
        )
        history = (ROOT / 'infra/scripts/production_history_check.sql').read_text()
        flags = self.database('source', history).split('|')
        # Retired site and its locked record, associate boundary and reopened year.
        self.assertEqual(flags[4:8], ['t'] * 4)
        execute = Mock()
        with self.assertRaisesRegex(
            SafeFailure,
            'activity_records_entity_open.*guard_year_exclusion_insert.*inventory_boundary_subsidiaries_reportable.*locations_company_holds_records',
        ):
            rel.restore(self.snapshot('source'), self.snapshot('dest'), execute)
        execute.assert_not_called()
        self.assert_mixed_history()

    def assert_mixed_history(self):
        self.database('source', _library())
        # Synthetic dataset and partial issuance linked to the original frozen declaration.
        stamped = self.database(
            'source',
            """
            INSERT INTO reviewed_notices(kind,version,published_at,tr,en)
              VALUES ('kvkk_disclosure','fixture',now(),'Synthetic disclosure','Synthetic disclosure');
            INSERT INTO reviewed_notices(kind,version,published_at,tr,en)
              VALUES ('kvkk_explicit_consent','fixture',now(),'Synthetic consent','Synthetic consent');
            WITH capture AS (
              SELECT b.*,gen_random_uuid() dataset_id,ARRAY[s.subsidiary_id] refs,
                     jsonb_build_object('year',b.reporting_year) context,now() captured
              FROM inventory_boundaries b JOIN inventory_boundary_subsidiaries s ON s.boundary_id=b.id
              WHERE b.frozen_at IS NOT NULL
            )
            INSERT INTO report_datasets(id,organisation_id,boundary_id,reporting_year,selection,context,
              schema_version,canonicalization,fingerprint_hex,referenced_subsidiary_ids,captured_by,captured_at,content)
            SELECT dataset_id,organisation_id,id,reporting_year,'inventory',context,1,'tonyai-report-dataset-v1',
              repeat('a',64),refs,created_by,captured,jsonb_build_object(
                'datasetId',dataset_id,'organisationId',organisation_id,'context',context,'selection','inventory',
                'schemaVersion',1,'capturedAt',to_char(captured AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'fingerprint',jsonb_build_object('algorithm','sha256','canonicalization','tonyai-report-dataset-v1',
                                                'hex',repeat('a',64)),
                'boundary',jsonb_build_object('id',id,'organisationId',organisation_id,'reportingYear',reporting_year,
                  'version',version,'decision',decision,'subsidiaryIds',refs),'resolvedSubsidiaryIds',refs
              )::text FROM capture;
            INSERT INTO report_issuances(id,organisation_id,dataset_id,reporting_year,canonicalization,
              dataset_fingerprint_hex,status,gaps,language,template,include_methodology_notes,include_evidence_summary,
              renderer_version,artifact_id,storage_path,size_bytes,sha256,referenced_subsidiary_ids,issued_by,issued_at)
            SELECT gen_random_uuid(),organisation_id,id,reporting_year,canonicalization,fingerprint_hex,
              'partial','[{"code":"coverage_gap"}]','en','executive_summary',false,false,'fixture',artifact,
              organisation_id::text||'/'||artifact::text||'.pdf',1,repeat('b',64),referenced_subsidiary_ids,
              captured_by,'2000-01-01' FROM report_datasets CROSS JOIN (SELECT gen_random_uuid() artifact) a
            RETURNING issued_at=now();
            """,
        )
        self.assertEqual(stamped, 't', 'expected report_issuances_guard to replace the supplied time')
        flags = self.database('source', (rel.HERE / 'production_history_check.sql').read_text()).split('|')
        self.assertEqual([i for i, flag in enumerate(flags, 1) if flag == 't'], [1, 2, 3, 5, 6, 7, 8, 9, 10, 20])
        source, target = self.snapshot('source'), self.snapshot('dest')
        self.assertEqual(len(source['tables']['public.membership_access_removals']), 1)
        self.assertEqual([r['kind'] for r in source['tables']['public.user_subsidiary_access']], ['assigned'])
        reasons = {
            'public.factor_releases', 'public.emission_factors', 'public.factor_parameters',
            'public.unit_conversions', 'public.factor_release_events', 'public.invitations',
            'public.reviewed_notices', 'inventory_boundaries_frozen', 'report_datasets_guard',
            'report_issuances_guard', 'activity_records_entity_open', 'guard_year_exclusion_insert',
            'inventory_boundary_subsidiaries_reportable', 'locations_company_holds_records',
        }
        execute = Mock()
        with self.assertRaises(SafeFailure) as refused:
            rel.restore(source, target, execute)
        execute.assert_not_called()
        expected = 'Historical restore blocked by ' + ', '.join(sorted(reasons)) + '.'
        self.assertEqual(str(refused.exception), expected)
        self.assert_matrix('dest')
        self.assert_origin_history(source['tables'])
        rel.reconcile(target, self.snapshot('dest'))
        self.assert_install_history(source, target)

    def assert_install_history(self, source, target):
        history = {
            'factor_releases', 'emission_factors', 'unit_conversions', 'factor_parameters',
            'factor_release_events', 'invitations', 'reviewed_notices', 'inventory_boundaries',
            'inventory_boundary_subsidiaries', 'inventory_boundary_sites', 'inventory_attribution_policies',
            'inventory_applicability_cells', 'inventory_sources', 'report_datasets', 'report_issuances',
        }
        parents = ['organisations', 'profiles', 'chart_sector_colours', 'subsidiaries', 'locations']
        script = ['BEGIN;', rel.SETTINGS, "SET LOCAL tonyai.membership_pending = 'on';"]
        for table in ('auth.users', 'auth.identities'):
            script.extend([rel._stage(table, rel._expected(source)[table]), rel._insert(table)])
        for name in parents:
            table = 'public.' + name
            script.append(rel._stage(table, source['tables'][table]))
            if name in ('subsidiaries', 'locations'):
                # Draft ordering fixture. Defer retirement until dependent
                # history exists, keeping the original typed projection intact.
                deferred = {'retired_at', 'retired_by', 'last_operating_month'}
                cols = ','.join(c for c in rel.COLUMNS[table] if c not in deferred)
                order = ' ORDER BY parent_id IS NOT NULL' if name == 'subsidiaries' else ''
                # Keep a retired company's sector inactive at both steps.
                # Otherwise the palette allocator appends two fresh audit events.
                projection = cols.replace(
                    'reporting_status',
                    "CASE WHEN retired_at IS NULL THEN reporting_status ELSE 'inactive' END",
                )
                script.append(f'INSERT INTO {table} ({cols}) SELECT {projection} FROM pg_temp.x_public_{name}{order};')
            else:
                script.append(rel._insert(table))
        install = 'SELECT owner_transfer.install_history();'
        for role in ['anon', 'authenticated', 'service_role', 'tonyai_runtime', 'tonyai_factor_loader']:
            with self.subTest(role=role), self.assertRaisesRegex(RuntimeError, 'permission denied'):
                self.database('dest', f'BEGIN; SET LOCAL ROLE {role}; ' + install)

        def staged(tables):
            statements = list(script)
            manifest = [
                'CREATE TEMP TABLE x_history_manifest(relation text PRIMARY KEY, value text NOT NULL) ON COMMIT DROP;',
                'COPY pg_temp.x_history_manifest FROM STDIN;',
            ]
            for name in sorted(history):
                table = 'public.' + name
                statements.append(rel._stage(table, tables[table]))
                hashes = []
                for row in tables[table]:
                    serial = ':'.join('-' if v is None else v.encode().hex() for _, v in sorted(row.items()))
                    hashes.append(hashlib.sha256(serial.encode()).hexdigest())
                value = hashlib.sha256(''.join(sorted(hashes)).encode()).hexdigest()
                manifest.append(f'{name}\t{value}')
            return '\n'.join([*statements, *manifest, r'\.'])

        original = staged(source['tables'])
        with self.assertRaisesRegex(RuntimeError, 'invitations_retired'):
            self.database('dest', '\n'.join([
                original, "SET LOCAL tonyai.history_table='invitations';", rel._insert('public.invitations'),
            ]))
        with self.assertRaisesRegex(RuntimeError, 'History manifest mismatch'):
            self.database('dest', '\n'.join([
                original, "UPDATE pg_temp.x_public_report_issuances SET issued_at=issued_at+interval '1 second';",
                install,
            ]))
        rel.reconcile(target, self.snapshot('dest'))
        invalid = deepcopy(source['tables'])
        event = next(e for e in invalid['public.factor_release_events'] if e['event'] == 'rows_added')
        event['row_count'] = str(int(event['row_count']) + 1)
        with self.assertRaisesRegex(RuntimeError, 'Incomplete factor provenance'):
            self.database('dest', staged(invalid) + '\n' + install)
        rel.reconcile(target, self.snapshot('dest'))
        self.assert_draft_order(source, history, parents, original, install)
        actual = self.snapshot('dest')
        for name in sorted(history):
            table = 'public.' + name
            self.assertTrue(rel._bag(actual['tables'][table]) == rel._bag(source['tables'][table]), name)
        with self.assertRaisesRegex(RuntimeError, 'unused destination'):
            self.database('dest', install)

    def assert_draft_order(self, source, history, parents, original, install):
        # Test-only D-03 fixture for the proposed transaction. No live adapter.
        statements = [original, install]
        expected = rel._expected(source)
        order = rel._order(source['catalog'])
        order.remove('public.reporting_year_revisions')
        for table in [*order, 'public.reporting_year_revisions']:
            if table.startswith('auth.') or table.removeprefix('public.') in history.union(parents):
                continue
            statements.append(rel._stage(table, expected[table]))
            if table == 'public.reporting_year_closures':
                continue
            if table == 'public.reporting_year_closure_exclusions':
                statements.append("""
                    DO $closures$
                    DECLARE s record;
                    BEGIN
                      FOR s IN SELECT * FROM pg_temp.x_public_reporting_year_closures
                               ORDER BY reopened_at IS NULL, closed_at, id LOOP
                        INSERT INTO public.reporting_year_closures
                          (id,organisation_id,reporting_year,scope,subsidiary_id,closed_by,closed_at,open_key)
                        VALUES (s.id,s.organisation_id,s.reporting_year,s.scope,s.subsidiary_id,
                                s.closed_by,s.closed_at,s.organisation_id::text||':'||s.reporting_year||':'||
                                coalesce(s.subsidiary_id::text,'organisation'));
                        INSERT INTO public.reporting_year_closure_exclusions
                          (closure_id,organisation_id,subsidiary_id,category,reason)
                        SELECT closure_id,organisation_id,subsidiary_id,category,reason
                          FROM pg_temp.x_public_reporting_year_closure_exclusions WHERE closure_id=s.id;
                        IF s.reopened_at IS NOT NULL THEN
                          UPDATE public.reporting_year_closures SET reopened_at=s.reopened_at,
                            reopened_by=s.reopened_by,reopen_reason=s.reopen_reason,open_key=NULL WHERE id=s.id;
                        END IF;
                      END LOOP;
                    END $closures$;
                """)
            elif expected[table]:
                statements.append(rel._insert(table))
        statements.extend([
            """
            UPDATE public.locations l SET retired_at=s.retired_at,retired_by=s.retired_by,
              last_operating_month=s.last_operating_month FROM pg_temp.x_public_locations s
              WHERE l.id=s.id AND s.retired_at IS NOT NULL;
            UPDATE public.subsidiaries c SET retired_at=s.retired_at,retired_by=s.retired_by,
              reporting_status=s.reporting_status
              FROM pg_temp.x_public_subsidiaries s WHERE c.id=s.id AND s.retired_at IS NOT NULL;
            """,
            'SET CONSTRAINTS ALL IMMEDIATE;', rel.CHECK_FKS,
            *(rel._equal_sql(table).replace('Relational verification failed', 'Mismatch in ' + table)
              for table in expected),
            rel._assert_sql("current_setting('session_replication_role')='origin'"), 'COMMIT;',
        ])
        self.database('dest', '\n'.join(statements))
        rel.reconcile(source, self.snapshot('dest'))

    def assert_origin_history(self, tables):
        # Probe individual INSERTs independently of admission. Return only the
        # expected SQLSTATE and trigger function match, never the row or error.
        begin = ['BEGIN;', rel.SETTINGS, rel._assert_sql("current_setting('session_replication_role')='origin'")]
        for name, trigger, state in (
            ('factor_releases', 'factor_releases_before_insert', 'TA011'),
            ('factor_release_events', 'factor_release_events_before_insert', 'TA010'),
            ('invitations', 'invitations_retired', '55000'),
            ('inventory_boundaries', 'inventory_boundaries_frozen', 'TA014'),
            ('report_datasets', 'report_datasets_guard', 'TA016'),
            ('report_issuances', 'report_issuances_guard', 'TA017'),
        ):
            with self.subTest(trigger=trigger):
                table = 'public.' + name
                rows = tables[table]
                if name == 'inventory_boundaries':
                    rows = [r for r in rows if r['frozen_at']]
                check = f"""
                    DO $probe$
                    DECLARE trace text;
                    BEGIN
                      BEGIN
                        {rel._insert(table)}
                      EXCEPTION WHEN OTHERS THEN
                        GET STACKED DIAGNOSTICS trace = PG_EXCEPTION_CONTEXT;
                        IF SQLSTATE = '{state}' AND strpos(trace, '{trigger}()') > 0 THEN RETURN; END IF;
                        RAISE EXCEPTION 'Unexpected origin refusal';
                      END;
                      RAISE EXCEPTION 'Expected origin refusal';
                    END $probe$;"""
                self.database('dest', '\n'.join([*begin, rel._stage(table, rows), check, 'ROLLBACK;']))

        # D-07 is a baseline mismatch. The actual publication guard permits
        # original effective editions when disclosure precedes consent.
        table = 'public.reviewed_notices'
        notices = [
            *begin,
            rel._stage(table, tables[table]),
            'INSERT INTO public.reviewed_notices SELECT * FROM pg_temp.x_public_reviewed_notices '
            "ORDER BY (kind='kvkk_explicit_consent');",
            rel._equal_sql(table),
            'ROLLBACK;',
        ]
        self.database('dest', '\n'.join(notices))

    def test_numeric_fidelity(self):
        for literal in ['0.30000000000000004', '1e-310', '-0', '1e300']:
            sql = f"""BEGIN;
            {rel.SETTINGS}
            WITH v AS (SELECT '{literal}'::float8 f,'{{"n":{literal}}}'::jsonb j)
            SELECT float8send(f)=float8send(f::text::float8) AND j=j::text::jsonb FROM v;
            COMMIT;"""
            self.assertEqual(self.database('source', sql), 't')

    def test_storage_sql_and_auxiliary_data(self):
        from cloud_ops import BUCKETS
        from production_capture import writer_counters
        from production_storage import inventory

        def query(sql):
            return json.loads(self.database('source', sql))

        rows = ','.join(
            f"('{name}','{name}',false,{limit},ARRAY[" + ','.join(f"'{mime}'" for mime in types) + '])'
            for name, (limit, types) in BUCKETS.items()
        )
        self.database(
            'source',
            """
        CREATE SCHEMA IF NOT EXISTS storage;
        CREATE TABLE storage.iceberg_tables (id uuid);
        CREATE TABLE storage.iceberg_namespaces (id uuid);
        CREATE TABLE storage.buckets (id text,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
        CREATE TABLE storage.s3_multipart_uploads(id uuid);
        CREATE TABLE storage.objects(bucket_id text,name text,id uuid,version text,updated_at timestamptz,
                                     metadata jsonb,user_metadata jsonb,owner_id text);
        INSERT INTO storage.objects SELECT 'evidence','folder/'||n,gen_random_uuid(),'1',now(),
             '{"size":4,"mimetype":"application/pdf"}',NULL,NULL FROM generate_series(1,501) n;
        INSERT INTO storage.buckets VALUES """
            + rows
            + ';',
        )
        history = (ROOT / 'infra/scripts/production_history_check.sql').read_text()
        self.assertEqual(self.database('source', history), '|'.join(['f'] * 25))
        # Isolate each EXISTS even where the migrated schema would require
        # related rows. Use the original query against one stand-in relation.
        for table, index in [
            ('factor_release_events', 0),
            ('factor_releases', 0),
            ('reviewed_notices', 1),
            ('invitations', 2),
        ]:
            with self.subTest(table=table):
                scan = history.replace('public.' + table, 'pg_temp.only_history')
                expected = ['f'] * 25
                expected[index] = 't'
                sql = 'BEGIN; CREATE TEMP TABLE only_history AS SELECT 1 AS id;\n' + scan + '\nROLLBACK;'
                self.assertEqual(self.database('source', sql), '|'.join(expected))
        self.assertEqual(len(inventory(query)), 501)
        self.assertEqual(writer_counters(query)['writers'], 0)
        self.snapshot('source')
        self.database('source', 'INSERT INTO storage.iceberg_tables VALUES(gen_random_uuid());')
        with self.assertRaisesRegex(SafeFailure, 'Private database operation failed'):
            self.snapshot('source')

    def assert_history_refusal(self, reason, index, projection=None):
        # Views model legacy snapshots which current triggers cannot create.
        # The migrated schema, data and all destination triggers stay untouched.
        def historical(sql):
            if projection:
                sql = sql.replace('FROM public.' + projection + ' ', 'FROM fixture.' + projection + ' ')
            return self.database('source', sql)

        flags = historical((rel.HERE / 'production_history_check.sql').read_text()).split('|')
        self.assertEqual(flags[index], 't')
        source = rel.capture(lambda sql: json.loads(historical(sql)))
        execute = Mock()
        with self.assertRaisesRegex(SafeFailure, reason):
            # A previous positive replay may already have populated dest.
            rel.restore(source, self.snapshot('base'), execute)
        execute.assert_not_called()

    def test_audit_restore_and_orphan_refusal(self):
        self.database(
            'source',
            """
            INSERT INTO audit_log(id,user_id,organisation_id,action,entity,diff)
            SELECT gen_random_uuid(),id,organisation_id,'approve','activity_record','{}' FROM profiles;
            INSERT INTO audit_log(id,user_id,organisation_id,action,entity,diff)
            SELECT gen_random_uuid(),id,organisation_id,'update','activity_record',
              '{"after":{"calculation":{"factorId":"fixture","tCo2e":0.01}}}' FROM profiles;""",
        )
        source = self.snapshot('source')
        rel.restore(source, self.snapshot('dest'), lambda sql: self.database('dest', sql))
        rel.reconcile(source, self.snapshot('dest'))
        self.database(
            'source',
            """
            INSERT INTO audit_log(id,user_id,organisation_id,action,entity,diff)
            SELECT gen_random_uuid(),id,NULL,'update','activity_record',
              '{"before":{"calculation":{"factorId":"fixture","tCo2e":0}}}' FROM profiles;""",
        )
        self.assert_history_refusal('lock_review_audit_organisation', 13)

    def test_fuel_batch_refusal(self):
        self.database(
            'source',
            """
            INSERT INTO fuel_accounts(id,organisation_id,source,code,name,created_by,updated_at)
              SELECT gen_random_uuid(),organisation_id,'shell','01','Fixture',id,now() FROM profiles;
            INSERT INTO fuel_batches(id,organisation_id,subsidiary_id,fuel_account_id,source,invoice_ref,
                                     sequence,usage,category,created_by,updated_at)
              SELECT gen_random_uuid(),a.organisation_id,g.subsidiary_id,a.id,a.source,'2025-01-1',
                     1,'stationary','Fuel',g.user_id,now()
              FROM fuel_accounts a JOIN user_subsidiary_access g USING(organisation_id);
            CREATE SCHEMA fixture;
            CREATE VIEW fixture.activity_records AS
              SELECT (jsonb_populate_record(r, jsonb_build_object('fuel_batch_id',f.id,
                      'category','Fuel','activity_type','fixture'))).*
              FROM activity_records r JOIN fuel_batches f USING(subsidiary_id);
        """,
        )
        self.assert_history_refusal('activity_records_fuel_batch_step', 14, 'activity_records')

    def test_entry_party_refusal(self):
        # A new author's first record precedes their company grant. TA025
        # would now replace the stored NULL with company_user on replay.
        self.database(
            'source',
            """
            INSERT INTO activity_records(id,subsidiary_id,reporting_year,reporting_period,period_value,
              category,scope,status,activity_value,activity_unit,calculation,created_by,updated_at)
            SELECT gen_random_uuid(),s.id,2025,'monthly','February','Electricity',2,'draft',
                   1,'kWh','{}',p.id,now() FROM subsidiaries s JOIN profiles p USING(organisation_id)
              WHERE s.node_type='holding';
            INSERT INTO user_subsidiary_access(user_id,subsidiary_id,organisation_id,role,categories)
            SELECT p.id,s.id,p.organisation_id,p.role,ARRAY['Electricity']
              FROM subsidiaries s JOIN profiles p USING(organisation_id) WHERE s.node_type='holding';
        """,
        )
        self.assert_history_refusal('activity_records_reporting_entity', 15)

    def test_unassignable_grant_refusal(self):
        # A current origin INSERT would reject this historical grant under TA020.
        self.database(
            'source',
            """
            INSERT INTO subsidiaries(id,organisation_id,legal_name,geography_code,node_type,parent_id,updated_at,sector,control)
              SELECT gen_random_uuid(),organisation_id,'Other','TR','company',id,now(),'Other','associate'
              FROM subsidiaries WHERE node_type='holding';
            CREATE SCHEMA fixture;
            CREATE VIEW fixture.user_subsidiary_access AS
              SELECT * FROM user_subsidiary_access UNION ALL
              SELECT (jsonb_populate_record(g,jsonb_build_object('subsidiary_id',s.id))).*
              FROM user_subsidiary_access g JOIN subsidiaries s USING(organisation_id) WHERE s.control='associate';
        """,
        )
        self.assert_history_refusal('user_subsidiary_access_assignable', 16, 'user_subsidiary_access')

    def test_catalog_preflight(self):
        version = (rel.HERE / 'production_version_check.sql').read_text()

        def fingerprint(database):
            fields = self.database(database, version).split('|')
            self.assertRegex(fields[-1], r'^[0-9a-f]{64}$')
            return fields[-1]

        for db in ('source', 'dest'):
            self.database(db, 'CREATE SCHEMA storage; CREATE TABLE storage.objects(id uuid);')
        self.assertEqual(fingerprint('source'), fingerprint('dest'))
        self.database('source', 'ALTER TABLE storage.objects ADD COLUMN synthetic text;')
        self.assertNotEqual(fingerprint('source'), fingerprint('dest'))
        self.database(
            'source',
            """
            ALTER TABLE auth.identities ADD CONSTRAINT fixture_unvalidated
            FOREIGN KEY(user_id) REFERENCES auth.users(id) NOT VALID;""",
        )
        flags = self.database('source', (rel.HERE / 'production_history_check.sql').read_text()).split('|')
        self.assertEqual(flags[12], 't')
        with self.assertRaisesRegex(SafeFailure, 'unvalidated_foreign_keys'):
            self.snapshot('source')

    def test_insert_trigger_matrix(self):
        self.database(
            'source',
            """
            INSERT INTO network_gas_compositions(id,organisation_id,subsidiary_id,reporting_year,
              density_kg_per_sm3,methane_share,created_by,updated_by,updated_at)
              SELECT gen_random_uuid(),organisation_id,subsidiary_id,2025,1,1,user_id,user_id,now()
              FROM user_subsidiary_access;
            INSERT INTO evidence(id,subsidiary_id,storage_path,file_name,mime_type,size_bytes,uploaded_by,sha256)
              SELECT gen_random_uuid(),subsidiary_id,'fixture.pdf','fixture.pdf','application/pdf',10,user_id,repeat('a',64)
              FROM user_subsidiary_access;
            INSERT INTO activity_record_evidence(activity_record_id,evidence_id,subsidiary_id,linked_by)
              SELECT a.id,e.id,a.subsidiary_id,a.created_by FROM activity_records a JOIN evidence e USING(subsidiary_id);
            INSERT INTO import_batches(id,organisation_id,uploaded_by,file_name,file_format,size_bytes,sha256,
              storage_path,total_rows,updated_at,source,category,state)
              SELECT '50000000-0000-4000-8000-000000000001',organisation_id,id,'source.csv','csv',10,repeat('b',64),
              organisation_id::text||'/50000000-0000-4000-8000-000000000001/source.csv',1,now(),'bulk','Mobile Combustion','sent'
              FROM profiles;
            INSERT INTO bulk_rows(id,organisation_id,import_batch_id,category,uploaded_by,row_number,subsidiary_id,
              state,period_kind,year,month,quantity,fields,dedupe_digest,updated_at)
              SELECT gen_random_uuid(),i.organisation_id,i.id,i.category,i.uploaded_by,1,g.subsidiary_id,
                'staged','monthly',2025,1,2,'{}',repeat('c',64),now()
              FROM import_batches i JOIN user_subsidiary_access g USING(organisation_id);
            INSERT INTO boundary_declarations(organisation_id, reporting_year)
              SELECT organisation_id,2025 FROM profiles;
            INSERT INTO boundary_declaration_entities(declaration_id,organisation_id,subsidiary_id,location_key,first_month,last_month)
              SELECT d.id,d.organisation_id,g.subsidiary_id,'00000000-0000-0000-0000-000000000000',1,12
              FROM boundary_declarations d JOIN user_subsidiary_access g USING(organisation_id);
            INSERT INTO inventory_boundaries(id,organisation_id,reporting_year,version,created_by)
              SELECT gen_random_uuid(),organisation_id,2025,1,id FROM profiles;
            INSERT INTO inventory_boundary_subsidiaries(boundary_id,organisation_id,subsidiary_id,first_month,last_month)
              SELECT d.id,d.organisation_id,g.subsidiary_id,1,12 FROM inventory_boundaries d JOIN user_subsidiary_access g USING(organisation_id);
            INSERT INTO locations(id,subsidiary_id,name,geography_code,updated_at)
              SELECT gen_random_uuid(),subsidiary_id,'Fixture site','TR',now() FROM user_subsidiary_access;
            INSERT INTO inventory_boundary_sites(boundary_id,subsidiary_id,location_id,first_month,last_month)
              SELECT b.boundary_id,b.subsidiary_id,l.id,1,12 FROM inventory_boundary_subsidiaries b JOIN locations l USING(subsidiary_id);
            BEGIN;
            INSERT INTO reporting_year_closures(organisation_id,reporting_year,scope,closed_by,open_key)
              SELECT organisation_id,2025,'organisation',id,organisation_id::text||':2025:organisation' FROM profiles;
            INSERT INTO reporting_year_closure_exclusions(closure_id,organisation_id,subsidiary_id,category,reason)
              SELECT c.id,c.organisation_id,g.subsidiary_id,'Electricity','Synthetic exclusion'
                FROM reporting_year_closures c JOIN user_subsidiary_access g USING(organisation_id);
            COMMIT;""",
        )
        source = self.snapshot('source')
        rel.restore(source, self.snapshot('dest'), lambda sql: self.database('dest', sql))
        rel.reconcile(source, self.snapshot('dest'))
        self.assert_matrix()
        self.database(
            'source',
            """
            CREATE FUNCTION public.extra_fixture() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN RETURN NEW; END $$;
            CREATE TRIGGER extra_fixture BEFORE INSERT ON public.profiles
            FOR EACH ROW EXECUTE FUNCTION public.extra_fixture();
        """,
        )
        with self.assertRaisesRegex(AssertionError, 'extra_fixture'):
            self.assert_matrix()
        self.assertEqual(
            self.database(
                'source',
                """
            SELECT bool_and(t.tgenabled='A' AND (p.prosrc LIKE '%session_replication_role%') =
                            (t.tgname='report_issuances_guard'))
            FROM pg_trigger t JOIN pg_proc p ON t.tgfoid=p.oid
            WHERE t.tgname IN ('report_issuances_guard', 'inventory_boundaries_frozen');
        """,
            ),
            't',
        )

    def assert_matrix(self, database='source'):
        names = self.database(
            database,
            """
            SELECT n.nspname||'.'||c.relname,t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
              JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname IN ('public','auth') AND NOT t.tgisinternal AND (t.tgtype & 4)<>0
               AND t.tgenabled IN ('O','A') ORDER BY 1,2;""",
        )
        doc = (
            (ROOT / 'infra/runbooks/15-production-relational.md')
            .read_text()
            .split('## INSERT trigger matrix')[1]
            .split('\n## ')[0]
        )
        validate_matrix(doc, names)

    def assert_history_controls(self):
        # Project historical rows that current INSERT guards reject into typed
        # temporary copies. Keep all predicates and the real schema unchanged.
        scan = (rel.HERE / 'production_history_check.sql').read_text()
        tables = sorted(set(re.findall(r'\bpublic\.(\w+)', scan)))
        script = ['BEGIN;'] + [
            f'CREATE TEMP TABLE {name} ON COMMIT DROP AS TABLE public.{name};' for name in tables
        ]
        scan = scan.replace('public.', 'pg_temp.')
        cases = [
            (3, 'INSERT INTO invitations DEFAULT VALUES'),
            (4, "UPDATE subsidiaries SET retired_at=now() WHERE node_type='holding'"),
            (8, """INSERT INTO reporting_year_closures(id,organisation_id,scope,reopened_at)
                     VALUES(gen_random_uuid(),gen_random_uuid(),'organisation',now());
                   INSERT INTO reporting_year_closure_exclusions(closure_id,organisation_id)
                     SELECT id,organisation_id FROM reporting_year_closures"""),
            (9, 'INSERT INTO report_issuances DEFAULT VALUES'),
            (10, 'UPDATE inventory_boundaries SET frozen_at=now()'),
            (11, 'UPDATE invitation_issuances SET used_at=NULL'),
            (17, """INSERT INTO subsidiaries(id,control) VALUES(gen_random_uuid(),'associate');
                    INSERT INTO user_subsidiary_access(subsidiary_id)
                      SELECT id FROM subsidiaries WHERE control='associate'"""),
            (18, """INSERT INTO activity_records
                      SELECT (jsonb_populate_record(a,'{"activity_type":"fixture"}')).* FROM activity_records a"""),
            (19, """INSERT INTO activity_records SELECT (jsonb_populate_record(a,
                      '{"reporting_period":"quarterly","period_value":"Q1","entry_party":"central_reporter"}')).*
                      FROM activity_records a"""),
            (20, 'INSERT INTO report_datasets DEFAULT VALUES'),
            (21, """INSERT INTO import_batches(organisation_id,id,storage_path)
                     VALUES(gen_random_uuid(),gen_random_uuid(),'other/file.csv')"""),
            (21, "INSERT INTO import_batches(status) VALUES('processing')"),
            (22, 'UPDATE boundary_declaration_entities SET organisation_id=gen_random_uuid()'),
            (23, 'UPDATE inventory_boundary_sites SET location_id=gen_random_uuid()'),
            (24, 'UPDATE inventory_boundary_sites SET last_month=12'),
            (24, 'UPDATE inventory_boundary_sites SET first_month=1'),
            (25, "UPDATE organisation_memberships SET role='auditor'"),
            (25, "UPDATE organisation_memberships SET role='masterkey'"),
        ]
        script.append(scan)
        for _, mutation in cases:
            script.extend(['SAVEPOINT before_case;', mutation + ';', scan, 'ROLLBACK TO before_case;'])
        script.append('ROLLBACK;')
        flags = self.database('source', '\n'.join(script)).splitlines()
        self.assertEqual(len(flags), len(cases) + 1, 'missing history scans')
        self.assertEqual(flags[0].split('|'), ['f'] * 25, 'history controls require a clear baseline')
        for (position, mutation), row in zip(cases, flags[1:], strict=True):
            with self.subTest(flag=position, fixture=mutation):
                expected = ['f'] * 25
                expected[position - 1] = 't'
                self.assertEqual(row.split('|'), expected, f'only history flag {position} must change')

    def test_admission_matches_origin_restore(self):
        self.database(
            'source',
            """
            INSERT INTO boundary_declarations(organisation_id, reporting_year)
              SELECT organisation_id,2025 FROM profiles;
            INSERT INTO boundary_declaration_entities(declaration_id,organisation_id,subsidiary_id,location_key,first_month,last_month)
              SELECT d.id,d.organisation_id,g.subsidiary_id,'00000000-0000-0000-0000-000000000000',1,12
              FROM boundary_declarations d JOIN user_subsidiary_access g USING(organisation_id);
            INSERT INTO inventory_boundaries(id,organisation_id,reporting_year,version,created_by)
              SELECT gen_random_uuid(),organisation_id,2025,1,id FROM profiles;
            INSERT INTO inventory_boundary_subsidiaries(boundary_id,organisation_id,subsidiary_id,first_month,last_month)
              SELECT d.id,d.organisation_id,g.subsidiary_id,2,11 FROM inventory_boundaries d JOIN user_subsidiary_access g USING(organisation_id);
            INSERT INTO locations(id,subsidiary_id,name,geography_code,updated_at)
              SELECT gen_random_uuid(),subsidiary_id,'Fixture site','TR',now() FROM user_subsidiary_access;
            INSERT INTO inventory_boundary_sites(boundary_id,subsidiary_id,location_id,first_month,last_month)
              SELECT b.boundary_id,b.subsidiary_id,l.id,2,11 FROM inventory_boundary_subsidiaries b JOIN locations l USING(subsidiary_id);

            INSERT INTO invitation_issuances(profile_id,organisation_id,recipient_email,issued_at,expiry_basis,origin,audience,used_at)
              SELECT id,organisation_id,email,now(),'auth_link','migration','existing_identity',now() FROM profiles;
            INSERT INTO user_subsidiary_access(user_id,subsidiary_id,organisation_id,role,categories,kind)
              SELECT user_id,subsidiary_id,organisation_id,role,categories,'central_reporter' FROM user_subsidiary_access;
        """,
        )
        self.assert_history_controls()
        source = self.snapshot('source')
        dest = self.snapshot('dest')

        # Exercise the exact generated origin SQL without changing any trigger. Each
        # synthetic counterexample is rolled back, including successful controls.
        def compare(data, reason=None, sql_reason=None):
            if reason:
                with self.assertRaisesRegex(SafeFailure, reason):
                    rel.validate_target(data, dest)
            else:
                rel.validate_target(data, dest)
            scripts = []
            reviewed = deepcopy(dest)
            reviewed['catalog'] = data['catalog']
            with patch.object(rel, 'validate_target'):
                rel.restore(data, reviewed, scripts.append)
            self.assertTrue(scripts[0].endswith('COMMIT;\n'), 'transaction shape')
            sql = scripts[0].removesuffix('COMMIT;\n') + 'ROLLBACK;\n'
            if reason:
                with self.assertRaisesRegex(RuntimeError, sql_reason):
                    self.database('dest', sql)
            else:
                self.assertEqual(self.database('dest', sql), '', 'unexpected restore output')

        compare(source)
        for table, delta, reason, sql_reason in [
            (
                'boundary_declaration_entities',
                dict(organisation_id=str(uuid4())),
                'guard_declaration_year',
                'boundary_subsidiary_not_reportable',
            ),
            (
                'inventory_boundary_sites',
                dict(location_id=str(uuid4())),
                'boundary_require_live_node',
                'Declared site does not belong',
            ),
            (
                'inventory_boundary_sites',
                dict(first_month='1'),
                'inventory_boundary_sites_frozen',
                'operates outside',
            ),
            (
                'inventory_boundary_sites',
                dict(last_month='12'),
                'inventory_boundary_sites_frozen',
                'operates outside',
            ),
            (
                'audit_log',
                dict(
                    organisation_id=str(uuid4()),
                    entity='activity_record',
                    action='reprice',
                    diff='{"after":{"tCo2e":0}}',
                ),
                'lock_review_audit_organisation',
                'Retained inventory evidence',
            ),
            (
                'invitation_issuances',
                dict(used_at=None),
                'Outstanding QA invitations',
                'invitation_issuances_open_check',
            ),
        ]:
            with self.subTest(reason=reason):
                data = deepcopy(source)
                data['tables']['public.' + table][0].update(delta)
                compare(data, reason, sql_reason)
        for role in ('masterkey', 'auditor'):
            with self.subTest(role=role):
                data = deepcopy(source)
                for table in ('profiles', 'organisation_memberships'):
                    data['tables']['public.' + table][0]['role'] = role
                compare(data, 'user_subsidiary_access_role_holder', 'access_role_mismatch')
        data = deepcopy(source)
        data['catalog']['foreign_keys'] = []
        compare(data, 'unvalidated_foreign_keys', 'assertion|division by zero|verification')
        for variant in ('quarter', 'voided', 'site', 'no-party'):
            with self.subTest(variant=variant):
                data = deepcopy(source)
                tables = data['tables']
                records = tables['public.activity_records']
                second = dict(
                    records[0],
                    id=str(uuid4()),
                    reporting_period='quarterly',
                    period_value='Q1',
                    entry_party='central_reporter',
                )
                if variant == 'voided':
                    second.update(
                        status='voided',
                        void_reason='Synthetic correction',
                        voided_by=second['created_by'],
                        voided_at=second['updated_at'],
                    )
                if variant == 'site':
                    second.update(
                        reporting_period='monthly',
                        period_value='January',
                        activity_type='fixture',
                        entry_party='company_user',
                        location_id=tables['public.locations'][0]['id'],
                    )
                if variant == 'no-party':
                    tables['public.user_subsidiary_access'].clear()
                    records[0]['entry_party'] = None
                    second.update(entry_party=None)
                records.append(second)
                if variant == 'quarter':
                    compare(data, 'activity_records_single_entry', 'single_entry_period_conflict')
                else:
                    compare(data)
        # Unscoped review evidence is intentionally stricter in admission. Prove
        # that the SQL read-only inventory agrees on the reprice-only shape.
        result = self.database(
            'source',
            """
          BEGIN;
          INSERT INTO public.audit_log(id,action,entity,diff)
          VALUES (gen_random_uuid(),'reprice','activity_record','{"before":{"tCo2e":0}}');
        """
            + (rel.HERE / 'production_history_check.sql').read_text()
            + '\nROLLBACK;',
        )
        self.assertEqual(result.split('|')[13], 't', 'reprice-only audit flag')
