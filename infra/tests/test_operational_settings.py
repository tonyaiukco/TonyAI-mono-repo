"""Restore holds must be explicit and cannot disappear through legacy manifests."""
import copy
import itertools
import json
import subprocess
import sys
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch
from test_deploy_versions import inputs
from terraform_run import validate_release
from foundation_contract import validate_foundation
from deploy_apps import main, preflight
from pooler import SafeFailure
from public_hosts import public_origins
import qa_autodeploy as qa

API = 'tonyai-staging-api'
# Two commits: one whose API and web read what the capability writes, and the one before it.
READS, BEFORE = 'a' * 40, 'd' * 40
MARKER = 'infra/config/release-capabilities/natural-gas-v31'
MIGRATION = 'packages/db/prisma/migrations/20261001000000_init/migration.sql'


def git_objects(*args):
    sha = args[4] if args[0] == 'ls-tree' else args[1].split(':', 1)[0]
    if sha not in (READS, BEFORE):
        raise SafeFailure('Cannot read the source commit from git; fetch full history first.')
    if args[0] == 'show':
        return b'content of ' + args[1].split(':', 1)[1].encode()
    return '\0'.join([MIGRATION, *([MARKER] if sha == READS else [])]).encode()


def bound(sha):
    """A manifest of the source `sha`, the build record of its images, and the git objects both are read from."""
    value = inputs()
    value['release']['source_sha'] = sha
    foundation, release = value['foundation'], value['release']
    candidate = {'schema': 1, 'environment': 'staging', 'source_sha': sha, 'api_digest': release['api_digest'],
                 'web_digest': release['web_digest'], 'registry': foundation['registry_name'] + '.azurecr.io',
                 'supabase_project_ref': release['supabase_project_ref'],
                 **{kind + '_origin': origin for kind, origin in public_origins(foundation).items()},
                 **qa.fingerprint_at(sha, git_objects)}
    return value, candidate, git_objects


def azure(hold='0', enabled=None, source=READS, api_source=None, web_source=None, listed=None, shown=None, extra=()):
    """The answers of `az containerapp list` and `show` for two live apps."""
    def read(*args):
        if args[1] == 'list':
            return [API, 'tonyai-staging-web'] if listed is None else listed
        name = args[args.index('-n') + 1]
        if shown is not None and name == API:
            return shown
        env = [{'name': 'STORAGE_CLEANUP_HOLD', 'value': hold}, *([{'name': 'ENABLED_CAPABILITIES', 'value': enabled}] if enabled else []), *extra]
        return {'name': name, 'source': (api_source if name == API else web_source) or source,
                'containers': [{'env': env if name == API else None}]}
    return read


class OperationalSettingsTests(unittest.TestCase):
    def test_required_hold_and_bounded_integer_interval(self):
        for key in ('storage_cleanup_hold', 'storage_sweep_interval_seconds'):
            value = inputs(); del value['release'][key]
            with self.subTest(missing=key), self.assertRaises(SafeFailure): validate_release(value)
        for bad in ('false', 'true', 0, 1, None, []):
            value = inputs(); value['release']['storage_cleanup_hold'] = bad
            with self.subTest(hold=bad), self.assertRaises(SafeFailure): validate_release(value)
        for bad in (True, False, 0, -1, 86401, 1.5, '300', None):
            value = inputs(); value['release']['storage_sweep_interval_seconds'] = bad
            with self.subTest(interval=bad), self.assertRaises(SafeFailure): validate_release(value)
        for hold in (True, False):
            for interval in (1, 300, 86400):
                value = inputs(); value['release'].update(storage_cleanup_hold=hold, storage_sweep_interval_seconds=interval)
                validate_release(value)

    def test_live_hold_needs_acknowledgement_and_lookup_failures_fail_closed(self):
        value = inputs()
        for held in ('1', None, 'unknown'):
            with self.subTest(held=held), self.assertRaisesRegex(SafeFailure, 'on or unknown'):
                preflight(value, read=azure(hold=held))
        preflight(value, acknowledge_hold=True, read=azure(hold='1'))
        preflight(value, read=azure(hold='0'))
        for hold in (True, False):
            value['release']['storage_cleanup_hold'] = hold
            for broken in (dict(listed={}), dict(listed=[{}]), dict(shown={}), dict(shown={'name': API, 'containers': []}), dict(shown={'name': API})):
                with self.subTest(hold=hold, broken=broken), self.assertRaises(SafeFailure):
                    preflight(value, acknowledge_hold=True, acknowledge_capability=True, read=azure(**broken))
            for lookup in ('list', 'show'):
                def fails(*args, lookup=lookup):
                    if args[1] == lookup:
                        raise RuntimeError('lookup failed')
                    return azure()(*args)
                with self.subTest(hold=hold, lookup=lookup), self.assertRaises(RuntimeError):
                    preflight(value, acknowledge_hold=True, acknowledge_capability=True, read=fails)

    def test_a_first_deployment_needs_the_listing_to_leave_the_app_out(self):
        value = inputs()
        value['release']['storage_cleanup_hold'] = True
        shown = []
        def absent(*args):
            if args[1] == 'show':
                shown.append(args)
            return ['another-app']
        preflight(value, read=absent)
        self.assertEqual(shown, [])
        # Without the hold it is not a first deployment anyone reviewed.
        value['release']['storage_cleanup_hold'] = False
        with self.assertRaisesRegex(SafeFailure, 'Cannot determine the live cleanup hold'):
            preflight(value, acknowledge_hold=True, read=absent)
        # A first deployment that enables a capability must read its data too.
        value['release'].update(storage_cleanup_hold=True, enabled_capabilities=['natural_gas_v31'])
        with self.assertRaisesRegex(SafeFailure, 'pass --candidate'):
            preflight(value, read=absent)

    def test_dropping_a_live_capability_needs_its_own_acknowledgement_under_every_hold(self):
        value, candidate, reads = bound(READS)
        for target, live in itertools.product((True, False), ('0', '1')):
            value['release']['storage_cleanup_hold'] = target
            for hold_ack, capability_ack in itertools.product((True, False), repeat=2):
                run = lambda: preflight(value, candidate, hold_ack, capability_ack, read=azure(hold=live, enabled='natural_gas_v31'), read_git=reads)
                held = not target and live == '1' and not hold_ack
                with self.subTest(target=target, live=live, hold_ack=hold_ack, capability_ack=capability_ack):
                    if held or not capability_ack:
                        with self.assertRaisesRegex(SafeFailure, 'cleanup hold is on' if held else 'turns off natural_gas_v31'):
                            run()
                    else:
                        run()
        value['release'].update(storage_cleanup_hold=True, enabled_capabilities=['natural_gas_v31'])
        preflight(value, candidate, read=azure(enabled='natural_gas_v31'), read_git=reads)
        for unknown in ('scope3', 'natural_gas_v31,', ' '):
            with self.subTest(unknown=unknown), self.assertRaisesRegex(SafeFailure, 'malformed or unknown'):
                preflight(value, candidate, acknowledge_capability=True, read=azure(enabled=unknown), read_git=reads)

    def test_a_release_that_cannot_read_a_capability_is_refused_whatever_is_acknowledged(self):
        value, candidate, reads = bound(BEFORE)
        for hold, enabled in itertools.product((True, False), (None, ['natural_gas_v31'])):
            value['release']['storage_cleanup_hold'] = hold
            value['release'].pop('enabled_capabilities', None)
            if enabled:
                value['release']['enabled_capabilities'] = enabled
            with self.subTest(hold=hold, enabled=enabled), self.assertRaisesRegex(SafeFailure, 'release to deploy .* cannot read what natural_gas_v31'):
                preflight(value, candidate, True, True, read=azure(enabled='natural_gas_v31'), read_git=reads)
        # Not live yet: asked for by this release alone.
        with self.assertRaisesRegex(SafeFailure, 'release to deploy .* cannot read what natural_gas_v31'):
            preflight(value, candidate, read=azure(), read_git=reads)
    def test_an_older_reader_after_a_switch_off_needs_its_own_acknowledgement(self):
        value, candidate, reads = bound(BEFORE)
        value['release']['storage_cleanup_hold'] = True
        older = 'live %s may have written natural_gas_v31'
        # The live setting says nothing any more; what is served still reads the data.
        with self.assertRaisesRegex(SafeFailure, older % 'api'):
            preflight(value, candidate, True, True, read=azure(), read_git=reads)
        # The API app is gone and the web alone is left to say so.
        with self.assertRaisesRegex(SafeFailure, older % 'web'):
            preflight(value, candidate, True, True, read=azure(listed=['tonyai-staging-web']), read_git=reads)
        # No source on the served app: it may have been any, so only a release that reads everything passes.
        with self.assertRaisesRegex(SafeFailure, older % 'api'):
            preflight(value, candidate, True, True, read=azure(source=None), read_git=reads)
        preflight(value, candidate, acknowledge_older=True, read=azure(), read_git=reads)
        # Served and deployed alike without the marker, or a step forward: nothing to acknowledge.
        preflight(value, candidate, read=azure(source=BEFORE), read_git=reads)
        forward, built, _ = bound(READS)
        for served in (BEFORE, None):
            preflight(forward, built, read=azure(source=served), read_git=reads)
        # It never stands for the refusal of a live or asked for capability.
        with self.assertRaisesRegex(SafeFailure, 'release to deploy .* cannot read what natural_gas_v31'):
            preflight(value, candidate, True, True, True, read=azure(enabled='natural_gas_v31'), read_git=reads)

    def test_a_setting_given_twice_is_refused(self):
        for twice in ({'name': 'STORAGE_CLEANUP_HOLD', 'value': '0'}, {'name': 'ENABLED_CAPABILITIES', 'value': ''}):
            with self.subTest(name=twice['name']), self.assertRaisesRegex(SafeFailure, 'a setting twice'):
                preflight(inputs(), acknowledge_hold=True, acknowledge_capability=True,
                          read=azure(hold='1', enabled='natural_gas_v31', extra=[twice]))

    def test_the_listing_may_spell_a_name_in_other_case_and_one_container_is_read(self):
        value, candidate, reads = bound(READS)
        with self.assertRaisesRegex(SafeFailure, 'turns off natural_gas_v31'):
            preflight(value, candidate, read=azure(enabled='natural_gas_v31', listed=[API.upper(), 'TonyAI-staging-web']), read_git=reads)
        with self.assertRaisesRegex(SafeFailure, 'Cannot read the live api app'):
            preflight(value, candidate, read=azure(shown={'name': API, 'source': READS, 'containers': [{'env': []}, {'env': []}]}), read_git=reads)

    def test_a_capability_is_enabled_only_over_images_that_read_it(self):
        value, candidate, reads = bound(READS)
        value['release']['enabled_capabilities'] = ['natural_gas_v31']
        preflight(value, candidate, read=azure(source=READS), read_git=reads)
        for kind in ('api', 'web'):
            with self.subTest(kind=kind), self.assertRaisesRegex(SafeFailure, 'The live ' + kind + ' .* cannot read'):
                preflight(value, candidate, read=azure(**{kind + '_source': BEFORE}), read_git=reads)
        with self.assertRaisesRegex(SafeFailure, 'names no full source SHA'):
            preflight(value, candidate, read=azure(source=None), read_git=reads)
        # Live already: what is served now was checked when it was enabled.
        preflight(value, candidate, read=azure(source=BEFORE, enabled='natural_gas_v31'), read_git=reads)

    def test_the_source_is_proved_by_the_candidate_of_these_images(self):
        value, candidate, reads = bound(READS)
        value['release']['enabled_capabilities'] = ['natural_gas_v31']
        live = azure(enabled='natural_gas_v31')
        with self.assertRaisesRegex(SafeFailure, 'pass --candidate'):
            preflight(value, acknowledge_capability=True, read=live, read_git=reads)
        for field, wrong in (('api_digest', 'sha256:' + 'c' * 64), ('web_digest', 'sha256:' + 'c' * 64), ('source_sha', BEFORE),
                             ('migrations', []), ('api_origin', 'https://elsewhere.example')):
            with self.subTest(field=field), self.assertRaisesRegex(SafeFailure, 'provenance differs'):
                preflight(value, {**candidate, field: wrong}, read=live, read_git=reads)
        # A manifest edited to name a source that reads, over the images of one that does not.
        stale, old, _ = bound(BEFORE)
        stale['release'].update(source_sha=READS, enabled_capabilities=['natural_gas_v31'])
        with self.assertRaisesRegex(SafeFailure, 'provenance differs'):
            preflight(stale, old, read=live, read_git=reads)

    def test_deploy_checks_what_is_live_before_any_terraform_action(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'release.json'; path.write_text(json.dumps(inputs()))
            built = Path(directory) / 'candidate.json'; built.write_text('{"source_sha": "x"}')
            acknowledgements = ['--ack-clear-storage-hold', '--ack-disable-capability', '--ack-older-reader']
            for flag in ([], ['--approved-apply'], ['--candidate', str(built)], *([name] for name in acknowledgements)):
                with patch('sys.argv', ['deploy_apps.py', '--backend', 'unused', '--inputs', str(path), *flag]), patch('deploy_apps.preflight', side_effect=SafeFailure('held')) as guard, patch('deploy_apps.invoke') as invoke:
                    with self.assertRaises(SafeFailure): main()
                    guard.assert_called_once_with(inputs(), {'source_sha': 'x'} if '--candidate' in flag else None,
                                                  *(name in flag for name in acknowledgements))
                    invoke.assert_not_called()

    def test_the_application_is_applied_through_the_deploy_script_alone(self):
        script = Path(__file__).resolve().parents[1] / 'scripts/terraform_run.py'
        result = subprocess.run([sys.executable, str(script), 'application', 'apply', '--backend', 'unused', '--inputs', 'unused'],
                                capture_output=True, text=True, check=False)
        self.assertEqual((result.returncode, 'deploy-apps.sh' in result.stderr), (1, True))

    def test_monitoring_rejects_missing_invalid_or_unknown_fields(self):
        payload = {'subscription_id': '00000000-0000-0000-0000-000000000001',
                   'tenant_id': '00000000-0000-0000-0000-000000000002',
                   'owner_object_id': '00000000-0000-0000-0000-000000000003',
                   'environment': 'staging', 'prefix': 'tonyai', 'resource_group': 'tonyai-staging',
                   'registry_name': 'registry', 'vault_name': 'vault',
                   'repository': 'owner/repo', 'release_sha': 'a'*40}
        payload['runtime_secrets_ready'] = True
        good = {'operator_name': 'Test Operator', 'operator_email': 'operator@example.invalid',
                'api_digest': 'sha256:' + 'a'*64, 'supabase_project_ref': 'abcdefghijklmnopqrst',
                'database_secret_version': 'a'*32, 'backend_secret_version': 'b'*32}
        payload['monitoring'] = good
        validate_foundation({'config': payload})
        for field in good:
            for bad in (None, '', 42, 'invalid'):
                # 'invalid' is a valid operator name, so exercise a disallowed character there.
                if field == 'operator_name' and bad == 'invalid': bad = '<operator>'
                candidate = copy.deepcopy(payload); candidate['monitoring'][field] = bad
                with self.subTest(field=field, bad=bad), self.assertRaises(SafeFailure): validate_foundation({'config': candidate})
            candidate = copy.deepcopy(payload); del candidate['monitoring'][field]
            with self.subTest(missing=field), self.assertRaises(SafeFailure): validate_foundation({'config': candidate})
        for bad in ([], 'monitor', {**good, 'secret_value': 'never'}):
            candidate = copy.deepcopy(payload); candidate['monitoring'] = bad
            with self.assertRaises(SafeFailure): validate_foundation({'config': candidate})
        payload['runtime_secrets_ready'] = False
        with self.assertRaises(SafeFailure): validate_foundation({'config': payload})
