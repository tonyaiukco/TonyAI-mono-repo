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
from production_capture import load_capture, measurements, read_snapshot
from production_receipt import complete
from production_storage import Objects, inventory, read_index
from production_batch import storage_phase


_REFUSAL = 'Only a guarded destination transaction is allowed.'

# Independent of the producer. Each placeholder belongs to one specific loop.
_STORAGE = "EXECUTE format('SELECT EXISTS (SELECT FROM storage.%I)', target) INTO populated;"
_AUTH = "EXECUTE format('SELECT EXISTS (SELECT FROM auth.%I)', target) INTO populated;"
_FK = """EXECUTE format('SELECT EXISTS(SELECT FROM %s c WHERE (%s) AND NOT EXISTS
                   (SELECT FROM %s p WHERE %s))',fk.child,
                   CASE WHEN fk.match_type='f' THEN fk.any_set ELSE fk.all_set END,
                   fk.parent,fk.joined) INTO bad;"""


def _reviewed(block, expressions, fingerprint):
    for index, expression in enumerate(expressions):
        require(block.count(expression) == 1, _REFUSAL)
        block = block.replace(expression, f'<statement {index}>')
    require(digest(block) == fingerprint, _REFUSAL)


def _templates():
    # Pin the entire finite vocabulary, including every quoted identifier and
    # procedural body. Regenerate the digest only after reviewing SQL changes.
    r = relational
    origin = r._assert_sql("current_setting('session_replication_role')='origin'")
    auth = r._assert_sql(f'NOT ({r.UNSUPPORTED} OR {r.CREDENTIALS})')
    catalog = r._catalog()
    before = [
        r.SETTINGS,
        "SET LOCAL tonyai.membership_pending = 'on';",
        origin, auth,
        'CREATE TEMP TABLE initial_catalog ON COMMIT DROP AS ' + catalog + ' AS evidence;',
        'CREATE TEMP TABLE reviewed_catalog(evidence jsonb) ON COMMIT DROP;',
        'COPY pg_temp.reviewed_catalog FROM STDIN;',
        r._assert_sql(
            '(SELECT evidence FROM pg_temp.initial_catalog) = (SELECT evidence FROM pg_temp.reviewed_catalog)'
        ),
    ]
    after = [
        r.RETIRE,
        """UPDATE public.organisations o SET archived_at=s.archived_at
       FROM pg_temp.x_public_organisations s WHERE s.id=o.id AND s.archived_at IS NOT NULL;""",
        'SET CONSTRAINTS ALL IMMEDIATE;',
        auth, r._assert_sql('(' + catalog + ') = (SELECT evidence FROM pg_temp.initial_catalog)'), origin,
    ]
    tables = {}
    for table, fields in r.COLUMNS.items():
        check = r._equal_sql(table)
        tables[table] = (
            len(fields), r._stage(table, []).split('\n')[:2],
            r._assert_sql(f'NOT EXISTS(SELECT FROM {table})'),
            None if table in r.HISTORY else r._insert(table), check,
        )
    return before, after, tables, r.MANIFEST, r.INSTALL


def _guard_transaction(sql):
    before, after, tables, manifest, install = _templates()
    require(digest([before, after, tables, manifest, install]) == '0d4e2927fa10618db2529c8bbd37b45b487e115505f016e0d5273a670548d23e', _REFUSAL)
    require('\r' not in sql and '\x00' not in sql, _REFUSAL)
    lines = iter(sql.split('\n'))

    def expect(statement):
        for expected in statement.split('\n'):
            require(next(lines, None) == expected, _REFUSAL)

    def copy_rows(width):
        count = 0
        for line in lines:
            if line == r'\.':
                return count
            cells = line.split('\t')
            require(len(cells) == width, _REFUSAL)
            for cell in cells:
                require(cell == r'\N' or not re.search(r'\\(?![\\tnr])', cell.replace('\\\\', '')), _REFUSAL)
            count += 1
        raise SafeFailure(_REFUSAL)

    expect('BEGIN ISOLATION LEVEL READ COMMITTED;')
    expect(before[0])
    expect(relational.EMPTY_STORES)
    expect(before[1])
    lock = re.fullmatch(r'LOCK TABLE (.+) IN SHARE ROW EXCLUSIVE MODE NOWAIT;', next(lines, ''))
    require(lock, _REFUSAL)
    order = lock[1].split(', ')
    require(sorted(order) == sorted(tables), _REFUSAL)
    for statement in before[2:-1]:
        expect(statement)
    require(copy_rows(1) == 1, _REFUSAL)
    expect(before[-1])
    inserts = []
    installed = False
    for table in order:
        width, headers, check, insert, _ = tables[table]
        for header in headers:
            expect(header)
        count = copy_rows(width)
        if table in relational.HISTORY and not installed:
            require(
                {'public.locations', 'public.profiles', 'public.organisations',
                 'public.user_subsidiary_access', 'public.fuel_batches', 'public.import_batches'}
                <= set(order[:order.index(table)]), _REFUSAL,
            )
            inserts.append(install)
            installed = True
        if count and insert:
            inserts.append(insert)
        allowed = {check}
        if table in relational.REVIEW_ONLY:
            allowed.add(tables[table][-1])
        require(next(lines, None) in allowed, _REFUSAL)
    expect(manifest)
    for table in sorted(relational.HISTORY):
        require(re.fullmatch(table.split('.')[1] + r'\t[0-9a-f]{64}', next(lines, '')), _REFUSAL)
    expect(r'\.')
    for statement in inserts + after[:3]:
        expect(statement)
    for table in order:
        expect(tables[table][-1])
    expect(relational.CHECK_FKS)
    for statement in after[3:]:
        expect(statement)
    expect('COMMIT;')
    require(list(lines) == [''], _REFUSAL)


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
        _reviewed(relational.EMPTY_STORES, [_STORAGE, _AUTH],
                  '2c45040865f0e310291399cc692f135cd19b9aa2fbf9bbc726f4a92e29ef9ddd')
        _reviewed(relational.CHECK_FKS, [_FK],
                  '4e04efce2743e1b0dfbe73bbeb30d7a03c7c890ad805841a8c85641b83712115')
        require(self.destination, _REFUSAL)
        _guard_transaction(sql)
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
    wanted = measurements(source['tables'], expected)
    observed = measurements(actual['tables'], index)
    require(index == expected and observed == wanted, 'Independent counts or SHA-256 mismatch.')
    return digest(observed)


def _before_probe(source, actual, probe):
    # Only the signed-off synthetic additions can be subtracted in memory.
    # The original proof must still match, including every original audit row.
    tenants, audit_pin = probe
    ids = 'public.issued_organisation_ids'
    audit = 'public.audit_log'
    tables = dict(actual['tables'])
    added = [row for row in tables[audit] if row['organisation_id'] in tenants]
    require(
        len(tenants) == 2 and not any(row['id'] in tenants for row in source['tables'][ids])
        and sorted(row['id'] for row in tables[ids] if row['id'] in tenants) == sorted(tenants)
        and {row['organisation_id'] for row in added} == tenants
        and digest(sorted(added, key=lambda row: row['id'])) == audit_pin,
        'Unexpected post-probe audit or issued identity.',
    )
    tables[ids] = [row for row in tables[ids] if row['id'] not in tenants]
    tables[audit] = [row for row in tables[audit] if row['organisation_id'] not in tenants]
    return dict(actual, tables=tables)


def restore(archive, binding, manifest, target, receipt, resume=False, verify_only=False, *, probe=None,
            storage_only=False, complete_only=False):
    owner = getattr(target, 'owner', None)
    if complete_only or getattr(owner, 'review', {}).get('approved_operation') == 'complete-copy':
        require(complete_only and not (resume or storage_only or verify_only) and probe is None
                and owner is receipt.owner and owner.verified and owner.binding == digest(owner.review)
                and owner.review.get('approved_operation') == 'complete-copy'
                and owner.review.get('access_closed') is True and 'first_copy' in binding
                and owner.review.get('dispose_by') == binding['dispose_by']
                and owner.review.get('transfer_sha256') == digest(binding)
                and owner.review.get('manifest_sha256') == manifest
                and 'storage_batch_sha256' in binding
                and owner.review.get('storage_batch_sha256') == binding['storage_batch_sha256'],
                'Completion requires the approved sealed copy.')
    if storage_only:
        require(resume and not verify_only and probe is None and 'first_copy' in binding
                and 'storage_batch_sha256' in binding
                and target.owner is receipt.owner and target.owner.verified
                and target.owner.binding == digest(target.owner.review)
                and target.owner.review.get('approved_operation') == 'resume-storage'
                and target.owner.review.get('transfer_sha256') == digest(binding)
                and target.owner.review.get('manifest_sha256') == manifest
                and target.owner.review.get('storage_batch_sha256') == binding['storage_batch_sha256'],
                'Storage recovery requires the approved first-copy resume.')
    require(
        timestamp(binding['cutoff']) <= datetime.now(timezone.utc) < timestamp(binding['dispose_by']),
        'Capture outside authorized retention interval.',
    )
    source, expected = load_capture(archive, binding, manifest)
    destination_writers_stopped(target)
    identity = dict(format=binding['format'], binding=digest(binding), manifest=manifest)
    bans = {row['id']: row['banned_until'] for row in source['tables']['auth.users']}
    names = {key: digest([manifest, key]) for key in expected}
    if verify_only or complete_only:
        if complete_only:
            state, tag = receipt.request('read the interrupted copy and its version', versioned=True)
            verified = dict.fromkeys(set(names.values()) | {'relational'}, 'verified')
            require(state == dict(identity=identity, status='started', original_bans=bans, units=verified),
                    'Expected the exact fully verified, unfinished receipt.')
        else:
            state = receipt.read()
            complete(state, identity)
            require(state.get('original_bans') == bans, 'Original account restrictions differ.')
            require(set(state['units']) == set(names.values()) | {'relational'}, 'Completion unit list mismatch.')
        with storage_phase(binding, target, expected=expected, manifest=manifest):
            final = read_index(target.query, target.objects)
        actual = read_snapshot(target.query, binding)
        if probe is not None:
            actual = _before_probe(source, actual, probe)
        proof = verify_copy(source, expected, actual, final)
        if complete_only:
            destination_writers_stopped(target)  # Recheck after the full download, before completing the receipt.
            require(datetime.now(timezone.utc) < timestamp(binding['dispose_by']), 'Capture expired.')
            receipt.finish_verified(state, tag, proof)
        else:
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
        if storage_only:
            require(state == dict(identity=identity, status='started', original_bans=bans,
                                  units={'relational': 'pending'}),
                    'Expected only the interrupted database checkpoint.')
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

        if storage_only:
            require(not inventory(target.query), 'Storage recovery requires empty buckets.')
        current = read_snapshot(target.query, binding)
        index = {} if storage_only else read_index(target.query, target.objects)
        require(
            all(k in expected and expected[k] == v and names[k] in units for k, v in index.items()),
            'Unexplained or changed production object.',
        )
        require(
            all(k in index or units.get(n) != 'verified' for k, n in names.items()),
            'A verified production object disappeared.',
        )
        existing = units.get('relational')
        if storage_only:
            # No fallback to a database write, even if the target looks empty.
            relational.reconcile(source, current)
            require(not inventory(target.query), 'Storage changed during recovery.')
        elif not existing:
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
        if not storage_only and existing != 'verified':
            relational.restore(source, current, target.execute)
            relational.reconcile(source, read_snapshot(target.query, binding))
        if units['relational'] != 'verified':
            mark('relational', 'verified')
        with storage_phase(binding, target, expected=expected, receipt=receipt, state=state, manifest=manifest,
                           storage_only=storage_only):
            for key, attrs in sorted(expected.items()):
                name = names[key]
                if key not in index:
                    if name not in units:
                        mark(name, 'pending')
                    target.objects.transfer(key, attrs, archive.frame(key))
                if units[name] != 'verified':
                    require(target.objects.transfer(key, attrs) == archive.frame(key), 'Object bytes changed.')
                    mark(name, 'verified')
            final = read_index(target.query, target.objects)
        proof = verify_copy(source, expected, read_snapshot(target.query, binding), final)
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
