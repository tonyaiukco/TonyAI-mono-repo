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
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_qualification_activation as activation
import production_relational as rel
import test_production_relational_postgres as pg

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
            'ALTER SCHEMA auth OWNER TO auth_admin; ALTER FUNCTION auth.uid() OWNER TO auth_admin; '
            'CREATE TABLE public._prisma_migrations' + ledger,
        )
        self.database('postgres', 'CREATE DATABASE source TEMPLATE base; CREATE DATABASE dest TEMPLATE base;')
        # Only the disposable target uses this proof. No production DDL or
        # hosted Auth setting is emitted by the release command.
        self.suppress_direct_mail = self._testMethodName != 'test_unprotected_mail_control'
        if self.suppress_direct_mail:
            self.database(
                'dest',
                """
                CREATE SCHEMA fixture_hooks AUTHORIZATION auth_admin;
                SET ROLE auth_admin;
                CREATE FUNCTION fixture_hooks.no_direct_mail(event jsonb) RETURNS jsonb
                LANGUAGE sql AS $$
                  SELECT '{"error":{"http_code":403,"message":"Direct provider mail disabled"}}'::jsonb
                $$;
                REVOKE ALL ON FUNCTION fixture_hooks.no_direct_mail(jsonb) FROM PUBLIC;
            """,
            )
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
        for name, port in [('source', 9999), ('dest', 9998)]:
            secret = secrets.token_hex(32)
            self.headers[port] = admin_header(secret)
            hooks = []
            if name == 'dest' and self.suppress_direct_mail:
                hooks = [
                    '-e',
                    'GOTRUE_HOOK_SEND_EMAIL_ENABLED=true',
                    '-e',
                    'GOTRUE_HOOK_SEND_EMAIL_URI=pg-functions://postgres/fixture_hooks/no_direct_mail',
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
                'GOTRUE_EXTERNAL_EMAIL_ENABLED=true',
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

    def request(self, port, path, body, admin=False, token=None, method=None):
        headers = {'Content-Type': 'application/json'}
        if admin:
            headers['Authorization'] = self.headers[port]
        if token:
            headers['Authorization'] = 'Bearer ' + token
        script = """const req = JSON.parse(require('fs').readFileSync(0,'utf8'));
          fetch('http://127.0.0.1:'+req.port+req.path,{method:req.method||(req.body?'POST':'GET'),headers:req.headers,
            redirect:'error',body:req.body?JSON.stringify(req.body):undefined})
            .then(async r=>console.log(JSON.stringify([r.status,await r.json()])))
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
               CASE WHEN email='disabled@example.invalid' THEN now() END FROM auth.users;""",
        )
        inventory = self.database('source', "select tablename from pg_tables where schemaname='auth';")
        self.assertEqual(set(inventory.splitlines()) - rel.PROVIDER['auth'], set())
        source = self.snapshot('source')
        dest = self.snapshot('dest')
        rel.restore(source, dest, lambda sql: self.database('dest', sql))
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
        self.assertEqual(code, 400)
        with self.assertRaises(rel.SafeFailure):
            activation._eligible(source, user['id'])
        status, blocked = self.request(
            9998, '/admin/generate_link', dict(type='recovery', email=DISABLED), True
        )
        if status == 200:
            status, _ = self.request(
                9998, '/verify', dict(type='recovery', token_hash=blocked['hashed_token'])
            )
        self.assertIn(status, (400, 403, 422))
        self.assert_held_through_sync(uid, old, EMAIL)
        tx, _ = activation._statements(source, uid, 'f' * 64)
        self.database('dest', tx)
        code = self.request(9998, '/token?grant_type=password', dict(email=EMAIL, password=old))[0]
        self.assertEqual(code, 400)
        self.assertIn(self.request(9998, '/verify', check)[0], (400, 403))
        status, new = self.request(9998, '/admin/generate_link', dict(type='recovery', email=EMAIL), True)
        self.assertEqual(status, 200)
        status, fresh = self.request(9998, '/verify', dict(type='recovery', token_hash=new['hashed_token']))
        self.assertEqual(status, 200)
        self.assertEqual(fresh['user']['id'], uid)
        self.assertEqual(self.request(9998, '/user', None, token=fresh['access_token'])[0], 200)

    def assert_held_through_sync(self, uid, old, email):
        for disabled in (True, False):
            status, account = self.request(9998, '/admin/users/' + uid, None, True)
            self.assertEqual(status, 200)
            # Mirror the app's read-before-write under the per-user lock.
            if datetime.fromisoformat(account['banned_until']) != datetime.fromisoformat(rel.HOLD):
                self.request(
                    9998,
                    '/admin/users/' + uid,
                    dict(ban_duration='876000h' if disabled else 'none', password=secrets.token_hex(32)),
                    True,
                    method='PUT',
                )
            # At HOLD the API's disable and enable are terminal no-ops.
            self.database(
                'dest',
                'UPDATE public.profiles SET disabled_at='
                + ('now()' if disabled else 'NULL')
                + " WHERE id='"
                + uid
                + "';",
            )
            self.assertEqual(
                self.database('dest', "SELECT banned_until FROM auth.users WHERE id='" + uid + "';"), rel.HOLD
            )
            self.assertEqual(
                self.request(9998, '/token?grant_type=password', dict(email=email, password=old))[0], 400
            )

    def test_unprotected_mail_control(self):
        # Characterize this cached provider without suppression. This is an
        # unsafe control, never evidence that the unprotected setup qualifies.
        self.exercise_held_mail()

    def test_held_mail_suppression(self):
        self.exercise_held_mail()

    def exercise_held_mail(self):
        # Do not reuse accounts. A previous generate_link changes the provider
        # cooldown and can hide an SMTP send on an otherwise identical call.
        cases = [
            ('/otp', {'create_user': False}, 'magiclink'),
            ('/magiclink', {}, 'magiclink'),
            ('/recover', {}, 'recovery'),
            ('/resend', {'type': 'signup'}, 'signup'),
            ('/admin/generate_link', {'type': 'invite'}, 'invite'),
        ]
        old = secrets.token_hex(16)
        accounts = {}
        for i, (path, _, kind) in enumerate(cases):
            email = f'held{i}@example.invalid'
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

        def attempts():
            return self.docker('exec', self.client, 'cat', '/tmp/attempts')

        def auth_state():
            # Compare the full provider rows privately, including audit entries.
            return {
                table: self.database(
                    'dest',
                    f"SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text,'[]'),'UTF8')),'hex') FROM auth.{table} t;",
                )
                for table in ('users', 'one_time_tokens', 'flow_state', 'identities', 'audit_log_entries')
            }

        self.assertEqual(attempts(), '')
        for path, params, kind in cases:
            with self.subTest(endpoint=path):
                email, uid = accounts[path]
                if kind == 'recovery':
                    self.assert_held_through_sync(uid, old, email)
                before = attempts()
                protected = self.suppress_direct_mail and kind != 'invite'
                previous = auth_state() if protected else None
                status, response = self.request(9998, path, dict(email=email, **params), kind == 'invite')
                self.assertNotIn('access_token', response)
                self.assertIn(status, (200, 400, 403, 422))
                if kind != 'invite':
                    if self.suppress_direct_mail:
                        self.assertEqual(status, 403, 'The local send hook must deny the public mail request')
                        assert_unchanged(previous, auth_state())
                        unknown, body = self.request(
                            9998, path, dict(email=f'unknown{kind}@example.invalid', **params)
                        )
                        # This is evidence of enumeration, never a qualifying hosted result.
                        self.assertEqual(
                            unknown,
                            422 if path in ('/otp', '/magiclink') else 200,
                            'Unknown address status changed',
                        )
                        self.assertNotIn('access_token', body, 'Unknown address returned a session')
                        assert_unchanged(previous, auth_state())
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
                    self.assertNotIn('access_token', verified)
                else:
                    self.assertIn(status, (400, 403, 422))
                if self.suppress_direct_mail or kind == 'invite':
                    self.assertEqual(attempts()[len(before) :], '', 'HOLD must suppress direct provider mail')
                else:
                    self.assertEqual(attempts()[len(before) :], 'CM', 'Expected a functioning SMTP control')
