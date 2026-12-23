"""Exercise every release edge with independently pinned synthetic records."""

import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_evidence as proofs
import production_release as release
import test_production_qualification as q
import test_production_release as integration
from pooler import SafeFailure
from production_authority import digest
from test_production_terraform import fixture


class Guards(unittest.TestCase):
    prepare = integration.Release.prepare
    proof = integration.Release.proof
    receipts = integration.Release.receipts
    flags = integration.Release.flags

    def setUp(self):
        self.enterContext(patch.dict(os.environ, {'PATH': os.environ['PATH']}, clear=True))
        integration.Release.setUp(self)
        o, c = self.prepare('open')
        self.o, self.c = o, c
        o.review['default_domain'] = q.DOMAIN
        o.review.update(
            cutoff='2020-01-01T00:00:00Z',
            dispose_by='2099-01-01T00:00:00Z',
            manifest_sha256='d' * 64,
            verification_id='verification',
            opening_reviewed=True,
        )
        o.journal['signing_key_id'] = 'signing'
        self.binding = release.binding_for(o, c)
        o.review['transfer_sha256'] = digest(self.binding)
        self.identity = dict(format='tonyai-account-transfer-v2', binding=digest(self.binding), manifest='d' * 64)
        release.record('capture-receipt', self.identity)
        self.reconciled = dict(identity=self.identity, proof='f' * 64, bans_sha256=digest({}))
        release.record('reconciled', self.reconciled)
        receipt = self.enterContext(patch.object(release, 'Receipt'))
        receipt.return_value.read.return_value = dict(
            identity=self.identity,
            proof='f' * 64,
            original_bans={},
            status='complete',
            units={'relational': 'verified'},
        )
        report = q.fixture()
        self.report = report
        report['target'].update(
            qa_project=o.policy['qa_project_ref'],
            default_domain=o.review['default_domain'],
            api_digest=c['api_digest'],
            web_digest=c['web_digest'],
        )
        o.review['qualification_sha256'] = digest(report)
        release.record('qualification', report)
        self.receipts(o, c)
        for gate in proofs.TRANSFER:
            self.proof(o, c, gate)
        for gate, section in [
            ('dns_chain', 'dns'),
            ('alert_receipt', 'monitoring'),
            ('restore_drill', 'recovery'),
            ('mail_delivery', 'mail'),
            ('origin_checks', 'origins'),
            ('cleanup', 'probe'),
            ('no_demo_loaded', 'after_load'),
        ]:
            self.proof(o, c, gate, report[section])
        self.flags(o, c, 'qualification', report)
        post = proofs.post_import_receipt(
            o, c, self.reconciled, dict(status='PRIVILEGES_CHECKED', identity='postgres', library_skipped=0)
        )
        release.record('db-post-import-owner-check', post)
        self.proof(o, c, 'post_import_verified', post)
        for stage in ('open', 'availability', 'monitored'):
            release.record(
                'applied-' + stage, dict(candidate=digest(c), stage=stage, inputs=digest(fixture(stage)[2]))
            )
        self.results = report['monitoring']
        release.record('availability-results', self.results)
        self.proof(o, c, 'availability_verified', self.results)
        self.flags(o, c, 'availability', self.results)
        self.verify = self.enterContext(patch.object(release, 'verify_probe'))
        self.auth = self.enterContext(patch.object(release, 'verify_auth'))
        self.db = self.enterContext(patch.object(release, 'production_db')).return_value
        self.copy = self.enterContext(patch.object(release, 'restore', return_value=self.reconciled))
        self.enterContext(patch.object(release, 'private_archive'))
        self.enterContext(patch.object(release, 'load_capture', return_value=({}, {})))

    def replace(self, key, data):
        (release.PRIVATE / (key + '.json')).unlink()
        release.record(key, data)

    def test_cutover_authority(self):
        for op in (*release.TRANSFER_OPERATIONS, 'open'):
            for drift in (dict(approved_operation=None), dict(access_closed=False), dict(project_ref='x'*20),
                          dict(candidate_sha256='0'*64), dict(activation_sha256='a'*64)):
                with (self.subTest(op=op, drift=drift), patch.dict(self.o.review, approved_operation=op),
                      patch.dict(self.o.review, drift), self.assertRaisesRegex(SafeFailure, 'approved operation')):
                    if op == 'open':
                        release.terraform(self.o, self.c, 'open', 'apply')
                    else:
                        release.transfer(self.o, self.c, op, Mock())
        with self.assertRaisesRegex(SafeFailure, 'Unsupported transfer'):
            release.transfer(self.o, self.c, 'activate', Mock())
        with patch.object(self.o, 'verified', False), self.assertRaisesRegex(SafeFailure, 'approved operation'):
            release.checked_opening(self.o, self.c)
        self.assertNotIn('activate', release.ACTIONS)
        self.assertFalse(hasattr(release, 'activate'))
        self.o.confirm.assert_not_called()

    def test_opening_compares_identity_digest_bans_and_images(self):
        for key in ('identity', 'bans_sha256'):
            self.replace('reconciled', dict(self.reconciled, **{key: 'x'}))
            with self.subTest(key=key), self.assertRaisesRegex(SafeFailure, 'Opening evidence belongs'):
                release.checked_opening(self.o, self.c)
        self.replace('reconciled', self.reconciled)
        with (
            patch.dict(self.o.review, qualification_sha256='c' * 64),
            self.assertRaisesRegex(SafeFailure, 'Opening evidence belongs'),
        ):
            release.checked_opening(self.o, self.c)
        self.report['target']['web_digest'] = 'different'
        self.replace('qualification', self.report)
        self.o.review['qualification_sha256'] = digest(self.report)
        with self.assertRaisesRegex(SafeFailure, 'Opening image digest mismatch'):
            release.checked_opening(self.o, self.c)

    def test_archive_intent_blocks_opening(self):
        release.record('disposal-started', {})
        with self.assertRaisesRegex(SafeFailure, 'disposal started'):
            release.checked_opening(self.o, self.c)

    def test_fresh_readbacks_and_guarded_writer(self):
        release.checked_opening(self.o, self.c)
        self.verify.assert_called_once()
        self.auth.assert_called_once()
        self.assertTrue(self.copy.call_args.kwargs['verify_only'])
        self.copy.return_value = dict(self.reconciled, proof='a' * 64)
        with self.assertRaisesRegex(SafeFailure, 'Independent opening verification differs'):
            release.checked_opening(self.o, self.c)

    def test_live_signup_blocks_both_paths(self):
        self.auth.side_effect = proofs.verify_auth
        for call in [release.checked_opening,]:
            with (
                patch('production_build.getpass.getpass', return_value='sb_publishable_synthetic'),
                patch(
                    'production_build.request',
                    side_effect=[(401, b''), (200, json.dumps(self.report['origins']['public']))],
                ),
                patch('cloud_ops.request', return_value=(200, b'{"disable_signup":false}')) as actual,
                self.assertRaisesRegex(SafeFailure, 'disable signup'),
            ):
                call(self.o, self.c)
            actual.assert_called_once()

    def test_auth_settings_and_nonsecret_management_projection(self):
        origins = self.report['origins']
        managed = dict(
            origins['managed'],
            smtp_host=None,
            smtp_user=None,
            smtp_sender_name=None,
            smtp_port=None,
            smtp_admin_email=None,
            hook_send_email_enabled=False,
            hook_send_email_uri=None,
        )
        self.o.review['default_domain'] = q.DOMAIN
        self.o.review['auth_config_sha256'] = proofs.auth_config_digest(managed)
        opened = dict(managed, external_email_enabled=True)
        self.o.review['open_auth_config_sha256'] = proofs.auth_config_digest(opened)
        self.auth.side_effect = proofs.verify_auth

        def check(config, public=None, keys=None, review=None, opened=False):
            with (
                patch(
                    'production_build.browser',
                    return_value=dict(
                        NEXT_PUBLIC_SUPABASE_URL=q.PROJECT, NEXT_PUBLIC_SUPABASE_ANON_KEY='fake'
                    ),
                ),
                patch('getpass.getpass', return_value='synthetic'),
                patch(
                    'cloud_ops.request',
                    side_effect=[
                        (200, json.dumps(public or origins['public'])),
                        (200, json.dumps(dict(keys=keys or origins['jwks']))),
                    ],
                ),
                patch('secure_transport.json_request', return_value=config) as read,
            ):
                proofs.verify_auth(self.o, review or origins, opened=opened)
                read.assert_called_once()

        check(managed)
        allowed = dict(origins['public'], external=dict(origins['public']['external'], email=True))
        check(opened, public=allowed, opened=True)
        with self.assertRaisesRegex(SafeFailure, 'disable signup'):
            check(opened, public=allowed)
        with self.assertRaisesRegex(SafeFailure, 'Auth lifecycle'):
            check(managed, public=allowed, opened=True)
        key = dict(origins['jwks'][0], kid='rotated')
        for overrides, reason in [
            (dict(public=dict(origins['public'], new_setting=True)), 'Public Auth settings differ'),
            (dict(keys=[key]), 'asymmetric JWKS'),
            (dict(keys=[*origins['jwks'], key]), 'Public signing keys differ'),
            (
                dict(review=dict(origins, managed=dict(origins['managed'], jwt_exp=1))),
                'Managed Auth settings differ',
            ),
        ]:
            with self.subTest(reason=reason), self.assertRaisesRegex(SafeFailure, reason):
                check(managed, **overrides)
        for flag in ('external_acme_enabled', 'hook_custom_access_token_enabled', 'hook_custom_access_token_uri'):
            before, after = ('https://one.invalid', 'https://two.invalid') if flag.endswith('_uri') else (False, True)
            self.assertNotEqual(
                proofs.auth_config_digest(dict(managed, **{flag: before})),
                proofs.auth_config_digest(dict(managed, **{flag: after})),
                flag + ' missing from pin',
            )
        with self.assertRaisesRegex(SafeFailure, 'SMTP or hook drift'):
            proofs.auth_config_digest(dict(managed, hook_send_email_enabled=True))
        for drift, reason in [
            (dict(disable_signup=False), 'Auth lifecycle'),
            (dict(external_phone_enabled=True), 'Auth lifecycle'),
            (dict(hook_send_email_enabled='true'), 'Incomplete management Auth'),
            (dict(hook_custom_access_token_enabled=True), 'SMTP or hook drift'),
            (dict(smtp_host='different'), 'SMTP or hook drift'),
            (dict(hook_send_email_enabled=True), 'SMTP or hook drift'),
        ]:
            with self.subTest(change=drift), self.assertRaisesRegex(SafeFailure, reason):
                check(dict(managed, **drift))

    def test_post_import_check_cannot_precede_reconciliation(self):
        post = release.local('db-post-import-owner-check')
        with self.assertRaisesRegex(SafeFailure, 'Incomplete post-import'):
            proofs.post_import_receipt(self.o, self.c, self.reconciled, dict(post['result'], library_skipped=False))
        with self.assertRaisesRegex(SafeFailure, 'Incomplete post-import'):
            proofs.post_import_receipt(
                self.o, self.c, self.reconciled, dict(post['result'], library_skipped=1)
            )
        self.assertEqual(
            post.get('reconciled_sha256'), digest(self.reconciled), 'receipt lost reconciliation pin'
        )
        for field in ('identity', 'status'):
            with self.assertRaisesRegex(SafeFailure, 'Incomplete post-import'):
                proofs.post_import_receipt(
                    self.o, self.c, self.reconciled, dict(post['result'], **{field: 'wrong'})
                )
        self.replace('reconciled', dict(self.reconciled, objects=9))
        for call in (release.checked_opening,):
            with self.assertRaisesRegex(SafeFailure, 'Stale post-import'):
                call(self.o, self.c)

    def test_wrong_verification_and_expired_disposal(self):
        with (
            patch.dict(self.o.review, verification_id='wrong'),
            self.assertRaisesRegex(SafeFailure, 'different transfer or target'),
        ):
            release.checked_opening(self.o, self.c)
        self.o.review['dispose_by'] = '2020-01-02T00:00:00Z'
        binding = release.binding_for(self.o, self.c)
        self.identity.update(binding=digest(binding))
        self.replace('capture-receipt', self.identity)
        self.replace('reconciled', self.reconciled)
        intent = dict(identity=self.identity, proof=self.reconciled['proof'])
        release.record('disposal-started', intent)
        release.record('disposed', dict(intent=intent, completed_at='2020-01-03T00:00:00Z'))
        with self.assertRaisesRegex(SafeFailure, 'disposal was overdue'):
            release.disposal(self.o, self.c, verify=True)

    def test_every_asserted_flag_pinned(self):
        for scope, record, call in [
            ('qualification', self.report, release.checked_opening),
        ]:
            gates = list(proofs.attestations(scope, record))
            self.assertGreaterEqual(len(gates), 6)
            for gate, _ in gates:
                with (
                    patch.dict(self.o.review, {gate: True}),
                    self.subTest(gate=gate),
                    self.assertRaisesRegex(SafeFailure, 'Missing evidence digest for ' + gate),
                ):
                    call(self.o, self.c)

    def test_no_transfer_without_monitored_receipt(self):
        self.o.review['approved_operation'] = 'import'
        (release.PRIVATE / 'applied-monitored.json').unlink()
        with (
            patch.object(release, 'require_stage', wraps=release.require_stage) as stage,
            self.assertRaisesRegex(SafeFailure, 'private regular owner file'),
        ):
            release.transfer(self.o, self.c, 'import', Mock())
        stage.assert_called_once_with('monitored', self.c)
        self.o.confirm.assert_not_called()

    def test_no_transfer_after_open(self):
        self.o.review['approved_operation'] = 'import'
        with (
            patch.object(release, 'restore', side_effect=SafeFailure('Unexpected restore call')) as restore,
            self.assertRaisesRegex(SafeFailure, 'Transfer window closed'),
        ):
            release.transfer(self.o, self.c, 'import', Mock())
        restore.assert_not_called()

    def test_availability_stage_rejects_drift_and_unverified_opening(self):
        o, c = self.prepare('availability')
        self.receipts(o, c)
        release.record('inputs-monitored', fixture('monitored')[2])
        with self.assertRaisesRegex(SafeFailure, 'Stage or evidence mismatch'):
            release.terraform(o, c, 'availability', 'plan')
        o.review['opening_verified'] = True
        inputs = release.local('inputs-availability')
        inputs['config']['release_sha'] = 'changed'
        o.review['inputs_sha256'] = digest(inputs)
        self.replace('inputs-availability', inputs)
        with self.assertRaisesRegex(SafeFailure, 'Unapproved post-open drift'):
            release.terraform(o, c, 'availability', 'plan')
