"""One-time target import. No source credentials are required during replay or restore."""

import json
import os
import re
import subprocess
from datetime import datetime, timezone
from urllib.parse import unquote, urlparse

import production_relational as relational
from pooler import CA_RELATIVE_PATH, ROOT, SafeFailure, validate_pooler
from production_authority import digest, require, timestamp
from production_capture import load_capture, measurements
from production_receipt import complete
from production_storage import Objects, read_index


class Database:
    def __init__(self, owner, project, url, key, destination):
        validate_pooler(url, project, 5432)
        parsed = urlparse(url)
        self.objects = Objects(owner, project, key, destination)
        self.owner, self.destination = owner, destination
        self.env = dict(
            PATH=os.environ['PATH'],
            PGHOST=parsed.hostname,
            PGPORT='5432',
            PGDATABASE='postgres',
            PGUSER=parsed.username,
            PGPASSWORD=unquote(parsed.password),
            PGSSLMODE='verify-full',
            PGSSLROOTCERT=str(ROOT / CA_RELATIVE_PATH),
            PGCONNECT_TIMEOUT='15',
            PGCLIENTENCODING='UTF8',
            PSQL_HISTORY=os.devnull,
        )

    def _psql(self, sql, write):
        require(self.destination or not write, 'Source writes are forbidden.')
        env = dict(self.env)
        if not write:
            env['PGOPTIONS'] = '-c default_transaction_read_only=on'
        out = subprocess.run(
            ['psql', '-X', '-qAt', '--no-password', '-v', 'ON_ERROR_STOP=1'],
            input=sql.encode(),
            env=env,
            capture_output=True,
            timeout=1800,
        )
        require(out.returncode == 0, 'Database operation failed. Inspect privately before any resume.')
        return json.loads(out.stdout) if out.stdout.strip() else None

    def query(self, sql):
        self.owner.confirm(
            'read private ' + ('production' if self.destination else 'QA') + ' inventory',
            digest(sql),
            paid=True,
        )
        return self._psql(sql, False)

    def execute(self, sql):
        # Inspect only the generated statements. COPY payloads are escaped
        # business data and may legitimately contain SQL examples.
        statements = []
        copying = False
        for line in sql.split('\n'):
            if copying:
                copying = line != r'\.'
                continue
            if re.fullmatch(r'COPY pg_temp\.(?:x_[a-z_0-9]+|reviewed_catalog) FROM STDIN;', line):
                copying = True
            statements.append(line)
        executable = '\n'.join(statements).replace("current_setting('session_replication_role')", '')
        # These two fixed checks use dynamic SELECTs for provider stores and FK metadata.
        # Match entire generated blocks, never just a tag or the first EXECUTE.
        executable = executable.replace(relational.EMPTY_STORES, '').replace(relational.CHECK_FKS, '')
        require(
            self.destination
            and not copying
            and sql.startswith('BEGIN ISOLATION LEVEL READ COMMITTED;')
            and not re.search(
                r'(?i)session_replication_role|U&"|\bset_config\b|\bALTER\s+(?:ROLE|DATABASE)\b'
                r'|\b(?:DISABLE|ENABLE\s+(?:REPLICA|ALWAYS))\s+TRIGGER\b'
                r'|\bDROP\s+TRIGGER\b|\bSESSION\s+AUTHORIZATION\b|\bRESET\s+ALL\b|\bEXECUTE\b',
                executable,
            ),
            'Only a guarded destination transaction is allowed.',
        )
        self.owner.confirm('execute guarded production transaction', digest(sql), paid=True)
        return self._psql(sql, True)


def destination_writers_stopped(target):
    # A pooled idle connection can resume work. Check all sessions, across databases.
    quiet = target.query(
        "SELECT to_jsonb(NOT EXISTS (SELECT FROM pg_catalog.pg_stat_activity WHERE usename='tonyai_runtime'));"
    )
    require(quiet is True, 'Destination runtime sessions present or unverifiable.')


def verify_copy(source, expected, actual, index):
    relational.reconcile(source, actual)
    relational.validate_storage(actual, index)
    wanted = measurements(relational._expected(source), expected)
    observed = measurements(actual['tables'], index)
    require(index == expected and observed == wanted, 'Independent counts or SHA-256 mismatch.')
    return digest(observed)


def restore(archive, binding, manifest, target, receipt, resume=False, verify_only=False):
    require(
        timestamp(binding['cutoff']) <= datetime.now(timezone.utc) < timestamp(binding['dispose_by']),
        'Capture outside authorized retention interval.',
    )
    source, expected = load_capture(archive, binding, manifest)
    destination_writers_stopped(target)
    identity = dict(binding=digest(binding), manifest=manifest)
    bans = {row['id']: row['banned_until'] for row in source['tables']['auth.users']}
    names = {key: digest([manifest, key]) for key in expected}
    if verify_only:
        state = receipt.read()
        complete(state, identity)
        require(state.get('original_bans') == bans, 'Original account restrictions differ.')
        require(set(state['units']) == set(names.values()) | {'relational'}, 'Completion unit list mismatch.')
        final = read_index(target.query, target.objects)
        proof = verify_copy(source, expected, relational.capture(target.query), final)
        require(proof == state['proof'] and receipt.read() == state, 'Changed completion evidence.')
        return dict(
            identity=identity,
            proof=proof,
            bans_sha256=digest(bans),
            tables=len(source['tables']),
            rows=sum(map(len, source['tables'].values())),
            objects=len(final),
        )
    with receipt.locked(identity, resume) as state:
        units = state['units']
        if 'original_bans' not in state:
            require(not units, 'Missing original account restrictions.')
            state['original_bans'] = bans
            receipt.record(state)
        require(state['original_bans'] == bans, 'Changed account restrictions.')
        require(
            set(units) <= set(names.values()) | {'relational'}
            and all(status in ('pending', 'verified') for status in units.values()),
            'Invalid transfer journal.',
        )

        def mark(name, status):
            units[name] = status
            receipt.record(state)

        current = relational.capture(target.query)
        index = read_index(target.query, target.objects)
        require(
            all(k in expected and expected[k] == v and names[k] in units for k, v in index.items()),
            'Unexplained or changed production object.',
        )
        require(
            all(k in index or units.get(n) != 'verified' for k, n in names.items()),
            'A verified production object disappeared.',
        )
        existing = units.get('relational')
        if not existing:
            relational.validate_target(source, current)
            require(not units and not index, 'Unexpected initial target.')
            mark('relational', 'pending')
        else:
            try:
                relational.reconcile(source, current)
            except SafeFailure:
                require(existing == 'pending' and len(units) == 1, 'Previously imported rows changed.')
                relational.validate_target(source, current)
            else:
                existing = 'verified'
        if existing != 'verified':
            relational.restore(source, current, target.execute)
            relational.reconcile(source, relational.capture(target.query))
        if units['relational'] != 'verified':
            mark('relational', 'verified')
        for key, attrs in expected.items():
            name = names[key]
            if key not in index:
                if name not in units:
                    mark(name, 'pending')
                target.objects.transfer(key, attrs, archive.frame(key))
            if units[name] != 'verified':
                require(target.objects.transfer(key, attrs) == archive.frame(key), 'Object bytes changed.')
                mark(name, 'verified')
        final = read_index(target.query, target.objects)
        proof = verify_copy(source, expected, relational.capture(target.query), final)
        state.update(status='complete', proof=proof)
        receipt.record(state)
        return dict(
            identity=identity,
            proof=proof,
            bans_sha256=digest(bans),
            tables=len(source['tables']),
            rows=sum(map(len, source['tables'].values())),
            objects=len(final),
        )
