#!/usr/bin/env python3
"""Reproduce reported security mutations in disposable source copies."""
import argparse
import ast
import re
import yaml
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

INFRA = Path(__file__).resolve().parents[1]
SHARD_COUNT = 4

# An optional fifth field selects a file or the exact detecting test. Use a
# method for expensive suites with a single known failure. Keep the whole
# module for cases with multiple failing methods. Always run the full baseline.
MUTANTS = [
    ('hosted fence allows the wrong subscription', 'deployment_policy.py', "    if str(subscription).lower() in policy['selfhost_sweden_subscriptions']:", '    if False:'),
    ('CI advisory floor bypassed', 'ci_database_image.py', "    if version(policy['minimum_supautils']) < (3, 4, 2) or version(policy['supautils']) < version(policy['minimum_supautils']):", '    if False:'),
    ('CI registry guard bypassed', 'ci_database_image.py', "    if os.environ.get('SUPABASE_INTERNAL_IMAGE_REGISTRY') != REGISTRY:", '    if False:'),
    ('CI engine guard bypassed', 'ci_database_image.py', "    if (config['db']['major_version'] != 17 or config['db'].get('orioledb_version')\n            or config.get('experimental', {}).get('orioledb_version')):", '    if False:'),
    ('CI startup SQL guard bypassed', 'ci_database_image.py', "    if (any(path.exists() or path.is_symlink() for path in\n            (root / 'supabase/migrations', root / 'supabase/seed.sql'))\n            or config['db'].get('migrations', {}).get('schema_paths', [])\n            or config['db'].get('seed', {}).get('sql_paths', ['./seed.sql']) not in ([], ['./seed.sql'])):", '    if False:'),
    ('CI image identity bypassed', 'ci_database_image.py', "    if metadata != {'id': policy['config_digest'], 'os': 'linux', 'architecture': 'amd64'}:", '    if False:'),
    ('CI cached image accepted without its digest', 'ci_database_image.py', "        verify_image(policy, policy['config_digest'])\n        reference = policy['config_digest']", "        reference = policy['config_digest']"),
    ('CI pulled image identity skipped', 'ci_database_image.py', "        command('docker', 'pull', '--platform', policy['platform'], reference)\n        verify_image(policy, reference)", "        command('docker', 'pull', '--platform', policy['platform'], reference)"),
    ('CI data-transfer limit reported as a rate limit', 'ci_database_image.py', "        if 'data limit exceeded' in stderr:", "        if False:"),
    ('CI running identity bypassed', 'ci_database_image.py', "    if metadata != {'id': policy['config_digest'], 'reference': REGISTRY + '/' + policy['image_tag'], 'running': True}:", '    if False:'),
    ('mail env drift check skipped', 'deploy_apps.py', "        verify_mail_environment(container.get('env', []), foundation, release, kind)", '        pass'),
    ('live capability dropped unseen', 'deploy_apps.py', '    if not acknowledge:\n', '    if False:\n',
     'test_operational_settings.OperationalSettingsTests.test_dropping_a_live_capability_needs_its_own_acknowledgement_under_every_hold'),
    ('hold release skips the capability check', 'deploy_apps.py', '    check_capability_transition(inputs, apps,', "    if not release['storage_cleanup_hold']: check_capability_transition(inputs, apps,",
     'test_operational_settings.OperationalSettingsTests.test_dropping_a_live_capability_needs_its_own_acknowledgement_under_every_hold'),
    ('acknowledged drop forgets the data already written', 'deploy_apps.py', "live | wanted, 'The release to deploy'", "wanted, 'The release to deploy'",
     'test_operational_settings.OperationalSettingsTests.test_a_release_that_cannot_read_a_capability_is_refused_whatever_is_acknowledged'),
    ('manual deploy source left unproved', 'deploy_apps.py', '    elif live | wanted:', '    elif False:',
     'test_operational_settings.OperationalSettingsTests.test_the_source_is_proved_by_the_candidate_of_these_images'),
    ('manual deploy candidate unchecked', 'deploy_apps.py', "        bind_at(candidate, inputs, release['source_sha'], read_git)", '        pass',
     'test_operational_settings.OperationalSettingsTests.test_the_source_is_proved_by_the_candidate_of_these_images'),
    ('capability enabled over an image that cannot read it', 'deploy_apps.py', "        refuse_unreadable(app.get('source'), wanted - live, 'The live ' + kind, read_git)", '        pass',
     'test_operational_settings.OperationalSettingsTests.test_a_capability_is_enabled_only_over_images_that_read_it'),
    ('older reader accepted after a switch-off', 'deploy_apps.py', '        if not acknowledge_older:', '        if False:',
     'test_operational_settings.OperationalSettingsTests.test_an_older_reader_after_a_switch_off_needs_its_own_acknowledgement'),
    ('acknowledgements swapped', 'deploy_apps.py', 'args.ack_clear_storage_hold, args.ack_disable_capability,', 'args.ack_disable_capability, args.ack_clear_storage_hold,',
     'test_operational_settings.OperationalSettingsTests.test_deploy_checks_what_is_live_before_any_terraform_action'),
    ('live setting given twice accepted', 'release_capabilities.py', '    if len(set(names)) != len(names):', '    if False:',
     'test_operational_settings.OperationalSettingsTests.test_a_setting_given_twice_is_refused'),
    ('capability env drift check skipped', 'deploy_apps.py', "        verify_capabilities_environment(container.get('env', []), release, kind)", '        pass',
     'test_runtime_deployment.RuntimeDeploymentTests.test_readback_checks_every_runtime_setting_and_accepts_arm_extra_fields'),
    ('failed live lookup read as an absent app', 'deploy_apps.py', '    if not isinstance(listed, list) or any(not isinstance(name, str) for name in listed):', '    if any(not isinstance(name, str) for name in listed):',
     'test_operational_settings.OperationalSettingsTests.test_live_hold_needs_acknowledgement_and_lookup_failures_fail_closed'),
    ('QA deploy of a source without the marker accepted', 'qa_autodeploy.py', "    refuse_unreadable(sha, live_capabilities(live_env(api)) or [], 'The release to deploy', read_git or git_bytes)", '    pass',
     'test_qa_autodeploy.ContractTests.test_a_deploy_of_a_source_without_the_marker_is_refused_while_the_capability_is_live'),
    ('registration env drift check skipped', 'deploy_apps.py', "        verify_registration_environment(container.get('env', []), foundation, release, kind)", '        pass'),
    ('registration code shape validation skipped', 'registration_settings.py', "    if not isinstance(value, str) or not re.fullmatch(CODE_PATTERN, value):", '    if False:'),
    ('registration placeholder allowed outside staging', 'registration_settings.py', "    if registration['allow_placeholder_consent'] and foundation.get('environment') != 'staging':", '    if False:'),
    ('evidence assistant env drift check skipped', 'deploy_apps.py', "        verify_evidence_assistant_environment(container.get('env', []), release, kind)", '        pass'),
    ('evidence assistant release validation skipped', 'terraform_run.py', "    validate_evidence_assistant(release)", '    pass'),
    ('evidence assistant tolerance range skipped', 'evidence_assistant_settings.py', "    if not re.fullmatch(TOLERANCE_PATTERN, text):", '    if False:'),
    ('evidence assistant switch type skipped', 'evidence_assistant_settings.py', "    if type(block['enabled']) is not bool:", '    if False:'),
    ('evidence assistant tolerance readback skipped', 'evidence_assistant_settings.py', "    return isinstance(live, str) and re.fullmatch(TOLERANCE_PATTERN, live) is not None and Decimal(live) == Decimal(expected)", '    return True'),
    ('live evidence assistant switch dropped from the export', 'qa_autodeploy.py', "        release['evidence_assistant'] = assistant", '        pass'),
    ('mail password validation skipped', 'mail_settings.py', "    if not isinstance(value, str) or not value.strip() or '\\n' in value or '\\r' in value:", '    if False:'),
    ('completed auth reconciliation skipped', 'supabase_setup.py', '        if reconcile_only:', '        if False:'),

    ('runtime drain callback skipped', 'terraform_run.py', '                before_apply()', '                pass'),
    ('runtime confirmation skipped', 'terraform_run.py', "            if action != 'approved-apply':", '            if False:'),
    ('runtime deploy drain skipped', 'deploy_apps.py', "before_apply=lambda: drain(inputs['foundation'], inputs['release']['release_id'],\n                                          attempts=attempts)", 'before_apply=lambda: None'),
    ('runtime post-apply rollover wait skipped', 'deploy_apps.py', "        settle(inputs['foundation'], inputs['release']['release_id'], attempts=attempts)\n", ''),
    ('runtime rollover wait accepts a second active revision', 'drain_api.py', "if [row['name'] for row in rows if row['properties']['active']] == [intended]:", "if intended in [row['name'] for row in rows if row['properties']['active']]:"),
    ('runtime rollover wait ignores outgoing replicas', 'drain_api.py', "            if not any(outgoing):\n                return\n", "            return\n"),
    ('runtime rollover wait ignores replica shape', 'drain_api.py', "            if any(not isinstance(replicas, list) for replicas in outgoing):", "            if False:"),
    ('runtime rollover timeout passes', 'drain_api.py', "    raise SafeFailure('Outgoing API revisions stayed live after apply. Inspect both revisions before retrying.')", "    return"),
    ('runtime inactive revisions hidden', 'drain_api.py', "'revision', 'list', '--all', *scope", "'revision', 'list', *scope"),
    ('runtime inactive target reused', 'drain_api.py', "        if not target['properties']['active']:", '        if False:'),
    ('runtime overlap replicas ignored', 'drain_api.py', ' or replicas:', ':'),
    ('runtime replica result shape ignored', 'drain_api.py', '            if not isinstance(replicas, list):', '            if False:'),
    ('runtime revision prefix unchecked', 'drain_api.py', "        or not row['name'].startswith(name + '--')\n", ''),
    ('runtime scale unchecked', 'deploy_apps.py', "            if scale.get('minReplicas') != 1 or scale.get('maxReplicas') != 1:", '            if False:'),
    ('runtime resources unchecked', 'deploy_apps.py', "            if type(resources.get('cpu')) not in (int, float) or resources.get('cpu') != 1 or resources.get('memory') != '2Gi':", '            if False:'),
    ('runtime environment unchecked', 'deploy_apps.py', "            if any(env.get(k, {}).get('value') != v for k, v in expected_env(release).items()):", '            if False:'),
    ('runtime grace unchecked', 'deploy_apps.py', "            if properties['template'].get('terminationGracePeriodSeconds') != (grace + 999) // 1000:", '            if False:'),
    ('runtime active revision unchecked', 'deploy_apps.py', "            if [r['name'] for r in active if r['properties']['active']] != [stem + '-api--' + release['release_id']]:", '            if False:'),
    ('runtime process topology unchecked', 'deploy_apps.py', "        if len(properties['template']['containers']) != 1:", '        if False:'),
    ('runtime release budgets unchecked', 'terraform_run.py', "    validate_limits(release.get('runtime_limits', {}))", '    pass'),
    ('runtime proxy mode weakened', 'runtime_limits.py', "'PROXY_MODE': 'azure'", "'PROXY_MODE': 'direct'"),
    ('runtime header compatibility skipped', 'runtime_limits.py', "or limits['HTTP_HEADERS_TIMEOUT_MS'] > limits['HTTP_BODY_TIMEOUT_MS']", 'or False'),
    ('runtime mutation compatibility skipped', 'runtime_limits.py', "or limits['MUTATION_USER_CONCURRENCY'] > limits['MUTATION_CONCURRENCY']", 'or False'),
    ('runtime pool compatibility skipped', 'runtime_limits.py', "or limits['MUTATION_CONCURRENCY'] >= limits['DB_CONNECTION_LIMIT']", 'or False'),
    ('runtime work pool compatibility skipped', 'runtime_limits.py', "or limits['IMPORT_CONCURRENCY'] + limits['REPORT_CONCURRENCY'] >= limits['DB_CONNECTION_LIMIT']", 'or False'),
    ('runtime secret pool budget accepted', 'pooler.py', "    if port == 6543 and {'connection_limit', 'pool_timeout'} & set(query):", '    if False:'),

    ('fixture exact owner version guard removed', 'cloud_smoke.py',
     "    if not re.fullmatch(r'[a-f0-9]{32}', direct_secret_version or ''):\n        raise SafeFailure('Fixture provisioning requires an exact --direct-secret-version.')\n", ''),
    ('fixture owner URL guard removed', 'cloud_smoke.py',
     "    validate_pooler(database, r['supabase_project_ref'], 5432)\n", ''),
    ('initial runtime-only name restriction removed', 'release_secrets.py',
     " or args.name != 'database-url'", ''),
    ('stray project accepted with release inputs', 'release_secrets.py',
     'if not args.inputs or args.project_ref:', 'if not args.inputs:'),
    ('owner secret URL validation removed', 'release_secrets.py',
     "        validate_pooler(value, project, 6543 if args.name == 'database-url' else 5432)",
     "        if args.name == 'database-url': validate_pooler(value, project, 6543)"),
    ('cleanup Supabase host binding removed', 'cloud_smoke.py', "target.get('supabase') != 'https://' + release['supabase_project_ref'] + '.supabase.co'", 'False'),
    ('cleanup staging mode removed', 'cloud_smoke.py', "target.get('mode') != 'staging'", 'False'),
    ('cleanup tenant count removed', 'cloud_smoke.py', 'len(tenants) != 2', 'False'),
    ('cleanup canonical UUID guard removed', 'cloud_smoke.py', 'if any(not isinstance(value, str) or not re.fullmatch(uuid_pattern, value) for value in ids):', 'if False:'),
    ('cleanup distinct tenant IDs removed', 'cloud_smoke.py', 'if len(set(identifiers)) != len(identifiers):', 'if False:'),
    ('cleanup synthetic email guard removed', 'cloud_smoke.py', "tenant['email'] != 'lp2-smoke-' + tenant['userId'] + '@tonyai.test'", 'False'),
    ('cleanup synthetic name guard removed', 'cloud_smoke.py', "tenant.get('name') != 'LP2 smoke ' + tenant['organisationId']", 'False'),
    ('cleanup in-process validation skipped', 'cloud_smoke.py', '        validate_cleanup_target(target, candidate, r)', '        pass'),

    ('foundation unattended apply allowed', 'terraform_run.py', "if action == 'approved-apply' and lane != 'application':", 'if False:'),
    ('failed plan allowed to apply', 'terraform_run.py', 'if subprocess.run(base + args, env=env, check=False).returncode:', 'if subprocess.run(base + args, env=env, check=False).returncode and False:'),
    ('cleanup journal binding removed', 'cloud_smoke.py', "if journal['candidate'] != candidate:", 'if False:'),
    ('cleanup source binding removed', 'cloud_smoke.py', "target.get('sourceSha') != candidate['source_sha']", 'False'),
    ('cleanup project binding removed', 'cloud_smoke.py', "target.get('projectRef') != release['supabase_project_ref']", 'False'),
    ('cleanup web binding removed', 'cloud_smoke.py', "target.get('web') != candidate['web_origin']", 'False'),
    ('cleanup API binding removed', 'cloud_smoke.py', "target.get('api') != candidate['api_origin'] + '/api/v1'", 'False'),
    ('created Auth ID check removed', 'cloud_smoke.py', "response_id == tenant['userId']", 'True'),
    ('created Auth email check removed', 'cloud_smoke.py', "created.get('email') == tenant['email']", 'True'),
    ('child process isolation removed', 'cloud_smoke.py', "env = {k: v for k, v in os.environ.items() if k in ('PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'PLAYWRIGHT_BROWSERS_PATH')}", 'env = dict(os.environ)'),
    ('two tenant requirement removed', 'smoke-contract.mjs', 'target.tenants.length !== 2', 'false'),
    ('local API origin check removed', 'smoke-contract.mjs', "target.api !== 'http://localhost:3001/api/v1'", 'false'),
    ('integration release gate removed', 'release_checks.py', "('ci.yml', 'e2e.yml', 'integration.yml')", "('ci.yml', 'e2e.yml')"),
    ('qa deploy runs on any branch', '.github/workflows/deploy-qa.yml', "      && github.ref == 'refs/heads/main'\n", ''),
    ('qa deploy migrates before CI passes', '.github/workflows/deploy-qa.yml', "      - name: Apply pending database migrations, then the owner privilege check\n        if: steps.ci.outputs.current == 'true'\n", "      - name: Apply pending database migrations, then the owner privilege check\n        if: steps.plan.outputs.deploy == 'true'\n"),
    ('qa deploy CI failure accepted', 'qa_autodeploy.py', "    return 'success' if latest.get('conclusion') == 'success' else 'failed'", "    return 'success'"),
    ('qa deploy CI run from another commit accepted', 'qa_autodeploy.py', "            if run.get('head_sha') == sha and run.get('event') == 'push' and run.get('head_branch') == 'main'\n", "            if True\n"),
    ('qa deploy environment removed', '.github/workflows/deploy-qa.yml', '    environment: qa\n', ''),
    ('qa deploy persists checkout token', '.github/workflows/deploy-qa.yml', '          persist-credentials: false\n', '          persist-credentials: true\n'),
    ('qa deploy ungated build', '.github/workflows/deploy-qa.yml', "      - name: Build, push and scan both images (in parallel with CI)\n        if: steps.plan.outputs.deploy == 'true'\n", '      - name: Build, push and scan both images (in parallel with CI)\n'),
    ('qa deploy main head check removed', 'qa_autodeploy.py', '    if sha != head:', '    if False:'),
    ('qa deploy owner auth policy record ignored', 'qa_autodeploy.py', '    if recorded != expected:', '    if False:'),
    ('qa deploy auth policy step removed', '.github/workflows/deploy-qa.yml', '        run: python3 infra/scripts/qa_autodeploy.py auth-policy\n', '        run: "true"\n'),
    ('auth policy digest ignores a setting', 'auth_settings.py', "    for key in ('site_url', 'uri_allow_list'):", "    for key in ('site_url', 'uri_allow_list', 'security_update_password_require_reauthentication'):"),
    ('qa deploy drift check removed', 'qa_autodeploy.py', '    if not wanted and comparable(before) != comparable(after):', '    if False:'),
    # QA deploy runs 46491743603 and 46731023348: a transient ARM read is retried, a write never.
    ('qa deploy ARM read retry removed', 'qa_autodeploy.py', 'ARM_READ_ATTEMPTS = 3\n', 'ARM_READ_ATTEMPTS = 1\n'),
    ('qa deploy ARM write retried', 'qa_autodeploy.py', "            self.call(argv + ['--output', 'none'])\n", "            self.read(argv + ['--output', 'none'])\n"),
    ('qa deploy rollback removed', 'qa_autodeploy.py', '                update(foundation, kind, before[kind], previous, rid + \'-rb\', source, read, patch, sleep, attempts)\n', ''),
    # QA deploy run 42889302849: listings are now read page by page, and each page link is validated.
    ('qa deploy listing accepts another resource as its next page', 'qa_autodeploy.py', "            or url.path.lower() != path.lower() or url.params or url.fragment", "            or url.params or url.fragment"),
    ('qa deploy listing accepts another api-version on its next page', 'qa_autodeploy.py', "            or query.get('api-version') != [API_VERSION]", "            or False"),
    ('qa deploy listing loop guard removed', 'qa_autodeploy.py', "            if link in seen:", "            if False:"),
    ('qa deploy listing page cap removed', 'qa_autodeploy.py', "            if read == MAX_LISTING_PAGES:", "            if False:"),
    ('qa deploy API drain removed', 'qa_autodeploy.py', '        drain(foundation, rid, read=read, sleep=sleep, attempts=attempts)\n', '        pass\n'),
    ('qa deploy engine download sends the default User-Agent', 'qa_autodeploy.py', "opener(Request(ENGINE_URL, headers={'User-Agent': USER_AGENT}), timeout=120)", 'opener(ENGINE_URL, timeout=120)'),
    ('qa deploy engine download failure not named', 'qa_autodeploy.py', "    except (OSError, EOFError, zlib.error):\n        raise SafeFailure('Schema-engine download failed or returned an unreadable archive.') from None\n", ''),
    ('qa deploy foreign vault accepted', 'qa_autodeploy.py', "        if not url.startswith(prefix) or not re.fullmatch(r'[a-f0-9]{32}', url[len(prefix):]):", '        if False:'),
    ('qa deploy engine checksum removed', 'qa_autodeploy.py', '    if hashlib.sha256(data).hexdigest() != ENGINE_SHA256:', '    if False:'),
    ('qa deploy rename detection removed', 'qa_autodeploy.py', "'--name-only', '--no-renames',", "'--name-only',"),
    ('qa deploy owner privilege check removed', 'qa_autodeploy.py', "    checked = runner(image, bundle, engine, adjusted, 'owner-check', env=docker_env)\n", "    checked = {}\n"),
    ('qa deploy certificate change skipped', 'qa_autodeploy.py', "IMAGE_INFRA_PREFIXES = ('infra/certs/',)", "IMAGE_INFRA_PREFIXES = ('none/',)"),
    ('qa deploy forward budget removed', 'qa_autodeploy.py', '        if clock() > deadline:', '        if False:'),
    ('qa deploy ARM target check removed', 'qa_autodeploy.py', "                or name not in (stem(self.foundation) + '-api', stem(self.foundation) + '-web')):", '                or False):'),
    ('qa deploy environment branch policy unchecked', 'qa_autodeploy.py', "    if policies.get('total_count') != 1 or rows != [('main', 'branch')]:", '    if False:'),
    ('qa deploy logs in before the head check', '.github/workflows/deploy-qa.yml', "      - if: steps.head.outputs.current == 'true'\n        uses: azure/login@", '      - uses: azure/login@'),
    ('qa deploy drains before checking the PATCH target', 'qa_autodeploy.py', "    if not all(owns(before[kind]) for kind in ('api', 'web')):", '    if False:'),
    ('qa deploy main ruleset unchecked', 'qa_autodeploy.py', '    verify_main_ruleset(repo, read)\n', ''),
    ('qa deploy rollback loses an app on a late signal', 'qa_autodeploy.py', '            except BaseException:  # a late signal', '            except Exception:  # a late signal'),
    ('qa deploy bypassable ruleset trusted', 'qa_autodeploy.py', "        if ruleset.get('enforcement') == 'active' and ruleset.get('bypass_actors') == []:", '        if True:'),
    ('qa deploy truncated rule list accepted', 'qa_autodeploy.py', '    if not isinstance(rules, list) or len(rules) >= 100:', '    if not isinstance(rules, list):'),
    ('qa deploy non-Actions status check accepted', 'qa_autodeploy.py', "                if check.get('integration_id') == GITHUB_ACTIONS_APP_ID}", '                }'),
    ('qa deploy CI job list unchecked', 'qa_autodeploy.py', '    if not set(REQUIRED_RULES) <= types or not REQUIRED_CI_JOBS <= contexts:', '    if not set(REQUIRED_RULES) <= types:'),
    ('qa deploy pooler contract removed', 'qa_autodeploy.py', '    validate_pooler(direct, project, 5432)\n', ''),
    ('qa rollback crosses a migration', 'qa_autodeploy.py', "    if fingerprint_at(live_sha, read_git)['migrations'] != candidate['migrations']:", '    if False:'),
    ('qa rollback accepts a candidate off main', 'qa_autodeploy.py', "    if run_git('merge-base', '--is-ancestor', sha, head)[0] != 0:", '    if False:'),
    ('qa rollout rolls back across a forward-only migration', 'qa_autodeploy.py', '        if crossed:\n', '        if False:\n'),
    ('qa rollback ignores a forward-only migration main carries', 'qa_autodeploy.py', '    if beyond:\n', '    if False:\n'),
    ('qa rollback provenance unchecked', 'qa_autodeploy.py', "    bind_at(candidate, {'foundation': foundation, 'release': release}, sha, read_git)\n", ''),
    ('qa rollback same-image accepts another release', 'qa_autodeploy.py', "    if mode == 'same-image' and (not same or sha != live_sha):", '    if False:'),
    ('qa inputs accepts a mixed live release', 'qa_autodeploy.py', '    if len(sources) != 1 or (same_revision and len(suffixes) != 1):', '    if False:'),
    ('qa inputs binding readable by others', 'qa_autodeploy.py', 'os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)', 'os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)'),
    ('qa inputs written without verification', 'qa_autodeploy.py', '    verifier(inputs, read=read)\n', ''),
    ('qa deploy redeploys on planning artifacts', 'qa_autodeploy.py', "'e2e/', 'openspec/', '.github/'", "'e2e/', '.github/'"),
    ('qa rollback serves a failed deploy run', 'qa_autodeploy.py', "            or run.get('status') != 'completed' or run.get('conclusion') != 'success'\n", ''),
    # Deploy Production (D-20261225-01): by hand, approved, forward only, never QA's target.
    ('deploy production without the environment', '.github/workflows/deploy-production.yml', '    environment:\n      name: production\n      url: https://app.tonyai.io\n', ''),
    ('deploy production on merge', '.github/workflows/deploy-production.yml', 'on:\n  workflow_dispatch:\n', 'on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n'),
    ('deploy production serves the input instead of the described run', '.github/workflows/deploy-production.yml', '      QA_RUN_ID: ${{ needs.prepare.outputs.run_id }}\n', '      QA_RUN_ID: ${{ inputs.qa_run_id }}\n'),
    ('deploy production auth policy step removed', '.github/workflows/deploy-production.yml', '        run: python3 infra/scripts/production_deploy.py auth-policy --qa "$RUNNER_TEMP/qa/candidate.json"\n', '        run: "true"\n'),
    ('deploy production reviewer unchecked', 'production_deploy.py', "    if len(rules) != 1 or not rules[0].get('reviewers'):", '    if False:'),
    ('deploy production accepts a QA target', 'production_deploy.py', "            or any(not re.fullmatch(r'tonyaiprod[a-z0-9]{4,14}', foundation[k]) for k in ('registry_name', 'vault_name'))):", '            or False):',
     'test_production_deploy.EnvironmentTests.test_only_the_production_target_is_accepted'),
    ('deploy production guesses after a failed QA deploy', 'production_deploy.py', "        if run.get('status') != 'completed' or run.get('conclusion') != 'success':", '        if False:',
     'test_production_deploy.ReleaseChoiceTests.test_empty_input_is_refused_when_the_history_leaves_doubt'),
    ('deploy production guesses after a QA rollback', 'production_deploy.py', "            if any(row.get('conclusion') != 'skipped' and row['run_started_at'] > run['run_started_at'] for row in rollbacks):", '            if False:',
     'test_production_deploy.ReleaseChoiceTests.test_empty_input_is_refused_when_the_history_leaves_doubt'),
    ('deploy production candidate off main accepted', 'production_deploy.py', "    if run_git('merge-base', '--is-ancestor', sha, 'HEAD')[0] != 0:", '    if False:',
     'test_production_deploy.ReleaseChoiceTests.test_candidate_must_be_mains_and_match_its_commit'),
    ('deploy production candidate provenance unchecked', 'production_deploy.py', '            or any(candidate.get(key) != value for key, value in qa.fingerprint_at(sha, read_git).items())):', '            or False):',
     'test_production_deploy.ReleaseChoiceTests.test_candidate_must_be_mains_and_match_its_commit'),
    ('deploy production auth policy record ignored', 'production_deploy.py', '    if recorded != expected:', '    if False:'),
    ('deploy production describes a step back', 'production_deploy.py', "    if run_git('merge-base', '--is-ancestor', live, sha)[0] != 0:", '    if False:',
     'test_production_deploy.ReleaseChoiceTests.test_summary_refuses_an_older_release_and_admits_an_unknown_baseline'),
    ('deploy production steps back', 'production_deploy.py', "        if run_git('merge-base', '--is-ancestor', source, candidate['source_sha'])[0] != 0:", '        if False:'),
    ('deploy production uses the QA project', 'production_deploy.py', "    if project == candidate['supabase_project_ref'] or not re.fullmatch(r'[a-z]{20}', project):", "    if not re.fullmatch(r'[a-z]{20}', project):",
     'test_production_deploy.LiveTests.test_refuses_qas_project_and_another_live_project'),
    ('deploy production ignores the live project', 'production_deploy.py', "    if qa.live_env(apps['api']).get('SUPABASE_URL', {}).get('value') != 'https://' + project + '.supabase.co':", '    if False:',
     'test_production_deploy.LiveTests.test_refuses_qas_project_and_another_live_project'),
    ('deploy production migrates with the runtime secret version', 'production_deploy.py', " or direct_version == release['database_secret_version']:", ':',
     'test_production_deploy.LiveTests.test_refuses_the_runtime_secret_version_for_migrations'),
    ('deploy production ignores contained access', 'production_deploy.py', "    if any(app['properties']['configuration'].get('ingress', {}).get('ipSecurityRestrictions') for app in apps.values()):", '    if False:',
     'test_production_deploy.LiveTests.test_refuses_restricted_access_and_unrelated_apps'),
    ('deploy production imported digest unchecked', 'production_deploy.py', "    if actual != candidate['api_digest']:", '    if False:',
     'test_production_deploy.ImageTests.test_api_is_imported_by_digest_and_verified'),
    ('deploy production web scan removed', 'production_deploy.py', "        scan(Path(work) / 'static', public, candidate['supabase_project_ref'])\n", ''),
    ('deploy production reuses the QA web image', 'production_deploy.py', " or image in (candidate['api_digest'], candidate.get('web_digest')):", ':',
     'test_production_deploy.ImageTests.test_a_reused_or_leaking_image_is_refused_and_the_container_removed'),
    ('deploy production record binding removed', 'production_deploy.py', "    if foundation['environment'] != 'production' or candidate != expected:", '    if False:'),
    ('deploy production bundle unbound', 'production_deploy.py', "    bind(inputs['foundation'], inputs['release'], candidate)\n", ''),
    ('deploy production record of another release accepted', 'production_deploy.py', "    if candidate.get('source_sha') != sha or candidate.get('api_digest') != tested['api_digest']:", '    if False:',
     'test_production_deploy.CommandTests.test_migrate_and_rollout_refuse_a_record_of_another_release'),
    ('deploy production counts a fork run', 'production_deploy.py', "                  and (run.get('head_repository') or {}).get('full_name') == qa.REPOSITORY\n", '',
     'test_production_deploy.ReleaseChoiceTests.test_a_forks_or_another_workflows_run_never_counts'),
    ('deploy production trusts a tag named main', 'production_deploy.py', "    if not mine(run.get('head_sha')):", '    if False:',
     'test_production_deploy.ReleaseChoiceTests.test_an_expired_or_foreign_record_starts_at_the_first_release_and_says_so'),
    ('deploy production serves another release than described', 'production_deploy.py', '    check_approved(tested, env)\n', '',
     'test_production_deploy.CommandTests.test_every_step_after_approval_refuses_another_release'),
    ('deploy production summary may leave changes out', 'production_deploy.py', " or run_git('merge-base', '--is-ancestor', described, live)[0] != 0:", ':',
     'test_production_deploy.LiveTests.test_refuses_a_summary_that_left_changes_out'),
    ('deploy production unknown live source rolls back', 'production_deploy.py', "            return ['(live source unknown)']", '            return []',
     'test_production_deploy.CommandTests.test_rollout_binds_the_record_and_passes_forward_only_migrations'),
    ('deploy production administrators may bypass', 'production_deploy.py', "    if environment.get('can_admins_bypass') is not False:", '    if False:',
     'test_production_deploy.EnvironmentTests.test_preflight_admits_only_the_named_approvers_and_no_bypass'),
    ('deploy production approved by anyone', 'production_deploy.py', " or (row.get('reviewer') or {}).get('login') not in APPROVERS for row", ' for row',
     'test_production_deploy.EnvironmentTests.test_preflight_admits_only_the_named_approvers_and_no_bypass'),
    ('deploy production guesses after a repeated QA run', 'production_deploy.py', "            if prefix + str(run['run_attempt']) not in published:", '            if False:',
     'test_production_deploy.ReleaseChoiceTests.test_empty_input_is_refused_when_the_history_leaves_doubt'),
    ('deploy production auth policy never compared', 'production_deploy.py', "        check_auth_policy(env.get('PRODUCTION_AUTH_POLICY_DIGEST', ''), auth_policy_at(sha))\n", '',
     'test_production_deploy.CommandTests.test_auth_policy_check_and_migrate_do_their_work'),
    ('deploy production live comparison skipped', 'production_deploy.py', "        live = check_live(foundation, tested, project, direct, rid, arm, env.get('DESCRIBED_SOURCE', ''))", '        live = sha',
     'test_production_deploy.CommandTests.test_auth_policy_check_and_migrate_do_their_work'),
    ('deploy production restore unshielded', 'production_deploy.py', '    signal.signal(signal.SIGTERM, qa.interrupted)\n', '',
     'test_production_deploy.CommandTests.test_rollout_binds_the_record_and_passes_forward_only_migrations'),
    ('deploy production steps one app back', 'production_deploy.py', "    for app in apps.values():\n        source = app['tags']['source']\n", '    for source in (live,):\n',
     'test_production_deploy.LiveTests.test_a_half_moved_production_never_steps_back'),
    ('deploy production applies unlisted migrations', 'production_deploy.py', ",\n                                          approved=pending_migrations(candidate, env.get('DESCRIBED_SOURCE', ''))", '',
     'test_production_deploy.CommandTests.test_auth_policy_check_and_migrate_do_their_work'),
    ('deploy production orders runs by number', 'production_deploy.py', "key=lambda run: (run['run_started_at'], run['run_number'])", "key=lambda run: run['run_number']",
     'test_production_deploy.ReleaseChoiceTests.test_empty_input_is_refused_when_the_history_leaves_doubt'),
    # Production settings record (D-20261225-04): its rules, the comparison with live, the rollout and the Auth command.
    ('settings record accepts a protected limit', 'production_settings.py', '    if set(record) - REQUIRED - OPTIONAL:', '    if False:'),
    ('settings record may miss a field', 'production_settings.py', '    if REQUIRED - set(record):', '    if False:',
     'test_production_settings.RecordTests.test_every_field_is_required_except_the_two_with_an_api_default'),
    ('settings record field written twice', 'production_settings.py', '    if len({key for key, _ in pairs}) != len(pairs):', '    if False:',
     'test_production_settings.RecordTests.test_a_field_written_twice_is_refused'),
    ('settings record values unchecked', 'production_settings.py', '            _validate_application(foundation, {**release, field: record[field]})\n', "            if field == 'mail': _validate_application(foundation, {**release, field: record[field]})\n"),
    ('settings record web replicas unchecked', 'production_settings.py', '                _web_replicas(record[field])\n', ''),
    ('settings record web replicas without a ceiling', 'production_settings.py', " <= MAX_WEB_REPLICAS or value['max'] < 1):", " or value['max'] < 1):",
     'test_production_settings.RecordTests.test_web_replicas_stay_in_the_range_qa_runs'),
    ('settings record sender unchecked', 'production_settings.py', '                check_mail(record[field])', '                pass'),
    ('settings record prints an unknown name', 'production_settings.py', "    return name if isinstance(name, str) and re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', name) else '(unprintable name)'", '    return name'),
    ('settings renderer drops a fixed value', 'production_settings.py', "'LOG_FORMAT': 'json', ", ''),
    ('settings renderer drops the routing switch', 'production_settings.py', '**evidence_assistant_environment(release), **plain(routing),', '**evidence_assistant_environment(release),'),
    ('settings duplicate live entry accepted', 'production_settings.py', '        found[name] = UNREADABLE if name in found else value', '        found[name] = value',
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live plain secret accepted', 'production_settings.py', "    return entry if len(entry) == 1 and set(entry) <= {'value', 'secretRef'} else UNREADABLE", "    return {'secretRef': entry['secretRef']} if entry.get('secretRef') else entry",
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live secret from another vault accepted', 'production_settings.py', "    if (item.get('value') or not url.startswith(prefix)\n", "    if (item.get('value')\n",
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live secret identity unchecked', 'production_settings.py', "            or str(item.get('identity')).lower() != _identity(foundation, kind).lower()):", '            or False):',
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live extra name ignored', 'production_settings.py', 'for name in {*one, *other} if name not in one or name not in other or one[name] != other[name])', 'for name in {*other} if name not in one or one[name] != other[name])'),
    ('settings scale not applied', 'production_settings.py', "    template['scale'] = {**(template.get('scale') or {}), 'minReplicas': state['replicas']['min'], 'maxReplicas': state['replicas']['max']}\n", ''),
    ('settings grace not applied', 'production_settings.py', "    template['terminationGracePeriodSeconds'] = state['grace']\n", ''),
    ('settings secret version not applied', 'production_settings.py', "_live_version(foundation, kind, item) for name, item in current.items()} != state['secrets']:", "None for name in ()} == state['secrets']:"),
    ('deploy production settings live comparison skipped', 'production_deploy.py', "        accepted = check_settings(foundation, project, env.get('DESCRIBED_SETTINGS', ''), arm)\n", "        accepted = {'api': {}}\n",
     'test_production_settings.CommandTests.test_check_compares_the_live_settings_with_the_described_start'),
    ('deploy production capability check skipped', 'production_deploy.py', "        check_capabilities(sha, live, accepted['api'], settings.flat(settings_at('HEAD', foundation, project)['api']))\n", '',
     'test_production_settings.CommandTests.test_check_refuses_a_capability_a_release_cannot_read'),
    ('deploy production revert past a live capability accepted', 'production_deploy.py', '(candidate, before | after,', '(candidate, after,',
     'test_production_deploy.CapabilityTests.test_a_revert_is_refused_while_the_capability_is_or_was_live'),
    ('deploy production served release unchecked for a new capability', 'production_deploy.py', '(served, after - before,', '(served, set(),',
     'test_production_deploy.CapabilityTests.test_both_releases_read_what_a_run_turns_on'),
    ('deploy production settings hand edit accepted', 'production_deploy.py', '        if not any(closest.values()):', '        if True:'),
    ('deploy production settings only the API compared', 'production_deploy.py', '        if not any(closest.values()):', "        if not closest['api']:"),
    ('deploy production settings start off main accepted', 'production_deploy.py', "    if any(not re.fullmatch(r'[a-f0-9]{40}', commit) or run_git(", "    if False and any(not re.fullmatch(r'[a-f0-9]{40}', commit) or run_git(",
     'test_production_settings.CheckTests.test_a_start_that_is_not_mains_or_a_missing_record_is_refused'),
    ('deploy production settings of a failed deploy not handed over', 'production_deploy.py', "' '.join([start, *tried])", 'start',
     'test_production_settings.CommandTests.test_prepare_renders_both_commits_and_hands_over_the_start'),
    ('deploy production settings unread deploy handed over', 'production_deploy.py', '        tried = {commit: state for commit, state in tried.items() if state}\n', '        tried = {commit: state or before for commit, state in tried.items()}\n',
     'test_production_settings.CommandTests.test_prepare_renders_both_commits_and_hands_over_the_start'),
    ('deploy production settings nobody was shown accepted', 'production_deploy.py', '    if start == UNKNOWN:\n        code, commits', '    if True:\n        code, commits'),
    ('deploy production settings between commits refused', 'production_deploy.py', '        yield state\n', '        pass\n'),
    ('deploy production start guessed without a record', 'production_deploy.py', '            sha = None\n', '            sha = run["head_sha"]\n',
     'test_production_deploy.ReleaseChoiceTests.test_an_expired_or_foreign_record_starts_at_the_first_release_and_says_so'),
    ('deploy production settings start is the release commit', 'production_deploy.py', "(sha, True, run['head_sha'])", '(sha, True, sha)',
     'test_production_settings.CommandTests.test_the_start_is_the_commit_the_last_successful_run_ran_from'),
    ('deploy production settings rendered with the caller environment', 'production_deploy.py', "env={'PATH': os.defpath},\n", 'env=dict(os.environ),\n',
     'test_production_settings.RenderAtCommitTests.test_uses_the_commits_own_scripts_without_the_callers_environment'),
    ('deploy production settings child error printed', 'production_deploy.py', "(' ' + reason if re.fullmatch(r'FAIL: [ -~]{1,300}', reason) else '')", "(' ' + reason)",
     'test_production_settings.RenderAtCommitTests.test_a_refused_record_says_why_and_other_output_is_withheld'),
    ('deploy production settings secret version shown', 'production_deploy.py', "            if name.startswith('secret '):", '            if False:'),
    ('deploy production settings cleanup release unmarked', 'production_deploy.py', "    if '1' in hold[:-1] and hold[-1] != '1':", '    if False:'),
    ('settings record grace leaves no time to restore', 'production_settings.py', "            if field == 'runtime_limits' and validate_limits(record[field])['SHUTDOWN_GRACE_MS'] > MAX_GRACE_MS:", '            if False:',
     'test_production_settings.RecordTests.test_a_grace_that_leaves_no_time_to_restore_is_refused'),
    ('settings live foreign parts accepted', 'production_settings.py', '    found.update({name: UNREADABLE for name in _foreign(app, kind, foundation)})\n', '',
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live managed identity unchecked', 'production_settings.py', "               assigned.get('type') != 'UserAssigned' or ", '               False and ',
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live init container accepted', 'production_settings.py', "(template.get('initContainers'), template", '(None, template',
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live start command accepted', 'production_settings.py', "container.get('command'),\n", 'None,\n',
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('settings live second registry accepted', 'production_settings.py', '    return [name for name, found in zip(FOREIGN, present, strict=True) if found]', "    return [name for name, found in zip(FOREIGN, present, strict=True) if found and name != 'registry']",
     'test_production_settings.LiveComparisonTests.test_every_kind_of_hand_edit_is_found_by_name'),
    ('deploy production start needs the expired record', 'production_deploy.py', "else (FIRST_RELEASE, False, run['head_sha'])", 'else (FIRST_RELEASE, False, UNKNOWN)',
     'test_production_deploy.ReleaseChoiceTests.test_an_expired_or_foreign_record_starts_at_the_first_release_and_says_so'),
    ('deploy production settings incomplete result sent', 'production_deploy.py', '        if settings.differences(settings.live(wanted, kind, foundation), settings.flat(state[kind])):', '        if False:',
     'test_production_settings.CommandTests.test_rollout_applies_this_commits_settings'),
    ('deploy production settings secret version not read back', 'qa_autodeploy.py', '    if wanted and settled(wanted) != settled(after):', "    if wanted and settled(wanted)['template'] != settled(after)['template']:"),
    ('settings size not applied', 'production_settings.py', "    container['resources'] = {**(container.get('resources') or {}), **state['size']}\n", '',
     'test_production_settings.RolloutTests.test_every_setting_moves_and_a_removed_one_goes'),
    ('settings removed entry stays live', 'production_settings.py', "    container['env'] = [{'name': name, **setting} for name, setting in state['env'].items()]", "    container['env'] = [*({'name': name, **setting} for name, setting in state['env'].items()), *(e for e in container['env'] if e['name'] not in state['env'])]",
     'test_production_settings.RolloutTests.test_every_setting_moves_and_a_removed_one_goes'),
    ('deploy production settings failed deploys ignored', 'production_deploy.py', '        if rows and rows not in seen:', '        if False:'),
    ('deploy production settings hold of a failed deploy ignored', 'production_deploy.py', 'for state in (before, *tried, after)]', 'for state in (before, after)]',
     'test_production_settings.SummaryTests.test_settings_a_failed_deploy_may_have_left_are_shown_against_this_run'),
    ('deploy production settings failed deploys before the last success listed', 'production_deploy.py', "        if run.get('conclusion') == 'success':\n            break", "        if run.get('conclusion') == 'success':\n            continue",
     'test_production_settings.CommandTests.test_deploys_that_failed_after_the_last_success_are_looked_at'),
    ('deploy production settings failed deploys not handed over', 'production_deploy.py', 'describe_settings(before, after, start, [*tried.values()])', 'describe_settings(before, after, start)',
     'test_production_settings.CommandTests.test_prepare_renders_both_commits_and_hands_over_the_start'),
    ('deploy production settings late hand edit overwritten', 'production_deploy.py', '        if settings.live(app, kind, foundation) != accepted[kind]:', '        if False:'),
    ('deploy production settings echoed empty value fails', 'qa_autodeploy.py', "        if entry.get('secretRef') and not entry.get('value'):", '        if False:',
     'test_production_settings.RolloutTests.test_what_azure_adds_to_its_answer_is_neither_drift_nor_a_failure'),
    ('deploy production settings echoed order and casing fail', 'qa_autodeploy.py', "    if configuration.get('secrets'):\n        configuration['secrets'] = sorted(", '    if False:\n        configuration["secrets"] = sorted(',
     'test_production_settings.RolloutTests.test_what_azure_adds_to_its_answer_is_neither_drift_nor_a_failure'),
    ('deploy production settings cleanup release unmarked without a start', 'production_deploy.py', ".get('value') if state else '1' for state", ".get('value') if state else None for state",
     'test_production_settings.SummaryTests.test_releasing_the_cleanup_hold_is_marked_as_deleting'),
    ('deploy production settings value breaks out of its line', 'production_deploy.py', "re.sub(r'[^ -_a-~]', '?', str(value))", 'str(value)',
     'test_production_settings.SummaryTests.test_a_value_cannot_break_out_of_its_line'),
    ('deploy production settings change called a redeploy', 'production_deploy.py', "'release' if changed else 'redeploys it')", "'release' if False else 'redeploys it')",
     'test_production_settings.SummaryTests.test_a_settings_only_run_is_a_change'),
    ('deploy production settings foundation change unwarned', 'production_deploy.py', ' and name not in RECORDED]', ' and False]',
     'test_production_settings.SummaryTests.test_only_files_the_record_does_not_cover_are_warned_about'),
    ('deploy production settings record warned as uncovered', 'production_deploy.py', ' and name not in RECORDED]', ']',
     'test_production_settings.SummaryTests.test_only_files_the_record_does_not_cover_are_warned_about'),
    ('deploy production settings not applied', 'production_deploy.py', '               desired=desired)', '               desired=None)'),
    ('deploy production settings not read back', 'qa_autodeploy.py', '    if wanted and settled(wanted) != settled(after):', '    if False:'),
    ('deploy production settings secret references never sent', 'qa_autodeploy.py', "    if wanted and wanted['properties'].get('configuration') != app['properties'].get('configuration'):", '    if False:'),
    ('deploy production settings secret references always sent', 'qa_autodeploy.py', "    if wanted and wanted['properties'].get('configuration') != app['properties'].get('configuration'):", '    if wanted:',
     'test_production_settings.RolloutTests.test_secret_references_are_sent_only_when_a_version_changes'),
    ('deploy production settings restore keeps the new secret versions', 'qa_autodeploy.py', '                                      attempts, before[kind])\n', '                                      attempts)\n'),
    ('deploy production settings restore not read back', 'qa_autodeploy.py', "                    verify(foundation, kind, before[kind], restored, previous, rid + '-rb', read, before[kind])\n", ''),
    ('deploy production settings longer grace ignored', 'qa_autodeploy.py', "        attempts = max(attempts, grace_attempts(wanted['api']))", '        pass',
     'test_production_settings.RolloutTests.test_the_longer_grace_decides_how_long_a_stop_may_take'),
    ('deploy production settings start not handed over', '.github/workflows/deploy-production.yml', '      described_settings: ${{ steps.release.outputs.described_settings }}\n', ''),
    ('Auth production public host not required', 'supabase_setup.py', "        if reconcile_only and public_web_host != HOSTS['web']:", '        if False:'),
    ('runtime ceiling of the API ignored', 'runtime_limits.py', 'MAXIMUMS.get(k, 2147483647)', '2147483647'),
    ('Auth production policy needs an empty foundation', 'supabase_setup.py', '(validate_opened_production if opened else validate_foundation)', 'validate_foundation'),
    ('Auth production setup takes an open foundation', 'supabase_setup.py', "    opened = reconcile_only and isinstance(inputs.get('config'), dict) and production_scope(inputs['config'])", "    opened = bool((inputs['config'].get('public_hosts') or {}).get('certificates'))"),
    ('Auth production certificate not required', 'deployment_policy.py', "!= ('app.tonyai.io', 'api.tonyai.io', True)", "!= ('app.tonyai.io', 'api.tonyai.io', hosts.get('certificates'))"),
    ('Auth production open foundation unchecked', 'deployment_policy.py', '    if (not reviewed_production(config) or not isinstance(hosts, dict)\n', '    if (not isinstance(hosts, dict)\n'),
    ('Auth production first setup takes a public host', 'supabase_setup.py', '        if not reconcile_only and public_web_host is not None:', '        if False:'),
    ('Auth production change not confirmed', 'supabase_setup.py', "    if input('Write the policy to production? Type yes: ').strip() != 'yes':", '    if False:'),
    ('Auth production confirmation not asked', 'supabase_setup.py', "**({'confirm': confirm_auth_change} if policy else {})", '**{}'),
    ('qa rollback candidate not bound to its run', 'qa_autodeploy.py', "    if not isinstance(candidate, dict) or candidate.get('source_sha') != sha:", '    if not isinstance(candidate, dict):'),
    ('qa rollback overlaps a deploy', '.github/workflows/rollback-qa.yml', 'concurrency:\n  group: qa-deploy\n', 'concurrency:\n  group: qa-rollback\n'),
    ('qa rollback dispatchable off main', '.github/workflows/rollback-qa.yml', "      && github.ref == 'refs/heads/main'\n", ''),
    ('monitoring readback writes to ARM', 'monitoring_readback.py', "argv = ['az', 'rest', '--method', 'get',", "argv = ['az', 'rest', '--method', 'put',"),
    ('monitoring readback accepts unrouted logs', 'monitoring_readback.py', "    check('environment log destination', destination == 'azure-monitor',", "    check('environment log destination', True,"),
    ('monitoring readback accepts any destination type', 'monitoring_readback.py', "(declared is None and shared_rows == 0 and all(table_rows.values()))", "(shared_rows == 0 and all(table_rows.values()))"),
    ('monitoring readback ignores rows in the shared table', 'monitoring_readback.py', "declared is None and shared_rows == 0 and all(", "declared is None and all("),
    ('monitoring readback passes null routing without rows', 'monitoring_readback.py', "declared is None and shared_rows == 0 and all(table_rows.values())", "declared is None and shared_rows == 0"),
    ('monitoring readback reads a partial answer as clean', 'monitoring_readback.py', "if result.get('error') or len(rows) != 1", "if len(rows) != 1"),
    ('monitoring readback reads an empty answer as clean', 'monitoring_readback.py', "if result.get('error') or len(rows) != 1 or len(rows[0]) != 1 or type(rows[0][0]) is not int:\n                return None", "if not rows:\n                return 0\n            if result.get('error') or len(rows) != 1 or len(rows[0]) != 1 or type(rows[0][0]) is not int:\n                return None"),
    ('monitoring readback misnames the shared table', 'monitoring_readback.py', "SHARED_TABLE_QUERY = 'AzureDiagnostics |", "SHARED_TABLE_QUERY = 'AzureDiagnostics | where false |"),
    ('monitoring readback ignores a stale job image', 'monitoring_readback.py', "image(job) is not None and image(job) == image(api),", "image(job) is not None,"),
    ('build provenance before registry skipped', 'build-images.sh', "python3 - <<'PYVALIDATE'\nimport os,sys\nsys.path.insert(0, 'infra/scripts')\nfrom candidate import create\ncreate(os.environ['RELEASE_SHA'], 'sha256:'+'0'*64, 'sha256:'+'0'*64)\nPYVALIDATE\n", ''),

    ('candidate provenance comparison removed', 'candidate.py',
     'if candidate != expected:', 'if False:'),
    ('synthetic cleanup metadata check removed', 'cloud_smoke.py',
     "\n                    or user.get('app_metadata', {}).get('lp2_smoke') != tenant['organisationId']", ''),
    ('application state grant escapes its container', 'bootstrap_backend.py',
     "if lane == 'application' and config['application_object_id']:", "if config['application_object_id']:"),
    ('null web secret list crashes the readback', 'deploy_apps.py',
     "configuration.get('secrets') or []", "configuration.get('secrets', [])"),
    ('deployed secret identity readback removed', 'deploy_apps.py',
     " or actual[name].get('identity') != identity", ''),
    ('Auth exact-origin and lifecycle readback removed', 'supabase_auth.py',
     '    validate_managed_auth_settings(actual, origin, public_web_host)', '    pass'),
    ('runtime URL validation skipped', 'cloud_ops.py', "    validate_pooler(data['value'], project, 6543)", '    pass'),
    ('query allowlist removed', 'pooler.py', "set(query) - {'pgbouncer', 'sslmode', 'sslaccept', 'sslcert', 'connection_limit', 'pool_timeout'}", 'False'),
    ('public download denial removed', 'cloud_ops.py', 'if public_status not in (400, 401, 403, 404):', 'if False:'),
    ('build Auth validation removed', 'check_browser_key.py', '    validate_auth_settings(settings)', '    pass'),
    ('redirect handler removed', 'cloud_ops.py', 'build_opener(NoRedirect)', 'build_opener()'),
    ('public readback check removed', 'cloud_ops.py', "actual.get('public') is not False or ", ''),
    ('migration URL validation skipped', 'hosted_migrate.py',
     '        validate_pooler(direct, project, 6543 if runtime else 5432)\n', ''),
    ('legacy migration refusal removed', 'cloud_ops.py',
     "    raise SafeFailure('Legacy Prisma CLI migration is disabled: it exposes the URL in child argv. Use reviewed hosted_migrate.py and runbook 03.')", '    return'),
    ('signed bytes comparison removed', 'cloud_ops.py',
     'if require_success(request(base + signed)) != payload:', 'if False:'),
    ('cleanup prefix emptied', 'cloud_ops.py', "{'prefixes': [path]}", "{'prefixes': []}"),
    ('database path check removed', 'pooler.py', " or parsed.path != '/postgres'", ''),
    ('error body returned', 'cloud_ops.py', "return error.code, b''", 'return error.code, error.read()'),
    ('migration project binding removed', 'cloud_ops.py', " or release['supabase_project_ref'] != project", ''),
    ('provider password placeholder normalization removed', 'runtime_urls.py',
     ".replace('[YOUR-PASSWORD]', 'placeholder')", ''),
    ('helper HEAD comparison alone removed', 'cloud_ops.py',
     "            or command(['git', 'rev-parse', 'HEAD']) != release\n", ''),
    ('migration HEAD comparison alone removed', 'cloud_ops.py',
     "command(['git', 'rev-parse', 'HEAD']) != release['source_sha']", 'False'),
    ('helper SHA guard removed', 'cloud_ops.py',
     "    if (not re.fullmatch(r'[a-f0-9]{40}', release)\n            or command(['git', 'rev-parse', 'HEAD']) != release\n            or command(['git', 'status', '--porcelain'])):", '    if False:'),
    ('exact selected version check removed', 'secure_transport.py',
     "                or (version and record['id'].rsplit('/', 1)[1] != version)\n", ''),
    ('enabled version check removed', 'secure_transport.py',
     "                or record.get('attributes', {}).get('enabled') is not True", ''),
    ('rotation project binding removed', 'release_secrets.py',
     "        validate_backend(value, project)", '        pass'),
    ('bucket size readback removed', 'cloud_ops.py', " or actual.get('file_size_limit') != limit", ''),
    ('bucket MIME readback removed', 'cloud_ops.py', "\n                or set(actual.get('allowed_mime_types') or []) != set(mime_types)", ''),
    ('owner deployer separation removed', 'foundation_contract.py', "if deployer == config['owner_object_id']:", 'if False:'),
    ('unrecorded project adoption allowed', 'supabase_project.py', "if not journal.data.get('project_pending'):", 'if False:'),
    ('unknown project creation reposted', 'supabase_project.py', "    if journal.data.get('project_pending'):", '    if False:'),
    ('bootstrap disable skipped', 'runtime_urls.py', "    vault.disable('bootstrap-db-password', saved['bootstrap_password_version'])", '    pass'),

    # LP2-04 public hosts, staged binding, Auth journal and availability readback.
    ('public host parent-domain check removed', 'public_hosts.py',
     '    if not all(is_public_host(value[kind]) for kind in KINDS):', '    if False:'),
    ('public host bound flag ignored', 'public_hosts.py',
     "    if hosts and hosts['bound']:\n        return {kind: 'https://' + hosts[kind] for kind in KINDS}", "    if hosts:\n        return {kind: 'https://' + hosts[kind] for kind in KINDS}"),
    ('custom domain stage readback removed', 'deploy_apps.py',
     "        if custom_domains(configuration['ingress'].get('customDomains')) != expected_custom_domains(foundation, group_id, stem, kind):", '        if False:'),
    ('Auth journal rebound to the public host', 'supabase_setup.py',
     "    journal = Journal(args.journal, {k: v for k, v in config.items() if k != 'public_web_host'})", '    journal = Journal(args.journal, config)'),
    ('Auth public host check removed', 'supabase_auth.py',
     '    if public_web_host is not None and not is_public_host(public_web_host):', '    if False:'),
    ('availability test URL check removed', 'monitoring_readback.py',
     "url == origins[kind] + path", 'True'),
    ('live CORS origin readback removed', 'deploy_apps.py',
     "            if env.get('WEB_ORIGIN', {}).get('value') != ','.join(web_origins(foundation)):", '            if False:'),
    ('Auth public host accepted before foundation check', 'supabase_setup.py',
     "    if public_web_host is not None and (not is_public_host(public_web_host) or public_web_host != hosts.get('web')", '    if False and (True'),
    ('availability readback ignores the opt-in', 'monitoring_readback.py',
     '    if not availability:\n        return results\n', ''),
    ('unbound stage from the shell ignored', 'public_hosts.py',
     "'bound': bound == 'true'", "'bound': True"),
    ('foundation public host validation removed', 'foundation_contract.py',
     "        validate_public_hosts({'web': hosts['web'], 'api': hosts['api'], 'bound': False})", '        pass'),

    # Production SQL ordering, transport and interruption controls.
    ('production final row proof', 'production_relational.py', 'script.extend(_equal_sql(table) for table in order)', 'pass'),
    ('production foreign keys', 'production_relational.py', '            CHECK_FKS,', ''),
    ('production catalog preflight', 'production_relational.py', 'FROM pg_temp.reviewed_catalog)', 'FROM pg_temp.initial_catalog)'),
    ('production catalog recheck', 'production_relational.py', "            _assert_sql('(' + _catalog() + ') = (SELECT evidence FROM pg_temp.initial_catalog)'),", ''),
    ('production staging empty', 'production_relational.py', "else _assert_sql(f'NOT EXISTS(SELECT FROM {table})')", "else ''"),
    ('production archive deferral', 'production_relational.py', "if col == 'archived_at' else", 'if False else'),
    ('production company tree', 'production_relational.py', 'tree ORDER BY depth;', 'tree;'),
    ('production inventory recheck', 'production_storage.py', 'first == inventory(query)', 'True',
     'test_production_failures.Failures.test_final_inventory'),
    ('production duplicate object', 'production_storage.py', 'and (bucket, path) not in result', '',
     'test_production_failures.Failures.test_duplicate_and_owner'),
    ('production object owner', 'production_storage.py', "and row['owner_id'] is None", '',
     'test_production_failures.Failures.test_duplicate_and_owner'),
    ('production download length', 'production_storage.py', "len(value) == attrs['size']", 'True',
     'test_production_failures.Failures.test_short_download'),
    ('production migration binding', 'production_capture.py', "digest(source['catalog']['migrations']) == binding['migrations_sha256']", 'True',
     'test_production_failures.Failures.test_source_revision'),
    ('production destination objects', 'production_capture.py', 'not read_index(target.query, target.objects)', 'True',
     'test_production_failures.Failures.test_target_not_empty'),
    ('production stable objects', 'production_capture.py', 'and index == again', '',
     'test_production_failures.Failures.test_changed_bytes'),
    ('production resume unexplained', 'production_transfer.py', 'and expected[k] == v and names[k]', 'and names[k]',
     'test_production_failures.Failures.test_resume_wrong_file'),
    ('production resume disappeared', 'production_transfer.py', "all(k in index or units.get(n) != 'verified' for k, n in names.items())", 'True',
     'test_production_failures.Failures.test_verified_file_disappears'),
    ('production resume row drift', 'production_transfer.py', "existing == 'pending' and len(units) == 1", 'True',
     'test_production_failures.Failures.test_resume_changed_row'),
    ('production fresh download', 'production_transfer.py', 'target.objects.transfer(key, attrs) == archive.frame(key)', 'True',
     'test_production_failures.Failures.test_changed_after_upload'),
    ('production journal readback', 'production_receipt.py', 'self.read() == state', 'True',
     'test_production_failures.Failures.test_lock_change_and_readback'),
    ('production lock state', 'production_receipt.py', 'state == (before if resume else initial)', 'True',
     'test_production_failures.Failures.test_lock_change_and_readback'),
    ('production fixture identifiers', 'production_probe.py', "and cleanup['remaining_ids'] == []", '',
     'test_production_failures.Failures.test_cleanup_evidence'),
    ('E1 proof candidate binding', 'production_evidence.py', "and proof.get('candidate') == digest(candidate)", ''),
    ('E2 proof project binding', 'production_evidence.py', "and proof.get('project_ref') == owner.ref", ''),
    ('E3 proof subject binding', 'production_evidence.py', "and proof.get('subject') == digest(subject)", ''),
    ('E4 rehearsal zero skipped', 'production_evidence.py', "and result.get('skipped') == 0", ''),
    ('E5 rehearsal log hash', 'production_evidence.py', "hashlib.sha256(raw_log).hexdigest() == result['log_sha256']", 'True'),
    ('E6 rehearsal source sha', 'production_evidence.py', "result.get('source_sha') == candidate['source']['source_sha']", 'True'),
    ('E7 rehearsal helper sha', 'production_evidence.py', "and result.get('helper_sha') == candidate['helper_sha']", ''),
    ('E8 rehearsal positive tests', 'production_evidence.py', "and result['tests'] > 0", ''),
    ('E9 probe saved target', 'production_evidence.py', "and saved['target'] == plan['target']", ''),
    ('E11 rehearsal exit code', 'production_evidence.py', "and result.get('exit_code') == 0", ''),
    ('E12 owner-check library skipped', 'production_evidence.py', "and (op != 'owner-check' or result.get('library_skipped') == 0)", ''),
    ('E13 rehearsal suite name', 'production_evidence.py', "and result.get('suite') == ('postgres' if gate == 'rehearsal' else 'gotrue')", ''),
    ('R1 qualification pin', 'production_release.py', "and digest(evidence) == owner.review['qualification_sha256']", '',
     'test_production_release_guards.Guards.test_opening_compares_identity_digest_bans_and_images'),
    ('R2 reconciled identity', 'production_release.py', "and local('reconciled')['identity'] == identity", '',
     'test_production_release_guards.Guards.test_opening_compares_identity_digest_bans_and_images'),
    ('R3 opening image digests', 'production_release.py', "all(target[k + '_digest'] == candidate[k + '_digest'] for k in KINDS)", 'True',
     'test_production_release_guards.Guards.test_opening_compares_identity_digest_bans_and_images'),
    ('R4 opening archive active', 'production_release.py', '    require_active_archive(binding)\n    # Revalidate', '    pass\n    # Revalidate',
     'test_production_release_guards.Guards.test_archive_intent_blocks_opening'),
    ('R8 availability inputs drift', 'production_release.py', "and inputs == {'config': dict(prior['config'], availability_tests=True)}", 'and True',
     'test_production_release_guards.Guards.test_availability_stage_rejects_drift_and_unverified_opening'),
    ('R10 availability opening verified', 'production_release.py', "review.get('opening_verified') is True", 'True',
     'test_production_release_guards.Guards.test_availability_stage_rejects_drift_and_unverified_opening'),
    ('R13 opening bans digest', 'production_release.py', "and local('reconciled').get('bans_sha256') == digest(state.get('original_bans'))", '',
     'test_production_release_guards.Guards.test_opening_compares_identity_digest_bans_and_images'),
    ('R14 opening verify_probe', 'production_release.py', '    additions = verify_probe(PRIVATE, owner, evidence, production_db(owner))\n', '    additions = None\n',
     'test_production_release_guards.Guards.test_fresh_readbacks_and_guarded_writer'),
    ('R15 opening verify_auth', 'production_release.py', "verify_auth(owner, evidence['origins'])", 'pass'),
    ('Q1 availability frequency', 'production_qualification.py', "and test['frequency_seconds'] == 900", ''),
    ('Q2 QA project distinct', 'production_qualification.py', "and target['qa_project'] != project_ref,", ','),
    ('Q3 recovery QA exclusion', 'production_qualification.py', "check(evidence['recovery']['qa_project'] == target['qa_project'], 'QA exclusion')", 'pass'),
    ('Q5 availability locations', 'production_qualification.py', "and set(test['locations_passed']) == LOCATIONS", ''),
    ('V5 location in group', 'production_relational.py', "r['subsidiary_id'] in groups or (\n                (company :=", 'False or (\n                (company :=',
     'test_production_relational.Relational.test_trigger_specific_refusals'),
    ('V6 exclusion closure scope', 'production_relational.py', "if r['scope'] == 'organisation' and (r['reopened_at']", "if (r['reopened_at']",
     'test_production_relational.Relational.test_trigger_specific_refusals'),
    ('V9 reconcile credentials', 'production_relational.py', "compatible_catalog(source, actual) and actual['credentials'] is False,", "compatible_catalog(source, actual),",
     'test_production_relational.Relational.test_validated_foreign_keys_and_credential_reconciliation'),
    ('V15 group in activity', 'production_relational.py', 'unreportable = groups |', 'unreportable = set() |',
     'test_production_relational.Relational.test_trigger_specific_refusals'),
    ('T1 verify index==expected', 'production_transfer.py', 'require(index == expected and observed == wanted,', 'require(observed == wanted,'),
    ('T2 verify-only proof compare', 'production_transfer.py', "require(proof == state['proof'] and receipt.read() == state, 'Changed completion evidence.')", 'pass'),
    ('T3 initial target empty', 'production_transfer.py', "require(not units and not index, 'Unexpected initial target.')", 'pass'),
    ('T4 bans unchanged', 'production_transfer.py', "require(state['original_bans'] == bans, 'Changed account restrictions.')", 'pass'),
    ('T5 verify-only units', 'production_transfer.py', "require(set(state['units']) == set(names.values()) | {'relational'}, 'Completion unit list mismatch.')", 'pass'),
    ('RC1 fresh reservation', 'production_receipt.py', "require(before is None, 'Destination already initialized or pending.')", 'pass'),
    ('RC2 If-None-Match', 'production_receipt.py', "{'x-ms-blob-type': 'BlockBlob', 'If-None-Match': '*'},", "{'x-ms-blob-type': 'BlockBlob'},"),
    ('RC3 complete all verified', 'production_receipt.py', "and all(v == 'verified' for v in state['units'].values()),", ','),
    ('S1 x-upsert false', 'production_storage.py', "'x-upsert': 'false'", "'x-upsert': 'true'"),
    ('S2 upload sha', 'production_storage.py', "and hashlib.sha256(data).hexdigest() == attrs['sha256'],\n                'Refusing", ",\n                'Refusing"),
    ('S3 bucket private', 'production_storage.py', "b['public'] is False", 'True'),
    ('C2 snapshot after cutoff', 'production_capture.py', "timestamp(binding['cutoff'])\n        <= timestamp(source['snapshot_at'])", "True or timestamp(binding['cutoff'])\n        <= timestamp(source['snapshot_at'])"),
    ('C3 manifest source digest', 'production_capture.py', "and digest(source) == manifest['source']", ''),
    ('C5 archived object hash', 'production_capture.py', "len(data) == attrs['size'] and hashlib.sha256(data).hexdigest() == attrs['sha256'],\n            'Archived", "True,\n            'Archived"),
    ('C6 capture validate_target', 'production_capture.py', 'relational.validate_target(source, read_snapshot(target.query, binding))', 'None'),
    ('C7 writers zero', 'production_capture.py', "stats['writers'] == 0 and stats['writes']", "stats['writes']"),
    ('R-38 post-import owner proof', 'production_release.py', "verify_post_import(PRIVATE, owner, candidate, local('reconciled'))", 'pass',
     'test_production_release_guards.Guards.test_post_import_check_cannot_precede_reconciliation'),
    ('R-27 audit parent order', 'production_relational.py', "edges['public.audit_log'].add('public.organisations')", 'pass',
     'test_production_relational.Relational.test_audit_trigger_predicate_and_parent_order'),

    ('F01', 'production_rehearsal.py', '        and set(version) == set(IMAGES[suite])\n', '', 'test_production_evidence.py'),
    ('F02', 'production_rehearsal.py', '        and all(isinstance(v, str) and re.fullmatch(DIGEST, v) for v in version.values()),', ',', 'test_production_evidence.py'),
    ('F04', 'production_rehearsal.py', "        len(tail) == 6\n        and tail[0] == b''", "        tail[0] == b''", 'test_production_evidence.py'),
    ('F07', 'production_rehearsal.py', "int(match[1]) == result['tests'] == len(tests)", "int(match[1]) == result['tests']", 'test_production_evidence.py'),
    ('F09', 'production_rehearsal.py', "        and candidate['project_ref'] == owner.ref\n", '', 'test_production_evidence.py'),
    ('F10', 'production_rehearsal.py', "    require(tracked and tracked == tree(source, sha), 'Rehearsal inputs differ from accepted source.')", '    pass', 'test_production_evidence.py'),
    ('F12', 'production_rehearsal.py', 'run.returncode == 0 and image_digests(suite, env) == version', 'image_digests(suite, env) == version', 'test_production_evidence.py'),
    ('F13', 'production_rehearsal.py', 'run.returncode == 0 and image_digests(suite, env) == version', 'run.returncode == 0', 'test_production_evidence.py'),
    ('F14', 'production_rehearsal.py', 'os.O_WRONLY | os.O_CREAT | os.O_EXCL', 'os.O_WRONLY | os.O_CREAT', 'test_production_evidence.py'),
    ('F20', 'production_evidence.py', "    require(digest(live) == digest(origins['public']), 'Public Auth settings differ from review.')", '    pass', 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('F21', 'production_evidence.py', '    validate_auth_settings(live, email_enabled=opened)\n', '', 'test_production_release_guards.py'),
    ('F22', 'production_evidence.py', "    require_jwks(keys, owner.journal['signing_key_id'])", '    pass', 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('F23', 'production_evidence.py', "    require(digest(keys) == digest(origins['jwks']), 'Public signing keys differ from review.')", '    pass', 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('F24', 'production_evidence.py', "all(k in managed and digest(managed[k]) == digest(v) for k, v in origins['managed'].items())", 'True', 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('F26', 'production_evidence.py', "all(k in managed for k in fields) and type(managed['hook_send_email_enabled']) is bool", 'all(k in managed for k in fields)', 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('F27', 'production_evidence.py', "if k in fields or (k.startswith(('external_', 'hook_')) and k.endswith(('_enabled', '_uri')))", 'if k in fields', 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('F28', 'production_evidence.py', "row == db_receipt(owner, candidate, op, result) and result['status'] == STATUS[op]", 'row == db_receipt(owner, candidate, op, result)', 'test_production_evidence.py'),
    ('F30', 'production_evidence.py', "        and result.get('identity') == 'postgres'\n", '', 'test_production_release_guards.Guards.test_post_import_check_cannot_precede_reconciliation'),
    ('F31', 'production_evidence.py', "db_receipt(owner, candidate, 'post-import-owner-check', result), reconciled_sha256=digest(reconciled)", "db_receipt(owner, candidate, 'post-import-owner-check', result)", 'test_production_release_guards.Guards.test_post_import_check_cannot_precede_reconciliation'),
    ('F43', 'production_release.py', '    if position and not promotion and not reduced:\n        require_stage(ORDER[position - 1], candidate)', '    if False:\n        require_stage(ORDER[position - 1], candidate)', 'test_production_release.py'),
    ('F45', 'production_release.py', "            not (PRIVATE / ('db-' + op + '.json')).exists(),", '            True,', 'test_production_release.Release.test_second_migrate'),
    ('F46', 'production_release.py', "            timestamp(receipt['completed_at']) <= timestamp(binding['dispose_by']),", '            True,', 'test_production_release_guards.Guards.test_wrong_verification_and_expired_disposal'),
    ('F47', 'production_release.py', "        and target['verification_id'] == owner.review['verification_id'],", ',', 'test_production_release_guards.Guards.test_wrong_verification_and_expired_disposal'),
    ('cutover requires owner', 'production_qualification.py', 'owner.verified is True and review.get', 'review.get', 'test_production_release_guards.Guards.test_cutover_authority'),
    ('F52', 'production_terraform.py', "            str(row.get('id')).lower() == resource_id.lower()\n            and props", '            props', 'test_production_terraform.py'),
    ('F53', 'production_terraform.py', "        or change.get('importing') is not None\n", '', 'test_production_terraform.py'),
    ('F54', 'production_terraform.py', "        or item.get('previous_address')\n", '', 'test_production_terraform.py'),
    ('F55', 'production_terraform.py', '    return clean[0] == clean[1] and values[0] != values[1]', '    return clean[0] == clean[1]', 'test_production_terraform.py'),
    ('F56', 'production_terraform.py', "            or str(row.get('id')).lower() != _resource_id(policy, name, kind).lower()\n", '', 'test_production_terraform.py'),
    ('F57', 'production_terraform.py', "        or stage not in STAGES['application' if name == 'app' else 'foundation']\n", '', 'test_production_terraform.py'),
    ('F60b', 'production_terraform.py', "        or item.get('mode') != 'managed'\n", '', 'test_production_terraform.py'),
    ('F63', 'production_relational.py', "\n        or any(\n            (r['location_id'], r['subsidiary_id']) not in sites\n            for r in tables['public.inventory_boundary_sites']\n        )", '', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F64', 'production_relational.py', "            or companies[row['subsidiary_id']]['organisation_id'] != row['organisation_id']\n            for suffix", '            for suffix', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F65', 'production_relational.py', "            memberships.get((r['user_id'], r['organisation_id'])) in ('masterkey', 'auditor')\n            or ", '            ', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F66', 'production_relational.py', "        if r['status'] == 'voided':\n            continue", '        if False:\n            continue', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F67', 'production_relational.py', "        if r['entry_party'] is None:\n            continue", '        if False:\n            continue', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F68', 'production_relational.py', "'Q' + str(1 + i // 3)", "'Q' + str(1 + i // 4)", 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F69', 'production_relational.py', "slot = (*scope, period, value, r['location_id'])", 'slot = (*scope, period, value)', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F70', 'production_relational.py', "if action == 'reprice' and type(image.get('tCo2e')) in (float, int):", "if type(image.get('tCo2e')) in (float, int):", 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F76', 'production_relational.py', "catalog['foreign_keys'] and all(valid is True", 'all(valid is True', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F77', 'production_relational.py', 'if len(terminal) == 1 and issued <= _instant(terminal[0]) <= now:', 'if True:', 'test_production_relational.Relational.test_invitation_disposition'),
    ('F78', 'production_relational.py', "            or int(r['last_month']) > int(parent['last_month'])\n", '', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F79', 'production_relational.py', '        "SET LOCAL tonyai.membership_pending = \'on\';",\n', '', 'test_production_failures.py'),
    ('F80', 'production_relational.py', '        _assert_sql("current_setting(\'session_replication_role\')=\'origin\'"),\n        _assert_sql(f\'NOT ({UNSUPPORTED} OR {CREDENTIALS})\'),', "        _assert_sql(f'NOT ({UNSUPPORTED} OR {CREDENTIALS})'),", 'test_production_failures.py'),
    ('F81', 'production_relational.py', "' IN SHARE ROW EXCLUSIVE MODE NOWAIT;'", "' IN SHARE MODE NOWAIT;'", 'test_production_failures.py'),
    ('F82', 'production_relational.py', "    edges['public.activity_records'].add('public.user_subsidiary_access')\n", '', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F82b', 'production_relational.py', "    edges['public.user_subsidiary_access'].add('public.organisation_memberships')\n", '', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('F88', 'production_receipt.py', "        and state['status'] == 'complete'\n", '', 'test_production_transport.py'),
    ('F90', 'production_receipt.py', "{'x-ms-blob-type': 'BlockBlob', 'If-Match': '*'},", "{'x-ms-blob-type': 'BlockBlob'},", 'test_production_transport.py'),
    ('QA registry observation', 'production_candidate.py', 'registry == QA_REGISTRY', 'True', 'test_production_candidate.py'),
    ('QA registry seal', 'production_candidate.py', "owner.review.get('qa_registry') == QA_REGISTRY", 'True', 'test_production_candidate.py'),
    ('QA registry promotion', 'production_build.py', 'origin == QA_REGISTRY', 'True', 'test_production_build.py'),
    ('F94', 'production_build.py', "    require(isinstance(repos, list) and all(isinstance(r, str) for r in repos), 'Invalid ACR inventory.')", '    pass', 'test_production_build.py'),
    ('F110', 'production_capture.py', "        <= timestamp(check['snapshot_at'])\n", '', 'test_production_transport.py'),
    ('F111', 'production_capture.py', '        relational.validate_storage(source, index)\n        again', '        again', 'test_production_transport.py'),
    ('F112', 'production_capture.py', "        and measurements(source['tables'], index) == manifest['scope'],", ',', 'test_production_transport.py'),
    ('F113', 'production_capture.py', "        and manifest['binding'] == binding,", ',', 'test_production_transport.py'),
    ('F115', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', '_guard_transaction(sql.replace("SELECT set_config(\'session_\'||\'replication_role\',\'replica\',true);\\n", \'\'))\n        self.owner', 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('F116', 'production_transfer.py', "line == r'\\.'", "line.strip() == r'\\.'", 'test_production_failures.Failures.test_copy_framing'),
    ('F118', 'production_transfer.py', "            require(not units, 'Missing original account restrictions.')", '            pass', 'test_production_transport.py'),
    ('F121', 'production_transfer.py', '            relational.reconcile(source, read_snapshot(target.query, binding))\n', '', 'test_production_transport.py'),
    ('F124', 'production_relational.py', "(r['organisation_id'] is None or r['organisation_id'] not in organisations) and _review_event(r)", "r['organisation_id'] not in organisations and _review_event(r)", 'test_production_relational.Relational.test_predicate_boundaries'),
    ('A14', 'apps/api/src/users/auth-admin.service.ts', "if (error || data.user?.id !== profileId) throw new AuthAdminError('auth_unavailable');", "if (error) throw new AuthAdminError('auth_unavailable');", 'test_production_api_hold.py'),
    ('A16', 'apps/api/src/users/auth-admin.service.ts', 'return instant === Date.parse(AUTH_HOLD);', 'return instant >= Date.parse(AUTH_HOLD);', 'test_production_api_hold.py'),
    ('R-47 post-run source', 'production_rehearsal.py', '        clean(source, sha)\n        raw = private_bytes(log)', '        raw = private_bytes(log)', 'test_production_evidence.py'),
    ('R-47 post-run helper', 'production_rehearsal.py', '        clean(ROOT, helper)\n        clean_infra(owner)', '        clean_infra(owner)', 'test_production_evidence.py'),
    ('R-49 post-import status', 'production_evidence.py', "result.get('status') == 'PRIVILEGES_CHECKED'", 'True', 'test_production_release_guards.Guards.test_post_import_check_cannot_precede_reconciliation'),
    ('R-49 completion', 'production_release.py', '            complete(state, identity)\n            require(', '            require(', 'test_production_release.Release.test_cli_post_import_requires_remote_proof_before_owner_check'),
    ('R-51 Unicode identifier', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', '_guard_transaction(sql.replace(\'SET U&"session\\\\005freplication_role" TO replica;\\n\', \'\'))\n        self.owner', 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-51 origin before commit', 'production_relational.py', '            _assert_sql("current_setting(\'session_replication_role\')=\'origin\'"),\n            \'COMMIT;\',', "            'COMMIT;',", 'test_production_failures.py'),
    ('R-52 drift address', 'production_terraform.py', 'or item.get(\'address\') != f\'azapi_resource.{name}["{kind}"]\'', 'or False', 'test_production_terraform.py'),
    ('R-52 drift actions', 'production_terraform.py', "or change.get('actions') != ['update']", 'or False', 'test_production_terraform.py'),
    ('R-52 drift type', 'production_terraform.py', "or item.get('type') != 'azapi_resource'", 'or False', 'test_production_terraform.py'),
    ('R-52 unknown unit state', 'production_transfer.py', "and all(status in ('pending', 'verified') for status in units.values())", 'and True', 'test_production_transport.py'),
    ('R-52 unknown unit id', 'production_transfer.py', "set(units) <= set(names.values()) | {'relational'}", 'True', 'test_production_transport.py'),
    ('R-53 held delivery', 'apps/api/src/users/invitation-delivery.service.ts', "if (await this.authAdmin.isHeld(profileId)) return { delivered: false, skipped: 'held' };", '', 'test_production_api_hold.py'),
    ('R-53 read failure', 'apps/api/src/users/invitation-delivery.service.ts', "return { delivered: false, step: 'auth', code: 'auth_unavailable' };", "return this.fail(db, generationId, 'auth', 'auth_unavailable');", 'test_production_api_hold.py'),
    ('R-55 ordinary ban', 'apps/api/src/users/auth-admin.service.ts', 'instant === Date.parse(AUTH_HOLD)', "instant >= Date.parse('2100-01-01')", 'test_production_api_hold.py'),
    ('R-57 runtime gate', 'production_transfer.py', '    destination_writers_stopped(target)\n', '', 'test_production_transport.py'),
    ('R-57 post-import sessions', 'production_release.py', '            destination_writers_stopped(production_db(owner))\n', '', 'test_production_release.Release.test_cli_post_import_requires_remote_proof_before_owner_check'),
    ('R-58 origin trigger', 'infra/tests/test_production_relational_postgres.py', "t.tgenabled IN ('O','A')", "t.tgenabled IN ('A')", 'test_production_relational.Relational.test_matrix_rejects_missing_or_ambiguous_trigger'),
    ('R-58 auth schema', 'infra/tests/test_production_relational_postgres.py', "n.nspname IN ('public','auth')", "n.nspname IN ('public')", 'test_production_relational.Relational.test_matrix_rejects_missing_or_ambiguous_trigger'),
    ('R-58 unknown test', 'infra/tests/test_production_relational_postgres.py', 'if test not in tests or not test.startswith', 'if False or not test.startswith', 'test_production_relational.Relational.test_matrix_rejects_missing_or_ambiguous_trigger'),
    ('R-58 pair equality', 'infra/tests/test_production_relational_postgres.py', 'if sorted(pairs) != sorted(names.splitlines()):', 'if False:', 'test_production_relational.Relational.test_matrix_rejects_missing_or_ambiguous_trigger'),
    ('R-59 activity_records_slot_kind', 'production_history_check.sql', ' AS activity_records_slot_kind', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-59 activity_records_single_entry', 'production_history_check.sql', ' AS activity_records_single_entry', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-59 report_datasets_guard', 'production_history_check.sql', ' AS report_datasets_guard', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-59 invalid_import_batch', 'production_history_check.sql', ' AS invalid_import_batch', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-59 guard_declaration_year', 'production_history_check.sql', ' AS guard_declaration_year', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-59 boundary_require_live_node', 'production_history_check.sql', ' AS boundary_require_live_node', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-59 inventory_boundary_sites_frozen', 'production_history_check.sql', ' AS inventory_boundary_sites_frozen', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-59 user_subsidiary_access_role_holder', 'production_history_check.sql', ' AS user_subsidiary_access_role_holder', ' AS missing', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-60 reprice missing', 'production_relational.py', "if action == 'reprice' and type(image.get('tCo2e')) in (float, int):", 'if False:', 'test_production_relational.py'),
    ('R-60 PG requirement', 'production_rehearsal.py', "'test_admission_matches_origin_restore',", "'test_incomplete',", 'test_production_evidence.py'),
    ('R-61 user site', 'production_rehearsal.py', "                    '-s',", "                    '-B',", 'test_production_evidence.py'),
    ('rehearsal extra ignored file', 'production_rehearsal.py', r"status == b'!! infra/config/hosted-production.local.json\0'", r"b'!! infra/config/hosted-production.local.json\0' in status", 'test_production_evidence.py'),
    ('rehearsal policy drift', 'production_rehearsal.py', "digest(hosted_target.production_target()) == owner.review['policy_sha256']", 'True', 'test_production_evidence.py'),
    ('rehearsal policy symlink', 'production_rehearsal.py', 'and policy.resolve() == policy', 'and True', 'test_production_evidence.py'),
    ('rehearsal post-run policy', 'production_rehearsal.py', '        clean_infra(owner)\n        clean(source, sha)', '        clean(source, sha)', 'test_production_evidence.py'),
    ('R-61 ignored infra', 'production_rehearsal.py', "'--porcelain', '--ignored', '--', 'infra'", "'--porcelain', '--', 'infra'", 'test_production_evidence.py'),
    ('R-61 isolated bytecode', 'production_rehearsal.py', "'pycache_prefix=' + cache", "'unrelated=' + cache", 'test_production_evidence.py'),
    ('R-63 unexpected hook', 'production_evidence.py', "require(managed['hook_send_email_enabled'] is False and not managed['hook_send_email_uri'],", 'require(True,', 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('R-63 unchanged Auth', 'infra/tests/test_production_gotrue.py', 'if before != after:', 'if False:', 'test_production_gotrue.py'),
    ('R-64 UAI exact set', 'production_authority.py', "names == review.get('identities', {}).get(key)", 'True', 'test_production_authority.py'),
    ('R-64 Graph SKU binding', 'production_authority.py', "observed == approval.get('skus')", 'True', 'test_production_authority.py'),
    ('R-64 PIM code allowlist', 'production_authority.py', "code in ('NotLicensed', 'AadPremiumLicenseRequired')", 'True', 'test_production_authority.py'),
    ('R-64 PIM HTTP reason', 'production_authority.py', "reason == approval.get('reason') == 'Bad Request'", "reason == approval.get('reason')", 'test_production_authority.py'),
    ('R-64 exact license error', 'production_authority.py', "and reply == {'error': {'code': code, 'message': approval['message']}}", 'and True', 'test_production_authority.py'),
    ('R-64 principal and owners', 'production_authority.py', 'credentials == expected[principal]', 'True', 'test_production_authority.py'),
    ('R-64 PIM scoped read', 'production_authority.py', "'&$filter=atScope()'", "'&$filter=unscoped()'", 'test_production_authority.py'),
    ('R-64 CLI error boundary', 'production_authority.py', "if result.returncode and any('/roleEligibilityScheduleInstances?' in arg for arg in args):", "if result.returncode:", 'test_production_authority.py'),
    ('R-65 lease id before acquire', 'production_receipt.py', 'self.persist_lease(dict(lease=lease, identity=identity, target=digest(self.url)))', 'pass', 'test_production_transport.py'),
    ('R-65 no writer proof', 'production_release.py', "        artifact(PRIVATE, owner, candidate, 'no_active_writer', lease)\n", '', 'test_production_release.Release.test_release_lease_requires_both_writer_checks'),
    ('R-65 active sessions', 'production_release.py', '        destination_writers_stopped(production_db(owner))\n        return receipt.release_recorded', '        return receipt.release_recorded', 'test_production_release.Release.test_release_lease_requires_both_writer_checks'),
    ('R-66 refresh token before apply', 'production_terraform.py', '        verify_changed_tokens(owner, observed)', '        pass', 'test_production_terraform.py'),
    ('R-66 token evidence', 'production_qualification.py', "row.get('dnsauth_txt') == row['validation_token']", 'True', 'test_production_qualification.py'),
    ('R-66 stale TXT', 'production_terraform.py', 'and answers[0][4] == \'"\' + token + \'"\'', 'and True', 'test_production_terraform.py'),
    ('R-26 logout', 'production_build.py', "['docker', 'logout', seal['registry']]", "['docker', 'version']", 'test_production_build.py'),
    ('R-44 stray permit', 'terraform_run.py', "os.path.lexists(infra / 'production-permit.json')", 'False', 'test_production_terraform.py'),
    ('R-44 stray inputs', 'terraform_run.py', "any((infra / 'terraform').glob('*/release-inputs.json'))", 'False', 'test_production_terraform.py'),
    # Round 4. Each replacement must fail a named assertion in the focused suite.
    ('R-68 reason', 'production_authority.py', "reason == approval.get('reason') == 'Bad Request'", "reason == 'Bad Request'", 'test_production_authority.py'),
    ('R-68 CLI format', 'production_authority.py', "rb'ERROR: ([A-Za-z ]+)\\((\\{[^\\r\\n]*\\})\\)\\r?\\n?'", "rb'ERROR: ([A-Za-z ]*)\\(?(\\{[^\\r\\n]*\\})\\)?\\r?\\n?'", 'test_production_authority.py'),
    ('R-68 single line', 'production_authority.py', 'match = re.fullmatch(rb', 'match = re.match(rb', 'test_production_authority.py'),
    ('R-68 exact body', 'production_authority.py', "set(payload) == {'error'}", "'error' in payload", 'test_production_authority.py'),
    ('R-68 mixed response', 'production_authority.py', 'if match and not result.stdout:', 'if match:', 'test_production_authority.py'),
    ('R-68 duplicate fields', 'production_authority.py', ', object_pairs_hook=_unique_fields', '', 'test_production_authority.py'),
    ('R-69 no digrc', 'production_terraform.py', "'HOME': home, 'PATH': os.defpath", "'HOME': '.', 'PATH': os.defpath", 'test_production_terraform.py'),
    ('R-69 dig arguments', 'production_terraform.py', "'dig',\n", "'dig', '-r',\n", 'test_production_terraform.py'),
    ('R-69 both servers', 'production_terraform.py', 'for server in servers:', 'for server in servers[:1]:', 'test_production_terraform.py'),
    ('R-69 both applications', 'production_terraform.py', "if item['name'] != 'certificate':", "if item['name'] != 'certificate' or item['index']=='api':", 'test_production_terraform.py'),
    ('R-69 dig exit', 'production_terraform.py', 'result.returncode == 0\n                and', 'True\n                and', 'test_production_terraform.py'),
    ('R-69 rcode', 'production_terraform.py', "and header[1] == 'NOERROR'", 'and True', 'test_production_terraform.py'),
    ('R-69 authoritative', 'production_terraform.py', "and 'aa' in bits", 'and True', 'test_production_terraform.py'),
    ('R-69 answer count', 'production_terraform.py', "and counts[3] == '1'", 'and True', 'test_production_terraform.py'),
    ('R-69 multiple answers', 'production_terraform.py', 'and len(answers) == 1', 'and len(answers) >= 1', 'test_production_terraform.py'),
    ('R-69 host', 'production_terraform.py', "and answers[0][0].lower() == host + '.'", 'and True', 'test_production_terraform.py'),
    ('R-79 logout after success', 'production_build.py', "    finally:\n        subprocess.run(\n            ['docker', 'logout', seal['registry']], env=env, capture_output=True, check=True, timeout=60\n        )", "    except BaseException:\n        subprocess.run(\n            ['docker', 'logout', seal['registry']], env=env, capture_output=True, check=True, timeout=60\n        )\n        raise", 'test_production_build.py'),
    ('R-79 interactive bootstrap', 'terraform_run.py', 'not sys.stdin.isatty() or ', '', 'test_production_terraform.py'),
    ('R-79 dangling permit', 'terraform_run.py', "os.path.lexists(infra / 'production-permit.json')", "(infra / 'production-permit.json').is_file()", 'test_production_terraform.py'),
    ('F42', 'production_release.py', "    require(not (PRIVATE / ('applied-' + stage + '.json')).exists(), 'Stage already recorded.')", '    pass', 'test_production_release.Release.test_stage_and_duplicates'),
    ('R-72 ignored lock vectors', 'production_rehearsal.py', "    'apps/api/src/users/production-hold.spec.ts',\n", '', 'test_production_evidence.py'),
    ('R-72 ignored inputs', 'production_rehearsal.py', "'infra', *REHEARSAL_INPUTS", "'infra'", 'test_production_evidence.py'),
    ('N02', 'production_rehearsal.py', "env = {k: os.environ[k] for k in ('PATH', 'HOME')}", 'env = dict(os.environ)', 'test_production_evidence.py'),
    ('N03', 'production_rehearsal.py', '                stdin=subprocess.DEVNULL,\n', '', 'test_production_evidence.py'),
    ('N10', 'production_rehearsal.py', "and digest(candidate) == owner.review['candidate_sha256']", 'and True', 'test_production_evidence.py'),
    ('N11', 'production_rehearsal.py', 'tracked and tracked == tree(source, sha)', 'tracked == tree(source, sha)', 'test_production_evidence.py'),
    ('N13', 'production_evidence.py', "and type(result.get('library_skipped')) is int", 'and True', 'test_production_release_guards.Guards.test_post_import_check_cannot_precede_reconciliation'),
    ('N15', 'production_evidence.py', "k.endswith(('_enabled', '_uri'))", "k.endswith('_enabled')", 'test_production_release_guards.Guards.test_auth_settings_and_nonsecret_management_projection'),
    ('R-74 idle', 'production_transfer.py', "usename='tonyai_runtime'", "usename='tonyai_runtime' AND state<>'idle'", 'test_production_transport.py'),
    ('R-74 database', 'production_transfer.py', "usename='tonyai_runtime'", "usename='tonyai_runtime' AND datname=current_database()", 'test_production_transport.py'),
    ('R-74 missing result', 'production_transfer.py', 'quiet is True', 'quiet is not False', 'test_production_transport.py'),
    ('N26', 'production_transfer.py', 'quiet is True', 'bool(quiet)', 'test_production_transport.py'),
    ('R-76 retired', 'production_history_check.sql', 'WHERE p.retired_at IS NOT NULL', 'WHERE false', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-76 periods', 'production_history_check.sql', 'count(DISTINCT entry_party)>1', 'count(DISTINCT entry_party)>2', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-76 last month', 'production_history_check.sql', ' AND b.last_month<=s.last_month', '', 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-76 auditor', 'production_history_check.sql', "m.role IN ('masterkey','auditor')", "m.role IN ('masterkey')", 'test_production_relational.Relational.test_history_flag_contract'),
    ('R-76 flag name', 'production_history_check.sql', 'AS retired_invitation_history', 'AS invitations', 'test_production_relational.Relational.test_history_flag_contract'),
    ('N41', 'production_relational.py', "            or int(r['first_month']) < int(parent['first_month'])\n", '', 'test_production_relational.Relational.test_predicate_boundaries'),
    ('N23', 'production_transfer.py', "expect('BEGIN ISOLATION LEVEL READ COMMITTED;')", 'next(lines, None)', 'test_production_failures.Failures.test_destination_only_and_begin_required'),
    ('N24', 'production_transfer.py', 'require(self.destination, _REFUSAL)', 'pass', 'test_production_failures.Failures.test_destination_only_and_begin_required'),
    ('N22', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace(' ALTER ROLE postgres SET work_mem TO DEFAULT;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-77 trigger', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace(' ALTER TABLE history DISABLE TRIGGER ALL;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-77 drop', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace(' DROP TRIGGER protected ON history;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-77 session', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace(' SET SESSION AUTHORIZATION postgres;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-77 reset', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace(' RESET ALL;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-77 execute', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', '_guard_transaction(sql.replace(" DO $test$ BEGIN\\n EXECUTE \'SELECT 1\'; END $test$;\\n", \'\'))\n        self.owner', 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-77 COPY payload', 'production_transfer.py', 'cells = line.split', "require('EXECUTE' not in line, _REFUSAL)\n            cells = line.split", 'test_production_failures.Failures.test_generated_restore_through_guard'),
    ('N19', 'production_release.py', "reconciled['identity'] == identity\n                and reconciled['proof']", "reconciled['proof']", 'test_production_release.Release.test_cli_post_import_requires_remote_proof_before_owner_check'),
    ('N20', 'production_release.py', "and reconciled['bans_sha256'] == digest(state['original_bans'])", 'and True', 'test_production_release.Release.test_cli_post_import_requires_remote_proof_before_owner_check'),
    ('N21', 'production_release.py', "        require(not (PRIVATE / 'applied-open.json').exists(), 'Transfer window closed.')", '        pass', 'test_production_release.Release.test_release_lease_requires_both_writer_checks'),
    ('N30', 'production_receipt.py', "state and state.get('identity') == identity and state.get('status') in ('started', 'complete')", "state and state.get('status') in ('started', 'complete')", 'test_production_transport.py'),
    ('N31', 'production_receipt.py', "and record.get('target') == digest(self.url)", 'and True', 'test_production_transport.py'),
    ('N32', 'production_receipt.py', 'self.recorded(identity, digest(record)) == record', 'True', 'test_production_transport.py'),
    ('N33', 'production_receipt.py', "and state.get('status') in ('started', 'complete')", 'and True', 'test_production_transport.py'),
    ('F32', 'production_evidence.py', "and digest(inventory) == probe['inventory_sha256'] == probe['cleanup']['removed_inventory_sha256']", "and probe['inventory_sha256'] == probe['cleanup']['removed_inventory_sha256']", 'test_production_failures.Failures.test_cleanup_evidence'),
    ('R-79 cleanup digest', 'production_evidence.py', " == probe['cleanup']['removed_inventory_sha256']", '', 'test_production_failures.Failures.test_cleanup_evidence'),
    ('F106', 'production_capture.py', ' and not any(archive.directory.iterdir())', '', 'test_production_transfer.Transfer.test_auth_change_stops_cutoff'),
    ('R-79 archive binding', 'production_capture.py', 'archive.binding == digest(binding) and not any(archive.directory.iterdir())', 'not any(archive.directory.iterdir())', 'test_production_transfer.Transfer.test_auth_change_stops_cutoff'),
    ('R-82 exact bytes', 'production_transfer.py', 'self._psql(sql, True)', 'self._psql(sql+" ", True)', 'test_production_failures.Failures.test_generated_restore_through_guard'),
    ('R-82 digest', 'production_transfer.py', "transaction', digest(sql)", "transaction', digest(sql.strip())", 'test_production_failures.Failures.test_generated_restore_through_guard'),
    ('R-82 EMPTY_STORES', 'production_transfer.py', "_reviewed(relational.EMPTY_STORES, [_STORAGE, _AUTH],\n                  '2c45040865f0e310291399cc692f135cd19b9aa2fbf9bbc726f4a92e29ef9ddd')", 'pass', 'test_production_failures.Failures.test_dynamic_context'),
    ('R-82 CHECK_FKS', 'production_transfer.py', "_reviewed(relational.CHECK_FKS, [_FK],\n                  '4e04efce2743e1b0dfbe73bbeb30d7a03c7c890ad805841a8c85641b83712115')", 'pass', 'test_production_failures.Failures.test_dynamic_context'),
    ('R-82 width', 'production_transfer.py', 'len(cells) == width', 'True', 'test_production_failures.Failures.test_copy_framing'),
    ('R-82 escape', 'production_transfer.py', "cell == r'\\N'", 'True', 'test_production_failures.Failures.test_copy_framing'),
    ('R-82 catalog count', 'production_transfer.py', 'copy_rows(1) == 1', 'copy_rows(1) >= 1', 'test_production_failures.Failures.test_copy_framing'),
    ('R-82 carriage', 'production_transfer.py', "'\\r' not in sql and ", '', 'test_production_failures.Failures.test_copy_framing'),
    ('R-82 header', 'production_transfer.py', 'expect(header)', 'next(lines, None)', 'test_production_failures.Failures.test_copy_framing'),
    ('R-82 restart', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace('COMMIT; BEGIN;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-82 function', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace('CREATE OR REPLACE FUNCTION f() RETURNS void LANGUAGE SQL AS $$ SELECT 1 $$;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-82 comments', 'production_transfer.py', '_guard_transaction(sql)\n        self.owner', "_guard_transaction(sql.replace('ALTER/**/ROLE postgres RESET ALL;\\n', ''))\n        self.owner", 'test_production_failures.Failures.test_restore_refuses_replica_setting'),
    ('R-82 end', 'production_transfer.py', "expect('COMMIT;')", 'next(lines, None)', 'test_production_failures.Failures.test_destination_only_and_begin_required'),
    ('R-82 tail', 'production_transfer.py', "list(lines) == ['']", 'True', 'test_production_failures.Failures.test_destination_only_and_begin_required'),
    ('R-83 staging', 'terraform_run.py', "and backend['resource_group'] == 'tonyai-prod-tfstate' and action", 'and action', 'test_production_terraform.py'),
    ('R-85 bootstrap hash', 'terraform_run.py', 'or checksum != hashlib.sha256(plan.read_bytes()).digest()', 'or False', 'test_production_terraform.py'),
    ('R-85 decline', 'terraform_run.py', "!= 'yes'\n                    or checksum", "== 'never'\n                    or checksum", 'test_production_terraform.py'),
    ('R-85 replan', 'terraform_run.py', "'-lock-timeout=60s', str(plan)]", "'-lock-timeout=60s', '-var-file=' + str(inputs_path)]", 'test_production_terraform.py'),
    ('R-84 login', 'production_build.py', '        env=env,\n        capture_output=True,', '        capture_output=True,', 'test_production_build.py'),
    ('R-84 build', 'production_build.py', 'env={**env, **public}', 'env=env', 'test_production_build.py'),
    ('R-84 logout', 'production_build.py', "seal['registry']], env=env,", "seal['registry']],", 'test_production_build.py'),
    ('R-84 pull', 'production_build.py', "['docker', *args], env=env,", "['docker', *args], env=None if args[0] == 'pull' else env,", 'test_production_build.py'),
    ('R-84 image', 'production_build.py', "['docker', *args], env=env,", "['docker', *args], env=None if args[0] == 'image' else env,", 'test_production_build.py'),
    ('R-84 create', 'production_build.py', "['docker', *args], env=env,", "['docker', *args], env=None if args[0] == 'create' else env,", 'test_production_build.py'),
    ('R-84 cp', 'production_build.py', "['docker', *args], env=env,", "['docker', *args], env=None if args[0] == 'cp' else env,", 'test_production_build.py'),
    ('R-84 rm', 'production_build.py', "['docker', *args], env=env,", "['docker', *args], env=None if args[0] == 'rm' else env,", 'test_production_build.py'),
    ('R-84 cleanup failure', 'production_build.py', 'check=True, timeout=60\n        )', 'check=False, timeout=60\n        )', 'test_production_build.py'),
    ('R-84 API', 'production_build.py', "if kind == 'api':", 'if False:', 'test_production_build.py'),
    ('R-84 redirected', 'production_build.py', "['docker', 'logout', seal['registry']]", "['docker', 'logout', 'other']", 'test_production_build.py'),
    ('R-85 questions', 'production_terraform.py', "and counts[2] == '1'", 'and True', 'test_production_terraform.py'),
    ('R-85 qr', 'production_terraform.py', "and 'qr' in bits", 'and True', 'test_production_terraform.py'),
    ('R-85 tc', 'production_terraform.py', "and 'tc' not in bits", 'and True', 'test_production_terraform.py'),
    ('R-85 headers', 'production_terraform.py', 'and len(headers) == 1', 'and True', 'test_production_terraform.py'),
    ('R-85 flags', 'production_terraform.py', 'and len(flags) == 1', 'and True', 'test_production_terraform.py'),
    ('R-85 class', 'production_terraform.py', "and answers[0][2] == 'IN'", 'and True', 'test_production_terraform.py'),
    ('R-85 type', 'production_terraform.py', "and answers[0][3] == 'TXT'", 'and True', 'test_production_terraform.py'),
    ('R-85 ttl', 'production_terraform.py', "and re.fullmatch('[0-9]+', answers[0][1])", 'and True', 'test_production_terraform.py'),
    ('R-85 fields', 'production_terraform.py', 'and len(answers[0]) == 5', 'and True', 'test_production_terraform.py'),
    ('R-85 final authority', 'production_terraform.py', 'for server in servers:', "for server in (servers[:-1] if item['index'] == 'api' else servers):", 'test_production_terraform.py'),
    ('R-85 timeout', 'production_terraform.py', 'timeout=10,\n                        check=False,', 'check=False,', 'test_production_terraform.py'),
    ('R-85 disclosure', 'production_terraform.py', "raise SafeFailure('Authoritative _dnsauth TXT lookup timed out.') from None", 'raise', 'test_production_terraform.py'),
    ('R-85 environment', 'production_terraform.py', "'LC_ALL': 'C'", "'LC_ALL': 'C', 'EXTRA': 'ambient'", 'test_production_terraform.py'),
    ('R-85 cleanup', 'production_terraform.py', 'with tempfile.TemporaryDirectory() as home:', "with __import__('contextlib').nullcontext(tempfile.mkdtemp()) as home:", 'test_production_terraform.py'),
    ('R-85 approval', 'production_terraform.py', "owner.confirm('read fresh authoritative TXT", "lambda: owner.confirm('read fresh authoritative TXT", 'test_production_terraform.py'),
    ('3.6 reference factor_releases', 'production_relational.py', '_bag(rows) != _bag(tables[table])', "table != 'public.factor_releases' and _bag(rows) != _bag(tables[table])", 'test_production_relational.ConnectedHistory.test_reference_baselines'),
    ('3.6 reference factor_release_events', 'production_relational.py', '_bag(rows) != _bag(tables[table])', "table != 'public.factor_release_events' and _bag(rows) != _bag(tables[table])", 'test_production_relational.ConnectedHistory.test_reference_baselines'),
    ('3.6 reference factor_parameters', 'production_relational.py', '_bag(rows) != _bag(tables[table])', "table != 'public.factor_parameters' and _bag(rows) != _bag(tables[table])", 'test_production_relational.ConnectedHistory.test_reference_baselines'),
    ('3.6 reference unit_conversions', 'production_relational.py', '_bag(rows) != _bag(tables[table])', "table != 'public.unit_conversions' and _bag(rows) != _bag(tables[table])", 'test_production_relational.ConnectedHistory.test_reference_baselines'),
    ('3.6 reference emission_factors', 'production_relational.py', '_bag(rows) != _bag(tables[table])', "table != 'public.emission_factors' and _bag(rows) != _bag(tables[table])", 'test_production_relational.ConnectedHistory.test_reference_baselines'),
    ('3.6 reference invitations', 'production_relational.py', '_bag(rows) != _bag(tables[table])', "table != 'public.invitations' and _bag(rows) != _bag(tables[table])", 'test_production_relational.ConnectedHistory.test_reference_baselines'),
    ('3.6 reference reviewed_notices', 'production_relational.py', '_bag(rows) != _bag(tables[table])', "table != 'public.reviewed_notices' and _bag(rows) != _bag(tables[table])", 'test_production_relational.Relational.test_baseline_and_catalog_drift'),
    ('3.6 multiplicity', 'production_relational.py', '_bag(rows) != _bag(tables[table])', 'set(_bag(rows)) != set(_bag(tables[table]))', 'test_production_relational.ConnectedHistory.test_reference_baselines'),
    ('3.6 freeze', 'production_relational.py', "r['frozen_at'] is not None and (not r['reporting_year']", "False and (not r['reporting_year']", 'test_production_relational.py'),
    ('3.6 report_datasets', 'production_relational.py', 'for r in datasets.values()', 'for r in []', 'test_production_relational.py'),
    ('3.6 report_issuances', 'production_relational.py', "for r in tables['public.report_issuances']", 'for r in []', 'test_production_relational.py'),
    ('3.6 fidelity id', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'id'))", 'test_production_relational.py'),
    ('3.6 fidelity frozen_at', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'frozen_at'))", 'test_production_relational.py'),
    ('3.6 fidelity decided_at', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'decided_at'))", 'test_production_relational.py'),
    ('3.6 fidelity location_name', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'location_name'))", 'test_production_relational.py'),
    ('3.6 fidelity subsidiary_name', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'subsidiary_name'))", 'test_production_relational.py'),
    ('3.6 fidelity source_boundary_id', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'source_boundary_id'))", 'test_production_relational.py'),
    ('3.6 fidelity applicability', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'applicability'))", 'test_production_relational.py'),
    ('3.6 fidelity boundary_id', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'boundary_id'))", 'test_production_relational.py'),
    ('3.6 fidelity content', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'content'))", 'test_production_relational.py'),
    ('3.6 fidelity issued_at', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'issued_at'))", 'test_production_relational.py'),
    ('3.6 fidelity dataset_id', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'dataset_id'))", 'test_production_relational.py'),
    ('3.6 fidelity entity_id', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'entity_id'))", 'test_production_relational.py'),
    ('3.6 bytes', 'production_relational.py', "not row['sha256'] or item['sha256'] == row['sha256']", 'True', 'test_production_transfer.Transfer.test_report_bytes'),
    ('3.7 expiry', 'production_relational.py', 'expiry > now', 'expiry >= now', 'test_production_relational.Relational.test_invitation_disposition'),
    ('3.7 legacy', 'production_relational.py', "state = 'legacy'", "state = 'unexpired'", 'test_production_relational.py'),
    ('3.7 terminal', 'production_relational.py', 'len(terminal) == 1', 'len(terminal) >= 1', 'test_production_relational.Relational.test_invitation_disposition'),
    ('3.7 closed time', 'production_relational.py', '_instant(terminal[0]) <= now', '_instant(terminal[0])', 'test_production_relational.Relational.test_invitation_disposition'),
    ('3.7 key', 'production_relational.py', "if row['open_key'] !=", "if False and row['open_key'] !=", 'test_production_relational.Relational.test_invitation_disposition'),
    ('3.7 contradiction', 'production_relational.py', 'if terminal or not', 'if not', 'test_production_relational.Relational.test_invitation_disposition'),
    ('3.7 expiry evidence', 'production_relational.py', 'expiry <= issued', 'expiry < issued', 'test_production_relational.Relational.test_invitation_disposition'),
    ('V7 outstanding invitation open_key', 'production_relational.py', "if row['open_key'] is None:", 'if True:', 'test_production_relational.py'),
    ('3.7 grace', 'production_relational.py', 'now - created <=', 'now - created <', 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 lease', 'production_relational.py', "_instant(row['claimed_until']) >= now", "_instant(row['claimed_until']) > now", 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 precedence', 'production_relational.py', "_instant(row['claimed_until']) >= now", "due <= now and _instant(row['claimed_until']) >= now", 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 due', 'production_relational.py', 'if due <= now else', 'if due < now else', 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 initial', 'production_relational.py', "phase = 'initial'", "phase = 'retry'", 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 malformed', 'production_relational.py', "r'0|[1-9][0-9]*'", "r'-?[0-9]+'", 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 upload attempts', 'production_relational.py', "if attempts != '0' or row", 'if row', 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 delete lease', 'production_relational.py', "        if attempts == '0':", '        if False:', 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 kind', 'production_relational.py', "if row['kind'] != 'delete':", 'if False:', 'test_production_relational.Relational.test_intent_disposition'),
    ('3.7 invitations', 'production_relational.py', '    if invitations:', '    if False:', 'test_production_relational.py'),
    ('3.7 storage', 'production_relational.py', '    if storage:', '    if False:', 'test_production_relational.py'),
    ('3.7 count', 'production_relational.py', 'counts[category] += 1', 'counts[category] += 2', 'test_production_relational.py'),
    ('3.7 disclosure', 'production_relational.py', "' | '.join(refusals)", "' | '.join(refusals) + str(tables)", 'test_production_relational.py'),
    ('3.7 imports', 'production_relational.py', "r['source'] == 'bulk' and r['state']", "r['state']", 'test_production_relational.Relational.test_mixed_pending'),
    ('3.7 second read', 'production_capture.py', 'check = read_snapshot(qa.query, binding)', 'check = source', 'test_production_transfer.py'),
    ('3.7 archive', 'production_capture.py', '    relational.validate_source(source)\n', '', 'test_production_transfer.Transfer.test_pending_archive'),
    ('3.7 first read', 'production_relational.py', '    validate_source(snapshot)\n    return snapshot', '    return snapshot', 'test_production_transfer.Transfer.test_pending_capture_reads'),
    ('R-85 response order', 'production_terraform.py', 'and lines.index(headers[0]) < lines.index(flags[0]) < lines.index(records[0])', 'and True', 'test_production_terraform.py'),
    ('R-82 template pin', 'production_transfer.py', 'digest([before, after, tables, manifest, install]) ==', 'True or digest([before, after, tables, manifest, install]) ==', 'test_production_failures.Failures.test_changed_procedural_guard'),
    ('X1 lock coverage', 'production_transfer.py', 'require(sorted(order) == sorted(tables), _REFUSAL)', 'pass', 'test_production_failures.Failures.test_restore_lock'),
    ('X2 COPY NUL', 'production_transfer.py', r" and '\x00' not in sql", '', 'test_production_failures.Failures.test_copy_framing'),
    ('cutover operation', 'production_qualification.py', "and review.get('approved_operation') == operation", '', 'test_production_release_guards.Guards.test_cutover_authority'),
    ('cutover candidate', 'production_qualification.py', "and review.get('candidate_sha256') == digest(candidate)", '', 'test_production_release_guards.Guards.test_cutover_authority'),
    ('cutover restriction', 'production_qualification.py', "and review.get('access_closed') is True", '', 'test_production_release_guards.Guards.test_cutover_authority'),
    ('legacy activation', 'production_qualification.py', "and 'activation_sha256' not in review", '', 'test_production_release_guards.Guards.test_cutover_authority'),
    ('cutover target', 'production_qualification.py', "review.get('project_ref') == owner.journal.get('project_ref') == owner.ref", 'True', 'test_production_release_guards.Guards.test_cutover_authority'),
    ('R9 transfer after open', 'production_release.py', "    require(not (PRIVATE / 'applied-open.json').exists(), 'Transfer window closed.')\n    preflight", '    preflight', 'test_production_release_guards.Guards.test_no_transfer_after_open'),
    ('R-79 monitored', 'production_release.py', "        require_stage('monitored', candidate)\n", '        pass\n', 'test_production_release_guards.Guards.test_no_transfer_without_monitored_receipt'),
    ('verifier readback', 'production_relational.py', 'tuple(sorted(row.items()))', "tuple(sorted((k,v) for k,v in row.items() if k != 'encrypted_password'))", 'test_production_relational.py'),
    ('legacy sentinel', 'production_relational.py', "_instant('9999-12-31 00:00:00+00')", "_instant('9999-12-30 00:00:00+00')", 'test_production_relational.Relational.test_verifier_and_restrictions'),
    ('snapshot version', 'production_relational.py', "snapshot.get('format') == FORMAT", "True", 'test_production_relational.Relational.test_verifier_and_restrictions'),
    ('receipt version', 'production_receipt.py', "and identity.get('format') == FORMAT", '', 'test_production_transfer.Transfer.test_end_to_end'),
    ('history installer', 'production_relational.py', 'script.append(INSTALL)', 'pass', 'test_production_relational.Relational.test_verifier_and_restrictions'),
    ('live ready pair', 'production_release.py', " == props['latestReadyRevisionName'] == revision", " == revision", 'test_production_release.py'),
    ('promotion ledger', 'production_release.py', "ledger == [dict(m, finished=True) for m in expected]", 'True', 'test_production_release.Release.test_later_promotion_without_archive'),
    ('promotion review', 'production_release.py', "and review.get('migration_chain_sha256') == digest(source['migrations'])", '', 'test_production_release.Release.test_later_promotion_without_archive'),
    ('retryable mail', 'production_relational.py', "r['status'] != 'sent' or not r['sent_at']", "False", 'test_production_transfer.Transfer.test_notices_require_final_delivery'),
    ('X3 lock mode and wait', 'production_transfer.py', 'IN SHARE ROW EXCLUSIVE MODE NOWAIT;', 'IN (?:SHARE ROW EXCLUSIVE|ACCESS SHARE) MODE(?: NOWAIT)?;', 'test_production_failures.Failures.test_restore_lock'),
    ('X4 COPY dot escape', 'production_transfer.py', r'\\(?![\\tnr])', r'\\(?![\\tnr.])', 'test_production_failures.Failures.test_copy_framing'),
    ('X8 snapshot precision', 'production_relational.py', 'classify(row, _instant(snapshot_at))', 'classify(row, _instant(snapshot_at).replace(microsecond=0))', 'test_production_relational.py'),
    ('X9 leased upload', 'production_relational.py', "if attempts != '0' or row['claimed_until'] is not None:", "if attempts != '0':", 'test_production_relational.Relational.test_intent_disposition'),
    ('X10 future issuance', 'production_relational.py', "    if issued > now:\n        return 'unclassified'\n", '', 'test_production_relational.Relational.test_invitation_disposition'),
    ('SHA-only verify_copy', 'production_transfer.py', 'index == expected and observed == wanted',
     "{k: v['sha256'] for k, v in index.items()} == {k: v['sha256'] for k, v in expected.items()}",
     'test_production_relational.ConnectedHistory.test_independent_readback'),
    ('X11 premature retry', 'production_relational.py', 'created > now or due < created or', 'created > now or', 'test_production_relational.Relational.test_intent_disposition'),
]


# Each mutant of the offline mail-suppression evidence must fail its own assertion with no skips or errors.
SUPPRESSION = [
    ('suite omission', 'production_rehearsal.py', "'test_local_gotrue', ", "'test_changed', ",
     'evidence.Evidence.test_gotrue_transcript'),
]

for label, original, mutant in [
    ('mediated denial', "self.assertTrue(result['mediated'],", "self.assertTrue(True,"),
    ('partial SMTP', "'' if self.suppress_direct_mail else 'CM'", "'' if self.suppress_direct_mail else attempts()[len(before):]"),
    ('selective error', "response.get('msg') == 'Direct provider mail disabled'", 'True'),
    ('discard mutation', 'previous[table] != current[table]', 'True'),
    ('verification access', "'access_token' in verified", 'False'),
    ('hook failure', "(500, 'unexpected_failure', message)", "(500, 'unexpected_failure', body.get('msg'))"),
]:
    SUPPRESSION.append((label, 'test_production_gotrue.py', original, mutant,
                        'gotrue_assertions.Assertions.test_provider_assertions'))


# Pin each kill to a refusal message, a specific assertion or a named subtest.
EXPECTED_FAILURE = {
    'suite omission': 'GoTrue transcript inventory',
    'mediated denial': 'Mediated denial varies by identity', 'partial SMTP': "mode='unprotected'",
    'selective error': "mode='deny'", 'discard mutation': "mode='discard'",
    'verification access': "mode='verification'", 'hook failure': "mode='faults'",
}

for label, filename, original, mutant, expected in [
    ('client tag', 'production_rehearsal.py', 'node:22.23.3-bookworm-slim', 'node:22.23.4-bookworm-slim',
     'GoTrue image mismatch'),
    ('configuration suite omission', 'production_rehearsal.py',
     ", 'test_restricted_provider'", '', 'GoTrue method mismatch'),
]:
    SUPPRESSION.append((label, filename, original, mutant, 'evidence.Evidence.test_gotrue_inventory'))
    EXPECTED_FAILURE[label] = expected


SUPPRESSION.append(('postgres tag', 'production_rehearsal.py', "'postgres:17'", "'postgres:17.1'",
                    'evidence.Evidence.test_gotrue_inventory'))
EXPECTED_FAILURE['postgres tag'] = 'GoTrue image mismatch'

for label, original, mutant, marker in [
    ('unchanged hook action', '''jsonb_set(event, '{email_data,email_action_type}', '"unexpected"'::jsonb)''',
     'event', 'Missing unexpected action injection'),
    ('disabled flag', "'no_direct_mail', enabled=False", "'no_direct_mail', enabled=True",
     'Configuration target inventory'),
    ('skip final control', ", ('control', 9997)", '', 'Configuration route inventory'),
    ('disabled partial send', "before + ('CM' if sent else '')", "attempts() if name == 'disabled' else before + ('CM' if sent else '')",
     "configuration='partial'"),
    ('misdirected denial', "body.get('msg') == reason", "(name == 'misdirected' or body.get('msg') == reason)",
     "configuration='misdirected'"),
    ('unexpected denial', "body.get('msg') == reason", "(name == 'unexpected' or body.get('msg') == reason)",
     "configuration='unexpected'"),
    ('unexpected resend', "body.get('msg') == 'Missing one of these types: signup, email_change, sms, phone_change'",
     'True', "configuration='invalid'"),
    ('fallback failure', "body.get('message') == 'synthetic failure'", 'True', "configuration='failure'"),
    ('fallback delivery', "before + ('CM' if sent else '')", "attempts() if name == 'fallback' else before + ('CM' if sent else '')",
     "configuration='fallback'"),
    ('drift mutation', 'current[table] != previous[table]', 'True', "configuration='drift'"),
    ('configuration refresh', " or 'refresh_token' in body", '', "configuration='credential'"),
]:
    SUPPRESSION.append((label, 'test_production_gotrue.py', original, mutant,
                        'gotrue_assertions.Assertions.test_hook_configuration_assertions'))
    EXPECTED_FAILURE[label] = marker


def expected_failure(stderr, test, marker):
    # Only inspect the failing subtest label and assertion text. Source lines in
    # tracebacks can contain an expected string even on an unrelated failure.
    for block in stderr.split('\nFAIL: ')[1:]:
        header, _, detail = block.partition('\n')
        if not header.startswith(test.split('.')[-1] + ' (' + test + ')'):
            continue
        assertion = detail.partition('\nAssertionError: ')[2].partition('\n----------------------------------------------------------------------')[0]
        if assertion and (marker in header or marker in assertion):
            return True
    return False


def suppression_checks():
    for label, filename, original, mutant, case in SUPPRESSION:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for folder in ('tests', 'scripts'):
                (root / folder).mkdir()
                for file in (INFRA / folder).glob('*.py'):
                    shutil.copyfile(file, root / folder / file.name)
            (root / "config").mkdir()
            for config in ("runtime-limits.json", "deployment-policy.json", "hosted-production.example.json", "hosted-qa-exception.json", "public-hosts.json"):
                shutil.copyfile(INFRA / "config" / config, root / "config" / config)
            shutil.copyfile(INFRA / "scripts/production_relational_fields.json", root / "scripts/production_relational_fields.json")
            path = root / ('tests' if filename.startswith('test_') else 'scripts') / filename
            source = path.read_text()
            if source.count(original) != 1 or original == mutant:
                sys.exit('INVALID anchor: ' + label)
            test = 'test_production_' + case
            for control in (True, False):
                if not control:
                    changed = source.replace(original, mutant)
                    ast.parse(changed)
                    path.write_text(changed)
                run = subprocess.run(
                    [sys.executable, '-B', '-m', 'unittest', test], cwd=root / 'tests',
                    capture_output=True, text=True, timeout=30,
                )
                if control:
                    if run.returncode or not run.stderr.strip().endswith('OK'):
                        sys.exit('INVALID baseline: ' + label + '\n' + run.stderr)
                elif (run.returncode != 1 or 'FAIL: ' + case.split('.')[-1] + ' ' not in run.stderr
                      or not expected_failure(run.stderr, test, EXPECTED_FAILURE[label])
                      or 'FAILED (failures=' not in run.stderr
                      or 'errors=' in run.stderr or 'skipped=' in run.stderr):
                    sys.exit('INVALID kill: ' + label + '\n' + run.stderr)
            print('KILLED:', label, test, flush=True)


# Use the same selection in fresh interpreters on both sides of the edit. Do not
# cache the control's bytecode: a mutation can preserve file size and timestamp.
COPY_RUNNER = """import json, sys, unittest
directory, selector = sys.argv[1:]
loader = unittest.TestLoader()
if selector.endswith('.py'):
    suite = loader.discover(directory, pattern=selector)
else:
    sys.path.insert(0, directory)
    suite = loader.loadTestsFromName(selector)
    if [test.id() for test in suite] != [selector]:
        sys.exit('Expected exactly the named test')
result = unittest.TextTestRunner(stream=sys.stderr).run(suite)
print(json.dumps({
    'ran': result.testsRun,
    'skipped': len(result.skipped),
    'errors': len(result.errors) + len(result.unexpectedSuccesses),
    'cases': sorted({case.id().split(' ')[0] for case, _ in result.failures}),
}))
"""


def run_copy(target, selector, name, *, control):
    result = subprocess.run(
        [sys.executable, '-B', '-c', COPY_RUNNER, str(target / 'tests'), selector],
        cwd=target.parent, capture_output=True, text=True,
    )
    if result.returncode:
        sys.exit('INVALID: test process failed: ' + name)
    summary = json.loads(result.stdout.strip().splitlines()[-1])
    if summary['errors'] or not summary['ran']:
        sys.exit('INVALID: test error or empty selection: ' + name)
    cases = summary['cases']
    if control and cases:
        sys.exit('INVALID: unmodified disposable-copy tests do not pass: ' + name)
    if not control and not cases:
        sys.exit('SURVIVED: ' + name)
    if not selector.endswith('.py') and (summary['skipped'] or (not control and cases != [selector])):
        sys.exit('INVALID: expected the named assertion: ' + name)
    return cases


def main(argv=None):
    parser = argparse.ArgumentParser(allow_abbrev=False)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--suppression-only', action='store_true')
    modes.add_argument('--baseline-only', action='store_true', help='Run suppression checks and the full clean suite.')
    modes.add_argument('--shard', type=int, choices=range(1, SHARD_COUNT + 1),
                       help='Run one regression shard after the separate baseline job succeeds.')
    args = parser.parse_args(argv)
    started = time.monotonic()
    if args.shard is None:
        suppression_checks()
        if args.suppression_only:
            return
        print('START: full unmodified infrastructure baseline', flush=True)
        result = subprocess.run([sys.executable, '-m', 'unittest', 'discover', '-s', str(INFRA / 'tests'), '-v'])
        if result.returncode:
            sys.exit('FAIL: unmodified tests do not pass; mutation evidence is invalid.')
        print(f'PASS: suppression and full baseline ({time.monotonic() - started:.2f}s)', flush=True)
        if args.baseline_only:
            return
        mutants = MUTANTS
    else:
        # Interleave adjacent cases so expensive modules are spread across runners.
        mutants = MUTANTS[args.shard - 1::SHARD_COUNT]
        print(f'START: shard {args.shard}/{SHARD_COUNT} ({len(mutants)} of {len(MUTANTS)} mutations)', flush=True)
    if not mutants:
        sys.exit('FAIL: empty mutation selection.')
    check_regressions(mutants)
    print(f'PASS: all {len(mutants)} mutations detected by assertion failures, with no test errors. '
          f'Total={time.monotonic() - started:.2f}s', flush=True)


def check_regressions(mutants):
    for number, (name, filename, before, after, *selector) in enumerate(mutants, 1):
        mutant_started = time.monotonic()
        with tempfile.TemporaryDirectory(prefix='tonyai-infra-mutant-') as directory:
            target = Path(directory) / 'infra'
            target.mkdir()
            for folder in ('scripts', 'tests', 'terraform', 'config'):
                shutil.copytree(INFRA / folder, target / folder, ignore=shutil.ignore_patterns('__pycache__', '.terraform', '*.local.json'))
            # New provenance tests read the actual migration/lockfile inputs; the
            # local-only guard test executes its copied script, never the original.
            root = INFRA.parent
            for relative in ('supabase/config.toml', 'pnpm-lock.yaml', 'scripts/rls-probes.mjs', 'scripts/compose-dev.sh', 'packages/db/scripts/runtime-role.mjs',
                             'apps/api/src/users/auth-hold.ts', 'apps/api/src/users/production-hold.spec.ts',
                             'apps/api/src/users/auth-admin.service.ts', 'apps/api/src/users/invitation-delivery.service.ts',
                             'infra/runbooks/15-production-relational.md',
                             'apps/api/src/common/runtime-config.ts', 'apps/api/Dockerfile', 'apps/web/Dockerfile', 'docker-compose.yml',
                             # The registration tests hold the vault's code shape to the API's own, and
                             # refuse for a vault the development code these two files publish.
                             'packages/shared-types/src/index.ts', 'apps/api/.env.example', 'scripts/bootstrap.sh',
                             # The evidence assistant tests hold the release's tolerance shape to the API's.
                             'apps/api/src/evidence-assistant/evidence-assistant-config.ts'):
                destination = target.parent / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(root / relative, destination)
            shutil.copytree(root / 'packages/db/prisma/migrations', target.parent / 'packages/db/prisma/migrations')
            shutil.copytree(root / '.github/workflows', target.parent / '.github/workflows')
            shutil.copytree(root / '.github/actions', target.parent / '.github/actions')
            pattern = 'test_*.py'
            targeted = {'ci_database_image.py':'test_ci_database_image.py',
                        'cloud_smoke.py':'test_cloud_smoke.py', 'terraform_run.py':'test_candidate_path.py',
                        'release_checks.py':'test_candidate_path.py', 'smoke-contract.mjs':'test_candidate_path.py',
                        'build-images.sh':'test_build_images.py',
                        'release_secrets.py':'test_rotation_rehearsal.py',
                        'cloud_ops.py':'test_security_failures.py',
                        'hosted_migrate.py':'test_hosted_migration.py',
                        'qa_autodeploy.py':'test_qa_autodeploy.py',
                        'deployment_policy.py':'test_hosted_target.py',
                        'monitoring_readback.py':'test_monitoring_readback.py',
                        'supabase_auth.py':'test_auth_lifecycle_settings.py',
                        'supabase_setup.py':'test_setup_orchestration.py',
                        'candidate.py':'test_candidate_path.py',
                        'bootstrap_backend.py':'test_backend.py',
                        'deploy_apps.py':'test_deploy_versions.py',
                        'pooler.py':'test_security_failures.py',
                        'check_browser_key.py':'test_security_failures.py',
                        'runtime_urls.py':'test_pooler_metadata.py',
                        'secure_transport.py':'test_review_boundaries.py',
                        'foundation_contract.py':'test_review_boundaries.py',
                        'supabase_project.py':'test_supabase_resume.py',
                        'public_hosts.py':'test_public_hosts.py',
                        # pre-g5-security-hardening: the full suite does not pass in a disposable copy.
                        'auth_settings.py':'test_auth_lifecycle_settings.py'}
            if filename.startswith('.github/'): pattern = 'test_workflow_security.py'
            else: pattern = targeted.get(filename, pattern)
            # Keep a full suite control above; run each mutant against its direct
            # negative assertions so local launcher subprocesses do not dominate CI.
            overrides = {
                'legacy migration refusal removed': 'test_cloud_ops.py',
                'rotation project binding removed': 'test_review_boundaries.py',
                'migration project binding removed': 'test_secret_transfer.py',
                'migration HEAD comparison alone removed': 'test_secret_transfer.py',
                'helper HEAD comparison alone removed': 'test_review_boundaries.py',
                'helper SHA guard removed': 'test_review_boundaries.py',
                'bucket size readback removed': 'test_review_boundaries.py',
                'bucket MIME readback removed': 'test_review_boundaries.py',
                'foundation public host validation removed': 'test_public_hosts.py',
                'custom domain stage readback removed': 'test_runtime_deployment.py',
                'live CORS origin readback removed': 'test_deploy_versions.py',
                'unbound stage from the shell ignored': 'test_qa_autodeploy.py',
            }
            pattern = overrides.get(name, pattern)
            if filename.startswith('production_'):
                module = filename.removeprefix('production_')
                if name.startswith('production '):
                    pattern = 'test_production_failures.py'
                elif module in ('transfer.py', 'storage.py', 'capture.py', 'receipt.py'):
                    pattern = 'test_production_transport.py'
                elif module == 'release.py':
                    pattern = 'test_production_release_guards.py'
                else:
                    pattern = 'test_production_' + module
            if name.startswith('deploy production settings ') and not filename.startswith('.github/'): pattern = 'test_production_settings.py'
            if name.startswith('Auth production '): pattern = 'test_production_supabase.py'
            if name.startswith('mail '): pattern = 'test_mail_settings.py'
            if name.startswith('registration '): pattern = 'test_registration_settings.py'
            if name.startswith('evidence assistant '): pattern = 'test_evidence_assistant_settings.py'
            if name.startswith('runtime ') and filename != 'cloud_ops.py': pattern = 'test_runtime_[dl]*.py'
            if selector:
                pattern, = selector
            print(f'[{number}/{len(mutants)}] START: {name} | {pattern}', flush=True)
            control_started = time.monotonic()
            run_copy(target, pattern, name, control=True)
            control_seconds = time.monotonic() - control_started
            path = target.parent / filename if filename.startswith(('.github/', 'apps/', 'infra/')) else target / 'scripts' / filename
            source = path.read_text()
            if source.count(before) != 1:
                sys.exit('FAIL: mutation anchor changed: ' + name)
            mutated = source.replace(before, after)
            if path.suffix == '.py': ast.parse(mutated)  # Syntax errors are not a valid security-test kill.
            path.write_text(mutated)
            if path.suffix in ('.mjs', '.sh'):
                syntax = subprocess.run(['node', '--check', str(path)] if path.suffix == '.mjs' else ['bash', '-n', str(path)], capture_output=True)
                if syntax.returncode: sys.exit('INVALID: syntax error in mutation: ' + name)
            if path.suffix == '.yml': yaml.load(mutated, Loader=yaml.BaseLoader)
            test_started = time.monotonic()
            cases = run_copy(target, pattern, name, control=False)
            if selector:
                print('ASSERTIONS ' + json.dumps([name, filename, source.count('\n', 0, source.index(before)) + 1, cases]), flush=True)
            print(f'KILLED: {name} | control={control_seconds:.2f}s '
                  f'mutant={time.monotonic() - test_started:.2f}s '
                  f'total={time.monotonic() - mutant_started:.2f}s', flush=True)


if __name__ == '__main__':
    main()
