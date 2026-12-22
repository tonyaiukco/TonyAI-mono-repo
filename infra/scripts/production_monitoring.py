"""Repair the partial production monitoring stage without changing the sealed Terraform tree."""

import hashlib
from copy import deepcopy

from production_authority import canonical, require
from production_recovery import known

TEMPLATE = '7c94dd04b59c78c387e1d69bd147cc16905aee7ab553a43c16366845a8d0b002'
JOB = 'tonyaiprod-production-verify'
ALERT = 'tonyaiprod-production-storage-verify'


def render(path):
    """Only the private production copy. The existing alert keeps its ARM identity."""
    source = path.read_bytes()
    require(hashlib.sha256(source).hexdigest() == TEMPLATE, 'Unexpected monitoring template.')
    old = b'"${local.stem}-storage-verify"'
    new = b'"${local.stem}-verify"'
    # The two resource names surround the operator block. Only shorten the first.
    source = source.replace(old, new, 1).replace(b'JobName startswith ' + old, b'JobName startswith ' + new)
    path.write_bytes(source)


def check_job(after, policy, permit, group):
    registry = policy['registry_name'] + '.azurecr.io'
    vault = 'https://' + policy['vault_name'] + '.vault.azure.net/secrets/'
    api = group + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/tonyaiprod-production-api'
    environment = group + '/providers/Microsoft.App/managedEnvironments/tonyaiprod-production-env'
    identity, = after['identity']
    require(
        after['name'] == JOB and after['type'] == 'Microsoft.App/jobs@2025-01-01'
        and after['location'] == policy['location'] and identity['type'] == 'UserAssigned'
        and [v.lower() for v in identity['identity_ids']] == [api.lower()],
        'Unexpected verification identity or target.',
    )
    props = deepcopy(after['body']['properties'])
    config = props['configuration']
    # ARM resource identifiers are case-insensitive. Keep URLs and digests exact.
    props['environmentId'] = props['environmentId'].lower()
    for entry in config['registries'] + config['secrets']:
        entry['identity'] = entry['identity'].lower()
    secrets = [
        dict(name=name, keyVaultUrl=vault + name + '/' + permit[key], identity=api.lower())
        for name, key in [('database-url', 'database_secret_version'), ('supabase-service-role-key', 'backend_secret_version')]
    ]
    container = dict(
        name='verify', image=registry + '/tonyai/api@' + permit['api_digest'],
        command=['node', 'dist/health-storage-verify.cli.js'], resources=dict(cpu=0.5, memory='1Gi'),
        env=[
            dict(name='DATABASE_URL', secretRef='database-url'),
            dict(name='SUPABASE_SERVICE_ROLE_KEY', secretRef='supabase-service-role-key'),
            dict(name='SUPABASE_URL', value='https://' + permit['project_ref'] + '.supabase.co'),
            dict(name='STORAGE_CLEANUP_HOLD', value='1'),
            dict(name='NODE_ENV', value='production'),
        ],
    )
    expected = dict(
        environmentId=environment.lower(), workloadProfileName='Consumption',
        configuration=dict(
            triggerType='Schedule', replicaTimeout=960, replicaRetryLimit=0,
            scheduleTriggerConfig=dict(cronExpression='0 2 * * *', parallelism=1, replicaCompletionCount=1),
            registries=[dict(server=registry, identity=api.lower())], secrets=secrets,
        ),
        template=dict(containers=[container]),
    )
    require(set(after['body']) == {'properties'} and canonical(props) == canonical(expected),
            'Unexpected verification job.')


def check_repair(plan, policy, permit):
    """Only the missing job and one KQL substitution on the existing alert."""
    group = '/subscriptions/' + policy['subscription_id'] + '/resourceGroups/' + policy['resource_group']
    alert_id = group + '/providers/Microsoft.Insights/scheduledQueryRules/' + ALERT
    require(
        permit['stage'] == 'monitored' and plan.get('applyable') is True and not plan.get('action_invocations')
        and all(v['actions'] == ['no-op'] for v in plan.get('output_changes', {}).values()),
        'Unexpected monitoring plan.',
    )
    expected = {'storage_verify': ['create'], 'storage_verify_alert': ['update']}
    for item in plan['resource_changes']:
        change = item['change']
        if change['actions'] == ['no-op']:
            continue
        name = item['name']
        require(
            name in expected and change['actions'] == expected[name]
            and item.get('mode') == 'managed' and item.get('provider_name') == 'registry.terraform.io/azure/azapi'
            and not any(k in item for k in ('deposed', 'previous_address', 'action_reason'))
            and 'importing' not in change
            and item.get('index') == 'enabled' and not item.get('module_address')
            and item.get('address') == f'azapi_resource.{name}["enabled"]',
            'Unexpected monitoring repair action.',
        )
        del expected[name]
        after = change['after']
        mask = change['after_unknown']
        require(after['parent_id'].lower() == group.lower(), 'Unexpected monitoring parent.')
        if name == 'storage_verify':
            require(change.get('before') is None and mask.get('id') is True and 'id' not in after,
                    'Expected a new verification job.')
            for key, value in mask.items():
                if key == 'identity' and not known(value):
                    require(len(value) == 1 and known({k: v for k, v in value[0].items()
                                                      if k not in ('principal_id', 'tenant_id')}),
                            'Unknown job identity.')
                elif key not in ('id', 'output'):
                    require(known(value), 'Unknown job setting.')
            check_job(after, policy, permit, group)
            continue
        require(known({k: v for k, v in mask.items() if k != 'output'}), 'Unknown alert setting.')
        before = deepcopy(change['before'])
        require(
            before['id'].lower() == alert_id.lower() and before['name'] == ALERT
            and before['type'] == 'Microsoft.Insights/scheduledQueryRules@2023-12-01',
            'Unexpected storage alert.',
        )
        criterion, = before['body']['properties']['criteria']['allOf']
        old = f'JobName startswith "{ALERT}"'
        require(criterion['query'].count(old) == 1, 'Unexpected storage filter.')
        criterion['query'] = criterion['query'].replace(old, f'JobName startswith "{JOB}"')
        # AzAPI recomputes its read-only response on an in-place update.
        if mask.get('output') is True and 'output' not in after:
            before.pop('output', None)
        else:
            require(known(mask), 'Unknown alert output.')
        require(canonical(before) == canonical(after), 'Only the storage job filter may change.')
    require(not expected, 'Incomplete monitoring repair.')
