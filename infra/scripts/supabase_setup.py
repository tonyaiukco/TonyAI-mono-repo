#!/usr/bin/env python3
"""Owner-only Supabase creation/configuration; all secret values stay in memory or Key Vault."""
import argparse
import getpass
import json
from pathlib import Path
import re
import sys
from cloud_ops import provision_buckets
from operation_journal import Journal
from pooler import SafeFailure
from runtime_urls import transfer_urls
from supabase_keys import select_keys
from secure_transport import Vault, json_request
from supabase_project import (PRODUCTION_JOURNAL, ensure_project, production_binding,
                              validate_project, validate_production_journal)
from auth_settings import auth_policy_digest
from supabase_auth import configure_auth, ensure_signing_key


def transfer_runtime(api, vault, ref, journal):
    public, backend = select_keys(api('/v1/projects/' + ref + '/api-keys?reveal=true'), ref)
    identity = vault.put('supabase-service-role-key', backend, {'project': ref})
    versions = transfer_urls(api, vault, ref, journal)
    versions['backend_secret_version'] = identity.rsplit('/', 1)[1]
    provision_buckets('https://' + ref + '.supabase.co/storage/v1', backend)
    return public, versions


def confirm_auth_change(names):
    """Production only: the owner sees which settings differ before the first write. Names, never values."""
    print('These production Auth settings differ from the policy: ' + ', '.join(names) + '.')
    if input('Write the policy to production? Type yes: ').strip() != 'yes':
        raise SafeFailure('Declined; production Auth is unchanged.')


def run(args):
    config = json.loads(Path(args.config).read_text())
    required = {'organization_id', 'organization_slug', 'name', 'vault', 'web_origin'}
    if set(config) - {'public_web_host'} != required or not all(isinstance(v, str) and v and '<' not in v for v in config.values()):
        raise SafeFailure('Complete the nonsecret Supabase configuration first.')
    if not all(re.fullmatch(r'[a-zA-Z0-9_-]+', config[k]) for k in ('organization_id', 'organization_slug', 'name')):
        raise SafeFailure('Invalid project or organization identifier.')
    from terraform_run import clean_environment
    from deployment_policy import production_scope
    from foundation_contract import validate_foundation, validate_opened_production
    from session_resources import restore
    from public_hosts import is_public_host
    clean_environment()
    reconcile_only = getattr(args, 'reconcile_auth_only', False)
    inputs = json.loads(Path(args.foundation).read_text())
    # Setup accepts only an empty production foundation; its Auth policy changes only once it is open.
    opened = reconcile_only and isinstance(inputs.get('config'), dict) and production_scope(inputs['config'])
    foundation = (validate_opened_production if opened else validate_foundation)(inputs)
    session = restore(foundation['subscription_id'], foundation['resource_group'])
    if (session['VAULT_NAME'] != config['vault'] or session['WEB_ORIGIN'] != config['web_origin']
            or session['AZURE_TENANT_ID'] != foundation['tenant_id']):
        raise SafeFailure('Supabase target does not match the verified Azure foundation.')
    public_web_host = config.get('public_web_host')
    policy = None
    if foundation.get('environment') == 'production':
        from hosted_target import production_target
        from production_terraform import HOSTS
        policy = production_target()
        if Path(args.journal).resolve() != PRODUCTION_JOURNAL:
            raise SafeFailure('Use the independent production setup journal.')
        target = {k: v for k, v in config.items() if k != 'public_web_host'}
        if (not getattr(args, 'billing_approved', False)
                or {**target, 'qa_project_ref': policy['qa_project_ref']} != production_binding(policy, session['WEB_ORIGIN'])):
            raise SafeFailure('Production requires billing approval, the reviewed project and generated web origin only.')
        # Without the public host the policy would take app.tonyai.io out of the sign-in and reset links.
        if reconcile_only and public_web_host != HOSTS['web']:
            raise SafeFailure('Production Auth needs "public_web_host": "' + HOSTS['web'] + '" in the configuration.')
        if not reconcile_only and public_web_host is not None:
            raise SafeFailure('First-time production setup takes no public web host.')
        config['qa_project_ref'] = policy['qa_project_ref']
    elif config['name'].lower().startswith('tonyaiprod') or Path(args.journal).resolve() == PRODUCTION_JOURNAL:
        raise SafeFailure('Reserved production project or journal.')
    hosts = foundation.get('public_hosts') or {}
    # Before any key is revealed: only the foundation's certified web host may become the site URL.
    if public_web_host is not None and (not is_public_host(public_web_host) or public_web_host != hosts.get('web')
                                        or hosts.get('certificates') is not True):
        raise SafeFailure("public_web_host must be the foundation's web host, and only once its certificate exists.")
    if not sys.stdin.isatty():
        raise SafeFailure('Use a private interactive terminal for hidden token entry.')
    token = getpass.getpass('Supabase management token (hidden, memory only): ')
    if not token:
        raise SafeFailure('A management token is required.')
    def api(path, method='GET', body=None):
        if not path.startswith('/v1/projects'):
            raise SafeFailure('Unexpected management API path.')
        return json_request('https://api.supabase.com' + path, method, token, body)
    vault = Vault(config['vault'])
    # The journal stays bound to the original target; a later public host must not orphan it.
    journal = Journal(args.journal, {k: v for k, v in config.items() if k != 'public_web_host'})
    try:
        if policy:
            validate_production_journal(journal.data, policy, session['WEB_ORIGIN'])
            org = json_request('https://api.supabase.com/v1/organizations/' + config['organization_slug'], 'GET', token)
            if org.get('id') != config['organization_id'] or org.get('plan') != 'pro':
                raise SafeFailure('Production needs the reviewed Pro organization.')
        if reconcile_only and (journal.data.get('configured') is not True
                               or not re.fullmatch(r'[a-z]{20}', journal.data.get('project_ref') or '')):
            raise SafeFailure('Auth-only reconciliation requires a completed journal with its saved project reference.')
        ref = ensure_project(api, vault, journal)
        project = api('/v1/projects/' + ref)
        if policy and validate_project(project, journal.data['target']) != ref:
            raise SafeFailure('Production project changed before setup.')
        if project.get('status') != 'ACTIVE_HEALTHY':
            raise SafeFailure('Project is still provisioning; wait, then resume the same journal.')
        digest_label = ('Auth policy digest (record as the ' + ('production variable PRODUCTION' if policy else 'QA variable QA')
                        + '_AUTH_POLICY_DIGEST): ')
        if reconcile_only:
            public, _ = select_keys(api('/v1/projects/' + ref + '/api-keys?reveal=true'), ref)
            keys = api('/v1/projects/' + ref + '/config/auth/signing-keys')['keys']
            active = [key for key in keys if key.get('status') == 'in_use'
                      and key.get('algorithm') in ('ES256', 'RS256')]
            if len(active) != 1:
                raise SafeFailure('Auth reconciliation needs exactly one active asymmetric signing key; inspect before rotating.')
            configure_auth(api, ref, config['web_origin'], public, active[0]['id'], public_web_host=config.get('public_web_host'),
                           **({'confirm': confirm_auth_change} if policy else {}))
            print('PASS: existing hosted Auth policy and public JWKS reconciled; no secret transfer or key rotation.')
            # Printed only after configure_auth's private readback passed (pre-g5-security-hardening).
            print(digest_label + auth_policy_digest())
            return
        if journal.data.get('configured'):
            print('PASS: initial setup already completed; use verification/rotation runbooks for subsequent changes.')
            return
        public, versions = transfer_runtime(api, vault, ref, journal)
        signing = ensure_signing_key(api, ref, journal)
        configure_auth(api, ref, config['web_origin'], public, signing, public_web_host=config.get('public_web_host'))
        journal.set(versions=versions, configured=True)
        print('PASS: Stockholm project, private buckets, Auth/JWKS and vault bindings reconciled.')
        print(digest_label + auth_policy_digest())
        print('Project reference: ' + ref + '; version IDs are in the nonsecret journal.')
    finally:
        journal.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--journal', required=True)
    parser.add_argument('--foundation', required=True)
    parser.add_argument('--reconcile-auth-only', action='store_true',
                        help='Reconcile Auth on an already configured project; no provisioning or secret transfer.')
    parser.add_argument('--billing-approved', action='store_true', required=True)
    args = parser.parse_args()
    try:
        run(args)
    except SafeFailure as error:
        sys.exit('FAIL: ' + str(error))
    except Exception:
        sys.exit('FAIL: operation interrupted; details withheld. Resume the same journal.')
