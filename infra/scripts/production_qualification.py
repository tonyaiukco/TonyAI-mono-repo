"""Offline production qualification. Compare private owner readbacks, never fetch or open access."""

import re
from urllib.parse import parse_qs, urlsplit

from auth_settings import (
    managed_auth_settings,
    validate_auth_settings,
    validate_managed_auth_settings,
)
from mail_settings import validate_mail
from pooler import SafeFailure
from public_hosts import generated_origins

HOSTS = {'web': 'app.tonyai.io', 'api': 'api.tonyai.io'}
WEB, API = 'https://' + HOSTS['web'], 'https://' + HOSTS['api']
MONITORS = {'web': WEB + '/login', 'api': API + '/api/v1/health'}
LOCATIONS = {'emea-nl-ams-azr', 'emea-gb-db3-azr', 'emea-fr-pra-edge'}
DNS_STAGES = ('ownership', 'disabled', 'certificates', 'bound')
NO_DEMO = {
    'seed_auth_users',
    'seed_profiles',
    'demo_organisation',
    'internal_factor_releases',
    'demo_factor_rows',
    'overall',
}


def check(condition, gate):
    if not condition:
        raise SafeFailure('Production qualification refused at ' + gate + '.')


def matched(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def require_checks(record, *fields):
    for field in fields:
        check(record.get(field) is True, field)


def _generated(domain):
    check(matched(r'[a-z0-9-]+\.swedencentral\.azurecontainerapps\.io', domain), 'environment')
    return generated_origins(dict(prefix='tonyaiprod', environment='production', default_domain=domain))


def require_dns(stage, records, *, default_domain, verification_id):
    """Check each stage against independent foundation outputs before moving to the next."""
    generated = _generated(default_domain)
    check(
        stage in DNS_STAGES and set(records) == set(HOSTS) and matched('[a-zA-Z0-9-]+', verification_id),
        'DNS inputs',
    )
    for kind, host in HOSTS.items():
        row = records[kind]
        check(
            row['host'] == host
            and row['txt_name'] == 'asuid.' + host
            and row['txt_value'] == verification_id
            and row['cname'] == urlsplit(generated[kind]).hostname,
            'DNS ownership',
        )
        require_checks(
            row, 'authoritative', 'qa_dns_unchanged', 'unproxied', 'generated_restricted', 'custom_restricted'
        )
        binding = {
            'ownership': None,
            'disabled': 'Disabled',
            'certificates': 'Disabled',
            'bound': 'SniEnabled',
        }[stage]
        check(row['binding'] == binding, 'host binding')
        if stage in ('certificates', 'bound'):
            check(
                matched('[A-Za-z0-9_=-]+', row.get('validation_token'))
                and row.get('dnsauth_txt') == row['validation_token'],
                'authoritative _dnsauth TXT',
            )
            check(
                row['managed_host'] == host and row['certificate_state'] == 'Succeeded', 'managed certificate'
            )
        if stage == 'bound':
            check(
                row['tls_hostname'] == host and row['https_redirect'] == 'https://' + host,
                'TLS hostname and redirect',
            )
            require_checks(row, 'chain_valid', 'renewal_enabled', 'managed_binding_verified')


def require_cutover(owner, candidate, operation):
    from production_authority import digest

    review = owner.review
    check(
        owner.verified is True and review.get('project_ref') == owner.journal.get('project_ref') == owner.ref
        and owner.ref != owner.policy['qa_project_ref']
        and candidate.get('project_ref') == owner.ref
        and review.get('candidate_sha256') == digest(candidate)
        and review.get('approved_operation') == operation
        and review.get('access_closed') is True
        and 'activation_sha256' not in review,
        'approved operation on restricted production target',
    )
    if operation == 'open':
        check(review.get('opening_reviewed') is True, 'separate customer access approval')


def auth_after_binding(records, *, default_domain, verification_id):
    """Only derive the public Auth allowlist once both chains have passed."""
    require_dns('bound', records, default_domain=default_domain, verification_id=verification_id)
    return dict(managed_auth_settings(_generated(default_domain)['web'], HOSTS['web']), external_email_enabled=False)


def require_origins(readback, *, project_ref, default_domain, signing_key_id):
    generated = _generated(default_domain)['web']
    check(matched('[a-z]{20}', project_ref), 'Supabase project')
    project = 'https://' + project_ref + '.supabase.co'
    check(
        readback['browser_api'] == API + '/api/v1'
        and readback['browser_supabase'] == project
        and readback['app_url'] == WEB
        and readback['cors'] == [WEB, generated]
        and readback['issuer'] == project + '/auth/v1'
        and readback['audience'] == 'authenticated'
        and readback['jwks_url'] == project + '/auth/v1/.well-known/jwks.json',
        'origin and issuer',
    )
    validate_managed_auth_settings(readback['managed'], generated, HOSTS['web'], email_enabled=False)
    validate_auth_settings(readback['public'], email_enabled=False)
    require_jwks(readback['jwks'], signing_key_id)
    require_checks(
        readback,
        'qa_token_denied',
        'qa_cors_denied',
        'signup_denied',
        'direct_customer_auth_denied',
        'registration_disabled',
        'placeholder_consent_off',
        'unattended_email_off',
        'storage_private',
        'alternate_origins_restricted',
    )


def require_jwks(keys, signing_key_id):
    check(
        isinstance(signing_key_id, str)
        and signing_key_id
        and isinstance(keys, list)
        and sum(k['kid'] == signing_key_id for k in keys) == 1
        and all(
            (k['alg'], k['kty']) in {('ES256', 'EC'), ('RS256', 'RSA')}
            and not {'k', 'd', 'p', 'q', 'dp', 'dq', 'qi', 'oth'}.intersection(k)
            for k in keys
        ),
        'asymmetric JWKS',
    )


def require_smtp(readback, *, vault_name):
    config = validate_mail({'mail': readback['mail']})
    domain = readback['domain']
    check(
        matched(r'(?!qa\.|app\.|api\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.tonyai\.io', domain)
        and config['from'].split('@')[1] == domain
        and config['from'] == readback['approved_sender']
        and readback['data_location'] == 'Europe'
        and config['host'] == 'smtp.azurecomm.net'
        and config['port'] == 587
        and config['secure'] is False
        and config['user'] == 'tonyaiprod-production-smtp',
        'ACS sender',
    )
    check(
        matched('tonyaiprod[a-z0-9]{4,14}', vault_name)
        and readback['secret_uri']
        == 'https://'
        + vault_name
        + '.vault.azure.net/secrets/smtp-password/'
        + config['password_secret_version'],
        'SMTP version',
    )
    require_checks(
        readback,
        'domain_verified',
        'spf_verified',
        'dkim_verified',
        'dmarc_aligned',
        'qa_dns_unchanged',
        'workspace_mx_unchanged',
        'smtp_scope_verified',
        'api_only_secret',
        'starttls_required',
        'independent_principal',
    )


def inspect_link(kind, link):
    """Call only in memory. Never persist the input or dynamic URL components."""
    try:
        parsed = urlsplit(link)
        if (
            parsed.scheme == 'https'
            and parsed.netloc == HOSTS['web']
            and not re.search(r'[\s\x00-\x1f\x7f]', link)
        ):
            if kind == 'invite' and parsed.path == '/invitation' and not parsed.query:
                if re.fullmatch('token=[A-Za-z0-9_-]+', parsed.fragment):
                    return WEB + '/invitation'
            if kind == 'recovery' and parsed.path == '/auth/confirm' and not parsed.fragment:
                args = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
                if (
                    set(args) == {'token_hash', 'type'}
                    and args['type'] == ['recovery']
                    and len(args['token_hash']) == 1
                    and args['token_hash'][0]
                ):
                    return WEB + '/auth/confirm'
    except (TypeError, ValueError, AttributeError):
        pass
    raise SafeFailure('Invalid production message link.')


def require_delivery(mail):
    check(set(mail['messages']) == {'invite', 'recovery'}, 'both inbox receipts')
    for kind, path in [('invite', '/invitation'), ('recovery', '/auth/confirm')]:
        row = mail['messages'][kind]
        check(
            row['route'] == WEB + path
            and row['from'] == mail['approved_sender']
            and all(row[k] == 'pass' for k in ('spf', 'dkim', 'dmarc')),
            'message authentication',
        )
        require_checks(row, 'synthetic_recipient_approved', 'inbox', 'first_use_passed', 'replay_denied')


def require_monitoring(readback):
    require_checks(
        readback,
        'budget_approved',
        'operator_alert_received',
        'api_5xx_alert',
        'restart_alert',
        'storage_alert',
        'authenticated_smoke',
        'qa_scale_unchanged',
    )
    check(
        readback['readiness_url'] == API + '/api/v1/health/ready'
        and readback['readiness_status'] == 200
        and readback.get('operator_checks')
        == {kind: {'url': url, 'status': 200} for kind, url in MONITORS.items()},
        'readiness',
    )
    if 'tests' in readback:
        require_availability(readback)


def require_availability(readback):
    check(set(readback['tests']) == set(MONITORS), 'both availability tests')
    for kind, url in MONITORS.items():
        test = readback['tests'][kind]
        check(
            test['url'] == url
            and test['frequency_seconds'] == 900
            and set(test['locations_passed']) == LOCATIONS
            and len(test['locations_passed']) == 3,
            'availability test',
        )
        require_checks(test, 'enabled', 'ssl_check', 'routed_alert', 'alert_test_passed')


def require_no_demo(rows):
    check(
        len(rows) == len(NO_DEMO)
        and {row['name'] for row in rows} == NO_DEMO
        and all(type(row['found']) is int and row['found'] == 0 and row['verdict'] == 'PASS' for row in rows),
        'hosted no-demo check',
    )


def require_recovery(observed, *, project_ref):
    require_checks(
        observed,
        'database_verified',
        'file_bytes_verified',
        'object_metadata_verified',
        'auth_verified',
        'configuration_verified',
        'isolated_restore',
        'digests_match',
        'credentials_isolated',
        'mail_disabled',
    )
    check(
        matched('[a-z]{20}', observed['restore_project'])
        and observed['restore_project'] not in (project_ref, observed['qa_project']),
        'restore destination',
    )
    for metric in ('rpo', 'rto'):
        measured, maximum = observed[metric + '_seconds'], observed[metric + '_limit_seconds']
        check(type(measured) is int and type(maximum) is int and 0 <= measured <= maximum, metric)


def require_qualification(
    evidence, *, project_ref, source_sha, manifest_sha256, vault_name, registry_name, opening_approved=False
):
    """A pass is a prerequisite for a separately approved action. It never changes access."""
    try:
        target = evidence['target']
        check(
            matched('[a-f0-9]{40}', source_sha)
            and matched('[a-f0-9]{64}', manifest_sha256)
            and matched('tonyaiprod[a-z0-9]{4,14}', registry_name)
            and target['source_sha'] == source_sha
            and target['manifest_sha256'] == manifest_sha256
            and target['project_ref'] == project_ref
            and target['vault_name'] == vault_name
            and target['registry_name'] == registry_name
            and matched('[a-z]{20}', target['qa_project'])
            and target['qa_project'] != project_ref,
            'release binding',
        )
        require_checks(
            evidence,
            'legal_basis_verified',
            'provider_paperwork',
            'transfer_sealed',
            'counts_and_hashes_match',
            'qa_unchanged',
            'test_accounts_classified',
            'rollout_verified',
            'closed_until_authorized',
            'writers_paused',
            'cleanup_held',
            'dispatch_paused',
            'retries_paused',
            'delivery_control_passed',
            'silent_import_verified',
            'silent_resume_verified',
            'silent_opening_rehearsed',
        )
        require_dns(
            'bound',
            evidence['dns'],
            default_domain=target['default_domain'],
            verification_id=target['verification_id'],
        )
        require_origins(
            evidence['origins'],
            project_ref=project_ref,
            default_domain=target['default_domain'],
            signing_key_id=target['signing_key_id'],
        )
        require_smtp(evidence['mail'], vault_name=vault_name)
        require_delivery(evidence['mail'])
        require_monitoring(evidence['monitoring'])
        check(evidence['recovery']['qa_project'] == target['qa_project'], 'QA exclusion')
        require_recovery(evidence['recovery'], project_ref=project_ref)
        from production_probe import require_probe_receipt

        require_probe_receipt(
            evidence['probe'], project_ref=project_ref, source_sha=source_sha, manifest_sha256=manifest_sha256
        )
        require_no_demo(evidence['after_load'])
        # The release command queries no-demo again after fixture cleanup.
        check(opening_approved is True, 'separate customer access approval')
    except (KeyError, TypeError, AttributeError, ValueError, IndexError):
        raise SafeFailure('Incomplete or malformed production qualification evidence.') from None


def require_rollback(previous, *, current, registry_name, project_ref, approved=False):
    """Accept a known compatible production pair only. First release stays closed."""
    try:
        check(
            approved is True
            and current['first_release'] is False
            and previous
            and previous['source_sha'] != current['source_sha']
            and matched('tonyaiprod[a-z0-9]{4,14}', registry_name)
            and matched('[a-z]{20}', project_ref),
            'rollback authorization',
        )
        for record in (previous, current):
            check(
                record['project_ref'] == project_ref
                and record['environment'] == 'production'
                and matched('[a-f0-9]{40}', record['source_sha'])
                and matched('[a-f0-9]{64}', record['schema_sha256'])
                and set(record['images']) == set(HOSTS),
                'production release record',
            )
            for kind, image in record['images'].items():
                check(
                    matched(
                        re.escape(registry_name + '.azurecr.io/tonyai/' + kind) + '@sha256:[a-f0-9]{64}',
                        image,
                    ),
                    'rollback digest',
                )
        check(current['schema_sha256'] == previous['schema_sha256'], 'rollback schema')
        require_checks(previous, 'known_good', 'provenance_verified', 'secrets_compatible')
        require_checks(current, 'contained', 'data_intact', 'compatibility_verified')
        return dict(previous['images'])
    except (KeyError, TypeError, AttributeError, ValueError):
        raise SafeFailure('Missing or malformed rollback evidence.') from None
