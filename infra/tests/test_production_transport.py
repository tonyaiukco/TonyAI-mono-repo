"""Independent receipt, object and snapshot refusals without a provider or key."""

import hashlib
import json
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_storage as storage
import production_transfer as transfer
from pooler import SafeFailure
from production_authority import canonical, digest
from production_capture import capture, load_capture
from production_receipt import complete
from test_production_relational import empty, restored, source
from test_production_transfer import BINDING, GATES, Remote, Store


class Frames:
    """Model the decrypted boundary. The transfer suite covers real AES-GCM."""

    def __init__(self, directory):
        self.directory = directory
        self.binding = digest(BINDING)
        self.content = {}

    def frame(self, key, value=None):
        if value is None:
            return self.content[key]
        self.content[key] = value


class Transport(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.archive = Frames(Path(work.name))
        self.qa = Store(source())
        self.dest = Store(empty())
        self.dest.original = self.qa.snapshot
        self.receipt = Remote()
        self.key = ('evidence', 'private.pdf')
        self.qa.files[self.key] = b'abc'

    def capture(self):
        return capture(BINDING, GATES, self.qa, self.dest, self.archive, Mock())

    def restore(self, manifest, **options):
        return transfer.restore(self.archive, BINDING, manifest, self.dest, self.receipt, **options)

    def start(self, manifest):
        users = self.qa.snapshot['tables']['auth.users']
        self.receipt.state = dict(
            identity=dict(format='tonyai-account-transfer-v2', binding=digest(BINDING), manifest=manifest),
            status='started',
            original_bans={u['id']: u['banned_until'] for u in users},
            units={},
        )

    def test_writer_gate_before_all_import_paths(self):
        manifest = self.capture()
        for params in ({}, {'resume': True}, {'verify_only': True}):
            with (
                patch.object(self.receipt, 'read', side_effect=SafeFailure('unexpected journal access')),
                self.subTest(options=params),
                patch.object(self.dest, 'query', return_value=False) as read,
                self.assertRaisesRegex(SafeFailure, 'Destination runtime sessions'),
            ):
                self.restore(manifest, **params)
            self.assertTrue(read.called, 'runtime probe was not called')
            self.assertEqual(
                read.call_args.args[0],
                "SELECT to_jsonb(NOT EXISTS (SELECT FROM pg_catalog.pg_stat_activity WHERE usename='tonyai_runtime'));",
                'count every runtime session including idle pools across databases',
            )
        for response in (None, {}, 1, 'true'):
            with self.subTest(response=response), self.assertRaisesRegex(SafeFailure, 'runtime sessions present or unverifiable'):
                transfer.destination_writers_stopped(Mock(query=Mock(return_value=response)))
        self.assertEqual(self.dest.writes, 0, 'import reached writes')

    def test_journal_requires_original_bans_and_valid_units(self):
        manifest = self.capture()
        for unit, status, missing in [
            ('relational', 'pending', True),
            ('unknown', 'pending', False),
            ('relational', 'bad', False),
        ]:
            self.start(manifest)
            self.receipt.state['units'][unit] = status
            if missing:
                del self.receipt.state['original_bans']
            with self.assertRaisesRegex(
                SafeFailure, 'Missing original account' if missing else 'Invalid transfer journal'
            ):
                self.restore(manifest, resume=True)

    def test_record_requires_if_match(self):
        self.receipt.lease = 'owned'
        with patch.object(self.receipt, 'request', return_value={}) as request:
            self.receipt.record({})
            self.assertEqual(
                request.call_args_list[0].args[2].get('If-Match'), '*', 'missing conditional update'
            )

    def test_crash_after_acquire_preserves_private_release_id(self):
        import production_receipt as journal

        identity = {'format': 'tonyai-account-transfer-v2', 'binding': 'synthetic'}
        remote = self.receipt
        remote.persist_lease = journal.Receipt.persist_lease.__get__(remote)
        original = remote.request
        with tempfile.TemporaryDirectory() as folder, patch.object(journal, 'PRIVATE', Path(folder)):

            def crash(*args, **kwargs):
                value = original(*args, **kwargs)
                if remote.active:
                    files = list(Path(folder).glob('lease-*.json'))
                    self.assertEqual(len(files), 1, 'lease id missing at acquire')
                    self.assertEqual(files[0].stat().st_mode & 0o777, 0o600, 'private lease mode')
                    raise KeyboardInterrupt('lost acquire reply')
                return value

            with (
                patch.object(remote, 'request', side_effect=crash),
                self.assertRaisesRegex(KeyboardInterrupt, 'lost acquire reply'),
            ):
                with remote.locked(identity, False):
                    self.fail('entered transfer before acquisition')
            file = next(Path(folder).glob('lease-*.json'))
            pin = file.stem[6:]
            with self.assertRaisesRegex(SafeFailure, 'Wrong recorded lease'):
                remote.recorded({}, pin)
            row = remote.recorded(identity, pin)
            self.assertEqual(row['lease'], remote.active, 'wrong persisted ID')
            with patch.object(remote, 'url', 'other.invalid'), self.assertRaisesRegex(SafeFailure, 'Wrong recorded lease'):
                remote.recorded(identity, pin)
            with (
                patch.object(remote, 'recorded', return_value=dict(row, lease='changed')),
                patch.object(remote, 'request') as request,
                self.assertRaisesRegex(SafeFailure, 'Lease record changed'),
            ):
                remote.release_recorded(identity, row)
            request.assert_not_called()
            for wrong in (dict(identity={}), dict(status='unknown')):
                with (
                    self.subTest(change=wrong), patch.dict(remote.state, wrong),
                    self.assertRaisesRegex(SafeFailure, 'Wrong recovery journal'),
                ):
                    remote.release_recorded(identity, row)
                self.assertEqual(remote.active, row['lease'], 'unreviewed lease released')
            remote.owner.confirm.assert_not_called()
            remote.release_recorded(identity, row)
            remote.owner.confirm.assert_called_once()
            self.assertIsNone(remote.active, 'recorded lease still active')
            with remote.locked(identity, True) as state:
                self.assertEqual(state['status'], 'started', 'resume failed')

    def test_index_still_required_when_measurements_match(self):
        rows = self.qa.snapshot
        # Exercise the exact comparison independently of aggregate equality.
        with (
            patch.object(transfer, 'measurements', return_value={'same': True}),
            self.assertRaisesRegex(SafeFailure, 'Independent counts or SHA-256 mismatch'),
        ):
            transfer.verify_copy(rows, {self.key: {'sha256': 'a' * 64}}, restored(rows), {})

    def test_mismatched_completion_proof(self):
        manifest = self.capture()
        self.restore(manifest)
        self.receipt.state['proof'] = 'd' * 64
        with self.assertRaisesRegex(SafeFailure, 'Changed completion evidence'):
            self.restore(manifest, verify_only=True)
        self.assertEqual(self.dest.writes, 1)

    def test_completion_changes_between_reads(self):
        manifest = self.capture()
        self.restore(manifest)
        before = self.receipt.read()
        with (
            patch.object(self.receipt, 'read', side_effect=[before, dict(before, status='started')]),
            self.assertRaisesRegex(SafeFailure, 'Changed completion evidence'),
        ):
            self.restore(manifest, verify_only=True)

    def test_pending_file_before_relational_intent(self):
        manifest = self.capture()
        self.start(manifest)
        self.receipt.state['units'][digest([manifest, self.key])] = 'pending'
        with self.assertRaisesRegex(SafeFailure, 'Unexpected initial target'):
            self.restore(manifest, resume=True)
        self.assertEqual(self.dest.writes, 0)
        self.assertFalse(self.dest.files)

    def test_changed_ban_before_resume(self):
        manifest = self.capture()
        self.start(manifest)
        bans = self.receipt.state['original_bans']
        bans[next(iter(bans))] = None
        with self.assertRaisesRegex(SafeFailure, 'Changed account restrictions'):
            self.restore(manifest, resume=True)
        self.assertEqual(self.dest.writes, 0)

    def test_missing_verified_file_unit(self):
        manifest = self.capture()
        self.restore(manifest)
        del self.receipt.state['units'][digest([manifest, self.key])]
        with self.assertRaisesRegex(SafeFailure, 'Completion unit list mismatch'):
            self.restore(manifest, verify_only=True)

    def test_fresh_reservation_refuses_existing_journal_before_put(self):
        manifest = self.capture()
        self.start(manifest)
        with (
            patch.object(self.receipt, 'request', wraps=self.receipt.request) as requests,
            self.assertRaisesRegex(SafeFailure, 'Destination already initialized or pending'),
            self.receipt.locked(self.receipt.state['identity'], False),
        ):
            self.fail('Reserved a second initialization')
        requests.assert_called_once_with('read production initialization receipt', missing=True)

    def test_conditional_reservation_preserves_racing_writer(self):
        existing = dict(identity={'project': 'other'}, status='started', units={})
        self.receipt.state = deepcopy(existing)
        # A stale empty first read races with the other writer's successful PUT.
        with (
            patch.object(self.receipt, 'read', return_value=None),
            self.assertRaisesRegex(SafeFailure, 'already exists'),
            self.receipt.locked({'format': 'tonyai-account-transfer-v2', 'project': 'ours'}, False),
        ):
            self.fail('Overwrote the competing writer')
        self.assertEqual(self.receipt.state, existing)
        self.assertIsNone(self.receipt.active)

    def test_pending_status_blocks_completion(self):
        result = self.restore(self.capture())
        state = self.receipt.read()
        complete(state, result['identity'])
        with self.assertRaisesRegex(SafeFailure, 'Sealed completion'):
            complete(dict(state, status='started'), result['identity'])

    def test_completion_refuses_pending_file(self):
        manifest = self.capture()
        result = self.restore(manifest)
        self.receipt.state['units'][digest([manifest, self.key])] = 'pending'
        with self.assertRaisesRegex(SafeFailure, 'Sealed completion receipt required'):
            complete(self.receipt.read(), result['identity'])

    def test_upload_is_create_only(self):
        owner = Mock(verified=True, ref=BINDING['destination'])
        adapter = storage.Objects(owner, owner.ref, 'synthetic', True)
        attrs = dict(
            size=3,
            sha256=hashlib.sha256(b'abc').hexdigest(),
            mime='application/pdf',
            cache='max-age=3600',
            metadata={},
        )
        with patch.object(storage, 'build_opener') as opener:
            send = opener.return_value.open
            send.return_value.__enter__.return_value.status = 200
            adapter.transfer(self.key, attrs, b'abc')
            request = send.call_args.args[0]
            self.assertEqual(request.get_method(), 'POST')
            self.assertEqual(request.get_header('X-upsert'), 'false')
            with self.assertRaisesRegex(SafeFailure, 'Refusing unsafe upload'):
                adapter.transfer(self.key, attrs, b'xyz')
            send.assert_called_once()
            owner.confirm.assert_called_once()

    def test_public_bucket_denied_before_listing(self):
        settings = self.qa.query('FROM storage.buckets')
        settings['buckets'][0]['public'] = True
        query = Mock(side_effect=[settings, []])
        with self.assertRaisesRegex(SafeFailure, 'Private bucket policy mismatch'):
            storage.inventory(query)
        query.assert_called_once()

    def test_capture_predicate_boundaries(self):
        with (
            patch.object(
                transfer.relational, 'validate_storage', side_effect=SafeFailure('inventory invalid')
            ),
            self.assertRaisesRegex(SafeFailure, 'inventory invalid'),
        ):
            self.capture()
        first = deepcopy(self.qa.snapshot)
        earlier = dict(first, snapshot_at='2021-01-01T00:00:00Z')
        with (
            patch.object(transfer.relational, 'capture', side_effect=[first, self.dest.snapshot, earlier]),
            self.assertRaisesRegex(SafeFailure, 'Snapshot outside transfer window'),
        ):
            self.capture()
        self.capture()
        manifest = json.loads(self.archive.content['manifest'])
        for field, reason in [
            ('binding', 'Capture binding mismatch'),
            ('scope', 'Archive differs from manifest'),
        ]:
            changed = dict(manifest, **{field: {}})
            self.archive.content['manifest'] = canonical(changed)
            with self.subTest(field=field), self.assertRaisesRegex(SafeFailure, reason):
                load_capture(self.archive, BINDING, digest(changed))

    def test_reconcile_before_storage(self):
        manifest = self.capture()
        with (
            patch.object(transfer.relational, 'reconcile', side_effect=SafeFailure('rows not restored')),
            self.assertRaisesRegex(SafeFailure, 'rows not restored'),
        ):
            self.restore(manifest)
        self.assertEqual(self.dest.files, {}, 'storage touched before reconciliation')
        self.assertEqual(
            self.receipt.state['units'], {'relational': 'pending'}, 'premature journal verification'
        )

    def test_snapshot_before_cutoff(self):
        self.qa.snapshot['snapshot_at'] = '2019-12-31T23:59:59Z'
        with self.assertRaisesRegex(SafeFailure, 'Snapshot outside transfer window'):
            self.capture()
        self.assertNotIn('manifest', self.archive.content)

    def test_source_digest_covers_non_table_fields(self):
        manifest = self.capture()
        snapshot = json.loads(self.archive.content['snapshot'])
        snapshot['credentials'] = not snapshot['credentials']
        self.archive.content['snapshot'] = canonical(snapshot)
        with self.assertRaisesRegex(SafeFailure, 'Archive differs from manifest'):
            load_capture(self.archive, BINDING, manifest)

    def test_archived_object_hash_for_equal_length_change(self):
        manifest = self.capture()
        self.archive.content[self.key] = b'xyz'
        with self.assertRaisesRegex(SafeFailure, 'Archived object differs from manifest'):
            load_capture(self.archive, BINDING, manifest)

    def test_target_records_stop_capture_before_object_download(self):
        self.dest.snapshot = restored(self.qa.snapshot)
        with self.assertRaisesRegex(SafeFailure, 'Unexpected target content'):
            self.capture()
        self.assertEqual(self.archive.content, {})

    def test_active_writer_blocks_even_with_unchanged_counters(self):
        query = self.qa.query

        def busy(sql):
            result = query(sql)
            if 'pg_stat_all_tables' in sql:
                result['writers'] = 1
            return result

        self.qa.query = busy
        with self.assertRaisesRegex(SafeFailure, 'Unsettled source writer'):
            self.capture()
        self.assertEqual(self.archive.content, {})
