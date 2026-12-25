"""Parse real workflow YAML and pin the pre-authentication release boundary."""
from pathlib import Path
import unittest
import json
import yaml

ROOT = Path(__file__).resolve().parents[2]


def workflow(name):
    # BaseLoader preserves GitHub's YAML 1.2 `on` key and scalar strings.
    return yaml.load((ROOT / '.github/workflows' / name).read_text(), Loader=yaml.BaseLoader)


class WorkflowTests(unittest.TestCase):
    def test_qa_deploy_reaches_oidc_only_from_main_and_waits_for_ci_before_changes(self):
        doc = workflow('deploy-qa.yml')
        self.assertEqual(set(doc['on']), {'push', 'workflow_dispatch'})
        self.assertEqual(doc['on']['push'], {'branches': ['main']})
        self.assertEqual(doc['permissions'], {'contents': 'read'})
        self.assertEqual(doc['concurrency'], {'group': 'qa-deploy', 'cancel-in-progress': 'false'})
        self.assertEqual(set(doc['jobs']), {'deploy'})
        job = doc['jobs']['deploy']
        condition = ' '.join(job['if'].split())
        for clause in ("github.repository == 'tonyaiukco/TonyAI-mono-repo'",
                       "github.ref == 'refs/heads/main'",
                       "(github.event_name == 'push' || github.event_name == 'workflow_dispatch')"):
            self.assertIn(clause, condition)
        self.assertNotIn('||', condition.replace("(github.event_name == 'push' || github.event_name == 'workflow_dispatch')", ''))
        self.assertEqual(job.get('environment'), 'qa')
        self.assertEqual(job['runs-on'], 'ubuntu-latest')
        self.assertEqual(job['permissions'], {'contents': 'read', 'actions': 'read', 'id-token': 'write'})
        self.assertFalse(any('secrets.' in value for value in job['env'].values()))
        self.assertEqual(job['env']['SOURCE_SHA'], '${{ github.sha }}')
        steps = job['steps']
        checkout = steps[0]
        self.assertTrue(checkout['uses'].startswith('actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09'))
        self.assertEqual(checkout['with']['persist-credentials'], 'false')
        self.assertEqual(checkout['with']['ref'], '${{ github.sha }}')
        for step in steps:
            self.assertNotIn('${{', step.get('run', ''))
            self.assertNotIn('az extension', step.get('run', ''))
            if step.get('uses', '').startswith('actions/checkout@'):
                self.assertEqual(step['with']['persist-credentials'], 'false')
        index = {key: next(i for i, s in enumerate(steps) if predicate(s)) for key, predicate in {
            'head': lambda s: s.get('id') == 'head', 'plan': lambda s: s.get('id') == 'plan',
            'build': lambda s: 'build-images.sh' in s.get('run', ''), 'ci': lambda s: s.get('id') == 'ci',
            'migrate': lambda s: 'qa_autodeploy.py migrate' in s.get('run', ''),
            'rollout': lambda s: 'qa_autodeploy.py rollout' in s.get('run', '')}.items()}
        self.assertEqual(steps[index['head']]['run'], 'python3 infra/scripts/qa_autodeploy.py head --sha "$SOURCE_SHA"')
        self.assertEqual(steps[index['ci']]['run'], 'python3 infra/scripts/qa_autodeploy.py wait-ci --sha "$SOURCE_SHA"')
        self.assertEqual(steps[index['ci']]['env'], {'GH_TOKEN': '${{ github.token }}'})
        self.assertEqual(steps[index['build']]['env'], {'BUILD_CACHE': "${{ github.event_name == 'push' && 'registry' || '' }}"})
        self.assertEqual(list(index.values()), sorted(index.values()))
        login = [i for i, s in enumerate(steps) if s.get('uses', '').startswith('azure/login@')]
        self.assertEqual(len(login), 2)
        self.assertTrue(index['head'] < login[0] < index['plan'] and index['ci'] < login[1] < index['migrate'])
        for i in login:
            self.assertEqual(steps[i]['uses'], 'azure/login@7184910d9eb2b1c5e48f7073824a90609bb9b6d6')
        # Gates: head -> login/plan; plan -> buildx/build/CI wait; CI (re-checked head) -> everything that changes QA.
        # pre-g5-security-hardening: the owner-applied Auth policy, after head and before any login.
        policies = [i for i, s in enumerate(steps) if 'qa_autodeploy.py auth-policy' in s.get('run', '')]
        self.assertEqual(len(policies), 1, 'the auth-policy gate must run exactly once')
        policy = policies[0]
        self.assertTrue(index['head'] < policy < login[0])
        self.assertEqual(steps[policy]['run'], 'python3 infra/scripts/qa_autodeploy.py auth-policy')
        self.assertEqual(steps[policy]['env'], {'QA_AUTH_POLICY_DIGEST': '${{ vars.QA_AUTH_POLICY_DIGEST }}'})
        expected = {i: "steps.head.outputs.current == 'true'" for i in (policy, login[0], index['plan'])}
        expected.update({i: "steps.plan.outputs.deploy == 'true'" for i in range(index['plan'] + 1, index['ci'] + 1)})
        expected.update({i: "steps.ci.outputs.current == 'true'" for i in range(index['ci'] + 1, len(steps))})
        for i, condition in expected.items():
            self.assertEqual(steps[i].get('if'), condition, steps[i].get('name') or steps[i].get('uses'))
        # The owner secret version is visible only to the step that reads the secret.
        self.assertNotIn('DIRECT_URL_SECRET_VERSION', job['env'])
        holders = [s for s in steps if 'DIRECT_URL_SECRET_VERSION' in s.get('env', {})]
        self.assertEqual(len(holders), 1)
        self.assertIn('qa_autodeploy.py migrate', holders[0]['run'])

    def test_qa_rollback_is_owner_dispatched_from_main_and_checks_the_candidate_before_oidc(self):
        doc = workflow('rollback-qa.yml')
        self.assertEqual(set(doc['on']), {'workflow_dispatch'})
        inputs = doc['on']['workflow_dispatch']['inputs']
        self.assertEqual(set(inputs), {'candidate_run_id', 'mode'})
        self.assertEqual(inputs['mode']['type'], 'choice')
        self.assertEqual(inputs['mode']['options'], ['candidate', 'same-image'])
        self.assertEqual(doc['permissions'], {'contents': 'read'})
        # Same group as deploy-qa.yml: a rollback and a deploy never overlap.
        self.assertEqual(doc['concurrency'], {'group': 'qa-deploy', 'cancel-in-progress': 'false'})
        self.assertEqual(set(doc['jobs']), {'rollback'})
        job = doc['jobs']['rollback']
        condition = ' '.join(job['if'].split())
        self.assertEqual(condition, "github.repository == 'tonyaiukco/TonyAI-mono-repo' && "
                                    "github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch'")
        self.assertEqual(job.get('environment'), 'qa')
        self.assertEqual(job['permissions'], {'contents': 'read', 'actions': 'read', 'id-token': 'write'})
        self.assertFalse(any('secrets.' in value for value in job['env'].values()))
        self.assertNotIn('DIRECT_URL_SECRET_VERSION', json.dumps(doc))
        # Dispatch inputs reach the scripts only through env, where they are validated.
        self.assertEqual(job['env']['CANDIDATE_RUN_ID'], '${{ inputs.candidate_run_id }}')
        self.assertEqual(job['env']['MODE'], '${{ inputs.mode }}')
        steps = job['steps']
        checkout = steps[0]
        self.assertTrue(checkout['uses'].startswith('actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09'))
        self.assertEqual(checkout['with'], {'ref': '${{ github.sha }}', 'fetch-depth': '0', 'persist-credentials': 'false'})
        for step in steps:
            self.assertNotIn('${{', step.get('run', ''))
            self.assertFalse(step.get('uses', '').startswith('actions/download-artifact'))
            if step.get('uses', '').startswith('actions/checkout@'):
                self.assertEqual(step['with']['persist-credentials'], 'false')
        runs = [s.get('run', '') for s in steps]
        fetch = next(i for i, r in enumerate(runs) if 'qa_autodeploy.py fetch-candidate' in r)
        login = [i for i, s in enumerate(steps) if s.get('uses', '').startswith('azure/login@')]
        change = next(i for i, r in enumerate(runs) if 'qa_autodeploy.py rollback' in r)
        self.assertEqual(len(login), 1)
        self.assertTrue(fetch < login[0] < change)
        self.assertEqual(steps[login[0]]['uses'], 'azure/login@7184910d9eb2b1c5e48f7073824a90609bb9b6d6')
        self.assertEqual(steps[fetch]['env'], {'GH_TOKEN': '${{ github.token }}'})
        self.assertEqual(runs[change], 'python3 infra/scripts/qa_autodeploy.py rollback '
                                       '--candidate "$RUNNER_TEMP/target/candidate.json" --mode "$MODE"')
        # Only deploy-qa.yml migrates or builds; a rollback serves existing images.
        for forbidden in ('migrate', 'build-images.sh', 'rollout'):
            self.assertFalse(any(forbidden in r for r in runs), forbidden)

    def test_production_deploys_only_by_hand_from_main_after_approval(self):
        doc = workflow('deploy-production.yml')
        self.assertEqual(set(doc['on']), {'workflow_dispatch'})
        self.assertEqual(set(doc['on']['workflow_dispatch']['inputs']), {'qa_run_id'})
        self.assertEqual(doc['permissions'], {'contents': 'read'})
        self.assertEqual(doc['concurrency'], {'group': 'production-deploy', 'cancel-in-progress': 'false'})
        self.assertEqual(set(doc['jobs']), {'prepare', 'deploy'})
        prepare, deploy = doc['jobs']['prepare'], doc['jobs']['deploy']
        for job in (prepare, deploy):
            self.assertEqual(' '.join(job['if'].split()), "github.repository == 'tonyaiukco/TonyAI-mono-repo' && "
                             "github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch'")
            self.assertEqual(job['runs-on'], 'ubuntu-latest')
            self.assertTrue(job['steps'][0]['uses'].startswith('actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09'))
            self.assertEqual(job['steps'][0]['with'], {'ref': '${{ github.sha }}', 'fetch-depth': '0', 'persist-credentials': 'false'})
            for step in job['steps']:
                # Inputs and variables reach the scripts only through env.
                self.assertNotIn('${{', step.get('run', ''))
                self.assertNotIn('if', step)
                self.assertNotIn('continue-on-error', step)
        # No password anywhere, and nothing of QA's Azure environment.
        self.assertNotIn('secrets.', json.dumps(doc))
        self.assertNotIn('vars.QA_', json.dumps(doc))
        # Before approval: no environment, no variable, no token for Azure.
        self.assertNotIn('environment', prepare)
        self.assertEqual(prepare['permissions'], {'contents': 'read', 'actions': 'read'})
        self.assertNotIn('vars.', json.dumps(prepare))
        self.assertFalse(any(step.get('uses', '').startswith('azure/') for step in prepare['steps']))
        self.assertEqual(prepare['outputs'], {name: '${{ steps.release.outputs.' + name + ' }}'
                                              for name in ('run_id', 'source_sha', 'api_digest', 'described', 'described_settings')})
        self.assertEqual([s.get('run') for s in prepare['steps']][1:],
                         ['python3 infra/scripts/production_deploy.py prepare --run-id "$QA_RUN_ID"'])
        # After approval: exactly the run that was described.
        self.assertEqual(deploy.get('needs'), 'prepare')
        self.assertEqual(deploy.get('environment'), {'name': 'production', 'url': 'https://app.tonyai.io'})
        self.assertEqual(deploy['permissions'], {'contents': 'read', 'actions': 'read', 'id-token': 'write'})
        for name, output in {'QA_RUN_ID': 'run_id', 'APPROVED_SOURCE': 'source_sha', 'APPROVED_API_DIGEST': 'api_digest',
                             'DESCRIBED_SOURCE': 'described', 'DESCRIBED_SETTINGS': 'described_settings'}.items():
            self.assertEqual(deploy['env'][name], '${{ needs.prepare.outputs.' + output + ' }}')
        steps = deploy['steps']
        order = ['fetch-candidate', 'auth-policy', 'azure/login@', 'production_deploy.py check', 'setup-buildx',
                 'production_deploy.py images', 'azure/login@', 'production_deploy.py migrate',
                 'azure/login@', 'production_deploy.py rollout', 'upload-artifact']
        self.assertEqual(len(steps), len(order) + 1)
        for step, expected in zip(steps[1:], order):
            self.assertIn(expected, step.get('uses', '') + step.get('run', ''))
        for step in steps:
            if step.get('uses', '').startswith('azure/login@'):
                self.assertEqual(step['uses'], 'azure/login@7184910d9eb2b1c5e48f7073824a90609bb9b6d6')
        # Later sign-ins must drop the cached token, or they are not fresh.
        self.assertEqual([step.get('env') for step in steps if step.get('uses', '').startswith('azure/login@')],
                         [None, {'AZURE_LOGIN_PRE_CLEANUP': 'true'}, {'AZURE_LOGIN_PRE_CLEANUP': 'true'}])
        # Time to restore after the 35-minute forward budget, inside the job's own limit.
        limits = [int(step.get('timeout-minutes', 0)) for step in steps]
        self.assertGreaterEqual(limits[-2], 110)
        self.assertLess(sum(limits), int(deploy['timeout-minutes']))
        self.assertNotIn('DIRECT_URL_SECRET_VERSION', deploy['env'])
        holders = [s['run'].split()[2] for s in steps if 'DIRECT_URL_SECRET_VERSION' in s.get('env', {})]
        self.assertEqual(holders, ['check', 'migrate'])
        self.assertEqual(steps[-1]['with']['name'], 'production-release-${{ github.run_number }}-${{ github.run_attempt }}')

    def test_only_the_production_workflow_may_use_the_production_environment(self):
        users = set()
        for path in [*(ROOT / '.github/workflows').glob('*.yml'), *(ROOT / '.github/workflows').glob('*.yaml')]:
            for name, job in (workflow(path.name).get('jobs') or {}).items():
                environment = job.get('environment')
                if (environment.get('name') if isinstance(environment, dict) else environment) == 'production':
                    users.add((path.name, name))
        self.assertEqual(users, {('deploy-production.yml', 'deploy')})

    def test_only_the_qa_deploy_workflow_may_use_the_qa_environment(self):
        users = set()
        for path in [*(ROOT / '.github/workflows').glob('*.yml'), *(ROOT / '.github/workflows').glob('*.yaml')]:
            for name, job in (workflow(path.name).get('jobs') or {}).items():
                environment = job.get('environment')
                self.assertNotIn('${{', json.dumps(environment), (path.name, name))
                if (environment.get('name') if isinstance(environment, dict) else environment) == 'qa':
                    users.add((path.name, name))
        self.assertEqual(users, {('deploy-qa.yml', 'deploy'), ('rollback-qa.yml', 'rollback')})

    def test_staging_environment_and_oidc_tokens_stay_with_the_known_jobs(self):
        # The staging lane (D-20261130-05) and the self-hosted route that last named
        # the `staging` environment (D-20261210-03) are retired: no job may name it,
        # and no new job may request a token.
        staging, oidc = set(), set()
        for path in [*(ROOT / '.github/workflows').glob('*.yml'), *(ROOT / '.github/workflows').glob('*.yaml')]:
            doc = workflow(path.name)
            for name, job in (doc.get('jobs') or {}).items():
                environment = job.get('environment')
                if (environment.get('name') if isinstance(environment, dict) else environment) == 'staging':
                    staging.add((path.name, name))
                permissions = job['permissions'] if 'permissions' in job else doc.get('permissions')
                if permissions == 'write-all' or (isinstance(permissions, dict) and permissions.get('id-token') == 'write'):
                    oidc.add((path.name, name))
        self.assertEqual(staging, set())
        self.assertEqual(oidc, {('deploy-qa.yml', 'deploy'), ('rollback-qa.yml', 'rollback'),
                                ('deploy-production.yml', 'deploy')})

    def test_guard_changes_trigger_infra_and_integration_can_be_dispatched(self):
        doc = workflow('infra.yml')
        for event in ('push', 'pull_request'):
            self.assertIn('scripts/rls-probes.mjs', doc['on'][event]['paths'])
        self.assertIn('workflow_dispatch', workflow('integration.yml')['on'])
