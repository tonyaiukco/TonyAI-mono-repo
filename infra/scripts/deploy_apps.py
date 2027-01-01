#!/usr/bin/env python3
"""Deploy one reviewed application manifest, then verify independent ARM readback."""
import argparse
import json
from pathlib import Path
import sys
from configure_oidc import az
from pooler import SafeFailure
from terraform_run import invoke, validate_release
from runtime_limits import expected_env, validate_limits
from drain_api import drain, settle, revisions
from mail_settings import verify_mail_environment
from registration_settings import verify_registration_environment
from evidence_assistant_settings import verify_evidence_assistant_environment
from public_hosts import web_origins
from release_capabilities import (live_capabilities, refuse_dropped_capabilities, refuse_older_reader, refuse_unreadable,
                                  settings_by_name, validate_capabilities, verify_capabilities_environment)


def expected_custom_domains(foundation, group_id, stem, kind):
    """Design D2: Disabled until bound, then SNI with the foundation's deterministic certificate."""
    hosts = foundation.get('public_hosts')
    if not hosts:
        return []
    certificate = None
    if hosts['bound']:
        certificate = (group_id + '/providers/Microsoft.App/managedEnvironments/' + stem
                       + '-env/managedCertificates/' + stem + '-' + kind + '-cert').lower()
    return [(hosts[kind], 'SniEnabled' if hosts['bound'] else 'Disabled', certificate)]


def custom_domains(items):
    # ARM answers null for none, and may echo resource-group casing differently in IDs.
    return [(item.get('name'), item.get('bindingType'), (item.get('certificateId') or '').lower() or None)
            for item in items or []]


def verify(inputs, read=az):
    foundation, release = validate_release(inputs)
    stem = foundation['prefix'] + '-' + foundation['environment']
    group_id = '/subscriptions/' + foundation['subscription_id'] + '/resourceGroups/' + foundation['resource_group']
    for kind in ('api', 'web'):
        app = read('containerapp', 'show', '--subscription', foundation['subscription_id'],
                   '-g', foundation['resource_group'], '-n', stem + '-' + kind)
        properties = app['properties']
        if len(properties['template']['containers']) != 1:
            raise SafeFailure('Unexpected application process topology.')
        container = properties['template']['containers'][0]
        verify_mail_environment(container.get('env', []), foundation, release, kind)
        verify_registration_environment(container.get('env', []), foundation, release, kind)
        verify_evidence_assistant_environment(container.get('env', []), release, kind)
        verify_capabilities_environment(container.get('env', []), release, kind)
        switches = [e for e in container.get('env', []) if e.get('name') == 'REVIEW_ANCESTOR_ROUTING']
        expected_switch = release.get('review_ancestor_routing') if kind == 'api' else None
        if len(switches) != int(expected_switch is not None) or any(
                e.get('value') != str(expected_switch).lower() or e.get('secretRef') for e in switches):
            raise SafeFailure('Review ancestor routing differs from the reviewed release.')
        expected_image = foundation['registry_name'] + '.azurecr.io/tonyai/' + kind + '@' + release[kind + '_digest']
        if container.get('image') != expected_image:
            raise SafeFailure('Deployed image differs from selected release.')
        if kind == 'api':
            env = {item['name']: item for item in container.get('env', [])}
            if (env.get('DATABASE_URL', {}).get('secretRef') != 'database-url'
                    or env.get('DATABASE_URL', {}).get('value')
                    or 'DIRECT_URL' in env):
                raise SafeFailure('API must receive only the runtime database reference.')
            expected_settings = {'STORAGE_CLEANUP_HOLD': '1' if release['storage_cleanup_hold'] else '0',
                                 'STORAGE_SWEEP_INTERVAL_SECONDS': str(release['storage_sweep_interval_seconds'])}
            if any(env.get(key, {}).get('value') != value for key, value in expected_settings.items()):
                raise SafeFailure('Storage operational settings differ from the release.')
            if any(env.get(k, {}).get('value') != v for k, v in expected_env(release).items()):
                raise SafeFailure('Runtime limits differ from the reviewed release.')
            # CORS is exactly the release's web origins: a hand-added origin fails the readback.
            if env.get('WEB_ORIGIN', {}).get('value') != ','.join(web_origins(foundation)):
                raise SafeFailure('API CORS origins differ from the release.')
            scale = properties['template'].get('scale', {})
            if scale.get('minReplicas') != 1 or scale.get('maxReplicas') != 1:
                raise SafeFailure('Process-local quotas require exactly one API replica.')
            resources = container.get('resources', {})
            if type(resources.get('cpu')) not in (int, float) or resources.get('cpu') != 1 or resources.get('memory') != '2Gi':
                raise SafeFailure('API resource bounds differ from the reviewed release.')
            grace = validate_limits(release.get('runtime_limits', {}))['SHUTDOWN_GRACE_MS']
            if properties['template'].get('terminationGracePeriodSeconds') != (grace + 999) // 1000:
                raise SafeFailure('API termination grace differs from the release.')
            active, _ = revisions(foundation, read)
            if [r['name'] for r in active if r['properties']['active']] != [stem + '-api--' + release['release_id']]:
                raise SafeFailure('Unexpected active API revisions.')
            probes = {item['type']: item for item in container.get('probes', [])}
            for probe in ('Startup', 'Liveness', 'Readiness'):
                path = '/api/v1/health/ready' if probe == 'Readiness' else '/api/v1/health'
                if probes.get(probe, {}).get('httpGet', {}).get('path') != path:
                    raise SafeFailure('Health probes differ from the release contract.')
        configuration = properties['configuration']
        if configuration.get('activeRevisionsMode') != 'Single':
            raise SafeFailure('Application revision mode differs from the release.')
        expected_fqdn = stem + '-' + kind + '.' + foundation['default_domain']
        if custom_domains(configuration['ingress'].get('customDomains')) != expected_custom_domains(foundation, group_id, stem, kind):
            raise SafeFailure('The ' + kind + ' custom domain binding differs from the release stage.')
        if (configuration['ingress'].get('allowInsecure') is not False
                or configuration['ingress'].get('fqdn') != expected_fqdn
                or properties.get('latestReadyRevisionName') != stem + '-' + kind + '--' + release['release_id']):
            raise SafeFailure('Selected HTTPS revision is not ready at the expected origin.')
        # ARM answers null, not an empty list, for an app with no secrets.
        actual = {item['name']: item for item in configuration.get('secrets') or []}
        expected = {} if kind == 'web' else {
            'database-url': release['database_secret_version'],
            'supabase-service-role-key': release['backend_secret_version'],
        }
        if kind == 'api' and 'mail' in release:
            expected['smtp-password'] = release['mail']['password_secret_version']
        if kind == 'api' and 'registration' in release:
            expected['registration-code'] = release['registration']['code_secret_version']
        if set(actual) != set(expected):
            raise SafeFailure('Unexpected runtime secret set.')
        for name, version in expected.items():
            identity = group_id + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/' + stem + '-api'
            uri = 'https://' + foundation['vault_name'] + '.vault.azure.net/secrets/' + name + '/' + version
            if actual[name].get('keyVaultUrl') != uri or actual[name].get('identity') != identity or actual[name].get('value'):
                raise SafeFailure('Runtime secret does not match the exact reference and identity.')
    print('PASS: both ready revisions, image digests, HTTPS origins and exact secret references match the release.')


def live_apps(foundation, read=az):
    """The live apps by kind. An app is absent only when the group's own listing leaves it out: a failed read raises."""
    group = ('--subscription', foundation['subscription_id'], '-g', foundation['resource_group'])
    listed = read('containerapp', 'list', *group, '--query', '[].name')
    if not isinstance(listed, list) or any(not isinstance(name, str) for name in listed):
        raise SafeFailure('Cannot determine which apps are live; deployment refused.')
    apps = {}
    for kind in ('api', 'web'):
        name = foundation['prefix'] + '-' + foundation['environment'] + '-' + kind
        if name.lower() not in {item.lower() for item in listed}:
            continue
        app = read('containerapp', 'show', *group, '-n', name, '--query',
                   '{name:name,source:tags.source,containers:properties.template.containers}')
        if (not isinstance(app, dict) or app.get('name') != name
                or not isinstance(app.get('containers'), list) or len(app['containers']) != 1):
            raise SafeFailure('Cannot read the live ' + kind + ' app; deployment refused.')
        apps[kind] = app
    return apps


def live_environment(app):
    return settings_by_name(app['containers'][0].get('env'))


def check_hold_transition(release, apps, acknowledge=False):
    """Refuse an implicit restore-hold release."""
    if release['storage_cleanup_hold']:
        return
    if 'api' not in apps:
        raise SafeFailure('Cannot determine the live cleanup hold; deployment refused.')
    if live_environment(apps['api']).get('STORAGE_CLEANUP_HOLD', {}).get('value') != '0' and not acknowledge:
        raise SafeFailure('Live cleanup hold is on or unknown. Read the restore reports before using --ack-clear-storage-hold.')


def check_capability_transition(inputs, apps, candidate=None, acknowledge=False, read_git=None, acknowledge_older=False):
    """What an enabled capability has written stays readable, whatever the hold and the acknowledgement say.

    `acknowledge` allows one thing, a live capability left out of the release. The release's source must
    still read its data, and the candidate proves that this source built the selected images.
    `acknowledge_older` allows a source without a marker that the served one has, while that capability
    is neither live nor asked for.
    """
    from qa_autodeploy import bind_at, git_bytes
    read_git = read_git or git_bytes
    release = inputs['release']
    env = live_environment(apps['api']) if 'api' in apps else {}
    live = set(live_capabilities(env) or [])
    wanted = set(validate_capabilities(release) or [])
    if not acknowledge:
        refuse_dropped_capabilities(env, release)
    if candidate is not None:
        bind_at(candidate, inputs, release['source_sha'], read_git)
    elif live | wanted:
        raise SafeFailure('With a release capability enabled, pass --candidate: the build record that ties '
                          "this release's images to its source.")
    refuse_unreadable(release['source_sha'], live | wanted, 'The release to deploy', read_git)
    # An apply that stops halfway leaves one of these images beside the data a new capability writes.
    for kind, app in apps.items():
        refuse_unreadable(app.get('source'), wanted - live, 'The live ' + kind, read_git)
        if not acknowledge_older:
            refuse_older_reader(app.get('source'), release['source_sha'], 'The live ' + kind, read_git)


def preflight(inputs, candidate=None, acknowledge_hold=False, acknowledge_capability=False, acknowledge_older=False,
              read=az, read_git=None):
    """Every check against what is live, before any plan or apply."""
    foundation, release = validate_release(inputs)
    apps = live_apps(foundation, read)
    check_hold_transition(release, apps, acknowledge_hold)
    check_capability_transition(inputs, apps, candidate, acknowledge_capability, read_git, acknowledge_older)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--backend', required=True)
    parser.add_argument('--inputs', required=True)
    parser.add_argument('--candidate',
                        help="The build record of the release's images; required while a release capability is enabled.")
    parser.add_argument('--verify-only', action='store_true')
    parser.add_argument('--ack-clear-storage-hold', action='store_true',
                        help='Acknowledge reviewed restore reports before clearing an existing cleanup hold.')
    parser.add_argument('--ack-disable-capability', action='store_true',
                        help='Acknowledge that this release turns off a capability that is live (runbook 18). '
                             'The release must still be able to read its data.')
    parser.add_argument('--ack-older-reader', action='store_true',
                        help='Acknowledge that no data of a capability was ever written here, to deploy a release '
                             'without the marker that the served one has (runbook 18).')
    parser.add_argument('--approved-apply', action='store_true',
                        help='Apply a saved application plan after protected environment approval.')
    args = parser.parse_args()
    inputs = json.loads(Path(args.inputs).read_text())
    validate_release(inputs)
    if not args.verify_only:
        candidate = json.loads(Path(args.candidate).read_text()) if args.candidate else None
        preflight(inputs, candidate, args.ack_clear_storage_hold, args.ack_disable_capability, args.ack_older_reader)
        grace = validate_limits(inputs['release'].get('runtime_limits', {}))['SHUTDOWN_GRACE_MS']
        attempts = (grace + 30000 + 1999) // 2000
        invoke('application', args.backend, args.inputs,
               'approved-apply' if args.approved_apply else 'apply',
               before_apply=lambda: drain(inputs['foundation'], inputs['release']['release_id'],
                                          attempts=attempts))
        settle(inputs['foundation'], inputs['release']['release_id'], attempts=attempts)
    verify(inputs)


if __name__ == '__main__':
    try:
        main()
    except SafeFailure as error:
        sys.exit('FAIL: ' + str(error))
    except Exception:
        sys.exit('FAIL: deployment/readback failed; details withheld. Inspect release status before retrying.')
