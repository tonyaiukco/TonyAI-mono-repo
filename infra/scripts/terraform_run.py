#!/usr/bin/env python3
"""Pinned Terraform entrypoint: explicit backend binding, no ambient TF inputs/debug logs."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from pooler import SafeFailure
from bootstrap_backend import validate as validate_backend
from foundation_contract import validate_foundation
from deployment_policy import require_existing_target

ROOT = Path(__file__).resolve().parents[2]


def clean_environment():
    blocked = ('TF_LOG', 'TF_CLI_ARGS', 'TF_VAR_', 'ARM_ACCESS_KEY', 'ARM_SAS_TOKEN',
               'ARM_CLIENT_SECRET', 'ARM_CLIENT_CERTIFICATE', 'AZAPI_LOG')
    if any(any(key.startswith(prefix) for prefix in blocked) and value for key, value in os.environ.items()):
        raise SafeFailure('Remove Terraform overrides, debug logging and long-lived cloud credentials first.')
    return {k: v for k, v in os.environ.items() if k not in ('TF_WORKSPACE', 'TF_DATA_DIR', 'TF_CLI_CONFIG_FILE')}


def validate_release(inputs):
    if set(inputs) != {'foundation', 'release'}:
        raise SafeFailure('Application input must contain only foundation and release.')
    foundation, release = inputs['foundation'], inputs['release']
    require_existing_target(foundation)
    return _validate_application(foundation, release)


def _validate_application(foundation, release):
    """Shape only. The caller must enforce its independent target policy first."""
    expected = {'subscription_id', 'tenant_id', 'environment', 'resource_group', 'prefix', 'registry_name', 'vault_name', 'default_domain'}
    if set(foundation) - {'public_hosts'} != expected or foundation['environment'] not in ('staging', 'production'):
        raise SafeFailure('Unexpected foundation contract.')
    patterns = {
        'subscription_id': r'[a-f0-9-]{36}', 'tenant_id': r'[a-f0-9-]{36}',
        'resource_group': r'[A-Za-z0-9_-]+', 'prefix': r'[a-z0-9]{3,12}',
        'registry_name': r'[a-z0-9]{5,50}', 'vault_name': r'[a-z][a-z0-9-]{1,22}[a-z0-9]',
        'default_domain': r'[a-z0-9-]+\.swedencentral\.azurecontainerapps\.io',
    }
    for key, pattern in patterns.items():
        if not isinstance(foundation[key], str) or not re.fullmatch(pattern, foundation[key]):
            raise SafeFailure('Invalid foundation identifier or domain.')
    from public_hosts import validate_public_hosts
    validate_public_hosts(foundation.get('public_hosts'))
    expected = {'source_sha', 'release_id', 'supabase_project_ref', 'api_digest', 'web_digest', 'database_secret_version', 'backend_secret_version', 'storage_cleanup_hold', 'storage_sweep_interval_seconds'}
    if set(release) - {'runtime_limits', 'mail', 'registration', 'evidence_assistant', 'review_ancestor_routing', 'enabled_capabilities'} != expected:
        raise SafeFailure('Release has missing or unknown fields; secret values are prohibited.')
    patterns = {'source_sha': r'[a-f0-9]{40}', 'release_id': r'[a-z][a-z0-9-]{0,29}',
                'supabase_project_ref': r'[a-z]{20}', 'api_digest': r'sha256:[a-f0-9]{64}',
                'web_digest': r'sha256:[a-f0-9]{64}', 'database_secret_version': r'[a-f0-9]{32}',
                'backend_secret_version': r'[a-f0-9]{32}'}
    if any(not isinstance(release[k], str) or not re.fullmatch(p, release[k]) for k, p in patterns.items()):
        raise SafeFailure('Release needs immutable digests, exact versions and a reviewed source SHA.')
    if type(release['storage_cleanup_hold']) is not bool:
        raise SafeFailure('Storage cleanup hold must be a boolean.')
    if 'review_ancestor_routing' in release and type(release['review_ancestor_routing']) is not bool:
        raise SafeFailure('Review ancestor routing must be a boolean.')
    interval = release['storage_sweep_interval_seconds']
    if type(interval) is not int or not 1 <= interval <= 86400:
        raise SafeFailure('Storage sweep interval must be integer seconds from 1 to 86400.')
    from runtime_limits import validate_limits
    validate_limits(release.get('runtime_limits', {}))
    from mail_settings import validate_mail
    validate_mail(release)
    from registration_settings import validate_registration
    validate_registration(foundation, release)
    from evidence_assistant_settings import validate_evidence_assistant
    validate_evidence_assistant(release)
    from release_capabilities import validate_capabilities
    validate_capabilities(release)
    return foundation, release


def invoke(lane, backend_path, inputs_path, action, before_apply=None):
    if lane not in ('foundation', 'application') or action not in ('plan', 'apply', 'output', 'approved-apply'):
        raise SafeFailure('Unsupported Terraform root or action.')
    if action == 'approved-apply' and lane != 'application':
        raise SafeFailure('Unattended apply is restricted to the application root.')
    env = clean_environment()
    backend = json.loads(Path(backend_path).read_text())
    validate_backend(backend)
    if lane == 'application' and backend['environment'] == 'production':
        raise SafeFailure('Production application deployment is not enabled.')
    inputs = json.loads(Path(inputs_path).read_text())
    if lane == 'application':
        target, _ = validate_release(inputs)
    else:
        target = validate_foundation(inputs)
    if any(target[k] != backend[k] for k in ('subscription_id', 'tenant_id', 'environment')):
        raise SafeFailure('Backend and infrastructure environment identities differ.')
    from hosted_target import require_hosted_backend
    require_hosted_backend(backend)
    if backend['resource_group'] == 'tonyai-prod-tfstate':
        from configure_oidc import az
        if any(k.startswith(('ARM_', 'AZURE_', 'AZAPI_')) and v for k, v in env.items()
               if k not in ('AZURE_SUBSCRIPTION_ID', 'AZURE_TENANT_ID', 'AZURE_CONFIG_DIR')):
            raise SafeFailure('Production requires a clean Azure CLI owner session without credential overrides.')
        account = az('account', 'show')
        if (account.get('id') != target['subscription_id'] or account.get('tenantId') != target['tenant_id']
                or az('ad', 'signed-in-user', 'show').get('id') != target['owner_object_id']):
            raise SafeFailure('Production requires the signed-in owner account.')
    # Both tuples are valid Terraform inputs. Never reopen a mutable owner file
    # after choosing the backend, even if it changes during init.
    with tempfile.TemporaryDirectory(prefix='tonyai-terraform-') as directory:
        snapshot = Path(directory) / 'validated.tfvars.json'
        snapshot.write_text(json.dumps(inputs))
        if backend['environment'] == 'production':
            env['TF_DATA_DIR'] = str(Path(directory) / 'metadata')
        return _run(lane, backend, target, snapshot, action, env, before_apply)


def check_bootstrap_plan(plan):
    """An empty-foundation apply must never revert a subsequent release."""
    if (plan.get('complete') is not True or plan.get('errored') or plan.get('resource_drift')
            or plan.get('deferred_changes') or not isinstance(plan.get('resource_changes'), list)):
        raise SafeFailure('Reconcile the incomplete or drifted production foundation first.')
    for item in plan['resource_changes']:
        change = item['change']
        if (change['actions'] not in (['no-op'], ['create']) or change.get('importing')
                or item.get('previous_address') or item['type'] != 'azapi_resource'
                or item['name'] not in {'group', 'registry', 'logs', 'environment', 'vault',
                                        'diagnostics', 'identity', 'join_role', 'grant'}
                or (item['name'] == 'grant' and item['index'] not in {'pull-api', 'pull-web', 'owner_secrets'})):
            raise SafeFailure('Production bootstrap permits only initial foundation creates. Stop and review.')


def _run(lane, backend, target, inputs_path, action, env, before_apply):
    infra = ROOT / 'infra'
    if os.path.lexists(infra / 'production-permit.json') or any((infra / 'terraform').glob('*/release-inputs.json')):
        raise SafeFailure('Stray release inputs or production permit. Stop for owner review.')
    folder = ROOT / 'infra' / 'terraform' / lane
    # Never load .auto.tfvars, override files or environment settings from another session.
    if any(folder.glob('*.auto.tfvars*')) or any(folder.glob('*override.tf*')) or any((folder / name).exists() for name in ('terraform.tfvars', 'terraform.tfvars.json')):
        raise SafeFailure('Remove ambient variable/override files from the Terraform root.')
    env.update(ARM_SUBSCRIPTION_ID=target['subscription_id'], ARM_TENANT_ID=target['tenant_id'])
    base = ['terraform', '-chdir=' + str(folder)]
    def call(args):
        if subprocess.run(base + args, env=env, check=False).returncode:
            raise SafeFailure('Terraform failed; correct the cause and resume with the same inputs.')
    call(['init', '-reconfigure', '-input=false', '-lockfile=readonly',
          '-backend-config=use_azuread_auth=true',
          '-backend-config=tenant_id=' + target['tenant_id'],
          '-backend-config=subscription_id=' + target['subscription_id'],
          '-backend-config=storage_account_name=' + backend['storage_account'],
          '-backend-config=container_name=' + lane,
          '-backend-config=key=' + target['environment'] + '.tfstate'])
    if action == 'output':
        call(['output', '-json', 'application_contract'])
        if lane == 'foundation':
            call(['output', '-json', 'dns_contract'])  # LP2-04: nonsecret records the owner enters
        return
    if lane == 'foundation' and backend['resource_group'] == 'tonyai-prod-tfstate' and action == 'apply':
        with tempfile.TemporaryDirectory(prefix='tonyai-bootstrap-') as directory:
            plan = Path(directory) / 'initial.tfplan'
            call(['plan', '-input=false', '-lock-timeout=60s',
                  '-var-file=' + str(Path(inputs_path).resolve()), '-out=' + str(plan)])
            checksum = hashlib.sha256(plan.read_bytes()).digest()
            result = subprocess.run(base + ['show', '-json', str(plan)], env=env, capture_output=True, check=False)
            if result.returncode:
                raise SafeFailure('Cannot inspect production bootstrap plan.')
            check_bootstrap_plan(json.loads(result.stdout))
            if (not sys.stdin.isatty() or input('Apply this exact initial foundation plan? Type yes: ') != 'yes'
                    or checksum != hashlib.sha256(plan.read_bytes()).digest()):
                raise SafeFailure('Initial plan changed or declined.')
            call(['apply', '-input=false', '-lock-timeout=60s', str(plan)])
        return
    if action == 'approved-apply' or (action == 'apply' and before_apply):
        # The protected environment reviewer approves the release before this
        # job starts. Apply exactly this plan; never silently re-plan at apply.
        # A private temporary directory is deleted even after a failed apply.
        with tempfile.TemporaryDirectory(prefix='tonyai-plan-') as directory:
            plan = str(Path(directory) / 'application.tfplan')
            call(['plan', '-input=false', '-lock-timeout=60s',
                  '-var-file=' + str(Path(inputs_path).resolve()), '-out=' + plan])
            if action != 'approved-apply':
                call(['show', '-no-color', plan])
                if input('Apply this saved plan after draining the API? Type yes: ').strip() != 'yes':
                    raise SafeFailure('Apply declined; API was not drained.')
            if before_apply:
                before_apply()
            call(['apply', '-input=false', '-lock-timeout=60s', plan])
        return
    call([action, *([] if action == 'apply' else ['-input=false']), '-lock-timeout=60s', '-var-file=' + str(Path(inputs_path).resolve())])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('lane', choices=['foundation', 'application'])
    parser.add_argument('action', choices=['plan', 'apply', 'output'])
    parser.add_argument('--backend', required=True)
    parser.add_argument('--inputs', required=True)
    args = parser.parse_args()
    try:
        if (args.lane, args.action) == ('application', 'apply'):
            raise SafeFailure('Apply the application through deploy-apps.sh: it checks what is live and drains the API first.')
        invoke(args.lane, args.backend, args.inputs, args.action)
    except SafeFailure as error:
        sys.exit('FAIL: ' + str(error))
    except Exception:
        sys.exit('FAIL: configuration invalid; details withheld.')
