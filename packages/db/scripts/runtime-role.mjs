/**
 * The runtime database role (LP1-03, F06) — one definition for everything that
 * provisions, derives or verifies it.
 *
 * Two credentials, two jobs:
 *  - DIRECT_URL — the OWNER (`postgres`). Migrations, DDL, the seed, operator
 *    tooling. Owns every table; can alter policies and `_prisma_migrations`.
 *  - DATABASE_URL — `tonyai_runtime`, created by the
 *    `20261003180000_lp1_03_tenant_invariants` migration: the API process, its
 *    in-process Storage sweeper, `storage:reconcile`, `anomaly:recompute`. It owns
 *    nothing and holds exactly the table privileges in RUNTIME_TABLE_PRIVILEGES.
 *    BYPASSRLS: the API's guard is the tenant boundary for these queries; RLS is
 *    the defense-in-depth layer for PostgREST clients only.
 *
 * The migration creates the role NOLOGIN and without a password — a credential
 * never goes into git. This script gives it a login on the LOCAL stack only,
 * with a password generated per environment (`pnpm setup` writes it into the
 * .env files; the integration suite and CI's e2e API generate their own):
 *
 *   RUNTIME_DB_PASSWORD=<pw> DIRECT_URL=<owner> node packages/db/scripts/runtime-role.mjs provision
 *   node packages/db/scripts/runtime-role.mjs check       # verifies DATABASE_URL's database
 *
 * `provision` refuses any database that is not plainly on this machine — an
 * accident guard, not proof of locality: a port forwarded to a deployed
 * database (`ssh -L`, a cloud proxy) looks local, so never run local tooling
 * through one — and sends a SCRAM verifier computed here, so the password itself never reaches
 * the server (or its statement logs). `check` only reads the catalogue, so an
 * operator can point it at a deployed database (with either credential) to
 * verify the privileges actually granted there:
 *
 *   DATABASE_URL=<url> node packages/db/scripts/runtime-role.mjs check
 *
 * A deployed environment's operator sets the password with psql's
 * `\password tonyai_runtime` (also client-side hashed), never with a plain
 * `ALTER ROLE … PASSWORD '…'`, which statement logs and pg_stat_statements keep.
 *
 * A third credential, one job (LP4-02): FACTOR_LOADER_DATABASE_URL —
 * `tonyai_factor_loader`, created by `20261011120000_lp4_02_loader`: the factor
 * library's loader (`apps/api/src/factor-releases`), which loads, seals and
 * withdraws releases and touches nothing else. No BYPASSRLS — policies of its
 * own admit it. Provisioned like the runtime's login, by its own command:
 *
 *   FACTOR_LOADER_DB_PASSWORD=<pw> DIRECT_URL=<owner> node packages/db/scripts/runtime-role.mjs provision-loader
 *
 * and in a deployed environment with `\password tonyai_factor_loader`, then
 * `ALTER ROLE tonyai_factor_loader LOGIN`.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RUNTIME_ROLE = 'tonyai_runtime';
/** The factor library's loader (LP4-02) — its one writer besides the owner. */
export const FACTOR_LOADER_ROLE = 'tonyai_factor_loader';

/** A fresh random password for a local runtime login. */
export function randomRuntimePassword() {
  return randomBytes(24).toString('base64url');
}

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for `password` (RFC 5802/7677,
 * PostgreSQL's `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>`).
 * Handing the server this instead of the password keeps the password out of
 * its logs. The password must be ASCII (SASLprep is then the identity), which
 * `randomRuntimePassword` always is.
 */
export function scramVerifier(password, salt = randomBytes(16), iterations = 4096) {
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error('scramVerifier: the password must be printable ASCII');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Connection-string parameters a local URL may carry. Anything else is
 * refused: Prisma's engine honours `?host=` (and libpq `hostaddr`) over the
 * URL's host, so `postgresql://…@localhost:54322/postgres?host=staging.example`
 * would pass a hostname check and connect somewhere else entirely.
 */
const ALLOWED_PARAMS = new Set([
  'schema',
  'connection_limit',
  'pool_timeout',
  'connect_timeout',
  'socket_timeout',
  'statement_cache_size',
  'pgbouncer',
  'sslmode',
  'application_name',
]);

/** True only when `url` plainly points at this machine: a loopback host and no parameter that could redirect it. */
export function isLoopbackUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!['postgresql:', 'postgres:'].includes(parsed.protocol)) return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
  for (const key of parsed.searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(key.toLowerCase())) return false;
  }
  return true;
}

/** The user name a connection string logs in as. */
export function urlUser(url) {
  return decodeURIComponent(new URL(url).username);
}

function loginUrlFrom(ownerUrl, role, password, caller) {
  if (!password) throw new Error(`${caller}: a password is required`);
  const url = new URL(ownerUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

/** The same database as `ownerUrl`, logged in as the runtime role with `password`. */
export function runtimeUrlFrom(ownerUrl, password) {
  return loginUrlFrom(ownerUrl, RUNTIME_ROLE, password, 'runtimeUrlFrom');
}

/** The same database as `ownerUrl`, logged in as the factor loader with `password`. */
export function factorLoaderUrlFrom(ownerUrl, password) {
  return loginUrlFrom(ownerUrl, FACTOR_LOADER_ROLE, password, 'factorLoaderUrlFrom');
}

const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
const SIUD = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

/**
 * The intended table privileges of the runtime role — EVERY table in `public`
 * is listed, so a new table without a decision fails `check` (and the
 * integration suite) instead of silently coming up unreachable or over-granted.
 * Nothing anywhere gets TRUNCATE, REFERENCES or TRIGGER.
 */
export const RUNTIME_TABLE_PRIVILEGES = Object.freeze({
  // + INSERT on listed columns only (self-service registration) — see
  // RUNTIME_COLUMN_INSERTS, and UPDATE on its consolidation approach and
  // `updated_at` only (inc26-group-tree, RUNTIME_COLUMN_UPDATES). Never
  // DELETE, and no other column: an organisation's facts and its offboarding
  // are the owner's.
  organisations: ['SELECT'],
  // The factor library (LP3-03): reference data the API reads and never
  // writes — the seed loads it on the owner connection, LP4-02's loader
  // through its own role (FACTOR_LOADER_TABLE_PRIVILEGES).
  emission_factors: ['SELECT'],
  reviewed_notices: ['SELECT'],
  factor_releases: ['SELECT'],
  unit_conversions: ['SELECT'],
  factor_parameters: ['SELECT'],
  // The library's record: written by its own triggers only, and not read by
  // the API yet — the grant arrives with its first reader.
  factor_release_events: [],
  // + INSERT and UPDATE on listed columns only — see RUNTIME_COLUMN_INSERTS
  // and RUNTIME_COLUMN_UPDATES.
  profiles: ['SELECT'],
  // LP4-01's onboarding state, frozen by phase3-round2-access-tree-and-upload
  // (`invitations_retired` refuses every write): read for history only. The
  // generations, their delivery and acceptance are `invitation_issuances`.
  invitations: ['SELECT'],
  // phase3 (D5): the "you were added" email owed and its outcome: inserted
  // with the role, + UPDATE on the delivery state only (RUNTIME_COLUMN_UPDATES).
  membership_notices: ['SELECT', 'INSERT'],
  // A consent given at registration: inserted (listed columns only — see
  // RUNTIME_COLUMN_INSERTS) and read, never updated or deleted.
  consents: ['SELECT'],
  // + UPDATE on `categories` only — see RUNTIME_COLUMN_UPDATES.
  user_subsidiary_access: ['SELECT', 'INSERT', 'DELETE'],
  // phase3-round2-foundation: a person's membership of one organisation. A
  // home row is created with its profile by the `profiles_home_membership`
  // trigger (a definer). PR2: the API writes the role (mirrored onto the home
  // profile by `organisation_memberships_home_mirror`), the acceptance, the
  // end, and a membership of an existing identity (RUNTIME_COLUMN_INSERTS /
  // RUNTIME_COLUMN_UPDATES; the UPDATE grant also lets TA030 and the
  // in-transaction authority reads lock it FOR SHARE).
  organisation_memberships: ['SELECT'],
  // Withdrawn grants, written by the `user_subsidiary_access_removed` trigger
  // (a definer) and the migration's back-fill; PR2's restore marks one
  // restored (RUNTIME_COLUMN_UPDATES).
  membership_access_removals: ['SELECT'],
  // Invitation generations: PR2's API is their one writer (listed columns
  // only — RUNTIME_COLUMN_INSERTS / RUNTIME_COLUMN_UPDATES); never deleted.
  invitation_issuances: ['SELECT'],
  // A submission attempt's queue, inserted in the submit transaction; never
  // updated or deleted by the runtime role.
  review_assignments: ['SELECT', 'INSERT'],
  chart_sector_colours: ['SELECT'],
  // Current declarations use table grants below plus column-level writes for the API.
  boundary_declarations: ['SELECT'],
  boundary_declaration_entities: ['SELECT', 'INSERT'],
  boundary_declaration_policies: ['SELECT', 'INSERT'],
  boundary_declaration_cells: ['SELECT', 'INSERT'],
  boundary_declaration_sources: ['SELECT'],
  // The API records organisation-year closures and exclusions; triggers advance revisions.
  reporting_year_closures: ['SELECT'],
  reporting_year_revisions: ['SELECT'],
  reporting_year_closure_exclusions: ['SELECT', 'INSERT'],
  // + UPDATE on every column but its identity and organisation — see
  // RUNTIME_COLUMN_UPDATES.
  subsidiaries: ['SELECT', 'INSERT', 'DELETE'],
  locations: SIUD,
  targets: SIUD,
  subsidiary_denominators: SIUD,
  // + UPDATE on the columns the API writes only — never its author, companies,
  // entry party, upload or package (phase3-follow-ups-group-a, D3;
  // RUNTIME_COLUMN_UPDATES).
  activity_records: ['SELECT', 'INSERT', 'DELETE'],
  // UPDATE because `SELECT … FOR UPDATE` requires it (LP1-01's row locks).
  evidence: SIUD,
  activity_record_evidence: ['SELECT', 'INSERT', 'DELETE'],
  evidence_readings: ['SELECT', 'INSERT'],
  period_locks: ['SELECT', 'INSERT', 'DELETE'],
  // + UPDATE on the columns the API writes only (phase3-follow-ups-group-a,
  // D3; RUNTIME_COLUMN_UPDATES); its file's location only cleared (TA031).
  import_batches: ['SELECT', 'INSERT'],
  // Append-only: written with every mutation, read by /audit.
  audit_log: ['SELECT', 'INSERT'],
  hidden_companies: ['SELECT', 'INSERT', 'DELETE'],
  hidden_organisations: ['SELECT', 'INSERT', 'DELETE'],
  platform_staff: ['SELECT'],
  platform_organisation_events: ['SELECT', 'INSERT'],
  issued_organisation_ids: [],
  storage_intents: SIUD,
  // LP3-04's inventory boundary: read by the dataset producer's reader, the
  // routes and the subsidiary and site delete paths' counts (W9); written by
  // the routes (W1, E1). A header is created, deleted while open, and changes
  // only its decision and freeze — + INSERT and UPDATE on listed columns only,
  // see RUNTIME_COLUMN_INSERTS and RUNTIME_COLUMN_UPDATES (the UPDATE also
  // lets the routes lock it, FOR UPDATE / FOR SHARE). A declaration's rows
  // are inserted, never updated: a PUT replaces them, so no row is ever
  // re-keyed — a policy never carries its sources along (ON UPDATE CASCADE) —
  // and the guard's key rule (TA014) is never met. Only a subsidiary's row is
  // deleted, whole: its keys cascade to its sites, policies, cells and
  // sources as their owner, so no single one of them goes outside an audited
  // replace (`architect`'s review, measured).
  inventory_boundaries: ['SELECT', 'DELETE'],
  inventory_boundary_subsidiaries: ['SELECT', 'INSERT', 'DELETE'],
  inventory_boundary_sites: ['SELECT', 'INSERT'],
  inventory_attribution_policies: ['SELECT', 'INSERT'],
  inventory_applicability_cells: ['SELECT', 'INSERT'],
  inventory_sources: ['SELECT', 'INSERT'],
  // LP3-04 PR C's retained datasets (V5): a capture inserts, the dataset
  // routes read — never an update or a delete (the guard, TA016, refuses
  // them for every writer but the organisation's own deletion).
  report_datasets: ['SELECT', 'INSERT'],
  // LP3-04 PR D's issuances: an issuance inserts, the issuance routes and the
  // Storage sweeper read — never an update or a delete (the guard, TA017,
  // refuses them for every writer but the organisation's own deletion).
  report_issuances: ['SELECT', 'INSERT'],
  // inc28-fuel-bulk (D1, C14): accounts, batches and rows are written by the
  // fuel services and never deleted — a batch or a row is withdrawn. UPDATE on
  // the columns a step writes only (RUNTIME_COLUMN_UPDATES): an account's
  // source and code, a batch's company, account and invoice, and a row's key,
  // litres, account and import never change.
  fuel_accounts: ['SELECT', 'INSERT'],
  fuel_batches: ['SELECT', 'INSERT'],
  fuel_rows: ['SELECT', 'INSERT'],
  // D5, revised (owner, 2026-11-27): an organisation's dedupe key, created on
  // its first fuel upload and read on every one — never updated or deleted.
  fuel_dedupe_keys: ['SELECT', 'INSERT'],
  // phase3 (D9, D11): an upload's rows, inserted when it is sent and never
  // deleted (a draft holds none) — packaged, skipped at formation or withdrawn
  // with their package: UPDATE on those columns only (RUNTIME_COLUMN_UPDATES).
  bulk_rows: ['SELECT', 'INSERT'],
  // phase3 (D9, D10): saved choices, inserted on send, corrected (UPDATE on
  // the answer and who corrected it, RUNTIME_COLUMN_UPDATES) or deleted on
  // the saved mappings screen; a key never changes.
  bulk_mappings: ['SELECT', 'INSERT', 'DELETE'],
  // Historical values stay stored when the masterkey selects the release default.
  network_gas_compositions: ['SELECT', 'INSERT'],
  // Phase 3 (item 08): a company's logo. A replace deletes the old row and
  // inserts the new one in one transaction; a row is never updated.
  subsidiary_logos: ['SELECT', 'INSERT', 'DELETE'],
  // Prisma's migration history: neither readable nor writable.
  _prisma_migrations: [],
});

/**
 * Column-level INSERT grants on tables whose table-level INSERT is withheld.
 * Exactly these columns, no more and no fewer.
 */
export const RUNTIME_COLUMN_INSERTS = Object.freeze({
  boundary_declarations: ['organisation_id', 'reporting_year'],
  reporting_year_closures: ['organisation_id', 'reporting_year', 'scope', 'closed_by', 'open_key'],
  // An invitation creates its profile (LP4-01): identity, role, language and
  // organisation, never `disabled_at` or the Auth/reset bookkeeping — a new
  // account is born enabled. Prisma fills `theme` and `auth_sync_generation`
  // (their schema defaults) and the two timestamps on every create.
  // + `job_title`, the registrant's (self-service registration).
  profiles: ['id', 'email', 'full_name', 'job_title', 'role', 'language', 'theme', 'auth_sync_generation', 'organisation_id', 'created_at', 'updated_at'],
  // PR2: a membership of an existing identity (an invitation into another
  // organisation) or of an organisation's creator — never its end.
  organisation_memberships: ['profile_id', 'organisation_id', 'role', 'accepted_at', 'acceptance'],
  // PR2: a generation opened (an invitation, a resend, an acceptance with
  // none open) — never its delivery state, which starts empty; the
  // inviter's spelling of the name (PR2 review).
  invitation_issuances: [
    'id', 'profile_id', 'organisation_id', 'recipient_email', 'issued_by', 'issued_at', 'expiry_basis', 'expires_at',
    'used_at', 'supersedes_id', 'origin', 'open_key', 'audience', 'verifier_digest', 'language', 'invited_name', 'is_bootstrap',
  ],
  // Registration creates the organisation: its name, country, geography and
  // currency — never `offboarded_at`, so an organisation is born active.
  // Prisma fills `id` and the two timestamps, and `consolidation_approach`,
  // its schema default (inc26-group-tree): a new organisation holds
  // operational control.
  // PR2: an independent organisation created by a masterkey names its trading name.
  organisations: ['id', 'legal_name', 'trading_name', 'country', 'geography_code', 'reporting_currency', 'consolidation_approach', 'created_at', 'updated_at'],
  // Never `accepted_at`: the database's clock stamps a consent.
  consents: ['id', 'profile_id', 'kind', 'text_version', 'language', 'registration_origin'],
  // A boundary version is born open and undecided (LP3-04's write path):
  // never `decided_by`, `decided_at` or `frozen_at`, and never `created_at`
  // (the database's clock) — so not even a bug can insert a version already
  // confirmed, frozen or backdated. Prisma fills `decision`, its default.
  inventory_boundaries: ['id', 'organisation_id', 'reporting_year', 'version', 'decision', 'created_by'],
});

/** Column-level UPDATE grants on tables whose table-level UPDATE is withheld. */
export const RUNTIME_COLUMN_UPDATES = Object.freeze({
  network_gas_compositions: ['active', 'density_kg_per_sm3', 'methane_share', 'updated_by', 'updated_at'],
  boundary_declaration_entities: ['water_selected'],
  boundary_declaration_cells: ['applicability', 'reason'],
  boundary_declarations: ['synced_at'],
  reporting_year_closures: ['reopened_by', 'reopened_at', 'reopen_reason', 'open_key'],
  // phase3-follow-ups-group-a (D3): what an edit, a lifecycle step, a period
  // lock, a batch quantity, a reprice and the anomaly recompute write; never
  // id, subsidiary_id, created_by, import_batch_id, reported_by_subsidiary_id,
  // entry_party, fuel_batch_id or created_at.
  activity_records: [
    'reporting_year', 'category', 'scope', 'activity_value', 'activity_unit', 'anomaly_flag', 'anomaly_baseline_prior_count',
    'anomaly_baseline_tco2e', 'calculation', 'location_id', 'reporting_period', 'activity_type', 'period_value', 'input',
    'parameters', 'variance_reason', 'status', 'review_note', 'reviewed_by', 'reviewed_at', 'submitted_at', 'submission_count',
    'void_reason', 'voided_by', 'voided_at', 'updated_at',
  ],
  // An upload's outcome, its re-read sheet, its draft state and the discard's
  // cleared location; never its organisation, uploader, file, hash, source,
  // category or membership.
  import_batches: [
    'status', 'accepted_count', 'rejected_count', 'completed_at', 'sheet_name', 'header_row', 'total_rows', 'state',
    'storage_path', 'updated_at',
  ],
  // inc28-fuel-bulk (D7, D8, D9, D13): a mapping confirmed or changed; a
  // batch's declarations, lifecycle and withdrawal; a row re-stated, taken
  // over, declared (a tanker delivery's fuel and period), put in a batch or
  // withdrawn.
  // An account's name is display only: the one a later file gives replaces it.
  fuel_accounts: ['name', 'subsidiary_id', 'state', 'confirmed_by', 'confirmed_at', 'updated_at'],
  fuel_batches: [
    'usage',
    'category',
    'status',
    'submitted_at',
    'submission_count',
    'reviewed_by',
    'reviewed_at',
    'review_note',
    'variance_reason',
    'withdrawn_by',
    'withdrawn_at',
    'withdrawn_reason',
    'updated_at',
    // Set with the batch's first records, never cleared (fourth review of WP9 PR B).
    'reported_by_subsidiary_id',
  ],
  fuel_rows: [
    'holder_id',
    'fuel',
    'usage',
    'year',
    'month',
    'state',
    'hold_reason',
    'subsidiary_id',
    'fuel_batch_id',
    'withdrawn_by',
    'withdrawn_at',
    'withdrawn_reason',
    'withdrawn_state',
    'updated_at',
  ],
  // phase3 (D9): a row put in its package, skipped when the authority check
  // at formation refuses it, or withdrawn with its package; never its
  // upload, company, period, quantity, fields or digest.
  bulk_rows: ['state', 'skip_reason', 'fuel_batch_id', 'updated_at'],
  // phase3 (D10): a saved answer corrected; never its organisation, category,
  // kind, field or key.
  bulk_mappings: ['value', 'subsidiary_id', 'location_id', 'updated_by', 'updated_at'],
  // The UI language changes at runtime, the user's own (LP3-01, PATCH
  // /me/preferences); the organisation never does (D17). LP4-01: an account
  // is disabled and enabled (D19), Auth's catch-up is flagged (K4) and the
  // reset cooldown kept. PR2: the role is the membership's — the home
  // profile's copy is written by the mirror trigger only.
  profiles: [
    'language',
    'updated_at',
    'disabled_at',
    'sessions_revoked_at',
    'auth_sync_pending_since',
    'auth_sync_generation',
    'recovery_sent_at',
  ],
  // A standard user's ticked categories change in place (inc26-roles-
  // approval-chain, one UPDATE and one audit row), and so does a row's kind
  // (inc26-central-reporter-onboarding C7: a carried-over account's assigned
  // company becomes a grant company, retired by phase3 with `kind` joining the
  // key); a grant's user, company, organisation and kind never do — a grant is
  // added or withdrawn whole. phase3 (D1): a company role is changed in place,
  // one UPDATE and one audit row.
  user_subsidiary_access: ['categories', 'role'],
  membership_notices: ['status', 'last_error_code', 'sent_at'],
  // phase3-round2-foundation: one organisation's access ended (offboarding).
  // PR2: its role (AccessAdminService, the one writer) and its acceptance.
  organisation_memberships: ['role', 'accepted_at', 'acceptance', 'removed_at', 'removed_by'],
  // PR2 (item 22): a kept withdrawal restored; never what it records.
  membership_access_removals: ['restored_at', 'restored_by'],
  // PR2: a generation used, cancelled or superseded, its link's verifier
  // replaced by a delivery attempt, and that delivery's state; never its
  // membership, recipient, issuer, issue time, expiry or audience.
  invitation_issuances: [
    'used_at', 'cancelled_at', 'superseded_at', 'open_key', 'verifier_digest', 'attempts', 'last_attempt_at',
    'sent_at', 'last_error_step', 'last_error_code',
  ],
  // Everything an edit changes; never `id` or `organisation_id`, so not even a
  // bug can move a subsidiary — and every record, file and lock under it — to
  // another tenant. A new column needs its grant here and in a migration.
  subsidiaries: [
    'legal_name',
    'trading_name',
    'location',
    'geography_code',
    'business_area',
    'sector',
    'designated_person',
    'reporting_status',
    'included_scopes',
    'updated_at',
    'contact_email',
    'contact_phone',
    'tracking_granularity',
    // The group tree (inc26-group-tree): a move, a control tick and the two
    // inert fields. Never `node_type` (fixed at creation) or
    // `created_by_role` (written once, at insert).
    'parent_id',
    'control',
    'share_percent',
    'nace_code',
    // PR2: retired from future selection and entry (tree.restructure).
    'retired_at',
    'retired_by',
  ],
  // The consolidation approach (inc26-group-tree, D8) and the row's version;
  // never the organisation's name, country, geography or offboarding.
  // inc26-central-reporter-onboarding (D8): the wizard's finish, set once.
  organisations: ['consolidation_approach', 'updated_at', 'onboarding_completed_at'],
  // What `confirm` writes — and PR C's capture, which freezes unconfirmed —
  // the four columns the guard lets change (TA014); never the organisation,
  // year, version or author.
  inventory_boundaries: ['decision', 'decided_by', 'decided_at', 'frozen_at'],
});

/**
 * The runtime role's way to Storage's catalogue (`storage.objects`): two
 * SECURITY DEFINER functions in `public`, by signature as `oidvectortypes`
 * prints it — `storage:reconcile`'s page of a bucket's keys and its "does the
 * catalogue name this object". It holds no USAGE on `storage` itself (LP1-03
 * granted it; `20261020120000_runtime_storage_readers` took it back):
 * Supabase's own SECURITY DEFINER helpers there pin no search_path, so a
 * caller's temporary type ran as Storage's owner. Checked only where
 * `storage.objects` exists; the API's `CATALOGUE_READERS` lists the same.
 */
export const RUNTIME_CATALOGUE_READERS = Object.freeze([
  'storage_catalogue_page(text, text, text, timestamp with time zone, integer)',
  'storage_catalogue_has(text, text)',
]);

/**
 * The loader's table privileges (LP4-02): the factor library and nothing else
 * — a table not listed here holds none. It reads the library (an identical
 * release already loaded is a no-op, a differing one a refusal) and inserts
 * releases and their rows; no DELETE (a fixture is the owner's to remove).
 */
export const FACTOR_LOADER_TABLE_PRIVILEGES = Object.freeze({
  factor_releases: ['SELECT', 'INSERT'],
  emission_factors: ['SELECT', 'INSERT'],
  unit_conversions: ['SELECT', 'INSERT'],
  factor_parameters: ['SELECT', 'INSERT'],
});

/** A release's seal and its withdrawal: the columns those two changes write. */
export const FACTOR_LOADER_COLUMN_UPDATES = Object.freeze({
  factor_releases: ['sealed_at', 'status', 'withdrawn_at', 'withdrawn_by', 'withdrawal_reason'],
});

const STAFF_DELETE_SIGNATURE = 'delete_setup_organisation(uuid, uuid)';
const STAFF_DELETER = 'tonyai_organisation_deleter';
const RUNTIME_DEFINERS = Object.freeze([...RUNTIME_CATALOGUE_READERS, STAFF_DELETE_SIGNATURE,
  'require_enabled_staff(uuid)', 'set_organisation_archive(uuid, uuid, boolean)']);

const RUNTIME_SPEC = Object.freeze({
  role: RUNTIME_ROLE,
  migration: 'LP1-03',
  bypassrls: true,
  tables: RUNTIME_TABLE_PRIVILEGES,
  everyTableListed: true,
  columnInserts: RUNTIME_COLUMN_INSERTS,
  columnUpdates: RUNTIME_COLUMN_UPDATES,
  outside: {},
  definers: RUNTIME_DEFINERS,
});

const FACTOR_LOADER_SPEC = Object.freeze({
  role: FACTOR_LOADER_ROLE,
  migration: 'LP4-02',
  bypassrls: false,
  tables: FACTOR_LOADER_TABLE_PRIVILEGES,
  everyTableListed: false,
  columnInserts: {},
  columnUpdates: FACTOR_LOADER_COLUMN_UPDATES,
  outside: {},
  definers: [],
});

/**
 * Compares the role in the connected database with the intended privileges.
 * `query(sql)` runs one read-only statement and resolves to its rows. Returns
 * a list of problems — empty when the role is exactly as intended.
 */
export async function checkRuntimeRole(query) {
  return checkRole(query, RUNTIME_SPEC);
}

/**
 * The loader as `checkRuntimeRole` checks the runtime role (LP4-02) — plus
 * the one setting that would undo the library's guards: `SET
 * session_replication_role = replica` turns its load-time triggers off, so
 * the loader may not set it (only a superuser, or a role granted SET on it,
 * may).
 */
export async function checkFactorLoaderRole(query) {
  const problems = await checkRole(query, FACTOR_LOADER_SPEC);
  if (problems.some((p) => p.endsWith('does not exist — is the LP4-02 migration applied?'))) return problems;
  const [{ replica }] = await query(
    `SELECT pg_catalog.has_parameter_privilege('${FACTOR_LOADER_ROLE}', 'session_replication_role', 'SET') AS replica`,
  );
  if (replica) {
    problems.push(`${FACTOR_LOADER_ROLE} may SET session_replication_role — replica mode turns the library's load-time triggers off`);
  }
  return problems;
}

/** Only the deletion routine may run with this role's effective identity. */
export async function checkStaffDeletionRole(query) {
  const [role] = await query(
    `SELECT rolcanlogin, rolinherit, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication,
            oid = (SELECT proowner FROM pg_catalog.pg_proc WHERE oid = to_regprocedure('public.${STAFF_DELETE_SIGNATURE}')) AS owns_routine
       FROM pg_catalog.pg_roles WHERE rolname = '${STAFF_DELETER}'`,
  );
  if (!role) return [`role ${STAFF_DELETER} does not exist`];
  const problems = [];
  for (const attr of ['rolcanlogin', 'rolinherit', 'rolbypassrls', 'rolsuper', 'rolcreaterole', 'rolcreatedb', 'rolreplication']) {
    if (role[attr]) problems.push(`${STAFF_DELETER} has ${attr}`);
  }
  if (!role.owns_routine) problems.push(`${STAFF_DELETER} must own public.${STAFF_DELETE_SIGNATURE}`);
  const memberships = await query(
    `SELECT pg_get_userbyid(member) AS member, pg_get_userbyid(roleid) AS granted_role,
            member = (SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'public.organisations'::regclass) AS table_owner,
            admin_option, inherit_option, set_option
       FROM pg_catalog.pg_auth_members
      WHERE member = '${STAFF_DELETER}'::regrole OR roleid = '${STAFF_DELETER}'::regrole`,
  );
  for (const m of memberships) {
    if (m.granted_role === STAFF_DELETER && m.table_owner && m.admin_option && !m.inherit_option && !m.set_option) continue;
    problems.push(`unexpected role membership: ${m.member} is a member of ${m.granted_role}`);
  }
  return problems;
}

async function checkRole(query, spec) {
  const problems = [];
  const { role } = spec;

  const [attrs] = await query(
    `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolconfig
       FROM pg_roles WHERE rolname = '${role}'`,
  );
  if (!attrs) return [`role ${role} does not exist — is the ${spec.migration} migration applied?`];
  for (const [attr, label] of [
    ['rolsuper', 'SUPERUSER'],
    ['rolcreatedb', 'CREATEDB'],
    ['rolcreaterole', 'CREATEROLE'],
    ['rolreplication', 'REPLICATION'],
  ]) {
    if (attrs[attr]) problems.push(`${role} has ${label}`);
  }
  if (spec.bypassrls && !attrs.rolbypassrls) {
    problems.push(`${role} lacks BYPASSRLS — the API would see no rows and the Storage sweeper would stall`);
  }
  if (!spec.bypassrls && attrs.rolbypassrls) {
    problems.push(`${role} has BYPASSRLS — its policies would no longer bound it`);
  }
  // Settings attached to the role (`ALTER ROLE … SET`) apply to every session
  // it opens — a search_path among them would change what its queries resolve to.
  // `pg_roles.rolconfig` shows only the settings for every database; `ALTER
  // ROLE … IN DATABASE … SET` lives in pg_db_role_setting alone.
  const settings = await query(
    `SELECT array_to_string(s.setconfig, ', ') AS config, s.setdatabase <> 0 AS per_database
       FROM pg_db_role_setting s WHERE s.setrole = (SELECT oid FROM pg_roles WHERE rolname = '${role}')`,
  );
  for (const { config, per_database } of settings) {
    problems.push(`${role} carries role settings${per_database ? ' for a database' : ''}: ${config}`);
  }

  const memberships = await query(
    `SELECT r.rolname FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.roleid
      WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = '${role}')`,
  );
  for (const m of memberships) problems.push(`${role} is a member of ${m.rolname}`);
  // Who may act AS the role: only its creator, with ADMIN and neither
  // INHERIT nor SET (PostgreSQL 16's grant to a CREATEROLE creator).
  const members = await query(
    `SELECT r.rolname, m.inherit_option, m.set_option FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.member
      WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = '${role}')`,
  );
  for (const m of members) {
    if (m.inherit_option || m.set_option) problems.push(`${m.rolname} may act as ${role} (INHERIT or SET)`);
  }

  const owned = await query(
    `SELECT 'relation ' || c.relname AS what FROM pg_class c WHERE c.relowner = '${role}'::regrole
     UNION ALL SELECT 'schema ' || n.nspname FROM pg_namespace n WHERE n.nspowner = '${role}'::regrole
     UNION ALL SELECT 'function ' || p.proname FROM pg_proc p WHERE p.proowner = '${role}'::regrole`,
  );
  for (const o of owned) problems.push(`${role} owns ${o.what}`);

  const [schema] = await query(
    `SELECT has_schema_privilege('${role}', 'public', 'USAGE') AS usage,
            has_schema_privilege('${role}', 'public', 'CREATE') AS create_,
            has_database_privilege('${role}', current_database(), 'CREATE') AS createdb_obj`,
  );
  if (!schema.usage) problems.push(`${role} lacks USAGE on schema public`);
  if (schema.create_) problems.push(`${role} can CREATE in schema public`);
  if (schema.createdb_obj) problems.push(`${role} can CREATE schemas in this database`);

  const tables = await query(
    `SELECT c.relname AS name, c.relforcerowsecurity AS forced
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
  );
  const expectedTables = new Set(Object.keys(spec.tables));
  for (const { name, forced } of tables) {
    if (forced) problems.push(`public.${name} has FORCE ROW LEVEL SECURITY`);
    if (!expectedTables.delete(name) && spec.everyTableListed) {
      problems.push(`public.${name} has no entry in RUNTIME_TABLE_PRIVILEGES — decide the runtime's privileges for it`);
      continue;
    }
    const expected = new Set(spec.tables[name] ?? []);
    const rows = await query(
      `SELECT ${PRIVILEGES.map((p) => `has_table_privilege('${role}', 'public.${name}', '${p}') AS "${p}"`).join(', ')}`,
    );
    for (const p of PRIVILEGES) {
      if (rows[0][p] && !expected.has(p)) problems.push(`${role} has ${p} on public.${name}`);
      if (!rows[0][p] && expected.has(p)) problems.push(`${role} lacks ${p} on public.${name}`);
    }
    // Column-level grants are invisible to has_table_privilege: `INSERT (…)` on
    // `profiles` or `SELECT (migration_name)` on `_prisma_migrations` would
    // pass the loop above (`qa-auditor`).
    for (const p of ['SELECT', 'REFERENCES']) {
      if (expected.has(p)) continue;
      const [{ any }] = await query(`SELECT has_any_column_privilege('${role}', 'public.${name}', '${p}') AS any`);
      if (any) problems.push(`${role} has column-level ${p} on public.${name}`);
    }
    // INSERT and UPDATE may be granted per column instead — exactly the listed
    // columns (LP4-01's profile INSERT, LP1-03's profile and subsidiary UPDATE).
    for (const [p, listed] of [
      ['INSERT', spec.columnInserts],
      ['UPDATE', spec.columnUpdates],
    ]) {
      if (expected.has(p)) continue;
      const allowed = new Set(listed[name] ?? []);
      const cols = await query(
        `SELECT a.attname AS col, has_column_privilege('${role}', 'public.${name}', a.attname, '${p}') AS can
           FROM pg_attribute a
          WHERE a.attrelid = 'public.${name}'::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
      );
      for (const { col, can } of cols) {
        if (can && !allowed.has(col)) problems.push(`${role} can ${p} public.${name}.${col}`);
        if (!can && allowed.has(col)) problems.push(`${role} cannot ${p} public.${name}.${col}`);
      }
    }
  }
  for (const missing of expectedTables) problems.push(`${role}'s table privileges list public.${missing}, which does not exist`);

  for (const [qualified, privileges] of Object.entries(spec.outside)) {
    const [{ exists }] = await query(`SELECT to_regclass('${qualified}') IS NOT NULL AS exists`);
    if (!exists) continue;
    const expected = new Set(privileges);
    const rows = await query(
      `SELECT ${PRIVILEGES.map((p) => `has_table_privilege('${role}', '${qualified}', '${p}') AS "${p}"`).join(', ')}`,
    );
    for (const p of PRIVILEGES) {
      if (rows[0][p] && !expected.has(p)) problems.push(`${role} has ${p} on ${qualified}`);
      if (!rows[0][p] && expected.has(p)) problems.push(`${role} lacks ${p} on ${qualified}`);
    }
  }

  // The definers in `public` the role calls (the runtime role's readers of
  // Storage's catalogue): present, still SECURITY DEFINER, and its to EXECUTE
  // — where the catalogue exists. Their path and owner are
  // checkFunctionSearchPaths' and checkFunctionExecutors'. Looked up in the
  // catalogues by name: `to_regclass('storage.objects')` needs the USAGE on
  // `storage` the role no longer holds, and the check runs as the role too.
  if (spec.definers.length > 0) {
    const readers = await query(
      `SELECT x.signature AS "signature", p.oid IS NOT NULL AS "present", COALESCE(p.prosecdef, false) AS "definer",
              COALESCE(pg_catalog.has_function_privilege('${role}', p.oid, 'EXECUTE'), false) AS "executes"
         FROM unnest(ARRAY[${sqlList(spec.definers)}]::text[]) AS x(signature)
         LEFT JOIN pg_catalog.pg_proc p
           ON p.pronamespace = 'public'::regnamespace
          AND p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' = x.signature
        WHERE x.signature NOT IN (${sqlList(RUNTIME_CATALOGUE_READERS)}) OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname = 'storage' AND c.relname = 'objects')
        ORDER BY 1`,
    );
    for (const { signature, present, definer, executes } of readers) {
      if (!present) problems.push(`public.${signature} is missing — ${role} requires it`);
      else if (!definer) problems.push(`public.${signature} is not SECURITY DEFINER`);
      else if (!executes) problems.push(`${role} lacks EXECUTE on public.${signature}`);
    }
  }

  // Outside `public` the role should reach nothing it was granted on its own
  // — `storage` included; what every role inherits from PUBLIC is reported
  // by `runtimeRoleExposures` instead (the platform's grants, not ours).
  for (const row of await outsideReach(query, spec)) {
    if (!row.viaPublic) problems.push(`${role} was granted ${row.what}`);
  }
  return problems;
}

const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema'];
const RELATION_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];
const sqlList = (xs) => xs.map((x) => `'${x}'`).join(', ');

/**
 * Everything the role can reach beyond its declared grants (the tables of
 * `public`, checked against RUNTIME_TABLE_PRIVILEGES, and the definers it
 * calls, RUNTIME_CATALOGUE_READERS): USAGE or CREATE on a schema — `storage`
 * like any other; any privilege, table or column level, on a relation of a
 * schema it can use — in `public` the relations that are not tables; EXECUTE
 * on a SECURITY DEFINER function there.
 * Each privilege is marked `viaPublic` only when PUBLIC itself holds THAT
 * privilege, so a grant this repository made cannot hide behind an unrelated
 * PUBLIC entry in the same ACL (`security-rls` round 2).
 */
async function outsideReach(query, spec) {
  const { role } = spec;
  const declared = new Set(
    Object.entries(spec.outside).flatMap(([rel, privileges]) => privileges.map((p) => `${rel}:${p}`)),
  );
  const out = [];
  const schemas = await query(
    `SELECT n.nspname AS name, n.oid::int AS oid,
            has_schema_privilege('${role}', n.oid, 'USAGE') AS usage,
            has_schema_privilege('public', n.oid, 'USAGE') AS usage_public,
            has_schema_privilege('${role}', n.oid, 'CREATE') AS create_,
            has_schema_privilege('public', n.oid, 'CREATE') AS create_public
       FROM pg_namespace n
      WHERE n.nspname NOT IN (${sqlList(SYSTEM_SCHEMAS)})
        AND n.nspname NOT LIKE 'pg\\_%'
        AND (has_schema_privilege('${role}', n.oid, 'USAGE') OR has_schema_privilege('${role}', n.oid, 'CREATE'))
      ORDER BY 1`,
  );
  for (const { name, usage, usage_public, create_, create_public } of schemas) {
    // `public` is checked above, as a problem whoever granted it.
    if (create_ && name !== 'public') out.push({ what: `CREATE on schema ${name}`, viaPublic: create_public });
    if (!usage) continue;
    if (name !== 'public') out.push({ what: `USAGE on schema ${name}`, viaPublic: usage_public });
    const kinds = name === 'public' ? ['v', 'm', 'S', 'f'] : ['r', 'p', 'v', 'm', 'S', 'f'];
    const reach = await query(
      `SELECT c.relname AS rel, x.priv, false AS column_level, has_table_privilege('public', c.oid, x.priv) AS via_public
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN unnest(ARRAY[${sqlList(RELATION_PRIVILEGES)}]) AS x(priv)
        WHERE n.nspname = '${name}' AND c.relkind IN (${sqlList(kinds)})
          AND has_table_privilege('${role}', c.oid, x.priv)
       UNION ALL
       SELECT c.relname, x.priv, true, has_any_column_privilege('public', c.oid, x.priv)
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN unnest(ARRAY[${sqlList(COLUMN_PRIVILEGES)}]) AS x(priv)
        WHERE n.nspname = '${name}' AND c.relkind IN (${sqlList(kinds.filter((k) => k !== 'S'))})
          AND NOT has_table_privilege('${role}', c.oid, x.priv)
          AND has_any_column_privilege('${role}', c.oid, x.priv)
        ORDER BY 1, 2`,
    );
    const grouped = new Map();
    for (const { rel, priv, column_level, via_public } of reach) {
      if (!column_level && declared.has(`${name}.${rel}:${priv}`)) continue;
      const key = `${rel}|${column_level}|${via_public}`;
      const entry = grouped.get(key) ?? { rel, column_level, via_public, privs: [] };
      entry.privs.push(priv);
      grouped.set(key, entry);
    }
    for (const { rel, column_level, via_public, privs } of grouped.values()) {
      out.push({
        what: `${privs.join(',')}${column_level ? ' (column-level)' : ''} on ${name}.${rel}`,
        viaPublic: via_public,
      });
    }
    const definers = await query(
      `SELECT p.proname AS fn, p.proname || '(' || oidvectortypes(p.proargtypes) || ')' AS signature,
              has_function_privilege('public', p.oid, 'EXECUTE') AS via_public
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${name}' AND p.prosecdef AND has_function_privilege('${role}', p.oid, 'EXECUTE')
        ORDER BY 1, 2`,
    );
    for (const { fn, signature, via_public } of definers) {
      if (name === 'public' && spec.definers.includes(signature)) continue;
      out.push({ what: `EXECUTE on SECURITY DEFINER ${name}.${fn}()`, viaPublic: via_public });
    }
  }
  return out;
}

/**
 * What the runtime role can reach outside its own grants because PUBLIC holds
 * it — granted by the platform (Supabase's `pg_net` tables), not by this
 * repository, and not revocable by the owner. Reported,
 * not failed: in a deployed environment each line is a reason to disable the
 * extension or to have the platform revoke the grant.
 */
export async function runtimeRoleExposures(query) {
  return (await outsideReach(query, RUNTIME_SPEC)).filter((r) => r.viaPublic).map((r) => `${r.what} (via PUBLIC)`);
}

/** The same for the factor loader (LP4-02). */
export async function factorLoaderExposures(query) {
  return (await outsideReach(query, FACTOR_LOADER_SPEC)).filter((r) => r.viaPublic).map((r) => `${r.what} (via PUBLIC)`);
}

const LIBRARY_TABLES = Object.freeze(['factor_releases', 'emission_factors', 'unit_conversions', 'factor_parameters']);

/**
 * Who may write the factor library (LP4-02): its loader (exactly
 * FACTOR_LOADER_TABLE_PRIVILEGES and FACTOR_LOADER_COLUMN_UPDATES, which
 * `checkFactorLoaderRole` holds it to) and the owner — nobody else, at table
 * or column level, PUBLIC included. Read from the ACLs themselves, so a role
 * this repository never heard of is named too; a member of the loader is
 * named by `checkFactorLoaderRole`.
 */
export async function checkLibraryWriters(query) {
  // And any table in public with a key to a release — a library table added
  // later is born writable by the service role (the owner's default
  // privileges), so it is held to the library's writers until someone decides
  // otherwise. (Only direct references; Open questions, "LP4-02 follow-ups".)
  const referencing = await query(
    `SELECT DISTINCT c.relname AS "table"
       FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
      WHERE k.contype = 'f' AND k.confrelid = 'public.factor_releases'::pg_catalog.regclass`,
  );
  const names = [...new Set([...LIBRARY_TABLES, ...referencing.map((r) => r.table)])];
  const tables = names.map((t) => `'public.${t}'::pg_catalog.regclass`).join(', ');
  const rows = await query(
    `SELECT c.relname AS "table", CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(x.grantee) END AS "grantee",
            x.privilege_type AS "priv", false AS "columnLevel"
       FROM pg_catalog.pg_class c,
            LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) x
      WHERE c.oid IN (${tables}) AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE') AND x.grantee <> c.relowner
     UNION
     SELECT c.relname, CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(x.grantee) END,
            x.privilege_type, true
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid,
            LATERAL pg_catalog.aclexplode(a.attacl) x
      WHERE c.oid IN (${tables}) AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
        AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE') AND x.grantee <> c.relowner
      ORDER BY 1, 2, 3, 4`,
  );
  return rows
    .filter((r) => r.grantee !== FACTOR_LOADER_ROLE)
    .map(
      (r) =>
        `${r.grantee} may ${r.priv} public.${r.table}${r.columnLevel ? ' (column-level)' : ''} — the factor library is written by its loader and the owner alone`,
    );
}

/**
 * The data the keys and policies are meant to keep true, checked as data: a
 * session in replica mode (a restore, `session_replication_role = replica`)
 * skips foreign-key triggers, so a restored database can hold what no write
 * path could create. Run after every restore.
 */
export async function checkTenantInvariants(query) {
  const [{ n }] = await query(
    `SELECT count(*)::int AS n
       FROM user_subsidiary_access usa
       LEFT JOIN profiles p ON p.id = usa.user_id
       -- phase3-round2-foundation: a row belongs to a membership of its own
       -- organisation (the composite key), not to the profile's home.
       LEFT JOIN organisation_memberships m ON m.profile_id = usa.user_id AND m.organisation_id = usa.organisation_id
       LEFT JOIN subsidiaries s ON s.id = usa.subsidiary_id
      WHERE p.id IS NULL OR m.profile_id IS NULL OR s.id IS NULL
         OR s.organisation_id IS DISTINCT FROM usa.organisation_id`,
  );
  // The slot rule (`activity_records_slot_kind`) steps aside for a restore's
  // inserts: a slot holding typed records and an untyped one counts a fuel
  // twice.
  const [{ slots }] = await query(
    `SELECT count(*)::int AS slots FROM (
       SELECT 1 FROM activity_records
        WHERE status <> 'voided'
        GROUP BY subsidiary_id, location_id, reporting_year, reporting_period, period_value, category
       HAVING bool_or(activity_type IS NULL) AND bool_or(activity_type IS NOT NULL)
     ) mixed`,
  );
  return [
    ...(n > 0 ? [`${n} user_subsidiary_access row(s) cross an organisation or point at nothing`] : []),
    ...(slots > 0 ? [`${slots} activity_records slot(s) hold typed records and an untyped one`] : []),
  ];
}

const TABLE_VERBS = "('TRIGGER', 'TRUNCATE', 'REFERENCES', 'MAINTAIN')";
const OWNER_OF_OUR_TABLES = "(SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = 'public.activity_records'::regclass)";

/**
 * What a new object of `objtype` ('r' table, 'f' function) in `public` is born
 * granting, per role that could create it: every role with CREATE on the
 * schema, every role holding a default privilege in it, and the owner of our
 * tables. A role's global default replaces PostgreSQL's built-in one (for a
 * function: EXECUTE to PUBLIC) and its per-schema default adds to that, so
 * both are read — the per-schema one alone cannot show what a new object
 * gets. `ours` marks the role that owns the schema's tables (the migrations'
 * role); another creator's defaults — Supabase's `supabase_admin` — are the
 * platform's, out of a migration's reach (`platformDefaultPrivileges`).
 */
async function publicDefaultGrants(query, objtype, privileges) {
  return query(
    `WITH creators AS (
       SELECT r.oid AS role FROM pg_catalog.pg_roles r WHERE pg_catalog.has_schema_privilege(r.oid, 'public', 'CREATE')
        UNION
       SELECT d.defaclrole FROM pg_catalog.pg_default_acl d WHERE d.defaclnamespace = 'public'::regnamespace
        UNION
       SELECT ${OWNER_OF_OUR_TABLES}
     ), born AS (
       SELECT c.role, COALESCE(g.defaclacl, pg_catalog.acldefault('${objtype}', c.role)) AS acl
         FROM creators c
         LEFT JOIN pg_catalog.pg_default_acl g
           ON g.defaclrole = c.role AND g.defaclnamespace = 0 AND g.defaclobjtype = '${objtype}'
       UNION ALL
       SELECT d.defaclrole, d.defaclacl FROM pg_catalog.pg_default_acl d
        WHERE d.defaclnamespace = 'public'::regnamespace AND d.defaclobjtype = '${objtype}'
     )
     SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS "grantee",
            pg_catalog.pg_get_userbyid(b.role) AS "creator", a.privilege_type AS "privilege",
            b.role = ${OWNER_OF_OUR_TABLES} AS "ours"
       FROM born b, LATERAL pg_catalog.aclexplode(b.acl) a
      WHERE a.privilege_type IN ${privileges} AND a.grantee <> b.role
      ORDER BY 2, 1, 3`,
  );
}

/**
 * Table-level verbs no role but a table's owner may hold in `public`, now or
 * by default privilege: TRIGGER (a trigger on any table a referential action
 * reaches runs as the owner — PostgreSQL runs those actions as the owner — so
 * past every guard that trusts it), TRUNCATE (past every row guard),
 * REFERENCES and MAINTAIN. Supabase's default privileges grant all four to
 * anon, authenticated and the service role; the LP3-03 migration takes them
 * back. A failure here is a default of the role that owns the schema's tables
 * (the migrations' role), global or per-schema; another creator's are named by
 * `platformDefaultPrivileges` — no migration can change them, and no table of
 * ours is created by it.
 */
export async function checkTableLevelGrants(query) {
  const granted = await query(
    `SELECT c.relname AS "table", CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS "grantee",
            a.privilege_type AS "privilege"
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
            LATERAL pg_catalog.aclexplode(c.relacl) a
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND a.privilege_type IN ${TABLE_VERBS} AND a.grantee <> c.relowner
      ORDER BY 1, 2, 3`,
  );
  const defaults = (await publicDefaultGrants(query, 'r', TABLE_VERBS)).filter((d) => d.ours);
  return [
    ...granted.map((g) => `${g.grantee} holds ${g.privilege} on public.${g.table} — only its owner may`),
    ...defaults.map((d) => `${d.grantee} is granted ${d.privilege} on every new public table ${d.creator} creates — only its owner may hold it`),
  ];
}

/**
 * The roles a client connects as or becomes: PostgREST's login and the three
 * roles it switches to. The runtime role is held tighter by `checkRuntimeRole`
 * (a member of no role, no CREATE in `public`).
 */
const CLIENT_ROLES = Object.freeze(['anon', 'authenticated', 'service_role', 'authenticator']);

/**
 * Functions in `public` a client may call, keyed by signature — the name and
 * argument types as `oidvectortypes` prints them, `name(uuid, text)`, so an
 * overload is not let through by its name — with the roles that may.
 * PostgREST exposes every function a role may EXECUTE at `/rpc`; one added
 * here says who calls it and why.
 */
export const CLIENT_CALLABLE_FUNCTIONS = Object.freeze({
  // Pure sector-name normalisation for the API's company tree query.
  'chart_sector_key(text)': Object.freeze([RUNTIME_ROLE]),
  'company_branch(uuid, uuid)': Object.freeze([RUNTIME_ROLE]),
  'current_company_branches()': Object.freeze(['authenticated']),
  // Personal selector reads check the notice gate and the caller's live target.
  'can_read_selector_preference(uuid, uuid)': Object.freeze(['authenticated']),
  // phase3 review F3: the closed-category mask (design D7) the SELECT policies
  // apply to a company's own standard users. The policies call it as the
  // reading role, so `authenticated` executes it; it answers only a caller
  // holding a company row in the company named, which `GET /me`
  // (`closedCategories`) already tells it.
  'category_entered_by_central_reporter(uuid, text)': Object.freeze(['authenticated']),
  // phase3-round2-foundation: the caller's one active membership, which every
  // client read policy reads in place of `profiles`. It answers only the
  // caller's own id, organisation and role there — what `GET /me` tells it —
  // and nothing for an identity with several active memberships.
  'current_identity_has_reviewed_notices()': Object.freeze(['authenticated']),
  'tenant_principal()': Object.freeze(['authenticated']),
});

/**
 * EXECUTE on every function in `public` — what attaching a trigger function to
 * a table requires, and what PostgREST's `/rpc` serves — for its owner alone,
 * now and by default; and that owner the one that owns the schema's tables (a
 * function another role owns is that role's to run, attach and replace).
 * PostgreSQL grants EXECUTE to PUBLIC on creation and Supabase's default
 * privileges to anon, authenticated and the service role; a SECURITY DEFINER
 * event writer attached to a table of the caller's own would write forged rows
 * into the library's record as the owner. No function there is meant for a
 * client but those the policies call as the reading role (`clientCallable`,
 * CLIENT_CALLABLE_FUNCTIONS by default: the closed-category mask), and a
 * trigger fires without its function's EXECUTE.
 * The runtime role — no client: no client may act as it — runs its readers of
 * Storage's catalogue (RUNTIME_CATALOGUE_READERS), and nothing else there.
 * A client role (CLIENT_ROLES) is held to more than its ACL entries. It may own
 * nothing an owner's power flows from — the database, the schema `public`, a
 * relation, a type or a function there (a type's owner may rename an enum's
 * values or drop it with the columns that use it) — and be a member of no role
 * that does, nor of
 * the runtime role (BYPASSRLS): through any chain of grants, INHERIT or SET, or
 * ADMIN alone, which lets it grant itself the rest (`has_function_privilege`
 * sees only what is inherited). And it may create nothing there, by its own
 * CREATE or a role's it is a member of: what it created would be its own to
 * run, attach and grant.
 */
export async function checkFunctionExecutors(query, clientCallable = CLIENT_CALLABLE_FUNCTIONS) {
  const executors = await query(
    `SELECT p.proname AS "fn", pg_catalog.pg_get_function_identity_arguments(p.oid) AS "args",
            p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' AS "signature",
            p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AS "trigger",
            CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS "grantee"
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace,
            LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
      WHERE n.nspname = 'public'
        AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
      ORDER BY 1, 2, 4`,
  );
  const owners = await query(
    `SELECT p.proname AS "fn", pg_catalog.pg_get_function_identity_arguments(p.oid) AS "args",
            pg_catalog.pg_get_userbyid(p.proowner) AS "owner"
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proowner <> ${OWNER_OF_OUR_TABLES}
        AND NOT (p.oid = 'public.delete_setup_organisation(uuid, uuid)'::regprocedure
                 AND p.proowner = 'tonyai_organisation_deleter'::regrole)
      ORDER BY 1, 2`,
  );
  const actsAs = await query(
    `SELECT c.rolname AS "client", pg_catalog.pg_get_userbyid(o.role) AS "owner",
            c.oid = o.role AS "itself", o.role = '${RUNTIME_ROLE}'::regrole AS "runtime",
            o.role = pg_catalog.to_regrole('${FACTOR_LOADER_ROLE}') AS "loader"
       FROM pg_catalog.pg_roles c,
            (SELECT ${OWNER_OF_OUR_TABLES} AS role
              UNION SELECT d.datdba FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()
              UNION SELECT n.nspowner FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public'
              UNION SELECT k.relowner FROM pg_catalog.pg_class k WHERE k.relnamespace = 'public'::regnamespace
              UNION SELECT t.typowner FROM pg_catalog.pg_type t WHERE t.typnamespace = 'public'::regnamespace
              UNION SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace
              UNION SELECT '${RUNTIME_ROLE}'::regrole
              UNION SELECT pg_catalog.to_regrole('${FACTOR_LOADER_ROLE}')) o
      WHERE c.rolname IN (${sqlList(CLIENT_ROLES)})
        AND pg_catalog.pg_has_role(c.oid, o.role, 'MEMBER')
      ORDER BY 1, 2`,
  );
  const creators = await query(
    `SELECT c.rolname AS "client", pg_catalog.pg_get_userbyid(r.oid) AS "via"
       FROM pg_catalog.pg_roles c, pg_catalog.pg_roles r
      WHERE c.rolname IN (${sqlList(CLIENT_ROLES)})
        AND pg_catalog.pg_has_role(c.oid, r.oid, 'MEMBER')
        AND pg_catalog.has_schema_privilege(r.oid, 'public', 'CREATE')
      ORDER BY 1, 2`,
  );
  const defaults = (await publicDefaultGrants(query, 'f', "('EXECUTE')")).filter((d) => d.ours);
  return [
    ...owners.map((o) => `public.${o.fn}(${o.args ?? ''}) is owned by ${o.owner} — who may run, attach, alter and drop it; only the owner of the schema's tables may own one`),
    ...actsAs.map((a) =>
      a.itself
        ? `${a.client} owns the database, the schema public or something in it — it may alter, disable or drop it; no client may own one`
        : a.runtime
          ? `${a.client} can act as ${a.owner} (a member — inherited, by SET ROLE or by ADMIN), the API's role — BYPASSRLS and its every grant; no client may be`
          : a.loader
            ? `${a.client} can act as ${a.owner} (a member — inherited, by SET ROLE or by ADMIN), the factor library's loader — it loads, seals and withdraws releases; no client may be`
            : `${a.client} can act as ${a.owner} (a member — inherited, by SET ROLE or by ADMIN), an owner in public or of the database — it may alter, disable or drop what that role owns; no client may be`,
    ),
    ...creators.map(
      (c) => `${c.client} may create in public${c.via === c.client ? '' : ` as ${c.via}`} — a function it creates there is its own to run, attach and grant; no client may`,
    ),
    ...executors
      .filter((e) => !(Object.hasOwn(clientCallable, e.signature) && clientCallable[e.signature].includes(e.grantee)))
      .filter((e) => !(e.grantee === RUNTIME_ROLE && !e.trigger && RUNTIME_DEFINERS.includes(e.signature)))
      .filter((e) => !(e.grantee === STAFF_DELETER && e.signature === 'lock_organisation_lifecycle(uuid)' && !e.trigger))
      .map(
        (e) =>
          `${e.grantee} may EXECUTE public.${e.fn}(${e.args ?? ''}) — ${e.trigger ? 'attach it to a table of its own' : 'call it, through /rpc too'}; only its owner may`,
      ),
    ...defaults.map((d) => `${d.grantee} may EXECUTE every new public function ${d.creator} creates — only its owner may`),
  ];
}

/**
 * The default privileges in `public` of every creator but the migrations'
 * role — Supabase's `supabase_admin`, the platform's, which no migration can
 * change, and `pg_database_owner` where it owns the schema — reported, not
 * failed. No table or function of ours is created by either; on staging or
 * production each line is a question for the platform.
 */
export async function platformDefaultPrivileges(query) {
  const rows = [
    ...(await publicDefaultGrants(query, 'r', TABLE_VERBS)).map((r) => ({ ...r, kind: 'table' })),
    ...(await publicDefaultGrants(query, 'f', "('EXECUTE')")).map((r) => ({ ...r, kind: 'function' })),
  ].filter((r) => !r.ours);
  const grouped = new Map();
  for (const { creator, grantee, privilege, kind } of rows) {
    const key = `${creator}|${kind}|${grantee}`;
    const entry = grouped.get(key) ?? { creator, grantee, kind, privileges: [] };
    entry.privileges.push(privilege);
    grouped.set(key, entry);
  }
  return [...grouped.values()].map(
    (g) => `${g.grantee} is granted ${g.privileges.join(', ')} on every new public ${g.kind} ${g.creator} creates`,
  );
}

/**
 * The integrity triggers the LP3-03 and LP4-01 migrations install: each must
 * exist, be ENABLE ALWAYS (`tgenabled = 'A'`, firing in replica mode too, so a
 * restore cannot slip past it), fire on exactly its events, and run its own
 * function with exactly the body the migrations define. A trigger disabled,
 * dropped, re-created on fewer events or pointed at an emptied function is a
 * silent hole: the snapshot of an approved record becomes editable, a loaded
 * factor rewritable, or a tenant deletable by a client.
 *
 * `type` is `pg_trigger.tgtype`: ROW 1, BEFORE 2, INSERT 4, DELETE 8,
 * UPDATE 16, TRUNCATE 32.
 */
const ROW = 1;
const BEFORE = 2;
const ON = { insert: 4, delete: 8, update: 16, truncate: 32 };
/** The rows of an inventory boundary version (LP3-04 PR B), below its header. */
const INVENTORY_BOUNDARY_ROW_TABLES = Object.freeze([
  'inventory_boundary_subsidiaries',
  'inventory_boundary_sites',
  'inventory_attribution_policies',
  'inventory_applicability_cells',
  'inventory_sources',
]);
export const INTEGRITY_TRIGGERS = Object.freeze([
  ...[
    'organisations', 'profiles', 'subsidiaries', 'locations', 'activity_records', 'import_batches', 'evidence',
    'subsidiary_logos', 'evidence_readings', 'activity_record_evidence', 'period_locks', 'targets',
    'subsidiary_denominators', 'network_gas_compositions', 'user_subsidiary_access', 'audit_log', 'storage_intents',
    'inventory_boundaries', 'inventory_boundary_subsidiaries', 'inventory_boundary_sites', 'inventory_attribution_policies',
    'inventory_applicability_cells', 'inventory_sources', 'report_datasets', 'report_issuances', 'fuel_accounts',
    'fuel_batches', 'fuel_dedupe_keys', 'fuel_rows', 'bulk_rows', 'bulk_mappings', 'membership_notices',
    'organisation_memberships', 'membership_access_removals', 'invitation_issuances', 'review_assignments',
    'boundary_declarations', 'boundary_declaration_entities', 'boundary_declaration_policies', 'boundary_declaration_cells',
    'boundary_declaration_sources', 'reporting_year_closures', 'reporting_year_closure_exclusions',
    'reporting_year_revisions', 'chart_sector_colours'
  ].map(table => ({ table, trigger: 'guard_archived_tenant_write', fn: 'guard_archived_tenant_write',
    type: ROW | ON.insert | ON.update | ON.delete, definer: true })),
  { table: 'activity_records', trigger: 'activity_records_snapshot_immutable', fn: 'activity_records_snapshot_immutable', type: ROW | BEFORE | ON.update },
  { table: 'activity_records', trigger: 'activity_records_slot_kind', fn: 'activity_records_slot_kind', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'activity_records', trigger: 'activity_records_committed_delete', fn: 'activity_records_committed_delete', type: ROW | BEFORE | ON.delete },
  { table: 'audit_log', trigger: 'lock_review_audit_organisation', fn: 'lock_review_audit_organisation', type: ROW | BEFORE | ON.insert, definer: true },
  ...['factor_releases', 'emission_factors', 'unit_conversions', 'factor_parameters'].flatMap((table) => {
    const rows = table === 'factor_releases' ? 'factor_releases' : 'factor_rows';
    return [
      { table, trigger: `${table}_before_insert`, fn: `${rows}_before_insert`, type: ROW | BEFORE | ON.insert },
      { table, trigger: `${table}_before_update`, fn: `${rows}_before_update`, type: ROW | BEFORE | ON.update },
      { table, trigger: `${table}_before_delete`, fn: `${rows}_before_delete`, type: ROW | BEFORE | ON.delete },
      { table, trigger: `${table}_before_truncate`, fn: 'factor_tables_before_truncate', type: BEFORE | ON.truncate },
    ];
  }),
  // The library's record: AFTER triggers, SECURITY DEFINER so the table needs
  // no INSERT grant; and the record's own append-only guards.
  ...[
    ['activity_records', 'guard_record_reporting_year'],
    ['activity_record_evidence', 'guard_evidence_reporting_year'],
    ['fuel_rows', 'guard_packaged_row_reporting_year'],
    ['bulk_rows', 'guard_packaged_row_reporting_year'],
  ].map(([table, fn]) => ({ table, fn, trigger: fn, type: ROW | BEFORE | ON.insert | ON.update | ON.delete, definer: true })),
  ...['boundary_declarations', 'boundary_declaration_cells', 'boundary_declaration_entities', 'boundary_declaration_policies',
    'boundary_declaration_sources'].map(table => ({ table, fn: 'guard_declaration_year', trigger: 'guard_declaration_year',
      type: ROW | BEFORE | ON.insert | ON.update | ON.delete, definer: true })),
  { table: 'reporting_year_closures', fn: 'advance_reporting_year_revision', trigger: 'advance_reporting_year_revision', type: ROW | BEFORE | ON.insert | ON.update, definer: true },
  { table: 'reporting_year_closure_exclusions', fn: 'guard_year_exclusion_insert', trigger: 'guard_year_exclusion_insert', type: ROW | BEFORE | ON.insert, definer: true },
  { table: 'network_gas_compositions', fn: 'guard_record_reporting_year', trigger: 'guard_gas_reporting_year', type: ROW | BEFORE | ON.insert | ON.update, definer: true },
  { table: 'fuel_batches', fn: 'guard_package_reporting_year', trigger: 'guard_package_reporting_year', type: ROW | BEFORE | ON.update | ON.delete, definer: true },
  { table: 'reviewed_notices', trigger: 'reviewed_notice_publication', fn: 'reviewed_notice_publication', type: ROW | BEFORE | ON.insert | ON.update | ON.delete },
  { table: 'factor_releases', trigger: 'lock_factor_release_standing', fn: 'lock_factor_release_standing', type: BEFORE | ON.insert | ON.update | ON.delete, columns: ['status', 'sealed_at'] },
  { table: 'factor_releases', trigger: 'factor_releases_record_event', fn: 'factor_releases_record_event', type: ROW | ON.insert | ON.update | ON.delete, definer: true },
  ...['emission_factors', 'unit_conversions', 'factor_parameters'].flatMap((table) => [
    { table, trigger: `${table}_record_insert`, fn: 'factor_rows_record_event', type: ON.insert, definer: true },
    { table, trigger: `${table}_record_delete`, fn: 'factor_rows_record_event', type: ON.delete, definer: true },
  ]),
  { table: 'factor_release_events', trigger: 'factor_release_events_before_insert', fn: 'factor_release_events_before_insert', type: ROW | BEFORE | ON.insert },
  { table: 'factor_release_events', trigger: 'factor_release_events_before_update', fn: 'factor_release_events_refuse', type: ROW | BEFORE | ON.update },
  { table: 'factor_release_events', trigger: 'factor_release_events_before_delete', fn: 'factor_release_events_refuse', type: ROW | BEFORE | ON.delete },
  { table: 'factor_release_events', trigger: 'factor_release_events_before_truncate', fn: 'factor_tables_before_truncate', type: BEFORE | ON.truncate },
  // LP4-01: who may write a record's lifecycle (born a draft; a status moved
  // only in the API's or the owner's session); an organisation deleted, and a
  // subsidiary moved, by the owner's session alone. `subsidiaries` is guarded
  // (a later BEFORE UPDATE trigger could rewrite NEW.organisation_id after the
  // guard); `organisations` is not: LP1-03's access-removal trigger also lives
  // there (Open questions, "LP3-03 PR B" (20)), and a later trigger cannot
  // undo the guard's refusal.
  { table: 'activity_records', trigger: 'activity_records_lifecycle_writer', fn: 'activity_records_lifecycle_writer', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'organisations', trigger: 'organisation_identity_fixed', fn: 'organisation_identity_fixed', type: ROW | BEFORE | ON.update, columns: ['id'] },
  { table: 'organisations', trigger: 'claim_organisation_identity', fn: 'claim_organisation_identity', type: ROW | ON.insert, definer: true },
  { table: 'organisations', trigger: 'organisations_delete_owner_only', fn: 'organisations_delete_owner_only', type: ROW | BEFORE | ON.delete },
  { table: 'organisations', trigger: 'guard_organisation_archive_state', fn: 'guard_organisation_archive_state', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'subsidiaries', trigger: 'subsidiaries_stay_in_organisation', fn: 'subsidiaries_stay_in_organisation', type: ROW | BEFORE | ON.update },
  // LP4-02: a release left unsealed by its loading transaction is refused at
  // the commit — a constraint trigger, DEFERRABLE INITIALLY DEFERRED.
  { table: 'factor_releases', trigger: 'factor_releases_sealed_at_commit', fn: 'factor_releases_sealed_at_commit', type: ROW | ON.insert, deferred: true },
  ...['inventory_boundary_subsidiaries', 'inventory_boundary_sites'].map(table => ({
    table, trigger: 'boundary_require_live_node', fn: 'boundary_require_live_node', type: ROW | BEFORE | ON.insert, definer: true,
  })),
  ...['subsidiaries', 'locations'].flatMap(table => [
    { table, trigger: 'audit_removed_setup', fn: 'audit_removed_node_setup', type: ROW | BEFORE | ON.delete,
      definer: true, whenClause: "((CURRENT_USER = 'tonyai_runtime'::name))" },
    { table, trigger: 'boundary_remove_open_node', fn: 'boundary_remove_open_node', type: ROW | BEFORE | ON.delete, definer: true },
    { table, trigger: 'boundary_preserve_node_identity', fn: 'boundary_preserve_node_identity', type: ROW | ON.insert | ON.update, definer: true },
  ]),
  // LP3-04 PR B: a frozen inventory boundary version takes no change, the
  // owner's included (TA014) — SECURITY DEFINER, to read its header FOR SHARE
  // and copy the names in as it freezes.
  { table: 'inventory_boundaries', trigger: 'inventory_boundaries_frozen', fn: 'inventory_boundaries_frozen', type: ROW | BEFORE | ON.insert | ON.update | ON.delete, definer: true },
  { table: 'inventory_boundaries', trigger: 'inventory_boundaries_before_truncate', fn: 'inventory_boundary_before_truncate', type: BEFORE | ON.truncate },
  ...INVENTORY_BOUNDARY_ROW_TABLES.flatMap((table) => [
    { table, trigger: `${table}_frozen`, fn: 'inventory_boundary_rows_frozen', type: ROW | BEFORE | ON.insert | ON.update | ON.delete, definer: true },
    { table, trigger: `${table}_before_truncate`, fn: 'inventory_boundary_before_truncate', type: BEFORE | ON.truncate },
  ]),
  // LP3-04 PR C: a retained dataset names a frozen version of its
  // organisation and year, agrees with its own content, and is never changed
  // or deleted but with its organisation (TA016) — SECURITY DEFINER, to read
  // the version and the subsidiaries whoever inserts.
  { table: 'report_datasets', trigger: 'report_datasets_guard', fn: 'report_datasets_guard', type: ROW | BEFORE | ON.insert | ON.update | ON.delete, definer: true },
  { table: 'report_datasets', trigger: 'report_datasets_before_truncate', fn: 'report_datasets_before_truncate', type: BEFORE | ON.truncate },
  // LP3-04 PR D: an issuance issues a retained dataset of its organisation —
  // its identity and read rule the dataset's, a final only of a confirmed
  // inventory with an included obligation and without a coverage gap — and is retained: never updated, nor
  // deleted but with its organisation (TA017) — SECURITY DEFINER, to read the
  // dataset whoever inserts — nor truncated.
  { table: 'report_issuances', trigger: 'report_issuances_guard', fn: 'report_issuances_guard', type: ROW | BEFORE | ON.insert | ON.update | ON.delete, definer: true },
  { table: 'report_issuances', trigger: 'report_issuances_before_truncate', fn: 'report_issuances_before_truncate', type: BEFORE | ON.truncate },
  // LP4-02 (27): a subsidiary's or a site's geography — what its records are
  // priced with — changes in the API's or the owner's session alone (TA015).
  // `locations` is guarded from here on: a later BEFORE UPDATE trigger could
  // change NEW.geography_code after the guard compared it.
  { table: 'subsidiaries', trigger: 'subsidiaries_geography_writer', fn: 'geography_code_writer', type: ROW | BEFORE | ON.update },
  { table: 'locations', trigger: 'locations_geography_writer', fn: 'geography_code_writer', type: ROW | BEFORE | ON.update },
  // inc26-group-tree (D2): the tree's shape — the one root, placement by type,
  // no cycle, no move over records, associates — under an advisory lock per
  // organisation (TA018); and no record, grant or facility for a node that
  // cannot hold one (TA019–TA021). Not narrowed: each returns at once when
  // its columns did not change.
  { table: 'subsidiaries', trigger: 'subsidiaries_tree_shape', fn: 'subsidiaries_tree_shape', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'activity_records', trigger: 'activity_records_entity_open', fn: 'activity_records_entity_open', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'user_subsidiary_access', trigger: 'user_subsidiary_access_assignable', fn: 'user_subsidiary_access_assignable', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'locations', trigger: 'locations_company_holds_records', fn: 'locations_company_holds_records', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'inventory_boundary_subsidiaries', trigger: 'inventory_boundary_subsidiaries_reportable', fn: 'inventory_boundary_subsidiaries_reportable', type: ROW | BEFORE | ON.insert | ON.update },
  // RD9 for every writer: no company with a facility is deleted (TA023), and
  // a facility deleted in the same transaction counts (owner review of WP7).
  { table: 'subsidiaries', trigger: 'subsidiaries_keep_facilities', fn: 'subsidiaries_keep_facilities', type: ROW | BEFORE | ON.delete },
  { table: 'locations', trigger: 'locations_note_removal', fn: 'locations_note_removal', type: ROW | ON.delete },
  // A delete never makes a boundary declaring a closed node current again (TA022).
  { table: 'inventory_boundaries', trigger: 'inventory_boundaries_keep_current_reportable', fn: 'inventory_boundaries_keep_current_reportable', type: ROW | BEFORE | ON.delete },
  // inc26-central-reporter-onboarding (D2, D4, D5): the reporting entity and,
  // from phase3 (D7), the entry party worked out and frozen (TA025), single
  // entry per period on records by stored party (TA026), and a reporting
  // company kept in its organisation (TA027). TA024 (single entry on access
  // rows) is retired by phase3. Not narrowed: each returns at once when its
  // columns did not change.
  // phase3 (D1): an access row belongs to an account with company roles, and
  // a super_admin row presupposes the organisation's masterkey (TA030).
  // phase3-round2-foundation: a definer, reading the API-only memberships for every writer.
  { table: 'user_subsidiary_access', trigger: 'user_subsidiary_access_role_holder', fn: 'user_subsidiary_access_role_holder', type: ROW | BEFORE | ON.insert | ON.update, definer: true },
  // Its profile half: an account holding access rows is not made a masterkey
  // or an auditor. Narrowed by design to UPDATE OF its one column, `role`
  // (`columns`): no other column of a profile can make it organisation-wide.
  { table: 'profiles', trigger: 'profiles_org_role_holds_no_company', fn: 'profiles_org_role_holds_no_company', type: ROW | BEFORE | ON.insert | ON.update, columns: ['role'] },
  // phase3-round2-foundation: TA030 on the membership itself, in each
  // organisation; and the home membership created with its profile, a home
  // move refused and (PR2) a disagreeing direct role write refused, narrowed
  // to the two columns.
  { table: 'organisation_memberships', trigger: 'organisation_memberships_role_holder', fn: 'organisation_memberships_role_holder', type: ROW | BEFORE | ON.insert | ON.update, columns: ['role'] },
  { table: 'profiles', trigger: 'profiles_home_membership', fn: 'profiles_home_membership', type: ROW | ON.insert | ON.update, columns: ['organisation_id', 'role'], definer: true },
  { table: 'subsidiaries', trigger: 'subsidiaries_chart_sectors', fn: 'subsidiary_chart_sectors', type: ROW | ON.insert | ON.update | ON.delete,
    columns: ['sector', 'legal_name', 'trading_name', 'node_type', 'parent_id', 'organisation_id', 'retired_at', 'reporting_status'], definer: true },
  // Every access-row delete keeps what it withdrew (a definer: the runtime
  // role holds no write grant on the removals).
  { table: 'user_subsidiary_access', trigger: 'user_subsidiary_access_removed', fn: 'user_subsidiary_access_removed', type: ROW | ON.delete, definer: true },
  // PR2: the home membership's role mirrored onto its profile.
  { table: 'organisation_memberships', trigger: 'organisation_memberships_home_mirror', fn: 'organisation_memberships_home_mirror', type: ROW | ON.update, columns: ['role'], definer: true },
  // PR2 review (TA032): what a generation, an acceptance and a restore record is
  // final; a retired company takes no child company (TA021's companion).
  { table: 'invitation_issuances', trigger: 'invitation_issuances_final', fn: 'invitation_issuances_final', type: ROW | BEFORE | ON.update },
  { table: 'organisation_memberships', trigger: 'organisation_memberships_acceptance_final', fn: 'organisation_memberships_acceptance_final', type: ROW | BEFORE | ON.update, columns: ['accepted_at', 'acceptance'] },
  { table: 'membership_access_removals', trigger: 'membership_access_removals_restore_final', fn: 'membership_access_removals_restore_final', type: ROW | BEFORE | ON.update, columns: ['restored_at', 'restored_by'] },
  { table: 'subsidiaries', trigger: 'subsidiaries_parent_active', fn: 'subsidiaries_parent_active', type: ROW | BEFORE | ON.insert | ON.update, columns: ['parent_id'] },
  // PR2: the legacy invitation rows are frozen for every writer.
  { table: 'invitations', trigger: 'invitations_retired', fn: 'invitations_retired', type: ROW | BEFORE | ON.insert | ON.update },
  // A company's closure excludes that company only; a closure's scope is fixed.
  { table: 'reporting_year_closure_exclusions', trigger: 'reporting_year_closure_exclusions_in_scope', fn: 'reporting_year_closure_exclusions_in_scope', type: ROW | BEFORE | ON.insert | ON.update, definer: true },
  { table: 'reporting_year_closures', trigger: 'reporting_year_closures_scope_fixed', fn: 'reporting_year_closures_scope_fixed', type: ROW | BEFORE | ON.update },
  // The current declaration follows every statement on a version's tables.
  ...['inventory_boundaries', 'inventory_boundary_subsidiaries', 'inventory_boundary_sites', 'inventory_attribution_policies',
    'inventory_applicability_cells', 'inventory_sources'].map(table => ({
      table, fn: 'guard_legacy_boundary_writer', trigger: 'guard_legacy_boundary_writer', type: BEFORE | ON.insert | ON.update | ON.delete,
    })),
  { table: 'activity_records', trigger: 'activity_records_reporting_entity', fn: 'activity_records_reporting_entity', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'activity_records', trigger: 'activity_records_single_entry', fn: 'activity_records_single_entry', type: ROW | BEFORE | ON.insert | ON.update },
  { table: 'subsidiaries', trigger: 'subsidiaries_reporting_entity_stays', fn: 'subsidiaries_reporting_entity_stays', type: ROW | BEFORE | ON.update },
  // inc28-fuel-bulk (D9): a record's fuel batch fixed after insert (TA028),
  // and a batch's record written only inside a step of that batch, a void and
  // a period lock's flip excepted (TA029).
  { table: 'activity_records', trigger: 'activity_records_fuel_batch_fixed', fn: 'activity_records_fuel_batch_fixed', type: ROW | BEFORE | ON.update },
  { table: 'activity_records', trigger: 'activity_records_fuel_batch_step', fn: 'activity_records_fuel_batch_step', type: ROW | BEFORE | ON.insert | ON.delete | ON.update },
  // phase3-follow-ups-group-a (D3; security review F1; external reviews): an
  // upload's kept file is its own on insert, never moved, and cleared only by a
  // draft's discard; its state moves only from draft to sent or discarded
  // (TA031), whoever writes. Narrowed by design to UPDATE OF those two columns
  // (every insert fires); the table is guarded and its CHECKs pinned.
  { table: 'import_batches', trigger: 'import_batches_storage_path_fixed', fn: 'import_batches_storage_path_fixed', type: ROW | BEFORE | ON.insert | ON.update, columns: ['state', 'storage_path'] },
]);

/**
 * The CHECK constraints the factor model's and the records' guarantees rest on, each with the
 * md5 of its `pg_get_constraintdef` on a database migrated from this
 * repository — so `CHECK (true)` under the same name is a finding, not a pass.
 * A migration that changes one updates its hash here (`runtime-role.int.spec`
 * fails until it does).
 */
export const INTEGRITY_CHECKS = Object.freeze([
  // Existing constraints on tables now protected by the archive trigger.
  ['bulk_mappings', 'bulk_mappings_category_check', 'a075935c2f3130215a7fd46d25f8b52c'],
  ['bulk_mappings', 'bulk_mappings_kind_check', 'd804bcfd404042075355b0e7dc0e94e2'],
  ['bulk_mappings', 'bulk_mappings_updated_check', '8c3de1941e15b24ae45dec96cd136306'],
  ['chart_sector_colours', 'chart_sector_colours_palette_slot_check', '1d25e3c82ffaba66fd29afb1dea1e0e9'],
  ['evidence', 'evidence_sha256_hex', 'c294edbecbbf522ce8f57ec2f6dfa160'],
  ['evidence', 'evidence_source_check', '2f3034d0c0289ebcbe825c606d1f9745'],
  ['evidence_readings', 'evidence_readings_invoices_check', '302c5b3e1b05b3ed45df72fc1947fe3f'],
  ['evidence_readings', 'evidence_readings_page_count_check', '09330dfe301fad9f5cc1bdfa58f05b1d'],
  ['evidence_readings', 'evidence_readings_status_check', 'da0f07d49da31239d8650fbc16ae57d3'],
  ['evidence_readings', 'evidence_readings_version_check', '789ad159aeddbe05f042ad81fe04f37b'],
  ['fuel_accounts', 'fuel_accounts_code_check', 'f330db32ca84d28c4749a96bfb6328e4'],
  ['fuel_accounts', 'fuel_accounts_source_check', '03f5dd8380d367e2b4870626aa8e211b'],
  ['fuel_accounts', 'fuel_accounts_state_check', 'f7700d52ca0f456d6b90b2bbd7c65bba'],
  ['fuel_dedupe_keys', 'fuel_dedupe_keys_secret_check', 'ad9d518c84060d5edbe48db54c640e3f'],
  ['membership_notices', 'membership_notices_companies_check', 'c240d791bf17f81990341c153273a2fa'],
  ['membership_notices', 'membership_notices_status_check', '2b6c7237f2e3cf72d778feeccd800c6d'],
  ['review_assignments', 'review_assignments_queue_check', '9e44c1c50ce6d3f10b74e3095a48151e'],
  ['review_assignments', 'review_assignments_reason_check', '191c306d5fdd8c436adf27773aa76625'],
  ['review_assignments', 'review_assignments_receiver_queue_check', 'cce6db5f586e0eac3dd4909663c75822'],
  ['review_assignments', 'review_assignments_subject_check', 'b27c2e2cf994dee402846b8e343d0999'],
  ['review_assignments', 'review_assignments_submission_count_check', 'bcdf6d0e8979923fcd7c6561ea7d61df'],
  ['subsidiary_logos', 'subsidiary_logos_file_name_check', 'b7caf79b1b80ab289cb97eb3c59a63ad'],
  ['subsidiary_logos', 'subsidiary_logos_mime_type_check', 'adf98ae24d2dacffd40213e65a568f9d'],
  ['subsidiary_logos', 'subsidiary_logos_sha256_check', 'c294edbecbbf522ce8f57ec2f6dfa160'],
  ['subsidiary_logos', 'subsidiary_logos_size_check', '9f56084108a1d730c8f57c9087fd41ac'],
  ['subsidiary_logos', 'subsidiary_logos_storage_path_check', 'a6f8c54bfd31f72cf9852b79002be097'],
  ['network_gas_compositions', 'network_gas_compositions_values_check', '4f92625a5b16d1df855d89c684eee441'],
  ['bulk_rows', 'bulk_rows_period_check', '40f9aa108188fc23b8bd7a772c200576'],
  ['bulk_rows', 'bulk_rows_skip_reason_check', '708c3b24145280c663f7c33f1ac42af6'],
  ['bulk_rows', 'bulk_rows_state_check', '43b91edad4dd42704542d3bab79ddb27'],
  ['bulk_rows', 'bulk_rows_values_check', '5a53b009722a4844e83e497a8922d752'],
  ['fuel_batches', 'fuel_batches_category_check', 'adfdb7d910f7c023992e901884c9ff0e'],
  ['fuel_batches', 'fuel_batches_invoice_ref_check', '9ece984b43e7574c9ecb37896ce08608'],
  ['fuel_batches', 'fuel_batches_sequence_check', 'f35446ca26f17c0b971c8defccd94e71'],
  ['fuel_batches', 'fuel_batches_shape_check', '448d5405a8b7b6c40772cb29adbd1dd3'],
  ['fuel_batches', 'fuel_batches_source_check', '70533fe736618ab48e2d82ccf217e65e'],
  ['fuel_batches', 'fuel_batches_status_check', '9b41335df598d7725e2ca09b3c56d862'],
  ['fuel_batches', 'fuel_batches_submitted_check', 'ad62a1426ae9f1419c9a83daa7d8d643'],
  ['fuel_batches', 'fuel_batches_usage_check', 'cd20ff2dfc5511645f8810702083c3ab'],
  ['fuel_batches', 'fuel_batches_withdrawn_check', '8be5b57548de851b54d791aaac56dd3c'],
  ['fuel_rows', 'fuel_rows_fuel_check', 'c244be5d5189c31a0f2ea07b913d0481'],
  ['fuel_rows', 'fuel_rows_shell_invoice_check', 'f4e4c6016ee97528a32e9ed5636a7597'],
  ['fuel_rows', 'fuel_rows_source_check', '03f5dd8380d367e2b4870626aa8e211b'],
  ['fuel_rows', 'fuel_rows_source_shape_check', '31cb1a17c57d9af28f1a03b9de2eccfb'],
  ['fuel_rows', 'fuel_rows_state_check', '969fc28594eacba57663ec7a7214cb98'],
  ['fuel_rows', 'fuel_rows_state_columns_check', '4cb4e3e382b9f7a26a1b77da06f0027e'],
  ['fuel_rows', 'fuel_rows_usage_check', 'cd20ff2dfc5511645f8810702083c3ab'],
  ['fuel_rows', 'fuel_rows_values_check', '036e2f6438518d186cacdfb6393d914c'],
  // phase3-round2-foundation (item 26): a retirement names its time before its actor.
  ['locations', 'locations_last_operating_month_check', '58021e2bb189040667348cc7e52f45cd'],
  ['locations', 'locations_retired_check', 'af34449b5b951e9c15bcc31d913f66b1'],
  // PR2 review: `invitation_issuances` and `membership_access_removals` carry
  // final-state guards (TA032), so every CHECK of theirs is pinned beside them.
  ['invitation_issuances', 'invitation_issuances_attempts_check', '57637e3c603a1daa1df1cf72d8847a65'],
  ['invitation_issuances', 'invitation_issuances_audience_check', 'bd05265ae652db8e4e8f87d5d2517144'],
  ['invitation_issuances', 'invitation_issuances_bootstrap_origin_check', '243a4900f2542db828c85cad3ff81b95'],
  ['invitation_issuances', 'invitation_issuances_error_pair_check', 'b2db8da1799c6131405f27f2552fcdaa'],
  ['invitation_issuances', 'invitation_issuances_error_step_check', '0c5626e78ddf5329e6fa8158a8e4b8b0'],
  ['invitation_issuances', 'invitation_issuances_expiry_check', '1fe4f87e1b06456c9bcee854ad04a642'],
  ['invitation_issuances', 'invitation_issuances_invited_name_check', '5ea1cd9a1a94410eb473dfe143343442'],
  ['invitation_issuances', 'invitation_issuances_language_check', 'c776b55be64241494c82130484fe6e43'],
  ['invitation_issuances', 'invitation_issuances_open_check', '14a8d4e259bc7b32c44650dab42687dc'],
  ['invitation_issuances', 'invitation_issuances_origin_check', 'c77a0239efbbdf04ace8d5df83d02c90'],
  ['invitation_issuances', 'invitation_issuances_supersedes_check', '9d100329c5b597c53eb0b37c3dc32018'],
  ['invitation_issuances', 'invitation_issuances_terminal_check', 'fdba1f30f4daeded0f01a3ab3e0217b3'],
  ['invitation_issuances', 'invitation_issuances_verifier_check', '5be1d638a899f2ada987880ad6e1e8e5'],
  ['membership_access_removals', 'membership_access_removals_categories_check', '757665f8dd34296f7600095e23f0f7ac'],
  ['membership_access_removals', 'membership_access_removals_kind_check', '8cdae3f33bcf32c660d9f84d4dd9e31d'],
  ['membership_access_removals', 'membership_access_removals_restored_check', 'd52f06a8a34a276bc4e8c198092b73f2'],
  ['membership_access_removals', 'membership_access_removals_role_check', '9c17ba3b949c8ad46efa6abde5cfd540'],
  ['membership_access_removals', 'membership_access_removals_source_check', 'd903750d010447abc035055d38464893'],
  // PR2: a membership's acceptance is null exactly while its invitation is pending.
  ['organisation_memberships', 'organisation_memberships_acceptance_check', '56366c3863ceba07e1524553028aabc1'],
  // phase3-round2-foundation: `invitations` carried the issuance bridge (PR2: frozen by `invitations_retired`), so its
  // CHECKs (LP4-01's state machine) are pinned with it.
  ['invitations', 'invitations_accepted_has_time', 'fac7bc4a4288c592a8fd7d45d5909cad'],
  ['invitations', 'invitations_attempts_non_negative', '57637e3c603a1daa1df1cf72d8847a65'],
  ['invitations', 'invitations_error_paired', 'b2db8da1799c6131405f27f2552fcdaa'],
  ['invitations', 'invitations_error_step_known', '0d4475bbeb919f972e81b8c2d6ac2654'],
  ['invitations', 'invitations_language_supported', 'cad0ea57e601bd22bed0d4192c91b579'],
  ['invitations', 'invitations_revoked_has_time', '94233cc78b714ae551246c7fd7d9769a'],
  ['invitations', 'invitations_sent_has_time', '71a84936dd990602604e315e3a741b07'],
  // phase3-round2-foundation: a closure's scope, its one open key, its reopening; an exclusion's category and reason.
  ['boundary_declaration_cells', 'boundary_declaration_cells_applicability_check', 'ad6a4af0c5148644e3038fedcf2b838a'],
  ['boundary_declaration_cells', 'boundary_declaration_cells_location_key_check', 'f5a5a0a88234d2f1c8c09d476007706d'],
  ['boundary_declaration_entities', 'boundary_declaration_entities_location_key_check', 'f5a5a0a88234d2f1c8c09d476007706d'],
  ['boundary_declaration_entities', 'boundary_declaration_entities_water_company_check', '8cd6f5f3281d281f502fb71817cff6a3'],
  ['boundary_declaration_entities', 'boundary_declaration_entities_months_check', '0cfb87cc9023eba104c2c2d6975c1f89'],
  ['boundary_declaration_policies', 'boundary_declaration_policies_level_check', '584fbf926f5623ee47e8d5e34cfbcf8a'],
  ['boundary_declaration_sources', 'boundary_declaration_sources_applicability_check', 'ad6a4af0c5148644e3038fedcf2b838a'],
  ['boundary_declaration_sources', 'boundary_declaration_sources_location_key_check', 'f5a5a0a88234d2f1c8c09d476007706d'],
  ['boundary_declaration_sources', 'boundary_declaration_sources_mapping_check', '01349e4f86a39bcc74cc700e1b2b215a'],
  ['boundary_declarations', 'boundary_declarations_origin_complete', 'e72d8c66a358b904fa580913b2f3c9a8'],
  ['boundary_declarations', 'boundary_declarations_source_decision_check', '0faf8e2e98212e2b18ee688725e93a23'],
  ['reviewed_notices', 'reviewed_notices_en_check', '14b42f3e8c9374ee66e403f9f79e0134'],
  ['reviewed_notices', 'reviewed_notices_kind_check', '98f73e0ddcc04c52006581b2d5d8451a'],
  ['reviewed_notices', 'reviewed_notices_tr_check', 'bbc1e6557ee40bea60b4385af8d874cc'],
  ['reviewed_notices', 'reviewed_notices_version_check', 'd389fe4546571648e4eb8f5f8393e50e'],
  ['reporting_year_closure_exclusions', 'reporting_year_closure_exclusions_category_check', '2ad4b48a45ee3fb2bbe8c2167ffc30e0'],
  ['reporting_year_closure_exclusions', 'reporting_year_closure_exclusions_reason_check', '6c7d7c64100a9f2d316b71bf6d1b5639'],
  ['reporting_year_closures', 'reporting_year_closures_open_check', 'f3d04a907f930a576075a05ee760b783'],
  ['reporting_year_closures', 'reporting_year_closures_reopen_check', '067e5c586cce16138289d57fb1bec3e6'],
  ['reporting_year_closures', 'reporting_year_closures_scope_check', '2c97cb4a3ac43d0b68f545fe9a7a2086'],
  ['activity_records', 'activity_records_activity_type_check', '209bc4e708c65029678d21cb1c434ea6'],
  // inc28-fuel-bulk (D2, D6): a batch's record is typed, of a fuel category,
  // so the widened slot key holds one untyped record per slot as before.
  ['activity_records', 'activity_records_fuel_batch_typed_check', 'e752bf359c39794abb78b625ebbe7f2b'],
  // LP4-02 (33): what a record says, held for every writer at the door.
  ['activity_records', 'activity_records_activity_value_check', 'eeef9e2c8cf6539c36909ac41432c40a'],
  // LP4-02 (D3): per-record calculation parameters shape; ng-kwh-engine adds
  // Natural Gas's `cvBasis` (20261120120000_ng_kwh_cv_basis); self-gen-model
  // adds Electricity's self-generation block (20261123120000_self_gen_model);
  // uat4-fire-suppression-entry adds the Fire Suppression branch, and the
  // category to the scope, boundary and mapping CHECKs, with dataset schema 3
  // (20261124204348_uat4_fire_suppression).
  ['activity_records', 'activity_records_parameters_check', '4eb00531dbcb1366a8368e713f0d836b'],
  ['activity_records', 'activity_records_period_value_check', 'd15080e375207c7ca22a5777c479af8b'],
  ['activity_records', 'activity_records_scope_check', '0613a3ac57fd8f25dd2804ed6f85629f'],
  ['emission_factors', 'emission_factors_activity_type_check', '93f97c3cb3164b22248b3f9dc0b31bc9'],
  ['emission_factors', 'emission_factors_calorific_basis_check', '87fcf58708e411abac6ea8b86c8ba832'],
  ['emission_factors', 'emission_factors_factor_value_check', '9fd4bc38d56fd6f39cda5c362d62ca79'],
  ['emission_factors', 'emission_factors_gas_check', '98099ec2264bdb41bb798716f68f2471'],
  ['emission_factors', 'emission_factors_gas_coverage_check', 'a074aa7da19f92fe950c538451581817'],
  ['emission_factors', 'emission_factors_scope2_method_check', '491d417be371753abd66161e71bfd365'],
  ['emission_factors', 'emission_factors_scope_check', 'baf79c7460165f52d4d03548c8049f8e'],
  ['factor_release_events', 'factor_release_events_actor_check', '7a4d849bfe1c4906fef80b31a7585182'],
  ['factor_release_events', 'factor_release_events_db_role_check', 'ce62d7745ab1349239767e82684dfa4d'],
  ['factor_release_events', 'factor_release_events_event_check', 'bd339e53208ce61c108c800f8284f170'],
  ['factor_release_events', 'factor_release_events_rows_check', '1501bbfca3f7df329a4bc8fe3eab8dda'],
  ['factor_releases', 'factor_releases_authoritative_provenance_check', '07c31e476a2f5a64d9b7bf843eb69ce1'],
  ['factor_releases', 'factor_releases_fixture_publisher_check', 'f732d504c73b4902273df4dd596bb839'],
  ['factor_releases', 'factor_releases_gwp_set_check', 'f6e24213b9fca85d3a461e21251bc870'],
  ['factor_releases', 'factor_releases_ordinal_check', '6580fa22ba83139e4fd215ea6bc16a65'],
  ['factor_releases', 'factor_releases_placeholder_publisher_check', '8e38e4580950d19e9acc916fd2a67bce'],
  ['factor_releases', 'factor_releases_publisher_check', 'afc8e0acc0331c2027689cefdddc8ee3'],
  ['factor_releases', 'factor_releases_review_after_publication_check', '353156c1deb3822c89c3e2f11821ec78'],
  ['factor_releases', 'factor_releases_source_url_check', '21eb1a772e5e1387ef77a535984e21b3'],
  ['factor_releases', 'factor_releases_status_check', 'fd922ea1cc055a55f0e91a96f486f183'],
  ['factor_releases', 'factor_releases_text_check', 'd23326d88a280c94d486b236f0c12e0b'],
  ['factor_releases', 'factor_releases_withdrawal_check', '4430a3652b1631e86ce68f076eae32a4'],
  ['factor_releases', 'factor_releases_withdrawn_sealed_check', '071f2bdff4397aeabbe9fc0c396e8dc6'],
  ['inventory_applicability_cells', 'inventory_applicability_cells_category_check', '2ad4b48a45ee3fb2bbe8c2167ffc30e0'],
  ['inventory_applicability_cells', 'inventory_applicability_cells_decision_check', '1c7ffcfe38222b37c40d68f642315667'],
  ['inventory_applicability_cells', 'inventory_applicability_cells_location_key_check', 'a12859b8651bbff6733c214dce008b93'],
  ['inventory_attribution_policies', 'inventory_attribution_policies_category_check', '2ad4b48a45ee3fb2bbe8c2167ffc30e0'],
  ['inventory_attribution_policies', 'inventory_attribution_policies_level_check', '584fbf926f5623ee47e8d5e34cfbcf8a'],
  ['inventory_attribution_policies', 'inventory_attribution_policies_period_check', '002fa1bd1e5ae2f5bfc7921603e932bb'],
  ['inventory_boundaries', 'inventory_boundaries_decision_check', 'b1d011288917c94e6edec6e5ccba2e9b'],
  ['inventory_boundaries', 'inventory_boundaries_version_check', '3e5843bf80ef107834bb748fbe091642'],
  ['inventory_boundaries', 'inventory_boundaries_year_check', 'f2002164747518aed94d85ff98c93112'],
  ['inventory_boundary_sites', 'inventory_boundary_sites_frozen_copy_check', '4340b19c70c173cbd9e75c45db21635d'],
  ['inventory_boundary_sites', 'inventory_boundary_sites_location_check', 'efe3320200e78e53721ffa0f886fb792'],
  ['inventory_boundary_sites', 'inventory_boundary_sites_months_check', '0cfb87cc9023eba104c2c2d6975c1f89'],
  ['inventory_boundary_subsidiaries', 'inventory_boundary_subsidiaries_frozen_copy_check', '0cdd3453f7c56d858e22cb0b45c58681'],
  ['inventory_boundary_subsidiaries', 'inventory_boundary_subsidiaries_months_check', '0cfb87cc9023eba104c2c2d6975c1f89'],
  ['inventory_sources', 'inventory_sources_cadence_check', 'c6aa9e325b08a34f32b0f39ae3fd8771'],
  ['inventory_sources', 'inventory_sources_decision_check', '1c7ffcfe38222b37c40d68f642315667'],
  ['inventory_sources', 'inventory_sources_included_key_check', '8dd7ef5d1dcbce5b18d5ce7e1cb88f4a'],
  ['inventory_sources', 'inventory_sources_location_key_check', 'a12859b8651bbff6733c214dce008b93'],
  // calc-engine-v2-1-conformance: R-600a, R-123 and FK-5-1-12 (20261129120000_calc_v2_1_catalogue).
  ['inventory_sources', 'inventory_sources_mapping_check', 'e4025ad366610ebc439fbddccca85fce'],
  ['inventory_sources', 'inventory_sources_name_check', '89abd8a30af4e8ea9fe6138919107443'],
  // LP3-04 PR C: what a retained dataset row is (V5).
  ['report_datasets', 'report_datasets_fingerprint_check', '63204d1bbd98e2266744f4d2a7eb9a0c'],
  ['report_datasets', 'report_datasets_referenced_check', 'a61fe632e52e8c2bc789ca1a3a429491'],
  ['report_datasets', 'report_datasets_schema_check', '03c657e05728974921f5da01327b5c6a'], // Approved-only scope totals: schema 8
  ['report_datasets', 'report_datasets_selection_check', '8ff91db91299eba2a1b97fa4d1533b93'],
  ['report_datasets', 'report_datasets_selection_context_check', '30735b94defd559b810da8a1f204d001'],
  // LP3-04 PR D: what an issuance is — its status and gaps' shapes, its
  // language and template, its fingerprints, its object's key and its read set.
  ['report_issuances', 'report_issuances_canonicalization_check', 'f9b402b94f66d58eb89299b84e9456eb'],
  ['report_issuances', 'report_issuances_dataset_fingerprint_check', '4459873934ba79f6d7b34610fe9a7ef8'],
  ['report_issuances', 'report_issuances_gaps_array_check', 'f40e527582ebbf907428c1ad49141ebb'],
  ['report_issuances', 'report_issuances_gaps_status_check', 'e7cefa81a4d95ad95cbf92cc80ffe08f'],
  ['report_issuances', 'report_issuances_language_check', 'cad0ea57e601bd22bed0d4192c91b579'],
  ['report_issuances', 'report_issuances_referenced_check', 'a61fe632e52e8c2bc789ca1a3a429491'],
  ['report_issuances', 'report_issuances_renderer_check', '679e026076e6eae9e57096ed26efc03c'],
  ['report_issuances', 'report_issuances_sha256_check', 'c294edbecbbf522ce8f57ec2f6dfa160'],
  ['report_issuances', 'report_issuances_size_check', '82e70c3b24094657943fc32f5da06414'],
  ['report_issuances', 'report_issuances_status_check', '919699b71869ebcadb008b9da2bdbf58'],
  ['report_issuances', 'report_issuances_storage_path_check', '906fed3699ccc5799a0237b72131c0e2'],
  ['report_issuances', 'report_issuances_template_check', '5398385fae0fadb0eb85e01ba6376653'],
  ['unit_conversions', 'unit_conversions_activity_type_check', '93f97c3cb3164b22248b3f9dc0b31bc9'],
  ['unit_conversions', 'unit_conversions_calorific_basis_check', '87fcf58708e411abac6ea8b86c8ba832'],
  ['unit_conversions', 'unit_conversions_multiplier_check', 'b44055800a17e765590df1c5c881b412'],
  ['unit_conversions', 'unit_conversions_text_check', '8d2e1321b2663ba9997f792676f25afc'],
  ['unit_conversions', 'unit_conversions_units_check', 'beeb2e7d9604ac1218b01390e2f1e6cb'],
  // LP4-02: factor_parameters CHECKs
  ['factor_parameters', 'factor_parameters_text_check', 'cadaec00182803028e60114b35441b1e'],
  // calc-engine-v2-1-conformance: the network gas composition keys (20261129120000_calc_v2_1_catalogue).
  ['factor_parameters', 'factor_parameters_value_check', '39ba657e7e69e4b0a958cc12ebd05da4'],
  // inc26-group-tree (D2): only the root has no parent, and it is the
  // holding; the share percent is a percentage.
  ['subsidiaries', 'subsidiaries_root_check', '09210997478fc6effe8bb45885cca4f8'],
  ['subsidiaries', 'subsidiaries_share_percent_check', '809fd0c8686e3550c74c384a8ad19770'],
  // PR2: a company's retirement names its time before its actor.
  ['subsidiaries', 'subsidiaries_retired_check', 'af34449b5b951e9c15bcc31d913f66b1'],
  // inc26-central-reporter-onboarding (D3): an access row's two kinds, and a
  // grant row's non-empty category list.
  ['user_subsidiary_access', 'user_subsidiary_access_grant_categories_check', '02361f259a7b2ebc1388f6b3834ad671'],
  ['user_subsidiary_access', 'user_subsidiary_access_kind_check', '891b383edada73300e95a42b978235b3'],
  // phase3 (D1, D7): a row's role is a company role; a record's entry party
  // is one of two parties or none.
  ['user_subsidiary_access', 'user_subsidiary_access_role_check', '91e5d768829de48f6e488d8b45e13e67'],
  ['activity_records', 'activity_records_entry_party_check', '6e909241ad148169c397c8882a2de5aa'],
  // phase3 review F6: `profiles` carries a pinned trigger (TA030's profile
  // half), so its CHECKs are pinned too — the stored address's one spelling
  // (the invitation's lookup and the unique index rest on it) and the
  // supported languages.
  ['profiles', 'profiles_email_normalised', '4c68100fc0b9aa807c5392c9c4a62417'],
  ['profiles', 'profiles_language_supported', 'cad0ea57e601bd22bed0d4192c91b579'],
  // phase3-follow-ups-group-a (D3): `import_batches` carries a pinned trigger
  // (TA031), so its CHECKs are pinned too — the bulk shape, the hash, the
  // sources and their shape, and the draft/sent/discarded states (a draft and a
  // sent bulk upload keep their file). PR2 adds the `intake` state (an upload
  // whose values are still being answered; it keeps its file).
  ['import_batches', 'import_batches_bulk_check', '2db0fa8af795150922f266ae6336baf1'],
  ['import_batches', 'import_batches_sha256_hex', 'c294edbecbbf522ce8f57ec2f6dfa160'],
  ['import_batches', 'import_batches_source_check', 'e938ccd0089df32061051bb6a07f7d99'],
  ['import_batches', 'import_batches_source_shape_check', 'f18a12e86018ab3f7c69983a87a52966'],
  ['import_batches', 'import_batches_state_check', '61e2e0da702900858627862eb7872877'],
]);

/**
 * Functions the triggers call that are not trigger functions themselves —
 * replacing one changes what a trigger records (`db_role`) as surely as
 * replacing the trigger function. Each must keep its migration body and be a
 * SECURITY INVOKER function pinned to search_path pg_catalog, pg_temp (FUNCTION_SEARCH_PATH).
 */
export const INTEGRITY_HELPERS = Object.freeze([{ fn: 'factor_release_events_actor_role', language: 'sql' }]);

const MIGRATIONS_DIR = fileURLToPath(new URL('../prisma/migrations/', import.meta.url));

/**
 * Each trigger function's body as the LAST migration that (re)defines it has
 * it — what `pg_proc.prosrc` must equal, byte for byte.
 */
export function expectedTriggerFunctionBodies(dir = MIGRATIONS_DIR) {
  const bodies = new Map();
  const names = new Set([...INTEGRITY_TRIGGERS.map((t) => t.fn), ...INTEGRITY_HELPERS.map((h) => h.fn)]);
  for (const migration of readdirSync(dir).filter((d) => /^\d/.test(d)).sort()) {
    let sql;
    try {
      sql = readFileSync(`${dir}/${migration}/migration.sql`, 'utf8');
    } catch {
      continue;
    }
    const definition = /CREATE (?:OR REPLACE )?FUNCTION "public"\."([a-z_]+)"\(\)[\s\S]*?AS \$fn\$([\s\S]*?)\$fn\$;/g;
    const parsed = new Set();
    for (const [, name, body] of sql.matchAll(definition)) {
      if (names.has(name)) {
        bodies.set(name, body);
        parsed.add(name);
      }
    }
    // A redefinition written another way (other quoting, another delimiter)
    // must fail here, loudly — not be skipped and later reported as tampering.
    for (const name of names) {
      const mentioned = new RegExp(`CREATE\\s+(OR\\s+REPLACE\\s+)?FUNCTION\\s+[^(]*\\b${name}\\b`, 'i').test(sql);
      if (mentioned && !parsed.has(name)) {
        throw new Error(
          `${migration} defines ${name} in a form the integrity check cannot read; ` +
            `write it as CREATE FUNCTION "public"."${name}"() … AS $fn$ … $fn$;`,
        );
      }
    }
  }
  return bodies;
}

const md5 = (text) => createHash('md5').update(text, 'utf8').digest('hex');

/**
 * The foreign keys of `activity_records` (LP4-01), each with the md5 of its
 * `pg_get_constraintdef` on a database migrated from this repository — so a
 * key re-created under its own name on other columns, or with another action,
 * is a finding. Every key of the table, listed or not, must answer both its
 * parent's delete and a change of the parent's key with RESTRICT or NO ACTION:
 * a referential action runs as the table's owner, whom
 * `activity_records_committed_delete` lets delete a committed record, so an ON
 * DELETE CASCADE or SET NULL would let whoever may delete the parent (a
 * service-role client, the API's role with SQL access) remove or re-file
 * committed records, and an ON UPDATE action would write them. A key dropped
 * is reported too: records could then outlive their subsidiary, or sit at
 * another subsidiary's site. So is a key whose enforcement is switched off: a
 * foreign key is four system triggers — an insert and an update check on
 * `activity_records`, a delete and a key-change action on the parent — and a
 * superuser can disable one, or make it replica-only, while the key's
 * definition and `convalidated` read as before (Codex's review of #159). Each
 * must be present and fire in an ordinary session: ENABLE, as PostgreSQL makes
 * them, or ALWAYS.
 */
export const RECORD_FOREIGN_KEYS = Object.freeze([
  // inc28-fuel-bulk (D1): a record's fuel batch, in the record's company, RESTRICT both ways.
  ['activity_records_fuel_batch_id_subsidiary_id_fkey', '656307a4e11a356e1caf8b9edce80ee7'],
  ['activity_records_import_batch_id_fkey', '7058a8305daff968e129c1e3f0ab5801'],
  ['activity_records_location_id_subsidiary_id_fkey', '3221f47aaba83bbcdf1c5a4443e32cd8'],
  // inc26-central-reporter-onboarding (D1): the reporting entity, RESTRICT both ways.
  ['activity_records_reported_by_subsidiary_id_fkey', '34099d6c2c56fd1c033bebb9c5c2ec05'],
  ['activity_records_subsidiary_id_fkey', '8b855abe0326a26240a4a9f99e9146c7'],
]);
const REFERENTIAL_ACTIONS = Object.freeze({ a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' });
/** The suffix of the system function that carries out each action (`RI_FKey_<suffix>_del` / `_upd`). */
const RI_ACTION_FUNCTIONS = Object.freeze({ a: 'noaction', r: 'restrict', c: 'cascade', n: 'setnull', d: 'setdefault' });
/** `pg_trigger.tgenabled`: fires in an ordinary session ('O' origin, 'A' always), or does not ('D', 'R'). */
const TRIGGER_STATES = Object.freeze({ D: 'disabled', R: 'replica-only (it fires in replica mode alone)' });

/**
 * The search path every function in `public` is pinned to — pg_catalog first,
 * the session's temporary schema LAST. With '' alone PostgreSQL still
 * searches pg_temp FIRST for type names, so a caller's temporary domain
 * shadowing `jsonb`, `timestamptz` or `text` ran its own check function as
 * whoever the function ran as: a SECURITY DEFINER's owner (`security-rls` P1,
 * LP3-04 PR C, reproduced as the runtime login), and so an INVOKER function a
 * definer calls — the factor event recorders' actor helper ran the loader's
 * domain as postgres (Codex's P1, reproduced from a fresh loader login) — or a
 * trigger an owner-run statement or an FK cascade fires. So the path is not
 * decided by `prosecdef`: definers and invokers alike.
 */
export const FUNCTION_SEARCH_PATH = 'search_path=pg_catalog, pg_temp';
export const expectedFunctionConfig = () => [FUNCTION_SEARCH_PATH];

/**
 * Every function in `public` pinned to FUNCTION_SEARCH_PATH — the registered
 * integrity triggers and helpers, and any other, a later one included: one
 * left at '' (or unpinned) is a finding.
 */
export async function checkFunctionSearchPaths(query) {
  const rows = await query(
    `SELECT p.oid::regprocedure::text AS "fn", COALESCE(p.proconfig, '{}'::text[]) AS "config"
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
      ORDER BY 1`,
  );
  return rows
    .filter((r) => JSON.stringify(r.config) !== JSON.stringify([FUNCTION_SEARCH_PATH]))
    .map((r) => `function public.${r.fn} is not pinned to ${FUNCTION_SEARCH_PATH} (config ${JSON.stringify(r.config)})`);
}

/**
 * Every SECURITY DEFINER function either of our logins can set running pins
 * its search_path with pg_temp listed last, wherever it lives and whoever
 * granted the reach — PUBLIC included, which the owner cannot revoke: the
 * remedy for a platform function is to take the reach away. One that pins
 * none resolves a type name through the CALLER's path, where pg_temp comes
 * first unless listed, so a temporary domain the login creates (TEMP is
 * PUBLIC's) runs the login's own CHECK as the function's owner — Supabase's
 * Storage helpers, while the runtime role held USAGE on `storage` (reproduced
 * from a fresh runtime login; closed by `20261020120000_runtime_storage_readers`).
 * "Set running" is calling it (USAGE on its schema and EXECUTE), writing a
 * table one of its triggers guards (table or column level), or running DDL an
 * enabled event trigger of it watches — creating a temporary object is DDL.
 * `public`'s own functions are held tighter by checkFunctionSearchPaths
 * (exactly `pg_catalog, pg_temp`, definer or invoker), which also covers what
 * a cascade fires there. A platform function reviewed as resolving no name
 * through the path passes while its body is the one reviewed
 * (`reviewed`, REVIEWED_PLATFORM_DEFINERS by default).
 */
export async function checkReachableDefiners(query, reviewed = REVIEWED_PLATFORM_DEFINERS) {
  const rows = await query(
    `SELECT r.rolname AS "role", x.how AS "how", COALESCE(p.proconfig, '{}'::text[]) AS "config",
            n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' AS "fn",
            pg_catalog.md5(p.prosrc) AS "body"
       FROM pg_catalog.pg_roles r
      CROSS JOIN LATERAL (
            SELECT f.oid, 'calling it' AS how
              FROM pg_catalog.pg_proc f
             WHERE f.prosecdef
               AND pg_catalog.has_schema_privilege(r.oid, f.pronamespace, 'USAGE')
               AND pg_catalog.has_function_privilege(r.oid, f.oid, 'EXECUTE')
            UNION
            SELECT t.tgfoid, 'writing ' || cn.nspname || '.' || c.relname
              FROM pg_catalog.pg_trigger t
              JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
              JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
             WHERE t.tgenabled <> 'D'
               AND pg_catalog.has_schema_privilege(r.oid, c.relnamespace, 'USAGE')
               AND (pg_catalog.has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
                    OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'INSERT, UPDATE'))
            UNION
            SELECT e.evtfoid, 'running DDL (event trigger ' || e.evtname || ')'
              FROM pg_catalog.pg_event_trigger e
             WHERE e.evtenabled <> 'D'
           ) x
       JOIN pg_catalog.pg_proc p ON p.oid = x.oid
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE r.rolname IN (${sqlList([RUNTIME_ROLE, FACTOR_LOADER_ROLE])}) AND p.prosecdef
      ORDER BY 1, 4, 2`,
  );
  return rows
    .filter((r) => !pinsPgTempLast(r.config ?? []))
    .filter((r) => !(Object.hasOwn(reviewed, r.fn) && reviewed[r.fn] === r.body))
    .map(
      (r) =>
        `${r.role} can run SECURITY DEFINER ${r.fn}, by ${r.how}, and it does not pin its search_path with pg_temp last (config ${JSON.stringify(r.config ?? [])}) — a temporary type of the caller's would run as its owner`,
    );
}

/**
 * Platform SECURITY DEFINER functions our logins can set running that pin no
 * search_path, each reviewed: its body resolves no type or relation name
 * through the caller's path. Keyed as checkReachableDefiners names a function,
 * to the md5 of the body reviewed — a changed body (an extension upgrade) is
 * unreviewed again, and fails.
 */
export const REVIEWED_PLATFORM_DEFINERS = Object.freeze({
  // pg_graphql's schema-version bump, which its event triggers
  // (`graphql_watch_ddl`, `graphql_watch_drop`) run as supabase_admin after
  // every DDL statement — a login's temporary object included. Its body is one
  // fully qualified `pg_catalog.nextval('graphql.seq_schema_version')`:
  // nothing resolves through the path (2026-10-17; temporary domains over
  // text, regclass, int8, bigint, name, oid, bool, boolean, int4 and integer
  // did not run under it). An open question in the status file.
  'graphql.increment_schema_version()': 'cf541948e5ba6c830440b810d5601e44',
});

/**
 * Whether a function's settings pin a search_path that lists pg_temp once,
 * last: PostgreSQL searches the first pg_temp it is given, so
 * `pg_temp, pg_catalog, pg_temp` still puts it first.
 */
function pinsPgTempLast(config) {
  const entry = config.findLast((c) => c.startsWith('search_path='));
  if (!entry) return false;
  const path = entry
    .slice('search_path='.length)
    .split(',')
    .map((x) => x.trim().replace(/^"(.*)"$/, '$1'));
  return path.indexOf('pg_temp') === path.length - 1;
}

/** The tables the integrity triggers guard: nothing else may hook into them. */
const GUARDED_TABLES = Object.freeze([
  'audit_log',
  'network_gas_compositions',
  'boundary_declarations', 'boundary_declaration_cells', 'boundary_declaration_entities', 'boundary_declaration_sources', 'boundary_declaration_policies',
  'reviewed_notices',
  'activity_records', 'factor_releases', 'emission_factors', 'unit_conversions', 'factor_parameters', 'factor_release_events', 'subsidiaries',
  'inventory_boundaries', ...INVENTORY_BOUNDARY_ROW_TABLES, 'locations', 'report_datasets', 'report_issuances',
  // inc26-group-tree: a later BEFORE trigger could re-point a grant at a
  // closed node after TA020 compared it.
  'user_subsidiary_access',
  // phase3-follow-ups-group-a (D3): a later BEFORE trigger could re-point an
  // upload's file after TA031 compared it.
  'import_batches',
  // phase3-round2-foundation: a stray trigger could re-point a membership's
  // role after TA030 compared it. (`invitations` carries a registered trigger,
  // `invitations_retired`, and is not watched for others, as `profiles`.)
  'organisation_memberships',
  // A stray trigger could let a company's closure exclude another company.
  'reporting_year_closures', 'reporting_year_closure_exclusions',
  // PR2 review: a stray trigger could reopen a closed generation or undo a
  // restore after the final-state guards (TA032) compared them.
  'invitation_issuances', 'membership_access_removals',
]);

/** Every integrity trigger, CHECK and record key, present, in force and unaltered. */
export async function checkIntegrityTriggers(query, expectedBodies = expectedTriggerFunctionBodies()) {
  const triggers = await query(
    `SELECT c.relname AS "table", t.tgname AS "trigger", t.tgenabled AS "enabled", t.tgtype::int AS "type",
            t.tgqual IS NULL AS "unconditional",
            substring(pg_catalog.pg_get_triggerdef(t.oid) from ' FOR EACH ROW WHEN (.*) EXECUTE FUNCTION ') AS "whenClause",
            cardinality(t.tgattr::int2[]) = 0 AS "allColumns",
            ARRAY(SELECT a.attname::text FROM unnest(t.tgattr::int2[]) k(n)
                    JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = k.n ORDER BY 1) AS "columns",
            pn.nspname AS "fnSchema", p.proname AS "fn", md5(p.prosrc) AS "bodyMd5",
            p.prosecdef AS "definer", COALESCE(p.proconfig, '{}') AS "config", l.lanname AS "language",
            t.tgdeferrable AS "deferrable", t.tginitdeferred AS "initiallyDeferred"
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       JOIN pg_namespace pn ON pn.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = 'public' AND NOT t.tgisinternal`,
  );
  const helpers = await query(
    `SELECT p.proname AS "fn", md5(p.prosrc) AS "bodyMd5", p.prosecdef AS "definer",
            COALESCE(p.proconfig, '{}') AS "config", l.lanname AS "language"
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = 'public' AND p.proname IN (${INTEGRITY_HELPERS.map((h) => `'${h.fn}'`).join(', ')})`,
  );
  const constraints = await query(
    `SELECT c.relname AS "table", k.conname AS "name", k.convalidated AS "validated",
            md5(pg_get_constraintdef(k.oid)) AS "definitionMd5", pg_get_constraintdef(k.oid) AS "definition"
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND k.contype = 'c'`,
  );
  const foreignKeys = await query(
    `SELECT k.conname AS "name", k.confdeltype AS "onDelete", k.confupdtype AS "onUpdate", k.convalidated AS "validated",
            md5(pg_get_constraintdef(k.oid)) AS "definitionMd5", pg_get_constraintdef(k.oid) AS "definition",
            pc.relname AS "parent"
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class pc ON pc.oid = k.confrelid
      WHERE n.nspname = 'public' AND c.relname = 'activity_records' AND k.contype = 'f'`,
  );
  // The system triggers that enforce those keys (the trigger query above
  // leaves internal triggers out), on both sides, by their constraint.
  const keyTriggers = await query(
    `SELECT k.conname AS "key", tc.relname AS "table", p.proname AS "fn", t.tgenabled AS "enabled"
       FROM pg_trigger t
       JOIN pg_constraint k ON k.oid = t.tgconstraint
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class tc ON tc.oid = t.tgrelid
       JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = 'public' AND c.relname = 'activity_records' AND k.contype = 'f'`,
  );
  const rules = await query(
    `SELECT c.relname AS "table", r.rulename AS "rule"
       FROM pg_rewrite r
       JOIN pg_class c ON c.oid = r.ev_class
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND r.ev_type <> '1'`,
  );
  const problems = [];
  // Anything else hooked into a guarded table could undo what the integrity
  // triggers check (a later BEFORE trigger rewriting NEW, a DO INSTEAD rule).
  for (const t of triggers) {
    if (GUARDED_TABLES.includes(t.table) && !INTEGRITY_TRIGGERS.some((w) => w.table === t.table && w.trigger === t.trigger)) {
      problems.push(`unexpected trigger ${t.trigger} on ${t.table}`);
    }
  }
  for (const r of rules) {
    if (GUARDED_TABLES.includes(r.table)) problems.push(`unexpected rule ${r.rule} on ${r.table}`);
  }
  for (const want of INTEGRITY_TRIGGERS) {
    const found = triggers.find((t) => t.table === want.table && t.trigger === want.trigger);
    if (!found) {
      problems.push(`trigger ${want.trigger} on ${want.table} is missing`);
      continue;
    }
    if (found.enabled !== 'A') {
      problems.push(`trigger ${want.trigger} on ${want.table} is not ENABLE ALWAYS (tgenabled = '${found.enabled}')`);
    }
    if (found.type !== want.type) {
      problems.push(`trigger ${want.trigger} on ${want.table} fires on the wrong events (tgtype ${found.type}, expected ${want.type})`);
    }
    if (want.columns) {
      // Narrowed by design to exactly these columns (UPDATE OF), never by WHEN.
      const wanted = [...want.columns].sort();
      if (!found.unconditional || JSON.stringify(found.columns ?? []) !== JSON.stringify(wanted)) {
        problems.push(
          `trigger ${want.trigger} on ${want.table} is not unconditional on UPDATE OF ${wanted.join(', ')} ` +
            `(columns ${JSON.stringify(found.columns ?? [])}${found.unconditional ? '' : ', a WHEN condition'})`,
        );
      }
    } else if (want.whenClause) {
      if (found.unconditional || !found.allColumns || found.whenClause !== want.whenClause) {
        problems.push(`trigger ${want.trigger} on ${want.table} must have its exact runtime-role condition`);
      }
    } else if (!found.unconditional || !found.allColumns) {
      problems.push(`trigger ${want.trigger} on ${want.table} is narrowed (a WHEN condition or an UPDATE OF column list)`);
    }
    if (want.deferred && !(found.deferrable && found.initiallyDeferred)) {
      problems.push(`trigger ${want.trigger} on ${want.table} is not DEFERRABLE INITIALLY DEFERRED — it must run at the commit, once the load is in`);
    }
    if (found.definer !== Boolean(want.definer) || found.language !== 'plpgsql'
      || JSON.stringify(found.config) !== JSON.stringify(expectedFunctionConfig())) {
      problems.push(
        `function public.${found.fn}() is not a SECURITY ${want.definer ? 'DEFINER' : 'INVOKER'} plpgsql function pinned to ` +
          `${FUNCTION_SEARCH_PATH} ` +
          `(definer ${found.definer}, ${found.language}, config ${JSON.stringify(found.config)})`,
      );
    }
    if (found.fnSchema !== 'public' || found.fn !== want.fn) {
      problems.push(`trigger ${want.trigger} on ${want.table} runs ${found.fnSchema}.${found.fn}, not public.${want.fn}`);
    } else if (!expectedBodies.has(want.fn)) {
      problems.push(`no migration defines public.${want.fn}()`);
    } else if (found.bodyMd5 !== md5(expectedBodies.get(want.fn))) {
      problems.push(`function public.${want.fn}() differs from its migration's definition`);
    }
  }
  for (const [table, name, definitionMd5] of INTEGRITY_CHECKS) {
    const found = constraints.find((c) => c.table === table && c.name === name);
    if (!found) problems.push(`CHECK ${name} on ${table} is missing`);
    else if (!found.validated) problems.push(`CHECK ${name} on ${table} is NOT VALID`);
    else if (found.definitionMd5 !== definitionMd5) {
      // The observed hash and definition, so a legitimate change can be
      // recognised and re-pinned without a separate replay.
      problems.push(
        `CHECK ${name} on ${table} differs from its migration's definition (md5 ${found.definitionMd5}: ${found.definition})`,
      );
    }
  }
  for (const [name, definitionMd5] of RECORD_FOREIGN_KEYS) {
    const found = foreignKeys.find((k) => k.name === name);
    if (!found) problems.push(`foreign key ${name} on activity_records is missing`);
    else if (!found.validated) problems.push(`foreign key ${name} on activity_records is NOT VALID`);
    else if (found.definitionMd5 !== definitionMd5) {
      problems.push(`foreign key ${name} on activity_records differs from its migration's definition (md5 ${found.definitionMd5}: ${found.definition})`);
    }
  }
  for (const k of foreignKeys) {
    for (const [event, action] of [['delete', k.onDelete], ['key change', k.onUpdate]]) {
      if (action !== 'r' && action !== 'a') {
        problems.push(
          `foreign key ${k.name} on activity_records answers its parent's ${event} with ${REFERENTIAL_ACTIONS[action] ?? action} — ` +
            'a referential action writes the records as the owner, whom the delete guard lets through; only RESTRICT or NO ACTION',
        );
      }
    }
    const enforcement = [
      ['RI_FKey_check_ins', 'activity_records', 'an insert into activity_records'],
      ['RI_FKey_check_upd', 'activity_records', 'an update of activity_records'],
      [`RI_FKey_${RI_ACTION_FUNCTIONS[k.onDelete] ?? k.onDelete}_del`, k.parent, `a delete from ${k.parent}`],
      [`RI_FKey_${RI_ACTION_FUNCTIONS[k.onUpdate] ?? k.onUpdate}_upd`, k.parent, `a key change in ${k.parent}`],
    ];
    for (const [fn, table, write] of enforcement) {
      const found = keyTriggers.filter((t) => t.key === k.name && t.fn === fn && t.table === table);
      if (found.length === 0) {
        problems.push(`foreign key ${k.name} on activity_records has no ${fn} trigger on ${table}: ${write} is not checked against it`);
      }
      for (const t of found) {
        if (t.enabled !== 'O' && t.enabled !== 'A') {
          problems.push(
            `foreign key ${k.name} on activity_records is not enforced on ${write}: its ${fn} trigger on ${table} is ` +
              `${TRIGGER_STATES[t.enabled] ?? `in state '${t.enabled}'`} — the key holds nothing for new writes while its definition reads as before`,
          );
        }
      }
    }
  }
  for (const want of INTEGRITY_HELPERS) {
    const found = helpers.find((h) => h.fn === want.fn);
    if (!found) problems.push(`function public.${want.fn}() is missing`);
    else if (
      found.definer ||
      found.language !== want.language ||
      JSON.stringify(found.config) !== JSON.stringify(expectedFunctionConfig()) ||
      found.bodyMd5 !== md5(expectedBodies.get(want.fn) ?? '')
    ) {
      problems.push(`function public.${want.fn}() differs from its migration's definition`);
    }
  }
  return problems;
}

/**
 * What the factor library holds that production must not calculate from, as
 * data. `problems`: an `unspecified` activity type under an authoritative
 * release (the insert trigger refuses it; a replica-mode restore would not).
 * `notices`: every non-authoritative release present — expected locally and
 * in CI, a finding on staging or production, where the seed never runs
 * (owner decision K3). `skipped`: a check this connection cannot run — the
 * runtime role may not read `factor_release_events`, so the record is
 * reconciled only through the owner.
 */
export async function factorLibraryReport(query) {
  const [{ n }] = await query(
    `SELECT (
        (SELECT count(*) FROM emission_factors f JOIN factor_releases r ON r.id = f.release_id
          WHERE r.status = 'authoritative' AND f.activity_type = 'unspecified')
      + (SELECT count(*) FROM unit_conversions u JOIN factor_releases r ON r.id = u.release_id
          WHERE r.status = 'authoritative' AND u.activity_type = 'unspecified')
     )::int AS n`,
  );
  // The loader seals a release in the transaction that loads it, and a
  // deferred trigger refuses the commit otherwise: only a data-only restore
  // or a disabled guard leaves one unsealed (LP4-02).
  const [{ unsealed }] = await query(`SELECT count(*)::int AS unsealed FROM factor_releases WHERE sealed_at IS NULL`);
  const releases = await query(
    `SELECT r.publisher, r.edition, r.status,
            (SELECT count(*) FROM emission_factors f WHERE f.release_id = r.id)::int AS factors,
            (SELECT count(*) FROM unit_conversions u WHERE u.release_id = r.id)::int AS conversions,
            (SELECT count(*) FROM factor_parameters p WHERE p.release_id = r.id)::int AS parameters
       FROM factor_releases r
      WHERE r.status IN ('placeholder', 'fixture')
      ORDER BY r.publisher, r.ordinal`,
  );
  // Every row the library holds was recorded as added (net of fixture
  // deletions), and every recorded row is held: a difference either way means
  // a load or a delete bypassed the record's triggers.
  const [{ readable, who }] = await query(
    `SELECT pg_catalog.has_table_privilege('public.factor_release_events', 'SELECT') AS readable, current_user AS who`,
  );
  if (!readable) {
    return {
      problems: [...unspecified(n), ...unsealedReleases(unsealed)],
      notices: placeholderNotices(releases),
      skipped: [`the library's record was not reconciled: ${who} cannot read factor_release_events — run this check through the owner (DIRECT_URL)`],
    };
  }
  const unrecorded = await query(
    `WITH held AS (
       SELECT release_id, 'emission_factors' AS table_name, count(*)::int AS n FROM emission_factors GROUP BY release_id
       UNION ALL
       SELECT release_id, 'unit_conversions', count(*)::int FROM unit_conversions GROUP BY release_id
       UNION ALL
       SELECT release_id, 'factor_parameters', count(*)::int FROM factor_parameters GROUP BY release_id
     ), recorded AS (
       SELECT release_id, table_name,
              sum(CASE event WHEN 'rows_added' THEN row_count ELSE -row_count END)::int AS n
         FROM factor_release_events WHERE event IN ('rows_added', 'rows_deleted')
        GROUP BY release_id, table_name
     )
     SELECT release_id AS "releaseId", table_name AS "tableName", COALESCE(h.n, 0) AS "held", COALESCE(r.n, 0) AS "recorded"
       FROM held h FULL JOIN recorded r USING (release_id, table_name)
      WHERE COALESCE(h.n, 0) <> COALESCE(r.n, 0)
      ORDER BY 1, 2`,
  );
  return {
    problems: [
      ...unspecified(n),
      ...unsealedReleases(unsealed),
      ...unrecorded.map(
        (u) => `release ${u.releaseId} holds ${u.held} ${u.tableName} row(s) but factor_release_events records ${u.recorded}`,
      ),
    ],
    notices: placeholderNotices(releases),
    skipped: [],
  };
}

function unspecified(n) {
  return n > 0 ? [`${n} factor/conversion row(s) with an unspecified activity type under an authoritative release`] : [];
}

function unsealedReleases(n) {
  return n > 0
    ? [`${n} factor release(s) not sealed — a release is sealed in the transaction that loads it, and pricing ignores an unsealed one`]
    : [];
}

function placeholderNotices(releases) {
  return releases.map((r) => `${r.status} release ${r.publisher} ${r.edition} (${r.factors} factor(s), ${r.conversions} conversion(s))`);
}

/**
 * Gives the runtime role a login with `password`, through the owner connection
 * `client` (a PrismaClient). Loopback databases only; the server receives a
 * SCRAM verifier, never the password.
 */
export async function provisionLocalRuntimeLogin(client, ownerUrl, password) {
  await provisionLocalLogin(client, ownerUrl, RUNTIME_ROLE, password);
}

/** The same for the factor loader (LP4-02). */
export async function provisionLocalFactorLoaderLogin(client, ownerUrl, password) {
  await provisionLocalLogin(client, ownerUrl, FACTOR_LOADER_ROLE, password);
}

async function provisionLocalLogin(client, ownerUrl, role, password) {
  if (!isLoopbackUrl(ownerUrl)) {
    throw new Error(
      `Refusing to set a ${role} password on a database that is not plainly local (a loopback host and no ` +
        'redirecting parameter). A deployed environment sets the login through its rotation runbook.',
    );
  }
  if ([RUNTIME_ROLE, FACTOR_LOADER_ROLE].includes(urlUser(ownerUrl))) {
    throw new Error(`Provisioning needs the owner connection, not ${urlUser(ownerUrl)}.`);
  }
  await client.$executeRawUnsafe(`ALTER ROLE "${role}" WITH LOGIN PASSWORD '${scramVerifier(password)}'`);
}

/**
 * Everything `check` runs, in one place — the CLI, the integration suite and
 * any operator script read the same list. `problems` fail the check; the rest
 * are warnings (what PUBLIC grants, another creator's defaults, the library's
 * non-authoritative releases and what this connection could not reconcile).
 */
export async function checkAll(query) {
  const library = await factorLibraryReport(query);
  return {
    problems: [
      ...(await checkRuntimeRole(query)),
      ...(await checkFactorLoaderRole(query)),
      ...(await checkStaffDeletionRole(query)),
      ...(await checkLibraryWriters(query)),
      ...(await checkTenantInvariants(query)),
      ...(await checkTableLevelGrants(query)),
      ...(await checkFunctionExecutors(query)),
      ...(await checkFunctionSearchPaths(query)),
      ...(await checkReachableDefiners(query)),
      ...(await checkIntegrityTriggers(query)),
      ...library.problems,
    ],
    exposures: [
      ...(await runtimeRoleExposures(query)).map((e) => `${RUNTIME_ROLE} can also reach ${e}`),
      ...(await factorLoaderExposures(query)).map((e) => `${FACTOR_LOADER_ROLE} can also reach ${e}`),
    ],
    platformDefaults: await platformDefaultPrivileges(query),
    library,
  };
}

async function main() {
  const command = process.argv[2];
  const { PrismaClient } = await import('../generated/client/index.js');

  if (command === 'provision') {
    const ownerUrl = process.env.DIRECT_URL;
    const password = process.env.RUNTIME_DB_PASSWORD;
    if (!ownerUrl) throw new Error('Set DIRECT_URL to the owner connection string.');
    if (!password) throw new Error('Set RUNTIME_DB_PASSWORD to the password the runtime role should log in with.');
    const owner = new PrismaClient({ datasourceUrl: ownerUrl });
    try {
      await provisionLocalRuntimeLogin(owner, ownerUrl, password);
    } finally {
      await owner.$disconnect();
    }
    const runtime = new PrismaClient({ datasourceUrl: runtimeUrlFrom(ownerUrl, password) });
    try {
      const [{ user }] = await runtime.$queryRawUnsafe('SELECT current_user AS "user"');
      console.log(`runtime login ready: ${user} on ${new URL(ownerUrl).host}`);
    } finally {
      await runtime.$disconnect();
    }
    return;
  }

  if (command === 'provision-loader') {
    const ownerUrl = process.env.DIRECT_URL;
    const password = process.env.FACTOR_LOADER_DB_PASSWORD;
    if (!ownerUrl) throw new Error('Set DIRECT_URL to the owner connection string.');
    if (!password) throw new Error('Set FACTOR_LOADER_DB_PASSWORD to the password the factor loader should log in with.');
    const owner = new PrismaClient({ datasourceUrl: ownerUrl });
    try {
      await provisionLocalFactorLoaderLogin(owner, ownerUrl, password);
    } finally {
      await owner.$disconnect();
    }
    const loader = new PrismaClient({ datasourceUrl: factorLoaderUrlFrom(ownerUrl, password) });
    try {
      const [{ user }] = await loader.$queryRawUnsafe('SELECT current_user AS "user"');
      console.log(`factor loader login ready: ${user} on ${new URL(ownerUrl).host} — FACTOR_LOADER_DATABASE_URL is the owner URL with this user and password`);
    } finally {
      await loader.$disconnect();
    }
    return;
  }

  if (command === 'check') {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('Set DATABASE_URL to the database to check.');
    const client = new PrismaClient({ datasourceUrl: url });
    let report;
    try {
      report = await checkAll((sql) => client.$queryRawUnsafe(sql));
    } finally {
      await client.$disconnect();
    }
    const { problems, exposures, platformDefaults, library } = report;
    for (const e of exposures) console.warn(`  ! ${e}`);
    for (const d of platformDefaults) console.warn(`  ! ${d} (another creator's default, not the migrations' role)`);
    // Not a failure here — local and CI databases hold the seed's placeholder
    // library on purpose. On staging or production each line is a finding.
    for (const n of library.notices) console.warn(`  ! factor library holds a ${n}`);
    for (const k of library.skipped) console.warn(`  ! ${k}`);
    if (problems.length > 0) {
      console.error(`${RUNTIME_ROLE} and ${FACTOR_LOADER_ROLE} on ${new URL(url).host}: ${problems.length} problem(s)`);
      for (const p of problems) console.error(`  - ${p}`);
      process.exit(1);
    }
    console.log(`${RUNTIME_ROLE} and ${FACTOR_LOADER_ROLE} on ${new URL(url).host}: privileges as intended`);
    return;
  }

  console.error('usage: runtime-role.mjs provision | provision-loader | check');
  process.exit(2);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
