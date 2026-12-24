"""Owner-only release command. One explicit operation per invocation."""

import argparse
import getpass
import json
import re
import subprocess
import sys
import warnings
from datetime import datetime, timezone
from pathlib import Path
from time import sleep

from migration_binding import clean, committed, git
from pooler import ROOT, SafeFailure
import production_first_copy as initial
from production_authority import (
    first_copy,
    PRIVATE,
    Owner,
    azure,
    canonical,
    digest,
    load_private,
    require,
    save_private,
    timestamp,
)
from production_build import build, migrate, read_vault, store_secret, verify_runtime
from production_candidate import KINDS, accepted, bind_images, observe
from production_capture import Archive, capture, load_capture, preflight
from production_evidence import (
    TRANSFER,
    artifact,
    attest,
    db_gates,
    db_receipt,
    post_import_receipt,
    verify_auth,
    verify_post_import,
    verify_probe,
)
from production_qualification import (
    require_dns,
    require_qualification,
    require_cutover,
    require_origins,
    require_smtp,
)
from secure_transport import json_request
from production_relational import FORMAT
from production_receipt import Receipt, complete
from production_rehearsal import GATES, clean_infra, rehearse
from production_terraform import STAGES, _resource_id, invoke, verify_certificates
from production_transfer import Database, destination_writers_stopped, restore

ORDER = ('runtime', 'restricted', 'mail', 'bind', 'certificates', 'tls', 'monitored', 'open', 'availability')
DB_ACTIONS = (
    'probe',
    'bucket-preflight',
    'migrate',
    'owner-check',
    'runtime-check',
    'post-import-owner-check',
)
ACTIONS = (
    'seal',
    'rehearse',
    'build-web',
    'build-api',
    'bind-images',
    'recover-plan',
    'recover-apply',
    'recover-ip-plan',
    'recover-ip-apply',
    'recover-pair-plan',
    'recover-pair-apply',
    'recover-create-plan',
    'recover-create-apply',
    'recover-verify-plan',
    'store-runtime',
    'store-smtp',
    'verify-runtime',
    'plan',
    'apply',
    'promote-plan',
    'promote-apply',
    'promote-migrate',
    'capture',
    'import',
    'resume',
    'resume-storage',
    'complete-copy',
    'verify-copy',
    'release-lease',
    'dispose',
    'verify-disposal',
    *DB_ACTIONS,
)


def local(name):
    return load_private(PRIVATE / (name + '.json'))


def record(name, data):
    save_private(PRIVATE / (name + '.json'), data)


def check_release(owner, source, acceptance):
    return accepted(owner, source, acceptance, observe(owner, acceptance))


def candidate_for(owner, seal):
    candidate = bind_images(seal, {k: local('build-' + k) for k in KINDS})
    require(
        candidate == local('candidate') and owner.review['candidate_sha256'] == digest(candidate),
        'Candidate does not match the independent review.',
    )
    return candidate


# The first copy was already built before the receipt access fix.
CONTROL_BASE = '4b3bb1e31f56b6469e7e1372afa1fa3ef28c2248'
CONTROL_RUNNER = '2ecc59a339b8947acf1962368045a70772cd73d4'
CONTROL_CANDIDATE = '04322a5bab15a26880d17998b603f7489b83c6de52e871d237a56e4a2fcba440'


def check_control_runner(owner, op, reduced):
    review = owner.review
    require(
        reduced and op not in ('seal', 'build-api', 'build-web', 'bind-images')
        and review['control_seal_helper_sha'] == CONTROL_BASE
        and review.get('candidate_sha256') == CONTROL_CANDIDATE,
        'Invalid first-copy control runner scope.',
    )
    clean_infra(owner)
    runner = review['helper_sha']
    # The reviewed control runner already verified the original seal and migrated the target.
    git(ROOT, 'merge-base', '--is-ancestor', CONTROL_RUNNER, runner)
    paths = git(
        ROOT, 'diff-tree', '--no-commit-id', '--no-renames', '--ignore-submodules=none',
        '--name-only', '-r', '-z', CONTROL_RUNNER, runner,
    ).split(b'\0')
    require(
        set(filter(None, paths)) == {
            b'infra/scripts/production_release.py',
            b'infra/scripts/production_terraform.py',
            b'infra/tests/test_production_first_copy.py',
            b'infra/tests/test_production_terraform.py',
            b'infra/runbooks/14-production-release.md',
        },
        'Unexpected changes in first-copy control runner.',
    )


# The original seal predates the reviewed diagnostic location fix.
SEALED_HELPER = '8ce85b00c7cac1548b8c602b4e0b672d13ef9cd6'
DIAGNOSTICS_HELPER = '50d1c254712f8a8040d51fcc956f5cb13af9507d'


def check_runtime_runner(owner, op, stage):
    review = owner.review
    require(
        op in ('plan', 'apply')
        and stage == review.get('stage') == 'runtime'
        and review.get('access_closed') is True
        and review['runtime_seal_helper_sha'] == SEALED_HELPER,
        'Invalid runtime runner scope.',
    )
    clean_infra(owner)
    runner = review['helper_sha']
    git(ROOT, 'merge-base', '--is-ancestor', DIAGNOSTICS_HELPER, runner)
    paths = git(
        ROOT, 'diff-tree', '--no-commit-id', '--no-renames', '--ignore-submodules=none',
        '--name-only', '-r', '-z', DIAGNOSTICS_HELPER, runner,
    ).split(b'\0')
    allowed = {
        b'infra/scripts/production_release.py',
        b'infra/tests/test_production_release.py',
        b'infra/runbooks/14-production-release.md',
    }
    require(
        set(filter(None, paths)) == allowed
        and committed(ROOT, runner, 'infra/scripts/production_release.py') == Path(__file__).read_bytes(),
        'Unexpected changes since the reviewed diagnostics fix.',
    )


RECOVERY_BASE = '309492f3b736307b63653fad07737fc07ecdc185'


BIND_BASE = '777682a2f81be206cfca51a206a7469d4f64baf7'


MONITORING_BASE = '04d027fb365e2987725028a207ec3fe96a8f47f2'


def check_monitoring_runner(owner, op, stage):
    review = owner.review
    original = local('monitoring-original-review')
    runner = review['helper_sha']
    require(
        op in ('plan', 'apply') and stage == review.get('stage') == 'monitored'
        and review.get('access_closed') is True and original['helper_sha'] == SEALED_HELPER
        and not any(k in original for k in ('api_recovery', 'runtime_seal_helper_sha', 'bind_recovery_sha256',
                                            'monitoring_repair_sha256', 'previous_operator_cidr',
                                            'additional_operator_cidr', 'absent_api_sha256', 'recovered_pair_sha256'))
        and canonical(review) == canonical(dict(original, helper_sha=runner, monitoring_repair_sha256=digest(original)))
        and not (PRIVATE / 'applied-monitored.json').exists(),
        'Invalid monitoring repair scope.',
    )
    clean_infra(owner)
    git(ROOT, 'merge-base', '--is-ancestor', MONITORING_BASE, runner)
    paths = git(
        ROOT, 'diff-tree', '--no-commit-id', '--no-renames', '--ignore-submodules=none',
        '--name-only', '-r', '-z', MONITORING_BASE, runner,
    ).split(b'\0')
    require(
        set(filter(None, paths)) == {
            b'infra/scripts/production_release.py',
            b'infra/scripts/production_terraform.py',
            b'infra/scripts/production_monitoring.py',
            b'infra/tests/test_production_monitoring.py',
            b'infra/tests/production_mock_plans.py',
            b'infra/runbooks/14-production-release.md',
        },
        'Unexpected changes in monitoring repair runner.',
    )


def check_bind_runner(owner, op, stage):
    review = owner.review
    closure = local('restricted-recovery-closure')
    receipt = local('applied-restricted')
    require(
        op in ('plan', 'apply') and stage == review.get('stage') == 'bind'
        and review.get('access_closed') is True
        and not any(k in review for k in ('api_recovery', 'runtime_seal_helper_sha', 'previous_operator_cidr',
                                         'additional_operator_cidr', 'absent_api_sha256', 'recovered_pair_sha256'))
        and review['bind_recovery_sha256'] == receipt['recovery_sha256'] == digest(closure)
        and closure['verification_helper'] == BIND_BASE and closure['serial'] == 5
        and closure['access_closed'] is True and closure['preserve_both_rules'] is True
        and closure['candidate'] == receipt['candidate'] == review['candidate_sha256']
        and receipt['stage'] == 'restricted' and receipt['inputs'] == closure['inputs']
        and not (PRIVATE / 'applied-bind.json').exists(),
        'Invalid recovered bind review.',
    )
    clean_infra(owner)
    runner = review['helper_sha']
    git(ROOT, 'merge-base', '--is-ancestor', BIND_BASE, runner)
    paths = git(
        ROOT, 'diff-tree', '--no-commit-id', '--no-renames', '--ignore-submodules=none',
        '--name-only', '-r', '-z', BIND_BASE, runner,
    ).split(b'\0')
    require(
        set(filter(None, paths)) == {
            b'infra/scripts/production_release.py',
            b'infra/scripts/production_terraform.py',
            b'infra/scripts/production_recovery.py',
            b'infra/tests/test_production_recovery.py',
            b'infra/runbooks/14-production-release.md',
        },
        'Unexpected changes in recovered bind runner.',
    )


def check_recovery_runner(owner, op):
    review = owner.review
    verify = op == 'recover-verify-plan'
    after_conflict = verify or op in ('recover-create-plan', 'recover-create-apply')
    require(
        (after_conflict or op in ('recover-plan', 'recover-apply', 'recover-ip-plan', 'recover-ip-apply',
               'recover-pair-plan', 'recover-pair-apply'))
        and verify == ('recovered_pair_sha256' in review)
        and after_conflict == ('absent_api_sha256' in review)
        and (after_conflict or op.startswith('recover-pair-')) == ('additional_operator_cidr' in review)
        and op.startswith('recover-ip-') == ('previous_operator_cidr' in review)
        and review.get('api_recovery')
        and 'runtime_seal_helper_sha' not in review
        and review.get('stage') == 'restricted'
        and review.get('access_closed') is True
        and (PRIVATE / 'recovery-attempt.json').exists() == after_conflict
        and all((PRIVATE / name).exists() == verify for name in ('creation-attempt.json', 'creation-returned.json'))
        and not any((PRIVATE / name).exists() for name in ('recovery-returned.json', 'applied-restricted.json')),
        'Invalid or consumed API recovery review.',
    )
    clean_infra(owner)
    runner = review['helper_sha']
    git(ROOT, 'merge-base', '--is-ancestor', RECOVERY_BASE, runner)
    paths = git(
        ROOT, 'diff-tree', '--no-commit-id', '--no-renames', '--ignore-submodules=none',
        '--name-only', '-r', '-z', RECOVERY_BASE, runner,
    ).split(b'\0')
    require(
        set(filter(None, paths)) == {
            b'infra/scripts/production_release.py',
            b'infra/scripts/production_terraform.py',
            b'infra/scripts/production_recovery.py',
            b'infra/tests/test_production_recovery.py',
            b'infra/runbooks/14-production-release.md',
        },
        'Unexpected changes in API recovery runner.',
    )


def original_runtime_candidate(owner, source, acceptance):
    # Compare the fresh observation with the original seal without rebinding any receipt.
    current = check_release(owner, source, acceptance)
    original = local('seal')
    require(
        current['helper_sha'] == owner.review['helper_sha']
        and original['helper_sha'] == SEALED_HELPER
        and canonical(dict(current, helper_sha=SEALED_HELPER)) == canonical(original),
        'Runtime release differs from the original seal.',
    )
    candidate = candidate_for(owner, original)
    for gate in GATES:
        artifact(PRIVATE, owner, candidate, gate)
    return candidate


def binding_for(owner, candidate):
    review = owner.review
    return dict(
        **({'storage_batch_sha256': review['storage_batch_sha256']} if 'storage_batch_sha256' in review else {}),
        **({'first_copy': review['first_copy']} if first_copy(review, candidate['source']['source_sha']) else {}),
        format=FORMAT,
        source=owner.policy['qa_project_ref'],
        destination=owner.ref,
        source_sha=candidate['source']['source_sha'],
        candidate=digest(candidate),
        migrations_sha256=digest([[m['name'], m['sha256']] for m in candidate['source']['migrations']]),
        cutoff=review['cutoff'],
        dispose_by=review['dispose_by'],
    )


def private_archive(binding):
    value = getpass.getpass('Independent archive key (64 random hex digits): ')
    require(re.fullmatch('[a-f0-9]{64}', value), 'Invalid archive key.')
    return Archive(PRIVATE / ('capture-' + digest(binding)), bytes.fromhex(value), binding)


def production_db(owner):
    versions = owner.journal['versions']
    return Database(
        owner,
        owner.ref,
        read_vault(owner, 'direct-url', versions['direct_url_version']),
        read_vault(owner, 'supabase-service-role-key', versions['backend_secret_version']),
        True,
    )


# The original import review already pins the manifest, target, source, images,
# transfer window and file inventory. Only the runner and operation may change.
STORAGE_BASE = 'e1220c3d2e3eaaaa6bc76fdbf412cfa023d97dea'
COMPLETION_BASE = 'b85a3be0b05e0747313c24c6b8ed9c95747cabaa'
RECOVERY_OPERATIONS = ('resume-storage', 'complete-copy')
STORAGE_IMPORT_REVIEW = '5cb35b6677bb598c371f9f9c7185a9d480505ebc0f8cacc2a2c82bb0f6958f01'


def check_storage_runner(owner, op, reduced):
    review = owner.review
    original = dict(review, helper_sha=STORAGE_BASE, approved_operation='import')
    require(
        reduced and op in RECOVERY_OPERATIONS and op == review.get('approved_operation')
        and digest(original) == STORAGE_IMPORT_REVIEW,
        'Storage recovery requires the original first-copy import review.',
    )
    clean_infra(owner)
    runner = review['helper_sha']
    base = COMPLETION_BASE if op == 'complete-copy' else STORAGE_BASE
    git(ROOT, 'merge-base', '--is-ancestor', base, runner)
    paths = git(ROOT, 'diff-tree', '--no-commit-id', '--no-renames', '--ignore-submodules=none',
                '--name-only', '-r', '-z', base, runner).split(b'\0')
    expected = {
        b'infra/scripts/production_release.py',
        b'infra/scripts/production_transfer.py',
        b'infra/scripts/production_batch.py',
        b'infra/tests/test_production_storage_recovery.py',
        b'infra/runbooks/14-production-release.md',
    }
    if op == 'complete-copy':
        expected.add(b'infra/scripts/production_receipt.py')
    require(set(filter(None, paths)) == expected, 'Unexpected changes in storage recovery runner.')


TRANSFER_OPERATIONS = ('capture', 'import', 'resume', *RECOVERY_OPERATIONS, 'verify-copy')


def transfer(owner, candidate, operation, observe_again):
    require(operation in TRANSFER_OPERATIONS, 'Unsupported transfer operation.')
    require_cutover(owner, candidate, operation)
    binding = binding_for(owner, candidate)
    review = owner.review
    require(
        review['transfer_sha256'] == digest(binding)
        and review['access_closed'] is True
        and timestamp(binding['cutoff']) <= datetime.now(timezone.utc) < timestamp(binding['dispose_by']),
        'Missing legal, rehearsal, safety or cutoff evidence.',
    )
    reduced = 'first_copy' in binding
    if not reduced:
        for gate in TRANSFER:
            artifact(PRIVATE, owner, candidate, gate)
    db_gates(PRIVATE, owner, candidate)
    if reduced:
        restricted_pair(owner, candidate)
    else:
        require_stage('monitored', candidate)
    require(not (PRIVATE / 'applied-open.json').exists(), 'Transfer window closed.')
    preflight(binding, review)
    origins = local('restricted-origins')
    if reduced:
        require(digest(origins) == review['restricted_origins_sha256'], 'Unreviewed restricted origins.')
    else:
        artifact(PRIVATE, owner, candidate, 'restricted_auth', origins)
    require_origins(origins, project_ref=owner.ref, default_domain=review['default_domain'],
                    signing_key_id=owner.journal['signing_key_id'])
    verify_auth(owner, origins)
    if operation == 'capture':
        require(Receipt(owner).read(missing=True) is None, 'Destination already initialized or pending.')
        require(datetime.now(timezone.utc) < timestamp(review['quiet_until']), 'Quiet window ended.')
        owner.confirm('one-time QA cutoff', binding)
        directory = PRIVATE / ('capture-' + digest(binding))
        directory.mkdir(mode=0o700)
        archive = private_archive(binding)

        def checked():
            observe_again()
            require(datetime.now(timezone.utc) < timestamp(review['quiet_until']), 'Quiet window ended.')

        qa = Database(
            owner,
            binding['source'],
            getpass.getpass('Private QA owner session URL: '),
            getpass.getpass('Private QA Storage key: '),
            False,
        )
        manifest = capture(binding, review, qa, production_db(owner), archive, checked)
        record('capture-receipt', dict(format=binding['format'], binding=digest(binding), manifest=manifest))
        return
    identity = transfer_identity(owner, binding)
    if operation == 'complete-copy':
        require(not (PRIVATE / 'reconciled.json').exists(), 'Existing reconciliation. Use verify-copy.')
    owner.confirm('one-time production ' + operation, identity, paid=True)
    result = restore(
        private_archive(binding),
        binding,
        identity['manifest'],
        production_db(owner),
        Receipt(owner),
        resume=operation in ('resume', 'resume-storage'),
        storage_only=operation == 'resume-storage',
        complete_only=operation == 'complete-copy',
        verify_only=operation == 'verify-copy',
    )
    if operation == 'verify-copy' and (PRIVATE / 'reconciled.json').exists():
        require(result == local('reconciled'), 'Local receipt mismatch.')
    else:
        record('reconciled', result)


def transfer_identity(owner, binding):
    identity = dict(format=binding['format'], binding=digest(binding), manifest=owner.review['manifest_sha256'])
    require(identity == local('capture-receipt'), 'Missing or altered capture receipt.')
    return identity


def disposal(owner, candidate, verify=False):
    # Destroy only authenticated frames, never provider data or the terminal receipt.
    binding = binding_for(owner, candidate)
    identity = transfer_identity(owner, binding)
    state = Receipt(owner).read()
    complete(state, identity)
    local_copy = local('reconciled')
    require(
        local_copy['identity'] == identity
        and local_copy['proof'] == state['proof']
        and local_copy['bans_sha256'] == digest(state['original_bans']),
        'Missing retained account restrictions.',
    )
    directory = PRIVATE / ('capture-' + identity['binding'])
    if verify:
        receipt = local('disposed')
        require(
            not directory.is_symlink()
            and not directory.exists()
            and receipt['intent'] == local('disposal-started')
            and receipt['intent']['identity'] == identity
            and receipt['intent']['proof'] == state['proof']
            and timestamp(receipt['completed_at']) <= datetime.now(timezone.utc),
            'Missing or conflicting archive disposal evidence.',
        )
        require(
            timestamp(receipt['completed_at']) <= timestamp(binding['dispose_by']),
            'Archive disposal was overdue.',
        )
        return
    require(
        not (PRIVATE / 'disposed.json').exists() and not (PRIVATE / 'disposal-started.json').exists(),
        'Disposal already started. Inspect the existing receipts.',
    )
    artifact(PRIVATE, owner, candidate, 'disposal_reviewed', identity)
    archive = private_archive(binding)
    source, index = load_capture(archive, binding, identity['manifest'])
    require(
        state['original_bans'] == {row['id']: row['banned_until'] for row in source['tables']['auth.users']},
        'Missing original account restrictions.',
    )
    labels = {digest([identity['binding'], name]) for name in ['snapshot', 'objects', 'manifest', *index]}
    require(
        {f.name for f in directory.iterdir()} == labels
        and all(f.is_file() and not f.is_symlink() and f.stat().st_nlink == 1 for f in directory.iterdir()),
        'Unexpected archive contents. Stop for recovery.',
    )
    intent = dict(identity=identity, proof=state['proof'], frames=len(labels))
    owner.confirm('permanently unlink authenticated local archive frames', intent)
    record('disposal-started', intent)
    for label in sorted(labels):
        (directory / label).unlink()
    directory.rmdir()
    record('disposed', dict(intent=intent, completed_at=datetime.now(timezone.utc).isoformat()))


def opening_patch(candidate, inputs, origins):
    return dict(candidate=digest(candidate), inputs=digest(inputs), origins=digest(origins))


def opening_receipt(owner, candidate):
    require_cutover(owner, candidate, 'open')
    binding = binding_for(owner, candidate)
    identity = transfer_identity(owner, binding)
    state = Receipt(owner).read()
    complete(state, identity)
    evidence = local('qualification')
    target = evidence['target']
    require(
        local('reconciled')['proof'] == state['proof']
        and local('reconciled')['identity'] == identity
        and local('reconciled').get('bans_sha256') == digest(state.get('original_bans'))
        and digest(evidence) == owner.review['qualification_sha256']
        and target['qa_project'] == owner.policy['qa_project_ref']
        and target['signing_key_id'] == owner.journal['signing_key_id']
        and target['default_domain'] == owner.review['default_domain']
        and target['verification_id'] == owner.review['verification_id'],
        'Opening evidence belongs to a different transfer or target.',
    )
    require(
        all(target[k + '_digest'] == candidate[k + '_digest'] for k in KINDS),
        'Opening image digest mismatch.',
    )
    return evidence, binding, identity, state['proof']


def checked_opening(owner, candidate):
    evidence, binding, identity, _ = opening_receipt(owner, candidate)
    require_active_archive(binding)
    # Revalidate the original private proof before opening.
    # An operator's summary cannot substitute for a missing candidate receipt.
    db_gates(PRIVATE, owner, candidate)
    if 'first_copy' in binding:
        restricted_pair(owner, candidate)
        initial.check_open_evidence(owner, candidate, evidence, local('restricted-origins'))
        additions = None
    else:
        additions = qualification_proofs(owner, candidate, evidence)
    verify_auth(owner, evidence['origins'])
    # Re-read all rows and bytes against the original receipt.
    proof = restore(private_archive(binding), binding, identity['manifest'], production_db(owner),
                    Receipt(owner), verify_only=True, probe=additions)
    require(proof == local('reconciled'), 'Independent opening verification differs.')
    return evidence, binding


def qualification_proofs(owner, candidate, evidence):
    for gate in TRANSFER:
        artifact(PRIVATE, owner, candidate, gate)
    for gate, section in [
        ('dns_chain', 'dns'),
        ('alert_receipt', 'monitoring'),
        ('restore_drill', 'recovery'),
        ('mail_delivery', 'mail'),
        ('origin_checks', 'origins'),
        ('cleanup', 'probe'),
        ('no_demo_loaded', 'after_load'),
    ]:
        artifact(PRIVATE, owner, candidate, gate, evidence[section])
    verify_post_import(PRIVATE, owner, candidate, local('reconciled'))
    attest(PRIVATE, owner, candidate, 'qualification', evidence)
    additions = verify_probe(PRIVATE, owner, evidence, production_db(owner))
    return additions


def require_active_archive(binding):
    require(
        datetime.now(timezone.utc) < timestamp(binding['dispose_by'])
        and not any((PRIVATE / name).exists() for name in ('disposal-started.json', 'disposed.json')),
        'Archive expired or disposal started.',
    )


def require_stage(stage, candidate):
    receipt = local('applied-' + stage)
    require(
        receipt['candidate'] == digest(candidate) and receipt['stage'] == stage, 'Stage receipt mismatch.'
    )


def retry_readback(read, *args, **kwargs):
    for remaining in range(4, -1, -1):
        try:
            return read(*args, **kwargs)
        except (SafeFailure, TimeoutError, subprocess.TimeoutExpired) as error:
            if not remaining or str(error) == 'Operation not approved.':
                raise
            sleep(3)


def live_pair(owner, release, *, opened=False):
    retry_readback(_read_pair, owner, release, opened=opened)


def previous_pair(owner):
    prior = local('restricted-baseline')
    require(
        digest(prior) == owner.review['restricted_baseline_sha256']
        and prior['source_sha'] == initial.RESTRICTED_SHA and prior['supabase_project_ref'] == owner.ref
        and not (PRIVATE / 'production-release.json').exists()
        and not (PRIVATE / 'applied-open.json').exists()
        and Receipt(owner).read(missing=True) is None,
        'Unreviewed baseline or production already initialized.',
    )
    live_pair(owner, prior)
    return prior


def restricted_pair(owner, candidate, *, read=True):
    require_stage('tls', candidate)
    inputs = local('inputs-tls')
    release = inputs['release']
    require(
        local('applied-tls')['inputs'] == digest(inputs) == owner.review['tls_inputs_sha256']
        and release['supabase_project_ref'] == owner.ref
        and release['source_sha'] == candidate['source']['source_sha']
        and all(release[k + '_digest'] == candidate[k + '_digest'] for k in KINDS),
        'Restricted pair does not match the accepted candidate.',
    )
    if read:
        live_pair(owner, release)
    return inputs


def _read_pair(owner, release, *, opened=False):
    for kind in KINDS:
        resource = _resource_id(owner.policy, 'app', kind)
        owner.confirm('read production ' + kind + ' image and traffic', resource)
        row = azure('rest', '--method', 'get', '--subscription', owner.policy['subscription_id'],
                    '--url', 'https://management.azure.com' + resource + '?api-version=2025-01-01')
        props = row['properties']
        config = props['configuration']
        traffic = config['ingress']['traffic']
        revision = resource.split('/')[-1] + '--' + release['release_id']
        if 'first_copy' in owner.review:
            addresses = owner.review['restricted_ips']
            require(addresses, 'Missing restricted addresses.')
            if opened:
                addresses = []
            initial.check_pair(config['ingress'], kind, addresses)
            initial.check_environment(props['template'], kind, owner.ref,
                                      release['storage_cleanup_hold'] if opened else True)
        images = [c['image'] for c in props['template']['containers']]
        require(
            row['id'].lower() == resource.lower() and row['tags']['source'] == release['source_sha']
            and props['provisioningState'] == 'Succeeded'
            and 'latestReadyRevisionName' in props
            and props['latestRevisionName'] == props['latestReadyRevisionName'] == revision
            and config['activeRevisionsMode'] == 'Single'
            and len(traffic) == 1 and traffic[0]['weight'] == 100
            and (traffic[0].get('latestRevision') is True or traffic[0].get('revisionName') == revision)
            and traffic[0].get('revisionName', revision) in (None, revision)
            and images == [owner.policy['registry_name'] + '.azurecr.io/tonyai/' + kind + '@' + release[kind + '_digest']],
            'Live production pair differs from release record.',
        )


def released(owner, candidate, inputs, initialization, *, resume=False):
    data = dict(
        project_ref=owner.ref, candidate=digest(candidate), inputs=inputs,
        migrations=candidate['source']['migrations'], initialization=initialization,
    )
    if resume and (PRIVATE / 'production-release.json').exists():
        require(local('production-release') == data, 'Different production release already recorded.')
    else:
        record('production-release', data)


def promotion_baseline(owner, candidate, operation, *, before_migration=False):
    review = owner.review
    previous = local('previous-production')
    old = previous['inputs']['release']
    source = candidate['source']
    prior = previous['migrations']
    require(
        owner.verified and review.get('approved_operation') == operation
        and review.get('previous_production_sha256') == digest(previous)
        and previous['project_ref'] == candidate['project_ref'] == owner.ref == owner.journal['project_ref']
        and old['supabase_project_ref'] == owner.ref != owner.policy['qa_project_ref']
        and candidate['registry'] == owner.policy['registry_name'] + '.azurecr.io'
        and candidate['environment'] == 'production'
        and review.get('candidate_sha256') == digest(candidate)
        and review.get('migration_approved_sha') == source['source_sha'] != old['source_sha']
        and prior and source['migrations'][:len(prior)] == prior
        and review.get('migration_chain_sha256') == digest(source['migrations'])
        and 'activation_sha256' not in review,
        'Unapproved production promotion or migration chain.',
    )
    state = Receipt(owner).read()
    complete(state, previous['initialization']['identity'])
    require(previous['initialization']['proof'] == state['proof'], 'Different production initialization.')
    live_pair(owner, old)
    artifact(PRIVATE, owner, candidate, 'promotion_ready', previous)
    origins = local('promotion-origins')
    require(digest(origins) == review.get('promotion_origins_sha256')
            and origins['public']['external']['email'] is True
            and origins['managed']['external_email_enabled'] is True,
            'Unreviewed production Auth policy.')
    verify_auth(owner, origins, opened=True)
    ledger = production_db(owner).query("""SELECT jsonb_agg(jsonb_build_object(
        'name',migration_name,'sha256',checksum,'finished',finished_at IS NOT NULL) ORDER BY migration_name)
        FROM public._prisma_migrations WHERE rolled_back_at IS NULL;""")
    expected = prior if before_migration else source['migrations']
    require(ledger == [dict(m, finished=True) for m in expected], 'Production migration history differs.')
    return previous


def terraform(owner, candidate, stage, action, *, promotion=False):
    reduced = first_copy(owner.review, candidate['source']['source_sha'])
    if reduced:
        require(not promotion and stage in ('tls', 'open'), 'Only restricted rebind and first opening allowed.')
    if promotion:
        require(stage == 'open' and action in ('plan', 'apply'), 'Invalid promotion stage.')
        previous_release = promotion_baseline(owner, candidate, 'promote-' + action)
    elif stage == 'open':
        require(action in ('plan', 'apply'), 'Unsupported opening operation.')
        require_cutover(owner, candidate, 'open')
    review = owner.review
    inputs = local('inputs-' + stage)
    position = ORDER.index(stage)
    require(
        review['stage'] == stage
        and review['inputs_sha256'] == digest(inputs)
        and review['previous_stage_verified'] is True
        and (
            review.get('opening_verified') is True
            if stage == 'availability' or promotion
            else review['access_closed'] is True
        ),
        'Stage or evidence mismatch.',
    )
    db_gates(PRIVATE, owner, candidate)
    if stage == 'availability':
        prior = local('inputs-monitored')
        require(
            local('applied-monitored')['inputs'] == digest(prior)
            and inputs == {'config': dict(prior['config'], availability_tests=True)},
            'Unapproved post-open drift.',
        )
    if promotion:
        prior = previous_release['inputs']
        current = inputs['release']
        require(
            current['release_id'] != prior['release']['release_id']
            and inputs == dict(prior, release=dict(prior['release'],
                **{key: current[key] for key in ('release_id', 'source_sha', 'api_digest', 'web_digest')})),
            'Unexpected production configuration change.',
        )
    elif reduced:
        if stage == 'tls':
            require_cutover(owner, candidate, 'tls')
            previous = previous_pair(owner)
            require(previous['release_id'] != inputs['release']['release_id'], 'Reused revision suffix.')
        else:
            initial.check_open_inputs(restricted_pair(owner, candidate, read=False), inputs)
    elif stage in STAGES['application']:
        for previous in STAGES['application'][: STAGES['application'].index(stage)]:
            old = local('inputs-' + previous)
            require(
                local('applied-' + previous)['inputs'] == digest(old)
                and old['release']['release_id'] != inputs['release']['release_id'],
                'Reused or unverified revision suffix.',
            )
    if position and not promotion and not reduced:
        require_stage(ORDER[position - 1], candidate)
    require(not (PRIVATE / ('applied-' + stage + '.json')).exists(), 'Stage already recorded.')
    (lane,) = [k for k, v in STAGES.items() if stage in v]
    permit = dict(
        owner_object_id=owner.policy['owner_object_id'],
        project_ref=owner.ref,
        stage=stage,
        source_sha=candidate['source']['source_sha'],
        default_domain=review['default_domain'],
        web_digest=candidate['web_digest'],
        api_digest=candidate['api_digest'],
        backend_secret_version=owner.journal['versions']['backend_secret_version'],
        database_secret_version=review['database_secret_version'],
        inputs_sha256=digest(inputs),
        operator_cidr=review['operator_cidr'],
        monitor_cidrs=review.get('monitor_cidrs', []),
    )
    from production_terraform import validate

    validated = validate(lane, owner.backend, inputs, action, permit, owner)
    if reduced and stage == 'tls':
        require(validated['allowed_ips'] == review['restricted_ips'], 'Restricted addresses changed.')
    dns_stage = {'bind': 'ownership', 'certificates': 'disabled', 'tls': 'certificates', 'monitored': 'bound'}
    if stage in dns_stage:
        dns = local('dns-' + stage)
        require(review['dns_sha256'] == digest(dns), 'DNS evidence differs from review.')
        if not reduced:
            attest(PRIVATE, owner, candidate, 'dns-' + stage, dns)
        require_dns(
            'bound' if reduced else dns_stage[stage],
            dns,
            default_domain=review['default_domain'],
            verification_id=review['verification_id'],
        )
    if stage in ('certificates', 'tls', 'open'):
        smtp = local('smtp')
        require(digest(smtp) == review['smtp_sha256'], 'Mail evidence changed.')
        if not reduced:
            attest(PRIVATE, owner, candidate, 'smtp', smtp)
        require_smtp(smtp, vault_name=owner.policy['vault_name'])
        if stage != 'certificates':
            require(smtp['mail'] == inputs['release']['mail'], 'Unexpected sender or version.')
        else:
            require(smtp['domain'] == inputs['config']['email']['custom_domain'], 'Unexpected sender domain.')
    if stage == 'open' and not promotion:
        if action == 'apply':
            url = 'https://api.supabase.com/v1/projects/' + owner.ref + '/config/auth'
            token = getpass.getpass('Production management token: ')
            require(token, 'Missing management access.')
            owner.confirm('read production email login policy before opening', url)
            enabled = json_request(url, token=token)['external_email_enabled']
            if enabled is True:
                # An open provider alone does not prove this release sent the PATCH.
                require('api_recovery' not in review, 'API recovery cannot record an opening.')
                evidence, _, identity, proof = opening_receipt(owner, candidate)
                require(
                    (PRIVATE / 'opening-patch-sent.json').is_file()
                    and local('opening-patch-sent') == opening_patch(candidate, inputs, evidence['origins']),
                    'Missing or mismatched opening PATCH record.',
                )
                retry_readback(verify_auth, owner, evidence['origins'], opened=True, token=token)
                live_pair(owner, inputs['release'], opened=True)
                released(owner, candidate, inputs, dict(identity=identity, proof=proof), resume=True)
                return record('applied-open', dict(stage=stage, candidate=digest(candidate), inputs=digest(inputs)))
            require(enabled is False, 'Unknown production email login policy.')
        evidence, binding = checked_opening(owner, candidate)
        require(evidence['mail']['mail'] == inputs['release']['mail'], 'Mail drift before opening.')
        if not reduced:
            require_qualification(
                evidence,
                project_ref=owner.ref,
                source_sha=permit['source_sha'],
                manifest_sha256=review['manifest_sha256'],
                vault_name=owner.policy['vault_name'],
                registry_name=owner.policy['registry_name'],
                opening_approved=review.get('opening_reviewed') is True,
            )
        if action == 'apply':
            owner.confirm('authorize customer access after qualification', digest(evidence))
    verify_runtime(
        owner, smtp['mail']['password_secret_version'] if stage in ('certificates', 'tls', 'open') else None
    )
    if 'api_recovery' in review:
        invoke(lane, owner.backend, inputs, action, permit, owner=owner, recovery=candidate)
        return  # Recovery is not evidence of a successful restricted rollout.
    invoke(lane, owner.backend, inputs, action, permit, owner=owner)
    if action == 'apply':
        if reduced and stage == 'tls':
            live_pair(owner, inputs['release'])
        if stage == 'certificates':
            verify_certificates(owner)
        if stage == 'open':
            live_pair(owner, inputs['release'], opened=True)
            if promotion:
                initialization = previous_release['initialization']
            else:
                # No independently callable provider-opening command. Require the
                # qualified apply, successful pair readback and the same receipt.
                origins = evidence['origins']
                state = Receipt(owner).read()
                complete(state, local('reconciled')['identity'])
                require(state['proof'] == local('reconciled')['proof'], 'Changed initialization proof.')
                verify_auth(owner, origins, token=token)
                owner.confirm('apply approved production email login policy', [url, digest(candidate), digest(origins)])
                record('opening-patch-sent', opening_patch(candidate, inputs, origins))
                json_request(url, 'PATCH', token=token, body={'external_email_enabled': True})
                retry_readback(verify_auth, owner, origins, opened=True, token=token)
                initialization = {key: local('reconciled')[key] for key in ('identity', 'proof')}
            released(owner, candidate, inputs, initialization)
        record('applied-' + stage, dict(stage=stage, candidate=digest(candidate), inputs=digest(inputs)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=ACTIONS)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--engine', type=Path)
    parser.add_argument('--stage', choices=ORDER)
    args = parser.parse_args()
    op, source = args.operation, args.source.resolve()
    require(
        (op in ('plan', 'apply')) == bool(args.stage) and (op in (*DB_ACTIONS, 'promote-migrate')) == bool(args.engine),
        'Inconsistent operation inputs.',
    )
    owner = Owner.load()
    acceptance = local('acceptance')
    clean(ROOT, owner.review['helper_sha'])
    clean(source, acceptance['source_sha'])
    require(owner.review['acceptance_sha256'] == digest(acceptance), 'Acceptance changed.')
    reduced = first_copy(owner.review, acceptance['source_sha'])
    if op in RECOVERY_OPERATIONS or owner.review.get('approved_operation') in RECOVERY_OPERATIONS:
        check_storage_runner(owner, op, reduced)
    control_runner = 'control_seal_helper_sha' in owner.review
    if control_runner:
        check_control_runner(owner, op, reduced)
    if reduced:
        require(op in ('seal', 'build-api', 'build-web', 'bind-images', 'plan', 'apply', 'release-lease',
                       'dispose', 'verify-disposal', *DB_ACTIONS, *TRANSFER_OPERATIONS),
                'Unsupported first-copy operation.')
    if 'monitoring_repair_sha256' in owner.review:
        check_monitoring_runner(owner, op, args.stage)
        owner.verify()
        candidate = original_runtime_candidate(owner, source, acceptance)
        return terraform(owner, candidate, args.stage, op)
    if 'bind_recovery_sha256' in owner.review:
        check_bind_runner(owner, op, args.stage)
        owner.verify()
        candidate = original_runtime_candidate(owner, source, acceptance)
        return terraform(owner, candidate, args.stage, op)
    if op.startswith('recover-') or any(
        key in owner.review for key in ('api_recovery', 'previous_operator_cidr', 'additional_operator_cidr',
                                        'absent_api_sha256', 'recovered_pair_sha256')
    ):
        check_recovery_runner(owner, op)
        owner.verify()
        candidate = original_runtime_candidate(owner, source, acceptance)
        return terraform(owner, candidate, 'restricted', op.rsplit('-', 1)[1])
    if 'runtime_seal_helper_sha' in owner.review:
        check_runtime_runner(owner, op, args.stage)
        owner.verify()
        candidate = original_runtime_candidate(owner, source, acceptance)
        return terraform(owner, candidate, args.stage, op)
    if reduced:
        owner.verify(first_copy_source=acceptance['source_sha'])
    elif op != 'rehearse':
        owner.verify()

    def live():
        return check_release(owner, source, acceptance)

    if op == 'seal':
        seal = live()
        owner.confirm('seal accepted source', seal)
        return record('seal', seal)
    # After capture, later QA work must not alter this sealed release.
    seal = accepted(owner, source, acceptance, (acceptance['ci'], acceptance['apps']))
    if op in RECOVERY_OPERATIONS:
        seal = dict(seal, helper_sha=STORAGE_BASE)
    if control_runner:
        # accepted() checked the current runner and runtime tree. Compare every
        # other field to the original seal before checking both build receipts.
        seal = dict(seal, helper_sha=CONTROL_BASE)
    require(canonical(local('seal')) == canonical(seal), 'Source seal mismatch.')
    if op.startswith('build-'):
        return record(op, build(owner, seal, source, op.split('-')[1]))
    if op == 'bind-images':
        require(live() == seal, 'QA moved before final binding.')
        return record('candidate', bind_images(seal, {kind: local('build-' + kind) for kind in KINDS}))
    candidate = candidate_for(owner, seal)
    if op == 'rehearse':
        return rehearse(PRIVATE, owner, candidate, source)
    if op in ('promote-plan', 'promote-apply'):
        return terraform(owner, candidate, 'open', op.removeprefix('promote-'), promotion=True)
    if op == 'promote-migrate':
        promotion_baseline(owner, candidate, op, before_migration=True)
        require(not (PRIVATE / 'db-migrate.json').exists(), 'Existing migration receipt.')
        probe = local('db-probe')
        require(probe == db_receipt(owner, candidate, 'probe', probe['result'])
                and probe['result']['status'] == 'READ_ONLY_QUERY_SUCCEEDED', 'Missing production probe.')
        result = migrate(owner, candidate, source, args.engine, 'migrate')
        return record('db-migrate', db_receipt(owner, candidate, 'migrate', result))
    if op == 'release-lease':
        identity = transfer_identity(owner, binding_for(owner, candidate))
        require(not (PRIVATE / 'applied-open.json').exists(), 'Transfer window closed.')
        receipt = Receipt(owner)
        lease = receipt.recorded(identity, owner.review.get('lease_record_sha256'))
        artifact(PRIVATE, owner, candidate, 'no_active_writer', lease)
        destination_writers_stopped(production_db(owner))
        return receipt.release_recorded(identity, lease)
    if op in ('dispose', 'verify-disposal'):
        return disposal(owner, candidate, verify=op == 'verify-disposal')
    if op in DB_ACTIONS:
        if op == 'migrate':
            db_gates(PRIVATE, owner, candidate, before_migration=True)
            require(
                owner.review['access_closed'] is True
                and owner.review['migration_approved_sha'] == candidate['source']['source_sha'],
                'Migration not authorized for this empty target.',
            )
        require(
            not (PRIVATE / ('db-' + op + '.json')).exists(),
            'Existing database receipt. Review outcome first.',
        )
        if op == 'post-import-owner-check':
            reconciled = local('reconciled')
            identity = transfer_identity(owner, binding_for(owner, candidate))
            state = Receipt(owner).read()
            complete(state, identity)
            require(
                reconciled['identity'] == identity
                and reconciled['proof'] == state['proof']
                and reconciled['bans_sha256'] == digest(state['original_bans']),
                'Reconciliation mismatch.',
            )
            destination_writers_stopped(production_db(owner))
            result = migrate(owner, candidate, source, args.engine, 'owner-check')
            record('db-' + op, post_import_receipt(owner, candidate, reconciled, result))
        else:
            if reduced and op == 'migrate':
                require_cutover(owner, candidate, op)
                previous_pair(owner)
                origins = local('restricted-origins')
                require(digest(origins) == owner.review['restricted_origins_sha256'], 'Unreviewed restricted origins.')
                verify_auth(owner, origins)
                db = production_db(owner)
                initial.check_empty(db, candidate['source'], migrated=False)
            result = migrate(owner, candidate, source, args.engine, op)
            if reduced and op == 'migrate':
                require(result == dict(status='MIGRATIONS_CURRENT', applied_count=1), 'Expected one migration.')
                initial.check_empty(db, candidate['source'], migrated=True)
            record('db-' + op, db_receipt(owner, candidate, op, result))
        print(json.dumps(result))
    elif op in ('store-runtime', 'store-smtp'):
        name = 'database-url' if op == 'store-runtime' else 'smtp-password'
        record(name + '-version', dict(version=store_secret(owner, name)))
    elif op == 'verify-runtime':
        verify_runtime(owner)
    elif op in ('plan', 'apply'):
        terraform(owner, candidate, args.stage, op)
    else:
        transfer(owner, candidate, op, live)


if __name__ == '__main__':
    warnings.simplefilter('error', getpass.GetPassWarning)
    try:
        main()
        print('PASS: requested step completed. No further operation authorized.')
    except SafeFailure as error:
        if str(error) == 'PIM eligibility unavailable or not licensed. Stop for access review.':
            sys.exit('STOP: ' + str(error))
        sys.exit('STOP: production step refused. Review protected evidence.')
    except (Exception, KeyboardInterrupt):
        sys.exit('STOP: production step not confirmed. Inspect private evidence before any retry.')
