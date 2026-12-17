"""Release one transferred customer's temporary Auth hold. No password, invitation or email."""

from datetime import datetime, timezone
from hashlib import sha256
from uuid import UUID

from pooler import SafeFailure
from production_authority import digest, timestamp
from production_qualification import check, require_checks, require_qualification
from production_relational import HOLD, SETTINGS, validate_source

AUTH_SYNC_LOCK_NAMESPACE = 0x54415553


def auth_sync_lock_key(uid):
    """The signed PostgreSQL int4 used by the API's authSyncLockKey."""
    return int.from_bytes(sha256(uid.lower().encode()).digest()[:4], 'big', signed=True)


def _one(rows, uid, column='id'):
    (row,) = [item for item in rows if item[column] == uid]
    return row


def _eligible(source, uid):
    validate_source(source)
    tables = source['tables']
    check(str(UUID(uid)) == uid, 'canonical user ID')
    user = _one(tables['auth.users'], uid)
    profile = _one(tables['public.profiles'], uid)
    check(
        user['email_confirmed_at']
        and user['deleted_at'] is None
        and profile['disabled_at'] is None
        and profile['auth_sync_pending_since'] is None
        and not any(item['user_id'] == uid for item in tables['public.platform_staff']),
        'eligible confirmed customer profile',
    )
    previous_ban = user['banned_until']
    if previous_ban is not None:
        previous_ban = timestamp(previous_ban)
        check(previous_ban < datetime.now(timezone.utc), 'existing Auth restriction')
    memberships = [m for m in tables['public.organisation_memberships'] if m['profile_id'] == uid]
    check(memberships, 'missing membership')
    for membership in memberships:
        org = _one(tables['public.organisations'], membership['organisation_id'])
        check(
            membership['removed_at'] is None
            and membership['accepted_at']
            and org['archived_at'] is None
            and org['offboarded_at'] is None,
            'removed, pending or inactive membership',
        )
    return user, previous_ban, memberships


def _same_rows(table, condition, expected):
    """Compare the exact reviewed projection, including SQL NULLs. Never interpolate PII."""
    fields = sorted(expected[0])
    values = []
    for row in expected:
        values.append(
            '('
            + ','.join(
                'NULL::text' if row[field] is None else "'" + sha256(row[field].encode()).hexdigest() + "'"
                for field in fields
            )
            + ')'
        )
    projection = ','.join(f"""encode(sha256(convert_to("{field}"::text,'UTF8')),'hex')""" for field in fields)
    actual = f'SELECT {projection} FROM {table} WHERE {condition}'
    wanted = 'VALUES ' + ','.join(values)
    return f"""NOT EXISTS ((({actual}) EXCEPT ALL ({wanted})) UNION ALL (({wanted}) EXCEPT ALL ({actual})))"""


def _statements(source, uid, decision):
    user, previous_ban, memberships = _eligible(source, uid)
    restored = (
        'NULL::timestamptz' if previous_ban is None else "'" + previous_ban.isoformat() + "'::timestamptz"
    )
    tables = source['tables']
    checks = [
        _same_rows('auth.users', f"id='{uid}'", [dict(user, banned_until=HOLD)]),
        _same_rows('auth.identities', f"user_id='{uid}'", [_one(tables['auth.identities'], uid, 'user_id')]),
        _same_rows('public.profiles', f"id='{uid}'", [_one(tables['public.profiles'], uid)]),
        _same_rows('public.organisation_memberships', f"profile_id='{uid}'", memberships),
    ]
    grants = [g for g in tables['public.user_subsidiary_access'] if g['user_id'] == uid]
    checks.append(
        _same_rows('public.user_subsidiary_access', f"user_id='{uid}'", grants)
        if grants
        else f"NOT EXISTS (SELECT FROM public.user_subsidiary_access WHERE user_id='{uid}')"
    )
    guard = ' AND '.join(checks)
    clean = """u.deleted_at IS NULL AND u.is_super_admin IS NOT TRUE AND u.phone IS NULL
      AND coalesce(u.email_change,'')='' AND coalesce(u.phone_change,'')=''
      AND coalesce(u.encrypted_password,'')='' AND coalesce(u.confirmation_token,'')=''
      AND coalesce(u.recovery_token,'')='' AND coalesce(u.email_change_token_current,'')=''
      AND coalesce(u.email_change_token_new,'')='' AND coalesce(u.reauthentication_token,'')=''
      AND coalesce(u.phone_change_token,'')=''
      AND NOT EXISTS (SELECT FROM public.platform_staff WHERE user_id=u.id)
      AND NOT EXISTS (SELECT FROM public.invitation_issuances WHERE profile_id=u.id AND open_key IS NOT NULL)
      AND NOT EXISTS (SELECT FROM public.organisation_memberships m JOIN public.organisations o
        ON m.organisation_id=o.id WHERE m.profile_id=u.id AND (m.removed_at IS NOT NULL
        OR m.accepted_at IS NULL OR o.archived_at IS NOT NULL OR o.offboarded_at IS NOT NULL))
      AND NOT EXISTS (SELECT FROM auth.mfa_factors WHERE user_id=u.id)
      AND NOT EXISTS (SELECT FROM auth.sessions WHERE user_id=u.id)
      AND NOT EXISTS (SELECT FROM auth.refresh_tokens WHERE user_id::text=u.id::text)
      AND NOT EXISTS (SELECT FROM auth.one_time_tokens WHERE user_id=u.id)
      AND NOT EXISTS (SELECT FROM auth.flow_state WHERE user_id=u.id)"""
    # The update and its audit append are one transaction. Losing its reply never licenses a retry.
    audit = f"""entity='profile' AND action='enable' AND entity_id='{uid}'
                 AND diff->>'production_activation'='{decision}'"""
    # Each statement gets a fresh snapshot. Acquire TAUS first, then lock
    # the rows under review, then compare and release in one guarded UPDATE.
    # Refuse contention at either step and roll back the entire transaction.
    lock_key = auth_sync_lock_key(uid)
    transaction = f"""BEGIN ISOLATION LEVEL READ COMMITTED;
{SETTINGS}
DO $activation$
BEGIN
  IF NOT pg_try_advisory_xact_lock({AUTH_SYNC_LOCK_NAMESPACE}::int4,{lock_key}::int4) THEN
    RAISE EXCEPTION 'Auth sync in progress';
  END IF;
END $activation$;
DO $rows$
BEGIN
  PERFORM 1 FROM auth.users WHERE id='{uid}' FOR UPDATE NOWAIT;
  PERFORM 1 FROM auth.identities WHERE user_id='{uid}' FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.profiles WHERE id='{uid}' FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.organisation_memberships WHERE profile_id='{uid}' FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.user_subsidiary_access WHERE user_id='{uid}' FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.organisations o JOIN public.organisation_memberships m ON m.organisation_id=o.id
    WHERE m.profile_id='{uid}' FOR SHARE OF o NOWAIT;
END $rows$;
WITH released AS (
    UPDATE auth.users AS u SET banned_until={restored}
    WHERE u.id='{uid}' AND u.banned_until='{HOLD}'::timestamptz AND {clean}
      AND ({restored} IS NULL OR {restored} < now()) AND {guard}
      AND NOT EXISTS (SELECT FROM public.audit_log WHERE {audit})
    RETURNING u.id
), appended AS (
    INSERT INTO public.audit_log(id,action,entity,entity_id,diff)
    SELECT gen_random_uuid(),'enable','profile',id::text,
           jsonb_build_object('production_activation','{decision}'::text)
      FROM released RETURNING id
)
SELECT jsonb_build_object('activated',count(*)=1) FROM appended;
COMMIT;"""
    verify = f"""BEGIN READ ONLY;
{SETTINGS}
SELECT jsonb_build_object('verified', EXISTS (SELECT FROM auth.users AS u
  WHERE u.id='{uid}' AND u.banned_until IS NOT DISTINCT FROM {restored} AND {clean})
  AND (SELECT count(*) FROM public.audit_log WHERE {audit})=1);
COMMIT;"""
    return transaction, verify


def activate(owner, source, evidence, request, *, execute, readback):
    """The caller supplies production-only, journal-bound private SQL adapters. Never batch."""
    try:
        decision = digest(request)
        check(owner.review['activation_sha256'] == decision, 'activation decision digest')
        check(request['qualification_sha256'] == digest(evidence), 'activation qualification digest')
        check(
            owner.verified
            and owner.ref != owner.policy['qa_project_ref']
            and request['target']['project_ref'] == owner.ref
            and evidence['target']['qa_project'] == owner.policy['qa_project_ref']
            and evidence['target']['default_domain'] == owner.review['default_domain']
            and evidence['target']['signing_key_id'] == owner.journal['signing_key_id'],
            'reviewed customer activation',
        )
        require_checks(
            request,
            'opening_completed',
            'credentials_excluded',
            'qa_session_denied',
            'old_links_denied',
            'fresh_identity_confirmed',
            'sealed_source_verified',
        )
        require_qualification(
            evidence,
            **request['target'],
            vault_name=owner.policy['vault_name'],
            registry_name=owner.policy['registry_name'],
            opening_approved=True,
        )
        uid = request['user_id']
        transaction, verify = _statements(source, uid, decision)
        scope = [request['target'], uid, decision]
        owner.confirm('release one reviewed production Auth hold', scope)
        check(execute(transaction)['activated'] is True, 'activation blocked or previously completed')
        owner.confirm('verify individual activation and audit', scope)
        check(readback(verify)['verified'] is True, 'activation readback')
        return {'activation_sha256': decision, 'verified': True}
    except SafeFailure:
        raise
    except Exception:
        raise SafeFailure(
            'Activation unverified. Reconcile the production hold and audit before retry.'
        ) from None
