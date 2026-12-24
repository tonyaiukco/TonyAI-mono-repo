import json
import os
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

        checked = dict(PATH='/bin', HOME='/synthetic', DOCKER_HOST='unix:///local.sock')
        public = {'NEXT_PUBLIC_API_URL': b.API}
        self.owner.policy['qa_project_ref'] = 'q' * 20
        calls = []
        cleanup_failure = False

        def command(argv, **kwargs):
            if argv[0] in ('docker', 'az'):
                calls.append(argv[1])
                if argv[1] == 'logout' and cleanup_failure and kwargs.get('check'):
                    raise b.subprocess.CalledProcessError(7, argv)
                expected = {**checked, **public} if argv[1] == 'buildx' else checked
                self.assertEqual(kwargs.get('env'), expected, argv[1])
                if argv[1] == 'acr':
                    self.assertEqual(argv[2], 'login')
                if argv[1] == 'create':
                    return Mock(stdout='f' * 64)
                if argv[1] in ('pull', 'image'):
                    self.assertTrue(argv[-1].endswith('@' + image))
                if argv[1] == 'buildx':
                    self.assertIn('--push', argv)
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
            patch.dict(os.environ, DOCKER_CONFIG='/conflict'),
            patch.object(b, 'browser', return_value=public),
            patch.object(b, 'verify_assets') as scan,
            patch.object(b, 'docker_environment', return_value=checked.copy()),
            patch.object(b.subprocess, 'run', side_effect=command) as run,
        ):
            self.assertEqual(b.build(self.owner, seal, Path.cwd(), 'web')['digest'], image, 'wrong web image')
            self.assertEqual(calls, ['acr', 'buildx', 'pull', 'image', 'create', 'cp', 'rm', 'logout'])
            scan.assert_called_once()
            self.assertEqual(run.call_args.args[0], ['docker', 'logout', seal['registry']])

            cleanup_failure = True
            with self.assertRaises(b.subprocess.CalledProcessError) as failure:
                b.build(self.owner, seal, Path.cwd(), 'web')
            self.assertEqual(failure.exception.cmd, ['docker', 'logout', seal['registry']])
            self.assertEqual(failure.exception.returncode, 7)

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
            with self.assertRaisesRegex(SafeFailure, '^archive failed$'):
                b.build(self.owner, seal, Path.cwd(), 'web')
            self.assertEqual(run.call_count, 3)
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

    def test_restricted_web_build_requires_closed_auth(self):
        from production_authority import FIRST_COPY, FIRST_SHA
        source = dict(source_sha=FIRST_SHA)
        seal = dict(source=source, registry='tonyaiprodacr.azurecr.io', project_ref=self.owner.ref)
        self.owner.review.update(first_copy=FIRST_COPY, access_closed=True)
        with (
            patch.object(b, 'source_manifest', return_value=source),
            patch.object(b, 'docker_environment', return_value={}),
            patch.object(b, 'browser', side_effect=RuntimeError('stop before registry')) as browser,
        ):
            with self.assertRaisesRegex(RuntimeError, 'before registry'):
                b.build(self.owner, seal, Path.cwd(), 'web')
            browser.assert_called_once_with(self.owner, email_enabled=False)

    def test_api_skips_login(self):
        seal = dict(source=dict(source_sha='a' * 40), registry='tonyaiprodacr.azurecr.io', project_ref=self.owner.ref)
        with (
            patch.object(b, 'source_manifest', return_value=seal['source']),
            patch.object(b, 'promote_api', return_value='promoted'),
            patch.object(b, 'docker_environment', side_effect=AssertionError('API opened web session')),
            patch.object(b.subprocess, 'run') as run,
        ):
            self.assertEqual(b.build(self.owner, seal, Path.cwd(), 'api'), 'promoted')
            run.assert_not_called()

    @patch('production_build.azure')
    @patch('production_build.subprocess.run')
    @patch('hosted_target.hosted_exception', return_value={'subscription': 'sub'})
    def test_api_promotion(self, _, runner, read):
        self.owner.policy['subscription_id'] = 'sub'
        image = 'sha256:' + 'e' * 64
        seal = dict(
            qa_registry='tonyaiacr.azurecr.io',
            qa={'api': {'digest': image}},
            source={'source_sha': 'a' * 40},
            registry='tonyaiprodacr.azurecr.io',
        )
        for other in ('tonyaiqtacr.azurecr.io', seal['registry'], seal['qa_registry'] + '.example.org'):
            with self.subTest(host=other), self.assertRaisesRegex(SafeFailure, 'Expected reviewed QA API digest'):
                b.promote_api(self.owner, dict(seal, qa_registry=other))
        self.owner.confirm.assert_not_called()
        read.assert_not_called()
        runner.assert_not_called()
        read.side_effect = [dict(invalid=True), image]
        with self.assertRaisesRegex(SafeFailure, 'Invalid ACR inventory'):
            b.promote_api(self.owner, seal)
        runner.assert_not_called()
        read.side_effect = [[], image]
        self.assertEqual(b.promote_api(self.owner, seal)['digest'], image)
        args = runner.call_args.args[0]
        self.assertEqual(
            args[args.index('--registry') + 1],
            '/subscriptions/sub/resourceGroups/tonyai-qatmp-apps/providers/Microsoft.ContainerRegistry/registries/tonyaiacr',
        )
        self.assertEqual(args[args.index('--source') + 1], 'tonyai/api@' + image)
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
            qa_registry='tonyaiacr.azurecr.io',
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
            patch.object(b.subprocess, 'run', side_effect=failure) as run,
        ):
            with self.assertRaises(b.subprocess.CalledProcessError) as caught:
                b.build(self.owner, seal, work, 'web')
            self.assertEqual(caught.exception.cmd[:3], ['docker', 'buildx', 'build'])
            self.assertEqual([c.args[0] for c in run.call_args_list if c.args[0][:2] == ['docker', 'logout']],
                             [['docker', 'logout', seal['registry']]])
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
