import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_candidate as c
from pooler import SafeFailure
from production_authority import Owner, digest
from test_production_authority import fixture

SHA = 'a' * 40
HELPER = 'b' * 40
REGISTRY = 'tonyaiqtacr.azurecr.io'


def app(kind):
    name = 'tonyaiqt-staging-' + kind
    rev = name + '--ci1'
    return dict(
        name=name,
        tags=dict(source=SHA),
        id='/subscriptions/sub/resourceGroups/tonyai-qatmp-apps/providers/Microsoft.App/containerApps/'
        + name,
        properties=dict(
            latestReadyRevisionName=rev,
            latestRevisionName=rev,
            provisioningState='Succeeded',
            template=dict(
                revisionSuffix='ci1',
                containers=[dict(image=REGISTRY + '/tonyai/' + kind + '@sha256:' + 'a' * 64)],
            ),
            configuration=dict(
                activeRevisionsMode='Single', ingress=dict(traffic=[dict(latestRevision=True, weight=100)])
            ),
        ),
    )


class Candidate(unittest.TestCase):
    def setUp(self):
        self.apps = {k: app(k) for k in c.KINDS}
        self.qa = c.qa_identity(self.apps, 'sub', REGISTRY, SHA)
        self.run = dict(
            id=3,
            head_sha=SHA,
            head_branch='main',
            event='push',
            path='.github/workflows/ci.yml',
            repository=dict(full_name=c.REPO),
            status='completed',
            conclusion='success',
            run_attempt=1,
            updated_at='2025-01-01T00:00:00Z',
        )
        self.ci = c.ci_identity(self.run, SHA, 3)

    def test_drift(self):
        for key, value in [
            ('latestReadyRevisionName', 'stale'),
            ('latestRevisionName', 'pending'),
            ('provisioningState', 'Failed'),
        ]:
            with patch.dict(self.apps['api']['properties'], {key: value}), self.assertRaises(SafeFailure):
                c.qa_identity(self.apps, 'sub', REGISTRY, SHA)
        for key, value in [('head_sha', HELPER), ('event', 'pull_request'), ('conclusion', 'failure')]:
            with patch.dict(self.run, {key: value}), self.assertRaises(SafeFailure):
                c.ci_identity(self.run, SHA, 3)
        self.apps['web']['properties']['configuration']['ingress']['traffic'][0]['weight'] = 99
        with self.assertRaises(SafeFailure):
            c.qa_identity(self.apps, 'sub', REGISTRY, SHA)

    @patch('production_authority.validate_backend')
    @patch('production_candidate.clean')
    @patch('production_candidate.source_manifest')
    def test_independent_helper_and_binding(self, manifest, clean, _):
        owner = Owner(*fixture()[:4])
        source = dict(
            source_sha=SHA, lockfile_sha256='c' * 64, migrations=[dict(name='one', sha256='d' * 64)]
        )
        manifest.return_value = source
        record = dict(
            source_sha=SHA,
            accepted_by='operator',
            accepted_at='2025-01-02T00:00:00Z',
            ci=self.ci,
            apps=self.qa,
            qa_project_ref='q' * 20,
            source_manifest_sha256=digest(source),
        )
        self.start_runtime = patch.object(c, 'runtime_tree', return_value=['runtime-limits.json'])
        trees = self.start_runtime.start()
        self.addCleanup(self.start_runtime.stop)
        owner.review.update(qa_registry=REGISTRY, helper_sha=HELPER, acceptance_sha256=digest(record))
        seal = c.accepted(owner, 'source', record, (self.ci, self.qa))
        clean.assert_called_once_with(c.ROOT, HELPER)
        manifest.assert_called_once_with('source', SHA)
        for key in ('lockfile_sha256', 'migrations'):
            with patch.dict(source, {key: 'changed'}), self.assertRaises(SafeFailure):
                c.accepted(owner, 'source', record, (self.ci, self.qa))
        with self.assertRaises(SafeFailure):
            c.accepted(owner, 'source', record, (self.ci, {}))
        builds = {
            kind: dict(seal=digest(seal), kind=kind, digest='sha256:' + d * 64, browser_scan=True)
            for kind, d in zip(c.KINDS, 'ac')
        }
        with (
            patch.dict(builds['api'], digest='sha256:' + 'b' * 64),
            self.assertRaisesRegex(SafeFailure, 'promoted'),
        ):
            c.bind_images(seal, builds)
        trees.side_effect = [['runtime-limits.json'], ['changed runtime-limits.json']]
        with self.assertRaisesRegex(SafeFailure, 'Runtime infrastructure'):
            c.accepted(owner, 'source', record, (self.ci, self.qa))
        candidate = c.bind_images(seal, builds)
        self.assertEqual(candidate['project_ref'], owner.ref)
        for key, value in [
            ('digest', 'latest'),
            ('digest', 'sha256:' + 'a' * 64),
            ('browser_scan', False),
            ('seal', 'other'),
        ]:
            with patch.dict(builds['web'], {key: value}), self.assertRaises(SafeFailure):
                c.bind_images(seal, builds)
