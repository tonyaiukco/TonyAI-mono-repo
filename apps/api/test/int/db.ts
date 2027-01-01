import { connect as connectSocket, createServer, type AddressInfo, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { ActivityRecordStatus, Prisma, UserRole } from '@tonyai/db';
import { CATEGORIES, CATEGORY_SCOPE_MAP, type Category } from '@tonyai/shared-types';
import type { RequestUser } from '../../src/auth/auth.types';
import { expectedIssuers } from '../../src/auth/token-verifier';
import { CalculationsService } from '../../src/calculations/calculations.service';
import type { FactorPolicy } from '../../src/calculations/factor-policy';
import { PrismaService } from '../../src/prisma/prisma.service';

/**
 * The integration suite runs on a local database holding the seed's
 * placeholder library, as CI's does: placeholders are allowed, as
 * `ALLOW_PLACEHOLDER_FACTORS=true` allows them for the local API. Specs that
 * prove the refusal construct their own policy.
 */
export const INT_FACTOR_POLICY: FactorPolicy = Object.freeze({ allowPlaceholders: true });

/**
 * PostgreSQL integration-test helpers (LP0-03).
 *
 * Isolation does not depend on the shared seed. Two tools, chosen per test:
 *  - `withRollback` — for code that runs on a transaction client: everything the
 *    callback writes is rolled back, so the test leaves no row by construction.
 *  - `createTenant` — for code that owns its connection (services built on
 *    PrismaService, and every interleaving test, where two connections must see
 *    each other's commits): a synthetic organisation with fresh ids that no
 *    other test or seed row shares, deleted by `cleanup()`.
 */

/**
 * A new client holding exactly ONE connection, so "request A and request B on
 * two connections" is literal, and `backendPid` names the session a client's
 * queries run in. `connections` > 1 gives a pooled client instead, for a test
 * that must let a stray query outside a transaction reach the database (and
 * commit) rather than wait for the one connection the transaction holds.
 *
 * It logs in as the RUNTIME role (`tonyai_runtime`, LP1-03) — what the API
 * uses in a deployed environment — so a service under test fails here exactly
 * where a missing grant would fail it in production.
 */
export function connect(connections = 1): PrismaService {
  return clientFor(process.env.INT_RUNTIME_DATABASE_URL, connections);
}

/** The name its session has on the server. */
export const SLOWED_LINE = 'int-slowed-line';

/**
 * The runtime's connection through a relay whose database answers can be slowed:
 * what another session commits between two messages of one statement.
 */
export async function connectSlowed(): Promise<{ client: PrismaService; slow: (ms: number) => void; cut: () => void; atNext: (work: () => Promise<unknown>) => void; close: () => Promise<void> }> {
  const url = new URL(process.env.INT_RUNTIME_DATABASE_URL!);
  const [host, port] = [url.hostname, Number(url.port || 5432)];
  let delay = 0;
  let first: (() => Promise<unknown>) | null = null;
  const open = new Set<Socket>();
  const relay = createServer((near) => {
    const far = connectSocket(port, host);
    open.add(near.on('close', () => open.delete(near)));
    let asked = Promise.resolve();
    near.on('data', (chunk) => {
      asked = asked.then(async () => {
        const work = first;
        first = null;
        await work?.();
        far.write(chunk);
      });
    });
    // Chained, so a slowed answer never overtakes the one before it.
    let sent = Promise.resolve();
    far.on('data', (chunk) => {
      const wait = delay;
      sent = sent.then(async () => {
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        near.write(chunk);
      });
    });
    for (const [one, other] of [[near, far], [far, near]]) one.on('error', () => other.destroy()).on('close', () => other.destroy());
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  url.hostname = '127.0.0.1';
  url.searchParams.set('application_name', SLOWED_LINE);
  url.port = String((relay.address() as AddressInfo).port);
  const client = clientFor(url.href, 1);
  return {
    client,
    slow: (ms) => (delay = ms),
    // The line drops, as it stands: what was sent has arrived, what is due never comes.
    cut: () => open.forEach((near) => near.destroy()),
    // Runs once the client has sent its next message, and before the server has it.
    atNext: (work) => (first = work),
    close: async () => {
      delay = 0;
      await client.$disconnect();
      relay.close();
    },
  };
}

/**
 * The same, logged in as the OWNER: for fixtures the runtime may not write
 * (organisations, profiles, synthetic audit-row cleanup) and for tests that
 * change the schema inside a rolled-back transaction or assume a client role.
 * Never hand it to a service under test.
 */
export function connectOwner(connections = 1): PrismaService {
  return clientFor(process.env.INT_OWNER_DATABASE_URL, connections);
}

/**
 * The same, logged in as the factor library's loader (LP4-02): what the
 * loader CLI connects as, for proving its grants, policies and guards.
 */
export function connectLoader(connections = 1): PrismaService {
  return clientFor(process.env.INT_FACTOR_LOADER_DATABASE_URL, connections);
}

function clientFor(raw: string | undefined, connections: number): PrismaService {
  const url = new URL(raw ?? '');
  url.searchParams.set('connection_limit', String(connections));
  return new PrismaService({ datasourceUrl: url.toString() });
}

/**
 * The local stack's PostgREST with the service key — the credential a direct
 * writer holds. A refusal of the service role's is proven here, as an
 * attacker holding the key would act: an owner session that `SET ROLE`s to
 * `service_role` keeps `session_user` = the owner, and the guards that read it
 * rightly let the owner through. Refuses — never skips — without the stack.
 */
export function serviceRest(method: string, path: string, body?: unknown): Promise<Response> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      'The service-role probe needs the local stack: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (`set -a; source apps/api/.env; set +a`). CI exports both.',
    );
  }
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) throw new Error(`refusing a non-local SUPABASE_URL (${target.hostname})`);
  return fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: 'return=minimal', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * The `iss` the API under test expects — the verifier's own derivation — for
 * hand-minted HS256 tokens. Refuses, never skips, without SUPABASE_URL.
 */
export function apiTokenIssuer(): string {
  const issuer = expectedIssuers()?.[0];
  if (!issuer) {
    throw new Error(
      'Hand-minted tokens need the API\'s expected issuer: set SUPABASE_URL (`set -a; source apps/api/.env; set +a`). CI exports it.',
    );
  }
  return issuer;
}

/** PostgREST's refusal: its HTTP status and the SQLSTATE in its body. */
export async function refusal(res: Response): Promise<{ ok: boolean; code?: string }> {
  const body = (await res.json().catch(() => ({}))) as { code?: string };
  return { ok: res.ok, code: body.code };
}

/** The PostgreSQL backend pid of a `connect()` client's single connection. */
export async function backendPid(client: PrismaService): Promise<number> {
  const [{ pid }] = await client.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  return pid;
}

class RollbackSignal extends Error {}

/** Runs `fn` in a transaction that is always rolled back, and returns its result. */
export async function withRollback<T>(
  prisma: PrismaService,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  let result: T | undefined;
  try {
    await prisma.$transaction(async (tx) => {
      result = await fn(tx);
      throw new RollbackSignal();
    });
  } catch (err) {
    if (!(err instanceof RollbackSignal)) throw err;
  }
  return result as T;
}

export interface Tenant {
  organisationId: string;
  subsidiaryId: string;
  /** A second company of the organisation that the super_admin and the
   *  standard user are NOT granted (the scope probes' "other company"). */
  otherSubsidiaryId: string;
  users: Record<'masterkey' | 'superAdmin' | 'standardUser' | 'auditor', RequestUser>;
  /** Every id this tenant's rows can be found by, for cleanup and leak checks. */
  profileIds: string[];
  cleanup(): Promise<void>;
}

/**
 * One organisation, two subsidiaries, and a profile per role (INC-2.6 §1): a
 * masterkey and an auditor (organisation-wide), a super_admin and a standard
 * user each with a real grant of the FIRST subsidiary only — the standard
 * user's with every category ticked — and the second subsidiary granted to
 * nobody. Written as the OWNER (the
 * runtime role cannot create organisations or profiles), on a client of its
 * own that `cleanup()` closes.
 */
export const TENANT_ORG_PREFIX = 'Int-test org ';
export const TENANT_EMAIL_PATTERN = 'int-%@tonyai.test';

export async function createTenant(geographyCode: 'TR' | 'UK' = 'UK', options: { siblingCompanies?: boolean } = {}): Promise<Tenant> {
  const prisma = connectOwner(2);
  const tag = randomUUID().slice(0, 8);
  try {
    const organisation = await prisma.organisation.create({
      data: { legalName: `${TENANT_ORG_PREFIX}${tag}`, country: geographyCode === 'TR' ? 'TR' : 'GB', geographyCode },
    });
    try {
      return await populateTenant(prisma, organisation.id, tag, geographyCode, options.siblingCompanies);
    } catch (err) {
      // A half-built tenant never reaches its caller's cleanup(); remove it here.
      await prisma.profile.deleteMany({ where: { email: { endsWith: `-${tag}@tonyai.test` } } });
      await prisma.organisation.delete({ where: { id: organisation.id } });
      throw err;
    }
  } catch (err) {
    await prisma.$disconnect();
    throw err;
  }
}

async function populateTenant(
  prisma: PrismaService,
  organisationId: string,
  tag: string,
  geographyCode: 'TR' | 'UK',
  siblingCompanies = false,
): Promise<Tenant> {
  const organisation = { id: organisationId };
  if (siblingCompanies) {
    await prisma.subsidiary.create({ data: { organisationId, legalName: `Holding ${tag}`, geographyCode, nodeType: 'holding' } });
  }
  const subsidiary = await prisma.subsidiary.create({
    data: {
      organisationId: organisation.id,
      legalName: `Int-test subsidiary ${tag}`,
      geographyCode,
    },
  });

  const otherSubsidiary = await prisma.subsidiary.create({
    data: {
      organisationId: organisation.id,
      legalName: `Int-test other subsidiary ${tag}`,
      geographyCode,
    },
  });
  const everyCategory = [...CATEGORIES].sort();

  const makeUser = async (role: UserRole, label: string): Promise<RequestUser> => {
    const profile = await prisma.profile.create({
      data: {
        id: randomUUID(),
        email: `int-${label}-${tag}@tonyai.test`,
        fullName: `Int ${label} ${tag}`,
        role,
        organisationId: organisation.id,
      },
    });
    // As the guard builds it: the organisation for the organisation-wide
    // roles, the one grant for the scoped ones.
    const organisationWide = role === UserRole.masterkey || role === UserRole.auditor;
    return {
      id: profile.id,
      email: profile.email,
      fullName: profile.fullName,
      role,
      organisationId: organisation.id,
      accessibleSubsidiaryIds: organisationWide ? [subsidiary.id, otherSubsidiary.id] : [subsidiary.id],
      categoryGrants: role === UserRole.standard_user ? { [subsidiary.id]: everyCategory } : {},
    };
  };

  const users = {
    masterkey: await makeUser(UserRole.masterkey, 'admin'),
    superAdmin: await makeUser(UserRole.super_admin, 'superadmin'),
    standardUser: await makeUser(UserRole.standard_user, 'entry'),
    auditor: await makeUser(UserRole.auditor, 'auditor'),
  };
  await prisma.userSubsidiaryAccess.createMany({
    data: [
      { userId: users.standardUser.id, subsidiaryId: subsidiary.id, organisationId: organisation.id, categories: everyCategory, role: UserRole.standard_user },
      { userId: users.superAdmin.id, subsidiaryId: subsidiary.id, organisationId: organisation.id, role: UserRole.super_admin },
    ],
  });
  const profileIds = Object.values(users).map((u) => u.id);

  return {
    organisationId: organisation.id,
    subsidiaryId: subsidiary.id,
    otherSubsidiaryId: otherSubsidiary.id,
    users,
    profileIds,
    // Test-only teardown of a synthetic tenant's own rows. Audit rows are
    // matched by this tenant's organisation and profiles only, so no real
    // trail is touched. Records go first, as the owner — the one role that
    // deletes a committed one, and no foreign key's action reaches them
    // (LP4-01: a subsidiary that holds records cannot be deleted); then the
    // organisation cascades to subsidiaries, sites, locks and evidence (not
    // Storage objects — a test that uploads removes its own, `storage.ts`). Storage intents carry no foreign key, so the
    // tenant's are matched by its ids and key prefixes. TRIPWIRE: if
    // audit_log ever gets a DB-level append-only guard (trigger or REVOKE
    // DELETE for the owner), do not weaken it for this — leave the tagged
    // rows instead.
    async cleanup() {
      try {
        // Only this disposable tenant is being torn down. Remove its closure
        // rows first so guarded deletes of its records and evidence can run.
        await prisma.reportingYearClosure.deleteMany({ where: { organisationId: organisation.id } });
        await prisma.storageIntent.deleteMany({ where: tenantIntents([subsidiary.id, otherSubsidiary.id], [organisation.id]) });
        await prisma.auditLog.deleteMany({
          where: { OR: [{ organisationId: organisation.id }, { userId: { in: profileIds } }] },
        });
        await prisma.profile.deleteMany({ where: { id: { in: profileIds } } });
        await deleteFuelData(prisma, [organisation.id]);
        await prisma.activityRecord.deleteMany({ where: { subsidiary: { organisationId: organisation.id } } });
        await prisma.organisation.delete({ where: { id: organisation.id } });
      } finally {
        await prisma.$disconnect();
      }
    },
  };
}

/**
 * Test-only teardown of synthetic organisations' fuel data (inc28-fuel-bulk),
 * as the owner: each batch's records inside a step that declares the batch
 * for its transaction (TA029 refuses the owner too), then rows (replacements before what they
 * replace), batches and accounts — nothing of the three is deleted in the
 * product, and their keys RESTRICT the organisation's deletion.
 */
export async function deleteFuelData(
  prisma: Pick<PrismaService, 'fuelBatch' | 'fuelRow' | 'fuelAccount' | 'bulkRow' | '$transaction'>,
  organisationIds: string[],
): Promise<void> {
  if (organisationIds.length === 0) return;
  // A bulk upload's staged rows (phase3 D9) name their package and upload,
  // whose keys RESTRICT: they go first.
  await prisma.bulkRow.deleteMany({ where: { organisationId: { in: organisationIds } } });
  const batches = await prisma.fuelBatch.findMany({
    where: { organisationId: { in: organisationIds } },
    select: { id: true },
  });
  for (const { id } of batches) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', ${id}::text || ':' || pg_current_xact_id()::text, true)`;
      await tx.activityRecord.deleteMany({ where: { fuelBatchId: id } });
    });
  }
  const where = { organisationId: { in: organisationIds } };
  for (;;) {
    const removed = await prisma.fuelRow.deleteMany({ where: { ...where, replacedBy: { none: {} } } });
    if (removed.count === 0) break;
  }
  await prisma.fuelBatch.deleteMany({ where });
  await prisma.fuelAccount.deleteMany({ where });
}

export interface MemberOptions {
  /** Companies granted (a super_admin's or a standard user's); none by default. */
  grants?: string[];
  /** A standard user's categories on every grant; every category by default. */
  categories?: Category[];
  /** A pending invitation (not accepted): such a super_admin is not "active" (ruling R3). */
  invitation?: 'pending' | 'accepted';
}

/**
 * One more member of `tenant` in `role`, written as the OWNER — a second
 * masterkey or super_admin, a standard user with chosen categories — and
 * registered in `tenant.profileIds`, so `cleanup()` removes it. The
 * RequestUser is built as the guard builds it (organisation-wide roles see
 * every company of the organisation; granted roles their grants; a standard
 * user its categories).
 */
export async function addMember(
  prisma: PrismaService,
  tenant: Tenant,
  role: UserRole,
  options: MemberOptions = {},
): Promise<RequestUser> {
  const tag = randomUUID().slice(0, 8);
  const data = {
    id: randomUUID(),
    email: `int-${role.replace('_', '')}-${tag}@tonyai.test`,
    fullName: `Int ${role} ${tag}`,
    role,
    organisationId: tenant.organisationId,
  };
  // PR2: a pending invitation's membership is opened pending as its profile is
  // written (an acceptance, once set, is final — TA032 — so it is never cleared after).
  const profile = options.invitation === 'pending'
    ? await (typeof (prisma as { $transaction?: unknown }).$transaction === 'function'
      ? prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('tonyai.membership_pending', 'on', true)`;
          return tx.profile.create({ data });
        })
      : (async () => {
          await prisma.$executeRaw`SELECT set_config('tonyai.membership_pending', 'on', true)`;
          return prisma.profile.create({ data });
        })())
    : await prisma.profile.create({ data });
  tenant.profileIds.push(profile.id);
  const grants = options.grants ?? [];
  const categories = role === UserRole.standard_user ? [...(options.categories ?? CATEGORIES)].sort() : [];
  if (grants.length) {
    await prisma.userSubsidiaryAccess.createMany({
      data: grants.map((subsidiaryId) => ({
        userId: profile.id, subsidiaryId, organisationId: tenant.organisationId, categories,
        role: role === UserRole.super_admin ? UserRole.super_admin : UserRole.standard_user,
      })),
    });
  }
  if (options.invitation) {
    // PR2: an invitation is a generation of the membership; pending, the
    // membership is not accepted (the legacy `invitations` table is frozen).
    const at = new Date();
    await prisma.invitationIssuance.create({
      data: {
        profileId: profile.id,
        organisationId: tenant.organisationId,
        recipientEmail: profile.email,
        issuedBy: tenant.users.masterkey.id,
        issuedAt: at,
        expiryBasis: 'issuance',
        expiresAt: new Date(at.getTime() + 7 * 86_400_000),
        origin: 'invitation',
        audience: 'new_account',
        language: 'en',
        ...(options.invitation === 'accepted' ? { usedAt: at } : { openKey: `${profile.id}:${tenant.organisationId}` }),
      },
    });
  }
  const organisationWide = role === UserRole.masterkey || role === UserRole.auditor;
  const companies = organisationWide
    ? (await prisma.subsidiary.findMany({ where: { organisationId: tenant.organisationId }, select: { id: true } })).map((s) => s.id)
    : grants;
  return {
    id: profile.id,
    email: profile.email,
    fullName: profile.fullName,
    role,
    organisationId: tenant.organisationId,
    accessibleSubsidiaryIds: companies,
    categoryGrants: role === UserRole.standard_user ? Object.fromEntries(grants.map((id) => [id, categories])) : {},
  };
}

/** The storage intents of synthetic tenants: by their ids, or by the key prefixes their objects live under. */
export function tenantIntents(subsidiaryIds: string[], organisationIds: string[]): Prisma.StorageIntentWhereInput {
  return {
    OR: [
      { subsidiaryId: { in: subsidiaryIds } },
      { organisationId: { in: organisationIds } },
      ...[...subsidiaryIds, ...organisationIds].map((id) => ({ objectPath: { startsWith: `${id}/` } })),
    ],
  };
}

/** Rows left behind by a tenant; all zero after `cleanup()`. */
export async function countTenantRows(prisma: PrismaService, tenant: Tenant) {
  const [organisations, subsidiaries, profiles, grants, records, audit] = await Promise.all([
    prisma.organisation.count({ where: { id: tenant.organisationId } }),
    prisma.subsidiary.count({ where: { organisationId: tenant.organisationId } }),
    prisma.profile.count({ where: { id: { in: tenant.profileIds } } }),
    prisma.userSubsidiaryAccess.count({ where: { userId: { in: tenant.profileIds } } }),
    prisma.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } }),
    prisma.auditLog.count({
      where: {
        OR: [{ organisationId: tenant.organisationId }, { userId: { in: tenant.profileIds } }],
      },
    }),
  ]);
  return { organisations, subsidiaries, profiles, grants, records, audit };
}

/**
 * A record row of the tenant's, as given — for the owner's direct insert of a
 * state the lifecycle cannot reach (a restore's), which only the owner may
 * write; everyone else goes through `createRecord`. The scope is the
 * category's unless given, as the API derives it (the scope CHECK refuses any other, LP4-02 (33)).
 */
export function recordInput(
  tenant: Tenant,
  data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {},
): Prisma.ActivityRecordUncheckedCreateInput {
  return {
    subsidiaryId: tenant.subsidiaryId,
    reportingYear: 2026,
    reportingPeriod: 'monthly',
    periodValue: 'January',
    category: 'Electricity',
    scope: CATEGORY_SCOPE_MAP[(data.category ?? 'Electricity') as Category] ?? 2,
    activityValue: 100,
    activityUnit: 'kWh',
    calculation: { tCo2e: 0, factorId: 'int-test-placeholder' },
    createdBy: tenant.users.standardUser.id,
    status: ActivityRecordStatus.draft,
    ...data,
  };
}

/**
 * The lifecycle's own steps from draft to each status — K5's transitions, in
 * the order the API takes them.
 */
const PATH_FROM_DRAFT: Record<ActivityRecordStatus, ActivityRecordStatus[]> = {
  draft: [],
  submitted: ['submitted'],
  under_review: ['submitted', 'under_review'],
  rejected: ['submitted', 'rejected'],
  approved: ['submitted', 'approved'],
  locked: ['submitted', 'approved', 'locked'],
  voided: ['submitted', 'approved', 'voided'],
};

/**
 * The snapshot the engine computes for a record of these inputs — what the
 * API would have stored on saving it — read on `prisma` with the suite's
 * factor policy (the seed's placeholder library; a fixture release where a
 * spec loads one). The geography is the site's, else the subsidiary's, as
 * `ActivityRecordsService` resolves it; the unit is taken as stored.
 */
export async function pricedCalculation(
  prisma: PrismaService,
  tenant: Tenant,
  data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {},
): Promise<Prisma.InputJsonValue> {
  const row = recordInput(tenant, data);
  const site = row.locationId ? await prisma.location.findUniqueOrThrow({ where: { id: row.locationId } }) : null;
  const subsidiary = await prisma.subsidiary.findUniqueOrThrow({ where: { id: row.subsidiaryId } });
  const calculation = await new CalculationsService(prisma, INT_FACTOR_POLICY).compute(
    {
      category: row.category,
      activityType: row.activityType ?? null,
      geographyCode: site?.geographyCode ?? subsidiary.geographyCode,
      reportingYear: row.reportingYear,
      value: row.activityValue,
      unit: row.activityUnit,
      // As the record path prices it: its company's gas composition, read in
      // the company's organisation (calc-engine-v2-1-conformance).
      subsidiaryId: row.subsidiaryId,
    },
    { enforceCategoryUnit: false, organisationId: subsidiary.organisationId },
  );
  return calculation as unknown as Prisma.InputJsonValue;
}

export interface CreateRecordOptions {
  /**
   * Store the engine's own snapshot instead of the placeholder — for a record
   * the test submits or approves through the API, which recomputes it and
   * refuses a placeholder as stale (K11, LP4-02 B2). Opt-in (decision C4-a,
   * 2026-10-13): a spec that forgets it fails loudly with `calculation_stale`.
   * An explicit `calculation` in `data` still wins — a figure a test chose.
   */
  priced?: boolean;
}

/**
 * A record in the tenant's subsidiary. The calculation is a structural
 * placeholder (no factor is looked up) unless `priced` — then the engine's.
 * A record is born a draft (LP4-01's `activity_records_lifecycle_writer`), so
 * one asked for in another status is inserted as a draft and walked there by
 * the lifecycle's steps, on the caller's client — the runtime login or the
 * owner, the two sessions that may move a status.
 */
export async function createRecord(
  prisma: PrismaService,
  tenant: Tenant,
  data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {},
  options: CreateRecordOptions = {},
) {
  const { status = ActivityRecordStatus.draft, ...rest } = data;
  if (options.priced && rest.calculation === undefined) {
    rest.calculation = await pricedCalculation(prisma, tenant, rest);
  }
  let record = await prisma.activityRecord.create({ data: recordInput(tenant, { ...rest, status: ActivityRecordStatus.draft }) });
  for (const step of PATH_FROM_DRAFT[status]) {
    record = await prisma.activityRecord.update({ where: { id: record.id }, data: { status: step } });
  }
  return record;
}

// ---------------------------------------------------------------------------
// Deterministic interleaving
// ---------------------------------------------------------------------------

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

export interface Hold {
  /** Pass this to the code under test in place of its PrismaService. */
  client: PrismaService;
  /** Resolves once the code under test has reached the held query. */
  reached(timeoutMs?: number): Promise<void>;
  /** Lets the held query run. */
  release(): void;
}

/**
 * The barrier: a client that stops the FIRST `model.operation` query just
 * before it is sent, until `release()`. Everything the caller did before that
 * query — its reads and checks — has already run; the query itself has not.
 * So "hold request A between its check and its write" is
 * `holdBefore(prismaA, 'ActivityRecord', 'update')`.
 *
 * The hold survives a later refactor that moves the write into a transaction:
 * extensions propagate to interactive-transaction clients. It does NOT survive
 * a change of operation (`update` → `updateMany`): pass every name the code
 * under test may use, or `reached()` fails with "never reached".
 */
export function holdBefore(
  base: PrismaService,
  model: Prisma.ModelName,
  operation: string | string[],
): Hold {
  const operations = new Set(Array.isArray(operation) ? operation : [operation]);
  const arrived = deferred();
  const gate = deferred();
  let armed = true;
  const client = base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model: m, operation: op, args, query }) {
          if (armed && m === model && operations.has(op)) {
            armed = false;
            arrived.resolve();
            await gate.promise;
          }
          return query(args);
        },
      },
    },
  }) as unknown as PrismaService;

  return {
    client,
    reached: (timeoutMs = 10_000) =>
      withTimeout(arrived.promise, timeoutMs, `never reached ${model}.${[...operations].join('|')}`),
    release: () => gate.resolve(),
  };
}

/**
 * `runtime`, with `between` run once after its `after`-th read (0: before the
 * first), inside a transaction or not: what another session commits between
 * any two reads of one request.
 */
export function pausing(runtime: PrismaService, after: number, between: () => Promise<void>) {
  const reads = ['findUnique', 'findMany', '$queryRaw'];
  let done = 0;
  const step = (run: (...args: unknown[]) => Promise<unknown>) => async (...args: unknown[]) => {
    if (after === 0 && done === 0) await between();
    const out = await run(...args);
    done += 1;
    if (done === after) await between();
    return out;
  };
  const wrap = (target: object): object => new Proxy(target, {
    get(object, key) {
      const value = Reflect.get(object, key) as unknown;
      if (key === '$transaction' && typeof value === 'function') {
        return (work: (tx: object) => Promise<unknown>, options?: object) => value.call(object, (tx: object) => work(wrap(tx)), options);
      }
      if (typeof value === 'function') return reads.includes(String(key)) ? step(value.bind(object)) : value.bind(object);
      return value !== null && typeof value === 'object' && typeof key === 'string' && !key.startsWith('_') ? wrap(value) : value;
    },
  });
  return { client: wrap(runtime) as PrismaService, reads: () => done };
}

/**
 * Waits until `pending` (request B) settles OR B's own session is waiting on a
 * lock — whichever comes first. The latter is how a test learns that B is
 * blocked behind request A's lock (once LP1-01 adds row locking), so it can
 * release A instead of deadlocking on B. Scoped to B's backend pid, so a lock
 * wait anywhere else in the database (a dev server, the e2e suite) cannot
 * release A early. `observer` must be a third client: A's and B's single
 * connections may both be busy. Outcome-deterministic: polling only decides
 * how soon we notice, never which branch is taken.
 */
export async function settledOrBlocked(
  pending: Promise<unknown>,
  pidB: number,
  observer: PrismaService,
  timeoutMs = 10_000,
): Promise<'settled' | 'blocked'> {
  let settled = false;
  pending.then(
    () => (settled = true),
    () => (settled = true),
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (settled) return 'settled';
    const [{ blocked }] = await observer.$queryRaw<{ blocked: boolean }[]>`
      SELECT cardinality(pg_blocking_pids(${pidB}::int)) > 0 AS blocked`;
    if (settled) return 'settled';
    if (blocked) return 'blocked';
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`neither settled nor blocked within ${timeoutMs} ms`);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An evidence file of the tenant's subsidiary, linked to `recordIds`, written
 * straight to the database. No Storage object exists for it: the services
 * under test get a storage stub (`services.ts`), so nothing reaches a bucket.
 */
export async function attachEvidence(
  prisma: PrismaService,
  tenant: Tenant,
  recordIds: string[],
) {
  const file = await prisma.evidence.create({
    data: {
      subsidiaryId: tenant.subsidiaryId,
      storagePath: `${tenant.subsidiaryId}/${randomUUID()}-int-test.pdf`,
      fileName: 'int-test.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 4,
      uploadedBy: tenant.users.standardUser.id,
    },
  });
  await prisma.activityRecordEvidence.createMany({
    data: recordIds.map((activityRecordId) => ({
      activityRecordId,
      evidenceId: file.id,
      subsidiaryId: tenant.subsidiaryId,
      linkedBy: tenant.users.standardUser.id,
    })),
  });
  return file;
}

export interface TenantData {
  recordId: string;
  evidenceId: string;
  locationId: string;
  targetId: string;
  denominatorId: string;
  periodLockId: string;
  importBatchId: string;
  /** An open inventory boundary version declaring the subsidiary and `locationId` (LP3-04 PR B). */
  boundaryId: string;
}

/**
 * One row in every subsidiary-scoped table of the tenant, and an import batch
 * naming its subsidiary — for isolation tests that must find each of them
 * visible to the tenant and invisible to everyone else. Owner-written;
 * `cleanup()` removes the record, then the organisation cascades to the rest.
 * `priced` as `createRecord`'s: the tenant whose own record a positive control
 * submits takes it; the other keeps a placeholder, so its ids stay stale.
 */
export async function createTenantData(
  prisma: PrismaService,
  tenant: Tenant,
  options: CreateRecordOptions & { boundaryVersion?: number } = {},
): Promise<TenantData> {
  const by = tenant.users.standardUser.id;
  const subsidiaryId = tenant.subsidiaryId;
  const record = await createRecord(prisma, tenant, {}, options);
  const evidence = await attachEvidence(prisma, tenant, [record.id]);
  const location = await prisma.location.create({
    data: { subsidiaryId, name: 'Int-test site', geographyCode: 'UK' },
  });
  const target = await prisma.target.create({
    data: {
      subsidiaryId,
      name: 'Int-test target',
      basis: 'internal_annual',
      scope: 'all',
      baselineYear: 2024,
      baselineTCo2e: 10,
      targetYear: 2030,
      targetTCo2e: 5,
      createdBy: by,
    },
  });
  const denominator = await prisma.subsidiaryDenominator.create({
    data: { subsidiaryId, year: 2026, metric: 'headcount', value: 10, unit: 'FTE', createdBy: by },
  });
  // A year no lifecycle test writes, so the lock blocks nothing.
  const periodLock = await prisma.periodLock.create({
    data: { subsidiaryId, reportingYear: 2019, reportingPeriod: 'monthly', periodValue: 'January', lockedBy: by },
  });
  const importBatch = await prisma.importBatch.create({
    data: {
      organisationId: tenant.organisationId,
      uploadedBy: by,
      fileName: 'int-test.csv',
      fileFormat: 'csv',
      sizeBytes: 1,
      sha256: '0'.repeat(64),
      totalRows: 1,
      subsidiaryIds: [subsidiaryId],
    },
  });
  // A second company's data takes the year's next version (`boundaryVersion`).
  const boundary = await createBoundary(prisma, tenant, { locationId: location.id, version: options.boundaryVersion });
  return {
    recordId: record.id,
    evidenceId: evidence.id,
    locationId: location.id,
    targetId: target.id,
    denominatorId: denominator.id,
    periodLockId: periodLock.id,
    importBatchId: importBatch.id,
    boundaryId: boundary.boundaryId,
  };
}

export interface BoundaryFixture {
  boundaryId: string;
  /** The site's included Electricity meter. */
  sourceId: string;
}

/**
 * An inventory boundary version of the tenant's (LP3-04 PR B), as the owner —
 * the API writes none yet (W1): one row in each of its six tables. The
 * subsidiary all year, `locationId` from July, Electricity attributed to
 * sites monthly, the site's cell included with one meter. Open unless
 * `frozen` — a frozen version is deleted only with its organisation (W10),
 * which `cleanup()` does.
 */
export async function createBoundary(
  prisma: PrismaService | Prisma.TransactionClient,
  tenant: Tenant,
  options: { locationId: string; reportingYear?: number; version?: number; frozen?: boolean },
): Promise<BoundaryFixture> {
  const { subsidiaryId, organisationId } = tenant;
  const boundaryId = randomUUID();
  const sourceId = randomUUID();
  await prisma.inventoryBoundary.create({
    data: {
      id: boundaryId,
      organisationId,
      reportingYear: options.reportingYear ?? 2026,
      version: options.version ?? 1,
      createdBy: tenant.users.masterkey.id,
    },
  });
  await prisma.inventoryBoundarySubsidiary.create({
    data: { boundaryId, organisationId, subsidiaryId, firstMonth: 1, lastMonth: 12 },
  });
  await prisma.inventoryBoundarySite.create({
    data: { boundaryId, subsidiaryId, locationId: options.locationId, firstMonth: 7, lastMonth: 12 },
  });
  await prisma.inventoryAttributionPolicy.create({
    data: { boundaryId, subsidiaryId, category: 'Electricity', level: 'sites', reportingPeriod: 'monthly' },
  });
  await prisma.inventoryApplicabilityCell.create({
    data: {
      boundaryId, subsidiaryId, locationId: options.locationId, locationKey: options.locationId,
      category: 'Electricity', applicability: 'included',
    },
  });
  await prisma.inventorySource.create({
    data: {
      id: sourceId, boundaryId, subsidiaryId, locationId: options.locationId, locationKey: options.locationId,
      name: 'Int-test meter', scope: 2, mapping: 'mapped', category: 'Electricity', includedActivityKey: '',
      applicability: 'included', reportingPeriod: 'monthly', evidenceReportingPeriod: 'monthly',
    },
  });
  if (options.frozen) {
    await prisma.inventoryBoundary.update({ where: { id: boundaryId }, data: { frozenAt: new Date() } });
  }
  return { boundaryId, sourceId };
}
