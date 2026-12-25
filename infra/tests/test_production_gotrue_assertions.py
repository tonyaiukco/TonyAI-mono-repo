"""Checks that the local GoTrue suite's own assertions refuse a broken result.

No Docker, hosted input or credential: synthetic answers drive the assertion
path of test_production_gotrue.py.
"""

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))


class Assertions(unittest.TestCase):
    def test_provider_assertions(self):
        # Run the same assertion path without starting the Docker test case.
        # Synthetic faults exercise the assertions only, never the provider.
        import test_production_gotrue as local

        def exercise(mode, fault=None):
            harness = local.HistoricalHookProof()
            harness.client = 'synthetic'
            harness.suppress_direct_mail = mode != 'unprotected'
            harness.discard = mode == 'discard'
            markers = ''
            changed = False
            calls = []
            tables = ('sessions', 'refresh_tokens', 'users', 'identities', 'flow_state',
                      'one_time_tokens', 'audit_log_entries', 'mfa_factors')

            def database(name, sql):
                if 'FROM pg_tables' in sql:
                    return '\n'.join(tables)
                if 'recovery_sent_at' in sql:
                    return 't'
                if 'jsonb_object_agg' in sql:
                    return json.dumps({t: changed and t in ('users', 'one_time_tokens') for t in tables})
                return ''

            def request(port, path, payload, *args):
                nonlocal markers, changed
                if port == 9999:
                    return 200, {'id': 'fixture'}
                calls.append(path)
                if mode == 'verification':
                    if path == '/verify':
                        return 403, {'access_token': 'synthetic'} if fault else {}
                    return 200, {'hashed_token': 'synthetic'}
                if mode == 'faults':
                    if len(calls) == 2:
                        return 500, dict(code='P0001', message='synthetic failure')
                    message = ('Error unmarshaling JSON output.' if len(calls) == 4 else
                               'Error running hook URI: pg-functions://postgres/fixture_hooks/no_direct_mail')
                    return 500, dict(code=500, error_code='unexpected_failure', msg='wrong' if fault else message)
                if mode == 'unprotected':
                    markers += 'C' if fault else 'CM'
                    return 200, {}
                if mode == 'discard':
                    changed = not fault
                    return 200, {}
                if len(calls) % 2:
                    return 403, {'error_code': 'unknown', 'msg': 'wrong' if fault is True else 'Direct provider mail disabled'}
                if path == '/otp':
                    return 422, {'error_code': 'otp_disabled', 'msg': 'Signups not allowed for otp'}
                if path == '/magiclink':
                    return 422, {'error_code': 'signup_disabled', 'msg': 'Signups not allowed for this instance'}
                return 200, {}

            harness.request = request
            harness.database = database
            def docker(*args, sql=None):
                if sql is None:
                    return markers
                path = json.loads(sql)['path']
                return json.dumps(dict(statuses=[403, 403, 403, 422 if path in ('/otp', '/magiclink') else 200],
                                       unsafe=False, mediated=fault != 'parity', directBody=False,
                                       directHeaders=False, quota=True, elapsed=[2, 3, 5, 7]))

            harness.docker = docker
            harness.snapshot = lambda name: {}
            harness.assert_held_through_sync = lambda *args: None
            with patch.object(local.rel, 'restore'), patch.object(local.rel, 'reconcile'), patch.object(local.time, 'sleep'):
                harness.exercise_held_mail(verification=mode == 'verification', faults=mode == 'faults')
            return calls

        for mode, count, error in [
            ('unprotected', 4, "'C' != 'CM'"),
            ('deny', 8, 'Unexpected hook denial message'),
            ('discard', 1, 'Discard missed recovery mutation'),
            ('verification', 10, 'Verification issued access'),
            ('faults', 4, 'Unexpected provider hook error'),
        ]:
            with self.subTest(mode=mode):
                self.assertEqual(len(exercise(mode)), count)
                with self.assertRaises(AssertionError) as caught:
                    exercise(mode, True)
                self.assertEqual(str(caught.exception).splitlines()[0].split(' : ')[-1], error)

        with self.assertRaises(AssertionError, msg='Mediated denial varies by identity') as caught:
            exercise('deny', 'parity')
        self.assertEqual(str(caught.exception).split(' : ')[-1], 'Mediated denial varies by identity')

    def test_hook_configuration_assertions(self):
        import test_production_gotrue as local

        routes = {
            'installed': 9998, 'disabled': 9997, 'misdirected': 9996, 'invalid': 9998,
            'unexpected': 9996, 'fallback': 9998, 'drift': 9998, 'control': 9997,
        }
        accounts = {name: (name, 'fixture') for name in routes}

        def exercise(fault=None):
            harness = local.HistoricalHookProof()
            harness.longMessage = False
            harness.start_auth = Mock()
            harness.database = Mock(return_value='t')
            markers = ''
            generation = 0
            calls = []

            def request(port, path, payload):
                nonlocal markers, generation
                name = payload['email']
                calls.append((name, port, path))
                if name in ('disabled', 'control', 'drift'):
                    if name != fault:
                        generation += 1
                    if name != 'drift':
                        markers += 'C' if fault == 'partial' and name == 'disabled' else 'CM'
                    return 200, {}
                if name == 'invalid':
                    self.assertEqual(payload['type'], 'unexpected')
                    return 400, dict(error_code='validation_failed', msg='wrong' if fault == name else
                                     'Missing one of these types: signup, email_change, sms, phone_change')
                if name == 'fallback':
                    if fault == name:
                        markers += 'CM'
                    return 500, dict(code='P0001', message='wrong' if fault == 'failure' else 'synthetic failure')
                message = 'Wrong hook target' if name == 'misdirected' else 'Direct provider mail disabled'
                body = dict(error_code='unknown', msg='wrong' if fault == name else message)
                if fault == 'credential':
                    body['refresh_token'] = 'synthetic'
                return 403, body

            harness.request = request
            with patch.object(local.time, 'sleep'):
                harness.check_configuration(accounts, lambda: markers,
                                            lambda: dict(users=generation, one_time_tokens=generation))
            self.assertEqual(calls, [(name, port, '/resend' if name == 'invalid' else '/recover')
                                     for name, port in routes.items()], 'Configuration route inventory')
            self.assertEqual(harness.start_auth.call_args_list, [
                call('dest', 9997, 'no_direct_mail', enabled=False),
                call('dest', 9996, 'other'),
            ], 'Configuration target inventory')
            injection = """jsonb_set(event, '{email_data,email_action_type}', '"unexpected"'::jsonb)"""
            self.assertTrue(any(injection in call.args[1] for call in harness.database.call_args_list),
                            'Missing unexpected action injection')

        exercise()
        for fault, message in [
            ('partial', 'Unexpected SMTP for disabled'),
            ('misdirected', 'Unexpected denial for misdirected'),
            ('invalid', 'Unexpected resend validation'),
            ('unexpected', 'Unexpected denial for unexpected'),
            ('failure', 'Missing sender failure'),
            ('fallback', 'Unexpected SMTP for fallback'),
            ('drift', 'Missing mutation for drift'),
            ('credential', 'Configuration issued credentials'),
        ]:
            with self.subTest(configuration=fault):
                with self.assertRaises(AssertionError, msg=message) as caught:
                    exercise(fault)
                self.assertEqual(str(caught.exception), message)


if __name__ == '__main__':
    unittest.main()
