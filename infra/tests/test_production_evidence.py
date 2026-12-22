"""Synthetic evidence and release rehearsal boundary. No daemon, secrets or provider."""

import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import hosted_target
import production_evidence as ev
import production_rehearsal as runner
from pooler import SafeFailure
from production_authority import canonical, digest, save_private
from test_hosted_target import PRODUCTION
from test_production_probe import plan
from test_production_qualification import fixture


def transcript(candidate, suite, version):
    rows = [runner.header(candidate, suite, version)]
    for name in runner.SUITES[suite]:
        rows.append(f'{name.rsplit(".", 1)[1]} ({name}) ... ok'.encode())
    rows += [
        b'',
        b'-' * 70,
        f'Ran {len(runner.SUITES[suite])} tests in 0.100s'.encode(),
        b'',
        b'OK',
        b'exit_code=0',
        b'',
    ]
    return b'\n'.join(rows)


def rehearsal_data(candidate, gate):
    suite = runner.GATES[gate]
    version = {tag: 'sha256:' + digest(tag) for tag in runner.IMAGES[suite]}
    raw = transcript(candidate, suite, version)
    return raw, dict(
        suite=suite,
        version=version,
        source_sha=candidate['source']['source_sha'],
        helper_sha=candidate['helper_sha'],
        tests=len(runner.SUITES[suite]),
        exit_code=0,
        skipped=0,
        log_sha256=hashlib.sha256(raw).hexdigest(),
    )


class Evidence(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()
        self.owner = SimpleNamespace(
            ref='p' * 20, review={'helper_sha': 'b' * 40}, journal={'versions': {'direct_url_version': 'v'}}
        )
        self.candidate = dict(
            source={'source_sha': 'a' * 40}, helper_sha='b' * 40, project_ref=self.owner.ref
        )
        self.owner.review['candidate_sha256'] = digest(self.candidate)
        self.raw, self.result = rehearsal_data(self.candidate, 'rehearsal')
        self.proof = dict(
            candidate=digest(self.candidate),
            project_ref=self.owner.ref,
            gate='rehearsal',
            subject=digest(None),
            evidence=self.result,
        )

    def policy_checkout(self, ignored=''):
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)
        path = self.root / 'infra/config/hosted-production.local.json'
        path.parent.mkdir(parents=True)
        path.write_bytes(canonical(PRODUCTION))
        (self.root / '.gitignore').write_text('/infra/config/hosted-production.local.json\n' + ignored)
        self.owner.review['policy_sha256'] = digest(PRODUCTION)
        self.enterContext(patch.object(runner, 'ROOT', self.root))
        self.enterContext(patch.object(hosted_target, 'PRODUCTION_PATH', path))
        return path

    def check_proof(self, raw=None, proof=None):
        path = self.root / 'proof-rehearsal.json'
        path.write_bytes(canonical(proof or self.proof))
        path.chmod(0o600)
        log = path.with_suffix('.log')
        log.write_bytes(self.raw if raw is None else raw)
        log.chmod(0o600)
        self.owner.review['rehearsal'] = hashlib.sha256(path.read_bytes()).hexdigest()
        return ev.artifact(self.root, self.owner, self.candidate, 'rehearsal')

    def test_each_envelope_binding(self):
        self.check_proof()
        for field in ('candidate', 'project_ref', 'subject', 'gate'):
            with (
                self.subTest(field=field),
                self.assertRaisesRegex(SafeFailure, 'Private artifact mismatch for rehearsal'),
            ):
                self.check_proof(proof=dict(self.proof, **{field: 'wrong'}))

    def test_each_rehearsal_clause(self):
        for field, value in [
            ('source_sha', '1' * 40),
            ('helper_sha', 'c' * 40),
            ('suite', 'gotrue'),
            ('skipped', 3),
            ('exit_code', 1),
            ('tests', 0),
        ]:
            with (
                self.subTest(field=field),
                self.assertRaisesRegex(SafeFailure, 'Incomplete isolated rehearsal proof'),
            ):
                self.check_proof(proof=dict(self.proof, evidence=dict(self.result, **{field: value})))
        with self.assertRaisesRegex(SafeFailure, 'Rehearsal log mismatch'):
            self.check_proof(proof=dict(self.proof, evidence=dict(self.result, log_sha256='0' * 64)))

    def test_transcript_reparsed_with_matching_hash(self):
        for raw, reason in [
            (b'synthetic test output', 'header mismatch'),
            (self.raw.replace(b'OK\n', b'OK (skipped=3)\n'), 'skipped rehearsal'),
            (self.raw.replace(b'Ran ', b'Ran 8'), 'Wrong rehearsal count'),
            (self.raw.replace(b'test_migrated_restore', b'other'), 'unexpected rehearsal tests'),
            (self.raw.replace(b'a' * 40, b'c' * 40), 'header mismatch'),
            (self.raw.replace(b'b' * 40, b'c' * 40), 'header mismatch'),
            (self.raw.replace(b'exit_code=0', b'exit_code=1'), 'Unsuccessful'),
        ]:
            altered = dict(self.result, log_sha256=hashlib.sha256(raw).hexdigest())
            with self.subTest(reason=reason), self.assertRaisesRegex(SafeFailure, reason):
                self.check_proof(raw, dict(self.proof, evidence=altered))

    @patch.dict(os.environ, {'PATH': os.defpath, 'HOME': '/synthetic', 'PYTHONPATH': 'untrusted', 'PYTHONSTARTUP': 'untrusted'}, clear=True)
    def test_rehearse_offline_and_exclusive(self):
        self.policy_checkout()

        def run(argv, **options):
            self.assertEqual(options.get('env'), {
                'PATH': os.environ['PATH'], 'HOME': os.environ['HOME'], 'PYTHON_COLORS': '0',
                'TONYAI_LOCAL_PG_REHEARSAL': '1', 'TONYAI_LOCAL_GOTRUE_REHEARSAL': '1',
            }, 'rehearsal child inherited ambient variables')
            self.assertIs(options.get('stdin'), subprocess.DEVNULL, 'rehearsal child can read operator input')
            self.assertEqual(argv[2:4], ['-s', '-X'], 'user site or bytecode isolation missing')
            self.assertTrue(argv[4].startswith('pycache_prefix='), 'fresh pycache prefix missing')
            self.assertEqual(
                Path(argv[4].split('=', 1)[1]).stat().st_mode & 0o777, 0o700, 'cache permissions'
            )
            suite = 'postgres' if argv[8].startswith(runner.PG) else 'gotrue'
            raw, _ = rehearsal_data(
                self.candidate, 'rehearsal' if suite == 'postgres' else 'gotrue_rehearsal'
            )
            options['stdout'].write(raw.split(b'\n', 1)[1].removesuffix(b'exit_code=0\n'))
            return SimpleNamespace(returncode=0)

        with (
            patch.object(runner, 'approve'),
            patch.object(runner, 'clean') as clean,
            patch.object(
                runner,
                'git',
                side_effect=lambda _, cmd, *args: b'!! infra/config/hosted-production.local.json\0' if cmd == 'status' else b'same tracked tree',
            ),
            patch.object(
                runner,
                'image_digests',
                side_effect=lambda suite, env: {t: 'sha256:' + digest(t) for t in runner.IMAGES[suite]},
            ),
            patch.object(runner.subprocess, 'run', side_effect=run) as proc,
        ):
            runner.rehearse(self.root, self.owner, self.candidate, 'source')
            clean.assert_any_call(runner.ROOT, 'b' * 40)
            clean.assert_any_call('source', 'a' * 40)
            for gate in runner.GATES:
                proof = self.root / ('proof-' + gate + '.json')
                for path in (proof, proof.with_suffix('.log')):
                    self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                self.owner.review[gate] = hashlib.sha256(proof.read_bytes()).hexdigest()
                ev.artifact(self.root, self.owner, self.candidate, gate)
            with self.assertRaisesRegex(SafeFailure, 'proof already exists'):
                runner.rehearse(self.root, self.owner, self.candidate, 'source')
            self.assertEqual(proc.call_count, 2)

    def test_gotrue_inventory(self):
        import test_production_gotrue as local
        self.assertEqual(runner.IMAGES['gotrue'], (local.POSTGRES, local.IMAGE, local.CLIENT), 'GoTrue image mismatch')
        methods = unittest.defaultTestLoader.getTestCaseNames(local.GoTrueProof)
        self.assertCountEqual(runner.SUITES['gotrue'], [runner.AUTH + name for name in methods],
                              'GoTrue method mismatch')

    def test_gotrue_transcript(self):
        raw, result = rehearsal_data(self.candidate, 'gotrue_rehearsal')
        expected = ['test_held_mail_suppression', 'test_local_gotrue', 'test_unprotected_mail_control',
                    'test_discard_mutates_recovery', 'test_separate_verification', 'test_hook_faults', 'test_hook_configuration', 'test_restricted_provider']
        self.assertEqual(runner.SUITES['gotrue'], [runner.AUTH + name for name in expected], 'GoTrue transcript inventory')
        runner.verify_log(raw, self.candidate, result)
        line = raw.splitlines(keepends=True)[4]
        for replacement in (b'', line * 2, line.replace(b'ok', b'skipped'), line.replace(b'discard', b'old')):
            with self.subTest(replacement=replacement):
                with self.assertRaises(SafeFailure) as caught:
                    runner.verify_log(raw.replace(line, replacement), self.candidate, result)
                self.assertEqual(str(caught.exception), 'Missing or unexpected rehearsal tests.')
        with self.assertRaises(SafeFailure) as caught:
            runner.verify_log(raw.replace(b'v2.197.0', b'v2.196.0'), self.candidate, result)
        self.assertEqual(str(caught.exception), 'Rehearsal source or image header mismatch.')

    def test_pinned_rehearsal_inventory(self):
        self.assertIn(
            runner.PG + 'test_admission_matches_origin_restore',
            runner.SUITES['postgres'],
            'differential check absent',
        )
        self.assertIn(
            'test_production_qualification_activation.ActivationTests.test_api_hold_and_signed_lock_contract',
            runner.SUITES['postgres'],
            'required Python/TypeScript contract missing',
        )
        for version in ({'unexpected': 'sha256:' + 'a' * 64}, {'postgres:17': 'latest'}):
            with self.subTest(version=version), self.assertRaisesRegex(SafeFailure, 'Invalid cached image'):
                runner.verify_log(
                    transcript(self.candidate, 'postgres', version),
                    self.candidate,
                    dict(self.result, version=version),
                )
        with self.assertRaisesRegex(SafeFailure, 'skipped rehearsal'):
            runner.verify_log(self.raw + b'extra\n', self.candidate, self.result)
        n = len(runner.SUITES['postgres'])
        with self.assertRaisesRegex(SafeFailure, 'Wrong rehearsal count'):
            runner.verify_log(
                self.raw.replace(f'Ran {n} '.encode(), b'Ran 99 '),
                self.candidate,
                dict(self.result, tests=99),
            )
        self.assertFalse(list(self.root.glob('proof-*.json')), 'invalid transcript created proof')

    def assert_policy_checkout_clean(self):
        try:
            runner.clean_infra(self.owner)
        except SafeFailure as error:
            self.fail(f'Reviewed policy alone must pass: {error}')

    def test_only_reviewed_policy_allowed(self):
        policy = self.policy_checkout('*.local.json\n')
        self.assert_policy_checkout_clean()
        sibling = policy.with_name('other.local.json')
        sibling.write_bytes(policy.read_bytes())
        with self.assertRaisesRegex(SafeFailure, 'pristine infra'):
            runner.clean_infra(self.owner)
        sibling.unlink()
        policy.write_bytes(canonical(dict(PRODUCTION, supabase_slug='changed')))
        with self.assertRaisesRegex(SafeFailure, 'reviewed production policy'):
            runner.clean_infra(self.owner)
        policy.unlink()
        with self.assertRaisesRegex(SafeFailure, 'pristine infra'):
            runner.clean_infra(self.owner)
        outside = self.root / 'outside.json'
        outside.write_bytes(canonical(PRODUCTION))
        policy.symlink_to(outside)
        with self.assertRaisesRegex(SafeFailure, 'reviewed production policy'):
            runner.clean_infra(self.owner)
        policy.unlink()
        policy.write_bytes(outside.read_bytes())
        subprocess.run(['git', 'add', '-f', str(policy)], cwd=self.root, check=True)
        with self.assertRaisesRegex(SafeFailure, 'pristine infra'):
            runner.clean_infra(self.owner)

    def test_policy_drift_stops_before_approval(self):
        policy = self.policy_checkout()
        policy.write_bytes(canonical(dict(PRODUCTION, supabase_slug='changed')))
        with (
            patch.object(runner, 'approve') as approve,
            patch.object(runner, 'clean'),
            self.assertRaisesRegex(SafeFailure, 'reviewed production policy'),
        ):
            runner.rehearse(self.root, self.owner, self.candidate, 'source')
        approve.assert_not_called()
        self.assertFalse(list(self.root.glob('proof-*')))

    def test_ignored_pyc_refused(self):
        self.policy_checkout('*.pyc\n')
        folder = self.root / 'infra/tests'
        folder.mkdir(parents=True)
        self.assert_policy_checkout_clean()
        (folder / 'planted.pyc').write_bytes(b'untrusted')
        with self.assertRaisesRegex(SafeFailure, 'pristine infra'):
            runner.clean_infra(self.owner)

    def test_ignored_release_inputs_refused(self):
        self.policy_checkout('build/\n*.plan.json\nproduction-hold.spec.ts\n')
        self.assert_policy_checkout_clean()
        for name in (
            'packages/db/prisma/migrations/build/migration.sql',
            'packages/db/factor-releases/tr-example/x.plan.json',
            'apps/api/src/users/production-hold.spec.ts',
        ):
            with self.subTest(path=name):
                path = self.root / name
                path.parent.mkdir(parents=True)
                path.write_text('untracked')
                with self.assertRaisesRegex(SafeFailure, 'pristine infra and rehearsal inputs'):
                    runner.clean_infra(self.owner)
                path.unlink()

    def test_rehearse_stops_without_proof(self):
        self.policy_checkout()
        for case, message in [
            ('policy', 'reviewed production policy'),
            ('tree', 'inputs differ'),
            ('empty', 'inputs differ'),
            ('candidate', 'Unreviewed rehearsal'),
            ('drift', 'image drift'),
            ('exit', 'Failed rehearsal'),
            ('ref', 'Unreviewed rehearsal'),
            ('helper', 'post-run helper'),
            ('source', 'post-run source'),
            ('log', 'log already exists'),
            ('proof', 'proof already exists'),
        ]:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                hosted_target.PRODUCTION_PATH.write_bytes(canonical(PRODUCTION))
                candidate = dict(self.candidate)
                if case == 'ref':
                    candidate['project_ref'] = 'q' * 20
                self.owner.review['candidate_sha256'] = digest(candidate)
                if case == 'candidate':
                    candidate['api_digest'] = 'sha256:' + 'f' * 64
                if case == 'log':
                    (root / 'proof-rehearsal.log').write_text('preserve')
                if case == 'proof':
                    (root / 'proof-rehearsal.json').symlink_to('absent')

                def tracked(path, command, *args):
                    if command == 'status':
                        return b'!! infra/config/hosted-production.local.json\0'
                    if case == 'empty':
                        return b''
                    return b'changed' if path == 'source' and case == 'tree' else b'tree'

                visited = []

                def clean(path, sha):
                    visited.append(path)
                    if visited.count(path) == 3 and case == ('source' if path == 'source' else 'helper'):
                        raise SafeFailure('post-run ' + case)

                reads = []

                def images(suite, env):
                    reads.append(suite)
                    return {
                        t: 'sha256:' + digest(t + ('modified' if case == 'drift' and len(reads) == 2 else ''))
                        for t in runner.IMAGES[suite]
                    }

                def process(argv, **kwargs):
                    if case == 'policy':
                        hosted_target.PRODUCTION_PATH.write_bytes(canonical(dict(PRODUCTION, supabase_slug='changed')))
                    suite = 'postgres' if runner.PG in ' '.join(argv) else 'gotrue'
                    data, _ = rehearsal_data(
                        candidate, 'rehearsal' if suite == 'postgres' else 'gotrue_rehearsal'
                    )
                    kwargs['stdout'].write(data.split(b'\n', 1)[1].removesuffix(b'exit_code=0\n'))
                    return SimpleNamespace(returncode=int(case == 'exit'))

                with (
                    patch.object(runner, 'approve'),
                    patch.object(runner, 'clean', side_effect=clean),
                    patch.object(runner, 'git', side_effect=tracked),
                    patch.object(runner, 'image_digests', side_effect=images),
                    patch.object(runner.subprocess, 'run', side_effect=process),
                    self.assertRaisesRegex(SafeFailure, message),
                ):
                    runner.rehearse(root, self.owner, candidate, 'source')
                self.assertFalse(
                    [p for p in root.glob('proof-*.json') if p.is_file()], 'failure published a proof'
                )
                if case == 'log':
                    self.assertEqual(
                        (root / 'proof-rehearsal.log').read_text(), 'preserve', 'log overwritten'
                    )

    def test_saved_target_matches_plan_even_if_evidence_changed_with_it(self):
        p = plan()
        self.owner.review['probe_sha256'] = digest(p)
        q = fixture()
        report = q['probe']
        report['target'] = dict(p['target'], project_ref='x' * 20)
        report['inventory_sha256'] = report['cleanup']['removed_inventory_sha256'] = digest(p['created'])
        save_private(self.root / 'probe-plan.json', p)
        save_private(
            self.root / ('probe-' + p['run'] + '.json'), {k: v for k, v in report.items() if k != 'cleanup'}
        )
        db = Mock()
        db.query.side_effect = [p['before'], q['after_load']]
        with self.assertRaisesRegex(SafeFailure, 'Probe receipt differs from recorded run'):
            ev.verify_probe(self.root, self.owner, q, db)
        db.query.assert_not_called()

    def test_receipt_status_required(self):
        row = ev.db_receipt(self.owner, self.candidate, 'probe', dict(status='unexpected'))
        save_private(self.root / 'db-probe.json', row)
        with (
            patch.object(ev, 'artifact'),
            self.assertRaisesRegex(SafeFailure, 'Wrong database receipt for probe'),
        ):
            ev.db_gates(self.root, self.owner, self.candidate, before_migration=True)

    def test_owner_library_cannot_skip(self):
        self.owner.review['database_secret_version'] = 'runtime'
        for op, status in ev.STATUS.items():
            result = dict(
                status=status,
                identity='postgres' if op == 'owner-check' else 'tonyai_runtime',
                library_skipped=1,
            )
            save_private(
                self.root / ('db-' + op + '.json'), ev.db_receipt(self.owner, self.candidate, op, result)
            )
        with (
            patch.object(ev, 'artifact'),
            self.assertRaisesRegex(SafeFailure, 'Wrong database identity or incomplete check'),
        ):
            ev.db_gates(self.root, self.owner, self.candidate)
