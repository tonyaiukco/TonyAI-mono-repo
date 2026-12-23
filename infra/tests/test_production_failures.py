"""Assertions for the individual transfer safeguards, independent of provider access."""

import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_evidence as proof
import production_probe as probe
import production_relational as rel
import production_storage as storage
from pooler import SafeFailure
from production_authority import digest, save_private
from production_capture import Archive, capture
from production_transfer import restore
from test_production_probe import plan
from test_production_qualification import fixture
from test_production_relational import add, empty, restored, source
from test_production_transfer import BINDING, GATES, Remote, Store


class History(unittest.TestCase):
    def test_named_history_refusals(self):
        for table, attrs in [
            ('factor_releases', {'sealed_at': None}),
            ('factor_release_events', {'release_id': 'missing'}),
            ('reviewed_notices', {}),
            ('emission_factors', {}),
            ('unit_conversions', {}),
            ('factor_parameters', {}),
            ('invitations', {}),
        ]:
            data = source()
            add(data, 'public.' + table, **attrs)
            execute = Mock()
            with (
                self.subTest(table=table),
                self.assertRaisesRegex(SafeFailure, 'Historical restore blocked by public.' + table),
            ):
                rel.restore(data, empty(), execute)
            execute.assert_not_called()

    def test_closed_entities(self):
        for table, attrs, code in [
            ('subsidiaries', dict(parent_id='old'), 'subsidiaries_parent_active'),
            ('locations', dict(subsidiary_id='old'), 'locations_company_holds_records'),
            ('activity_records', dict(location_id='retired'), 'activity_records_entity_open'),
            (
                'inventory_boundary_subsidiaries',
                dict(subsidiary_id='other'),
                'inventory_boundary_subsidiaries_reportable',
            ),
            ('reporting_year_closure_exclusions', dict(closure_id='closed'), 'guard_year_exclusion_insert'),
        ]:
            data = source()
            add(data, 'public.subsidiaries', id='old', retired_at='2022')
            add(data, 'public.subsidiaries', id='other', control='associate')
            add(data, 'public.locations', id='retired', retired_at='2020', subsidiary_id='normal')
            add(
                data,
                'public.reporting_year_closures',
                id='closed',
                scope='organisation',
                reopened_at='yesterday',
            )
            add(data, 'public.' + table, **attrs)
            with self.assertRaisesRegex(SafeFailure, code):
                rel.validate_target(data, empty())

    def test_fidelity(self):
        for table, col, before, after in [
            ('emission_factors', 'factor_value', '0.30000000000000004', '0.3'),
            ('activity_records', 'calculation', '{"n":0.30000000000000004}', '{"n":0.3}'),
            ('factor_release_events', 'occurred_at', '2025-01-01', '2025-01-02'),
            ('factor_release_events', 'actor', 'old', 'new'),
            ('factor_release_events', 'db_role', 'original', 'restamped'),
        ]:
            data = source()
            add(data, 'public.' + table, **{col: before})
            target = restored(data)
            rel.reconcile(data, target)
            target['tables']['public.' + table][0][col] = after
            with self.assertRaisesRegex(SafeFailure, 'Private row reconciliation failed'):
                rel.reconcile(data, target)

    def test_transaction_shape(self):
        data = source()
        add(data, 'public.subsidiaries', id='first')
        add(data, 'public.subsidiaries', id='second', parent_id='first')
        execute = Mock()
        rel.restore(data, empty(), execute)
        sql = execute.call_args.args[0]
        stage, checks = sql.split('SET CONSTRAINTS ALL IMMEDIATE;')
        for table in rel.COLUMNS:
            self.assertIn(rel._equal_sql(table), checks)
            if table not in rel.REVIEW_ONLY:
                self.assertIn(rel._assert_sql(f'NOT EXISTS(SELECT FROM {table})'), stage)
        origin = rel._assert_sql("current_setting('session_replication_role')='origin'")
        self.assertIn(origin, stage.split('INSERT INTO')[0], 'missing initial origin check')
        self.assertTrue(checks.endswith(origin + '\nCOMMIT;\n'), 'missing final origin check')
        self.assertIn("SET LOCAL tonyai.membership_pending = 'on';", stage, 'missing membership pending')
        self.assertIn('IN SHARE ROW EXCLUSIVE MODE NOWAIT;', stage, 'wrong restore lock')
        self.assertIn('FROM tree ORDER BY depth;', stage)
        self.assertIn('SET archived_at=s.archived_at', stage)
        self.assertIn('NULL', stage.split('INSERT INTO public.organisations (')[1].split(';')[0])
        self.assertIn('FROM pg_temp.reviewed_catalog)', stage)
        self.assertIn('FROM pg_temp.initial_catalog)', checks)
        self.assertIn('Foreign key verification failed', checks)
        self.assertLess(checks.index('Foreign key verification failed'), checks.index('COMMIT;'))


class Failures(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.qa = Store(source())
        self.dest = Store(empty())
        self.dest.original = self.qa.snapshot
        self.key = ('evidence', 'one')
        self.qa.files[self.key] = b'abc'
        self.archive = Archive(self.root, bytes(range(32)), BINDING)
        self.remote = Remote()

    def seal(self):
        return capture(BINDING, GATES, self.qa, self.dest, self.archive, Mock())

    def test_source_revision(self):
        self.qa.snapshot['catalog']['migrations'][0][1] = 'different'
        with self.assertRaisesRegex(SafeFailure, 'QA migration history'):
            self.seal()

    def test_target_not_empty(self):
        self.dest.files[self.key] = b'abc'
        with self.assertRaisesRegex(SafeFailure, 'Target object inventory'):
            self.seal()

    def test_changed_bytes(self):
        self.qa.transfer = Mock(side_effect=[b'abc', b'def'])
        with self.assertRaisesRegex(SafeFailure, 'Unstable cutoff'):
            self.seal()

    def test_final_inventory(self):
        def change(*args):
            self.qa.files[self.key] = b'moved'
            return b'abc'

        self.qa.transfer = change
        with self.assertRaisesRegex(SafeFailure, 'inventory changed during read'):
            storage.read_index(self.qa.query, self.qa)

    def test_duplicate_and_owner(self):
        for owned in [True, False]:

            def query(sql):
                rows = self.qa.query(sql)
                if isinstance(rows, list):
                    if owned:
                        rows[0]['owner_id'] = 'unexpected'
                    else:
                        rows.append(rows[0])
                return rows

            with self.assertRaisesRegex(SafeFailure, 'Unmapped object, owner or unstable page'):
                storage.inventory(query)

    def test_short_download(self):
        owner = Mock(verified=True, ref='p' * 20)
        adapter = storage.Objects(owner, owner.ref, 'synthetic', True)
        with patch.object(storage, 'build_opener') as opener:
            response = opener.return_value.open.return_value.__enter__.return_value
            response.status = 200
            for wrong in (b'ab', b'abcd'):
                response.read.return_value = wrong
                with self.assertRaisesRegex(SafeFailure, 'Truncated or oversized'):
                    adapter.transfer(self.key, dict(size=3))

    def interrupted(self):
        manifest = self.seal()
        self.dest.interrupt = 'upload'
        with self.assertRaisesRegex(SafeFailure, 'lost upload reply'):
            restore(self.archive, BINDING, manifest, self.dest, self.remote)
        self.dest.interrupt = ''
        return manifest

    def test_verified_file_disappears(self):
        manifest = self.interrupted()
        name = digest([manifest, self.key])
        self.remote.state['units'][name] = 'verified'
        self.dest.files.clear()
        with self.assertRaisesRegex(SafeFailure, 'verified production object disappeared'):
            restore(self.archive, BINDING, manifest, self.dest, self.remote, True)
        self.assertFalse(self.dest.files)

    def test_resume_changed_row(self):
        manifest = self.interrupted()
        self.dest.snapshot['tables']['public.audit_log'][0]['diff'] = '{}'
        with self.assertRaisesRegex(SafeFailure, 'Previously imported rows changed'):
            restore(self.archive, BINDING, manifest, self.dest, self.remote, True)
        self.assertEqual(self.dest.writes, 1)

    def test_resume_wrong_file(self):
        manifest = self.interrupted()
        self.dest.files[self.key] = b'def'
        with self.assertRaisesRegex(SafeFailure, 'Unexplained or changed'):
            restore(self.archive, BINDING, manifest, self.dest, self.remote, True)

    def test_changed_after_upload(self):
        original = self.dest.transfer

        def read(key, attrs, data=None):
            if data is None:
                return b'bad'
            return original(key, attrs, data)

        self.dest.transfer = read
        with self.assertRaisesRegex(SafeFailure, 'Object bytes changed'):
            restore(self.archive, BINDING, self.seal(), self.dest, self.remote)
        self.assertIn('pending', self.remote.state['units'].values())

    def test_lost_put(self):
        original = self.remote.request

        def drop(*args, **kwargs):
            result = original(*args, **kwargs)
            if (
                self.remote.state
                and self.remote.state['units'].get('relational') == 'pending'
                and not kwargs.get('lease')
            ):
                raise SafeFailure('Lost PUT acknowledgement')
            return result

        manifest = self.seal()
        with (
            patch.object(self.remote, 'request', side_effect=drop),
            self.assertRaisesRegex(SafeFailure, 'Lost PUT'),
        ):
            restore(self.archive, BINDING, manifest, self.dest, self.remote)
        self.assertEqual(self.dest.writes, 0)
        restore(self.archive, BINDING, manifest, self.dest, self.remote, True)
        self.assertEqual(self.dest.writes, 1)

    def test_lock_change_and_readback(self):
        with (
            patch.object(self.remote, 'read', side_effect=[None, {'other': True}]),
            self.assertRaisesRegex(SafeFailure, 'changed before lock'),
        ):
            with self.remote.locked({'format': 'tonyai-account-transfer-v2'}, False):
                self.fail('wrong journal')
        with self.remote.locked({'format': 'tonyai-account-transfer-v2'}, True) as state:
            with (
                patch.object(self.remote, 'read', return_value={}),
                self.assertRaisesRegex(SafeFailure, 'Uncertain journal outcome'),
            ):
                self.remote.record(state)

    def test_release_interrupted_then_resume(self):
        remote = self.remote
        request = remote.request

        def interrupted(label, method='GET', headers=None, *args, **kwargs):
            if (headers or {}).get('x-ms-lease-action') == 'release':
                remote.request = request
                raise KeyboardInterrupt()
            return request(label, method, headers, *args, **kwargs)

        remote.request = interrupted
        with self.assertRaises(KeyboardInterrupt), remote.locked({'format': 'tonyai-account-transfer-v2'}, False):
            self.assertTrue(remote.active)
        self.assertIsNone(remote.active)
        with remote.locked({'format': 'tonyai-account-transfer-v2'}, True) as state:
            self.assertEqual(state['status'], 'started')

    def test_release_own_lease_has_no_prompt(self):
        from production_receipt import Receipt

        receipt = object.__new__(Receipt)
        receipt.owner = Mock()
        receipt.url = 'https://synthetic.invalid/control'
        receipt.token = 'synthetic'
        receipt.lease = 'fixed'
        with patch('production_receipt.build_opener') as opener:
            receipt.request('cleanup', 'PUT', {'x-ms-lease-action': 'release'}, lease=True)
            req = opener.return_value.open.call_args.args[0]
            self.assertEqual(req.get_header('X-ms-lease-id'), 'fixed')
            receipt.owner.confirm.assert_not_called()
            receipt.request('other', 'PUT', {'x-ms-lease-action': 'acquire'}, lease=True)
            receipt.owner.confirm.assert_called_once()

    def test_manual_lease_recovery(self):
        identity = {'format': 'tonyai-account-transfer-v2', 'project': 'synthetic'}
        remote = self.remote
        remote.state = dict(identity=identity, status='started', units={})
        remote.active = 'abandoned'
        with self.assertRaisesRegex(SafeFailure, 'busy'), remote.locked(identity, True):
            self.fail('second writer')
        self.assertEqual(remote.active, 'abandoned')
        remote.active = None  # Simulated external owner break, never performed by the release command.
        with remote.locked(identity, True):
            self.assertTrue(remote.active)
        self.assertIsNone(remote.active)

    def test_cleanup_evidence(self):
        p = plan()
        q = fixture()
        q['probe']['target'] = p['target']
        record = q['probe']
        cleanup = record['cleanup']
        cleanup['remaining_ids'] = ['unremoved']
        with self.assertRaisesRegex(SafeFailure, 'exact cleanup inventory'):
            probe.require_probe_receipt(record, **p['target'])
        cleanup['remaining_ids'] = []
        owner = SimpleNamespace(review=dict(probe_sha256=digest(p)))
        db = Mock()
        save_private(self.root / 'probe-plan.json', p)
        saved = {k: v for k, v in record.items() if k != 'cleanup'}
        path = self.root / ('probe-' + p['run'] + '.json')
        save_private(path, saved)
        db.query.side_effect = SafeFailure('unexpected absence check')
        for removed in (record['inventory_sha256'], digest(p['created'])):
            with self.subTest(removed=removed), self.assertRaisesRegex(SafeFailure, 'inventory mismatch'):
                cleanup['removed_inventory_sha256'] = removed
                proof.verify_probe(self.root, owner, q, db)
        db.query.assert_not_called()
        record['inventory_sha256'] = cleanup['removed_inventory_sha256'] = digest(p['created'])
        with self.assertRaisesRegex(SafeFailure, 'differs from recorded run'):
            proof.verify_probe(self.root, owner, q, db)
        path.unlink()
        save_private(path, {k: v for k, v in record.items() if k != 'cleanup'})
        cleanup['removed_inventory_sha256'] = 'b' * 64
        with self.assertRaisesRegex(SafeFailure, 'inventory mismatch'):
            proof.verify_probe(self.root, owner, q, db)
        cleanup['removed_inventory_sha256'] = record['inventory_sha256']
        db.query.assert_not_called()
        db.query.side_effect = [dict(p['before'], objects=1)]
        with self.assertRaisesRegex(SafeFailure, 'inventory not empty'):
            proof.verify_probe(self.root, owner, q, db)
        q['after_cleanup'] = q['after_load']
        demo = deepcopy(q['after_load'])
        demo[0]['found'] = 1
        db.query.side_effect = [p['before'], demo]
        with self.assertRaisesRegex(SafeFailure, 'no-demo'):
            proof.verify_probe(self.root, owner, q, db)

    def test_public_settings_changed(self):
        owner = Mock(ref='p' * 20, verified=True, review=dict(project_ref='p' * 20),
                     policy=dict(qa_project_ref='q' * 20))
        with (
            patch('production_build.getpass.getpass', return_value='sb_publishable_synthetic'),
            patch('production_build.request', side_effect=[(401, b''), (200, b'{"disable_signup":false}')]),
            self.assertRaisesRegex(SafeFailure, 'disable signup'),
        ):
            proof.verify_auth(owner, fixture()['origins'])

    def test_generated_restore_through_guard(self):
        from production_transfer import Database

        data = source()
        words = 'ALTER ROLE, set_config, session_replication_role, DISABLE TRIGGER, EXECUTE'
        data['tables']['public.audit_log'][0]['diff'] = '{"example":"' + words + '"}'
        data['tables']['public.audit_log'][0]['action'] = "line\n\\.\t\r\\copy"
        expected = []
        rel.restore(data, empty(), expected.append)
        db = Mock(destination=True)
        try:
            rel.restore(data, empty(), lambda sql: Database.execute(db, sql))
        except SafeFailure as error:
            self.fail(f'generated transaction with escaped COPY data refused: {error}')
        db._psql.assert_called_once()
        sql = db._psql.call_args.args[0]
        self.assertIn(words, sql, 'COPY payload modified or dropped')
        self.assertIn(rel.CHECK_FKS, sql, 'foreign-key check missing')
        self.assertTrue(sql.endswith('COMMIT;\n'), 'restore not committed')
        self.assertIn(r'line\n\\.\t\r\\copy', sql)
        self.assertIn('COPY pg_temp.reviewed_catalog FROM STDIN;', sql)
        self.assertEqual(sql.count(rel._assert_sql("current_setting('session_replication_role')='origin'")), 2)
        db.owner.confirm.assert_called_once_with('execute guarded production transaction', digest(expected[0]), paid=True)
        db._psql.assert_called_once_with(expected[0], True)

    def generated(self):
        scripts = []
        rel.restore(source(), empty(), scripts.append)
        return scripts[0]

    def refused(self, sql, destination=True):
        from production_transfer import Database

        db = Mock(destination=destination)
        with self.assertRaises(SafeFailure) as caught:
            Database.execute(db, sql)
        self.assertEqual(str(caught.exception), 'Only a guarded destination transaction is allowed.')
        db.owner.confirm.assert_not_called()
        db._psql.assert_not_called()

    def test_dynamic_context(self):
        import re

        for name in ('EMPTY_STORES', 'CHECK_FKS'):
            block = getattr(rel, name)
            for expr in re.findall(r'EXECUTE format.*? INTO \w+;', block, re.S):
                for change in ('', expr * 2, expr.replace('SELECT EXISTS', 'SELECT NOT EXISTS'),
                               expr + " EXECUTE 'SELECT 1';"):
                    with self.subTest(name=name, change=change), patch.object(rel, name, block.replace(expr, change)):
                        self.refused(self.generated())
                moved = block.replace(expr, '').replace('BEGIN', 'BEGIN ' + expr)
                with patch.object(rel, name, moved):
                    self.refused(self.generated())

    def test_copy_framing(self):
        sql = self.generated()
        header = 'COPY pg_temp.reviewed_catalog FROM STDIN;'
        self.refused(sql.replace('COPY pg_temp.x_public_audit_log', 'COPY pg_temp.x_unknown'))
        for replacement in (
            r'\gexec', r'\i file', 'COPY pg_temp.x_unknown FROM STDIN;', header + ' ',
            'DO $$ BEGIN\n' + header + '\nEXECUTE dangerous;\n\\.\nEND $$;',
            "SELECT 'unterminated\n" + header, '/*\n' + header, '$tag$\n' + header,
            '\\.\n' + header, header + '\n\\copy', header + '\nextra',
        ):
            with self.subTest(replacement=replacement):
                self.refused(sql.replace(header, replacement))
        for replacement in ('', '\\. ', '\\.\n\\.', '\\! echo private', '\\.\r'):
            with self.subTest(terminator=replacement):
                self.refused(sql.replace('\n\\.\n', '\n' + replacement + '\n', 1))
        self.refused(sql.replace('\n\\.\n', '\tbad\n\\.\n', 1))
        self.refused(sql.replace('\n\\.\n', '\\!bad\n\\.\n', 1))
        self.refused(sql.replace('\n\\.\n', '\rbad\n\\.\n', 1))
        for cell in ('\x00', r'\.x'):
            with self.subTest(cell=cell):
                self.refused(sql.replace(header + '\n', header + '\n' + cell, 1))

    def test_restore_lock(self):
        sql = self.generated()
        mode = 'IN SHARE ROW EXCLUSIVE MODE NOWAIT;'
        for weaker in ('IN ACCESS SHARE MODE NOWAIT;', 'IN SHARE ROW EXCLUSIVE MODE;'):
            with self.subTest(lock=weaker):
                self.refused(sql.replace(mode, weaker, 1))

        # Omit both the lock entry and all corresponding staging and verification SQL.
        order = rel._order(source()['catalog'])
        order.remove('public.audit_log')
        with patch.object(rel, '_order', return_value=order):
            self.refused(self.generated())

    def test_destination_only_and_begin_required(self):
        sql = self.generated()
        self.refused(sql, False)
        self.refused(sql.replace('BEGIN ISOLATION LEVEL READ COMMITTED;', 'BEGIN;'))
        self.refused(sql.removesuffix('COMMIT;\n'))
        self.refused(sql + 'COMMIT;\n')
        self.refused(sql + 'SELECT 1;\n')
        self.refused(sql.replace('COMMIT;\n', 'ROLLBACK;\n'))

    def test_restore_refuses_replica_setting(self):
        sql = self.generated()
        for command in [
            ' ALTER TABLE history DISABLE TRIGGER ALL;',
            ' ALTER TABLE history ENABLE REPLICA TRIGGER protected;',
            ' ALTER TABLE history ENABLE ALWAYS TRIGGER protected;',
            ' DROP TRIGGER protected ON history;',
            ' SET SESSION AUTHORIZATION postgres;',
            ' RESET ALL;',
            " DO $test$ BEGIN\n EXECUTE 'SELECT 1'; END $test$;",
            rel.CHECK_FKS.replace('EXECUTE format', "EXECUTE 'SELECT 1'; EXECUTE format"),
            ' ALTER ROLE postgres SET work_mem TO DEFAULT;',
            ' ALTER DATABASE postgres SET work_mem TO DEFAULT;',
            "SELECT set_config('session_'||'replication_role','replica',true);",
            r'SET U&"session\005freplication_role" TO replica;',
            '\nCOPY pg_temp.x_a FROM STDIN;\nmissing terminator\n',
            ' SET SESSION session_replication_role=replica;',
            "SELECT pg_catalog.set_config('session_replication_role','replica',true);",
            'SET/**/LOCAL/* split */session_replication_role=replica;',
            'ALTER ROLE postgres SET session_replication_role TO replica;',
            'ALTER DATABASE postgres SET session_replication_role TO replica;',
            '\nSET LOCAL "session_replication_role" TO replica;',
            'COMMIT; BEGIN;',
            'END; START TRANSACTION;',
            'COMMIT/**/AND CHAIN;',
            'ALTER/**/ROLE postgres RESET ALL;',
            'CREATE FUNCTION f() RETURNS void LANGUAGE SQL AS $$ SELECT 1 $$;',
            'CREATE OR REPLACE FUNCTION f() RETURNS void LANGUAGE SQL AS $$ SELECT 1 $$;',
            'DO $$ BEGIN COMMIT; END $$;',
            'SET ROLE postgres;',
        ]:
            with self.subTest(command=command[:62]):
                self.refused(sql.replace('\nCOMMIT;', '\n' + command + '\nCOMMIT;'))

    def test_changed_procedural_guard(self):
        original = rel._assert_sql

        def changed(condition):
            return original(condition).replace('BEGIN IF', 'BEGIN COMMIT; IF')

        with patch.object(rel, '_assert_sql', changed):
            self.refused(self.generated())

    def test_low_entropy(self):
        for key in [bytes(32), b'a' * 32, b'abcd' * 8]:
            with self.assertRaisesRegex(SafeFailure, 'independent encryption key'):
                Archive(self.root, key, BINDING)

    def test_container_rbac(self):
        import production_receipt as control
        from production_authority import role_inventory

        policy = dict(subscription_id='sub', backend_resource_group='rg', backend_storage_account='store',
                      owner_object_id='operator')
        owner = Mock(review={}, policy=policy)
        sub = '/subscriptions/sub'
        scope = sub + '/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/store/blobServices/default/containers/release-control'
        provider = '/providers/Microsoft.Authorization/'

        def row(target, user, role, digit):
            return dict(id=target + provider + 'roleAssignments/00000000-0000-0000-0000-' + digit * 12,
                        properties=dict(scope=target, principalId=user, principalType='User',
                                        roleDefinitionId=sub + provider + 'roleDefinitions/' + role))

        owners = [row(sub, user, '8e3af657-a8ff-443c-a75c-2fe8c4bcb635', digit)
                  for user, digit in [('operator', '1'), ('second', '2')]]
        grant = row(scope, 'operator', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe', '3')
        pin = digest(dict(operator='operator', owners=role_inventory(dict(value=owners))))
        self.enterContext(patch.object(control, 'CONTROL_OWNERS', pin))

        def verify(items, *, refresh=True):
            response = dict(value=items)
            if refresh:
                owner.review['control_assignments'] = role_inventory(response)
            with patch.object(control, 'azure', return_value=response) as read:
                control.verify_container_roles(owner)
                self.assertIn(scope + provider + 'roleAssignments?api-version=2022-04-01&$filter=atScope()',
                              read.call_args.args[-1])

        verify([grant, *reversed(owners)])
        with self.assertRaisesRegex(SafeFailure, 'differ from review'):
            verify([*owners, row(scope, 'operator', control.BLOB_CONTRIBUTOR, '4')], refresh=False)
        with self.assertRaisesRegex(SafeFailure, 'Missing operator'):
            verify(owners)
        for items in ([owners[0], grant], [*owners, owners[1], grant], [*owners, grant, grant],
                      [*owners, grant, row(scope, 'qa', control.BLOB_CONTRIBUTOR, '4')]):
            with self.assertRaises(SafeFailure):
                verify(items)
        for index in (0, 1, 2):
            for key, value in [('principalId', 'qa'), ('principalType', 'ServicePrincipal'),
                               ('roleDefinitionId', 'other'), ('scope', sub + '/other'),
                               ('delegatedManagedIdentityResourceId', 'qa'), ('condition', 'unexpected'),
                               ('conditionVersion', '2.0')]:
                changed = deepcopy([*owners, grant])
                changed[index]['properties'][key] = value
                with self.subTest(index=index, key=key), self.assertRaises(SafeFailure):
                    verify(changed)
            changed = deepcopy([*owners, grant])
            changed[index]['id'] = 'other'
            with self.assertRaises(SafeFailure):
                verify(changed)
        with patch.dict(policy, owner_object_id='second'), self.assertRaises(SafeFailure):
            verify([*owners, row(scope, 'second', control.BLOB_CONTRIBUTOR, '3')])

    def test_snapshot_clock_and_restriction_retention(self):
        manifest = self.seal()
        from production_capture import load_capture

        snapshots, _ = load_capture(self.archive, BINDING, manifest)
        self.assertEqual(snapshots['snapshot_at'], self.qa.snapshot['snapshot_at'])
        self.assertNotEqual(snapshots['snapshot_at'], BINDING['cutoff'])
        restore(self.archive, BINDING, manifest, self.dest, self.remote)
        account = snapshots['tables']['auth.users'][0]
        self.assertEqual(self.remote.state['original_bans'][account['id']], account['banned_until'])
        self.remote.state['original_bans'] = {}
        with self.assertRaisesRegex(SafeFailure, 'Original account restrictions'):
            restore(self.archive, BINDING, manifest, self.dest, self.remote, verify_only=True)

    def test_activation_requires_both_post_open_results(self):
        from production_qualification import require_availability

        monitoring = fixture()['monitoring']
        require_availability(monitoring)
        monitoring['tests']['web']['locations_passed'].pop()
        with self.assertRaisesRegex(SafeFailure, 'availability test'):
            require_availability(monitoring)

    def test_authority_pin_lost_or_replayed(self):
        db = Mock()
        p = plan()
        owner = SimpleNamespace(review=dict(probe_sha256=digest(p)))
        save_private(self.root / 'probe-plan.json', p)
        with self.assertRaisesRegex(SafeFailure, 'private regular'):
            proof.verify_probe(self.root, owner, fixture(), db)
        owner.review['probe_sha256'] = 'a' * 64
        with self.assertRaisesRegex(SafeFailure, 'Probe plan changed'):
            proof.verify_probe(self.root, owner, fixture(), db)
        db.query.assert_not_called()
