"""Restrict Auth after TLS or transition during the approved first opening."""

import getpass
import sys
import warnings

from auth_settings import validate_managed_auth_settings
from production_authority import PRIVATE, Owner, digest, load_private
from production_evidence import auth_config_digest, verify_auth
from production_qualification import HOSTS, auth_after_binding, check, require_cutover
from public_hosts import generated_origins
from secure_transport import json_request


def reconcile(owner, records, token, candidate, origins):
    require_cutover(owner, candidate, 'restrict-auth')
    review = owner.review
    check(
        owner.verified
        and owner.ref != owner.policy['qa_project_ref']
        and token
        and review['certified_dns_sha256'] == digest(records),
        'approved TLS input',
    )
    domain = review['default_domain']
    desired = auth_after_binding(records, default_domain=domain, verification_id=review['verification_id'])
    generated = generated_origins(dict(default_domain=domain, environment='production', prefix='tonyaiprod'))[
        'web'
    ]
    url = 'https://api.supabase.com/v1/projects/' + owner.ref + '/config/auth'
    owner.confirm('read production Auth policy', [url, digest(records)])
    current = json_request(url, token=token)
    bound = current.get('site_url') == desired['site_url']
    enabled = current.get('external_email_enabled')
    check(type(enabled) is bool, 'email provider state')
    validate_managed_auth_settings(current, generated, HOSTS['web'] if bound else None, email_enabled=enabled)
    check(auth_config_digest(dict(current, external_email_enabled=False)) == review.get('auth_config_sha256')
          and auth_config_digest(dict(current, external_email_enabled=True)) == review.get('open_auth_config_sha256'),
          'reviewed provider settings')
    changes = {k: desired[k] for k in ('site_url', 'uri_allow_list', 'external_email_enabled')}
    if any(current.get(k) != changes[k] for k in changes):
        owner.confirm('restrict production Auth and bind redirects', [url, changes, digest(candidate)])
        json_request(url, 'PATCH', token=token, body=changes)
    verify_auth(owner, origins, token=token)


def main():
    try:
        owner = Owner.load()
        owner.verify()
        records = load_private(PRIVATE / 'certified-dns.json')
        with warnings.catch_warnings():
            warnings.simplefilter('error', getpass.GetPassWarning)
            token = getpass.getpass('Production management token: ')
        reconcile(owner, records, token, load_private(PRIVATE / 'candidate.json'),
                  load_private(PRIVATE / 'restricted-origins.json'))
        print('PASS: restricted production Auth verified.')
    except (Exception, KeyboardInterrupt):
        sys.exit('STOP: Auth transition incomplete. Review current settings before any retry.')


if __name__ == '__main__':
    main()
