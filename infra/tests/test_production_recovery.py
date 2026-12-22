"""Offline recovery with synthetic state, ARM responses and Terraform plans."""

import io
import json
import sys
import tempfile
import unittest
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_recovery as rec
import production_release as release
from pooler import SafeFailure
from production_authority import digest, save_private
from test_production_terraform import PRODUCTION, fixture, tf


def application(kind, permit):
    target = tf._resource_id(PRODUCTION, 'app', kind)
    group = target.split('/providers/')[0]
    name = target.split('/')[-1]
    identity = group + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' + name
    registry = PRODUCTION['registry_name'] + '.azurecr.io'
    project = 'https://' + permit['project_ref'] + '.supabase.co'
    ingress = dict(external=True, allowInsecure=False,
                   ipSecurityRestrictions=[dict(name='operator-0', action='Allow', ipAddressRange=permit['allowed_ips'][0])])
    config = dict(ingress=ingress, activeRevisionsMode='Single', secrets=[],
                  registries=[dict(server=registry, identity=identity)])
    if kind == 'api':
        env = [dict(name='STORAGE_CLEANUP_HOLD', value='1'),
               dict(name='STORAGE_SWEEP_INTERVAL_SECONDS', value='300'),
               dict(name='REVIEW_ANCESTOR_ROUTING', value='true'), dict(name='SUPABASE_URL', value=project)]
        for secret, version in [('database-url', 'database'), ('supabase-service-role-key', 'backend')]:
            env.append(dict(name=secret.upper().replace('-', '_'), secretRef=secret))
            url = 'https://' + PRODUCTION['vault_name'] + '.vault.azure.net/secrets/' + secret + '/'
            config['secrets'].append(dict(name=secret, keyVaultUrl=url + permit[version + '_secret_version'],
                                          identity=identity))
    else:
        env = [dict(name='SUPABASE_URL_INTERNAL', value=project)]
        ingress.update(fqdn='web.invalid', traffic=[dict(weight=100, latestRevision=True)])
    container = dict(name=kind, env=env, image=registry + '/tonyai/' + kind + '@' + permit[kind + '_digest'])
    props = dict(configuration=config, template=dict(revisionSuffix='r001', containers=[container]),
                 environmentId=group + '/providers/Microsoft.App/managedEnvironments/tonyaiprod-production-env')
    row = dict(id=target, name=name, location='swedencentral', parent_id=group, body=dict(properties=props),
               tags=dict(source=permit['source_sha'], release='r001'), type='Microsoft.App/containerApps@2025-01-01',
               identity=[dict(type='UserAssigned', identity_ids=[identity])])
    live = dict(id=target, name=name, location=row['location'], properties=deepcopy(props),
                identity=dict(type='UserAssigned', userAssignedIdentities={identity: {}}))
    if kind == 'api':
        live['properties'].update(provisioningState='Failed')
        change = dict(actions=['delete', 'create'], before=dict(id=target), after=row,
                      after_unknown=dict(id=True, output=True, identity=[dict(principal_id=True)]))
        del row['id']
    else:
        live['properties'].update(provisioningState='Succeeded', latestReadyRevisionName=name + '--r001',
                                  latestRevisionName=name + '--r001')
        change = dict(actions=['no-op'], before=deepcopy(row), after=row, after_unknown={})
    resource = dict(address=f'azapi_resource.app["{kind}"]', type='azapi_resource', mode='managed',
                    name='app', index=kind, change=change)
    if kind == 'api':
        resource['action_reason'] = 'replace_because_tainted'
    return resource, live


class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for module in (rec, release):
            private = patch.object(module, 'PRIVATE', self.root)
            private.start()
            self.addCleanup(private.stop)
        lane, backend, inputs, permit, journal, review = fixture('restricted')
        inputs['release']['review_ancestor_routing'] = True
        self.inputs = inputs
        self.permit = dict(permit, lane=lane, allowed_ips=[permit.pop('operator_cidr')], inputs_sha256=digest(inputs))
        self.api, self.failed = application('api', self.permit)
        self.web, self.healthy = application('web', self.permit)
        self.rows = [self.api, self.web]
        self.plan = dict(resource_changes=self.rows, complete=True, applyable=True, errored=False)
        self.file = self.root / 'saved'
        self.file.write_bytes(b'plan')
        self.call = Mock()
        self.candidate = dict(helper_sha=release.SEALED_HELPER)
        self.original = dict(review, helper_sha=release.SEALED_HELPER, stage='restricted', access_closed=True,
                             operator_cidr=self.permit['allowed_ips'][0], candidate_sha256=digest(self.candidate))
        self.owner = SimpleNamespace(policy=PRODUCTION, backend=backend, ref=journal['project_ref'], confirm=Mock())
        self.instances = [dict(index_key=r['index'], attributes=r['change']['before']) for r in self.rows]
        self.instances[0]['status'] = 'tainted'
        self.state = dict(serial=3, resources=[dict(type='azapi_resource', name='app', mode='managed',
                                                  instances=self.instances)])
        self.proof = dict(observed_at=datetime.now(timezone.utc).isoformat(), state_sha256=rec.sha(self.raw()),
                          api_sha256=digest(self.failed), web_sha256=digest(self.healthy), changes_sha256=digest(self.rows),
                          exclusive_writer=True, state_retained=True, no_dependencies=True, no_traffic_or_replicas=True,
                          environment_ready=True, quota_verified=True, pull_verified=True, web_login_verified=True)
        self.revisions = dict(value=[])
        self.ready = dict(value=[dict(name=self.healthy['name'] + '--r001', properties=dict(healthState='Healthy', active=True))])
        mock = patch.object(rec, 'azure', side_effect=self.read)
        mock.start()
        self.addCleanup(mock.stop)

    def raw(self):
        return json.dumps(self.state).encode()

    def read(self, *args):
        if '/containerApps?' in args[-1]:
            return self.inventory
        if '/providers/Microsoft.Storage/' in args[-1]:
            return self.firewall
        if args[0] == 'storage':
            if args[2] == 'show':
                return dict(properties=dict(lease=dict(status='unlocked', state='available'), etag='tag'))
            Path(args[args.index('--file') + 1]).write_bytes(self.raw())
        elif '/revisions?' in args[-1]:
            return self.revisions if '-api/' in args[-1] else self.ready
        else:
            return self.failed if '-api?' in args[-1] else self.healthy

    def session(self):
        partial = dict(review=digest(self.original), candidate=digest(self.candidate), serial=3,
                       operation='restricted apply', failed_kind='api', error='ContainerAppOperationError',
                       state_sha256=self.proof['state_sha256'])
        runtime = dict(stage='runtime', candidate=digest(self.candidate), inputs='fixture')
        subject = dict(helper='f' * 40, permit=self.permit, api=self.failed['id'],
                       partial=digest(partial), runtime=digest(runtime))
        if hasattr(self, 'transition'):
            subject['operator_transition'] = self.transition
            if 'additional_operator_cidr' in self.transition:
                subject['permit'] = dict(self.permit, allowed_ips=self.owner.backend['allowed_ipv4'])
            save_private(self.root / 'backend.json', self.owner.backend)
        if hasattr(self, 'inventory'):
            partial['state_sha256'] = 'original'
            subject['partial'] = digest(partial)
            self.creation_records(subject)
            if self.state['serial'] == 5:
                self.recovered_records(subject)
        evidence = dict(candidate=digest(self.candidate), project_ref=self.owner.ref, gate='api_recovery',
                        subject=digest(subject), evidence=self.proof)
        self.owner.review = dict(self.original, helper_sha=subject['helper'], api_recovery=digest(evidence))
        self.owner.review.update(getattr(self, 'transition', {}))
        if 'creation' in subject:
            self.owner.review['absent_api_sha256'] = subject['creation']['readback']
        if 'recovered' in subject:
            self.owner.review['absent_api_sha256'] = digest(rec.load_private(self.root / 'recovery-absence.json'))
            self.owner.review['recovered_pair_sha256'] = subject['recovered']['readback']
        self.owner.binding = digest(self.owner.review)
        for name, data in [('recovery-original', self.original), ('recovery-partial', partial),
                           ('inputs-restricted', self.inputs), ('release-review', self.owner.review),
                           ('proof-api_recovery', evidence), ('applied-runtime', runtime)]:
            save_private(self.root / (name + '.json'), data)
        return rec.Recovery(self.owner, self.candidate, self.permit, self.inputs)

    def finish(self, session, action='apply'):
        session.finish(self.plan, self.file, rec.sha(b'plan'), action, self.call)

    def inspect(self):
        return rec.inspect_recovery(self.plan, PRODUCTION, self.permit)

    def rotate(self):
        previous = self.original['operator_cidr']
        current = '1.1.1.1/32'
        self.owner.backend = dict(self.owner.backend, allowed_ipv4=[current])
        self.transition = dict(previous_operator_cidr=previous, operator_cidr=current,
                               backend_sha256=digest(self.owner.backend))
        self.permit['allowed_ips'] = [current]
        self.api['change']['before'] = dict(deepcopy(self.api['change']['after']), id=self.failed['id'])
        self.instances[0]['attributes'] = self.api['change']['before']
        for row in self.rows:
            rec.operator_rule(row['change']['after'])['ipAddressRange'] = current
        web = self.web['change']
        web['actions'] = ['update']
        web['before']['output'] = {'properties': {'latestReadyRevisionName': 'web--r001'}}
        web['after_unknown'] = {'output': True}
        self.proof.pop('web_login_verified')
        self.proof.update(web_denied_before_rotation=True, operator_verified=True,
                          state_sha256=rec.sha(self.raw()), changes_sha256=digest(self.rows))
        backend = self.owner.backend
        self.firewall = dict(
            id=(f"/subscriptions/{backend['subscription_id']}/resourceGroups/{backend['resource_group']}"
                f"/providers/Microsoft.Storage/storageAccounts/{backend['storage_account']}"),
            properties=dict(provisioningState='Succeeded', publicNetworkAccess='Enabled',
                            networkAcls=dict(defaultAction='Deny', bypass='None',
                                             ipRules=[dict(action='Allow', value='1.1.1.1')])),
        )

    def normalized_plan(self):
        self.rotate()
        drift = []
        for row in self.rows:
            kind = row['index']
            row['provider_name'] = 'registry.terraform.io/azure/azapi'
            recorded = deepcopy(row['change']['before'])
            props = recorded['body']['properties']
            props['configuration']['ingress']['transport'] = 'auto'
            probes = [
                dict(type=name, failureThreshold=60 if name == 'Startup' else 3,
                     periodSeconds=5 if name == 'Startup' else 10, timeoutSeconds=5,
                     httpGet=dict(path='/login' if kind == 'web' else '/api/v1/health',
                                  port=3000 if kind == 'web' else 3001, scheme='HTTP'))
                for name in ('Startup', 'Liveness', 'Readiness')
            ]
            props['template']['containers'][0]['probes'] = probes
            refreshed = deepcopy(recorded)
            body = refreshed['body']['properties']
            body['configuration']['ingress']['transport'] = 'Auto'
            if kind == 'web':
                body['template']['containers'][0]['probes'] = deepcopy(probes[1:] + probes[:1])
            row['change']['before'] = deepcopy(refreshed)
            desired = row['change']['after']['body']['properties']
            desired['configuration']['ingress']['transport'] = 'Auto' if kind == 'web' else 'auto'
            desired['template'] = deepcopy(body['template'])
            drift.append(dict(
                {k: row[k] for k in ('provider_name', 'address', 'index', 'mode', 'type', 'name')},
                change=dict(actions=['update'], before=recorded, after=refreshed, after_unknown={}),
            ))
        self.plan['resource_drift'] = drift
        self.proof['changes_sha256'] = digest(dict(resource_changes=self.rows, resource_drift=drift))
        return drift

    def inspect_rotation(self):
        return rec.inspect_recovery(self.plan, PRODUCTION, self.permit,
                                    previous=self.transition['previous_operator_cidr'])

    def test_normalization_requires_rotation_and_binds_full_refresh(self):
        drift = self.normalized_plan()
        snapshot = deepcopy(self.plan)
        self.assertEqual(self.inspect_rotation(), self.proof['changes_sha256'])
        self.assertEqual(self.plan, snapshot)
        with self.assertRaisesRegex(SafeFailure, 'without drift'):
            self.inspect()
        with self.assertRaisesRegex(SafeFailure, 'provider drift'):
            tf.inspect_plan(self.plan, 'restricted', PRODUCTION)
        session = self.session()
        with patch.dict(self.plan, resource_drift=[]), self.assertRaisesRegex(SafeFailure, 'Unreviewed recovery plan'):
            self.finish(session)
        self.call.assert_not_called()
        self.assertEqual(drift, self.plan['resource_drift'])
        self.finish(session)
        self.call.assert_called_once()

    def test_normalization_cannot_reuse_rows_only_approval(self):
        self.normalized_plan()
        self.proof['changes_sha256'] = digest(self.rows)
        with self.assertRaisesRegex(SafeFailure, 'Unreviewed recovery plan'):
            self.finish(self.session())
        self.call.assert_not_called()
        self.assertFalse((self.root / 'recovery-attempt.json').exists())

    def test_normalization_refuses_extra_partial_or_unbound_refresh(self):
        drift = self.normalized_plan()
        api, web = drift
        for obj, key, value, reason in [
            (self.plan, 'resource_drift', [api], 'one refresh'),
            (self.plan, 'resource_drift', [api, web, api], 'one refresh'),
            (self.plan, 'resource_drift', [web, web], 'one refresh'),
            (api, 'address', web['address'], 'refresh identity'),
            (api, 'mode', 'data', 'refresh identity'),
            (web, 'type', 'other_type', 'refresh identity'),
            (web, 'name', 'other_name', 'refresh identity'),
            (self.api['change']['before']['body']['properties']['configuration']['ingress'],
             'external', 1, 'plan baseline'),
            (api, 'provider_name', 'foreign', 'refresh identity'),
            (self.web, 'provider_name', 'foreign', 'refresh identity'),
            (web, 'action_reason', 'replace_by_request', 'refresh identity'),
            (web, 'module_address', 'module.other', 'refresh identity'),
            (web, 'previous_address', 'other', 'refresh identity'),
            (api, 'deposed', 'old', 'refresh identity'),
            (api['change'], 'actions', ['delete'], 'refresh identity'),
            (web['change'], 'importing', {}, 'refresh identity'),
            (web['change'], 'after_unknown', {'body': True}, 'refresh identity'),
            (api['change']['after'], 'location', 'elsewhere', 'plan baseline'),
            (web['change']['before'], 'output', {}, 'beyond Azure'),
            (api['change']['before'], 'id', self.healthy['id'], 'beyond Azure'),
            (rec.operator_rule(web['change']['before']), 'ipAddressRange', '9.9.9.9/32', 'beyond Azure'),
        ]:
            with self.subTest(key=key, reason=reason), patch.dict(obj, {key: value}), self.assertRaisesRegex(SafeFailure, reason):
                self.inspect_rotation()

    def test_matching_foreign_providers_are_not_authorized(self):
        api, _ = self.normalized_plan()
        api['provider_name'] = self.api['provider_name'] = 'registry.terraform.io/other/azapi'
        with self.assertRaisesRegex(SafeFailure, 'refresh identity'):
            self.inspect_rotation()

    def test_normalization_preserves_probe_settings_and_other_fields(self):
        api, web = self.normalized_plan()
        props = web['change']['before']['body']['properties']
        probes = props['template']['containers'][0]['probes']
        api_container = api['change']['before']['body']['properties']['template']['containers'][0]
        for obj, key, value in [
            (props['configuration']['ingress'], 'transport', 'AUTO'),
            (props['configuration']['ingress'], 'external', 1),
            (api['change']['before']['body']['properties']['configuration']['ingress'], 'transport', 'Auto'),
            (api_container, 'probes', api_container['probes'][::-1]),
            (api_container, 'image', 'other'),
            (probes[0], 'type', 'Liveness'),
            (probes[1], 'failureThreshold', 5),
            (probes[2], 'periodSeconds', 11),
            (probes[0], 'timeoutSeconds', 3),
            (probes[1]['httpGet'], 'path', '/other'),
            (probes[2]['httpGet'], 'port', 3001),
            (probes[0]['httpGet'], 'scheme', 'HTTPS'),
            (probes[1]['httpGet'], 'httpHeaders', []),
        ]:
            with self.subTest(key=key), patch.dict(obj, {key: value}), self.assertRaisesRegex(SafeFailure, 'beyond Azure'):
                self.inspect_rotation()

    def test_refresh_requires_observed_direction_and_exact_probe_order(self):
        api, web = self.normalized_plan()
        for obj in [api, web]:
            kind = obj['index']
            change = next(r for r in self.rows if r['index'] == kind)['change']
            records = [obj['change']['after'], change['before']]
            if kind == 'web':
                records.append(change['after'])
            for row in records:
                row['body']['properties']['configuration']['ingress']['transport'] = 'auto'
            with self.assertRaisesRegex(SafeFailure, 'refreshed transport'):
                self.inspect_rotation()
            for row in records:
                row['body']['properties']['configuration']['ingress']['transport'] = 'Auto'
        for row in (web['change']['after'], self.web['change']['before'], self.web['change']['after']):
            probes = row['body']['properties']['template']['containers'][0]['probes']
            probes[0], probes[1] = probes[1], probes[0]
        with self.assertRaisesRegex(SafeFailure, 'probe order'):
            self.inspect_rotation()

    def pair(self):
        self.normalized_plan()
        first = self.original['operator_cidr']
        second = self.transition['operator_cidr']
        self.owner.backend['allowed_ipv4'] = [first, second]
        self.transition = dict(additional_operator_cidr=second, backend_sha256=digest(self.owner.backend))
        self.permit['allowed_ips'] = [first]
        self.firewall['properties']['networkAcls']['ipRules'].append(dict(action='Allow', value='8.8.8.8'))
        for row in self.rows:
            rules = row['change']['after']['body']['properties']['configuration']['ingress']['ipSecurityRestrictions']
            rules[0]['ipAddressRange'] = first
            rules.append(dict(name='operator-1', action='Allow', ipAddressRange=second))
        self.proof.pop('web_denied_before_rotation')
        self.proof.update(both_operators_verified=True, web_login_verified=True,
                          changes_sha256=digest(dict(resource_changes=self.rows, resource_drift=self.plan['resource_drift'])))

    def absent(self):
        self.pair()
        del self.plan['resource_drift'], self.api['action_reason'], self.proof['api_sha256']
        self.api['change'].update(before=None, actions=['create'])
        web = self.web['change']['after']
        self.web['change'].update(before=deepcopy(web), actions=['no-op'], after_unknown={})
        self.healthy['properties']['configuration'] = deepcopy(web['body']['properties']['configuration'])
        self.instances[:] = [dict(index_key='web', attributes=deepcopy(web))]
        self.state.update(serial=4, lineage='original')
        self.proof.update(state_sha256=rec.sha(self.raw()), web_sha256=digest(self.healthy),
                          changes_sha256=digest(self.rows))
        self.inventory = dict(value=[dict(id=self.healthy['id'])])
        for name in ('azure_token', 'build_opener'):
            mock = patch.object(rec, name, return_value='fixture' if name == 'azure_token' else Mock())
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)
        self.direct = self.build_opener.return_value.open
        self.direct.side_effect = self.missing

    @staticmethod
    def missing(request, timeout):
        body = io.BytesIO(b'{"error":{"code":"ResourceNotFound"}}')
        raise rec.HTTPError(request.full_url, 404, 'missing', {}, body)

    def creation_records(self, subject):
        attempt = dict(target=self.failed['id'], operator_transition=self.transition, review='prior',
                       plan='saved', changes='pair', started='prior')
        result = dict(attempt=digest(attempt), api_delete='complete', api_create='FailedIdentityOperation',
                      http=409, exit_code=1)
        observed = dict(attempt=digest(attempt), candidate=digest(self.candidate), review=digest(self.original),
                        serial=4, lineage='original', version='version', tracked={'web': 'normal'},
                        state_sha256=self.proof['state_sha256'], api=dict(absent=True, read_error=False),
                        web={'both_rules': True, 'configuration': True, '/login': 200,
                             'app_sha256': self.proof['web_sha256']})
        for name, data in [('attempt', attempt), ('conflict', result), ('absence', observed)]:
            save_private(self.root / ('recovery-' + name + '.json'), data)
        subject['creation'] = dict(attempt=digest(attempt), conflict=digest(result), readback=digest(observed))

    def recovered(self):
        self.absent()
        self.plan['applyable'] = False
        api = self.api['change']['after']
        api['id'] = self.failed['id']
        api['body']['properties']['configuration']['ingress']['transport'] = 'Auto'
        probes = api['body']['properties']['template']['containers'][0]['probes']
        probes[2]['httpGet']['path'] = '/api/v1/health/ready'
        probes.append(probes.pop(0))
        self.api['change'].update(actions=['no-op'], before=deepcopy(api), after_unknown={})
        self.instances.append(dict(index_key='api', attributes=deepcopy(api)))
        self.state['serial'] = 5
        props = self.failed['properties']
        props['configuration'] = deepcopy(api['body']['properties']['configuration'])
        props['configuration']['ingress'].update(fqdn='api.invalid', traffic=[dict(weight=100, latestRevision=True)])
        ready = self.failed['name'] + '--r001'
        props.update(provisioningState='Succeeded', latestReadyRevisionName=ready, latestRevisionName=ready)
        self.revisions = deepcopy(self.ready)
        self.revisions['value'][0]['name'] = ready
        self.proof = dict(observed_at=datetime.now(timezone.utc).isoformat(), state_sha256=rec.sha(self.raw()),
                          api_sha256=digest(self.failed), web_sha256=digest(self.healthy),
                          exclusive_writer=True, state_retained=True)

    def recovered_records(self, subject):
        common = dict(target=self.failed['id'], operator_transition=self.transition, review='creation',
                      changes='create-only', plan='plan', creation=subject.pop('creation'))
        attempt = dict(common, started='2026-01-01T00:00:00Z')
        returned = dict(common, ended='2026-01-01T00:01:00Z')
        app = dict(configuration=True, routing=True, both_rules=True)
        observed = dict(attempt=digest(attempt), review=digest(self.original), candidate=digest(self.candidate),
                        observed_at='2026-01-01T00:02:00Z', version='v5', serial=5, lineage='original',
                        tracked=dict(api='normal', web='normal'), state_sha256=self.proof['state_sha256'],
                        api={**app, 'app_sha256': digest(self.failed), '/api/v1/health': 200, '/api/v1/health/ready': 200},
                        web={**app, 'app_sha256': digest(self.healthy), '/login': 200})
        for name, data in [('creation-attempt', attempt), ('creation-returned', returned), ('recovery-pair', observed)]:
            save_private(self.root / (name + '.json'), data)
        subject['recovered'] = dict(attempt=digest(attempt), returned=digest(returned), readback=digest(observed))

    def test_recovered_dispatch(self):
        self.assert_cli_dispatch('recover-verify-', self.recovered, actions=('plan',))
        self.assertNotIn('recover-verify-apply', release.ACTIONS)
        for cmd in ('recover-create-apply', 'recover-create-plan', 'recover-pair-apply', 'recover-verify-apply', 'apply'):
            with self.assertRaisesRegex(SafeFailure, 'Invalid or consumed'):
                release.check_recovery_runner(self.owner, cmd)

    def test_recovered_plan_only(self):
        self.recovered()
        session = self.session()
        path = self.root / 'main.tf'
        path.write_bytes((Path(__file__).resolve().parents[1] / 'terraform/application/main.tf').read_bytes())
        session.prepare(self.root)
        self.assertIn('prevent_destroy = true', path.read_text())
        self.assertIn('transport = "Auto"', path.read_text())
        self.assertIn('for kind in ["Liveness", "Readiness", "Startup"]', path.read_text())
        self.direct.assert_not_called()
        self.finish(session, 'plan')
        with self.assertRaisesRegex(SafeFailure, 'plan only'):
            self.finish(session)
        self.file.write_bytes(b'other')
        with self.assertRaisesRegex(SafeFailure, 'plan only'):
            self.finish(session, 'plan')
        self.call.assert_not_called()
        self.assertFalse((self.root / 'applied-restricted.json').exists())

    def test_recovered_requires_two_noops(self):
        self.recovered()
        session = self.session()
        for obj, fields in [
            (self.plan, dict(applyable=True)), (self.plan, dict(complete=False)),
            (self.plan, dict(output_changes={'api': {}})), (self.plan, dict(resource_changes=[self.web])),
            (self.web, dict(previous_address='other')), (self.api, dict(provider_name='other')),
            (self.api['change'], dict(importing={})), (self.web['change'], dict(after_unknown=dict(output=True))),
            (self.api['change']['after'], dict(extra=True)), (self.api['change'], dict(actions=['create'])),
            (self.web['change'], dict(actions=['update'])), (self.api['change'], dict(actions=['delete'])),
        ]:
            with self.subTest(keys=list(fields)), patch.dict(obj, fields), self.assertRaisesRegex(SafeFailure, 'no-ops|non-applyable'):
                self.finish(session, 'plan')
        for row in self.rows:
            change = row['change']
            after = deepcopy(change['after'])
            after['body']['properties']['configuration']['ingress']['ipSecurityRestrictions'].pop()
            with patch.dict(change, before=after, after=after), self.assertRaisesRegex(SafeFailure, 'no-ops'):
                self.finish(session, 'plan')
        self.call.assert_not_called()

    def recovered_refresh(self):
        self.recovered()
        drift = deepcopy(self.api)
        drift['change']['actions'] = ['update']
        old = drift['change']['before']['body']['properties']
        old['configuration']['ingress']['transport'] = 'auto'
        probes = old['template']['containers'][0]['probes']
        probes.insert(0, probes.pop())
        self.plan['resource_drift'] = [drift]
        return drift, probes

    def bind_plan(self):
        drift, probes = self.recovered_refresh()
        permit = dict(self.session().permit, stage='bind')
        self.plan['applyable'] = True
        for row in self.rows:
            change = row['change']
            change.update(actions=['update'], after=deepcopy(change['before']), after_unknown=dict(output=True))
            app = change['after']
            props = app['body']['properties']
            props['configuration']['ingress']['customDomains'] = [
                dict(name=tf.HOSTS[row['index']], bindingType='Disabled')
            ]
            props['template']['revisionSuffix'] = app['tags']['release'] = 'r002'
        return permit, drift, probes

    def test_recovered_bind_exact_refresh(self):
        permit, drift, probes = self.bind_plan()

        def inspect():
            tf.inspect_plan(self.plan, 'bind', PRODUCTION, recovered_bind=permit)

        inspect()
        with self.assertRaisesRegex(SafeFailure, 'provider drift'):
            tf.inspect_plan(self.plan, 'bind', PRODUCTION)
        with self.assertRaisesRegex(SafeFailure, 'bind stage'):
            tf.inspect_plan(self.plan, 'tls', PRODUCTION, recovered_bind=permit)
        for obj, fields, reason in [
            (self.plan, dict(applyable=False), 'two-app'),
            (self.plan, dict(errored=True), 'two-app'),
            (self.plan, dict(action_invocations=[{}]), 'two-app'),
            (self.plan, dict(output_changes={'api': {}}), 'two-app'),
            (self.plan, dict(resource_drift=[]), 'one refresh'),
            (self.plan, dict(resource_drift=[drift, self.web]), 'one refresh'),
            (drift, dict(index='web'), 'one refresh'),
            (drift, dict(provider_name='other'), 'refresh identity'),
            (probes[0], dict(timeoutSeconds=9), 'beyond Azure'),
            (self.plan, dict(complete=False), 'Incomplete'),
            (self.plan, dict(resource_changes=[self.api]), 'two-app'),
            (permit, dict(allowed_ips=permit['allowed_ips'][:1]), 'two-app'),
        ]:
            with self.subTest(fields=list(fields)), patch.dict(obj, fields), self.assertRaisesRegex(SafeFailure, reason):
                inspect()
        for row in self.rows:
            change = row['change']
            props = change['after']['body']['properties']
            ing = props['configuration']['ingress']
            for obj, fields, reason in [
                (row, dict(address='other'), 'refresh identity' if row is self.api else 'bind action'),
                (change, dict(actions=['delete', 'create']), 'bind action'),
                (change, dict(after_unknown=dict(body=True)), 'bind action'),
                (change, dict(importing={}), 'bind action'),
                (ing, dict(ipSecurityRestrictions=[]), 'beyond disabled'),
                (ing['customDomains'][0], dict(bindingType='SniEnabled'), 'beyond disabled'),
                (ing['customDomains'][0], dict(name='other'), 'beyond disabled'),
                (props['template'], dict(revisionSuffix='r003'), 'beyond disabled'),
                (props['template']['containers'][0], dict(image='other'), 'beyond disabled'),
            ]:
                with self.subTest(app=row['index'], fields=list(fields)), patch.dict(obj, fields), self.assertRaisesRegex(SafeFailure, reason):
                    inspect()

            with patch.dict(change['after'], output={'properties': {'latestReadyRevisionName': 'other'}}):
                with self.assertRaisesRegex(SafeFailure, 'unknown bind output'):
                    inspect()
                with patch.dict(change, after_unknown={}), self.assertRaisesRegex(SafeFailure, 'beyond disabled'):
                    inspect()
        for side in ('before', 'after'):
            self.web['change'][side]['body']['properties']['template']['containers'][0]['image'] = 'other'
        with self.assertRaisesRegex(SafeFailure, 'restricted production'):
            inspect()

    def test_recovered_bind_invocation(self):
        permit, _, _ = self.bind_plan()
        self.owner.review = dict(bind_recovery_sha256='reviewed')
        self.inputs['release']['release_id'] = 'r002'
        module = self.root / 'main.tf'
        module.write_bytes((Path(__file__).resolve().parents[1] / 'terraform/application/main.tf').read_bytes())

        def run(args, **kwargs):
            if args[2] == 'plan':
                self.assertIn('prevent_destroy = true', module.read_text())
                self.assertIn('transport = "Auto"', module.read_text())
                self.assertIn('for kind in ["Liveness", "Readiness", "Startup"]', module.read_text())
                (self.root / 'release.tfplan').write_bytes(b'plan')
            return SimpleNamespace(returncode=0, stdout=json.dumps(self.plan).encode())

        with (
            patch.object(tf, 'validate', return_value=permit),
            patch.object(tf, 'isolated_root', return_value=self.root),
            patch.object(tf.subprocess, 'run', side_effect=run) as execute,
        ):
            tf.invoke('application', self.owner.backend, self.inputs, 'plan', {}, owner=self.owner)
            self.assertEqual([call.args[0][2] for call in execute.call_args_list], ['init', 'plan', 'show'])

    def test_recovered_bind_runner(self):
        closure = dict(verification_helper=release.BIND_BASE, serial=5, candidate=digest(self.candidate),
                       access_closed=True, preserve_both_rules=True, inputs=digest(self.inputs))
        receipt = dict(candidate=digest(self.candidate), inputs=digest(self.inputs),
                       stage='restricted', recovery_sha256=digest(closure))
        acceptance = dict(source_sha=self.permit['source_sha'])
        for key, data in [('restricted-recovery-closure', closure), ('applied-restricted', receipt),
                          ('acceptance', acceptance)]:
            save_private(self.root / (key + '.json'), data)
        self.owner.review = dict(self.original, stage='bind', bind_recovery_sha256=digest(closure),
                                 acceptance_sha256=digest(acceptance))
        paths = b'\0'.join([
            b'infra/scripts/production_release.py', b'infra/scripts/production_terraform.py',
            b'infra/scripts/production_recovery.py', b'infra/tests/test_production_recovery.py',
            b'infra/runbooks/14-production-release.md',
        ])
        for action in ('plan', 'apply'):
            self.owner.verify = Mock()
            with (
                patch.object(sys, 'argv', ['release', action, '--stage', 'bind', '--source', '.']),
                patch.object(release.Owner, 'load', return_value=self.owner),
                patch.object(release, 'clean'), patch.object(release, 'clean_infra'),
                patch.object(release, 'git', return_value=paths),
                patch.object(release, 'original_runtime_candidate', return_value=self.candidate),
                patch.object(release, 'terraform') as terraform,
            ):
                release.main()
                self.owner.verify.assert_called_once()
                terraform.assert_called_once_with(self.owner, self.candidate, 'bind', action)
        stale = dict(closure, serial=6)
        pin = digest(stale)
        records = {'restricted-recovery-closure': stale, 'applied-restricted': dict(receipt, recovery_sha256=pin)}
        with (
            patch.object(release, 'local', side_effect=records.__getitem__),
            patch.dict(self.owner.review, bind_recovery_sha256=pin),
            self.assertRaisesRegex(SafeFailure, 'Invalid recovered'),
        ):
            release.check_bind_runner(self.owner, 'plan', 'bind')
        for op, stage, fields in [('plan', 'tls', {}), ('recover-plan', 'bind', {}),
                                  ('plan', 'bind', dict(bind_recovery_sha256='stale')),
                                  ('plan', 'bind', dict(api_recovery=True))]:
            with patch.dict(self.owner.review, fields), self.assertRaisesRegex(SafeFailure, 'Invalid recovered'):
                release.check_bind_runner(self.owner, op, stage)
        with patch.object(release, 'clean_infra'), patch.object(release, 'git', return_value=paths + b'\0other'):
            with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
                release.check_bind_runner(self.owner, 'plan', 'bind')

    def test_recovered_only_new_api_normalization(self):
        drift, probes = self.recovered_refresh()
        session = self.session()
        old = drift['change']['before']['body']['properties']['configuration']['ingress']
        self.assertEqual([p['type'] for p in probes], ['Startup', 'Liveness', 'Readiness'])
        self.assertEqual(rec.inspect_recovered(self.plan, PRODUCTION, session.permit),
                         digest(dict(resource_changes=self.rows, resource_drift=[drift])))
        self.finish(session, 'plan')
        with patch.dict(old, external=False), self.assertRaisesRegex(SafeFailure, 'beyond Azure'):
            self.finish(session, 'plan')
        with patch.dict(drift, index='web'), self.assertRaisesRegex(SafeFailure, 'one refresh'):
            self.finish(session, 'plan')
        with patch.dict(drift['change']['after'], extra=True), self.assertRaisesRegex(SafeFailure, 'refresh identity'):
            self.finish(session, 'plan')

    def test_recovered_refuses_partial_or_reversed_normalization(self):
        drift, probes = self.recovered_refresh()
        session = self.session()
        old = drift['change']['before']['body']['properties']
        container = old['template']['containers'][0]
        ingress = old['configuration']['ingress']
        with patch.dict(container, probes=probes[1:] + probes[:1]), self.assertRaisesRegex(SafeFailure, 'beyond Azure'):
            self.finish(session, 'plan')
        with patch.dict(ingress, transport='Auto'), self.assertRaisesRegex(SafeFailure, 'beyond Azure'):
            self.finish(session, 'plan')
        for row in (drift['change']['after'], self.api['change']['before'], self.api['change']['after']):
            row['body']['properties']['configuration']['ingress']['transport'] = 'auto'
        with self.assertRaisesRegex(SafeFailure, 'refreshed transport'):
            self.finish(session, 'plan')
        self.call.assert_not_called()

    def test_recovered_preserves_complete_api_probes(self):
        drift, probes = self.recovered_refresh()
        session = self.session()
        for obj, fields in [
            (probes[0], dict(failureThreshold=3)), (probes[1], dict(periodSeconds=5)),
            (probes[2], dict(timeoutSeconds=1)), (probes[2]['httpGet'], dict(path='/api/v1/health')),
            (probes[1]['httpGet'], dict(port=3000)), (probes[0]['httpGet'], dict(scheme='HTTPS')),
            (probes[2]['httpGet'], dict(httpHeaders=[])),
        ]:
            with self.subTest(fields=fields), patch.dict(obj, fields), self.assertRaisesRegex(SafeFailure, 'beyond Azure'):
                self.finish(session, 'plan')
        probes[1], probes[2] = probes[2], probes[1]
        with self.assertRaisesRegex(SafeFailure, 'beyond Azure'):
            self.finish(session, 'plan')
        for row in (drift['change']['after'], self.api['change']['before'], self.api['change']['after']):
            refreshed = row['body']['properties']['template']['containers'][0]['probes']
            refreshed[0], refreshed[1] = refreshed[1], refreshed[0]
        with self.assertRaisesRegex(SafeFailure, 'probe order'):
            self.finish(session, 'plan')
        self.call.assert_not_called()

    def test_recovered_state_and_readback(self):
        self.recovered()
        session = self.session()
        for obj, change, reason in [
            (self.state, dict(serial=4), 'baseline'), (self.state, dict(lineage='other'), 'baseline'),
            (self.instances[1], dict(status='tainted'), 'taint'), (self.instances[0], dict(deposed='old'), 'taint'),
        ]:
            with (patch.dict(obj, change), patch.dict(session.proof, state_sha256=rec.sha(self.raw())),
                  self.assertRaisesRegex(SafeFailure, reason)):
                session.state()
        for revisions in (self.revisions, self.ready):
            with patch.dict(revisions, value=[]), self.assertRaisesRegex(SafeFailure, 'baseline'):
                session.preflight()
        for app in (self.failed, self.healthy):
            with patch.dict(app, extra=True), self.assertRaisesRegex(SafeFailure, 'Live application'):
                session.preflight()

    def test_recovered_requires_pinned_image_even_on_noop(self):
        self.recovered()
        session = self.session()
        for side in ('before', 'after'):
            self.api['change'][side]['body']['properties']['template']['containers'][0]['image'] = 'wrong'
        with self.assertRaisesRegex(SafeFailure, 'App differs'):
            self.finish(session, 'plan')

    def test_recovered_rejects_repinned_readback(self):
        self.recovered()
        session = self.session()
        path = self.root / 'recovery-pair.json'
        original = rec.load_private(path)
        for key, fields in [('api', {'/api/v1/health/ready': 503}), ('web', {'/login': 403}),
                            ('api', dict(routing=False)), ('web', dict(both_rules=False)),
                            (None, dict(observed_at='2026-01-01T00:00:30Z'))]:
            changed = deepcopy(original)
            (changed[key] if key else changed).update(fields)
            path.write_text(json.dumps(changed))
            with (self.subTest(fields=fields), patch.dict(self.owner.review, recovered_pair_sha256=digest(changed)),
                  self.assertRaisesRegex(SafeFailure, 'Unverified recovery result')):
                rec.recovered_baseline(*session.baseline_args)

    def test_recovered_requires_exclusive_writer(self):
        self.recovered()
        self.proof['exclusive_writer'] = False
        with self.assertRaisesRegex(SafeFailure, 'Wrong recovered'):
            self.session()

    def test_recovered_requires_retention(self):
        self.recovered()
        self.proof['state_retained'] = False
        with self.assertRaisesRegex(SafeFailure, 'Wrong recovered'):
            self.session()

    def test_recovered_requires_proof_after_readback(self):
        self.recovered()
        self.proof['observed_at'] = '2026-01-01T00:01:59Z'
        with self.assertRaisesRegex(SafeFailure, 'Wrong recovered'):
            self.session()

    def test_recovered_history_is_bound(self):
        self.recovered()
        session = self.session()
        for name, fields in [('creation-attempt', dict(changes='other')), ('creation-returned', dict(plan='other')),
                             ('recovery-pair', dict(extra=True)), ('recovery-conflict', dict(http=500)),
                             ('release-review', dict(extra=True)), ('backend', dict(extra=True)),
                             ('proof-api_recovery', dict(extra=True)), ('inputs-restricted', dict(extra=True))]:
            path = self.root / (name + '.json')
            raw = path.read_bytes()
            path.write_text(json.dumps(dict(json.loads(raw), **fields)))
            with self.subTest(name=name), self.assertRaisesRegex(SafeFailure, 'recovery result|API absence|evidence changed'):
                self.finish(session, 'plan')
            path.write_bytes(raw)
        self.call.assert_not_called()

    def test_creation_dispatch(self):
        self.assert_cli_dispatch('recover-create-', self.absent)
        for command in ('recover-pair-plan', 'recover-pair-apply', 'recover-apply'):
            with self.assertRaisesRegex(SafeFailure, 'Invalid or consumed'):
                release.check_recovery_runner(self.owner, command)

    def test_creation_one_shot(self):
        self.absent()
        session = self.session()
        previous = (self.root / 'recovery-attempt.json').read_bytes()
        source = Path(__file__).resolve().parents[1] / 'terraform/application/main.tf'
        path = self.root / 'main.tf'
        path.write_bytes(source.read_bytes())
        session.prepare(self.root)
        self.assertIn('prevent_destroy = true', path.read_text())
        self.assertIn('each.key == "web" ? ["Liveness", "Readiness", "Startup"] : ["Startup", "Liveness", "Readiness"]',
                      path.read_text())
        self.finish(session, 'plan')
        self.call.assert_not_called()
        self.assertFalse((self.root / 'creation-attempt.json').exists())
        self.finish(session)
        self.assertEqual(self.direct.call_count, 2)
        self.assertEqual(self.direct.call_args.args[0].full_url,
                         'https://management.azure.com' + self.failed['id'] + '?api-version=2025-01-01')
        self.call.assert_called_once_with('apply', '-input=false', '-lock-timeout=60s', str(self.file))
        self.assertEqual((self.root / 'recovery-attempt.json').read_bytes(), previous)
        self.assertTrue((self.root / 'creation-returned.json').exists())
        self.assertFalse((self.root / 'applied-restricted.json').exists())
        with self.assertRaisesRegex(SafeFailure, 'Invalid or consumed'):
            release.check_recovery_runner(self.owner, 'recover-create-apply')

    def test_creation_failed_call_consumes_attempt(self):
        self.absent()
        session = self.session()
        self.call.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            self.finish(session)
        self.assertTrue((self.root / 'creation-attempt.json').exists())
        self.assertFalse((self.root / 'creation-returned.json').exists())
        with self.assertRaisesRegex(SafeFailure, 'consumed'):
            self.finish(session)
        self.call.assert_called_once()

    def test_creation_plan_scope(self):
        self.absent()
        session = self.session()
        for obj, fields, reason in [
            (self.plan, dict(resource_drift=[self.web]), 'without drift'),
            (self.api, dict(provider_name='other'), 'provider'),
            (self.web, dict(action_reason='other'), 'action reason'),
            (self.api, dict(previous_address='other'), 'move'),
            (self.api['change'], dict(importing={}), 'import'),
            (self.api['change'], dict(before=self.failed), 'resource'),
            (self.api['change'], dict(actions=['delete', 'create']), 'missing API'),
            (self.api['change']['after_unknown'], dict(id=False), 'missing API'),
            (self.api['change']['after'], dict(id=self.failed['id']), 'missing API'),
            (self.api['change']['after_unknown'], dict(body=True), 'Unknown recovery'),
            (self.web['change'], dict(actions=['update']), 'no-op'),
            (self.web['change']['after'], dict(extra=True), 'no-op'),
            (self.web['change'], dict(after_unknown=dict(output=True)), 'no-op'),
        ]:
            with self.subTest(reason=reason), patch.dict(obj, fields), self.assertRaisesRegex(SafeFailure, reason):
                self.finish(session, 'plan')
        self.call.assert_not_called()

    def test_creation_container_app_not_found(self):
        self.absent()
        session = self.session()
        for status, code in [
            (403, 'ContainerAppNotFound'), (500, 'ContainerAppNotFound'),
            (404, 'ResourceGroupNotFound'), (404, 'ContainerAppNotFoundExtra'),
            (404, 'containerappnotfound'),
        ]:
            body = io.BytesIO(json.dumps({'error': {'code': code}}).encode())
            self.direct.side_effect = rec.HTTPError('url', status, 'error', {}, body)
            with self.subTest(status=status, code=code), self.assertRaisesRegex(SafeFailure, 'absence not confirmed'):
                session.preflight()
        body = io.BytesIO(b'{"error":{"code":"ContainerAppNotFound"}}')
        self.direct.side_effect = rec.HTTPError('url', 404, 'missing', {}, body)
        session.preflight()
        self.call.assert_not_called()

    def test_creation_live_rechecks(self):
        self.absent()
        session = self.session()
        session.preflight()
        for obj, fields, reason in [
            (self.inventory, dict(value=[self.healthy, self.failed]), 'inventory'),
            (self.inventory, dict(nextLink='more'), 'inventory'),
            (self.state, dict(serial=5), 'baseline'),
            (self.healthy, dict(extra=True), 'Live application'),
        ]:
            with self.subTest(reason=reason), patch.dict(obj, fields), self.assertRaisesRegex(SafeFailure, reason):
                self.finish(session)
        self.direct.side_effect = None
        self.direct.return_value = MagicMock()
        with self.assertRaisesRegex(SafeFailure, 'absence not confirmed'):
            self.finish(session)
        missing = b'{"error":{"code":"ResourceNotFound"}}'
        for code, body in [(403, missing), (404, b'{}'), (500, missing)]:
            self.direct.side_effect = rec.HTTPError('url', code, 'error', {}, io.BytesIO(body))
            with self.assertRaisesRegex(SafeFailure, 'absence not confirmed'):
                self.finish(session)
        ambiguous = b'{"error":{"code":"Forbidden","code":"ResourceNotFound"}}'
        self.direct.side_effect = rec.HTTPError('url', 404, 'error', {}, io.BytesIO(ambiguous))
        with self.assertRaisesRegex(SafeFailure, 'Duplicate error fields'):
            self.finish(session)
        self.call.assert_not_called()
        self.assertFalse((self.root / 'creation-attempt.json').exists())

    def test_creation_independent_pins(self):
        self.absent()
        session = self.session()
        with patch.dict(session.proof, changes_sha256='wrong'), self.assertRaisesRegex(SafeFailure, 'Unreviewed'):
            self.finish(session)
        with patch.dict(self.state, extra=True), self.assertRaisesRegex(SafeFailure, 'baseline'):
            session.state()
        for field in [dict(lineage='other'), dict(serial=5)]:
            with patch.dict(self.state, field), patch.dict(session.proof, state_sha256=rec.sha(self.raw())):
                with self.assertRaisesRegex(SafeFailure, 'baseline'):
                    session.state()
        with patch.dict(self.instances[0], status='tainted'), patch.dict(session.proof, state_sha256=rec.sha(self.raw())):
            with self.assertRaisesRegex(SafeFailure, 'taint'):
                session.state()
        self.call.assert_not_called()

    def test_creation_rejects_changed_history(self):
        self.absent()
        session = self.session()
        for name, change in [('attempt', dict(plan='other')), ('absence', dict(serial=5)),
                             ('conflict', dict(http=500)), ('conflict', dict(api_create='other')),
                             ('conflict', dict(api_delete='failed')), ('conflict', dict(extra=True))]:
            path = self.root / ('recovery-' + name + '.json')
            raw = path.read_bytes()
            path.write_text(json.dumps(dict(json.loads(raw), **change)))
            reason = 'consumed creation' if 'extra' in change else 'verified API absence'
            with self.assertRaisesRegex(SafeFailure, reason):
                self.finish(session)
            path.write_bytes(raw)
        self.call.assert_not_called()

    def test_pair_preserves_first_operator_and_binds_plan(self):
        self.pair()
        session = self.session()
        self.assertEqual(session.permit['allowed_ips'], ['8.8.8.8/32', '1.1.1.1/32'])
        self.assertEqual(self.permit['allowed_ips'], ['8.8.8.8/32'])
        self.finish(session, 'plan')
        self.call.assert_not_called()
        self.finish(session)
        self.assertIn('retain operator-0', self.owner.confirm.call_args_list[0].args[0])
        self.call.assert_called_once()
        self.assertFalse((self.root / 'applied-restricted.json').exists())

    def test_pair_permit_reaches_isolated_root(self):
        self.pair()
        self.session()
        class StopBeforeInit(Exception):
            pass

        def inspect(directory, lane, policy, inputs, permit):
            self.assertEqual(permit['allowed_ips'], ['8.8.8.8/32', '1.1.1.1/32'])
            raise StopBeforeInit

        with (
            patch.object(tf, 'validate', return_value=self.permit),
            patch.object(tf, 'isolated_root', side_effect=inspect),
            self.assertRaises(StopBeforeInit),
        ):
            tf.invoke('application', self.owner.backend, self.inputs, 'plan', {}, owner=self.owner,
                      recovery=self.candidate)

    def test_pair_requires_matching_command(self):
        self.pair()
        self.session()
        for op in ('recover-plan', 'recover-apply', 'recover-ip-plan', 'recover-ip-apply', 'apply'):
            with self.subTest(op=op), self.assertRaisesRegex(SafeFailure, 'Invalid or consumed'):
                release.check_recovery_runner(self.owner, op)
        del self.owner.review['additional_operator_cidr']
        with self.assertRaisesRegex(SafeFailure, 'Invalid or consumed'):
            release.check_recovery_runner(self.owner, 'recover-pair-plan')

    def test_pair_rejects_changes_to_either_rule(self):
        self.pair()
        session = self.session()
        for row in self.rows:
            ingress = row['change']['after']['body']['properties']['configuration']['ingress']
            first, second = ingress['ipSecurityRestrictions']
            for rules in ([first], [second], [second, first], [first, second, first],
                          [first, dict(second, action='Deny')], [first, dict(second, name='operator-0')],
                          [dict(first, ipAddressRange='9.9.9.9/32'), second],
                          [first, dict(second, ipAddressRange='1.1.1.0/24')]):
                with (self.subTest(app=row['index'], rules=rules),
                      patch.dict(ingress, ipSecurityRestrictions=rules),
                      self.assertRaisesRegex(SafeFailure, 'both named operator rules')):
                    self.finish(session)
        self.call.assert_not_called()

    def test_pair_cannot_change_other_web_fields(self):
        self.pair()
        session = self.session()
        self.web['change']['after']['tags']['extra'] = 'drift'
        with self.assertRaisesRegex(SafeFailure, 'beyond the operator'):
            self.finish(session)
        self.call.assert_not_called()

    def test_pair_checks_both_storage_rules_again(self):
        self.pair()
        session = self.session()
        session.preflight()
        acl = self.firewall['properties']['networkAcls']
        acl['ipRules'].reverse()
        try:
            session.preflight()
        except SafeFailure as error:
            self.fail(f'Firewall rule order must not affect membership: {error}')
        first, second = acl['ipRules']
        for rules in ([first], [second], [first, first], [first, second, first],
                      [first, dict(second, action='Deny')]):
            with patch.dict(acl, ipRules=rules), self.assertRaisesRegex(SafeFailure, 'Storage firewall'):
                self.finish(session)
        self.call.assert_not_called()

    def test_pair_requires_both_verified(self):
        self.pair()
        self.proof['both_operators_verified'] = False
        with self.assertRaisesRegex(SafeFailure, 'dual operator'):
            self.session()

    def test_pair_requires_successful_login(self):
        self.pair()
        self.proof['web_login_verified'] = False
        with self.assertRaisesRegex(SafeFailure, 'dual operator'):
            self.session()

    def test_pair_requires_exact_backend_even_when_repinned(self):
        self.pair()
        self.session()
        first, second = self.owner.backend['allowed_ipv4']
        for addresses, extra in [
            ([first, first], first), ([second, first], second), ([first, second, '9.9.9.9/32'], second),
            ([second], second), ([first], second),
        ]:
            backend = dict(self.owner.backend, allowed_ipv4=addresses)
            with (
                self.subTest(addresses=addresses), patch.object(self.owner, 'backend', backend),
                patch.dict(self.owner.review, additional_operator_cidr=extra, backend_sha256=digest(backend)),
                self.assertRaisesRegex(SafeFailure, 'original backend'),
            ):
                rec.operator_transition(self.owner, self.original)

    def test_pair_requires_original_api_address(self):
        self.pair()
        session = self.session()
        rec.operator_rule(self.api['change']['before'])['ipAddressRange'] = '9.9.9.9/32'
        with self.assertRaisesRegex(SafeFailure, 'both named operator rules'):
            self.finish(session)
        self.call.assert_not_called()

    def test_pair_rejects_invalid_second_address(self):
        self.pair()
        self.session()
        for value in ('8.8.8.8/32', '1.1.1.0/24', '127.0.0.1/32', '::1/128', '0.0.0.0/0'):
            with (patch.dict(self.owner.review, additional_operator_cidr=value),
                  self.assertRaisesRegex(SafeFailure, 'original backend|Invalid operator')):
                rec.operator_transition(self.owner, self.original)

    def test_rotation_saved_apply_is_separately_confirmed(self):
        self.rotate()
        session = self.session()
        session.preflight()
        self.owner.confirm.reset_mock()
        self.finish(session)
        labels = [c.args[0] for c in self.owner.confirm.call_args_list]
        self.assertIn('replace the sole web and API operator', labels[0])
        self.assertIn('delete failed API', labels[1])
        self.assertTrue(self.owner.confirm.call_args_list[2].kwargs['paid'])
        self.assertIn('Storage firewall', labels[3])
        self.call.assert_called_once()
        self.assertFalse((self.root / 'applied-restricted.json').exists())

    def test_rotation_cli_only_dispatches_restricted_action(self):
        self.assert_cli_dispatch('recover-ip-', self.rotate)

    def test_pair_cli_only_dispatches_restricted_action(self):
        self.assert_cli_dispatch('recover-pair-', self.pair)

    def assert_cli_dispatch(self, prefix, setup, actions=('plan', 'apply')):
        setup()
        acceptance = dict(source_sha=self.permit['source_sha'])
        self.original['acceptance_sha256'] = digest(acceptance)
        save_private(self.root / 'acceptance.json', acceptance)
        self.session()
        paths = b'\0'.join([
            b'infra/scripts/production_release.py', b'infra/scripts/production_terraform.py',
            b'infra/scripts/production_recovery.py', b'infra/tests/test_production_recovery.py',
            b'infra/runbooks/14-production-release.md',
        ])
        for action in actions:
            self.owner.verify = Mock()
            with (
                self.subTest(action=action),
                patch.object(sys, 'argv', ['release', prefix + action, '--source', '.']),
                patch.object(release.Owner, 'load', return_value=self.owner),
                patch.object(release, 'clean'),
                patch.object(release, 'clean_infra'),
                patch.object(release, 'git', return_value=paths),
                patch.object(release, 'original_runtime_candidate', return_value=self.candidate) as original,
                patch.object(release, 'terraform') as terraform,
            ):
                release.main()
                self.owner.verify.assert_called_once()
                original.assert_called_once_with(self.owner, Path.cwd().resolve(), acceptance)
                terraform.assert_called_once_with(self.owner, self.candidate, 'restricted', action)

    def test_rotation_is_never_implicit(self):
        self.rotate()
        self.session()
        with self.assertRaisesRegex(SafeFailure, 'explicit unchanged no-op'):
            self.inspect()
        for op in ('recover-plan', 'recover-apply', 'apply'):
            with self.assertRaisesRegex(SafeFailure, 'Invalid or consumed'):
                release.check_recovery_runner(self.owner, op)
        del self.owner.review['previous_operator_cidr']
        for op in ('recover-ip-plan', 'recover-ip-apply'):
            with self.assertRaisesRegex(SafeFailure, 'Invalid or consumed'):
                release.check_recovery_runner(self.owner, op)

    def test_rotation_refuses_unrelated_changes(self):
        self.rotate()
        session = self.session()
        web = self.web['change']
        api = self.api['change']
        ingress = web['after']['body']['properties']['configuration']['ingress']
        for row, key, value, reason in [
            (web, 'actions', ['delete', 'create'], 'in-place'),
            (web, 'actions', ['no-op'], 'in-place'),
            (web, 'after_unknown', {'body': True}, 'in-place'),
            (web['after'], 'output', {}, 'unknown web output'),
            (web['after']['tags'], 'extra', 'change', 'beyond'),
            (ingress, 'external', 1, 'beyond'),
            (ingress, 'traffic', [], 'beyond'),
            (rec.operator_rule(web['before']), 'ipAddressRange', '9.9.9.9/32', 'planned operator'),
            (rec.operator_rule(api['before']), 'ipAddressRange', '9.9.9.9/32', 'planned operator'),
            (rec.operator_rule(api['after']), 'ipAddressRange', '0.0.0.0/0', 'planned operator'),
            (rec.operator_rule(web['after']), 'name', 'other', 'named operator'),
            (ingress, 'ipSecurityRestrictions', [], 'named operator'),
        ]:
            with self.subTest(key=key), patch.dict(row, {key: value}), self.assertRaisesRegex(SafeFailure, reason):
                self.finish(session)
        self.call.assert_not_called()

    def test_original_path_still_requires_login(self):
        self.proof.update(web_login_verified=False, web_denied_before_rotation=True, operator_verified=True)
        with self.assertRaisesRegex(SafeFailure, 'web login evidence'):
            self.session()

    def test_rotation_checks_live_rule_name_even_when_pinned(self):
        self.rotate()
        self.failed['properties']['configuration']['ingress']['ipSecurityRestrictions'][0]['name'] = 'other'
        self.proof['api_sha256'] = digest(self.failed)
        with self.assertRaisesRegex(SafeFailure, 'live operator rule'):
            self.session().preflight()

    def test_rotation_rejects_wider_networks_and_reused_address(self):
        self.rotate()
        self.session()
        for address, reason in [('1.1.1.0/24', 'Invalid operator'), ('8.8.8.8/32', 'original backend')]:
            with patch.dict(self.owner.review, operator_cidr=address), self.assertRaisesRegex(SafeFailure, reason):
                rec.operator_transition(self.owner, self.original)

    def test_rotation_binds_original_backend(self):
        self.rotate()
        self.original['backend_sha256'] = digest(dict(self.owner.backend, storage_account='different'))
        with self.assertRaisesRegex(SafeFailure, 'original backend'):
            self.session()

    def test_rotation_requires_denial_evidence(self):
        self.rotate()
        self.proof['web_denied_before_rotation'] = False
        with self.assertRaisesRegex(SafeFailure, 'prior denial'):
            self.session()

    def test_rotation_requires_verified_operator(self):
        self.rotate()
        self.proof['operator_verified'] = False
        with self.assertRaisesRegex(SafeFailure, 'operator evidence'):
            self.session()

    def test_rotation_refuses_firewall_bypass(self):
        self.rotate()
        self.firewall['properties']['networkAcls']['bypass'] = 'AzureServices'
        with self.assertRaisesRegex(SafeFailure, 'Storage firewall'):
            self.session().preflight()

    def test_rotation_refuses_backend_change_at_apply(self):
        self.rotate()
        session = self.session()
        session.preflight()
        (self.root / 'backend.json').write_text('{}')
        with self.assertRaisesRegex(SafeFailure, 'Backend changed'):
            self.finish(session)
        self.call.assert_not_called()
        self.assertFalse((self.root / 'recovery-attempt.json').exists())

    def test_rotation_refuses_firewall_change_at_apply(self):
        self.rotate()
        session = self.session()
        session.preflight()
        self.firewall['properties']['networkAcls']['ipRules'].append(dict(action='Allow', value='8.8.8.8'))
        with self.assertRaisesRegex(SafeFailure, 'Storage firewall'):
            self.finish(session)
        self.call.assert_not_called()
        self.assertFalse((self.root / 'recovery-attempt.json').exists())

    def test_plan_and_isolated_module(self):
        source = Path(__file__).resolve().parents[1] / 'terraform/application/main.tf'
        path = self.root / 'main.tf'
        path.write_bytes(source.read_bytes())
        session = self.session()
        session.prepare(self.root)
        self.assertIn('prevent_destroy = true', source.read_text())
        self.assertNotIn('prevent_destroy', path.read_text())
        self.assertIn('each.key == "web" ? "Auto"', path.read_text())
        self.assertIn('["Liveness", "Readiness", "Startup"]', path.read_text())
        with self.assertRaisesRegex(SafeFailure, 'Unexpected application module'):
            rec.render(path)
        self.finish(session, 'plan')
        self.call.assert_not_called()
        self.assertFalse((self.root / 'recovery-attempt.json').exists())
        with self.assertRaisesRegex(SafeFailure, 'Unapproved resource action'):
            tf.inspect_plan(self.plan, 'restricted', PRODUCTION)

    def test_refuse_plan_mutations(self):
        api, web = self.api['change'], self.web['change']
        props = api['after']['body']['properties']
        container = props['template']['containers'][0]
        config = props['configuration']
        for row, key, value, error in [
            (self.plan, 'resource_changes', self.rows + [self.web], 'two-app'),
            (self.plan, 'resource_changes', [self.api], 'two-app'),
            (self.plan, 'resource_drift', [self.api], 'without drift'),
            (self.plan, 'deferred_changes', [self.api], 'without drift'),
            (self.api, 'previous_address', 'other', 'move'),
            (api, 'importing', {}, 'import'),
            (api['before'], 'id', self.healthy['id'], 'ID'),
            (web['before']['body']['properties']['configuration']['ingress'], 'external', 1, 'no-op'),
            (web, 'actions', ['update'], 'no-op'),
            (web['after'], 'location', 'elsewhere', 'no-op'),
            (web, 'after_unknown', {'body': True}, 'no-op'),
            (api, 'actions', ['create', 'delete'], 'tainted'),
            (self.api, 'action_reason', 'replace_by_request', 'tainted'),
            (api, 'after_unknown', {'body': {'properties': True}}, 'Unknown recovery'),
            (api, 'after_unknown', {'identity': [{'identity_ids': [True]}]}, 'Unknown identity'),
            (container, 'image', 'other', 'restricted production'),
            (config['ingress'], 'ipSecurityRestrictions', [], 'restricted production'),
            (config['secrets'][0], 'keyVaultUrl', 'changed', 'secret references'),
            (container['env'][3], 'value', 'https://qa.supabase.co', 'environment'),
            (container['env'][4], 'secretRef', 'other', 'environment'),
        ]:
            with self.subTest(key=key), patch.dict(row, {key: value}), self.assertRaisesRegex(SafeFailure, error):
                self.inspect()

    def test_changed_api_after_approval(self):
        session = self.session()
        session.preflight()
        self.failed['properties']['template']['containers'][0]['command'] = ['changed']
        with self.assertRaisesRegex(SafeFailure, 'Live application changed'):
            self.finish(session)
        self.call.assert_not_called()
        self.assertFalse((self.root / 'recovery-attempt.json').exists())

    def test_refuse_stale_or_unhealthy_baseline(self):
        session = self.session()
        for row, key, value, error in [
            (session.proof, 'observed_at', '2020-01-01T00:00:00Z', 'Stale'),
            (self.state, 'serial', 4, 'baseline'),
            (self.healthy, 'tags', {}, 'Live application'),
            (self.revisions, 'value', [{}], 'serving'),
            (self.ready, 'nextLink', 'more', 'Incomplete'),
            (self.ready['value'][0]['properties'], 'active', False, 'Web baseline'),
        ]:
            with self.subTest(key=key), patch.dict(row, {key: value}), self.assertRaisesRegex(SafeFailure, error):
                session.preflight()

    def test_wrong_taint(self):
        self.instances[0]['status'] = 'normal'
        self.proof['state_sha256'] = rec.sha(self.raw())
        with self.assertRaisesRegex(SafeFailure, 'Unexpected taint'):
            self.session().preflight()

    def test_wrong_plan_pin(self):
        self.proof['changes_sha256'] = '0' * 64
        with self.assertRaisesRegex(SafeFailure, 'Unreviewed recovery plan'):
            self.finish(self.session())
        self.call.assert_not_called()

    def test_changed_file(self):
        session = self.session()
        self.file.write_bytes(b'changed')
        with self.assertRaisesRegex(SafeFailure, 'Saved recovery plan changed'):
            self.finish(session)
        self.call.assert_not_called()

    def test_recovery_never_falls_through_to_normal_apply(self):
        self.session()
        self.owner.review.update(inputs_sha256=digest(self.inputs), previous_stage_verified=True)
        self.candidate.update(source=dict(source_sha=self.permit['source_sha']),
                              api_digest=self.permit['api_digest'], web_digest=self.permit['web_digest'])
        self.owner.journal = dict(versions=self.owner.review['versions'])
        (self.root / 'applied-runtime.json').write_text(json.dumps(
            dict(stage='runtime', candidate=digest(self.candidate))))
        with (
            patch.object(release, 'db_gates') as db,
            patch.object(release, 'verify_runtime') as runtime,
            patch.object(tf, 'validate') as validate,
            patch.object(release, 'invoke') as invoke,
        ):
            release.terraform(self.owner, self.candidate, 'restricted', 'apply')
        db.assert_called_once()
        validate.assert_called_once()
        runtime.assert_called_once()
        invoke.assert_called_once()
        self.assertEqual(invoke.call_args.kwargs['recovery'], self.candidate)
        self.assertFalse((self.root / 'applied-restricted.json').exists())

    def test_success_is_not_restricted_receipt(self):
        self.finish(self.session())
        self.call.assert_called_once_with('apply', '-input=false', '-lock-timeout=60s', str(self.file))
        self.assertTrue((self.root / 'recovery-returned.json').exists())
        self.assertFalse((self.root / 'applied-restricted.json').exists())
        self.assertTrue(self.owner.confirm.call_args_list[1].kwargs['paid'])

    def test_failed_call_consumes_attempt(self):
        session = self.session()

        def timeout(*args):
            self.assertTrue((self.root / 'recovery-attempt.json').exists())
            raise TimeoutError

        self.call.side_effect = timeout
        with self.assertRaises(TimeoutError):
            self.finish(session)
        with self.assertRaisesRegex(SafeFailure, 'consumed'):
            release.check_recovery_runner(self.owner, 'recover-apply')
        with self.assertRaises(FileExistsError):
            self.finish(session)
        self.call.assert_called_once()
        self.assertFalse((self.root / 'recovery-returned.json').exists())

    def test_runner_scope(self):
        self.session()
        for op, delta in [('apply', {}), ('recover-plan', {'stage': 'open'}),
                          ('recover-apply', {'runtime_seal_helper_sha': release.SEALED_HELPER})]:
            with patch.dict(self.owner.review, delta), self.assertRaisesRegex(SafeFailure, 'Invalid'):
                release.check_recovery_runner(self.owner, op)
        with patch.object(release, 'clean_infra'), patch.object(release, 'git', return_value=b'other'):
            with self.assertRaisesRegex(SafeFailure, 'Unexpected changes'):
                release.check_recovery_runner(self.owner, 'recover-plan')
