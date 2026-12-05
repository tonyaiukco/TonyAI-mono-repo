// phase3-round2-foundation: the checks `round2-upgrade.mjs compare` runs on
// the migrated database, beside the legacy digests. Each answers a problem
// string, or nothing. The back-fill re-run happens inside a transaction that
// is always rolled back, so the comparison writes nothing.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATION = resolve(dirname(fileURLToPath(import.meta.url)), '../prisma/migrations/20261205120000_phase3_round2_foundation/migration.sql');

const q = (db, sql) => db.$queryRawUnsafe(sql);
const one = async (db, sql) => Number(Object.values((await q(db, sql))[0])[0]);

/** The migration's back-fill statements, by the comment that opens each. */
export function backfillStatements() {
  const sql = readFileSync(MIGRATION, 'utf8');
  const take = (start, end) => {
    const i = sql.indexOf(start);
    const j = sql.indexOf(end, i);
    if (i < 0 || j < 0) throw new Error(`back-fill statement not found: ${start}`);
    return sql.slice(i, j + end.length);
  };
  return [
    take('INSERT INTO "organisation_memberships" ("profile_id", "organisation_id", "role", "created_at")', 'DO NOTHING;'),
    take('INSERT INTO "membership_access_removals"\n  ("profile_id", "organisation_id", "subsidiary_id", "kind", "role", "categories", "categories_known", "source", "audit_log_id"', 'DO NOTHING;'),
    take('INSERT INTO "invitation_issuances"\n  ("profile_id", "organisation_id", "recipient_email", "issued_by", "issued_at", "expiry_basis", "used_at"', 'p."organisation_id");'),
    take('SELECT "public"."boundary_declaration_refresh"(y."organisation_id", y."reporting_year")', 'y;'),
  ];
}

const FOUNDATION_DIGEST = `
  SELECT md5(string_agg(t, E'\\n' ORDER BY t)) FROM (
    SELECT 'm|' || row(profile_id, organisation_id, role, removed_at, removed_by)::text AS t FROM organisation_memberships
    UNION ALL SELECT 'r|' || row(profile_id, organisation_id, subsidiary_id, kind, role, categories, categories_known, source, audit_log_id, removed_at, removed_by)::text FROM membership_access_removals
    UNION ALL SELECT 'i|' || row(profile_id, organisation_id, recipient_email, issued_by, issued_at, expiry_basis, expires_at, used_at, cancelled_at, superseded_at, origin, open_key)::text FROM invitation_issuances
    UNION ALL SELECT 'd|' || row(organisation_id, reporting_year, source_boundary_id, source_version, source_decision)::text FROM boundary_declarations
    UNION ALL SELECT 'e|' || row(d.organisation_id, d.reporting_year, e.subsidiary_id, e.location_key, e.first_month, e.last_month)::text FROM boundary_declaration_entities e JOIN boundary_declarations d ON d.id = e.declaration_id
    UNION ALL SELECT 'p|' || row(d.organisation_id, d.reporting_year, p.subsidiary_id, p.category, p.level, p.reporting_period)::text FROM boundary_declaration_policies p JOIN boundary_declarations d ON d.id = p.declaration_id
    UNION ALL SELECT 'c|' || row(d.organisation_id, d.reporting_year, c.subsidiary_id, c.location_key, c.category, c.applicability, c.reason)::text FROM boundary_declaration_cells c JOIN boundary_declarations d ON d.id = c.declaration_id
    UNION ALL SELECT 's|' || row(d.organisation_id, d.reporting_year, s.source_key, s.name, s.scope, s.mapping, s.category, s.activity_type, s.applicability, s.reason, s.reporting_period, s.evidence_reporting_period)::text FROM boundary_declaration_sources s JOIN boundary_declarations d ON d.id = s.declaration_id
  ) x`;

class Rollback extends Error {}

/** A version table's rows of the versions some declaration was synchronised from. */
const current = (version) => `SELECT v.* FROM (${version}) v WHERE v.boundary_id IN (SELECT source_boundary_id FROM boundary_declarations)`;

export async function foundationChecks(db) {
  const problems = [];
  const expectZero = async (label, sql) => {
    const n = await one(db, sql);
    if (n !== 0) problems.push(`${label}: ${n}`);
  };

  // Memberships: exactly one per profile with an organisation, its role; none else.
  await expectZero('profiles with an organisation but no membership of it in its role', `
    SELECT count(*) FROM profiles p WHERE p.organisation_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM organisation_memberships m WHERE m.profile_id = p.id AND m.organisation_id = p.organisation_id AND m.role = p.role AND m.removed_at IS NULL)`);
  await expectZero('memberships without a matching home profile (none exist before PR2)', `
    SELECT count(*) FROM organisation_memberships m WHERE NOT EXISTS (
      SELECT 1 FROM profiles p WHERE p.id = m.profile_id AND p.organisation_id = m.organisation_id)`);
  await expectZero('access rows whose membership is missing', `
    SELECT count(*) FROM user_subsidiary_access u WHERE NOT EXISTS (
      SELECT 1 FROM organisation_memberships m WHERE m.profile_id = u.user_id AND m.organisation_id = u.organisation_id)`);

  // Removals: only from legacy audit rows; unknown stays unknown; none for a grant held now.
  await expectZero('back-filled removals that are not legacy delete rows', `
    SELECT count(*) FROM membership_access_removals r LEFT JOIN audit_log a ON a.id = r.audit_log_id
     WHERE r.source <> 'audit_backfill' OR a.action IS DISTINCT FROM 'delete' OR a.entity IS DISTINCT FROM 'subsidiary_access'`);
  await expectZero('removals whose known/unknown categories differ from what the audit row listed', `
    SELECT count(*) FROM membership_access_removals r JOIN audit_log a ON a.id = r.audit_log_id
     WHERE r.categories_known IS DISTINCT FROM COALESCE(jsonb_typeof(a.diff->'categories') = 'array', false)`);
  await expectZero('removals whose known categories are not the audit row\'s list', `
    SELECT count(*) FROM membership_access_removals r JOIN audit_log a ON a.id = r.audit_log_id
     WHERE r.categories_known AND r.categories IS DISTINCT FROM
           ARRAY(SELECT DISTINCT c FROM jsonb_array_elements_text(a.diff->'categories') c ORDER BY c)`);
  await expectZero('removals whose role or kind is not the one the audit row named (or named one it did not)', `
    SELECT count(*) FROM membership_access_removals r JOIN audit_log a ON a.id = r.audit_log_id
     WHERE r.role::text IS DISTINCT FROM (CASE WHEN a.diff->>'role' IN ('super_admin', 'standard_user') THEN a.diff->>'role' END)
        OR r.kind IS DISTINCT FROM (CASE WHEN a.diff->>'kind' IN ('assigned', 'central_reporter') THEN a.diff->>'kind' END)`);
  await expectZero('legacy removals (company and membership still there, grant not held now) with no removal kept', `
    SELECT count(*) FROM audit_log a
      JOIN organisation_memberships m ON m.profile_id::text = a.entity_id AND m.organisation_id = a.organisation_id
      JOIN subsidiaries s ON s.id::text = a.diff->>'subsidiaryId' AND s.organisation_id = a.organisation_id
     WHERE a.action = 'delete' AND a.entity = 'subsidiary_access'
       AND NOT EXISTS (SELECT 1 FROM user_subsidiary_access u WHERE u.user_id = m.profile_id AND u.subsidiary_id = s.id
                         AND (a.diff->>'kind' IS NULL OR u.kind = a.diff->>'kind'))
       AND NOT EXISTS (SELECT 1 FROM membership_access_removals r WHERE r.audit_log_id = a.id)`);
  await expectZero('removals of a grant that is held now', `
    SELECT count(*) FROM membership_access_removals r JOIN user_subsidiary_access u
      ON u.user_id = r.profile_id AND u.subsidiary_id = r.subsidiary_id AND (r.kind IS NULL OR u.kind = r.kind)`);

  // Invitations: one generation per row, its state, nothing extended.
  await expectZero('invitations without exactly one issuance', `
    SELECT count(*) FROM invitations i JOIN profiles p ON p.id = i.profile_id
     WHERE p.organisation_id IS NOT NULL AND (SELECT count(*) FROM invitation_issuances x WHERE x.profile_id = i.profile_id) <> 1`);
  await expectZero('issuances whose state differs from their invitation', `
    SELECT count(*) FROM invitation_issuances x JOIN invitations i ON i.profile_id = x.profile_id
     WHERE (x.open_key IS NOT NULL) <> (i.status IN ('pending', 'sent'))
        OR (x.used_at IS NOT NULL) <> (i.status = 'accepted')
        OR (x.cancelled_at IS NOT NULL) <> (i.status = 'revoked')`);
  await expectZero('issuances given a validity of their own (a legacy link must not be extended)', `
    SELECT count(*) FROM invitation_issuances WHERE expiry_basis <> 'auth_link' OR expires_at IS NOT NULL`);

  // Declarations: one per organisation-year with a version, equal to its highest.
  await expectZero('organisation-years whose declaration is missing or not the highest version', `
    SELECT count(*) FROM (SELECT DISTINCT ON (organisation_id, reporting_year) id, organisation_id, reporting_year, version
                            FROM inventory_boundaries ORDER BY organisation_id, reporting_year, version DESC) h
     WHERE NOT EXISTS (SELECT 1 FROM boundary_declarations d WHERE d.organisation_id = h.organisation_id
                         AND d.reporting_year = h.reporting_year AND d.source_boundary_id = h.id AND d.source_version = h.version)`);
  await expectZero('declarations of an organisation-year without a version', `
    SELECT count(*) FROM boundary_declarations d WHERE NOT EXISTS (
      SELECT 1 FROM inventory_boundaries b WHERE b.organisation_id = d.organisation_id AND b.reporting_year = d.reporting_year)`);
  for (const [label, decl, version] of [
    ['cells', `SELECT d.source_boundary_id, c.subsidiary_id, c.location_key, c.category, c.applicability, c.reason FROM boundary_declaration_cells c JOIN boundary_declarations d ON d.id = c.declaration_id`,
      `SELECT boundary_id, subsidiary_id, location_key, category, applicability, reason FROM inventory_applicability_cells`],
    ['sources', `SELECT d.source_boundary_id, s.source_key, s.subsidiary_id, s.location_key, s.name, s.scope, s.mapping, s.category, s.activity_type, s.unsupported_reason, s.applicability, s.reason, s.reporting_period, s.evidence_reporting_period FROM boundary_declaration_sources s JOIN boundary_declarations d ON d.id = s.declaration_id`,
      `SELECT boundary_id, id, subsidiary_id, location_key, name, scope, mapping, category, activity_type, unsupported_reason, applicability, reason, reporting_period, evidence_reporting_period FROM inventory_sources`],
    ['policies', `SELECT d.source_boundary_id, p.subsidiary_id, p.category, p.level, p.reporting_period FROM boundary_declaration_policies p JOIN boundary_declarations d ON d.id = p.declaration_id`,
      `SELECT boundary_id, subsidiary_id, category, level, reporting_period FROM inventory_attribution_policies`],
    ['entities', `SELECT d.source_boundary_id, e.subsidiary_id, e.location_id, e.first_month, e.last_month FROM boundary_declaration_entities e JOIN boundary_declarations d ON d.id = e.declaration_id`,
      `SELECT boundary_id, subsidiary_id, NULL::uuid, first_month, last_month FROM inventory_boundary_subsidiaries UNION ALL SELECT boundary_id, subsidiary_id, location_id, first_month, last_month FROM inventory_boundary_sites`],
  ]) {
    await expectZero(`declaration ${label} differing from their source version`, `
      SELECT count(*) FROM ((${decl}) EXCEPT (${current(version)})) x`);
    await expectZero(`source version ${label} missing from their declaration`, `
      SELECT count(*) FROM ((${current(version)}) EXCEPT (${decl})) x`);
  }

  // Nothing invented: no closure, no assignment of a legacy pending item, no retirement.
  await expectZero('year closures (an exact period lock is not a closure)', 'SELECT count(*) FROM reporting_year_closures');
  await expectZero('review assignments invented for legacy pending items', 'SELECT count(*) FROM review_assignments');
  await expectZero('retired locations', 'SELECT count(*) FROM locations WHERE retired_at IS NOT NULL');

  // The back-fill again: no new row, no change.
  const [{ md5: digestBefore }] = await q(db, FOUNDATION_DIGEST);
  let digestAfter = null;
  try {
    await db.$transaction(async (tx) => {
      for (const statement of backfillStatements()) await tx.$executeRawUnsafe(statement);
      [{ md5: digestAfter }] = await tx.$queryRawUnsafe(FOUNDATION_DIGEST);
      throw new Rollback();
    }, { timeout: 120_000 });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  if (digestAfter !== digestBefore) problems.push(`the back-fill re-run changed the foundation tables (${digestBefore} → ${digestAfter})`);

  const pending = await one(db, `SELECT (SELECT count(*) FROM activity_records WHERE status IN ('submitted', 'under_review'))
                                     + (SELECT count(*) FROM fuel_batches WHERE status IN ('submitted', 'under_review'))`);
  console.log(`unresolved legacy review assignments (kept on the existing review path): ${pending}`);
  return problems;
}
