"""Isolated cutoff, encryption, object inventory and interrupted initialization."""

import hashlib
import json
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from cloud_ops import BUCKETS
from pooler import SafeFailure
from production_authority import digest
from production_capture import Archive, capture, load_capture, measurements, preflight
from production_qualification import require_rollback
from production_receipt import Receipt, complete
from production_storage import Objects, inventory, safe_path
from production_transfer import restore, verify_copy
from test_production_relational import add, empty, restored, source

GATES = dict.fromkeys(
    (
        'legal_basis',
        'provider_paperwork',
        'rehearsal',
        'access_closed',
        'test_accounts_classified',
        'cleanup_held',
        'writers_paused',
        'dispatch_paused',
        'retries_paused',
        'uploads_settled',
        'auth_quiet',
        'rollback_ready',
    ),
    True,
)
from production_evidence import TRANSFER

GATES.update({k: digest(k) for k in TRANSFER})
BINDING = dict(
    format='tonyai-account-transfer-v2',
    source='q' * 20,
    destination='p' * 20,
    source_sha='a' * 40,
    candidate='b' * 64,
    migrations_sha256=digest([['fixture', 'abc']]),
    cutoff='2020-01-01T00:00:00Z',
    dispose_by='2099-01-01T00:00:00Z',
)


class Remote(Receipt):
    def __init__(self):
        self.state = self.lease = self.active = None
        self.owner = Mock()
        self.url = 'synthetic.invalid'
        self.persist_lease = Mock()

    def request(self, label, method='GET', headers=None, body=None, lease=False, missing=False):
        if method == 'GET':
            return deepcopy(self.state)
        if lease:
            if headers['x-ms-lease-action'] == 'acquire':
                if self.active:
                    raise SafeFailure('busy')
                self.active = headers['x-ms-proposed-lease-id']
            else:
                if self.lease != self.active:
                    raise SafeFailure('different lease')
                self.active = None
        else:
            if self.state and self.active != self.lease:
                raise SafeFailure('lease required')
            if self.state and headers.get('If-None-Match'):
                raise SafeFailure('already exists')
            self.state = deepcopy(body)


class Store:
    def __init__(self, snapshot):
        self.snapshot = snapshot
        self.objects = self
        self.files = {}
        self.writes = 0
        self.interrupt = ''
        self.journal = None

    def query(self, sql):
        if 'pg_catalog.pg_stat_activity' in sql and 'tonyai_runtime' in sql:
            return True
        if 'pg_stat_all_tables' in sql:
            return dict(writers=0, writes={'public.audit_log': [1, 0, 0]}, reset=None)
        if 'FROM storage.buckets' in sql:
            return dict(
                pending=False,
                buckets=[dict(id=k, name=k, public=False, limit=v[0], mime=v[1]) for k, v in BUCKETS.items()],
            )
        if 'FROM storage.objects ORDER' in sql:
            offset = int(sql.split('OFFSET ')[1].split(')')[0])
            return [
                dict(
                    bucket_id=k[0],
                    name=k[1],
                    metadata=dict(size=len(v), mimetype=BUCKETS.get(k[0], BUCKETS['evidence'])[1][0]),
                    owner_id=None,
                    user_metadata={'fixture': True},
                )
                for k, v in list(self.files.items())[offset : offset + 500]
            ]
        return deepcopy(self.snapshot)

    def execute(self, sql):
        self.writes += 1
        self.snapshot = restored(self.original)
        if self.interrupt == 'transaction':
            raise SafeFailure('lost transaction reply')

    def transfer(self, key, attrs, data=None):
        if data is not None:
            if key in self.files:
                raise AssertionError('duplicate upload')
            self.files[key] = data
            if self.interrupt == 'upload':
                raise SafeFailure('lost upload reply')
        return self.files[key]


def rehearsal_copy(case, source, files=None):
    """Disposable SQL databases, synthetic private objects and a leased in-memory receipt."""
    from production_transfer import _guard_transaction

    class Local(Store):
        def query(self, sql):
            if 'snapshot_at' in sql:
                return json.loads(case.database(self.snapshot, sql))
            return super().query(sql)

        def execute(self, sql):
            case.assertEqual(self.snapshot, 'dest')
            _guard_transaction(sql)
            case.database('dest', sql)
            self.writes += 1
            raise SafeFailure('lost transaction reply')

    qa, target, receipt = Local('source'), Local('dest'), Remote()
    qa.files = deepcopy(files or {})
    binding = dict(BINDING, migrations_sha256=digest(source['catalog']['migrations']))
    with tempfile.TemporaryDirectory() as directory:
        archive = Archive(Path(directory), bytes(range(32)), binding)
        manifest = capture(binding, GATES, qa, target, archive, Mock())
        with case.assertRaisesRegex(SafeFailure, 'Private database operation failed'):
            restore(archive, binding, manifest, target, receipt)
        case.assertEqual(target.writes, 1)
        result = restore(archive, binding, manifest, target, receipt, resume=True)
        case.assertEqual(target.writes, 1)
        case.assertTrue(result == restore(archive, binding, manifest, target, receipt, verify_only=True))
        case.assertTrue(qa.files == target.files)
        if files:
            # Same name, object count, byte count and metadata. Only the bytes differ.
            key = ('evidence', 'unreferenced')
            target.files[key] = target.files[key][::-1]
            with case.assertRaisesRegex(SafeFailure, 'Independent counts or SHA-256 mismatch'):
                restore(archive, binding, manifest, target, receipt, verify_only=True)
            case.assertEqual(target.writes, 1)
            case.assertEqual(len(target.files), len(files))
            case.assertEqual(receipt.read()['status'], 'complete')
        case.assertEqual(qa.writes, 0)
        case.assertTrue(all(sorted(json.dumps(r, sort_keys=True) for r in rows) ==
                            sorted(json.dumps(r, sort_keys=True) for r in source['tables'][name])
                            for name, rows in case.snapshot('source')['tables'].items()))
        case.assertTrue(qa.files == (files or {}))


class Transfer(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.TemporaryDirectory()
        self.addCleanup(self.work.cleanup)
        self.archive = Archive(Path(self.work.name), bytes(range(32)), BINDING)
        self.remote = Remote()
        self.qa = Store(source())
        self.target = Store(empty())
        self.target.original = self.qa.snapshot
        self.qa.files[('evidence', 'orphan.bin')] = b'private bytes'

    def seal(self):
        return capture(BINDING, GATES, self.qa, self.target, self.archive, Mock())

    def test_notices_require_final_delivery(self):
        row = add(self.qa.snapshot, 'public.membership_notices', status='pending')
        for status in ('pending', 'failed', 'unknown', 'sent'):
            row['status'] = status
            with self.assertRaisesRegex(SafeFailure, 'retryable membership'):
                self.seal()
        row['sent_at'] = self.qa.snapshot['snapshot_at']
        manifest = self.seal()
        restore(self.archive, BINDING, manifest, self.target, self.remote)
        self.assertEqual(self.target.snapshot['tables']['public.membership_notices'], [row])

    def test_pending_capture_reads(self):
        for pending_read in (1, 2):
            with self.subTest(pending_read=pending_read), tempfile.TemporaryDirectory() as folder:
                archive = Archive(Path(folder), bytes(range(32)), BINDING)
                query = self.qa.query
                reads = 0

                def snapshot(sql):
                    nonlocal reads
                    result = query(sql)
                    if 'snapshot_at' in result:
                        reads += 1
                        if reads == pending_read:
                            add(result, 'public.storage_intents', kind='unknown', object_path='private')
                    return result

                files = deepcopy(self.qa.files)
                with (
                    patch.object(self.qa, 'query', side_effect=snapshot),
                    patch.object(self.target, 'query', wraps=self.target.query) as target,
                    patch.object(archive, 'frame', wraps=archive.frame) as frame,
                    self.assertRaisesRegex(SafeFailure, r'^Unsettled upload, cleanup or import\. unclassified=1$'),
                ):
                    capture(BINDING, GATES, self.qa, self.target, archive, Mock())
                self.assertEqual(reads, pending_read)
                if pending_read == 1:
                    target.assert_not_called()
                self.assertNotIn('manifest', [c.args[0] for c in frame.call_args_list])
                self.assertEqual(self.qa.files, files)
                self.assertEqual(self.target.writes, 0)
        # A fresh source read after simulated external resolution.
        self.assertEqual(load_capture(self.archive, BINDING, self.seal())[0], self.qa.snapshot)

    def test_pending_archive(self):
        data = deepcopy(self.qa.snapshot)
        add(data, 'public.invitation_issuances', open_key='private')
        manifest = dict(binding=BINDING, source=digest(data), catalog=digest(data['catalog']),
                        scope=measurements(data['tables'], {}), snapshot_at=data['snapshot_at'])
        frames = dict(snapshot=data, manifest=manifest, objects=[])
        archive = Mock(binding=digest(BINDING))
        archive.frame.side_effect = lambda key: json.dumps(frames[key])
        with self.assertRaisesRegex(
            SafeFailure, r'^Outstanding QA invitations require disposition before capture\. unclassified=1$'
        ):
            load_capture(archive, BINDING, digest(manifest))
        self.assertEqual(self.target.writes, 0)
        self.assertFalse(self.remote.state)

    def test_report_bytes(self):
        data = source()
        key = ('report-artifacts', 'historic.pdf')
        add(data, 'public.report_issuances', storage_path=key[1], size_bytes='4',
            sha256=hashlib.sha256(b'file').hexdigest())
        index = {key: dict(size=4, sha256=hashlib.sha256(b'file').hexdigest())}
        self.assertEqual(verify_copy(data, index, restored(data), index), digest(measurements(restored(data)['tables'], index)))
        changed = {key: dict(size=4, sha256=hashlib.sha256(b'fake').hexdigest())}
        with self.assertRaisesRegex(SafeFailure, r'^Missing or inconsistent linked Storage object\.$'):
            verify_copy(data, changed, restored(data), changed)
        self.assertEqual(self.target.writes, 0)
        self.assertFalse(self.remote.state)

    def test_end_to_end(self):
        for bucket in BUCKETS:
            self.qa.files[bucket, 'nested/file'] = b'exact'
        manifest = self.seal()
        self.assertFalse(
            any(b'private bytes' in file.read_bytes() for file in self.archive.directory.iterdir())
        )
        result = restore(self.archive, BINDING, manifest, self.target, self.remote)
        password = self.qa.snapshot['tables']['auth.users'][0]['encrypted_password']
        self.assertFalse(any(password.encode() in f.read_bytes() for f in self.archive.directory.iterdir()))
        self.assertFalse(password in json.dumps([self.remote.read(), result]))
        legacy = dict(BINDING)
        del legacy['format']
        with self.assertRaisesRegex(SafeFailure, 'Capture binding mismatch'):
            load_capture(self.archive, legacy, manifest)
        old = deepcopy(self.remote.read())
        del old['identity']['format']
        with self.assertRaisesRegex(SafeFailure, 'completion receipt'):
            complete(old, old['identity'])
        self.assertEqual(result['objects'], 5)
        self.assertEqual(self.qa.files, self.target.files)
        complete(self.remote.read(), result['identity'])
        recovered = restore(self.archive, BINDING, manifest, self.target, self.remote, verify_only=True)
        self.assertEqual(result, recovered)
        for resume in (True, False):
            with self.assertRaisesRegex(
                SafeFailure, 'Cannot resume' if resume else 'Destination already initialized'
            ):
                restore(self.archive, BINDING, manifest, self.target, self.remote, resume)
        self.assertEqual(self.target.writes, 1)
        with self.assertRaisesRegex(SafeFailure, 'rollback authorization'):
            require_rollback(
                None,
                current={'first_release': True},
                registry_name='unused',
                project_ref='p' * 20,
                approved=True,
            )

    def test_lost_upload(self):
        self.recover('upload')

    def test_lost_commit(self):
        self.recover('transaction')

    def recover(self, where):
        manifest = self.seal()
        self.target.interrupt = where
        with self.assertRaisesRegex(
            SafeFailure, 'lost upload reply' if where == 'upload' else 'Private database operation failed'
        ):
            restore(self.archive, BINDING, manifest, self.target, self.remote)
        self.target.interrupt = ''
        self.assertEqual(self.remote.state['status'], 'started')
        with self.assertRaisesRegex(SafeFailure, 'Capture binding mismatch'):
            restore(self.archive, BINDING, 'd' * 64, self.target, self.remote, True)
        restore(self.archive, BINDING, manifest, self.target, self.remote, True)
        self.assertEqual(self.target.writes, 1)

    def test_no_replay_without_local_evidence(self):
        identity = dict(format='tonyai-account-transfer-v2', binding=digest(BINDING), manifest='e' * 64)
        with self.remote.locked(identity, False) as state:
            with self.assertRaisesRegex(SafeFailure, 'busy'), self.remote.locked(identity, True):
                self.fail()
            state['status'] = 'complete'
            self.remote.record(state)
        for resume in (False, True):
            with (
                self.assertRaisesRegex(
                    SafeFailure, 'Cannot resume' if resume else 'Destination already initialized'
                ),
                self.remote.locked(identity, resume),
            ):
                self.fail()
        with self.assertRaisesRegex(SafeFailure, 'Cannot resume'), Remote().locked(identity, True):
            self.fail()

    def test_tampering_and_crossed_keys(self):
        manifest = self.seal()
        wrong = Archive(self.archive.directory, bytes(reversed(range(32))), BINDING)
        with self.assertRaisesRegex(SafeFailure, 'Archive authentication failed'):
            load_capture(wrong, BINDING, manifest)
        for f in self.archive.directory.iterdir():
            f.write_bytes(f.read_bytes()[:-1] + bytes([f.read_bytes()[-1] ^ 1]))
        with self.assertRaisesRegex(SafeFailure, 'Archive authentication failed'):
            restore(self.archive, BINDING, manifest, self.target, self.remote)
        self.assertIsNone(self.remote.state)

    def test_reverted_write_or_cleanup(self):
        query = self.qa.query
        calls = []

        def count(sql):
            response = query(sql)
            if 'pg_stat_all_tables' in sql:
                calls.append(1)
                response['writes']['public.audit_log'][0] = len(calls)
            return response

        self.qa.query = count
        with self.assertRaisesRegex(SafeFailure, 'Unstable cutoff'):
            self.seal()
        self.assertEqual(len(calls), 2)
        self.assertIsNone(self.remote.state)

    def test_unstable_source(self):
        def changing(key, attrs):
            self.qa.snapshot['tables']['public.audit_log'][0]['diff'] = '{}'
            return self.qa.files[key]

        self.qa.transfer = changing
        with self.assertRaisesRegex(SafeFailure, 'Unstable cutoff'):
            self.seal()
        self.assertIsNone(self.remote.state)
        for gate in GATES:
            with self.assertRaisesRegex(
                SafeFailure,
                'Missing transfer evidence pins' if gate in TRANSFER else 'Missing transfer prerequisite',
            ):
                preflight(BINDING, {**GATES, gate: False})

    def test_empty_provider_stores_and_durable_drafts(self):
        import production_relational as relational

        sample = source()
        sample['catalog']['columns']['storage.iceberg_tables'] = {}
        sample['catalog']['columns']['storage.iceberg_namespaces'] = {}
        add(sample, 'public.import_batches', status='processing', source='bulk', state='draft')
        reader = Mock(return_value=sample)
        relational.capture(reader)
        self.assertIn('iceberg_tables', reader.call_args.args[0])
        self.assertIn('IF populated THEN RAISE EXCEPTION', reader.call_args.args[0])
        with self.assertRaisesRegex(SafeFailure, 'Undocumented import source removal'):
            relational.validate_storage(sample, {})

    def test_pages_and_unknown_paths(self):
        self.qa.files.update({('import-sources', str(i)): b'ab' for i in range(1000)})
        self.assertEqual(len(inventory(self.qa.query)), 1001)
        for value in ('../escape', 'a/./b', 'a//b', 'a\\b', '/', '\0'):
            self.assertFalse(safe_path(value))
        with self.assertRaisesRegex(SafeFailure, 'Wrong Storage project'):
            Objects(Mock(ref='p' * 20, verified=True), 'q' * 20, 'fake', True)
        self.qa.files['unapproved', 'extra'] = b'bad'
        with self.assertRaisesRegex(SafeFailure, 'Unmapped object, owner or unstable page'):
            inventory(self.qa.query)

    def test_equal_counts_not_sufficient(self):
        original = self.qa.snapshot
        for field, value in [('organisation_id', str(uuid4())), ('diff', 'null'), ('diff', None)]:
            changed = restored(original)
            changed['tables']['public.audit_log'][0][field] = value
            with self.assertRaisesRegex(SafeFailure, 'Private row reconciliation failed'):
                verify_copy(original, {}, changed, {})
        expected = {('evidence', 'one'): {'sha256': hashlib.sha256(b'AA').hexdigest()}}
        actual = {('evidence', 'one'): {'sha256': hashlib.sha256(b'AB').hexdigest()}}
        with self.assertRaisesRegex(SafeFailure, 'Independent counts or SHA-256 mismatch'):
            verify_copy(original, expected, restored(original), actual)

        def metric(value):
            return measurements({'table': [{'field': value}]}, {})['tables']['table'][1]

        values = [
            None,
            '',
            'null',
            '0.10000000000001',
            '0.1',
            '2025-01-01 00:00:00.000001+00',
            '2025-01-01 00:00:00+00',
            r'\x0001',
            r'\x0002',
        ]
        self.assertEqual(len(values), len(set(map(metric, values))))

    def test_auth_change_stops_cutoff(self):
        def changing(key, attrs):
            self.qa.snapshot['tables']['auth.users'][0]['last_sign_in_at'] = '2025-04-05 00:00:00+00'
            return self.qa.files[key]

        self.qa.transfer = changing
        with self.assertRaisesRegex(SafeFailure, 'Unstable cutoff'):
            self.seal()
        for wrong_binding in (False, True):
            with self.subTest(wrong_binding=wrong_binding):
                archive = self.archive
                if wrong_binding:
                    work = tempfile.TemporaryDirectory()
                    self.addCleanup(work.cleanup)
                    archive = Archive(Path(work.name), bytes(range(32)), dict(BINDING, candidate='f' * 64))
                observe = Mock(side_effect=SafeFailure('unexpected source read'))
                with self.assertRaisesRegex(SafeFailure, 'Fresh encrypted capture directory required'):
                    capture(BINDING, GATES, self.qa, self.target, archive, observe)
                observe.assert_not_called()

    def test_unsettled_upload_or_replaced_object(self):
        original = self.qa.query

        def pending(sql):
            response = original(sql)
            if 'FROM storage.buckets' in sql:
                response['pending'] = True
            return response

        self.qa.query = pending
        with self.assertRaisesRegex(SafeFailure, 'Unexpected buckets or unfinished upload'):
            self.seal()
        self.qa.query = original
        manifest = self.seal()
        self.target.interrupt = 'upload'
        with self.assertRaisesRegex(SafeFailure, 'lost upload reply'):
            restore(self.archive, BINDING, manifest, self.target, self.remote)
        self.target.files['evidence', 'orphan.bin'] = b'wrong content'
        with self.assertRaisesRegex(SafeFailure, 'Unexplained or changed production object'):
            restore(self.archive, BINDING, manifest, self.target, self.remote, True)
        self.assertEqual(self.remote.state['status'], 'started')
