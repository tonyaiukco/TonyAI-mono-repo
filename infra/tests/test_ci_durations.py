"""CI parallelism must preserve complete mutation and actual-image gates."""
import importlib.util
import itertools
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'infra/scripts'))
import ci_ubuntu_mirror as mirror


def workflow(name):
    return yaml.load((ROOT / '.github/workflows' / name).read_text(), Loader=yaml.BaseLoader)


class WorkflowGateTests(unittest.TestCase):
    def test_required_gate_rejects_every_partial_result(self):
        for name, gate, needs in (('infra.yml', 'infra', ('validation',)),):
            with self.subTest(workflow=name):
                job = workflow(name)['jobs'][gate]
                self.assertEqual(job['if'], '${{ always() }}')
                self.assertEqual(set(job['needs']), set(needs))
                step = job['steps'][0]
                self.assertEqual(step['env'], {'RESULTS': '${{ toJSON(needs) }}'})
                outcomes = ('success', 'failure', 'cancelled', 'skipped')
                for combo in itertools.product(outcomes, repeat=len(needs)):
                    results = dict(zip(job['needs'], ({'result': value} for value in combo)))
                    self.check_gate(step['run'], results, set(combo) == {'success'})
                self.check_gate(step['run'], {}, False)
                self.check_gate(step['run'], {needs[0]: {'result': 'failure'}}, False)
                if len(needs) > 1:
                    self.check_gate(step['run'], {needs[0]: {'result': 'success'}}, False)
                self.check_gate(step['run'], {key: {'result': 'success'} for key in (*job['needs'], 'extra')}, False)

    def test_infra_gate_is_complete_and_the_selfhost_route_is_retired(self):
        # The self-hosted Supabase route was retired (D-20261210-03): its
        # dispatch-only workflows are gone and no active gate names it.
        for name in ('selfhost-checks.yml', 'qa-infra.yml', 'qa-candidate.yml', 'r3-db-candidate.yml',
                     'r3-image-transport.yml', 'r3-native-noble.yml', 'r3-offline-inputs.yml', 'r3-qualification.yml'):
            self.assertFalse((ROOT / '.github/workflows' / name).exists(), name)
        active = workflow('infra.yml')
        self.assertEqual(set(active['jobs']), {'validation', 'infra'})
        for event in ('pull_request', 'push'):
            self.assertIn('infra/**', active['on'][event]['paths'])
            self.assertIn('.github/workflows/**', active['on'][event]['paths'])
        for job in active['jobs'].values():
            self.assertNotIn('continue-on-error', job)
        validation = active['jobs']['validation']['steps']
        self.assertTrue(any(step.get('uses', '').startswith('hashicorp/setup-terraform@') for step in validation))
        commands = '\n'.join(step.get('run', '') for step in validation)
        self.assertNotIn('unittest discover -s infra/tests', commands)
        self.assertEqual(commands.count('python3 infra/tests/check_mutations.py'), 1)
        for command in (
                        'python3 infra/scripts/check_terraform_policy.py',
                        'terraform fmt -check -recursive infra/terraform',
                        'for root in foundation application; do',
                        'terraform -chdir="infra/terraform/$root" init -backend=false -input=false -lockfile=readonly',
                        'terraform -chdir="infra/terraform/$root" validate -no-color',
                        'terraform -chdir="infra/terraform/$root" test -no-color',
                        'python3 infra/tests/check_runtime_terraform_mutations.py',
                        'python3 infra/tests/check_grant_mutations.py', 'python3 infra/tests/check_docker_context.py'):
            self.assertIn(command, commands)
        everything = '\n'.join(step.get('run', '') for job in active['jobs'].values() for step in job['steps'])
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
