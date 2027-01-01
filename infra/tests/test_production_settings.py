"""Production's settings record: its rules, its rendering, the summary, the live comparison and the rollout.

Offline only. The live fixture is written out from what Azure returned on 2026-12-25, not produced
by the renderer, so a renderer that drifts from what Terraform created fails here.
"""
import copy
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import production_deploy as prod
import production_settings as settings
import qa_autodeploy as qa
import test_production_deploy as base
from pooler import SafeFailure

INFRA = Path(__file__).resolve().parents[1]
FOUNDATION, PROJECT, LIVE, SHA = base.FOUNDATION, base.PROJECT, base.LIVE, base.SHA
START, BETWEEN = 'e' * 40, 'f' * 40
DATABASE, BACKEND, MAIL, ROTATED = 'c' * 32, 'd' * 32, 'a' * 32, '9' * 32
RECORD = {'database_secret_version': DATABASE, 'backend_secret_version': BACKEND, 'storage_cleanup_hold': True,
          'storage_sweep_interval_seconds': 300, 'review_ancestor_routing': True, 'runtime_limits': {},
          'mail': {'host': 'smtp.azurecomm.net', 'port': 587, 'secure': False, 'user': 'tonyaiprod-production-smtp',
                   'from': 'DoNotReply@notify.tonyai.io', 'password_secret_version': MAIL},
          'web_replicas': {'min': 0, 'max': 2}}
GENERATED = 'https://tonyaiprod-production-web.prod.swedencentral.azurecontainerapps.io'
API_ENV = [('NODE_ENV', 'production'), ('PORT', '3001'), ('NODE_OPTIONS', '--max-old-space-size=768'), ('PROXY_MODE', 'azure'),
           ('AZURE_INGRESS_ONLY', 'true'), ('STORAGE_CLEANUP_HOLD', '1'), ('STORAGE_SWEEP_INTERVAL_SECONDS', '300'),
           ('LOG_FORMAT', 'json'), ('SUPABASE_URL', 'https://' + PROJECT + '.supabase.co'), ('SUPABASE_JWT_SCHEME', 'jwks'),
           ('WEB_ORIGIN', 'https://app.tonyai.io,' + GENERATED), ('DATABASE_URL', None), ('SUPABASE_SERVICE_ROLE_KEY', None),
           ('SMTP_HOST', 'smtp.azurecomm.net'), ('SMTP_PORT', '587'), ('SMTP_SECURE', 'false'),
           ('SMTP_USER', 'tonyaiprod-production-smtp'), ('SMTP_PASSWORD', None), ('MAIL_FROM', 'DoNotReply@notify.tonyai.io'),
           ('APP_URL', 'https://app.tonyai.io'), ('REVIEW_ANCESTOR_ROUTING', 'true')]
REFERENCES = {'DATABASE_URL': 'database-url', 'SUPABASE_SERVICE_ROLE_KEY': 'supabase-service-role-key', 'SMTP_PASSWORD': 'smtp-password'}
WEB_ENV = [('NODE_ENV', 'production'), ('PORT', '3000'), ('HOSTNAME', '0.0.0.0'),
           ('SUPABASE_URL_INTERNAL', 'https://' + PROJECT + '.supabase.co')]


def record(**changes):
    return {**copy.deepcopy(RECORD), **changes}


def state(**changes):
    """As every caller sees it: through JSON, from another process."""
    return json.loads(json.dumps(settings.render(record(**changes), FOUNDATION, PROJECT)))


def entry(name, value):
    return {'name': name, 'secretRef': REFERENCES[name]} if value is None else {'name': name, 'value': value}


def live_app(kind, source=LIVE):
    """One production app as Azure answers for it, with this file's versions and names."""
    limits = json.loads((INFRA / 'config/runtime-limits.json').read_text())
    identity = ('/subscriptions/' + base.SUB + '/resourceGroups/tonyai-prod-apps/providers/Microsoft.ManagedIdentity/'
                'userAssignedIdentities/tonyaiprod-production-api')
    vault = 'https://tonyaiprodkv99.vault.azure.net/secrets/'
    app = base.live_app(kind, source)
    app['identity'] = {'type': 'UserAssigned', 'userAssignedIdentities': {identity[:-3] + kind: {'clientId': 'x', 'principalId': 'y'}}}
    api = kind == 'api'
    app['properties']['configuration'] = {
        'activeRevisionsMode': 'Single', 'dapr': None, 'registries': [{'server': 'tonyaiprodacr99.azurecr.io', 'username': '', 'passwordSecretRef': '',
                                                                               'identity': identity[:-3] + kind}],
        'ingress': {'ipSecurityRestrictions': [], 'fqdn': 'x', 'customDomains': [{'name': base.prod.HOSTS[kind]}]},
        'secrets': [{'identity': identity, 'keyVaultUrl': vault + name + '/' + version, 'name': name} for name, version in
                    (('database-url', DATABASE), ('smtp-password', MAIL), ('supabase-service-role-key', BACKEND))] if api else None}
    template = app['properties']['template']
    template.update(initContainers=None, terminationGracePeriodSeconds=120 if api else 30,
                    scale={'cooldownPeriod': 300, 'pollingInterval': 30, 'minReplicas': 1 if api else 0, 'maxReplicas': 1 if api else 2,
                           'rules': None if api else [{'name': 'http', 'http': {'metadata': {'concurrentRequests': '10'}}}]})
    template['containers'][0].update(
        env=[entry(*pair) for pair in (API_ENV if api else WEB_ENV)]
        + [{'name': name, 'value': str(limits[name])} for name in sorted(limits) if api],
        resources={'cpu': 1 if api else 0.5, 'memory': '2Gi' if api else '1Gi', 'ephemeralStorage': '4Gi' if api else '2Gi'})
    return app


class FakeAzure(base.FakeAzure):
    """Production with its complete settings; every PATCH body is kept, and a sent configuration applies."""
    def __init__(self, fail=()):
        super().__init__(fail)
        self.apps, self.bodies = {kind: live_app(kind) for kind in ('api', 'web')}, []

    def patch(self, app, body):
        kind = app['name'].rsplit('-', 1)[1]
        self.bodies.append((kind, copy.deepcopy(body)))
        if 'configuration' in body['properties']:
            self.apps[kind]['properties']['configuration'] = copy.deepcopy(body['properties']['configuration'])
        super().patch(app, body)


def shape(azure):
    """Everything a rollout may change, for a before/after comparison."""
    return {kind: qa.comparable(app) for kind, app in azure.apps.items()}


class RecordTests(unittest.TestCase):
    def refused(self, message, value, secret=None):
        with self.assertRaisesRegex(SafeFailure, message) as caught:
            settings.release_of(value)
        if secret:
            self.assertNotIn(secret, str(caught.exception))

    def test_the_committed_record_is_valid_and_an_invalid_copy_is_not(self):
        settings.release_of(settings.load())
        with tempfile.TemporaryDirectory() as work:
            copied = Path(work) / 'infra'
            for folder in ('scripts', 'config'):
                (copied / folder).mkdir(parents=True)
                for path in (INFRA / folder).glob('*.py' if folder == 'scripts' else '*.json'):
                    if not path.name.endswith('.local.json'):
                        (copied / folder / path.name).write_bytes(path.read_bytes())
            command = [sys.executable, '-I', '-B', str(copied / 'scripts/production_settings.py'), 'validate']
            self.assertEqual(subprocess.run(command, capture_output=True).returncode, 0)
            broken = {**settings.load(), 'database_secret_version': 'postgresql://owner:hunter2@db'}
            (copied / 'config/production-settings.json').write_text(json.dumps(broken))
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn('FAIL: Production settings record, database_secret_version', result.stderr)
            self.assertNotIn('hunter2', result.stderr + result.stdout)

    def test_every_field_is_required_except_the_two_with_an_api_default(self):
        for field in RECORD:
            value = record()
            del value[field]
            with self.subTest(field):
                if field == 'review_ancestor_routing':
                    self.assertNotIn('REVIEW_ANCESTOR_ROUTING', settings.render(value, FOUNDATION, PROJECT)['api']['env'])
                else:
                    self.refused(field + ' is missing', value)

    def test_a_bad_value_names_its_field_and_is_never_printed(self):
        secret = 'eyJhbGciOiJIUzI1NiJ9.sekret'
        for field in RECORD:
            for bad in (secret, None, [secret], {secret: 1}, -1):
                with self.subTest((field, bad)):
                    self.refused('record, ' + field + ': ', record(**{field: bad}), secret)
        for part in RECORD['mail']:
            with self.subTest(part):
                self.refused('record, mail: ', record(mail={**RECORD['mail'], part: secret}), secret)
        self.refused('record, evidence_assistant: ', record(evidence_assistant={'enabled': secret, 'tolerance_percent': 1}), secret)
        self.refused('record, runtime_limits: ', record(runtime_limits={'NODE_OPTIONS': 1}))
        for bad in (secret, [], [secret], None, ['natural_gas_v31', 'natural_gas_v31']):
            self.refused('record, enabled_capabilities: ', record(enabled_capabilities=bad), secret)
        self.refused('record, storage_sweep_interval_seconds: ', record(storage_sweep_interval_seconds=0))

    def test_a_grace_that_leaves_no_time_to_restore_is_refused(self):
        settings.release_of(record(runtime_limits={'SHUTDOWN_GRACE_MS': 300000}))
        self.refused('record, runtime_limits: SHUTDOWN_GRACE_MS above 300000', record(runtime_limits={'SHUTDOWN_GRACE_MS': 300001}))

    def test_production_sends_only_as_itself(self):
        for change in ({'host': 'smtp.example.com'}, {'port': 465}, {'secure': True}, {'user': 'tonyai-qa-smtp'},
                       {'from': 'DoNotReply@qa.tonyai.io'}, {'from': 'DoNotReply@example.com'}):
            with self.subTest(change):
                self.refused('record, mail: ', record(mail={**RECORD['mail'], **change}))

    def test_protected_limits_and_unknown_fields_need_their_own_decision(self):
        for field in ('registration', 'api_replicas', 'cpu', 'memory', 'public_hosts', 'ip_restrictions', 'source_sha', 'x'):
            with self.subTest(field):
                self.refused('record: ' + field + ' cannot be set here.*own decision', record(**{field: 'sekret'}), 'sekret')
        self.refused('unprintable name', record(**{'postgresql://a:b@c': 1}), 'postgresql')

    def test_web_replicas_stay_in_the_range_qa_runs(self):
        for low, high in ((0, 1), (0, 2), (1, 1), (1, 2), (2, 2)):
            settings.release_of(record(web_replicas={'min': low, 'max': high}))
        for bad in ({'min': 0, 'max': 0}, {'min': 2, 'max': 1}, {'min': 0, 'max': 3}, {'min': -1, 'max': 2}, {'min': True, 'max': 2},
                    {'min': 0}, {'min': 0, 'max': 2, 'rules': []}, {'min': 0.0, 'max': 2}):
            with self.subTest(bad):
                self.refused('record, web_replicas: ', record(web_replicas=bad))

    def test_a_field_written_twice_is_refused(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / 'record.json'
            path.write_text('{"storage_cleanup_hold": true, "storage_cleanup_hold": false}')
            with self.assertRaisesRegex(SafeFailure, 'appears twice'):
                settings.load(path)
            path.write_text('{')
            with self.assertRaisesRegex(SafeFailure, 'not JSON'):
                settings.load(path)


# Terraform's computed values, as written there. A change to one needs the renderer's to change too.
EXPRESSIONS = {
    'SMTP_HOST': 'var.release.mail.host', 'SMTP_PORT': 'tostring(var.release.mail.port)', 'SMTP_SECURE': 'tostring(var.release.mail.secure)',
    'SMTP_USER': 'var.release.mail.user', 'MAIL_FROM': 'var.release.mail.from', 'APP_URL': 'local.web_origin',
    'REVIEW_ANCESTOR_ROUTING': 'tostring(var.release.review_ancestor_routing)',
    'ENABLED_CAPABILITIES': 'join(",", var.release.enabled_capabilities)',
    'EVIDENCE_ASSISTANT': 'var.release.evidence_assistant.enabled ? "on" : "off"',
    'EVIDENCE_ASSISTANT_TOLERANCE_PERCENT': 'tostring(var.release.evidence_assistant.tolerance_percent)',
    'STORAGE_CLEANUP_HOLD': 'var.release.storage_cleanup_hold ? "1" : "0"',
    'STORAGE_SWEEP_INTERVAL_SECONDS': 'tostring(var.release.storage_sweep_interval_seconds)',
    'SUPABASE_URL': 'local.supabase_url', 'WEB_ORIGIN': 'local.cors_origins', 'SUPABASE_URL_INTERNAL': 'local.supabase_url'}
# Their definitions, and how the lists reach the two apps.
DEFINITIONS = [
    'web_origin = local.bound ? "https://${local.public_hosts.web}" : local.generated_web',
    'generated_web = "https://${local.stem}-web.${var.foundation.default_domain}"',
    'cors_origins = join(",", distinct([local.web_origin, local.generated_web]))',
    'supabase_url = "https://${var.release.supabase_project_ref}.supabase.co"',
    'runtime_limits = merge(jsondecode(file("${path.module}/../../config/runtime-limits.json")), var.release.runtime_limits)']


def terraform_environment(text):
    """{list: [(name, 'value' or 'secretRef', its expression as written)]} of the application root."""
    found = {}
    for head in re.finditer(r'^  (\w+_env)\s*= ', text, re.M):
        body = re.split(r'^  (?=[^\s\]])', text[head.end():], maxsplit=1, flags=re.M)[0]
        found[head[1]] = [m.groups() for m in re.finditer(r'\{ name = "([^"]*)", (\w+) = (.*?) \}(?=,|\n)', body)]
    return found


def parity(text, rendered):
    """What Terraform and the renderer disagree on: a name on one side only, another value, or a
    form of the module this comparison does not know."""
    lists, plain = terraform_environment(text), re.sub(r' +', ' ', text)
    # Every entry was read: one written another way must not pass unseen.
    wrong = ['unread entry'] if sum(map(len, lists.values())) != len(re.findall(r'\bname\s*=\s*"', text)) else []
    wrong += [line.split(' =')[0] for line in DEFINITIONS if line + '\n' not in plain]
    joined = re.search(r'^  \], ((?:local\.\w+, )*)\[for k, v in local\.runtime_limits : \{ name = k, value = tostring\(v\) \}\]\)$', text, re.M)
    used = re.findall(r'local\.(\w+)', joined[1]) if joined else []
    if set(lists) != {'api_env', 'web_env', *used} or 'registration_env' not in used:
        wrong.append('environment lists')
    limits = json.loads((INFRA / 'config/runtime-limits.json').read_text())
    # Self-service registration is not a setting of production's record.
    wanted = {'api': [*lists.get('api_env', []), *(row for name in used if name != 'registration_env' for row in lists.get(name, [])),
                      *((name, 'value', '"' + str(value) + '"') for name, value in limits.items())], 'web': lists.get('web_env', [])}
    for kind, rows in wanted.items():
        actual = rendered[kind]['env']
        wrong += sorted({name for name, *_ in rows} ^ set(actual))
        wrong += [name for name, form, written in rows if name in actual and not (
            actual[name] == {form: written[1:-1]} if re.fullmatch(r'"[^"$]*"', written) else
            form == 'value' and set(actual[name]) == {'value'} and written == EXPRESSIONS.get(name))]
    versions = re.search(r'^ secret_versions = (.*)$', plain, re.M)[1]
    names = set(re.findall(r'([a-z-]+) = var\.release\.[a-z_.]*secret_version', versions)) - {'registration-code'}
    return wrong + ['secret ' + name for name in sorted(names ^ set(rendered['api']['secrets']))]


class TerraformParityTests(unittest.TestCase):
    """Terraform still defines QA's apps: a setting added there must reach production's renderer too."""
    text = (INFRA / 'terraform/application/variables.tf').read_text()
    main = (INFRA / 'terraform/application/main.tf').read_text()

    def rendered(self):
        return settings.render(record(evidence_assistant={'enabled': True, 'tolerance_percent': 1}, enabled_capabilities=['natural_gas_v31']),
                               FOUNDATION, PROJECT)

    def test_names_and_values_agree(self):
        self.assertEqual(parity(self.text, self.rendered()), [])
        self.assertIn('env       = each.key == "api" ? local.api_env : local.web_env', self.main)
        self.assertEqual(len(re.findall(r'\benv\s*=', self.main)), 1)

    def test_a_change_to_the_module_is_found(self):
        node = '{ name = "NODE_ENV", value = "production" }, { name = "PORT", value = "3001" }'
        changes = {
            'NEW_FLAG': (node, '{ name = "NEW_FLAG", value = "on" }, ' + node),
            'S3_REGION2': (node, '{ name = "S3_REGION2", value = "x" }, ' + node),
            'unread entry': (node, '{ value = "on", name = "LATE" }, ' + node),
            'LOG_FORMAT': ('"LOG_FORMAT", value = "json"', '"LOG_FORMAT", value = "text"'),
            'SUPABASE_URL': ('"SUPABASE_URL", value = local.supabase_url', '"SUPABASE_URL", value = local.web_origin'),
            'DATABASE_URL': ('secretRef = "database-url"', 'secretRef = "direct-url"'),
            'environment lists': ('], local.mail_env, ', '], local.new_env, local.mail_env, '),
            'supabase_url': ('.supabase.co"', '.supabase.com"'),
            'secret mail-password': ('{ smtp-password = var', '{ mail-password = var')}
        for name, (before, after) in changes.items():
            with self.subTest(name):
                self.assertEqual(self.text.count(before), 1)
                self.assertIn(name, parity(self.text.replace(before, after), self.rendered()))
        listed = self.text.replace('  api_env = concat([', '  new_env = [\n    { name = "NEW_FLAG", value = "on" }\n  ]\n  api_env = concat([')
        self.assertIn('environment lists', parity(listed, self.rendered()))
        self.assertIn('NEW_FLAG', parity(listed.replace('], local.mail_env, ', '], local.new_env, local.mail_env, '), self.rendered()))

    def test_a_change_to_the_renderer_is_found(self):
        for kind, name in (('api', 'APP_URL'), ('web', 'HOSTNAME'), ('api', 'RATE_IP_PER_MINUTE')):
            fewer, more, other = self.rendered(), self.rendered(), self.rendered()
            del fewer[kind]['env'][name]
            more[kind]['env']['EXTRA'] = {'value': '1'}
            other[kind]['env'][name] = {'secretRef': 'x'}
            with self.subTest(name):
                self.assertEqual(parity(self.text, fewer), [name])
                self.assertEqual(parity(self.text, more), ['EXTRA'])
                self.assertEqual(parity(self.text, other), [name])

    def test_size_grace_and_replicas_agree(self):
        for kind, cpu, memory in (('api', '1', '2Gi'), ('web', '0.5', '1Gi')):
            self.assertRegex(self.main, r'%s = \{ port = \d+, cpu = %s, memory = "%s"' % (kind, re.escape(cpu), memory))
            self.assertEqual(settings.SIZE[kind], {'cpu': float(cpu), 'memory': memory})
        self.assertIn('each.key == "api" ? ceil(local.runtime_limits.SHUTDOWN_GRACE_MS / 1000) : 30', self.main)
        self.assertIn('maxReplicas = each.key == "api" ? 1 : 2', self.main)
        self.assertEqual((settings.API_REPLICAS, settings.MAX_WEB_REPLICAS, settings.WEB_GRACE_SECONDS), ({'min': 1, 'max': 1}, 2, 30))
        self.assertEqual(settings.render(record(runtime_limits={'SHUTDOWN_GRACE_MS': 120001}), FOUNDATION, PROJECT)['api']['grace'], 121)


class LiveComparisonTests(unittest.TestCase):
    def found(self, change=None, kind='api', **wanted):
        app = live_app(kind)
        if change:
            change(app['properties'], app['properties']['template'], app['properties']['template']['containers'][0])
        return settings.differences(settings.live(app, kind, FOUNDATION), settings.flat(state(**wanted)[kind]))

    def test_the_renderer_reproduces_what_terraform_created(self):
        for kind in ('api', 'web'):
            self.assertEqual(self.found(kind=kind), [])
            # Applying it changes nothing at all, not even the order of a list.
            self.assertEqual(settings.applied(live_app(kind), kind, state()[kind], FOUNDATION), live_app(kind))

    def test_every_kind_of_hand_edit_is_found_by_name(self):
        edits = {
            'RATE_IP_PER_MINUTE': lambda p, t, c: next(e for e in c['env'] if e['name'] == 'RATE_IP_PER_MINUTE').update(value='9999'),
            'NEW': lambda p, t, c: c['env'].append({'name': 'NEW', 'value': 'x'}),
            'LOG_FORMAT': lambda p, t, c: c['env'].remove({'name': 'LOG_FORMAT', 'value': 'json'}),
            'PORT': lambda p, t, c: c['env'].append({'name': 'PORT', 'value': '3001'}),
            'DATABASE_URL': lambda p, t, c: next(e for e in c['env'] if e['name'] == 'DATABASE_URL').update(secretRef=None, value='postgresql://x'),
            'SMTP_PASSWORD': lambda p, t, c: next(e for e in c['env'] if e['name'] == 'SMTP_PASSWORD').update(value='pw'),
            'termination grace': lambda p, t, c: t.update(terminationGracePeriodSeconds=30),
            'minimum replicas': lambda p, t, c: t['scale'].update(minReplicas=0),
            'maximum replicas': lambda p, t, c: t['scale'].update(maxReplicas=2),
            'CPU': lambda p, t, c: c['resources'].update(cpu=2), 'memory': lambda p, t, c: c['resources'].update(memory='4Gi'),
            'secret database-url': lambda p, t, c: p['configuration']['secrets'][0].update(keyVaultUrl='https://tonyaiprodkv98.vault.azure.net/secrets/database-url/' + DATABASE),
            'secret smtp-password': lambda p, t, c: p['configuration']['secrets'][1].update(identity='/subscriptions/other'),
            'secret supabase-service-role-key': lambda p, t, c: p['configuration']['secrets'][2].update(value='sekret'),
            'secret extra': lambda p, t, c: p['configuration']['secrets'].append({'name': 'extra'})}
        # Not settings of the record: whatever Terraform never set is a hand edit.
        edits.update({
            'init containers': lambda p, t, c: t.update(initContainers=[{'name': 'x', 'env': [{'name': 'U', 'secretRef': 'database-url'}]}]),
            'volumes': lambda p, t, c: t.update(volumes=[{'name': 'x'}]), 'volume mounts': lambda p, t, c: c.update(volumeMounts=[{}]),
            'command': lambda p, t, c: c.update(command=['sh']), 'arguments': lambda p, t, c: c.update(args=['-c']),
            'Dapr': lambda p, t, c: p['configuration'].update(dapr={'enabled': True}),
            'revision mode': lambda p, t, c: p['configuration'].update(activeRevisionsMode='Multiple'),
            'service bindings': lambda p, t, c: t.update(serviceBinds=[{'name': 'x'}]),
            'registry': lambda p, t, c: p['configuration']['registries'].append({'server': 'evil.azurecr.io'})})
        self.assertEqual(set(settings.FOREIGN) - set(edits), {'managed identity'})
        for name, edit in edits.items():
            with self.subTest(name):
                self.assertEqual(self.found(edit), [name])
        self.assertEqual(self.found(lambda p, t, c: p['configuration']['registries'][0].update(username='x')), ['registry'])
        self.assertEqual(self.found(lambda p, t, c: p['configuration']['registries'][0].update(identity='system')), ['registry'])
        for change in ({'type': 'SystemAssigned, UserAssigned'}, {'userAssignedIdentities': {**live_app('api')['identity']['userAssignedIdentities'], 'x': {}}}):
            app = live_app('api')
            app['identity'].update(change)
            with self.subTest(change):
                self.assertEqual(settings.differences(settings.live(app, 'api', FOUNDATION), settings.flat(state()['api'])), ['managed identity'])
        self.assertEqual(self.found(lambda p, t, c: p['configuration'].update(secrets=None)),
                         ['secret database-url', 'secret smtp-password', 'secret supabase-service-role-key'])

    def test_arm_echoes_are_not_drift(self):
        def echo(p, t, c):
            next(e for e in c['env'] if e['name'] == 'DATABASE_URL')['value'] = ''
            p['configuration']['secrets'][0]['identity'] = p['configuration']['secrets'][0]['identity'].replace('resourceGroups', 'resourcegroups')
        self.assertEqual(self.found(echo), [])

    def test_names_in_a_public_log_are_never_free_text(self):
        self.assertEqual(settings.named('api', 'RATE_X'), 'API RATE_X')
        self.assertEqual(settings.named('web', 'minimum replicas'), 'web minimum replicas')
        self.assertEqual(settings.named('web', 'init containers'), 'web init containers')
        self.assertEqual(settings.named('api', 'secret database-url'), 'API secret database-url')
        for free in ('##[error]x', 'a b', 'x' * 65, 'secret a b'):
            with self.subTest(free):
                self.assertTrue(settings.named('api', free).endswith('(unprintable name)'))


class CheckTests(unittest.TestCase):
    """`check` accepts the state the summary started from, the one applied, or one a failed deploy tried."""
    def check(self, start=START, azure=None, commits=(), **states):
        known = {'HEAD': state(web_replicas={'min': 1, 'max': 2}), START: state(), **states}
        self.asked, self.range = [], None
        def render(sha):
            self.asked.append(sha)
            if isinstance(known.get(sha), Exception):
                raise known[sha]
            return known.get(sha)
        def git(*args):
            if args[0] == 'merge-base':
                return (0 if args[2] in (START, LIVE, BETWEEN) else 1), ''
            self.assertEqual(args, ('rev-list', '--first-parent', 'HEAD', '--', 'infra/scripts', 'infra/config'))
            self.range = args[2]
            return 0, '\n'.join(commits)
        prod.check_settings(FOUNDATION, PROJECT, start, azure or FakeAzure(), git, render)

    def accepted(self, *args, **options):
        try:
            self.check(*args, **options)
        except SafeFailure as error:
            self.fail('refused: ' + str(error))

    def edited(self, name='LOG_FORMAT', value='postgresql://o:sekret@h'):
        azure = FakeAzure()
        row = next(e for e in azure.apps['api']['properties']['template']['containers'][0]['env'] if e['name'] == name)
        row['value'] = value
        return azure

    def test_the_described_start_and_the_applied_state_are_accepted(self):
        self.accepted()
        self.assertEqual(self.asked, [START, 'HEAD'])
        done = FakeAzure()
        done.apps['web']['properties']['template']['scale']['minReplicas'] = 1
        self.accepted(azure=done)

    def test_a_hand_edit_stops_the_run_and_only_its_name_is_shown(self):
        with self.assertRaises(SafeFailure) as caught:
            self.check(azure=self.edited())
        self.assertIn('differ from every version the summary compared with: API LOG_FORMAT.', str(caught.exception))
        self.assertIn('The apps were not changed', str(caught.exception))
        self.assertNotIn('sekret', str(caught.exception))

    def test_a_half_finished_earlier_run_is_accepted_only_when_the_summary_showed_it(self):
        azure = FakeAzure()
        azure.apps['api']['properties']['template']['containers'][0]['env'] = [
            {**e, 'value': '301'} if e['name'] == 'STORAGE_SWEEP_INTERVAL_SECONDS' else e
            for e in live_app('api')['properties']['template']['containers'][0]['env']]
        tried = {BETWEEN: state(storage_sweep_interval_seconds=301)}
        self.accepted(START + ' ' + BETWEEN, azure, **tried)
        # A deploy whose record never rendered cannot have applied it: it is passed over.
        self.accepted(START + ' ' + LIVE + ' ' + BETWEEN, azure, **{LIVE: SafeFailure('x'), **tried})
        # On main, but no deploy tried it, so the approver never saw it.
        with self.assertRaisesRegex(SafeFailure, 'API STORAGE_SWEEP_INTERVAL_SECONDS'):
            self.check(azure=azure, commits=(BETWEEN,), **tried)
        self.assertIsNone(self.range)

    def test_the_first_run_accepts_only_the_record_itself(self):
        same = {'HEAD': state()}
        self.accepted(start=LIVE, **same)
        changed = {'HEAD': state(web_replicas={'min': 1, 'max': 2}), BETWEEN: state()}
        with self.assertRaisesRegex(SafeFailure, 'web minimum replicas'):
            self.check(start=LIVE, commits=(BETWEEN,), **changed)

    def test_without_a_known_start_any_reviewed_state_of_main_counts(self):
        self.accepted(start=prod.UNKNOWN, commits=(BETWEEN,), **{BETWEEN: state()})
        self.assertEqual(self.range, 'HEAD')
        with self.assertRaisesRegex(SafeFailure, 'API LOG_FORMAT'):
            self.check(start=prod.UNKNOWN, azure=self.edited(), commits=(BETWEEN, SHA, START), **{BETWEEN: state()})
        # The walk ends where the record begins: SHA has none, so START is never rendered.
        self.assertEqual(self.asked, ['HEAD', BETWEEN, SHA])

    def test_a_start_that_is_not_mains_or_a_missing_record_is_refused(self):
        for start in ('', 'main', SHA, START + ' ' + SHA, START + ' ' + prod.UNKNOWN, prod.UNKNOWN + ' ' + SHA):
            with self.subTest(start), self.assertRaisesRegex(SafeFailure, 'are not main'):
                self.check(start=start)
        with self.assertRaisesRegex(SafeFailure, 'no production settings record'):
            self.check(HEAD=None)


class RenderAtCommitTests(unittest.TestCase):
    """A commit is rendered by its own scripts, in a process that sees neither this checkout nor a token."""
    def git(self, record_value=RECORD, script=None):
        def read(*args):
            if args[0] == 'ls-tree':
                return b'' if record_value is None else prod.RECORD.encode()
            self.assertEqual(args, ('archive', '--format=tar', SHA, 'infra/scripts', 'infra/config'))
            packed = io.BytesIO()
            with tarfile.open(fileobj=packed, mode='w') as tree:
                def add(name, data):
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    tree.addfile(info, io.BytesIO(data))
                for path in sorted([*(INFRA / 'scripts').glob('*.py'), *(INFRA / 'config').glob('*.json')]):
                    if path.name.endswith('.local.json') or path.name == 'production-settings.json':
                        continue
                    data = script if script and path.name == 'production_settings.py' else path.read_bytes()
                    add('infra/' + path.parent.name + '/' + path.name, data)
                add(prod.RECORD, json.dumps(record_value).encode())
            return packed.getvalue()
        return read

    def test_renders_the_commits_own_record(self):
        self.assertEqual(prod.settings_at(SHA, FOUNDATION, PROJECT, self.git()), state())
        changed = record(web_replicas={'min': 1, 'max': 2})
        self.assertEqual(prod.settings_at(SHA, FOUNDATION, PROJECT, self.git(changed))['web']['replicas'], {'min': 1, 'max': 2})
        self.assertIsNone(prod.settings_at(SHA, FOUNDATION, PROJECT, self.git(None)))

    def test_uses_the_commits_own_scripts_without_the_callers_environment(self):
        script = b'import json, os\nprint(json.dumps(sorted(os.environ)))\n'
        with patch.dict('os.environ', {'GH_TOKEN': 'sekret'}):
            seen = prod.settings_at(SHA, FOUNDATION, PROJECT, self.git(script=script))
        self.assertNotIn('GH_TOKEN', seen)

    def test_a_refused_record_says_why_and_other_output_is_withheld(self):
        with self.assertRaisesRegex(SafeFailure, r'of bbbbbbbb\. FAIL: Production settings record: registration cannot be set'):
            prod.settings_at(SHA, FOUNDATION, PROJECT, self.git(record(registration={})))
        with self.assertRaises(SafeFailure) as caught:
            prod.settings_at(SHA, FOUNDATION, PROJECT, self.git(script=b'raise ValueError("sekret")'))
        self.assertNotIn('sekret', str(caught.exception))


class SummaryTests(unittest.TestCase):
    def lines(self, before, after, start=START):
        text, changed = prod.describe_settings(before, after, start)
        return '\n'.join(text), changed

    def test_names_every_change_with_old_and_new_value(self):
        before = state(evidence_assistant={'enabled': False, 'tolerance_percent': 1})
        after = state(web_replicas={'min': 1, 'max': 2}, runtime_limits={'RATE_IP_PER_MINUTE': 240})
        before['api']['env'].pop('REVIEW_ANCESTOR_ROUTING', None)
        text, changed = self.lines(before, after)
        self.assertTrue(changed)
        self.assertEqual(text.splitlines()[2:], [
            '- API `EVIDENCE_ASSISTANT`: removed, was `off`', '- API `EVIDENCE_ASSISTANT_TOLERANCE_PERCENT`: removed, was `1`',
            '- API `RATE_IP_PER_MINUTE`: `120` → `240`', '- API `REVIEW_ANCESTOR_ROUTING`: added, `true`',
            '- web `minimum replicas`: `0` → `1`'])

    def test_a_secret_is_only_a_changed_version(self):
        text, changed = self.lines(state(), state(database_secret_version=ROTATED))
        self.assertTrue(changed)
        self.assertIn('- API `secret database-url`: ', text)
        self.assertIn('another version', text)
        for version in (DATABASE, ROTATED):
            self.assertNotIn(version, text)

    def test_releasing_the_cleanup_hold_is_marked_as_deleting(self):
        for before, start in ((state(), START), (None, prod.UNKNOWN)):
            with self.subTest(start):
                self.assertIn('can delete data', self.lines(before, state(storage_cleanup_hold=False), start)[0])
        for before, after in ((state(), state()), (state(storage_cleanup_hold=False), state()),
                              (state(storage_cleanup_hold=False), state(storage_cleanup_hold=False))):
            self.assertNotIn('can delete data', self.lines(before, after)[0])

    def test_settings_a_failed_deploy_may_have_left_are_shown_against_this_run(self):
        released = state(storage_cleanup_hold=False)
        lines, changed = prod.describe_settings(released, released, START, [state(), state()])
        text = '\n'.join(lines)
        self.assertTrue(changed)
        self.assertIn('No settings change since the last successful deploy.', text)
        self.assertEqual(text.count('did not finish'), 1)
        self.assertIn('- API `STORAGE_CLEANUP_HOLD`: `1` → `0`', text)
        self.assertIn('can delete data', text)
        self.assertIn('does not bring a file back', text)
        # The same settings as before, or as now: nothing to add.
        after = state(web_replicas={'min': 1, 'max': 2})
        self.assertEqual(prod.describe_settings(state(), after, START, [state(), after]), prod.describe_settings(state(), after, START))
        self.assertEqual(prod.describe_settings(state(), state(), START, [state()]), prod.describe_settings(state(), state(), START))

    def test_no_change_first_use_and_unknown_start(self):
        self.assertEqual(self.lines(state(), state()), ('**Settings**\n\nNo settings change.', False))
        text, changed = self.lines(None, state())
        self.assertFalse(changed)
        self.assertIn('first run with the settings record', text)
        text, changed = self.lines(None, state(), prod.UNKNOWN)
        self.assertIn('are not available', text)
        self.assertIn('Addresses with `placeholder` get production', text)
        for name in [*state()['api']['env'], *state()['web']['env'], 'minimum replicas', 'termination grace', 'secret database-url']:
            self.assertIn('`' + name + '`: ', text)
        self.assertNotIn(DATABASE, text)

    def test_a_value_cannot_break_out_of_its_line(self):
        self.assertEqual(prod.code('a`\n##[x'), '`a??##[x`')

    def describe(self, live=LIVE, files='apps/web/a.tsx\n', applied=((), False)):
        return '\n'.join(prod.describe(base.tested(), '10', live, True, lambda *a: base.git(*a, files=files), base.read_git, applied))

    def test_a_settings_only_run_is_a_change(self):
        lines = prod.describe_settings(state(), state(web_replicas={'min': 1, 'max': 2}), START)
        text = self.describe(live=SHA, applied=lines)
        self.assertIn('applies the settings change below with the same release', text)
        self.assertIn('- web `minimum replicas`: `0` → `1`', text)
        self.assertNotIn('redeploys it', text)
        plain = self.describe(live=SHA, applied=prod.describe_settings(state(), state(), START))
        self.assertIn('Approving redeploys it', plain)
        self.assertIn('No settings change.', plain)
        self.assertIn('- web `minimum replicas`', self.describe(applied=lines))

    def test_only_files_the_record_does_not_cover_are_warned_about(self):
        covered = prod.RECORD + '\ninfra/config/runtime-limits.json\n'
        self.assertNotIn('hosted configuration', self.describe(files=covered))
        text = self.describe(files=covered + 'infra/terraform/foundation/main.tf\n')
        self.assertIn('hosted configuration that the settings record does not cover', text)
        self.assertIn('- `infra/terraform/foundation/main.tf`', text)
        self.assertNotIn('- `' + prod.RECORD, text)


class RolloutTests(unittest.TestCase):
    def rollout(self, azure, forward_only=None, fetch=None, desired=True, shield=lambda: None, patch_app=None, state=None, **changes):
        wanted = state or globals()['state'](**changes)
        apply = (lambda kind, app: settings.applied(app, kind, wanted[kind], FOUNDATION)) if desired else None
        self.logs, self.waits = [], []
        qa.rollout(FOUNDATION, base.record(), SHA, 'p7-1', azure, patch_app or azure.patch, qa.Arm(FOUNDATION).owns, sleep=self.waits.append,
                   fetch=fetch or (lambda url: 401 if url.endswith('/synthetic') else 200), log=self.logs.append,
                   forward_only=forward_only, shield=shield, desired=apply)

    def served(self, azure, **options):
        try:
            self.rollout(azure, **options)
        except SafeFailure as error:
            self.fail('refused: ' + str(error))

    changes = {'web_replicas': {'min': 1, 'max': 2}, 'runtime_limits': {'RATE_IP_PER_MINUTE': 240, 'SHUTDOWN_GRACE_MS': 180000},
               'database_secret_version': ROTATED}

    def test_images_and_settings_move_in_one_update_per_app(self):
        azure, before = FakeAzure(), FakeAzure()
        self.served(azure, **self.changes)
        self.assertEqual([kind for kind, _ in azure.bodies], ['api', 'web'])
        for kind in ('api', 'web'):
            live = settings.live(azure.apps[kind], kind, FOUNDATION)
            self.assertEqual(settings.differences(live, settings.flat(state(**self.changes)[kind])), [])
        # Nothing else moved: put the settings back and both apps are as they were.
        for kind in ('api', 'web'):
            azure.apps[kind] = settings.applied(azure.apps[kind], kind, state()[kind], FOUNDATION)
        self.assertEqual(shape(azure), shape(before))

    def test_secret_references_are_sent_only_when_a_version_changes(self):
        azure = FakeAzure()
        self.served(azure, web_replicas={'min': 1, 'max': 2})
        self.assertEqual([set(body['properties']) for _, body in azure.bodies], [{'template'}, {'template'}])
        azure = FakeAzure()
        self.served(azure, database_secret_version=ROTATED)
        self.assertEqual([set(body['properties']) for _, body in azure.bodies], [{'template', 'configuration'}, {'template'}])
        sent, live = azure.bodies[0][1]['properties']['configuration'], live_app('api')['properties']['configuration']
        self.assertTrue(sent['secrets'][0].pop('keyVaultUrl').endswith('/database-url/' + ROTATED))
        del live['secrets'][0]['keyVaultUrl']
        self.assertEqual(sent, live)

    def test_without_desired_settings_the_request_and_checks_are_todays(self):
        azure, before = FakeAzure(), FakeAzure()
        self.served(azure, desired=False)
        for kind, body in azure.bodies:
            template = copy.deepcopy(before.apps[kind]['properties']['template'])
            template['containers'][0]['image'] = 'tonyaiprodacr99.azurecr.io/tonyai/' + kind + '@' + base.record()[kind + '_digest']
            template['revisionSuffix'] = 'p7-1'
            self.assertEqual(body, {'tags': {'source': SHA, 'release': 'p7-1'}, 'properties': {'template': template}})
        failing = FakeAzure(fail=('web',))
        with self.assertRaisesRegex(SafeFailure, 'was rolled back'):
            self.rollout(failing, desired=False)
        self.assertEqual({frozenset(body['properties']) for _, body in failing.bodies}, {frozenset({'template'})})
        self.assertIn('Rolling back to the previous images.', self.logs[-4])
        # Without them a changed setting is still refused, in the words QA knows.
        changed = FakeAzure()
        def meddle(app, body):
            body['properties']['template']['terminationGracePeriodSeconds'] = 60
            changed.patch(app, body)
        with self.assertRaisesRegex(SafeFailure, 'changed beyond its image; Terraform owns configuration'):
            self.rollout(changed, desired=False, patch_app=meddle)

    def test_a_result_that_differs_from_the_record_fails_and_is_restored(self):
        azure = FakeAzure()
        def lossy(app, body):
            if body['tags']['release'] == 'p7-1':
                body['properties']['template']['containers'][0]['env'].pop()
            azure.patch(app, body)
        with self.assertRaisesRegex(SafeFailure, 'was rolled back: The api app differs from its reviewed settings'):
            self.rollout(azure, patch_app=lossy, **self.changes)
        self.assertEqual(shape(azure), shape(FakeAzure()))

    def test_what_azure_adds_to_its_answer_is_neither_drift_nor_a_failure(self):
        class Echoing(FakeAzure):
            def patch(self, app, body):
                super().patch(app, body)
                self.echo(self.apps['api']['properties'])

            def echo(self, api):
                for item in api['template']['containers'][0]['env']:
                    if 'secretRef' in item:
                        item['value'] = ''
                rows = api['configuration']['secrets']
                for row in rows:
                    row['identity'] = row['identity'].replace('resourceGroups', 'resourcegroups')
                rows.sort(key=lambda row: row['name'], reverse=True)
        for changes in ({}, self.changes):
            azure = Echoing()
            azure.echo(azure.apps['api']['properties'])
            self.served(azure, **changes)
            azure = Echoing(fail=('web',))
            with self.assertRaisesRegex(SafeFailure, 'was rolled back'):
                self.rollout(azure, **changes)
        nothing = FakeAzure()
        def nulls(app, body):
            nothing.patch(app, body)
            for item in nothing.apps['api']['properties']['template']['containers'][0]['env']:
                item.setdefault('value', None)
        self.served(nothing, patch_app=nulls, **self.changes)
        # Still strict about the reference itself.
        moved = FakeAzure()
        def meddle(app, body):
            moved.patch(app, body)
            moved.apps['api']['properties']['configuration']['secrets'][0]['identity'] += '-other'
        with self.assertRaisesRegex(SafeFailure, 'ROLLBACK INCOMPLETE for api'):
            self.rollout(moved, patch_app=meddle, web_replicas={'min': 1, 'max': 2})

    def test_a_new_secret_version_azure_did_not_take_is_a_failure(self):
        azure = FakeAzure()
        def ignoring(app, body):
            body['properties'].pop('configuration', None)
            azure.patch(app, body)
        with self.assertRaisesRegex(SafeFailure, 'was rolled back: The api app differs from its reviewed settings'):
            self.rollout(azure, patch_app=ignoring, database_secret_version=ROTATED)
        self.assertEqual(shape(azure), shape(FakeAzure()))

    def test_every_setting_moves_and_a_removed_one_goes(self):
        azure = FakeAzure()
        for kind in ('api', 'web'):
            template = azure.apps[kind]['properties']['template']
            template['containers'][0]['env'].append({'name': 'GONE', 'value': '1'})
            template['containers'][0]['resources'].update(cpu=2, memory='4Gi')
            template['scale'].update(minReplicas=2, maxReplicas=5)
        wanted = record()
        del wanted['review_ancestor_routing']
        self.served(azure, state=json.loads(json.dumps(settings.render(wanted, FOUNDATION, PROJECT))))
        for kind in ('api', 'web'):
            live = settings.live(azure.apps[kind], kind, FOUNDATION)
            self.assertNotIn('GONE', live)
            self.assertNotIn('REVIEW_ANCESTOR_ROUTING', live)
            self.assertEqual(settings.differences(live, settings.flat(settings.render(wanted, FOUNDATION, PROJECT)[kind])), [])
            self.assertIn('ephemeralStorage', azure.apps[kind]['properties']['template']['containers'][0]['resources'])

    def test_a_half_finished_run_is_completed(self):
        azure = FakeAzure()
        azure.apps['api'] = settings.applied(azure.apps['api'], 'api', state(**self.changes)['api'], FOUNDATION)
        self.served(azure, **self.changes)
        for kind in ('api', 'web'):
            self.assertEqual(settings.differences(settings.live(azure.apps[kind], kind, FOUNDATION), settings.flat(state(**self.changes)[kind])), [])

    def test_a_failure_in_either_app_or_the_public_checks_restores_everything(self):
        down = lambda url: 503 if len(self.logs) < 4 and url.endswith('/login') else 401 if url.endswith('/synthetic') else 200
        for name, azure, fetch in (('api', FakeAzure(fail=('api',)), None), ('web', FakeAzure(fail=('web',)), None), ('public', FakeAzure(), down)):
            with self.subTest(name), self.assertRaisesRegex(SafeFailure, 'was rolled back'):
                self.rollout(azure, fetch=fetch, **self.changes)
            self.assertEqual(shape(azure), shape(FakeAzure()))
            self.assertEqual({app['tags']['source'] for app in azure.apps.values()}, {LIVE})
            self.assertTrue(any('previous images and settings' in line for line in self.logs))
            # The API's previous secret versions were sent back, not left to a merge.
            restored = [body for kind, body in azure.bodies if kind == 'api'][-1]
            self.assertEqual(restored['properties'].get('configuration'), live_app('api')['properties']['configuration'])

    def test_a_cancelled_run_is_restored(self):
        azure, shielded = FakeAzure(), []
        def cancelled(app, body):
            azure.patch(app, body)
            if len(azure.bodies) == 2:
                raise KeyboardInterrupt()
        with self.assertRaisesRegex(SafeFailure, 'was rolled back'):
            self.rollout(azure, patch_app=cancelled, shield=lambda: shielded.append(1), **self.changes)
        self.assertEqual((shape(azure), shielded), (shape(FakeAzure()), [1]))

    def test_a_restore_that_does_not_read_back_is_incomplete(self):
        azure = FakeAzure(fail=('api',))
        def lossy(app, body):
            if body['tags']['release'].endswith('-rb'):
                del body['properties']['configuration']
            azure.patch(app, body)
        with self.assertRaisesRegex(SafeFailure, 'ROLLBACK INCOMPLETE for api'):
            self.rollout(azure, patch_app=lossy, **self.changes)

    def test_after_a_forward_only_migration_neither_images_nor_settings_are_restored(self):
        azure = FakeAzure(fail=('api',))
        with self.assertRaisesRegex(SafeFailure, 'was NOT rolled back.*Production is down until'):
            self.rollout(azure, lambda before: ['20260102000000_b'], **self.changes)
        self.assertEqual(len(azure.bodies), 1)

    def test_the_longer_grace_decides_how_long_a_stop_may_take(self):
        seen = []
        with patch.object(qa, 'drain', lambda *a, attempts, **k: seen.append(attempts)):
            self.served(FakeAzure(), **self.changes)
            self.served(FakeAzure(), runtime_limits={'SHUTDOWN_GRACE_MS': 110000})
            self.served(FakeAzure(), desired=False)
            self.assertEqual(seen, [(180000 + 31999) // 2000, (120000 + 31999) // 2000, (120000 + 31999) // 2000])
            seen.clear()
            # The restore stops the process that got the longer grace.
            with self.assertRaisesRegex(SafeFailure, 'was rolled back'):
                self.rollout(FakeAzure(fail=('web',)), **self.changes)
        self.assertEqual(seen, [(180000 + 31999) // 2000] * 2)


class CommandTests(unittest.TestCase):
    env = {**base.ENV, **base.APPROVED, 'SUPABASE_PROJECT_REF': PROJECT, 'DIRECT_URL_SECRET_VERSION': 'e' * 32}

    def test_prepare_renders_both_commits_and_hands_over_the_start(self):
        asked = []
        def render(sha, foundation, project):
            asked.append(sha)
            self.assertEqual({'foundation': foundation, 'project': project}, settings.PLACEHOLDER)
            if sha == LIVE:
                raise SafeFailure('does not render')
            return state(web_replicas={'min': int(sha == 'HEAD'), 'max': 1 if sha == BETWEEN else 2})
        with tempfile.TemporaryDirectory() as work:
            path, output, summary = (Path(work) / n for n in ('candidate.json', 'out', 'summary'))
            path.write_text(json.dumps(base.tested()))
            with patch.object(prod, 'verify_environment'), patch.object(prod, 'last_production_source', lambda: (SHA, True, START)), \
                    patch.object(prod, 'unfinished_production_sources', lambda: [BETWEEN, LIVE]), \
                    patch.object(prod, 'check_candidate', lambda c: SHA), patch.object(qa, 'fetch_candidate', lambda *a: path), \
                    patch.object(prod, 'settings_at', render), patch.object(qa, 'git', base.git), patch('builtins.print'), \
                    patch.object(prod, 'describe', lambda *a, applied, real=prod.describe: real(*a, run_git=base.git, read_git=base.read_git, applied=applied)):
                prod.main(['prepare', '--run-id', '5'], {'GITHUB_OUTPUT': str(output), 'GITHUB_STEP_SUMMARY': str(summary)})
            self.assertEqual(asked, [START, 'HEAD', BETWEEN, LIVE])
            self.assertIn('did not finish', summary.read_text())
            # LIVE could not be read, so nobody saw its settings and `check` must not accept them.
            self.assertIn('- web `maximum replicas`: `1` → `2`', summary.read_text())
            self.assertIn('described_settings=' + START + ' ' + BETWEEN + '\n', output.read_text())
            self.assertIn('- web `minimum replicas`: `0` → `1`', summary.read_text())
            with patch.object(prod, 'verify_environment'), patch.object(prod, 'last_production_source', lambda: (LIVE, False, prod.UNKNOWN)), \
                    patch.object(prod, 'check_candidate', lambda c: SHA), patch.object(qa, 'fetch_candidate', lambda *a: path), \
                    patch.object(prod, 'settings_at', lambda *a, **k: None), \
                    self.assertRaisesRegex(SafeFailure, 'no production settings record'):
                prod.main(['prepare', '--run-id', '5'], {'GITHUB_STEP_SUMMARY': str(summary)})

    def test_the_start_is_the_commit_the_last_successful_run_ran_from(self):
        def download(run_id, name, directory):
            (Path(directory) / 'production.json').write_text(json.dumps({'source_sha': LIVE}))
        last = base.GitHub([], production=[base.run(5, head_sha=SHA)])
        self.assertEqual(prod.last_production_source(last, download, base.git), (LIVE, True, SHA))

    def test_deploys_that_failed_after_the_last_success_are_looked_at(self):
        made = lambda *runs: prod.unfinished_production_sources(base.GitHub([], production=[*runs]), base.git)
        last, failed = base.run(5), base.run(6, 'failure', head_sha=LIVE)
        self.assertEqual(made(last, failed), [LIVE])
        self.assertEqual(made(last, failed, base.run(7, 'cancelled', head_sha=LIVE)), [LIVE])
        self.assertEqual(made(failed, base.run(7)), [])
        self.assertEqual(made(last, base.run(6, 'failure', head_sha='d' * 40)), [])
        self.assertEqual(made(last, base.run(6, None, head_sha=LIVE, status='in_progress')), [])

    def test_a_hold_set_after_the_last_check_is_never_released(self):
        azure, reads = FakeAzure(), []
        def held(real):
            def read(foundation, kind, read_arm):
                app = real(foundation, kind, read_arm)
                reads.append(kind)
                # main's own reading, the live check's two, then the rollout's.
                if len(reads) == 4:
                    next(e for e in azure.apps['api']['properties']['template']['containers'][0]['env'] if e['name'] == 'STORAGE_CLEANUP_HOLD')['value'] = '1'
                    app = real(foundation, kind, read_arm)
                return app
            return read
        released = state(storage_cleanup_hold=False)
        for kind in ('api', 'web'):
            azure.apps[kind] = settings.applied(azure.apps[kind], kind, released[kind], FOUNDATION)
        with tempfile.TemporaryDirectory() as work, patch.object(prod, 'check_candidate', lambda c: SHA), patch('builtins.print'), \
                patch.object(prod, 'bind'), patch.object(prod.signal, 'signal'), patch.object(prod, 'settings_at', lambda *a: released), \
                patch.object(prod.check_settings, '__defaults__', (base.git, None)), patch.object(qa.Arm, 'patch', lambda self, *a: azure.patch(*a)), \
                patch.object(qa.Arm, '__call__', lambda self, *a: azure(*a)), patch.object(qa, 'show', held(qa.show)), \
                patch.object(qa, 'smoke', side_effect=AssertionError('unexpected smoke after a hold change')), \
                self.assertRaisesRegex(SafeFailure, "api app's settings changed while this run was working"):
            prod.main(['rollout', *self.files(work)], {**self.env, 'DESCRIBED_SETTINGS': LIVE})
        self.assertEqual((reads[:4], azure.bodies), (['api', 'api', 'web', 'api'], []))

    def files(self, work):
        for name, data in (('qa.json', base.tested()), ('production.json', base.record())):
            (Path(work) / name).write_text(json.dumps(data))
        return ['--qa', work + '/qa.json', '--release', work + '/production.json']

    def test_check_compares_the_live_settings_with_the_described_start(self):
        seen = []
        accepted = {'api': settings.live(live_app('api'), 'api', FOUNDATION)}
        with tempfile.TemporaryDirectory() as work, patch.object(prod, 'check_candidate', lambda c: SHA), patch('builtins.print'), \
                patch.object(prod, 'check_live', return_value=LIVE), patch.object(prod, 'settings_at', lambda *a: state()), \
                patch.object(prod, 'check_settings', lambda *a: seen.append(a[:3]) or accepted):
            prod.main(['check', *self.files(work)], {**self.env, 'DESCRIBED_SETTINGS': START})
            prod.main(['check', *self.files(work)], self.env)
        # A start that never arrived is not `unknown`: check_settings refuses the empty one.
        self.assertEqual(seen, [(FOUNDATION, PROJECT, START), (FOUNDATION, PROJECT, '')])

    def test_check_refuses_a_capability_a_release_cannot_read(self):
        accepted = {'api': settings.live(live_app('api'), 'api', FOUNDATION)}
        on = state(enabled_capabilities=['natural_gas_v31'])
        with tempfile.TemporaryDirectory() as work, patch.object(prod, 'check_candidate', lambda c: SHA), patch('builtins.print'), \
                patch.object(prod, 'check_live', return_value=LIVE), patch.object(prod, 'settings_at', lambda *a: on), \
                patch.object(prod, 'check_settings', lambda *a: accepted), \
                patch.object(prod.check_capabilities, '__defaults__', (lambda *a: b'',)), \
                self.assertRaisesRegex(SafeFailure, 'to deploy .* cannot read what natural_gas_v31 writes'):
            prod.main(['check', *self.files(work)], {**self.env, 'DESCRIBED_SETTINGS': START})

    def test_rollout_applies_this_commits_settings(self):
        wanted, seen, checked = state(web_replicas={'min': 1, 'max': 2}), {}, []
        refused = []
        accepted = {kind: settings.live(live_app(kind), kind, FOUNDATION) for kind in ('api', 'web')}
        def rollout(*args, desired, **options):
            self.assertIsNotNone(desired)
            try:
                seen.update({kind: desired(kind, live_app(kind)) for kind in ('api', 'web')})
            except SafeFailure as error:
                refused.append(str(error))
        with tempfile.TemporaryDirectory() as work, patch.object(prod, 'check_candidate', lambda c: SHA), patch('builtins.print'), \
                patch.object(qa, 'show', lambda f, kind, read: live_app(kind)), patch.object(prod, 'bind'), patch.object(prod.signal, 'signal'), \
                patch.object(qa, 'rollout', rollout), patch.object(prod, 'settings_at', lambda sha, *a: wanted if sha == 'HEAD' else None), \
                patch.object(prod, 'check_settings', lambda *a: checked.append(a[:3]) or accepted):
            prod.main(['rollout', *self.files(work)], {**self.env, 'DESCRIBED_SETTINGS': START})
            self.assertEqual(checked, [(FOUNDATION, PROJECT, START)])
            self.assertEqual(refused, [])
            seen_first = dict(seen)
            seen.clear()
            # A hand edit made during the build and the migration stops the run before either app moves.
            with patch.object(prod, 'check_settings', side_effect=SafeFailure('differ')), self.assertRaisesRegex(SafeFailure, 'differ'):
                prod.main(['rollout', *self.files(work)], {**self.env, 'DESCRIBED_SETTINGS': START})
            self.assertEqual(seen, {})
            # Nor does anything move when the settings cannot be brought about completely.
            with patch.object(settings, 'applied', lambda app, *a: app):
                prod.main(['rollout', *self.files(work)], {**self.env, 'DESCRIBED_SETTINGS': START})
            self.assertIn('web app to its reviewed settings. Neither', ''.join(refused))
            # Between that check and the rollout's own reading: found before the API is stopped.
            refused.clear()
            with patch.dict(accepted, web={**accepted['web'], 'minimum replicas': 2}):
                prod.main(['rollout', *self.files(work)], {**self.env, 'DESCRIBED_SETTINGS': START})
            self.assertIn('web app\'s settings changed while this run was working', ''.join(refused))
            self.assertEqual(seen, {})
            seen.update(seen_first)
        self.assertEqual(seen['api'], live_app('api'))
        self.assertEqual(seen['web']['properties']['template']['scale']['minReplicas'], 1)

    def test_the_owner_can_compare_without_a_release(self):
        with tempfile.TemporaryDirectory() as work, patch('builtins.print') as said, patch.object(qa, 'git', base.git):
            path = Path(work) / 'record.json'
            path.write_text(json.dumps(RECORD))
            with patch.object(settings, 'load', lambda real=settings.load: real(path)), patch.object(prod, 'FIRST_RELEASE', LIVE), \
                    patch.object(prod.check_settings, '__defaults__', (base.git, None)):
                azure = FakeAzure()
                with patch.object(qa, 'Arm', lambda foundation: azure):
                    try:
                        prod.main(['settings'], self.env)
                    except SafeFailure as error:
                        self.fail('refused: ' + str(error))
                    self.assertIn('PASS', said.call_args.args[0])
                    azure.apps['web']['properties']['template']['scale']['minReplicas'] = 1
                    with self.assertRaisesRegex(SafeFailure, 'web minimum replicas'):
                        prod.main(['settings'], self.env)
        self.assertEqual(azure.bodies, [])


if __name__ == '__main__':
    unittest.main()
