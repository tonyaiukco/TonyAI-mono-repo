#!/usr/bin/env python3
"""Deploy Production: one release the owner tested on QA -> production, from GitHub Actions.

Runs only from .github/workflows/deploy-production.yml, started by hand. The first job shows
what would change; the second waits for an approval on the GitHub environment
`production`, then signs in to Azure with that environment's own identity (OIDC, no stored
password). It serves the exact API image QA served, rebuilds the web image from the same
commit with production's public settings, applies pending migrations and moves both apps with
the QA deploy's rollout (qa_autodeploy.py): images and settings, verified, restored on a failure.

The apps' settings come from infra/config/production-settings.json on main, the commit this run
itself uses (production_settings.py), never from the release. It never copies QA data, seeds, or
changes Auth, DNS, secret values, app size, hosts or the foundation. Run logs are public: only
public identifiers, digests and reviewed settings are printed.

Subcommands, in workflow order:
  prepare       before approval, without any cloud access: find and check the QA release, and
                describe the change against the last production release
  auth-policy   the hosted Auth policy the owner recorded for production is this release's
  check         read-only: production runs an earlier (or the same) release, on its own project,
                and its live settings are the ones the approval started from
  images        import the QA API image by digest; build, push and scan the web image
  migrate       apply pending Prisma migrations, then the read-only owner privilege check
  rollout       API then web, verify, smoke; restore the previous images and settings on a failure
  check-github  owner preflight: main's ruleset, and `production` admits main with a reviewer
  settings      owner, read-only: production's live settings equal this checkout's record
"""
import argparse
import io
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tarfile
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import production_settings as settings  # noqa: E402
import qa_autodeploy as qa  # noqa: E402
from check_browser_key import check_inputs  # noqa: E402
from hosted_target import PRODUCTION_FIXED, hosted_exception  # noqa: E402
from migration_binding import migration_sources, write_bundle  # noqa: E402
from pooler import SafeFailure  # noqa: E402
from production_build import verify_assets  # noqa: E402
from production_candidate import QA_REGISTRY  # noqa: E402
from production_terraform import HOSTS  # noqa: E402
from public_hosts import public_origins  # noqa: E402
from release_capabilities import ENABLED_CAPABILITIES_ENV, live_capabilities, refuse_unreadable  # noqa: E402
from terraform_run import _validate_application  # noqa: E402

DIGEST = r'sha256:[a-f0-9]{64}'
WORKFLOWS = 'repos/' + qa.REPOSITORY + '/actions/workflows/'
# The release the owner opened by hand (revision r006, PR #483), read from Azure on
# 2026-12-25. It describes production only until this workflow has succeeded once.
FIRST_RELEASE = 'c7a2eac00a70a217018c9cf189e547bcb6e8bbc3'
# The accounts the owner lets approve a production deploy; either one is enough (D-20261225-02).
APPROVERS = ('tonyaiukco', 'dnzbekts')
# This workflow never applies a change here, so the summary names it for the owner...
CONFIGURATION = ('infra/terraform/', 'infra/config/')
# ...except these: the settings record and its defaults, which the summary lists setting by setting.
RECORD = 'infra/config/production-settings.json'
RECORDED = (RECORD, 'infra/config/runtime-limits.json')
# What the last production deploy's settings are when its record is not available.
UNKNOWN = 'unknown'
# Code an approved run executes from main itself, which may be newer than the release.
TOOLING = ('.github', 'infra/scripts', 'infra/config')


def foundation_from_env(env=os.environ):
    """Production only: fixed group, prefix and hosts; names only production may use."""
    foundation = {'subscription_id': env.get('AZURE_SUBSCRIPTION_ID', ''),
                  'tenant_id': env.get('AZURE_TENANT_ID', ''), 'environment': 'production',
                  'resource_group': PRODUCTION_FIXED['resource_group'], 'prefix': PRODUCTION_FIXED['prefix'],
                  'registry_name': env.get('ACR_NAME', ''), 'vault_name': env.get('VAULT_NAME', ''),
                  'default_domain': env.get('ACA_DEFAULT_DOMAIN', ''), 'public_hosts': {**HOSTS, 'bound': True}}
    if (foundation['subscription_id'] != hosted_exception()['subscription']
            or any(not re.fullmatch(r'tonyaiprod[a-z0-9]{4,14}', foundation[k]) for k in ('registry_name', 'vault_name'))):
        raise SafeFailure('The production environment variables do not name the production target.')
    return foundation


def release_id(env=os.environ):
    return 'p' + qa.release_id(env)[len('ci'):]


# ---------------------------------------------------------------- which release

def runs_of(workflow, read, events=('workflow_dispatch',)):
    """This repository's own runs from main, last started first. GitHub's `branch` filter compares only
    the head branch's name, so it also returns a fork's pull request from the fork's `main`."""
    found = []
    for event in events:
        page = read(WORKFLOWS + workflow + '/runs?branch=main&event=' + event + '&per_page=50')
        rows = page.get('workflow_runs') if isinstance(page, dict) else None
        if not isinstance(rows, list):
            raise SafeFailure('Cannot read the ' + workflow + ' runs.')
        found += [run for run in rows if run.get('event') == event and run.get('head_branch') == 'main'
                  and (run.get('head_repository') or {}).get('full_name') == qa.REPOSITORY
                  and str(run.get('path', '')).split('@')[0] == '.github/workflows/' + workflow]
    # By the start of the latest attempt: a re-run keeps its old number but acts last.
    return sorted(found, key=lambda run: (run['run_started_at'], run['run_number']), reverse=True)


def latest_qa_run(read=qa.gh_api):
    """The run whose release QA serves now, or a refusal when the history leaves any doubt."""
    ask = ' Start again with the run ID of the QA deploy you tested.'
    rollbacks = runs_of('rollback-qa.yml', read)
    for run in runs_of('deploy-qa.yml', read, ('push', 'workflow_dispatch')):
        if run.get('status') != 'completed' or run.get('conclusion') != 'success':
            raise SafeFailure('The last QA deploy (#' + str(run['run_number']) + ') is running or did not succeed.' + ask)
        prefix = 'qa-candidate-' + str(run['run_number']) + '-'
        page = read('repos/' + qa.REPOSITORY + '/actions/runs/' + str(run['id']) + '/artifacts?per_page=100')
        published = [row['name'] for row in page.get('artifacts') or [] if row['name'].startswith(prefix) and row.get('expired') is False]
        # A run that deployed nothing published nothing: QA still serves the one before it.
        if published:
            # A repeated run keeps the release of its earlier attempt but no longer vouches for it.
            if prefix + str(run['run_attempt']) not in published:
                raise SafeFailure('QA deploy #' + str(run['run_number']) + ' was repeated without deploying, so the release '
                                  'QA serves is not certain. Start QA deploy by hand, test it, then start again.')
            if any(row.get('conclusion') != 'skipped' and row['run_started_at'] > run['run_started_at'] for row in rollbacks):
                raise SafeFailure('QA was rolled back after its last deploy.' + ask)
            return str(run['id'])
    raise SafeFailure('No recent QA deploy published a release.' + ask)


def last_production_source(read=qa.gh_api, download=qa.download_artifact, run_git=qa.git):
    """(commit, exact, settings): the last successful production deploy, from its record, and the
    commit of main whose settings it applied, which GitHub keeps longer than the record. When either
    is gone or not main's own, the first release or UNKNOWN: the summary then lists too much, never
    too little. `check` proves against production itself that nothing was left out."""
    runs = [run for run in runs_of('deploy-production.yml', read) if run.get('status') == 'completed']
    done = [run for run in runs if run.get('conclusion') == 'success']
    if not done:
        return FIRST_RELEASE, not runs, UNKNOWN if runs else FIRST_RELEASE
    run = done[0]

    def mine(commit):
        # The run's own commit too: a tag named `main` can run a workflow that never reached main.
        return (isinstance(commit, str) and re.fullmatch(r'[a-f0-9]{40}', commit)
                and run_git('merge-base', '--is-ancestor', commit, 'HEAD')[0] == 0)
    if not mine(run.get('head_sha')):
        return FIRST_RELEASE, False, UNKNOWN
    with tempfile.TemporaryDirectory() as work:
        try:
            download(str(run['id']), 'production-release-' + str(run['run_number']) + '-' + str(run['run_attempt']), work)
            sha = json.loads((Path(work) / 'production.json').read_text())['source_sha']
        except (SafeFailure, OSError, ValueError, KeyError, TypeError):
            sha = None
    return (sha, True, run['head_sha']) if mine(sha) else (FIRST_RELEASE, False, run['head_sha'])


def unfinished_production_sources(read=qa.gh_api, run_git=qa.git):
    """Main's commits whose production deploy came after the last successful one and did not succeed,
    newest first. Any of them may have left its settings behind. A tag's run never got that far."""
    found = []
    for run in runs_of('deploy-production.yml', read):
        if run.get('status') != 'completed':
            continue
        if run.get('conclusion') == 'success':
            break
        sha = str(run.get('head_sha'))
        if sha not in found and re.fullmatch(r'[a-f0-9]{40}', sha) and run_git('merge-base', '--is-ancestor', sha, 'HEAD')[0] == 0:
            found.append(sha)
    return found


def check_candidate(candidate, run_git=qa.git, read_git=qa.git_bytes):
    """The QA release as its deploy published it, recomputed from its commit on main."""
    sha = candidate.get('source_sha') if isinstance(candidate, dict) else None
    if not isinstance(sha, str) or not re.fullmatch(r'[a-f0-9]{40}', sha):
        raise SafeFailure('The QA release names no commit.')
    if run_git('merge-base', '--is-ancestor', sha, 'HEAD')[0] != 0:
        raise SafeFailure('The QA release is not on main.')
    if (candidate.get('environment') != 'staging' or candidate.get('registry') != QA_REGISTRY
            or not re.fullmatch(DIGEST, str(candidate.get('api_digest')))
            or not re.fullmatch(r'[a-z]{20}', str(candidate.get('supabase_project_ref')))
            or any(candidate.get(key) != value for key, value in qa.fingerprint_at(sha, read_git).items())):
        raise SafeFailure('The QA release differs from its commit or from QA.')
    return sha


def pending_migrations(candidate, live, read_git=qa.git_bytes):
    """What the summary lists, and all that `migrate` may apply: the release's migrations that `live` lacks."""
    before = {row['name'] for row in qa.fingerprint_at(live, read_git)['migrations']}
    return [row['name'] for row in candidate['migrations'] if row['name'] not in before]


def titles(log):
    """One line per change: a merged pull request by its number and title, else the commit subject."""
    for entry in log.split('\0')[1:]:
        subject, *body = [line for line in entry.splitlines() if line.strip()]
        merged = re.fullmatch(r'[a-f0-9]+ Merge pull request (#[0-9]+) from .*', subject)
        yield (merged[1] + ' ' + body[0] if merged and body else subject).replace('`', "'")


def settings_at(sha, foundation, project, read_git=qa.git_bytes):
    """Both apps' settings as commit `sha` renders them with its own scripts, or None before the
    record existed. Its own scripts, because a changed default or renderer changes production too."""
    if not read_git('ls-tree', '--name-only', sha, '--', RECORD).strip():
        return None
    with tempfile.TemporaryDirectory() as work:
        with tarfile.open(fileobj=io.BytesIO(read_git('archive', '--format=tar', sha, 'infra/scripts', 'infra/config'))) as tree:
            tree.extractall(work, filter='data')
        result = subprocess.run([sys.executable, '-I', '-B', work + '/infra/scripts/production_settings.py', 'render'],
                                input=json.dumps({'foundation': foundation, 'project': project}), env={'PATH': os.defpath},
                                capture_output=True, text=True, timeout=60, check=False)
    if result.returncode:
        reason = result.stderr.strip()
        raise SafeFailure('Cannot render the production settings of ' + sha[:8] + '.'
                          + (' ' + reason if re.fullmatch(r'FAIL: [ -~]{1,300}', reason) else ''))
    return json.loads(result.stdout)


def attempted_settings(sha):
    """For the summary only: what a deploy of `sha` would have applied, or None when it could not render."""
    try:
        return settings_at(sha, **settings.PLACEHOLDER)
    except SafeFailure:
        return None


def code(value):
    """A reviewed value as inline Markdown."""
    return '`' + re.sub(r'[^ -_a-~]', '?', str(value)) + '`'


def shown(value):
    """A setting's rendered value; an environment entry is either plain or a reference to a secret."""
    return code(value.get('value', 'secret reference') if isinstance(value, dict) else value)


def setting_lines(before, after):
    """One line per setting that differs; `before` None lists all of `after`."""
    lines = []
    for kind in settings.KINDS:
        old, new = settings.flat(before[kind]) if before else {}, settings.flat(after[kind])
        for name in settings.differences(old, new):
            was, now = (shown(row[name]) if name in row else None for row in (old, new))
            if name.startswith('secret '):
                was, now = was and 'one version', now and ('another version' if was else 'an exact version')
            text = now if before is None else 'added, ' + now if was is None else 'removed, was ' + was if now is None else was + ' → ' + now
            lines.append('- ' + settings.LABELS[kind] + ' ' + code(name) + ': ' + text)
    return lines


def describe_settings(before, after, start, tried=()):
    """(lines, changed) for the approver: every setting this run would change, by its rendered value.
    `tried`: the settings of later runs that did not succeed and may be what production has now."""
    if start != UNKNOWN and before is None:
        return ['**Settings**', '', 'No settings change. This is the first run with the settings record '
                '(`' + RECORD + '`): it stops unless production\'s live settings already equal it.'], False
    lines = setting_lines(before, after)
    left, seen = [], [setting_lines(before, after)] if before else []
    for state in tried if before else ():
        rows = setting_lines(state, after)
        if rows and rows not in seen:
            seen.append(rows)
            left += ['', '> [!WARNING]', '> A deploy after the last successful one did not finish and may have left its own '
                     'settings on production. Compared with those, this run changes:', '', *rows]
    lines = [*(lines or ['No settings change since the last successful deploy.']), *left] if left else lines
    changed = bool(lines)
    # `1` holds every deletion of stored files. An unknown starting point counts as held.
    hold = [state['api']['env'].get('STORAGE_CLEANUP_HOLD', {}).get('value') if state else '1' for state in (before, *tried, after)]
    if '1' in hold[:-1] and hold[-1] != '1':
        lines += ['', '> [!CAUTION]', '> **This can delete data.** The storage cleanup is held or may be held today; this run '
                  'releases it, and production then deletes the stored files its cleanup selects. That starts within a minute '
                  'of the new API, and restoring a failed deploy does not bring a file back.']
    if before is None:
        lines = ['> [!WARNING]', '> The settings of the last production deploy are not available. These are the complete '
                 'settings this run would apply. Addresses with `placeholder` get production\'s names in the deploy:', '', *lines]
    return ['**Settings**', '', *(lines or ['No settings change.'])], changed


def describe(candidate, run_id, live, exact=True, run_git=qa.git, read_git=qa.git_bytes, applied=((), False)):
    """Markdown for the approver: what production would receive. `applied` comes from describe_settings."""
    setting_lines, changed = applied
    sha = candidate['source_sha']
    url = 'https://github.com/' + qa.REPOSITORY
    lines = ['## Deploy Production', '',
             'Release tested on QA: [`' + sha[:8] + '`](' + url + '/commit/' + sha + ') from [QA deploy run '
             + run_id + '](' + url + '/actions/runs/' + run_id + '), API image `' + candidate['api_digest'][:19] + '`.', '']
    code, newer = run_git('log', '--first-parent', '--format=%x00%h %s%n%b', sha + '..HEAD', '--', *TOOLING)
    if code:
        raise SafeFailure('Cannot compare this release with main.')
    if newer.strip('\0 \n'):
        lines += ['> [!NOTE]', '> The deploy itself runs from `main`, where its tooling changed after this release:', '',
                  '```text', *titles(newer), '```', '']
    if not exact:
        lines += ['> [!WARNING]', '> The last production deploy\'s record is not available. The lists below start at an '
                  'older release, so production may already have part of them.', '']
    elif live == sha:
        return lines + ['Production already runs this commit. Approving ' + ('applies the settings change below with the same '
                        'release' if changed else 'redeploys it') + '; the API is unavailable for a few minutes.', '', *setting_lines]
    if run_git('merge-base', '--is-ancestor', live, sha)[0] != 0:
        raise SafeFailure('This QA release is older than production (' + live[:8] + '). Production only moves forward.')
    lines += ['Replaces [`' + live[:8] + '`](' + url + '/compare/' + live + '...' + sha + ').', '']
    code, log = run_git('log', '--first-parent', '--format=%x00%h %s%n%b', live + '..' + sha)
    code_files, files = run_git('diff', '--name-only', '--no-renames', live, sha)
    if code or code_files:
        raise SafeFailure('Cannot compare this release with production.')
    pending = pending_migrations(candidate, live, read_git)
    forward = qa.forward_only_added(candidate, live, read_git)
    lines += ['**Changes**', '', '```text', *titles(log), '```', '']
    if pending:
        lines += ['> [!IMPORTANT]', '> ' + str(len(pending)) + ' database migration(s) will run on production. They are '
                  'never undone. Check in Supabase that today\'s backup exists before you approve.', '']
        lines += ['- `' + name + '`' + (' (forward-only: a failed deploy is **not** restored)' if name in forward else '')
                  for name in pending]
    else:
        lines += ['No database migration.']
    lines += ['', *setting_lines]
    uncovered = [name for name in files.splitlines() if name.startswith(CONFIGURATION) and name not in RECORDED]
    if uncovered:
        lines += ['', '> [!WARNING]', '> This release also changes hosted configuration that the settings record does not '
                  'cover, so this workflow does not apply it. If production needs one of these changes, reject this run '
                  '(runbook 17).', '']
        lines += ['- `' + name + '`' for name in uncovered]
    return lines + ['', 'The API is unavailable for a few minutes during the change.']


def verify_environment(read=qa.gh_api):
    """`production` must wait for a person. GitHub creates a missing environment with no rule at all."""
    environment = qa.verify_main_only('production', read=read)
    rules = [rule for rule in environment.get('protection_rules') or [] if rule.get('type') == 'required_reviewers']
    if len(rules) != 1 or not rules[0].get('reviewers'):
        raise SafeFailure('Environment production must require an approving reviewer.')
    return environment, [row for rule in rules for row in rule.get('reviewers') or []]


def check_approvers(read=qa.gh_api):
    """Owner preflight, stricter than `prepare`: only the named accounts approve, and nobody skips it."""
    environment, reviewers = verify_environment(read)
    if any(row.get('type') != 'User' or (row.get('reviewer') or {}).get('login') not in APPROVERS for row in reviewers):
        raise SafeFailure('Environment production may be approved only by ' + ' or '.join(APPROVERS) + '.')
    if environment.get('can_admins_bypass') is not False:
        raise SafeFailure('Environment production must not let administrators bypass the approval.')


def auth_policy_at(sha, read_git=qa.git_bytes):
    """The release's own Auth policy digest: its commit may be older than this script's."""
    with tempfile.TemporaryDirectory() as work:
        for name in ('auth_settings.py', 'pooler.py'):
            (Path(work) / name).write_bytes(read_git('show', sha + ':infra/scripts/' + name))
        code = 'import sys; sys.path.insert(0, sys.argv[1]); import auth_settings; print(auth_settings.auth_policy_digest())'
        result = subprocess.run([sys.executable, '-I', '-c', code, work], capture_output=True, text=True, timeout=60, check=False)
    if result.returncode:
        raise SafeFailure('Cannot compute the release\'s Auth policy.')
    return result.stdout.strip()


def check_auth_policy(recorded, expected):
    if recorded != expected:
        raise SafeFailure('The Auth policy recorded for production (' + (recorded or 'none') + ') is not this release\'s ('
                          + expected + '). Apply and verify it on production, then update PRODUCTION_AUTH_POLICY_DIGEST.')


# ---------------------------------------------------------------- production binding

def bind(foundation, release, candidate, read_git=qa.git_bytes):
    """The production release record: exactly this commit, target, project and image pair."""
    _validate_application(foundation, release)
    origins = {kind + '_origin': origin for kind, origin in public_origins(foundation).items()}
    expected = {'schema': 1, 'environment': 'production', 'source_sha': release['source_sha'],
                'api_digest': release['api_digest'], 'web_digest': release['web_digest'],
                'registry': foundation['registry_name'] + '.azurecr.io',
                'supabase_project_ref': release['supabase_project_ref'], **origins,
                **qa.fingerprint_at(release['source_sha'], read_git)}
    if foundation['environment'] != 'production' or candidate != expected:
        raise SafeFailure('Production release record differs from its source, images or target.')
    return expected


def migration_bundle(source, inputs, candidate, destination):
    """qa_autodeploy.migrate's bundle, from the release commit's git objects."""
    bind(inputs['foundation'], inputs['release'], candidate)
    sha = candidate['source_sha']
    migrations, lock = migration_sources(source, sha)
    write_bundle(source, sha, destination, migrations, lock)
    return candidate['registry'] + '/tonyai/api@' + candidate['api_digest']


def live_source(apps, run_git=qa.git):
    """The commit production serves. After a deploy that could not be restored the two apps differ;
    the older one then counts, so that the next release can still repair production."""
    tags = [(apps[kind].get('tags') or {}).get('source') for kind in ('api', 'web')]
    if any(not isinstance(tag, str) or not re.fullmatch(r'[a-f0-9]{40}', tag) for tag in tags):
        raise SafeFailure('Live source tag is missing or malformed; refused.')
    for older, newer in (tags, tags[::-1]):
        if older == newer or run_git('merge-base', '--is-ancestor', older, newer)[0] == 0:
            return older
    raise SafeFailure('Live API and web serve unrelated sources; refused.')


def check_approved(candidate, env):
    """The release fetched after the approval is the one described before it."""
    if (candidate['source_sha'], candidate['api_digest']) != (env.get('APPROVED_SOURCE'), env.get('APPROVED_API_DIGEST')):
        raise SafeFailure('The QA release changed after it was described for approval. Start a new run.')


def check_live(foundation, candidate, project, direct_version, rid, read, described, run_git=qa.git):
    """Read-only. Returns the commit production serves; refuses another project, a step back, or
    a summary that started later than production and so left changes out."""
    if project == candidate['supabase_project_ref'] or not re.fullmatch(r'[a-z]{20}', project):
        raise SafeFailure('Production needs its own Supabase project, never QA\'s.')
    apps = {kind: qa.show(foundation, kind, read) for kind in ('api', 'web')}
    live = live_source(apps, run_git)
    probe = {**candidate, 'web_digest': 'sha256:' + '0' * 64}
    release = qa.live_release_fields(foundation, apps['api'], probe, candidate['source_sha'], rid, project)
    _validate_application(foundation, release)
    if qa.live_env(apps['api']).get('SUPABASE_URL', {}).get('value') != 'https://' + project + '.supabase.co':
        raise SafeFailure('The live production API uses another Supabase project.')
    if not re.fullmatch(r'[a-f0-9]{32}', direct_version) or direct_version == release['database_secret_version']:
        raise SafeFailure('An exact owner database secret version is required, never the runtime one.')
    if any(app['properties']['configuration'].get('ingress', {}).get('ipSecurityRestrictions') for app in apps.values()):
        raise SafeFailure('Production access is restricted by address. Lift the restriction first.')
    # Both apps: after an unrestored deploy one of them is already newer than `live`.
    for app in apps.values():
        source = app['tags']['source']
        if run_git('merge-base', '--is-ancestor', source, candidate['source_sha'])[0] != 0:
            raise SafeFailure('This QA release is not newer than production (' + source[:8] + '). Production only moves forward.')
    if not re.fullmatch(r'[a-f0-9]{40}', described) or run_git('merge-base', '--is-ancestor', described, live)[0] != 0:
        raise SafeFailure('Production serves ' + live[:8] + ', older than the release the approval summary started from, so '
                          'the summary left changes out. Nothing was changed (runbook 17).')
    return live


def reviewed_settings(start, tried, render, run_git=qa.git):
    """The settings production may hold before this run, likeliest first: what the approver's list
    started from, what this run applies, then those of deploys that did not succeed since. No others:
    the summary compared with exactly these. Without a starting point it listed everything, and any
    reviewed settings count. On the first run with the record nothing but the record itself remains."""
    first, desired = None if start == UNKNOWN else render(start), render('HEAD')
    if desired is None:
        raise SafeFailure('This commit has no production settings record.')
    if first:
        yield first
    yield desired
    if start == UNKNOWN:
        code, commits = run_git('rev-list', '--first-parent', 'HEAD', '--', 'infra/scripts', 'infra/config')
        if code:
            raise SafeFailure('Cannot read the settings history of main.')
        tried = commits.split()
    for commit in tried:
        try:
            state = render(commit)
        except SafeFailure:
            continue  # No run can have applied settings that do not render.
        if state is None:
            return
        yield state


def check_settings(foundation, project, described, read, run_git=qa.git, render=None):
    """Read-only. Production's live settings are ones the approver was shown, or a refusal that names the
    others. `described`: the commit the summary started from, then those of deploys that did not succeed.
    Returns the live settings it accepted."""
    start, *tried = described.split() or ['']
    if any(not re.fullmatch(r'[a-f0-9]{40}', commit) or run_git('merge-base', '--is-ancestor', commit, 'HEAD')[0] != 0
           for commit in ([] if start == UNKNOWN else [start]) + tried):
        raise SafeFailure('The settings the approval summary started from are not main\'s. Start a new run.')
    render = render or (lambda sha: settings_at(sha, foundation, project))
    live = {kind: settings.live(qa.show(foundation, kind, read), kind, foundation) for kind in settings.KINDS}
    closest = {}
    for state in reviewed_settings(start, tried, render, run_git):
        # Per app: a run that stopped halfway leaves the two on different reviewed settings.
        for kind in settings.KINDS:
            found = settings.differences(live[kind], settings.flat(state[kind]))
            if kind not in closest or len(found) < len(closest[kind]):
                closest[kind] = found
        if not any(closest.values()):
            return live
    raise SafeFailure('Production\'s live settings differ from every version the summary compared with: '
                      + ', '.join(settings.named(kind, name) for kind in settings.KINDS for name in closest[kind])
                      + '. The apps were not changed (runbook 17).')


def check_capabilities(candidate, served, live, wanted, read_git=qa.git_bytes):
    """A release reads what every capability enabled over it has written: the one to deploy all of them, live
    or added by this run, and the one now served those this run adds, since a failed deploy brings it back."""
    before, after = (set(live_capabilities({ENABLED_CAPABILITIES_ENV: state[ENABLED_CAPABILITIES_ENV]}
                                           if ENABLED_CAPABILITIES_ENV in state else {}) or []) for state in (live, wanted))
    for sha, names, what in ((candidate, before | after, 'The release to deploy'), (served, after - before, 'The release production serves')):
        refuse_unreadable(sha, names, what, read_git)


# ---------------------------------------------------------------- images

def import_api(foundation, candidate, call=qa.run_az):
    """Copy QA's tested image registry to registry, then prove the digest is the same."""
    exception = hosted_exception()
    source = ('/subscriptions/' + exception['subscription'] + '/resourceGroups/' + exception['resource_group']
              + '/providers/Microsoft.ContainerRegistry/registries/' + QA_REGISTRY.split('.')[0])
    target = ['--name', foundation['registry_name'], '--subscription', foundation['subscription_id'], '--only-show-errors']
    tag = 'tonyai/api:' + candidate['source_sha']
    call(['az', 'acr', 'import', *target, '--registry', source, '--source', 'tonyai/api@' + candidate['api_digest'],
          '--image', tag, '--force', '--output', 'none'], timeout=1800)
    actual = call(['az', 'acr', 'repository', 'show', *target, '--image', tag, '--query', 'digest', '--output', 'tsv'])
    if actual != candidate['api_digest']:
        raise SafeFailure('The imported API image differs from the one tested on QA.')
    return actual


def build_web(foundation, candidate, project, key, run=subprocess.run, check=check_inputs, scan=verify_assets):
    """The same commit's web image with production's public settings; scanned as pushed."""
    sha, origins = candidate['source_sha'], public_origins(foundation)
    public = {'NEXT_PUBLIC_SUPABASE_URL': 'https://' + project + '.supabase.co', 'NEXT_PUBLIC_SUPABASE_ANON_KEY': key,
              'NEXT_PUBLIC_API_BASE_URL': origins['api'] + '/api/v1'}
    check({**public, 'SUPABASE_PROJECT_REF': project, 'API_ORIGIN': origins['api'], 'PREFIX': foundation['prefix'],
           'ACA_DEFAULT_DOMAIN': foundation['default_domain'], 'WEB_HOST': HOSTS['web'], 'API_HOST': HOSTS['api']})
    repository = foundation['registry_name'] + '.azurecr.io/tonyai/web'

    def text(*args, timeout=600):
        return run(args, capture_output=True, text=True, check=True, timeout=timeout).stdout.strip()

    text('az', 'acr', 'login', '--name', foundation['registry_name'], '--subscription', foundation['subscription_id'],
         '--output', 'none')
    with tempfile.TemporaryDirectory() as work:
        context, meta = Path(work) / 'source.tar', Path(work) / 'web.json'
        # Tracked files of the tested commit only, not this checkout.
        run(['git', 'archive', '--format=tar', '--output', str(context), sha], cwd=qa.ROOT, check=True, timeout=120)
        arguments = [value for name in public for value in ('--build-arg', name)]
        with context.open('rb') as stream:
            run(['docker', 'buildx', 'build', '--progress=plain', '--platform', 'linux/amd64', '--file', 'apps/web/Dockerfile',
                 '--label', 'org.opencontainers.image.revision=' + sha, '--tag', repository + ':' + sha,
                 '--metadata-file', str(meta), '--push', *arguments, '-'],
                stdin=stream, env={**os.environ, **public}, check=True, timeout=2700)
        # The digest of this build, never a later lookup of the tag.
        image = json.loads(meta.read_text())['containerimage.digest']
        if not re.fullmatch(DIGEST, image) or image in (candidate['api_digest'], candidate.get('web_digest')):
            raise SafeFailure('The web build returned no new immutable image.')
        pinned = repository + '@' + image
        text('docker', 'pull', '--platform', 'linux/amd64', pinned)
        container = text('docker', 'create', '--platform', 'linux/amd64', pinned)
        try:
            text('docker', 'cp', container + ':/app/apps/web/.next/static', str(Path(work) / 'static'))
        finally:
            text('docker', 'rm', container)
        scan(Path(work) / 'static', public, candidate['supabase_project_ref'])
    return image


# ---------------------------------------------------------------- CLI

def load(path):
    return json.loads(Path(path).read_text())


def main(argv=None, env=os.environ):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('operation', choices=['prepare', 'auth-policy', 'check', 'images', 'migrate', 'rollout', 'check-github', 'settings'])
    parser.add_argument('--run-id', default='', help='prepare: the QA deploy run; empty for the release QA serves now')
    parser.add_argument('--qa', help='candidate.json of the QA release')
    parser.add_argument('--release', help='production.json: written by images, read by migrate and rollout')
    args = parser.parse_args(argv)
    if args.operation == 'check-github':
        qa.verify_main_ruleset()
        check_approvers()
        print('PASS: main is ruleset-protected; environment production admits main only and needs approval by ' + ' or '.join(APPROVERS) + '.')
        return
    if args.operation == 'prepare':
        verify_environment()
        run_id = args.run_id.strip() or latest_qa_run()
        with tempfile.TemporaryDirectory() as work:
            candidate = load(qa.fetch_candidate(run_id, work))
        sha = check_candidate(candidate)
        live, exact, start = last_production_source()
        # Without the target: this job has no Azure access, and only differences are shown.
        before, after = (None if commit == UNKNOWN else settings_at(commit, **settings.PLACEHOLDER) for commit in (start, 'HEAD'))
        if after is None:
            raise SafeFailure('This commit has no production settings record.')
        # Only what the summary really compared with is handed over, so `check` refuses any other.
        tried = {commit: attempted_settings(commit) for commit in ([] if before is None else unfinished_production_sources())}
        tried = {commit: state for commit, state in tried.items() if state}
        summary = '\n'.join(describe(candidate, run_id, live, exact, applied=describe_settings(before, after, start, [*tried.values()]))) + '\n'
        for name, value in (('run_id', run_id), ('source_sha', sha), ('api_digest', candidate['api_digest']), ('described', live),
                            ('described_settings', ' '.join([start, *tried]))):
            qa.write_output(name, value, env)
        # Only to the summary: the runner acts on `##[...]` in printed text, and titles are free text.
        with open(env['GITHUB_STEP_SUMMARY'], 'a') as handle:
            handle.write(summary)
        print('PASS: ' + sha + ' can be approved; the run\'s summary lists what changes.')
        return
    if args.operation == 'settings':
        foundation, project = foundation_from_env(env), env.get('SUPABASE_PROJECT_REF', '')
        state = settings.render(settings.load(), foundation, project)
        check_settings(foundation, project, FIRST_RELEASE, qa.Arm(foundation),
                       render=lambda commit: state if commit == 'HEAD' else None)
        print('PASS: production\'s live settings equal this checkout\'s record.')
        return
    tested = load(args.qa)
    sha = check_candidate(tested)
    check_approved(tested, env)
    if args.operation == 'auth-policy':
        check_auth_policy(env.get('PRODUCTION_AUTH_POLICY_DIGEST', ''), auth_policy_at(sha))
        print('PASS: production\'s recorded Auth policy is this release\'s.')
        return
    foundation, project, rid = foundation_from_env(env), env.get('SUPABASE_PROJECT_REF', ''), release_id(env)
    arm = qa.Arm(foundation)
    if args.operation == 'images':
        api = import_api(foundation, tested)
        print('PASS: production holds the API image tested on QA, ' + api + '.')
        web = build_web(foundation, tested, project, env.get('NEXT_PUBLIC_SUPABASE_ANON_KEY', ''))
        print('PASS: web built for production and scanned, ' + web + '.')
        candidate = {**tested, 'environment': 'production', 'api_digest': api, 'web_digest': web,
                     'registry': foundation['registry_name'] + '.azurecr.io', 'supabase_project_ref': project,
                     **{kind + '_origin': origin for kind, origin in public_origins(foundation).items()}}
        with open(args.release, 'x') as handle:
            json.dump(candidate, handle, indent=2)
        return
    direct = env.get('DIRECT_URL_SECRET_VERSION', '')
    if args.operation == 'check':
        live = check_live(foundation, tested, project, direct, rid, arm, env.get('DESCRIBED_SOURCE', ''))
        accepted = check_settings(foundation, project, env.get('DESCRIBED_SETTINGS', ''), arm)
        check_capabilities(sha, live, accepted['api'], settings.flat(settings_at('HEAD', foundation, project)['api']))
        print('PASS: production serves ' + live + '; it would serve ' + sha + ' as revision suffix ' + rid + '.')
        print('PASS: production\'s live settings are reviewed ones.')
        return
    candidate = load(args.release)
    if candidate.get('source_sha') != sha or candidate.get('api_digest') != tested['api_digest']:
        raise SafeFailure('The production release is not the QA release that was approved.')
    api = qa.show(foundation, 'api', arm)
    inputs = {'foundation': foundation, 'release': qa.live_release_fields(foundation, api, candidate, sha, rid, project)}
    bind(foundation, inputs['release'], candidate)
    if args.operation == 'migrate':
        with tempfile.TemporaryDirectory(prefix='tonyai-production-migration-') as work:
            # The database itself decides what is pending; it may be behind the live apps.
            applied, checked = qa.migrate(inputs, candidate, direct, work, bundle_source=migration_bundle,
                                          approved=pending_migrations(candidate, env.get('DESCRIBED_SOURCE', '')))
        print('PASS: ' + applied['status'] + ', applied ' + str(applied['applied_count']) + ' migration(s).')
        print('PASS: owner privilege check; platform-default findings for owner review: '
              + str(checked['platform_default_findings']) + '.')
        return
    signal.signal(signal.SIGTERM, qa.interrupted)

    def crossed(before):
        try:
            return qa.forward_only_added(candidate, live_source(before))
        except SafeFailure:
            return ['(live source unknown)']
    # Again, because the build and the migration took their time: a hand edit since then is not overwritten.
    accepted = check_settings(foundation, project, env.get('DESCRIBED_SETTINGS', ''), arm)
    state = settings_at('HEAD', foundation, project)

    def desired(kind, app):
        # `app` is what the rollout read for itself and will replace, before it stops the API.
        if settings.live(app, kind, foundation) != accepted[kind]:
            raise SafeFailure('The ' + kind + ' app\'s settings changed while this run was working. The apps were not changed (runbook 17).')
        # The readback compares with this very app, so it could not notice a setting left out here.
        wanted = settings.applied(app, kind, state[kind], foundation)
        if settings.differences(settings.live(wanted, kind, foundation), settings.flat(state[kind])):
            raise SafeFailure('Cannot bring the ' + kind + ' app to its reviewed settings. Neither app was changed.')
        return wanted
    qa.rollout(foundation, candidate, sha, rid, arm, arm.patch, arm.owns, shield=qa.shield_signals, forward_only=crossed,
               desired=desired)
    print('PASS: production serves ' + sha + ' as revision suffix ' + rid + ' with the settings of this commit.')


if __name__ == '__main__':
    try:
        main()
    except SafeFailure as error:
        sys.exit('FAIL: ' + str(error))
    except (Exception, KeyboardInterrupt):
        sys.exit('FAIL: production deploy step failed; details withheld.')
