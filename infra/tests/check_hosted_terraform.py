#!/usr/bin/env python3
"""Credential-free Terraform target attacks and ACS/diagnostics mutations."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SUBSCRIPTION = 'cb7efc2f-37a7-4672-b62c-93c207bcd33d'


def run(folder, *args):
    result = subprocess.run(['terraform', '-chdir=' + str(folder), *args],
                            capture_output=True, text=True, env={
                                k: v for k, v in os.environ.items()
                                if not k.startswith(('TF_', 'ARM_', 'AZAPI_'))})
    return result


def check_mutations(folder, filename, mutations, expected='Error: Test assertion failed',
                    test_file='security.tftest.hcl'):
    path = folder / filename
    original = path.read_text()
    try:
        for label, before, after in mutations:
            pattern = re.escape(before).replace(r'\ ', r'\s+')
            mutated, count = re.subn(pattern, lambda _: after, original)
            if count == 0:
                raise RuntimeError('Missing mutation anchor: ' + label)
            path.write_text(mutated)
            result = run(folder, 'test', '-no-color', '-filter=' + test_file)
            errors = [line for line in (result.stderr + result.stdout).splitlines() if line.startswith('Error:')]
            if result.returncode != 1 or not errors or any(line != expected for line in errors):
                raise RuntimeError('Mutation did not fail by assertion: ' + label + '\n' + result.stdout + result.stderr)
            print('KILLED: ' + label)
    finally:
        path.write_text(original)


def production_checks(folder, variable, source):
    """Run both environments with a synthetic, independent policy in the disposable root."""
    policy = dict(subscription_id=SUBSCRIPTION, tenant_id='00000000-0000-0000-0000-000000000002',
                  owner_object_id='00000000-0000-0000-0000-000000000003', prefix='tonyaiprod',
                  environment='production', resource_group='tonyai-prod-apps', location='swedencentral',
                  backend_resource_group='tonyai-prod-tfstate', backend_storage_account='tonyaiprodstate',
                  vault_name='tonyaiprodvault', registry_name='tonyaiprodregistry',
                  supabase_org='ownerorg', supabase_slug='ownerslug',
                  supabase_name='tonyaiprod-production-first', qa_project_ref='abcdefghijklmnopqrst')
    policy_path = folder.parents[1] / 'config/hosted-production.local.json'
    foundation = variable == 'config'
    active = 'certificates' if foundation else 'bound'
    fields = {key: policy[key] for key in ('subscription_id', 'tenant_id', 'resource_group', 'prefix',
                                         'environment', 'registry_name', 'vault_name')}
    if foundation:
        fields.update(owner_object_id=policy['owner_object_id'], deployer_object_id='',
                      runtime_secrets_ready=False, apps_ready=False)

    def scenario(name, inputs, assertions=None):
        checks = assertions if assertions is not None else f'expect_failures = [var.{variable}]'
        return f'''
run "{name}" {{
  command = plan
  variables {{
    {variable} = merge(var.{variable}, {json.dumps(inputs)})
  }}
  {checks}
}}
'''

    hosts = {'web': 'app.tonyai.io', 'api': 'api.tonyai.io', active: False}
    group = f'/subscriptions/{SUBSCRIPTION}/resourceGroups/tonyai-prod-apps'
    checks = '''
  assert {
    condition = (
      local.group_id == "GROUP" &&
      azapi_resource.group.name == "tonyai-prod-apps" &&
      azapi_resource.group.location == "swedencentral" &&
      azapi_resource.logs.name == "tonyaiprod-production-logs" &&
      azapi_resource.environment.name == "tonyaiprod-production-env" &&
      azapi_resource.registry.name == "tonyaiprodregistry" &&
      azapi_resource.vault.name == "tonyaiprodvault" &&
      alltrue([for kind in ["api", "web"] : azapi_resource.identity[kind].name == "tonyaiprod-production-${kind}"]) &&
      length(azapi_resource.join_grant) == 0 &&
      toset(keys(azapi_resource.grant)) == toset(["owner_secrets", "pull-api", "pull-web"])
    )
    error_message = "Production must have separate resources and only initial owner and image pull grants."
  }'''
    # Use only the existing mock and input defaults. Staging overrides would pin foreign resource IDs.
    tests = source.split('run "', 1)[0]
    qa = dict(subscription_id=SUBSCRIPTION, resource_group='tonyai-qatmp-apps', prefix='tonyaiqt',
              environment='staging', public_hosts={'web': 'qa.tonyai.io', 'api': 'api.qa.tonyai.io', active: True})
    if foundation:
        qa['email'] = dict(client_id='00000000-0000-0000-0000-000000000010',
                           principal_id='00000000-0000-0000-0000-000000000011', tenant_id=policy['tenant_id'])
    tests += scenario('qa_hosts', qa, '')
    tests += scenario('qa_crossed', dict(qa, public_hosts=hosts))
    tests += scenario('qa_mixed_api', dict(qa, public_hosts=dict(qa['public_hosts'], api=hosts['api'])))
    tests += scenario('qa_registry_crossed', dict(qa, registry_name=policy['registry_name']))
    test_path = folder / 'production.tftest.hcl'
    test_path.write_text(tests + scenario('production_unavailable', fields))
    policy_path.unlink(missing_ok=True)  # The disposable roots share a config directory.
    for malformed in (None, '{', json.dumps(dict(policy, allow_all=True))):
        if malformed is not None:
            policy_path.write_text(malformed)
        result = run(folder, 'test', '-no-color', '-filter=production.tftest.hcl')
        if result.returncode:
            raise RuntimeError(result.stdout + result.stderr)
    policy_path.write_text(json.dumps(policy))
    from production_mock_plans import check_stages
    check_stages(folder, policy, source, run)
    if foundation:
        tests += scenario('empty_production', fields, checks.replace('GROUP', group))
        tests += scenario('production_hosts', dict(fields, public_hosts=hosts), '')
    else:
        # A valid policy must never open application plans, even before host binding.
        tests += scenario('production_application_closed', fields)
        tests += scenario('production_application_unbound_closed', dict(fields, public_hosts=hosts))
    attacks = [
        dict(subscription_id='00000000-0000-0000-0000-000000000099'),
        dict(tenant_id='00000000-0000-0000-0000-000000000099'),
        dict(resource_group='tonyai-qatmp-apps'), dict(prefix='tonyaiqt'), dict(environment='staging'),
        dict(vault_name='tonyaiqtvault'), dict(registry_name='tonyaiqtregistry'),
        dict(public_hosts=dict(hosts, web='qa.tonyai.io')),
        dict(public_hosts=dict(hosts, api='api.qa.tonyai.io')),
        dict(public_hosts=dict(hosts, web=hosts['api'], api=hosts['web'])),
        dict(public_hosts={**hosts, active: True}),
    ]
    if foundation:
        attacks.extend([dict(owner_object_id='00000000-0000-0000-0000-000000000005'),
                        dict(deployer_object_id='00000000-0000-0000-0000-000000000005'),
                        dict(runtime_secrets_ready=True), dict(smtp_secret_ready=True),
                        dict(registration_secret_ready=True), dict(availability_tests=True)])
    for i, attack in enumerate(attacks):
        tests += scenario(f'production_attack_{i}', {**fields, **attack})
    for key in ('prefix', 'registry_name', 'vault_name', 'resource_group'):
        tests += scenario(f'reserved_{key}', {key: fields[key]})
    test_path.write_text(tests)
    result = run(folder, 'test', '-no-color')
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)
    outcome = 'empty production plan accepted' if foundation else 'production application plans refused'
    print(folder.name + ': ' + outcome + ', crossed resources and hosts refused.')
    mutations = [
        ('allow mixed API', f'var.{variable}.public_hosts.api ==', 'true || "ignored" =='),
    ]
    tenant_mutation = ('ignore tenant', '"subscription_id", "tenant_id", "environment"', '"subscription_id", "environment"')
    if foundation:
        mutations.append(tenant_mutation)
        mutations.append(('allow deployer', 'var.config.deployer_object_id == "" &&', 'true &&'))
    else:
        gate = 'var.foundation.environment != "production"'
        bypass = 'var.foundation.environment != "disabled"'
        mutations.append(('open production application', gate, bypass))
    check_mutations(folder, 'variables.tf', mutations, expected='Error: Missing expected failure',
                    test_file='production.tftest.hcl')
    if not foundation:
        # In the disposable mock root only, check the underlying tenant and consent
        # rules independently. The production gate would otherwise mask regressions.
        path = folder / 'variables.tf'
        original = path.read_text()
        try:
            path.write_text(original.replace(gate, bypass))
            contract = source.split('run "', 1)[0]
            contract += scenario('reviewed_target', fields, '')
            contract += scenario('foreign_tenant', dict(fields, tenant_id='00000000-0000-0000-0000-000000000099'))
            test_path.write_text(contract + '''
run "registration_placeholder_refused_outside_staging" {
  command = plan
  variables {
    foundation = merge(var.foundation, { environment = "production" })
    release = merge(var.release, {
      registration = { code_secret_version = "dddddddddddddddddddddddddddddddd", allow_placeholder_consent = true }
    })
  }
  expect_failures = [var.release]
}
''')
            result = run(folder, 'test', '-no-color', '-filter=production.tftest.hcl')
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
            check_mutations(folder, 'variables.tf', [tenant_mutation], expected='Error: Missing expected failure',
                            test_file='production.tftest.hcl')
        finally:
            path.write_text(original)


def check():
    with tempfile.TemporaryDirectory(prefix='tonyai-hosted-contract-') as directory:
        root = Path(directory)
        shutil.copytree(ROOT / 'config', root / 'config', ignore=shutil.ignore_patterns('*.local.json'))
        exception = dict(subscription=SUBSCRIPTION, resource_group='tonyai-qatmp-apps',
                         prefix='tonyaiqt', backend_resource_group='tonyai-qatmp-tfstate',
                         backend_storage_account='tonyaiqtteststate')
        (root / 'config/hosted-qa-exception.json').write_text(json.dumps(exception))
        for lane, variable in [('foundation', 'config'), ('application', 'foundation')]:
            folder = root / 'terraform' / lane
            shutil.copytree(ROOT / 'terraform' / lane, folder,
                            ignore=shutil.ignore_patterns('.terraform', 'qa'))
            # Reuse installed provider binaries, never backend metadata or credentials.
            shutil.copytree(ROOT / 'terraform' / lane / '.terraform/providers',
                            folder / '.terraform/providers', symlinks=True)
            result = run(folder, 'init', '-backend=false', '-input=false', '-lockfile=readonly',
                         '-plugin-dir=' + str(folder / '.terraform/providers'))
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
            source = (folder / 'security.tftest.hcl').read_text()
            # Existing fixtures provide provider mocks and all unrelated required fields.
            source += '\nrun "hosted_exact_target" {\n command = plan\n variables {\n'
            email = ', email = { client_id = "00000000-0000-0000-0000-000000000010", principal_id = "00000000-0000-0000-0000-000000000011", tenant_id = "00000000-0000-0000-0000-000000000002" }' if lane == 'foundation' else ''
            fields = f'subscription_id = "{SUBSCRIPTION}", resource_group = "tonyai-qatmp-apps", prefix = "tonyaiqt", environment = "staging"{email}'
            source += f' {variable} = merge(var.{variable}, {{ {fields} }})\n }}\n}}\n'
            for index, (field, value) in enumerate([
                    ('subscription_id', '00000000-0000-0000-0000-000000000099'),
                    ('resource_group', 'tonyai-staging-apps'), ('resource_group', 'tonyai-staging-data-r02'),
                    ('resource_group', 'tonyai-qatmp-apps-extra'), ('prefix', 'tonyai'),
                    ('environment', 'production')]):
                changed = fields.replace(f'{field} = "' + {
                    'subscription_id': SUBSCRIPTION, 'resource_group': 'tonyai-qatmp-apps',
                    'prefix': 'tonyaiqt', 'environment': 'staging'}[field] + '"', f'{field} = "{value}"')
                source += f'run "hosted_attack_{index}" {{\n command = plan\n variables {{\n {variable} = merge(var.{variable}, {{ {changed} }})\n }}\n expect_failures = [var.{variable}]\n}}\n'
            (folder / 'security.tftest.hcl').write_text(source)
            result = run(folder, 'test', '-no-color')
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
            print(lane + ': exact exception accepted; six wrong-target attacks refused.')
            production_checks(folder, variable, source)
            if lane == 'foundation':
                canonical_role = '"/subscriptions/${var.config.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/${azapi_resource.smtp_role[each.key].name}"'
                check_mutations(folder, 'email.tf', [
                    ('US residency', 'dataLocation = "Europe"', 'dataLocation = "United States"'),
                    ('group-scoped SMTP grant', 'parent_id = azapi_resource.communication[each.key].id', 'parent_id = azapi_resource.group.id'),
                    ('wildcard SMTP actions', '"Microsoft.Communication/CommunicationServices/Read"', '"Microsoft.Communication/*"'),
                    ('SMTP child name equals login', 'name = "${local.stem}-smtp-user"', 'name = "${local.stem}-smtp"'),
                    ('RG-qualified SMTP role reference', canonical_role, 'azapi_resource.smtp_role[each.key].id'),
                    ('wrong SMTP role UUID', canonical_role, canonical_role.replace('${azapi_resource.smtp_role[each.key].name}', '00000000-0000-0000-0000-000000000099')),
                    ('foreign SMTP subscription', canonical_role, canonical_role.replace('${var.config.subscription_id}', '00000000-0000-0000-0000-000000000099')),
                ])
                enabled = 'enabled = contains(["ContainerAppConsoleLogs", "ContainerAppSystemLogs"], category)'
                check_mutations(folder, 'main.tf', [
                    ('unrequested log collection', enabled, 'enabled = true'),
                    ('lost System logs', enabled, 'enabled = category == "ContainerAppConsoleLogs"'),
                    ('missing disabled ARM category', '"ContainerAppSystemLogs", "ContainerAppHTTPLogs",', '"ContainerAppSystemLogs",'),
                    ('missing ARM categoryGroup default', 'categoryGroup = null', ''),
                    ('missing ARM retention default', 'retentionPolicy = { days = 0, enabled = false }', ''),
                    ('changed retention policy', 'retentionPolicy = { days = 0, enabled = false }', 'retentionPolicy = { days = 30, enabled = true }'),
                    ('wrong diagnostics workspace', 'workspaceId = azapi_resource.logs.id', 'workspaceId = "/subscriptions/foreign/workspaces/other"'),
                    ('lost dedicated log destination', 'logAnalyticsDestinationType = "Dedicated"', 'logAnalyticsDestinationType = null'),
                ])


if __name__ == '__main__':
    check()
