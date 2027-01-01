#!/usr/bin/env python3
"""Production's application settings: one committed record, rendered for both Container Apps.

infra/config/production-settings.json owns every setting of production's two apps: the API's
environment, secret versions and termination grace, and the web app's replicas. A change to it
is a pull request; Deploy Production (production_deploy.py) shows it before the approval and
applies it with the images. It holds no secret value, only exact Key Vault versions.

A rendered state is plain JSON, because Deploy Production also renders older commits of main
with their own copy of this file:
  {api|web: {env: {NAME: {value|secretRef}}, secrets: {name: version}, grace: seconds,
             replicas: {min, max}, size: {cpu, memory}}}
App size and the single API process are fixed here and cannot be set by the record. Ingress,
hosts, probes and the web scale rule are not settings: a deploy carries them over as they are.

Subcommands:
  validate      the committed record is complete and allowed (CI)
  render        {foundation, project} on standard input -> the rendered state
"""
import argparse
import copy
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evidence_assistant_settings import evidence_assistant_environment  # noqa: E402
from hosted_target import PRODUCTION_FIXED, hosted_exception  # noqa: E402
from mail_settings import mail_environment  # noqa: E402
from pooler import SafeFailure  # noqa: E402
from production_terraform import HOSTS, check_mail  # noqa: E402
from public_hosts import web_origins  # noqa: E402
from release_capabilities import capabilities_environment  # noqa: E402
from runtime_limits import expected_env, validate_limits  # noqa: E402
from terraform_run import _validate_application  # noqa: E402

RECORD = Path(__file__).resolve().parents[1] / 'config/production-settings.json'
REQUIRED = {'database_secret_version', 'backend_secret_version', 'storage_cleanup_hold',
            'storage_sweep_interval_seconds', 'mail', 'runtime_limits', 'web_replicas'}
# Absent means what it means in a release: the API's own default, and no setting reaches it.
OPTIONAL = {'review_ancestor_routing', 'evidence_assistant', 'enabled_capabilities'}
KINDS = ('api', 'web')
LABELS = {'api': 'API', 'web': 'web'}
# Process-local quotas need exactly one API process. The web range is the one QA already runs.
API_REPLICAS = {'min': 1, 'max': 1}
MAX_WEB_REPLICAS = 2
SIZE = {'api': {'cpu': 1, 'memory': '2Gi'}, 'web': {'cpu': 0.5, 'memory': '1Gi'}}
WEB_GRACE_SECONDS = 30
# A restore may wait for this several times over, inside the workflow's 110-minute step.
MAX_GRACE_MS = 300000
# What Terraform never set on either app. Not settings of the record, so any of it is a hand edit.
FOREIGN = ('init containers', 'volumes', 'volume mounts', 'command', 'arguments', 'service bindings', 'Dapr',
           'revision mode', 'registry', 'managed identity')
# Shape only: the approval summary renders without knowing the target, and CI validates with it.
PLACEHOLDER = {
    'foundation': {'subscription_id': hosted_exception()['subscription'], 'tenant_id': '0' * 8 + '-0000-0000-0000-' + '0' * 12,
                   'environment': 'production', 'resource_group': PRODUCTION_FIXED['resource_group'],
                   'prefix': PRODUCTION_FIXED['prefix'], 'registry_name': 'tonyaiprodregistry', 'vault_name': 'tonyaiprodvault',
                   'default_domain': 'placeholder.swedencentral.azurecontainerapps.io', 'public_hosts': {**HOSTS, 'bound': True}},
    'project': 'placeholderproductio'}
UNREADABLE = 'not a reviewed form'


# ---------------------------------------------------------------- the record

def _unique(pairs):
    """JSON keeps the last of two equal keys, so a reviewer could read the one that does not count."""
    if len({key for key, _ in pairs}) != len(pairs):
        raise SafeFailure('Production settings record: a field appears twice.')
    return dict(pairs)


def load(path=RECORD):
    try:
        return json.loads(Path(path).read_text(), object_pairs_hook=_unique)
    except (OSError, ValueError):
        raise SafeFailure('Production settings record is missing or is not JSON.') from None


def printable(name):
    """A name as it may appear in a public log: never free text."""
    return name if isinstance(name, str) and re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', name) else '(unprintable name)'


def _web_replicas(value):
    if (not isinstance(value, dict) or set(value) != {'min', 'max'} or any(type(v) is not int for v in value.values())
            or not 0 <= value['min'] <= value['max'] <= MAX_WEB_REPLICAS or value['max'] < 1):
        raise SafeFailure('needs min and max, with 0 <= min <= max, and max 1 or 2.')


def release_of(record, foundation=PLACEHOLDER['foundation'], project=PLACEHOLDER['project']):
    """The record as the release contract QA uses, or a refusal that names the field and never its value."""
    if not isinstance(record, dict):
        raise SafeFailure('Production settings record must be one JSON object.')
    if set(record) - REQUIRED - OPTIONAL:
        raise SafeFailure('Production settings record: ' + ', '.join(sorted(map(printable, set(record) - REQUIRED - OPTIONAL)))
                          + ' cannot be set here. The number of API processes, app size, public hosts, address '
                          'restrictions and self-service registration need their own decision.')
    if REQUIRED - set(record):
        raise SafeFailure('Production settings record: ' + ', '.join(sorted(REQUIRED - set(record))) + ' is missing.')
    digest = 'sha256:' + '0' * 64
    # Every value valid, so that a refusal can only come from the one field put in below.
    release = {'source_sha': '0' * 40, 'release_id': 'settings', 'supabase_project_ref': project, 'api_digest': digest,
               'web_digest': digest, 'database_secret_version': '0' * 32, 'backend_secret_version': '0' * 32,
               'storage_cleanup_hold': True, 'storage_sweep_interval_seconds': 300}
    _validate_application(foundation, release)
    for field in sorted(record):
        try:
            if field == 'web_replicas':
                _web_replicas(record[field])
                continue
            _validate_application(foundation, {**release, field: record[field]})
            if field == 'mail':
                check_mail(record[field])
            if field == 'runtime_limits' and validate_limits(record[field])['SHUTDOWN_GRACE_MS'] > MAX_GRACE_MS:
                raise SafeFailure('SHUTDOWN_GRACE_MS above ' + str(MAX_GRACE_MS) + ' leaves a failed deploy no time to restore.')
        except SafeFailure as error:
            raise SafeFailure('Production settings record, ' + field + ': ' + str(error)) from None
        release[field] = record[field]
    return release


# ---------------------------------------------------------------- rendering

def render(record, foundation, project):
    """Both apps' settings: exactly what infra/terraform/application gives them (test_production_settings.py)."""
    release = release_of(record, foundation, project)
    limits = validate_limits(release['runtime_limits'])
    fixed = {name: value for name, value in expected_env(release).items() if name not in limits}
    supabase = 'https://' + project + '.supabase.co'

    def plain(values):
        return {name: {'value': value} for name, value in values.items()}

    routing = {'REVIEW_ANCESTOR_ROUTING': str(release['review_ancestor_routing']).lower()} if 'review_ancestor_routing' in release else {}
    api = {**plain({'NODE_ENV': 'production', 'PORT': '3001', **fixed,
                    'STORAGE_CLEANUP_HOLD': '1' if release['storage_cleanup_hold'] else '0',
                    'STORAGE_SWEEP_INTERVAL_SECONDS': str(release['storage_sweep_interval_seconds']),
                    'LOG_FORMAT': 'json', 'SUPABASE_URL': supabase, 'SUPABASE_JWT_SCHEME': 'jwks',
                    'WEB_ORIGIN': ','.join(web_origins(foundation))}),
           'DATABASE_URL': {'secretRef': 'database-url'}, 'SUPABASE_SERVICE_ROLE_KEY': {'secretRef': 'supabase-service-role-key'},
           **mail_environment(foundation, release), **evidence_assistant_environment(release), **plain(routing),
           **capabilities_environment(release),
           **plain({name: str(limits[name]) for name in sorted(limits)})}
    return {'api': {'env': api, 'grace': (limits['SHUTDOWN_GRACE_MS'] + 999) // 1000, 'replicas': API_REPLICAS, 'size': SIZE['api'],
                    'secrets': {'database-url': release['database_secret_version'],
                                'smtp-password': release['mail']['password_secret_version'],
                                'supabase-service-role-key': release['backend_secret_version']}},
            'web': {'env': plain({'NODE_ENV': 'production', 'PORT': '3000', 'HOSTNAME': '0.0.0.0', 'SUPABASE_URL_INTERNAL': supabase}),
                    'grace': WEB_GRACE_SECONDS, 'replicas': record['web_replicas'], 'size': SIZE['web'], 'secrets': {}}}


# ---------------------------------------------------------------- comparing

def flat(state):
    """One app's state as {what a person calls the setting: value}, for the summary and the live comparison."""
    return {**state['env'], **{'secret ' + name: version for name, version in state['secrets'].items()},
            'termination grace': state['grace'], 'minimum replicas': state['replicas']['min'],
            'maximum replicas': state['replicas']['max'], 'CPU': state['size']['cpu'], 'memory': state['size']['memory']}


def _secret_prefix(foundation, name):
    return 'https://' + foundation['vault_name'] + '.vault.azure.net/secrets/' + name + '/'


def _identity(foundation, kind):
    return ('/subscriptions/' + foundation['subscription_id'] + '/resourceGroups/' + foundation['resource_group']
            + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' + foundation['prefix'] + '-'
            + foundation['environment'] + '-' + kind)


def _live_setting(item):
    """One live environment entry in its rendered form. ARM may add an empty `value` beside a reference."""
    entry = {key: value for key, value in item.items() if key != 'name' and value is not None}
    if entry.get('secretRef') and entry.get('value') == '':
        del entry['value']
    return entry if len(entry) == 1 and set(entry) <= {'value', 'secretRef'} else UNREADABLE


def _live_version(foundation, kind, item):
    """The version of one live secret reference; anything but this vault, read by this app's identity, is unreadable."""
    url, prefix = str(item.get('keyVaultUrl')), _secret_prefix(foundation, str(item.get('name')))
    # ARM may echo resource-group casing differently in identifiers.
    if (item.get('value') or not url.startswith(prefix)
            or str(item.get('identity')).lower() != _identity(foundation, kind).lower()):
        return UNREADABLE
    return url[len(prefix):]


def _foreign(app, kind, foundation):
    """The parts of a live app that could run or load something nobody reviewed. Never what they hold."""
    template, configuration = app['properties']['template'], app['properties'].get('configuration') or {}
    container = template['containers'][0]
    registries, identity = configuration.get('registries') or [], _identity(foundation, kind).lower()
    assigned = app.get('identity') or {}
    present = (template.get('initContainers'), template.get('volumes'), container.get('volumeMounts'), container.get('command'),
               container.get('args'), template.get('serviceBinds'), configuration.get('dapr'), configuration.get('activeRevisionsMode') != 'Single',
               [(row.get('server'), str(row.get('identity')).lower()) for row in registries]
               != [(foundation['registry_name'] + '.azurecr.io', identity)]
               or any(row.get('username') or row.get('passwordSecretRef') for row in registries),
               assigned.get('type') != 'UserAssigned' or [name.lower() for name in assigned.get('userAssignedIdentities') or {}] != [identity])
    return [name for name, found in zip(FOREIGN, present, strict=True) if found]


def live(app, kind, foundation):
    """One live app's settings in the form of `flat`. Two entries of one name are never a reviewed form."""
    template = app['properties']['template']
    container = template['containers'][0]
    scale, size = template.get('scale') or {}, container.get('resources') or {}
    found = {'termination grace': template.get('terminationGracePeriodSeconds'), 'minimum replicas': scale.get('minReplicas'),
             'maximum replicas': scale.get('maxReplicas'), 'CPU': size.get('cpu'), 'memory': size.get('memory')}
    for name, value in [*((item.get('name'), _live_setting(item)) for item in container.get('env') or []),
                        *(('secret ' + str(item.get('name')), _live_version(foundation, kind, item))
                          for item in app['properties'].get('configuration', {}).get('secrets') or [])]:
        found[name] = UNREADABLE if name in found else value
    found.update({name: UNREADABLE for name in _foreign(app, kind, foundation)})
    return found


def differences(one, other):
    """The settings two flat states disagree on, by name only: a live value nobody reviewed may be a secret."""
    return sorted((name for name in {*one, *other} if name not in one or name not in other or one[name] != other[name]), key=str)


def named(kind, name):
    """A setting as a public log may name it."""
    if name not in ('termination grace', 'minimum replicas', 'maximum replicas', *FOREIGN):
        prefix = 'secret ' if str(name).startswith('secret ') else ''
        name = prefix + printable(str(name)[len(prefix):])
    return LABELS[kind] + ' ' + name


# ---------------------------------------------------------------- applying

def applied(app, kind, state, foundation):
    """The live app as it reads once `state` is applied. Nothing but the settings differs from `app`."""
    app = copy.deepcopy(app)
    template = app['properties']['template']
    container = template['containers'][0]
    container['env'] = [{'name': name, **setting} for name, setting in state['env'].items()]
    container['resources'] = {**(container.get('resources') or {}), **state['size']}
    template['terminationGracePeriodSeconds'] = state['grace']
    template['scale'] = {**(template.get('scale') or {}), 'minReplicas': state['replicas']['min'], 'maxReplicas': state['replicas']['max']}
    configuration = app['properties'].setdefault('configuration', {})
    current = {item.get('name'): item for item in configuration.get('secrets') or []}
    if {name: _live_version(foundation, kind, item) for name, item in current.items()} != state['secrets']:
        # In the live order, so the readback compares like with like; a new name goes last.
        order = [name for name in current if name in state['secrets']] + [name for name in state['secrets'] if name not in current]
        configuration['secrets'] = [{'name': name, 'keyVaultUrl': _secret_prefix(foundation, name) + state['secrets'][name],
                                     'identity': _identity(foundation, kind)} for name in order]
    return app


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('operation', choices=['validate', 'render'])
    operation = parser.parse_args(argv).operation
    if operation == 'validate':
        release_of(load())
        print('PASS: the production settings record is complete and allowed.')
        return
    target = json.load(sys.stdin)
    print(json.dumps(render(load(), target['foundation'], target['project'])))


if __name__ == '__main__':
    try:
        main()
    except SafeFailure as error:
        sys.exit('FAIL: ' + str(error))
    except Exception:
        sys.exit('FAIL: production settings are unreadable; details withheld.')
