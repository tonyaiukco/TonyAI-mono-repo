"""Production authority checks, with no provider calls."""

import copy
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_authority as auth
from deployment_policy import require_existing_target
from pooler import SafeFailure
from supabase_project import production_binding


def guid(index):
    return f'00000000-0000-4000-8000-{index:012d}'


def identity(index, name, group='tonyai-prod-apps'):
    return dict(
        id=f'/subscriptions/sub/resourceGroups/{group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/{name}',
        name=name,
        properties=dict(principalId=guid(index), clientId=guid(index + 10), tenantId='tenant'),
    )


def fixture():
    policy = dict(
        subscription_id='sub',
        owner_object_id='operator',
        tenant_id='tenant',
        environment='production',
        resource_group='tonyai-prod-apps',
        backend_resource_group='tonyai-prod-tfstate',
        backend_storage_account='tonyaiprodstate',
        supabase_name='example',
        supabase_slug='slug',
        supabase_org='org',
        vault_name='tonyaiprodvault',
        qa_project_ref='q' * 20,
        registry_name='tonyaiprodregistry',
    )
    backend = dict(
        subscription_id='sub',
        owner_object_id='operator',
        tenant_id='tenant',
        environment='production',
        resource_group=policy['backend_resource_group'],
        storage_account=policy['backend_storage_account'],
        application_object_id='',
    )
    domain = 'abc.swedencentral.azurecontainerapps.io'
    journal = dict(
        configured=True,
        project_pending=True,
        project_ref='p' * 20,
        target=production_binding(policy, 'https://tonyaiprod-production-web.' + domain),
        versions=dict(direct_url_version='1' * 32, backend_secret_version='2' * 32),
        url_checkpoint=dict(direct_url_version='1' * 32),
    )
    roles = dict(
        value=[
            dict(
                id='id',
                properties=dict(
                    principalId='operator',
                    principalType='User',
                    scope='/subscriptions/sub',
                    roleDefinitionId='owner',
                ),
            )
        ]
    )
    review = dict(
        policy_sha256=auth.digest(policy),
        backend_sha256=auth.digest(backend),
        project_ref=journal['project_ref'],
        versions=journal['versions'].copy(),
        default_domain=domain,
        effective_access_reviewed=True,
        excluded_principals=['qa'],
        eligibility=dict(resource_group=[], backend_resource_group=[]),
        identities=dict(
            backend_resource_group={},
            resource_group={
                'tonyaiprod-production-api': dict(id=guid(1), client_id=guid(11)),
                'tonyaiprod-production-web': dict(id=guid(2), client_id=guid(12)),
            },
        ),
        principal_credentials={},
        assignments={k: auth.role_inventory(roles) for k in ('resource_group', 'backend_resource_group')},
    )
    return review, policy, backend, journal, roles


class Authority(unittest.TestCase):
    def setUp(self):
        self.review, self.policy, self.backend, self.journal, self.roles = fixture()
        validator = patch.object(auth, 'validate_backend')
        validator.start()
        self.addCleanup(validator.stop)
        self.owner = auth.Owner(self.review, self.policy, self.backend, self.journal)
        self.reads = [
            dict(id='sub', tenantId='tenant', user=dict(type='user'), state='Enabled'),
            dict(id='operator'),
            self.roles,
            dict(value=[]),
            dict(value=[]),
            dict(value=[]),
            self.roles,
            dict(value=[]),
            dict(value=[]),
            dict(value=[identity(1, 'tonyaiprod-production-api'), identity(2, 'tonyaiprod-production-web')]),
            dict(value=[]),
            dict(value=[]),
            dict(properties=dict(defaultDomain=self.review['default_domain'], provisioningState='Succeeded')),
        ]

    @patch.dict(os.environ, {}, clear=True)
    def test_first_copy_requires_explicit_scope_and_owner(self):
        acceptance = dict(source_sha=auth.FIRST_SHA, accepted_by='operator', qa_project_ref='q' * 20)
        self.review.update(first_copy=auth.FIRST_COPY, access_closed=True, acceptance_sha256=auth.digest(acceptance))
        with patch.object(auth, 'approve') as confirm, patch.object(auth, 'load_private', return_value=acceptance):
            with patch.object(auth, 'azure', side_effect=self.reads[:2]), self.assertRaises(SafeFailure):
                self.owner.verify()
            with patch.object(auth, 'azure', side_effect=[*self.reads[:2], self.reads[-1]]):
                self.owner.verify(first_copy_source=auth.FIRST_SHA)
                self.assertTrue(self.owner.verified)
                confirm.assert_any_call('use D-20261223-02 waivers for first copy only', self.owner.binding)
            with patch.object(auth, 'azure', side_effect=[self.reads[0], dict(id='wrong')]), self.assertRaises(SafeFailure):
                self.owner.verify(first_copy_source=auth.FIRST_SHA)
            self.assertFalse(self.owner.verified)

    def test_pim_command_error_only_accepts_structured_reply(self):
        body = b'{"error":{"code":"NotLicensed","message":"exact"}}'
        line = b'ERROR: Bad Request(' + body + b')'
        path = '/roleEligibilityScheduleInstances?query'
        with patch.object(auth.subprocess, 'run') as call:
            call.return_value.returncode = 1
            call.return_value.stdout = b''
            call.return_value.stderr = line + b'\n'
            self.assertEqual(
                auth.azure('rest', path),
                ('Bad Request', {'error': {'code': 'NotLicensed', 'message': 'exact'}}),
                'CLI error must preserve the complete reason and payload',
            )
            for route, message in [
                ('/other', line), (path, b'ERROR: ' + body), (path, b'ERROR: NotLicensed'),
                (path, line + b' trailing'), (path, b'warning\n' + line), (path, line + b'\nextra'),
                (path, line.replace(b'Bad Request', b'Bad:Request')),
                (path, line.replace(b'{"error":', b'{"value":[],"error":')),
                (path, line.replace(b'{"error":', b'{"error":{},"error":')),
                (path, line.replace(body, b'{malformed}')),
            ]:
                call.return_value.stderr = message
                with self.subTest(route=route, text=message), self.assertRaisesRegex(SafeFailure, 'Provider read failed'):
                    auth.azure('rest', route)
            call.return_value.stderr = line
            call.return_value.stdout = b'{"value":[]}'
            with self.assertRaisesRegex(SafeFailure, 'Provider read failed'):
                auth.azure('rest', path)

    def test_crossed_inputs(self):
        for obj, key, wrong in [
            (self.backend, 'storage_account', 'qa'),
            (self.backend, 'application_object_id', 'bot'),
            (self.journal, 'project_ref', 'q' * 20),
            (self.journal, 'configured', False),
            (self.journal['versions'], 'direct_url_version', '3' * 32),
        ]:
            with patch.dict(obj, {key: wrong}), self.assertRaises(SafeFailure):
                auth.Owner(self.review, self.policy, self.backend, self.journal)

    @patch.dict(os.environ, {}, clear=True)
    def test_verify_and_approval_count(self):
        with (
            patch.object(auth, 'azure', side_effect=self.reads) as query,
            patch.object(auth, 'approve') as confirm,
        ):
            self.owner.verify()
            self.owner.confirm('apply', {}, paid=True)
            self.assertEqual(confirm.call_count, len(self.reads) + 2)
            for index, group in [(4, 'backend_resource_group'), (8, 'resource_group')]:
                args = query.call_args_list[index].args
                url = args[args.index('--url') + 1]
                self.assertIn('/resourceGroups/' + self.policy[group] + '/', url)
                self.assertTrue(url.endswith('&$filter=atScope()'))

    @patch.dict(os.environ, {}, clear=True)
    def test_wrong_owner_inherited_or_partial_read(self):
        for index, value, reason in [
            (1, dict(id='other'), 'owner mismatch'),
            (2, dict(nextLink='more'), 'Incomplete role'),
            (3, dict(value=[{}]), 'incomplete PIM'),
            (4, dict(value=[{}]), 'incomplete PIM'),
            (5, dict(nextLink='x'), 'Incomplete managed identity'),
            (6, dict(value=[]), 'Incomplete role'),
            (7, dict(nextLink='x'), 'incomplete PIM'),
            (8, dict(value=[{}]), 'incomplete PIM'),
            (9, dict(value=[]), 'Missing production runtime identity'),
            (10, dict(value=[{}]), 'identity federation'),
            (11, dict(nextLink='x'), 'identity federation'),
        ]:
            reads = copy.deepcopy(self.reads)
            reads[index].update(value)
            with (
                patch.object(auth, 'azure', side_effect=reads),
                patch.object(auth, 'approve'),
                self.assertRaisesRegex(SafeFailure, reason),
            ):
                self.owner.verify()
        self.roles['value'][0]['properties']['principalId'] = 'qa'
        with self.assertRaises(SafeFailure):
            auth.verify_roles(self.roles, auth.role_inventory(self.roles), {'qa'})

    @patch.dict(os.environ, {}, clear=True)
    def test_reviewed_absent_pim_and_graph(self):
        message = 'Synthetic exact PIM licence denial'
        self.review['pim_licence_absent'] = dict(reason='Bad Request', message=message, skus={})
        denied = dict(error=dict(code='NotLicensed', message=message))

        def verify(error, page, reason='Bad Request'):
            reads = self.reads[:4] + [(reason, error) if reason else error, page] + self.reads[5:]
            with patch.object(auth, 'azure', side_effect=reads) as command, patch.object(auth, 'approve'):
                self.owner.verify()
                self.assertIn(
                    '/subscribedSkus?', ' '.join(command.call_args_list[5].args), 'Graph SKU proof missing'
                )

        verify(denied, dict(value=[]))
        # A valid provider reason still needs an independently matching review.
        with (
            patch.dict(self.review['pim_licence_absent'], reason='Forbidden'),
            self.assertRaisesRegex(SafeFailure, 'PIM eligibility unavailable'),
        ):
            verify(denied, dict(value=[]))
        for reason in ('Forbidden', None):
            with self.subTest(reason=reason), self.assertRaisesRegex(SafeFailure, 'PIM eligibility unavailable'):
                verify(denied, dict(value=[]), reason)
        for error, page in [
            (dict(error=dict(code='Forbidden', message=message)), dict(value=[])),
            (dict(error=dict(code='NotLicensed', message='different')), dict(value=[])),
            (denied, {'value': [], '@odata.nextLink': 'more'}),
            (
                denied,
                dict(
                    value=[
                        dict(
                            skuId=guid(9),
                            skuPartNumber='unreviewed',
                            servicePlans=[dict(servicePlanName='ordinary')],
                        )
                    ]
                ),
            ),
        ]:
            with self.assertRaisesRegex(SafeFailure, 'PIM eligibility unavailable'):
                verify(error, page)
        self.review['pim_licence_absent']['skus'] = {guid(9): dict(name='bundle', plans=['AAD_PREMIUM_P2'])}
        with self.assertRaisesRegex(SafeFailure, 'PIM eligibility unavailable'):
            verify(
                denied,
                dict(
                    value=[
                        dict(
                            skuId=guid(9),
                            skuPartNumber='bundle',
                            servicePlans=[dict(servicePlanName='AAD_PREMIUM_P2')],
                        )
                    ]
                ),
            )

    @patch.dict(os.environ, {}, clear=True)
    def test_aad_premium_license_requires_exact_review_and_fresh_graph(self):
        code = 'AadPremiumLicenseRequired'
        message = 'Synthetic tenant requires a premium licence'
        approval = dict(code=code, reason='Bad Request', message=message, skus={})
        self.review['pim_licence_absent'] = approval
        error = dict(error=dict(code=code, message=message))
        page = dict(value=[])

        # Both scopes in both groups must each check Graph, even with no subscribed SKUs.
        reads = []
        for index, response in enumerate(self.reads):
            if index in (3, 4, 7, 8):
                reads.extend([('Bad Request', error), page])
            else:
                reads.append(response)
        with patch.object(auth, 'azure', side_effect=reads) as command, patch.object(auth, 'approve'):
            self.owner.verify()
            self.assertTrue(self.owner.verified)
            self.assertEqual(sum('/subscribedSkus?' in ' '.join(c.args) for c in command.call_args_list), 4)

        legacy = dict(reason='Bad Request', message=message, skus={})
        legacy_error = dict(error=dict(code='NotLicensed', message=message))
        for label, review, reply, inventory in [
            ('legacy review', legacy, error, page),
            ('legacy forbidden', dict(legacy, reason='Forbidden'), legacy_error, page),
            ('explicit unauthorized', dict(legacy, reason='Unauthorized', code='NotLicensed'), legacy_error, page),
            ('wrong code', approval, legacy_error, page),
            ('unknown code', dict(approval, code='Forbidden'),
             dict(error=dict(code='Forbidden', message=message)), page),
            ('access denied', dict(approval, reason='Forbidden'), error, page),
            ('message drift', dict(approval, message='changed'), error, page),
            ('extra fields', approval, dict(error, value=[]), page),
            ('partial Graph', approval, error, dict(page, nextLink='more')),
            ('Graph error', approval, error, dict(page, error={})),
            ('Graph denied', approval, error, SafeFailure('unavailable')),
        ]:
            self.review['pim_licence_absent'] = review
            reads = self.reads[:3] + [(review['reason'], reply), inventory] + self.reads[4:]
            with (
                self.subTest(label=label),
                patch.object(auth, 'azure', side_effect=reads),
                patch.object(auth, 'approve'),
                self.assertRaisesRegex(SafeFailure, 'PIM eligibility unavailable'),
            ):
                self.owner.verify()
            self.assertFalse(self.owner.verified)

    @patch.dict(os.environ, {}, clear=True)
    def test_unreviewed_identity_even_with_no_federation(self):
        reads = copy.deepcopy(self.reads)
        reads[9]['value'].append(identity(3, 'extra'))
        reads.insert(12, dict(value=[]))
        with (
            patch.object(auth, 'azure', side_effect=reads),
            patch.object(auth, 'approve'),
            self.assertRaisesRegex(SafeFailure, 'identity set differs'),
        ):
            self.owner.verify()

    @patch.dict(os.environ, {}, clear=True)
    def test_unavailable_pim_is_never_an_empty_inventory(self):
        for error in (dict(error={'code': 'NotLicensed'}, value=[]), SafeFailure('read failed')):
            reads = self.reads.copy()
            reads[4] = error
            with (
                patch.object(auth, 'azure', side_effect=reads),
                patch.object(auth, 'approve'),
                self.assertRaisesRegex(SafeFailure, 'PIM eligibility unavailable or not licensed'),
            ):
                self.owner.verify()
            self.assertFalse(self.owner.verified)

    @patch.dict(os.environ, {}, clear=True)
    def test_federation_on_an_extra_identity_in_either_group(self):
        for index, group in [(5, 'backend_resource_group'), (9, 'resource_group')]:
            reads = copy.deepcopy(self.reads)
            extra = identity(3, 'extra', self.policy[group])
            reads[index]['value'].append(extra)
            reads.insert(index + len(reads[index]['value']), dict(value=[dict(name='qa')]))
            with (
                patch.object(auth, 'azure', side_effect=reads) as query,
                patch.object(auth, 'approve'),
                self.assertRaisesRegex(SafeFailure, 'identity federation'),
            ):
                self.owner.verify()
            self.assertIn(extra['id'] + '/federatedIdentityCredentials?', ' '.join(query.call_args.args))

    @patch.dict(os.environ, {}, clear=True)
    def test_all_reviewed_service_principal_credentials(self):
        # Both scopes share a managed identity and an application. Query each exactly once.
        for number in (1, 3):
            self.roles['value'].append(
                dict(
                    id='id' + str(number),
                    properties=dict(
                        principalId=guid(number),
                        principalType='ServicePrincipal',
                        scope='/subscriptions/sub',
                        roleDefinitionId='reader',
                    ),
                )
            )
        empty = dict(passwordCredentials=[], keyCredentials=[])
        credential = dict(keyId='smtp', startDateTime='2026-01-01', endDateTime='2027-01-01')
        rows = [
            dict(id=guid(1), appId=guid(11), servicePrincipalType='ManagedIdentity', **empty),
            dict(
                id=guid(3),
                appId=guid(13),
                servicePrincipalType='Application',
                appOwnerOrganizationId='tenant',
                **empty,
            ),
            dict(id=guid(23), appId=guid(13), passwordCredentials=[credential], keyCredentials=[]),
            dict(value=[dict(id=guid(40))]),
            dict(value=[]),
        ]
        self.review['assignments'] = {k: auth.role_inventory(self.roles) for k in self.review['assignments']}
        self.review['principal_credentials'] = {
            guid(1): dict(client_id=guid(11), id=guid(1), type='ManagedIdentity'),
            guid(3): dict(
                client_id=guid(13),
                owners=[guid(40)],
                principal=empty,
                application=dict(passwordCredentials=[credential], keyCredentials=[]),
                federation=[],
            ),
        }

        def verify(extra):
            with (
                patch.object(auth, 'azure', side_effect=self.reads[:-1] + extra + self.reads[-1:]),
                patch.object(auth, 'approve'),
            ):
                auth.Owner(self.review, self.policy, self.backend, self.journal).verify()

        verify(rows)
        verify([dict(rows[0], keyCredentials=[dict(keyId='rotating')]), *rows[1:]])
        for index, change, reason in [
            (0, dict(appId=guid(4)), 'Managed identity differs'),
            (0, dict(servicePrincipalType='Application'), 'Managed identity differs'),
            (3, dict(value=[]), 'credentials differ'),
            (3, {'@odata.nextLink': 'more'}, 'Incomplete application owner'),
            (1, dict(keyCredentials=[credential]), 'credentials differ'),
            (1, dict(appOwnerOrganizationId='foreign'), 'foreign service principal'),
            (2, dict(passwordCredentials=[]), 'credentials differ'),
            (2, dict(passwordCredentials=[dict(credential, endDateTime='2028-01-01')]), 'credentials differ'),
            (2, dict(keyCredentials=None), 'Missing application credential'),
            (4, dict(value=[dict(id='qa', issuer='issuer', audiences=['audience'])]), 'credentials differ'),
            (4, {'@odata.nextLink': 'more'}, 'Incomplete application federation'),
        ]:
            changed = copy.deepcopy(rows)
            changed[index].update(change)
            with self.subTest(index=index, change=change), self.assertRaisesRegex(SafeFailure, reason):
                verify(changed)
        del self.review['principal_credentials'][guid(3)]
        with self.assertRaisesRegex(SafeFailure, 'Missing or stale principal review'):
            verify(rows)

    def test_unapproved_and_automation(self):
        with self.assertRaises(SafeFailure):
            self.owner.confirm('build')
        with patch.object(auth.sys.stdin, 'isatty', return_value=False), self.assertRaises(SafeFailure):
            auth.approve('build', {})
        for key in ('ARM_CLIENT_ID', 'CI', 'GITHUB_ACTIONS', 'DATABASE_URL', 'TF_VAR_config'):
            with self.assertRaises(SafeFailure):
                auth.check_shell({key: 'x'})

    def test_qa_needs_no_production_policy(self):
        with patch('hosted_target.production_target', side_effect=AssertionError):
            require_existing_target(dict(subscription_id='other', environment='staging', prefix='ordinary'))
        with self.assertRaises(SafeFailure):
            require_existing_target(self.policy)
