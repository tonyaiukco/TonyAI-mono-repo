"""Destination lock and write-once transfer receipt, outside either Terraform state."""

import json
import re
from contextlib import contextmanager
from datetime import datetime, timezone
from email.utils import formatdate
from urllib.error import HTTPError
from urllib.request import Request, build_opener
from uuid import uuid4

from production_authority import (
    GUID,
    HASH,
    PRIVATE,
    azure,
    canonical,
    digest,
    load_private,
    require,
    role_inventory,
    save_private,
    timestamp,
)
from production_relational import FORMAT
from secure_transport import NoRedirect, azure_token


# Canonical commitment to the operating user and both previously reviewed
# subscription Owner assignments (including assignment IDs). No principal IDs in Git.
CONTROL_OWNERS = 'c8d492f52993a0a0db1cd02dac45d2acd043129c5550fdd9f9827213163a6c07'
BLOB_CONTRIBUTOR = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'


def control_scope(p):
    return (
        '/subscriptions/'
        + p['subscription_id']
        + '/resourceGroups/'
        + p['backend_resource_group']
        + '/providers/Microsoft.Storage/storageAccounts/'
        + p['backend_storage_account']
        + '/blobServices/default/containers/release-control'
    )


def check_control_roles(policy, roles):
    subscription = '/subscriptions/' + policy['subscription_id']
    operator = policy['owner_object_id']
    owners = [r for r in roles if r['scope'].lower() == subscription.lower()]
    require(
        len(owners) == 2 and digest(dict(operator=operator, owners=owners)) == CONTROL_OWNERS,
        'Unexpected inherited production Owners.',
    )
    grants = [r for r in roles if r not in owners]
    require(grants, 'Missing operator Blob Data Contributor on release-control.')
    grant = grants[0]
    scope = control_scope(policy).lower()
    authorization = '/providers/microsoft.authorization/'
    require(
        len(grants) == 1
        and grant['scope'].lower() == scope
        and re.fullmatch(re.escape(scope + authorization + 'roleassignments/') + GUID, grant['id'].lower())
        and grant['principalType'] == 'User'
        and grant['principalId'].lower() == operator.lower()
        and grant['roleDefinitionId'].lower() == subscription.lower() + authorization + 'roledefinitions/' + BLOB_CONTRIBUTOR
        and all(grant[k] is None for k in ('condition', 'conditionVersion', 'delegatedManagedIdentityResourceId')),
        'Unexpected production control grant.',
    )


def verify_container_roles(owner):
    p = owner.policy
    scope = control_scope(p)
    owner.confirm('verify effective control container assignments', scope)
    roles = role_inventory(
        azure(
            'rest',
            '--method',
            'get',
            '--subscription',
            p['subscription_id'],
            '--url',
            'https://management.azure.com'
            + scope
            + '/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=atScope()',
        )
    )
    check_control_roles(p, roles)
    require(roles == owner.review.get('control_assignments'), 'Control assignments differ from review.')


class Receipt:
    """A fixed slot per production project. Never key the slot by run or manifest."""

    batch = None

    def __init__(self, owner):
        require(
            owner.verified and owner.review['control_container_private'] is True,
            'Private production control storage required.',
        )
        verify_container_roles(owner)
        self.owner = owner
        account = owner.policy['backend_storage_account']
        container = 'https://' + account + '.blob.core.windows.net/release-control'
        self.url = container + '/' + owner.ref + '/initial-transfer.json'
        owner.confirm('obtain owner token for production control storage')
        self.token = azure_token('https://storage.azure.com/')
        self.lease = None
        owner.confirm('verify private release-control container', container, paid=True)
        req = Request(
            container + '?restype=container',
            method='HEAD',
            headers={
                'Authorization': 'Bearer ' + self.token,
                'x-ms-version': '2023-11-03',
                'x-ms-date': formatdate(usegmt=True),
            },
        )
        with build_opener(NoRedirect).open(req, timeout=45) as response:
            require(
                response.status == 200 and not response.headers.get('x-ms-blob-public-access'),
                'Private control container required.',
            )

    def request(self, label, method='GET', headers=None, body=None, lease=False, missing=False, *, versioned=False):
        # Approve acquisition and release of this exact lease as a pair. Never
        # challenge the operator while unwinding an interrupted session.
        cleanup = (
            self.lease
            and lease
            and method == 'PUT'
            and body is None
            and headers == {'x-ms-lease-action': 'release'}
        )
        if self.batch is not None:
            require(self.lease and not lease and not missing and (
                (method == 'GET' and headers is None and body is None)
                or (method == 'PUT' and headers == {'x-ms-blob-type': 'BlockBlob', 'If-Match': '*'})
            ), 'Only leased unit checkpoints may be batched.')
            self.batch.consume(self.url, self.lease, method, body)
        elif not cleanup:
            self.owner.confirm(label, [self.url, method, headers, digest(body) if body else None], paid=True)
        if self.owner.review.get('approved_operation') == 'complete-copy':
            require(not self.lease and not lease and self.batch is None and not missing
                    and (method == 'GET' or (method == 'PUT' and body and body.get('status') == 'complete'
                         and headers and headers.get('x-ms-blob-type') == 'BlockBlob'
                         and re.fullmatch(r'"0x[0-9A-Fa-f]+"', headers.get('If-Match', ''))
                         and datetime.now(timezone.utc) < timestamp(self.owner.review['dispose_by']))),
                    'Only conditional completion of this receipt is allowed.')
        head = {
            'Authorization': 'Bearer ' + self.token,
            'x-ms-version': '2023-11-03',
            'x-ms-date': formatdate(usegmt=True),
            **(headers or {}),
        }
        if self.lease:
            head['x-ms-lease-id'] = self.lease
        url = self.url + ('?comp=lease' if lease else '')
        data = None if method == 'GET' else (canonical(body) if body is not None else b'')
        try:
            with build_opener(NoRedirect).open(
                Request(url, method=method, headers=head, data=data), timeout=45
            ) as r:
                if versioned:
                    tag = r.headers.get('ETag', '')
                    require(r.headers.get('x-ms-lease-status') == 'unlocked'
                            and re.fullmatch(r'"0x[0-9A-Fa-f]+"', tag), 'Expected an unlocked, versioned receipt.')
                    return json.loads(r.read()), tag
                return json.loads(r.read()) if method == 'GET' else None
        except HTTPError as error:
            if missing and error.code == 404 and error.headers.get('x-ms-error-code') == 'BlobNotFound':
                return None
            raise

    def read(self, missing=False):
        return self.request('read production initialization receipt', missing=missing)

    def finish_verified(self, state, tag, proof):
        # A stale ETag or an active lease makes Azure refuse this single PUT.
        require(self.owner.review.get('approved_operation') == 'complete-copy'
                and state['status'] == 'started' and 'proof' not in state,
                'Only the interrupted copy can be completed.')
        final = dict(state, status='complete', proof=proof)
        complete(final, state['identity'])
        self.owner.confirm('obtain owner token for production control storage')
        self.token = azure_token('https://storage.azure.com/')
        self.request('complete verified copy at the reviewed receipt version', 'PUT',
                     {'x-ms-blob-type': 'BlockBlob', 'If-Match': tag}, final)
        require(self.read() == final, 'Uncertain completion. Inspect the receipt before any further action.')

    def record(self, state):
        require(self.lease, 'No destination lease.')
        self.request(
            'update leased production transfer journal',
            'PUT',
            {'x-ms-blob-type': 'BlockBlob', 'If-Match': '*'},
            state,
        )
        require(self.read() == state, 'Uncertain journal outcome.')

    def persist_lease(self, record):
        save_private(PRIVATE / ('lease-' + digest(record) + '.json'), record)

    def recorded(self, identity, pin):
        require(isinstance(pin, str) and re.fullmatch(HASH, pin), 'Missing lease record pin.')
        record = load_private(PRIVATE / ('lease-' + pin + '.json'))
        require(
            digest(record) == pin
            and record.get('identity') == identity
            and record.get('target') == digest(self.url)
            and re.fullmatch(
                r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}',
                record.get('lease', ''),
            ),
            'Wrong recorded lease or transfer.',
        )
        return record

    def release_recorded(self, identity, record):
        require(self.recorded(identity, digest(record)) == record, 'Lease record changed.')
        state = self.read()
        require(
            state and state.get('identity') == identity and state.get('status') in ('started', 'complete'),
            'Wrong recovery journal.',
        )
        self.owner.confirm('release the recorded lease after verifying no writer', digest(record), paid=True)
        self.lease = record['lease']
        try:
            self.request('release recorded lease', 'PUT', {'x-ms-lease-action': 'release'}, lease=True)
        finally:
            self.lease = None

    @contextmanager
    def locked(self, identity, resume):
        require(identity.get('format') == FORMAT, 'Unsupported transfer receipt.')
        initial = dict(identity=identity, status='started', units={})
        before = self.read(missing=True)
        if resume:
            require(
                before and before['identity'] == identity and before['status'] == 'started',
                'Cannot resume missing, different or completed transfer.',
            )
        else:
            require(before is None, 'Destination already initialized or pending.')
            self.request(
                'reserve unique production initialization',
                'PUT',
                {'x-ms-blob-type': 'BlockBlob', 'If-None-Match': '*'},
                initial,
            )
        lease = str(uuid4())
        self.persist_lease(dict(lease=lease, identity=identity, target=digest(self.url)))
        self.request(
            'acquire and automatically release this exclusive production transfer lease',
            'PUT',
            {'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': '-1', 'x-ms-proposed-lease-id': lease},
            lease=True,
        )
        self.lease = lease
        try:
            state = self.read()
            require(state == (before if resume else initial), 'Transfer changed before lock.')
            yield state
        finally:

            def release_own():
                self.request(
                    'release production transfer lease', 'PUT', {'x-ms-lease-action': 'release'}, lease=True
                )

            try:
                release_own()
            except KeyboardInterrupt:
                # The service checks x-ms-lease-id. A repeated release cannot
                # unlock a different writer even if the first reply was lost.
                release_own()
                raise
            finally:
                self.lease = None


def complete(state, identity):
    require(
        state
        and identity.get('format') == FORMAT
        and state['identity'] == identity
        and state['status'] == 'complete'
        and re.fullmatch(HASH, state['proof'])
        and state['units'].get('relational') == 'verified'
        and all(v == 'verified' for v in state['units'].values()),
        'Sealed completion receipt required.',
    )
