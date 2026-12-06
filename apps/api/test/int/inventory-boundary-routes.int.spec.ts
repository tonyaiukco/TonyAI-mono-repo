import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { RequestUser } from '../../src/auth/auth.types';
import { PrismaService } from '../../src/prisma/prisma.service';
import { apiTokenIssuer, connectOwner, createBoundary, createTenant, type Tenant } from './db';

const JWT_SECRET = randomBytes(32).toString('hex');
let app: INestApplication;
let owner: PrismaService;
let base: string;
let a: Tenant;
let b: Tenant;
let historical: string;
beforeAll(async () => {
  process.env.DATABASE_URL = process.env.INT_RUNTIME_DATABASE_URL;
  process.env.SUPABASE_JWT_SCHEME = 'hs256';
  process.env.SUPABASE_JWT_SECRET = JWT_SECRET;
  process.env.STORAGE_SWEEP_INTERVAL_SECONDS = '0';
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../../src/app.module');
  const { configureApp } = await import('../../src/app-setup');
  const { JsonLogger } = await import('../../src/observability/json-logger');
  const { RuntimeLimits } = await import('../../src/common/runtime-limits');
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  const quiet = Object.assign(new JsonLogger(), { event: () => undefined });
  configureApp(app, quiet, { requestLogging: false, runtimeLimits: app.get(RuntimeLimits) });
  await app.listen(0, '127.0.0.1');
  base = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
  const [{ user }] = await app.get(PrismaService).$queryRaw<{ user: string }[]>`SELECT current_user AS "user"`;
  if (user !== 'tonyai_runtime') throw new Error(`the application under test connects as ${user}, not tonyai_runtime`);
  owner = connectOwner(2);
  a = await createTenant();
  b = await createTenant();
  const site = await owner.location.create({ data: { subsidiaryId: a.subsidiaryId, name: 'Archive site', geographyCode: 'UK' } });
  historical = (await createBoundary(owner, a, { locationId: site.id, frozen: true })).boundaryId;
}, 60000);
afterAll(async () => { await a?.cleanup(); await b?.cleanup(); await owner?.$disconnect(); await app?.close(); });

async function tokenFor(userId: string): Promise<string> {
  return new SignJWT({ role: 'authenticated' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(apiTokenIssuer())
    .setSubject(userId)
    .setAudience('authenticated')
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(JWT_SECRET));
}

interface Answer {
  status: number;
  text: string;
  code: string | undefined;
}

async function call(user: RequestUser, method: string, path: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { authorization: `Bearer ${await tokenFor(user.id)}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let code: string | undefined;
  try {
    code = (JSON.parse(text) as { code?: string }).code;
  } catch {
    code = undefined;
  }
  return { status: res.status, text, code };
}


it('keeps historical versions readable by their tenant after cutover', async () => {
  expect((await call(a.users.auditor, 'GET', '/inventory-boundaries/' + historical)).status).toBe(200);
  expect((await call(b.users.masterkey, 'GET', '/inventory-boundaries/' + historical)).status).toBe(404);
});

it('retires each version writer without changing history, declaration or audit', async () => {
  const path = '/inventory-boundaries/' + historical;
  const subsidiary = path + '/subsidiaries/' + a.subsidiaryId;
  const before = await owner.inventoryBoundary.findUniqueOrThrow({ where: { id: historical } });
  const audits = () => owner.auditLog.count({ where: { organisationId: a.organisationId } });
  const count = await audits();
  for (const [method, url] of [['POST', '/inventory-boundaries'], ['PUT', subsidiary], ['DELETE', subsidiary], ['POST', path + '/confirm'], ['DELETE', path]]) {
    expect((await call(a.users.masterkey, method, url)).status).toBe(410);
    expect((await call(a.users.auditor, method, url)).status).toBe(403);
  }
  expect(await owner.inventoryBoundary.findUniqueOrThrow({ where: { id: historical } })).toEqual(before);
  expect(await owner.boundaryDeclaration.count({ where: { organisationId: a.organisationId } })).toBe(0);
  expect(await audits()).toBe(count);
});

it('authorizes current cells by assigned company and obscures a foreign company', async () => {
  const url = '/boundary-declarations/2026/cells';
  const cell = { subsidiaryId: a.subsidiaryId, locationId: null, applicability: 'included', category: 'Electricity' };
  expect((await call(a.users.auditor, 'PUT', url, cell)).status).toBe(403);
  expect((await call(a.users.standardUser, 'PUT', url, cell)).status).toBe(403);
  expect((await call(a.users.superAdmin, 'PUT', url, { ...cell, subsidiaryId: b.subsidiaryId })).status).toBe(404);
  expect((await call(a.users.superAdmin, 'PUT', url, cell)).status).toBe(200);
  expect(JSON.parse((await call(b.users.masterkey, 'GET', '/boundary-declarations/2026')).text).cells).toEqual([]);
});
