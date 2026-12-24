"""Private relational snapshot, admission checks and one-transaction owner restore.

No network or file transport. Both adapters own their credentials and swallow
all subprocess output on failure. Treat even a partial snapshot as sensitive.
"""

import hashlib
import json
import re
from collections import Counter
from datetime import datetime, timedelta
from functools import wraps
from pathlib import Path
from uuid import UUID

from pooler import SafeFailure
from production_authority import FIRST_LEDGER, digest

HERE = Path(__file__).resolve().parent
APP = json.loads((HERE / 'production_relational_fields.json').read_text())
AUTH = {
    'users': (
        'instance_id id aud role email encrypted_password email_confirmed_at invited_at last_sign_in_at '
        'raw_app_meta_data raw_user_meta_data created_at updated_at banned_until '
        'is_sso_user deleted_at is_anonymous'
    ),
    'identities': ('provider_id user_id identity_data provider last_sign_in_at created_at updated_at id'),
}
# Never select these fields. The SQL readback counts any remaining credentials.
OMIT = {
    'users': (
        'confirmation_token confirmation_sent_at recovery_token '
        'recovery_sent_at email_change_token_new email_change email_change_sent_at '
        'is_super_admin phone phone_confirmed_at phone_change phone_change_token '
        'phone_change_sent_at confirmed_at email_change_token_current '
        'email_change_confirm_status reauthentication_token reauthentication_sent_at'
    ),
    'identities': 'email',
}
COLUMNS = {
    **{'public.' + t: v.split() for t, v in APP.items()},
    **{'auth.' + t: v.split() for t, v in AUTH.items()},
}
# Provider relations are inventoried but their rows never cross environments.
PROVIDER = {
    'auth': set(
        (
            'audit_log_entries flow_state identities instances mfa_amr_claims mfa_challenges '
            'mfa_factors oauth_authorizations oauth_clients oauth_client_states oauth_consents '
            'one_time_tokens refresh_tokens saml_providers saml_relay_states schema_migrations '
            'sessions sso_domains sso_providers users custom_oauth_providers '
            'webauthn_credentials webauthn_challenges mfa_recovery_code_sets mfa_recovery_codes '
            'scim_tokens scim_users'
        ).split()
    ),
    'storage': set(
        (
            'buckets buckets_analytics buckets_vectors iceberg_tables iceberg_namespaces migrations objects prefixes '
            's3_multipart_uploads s3_multipart_uploads_parts vector_indexes '
            'bucket_lifecycle_states lifecycle_abandoned_artifacts'
        ).split()
    ),
}
REVIEW_ONLY = {
    'public.reviewed_notices',
    'public.invitations',
    'public.factor_releases',
    'public.factor_release_events',
    'public.emission_factors',
    'public.unit_conversions',
    'public.factor_parameters',
}
LIBRARY = REVIEW_ONLY - {'public.invitations', 'public.reviewed_notices'}
HISTORY = REVIEW_ONLY | {
    'public.inventory_boundaries', 'public.inventory_boundary_subsidiaries',
    'public.inventory_boundary_sites', 'public.inventory_attribution_policies',
    'public.inventory_applicability_cells', 'public.inventory_sources',
    'public.report_datasets', 'public.report_issuances', 'public.activity_records',
}
MANIFEST = """CREATE TEMP TABLE x_history_manifest(relation text PRIMARY KEY, value text NOT NULL) ON COMMIT DROP;
COPY pg_temp.x_history_manifest FROM STDIN;"""
INSTALL = 'SELECT owner_transfer.install_history();'
# Exclusions require an open organisation closure created in this transaction.
CLOSURES = """DO $closures$
DECLARE s record;
BEGIN
  FOR s IN SELECT * FROM pg_temp.x_public_reporting_year_closures
           ORDER BY reopened_at IS NULL, closed_at, id LOOP
    INSERT INTO public.reporting_year_closures
      (id,organisation_id,reporting_year,scope,subsidiary_id,closed_by,closed_at,open_key)
    VALUES (s.id,s.organisation_id,s.reporting_year,s.scope,s.subsidiary_id,
            s.closed_by,s.closed_at,s.organisation_id::text||':'||s.reporting_year||':'||
            coalesce(s.subsidiary_id::text,'organisation'));
    INSERT INTO public.reporting_year_closure_exclusions
      (closure_id,organisation_id,subsidiary_id,category,reason)
    SELECT closure_id,organisation_id,subsidiary_id,category,reason
      FROM pg_temp.x_public_reporting_year_closure_exclusions WHERE closure_id=s.id;
    IF s.reopened_at IS NOT NULL THEN
      UPDATE public.reporting_year_closures SET reopened_at=s.reopened_at,
        reopened_by=s.reopened_by,reopen_reason=s.reopen_reason,open_key=NULL WHERE id=s.id;
    END IF;
  END LOOP;
END $closures$;"""
RETIRE = """UPDATE public.locations l SET retired_at=s.retired_at,retired_by=s.retired_by,
  last_operating_month=s.last_operating_month FROM pg_temp.x_public_locations s
  WHERE l.id=s.id AND s.retired_at IS NOT NULL;
UPDATE public.subsidiaries c SET retired_at=s.retired_at,retired_by=s.retired_by,
  reporting_status=s.reporting_status
  FROM pg_temp.x_public_subsidiaries s WHERE c.id=s.id AND s.retired_at IS NOT NULL;"""
FORMAT = 'tonyai-account-transfer-v2'
SETTINGS = """SET LOCAL search_path = pg_catalog, public;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL bytea_output = 'hex';
SET LOCAL extra_float_digits = 3;
SET LOCAL lock_timeout = '5s';"""
UNSUPPORTED = """EXISTS(SELECT FROM auth.users WHERE phone IS NOT NULL OR is_super_admin IS TRUE
                   OR nullif(email_change,'') IS NOT NULL OR nullif(phone_change,'') IS NOT NULL)
              OR EXISTS(SELECT FROM auth.mfa_factors)"""
CREDENTIALS = """EXISTS(SELECT FROM auth.users WHERE coalesce(confirmation_token,'') <> '' OR coalesce(recovery_token,'') <> ''
                   OR coalesce(email_change_token_current,'') <> '' OR coalesce(email_change_token_new,'') <> ''
                   OR coalesce(reauthentication_token,'') <> '' OR coalesce(phone_change_token,'') <> '')
              OR EXISTS(SELECT FROM auth.sessions) OR EXISTS(SELECT FROM auth.refresh_tokens)
              OR EXISTS(SELECT FROM auth.one_time_tokens) OR EXISTS(SELECT FROM auth.flow_state)"""


def _guard(function):
    @wraps(function)
    def checked(*args, **kwargs):
        try:
            return function(*args, **kwargs)
        except SafeFailure:
            raise
        except Exception:
            raise SafeFailure('Invalid private relational evidence. Details withheld.') from None

    return checked


def _require(ok, reason='Relational inventory, shape or value mismatch.'):
    if not ok:
        raise SafeFailure(reason)


def _invoke(adapter, sql):
    try:
        return adapter(sql)
    except Exception:
        raise SafeFailure('Private database operation failed. Reconcile before retry.') from None


def _catalog():
    # No credentials, session contents, provider logs or Storage object bytes.
    return """SELECT jsonb_build_object(
      'history', (SELECT count(*)=2 AND bool_and(
              n.nspowner=session_user::regrole AND p.proowner=n.nspowner AND NOT p.prosecdef
              AND l.lanname='plpgsql' AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
              AND NOT EXISTS (SELECT FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a
                              WHERE a.grantee<>n.nspowner)
              AND NOT EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                              WHERE a.grantee<>p.proowner)
              AND (p.oid::regprocedure::text,encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')) IN (
                ('owner_transfer.installing(oid)','a1a02aaf53ed4fb60fb6dd179759b7e437110b2b80c41b8c033dda0ed1e778f7'),
                ('owner_transfer.install_history()','2cd2b1efbf4a360dcea35eecb3023443853e73bde3cf151d9e7b6e8bcb73ea44')))
            FROM pg_namespace n JOIN pg_proc p ON p.pronamespace=n.oid JOIN pg_language l ON l.oid=p.prolang
            WHERE n.nspname='owner_transfer'),
      'version', current_setting('server_version_num'),
      'auth_version', (SELECT max(version) FROM auth.schema_migrations),
      'migrations', (SELECT jsonb_agg(jsonb_build_array(migration_name, checksum)
                     ORDER BY migration_name) FROM public._prisma_migrations
                     WHERE rolled_back_at IS NULL AND finished_at IS NOT NULL),
      'pending', EXISTS(SELECT FROM public._prisma_migrations
                        WHERE rolled_back_at IS NULL AND finished_at IS NULL),
      'columns', (SELECT jsonb_object_agg(relation, cols) FROM (
          SELECT n.nspname || '.' || c.relname relation,
                 jsonb_object_agg(a.attname, format_type(a.atttypid, a.atttypmod)) cols
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
           WHERE n.nspname IN ('public','auth','storage') AND c.relkind IN ('r','p','f','m')
           GROUP BY n.nspname,c.relname) inventory),
      'sequences', (SELECT count(*) FROM pg_sequences WHERE schemaname='public'),
      'foreign_keys', (SELECT jsonb_agg(jsonb_build_array(n.nspname||'.'||c.relname,
            p.nspname||'.'||d.relname, pg_get_constraintdef(k.oid), k.convalidated)
            ORDER BY n.nspname,c.relname,k.conname)
          FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
          JOIN pg_class d ON d.oid=k.confrelid JOIN pg_namespace n ON n.oid=c.relnamespace
          JOIN pg_namespace p ON p.oid=d.relnamespace
          WHERE k.contype='f' AND n.nspname IN ('public','auth')),
      'triggers', (SELECT jsonb_agg(jsonb_build_array(n.nspname||'.'||c.relname,
            t.tgname, t.tgenabled, pg_get_triggerdef(t.oid), md5(pg_get_functiondef(t.tgfoid)))
            ORDER BY n.nspname,c.relname,t.tgname)
          FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
          JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE NOT t.tgisinternal AND n.nspname IN ('public','auth')),
      'privileges', (SELECT jsonb_agg(jsonb_build_array(c.relname,c.relrowsecurity,c.relforcerowsecurity,
            c.relacl::text) ORDER BY c.relname) FROM pg_class c
            WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'),
      'origin', current_setting('session_replication_role')='origin'
    )"""


def _projection(table):
    # Text I/O under fixed GUCs avoids JSON numeric rounding, zone drift and
    # ambiguity between SQL NULL and the JSON literal null.
    pairs = ','.join(f"""'{col}', t."{col}"::text""" for col in COLUMNS[table])
    return f"""SELECT '{table}' AS name, coalesce(jsonb_agg(value ORDER BY value), '[]'::jsonb) AS rows
    FROM (SELECT jsonb_build_object({pairs}) AS value FROM {table} t) q"""


# Auxiliary provider stores are outside the four-bucket mapping. A provider
# upgrade may add empty relations even when the feature has never been used.
EMPTY_STORES = """
DO $stores$
DECLARE target text; populated boolean;
BEGIN
  FOREACH target IN ARRAY ARRAY['iceberg_tables','iceberg_namespaces','buckets_vectors',
      'buckets_analytics','vector_indexes','bucket_lifecycle_states','lifecycle_abandoned_artifacts',
      's3_multipart_uploads','s3_multipart_uploads_parts']
  LOOP
    IF to_regclass(format('storage.%I', target)) IS NOT NULL THEN
      EXECUTE format('SELECT EXISTS (SELECT FROM storage.%I)', target) INTO populated;
      IF populated THEN RAISE EXCEPTION 'Unmapped or unsettled storage'; END IF;
    END IF;
  END LOOP;
  FOREACH target IN ARRAY ARRAY['webauthn_credentials','webauthn_challenges','mfa_recovery_code_sets',
      'mfa_recovery_codes','scim_tokens','scim_users']
  LOOP
    IF to_regclass(format('auth.%I', target)) IS NOT NULL THEN
      EXECUTE format('SELECT EXISTS (SELECT FROM auth.%I)', target) INTO populated;
      IF populated THEN RAISE EXCEPTION 'Unsupported identity or credential data'; END IF;
    END IF;
  END LOOP;
END $stores$;"""


def capture(query, *, first_copy=False):
    projections = '\nUNION ALL\n'.join(map(_projection, COLUMNS))
    checks = (HERE / 'hosted_no_demo_check.sql').read_text().strip().rstrip(';')
    demo = 'NULL::boolean' if first_copy else f"(SELECT bool_and(found=0 AND verdict='PASS') FROM ({checks}) demo)"
    sql = f"""BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
{SETTINGS}
{EMPTY_STORES}
SELECT jsonb_build_object(
 'format', '{FORMAT}',
 'snapshot_at', now()::text,
 'catalog', ({_catalog()}),
 'demo_clear', {demo},
 'unsupported_auth', {UNSUPPORTED},
 'credentials', {CREDENTIALS},
 'tables', (SELECT jsonb_object_agg(name,rows) FROM ({projections}) data));
COMMIT;"""
    snapshot = _invoke(query, sql)
    _require((snapshot['demo_clear'] is None) == first_copy)
    validate_source(snapshot)
    return snapshot


def _inventory(catalog):
    _require(
        catalog['origin'] is True
        and catalog['history'] is True
        and catalog['pending'] is False
        and catalog['sequences'] == 0
        and catalog['auth_version']
        and catalog['migrations']
        and re.fullmatch(r'17\d{4}', catalog['version']),
        'Unsupported provider, sequence, session or migration state.',
    )
    cols = catalog['columns']
    expected = {t for t in COLUMNS if t.startswith('public.')} | {'public._prisma_migrations'}
    _require({t for t in cols if t.startswith('public.')} == expected)
    for table, fields in COLUMNS.items():
        allowed = set(fields)
        if table.startswith('auth.'):
            allowed.update(OMIT[table.split('.')[1]].split())
        _require(set(cols[table]) == allowed, 'Unclassified or missing durable column.')
    for schema, allowed in PROVIDER.items():
        _require(
            all(t.split('.')[1] in allowed for t in cols if t.startswith(schema + '.')),
            'Unclassified provider relation.',
        )
    triggers = {(t, name): state for t, name, state, *_ in catalog['triggers']}
    for table, name in [
        ('organisations', 'claim_organisation_identity'),
        ('factor_releases', 'factor_releases_before_insert'),
        ('activity_records', 'activity_records_snapshot_immutable'),
        ('invitations', 'invitations_retired'),
    ]:
        _require(triggers.get(('public.' + table, name)) == 'A', 'Required integrity trigger missing.')
    _require(all(state in ('A', 'O') for state in triggers.values()))
    _require(
        catalog['foreign_keys'] and all(valid is True for _, _, _, valid in catalog['foreign_keys']),
        'unvalidated_foreign_keys: public and auth require a complete, validated FK inventory.',
    )
    _require(catalog['privileges'])


def _metadata(data):
    _require(isinstance(data, dict) and all(isinstance(v, (str, bool)) for v in data.values()))
    _require(all(type(data[k]) is bool for k in ('email_verified', 'phone_verified') if k in data))
    _require(not data.get('phone_verified'))


def _auth(tables, *, first_copy=False):
    users = {u['id']: u for u in tables['auth.users']}
    _require(len(users) == len(tables['auth.users']))
    linked = set()
    for uid, user in users.items():
        verifier = user['encrypted_password']
        _require(
            verifier in (None, '') or re.fullmatch(r'\$2[aby]\$(?:0[4-9]|1[0-5])\$[./A-Za-z0-9]{53}', verifier),
            'Unsupported password verifier.',
        )
        if user['banned_until'] is not None:
            _require(_instant(user['banned_until']) != _instant('9999-12-31 00:00:00+00'),
                     'Legacy transfer hold is unsupported.')
        _require(
            str(UUID(uid)) == uid
            and user['role'] == user['aud'] == 'authenticated'
            and user['is_sso_user'] == user['is_anonymous'] == 'false'
            and user['deleted_at'] is None
            and user['email'],
            'Unsupported Auth identity.',
        )
        _require(json.loads(user['raw_app_meta_data']) == {'provider': 'email', 'providers': ['email']})
        metadata = json.loads(user['raw_user_meta_data'] or '{}')
        _metadata(metadata)
        _require(
            set(metadata)
            <= {'sub', 'email', 'email_verified', 'phone_verified', 'full_name', 'name', 'language'}
        )
        _require(metadata.get('sub', uid) == uid and metadata.get('email', user['email']) == user['email'])
    for row in tables['auth.identities']:
        uid = row['user_id']
        data = json.loads(row['identity_data'])
        _metadata(data)
        _require(
            uid in users
            and uid not in linked
            and row['provider'] == 'email'
            and row['provider_id'] == data['sub'] == uid
            and data['email'] == users[uid]['email']
            and set(data) <= {'email', 'sub', 'email_verified', 'phone_verified'},
            'Unsupported provider or broken identity link.',
        )
        linked.add(uid)
    _require(set(users) == linked, 'Auth identity coverage mismatch.')
    profiles = tables['public.profiles']
    if first_copy and (profiles or users):
        # A profile is an application record. Never synthesize login access for it.
        missing = {p['id'] for p in profiles if p['id'] not in users}
        memberships = [m for m in tables['public.organisation_memberships'] if m['profile_id'] in missing]
        _require(
            len(missing) == len(memberships) == 8
            and users.keys() <= {p['id'] for p in profiles}
            and {(m['profile_id'], m['organisation_id'], m['role']) for m in memberships}
            == {(p['id'], p['organisation_id'], 'masterkey') for p in profiles if p['id'] in missing},
            'Unexpected profile-only memberships.',
        )
    for profile in profiles:
        if first_copy and profile['id'] not in users:
            _require(
                profile['organisation_id'] and profile['auth_sync_pending_since'] is None
                and all(profile['email'].casefold() != user['email'].casefold() for user in users.values()),
                'Unsettled or conflicting profile-only identity.',
            )
            continue
        _require(
            profile['id'] in users
            and profile['auth_sync_pending_since'] is None
            and users[profile['id']]['email'].casefold() == profile['email'].casefold(),
            'Missing Auth user or unsettled profile.',
        )


def _instant(value):
    # Event details can retain their original offset even when the snapshot uses UTC.
    if not isinstance(value, str) or not re.fullmatch(
        r'\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)', value
    ):
        raise ValueError
    return datetime.fromisoformat(value)


def _invitation(row, now):
    issued = _instant(row['issued_at'])
    if issued > now:
        return 'unclassified'
    if row['expiry_basis'] == 'auth_link' and row['expires_at'] is None:
        state = 'legacy'
    elif row['expiry_basis'] == 'issuance':
        expiry = _instant(row['expires_at'])
        if expiry <= issued:
            return 'unclassified'
        state = 'unexpired' if expiry > now else 'expired_open'
    else:
        return 'unclassified'
    terminal = [row[k] for k in ('used_at', 'superseded_at', 'cancelled_at') if row[k] is not None]
    if row['open_key'] is None:
        if len(terminal) == 1 and issued <= _instant(terminal[0]) <= now:
            return None
        return 'unclassified'
    if terminal or not row['profile_id'] or not row['organisation_id']:
        return 'unclassified'
    if row['open_key'] != row['profile_id'] + ':' + row['organisation_id']:
        return 'unclassified'
    return state


def _storage(row, now):
    created = _instant(row['created_at'])
    due = _instant(row['next_attempt_at'])
    attempts = row['attempts']
    if created > now or due < created or not re.fullmatch(r'0|[1-9][0-9]*', attempts):
        return 'unclassified'
    if row['kind'] == 'upload':
        if attempts != '0' or row['claimed_until'] is not None:
            return 'unclassified'
        return 'upload_grace' if now - created <= timedelta(minutes=15) else 'upload_stale'
    if row['kind'] != 'delete':
        return 'unclassified'
    phase = 'initial' if attempts == '0' else 'retry'
    if row['claimed_until'] is not None:
        if attempts == '0':
            return 'unclassified'
        if _instant(row['claimed_until']) >= now:
            return 'delete_leased'
    return 'delete_' + phase + ('_due' if due <= now else '_waiting')


def _counts(rows, classify, snapshot_at, *, retained=()):
    counts = Counter()
    for row in rows:
        try:
            category = classify(row, _instant(snapshot_at))
        except (ValueError, TypeError, KeyError):
            category = 'unclassified'
        if category is not None and category not in retained:
            counts[category] += 1
    return ', '.join(f'{key}={counts[key]}' for key in sorted(counts))


def _pending(snapshot):
    tables = snapshot['tables']
    issuances = tables['public.invitation_issuances']
    intents = tables['public.storage_intents']
    first_copy = snapshot['demo_clear'] is None
    if first_copy:
        # The owner preserves delivered application invitations, including their original expiry.
        # Provider sessions, links and tokens remain excluded.
        _require(all(r['sent_at'] and re.fullmatch('[a-f0-9]{64}', r['verifier_digest'] or '')
                     for r in issuances if r['open_key'] and r['expiry_basis'] == 'issuance'),
                 'Unsettled application invitation.')
        _require(all(r['verifier_digest'] is None for r in issuances if r['expiry_basis'] == 'auth_link'),
                 'Unexpected legacy invitation verifier.')
        _require(all(r['claimed_until'] is None for r in intents), 'Storage claim present.')
    invitations = _counts(issuances, _invitation, snapshot['snapshot_at'],
                          retained=('legacy', 'expired_open', 'unexpired') if first_copy else ())
    storage = _counts(intents, _storage, snapshot['snapshot_at'],
                      retained=('delete_initial_due', 'delete_retry_due') if first_copy else ())
    refusals = []
    if any(r['status'] != 'sent' or not r['sent_at'] for r in tables['public.membership_notices']):
        refusals.append('Pending or retryable membership delivery.')
    if invitations:
        refusals.append('Outstanding QA invitations require disposition before capture. ' + invitations)
    if storage:
        refusals.append('Unsettled upload, cleanup or import. ' + storage)
    if refusals:
        raise SafeFailure(' | '.join(refusals))


@_guard
def validate_source(snapshot):
    _require(
        snapshot.get('format') == FORMAT
        and set(snapshot) == {'format', 'snapshot_at', 'catalog', 'demo_clear', 'unsupported_auth', 'credentials', 'tables'}
        and type(snapshot['credentials']) is bool
    )
    # NULL records a waived check, never a successful no-demo observation.
    first_copy = snapshot['demo_clear'] is None and digest(snapshot['catalog']['migrations']) == FIRST_LEDGER
    _require(
        (snapshot['demo_clear'] is True or first_copy) and snapshot['unsupported_auth'] is False,
        'Demo or unsupported Auth data.',
    )
    _inventory(snapshot['catalog'])
    tables = snapshot['tables']
    _require(set(tables) == set(COLUMNS))
    for table, fields in COLUMNS.items():
        _require(isinstance(tables[table], list))
        for row in tables[table]:
            _require(
                set(row) == set(fields)
                and all(v is None or isinstance(v, str) and '\x00' not in v for v in row.values())
            )
            for col, value in row.items():
                if value is not None and snapshot['catalog']['columns'][table][col] in ('json', 'jsonb'):
                    _no_credentials(json.loads(value))
    _auth(tables, first_copy=first_copy)
    _pending(snapshot)
    _require(
        all(
            r['status'] != 'processing'
            or (r['source'] == 'bulk' and r['state'] in ('draft', 'discarded', 'sent'))
            for r in tables['public.import_batches']
        ),
        'Unsettled upload, cleanup or import.',
    )
    orgs = {r['id'] for r in tables['public.organisations']}
    _require(orgs <= {r['id'] for r in tables['public.issued_organisation_ids']})
    keys = tables['public.fuel_dedupe_keys']
    keyed = {r['organisation_id'] for r in keys}
    _require(
        len(keys) == len(keyed)
        and keyed <= orgs
        and all(re.fullmatch(r'\\x[0-9a-f]{64}', r['secret'] or '') for r in keys),
        'Invalid protected organisation data.',
    )
    for row in tables['public.fuel_rows'] + tables['public.bulk_rows']:
        _require(
            (row['dedupe_digest'] is None and 'row_number' in row) or row['organisation_id'] in keyed,
            'Missing protected organisation data.',
        )


def _no_credentials(value):
    if isinstance(value, dict):
        for k, v in value.items():
            normalized = re.sub('[^a-z0-9]', '', k.lower())
            _require(
                normalized
                not in {
                    'password',
                    'passwordhash',
                    'encryptedpassword',
                    'apikey',
                    'servicerolekey',
                    'idtoken',
                    'accesstoken',
                    'refreshtoken',
                    'token',
                    'secret',
                    'authorization',
                    'privatekey',
                    'recoverytoken',
                    'confirmationtoken',
                    'signedurl',
                },
                'Credential-bearing payload requires review.',
            )
            _no_credentials(v)
    elif isinstance(value, list):
        for v in value:
            _no_credentials(v)
    elif isinstance(value, str):
        _require(
            not re.search(
                r'(?:[?&#](?:token|access_token|code)=|bearer\s+\S+|'
                r'eyJ[\w-]+\.[\w-]+\.[\w-]+|postgres(?:ql)?://)',
                value,
                re.I,
            ),
            'Credential-bearing payload requires review.',
        )


@_guard
def validate_storage(snapshot, index):
    tables = snapshot['tables']
    held = set()
    if snapshot['demo_clear'] is None:
        intents = tables['public.storage_intents']
        held = {(r['bucket'], r['object_path']) for r in intents}
        _require(len(held) == len(intents) == 11 and held <= index.keys(),
                 'Expected every held delete and its original file.')
    for table, bucket in [
        ('evidence', 'evidence'),
        ('subsidiary_logos', 'company-logos'),
        ('import_batches', 'import-sources'),
        ('report_issuances', 'report-artifacts'),
    ]:
        for row in tables['public.' + table]:
            path = row['storage_path']
            if table == 'import_batches' and path is None:
                if row['source'] in ('petrol_ofisi', 'shell', 'tanker'):
                    continue  # C19. No provider source bytes retained.
                _require(
                    row['state'] == 'discarded'
                    and any(
                        event['entity'] == 'import_batch'
                        and event['entity_id'] == row['id']
                        and event['organisation_id'] == row['organisation_id']
                        and json.loads(event['diff'] or '{}').get('bulk', {}).get('fileRemoved') is True
                        for event in tables['public.audit_log']
                    ),
                    'Undocumented import source removal.',
                )
                continue
            _require((bucket, path) not in held, 'Held delete references an active file.')
            item = index.get((bucket, path))
            _require(
                item
                and item['size'] == int(row['size_bytes'])
                and (not row.get('mime_type') or item['mime'] == row['mime_type'])
                and (not row['sha256'] or item['sha256'] == row['sha256']),
                'Missing or inconsistent linked Storage object.',
            )


def _bag(rows):
    return Counter(tuple(sorted(row.items())) for row in rows)


def compatible_catalog(source, target):
    if source['demo_clear'] is not target['demo_clear']:
        return False
    return source['catalog'] == target['catalog'] or (
        source['demo_clear'] is None and source['catalog']['version'] == '170011'
        and dict(source['catalog'], version='170012') == target['catalog']
    )


@_guard
def reconcile(source, actual):
    validate_source(source)
    validate_source(actual)
    _require(
        compatible_catalog(source, actual) and actual['credentials'] is False,
        'Provider, migration, privilege or authorization drift.',
    )
    for table, rows in source['tables'].items():
        _require(_bag(rows) == _bag(actual['tables'][table]), 'Private row reconciliation failed.')


def _order(catalog):
    edges = {name: set() for name in COLUMNS}
    for child, parent, *_ in catalog['foreign_keys']:
        if child in edges and child != parent:
            _require(parent in edges, 'Unclassified parent relation.')
            edges[child].add(parent)
    # Triggers and implicit application dependencies are not all declared FKs.
    edges['auth.identities'].add('auth.users')
    edges['public.profiles'].add('auth.users')
    edges['public.issued_organisation_ids'].add('public.organisations')
    # Retained review evidence has a trigger-enforced parent but no declared FK.
    edges['public.audit_log'].add('public.organisations')
    # The sector allocator must see historical slots or it will append fresh audit rows.
    edges['public.subsidiaries'].add('public.chart_sector_colours')
    for table in HISTORY:
        edges[table].update({'public.profiles', 'public.locations', 'public.organisations'})
    edges['public.inventory_boundary_subsidiaries'].add('public.subsidiaries')
    edges['public.inventory_boundary_sites'].add('public.locations')
    edges['public.period_locks'].add('public.activity_records')
    edges['public.user_subsidiary_access'].add('public.organisation_memberships')
    edges['public.activity_records'].add('public.user_subsidiary_access')
    edges['public.activity_records'].update({'public.fuel_batches', 'public.import_batches'})
    # One installer call loads the whole manifest at the first history table.
    # Every external parent must exist before that call, including bulk uploads.
    parents = set().union(*(edges[table] for table in HISTORY)) - HISTORY
    for table in HISTORY:
        edges[table].update(parents)
    edges['public.reporting_year_closures'].update(
        t for t in edges if t.startswith('public.') and not t.startswith('public.reporting_year_')
    )
    edges['public.reporting_year_revisions'].add('public.reporting_year_closures')
    ordered = []
    while edges:
        ready = sorted(k for k, v in edges.items() if not v.intersection(edges))
        _require(ready, 'Unresolved dependency cycle.')
        for name in ready:
            ordered.append(name)
            del edges[name]
    return ordered


def _copy(value):
    if value is None:
        return r'\N'
    # Physical data lines cannot become SQL or psql commands, including \.
    return value.replace('\\', '\\\\').replace('\t', '\\t').replace('\n', '\\n').replace('\r', '\\r')


def _assert_sql(condition):
    return (
        'DO $guard$ BEGIN IF (' + condition + ') IS NOT TRUE THEN '
        "RAISE EXCEPTION 'Relational verification failed'; END IF; END $guard$;"
    )


def _equal_sql(table):
    fields = ','.join(f'"{col}"::text' for col in COLUMNS[table])
    left = f'SELECT {fields} FROM {table}'
    right = f'SELECT {fields} FROM pg_temp.x_{table.replace(".", "_")}'
    return _assert_sql(f'NOT EXISTS (({left} EXCEPT ALL {right}) UNION ALL ({right} EXCEPT ALL {left}))')


def _stage(table, rows):
    name = 'x_' + table.replace('.', '_')
    fields = ','.join(f'"{col}"' for col in COLUMNS[table])
    lines = [
        f'CREATE TEMP TABLE {name} ON COMMIT DROP AS SELECT {fields} FROM {table} WITH NO DATA;',
        f'COPY pg_temp.{name} FROM STDIN;',
    ]
    lines.extend('\t'.join(_copy(row[k]) for k in COLUMNS[table]) for row in rows)
    return '\n'.join(lines + [r'\.'])


def _manifest(tables):
    lines = [MANIFEST]
    for table in sorted(HISTORY):
        hashes = []
        for row in tables[table]:
            serial = ':'.join('-' if v is None else v.encode().hex() for _, v in sorted(row.items()))
            hashes.append(hashlib.sha256(serial.encode()).hexdigest())
        value = hashlib.sha256(''.join(sorted(hashes)).encode()).hexdigest()
        lines.append(table.split('.')[1] + '\t' + value)
    return '\n'.join(lines + [r'\.'])


def _insert(table):
    if table == 'public.reporting_year_closures':
        return CLOSURES
    if table == 'public.reporting_year_closure_exclusions':
        return None
    fields = ','.join(f'"{col}"' for col in COLUMNS[table])
    temp = 'pg_temp.x_' + table.replace('.', '_')
    # The issued-ID registry, revisions and home membership
    # can already exist as a direct result of our own inserts in this txn.
    tail = {
        'public.issued_organisation_ids': 'ON CONFLICT (id) DO NOTHING',
        'public.organisation_memberships': """ON CONFLICT (profile_id,organisation_id)
           DO UPDATE SET (created_at, removed_by, removed_at, acceptance, accepted_at) =
           (excluded.created_at, excluded.removed_by, excluded.removed_at, excluded.acceptance, excluded.accepted_at)""",
        'public.reporting_year_revisions': """ON CONFLICT (organisation_id,reporting_year)
           DO UPDATE SET revision=excluded.revision""",
        'public.profiles': "ORDER BY (role::text='masterkey') DESC",
    }.get(table, '')
    if table == 'auth.users':
        # GoTrue reads these fields into strings. Use empty destination
        # constants even when the provider's SQL defaults permit NULL.
        blank = (
            'confirmation_token',
            'recovery_token',
            'email_change_token_new',
            'email_change',
            'email_change_token_current',
            'phone_change',
            'phone_change_token',
            'reauthentication_token',
        )
        fields_read = fields + ", ''" * len(blank)
        fields += ',' + ','.join(blank)
    elif table == 'public.organisations':
        fields_read = ','.join('NULL' if col == 'archived_at' else f'"{col}"' for col in COLUMNS[table])
    elif table == 'public.locations':
        fields_read = ','.join(
            'NULL' if col in ('retired_at', 'retired_by', 'last_operating_month') else f'"{col}"'
            for col in COLUMNS[table]
        )
    elif table == 'public.subsidiaries':
        # Keep a retired company inactive to avoid new sector allocation and audit events.
        fields_read = ','.join({
            'retired_at': 'NULL', 'retired_by': 'NULL',
            'reporting_status': "CASE WHEN retired_at IS NULL THEN reporting_status ELSE 'inactive' END",
        }.get(col, f'"{col}"') for col in COLUMNS[table])
        return f"""WITH RECURSIVE tree AS (
           SELECT s.*,0 depth FROM {temp} s WHERE parent_id IS NULL
           UNION ALL SELECT s.*,t.depth+1 FROM {temp} s JOIN tree t ON s.parent_id=t.id)
           INSERT INTO {table} ({fields}) SELECT {fields_read} FROM tree ORDER BY depth;"""
    else:
        fields_read = fields
    return f'INSERT INTO {table} ({fields}) SELECT {fields_read} FROM {temp} {tail};'


# Inspect the real FK catalogue, including compound keys. A MATCH SIMPLE key
# with one NULL is exempt. MATCH FULL additionally rejects partial NULLs.
CHECK_FKS = """
DO $fk$
DECLARE fk record; bad boolean;
BEGIN
  FOR fk IN
    SELECT k.conrelid::regclass child, k.confrelid::regclass parent, k.confmatchtype match_type,
           bool_and(k.convalidated) valid,
           string_agg(format('c.%I IS NOT NULL',ca.attname),' AND ') all_set,
           string_agg(format('c.%I IS NOT NULL',ca.attname),' OR ') any_set,
           string_agg(format('p.%I = c.%I',pa.attname,ca.attname),' AND ') joined
      FROM pg_constraint k
      JOIN pg_class r ON r.oid=k.conrelid
      JOIN pg_namespace n ON n.oid=r.relnamespace
      CROSS JOIN LATERAL unnest(k.conkey,k.confkey) AS keys(child_num,parent_num)
      JOIN pg_attribute ca ON ca.attrelid=k.conrelid AND ca.attnum=keys.child_num
      JOIN pg_attribute pa ON pa.attrelid=k.confrelid AND pa.attnum=keys.parent_num
     WHERE k.contype='f' AND n.nspname IN ('public','auth')
     GROUP BY k.oid
  LOOP
    IF NOT fk.valid OR fk.match_type NOT IN ('s','f') THEN
      RAISE EXCEPTION 'Unsupported foreign key';
    END IF;
    EXECUTE format('SELECT EXISTS(SELECT FROM %s c WHERE (%s) AND NOT EXISTS
                   (SELECT FROM %s p WHERE %s))',fk.child,
                   CASE WHEN fk.match_type='f' THEN fk.any_set ELSE fk.all_set END,
                   fk.parent,fk.joined) INTO bad;
    IF bad THEN RAISE EXCEPTION 'Foreign key verification failed'; END IF;
  END LOOP;
END $fk$;"""


def _review_event(row):
    """Match the retained-review predicate, including JSON types and case."""
    action, entity = row['action'], row['entity']
    if entity in ('activity_record', 'fuel_batch') and action in ('approve', 'self_approve', 'reject'):
        return True
    if entity != 'activity_record':
        return False
    diff = json.loads(row['diff'] or 'null')
    if not isinstance(diff, dict):
        return False
    transition = diff.get('transition')
    if (
        action == 'update'
        and isinstance(transition, dict)
        and transition.get('to') in ('approved', 'rejected')
    ):
        return True
    for image in (diff.get('before'), diff.get('after')):
        if not isinstance(image, dict):
            continue
        if action == 'reprice' and type(image.get('tCo2e')) in (float, int):
            return True
        calc = image.get('calculation')
        if (
            isinstance(calc, dict)
            and isinstance(calc.get('factorId'), str)
            and calc['factorId']
            and type(calc.get('tCo2e')) in (float, int)
        ):
            return True
    return False


def _reporting_drift(records, grants):
    assigned = {(g['user_id'], g['subsidiary_id']): g['role'] for g in grants if g['kind'] == 'assigned'}
    central = {(g['user_id'], g['subsidiary_id']) for g in grants if g['kind'] == 'central_reporter'}
    for row in records:
        # On INSERT the membership-checked super-admin-root selector is transient.
        # It always becomes NULL. Never fabricate one to reproduce a stored NULL.
        party = row['entry_party']
        key = row['created_by'], row['subsidiary_id']
        role = assigned.get(key)
        if key in central and (role is None or party == 'central_reporter'):
            computed = 'central_reporter'
        elif role == 'standard_user':
            computed = 'company_user'
        else:
            computed = None
        if party != computed or row['reported_by_subsidiary_id'] is not None:
            return True
    return False


def _activity_conflicts(records):
    """TA002 compares exact slots. TA026 compares overlapping calendar periods."""
    slots, parties = {}, {}
    months = 'January February March April May June July August September October November December'.split()
    quarters = {month: 'Q' + str(1 + i // 3) for i, month in enumerate(months)}
    conflicts = set()
    for r in records:
        if r['status'] == 'voided':
            continue
        scope = (r['subsidiary_id'], r['category'], r['reporting_year'])
        period, value = r['reporting_period'], r['period_value']
        slot = (*scope, period, value, r['location_id'])
        typed = r['activity_type'] is not None
        if slots.setdefault(slot, typed) != typed:
            conflicts.add('activity_records_slot_kind')
        if r['entry_party'] is None:
            continue
        if period == 'annual':
            covered = months
        elif period == 'quarterly':
            covered = [m for m in months if quarters[m] == value]
        else:
            covered = [value]
        for month in covered:
            if parties.setdefault((*scope, month), r['entry_party']) != r['entry_party']:
                conflicts.add('activity_records_single_entry')
    return conflicts


def _bulk_record(row, batches, uploads, companies):
    batch = batches.get(row['fuel_batch_id'])
    if not batch or not batch['import_batch_id'] or batch['source'] != 'bulk':
        return False
    company = companies.get(row['subsidiary_id'])
    upload = uploads.get(batch['import_batch_id'])
    return bool(
        company and upload and upload['source'] == 'bulk' and upload['state'] == 'sent'
        and upload['organisation_id'] == batch['organisation_id'] == company['organisation_id']
        and row['import_batch_id'] is None and row['activity_type']
        and upload['category'] == batch['category'] == row['category']
        and all(batch[k] == row[k] for k in ('subsidiary_id', 'location_id', 'reported_by_subsidiary_id'))
    )


def _supported_final(dataset, legacy=None):
    doc = json.loads(dataset['content'])
    coverage = doc.get('coverage', {})
    obligations = coverage.get('obligations')
    return (
        dataset['selection'] == 'inventory' and doc['boundary']['decision'] == 'confirmed'
        and coverage.get('gaps') == []
        and ((isinstance(obligations, list) and bool(obligations)) or (
            legacy is not None and dataset['schema_version'] == '2' and doc.get('schemaVersion') == 2
            and obligations == [] and json.loads(legacy['gaps']) == []
            and _instant(dataset['captured_at']) <= _instant(legacy['issued_at'])
            < _instant('2026-11-09 00:00:00+00')
        ) or (
            type(doc.get('schemaVersion')) is int and doc['schemaVersion'] >= 5 and any(
                str(scope.get('scope')) in ('1', '2') and isinstance(scope.get('countedRecordIds'), list)
                and scope['countedRecordIds'] for scope in doc.get('scopes', [])
            )
        ))
    )


def _invalid_library(tables):
    # Match the owner installer's provenance refusal before reserving the receipt.
    releases = {r['id']: r for r in tables['public.factor_releases'] if r['id']}
    invalid = set()
    loaded, sealed, withdrawn = set(), set(), set()
    recorded, held = Counter(), Counter()
    for event in tables['public.factor_release_events']:
        key = event['release_id']
        release = releases.get(key)
        if not release:
            invalid.add('public.factor_release_events')
            continue
        action = event['event']
        if action == 'loaded' and release['publisher'] and all(
            event[k] == release[k] for k in ('publisher', 'edition')
        ):
            loaded.add(key)
        if action in ('sealed', 'withdrawn'):
            field = action + '_at'
            stamp = json.loads(event['detail'] or '{}').get(field)
            if stamp and release[field] and _instant(stamp) == _instant(release[field]):
                (sealed if action == 'sealed' else withdrawn).add(key)
        if action in ('rows_added', 'rows_deleted'):
            recorded[key, event['table_name']] += int(event['row_count']) * (1 if action == 'rows_added' else -1)
    for row in tables['public.factor_releases']:
        key = row['id']
        if key not in loaded or key not in sealed or (row['status'] == 'withdrawn' and key not in withdrawn):
            invalid.add('public.factor_releases')
    for table in LIBRARY - {'public.factor_releases', 'public.factor_release_events'}:
        for row in tables[table]:
            if row['release_id'] not in releases:
                invalid.add(table)
            else:
                held[row['release_id'], table.split('.')[1]] += 1
    if held != recorded:
        invalid.add('public.factor_release_events')
    return invalid


def _settled_legacy(row, tables):
    if row['status'] in ('accepted', 'revoked'):
        return bool(row['accepted_at'] if row['status'] == 'accepted' else row['revoked_at'])
    if row['status'] not in ('pending', 'sent'):
        return False
    # The legacy row never changes after retirement. All generations have
    # already passed the applicable status and timestamp checks in _pending.
    home = next((p['organisation_id'] for p in tables['public.profiles'] if p['id'] == row['profile_id']), None)
    return bool(home and any(
        r['profile_id'] == row['profile_id'] and r['organisation_id'] == home
        and r['expiry_basis'] == 'auth_link' and r['issued_at'] in {
            row['created_at'], row['last_attempt_at'] or row['sent_at']
        }
        for r in tables['public.invitation_issuances']
    ))


@_guard
def validate_target(source, target):
    validate_source(source)
    validate_source(target)
    _require(
        compatible_catalog(source, target) and target['credentials'] is False,
        'Database, migration, provider or privilege difference.',
    )
    tables = source['tables']
    companies = {r['id']: r for r in tables['public.subsidiaries']}
    groups = {k for k, v in companies.items() if v['node_type'] == 'sector_group'}
    unreportable = groups | {k for k, v in companies.items() if v['control'] == 'associate'}
    valid_closures = {
        (r['id'], r['organisation_id'])
        for r in tables['public.reporting_year_closures']
        if r['scope'] == 'organisation' and (r['reopened_at'] is None or r['reopened_by'])
    }
    organisations = {r['id'] for r in tables['public.organisations']}
    records = tables['public.activity_records']
    grants = tables['public.user_subsidiary_access']
    memberships = {
        (m['profile_id'], m['organisation_id']): m['role'] for m in tables['public.organisation_memberships']
    }
    masters = {org for (_, org), role in memberships.items() if role == 'masterkey'}
    sites = {(row['id'], row['subsidiary_id']) for row in tables['public.locations']}
    declared = {
        (r['boundary_id'], r['subsidiary_id']): r for r in tables['public.inventory_boundary_subsidiaries']
    }
    boundaries = {r['id']: r for r in tables['public.inventory_boundaries']}
    datasets = {r['id']: r for r in tables['public.report_datasets']}
    superseded = {
        b['id'] for b in boundaries.values() if b['frozen_at'] and any(
            (v['organisation_id'], v['reporting_year']) == (b['organisation_id'], b['reporting_year'])
            and int(v['version']) > int(b['version']) for v in boundaries.values() if v is not b
        )
    }
    first_copy = source['demo_clear'] is None
    batches = {r['id']: r for r in tables['public.fuel_batches']}
    uploads = {r['id']: r for r in tables['public.import_batches']}
    conflicts = _activity_conflicts(records)
    invalid_sites = {
        site['id'] for site in tables['public.locations'] if site['retired_at'] and not site['retired_by']
    }
    blockers = {
        'activity_records_slot_kind': 'activity_records_slot_kind' in conflicts,
        'activity_records_single_entry': 'activity_records_single_entry' in conflicts,
        'report_datasets_guard': any(
            not r['captured_at'] or not (b := boundaries.get(r['boundary_id'])) or not b['frozen_at']
            or (r['organisation_id'], r['reporting_year']) != (b['organisation_id'], b['reporting_year'])
            for r in datasets.values()
        ),
        'import_batches_storage_path_fixed': any(
            row['storage_path'] is not None
            and row['storage_path']
            not in {
                f'{row["organisation_id"]}/{row["id"]}/source.{suffix}' for suffix in ('csv', 'xls', 'xlsx')
            }
            for row in tables['public.import_batches']
        ),
        'guard_declaration_year': any(
            row['subsidiary_id'] in unreportable
            or row['subsidiary_id'] not in companies
            or companies[row['subsidiary_id']]['organisation_id'] != row['organisation_id']
            for suffix in ('entities', 'cells', 'policies', 'sources')
            for row in tables['public.boundary_declaration_' + suffix]
        ) or any(
            r['source_boundary_id'] is not None and (
                not (b := boundaries.get(r['source_boundary_id']))
                or (r['organisation_id'], r['reporting_year'], r['source_version'], r['source_decision'])
                != (b['organisation_id'], b['reporting_year'], b['version'], b['decision'])
            ) for r in tables['public.boundary_declarations']
        ),
        'boundary_require_live_node': any(
            r['subsidiary_id'] not in companies
            or companies[r['subsidiary_id']]['organisation_id'] != r['organisation_id']
            for r in declared.values()
        )
        or any(
            (r['location_id'], r['subsidiary_id']) not in sites
            for r in tables['public.inventory_boundary_sites']
        ),
        'inventory_boundary_sites_frozen': any(
            (parent := declared.get((r['boundary_id'], r['subsidiary_id']))) is None
            or int(r['first_month']) < int(parent['first_month'])
            or int(r['last_month']) > int(parent['last_month'])
            for r in tables['public.inventory_boundary_sites']
        ),
        # The SQL trigger skips NULL. Transfer also stops for unscoped review evidence.
        'lock_review_audit_organisation': any(
            (r['organisation_id'] is None or r['organisation_id'] not in organisations) and _review_event(r)
            for r in tables['public.audit_log']
        ),
        'activity_records_fuel_batch_step': any(
            r['fuel_batch_id'] is not None and not (first_copy and _bulk_record(r, batches, uploads, companies))
            for r in records
        ),
        'activity_records_reporting_entity': _reporting_drift(records, grants),
        'user_subsidiary_access_assignable': any(r['subsidiary_id'] in unreportable for r in grants),
        'user_subsidiary_access_role_holder': any(
            memberships.get((r['user_id'], r['organisation_id'])) in ('masterkey', 'auditor')
            or (r['role'] == 'super_admin' and r['organisation_id'] not in masters)
            for r in grants
        ),
        'subsidiaries_parent_active': any(
            r['parent_id'] and (not (parent := companies.get(r['parent_id']))
            or parent['organisation_id'] != r['organisation_id']
            or (parent['retired_at'] and not parent['retired_by'])) for r in companies.values()
        ),
        'locations_company_holds_records': any(
            r['subsidiary_id'] in groups or (
                (company := companies.get(r['subsidiary_id'])) and company['retired_at'] and not company['retired_by']
            ) for r in tables['public.locations']
        ),
        'activity_records_entity_open': any(
            r['subsidiary_id'] in unreportable or r['location_id'] in invalid_sites
            for r in tables['public.activity_records']
        ),
        'inventory_boundary_subsidiaries_reportable': any(
            r['subsidiary_id'] in groups or (r['subsidiary_id'] in unreportable and r['boundary_id'] not in superseded)
            for r in tables['public.inventory_boundary_subsidiaries']
        ),
        'guard_year_exclusion_insert': any(
            (r['closure_id'], r['organisation_id']) not in valid_closures
            for r in tables['public.reporting_year_closure_exclusions']
        ),
        'report_issuances_guard': any(
            not r['issued_by'] or not r['reporting_year'] or not (d := datasets.get(r['dataset_id']))
            or (r['organisation_id'], r['reporting_year'], r['dataset_fingerprint_hex'])
            != (d['organisation_id'], d['reporting_year'], d['fingerprint_hex'])
            or (r['status'] == 'final' and not _supported_final(d, r if first_copy else None))
            for r in tables['public.report_issuances']
        ),
        'inventory_boundaries_frozen': any(
            r['frozen_at'] is not None and (not r['reporting_year'] or not r['created_by'])
            for r in boundaries.values()
        ),
    }
    library_present = any(target['tables'][t] for t in LIBRARY)
    invalid = _invalid_library(tables)
    if any(not _settled_legacy(r, tables) for r in tables['public.invitations']):
        invalid.add('public.invitations')
    if any(not all(r.values()) for r in tables['public.reviewed_notices']):
        invalid.add('public.reviewed_notices')
    for table, rows in target['tables'].items():
        if table in REVIEW_ONLY:
            blockers[table] = table in invalid or (
                (rows or (table in LIBRARY and library_present)) and _bag(rows) != _bag(tables[table])
            )
        else:
            _require(not rows, 'Unexpected target content.')
    reasons = [name for name, failed in blockers.items() if failed]
    _require(not reasons, 'Historical restore blocked by ' + ', '.join(sorted(reasons)) + '.')


@_guard
def restore(source, target, execute):
    """Call only inside the owner-confirmed transfer lock with sealed inputs."""
    validate_target(source, target)
    expected = source['tables']
    order = _order(source['catalog'])
    script = [
        'BEGIN ISOLATION LEVEL READ COMMITTED;',
        SETTINGS,
        EMPTY_STORES,
        "SET LOCAL tonyai.membership_pending = 'on';",
        'LOCK TABLE ' + ', '.join(order) + ' IN SHARE ROW EXCLUSIVE MODE NOWAIT;',
        _assert_sql("current_setting('session_replication_role')='origin'"),
        _assert_sql(f'NOT ({UNSUPPORTED} OR {CREDENTIALS})'),
        'CREATE TEMP TABLE initial_catalog ON COMMIT DROP AS ' + _catalog() + ' AS evidence;',
    ]
    # Ensure target DDL and all permissions still match the preflight even if
    # they changed between acquisition of the external lock and this transaction.
    script += [
        'CREATE TEMP TABLE reviewed_catalog(evidence jsonb) ON COMMIT DROP;',
        'COPY pg_temp.reviewed_catalog FROM STDIN;',
        _copy(json.dumps(target['catalog'])),
        r'\.',
        _assert_sql(
            '(SELECT evidence FROM pg_temp.initial_catalog) = (SELECT evidence FROM pg_temp.reviewed_catalog)'
        ),
    ]
    for table in order:
        script.append(_stage(table, expected[table]))
        script.append(
            _equal_sql(table) if target['tables'][table] else _assert_sql(f'NOT EXISTS(SELECT FROM {table})')
        )
    script.append(_manifest(expected))
    installed = False
    for table in order:
        if table in HISTORY:
            if not installed:
                script.append(INSTALL)
                installed = True
        elif expected[table] and (statement := _insert(table)):
            script.append(statement)
    script.append(RETIRE)
    script.append("""UPDATE public.organisations o SET archived_at=s.archived_at
       FROM pg_temp.x_public_organisations s WHERE s.id=o.id AND s.archived_at IS NOT NULL;""")
    script.append('SET CONSTRAINTS ALL IMMEDIATE;')
    script.extend(_equal_sql(table) for table in order)
    script.extend(
        [
            CHECK_FKS,
            _assert_sql(f'NOT ({UNSUPPORTED} OR {CREDENTIALS})'),
            _assert_sql('(' + _catalog() + ') = (SELECT evidence FROM pg_temp.initial_catalog)'),
            _assert_sql("current_setting('session_replication_role')='origin'"),
            'COMMIT;',
        ]
    )
    _invoke(execute, '\n'.join(script) + '\n')
