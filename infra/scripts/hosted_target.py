"""Exact, nonsecret opt-in for hosted QA; no wildcard exceptions."""
import json
from pathlib import Path
import re
from pooler import SafeFailure

EXCEPTION_PATH = Path(__file__).resolve().parents[1] / 'config/hosted-qa-exception.json'
FIELDS = {'subscription', 'resource_group', 'prefix', 'backend_resource_group', 'backend_storage_account'}


def hosted_exception():
    try:
        value = json.loads(EXCEPTION_PATH.read_text())
        valid = (isinstance(value, dict) and set(value) == FIELDS
                 and all(isinstance(v, str) for v in value.values())
                 and re.fullmatch(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', value['subscription'])
                 and value['subscription'] != '00000000-0000-0000-0000-000000000000'
                 and value['resource_group'] == 'tonyai-qatmp-apps'
                 and value['prefix'] == 'tonyaiqt'
                 and value['backend_resource_group'] == 'tonyai-qatmp-tfstate'
                 and re.fullmatch(r'tonyaiqt[a-z0-9]{1,16}', value['backend_storage_account']))
        if valid:
            return value
    except (OSError, ValueError, TypeError):
        pass
    raise SafeFailure('Sweden hosted QA needs the reviewed exact exception; placeholders are not deployment inputs.')


def require_exception_target(subscription, resource_group, prefix, environment):
    exception = hosted_exception()
    if (subscription != exception['subscription'] or resource_group != exception['resource_group']
            or prefix != exception['prefix'] or environment != 'staging'):
        raise SafeFailure('Hosted QA subscription, group, prefix and staging environment must match exactly.')


def require_hosted_backend(config):
    # Hosted writer boundary only. Shared shape validation also supports the paused lane.
    from deployment_policy import require_hosted_target
    subscription = config.get('subscription_id')
    policy_path = Path(__file__).resolve().parents[1] / 'config/deployment-policy.json'
    policy = json.loads(policy_path.read_text())
    if (str(config.get('resource_group')).lower().startswith('tonyai-prod')
            or str(config.get('storage_account')).lower().startswith('tonyaiprod')
            or (str(subscription).lower() in policy['selfhost_sweden_subscriptions']
                and config.get('environment') == 'production')):
        target = production_target()
        if (any(config.get(key) != target[key] for key in (
                'subscription_id', 'tenant_id', 'owner_object_id', 'environment', 'location'))
                or config.get('resource_group') != target['backend_resource_group']
                or config.get('storage_account') != target['backend_storage_account']
                or config.get('application_object_id') != ''):
            raise SafeFailure('Production state requires the exact owner-only backend.')
        return
    if (str(subscription).lower() not in policy['selfhost_sweden_subscriptions']
            and not str(config.get('resource_group', '')).lower().startswith('tonyai-qatmp')
            and not str(config.get('storage_account', '')).startswith('tonyaiqt')):
        return
    require_hosted_target(subscription, 'tonyai-qatmp-apps', 'tonyaiqt', config.get('environment'))
    exception = hosted_exception()
    if (config.get('resource_group') != exception['backend_resource_group']
            or config.get('storage_account') != exception['backend_storage_account']
            or config.get('location', 'swedencentral') != 'swedencentral'):
        raise SafeFailure('Hosted QA backend must match its dedicated group and account exactly.')


PRODUCTION_PATH = EXCEPTION_PATH.with_name('hosted-production.local.json')
PRODUCTION_FIXED = dict(environment='production', location='swedencentral', prefix='tonyaiprod',
                        resource_group='tonyai-prod-apps', backend_resource_group='tonyai-prod-tfstate')
AZURE_NAMES = ('registry_name', 'vault_name', 'backend_storage_account')


def production_target():
    """Read the independent owner allowlist only when selecting production."""
    uuid = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
    patterns = dict(tenant_id=uuid, owner_object_id=uuid, supabase_org=r'[A-Za-z0-9_-]+',
                    supabase_slug=r'[A-Za-z0-9_-]+', supabase_name=r'tonyaiprod-production-[a-z0-9-]+',
                    qa_project_ref=r'[a-z]{20}')
    patterns.update(dict.fromkeys(AZURE_NAMES, r'tonyaiprod[a-z0-9]{4,14}'))
    try:
        record = json.loads(PRODUCTION_PATH.read_text())
        protected = json.loads(Path(__file__).resolve().parents[1].joinpath('config', 'deployment-policy.json').read_text())
        fixed = dict(PRODUCTION_FIXED, subscription_id=hosted_exception()['subscription'])
        if (isinstance(record, dict) and record.keys() == fixed.keys() | patterns.keys()
                and fixed['subscription_id'] in protected['selfhost_sweden_subscriptions']
                and all(record[k] == v for k, v in fixed.items())
                and all(isinstance(record[k], str) and re.fullmatch(pattern, record[k])
                        and not re.search('placeholder|changeme|replace', record[k], re.I)
                        for k, pattern in patterns.items())
                and '00000000-0000-0000-0000-000000000000' not in record.values()
                and len({record[k] for k in AZURE_NAMES}) == len(AZURE_NAMES)
                and len({record[k] for k in ('subscription_id', 'tenant_id', 'owner_object_id')}) == 3):
            return record
    except (OSError, ValueError, TypeError, KeyError):
        pass
    raise SafeFailure('Production needs the complete reviewed owner policy.')
