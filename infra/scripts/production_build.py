"""Production-only builds and schema-engine runner. No QA command switches."""

import getpass
import json
import re
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse
from uuid import uuid4

from auth_settings import validate_auth_settings
from check_browser_key import validate
from cloud_ops import request, require_success, secret
from mail_settings import validate_smtp_password
from migration_binding import copy_engine, migration_sources, write_bundle
from migration_runner import docker_environment, inspect_image, run
from pooler import validate_pooler
from production_authority import DIGEST, PRIVATE, VERSION, azure, digest, first_copy, require
from production_candidate import API, KINDS, QA_REGISTRY, source_manifest
from scan_browser_assets import scan
from secure_transport import Vault
from supabase_keys import validate_backend


def browser(owner, *, email_enabled=True):
    ref = owner.ref
    key = getpass.getpass('Production browser key: ')
    require(validate(key, ref), 'Wrong browser key type or project.')
    url = 'https://' + ref + '.supabase.co'
    endpoint = url + '/auth/v1/settings'
    owner.confirm('read production Auth with negative control')
    require(
        request(endpoint, key='sb_publishable_invalid_' + uuid4().hex)[0] == 401,
        'Auth accepted invalid control.',
    )
    owner.confirm('read production Auth with browser key')
    validate_auth_settings(json.loads(require_success(request(endpoint, key=key))), email_enabled=email_enabled)
    return dict(NEXT_PUBLIC_SUPABASE_URL=url, NEXT_PUBLIC_SUPABASE_ANON_KEY=key, NEXT_PUBLIC_API_BASE_URL=API)


def verify_assets(path, public, qa_project):
    scan(path)
    expected = {v.encode() for v in public.values()}
    forbidden = [qa_project.encode(), b'api.qa.tonyai.io', b'qa.tonyai.io']
    for item in path.rglob('*'):
        require(not item.is_symlink(), 'Unexpected symlink in browser assets.')
        if item.is_file():
            data = item.read_bytes()
            require(not any(value in data for value in forbidden), 'QA settings in production assets.')
            expected = {v for v in expected if v not in data}
    require(not expected, 'Missing production browser settings.')


def promote_api(owner, seal):
    from hosted_target import hosted_exception

    origin = seal['qa_registry']
    image = seal['qa']['api']['digest']
    require(
        origin == QA_REGISTRY and re.fullmatch(DIGEST, image),
        'Expected reviewed QA API digest.',
    )
    source_id = (
        '/subscriptions/'
        + hosted_exception()['subscription']
        + '/resourceGroups/tonyai-qatmp-apps'
        + '/providers/Microsoft.ContainerRegistry/registries/'
        + origin.split('.')[0]
    )
    sha = seal['source']['source_sha']
    tag = 'tonyai/api:' + sha
    target = ['--name', owner.policy['registry_name'], '--subscription', owner.policy['subscription_id']]
    # A failed lookup is never proof of absence. Use successful enumerations,
    # including the empty registry on the first release, before any import.
    owner.confirm('list destination repositories before API promotion', [seal['registry'], tag], paid=True)
    repos = azure('acr', 'repository', 'list', *target)
    require(isinstance(repos, list) and all(isinstance(r, str) for r in repos), 'Invalid ACR inventory.')
    tags = []
    if 'tonyai/api' in repos:
        owner.confirm('list destination API tags before promotion', [seal['registry'], tag], paid=True)
        tags = azure('acr', 'repository', 'show-tags', *target, '--repository', 'tonyai/api')
        require(
            isinstance(tags, list) and all(isinstance(t, str) for t in tags), 'Invalid ACR tag inventory.'
        )
    if sha not in tags:
        owner.confirm('import accepted QA API by digest without overwriting', seal, paid=True)
        subprocess.run(
            [
                'az',
                'acr',
                'import',
                *target,
                '--registry',
                source_id,
                '--source',
                'tonyai/api@' + image,
                '--image',
                tag,
                '--only-show-errors',
            ],
            capture_output=True,
            check=True,
            timeout=1800,
        )
    owner.confirm('verify destination API digest', [seal['registry'], tag, image], paid=True)
    actual = azure('acr', 'repository', 'show', *target, '--image', tag, '--query', 'digest')
    require(actual == image, 'Promoted API digest mismatch.')
    return dict(kind='api', digest=image, seal=digest(seal), browser_scan=False)


def build(owner, seal, source, kind):
    sha = seal['source']['source_sha']
    require(
        kind in KINDS
        and seal['source'] == source_manifest(source, sha)
        and seal['registry'] == owner.policy['registry_name'] + '.azurecr.io'
        and seal['project_ref'] == owner.ref,
        'Build input mismatch.',
    )
    if kind == 'api':
        return promote_api(owner, seal)
    env = docker_environment()
    public = browser(owner, email_enabled=not first_copy(owner.review, sha))
    repo = seal['registry'] + '/tonyai/' + kind
    owner.confirm('authenticate Docker to production ACR and log out on exit', seal['registry'])
    subprocess.run(
        [
            'az',
            'acr',
            'login',
            '--subscription',
            owner.policy['subscription_id'],
            '--name',
            owner.policy['registry_name'],
        ],
        env=env,
        capture_output=True,
        check=True,
        timeout=120,
    )
    try:
        with tempfile.TemporaryDirectory() as work:
            meta = Path(work) / 'image.json'
            args = [
                'docker',
                'buildx',
                'build',
                '--progress=plain',
                '--platform',
                'linux/amd64',
                '--file',
                'apps/' + kind + '/Dockerfile',
                '--label',
                'org.opencontainers.image.revision=' + sha,
                '--label',
                'io.tonyai.release=' + digest(seal),
                '--tag',
                repo + ':' + sha,
                '--metadata-file',
                str(meta),
                '--push',
            ]
            for key in public:
                args.extend(['--build-arg', key])
            # A tracked archive excludes ignored local files and secrets from the build context.
            with tempfile.TemporaryFile() as archive:
                subprocess.run(
                    ['git', 'archive', '--format=tar', sha],
                    cwd=source,
                    stdout=archive,
                    stderr=subprocess.PIPE,
                    check=True,
                )
                archive.seek(0)
                owner.confirm('build and push production ' + kind, seal, paid=True)
                with tempfile.NamedTemporaryFile(
                    dir=PRIVATE, prefix='web-build-', suffix='.log', delete=False
                ) as log:
                    subprocess.run(
                        args + ['-'],
                        stdin=archive,
                        env={**env, **public},
                        check=True,
                        stdout=log,
                        stderr=subprocess.STDOUT,
                        timeout=3600,
                    )
            image = json.loads(meta.read_text())['containerimage.digest']
            require(re.fullmatch(DIGEST, image), 'Expected immutable build result.')
            pinned = repo + '@' + image
            owner.confirm('pull exact production ' + kind + ' image', pinned, paid=True)

            def docker(*args):
                return subprocess.run(
                    ['docker', *args], env=env, capture_output=True, text=True, check=True, timeout=600
                ).stdout.strip()

            docker('pull', '--platform', 'linux/amd64', pinned)
            labels = json.loads(docker('image', 'inspect', '--format', '{{json .Config.Labels}}', pinned))
            require(
                labels.get('org.opencontainers.image.revision') == sha
                and labels.get('io.tonyai.release') == digest(seal),
                'Image provenance mismatch.',
            )
            if public:
                container = docker('create', '--platform', 'linux/amd64', '--pull=never', pinned)
                require(re.fullmatch('[a-f0-9]{64}', container), 'Unknown inspection container.')
                try:
                    assets = Path(work) / 'assets'
                    docker('cp', container + ':/app/apps/web/.next/static', str(assets))
                    verify_assets(assets, public, owner.policy['qa_project_ref'])
                finally:
                    docker('rm', container)
        return dict(kind=kind, digest=image, seal=digest(seal), browser_scan=bool(public))
    finally:
        subprocess.run(
            ['docker', 'logout', seal['registry']], env=env, capture_output=True, check=True, timeout=60
        )


def read_vault(owner, name, version):
    require(
        name in ('database-url', 'direct-url', 'supabase-service-role-key', 'smtp-password')
        and re.fullmatch(VERSION, version),
        'Invalid production secret or version.',
    )
    owner.confirm('read exact production vault version for ' + name, version)
    return secret(owner.policy['vault_name'], name, version, owner.ref)


def verify_runtime(owner, smtp=None):
    runtime = owner.review['database_secret_version']
    require(
        runtime != owner.journal['versions']['direct_url_version'], 'Owner URL cannot be used at runtime.'
    )
    validate_pooler(read_vault(owner, 'database-url', runtime), owner.ref, 6543)
    key = read_vault(owner, 'supabase-service-role-key', owner.journal['versions']['backend_secret_version'])
    owner.confirm('check production backend key against Storage')
    validate_backend(key, owner.ref)
    if smtp is not None:
        validate_smtp_password(read_vault(owner, 'smtp-password', smtp))


def store_secret(owner, name):
    require(name in ('database-url', 'smtp-password'), 'Not a runtime secret.')
    value = getpass.getpass('New production ' + name + ': ')
    if name == 'database-url':
        validate_pooler(value, owner.ref, 6543)
    else:
        validate_smtp_password(value)
    owner.confirm('inspect production vault for ' + name)
    client = Vault(owner.policy['vault_name'])
    require(client.get(name) is None, 'Existing version requires a separate rotation review.')
    owner.confirm('store initial production ' + name, paid=True)
    # Use a single PUT after the separately authorized existence check.
    from secure_transport import json_request

    record = json_request(
        client.origin + '/secrets/' + name + '?api-version=7.4',
        'PUT',
        client.token,
        {'value': value, 'attributes': {'enabled': True}, 'tags': {'project': owner.ref}},
    )
    return client.identifier(record, name).rsplit('/', 1)[1]


def migrate(owner, candidate, source, engine_path, operation):
    require(
        operation in ('migrate', 'probe', 'owner-check', 'runtime-check', 'bucket-preflight'),
        'Unsupported database operation.',
    )
    sha = candidate['source']['source_sha']
    require(
        candidate['source'] == source_manifest(source, sha)
        and candidate['project_ref'] == owner.ref
        and candidate['registry'] == owner.policy['registry_name'] + '.azurecr.io'
        and re.fullmatch(DIGEST, candidate['api_digest']),
        'Migration binding mismatch.',
    )
    image = candidate['registry'] + '/tonyai/api@' + candidate['api_digest']
    env = inspect_image(image)
    migrations, lock = migration_sources(source, sha)
    with tempfile.TemporaryDirectory() as work:
        bundle, engine = Path(work) / 'bundle', Path(work) / 'engine'
        bundle.mkdir()
        engine.mkdir()
        write_bundle(source, sha, bundle, migrations, lock)
        copy_engine(engine_path, engine)
        for path in bundle.rglob('*'):
            path.chmod(0o755 if path.is_dir() else 0o444)
        runtime = operation == 'runtime-check'
        version = (
            owner.review['database_secret_version']
            if runtime
            else owner.journal['versions']['direct_url_version']
        )
        value = read_vault(owner, 'database-url' if runtime else 'direct-url', version)
        validate_pooler(value, owner.ref, 6543 if runtime else 5432)
        parsed = urlparse(value)
        query = parse_qs(parsed.query, keep_blank_values=True)
        query['sslcert'] = ['/migration/ca.crt']
        url = parsed._replace(query=urlencode(query, doseq=True)).geturl()
        owner.confirm('production schema engine ' + operation, candidate, paid=operation == 'migrate')
        return run(image, bundle, engine, url, operation, env=env)
