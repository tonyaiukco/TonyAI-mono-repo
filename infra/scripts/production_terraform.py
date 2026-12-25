"""Staged manual release. Only the verified owner command enters this module."""

import hashlib
import ipaddress
import json
import os
import re
import shutil
import subprocess
import tempfile
from copy import deepcopy
from pathlib import Path

from foundation_contract import _validate_config
from hosted_target import production_target
from pooler import SafeFailure
from production_authority import (
    DIGEST,
    SHA,
    VERSION,
    azure,
    canonical,
    check_shell,
    check_target,
    digest,
    require,
    save_private,
)
from terraform_run import ROOT, _validate_application

STAGES = {
    'foundation': ('runtime', 'mail', 'certificates', 'monitored', 'availability'),
    'application': ('restricted', 'bind', 'tls', 'open'),
}
HOSTS = {'web': 'app.tonyai.io', 'api': 'api.tonyai.io'}
PATTERNS = {
    'source_sha': SHA,
    'web_digest': DIGEST,
    'api_digest': DIGEST,
    'database_secret_version': VERSION,
    'backend_secret_version': VERSION,
}
CONFIG_FILES = (
    'hosted-qa-exception.json',
    'deployment-policy.json',
    'public-hosts.json',
    'runtime-limits.json',
)


def check_sender(domain):
    require(
        isinstance(domain, str)
        and domain not in ('qa.tonyai.io', *HOSTS.values())
        and re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.]tonyai[.]io', domain),
        'Use an isolated reviewed production sending subdomain.',
    )


def check_mail(mail):
    """Production sends only through its own ACS identity, from its own sending subdomain."""
    require(
        mail
        and mail['host'] == 'smtp.azurecomm.net'
        and mail['port'] == 587
        and mail['secure'] is False
        and mail['user'] == 'tonyaiprod-production-smtp'
        and re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?', mail['from'].split('@')[0]),
        'Bound endpoints require verified production ACS mail via STARTTLS.',
    )
    check_sender(mail['from'].split('@')[1])


def check_foundation(config, permit):
    stage = permit['stage']
    hosts = config.get('public_hosts') or {}
    certificates, monitored = (
        stage in ('certificates', 'monitored', 'availability'),
        stage in ('monitored', 'availability'),
    )
    require(
        config['owner_object_id'] == permit['owner_object_id']
        and config['release_sha'] == permit['source_sha']
        and config.get('deployer_object_id', '') == ''
        and not config.get('apps_ready')
        and not config.get('registration_secret_ready')
        and config.get('runtime_secrets_ready')
        and config.get('smtp_secret_ready', False) is certificates
        and hosts.get('certificates', False) is certificates
        and hosts.get('monitored', False) is monitored
        and config.get('availability_tests', False) is (stage == 'availability'),
        'Unexpected grants, certificate or monitoring stage.',
    )
    _validate_config(config)
    email = config.get('email')
    if stage == 'runtime':
        require(email is None, 'Runtime grant stage cannot create mail services.')
    else:
        require(
            email
            and email.get('custom_domain_verified', False) is certificates
            and email['client_id'] != email['principal_id'],
            'Mail verification and separate SMTP identity required.',
        )
        check_sender(email.get('custom_domain'))
    monitor = config.get('monitoring')
    if monitored:
        require(
            monitor
            and monitor['supabase_project_ref'] == permit['project_ref']
            and all(
                monitor[k] == permit[k]
                for k in ('api_digest', 'database_secret_version', 'backend_secret_version')
            ),
            'Monitoring must use the exact approved production API and vault references.',
        )
    else:
        require(monitor is None, 'Monitoring is a separate paid stage.')


def check_application(foundation, release, permit):
    _validate_application(foundation, release)
    hosts = foundation.get('public_hosts')
    stage = permit['stage']
    tls = stage in ('tls', 'open')
    require(
        foundation['default_domain'] == permit['default_domain']
        and release['supabase_project_ref'] == permit['project_ref']
        and all(release[k] == permit[k] for k in PATTERNS)
        and 'registration' not in release
        and (stage == 'open' or release['storage_cleanup_hold'])
        and (
            (hosts is None and stage == 'restricted')
            or (hosts and stage != 'restricted' and hosts['bound'] is tls)
        ),
        'Release or application stage differs from the approved candidate.',
    )
    if tls:
        check_mail(release.get('mail'))
    else:
        require('mail' not in release, 'No mail before both production hosts are bound.')


def validate(lane, backend, inputs, action, authorization, owner):
    check_shell(os.environ)
    require(
        owner.verified and lane in STAGES and action in ('plan', 'apply'),
        'Only the verified manual release can plan or apply.',
    )
    policy = production_target()
    check_target(policy, backend, owner.journal, owner.review)
    require(
        policy == owner.policy and backend == owner.backend and owner.binding == digest(owner.review),
        'Target changed since verification.',
    )
    permit = dict(authorization)
    require(
        set(permit) - {'monitor_cidrs'}
        == set(PATTERNS)
        | {'owner_object_id', 'project_ref', 'stage', 'default_domain', 'inputs_sha256', 'operator_cidr'}
        and permit['owner_object_id'] == policy['owner_object_id']
        and permit['project_ref'] == owner.ref == owner.journal['project_ref']
        and permit['default_domain'] == owner.review['default_domain']
        and permit['stage'] in STAGES[lane]
        and permit['inputs_sha256'] == digest(inputs)
        and permit['backend_secret_version'] == owner.journal['versions']['backend_secret_version']
        and permit['database_secret_version'] == owner.review.get('database_secret_version')
        and permit['database_secret_version'] != owner.journal['versions']['direct_url_version']
        and all(
            isinstance(permit[k], str) and re.fullmatch(pattern, permit[k]) for k, pattern in PATTERNS.items()
        ),
        'Approval does not match this production stage, input or version.',
    )
    require(
        set(inputs) == ({'config'} if lane == 'foundation' else {'foundation', 'release'}),
        'Unexpected root input.',
    )
    target = inputs['config' if lane == 'foundation' else 'foundation']
    hosts = target.get('public_hosts')
    require(
        all(
            target.get(key) == policy[key]
            for key in (
                'subscription_id',
                'tenant_id',
                'environment',
                'resource_group',
                'prefix',
                'registry_name',
                'vault_name',
            )
        )
        and (hosts is None or all(hosts.get(kind) == value for kind, value in HOSTS.items())),
        'Wrong production target or domain pair.',
    )
    extra = permit.pop('monitor_cidrs', [])
    require(
        isinstance(extra, list) and (not extra or permit['stage'] in ('bind', 'tls')),
        'Additional issuer or monitor addresses require a restricted endpoint stage.',
    )
    addresses = [permit.pop('operator_cidr'), *extra]
    for address in addresses:
        try:
            network = ipaddress.IPv4Network(address)
        except (ValueError, TypeError):
            network = None
        require(
            network
            and network.is_global
            and network.prefixlen == 32
            and not network.is_multicast
            and str(network) == address,
            'Only reviewed public IPv4 /32 addresses may reach restricted ingress.',
        )
    require(len(set(addresses)) == len(addresses), 'Duplicate ingress rule.')
    if lane == 'foundation':
        check_foundation(target, permit)
    else:
        check_application(target, inputs['release'], permit)
    return dict(permit, lane=lane, allowed_ips=addresses)


def isolated_root(directory, lane, policy, inputs, permit):
    """No ambient tfvars, overrides, local state, hooks, provider configuration or live credentials."""
    root = directory / 'terraform' / lane
    root.mkdir(parents=True)
    source = ROOT / 'infra' / 'terraform' / lane
    expected = {'variables.tf', 'main.tf', 'versions.tf', 'hosted-target.tf', 'production.tf'}
    if lane == 'foundation':
        expected.update(
            ('access.tf', 'availability.tf', 'email.tf', 'monitoring.tf', 'outputs.tf', 'public-hosts.tf')
        )
    require(
        {f.name for f in source.glob('*.tf')} == expected and not any(source.glob('*.tf.json')),
        'Unreviewed Terraform module files.',
    )
    for name in expected | {'.terraform.lock.hcl'}:
        require(not (source / name).is_symlink(), 'Unexpected module symlink.')
        shutil.copyfile(source / name, root / name)
    if lane == 'foundation' and permit['stage'] in ('monitored', 'availability'):
        from production_monitoring import render

        render(root / 'monitoring.tf')
    config = directory / 'config'
    config.mkdir()
    for name in CONFIG_FILES:
        shutil.copyfile(ROOT / 'infra' / 'config' / name, config / name)
    save_private(config / 'hosted-production.local.json', policy)
    save_private(directory / 'production-permit.json', permit)
    save_private(root / 'release-inputs.json', inputs)
    return root


def _resource_id(policy, resource, kind):
    parent = (
        '/subscriptions/'
        + policy['subscription_id']
        + '/resourceGroups/'
        + policy['resource_group']
        + '/providers/Microsoft.App/'
    )
    stem = 'tonyaiprod-production-'
    if resource == 'certificate':
        return parent + 'managedEnvironments/' + stem + 'env/managedCertificates/' + stem + kind + '-cert'
    return parent + 'containerApps/' + stem + kind


def verify_certificates(owner):
    """No stage receipt until both production subjects independently pass ARM readback."""
    for kind, host in HOSTS.items():
        resource_id = _resource_id(owner.policy, 'certificate', kind)
        owner.confirm('read issued production certificate for ' + host, resource_id)
        row = azure(
            'rest',
            '--method',
            'get',
            '--subscription',
            owner.policy['subscription_id'],
            '--url',
            'https://management.azure.com' + resource_id + '?api-version=2025-01-01',
        )
        props = row.get('properties') or {}
        require(
            str(row.get('id')).lower() == resource_id.lower()
            and props.get('subjectName') == host
            and props.get('domainControlValidation') == 'TXT'
            and props.get('provisioningState') == 'Succeeded',
            'Both production TXT certificates must be Succeeded on the expected hosts.',
        )


def _allowed_output_drift(item, stage, policy):
    """Only a known server-generated leaf may differ, never the resource or its desired inputs."""
    name = item.get('name')
    kind = item.get('index')
    change = item.get('change') or {}
    if (
        name not in ('app', 'certificate')
        or kind not in HOSTS
        or stage not in STAGES['application' if name == 'app' else 'foundation']
        or item.get('type') != 'azapi_resource'
        or item.get('mode') != 'managed'
        or item.get('address') != f'azapi_resource.{name}["{kind}"]'
        or item.get('previous_address')
        or item.get('module_address')
        or change.get('actions') != ['update']
        or change.get('importing') is not None
    ):
        return False
    leaf = 'latestReadyRevisionName' if name == 'app' else 'validationToken'
    clean = []
    values = []
    for side in ('before', 'after'):
        row = change.get(side)
        if (
            not isinstance(row, dict)
            or str(row.get('id')).lower() != _resource_id(policy, name, kind).lower()
        ):
            return False
        row = row.copy()
        output = row.pop('output', None)
        if output is not None and not isinstance(output, dict):
            return False
        output = dict(output or {})
        props = output.pop('properties', {})
        if not isinstance(props, dict):
            return False
        props = props.copy()
        value = props.pop(leaf, None)
        if value is not None and not isinstance(value, str):
            return False
        values.append(value)
        clean.append(canonical([row, output, props]))
    return clean[0] == clean[1] and values[0] != values[1]


def _paired_app_refresh(plan, stage, policy):
    """Match the two ACA refreshes against the exact starting point of each update."""
    from production_recovery import known

    drift = plan['resource_drift']
    updates = plan['resource_changes']
    if stage not in ('tls', 'open') or plan.get('action_invocations') or plan.get('output_changes'):
        return False
    for rows in (drift, updates):
        if len(rows) != 2 or {row.get('index') for row in rows} != set(HOSTS):
            return False
        for row in rows:
            kind = row['index']
            change = row['change']
            target = _resource_id(policy, 'app', kind).lower()
            if not (
                row.get('address') == f'azapi_resource.app["{kind}"]'
                and row.get('name') == 'app' and row.get('type') == 'azapi_resource'
                and row.get('mode') == 'managed'
                and row.get('provider_name') == 'registry.terraform.io/azure/azapi'
                and not any(k in row for k in ('previous_address', 'module_address', 'deposed', 'action_reason'))
                and change.get('actions') == ['update'] and 'importing' not in change
                and all(str((change.get(side) or {}).get('id')).lower() == target for side in ('before', 'after'))
            ):
                return False
    for item in drift:
        change = item['change']
        planned = next(row['change'] for row in updates if row['index'] == item['index'])
        if not (
            known(change.get('after_unknown', {}))
            and known({k: v for k, v in planned.get('after_unknown', {}).items() if k != 'output'})
            and canonical(change['after']) == canonical(planned['before'])
        ):
            return False
        expected = deepcopy(change['before'])
        props = expected['body']['properties']
        desired = planned['after']['body']['properties']
        ingress = props['configuration']['ingress']
        containers = props['template']['containers']
        planned_containers = desired['template']['containers']
        if len(containers) != 1 or len(planned_containers) != 1:
            return False
        probes = containers[0]['probes']
        if not (
            ingress['transport'] == desired['configuration']['ingress']['transport'] == 'auto'
            and [probe['type'] for probe in probes] == ['Startup', 'Liveness', 'Readiness']
            and canonical(probes) == canonical(planned_containers[0]['probes'])
        ):
            return False
        # Move the complete probe. Nested settings and all other inputs must match byte for byte.
        ingress['transport'] = 'Auto'
        probes.append(probes.pop(0))
        if canonical(expected) != canonical(change['after']):
            normalized = dict(item, change=dict(change, before=expected))
            if not _allowed_output_drift(normalized, stage, policy):
                return False
    return True


def _diagnostics_location_backfill(item, policy):
    """Azure now reports the region of the existing production log setting."""
    parent = (
        f'/subscriptions/{policy["subscription_id"]}/resourceGroups/{policy["resource_group"]}'
        '/providers/Microsoft.App/managedEnvironments/tonyaiprod-production-env'
    )
    change = item.get('change') or {}
    before = change.get('before')
    return (
        item.get('address') == 'azapi_resource.diagnostics'
        and item.get('mode') == 'managed'
        and item.get('type') == 'azapi_resource'
        and item.get('name') == 'diagnostics'
        and all(item.get(key) is None for key in ('index', 'module_address', 'previous_address'))
        and change.get('actions') == ['update']
        and change.get('importing') is None
        and isinstance(before, dict)
        and before.get('id') == parent + '/providers/Microsoft.Insights/diagnosticSettings/container-logs'
        and before.get('parent_id') == parent
        and before.get('type') == 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview'
        and before.get('name') == 'container-logs'
        and 'location' in before
        and before['location'] is None
        and policy.get('location') == 'swedencentral'
        and canonical(change.get('after')) == canonical(dict(before, location=policy['location']))
    )


def inspect_plan(plan, stage, policy, *, recovered_bind=None, monitoring_repair=None):
    """Only additions explicitly scoped to this stage, no imports, destroys or replacements."""
    if monitoring_repair is not None:
        from production_monitoring import check_repair

        require(stage == 'monitored', 'Monitoring repair requires the monitored stage.')
        check_repair(plan, policy, monitoring_repair)
    if recovered_bind is not None:
        from production_recovery import inspect_bind

        require(stage == 'bind', 'Recovered bindings require the bind stage.')
        inspect_bind(plan, policy, recovered_bind)
    drift = plan.get('resource_drift', [])
    require(
        plan.get('complete') is True
        and not plan.get('errored')
        and not plan.get('deferred_changes')
        and isinstance(drift, list)
        and (
            recovered_bind is not None or not drift
            or (stage == 'runtime' and len(drift) == 1 and _diagnostics_location_backfill(drift[0], policy))
            or (stage != 'runtime' and all(_allowed_output_drift(item, stage, policy) for item in drift))
            or _paired_app_refresh(plan, stage, policy)
        ),
        'Incomplete Terraform plan or provider drift. Reconcile first.',
    )
    allowed = {
        'runtime': {'grant'},
        'mail': {
            'email',
            'email_domain',
            'email_custom_domain',
            'communication',
            'smtp_username',
            'smtp_role',
            'smtp_grant',
        },
        'certificates': {'certificate', 'sender', 'grant', 'communication'},
        'monitored': {
            'operator',
            'storage_verify',
            'storage_verify_alert',
            'api_metric_alert',
        },
        'availability': {
            'insights',
            'availability_test',
            'availability_alert',
        },
    }
    group = (
        '/subscriptions/' + policy['subscription_id'] + '/resourceGroups/' + policy['resource_group']
    ).lower()
    for item in plan['resource_changes']:
        change = item['change']
        actions = change['actions']
        require(
            not change.get('importing')
            and not item.get('previous_address')
            and item['type'] == 'azapi_resource'
            and actions in (['no-op'], ['create'], ['update']),
            'Unapproved resource action, import or replacement.',
        )
        if change.get('before') is not None:
            previous = change['before']['id'].lower()
            require(
                previous == group or previous.startswith(group + '/'),
                'Existing state contains a resource outside the production group.',
            )
        if actions == ['no-op']:
            continue
        name = item['name']
        if name == 'group':
            before, after = change['before'], change['after']
            require(
                stage == 'runtime'
                and actions == ['update']
                and {k: v for k, v in before.items() if k not in ('tags', 'output')}
                == {k: v for k, v in after.items() if k not in ('tags', 'output')}
                and dict(before['tags'], releaseSha=after['tags']['releaseSha']) == after['tags'],
                'Only the release SHA tag may change on the production group.',
            )
        elif stage in STAGES['application']:
            require(
                name == 'app'
                and item['index'] in ('api', 'web')
                and (stage == 'restricted' or actions == ['update']),
                'Unexpected application resource or missing prior stage.',
            )
        elif name == 'grant':
            grants = {
                'runtime': {'secret-database-url', 'secret-supabase-service-role-key'},
                'certificates': {'secret-smtp-password'},
            }
            require(
                actions == ['create'] and item['index'] in grants.get(stage, set()),
                'Unexpected role assignment.',
            )
        else:
            require(
                name in allowed[stage]
                and (
                    actions == ['create']
                    or (name == 'communication' and stage == 'certificates')
                    or (name == 'storage_verify' and stage == 'monitored')
                    or (name == 'storage_verify_alert' and monitoring_repair is not None)
                ),
                'Unexpected foundation change for this stage.',
            )


def verify_changed_tokens(owner, plan):
    for item in plan.get('resource_drift', []):
        if item['name'] != 'certificate':
            continue
        host = '_dnsauth.' + HOSTS[item['index']]
        print(
            'Certificate validation token changed for '
            + host
            + '. Verify authoritative TXT before proceeding.'
        )
        token = (item['change']['after'].get('output') or {}).get('properties', {}).get('validationToken')
        servers = owner.review.get('dns_authorities')
        require(
            isinstance(token, str)
            and re.fullmatch('[a-zA-Z0-9_=-]+', token)
            and isinstance(servers, list)
            and servers,
            'Missing changed token or reviewed DNS authorities.',
        )
        for server in servers:
            require(
                isinstance(server, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.-]*', server),
                'Invalid DNS authority.',
            )
            owner.confirm('read fresh authoritative TXT for ' + host, [server, digest(token)])
            with tempfile.TemporaryDirectory() as home:
                try:
                    result = subprocess.run(
                        [
                            'dig',
                            '@' + server,
                            host + '.',
                            'TXT',
                            '+norecurse',
                            '+noall',
                            '+comments',
                            '+answer',
                            '+tries=1',
                            '+time=5',
                        ],
                        env={'HOME': home, 'PATH': os.defpath, 'LC_ALL': 'C'},
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=False,
                    )
                except subprocess.TimeoutExpired:
                    raise SafeFailure('Authoritative _dnsauth TXT lookup timed out.') from None
            lines = result.stdout.splitlines()
            records = [line for line in lines if line and not line.startswith(';')]
            answers = [line.split() for line in records]
            headers = [line for line in lines if line.startswith(';; ->>HEADER')]
            flags = [line for line in lines if line.startswith(';; flags:')]
            header = re.fullmatch(
                r';; ->>HEADER<<- opcode: QUERY, status: (\w+), id: [0-9]+', headers[0]
            ) if headers else None
            counts = re.fullmatch(
                r';; flags: ([a-z ]+);\s+QUERY: (\d+), ANSWER: (\d+), AUTHORITY: \d+, ADDITIONAL: \d+',
                flags[0],
            ) if flags else None
            bits = counts[1].split() if counts else []
            require(
                result.returncode == 0
                and len(headers) == 1 and header and header[1] == 'NOERROR'
                and len(flags) == 1 and counts
                and 'qr' in bits
                and 'aa' in bits
                and 'tc' not in bits
                and counts[2] == '1'
                and counts[3] == '1'
                and len(answers) == 1
                and lines.index(headers[0]) < lines.index(flags[0]) < lines.index(records[0])
                and len(answers[0]) == 5
                and answers[0][0].lower() == host + '.'
                and re.fullmatch('[0-9]+', answers[0][1])
                and answers[0][2] == 'IN'
                and answers[0][3] == 'TXT'
                and answers[0][4] == '"' + token + '"',
                'Fresh authoritative _dnsauth TXT mismatch.',
            )


def invoke(lane, backend, inputs, action, authorization, *, owner, recovery=None):
    """No standalone CLI or automated apply. Bind each owner confirmation to this exact snapshot."""
    inputs = json.loads(canonical(inputs))
    permit = validate(lane, backend, inputs, action, authorization, owner)
    recovered_bind = 'bind_recovery_sha256' in owner.review
    if recovered_bind:
        require(recovery is None and lane == 'application' and permit['stage'] == 'bind'
                and inputs['release']['release_id'] == 'r002', 'Invalid recovered binding scope.')
    if recovery is not None:
        from production_recovery import Recovery

        session = Recovery(owner, recovery, permit, inputs)
        permit = session.permit
    with tempfile.TemporaryDirectory(prefix='tonyai-release-') as directory:
        root = isolated_root(Path(directory), lane, owner.policy, inputs, permit)
        if recovery is not None:
            session.prepare(root)
        elif recovered_bind:
            from production_recovery import render

            render(root / 'main.tf', verify=True)
        env = {k: os.environ[k] for k in ('PATH', 'HOME', 'TMPDIR', 'LANG') if k in os.environ}
        env.update(
            ARM_SUBSCRIPTION_ID=backend['subscription_id'],
            ARM_TENANT_ID=backend['tenant_id'],
            CHECKPOINT_DISABLE='1',
            TF_CLI_CONFIG_FILE=str(root / 'empty.tfrc'),
        )
        (root / 'empty.tfrc').touch()

        def call(*args, capture=False):
            result = subprocess.run(
                ['terraform', '-chdir=' + str(root), *args], env=env, capture_output=capture, check=False
            )
            require(
                result.returncode == 0,
                'Terraform failed. Stop and review before a separately approved retry.',
            )
            return result.stdout

        scope = 'production ' + lane + ' ' + permit['stage']
        if recovery is not None:
            scope += ' API recovery'
        owner.confirm('init ' + scope, permit)
        call(
            'init',
            '-reconfigure',
            '-input=false',
            '-lockfile=readonly',
            '-backend-config=use_azuread_auth=true',
            '-backend-config=tenant_id=' + backend['tenant_id'],
            '-backend-config=subscription_id=' + backend['subscription_id'],
            '-backend-config=storage_account_name=' + backend['storage_account'],
            '-backend-config=container_name=' + lane,
            '-backend-config=key=production.tfstate',
        )
        owner.confirm('plan ' + scope, permit)
        plan = root / 'release.tfplan'
        call(
            'plan', '-input=false', '-lock-timeout=60s', '-var-file=release-inputs.json', '-out=' + str(plan)
        )
        checksum = hashlib.sha256(plan.read_bytes()).hexdigest()
        observed = json.loads(call('show', '-json', str(plan), capture=True))
        if recovery is not None:
            return session.finish(observed, plan, checksum, action, call)
        if 'monitoring_repair_sha256' in owner.review:
            inspect_plan(observed, permit['stage'], owner.policy, monitoring_repair=permit)
        else:
            inspect_plan(observed, permit['stage'], owner.policy, recovered_bind=permit if recovered_bind else None)
        verify_changed_tokens(owner, observed)
        if action == 'apply':
            owner.confirm('apply saved plan ' + scope, [permit, checksum], paid=True)
            require(checksum == hashlib.sha256(plan.read_bytes()).hexdigest(), 'Saved plan changed.')
            call('apply', '-input=false', '-lock-timeout=60s', str(plan))
