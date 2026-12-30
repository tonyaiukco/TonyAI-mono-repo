"""CI parallelism must preserve complete mutation and actual-image gates."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'infra/scripts'))
import ci_ubuntu_mirror as mirror


def workflow(name):
    return yaml.load((ROOT / '.github/workflows' / name).read_text(), Loader=yaml.BaseLoader)


class WorkflowGateTests(unittest.TestCase):
    shards = {f'mutations_{n}': str(n) for n in range(1, 5)}

    def test_required_gate_rejects_every_partial_result(self):
        job = workflow('infra.yml')['jobs']['infra']
        self.assertEqual(job['if'], '${{ always() }}')
        results = {key: {'result': 'success'} for key in ('validation', 'baseline')}
        for key, number in self.shards.items():
            results[key] = {'result': 'success', 'outputs': {'shard': number}}
        self.assertCountEqual(job['needs'], results)
        step, = job['steps']
        self.assertEqual(step['env'], {'RESULTS': '${{ toJSON(needs) }}'})
        command = step['run']
        self.check_gate(command, results, True)
        self.check_gate(command, {**results, 'extra': {'result': 'success'}}, False)
        for key in results:
            with self.subTest(job=key):
                self.check_gate(command, {k: v for k, v in results.items() if k != key}, False)
                for value in ('failure', 'cancelled', 'skipped'):
                    self.check_gate(command, {**results, key: {**results[key], 'result': value}}, False)
                if key in self.shards:
                    for output in ({}, {'shard': '2' if key == 'mutations_1' else '1'}):
                        self.check_gate(command, {**results, key: {'result': 'success', 'outputs': output}}, False)

    def test_shard_commands_are_distinct_and_report_success_only_after_completion(self):
        jobs = workflow('infra.yml')['jobs']
        self.assertNotIn('needs', jobs['baseline'])
        self.assertNotIn('needs', jobs['validation'])
        baseline = jobs['baseline']['steps']
        self.assertEqual(baseline[-1]['run'], 'python3 infra/tests/check_mutations.py --baseline-only')
        for key, number in self.shards.items():
            job = jobs[key]
            self.assertEqual(job['needs'], 'baseline')
            self.assertEqual(job['outputs'], {'shard': '${{ steps.regression.outputs.shard }}'})
            self.assertEqual(job['steps'][:-1], baseline[:-1])
            step = job['steps'][-1]
            self.assertEqual(step['id'], 'regression')
            self.assertEqual(step['shell'], 'bash')
            # Exercise the workflow's actual shell expansion without running the suite recursively.
            command = 'python3() { echo "$@"; return "$STATUS"; }\n' + step['run']
            for status in (0, 1):
                with self.subTest(key=key, status=status), tempfile.TemporaryDirectory() as work:
                    output = Path(work) / 'outputs'
                    run = subprocess.run(['bash', '-eo', 'pipefail', '-c', command], capture_output=True, text=True,
                        env={**os.environ, 'GITHUB_JOB': key, 'GITHUB_OUTPUT': str(output), 'STATUS': str(status)})
                    self.assertEqual(run.returncode, status, run.stderr)
                    self.assertEqual(run.stdout.strip(), 'infra/tests/check_mutations.py --shard ' + number)
                    if status:
                        self.assertFalse(output.exists())
                    else:
                        self.assertEqual(output.read_text(), f'shard={number}\n')

    def test_infra_gate_is_complete_and_the_selfhost_route_is_retired(self):
        # The self-hosted Supabase route was retired (D-20261210-03): its
        # dispatch-only workflows are gone and no active gate names it.
        self.assertEqual({path.name for path in (ROOT / '.github/workflows').iterdir()},
                         {'ci.yml', 'deploy-production.yml', 'deploy-qa.yml', 'e2e.yml', 'infra.yml', 'integration.yml',
                          'rollback-qa.yml'})
        active = workflow('infra.yml')
        self.assertEqual(set(active['jobs']), {'validation', 'baseline', 'infra', *self.shards})
        for event in ('pull_request', 'push'):
            self.assertIn('infra/**', active['on'][event]['paths'])
            self.assertIn('.github/workflows/**', active['on'][event]['paths'])
        for job in active['jobs'].values():
            self.assertNotIn('continue-on-error', job)
            for step in job['steps']:
                self.assertNotIn('continue-on-error', step)
                self.assertNotIn('if', step)
        validation = active['jobs']['validation']['steps']
        self.assertTrue(any(step.get('uses', '').startswith('hashicorp/setup-terraform@') for step in validation))
        commands = '\n'.join(step.get('run', '') for step in validation)
        self.assertNotIn('unittest discover -s infra/tests', commands)
        self.assertNotIn('check_mutations.py', commands)
        for command in (
                        'python3 infra/scripts/check_terraform_policy.py',
                        'terraform fmt -check -recursive infra/terraform',
                        'for root in foundation application; do',
                        'terraform -chdir="infra/terraform/$root" init -backend=false -input=false -lockfile=readonly',
                        'terraform -chdir="infra/terraform/$root" validate -no-color',
                        'terraform -chdir="infra/terraform/$root" test -no-color',
                        'python3 infra/tests/check_hosted_terraform.py',
                        'python3 infra/tests/check_runtime_terraform_mutations.py',
                        'python3 infra/tests/check_grant_mutations.py', 'python3 infra/tests/check_docker_context.py'):
            self.assertIn(command, commands)
        everything = '\n'.join(step.get('run', '') for job in active['jobs'].values() for step in job['steps'])
        self.assertEqual(everything.count('python3 infra/tests/check_mutations.py'), 1 + len(self.shards))
        for retired in ('selfhost', 'ci_mutation_shard', 'replacement'):
            self.assertNotIn(retired, everything)

    def check_gate(self, command, results, success):
        completed = subprocess.run(['bash', '-eu', '-c', command], capture_output=True,
            env={**os.environ, 'RESULTS': json.dumps(results)}, text=True)
        self.assertEqual(completed.returncode == 0, success, completed.stderr)


class BrowserDependencyTests(unittest.TestCase):
    def test_mirror_rewrite_preserves_suites_and_signature_verification(self):
        source = '''Types: deb
URIs: http://azure.archive.ubuntu.com/ubuntu/
Suites: noble noble-updates noble-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: https://azure.archive.ubuntu.com/ubuntu
Suites: noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
'''
        expected = source.replace('http://azure.archive.ubuntu.com/ubuntu/', 'https://archive.ubuntu.com/ubuntu/').replace('https://azure.archive.ubuntu.com/ubuntu\n', 'https://archive.ubuntu.com/ubuntu/\n')
        self.assertEqual(mirror.primary_archive(source), expected)
        self.assertEqual(mirror.primary_archive(expected), expected)
        unrelated = '''# http://azure.archive.ubuntu.com/ubuntu/
URIs: https://example.org/ http://azure.archive.ubuntu.com/ubuntu/extra
URIs: http://azure.archive.ubuntu.com.evil/ubuntu/
Signed-By: http://azure.archive.ubuntu.com/ubuntu/
'''
        self.assertEqual(mirror.primary_archive(unrelated), unrelated)
        self.assertNotIn('AllowUnauthenticated', mirror.OPTIONS)

    def test_mirror_list_stanza_of_current_runner_images_is_rewritten(self):
        # ubuntu-24.04 runner images route the archive through a mirror list
        # whose first entry is azure.archive.ubuntu.com.
        source = '''Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble noble-updates noble-backports noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
'''
        expected = source.replace('mirror+file:/etc/apt/apt-mirrors.txt', 'https://archive.ubuntu.com/ubuntu/')
        self.assertEqual(mirror.primary_archive(source), expected)
        self.assertEqual(mirror.primary_archive(expected), expected)
        unrelated = '''# URIs: mirror+file:/etc/apt/apt-mirrors.txt
URIs: mirror+file:/etc/apt/apt-mirrors.txt.d/other
URIs: mirror+file:/tmp/apt-mirrors.txt
Signed-By: mirror+file:/etc/apt/apt-mirrors.txt
'''
        self.assertEqual(mirror.primary_archive(unrelated), unrelated)

    def test_bounded_install_keeps_dependency_and_image_smoke_checks(self):
        job = workflow('ci.yml')['jobs']['docker-build']
        steps = job['steps']
        setup = next(i for i, s in enumerate(steps) if s.get('run') == 'sudo python3 infra/scripts/ci_ubuntu_mirror.py')
        install = next(i for i, s in enumerate(steps) if s.get('run') == 'pnpm exec playwright install --with-deps chromium')
        smoke = next(i for i, s in enumerate(steps) if s.get('run') == 'bash infra/scripts/local-image-smoke.sh')
        self.assertLess(setup, install)
        self.assertLess(install, smoke)
        self.assertEqual(steps[install]['timeout-minutes'], '6')
        for i in (setup, install, smoke):
            self.assertNotIn('if', steps[i])
            self.assertNotIn('continue-on-error', steps[i])

    def test_a_refused_cache_export_does_not_fail_the_image_gate(self):
        # The cache service answered 503 and 504 to a large layer three times running
        # (PR #355): the build died before the smoke could run. The cache saves time;
        # the build and the smoke are the gate, and stay one.
        steps = workflow('ci.yml')['jobs']['docker-build']['steps']
        builds = [s for s in steps if s.get('uses', '').startswith('docker/build-push-action@')]
        self.assertEqual(len(builds), 2)
        for step, scope in zip(builds, ('api', 'web')):
            self.assertEqual(step['with']['cache-from'], 'type=gha,scope=' + scope)
            self.assertEqual(step['with']['cache-to'], 'type=gha,scope=' + scope + ',mode=max,ignore-error=true')
            self.assertNotIn('continue-on-error', step)
            self.assertTrue(step['with']['load'])


if __name__ == '__main__':
    unittest.main()
