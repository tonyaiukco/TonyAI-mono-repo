"""Synthetic observations, no hosted inputs or credentials."""

import hashlib
import itertools
import json
import os
from contextlib import contextmanager
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_suppression as proof
import production_release as release
from production_authority import canonical, digest, save_private
from pooler import SafeFailure


STORES = (
    'users', 'identities', 'one_time_tokens', 'flow_state', 'audit_log_entries',
    'sessions', 'refresh_tokens', 'mfa', 'provider', 'cooldowns', 'invitations',
    'attempts', 'notices', 'queues', 'audit',
)
BINDINGS = (
    'candidate', 'api', 'web', 'project', 'build', 'inventory', 'origins', 'auth',
    'hook', 'grants', 'ingress', 'sender', 'credential_versions', 'review_scope',
    'access', 'observer_plan', 'nonce',
)
# Exact redacted fingerprints cover bytes (including code and message), length,
# headers, cookies, redirect chain, retries and quota. Never hash bearer material.
PARITY = ('body', 'headers', 'cookies', 'redirects', 'retries', 'quota')
INVITER = ('create', 'resend', 'list', 'detail', 'acceptance', 'retry', 'attempts', 'status', 'times', 'errors')
LIFECYCLE = dict(
    audited_release=1, matching_uuid=1, activation_mail=0, fresh_reset=1, minted=1,
    authenticated_sender=1, production_origin=1, received=1, verified=1, password=1,
    login=1, replay=0, prior_link=0, qa_access=0, other_held_changed=0,
)


MATRIX = '2c121798f245d9323e2c3fdc44c020ad08908c76f41b69603d90a9d4177632b4'


class Observations(unittest.TestCase):
    def setUp(self):
        self.tags = itertools.count()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name).resolve() / 'synthetic.json'
        self.now = datetime(2026, 1, 1, 12, tzinfo=timezone.utc)

    def tag(self):
        return f'{next(self.tags):064x}'

    def batch(self, transport, identities, status=403):
        def control():
            return dict(tag=self.tag(), transport=transport, connection=1, data=1, received=1, observed=1)

        cases = {}
        for identity in identities:
            cases[identity] = dict(
                tag=self.tag(), events=dict.fromkeys(proof.EVENTS, 0),
                coverage=['before', 'immediate', 'settled', 'continuous', 'hook', 'provider',
                          'smtp', 'queue', 'inbox', 'cleanup'],
                changed=dict.fromkeys(STORES, [0, 0]),
                response=dict({name: digest(name) for name in PARITY}, status=status, length=0),
                timing=[[self.tag(), self.tag(), 0] for _ in range(32)],
            )
        batch = dict(before=control(), after=control(), cases=cases)
        if identities == ('org-a', 'org-b'):
            batch['inviter'] = {org: dict.fromkeys(INVITER, 'd'*64) for org in identities}
        return batch

    def report(self, matrix_pin=MATRIX):
        inventory = list(proof.matrix())
        scope = dict(dict.fromkeys(BINDINGS, 'b'*64), source_sha='a'*40, helper_sha='b'*40,
                     matrix=matrix_pin, expires='2026-01-01T13:00:00Z')
        life = dict(tag=self.tag(), other=self.tag(), events=LIFECYCLE.copy())
        return dict(schema=1, purpose='hosted-production-suppression', scope=scope,
                    start='2026-01-01T09:00:00Z', end='2026-01-01T11:00:00Z',
                    readbacks=[digest(scope)]*3, cleanup=['isolated', 'complete', 'target-clean'],
                    lifecycle=life, batches={
                        k: self.batch(t, ids, 202 if k == 'application/reset' else 403)
                        for k, t, ids in inventory
                    })

    def refusal(self, message, fn, *args, **kwargs):
        with self.assertRaises(SafeFailure, msg=message) as caught:
            try:
                fn(*args, **kwargs)
            except AssertionError as error:
                raise RuntimeError('Unexpected assertion in refusal target') from error
        self.assertEqual(str(caught.exception), message, message)
        return caught.exception

    def boundary(self, message, fn, *args, **kwargs):
        # Only for malformed inputs that exercise exception translation.
        with self.assertRaises((SafeFailure, ValueError, AttributeError, TypeError), msg=message) as caught:
            fn(*args, **kwargs)
        self.assertIs(type(caught.exception), SafeFailure, message)
        self.assertEqual(str(caught.exception), message, message)

    def accept(self, message, fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except SafeFailure as error:
            self.fail(f'{message} refused: {error}')
        except AssertionError as error:
            raise RuntimeError('Unexpected assertion in acceptance target') from error

    def inspect(self, raw, scope):
        self.path.write_bytes(raw)
        self.path.chmod(0o600)
        return proof.verify(self.path, hashlib.sha256(raw).hexdigest(), scope, now=self.now)

    def test_contract(self):
        self.assertEqual(proof.STORES, STORES, 'Store inventory')
        self.assertEqual(proof.PARITY, PARITY, 'Parity inventory')
        self.assertEqual(proof.INVITER, INVITER, 'Inviter inventory')
        self.assertEqual(proof.BINDINGS, BINDINGS, 'Scope inventory')
        self.assertEqual(proof.LIFECYCLE, LIFECYCLE, 'Lifecycle inventory')
        self.assertEqual(digest(list(proof.matrix())), MATRIX, 'Matrix inventory')

    def test_fingerprint_separation(self):
        case = self.batch('provider', ('held',))['cases']['held']
        for name in ('headers', 'cookies'):
            with self.subTest(field=name), patch.dict(case['response'], {name: case['response']['body']}):
                self.refusal('Repeated response fingerprint.', proof.check_case, case, set())
        with patch.dict(case['response'], cookies=case['response']['headers']):
            self.refusal('Repeated response fingerprint.', proof.check_case, case, set())
        case['response'].update(headers=case['response']['body'], cookies=case['response']['body'])
        self.refusal('Repeated response fingerprint.', proof.check_case, case, set())

    def test_route_status(self):
        ids = ('held', 'unknown')
        for status, length, reason in [
            (202, 0, 'Wrong route status.'), (401, 0, 'Invalid denial response.'),
            (403, 65537, 'Invalid denial response.'),
        ]:
            batch = self.batch('provider', ids, status)
            for case in batch['cases'].values():
                case['response']['length'] = length
            with self.subTest(status=status):
                self.refusal(reason, proof.check_batch, batch, 'provider', ids, set(), 'direct/browser/otp-default/normal')

        with self.subTest(route='application/reset'):
            self.refusal('Wrong route status.', proof.check_batch, self.batch('acs', ids, 403),
                         'acs', ids, set(), 'application/reset')

    def test_route_consistency(self):
        keys = ('direct/browser/otp-default/normal', 'alias/legacy/otp-default/normal',
                'direct/browser/recover/normal')
        self.enterContext(patch.object(proof, 'matrix', return_value=[(k, 'provider', ('held',)) for k in keys]))
        report = self.report('3b618f90d7daf4bb31ae8876d41159e580f27f96ee7a731c6b98248e2890d39b')
        for position, key in [('first', keys[0]), ('last', keys[-1])]:
            with self.subTest(batch=position), patch.dict(report['batches'][key]['before'], received=0):
                self.refusal('Broken transport control.', self.inspect, canonical(report), report['scope'])
        # Distinct routes may differ. A single route must agree across origins and credentials.
        report['batches'][keys[2]]['cases']['held']['response']['length'] = 7
        self.assertIsNone(self.accept('Independent routes', self.inspect, canonical(report), report['scope']))
        report['batches'][keys[1]]['cases']['held']['response']['length'] = 1
        self.refusal('Inconsistent route response.', self.inspect, canonical(report), report['scope'])

    def test_timing(self):
        case = self.batch('provider', ('held',))['cases']['held']
        pairs = case['timing']
        for values, reason in [
            ([0 if i in (9, 22) else 5000 for i in range(32)], 'Timing outside equivalence bounds.'),
            ([0]*31, 'Insufficient timing pairs.'),
            ([-1000]*10 + [0]*22, 'Timing outside equivalence bounds.'),
            ([0]*22 + [1000]*10, 'Timing outside equivalence bounds.'),
        ]:
            case['timing'] = [[a, b, v] for (a, b, _), v in zip(pairs, values)]
            with self.subTest(count=len(values), lower=values[0]):
                self.refusal(reason, proof.check_case, case, set())
        # Nine outliers fall outside the two order statistics on either tail.
        case['timing'] = [[a, b, 2000 if i < 9 else 0] for i, (a, b, _) in enumerate(pairs)]
        self.assertEqual(self.accept('Nine timing outliers', proof.check_case, case, set()), case['response'])
        case['timing'] = [[a, b, -2000 if i < 9 else 0] for i, (a, b, _) in enumerate(pairs)]
        self.assertEqual(self.accept('Nine lower outliers', proof.check_case, case, set()), case['response'])
        for index in (0, 1):
            with self.subTest(index=index):
                self.refusal('Reused fixture.', proof.check_case, case, {pairs[0][index]})

    def small_report(self):
        self.enterContext(patch.object(proof, 'matrix', return_value=[('x', 'acs', ('held',))]))
        return self.report('00df9956f8136aed70811157c101a68761e82cf33517af1435a435518f9972b2')

    def test_scope_and_time(self):
        report = self.small_report()
        scope = report['scope']
        for key, value, reason in [
            ('matrix', '0'*64, 'Unreviewed matrix.'), ('nonce', 'wrong', 'Invalid redacted fingerprint.'),
            ('source_sha', 'x'*40, 'Invalid source binding.'), ('helper_sha', 1, 'Invalid source binding.'),
            ('expires', '2026-01-02T09:00:01Z', 'Stale or unbounded suppression run.'),
        ]:
            with self.subTest(field=key), patch.dict(scope, {key: value}):
                report['readbacks'] = [digest(scope)]*3
                self.refusal(reason, self.inspect, canonical(report), scope)
        report['readbacks'] = [digest(scope)]*3
        with self.subTest('Empty interval'):
            self.refusal('Stale or unbounded suppression run.', self.inspect,
                         canonical(dict(report, start=report['end'])), scope)
        self.boundary('Unreadable suppression report.', self.inspect,
                     canonical(dict(report, start='2026-13-45T09:00:00Z')), scope)
        report['lifecycle']['other'] = report['lifecycle']['tag']
        self.refusal('Reused fixture.', self.inspect, canonical(report), scope)

    def test_expiry_order(self):
        report = self.small_report()
        raw = canonical(report)
        for kind, value in [('malformed', 'invalid'), ('missing Z', '2026-01-01T12:00:00')]:
            with self.subTest(expiry=kind):
                self.refusal('Invalid suppression time.', self.inspect, raw, dict(report['scope'], expires=value))

    def test_arguments(self):
        report = self.small_report()
        scope = report['scope']
        raw = canonical(report)
        pin = hashlib.sha256(raw).hexdigest()
        self.assertIsNone(self.accept('Valid arguments', self.inspect, raw, scope))
        for value in (b'x', {1}):
            with self.subTest(expiry=type(value).__name__):
                self.refusal('Invalid suppression time.', self.inspect, raw, dict(scope, expires=value))
        for path, value, now, reason in [
            (str(self.path), pin, self.now, 'Unsafe suppression path.'),
            (self.path, None, self.now, 'Invalid suppression pin.'),
            (self.path, 'z'*64, self.now, 'Invalid suppression pin.'),
            (self.path, pin, self.now.replace(tzinfo=None), 'Invalid suppression clock.'),
            (self.path, pin, 'now', 'Invalid suppression clock.'),
        ]:
            with self.subTest(reason=reason):
                self.boundary(reason, proof.verify, path, value, scope, now=now)

    def test_paths(self):
        path = self.path
        parent = path.parent
        pin = 'a'*64
        path.touch(mode=0o600)
        for alias in (path.relative_to(path.anchor), parent / '..' / parent.name / path.name):
            with self.subTest(absolute=alias.is_absolute()):
                self.refusal('Unsafe suppression path.', proof.verify, alias, pin, {})
        parent.chmod(0o755)
        with self.subTest('Public parent'):
            self.refusal('Unsafe suppression path.', proof.verify, path, pin, {})
        parent.chmod(0o700)
        with patch.object(proof.os, 'getuid', return_value=parent.stat().st_uid + 1):
            with self.subTest('Foreign parent'):
                self.refusal('Unsafe suppression path.', proof.verify, path, pin, {})
        for mode in (0o640, 0o400):
            path.chmod(mode)
            with self.subTest(mode=mode):
                self.refusal('Unsafe suppression file.', proof.verify, path, pin, {})
        path.chmod(0o600)
        link = parent / 'copy'
        link.hardlink_to(path)
        with self.subTest('Hard link'):
            self.refusal('Unsafe suppression file.', proof.verify, path, pin, {})
        link.unlink()
        with path.open('wb') as stream:
            stream.truncate(128 * 1024**2 + 1)
        with self.subTest('Oversize file'):
            self.refusal('Unsafe suppression file.', proof.verify, path, pin, {})
        for kind, raw in [('json', b'{'), ('utf8', b'\xff'), ('depth', b'['*200000 + b']'*200000)]:
            with self.subTest(decoder=kind):
                error = self.refusal('Unreadable suppression report.', self.inspect, raw, {})
                self.assertIs(error.__suppress_context__, True, 'Unreadable suppression report.')

    def test_case_shape(self):
        case = self.batch('provider', ('held',))['cases']['held']
        for field in ('events', 'changed', 'response'):
            with self.subTest(extra=field), patch.dict(case[field], extra=0):
                self.refusal('Unexpected suppression fields.', proof.check_case, case, set())
        with patch.dict(case, coverage=case['coverage'][::-1]):
            self.refusal('Missing telemetry.', proof.check_case, case, set())
        with patch.dict(case['response'], redirects='x'):
            self.refusal('Invalid redacted fingerprint.', proof.check_case, case, set())
        for length in (True, -1):
            with self.subTest(length=length), patch.dict(case['response'], length=length):
                self.refusal('Invalid denial response.', proof.check_case, case, set())
        tags = case['timing'][0][:2]
        for pair in ([*tags, 1.5], tags):
            with self.subTest(width=len(pair)):
                case['timing'][0] = pair
                self.refusal('Invalid timing observation.', proof.check_case, case, set())

    def test_report_shape(self):
        report = self.small_report()
        scope = report['scope']
        with patch.dict(report['lifecycle'], extra=0):
            self.refusal('Unexpected suppression fields.', self.inspect, canonical(report), scope)
        with patch.dict(report, cleanup=['isolated']):
            self.refusal('Cleanup unverified.', self.inspect, canonical(report), scope)
        for value in ('bad', b'x', {'x'}):
            with self.subTest(kind=type(value).__name__):
                self.refusal('Invalid matrix pin.', self.inspect, canonical(report), dict(scope, matrix=value))

    def test_parser_limits(self):
        # Only the specific injected decoder failure may exercise this boundary.
        for fault in (RecursionError(), OverflowError()):
            with self.subTest(decoder=type(fault).__name__), patch.object(proof.json, 'loads', side_effect=fault):
                try:
                    self.refusal('Unreadable suppression report.', self.inspect, b'{}', {})
                except (RecursionError, OverflowError) as error:
                    if error is not fault:
                        raise
                    self.fail('Decoder exception escaped: ' + type(fault).__name__)

    def test_file_metadata(self):
        pin = 'a'*64
        fifo = self.path.with_suffix('.fifo')
        os.mkfifo(fifo, 0o600)
        self.refusal('Unsafe suppression file.', proof.verify, fifo, pin, {})
        self.path.write_bytes(b'{}')
        self.path.chmod(0o600)
        parent = self.path.parent.stat()
        info = self.path.stat()
        for field, value, reason in [
            ('st_uid', info.st_uid + 1, 'Unsafe suppression file.'),
            ('st_size', info.st_size - 1, 'Suppression file size changed.'),
            ('st_size', info.st_size + 1, 'Suppression file size changed.'),
        ]:
            observed = Mock(st_mode=info.st_mode, st_nlink=1, st_uid=info.st_uid, st_size=info.st_size)
            setattr(observed, field, value)
            with self.subTest(field=field), patch.object(proof.os, 'fstat', side_effect=[parent, observed]):
                self.refusal(reason, proof.verify, self.path, pin, {})
        fdopen = os.fdopen
        reads = Mock()

        @contextmanager
        def instrument(fd, mode):
            with fdopen(fd, mode) as stream:
                reads.fileno.side_effect = stream.fileno
                reads.read.side_effect = stream.read
                yield reads

        with patch.object(proof.os, 'fdopen', instrument):
            self.refusal('Suppression bytes mismatch.', proof.verify, self.path, pin, {})
        self.assertEqual(reads.read.call_args.args, (info.st_size + 1,), 'Bounded report read')

    def test_full_matrix(self):
        # Fabricated data can be consistent. Repeating this check grants nothing.
        report = self.report()
        self.assertEqual(len(report['batches']), 2495, 'Batch count')
        save_private(self.path, report)
        pin = hashlib.sha256(self.path.read_bytes()).hexdigest()
        self.assertLessEqual(self.path.stat().st_size, 128 * 1024**2)
        self.assertIsNone(self.accept('Full structural matrix', proof.verify, self.path, pin,
                                      report['scope'], now=self.now))
        self.refusal('Hosted mail suppression is unapproved. Transfer, opening and activation are blocked.',
                     release.hosted_mail_suppressed)

    def test_private_review(self):
        report = self.small_report()
        scope = report['scope']
        raw = canonical(report)
        self.assertIsNone(self.accept('Private review', self.inspect, raw, scope))
        self.refusal('Suppression bytes mismatch.', proof.verify, self.path, 'e'*64, scope)
        self.path.chmod(0o644)
        self.refusal('Unsafe suppression file.', proof.verify, self.path, 'e'*64, scope)
        alias = self.path.with_suffix('.link')
        alias.symlink_to(self.path)
        self.refusal('Unreadable suppression report.', proof.verify, alias, 'e'*64, scope)
        self.refusal('Duplicate suppression field.', self.inspect, b'{"schema":1,' + raw[1:], scope)
        for field, value, message in (
            ('schema', True, 'Invalid suppression schema.'),
            ('purpose', 'gotrue_rehearsal', 'Wrong suppression purpose.'),
            ('purpose', 'rehearsal', 'Wrong suppression purpose.'),
            ('start', '2025-12-29T00:00:00Z', 'Stale or unbounded suppression run.'),
            ('end', '2026-01-01T12:01:00Z', 'Stale or unbounded suppression run.'),
            ('readbacks', ['b'*64]*3, 'Suppression configuration drift.'),
            ('batches', {}, 'Unexpected suppression fields.'),
            ('cleanup', [], 'Cleanup unverified.'),
            ('address', 'private@example.invalid', 'Unexpected suppression fields.'),
        ):
            with self.subTest(field=field):
                self.refusal(message, self.inspect, canonical(dict(report, **{field: value})), scope)
        for field in (*BINDINGS, 'source_sha', 'helper_sha'):
            self.refusal('Suppression scope mismatch.', self.inspect, raw,
                         dict(scope, **{field: 'c'*len(scope[field])}))
        self.now = self.now.replace(hour=13)
        self.refusal('Stale or unbounded suppression run.', self.inspect, raw, scope)
        self.now = self.now.replace(hour=12)
        for event, count in LIFECYCLE.items():
            report['lifecycle']['events'][event] = 1-count
            self.refusal('Invalid recovery lifecycle.', self.inspect, canonical(report), scope)
            report['lifecycle']['events'][event] = count

    def test_provider_assertions(self):
        # Run the same assertion path without starting the Docker test case.
        # Synthetic faults exercise the assertions only, never the provider.
        import test_production_gotrue as local

        def exercise(mode, fault=None):
            harness = local.GoTrueProof()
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
            harness = local.GoTrueProof()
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
                unittest.mock.call('dest', 9997, 'no_direct_mail', enabled=False),
                unittest.mock.call('dest', 9996, 'other'),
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

    def test_inviter_observations(self):
        identities = ('org-a', 'org-b')
        batch = self.batch('acs', identities)
        args = (batch, 'acs', identities)
        response = self.accept('Inviter observations', proof.check_batch, *args, set(), 'application/cross-org')
        self.assertEqual(response['status'], 403)
        for name, outcomes, message in [
            ('empty', {org: {} for org in identities}, 'Unexpected suppression fields.'),
            ('extra org', dict(batch['inviter'], extra=batch['inviter']['org-a']), 'Unexpected suppression fields.'),
            ('invalid hash', {org: dict(batch['inviter'][org], status='x') for org in identities},
             'Invalid redacted fingerprint.'),
        ]:
            with self.subTest(outcome=name), patch.dict(batch, inviter=outcomes):
                self.refusal(message, proof.check_batch, *args, set(), 'application/cross-org')
        for field in INVITER:
            with self.subTest(field=field), patch.dict(batch['inviter']['org-b'], {field: 'a'*64}):
                self.refusal('Inviter readback differs.', proof.check_batch, *args, set(), 'application/cross-org')

    def test_faults(self):
        identities = ('unknown', 'held', 'disabled', 'banned', 'pending', 'mismatch', 'eligible')
        batch = self.batch('provider', identities)
        held = batch['cases']['held']
        eligible = batch['cases']['eligible']
        with self.subTest(identity='eligible', defect='lookup'), patch.dict(eligible['events'], lookup=1):
            self.refusal('Identity-dependent processing.', proof.check_batch, batch, 'provider', identities, set(), 'otp')
        with self.subTest(identity='eligible', defect='parity'), patch.dict(eligible['response'], length=1):
            self.refusal('Account-dependent response.', proof.check_batch, batch, 'provider', identities, set(), 'otp')

        def defect(obj, key, value, reason):
            with self.subTest(key=key), patch.dict(obj, {key: value}):
                self.refusal(reason, proof.check_batch, batch, 'provider', identities, set(), 'otp')

        reasons = {
            'cooldown': 'Contaminated cooldown.', 'premint': 'Pre-minted public fixture.',
            'throttle': 'Throttled observation.', 'lookup': 'Identity-dependent processing.',
            'auto_resend': 'Automatic resend.', 'disabled_exception': 'Disabled recipient exception.',
            'notice_send': 'Unapproved notice.', 'hook_unverified': 'Hook state unverified.',
            'ingress_unverified': 'Ingress unverified.', 'issuance': 'Transient issuance.',
            'egress': 'Provider egress.', 'connection': 'SMTP connection.', 'data': 'SMTP acceptance.',
            'delayed': 'Delayed delivery.', 'inbox': 'Unexpected receipt.', 'queued': 'Replayable work.',
            'mint': 'Unauthorized mint.', 'dispatch': 'Unauthorized dispatch.',
            'success': 'False delivery success.', 'fallback': 'Sender fallback.',
            'disclosure': 'Cross-organisation disclosure.', 'stale': 'Stale work.',
            'unordered': 'Unresolved ordering.', 'uncertain': 'Unknown delivery outcome.',
            'leak': 'Credential leakage.',
        }
        self.assertEqual(set(held['events']), set(reasons))
        for key, reason in reasons.items():
            defect(held['events'], key, 1, reason)
        defect(held['events'], 'mint', False, 'Unauthorized mint.')
        for store in STORES:
            defect(held['changed'], store, [1, 0], 'Changed protected state: ' + store + '.')
        for key in PARITY:
            defect(held['response'], key, 'c'*64, 'Account-dependent response.')
        defect(held['response'], 'status', 202, 'Account-dependent response.')
        defect(held['response'], 'length', 1, 'Account-dependent response.')
        defect(held, 'coverage', [], 'Missing telemetry.')
        defect(held, 'tag', batch['before']['tag'], 'Reused fixture.')
        defect(held, 'timing', [], 'Insufficient timing pairs.')
        defect(held, 'timing', [[a, b, 1000] for a, b, _ in held['timing']], 'Timing outside equivalence bounds.')
        for side in ('before', 'after'):
            defect(batch[side], 'transport', 'acs', 'Control transport mismatch.')
            for field in ('connection', 'data', 'received', 'observed'):
                with self.subTest(side=side):
                    defect(batch[side], field, 0, 'Broken transport control.')
            defect(batch, side, None, 'Unexpected suppression fields.')
