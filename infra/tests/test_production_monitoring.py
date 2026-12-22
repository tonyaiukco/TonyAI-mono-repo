"""Offline regression tests for the partially applied production monitoring stage."""

import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_monitoring as repair
import production_release as release
import production_terraform as tf
from pooler import SafeFailure
from test_production_terraform import PRODUCTION, fixture


class MonitoringRepair(unittest.TestCase):
    def setUp(self):
        _, _, _, self.permit, _, _ = fixture('monitored')
        group = '/subscriptions/' + PRODUCTION['subscription_id'] + '/resourceGroups/' + PRODUCTION['resource_group']
        api = group + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/tonyaiprod-production-api'
        vault = 'https://tonyaiprodvault.vault.azure.net/secrets/'
        job = dict(
            name=repair.JOB, parent_id=group, type='Microsoft.App/jobs@2025-01-01', location='swedencentral',
            identity=[dict(type='UserAssigned', identity_ids=[api])],
            body=dict(properties=dict(
                environmentId=group + '/providers/Microsoft.App/managedEnvironments/tonyaiprod-production-env',
                workloadProfileName='Consumption',
                template=dict(containers=[dict(
                    name='verify', resources=dict(cpu=0.5, memory='1Gi'),
                    command=['node', 'dist/health-storage-verify.cli.js'],
                    image=PRODUCTION['registry_name'] + '.azurecr.io/tonyai/api@' + self.permit['api_digest'],
                    env=[
                        dict(name='DATABASE_URL', secretRef='database-url'),
                        dict(name='SUPABASE_SERVICE_ROLE_KEY', secretRef='supabase-service-role-key'),
                        dict(name='SUPABASE_URL', value='https://' + 'p'*20 + '.supabase.co'),
                        dict(name='STORAGE_CLEANUP_HOLD', value='1'),
                        dict(name='NODE_ENV', value='production'),
                    ],
                )]),
                configuration=dict(
                    triggerType='Schedule', replicaTimeout=960, replicaRetryLimit=0,
                    scheduleTriggerConfig=dict(cronExpression='0 2 * * *', parallelism=1, replicaCompletionCount=1),
                    registries=[dict(server='tonyaiprodregistry.azurecr.io', identity=api)],
                    secrets=[dict(name=name, identity=api, keyVaultUrl=vault + name + '/' + version*32)
                             for name, version in [('database-url', '3'), ('supabase-service-role-key', '2')]],
                ),
            )),
        )
        alert = dict(
            id=group + '/providers/Microsoft.Insights/scheduledQueryRules/' + repair.ALERT,
            name=repair.ALERT, parent_id=group, type='Microsoft.Insights/scheduledQueryRules@2023-12-01',
            body=dict(properties=dict(enabled=True, actions=dict(actionGroups=['operator']),
                                      criteria=dict(allOf=[dict(query=f'| where JobName startswith "{repair.ALERT}"')]))),
        )
        updated = deepcopy(alert)
        updated['body']['properties']['criteria']['allOf'][0]['query'] = f'| where JobName startswith "{repair.JOB}"'

        def row(name, action, before, after):
            mask = dict(id=True, identity=[dict(principal_id=True, tenant_id=True)]) if action == 'create' else {}
            return dict(mode='managed', provider_name='registry.terraform.io/azure/azapi', name=name, index='enabled', type='azapi_resource',
                        address=f'azapi_resource.{name}["enabled"]',
                        change=dict(after_unknown=mask, actions=[action], before=before, after=after))

        self.rows = [row('storage_verify', 'create', None, job),
                     row('storage_verify_alert', 'update', alert, updated)]

    def inspect(self, rows, stage='monitored', permit=True):
        tf.inspect_plan(dict(complete=True, applyable=True, resource_changes=rows), stage, PRODUCTION,
                        monitoring_repair=self.permit if permit else None)

    def test_exact_repair_only(self):
        self.inspect(self.rows)
        with self.assertRaisesRegex(SafeFailure, 'Unexpected foundation change'):
            self.inspect(self.rows, permit=False)
        with self.assertRaisesRegex(SafeFailure, 'monitored stage'):
            self.inspect(self.rows, 'availability')
        for rows in ([], self.rows[:1], self.rows[1:], self.rows + self.rows):
            with self.assertRaisesRegex(SafeFailure, 'monitoring repair'):
                self.inspect(rows)
        for mutate in (
            lambda j, a: j.update(name=repair.ALERT),
            lambda j, a: j['identity'][0].update(identity_ids=['web']),
            lambda j, a: j['body']['properties']['template']['containers'][0]['env'][3].update(value='0'),
            lambda j, a: j['body']['properties']['template']['containers'][0]['env'][2].update(value='qa'),
            lambda j, a: j['body']['properties']['configuration']['secrets'][1].update(keyVaultUrl='other'),
            lambda j, a: j['body']['properties']['template']['containers'][0].update(image='other'),
            lambda j, a: a.update(name='renamed'),
            lambda j, a: a['body']['properties'].update(enabled=False),
            lambda j, a: a['body']['properties']['actions'].update(actionGroups=['other']),
            lambda j, a: a['body']['properties']['criteria']['allOf'][0].update(query='other'),
        ):
            rows = deepcopy(self.rows)
            mutate(*(r['change']['after'] for r in rows))
            with self.assertRaises(SafeFailure):
                self.inspect(rows)

    def test_unknown_fields_and_unrelated_changes(self):
        for index in (0, 1):
            rows = deepcopy(self.rows)
            rows[index]['change']['after_unknown']['body'] = True
            with self.assertRaisesRegex(SafeFailure, 'Unknown'):
                self.inspect(rows)
        other = dict(self.rows[1], name='operator', address='azapi_resource.operator["enabled"]')
        with self.assertRaisesRegex(SafeFailure, 'Unexpected monitoring repair action'):
            self.inspect(self.rows + [other])
        change = self.rows[1]['change']
        change['before']['output'] = {}
        change['after_unknown']['output'] = True
        self.inspect(self.rows)

    def test_cli_dispatch(self):
        acceptance = dict(source_sha='a'*40)
        owner = Mock(review=dict(helper_sha='b'*40, acceptance_sha256=release.digest(acceptance),
                                 monitoring_repair_sha256='c'*64))
        with (
            patch.object(sys, 'argv', ['release', 'plan', '--source', '.', '--stage', 'monitored']),
            patch.object(release.Owner, 'load', return_value=owner),
            patch.object(release, 'local', return_value=acceptance),
            patch.object(release, 'clean'),
            patch.object(release, 'check_monitoring_runner') as scope,
            patch.object(release, 'original_runtime_candidate') as candidate,
            patch.object(release, 'terraform') as run,
        ):
            release.main()
            scope.assert_called_once_with(owner, 'plan', 'monitored')
            owner.verify.assert_called_once_with()
            candidate.assert_called_once_with(owner, Path.cwd(), acceptance)
            run.assert_called_once_with(owner, candidate.return_value, 'monitored', 'plan')

    def test_isolated_copy(self):
        source = tf.ROOT / 'infra/terraform/foundation/monitoring.tf'
        original = source.read_bytes()
        for stage in ('monitored', 'availability', 'certificates'):
            lane, _, inputs, permit, _, _ = fixture(stage)
            with tempfile.TemporaryDirectory() as folder:
                path = tf.isolated_root(Path(folder), lane, PRODUCTION, inputs, permit) / 'monitoring.tf'
                if stage == 'certificates':
                    self.assertEqual(path.read_bytes(), original)
                    continue
                self.assertLess(len(repair.JOB), 32)
                self.assertEqual(path.read_text().count('"${local.stem}-verify"'), 2)
                self.assertIn('JobName startswith "${local.stem}-verify"', path.read_text())
                self.assertEqual(path.read_text().count('"${local.stem}-storage-verify"'), 1)
                with self.assertRaisesRegex(SafeFailure, 'template'):
                    repair.render(path)
        self.assertEqual(source.read_bytes(), original)

    def test_original_review_and_runner_scope(self):
        original = dict(helper_sha=release.SEALED_HELPER, stage='monitored', access_closed=True, inputs_sha256='a'*64)
        owner = Mock(review=dict(original, helper_sha='b'*40, monitoring_repair_sha256=release.digest(original)))
        paths = b'\0'.join(b'infra/' + path for path in (
            b'scripts/production_release.py', b'scripts/production_terraform.py', b'scripts/production_monitoring.py',
            b'tests/test_production_monitoring.py', b'tests/production_mock_plans.py', b'runbooks/14-production-release.md',
        ))
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(release, 'PRIVATE', Path(folder)),
            patch.object(release, 'local', return_value=original),
            patch.object(release, 'clean_infra') as pristine,
            patch.object(release, 'git', return_value=paths) as git,
        ):
            release.check_monitoring_runner(owner, 'plan', 'monitored')
            pristine.assert_called_once_with(owner)
            for op, stage, delta in (
                ('apply', 'mail', {}), ('seal', 'monitored', {}), ('apply', 'monitored', {'inputs_sha256': 'other'}),
                ('apply', 'monitored', {'access_closed': False}), ('apply', 'monitored', {'api_recovery': True}),
            ):
                with patch.dict(owner.review, delta), self.assertRaisesRegex(SafeFailure, 'scope'):
                    release.check_monitoring_runner(owner, op, stage)
            git.return_value = paths + b'\0infra/terraform/foundation/main.tf'
            with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
                release.check_monitoring_runner(owner, 'plan', 'monitored')
            (Path(folder) / 'applied-monitored.json').touch()
            with self.assertRaisesRegex(SafeFailure, 'scope'):
                release.check_monitoring_runner(owner, 'apply', 'monitored')
