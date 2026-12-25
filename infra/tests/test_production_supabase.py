"""Exercise the owner procedure with disposable journals and fake providers."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

INFRA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(INFRA / 'scripts'))
from pooler import SafeFailure
from supabase_project import production_binding
from supabase_setup import run

REF = 'abcdefghijklmnopqrst'
QA = 'q' * 20
# The reviewed target; the real foundation validators read it, so nothing about them is faked here.
AZURE = dict(subscription_id='11111111-1111-4111-8111-111111111111', tenant_id='22222222-2222-4222-8222-222222222222',
             owner_object_id='33333333-3333-4333-8333-333333333333', environment='production', prefix='tonyaiprod',
             resource_group='tonyai-prod-apps', registry_name='tonyaiprodregistry')
POLICY = dict(**AZURE, supabase_org='org', supabase_slug='slug', supabase_name='tonyaiprod-production-pilot',
              vault_name='tonyaiprodvault', qa_project_ref=QA)
ORIGIN = 'https://tonyaiprod-production-web.real.swedencentral.azurecontainerapps.io'
TARGET = production_binding(POLICY, ORIGIN)
PROJECT = dict(id=REF, name=TARGET['name'], organization_id='org', region='eu-north-1', status='ACTIVE_HEALTHY')


class ProductionSetup(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.args = SimpleNamespace(config=root/'supabase.json', foundation=root/'foundation.json',
                                    journal=root/'supabase-journal.json', billing_approved=True)
        self.foundation()
        example = json.loads((INFRA/'config/supabase.production.example.json').read_text())
        self.config = {key: TARGET[key] for key in example}
        self.args.config.write_text(json.dumps(self.config))
        self.session = dict(VAULT_NAME=TARGET['vault'], WEB_ORIGIN=ORIGIN, AZURE_TENANT_ID=AZURE['tenant_id'])
        self.org = dict(id='org', plan='pro')
        self.projects = []
        self.lose_reply = False
        self.project = PROJECT
        self.auth = {}
        self.buckets = {}
        self.stdout = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))

        def mock(name, **kwargs):
            return stack.enter_context(patch(name, **kwargs))

        stack.enter_context(patch('supabase_setup.PRODUCTION_JOURNAL', self.args.journal.resolve()))
        mock('terraform_run.clean_environment')
        mock('hosted_target.production_target', return_value=POLICY)
        self.answer = mock('builtins.input', return_value='yes')
        mock('session_resources.restore', return_value=self.session)
        mock('supabase_setup.sys.stdin.isatty', return_value=True)
        self.prompt = mock('supabase_setup.getpass.getpass', return_value='private-token')
        self.vault = mock('supabase_setup.Vault').return_value
        self.vault.get.return_value = {'value': 'private-password'}
        self.vault.put.return_value = 'https://vault.invalid/secret/version'
        self.api = mock('supabase_setup.json_request', side_effect=self.management)
        mock('supabase_setup.select_keys', return_value=('public', 'private-key'))
        mock('supabase_setup.transfer_urls', return_value={'direct_url_version': 'version'})
        mock('cloud_ops.request', side_effect=self.storage)
        mock('supabase_auth.request', side_effect=self.public_auth)

    def management(self, url, method, token, body=None):
        self.assertEqual(token, 'private-token')
        base = 'https://api.supabase.com/v1/'
        if url == base + 'organizations/slug':
            return self.org
        if url == base + 'projects':
            if method == 'POST':
                self.assertTrue(self.journal()['project_pending'])
                self.assertEqual(body['organization_slug'], 'slug')
                self.assertEqual(body['region_selection']['code'], 'eu-north-1')
                self.projects.append(PROJECT)
                if self.lose_reply:
                    raise SafeFailure('Lost project creation reply.')
                return self.project
            return self.projects
        project = base + 'projects/' + REF
        if url == project:
            return self.project
        if url == project + '/api-keys?reveal=true':
            return []
        if url == project + '/config/auth/signing-keys':
            return {'keys': [dict(id='production-key', status='in_use', algorithm='ES256')]}
        self.assertEqual(url, project + '/config/auth')
        if method == 'PATCH':
            self.auth.update(body)
        return self.auth

    def storage(self, url, method='GET', key=None, body=None):
        base = 'https://' + REF + '.supabase.co/storage/v1/bucket'
        self.assertEqual(key, 'private-key')
        if method == 'POST':
            self.assertEqual(url, base)
            bucket = json.loads(body)
            self.buckets[bucket['id']] = bucket
            return 200, b'{}'
        self.assertTrue(url.startswith(base))
        return 200, json.dumps([] if url == base else self.buckets[url.split('/')[-1]]).encode()

    def public_auth(self, url, key=None):
        base = 'https://' + REF + '.supabase.co/auth/v1'
        if url == base + '/settings':
            self.assertEqual(key, 'public')
            return 200, b'{"disable_signup":true,"saml_enabled":false,"external":{"email":true,"phone":false,"anonymous_users":false}}'
        self.assertEqual(url, base + '/.well-known/jwks.json')
        return 200, b'{"keys":[{"kid":"production-key","alg":"ES256","kty":"EC"}]}'

    def foundation(self, **change):
        """The owner's private input: empty, as first-time setup needs it, plus `change`."""
        example = json.loads((INFRA/'config/foundation.production.example.json').read_text())['config']
        self.args.foundation.write_text(json.dumps({'config': {
            **example, **AZURE, 'vault_name': POLICY['vault_name'], 'release_sha': 'a' * 40, **change}}))

    def opened(self, hosts=None, **change):
        self.foundation(public_hosts={'web': 'app.tonyai.io', 'api': 'api.tonyai.io', 'certificates': True, **(hosts or {})}, **change)

    def accepted(self):
        try:
            run(self.args)
        except SafeFailure as error:
            self.fail('refused: ' + str(error))

    def public_host(self, **change):
        self.args.config.write_text(json.dumps({**self.config, 'public_web_host': 'app.tonyai.io', **change}))

    def patches(self):
        return [call for call in self.api.call_args_list if call.args[1] != 'GET']

    def reconciled(self):
        """Production as it is today: set up, on its public host, about to be reconciled."""
        run(self.args)
        self.args.reconcile_auth_only = True
        self.public_host()
        self.opened()
        self.accepted()
        for mock in (self.api, self.answer, self.prompt):
            mock.reset_mock()
        self.stdout.truncate(0)

    def journal(self):
        return json.loads(self.args.journal.read_text())

    def refused(self):
        with self.assertRaises(SafeFailure):
            run(self.args)
        self.vault.put.assert_not_called()
        for call in self.api.call_args_list:
            self.assertEqual(call.args[1], 'GET')
            self.assertNotIn('reveal', call.args[0])

    def test_successful_creation_and_completed_noop(self):
        run(self.args)
        self.assertTrue(self.journal()['configured'])
        self.api.reset_mock()
        self.vault.put.reset_mock()
        run(self.args)
        self.vault.put.assert_not_called()
        self.assertTrue(all(call.args[1] == 'GET' and 'reveal' not in call.args[0]
                            for call in self.api.call_args_list))

    def test_lost_creation_resume_and_auth_reconciliation(self):
        self.lose_reply = True
        with self.assertRaisesRegex(SafeFailure, 'Lost project'):
            run(self.args)
        self.api.reset_mock()
        self.projects.clear()
        self.refused()
        self.projects.append(PROJECT)
        run(self.args)
        self.assertTrue(self.journal()['configured'])
        self.assertEqual(self.journal()['project_ref'], REF)
        self.assertEqual(self.journal()['target'], TARGET)
        self.assertEqual(set(self.buckets), {'evidence', 'import-sources', 'report-artifacts', 'company-logos'})
        for bucket in self.buckets.values():
            self.assertIs(bucket['public'], False)
        self.assertTrue(self.auth['disable_signup'])
        self.assertEqual(self.auth['site_url'], ORIGIN)
        self.assertEqual(self.auth['uri_allow_list'], ','.join(ORIGIN + p for p in ('', '/login', '/auth/confirm')))
        self.vault.put.assert_called_once()
        self.auth['disable_signup'] = False
        self.args.reconcile_auth_only = True
        self.public_host()
        self.opened()
        self.accepted()
        self.assertTrue(self.auth['disable_signup'])
        self.vault.put.assert_called_once()
        self.assertNotIn('private-', self.stdout.getvalue() + self.args.journal.read_text())
        self.assertNotIn('QA_AUTH_POLICY_DIGEST', self.stdout.getvalue())

    def test_config_swaps_before_management_calls(self):
        for delta in [dict(name='tonyaiqt-staging-qa'), dict(organization_id='other'), dict(organization_slug='other'),
                      dict(vault='tonyaiqtvault'), dict(web_origin=ORIGIN.replace('real', 'other')),
                      dict(public_web_host='qa.tonyai.io'), dict(public_web_host='app.tonyai.io')]:
            self.args.config.write_text(json.dumps({**self.config, **delta}))
            self.refused()
        self.args.config.write_text(json.dumps(self.config))
        self.args.billing_approved = False
        self.refused()
        self.args.billing_approved = True
        self.args.journal = self.args.journal.with_name('qa.json')
        self.refused()
        self.api.assert_not_called()

    def test_auth_policy_change_keeps_the_public_host_and_is_confirmed_by_name(self):
        self.reconciled()
        self.auth.update(jwt_exp=60, smtp_pass='private-smtp', external_github_enabled=True)
        run(self.args)
        self.answer.assert_called_once()
        self.assertEqual(len(self.patches()), 1)
        self.assertEqual(self.auth['jwt_exp'], 3600)
        self.assertEqual(self.auth['site_url'], 'https://app.tonyai.io')
        self.assertTrue(self.auth['uri_allow_list'].startswith('https://app.tonyai.io,https://app.tonyai.io/login,'))
        self.assertIn(ORIGIN + '/auth/confirm', self.auth['uri_allow_list'])
        said = self.stdout.getvalue()
        self.assertIn('differ from the policy: external_github_enabled, jwt_exp.', said)
        self.assertIs(self.auth['external_github_enabled'], False)
        self.assertIn('production variable PRODUCTION_AUTH_POLICY_DIGEST): authpolicy-v1:', said)
        self.assertNotIn('private-', said)
        self.assertEqual(self.journal()['target'], TARGET)

    def test_auth_policy_without_a_difference_writes_and_asks_nothing(self):
        self.reconciled()
        run(self.args)
        self.answer.assert_not_called()
        self.assertEqual(self.patches(), [])
        self.assertIn('PRODUCTION_AUTH_POLICY_DIGEST', self.stdout.getvalue())

    def test_auth_policy_change_not_confirmed_leaves_auth_unchanged(self):
        self.reconciled()
        self.auth['jwt_exp'] = 60
        for answer in ('', 'no', 'YES', 'y'):
            self.answer.return_value = answer
            with self.subTest(answer), self.assertRaisesRegex(SafeFailure, 'Declined'):
                run(self.args)
        self.assertEqual((self.patches(), self.auth['jwt_exp']), ([], 60))
        self.assertNotIn('PRODUCTION_AUTH_POLICY_DIGEST', self.stdout.getvalue())

    def test_auth_policy_needs_the_certified_public_host_before_the_token(self):
        self.reconciled()
        self.args.config.write_text(json.dumps(self.config))
        cases = [('missing', {}, 'public_web_host": "app.tonyai.io"')]
        for host in ('qa.tonyai.io', 'api.tonyai.io', 'app.evil.io', ''):
            cases.append((host, dict(public_web_host=host), 'public_web_host": "app.tonyai.io"|Complete the nonsecret'))
        for name, change, message in cases:
            if change:
                self.public_host(**change)
            with self.subTest(name), self.assertRaisesRegex(SafeFailure, message):
                run(self.args)
        self.public_host()
        for hosts in (dict(certificates=False), dict(certificates=None), dict(certificates='yes'), dict(web='other.tonyai.io'), dict(api='api.qa.tonyai.io')):
            self.opened(hosts)
            with self.subTest(hosts), self.assertRaisesRegex(SafeFailure, 'Production Auth needs the reviewed foundation'):
                run(self.args)
        self.foundation()
        with self.assertRaisesRegex(SafeFailure, 'Production Auth needs the reviewed foundation'):
            run(self.args)
        # First-time setup never takes a public host, and still only an empty foundation.
        self.args.reconcile_auth_only = False
        with self.assertRaisesRegex(SafeFailure, 'First-time production setup'):
            run(self.args)
        self.args.config.write_text(json.dumps(self.config))
        self.opened()
        with self.assertRaisesRegex(SafeFailure, 'must match the selected environment and stage'):
            run(self.args)
        self.prompt.assert_not_called()
        self.api.assert_not_called()

    def test_auth_policy_takes_the_foundation_of_an_open_production_and_no_other_target(self):
        self.reconciled()
        # What the later release stages switched on, exactly as the owner's current input may hold it.
        self.opened({'monitored': True}, runtime_secrets_ready=True, smtp_secret_ready=True, availability_tests=True)
        self.accepted()
        self.api.reset_mock()
        self.prompt.reset_mock()
        other = '44444444-4444-4444-8444-444444444444'
        for change in (dict(subscription_id=other), dict(tenant_id=other), dict(owner_object_id=other), dict(vault_name='tonyaiprodother'),
                       dict(registry_name='tonyaiprodother'), dict(environment='staging'), dict(resource_group='tonyai-prod-other'),
                       dict(deployer_object_id=other), dict(apps_ready=True), dict(registration_secret_ready=True), dict(password='x')):
            self.opened(**change)
            with self.subTest(change), self.assertRaises(SafeFailure):
                run(self.args)
        self.prompt.assert_not_called()
        self.api.assert_not_called()

    def test_refuse_crossed_journals_and_provider_drift(self):
        self.projects = [PROJECT]
        self.refused()  # no creation intent
        for delta in [dict(target=self.config), dict(project_ref=QA), dict(project_pending=False), dict(project_pending='true'),
                      dict(project_ref='bad'), dict(target={**TARGET, 'qa_project_ref': 'z'*20})]:
            self.args.journal.write_text(json.dumps(dict(target=TARGET, project_pending=True, project_ref=REF) | delta))
            self.refused()
        self.args.journal.write_text(json.dumps(dict(target=TARGET, project_pending=True, project_ref=REF)))
        for org in [dict(id='other', plan='pro'), dict(id='org', plan='free')]:
            self.org = org
            self.refused()
        self.org = dict(id='org', plan='pro')
        for delta in [dict(id=QA), dict(id=QA, ref=REF), dict(name='qa'), dict(organization_id='other'), dict(region='other'),
                      dict(status='INACTIVE')]:
            self.project = {**PROJECT, **delta}
            self.refused()
        self.project = PROJECT
        self.projects.append(PROJECT)
        self.refused()
        self.args.journal.write_text(json.dumps(dict(target=TARGET, project_pending=True)))
        self.projects = [{**PROJECT, 'id': QA}]
        self.refused()
