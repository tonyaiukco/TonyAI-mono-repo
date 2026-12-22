"""Offline, owner-launched synthetic rehearsals from the exact reviewed checkouts."""

import hashlib
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import hosted_target
from migration_binding import clean, git
from pooler import ROOT
from production_authority import (
    DIGEST,
    approve,
    canonical,
    digest,
    private_bytes,
    require,
    save_private,
)

POSTGRES = 'postgres:17'
IMAGES = {
    'postgres': (POSTGRES,),
    'gotrue': (POSTGRES, 'public.ecr.aws/supabase/gotrue:v2.197.0', 'node:22.23.3-bookworm-slim'),
}
PG = 'test_production_relational_postgres.LocalRelationalRehearsal.'
AUTH = 'test_production_gotrue.GoTrueProof.'
SUITES = {
    'postgres': [
        PG + name
        for name in (
            'test_migrated_restore',
            'test_historical_refusal',
            'test_isolated_factor_restore',
            'test_numeric_fidelity',
            'test_storage_sql_and_auxiliary_data',
            'test_audit_restore_and_orphan_refusal',
            'test_fuel_batch_refusal',
            'test_entry_party_refusal',
            'test_unassignable_grant_refusal',
            'test_catalog_preflight',
            'test_insert_trigger_matrix',
            'test_admission_matches_origin_restore',
        )
    ]
    + [
        'test_production_qualification_activation.ActivationTests.test_api_hold_and_signed_lock_contract',
        'test_production_qualification_activation.ActivationTests.test_disposable_database_activation_and_replay_refusal',
    ],
    'gotrue': [
        AUTH + name
        for name in (
            'test_held_mail_suppression', 'test_local_gotrue', 'test_unprotected_mail_control',
            'test_discard_mutates_recovery', 'test_separate_verification', 'test_hook_faults', 'test_hook_configuration', 'test_restricted_provider',
        )
    ],
}
GATES = {'rehearsal': 'postgres', 'gotrue_rehearsal': 'gotrue'}


def header(candidate, suite, version):
    return canonical(
        dict(
            candidate=digest(candidate),
            helper_sha=candidate['helper_sha'],
            source_sha=candidate['source']['source_sha'],
            suite=suite,
            version=version,
        )
    )


def verify_log(raw, candidate, result):
    # Require the exact verbose unittest transcript. No skipped, failed, repeated
    # or unknown test, extra run or partial footer counts as a successful run.
    suite = result['suite']
    version = result['version']
    require(
        isinstance(version, dict)
        and set(version) == set(IMAGES[suite])
        and all(isinstance(v, str) and re.fullmatch(DIGEST, v) for v in version.values()),
        'Invalid cached image digests.',
    )
    lines = raw.splitlines()
    require(
        lines and lines[0] == header(candidate, suite, version), 'Rehearsal source or image header mismatch.'
    )
    tests = SUITES[suite]
    names = [(name.split('.')[-1] + ' (' + name + ') ... ok').encode() for name in tests]
    require(lines[1 : 1 + len(names)] == names, 'Missing or unexpected rehearsal tests.')
    tail = lines[1 + len(names) :]
    require(
        len(tail) == 6
        and tail[0] == b''
        and tail[1] == b'-' * 70
        and tail[3] == b''
        and tail[4] == b'OK'
        and tail[5] == b'exit_code=0',
        'Unsuccessful or skipped rehearsal.',
    )
    match = re.fullmatch(rb'Ran ([1-9][0-9]*) tests in [0-9]+(?:\.[0-9]+)?s', tail[2])
    require(match and int(match[1]) == result['tests'] == len(tests), 'Wrong rehearsal count.')


def image_digests(suite, env):
    sock = Path.home() / '.docker/run/docker.sock'
    host = 'unix://' + str(sock if sock.is_socket() else '/var/run/docker.sock')
    versions = {}
    for tag in IMAGES[suite]:
        out = subprocess.run(
            ['docker', '--host', host, 'image', 'inspect', '--format', '{{.Id}}', tag],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        require(re.fullmatch(DIGEST, out.stdout.strip()), 'Missing local Docker image digest.')
        versions[tag] = out.stdout.strip()
    return versions


REHEARSAL_INPUTS = (
    'packages/db/prisma/migrations',
    'packages/db/factor-releases',
    'packages/db/scripts/runtime-role.mjs',
    'apps/api/src/users/auth-hold.ts',
    'apps/api/src/users/production-hold.spec.ts',
)


def clean_infra(owner):
    # Require exactly one ignored file. Never exclude its path from Git's tracked checks.
    policy = hosted_target.PRODUCTION_PATH
    status = git(
        ROOT, 'status', '-z', '--untracked-files=all', '--porcelain', '--ignored', '--', 'infra', *REHEARSAL_INPUTS
    )
    require(
        status == b'!! infra/config/hosted-production.local.json\0',
        'Rehearsal requires a pristine infra and rehearsal inputs except the reviewed policy.',
    )
    require(
        policy == ROOT / 'infra/config/hosted-production.local.json'
        and policy.resolve() == policy
        and policy.is_file()
        and digest(hosted_target.production_target()) == owner.review['policy_sha256'],
        'Rehearsal requires the reviewed production policy.',
    )


def rehearse(root, owner, candidate, source):
    helper = candidate['helper_sha']
    sha = candidate['source']['source_sha']
    require(
        helper == owner.review['helper_sha']
        and candidate['project_ref'] == owner.ref
        and digest(candidate) == owner.review['candidate_sha256'],
        'Unreviewed rehearsal candidate.',
    )
    clean(ROOT, helper)
    clean_infra(owner)
    clean(source, sha)

    def tree(path, revision):
        return git(path, 'ls-tree', '-r', revision, '--', *REHEARSAL_INPUTS)

    tracked = tree(ROOT, helper)
    require(tracked and tracked == tree(source, sha), 'Rehearsal inputs differ from accepted source.')
    env = {k: os.environ[k] for k in ('PATH', 'HOME')}
    env.update(TONYAI_LOCAL_PG_REHEARSAL='1', TONYAI_LOCAL_GOTRUE_REHEARSAL='1', PYTHON_COLORS='0')
    approve('offline disposable PostgreSQL and GoTrue rehearsals', digest(candidate))
    pending = []
    for gate, suite in GATES.items():
        proof = root / ('proof-' + gate + '.json')
        log = proof.with_suffix('.log')
        require(not proof.exists() and not proof.is_symlink(), 'Rehearsal proof already exists.')
        version = image_digests(suite, env)
        try:
            fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            require(False, 'Rehearsal log already exists. Archive the entire attempt first.')
        with os.fdopen(fd, 'wb') as stream, tempfile.TemporaryDirectory() as cache:
            stream.write(header(candidate, suite, version) + b'\n')
            stream.flush()
            run = subprocess.run(
                [
                    sys.executable,
                    '-B',
                    '-s',
                    '-X',
                    'pycache_prefix=' + cache,
                    '-m',
                    'unittest',
                    '-v',
                    *SUITES[suite],
                ],
                cwd=ROOT / 'infra/tests',
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=stream,
                stderr=subprocess.STDOUT,
                check=False,
            )
            stream.write(f'exit_code={run.returncode}\n'.encode())
            stream.flush()
            os.fsync(stream.fileno())
        require(
            run.returncode == 0 and image_digests(suite, env) == version, 'Failed rehearsal or image drift.'
        )
        clean(ROOT, helper)
        clean_infra(owner)
        clean(source, sha)
        raw = private_bytes(log)
        result = dict(
            source_sha=sha,
            helper_sha=helper,
            suite=suite,
            version=version,
            exit_code=run.returncode,
            tests=len(SUITES[suite]),
            skipped=0,
            log_sha256=hashlib.sha256(raw).hexdigest(),
        )
        verify_log(raw, candidate, result)
        pending.append(
            (
                proof,
                dict(
                    candidate=digest(candidate),
                    project_ref=owner.ref,
                    gate=gate,
                    subject=digest(None),
                    evidence=result,
                ),
            )
        )
    for path, data in pending:
        save_private(path, data)
