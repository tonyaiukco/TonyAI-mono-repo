"""Deterministic admission and fidelity tests using only local synthetic data."""

import contextlib
import hashlib
import hmac
import io
import json
import re
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_relational as rel
import production_transfer
from pooler import SafeFailure


def add(snapshot, table, **attrs):
    row = dict.fromkeys(rel.COLUMNS[table])
    row.update(attrs)
    snapshot['tables'][table].append(row)
    return row


def empty():
    cols = {table: dict.fromkeys(fields, 'text') for table, fields in rel.COLUMNS.items()}
    for key, attributes in rel.OMIT.items():
        cols['auth.' + key].update(dict.fromkeys(attributes.split(), 'text'))
    cols['public.audit_log']['diff'] = 'jsonb'
    cols['public._prisma_migrations'] = {}
    triggers = [
        ['public.' + t, name, 'A', 'synthetic']
        for t, name in (
            ('organisations', 'claim_organisation_identity'),
            ('factor_releases', 'factor_releases_before_insert'),
            ('activity_records', 'activity_records_snapshot_immutable'),
            ('invitations', 'invitations_retired'),
        )
    ]
    catalog = dict(
        columns=cols,
        auth_version='fixture',
        version='170012',
        migrations=[['fixture', 'abc']],
        pending=False,
        sequences=0,
        triggers=triggers,
        origin=True,
        history=True,
        privileges=['test'],
        foreign_keys=[['public.profiles', 'public.organisations', 'synthetic', True]],
    )
    return dict(
        format=rel.FORMAT,
        snapshot_at='2026-12-16 01:02:03+00',
        tables={t: [] for t in rel.COLUMNS},
        catalog=catalog,
        demo_clear=True,
        unsupported_auth=False,
        credentials=False,
    )


def source():
    data = empty()
    data['credentials'] = True
    uid, org = str(uuid4()), str(uuid4())
    email = 'one@example.invalid'
    add(
        data,
        'auth.users',
        id=uid,
        role='authenticated',
        aud='authenticated',
        email=email,
        raw_app_meta_data='{"provider":"email","providers":["email"]}',
        raw_user_meta_data='{}',
        is_sso_user='false',
        is_anonymous='false',
        encrypted_password='$2a$10$' + '.' * 53,
        banned_until='2030-01-01 00:00:00+00',
    )
    add(
        data,
        'auth.identities',
        id=str(uuid4()),
        provider='email',
        user_id=uid,
        provider_id=uid,
        identity_data=json.dumps(dict(sub=uid, email=email)),
    )
    add(data, 'public.profiles', id=uid, email=email, disabled_at='2026-01-01', organisation_id=org)
    add(data, 'public.organisations', id=org, archived_at='2026-01-01')
    add(data, 'public.issued_organisation_ids', id=org)
    add(data, 'public.fuel_dedupe_keys', organisation_id=org, secret=r'\x' + 'a1' * 32)
    add(data, 'public.audit_log', organisation_id=org, diff='{"marker":"exact"}')
    return data


def key(data):
    return data['tables']['public.fuel_dedupe_keys'][0]['secret']


def restored(data):
    copy = deepcopy(data)
    copy['credentials'] = False
    return copy


class Relational(unittest.TestCase):
    def historical_refusal(self, data, target, reasons):
        execute = Mock()
        with self.assertRaises(SafeFailure) as failure:
            rel.restore(data, target, execute)
        self.assertEqual(str(failure.exception), 'Historical restore blocked by ' + ', '.join(sorted(reasons)) + '.')
        execute.assert_not_called()

    def test_reference_multisets(self):
        for name, field in [
            ('factor_releases', 'sealed_at'), ('factor_release_events', 'occurred_at'),
            ('factor_parameters', 'id'), ('unit_conversions', 'id'), ('emission_factors', 'id'),
            ('invitations', 'accepted_at'), ('reviewed_notices', 'published_at'),
        ]:
            table = 'public.' + name
            with self.subTest(table=table):
                data, target = source(), empty()
                row = add(data, table, **{field: 'original'})
                self.historical_refusal(data, target, [table])
                target['tables'][table] = [deepcopy(row)]
                self.historical_refusal(data, target, [table])
                target['tables'][table].append(deepcopy(row))
                self.historical_refusal(data, target, [table])
                target['tables'][table].pop()
                target['tables'][table][0][field] = 'changed'
                self.historical_refusal(data, target, [table])

    def test_historical_dependencies(self):
        groups = [
            ('report_issuances', dict(id='issue', dataset_id='data'), 'report_issuances_guard'),
            ('report_datasets', dict(id='data', boundary_id='version'), 'report_datasets_guard'),
            ('inventory_boundaries', dict(id='version', frozen_at='original'), 'inventory_boundaries_frozen'),
        ]
        for mask in range(1, 8):
            data = source()
            reasons = []
            for bit, (table, attrs, reason) in enumerate(groups):
                if mask & (1 << bit):
                    add(data, 'public.' + table, **attrs)
                    reasons.append(reason)
            with self.subTest(mask=mask):
                self.historical_refusal(data, empty(), reasons)

    def test_historical_image(self):
        data = source()
        add(data, 'public.inventory_boundaries', id='version', frozen_at='freeze', decided_at='decision')
        add(data, 'public.inventory_boundary_sites', boundary_id='version', location_name='historic')
        add(data, 'public.inventory_boundary_subsidiaries', boundary_id='version', subsidiary_name='original')
        add(data, 'public.boundary_declarations', id='declaration', source_boundary_id='version')
        add(data, 'public.boundary_declaration_cells', declaration_id='declaration', applicability='included')
        add(data, 'public.report_datasets', id='dataset', boundary_id='version', content='{"original":true}')
        add(data, 'public.report_issuances', id='issue', dataset_id='dataset', issued_at='issued')
        data['tables']['public.audit_log'][0].update(entity='report_issuance', entity_id='issue')
        rel.reconcile(data, restored(data))
        for name, fields in [
            ('inventory_boundaries', 'id frozen_at decided_at'),
            ('inventory_boundary_sites', 'location_name'),
            ('inventory_boundary_subsidiaries', 'subsidiary_name'),
            ('boundary_declarations', 'source_boundary_id'),
            ('boundary_declaration_cells', 'applicability'),
            ('report_datasets', 'boundary_id content'),
            ('report_issuances', 'issued_at dataset_id'),
            ('audit_log', 'entity_id'),
        ]:
            for field in fields.split():
                actual = restored(data)
                actual['tables']['public.' + name][0][field] = 'changed'
                with self.subTest(name=name, field=field), self.assertRaisesRegex(
                    SafeFailure, r'^Private row reconciliation failed\.$'
                ):
                    rel.reconcile(data, actual)

    def test_invitation_disposition(self):
        at = '2026-12-16 01:02:03.500000+00'
        base = dict(issued_at='2026-12-15 01:02:03.500000+00', expiry_basis='issuance', expires_at=at,
                    profile_id='private', organisation_id='tenant', open_key='private:tenant')
        for change, category in [
            ({}, 'expired_open'),
            (dict(expires_at='2026-12-16 01:02:03.499999+00'), 'expired_open'),
            (dict(expires_at='2026-12-16 01:02:03.500001+00'), 'unexpired'),
            (dict(expiry_basis='auth_link', expires_at=None), 'legacy'),
            (dict(issued_at='2026-12-16 01:02:03.500001+00', expires_at='2026-12-17 01:02:03+00'), 'unclassified'),
            (dict(expiry_basis='auth_link'), 'unclassified'),
            (dict(expires_at=None), 'unclassified'),
            (dict(expires_at=base['issued_at']), 'unclassified'),
            (dict(open_key=None), 'unclassified'),
            (dict(open_key='other'), 'unclassified'),
            (dict(used_at=at), 'unclassified'),
            (dict(open_key=None, used_at=at, cancelled_at=at), 'unclassified'),
            (dict(open_key=None, cancelled_at='bad'), 'unclassified'),
            (dict(open_key=None, used_at='2026-12-17 01:02:03.500000+00'), 'unclassified'),
            *[(dict(open_key=None, **{field: at}), None) for field in ('used_at', 'superseded_at', 'cancelled_at')],
        ]:
            data = source()
            data['snapshot_at'] = at
            add(data, 'public.invitation_issuances', **{**base, **change})
            original = deepcopy(data)
            with self.subTest(change=change):
                if category:
                    with self.assertRaises(SafeFailure) as failure:
                        rel.validate_source(data)
                    self.assertEqual(str(failure.exception),
                                     'Outstanding QA invitations require disposition before capture. ' + category + '=1')
                else:
                    try:
                        rel.validate_source(data)
                    except SafeFailure as error:
                        self.fail(str(error))
                self.assertEqual(data, original)

    def test_intent_disposition(self):
        at = '2026-12-16 01:02:03.500000+00'
        earlier = '2026-12-16 01:02:03.499999+00'
        later = '2026-12-16 01:02:03.500001+00'
        base = dict(kind='delete', attempts='1', next_attempt_at=at, created_at='2026-12-16 00:47:03.500000+00',
                    object_path='private', claimed_until=None)
        upload = dict(kind='upload', attempts='0')
        for change, category in [
            (upload, 'upload_grace'),
            (dict(upload, created_at='2026-12-16 00:47:03.499999+00'), 'upload_stale'),
            (dict(upload, created_at='2026-12-16 00:47:03.500001+00'), 'upload_grace'),
            (dict(claimed_until=at), 'delete_leased'),
            (dict(claimed_until=later), 'delete_leased'),
            (dict(claimed_until=earlier), 'delete_retry_due'),
            (dict(claimed_until=later, next_attempt_at=later), 'delete_leased'),
            (dict(claimed_until=earlier, next_attempt_at=later), 'delete_retry_waiting'),
            (dict(next_attempt_at=earlier), 'delete_retry_due'),
            (dict(next_attempt_at=at), 'delete_retry_due'),
            (dict(next_attempt_at=later), 'delete_retry_waiting'),
            (dict(attempts='0'), 'delete_initial_due'),
            (dict(attempts='0', next_attempt_at=later), 'delete_initial_waiting'),
            (dict(attempts='-1'), 'unclassified'),
            (dict(attempts='0', claimed_until=at), 'unclassified'),
            (dict(upload, claimed_until=later), 'unclassified'),
            (dict(next_attempt_at='2026-12-16 00:47:03.499999+00'), 'unclassified'),
            (dict(kind='upload'), 'unclassified'),
            (dict(claimed_until='bad'), 'unclassified'),
            (dict(next_attempt_at=None), 'unclassified'),
            (dict(created_at=later), 'unclassified'),
            (dict(kind='private'), 'unclassified'),
        ]:
            data = source()
            data['snapshot_at'] = at
            add(data, 'public.storage_intents', **{**base, **change})
            original = deepcopy(data)
            with self.subTest(change=change):
                with self.assertRaises(SafeFailure) as failure:
                    rel.validate_source(data)
                self.assertEqual(str(failure.exception), 'Unsettled upload, cleanup or import. ' + category + '=1')
                self.assertEqual(data, original)

    def test_mixed_pending(self):
        data = source()
        for state in ('draft', 'discarded', 'sent'):
            add(data, 'public.import_batches', status='processing', source='bulk', state=state)
        try:
            rel.validate_source(data)
        except SafeFailure as error:
            self.fail(str(error))
        add(data, 'public.import_batches', status='processing', source='other', state='draft')
        with self.assertRaisesRegex(SafeFailure, r'^Unsettled upload, cleanup or import\.$'):
            rel.validate_source(data)
        for _ in range(2):
            add(data, 'public.storage_intents', kind='unknown', object_path='private', last_error='private')
        add(data, 'public.invitation_issuances', recipient_email='private', open_key='private')
        add(data, 'public.invitation_issuances', issued_at=data['snapshot_at'], expiry_basis='auth_link',
            profile_id='private', organisation_id='org', open_key='private:org')
        query = Mock(return_value=data)
        with self.assertRaises(SafeFailure) as failure:
            rel.capture(query)
        query.assert_called_once()
        self.assertEqual(str(failure.exception),
                         'Outstanding QA invitations require disposition before capture. legacy=1, unclassified=1'
                         ' | Unsettled upload, cleanup or import. unclassified=2')
        history = ' '.join((rel.HERE / 'production_history_check.sql').read_text().split())
        self.assertIn('EXISTS (SELECT FROM public.invitation_issuances WHERE open_key IS NOT NULL '
                      'OR (used_at IS NULL AND superseded_at IS NULL AND cancelled_at IS NULL)) '
                      'AS outstanding_invitation, EXISTS (SELECT FROM public.storage_intents) AS unsettled_storage', history)

    def test_private_projection(self):
        query = Mock(return_value=source())
        rel.capture(query)
        sql = query.call_args[0][0]
        self.assertIn('REPEATABLE READ READ ONLY', sql)
        self.assertIn('t."secret"::text', sql)
        self.assertIn('t."encrypted_password"::text', sql)
        self.assertIn('seed_auth_users', sql)
        self.assertEqual(query.call_count, 1)
        self.assertEqual(len(rel.APP), 58)

    def test_auth_restrictions(self):
        data = source()
        actual = restored(data)
        rel.reconcile(data, actual)
        self.assertEqual(actual['tables']['auth.users'][0]['banned_until'], '2030-01-01 00:00:00+00')
        self.assertEqual(data['tables']['auth.users'][0]['banned_until'], '2030-01-01 00:00:00+00')
        for table, patch, reason in [
            ('auth.users', {'role': 'service_role'}, 'Unsupported Auth identity'),
            ('auth.users', {'encrypted_password': 'should not transfer'}, 'Unsupported password verifier'),
            ('auth.users', {'raw_user_meta_data': '{"name":{"token":"x"}}'}, 'Relational inventory'),
            ('auth.users', {'is_sso_user': 'true'}, 'Unsupported Auth identity'),
            ('auth.identities', {'provider': 'google'}, 'Unsupported provider or broken identity link'),
            ('auth.identities', {'user_id': str(uuid4())}, 'Unsupported provider or broken identity link'),
            (
                'public.profiles',
                {'auth_sync_pending_since': '2026-01-01'},
                'Missing Auth user or unsettled profile',
            ),
            ('public.audit_log', {'diff': '{"a":[{"access_token":"x"}]}'}, 'Credential-bearing payload'),
        ]:
            with self.subTest(table=table):
                broken = deepcopy(data)
                broken['tables'][table][0].update(patch)
                with self.assertRaisesRegex(SafeFailure, reason):
                    rel.validate_source(broken)
        add(data, 'public.invitation_issuances', open_key='open')
        with self.assertRaisesRegex(SafeFailure, 'Outstanding QA invitations'):
            rel.validate_source(data)

    def test_verifier_and_restrictions(self):
        for ban in (None, '2000-01-01 00:00:00+00', '2035-01-01 00:00:00+00'):
            for password in (None, '', '$2b$10$' + '.' * 53):
                data = source()
                data['tables']['auth.users'][0].update(encrypted_password=password, banned_until=ban)
                rel.reconcile(data, restored(data))
                scripts = []
                rel.restore(data, empty(), scripts.append)
                try:
                    production_transfer._guard_transaction(scripts[0])
                except SafeFailure as error:
                    self.fail(str(error))
                changed = restored(data)
                changed['tables']['auth.users'][0]['encrypted_password'] = '' if password is None else None
                with self.assertRaisesRegex(SafeFailure, 'Private row reconciliation'):
                    rel.reconcile(data, changed)
        data['tables']['auth.users'][0]['banned_until'] = '9999-12-31 00:00:00+00'
        with self.assertRaisesRegex(SafeFailure, 'Legacy transfer'):
            rel.validate_source(data)
        with self.assertRaises(SafeFailure):
            rel.validate_source(dict(source(), format='v1'))

    def test_disallowed_input(self):
        for mutate, reason in [
            (lambda d: d.update(demo_clear=False), 'Demo or unsupported'),
            (lambda d: d.update(unsupported_auth=True), 'Demo or unsupported'),
            (lambda d: d['catalog'].update(sequences=1), 'Unsupported provider'),
            (lambda d: d['catalog'].update(origin=False), 'Unsupported provider'),
            (lambda d: d['catalog']['columns'].update({'public.unknown': {}}), 'Relational inventory'),
            (
                lambda d: d['catalog']['columns']['auth.users'].update(new_field='text'),
                'Unclassified or missing',
            ),
            (lambda d: d['catalog']['columns']['public.profiles'].pop('id'), 'Unclassified or missing'),
            (lambda d: d['catalog']['triggers'][0].__setitem__(2, 'D'), 'Required integrity trigger'),
            (lambda d: add(d, 'public.storage_intents', kind='upload'), 'Unsettled upload'),
            (lambda d: add(d, 'public.import_batches', status='processing'), 'Unsettled upload'),
        ]:
            data = source()
            mutate(data)
            with self.assertRaisesRegex(SafeFailure, reason):
                rel.validate_source(data)

    def test_baseline_and_catalog_drift(self):
        for change, reason in [
            (lambda d: d['catalog'].update(auth_version='new'), 'Database, migration'),
            (lambda d: d['catalog'].update(version='170011'), 'Database, migration'),
            (lambda d: d['catalog'].update(privileges=['other']), 'Database, migration'),
            (lambda d: d.update(credentials=True), 'Database, migration'),
            (lambda d: add(d, 'public.audit_log'), 'Unexpected target content'),
            (
                lambda d: add(d, 'public.reviewed_notices'),
                'Historical restore blocked by public.reviewed_notices',
            ),
        ]:
            target = empty()
            change(target)
            execute = Mock()
            with self.assertRaisesRegex(SafeFailure, reason):
                rel.restore(source(), target, execute)
            execute.assert_not_called()
        for table, attrs, reason in [
            ('public.invitations', {}, 'public.invitations'),
            ('public.factor_releases', {'sealed_at': 'old'}, 'public.factor_releases'),
            ('public.inventory_boundaries', {'frozen_at': 'old'}, 'inventory_boundaries_frozen'),
            ('public.report_issuances', {}, 'report_issuances_guard'),
        ]:
            data = source()
            add(data, table, **attrs)
            with self.assertRaisesRegex(SafeFailure, reason):
                rel.validate_target(data, empty())

    def test_repeat_digest_and_sole_protected_key(self):
        data = source()
        org = data['tables']['public.organisations'][0]['id']

        # Same separator and inner hash as apps/api/src/bulk-uploads/digest.ts.
        def digest(snapshot):
            inner = hashlib.sha256(b'bulk\x1fElectricity\x1ffixture').digest()
            return hmac.digest(bytes.fromhex(key(snapshot)[2:]), inner, 'sha256').hex()

        add(data, 'public.bulk_rows', organisation_id=org, dedupe_digest=digest(data))
        expected = restored(data)
        rel.reconcile(data, expected)
        self.assertEqual(digest(data), digest(expected))
        expected['tables']['public.fuel_dedupe_keys'][0]['secret'] = r'\x' + 'ab' * 32
        self.assertNotEqual(digest(data), digest(expected))
        with self.assertRaisesRegex(SafeFailure, 'Private row reconciliation failed'):
            rel.reconcile(data, expected)
        for malformed in [r'\x00', '', None, r'\x' + 'g1' * 32]:
            bad = deepcopy(data)
            bad['tables']['public.fuel_dedupe_keys'][0]['secret'] = malformed
            with self.assertRaisesRegex(SafeFailure, 'Invalid protected organisation data'):
                rel.validate_source(bad)
        data['tables']['public.fuel_dedupe_keys'].clear()
        with self.assertRaisesRegex(SafeFailure, 'Missing protected organisation data'):
            rel.validate_source(data)
        data['tables']['public.bulk_rows'].clear()
        add(data, 'public.fuel_rows', organisation_id=org)
        with self.assertRaisesRegex(SafeFailure, 'Missing protected organisation data'):
            rel.validate_source(data)

    def test_private_errors_no_retry_and_no_psql_injection(self):
        data = source()
        data['tables']['public.profiles'][0]['full_name'] = '\n\\.\r\n\\echo escaped\t'
        verifier = data['tables']['auth.users'][0]['encrypted_password']
        action = Mock(side_effect=RuntimeError(key(data) + verifier))
        output = io.StringIO()
        with contextlib.redirect_stderr(output), contextlib.redirect_stdout(output):
            with self.assertRaisesRegex(SafeFailure, 'Private database operation failed') as failure:
                rel.restore(data, empty(), action)
        self.assertNotIn(key(data), str(failure.exception))
        self.assertFalse(verifier in str(failure.exception))
        self.assertEqual(output.getvalue(), '')
        self.assertEqual(action.call_count, 1)
        script = action.call_args[0][0]
        self.assertNotIn('\n\\echo escaped', script)
        self.assertNotIn('SET LOCAL session_replication_role', script)
        self.assertIn('EXCEPT ALL', script)
        self.assertTrue(script.endswith('COMMIT;\n'))

    def test_storage(self):
        data = source()
        reference = add(
            data, 'public.evidence', storage_path='owned', size_bytes='7', sha256='a', mime_type='image/png'
        )
        index = {
            ('evidence', 'owned'): dict(size=7, sha256='a', mime='image/png'),
            ('evidence', 'unreferenced'): dict(size=2, sha256='b', mime='image/jpeg'),
        }
        rel.validate_storage(data, index)
        for patch in [{'storage_path': 'missing'}, {'size_bytes': '9'}, {'sha256': 'new'}]:
            original = reference.copy()
            reference.update(patch)
            with self.assertRaisesRegex(SafeFailure, 'Missing or inconsistent linked Storage object'):
                rel.validate_storage(data, index)
            reference.update(original)
        add(data, 'public.import_batches', id='old', organisation_id='one', source='bulk', state='discarded')
        with self.assertRaisesRegex(SafeFailure, 'Undocumented import source removal'):
            rel.validate_storage(data, index)
        add(
            data,
            'public.audit_log',
            entity='import_batch',
            entity_id='old',
            organisation_id='one',
            diff='{"bulk":{"reason":"intake_expired","fileRemoved":true}}',
        )
        rel.validate_storage(data, index)

    def refused(self, data, reason):
        execute = Mock()
        with self.assertRaisesRegex(SafeFailure, reason):
            rel.restore(data, empty(), execute)
        execute.assert_not_called()

    def test_trigger_specific_refusals(self):
        for table, fields, reason in [
            ('locations', dict(subsidiary_id='group'), 'locations_company_holds_records'),
            ('activity_records', dict(subsidiary_id='group'), 'activity_records_entity_open'),
            ('activity_records', dict(fuel_batch_id='batch'), 'activity_records_fuel_batch_step'),
            ('user_subsidiary_access', dict(subsidiary_id='associate'), 'user_subsidiary_access_assignable'),
            ('user_subsidiary_access', dict(subsidiary_id='group'), 'user_subsidiary_access_assignable'),
            ('reporting_year_closure_exclusions', dict(closure_id='c'), 'guard_year_exclusion_insert'),
            (
                'invitation_issuances',
                dict(open_key='pending', used_at='earlier'),
                'Outstanding QA invitations',
            ),
        ]:
            data = source()
            add(data, 'public.subsidiaries', id='group', node_type='sector_group')
            add(data, 'public.subsidiaries', id='associate', control='associate')
            add(data, 'public.reporting_year_closures', id='c', scope='company')
            add(data, 'public.' + table, **fields)
            with self.subTest(table=table, reason=reason):
                self.refused(data, reason)

    def test_validated_foreign_keys_and_credential_reconciliation(self):
        data = source()
        actual = restored(data)
        actual['credentials'] = True
        with self.assertRaisesRegex(SafeFailure, 'authorization drift'):
            rel.reconcile(data, actual)
        data['catalog']['foreign_keys'][0][-1] = False
        self.refused(data, 'unvalidated_foreign_keys')

    def test_audit_trigger_predicate_and_parent_order(self):
        order = rel._order(empty()['catalog'])
        self.assertLess(order.index('public.organisations'), order.index('public.audit_log'))
        for entity, action, diff in [
            ('activity_record', 'approve', {}),
            ('fuel_batch', 'self_approve', {}),
            ('fuel_batch', 'reject', {}),
            ('activity_record', 'update', {'transition': {'to': 'approved'}}),
            ('activity_record', 'update', {'transition': {'to': 'rejected'}}),
            ('activity_record', 'update', {'before': {'calculation': {'factorId': 'x', 'tCo2e': 0}}}),
            ('activity_record', 'create', {'after': {'calculation': {'factorId': 'x', 'tCo2e': 2.5}}}),
            ('activity_record', 'reprice', {'before': {'tCo2e': 0}}),
        ]:
            for org in (None, 'orphan'):
                with self.subTest(entity=entity, action=action, org=org):
                    data = source()
                    add(
                        data,
                        'public.audit_log',
                        entity=entity,
                        action=action,
                        organisation_id=org,
                        diff=json.dumps(diff),
                    )
                    self.refused(data, 'lock_review_audit_organisation')
        data = source()
        for factor, number in [('', 0), ('x', False), ('x', '0'), (1, 0)]:
            add(
                data,
                'public.audit_log',
                entity='activity_record',
                action='update',
                diff=json.dumps(dict(before=dict(calculation=dict(factorId=factor, tCo2e=number)))),
            )
        add(data, 'public.audit_log', entity='profile', action='approve')
        rel.validate_target(data, empty())

    def test_reporting_entity_matches_insert_only(self):
        for role, central, party, reporter, valid in [
            (None, False, None, None, True),
            (None, False, 'company_user', None, False),
            ('standard_user', False, None, None, False),
            ('standard_user', False, 'company_user', None, True),
            ('standard_user', False, 'central_reporter', None, False),
            ('standard_user', True, 'central_reporter', None, True),
            ('standard_user', True, 'company_user', None, True),
            ('super_admin', True, None, None, True),
            ('super_admin', True, 'central_reporter', None, True),
            ('super_admin', False, 'company_user', None, False),
            (None, True, None, None, False),
            (None, True, 'central_reporter', None, True),
            (None, False, 'central_reporter', None, False),
            (None, False, None, 'company', False),
            (None, False, None, 'other', False),
        ]:
            data = source()
            company = dict(subsidiary_id='company')
            add(data, 'public.organisation_memberships', role='masterkey', profile_id='master')
            if role:
                add(
                    data,
                    'public.user_subsidiary_access',
                    user_id='author',
                    kind='assigned',
                    role=role,
                    **company,
                )
            if central:
                add(
                    data,
                    'public.user_subsidiary_access',
                    user_id='author',
                    kind='central_reporter',
                    **company,
                )
            add(
                data,
                'public.activity_records',
                created_by='author',
                entry_party=party,
                reported_by_subsidiary_id=reporter,
                **company,
            )
            with self.subTest(role=role, central=central, party=party, reporter=reporter):
                if valid:
                    rel.validate_target(data, empty())
                else:
                    self.refused(data, 'activity_records_reporting_entity')

    def test_version_query_uses_exact_capture_catalog(self):
        query = (rel.HERE / 'production_version_check.sql').read_text()
        self.assertIn(rel.SETTINGS, query)
        self.assertIn(rel._catalog() + ' AS evidence', query)
        self.assertIn("sha256(convert_to(evidence::text,'UTF8'))", query)

    def test_additional_insert_guards(self):
        for table, fields, reason in [
            ('inventory_boundary_subsidiaries', dict(subsidiary_id='lost'), 'boundary_require_live_node'),
            ('inventory_boundary_sites', dict(location_id='lost'), 'inventory_boundary_sites_frozen'),
            ('boundary_declaration_entities', dict(subsidiary_id='lost'), 'guard_declaration_year'),
            ('import_batches', dict(storage_path='foreign/source.csv'), 'import_batches_storage_path_fixed'),
            ('report_datasets', {}, 'report_datasets_guard'),
            ('user_subsidiary_access', dict(role='super_admin'), 'user_subsidiary_access_role_holder'),
        ]:
            data = source()
            add(data, 'public.' + table, **fields)
            with self.subTest(table=table):
                self.refused(data, reason)
        data = source()
        add(data, 'public.activity_records', activity_type='typed')
        add(data, 'public.activity_records')
        self.refused(data, 'activity_records_slot_kind')
        data = source()
        for author, kind, party, period, value in [
            ('one', 'assigned', 'company_user', 'monthly', 'January'),
            ('two', 'central_reporter', 'central_reporter', 'quarterly', 'Q1'),
        ]:
            add(data, 'public.user_subsidiary_access', user_id=author, kind=kind, role='standard_user')
            add(
                data,
                'public.activity_records',
                created_by=author,
                entry_party=party,
                reporting_period=period,
                period_value=value,
            )
        self.refused(data, 'activity_records_single_entry')

    def test_history_flag_contract(self):
        sql = (rel.HERE / 'production_history_check.sql').read_text()
        expected = """
            factor_library_history reviewed_notices_present retired_invitation_history retired_parent
            invalid_location_company closed_activity_entity unreportable_boundary_company invalid_exclusion_history
            historical_report_guard frozen_boundary_guard outstanding_invitation unsettled_storage
            unvalidated_foreign_keys orphan_review_audit fuel_batch_activity reporting_entity_drift
            unassignable_company_grant activity_records_slot_kind activity_records_single_entry report_datasets_guard
            invalid_import_batch guard_declaration_year boundary_require_live_node inventory_boundary_sites_frozen
            user_subsidiary_access_role_holder
        """.split()
        self.assertEqual(re.findall(r'\bAS\s+([a-z_]+)\s*[,;]', sql), expected, '25 ordered history flags')
        # Keep the offline build sensitive to semantic edits. The PostgreSQL
        # rehearsal independently checks the result vector for each history.
        compact = ' '.join(sql.split())
        for clause in (
            'WHERE p.retired_at IS NOT NULL) AS retired_parent',
            'HAVING count(DISTINCT entry_party)>1)',
            "m.role IN ('masterkey','auditor')",
            'b.first_month>=s.first_month AND b.last_month<=s.last_month',
        ):
            with self.subTest(predicate=clause):
                self.assertIn(clause, compact, 'changed history predicate')

    def test_sql_history_covers_capture_only_classes(self):
        sql = (rel.HERE / 'production_history_check.sql').read_text()
        for name in (
            'activity_records_slot_kind',
            'activity_records_single_entry',
            'report_datasets_guard',
            'invalid_import_batch',
            'guard_declaration_year',
            'boundary_require_live_node',
            'inventory_boundary_sites_frozen',
            'user_subsidiary_access_role_holder',
        ):
            self.assertIn(' AS ' + name, sql, 'missing history flag ' + name)

    def test_matrix_rejects_missing_or_ambiguous_trigger(self):
        from test_production_relational_postgres import (
            LocalRelationalRehearsal,
            validate_matrix,
        )

        query = Mock(return_value='')
        with self.assertRaisesRegex(AssertionError, 'matrix mismatch'):
            LocalRelationalRehearsal.assert_matrix(Mock(database=query))
        sql = query.call_args.args[1]
        for clause in (
            "n.nspname IN ('public','auth')",
            "t.tgenabled IN ('O','A')",
            "n.nspname||'.'||c.relname",
        ):
            self.assertIn(clause, sql, 'incomplete trigger inventory')

        doc = '| `public.a` | `guard` | class | policy | `test_predicate_boundaries` |'
        validate_matrix(doc, 'public.a|guard')
        for altered, observed, reason in [
            (doc, 'public.a|guard\nauth.users|guard', 'auth.users'),
            (doc, 'public.a|guard\npublic.b|guard', 'public.b'),
            (doc.replace('test_predicate_boundaries', 'test_typo'), 'public.a|guard', 'Missing matrix test'),
        ]:
            with self.assertRaisesRegex(AssertionError, reason):
                validate_matrix(altered, observed)

    def test_predicate_boundaries(self):
        record = dict(
            status='locked',
            subsidiary_id='s',
            category='c',
            reporting_year='2025',
            reporting_period='monthly',
            period_value='April',
            location_id='l',
            activity_type=None,
            entry_party='company_user',
        )
        for name, delta, want in [
            (
                'quarter',
                dict(reporting_period='quarterly', period_value='Q2', entry_party='central_reporter'),
                {'activity_records_single_entry'},
            ),
            ('voided', dict(status='voided', activity_type='x', entry_party='central_reporter'), set()),
            ('different site', dict(location_id='l2', activity_type='x'), set()),
            ('untyped author', dict(entry_party=None), set()),
            ('mixed slot', dict(activity_type='x'), {'activity_records_slot_kind'}),
        ]:
            with self.subTest(name=name):
                self.assertEqual(
                    rel._activity_conflicts([record, dict(record, **delta)]),
                    want,
                    'incorrect conflict for ' + name,
                )
        data = source()
        add(data, 'public.subsidiaries', id='s', organisation_id='org')
        add(data, 'public.boundary_declaration_entities', subsidiary_id='s', organisation_id='wrong')
        self.refused(data, 'guard_declaration_year')
        for site, first, last, reason in [
            ('missing', '2', '10', 'boundary_require_live_node'),
            ('l', '1', '10', 'inventory_boundary_sites_frozen'),
            ('l', '2', '12', 'inventory_boundary_sites_frozen'),
        ]:
            with self.subTest(site=site, first=first, last=last):
                data = source()
                add(data, 'public.subsidiaries', id='s', organisation_id='org')
                add(data, 'public.locations', id='l', subsidiary_id='s')
                add(
                    data,
                    'public.inventory_boundary_subsidiaries',
                    subsidiary_id='s',
                    organisation_id='org',
                    first_month='2',
                    last_month='11',
                )
                add(
                    data,
                    'public.inventory_boundary_sites',
                    subsidiary_id='s',
                    location_id=site,
                    first_month=first,
                    last_month=last,
                )
                self.refused(data, reason)
        for role in ('masterkey', 'auditor'):
            with self.subTest(role=role):
                data = source()
                add(data, 'public.organisation_memberships', profile_id='u', organisation_id='o', role=role)
                add(
                    data,
                    'public.user_subsidiary_access',
                    user_id='u',
                    organisation_id='o',
                    role='standard_user',
                )
                self.refused(data, 'user_subsidiary_access_role_holder')
        for action in ('reprice', 'update'):
            with self.subTest(action=action):
                data = source()
                audit = data['tables']['public.audit_log'][0]
                audit.update(
                    action=action,
                    entity='activity_record',
                    organisation_id=None,
                    diff='{"after":{"tCo2e":0}}',
                )
                self.assertEqual(rel._review_event(audit), action == 'reprice', 'wrong reprice-only shape')
                if action == 'reprice':
                    self.refused(data, 'lock_review_audit_organisation')
        data = source()
        data['catalog']['foreign_keys'] = []
        self.refused(data, 'unvalidated_foreign_keys')
        data = source()
        add(data, 'public.invitation_issuances')
        self.refused(data, 'Outstanding QA invitations')
        # Even an invalid parent with NULL ID cannot scope a review decision.
        impossible = source()
        add(impossible, 'public.organisations', id=None)
        add(impossible, 'public.issued_organisation_ids', id=None)
        add(impossible, 'public.audit_log', organisation_id=None, action='approve', entity='activity_record')
        self.refused(impossible, 'lock_review_audit_organisation')
        catalog = empty()['catalog']
        catalog['foreign_keys'].append(
            ['public.organisation_memberships', 'public.profiles', 'synthetic', True]
        )
        order = rel._order(catalog)
        for parent, child in [
            ('organisation_memberships', 'user_subsidiary_access'),
            ('user_subsidiary_access', 'activity_records'),
        ]:
            self.assertLess(
                order.index('public.' + parent), order.index('public.' + child), 'missing grant load order'
            )


class ConnectedHistory(unittest.TestCase):
    historical_refusal = Relational.historical_refusal
    when = '2025-12-01 01:02:03+00'
    references = {
        'public.factor_releases', 'public.emission_factors', 'public.factor_parameters',
        'public.unit_conversions', 'public.factor_release_events', 'public.invitations',
    }

    def setUp(self):
        self.data = source()
        self.rows = self.data['tables']
        self.uid = self.rows['auth.users'][0]['id']
        self.org = self.rows['public.organisations'][0]['id']
        add(self.data, 'public.factor_releases', id='release', publisher='fixture', edition='edition', ordinal='1',
            sealed_at=self.when, reviewed_by=self.uid)
        for name in ('emission_factors', 'factor_parameters', 'unit_conversions'):
            add(self.data, 'public.' + name, id=name, release_id='release', created_at=self.when)
        self.rows['public.emission_factors'][0]['version'] = '1'
        for i, event in enumerate(('loaded', 'sealed')):
            add(self.data, 'public.factor_release_events', id=str(i), release_id='release',
                edition='edition', publisher='fixture', actor=self.uid, db_role='publisher', event=event,
                detail=json.dumps(dict(sealed_at=self.when)) if i else '{}',
                occurred_at=self.when if i else '2025-11-30 01:02:03+00')
        for name in ('emission_factors', 'factor_parameters', 'unit_conversions'):
            add(self.data, 'public.factor_release_events', id=name, release_id='release',
                event='rows_added', table_name=name, row_count='1')
        add(self.data, 'public.invitations', profile_id=self.uid, invited_by=self.uid, status='accepted',
            attempts='1', sent_at='2025-11-30 01:02:03+00', accepted_at=self.when)
        self.baseline = empty()
        for table in self.references:
            self.baseline['tables'][table] = deepcopy(self.rows[table])

    def test_event_offsets_compare_as_instants(self):
        stamp = '2025-12-01T04:02:03+03:00'
        self.rows['public.factor_release_events'][1]['detail'] = json.dumps(dict(sealed_at=stamp))
        self.rows['public.factor_releases'][0].update(status='withdrawn', withdrawn_at=self.when)
        withdrawal = add(self.data, 'public.factor_release_events', id='withdrawal', release_id='release',
                         event='withdrawn', detail=json.dumps(dict(withdrawn_at=stamp)))
        rel.validate_target(self.data, empty())
        withdrawal['detail'] = json.dumps(dict(withdrawn_at='2025-12-01T04:02:03Z'))
        self.historical_refusal(self.data, empty(), ['public.factor_releases'])

    def test_provenance_before_writes(self):
        for table, index, delta in [
            ('factor_releases', 0, dict(status='withdrawn', withdrawn_at=self.when)),
            ('factor_release_events', 0, dict(publisher='changed')),
            ('factor_release_events', 1, dict(detail='{}')),
            ('factor_release_events', 2, dict(row_count='2')),
        ]:
            data = deepcopy(self.data)
            data['tables']['public.' + table][index].update(delta)
            matched = deepcopy(self.baseline)
            matched['tables']['public.' + table][index].update(delta)
            for target in (empty(), matched):
                execute = Mock()
                with self.assertRaisesRegex(SafeFailure, 'public.factor_release'):
                    rel.restore(data, target, execute)
                execute.assert_not_called()

    def test_reference_baselines(self):
        rel.validate_target(self.data, empty())
        rel.validate_target(self.data, self.baseline)
        for table, fields in [
            ('public.factor_release_events', 'actor db_role occurred_at'),
            ('public.factor_releases', 'sealed_at'),
            ('public.emission_factors', 'id'), ('public.unit_conversions', 'id'), ('public.factor_parameters', 'id'),
            ('public.invitations', 'profile_id sent_at accepted_at'),
        ]:
            for field in fields.split():
                target = deepcopy(self.baseline)
                target['tables'][table][0][field] = 'changed'
                with self.subTest(table=table, field=field):
                    self.historical_refusal(self.data, target, [table])
        duplicate = deepcopy(self.baseline)
        duplicate['tables']['public.factor_release_events'] *= 2
        self.historical_refusal(self.data, duplicate, ['public.factor_release_events'])
        events = self.baseline['tables']['public.factor_release_events']
        events[1] = deepcopy(events[0])
        self.historical_refusal(self.data, self.baseline, ['public.factor_release_events'])

    frozen = {'inventory_boundaries_frozen', 'report_datasets_guard', 'report_issuances_guard'}
    artifact = ('report-artifacts', 'issued/document.pdf')

    def link_report(self):
        company = dict(organisation_id=self.org, subsidiary_id='company')
        add(self.data, 'public.subsidiaries', id='company', organisation_id=self.org)
        add(self.data, 'public.locations', id='site', subsidiary_id='company')
        add(self.data, 'public.inventory_boundaries', id='boundary', organisation_id=self.org,
            version='1', decision='confirmed', decided_by=self.uid, decided_at=self.when, frozen_at=self.when)
        months = dict(first_month='1', last_month='12')
        add(self.data, 'public.inventory_boundary_subsidiaries', **company, **months,
            boundary_id='boundary', subsidiary_name='Original', geography_code='TR')
        add(self.data, 'public.inventory_boundary_sites', boundary_id='boundary', **months,
            location_id='site', subsidiary_id='company', location_name='Historic', geography_code='TR')
        add(self.data, 'public.boundary_declarations', id='decl', organisation_id=self.org,
            source_boundary_id='boundary', source_version='1', source_decision='confirmed')
        for suffix, values in [
            ('entities', dict(months, location_id='site')),
            ('cells', dict(location_id='site', category='category', applicability='included')),
            ('policies', dict(category='category', reporting_period='annual')),
            ('sources', dict(location_id='site', category='category', source_key='source')),
        ]:
            add(self.data, 'public.boundary_declaration_' + suffix, **company, declaration_id='decl', **values)
        content = '{"boundary":"boundary","version":1}'
        fingerprint = hashlib.sha256(content.encode()).hexdigest()
        add(self.data, 'public.report_datasets', id='dataset', organisation_id=self.org,
            boundary_id='boundary', content=content, fingerprint_hex=fingerprint, captured_by=self.uid)
        self.files = {(bucket, 'unreferenced'): dict(mime='application/octet-stream', payload=bucket.encode(),
                                                     metadata={'source': bucket}, cache='private')
                      for bucket in ('report-artifacts', 'evidence', 'company-logos', 'import-sources')}
        payload = b'synthetic artifact'
        self.files[self.artifact] = dict(mime='application/pdf', payload=payload,
                                         metadata={'kind': 'issued'}, cache='no-store')
        add(self.data, 'public.report_issuances', id='issue', organisation_id=self.org, issued_by=self.uid,
            dataset_id='dataset', issued_at=self.when, dataset_fingerprint_hex=fingerprint,
            artifact_id='document', storage_path=self.artifact[1], size_bytes=str(len(payload)),
            sha256=hashlib.sha256(payload).hexdigest())
        self.rows['public.audit_log'][0].update(entity='report_issuance', entity_id='issue',
                                               user_id=self.uid, created_at=self.when)

    @staticmethod
    def inventory(files):
        result = {}
        for key, item in files.items():
            payload = item['payload']
            result[key] = dict(mime=item['mime'], metadata=item['metadata'], cache=item['cache'],
                               size=len(payload), sha256=hashlib.sha256(payload).hexdigest())
        return result

    def mutations(self, changes):
        for name, fields in changes:
            for field in fields.split():
                actual = restored(self.data)
                actual['tables']['public.' + name][0][field] = '{}' if field == 'diff' else 'changed'
                with self.subTest(name=name, field=field), self.assertRaisesRegex(
                    SafeFailure, r'^Private row reconciliation failed\.$'
                ):
                    rel.reconcile(self.data, actual)

    def test_frozen_chain(self):
        self.link_report()
        self.historical_refusal(self.data, self.baseline, self.frozen)
        self.mutations([
            ('inventory_boundaries', 'decision decided_at frozen_at version'),
            ('inventory_boundary_subsidiaries', 'subsidiary_name geography_code'),
            ('inventory_boundary_sites', 'location_name geography_code first_month'),
            ('boundary_declarations', 'source_boundary_id source_version'),
            ('boundary_declaration_entities', 'last_month'),
            ('boundary_declaration_cells', 'applicability declaration_id'),
            ('boundary_declaration_policies', 'reporting_period'),
            ('boundary_declaration_sources', 'source_key'),
            ('report_datasets', 'boundary_id content fingerprint_hex'),
            ('report_issuances', 'issued_at dataset_id dataset_fingerprint_hex artifact_id storage_path sha256'),
            ('audit_log', 'entity_id'),
        ])
        rel.validate_storage(self.data, self.inventory(self.files))
        artifact = self.files[self.artifact]
        artifact['payload'] = artifact['payload'][::-1]
        with self.assertRaisesRegex(SafeFailure, 'inconsistent linked Storage'):
            rel.validate_storage(self.data, self.inventory(self.files))

    def mixed_history(self):
        self.link_report()
        add(self.data, 'public.subsidiaries', organisation_id=self.org, id='parent', retired_at=self.when)
        self.rows['public.subsidiaries'][0]['parent_id'] = 'parent'
        self.rows['public.locations'][0]['retired_at'] = self.when
        add(self.data, 'public.user_subsidiary_access', organisation_id=self.org, user_id=self.uid,
            subsidiary_id='company', kind='assigned', role='standard_user', created_at=self.when)
        add(self.data, 'public.activity_records', id='activity', subsidiary_id='company', location_id='site',
            entry_party='central_reporter', created_by=self.uid, calculation='{"factorId":"emission_factors"}')
        add(self.data, 'public.audit_log', entity='activity_record', entity_id='activity', action='approve',
            user_id=self.uid, organisation_id=self.org, created_at=self.when)

    def test_mixed_refusal(self):
        self.mixed_history()
        reasons = self.frozen | {'subsidiaries_parent_active', 'activity_records_entity_open',
                                 'activity_records_reporting_entity'}
        original = deepcopy(self.data)
        self.historical_refusal(self.data, empty(), reasons)
        self.historical_refusal(self.data, self.baseline, reasons)
        self.assertTrue(original == self.data)
        self.mutations([
            ('subsidiaries', 'parent_id'), ('locations', 'retired_at'),
            ('user_subsidiary_access', 'role user_id kind'),
            ('activity_records', 'entry_party reported_by_subsidiary_id calculation'),
            ('audit_log', 'user_id organisation_id created_at diff'),
        ])
        self.rows['public.audit_log'][1]['organisation_id'] = None
        self.rows['public.user_subsidiary_access'][0]['role'] = 'super_admin'
        self.historical_refusal(self.data, self.baseline, reasons | {
            'lock_review_audit_organisation', 'user_subsidiary_access_role_holder',
        })

    def test_independent_stops(self):
        self.mixed_history()
        for table, reason in [
            ('unknown', 'Relational inventory'),
            ('storage_intents', 'Unsettled upload'),
            ('invitation_issuances', 'Outstanding QA invitations'),
            ('import_batches', 'Unsettled upload'),
        ]:
            data = deepcopy(self.data)
            if table == 'unknown':
                data['tables']['unknown'] = []
            elif table == 'import_batches':
                add(data, 'public.import_batches', status='processing')
            else:
                add(data, 'public.' + table)
            execute = Mock(side_effect=AssertionError('Unexpected SQL execution'))
            with self.subTest(table=table), self.assertRaisesRegex(SafeFailure, '^' + reason):
                rel.restore(data, self.baseline, execute)
            execute.assert_not_called()

    @staticmethod
    def summary(tables):
        # Keep even synthetic protected-row digests out of assertion diagnostics.
        def measure(rows):
            canonical = sorted(json.dumps(row, sort_keys=True) for row in rows)
            return len(rows), hashlib.sha256(json.dumps(canonical).encode()).digest()

        return {table: measure(rows) for table, rows in tables.items()}

    def test_independent_readback(self):
        self.mixed_history()
        expected = deepcopy(self.rows)
        totals = self.summary(expected)
        actual = deepcopy(self.data)
        actual['credentials'] = False
        for rows in actual['tables'].values():
            rows.reverse()
        self.assertTrue(totals == self.summary(actual['tables']))
        rel.reconcile(self.data, actual)
        for table, field, value in [
            ('auth.users', 'banned_until', None),
            ('auth.users', 'encrypted_password', '$2a$10$' + 'B' * 53),
            ('auth.users', 'email_confirmed_at', self.when),
            ('auth.identities', 'id', str(uuid4())),
            ('public.profiles', 'disabled_at', None),
            ('public.organisations', 'archived_at', None),
            ('public.user_subsidiary_access', 'role', 'super_admin'),
            ('public.activity_records', 'calculation', '{}'),
            ('public.audit_log', 'entity_id', 'other'),
            ('public.factor_release_events', None, None),
        ]:
            changed = deepcopy(actual)
            rows = changed['tables'][table]
            if field:
                rows[0][field] = value
            else:
                rows[0] = deepcopy(rows[1])
            count, checksum = self.summary(changed['tables'])[table]
            self.assertEqual(count, totals[table][0])
            self.assertTrue(checksum != totals[table][1])
            with self.subTest(table=table), self.assertRaisesRegex(
                SafeFailure, r'^Private row reconciliation failed\.$'
            ):
                rel.reconcile(self.data, changed)

        broken = deepcopy(actual)
        broken['tables']['auth.identities'][0]['provider_id'] = 'other'
        with self.assertRaisesRegex(SafeFailure, r'^Unsupported provider or broken identity link\.$'):
            rel.reconcile(self.data, broken)

        expected_index = self.inventory(self.files)
        files = deepcopy(dict(reversed(list(self.files.items()))))
        production_transfer.verify_copy(self.data, expected_index, actual, self.inventory(files))
        for key, item in files.items():
            for field, value in [
                ('payload', item['payload'][::-1]), ('mime', 'changed'),
                ('cache', 'public'), ('metadata', {}),
            ]:
                changed_index = self.inventory({**files, key: dict(item, **{field: value})})
                # Linked artifact bytes are checked before the full inventory comparison.
                reason = (
                    r'^Missing or inconsistent linked Storage object\.$'
                    if key == self.artifact and field == 'payload'
                    else r'^Independent counts or SHA-256 mismatch\.$'
                )
                with self.subTest(bucket=key[0], linked=key == self.artifact, field=field), self.assertRaisesRegex(
                    SafeFailure, reason
                ):
                    production_transfer.verify_copy(self.data, expected_index, actual, changed_index)
