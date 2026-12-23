"""Manual command integration with real stage validation and fake providers."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_evidence as proofs
import production_release as release
from pooler import SafeFailure
from test_production_qualification import fixture as evidence
from test_production_terraform import PRODUCTION, fixture


@patch.dict(os.environ, {'PATH': os.environ['PATH']}, clear=True)
class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        policy = root / 'policy.json'
        policy.write_text(json.dumps(PRODUCTION))
        for name, value in [
            ('hosted_target.PRODUCTION_PATH', policy),
            ('production_release.PRIVATE', root),
            ('production_release.invoke', Mock()),
            ('production_release.verify_runtime', Mock()),
        ]:
            mocked = patch(name, value)
            mocked.start()
            self.addCleanup(mocked.stop)

    def prepare(self, stage):
        lane, backend, inputs, permit, journal, review = fixture(stage)
        review.update(
            operator_cidr=permit['operator_cidr'],
            stage=stage,
            inputs_sha256=release.digest(inputs),
            previous_stage_verified=True,
            migrations_verified=True,
            runtime_privileges_verified=True,
            access_closed=True,
        )
        owner = release.Owner(review, PRODUCTION, backend, journal)
        owner.verified = True
        owner.confirm = Mock()
        candidate = dict(
            project_ref=owner.ref,
            helper_sha='e' * 40,
            source=dict(source_sha=permit['source_sha'], migrations=[dict(name='fixture', sha256='abc')]),
            api_digest=permit['api_digest'],
            web_digest=permit['web_digest'],
        )
        review.update(candidate_sha256=release.digest(candidate), approved_operation=stage)
        release.record('inputs-' + stage, inputs)
        return owner, candidate

    def proof(self, owner, candidate, gate, subject=None):
        path = release.PRIVATE / ('proof-' + gate + '.json')
        data = {'observation': 'synthetic'}
        if gate in ('rehearsal', 'gotrue_rehearsal'):
            log = path.with_suffix('.log')
            from test_production_evidence import rehearsal_data

            raw, data = rehearsal_data(candidate, gate)
            log.write_bytes(raw)
            log.chmod(0o600)
        if not path.exists():
            release.save_private(
                path,
                dict(
                    candidate=release.digest(candidate),
                    project_ref=owner.ref,
                    gate=gate,
                    subject=release.digest(subject),
                    evidence=data,
                ),
            )
        owner.review[gate] = hashlib.sha256(path.read_bytes()).hexdigest()

    def flags(self, owner, candidate, scope, record):
        for gate, subject in proofs.attestations(scope, record):
            self.proof(owner, candidate, gate, subject)

    def receipts(self, owner, candidate):
        records = {}
        for op, status in proofs.STATUS.items():
            record = proofs.db_receipt(
                owner,
                candidate,
                op,
                dict(
                    status=status,
                    library_skipped=0,
                    identity='postgres' if op == 'owner-check' else 'tonyai_runtime',
                ),
            )
            if not (release.PRIVATE / ('db-' + op + '.json')).exists():
                release.record('db-' + op, record)
            records[op] = release.digest(record)
        self.proof(owner, candidate, 'runtime_privileges_verified', records)
        self.proof(owner, candidate, 'migrations_verified', records['migrate'])

    def test_cli_activation_retired(self):
        with (patch.object(release.Owner, 'load') as load,
              patch.object(sys, 'argv', ['release', 'activate', '--source', '.']),
              patch.object(sys, 'stderr'), self.assertRaises(SystemExit)):
            release.main()
        load.assert_not_called()

    def cli_fixture(self):
        owner, candidate = self.prepare('monitored')
        acceptance = {'ci': {}, 'apps': {}, 'source_sha': candidate['source']['source_sha']}
        owner.review.update(helper_sha=candidate['helper_sha'], acceptance_sha256=release.digest(acceptance))
        release.record('acceptance', acceptance)
        release.record('seal', {})
        self.enterContext(patch.object(release.Owner, 'load', return_value=owner))
        self.enterContext(patch.object(release, 'accepted', return_value={}))
        self.enterContext(patch.object(release, 'candidate_for', return_value=candidate))
        self.enterContext(patch.object(release, 'clean'))
        self.enterContext(patch.object(owner, 'verify'))
        return owner, candidate

    def test_cli_rehearse_uses_no_live_verification(self):
        owner, candidate = self.cli_fixture()
        with (
            patch.object(sys, 'argv', ['release', 'rehearse', '--source', '.']),
            patch.object(release, 'rehearse') as run,
            patch.object(release, 'observe') as live,
        ):
            release.main()
            run.assert_called_once_with(release.PRIVATE, owner, candidate, Path.cwd())
            owner.verify.assert_not_called()
            live.assert_not_called()

    def test_runtime_runner_scope_and_tree(self):
        owner, _ = self.prepare('runtime')
        owner.review.update(helper_sha='b' * 40, runtime_seal_helper_sha=release.SEALED_HELPER)
        paths = (
            b'infra/scripts/production_release.py\0infra/tests/test_production_release.py\0'
            b'infra/runbooks/14-production-release.md\0'
        )
        with (
            patch.object(release, 'clean_infra') as pristine,
            patch.object(release, 'git', return_value=paths) as git,
            patch.object(release, 'committed', return_value=Path(release.__file__).read_bytes()) as script,
        ):
            release.check_runtime_runner(owner, 'plan', 'runtime')
            pristine.assert_called_once_with(owner)
            self.assertEqual(git.call_args_list[0].args, (
                release.ROOT, 'merge-base', '--is-ancestor', release.DIAGNOSTICS_HELPER, 'b' * 40,
            ))
            self.assertEqual(git.call_args.args[-2:], (release.DIAGNOSTICS_HELPER, 'b' * 40))
            for unexpected in (
                paths + b'infra/scripts/production_terraform.py\0',
                paths + b'apps/api/Dockerfile\0',
                paths.split(b'\0', 1)[1],
            ):
                git.return_value = unexpected
                with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
                    release.check_runtime_runner(owner, 'apply', 'runtime')
            git.return_value = paths
            script.return_value = b'other'
            with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
                release.check_runtime_runner(owner, 'plan', 'runtime')
            with self.assertRaisesRegex(SafeFailure, 'scope'):
                release.check_runtime_runner(owner, 'seal', 'runtime')
            for key, value in (
                ('stage', 'restricted'), ('access_closed', False), ('runtime_seal_helper_sha', 'c' * 40),
            ):
                with patch.dict(owner.review, {key: value}), self.assertRaisesRegex(SafeFailure, 'scope'):
                    release.check_runtime_runner(owner, 'plan', 'runtime')

    def test_cli_runtime_runner_keeps_original_evidence(self):
        from test_production_candidate import restricted_candidate

        owner, _ = self.prepare('runtime')
        candidate = restricted_candidate(self, owner)
        candidate['helper_sha'] = release.SEALED_HELPER
        seal = {k: v for k, v in candidate.items() if k not in ('api_digest', 'web_digest')}
        acceptance = dict(source_sha=seal['source']['source_sha'], ci={}, apps=seal['qa'])
        seal['acceptance_sha256'] = candidate['acceptance_sha256'] = release.digest(acceptance)
        owner.review.update(
            runtime_seal_helper_sha=release.SEALED_HELPER,
            acceptance_sha256=release.digest(acceptance),
            candidate_sha256=release.digest(candidate),
        )
        for kind in release.KINDS:
            release.record('build-' + kind, dict(
                digest=candidate[kind + '_digest'], kind=kind, seal=release.digest(seal), browser_scan=True,
            ))
        release.record('acceptance', acceptance)
        release.record('candidate', candidate)
        release.record('seal', seal)
        self.receipts(owner, candidate)
        for gate in release.GATES:
            self.proof(owner, candidate, gate)
        before = {p: p.read_bytes() for p in release.PRIVATE.iterdir()}
        owner = release.Owner(owner.review, owner.policy, owner.backend, owner.journal)
        self.enterContext(patch.object(release.Owner, 'load', return_value=owner))
        self.enterContext(patch.object(release, 'clean'))
        verify = self.enterContext(
            patch.object(owner, 'verify', side_effect=lambda: setattr(owner, 'verified', True))
        )

        def run(op, *args):
            with patch.object(sys, 'argv', ['release', op, '--source', '.', *args]):
                release.main()

        with patch.object(release, 'observe', side_effect=AssertionError('Unexpected live read')):
            for args in [('seal',), ('migrate', '--engine', '.'), ('plan', '--stage', 'restricted')]:
                with self.assertRaisesRegex(SafeFailure, 'scope'):
                    run(*args)
        verify.assert_not_called()
        scope = self.enterContext(patch.object(release, 'check_runtime_runner'))
        fresh = dict(seal, helper_sha=owner.review['helper_sha'])

        def observed(*args):
            self.assertTrue(owner.verified)
            return fresh

        live = self.enterContext(patch.object(release, 'check_release', side_effect=observed))
        for key, value in [('helper_sha', release.SEALED_HELPER), ('schema', True), ('qa', {}), ('source', {})]:
            with patch.dict(fresh, {key: value}), self.assertRaisesRegex(SafeFailure, 'original seal'):
                run('plan', '--stage', 'runtime')
        for gate, reason in (
            ('candidate_sha256', 'Candidate does not match'),
            ('rehearsal', 'Private artifact mismatch for rehearsal'),
            ('gotrue_rehearsal', 'Private artifact mismatch for gotrue_rehearsal'),
            ('runtime_privileges_verified', 'Private artifact mismatch for runtime_privileges_verified'),
        ):
            with patch.dict(owner.review, {gate: '0' * 64}), self.assertRaisesRegex(SafeFailure, reason):
                run('apply', '--stage', 'runtime')
        local = release.local
        for name, updates, reason in (
            ('seal', dict(helper_sha='d' * 40), 'original seal'),
            ('build-web', dict(seal=release.digest(fresh)), 'Expected promoted QA API'),
        ):
            def altered(key):
                return dict(local(key), **updates) if key == name else local(key)

            with patch.object(release, 'local', side_effect=altered), self.assertRaisesRegex(SafeFailure, reason):
                run('plan', '--stage', 'runtime')
        release.invoke.assert_not_called()
        for op in ('plan', 'apply'):
            live.reset_mock()
            verify.reset_mock()
            scope.reset_mock()
            run(op, '--stage', 'runtime')
            scope.assert_called_once_with(owner, op, 'runtime')
            verify.assert_called_once_with()
            live.assert_called_once_with(owner, Path.cwd(), acceptance)
            self.assertEqual(release.invoke.call_args.args[3], op)
            self.assertEqual({p: p.read_bytes() for p in before}, before)
            self.assertEqual((release.PRIVATE / 'applied-runtime.json').exists(), op == 'apply')
        self.assertEqual(release.local('applied-runtime')['candidate'], release.digest(candidate))

    def test_missing_restricted_receipt(self):
        owner, candidate = self.prepare('mail')
        self.receipts(owner, candidate)
        with (
            patch.object(release, 'require_stage', wraps=release.require_stage) as check,
            self.assertRaisesRegex(SafeFailure, 'private regular owner file'),
        ):
            release.terraform(owner, candidate, 'mail', 'apply')
        check.assert_called_once_with('restricted', candidate)
        release.invoke.assert_not_called()

    def test_release_lease_requires_both_writer_checks(self):
        owner, candidate = self.cli_fixture()
        owner.review.update(
            cutoff='2020-01-01T00:00:00Z', dispose_by='2099-01-01T00:00:00Z', manifest_sha256='b' * 64
        )
        identity = dict(format='tonyai-account-transfer-v2', binding=release.digest(release.binding_for(owner, candidate)), manifest='b' * 64)
        release.record('capture-receipt', identity)
        with (
            patch.object(sys, 'argv', ['release', 'release-lease', '--source', '.']),
            patch.object(release, 'production_db') as db,
            patch.object(release, 'Receipt') as remote,
        ):
            row = dict(identity=identity, lease='synthetic')
            remote.return_value.recorded.return_value = row
            db.return_value.query.return_value = False
            with self.assertRaisesRegex(SafeFailure, 'Missing evidence digest for no_active_writer'):
                release.main()
            self.proof(owner, candidate, 'no_active_writer', row)
            with self.assertRaisesRegex(SafeFailure, 'Destination runtime sessions'):
                release.main()
            remote.return_value.release_recorded.assert_not_called()
            db.return_value.query.return_value = True
            release.main()
            remote.return_value.release_recorded.assert_called_once_with(identity, row)
            release.record('applied-open', dict(candidate=release.digest(candidate), stage='open'))
            with self.assertRaisesRegex(SafeFailure, 'Transfer window closed'):
                release.main()
            self.assertEqual(remote.return_value.release_recorded.call_count, 1, 'lease released after opening')

    def test_second_migrate(self):
        owner, candidate = self.cli_fixture()
        owner.review['migration_approved_sha'] = candidate['source']['source_sha']
        release.record('db-migrate', {})
        with (
            patch.object(release, 'db_gates'),
            patch.object(sys, 'argv', ['release', 'migrate', '--source', '.', '--engine', 'engine']),
            patch.object(release, 'migrate', side_effect=SafeFailure('unexpected migrate')) as call,
            self.assertRaisesRegex(SafeFailure, 'Existing database receipt'),
        ):
            release.main()
        call.assert_not_called()

    def test_cli_post_import_requires_remote_proof_before_owner_check(self):
        owner, candidate = self.cli_fixture()
        owner.review.update(
            cutoff='2020-01-01T00:00:00Z', dispose_by='2099-01-01T00:00:00Z', manifest_sha256='b' * 64
        )
        identity = dict(format='tonyai-account-transfer-v2', binding=release.digest(release.binding_for(owner, candidate)), manifest='b' * 64)
        release.record('capture-receipt', identity)
        row = dict(identity=identity, proof='f' * 64, bans_sha256=release.digest({}))
        release.record('reconciled', row)
        state = dict(
            identity=identity,
            proof='e' * 64,
            status='complete',
            units={'relational': 'verified'},
            original_bans={},
        )
        result = dict(status='PRIVILEGES_CHECKED', identity='postgres', library_skipped=0)
        with (
            patch.object(
                sys, 'argv', ['release', 'post-import-owner-check', '--source', '.', '--engine', 'engine']
            ),
            patch.object(release, 'Receipt') as remote,
            patch.object(release, 'production_db') as db,
            patch.object(release, 'migrate', return_value=result) as check,
            patch('builtins.print'),
        ):
            remote.return_value.read.return_value = state
            with self.assertRaisesRegex(SafeFailure, 'Reconciliation mismatch'):
                release.main()
            check.assert_not_called()
            state['proof'] = row['proof']
            db.return_value.query.return_value = True
            real_local = release.local
            for changes in (dict(identity={}), dict(bans_sha256='a' * 64)):
                altered = dict(row, **changes)
                with (
                    self.subTest(mismatch=changes),
                    patch.object(release, 'local', side_effect=lambda key: altered if key == 'reconciled' else real_local(key)),
                    patch.object(release, 'record') as write,
                    self.assertRaisesRegex(SafeFailure, 'Reconciliation mismatch'),
                ):
                    release.main()
                check.assert_not_called()
                write.assert_not_called()
            with (
                patch.dict(state, status='started'),
                self.assertRaisesRegex(SafeFailure, 'Sealed completion receipt'),
            ):
                release.main()
            db.return_value.query.return_value = False
            with self.assertRaisesRegex(SafeFailure, 'Destination runtime sessions'):
                release.main()
            check.assert_not_called()
            db.return_value.query.return_value = True
            release.main()
            self.assertEqual(
                release.local('db-post-import-owner-check').get('reconciled_sha256'),
                release.digest(row),
                'wrong post-import digest',
            )
            check.assert_called_once_with(owner, candidate, Path.cwd(), Path('engine'), 'owner-check')
            self.assertEqual(
                release.local('db-post-import-owner-check'),
                proofs.post_import_receipt(owner, candidate, row, result),
            )

    def test_forged_manual_and_database_evidence(self):
        owner, candidate = self.prepare('runtime')
        for fake in (True, '0' * 64):
            owner.review['legal_basis'] = fake
            with self.assertRaisesRegex(SafeFailure, 'Missing evidence|private regular'):
                proofs.artifact(release.PRIVATE, owner, candidate, 'legal_basis')
        self.proof(owner, candidate, 'legal_basis')
        owner.review['legal_basis'] = '0' * 64
        with self.assertRaisesRegex(SafeFailure, 'artifact mismatch'):
            proofs.artifact(release.PRIVATE, owner, candidate, 'legal_basis')
        self.receipts(owner, candidate)
        with self.assertRaisesRegex(SafeFailure, 'Wrong database receipt'):
            proofs.db_gates(release.PRIVATE, owner, dict(candidate, helper_sha='b' * 40))
        (release.PRIVATE / 'db-runtime-check.json').unlink()
        with self.assertRaisesRegex(SafeFailure, 'private regular'):
            proofs.db_gates(release.PRIVATE, owner, candidate)

    def test_stage_and_duplicates(self):
        owner, candidate = self.prepare('runtime')
        self.receipts(owner, candidate)
        owner.binding = release.digest(owner.review)
        release.terraform(owner, candidate, 'runtime', 'apply')
        release.invoke.assert_called_once()
        with patch.object(release, 'record') as write:
            with self.assertRaisesRegex(SafeFailure, 'Stage already recorded'):
                release.terraform(owner, candidate, 'runtime', 'apply')
            self.assertEqual(release.invoke.call_count, 1, 'duplicate stage reached provider')
            write.assert_not_called()

    def test_reused_revision_suffix_before_provider(self):
        owner, candidate = self.prepare('bind')
        self.receipts(owner, candidate)
        owner.binding = release.digest(owner.review)
        old = release.local('inputs-bind')
        release.record('inputs-restricted', old)
        release.record('applied-restricted', dict(inputs=release.digest(old)))
        with self.assertRaisesRegex(SafeFailure, 'Reused or unverified revision suffix'):
            release.terraform(owner, candidate, 'bind', 'apply')
        release.invoke.assert_not_called()

    def test_missing_receipt_or_inputs(self):
        owner, candidate = self.prepare('restricted')
        with self.assertRaisesRegex(SafeFailure, 'private regular'):
            release.terraform(owner, candidate, 'restricted', 'plan')
        release.record('applied-runtime', dict(stage='runtime', candidate=release.digest(candidate)))
        owner.review['inputs_sha256'] = 'd' * 64
        with self.assertRaisesRegex(SafeFailure, 'Stage or evidence mismatch'):
            release.terraform(owner, candidate, 'restricted', 'apply')
        release.invoke.assert_not_called()

    def test_wrong_candidate_cannot_open(self):
        owner, candidate = self.prepare('open')
        owner.review.update(
            cutoff='2026-01-01T00:00:00Z',
            dispose_by='2026-02-01T00:00:00Z',
            manifest_sha256='e' * 64,
            verification_id='verification',
        )
        owner.journal['signing_key_id'] = 'signing'
        report = evidence()
        report['target'].update(
            qa_project=owner.policy['qa_project_ref'],
            default_domain=owner.review['default_domain'],
            web_digest='invalid',
            api_digest=candidate['api_digest'],
        )
        owner.review['qualification_sha256'] = release.digest(report)
        identity = dict(format='tonyai-account-transfer-v2', binding=release.digest(release.binding_for(owner, candidate)), manifest='e' * 64)
        release.record('capture-receipt', identity)
        release.record('reconciled', dict(identity=identity, proof='b' * 64, bans_sha256=release.digest({})))
        release.record('qualification', report)
        owner.review.update(opening_reviewed=True, approved_operation='open')
        with patch.object(release, 'Receipt') as receipt:
            receipt.return_value.read.return_value = dict(
                identity=identity,
                status='complete',
                proof='b' * 64,
                units={'relational': 'verified'},
                original_bans={},
            )
            with self.assertRaisesRegex(SafeFailure, 'Opening image digest mismatch'):
                release.checked_opening(owner, candidate)
        owner.confirm.assert_not_called()
        release.invoke.assert_not_called()

    def test_no_legal_or_closed_access_means_no_qa_read(self):
        owner, candidate = self.prepare('runtime')
        owner.review.update(
            cutoff='2026-01-01T00:00:00Z', dispose_by='2099-01-01T00:00:00Z', legal_basis=False
        )
        owner.review['transfer_sha256'] = release.digest(release.binding_for(owner, candidate))
        observe = Mock()
        with (
            patch.dict(owner.review, approved_operation='capture'),
            self.assertRaisesRegex(SafeFailure, 'Missing evidence digest for legal_basis'),
        ):
            release.transfer(owner, candidate, 'capture', observe)
        observe.assert_not_called()
        owner.confirm.assert_not_called()

    def stage_report(self):
        import test_production_qualification as q

        report = evidence()
        policy = PRODUCTION
        domain = 'example.swedencentral.azurecontainerapps.io'
        report = json.loads(
            json.dumps(report)
            .replace(q.DOMAIN, domain)
            .replace(q.VAULT, policy['vault_name'])
            .replace(q.REGISTRY, policy['registry_name'])
            .replace('q' * 20, policy['qa_project_ref'])
            .replace(q.SENDER, 'DoNotReply@notify.tonyai.io')
            .replace('send.tonyai.io', 'notify.tonyai.io')
        )
        smtp = report['mail']
        smtp['mail']['password_secret_version'] = '4' * 32
        smtp['secret_uri'] = smtp['secret_uri'].rsplit('/', 1)[0] + '/' + '4' * 32
        release.record('smtp', smtp)
        return report, domain

    def test_restricted_chain(self):
        import test_production_qualification as q
        import production_authority as authority
        from test_production_candidate import restricted_candidate

        def confined(operation):
            def checked(path, *args):
                if path.resolve().parent != release.PRIVATE.resolve():
                    raise AssertionError('Unexpected private file access')
                return operation(path, *args)
            return checked

        for module, name in ((authority, 'private_bytes'), (proofs, 'private_bytes'), (release, 'save_private')):
            self.enterContext(patch.object(module, name, confined(getattr(module, name))))

        for edge in ('subprocess.Popen', 'socket.socket', 'getpass.getpass', 'production_release.Receipt',
                     'production_release.Owner.load', 'production_release.production_db'):
            self.enterContext(patch(edge, side_effect=AssertionError('Unexpected external access')))
        self.enterContext(patch.object(release, 'verify_certificates'))
        report, domain = self.stage_report()
        smtp = report['mail']
        stages = ('runtime', 'restricted', 'mail', 'bind', 'certificates', 'tls', 'monitored')
        self.assertEqual(release.ORDER[:release.ORDER.index('open')], stages)
        dns_steps = dict(bind='ownership', certificates='disabled', tls='certificates', monitored='bound')
        for index, stage in enumerate(stages):
            owner, _ = self.prepare(stage)
            if not index:
                candidate = restricted_candidate(self, owner)
                binding = release.digest(candidate)
            self.assertEqual(owner.ref, candidate['project_ref'])
            owner.review.update(verification_id='verification', smtp_sha256=release.digest(smtp))
            self.receipts(owner, candidate)
            if stage in dns_steps:
                dns = json.loads(json.dumps(q.records(dns_steps[stage])).replace(q.DOMAIN, domain))
                release.record('dns-' + stage, dns)
                owner.review['dns_sha256'] = release.digest(dns)
                self.flags(owner, candidate, 'dns-' + stage, dns)
            if stage in ('certificates', 'tls'):
                self.flags(owner, candidate, 'smtp', smtp)

            inputs = release.local('inputs-' + stage)

            def refused(reason):
                with (patch.object(owner, 'binding', release.digest(owner.review)),
                      self.assertRaisesRegex(SafeFailure, reason)):
                    release.terraform(owner, candidate, stage, 'plan')
                release.invoke.assert_not_called()
                release.verify_runtime.assert_not_called()

            for change in (dict(access_closed=False), dict(previous_stage_verified=False),
                           dict(inputs_sha256='changed')):
                with patch.dict(owner.review, change):
                    refused('Stage or evidence mismatch')
            owner.binding = release.digest(owner.review)
            if index:
                prior = 'applied-' + stages[index - 1]
                local = release.local
                wrong = dict(local(prior), candidate='other')
                with (patch.object(release, 'local', side_effect=lambda name:
                                   wrong if name == prior else local(name)),
                      self.assertRaisesRegex(SafeFailure, 'Stage receipt mismatch')):
                    release.terraform(owner, candidate, stage, 'plan')
            if stage == 'restricted':
                for change in (dict(supabase_project_ref=PRODUCTION['qa_project_ref']),
                               dict(database_secret_version='1' * 32)):
                    altered = dict(inputs, release=dict(inputs['release'], **change))
                    local = release.local
                    with (patch.object(release, 'local', side_effect=lambda name:
                                       altered if name == 'inputs-restricted' else local(name)),
                          patch.dict(owner.review, inputs_sha256=release.digest(altered))):
                        refused('Release or application stage differs')
            release.terraform(owner, candidate, stage, 'apply')
            release.invoke.assert_called_once()
            release.invoke.reset_mock()
            release.verify_runtime.reset_mock()
            self.assertEqual(release.local('applied-' + stage),
                             dict(stage=stage, candidate=binding, inputs=release.digest(inputs)))

    def live_apps(self):
        owner, candidate = self.prepare('open')
        deployment = release.local('inputs-open')['release']

        def app(kind):
            resource = release._resource_id(owner.policy, 'app', kind)
            revision = resource.split('/')[-1] + '--' + deployment['release_id']
            image = owner.policy['registry_name'] + '.azurecr.io/tonyai/' + kind + '@' + candidate[kind + '_digest']
            return dict(id=resource, tags=dict(source=deployment['source_sha']), properties=dict(
                provisioningState='Succeeded', latestRevisionName=revision, latestReadyRevisionName=revision,
                configuration=dict(activeRevisionsMode='Single', ingress=dict(traffic=[dict(weight=100, latestRevision=True)])),
                template=dict(containers=[dict(image=image)]),
            ))

        return owner, deployment, app('api'), app('web')

    def test_live_pair_waits_for_ready_revision(self):
        owner, deployment, api, web = self.live_apps()
        starting = dict(web, properties=dict(web['properties'], latestReadyRevisionName='old'))
        with (patch.object(release, 'azure', side_effect=[api, starting, api, web]),
              patch.object(release, 'sleep') as wait):
            release.live_pair(owner, deployment)
        wait.assert_called_once()

    def test_live_pair_retries_azure_timeout(self):
        owner, deployment, api, web = self.live_apps()
        with (patch.object(release, 'azure', side_effect=[subprocess.TimeoutExpired('az', 90), api, web]),
              patch.object(release, 'sleep') as wait):
            release.live_pair(owner, deployment)
        wait.assert_called_once()

    def test_live_pair_requires_both_ready_production_images(self):
        owner, deployment, api, web = self.live_apps()
        with patch.object(release, 'azure', side_effect=[api, web]):
            release.live_pair(owner, deployment)
        for key, value in [('latestReadyRevisionName', 'old'), ('template', dict(containers=[dict(image='qa')]))]:
            changed = dict(web, properties=dict(web['properties'], **{key: value}))
            with (patch.object(release, 'azure', side_effect=[api, changed] * 5),
                  patch.object(release, 'sleep') as wait,
                  self.assertRaisesRegex(SafeFailure, 'Live production pair')):
                release.live_pair(owner, deployment)
            self.assertEqual(wait.call_count, 4)

    def test_later_promotion_without_archive(self):
        owner, candidate = self.prepare('open')
        candidate.update(environment='production', registry=owner.policy['registry_name'] + '.azurecr.io')
        source = candidate['source']
        prior = dict(format='tonyai-account-transfer-v2', binding='5' * 64, manifest='4' * 64)
        initial = dict(identity=prior, proof='3' * 64)
        inputs = release.local('inputs-open')
        old = dict(inputs['release'], source_sha='b' * 40, release_id='r000')
        previous = dict(project_ref=owner.ref, candidate='c' * 64, inputs=dict(inputs, release=old),
                        migrations=source['migrations'], initialization=initial)
        release.record('previous-production', previous)
        self.receipts(owner, candidate)
        self.proof(owner, candidate, 'promotion_ready', previous)
        report = self.stage_report()[0]
        origins = report['origins']
        origins['managed']['external_email_enabled'] = True
        origins['public']['external']['email'] = True
        release.record('promotion-origins', origins)
        owner.review.update(promotion_origins_sha256=release.digest(origins))
        verify = self.enterContext(patch.object(release, 'verify_auth'))
        smtp = report['mail']
        self.flags(owner, candidate, 'smtp', smtp)
        owner.review.update(opening_verified=True, candidate_sha256=release.digest(candidate),
                            previous_production_sha256=release.digest(previous), access_closed=False,
                            approved_operation='promote-apply', migration_approved_sha=source['source_sha'],
                            migration_chain_sha256=release.digest(source['migrations']),
                            smtp_sha256=release.digest(smtp), dispose_by='2000-01-01T00:00:00Z')
        owner.binding = release.digest(owner.review)
        receipt = self.enterContext(patch.object(release, 'Receipt')).return_value
        receipt.read.return_value = dict(initial, status='complete', units={'relational': 'verified'})
        db = self.enterContext(patch.object(release, 'production_db')).return_value
        db.query.return_value = [dict(source['migrations'][0], finished=True)]
        self.enterContext(patch.object(release, 'private_archive', side_effect=AssertionError))
        self.enterContext(patch.object(release, 'restore', side_effect=AssertionError))
        self.enterContext(patch.object(release, 'json_request', side_effect=AssertionError))
        live = self.enterContext(patch.object(release, 'live_pair'))
        with patch.dict(owner.review, migration_chain_sha256='bad'), self.assertRaisesRegex(SafeFailure, 'promotion'):
            release.terraform(owner, candidate, 'open', 'apply', promotion=True)
        with patch.object(db, 'query', return_value=[]), self.assertRaisesRegex(SafeFailure, 'migration history'):
            release.terraform(owner, candidate, 'open', 'apply', promotion=True)
        with patch.object(receipt, 'read', return_value=None), self.assertRaisesRegex(SafeFailure, 'receipt'):
            release.terraform(owner, candidate, 'open', 'apply', promotion=True)
        with patch.dict(owner.review, promotion_origins_sha256='bad'), self.assertRaisesRegex(SafeFailure, 'Auth'):
            release.terraform(owner, candidate, 'open', 'apply', promotion=True)
        with patch.dict(owner.review, approved_operation='promote-plan'):
            with patch.object(release, 'verify_auth', side_effect=SafeFailure('Auth drift')), self.assertRaisesRegex(
                SafeFailure, 'Auth drift'
            ):
                release.terraform(owner, candidate, 'open', 'plan', promotion=True)
        verify.reset_mock()
        with patch.dict(owner.review, approved_operation='promote-migrate'):
            release.promotion_baseline(owner, candidate, 'promote-migrate', before_migration=True)
        verify.assert_called_once_with(owner, origins, opened=True)
        verify.reset_mock()
        release.invoke.assert_not_called()
        release.terraform(owner, candidate, 'open', 'apply', promotion=True)
        verify.assert_called_once_with(owner, origins, opened=True)
        release.invoke.assert_called_once()
        live.assert_called_with(owner, inputs['release'], opened=True)
        self.assertEqual(release.local('production-release')['initialization'], initial)
        self.assertFalse((release.PRIVATE / 'capture-receipt.json').exists())

    def test_staged_release_transfer_and_opening(self):
        self.staged_opening(lost_reply=False)

    def test_record_only_rerun_after_opening_patch_landed(self):
        self.staged_opening(lost_reply=True)

    def staged_opening(self, *, lost_reply):
        """Actual validation gates with synthetic Terraform, SQL/Storage and ARM receipts."""
        import test_production_qualification as q
        from production_qualification import require_rollback
        from test_production_relational import empty, source
        from test_production_transfer import GATES, Remote, Store

        certificates = self.enterContext(patch.object(release, 'verify_certificates'))
        report, domain = self.stage_report()
        smtp = report['mail']
        policy = PRODUCTION
        remote = Remote()
        qa, prod = Store(source()), Store(empty())
        prod.original = qa.snapshot
        for bucket in ('evidence', 'import-sources', 'company-logos', 'report-artifacts'):
            qa.files[bucket, 'unreferenced'] = b'example bytes'
        for stage in release.ORDER:
            owner, candidate = self.prepare(stage)
            owner.journal['signing_key_id'] = 'signing'
            candidate['source']['migrations'] = [dict(name='fixture', sha256='abc')]
            review = owner.review
            review.update(
                GATES,
                verification_id='verification',
                smtp_sha256=release.digest(smtp),
                cutoff='2020-01-01T00:00:00Z',
                dispose_by='2099-01-01T00:00:00Z',
                quiet_until='2098-01-01T00:00:00Z',
                gotrue_rehearsal=True,
                provider_logging_safe=True,
                historical_payloads_reviewed=True,
            )
            self.receipts(owner, candidate)
            for gate in proofs.TRANSFER:
                self.proof(owner, candidate, gate)
            review['transfer_sha256'] = release.digest(release.binding_for(owner, candidate))
            dns_stage = {
                'bind': 'ownership',
                'certificates': 'disabled',
                'tls': 'certificates',
                'monitored': 'bound',
            }
            if stage in dns_stage:
                dns = json.loads(json.dumps(q.records(dns_stage[stage])).replace(q.DOMAIN, domain))
                release.record('dns-' + stage, dns)
                review['dns_sha256'] = release.digest(dns)
                self.flags(owner, candidate, 'dns-' + stage, dns)
            if stage in ('certificates', 'tls', 'open'):
                self.flags(owner, candidate, 'smtp', smtp)
            if stage == 'open':
                observe = Mock()
                release.record('restricted-origins', report['origins'])
                self.proof(owner, candidate, 'restricted_auth', report['origins'])
                pair = self.enterContext(patch.object(release, 'live_pair'))
                wait = self.enterContext(patch.object(release, 'sleep'))
                origins = report['origins']
                managed = dict(origins['managed'], smtp_host=None, smtp_user=None, smtp_port=None,
                               smtp_sender_name=None, smtp_admin_email=None, hook_send_email_enabled=False,
                               hook_send_email_uri=None)
                review['auth_config_sha256'] = proofs.auth_config_digest(managed)
                review['open_auth_config_sha256'] = proofs.auth_config_digest(dict(managed, external_email_enabled=True))
                patches = []
                public_after_patch = iter([lost_reply])

                def management(url, method='GET', *, token, body=None):
                    if method == 'PATCH':
                        self.assertEqual(release.local('opening-patch-sent'), dict(
                            candidate=release.digest(candidate), inputs=release.digest(release.local('inputs-open')),
                            origins=release.digest(origins)))
                        patches.append(body)
                        managed.update(body)
                        if lost_reply:
                            raise TimeoutError
                    return managed.copy()

                def public(url, *, key):
                    if url.endswith('jwks.json'):
                        return 200, json.dumps(dict(keys=origins['jwks']))
                    settings = origins['public']
                    # The public view lags the successful management write by one read.
                    enabled = managed['external_email_enabled'] and next(public_after_patch, True)
                    return 200, json.dumps(dict(settings, external=dict(settings['external'], email=enabled)))

                self.enterContext(patch.object(release, 'json_request', side_effect=management))
                self.enterContext(patch('secure_transport.json_request', side_effect=management))
                self.enterContext(patch('production_build.browser', return_value=dict(
                    NEXT_PUBLIC_SUPABASE_URL=q.PROJECT, NEXT_PUBLIC_SUPABASE_ANON_KEY='synthetic')))
                self.enterContext(patch('cloud_ops.request', side_effect=public))
                with (
                    patch.object(release, 'verify_auth'),
                    patch.object(release, 'production_db', return_value=prod),
                    patch.object(release, 'Database', return_value=qa),
                    patch.object(release.getpass, 'getpass', return_value=bytes(range(32)).hex()),
                    patch.object(release, 'Receipt', return_value=remote),
                ):
                    review['approved_operation'] = 'capture'
                    for flag in ('direct_customer_auth_denied', 'registration_disabled',
                                 'alternate_origins_restricted', 'unattended_email_off'):
                        for value in (False, True):
                            observed = dict(report['origins'], **{flag: value})
                            (release.PRIVATE / 'restricted-origins.json').unlink()
                            (release.PRIVATE / 'proof-restricted_auth.json').unlink()
                            release.record('restricted-origins', observed)
                            self.proof(owner, candidate, 'restricted_auth', observed)
                            if not value:
                                with self.assertRaisesRegex(SafeFailure, flag):
                                    release.transfer(owner, candidate, 'capture', observe)
                    observe.assert_not_called()
                    release.transfer(owner, candidate, 'capture', observe)
                    self.assertEqual(observe.call_count, 2)
                    manifest = release.local('capture-receipt')['manifest']
                    review['manifest_sha256'] = manifest
                    prod.interrupt = 'upload'
                    with self.assertRaisesRegex(SafeFailure, 'lost upload reply'):
                        review['approved_operation'] = 'import'
                        release.transfer(owner, candidate, 'import', observe)
                    prod.interrupt = ''
                    review['approved_operation'] = 'resume'
                    release.transfer(owner, candidate, 'resume', observe)
                    self.assertEqual(prod.writes, 1)
                    self.assertEqual(prod.files, qa.files)
                    with self.assertRaisesRegex(SafeFailure, 'rollback authorization'):
                        require_rollback(
                            None,
                            current=dict(first_release=True),
                            project_ref=owner.ref,
                            registry_name=policy['registry_name'],
                            approved=True,
                        )
                target = dict(source_sha=candidate['source']['source_sha'], manifest_sha256=manifest)
                report['target'].update(
                    target, api_digest=candidate['api_digest'], web_digest=candidate['web_digest']
                )
                report['probe']['target'].update(target)
                from test_production_probe import plan

                p = plan()
                p['target'] = report['probe']['target']
                release.record('probe-plan', p)
                review['probe_sha256'] = release.digest(p)
                probe = report['probe']
                retained = []
                from test_production_relational import add
                for tenant in p['tenants']:
                    org = tenant['organisation']
                    add(prod.snapshot, 'public.issued_organisation_ids', id=org)
                    retained.append(add(prod.snapshot, 'public.audit_log', id=tenant['user'],
                                        organisation_id=org, action='create', entity='organisation'))
                probe['cleanup']['retained_audit_sha256'] = release.digest(sorted(retained, key=lambda r: r['id']))
                probe['inventory_sha256'] = probe['cleanup']['removed_inventory_sha256'] = release.digest(
                    p['created']
                )
                release.record('probe-' + p['run'], {k: v for k, v in probe.items() if k != 'cleanup'})
                report['monitoring'].pop('tests')
                for gate, section in [
                    ('dns_chain', 'dns'),
                    ('alert_receipt', 'monitoring'),
                    ('restore_drill', 'recovery'),
                    ('mail_delivery', 'mail'),
                    ('origin_checks', 'origins'),
                    ('cleanup', 'probe'),
                    ('no_demo_loaded', 'after_load'),
                ]:
                    self.proof(owner, candidate, gate, report[section])
                self.flags(owner, candidate, 'qualification', report)
                post = proofs.post_import_receipt(
                    owner,
                    candidate,
                    release.local('reconciled'),
                    dict(status='PRIVILEGES_CHECKED', identity='postgres', library_skipped=0),
                )
                release.record('db-post-import-owner-check', post)
                self.proof(owner, candidate, 'post_import_verified', post)
                db = Mock(objects=prod.objects)
                db.query.side_effect = lambda sql: (
                    p['before'] if 'WITH fixture' in sql else report['after_load']
                    if 'seed_auth_users' in sql and 'snapshot_at' not in sql else prod.query(sql)
                )
                self.enterContext(patch.object(release.getpass, 'getpass', return_value=bytes(range(32)).hex()))
                self.enterContext(patch.object(release, 'production_db', return_value=db))
                review['approved_operation'] = 'open'
                review['qualification_sha256'] = release.digest(report)
                release.record('qualification', report)
                owner.binding = release.digest(review)
                with (
                    patch.object(release, 'Receipt', return_value=remote),
                    self.assertRaisesRegex(SafeFailure, 'separate customer access approval'),
                ):
                    release.terraform(owner, candidate, stage, 'apply')
                self.assertEqual(release.invoke.call_count, 8)
                open_owner = owner
                review['opening_reviewed'] = True
                owner.binding = release.digest(review)
                with (patch.object(release, 'Receipt', return_value=remote),
                      patch.dict(prod.files, {('evidence', 'unreferenced'): b'setyb elpmaxe'}),
                      self.assertRaisesRegex(SafeFailure, 'Independent counts or SHA-256 mismatch')):
                    release.terraform(owner, candidate, stage, 'apply')
                with (patch.object(release, 'Receipt', return_value=remote),
                      patch.dict(retained[0], action='changed'),
                      self.assertRaisesRegex(SafeFailure, 'Unexpected post-probe')):
                    release.terraform(owner, candidate, stage, 'apply')
                self.assertFalse(patches)
                self.assertEqual(release.invoke.call_count, 8)
                with (
                    patch.object(release, 'Receipt', return_value=remote),
                    patch.dict(review, legal_basis=True),
                    self.assertRaisesRegex(SafeFailure, 'Missing evidence digest for legal_basis'),
                ):
                    release.checked_opening(owner, candidate)
            owner.binding = release.digest(review)
            if stage == 'availability':
                review['opening_verified'] = True
                owner.binding = release.digest(review)
            if stage == 'certificates':
                certificates.side_effect = SafeFailure('Pending certificate')
                with self.assertRaisesRegex(SafeFailure, 'Pending certificate'):
                    release.terraform(owner, candidate, stage, 'apply')
                self.assertFalse((release.PRIVATE / 'applied-certificates.json').exists())
                certificates.side_effect = None
            if stage == 'open':
                with (patch.object(release, 'Receipt', return_value=remote),
                      patch.object(release, 'live_pair', side_effect=SafeFailure('pair drift')),
                      self.assertRaisesRegex(SafeFailure, 'pair drift')):
                    release.terraform(owner, candidate, stage, 'apply')
                self.assertFalse(patches)
                if lost_reply:
                    with (self.subTest(case='manually opened Auth'),
                          patch.object(release, 'Receipt', return_value=remote),
                          patch.dict(managed, external_email_enabled=True),
                          self.assertRaisesRegex(SafeFailure, 'Missing or mismatched opening PATCH')):
                        release.terraform(owner, candidate, stage, 'apply')
                    with patch.object(release, 'Receipt', return_value=remote), self.assertRaises(TimeoutError):
                        release.terraform(owner, candidate, stage, 'apply')
                    self.assertIs(managed['external_email_enabled'], True)
                    self.assertFalse((release.PRIVATE / 'applied-open.json').exists())
                    self.assertFalse((release.PRIVATE / 'production-release.json').exists())
                    with (patch.object(release, 'Receipt', return_value=remote),
                          patch.object(release, 'restore', side_effect=AssertionError),
                          patch.object(release, 'invoke', side_effect=AssertionError)):
                        with (self.subTest(case='API recovery'), patch.dict(review, api_recovery=False),
                              patch.object(owner, 'binding', release.digest(review)),
                              self.assertRaisesRegex(SafeFailure, 'API recovery cannot record')):
                            release.terraform(owner, candidate, stage, 'apply')
                        with self.subTest(case='different PATCH origins'):
                            marker = release.PRIVATE / 'opening-patch-sent.json'
                            original = marker.read_bytes()
                            changed = dict(release.local('opening-patch-sent'), origins='0' * 64)
                            marker.write_bytes(release.canonical(changed))
                            with self.assertRaisesRegex(SafeFailure, 'Missing or mismatched opening PATCH'):
                                release.terraform(owner, candidate, stage, 'apply')
                            marker.write_bytes(original)
                        with (patch.dict(remote.state, status='started'),
                              self.assertRaisesRegex(SafeFailure, 'Sealed completion receipt')):
                            release.terraform(owner, candidate, stage, 'apply')
                        pair.reset_mock()
                        with patch.object(release, 'verify_auth', wraps=proofs.verify_auth) as verify:
                            release.terraform(owner, candidate, stage, 'apply')
                        verify.assert_called_once()
                        self.assertIs(verify.call_args.kwargs['opened'], True)
                        pair.assert_called_once_with(owner, release.local('inputs-open')['release'], opened=True)
                        self.assertEqual(release.local('production-release')['initialization']['proof'],
                                         remote.state['proof'])
                        # Also recover a crash between the two exclusive record writes.
                        (release.PRIVATE / 'applied-open.json').unlink()
                        with self.subTest(case='different production release'):
                            path = release.PRIVATE / 'production-release.json'
                            original = path.read_bytes()
                            changed = dict(release.local('production-release'), candidate='0' * 64)
                            path.write_bytes(release.canonical(changed))
                            with self.assertRaisesRegex(SafeFailure, 'Different production release already recorded'):
                                release.terraform(owner, candidate, stage, 'apply')
                            self.assertFalse((release.PRIVATE / 'applied-open.json').exists())
                            path.write_bytes(original)
                        release.terraform(owner, candidate, stage, 'apply')
                    release.require_stage('open', candidate)
                    continue
            with patch.object(release, 'Receipt', return_value=remote):
                release.terraform(owner, candidate, stage, 'apply')
            if stage == 'certificates':
                self.assertEqual(certificates.call_count, 2)
                release.require_stage(stage, candidate)
        self.assertEqual(release.invoke.call_count, 11)
        self.assertEqual(patches, [{'external_email_enabled': True}])
        self.assertEqual(wait.call_count, 0 if lost_reply else 1)
        identity = release.local('capture-receipt')
        self.proof(open_owner, candidate, 'disposal_reviewed', identity)
        with (
            patch.object(release, 'Receipt', return_value=remote),
            patch.object(release.getpass, 'getpass', return_value=bytes(range(32)).hex()),
        ):
            release.disposal(open_owner, candidate)
            release.disposal(open_owner, candidate, verify=True)
        self.assertTrue(remote.state['original_bans'])
        with self.assertRaisesRegex(SafeFailure, 'disposal started'):
            release.require_active_archive(release.binding_for(open_owner, candidate))
        release.require_stage('open', candidate)
        open_owner.confirm.assert_any_call(
            'authorize customer access after qualification', release.digest(report)
        )
