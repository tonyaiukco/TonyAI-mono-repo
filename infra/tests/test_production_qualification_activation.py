"""Per-account hold release, with an opt-in, container-only PostgreSQL rehearsal."""

import hashlib
import json
import os
import re
import select
import subprocess
import sys
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import production_qualification_activation as activation
import test_production_qualification as proof
from pooler import SafeFailure
from production_authority import digest

USER = '10000000-0000-4000-8000-000000000001'
MIXED_CASE = 'A0b00000-0000-4000-8000-000000000001'
SIGNED_KEY = -330522801


def customer():
    return {
        'tables': {
            'auth.users': [
                dict(
                    id=USER,
                    email_confirmed_at='confirmed',
                    email='customer@example.invalid',
                    deleted_at=None,
                    banned_until=None,
                )
            ],
            'auth.identities': [dict(user_id=USER)],
            'public.profiles': [dict(id=USER, disabled_at=None, auth_sync_pending_since=None)],
            'public.organisation_memberships': [
                dict(profile_id=USER, organisation_id='org', removed_at=None, accepted_at='accepted')
            ],
            'public.organisations': [dict(id='org', archived_at=None, offboarded_at=None)],
            'public.user_subsidiary_access': [],
            'public.platform_staff': [],
        }
    }


def decision():
    evidence = proof.fixture()
    request = dict(
        target=proof.TARGET,
        user_id=USER,
        qualification_sha256=digest(evidence),
        **proof.yes(
            'opening_completed credentials_excluded qa_session_denied old_links_denied '
            'fresh_identity_confirmed sealed_source_verified'
        ),
    )
    owner = SimpleNamespace(
        ref=proof.REF,
        verified=True,
        confirm=Mock(),
        policy=dict(qa_project_ref='q' * 20, registry_name=proof.REGISTRY, vault_name=proof.VAULT),
        journal=dict(signing_key_id='signing'),
        review=dict(default_domain=proof.DOMAIN, activation_sha256=digest(request)),
    )
    return owner, evidence, request


class ActivationTests(unittest.TestCase):
    def setUp(self):
        self.owner, self.evidence, self.request = decision()
        self.source = customer()
        self.writer = Mock(return_value={'activated': True})
        self.reader = Mock(return_value={'verified': True})

    def perform(self):
        with patch.object(activation, 'validate_source'):
            return activation.activate(
                self.owner,
                self.source,
                self.evidence,
                self.request,
                execute=self.writer,
                readback=self.reader,
            )

    def test_api_hold_contract_without_node_dependencies(self):
        # Infrastructure CI runs before installing JavaScript dependencies.
        # Vitest exercises the same three behavioral changes in the API job.
        users = Path(__file__).resolve().parents[2] / 'apps/api/src/users'
        api_suite = (users / 'production-hold.spec.ts').read_text()
        self.assertIn("read('production_relational.py')", api_suite, 'API HOLD test missing')
        self.assertIn(
            "read('production_qualification_activation.py')", api_suite, 'API activation test missing'
        )
        admin = (users / 'auth-admin.service.ts').read_text()
        delivery = (users / 'invitation-delivery.service.ts').read_text()
        self.assertIn('error || data.user?.id !== profileId', admin, 'provider identity binding missing')
        self.assertIn('return instant === Date.parse(AUTH_HOLD)', admin, 'ordinary ban confused with HOLD')
        before = delivery.split('const attemptAt = new Date()')[0]
        self.assertIn(
            "if (await this.authAdmin.isHeld(profileId)) return { delivered: false, skipped: 'held' }",
            before,
            'delivery can overwrite HOLD',
        )
        self.assertIn(
            "return { delivered: false, step: 'auth', code: 'auth_unavailable' }",
            before,
            'provider failure writes to generation',
        )

    def test_sync_pending_never_releases(self):
        self.source['tables']['public.profiles'][0]['auth_sync_pending_since'] = '2026-01-01'
        with self.assertRaisesRegex(SafeFailure, 'eligible confirmed customer profile'):
            self.perform()
        self.writer.assert_not_called()

    def test_api_hold_and_signed_lock_contract(self):
        users = Path(__file__).resolve().parents[2] / 'apps/api/src/users'
        contract = (users / 'auth-hold.ts').read_text()
        match = re.search(r"export const AUTH_HOLD = '([^']+)';", contract)
        self.assertIsNotNone(match)
        self.assertEqual(datetime.fromisoformat(match[1]), datetime.fromisoformat(activation.HOLD))
        ns = re.search(r'export const AUTH_SYNC_LOCK_NAMESPACE = (0x[0-9a-fA-F]+);', contract)
        self.assertIsNotNone(ns)
        self.assertEqual(int(ns[1], 16), activation.AUTH_SYNC_LOCK_NAMESPACE)
        self.assertEqual(activation.AUTH_SYNC_LOCK_NAMESPACE, 0x54415553)
        # Require signed int32, canonical UUID spelling and the first four bytes.
        derivation = re.search(
            r"return createHash\('([^']+)'\)\.update\(profileId\.toLowerCase\(\)\)"
            r'\.digest\(\)\.readInt32BE\(0\);',
            contract,
        )
        self.assertIsNotNone(derivation)
        vectors = (users / 'production-hold.spec.ts').read_text()
        self.assertIn(f"const mixedCaseId = '{MIXED_CASE}'", vectors)
        self.assertIn(f'const signedKey = {SIGNED_KEY}', vectors)
        for uid in (MIXED_CASE, MIXED_CASE.lower()):
            hashed = hashlib.new(derivation[1], uid.lower().encode()).digest()
            self.assertEqual(int.from_bytes(hashed[:4], 'big', signed=True), SIGNED_KEY)
            self.assertEqual(activation.auth_sync_lock_key(uid), SIGNED_KEY)

    def test_exact_hold_only_and_no_email_in_sql_or_confirmation(self):
        self.assertTrue(self.perform()['verified'])
        self.assertEqual(self.owner.confirm.call_count, 2)
        query = self.writer.call_args.args[0]
        lock = f'pg_try_advisory_xact_lock({0x54415553}::int4,1466898562::int4)'
        self.assertTrue(query.startswith('BEGIN ISOLATION LEVEL READ COMMITTED;'))
        self.assertIn(lock, query)
        self.assertIn('FOR SHARE OF o NOWAIT;', query, 'organisation lock missing')
        self.assertIn(
            'u.is_super_admin IS NOT TRUE AND u.phone IS NULL', query, 'missing privileged identity check'
        )
        self.assertIn(
            'o.archived_at IS NOT NULL OR o.offboarded_at IS NOT NULL',
            query,
            'organisation eligibility missing',
        )
        self.assertLess(query.index(lock), query.index('END $activation$;'))
        self.assertLess(query.index('END $activation$;'), query.index('DO $rows$'))
        locks, write = query.split('END $rows$;')
        for table, column in (
            ('auth.users', 'id'),
            ('auth.identities', 'user_id'),
            ('public.profiles', 'id'),
            ('public.organisation_memberships', 'profile_id'),
            ('public.user_subsidiary_access', 'user_id'),
        ):
            self.assertIn(
                f"FROM {table} WHERE {column}='{USER}' FOR UPDATE NOWAIT", locks.split('DO $rows$')[1]
            )
        self.assertEqual(write.count('UPDATE '), 1)
        self.assertIn(f"u.banned_until='{activation.HOLD}'::timestamptz", write)
        self.assertNotIn('customer@example.invalid', query + str(self.owner.confirm.call_args_list))

    def test_full_row_guard_clean_credentials_and_audit_once(self):
        self.source['tables']['public.user_subsidiary_access'] = [dict(user_id=USER, role='standard_user')]
        self.perform()
        self.writer.assert_called_once()
        self.reader.assert_called_once()
        write = self.writer.call_args.args[0].split('UPDATE auth.users AS u')[1]
        self.assertEqual(write.count('EXCEPT ALL'), 10)
        for table in (
            'auth.users',
            'auth.identities',
            'public.profiles',
            'public.organisation_memberships',
            'public.user_subsidiary_access',
        ):
            self.assertIn(f'FROM {table} WHERE ', write)
        readback = self.reader.call_args.args[0]
        for sql in (write, readback):
            for field in (
                'encrypted_password',
                'confirmation_token',
                'recovery_token',
                'email_change_token_current',
                'email_change_token_new',
                'reauthentication_token',
                'phone_change_token',
            ):
                self.assertIn(f"coalesce(u.{field},'')=''", sql)
            for table in ('mfa_factors', 'sessions', 'refresh_tokens', 'one_time_tokens', 'flow_state'):
                self.assertIn(f'NOT EXISTS (SELECT FROM auth.{table} WHERE ', sql)
            self.assertIn('NOT EXISTS (SELECT FROM public.platform_staff', sql)
            self.assertIn('NOT EXISTS (SELECT FROM public.invitation_issuances', sql)
            self.assertIn(f"diff->>'production_activation'='{digest(self.request)}'", sql)
        self.assertIn('AND NOT EXISTS (SELECT FROM public.audit_log WHERE ', write)
        self.assertEqual(write.count('INSERT INTO public.audit_log'), 1)
        self.assertIn('FROM released RETURNING id', write)
        self.assertIn('AND (SELECT count(*) FROM public.audit_log WHERE ', readback)
        self.assertIn(')=1)', readback)

    def test_bad_qualification_pin_refuses_before_any_write(self):
        self.request['qualification_sha256'] = 'b' * 64
        self.owner.review['activation_sha256'] = digest(self.request)
        with self.assertRaisesRegex(SafeFailure, 'activation qualification digest'):
            self.perform()
        self.writer.assert_not_called()
        self.owner.confirm.assert_not_called()

    def test_activation_denied_or_unverified_never_retries(self):
        self.writer.return_value = dict(activated=False)
        with self.assertRaisesRegex(SafeFailure, 'activation blocked or previously completed'):
            self.perform()
        self.writer.assert_called_once()
        self.reader.assert_not_called()
        self.writer.reset_mock()
        self.writer.return_value = dict(activated=True)
        self.reader.return_value = dict(verified=False)
        with self.assertRaisesRegex(SafeFailure, 'activation readback'):
            self.perform()
        self.writer.assert_called_once()
        self.reader.assert_called_once()

    def test_stale_decision_and_approval_denial_never_write(self):
        self.owner.review['activation_sha256'] = 'a' * 64
        with self.assertRaisesRegex(SafeFailure, 'activation decision digest'):
            self.perform()
        self.owner.review['activation_sha256'] = digest(self.request)
        self.owner.confirm.side_effect = SafeFailure('approval refused')
        with self.assertRaisesRegex(SafeFailure, 'approval refused'):
            self.perform()
        self.writer.assert_not_called()

    def test_independent_gates(self):
        for name in (
            'opening_completed',
            'credentials_excluded',
            'qa_session_denied',
            'old_links_denied',
            'fresh_identity_confirmed',
            'sealed_source_verified',
        ):
            self.owner, self.evidence, self.request = decision()
            self.request[name] = False
            self.owner.review['activation_sha256'] = digest(self.request)
            with self.subTest(name=name), self.assertRaisesRegex(SafeFailure, name):
                self.perform()
        self.writer.assert_not_called()

    def test_existing_restrictions_are_not_lifted(self):
        for table, field, value in [
            ('auth.users', 'email_confirmed_at', None),
            ('auth.users', 'deleted_at', 'now'),
            ('auth.users', 'banned_until', activation.HOLD),
            ('public.profiles', 'disabled_at', 'now'),
            ('public.organisation_memberships', 'removed_at', 'now'),
            ('public.organisation_memberships', 'accepted_at', None),
            ('public.organisations', 'offboarded_at', 'now'),
            ('public.organisations', 'archived_at', 'now'),
        ]:
            self.source = customer()
            self.source['tables'][table][0][field] = value
            reason = {
                'auth.users': 'existing Auth restriction'
                if field == 'banned_until'
                else 'eligible confirmed customer',
                'public.profiles': 'eligible confirmed customer',
                'public.organisation_memberships': 'removed, pending or inactive membership',
                'public.organisations': 'removed, pending or inactive membership',
            }[table]
            with self.subTest(field=field), self.assertRaisesRegex(SafeFailure, reason):
                self.perform()
        self.source = customer()
        self.source['tables']['public.platform_staff'].append({'user_id': USER})
        with self.assertRaisesRegex(SafeFailure, 'eligible confirmed customer'):
            self.perform()
        self.writer.assert_not_called()

    def test_expired_original_ban_is_preserved(self):
        self.source['tables']['auth.users'][0]['banned_until'] = '2000-01-01 00:00:00+00'
        self.perform()
        self.assertIn(
            "SET banned_until='2000-01-01T00:00:00+00:00'::timestamptz", self.writer.call_args.args[0]
        )

    def test_lost_reply_never_retries(self):
        self.writer.side_effect = RuntimeError('sensitive provider details')
        with self.assertRaisesRegex(SafeFailure, 'Activation unverified') as exc:
            self.perform()
        self.assertNotIn('sensitive', str(exc.exception))
        self.writer.assert_called_once()
        self.reader.assert_not_called()

    def assert_conflict(self, pgtest, lock, transaction, reason):
        # A second connection to the disposable database holds the competing
        # lock until the activation attempt returns. No sleeps or host routes.
        with subprocess.Popen(
            [
                'docker',
                '--host',
                pgtest.host,
                'exec',
                '-i',
                pgtest.cid,
                'psql',
                '-XqAt',
                '-v',
                'ON_ERROR_STOP=1',
                '-U',
                'postgres',
                '-d',
                'base',
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env={k: os.environ[k] for k in ('PATH', 'HOME')},
        ) as competing:
            try:
                competing.stdin.write(f"BEGIN; DO $$ BEGIN PERFORM {lock}; END $$; SELECT 'locked';\n")
                competing.stdin.flush()
                self.assertTrue(select.select([competing.stdout], [], [], 10)[0])
                self.assertEqual(competing.stdout.readline().strip(), 'locked')
                with self.assertRaisesRegex(RuntimeError, reason):
                    pgtest.database('base', transaction)
            finally:
                competing.communicate('ROLLBACK;\n', timeout=10)

    @unittest.skipUnless(os.getenv('TONYAI_LOCAL_PG_REHEARSAL') == '1', 'isolated cached PostgreSQL 17')
    def test_disposable_database_activation_and_replay_refusal(self):
        import test_production_relational_postgres as pg

        pgtest = pg.LocalRelationalRehearsal()
        self.addCleanup(pgtest.doCleanups)
        pgtest.setUp()
        # An independent active, synthetic customer fixture in the empty base DB.
        setup = pg.FIXTURE.replace(
            'UPDATE public.organisations SET archived_at=now();',
            'UPDATE public.profiles SET disabled_at=NULL;',
        )
        for table in ('mfa_factors', 'sessions', 'refresh_tokens', 'one_time_tokens', 'flow_state'):
            setup += f'ALTER TABLE auth.{table} ADD COLUMN IF NOT EXISTS user_id uuid;\n'
        pgtest.database('base', setup)
        source = pgtest.snapshot('base')
        pgtest.database(
            'base',
            f"""UPDATE auth.users SET encrypted_password=NULL, recovery_token=NULL,
                        banned_until='{activation.HOLD}';
                        INSERT INTO auth.sessions(user_id) VALUES ('{USER}');""",
        )

        def query(sql):
            return json.loads(pgtest.database('base', sql))

        def release():
            return activation.activate(
                self.owner, source, self.evidence, self.request, execute=query, readback=query
            )

        with self.assertRaisesRegex(SafeFailure, 'activation blocked'):
            release()
        pgtest.database('base', "DELETE FROM auth.sessions WHERE user_id='" + USER + "';")
        pgtest.database('base', "UPDATE auth.users SET encrypted_password='synthetic';")
        with self.assertRaisesRegex(SafeFailure, 'activation blocked'):
            release()
        pgtest.database('base', 'UPDATE auth.users SET encrypted_password=NULL;')
        transaction, _ = activation._statements(source, USER, digest(self.request))
        self.assert_conflict(
            pgtest, f'pg_advisory_xact_lock({0x54415553},1466898562)', transaction, 'Auth sync in progress'
        )
        self.assert_conflict(
            pgtest,
            f"1 FROM public.profiles WHERE id='{USER}' FOR UPDATE",
            transaction,
            'could not obtain lock',
        )
        self.assertEqual(pgtest.database('base', 'SELECT banned_until FROM auth.users;'), activation.HOLD)
        self.assertEqual(
            pgtest.database('base', "SELECT count(*) FROM public.audit_log WHERE action='enable';"), '0'
        )
        self.assertTrue(release()['verified'])
        with self.assertRaisesRegex(SafeFailure, 'activation blocked'):
            release()
        self.assertEqual(
            pgtest.database('base', "SELECT count(*) FROM public.audit_log WHERE action='enable';"), '1'
        )
