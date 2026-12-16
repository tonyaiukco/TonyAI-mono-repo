"""Project creation with a durable intent and no automatic retry of ambiguous POSTs."""
from pathlib import Path
import re
import secrets
from pooler import SafeFailure


PRODUCTION_JOURNAL = Path(__file__).resolve().parents[2] / '.infra-local/production/supabase-journal.json'


def production_binding(policy, origin):
    return {'name': policy['supabase_name'], 'organization_id': policy['supabase_org'],
            'organization_slug': policy['supabase_slug'], 'vault': policy['vault_name'],
            'web_origin': origin, 'qa_project_ref': policy['qa_project_ref']}


def validate_production_journal(data, policy, origin):
    if data.get('target') != production_binding(policy, origin):
        raise SafeFailure('Production journal does not match the reviewed target.')
    if any(key in data and data[key] is not True for key in ('configured', 'project_pending')):
        raise SafeFailure('Invalid production journal state.')
    if 'project_ref' in data or data.get('configured'):
        ref = data.get('project_ref')
        if (not isinstance(ref, str) or not re.fullmatch(r'[a-z]{20}', ref)
                or ref == policy['qa_project_ref'] or data.get('project_pending') is not True):
            raise SafeFailure('Missing production creation intent or conflicting project reference.')


def validate_project(project, target):
    ref = project.get('ref') or project.get('id', '')
    if (not re.fullmatch(r'[a-z]{20}', ref) or project.get('name') != target['name']
            or project.get('organization_id') != target['organization_id']
            or ('qa_project_ref' in target and (
                target['qa_project_ref'] in (ref, project.get('id'))
                or project.get('organization_slug', target['organization_slug']) != target['organization_slug']))
            or project.get('region') != 'eu-north-1'):
        raise SafeFailure('Project identity, organization or Stockholm region does not match.')
    return ref


def ensure_project(api, vault, journal):
    target = journal.data['target']
    matches = [p for p in api('/v1/projects') if p.get('name') == target['name']
               and p.get('organization_id') == target['organization_id']]
    saved = journal.data.get('project_ref')
    if 'qa_project_ref' in target and saved:
        if len(matches) != 1 or validate_project(matches[0], target) != saved:
            raise SafeFailure('Production project list does not confirm the saved reference.')
    if saved:
        if not re.fullmatch(r'[a-z]{20}', saved):
            raise SafeFailure('Invalid saved project reference.')
        project = api('/v1/projects/' + saved)
        if validate_project(project, target) != saved:
            raise SafeFailure('Saved project identity changed.')
        return saved
    if len(matches) > 1:
        raise SafeFailure('Ambiguous projects; owner must reconcile before resuming.')
    if matches:
        if not journal.data.get('project_pending'):
            raise SafeFailure('Unrecorded project already exists; refusing adoption.')
        ref = validate_project(matches[0], target)
        journal.set(project_ref=ref)
        return ref
    if journal.data.get('project_pending'):
        raise SafeFailure('Creation outcome unknown. Do not retry POST; reconcile the existing request with Supabase.')
    password = vault.get('bootstrap-db-password')
    if password is None:
        vault.put('bootstrap-db-password', secrets.token_urlsafe(36), {'purpose': 'project-bootstrap'})
        password = vault.get('bootstrap-db-password')
    if not password or not password.get('value'):
        raise SafeFailure('Bootstrap password could not be recovered from Key Vault.')
    journal.set(project_pending=True)  # Persist BEFORE the non-idempotent request.
    project = api('/v1/projects', 'POST', {
        'name': target['name'], 'organization_slug': target['organization_slug'],
        'region_selection': {'type': 'specific', 'code': 'eu-north-1'},
        'db_pass': password['value'],
    })
    ref = validate_project(project, target)
    journal.set(project_ref=ref)
    return ref
