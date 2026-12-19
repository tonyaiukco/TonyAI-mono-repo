"""Offline D-05 structural consistency check only. Never evidence or release authority.

A fabricated report and any number of identical replays can be consistent.
This module cannot authenticate observations or establish suppression.
"""

import hashlib
import json
import os
import re
import stat
from pathlib import Path
from datetime import datetime, timedelta, timezone

from production_authority import HASH, canonical, digest, require
from pooler import SafeFailure

MAX_BYTES = 128 * 1024**2

PUBLIC = (
    'otp-default', 'otp-no-create', 'magiclink', 'recover', 'resend-signup',
    'resend-email-change', 'signup', 'invite', 'reauthenticate', 'email-change',
    'security-notification', 'admin-link', 'pkce', 'redirect', 'alternate-method',
)
CREDENTIALS = ('none', 'browser', 'previous', 'legacy', 'jwt')
IDENTITIES = ('unknown', 'held', 'disabled', 'banned', 'pending', 'mismatch', 'eligible')
FAULTS = (
    'normal', 'denial', 'permission', 'timeout', 'malformed', 'disabled',
    'drift', 'misdirected', 'retry', 'unexpected-action', 'provider-failure',
)
APPLICATION = (
    'reset', 'invite', 'handoff', 'resend', 'onboarding', 'registration', 'staff',
    'notice', 'retry', 'sync-disable', 'sync-enable', 'sync-retry', 'dispatch-race',
)
RESTRICTIONS = IDENTITIES[:-1] + (
    'wrong-tenant', 'invalid-membership', 'stale-generation', 'lookup-failure',
    'queued-before-release', 'uncertain-dispatch',
)
STORES = (
    'users', 'identities', 'one_time_tokens', 'flow_state', 'audit_log_entries',
    'sessions', 'refresh_tokens', 'mfa', 'provider', 'cooldowns', 'invitations',
    'attempts', 'notices', 'queues', 'audit',
)
BINDINGS = (
    'candidate', 'api', 'web', 'project', 'build', 'inventory', 'origins', 'auth',
    'hook', 'grants', 'ingress', 'sender', 'credential_versions', 'review_scope',
    'access', 'observer_plan', 'nonce',
)
# Exact redacted fingerprints cover bytes (including code and message), length,
# headers, cookies, redirect chain, retries and quota. Never hash bearer material.
PARITY = ('body', 'headers', 'cookies', 'redirects', 'retries', 'quota')
INVITER = ('create', 'resend', 'list', 'detail', 'acceptance', 'retry', 'attempts', 'status', 'times', 'errors')
EVENTS = {
    'cooldown': 'Contaminated cooldown.',
    'premint': 'Pre-minted public fixture.',
    'throttle': 'Throttled observation.',
    'lookup': 'Identity-dependent processing.',
    'auto_resend': 'Automatic resend.',
    'disabled_exception': 'Disabled recipient exception.',
    'notice_send': 'Unapproved notice.',
    'hook_unverified': 'Hook state unverified.',
    'ingress_unverified': 'Ingress unverified.',
    'issuance': 'Transient issuance.',
    'egress': 'Provider egress.',
    'connection': 'SMTP connection.',
    'data': 'SMTP acceptance.',
    'delayed': 'Delayed delivery.',
    'inbox': 'Unexpected receipt.',
    'queued': 'Replayable work.',
    'mint': 'Unauthorized mint.',
    'dispatch': 'Unauthorized dispatch.',
    'success': 'False delivery success.',
    'fallback': 'Sender fallback.',
    'disclosure': 'Cross-organisation disclosure.',
    'stale': 'Stale work.',
    'unordered': 'Unresolved ordering.',
    'uncertain': 'Unknown delivery outcome.',
    'leak': 'Credential leakage.',
}
LIFECYCLE = dict(
    audited_release=1, matching_uuid=1, activation_mail=0, fresh_reset=1, minted=1,
    authenticated_sender=1, production_origin=1, received=1, verified=1, password=1,
    login=1, replay=0, prior_link=0, qa_access=0, other_held_changed=0,
)


def matrix():
    # One independently controlled batch per key. The inventory pin must cover
    # the deployed variants. Additional variants require a new schema.
    for origin in ('direct', 'alias', 'mediated'):
        for credential in CREDENTIALS:
            for route in PUBLIC:
                for fault in FAULTS:
                    yield '/'.join((origin, credential, route, fault)), 'provider', IDENTITIES
    for route in ('verify', 'expired-link', 'password', 'refresh', 'qa-credential'):
        yield 'challenge/' + route, 'provider', IDENTITIES[:-1]
    for route in APPLICATION:
        yield 'application/' + route, 'acs', RESTRICTIONS
    yield 'application/notice-eligible', 'acs', ('eligible',)
    yield 'application/cross-org', 'acs', ('org-a', 'org-b')


def exact(value, expected, reason):
    require(canonical(value) == canonical(expected), reason)


def fields(value, names):
    require(type(value) is dict and value.keys() == set(names), 'Unexpected suppression fields.')


def fingerprint(value):
    require(type(value) is str and re.fullmatch(HASH, value), 'Invalid redacted fingerprint.')


def register(tags, tag):
    fingerprint(tag)
    require(tag not in tags, 'Reused fixture.')
    tags.add(tag)


def check_control(control, transport, tags):
    fields(control, ('tag', 'transport', 'connection', 'data', 'received', 'observed'))
    register(tags, control['tag'])
    require(control['transport'] == transport, 'Control transport mismatch.')
    exact([control[k] for k in ('connection', 'data', 'received', 'observed')], [1]*4,
          'Broken transport control.')


def check_case(case, tags):
    fields(case, ('tag', 'events', 'coverage', 'changed', 'response', 'timing'))
    register(tags, case['tag'])
    fields(case['events'], EVENTS)
    for event, message in EVENTS.items():
        exact(case['events'][event], 0, message)
    exact(case['coverage'], ['before', 'immediate', 'settled', 'continuous', 'hook',
                             'provider', 'smtp', 'queue', 'inbox', 'cleanup'], 'Missing telemetry.')
    fields(case['changed'], STORES)
    for store in STORES:
        exact(case['changed'][store], [0, 0], 'Changed protected state: ' + store + '.')
    response = case['response']
    fields(response, (*PARITY, 'status', 'length'))
    for name in PARITY:
        fingerprint(response[name])
    require(len({response[name] for name in ('body', 'headers', 'cookies')}) == 3,
            'Repeated response fingerprint.')
    require(type(response['length']) is int and 0 <= response['length'] <= 65536
            and type(response['status']) is int and response['status'] in (202, 403),
            'Invalid denial response.')
    # Paired randomized differences in microseconds. For 32 independent pairs
    # the 10th and 23rd order statistics bound the median at >95% confidence.
    pairs = case['timing']
    require(type(pairs) is list and len(pairs) == 32, 'Insufficient timing pairs.')
    differences = []
    for pair in pairs:
        require(type(pair) is list and len(pair) == 3 and type(pair[2]) is int,
                'Invalid timing observation.')
        register(tags, pair[0])
        register(tags, pair[1])
        differences.append(pair[2])
    differences.sort()
    require(-1000 < differences[9] <= differences[22] < 1000, 'Timing outside equivalence bounds.')
    return response


def check_batch(batch, transport, identities, tags, key):
    if key == 'application/cross-org':
        fields(batch, ('before', 'after', 'cases', 'inviter'))
        fields(batch['inviter'], identities)
        for outcome in batch['inviter'].values():
            fields(outcome, INVITER)
            for value in outcome.values():
                fingerprint(value)
        exact(batch['inviter']['org-a'], batch['inviter']['org-b'], 'Inviter readback differs.')
    else:
        fields(batch, ('before', 'after', 'cases'))
    check_control(batch['before'], transport, tags)
    fields(batch['cases'], identities)
    baseline = None
    for identity in identities:
        response = check_case(batch['cases'][identity], tags)
        if baseline is None:
            baseline = response
        exact(response, baseline, 'Account-dependent response.')
        exact(response['status'], 202 if key == 'application/reset' else 403, 'Wrong route status.')
    check_control(batch['after'], transport, tags)
    return baseline


def unique(items):
    result = dict(items)
    require(len(result) == len(items), 'Duplicate suppression field.')
    return result


def instant(value):
    require(type(value) is str and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', value),
            'Invalid suppression time.')
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def read_report(path):
    # Walk with directory descriptors so a swapped ancestor cannot redirect reads.
    require(path.is_absolute() and '..' not in path.parts, 'Unsafe suppression path.')
    flags = os.O_RDONLY | os.O_NOFOLLOW
    fd = os.open('/', flags | os.O_DIRECTORY)
    try:
        for part in path.parts[1:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        parent = os.fstat(fd)
        require(parent.st_uid == os.getuid() and stat.S_IMODE(parent.st_mode) == 0o700,
                'Unsafe suppression path.')
        with os.fdopen(os.open(path.name, flags | os.O_NONBLOCK, dir_fd=fd), 'rb') as stream:
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid()
                    and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= MAX_BYTES,
                    'Unsafe suppression file.')
            raw = stream.read(info.st_size + 1)
            require(len(raw) == info.st_size, 'Suppression file size changed.')
            return raw
    finally:
        os.close(fd)


def verify(path, pin, scope, *, now=None):
    """Return None for structural consistency only, including consistent fabrications."""
    try:
        require(isinstance(path, Path), 'Unsafe suppression path.')
        require(type(pin) is str and re.fullmatch(HASH, pin), 'Invalid suppression pin.')
        require(now is None or (isinstance(now, datetime) and now.utcoffset() is not None),
                'Invalid suppression clock.')
        raw = read_report(path)
        require(hashlib.sha256(raw).hexdigest() == pin, 'Suppression bytes mismatch.')
        report = json.loads(raw.decode('utf8'), object_pairs_hook=unique)
        fields(report, ('schema', 'purpose', 'scope', 'start', 'end', 'readbacks',
                        'batches', 'lifecycle', 'cleanup'))
        exact(report['schema'], 1, 'Invalid suppression schema.')
        exact(report['purpose'], 'hosted-production-suppression', 'Wrong suppression purpose.')
        fields(scope, (*BINDINGS, 'source_sha', 'helper_sha', 'expires', 'matrix'))
        for name in BINDINGS:
            fingerprint(scope[name])
        for name in ('source_sha', 'helper_sha'):
            require(type(scope[name]) is str and re.fullmatch('[0-9a-f]{40}', scope[name]),
                    'Invalid source binding.')
        require(type(scope['matrix']) is str and re.fullmatch(HASH, scope['matrix']),
                'Invalid matrix pin.')
        expected = list(matrix())
        require(scope['matrix'] == digest(expected), 'Unreviewed matrix.')
        expiry = instant(scope['expires'])
        exact(report['scope'], scope, 'Suppression scope mismatch.')
        start, end = map(instant, (report['start'], report['end']))
        require(start < end <= (now or datetime.now(timezone.utc)) < expiry <= start + timedelta(days=1),
                'Stale or unbounded suppression run.')
        # A copyable consistency marker, with no provenance or replay protection.
        exact(report['readbacks'], [digest(scope)]*3, 'Suppression configuration drift.')
        fields(report['batches'], [key for key, _, _ in expected])
        tags = set()
        responses = {}
        for key, transport, identities in expected:
            result = check_batch(report['batches'][key], transport, identities, tags, key)
            route = key.split('/')[2] if key.count('/') == 3 else key
            exact(result, responses.setdefault(route, result), 'Inconsistent route response.')
        life = report['lifecycle']
        fields(life, ('tag', 'other', 'events'))
        for name in ('tag', 'other'):
            register(tags, life[name])
        exact(life['events'], LIFECYCLE, 'Invalid recovery lifecycle.')
        exact(report['cleanup'], ['isolated', 'complete', 'target-clean'], 'Cleanup unverified.')
    except (ValueError, OSError, RecursionError, OverflowError):
        raise SafeFailure('Unreadable suppression report.') from None
