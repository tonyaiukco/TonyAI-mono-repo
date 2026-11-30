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
        # The staging lane is retired (D-20261130-05), but the `staging` environment
        # and its Azure federation outlive it until the owner removes them: only the
        # paused qa-candidate job may name it, and no new job may request a token.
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
        self.assertEqual(staging, {('qa-candidate.yml', 'candidate')})
        self.assertEqual(oidc, {('deploy-qa.yml', 'deploy'), ('rollback-qa.yml', 'rollback'), ('qa-candidate.yml', 'candidate')})

    def test_guard_changes_trigger_infra_and_integration_can_be_dispatched(self):
        doc = workflow('infra.yml')
        for event in ('push', 'pull_request'):
            self.assertIn('scripts/rls-probes.mjs', doc['on'][event]['paths'])
        self.assertIn('workflow_dispatch', workflow('integration.yml')['on'])
