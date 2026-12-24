"""Encrypted, single-cutoff archive. Evidence never includes individual keys or file paths."""

import hashlib
import json
import os
import re
import subprocess
from collections import defaultdict
from pathlib import Path

import production_relational as relational
from cloud_ops import BUCKETS
from production_authority import FIRST_LEDGER, HASH, SHA, canonical, digest, first_copy, require, timestamp
from production_storage import read_index
from production_batch import storage_phase


class Archive:
    def __init__(self, directory, key, binding):
        require(
            len(key) == 32
            and len(set(key)) >= 16
            and directory.is_dir()
            and not directory.is_symlink()
            and directory.stat().st_uid == os.getuid()
            and not directory.stat().st_mode & 0o077,
            'Private directory and independent encryption key required.',
        )
        self.directory, self.key, self.binding = directory, key, digest(binding)

    def frame(self, name, value=None):
        label = digest([self.binding, name])
        file = self.directory / label
        require(not file.is_symlink(), 'Archive link refused.')
        writing = value is not None
        data = value if writing else file.read_bytes()
        tool = Path(__file__).with_name('production_envelope.mjs')
        result = subprocess.run(
            ['node', str(tool), 'seal' if writing else 'open'],
            input=self.key + bytes.fromhex(label) + data,
            capture_output=True,
            env={'PATH': os.environ['PATH']},
            check=False,
        )
        require(result.returncode == 0, 'Archive authentication failed.')
        if not writing:
            return result.stdout
        with os.fdopen(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as stream:
            stream.write(result.stdout)
            stream.flush()
            os.fsync(stream.fileno())


def measurements(tables, index):
    """PostgreSQL text under fixed settings + column types in the sealed catalog."""

    def measure(rows):
        h = hashlib.sha256()
        for raw in sorted(map(canonical, rows)):
            h.update(len(raw).to_bytes(8, 'big'))
            h.update(raw)
        return [len(rows), h.hexdigest()]

    tenants = defaultdict(list)
    parents = {
        k: {row['id']: row['organisation_id'] for row in tables.get('public.' + t, [])}
        for k, t in [
            ('subsidiary_id', 'subsidiaries'),
            ('boundary_id', 'inventory_boundaries'),
            ('profile_id', 'profiles'),
        ]
    }
    for name, rows in tables.items():
        for row in rows:
            org = row.get('organisation_id') or (row.get('id') if name == 'public.organisations' else None)
            if not org:
                for column, lookup in parents.items():
                    if row.get(column) in lookup:
                        org = lookup[row[column]]
                        break
            tenants[org or 'shared'].append([name, row])
    return dict(
        tables={k: measure(v) for k, v in tables.items()},
        tenants={k: measure(v) for k, v in tenants.items()},
        buckets={b: measure([[p, v] for (bucket, p), v in index.items() if bucket == b]) for b in BUCKETS},
    )


def read_snapshot(query, binding):
    if 'first_copy' in binding:
        require(binding['migrations_sha256'] == FIRST_LEDGER, 'Unexpected first-copy migration chain.')
        return relational.capture(query, first_copy=True)
    return relational.capture(query)


def preflight(binding, gates):
    require(
        binding.get('format') == relational.FORMAT
        and binding['source'] != binding['destination']
        and all(re.fullmatch('[a-z]{20}', binding[k]) for k in ('source', 'destination'))
        and re.fullmatch(SHA, binding['source_sha'])
        and re.fullmatch(HASH, binding['candidate'])
        and re.fullmatch(HASH, binding['migrations_sha256'])
        and timestamp(binding['cutoff']) < timestamp(binding['dispose_by']),
        'Invalid transfer scope.',
    )
    from production_evidence import TRANSFER

    reduced = first_copy(gates, binding['source_sha'])
    if 'storage_batch_sha256' in binding or 'storage_batch_sha256' in gates:
        pin = gates.get('storage_batch_sha256')
        require(reduced and isinstance(pin, str) and re.fullmatch(HASH, pin)
                and binding.get('storage_batch_sha256') == pin, 'Storage inventory pin changed.')
    require(
        binding.get('first_copy') == gates.get('first_copy')
        and ('first_copy' in binding) == reduced
        and (not reduced or binding['migrations_sha256'] == FIRST_LEDGER),
        'First-copy decision or migration binding mismatch.',
    )
    require(
        reduced or all(isinstance(gates.get(k), str) and re.fullmatch(HASH, gates[k]) for k in TRANSFER),
        'Missing transfer evidence pins.',
    )
    for gate in (
        'access_closed',
        'cleanup_held',
        'writers_paused',
        'dispatch_paused',
        'retries_paused',
        'uploads_settled',
        'auth_quiet',
    ):
        require(gates.get(gate) is True, 'Missing transfer prerequisite.')


def writer_counters(query):
    # Additional drift detector for writes reverted between two content reads.
    # Counters may lag. The owner must independently quiesce all writers.
    stats = query("""BEGIN READ ONLY;
SELECT jsonb_build_object(
  'reset', (SELECT stats_reset FROM pg_stat_database WHERE datname=current_database()),
  'writes', (SELECT jsonb_object_agg(schemaname||'.'||relname,
                  jsonb_build_array(n_tup_ins,n_tup_upd,n_tup_del))
             FROM pg_stat_all_tables WHERE schemaname IN ('public','auth','storage')),
  'writers', (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
              AND pid<>pg_backend_pid() AND backend_xid IS NOT NULL));
COMMIT;""")
    require(stats['writers'] == 0 and stats['writes'], 'Unsettled source writer or missing counters.')
    return stats


def capture(binding, gates, qa, target, archive, observe):
    preflight(binding, gates)
    require(
        archive.binding == digest(binding) and not any(archive.directory.iterdir()),
        'Fresh encrypted capture directory required.',
    )
    observe()
    before = writer_counters(qa.query)
    source = read_snapshot(qa.query, binding)
    require(
        digest(source['catalog']['migrations']) == binding['migrations_sha256'],
        'QA migration history differs from the candidate.',
    )
    relational.validate_target(source, read_snapshot(target.query, binding))
    require(not read_index(target.query, target.objects), 'Target object inventory is not empty.')
    with storage_phase(binding, qa):
        index = read_index(qa.query, qa.objects, archive.frame)
        relational.validate_storage(source, index)
        again = read_index(qa.query, qa.objects)
    check = read_snapshot(qa.query, binding)
    observe()
    require(
        {k: v for k, v in source.items() if k != 'snapshot_at'}
        == {k: v for k, v in check.items() if k != 'snapshot_at'}
        and index == again
        and before == writer_counters(qa.query),
        'Unstable cutoff. Obtain approval for a new capture.',
    )
    require(
        timestamp(binding['cutoff'])
        <= timestamp(source['snapshot_at'])
        <= timestamp(check['snapshot_at'])
        < timestamp(binding['dispose_by']),
        'Snapshot outside transfer window.',
    )
    result = dict(
        binding=binding,
        snapshot_at=source['snapshot_at'],
        scope=measurements(source['tables'], index),
        catalog=digest(source['catalog']),
        source=digest(source),
    )
    archive.frame('snapshot', canonical(source))
    archive.frame('objects', canonical([[*key, attrs] for key, attrs in sorted(index.items())]))
    archive.frame('manifest', canonical(result))
    return digest(result)


def load_capture(archive, binding, expected):
    manifest = json.loads(archive.frame('manifest'))
    require(
        binding.get('format') == relational.FORMAT
        and archive.binding == digest(binding)
        and digest(manifest) == expected
        and manifest['binding'] == binding,
        'Capture binding mismatch.',
    )
    source = json.loads(archive.frame('snapshot'))
    index = {(b, p): attrs for b, p, attrs in json.loads(archive.frame('objects'))}
    require(
        source['snapshot_at'] == manifest['snapshot_at']
        and digest(source) == manifest['source']
        and digest(source['catalog']) == manifest['catalog']
        and measurements(source['tables'], index) == manifest['scope'],
        'Archive differs from manifest.',
    )
    require((source['demo_clear'] is None) == ('first_copy' in binding), 'Different capture policy.')
    relational.validate_source(source)
    relational.validate_storage(source, index)
    for key, attrs in index.items():
        data = archive.frame(key)
        require(
            len(data) == attrs['size'] and hashlib.sha256(data).hexdigest() == attrs['sha256'],
            'Archived object differs from manifest.',
        )
    return source, index
