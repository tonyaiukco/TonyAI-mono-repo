"""Positive production plans and crossed inputs in the existing disposable AzAPI mock roots."""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from production_authority import canonical
from production_terraform import STAGES
from test_production_terraform import fixture


def checks(stage):
    if stage in STAGES['foundation']:
        grants = [
            'owner_secrets',
            'pull-api',
            'pull-web',
            'secret-database-url',
            'secret-supabase-service-role-key',
        ]
        if stage in ('certificates', 'monitored', 'availability'):
            grants.append('secret-smtp-password')
        assertions = [
            'toset(keys(local.grants)) == toset(' + json.dumps(grants) + ')',
            'length(azapi_resource.join_grant) == 0',
            'length(azapi_resource.certificate) == '
            + ('2' if stage in ('certificates', 'monitored', 'availability') else '0'),
            'length(azapi_resource.availability_test) == ' + ('2' if stage == 'availability' else '0'),
        ]
        if stage in ('certificates', 'monitored', 'availability'):
            assertions += [
                'alltrue([for cert in azapi_resource.certificate : cert.body.properties.domainControlValidation == "TXT"])',
                'alltrue([for host in output.dns_contract.hosts : startswith(host.dnsauth.host, "_dnsauth.")])',
            ]
        if stage != 'runtime':
            assertions.append(
                'azapi_resource.communication["enabled"].body.properties.dataLocation == "Europe"'
            )
        if stage in ('monitored', 'availability'):
            assertions += [
                'azapi_resource.storage_verify["enabled"].name == "tonyaiprod-production-verify"',
                'azapi_resource.storage_verify_alert["enabled"].name == "tonyaiprod-production-storage-verify"',
                'strcontains(azapi_resource.storage_verify_alert["enabled"].body.properties.criteria.allOf[0].query, '
                'format("JobName startswith %s", jsonencode(azapi_resource.storage_verify["enabled"].name)))',
            ]
        if stage == 'availability':
            assertions.extend(
                [
                    'local.availability.web == "https://app.tonyai.io/login"',
                    'local.availability.api == "https://api.tonyai.io/api/v1/health"',
                    'length(azapi_resource.availability_alert) == 2',
                    'alltrue([for test in azapi_resource.availability_test : test.body.properties.ValidationRules.SSLCertRemainingLifetimeCheck == 14])',
                    'alltrue([for test in azapi_resource.availability_test : test.body.properties.Frequency == 900])',
                ]
            )
        return assertions
    ingress = 'app.body.properties.configuration.ingress'
    rules = ingress + '.ipSecurityRestrictions'
    access = (
        'length(' + rules + ') == 0'
        if stage == 'open'
        else f'length({rules}) == 1 && {rules}[0].action == "Allow" && {rules}[0].ipAddressRange == "8.8.8.8/32"'
    )
    host = (
        '!can(' + ingress + '.customDomains)'
        if stage == 'restricted'
        else (
            ingress
            + '.customDomains[0].bindingType == "'
            + ('Disabled' if stage == 'bind' else 'SniEnabled')
            + '"'
        )
    )
    return [
        'azapi_resource.app["api"].body.properties.template.scale.minReplicas == '
        + ('1' if stage == 'open' else '0'),
        'azapi_resource.app["web"].body.properties.template.scale.minReplicas == 0',
        f'alltrue([for app in azapi_resource.app : {access}])',
        f'alltrue([for app in azapi_resource.app : {host}])',
        'length(azapi_resource.app["web"].body.properties.configuration.secrets) == 0',
        'length(local.mail_env) == ' + ('7' if stage in ('tls', 'open') else '0'),
        'length(local.registration_env) == 0',
    ]


def check_stages(folder, policy, source, run):
    test = folder / 'manual-release.tftest.hcl'
    permit_file = folder.parents[1] / 'production-permit.json'
    inputs_file = folder / 'release-inputs.json'
    template = folder / 'monitoring.tf'
    original = template.read_bytes() if folder.name == 'foundation' else None
    try:
        for stage in STAGES[folder.name]:
            lane, _, inputs, permit, _, _ = fixture(stage, policy)
            permit.update(lane=lane, allowed_ips=[permit.pop('operator_cidr')])
            inputs_file.write_bytes(canonical(inputs))
            permit_file.write_bytes(canonical(permit))
            lines = [source.split('variables {', 1)[0], 'variables {']
            lines.extend('  ' + key + ' = ' + json.dumps(value) for key, value in inputs.items())
            lines += ['}', 'run "' + stage + '" {', '  command = plan']
            for condition in checks(stage):
                lines.extend(
                    [
                        '  assert {',
                        '    condition = ' + condition,
                        '    error_message = "Unapproved stage behavior."',
                        '  }',
                    ]
                )
            lines.append('}')
            variable = 'config' if lane == 'foundation' else 'release'
            attack = (
                'registration_secret_ready = true'
                if lane == 'foundation'
                else 'supabase_project_ref = "' + policy['qa_project_ref'] + '"'
            )
            lines += [
                'run "crossed" {',
                '  command = plan',
                '  variables {',
                f'    {variable} = merge(var.{variable}, {{ {attack} }})',
                '  }',
                f'  expect_failures = [var.{variable}]',
                '}',
            ]
            test.write_text('\n'.join(lines))
            if stage in ('monitored', 'availability'):
                from production_monitoring import render

                template.write_bytes(original)
                render(template)
            result = run(folder, 'test', '-no-color', '-filter=' + test.name)
            if result.returncode:
                raise RuntimeError(result.stdout + result.stderr)
            print('PASS: synthetic production stage ' + stage)
    finally:
        if original is not None:
            template.write_bytes(original)
        for path in (test, permit_file, inputs_file):
            path.unlink(missing_ok=True)
