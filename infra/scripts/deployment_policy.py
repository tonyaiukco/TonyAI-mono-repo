"""Fence hosted QA from the paused self-hosted subscription resources."""
import json
from pathlib import Path
from pooler import SafeFailure


def require_hosted_target(subscription, resource_group=None, prefix=None, environment='staging'):
    policy = json.loads((Path(__file__).resolve().parents[1] / 'config/deployment-policy.json').read_text())
    if str(resource_group).lower().startswith('tonyai-prod') or str(prefix).lower().startswith('tonyaiprod'):
        raise SafeFailure('Production requires the complete foundation contract.')
    if str(subscription).lower() in policy['selfhost_sweden_subscriptions']:
        from hosted_target import require_exception_target
        require_exception_target(subscription, resource_group, prefix, environment)
    elif (str(resource_group).lower().startswith('tonyai-qatmp') or str(prefix).lower() == 'tonyaiqt'):
        from hosted_target import require_exception_target
        require_exception_target(subscription, resource_group, prefix, environment)


def production_scope(config):
    return (str(config.get('resource_group')).lower().startswith('tonyai-prod')
            or any(str(config.get(k)).lower().startswith('tonyaiprod')
                   for k in ('prefix', 'registry_name', 'vault_name')))


def require_host_pair(config):
    hosts = config.get('public_hosts')
    if hosts is None:
        return
    production = config.get('environment') == 'production'
    pair = ('app.tonyai.io', 'api.tonyai.io') if production else ('qa.tonyai.io', 'api.qa.tonyai.io')
    if (not isinstance(hosts, dict) or (hosts.get('web'), hosts.get('api')) != pair
            or (production and any(hosts.get(k) for k in ('bound', 'certificates', 'monitored')))):
        raise SafeFailure('Hosted web and API names must match the selected environment and stage.')


def require_existing_target(config):
    if production_scope(config):
        raise SafeFailure('Production is closed to release operations.')
    require_hosted_target(config.get('subscription_id'), config.get('resource_group'),
                          config.get('prefix'), config.get('environment'))
    if config.get('prefix') == 'tonyaiqt':
        require_host_pair(config)


def reviewed_production(config):
    from hosted_target import production_target
    target = production_target()
    return (all(config.get(k) == target[k] for k in ('subscription_id', 'tenant_id', 'owner_object_id',
                'resource_group', 'prefix', 'environment', 'registry_name', 'vault_name'))
            and config.get('deployer_object_id', '') == '')


def require_opened_production(config):
    """Production as it serves customers: the reviewed target on its certified hosts. Only the Auth policy
    command uses this; the empty-foundation rule below still guards setup, Terraform and first secrets."""
    hosts = config.get('public_hosts')
    if (not reviewed_production(config) or not isinstance(hosts, dict)
            or (hosts.get('web'), hosts.get('api'), hosts.get('certificates')) != ('app.tonyai.io', 'api.tonyai.io', True)
            or any(config.get(k) for k in ('registration_secret_ready', 'apps_ready'))):
        raise SafeFailure('Production Auth needs the reviewed foundation with app.tonyai.io, api.tonyai.io and "certificates": true under public_hosts.')


def require_foundation_target(config):
    if not production_scope(config):
        require_existing_target(config)
        return
    if (not reviewed_production(config)
            or any(config.get(k) is not None for k in ('monitoring', 'email'))
            or any(config.get(k) for k in ('runtime_secrets_ready', 'smtp_secret_ready',
                                           'registration_secret_ready', 'apps_ready', 'availability_tests'))):
        raise SafeFailure('Production requires the reviewed empty owner-only foundation.')
    require_host_pair(config)
