"""One interactive, ordered Storage approval per first-copy phase."""

from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta
import re

from production_authority import FIRST_LEDGER, HASH, canonical, digest, first_copy, require, timestamp
from production_storage import attributes, inventory


COUNT = 317
SIZE = 111229583
REFUSAL = 'Storage requests differ from the reviewed first copy.'


def inventory_digest(rows):
    # Provider versions and metadata bind the source before its first byte read.
    return digest([[*key, row] for key, row in sorted(rows.items())])


class _Batch:
    def __init__(self, deadline, source_pin):
        self.deadline = deadline
        self.source_pin = source_pin
        self.requests = deque()

    def consume(self, *request):
        expected = self.requests.popleft() if self.requests else None
        if datetime.now(timezone.utc) >= self.deadline or expected != digest(request):
            self.requests.clear()
            require(False, REFUSAL)


@contextmanager
def storage_phase(binding, db, *, expected=None, receipt=None, state=None, manifest=None, storage_only=False):
    """Limit the grant to exact Storage requests and their leased unit checkpoints."""
    owner = getattr(db, 'owner', None)
    if storage_only:
        require('first_copy' in binding and owner is not None and 'storage_batch_sha256' in owner.review
                and owner.review.get('approved_operation') == 'resume-storage'
                and expected is not None and state is not None and receipt is not None, REFUSAL)
    if 'first_copy' not in binding or owner is None or 'storage_batch_sha256' not in owner.review:
        yield
        return
    review = owner.review
    operation = review['approved_operation']
    if operation == 'resume':
        # Ordinary resume still prompts per object.
        yield
        return
    capture = expected is None
    write = state is not None
    write_operation = 'resume-storage' if storage_only else 'import'
    objects = db.objects
    require(not (capture and write), REFUSAL)
    project = binding['source' if capture else 'destination']
    require(
        owner.verified and owner.binding == digest(review)
        and first_copy(review, binding['source_sha']) and binding.get('first_copy') == review['first_copy']
        and binding['migrations_sha256'] == FIRST_LEDGER and digest(binding) == review['transfer_sha256']
        and binding['source'] == owner.policy['qa_project_ref'] != owner.ref == binding['destination']
        and binding['candidate'] == review['candidate_sha256']
        and objects.owner is owner and objects.destination is (not capture)
        and objects.base == 'https://' + project + '.supabase.co/storage/v1/object/'
        and objects.batch is None
        and (operation == 'capture' if capture else operation == write_operation if write
             else operation in ('verify-copy', 'open', 'complete-copy'))
        and (capture or manifest == review['manifest_sha256']),
        REFUSAL,
    )
    now = datetime.now(timezone.utc)
    deadline = min(timestamp(binding['dispose_by']), now + timedelta(hours=1))
    if capture:
        deadline = min(deadline, timestamp(review['quiet_until']))
    require(timestamp(binding['cutoff']) <= now < deadline, REFUSAL)
    pin = review['storage_batch_sha256']
    require(isinstance(pin, str) and re.fullmatch(HASH, pin) and binding.get('storage_batch_sha256') == pin, REFUSAL)
    if capture:
        rows = inventory(db.query)
        require(inventory_digest(rows) == pin and all(r.get('version') for r in rows.values()), REFUSAL)
        expected = {key: attributes(row) for key, row in rows.items()}
    require(len(expected) == COUNT and sum(v['size'] for v in expected.values()) == SIZE, REFUSAL)
    batch = _Batch(deadline, pin if capture else None)
    plan = batch.requests
    if write:
        identity = dict(format=binding['format'], binding=digest(binding), manifest=manifest)
        require(receipt.owner is owner and receipt.lease and receipt.batch is None
                and state['identity'] == identity and state['status'] == 'started'
                and state['units'] == {'relational': 'verified'}, REFUSAL)
        future = dict(state, units=dict(state['units']))

    journal_bytes = 0
    for key, attrs in sorted(expected.items()):
        if write:
            for status in ('pending', 'verified'):
                future['units'][digest([manifest, key])] = status
                journal_bytes += 2 * len(canonical(future))
                plan.append(digest([receipt.url, receipt.lease, 'PUT', future]))
                plan.append(digest([receipt.url, receipt.lease, 'GET', None]))
                if status == 'pending':
                    for method in ('POST', 'GET'):
                        plan.append(digest([objects.base, method, key, attrs]))
        elif capture:
            plan.append(digest([objects.base, 'GET', key, attrs]))
    for key, attrs in sorted(expected.items()):
        # The final independent inventory has no byte digest until its GET completes.
        meta = {k: v for k, v in attrs.items() if k != 'sha256'}
        plan.append(digest([objects.base, 'GET', key, meta]))
    volume = SIZE * (3 if write else 2 if capture else 1) + journal_bytes
    scope = [digest(binding), operation, pin, manifest, deadline.isoformat(), len(plan), volume, digest(list(plan))]
    owner.confirm(
        f'{operation} {COUNT} private files, {len(plan)} requests, {volume} payload bytes, '
        f'expires {deadline.isoformat()}, plan {scope[-1]}', scope, paid=True,
    )
    objects.batch = batch
    if write:
        receipt.batch = batch
    try:
        yield
        require(not plan, REFUSAL)
    finally:
        plan.clear()
        objects.batch = None
        if write:
            receipt.batch = None
