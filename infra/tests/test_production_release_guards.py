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
from test_production_qualification_activation import decision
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
            hosted_mail_suppressed=True,
        )
        o.journal['signing_key_id'] = 'signing'
        self.binding = release.binding_for(o, c)
        o.review['transfer_sha256'] = digest(self.binding)
        self.identity = dict(binding=digest(self.binding), manifest='d' * 64)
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
        self.activation = decision()[2]
        self.activation.update(
            target=dict(project_ref=o.ref, source_sha=self.binding['source_sha'], manifest_sha256='d' * 64),
            qualification_sha256=digest(report),
        )
        release.record('activation', self.activation)
        self.flags(o, c, 'activation-' + digest(self.activation), self.activation)
        self.verify = self.enterContext(patch.object(release, 'verify_probe'))
        self.auth = self.enterContext(patch.object(release, 'verify_auth'))
        self.db = self.enterContext(patch.object(release, 'production_db')).return_value
        self.enterContext(patch.object(release, 'private_archive'))
        self.enterContext(patch.object(release, 'load_capture', return_value=({}, {})))
        self.hold = self.enterContext(
            patch('production_qualification_activation.activate', return_value={'verified': True})
        )
        if self._testMethodName != 'test_hosted_gate_cannot_be_satisfied_locally':
            self.enterContext(patch.object(release, 'hosted_mail_suppressed'))

    def replace(self, key, data):
        (release.PRIVATE / (key + '.json')).unlink()
        release.record(key, data)

    def test_hosted_gate_cannot_be_satisfied_locally(self):
        stop = 'Hosted mail suppression is unapproved. Transfer, opening and activation are blocked.'
        self.o.review['hosted_suppression'] = {'schema': 1, 'approved': True}
        self.enterContext(patch.dict(os.environ, HOSTED_MAIL_SUPPRESSED='true'))
        edges = [
            self.enterContext(patch.object(release, name, side_effect=SafeFailure('Unexpected access.')))
            for name in ('record', 'local', 'binding_for', 'require_stage', 'production_db')
        ]
        load = self.enterContext(patch.object(release.Owner, 'load', side_effect=SafeFailure('Owner access.')))
        observe = Mock()
        for op in ('capture', 'import', 'resume', 'verify-copy', 'activate', 'plan', 'apply'):
            args = ['release', op, '--source', '.']
            if op in ('plan', 'apply'):
                args.extend(['--stage', 'open'])
                nested = lambda: release.terraform(self.o, self.c, 'open', op)
            elif op == 'activate':
                nested = lambda: release.activate(self.o, self.c)
            else:
                nested = lambda: release.transfer(self.o, self.c, op, observe)
            for call in (release.main, nested, lambda: release.checked_opening(self.o, self.c)):
                with self.subTest(op=op, entry=call.__name__), patch.object(sys, 'argv', args):
                    with self.assertRaises(SafeFailure) as caught:
                        call()
                    self.assertEqual(str(caught.exception), stop)
        for edge in [*edges, load, observe, self.auth, self.verify]:
            edge.assert_not_called()
        self.o.confirm.assert_not_called()
        self.hold.assert_not_called()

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
        self.verify.reset_mock()
        self.auth.reset_mock()
        release.activate(self.o, self.c)
        self.verify.assert_called_once()
        self.auth.assert_called_once()
        self.assertIs(self.hold.call_args.kwargs['execute'], self.db.execute)
        self.assertIs(self.hold.call_args.kwargs['readback'], self.db.query)

    def test_live_signup_blocks_both_paths(self):
        self.auth.side_effect = proofs.verify_auth
        for call in [release.checked_opening, release.activate]:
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
        self.hold.assert_not_called()

    def test_auth_settings_and_nonsecret_management_projection(self):
        origins = self.report['origins']
        managed = dict(
            origins['managed'],
            smtp_host=None,
            smtp_user=None,
            smtp_sender_name=None,
            smtp_port=None,
            smtp_admin_email=None,
            hook_send_email_enabled=True,
            hook_send_email_uri='synthetic',
        )
        self.o.review['default_domain'] = q.DOMAIN
        self.o.review['auth_config_sha256'] = proofs.auth_config_digest(managed)
        self.auth.side_effect = proofs.verify_auth

        def check(config, public=None, keys=None, review=None):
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
                proofs.verify_auth(self.o, review or origins)
                read.assert_called_once()

        check(managed)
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
            proofs.auth_config_digest(dict(managed, hook_send_email_enabled=False))
        for drift, reason in [
            (dict(disable_signup=False), 'Auth lifecycle'),
            (dict(external_phone_enabled=True), 'Auth lifecycle'),
            (dict(hook_send_email_enabled='true'), 'Incomplete management Auth'),
            (dict(hook_custom_access_token_enabled=True), 'SMTP or hook drift'),
            (dict(smtp_host='different'), 'SMTP or hook drift'),
            (dict(hook_send_email_enabled=False), 'SMTP or hook drift'),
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
        for call in (release.checked_opening, release.activate):
            with self.assertRaisesRegex(SafeFailure, 'Stale post-import'):
                call(self.o, self.c)
        self.hold.assert_not_called()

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
            ('activation-' + digest(self.activation), self.activation, release.activate),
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
        self.hold.assert_not_called()

    def test_activation_requires_valid_results_and_post_open_stage(self):
        with (
            patch.dict(self.o.review, availability_verified=True),
            self.assertRaisesRegex(SafeFailure, 'Missing evidence digest for availability_verified'),
        ):
            release.activate(self.o, self.c)
        invalid = release.local('availability-results')
        invalid['tests']['web']['frequency_seconds'] = 1
        self.replace('availability-results', invalid)
        with self.assertRaisesRegex(SafeFailure, 'availability test'):
            release.activate(self.o, self.c)
        self.replace('availability-results', self.results)
        self.replace('applied-availability', dict(candidate='wrong', stage='availability'))
        with self.assertRaisesRegex(SafeFailure, 'Stage receipt mismatch'):
            release.activate(self.o, self.c)
        self.hold.assert_not_called()

    def test_closed_or_expired_activation(self):
        self.replace('applied-open', dict(candidate='wrong', stage='open'))
        with self.assertRaisesRegex(SafeFailure, 'Stage receipt mismatch'):
            release.activate(self.o, self.c)
        self.replace('applied-open', dict(candidate=digest(self.c), stage='open'))
        with (
            patch.object(
                release,
                'checked_opening',
                return_value=(self.report, dict(self.binding, dispose_by='2001-01-01T00:00:00Z')),
            ),
            self.assertRaisesRegex(SafeFailure, 'Archive retention expired'),
        ):
            release.activate(self.o, self.c)
        self.hold.assert_not_called()

    def test_activation_target(self):
        self.replace('activation', dict(self.activation, target={}))
        with self.assertRaisesRegex(SafeFailure, 'Activation target mismatch'):
            release.activate(self.o, self.c)

    def test_no_transfer_without_monitored_receipt(self):
        (release.PRIVATE / 'applied-monitored.json').unlink()
        with (
            patch.object(release, 'require_stage', wraps=release.require_stage) as stage,
            self.assertRaisesRegex(SafeFailure, 'private regular owner file'),
        ):
            release.transfer(self.o, self.c, 'import', Mock())
        stage.assert_called_once_with('monitored', self.c)
        self.o.confirm.assert_not_called()

    def test_no_transfer_after_open(self):
        with (
            patch.object(release, 'restore', side_effect=SafeFailure('Unexpected restore call')) as restore,
            self.assertRaisesRegex(SafeFailure, 'Transfer window closed'),
        ):
            release.transfer(self.o, self.c, 'import', Mock())
        restore.assert_not_called()

    def test_availability_stage_rejects_drift_and_lifted_hold(self):
        o, c = self.prepare('availability')
        self.receipts(o, c)
        release.record('inputs-monitored', fixture('monitored')[2])
        with self.assertRaisesRegex(SafeFailure, 'Stage or evidence mismatch'):
            release.terraform(o, c, 'availability', 'plan')
        o.review['customers_held'] = True
        inputs = release.local('inputs-availability')
        inputs['config']['release_sha'] = 'changed'
        o.review['inputs_sha256'] = digest(inputs)
        self.replace('inputs-availability', inputs)
        with self.assertRaisesRegex(SafeFailure, 'Unapproved post-open drift'):
            release.terraform(o, c, 'availability', 'plan')
