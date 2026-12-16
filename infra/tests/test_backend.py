"""Backend firewall, RBAC isolation, recovery and runner environment boundaries."""
import copy
import os
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from bootstrap_backend import bootstrap, validate
from pooler import SafeFailure
from terraform_run import clean_environment, invoke
from test_deploy_versions import inputs
import json


def config():
    return {'subscription_id':'00000000-0000-0000-0000-000000000001',
            'tenant_id':'00000000-0000-0000-0000-000000000002','environment':'staging',
            'resource_group':'tonyai-staging-state','storage_account':'tonyaistagingstate',
            'owner_object_id':'00000000-0000-0000-0000-000000000003',
            'application_object_id':'00000000-0000-0000-0000-000000000004','allowed_ipv4':['8.8.8.8/32']}


class BackendTests(unittest.TestCase):
    def test_sweden_backend_and_existing_region_guard(self):
        data = {**config(), 'location': 'swedencentral'}
        calls = []
        def arm(path, version, method='GET', body=None, missing_ok=False):
            calls.append(method)
            return {'location': 'germanywestcentral', 'tags': {
                'application': 'TonyAI', 'environment': 'staging', 'purpose': 'terraform-state'}}
        validate(data)
        with self.assertRaises(SafeFailure):
            bootstrap(data, arm)
        self.assertNotIn('PUT', calls)

    def test_only_application_container_granted_to_deployer_and_recovery_enabled(self):
        calls=[]; state={}
        def arm(path,version,method='GET',body=None,missing_ok=False):
            calls.append((path,method,body))
            if method == 'PUT': state[path]=copy.deepcopy(body)
            if path not in state: return None
            result=copy.deepcopy(state[path]); result.setdefault('properties',{})['provisioningState']='Succeeded'
            return result
        bootstrap({**config(), "location": "swedencentral"},arm)
        grants=[(p,b['properties']) for p,m,b in calls if m=='PUT' and '/roleAssignments/' in p]
        app_grants=[p for p,g in grants if g['principalId']==config()['application_object_id']]
        self.assertEqual(len(app_grants),1)
        self.assertIn('/containers/application/',app_grants[0])
        account=next(b for p,m,b in calls if m=='PUT' and p.endswith('/storageAccounts/tonyaistagingstate'))
        self.assertEqual(account['location'], 'swedencentral')
        self.assertIs(account['properties']['allowSharedKeyAccess'],False)
        self.assertEqual(account['properties']['networkAcls']['defaultAction'],'Deny')
        self.assertEqual(account['properties']['networkAcls']['bypass'],'None')
        self.assertEqual(account['properties']['networkAcls']['ipRules'], [{'value':'8.8.8.8','action':'Allow'}])
        recovery=next(b for p,m,b in calls if m=='PUT' and p.endswith('/blobServices/default'))
        self.assertTrue(recovery['properties']['isVersioningEnabled'])
        self.assertTrue(any('/locks/state-recovery' in p for p,m,b in calls))
        self.assertFalse(any('listKeys' in p for p,m,b in calls))

    def test_backend_validation_fails_before_any_cloud_operation(self):
        for field,value in [('location','unreviewed-region'),('environment','dev'),('allowed_ipv4',[]),('allowed_ipv4',['0.0.0.0/0']),
                            ('allowed_ipv4',['10.0.0.1/32']),('allowed_ipv4',['8.8.8.8/31']),('resource_group','shared'),
                            ('application_object_id',config()['owner_object_id'])]:
            c=config();c[field]=value
            with self.subTest(field=field), self.assertRaises(SafeFailure): validate(c)

    def test_ambient_credentials_and_tf_arguments_refused(self):
        for name in ('TF_LOG','TF_CLI_ARGS_apply','TF_VAR_password','ARM_ACCESS_KEY','ARM_SAS_TOKEN','ARM_CLIENT_SECRET'):
            with self.subTest(name=name),patch.dict(os.environ,{name:'synthetic'}):
                with self.assertRaises(SafeFailure): clean_environment()

    def test_wrong_environment_never_initializes_backend(self):
        with tempfile.TemporaryDirectory() as d:
            backend=Path(d)/'backend.json'; data=Path(d)/'inputs.json'
            backend.write_text(json.dumps(config()))
            contract=inputs();contract['foundation']['environment']='production';data.write_text(json.dumps(contract))
            with patch('terraform_run.subprocess.run') as run:
                with self.assertRaises(SafeFailure): invoke('application',backend,data,'apply')
                run.assert_not_called()


class ProductionBackendTests(unittest.TestCase):
    def setUp(self):
        from test_hosted_target import PRODUCTION
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        local = Path(directory.name)
        policy = local / 'production.json'
        policy.write_text(json.dumps(PRODUCTION))
        location = patch('hosted_target.PRODUCTION_PATH', policy)
        location.start()
        self.addCleanup(location.stop)
        self.backend = local / 'backend.json'
        self.inputs = local / 'inputs.json'
        examples = Path(__file__).resolve().parents[1] / 'config'
        self.state = json.loads((examples / 'backend.production.example.json').read_text())
        self.state.update(allowed_ipv4=['8.8.8.8/32'], storage_account=PRODUCTION['backend_storage_account'])
        self.foundation = json.loads((examples / 'foundation.production.example.json').read_text())['config']
        for key in ('subscription_id', 'tenant_id', 'owner_object_id'):
            self.state[key] = self.foundation[key] = PRODUCTION[key]
        self.foundation.update(registry_name=PRODUCTION['registry_name'], vault_name=PRODUCTION['vault_name'],
                               release_sha='a' * 40)
        self.backend.write_text(json.dumps(self.state))
        self.inputs.write_text(json.dumps({'config': self.foundation}))

    @patch.dict(os.environ, {}, clear=True)
    def test_owner_only_containers_and_independent_terraform_metadata(self):
        records = {}

        def arm(path, version, method='GET', body=None, missing_ok=False):
            if method == 'PUT':
                records[path] = copy.deepcopy(body)
                records[path]['properties']['provisioningState'] = 'Succeeded'
            return records.get(path)

        bootstrap(self.state, arm)
        grants = [(path, row['properties']) for path, row in records.items() if '/roleAssignments/' in path]
        self.assertEqual(len(grants), 2)
        for lane in ('foundation', 'application'):
            grant, = [row for path, row in grants if '/containers/' + lane + '/' in path]
            self.assertEqual((grant['principalId'], grant['principalType']), (self.state['owner_object_id'], 'User'))
        self.assertTrue(all('/resourceGroups/tonyai-prod-tfstate' in path for path in records))

        account = {'id': self.state['subscription_id'], 'tenantId': self.state['tenant_id']}
        with patch('configure_oidc.az', side_effect=[account, {'id': self.state['owner_object_id']}]), \
                patch('terraform_run.subprocess.run') as run:
            run.return_value.returncode = 0
            invoke('foundation', self.backend, self.inputs, 'plan')
            init, plan = run.call_args_list
            self.assertIn('-backend-config=key=production.tfstate', init.args[0])
            self.assertIn('-backend-config=container_name=foundation', init.args[0])
            self.assertIn('-backend-config=storage_account_name=' + self.state['storage_account'], init.args[0])
            metadata = init.kwargs['env']['TF_DATA_DIR']
            self.assertEqual(metadata, plan.kwargs['env']['TF_DATA_DIR'])
            self.assertFalse(Path(metadata).exists())

    def test_crossed_state_fails_before_arm_or_init(self):
        from hosted_target import hosted_exception
        qa = hosted_exception()
        for key, value in [('subscription_id', config()['subscription_id']),
                           ('tenant_id', self.state['owner_object_id']),
                           ('owner_object_id', self.state['tenant_id']),
                           ('storage_account', qa['backend_storage_account']),
                           ('storage_account', 'tonyaiprodwrong'),
                           ('resource_group', qa['backend_resource_group']),
                           ('resource_group', 'other-production-state'),
                           ('environment', 'staging'), ('location', 'northeurope'),
                           ('application_object_id', config()['application_object_id']),
                           ('application_object_id', None), ('location', None)]:
            changed = {**self.state, key: value}
            if key == 'location' and value is None:
                del changed[key]
            self.backend.write_text(json.dumps(changed))
            with self.subTest(key=key, value=value), patch('terraform_run.subprocess.run') as run:
                with self.assertRaises(SafeFailure):
                    bootstrap(changed, run)
                with self.assertRaises(SafeFailure):
                    invoke('foundation', self.backend, self.inputs, 'apply')
                run.assert_not_called()

    def test_wrong_cli_owner_cannot_start_production_bootstrap(self):
        from bootstrap_backend import main
        account = {'id': self.state['subscription_id'], 'tenantId': self.state['tenant_id']}
        with patch('sys.argv', ['bootstrap_backend.py', '--config', str(self.backend)]), \
                patch('configure_oidc.az', side_effect=[account, {'id': config()['application_object_id']}]), \
                patch('bootstrap_backend.azure_token') as token:
            with self.assertRaisesRegex(SafeFailure, 'owner account'):
                main()
            token.assert_not_called()

    def test_valid_state_cannot_initialize_wrong_foundation_or_application(self):
        with patch('terraform_run.subprocess.run') as run:
            for key, value in [('resource_group', 'tonyai-qatmp-apps'), ('environment', 'staging'),
                               ('registry_name', 'tonyaiqtregistry'), ('vault_name', 'tonyaiqtvault')]:
                self.inputs.write_text(json.dumps({'config': {**self.foundation, key: value}}))
                with self.subTest(key=key), self.assertRaises(SafeFailure):
                    invoke('foundation', self.backend, self.inputs, 'plan')
            with patch('terraform_run.validate_release', return_value=(self.foundation, {})):
                for action in ('plan', 'apply', 'approved-apply', 'output'):
                    with self.subTest(action=action), self.assertRaises(SafeFailure):
                        invoke('application', self.backend, self.inputs, action)
            run.assert_not_called()

    def test_individually_valid_qa_and_production_inputs_do_not_mix(self):
        from hosted_target import hosted_exception
        qa = hosted_exception()
        state = dict(self.state, environment='staging', resource_group=qa['backend_resource_group'],
                     storage_account=qa['backend_storage_account'])
        foundation = dict(self.foundation, environment='staging', resource_group=qa['resource_group'],
                          prefix=qa['prefix'], registry_name='tonyaiqtregistry', vault_name='tonyaiqtvault',
                          email=dict(client_id='00000000-0000-0000-0000-000000000010',
                                     principal_id='00000000-0000-0000-0000-000000000011',
                                     tenant_id=state['tenant_id']))
        for backend, target in [(state, self.foundation), (self.state, foundation)]:
            self.backend.write_text(json.dumps(backend))
            self.inputs.write_text(json.dumps({'config': target}))
            with patch('terraform_run.subprocess.run') as run:
                with self.assertRaisesRegex(SafeFailure, 'environment identities differ'):
                    invoke('foundation', self.backend, self.inputs, 'output')
                run.assert_not_called()

    def test_production_owner_checked_before_init(self):
        account = {'id': self.state['subscription_id'], 'tenantId': self.state['tenant_id']}
        for override in ({}, {'ARM_USE_OIDC': 'true'}, {'ARM_CLIENT_ID': 'client'}, {'ARM_USE_MSI': 'true'}):
            with self.subTest(override=override), patch.dict(os.environ, override, clear=True), \
                    patch('configure_oidc.az', side_effect=[account, {'id': 'wrong'}]) as az, \
                    patch('terraform_run.subprocess.run') as run:
                with self.assertRaises(SafeFailure):
                    invoke('foundation', self.backend, self.inputs, 'apply')
                run.assert_not_called()
                if override:
                    az.assert_not_called()

    @patch.dict(os.environ, {}, clear=True)
    def test_init_cannot_swap_validated_inputs(self):
        from subprocess import CompletedProcess
        account = {'id': self.state['subscription_id'], 'tenantId': self.state['tenant_id']}
        snapshots = []

        def run(argv, **kwargs):
            if 'init' in argv:
                self.inputs.write_text(json.dumps({'config': {'environment': 'staging'}}))
            else:
                path = Path(next(arg.split('=', 1)[1] for arg in argv if arg.startswith('-var-file=')))
                self.assertEqual(json.loads(path.read_text()), {'config': self.foundation})
                snapshots.append(path)
            return CompletedProcess(argv, 0)

        with patch('configure_oidc.az', side_effect=[account, {'id': self.state['owner_object_id']}]), \
                patch('terraform_run.subprocess.run', side_effect=run):
            invoke('foundation', self.backend, self.inputs, 'plan')
        self.assertFalse(snapshots[0].exists())
