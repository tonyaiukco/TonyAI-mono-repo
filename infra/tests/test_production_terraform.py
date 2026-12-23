"""Offline release runner fixtures shared with the disposable AzAPI mock plans."""

import json
import os
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_terraform as tf
from pooler import SafeFailure
from production_authority import Owner, digest
from supabase_project import production_binding
from test_hosted_target import PRODUCTION


def fixture(stage, policy=PRODUCTION):
    backend = {
        k: policy[k] for k in ('subscription_id', 'tenant_id', 'environment', 'owner_object_id', 'location')
    }
    backend.update(
        resource_group=policy['backend_resource_group'],
        storage_account=policy['backend_storage_account'],
        application_object_id='',
        allowed_ipv4=['8.8.8.8/32'],
    )
    domain = 'example.swedencentral.azurecontainerapps.io'
    journal = dict(
        project_ref='p' * 20,
        configured=True,
        project_pending=True,
        target=production_binding(policy, 'https://tonyaiprod-production-web.' + domain),
        versions=dict(direct_url_version='1' * 32, backend_secret_version='2' * 32),
        url_checkpoint=dict(direct_url_version='1' * 32),
    )
    review = dict(
        policy_sha256=digest(policy),
        backend_sha256=digest(backend),
        project_ref=journal['project_ref'],
        default_domain=domain,
        versions=journal['versions'].copy(),
        database_secret_version='3' * 32,
    )
    candidate = dict(
        source_sha='a' * 40,
        web_digest='sha256:' + 'a' * 64,
        api_digest='sha256:' + 'b' * 64,
        database_secret_version='3' * 32,
        backend_secret_version='2' * 32,
    )
    permit = dict(
        candidate,
        owner_object_id=policy['owner_object_id'],
        stage=stage,
        project_ref='p' * 20,
        default_domain=domain,
        operator_cidr='8.8.8.8/32',
    )
    target = {
        k: policy[k]
        for k in (
            'subscription_id',
            'tenant_id',
            'environment',
            'resource_group',
            'prefix',
            'registry_name',
            'vault_name',
        )
    }
    if stage in tf.STAGES['foundation']:
        lane = 'foundation'
        target.update(
            runtime_secrets_ready=True,
            owner_object_id=policy['owner_object_id'],
            release_sha=candidate['source_sha'],
            repository='owner/repo',
        )
        bound = stage in ('certificates', 'monitored', 'availability')
        if stage != 'runtime':
            target['email'] = dict(
                custom_domain='notify.tonyai.io',
                custom_domain_verified=bound,
                tenant_id=target['tenant_id'],
                client_id='00000000-0000-0000-0000-000000000010',
                principal_id='00000000-0000-0000-0000-000000000011',
            )
        if bound:
            target.update(
                smtp_secret_ready=True,
                public_hosts=dict(
                    tf.HOSTS, certificates=True, monitored=stage in ('monitored', 'availability')
                ),
            )
        if stage in ('monitored', 'availability'):
            target.update(
                availability_tests=stage == 'availability',
                monitoring=dict(
                    operator_name='Operator',
                    operator_email='operator@example.com',
                    supabase_project_ref='p' * 20,
                    **{
                        k: candidate[k]
                        for k in ('api_digest', 'backend_secret_version', 'database_secret_version')
                    },
                ),
            )
        inputs = dict(config=target)
    else:
        lane = 'application'
        release = dict(
            candidate,
            release_id='r00' + str(1 + tf.STAGES['application'].index(stage)),
            supabase_project_ref='p' * 20,
            storage_cleanup_hold=True,
            storage_sweep_interval_seconds=300,
        )
        target['default_domain'] = domain
        if stage != 'restricted':
            target['public_hosts'] = dict(tf.HOSTS, bound=stage != 'bind')
        if stage in ('tls', 'open'):
            release['mail'] = {
                'host': 'smtp.azurecomm.net',
                'port': 587,
                'secure': False,
                'user': 'tonyaiprod-production-smtp',
                'from': 'DoNotReply@notify.tonyai.io',
                'password_secret_version': '4' * 32,
            }
        inputs = dict(foundation=target, release=release)
    permit['inputs_sha256'] = digest(inputs)
    return lane, backend, inputs, permit, journal, review


@patch.dict(os.environ, {}, clear=True)
class ProductionTerraform(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / 'synthetic.json'
        path.write_text(json.dumps(PRODUCTION))
        policy = patch('hosted_target.PRODUCTION_PATH', path)
        policy.start()
        self.addCleanup(policy.stop)

    def prepare(self, stage):
        lane, backend, inputs, permit, journal, review = fixture(stage)
        owner = Owner(review, PRODUCTION, backend, journal)
        owner.verified = True
        return lane, backend, inputs, 'plan', permit, owner

    def test_stages(self):
        for lane, stages in tf.STAGES.items():
            for stage in stages:
                with self.subTest(stage=stage):
                    permit = tf.validate(*self.prepare(stage))
                    self.assertEqual(permit['lane'], lane)
                    self.assertEqual(permit['allowed_ips'], ['8.8.8.8/32'])

    def test_crossed_stages(self):
        for stage, selector, change in [
            ('runtime', 'config', dict(smtp_secret_ready=True)),
            ('runtime', 'config', dict(runtime_secrets_ready=False)),
            ('runtime', 'config', dict(registration_secret_ready=True)),
            ('runtime', 'config', dict(deployer_object_id='bot')),
            ('certificates', 'config', dict(availability_tests=True)),
            ('monitored', 'config', dict(monitoring=None)),
            ('tls', 'foundation', dict(public_hosts=dict(tf.HOSTS, bound=False))),
            ('restricted', 'foundation', dict(prefix='tonyaiqt')),
            ('bind', 'release', dict(storage_cleanup_hold=False)),
            ('restricted', 'release', dict(supabase_project_ref='a' * 20)),
            ('open', 'release', dict(web_digest='sha256:' + 'e' * 64)),
            (
                'tls',
                'release',
                dict(registration=dict(code_secret_version='a' * 32, allow_placeholder_consent=False)),
            ),
        ]:
            args = self.prepare(stage)
            args[2][selector].update(change)
            args[4]['inputs_sha256'] = digest(args[2])
            with self.subTest(change=change), self.assertRaises(SafeFailure):
                tf.validate(*args)

    def test_mail_qa_sender_and_insecure_settings(self):
        for change in [
            {'from': 'x@qa.tonyai.io'},
            {'from': 'x@tonyai.io'},
            {'user': 'tonyaiqt-staging-smtp'},
            {'host': 'smtp.example.org'},
            {'secure': True},
            {'port': 25},
        ]:
            args = self.prepare('tls')
            args[2]['release']['mail'].update(change)
            args[4]['inputs_sha256'] = digest(args[2])
            with self.assertRaises(SafeFailure):
                tf.validate(*args)

    def test_refuse_before_terraform(self):
        for change in [
            dict(stage='open'),
            dict(inputs_sha256='0' * 64),
            dict(unknown=True),
            dict(owner_object_id='wrong'),
            dict(project_ref='a' * 20),
            dict(operator_cidr='0.0.0.0/0'),
            dict(monitor_cidrs=['8.8.8.8/24']),
            dict(database_secret_version='1' * 32),
        ]:
            lane, backend, inputs, action, permit, owner = self.prepare('tls')
            permit.update(change)
            with patch.object(tf.subprocess, 'run') as run, self.assertRaises(SafeFailure):
                tf.invoke(lane, backend, inputs, action, permit, owner=owner)
            run.assert_not_called()

    def test_saved_plan(self):
        lane, backend, inputs, _, permit, owner = self.prepare('restricted')
        actions = []

        def execute(cmd, **kwargs):
            actions.append(cmd[2])
            root = Path(cmd[1].split('=', 1)[1])
            self.assertEqual(json.loads((root / 'release-inputs.json').read_text()), inputs)
            self.assertEqual(kwargs['env']['ARM_SUBSCRIPTION_ID'], PRODUCTION['subscription_id'])
            if cmd[2] == 'plan':
                (root / 'release.tfplan').write_bytes(b'synthetic')
            if cmd[2] == 'apply':
                self.assertEqual(Path(cmd[-1]).read_bytes(), b'synthetic')
            return tf.subprocess.CompletedProcess(cmd, 0, stdout=b'{"complete":true,"resource_changes":[]}')

        with (
            patch.object(tf.subprocess, 'run', side_effect=execute),
            patch.object(owner, 'confirm') as approval,
            patch.object(tf, 'verify_changed_tokens') as tokens,
        ):
            tf.invoke(lane, backend, inputs, 'apply', permit, owner=owner)
        tokens.assert_called_once_with(owner, {'complete': True, 'resource_changes': []})
        self.assertEqual(actions, ['init', 'plan', 'show', 'apply'])
        self.assertEqual(approval.call_count, 3)
        self.assertTrue(approval.call_args.kwargs['paid'])

    def test_plan_actions(self):
        def plan(stage, name, actions, index):
            item = dict(name=name, index=index, type='azapi_resource', change=dict(actions=actions))
            tf.inspect_plan(dict(complete=True, resource_changes=[item]), stage, PRODUCTION)

        plan('runtime', 'grant', ['create'], 'secret-database-url')
        plan('restricted', 'app', ['create'], 'api')
        for args in [
            ('runtime', 'grant', ['create'], 'secret-direct-url'),
            ('mail', 'grant', ['create'], 'secret-smtp-password'),
            ('restricted', 'app', ['delete', 'create'], 'web'),
            ('open', 'app', ['create'], 'api'),
            ('monitored', 'vault', ['update'], None),
        ]:
            with self.assertRaises(SafeFailure):
                plan(*args)

    def test_runtime_only_accepts_container_logs_location_backfill(self):
        parent = (
            f'/subscriptions/{PRODUCTION["subscription_id"]}/resourceGroups/{PRODUCTION["resource_group"]}'
            '/providers/Microsoft.App/managedEnvironments/tonyaiprod-production-env'
        )
        before = dict(
            id=parent + '/providers/Microsoft.Insights/diagnosticSettings/container-logs',
            parent_id=parent,
            name='container-logs',
            location=None,
            type='Microsoft.Insights/diagnosticSettings@2021-05-01-preview',
            body=dict(properties=dict(workspaceId='original', logs=[dict(enabled=True)])),
            output={},
        )
        after = deepcopy(before)
        after['location'] = 'swedencentral'
        change = dict(actions=['update'], before=before, after=after)
        drift = dict(
            mode='managed',
            type='azapi_resource',
            name='diagnostics',
            address='azapi_resource.diagnostics',
            change=change,
        )
        plan = dict(complete=True, resource_changes=[], resource_drift=[drift])

        def reject(stage='runtime'):
            with self.assertRaisesRegex(SafeFailure, 'provider drift'):
                tf.inspect_plan(plan, stage, PRODUCTION)

        tf.inspect_plan(plan, 'runtime', PRODUCTION)
        for stage in ('mail', 'restricted', 'monitored', 'open'):
            reject(stage)
        for key, value in (
            ('address', 'azapi_resource.other'), ('name', 'other'), ('type', 'other'),
            ('mode', 'data'), ('index', 0), ('module_address', 'module.other'),
            ('previous_address', 'azapi_resource.old'),
        ):
            with self.subTest(key=key), patch.dict(drift, {key: value}):
                reject()
        for updates in (dict(actions=['delete', 'create']), dict(importing={}), dict(actions=['create'])):
            with patch.dict(change, updates):
                reject()
        for key in ('id', 'parent_id', 'type', 'name'):
            with patch.dict(before, {key: 'other'}), patch.dict(after, {key: 'other'}):
                reject()
        with patch.dict(before, location=''):
            reject()
        with patch.dict(before):
            del before['location']
            reject()
        for value in ('northeurope', None, ''):
            with patch.dict(after, location=value):
                reject()
        with patch.dict(after, location='northeurope'), self.assertRaisesRegex(SafeFailure, 'provider drift'):
            tf.inspect_plan(plan, 'runtime', dict(PRODUCTION, location='northeurope'))
        for updates in (dict(id='other'), dict(output={'changed': True}), dict(tags={})):
            with patch.dict(after, updates):
                reject()
        with patch.dict(after['body']['properties'], workspaceId='other'):
            reject()
        with patch.dict(after['body']['properties']['logs'][0], enabled=1):
            reject()
        with patch.dict(plan, resource_drift=[drift, drift]):
            reject()
        with patch.dict(plan, resource_changes=[drift]), self.assertRaisesRegex(SafeFailure, 'foundation'):
            tf.inspect_plan(plan, 'runtime', PRODUCTION)

    def test_provider_drift_is_limited_to_named_computed_leaves(self):
        group = (
            f'/subscriptions/{PRODUCTION["subscription_id"]}/resourceGroups/{PRODUCTION["resource_group"]}'
        )
        for name, stage, field, path in [
            ('app', 'tls', 'latestReadyRevisionName', 'containerApps/tonyaiprod-production-web'),
            (
                'certificate',
                'monitored',
                'validationToken',
                'managedEnvironments/tonyaiprod-production-env/managedCertificates/tonyaiprod-production-web-cert',
            ),
        ]:
            before = dict(
                id=group + '/providers/Microsoft.App/' + path,
                tags=dict(releaseSha='approved'),
                body=dict(properties=dict(value=1)),
                output=dict(properties={field: 'old', 'configuration': {'ingress': {'fqdn': 'same'}}}),
            )
            after = deepcopy(before)
            after['output']['properties'][field] = 'new'
            drift = dict(
                mode='managed',
                type='azapi_resource',
                name=name,
                index='web',
                address=f'azapi_resource.{name}["web"]',
                change=dict(actions=['update'], before=before, after=after),
            )
            plan = dict(complete=True, resource_changes=[], resource_drift=[drift])
            tf.inspect_plan(plan, stage, PRODUCTION)
            with self.assertRaisesRegex(SafeFailure, 'provider drift'):
                tf.inspect_plan(plan, 'runtime', PRODUCTION)
            for change in (
                dict(id=before['id'] + '-moved'),
                dict(tags=dict(releaseSha='unknown')),
                dict(body=dict(properties=dict(value=True))),
                dict(
                    output=dict(
                        properties={field: 'new', 'configuration': {'ingress': {'fqdn': 'different'}}}
                    )
                ),
            ):
                with (
                    self.subTest(name=name, change=change),
                    patch.dict(after, change),
                    self.assertRaisesRegex(SafeFailure, 'provider drift'),
                ):
                    tf.inspect_plan(plan, stage, PRODUCTION)
            for updates in (dict(importing={'id': 'external'}), dict(actions=['read'])):
                with (
                    patch.dict(drift['change'], updates),
                    self.assertRaisesRegex(SafeFailure, 'provider drift'),
                ):
                    tf.inspect_plan(plan, stage, PRODUCTION)
            with (
                patch.dict(before, id='wrong'),
                patch.dict(after, id='wrong'),
                self.assertRaisesRegex(SafeFailure, 'provider drift'),
            ):
                tf.inspect_plan(plan, stage, PRODUCTION)
            with (
                patch.dict(after['output']['properties'], {field: 'old'}),
                self.assertRaisesRegex(SafeFailure, 'provider drift'),
            ):
                tf.inspect_plan(plan, stage, PRODUCTION)
            with self.assertRaisesRegex(SafeFailure, 'provider drift'):
                tf.inspect_plan(plan, 'tls' if stage == 'monitored' else 'monitored', PRODUCTION)
            for change in (
                dict(previous_address='moved'),
                dict(address='unreviewed'),
                dict(mode='data'),
                dict(type='foreign'),
                dict(index='api'),
                dict(name='environment'),
                dict(module_address='module.other'),
            ):
                with patch.dict(drift, change), self.assertRaisesRegex(SafeFailure, 'provider drift'):
                    tf.inspect_plan(plan, stage, PRODUCTION)
            with (
                patch.dict(drift['change'], actions=['delete', 'create']),
                self.assertRaisesRegex(SafeFailure, 'provider drift'),
            ):
                tf.inspect_plan(plan, stage, PRODUCTION)

    def paired_refresh(self):
        plan = dict(complete=True, resource_drift=[], resource_changes=[])
        for kind in ('api', 'web'):
            row = dict(
                mode='managed', type='azapi_resource', name='app', index=kind,
                address=f'azapi_resource.app["{kind}"]', provider_name='registry.terraform.io/azure/azapi',
            )
            probes = [dict(type=name, httpGet=dict(path='/health', port=3001), timeoutSeconds=2)
                      for name in ('Startup', 'Liveness', 'Readiness')]
            props = dict(configuration=dict(ingress=dict(transport='auto', ipSecurityRestrictions=['operator'])),
                         template=dict(containers=[dict(image='prior', probes=probes)], revisionSuffix='r003'))
            original = dict(id=tf._resource_id(PRODUCTION, 'app', kind), body=dict(properties=props),
                            tags=dict(release='r003'), output=dict(properties=dict(latestReadyRevisionName='prior')))
            refreshed = deepcopy(original)
            live = refreshed['body']['properties']
            live['configuration']['ingress']['transport'] = 'Auto'
            live['template']['containers'][0]['probes'] = deepcopy(probes[1:] + probes[:1])
            refreshed['output']['properties']['latestReadyRevisionName'] = 'current'
            desired = deepcopy(original)
            desired.pop('output')
            desired['tags']['release'] = 'r004'
            template = desired['body']['properties']['template']
            template['revisionSuffix'] = 'r004'
            template['containers'][0]['image'] = 'candidate'
            plan['resource_drift'].append(dict(row, change=dict(actions=['update'], before=original, after=refreshed)))
            update = dict(actions=['update'], before=deepcopy(refreshed), after=desired, after_unknown={'output': True})
            plan['resource_changes'].insert(0, dict(row, change=update))
        return plan

    def test_paired_refresh_preserves_plan_and_every_probe_setting(self):
        plan = self.paired_refresh()
        for stage in ('tls', 'open'):
            before = deepcopy(plan)
            tf.inspect_plan(plan, stage, PRODUCTION)
            self.assertEqual(plan, before)
        for stage in ('bind', 'restricted', 'runtime', 'monitored'):
            with self.assertRaisesRegex(SafeFailure, 'provider drift'):
                tf.inspect_plan(plan, stage, PRODUCTION)
        for row in plan['resource_drift'] + plan['resource_changes']:
            side = 'after' if row in plan['resource_drift'] else 'before'
            row['change'][side]['output']['properties']['latestReadyRevisionName'] = 'prior'
        tf.inspect_plan(plan, 'open', PRODUCTION)

    def test_reject_partial_or_unbound_refresh(self):
        plan = self.paired_refresh()
        for key in ('action_invocations', 'output_changes'):
            with patch.dict(plan, {key: ['other']}), self.assertRaises(SafeFailure):
                tf.inspect_plan(plan, 'tls', PRODUCTION)
        for key in ('resource_drift', 'resource_changes'):
            rows = plan[key]
            for subset in (rows[:1], rows * 2, [rows[0], rows[0]]):
                with patch.dict(plan, {key: subset}), self.assertRaises(SafeFailure):
                    tf.inspect_plan(plan, 'tls', PRODUCTION)
            for row in rows:
                for update in (dict(previous_address='moved'), dict(provider_name='other'), dict(deposed='old'),
                               dict(mode='data'), dict(address='another'), dict(module_address='elsewhere')):
                    with patch.dict(row, update), self.assertRaises(SafeFailure):
                        tf.inspect_plan(plan, 'tls', PRODUCTION)
                for update in (dict(actions=['create']), dict(importing={}), dict(after_unknown={'body': True})):
                    with patch.dict(row['change'], update), self.assertRaises(SafeFailure):
                        tf.inspect_plan(plan, 'tls', PRODUCTION)
        with patch.dict(plan['resource_changes'][0]['change']['before'], tags={}), self.assertRaises(SafeFailure):
            tf.inspect_plan(plan, 'tls', PRODUCTION)

    def test_reject_additional_refresh_even_when_it_matches_plan_start(self):
        plan = self.paired_refresh()
        for refreshed, update in zip(plan['resource_drift'], reversed(plan['resource_changes'])):
            live = refreshed['change']['after']
            props = live['body']['properties']
            container = props['template']['containers'][0]
            probes = container['probes']
            with patch.dict(update['change'], before=live):
                for obj, change in (
                    (live, dict(tags={})), (live, dict(id='other')),
                    (live['output']['properties'], dict(fqdn='other')),
                    (props['configuration']['ingress'], dict(transport='auto')),
                    (props['configuration']['ingress'], dict(ipSecurityRestrictions=[])),
                    (container, dict(image='other')), (container, dict(probes=probes[::-1])),
                    (probes[-1]['httpGet'], dict(path='/other')), (probes[0], dict(timeoutSeconds=5)),
                ):
                    with patch.dict(obj, change), self.assertRaisesRegex(SafeFailure, 'provider drift'):
                        tf.inspect_plan(plan, 'open', PRODUCTION)
            desired = update['change']['after']['body']['properties']
            containers = desired['template']['containers']
            for obj, change in (
                (desired['configuration']['ingress'], dict(transport='http')),
                (desired['template'], dict(containers=containers * 2)),
                (containers[0]['probes'][1], dict(timeoutSeconds=8)),
            ):
                with patch.dict(obj, change), self.assertRaises(SafeFailure):
                    tf.inspect_plan(plan, 'tls', PRODUCTION)

    def test_changed_token_requires_fresh_authoritative_txt(self):
        *_, owner = self.prepare('monitored')
        servers = ['ns1.synthetic.invalid', 'ns2.synthetic.invalid']
        owner.review['dns_authorities'] = servers
        change = {'after': {'output': {'properties': {'validationToken': 'fresh'}}}}
        answer = (
            ';; Got answer:\n'
            ';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 56189\n'
            ';; flags: qr aa; QUERY: 1, ANSWER: 1, AUTHORITY: 0, ADDITIONAL: 1\n'
            ';; OPT PSEUDOSECTION:\n; EDNS: version: 0, flags:; udp: 1232\n'
            '_dnsauth.app.tonyai.io.\t300\tIN\tTXT\t"fresh"\n'
        )

        def lookup(argv, **options):
            home = Path(options.get('env', {}).get('HOME', 'missing'))
            self.assertEqual(options.get('env'), {'HOME': str(home), 'LC_ALL': 'C', 'PATH': os.defpath}, 'dig environment')
            self.assertTrue(home.is_dir() and not list(home.iterdir()), 'dig must start with an empty home')
            self.assertEqual(options.get('timeout'), 10)
            homes.append(home)
            self.assertEqual(confirm.call_count, len(homes))
            self.assertEqual(confirm.call_args.args, ('read fresh authoritative TXT for ' + host[:-1],
                                                       [servers[len(homes) - 1], tf.digest('fresh')]))
            self.assertEqual(argv, ['dig', '@' + servers[len(homes) - 1], host, 'TXT', '+norecurse',
                                    '+noall', '+comments', '+answer', '+tries=1', '+time=5'], 'dig arguments')
            return Mock(returncode=0, stdout=answer.replace('_dnsauth.app.tonyai.io.', host))

        with patch.object(owner, 'confirm') as confirm, patch('builtins.print') as notice:
            for index, host in [('web', '_dnsauth.app.tonyai.io.'), ('api', '_dnsauth.api.tonyai.io.')]:
                plan = dict(resource_drift=[dict(name='certificate', index=index, change=change)])
                homes = []
                with patch.object(tf.subprocess, 'run', side_effect=lookup):
                    tf.verify_changed_tokens(owner, plan)
                self.assertEqual(len(set(homes)), 2, 'check both authorities in fresh homes for ' + index)
                self.assertTrue(all(not home.exists() for home in homes), 'temporary dig HOME leaked')
                notice.assert_called_once()
                self.assertEqual(confirm.call_count, 2, 'one owner confirmation per authority')
                notice.reset_mock()
                confirm.reset_mock()

            good = answer.replace('_dnsauth.app.', '_dnsauth.api.')
            for reason, code, wrong in [
                ('rcode', 0, good.replace('NOERROR', 'SERVFAIL')),
                ('conflict', 0, good + good.splitlines()[1].replace('NOERROR', 'SERVFAIL') + '\n'),
                ('flags', 0, good + good.splitlines()[2] + '\n'),
                ('order', 0, '\n'.join(reversed(good.splitlines()))),
                ('query', 0, good.replace('qr ', '')),
                ('truncated', 0, good.replace('qr', 'qr tc')),
                ('questions', 0, good.replace('QUERY: 1', 'QUERY: 2')),
                ('class', 0, good.replace('IN', 'CH')),
                ('type', 0, good.replace('TXT', 'CNAME')),
                ('ttl', 0, good.replace('300', 'x')),
                ('bare', 0, good.replace('"', '')),
                ('split', 0, good.replace('fresh', 'fresh" "more')),
                ('non-authoritative', 0, good.replace(' aa', '')),
                ('no answers', 0, good.split('_dnsauth')[0].replace('ANSWER: 1', 'ANSWER: 0')),
                ('answer count', 0, good.replace('ANSWER: 1', 'ANSWER: 2')),
                ('two records', 0, good + good.splitlines()[-1] + '\n'),
                ('host', 0, answer), ('exit', 9, good), ('second token', 0, good.replace('fresh', 'old')),
            ]:
                with (
                    self.subTest(reason=reason),
                    patch.object(tf.subprocess, 'run', side_effect=[
                        Mock(returncode=0, stdout=good), Mock(returncode=code, stdout=wrong)
                    ]),
                    self.assertRaisesRegex(SafeFailure, r'^Fresh authoritative _dnsauth TXT mismatch\.$'),
                ):
                    tf.verify_changed_tokens(owner, plan)

    def test_lookup_timeout(self):
        *_, owner = self.prepare('monitored')
        owner.review['dns_authorities'] = ['one.invalid', 'two.invalid']
        change = {'after': {'output': {'properties': {'validationToken': 'private'}}}}
        plan = dict(resource_drift=[dict(name='certificate', index='api', change=change)])
        homes = []

        def timeout(cmd, **kwargs):
            homes.append(Path(kwargs['env']['HOME']))
            raise tf.subprocess.TimeoutExpired(cmd, 10, output='private')

        failure = None
        with (
            patch.object(owner, 'confirm') as confirm,
            patch.object(tf.subprocess, 'run', side_effect=timeout) as run,
            patch('builtins.print'),
        ):
            try:
                tf.verify_changed_tokens(owner, plan)
            except Exception as error:
                failure = type(error), str(error)
        self.assertEqual(failure, (SafeFailure, 'Authoritative _dnsauth TXT lookup timed out.'))
        self.assertEqual(run.call_count, 1)
        self.assertEqual(run.call_args.kwargs.get('timeout'), 10)
        confirm.assert_called_once_with('read fresh authoritative TXT for _dnsauth.api.tonyai.io',
                                        ['one.invalid', tf.digest('private')])
        self.assertTrue(all(not home.exists() for home in homes))

    def test_last_authority_stops_apply(self):
        lane, backend, inputs, _, permit, owner = self.prepare('restricted')
        owner.review['dns_authorities'] = ['one.invalid', 'two.invalid']
        change = {'after': {'output': {'properties': {'validationToken': 'fresh'}}}}
        plan = dict(resource_drift=[dict(name='certificate', index=k, change=change) for k in ('web', 'api')])
        actions = []

        def command(cmd, **kwargs):
            if cmd[0] == 'dig':
                actions.append(cmd[2])
                return Mock(returncode=0, stdout=(
                    ';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\n'
                    ';; flags: qr aa; QUERY: 1, ANSWER: 1, AUTHORITY: 0, ADDITIONAL: 1\n'
                    + cmd[2] + ' 300 IN TXT ' + ('"stale"' if len(actions) == 7 else '"fresh"')
                ))
            actions.append(cmd[2])
            if cmd[2] == 'plan':
                Path(cmd[-1][5:]).write_bytes(b'plan')
            return Mock(returncode=0, stdout=json.dumps(plan))

        with (
            patch.object(tf.subprocess, 'run', side_effect=command),
            patch.object(tf, 'inspect_plan'), patch.object(tf, 'validate', return_value=permit),
            patch.object(owner, 'confirm'),
            patch('builtins.print'),
            self.assertRaisesRegex(SafeFailure, r'^Fresh authoritative _dnsauth TXT mismatch\.$'),
        ):
            tf.invoke(lane, backend, inputs, 'apply', permit, owner=owner)
        self.assertEqual(actions, ['init', 'plan', 'show'] +
                         ['_dnsauth.app.tonyai.io.'] * 2 + ['_dnsauth.api.tonyai.io.'] * 2)

    def foundation_apply(self, production, answer='yes', change=False):
        import terraform_run

        commands = []
        plans = []

        def command(argv, **kwargs):
            commands.append(argv[2:])
            if argv[2] == 'plan':
                plans.append(Path(argv[-1].removeprefix('-out=')))
                plans[-1].write_bytes(b'reviewed')
            return Mock(returncode=0, stdout=b'{"complete":true,"resource_changes":[]}')

        def approve(prompt):
            if change:
                plans[0].write_bytes(b'other')
            return answer

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(terraform_run, 'ROOT', Path(folder)),
            patch.object(terraform_run.subprocess, 'run', side_effect=command),
            patch.object(sys.stdin, 'isatty', return_value=True),
            patch('builtins.input', side_effect=approve) as prompt,
        ):
            backend = dict(resource_group='tonyai-prod-tfstate' if production else 'tonyai-qatmp-tfstate',
                           storage_account='synthetic')
            target = PRODUCTION if production else dict(PRODUCTION, environment='staging')
            inputs = Path(folder).resolve() / 'validated.json'
            failure = None
            try:
                terraform_run._run('foundation', backend, target, inputs, 'apply', {}, None)
            except SafeFailure as error:
                failure = str(error)
            return commands, prompt.call_count, failure, str(inputs)

    def test_staging_foundation(self):
        commands, prompts, failure, inputs = self.foundation_apply(False)
        self.assertEqual([cmd[0] for cmd in commands], ['init', 'apply'])
        self.assertIn('-backend-config=key=staging.tfstate', commands[0])
        self.assertIn('-backend-config=container_name=foundation', commands[0])
        self.assertEqual(commands[1], ['apply', '-lock-timeout=60s', '-var-file=' + inputs])
        self.assertEqual((prompts, failure), (0, None))

    def test_initial_plan_binding(self):
        for answer, change in [('yes', True), ('no', False), ('yes', False)]:
            with self.subTest(answer=answer, change=change):
                commands, prompts, failure, inputs = self.foundation_apply(True, answer, change)
                accepted = answer == 'yes' and not change
                self.assertEqual(failure, None if accepted else 'Initial plan changed or declined.')
                self.assertEqual(prompts, 1)
                self.assertEqual([c[0] for c in commands], ['init', 'plan', 'show'] + ['apply'] * accepted)
                self.assertIn('-var-file=' + inputs, commands[1])
                plan = commands[1][-1].removeprefix('-out=')
                self.assertEqual(commands[2], ['show', '-json', plan])
                if accepted:
                    self.assertEqual(commands[3], ['apply', '-input=false', '-lock-timeout=60s', plan])

    def test_piped_bootstrap_confirmation(self):
        import terraform_run

        def command(argv, **kwargs):
            if 'plan' in argv:
                Path(next(x[5:] for x in argv if x.startswith('-out='))).write_bytes(b'synthetic')
            return Mock(returncode=0, stdout=b'{"complete":true,"resource_changes":[]}')

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(terraform_run, 'ROOT', Path(folder)),
            patch.object(terraform_run.subprocess, 'run', side_effect=command) as run,
            patch.object(sys.stdin, 'isatty', return_value=False),
            patch('builtins.input', return_value='yes') as prompt,
        ):
            backend = dict(resource_group='tonyai-prod-tfstate', storage_account='synthetic')
            with self.assertRaisesRegex(SafeFailure, r'^Initial plan changed or declined\.$'):
                terraform_run._run('foundation', backend, PRODUCTION, Path(folder) / 'inputs', 'apply', {}, None)
            prompt.assert_not_called()
            self.assertEqual([call.args[0][2] for call in run.call_args_list], ['init', 'plan', 'show'], 'piped approval applied')

    def test_stray_permit_or_inputs_stop_bootstrap(self):
        import terraform_run

        with tempfile.TemporaryDirectory() as folder, patch.object(terraform_run, 'ROOT', Path(folder)):
            # A second named refusal keeps a removed guard from reaching a subprocess.
            lane = Path(folder) / 'infra/terraform/application'
            lane.mkdir(parents=True)
            (lane / 'terraform.tfvars').touch()
            permit = Path(folder) / 'infra/production-permit.json'
            permit.symlink_to('missing')
            with self.assertRaisesRegex(SafeFailure, 'Stray release inputs'):
                terraform_run._run('application', None, None, None, 'plan', {}, None)
            permit.unlink()
            for value in (
                'production-permit.json',
                'terraform/application/release-inputs.json',
                'terraform/foundation/release-inputs.json',
            ):
                path = Path(folder) / 'infra' / value
                path.parent.mkdir(exist_ok=True, parents=True)
                path.touch()
                with (
                    patch.object(terraform_run.subprocess, 'run') as command,
                    self.assertRaisesRegex(SafeFailure, 'Stray release inputs'),
                ):
                    terraform_run._run('application', None, None, None, 'plan', {}, None)
                command.assert_not_called()
                path.unlink()

    def test_certificate_readback_requires_both_succeeded_subjects(self):
        *_, owner = self.prepare('certificates')

        def row(kind):
            return dict(
                id=tf._resource_id(PRODUCTION, 'certificate', kind),
                properties=dict(
                    subjectName=tf.HOSTS[kind], domainControlValidation='TXT', provisioningState='Succeeded'
                ),
            )

        web, api = row('web'), row('api')
        with (
            patch.object(tf, 'azure', side_effect=[web, api]) as read,
            patch.object(owner, 'confirm') as confirm,
        ):
            tf.verify_certificates(owner)
            self.assertEqual(confirm.call_count, 2)
            for call, target in zip(read.call_args_list, (web, api)):
                self.assertIn(
                    'https://management.azure.com' + target['id'] + '?api-version=2025-01-01', call.args
                )
        with (
            patch.dict(api, id=web['id']),
            patch.object(tf, 'azure', side_effect=[web, api]),
            patch.object(owner, 'confirm'),
            self.assertRaisesRegex(SafeFailure, 'must be Succeeded'),
        ):
            tf.verify_certificates(owner)
        for props in (
            dict(provisioningState='Pending'),
            dict(provisioningState='Failed'),
            dict(subjectName='api.qa.tonyai.io'),
            dict(domainControlValidation='CNAME'),
        ):
            with (
                patch.dict(api['properties'], props),
                patch.object(tf, 'azure', side_effect=[web, api]),
                patch.object(owner, 'confirm'),
                self.assertRaisesRegex(SafeFailure, 'must be Succeeded'),
            ):
                tf.verify_certificates(owner)
        with (
            patch.object(tf, 'azure', side_effect=[web, web]),
            patch.object(owner, 'confirm'),
            self.assertRaisesRegex(SafeFailure, 'must be Succeeded'),
        ):
            tf.verify_certificates(owner)

    def test_bootstrap_cannot_revoke_or_replace_after_release(self):
        from terraform_run import check_bootstrap_plan

        def check(actions, grant='pull-api', **options):
            item = dict(
                name='grant', type='azapi_resource', index=grant, change=dict(actions=actions, **options)
            )
            check_bootstrap_plan(dict(complete=True, resource_changes=[item]))

        check(['create'])
        check(['no-op'])
        for actions in (['delete'], ['update'], ['create', 'delete'], ['delete', 'create']):
            with self.assertRaises(SafeFailure):
                check(actions)
        with self.assertRaises(SafeFailure):
            check(['no-op'], 'secret-database-url')
        with self.assertRaises(SafeFailure):
            check(['create'], importing={'id': 'other'})

    def test_foreign_state_and_user_decline(self):
        row = dict(type='azapi_resource', change=dict(actions=['no-op'], before=dict(id='/foreign')))
        with self.assertRaises(SafeFailure):
            tf.inspect_plan(dict(complete=True, resource_changes=[row]), 'runtime', PRODUCTION)
        lane, backend, inputs, action, permit, owner = self.prepare('runtime')
        with (
            patch.object(tf.subprocess, 'run') as run,
            patch.object(owner, 'confirm', side_effect=SafeFailure('no')),
        ):
            with self.assertRaises(SafeFailure):
                tf.invoke(lane, backend, inputs, action, permit, owner=owner)
            run.assert_not_called()

    def test_apply_cannot_swap_plan_during_confirmation(self):
        lane, backend, inputs, _, permit, owner = self.prepare('restricted')
        plan_files, actions = [], []

        def execute(cmd, **kwargs):
            actions.append(cmd[2])
            if cmd[2] == 'plan':
                plan_files.append(Path(cmd[-1].split('=', 1)[1]))
                plan_files[0].write_bytes(b'approved')
            return tf.subprocess.CompletedProcess(cmd, 0, stdout=b'{"complete":true,"resource_changes":[]}')

        def approve(operation, binding, paid=False):
            if paid:
                plan_files[0].write_bytes(b'different')

        with (
            patch.object(tf.subprocess, 'run', side_effect=execute),
            patch.object(owner, 'confirm', side_effect=approve),
        ):
            with self.assertRaisesRegex(SafeFailure, 'Saved plan changed'):
                tf.invoke(lane, backend, inputs, 'apply', permit, owner=owner)
        self.assertEqual(actions, ['init', 'plan', 'show'])
        self.assertFalse(plan_files[0].exists())

    def test_initial_runner_refuses_release_deletion_before_prompt(self):
        import terraform_run

        _, backend, inputs, _, _, _ = self.prepare('runtime')
        actions = []

        def execute(cmd, **kwargs):
            actions.append(cmd[2])
            if cmd[2] == 'plan':
                Path(cmd[-1].split('=', 1)[1]).write_bytes(b'synthetic')
            row = dict(
                type='azapi_resource',
                name='grant',
                index='secret-database-url',
                change=dict(actions=['delete']),
            )
            return tf.subprocess.CompletedProcess(
                cmd, 0, stdout=json.dumps(dict(complete=True, resource_changes=[row]))
            )

        with patch.object(tf.subprocess, 'run', side_effect=execute), patch('builtins.input') as prompt:
            with self.assertRaisesRegex(SafeFailure, 'initial foundation creates'):
                terraform_run._run(
                    'foundation', backend, inputs['config'], Path('ignored'), 'apply', {}, None
                )
            prompt.assert_not_called()
        self.assertEqual(actions, ['init', 'plan', 'show'])
