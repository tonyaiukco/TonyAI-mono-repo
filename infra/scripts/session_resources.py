"""Restore nonsecret settings from Azure resources, never writable deployment outputs."""
import json
from pathlib import Path
import re
import shlex
import sys
from configure_oidc import az
from pooler import SafeFailure
from deployment_policy import require_hosted_target, production_scope
from hosted_target import production_target
from public_hosts import generated_origins
from supabase_project import PRODUCTION_JOURNAL, validate_production_journal


def restore(subscription, group, journal_path=None):
    policy = production_target() if production_scope({'resource_group': group}) else None
    stage = 'production' if policy else 'staging'
    if policy and (group != policy['resource_group'] or subscription != policy['subscription_id']):
        raise SafeFailure('Production group or subscription mismatch.')
    data = az('group', 'show', '--subscription', subscription, '-n', group)
    tags = data.get('tags') or {}
    if tags.get('environment') != stage:
        raise SafeFailure('Resource group is not tagged ' + stage + '.')
    prefix = tags.get('tonyaiPrefix', '')
    if policy:
        if (prefix != policy['prefix'] or data.get('location') != policy['location']
                or tags.get('application') != 'TonyAI' or tags.get('task') != 'LP2-01'
                or tags.get('githubPrincipalId') or tags.get('githubClientId')):
            raise SafeFailure('Production group metadata mismatch.')
    else:
        require_hosted_target(subscription, group, prefix, stage)
    stem = prefix + '-' + stage
    if (not re.fullmatch(r'[a-z0-9]{3,12}', prefix)
            or not re.fullmatch(r'[a-f0-9]{40}', tags.get('releaseSha', ''))
            or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', tags.get('githubRepository', ''))):
        raise SafeFailure('Missing or invalid foundation metadata.')
    group_id = '/subscriptions/' + subscription + '/resourceGroups/' + group
    if data['id'].lower() != group_id.lower():
        raise SafeFailure('Resource group identity mismatch.')
    resources = az('resource', 'list', '--subscription', subscription, '-g', group)
    def resource(kind, name=None):
        matches = [r for r in resources if r['type'].lower() == kind.lower()
                   and (name is None or r['name'] == name)]
        if len(matches) != 1:
            raise SafeFailure('Foundation resource missing or ambiguous.')
        r = matches[0]
        expected = group_id + '/providers/' + kind + '/' + r['name']
        if (r['id'].lower() != expected.lower() or r.get('location') != 'swedencentral'
                or any(r.get('tags', {}).get(k) != v for k, v in
                       {'application':'TonyAI', 'environment':stage, 'task':'LP2-01'}.items())):
            raise SafeFailure('Foundation resource identity, region or tags mismatch.')
        return r
    registry = resource('Microsoft.ContainerRegistry/registries')
    vault = resource('Microsoft.KeyVault/vaults')
    environment = resource('Microsoft.App/managedEnvironments', stem + '-env')
    api_identity = resource('Microsoft.ManagedIdentity/userAssignedIdentities', stem + '-api')
    logs = resource('Microsoft.OperationalInsights/workspaces', stem + '-logs')
    if policy:
        resource('Microsoft.ManagedIdentity/userAssignedIdentities', stem + '-web')
        if (registry['name'] != policy['registry_name'] or vault['name'] != policy['vault_name']
                or az('ad', 'signed-in-user', 'show').get('id') != policy['owner_object_id']):
            raise SafeFailure('Production owner, registry or vault mismatch.')
    elif production_scope({'registry_name': registry['name'], 'vault_name': vault['name']}):
        raise SafeFailure('Reserved production resources in staging.')
    registry_data = az('acr', 'show', '--subscription', subscription,
                       '--resource-group', group, '--name', registry['name'])
    live = az('containerapp', 'env', 'show', '--ids', environment['id'])
    account = az('account', 'show', '--subscription', subscription)
    if policy and (account.get('tenantId') != policy['tenant_id'] or account.get('id') != subscription
                   or registry_data.get('id', '').lower() != registry['id'].lower()
                   or live.get('id', '').lower() != environment['id'].lower()):
        raise SafeFailure('Production account or resource readback mismatch.')
    domain = live['properties']['defaultDomain']
    origins = generated_origins(dict(prefix=prefix, environment=stage, default_domain=domain))
    if (registry_data['loginServer'] != registry['name'] + '.azurecr.io'
            or not re.fullmatch(r'[a-z0-9-]+\.swedencentral\.azurecontainerapps\.io', domain)):
        raise SafeFailure('Unexpected registry host or environment domain.')
    env = {'AZURE_SUBSCRIPTION_ID':subscription, 'RESOURCE_GROUP':group, 'GROUP_ID':data['id'],
           'PREFIX':prefix, 'RELEASE_SHA':tags['releaseSha'], 'GITHUB_REPOSITORY':tags['githubRepository'],
           'ACR_NAME':registry['name'], 'ACR_HOST':registry_data['loginServer'],
           'VAULT_NAME':vault['name'], 'VAULT_ID':vault['id'], 'API_IDENTITY_ID':api_identity['id'],
           'LOGS_NAME':logs['name'], 'ACA_DEFAULT_DOMAIN':domain,
           'WEB_ORIGIN':origins['web'],
           'API_ORIGIN':origins['api'],
           'AZURE_TENANT_ID':account['tenantId']}
    project = ''
    if journal_path:
        if (Path(journal_path).resolve() == PRODUCTION_JOURNAL) != bool(policy):
            raise SafeFailure('Wrong environment journal path.')
        journal = json.loads(Path(journal_path).read_text())
        if policy:
            validate_production_journal(journal, policy, env['WEB_ORIGIN'])
        elif 'qa_project_ref' in journal.get('target', {}):
            raise SafeFailure('Production journal cannot restore QA.')
        target = journal.get('target', {})
        project = journal.get('project_ref', '')
        if (target.get('vault') != env['VAULT_NAME'] or target.get('web_origin') != env['WEB_ORIGIN']
                or journal.get('configured') is not True or not re.fullmatch(r'[a-z]{20}', project)):
            raise SafeFailure('Supabase journal is incomplete or belongs to another foundation.')
    env.update(SUPABASE_PROJECT_REF=project, SUPABASE_URL='https://' + project + '.supabase.co' if project else '')
    for var, tag in {'AZURE_CLIENT_ID':'githubClientId', 'DEPLOYER_OBJECT_ID':'githubPrincipalId'}.items():
        env[var] = tags.get(tag, '')
    return env


if __name__ == '__main__':
    try:
        for name, value in restore(*sys.argv[1:]).items():
            print('export ' + name + '=' + shlex.quote(value))
    except SafeFailure as error:
        sys.exit('FAIL: ' + str(error))
    except Exception:
        sys.exit('FAIL: could not restore foundation resources; details withheld.')
