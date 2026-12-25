"""Interrupted bootstrap disable/Auth resume and validated fresh-terminal journals."""
import contextlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from pooler import SafeFailure
from operation_journal import Journal
from runtime_urls import transfer_urls
from secure_transport import Vault
from supabase_setup import run
from test_supabase_resume import TARGET, REF
from test_security_failures import GOOD_URL
import test_resource_trust
import session_resources


class SetupTests(unittest.TestCase):
    def test_disable_lost_reply_resumes_exact_urls_without_reading_bootstrap_or_new_versions(self):
        with tempfile.TemporaryDirectory() as directory:
            journal=Journal(Path(directory)/'j.json',TARGET)
            records={'bootstrap-db-password':{'id':'https://vault.vault.azure.net/secrets/bootstrap-db-password/'+'b'*32,'value':'synthetic','attributes':{'enabled':True}}}
            writes=[];disabled=[]
            vault=Mock()
            vault.identifier.side_effect=lambda r,n,v=None: r['id']
            vault.get.side_effect=lambda n,v=None: records[n]
            def put(name,value,tags):
                writes.append(name)
                records[name]={'id':'https://vault.vault.azure.net/secrets/'+name+'/'+'a'*32,'value':value,'attributes':{'enabled':True},'tags':tags}
                return records[name]['id']
            def disable(name,version):
                self.assertEqual(journal.data['url_checkpoint']['bootstrap_password_version'],'b'*32)
                disabled.append((name,version))
                records.pop('bootstrap-db-password',None)
                if len(disabled)==1: raise SafeFailure('Lost reply.')
            vault.put.side_effect=put;vault.disable.side_effect=disable
            api=Mock(return_value=[{'database_type':'PRIMARY','connection_string':GOOD_URL}])
            with self.assertRaises(SafeFailure): transfer_urls(api,vault,REF,journal)
            journal.close();journal=Journal(Path(directory)/'j.json',TARGET)
            vault.get.reset_mock()
            versions=transfer_urls(api,vault,REF,journal)
            self.assertEqual(writes,['direct-url'])
            self.assertEqual(vault.get.call_args_list[0].args,('direct-url','a'*32))
            self.assertEqual(len(disabled),2)
            self.assertEqual(api.call_count,1)
            self.assertEqual(set(versions),{'direct_url_version'})
            self.assertNotIn('synthetic',journal.path.read_text())
            journal.close()

    def test_disable_requires_exact_version_and_disabled_acknowledgment(self):
        identity='https://vault.vault.azure.net/secrets/bootstrap-db-password/'+'a'*32
        for response in ({'id':identity,'attributes':{'enabled':False}}, {'id':identity,'attributes':{'enabled':True}}, {'id':identity[:-32]+'b'*32,'attributes':{'enabled':False}}):
            with patch('secure_transport.azure_token',return_value='synthetic'), patch('secure_transport.json_request',return_value=response) as request:
                if response['id']==identity and not response['attributes']['enabled']:
                    Vault('vault').disable('bootstrap-db-password','a'*32)
                else:
                    with self.assertRaises(SafeFailure): Vault('vault').disable('bootstrap-db-password','a'*32)
                self.assertEqual(request.call_args.args[1],'PATCH')
                self.assertEqual(request.call_args.args[3],{'attributes':{'enabled':False}})

    def test_setup_target_health_interruption_and_completed_resume(self):
        with tempfile.TemporaryDirectory() as directory:
            config=Path(directory)/'config.json';config.write_text(json.dumps(TARGET))
            foundation=Path(directory)/'foundation.json';foundation.write_text('{}')
            args=SimpleNamespace(config=config,foundation=foundation,journal=Path(directory)/'j.json')
            session={'VAULT_NAME':TARGET['vault'],'WEB_ORIGIN':TARGET['web_origin'],'AZURE_TENANT_ID':'tenant'}
            with contextlib.ExitStack() as stack:
                stack.enter_context(patch('terraform_run.clean_environment'))
                stack.enter_context(patch('foundation_contract.validate_foundation',return_value={'subscription_id':'sub','resource_group':'group','tenant_id':'tenant'}))
                restore=stack.enter_context(patch('session_resources.restore',return_value=session))
                prompt=stack.enter_context(patch('supabase_setup.getpass.getpass',return_value='synthetic'))
                stack.enter_context(patch('supabase_setup.sys.stdin.isatty',return_value=True))
                vault=stack.enter_context(patch('supabase_setup.Vault'))
                project=stack.enter_context(patch('supabase_setup.ensure_project',return_value=REF))
                api=stack.enter_context(patch('supabase_setup.json_request',return_value={'status':'ACTIVE_HEALTHY'}))
                transfer=stack.enter_context(patch('supabase_setup.transfer_runtime',return_value=('public',{'direct_url_version':'a'*32,'backend_secret_version':'b'*32})))
                signing=stack.enter_context(patch('supabase_setup.ensure_signing_key',return_value='kid'))
                auth=stack.enter_context(patch('supabase_setup.configure_auth',side_effect=SafeFailure('Interrupted.')))
                stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
                for field in session:
                    restore.return_value={**session,field:'foreign'}
                    with self.assertRaises(SafeFailure): run(args)
                    prompt.assert_not_called();vault.assert_not_called()
                restore.return_value=session
                api.return_value={'status':'COMING_UP'}
                with self.assertRaises(SafeFailure): run(args)
                transfer.assert_not_called()
                api.return_value={'status':'ACTIVE_HEALTHY'}
                with self.assertRaises(SafeFailure): run(args)
                # Reopening the journal also proves every failure released its lock.
                journal=Journal(args.journal,TARGET);self.assertFalse(journal.data.get('configured',False));journal.close()
                auth.side_effect=None
                run(args)
                self.assertTrue(json.loads(args.journal.read_text())['configured'])
                count=transfer.call_count
                run(args)
                self.assertEqual(transfer.call_count,count)
                self.assertEqual(auth.call_count,2)
                self.assertTrue(all(c.args[0]=='https://api.supabase.com/v1/projects/'+REF for c in api.call_args_list))

    def test_auth_only_requires_completed_journal_and_never_transfers_or_rotates(self):
        with tempfile.TemporaryDirectory() as directory, contextlib.ExitStack() as stack:
            config = Path(directory) / 'config.json'; config.write_text(json.dumps(TARGET))
            foundation = Path(directory) / 'foundation.json'; foundation.write_text('{}')
            args = SimpleNamespace(config=config, foundation=foundation, journal=Path(directory) / 'j.json', reconcile_auth_only=True)
            stack.enter_context(patch('terraform_run.clean_environment'))
            foundation_config = {'subscription_id':'sub','resource_group':'group','tenant_id':'tenant',
                                 'public_hosts': {'web': 'qa.tonyai.io', 'api': 'api.qa.tonyai.io', 'certificates': True}}
            stack.enter_context(patch('foundation_contract.validate_foundation', return_value=foundation_config))
            stack.enter_context(patch('session_resources.restore', return_value={'VAULT_NAME':TARGET['vault'],'WEB_ORIGIN':TARGET['web_origin'],'AZURE_TENANT_ID':'tenant'}))
            stack.enter_context(patch('supabase_setup.getpass.getpass', return_value='synthetic'))
            stack.enter_context(patch('supabase_setup.sys.stdin.isatty', return_value=True))
            stack.enter_context(patch('supabase_setup.Vault'))
            project = stack.enter_context(patch('supabase_setup.ensure_project', return_value=REF))
            active = {'id': 'kid', 'status': 'in_use', 'algorithm': 'ES256'}
            api = stack.enter_context(patch('supabase_setup.json_request', side_effect=lambda url, *args: {'keys':[active]} if url.endswith('signing-keys') else {'status':'ACTIVE_HEALTHY'}))
            stack.enter_context(patch('supabase_setup.select_keys', return_value=('public','backend')))
            transfer = stack.enter_context(patch('supabase_setup.transfer_runtime'))
            signing = stack.enter_context(patch('supabase_setup.ensure_signing_key'))
            auth = stack.enter_context(patch('supabase_setup.configure_auth'))
            said = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            with self.assertRaises(SafeFailure): run(args)
            project.assert_not_called()
            for missing_ref in (None, '', 'invalid'):
                journal = Journal(args.journal, TARGET); journal.set(configured=True, project_ref=missing_ref); journal.close()
                with self.assertRaises(SafeFailure): run(args)
                project.assert_not_called()
            journal = Journal(args.journal, TARGET); journal.set(configured=True, project_ref=REF); journal.close()
            run(args); run(args)
            self.assertEqual(auth.call_count, 2)
            self.assertIn('(record as the QA variable QA_AUTH_POLICY_DIGEST): authpolicy-v1:', said.getvalue())
            self.assertNotIn('PRODUCTION', said.getvalue())
            auth.assert_called_with(unittest.mock.ANY, REF, TARGET['web_origin'], 'public', 'kid', public_web_host=None)
            # A bound public host joins the same completed journal; the journal target is unchanged.
            config.write_text(json.dumps({**TARGET, 'public_web_host': 'qa.tonyai.io'}))
            try:
                run(args)
            except SafeFailure as error:
                self.fail('A public web host must not orphan the completed journal: ' + str(error))
            auth.assert_called_with(unittest.mock.ANY, REF, TARGET['web_origin'], 'public', 'kid', public_web_host='qa.tonyai.io')
            self.assertEqual(json.loads(args.journal.read_text())['target'], TARGET)
            # Any other host, or one whose certificate does not exist yet, stops before a key is read.
            calls = auth.call_count
            for host, certified in (('other.tonyai.io', True), ('qa.evil.io', True), ('qa.tonyai.io', False)):
                foundation_config['public_hosts']['certificates'] = certified
                config.write_text(json.dumps({**TARGET, 'public_web_host': host}))
                with self.subTest(host=host, certified=certified), self.assertRaises(SafeFailure): run(args)
            foundation_config['public_hosts']['certificates'] = True
            self.assertEqual(auth.call_count, calls)
            config.write_text(json.dumps(TARGET))
            transfer.assert_not_called(); signing.assert_not_called()
            self.assertTrue(all(call.args[1] == 'GET' for call in api.call_args_list))
            auth.side_effect = SafeFailure('Drift')
            with self.assertRaises(SafeFailure): run(args)
            auth.side_effect = None
            active['status'] = 'standby'
            with self.assertRaises(SafeFailure): run(args)


class JournalSessionTests(unittest.TestCase):
    def test_session_uses_completed_bound_journal_and_ignores_obsolete_tags(self):
        fixture=test_resource_trust.ResourceTrustTests();fixture.setUp()
        fixture.tags['supabaseProjectRef']='z'*20
        valid={'target':{'vault':'vault','web_origin':'https://tonyai-staging-web.real.swedencentral.azurecontainerapps.io'},'project_ref':REF,'configured':True}
        with tempfile.TemporaryDirectory() as directory, patch.object(session_resources,'az',side_effect=fixture.az):
            path=Path(directory)/'j.json';path.write_text(json.dumps(valid))
            env=session_resources.restore('sub','staging',path)
            self.assertEqual(env['SUPABASE_PROJECT_REF'],REF)
            self.assertNotIn('API_DIGEST',env)
            for change in ({'configured':False},{'project_ref':'invalid'},{'target':{**valid['target'],'vault':'foreign'}},{'target':{**valid['target'],'web_origin':'https://evil.invalid'}}):
                path.write_text(json.dumps({**valid,**change}))
                with self.assertRaises(SafeFailure): session_resources.restore('sub','staging',path)
