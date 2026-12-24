"""First opening only. No credentials, real accounts or provider calls."""

import hashlib
import os
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'infra/scripts'))
import production_authority as auth
import production_first_copy as first
import production_relational as rel
from production_qualification_auth import check_first_candidate
import production_release as release
from pooler import SafeFailure
from production_capture import Archive, capture, preflight
from production_transfer import restore, _guard_transaction
import test_production_release as integration
from test_production_relational import add, empty, source
from test_production_transfer import BINDING, GATES, TRANSFER, Remote, Store


def ledger():
    files = sorted((ROOT / 'packages/db/prisma/migrations').glob('*/migration.sql'))
    return [[p.parent.name, hashlib.sha256(p.read_bytes()).hexdigest()] for p in files[:115]]


def snapshots():
    qa, dest = source(), empty()
    for state in (qa, dest):
        state['catalog']['migrations'] = ledger()
        state['demo_clear'] = None
        for name in ('bucket_lifecycle_states', 'lifecycle_abandoned_artifacts'):
            state['catalog']['columns']['storage.' + name] = {}
    qa['catalog']['version'] = '170011'
    for index in range(8):
        uid = str(uuid4())
        org = qa['tables']['public.organisations'][0]['id']
        add(qa, 'public.profiles', id=uid, organisation_id=org, email=f'p{index}@example.invalid')
        add(qa, 'public.organisation_memberships', profile_id=uid, organisation_id=org, role='masterkey')
    for index in range(11):
        add(qa, 'public.storage_intents', bucket='evidence', object_path=f'held-{index}', kind='delete',
            attempts='0', created_at=qa['snapshot_at'], next_attempt_at=qa['snapshot_at'])
    return qa, dest


class Data(unittest.TestCase):
    def setUp(self):
        self.binding = dict(BINDING, first_copy=auth.FIRST_COPY, source_sha=auth.FIRST_SHA,
                            migrations_sha256=auth.FIRST_LEDGER)
        self.gates = dict(first_copy=auth.FIRST_COPY, **{k: v for k, v in GATES.items() if k not in TRANSFER})

    def test_only_exact_main_merge_of_reviewed_tree(self):
        base = '48463c645a68fe7abf03e27d699a494160063cc9'
        tree = '9d4b9018f5ede698b58bbbeb175dce7686cf0bd3'
        merge = 'b' * 40
        with patch('migration_binding.git') as read:
            read.return_value = f'{base} {auth.FIRST_SHA} {tree}\n'.encode()
            self.assertTrue(auth.first_release(merge))
            self.assertEqual(read.call_args.args[-1], merge)
            for wrong in [f'{base} {tree}', f'{auth.FIRST_SHA} {base} {tree}',
                          f'{base} {merge} {tree}', f'{base} {auth.FIRST_SHA} {merge}']:
                read.return_value = wrong.encode()
                self.assertFalse(auth.first_release(merge))

    def test_batch_pin_stays_in_transfer_identity(self):
        pin = 'a' * 64
        owner = Mock(review=dict(self.gates, cutoff=self.binding['cutoff'], dispose_by=self.binding['dispose_by'],
                                 storage_batch_sha256=pin), policy=dict(qa_project_ref=self.binding['source']),
                     ref=self.binding['destination'])
        binding = release.binding_for(owner, dict(source=dict(source_sha=auth.FIRST_SHA,
            migrations=[dict(name=n, sha256=h) for n, h in ledger()])))
        preflight(binding, owner.review)
        self.assertEqual(binding['storage_batch_sha256'], pin)
        with patch.dict(owner.review, storage_batch_sha256='0' * 64), self.assertRaises(SafeFailure):
            preflight(binding, owner.review)

    def test_only_linked_bulk_and_pre_rule_finals(self):
        qa, dest = snapshots()
        org = qa['tables']['public.organisations'][0]['id']
        add(qa, 'public.subsidiaries', id='company', organisation_id=org)
        category = 'Mobile Combustion'
        upload = add(qa, 'public.import_batches', id='upload', organisation_id=org, source='bulk',
                     state='sent', category=category)
        batch = add(qa, 'public.fuel_batches', id='batch', organisation_id=org, source='bulk',
                    subsidiary_id='company', category=category, import_batch_id='upload')
        record = add(qa, 'public.activity_records', fuel_batch_id='batch', subsidiary_id='company',
                     category=category, activity_type='fixture')
        add(qa, 'public.inventory_boundaries', id='boundary', organisation_id=org, reporting_year='2025',
            created_by='creator', frozen_at=qa['snapshot_at'], version='1')
        dataset = add(qa, 'public.report_datasets', id='dataset', schema_version='2',
                      organisation_id=org, boundary_id='boundary', selection='inventory', reporting_year='2025',
                      content='{"schemaVersion":2,"boundary":{"decision":"confirmed"},'
                              '"coverage":{"obligations":[],"gaps":[]}}', fingerprint_hex='abc',
                      captured_at='2026-11-07 21:00:00+00')
        issue = add(qa, 'public.report_issuances', id='issue', dataset_id='dataset', status='final',
                    organisation_id=org, reporting_year='2025', dataset_fingerprint_hex='abc', gaps='[]',
                    issued_by='creator', issued_at='2026-11-09 02:59:59+03')
        rel.validate_target(qa, dest)
        for row, change in [
            (upload, dict(organisation_id='other')), (upload, dict(state='draft')),
            (batch, dict(location_id='other')), (batch, dict(source='shell')),
            (batch, dict(subsidiary_id='other')), (batch, dict(category='Fuel')),
            (record, dict(reported_by_subsidiary_id='other')), (record, dict(import_batch_id='upload')),
            (issue, dict(issued_at='2026-11-09 03:00:00+03')), (issue, dict(gaps='[{}]')),
            (dataset, dict(schema_version='3')), (dataset, dict(captured_at='2026-11-09 00:01:00+00')),
        ]:
            with self.subTest(change=change), patch.dict(row, change), self.assertRaises(SafeFailure):
                rel.validate_target(qa, dest)

    def test_policy_scope(self):
        preflight(self.binding, self.gates)
        for change in [dict(first_copy=True), dict(api_recovery=False), dict(auth_quiet=False),
                       dict(writers_paused=False), dict(access_closed=False), dict(uploads_settled=False)]:
            with self.subTest(change=change), self.assertRaises(SafeFailure):
                preflight(self.binding, dict(self.gates, **change))
        for change in [dict(first_copy=None), dict(source_sha='0' * 40), dict(migrations_sha256='f' * 64)]:
            with self.subTest(change=change), self.assertRaises(SafeFailure):
                preflight(dict(self.binding, **change), self.gates)

    def test_copy_keeps_profiles_without_creating_logins(self):
        qa, dest = snapshots()
        profile = qa['tables']['public.profiles'][0]
        org, uid = profile['organisation_id'], profile['id']
        add(qa, 'public.invitation_issuances', profile_id=uid, organisation_id=org, open_key=uid + ':' + org,
            issued_at='2026-12-15 00:00:00+00', sent_at='2026-12-15 00:00:01+00', expiry_basis='issuance',
            expires_at='2026-12-21 00:00:00+00', verifier_digest='a' * 64)

        class Target(Store):
            def execute(self, sql):
                _guard_transaction(sql)
                super().execute(sql)
                self.snapshot['catalog'] = dest['catalog']

        target = Target(dest)
        target.original = qa
        receipt = Remote()
        with tempfile.TemporaryDirectory() as folder:
            archive = Archive(Path(folder), bytes(range(32)), self.binding)
            store = Store(qa)
            store.files = {('evidence', f'held-{n}'): bytes([n]) for n in range(11)}
            manifest = capture(self.binding, self.gates, store, target, archive, Mock())
            result = restore(archive, self.binding, manifest, target, receipt)
            self.assertEqual(result, restore(archive, self.binding, manifest, target, receipt, verify_only=True))
            invites = target.snapshot['tables']['public.invitation_issuances']
            self.assertEqual(invites, qa['tables']['public.invitation_issuances'])
            with patch.dict(invites[0], verifier_digest='b' * 64), self.assertRaises(SafeFailure):
                restore(archive, self.binding, manifest, target, receipt, verify_only=True)
            self.assertEqual(target.files, store.files)
            self.assertEqual(target.writes, 1)
            self.assertEqual(len(target.snapshot['tables']['auth.users']), 1)
            self.assertEqual(len(target.snapshot['tables']['public.profiles']), 9)
            target.snapshot['tables']['public.profiles'].pop()
            with self.assertRaises(SafeFailure):
                restore(archive, self.binding, manifest, target, receipt, verify_only=True)

    def test_tight_profile_and_catalog_exceptions(self):
        qa, dest = snapshots()
        for change in [
            lambda d: d.update(demo_clear=True),
            lambda d: d['tables']['public.organisation_memberships'][0].update(role='auditor'),
            lambda d: d['tables']['public.profiles'][-1].update(email='ONE@example.invalid'),
            lambda d: d['tables']['public.profiles'][-1].update(auth_sync_pending_since='pending'),
            lambda d: d['catalog']['migrations'].pop(),
            lambda d: d['catalog'].update(version='170010'),
            lambda d: d['catalog'].update(privileges=['changed']),
            lambda d: d['catalog']['columns'].update({'storage.unreviewed': {}}),
            lambda d: d.update(unsupported_auth=True),
        ]:
            data = deepcopy(qa)
            change(data)
            with self.assertRaises(SafeFailure):
                rel.validate_target(data, dest)
        query = Mock(return_value=qa)
        rel.capture(query, first_copy=True)
        sql = query.call_args.args[0]
        self.assertIn("'demo_clear', NULL::boolean", sql)
        for table in ('bucket_lifecycle_states', 'lifecycle_abandoned_artifacts'):
            self.assertIn("'" + table + "'", rel.EMPTY_STORES)

    def test_invitation_cutoff_and_delete_hold(self):
        qa, _ = snapshots()
        row = add(qa, 'public.invitation_issuances', profile_id='p', organisation_id='o', open_key='p:o',
                  issued_at='2026-12-15 00:00:00+00', expiry_basis='auth_link')
        rel.validate_source(qa)
        with patch.dict(row, verifier_digest='f' * 64), self.assertRaisesRegex(SafeFailure, 'legacy'):
            rel.validate_source(qa)
        row.update(expiry_basis='issuance', expires_at=qa['snapshot_at'], verifier_digest='a' * 64,
                   sent_at=row['issued_at'])
        rel.validate_source(qa)
        row['expires_at'] = '2026-12-16 01:02:03.000001+00'
        rel.validate_source(qa)
        for change in [dict(sent_at=None), dict(verifier_digest=None), dict(open_key='wrong')]:
            with patch.dict(row, change), self.assertRaises(SafeFailure):
                rel.validate_source(qa)
        row.update(used_at=qa['snapshot_at'], open_key=None)
        rel.validate_source(qa)
        with self.assertRaisesRegex(SafeFailure, 'held delete'):
            rel.validate_storage(qa, {})
        intent = qa['tables']['public.storage_intents'][0]
        for change in [dict(claimed_until=qa['snapshot_at']), dict(kind='upload'),
                       dict(next_attempt_at='2026-12-18 00:00:00+00')]:
            with patch.dict(intent, change), self.assertRaises(SafeFailure):
                rel.validate_source(qa)
        index = {('evidence', f'held-{n}'): {} for n in range(11)}
        short = deepcopy(qa)
        short['tables']['public.storage_intents'].pop()
        with self.assertRaisesRegex(SafeFailure, 'held delete'):
            rel.validate_storage(short, index)
        add(qa, 'public.evidence', storage_path='held-0')
        with self.assertRaisesRegex(SafeFailure, 'active file'):
            rel.validate_storage(qa, index)

    def test_only_one_exact_pending_migration(self):
        chain = ledger()
        self.assertEqual(auth.digest(chain), auth.FIRST_LEDGER)
        bundle = dict(source_sha=auth.FIRST_SHA, migrations=[dict(name=n, sha256=h) for n, h in chain])
        db = Mock()
        for migrated in (False, True):
            state = dict(empty=True, quiet=True, installer=True, finished=True,
                         ledger=chain if migrated else chain[:-1])
            db.query.return_value = state
            first.check_empty(db, bundle, migrated=migrated)
            sql = db.query.call_args.args[0]
            for table in (*rel.COLUMNS, 'storage.objects'):
                self.assertIn('NOT EXISTS (SELECT FROM ' + table + ')', sql)
            for change in [dict(empty=False), dict(quiet=False), dict(installer=False),
                           dict(finished=False), dict(ledger=chain[:-2]), dict(ledger=chain[::-1])]:
                db.query.return_value = dict(state, **change)
                with self.assertRaises(SafeFailure):
                    first.check_empty(db, bundle, migrated=migrated)

    def test_standalone_auth_rejects_crossed_candidates(self):
        source = dict(source_sha=auth.FIRST_SHA)
        acceptance = dict(source_sha=auth.FIRST_SHA, source_manifest_sha256=auth.digest(source))
        candidate = dict(source=source, project_ref='p' * 20, acceptance_sha256=auth.digest(acceptance))
        owner = Mock(ref=candidate['project_ref'], review=dict(acceptance_sha256=auth.digest(acceptance)))
        owner.review['candidate_sha256'] = auth.digest(candidate)
        check_first_candidate(owner, candidate, acceptance)
        for change in [dict(project_ref='q' * 20), dict(source=dict(source_sha='a' * 40)),
                       dict(acceptance_sha256='0' * 64), dict(source=dict(source, extra=True))]:
            crossed = dict(candidate, **change)
            owner.review['candidate_sha256'] = auth.digest(crossed)
            with self.assertRaises(SafeFailure):
                check_first_candidate(owner, crossed, acceptance)

    def test_restricted_api_cleanup_hold(self):
        ref = 'p' * 20
        env = [dict(name='SUPABASE_URL', value=f'https://{ref}.supabase.co'),
               dict(name='STORAGE_CLEANUP_HOLD', value='1')]
        template = dict(containers=[dict(env=env)])
        first.check_environment(template, 'api', ref, True)
        with self.assertRaises(SafeFailure):
            first.check_environment(template, 'api', 'q' * 20, True)
        env[1]['value'] = '0'
        with self.assertRaises(SafeFailure):
            first.check_environment(template, 'api', ref, True)

    def test_live_restrictions(self):
        addresses = ['8.8.8.8/32']
        ingress = dict(external=True, allowInsecure=False, customDomains=[dict(name=first.HOSTS['api'], bindingType='SniEnabled')],
                       ipSecurityRestrictions=[dict(action='Allow', ipAddressRange=addresses[0])])
        first.check_pair(ingress, 'api', addresses)
        for change in [dict(additionalPortMappings=[{}]), dict(external=False), dict(allowInsecure=True), dict(customDomains=[]), dict(ipSecurityRestrictions=[]),
                       dict(ipSecurityRestrictions=[dict(action='Deny', ipAddressRange=addresses[0])])]:
            with self.assertRaises(SafeFailure):
                first.check_pair(dict(ingress, **change), 'api', addresses)
        first.check_pair(dict(ingress, ipSecurityRestrictions=[]), 'api', [])


@patch.dict(os.environ, {'PATH': os.environ['PATH']}, clear=True)
class Rebind(unittest.TestCase):
    setUp = integration.Release.setUp
    prepare = integration.Release.prepare
    stage_report = integration.Release.stage_report

    def test_control_fix_keeps_the_original_candidate(self):
        from test_production_candidate import restricted_candidate

        owner, _ = self.prepare('tls')
        candidate = restricted_candidate(self, owner)
        candidate['source']['source_sha'] = auth.FIRST_SHA
        candidate['helper_sha'] = release.CONTROL_BASE
        acceptance = dict(source_sha=auth.FIRST_SHA, ci={}, apps=candidate['qa'])
        candidate['acceptance_sha256'] = auth.digest(acceptance)
        seal = {k: v for k, v in candidate.items() if k not in ('api_digest', 'web_digest')}
        release.record('acceptance', acceptance)
        release.record('candidate', candidate)
        release.record('seal', seal)
        for kind in release.KINDS:
            release.record('build-' + kind, dict(kind=kind, seal=auth.digest(seal), browser_scan=True,
                                                digest=candidate[kind + '_digest']))
        owner.review.update(first_copy=auth.FIRST_COPY, control_seal_helper_sha=release.CONTROL_BASE,
                            acceptance_sha256=auth.digest(acceptance), candidate_sha256=auth.digest(candidate))
        self.enterContext(patch.object(release, 'CONTROL_CANDIDATE', auth.digest(candidate)))
        self.enterContext(patch.object(release.Owner, 'load', return_value=owner))
        self.enterContext(patch.object(release, 'clean'))
        self.enterContext(patch.object(owner, 'verify'))
        self.enterContext(patch.object(release, 'clean_infra'))
        paths = (b'infra/scripts/production_terraform.py\0infra/scripts/production_release.py\0'
                 b'infra/tests/test_production_terraform.py\0infra/tests/test_production_first_copy.py\0'
                 b'infra/runbooks/14-production-release.md\0')
        git = self.enterContext(patch.object(release, 'git', return_value=paths))
        current = dict(seal, helper_sha=owner.review['helper_sha'])
        self.enterContext(patch.object(release, 'accepted', return_value=current))
        plan = self.enterContext(patch.object(release, 'terraform'))
        self.enterContext(patch.object(sys, 'argv', ['release', 'plan', '--source', '.', '--stage', 'tls']))
        release.main()
        plan.assert_called_once_with(owner, candidate, 'tls', 'plan')
        git.assert_any_call(ROOT, 'merge-base', '--is-ancestor', release.CONTROL_RUNNER, owner.review['helper_sha'])
        self.assertEqual(git.call_args.args[-2:], (release.CONTROL_RUNNER, owner.review['helper_sha']))
        for op in ('seal', 'build-api', 'build-web', 'bind-images'):
            with self.assertRaisesRegex(SafeFailure, 'scope'):
                release.check_control_runner(owner, op, True)
        with self.assertRaisesRegex(SafeFailure, 'scope'):
            release.check_control_runner(owner, 'plan', False)
        for key in ('candidate_sha256', 'control_seal_helper_sha'):
            with patch.dict(owner.review, {key: 'wrong'}), self.assertRaisesRegex(SafeFailure, 'scope'):
                release.main()
        with patch.dict(current, schema=True), self.assertRaisesRegex(SafeFailure, 'seal mismatch'):
            release.main()
        git.return_value = paths + b'infra/scripts/production_transfer.py\0'
        with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
            release.main()

    def test_tls_apply_then_open_without_fictional_predecessors(self):
        owner, candidate = self.prepare('tls')
        review = owner.review
        candidate['source']['source_sha'] = auth.FIRST_SHA
        report, _ = self.stage_report()
        tls = release.local('inputs-tls')
        tls['release']['source_sha'] = auth.FIRST_SHA
        prior = dict(tls['release'], source_sha=first.RESTRICTED_SHA, release_id='r001')
        release.record('restricted-baseline', prior)
        dns = report['dns']
        release.record('dns-tls', dns)
        review.update(first_copy=auth.FIRST_COPY, verification_id='verification', smtp_sha256=auth.digest(report['mail']),
                      dns_sha256=auth.digest(dns), restricted_ips=[review['operator_cidr']],
                      restricted_baseline_sha256=auth.digest(prior), candidate_sha256=auth.digest(candidate),
                      inputs_sha256=auth.digest(tls), tls_inputs_sha256=auth.digest(tls))
        owner.binding = auth.digest(review)
        local = release.local
        self.enterContext(patch.object(release, 'local', side_effect=lambda k: tls if k == 'inputs-tls' else local(k)))
        self.enterContext(patch.object(release, 'db_gates'))
        remote = self.enterContext(patch.object(release, 'Receipt')).return_value
        live = self.enterContext(patch.object(release, 'live_pair'))
        with self.assertRaisesRegex(SafeFailure, 'already initialized'):
            release.terraform(owner, candidate, 'tls', 'apply')
        release.invoke.assert_not_called()
        remote.read.return_value = None
        release.terraform(owner, candidate, 'tls', 'apply')
        self.assertEqual([call.args[1] for call in live.call_args_list], [prior, tls['release']])
        self.assertEqual(release.restricted_pair(owner, candidate), tls)
        opening = dict(tls, release=dict(tls['release'], release_id='r999'))
        first.check_open_inputs(tls, opening)
        for change in [dict(storage_cleanup_hold=False), dict(api_digest='bad'), dict(release_id=tls['release']['release_id'])]:
            with self.assertRaises(SafeFailure):
                first.check_open_inputs(tls, dict(opening, release=dict(opening['release'], **change)))
        with patch.dict(review, tls_inputs_sha256='changed'), self.assertRaises(SafeFailure):
            release.restricted_pair(owner, candidate)

        # The same TLS receipt and a sealed copy are required for the real open branch.
        release.record('inputs-open', opening)
        owner.journal['signing_key_id'] = 'signing'
        review.update(stage='open', approved_operation='open', opening_reviewed=True,
                      inputs_sha256=auth.digest(opening), manifest_sha256='d' * 64,
                      cutoff=BINDING['cutoff'], dispose_by=BINDING['dispose_by'],
                      restricted_origins_sha256=auth.digest(report['origins']))
        binding = release.binding_for(owner, candidate)
        identity = dict(format=rel.FORMAT, binding=auth.digest(binding), manifest=review['manifest_sha256'])
        reconciled = dict(identity=identity, proof='e' * 64, bans_sha256=auth.digest({}))
        remote.read.return_value = dict(identity=identity, status='complete', units=dict(relational='verified'),
                                        proof=reconciled['proof'], original_bans={})
        report['target'].update(source_sha=auth.FIRST_SHA, manifest_sha256=review['manifest_sha256'],
                                api_digest=candidate['api_digest'], web_digest=candidate['web_digest'])
        evidence = {key: report[key] for key in ('target', 'dns', 'origins', 'mail')}
        review['qualification_sha256'] = auth.digest(evidence)
        owner.binding = auth.digest(review)
        for name, data in [('restricted-origins', report['origins']), ('qualification', evidence),
                           ('reconciled', reconciled), ('capture-receipt', identity)]:
            release.record(name, data)
        release.invoke.reset_mock()
        with (
            patch.object(release, 'production_db'),
            patch.object(release, 'private_archive'),
            patch.object(release, 'verify_auth') as verify,
            patch.object(release, 'verify_probe', side_effect=AssertionError('Unexpected probe')),
            patch.object(release, 'restore') as readback,
            patch.object(release.getpass, 'getpass', return_value='synthetic'),
            patch.object(release, 'json_request', return_value={'external_email_enabled': False}) as policy,
        ):
            readback.return_value = dict(reconciled, proof='a' * 64)
            with self.assertRaisesRegex(SafeFailure, 'Independent opening'):
                release.terraform(owner, candidate, 'open', 'plan')
            release.invoke.assert_not_called()
            policy.assert_not_called()
            readback.return_value = reconciled
            release.terraform(owner, candidate, 'open', 'apply')
            self.assertEqual(readback.call_args.kwargs, dict(verify_only=True, probe=None))
            self.assertTrue(verify.call_args.kwargs['opened'])
            self.assertEqual(policy.call_args.kwargs['body'], dict(external_email_enabled=True))
            self.assertEqual(release.local('production-release')['initialization']['identity'], identity)
