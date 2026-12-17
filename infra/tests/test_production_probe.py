"""Read-only hosted probe rehearsal with controlled in-memory HTTP responses."""

import base64
import json
import sys
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_probe as probe
from pooler import SafeFailure
from production_authority import digest

REF = 'p' * 20
HOST = 'https://' + REF + '.supabase.co'


def plan():
    record = dict(
        target=dict(project_ref=REF, source_sha='a' * 40, manifest_sha256='b' * 64),
        tenants=[{k: str(uuid4()) for k in probe.FIELDS} for _ in range(2)],
        object_checks={b: dict(size=1, sha256=probe.hashlib.sha256(b'x').hexdigest()) for b in probe.BUCKETS},
        run=str(uuid4()),
        disabled_user=str(uuid4()),
        transfer_sealed=True,
        ingress_restricted=True,
        audited_fixtures_only=True,
        two_single_grant_users=True,
        disabled_user_verified=True,
        all_subsidiaries_exist=True,
        four_objects_verified=True,
    )
    for tenant, role in zip(record['tenants'], ('standard_user', 'super_admin')):
        tenant['role'] = role
    record['before'] = dict.fromkeys(
        'organisations companies users identities profiles memberships grants objects'.split(), 0
    )
    record['created'] = probe.fixture_inventory(record)
    return record


def synthetic_session(user, issuer=HOST):
    claims = dict(
        iss=issuer + '/auth/v1',
        sub=user,
        exp=int(time.time()) + 600,
        aud='authenticated',
        role='authenticated',
    )
    return 'unused.' + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=') + '.unused'


class ProbeTests(unittest.TestCase):
    def setUp(self):
        db = patch('production_release.production_db')
        self.objects = db.start().return_value.objects
        self.objects.transfer.return_value = b'x'
        self.addCleanup(db.stop)
        self.plan = plan()
        self.owner = SimpleNamespace(
            verified=True,
            ref=REF,
            policy={'qa_project_ref': 'q' * 20},
            review=dict(probe_sha256=digest(self.plan)),
            confirm=Mock(),
        )
        self.keys = [
            'sb_publishable_synthetic',
            *[synthetic_session(t['user']) for t in self.plan['tenants']],
            synthetic_session(self.plan['disabled_user']),
        ]
        self.results = []
        for tenant in self.plan['tenants']:
            self.results += [
                (200, [{'id': tenant['allowed']}]),
                (200, {'id': tenant['allowed']}),
                (404, {'code': 'subsidiary_not_found'}),
                (404, {'code': 'subsidiary_not_found'}),
                *[(403, {'code': 'AccessDenied'}) for _ in range(4)],
            ]
        self.results.append((401, {'code': 'account_disabled'}))

    def test_object_or_role_missing(self):
        self.objects.transfer.return_value = b''
        with self.assertRaisesRegex(SafeFailure, 'fixture object readback'):
            probe.run(self.owner, self.plan)
        self.plan['tenants'][1]['role'] = 'standard_user'
        with self.assertRaisesRegex(SafeFailure, 'distinct probe roles'):
            probe.fixture_inventory(self.plan)

    def test_positive_controls_and_denials(self):
        with (
            patch.object(probe, '_hidden', side_effect=self.keys),
            patch.object(probe, '_get', side_effect=self.results) as reader,
        ):
            result = probe.run(self.owner, self.plan)
        self.assertEqual(self.owner.confirm.call_count, 17)
        self.assertEqual(reader.call_count, 17)
        for call in reader.call_args_list:
            url, headers = call.args
            self.assertTrue(url.startswith((HOST + '/', probe.API + '/api/v1/')))
            self.assertEqual('apikey' in headers, url.startswith(HOST + '/'))
        self.assertNotIn('unused', str(self.owner.confirm.call_args_list) + str(result))
        self.assertNotIn(self.plan['tenants'][0]['user'], str(result))
        with self.assertRaises(SafeFailure):
            probe.require_probe_receipt(result, **self.plan['target'])
        result['cleanup'] = dict(
            absence=dict.fromkeys(
                'organisations companies users identities profiles memberships grants objects'.split(), 0
            ),
            removed_inventory_sha256=digest(self.plan['created']),
            remaining_ids=[],
            remaining_objects=[],
            audit_preserved=True,
            accounts_removed=True,
            grants_removed=True,
            no_extra_mutations=True,
            baseline_reverified=True,
            storage_absence_verified=True,
        )
        probe.require_probe_receipt(result, **self.plan['target'])

    def test_absence_query_validates_scope_and_rejects_leftovers(self):
        query = probe.absence_query(self.plan)
        self.assertIn(self.plan['run'], query)
        for user in self.plan['created']['ids']:
            self.assertIn(user, query)
        self.assertNotIn('DELETE', query)
        for field in self.plan['before']:
            with self.assertRaises(SafeFailure):
                probe.require_absence({**self.plan['before'], field: 1})
        with self.assertRaises(SafeFailure):
            probe.absence_query(dict(self.plan, run='not-a-uuid'))

    def test_no_read_without_exact_approval(self):
        self.owner.confirm.side_effect = SafeFailure('denied')
        with patch.object(probe, '_hidden', side_effect=self.keys), patch.object(probe, '_get') as reader:
            with self.assertRaises(SafeFailure):
                probe.run(self.owner, self.plan)
            reader.assert_not_called()

    def test_crossed_issue_or_wrong_session(self):
        for key in [
            synthetic_session(self.plan['tenants'][0]['user'], 'https://qa.supabase.co'),
            self.keys[2],
        ]:
            with (
                patch.object(probe, '_hidden', side_effect=[self.keys[0], key]),
                patch.object(probe, '_get') as reader,
            ):
                with self.assertRaises(SafeFailure):
                    probe.run(self.owner, self.plan)
                reader.assert_not_called()

    def test_wrong_project_or_fixture_reuse_stops_before_prompts(self):
        for change in (
            {'run': 'bad'},
            {'ingress_restricted': False},
            {'target': {'project_ref': 'q' * 20}},
            {'created': {}},
            {'tenants': self.plan['tenants'][:1] * 2},
        ):
            record = dict(self.plan, **change)
            self.owner.review['probe_sha256'] = digest(record)
            with patch.object(probe, '_hidden') as prompt, self.assertRaises(SafeFailure):
                probe.run(self.owner, record)
            prompt.assert_not_called()

    def test_leaks_false_negatives_and_bad_codes(self):
        for index, response in [
            (0, (200, [])),
            (0, (200, [{'id': x['allowed']} for x in self.plan['tenants']])),
            (1, (401, {})),
            (2, (200, {'id': 'ungranted'})),
            (3, (404, {'code': 'wrong_route'})),
            (5, (200, {})),
            (6, (400, {'code': 'invalidJWT'})),
            (16, (401, {'code': 'expired'})),
        ]:
            rows = self.results.copy()
            rows[index] = response
            with (
                self.subTest(index=index),
                patch.object(probe, '_hidden', side_effect=self.keys),
                patch.object(probe, '_get', side_effect=rows) as reader,
                self.assertRaises(SafeFailure),
            ):
                probe.run(self.owner, self.plan)
            self.assertEqual(reader.call_count, index + 1)
