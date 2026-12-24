"""Synthetic first-load requests through production Storage and journal adapters."""

import hashlib
import sys
import unittest
from copy import deepcopy
from datetime import datetime, timezone, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_batch as batch
import production_storage as storage
from pooler import SafeFailure
from production_authority import FIRST_COPY, FIRST_SHA, FIRST_LEDGER, digest
from production_receipt import Receipt
from test_production_transfer import BINDING, Store


class Requests(unittest.TestCase):
    def setUp(self):
        self.binding = dict(BINDING, source_sha=FIRST_SHA, first_copy=FIRST_COPY, migrations_sha256=FIRST_LEDGER)
        self.key = ('evidence', 'fixture')
        self.db = Store({})
        self.db.files = {self.key: b'abc'}
        self.db.query = self.query
        self.rows = storage.inventory(self.query)
        self.manifest = 'c' * 64
        self.binding['storage_batch_sha256'] = batch.inventory_digest(self.rows)
        self.review = dict(first_copy=FIRST_COPY, access_closed=True, approved_operation='capture',
                           transfer_sha256=digest(self.binding), candidate_sha256=self.binding['candidate'],
                           manifest_sha256=self.manifest, storage_batch_sha256=batch.inventory_digest(self.rows),
                           quiet_until=BINDING['dispose_by'])
        self.owner = self.db.owner = SimpleNamespace(
            review=self.review, verified=True, ref=BINDING['destination'],
            policy={'qa_project_ref': BINDING['source']}, confirm=Mock(),
        )
        self.target('capture')
        self.expected = {self.key: dict(storage.attributes(self.rows[self.key]), sha256=hashlib.sha256(b'abc').hexdigest())}
        self.enterContext(patch.multiple(batch, COUNT=1, SIZE=3))
        self.opener = self.enterContext(patch.object(storage, 'build_opener')).return_value.open
        response = self.opener.return_value.__enter__.return_value
        response.status = 200
        response.read.return_value = b'abc'

    def query(self, sql):
        result = Store.query(self.db, sql)
        if type(result) is list:
            for row in result:
                row['version'] = 'v1'
        return result

    def target(self, operation):
        self.review['approved_operation'] = operation
        self.owner.binding = digest(self.review)
        dest = operation != 'capture'
        self.db.objects = storage.Objects(self.owner, BINDING['destination' if dest else 'source'], 'fixture', dest)

    def test_two_captures_one_scope_then_fresh_read_approval(self):
        with batch.storage_phase(self.binding, self.db):
            for _ in range(2):
                self.assertEqual(storage.read_index(self.query, self.db.objects), self.expected)
        self.owner.confirm.assert_called_once()
        self.assertTrue(self.owner.confirm.call_args.kwargs['paid'])
        self.assertIsNone(self.db.objects.batch)
        for op in ('verify-copy', 'open'):
            self.target(op)
            with batch.storage_phase(self.binding, self.db, expected=self.expected, manifest=self.manifest):
                self.assertEqual(storage.read_index(self.query, self.db.objects), self.expected)
        self.assertEqual(self.owner.confirm.call_count, 3)
        self.assertEqual(self.opener.call_count, 4)

    def test_changed_or_extra_request_does_not_reach_storage(self):
        for change in ('path', 'size', 'write', 'expiry', 'incomplete', 'drift', 'extra'):
            with self.subTest(change=change), self.assertRaises(SafeFailure):
                self.opener.reset_mock()
                with batch.storage_phase(self.binding, self.db):
                    objects = self.db.objects
                    key = self.key
                    attrs = storage.attributes(self.rows[key])
                    if change == 'path':
                        key = (key[0], 'other')
                    if change == 'size':
                        attrs['size'] += 1
                    if change == 'expiry':
                        objects.batch.deadline = datetime.now(timezone.utc) - timedelta(seconds=1)
                    if change == 'incomplete':
                        continue
                    if change == 'drift':
                        with patch.object(storage, 'inventory', return_value={key: dict(self.rows[key], version='v2')}):
                            storage.read_index(self.query, objects)
                    if change == 'extra':
                        objects.transfer(key, attrs)
                        objects.transfer(key, attrs)
                        self.opener.reset_mock()
                    objects.transfer(key, attrs, b'abc' if change == 'write' else None)
            self.opener.assert_not_called()
            self.assertIsNone(self.db.objects.batch)

    def test_scope_mismatch_before_approval(self):
        for change in (dict(approved_operation='open'), dict(quiet_until=BINDING['cutoff']),
                       dict(storage_batch_sha256='f' * 64), dict(transfer_sha256='a' * 64),
                       dict(candidate_sha256='d' * 64), dict(access_closed=False)):
            with self.subTest(change=change), patch.dict(self.review, change), self.assertRaises(SafeFailure):
                self.owner.binding = digest(self.review)
                with batch.storage_phase(self.binding, self.db):
                    self.fail('invalid scope')
        self.owner.confirm.assert_not_called()
        self.opener.assert_not_called()

    def test_resume_retains_individual_prompts(self):
        self.target('resume')
        with batch.storage_phase(self.binding, self.db, expected=self.expected, manifest=self.manifest):
            self.assertIsNone(self.db.objects.batch)
            self.db.objects.transfer(self.key, self.expected[self.key])
        self.owner.confirm.assert_called_once_with(
            'download private object from production', [*self.key, self.expected[self.key]], paid=True,
        )

    def test_import_only_exact_leased_journal_and_bytes(self):
        self.target('import')
        receipt = Receipt.__new__(Receipt)
        receipt.url, receipt.lease, receipt.owner, receipt.token = 'https://fixture.invalid/blob', 'lease', self.owner, 'test'
        state = dict(status='started', units={'relational': 'verified'}, original_bans={},
                     identity=dict(format=BINDING['format'], binding=digest(self.binding), manifest=self.manifest))
        unit = digest([self.manifest, self.key])
        def phase():
            return batch.storage_phase(self.binding, self.db, expected=self.expected,
                                       receipt=receipt, state=state, manifest=self.manifest)

        journal = self.enterContext(patch('production_receipt.build_opener')).return_value.open
        response = journal.return_value.__enter__.return_value
        response.read.side_effect = lambda: batch.canonical(state)
        with self.assertRaises(SafeFailure), phase():
            wrong = deepcopy(state)
            wrong['units'][unit] = 'verified'
            receipt.record(wrong)
        journal.assert_not_called()
        with phase():
            state['units'][unit] = 'pending'
            receipt.record(state)
            attrs = self.expected[self.key]
            self.db.objects.transfer(self.key, attrs, b'abc')
            self.assertEqual(self.db.objects.transfer(self.key, attrs), b'abc')
            state['units'][unit] = 'verified'
            receipt.record(state)
            self.assertEqual(storage.read_index(self.query, self.db.objects), self.expected)
        self.assertEqual(journal.call_count, 4)
        self.assertEqual(self.opener.call_count, 3)
        self.assertEqual(self.opener.call_args_list[0].args[0].get_header('X-upsert'), 'false')
        self.assertEqual(self.owner.confirm.call_count, 2)
        self.assertIsNone(receipt.batch)
