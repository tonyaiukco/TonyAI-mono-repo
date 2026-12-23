"""Bind manual evidence to private bytes and local observations to the current release."""

import hashlib
import json
import re
from pathlib import Path

from production_authority import HASH, digest, first_copy, load_private, private_bytes, require
from production_probe import absence_query, fixture_inventory, require_absence
from production_qualification import require_jwks, require_no_demo

TRANSFER = (
    'legal_basis',
    'provider_paperwork',
    'rehearsal',
    'test_accounts_classified',
    'rollback_ready',
    'provider_logging_safe',
    'historical_payloads_reviewed',
    'gotrue_rehearsal',
)
STATUS = {
    'probe': 'READ_ONLY_QUERY_SUCCEEDED',
    'migrate': 'MIGRATIONS_CURRENT',
    'owner-check': 'PRIVILEGES_CHECKED',
    'runtime-check': 'PRIVILEGES_CHECKED',
}


def artifact(root, owner, candidate, gate, subject=None):
    """Hash the actual evidence file. Pins must come from the independent owner review."""
    pin = owner.review.get(gate)
    require(isinstance(pin, str) and re.fullmatch(HASH, pin), 'Missing evidence digest for ' + gate)
    path = root / ('proof-' + gate + '.json')
    raw = private_bytes(path)
    proof = json.loads(raw)
    require(
        hashlib.sha256(raw).hexdigest() == pin
        and proof.get('candidate') == digest(candidate)
        and proof.get('project_ref') == owner.ref
        and proof.get('gate') == gate
        and proof.get('subject') == digest(subject)
        and isinstance(proof.get('evidence'), dict)
        and proof['evidence'],
        'Private artifact mismatch for ' + gate,
    )
    if gate in ('rehearsal', 'gotrue_rehearsal'):
        result = proof['evidence']
        require(
            result.get('source_sha') == candidate['source']['source_sha']
            and result.get('helper_sha') == candidate['helper_sha']
            and result.get('suite') == ('postgres' if gate == 'rehearsal' else 'gotrue')
            and result.get('version')
            and type(result.get('exit_code')) is int
            and result.get('exit_code') == 0
            and type(result.get('tests')) is int
            and result['tests'] > 0
            and type(result.get('skipped')) is int
            and result.get('skipped') == 0
            and re.fullmatch(HASH, result.get('log_sha256', '')),
            'Incomplete isolated rehearsal proof.',
        )
        log = root / ('proof-' + gate + '.log')
        from production_rehearsal import verify_log

        raw_log = private_bytes(log)
        require(hashlib.sha256(raw_log).hexdigest() == result['log_sha256'], 'Rehearsal log mismatch.')
        verify_log(raw_log, candidate, result)
    return pin


def db_receipt(owner, candidate, op, result):
    version = (
        owner.review['database_secret_version']
        if op == 'runtime-check'
        else owner.journal['versions']['direct_url_version']
    )
    return dict(
        operation=op, candidate=digest(candidate), project_ref=owner.ref, version=version, result=result
    )


def db_gates(root, owner, candidate, *, before_migration=False):
    records = {}
    for op in ['probe'] if before_migration else STATUS:
        row = load_private(root / ('db-' + op + '.json'))
        result = row['result']
        require(
            row == db_receipt(owner, candidate, op, result) and result['status'] == STATUS[op],
            'Wrong database receipt for ' + op,
        )
        if op.endswith('-check'):
            require(
                result.get('identity') == ('postgres' if op == 'owner-check' else 'tonyai_runtime')
                and (op != 'owner-check' or result.get('library_skipped') == 0),
                'Wrong database identity or incomplete check.',
            )
        records[op] = digest(row)
    if 'first_copy' in owner.review and first_copy(owner.review, candidate['source']['source_sha']):
        if not before_migration:
            require(load_private(root / 'db-migrate.json')['result']['applied_count'] == 1,
                    'Expected exactly one first-copy migration.')
        return
    if before_migration:
        # The engine probe only establishes connectivity.
        artifact(root, owner, candidate, 'empty_target_verified', records)
    else:
        artifact(root, owner, candidate, 'migrations_verified', records['migrate'])
        artifact(root, owner, candidate, 'runtime_privileges_verified', records)


def verify_probe(root, owner, evidence, db):
    plan = load_private(root / 'probe-plan.json')
    require(digest(plan) == owner.review.get('probe_sha256'), 'Probe plan changed.')
    inventory = fixture_inventory(plan)
    probe = evidence['probe']
    saved = load_private(root / ('probe-' + plan['run'] + '.json'))
    require(
        saved == {k: v for k, v in probe.items() if k != 'cleanup'} and saved['target'] == plan['target'],
        'Probe receipt differs from recorded run.',
    )
    require(
        inventory == plan['created']
        and digest(inventory) == probe['inventory_sha256'] == probe['cleanup']['removed_inventory_sha256'],
        'Probe inventory mismatch.',
    )
    absence = absence_query(plan).rstrip(';')
    require_absence(db.query('SELECT to_jsonb(x) FROM (' + absence + ') x;'))
    demo = Path(__file__).with_name('hosted_no_demo_check.sql').read_text().strip().rstrip(';')
    require_no_demo(db.query('SELECT jsonb_agg(to_jsonb(x)) FROM (' + demo + ') x;'))
    return {tenant['organisation'] for tenant in plan['tenants']}, probe['cleanup']['retained_audit_sha256']


def verify_auth(owner, origins, *, opened=False, token=None):
    """Read only at the reviewed project. Never persist raw management settings."""
    import getpass

    from auth_settings import validate_auth_settings, validate_managed_auth_settings
    from cloud_ops import request, require_success
    from production_build import browser
    from production_qualification import HOSTS, _generated
    from secure_transport import json_request

    require(owner.verified and owner.ref == owner.review['project_ref'] != owner.policy['qa_project_ref'],
            'Wrong Auth target.')
    public = browser(owner, email_enabled=opened)
    require(public['NEXT_PUBLIC_SUPABASE_URL'] == 'https://' + owner.ref + '.supabase.co',
            'Unexpected production Auth origin.')
    if opened:
        origins = dict(origins, public=dict(origins['public'], external=dict(origins['public']['external'], email=True)),
                       managed=dict(origins['managed'], external_email_enabled=True))
    url = public['NEXT_PUBLIC_SUPABASE_URL'] + '/auth/v1/'
    key = public['NEXT_PUBLIC_SUPABASE_ANON_KEY']
    owner.confirm('compare production public Auth settings', url + 'settings')
    live = json.loads(require_success(request(url + 'settings', key=key)))
    validate_auth_settings(live, email_enabled=opened)
    require(digest(live) == digest(origins['public']), 'Public Auth settings differ from review.')
    owner.confirm('verify production public signing keys', url + '.well-known/jwks.json')
    keys = json.loads(require_success(request(url + '.well-known/jwks.json', key=key)))['keys']
    require_jwks(keys, owner.journal['signing_key_id'])
    require(digest(keys) == digest(origins['jwks']), 'Public signing keys differ from review.')
    endpoint = 'https://api.supabase.com/v1/projects/' + owner.ref + '/config/auth'
    owner.confirm('read management Auth, SMTP and hook configuration', endpoint)
    token = token or getpass.getpass('Production management token: ')
    require(token, 'Missing management access.')
    managed = json_request(endpoint, token=token)
    validate_managed_auth_settings(managed, _generated(owner.review['default_domain'])['web'], HOSTS['web'],
                                   email_enabled=opened)
    require(
        all(k in managed and digest(managed[k]) == digest(v) for k, v in origins['managed'].items()),
        'Managed Auth settings differ from review.',
    )
    # Bind exact provider and delivery settings in memory. Passwords, hook
    # signing keys and provider secrets never enter the evidence directory.
    require(
        auth_config_digest(dict(managed, external_email_enabled=False)) == owner.review.get('auth_config_sha256')
        and auth_config_digest(dict(managed, external_email_enabled=True)) == owner.review.get('open_auth_config_sha256'),
        'Management provider, SMTP or hook drift.',
    )


def auth_config_digest(managed):
    fields = (
        'disable_signup',
        'smtp_host',
        'smtp_port',
        'smtp_admin_email',
        'smtp_sender_name',
        'smtp_user',
        'hook_send_email_enabled',
        'hook_send_email_uri',
    )
    require(
        all(k in managed for k in fields) and type(managed['hook_send_email_enabled']) is bool,
        'Incomplete management Auth mail settings.',
    )
    require(managed['hook_send_email_enabled'] is False and not managed['hook_send_email_uri'],
            'SMTP or hook drift. Unexpected Send Email Hook.')
    return digest(
        {
            k: v
            for k, v in managed.items()
            if k in fields or (k.startswith(('external_', 'hook_')) and k.endswith(('_enabled', '_uri')))
        }
    )


def attestations(scope, data):
    """Each asserted flag needs its own reviewed bytes, bound to the complete document."""

    def flags(node, path):
        if not isinstance(node, dict):
            return
        for key, value in sorted(node.items()):
            if value is True or isinstance(value, dict):
                require(re.fullmatch('[a-zA-Z0-9_]+', key), 'Invalid attestation name.')
                name = path + '-' + key
                if value is True:
                    yield name, data
                else:
                    yield from flags(value, name)

    yield from flags(data, 'check-' + scope)


def attest(root, owner, candidate, scope, data):
    for gate, subject in attestations(scope, data):
        artifact(root, owner, candidate, gate, subject)


def post_import_receipt(owner, candidate, reconciled, result):
    require(
        result.get('status') == 'PRIVILEGES_CHECKED'
        and result.get('identity') == 'postgres'
        and type(result.get('library_skipped')) is int
        and result['library_skipped'] == 0,
        'Incomplete post-import owner reconciliation.',
    )
    return dict(
        db_receipt(owner, candidate, 'post-import-owner-check', result), reconciled_sha256=digest(reconciled)
    )


def verify_post_import(root, owner, candidate, reconciled):
    row = load_private(root / 'db-post-import-owner-check.json')
    require(
        row == post_import_receipt(owner, candidate, reconciled, row['result']),
        'Stale post-import owner reconciliation.',
    )
    artifact(root, owner, candidate, 'post_import_verified', row)
