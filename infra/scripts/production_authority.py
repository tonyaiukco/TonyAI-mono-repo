"""Manual production boundary. Imports do not read configuration or contact a provider."""

import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone

from bootstrap_backend import validate as validate_backend
from hosted_target import production_target
from pooler import SafeFailure
from supabase_project import PRODUCTION_JOURNAL, validate_production_journal

PRIVATE = PRODUCTION_JOURNAL.parent
SHA = r'[a-f0-9]{40}'
HASH = r'[a-f0-9]{64}'
VERSION = r'[a-f0-9]{32}'
DIGEST = 'sha256:' + HASH
GUID = r'[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}'


def require(condition, message):
    if not condition:
        raise SafeFailure(message)


def canonical(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, separators=(',', ':')).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def private_bytes(path):
    require(
        not path.is_symlink()
        and path.is_file()
        and path.stat().st_uid == os.getuid()
        and not path.stat().st_mode & 0o077,
        'Use a private regular owner file.',
    )
    return path.read_bytes()


def load_private(path):
    return json.loads(private_bytes(path))


def save_private(path, value):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as stream:
        stream.write(canonical(value))
        stream.flush()
        os.fsync(stream.fileno())


def check_shell(env):
    forbidden = (
        'ARM_',
        'AZURE_',
        'GITHUB_',
        'ACTIONS_',
        'SUPABASE_',
        'TF_',
        'NEXT_PUBLIC_',
        'PG',
        'AWS_',
        'AZAPI_',
        'OIDC_',
        'GIT_CONFIG_',
        'DOCKER_',
    )
    require(
        not any(
            value
            and (
                name.startswith(forbidden)
                or name
                in {
                    'CI',
                    'DEBUG',
                    'DATABASE_URL',
                    'DIRECT_URL',
                    'NODE_OPTIONS',
                    'GIT_DIR',
                    'GIT_WORK_TREE',
                    'ACR_HOST',
                    'ACR_NAME',
                    'RESOURCE_GROUP',
                    'VAULT_NAME',
                    'ALLOW_INSECURE_LOCAL_AUTH',
                }
            )
            for name, value in env.items()
        ),
        'Use an isolated personal owner shell.',
    )


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    require(parsed.utcoffset() == timezone.utc.utcoffset(None), 'Use UTC timestamps.')
    return parsed


def approve(operation, binding):
    """Never read a yes flag, pipeline variable or stored approval."""
    require(sys.stdin.isatty() and sys.stdout.isatty(), 'A private terminal is required.')
    challenge = 'approve ' + digest(binding)[:16]
    print('Production operation:', operation, flush=True)
    require(
        input('Only after separate owner approval, type "' + challenge + '" or stop: ') == challenge,
        'Operation not approved.',
    )


def _unique_fields(pairs):
    require(len(dict(pairs)) == len(pairs), 'Provider read failed. Duplicate error fields.')
    return dict(pairs)


def azure(*args):
    result = subprocess.run(
        ['az', *args, '--only-show-errors', '--output', 'json'], capture_output=True, timeout=90, check=False
    )
    if result.returncode and any('/roleEligibilityScheduleInstances?' in arg for arg in args):
        # Azure CLI 2.91 wraps the JSON in its HTTP reason. Only this failed
        # command can produce a tuple. A successful JSON response cannot.
        match = re.fullmatch(rb'ERROR: ([A-Za-z ]+)\((\{[^\r\n]*\})\)\r?\n?', result.stderr)
        if match and not result.stdout:
            try:
                payload = json.loads(match[2].decode(), object_pairs_hook=_unique_fields)
            except (UnicodeError, ValueError):
                payload = None
            if isinstance(payload, dict) and set(payload) == {'error'}:
                return match[1].decode(), payload
    require(result.returncode == 0, 'Provider read failed. Stop and review before retry.')
    return json.loads(result.stdout)


def check_target(policy, backend, journal, review):
    require(
        backend.get('resource_group') == policy['backend_resource_group']
        and backend.get('storage_account') == policy['backend_storage_account']
        and backend.get('application_object_id') == ''
        and all(
            backend.get(k) == policy[k]
            for k in ('owner_object_id', 'subscription_id', 'tenant_id', 'environment')
        ),
        'Independent production backend required.',
    )
    validate_backend(backend)
    domain = review['default_domain']
    require(
        re.fullmatch(r'[a-z0-9-]+\.swedencentral\.azurecontainerapps\.io', domain),
        'Production environment domain missing.',
    )
    validate_production_journal(journal, policy, 'https://tonyaiprod-production-web.' + domain)
    require(
        journal.get('configured') is True
        and journal['project_ref'] == review['project_ref']
        and journal['versions'] == review['versions']
        and journal['url_checkpoint']['direct_url_version'] == journal['versions']['direct_url_version']
        and all(
            re.fullmatch(VERSION, journal['versions'][k])
            for k in ('direct_url_version', 'backend_secret_version')
        )
        and review['policy_sha256'] == digest(policy)
        and review['backend_sha256'] == digest(backend),
        'Wrong or incomplete production target.',
    )


def role_inventory(response):
    require(not response.get('nextLink') and response['value'], 'Incomplete role assignment readback.')
    keys = (
        'scope',
        'principalId',
        'principalType',
        'roleDefinitionId',
        'condition',
        'conditionVersion',
        'delegatedManagedIdentityResourceId',
    )
    rows = [dict(id=item['id'], **{k: item['properties'].get(k) for k in keys}) for item in response['value']]
    require(
        all(
            row['scope']
            and row['principalId']
            and row['roleDefinitionId']
            and row['principalType'] in ('User', 'ServicePrincipal')
            for row in rows
        ),
        'Group or unresolved grant requires a new effective access review.',
    )
    return sorted(rows, key=lambda row: row['id'])


def verify_roles(response, expected, forbidden):
    rows = role_inventory(response)
    require(
        all(row['principalId'].lower() not in forbidden for row in rows) and rows == expected,
        'Unexpected inherited, resource or QA grant.',
    )


def _credential_metadata(record):
    """Use credential identifiers and validity windows only. Never persist secret hints or keys."""
    result = {}
    for field in ('passwordCredentials', 'keyCredentials'):
        rows = record.get(field)
        require(
            isinstance(rows, list)
            and all(
                isinstance(r, dict) and r.get('keyId') and 'startDateTime' in r and 'endDateTime' in r
                for r in rows
            ),
            'Missing application credential metadata.',
        )
        result[field] = sorted(
            [{k: r[k] for k in ('keyId', 'startDateTime', 'endDateTime')} for r in rows],
            key=lambda item: item['keyId'],
        )
    return result


def _principal_credentials(read, principal_id, managed, tenant):
    require(re.fullmatch(GUID, principal_id), 'Invalid reviewed service principal.')
    projection = (
        '{id:id,appId:appId,appOwnerOrganizationId:appOwnerOrganizationId,servicePrincipalType:servicePrincipalType,'
        'passwordCredentials:passwordCredentials[].{keyId:keyId,startDateTime:startDateTime,endDateTime:endDateTime},'
        'keyCredentials:keyCredentials[].{keyId:keyId,startDateTime:startDateTime,endDateTime:endDateTime}}'
    )
    principal = read(
        'service principal credential metadata',
        'ad',
        'sp',
        'show',
        '--id',
        principal_id,
        '--query',
        projection,
    )
    client = str(principal.get('appId')).lower()
    require(
        str(principal.get('id')).lower() == principal_id and re.fullmatch(GUID, client),
        'Wrong service principal credential target.',
    )
    # User-assigned identities have no customer-managed app registration.
    if principal_id in managed:
        require(
            principal.get('servicePrincipalType') == 'ManagedIdentity' and client == managed[principal_id],
            'Managed identity differs from the reviewed service principal.',
        )
        return dict(id=principal_id, client_id=client, type='ManagedIdentity')
    result = dict(client_id=client, principal=_credential_metadata(principal))
    require(
        principal.get('servicePrincipalType') == 'Application'
        and principal.get('appOwnerOrganizationId') == tenant,
        'Unresolved or foreign service principal.',
    )
    application = read(
        'application credential metadata', 'ad', 'app', 'show', '--id', client, '--query', projection
    )
    app_id = str(application.get('id')).lower()
    require(
        str(application.get('appId')).lower() == client and re.fullmatch(GUID, app_id),
        'Wrong application credential target.',
    )
    result['application'] = _credential_metadata(application)
    owners = read(
        'application owners',
        'rest',
        '--method',
        'get',
        '--url',
        'https://graph.microsoft.com/v1.0/applications/' + app_id + '/owners?$select=id',
    )
    require(
        isinstance(owners.get('value'), list)
        and not owners.get('@odata.nextLink')
        and not owners.get('nextLink')
        and not owners.get('error')
        and all(
            isinstance(x, dict) and re.fullmatch(GUID, str(x.get('id')).lower()) for x in owners['value']
        ),
        'Incomplete application owner inventory.',
    )
    result['owners'] = sorted(x['id'].lower() for x in owners['value'])
    require(len(set(result['owners'])) == len(result['owners']), 'Duplicate application owner.')
    federation = read(
        'application federation',
        'rest',
        '--method',
        'get',
        '--url',
        'https://graph.microsoft.com/v1.0/applications/' + app_id + '/federatedIdentityCredentials',
    )
    require(
        isinstance(federation.get('value'), list)
        and not federation.get('@odata.nextLink')
        and not federation.get('nextLink')
        and not federation.get('error')
        and all(row.get('id') and row.get('issuer') and row.get('audiences') for row in federation['value']),
        'Incomplete application federation inventory.',
    )
    result['federation'] = sorted(federation['value'], key=lambda row: row['id'])
    return result


def _check_identities(read, scope, sub, tenant, managed, denied):
    base = scope + '/providers/Microsoft.ManagedIdentity/userAssignedIdentities'
    records = read(
        'all user-assigned identities',
        'rest',
        '--method',
        'get',
        '--url',
        'https://management.azure.com' + base + '?api-version=2023-01-31',
        '--subscription',
        sub,
    )
    require(
        isinstance(records.get('value'), list) and not records.get('nextLink') and not records.get('error'),
        'Incomplete managed identity inventory.',
    )
    names = {}
    for row in records['value']:
        name = row.get('name', '')
        props = row.get('properties') or {}
        principal = str(props.get('principalId')).lower()
        client = str(props.get('clientId')).lower()
        require(
            re.fullmatch(r'[A-Za-z0-9_-]+', name)
            and name.lower() not in names
            and principal not in managed
            and str(row.get('id')).lower() == (base + '/' + name).lower()
            and props.get('tenantId') == tenant
            and re.fullmatch(GUID, principal)
            and re.fullmatch(GUID, client)
            and principal not in denied
            and client not in denied,
            'Unexpected or incomplete managed identity.',
        )
        names[name.lower()] = dict(id=principal, client_id=client)
        managed[principal] = client
        credentials = read(
            'check managed identity federation',
            'rest',
            '--method',
            'get',
            '--url',
            'https://management.azure.com'
            + base
            + '/'
            + name
            + '/federatedIdentityCredentials?api-version=2023-01-31',
            '--subscription',
            sub,
        )
        require(
            credentials.get('value') == []
            and not credentials.get('nextLink')
            and not credentials.get('error'),
            'Unexpected or incomplete identity federation.',
        )
    return names


def absent_pim(read, reason, reply, review, failure):
    # The owner independently pins the provider message and every subscribed plan.
    # Missing/extra fields, a mixed result and partial pages all stop the exception.
    approval = review.get('pim_licence_absent')
    require(isinstance(approval, dict), failure)
    # Existing reviews without a code authorize only the original response.
    code = approval.get('code', 'NotLicensed')
    require(
        code in ('NotLicensed', 'AadPremiumLicenseRequired')
        and reason == approval.get('reason') == 'Bad Request'
        and isinstance(approval.get('message'), str)
        and approval.get('message')
        and reply == {'error': {'code': code, 'message': approval['message']}},
        failure,
    )
    page = read(
        'reviewed tenant subscribed SKUs',
        'rest',
        '--method',
        'get',
        '--url',
        'https://graph.microsoft.com/v1.0/subscribedSkus?$select=skuId,skuPartNumber,servicePlans',
        failure=failure,
    )
    require(
        isinstance(page, dict)
        and isinstance(page.get('value'), list)
        and 'error' not in page
        and '@odata.nextLink' not in page
        and 'nextLink' not in page,
        failure,
    )
    observed = {}
    for sku in page['value']:
        key = sku.get('skuId')
        require(
            isinstance(key, str)
            and re.fullmatch(GUID, key)
            and key not in observed
            and sku.get('skuPartNumber')
            and isinstance(sku.get('servicePlans'), list)
            and sku['servicePlans'],
            failure,
        )
        plans = [r.get('servicePlanName') for r in sku['servicePlans']]
        require(all(isinstance(name, str) and name for name in plans), failure)
        require(
            not any(
                re.search(r'PREMIUM_P2|GOVERNANCE|PRIVILEGED|\bPIM\b', name, re.I)
                for name in [sku['skuPartNumber'], *plans]
            ),
            failure,
        )
        observed[key] = dict(name=sku['skuPartNumber'], plans=sorted(plans))
    require(observed == approval.get('skus'), failure)


FIRST_COPY = 'D-20261223-02'
FIRST_SHA = 'd1795c362d483ae1d4979eb9e57ac6bf27dce10d'
FIRST_LEDGER = 'bf8f726539b76715420624b08b2e7cabe7a740cde519dec905b8b6e6957b9606'


def first_release(sha):
    # QA deploys the main merge, whose commit time is not known at review.
    # Require exactly the reviewed parents and complete Git tree. The separate
    # owner acceptance, live QA pair and successful main CI pin the actual SHA.
    if sha == FIRST_SHA:
        return True
    from migration_binding import git
    from pooler import ROOT

    if not isinstance(sha, str) or not re.fullmatch(SHA, sha):
        return False
    observed = git(ROOT, '--no-replace-objects', 'show', '-s', '--format=%P %T', sha).decode().split()
    return observed == [
        '48463c645a68fe7abf03e27d699a494160063cc9', FIRST_SHA,
        '9d4b9018f5ede698b58bbbeb175dce7686cf0bd3',
    ]


def first_copy(review, sha):
    if 'first_copy' not in review:
        return False
    require(
        review['first_copy'] == FIRST_COPY and first_release(sha)
        and review.get('access_closed') is True
        and not set(review).intersection({
            'api_recovery', 'previous_operator_cidr', 'additional_operator_cidr',
            'absent_api_sha256', 'recovered_pair_sha256', 'bind_recovery_sha256',
            'monitoring_repair_sha256', 'runtime_seal_helper_sha', 'activation_sha256',
        }),
        'First copy is limited to the approved restricted release.',
    )
    return True


class Owner:
    def __init__(self, review, policy, backend, journal):
        check_target(policy, backend, journal, review)
        self.review, self.policy, self.backend, self.journal = review, policy, backend, journal
        self.ref = journal['project_ref']
        self.binding = digest(review)
        self.verified = False

    def confirm(self, operation, inputs=None, paid=False):
        require(self.verified, 'Verify the owner before release operations.')
        scope = [self.binding, operation, inputs]
        if paid:
            approve('cost approval for ' + operation, ['cost', *scope])
        approve(operation, scope)

    def verify(self, *, first_copy_source=None):
        self.verified = False
        check_shell(os.environ)
        policy, review = self.policy, self.review
        sub = policy['subscription_id']

        def read(label, *args, failure=None):
            approve('read ' + label, [self.binding, args])
            try:
                return azure(*args)
            except (SafeFailure, ValueError, OSError, subprocess.SubprocessError):
                if failure:
                    raise SafeFailure(failure) from None
                raise

        account = read('active Azure account', 'account', 'show')
        require(
            account['id'] == sub
            and account['tenantId'] == policy['tenant_id']
            and account['user']['type'] == 'user'
            and account['state'] == 'Enabled',
            'Active Azure account mismatch.',
        )
        identity = read('signed-in Entra owner', 'ad', 'signed-in-user', 'show')
        require(identity['id'] == policy['owner_object_id'], 'Signed-in owner mismatch.')
        if 'first_copy' in review:
            acceptance = load_private(PRIVATE / 'acceptance.json')
            first_copy(review, acceptance['source_sha'])
            require(
                first_copy_source == acceptance['source_sha']
                and digest(acceptance) == review['acceptance_sha256']
                and acceptance['accepted_by'] == policy['owner_object_id']
                and acceptance['qa_project_ref'] == policy['qa_project_ref'] != self.ref,
                'First-copy acceptance changed.',
            )
            approve('use D-20261223-02 waivers for first copy only', self.binding)
        else:
            self._verify_access(read, policy, review, sub)
        env = read(
            'production Container Apps environment',
            'containerapp',
            'env',
            'show',
            '--subscription',
            sub,
            '--resource-group',
            policy['resource_group'],
            '--name',
            'tonyaiprod-production-env',
        )
        require(
            env['properties']['defaultDomain'] == review['default_domain']
            and env['properties']['provisioningState'] == 'Succeeded',
            'Environment changed or not ready.',
        )
        self.verified = True

    def _verify_access(self, read, policy, review, sub):
        denied = {v.lower() for v in review['excluded_principals']}
        require(
            denied and review['effective_access_reviewed'] is True,
            'Review QA, automation, landing and inherited access first.',
        )
        managed, principals = {}, set()
        for key in ('backend_resource_group', 'resource_group'):
            scope = '/subscriptions/' + sub + '/resourceGroups/' + policy[key]
            url = (
                'https://management.azure.com'
                + scope
                + '/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01'
            )
            roles = read(
                key + ' role assignments including inherited grants',
                'rest',
                '--method',
                'get',
                '--url',
                url,
                '--subscription',
                sub,
            )
            verify_roles(roles, review['assignments'][key], denied)
            principals.update(
                row['principalId'].lower()
                for row in review['assignments'][key]
                if row['principalType'] == 'ServicePrincipal'
            )
            for suffix in ('', '&$filter=atScope()'):
                failure = 'PIM eligibility unavailable or not licensed. Stop for access review.'
                eligible = read(
                    key + ' PIM eligibility' + suffix,
                    'rest',
                    '--method',
                    'get',
                    '--url',
                    'https://management.azure.com'
                    + scope
                    + '/providers/Microsoft.Authorization/roleEligibilityScheduleInstances?api-version=2020-10-01'
                    + suffix,
                    '--subscription',
                    sub,
                    failure=failure,
                )
                if isinstance(eligible, tuple):
                    absent_pim(read, *eligible, review, failure)
                    eligible = {'value': []}
                require(
                    isinstance(eligible, dict) and 'error' not in eligible and 'value' in eligible, failure
                )
                require(
                    review.get('eligibility', {}).get(key) == []
                    and eligible.get('value') == []
                    and not eligible.get('nextLink'),
                    'Unexpected or incomplete PIM eligibility.',
                )
            names = _check_identities(read, scope, sub, policy['tenant_id'], managed, denied)
            if key == 'resource_group':
                require(
                    {'tonyaiprod-production-api', 'tonyaiprod-production-web'} <= set(names),
                    'Missing production runtime identity.',
                )
            require(
                names == review.get('identities', {}).get(key), 'Managed identity set differs from review.'
            )
        expected = review.get('principal_credentials')
        require(
            isinstance(expected, dict) and set(expected) == principals, 'Missing or stale principal review.'
        )
        for principal in sorted(principals):
            credentials = _principal_credentials(read, principal, managed, policy['tenant_id'])
            require(
                credentials['client_id'] not in denied and credentials == expected[principal],
                'Service principal credentials differ from independent review.',
            )

    @classmethod
    def load(cls):
        require(
            not PRIVATE.is_symlink() and not PRIVATE.stat().st_mode & 0o077,
            'Require a private production directory.',
        )
        return cls(
            load_private(PRIVATE / 'release-review.json'),
            production_target(),
            load_private(PRIVATE / 'backend.json'),
            load_private(PRODUCTION_JOURNAL),
        )
