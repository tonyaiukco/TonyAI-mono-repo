"""GET-only synthetic containment probes. Requires a verified owner and one approval per request."""

import base64
import getpass
import hashlib
import json
import sys
import time
import warnings
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

from check_browser_key import validate
from cloud_ops import BUCKETS
from production_authority import PRIVATE, Owner, digest, load_private, save_private
from production_qualification import API, check, matched, require_checks
from secure_transport import NoRedirect

UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
FIELDS = ('organisation', 'user', 'allowed', 'ungranted')
EXTENSIONS = {'evidence': 'pdf', 'company-logos': 'png', 'import-sources': 'csv', 'report-artifacts': 'pdf'}


def fixture_inventory(plan):
    """The reviewed IDs come from audited synthetic provisioning after reconciliation."""
    check(matched(UUID, plan['run']) and len(plan['tenants']) == 2, 'synthetic fixture shape')
    check(
        {tenant.get('role') for tenant in plan['tenants']} == {'standard_user', 'super_admin'},
        'distinct probe roles',
    )
    ids = [plan['run'], plan['disabled_user']]
    for tenant in plan['tenants']:
        ids.extend(tenant[k] for k in FIELDS)
    check(
        all(matched(UUID, value) for value in ids) and len(set(ids)) == len(ids),
        'unique synthetic fixture identifiers',
    )
    paths = {
        bucket: 'production-probe/' + plan['run'] + '/private.' + EXTENSIONS[bucket] for bucket in BUCKETS
    }
    grants = sorted([t['organisation'], t['user'], t['allowed']] for t in plan['tenants'])
    objects = plan['object_checks']
    check(
        set(objects) == set(BUCKETS)
        and all(
            type(v['size']) is int
            and 0 < v['size'] <= BUCKETS[bucket][0]
            and matched('[a-f0-9]{64}', v['sha256'])
            for bucket, v in objects.items()
        ),
        'reviewed object hashes',
    )
    return {
        'object_checks': objects,
        'roles': sorted([t['user'], t['role']] for t in plan['tenants']),
        'ids': sorted(ids[1:]),
        'objects': paths,
        'grants': grants,
    }


def absence_query(plan):
    """Print only in the owner's private SQL editor. All interpolated identifiers are validated UUIDs."""
    inventory = fixture_inventory(plan)
    ids = ','.join("'" + value + "'" for value in inventory['ids'])
    return f"""WITH fixture AS (SELECT unnest(ARRAY[{ids}]::uuid[]) AS id)
SELECT
  (SELECT count(*) FROM public.organisations WHERE id IN (SELECT id FROM fixture)) AS organisations,
  (SELECT count(*) FROM public.subsidiaries WHERE id IN (SELECT id FROM fixture)
      OR organisation_id IN (SELECT id FROM fixture)) AS companies,
  (SELECT count(*) FROM auth.users WHERE id IN (SELECT id FROM fixture)) AS users,
  (SELECT count(*) FROM auth.identities WHERE user_id IN (SELECT id FROM fixture)) AS identities,
  (SELECT count(*) FROM public.profiles WHERE id IN (SELECT id FROM fixture)
      OR organisation_id IN (SELECT id FROM fixture)) AS profiles,
  (SELECT count(*) FROM public.organisation_memberships WHERE profile_id IN (SELECT id FROM fixture)
      OR organisation_id IN (SELECT id FROM fixture)) AS memberships,
  (SELECT count(*) FROM public.user_subsidiary_access WHERE user_id IN (SELECT id FROM fixture)
      OR organisation_id IN (SELECT id FROM fixture) OR subsidiary_id IN (SELECT id FROM fixture)) AS grants,
  (SELECT count(*) FROM storage.objects WHERE starts_with(name, 'production-probe/{plan['run']}/')) AS objects;"""


def require_absence(record):
    check(
        set(record)
        == {
            'organisations',
            'companies',
            'users',
            'identities',
            'profiles',
            'memberships',
            'grants',
            'objects',
        }
        and all(type(n) is int and n == 0 for n in record.values()),
        'synthetic inventory not empty',
    )


def require_probe_receipt(receipt, *, project_ref, source_sha, manifest_sha256):
    check(
        receipt['target']
        == dict(project_ref=project_ref, source_sha=source_sha, manifest_sha256=manifest_sha256),
        'probe binding',
    )
    check(
        matched('[a-f0-9]{64}', receipt['inventory_sha256'])
        and receipt['counts'] == {'rls': 2, 'api': 6, 'disabled': 1, 'storage': 2 * len(BUCKETS)},
        'containment checks',
    )
    check(isinstance(receipt.get('cleanup'), dict), 'independent cleanup readback')
    cleanup = receipt['cleanup']
    # Only the freshly queried absence counts authorize release.
    check(
        cleanup['removed_inventory_sha256'] == receipt['inventory_sha256']
        and cleanup['remaining_ids'] == []
        and cleanup['remaining_objects'] == [],
        'exact cleanup inventory',
    )
    require_checks(
        cleanup,
        'audit_preserved',
        'accounts_removed',
        'grants_removed',
        'no_extra_mutations',
        'baseline_reverified',
        'storage_absence_verified',
    )


def _get(url, headers):
    # Pin all requests to a constructed origin, never follow Location, never print a response.
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        response = opener.open(Request(url, headers=headers), timeout=30)
    except HTTPError as error:
        response = error
    with response:
        raw = response.read(65537)
        check(len(raw) <= 65536, 'probe response size')
        return response.code, json.loads(raw)


def _validate_token(token, origin, user):
    # Preflight only. The hosted API/PostgREST verify signatures and enforce authorization.
    check(matched(r'[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', token), 'session format')
    claims = json.loads(base64.urlsafe_b64decode(token.split('.')[1] + '==='))
    check(
        claims['role'] == 'authenticated'
        and claims['sub'] == user
        and claims['iss'] == origin + '/auth/v1'
        and claims['aud'] == 'authenticated'
        and claims['exp'] > time.time(),
        'production synthetic session',
    )


def _hidden(label):
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        return getpass.getpass(label)


def positive_objects(owner, inventory):
    from production_release import production_db

    objects = production_db(owner).objects
    for bucket, path in inventory['objects'].items():
        attrs = inventory['object_checks'][bucket]
        data = objects.transfer((bucket, path), attrs)
        check(
            len(data) == attrs['size'] and hashlib.sha256(data).hexdigest() == attrs['sha256'],
            'fixture object readback',
        )


def run(owner, plan):
    target = plan['target']
    check(
        owner.verified
        and set(target) == {'project_ref', 'source_sha', 'manifest_sha256'}
        and owner.ref != owner.policy['qa_project_ref']
        and owner.ref == target['project_ref']
        and matched('[a-z]{20}', owner.ref)
        and matched('[0-9a-f]{40}', target['source_sha'])
        and matched('[0-9a-f]{64}', target['manifest_sha256'])
        and digest(plan) == owner.review['probe_sha256'],
        'probe target',
    )
    require_checks(
        plan,
        'transfer_sealed',
        'ingress_restricted',
        'audited_fixtures_only',
        'two_single_grant_users',
        'disabled_user_verified',
        'all_subsidiaries_exist',
        'four_objects_verified',
    )
    require_absence(plan['before'])
    expected = fixture_inventory(plan)
    check(plan['created'] == expected, 'created fixture inventory')
    positive_objects(owner, expected)
    origin = 'https://' + owner.ref + '.supabase.co'
    key = _hidden('Production browser key: ')
    check(validate(key, owner.ref), 'public probe key')
    counts = dict(rls=0, api=0, disabled=0, storage=0)

    def read(kind, url, headers):
        owner.confirm(
            'synthetic ' + kind + ' GET ' + str(counts[kind] + 1), [owner.review['probe_sha256'], url]
        )
        status, body = _get(url, headers)
        counts[kind] += 1
        return status, body

    for index, tenant in enumerate(plan['tenants']):
        token = _hidden('Synthetic user ' + str(index + 1) + ' JWT: ')
        _validate_token(token, origin, tenant['user'])
        bearer = {'Authorization': 'Bearer ' + token}
        headers = {**bearer, 'apikey': key}
        # Filter to the full reviewed four-company fixture set, never enumerate customer rows.
        ids = [t[k] for t in plan['tenants'] for k in ('allowed', 'ungranted')]
        query = '/rest/v1/subsidiaries?select=id&id=in.(' + ','.join(ids) + ')'
        status, rows = read('rls', origin + query, headers)
        check(status == 200 and rows == [{'id': tenant['allowed']}], 'RLS isolation')
        for company in (tenant['allowed'], tenant['ungranted'], plan['tenants'][1 - index]['allowed']):
            status, body = read('api', API + '/api/v1/subsidiaries/' + company, bearer)
            if company == tenant['allowed']:
                check(status == 200 and body['id'] == company, 'API positive control')
            else:
                check(status == 404 and body['code'] == 'subsidiary_not_found', 'API isolation')
        for bucket, path in expected['objects'].items():
            url = origin + '/storage/v1/object/authenticated/' + bucket + '/' + path
            status, body = read('storage', url, headers)
            check(
                status in (400, 403, 404)
                and body.get('code', body.get('error')) in ('NoSuchKey', 'AccessDenied'),
                'private Storage isolation',
            )
    token = _hidden('Disabled synthetic user pre-disable JWT: ')
    _validate_token(token, origin, plan['disabled_user'])
    status, body = read('disabled', API + '/api/v1/me', {'Authorization': 'Bearer ' + token})
    check(status == 401 and body['code'] == 'account_disabled', 'disabled account')
    return dict(target=target, inventory_sha256=digest(expected), counts=counts)


def main():
    try:
        if sys.argv[1:] == ['--absence-sql']:
            print(absence_query(load_private(PRIVATE / 'probe-plan.json')))
            return
        check(not sys.argv[1:], 'unexpected command')
        owner = Owner.load()
        owner.verify()
        plan = load_private(PRIVATE / 'probe-plan.json')
        from production_evidence import attest

        candidate = load_private(PRIVATE / 'candidate.json')
        check(digest(candidate) == owner.review['candidate_sha256'], 'probe candidate')
        attest(PRIVATE, owner, candidate, 'probe-plan', plan)
        receipt = run(owner, plan)
        save_private(PRIVATE / ('probe-' + plan['run'] + '.json'), receipt)
        print('PASS: synthetic reads. Independent fixture cleanup evidence required.')
    except (Exception, KeyboardInterrupt):
        sys.exit('STOP: production probe incomplete. Review and reconcile all fixtures privately.')


if __name__ == '__main__':
    main()
