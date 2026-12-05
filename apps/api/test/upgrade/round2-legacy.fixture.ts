/**
 * phase3-round2-foundation, task 1.2 — the legacy state the foundation
 * migration upgrades, built on a database at the LAST PRE-PR migration
 * (`20261204090000_reporter_mapping_company_category`) with that commit's
 * application code, through the real services and routes wherever one
 * exists. `packages/db/scripts/round2-upgrade.mjs measure` then records what
 * the migration must preserve, and `compare` checks it afterwards.
 *
 * Run it on an isolated stack only (never one another worktree shares):
 *
 *   pnpm --filter @tonyai/api exec vitest run --config vitest.upgrade.config.ts
 *
 * Its two organisations are named `Upgrade fixture org …` and its people
 * `upg-…@tonyai.test`, so the integration suite's sweep of synthetic tenants
 * never removes them; a second run builds a second, independent pair.
 *
 * What it leaves (organisation A, then B):
 *   A — an enabled masterkey, super_admin, standard user and auditor; a
 *       disabled standard user; a pending (sent) invitation; a revoked
 *       invitation; a member with no company; a central reporter; a standard
 *       user whose second company grant was removed through PUT access (the
 *       legacy removal audit row); a consent and a membership notice; a
 *       submitted standalone record and a submitted package; year 2071's
 *       version 1 confirmed, captured and issued, its version 2 open; year
 *       2026's version 1 open (the reporter's); an exact annual period lock
 *       of 2070.
 *   B — its own four roles, a submitted record and year 2072's version 1.
 *   A profile of no organisation.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ActivityRecordStatus } from '@tonyai/db';
import {
  REGISTRATION_CONSENT_VERSION, directCalorificBasisFor, scope2MethodFor, tickDeclaration,
  type PutInventoryBoundarySubsidiaryRequest,
} from '@tonyai/shared-types';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { provisionLocalFactorLoaderLogin } from '../../../../packages/db/scripts/runtime-role.mjs';
import { AuditService } from '../../src/audit/audit.service';
import type { RequestUser } from '../../src/auth/auth.types';
import { InventoryBoundariesService } from '../../src/inventory-boundary/inventory-boundaries.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { addMember, apiTokenIssuer, connect, connectOwner, createBoundary, createRecord, createTenant, type Tenant } from '../int/db';
import { formedBatchRecord } from '../int/fuel-batch-fixture';
import { declareReporterBoundary, reviewedGrant } from '../int/reporter-grant-fixture';
import { pdfFile } from '../int/services';
import { loadTrReleases } from '../int/tr-releases';

const JWT_SECRET = randomBytes(32).toString('hex');
const ISSUED_YEAR = 2071;
const OTHER_YEAR = 2072;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const CATEGORIES = ['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion', 'Refrigerants', 'Fire Suppression', 'Fugitive Gas'] as const;
export const UPGRADE_ORG_PREFIX = 'Upgrade fixture org ';

let app: INestApplication;
let base: string;
let owner: PrismaService;
let runtime: PrismaService;

beforeAll(async () => {
  const ownerUrl = process.env.INT_OWNER_DATABASE_URL!;
  owner = connectOwner(2);
  if (process.env.INT_PROVISION_FACTOR_LOADER_LOGIN === '1') {
    await provisionLocalFactorLoaderLogin(owner, ownerUrl, decodeURIComponent(new URL(process.env.INT_FACTOR_LOADER_DATABASE_URL!).password));
  }
  process.env.DATABASE_URL = process.env.INT_RUNTIME_DATABASE_URL;
  process.env.SUPABASE_JWT_SCHEME = 'hs256';
  process.env.SUPABASE_JWT_SECRET = JWT_SECRET;
  process.env.STORAGE_SWEEP_INTERVAL_SECONDS = '0';
  for (const k of ['IP', 'READ', 'WRITE', 'EXPORT', 'SUBMIT', 'IMPORT']) process.env[`RATE_${k}_PER_MINUTE`] = '10000';
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../../src/app.module');
  const { configureApp } = await import('../../src/app-setup');
  const { JsonLogger } = await import('../../src/observability/json-logger');
  const { RuntimeLimits } = await import('../../src/common/runtime-limits');
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  configureApp(app, Object.assign(new JsonLogger(), { event: () => undefined }), { requestLogging: false, runtimeLimits: app.get(RuntimeLimits) });
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
  runtime = connect(5);
  await loadTrReleases();
});

afterAll(async () => {
  await Promise.all([owner?.$disconnect(), runtime?.$disconnect()]);
  await app?.close();
});

async function tokenFor(userId: string): Promise<string> {
  return new SignJWT({ role: 'authenticated' })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer(apiTokenIssuer()).setSubject(userId)
    .setAudience('authenticated').setExpirationTime('5m').sign(new TextEncoder().encode(JWT_SECRET));
}

async function call(user: { id: string }, method: string, path: string, body?: unknown): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${await tokenFor(user.id)}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

/** createTenant's tenant, renamed out of the integration suite's sweep. */
async function upgradeTenant(label: string): Promise<Tenant> {
  const t = await createTenant();
  await owner.organisation.update({ where: { id: t.organisationId }, data: { legalName: `${UPGRADE_ORG_PREFIX}${label} ${randomUUID().slice(0, 8)}` } });
  await renameProfiles(t.profileIds);
  return t;
}

async function renameProfiles(ids: string[]): Promise<void> {
  await owner.$executeRaw`UPDATE profiles SET email = 'upg-' || substr(email, 5) WHERE id = ANY(${ids}::uuid[]) AND email LIKE 'int-%'`;
}

async function member(t: Tenant, role: 'super_admin' | 'standard_user', grants: string[], categories?: string[]): Promise<RequestUser> {
  const user = await addMember(owner, t, role, { grants, categories: categories as never, invitation: 'accepted' });
  await renameProfiles([user.id]);
  return user;
}

async function sealedRelease(year: number): Promise<void> {
  await owner.$transaction(async (tx) => {
    const [{ next }] = await tx.$queryRaw<{ next: number }[]>`
      SELECT COALESCE(max(ordinal), 0) + 1 AS next FROM factor_releases WHERE publisher = 'TonyAI test fixture'`;
    const created = await tx.factorRelease.create({
      data: { publisher: 'TonyAI test fixture', title: 'Upgrade fixture', edition: `upg-${randomUUID()}`, ordinal: Number(next), status: 'fixture' },
    });
    await tx.emissionFactor.create({
      data: {
        releaseId: created.id, version: created.edition, category: 'Electricity', activityType: 'grid_electricity', gas: 'CO2e', gasCoverage: 'all_ghg',
        geographyCode: 'UK', reportingYear: year, dataYear: year, scope: 2, scope2Method: scope2MethodFor('Electricity'),
        calorificBasis: directCalorificBasisFor('Electricity', 'kWh'), factorValue: 0.2, factorUnit: 'kgCO2e/kWh', normalizedUnit: 'kWh',
        methodology: 'upgrade fixture', source: 'upgrade fixture',
      },
    });
    await tx.factorRelease.update({ where: { id: created.id }, data: { sealedAt: new Date() } });
  });
}

function meteredDeclaration(site: string): PutInventoryBoundarySubsidiaryRequest {
  return {
    firstMonth: 1, lastMonth: 12,
    sites: [{ locationId: site, firstMonth: 1, lastMonth: 12 }],
    attribution: CATEGORIES.map((category) => (category === 'Electricity'
      ? { category, level: 'sites' as const, reportingPeriod: 'monthly' as const }
      : { category, level: 'company' as const, reportingPeriod: 'annual' as const })),
    applicability: [
      { locationId: site, category: 'Electricity', applicability: 'included' },
      ...CATEGORIES.filter((c) => c !== 'Electricity').map((category) => ({ locationId: null, category, applicability: 'excluded' as const, reason: 'Not on site' })),
    ],
    sources: [
      { locationId: site, name: 'Upgrade meter', mapping: { kind: 'mapped', category: 'Electricity', activityType: null }, applicability: 'included', evidenceReportingPeriod: null },
    ],
  };
}

async function everyCompany(user: RequestUser): Promise<RequestUser> {
  const subs = await owner.subsidiary.findMany({ where: { organisationId: user.organisationId! }, select: { id: true } });
  return { ...user, accessibleSubsidiaryIds: subs.map((s) => s.id) };
}

describe('round 2 legacy fixture', () => {
  it('builds two tenants in every state the foundation migration must carry', async () => {
    const A = await upgradeTenant('A');
    const B = await upgradeTenant('B');
    const S = A.subsidiaryId;
    const S2 = A.otherSubsidiaryId;
    // The package's company is priced in Türkiye (fuel-batch-fixture).
    await owner.subsidiary.update({ where: { id: S }, data: { geographyCode: 'TR' } });
    const L1 = (await owner.location.create({ data: { subsidiaryId: S, name: 'Upgrade L1', geographyCode: 'UK' } })).id;
    const LB = (await owner.location.create({ data: { subsidiaryId: B.subsidiaryId, name: 'Upgrade LB', geographyCode: 'UK' } })).id;
    await sealedRelease(ISSUED_YEAR);
    await sealedRelease(ISSUED_YEAR + 1);
    const admin = await everyCompany(A.users.masterkey);

    // People
    const disabled = await member(A, 'standard_user', [S], ['Electricity']);
    await call(admin, 'POST', `/users/${disabled.id}/disable`);
    const invited = (await call(admin, 'POST', '/users/invitations', {
      email: `upg-invited-${randomUUID().slice(0, 8)}@tonyai.test`, fullName: 'Upgrade invited', role: 'standard_user', language: 'en',
      access: [{ subsidiaryId: S, categories: ['Electricity'] }],
    })) as { id: string };
    const revoked = (await call(admin, 'POST', '/users/invitations', {
      email: `upg-revoked-${randomUUID().slice(0, 8)}@tonyai.test`, fullName: 'Upgrade revoked', role: 'super_admin', language: 'tr',
      access: [{ subsidiaryId: S2, categories: [], role: 'super_admin' }],
    })) as { id: string };
    await call(admin, 'POST', `/users/${revoked.id}/disable`);
    const noCompany = await member(A, 'standard_user', []);
    const removal = await member(A, 'standard_user', [S, S2], ['Electricity', 'Natural Gas']);
    await call(admin, 'PUT', `/users/${removal.id}/access`, { access: [{ subsidiaryId: S, categories: ['Electricity', 'Natural Gas'] }] });
    const reporter = await member(A, 'standard_user', []);
    await declareReporterBoundary(runtime, admin, [{ subsidiaryId: S2, categories: ['Mobile Combustion'] }]);
    await call(admin, 'PUT', `/users/${reporter.id}/central-reporter-grant`, reviewedGrant(S2, ['Mobile Combustion']));
    await owner.consent.create({ data: { profileId: admin.id, kind: 'kvkk_registration', textVersion: REGISTRATION_CONSENT_VERSION, language: 'tr' } });
    await owner.membershipNotice.create({ data: { organisationId: A.organisationId, profileId: removal.id, subsidiaryIds: [S], role: 'standard_user' } });
    const tenantless = await owner.profile.create({
      data: { id: randomUUID(), email: `upg-tenantless-${randomUUID().slice(0, 8)}@tonyai.test`, fullName: 'Upgrade tenantless', role: 'standard_user' },
    });

    // Year 2071: version 1 confirmed, approved and locked, captured and issued; version 2 open.
    const boundaries = new InventoryBoundariesService(runtime, new AuditService(runtime));
    const v1 = await boundaries.create(admin, { reportingYear: ISSUED_YEAR });
    await boundaries.putSubsidiary(admin, v1.id, S, meteredDeclaration(L1));
    await boundaries.confirm(admin, v1.id);
    for (const periodValue of MONTHS) {
      await createRecord(owner, A, {
        locationId: L1, reportingYear: ISSUED_YEAR, periodValue, status: ActivityRecordStatus.approved, reviewedBy: admin.id, reviewedAt: new Date(),
      }, { priced: true });
      await owner.periodLock.create({ data: { subsidiaryId: S, reportingYear: ISSUED_YEAR, reportingPeriod: 'monthly', periodValue, lockedBy: admin.id } });
    }
    const { datasetId } = (await call(admin, 'POST', '/report-datasets', { boundaryId: v1.id })) as { datasetId: string };
    await call(admin, 'POST', '/report-issuances', { datasetId, template: 'ghg_protocol_detail' });
    const v2 = await boundaries.create(admin, { reportingYear: ISSUED_YEAR });
    await boundaries.putSubsidiary(admin, v2.id, S2, tickDeclaration(['Electricity']));
    // An exact annual lock of another year: not a closure of that year.
    await owner.periodLock.create({ data: { subsidiaryId: S2, reportingYear: 2070, reportingPeriod: 'annual', periodValue: 'Annual', lockedBy: admin.id } });

    // Pending review: a standalone record and a package.
    // Submitted on the owner's lifecycle path: the route asks for evidence first.
    const pending = await createRecord(owner, A, {
      locationId: L1, reportingYear: ISSUED_YEAR + 1, periodValue: 'March', createdBy: A.users.standardUser.id,
      status: ActivityRecordStatus.submitted, submittedAt: new Date(), submissionCount: 1,
    }, { priced: true });
    const { batchId } = await formedBatchRecord(owner, A);
    const form = new FormData();
    form.append('fuelBatchId', batchId);
    form.append('file', new Blob([new Uint8Array(pdfFile().buffer)], { type: 'application/pdf' }), 'invoice.pdf');
    const attached = await fetch(`${base}/evidence`, { method: 'POST', headers: { authorization: `Bearer ${await tokenFor(admin.id)}` }, body: form });
    expect(attached.status, await attached.clone().text()).toBe(201);
    await call(admin, 'POST', `/fuel-batches/${batchId}/submit`, {});

    // B
    const pendingB = await createRecord(owner, B, {
      locationId: LB, reportingYear: ISSUED_YEAR + 1, periodValue: 'April', createdBy: B.users.standardUser.id,
      status: ActivityRecordStatus.submitted, submittedAt: new Date(), submissionCount: 1,
    }, { priced: true });
    await createBoundary(owner, B, { locationId: LB, reportingYear: OTHER_YEAR });

    const [state] = await owner.$queryRaw<Array<{ invited: string; revoked: string; record: string; batch: string; disabled: boolean }>>`
      SELECT (SELECT status::text FROM invitations WHERE profile_id = ${invited.id}::uuid) AS invited,
             (SELECT status::text FROM invitations WHERE profile_id = ${revoked.id}::uuid) AS revoked,
             (SELECT status::text FROM activity_records WHERE id = ${pending.id}::uuid) AS record,
             (SELECT status FROM fuel_batches WHERE id = ${batchId}::uuid) AS batch,
             (SELECT disabled_at IS NOT NULL FROM profiles WHERE id = ${disabled.id}::uuid) AS disabled`;
    expect(state).toEqual({ invited: expect.stringMatching(/^(sent|pending)$/), revoked: 'revoked', record: 'submitted', batch: 'submitted', disabled: true });
    // Its fixture releases go: records keep their snapshots, and the
    // integration suite's own fixture publisher starts at ordinal 1 again.
    await owner.$executeRaw`DELETE FROM emission_factors WHERE release_id IN (SELECT id FROM factor_releases WHERE edition LIKE 'upg-%')`;
    await owner.$executeRaw`DELETE FROM factor_releases WHERE edition LIKE 'upg-%'`;
    process.stdout.write(`${JSON.stringify({
      organisations: { A: A.organisationId, B: B.organisationId },
      people: { disabled: disabled.id, invited: invited.id, revoked: revoked.id, noCompany: noCompany.id, removal: removal.id, reporter: reporter.id, tenantless: tenantless.id },
      boundaries: { v1: v1.id, v2: v2.id }, datasetId, pendingRecord: pending.id, pendingBatch: batchId, pendingRecordB: pendingB.id,
    })}\n`);
  });
});
