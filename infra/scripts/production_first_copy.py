"""D-20261223-02. One restricted rebind of the already migrated, unopened target."""

from ipaddress import IPv4Network

from production_authority import FIRST_LEDGER, first_release, digest, require
from production_qualification import HOSTS, require_dns, require_origins
from production_relational import COLUMNS, CREDENTIALS, UNSUPPORTED

RESTRICTED_SHA = '55059c184abbe7f9e42d2852f856a028837bb9b9'


def check_pair(ingress, kind, addresses):
    rules = ingress.get('ipSecurityRestrictions') or []
    domains = ingress.get('customDomains') or []
    require(
        len(domains) == 1 and domains[0]['name'] == HOSTS[kind]
        and domains[0]['bindingType'] == 'SniEnabled'
        and ingress.get('external') is True and ingress.get('allowInsecure') is False
        and not ingress.get('additionalPortMappings')
        and all(r['action'] == 'Allow' for r in rules)
        and sorted(r['ipAddressRange'] for r in rules) == sorted(addresses)
        and all(IPv4Network(addr).prefixlen == 32 and IPv4Network(addr).is_global for addr in addresses),
        'Unexpected production ingress or TLS binding.',
    )


def check_environment(template, kind, project, hold):
    containers = template['containers']
    require(len(containers) == 1 and not template.get('initContainers'), 'Unexpected release containers.')
    env = containers[0]['env']
    values = {v['name']: v.get('value') for v in env}
    key = 'SUPABASE_URL' if kind == 'api' else 'SUPABASE_URL_INTERNAL'
    require(
        len(values) == len(env) and values.get(key) == 'https://' + project + '.supabase.co'
        and (kind == 'web' or values.get('STORAGE_CLEANUP_HOLD') == ('1' if hold else '0')),
        'Wrong runtime project or storage cleanup state.',
    )


def check_empty(db, source, *, migrated):
    ledger = [[m['name'], m['sha256']] for m in source['migrations']]
    require(
        first_release(source['source_sha']) and len(ledger) == 115 and digest(ledger) == FIRST_LEDGER,
        'Unexpected migration bundle.',
    )
    # Only aggregate results leave the database. All relation names are committed constants.
    empty = ' AND '.join('NOT EXISTS (SELECT FROM ' + table + ')' for table in (*COLUMNS, 'storage.objects'))
    observed = db.query(f"""BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT jsonb_build_object(
 'empty', {empty} AND NOT ({CREDENTIALS} OR {UNSUPPORTED}),
 'quiet', NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename='tonyai_runtime'),
 'installer', to_regprocedure('owner_transfer.install_history()') IS NOT NULL,
 'finished', NOT EXISTS (SELECT FROM public._prisma_migrations
                         WHERE rolled_back_at IS NULL AND finished_at IS NULL),
 'ledger', (SELECT jsonb_agg(jsonb_build_array(migration_name, checksum) ORDER BY migration_name)
              FROM public._prisma_migrations WHERE rolled_back_at IS NULL));
COMMIT;""")
    require(
        observed == dict(empty=True, quiet=True, installer=True, finished=True,
                         ledger=ledger if migrated else ledger[:-1]),
        'Expected an empty restricted target with the exact migration ledger and no runtime sessions.',
    )


def check_open_inputs(restricted, opening):
    release = opening['release']
    prior = restricted['release']
    require(
        release['release_id'] != prior['release_id'] and prior['storage_cleanup_hold'] is True
        and opening == dict(restricted, release=dict(prior, release_id=release['release_id'])),
        'Only a new revision is allowed. Keep production cleanup held.',
    )


def check_open_evidence(owner, candidate, evidence, origins):
    target = evidence['target']
    require(
        target['source_sha'] == candidate['source']['source_sha']
        and first_release(target['source_sha'])
        and target['project_ref'] == owner.ref
        and target['manifest_sha256'] == owner.review['manifest_sha256']
        and evidence['origins'] == origins and digest(origins) == owner.review['restricted_origins_sha256'],
        'Different first-copy target, manifest or origins.',
    )
    require_dns('bound', evidence['dns'], default_domain=target['default_domain'],
                verification_id=target['verification_id'])
    require_origins(origins, project_ref=owner.ref, default_domain=target['default_domain'],
                    signing_key_id=target['signing_key_id'])
