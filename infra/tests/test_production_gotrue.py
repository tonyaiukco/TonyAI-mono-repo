"""Offline GoTrue transfer rehearsal. No host routes, mounted files or published ports."""

import base64
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_relational as rel
import test_production_relational_postgres as pg

POSTGRES = 'postgres:17'
IMAGE = 'public.ecr.aws/supabase/gotrue:v2.197.0'
CLIENT = 'node:22.23.3-bookworm-slim'
EMAIL = 'customer@example.invalid'
DISABLED = 'disabled@example.invalid'


def assert_unchanged(before, after):
    if before != after:
        raise AssertionError('Denied public request changed Auth state')


class MailGuardTests(unittest.TestCase):
    def test_failed_delivery_must_not_mutate_provider(self):
        tables = ('users', 'one_time_tokens', 'flow_state', 'identities', 'audit_log_entries')
        state = dict.fromkeys(tables, 'previous')
        for name in tables:
            with self.subTest(table=name), self.assertRaisesRegex(AssertionError, 'changed Auth state'):
                assert_unchanged(state, dict(state, **{name: 'changed'}))


def admin_header(secret):
    def encode(raw):
        return base64.urlsafe_b64encode(raw).decode().rstrip('=')

    header = encode(b'{"alg":"HS256","typ":"JWT"}')
    claims = encode(json.dumps(dict(role='service_role', exp=int(time.time()) + 300)).encode())
    signature = hmac.digest(secret.encode(), f'{header}.{claims}'.encode(), hashlib.sha256)
    return f'Bearer {header}.{claims}.{encode(signature)}'


@unittest.skipUnless(os.getenv('TONYAI_LOCAL_GOTRUE_REHEARSAL') == '1', 'cached isolated local GoTrue only')
class GoTrueProof(unittest.TestCase):
    docker = pg.LocalRelationalRehearsal.docker
    database = pg.LocalRelationalRehearsal.database
    snapshot = pg.LocalRelationalRehearsal.snapshot

    def start(self, image, *args):
        cid = self.docker(
            'run', '-d', '--rm', '--pull=never', '--network', 'container:' + self.cid, *args, image
        )
        self.addCleanup(self.docker, 'stop', '--timeout', '2', cid)
        return cid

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
            POSTGRES,
        )
        self.addCleanup(self.docker, 'stop', '--timeout', '2', self.cid)
        self.docker(
            'exec',
            self.cid,
            'sh',
            '-ec',
            'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -U postgres; do sleep 0.2; done',
        )
        self.client = self.start(CLIENT, '-i')
        self.database(
            'postgres',
            """CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role;
                                     CREATE ROLE auth_admin LOGIN;
                                     ALTER ROLE auth_admin SET search_path=auth;
                                     CREATE DATABASE base;""",
        )
        files = sorted((pg.ROOT / 'packages/db/prisma/migrations').glob('*/migration.sql'))
        self.database('base', '\n'.join('BEGIN;\n' + f.read_text() + '\nCOMMIT;' for f in files))
        ledger = pg._provider_fixture().split('CREATE TABLE public._prisma_migrations', 1)[1]
        self.database(
            'base',
            # Replace the synthetic NULL callback with the provider JWT subject projection.
            "CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS "
            "$$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$; "
            'ALTER SCHEMA auth OWNER TO auth_admin; ALTER FUNCTION auth.uid() OWNER TO auth_admin; '
            'CREATE TABLE public._prisma_migrations' + ledger,
        )
        self.database('postgres', 'CREATE DATABASE source TEMPLATE base; CREATE DATABASE dest TEMPLATE base;')
        # Only the disposable target uses this proof. No production DDL or
        # hosted Auth setting is emitted by the release command.
        restricted = self._testMethodName in ('test_restricted_provider', 'test_local_gotrue')
        self.suppress_direct_mail = not restricted and self._testMethodName != 'test_unprotected_mail_control'
        self.discard = self._testMethodName == 'test_discard_mutates_recovery'
        if self.suppress_direct_mail:
            self.database(
                'dest',
                """
                CREATE SCHEMA fixture_hooks;
                REVOKE ALL ON SCHEMA fixture_hooks FROM PUBLIC;
                GRANT USAGE ON SCHEMA fixture_hooks TO auth_admin;
                CREATE FUNCTION fixture_hooks.no_direct_mail(event jsonb) RETURNS jsonb
                LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
                  SELECT '{"error":{"http_code":403,"message":"Direct provider mail disabled"}}'::jsonb
                $$;
                REVOKE ALL ON FUNCTION fixture_hooks.no_direct_mail(jsonb) FROM PUBLIC, anon, authenticated, service_role;
                GRANT EXECUTE ON FUNCTION fixture_hooks.no_direct_mail(jsonb) TO auth_admin;
            """,
            )
            if self.discard:
                self.database('dest', """
                    CREATE OR REPLACE FUNCTION fixture_hooks.no_direct_mail(event jsonb) RETURNS jsonb
                    LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
                      SELECT '{}'::jsonb
                    $$;
                """)
            self.assertEqual(self.database('dest', """
                SELECT bool_and(has_function_privilege(rolname, p.oid, 'EXECUTE') = (rolname='auth_admin')
                     AND has_schema_privilege(rolname, 'fixture_hooks', 'USAGE') = (rolname='auth_admin')
                     AND NOT p.prosecdef AND p.proowner='postgres'::regrole
                     AND p.proconfig=ARRAY['search_path=pg_catalog'])
                  FROM pg_roles CROSS JOIN pg_proc p
                 WHERE p.oid='fixture_hooks.no_direct_mail(jsonb)'::regprocedure
                   AND rolname IN ('auth_admin','anon','authenticated','service_role');
            """), 't')
            if not self.discard:
                result = self.database('dest', """
                    SET ROLE auth_admin;
                    SELECT fixture_hooks.no_direct_mail('{"action":"unexpected"}'::jsonb);
                """)
                self.assertTrue(json.loads(result) == {'error': {
                    'http_code': 403, 'message': 'Direct provider mail disabled',
                }}, 'Unexpected action must be denied')
        # Local sink only. Count connections and completed deliveries without
        # writing any address, token, link or message to the test output.
        self.docker(
            'exec',
            '-d',
            self.client,
            'node',
            '-e',
            r"""
          const fs = require('fs'), net = require('net'), readline = require('readline');
          fs.writeFileSync('/tmp/attempts', '');
          net.createServer(s => {
            const send = x => s.write(x + '\r\n');
            fs.appendFileSync('/tmp/attempts', 'C');
            let data = false;
            send('220 localhost test');
            readline.createInterface({input:s}).on('line', line => {
              if (data) {
                if (line === '.') {
                  fs.appendFileSync('/tmp/attempts', 'M');
                  data = false;
                  send('250 discarded');
                }
              } else if (/^DATA$/i.test(line)) {
                data = true;
                send('354 continue');
              } else if (/^QUIT$/i.test(line)) {
                send('221 goodbye');
                s.end();
              } else send('250 localhost');
            });
          }).listen(2525, '127.0.0.1');
        """,
        )
        self.headers = {}
        self.keys = {}
        for name, port in [('source', 9999), ('dest', 9998)]:
            hook = 'no_direct_mail' if name == 'dest' and self.suppress_direct_mail else None
            self.start_auth(name, port, hook, email_enabled=not (restricted and name == 'dest'))

    def start_auth(self, name, port, hook, enabled=True, *, email_enabled=True):
        secret = self.keys.setdefault(name, secrets.token_hex(32))
        self.headers[port] = admin_header(secret)
        hooks = []
        if hook:
            hooks = [
                '-e',
                f'GOTRUE_HOOK_SEND_EMAIL_ENABLED={str(enabled).lower()}',
                '-e',
                f'GOTRUE_HOOK_SEND_EMAIL_URI=pg-functions://postgres/fixture_hooks/{hook}',
            ]
        self.start(
            IMAGE,
            *hooks,
            '-e',
            f'GOTRUE_API_PORT={port}',
            '-e',
            'GOTRUE_API_HOST=127.0.0.1',
            '-e',
            f'API_EXTERNAL_URL=http://127.0.0.1:{port}',
            '-e',
            f'GOTRUE_SITE_URL=http://127.0.0.1:{port}',
            '-e',
            'GOTRUE_DB_DRIVER=postgres',
            '-e',
            f'GOTRUE_DB_DATABASE_URL=postgres://auth_admin@127.0.0.1:5432/{name}?sslmode=disable',
            '-e',
            'GOTRUE_DISABLE_SIGNUP=true',
            '-e',
            'GOTRUE_SMTP_HOST=127.0.0.1',
            '-e',
            'GOTRUE_SMTP_PORT=2525',
            '-e',
            'GOTRUE_SMTP_ADMIN_EMAIL=sender@example.invalid',
            '-e',
            f'GOTRUE_EXTERNAL_EMAIL_ENABLED={str(email_enabled).lower()}',
            '-e',
            'GOTRUE_MAILER_AUTOCONFIRM=true',
            '-e',
            'GOTRUE_JWT_SECRET=' + secret,
            '-e',
            'GOTRUE_JWT_AUD=authenticated',
            '-e',
            'GOTRUE_JWT_ADMIN_ROLES=service_role',
        )
        for _ in range(12):
            if self.request(port, '/health', None)[0] == 200:
                break
            time.sleep(0.2)
        else:
            self.fail('Isolated GoTrue startup failed.')

    def test_restricted_provider(self):
        # The production switch must never become a new default for QA.
        from auth_settings import managed_auth_settings, validate_auth_settings

        self.assertIs(managed_auth_settings('https://qa.example.invalid')['external_email_enabled'], True)
        credentials = dict(email=EMAIL, password=secrets.token_hex(24))
        status, user = self.request(9998, '/admin/users', dict(credentials, email_confirm=True), True)
        self.assertEqual(status, 200)
        status, qa = self.request(9999, '/settings', None)
        self.assertEqual(status, 200)
        validate_auth_settings(qa)
        status, closed = self.request(9998, '/settings', None)
        self.assertEqual(status, 200)
        self.assertIs(closed['disable_signup'], True)
        self.assertIs(closed['external']['email'], False)
        self.assertTrue(all(value is False for value in closed['external'].values()))
        self.assertIs(closed['saml_enabled'], False)
        self.assertIs(closed.get('passkeys_enabled', False), False)
        for path, body in [
            ('/token?grant_type=password', credentials),
            ('/signup', credentials),
            ('/otp', dict(email=EMAIL, create_user=False)),
            ('/magiclink', dict(email=EMAIL)),
            ('/recover', dict(email=EMAIL)),
            ('/resend', dict(email=EMAIL, type='signup')),
        ]:
            with self.subTest(path=path):
                status, response = self.request(9998, path, body)
                self.assertIn(status, (400, 403, 422))
                self.assertFalse('access_token' in response)
        self.assertEqual(self.docker('exec', self.client, 'cat', '/tmp/attempts'), '')
        self.assertEqual(self.database('dest', """
            SELECT (SELECT count(*) FROM auth.sessions) + (SELECT count(*) FROM auth.refresh_tokens)
                 + (SELECT count(*) FROM auth.one_time_tokens) + (SELECT count(*) FROM auth.flow_state)
                 + (SELECT count(*) FROM auth.users WHERE last_sign_in_at IS NOT NULL
                    OR nullif(recovery_token,'') IS NOT NULL OR nullif(confirmation_token,'') IS NOT NULL);
        """), '0')
        # Separate owner-issued session for an isolated synthetic containment probe.
        fixture = dict(email='probe@example.invalid', email_confirm=True)
        status, created = self.request(9998, '/admin/users', fixture, True)
        self.assertEqual(status, 200)
        status, link = self.request(9998, '/admin/generate_link', dict(type='recovery', email=fixture['email']), True)
        self.assertEqual(status, 200)
        status, probe = self.request(9998, '/verify', dict(type='recovery', token_hash=link['hashed_token']))
        self.assertEqual(status, 200)
        self.assertTrue(probe['user']['id'] == created['id'] != user['id'])
        self.assertEqual(self.request(9998, '/logout', None, token=probe['access_token'], method='POST')[0], 204)
        self.assertIn(self.request(9998, '/admin/users/' + created['id'], None, True, method='DELETE')[0],
                      (200, 204))
        self.assertEqual(self.database('dest', """
            SELECT (SELECT count(*) FROM auth.users) = 1 AND NOT EXISTS (SELECT FROM auth.sessions)
                AND NOT EXISTS (SELECT FROM auth.refresh_tokens) AND NOT EXISTS (SELECT FROM auth.one_time_tokens);
        """), 't')
        self.assertEqual(self.docker('exec', self.client, 'cat', '/tmp/attempts'), '')
        self.start_auth('dest', 9997, None)
        status, settings = self.request(9997, '/settings', None)
        self.assertEqual(status, 200)
        validate_auth_settings(settings)
        self.assertTrue(self.request(9999, '/settings', None) == [200, qa])
        status, login = self.request(9997, '/token?grant_type=password', credentials)
        self.assertEqual(status, 200)
        self.assertTrue(login['user']['id'] == user['id'])
        self.assertEqual(self.request(9997, '/recover', dict(email=EMAIL))[0], 200)
        self.assertEqual(self.docker('exec', self.client, 'cat', '/tmp/attempts'), 'CM')

    def request(self, port, path, body, admin=False, token=None, method=None):
        headers = {'Content-Type': 'application/json'}
        if admin:
            headers['Authorization'] = self.headers[port]
        if token:
            headers['Authorization'] = 'Bearer ' + token
        script = """const req = JSON.parse(require('fs').readFileSync(0,'utf8'));
          fetch('http://127.0.0.1:'+req.port+req.path,{method:req.method||(req.body?'POST':'GET'),headers:req.headers,
            redirect:'error',body:req.body?JSON.stringify(req.body):undefined})
            .then(async r=>console.log(JSON.stringify([r.status,r.status===204?{}:await r.json()])))
            .catch(()=>console.log('[0,{}]'));"""
        return json.loads(
            self.docker(
                'exec',
                '-i',
                self.client,
                'node',
                '-e',
                script,
                sql=json.dumps(dict(port=port, path=path, body=body, headers=headers, method=method)),
            )
        )

    def test_local_gotrue(self):
        old = secrets.token_hex(16)
        for email in [EMAIL, DISABLED]:
            status, user = self.request(
                9999,
                '/admin/users',
                dict(email=email, password=old, email_confirm=True, role='authenticated'),
                True,
            )
            self.assertEqual(status, 200)
        status, tokens = self.request(9999, '/token?grant_type=password', dict(email=EMAIL, password=old))
        self.assertEqual(status, 200)
        status, link = self.request(9999, '/admin/generate_link', dict(type='recovery', email=EMAIL), True)
        self.assertEqual(status, 200)
        self.database(
            'source',
            """
        INSERT INTO public.organisations (id,legal_name,country,geography_code,updated_at)
        VALUES ('20000000-0000-4000-8000-000000000001','Isolated test','TR','TR',now());
        INSERT INTO public.profiles (id,email,full_name,role,organisation_id,updated_at,disabled_at)
        SELECT id,email,'Fixture','standard_user','20000000-0000-4000-8000-000000000001',now(),
               CASE WHEN email='disabled@example.invalid' THEN now() END FROM auth.users;
        UPDATE auth.users SET banned_until=now()+interval '1 year' WHERE email='disabled@example.invalid';
        INSERT INTO public.subsidiaries (id,organisation_id,legal_name,geography_code,node_type,updated_at)
        SELECT '30000000-0000-4000-8000-000000000001',id,'Holding','TR','holding',now() FROM organisations;
        INSERT INTO public.user_subsidiary_access(user_id,subsidiary_id,organisation_id,role,categories)
        SELECT id,'30000000-0000-4000-8000-000000000001',organisation_id,role,ARRAY['Electricity'] FROM profiles;
        INSERT INTO public.organisations (id,legal_name,country,geography_code,updated_at)
        VALUES ('20000000-0000-4000-8000-000000000002','Denied tenant','TR','TR',now());
        INSERT INTO public.subsidiaries (id,organisation_id,legal_name,geography_code,node_type,updated_at)
        VALUES ('30000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000002',
                'Other','TR','holding',now());
        INSERT INTO public.organisation_memberships
            (profile_id,organisation_id,role,accepted_at,acceptance,removed_at,removed_by)
        SELECT id,'20000000-0000-4000-8000-000000000002',role,now(),'direct',now(),id
          FROM profiles WHERE disabled_at IS NULL;""",
        )
        inventory = self.database('source', "select tablename from pg_tables where schemaname='auth';")
        self.assertEqual(set(inventory.splitlines()) - rel.PROVIDER['auth'], set())
        source = self.snapshot('source')
        # Commit succeeded but the reply was lost. Resume must only read the same rows.
        from test_production_transfer import rehearsal_copy
        rehearsal_copy(self, source)
        rel.reconcile(source, self.snapshot('dest'))
        self.assertTrue(source['credentials'])
        uid = tokens['user']['id']
        self.assertIn(self.request(9998, '/user', None, token=tokens['access_token'])[0], (401, 403))
        self.assertEqual(
            self.request(
                9998, '/token?grant_type=refresh_token', dict(refresh_token=tokens['refresh_token'])
            )[0],
            400,
        )
        check = dict(type='recovery', token_hash=link['hashed_token'])
        self.assertIn(self.request(9998, '/verify', check)[0], (400, 403))
        code = self.request(9998, '/token?grant_type=password', dict(email=EMAIL, password=old))[0]
        self.assertIn(code, (400, 403, 422))
        self.assertEqual(self.docker('exec', self.client, 'cat', '/tmp/attempts'), '')
        self.start_auth('dest', 9997, None)
        self.assertEqual(self.docker('exec', self.client, 'cat', '/tmp/attempts'), '')
        status, original = self.request(9997, '/token?grant_type=password', dict(email=EMAIL, password=old))
        self.assertEqual(status, 200)
        self.assertTrue(original['user']['id'] == uid)
        self.assertIn(self.request(9997, '/user', None, token=tokens['access_token'])[0], (401, 403))
        self.assertEqual(self.request(9997, '/token?grant_type=refresh_token',
                                      dict(refresh_token=tokens['refresh_token']))[0], 400)
        self.assertIn(self.request(9997, '/verify', check)[0], (400, 403))
        self.assertIn(self.request(9997, '/token?grant_type=password', dict(email=DISABLED, password=old))[0],
                      (400, 403))
        for database in ('source', 'dest'):
            self.assertEqual(self.database(database, f"""
                SELECT count(*) FROM public.organisation_memberships WHERE profile_id='{uid}'
                  AND organisation_id='20000000-0000-4000-8000-000000000002'
                  AND removed_at IS NOT NULL AND accepted_at IS NOT NULL AND removed_by='{uid}';
            """), '1')
            for subject, expected in ((uid, '1|0'), (user['id'], '0|0')):
                self.assertEqual(self.database(database, f"""
                    BEGIN;
                    SET LOCAL request.jwt.claim.sub='{subject}';
                    SELECT count(*) FILTER (WHERE p.organisation_id='20000000-0000-4000-8000-000000000001'
                              AND a.subsidiary_id='30000000-0000-4000-8000-000000000001'
                              AND a.categories=ARRAY['Electricity']::text[] AND p.role='standard_user'),
                           count(*) FILTER (WHERE p.organisation_id='20000000-0000-4000-8000-000000000002')
                      FROM public.tenant_principal() p LEFT JOIN public.user_subsidiary_access a
                        ON a.user_id=p.id AND a.organisation_id=p.organisation_id;
                    SET LOCAL ROLE authenticated;
                    SELECT count(*) FILTER (WHERE id='30000000-0000-4000-8000-000000000001'),
                           count(*) FILTER (WHERE id='30000000-0000-4000-8000-000000000002')
                      FROM public.subsidiaries;
                    ROLLBACK;
                """), expected + '\n' + expected)
        status, new = self.request(9997, '/admin/generate_link', dict(type='recovery', email=EMAIL), True)
        self.assertEqual(status, 200)
        status, fresh = self.request(9997, '/verify', dict(type='recovery', token_hash=new['hashed_token']))
        self.assertEqual(status, 200)
        self.assertTrue(fresh['user']['id'] == uid, 'Unexpected recovered identity')
        self.assertEqual(self.request(9997, '/user', None, token=fresh['access_token'])[0], 200)

        replay = self.request(9997, '/verify', dict(type='recovery', token_hash=new['hashed_token']))
        self.assertIn(replay[0], (400, 403))
        self.assertFalse('access_token' in replay[1], 'Replay issued access')
        password = secrets.token_hex(24)
        self.assertEqual(self.request(9997, '/user', dict(password=password),
                                      token=fresh['access_token'], method='PUT')[0], 200)
        status, login = self.request(9997, '/token?grant_type=password', dict(email=EMAIL, password=password))
        self.assertEqual(status, 200)
        self.assertTrue(login['user']['id'] == uid, 'Unexpected login identity')
        self.assertEqual(self.request(9999, '/token?grant_type=password', dict(email=EMAIL, password=old))[0], 200)
        self.assertEqual(self.request(9999, '/token?grant_type=password', dict(email=EMAIL, password=password))[0], 400)
        self.assertEqual(self.request(9997, '/token?grant_type=password', dict(email=EMAIL, password=old))[0], 400)
        self.assertEqual(self.docker('exec', self.client, 'cat', '/tmp/attempts'), '')


@unittest.skipUnless(os.getenv('TONYAI_LOCAL_GOTRUE_REHEARSAL') == '1', 'historical hook experiment only')
class HistoricalHookProof(unittest.TestCase):
    docker = GoTrueProof.docker
    database = GoTrueProof.database
    snapshot = GoTrueProof.snapshot
    start = GoTrueProof.start
    setUp = GoTrueProof.setUp
    start_auth = GoTrueProof.start_auth
    request = GoTrueProof.request

    def test_unprotected_mail_control(self):
        # Characterize this cached provider without suppression. This is an
        # unsafe control, never evidence that the unprotected setup qualifies.
        self.exercise_held_mail()

    def test_held_mail_suppression(self):
        self.exercise_held_mail()

    def test_discard_mutates_recovery(self):
        self.exercise_held_mail()

    def test_separate_verification(self):
        self.exercise_held_mail(verification=True)

    def test_hook_faults(self):
        self.exercise_held_mail(faults=True)

    def test_hook_configuration(self):
        self.exercise_held_mail(configuration=True)

    def compare_ingress(self, path, params, direct, mediated):
        # A local pre-lookup denial is a counterexample: even a uniform
        # response there leaves the original provider endpoint reachable.
        script = r"""
          const {path, bodies} = JSON.parse(require('fs').readFileSync(0, 'utf8'));
          const server = require('http').createServer((req, res) => {
            req.resume();
            res.sendDate = false;
            res.writeHead(403, {'content-type':'application/json'});
            res.end('{"error":"unsupported"}');
          });
          async function probe(port, body) {
            const start = process.hrtime.bigint();
            const r = await fetch('http://127.0.0.1:'+port+path, {
              method:'POST', redirect:'manual', headers:{'content-type':'application/json'},
              body:JSON.stringify(body), signal:AbortSignal.timeout(10000)
            });
            const raw = Buffer.from(await r.arrayBuffer());
            const us = Number((process.hrtime.bigint()-start)/1000n);
            const headers = [...r.headers].filter(([k]) => !['date','x-request-id'].includes(k));
            const quota = headers.filter(([k]) => /rate.?limit|retry-after/.test(k));
            return {status:r.status, raw, us, headers, quota,
                    unsafe:r.headers.has('set-cookie') || r.headers.has('location') ||
                           /access_token|refresh_token|token_hash/.test(raw.toString())};
          }
          server.listen(0,'127.0.0.1',async () => {
            try {
              const samples = [];
              for (const [i,body] of bodies.entries()) {
                samples.push(await probe(i<2 ? server.address().port : 9998,body));
              }
              const [a,b,c,d] = samples;
              const same = (x,y) => JSON.stringify(x)===JSON.stringify(y);
              // Return only comparisons. Never print headers, payloads or credentials.
              console.log(JSON.stringify({
                statuses:samples.map(r=>r.status), unsafe:samples.some(r=>r.unsafe),
                mediated:a.raw.equals(b.raw) && same(a.headers,b.headers),
                directBody:c.raw.equals(d.raw), directHeaders:same(c.headers,d.headers),
                quota:same(a.quota,b.quota) && same(c.quota,d.quota),
                elapsed:samples.map(r=>r.us)
              }));
            } finally { server.close(); server.closeAllConnections(); }
          });
        """
        addresses = [mediated, secrets.token_hex(16) + '@example.invalid',
                     direct, secrets.token_hex(16) + '@example.invalid']
        data = dict(path=path, bodies=[dict(email=email, **params) for email in addresses])
        result = json.loads(self.docker('exec', '-i', self.client, 'node', '-e', script, sql=json.dumps(data)))
        self.assertEqual(result['statuses'], [403, 403, 403, 422 if path in ('/otp', '/magiclink') else 200])
        self.assertFalse(result['unsafe'], 'Unexpected redirect, cookie or credential')
        self.assertTrue(result['mediated'], 'Mediated denial varies by identity')
        self.assertFalse(result['directBody'], 'Expected selective direct provider responses')
        self.assertFalse(result['directHeaders'], 'Expected differing direct response headers')
        self.assertTrue(result['quota'], 'Unmatched quota or retry headers')
        # Single pairs characterize the transport only. No timing equivalence verdict.
        self.assertEqual(len(result['elapsed']), 4)
        self.assertTrue(all(type(t) is int and t > 0 for t in result['elapsed']), 'Missing timing')

    def break_hook(self, fault):
        # Disposable target only. Restore execution before testing the next fault.
        sql = 'GRANT EXECUTE ON FUNCTION fixture_hooks.no_direct_mail(jsonb) TO auth_admin;'
        if fault == 'permission':
            sql = 'REVOKE EXECUTE ON FUNCTION fixture_hooks.no_direct_mail(jsonb) FROM auth_admin;'
        else:
            body = {
                'timeout': "PERFORM pg_sleep(7); RETURN '{}'::jsonb;",
                'failure': "RAISE EXCEPTION 'synthetic failure';",
                'malformed': "RETURN '[]'::jsonb;",
            }[fault]
            sql += f"""
                CREATE OR REPLACE FUNCTION fixture_hooks.no_direct_mail(event jsonb) RETURNS jsonb
                LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
                BEGIN {body} END;
                $$;
            """
        self.database('dest', sql)

    def exercise_held_mail(self, verification=False, faults=False, configuration=False):
        # Do not reuse accounts. A previous generate_link changes the provider
        # cooldown and can hide an SMTP send on an otherwise identical call.
        cases = [
            ('/otp', {'create_user': False}, 'magiclink'),
            ('/magiclink', {}, 'magiclink'),
            ('/recover', {}, 'recovery'),
            ('/resend', {'type': 'signup'}, 'signup'),
            ('/admin/generate_link', {'type': 'invite'}, 'invite'),
        ]
        if faults:
            cases = [(fault, {}, 'recovery') for fault in ('permission', 'failure', 'timeout', 'malformed')]
        elif configuration:
            cases = [(name, {}, 'recovery') for name in (
                'installed', 'disabled', 'misdirected', 'invalid', 'unexpected', 'fallback', 'drift', 'control',
            )]
        elif self.discard:
            cases = [cases[2]]
        elif not verification:
            cases = cases[:-1]
        old = secrets.token_hex(16)
        accounts = {}
        compare = self.suppress_direct_mail and not (self.discard or verification or faults or configuration)
        fixtures = list(cases)
        if compare:
            for prefix in ('direct', 'mediated'):
                fixtures.extend((prefix + path, params, kind) for path, params, kind in cases)
        for i, (path, _, kind) in enumerate(fixtures):
            email = f'held{i}-{secrets.token_hex(8)}@example.invalid'
            status, user = self.request(
                9999,
                '/admin/users',
                dict(
                    email=email,
                    password=old,
                    email_confirm=kind not in ('signup', 'invite'),
                    role='authenticated',
                ),
                True,
            )
            self.assertEqual(status, 200)
            accounts[path] = (email, user['id'])
        self.database(
            'source',
            """
            INSERT INTO public.organisations (id,legal_name,country,geography_code,updated_at)
            VALUES ('20000000-0000-4000-8000-000000000001','Isolated test','TR','TR',now());
            INSERT INTO public.profiles (id,email,full_name,role,organisation_id,updated_at)
            SELECT id,email,'Fixture','standard_user','20000000-0000-4000-8000-000000000001',now()
              FROM auth.users;""",
        )
        source = self.snapshot('source')
        rel.restore(source, self.snapshot('dest'), lambda sql: self.database('dest', sql))
        rel.reconcile(source, self.snapshot('dest'))
        # Standalone historical hook experiment, outside the release path.
        self.database('dest', "UPDATE auth.users SET banned_until='9999-12-31 00:00:00+00';")

        def attempts():
            return self.docker('exec', self.client, 'cat', '/tmp/attempts')

        def auth_state():
            tables = self.database('dest', "SELECT tablename FROM pg_tables WHERE schemaname='auth';")
            names = set(tables.splitlines())
            self.assertFalse(names - rel.PROVIDER['auth'])
            self.assertTrue({'sessions', 'refresh_tokens', 'users', 'identities', 'flow_state',
                             'one_time_tokens', 'audit_log_entries', 'mfa_factors'} <= names)
            # All table digests see the same PostgreSQL statement snapshot.
            queries = [
                f"SELECT '{table}' AS name, encode(sha256(convert_to("
                "coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text,'[]'),'UTF8')),"
                f"'hex') AS fingerprint FROM auth.{table} t"
                for table in sorted(names)
            ]
            result = self.database('dest', 'SELECT jsonb_object_agg(name,fingerprint) FROM ('
                                   + ' UNION ALL '.join(queries) + ') AS snapshots;')
            state = json.loads(result)
            self.assertEqual(set(state), names)
            return state

        self.assertEqual(attempts(), '')
        if configuration:
            self.check_configuration(accounts, attempts, auth_state)
            return
        for path, params, kind in cases:
            with self.subTest(endpoint=path):
                email, uid = accounts[path]
                if faults:
                    self.break_hook(path)
                    previous = auth_state()
                    status, body = self.request(9998, '/recover', dict(email=email))
                    self.assertEqual(status, 500, 'Hook fault did not fail closed')
                    if path == 'failure':
                        self.assertTrue((body.get('code'), body.get('message')) == ('P0001', 'synthetic failure'),
                                        'Unexpected Postgres hook error')
                    else:
                        message = ('Error unmarshaling JSON output.' if path == 'malformed' else
                                   'Error running hook URI: pg-functions://postgres/fixture_hooks/no_direct_mail')
                        self.assertTrue((body.get('code'), body.get('error_code'), body.get('msg')) ==
                                        (500, 'unexpected_failure', message), 'Unexpected provider hook error')
                    self.assertFalse('access_token' in body, 'Fault issued access')
                    assert_unchanged(previous, auth_state())
                    time.sleep(0.25)
                    assert_unchanged(previous, auth_state())
                    self.assertEqual(attempts(), '')
                    continue
                if verification:
                    status, response = self.request(
                        9998, '/admin/generate_link', dict(type=kind, email=email, password=old), True
                    )
                    if kind in ('recovery', 'magiclink'):
                        self.assertEqual(status, 200, 'A valid synthetic link is required to test verification')
                    if status == 200:
                        code, verified = self.request(
                            9998, '/verify', dict(type=kind, token_hash=response['hashed_token'])
                        )
                        self.assertIn(code, (400, 403))
                        self.assertFalse('access_token' in verified, 'Verification issued access')
                    else:
                        self.assertIn(status, (400, 403, 422))
                    self.assertEqual(attempts(), '')
                    continue

                before = attempts()
                previous = auth_state()
                status, response = self.request(9998, path, dict(email=email, **params))
                self.assertFalse('access_token' in response, 'Public request issued access')
                current = auth_state()
                if self.discard:
                    self.assertEqual(status, 200)
                    for table in ('users', 'one_time_tokens'):
                        self.assertTrue(previous[table] != current[table], 'Discard missed recovery mutation')
                    self.assertEqual(self.database('dest', f"""
                        SELECT recovery_sent_at IS NOT NULL AND EXISTS (
                          SELECT FROM auth.one_time_tokens WHERE user_id='{uid}' AND token_type='recovery_token'
                        ) FROM auth.users WHERE id='{uid}';
                    """), 't')
                elif self.suppress_direct_mail:
                    self.assertEqual(status, 403)
                    self.assertTrue(response.get('error_code') == 'unknown' and
                                    response.get('msg') == 'Direct provider mail disabled',
                                    'Unexpected hook denial message')
                    assert_unchanged(previous, current)
                    unknown, body = self.request(
                        9998, path, dict(email=secrets.token_hex(12) + '@example.invalid', **params)
                    )
                    expected = {
                        '/otp': ('otp_disabled', 'Signups not allowed for otp'),
                        '/magiclink': ('signup_disabled', 'Signups not allowed for this instance'),
                    }.get(path)
                    self.assertEqual(unknown, 422 if expected else 200)
                    if expected:
                        self.assertTrue((body.get('error_code'), body.get('msg')) == expected,
                                        'Unexpected unknown address error')
                    else:
                        self.assertTrue(body == {}, 'Unexpected unknown address body')
                    assert_unchanged(previous, auth_state())
                    self.compare_ingress(path, params, accounts['direct' + path][0], accounts['mediated' + path][0])
                    assert_unchanged(previous, auth_state())
                else:
                    self.assertEqual(status, 200)
                time.sleep(0.25)  # Local synchronous sink only. No hosted window inferred.
                if self.suppress_direct_mail and not self.discard:
                    assert_unchanged(previous, auth_state())
                self.assertEqual(attempts()[len(before):], '' if self.suppress_direct_mail else 'CM')

    def check_configuration(self, accounts, attempts, auth_state):
        # All instances share the same isolated target and loopback SMTP sink.
        # Keep the original function installed even for the disabled instance.
        self.start_auth('dest', 9997, 'no_direct_mail', enabled=False)
        self.database('dest', """
            CREATE FUNCTION fixture_hooks.other(event jsonb) RETURNS jsonb
            LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
              SELECT '{"error":{"http_code":403,"message":"Wrong hook target"}}'::jsonb
            $$;
            REVOKE ALL ON FUNCTION fixture_hooks.other(jsonb) FROM PUBLIC;
            GRANT EXECUTE ON FUNCTION fixture_hooks.other(jsonb) TO auth_admin;
        """)
        self.start_auth('dest', 9996, 'other')
        for name, port in [
            ('installed', 9998), ('disabled', 9997), ('misdirected', 9996),
            ('invalid', 9998), ('unexpected', 9996), ('fallback', 9998), ('drift', 9998), ('control', 9997),
        ]:
            email, uid = accounts[name]
            if name == 'unexpected':
                # GoTrue generates only known actions. Inject a future action at
                # the SQL boundary of a live recovery request, before denial.
                self.database('dest', """
                    CREATE OR REPLACE FUNCTION fixture_hooks.other(event jsonb) RETURNS jsonb
                    LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
                    BEGIN
                      IF event #>> '{email_data,email_action_type}' IS DISTINCT FROM 'recovery' THEN
                        RAISE EXCEPTION 'Expected a recovery event';
                      END IF;
                      RETURN fixture_hooks.no_direct_mail(
                        jsonb_set(event, '{email_data,email_action_type}', '"unexpected"'::jsonb));
                    END;
                    $$;
                """)
            elif name == 'fallback':
                self.break_hook('failure')
            elif name == 'drift':
                # Same URI and enabled setting, different function semantics.
                self.database('dest', """
                    CREATE OR REPLACE FUNCTION fixture_hooks.no_direct_mail(event jsonb) RETURNS jsonb
                    LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
                      SELECT '{}'::jsonb
                    $$;
                """)
            before = attempts()
            previous = auth_state()
            if name == 'invalid':
                status, body = self.request(port, '/resend', dict(email=email, type='unexpected'))
            else:
                status, body = self.request(port, '/recover', dict(email=email))
            self.assertFalse('access_token' in body or 'refresh_token' in body, 'Configuration issued credentials')
            sent = name in ('disabled', 'control')
            if sent or name == 'drift':
                self.assertTrue(status == 200 and body == {}, 'Unexpected recovery success response')
                self.assertEqual(self.database('dest', f"""
                    SELECT recovery_sent_at IS NOT NULL AND EXISTS (
                      SELECT FROM auth.one_time_tokens WHERE user_id='{uid}' AND token_type='recovery_token'
                    ) FROM auth.users WHERE id='{uid}';
                """), 't', 'Missing recovery state')
            elif name == 'invalid':
                self.assertTrue(status == 400 and body.get('error_code') == 'validation_failed' and
                                body.get('msg') == 'Missing one of these types: signup, email_change, sms, phone_change',
                                'Unexpected resend validation')
            elif name == 'fallback':
                self.assertTrue(status == 500 and body.get('code') == 'P0001' and
                                body.get('message') == 'synthetic failure', 'Missing sender failure')
            else:
                reason = 'Wrong hook target' if name == 'misdirected' else 'Direct provider mail disabled'
                self.assertTrue(status == 403 and body.get('error_code') == 'unknown' and body.get('msg') == reason,
                                'Unexpected denial for ' + name)
            current = auth_state()
            if sent or name == 'drift':
                for table in ('users', 'one_time_tokens'):
                    self.assertTrue(current[table] != previous[table], 'Missing mutation for ' + name)
            else:
                assert_unchanged(previous, current)
            time.sleep(0.25)
            assert_unchanged(current, auth_state())
            self.assertEqual(attempts(), before + ('CM' if sent else ''), 'Unexpected SMTP for ' + name)
