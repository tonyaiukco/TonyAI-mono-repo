"""Storage-only recovery after an acknowledged database commit and failed readback."""

import hashlib
import json
import os
import sys
import unittest
from contextlib import nullcontext
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_batch as batch
import production_release as release
import production_transfer as transfer
from pooler import SafeFailure
from production_authority import FIRST_COPY, FIRST_LEDGER, FIRST_SHA, canonical, digest
from production_receipt import Receipt
from production_storage import Objects, attributes, inventory
from test_production_first_copy import snapshots
from test_production_relational import restored
from test_production_transfer import BINDING, Store
import test_production_release as integration


class StorageRecovery(unittest.TestCase):
    def setUp(self):
        source, empty = snapshots()
        self.empty = empty
        self.target = Store(restored(source))
        self.target.snapshot['catalog'] = deepcopy(empty['catalog'])
        self.target.execute = Mock(side_effect=AssertionError('database replay'))
        self.target.files = {('evidence', f'held-{i}'): b'x' for i in range(317)}
        rows = inventory(self.target.query)
        self.target.files.clear()
        expected = {k: dict(attributes(v), sha256=hashlib.sha256(b'x').hexdigest()) for k, v in rows.items()}
        self.enterContext(patch.object(batch, 'SIZE', 317))
        self.enterContext(patch.object(transfer, 'load_capture', return_value=(source, expected)))
        self.archive = Mock()
        self.archive.frame.return_value = b'x'
        self.binding = dict(BINDING, first_copy=FIRST_COPY, source_sha=FIRST_SHA, migrations_sha256=FIRST_LEDGER,
                            storage_batch_sha256=batch.inventory_digest(rows))
        self.manifest = 'c' * 64
        review = dict(first_copy=FIRST_COPY, access_closed=True, approved_operation='resume-storage',
                      candidate_sha256=self.binding['candidate'], transfer_sha256=digest(self.binding),
                      storage_batch_sha256=self.binding['storage_batch_sha256'], manifest_sha256=self.manifest)
        self.owner = self.target.owner = SimpleNamespace(
            verified=True, review=review, binding=digest(review), confirm=Mock(),
            policy={'qa_project_ref': BINDING['source']}, ref=BINDING['destination'])
        self.target.objects = Objects(self.owner, self.owner.ref, 'fixture', True)
        self.receipt = Receipt.__new__(Receipt)
        self.receipt.owner = self.owner
        self.receipt.url = 'https://fixture.invalid/receipt'
        self.receipt.token = 'fixture'
        self.receipt.lease = None
        self.receipt.persist_lease = Mock()
        self.lease = None
        self.writes = 0
        self.state = dict(status='started', units={'relational': 'pending'},
                          identity=dict(format=BINDING['format'], binding=digest(self.binding), manifest=self.manifest),
                          original_bans={r['id']: r['banned_until'] for r in source['tables']['auth.users']})
        self.enterContext(patch('production_receipt.build_opener', return_value=SimpleNamespace(open=self.journal)))
        self.objects = Mock(side_effect=self.object_request)
        self.enterContext(patch('production_storage.build_opener', return_value=SimpleNamespace(open=self.objects)))

    def journal(self, req, timeout):
        headers = {k.lower(): v for k, v in req.header_items()}
        if req.get_method() == 'GET':
            return nullcontext(SimpleNamespace(read=lambda: canonical(self.state)))
        action = headers.get('x-ms-lease-action')
        if action == 'acquire':
            if self.lease:
                raise SafeFailure('busy')
            self.lease = headers['x-ms-proposed-lease-id']
        else:
            self.assertTrue(self.lease)
            self.assertEqual(headers.get('x-ms-lease-id'), self.lease)
            if action == 'release':
                self.lease = None
            else:
                self.assertEqual(headers.get('if-match'), '*')
                self.writes += 1
                self.state = json.loads(req.data)
        return nullcontext(SimpleNamespace())

    def object_request(self, req, timeout):
        key = tuple(urlparse(req.full_url).path.split('/')[-2:])
        if req.get_method() == 'POST':
            self.assertTrue(self.lease)
            self.assertEqual(self.state['units']['relational'], 'verified')
            self.assertEqual(req.get_header('X-upsert'), 'false')
            self.assertNotIn(key, self.target.files)
            self.target.files[key] = req.data
        return nullcontext(SimpleNamespace(status=200, read=lambda n: self.target.files[key]))

    def recover(self, **changes):
        return transfer.restore(self.archive, self.binding, self.manifest, self.target, self.receipt,
                                **dict(dict(resume=True, storage_only=True), **changes))

    def test_full_batch_and_independent_verification_without_database_replay(self):
        result = self.recover()
        self.assertEqual(self.state['status'], 'complete')
        self.assertEqual(self.writes, 2 * 317 + 2)
        self.assertEqual(self.objects.call_count, 3 * 317)
        self.assertIsNone(self.lease)
        self.assertEqual(sum('resume-storage 317 private files, 2219 requests' in c.args[0]
                             and c.kwargs['paid'] for c in self.owner.confirm.call_args_list), 1)
        self.target.execute.assert_not_called()
        self.owner.review['approved_operation'] = 'verify-copy'
        self.owner.binding = digest(self.owner.review)
        self.assertEqual(result, self.recover(resume=False, storage_only=False, verify_only=True))
        self.assertEqual(self.objects.call_count, 4 * 317)

    def test_refuse_replay_partial_storage_and_wrong_journal_before_checkpoint(self):
        original = deepcopy(self.state)
        snapshot = self.target.snapshot
        for case in ('empty', 'drift', 'object', 'file unit', 'missing bans', 'different bans',
                     'verified', 'wrong identity', 'complete', 'busy', 'missing', 'claim', 'changed inventory'):
            self.state = deepcopy(original)
            self.target.snapshot = deepcopy(snapshot)
            self.target.files.clear()
            self.lease = None
            if case == 'empty':
                self.target.snapshot = self.empty
            elif case == 'drift':
                self.target.snapshot['tables']['public.profiles'][0]['email'] = 'changed@example.invalid'
            elif case == 'object':
                self.target.files['evidence', 'held-0'] = b'x'
            elif case == 'file unit':
                self.state['units'][digest([self.manifest, ('evidence', 'held-0')])] = 'pending'
            elif case == 'missing bans':
                del self.state['original_bans']
            elif case == 'different bans':
                self.state['original_bans'] = {}
            elif case == 'verified':
                self.state['units']['relational'] = 'verified'
            elif case == 'wrong identity':
                self.state['identity']['manifest'] = '0' * 64
            elif case == 'complete':
                self.state['status'] = 'complete'
            elif case == 'busy':
                self.lease = 'other'
            elif case == 'missing':
                self.state = None
            elif case == 'claim':
                self.state['extra'] = True
            change = patch.object(transfer, 'inventory', side_effect=[{}, {'unexpected': {}}])
            with self.subTest(case=case), (change if case == 'changed inventory' else nullcontext()):
                with self.assertRaises(SafeFailure):
                    self.recover()
                self.assertEqual(self.lease, 'other' if case == 'busy' else None)
                self.assertEqual(self.writes, 0)
                self.target.execute.assert_not_called()
                self.objects.assert_not_called()

    def test_no_unbound_approval_or_ordinary_import(self):
        for args in (dict(resume=False), dict(verify_only=True), dict(probe={})):
            with self.assertRaises(SafeFailure):
                self.recover(**args)
        for field in ('storage_batch_sha256', 'transfer_sha256', 'manifest_sha256', 'approved_operation'):
            with patch.dict(self.owner.review, {field: 'other'}), self.assertRaises(SafeFailure):
                self.owner.binding = digest(self.owner.review)
                self.recover()
        self.receipt.persist_lease.assert_not_called()
        self.target.execute.assert_not_called()
        self.objects.assert_not_called()

    def test_upload_reply_lost_ends_batch_and_blocks_another_attempt(self):
        def lost_reply(req, timeout):
            self.object_request(req, timeout)
            raise TimeoutError

        self.objects.side_effect = lost_reply
        with self.assertRaises(TimeoutError):
            self.recover()
        self.assertIsNone(self.lease)
        self.assertIsNone(self.receipt.batch)
        self.assertIsNone(self.target.objects.batch)
        self.assertEqual(len(self.target.files), 1)
        self.assertIn('pending', self.state['units'].values())
        with self.assertRaisesRegex(SafeFailure, 'checkpoint'):
            self.recover()
        self.objects.assert_called_once()
        self.target.execute.assert_not_called()


@patch.dict(os.environ, {'PATH': os.environ['PATH']}, clear=True)
class Runner(unittest.TestCase):
    setUp = integration.Release.setUp
    prepare = integration.Release.prepare
    stage_report = integration.Release.stage_report

    def test_only_the_original_import_review_and_sealed_pair(self):
        from test_production_candidate import restricted_candidate

        owner, _ = self.prepare('tls')
        candidate = restricted_candidate(self, owner)
        candidate['source']['source_sha'] = FIRST_SHA
        candidate['helper_sha'] = release.STORAGE_BASE
        acceptance = dict(source_sha=FIRST_SHA, ci={}, apps=candidate['qa'])
        candidate['acceptance_sha256'] = digest(acceptance)
        seal = {k: v for k, v in candidate.items() if k not in ('api_digest', 'web_digest')}
        release.record('acceptance', acceptance)
        release.record('candidate', candidate)
        release.record('seal', seal)
        for kind in release.KINDS:
            release.record('build-' + kind, dict(kind=kind, seal=digest(seal), browser_scan=True,
                                                digest=candidate[kind + '_digest']))
        owner.review.update(first_copy=FIRST_COPY, approved_operation='resume-storage',
                            acceptance_sha256=digest(acceptance), candidate_sha256=digest(candidate),
                            manifest_sha256='d' * 64, storage_batch_sha256='a' * 64)
        original = dict(owner.review, helper_sha=release.STORAGE_BASE, approved_operation='import')
        self.enterContext(patch.object(release, 'STORAGE_IMPORT_REVIEW', digest(original)))
        self.enterContext(patch.object(release.Owner, 'load', return_value=owner))
        self.enterContext(patch.object(release, 'clean'))
        verify = self.enterContext(patch.object(owner, 'verify'))
        pristine = self.enterContext(patch.object(release, 'clean_infra'))
        paths = (b'infra/scripts/production_batch.py\0infra/scripts/production_release.py\0'
                 b'infra/scripts/production_transfer.py\0infra/tests/test_production_storage_recovery.py\0'
                 b'infra/runbooks/14-production-release.md\0')
        git = self.enterContext(patch.object(release, 'git', return_value=paths))
        current = dict(seal, helper_sha=owner.review['helper_sha'])
        self.enterContext(patch.object(release, 'accepted', return_value=current))
        dispatch = self.enterContext(patch.object(release, 'transfer'))
        self.enterContext(patch.object(sys, 'argv', ['release', 'resume-storage', '--source', '.']))
        release.main()
        verify.assert_called_once_with(first_copy_source=FIRST_SHA)
        pristine.assert_called_once_with(owner)
        dispatch.assert_called_once()
        self.assertEqual(dispatch.call_args.args[:3], (owner, candidate, 'resume-storage'))
        git.assert_any_call(release.ROOT, 'merge-base', '--is-ancestor', release.STORAGE_BASE, current['helper_sha'])
        self.assertEqual(git.call_args.args[-2:], (release.STORAGE_BASE, current['helper_sha']))
        for field in ('manifest_sha256', 'storage_batch_sha256', 'candidate_sha256', 'dispose_by',
                      'api_recovery', 'approved_operation'):
            with self.subTest(field=field), patch.dict(owner.review, {field: 'changed'}), self.assertRaises(SafeFailure):
                release.main()
        with patch.object(sys, 'argv', ['release', 'import', '--source', '.']), self.assertRaises(SafeFailure):
            release.main()
        with patch.dict(current, schema=True), self.assertRaisesRegex(SafeFailure, 'seal mismatch'):
            release.main()
        git.return_value = paths + b'infra/scripts/production_receipt.py\0'
        with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
            release.main()
        dispatch.assert_called_once()
        with patch.dict(owner.review, approved_operation='complete-copy'), patch.object(
                sys, 'argv', ['release', 'complete-copy', '--source', '.']):
            release.main()
            self.assertEqual(dispatch.call_args.args[:3], (owner, candidate, 'complete-copy'))
            self.assertEqual(git.call_args.args[-2:], (release.COMPLETION_BASE, current['helper_sha']))
            git.return_value = paths
            with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
                release.main()


class Completion(unittest.TestCase):
    object_request = StorageRecovery.object_request

    def setUp(self):
        StorageRecovery.setUp(self)
        self.target.files = {('evidence', f'held-{i}'): b'x' for i in range(317)}
        units = {digest([self.manifest, key]): 'verified' for key in self.target.files}
        self.state['units'] = dict(units, relational='verified')
        self.owner.review.update(approved_operation='complete-copy', dispose_by=self.binding['dispose_by'])
        self.owner.binding = digest(self.owner.review)
        self.token = self.enterContext(patch('production_receipt.azure_token', return_value='fresh'))
        self.tag = '"0x1234"'
        self.busy = False
        self.failure = None
        self.puts = 0

    def journal(self, req, timeout):
        headers = {k.lower(): v for k, v in req.header_items()}
        self.assertNotIn('x-ms-lease-id', headers)
        self.assertEqual(req.full_url, self.receipt.url)
        if req.get_method() == 'GET':
            response = {'ETag': self.tag, 'x-ms-lease-status': 'locked' if self.busy else 'unlocked'}
            return nullcontext(SimpleNamespace(headers=response, read=lambda: canonical(self.state)))
        self.assertEqual(req.get_method(), 'PUT')
        self.assertEqual(headers.get('if-match'), '"0x1234"')
        self.assertEqual(headers.get('authorization'), 'Bearer fresh')
        self.puts += 1
        if self.failure == 'version changed':
            raise SafeFailure('precondition failed')
        final = json.loads(req.data)
        self.assertEqual(final, dict(self.state, status='complete', proof=final['proof']))
        self.state = final
        self.writes += 1
        if self.failure == 'lost reply':
            raise TimeoutError
        if self.failure == 'readback':
            self.state['proof'] = 'd' * 64
        return nullcontext(SimpleNamespace())

    def finish(self, **options):
        return transfer.restore(self.archive, self.binding, self.manifest, self.target, self.receipt,
                                complete_only=True, **options)

    def tearDown(self):
        self.target.execute.assert_not_called()
        self.receipt.persist_lease.assert_not_called()
        self.assertIsNone(self.target.objects.batch)
        self.assertTrue(all(call.args[0].get_method() == 'GET' for call in self.objects.call_args_list))

    def test_completion_downloads_once_and_only_writes_the_versioned_receipt(self):
        result = self.finish()
        self.assertEqual((self.puts, self.writes, self.objects.call_count), (1, 1, 317))
        self.assertEqual(result['proof'], self.state['proof'])
        self.assertEqual(sum('complete-copy 317 private files, 317 requests' in c.args[0]
                             and c.kwargs['paid'] for c in self.owner.confirm.call_args_list), 1)
        self.token.assert_called_once()
        self.owner.review.update(approved_operation='verify-copy')
        self.owner.binding = digest(self.owner.review)
        self.assertEqual(result, transfer.restore(self.archive, self.binding, self.manifest, self.target,
                                                  self.receipt, verify_only=True))
        self.assertEqual((self.puts, self.objects.call_count), (1, 634))

    def test_no_fallback_or_partial_receipt(self):
        for options in (dict(resume=True), dict(storage_only=True), dict(probe={}), dict(verify_only=True)):
            with self.assertRaises(SafeFailure):
                self.finish(**options)
        with self.assertRaises(SafeFailure):
            transfer.restore(self.archive, self.binding, self.manifest, self.target, self.receipt)
        for field in ('approved_operation', 'access_closed', 'storage_batch_sha256', 'manifest_sha256', 'dispose_by'):
            with patch.dict(self.owner.review, {field: 'wrong'}), self.assertRaises(SafeFailure):
                self.owner.binding = digest(self.owner.review)
                self.finish()
        self.owner.binding = digest(self.owner.review)
        for update in (dict(status='complete'), dict(proof=None), dict(original_bans={}),
                       dict(units={'relational': 'verified'}), dict(units=dict(self.state['units'], extra='verified')),
                       dict(units=dict(self.state['units'], relational='pending')), dict(identity={})):
            with patch.dict(self.state, update), self.assertRaises(SafeFailure):
                self.finish()
        for self.tag, self.busy in [('"0x1234"', True), ('', False), ('*', False), ('W/"0x1"', False)]:
            with self.assertRaises(SafeFailure):
                self.finish()
        self.objects.assert_not_called()
        self.assertEqual(self.puts, 0)

    def test_deadline_rechecked_after_the_last_approval(self):
        from datetime import datetime, timezone

        with patch('production_receipt.datetime') as clock:
            clock.now.return_value = datetime.max.replace(tzinfo=timezone.utc)
            with self.assertRaisesRegex(SafeFailure, 'conditional completion'):
                self.finish()
        self.assertEqual((self.objects.call_count, self.puts), (317, 0))

    def test_row_byte_or_writer_drift_prevents_completion(self):
        with patch.dict(self.target.files, {('evidence', 'held-0'): b'y'}), self.assertRaises(SafeFailure):
            self.finish()
        with patch.dict(self.target.snapshot['tables']['public.profiles'][0], email='changed@example.invalid'):
            with self.assertRaises(SafeFailure):
                self.finish()
        with patch.object(transfer, 'destination_writers_stopped', side_effect=[None, SafeFailure('writer')]):
            with self.assertRaises(SafeFailure):
                self.finish()
        self.assertEqual(self.puts, 0)

    def test_interrupted_download_leaves_no_lease_or_progress(self):
        self.objects.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            self.finish()
        self.assertEqual(self.puts, 0)
        self.objects.side_effect = self.object_request
        self.assertEqual(self.finish()['proof'], self.state['proof'])

    def test_lost_reply_recovers_through_verify_only(self):
        self.failure = 'lost reply'
        with self.assertRaises(TimeoutError):
            self.finish()
        with self.assertRaises(SafeFailure):
            self.finish()
        self.owner.review.update(approved_operation='verify-copy')
        self.owner.binding = digest(self.owner.review)
        proof = transfer.restore(self.archive, self.binding, self.manifest, self.target, self.receipt, verify_only=True)
        self.assertEqual(proof['proof'], self.state['proof'])
        self.assertEqual((self.puts, self.writes), (1, 1))

    def test_no_retry_on_etag_conflict_or_mismatched_readback(self):
        self.failure = 'version changed'
        with self.assertRaisesRegex(SafeFailure, 'precondition'):
            self.finish()
        self.assertEqual((self.puts, self.writes), (1, 0))
        self.failure = 'readback'
        with self.assertRaisesRegex(SafeFailure, 'Uncertain completion'):
            self.finish()
        self.assertEqual((self.puts, self.writes), (2, 1))
