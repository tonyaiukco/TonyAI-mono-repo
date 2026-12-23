"""Synthetic owner readbacks. No hosted identities, provider calls or secrets."""

import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_qualification as q
import production_qualification_auth as transition
from auth_settings import managed_auth_settings
from pooler import SafeFailure
from production_authority import digest

DOMAIN = 'synthetic.swedencentral.azurecontainerapps.io'
WEB = 'https://tonyaiprod-production-web.' + DOMAIN
REF = 'p' * 20
PROJECT = 'https://' + REF + '.supabase.co'
REGISTRY, VAULT = 'tonyaiprodacr01', 'tonyaiprodkv01'
TARGET = dict(project_ref=REF, source_sha='c' * 40, manifest_sha256='a' * 64)
PARAMS = dict(**TARGET, vault_name=VAULT, registry_name=REGISTRY)
SENDER = 'sender@send.tonyai.io'


def yes(fields):
    return dict.fromkeys(fields.split(), True)


def records(stage='bound'):
    return {
        kind: dict(
            host=host,
            txt_name='asuid.' + host,
            txt_value='verification',
            cname='tonyaiprod-production-' + kind + '.' + DOMAIN,
            binding={
                'ownership': None,
                'disabled': 'Disabled',
                'certificates': 'Disabled',
                'bound': 'SniEnabled',
            }[stage],
            validation_token='validation-' + kind,
            dnsauth_txt='validation-' + kind,
            managed_host=host,
            certificate_state='Succeeded',
            tls_hostname=host,
            https_redirect='https://' + host,
            **yes(
                'authoritative qa_dns_unchanged unproxied generated_restricted custom_restricted '
                'chain_valid renewal_enabled managed_binding_verified'
            ),
        )
        for kind, host in q.HOSTS.items()
    }


def fixture():
    no_demo = [dict(name=name, found=0, verdict='PASS') for name in q.NO_DEMO]
    messages = {
        kind: {
            'route': q.WEB + path,
            'from': SENDER,
            'spf': 'pass',
            'dkim': 'pass',
            'dmarc': 'pass',
            **yes('synthetic_recipient_approved inbox first_use_passed replay_denied'),
        }
        for kind, path in [('invite', '/invitation'), ('recovery', '/auth/confirm')]
    }
    tests = {
        k: dict(
            url=url,
            frequency_seconds=900,
            locations_passed=sorted(q.LOCATIONS),
            **yes('enabled ssl_check routed_alert alert_test_passed'),
        )
        for k, url in q.MONITORS.items()
    }
    return dict(
        target=dict(
            **PARAMS,
            default_domain=DOMAIN,
            verification_id='verification',
            signing_key_id='signing',
            qa_project='q' * 20,
        ),
        **yes(
            'legal_basis_verified provider_paperwork transfer_sealed counts_and_hashes_match qa_unchanged '
            'test_accounts_classified rollout_verified closed_until_authorized writers_paused cleanup_held '
            'dispatch_paused retries_paused delivery_control_passed silent_import_verified '
            'silent_resume_verified silent_opening_rehearsed'
        ),
        dns=records(),
        origins=dict(
            browser_api=q.API + '/api/v1',
            browser_supabase=PROJECT,
            app_url=q.WEB,
            cors=[q.WEB, WEB],
            issuer=PROJECT + '/auth/v1',
            audience='authenticated',
            jwks_url=PROJECT + '/auth/v1/.well-known/jwks.json',
            managed=dict(managed_auth_settings(WEB, q.HOSTS['web']), external_email_enabled=False),
            public=dict(
                disable_signup=True,
                saml_enabled=False,
                external=dict(email=False, anonymous_users=False, phone=False),
            ),
            jwks=[dict(kid='signing', kty='EC', alg='ES256')],
            **yes(
                'qa_token_denied qa_cors_denied signup_denied direct_customer_auth_denied registration_disabled '
                'placeholder_consent_off unattended_email_off storage_private alternate_origins_restricted'
            ),
        ),
        mail=dict(
            domain='send.tonyai.io',
            data_location='Europe',
            approved_sender=SENDER,
            messages=messages,
            mail={
                'host': 'smtp.azurecomm.net',
                'user': 'tonyaiprod-production-smtp',
                'port': 587,
                'secure': False,
                'from': SENDER,
                'password_secret_version': 'a' * 32,
            },
            secret_uri='https://' + VAULT + '.vault.azure.net/secrets/smtp-password/' + 'a' * 32,
            **yes(
                'domain_verified spf_verified dkim_verified dmarc_aligned qa_dns_unchanged workspace_mx_unchanged '
                'smtp_scope_verified api_only_secret starttls_required independent_principal'
            ),
        ),
        monitoring=dict(
            readiness_url=q.API + '/api/v1/health/ready',
            readiness_status=200,
            operator_checks={k: dict(url=v, status=200) for k, v in q.MONITORS.items()},
            tests=tests,
            **yes(
                'budget_approved operator_alert_received api_5xx_alert restart_alert storage_alert '
                'authenticated_smoke qa_scale_unchanged'
            ),
        ),
        recovery=dict(
            restore_project='r' * 20,
            qa_project='q' * 20,
            rpo_seconds=1,
            rpo_limit_seconds=2,
            rto_seconds=5,
            rto_limit_seconds=10,
            **yes(
                'database_verified file_bytes_verified object_metadata_verified auth_verified '
                'configuration_verified isolated_restore digests_match credentials_isolated mail_disabled'
            ),
        ),
        probe=dict(
            target=TARGET.copy(),
            inventory_sha256='5' * 64,
            counts=dict(rls=2, api=6, disabled=1, storage=8),
            cleanup=dict(
                absence=dict.fromkeys(
                    'organisations companies users identities profiles memberships grants objects'.split(), 0
                ),
                retained_audit_sha256='a' * 64, removed_inventory_sha256='5' * 64,
                remaining_ids=[],
                remaining_objects=[],
                **yes(
                    'audit_preserved accounts_removed grants_removed no_extra_mutations '
                    'baseline_reverified storage_absence_verified'
                ),
            ),
        ),
        after_load=no_demo,
    )


class QualificationTests(unittest.TestCase):
    def test_complete_still_needs_separate_owner_decision(self):
        q.require_qualification(fixture(), **PARAMS, opening_approved=True)
        for approval in (False, None, 1, 'true'):
            with self.assertRaisesRegex(SafeFailure, 'separate customer access approval'):
                q.require_qualification(fixture(), **PARAMS, opening_approved=approval)

    def test_absent_evidence_independently_blocks(self):
        for key in fixture():
            record = fixture()
            del record[key]
            with (
                self.subTest(key=key),
                self.assertRaisesRegex(
                    SafeFailure, key if fixture()[key] is True else 'Incomplete or malformed'
                ),
            ):
                q.require_qualification(record, **PARAMS, opening_approved=True)

    def test_readback_drift_stops_and_redacts(self):
        bad = {
            'target.source_sha': '9' * 40,
            'target.qa_project': REF,
            'target.manifest_sha256': 'f' * 64,
            'dns.api.certificate_state': 'Pending',
            'dns.web.chain_valid': False,
            'dns.api.generated_restricted': False,
            'dns.api.cname': 'api.qa.tonyai.io',
            'dns.web.host': 'qa.tonyai.io',
            'dns.web.renewal_enabled': False,
            'dns.api.qa_dns_unchanged': False,
            'origins.cors': ['https://qa.tonyai.io'],
            'origins.managed.disable_signup': False,
            'origins.public.external.phone': True,
            'origins.jwks': [dict(kid='signing', alg='HS256', kty='oct')],
            'origins.placeholder_consent_off': 1,
            'origins.direct_customer_auth_denied': False,
            'origins.browser_supabase': 'https://qa.supabase.co',
            'origins.qa_token_denied': False,
            'mail.data_location': 'United States',
            'mail.mail.user': 'tonyaiqt-staging-smtp',
            'mail.secret_uri': 'https://qa.vault.azure.net/secrets/smtp-password/' + 'a' * 32,
            'mail.smtp_scope_verified': False,
            'mail.starttls_required': False,
            'mail.qa_dns_unchanged': False,
            'mail.messages.invite.route': 'https://qa.tonyai.io/invitation',
            'mail.messages.recovery.dmarc': 'fail',
            'mail.messages.invite.replay_denied': False,
            'monitoring.budget_approved': False,
            'monitoring.tests.web.url': 'https://qa.tonyai.io/login?token=withheld',
            'monitoring.tests.api.url': q.API + '/api/v1/health/ready',
            'monitoring.readiness_status': 503,
            'monitoring.qa_scale_unchanged': False,
            'monitoring.tests.web.alert_test_passed': False,
            'recovery.rpo_seconds': 3,
            'recovery.rto_seconds': -1,
            'recovery.file_bytes_verified': False,
            'recovery.restore_project': REF,
            'recovery.isolated_restore': False,
            'probe.counts.rls': 1,
            'probe.cleanup.remaining_objects': ['leftover'],
            'probe.cleanup.removed_inventory_sha256': '3' * 64,
            'probe.cleanup.audit_preserved': False,
            'probe.target.project_ref': 'q' * 20,
            'probe.cleanup.remaining_ids': ['leftover'],
            'after_load': [],
        }
        for path, value in bad.items():
            record = row = fixture()
            *keys, leaf = path.split('.')
            for key in keys:
                row = row[key]
            row[leaf] = value
            reason = {
                'target.source_sha': 'release binding',
                'target.qa_project': 'release binding',
                'target.manifest_sha256': 'release binding',
                'dns.api.certificate_state': 'managed certificate',
                'dns.api.cname': 'DNS ownership',
                'dns.web.host': 'DNS ownership',
                'origins.cors': 'origin and issuer',
                'origins.managed.disable_signup': 'Auth lifecycle setting drift',
                'origins.public.external.phone': 'Auth must disable signup',
                'origins.jwks': 'asymmetric JWKS',
                'origins.browser_supabase': 'origin and issuer',
                'mail.data_location': 'ACS sender',
                'mail.mail.user': 'ACS sender',
                'mail.secret_uri': 'SMTP version',
                'mail.messages.invite.route': 'message authentication',
                'mail.messages.recovery.dmarc': 'message authentication',
                'monitoring.tests.web.url': 'availability test',
                'monitoring.tests.api.url': 'availability test',
                'monitoring.readiness_status': 'readiness',
                'recovery.rpo_seconds': 'rpo',
                'recovery.rto_seconds': 'rto',
                'recovery.restore_project': 'restore destination',
                'probe.counts.rls': 'containment checks',
                'probe.cleanup.remaining_objects': 'exact cleanup inventory',
                'probe.cleanup.removed_inventory_sha256': 'exact cleanup inventory',
                'probe.target.project_ref': 'probe binding',
                'probe.cleanup.remaining_ids': 'exact cleanup inventory',
                'after_load': 'hosted no-demo check',
            }.get(path, leaf)
            output = StringIO()
            with (
                self.subTest(path=path),
                redirect_stdout(output),
                self.assertRaisesRegex(SafeFailure, reason) as raised,
            ):
                q.require_qualification(record, **PARAMS, opening_approved=True)
            self.assertNotIn('withheld', output.getvalue() + str(raised.exception))

    def test_distinct_qa_and_recovery_bindings(self):
        report = fixture()
        report['target']['qa_project'] = report['recovery']['qa_project'] = REF
        with self.assertRaisesRegex(SafeFailure, 'release binding'):
            q.require_qualification(report, **PARAMS, opening_approved=True)
        report = fixture()
        report['recovery']['qa_project'] = 'm' * 20
        with self.assertRaisesRegex(SafeFailure, 'QA exclusion'):
            q.require_qualification(report, **PARAMS, opening_approved=True)

    def test_frequency_and_location_identity(self):
        for change in [dict(frequency_seconds=60), dict(locations_passed=['other'] * 3)]:
            data = fixture()['monitoring']
            data['tests']['web'].update(change)
            with self.assertRaisesRegex(SafeFailure, 'availability test'):
                q.require_availability(data)

    def test_no_demo_requires_every_row(self):
        rows = fixture()['after_load']
        for change in ({'found': 1}, {'found': False}, {'verdict': 'FAIL'}, {'name': 'unknown'}):
            with self.assertRaisesRegex(SafeFailure, 'hosted no-demo check'):
                q.require_no_demo([dict(rows[0], **change), *rows[1:]])

    def test_dns_token_pin(self):
        for stage in ('certificates', 'bound'):
            data = records(stage)
            data['api']['dnsauth_txt'] = 'stale'
            with self.subTest(stage=stage), self.assertRaisesRegex(SafeFailure, 'authoritative _dnsauth'):
                q.require_dns(stage, data, default_domain=DOMAIN, verification_id='verification')

    def test_dns_stages_and_tls_gate(self):
        args = dict(default_domain=DOMAIN, verification_id='verification')
        for stage in q.DNS_STAGES:
            q.require_dns(stage, records(stage), **args)
            if stage != 'bound':
                with self.assertRaisesRegex(SafeFailure, 'host binding'):
                    q.auth_after_binding(records(stage), **args)
        self.assertEqual(q.auth_after_binding(records(), **args), dict(managed_auth_settings(WEB, 'app.tonyai.io'), external_email_enabled=False))

    def test_auth_patch_only_after_tls_and_managed_readback(self):
        candidate = dict(project_ref=REF)
        before = dict(managed_auth_settings(WEB), smtp_host=None, smtp_user=None, smtp_port=None,
                      smtp_admin_email=None, smtp_sender_name=None, hook_send_email_enabled=False,
                      hook_send_email_uri=None)
        after = dict(before, **q.auth_after_binding(records(), default_domain=DOMAIN, verification_id='verification'))
        owner = SimpleNamespace(
            verified=True, ref=REF, policy={'qa_project_ref': 'q' * 20}, journal=dict(project_ref=REF), confirm=Mock(),
            review=dict(default_domain=DOMAIN, verification_id='verification', certified_dns_sha256=digest(records()),
                        access_closed=True, approved_operation='restrict-auth', project_ref=REF,
                        candidate_sha256=digest(candidate), auth_config_sha256=transition.auth_config_digest(after),
                        open_auth_config_sha256=transition.auth_config_digest(before)),
        )
        origins = fixture()['origins']
        verify = self.enterContext(patch.object(transition, 'verify_auth'))
        with patch.object(transition, 'json_request', side_effect=[before, {}]) as api:
            transition.reconcile(owner, records(), 'private', candidate, origins)
            verify.assert_called_once_with(owner, origins, token='private')
            self.assertEqual(api.call_args.kwargs['body'],
                             {k: after[k] for k in ('site_url', 'uri_allow_list', 'external_email_enabled')})
        with patch.object(transition, 'json_request', return_value=after) as api:
            transition.reconcile(owner, records(), 'private', candidate, origins)
            self.assertEqual(api.call_count, 1)
        with patch.object(transition, 'json_request', return_value=dict(before, disable_signup=False)) as api:
            with self.assertRaisesRegex(SafeFailure, 'Auth lifecycle setting drift'):
                transition.reconcile(owner, records(), 'private', candidate, origins)
            self.assertEqual(api.call_count, 1)
        with patch.object(transition, 'json_request') as api:
            with self.assertRaisesRegex(SafeFailure, 'approved TLS input'):
                transition.reconcile(owner, records('disabled'), 'private', candidate, origins)
            api.assert_not_called()

    def test_links_never_return_tokens(self):
        for kind, path, tail in [
            ('invite', '/invitation', '#token=withheld'),
            ('recovery', '/auth/confirm', '?token_hash=withheld&type=recovery'),
        ]:
            link = q.WEB + path + tail
            self.assertEqual(q.inspect_link(kind, link), q.WEB + path)
            for wrong in [
                link.replace(q.WEB, 'https://qa.tonyai.io'),
                link.replace('.io', '.io.evil'),
                link + '&redirect=other',
                link.replace('#', '?') if kind == 'invite' else link + '#next',
            ]:
                with self.assertRaisesRegex(SafeFailure, 'Invalid production message link') as exc:
                    q.inspect_link(kind, wrong)
                self.assertNotIn('withheld', str(exc.exception))

    def test_no_first_release_rollback_or_crossed_pair(self):
        def record(sha):
            return dict(
                project_ref=REF,
                environment='production',
                source_sha=sha * 40,
                schema_sha256='c' * 64,
                images={k: REGISTRY + '.azurecr.io/tonyai/' + k + '@sha256:' + sha * 64 for k in q.HOSTS},
            )

        previous = dict(record('a'), **yes('known_good provenance_verified secrets_compatible'))
        current = dict(
            record('b'), first_release=False, **yes('contained data_intact compatibility_verified')
        )
        args = dict(registry_name=REGISTRY, project_ref=REF, approved=True)
        self.assertEqual(q.require_rollback(previous, current=current, **args), previous['images'])
        with self.assertRaisesRegex(SafeFailure, 'rollback authorization'):
            q.require_rollback(previous, current=current, registry_name=REGISTRY, project_ref=REF)
        for wrong in [
            None,
            dict(previous, environment='staging'),
            dict(previous, schema_sha256='b' * 64),
            dict(previous, images={**previous['images'], 'web': 'qa:latest'}),
        ]:
            with self.assertRaisesRegex(
                SafeFailure,
                'rollback authorization|production release record|rollback schema|rollback digest',
            ):
                q.require_rollback(wrong, current=current, **args)
        for change in [dict(first_release=True), dict(data_intact=False), dict(compatibility_verified=False)]:
            with self.assertRaisesRegex(
                SafeFailure, 'rollback authorization|data_intact|compatibility_verified'
            ):
                q.require_rollback(previous, current=dict(current, **change), **args)
