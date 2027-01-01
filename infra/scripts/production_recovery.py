"""Single-use recovery of the failed restricted r001 API."""

import hashlib
import ipaddress
import json
import tempfile
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, build_opener

from production_authority import (
    PRIVATE, _unique_fields, azure, digest, load_private, private_bytes, require, save_private, timestamp,
)
from production_evidence import artifact
from production_terraform import HOSTS, _resource_id
from secure_transport import NoRedirect, azure_token

MODULE = '1ae48c003cdaebb1667b71e1d14f50bfba1320b67e9de73e47d365778cf45a2f'
KINDS = ('api', 'web')


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def render(path, *, create=False, verify=False):
    # Lifecycle is static across for_each. Only this disposable plan root
    # can propose replacement. The saved-plan gate protects both instances.
    raw = path.read_bytes()
    require(sha(raw) == MODULE, 'Unexpected application module.')
    source = raw.decode()
    transport = 'transport = "Auto"' if verify else 'transport = each.key == "web" ? "Auto" : "auto"'
    original = '["Startup", "Liveness", "Readiness"]'
    refreshed = '["Liveness", "Readiness", "Startup"]'
    order = refreshed if verify else f'(each.key == "web" ? {refreshed} : {original})'
    if not (create or verify):
        source = source.replace('    prevent_destroy = true\n', '')
    path.write_text(
        source.replace('transport = "auto"', transport)
        .replace('in ' + original, 'in ' + order)
    )


def known(mask):
    if isinstance(mask, dict):
        return all(map(known, mask.values()))
    if isinstance(mask, list):
        return all(map(known, mask))
    return mask is False


def check_app(row, kind, policy, permit, *, live=False):
    target = _resource_id(policy, 'app', kind)
    group = target.split('/providers/')[0]
    name = target.rsplit('/', 1)[1]
    identity = group + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' + name
    registry = policy['registry_name'] + '.azurecr.io'
    props = row['properties'] if live else row['body']['properties']
    config = props['configuration']
    ingress = config['ingress']
    template = props['template']
    containers = template['containers']
    if live:
        ids = list(row['identity']['userAssignedIdentities'])
        require(row['id'].lower() == target.lower() and row['identity']['type'] == 'UserAssigned',
                'Wrong live app or identity type.')
    else:
        ids = row['identity'][0]['identity_ids']
        require(
            row['parent_id'].lower() == group.lower()
            and row['type'] == 'Microsoft.App/containerApps@2025-01-01'
            and len(row['identity']) == 1 and row['identity'][0]['type'] == 'UserAssigned'
            and ('id' not in row or row['id'].lower() == target.lower())
            and row['tags']['source'] == permit['source_sha'] and row['tags']['release'] == 'r001',
            'Wrong planned app target.',
        )
    rules = ingress['ipSecurityRestrictions']
    require(
        row['name'] == name and row['location'].lower().replace(' ', '') == 'swedencentral'
        and [v.lower() for v in ids] == [identity.lower()]
        and props['environmentId'].lower() == (group + '/providers/Microsoft.App/managedEnvironments/tonyaiprod-production-env').lower()
        and config['activeRevisionsMode'] == 'Single'
        and ingress['external'] is True and ingress['allowInsecure'] is False
        and not ingress.get('customDomains') and not ingress.get('additionalPortMappings')
        and [(r['action'], r['ipAddressRange']) for r in rules] == [('Allow', ip) for ip in permit['allowed_ips']]
        and len(config['registries']) == 1 and config['registries'][0]['server'] == registry
        and config['registries'][0]['identity'].lower() == identity.lower()
        and template['revisionSuffix'] == 'r001' and not template.get('volumes')
        and not template.get('initContainers') and len(containers) == 1
        and containers[0]['name'] == kind
        and containers[0]['image'] == registry + '/tonyai/' + kind + '@' + permit[kind + '_digest'],
        'App differs from restricted production.',
    )
    versions = {'database-url': permit['database_secret_version'],
                'supabase-service-role-key': permit['backend_secret_version']} if kind == 'api' else {}
    secrets = config.get('secrets') or []
    require(
        len(secrets) == len(versions) and {s['name'] for s in secrets} == set(versions)
        and all(s['identity'].lower() == identity.lower() and not s.get('value')
                and s['keyVaultUrl'] == 'https://' + policy['vault_name'] + '.vault.azure.net/secrets/'
                + s['name'] + '/' + versions[s['name']] for s in secrets),
        'Unexpected secret references.',
    )
    env = containers[0]['env']
    values = {v['name']: v.get('value') for v in env}
    refs = {v['name']: v['secretRef'] for v in env if v.get('secretRef')}
    expected = {'DATABASE_URL': 'database-url', 'SUPABASE_SERVICE_ROLE_KEY': 'supabase-service-role-key'}
    project = 'SUPABASE_URL' if kind == 'api' else 'SUPABASE_URL_INTERNAL'
    require(
        len(values) == len(env) and refs == (expected if kind == 'api' else {})
        and not any(values[k] for k in refs)
        and values.get(project) == 'https://' + permit['project_ref'] + '.supabase.co'
        and not any(k.startswith(('SMTP_', 'REGISTRATION_', 'ENABLED_CAPABILITIES')) for k in values)
        and (kind == 'web' or (
            values.get('STORAGE_CLEANUP_HOLD') == '1'
            and values.get('REVIEW_ANCESTOR_ROUTING') == 'true'
            and values.get('STORAGE_SWEEP_INTERVAL_SECONDS') == '300'
        )),
        'Unsafe recovery environment.',
    )


def operator_transition(owner, original):
    pair = 'additional_operator_cidr' in owner.review
    if pair:
        require('previous_operator_cidr' not in owner.review, 'Conflicting operator transitions.')
        previous = owner.review['operator_cidr']
        current = owner.review['additional_operator_cidr']
    else:
        previous = owner.review['previous_operator_cidr']
        current = owner.review['operator_cidr']
    for address in (previous, current):
        try:
            network = ipaddress.IPv4Network(address)
        except (TypeError, ValueError):
            network = None
        require(network and network.prefixlen == 32 and network.is_global
                and not network.is_multicast and str(network) == address, 'Invalid operator /32.')
    backend = owner.backend
    require(
        original['operator_cidr'] == previous != current
        and 'previous_operator_cidr' not in original and 'api_recovery' not in original
        and 'additional_operator_cidr' not in original
        and backend['allowed_ipv4'] == ([previous, current] if pair else [current])
        and original['backend_sha256'] == digest(dict(backend, allowed_ipv4=[previous]))
        and owner.review['backend_sha256'] == digest(backend),
        'Operator change must match the original backend /32.',
    )
    if pair:
        return dict(additional_operator_cidr=current, backend_sha256=digest(backend))
    return dict(previous_operator_cidr=previous, operator_cidr=current, backend_sha256=digest(backend))


def verify_firewall(owner):
    backend = owner.backend
    sub = backend['subscription_id']
    target = (f"/subscriptions/{sub}/resourceGroups/{backend['resource_group']}"
              f"/providers/Microsoft.Storage/storageAccounts/{backend['storage_account']}")
    account = azure('rest', '--method', 'get', '--subscription', sub, '--url',
                    'https://management.azure.com' + target + '?api-version=2023-05-01')
    props = account['properties']
    acl = props['networkAcls']
    expected = [owner.review['operator_cidr']]
    if 'additional_operator_cidr' in owner.review:
        expected.append(owner.review['additional_operator_cidr'])
    require(
        account['id'].lower() == target.lower() and props['provisioningState'] == 'Succeeded'
        and props['publicNetworkAccess'] == 'Enabled' and acl['defaultAction'] == 'Deny'
        and acl['bypass'] == 'None' and not acl.get('virtualNetworkRules') and not acl.get('resourceAccessRules')
        and sorted(acl['ipRules'], key=lambda rule: rule['value'])
        == [dict(action='Allow', value=ip.split('/')[0]) for ip in sorted(expected)],
        'Storage firewall differs from reviewed operator.',
    )


def operator_rule(row):
    rules = row['body']['properties']['configuration']['ingress']['ipSecurityRestrictions']
    require(len(rules) == 1 and rules[0].get('name') == 'operator-0' and rules[0]['action'] == 'Allow',
            'Expected one named operator rule.')
    return rules[0]


def operator_pair(addresses):
    return [dict(name=f'operator-{i}', action='Allow', ipAddressRange=ip)
            for i, ip in enumerate(addresses)]


def inspect_web_transition(change, previous, addresses):
    expected = deepcopy(change['before'])
    mask = change['after_unknown']
    require(change['actions'] == ['update'] and previous != addresses[-1]
            and known({k: v for k, v in mask.items() if k != 'output'}),
            'Expected a known in-place web operator update.')
    rule = operator_rule(expected)
    require(rule['ipAddressRange'] == previous, 'Wrong previous web operator.')
    if len(addresses) == 2:
        expected['body']['properties']['configuration']['ingress']['ipSecurityRestrictions'].append(
            operator_pair(addresses)[1]
        )
    else:
        rule['ipAddressRange'] = addresses[0]
    # The provider recomputes the exported FQDN and ready revision on update.
    if mask.get('output') is True and 'output' not in change['after']:
        expected.pop('output', None)
    else:
        require(known(mask), 'Unexpected unknown web output.')
    require(digest(expected) == digest(change['after']), 'Web changes beyond the operator /32.')


def inspect_refresh(drift, rows, *, recovered=False):
    """Reconstruct the recorded r001 values from the refreshed plan inputs."""
    kinds = ('api',) if recovered else KINDS
    require(
        isinstance(drift, list) and len(drift) == len(kinds) and {d.get('index') for d in drift} == set(kinds),
        'Expected exactly one refresh per app.',
    )
    for item in drift:
        kind = item['index']
        planned = next(row for row in rows if row['index'] == kind)
        change = item['change']
        require(
            all(item.get(k) == planned[k] for k in ('address', 'index', 'mode', 'type', 'name'))
            and item.get('provider_name') == planned.get('provider_name') == 'registry.terraform.io/azure/azapi'
            and not any(k in item for k in ('module_address', 'previous_address', 'deposed', 'action_reason'))
            and change['actions'] == ['update'] and 'importing' not in change
            and known(change.get('after_unknown', {}))
            and digest(change['after']) == digest(planned['change']['before']),
            'Unexpected refresh identity, action or plan baseline.',
        )
        expected = deepcopy(change['after'])
        props = expected['body']['properties']
        ingress = props['configuration']['ingress']
        require(ingress.get('transport') == 'Auto', 'Unexpected refreshed transport.')
        ingress['transport'] = 'auto'
        if kind == 'web' or recovered:
            probes = props['template']['containers'][0]['probes']
            require([probe['type'] for probe in probes] == ['Liveness', 'Readiness', 'Startup'],
                    f'Unexpected refreshed {kind} probe order.')
            # Move the whole object, including every nested setting.
            probes.insert(0, probes.pop())
        require(digest(expected) == digest(change['before']), 'Unexpected drift beyond Azure normalization.')


def inspect_recovery(plan, policy, permit, *, previous=None, create=False):
    addresses = permit['allowed_ips']
    pair = len(addresses) == 2
    require(len(addresses) == 1 or (pair and addresses[0] == previous and previous != addresses[1]),
            'Unexpected recovery address set.')
    require(not create or pair, 'Creation requires both operators.')
    rows = plan['resource_changes']
    drift = plan.get('resource_drift', [])
    require(
        plan['complete'] is True and plan['applyable'] is True and plan['errored'] is False
        and isinstance(drift, list) and (not drift or (previous is not None and not create))
        and not any(plan.get(k) for k in ('deferred_changes', 'action_invocations', 'output_changes'))
        and len(rows) == 2 and {r['index'] for r in rows} == set(KINDS),
        'Expected a complete two-app plan without drift.',
    )
    for row in rows:
        kind = row['index']
        change = row['change']
        before, after = change['before'], change['after']
        missing = create and kind == 'api'
        if create:
            require(row.get('provider_name') == 'registry.terraform.io/azure/azapi'
                    and 'action_reason' not in row, 'Unexpected creation provider or action reason.')
        require(
            row['address'] == f'azapi_resource.app["{kind}"]'
            and row['type'] == 'azapi_resource' and row['name'] == 'app' and row['mode'] == 'managed'
            and not any(k in row for k in ('module_address', 'previous_address', 'deposed'))
            and 'importing' not in change
            and (before is None if missing else isinstance(before, dict)
                 and before['id'].lower() == _resource_id(policy, 'app', kind).lower()),
            'Unexpected resource, move, import or ID.',
        )
        mask = change['after_unknown']
        if pair:
            rules = after['body']['properties']['configuration']['ingress']['ipSecurityRestrictions']
            require((create or operator_rule(before)['ipAddressRange'] == previous) and rules == operator_pair(addresses),
                    'Expected both named operator rules.')
        elif previous is not None:
            require(operator_rule(before)['ipAddressRange'] == previous
                    and operator_rule(after)['ipAddressRange'] == permit['allowed_ips'][0],
                    'Unexpected planned operator transition.')
        if kind == 'web' and previous is not None and not create:
            inspect_web_transition(change, previous, addresses)
        elif kind == 'web':
            require(change['actions'] == ['no-op'] and digest(before) == digest(after) and known(mask),
                    'Web must be an explicit unchanged no-op.')
        else:
            if create:
                require(change['actions'] == ['create'] and mask.get('id') is True and 'id' not in after,
                        'Only the missing API may be created.')
            else:
                require(change['actions'] == ['delete', 'create']
                        and row.get('action_reason') == 'replace_because_tainted',
                        'Only the tainted API may be replaced.')
            for key, value in mask.items():
                if key == 'identity' and not known(value):
                    require(len(value) == 1 and known({k: v for k, v in value[0].items()
                                                      if k not in ('principal_id', 'tenant_id')}),
                            'Unknown identity.')
                elif key not in ('id', 'output'):
                    require(known(value), 'Unknown recovery setting.')
        check_app(after, kind, policy, permit)
    if drift:
        inspect_refresh(drift, rows)
        return digest(dict(resource_changes=rows, resource_drift=drift))
    return digest(rows)


def inspect_recovered(plan, policy, permit):
    """Accept two unchanged managed apps and only the observed API normalization."""
    rows = plan['resource_changes']
    drift = plan.get('resource_drift', [])
    require(
        plan['complete'] is True and plan['applyable'] is False and plan['errored'] is False
        and not any(plan.get(k) for k in ('deferred_changes', 'action_invocations', 'output_changes'))
        and isinstance(drift, list) and len(permit['allowed_ips']) == 2
        and len(rows) == 2 and {row['index'] for row in rows} == set(KINDS),
        'Expected a complete non-applyable plan for the recovered pair.',
    )
    for row in rows:
        kind = row['index']
        change = row['change']
        app = change['after']
        require(
            row['address'] == f'azapi_resource.app["{kind}"]'
            and row['type'] == 'azapi_resource' and row['name'] == 'app' and row['mode'] == 'managed'
            and row['provider_name'] == 'registry.terraform.io/azure/azapi'
            and not any(k in row for k in ('module_address', 'previous_address', 'deposed', 'action_reason'))
            and 'importing' not in change and change['actions'] == ['no-op']
            and known(change['after_unknown']) and digest(change['before']) == digest(app)
            and app['id'].lower() == _resource_id(policy, 'app', kind).lower()
            and app['body']['properties']['configuration']['ingress']['ipSecurityRestrictions']
            == operator_pair(permit['allowed_ips']),
            'Both recovered applications must be explicit unchanged no-ops.',
        )
        check_app(app, kind, policy, permit)
    if drift:
        inspect_refresh(drift, rows, recovered=True)
    return digest(dict(resource_changes=rows, resource_drift=drift))


def inspect_bind(plan, policy, permit):
    """Require the exact API refresh and only the two restricted r001 to r002 bindings."""
    rows = plan['resource_changes']
    require(
        permit['stage'] == 'bind' and len(permit['allowed_ips']) == 2
        and plan['applyable'] is True and plan['errored'] is False
        and not any(plan.get(k) for k in ('action_invocations', 'output_changes'))
        and len(rows) == 2 and {row['index'] for row in rows} == set(KINDS),
        'Expected a restricted two-app bind.',
    )
    inspect_refresh(plan.get('resource_drift'), rows, recovered=True)
    for row in rows:
        kind = row['index']
        change = row['change']
        before = change['before']
        require(
            row['address'] == f'azapi_resource.app["{kind}"]'
            and row['type'] == 'azapi_resource' and row['name'] == 'app' and row['mode'] == 'managed'
            and row['provider_name'] == 'registry.terraform.io/azure/azapi'
            and not any(k in row for k in ('module_address', 'previous_address', 'deposed', 'action_reason'))
            and 'importing' not in change and change['actions'] == ['update']
            and before['id'].lower() == _resource_id(policy, 'app', kind).lower()
            and known({k: v for k, v in change['after_unknown'].items() if k != 'output'}),
            'Unexpected recovered bind action.',
        )
        check_app(before, kind, policy, permit)
        expected = deepcopy(before)
        props = expected['body']['properties']
        ingress = props['configuration']['ingress']
        require(ingress['ipSecurityRestrictions'] == operator_pair(permit['allowed_ips']),
                'Recovered bind must preserve both operator rules.')
        ingress['customDomains'] = [dict(name=HOSTS[kind], bindingType='Disabled')]
        props['template']['revisionSuffix'] = expected['tags']['release'] = 'r002'
        # AzAPI recomputes response_export_values on update.
        mask = change['after_unknown']
        if mask.get('output') is True and 'output' not in change['after']:
            expected.pop('output', None)
        else:
            require(known(mask), 'Unexpected unknown bind output.')
        require(digest(expected) == digest(change['after']),
                'Unexpected change beyond disabled host and revision.')


def recovered_baseline(owner, candidate, original, transition, target):
    previous, history = creation_baseline(owner, candidate, original, transition, target)
    attempt = load_private(PRIVATE / 'creation-attempt.json')
    returned = load_private(PRIVATE / 'creation-returned.json')
    observed = load_private(PRIVATE / 'recovery-pair.json')
    require(
        attempt['target'] == target and attempt['operator_transition'] == transition
        and attempt['creation'] == history and attempt['plan'] and attempt['changes'] and attempt['review']
        and timestamp(attempt['started']) <= timestamp(returned['ended']) <= timestamp(observed['observed_at'])
        and digest({k: v for k, v in attempt.items() if k != 'started'})
        == digest({k: v for k, v in returned.items() if k != 'ended'})
        and observed['attempt'] == digest(attempt) and observed['review'] == digest(original)
        and observed['candidate'] == digest(candidate) and observed['serial'] == 5
        and observed['version'] and observed['lineage'] == previous['lineage']
        and observed['tracked'] == {'api': 'normal', 'web': 'normal'}
        and observed['web']['app_sha256'] == previous['web']['app_sha256']
        and observed['web']['/login'] == observed['api']['/api/v1/health'] == observed['api']['/api/v1/health/ready'] == 200
        and all(observed[k]['configuration'] is True and observed[k]['both_rules'] is True
                and observed[k]['routing'] is True for k in KINDS)
        and digest(observed) == owner.review['recovered_pair_sha256'],
        'Unverified recovery result.',
    )
    return observed, dict(attempt=digest(attempt), returned=digest(returned), readback=digest(observed))


def creation_baseline(owner, candidate, original, transition, target):
    """Bind the failed pair attempt and the independent post-conflict readback."""
    attempt = load_private(PRIVATE / 'recovery-attempt.json')
    result = load_private(PRIVATE / 'recovery-conflict.json')
    observed = load_private(PRIVATE / 'recovery-absence.json')
    require(
        attempt['target'] == target and attempt['operator_transition'] == transition
        and result['attempt'] == observed['attempt'] == digest(attempt)
        and result['api_delete'] == 'complete' and result['api_create'] == 'FailedIdentityOperation'
        and result['http'] == 409 and result['exit_code'] == 1
        and observed['review'] == digest(original) and observed['candidate'] == digest(candidate)
        and observed['serial'] == 4 and observed['tracked'] == {'web': 'normal'}
        and observed['api'].get('absent') is True and observed['api'].get('read_error') is False
        and observed['web']['configuration'] is True
        and observed['web']['both_rules'] is True and observed['web']['/login'] == 200
        and observed['version'] and observed['lineage']
        and owner.review['absent_api_sha256'] == digest(observed),
        'Missing verified API absence after pair recovery.',
    )
    return observed, dict(attempt=digest(attempt), conflict=digest(result), readback=digest(observed))


def verify_absence(policy):
    """Require both a complete web-only inventory and a separate API 404."""
    origin = 'https://management.azure.com'
    api = _resource_id(policy, 'app', 'api')
    web = _resource_id(policy, 'app', 'web')
    version = '?api-version=2025-01-01'
    inventory = azure('rest', '--method', 'get', '--subscription', policy['subscription_id'],
                      '--url', origin + api.rsplit('/', 1)[0] + version)
    require(
        not inventory.get('nextLink') and 'error' not in inventory
        and [item['id'].lower() for item in inventory['value']] == [web.lower()],
        'Expected a complete web-only application inventory.',
    )
    token = azure_token(origin + '/')
    request = Request(origin + api + version, headers={'Authorization': 'Bearer ' + token})
    try:
        with build_opener(NoRedirect).open(request, timeout=60):
            pass
    except HTTPError as error:
        with error:
            if error.code == 404:
                code = json.load(error, object_pairs_hook=_unique_fields).get('error', {}).get('code')
                if code in ('ResourceNotFound', 'ContainerAppNotFound'):
                    return
    require(False, 'API absence not confirmed. Reconcile before creating.')


class Recovery:
    def __init__(self, owner, candidate, permit, inputs):
        self.owner, self.permit = owner, permit
        release = inputs['release']
        require(
            permit['lane'] == 'application' and permit['stage'] == 'restricted'
            and permit['allowed_ips'] == [owner.review['operator_cidr']]
            and release['release_id'] == 'r001' and release['storage_cleanup_hold'] is True
            and release['review_ancestor_routing'] is True and release['storage_sweep_interval_seconds'] == 300
            and 'enabled_capabilities' not in release
            and digest(candidate) == owner.review['candidate_sha256'],
            'Wrong recovery scope.',
        )
        partial = load_private(PRIVATE / 'recovery-partial.json')
        original = load_private(PRIVATE / 'recovery-original.json')
        self.verify = 'recovered_pair_sha256' in owner.review
        self.create = 'absent_api_sha256' in owner.review and not self.verify
        self.paired_live = self.create or self.verify
        self.pair = 'additional_operator_cidr' in owner.review
        transition = operator_transition(owner, original) if self.pair or 'previous_operator_cidr' in owner.review else {}
        self.previous = transition.get('previous_operator_cidr')
        if self.pair:
            self.previous = original['operator_cidr']
            self.permit = dict(permit, allowed_ips=[self.previous, transition['additional_operator_cidr']])
        expected = dict(original, helper_sha=owner.review['helper_sha'], api_recovery=owner.review['api_recovery'])
        if self.verify:
            expected['recovered_pair_sha256'] = owner.review['recovered_pair_sha256']
        if self.paired_live:
            require(self.pair, 'Creation requires both operator rules.')
            expected['absent_api_sha256'] = owner.review['absent_api_sha256']
        require(
            original['helper_sha'] == candidate['helper_sha']
            and digest(dict(expected, **transition)) == owner.binding
            and partial['review'] == digest(original) and partial['candidate'] == digest(candidate)
            and partial['operation'] == 'restricted apply' and partial['failed_kind'] == 'api'
            and partial['error'] == 'ContainerAppOperationError' and partial['serial'] == 3,
            'Original restricted review or failure changed.',
        )
        self.target = _resource_id(owner.policy, 'app', 'api')
        self.subject = dict(helper=owner.review['helper_sha'], permit=self.permit, api=self.target,
                            partial=digest(partial), runtime=digest(load_private(PRIVATE / 'applied-runtime.json')))
        if transition:
            self.subject['operator_transition'] = transition
        if self.paired_live:
            self.baseline_args = (owner, candidate, original, transition, self.target)
            if self.verify:
                self.observed, self.subject['recovered'] = recovered_baseline(*self.baseline_args)
            else:
                self.observed, self.subject['creation'] = creation_baseline(*self.baseline_args)
        pin = artifact(PRIVATE, owner, candidate, 'api_recovery', self.subject)
        raw = private_bytes(PRIVATE / 'proof-api_recovery.json')
        require(sha(raw) == pin, 'Recovery proof changed.')
        self.proof = json.loads(raw)['evidence']
        baseline = self.observed if self.paired_live else partial
        require(self.proof['state_sha256'] == baseline['state_sha256'], 'Wrong failed state.')
        if self.verify:
            require(all(self.proof[k + '_sha256'] == baseline[k]['app_sha256'] for k in KINDS)
                    and timestamp(baseline['observed_at']) <= timestamp(self.proof['observed_at'])
                    and self.proof['exclusive_writer'] is True and self.proof['state_retained'] is True,
                    'Wrong recovered app or state evidence.')
            return
        if self.create:
            require(self.proof['web_sha256'] == baseline['web']['app_sha256'], 'Wrong post-conflict web.')
        if self.pair:
            require(self.proof.get('both_operators_verified') is True
                    and self.proof.get('web_login_verified') is True, 'Missing dual operator or login evidence.')
        elif transition:
            require(self.proof.get('web_denied_before_rotation') is True
                    and self.proof.get('operator_verified') is True, 'Missing prior denial or operator evidence.')
        else:
            require(self.proof['web_login_verified'] is True, 'Missing web login evidence.')
        require(all(self.proof[k] is True for k in (
            'exclusive_writer', 'state_retained', 'no_dependencies', 'no_traffic_or_replicas',
            'environment_ready', 'quota_verified', 'pull_verified',
        )), 'Missing recovery prerequisites.')

    def fresh(self):
        age = datetime.now(timezone.utc) - timestamp(self.proof['observed_at'])
        require(timedelta() <= age <= timedelta(minutes=30), 'Stale recovery evidence.')

    def state(self):
        backend = self.owner.backend
        args = ['-c', 'application', '-n', 'production.tfstate', '--auth-mode', 'login',
                '--subscription', backend['subscription_id'], '--account-name', backend['storage_account']]
        blob = azure('storage', 'blob', 'show', *args)
        props = blob['properties']
        require(props['lease']['status'] == 'unlocked' and props['lease']['state'] == 'available'
                and not blob.get('metadata'), 'Application state locked.')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'state'
            azure('storage', 'blob', 'download', *args, '--file', str(path), '--no-progress',
                  '--if-match', props['etag'])
            raw = path.read_bytes()
        state = json.loads(raw)
        serial = 5 if self.verify else (4 if self.create else 3)
        require(sha(raw) == self.proof['state_sha256'] and state['serial'] == serial
                and (not self.paired_live or state['lineage'] == self.observed['lineage'])
                and len(state['resources']) == 1, 'Changed application baseline.')
        resource = state['resources'][0]
        kinds = ('web',) if self.create else KINDS
        rows = resource['instances']
        require(resource['type'] == 'azapi_resource' and resource['name'] == 'app'
                and resource['mode'] == 'managed' and 'module' not in resource
                and len(rows) == len(kinds) and {r['index_key'] for r in rows} == set(kinds),
                'Unexpected application state.')
        for row in rows:
            kind = row['index_key']
            require('deposed' not in row and row.get('status', 'normal') == ('tainted' if kind == 'api' and not self.verify else 'normal')
                    and row['attributes']['id'].lower() == _resource_id(self.owner.policy, 'app', kind).lower(),
                    'Unexpected taint or state ID.')

    def preflight(self):
        self.fresh()
        live_permit = self.permit
        if self.previous:
            self.owner.confirm('read production Storage firewall for operator transition', self.subject)
            verify_firewall(self.owner)
            if not self.paired_live:
                live_permit = dict(self.permit, allowed_ips=[self.previous])
        self.owner.confirm('read recovery state, apps and revisions', self.subject)
        self.state()
        if self.verify:
            self.recheck_result()
        if self.create:
            _, binding = creation_baseline(*self.baseline_args)
            require(binding == self.subject['creation'] and not any(
                (PRIVATE / name).exists() for name in ('recovery-returned.json', 'creation-attempt.json',
                                                       'creation-returned.json', 'applied-restricted.json')
            ), 'Changed or consumed creation evidence.')
            verify_absence(self.owner.policy)
        for kind in (('web',) if self.create else KINDS):
            target = _resource_id(self.owner.policy, 'app', kind)

            def read(suffix):
                return azure('rest', '--method', 'get', '--subscription', self.owner.policy['subscription_id'],
                             '--url', 'https://management.azure.com' + target + suffix + '?api-version=2025-01-01')

            app = read('')
            revisions = read('/revisions')
            require(not revisions.get('nextLink'), 'Incomplete revision list.')
            require(digest(app) == self.proof[kind + '_sha256'], 'Live application changed.')
            check_app(app, kind, self.owner.policy, live_permit, live=True)
            props = app['properties']
            ingress = props['configuration']['ingress']
            if self.paired_live:
                require(ingress['ipSecurityRestrictions'] == operator_pair(self.permit['allowed_ips']),
                        'Unexpected live operator rules.')
            elif self.previous:
                require(ingress['ipSecurityRestrictions'][0].get('name') == 'operator-0',
                        'Unexpected live operator rule.')
            if kind == 'api' and not self.verify:
                require(props['provisioningState'] == 'Failed' and revisions['value'] == []
                        and not props.get('latestReadyRevisionName') and not props.get('latestRevisionFqdn')
                        and not ingress.get('fqdn'), 'API may be serving.')
            else:
                ready = props['latestReadyRevisionName']
                traffic = ingress['traffic']
                require(props['provisioningState'] == 'Succeeded' and ingress['fqdn']
                        and ready == app['name'] + '--r001' == props['latestRevisionName']
                        and len(revisions['value']) == 1 and revisions['value'][0]['name'] == ready
                        and revisions['value'][0]['properties']['healthState'] == 'Healthy'
                        and revisions['value'][0]['properties']['active'] is True
                        and len(traffic) == 1 and traffic[0]['weight'] == 100
                        and (traffic[0].get('latestRevision') is True or traffic[0].get('revisionName') == ready)
                        and traffic[0].get('revisionName', ready) == ready, f'{kind.title()} baseline changed.')
        self.fresh()

    def recheck_result(self):
        _, binding = recovered_baseline(*self.baseline_args)
        require(binding == self.subject['recovered']
                and not (PRIVATE / 'applied-restricted.json').exists()
                and not (PRIVATE / 'recovery-returned.json').exists()
                and self.owner.binding == digest(load_private(PRIVATE / 'release-review.json'))
                and digest(load_private(PRIVATE / 'backend.json')) == self.owner.review['backend_sha256']
                and sha(private_bytes(PRIVATE / 'proof-api_recovery.json')) == self.owner.review['api_recovery']
                and digest(load_private(PRIVATE / 'inputs-restricted.json')) == self.permit['inputs_sha256'],
                'Recovered pair evidence changed.')

    def prepare(self, root):
        self.preflight()
        render(root / 'main.tf', create=self.create, verify=self.verify)

    def finish(self, observed, plan, checksum, action, call):
        if self.verify:
            require(action == 'plan' and sha(plan.read_bytes()) == checksum, 'Verification is plan only.')
            self.fresh()
            self.recheck_result()
            changes = inspect_recovered(observed, self.owner.policy, self.permit)
            print('Verified recovered pair, no changes. SHA-256:', changes)
            print('Saved plan SHA-256:', checksum)
            return
        changes = inspect_recovery(observed, self.owner.policy, self.permit, previous=self.previous, create=self.create)
        print('Recovery resource changes SHA-256:', changes)
        print('Saved plan SHA-256:', checksum)
        if action == 'plan':
            return
        require(action == 'apply' and changes == self.proof['changes_sha256'], 'Unreviewed recovery plan.')
        attempt = dict(review=self.owner.binding, target=self.target, plan=checksum, changes=changes)
        if self.previous:
            attempt['operator_transition'] = self.subject['operator_transition']
            if self.create:
                attempt['creation'] = self.subject['creation']
            elif self.pair:
                self.owner.confirm('retain operator-0 and add operator-1 on web and API', attempt)
            else:
                self.owner.confirm('replace the sole web and API operator /32 in the recovery plan', attempt)
        operation = 'create missing API only, preserve web ' if self.create else 'delete failed API and recreate '
        self.owner.confirm(operation + self.target + ' (may remain unavailable)', attempt)
        self.owner.confirm('apply saved API recovery plan ' + checksum, attempt, paid=True)
        self.preflight()
        if self.previous:
            require(digest(load_private(PRIVATE / 'backend.json')) == self.owner.review['backend_sha256'],
                    'Backend changed during operator transition.')
        require(self.owner.binding == digest(load_private(PRIVATE / 'release-review.json'))
                and sha(private_bytes(PRIVATE / 'proof-api_recovery.json')) == self.owner.review['api_recovery']
                and digest(load_private(PRIVATE / 'inputs-restricted.json')) == self.permit['inputs_sha256'],
                'Recovery approval or inputs changed.')
        require(sha(plan.read_bytes()) == checksum, 'Saved recovery plan changed.')
        prefix = 'creation' if self.create else 'recovery'
        save_private(PRIVATE / f'{prefix}-attempt.json', dict(attempt, started=datetime.now(timezone.utc).isoformat()))
        call('apply', '-input=false', '-lock-timeout=60s', str(plan))
        save_private(PRIVATE / f'{prefix}-returned.json', dict(attempt, ended=datetime.now(timezone.utc).isoformat()))
