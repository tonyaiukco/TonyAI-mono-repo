#!/usr/bin/env node
// phase3-round2-access-tree-and-upload (PR2, task 6.1): what the four PR2
// migrations must hold on an UPGRADED database — read-only checks, run after
// `pnpm db:deploy` and after `round2-upgrade.mjs compare` (PR1's measurement:
// every legacy digest unchanged).
//
//   DIRECT_URL=… node packages/db/scripts/round2-pr2-upgrade.checks.mjs
//
// Reads DIRECT_URL (the owner). Writes nothing. Exits 1 on the first broken
// invariant, printing every one checked.
import { PrismaClient } from '../generated/client/index.js';

const RUNTIME = 'tonyai_runtime';

export const PR2_CHECKS = [
  // The bridge is retired; the legacy table is frozen for every writer.
  ['the issuance bridge is gone', `
    SELECT count(*) FROM pg_trigger WHERE tgname = 'invitations_issuance_bridge'`],
  ['the bridge function is gone', `
    SELECT count(*) FROM pg_proc WHERE proname = 'invitations_issuance_bridge'`],
  ['invitations_retired fires for every writer', `
    SELECT 1 - count(*) FROM pg_trigger WHERE tgname = 'invitations_retired' AND tgenabled = 'A'`],
  ['the home-role mirror fires for every writer', `
    SELECT 1 - count(*) FROM pg_trigger WHERE tgname = 'organisation_memberships_home_mirror' AND tgenabled = 'A'`],
  // Acceptance is back-filled from facts alone.
  ['a membership with a used generation reads accepted', `
    SELECT count(*) FROM organisation_memberships m
     WHERE m.acceptance = 'migration' AND m.accepted_at IS NULL`],
  ['a back-filled acceptance has a used generation or none at all', `
    SELECT count(*) FROM organisation_memberships m
     WHERE m.acceptance = 'migration'
       AND EXISTS (SELECT 1 FROM invitation_issuances x WHERE x.profile_id = m.profile_id AND x.organisation_id = m.organisation_id)
       AND NOT EXISTS (SELECT 1 FROM invitation_issuances x WHERE x.profile_id = m.profile_id AND x.organisation_id = m.organisation_id AND x.used_at IS NOT NULL)`],
  ['a membership from before PR2 with no generation at all reads accepted', `
    SELECT count(*) FROM organisation_memberships m
     WHERE m.accepted_at IS NULL
       AND m.created_at < (SELECT min(finished_at) FROM _prisma_migrations WHERE migration_name LIKE '20261206120000_%')
       AND NOT EXISTS (SELECT 1 FROM invitation_issuances x WHERE x.profile_id = m.profile_id AND x.organisation_id = m.organisation_id)`],
  // No legacy link gains validity, an audience other than new_account, or a verifier.
  ['legacy generations keep their Auth link lifetime and audience', `
    SELECT count(*) FROM invitation_issuances
     WHERE origin = 'migration' AND (expiry_basis <> 'auth_link' OR expires_at IS NOT NULL OR verifier_digest IS NOT NULL OR audience <> 'new_account')`],
  ['the legacy language is carried to every generation of the home membership', `
    SELECT count(*) FROM invitation_issuances x
      JOIN invitations i ON i.profile_id = x.profile_id
      JOIN profiles p ON p.id = i.profile_id AND p.organisation_id = x.organisation_id
     WHERE x.origin = 'migration' AND x.language IS DISTINCT FROM i.language`],
  ['an open legacy generation carries its delivery state', `
    SELECT count(*) FROM invitation_issuances x
      JOIN invitations i ON i.profile_id = x.profile_id
      JOIN profiles p ON p.id = i.profile_id AND p.organisation_id = x.organisation_id
     WHERE x.open_key IS NOT NULL
       AND (x.attempts <> i.attempts OR x.sent_at IS DISTINCT FROM i.sent_at OR x.last_attempt_at IS DISTINCT FROM i.last_attempt_at
            OR x.last_error_code IS DISTINCT FROM i.last_error_code)`],
  // The role mirror agrees everywhere.
  ['every profile mirrors its home membership role', `
    SELECT count(*) FROM profiles p JOIN organisation_memberships m ON m.profile_id = p.id AND m.organisation_id = p.organisation_id
     WHERE p.role <> m.role`],
  // Nothing invented by the migrations.
  ['no upload became an intake by migration', `
    SELECT count(*) FROM import_batches WHERE state = 'intake' AND created_at < (SELECT min(finished_at) FROM _prisma_migrations WHERE migration_name LIKE '20261206130000_%')`],
  ['no company was retired by migration', `
    SELECT count(*) FROM subsidiaries WHERE retired_at IS NOT NULL AND retired_by IS NULL`],
  ['no withdrawal was marked restored by migration', `
    SELECT count(*) FROM membership_access_removals WHERE restored_at IS NOT NULL AND restored_by IS NULL`],
  // The raw single-entry index is untouched.
  ['the NULLS NOT DISTINCT slot index exists', `
    SELECT 1 - count(*) FROM pg_indexes WHERE indexname = 'activity_records_reporting_entity_period_category_key'`],
  // The runtime role's new boundary.
  ['the runtime role cannot write profiles.role', `
    SELECT has_column_privilege('${RUNTIME}', 'public.profiles', 'role', 'UPDATE')::int`],
  ['the runtime role cannot write invitations', `
    SELECT (has_table_privilege('${RUNTIME}', 'public.invitations', 'INSERT') OR has_table_privilege('${RUNTIME}', 'public.invitations', 'UPDATE'))::int`],
  ['the runtime role writes a membership role and acceptance', `
    SELECT 1 - (has_column_privilege('${RUNTIME}', 'public.organisation_memberships', 'role', 'UPDATE')
             AND has_column_privilege('${RUNTIME}', 'public.organisation_memberships', 'accepted_at', 'INSERT'))::int`],
  ['the runtime role writes generations but never their recipient or expiry', `
    SELECT (NOT has_column_privilege('${RUNTIME}', 'public.invitation_issuances', 'verifier_digest', 'UPDATE')
         OR has_column_privilege('${RUNTIME}', 'public.invitation_issuances', 'recipient_email', 'UPDATE')
         OR has_column_privilege('${RUNTIME}', 'public.invitation_issuances', 'expires_at', 'UPDATE'))::int`],
  // Migration 4 (review fixes): final states, retired parents, the principal.
  ['the final-state and retired-parent triggers fire for every writer', `
    SELECT 4 - count(*) FROM pg_trigger WHERE tgenabled = 'A' AND tgname IN
      ('invitation_issuances_final', 'organisation_memberships_acceptance_final',
       'membership_access_removals_restore_final', 'subsidiaries_parent_active')`],
  ['tenant_principal reads accepted memberships only', `
    SELECT (position('accepted_at IS NOT NULL' IN pg_get_functiondef('public.tenant_principal()'::regprocedure)) = 0)::int`],
  ['the runtime role records the inviter-given name', `
    SELECT 1 - has_column_privilege('${RUNTIME}', 'public.invitation_issuances', 'invited_name', 'INSERT')::int`],
  ['every new CHECK is validated', `
    SELECT count(*) FROM pg_constraint
     WHERE contype = 'c' AND NOT convalidated
       AND conrelid IN ('public.invitation_issuances'::regclass, 'public.organisation_memberships'::regclass,
                        'public.subsidiaries'::regclass, 'public.import_batches'::regclass)`],
];

export async function runChecks(db) {
  const failures = [];
  for (const [name, sql] of PR2_CHECKS) {
    const [row] = await db.$queryRawUnsafe(`SELECT (${sql.trim()})::int AS n`);
    const n = Number(row.n);
    process.stdout.write(`${n === 0 ? 'ok  ' : 'FAIL'} ${name}${n === 0 ? '' : ` (${n})`}\n`);
    if (n !== 0) failures.push(name);
  }
  return failures;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.DIRECT_URL;
  if (!url) {
    process.stderr.write('DIRECT_URL (the owner) is required\n');
    process.exit(2);
  }
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    const failures = await runChecks(db);
    process.exit(failures.length ? 1 : 0);
  } finally {
    await db.$disconnect();
  }
}
