"""Seal an owner-accepted QA observation against committed source, not a moving branch."""

import hashlib
import json
import re
import subprocess
from datetime import datetime, timezone

from hosted_target import hosted_exception
from migration_binding import CA_PATH, MIGRATIONS, SCHEMA_PATH, clean, committed, git
from pooler import ROOT
from production_authority import DIGEST, SHA, azure, digest, require, timestamp

REPO = 'tonyaiukco/TonyAI-mono-repo'
KINDS = ('api', 'web')
QA_REGISTRY = 'tonyaiacr.azurecr.io'
API = 'https://api.tonyai.io/api/v1'
WEB = 'https://app.tonyai.io'


def source_manifest(source, sha):
    clean(source, sha)
    paths = git(source, 'ls-tree', '-r', '--name-only', sha, '--', MIGRATIONS).decode().splitlines()
    sql = sorted(p for p in paths if re.fullmatch(MIGRATIONS + r'/[a-z0-9_]+/migration\.sql', p))
    lock = MIGRATIONS + '/migration_lock.toml'
    require(sql and set(paths) == set(sql) | {lock}, 'Unknown migration input.')

    def checksum(path):
        return hashlib.sha256(committed(source, sha, path)).hexdigest()

    return dict(
        source_sha=sha,
        lockfile_sha256=checksum('pnpm-lock.yaml'),
        schema_sha256=checksum(SCHEMA_PATH),
        ca_sha256=checksum(CA_PATH),
        migration_lock_sha256=checksum(lock),
        migrations=[dict(name=p.split('/')[-2], sha256=checksum(p)) for p in sql],
    )


def qa_identity(apps, sub, registry, sha):
    require(registry == QA_REGISTRY, 'Expected QA registry.')
    base = (
        '/subscriptions/' + sub + '/resourceGroups/tonyai-qatmp-apps/providers/Microsoft.App/containerApps/'
    )
    result = {}
    for kind in KINDS:
        app = apps[kind]
        name = 'tonyaiqt-staging-' + kind
        props = app['properties']
        rev = props['latestReadyRevisionName']
        template = props['template']
        config = props['configuration']
        traffic = config['ingress']['traffic']
        require(
            app['id'].lower() == (base + name).lower()
            and app['name'] == name
            and app['tags']['source'] == sha
            and props['provisioningState'] == 'Succeeded'
            and props['latestRevisionName'] == rev == name + '--' + template['revisionSuffix']
            and config['activeRevisionsMode'] == 'Single'
            and len(traffic) == 1
            and traffic[0]['weight'] == 100
            and (traffic[0].get('latestRevision') is True or traffic[0].get('revisionName') == rev)
            and traffic[0].get('revisionName', rev) in (None, rev)
            and re.fullmatch('[a-z][a-z0-9-]{0,29}', template['revisionSuffix'])
            and len(template['containers']) == 1,
            'QA is changing or not serving the accepted revision.',
        )
        image = template['containers'][0]['image']
        prefix = registry + '/tonyai/' + kind + '@'
        require(image.startswith(prefix) and re.fullmatch(DIGEST, image[len(prefix) :]), 'Unpinned QA image.')
        result[kind] = dict(revision=rev, digest=image[len(prefix) :], traffic=100)
    return result


def ci_identity(run, sha, run_id):
    require(
        run['id'] == run_id
        and run['head_sha'] == sha
        and run['head_branch'] == 'main'
        and run['event'] == 'push'
        and run['path'] == '.github/workflows/ci.yml'
        and run['repository']['full_name'] == REPO
        and run['status'] == 'completed'
        and run['conclusion'] == 'success',
        'CI is not green on the accepted revision.',
    )
    return dict(id=run_id, attempt=run['run_attempt'], completed=run['updated_at'])


def observe(owner, acceptance):
    sha = acceptance['source_sha']
    run_id = acceptance['ci']['id']
    require(type(run_id) is int and run_id > 0 and re.fullmatch(SHA, sha), 'Invalid CI binding.')
    owner.confirm('read approved GitHub CI run', run_id)
    response = subprocess.run(
        ['gh', 'api', '--hostname', 'github.com', f'repos/{REPO}/actions/runs/{run_id}'],
        capture_output=True,
        timeout=60,
    )
    require(response.returncode == 0, 'CI read failed.')
    ci = ci_identity(json.loads(response.stdout), sha, run_id)
    sub = hosted_exception()['subscription']
    apps = {}
    for kind in KINDS:
        owner.confirm('read QA ' + kind + ' revision and traffic', sha)
        url = (
            'https://management.azure.com/subscriptions/'
            + sub
            + '/resourceGroups/tonyai-qatmp-apps/providers/Microsoft.App/containerApps/'
            + 'tonyaiqt-staging-'
            + kind
            + '?api-version=2025-01-01'
        )
        apps[kind] = azure('rest', '--method', 'get', '--url', url, '--subscription', sub)
    return ci, qa_identity(apps, sub, owner.review['qa_registry'], sha)


def runtime_tree(root, revision):
    # Compare tracked tree entries (mode, blob and path), including additions and removals.
    from production_terraform import CONFIG_FILES

    files = ['infra/config/' + name for name in CONFIG_FILES]
    files += ['infra/terraform/' + lane for lane in ('application', 'foundation')]
    rows = git(root, 'ls-tree', '-r', revision, '--', *files).decode().splitlines()
    return sorted(row for row in rows if row.endswith(('.tf', '.terraform.lock.hcl', '.json')))


def accepted(owner, source, acceptance, observed):
    # Reconstructed seals also pass here without a live QA observation.
    require(owner.review.get('qa_registry') == QA_REGISTRY, 'Expected QA registry.')
    sha = acceptance['source_sha']
    helper = owner.review['helper_sha']
    clean(ROOT, helper)
    pinned = runtime_tree(ROOT, helper)
    require(
        pinned and pinned == runtime_tree(source, sha), 'Runtime infrastructure differs from accepted source.'
    )
    ci, apps = observed
    require(
        owner.review['acceptance_sha256'] == digest(acceptance)
        and acceptance['accepted_by'] == owner.policy['owner_object_id']
        and acceptance['qa_project_ref'] == owner.policy['qa_project_ref']
        and acceptance['ci'] == ci
        and acceptance['apps'] == apps
        and timestamp(ci['completed']) <= timestamp(acceptance['accepted_at']) <= datetime.now(timezone.utc),
        'Written acceptance differs from live QA or CI.',
    )
    manifest = source_manifest(source, sha)
    require(
        acceptance['source_manifest_sha256'] == digest(manifest),
        'Accepted source, lockfile or migration chain changed.',
    )
    return dict(
        schema=1,
        environment='production',
        helper_sha=helper,
        source=manifest,
        acceptance_sha256=digest(acceptance),
        qa=apps,
        qa_registry=owner.review['qa_registry'],
        project_ref=owner.ref,
        registry=owner.policy['registry_name'] + '.azurecr.io',
        web_origin=WEB,
        api_base=API,
    )


def bind_images(seal, builds):
    result = {}
    for kind in KINDS:
        receipt = builds[kind]
        image = receipt['digest']
        require(
            receipt['seal'] == digest(seal)
            and receipt['kind'] == kind
            and re.fullmatch(DIGEST, image)
            and (image == seal['qa'][kind]['digest']) == (kind == 'api')
            and (kind != 'web' or receipt['browser_scan'] is True),
            'Expected promoted QA API and rebuilt production web image.',
        )
        result[kind + '_digest'] = image
    require(result['web_digest'] != result['api_digest'], 'Mixed image identities.')
    return dict(**seal, **result)
