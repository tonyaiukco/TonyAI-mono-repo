import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_build as b
from pooler import SafeFailure


class Build(unittest.TestCase):
    def test_web_logout_on_success(self):
        seal = dict(source=dict(source_sha='a' * 40), registry='tonyaiprodacr.azurecr.io', project_ref=self.owner.ref)
        self.owner.policy['subscription_id'] = 'sub'
        image = 'sha256:' + 'e' * 64

        def command(argv, **kwargs):
            if '--metadata-file' in argv:
                Path(argv[argv.index('--metadata-file') + 1]).write_text(json.dumps({'containerimage.digest': image}))
            return Mock(stdout=json.dumps({
                'org.opencontainers.image.revision': seal['source']['source_sha'],
                'io.tonyai.release': b.digest(seal),
            }))

        with (
            tempfile.TemporaryDirectory() as folder,
            patch.object(b, 'PRIVATE', Path(folder)),
            patch.object(b, 'source_manifest', return_value=seal['source']),
            patch.object(b, 'browser', return_value={}),
            patch.object(b, 'docker_environment', return_value={}),
            patch.object(b.subprocess, 'run', side_effect=command) as run,
        ):
            self.assertEqual(b.build(self.owner, seal, Path.cwd(), 'web')['digest'], image, 'wrong web image')
            self.assertEqual(run.call_args.args[0], ['docker', 'logout', seal['registry']], 'successful build retained login')

    def test_web_logout_after_failed_archive(self):
        seal = dict(
            source=dict(source_sha='a' * 40), registry='tonyaiprodacr.azurecr.io', project_ref=self.owner.ref
        )
        self.owner.policy['subscription_id'] = 'sub'
        with (
            patch.object(b, 'source_manifest', return_value=seal['source']),
            patch.object(b, 'browser', return_value={}),
            patch.object(b, 'docker_environment', return_value={}),
            patch.object(b.subprocess, 'run', side_effect=[None, SafeFailure('archive failed'), None]) as run,
        ):
            with self.assertRaisesRegex(SafeFailure, 'archive failed'):
                b.build(self.owner, seal, Path.cwd(), 'web')
            self.assertEqual(
                run.call_args.args[0], ['docker', 'logout', seal['registry']], 'missing registry logout'
            )

    def setUp(self):
        self.owner = Mock(
            ref='p' * 20,
            policy={'registry_name': 'tonyaiprodacr'},
            review={'database_secret_version': 'a' * 32},
            journal={'versions': {'direct_url_version': 'a' * 32}},
        )

    @patch('production_build.azure')
    @patch('production_build.subprocess.run')
    @patch('hosted_target.hosted_exception', return_value={'subscription': 'sub'})
    def test_api_promotion(self, _, runner, read):
        self.owner.policy['subscription_id'] = 'sub'
        image = 'sha256:' + 'e' * 64
        seal = dict(
            qa_registry='tonyaiqtacr.azurecr.io',
            qa={'api': {'digest': image}},
            source={'source_sha': 'a' * 40},
            registry='tonyaiprodacr.azurecr.io',
        )
        read.side_effect = [dict(invalid=True), image]
        with self.assertRaisesRegex(SafeFailure, 'Invalid ACR inventory'):
            b.promote_api(self.owner, seal)
        runner.assert_not_called()
        read.side_effect = [[], image]
        self.assertEqual(b.promote_api(self.owner, seal)['digest'], image)
        self.assertIn('tonyai/api@' + image, runner.call_args_list[0].args[0])
        self.assertNotIn('--force', runner.call_args_list[0].args[0])
        self.assertEqual(read.call_args.args[:3], ('acr', 'repository', 'show'))
        read.side_effect = [['tonyai/api'], ['a' * 40], 'sha256:' + 'b' * 64]
        with self.assertRaisesRegex(SafeFailure, 'Promoted API digest mismatch'):
            b.promote_api(self.owner, seal)
        runner.assert_called_once()
        read.side_effect = [['tonyai/api'], SafeFailure('Tag lookup unavailable')]
        with self.assertRaisesRegex(SafeFailure, 'Tag lookup unavailable'):
            b.promote_api(self.owner, seal)
        runner.assert_called_once()

    @patch('production_build.azure')
    @patch('production_build.subprocess.run')
    @patch('hosted_target.hosted_exception', return_value={'subscription': 'sub'})
    def test_lost_import_reply_never_reimports_the_destination_tag(self, _, runner, read):
        self.owner.policy['subscription_id'] = 'sub'
        image = 'sha256:' + 'e' * 64
        seal = dict(
            qa_registry='tonyaiqtacr.azurecr.io',
            qa={'api': {'digest': image}},
            source={'source_sha': 'a' * 40},
            registry='tonyaiprodacr.azurecr.io',
        )
        read.side_effect = [['tonyai/api'], ['older'], ['tonyai/api'], ['a' * 40], image]
        runner.side_effect = b.subprocess.TimeoutExpired('import', 1800)
        with self.assertRaises(b.subprocess.TimeoutExpired):
            b.promote_api(self.owner, seal)
        self.assertEqual(b.promote_api(self.owner, seal)['digest'], image)
        runner.assert_called_once()
        self.assertEqual(
            [call.args[2] for call in read.call_args_list], ['list', 'show-tags', 'list', 'show-tags', 'show']
        )
        self.assertIn('tonyai/api:' + 'a' * 40, read.call_args.args)

    def test_failed_web_build_keeps_private_log(self):
        self.owner.policy['subscription_id'] = 'sub'
        source = {'source_sha': 'a' * 40}
        seal = dict(source=source, registry='tonyaiprodacr.azurecr.io', project_ref=self.owner.ref)

        def failure(cmd, **options):
            if cmd[:3] == ['docker', 'buildx', 'build']:
                self.assertIn('--progress=plain', cmd)
                self.assertEqual(options['stderr'], b.subprocess.STDOUT)
                options['stdout'].write(b'synthetic build failure')
                raise b.subprocess.CalledProcessError(1, cmd)

        with (
            tempfile.TemporaryDirectory() as work,
            patch.object(b, 'PRIVATE', Path(work)),
            patch.object(b, 'source_manifest', return_value=source),
            patch.object(b, 'browser', return_value={}),
            patch.object(b, 'docker_environment', return_value={}),
            patch.object(b.subprocess, 'run', side_effect=failure),
        ):
            with self.assertRaises(b.subprocess.CalledProcessError):
                b.build(self.owner, seal, work, 'web')
            (log,) = Path(work).glob('web-build-*.log')
            self.assertEqual(log.stat().st_mode & 0o777, 0o600)
            self.assertEqual(log.read_bytes(), b'synthetic build failure')

    def test_assets(self):
        public = {
            'url': 'https://' + 'p' * 20 + '.supabase.co',
            'key': 'sb_publishable_example',
            'api': b.API,
        }
        with tempfile.TemporaryDirectory() as work:
            path = Path(work)
            item = path / 'page.js'
            clean = ' '.join(public.values())
            item.write_text(clean)
            b.verify_assets(path, public, 'q' * 20)
            for bad in (clean + ' api.qa.tonyai.io', clean + 'q' * 20, clean + ' sb_secret_foo', 'omitted'):
                item.write_text(bad)
                with self.assertRaises((SafeFailure, ValueError)):
                    b.verify_assets(path, public, 'q' * 20)

    def test_owner_credentials_and_seed_refused_without_read(self):
        with self.assertRaises(SafeFailure):
            b.verify_runtime(self.owner)
        with self.assertRaises(SafeFailure):
            b.migrate(self.owner, {}, None, None, 'seed')
        with self.assertRaises(SafeFailure):
            b.store_secret(self.owner, 'direct-url')
        self.owner.confirm.assert_not_called()

    @patch('production_build.getpass.getpass', return_value='sb_publishable_synthetic')
    @patch('production_build.request', return_value=(200, b'{}'))
    def test_invalid_control_must_fail(self, request, _):
        with self.assertRaises(SafeFailure):
            b.browser(self.owner)
        request.assert_called_once()

    @patch('production_build.source_manifest', return_value={'source_sha': 'a' * 40})
    @patch('production_build.inspect_image')
    def test_migration_drift(self, inspect, _):
        candidate = dict(
            source={'source_sha': 'a' * 40},
            project_ref=self.owner.ref,
            registry='tonyaiprodacr.azurecr.io',
            api_digest='sha256:' + 'b' * 64,
        )
        for key, value in [
            ('source', dict(source_sha='a' * 40, migrations=[])),
            ('project_ref', 'q' * 20),
            ('registry', 'other'),
            ('api_digest', 'latest'),
        ]:
            with patch.dict(candidate, {key: value}), self.assertRaises(SafeFailure):
                b.migrate(self.owner, candidate, None, None, 'migrate')
        inspect.assert_not_called()
