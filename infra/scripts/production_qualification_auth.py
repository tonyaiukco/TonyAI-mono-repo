"""Owner-only, separately approved public Auth URL transition after private TLS qualification."""

import getpass
import sys
import warnings

from auth_settings import validate_managed_auth_settings
from production_authority import PRIVATE, Owner, digest, load_private
from production_qualification import HOSTS, auth_after_binding, check
from public_hosts import generated_origins
from secure_transport import json_request


def reconcile(owner, records, token):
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
    changes = {k: desired[k] for k in ('site_url', 'uri_allow_list')}
    if any(current.get(k) != changes[k] for k in changes):
        # An unexpected allowlist or any unrelated drift requires separate investigation.
        validate_managed_auth_settings(current, generated)
        owner.confirm('patch production Auth site URL and redirect list', [url, changes])
        json_request(url, 'PATCH', token=token, body=changes)
        owner.confirm('verify production Auth policy', [url, digest(records)])
        current = json_request(url, token=token)
    validate_managed_auth_settings(current, generated, HOSTS['web'])


def main():
    try:
        owner = Owner.load()
        owner.verify()
        records = load_private(PRIVATE / 'certified-dns.json')
        with warnings.catch_warnings():
            warnings.simplefilter('error', getpass.GetPassWarning)
            token = getpass.getpass('Production management token: ')
        reconcile(owner, records, token)
        print('PASS: managed production Auth origins verified. Public readbacks remain separate.')
    except (Exception, KeyboardInterrupt):
        sys.exit('STOP: Auth transition incomplete. Review current settings before any retry.')


if __name__ == '__main__':
    main()
