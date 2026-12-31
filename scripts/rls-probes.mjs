#!/usr/bin/env node
/**
 * Live RLS containment probes (Phase-1 hardening, WP4).
 *
 * Talks directly to Supabase PostgREST (bypassing the NestJS guard) to prove the
 * database-layer defence holds on its own: a standard user, using a real
 * Supabase JWT, must see ONLY its own tenant's rows, and an anonymous caller
 * must see none — for every tenant-scoped table. Since INC-2.6 the same holds
 * for each of the four roles: a masterkey and an auditor read their whole
 * organisation, a super_admin and a standard user only their granted
 * companies, and a standard user only the categories ticked on a grant (plus
 * the records they created themselves) of activity records and their links.
 *
 * For each table we assert three things, which together also rule out a false
 * pass from a missing GRANT (which would return an error/empty for everyone and
 * look like "containment"):
 *   1. anon count  == 0                 (no policy → nothing leaks unauthenticated)
 *   2. entry count  > 0                 (own rows ARE visible → the SELECT grant exists)
 *   3. entry count == own-tenant count  (EXACTLY its accessible tenants' rows and no
 *                                        others — catches a partial cross-tenant leak,
 *                                        which a mere "strict subset" check would miss)
 *
 * Standalone: `node scripts/rls-probes.mjs` (reads local env; needs Supabase up).
 * Reused as the `rls-for-table` skill's "Verify" evidence. Not wired into CI
 * (Phase 2 — needs Supabase in Actions).
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// --- env ---------------------------------------------------------------------
function readVar(file, key) {
  try {
    const m = readFileSync(resolve(ROOT, file), 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : undefined;
  } catch {
    return undefined;
  }
}
const URL_ = process.env.E2E_SUPABASE_URL || readVar('apps/web/.env.local', 'NEXT_PUBLIC_SUPABASE_URL');
// This harness writes demo fixtures and performs cleanup. Never target cloud.
try {
  const target = new URL(URL_);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
      || !['http:', 'https:'].includes(target.protocol)
      || target.username || target.password || target.search || target.hash
      || target.pathname !== '/') throw new Error('Non-local target');
} catch {
  console.error('RLS demo probes require a loopback Supabase origin; cloud targets are refused.');
  process.exit(2);
}
const ANON = process.env.E2E_SUPABASE_ANON_KEY || readVar('apps/web/.env.local', 'NEXT_PUBLIC_SUPABASE_ANON_KEY');
const SERVICE = process.env.E2E_SUPABASE_SERVICE_KEY || readVar('apps/api/.env', 'SUPABASE_SERVICE_ROLE_KEY');
if (!URL_ || !ANON || !SERVICE) {
  console.error('Missing Supabase env (URL / anon / service_role). Is the local stack configured?');
  process.exit(2);
}

// The seeded accounts, one per role (INC-2.6). One organisation holds them all.
const ENTRY_EMAIL = 'entry@tonyai.local'; // standard_user: Energy (main company) + Logistics (central reporter grant), every category
const ADMIN_EMAIL = 'admin@tonyai.local'; // masterkey: the organisation, no grant
const AUDITOR_EMAIL = 'review@tonyai.local'; // auditor: the organisation, read-only, no grant
const SUPER_ADMIN_EMAIL = 'approver@tonyai.local'; // super_admin: Energy, Gas, Mfg, Logistics — not Trading
// What the API stores on a standard user's grant that ticks every category:
// all thirteen, sorted. The category probe narrows entry's Energy grant and
// writes this back afterwards.
const ALL_CATEGORIES = [
  'Business Travel', 'Commuting', 'Electricity', 'Fire Suppression', 'Fuel', 'Fugitive Gas', 'Logistics',
  'Mobile Combustion', 'Natural Gas', 'Purchased Goods', 'Refrigerants', 'Waste', 'Water',
];
const PASSWORD = process.env.TONYAI_TEST_PASSWORD ?? 'TonyAI-CI!2026';
const TENANT_TABLES = [
  // `subsidiaries` was missing here until WP16 PR 2a, which is when it started
  // carrying contact PII (a named person's work email and phone). The blanket
  // "every table has RLS enabled" check at the end of this script covers only
  // the ENABLE bit, not what the policy actually returns — so the one table
  // holding personal data was the one whose containment was never asserted.
  'subsidiaries',
  // `profiles` joined for the same reason `subsidiaries` did. It has always
  // held personal data, but until WP22 the only API surface exposing another
  // person's identity was `/audit`, which is masterkey-only. Record actor
  // names now flow to every tenant reader, so the containment of the table
  // behind them has to be asserted rather than assumed from the ENABLE bit.
  'profiles',
  'activity_records',
  'locations',
  'evidence',
  // WP8 PR7: a file backs records through this link table. Both carry the
  // subsidiary themselves now, so both scope on `subsidiary_id` directly.
  'activity_record_evidence',
  'period_locks',
  'targets',
  'subsidiary_denominators',
  // A batch's subject is the SOURCE FILE, which holds every row — so a
  // scoped reader (super_admin, standard user) sees only a batch they
  // uploaded, and only while they can reach every subsidiary it names. Seeded
  // below; see `seedImportBatches`.
  'import_batches',
];

// The two subsidiaries entry@tonyai.local has access to (Energy + Logistics).
const ENERGY = '22222222-2222-2222-2222-222222220001';
const LOGISTICS = '22222222-2222-2222-2222-222222220004';
const ACC = `(${ENERGY},${LOGISTICS})`;
// The seeded super_admin's four companies, and the fifth it is NOT granted.
const GAS = '22222222-2222-2222-2222-222222220002';
const TRADING = '22222222-2222-2222-2222-222222220005';
// The child company the seed creates under Energy as by approver@, who holds
// it (inc26-group-tree), and the seeded associate, which nobody may hold.
const SEED_CHILD_COMPANY = '22222222-2222-2222-2222-222222220007';
const SEED_ASSOCIATE = '22222222-2222-2222-2222-222222220008';
const SUPER_ADMIN_SUBS = [ENERGY, GAS, '22222222-2222-2222-2222-222222220003', LOGISTICS, SEED_CHILD_COMPANY];
// A child company the probe creates under Gas, which approver@ is granted, and
// does not grant explicitly, so only the current branch can authorise it.
const PROBE_CHILD_ID = '22222222-2222-2222-2222-2222222200f1';
const PROBE_PARENT_ID = '22222222-2222-2222-2222-2222222200f2';

// Service-role query that counts ONLY the rows belonging to entry's accessible
// tenants — the exact set entry must see.
const ACCESSIBLE_QUERY = {
  // `subsidiaries` IS the tenant, so it scopes on `id`, not `subsidiary_id`.
  subsidiaries: `select=id&id=in.${ACC}`,
  activity_records: `select=id&subsidiary_id=in.${ACC}`,
  locations: `select=id&subsidiary_id=in.${ACC}`,
  evidence: `select=id&subsidiary_id=in.${ACC}`,
  activity_record_evidence: `select=evidence_id&subsidiary_id=in.${ACC}`,
  period_locks: `select=id&subsidiary_id=in.${ACC}`,
  targets: `select=id&subsidiary_id=in.${ACC}`,
  subsidiary_denominators: `select=id&subsidiary_id=in.${ACC}`,
  // Filled in below: `profiles_select_own` is `id = auth.uid()`, so the
  // accessible set is the caller's own row and nothing else. That id is not a
  // seed constant — the auth user is created at seed time — so it comes from
  // the token.
  //
  // What this proves is the DB layer, which is NOT the layer WP22 changed: the
  // API reads `profiles` as the runtime role (BYPASSRLS), so RLS is defence-in-depth here. The
  // containment argument for the API path is that actor ids come from records
  // already filtered by `accessibleSubsidiaryIds`.
  //
  // `undefined`, not `null`: `count()` defaults its query on `undefined` only,
  // so if this assignment is ever re-sequenced below the loop the probe fails
  // loudly instead of quietly fetching `?null` and passing by luck.
  profiles: undefined,
  // Filled in below from the token, like `profiles`: entry's OWN batches whose
  // named subsidiaries are all among entry's two (`cd` = contained by). A null
  // `subsidiary_ids` never matches `cd`, which is the policy's fail-closed rule.
  import_batches: undefined,
};

// The column a plain count selects. Every table has `id` except the link
// table, whose key is the (record, file) pair.
const COUNT_SELECT = { activity_record_evidence: 'select=evidence_id' };

// --- PostgREST helpers -------------------------------------------------------
async function count(table, { token, key = ANON, query = 'select=id' } = {}) {
  const headers = { apikey: key, Prefer: 'count=exact', Range: '0-0' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${URL_}/rest/v1/${table}?${query}`, { headers });
  // 200/206 with a content-range like "0-0/42" or "*/0"; anything else is a finding.
  if (![200, 206].includes(res.status)) {
    return { error: `${res.status} ${await res.text()}` };
  }
  const cr = res.headers.get('content-range') || '*/0';
  return { total: Number(cr.split('/')[1] || '0') };
}

async function getToken(email) {
  const res = await fetch(`${URL_}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`${email} token grant failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}
const getEntryToken = () => getToken(ENTRY_EMAIL);

/** The `sub` claim — the caller's own profile id. `profiles` is keyed on
 *  `auth.uid()`, so its expected row set is "exactly this one". */
function subjectOf(jwt) {
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).sub;
}

function svc(method, path, body) {
  return fetch(`${URL_}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SERVICE,
      Authorization: `Bearer ${SERVICE}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

// The fixtures' teardowns run as the database owner (LP4-01): an organisation
// is deleted by the owner's session alone (`organisations_delete_owner_only`),
// and a subsidiary that holds records by nobody until its records are. The
// same credential the seed uses — DIRECT_URL — and a loopback one only.
let ownerClient;
async function ownerDb() {
  if (ownerClient) return ownerClient;
  const url = process.env.DIRECT_URL || readVar('packages/db/.env', 'DIRECT_URL') || readVar('apps/api/.env', 'DIRECT_URL');
  if (!url) throw new Error("DIRECT_URL (the owner) is not set — the fixtures' teardown runs as the owner");
  const { isLoopbackUrl } = await import('../packages/db/scripts/runtime-role.mjs');
  if (!isLoopbackUrl(url)) throw new Error('the owner teardown refuses a DIRECT_URL that is not a plain loopback URL');
  const { createRequire } = await import('node:module');
  const { PrismaClient } = createRequire(import.meta.url)('../packages/db/generated/client');
  ownerClient = new PrismaClient({ datasourceUrl: url });
  return ownerClient;
}

// period_locks is empty in the seed → seed a temporary pair (one accessible to
// entry, one not) so the entry>0 and entry<service assertions have data.
// The seeded admin by address, not "any masterkey": an organisation the
// operator CLI provisioned locally (LP4-01) has one too, in another tenant.
async function seedPeriodLocks() {
  const r = await fetch(`${URL_}/rest/v1/profiles?email=eq.${ADMIN_EMAIL}&select=id`, {
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
  });
  const adminId = (await r.json())[0]?.id;
  if (!adminId) throw new Error('could not resolve a masterkey profile id for the period_locks seed');
  // `id` has no DB default (Prisma generates the uuid client-side), so supply one.
  const base = { reporting_year: 2024, reporting_period: 'quarterly', period_value: 'ZZ', locked_by: adminId };
  const res = await svc('POST', 'period_locks', [
    { id: randomUUID(), ...base, subsidiary_id: '22222222-2222-2222-2222-222222220001' }, // Energy (entry-accessible)
    { id: randomUUID(), ...base, subsidiary_id: '22222222-2222-2222-2222-222222220003' }, // Mfg (NOT accessible)
    // Trading: the one company the seeded super_admin is not granted, so its
    // "none of Trading" check has a row to withhold here.
    { id: randomUUID(), ...base, subsidiary_id: TRADING },
  ]);
  if (!res.ok) throw new Error(`period_locks seed failed: ${res.status} ${await res.text()}`);
}
async function cleanupPeriodLocks() {
  await svc('DELETE', 'period_locks?period_value=eq.ZZ');
}

// import_batches is empty in the seed. Four rows in the seeded organisation,
// found again by a sentinel file name: entry's own batch over entry's two
// subsidiaries (the only one entry may read), a colleague's batch over the same
// subsidiary, entry's own batch that ALSO names a subsidiary entry cannot reach,
// and entry's own batch with no `subsidiary_ids` at all (fail-closed). Two
// more by the super_admin: one over two of its companies (readable to it),
// one that also names Trading, which it is not granted (not readable).
const IMPORT_PROBE_FILE = 'rls-probe-import.csv';
const MANUFACTURING = '22222222-2222-2222-2222-222222220003';
async function profileByEmail(email, select = 'id,organisation_id') {
  const r = await fetch(`${URL_}/rest/v1/profiles?email=eq.${email}&select=${select}`, {
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
  });
  return (await r.json())[0];
}
async function seedImportBatches(entryId) {
  const admin = await profileByEmail(ADMIN_EMAIL);
  if (!admin?.id) throw new Error('could not resolve a masterkey profile for the import_batches seed');
  const superAdmin = await profileByEmail(SUPER_ADMIN_EMAIL);
  if (!superAdmin?.id) throw new Error('could not resolve the seeded super_admin for the import_batches seed');
  const now = new Date().toISOString();
  const base = {
    organisation_id: admin.organisation_id,
    file_name: IMPORT_PROBE_FILE,
    file_format: 'csv',
    size_bytes: 1,
    sha256: '0'.repeat(64),
    status: 'completed',
    total_rows: 1,
    updated_at: now,
  };
  const res = await svc('POST', 'import_batches', [
    { id: randomUUID(), ...base, uploaded_by: entryId, subsidiary_ids: [ENERGY, LOGISTICS] },
    { id: randomUUID(), ...base, uploaded_by: admin.id, subsidiary_ids: [ENERGY] },
    { id: randomUUID(), ...base, uploaded_by: entryId, subsidiary_ids: [ENERGY, MANUFACTURING] },
    { id: randomUUID(), ...base, uploaded_by: entryId, subsidiary_ids: null },
    { id: randomUUID(), ...base, uploaded_by: superAdmin.id, subsidiary_ids: [ENERGY, MANUFACTURING] },
    { id: randomUUID(), ...base, uploaded_by: superAdmin.id, subsidiary_ids: [ENERGY, TRADING] },
  ]);
  if (!res.ok) throw new Error(`import_batches seed failed: ${res.status} ${await res.text()}`);
}
async function cleanupImportBatches() {
  await svc('DELETE', `import_batches?file_name=eq.${IMPORT_PROBE_FILE}`);
}

// The seed writes no audit rows, so a fresh `db:reset` would leave the audit
// probes with nothing to measure. Seed two: one in the admin's organisation and
// one filed under a FOREIGN organisation — the latter is what proves the RLS
// tightening (a masterkey of org A must not read org B's rows), which a
// single-organisation seed otherwise cannot demonstrate.
const AUDIT_PROBE_ENTITY = 'rls_probe';
// Deleted tenant IDs are permanently reserved. Keep a recognisable fixture
// namespace for interrupted-run cleanup, with a fresh suffix for each run.
const FOREIGN_ORG_PREFIX = '99999999-9999-9999-9999-';
const FOREIGN_ORG = FOREIGN_ORG_PREFIX + randomUUID().slice(-12);
const FOREIGN_ORG_NAME = 'RLS probe — foreign organisation';

async function removeProbeOrganisations(owner, prefix, names) {
  const candidates = await owner.organisation.findMany({
    where: { legalName: { in: names } }, select: { id: true },
  });
  const ids = candidates.map(row => row.id).filter(id => id.startsWith(prefix));
  await owner.organisation.deleteMany({ where: { id: { in: ids }, legalName: { in: names } } });
}

async function seedAuditRows() {
  const r = await fetch(`${URL_}/rest/v1/profiles?email=eq.${ADMIN_EMAIL}&select=id,organisation_id`, {
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
  });
  const admin = (await r.json())[0];
  if (!admin) throw new Error('could not resolve a masterkey profile for the audit_log seed');
  const base = { action: 'create', entity: AUDIT_PROBE_ENTITY, user_id: admin.id, role: 'masterkey' };
  const res = await svc('POST', 'audit_log', [
    { id: randomUUID(), ...base, organisation_id: admin.organisation_id },
    { id: randomUUID(), ...base, organisation_id: FOREIGN_ORG },
  ]);
  if (!res.ok) throw new Error(`audit_log seed failed: ${res.status} ${await res.text()}`);
  return admin;
}
async function cleanupAuditRows() {
  await svc('DELETE', `audit_log?entity=eq.${AUDIT_PROBE_ENTITY}`);
}

// A subsidiary filed under a FOREIGN organisation. The seed has exactly one
// organisation, so without this the cross-ORG half of the subsidiaries policy
// is untestable — a standard user seeing 2 of 5 proves intra-org scoping only,
// and a policy that leaked every organisation's rows to a masterkey would
// still pass it. Carries contact values, so a leak would be visible as PII
// rather than as a bare count.
const FOREIGN_SUB_ID = '99999999-0000-0000-0000-000000000001';
async function seedForeignSubsidiary() {
  const now = new Date().toISOString();
  const org = await svc('POST', 'organisations', [
    {
      id: FOREIGN_ORG,
      legal_name: FOREIGN_ORG_NAME,
      country: 'GB',
      geography_code: 'UK',
      updated_at: now,
    },
  ]);
  if (!org.ok) throw new Error(`foreign organisation seed failed: ${org.status} ${await org.text()}`);
  const res = await svc('POST', 'subsidiaries', [
    {
      id: FOREIGN_SUB_ID,
      organisation_id: FOREIGN_ORG,
      legal_name: 'RLS probe — foreign subsidiary',
      geography_code: 'UK',
      contact_email: 'rls-probe@example.com',
      contact_phone: '+44 7700 900999',
      // `@updatedAt` is applied by Prisma, not by a DB default, so a direct
      // PostgREST insert has to supply it.
      updated_at: now,
    },
  ]);
  if (!res.ok) throw new Error(`foreign subsidiary seed failed: ${res.status} ${await res.text()}`);
}
async function cleanupTreeProbe() {
  const owner = await ownerDb();
  await owner.userSubsidiaryAccess.deleteMany({ where: { subsidiaryId: { in: [PROBE_CHILD_ID, SEED_ASSOCIATE] } } });
  await owner.activityRecordEvidence.deleteMany({ where: { subsidiaryId: PROBE_CHILD_ID } });
  await owner.evidence.deleteMany({ where: { subsidiaryId: PROBE_CHILD_ID } });
  await owner.activityRecord.deleteMany({ where: { subsidiaryId: PROBE_CHILD_ID } });
  await owner.networkGasComposition.deleteMany({ where: { subsidiaryId: PROBE_CHILD_ID } });
  await owner.subsidiaryLogo.deleteMany({ where: { subsidiaryId: PROBE_CHILD_ID } });
  await owner.location.deleteMany({ where: { subsidiaryId: PROBE_CHILD_ID } });
  await owner.subsidiary.deleteMany({ where: { id: PROBE_CHILD_ID } });
  await owner.subsidiary.deleteMany({ where: { id: PROBE_PARENT_ID } });
}

async function cleanupForeignSubsidiary() {
  const owner = await ownerDb();
  await owner.subsidiary.deleteMany({ where: { id: FOREIGN_SUB_ID } });
  await removeProbeOrganisations(owner, FOREIGN_ORG_PREFIX, [FOREIGN_ORG_NAME]);
}

// --- LP3-04 PR B: the inventory boundary --------------------------------------
// The seed declares no boundary (D05's source list has not arrived — W11), so
// the probe plants its own, as the owner (the service role writes none of
// these tables), found again by a sentinel year and removed: a version
// declaring Energy (entry's), one declaring Manufacturing (not entry's), one
// in the foreign organisation — each with a probe site and one row in every
// table. Open versions, so the owner deletes them whole; before the foreign
// subsidiary, which a version declaring it keeps (W9).
const BOUNDARY_PROBE_YEAR = 2099;
const BOUNDARY_PROBE_SITE = 'RLS probe boundary site';
const BOUNDARY_TABLES = [
  ['inventory_boundaries', 'id'],
  ['inventory_boundary_subsidiaries', 'boundary_id'],
  ['inventory_boundary_sites', 'boundary_id'],
  ['inventory_attribution_policies', 'boundary_id'],
  ['inventory_applicability_cells', 'boundary_id'],
  ['inventory_sources', 'boundary_id'],
];
async function cleanupBoundaries() {
  const owner = await ownerDb();
  await owner.inventoryBoundary.deleteMany({ where: { reportingYear: BOUNDARY_PROBE_YEAR } });
  await owner.location.deleteMany({ where: { name: BOUNDARY_PROBE_SITE } });
}
async function plantBoundary(owner, subsidiaryId, createdBy, version) {
  const { organisationId } = await owner.subsidiary.findUniqueOrThrow({ where: { id: subsidiaryId } });
  const site = await owner.location.create({ data: { subsidiaryId, name: BOUNDARY_PROBE_SITE, geographyCode: 'UK' } });
  const boundaryId = randomUUID();
  await owner.inventoryBoundary.create({ data: { id: boundaryId, organisationId, reportingYear: BOUNDARY_PROBE_YEAR, version, createdBy } });
  await owner.inventoryBoundarySubsidiary.create({ data: { boundaryId, organisationId, subsidiaryId, firstMonth: 1, lastMonth: 12 } });
  await owner.inventoryBoundarySite.create({ data: { boundaryId, subsidiaryId, locationId: site.id, firstMonth: 1, lastMonth: 12 } });
  await owner.inventoryAttributionPolicy.create({ data: { boundaryId, subsidiaryId, category: 'Electricity', level: 'sites', reportingPeriod: 'monthly' } });
  await owner.inventoryApplicabilityCell.create({
    data: { boundaryId, subsidiaryId, locationId: site.id, locationKey: site.id, category: 'Electricity', applicability: 'included' },
  });
  await owner.inventorySource.create({
    data: {
      boundaryId, subsidiaryId, locationId: site.id, locationKey: site.id, name: 'RLS probe meter', scope: 2, mapping: 'mapped',
      category: 'Electricity', includedActivityKey: '', applicability: 'included', reportingPeriod: 'monthly', evidenceReportingPeriod: null,
    },
  });
  return boundaryId;
}
async function probeBoundaries(entryToken) {
  console.log('▸ inventory boundary (LP3-04 PR B: planted versions, one row in each table)');
  const owner = await ownerDb();
  const admin = await owner.profile.findFirstOrThrow({ where: { email: ADMIN_EMAIL } });
  const ids = {
    // Energy and Manufacturing share an organisation: two versions of its year.
    entry: await plantBoundary(owner, ENERGY, admin.id, 1),
    colleague: await plantBoundary(owner, MANUFACTURING, admin.id, 2),
    foreign: await plantBoundary(owner, FOREIGN_SUB_ID, admin.id, 1),
  };
  const auditor = await getToken(AUDITOR_EMAIL);
  const superAdmin = await getToken(SUPER_ADMIN_EMAIL);
  const all = `(${ids.entry},${ids.colleague},${ids.foreign})`;
  for (const [table, column] of BOUNDARY_TABLES) {
    const query = `select=${column}&${column}=in.${all}`;
    const [anon, entry, review, scoped, service] = await Promise.all([
      count(table, { query }),
      count(table, { token: entryToken, query }),
      count(table, { token: auditor, query }),
      count(table, { token: superAdmin, query }),
      count(table, { token: SERVICE, key: SERVICE, query }),
    ]);
    const mine = await count(table, { token: entryToken, query: `select=${column}&${column}=eq.${ids.entry}` });
    // The super_admin is granted Energy and Manufacturing both: two, like the
    // auditor — through its grants, not the organisation-wide branch.
    check(
      `${table}: anon none; entry exactly its own subsidiary's version; an auditor its organisation's two; a super_admin its two granted companies' two; never the foreign one`,
      anon.total === 0 && entry.total === 1 && mine.total === 1 && review.total === 2 && scoped.total === 2 && service.total === 3,
      `anon=${anon.error ?? anon.total}, entry=${entry.error ?? entry.total} (own ${mine.error ?? mine.total}), ` +
        `auditor=${review.error ?? review.total}, super_admin=${scoped.error ?? scoped.total}, service=${service.error ?? service.total}`,
    );
  }
  // The client roles hold SELECT alone here — the service role too (W1).
  const write = await svc('POST', 'inventory_boundaries', {
    id: randomUUID(), organisation_id: FOREIGN_ORG, reporting_year: BOUNDARY_PROBE_YEAR, version: 9, created_by: admin.id,
  });
  const writeBody = write.ok ? {} : await write.json().catch(() => ({}));
  const rename = await svc('PATCH', `inventory_sources?boundary_id=eq.${ids.entry}`, { name: 'Forged by the service role' });
  const renameBody = rename.ok ? {} : await rename.json().catch(() => ({}));
  check(
    'inventory boundary: the service role cannot write a version or its rows (42501)',
    !write.ok && writeBody.code === '42501' && !rename.ok && renameBody.code === '42501',
    `insert=${write.status} ${writeBody.code ?? ''}, update=${rename.status} ${renameBody.code ?? ''}`,
  );
}

// --- INC-2.6: a standard user's ticked categories ---------------------------
// The seeded standard user's grants tick every category, so the main loop
// cannot tell the category clause of `activity_records_select_scoped` and
// `activity_record_evidence_select_scoped` from the company clause. Here its
// Energy grant is narrowed to Electricity alone (service role — the column the
// API writes), and three drafts are planted in Energy as the owner, each
// linked to one probe file: an Electricity record by the masterkey (ticked),
// a Fuel record by the masterkey (unticked, someone else's) and a Fuel
// record by the standard user itself (unticked, its own). A fourth, its own
// in Gas — a company it is not granted — has no grant to ride on. The seed's
// Natural Gas records by the masterkey are more unticked, foreign rows. The
// grant is written back to all thirteen and the fixtures removed in a
// finally, even on failure; a run killed between the two is repaired by the
// next (the narrowed value is the probe's own sentinel).
const CATEGORY_PROBE = {
  ticked: '99999999-0c47-4000-8000-0000000000a1', // Energy, Electricity, masterkey
  foreign: '99999999-0c47-4000-8000-0000000000a2', // Energy, Fuel, masterkey
  own: '99999999-0c47-4000-8000-0000000000a3', // Energy, Fuel, standard user
  ungranted: '99999999-0c47-4000-8000-0000000000a4', // Gas, Electricity, standard user
  evidence: '99999999-0c47-4000-8000-0000000000e1', // Energy, linked to the three above
  hiddenEvidence: '99999999-0c47-4000-8000-0000000000e2', // Energy, by the masterkey, linked only to `foreign`
  ownEvidence: '99999999-0c47-4000-8000-0000000000e3', // Energy, uploaded by the standard user, not linked yet
};
const NARROWED = ['Electricity'];

async function entryEnergyCategories(entryId) {
  const res = await fetch(`${URL_}/rest/v1/user_subsidiary_access?select=categories&user_id=eq.${entryId}&subsidiary_id=eq.${ENERGY}`, {
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
  });
  return (await res.json())[0]?.categories;
}
async function setEntryEnergyCategories(entryId, categories) {
  const res = await svc('PATCH', `user_subsidiary_access?user_id=eq.${entryId}&subsidiary_id=eq.${ENERGY}`, { categories });
  if (!res.ok) throw new Error(`writing entry's Energy categories failed: ${res.status} ${await res.text()}`);
  const now = await entryEnergyCategories(entryId);
  if (JSON.stringify(now) !== JSON.stringify(categories)) throw new Error(`entry's Energy categories read back as ${JSON.stringify(now)}`);
}
async function cleanupCategoryProbe(entryId) {
  const owner = await ownerDb();
  // Records first (their links cascade), then the file.
  await owner.activityRecord.deleteMany({
    where: { id: { in: [CATEGORY_PROBE.ticked, CATEGORY_PROBE.foreign, CATEGORY_PROBE.own, CATEGORY_PROBE.ungranted] } },
  });
  await owner.evidence.deleteMany({
    where: { id: { in: [CATEGORY_PROBE.evidence, CATEGORY_PROBE.hiddenEvidence, CATEGORY_PROBE.ownEvidence] } },
  });
  if (JSON.stringify(await entryEnergyCategories(entryId)) === JSON.stringify(NARROWED)) {
    await setEntryEnergyCategories(entryId, ALL_CATEGORIES);
  }
}

async function probeCategoryGrant(entryToken) {
  console.log("▸ a standard user's ticked categories (INC-2.6: one category of Energy)");
  const entryId = subjectOf(entryToken);
  await cleanupCategoryProbe(entryId); // in case a previous run aborted
  const before = await entryEnergyCategories(entryId);
  if (JSON.stringify(before) !== JSON.stringify(ALL_CATEGORIES)) {
    // Not the seed's state and not the probe's own leftover: someone else's
    // setting, which this probe will not overwrite.
    check("category probe: entry's Energy grant ticks every category before the probe", false, `categories=${JSON.stringify(before)}`);
    return;
  }
  try {
    const owner = await ownerDb();
    const admin = await owner.profile.findFirstOrThrow({ where: { email: ADMIN_EMAIL } });
    const record = (id, subsidiaryId, category, periodValue, createdBy) => ({
      id, subsidiaryId, reportingYear: 2019, reportingPeriod: 'monthly', periodValue, category, scope: category === 'Electricity' ? 2 : 1,
      activityValue: 1, activityUnit: 'kWh', calculation: { tCo2e: 0, factorId: 'rls-probe-placeholder' }, createdBy,
    });
    await owner.activityRecord.createMany({
      data: [
        record(CATEGORY_PROBE.ticked, ENERGY, 'Electricity', 'January', admin.id),
        record(CATEGORY_PROBE.foreign, ENERGY, 'Fuel', 'January', admin.id),
        record(CATEGORY_PROBE.own, ENERGY, 'Fuel', 'February', entryId),
        record(CATEGORY_PROBE.ungranted, GAS, 'Electricity', 'January', entryId),
      ],
    });
    const file = (id, uploadedBy) => ({
      id, subsidiaryId: ENERGY, storagePath: `rls-probe/${id}.pdf`,
      fileName: 'rls-probe-category.pdf', mimeType: 'application/pdf', sizeBytes: 1, uploadedBy,
    });
    await owner.evidence.createMany({
      data: [
        file(CATEGORY_PROBE.evidence, admin.id),
        file(CATEGORY_PROBE.hiddenEvidence, admin.id),
        file(CATEGORY_PROBE.ownEvidence, entryId),
      ],
    });
    await owner.activityRecordEvidence.createMany({
      data: [
        ...[CATEGORY_PROBE.ticked, CATEGORY_PROBE.foreign, CATEGORY_PROBE.own].map((activityRecordId) => ({
          activityRecordId, evidenceId: CATEGORY_PROBE.evidence, subsidiaryId: ENERGY, linkedBy: admin.id,
        })),
        { activityRecordId: CATEGORY_PROBE.foreign, evidenceId: CATEGORY_PROBE.hiddenEvidence, subsidiaryId: ENERGY, linkedBy: admin.id },
      ],
    });
    await setEntryEnergyCategories(entryId, NARROWED);

    const ids = async (table, column, query, token) => {
      const res = await fetch(`${URL_}/rest/v1/${table}?select=${column}&${query}`, {
        headers: token ? { apikey: ANON, Authorization: `Bearer ${token}` } : { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
      });
      const body = await res.json();
      return Array.isArray(body) ? body.map((r) => r[column]).sort() : body;
    };
    const planted = `(${CATEGORY_PROBE.ticked},${CATEGORY_PROBE.foreign},${CATEGORY_PROBE.own},${CATEGORY_PROBE.ungranted})`;
    const want = [CATEGORY_PROBE.ticked, CATEGORY_PROBE.own].sort();

    // Named rows: the ticked one and its own unticked one; not someone else's
    // unticked one, not its own in a company it is not granted.
    const seenRecords = await ids('activity_records', 'id', `id=in.${planted}`, entryToken);
    check(
      "activity_records: a standard user granted one category reads that category and its own records — not another author's unticked record, not its own in an ungranted company",
      JSON.stringify(seenRecords) === JSON.stringify(want),
      `seen=${Array.isArray(seenRecords) ? seenRecords.map((id) => id.slice(-2)).join(',') : JSON.stringify(seenRecords)}`,
    );
    const seenLinks = await ids('activity_record_evidence', 'activity_record_id', `evidence_id=eq.${CATEGORY_PROBE.evidence}`, entryToken);
    check(
      'activity_record_evidence: the same standard user reads the links of exactly those records',
      JSON.stringify(seenLinks) === JSON.stringify(want),
      `seen=${Array.isArray(seenLinks) ? seenLinks.map((id) => id.slice(-2)).join(',') : JSON.stringify(seenLinks)}`,
    );

    // Evidence files (owner ruling 2026-11-25): a file the standard user
    // uploaded, or one linked to a record it reads — never a file that backs
    // only another category's records.
    const files = `(${CATEGORY_PROBE.evidence},${CATEGORY_PROBE.hiddenEvidence},${CATEGORY_PROBE.ownEvidence})`;
    const seenFiles = await ids('evidence', 'id', `id=in.${files}`, entryToken);
    check(
      "evidence: a standard user granted one category reads a file linked to a record it reads and a file it uploaded — not a file backing only another category's record",
      JSON.stringify(seenFiles) === JSON.stringify([CATEGORY_PROBE.evidence, CATEGORY_PROBE.ownEvidence].sort()),
      `seen=${Array.isArray(seenFiles) ? seenFiles.map((id) => id.slice(-2)).join(',') : JSON.stringify(seenFiles)}`,
    );
    const [wantEnergyFiles, allEnergyFiles] = await Promise.all([
      owner.evidence.count({
        where: { subsidiaryId: ENERGY, OR: [{ uploadedBy: entryId }, { links: { some: { activityRecord: { subsidiaryId: ENERGY, OR: [{ category: { in: NARROWED } }, { createdBy: entryId }] } } } }] },
      }),
      owner.evidence.count({ where: { subsidiaryId: ENERGY } }),
    ]);
    const [energyFiles, superFiles] = await Promise.all([
      count('evidence', { token: entryToken, query: `select=id&subsidiary_id=eq.${ENERGY}` }),
      count('evidence', { token: await getToken(SUPER_ADMIN_EMAIL), query: `select=id&subsidiary_id=eq.${ENERGY}` }),
    ]);
    check(
      "evidence: of the narrowed company the standard user reads exactly its own uploads and the files of records it reads; a super_admin reads every file",
      wantEnergyFiles < allEnergyFiles && energyFiles.total === wantEnergyFiles && superFiles.total === allEnergyFiles,
      `standard user=${energyFiles.error ?? energyFiles.total}/${wantEnergyFiles} of ${allEnergyFiles}, super_admin=${superFiles.error ?? superFiles.total}/${allEnergyFiles}`,
    );

    // The whole of Energy (the seed's rows too) and Logistics, against the
    // owner's own count: Energy narrowed to Electricity plus its own records,
    // Logistics — still every category — whole.
    const own = { OR: [{ category: { in: NARROWED } }, { createdBy: entryId }] };
    const [wantEnergy, hiddenEnergy, wantEnergyLinks, wantLogistics, allEnergy] = await Promise.all([
      owner.activityRecord.count({ where: { subsidiaryId: ENERGY, ...own } }),
      owner.activityRecord.count({ where: { subsidiaryId: ENERGY, NOT: own } }),
      owner.activityRecordEvidence.count({ where: { subsidiaryId: ENERGY, activityRecord: own } }),
      owner.activityRecord.count({ where: { subsidiaryId: LOGISTICS } }),
      owner.activityRecord.count({ where: { subsidiaryId: ENERGY } }),
    ]);
    const [energy, energyLinks, logistics] = await Promise.all([
      count('activity_records', { token: entryToken, query: `select=id&subsidiary_id=eq.${ENERGY}` }),
      count('activity_record_evidence', { token: entryToken, query: `select=evidence_id&subsidiary_id=eq.${ENERGY}` }),
      count('activity_records', { token: entryToken, query: `select=id&subsidiary_id=eq.${LOGISTICS}` }),
    ]);
    check(
      "activity_records, activity_record_evidence: every row of the narrowed company outside the ticked category and the holder's own is withheld; the other company's grant is untouched",
      hiddenEnergy > 0 && energy.total === wantEnergy && energyLinks.total === wantEnergyLinks && logistics.total === wantLogistics,
      `Energy records=${energy.error ?? energy.total}/${wantEnergy} (withheld ${hiddenEnergy}), links=${energyLinks.error ?? energyLinks.total}/${wantEnergyLinks}, ` +
        `Logistics=${logistics.error ?? logistics.total}/${wantLogistics}`,
    );

    // A super_admin's grant carries no categories and covers every one.
    const superAdmin = await getToken(SUPER_ADMIN_EMAIL);
    const superSees = await count('activity_records', { token: superAdmin, query: `select=id&subsidiary_id=eq.${ENERGY}` });
    const superLinks = await ids('activity_record_evidence', 'activity_record_id', `evidence_id=eq.${CATEGORY_PROBE.evidence}`, superAdmin);
    check(
      "activity_records: a super_admin's grant (no categories) reads every record of its company, every category",
      superSees.total === allEnergy && JSON.stringify(superLinks) === JSON.stringify([CATEGORY_PROBE.ticked, CATEGORY_PROBE.foreign, CATEGORY_PROBE.own].sort()),
      `super_admin=${superSees.error ?? superSees.total}/${allEnergy}, probe links=${Array.isArray(superLinks) ? superLinks.length : JSON.stringify(superLinks)}`,
    );
  } catch (e) {
    check('category probe could run', false, e.message);
  } finally {
    await cleanupCategoryProbe(entryId);
    const restored = await entryEnergyCategories(entryId);
    check(
      "category probe: entry's Energy grant is back to every category",
      JSON.stringify(restored) === JSON.stringify(ALL_CATEGORIES),
      `categories=${JSON.stringify(restored)}`,
    );
  }
}

// --- inc26-central-reporter-onboarding: a central reporter's grant ----------
// The seed makes TonyAI Logistics a company of entry@'s central reporter grant
// (every category). RLS reads the grant row as it reads any grant row: the
// company, its categories, and the holder's own records. Three drafts are
// planted in Logistics as the owner — an Electricity and a Fuel record by the
// masterkey and a Fuel record by the reporter itself (stored, by TA025, as a
// central reporter's) — each linked to one probe file, and a
// second file linked to the masterkey's Fuel record only. The grant is first
// narrowed to Electricity and Fuel, then to Electricity (a category taken
// out), then withdrawn (the company taken out). Written back to the seed's
// state and the fixtures removed in a finally; a run killed between the two
// is repaired by the next (only the probe's own fixtures are touched, and a
// grant row in a state this probe did not leave is not overwritten).
const GRANT_PROBE = {
  ticked: '99999999-0c48-4000-8000-0000000000a1', // Logistics, Electricity, masterkey
  foreign: '99999999-0c48-4000-8000-0000000000a2', // Logistics, Fuel, masterkey
  own: '99999999-0c48-4000-8000-0000000000a3', // Logistics, Fuel, the reporter
  evidence: '99999999-0c48-4000-8000-0000000000e1', // linked to the three
  hiddenEvidence: '99999999-0c48-4000-8000-0000000000e2', // linked to `foreign` only
};
const GRANT_PROBE_STATES = [JSON.stringify(ALL_CATEGORIES), JSON.stringify(['Electricity', 'Fuel']), JSON.stringify(['Electricity'])];

async function entryLogisticsRow(entryId) {
  const res = await fetch(`${URL_}/rest/v1/user_subsidiary_access?select=kind,categories&user_id=eq.${entryId}&subsidiary_id=eq.${LOGISTICS}`, {
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
  });
  return (await res.json())[0] ?? null;
}
async function cleanupGrantProbe(entryId) {
  const owner = await ownerDb();
  await owner.activityRecord.deleteMany({ where: { id: { in: [GRANT_PROBE.ticked, GRANT_PROBE.foreign, GRANT_PROBE.own] } } });
  await owner.evidence.deleteMany({ where: { id: { in: [GRANT_PROBE.evidence, GRANT_PROBE.hiddenEvidence] } } });
  const row = await entryLogisticsRow(entryId);
  // The probe's own leftovers only: a narrowed grant, or none at all.
  if (row === null || (row.kind === 'central_reporter' && GRANT_PROBE_STATES.includes(JSON.stringify(row.categories)))) {
    const organisation = await owner.subsidiary.findUniqueOrThrow({ where: { id: LOGISTICS }, select: { organisationId: true } });
    await owner.userSubsidiaryAccess.upsert({
      where: { userId_subsidiaryId_kind: { userId: entryId, subsidiaryId: LOGISTICS, kind: 'central_reporter' } },
      update: { categories: ALL_CATEGORIES, role: 'standard_user' },
      create: { userId: entryId, subsidiaryId: LOGISTICS, organisationId: organisation.organisationId, kind: 'central_reporter', role: 'standard_user', categories: ALL_CATEGORIES },
    });
  }
}

// --- phase3 (design D1, D2): roles per company -------------------------------
// The seed's dual@ is a super_admin in TonyAI Gas and a standard user in TonyAI
// Mfg with Electricity; reporter@ holds central reporter rows for both with
// Mobile Combustion. Four drafts are planted as the owner: in Gas a Fuel record
// by the masterkey; in Mfg an Electricity and a Fuel record by the masterkey
// and a Fuel record by dual@. dual@ reads the whole of Gas, and of Mfg only
// Electricity and its own record: its super_admin role in Gas widens nothing
// in Mfg. reporter@'s Gas row is then made to name super_admin, as a grant
// naming that role does: a grant row still reads its categories and the
// holder's own records only. Neither can rewrite its own row's role. Restored
// and removed in a finally; a killed run is repaired by the next.
const MFG = '22222222-2222-2222-2222-222222220003';
const DUAL_EMAIL = 'dual@tonyai.local';
const REPORTER_EMAIL = 'reporter@tonyai.local';
const ROLES_PROBE = {
  gasFuel: '99999999-0f03-4000-8000-0000000000a1', // Gas, Fuel, masterkey
  mfgElectricity: '99999999-0f03-4000-8000-0000000000a2', // Mfg, Electricity, masterkey
  mfgFuel: '99999999-0f03-4000-8000-0000000000a3', // Mfg, Fuel, masterkey
  mfgOwn: '99999999-0f03-4000-8000-0000000000a4', // Mfg, Fuel, dual@
};

async function cleanupRolesProbe() {
  const owner = await ownerDb();
  await owner.activityRecord.deleteMany({ where: { id: { in: Object.values(ROLES_PROBE) } } });
  const reporter = await profileByEmail(REPORTER_EMAIL, 'id');
  if (reporter) {
    await owner.userSubsidiaryAccess.updateMany({
      where: { userId: reporter.id, subsidiaryId: GAS, kind: 'central_reporter' },
      data: { role: 'standard_user' },
    });
  }
}

async function probeRolesPerCompany() {
  console.log('▸ roles per company (phase3 D1/D2: dual@ super_admin in Gas, standard user in Mfg)');
  await cleanupRolesProbe(); // in case a previous run aborted
  try {
    const owner = await ownerDb();
    const admin = await owner.profile.findFirstOrThrow({ where: { email: ADMIN_EMAIL } });
    const dualToken = await getToken(DUAL_EMAIL);
    const dualId = subjectOf(dualToken);
    const record = (id, subsidiaryId, category, createdBy) => ({
      id, subsidiaryId, reportingYear: 2018, reportingPeriod: 'monthly', periodValue: 'March', category,
      scope: category === 'Electricity' ? 2 : 1, activityValue: 1, activityUnit: category === 'Electricity' ? 'kWh' : 'litres',
      activityType: category === 'Fuel' ? (createdBy === dualId ? 'petrol' : 'diesel') : null,
      calculation: { tCo2e: 0, factorId: 'rls-probe-placeholder' }, createdBy,
    });
    await owner.activityRecord.create({ data: record(ROLES_PROBE.gasFuel, GAS, 'Fuel', admin.id) });
    await owner.activityRecord.create({ data: record(ROLES_PROBE.mfgElectricity, MFG, 'Electricity', admin.id) });
    await owner.activityRecord.create({ data: record(ROLES_PROBE.mfgFuel, MFG, 'Fuel', admin.id) });
    await owner.activityRecord.create({ data: record(ROLES_PROBE.mfgOwn, MFG, 'Fuel', dualId) });
    const planted = `(${Object.values(ROLES_PROBE).join(',')})`;
    const seenBy = async (token) => {
      const res = await fetch(`${URL_}/rest/v1/activity_records?select=id&id=in.${planted}`, { headers: { apikey: ANON, Authorization: `Bearer ${token}` } });
      const body = await res.json();
      return Array.isArray(body) ? body.map((r) => r.id).sort() : body;
    };
    const dualSees = await seenBy(dualToken);
    const dualWants = [ROLES_PROBE.gasFuel, ROLES_PROBE.mfgElectricity, ROLES_PROBE.mfgOwn].sort();
    check(
      "activity_records: a super_admin in A and a standard user in B reads all of A, and of B only its ticked category and its own records",
      JSON.stringify(dualSees) === JSON.stringify(dualWants),
      `seen=${JSON.stringify(dualSees)}`,
    );
    const ownParty = await owner.activityRecord.findUniqueOrThrow({ where: { id: ROLES_PROBE.mfgOwn }, select: { entryParty: true } });
    check(
      "activity_records: a standard user's record in the company of that role is stored as a company user's (TA025)",
      ownParty.entryParty === 'company_user',
      `entry_party=${ownParty.entryParty}`,
    );

    // A grant row naming super_admin gives no super_admin's read.
    const reporterToken = await getToken(REPORTER_EMAIL);
    await owner.userSubsidiaryAccess.updateMany({
      where: { userId: subjectOf(reporterToken), subsidiaryId: GAS, kind: 'central_reporter' },
      data: { role: 'super_admin' },
    });
    const reporterSees = await seenBy(reporterToken);
    check(
      "activity_records: a central reporter row naming super_admin reads its categories and own records only, not the company",
      Array.isArray(reporterSees) && reporterSees.length === 0,
      `seen=${JSON.stringify(reporterSees)}`,
    );

    // Neither promotes itself: the client holds no write on access rows or roles.
    for (const [label, path, patch] of [
      ['its Mfg row to super_admin', `user_subsidiary_access?user_id=eq.${dualId}&subsidiary_id=eq.${MFG}`, { role: 'super_admin' }],
      ['its profile to masterkey', `profiles?id=eq.${dualId}`, { role: 'masterkey' }],
    ]) {
      const res = await fetch(`${URL_}/rest/v1/${path}`, {
        method: 'PATCH',
        headers: { apikey: ANON, Authorization: `Bearer ${dualToken}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      const rows = res.ok ? await res.json() : null;
      check(`a two-role person cannot change ${label} directly`, !res.ok || (Array.isArray(rows) && rows.length === 0), `status=${res.status}`);
    }
    const after = await owner.userSubsidiaryAccess.findFirstOrThrow({ where: { userId: dualId, subsidiaryId: MFG, kind: 'assigned' }, select: { role: true } });
    const profile = await owner.profile.findUniqueOrThrow({ where: { id: dualId }, select: { role: true } });
    check('the two-role person\'s Mfg role and account role are unchanged', after.role === 'standard_user' && profile.role === 'super_admin', `row=${after.role}, profile=${profile.role}`);
  } catch (e) {
    check('roles-per-company probe could run', false, e.message);
  } finally {
    await cleanupRolesProbe();
  }
}

// --- phase3 review F3: the closed-category mask (design D7) in RLS ----------
// A category a central reporter's grant names for a company is closed for that
// company's own standard users: the API masks it (`auth.guard.ts`), and since
// migration `20261201180000_phase3_review_fixes` so do the SELECT policies.
// reporter@ is given a grant in Energy naming Electricity (the probe's own row;
// the seed gives it none there); three drafts are planted in Energy — an
// Electricity and a Fuel record by the masterkey and an Electricity record by
// entry@, Energy's standard user with every category ticked. entry@ reads its
// own Electricity record and the Fuel record, never the masterkey's
// Electricity record; reporter@ reads both Electricity records and not the
// Fuel one. The mask's helper answers only a caller holding a company row in
// the company named, and never anon. Removed in a finally.
const CLOSED_PROBE = {
  closed: '99999999-0f04-4000-8000-0000000000a1', // Energy, Electricity, masterkey
  open: '99999999-0f04-4000-8000-0000000000a2', // Energy, Fuel, masterkey
  own: '99999999-0f04-4000-8000-0000000000a3', // Energy, Electricity (another month), entry@
};

async function cleanupClosedCategoryProbe() {
  const owner = await ownerDb();
  await owner.activityRecord.deleteMany({ where: { id: { in: Object.values(CLOSED_PROBE) } } });
  const reporter = await profileByEmail(REPORTER_EMAIL, 'id');
  if (reporter) {
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id, subsidiaryId: ENERGY, kind: 'central_reporter' } });
  }
}

async function probeClosedCategory(entryToken) {
  console.log("▸ a category a central reporter enters is closed for the company's standard users (phase3 D7, review F3)");
  await cleanupClosedCategoryProbe(); // in case a previous run aborted
  try {
    const owner = await ownerDb();
    const admin = await owner.profile.findFirstOrThrow({ where: { email: ADMIN_EMAIL } });
    const entryId = subjectOf(entryToken);
    const reporterToken = await getToken(REPORTER_EMAIL);
    const reporterId = subjectOf(reporterToken);
    const energy = await owner.subsidiary.findUniqueOrThrow({ where: { id: ENERGY }, select: { organisationId: true } });
    const record = (id, category, createdBy, periodValue = 'March') => ({
      id, subsidiaryId: ENERGY, reportingYear: 2018, reportingPeriod: 'monthly', periodValue, category,
      scope: category === 'Electricity' ? 2 : 1, activityValue: 1, activityUnit: category === 'Electricity' ? 'kWh' : 'litres',
      activityType: category === 'Fuel' ? 'diesel' : null,
      calculation: { tCo2e: 0, factorId: 'rls-probe-placeholder' }, createdBy,
    });
    // The records first: entry@'s own is a company user's (TA025), entered
    // before any central reporter holds the category (TA026 compares parties).
    await owner.activityRecord.create({ data: record(CLOSED_PROBE.closed, 'Electricity', admin.id) });
    await owner.activityRecord.create({ data: record(CLOSED_PROBE.open, 'Fuel', admin.id) });
    await owner.activityRecord.create({ data: record(CLOSED_PROBE.own, 'Electricity', entryId, 'April') });
    const planted = `(${Object.values(CLOSED_PROBE).join(',')})`;
    const seenBy = async (token) => {
      const res = await fetch(`${URL_}/rest/v1/activity_records?select=id&id=in.${planted}`, { headers: { apikey: ANON, Authorization: `Bearer ${token}` } });
      const body = await res.json();
      return Array.isArray(body) ? body.map((r) => r.id).sort() : body;
    };
    const entryBefore = await seenBy(entryToken);
    check(
      'closed-category probe: with no grant naming it, Energy\'s standard user reads all three planted records',
      JSON.stringify(entryBefore) === JSON.stringify(Object.values(CLOSED_PROBE).sort()),
      `seen=${JSON.stringify(entryBefore)}`,
    );

    await owner.userSubsidiaryAccess.create({
      data: { userId: reporterId, subsidiaryId: ENERGY, organisationId: energy.organisationId, kind: 'central_reporter', role: 'standard_user', categories: ['Electricity'] },
    });
    const entrySees = await seenBy(entryToken);
    check(
      "activity_records: a category a central reporter's grant names is closed for the company's standard user — its own records and other categories stay readable",
      JSON.stringify(entrySees) === JSON.stringify([CLOSED_PROBE.open, CLOSED_PROBE.own].sort()),
      `seen=${JSON.stringify(entrySees)}`,
    );
    const reporterSees = await seenBy(reporterToken);
    check(
      "activity_records: the central reporter reads the category its grant names, by anyone, and nothing else of the company",
      JSON.stringify(reporterSees) === JSON.stringify([CLOSED_PROBE.closed, CLOSED_PROBE.own].sort()),
      `seen=${JSON.stringify(reporterSees)}`,
    );
    const superSees = await seenBy(await getToken(SUPER_ADMIN_EMAIL));
    check(
      "activity_records: the company's super_admin is not masked",
      JSON.stringify(superSees) === JSON.stringify(Object.values(CLOSED_PROBE).sort()),
      `seen=${JSON.stringify(superSees)}`,
    );

    // The helper the policies call: through /rpc it answers a caller with a
    // company row in the company, false for any other company, and never anon.
    const rpc = async (headers, subsidiary) => {
      const res = await fetch(`${URL_}/rest/v1/rpc/category_entered_by_central_reporter`, {
        method: 'POST',
        headers: { apikey: ANON, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ subsidiary, category: 'Electricity' }),
      });
      return { status: res.status, body: res.ok ? await res.json() : null };
    };
    const mine = await rpc({ Authorization: `Bearer ${entryToken}` }, ENERGY);
    const other = await rpc({ Authorization: `Bearer ${entryToken}` }, GAS);
    const anon = await rpc({}, ENERGY);
    check(
      'the mask helper answers its caller for a company it holds a row in, false for another company, and refuses anon',
      mine.status === 200 && mine.body === true && other.status === 200 && other.body === false && anon.status >= 400,
      `own=${mine.status}/${mine.body}, other=${other.status}/${other.body}, anon=${anon.status}`,
    );
  } catch (e) {
    check('closed-category probe could run', false, e.message);
  } finally {
    await cleanupClosedCategoryProbe();
  }
}

async function probeCentralReporterGrant(entryToken) {
  console.log("▸ a central reporter's grant (INC-2.6 §4: TonyAI Logistics for entry@)");
  const entryId = subjectOf(entryToken);
  await cleanupGrantProbe(entryId); // in case a previous run aborted
  const before = await entryLogisticsRow(entryId);
  if (before?.kind !== 'central_reporter' || JSON.stringify(before.categories) !== JSON.stringify(ALL_CATEGORIES)) {
    check("grant probe: entry's Logistics row is the seed's central reporter grant before the probe", false, `row=${JSON.stringify(before)}`);
    return;
  }
  const setGrant = async (categories) => {
    const res = await svc('PATCH', `user_subsidiary_access?user_id=eq.${entryId}&subsidiary_id=eq.${LOGISTICS}`, { categories });
    if (!res.ok) throw new Error(`narrowing entry's Logistics grant failed: ${res.status} ${await res.text()}`);
  };
  const ids = async (table, column, query) => {
    const res = await fetch(`${URL_}/rest/v1/${table}?select=${column}&${query}`, { headers: { apikey: ANON, Authorization: `Bearer ${entryToken}` } });
    const body = await res.json();
    return Array.isArray(body) ? body.map((r) => r[column]).sort() : body;
  };
  const tail = (v) => (Array.isArray(v) ? v.map((id) => id.slice(-2)).join(',') : JSON.stringify(v));
  const planted = `(${GRANT_PROBE.ticked},${GRANT_PROBE.foreign},${GRANT_PROBE.own})`;
  const files = `(${GRANT_PROBE.evidence},${GRANT_PROBE.hiddenEvidence})`;
  const seen = async () => ({
    records: await ids('activity_records', 'id', `id=in.${planted}`),
    links: await ids('activity_record_evidence', 'activity_record_id', `evidence_id=in.${files}`),
    files: await ids('evidence', 'id', `id=in.${files}`),
  });
  try {
    const owner = await ownerDb();
    const admin = await owner.profile.findFirstOrThrow({ where: { email: ADMIN_EMAIL } });
    const record = (id, category, createdBy) => ({
      id, subsidiaryId: LOGISTICS, reportingYear: 2019, reportingPeriod: 'monthly', periodValue: 'March', category,
      scope: category === 'Electricity' ? 2 : 1, activityValue: 1, activityUnit: category === 'Electricity' ? 'kWh' : 'litres',
      activityType: category === 'Fuel' ? (createdBy === entryId ? 'petrol' : 'diesel') : null,
      calculation: { tCo2e: 0, factorId: 'rls-probe-placeholder' }, createdBy,
    });
    await setGrant(['Electricity', 'Fuel']);
    await owner.activityRecord.create({ data: record(GRANT_PROBE.ticked, 'Electricity', admin.id) });
    await owner.activityRecord.create({ data: record(GRANT_PROBE.foreign, 'Fuel', admin.id) });
    await owner.activityRecord.create({ data: record(GRANT_PROBE.own, 'Fuel', entryId) });
    const stored = await owner.activityRecord.findUniqueOrThrow({ where: { id: GRANT_PROBE.own }, select: { reportedBySubsidiaryId: true, entryParty: true } });
    check(
      "activity_records: a central reporter's record, written with no party, is stored as a central reporter's and names no reporting company (TA025, phase3 D7)",
      stored.entryParty === 'central_reporter' && stored.reportedBySubsidiaryId === null,
      `entry_party=${stored.entryParty}, reported_by_subsidiary_id=${stored.reportedBySubsidiaryId}`,
    );
    const file = (id) => ({
      id, subsidiaryId: LOGISTICS, storagePath: `rls-probe/${id}.pdf`,
      fileName: 'rls-probe-grant.pdf', mimeType: 'application/pdf', sizeBytes: 1, uploadedBy: admin.id,
    });
    await owner.evidence.createMany({ data: [file(GRANT_PROBE.evidence), file(GRANT_PROBE.hiddenEvidence)] });
    await owner.activityRecordEvidence.createMany({
      data: [
        ...[GRANT_PROBE.ticked, GRANT_PROBE.foreign, GRANT_PROBE.own].map((activityRecordId) => ({
          activityRecordId, evidenceId: GRANT_PROBE.evidence, subsidiaryId: LOGISTICS, linkedBy: admin.id,
        })),
        { activityRecordId: GRANT_PROBE.foreign, evidenceId: GRANT_PROBE.hiddenEvidence, subsidiaryId: LOGISTICS, linkedBy: admin.id },
      ],
    });

    const all = [GRANT_PROBE.ticked, GRANT_PROBE.foreign, GRANT_PROBE.own].sort();
    let view = await seen();
    check(
      "central reporter: at a grant company it reads the grant's categories' records, their links and files",
      JSON.stringify(view.records) === JSON.stringify(all) && JSON.stringify(view.links) === JSON.stringify([...all, GRANT_PROBE.foreign].sort()) &&
        JSON.stringify(view.files) === JSON.stringify([GRANT_PROBE.evidence, GRANT_PROBE.hiddenEvidence].sort()),
      `records=${tail(view.records)}, links=${tail(view.links)}, files=${tail(view.files)}`,
    );

    await setGrant(['Electricity']);
    view = await seen();
    const narrowed = [GRANT_PROBE.ticked, GRANT_PROBE.own].sort();
    check(
      'central reporter: after a category is taken out of the grant it reads its own records in it, not another author\'s, nor a file backing only those',
      JSON.stringify(view.records) === JSON.stringify(narrowed) && JSON.stringify(view.links) === JSON.stringify(narrowed) &&
        JSON.stringify(view.files) === JSON.stringify([GRANT_PROBE.evidence]),
      `records=${tail(view.records)}, links=${tail(view.links)}, files=${tail(view.files)}`,
    );

    const withdraw = await svc('DELETE', `user_subsidiary_access?user_id=eq.${entryId}&subsidiary_id=eq.${LOGISTICS}`);
    if (!withdraw.ok) throw new Error(`withdrawing entry's Logistics grant failed: ${withdraw.status} ${await withdraw.text()}`);
    view = await seen();
    const [records, links, evidence] = await Promise.all([
      count('activity_records', { token: entryToken, query: `select=id&subsidiary_id=eq.${LOGISTICS}` }),
      count('activity_record_evidence', { token: entryToken, query: `select=evidence_id&subsidiary_id=eq.${LOGISTICS}` }),
      count('evidence', { token: entryToken, query: `select=id&subsidiary_id=eq.${LOGISTICS}` }),
    ]);
    check(
      'central reporter: after the company is taken out of the grant it reads nothing of that company, its own records included',
      view.records.length === 0 && view.links.length === 0 && view.files.length === 0 && records.total === 0 && links.total === 0 && evidence.total === 0,
      `records=${records.error ?? records.total}, links=${links.error ?? links.total}, files=${evidence.error ?? evidence.total}`,
    );

    const gas = await count('activity_records', { token: entryToken, query: `select=id&subsidiary_id=eq.${GAS}` });
    check('central reporter: nothing at a company outside the grant', gas.total === 0, `Gas records=${gas.error ?? gas.total}`);

    // The kind is not the holder's to write: PostgREST never reaches it.
    const ownRow = await fetch(`${URL_}/rest/v1/user_subsidiary_access?user_id=eq.${entryId}&subsidiary_id=eq.${ENERGY}`, {
      method: 'PATCH',
      headers: { apikey: ANON, Authorization: `Bearer ${entryToken}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ kind: 'central_reporter' }),
    });
    const ownRowBody = await ownRow.json().catch(() => null);
    const energyRow = await fetch(`${URL_}/rest/v1/user_subsidiary_access?select=kind&user_id=eq.${entryId}&subsidiary_id=eq.${ENERGY}`, {
      headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
    }).then((r) => r.json());
    check(
      "user_subsidiary_access: a signed-in user cannot write an access row's kind",
      (!ownRow.ok || (Array.isArray(ownRowBody) && ownRowBody.length === 0)) && energyRow[0]?.kind === 'assigned',
      `patch=${ownRow.status} ${ownRowBody?.code ?? ''}, Energy kind=${energyRow[0]?.kind}`,
    );
  } catch (e) {
    check('grant probe could run', false, e.message);
  } finally {
    await cleanupGrantProbe(entryId);
    const restored = await entryLogisticsRow(entryId);
    check(
      "grant probe: entry's Logistics row is back to the seed's central reporter grant",
      restored?.kind === 'central_reporter' && JSON.stringify(restored.categories) === JSON.stringify(ALL_CATEGORIES),
      `row=${JSON.stringify(restored)}`,
    );
  }
}

// --- inc28-fuel-bulk (D14): fuel accounts, rows and batches -----------------
// Planted as the owner (the client roles hold SELECT only on the three tables)
// in the seeded organisation and in the foreign one, found again by fixed ids.
// entry@'s Energy grant is narrowed to Mobile Combustion for the probe, so a
// stationary (`Fuel`) row and batch of Energy fall outside its categories.
const FUEL_PROBE = {
  accEnergy: '99999999-28f0-4000-8000-0000000000a1',
  accTrading: '99999999-28f0-4000-8000-0000000000a2',
  accUnmatched: '99999999-28f0-4000-8000-0000000000a3',
  accForeign: '99999999-28f0-4000-8000-0000000000a4',
  imp: '99999999-28f0-4000-8000-0000000000b1',
  impForeign: '99999999-28f0-4000-8000-0000000000b2',
  batchLogistics: '99999999-28f0-4000-8000-0000000000c1',
  batchTrading: '99999999-28f0-4000-8000-0000000000c2',
  batchEnergyFuel: '99999999-28f0-4000-8000-0000000000c3',
  batchEnergyMobile: '99999999-28f0-4000-8000-0000000000c4',
  batchForeign: '99999999-28f0-4000-8000-0000000000c5',
  // entry@'s own batches: in Trading (not granted) and in Energy (stationary,
  // `Fuel`, unticked during the probe).
  batchEntryTrading: '99999999-28f0-4000-8000-0000000000c6',
  batchEntryEnergyFuel: '99999999-28f0-4000-8000-0000000000c7',
  rowLogisticsMobile: '99999999-28f0-4000-8000-0000000000d1',
  rowLogisticsFuel: '99999999-28f0-4000-8000-0000000000d2',
  rowTrading: '99999999-28f0-4000-8000-0000000000d3',
  rowNoCompanyAdmin: '99999999-28f0-4000-8000-0000000000d4',
  rowNoCompanyEntry: '99999999-28f0-4000-8000-0000000000d5',
  rowEnergyMobile: '99999999-28f0-4000-8000-0000000000d6',
  rowEnergyFuel: '99999999-28f0-4000-8000-0000000000d7',
  rowForeign: '99999999-28f0-4000-8000-0000000000d8',
  // Rows with a company held by a scoped user: entry@'s in Trading, in no
  // batch (it reads it) and in a batch (it does not: a batched row follows its
  // batch); approver@'s in Trading (it does not: a super_admin reads a row
  // with a company by grant only).
  rowEntryHeldTrading: '99999999-28f0-4000-8000-0000000000d9',
  rowEntryBatchedTrading: '99999999-28f0-4000-8000-0000000000da',
  rowSuperAdminHeldTrading: '99999999-28f0-4000-8000-0000000000db',
  // Rows in Energy stationary (`Fuel`, unticked for entry@ during the probe)
  // batches: entry@'s own batch (it reads the batch, so its rows) and the
  // masterkey's (it reads neither).
  rowInEntryEnergyFuelBatch: '99999999-28f0-4000-8000-0000000000dc',
  rowInAdminEnergyFuelBatch: '99999999-28f0-4000-8000-0000000000dd',
};
const FUEL_PROBE_NARROWED = ['Mobile Combustion'];
const SEED_FUEL_ACCOUNTS = ['55555555-5555-5555-5555-5555555f0001', '55555555-5555-5555-5555-5555555f0002'];

// The fuel probe's own rows, by their fixed ids only. entry@'s grant is
// never touched here: the probe narrows it only from the seed's exact state
// and restores exactly what it read (`probeFuelTables`).
async function cleanupFuelProbe() {
  const owner = await ownerDb();
  const ids = (prefix) => Object.entries(FUEL_PROBE).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
  await owner.fuelRow.deleteMany({ where: { id: { in: ids('row') } } });
  await owner.fuelBatch.deleteMany({ where: { id: { in: ids('batch') } } });
  await owner.fuelAccount.deleteMany({ where: { id: { in: ids('acc') } } });
  await owner.importBatch.deleteMany({ where: { id: { in: ids('imp') } } });
}

async function seedFuelProbe(entryId, energyCompany = ENERGY) {
  // Narrowing entry@'s Energy grant is the caller's step (probeFuelTables).
  const owner = await ownerDb();
  const admin = await profileByEmail(ADMIN_EMAIL);
  const superAdmin = await profileByEmail(SUPER_ADMIN_EMAIL);
  const org = admin.organisation_id;
  const sha = (n) => String(n).padStart(64, 'a');
  const confirmed = (id, organisationId, subsidiaryId, code) => ({
    id, organisationId, source: 'petrol_ofisi', code, name: `RLS probe ${code}`, subsidiaryId,
    state: 'confirmed', confirmedBy: admin.id, confirmedAt: new Date(), createdBy: admin.id,
  });
  await owner.fuelAccount.createMany({
    data: [
      confirmed(FUEL_PROBE.accEnergy, org, energyCompany, 'RLS-PROBE-ENERGY'),
      confirmed(FUEL_PROBE.accTrading, org, TRADING, 'RLS-PROBE-TRADING'),
      { id: FUEL_PROBE.accUnmatched, organisationId: org, source: 'petrol_ofisi', code: 'RLS-PROBE-UNMATCHED', name: 'RLS probe unmatched', createdBy: admin.id },
      confirmed(FUEL_PROBE.accForeign, FOREIGN_ORG, FOREIGN_SUB_ID, 'RLS-PROBE-FOREIGN'),
    ],
  });
  const imp = (id, organisationId) => ({
    id, organisationId, uploadedBy: admin.id, subsidiaryIds: [], fileName: 'rls-probe-fuel.xlsx', fileFormat: 'xlsx',
    sizeBytes: 1, sha256: sha(id.slice(-2)), status: 'completed', totalRows: 1, source: 'petrol_ofisi',
  });
  await owner.importBatch.createMany({ data: [imp(FUEL_PROBE.imp, org), imp(FUEL_PROBE.impForeign, FOREIGN_ORG)] });
  const batch = (id, organisationId, subsidiaryId, fuelAccountId, usage, createdBy = admin.id) => ({
    id, organisationId, subsidiaryId, fuelAccountId, source: 'petrol_ofisi', invoiceRef: `RLS-${id.slice(-2)}`, sequence: 1,
    usage, category: usage === 'stationary' ? 'Fuel' : 'Mobile Combustion', createdBy,
  });
  const LOGISTICS_ACCOUNT = SEED_FUEL_ACCOUNTS[0];
  await owner.fuelBatch.createMany({
    data: [
      batch(FUEL_PROBE.batchLogistics, org, LOGISTICS, LOGISTICS_ACCOUNT, 'on_road'),
      batch(FUEL_PROBE.batchTrading, org, TRADING, FUEL_PROBE.accTrading, 'on_road'),
      batch(FUEL_PROBE.batchEnergyFuel, org, energyCompany, FUEL_PROBE.accEnergy, 'stationary'),
      batch(FUEL_PROBE.batchEnergyMobile, org, energyCompany, FUEL_PROBE.accEnergy, 'on_road'),
      batch(FUEL_PROBE.batchForeign, FOREIGN_ORG, FOREIGN_SUB_ID, FUEL_PROBE.accForeign, 'on_road'),
      batch(FUEL_PROBE.batchEntryTrading, org, TRADING, FUEL_PROBE.accTrading, 'on_road', entryId),
      batch(FUEL_PROBE.batchEntryEnergyFuel, org, energyCompany, FUEL_PROBE.accEnergy, 'stationary', entryId),
    ],
  });
  const row = (id, n, organisationId, importBatchId, fuelAccountId, subsidiaryId, usage, holderId, extra = {}) => ({
    id, organisationId, importBatchId, holderId, source: 'petrol_ofisi', dedupeDigest: sha(`d${n}`), fuelAccountId,
    rawFuel: 'Motorin Med', fuel: 'diesel', usage, litres: '10.000', transactionAt: new Date('2025-03-14T10:00:00Z'),
    year: 2025, month: 3, invoiceRef: 'RLS-INV', fileRow: n + 1, state: subsidiaryId ? 'ready' : 'waiting_account', subsidiaryId,
    ...extra,
  });
  await owner.fuelRow.createMany({
    data: [
      row(FUEL_PROBE.rowLogisticsMobile, 1, org, FUEL_PROBE.imp, LOGISTICS_ACCOUNT, LOGISTICS, 'on_road', admin.id),
      row(FUEL_PROBE.rowLogisticsFuel, 2, org, FUEL_PROBE.imp, LOGISTICS_ACCOUNT, LOGISTICS, 'stationary', admin.id),
      row(FUEL_PROBE.rowTrading, 3, org, FUEL_PROBE.imp, FUEL_PROBE.accTrading, TRADING, 'on_road', admin.id),
      row(FUEL_PROBE.rowNoCompanyAdmin, 4, org, FUEL_PROBE.imp, FUEL_PROBE.accUnmatched, null, 'on_road', admin.id),
      row(FUEL_PROBE.rowNoCompanyEntry, 5, org, FUEL_PROBE.imp, FUEL_PROBE.accUnmatched, null, 'on_road', entryId),
      row(FUEL_PROBE.rowEnergyMobile, 6, org, FUEL_PROBE.imp, FUEL_PROBE.accEnergy, energyCompany, 'on_road', admin.id),
      row(FUEL_PROBE.rowEnergyFuel, 7, org, FUEL_PROBE.imp, FUEL_PROBE.accEnergy, energyCompany, 'stationary', admin.id),
      row(FUEL_PROBE.rowForeign, 8, FOREIGN_ORG, FUEL_PROBE.impForeign, FUEL_PROBE.accForeign, FOREIGN_SUB_ID, 'on_road', admin.id),
      row(FUEL_PROBE.rowEntryHeldTrading, 9, org, FUEL_PROBE.imp, FUEL_PROBE.accTrading, TRADING, 'on_road', entryId,
        { state: 'held', holdReason: 'fuel_out_of_scope' }),
      row(FUEL_PROBE.rowEntryBatchedTrading, 10, org, FUEL_PROBE.imp, FUEL_PROBE.accTrading, TRADING, 'on_road', entryId,
        { state: 'assigned', fuelBatchId: FUEL_PROBE.batchEntryTrading, invoiceRef: `RLS-${FUEL_PROBE.batchEntryTrading.slice(-2)}` }),
      row(FUEL_PROBE.rowSuperAdminHeldTrading, 11, org, FUEL_PROBE.imp, FUEL_PROBE.accTrading, TRADING, 'on_road', superAdmin.id,
        { state: 'held', holdReason: 'fuel_out_of_scope' }),
      row(FUEL_PROBE.rowInEntryEnergyFuelBatch, 12, org, FUEL_PROBE.imp, FUEL_PROBE.accEnergy, energyCompany, 'stationary', entryId,
        { state: 'assigned', fuelBatchId: FUEL_PROBE.batchEntryEnergyFuel, invoiceRef: `RLS-${FUEL_PROBE.batchEntryEnergyFuel.slice(-2)}` }),
      row(FUEL_PROBE.rowInAdminEnergyFuelBatch, 13, org, FUEL_PROBE.imp, FUEL_PROBE.accEnergy, energyCompany, 'stationary', admin.id,
        { state: 'assigned', fuelBatchId: FUEL_PROBE.batchEnergyFuel, invoiceRef: `RLS-${FUEL_PROBE.batchEnergyFuel.slice(-2)}` }),
    ],
  });
}

async function probeFuelTables(entryToken) {
  console.log('▸ fuel accounts, rows and batches (inc28-fuel-bulk D14)');
  const entryId = subjectOf(entryToken);
  await cleanupFuelProbe(); // in case a previous run aborted
  // entry@'s Energy grant is narrowed only from the seed's exact state, and put
  // back to exactly what was read: the probe never widens a grant.
  const before = await entryEnergyCategories(entryId);
  if (JSON.stringify(before) !== JSON.stringify(ALL_CATEGORIES)) {
    check("fuel probe: entry's Energy grant is the seed's (every category) before the probe", false, `categories=${JSON.stringify(before)}`);
    return;
  }
  let narrowed = false;
  const writeProbeId = randomUUID();
  try {
    await seedFuelProbe(entryId);
    await setEntryEnergyCategories(entryId, FUEL_PROBE_NARROWED);
    narrowed = true;
    const planted = (prefix) => Object.entries(FUEL_PROBE).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
    const accounts = [...planted('acc'), ...SEED_FUEL_ACCOUNTS];
    const scope = { acc: accounts, row: planted('row'), batch: planted('batch') };
    const TABLE = { acc: 'fuel_accounts', row: 'fuel_rows', batch: 'fuel_batches' };
    const seen = async (token, kind) => {
      const headers = { apikey: ANON };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${URL_}/rest/v1/${TABLE[kind]}?select=id&id=in.(${scope[kind].join(',')})`, { headers });
      const body = await res.json();
      return Array.isArray(body) ? body.map((r) => r.id).sort() : body;
    };
    const P = FUEL_PROBE;
    const ORG_ACCOUNTS = [P.accEnergy, P.accTrading, P.accUnmatched, ...SEED_FUEL_ACCOUNTS];
    const ORG_ROWS = planted('row').filter((id) => id !== P.rowForeign);
    const ORG_BATCHES = planted('batch').filter((id) => id !== P.batchForeign);
    const expected = {
      anon: { acc: [], row: [], batch: [] },
      // Organisation-wide, never the foreign organisation's.
      masterkey: { acc: ORG_ACCOUNTS, row: ORG_ROWS, batch: ORG_BATCHES },
      auditor: { acc: ORG_ACCOUNTS, row: ORG_ROWS, batch: ORG_BATCHES },
      // Granted Energy and Logistics (not Trading): their accounts, rows and
      // batches; no unmatched account, the associate's never (nobody holds it),
      // no row without a company it does not hold.
      super_admin: {
        acc: [P.accEnergy, SEED_FUEL_ACCOUNTS[0]],
        row: [P.rowLogisticsMobile, P.rowLogisticsFuel, P.rowEnergyMobile, P.rowEnergyFuel, P.rowInEntryEnergyFuelBatch, P.rowInAdminEnergyFuelBatch],
        batch: [P.batchLogistics, P.batchEnergyFuel, P.batchEnergyMobile, P.batchEntryEnergyFuel],
      },
      // No account list; Logistics (every category) and Energy's Mobile
      // Combustion, not Energy's stationary row and batch; its own row with no
      // company, not the masterkey's.
      // Its own batch in a granted company even in an unticked category, never
      // in Trading; its held row in Trading while in no batch, not once batched;
      // a batch's rows exactly when it reads the batch (its own Energy `Fuel`
      // batch's row, not the masterkey's Energy `Fuel` batch's).
      standard_user: {
        acc: [],
        row: [P.rowLogisticsMobile, P.rowLogisticsFuel, P.rowNoCompanyEntry, P.rowEnergyMobile, P.rowEntryHeldTrading, P.rowInEntryEnergyFuelBatch],
        batch: [P.batchLogistics, P.batchEnergyMobile, P.batchEntryEnergyFuel],
      },
    };
    const tokens = {
      anon: null,
      masterkey: await getToken(ADMIN_EMAIL),
      auditor: await getToken(AUDITOR_EMAIL),
      super_admin: await getToken(SUPER_ADMIN_EMAIL),
      standard_user: entryToken,
    };
    for (const [role, want] of Object.entries(expected)) {
      for (const kind of ['acc', 'row', 'batch']) {
        const got = await seen(tokens[role], kind);
        check(
          `${TABLE[kind]}: ${role} reads exactly D14's rows (another organisation, an ungranted company, an unticked category, a row with no company it does not hold)`,
          JSON.stringify(got) === JSON.stringify([...want[kind]].sort()),
          `seen=${JSON.stringify(got)}`,
        );
      }
    }
    // The client roles read and never write (SELECT only).
    const write = await fetch(`${URL_}/rest/v1/fuel_accounts`, {
      method: 'POST',
      headers: { apikey: ANON, Authorization: `Bearer ${tokens.masterkey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: writeProbeId, organisation_id: (await profileByEmail(ADMIN_EMAIL)).organisation_id, source: 'shell', code: 'RLS-PROBE-WRITE', name: 'x', created_by: subjectOf(tokens.masterkey), updated_at: new Date().toISOString() }),
    });
    check('fuel_accounts: a signed-in masterkey cannot insert through PostgREST', !write.ok, `status=${write.status}`);
  } finally {
    await cleanupFuelProbe();
    // Only the account this probe tried to write, by the id it chose.
    const owner = await ownerDb();
    await owner.fuelAccount.deleteMany({ where: { id: writeProbeId } });
    if (narrowed) await setEntryEnergyCategories(entryId, before);
    const after = await entryEnergyCategories(entryId);
    check("fuel probe: entry's Energy grant is back to exactly what it was", JSON.stringify(after) === JSON.stringify(before), `categories=${JSON.stringify(after)}`);
  }
}

// --- phase3 (design D9, D10, D11): bulk upload rows and saved choices -------
// Planted as the owner (the client roles hold SELECT only on both tables) in
// the seeded organisation and in the foreign one, found again by fixed ids.
// entry@'s Energy company row is narrowed to `NARROWED` (no Mobile
// Combustion, the only bulk category), so Energy's rows are its own uploads
// only; its Logistics central reporter grant (every category) reads
// Logistics' rows and the saved choices, until it too is narrowed to
// `NARROWED`. Both narrowings are ones `cleanupCategoryProbe` and
// `cleanupGrantProbe` repair should a run be killed; each is put back to
// exactly what was read.
const BULK_PROBE = {
  impAdmin: '99999999-0b17-4000-8000-0000000000b1',
  impEntry: '99999999-0b17-4000-8000-0000000000b2',
  impForeign: '99999999-0b17-4000-8000-0000000000b3',
  rowEnergyAdmin: '99999999-0b17-4000-8000-0000000000d1',
  rowEnergyEntry: '99999999-0b17-4000-8000-0000000000d2',
  rowLogisticsAdmin: '99999999-0b17-4000-8000-0000000000d3',
  rowTradingAdmin: '99999999-0b17-4000-8000-0000000000d4',
  // entry@'s own upload's row in Trading, which it holds no row for.
  rowTradingEntry: '99999999-0b17-4000-8000-0000000000d5',
  rowNoEntityEntry: '99999999-0b17-4000-8000-0000000000d6',
  rowNoEntityAdmin: '99999999-0b17-4000-8000-0000000000d7',
  rowForeign: '99999999-0b17-4000-8000-0000000000d8',
  // The foreign organisation's row with no entity, "uploaded" by the seeded
  // masterkey's id: the uploader branch still requires its organisation.
  rowForeignNoEntity: '99999999-0b17-4000-8000-0000000000d9',
  mapValue: '99999999-0b17-4000-8000-0000000000e1',
  mapEntity: '99999999-0b17-4000-8000-0000000000e2',
  mapColumns: '99999999-0b17-4000-8000-0000000000e3',
  mapForeign: '99999999-0b17-4000-8000-0000000000e4',
  // Group B item 19: entry@'s central reporter grant is Logistics only, so an
  // answer naming Energy (mapEntity) or a location of Energy is hidden from it;
  // one naming Logistics, a Logistics location, or out of scope is read.
  mapLocationEnergy: '99999999-0b17-4000-8000-0000000000e5',
  mapEntityLogistics: '99999999-0b17-4000-8000-0000000000e6',
  mapLocationLogistics: '99999999-0b17-4000-8000-0000000000e7',
  mapOutOfScope: '99999999-0b17-4000-8000-0000000000e8',
};
// Seed locations (packages/db/prisma/seed.ts): Istanbul HQ of Energy, Izmir Freight Hub of Logistics.
const ENERGY_LOCATION = '33333333-3333-3333-3333-333333330001';
const LOGISTICS_LOCATION = '33333333-3333-3333-3333-333333330006';
const BULK_PROBE_CATEGORY = 'Mobile Combustion';

async function cleanupBulkProbe() {
  const owner = await ownerDb();
  const ids = (prefix) => Object.entries(BULK_PROBE).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
  await owner.bulkRow.deleteMany({ where: { id: { in: ids('row') } } });
  await owner.bulkMapping.deleteMany({ where: { id: { in: ids('map') } } });
  await owner.importBatch.deleteMany({ where: { id: { in: ids('imp') } } });
}

async function seedBulkProbe(entryId, stagedCompany = ENERGY) {
  const owner = await ownerDb();
  const admin = await profileByEmail(ADMIN_EMAIL);
  const org = admin.organisation_id;
  const P = BULK_PROBE;
  const imp = (id, organisationId, uploadedBy) => ({
    id, organisationId, uploadedBy, subsidiaryIds: [], fileName: 'rls-probe-bulk.xlsx', fileFormat: 'xlsx', sizeBytes: 1,
    sha256: id.slice(-2).padStart(64, 'b'), status: 'completed', totalRows: 1, source: 'bulk', state: 'sent',
    // The row's own file, the only path TA031 admits (phase3-follow-ups-group-a).
    category: BULK_PROBE_CATEGORY, storagePath: `${organisationId}/${id}/source.xlsx`,
  });
  await owner.importBatch.createMany({ data: [imp(P.impAdmin, org, admin.id), imp(P.impEntry, org, entryId), imp(P.impForeign, FOREIGN_ORG, admin.id)] });
  let n = 0;
  const staged = (id, organisationId, importBatchId, uploadedBy, subsidiaryId) => ({
    id, organisationId, importBatchId, uploadedBy, category: BULK_PROBE_CATEGORY, rowNumber: ++n + 1, subsidiaryId, state: 'staged',
    periodKind: 'monthly', year: 2025, month: 3, quantity: '10.5', fields: { plate: '34ABC123', fuel: 'diesel' },
    dedupeDigest: String(n).padStart(64, 'c'),
  });
  const skipped = (id, organisationId, importBatchId, uploadedBy, skipReason) => ({
    id, organisationId, importBatchId, uploadedBy, category: BULK_PROBE_CATEGORY, rowNumber: ++n + 1, state: 'skipped', skipReason,
    fields: { entity: 'RLS probe name' },
  });
  await owner.bulkRow.createMany({
    data: [
      staged(P.rowEnergyAdmin, org, P.impAdmin, admin.id, stagedCompany),
      staged(P.rowEnergyEntry, org, P.impEntry, entryId, ENERGY),
      staged(P.rowLogisticsAdmin, org, P.impAdmin, admin.id, LOGISTICS),
      staged(P.rowTradingAdmin, org, P.impAdmin, admin.id, TRADING),
      staged(P.rowTradingEntry, org, P.impEntry, entryId, TRADING),
      skipped(P.rowNoEntityEntry, org, P.impEntry, entryId, 'out_of_scope'),
      skipped(P.rowNoEntityAdmin, org, P.impAdmin, admin.id, 'missing_field'),
      staged(P.rowForeign, FOREIGN_ORG, P.impForeign, admin.id, FOREIGN_SUB_ID),
      skipped(P.rowForeignNoEntity, FOREIGN_ORG, P.impForeign, admin.id, 'out_of_scope'),
    ],
  });
  const map = (id, organisationId, kind, extra) => ({ id, organisationId, category: BULK_PROBE_CATEGORY, kind, savedBy: admin.id, ...extra });
  await owner.bulkMapping.createMany({
    data: [
      map(P.mapValue, org, 'value', { fieldKey: 'fuel', foldedKey: 'rls probe motorin', value: 'diesel' }),
      map(P.mapEntity, org, 'entity', { foldedKey: 'rls probe energy', subsidiaryId: ENERGY }),
      map(P.mapColumns, org, 'column_set', { foldedKey: 'b'.repeat(64), value: { entity: 0, quantity: 1 } }),
      map(P.mapForeign, FOREIGN_ORG, 'value', { fieldKey: 'fuel', foldedKey: 'rls probe motorin', value: 'diesel' }),
      map(P.mapLocationEnergy, org, 'entity', { foldedKey: 'rls probe energy depot', subsidiaryId: ENERGY, locationId: ENERGY_LOCATION }),
      map(P.mapEntityLogistics, org, 'entity', { foldedKey: 'rls probe logistics', subsidiaryId: LOGISTICS }),
      map(P.mapLocationLogistics, org, 'entity', { foldedKey: 'rls probe logistics hub', subsidiaryId: LOGISTICS, locationId: LOGISTICS_LOCATION }),
      map(P.mapOutOfScope, org, 'entity', { foldedKey: 'rls probe out of scope', value: 'out_of_scope' }),
    ],
  });
}

async function setEntryLogisticsCategories(entryId, categories) {
  const res = await svc('PATCH', `user_subsidiary_access?user_id=eq.${entryId}&subsidiary_id=eq.${LOGISTICS}&kind=eq.central_reporter`, { categories });
  if (!res.ok) throw new Error(`writing entry's Logistics categories failed: ${res.status} ${await res.text()}`);
  const now = (await entryLogisticsRow(entryId))?.categories;
  if (JSON.stringify(now) !== JSON.stringify(categories)) throw new Error(`entry's Logistics categories read back as ${JSON.stringify(now)}`);
}

async function probeBulkTables(entryToken) {
  console.log('▸ bulk upload rows and saved choices (phase3 D9, D10)');
  const entryId = subjectOf(entryToken);
  await cleanupBulkProbe(); // in case a previous run aborted
  const energyBefore = await entryEnergyCategories(entryId);
  const logisticsBefore = await entryLogisticsRow(entryId);
  if (JSON.stringify(energyBefore) !== JSON.stringify(ALL_CATEGORIES)
    || logisticsBefore?.kind !== 'central_reporter' || JSON.stringify(logisticsBefore.categories) !== JSON.stringify(ALL_CATEGORIES)) {
    check("bulk probe: entry's Energy row and Logistics grant are the seed's (every category) before the probe", false,
      `energy=${JSON.stringify(energyBefore)}, logistics=${JSON.stringify(logisticsBefore)}`);
    return;
  }
  let energyNarrowed = false;
  let logisticsNarrowed = false;
  const writeProbeId = randomUUID();
  try {
    await seedBulkProbe(entryId);
    await setEntryEnergyCategories(entryId, NARROWED);
    energyNarrowed = true;
    const P = BULK_PROBE;
    const planted = (prefix) => Object.entries(P).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
    const TABLE = { row: 'bulk_rows', map: 'bulk_mappings' };
    const seen = async (token, kind) => {
      const headers = { apikey: ANON };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${URL_}/rest/v1/${TABLE[kind]}?select=id&id=in.(${planted(kind).join(',')})`, { headers });
      const body = await res.json();
      return Array.isArray(body) ? body.map((r) => r.id).sort() : body;
    };
    const ORG_ROWS = planted('row').filter((id) => id !== P.rowForeign && id !== P.rowForeignNoEntity);
    const ORG_MAPS = planted('map').filter((id) => id !== P.mapForeign);
    // entry@'s grant is Logistics only: no answer naming Energy or an Energy location (group B item 19).
    const GRANT_MAPS = ORG_MAPS.filter((id) => id !== P.mapEntity && id !== P.mapLocationEnergy);
    const expected = {
      anon: { row: [], map: [] },
      // Organisation-wide, never the foreign organisation's (its row with no
      // entity under the masterkey's own id included).
      masterkey: { row: ORG_ROWS, map: ORG_MAPS },
      auditor: { row: ORG_ROWS, map: ORG_MAPS },
      // Its companies in full (Energy, Logistics; not Trading); no row with no
      // entity; no saved choice (no central reporter grant).
      super_admin: { row: [P.rowEnergyAdmin, P.rowEnergyEntry, P.rowLogisticsAdmin], map: [] },
      // Energy (Mobile Combustion unticked): its own upload's row only;
      // Logistics by its grant's categories; its own row with no entity; never
      // Trading, even its own upload's row there; the saved choices through its
      // central reporter grant, less the answers naming a company outside it.
      standard_user: { row: [P.rowEnergyEntry, P.rowLogisticsAdmin, P.rowNoEntityEntry], map: GRANT_MAPS },
    };
    const tokens = {
      anon: null,
      masterkey: await getToken(ADMIN_EMAIL),
      auditor: await getToken(AUDITOR_EMAIL),
      super_admin: await getToken(SUPER_ADMIN_EMAIL),
      standard_user: entryToken,
    };
    for (const [role, want] of Object.entries(expected)) {
      for (const kind of ['row', 'map']) {
        const got = await seen(tokens[role], kind);
        check(
          `${TABLE[kind]}: ${role} reads exactly its rows (another organisation, an ungranted company, an unticked category, a row with no entity it did not upload)`,
          JSON.stringify(got) === JSON.stringify([...want[kind]].sort()),
          `seen=${JSON.stringify(got)}`,
        );
      }
    }
    const entryMaps = await seen(entryToken, 'map');
    check(
      'bulk_mappings: a central reporter reads no saved answer naming a company outside its grant or one of its locations, and reads those inside it (group B item 19)',
      !entryMaps.includes(P.mapEntity) && !entryMaps.includes(P.mapLocationEnergy)
        && [P.mapEntityLogistics, P.mapLocationLogistics, P.mapOutOfScope].every((id) => entryMaps.includes(id)),
      `seen=${JSON.stringify(entryMaps)}`,
    );
    // The central reporter grant without the category: Logistics' row and
    // the saved choices close; its own uploads stay.
    await setEntryLogisticsCategories(entryId, NARROWED);
    logisticsNarrowed = true;
    const rowsAfter = await seen(entryToken, 'row');
    const mapsAfter = await seen(entryToken, 'map');
    check(
      "bulk_rows, bulk_mappings: a central reporter grant without the category reads neither the company's rows nor the saved choices",
      JSON.stringify(rowsAfter) === JSON.stringify([P.rowEnergyEntry, P.rowNoEntityEntry].sort()) && JSON.stringify(mapsAfter) === '[]',
      `rows=${JSON.stringify(rowsAfter)}, maps=${JSON.stringify(mapsAfter)}`,
    );
    // The client roles read and never write (SELECT only).
    const org = (await profileByEmail(ADMIN_EMAIL)).organisation_id;
    const writeMap = await fetch(`${URL_}/rest/v1/bulk_mappings`, {
      method: 'POST',
      headers: { apikey: ANON, Authorization: `Bearer ${tokens.masterkey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: writeProbeId, organisation_id: org, category: BULK_PROBE_CATEGORY, kind: 'value', field_key: 'fuel', folded_key: 'rls probe write', value: 'diesel', saved_by: subjectOf(tokens.masterkey) }),
    });
    check('bulk_mappings: a signed-in masterkey cannot insert through PostgREST', !writeMap.ok, `status=${writeMap.status}`);
    const writeRow = await fetch(`${URL_}/rest/v1/bulk_rows`, {
      method: 'POST',
      headers: { apikey: ANON, Authorization: `Bearer ${entryToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: writeProbeId, organisation_id: org, import_batch_id: P.impEntry, category: BULK_PROBE_CATEGORY, uploaded_by: entryId, row_number: 999, state: 'skipped', skip_reason: 'missing_field', fields: {}, updated_at: new Date().toISOString() }),
    });
    check('bulk_rows: a signed-in standard user cannot insert through PostgREST', !writeRow.ok, `status=${writeRow.status}`);
    const patchRow = await fetch(`${URL_}/rest/v1/bulk_rows?id=eq.${P.rowEnergyEntry}`, {
      method: 'PATCH',
      headers: { apikey: ANON, Authorization: `Bearer ${entryToken}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ state: 'skipped', skip_reason: 'repeat' }),
    });
    const stillStaged = await (await ownerDb()).bulkRow.findUnique({ where: { id: P.rowEnergyEntry }, select: { state: true } });
    check('bulk_rows: its uploader cannot change its own row through PostgREST', !patchRow.ok && stillStaged?.state === 'staged',
      `status=${patchRow.status}, state=${stillStaged?.state}`);
  } finally {
    await cleanupBulkProbe();
    // Only what this probe tried to write, by the id it chose.
    const owner = await ownerDb();
    await owner.bulkMapping.deleteMany({ where: { id: writeProbeId } });
    await owner.bulkRow.deleteMany({ where: { id: writeProbeId } });
    if (energyNarrowed) await setEntryEnergyCategories(entryId, energyBefore);
    if (logisticsNarrowed) await setEntryLogisticsCategories(entryId, logisticsBefore.categories);
    const energyAfter = await entryEnergyCategories(entryId);
    const logisticsAfter = await entryLogisticsRow(entryId);
    check("bulk probe: entry's Energy row and Logistics grant are back to exactly what they were",
      JSON.stringify(energyAfter) === JSON.stringify(energyBefore) && JSON.stringify(logisticsAfter) === JSON.stringify(logisticsBefore),
      `energy=${JSON.stringify(energyAfter)}, logistics=${JSON.stringify(logisticsAfter)}`);
  }
}

// calc-engine-v2-1-conformance (task 3.1): a company's network gas
// composition. Planted by the owner for Energy (granted to approver@), Trading
// (granted to nobody but the organisation-wide readers) and the foreign
// organisation's company, in a year nothing else uses; removed in `finally`.
const GAS_COMPOSITION_PROBE = {
  energy: '7a5c0000-0000-4000-8000-000000000001',
  trading: '7a5c0000-0000-4000-8000-000000000002',
  foreign: '7a5c0000-0000-4000-8000-000000000003',
  write: '7a5c0000-0000-4000-8000-000000000004',
};
const GAS_COMPOSITION_PROBE_YEAR = 2099;

async function probeNetworkGasCompositions(entryToken) {
  console.log('▸ network gas compositions (calc-engine-v2-1-conformance)');
  const owner = await ownerDb();
  const P = GAS_COMPOSITION_PROBE;
  const ids = Object.values(P);
  await owner.networkGasComposition.deleteMany({ where: { id: { in: ids } } });
  try {
    const admin = await profileByEmail(ADMIN_EMAIL);
    const row = (id, organisationId, subsidiaryId) => ({
      id, organisationId, subsidiaryId, reportingYear: GAS_COMPOSITION_PROBE_YEAR, densityKgPerSm3: 0.75, methaneShare: 0.96,
      createdBy: admin.id, updatedBy: admin.id,
    });
    await owner.networkGasComposition.createMany({
      data: [row(P.energy, admin.organisation_id, ENERGY), row(P.trading, admin.organisation_id, TRADING), row(P.foreign, FOREIGN_ORG, FOREIGN_SUB_ID)],
    });
    const seen = async (token) => {
      const headers = { apikey: ANON };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${URL_}/rest/v1/network_gas_compositions?select=id&id=in.(${ids.join(',')})`, { headers });
      const body = await res.json();
      return Array.isArray(body) ? body.map((r) => r.id).sort() : body;
    };
    const tokens = {
      anon: null,
      masterkey: await getToken(ADMIN_EMAIL),
      auditor: await getToken(AUDITOR_EMAIL),
      super_admin: await getToken(SUPER_ADMIN_EMAIL),
      standard_user: entryToken,
    };
    const expected = {
      anon: [],
      // Organisation-wide, never the foreign organisation's.
      masterkey: [P.energy, P.trading],
      auditor: [P.energy, P.trading],
      // Its granted Energy, not Trading.
      super_admin: [P.energy],
      // Granted Energy, but a standard user reads no composition.
      standard_user: [],
    };
    for (const [role, want] of Object.entries(expected)) {
      const got = await seen(tokens[role]);
      check(
        `network_gas_compositions: ${role} reads exactly its rows (never another organisation's, an ungranted company's, or any as a standard user)`,
        JSON.stringify(got) === JSON.stringify([...want].sort()),
        `seen=${JSON.stringify(got)}`,
      );
    }
    for (const role of ['masterkey', 'super_admin']) {
      const write = await fetch(`${URL_}/rest/v1/network_gas_compositions`, {
        method: 'POST',
        headers: { apikey: ANON, Authorization: `Bearer ${tokens[role]}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: P.write, organisation_id: admin.organisation_id, subsidiary_id: GAS, reporting_year: GAS_COMPOSITION_PROBE_YEAR,
          density_kg_per_sm3: 0.75, methane_share: 0.96, created_by: subjectOf(tokens[role]), updated_by: subjectOf(tokens[role]),
          updated_at: new Date().toISOString(),
        }),
      });
      check(`network_gas_compositions: a signed-in ${role} cannot insert through PostgREST`, !write.ok, `status=${write.status}`);
    }
  } finally {
    await owner.networkGasComposition.deleteMany({ where: { id: { in: ids } } });
  }
}

// --- LP1-03: two organisations, all four roles, malformed grants ------------
// A fixture of its own, independent of the seed: organisations X and Y, X with
// two subsidiaries and Y with one, a record in each, and one user per role in
// each organisation (temporary auth users, so every role signs in for real).
// X's standard user is granted X1 only (Electricity ticked), X's super_admin
// X2 only; Y's scoped roles hold no grant. One audit row is filed under each
// organisation. Stable fixture markers let the next run clean up an interruption.
const LP103_ORG_PREFIX = '99999999-1003-4000-8000-';
const LP103 = {
  orgX: LP103_ORG_PREFIX + randomUUID().slice(-12),
  orgY: LP103_ORG_PREFIX + randomUUID().slice(-12),
  subX1: '99999999-1003-4000-8000-0000000000a1',
  subX2: '99999999-1003-4000-8000-0000000000a2',
  subY1: '99999999-1003-4000-8000-0000000000b1',
  recX1: '99999999-1003-4000-8000-000000000a11',
  recX2: '99999999-1003-4000-8000-000000000a21',
  recY1: '99999999-1003-4000-8000-000000000b11',
  recX1Forged: '99999999-1003-4000-8000-000000000a1f', // the service role's refused insert (LP4-02 (29))
  emailPrefix: 'lp103-probe-',
  auditEntity: 'rls_probe_two_orgs',
};
const LP103_ROLES = ['masterkey', 'auditor', 'super_admin', 'standard_user'];

function authAdmin(method, path, body) {
  return fetch(`${URL_}/auth/v1/admin/${path}`, {
    method,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function lp103AuthUsers() {
  const res = await authAdmin('GET', 'users?page=1&per_page=1000');
  if (!res.ok) throw new Error(`listing auth users failed: ${res.status} ${await res.text()}`);
  return (await res.json()).users.filter((u) => u.email?.startsWith(LP103.emailPrefix));
}

async function cleanupTwoOrganisations() {
  const users = await lp103AuthUsers();
  const ids = users.map((u) => u.id);
  const owner = await ownerDb();
  await svc('DELETE', `audit_log?entity=eq.${LP103.auditEntity}`);
  // Records first: their subsidiary's key refuses the delete while they exist.
  await owner.activityRecord.deleteMany({ where: { subsidiaryId: { in: [LP103.subX1, LP103.subX2, LP103.subY1] } } });
  if (ids.length) await owner.profile.deleteMany({ where: { id: { in: ids } } }); // their grants cascade
  await removeProbeOrganisations(owner, LP103_ORG_PREFIX, ['RLS probe org X', 'RLS probe org Y']);
  for (const id of ids) {
    const res = await authAdmin('DELETE', `users/${id}`);
    if (!res.ok && res.status !== 404) throw new Error(`removing auth user ${id} failed: ${res.status} ${await res.text()}`);
  }
}

async function seedTwoOrganisations() {
  const ok = async (res, what) => {
    if (!res.ok) throw new Error(`${what} failed: ${res.status} ${await res.text()}`);
  };
  await ok(
    await svc('POST', 'organisations', [
      { id: LP103.orgX, legal_name: 'RLS probe org X', country: 'GB', geography_code: 'UK', updated_at: new Date().toISOString() },
      { id: LP103.orgY, legal_name: 'RLS probe org Y', country: 'GB', geography_code: 'UK', updated_at: new Date().toISOString() },
    ]),
    'organisations',
  );
  await ok(
    await svc('POST', 'subsidiaries', [
      [LP103.subX1, LP103.orgX],
      [LP103.subX2, LP103.orgX],
      [LP103.subY1, LP103.orgY],
    ].map(([id, org]) => ({ id, organisation_id: org, legal_name: `RLS probe ${id.slice(-2)}`, geography_code: 'UK', updated_at: new Date().toISOString() }))),
    'subsidiaries',
  );
  const users = {};
  for (const [org, tag] of [[LP103.orgX, 'x'], [LP103.orgY, 'y']]) {
    for (const role of LP103_ROLES) {
      const email = `${LP103.emailPrefix}${role.replace('_', '-')}-${tag}@tonyai.test`;
      const res = await authAdmin('POST', 'users', { email, password: PASSWORD, email_confirm: true });
      await ok(res, `auth user ${email}`);
      const { id } = await res.json();
      await ok(
        await svc('POST', 'profiles', { id, email, full_name: `Probe ${role} ${tag}`, role, organisation_id: org, updated_at: new Date().toISOString() }),
        `profile ${email}`,
      );
      users[`${role}:${tag}`] = { id, email };
    }
  }
  await ok(
    await svc('POST', 'user_subsidiary_access', [
      { user_id: users['standard_user:x'].id, subsidiary_id: LP103.subX1, organisation_id: LP103.orgX, categories: ['Electricity'], role: 'standard_user' },
      // A super_admin's grant carries no categories: it covers every one.
      { user_id: users['super_admin:x'].id, subsidiary_id: LP103.subX2, organisation_id: LP103.orgX, categories: [], role: 'super_admin' },
    ]),
    'grant X1 to X standard_user, X2 to X super_admin',
  );
  await ok(
    await svc('POST', 'audit_log', [LP103.orgX, LP103.orgY].map((org) => ({
      id: randomUUID(), action: 'create', entity: LP103.auditEntity, user_id: users[`masterkey:${org === LP103.orgX ? 'x' : 'y'}`].id,
      role: 'masterkey', organisation_id: org,
    }))),
    'audit rows in X and Y',
  );
  // The drafts are the owner's to insert (LP4-02 (29)): the service role may
  // not insert a record at all — a probe below proves it.
  const record = (id, sub) => ({
    id, subsidiaryId: sub, reportingYear: 2019, reportingPeriod: 'monthly', periodValue: 'January',
    category: 'Electricity', scope: 2, activityValue: 1, activityUnit: 'kWh',
    calculation: { tCo2e: 0, factorId: 'rls-probe-placeholder' }, createdBy: users['masterkey:x'].id,
  });
  const owner = await ownerDb();
  await owner.activityRecord.createMany({
    data: [record(LP103.recX1, LP103.subX1), record(LP103.recX2, LP103.subX2), record(LP103.recY1, LP103.subY1)],
  });
  return users;
}

async function probeTwoOrganisations() {
  console.log('▸ LP1-03 — two organisations, all four roles, malformed grants');
  await cleanupTwoOrganisations();
  try {
    const users = await seedTwoOrganisations();
    const tokens = {};
    for (const [key, { email }] of Object.entries(users)) tokens[key] = await getToken(email);

    // What each role may read, per organisation: the organisation-wide roles
    // (masterkey, auditor) their whole organisation, the scoped roles
    // (super_admin, standard_user) only what they are granted — Y's none.
    const subs = `${LP103.subX1},${LP103.subX2},${LP103.subY1}`;
    const expected = {
      'masterkey:x': [LP103.subX1, LP103.subX2],
      'auditor:x': [LP103.subX1, LP103.subX2],
      'super_admin:x': [LP103.subX2],
      'standard_user:x': [LP103.subX1],
      'masterkey:y': [LP103.subY1],
      'auditor:y': [LP103.subY1],
      'super_admin:y': [],
      'standard_user:y': [],
    };
    for (const [key, visible] of Object.entries(expected)) {
      const subsRes = await fetch(`${URL_}/rest/v1/subsidiaries?select=id&id=in.(${subs})`, {
        headers: { apikey: ANON, Authorization: `Bearer ${tokens[key]}` },
      });
      const seen = (await subsRes.json()).map((r) => r.id).sort();
      const recRes = await fetch(`${URL_}/rest/v1/activity_records?select=subsidiary_id&subsidiary_id=in.(${subs})`, {
        headers: { apikey: ANON, Authorization: `Bearer ${tokens[key]}` },
      });
      const recs = (await recRes.json()).map((r) => r.subsidiary_id).sort();
      const want = [...visible].sort();
      check(
        `two organisations: ${key.replace(':', ' of ')} reads exactly its own organisation's subsidiaries and records`,
        JSON.stringify(seen) === JSON.stringify(want) && JSON.stringify(recs) === JSON.stringify(want),
        `subsidiaries=${seen.length}, records=${recs.length}, expected=${want.length}`,
      );
    }

    // The audit log answers the organisation-wide roles of its organisation
    // and nobody else: a masterkey or an auditor of X reads X's row, never Y's;
    // a super_admin or a standard user reads none, granted or not.
    for (const key of Object.keys(expected)) {
      const [role, tag] = key.split(':');
      const rows = await (await fetch(`${URL_}/rest/v1/audit_log?select=organisation_id&entity=eq.${LP103.auditEntity}`, {
        headers: { apikey: ANON, Authorization: `Bearer ${tokens[key]}` },
      })).json();
      const orgs = Array.isArray(rows) ? rows.map((r) => r.organisation_id) : rows;
      const own = tag === 'x' ? LP103.orgX : LP103.orgY;
      const want = ['masterkey', 'auditor'].includes(role) ? [own] : [];
      check(
        `two organisations: ${key.replace(':', ' of ')} reads ${want.length ? "its own organisation's audit row only" : 'no audit row'}`,
        JSON.stringify(orgs) === JSON.stringify(want),
        `seen=${JSON.stringify(orgs)}`,
      );
    }

    // Malformed grants, written with the service role — the most privileged
    // PostgREST client, which RLS does not restrict. The composite foreign keys
    // refuse every one (409, foreign-key violation).
    const entryX = users['standard_user:x'].id;
    const malformed = [
      ['a grant of Y1 to X\'s standard user, labelled X', { user_id: entryX, subsidiary_id: LP103.subY1, organisation_id: LP103.orgX, role: 'standard_user' }],
      ['a grant of Y1 to X\'s standard user, labelled Y', { user_id: entryX, subsidiary_id: LP103.subY1, organisation_id: LP103.orgY, role: 'standard_user' }],
      ['a grant of a subsidiary that does not exist', { user_id: entryX, subsidiary_id: randomUUID(), organisation_id: LP103.orgX, role: 'standard_user' }],
      ['a grant to a profile that does not exist', { user_id: randomUUID(), subsidiary_id: LP103.subX2, organisation_id: LP103.orgX, role: 'standard_user' }],
    ];
    for (const [label, row] of malformed) {
      const res = await svc('POST', 'user_subsidiary_access', row);
      check(`malformed grant refused by the database: ${label}`, res.status === 409, `status=${res.status}`);
    }
    const moved = await svc('PATCH', `profiles?id=eq.${entryX}`, { organisation_id: LP103.orgY });
    check("a granted profile cannot be moved to another organisation (service role)", moved.status === 409, `status=${moved.status}`);

    // Client roles write nothing here: no INSERT/UPDATE/DELETE policy exists on
    // grants or profiles, so these are refused or match no row. Everything is
    // read back with the service role — "no error" is not "no change".
    const superX = users['super_admin:x'].id;
    const asUser = (key) => ({ apikey: ANON, Authorization: `Bearer ${tokens[key]}`, 'Content-Type': 'application/json', Prefer: 'return=representation' });
    const asEntry = asUser('standard_user:x');
    const asSuper = asUser('super_admin:x');
    const asAdmin = asUser('masterkey:x');
    const asAnon = { ...asEntry, Authorization: `Bearer ${ANON}` };
    const rows = async (res) => (res.ok ? res.json() : []);
    const grantRows = async () =>
      (await (await fetch(`${URL_}/rest/v1/user_subsidiary_access?select=user_id,subsidiary_id,categories&organisation_id=eq.${LP103.orgX}&order=user_id,subsidiary_id`, {
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
      })).json());
    const roleOf = async (id) =>
      (await (await fetch(`${URL_}/rest/v1/profiles?select=role,organisation_id&id=eq.${id}`, {
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
      })).json())[0];
    const grantsBefore = JSON.stringify(await grantRows());

    const selfGrant = await fetch(`${URL_}/rest/v1/user_subsidiary_access`, {
      method: 'POST',
      headers: asEntry,
      body: JSON.stringify({ user_id: entryX, subsidiary_id: LP103.subX2, organisation_id: LP103.orgX, categories: ALL_CATEGORIES }),
    });
    const superSelfGrant = await fetch(`${URL_}/rest/v1/user_subsidiary_access`, {
      method: 'POST',
      headers: asSuper,
      body: JSON.stringify({ user_id: superX, subsidiary_id: LP103.subX1, organisation_id: LP103.orgX, categories: [] }),
    });
    // A standard user widening its OWN grant's categories — the grant row is
    // visible to it (`user_subsidiary_access_select_own`), so this is the real
    // attack, not a write against an invisible row.
    const widen = await fetch(`${URL_}/rest/v1/user_subsidiary_access?user_id=eq.${entryX}&subsidiary_id=eq.${LP103.subX1}`, {
      method: 'PATCH',
      headers: asEntry,
      body: JSON.stringify({ categories: ALL_CATEGORIES }),
    });
    const adminWiden = await fetch(`${URL_}/rest/v1/user_subsidiary_access?user_id=eq.${entryX}`, {
      method: 'PATCH',
      headers: asAdmin,
      body: JSON.stringify({ categories: ALL_CATEGORIES }),
    });
    const anonWiden = await fetch(`${URL_}/rest/v1/user_subsidiary_access?user_id=eq.${entryX}`, {
      method: 'PATCH',
      headers: asAnon,
      body: JSON.stringify({ categories: ALL_CATEGORIES }),
    });
    const ownRevoke = await fetch(`${URL_}/rest/v1/user_subsidiary_access?user_id=eq.${entryX}`, { method: 'DELETE', headers: asEntry });
    const revoke = await fetch(`${URL_}/rest/v1/user_subsidiary_access?user_id=eq.${entryX}`, { method: 'DELETE', headers: asAdmin });
    const promote = await fetch(`${URL_}/rest/v1/profiles?id=eq.${entryX}`, {
      method: 'PATCH',
      headers: asEntry,
      body: JSON.stringify({ role: 'masterkey' }),
    });
    const superPromote = await fetch(`${URL_}/rest/v1/profiles?id=eq.${superX}`, {
      method: 'PATCH',
      headers: asSuper,
      body: JSON.stringify({ role: 'masterkey' }),
    });
    const grantsAfter = await grantRows();
    const entryGrants = grantsAfter.filter((g) => g.user_id === entryX);
    const profileAfter = await roleOf(entryX);
    const superAfter = await roleOf(superX);
    const unchangedGrants = JSON.stringify(grantsAfter) === grantsBefore;
    check(
      'a standard user cannot grant itself a subsidiary through PostgREST; nor a super_admin',
      !selfGrant.ok && !superSelfGrant.ok && unchangedGrants && entryGrants.length === 1 && entryGrants[0].subsidiary_id === LP103.subX1,
      `standard_user insert=${selfGrant.status}, super_admin insert=${superSelfGrant.status}, grants now=${grantsAfter.length}`,
    );
    check(
      "no client widens a grant's categories through PostgREST (its own grant, a masterkey, anon) — the API's audited boundary alone does",
      (await rows(widen)).length === 0 && (await rows(adminWiden)).length === 0 && (await rows(anonWiden)).length === 0 &&
        unchangedGrants && JSON.stringify(entryGrants[0]?.categories) === JSON.stringify(['Electricity']),
      `own=${widen.status}, masterkey=${adminWiden.status}, anon=${anonWiden.status}, categories now=${JSON.stringify(entryGrants[0]?.categories)}`,
    );
    check(
      'a standard user cannot promote itself to masterkey through PostgREST; nor a super_admin',
      (await rows(promote)).length === 0 && (await rows(superPromote)).length === 0 &&
        profileAfter?.role === 'standard_user' && profileAfter?.organisation_id === LP103.orgX && superAfter?.role === 'super_admin',
      `patch=${promote.status}/${superPromote.status}, role now=${profileAfter?.role}/${superAfter?.role}`,
    );
    check(
      "a masterkey cannot change grants through PostgREST, nor a standard user drop its own — only through the API's audited boundary",
      (await rows(revoke)).length === 0 && (await rows(ownRevoke)).length === 0 && unchangedGrants,
      `delete=${revoke.status}/${ownRevoke.status}, grants now=${grantsAfter.length}`,
    );

    // LP4-01: no foreign key's action reaches a record. X1 holds one, so the
    // service role's delete of X1 is refused by the record's key (23503)
    // instead of cascading the record away.
    const subDelete = await svc('DELETE', `subsidiaries?id=eq.${LP103.subX1}`);
    const subDeleteBody = subDelete.ok ? {} : await subDelete.json().catch(() => ({}));
    const recordLeft = await count('activity_records', { token: SERVICE, key: SERVICE, query: `select=id&id=eq.${LP103.recX1}` });
    check(
      'subsidiaries: a delete never cascades into records — refused while it holds one (23503)',
      !subDelete.ok && subDeleteBody.code === '23503' && recordLeft.total === 1,
      `delete=${subDelete.status} ${subDeleteBody.code ?? ''}, record left=${recordLeft.total}`,
    );

    // LP4-02 (K11): what a draft says is what the API computed. The owner
    // inserted X1 as a draft above; the service role may not rewrite its
    // figure or its free-form input — submit would commit the forgery (TA006).
    const forged = await svc('PATCH', `activity_records?id=eq.${LP103.recX1}`, { calculation: { tCo2e: 0.0001, factorId: 'forged' } });
    const forgedBody = forged.ok ? {} : await forged.json().catch(() => ({}));
    const reinput = await svc('PATCH', `activity_records?id=eq.${LP103.recX1}`, { input: { value: 1 } });
    const reinputBody = reinput.ok ? {} : await reinput.json().catch(() => ({}));
    const [draft] = await (
      await fetch(`${URL_}/rest/v1/activity_records?select=calculation,input&id=eq.${LP103.recX1}`, {
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
      })
    ).json();
    check(
      "activity_records: the service role cannot rewrite a draft's figure or its input — only the API computes them (TA006)",
      forgedBody.code === 'TA006' && reinputBody.code === 'TA006' && draft?.calculation?.factorId === 'rls-probe-placeholder' && draft?.input == null,
      `calculation=${forged.status} ${forgedBody.code ?? ''}, input=${reinput.status} ${reinputBody.code ?? ''}`,
    );

    // LP4-02 (29): nor insert a NEW draft — its inputs would be whatever the
    // key holder says, carrying the engine's honest snapshot for them (TA006).
    const inserted = await svc('POST', 'activity_records', {
      id: LP103.recX1Forged, subsidiary_id: LP103.subX1, reporting_year: 2019, reporting_period: 'monthly', period_value: 'February',
      category: 'Electricity', scope: 2, activity_value: 1, activity_unit: 'kWh',
      calculation: { tCo2e: 0, factorId: 'rls-probe-placeholder' }, created_by: users['standard_user:x'].id,
      updated_at: new Date().toISOString(),
    });
    const insertedBody = inserted.ok ? {} : await inserted.json().catch(() => ({}));
    const insertedLeft = await count('activity_records', { token: SERVICE, key: SERVICE, query: `select=id&id=eq.${LP103.recX1Forged}` });
    check(
      'activity_records: the service role cannot insert a record — only the API (or the owner) creates one (TA006)',
      !inserted.ok && insertedBody.code === 'TA006' && insertedLeft.total === 0,
      `insert=${inserted.status} ${insertedBody.code ?? ''}, rows=${insertedLeft.total}`,
    );

    // LP4-02 (27): nor change a subsidiary's or a site's geography — the
    // factor its drafts are priced with — unaudited (TA015).
    const owner = await ownerDb();
    const site = await owner.location.create({ data: { subsidiaryId: LP103.subX1, name: 'RLS probe site', geographyCode: 'UK' } });
    const subFlip = await svc('PATCH', `subsidiaries?id=eq.${LP103.subX1}`, { geography_code: 'TR' });
    const subFlipBody = subFlip.ok ? {} : await subFlip.json().catch(() => ({}));
    const siteFlip = await svc('PATCH', `locations?id=eq.${site.id}`, { geography_code: 'TR' });
    const siteFlipBody = siteFlip.ok ? {} : await siteFlip.json().catch(() => ({}));
    const [subAfter, siteAfter] = await Promise.all([
      owner.subsidiary.findUniqueOrThrow({ where: { id: LP103.subX1 } }),
      owner.location.findUniqueOrThrow({ where: { id: site.id } }),
    ]);
    check(
      "subsidiaries, locations: the service role cannot change a geography — only the API, which audits it, or the owner (TA015)",
      subFlipBody.code === 'TA015' && siteFlipBody.code === 'TA015' && subAfter.geographyCode === 'UK' && siteAfter.geographyCode === 'UK',
      `subsidiary=${subFlip.status} ${subFlipBody.code ?? ''}, site=${siteFlip.status} ${siteFlipBody.code ?? ''}`,
    );
  } catch (e) {
    check('LP1-03 two-organisation probe could run', false, e.message);
  } finally {
    await cleanupTwoOrganisations();
  }
}

async function probeDescendantAccess() {
  // Reparent a record-free branch and read with the same authenticated tokens.
  try {
    const owner = await ownerDb();
    const orgId = (await profileByEmail(ADMIN_EMAIL)).organisation_id;
    await owner.subsidiary.create({ data: {
      id: PROBE_PARENT_ID, organisationId: orgId, parentId: GAS, nodeType: 'child_company',
      legalName: 'RLS probe intermediate', geographyCode: 'UK',
    } });
    await owner.subsidiary.create({
      data: {
        id: PROBE_CHILD_ID, organisationId: orgId, parentId: GAS, nodeType: 'child_company',
        legalName: 'RLS probe child company', geographyCode: 'UK',
      },
    });
    const saToken = await getToken(SUPER_ADMIN_EMAIL);
    const reporterToken = await getToken(ENTRY_EMAIL);
    const auditorToken = await getToken(AUDITOR_EMAIL);
    const active = await owner.location.create({ data: {
      subsidiaryId: PROBE_CHILD_ID, name: 'Active branch location', geographyCode: 'UK',
    } });
    const location = await owner.location.create({ data: {
      subsidiaryId: PROBE_CHILD_ID, name: 'RLS branch location', geographyCode: 'UK',
      retiredAt: new Date(), retiredBy: (await profileByEmail(ADMIN_EMAIL)).id, lastOperatingMonth: new Date('2026-03-01'),
    } });
    const readBranch = async (token) => Promise.all([
      count('subsidiaries', { token, query: `select=id&id=eq.${PROBE_CHILD_ID}` }),
      count('locations', { token, query: `select=id&id=eq.${active.id}` }),
      count('locations', { token, query: `select=id,last_operating_month&id=eq.${location.id}&last_operating_month=eq.2026-03-01` }),
    ]);
    // entry@ is Energy's standard user and Logistics' central reporter: neither
    // role reaches a company below (LP4-10, change 01).
    for (const [parentId, visible] of [[GAS, 1], [TRADING, 0], [ENERGY, 1], [LOGISTICS, 1], [PROBE_PARENT_ID, 1]]) {
      await owner.subsidiary.update({ where: { id: PROBE_CHILD_ID }, data: { parentId } });
      for (const [role, token, expected] of [
        ['assigned super admin', saToken, visible], ['reporter', reporterToken, 0], ['auditor', auditorToken, 1],
      ]) {
        const rows = await readBranch(token);
        check(`branch under ${parentId}: ${role} reads ${expected} company and location`,
          rows.every(row => !row.error && row.total === expected),
          rows.map(row => row.error ?? row.total).join(', '));
      }
    }
    const approverId = (await profileByEmail(SUPER_ADMIN_EMAIL)).id;
    const admin = await profileByEmail(ADMIN_EMAIL);
    const record = await owner.activityRecord.create({ data: {
      subsidiaryId: PROBE_CHILD_ID, reportingYear: 2018, reportingPeriod: 'monthly', periodValue: 'March',
      category: 'Fuel', scope: 1, activityValue: 1, activityUnit: 'litres', activityType: 'diesel',
      calculation: { tCo2e: 0, factorId: 'rls-probe-placeholder' }, createdBy: admin.id,
    } });
    const file = await owner.evidence.create({ data: {
      subsidiaryId: PROBE_CHILD_ID, storagePath: `rls-probe/${record.id}.pdf`, fileName: 'branch.pdf',
      mimeType: 'application/pdf', sizeBytes: 1, uploadedBy: admin.id,
    } });
    await owner.activityRecordEvidence.create({ data: {
      subsidiaryId: PROBE_CHILD_ID, activityRecordId: record.id, evidenceId: file.id, linkedBy: admin.id,
    } });
    await seedFuelProbe(subjectOf(reporterToken), PROBE_CHILD_ID);
    await seedBulkProbe(subjectOf(reporterToken), PROBE_CHILD_ID);
    const composition = await owner.networkGasComposition.create({ data: {
      organisationId: orgId, subsidiaryId: PROBE_CHILD_ID, reportingYear: GAS_COMPOSITION_PROBE_YEAR,
      densityKgPerSm3: 0.75, methaneShare: 0.96, createdBy: admin.id, updatedBy: admin.id,
    } });
    await owner.subsidiaryLogo.create({ data: {
      subsidiaryId: PROBE_CHILD_ID, storagePath: `rls-probe/${PROBE_CHILD_ID}.png`,
      fileName: 'branch.png', mimeType: 'image/png', sizeBytes: 1, sha256: '0'.repeat(64), uploadedBy: admin.id,
    } });
    const checkData = async (token, expected, label) => {
      for (const [table, column, id] of [
        ['activity_records', 'id', record.id], ['evidence', 'id', file.id],
        ['activity_record_evidence', 'activity_record_id', record.id], ['fuel_batches', 'id', FUEL_PROBE.batchEnergyFuel],
        ['fuel_rows', 'id', FUEL_PROBE.rowEnergyFuel], ['fuel_rows', 'id', FUEL_PROBE.rowInAdminEnergyFuelBatch],
        ['bulk_rows', 'id', BULK_PROBE.rowEnergyAdmin], ['fuel_accounts', 'id', FUEL_PROBE.accEnergy],
        ['network_gas_compositions', 'id', composition.id], ['subsidiary_logos', 'subsidiary_id', PROBE_CHILD_ID],
      ]) {
        const row = await count(table, { token, query: `select=${column}&${column}=eq.${id}` });
        check(`${label}: ${table} ${id}`, !row.error && row.total === expected, row.error ?? row.total);
      }
    };
    await checkData(saToken, 1, 'two-level inherited access');
    await checkData(reporterToken, 0, 'reporter outside branch');
    // The API alone answers a hidden company reached through an assigned one.
    const hidden = [GAS, PROBE_CHILD_ID].map((subsidiaryId) => ({ userId: approverId, organisationId: orgId, subsidiaryId }));
    const already = await owner.hiddenCompany.findMany({ where: { OR: hidden } });
    await owner.hiddenCompany.createMany({ data: hidden, skipDuplicates: true });
    try {
      const read = (id) => count('hidden_companies', { token: saToken, query: `select=subsidiary_id&subsidiary_id=eq.${id}` });
      const [assigned, inherited] = [await read(GAS), await read(PROBE_CHILD_ID)];
      check('hidden_companies: a direct read returns the assigned company and omits the inherited one',
        !assigned.error && !inherited.error && assigned.total === 1 && inherited.total === 0,
        `assigned=${assigned.error ?? assigned.total}, inherited=${inherited.error ?? inherited.total}`);
    } finally {
      const kept = new Set(already.map((row) => row.subsidiaryId));
      await owner.hiddenCompany.deleteMany({ where: { OR: hidden.filter((row) => !kept.has(row.subsidiaryId)) } });
    }
    await owner.organisationMembership.create({ data: {
      profileId: approverId, organisationId: FOREIGN_ORG, role: 'standard_user',
      acceptedAt: new Date(), acceptance: 'direct',
    } });
    try {
      await checkData(saToken, 0, 'ambiguous organisation');
      const projection = await count('rpc/current_company_branches', { token: saToken, query: 'select=subsidiary_id' });
      check('ambiguous organisation returns an empty branch projection', !projection.error && projection.total === 0,
        projection.error ?? projection.total);
    } finally {
      await owner.organisationMembership.deleteMany({ where: { profileId: approverId, organisationId: FOREIGN_ORG } });
    }
    const grant = await fetch(`${URL_}/rest/v1/user_subsidiary_access`, {
      method: 'POST',
      headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ user_id: approverId, subsidiary_id: SEED_ASSOCIATE, organisation_id: orgId }),
    });
    const refusal = grant.ok ? null : await grant.json();
    const held = await count('user_subsidiary_access', { token: SERVICE, key: SERVICE, query: `select=user_id&subsidiary_id=eq.${SEED_ASSOCIATE}` });
    check(
      'user_subsidiary_access: a grant naming an associate is refused at the database (TA020), even for the service role',
      !grant.ok && refusal?.code === 'TA020' && held.total === 0,
      `status=${grant.status}, code=${refusal?.code ?? 'none'}, held=${held.total}`,
    );
  } catch (e) {
    check('the group-tree probes could run', false, e.message);
  } finally {
    await cleanupFuelProbe();
    await cleanupBulkProbe();
    await cleanupTreeProbe();
  }
}

// --- run ---------------------------------------------------------------------
const failures = [];
function check(name, ok, detail) {
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
}

async function main() {
  console.log(`RLS containment probes → ${URL_}\n`);
  const token = await getEntryToken();
  await cleanupPeriodLocks(); // in case a previous run aborted
  await cleanupImportBatches(); // in case a previous run aborted

  await cleanupBoundaries(); // in case a previous run aborted; before the subsidiaries they declare
  await cleanupFuelProbe();
  await cleanupBulkProbe();
  await cleanupForeignSubsidiary(); // in case a previous run aborted
  await cleanupTreeProbe(); // in case a previous run aborted
  await cleanupCategoryProbe(subjectOf(token)); // in case a previous run aborted: entry's loop needs its full grant
  await cleanupClosedCategoryProbe(); // in case a previous run aborted: entry's loop reads every category of Energy
  try {
    // Seeds go INSIDE the try. Outside it, a failure between the organisation
    // insert and the subsidiary insert left an orphan organisation behind (and
    // `seedPeriodLocks` had the same shape) — recovered by the next run's
    // pre-cleanup, but visible in the UAT database in between, and the stray
    // period locks show up as closed periods on real subsidiaries.
    await seedPeriodLocks();
    await seedForeignSubsidiary();
    await seedImportBatches(subjectOf(token));
    ACCESSIBLE_QUERY.profiles = `select=id&id=eq.${subjectOf(token)}`;
    // An upload naming no company (a bulk upload: its rows name them; phase3
    // D9) is not read by its uploader through RLS (`cardinality > 0`), so the
    // expected set leaves it out, as the policy does.
    ACCESSIBLE_QUERY.import_batches =
      `select=id&uploaded_by=eq.${subjectOf(token)}&subsidiary_ids=cd.{${ENERGY},${LOGISTICS}}&subsidiary_ids=neq.{}`;
    for (const table of TENANT_TABLES) {
      console.log(`▸ ${table}`);
      const anon = await count(table, { query: COUNT_SELECT[table] });
      const entry = await count(table, { token, query: COUNT_SELECT[table] });
      // service_role must be presented as the Bearer JWT too — PostgREST derives
      // the DB role from Authorization, not from apikey (which only opens the gate).
      // Count exactly the rows of entry's accessible tenants.
      const accessible = await count(table, { token: SERVICE, key: SERVICE, query: ACCESSIBLE_QUERY[table] });

      if (anon.error) check(`${table}: anon read`, false, `unexpected status ${anon.error}`);
      else check(`${table}: anon sees nothing`, anon.total === 0, `count=${anon.total}`);

      if (entry.error) check(`${table}: entry read`, false, `unexpected status ${entry.error} (missing GRANT?)`);
      else check(`${table}: entry sees own rows`, entry.total > 0, `count=${entry.total}`);

      if (!entry.error && !accessible.error) {
        check(
          `${table}: entry sees exactly its own tenants (no cross-tenant leak)`,
          entry.total === accessible.total,
          `entry=${entry.total} == accessible=${accessible.total}`,
        );
      }
    }
    // import_batches, named row by row — the loop above proves "exactly the
    // accessible set", this proves WHICH rows that set excludes and why.
    const probeBatches = `select=id,uploaded_by,subsidiary_ids&file_name=eq.${IMPORT_PROBE_FILE}`;
    const entryBatches = await count('import_batches', { token, query: probeBatches });
    check(
      "import_batches: entry reads only its own batch over its own subsidiaries — not a colleague's, not one naming a subsidiary it cannot reach, not one with no subsidiaries",
      entryBatches.total === 1,
      `entry sees ${entryBatches.total} of 6 seeded`,
    );
    const superAdminBatches = await count('import_batches', { token: await getToken(SUPER_ADMIN_EMAIL), query: probeBatches });
    check(
      'import_batches: a super_admin reads only its own batch over its granted companies — not one naming Trading, not anyone else\'s',
      superAdminBatches.total === 1,
      `super_admin sees ${superAdminBatches.total} of 6 seeded`,
    );
    for (const [label, email] of [['an auditor', AUDITOR_EMAIL], ['a masterkey', ADMIN_EMAIL]]) {
      const orgBatches = await count('import_batches', { token: await getToken(email), query: probeBatches });
      check(
        `import_batches: ${label} reads every batch of its organisation`,
        orgBatches.total === 6,
        `${label} sees ${orgBatches.total} of 6`,
      );
    }

    // INC-2.6: every seeded role, every tenant table. A masterkey and an
    // auditor read their whole organisation (no grant); a super_admin only its
    // four granted companies — none of Trading; the standard user is the loop
    // above. `profiles` is the caller's own row for everyone. Each count is
    // compared with the service role's count of exactly that set, so a partial
    // leak and a partial denial both fail.
    const orgId = (await profileByEmail(ADMIN_EMAIL)).organisation_id;
    const orgSubs = (await (await fetch(`${URL_}/rest/v1/subsidiaries?select=id&organisation_id=eq.${orgId}`, {
      headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
    })).json()).map((s) => s.id);
    const viewers = [
      { label: 'masterkey', email: ADMIN_EMAIL, subs: orgSubs, orgWide: true },
      { label: 'auditor', email: AUDITOR_EMAIL, subs: orgSubs, orgWide: true },
      { label: 'super_admin', email: SUPER_ADMIN_EMAIL, subs: SUPER_ADMIN_SUBS, orgWide: false },
    ];
    for (const viewer of viewers) {
      const vToken = await getToken(viewer.email);
      const vId = subjectOf(vToken);
      const inSubs = `(${viewer.subs.join(',')})`;
      const expectedQuery = (table) => {
        if (table === 'subsidiaries') return `select=id&id=in.${inSubs}`;
        if (table === 'profiles') return `select=id&id=eq.${vId}`;
        if (table === 'import_batches') {
          return viewer.orgWide
            ? `select=id&organisation_id=eq.${orgId}`
            : `select=id&uploaded_by=eq.${vId}&subsidiary_ids=cd.{${viewer.subs.join(',')}}`;
        }
        return `${COUNT_SELECT[table] ?? 'select=id'}&subsidiary_id=in.${inSubs}`;
      };
      const results = [];
      for (const table of TENANT_TABLES) {
        const [seen, want] = await Promise.all([
          count(table, { token: vToken, query: COUNT_SELECT[table] }),
          count(table, { token: SERVICE, key: SERVICE, query: expectedQuery(table) }),
        ]);
        results.push({ table, ok: !seen.error && !want.error && seen.total === want.total && want.total > 0, seen, want });
      }
      const wrong = results.filter((r) => !r.ok);
      check(
        `every tenant table: the ${viewer.label} reads exactly ${viewer.orgWide ? 'its organisation' : 'its granted companies'} (no more, no less, never empty)`,
        wrong.length === 0,
        wrong.length
          ? wrong.map((r) => `${r.table} ${r.seen.error ?? r.seen.total}/${r.want.error ?? r.want.total}`).join('; ')
          : results.map((r) => `${r.table}=${r.seen.total}`).join(', '),
      );
      if (!viewer.orgWide) {
        // Trading by name: a row exists there (the service role sees it) and
        // the super_admin reads none of it, table by table.
        const tradingTables = TENANT_TABLES.filter((t) => !['profiles', 'import_batches'].includes(t));
        const trading = [];
        for (const table of tradingTables) {
          const query = table === 'subsidiaries' ? `select=id&id=eq.${TRADING}` : `${COUNT_SELECT[table] ?? 'select=id'}&subsidiary_id=eq.${TRADING}`;
          const [seen, exists] = await Promise.all([
            count(table, { token: vToken, query }),
            count(table, { token: SERVICE, key: SERVICE, query }),
          ]);
          trading.push({ table, seen: seen.error ?? seen.total, exists: exists.total });
        }
        check(
          'every tenant table: the super_admin reads none of Trading, the company it is not granted',
          trading.every((t) => t.seen === 0) && ['subsidiaries', 'locations', 'period_locks'].every((t) => trading.find((r) => r.table === t).exists > 0),
          trading.map((t) => `${t.table} ${t.seen}/${t.exists}`).join(', '),
        );
      }
    }

    // The contact columns specifically, not just `id`: they are the reason
    // `subsidiaries` joined this list, and a column-level grant slip would be
    // invisible to a `select=id` probe.
    const anonContacts = await count('subsidiaries', { query: 'select=id,contact_email,contact_phone' });
    const entryContacts = await count('subsidiaries', {
      token,
      query: 'select=id,contact_email,contact_phone',
    });
    check(
      'subsidiaries: contact PII is contained exactly like the row itself',
      anonContacts.total === 0 && entryContacts.total === 2,
      `anon=${anonContacts.total}, entry=${entryContacts.total}`,
    );

    // Cross-ORGANISATION containment. A standard user seeing 2 of 5 proves only
    // intra-org scoping; a policy handing every organisation's rows to a
    // masterkey or an auditor would pass that and fail this.
    const adminTokenForSubs = await getToken(ADMIN_EMAIL);
    const adminSees = await count('subsidiaries', {
      token: adminTokenForSubs,
      query: `select=id&id=eq.${FOREIGN_SUB_ID}`,
    });
    const auditorSees = await count('subsidiaries', {
      token: await getToken(AUDITOR_EMAIL),
      query: `select=id&id=eq.${FOREIGN_SUB_ID}`,
    });
    const foreignExists = await count('subsidiaries', {
      token: SERVICE,
      key: SERVICE,
      query: `select=id&id=eq.${FOREIGN_SUB_ID}`,
    });
    check(
      'subsidiaries: a masterkey and an auditor cannot read another organisation',
      foreignExists.total === 1 && adminSees.total === 0 && auditorSees.total === 0,
      `foreign rows exist=${foreignExists.total}, visible to admin=${adminSees.total}, to auditor=${auditorSees.total}`,
    );

    // LP4-01: an organisation is the operator's to remove (the owner's
    // session), not a service-role client's — it would take every subsidiary,
    // site and file row of the tenant with it.
    const orgDelete = await svc('DELETE', `organisations?id=eq.${FOREIGN_ORG}`);
    const orgDeleteBody = orgDelete.ok ? {} : await orgDelete.json().catch(() => ({}));
    const orgLeft = await count('organisations', { token: SERVICE, key: SERVICE, query: `select=id&id=eq.${FOREIGN_ORG}` });
    check(
      'organisations: the service role cannot delete one — the owner alone does (TA004)',
      !orgDelete.ok && orgDeleteBody.code === 'TA004' && orgLeft.total === 1,
      `delete=${orgDelete.status} ${orgDeleteBody.code ?? ''}, rows left=${orgLeft.total}`,
    );

    await probeBoundaries(token);
    await probeCategoryGrant(token);
    await probeCentralReporterGrant(token);
    await probeRolesPerCompany();
    await probeClosedCategory(token);
    await probeFuelTables(token);
    await probeBulkTables(token);
    await probeDescendantAccess();
    await probeNetworkGasCompositions(token);
  } finally {
    await cleanupPeriodLocks();
    await cleanupImportBatches();
    await cleanupBoundaries();
    await cleanupForeignSubsidiary();
  }

  // audit_log does NOT follow the tenant-table shape: its policy is role-gated
  // (masterkey and auditor, INC-2.6) AND organisation-scoped, so a standard
  // user or a super_admin must see nothing at all — however many companies
  // they are granted — while a masterkey or an auditor sees exactly their own
  // organisation's rows.
  console.log('▸ audit_log (role-gated + organisation-scoped)');
  await cleanupAuditRows(); // in case a previous run aborted
  const auditAdmin = await seedAuditRows();
  try {
    const adminToken = await getToken(ADMIN_EMAIL);
    const auditorToken = await getToken(AUDITOR_EMAIL);
    const superAdminToken = await getToken(SUPER_ADMIN_EMAIL);
    const ownOrg = `select=id&organisation_id=eq.${auditAdmin.organisation_id}`;
    const foreignOrg = `select=id&organisation_id=eq.${FOREIGN_ORG}`;
    const anon = await count('audit_log');
    const entry = await count('audit_log', { token });
    const superAdmin = await count('audit_log', { token: superAdminToken });
    const admin = await count('audit_log', { token: adminToken });
    const auditor = await count('audit_log', { token: auditorToken });
    const own = await count('audit_log', { token: SERVICE, key: SERVICE, query: ownOrg });
    const foreign = await count('audit_log', { token: SERVICE, key: SERVICE, query: foreignOrg });
    const adminSeesForeign = await count('audit_log', { token: adminToken, query: foreignOrg });
    const auditorSeesForeign = await count('audit_log', { token: auditorToken, query: foreignOrg });

    if (anon.error) check('audit_log: anon read', false, `unexpected status ${anon.error}`);
    else check('audit_log: anon sees nothing', anon.total === 0, `count=${anon.total}`);

    if (entry.error || superAdmin.error) check('audit_log: scoped-role read', false, `unexpected status ${entry.error ?? superAdmin.error}`);
    else
      check(
        'audit_log: a standard user and a super_admin see nothing (role-gated, grants notwithstanding)',
        entry.total === 0 && superAdmin.total === 0,
        `standard_user=${entry.total}, super_admin=${superAdmin.total}`,
      );

    if (admin.error || auditor.error) check('audit_log: organisation-wide read', false, `unexpected status ${admin.error ?? auditor.error} (missing GRANT?)`);
    else
      check(
        'audit_log: a masterkey and an auditor see exactly their organisation\'s rows',
        own.total > 0 && admin.total === own.total && auditor.total === own.total,
        `masterkey=${admin.total}, auditor=${auditor.total}, organisation=${own.total}`,
      );

    // The tightening this probe exists for: before it, a masterkey of one
    // organisation could read another organisation's audit rows.
    if (!foreign.error && !adminSeesForeign.error && !auditorSeesForeign.error) {
      check(
        'audit_log: a masterkey and an auditor cannot read another organisation (the WP7 fix)',
        foreign.total > 0 && adminSeesForeign.total === 0 && auditorSeesForeign.total === 0,
        `foreign rows exist=${foreign.total}, visible to admin=${adminSeesForeign.total}, to auditor=${auditorSeesForeign.total}`,
      );
    }

    // Append-only for every client: `authenticated` holds SELECT alone, so an
    // insert, an update and a delete are refused by privilege — anon, a
    // standard user, an auditor and a masterkey alike. Read back with the
    // service role against the REAL seeded row.
    const [target] = await (await fetch(`${URL_}/rest/v1/audit_log?select=id,action&entity=eq.${AUDIT_PROBE_ENTITY}&organisation_id=eq.${auditAdmin.organisation_id}`, {
      headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
    })).json();
    const forgedId = randomUUID();
    const writes = [];
    for (const [who, bearer] of [['anon', ANON], ['standard_user', token], ['auditor', auditorToken], ['masterkey', adminToken]]) {
      const headers = { apikey: ANON, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Prefer: 'return=representation' };
      const insert = await fetch(`${URL_}/rest/v1/audit_log`, {
        method: 'POST', headers,
        body: JSON.stringify({ id: forgedId, action: 'create', entity: AUDIT_PROBE_ENTITY, organisation_id: auditAdmin.organisation_id }),
      });
      const update = await fetch(`${URL_}/rest/v1/audit_log?id=eq.${target?.id}`, { method: 'PATCH', headers, body: JSON.stringify({ action: 'forged' }) });
      const remove = await fetch(`${URL_}/rest/v1/audit_log?id=eq.${target?.id}`, { method: 'DELETE', headers });
      const denied = async (res) => !res.ok && /42501|permission denied/i.test(await res.text());
      writes.push({ who, refused: (await denied(insert)) && (await denied(update)) && (await denied(remove)), statuses: `${insert.status}/${update.status}/${remove.status}` });
    }
    const [targetAfter] = await (await fetch(`${URL_}/rest/v1/audit_log?select=id,action&id=eq.${target?.id}`, {
      headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
    })).json();
    const forgedLeft = await count('audit_log', { token: SERVICE, key: SERVICE, query: `select=id&id=eq.${forgedId}` });
    check(
      'audit_log: no client inserts, updates or deletes a row (42501) — the row is unchanged and no forgery landed',
      Boolean(target) && writes.every((w) => w.refused) && targetAfter?.action === target.action && forgedLeft.total === 0,
      writes.map((w) => `${w.who}=${w.statuses}`).join(', '),
    );
  } finally {
    await cleanupAuditRows();
  }

  // --- storage_intents (LP1-02): operational state, no client access -------
  // Not tenant data, so not in TENANT_TABLES: RLS on with NO policy and no
  // grant to anon/authenticated. Every client role must read nothing and
  // write nothing — a client able to write a `delete` intent could have the
  // API's sweeper remove another tenant's evidence. One row is seeded through
  // the service role first, so "nothing" is not vacuous.
  console.log('▸ storage_intents (no client access)');
  const PROBE_INTENT = '99999999-0000-0000-0000-00000000f001';
  await svc('DELETE', `storage_intents?id=eq.${PROBE_INTENT}`);
  const seeded = await svc('POST', 'storage_intents', [
    { id: PROBE_INTENT, kind: 'delete', bucket: 'evidence', object_path: 'rls-probe/none.pdf', reason: 'rls-probe' },
  ]);
  if (!seeded.ok) throw new Error(`storage_intents seed failed: ${seeded.status} ${await seeded.text()}`);
  try {
    const refused = (r) => (r.error ? /42501|permission denied/i.test(r.error) : r.total === 0);
    const intentsSvc = await count('storage_intents', { key: SERVICE, token: SERVICE });
    const intentsAnon = await count('storage_intents');
    const intentsEntry = await count('storage_intents', { token });
    const intentsAdmin = await count('storage_intents', { token: await getToken(ADMIN_EMAIL) });
    check(
      'storage_intents: no client role reads a row (anon, standard_user, masterkey)',
      intentsSvc.total > 0 && refused(intentsAnon) && refused(intentsEntry) && refused(intentsAdmin),
      `service=${intentsSvc.total}, anon=${intentsAnon.error ?? intentsAnon.total}, entry=${intentsEntry.error ?? intentsEntry.total}, admin=${intentsAdmin.error ?? intentsAdmin.total}`,
    );
    const forged = await fetch(`${URL_}/rest/v1/storage_intents`, {
      method: 'POST',
      headers: {
        apikey: ANON,
        Authorization: `Bearer ${await getToken(ADMIN_EMAIL)}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify({
        id: '99999999-0000-0000-0000-00000000f002',
        kind: 'delete',
        bucket: 'evidence',
        object_path: 'rls-probe/forged.pdf',
        reason: 'rls-probe',
      }),
    });
    const forgedRows = await count('storage_intents', {
      key: SERVICE,
      token: SERVICE,
      query: 'select=id&id=eq.99999999-0000-0000-0000-00000000f002',
    });
    check(
      'storage_intents: a client cannot write an intent (a forged delete would reach the sweeper)',
      !forged.ok && forgedRows.total === 0,
      `status=${forged.status}, rows=${forgedRows.total}`,
    );
    // Redirecting an existing intent at another object is the same attack by
    // UPDATE; deleting one would hide a pending removal. Both against the REAL
    // seeded row, read back with the service role — "0 rows returned" is not
    // "0 rows changed".
    const adminToken = await getToken(ADMIN_EMAIL);
    const clientWrite = (method, body) =>
      fetch(`${URL_}/rest/v1/storage_intents?id=eq.${PROBE_INTENT}`, {
        method,
        headers: {
          apikey: ANON,
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const patched = await clientWrite('PATCH', { object_path: 'rls-probe/redirected.pdf' });
    const deleted = await clientWrite('DELETE');
    const [stillThere] = await (
      await fetch(`${URL_}/rest/v1/storage_intents?select=object_path&id=eq.${PROBE_INTENT}`, {
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
      })
    ).json();
    check(
      'storage_intents: a client cannot redirect or delete an intent (PATCH, DELETE)',
      !patched.ok && !deleted.ok && stillThere?.object_path === 'rls-probe/none.pdf',
      `patch=${patched.status}, delete=${deleted.status}, row=${stillThere?.object_path ?? 'gone'}`,
    );
  } finally {
    await svc('DELETE', `storage_intents?id=in.(${PROBE_INTENT},99999999-0000-0000-0000-00000000f002)`);
  }

  // --- invitations (LP4-01): onboarding state, no client access ------------
  // Read and written by the API (the runtime role) alone: RLS on with NO
  // policy, and nothing granted to anon, authenticated — or the service role,
  // which nothing needs it for. So each role is refused by PRIVILEGE (42501),
  // which is not vacuous the way "0 rows" would be with nothing seeded. A
  // client that could write here could mark its own invitation accepted, or
  // another account's revoked.
  console.log('▸ invitations (no client access, the service role included)');
  {
    const denied = (r) => Boolean(r.error) && /42501|permission denied/i.test(r.error);
    const query = 'select=profile_id';
    const adminToken = await getToken(ADMIN_EMAIL);
    const reads = {
      anon: await count('invitations', { query }),
      entry: await count('invitations', { token, query }),
      admin: await count('invitations', { token: adminToken, query }),
      service: await count('invitations', { key: SERVICE, token: SERVICE, query }),
    };
    check(
      'invitations: no client role reads it, not even the service role (refused by privilege)',
      Object.values(reads).every(denied),
      Object.entries(reads).map(([role, r]) => `${role}=${r.error?.slice(0, 3) ?? r.total}`).join(', '),
    );
    const now = new Date().toISOString();
    const forged = await fetch(`${URL_}/rest/v1/invitations`, {
      method: 'POST',
      headers: { apikey: ANON, Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ profile_id: subjectOf(adminToken), language: 'en', status: 'accepted', accepted_at: now, updated_at: now }),
    });
    const forgedBody = forged.ok ? '' : await forged.text();
    check(
      'invitations: a client cannot write one (an accepted invitation for itself)',
      !forged.ok && /42501|permission denied/i.test(forgedBody),
      `status=${forged.status}`,
    );

    // --- consents (self-service registration): the same shape ---------------
    // Written with a registration and read by the API alone. A client that
    // could write here could forge a consent a person never gave, or — with
    // the service role's key — erase one.
    const consentQuery = 'select=id';
    const consentReads = {
      anon: await count('consents', { query: consentQuery }),
      entry: await count('consents', { token, query: consentQuery }),
      admin: await count('consents', { token: adminToken, query: consentQuery }),
      service: await count('consents', { key: SERVICE, token: SERVICE, query: consentQuery }),
    };
    check(
      'consents: no client role reads it, not even the service role (refused by privilege)',
      Object.values(consentReads).every(denied),
      Object.entries(consentReads).map(([role, r]) => `${role}=${r.error?.slice(0, 3) ?? r.total}`).join(', '),
    );
    const forgedConsents = [];
    for (const [role, headers] of [
      ['admin', { apikey: ANON, Authorization: `Bearer ${adminToken}` }],
      ['service', { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` }],
    ]) {
      const res = await fetch(`${URL_}/rest/v1/consents`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ id: '99999999-0000-0000-0000-00000000c001', profile_id: subjectOf(adminToken), kind: 'kvkk_registration', text_version: 'forged', language: 'en' }),
      });
      const body = res.ok ? '' : await res.text();
      forgedConsents.push({ role, refused: !res.ok && /42501|permission denied/i.test(body), status: res.status });
    }
    check(
      'consents: a client cannot write one, with a user token or the service key',
      forgedConsents.every((f) => f.refused),
      forgedConsents.map((f) => `${f.role}=${f.status}`).join(', '),
    );

    // --- fuel_dedupe_keys (inc28-fuel-bulk D5, revised): the same shape ----
    // An organisation's HMAC key for the fuel dedupe digest. A client that
    // read it could brute-force a Shell row's digest back to its card number;
    // one that wrote it could plant a key of its choosing for a new
    // organisation, or erase one and break every later duplicate check.
    const keyQuery = 'select=organisation_id';
    const keyReads = {
      anon: await count('fuel_dedupe_keys', { query: keyQuery }),
      entry: await count('fuel_dedupe_keys', { token, query: keyQuery }),
      admin: await count('fuel_dedupe_keys', { token: adminToken, query: keyQuery }),
      service: await count('fuel_dedupe_keys', { key: SERVICE, token: SERVICE, query: keyQuery }),
    };
    check(
      'fuel_dedupe_keys: no client role reads it, not even the service role (refused by privilege)',
      Object.values(keyReads).every(denied),
      Object.entries(keyReads).map(([role, r]) => `${role}=${r.error?.slice(0, 3) ?? r.total}`).join(', '),
    );
    const forgedKeys = [];
    for (const [role, headers] of [
      ['admin', { apikey: ANON, Authorization: `Bearer ${adminToken}` }],
      ['service', { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` }],
    ]) {
      const res = await fetch(`${URL_}/rest/v1/fuel_dedupe_keys`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ organisation_id: '99999999-0000-0000-0000-00000000d5d5', secret: `\\x${'00'.repeat(32)}` }),
      });
      const body = res.ok ? '' : await res.text();
      forgedKeys.push({ role, refused: !res.ok && /42501|permission denied/i.test(body), status: res.status });
    }
    check(
      'fuel_dedupe_keys: a client cannot write one, with a user token or the service key',
      forgedKeys.every((f) => f.refused),
      forgedKeys.map((f) => `${f.role}=${f.status}`).join(', '),
    );

    // Invoice readings may contain a buyer's name and tax number.
    const readingClients = [
      ['anon', ANON, undefined],
      ['standard_user', ANON, token],
      ['super_admin', ANON, await getToken(SUPER_ADMIN_EMAIL)],
      ['masterkey', ANON, adminToken],
      ['auditor', ANON, await getToken(AUDITOR_EMAIL)],
      ['service_role', SERVICE, SERVICE],
    ];
    for (const [role, key, bearer] of readingClients) {
      const table = 'boundary_declaration_entities';
      const read = await count(table, { key, token: bearer, query: 'select=water_selected' });
      const headers = { apikey: key, 'Content-Type': 'application/json' };
      if (bearer) headers.Authorization = `Bearer ${bearer}`;
      const write = await fetch(`${URL_}/rest/v1/${table}?declaration_id=is.null`, {
        method: 'PATCH', headers, body: JSON.stringify({ water_selected: true }),
      });
      check(`${table}: ${role} cannot read or update Water`,
        denied(read) && !write.ok && /permission denied for table boundary_declaration_entities/i.test(await write.text()),
        `read=${read.error ?? read.total}, update=${write.status}`);
    }
    const readingProbes = await Promise.all(readingClients.map(async ([role, key, bearer]) => {
      const read = await count('evidence_readings', { key, token: bearer, query: 'select=invoices' });
      const headers = { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
      if (bearer) headers.Authorization = `Bearer ${bearer}`;
      const write = await fetch(`${URL_}/rest/v1/evidence_readings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          evidence_id: '99999999-0000-0000-0000-00000000e001',
          subsidiary_id: '99999999-0000-0000-0000-00000000e002',
          reader_version: 'rls-probe',
          status: 'no_text',
          page_count: 1,
          invoices: [],
        }),
      });
      return {
        role,
        read: denied(read),
        // RLS alone would refuse with 42501 too ("violates row-level security
        // policy"); only the privilege refusal proves the role holds no INSERT.
        write: !write.ok && /permission denied for table evidence_readings/i.test(await write.text()),
      };
    }));
    check(
      'evidence_readings: every client role is refused read and insert by privilege',
      readingProbes.every(({ read, write }) => read && write),
      readingProbes.map(({ role, read, write }) => `${role}=read:${read},write:${write}`).join('; '),
    );

    // The lifecycle columns on `profiles` (LP4-01). Supabase's default
    // privileges give `authenticated` table-level UPDATE on `profiles`, so
    // RLS — no UPDATE policy — is all that stops a user rewriting its own row:
    // a disabled account inside K4's token window clearing its `disabled_at`
    // or its `sessions_revoked_at` (reviving its pre-disable tokens at the API
    // once enabled), or anyone promoting itself. Read back with the service role: "no error"
    // is not "no change".
    const entryId = subjectOf(token);
    const lifecycle = 'select=role,disabled_at,sessions_revoked_at,auth_sync_pending_since,auth_sync_generation,recovery_sent_at';
    const readOwn = async () =>
      (await (await fetch(`${URL_}/rest/v1/profiles?${lifecycle}&id=eq.${entryId}`, { headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` } })).json())[0];
    const beforeRow = await readOwn();
    const stamp = '2001-01-01T00:00:00+00:00';
    const selfPatch = await fetch(`${URL_}/rest/v1/profiles?id=eq.${entryId}`, {
      method: 'PATCH',
      headers: { apikey: ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({
        role: 'masterkey', disabled_at: stamp, sessions_revoked_at: stamp, auth_sync_pending_since: stamp, auth_sync_generation: 999, recovery_sent_at: stamp,
      }),
    });
    const afterRow = await readOwn();
    const unchanged = Boolean(beforeRow) && JSON.stringify(afterRow) === JSON.stringify(beforeRow);
    // A failing probe must not leave the seeded user promoted or disabled.
    if (!unchanged && beforeRow) await svc('PATCH', `profiles?id=eq.${entryId}`, beforeRow);
    check(
      'profiles: a user cannot write its own role or lifecycle state through PostgREST (no UPDATE policy) — a disabled account cannot re-enable itself',
      unchanged,
      `status=${selfPatch.status}, before=${JSON.stringify(beforeRow)}, after=${JSON.stringify(afterRow)}`,
    );
  }

  // --- report_datasets (LP3-04 PR C, V5) and report_issuances (PR D): the API's alone
  // A retained dataset and an issuance are read and written by the API (the
  // runtime role) only: RLS on with no client policy, and nothing granted to
  // anon, authenticated or the service role. Nothing is planted — each table's
  // guard keeps a row until its organisation goes — so each role is shown
  // refused by PRIVILEGE (42501), which an empty table cannot fake as "0 rows".
  for (const [table, forgedRow] of [
    ['chart_sector_colours', { organisation_id: randomUUID(), label: 'probe', palette_slot: 0, active: true }],
    ['report_datasets', { id: randomUUID(), content: '{}' }],
    ['report_issuances', { id: randomUUID(), status: 'final', gaps: [] }],
  ]) {
    console.log(`▸ ${table} (no client access, the service role included)`);
    const denied = (r) => Boolean(r.error) && /42501|permission denied/i.test(r.error);
    const adminToken = await getToken(ADMIN_EMAIL);
    const query = 'select=*';
    const reads = {
      anon: await count(table, { query }),
      entry: await count(table, { query, token }),
      admin: await count(table, { query, token: adminToken }),
      service: await count(table, { query, key: SERVICE, token: SERVICE }),
    };
    check(
      `${table}: no client role reads it, not even the service role (refused by privilege)`,
      Object.values(reads).every(denied),
      Object.entries(reads).map(([role, r]) => `${role}=${r.error?.slice(0, 3) ?? r.total}`).join(', '),
    );
    const forge = async (key, bearer) => {
      const res = await fetch(`${URL_}/rest/v1/${table}`, {
        method: 'POST',
        headers: { apikey: key, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify(forgedRow),
      });
      return { ok: res.ok, body: res.ok ? '' : await res.text() };
    };
    const forged = [await forge(ANON, adminToken), await forge(SERVICE, SERVICE)];
    check(
      `${table}: neither a client nor the service role can write one (42501)`,
      forged.every((f) => !f.ok && /42501|permission denied/i.test(f.body)),
      forged.map((f) => (f.ok ? 'written' : f.body.slice(0, 60))).join(' | '),
    );
  }

  // --- The factor library (LP3-03): reference data, append-only ------------
  // Every authenticated user reads the library (no tenant predicate, by
  // design); anon reads none of it; no client role writes it — and, because
  // the append-only triggers fire for every role, neither can the service role
  // rewrite or delete a loaded row. The runtime role's SELECT-only grant is
  // part of the runtime-role check below; the integration suite runs its
  // refused INSERT for real.
  console.log('▸ factor library (read-only reference data, append-only)');
  {
    const FACTOR_TABLES = ['factor_releases', 'emission_factors', 'unit_conversions'];
    const refused = (r) => (r.error ? /401|42501|permission denied/i.test(r.error) : r.total === 0);
    const adminToken = await getToken(ADMIN_EMAIL);
    const svcRead = async (path) =>
      (await fetch(`${URL_}/rest/v1/${path}`, { headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` } })).json();

    const anonCounts = await Promise.all(FACTOR_TABLES.map((t) => count(t)));
    check(
      'factor library: anon reads none of the three tables',
      anonCounts.every(refused),
      FACTOR_TABLES.map((t, i) => `${t}=${anonCounts[i].error ?? anonCounts[i].total}`).join(', '),
    );

    const entryCounts = await Promise.all(FACTOR_TABLES.map((t) => count(t, { token })));
    check(
      'factor library: an authenticated user reads every table (reference data, no tenant predicate)',
      entryCounts.every((r) => !r.error && r.total > 0),
      FACTOR_TABLES.map((t, i) => `${t}=${entryCounts[i].error ?? entryCounts[i].total}`).join(', '),
    );

    // Readable by every tenant, so the columns naming people and firms behind
    // a release are withheld from the client role (column-level grant).
    const withheld = await Promise.all(
      ['reviewed_by', 'withdrawn_by', 'notes'].map((c) => count('factor_releases', { token, query: `select=${c}` })),
    );
    check(
      'factor_releases: reviewed_by, withdrawn_by and notes are withheld from authenticated',
      withheld.every((r) => r.error && /42501|permission denied/i.test(r.error)),
      withheld.map((r) => r.error ?? `readable (${r.total})`).join(' | '),
    );

    // The library's record (factor_release_events): no client reads it, and
    // not even the service role writes it — its triggers alone do.
    const recordReads = await Promise.all([count('factor_release_events'), count('factor_release_events', { token })]);
    const forgedEvent = await fetch(`${URL_}/rest/v1/factor_release_events`, {
      method: 'POST',
      headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        id: '99999999-0000-0000-0000-00000000fe01', release_id: '99999999-0000-0000-0000-00000000fe02',
        publisher: 'x', edition: 'x', release_status: 'x', event: 'loaded', db_role: 'x',
      }),
    });
    check(
      "factor_release_events: no client reads the library's record, and the service role cannot forge an entry (42501)",
      recordReads.every((r) => r.error && /42501|permission denied/i.test(r.error)) &&
        !forgedEvent.ok && /42501/.test(await forgedEvent.text()),
      `anon=${recordReads[0].error ?? recordReads[0].total}, entry=${recordReads[1].error ?? recordReads[1].total}, service insert=${forgedEvent.status}`,
    );

    const [release] = await svcRead('factor_releases?select=id,title,status&status=eq.placeholder&limit=1');
    const [factor] = await svcRead(`emission_factors?select=id,factor_value&release_id=eq.${release?.id}&limit=1`);
    const [conversion] = await svcRead('unit_conversions?select=id,multiplier&limit=1');
    if (!release || !factor || !conversion) {
      check('factor library: the seed loaded a release, a factor and a conversion to probe', false, 'missing');
    } else {
      const rows = {
        factor_releases: { id: release.id, patch: { title: 'rls-probe' }, column: 'title', value: release.title },
        emission_factors: { id: factor.id, patch: { factor_value: 0 }, column: 'factor_value', value: factor.factor_value },
        unit_conversions: { id: conversion.id, patch: { multiplier: 1 }, column: 'multiplier', value: conversion.multiplier },
      };
      const write = (key, auth, method, table, query, body) =>
        fetch(`${URL_}/rest/v1/${table}${query}`, {
          method,
          headers: {
            apikey: key,
            Authorization: `Bearer ${auth}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      const unchanged = async (table) => {
        const { id, column, value } = rows[table];
        const [row] = await svcRead(`${table}?select=${column}&id=eq.${id}`);
        return row !== undefined && row[column] === value;
      };

      for (const table of FACTOR_TABLES) {
        const { id, patch } = rows[table];
        // Refused by PRIVILEGE (42501) — the body is deliberately incomplete, so
        // a NOT NULL refusal must not be mistaken for the grant holding.
        const denied = async (res) => !res.ok && /42501/.test(await res.text());
        const inserted = await write(ANON, adminToken, 'POST', table, '', { ...patch, id: '99999999-0000-0000-0000-00000000fa01' });
        const patched = await write(ANON, adminToken, 'PATCH', table, `?id=eq.${id}`, patch);
        const deleted = await write(ANON, adminToken, 'DELETE', table, `?id=eq.${id}`);
        const [ghost] = await svcRead(`${table}?select=id&id=eq.99999999-0000-0000-0000-00000000fa01`);
        const refusedAll = (await denied(inserted)) && (await denied(patched)) && (await denied(deleted));
        check(
          `${table}: an authenticated client cannot insert, update or delete (42501)`,
          refusedAll && ghost === undefined && (await unchanged(table)),
          `insert=${inserted.status}, update=${patched.status}, delete=${deleted.status}`,
        );

        // LP4-02: the library's writers are its loader and the owner. The
        // service role (it bypasses RLS) keeps SELECT, and nothing else — so
        // privilege refuses it before any trigger (42501); the append-only
        // triggers hold the owner and the loader.
        const svcInserted = await write(SERVICE, SERVICE, 'POST', table, '', { ...patch, id: '99999999-0000-0000-0000-00000000fa02' });
        const svcPatched = await write(SERVICE, SERVICE, 'PATCH', table, `?id=eq.${id}`, patch);
        const svcDeleted = await write(SERVICE, SERVICE, 'DELETE', table, `?id=eq.${id}`);
        const [svcGhost] = await svcRead(`${table}?select=id&id=eq.99999999-0000-0000-0000-00000000fa02`);
        check(
          `${table}: the service role cannot insert, update or delete — the loader and the owner write the library (42501)`,
          (await denied(svcInserted)) && (await denied(svcPatched)) && (await denied(svcDeleted)) && svcGhost === undefined && (await unchanged(table)),
          `insert=${svcInserted.status}, update=${svcPatched.status}, delete=${svcDeleted.status}`,
        );
        if (table === 'factor_releases') {
          // Independent review F6: it could withdraw any release.
          const withdrawn = await write(SERVICE, SERVICE, 'PATCH', table, `?id=eq.${id}`, {
            status: 'withdrawn', withdrawn_by: 'rls-probe', withdrawal_reason: 'rls-probe',
          });
          const [still] = await svcRead(`factor_releases?select=status&id=eq.${id}`);
          check(
            'factor_releases: the service role cannot withdraw a release (42501)',
            (await denied(withdrawn)) && still?.status === 'placeholder',
            `withdraw=${withdrawn.status}, status now=${still?.status}`,
          );
        }
      }
    }
  }

  // --- The auditor seat (WP7 PR 3; the consultant's, auditor since INC-2.6) -
  // Added with the reviewer UI. The NestJS guard grants an auditor org-wide
  // READ and no writes; that is the primary layer, and this asserts the second
  // one independently agrees — otherwise "the auditor writes nothing
  // directly" would rest on the guard alone for a seat no probe had ever
  // touched. (Its approve, since K2, goes through the API's runtime role.)
  const auditorSeatToken = await getToken(AUDITOR_EMAIL);
  const auditorProfile = await profileByEmail(AUDITOR_EMAIL);
  const svcRecords = await count('activity_records', {
    key: SERVICE, token: SERVICE,
    query: `select=id,company:subsidiaries!activity_records_subsidiary_id_fkey!inner(organisation_id)&company.organisation_id=eq.${auditorProfile.organisation_id}`,
  });
  const auditorRecords = await count('activity_records', {
    token: auditorSeatToken,
  });
  check(
    'activity_records: an auditor reads the organisation (SELECT grant + policy)',
    auditorRecords.total === svcRecords.total && auditorRecords.total > 0,
    `auditor=${auditorRecords.total}, service=${svcRecords.total}`,
  );

  // No direct writes at the database either: RLS has no write policy
  // for this role, so an UPDATE straight through PostgREST must affect nothing.
  // A REAL, auditor-visible row: patching a nonexistent id returns `[]`
  // whether or not a write policy exists, so that form of the probe could never
  // fail — it proved nothing.
  const sample = await fetch(
    `${URL_}/rest/v1/activity_records?select=id,status&limit=1`,
    { headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` } },
  );
  const [sampleRow] = await sample.json();
  const patch = await fetch(
    `${URL_}/rest/v1/activity_records?id=eq.${sampleRow.id}`,
    {
      method: 'PATCH',
      headers: {
        apikey: ANON,
        Authorization: `Bearer ${auditorSeatToken}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify({ status: 'approved' }),
    },
  );
  const patched = patch.ok ? await patch.json() : null;
  // Read the row back with the service role: "0 rows returned" and "0 rows
  // changed" are not the same claim, and only the second one is the control.
  const after = await fetch(
    `${URL_}/rest/v1/activity_records?select=status&id=eq.${sampleRow.id}`,
    { headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` } },
  );
  const [afterRow] = await after.json();
  check(
    'activity_records: an auditor cannot write through RLS (real row unchanged)',
    (!patch.ok || (Array.isArray(patched) && patched.length === 0)) &&
      afterRow.status === sampleRow.status,
    `status=${patch.status}, rows=${Array.isArray(patched) ? patched.length : 'n/a'}, ` +
      `row status ${sampleRow.status} -> ${afterRow.status}`,
  );

  // The same probe for the VOID transition (WP18 PR 2a). Worth its own case
  // rather than trusting the one above: `voided` is the only status that
  // REMOVES a figure from the reported inventory, so a client role able to set
  // it could silently delete a subsidiary's emissions without deleting a row —
  // and it is the newest value in the enum, i.e. the one a future write policy
  // is most likely to forget.
  const voidPatch = await fetch(
    `${URL_}/rest/v1/activity_records?id=eq.${sampleRow.id}`,
    {
      method: 'PATCH',
      headers: {
        apikey: ANON,
        Authorization: `Bearer ${auditorSeatToken}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify({
        status: 'voided',
        void_reason: 'written straight through PostgREST',
      }),
    },
  );
  const voidPatched = voidPatch.ok ? await voidPatch.json() : null;
  const afterVoid = await fetch(
    `${URL_}/rest/v1/activity_records?select=status,void_reason&id=eq.${sampleRow.id}`,
    { headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` } },
  );
  const [afterVoidRow] = await afterVoid.json();
  check(
    'activity_records: an auditor cannot VOID a figure through RLS',
    // `voidPatch.status === 200` is pinned, not just `!ok`. A rejected BODY
    // (stale PostgREST schema cache -> 400 PGRST204) would also leave the row
    // unchanged, and the probe would pass while proving nothing about RLS. 200
    // with zero rows is the only result that means "PostgREST understood the
    // write and the POLICY refused it".
    voidPatch.status === 200 &&
      Array.isArray(voidPatched) &&
      voidPatched.length === 0 &&
      afterVoidRow.status === sampleRow.status &&
      afterVoidRow.void_reason === null,
    `status=${voidPatch.status}, row status ${sampleRow.status} -> ${afterVoidRow.status}, ` +
      `void_reason=${afterVoidRow.void_reason}`,
  );

  // --- LP1-03: two organisations, every role, malformed grants -------------
  await probeTwoOrganisations();

  // --- Every table must carry RLS ------------------------------------------
  // The grants migration hands client roles SELECT/INSERT/UPDATE/DELETE on all
  // tables, so a table shipped with RLS off is not "invisible until wired up" —
  // it is open. `pg_class` is not reachable through PostgREST, so this asks the
  // database directly, the same way the seed does.
  try {
    // The root package does not depend on @tonyai/db, so resolve the generated
    // client by path — the same client the seed uses.
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const { PrismaClient } = req('../packages/db/generated/client');
    const prisma = new PrismaClient();
    const rows = await prisma.$queryRawUnsafe(
      `select c.relname as name from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and not c.relrowsecurity and c.relname <> '_prisma_migrations'`,
    );
    const unguarded = await prisma.$queryRawUnsafe(
      `select distinct p.schemaname, p.tablename from pg_policies p
        where (p.schemaname = 'public' or (p.schemaname = 'storage' and p.tablename = 'objects'))
          and p.permissive = 'PERMISSIVE' and p.roles && array['authenticated', 'public']::name[]
          and not exists (select 1 from pg_policies g where g.schemaname = p.schemaname and g.tablename = p.tablename
            and g.policyname = 'reviewed_notice_access' and g.permissive = 'RESTRICTIVE'
            and g.cmd = 'ALL' and 'authenticated' = any(g.roles)
            and g.qual like '%current_identity_has_reviewed_notices()%' and g.with_check like '%current_identity_has_reviewed_notices()%')`,
    );
    check('authenticated client policies require current reviewed notices for reads and writes', !unguarded.length,
      unguarded.map(r => `${r.schemaname}.${r.tablename}`).join(', ') || 'all protected');
    await prisma.$disconnect();
    const open = rows.map((r) => r.name);
    check(
      'every table in public has RLS enabled (a grant without RLS is open, not invisible)',
      open.length === 0,
      open.length ? `RLS missing on: ${open.join(', ')}` : 'all tables protected',
    );
  } catch (e) {
    check('RLS coverage check could run', false, e.message);
  }

  // --- The runtime role (LP1-03) ---------------------------------------------
  // The API connects as `tonyai_runtime`, which bypasses RLS by design, so its
  // privileges are part of the trust boundary: the same catalogue check the
  // integration suite and an operator's `runtime-role.mjs check` run.
  try {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const { PrismaClient } = req('../packages/db/generated/client');
    const {
      checkRuntimeRole, checkFactorLoaderRole, checkLibraryWriters, checkTenantInvariants, checkTableLevelGrants, checkFunctionExecutors,
      checkIntegrityTriggers, checkReachableDefiners, factorLibraryReport, platformDefaultPrivileges, runtimeRoleExposures,
    } = await import('../packages/db/scripts/runtime-role.mjs');
    const prisma = new PrismaClient();
    const query = (sql) => prisma.$queryRawUnsafe(sql);
    try {
      const problems = await checkRuntimeRole(query);
      check(
        'the runtime role holds exactly its intended privileges (no DDL, append-only audit_log, no _prisma_migrations, BYPASSRLS, owns nothing)',
        problems.length === 0,
        problems.length ? problems.join('; ') : 'as intended',
      );
      // LP4-02: the factor library's loader, and nobody else, writes it.
      const loaderProblems = [...(await checkFactorLoaderRole(query)), ...(await checkLibraryWriters(query))];
      check(
        "the factor loader holds exactly its intended privileges (the library alone, no delete, no BYPASSRLS, no replica mode), and is the library's one writer besides the owner",
        loaderProblems.length === 0,
        loaderProblems.length ? loaderProblems.join('; ') : 'as intended',
      );
      const broken = await checkTenantInvariants(query);
      check('no grant crosses an organisation and no slot mixes typed and untyped records in the data (a restore skips the keys and the slot rule)', broken.length === 0, broken.join('; ') || 'none');
      const tableVerbs = await checkTableLevelGrants(query);
      check(
        'no role but a table\'s owner holds TRIGGER, TRUNCATE, REFERENCES or MAINTAIN on a public table, now or by default (a trigger fires as the owner inside a cascade)',
        tableVerbs.length === 0,
        tableVerbs.join('; ') || 'none',
      );
      const executors = await checkFunctionExecutors(query);
      check(
        'no role but the owner may EXECUTE (so attach, or call through /rpc) a function in public, now or by default, and no client can act as an owner there or create there — an event writer runs as the owner',
        executors.length === 0,
        executors.join('; ') || 'none',
      );
      // The runtime role holds no USAGE on Supabase's `storage`: its SECURITY
      // DEFINER helpers pin no search_path, and a login's temporary type ran
      // as Storage's owner through them.
      const definers = await checkReachableDefiners(query);
      check(
        'every SECURITY DEFINER function the runtime role or the factor loader can set running pins its search_path with pg_temp last (Storage\'s helpers are out of reach)',
        definers.length === 0,
        definers.join('; ') || 'none',
      );
      const triggers = await checkIntegrityTriggers(query);
      check(
        'the integrity triggers (K5 snapshot, slot kind, append-only factor library) and CHECKs are present and ENABLE ALWAYS',
        triggers.length === 0,
        triggers.join('; ') || 'all in force',
      );
      // The library's record is the owner's to read (the runtime role holds no
      // grant on it): reconcile it through DIRECT_URL where there is one.
      const owner = process.env.DIRECT_URL ? new PrismaClient({ datasourceUrl: process.env.DIRECT_URL }) : prisma;
      let library;
      try {
        library = await factorLibraryReport((sql) => owner.$queryRawUnsafe(sql));
      } finally {
        if (owner !== prisma) await owner.$disconnect();
      }
      check(
        'no unspecified activity type under an authoritative release; every library row recorded in factor_release_events',
        library.problems.length === 0 && library.skipped.length === 0,
        [...library.problems, ...library.skipped].join('; ') || 'none',
      );
      // Not a failure locally — the seed's placeholder library is expected here.
      for (const n of library.notices) console.log(`  ⚠️  the factor library holds a ${n}`);
      // Not a failure: what every role inherits from PUBLIC through the platform.
      for (const e of await runtimeRoleExposures(query)) console.log(`  ⚠️  the runtime role can also reach ${e}`);
      // Not a failure: another creator's defaults in public (Supabase's
      // supabase_admin, the platform's; pg_database_owner where it owns the schema).
      for (const d of await platformDefaultPrivileges(query)) console.log(`  ⚠️  ${d} (another creator's default)`);
    } finally {
      await prisma.$disconnect();
    }
  } catch (e) {
    check('runtime role check could run', false, e.message);
  }

  await ownerClient?.$disconnect();
  console.log('');
  if (failures.length) {
    console.error(`FAILED — ${failures.length} check(s): ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('All RLS containment probes passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
