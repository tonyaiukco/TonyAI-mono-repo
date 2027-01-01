"""Deploy Production workflow command: release choice, target, images, migration, rollout.

Offline only: GitHub, Azure, git, Docker, Key Vault and HTTP are injected fakes.
"""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_deploy as prod
import qa_autodeploy as qa
from pooler import SafeFailure

SHA, LIVE = 'b' * 40, 'a' * 40
SUB = 'cb7efc2f-37a7-4672-b62c-93c207bcd33d'
ENV = {'AZURE_SUBSCRIPTION_ID': SUB, 'AZURE_TENANT_ID': '00000000-0000-0000-0000-000000000002',
       'ACR_NAME': 'tonyaiprodacr99', 'VAULT_NAME': 'tonyaiprodkv99',
       'ACA_DEFAULT_DOMAIN': 'prod.swedencentral.azurecontainerapps.io',
       'GITHUB_RUN_NUMBER': '7', 'GITHUB_RUN_ATTEMPT': '1'}
FOUNDATION = prod.foundation_from_env(ENV)
PROJECT, QA_PROJECT = 'p' * 20, 'q' * 20
API, WEB, QA_WEB = ('sha256:' + c * 64 for c in '123')
OLD = {'api': 'sha256:' + '4' * 64, 'web': 'sha256:' + '5' * 64}
STEM = 'tonyaiprod-production'
APPS = '/subscriptions/' + SUB + '/resourceGroups/tonyai-prod-apps/providers/Microsoft.App/containerApps/'
APPROVED = {'APPROVED_SOURCE': SHA, 'APPROVED_API_DIGEST': API, 'DESCRIBED_SOURCE': LIVE}
SETTINGS = {kind: {'env': {}, 'secrets': {}, 'grace': 30, 'replicas': {'min': 1, 'max': 1}, 'size': {'cpu': 1, 'memory': '2Gi'}}
            for kind in ('api', 'web')}
MIGRATIONS = {LIVE: {'20260101000000_a': b'SELECT 1;'}, 'c' * 40: {},
              SHA: {'20260101000000_a': b'SELECT 1;', '20260102000000_b': b'SELECT 2;'}}


def read_git(*args):
    """Git objects of the two commits above."""
    if args[0] == 'ls-tree':
        sha = args[args.index('--') - 1]
        return b'\0'.join(('packages/db/prisma/migrations/' + n + '/migration.sql').encode() for n in MIGRATIONS[sha])
    sha, path = args[1].split(':')
    return b'lock' if path == 'pnpm-lock.yaml' else MIGRATIONS[sha][path.split('/')[-2]]


def fingerprint(sha=SHA):
    return qa.fingerprint_at(sha, read_git)


def tested(**changes):
    return {'schema': 1, 'environment': 'staging', 'source_sha': SHA, 'api_digest': API, 'web_digest': QA_WEB,
            'registry': 'tonyaiacr.azurecr.io', 'supabase_project_ref': QA_PROJECT,
            'api_origin': 'https://api.qa.tonyai.io', 'web_origin': 'https://qa.tonyai.io', **fingerprint(), **changes}


def record(**changes):
    return {**tested(), 'environment': 'production', 'web_digest': WEB, 'registry': 'tonyaiprodacr99.azurecr.io',
            'supabase_project_ref': PROJECT, 'api_origin': 'https://api.tonyai.io',
            'web_origin': 'https://app.tonyai.io', **changes}


def git(*args, ancestors=((LIVE, SHA), (SHA, 'HEAD'), (SHA, SHA), (LIVE, LIVE), (LIVE, 'HEAD')), files='apps/web/a.tsx\n', tooling=''):
    if args[0] == 'merge-base':
        return (0 if tuple(args[2:4]) in ancestors else 1), ''
    if '--' in args:
        return 0, tooling
    return 0, {'log': '\0bbbbbbb Merge pull request #9 from o/x\n\nfix(web): the `x`\n\0ccccccc direct commit\nbody', 'diff': files}[args[0]]


def live_app(kind, source=LIVE):
    vault = 'https://tonyaiprodkv99.vault.azure.net/secrets/'
    env = [{'name': 'SUPABASE_URL', 'value': 'https://' + PROJECT + '.supabase.co'},
           {'name': 'STORAGE_CLEANUP_HOLD', 'value': '1'}, {'name': 'STORAGE_SWEEP_INTERVAL_SECONDS', 'value': '300'}]
    return {'id': APPS + STEM + '-' + kind, 'name': STEM + '-' + kind, 'tags': {'source': source, 'release': 'r006'},
            'identity': {'type': 'UserAssigned'},
            'properties': {'provisioningState': 'Succeeded', 'latestReadyRevisionName': STEM + '-' + kind + '--r006',
                           'configuration': {'ingress': {'ipSecurityRestrictions': []}, 'secrets': [
                               {'name': 'database-url', 'keyVaultUrl': vault + 'database-url/' + 'c' * 32},
                               {'name': 'supabase-service-role-key', 'keyVaultUrl': vault + 'supabase-service-role-key/' + 'd' * 32}]},
                           'template': {'revisionSuffix': 'r006', 'terminationGracePeriodSeconds': 120, 'containers': [
                               {'image': 'tonyaiprodacr99.azurecr.io/tonyai/' + kind + '@' + OLD[kind], 'env': env}]}}}


class FakeAzure:
    def __init__(self, fail=()):
        self.apps, self.fail, self.patches = {k: live_app(k) for k in ('api', 'web')}, fail, []
        self.revisions = [{'name': STEM + '-api--r006', 'properties': {'active': True}}]

    def __call__(self, *args):
        if args[:2] == ('containerapp', 'show'):
            return copy.deepcopy(self.apps[args[args.index('-n') + 1].rsplit('-', 1)[1]])
        if args[1:3] == ('revision', 'list'):
            return copy.deepcopy(self.revisions)
        name = args[args.index('--revision') + 1]
        row = next(r for r in self.revisions if r['name'] == name)
        if args[1:3] == ('revision', 'deactivate'):
            row['properties']['active'] = False
            return None
        return [{}] if row['properties']['active'] else []

    def patch(self, app, body):
        kind = app['name'].rsplit('-', 1)[1]
        template = body['properties']['template']
        self.patches.append((kind, template['containers'][0]['image'].split('@')[1]))
        name = app['name'] + '--' + template['revisionSuffix']
        failed = kind in self.fail and not name.endswith('-rb')
        self.apps[kind]['tags'] = body['tags']
        self.apps[kind]['properties'].update(template=copy.deepcopy(template), latestReadyRevisionName=name,
                                             provisioningState='Failed' if failed else 'Succeeded')
        if kind == 'api':
            for row in self.revisions:
                row['properties']['active'] = False
            self.revisions.append({'name': name, 'properties': {'active': True}})


class GitHub:
    """Workflow runs and artifacts; `runs` maps a workflow file to its runs."""
    def __init__(self, qa_runs, rollbacks=(), production=(), artifacts=()):
        self.runs = {'deploy-qa.yml': qa_runs, 'rollback-qa.yml': rollbacks, 'deploy-production.yml': production}
        self.artifacts = set(artifacts)

    def __call__(self, path):
        if '/artifacts' in path:
            run = path.split('/runs/')[1].split('/')[0]
            return {'artifacts': [{'name': n, 'expired': e} for r, n, e in self.artifacts if r == run]}
        name = path.split('/workflows/')[1].split('/')[0]
        event = path.split('event=')[1].split('&')[0]
        rows = [{'path': '.github/workflows/' + name, **row} for row in self.runs[name]]
        return {'workflow_runs': [row for row in rows if row['event'] == event]}


def run(number, conclusion='success', status='completed', started=None, **changes):
    return {'id': 1000 + number, 'run_number': number, 'run_attempt': 1, 'status': status, 'conclusion': conclusion,
            'run_started_at': started or '2026-12-%02dT00:00:00Z' % number, 'event': 'workflow_dispatch',
            'head_branch': 'main', 'head_sha': SHA, 'head_repository': {'full_name': qa.REPOSITORY}, **changes}


class ReleaseChoiceTests(unittest.TestCase):
    published = [('1010', 'qa-candidate-10-1', False)]

    def test_empty_input_means_the_last_qa_deploy_that_published_a_release(self):
        # Run 12 deployed nothing (docs only), so QA still serves run 10.
        self.assertEqual(prod.latest_qa_run(GitHub([run(10), run(12), run(9)], artifacts=self.published)), '1010')

    def test_empty_input_is_refused_when_the_history_leaves_doubt(self):
        for name, github in {
                'failed': GitHub([run(12, 'failure'), run(10)], artifacts=self.published),
                'running': GitHub([run(12, None, 'in_progress'), run(10)], artifacts=self.published),
                'expired': GitHub([run(10)], artifacts=[('1010', 'qa-candidate-10-1', True)]),
                # Run 10 deployed the same commit again after run 12: a new image under the old number.
                'older one running again': GitHub([run(12), run(10, None, 'in_progress', '2026-12-13T00:00:00Z', run_attempt=2)],
                                                  artifacts=[*self.published, ('1012', 'qa-candidate-12-1', False)]),
                'repeated': GitHub([run(12, run_attempt=2), run(10)], artifacts=[*self.published, ('1012', 'qa-candidate-12-1', False)]),
                'rolled back': GitHub([run(12), run(10)], [run(3, started='2026-12-11T00:00:00Z')], artifacts=self.published)}.items():
            with self.subTest(name), self.assertRaisesRegex(SafeFailure, 'by hand' if name == 'repeated' else 'run ID'):
                prod.latest_qa_run(github)
        again = GitHub([run(12), run(10, started='2026-12-13T00:00:00Z', run_attempt=2)],
                       artifacts=[*self.published, ('1012', 'qa-candidate-12-1', False), ('1010', 'qa-candidate-10-2', False)])
        self.assertEqual(prod.latest_qa_run(again), '1010')
        skipped = GitHub([run(12), run(10, started='2026-12-13T00:00:00Z', run_attempt=2)],
                         artifacts=[*self.published, ('1012', 'qa-candidate-12-1', False)])
        with self.assertRaisesRegex(SafeFailure, 'not certain'):
            prod.latest_qa_run(skipped)
        # A rollback before that deploy no longer describes QA.
        older = GitHub([run(10)], [run(3)], artifacts=self.published)
        self.assertEqual(prod.latest_qa_run(older), '1010')

    def test_last_production_release_is_read_from_its_record(self):
        def download(run_id, name, directory):
            self.assertEqual((run_id, name), ('1005', 'production-release-5-1'))
            (Path(directory) / 'production.json').write_text(json.dumps({'source_sha': SHA}))
        github = GitHub([], production=[run(4), run(5), run(6, 'failure')])
        self.assertEqual(prod.last_production_source(github, download, git), (SHA, True, SHA))
        self.assertEqual(prod.last_production_source(GitHub([]), download, git), (prod.FIRST_RELEASE, True, prod.FIRST_RELEASE))
        # A failed deploy may have changed production: the list is then not claimed to be exact.
        self.assertEqual(prod.last_production_source(GitHub([], production=[run(6, 'failure')]), download, git), (prod.FIRST_RELEASE, False, prod.UNKNOWN))

    def test_an_expired_or_foreign_record_starts_at_the_first_release_and_says_so(self):
        def gone(*_):
            raise SafeFailure('gone')
        self.assertEqual(prod.last_production_source(GitHub([], production=[run(5)]), gone, git), (prod.FIRST_RELEASE, False, SHA))
        def download(run_id, name, directory):
            (Path(directory) / 'production.json').write_text(json.dumps({'source_sha': SHA}))
        def foreign(run_id, name, directory):
            (Path(directory) / 'production.json').write_text(json.dumps({'source_sha': 'd' * 40}))
        self.assertEqual(prod.last_production_source(GitHub([], production=[run(5)]), foreign, git), (prod.FIRST_RELEASE, False, SHA))
        # A tag named `main` runs a commit that is not on main.
        tag = GitHub([], production=[run(5, head_sha='d' * 40)])
        self.assertEqual(prod.last_production_source(tag, download, git), (prod.FIRST_RELEASE, False, prod.UNKNOWN))

    def test_a_forks_or_another_workflows_run_never_counts(self):
        def download(*_):
            raise AssertionError('a foreign record was read')
        foreign = {'fork': {'head_repository': {'full_name': 'other/fork'}}, 'pull request': {'event': 'pull_request'},
                   'deleted fork': {'head_repository': None}, 'branch': {'head_branch': 'x'}, 'workflow': {'path': '.github/workflows/x.yml'}}
        for name, change in foreign.items():
            with self.subTest(name):
                forged = GitHub([run(12, 'failure', **change), run(10, event='push')], [run(13, **change)], [run(5, **change)], self.published)
                self.assertEqual(prod.last_production_source(forged, download, git), (prod.FIRST_RELEASE, True, prod.FIRST_RELEASE))
                self.assertEqual(prod.latest_qa_run(forged), '1010')
        # GitHub's own event filter is not trusted alone.
        raw = lambda path: {'workflow_runs': [run(5, path='.github/workflows/deploy-production.yml', event='pull_request')]}
        self.assertEqual(prod.runs_of('deploy-production.yml', raw), [])

    def test_candidate_must_be_mains_and_match_its_commit(self):
        self.assertEqual(prod.check_candidate(tested(), git, read_git), SHA)
        with self.assertRaisesRegex(SafeFailure, 'not on main'):
            prod.check_candidate(tested(), lambda *a: (1, ''), read_git)
        for change in (dict(environment='production'), dict(registry='evil.azurecr.io'), dict(api_digest='latest'),
                       dict(lockfile_sha256='0' * 64), dict(migrations=[]), dict(supabase_project_ref='x')):
            with self.subTest(change), self.assertRaisesRegex(SafeFailure, 'differs from its commit'):
                prod.check_candidate(tested(**change), git, read_git)

    def test_summary_names_pending_migrations_and_configuration(self):
        def changed(*args):
            return git(*args, files='infra/terraform/application/main.tf\ninfra/config/x.json\napps/web/a.tsx\n')
        text = '\n'.join(prod.describe(tested(), '10', LIVE, True, changed, read_git))
        self.assertIn(API[:19], text)
        self.assertNotIn('tooling changed', text)
        self.assertIn('1 database migration(s)', text)
        self.assertIn('- `20260102000000_b`', text)
        self.assertNotIn('20260101000000_a', text)
        self.assertIn('- `infra/terraform/application/main.tf`\n- `infra/config/x.json`', text)
        self.assertNotIn('apps/web/a.tsx', text)
        self.assertIn("```text\n#9 fix(web): the 'x'\nccccccc direct commit\n```", text)
        plain = '\n'.join(prod.describe({**tested(), 'migrations': fingerprint(LIVE)['migrations']}, '10', LIVE, True, git, read_git))
        self.assertIn('No database migration.', plain)
        self.assertNotIn('hosted configuration', plain)

    def test_summary_marks_a_forward_only_migration(self):
        marked = {**MIGRATIONS, SHA: {**MIGRATIONS[SHA], '20260102000000_b': b'-- tonyai:forward-only\n'}}
        with patch.dict(MIGRATIONS, marked):
            text = '\n'.join(prod.describe(tested(), '10', LIVE, True, git, read_git))
        self.assertIn('is **not** restored', text)

    def test_summary_refuses_an_older_release_and_admits_an_unknown_baseline(self):
        with self.assertRaisesRegex(SafeFailure, 'only moves forward'):
            prod.describe(tested(), '10', 'c' * 40, True, git, read_git)
        # Without a record the list is longer, never missing: the migration is still named.
        text = '\n'.join(prod.describe(tested(), '10', LIVE, False, git, read_git))
        self.assertIn('record is not available', text)
        self.assertIn('- `20260102000000_b`', text)
        self.assertIn('already runs', '\n'.join(prod.describe(tested(), '10', SHA, True, git, read_git)))

    def test_summary_names_deploy_tooling_newer_than_the_release(self):
        def newer(*args):
            return git(*args, tooling='\0ddddddd Merge pull request #10 from o/y\n\nfix(infra): tooling\n')
        for live in (LIVE, SHA):
            with self.subTest(live):
                text = '\n'.join(prod.describe(tested(), '10', live, True, newer, read_git))
                self.assertIn('tooling changed after this release', text)
                self.assertIn('#10 fix(infra): tooling', text)


class EnvironmentTests(unittest.TestCase):
    def reader(self, rules, branches=(('main', 'branch'),), **settings):
        def read(path):
            if path.endswith('/deployment-branch-policies'):
                return {'total_count': len(branches), 'branch_policies': [{'name': n, 'type': t} for n, t in branches]}
            self.assertTrue(path.endswith('/environments/production'))
            return {'deployment_branch_policy': {'protected_branches': False, 'custom_branch_policies': True},
                    'protection_rules': rules, **settings}
        return read

    def test_preflight_admits_only_the_named_approvers_and_no_bypass(self):
        def rules(*logins, kind='User'):
            return [{'type': 'required_reviewers', 'reviewers': [{'type': kind, 'reviewer': {'login': n}} for n in logins]}]
        for logins in (('tonyaiukco',), ('dnzbekts',), ('tonyaiukco', 'dnzbekts')):
            with self.subTest(logins):
                prod.check_approvers(self.reader(rules(*logins), can_admins_bypass=False))
        self.assertEqual(prod.APPROVERS, ('tonyaiukco', 'dnzbekts'))
        for rule in (rules('other'), rules('tonyaiukco', 'other'), rules('other', 'tonyaiukco'), rules('dnzbekts2'),
                     rules('dnzbekts', kind='Team'),
                     [{'type': 'required_reviewers', 'reviewers': [{'type': 'User', 'reviewer': None}]}]):
            with self.subTest(rule), self.assertRaisesRegex(SafeFailure, 'only by tonyaiukco or dnzbekts'):
                prod.check_approvers(self.reader(rule, can_admins_bypass=False))
        with self.assertRaisesRegex(SafeFailure, 'approving reviewer'):
            prod.check_approvers(self.reader([], can_admins_bypass=False))
        for bypass in (True, None):
            with self.subTest(bypass), self.assertRaisesRegex(SafeFailure, 'bypass'):
                prod.check_approvers(self.reader(rules('tonyaiukco'), can_admins_bypass=bypass))

    def test_production_needs_a_reviewer_and_main_only(self):
        reviewed = [{'type': 'branch_policy'}, {'type': 'required_reviewers', 'reviewers': [{'type': 'User'}]}]
        prod.verify_environment(self.reader(reviewed))
        for rules in ([], [{'type': 'branch_policy'}], [{'type': 'required_reviewers', 'reviewers': []}]):
            with self.subTest(rules), self.assertRaisesRegex(SafeFailure, 'reviewer'):
                prod.verify_environment(self.reader(rules))
        with self.assertRaisesRegex(SafeFailure, 'exactly the main branch'):
            prod.verify_environment(self.reader(reviewed, (('main', 'branch'), ('feat/*', 'branch'))))

    def test_only_the_production_target_is_accepted(self):
        self.assertEqual((FOUNDATION['resource_group'], FOUNDATION['prefix'], FOUNDATION['environment']),
                         ('tonyai-prod-apps', 'tonyaiprod', 'production'))
        self.assertEqual(FOUNDATION['public_hosts'], {'web': 'app.tonyai.io', 'api': 'api.tonyai.io', 'bound': True})
        for change in (dict(ACR_NAME='tonyaiacr'), dict(VAULT_NAME='tonyai-kv'), dict(AZURE_SUBSCRIPTION_ID='0' * 36)):
            with self.subTest(change), self.assertRaisesRegex(SafeFailure, 'production target'):
                prod.foundation_from_env({**ENV, **change})

    def test_release_id_is_the_run_and_never_a_qa_or_terminal_one(self):
        self.assertEqual(prod.release_id(ENV), 'p7-1')

    def test_auth_policy_is_the_releases_own_and_must_be_recorded(self):
        scripts = Path(prod.__file__).parent
        def at(*args):
            return (scripts / args[1].rsplit('/', 1)[1]).read_bytes()
        from auth_settings import auth_policy_digest
        self.assertEqual(prod.auth_policy_at(SHA, at), auth_policy_digest())
        prod.check_auth_policy('x', 'x')
        for recorded in ('', 'y'):
            with self.subTest(recorded), self.assertRaisesRegex(SafeFailure, 'PRODUCTION_AUTH_POLICY_DIGEST'):
                prod.check_auth_policy(recorded, 'x')


class LiveTests(unittest.TestCase):
    def check(self, azure=None, project=PROJECT, direct='e' * 32, run_git=git, described=LIVE):
        return prod.check_live(FOUNDATION, tested(), project, direct, 'p7-1', azure or FakeAzure(), described, run_git)

    def test_refuses_a_summary_that_left_changes_out(self):
        for described in (SHA, '', 'main'):
            with self.subTest(described), self.assertRaisesRegex(SafeFailure, 'left changes out'):
                self.check(described=described)

    def test_only_the_described_release_is_deployed(self):
        prod.check_approved(tested(), APPROVED)
        for change in (dict(source_sha=LIVE), dict(api_digest=OLD['api'])):
            with self.subTest(change), self.assertRaisesRegex(SafeFailure, 'after it was described'):
                prod.check_approved(tested(**change), APPROVED)
        with self.assertRaisesRegex(SafeFailure, 'after it was described'):
            prod.check_approved(tested(), {})

    def test_reports_the_live_commit(self):
        self.assertEqual(self.check(), LIVE)

    def test_refuses_qas_project_and_another_live_project(self):
        with self.assertRaisesRegex(SafeFailure, 'never QA'):
            self.check(project=QA_PROJECT)
        with self.assertRaisesRegex(SafeFailure, 'another Supabase project'):
            self.check(project='z' * 20)

    def test_refuses_the_runtime_secret_version_for_migrations(self):
        for version in ('', 'latest', 'c' * 32):
            with self.subTest(version), self.assertRaisesRegex(SafeFailure, 'owner database secret'):
                self.check(direct=version)

    def test_refuses_a_step_back(self):
        with self.assertRaisesRegex(SafeFailure, 'only moves forward'):
            self.check(run_git=lambda *a: (1, ''))

    def test_an_unrestored_deploy_can_be_repaired_forward(self):
        for newer in ('api', 'web'):
            with self.subTest(newer):
                mixed = FakeAzure()
                mixed.apps[newer]['tags']['source'] = SHA
                self.assertEqual(self.check(mixed), LIVE)

    def test_a_half_moved_production_never_steps_back(self):
        # One app already serves a release newer than the candidate, the other an older one.
        ahead = ((LIVE, SHA), (LIVE, 'd' * 40), (SHA, 'd' * 40), (LIVE, LIVE))
        for newer in ('api', 'web'):
            with self.subTest(newer), self.assertRaisesRegex(SafeFailure, 'not newer than production .dddddddd'):
                mixed = FakeAzure()
                mixed.apps[newer]['tags']['source'] = 'd' * 40
                self.check(mixed, run_git=lambda *args: git(*args, ancestors=ahead))

    def test_refuses_restricted_access_and_unrelated_apps(self):
        restricted = FakeAzure()
        restricted.apps['web']['properties']['configuration']['ingress']['ipSecurityRestrictions'] = [{'action': 'Allow'}]
        with self.assertRaisesRegex(SafeFailure, 'restricted'):
            self.check(restricted)
        mixed = FakeAzure()
        for tag, message in (('d' * 40, 'unrelated sources'), ('v1', 'malformed'), (None, 'malformed')):
            mixed.apps['web']['tags']['source'] = tag
            with self.subTest(tag), self.assertRaisesRegex(SafeFailure, message):
                self.check(mixed)


class ImageTests(unittest.TestCase):
    def test_api_is_imported_by_digest_and_verified(self):
        calls = []
        def call(argv, timeout=180):
            calls.append(argv)
            return '' if argv[2] == 'import' else API
        self.assertEqual(prod.import_api(FOUNDATION, tested(), call), API)
        argv = calls[0]
        self.assertEqual(argv[argv.index('--source') + 1], 'tonyai/api@' + API)
        self.assertEqual(argv[argv.index('--name') + 1], 'tonyaiprodacr99')
        self.assertTrue(argv[argv.index('--registry') + 1].endswith('/tonyai-qatmp-apps/providers/Microsoft.ContainerRegistry/registries/tonyaiacr'))
        with self.assertRaisesRegex(SafeFailure, 'differs from the one tested'):
            prod.import_api(FOUNDATION, tested(), lambda argv, timeout=180: OLD['api'])

    def build(self, digest=WEB, scan=None, copy_fails=False):
        self.calls, checked, scanned = [], [], []
        calls = self.calls
        def runner(argv, **options):
            calls.append((list(argv), options))
            if argv[0] == 'git':
                Path(argv[argv.index('--output') + 1]).write_bytes(b'tar')
            if argv[:3] == ['docker', 'buildx', 'build']:
                Path(argv[argv.index('--metadata-file') + 1]).write_text(json.dumps({'containerimage.digest': digest}))
            if copy_fails and 'cp' in argv:
                raise subprocess.CalledProcessError(1, argv)
            return subprocess.CompletedProcess(argv, 0, 'container\n' if 'create' in argv else '', '')
        image = prod.build_web(FOUNDATION, tested(), PROJECT, 'sb_publishable_x', runner, checked.append,
                               scan or (lambda *args: scanned.append(args)))
        return image, calls, checked, scanned

    def test_web_is_built_from_the_tested_commit_with_production_settings(self):
        image, calls, checked, scanned = self.build()
        self.assertEqual(image, WEB)
        archive = next(argv for argv, _ in calls if argv[0] == 'git')
        self.assertEqual(archive[-1], SHA)
        argv, options = next(c for c in calls if c[0][:3] == ['docker', 'buildx', 'build'])
        self.assertEqual(argv[-1], '-')
        self.assertIn('tonyaiprodacr99.azurecr.io/tonyai/web:' + SHA, argv)
        public = {'NEXT_PUBLIC_SUPABASE_URL': 'https://' + PROJECT + '.supabase.co',
                  'NEXT_PUBLIC_SUPABASE_ANON_KEY': 'sb_publishable_x', 'NEXT_PUBLIC_API_BASE_URL': 'https://api.tonyai.io/api/v1'}
        self.assertEqual({k: options['env'][k] for k in public}, public)
        self.assertEqual(len(checked), 1)
        self.assertEqual([scan[1:] for scan in scanned], [(public, QA_PROJECT)])

    def test_the_real_key_check_accepts_the_production_origins(self):
        import check_browser_key
        def request(url, key=None):
            return (401, b'') if 'invalid' in key else (200, json.dumps({'disable_signup': True, 'saml_enabled': False,
                'external': {'email': True, 'anonymous_users': False, 'phone': False}}).encode())
        with patch.object(check_browser_key, 'request', request):
            seen = self.build()[2][0]
            check_browser_key.check_inputs(seen)
            with self.assertRaises(SafeFailure):
                check_browser_key.check_inputs({**seen, 'API_ORIGIN': 'https://api.qa.tonyai.io'})

    def test_a_reused_or_leaking_image_is_refused_and_the_container_removed(self):
        for digest in (QA_WEB, API, 'latest'):
            with self.subTest(digest), self.assertRaisesRegex(SafeFailure, 'no new immutable image'):
                self.build(digest)
        def leak(*_):
            raise SafeFailure('QA settings in production assets.')
        with self.assertRaisesRegex(SafeFailure, 'QA settings'):
            self.build(scan=leak)
        self.assertEqual(self.calls[-1][0], ['docker', 'rm', 'container'])

    def test_the_container_is_removed_when_the_copy_fails(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.build(copy_fails=True)
        self.assertEqual(self.calls[-1][0], ['docker', 'rm', 'container'])


class BindingTests(unittest.TestCase):
    def release(self, **changes):
        return {**qa.live_release_fields(FOUNDATION, live_app('api'), record(), SHA, 'p7-1', PROJECT), **changes}

    def test_record_is_bound_to_commit_target_and_images(self):
        self.assertEqual(prod.bind(FOUNDATION, self.release(), record(), read_git), record())
        for change in (dict(environment='staging'), dict(supabase_project_ref=QA_PROJECT), dict(web_digest=QA_WEB),
                       dict(web_origin='https://qa.tonyai.io'), dict(registry='tonyaiacr.azurecr.io'), dict(migrations=[])):
            with self.subTest(change), self.assertRaisesRegex(SafeFailure, 'release record differs'):
                prod.bind(FOUNDATION, self.release(), record(**change), read_git)

    def test_the_bundle_is_the_release_commits_own_and_only_for_a_bound_record(self):
        seen = []
        inputs = {'foundation': FOUNDATION, 'release': self.release()}
        with patch.object(qa, 'git_bytes', read_git), patch.object(prod, 'migration_sources', lambda root, sha: (['m'], b'l')), \
                patch.object(prod, 'write_bundle', lambda *args: seen.append(args)):
            with patch.object(prod, 'bind', lambda f, r, c, real=prod.bind: real(f, r, c, read_git)):
                self.assertEqual(prod.migration_bundle('root', inputs, record(), 'out'), 'tonyaiprodacr99.azurecr.io/tonyai/api@' + API)
                with self.assertRaisesRegex(SafeFailure, 'release record differs'):
                    prod.migration_bundle('root', inputs, record(supabase_project_ref=QA_PROJECT), 'out')
        self.assertEqual(seen, [('root', SHA, 'out', ['m'], b'l')])

    def test_migration_uses_the_production_bundle_and_owner_secret(self):
        operations, seen = [], {}
        url = ('postgresql://postgres.' + PROJECT + ':pw@aws-0-eu-north-1.pooler.supabase.com:5432/postgres'
               '?sslmode=require&sslaccept=strict&sslcert=/app/infra/certs/prod-ca-2021.crt')
        def runner(image, bundle, engine, adjusted, operation, env=None, **limit):
            operations.append((image, operation))
            self.assertEqual(limit, {'approved': ['20260102000000_b']} if operation == 'migrate' else {})
            return {'status': 'MIGRATIONS_CURRENT', 'applied_count': 1, 'platform_default_findings': 0}
        inputs = {'foundation': FOUNDATION, 'release': self.release()}
        with tempfile.TemporaryDirectory() as work, patch.object(qa, 'copy_engine'), \
                patch.object(prod, 'bind') as bound, patch.object(prod, 'migration_sources', return_value=([], b'')), \
                patch.object(prod, 'write_bundle'):
            qa.migrate(inputs, record(), 'e' * 32, work, bundle_source=prod.migration_bundle, runner=runner, approved=['20260102000000_b'],
                       read_secret=lambda *args: seen.update(secret=args) or url, inspect=lambda image: {},
                       pull=lambda ref: None, engine_source=lambda path: path)
        bound.assert_called_once()
        self.assertEqual(seen['secret'], ('tonyaiprodkv99', 'direct-url', 'e' * 32))
        self.assertEqual(operations, [('tonyaiprodacr99.azurecr.io/tonyai/api@' + API, name)
                                      for name in ('bucket-preflight', 'migrate', 'owner-check')])


class CapabilityTests(unittest.TestCase):
    ON = {'ENABLED_CAPABILITIES': {'value': 'natural_gas_v31'}}

    @staticmethod
    def reads(*holding):
        def read(*args):
            sha, marker = args[4], args[6]
            return marker.encode() + b'\0' if sha in holding else b''
        return read

    def test_both_releases_read_what_a_run_turns_on(self):
        prod.check_capabilities(SHA, LIVE, {}, self.ON, self.reads(SHA, LIVE))
        with self.assertRaisesRegex(SafeFailure, 'production serves .* cannot read what natural_gas_v31'):
            prod.check_capabilities(SHA, LIVE, {}, self.ON, self.reads(SHA))
        with self.assertRaisesRegex(SafeFailure, 'to deploy .* cannot read what natural_gas_v31'):
            prod.check_capabilities(SHA, LIVE, {}, self.ON, self.reads(LIVE))

    def test_a_revert_is_refused_while_the_capability_is_or_was_live(self):
        for wanted in (self.ON, {}):
            with self.subTest(wanted=wanted), self.assertRaisesRegex(SafeFailure, 'to deploy'):
                prod.check_capabilities(SHA, LIVE, self.ON, wanted, self.reads(LIVE))
        prod.check_capabilities(SHA, LIVE, self.ON, self.ON, self.reads(SHA))
        prod.check_capabilities(SHA, LIVE, self.ON, {}, self.reads(SHA))

    def test_nothing_enabled_asks_nothing(self):
        prod.check_capabilities(SHA, LIVE, {}, {}, self.reads())


class RolloutTests(unittest.TestCase):
    def rollout(self, azure, forward_only=None, rid='p7-1'):
        urls, logs = [], []
        def fetch(url):
            urls.append(url)
            return 401 if url.endswith('/synthetic') else 200
        arm = qa.Arm(FOUNDATION)
        try:
            qa.rollout(FOUNDATION, record(), SHA, rid, azure, azure.patch, arm.owns, sleep=lambda _: None,
                       fetch=fetch, log=logs.append, forward_only=forward_only)
        finally:
            self.urls, self.logs = urls, logs

    def test_moves_both_production_apps_and_smokes_the_public_hosts(self):
        azure = FakeAzure()
        self.rollout(azure)
        self.assertEqual(azure.patches, [('api', API), ('web', WEB)])
        self.assertEqual({app['tags']['source'] for app in azure.apps.values()}, {SHA})
        self.assertEqual({url.split('/')[2] for url in self.urls}, {'api.tonyai.io', 'app.tonyai.io'})

    def test_a_failed_web_restores_both_images(self):
        azure = FakeAzure(fail=('web',))
        with self.assertRaisesRegex(SafeFailure, 'was rolled back'):
            self.rollout(azure)
        self.assertEqual(azure.patches[2:], [('web', OLD['web']), ('api', OLD['api'])])

    def test_a_forward_only_failure_names_production_and_restores_nothing(self):
        azure = FakeAzure(fail=('api',))
        with self.assertRaisesRegex(SafeFailure, 'Production is down until the Deploy Production workflow is re-run'):
            self.rollout(azure, lambda before: ['20260102000000_b'])
        self.assertEqual(len(azure.patches), 1)

    def test_after_an_unrestored_failure_the_same_release_can_be_deployed_again(self):
        azure = FakeAzure(fail=('api',))
        with self.assertRaises(SafeFailure):
            self.rollout(azure, lambda before: ['20260102000000_b'])
        self.assertEqual((azure.apps['api']['tags']['source'], azure.apps['web']['tags']['source']), (SHA, LIVE))
        self.assertEqual(prod.check_live(FOUNDATION, tested(), PROJECT, 'e' * 32, 'p8-1', azure, LIVE, git), LIVE)
        azure.fail = ()
        self.rollout(azure, rid='p8-1')
        self.assertEqual({app['tags']['source'] for app in azure.apps.values()}, {SHA})

    def test_qa_keeps_its_own_wording(self):
        self.assertEqual(qa.lane({'environment': 'staging'}), ('QA', 'QA deploy'))

    def test_a_qa_app_is_never_a_production_target(self):
        arm = qa.Arm(FOUNDATION, call=lambda argv: self.fail('no Azure call'))
        with self.assertRaisesRegex(SafeFailure, 'outside the Production target'):
            arm('containerapp', 'show', '--subscription', SUB, '-g', 'tonyai-qatmp-apps', '-n', 'tonyaiqt-staging-api')


class CommandTests(unittest.TestCase):
    def main(self, argv, env=None):
        with patch('builtins.print'):
            prod.main(argv, {**ENV, **APPROVED, **(env or {})})

    def files(self, work, release=None):
        for name, data in (('qa.json', tested()), ('production.json', release)):
            if data:
                (Path(work) / name).write_text(json.dumps(data))
        return ['--qa', work + '/qa.json', '--release', work + '/production.json']

    def test_prepare_checks_the_environment_first_and_reports_the_run(self):
        order = []
        with tempfile.TemporaryDirectory() as work:
            path, output, summary = (Path(work) / n for n in ('candidate.json', 'out', 'summary'))
            path.write_text(json.dumps(tested()))
            with patch.object(prod, 'verify_environment', lambda: order.append('environment')), \
                    patch.object(prod, 'latest_qa_run', lambda: order.append('latest') or '1010'), \
                    patch.object(prod, 'last_production_source', lambda: (LIVE, True, LIVE)), \
                    patch.object(prod, 'unfinished_production_sources', lambda: []), \
                    patch.object(prod, 'settings_at', lambda sha, **target: SETTINGS), \
                    patch.object(prod, 'check_candidate', lambda c: SHA), patch.object(prod, 'describe', lambda *a, **k: ['text']), \
                    patch.object(qa, 'fetch_candidate', lambda run_id, out: order.append(run_id) or path), \
                    patch.object(qa, 'Arm', side_effect=AssertionError('no Azure before approval')):
                self.main(['prepare'], {'GITHUB_OUTPUT': str(output), 'GITHUB_STEP_SUMMARY': str(summary)})
                self.main(['prepare', '--run-id', '55'], {'GITHUB_STEP_SUMMARY': str(summary)})
            self.assertEqual(order, ['environment', 'latest', '1010', 'environment', '55'])
            self.assertEqual(output.read_text(), 'run_id=1010\nsource_sha=' + SHA + '\napi_digest=' + API + '\ndescribed=' + LIVE + '\ndescribed_settings=' + LIVE + '\n')
            self.assertEqual(summary.read_text(), 'text\ntext\n')

    def test_every_step_after_approval_refuses_another_release(self):
        for operation in ('auth-policy', 'check', 'images', 'migrate', 'rollout'):
            with self.subTest(operation), tempfile.TemporaryDirectory() as work, patch.object(prod, 'check_candidate', lambda c: SHA), \
                    patch.object(prod, 'auth_policy_at', side_effect=AssertionError('unapproved policy lookup')), \
                    patch.object(qa, 'Arm', side_effect=AssertionError('unapproved Azure access')), \
                    self.assertRaisesRegex(SafeFailure, 'after it was described'):
                self.main([operation, *self.files(work, record())], {'APPROVED_API_DIGEST': OLD['api']})

    def test_auth_policy_check_and_migrate_do_their_work(self):
        env = {'SUPABASE_PROJECT_REF': PROJECT, 'DIRECT_URL_SECRET_VERSION': 'e' * 32, 'PRODUCTION_AUTH_POLICY_DIGEST': 'old'}
        pending = prod.pending_migrations
        with tempfile.TemporaryDirectory() as work, patch.object(prod, 'check_candidate', lambda c: SHA), \
                patch.object(prod, 'pending_migrations', lambda c, live: pending(c, live, read_git)), \
                patch.object(prod, 'auth_policy_at', lambda sha: 'new'), patch.object(prod, 'bind') as bound, \
                patch.object(qa, 'show', lambda f, kind, read: live_app(kind)), \
                patch.object(prod, 'check_live', return_value=LIVE) as live, patch.object(prod, 'check_settings') as compared, \
                patch.object(prod, 'settings_at', return_value={'api': 'state'}), patch.object(prod.settings, 'flat', lambda state: {}), \
                patch.object(prod, 'check_capabilities') as readable, \
                patch.object(qa, 'migrate', return_value=({'status': 'x', 'applied_count': 1}, {'platform_default_findings': 0})) as migrate:
            files = self.files(work, record())
            with self.assertRaisesRegex(SafeFailure, 'PRODUCTION_AUTH_POLICY_DIGEST'):
                self.main(['auth-policy', *files], env)
            self.main(['auth-policy', *files], {**env, 'PRODUCTION_AUTH_POLICY_DIGEST': 'new'})
            self.main(['check', *files], env)
            self.main(['migrate', *files], env)
            bound.assert_called_once()
            # Only what the summary listed: nothing when it said production already runs this commit.
            self.assertEqual(migrate.call_args.kwargs.get('approved'), ['20260102000000_b'])
            self.main(['migrate', *files], {**env, 'DESCRIBED_SOURCE': SHA})
            self.assertEqual(migrate.call_args.kwargs.get('approved'), [])
        live.assert_called_once()
        compared.assert_called_once()
        readable.assert_called_once()
        self.assertEqual(readable.call_args.args[:2], (SHA, LIVE))
        self.assertEqual(live.call_args.args[:5], (FOUNDATION, tested(), PROJECT, 'e' * 32, 'p7-1'))
        self.assertEqual(live.call_args.args[6], LIVE)
        self.assertEqual(migrate.call_args.args[1:3], (record(), 'e' * 32))
        self.assertIs(migrate.call_args.kwargs['bundle_source'], prod.migration_bundle)

    def test_check_github_checks_main_and_the_environment(self):
        with patch.object(qa, 'verify_main_ruleset') as main, patch.object(prod, 'check_approvers') as approval:
            self.main(['check-github'])
        main.assert_called_once()
        approval.assert_called_once()

    def test_images_writes_the_record_once(self):
        with tempfile.TemporaryDirectory() as work:
            argv = ['images', *self.files(work)]
            with patch.object(prod, 'check_candidate', lambda c: SHA), patch.object(prod, 'import_api', lambda *a: API), \
                    patch.object(prod, 'build_web', lambda *a: WEB):
                self.main(argv, {'SUPABASE_PROJECT_REF': PROJECT})
                self.assertEqual(json.loads((Path(work) / 'production.json').read_text()), record())
                with self.assertRaises(FileExistsError):
                    self.main(argv, {'SUPABASE_PROJECT_REF': PROJECT})

    def test_migrate_and_rollout_refuse_a_record_of_another_release(self):
        for change in (dict(source_sha=LIVE), dict(api_digest=OLD['api'])):
            for operation in ('migrate', 'rollout'):
                with self.subTest((operation, change)), tempfile.TemporaryDirectory() as work, \
                        patch.object(prod, 'check_candidate', lambda c: SHA), \
                        patch.object(qa, 'show', side_effect=AssertionError('unapproved app lookup')), \
                        patch.object(qa, 'migrate', side_effect=AssertionError), patch.object(qa, 'rollout', side_effect=AssertionError), \
                        self.assertRaisesRegex(SafeFailure, 'not the QA release that was approved'):
                    self.main([operation, *self.files(work, record(**change))], {'SUPABASE_PROJECT_REF': PROJECT})

    def test_rollout_binds_the_record_and_passes_forward_only_migrations(self):
        seen = {}
        def rollout(foundation, candidate, sha, rid, read, patch_app, owns, shield, forward_only, desired):
            seen.update(target=foundation['resource_group'], sha=sha, rid=rid, shield=shield,
                        crossed=forward_only({k: live_app(k) for k in ('api', 'web')}))
        with tempfile.TemporaryDirectory() as work, patch.object(prod, 'check_candidate', lambda c: SHA), \
                patch.object(qa, 'show', lambda f, kind, read: live_app(kind)), patch.object(prod, 'bind') as bound, \
                patch.object(prod.signal, 'signal') as handler, patch.object(qa, 'rollout', rollout), patch.object(prod, 'settings_at'), patch.object(prod, 'check_settings'), \
                patch.object(qa, 'forward_only_added', lambda c, live: [live]), \
                patch.object(prod, 'live_source', side_effect=[LIVE, SafeFailure('unrelated')]):
            self.main(['rollout', *self.files(work, record())], {'SUPABASE_PROJECT_REF': PROJECT})
            self.assertEqual(seen['crossed'], [LIVE])
            self.main(['rollout', *self.files(work, record())], {'SUPABASE_PROJECT_REF': PROJECT})
        self.assertEqual(bound.call_count, 2)
        self.assertEqual(seen, {'target': 'tonyai-prod-apps', 'sha': SHA, 'rid': 'p7-1', 'shield': qa.shield_signals,
                                'crossed': ['(live source unknown)']})
        handler.assert_called_with(prod.signal.SIGTERM, qa.interrupted)


if __name__ == '__main__':
    unittest.main()
