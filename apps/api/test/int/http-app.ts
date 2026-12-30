import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { SignJWT } from 'jose';
import { PrismaService } from '../../src/prisma/prisma.service';
import { apiTokenIssuer } from './db';

/**
 * The real application on an ephemeral port, as `category-scope.int.spec.ts`
 * boots it: the runtime login, hand-minted HS256 tokens, no request log, no
 * storage sweeper. `env` is set before the modules load (and put back on
 * `close`), for a setting read at boot such as `EVIDENCE_ASSISTANT`.
 */
export interface HttpApp {
  app: INestApplication;
  base: string;
  /** A bearer token of `userId`, for a guard run on its own. */
  token(userId: string): Promise<string>;
  /** A request as `userId`, JSON in and out; `membership` names the selected company membership,
   *  `organisation` the organisation (`X-TonyAI-Organisation`, phase3-round2-foundation). */
  call(userId: string, method: string, path: string, body?: unknown, membership?: string, organisation?: string, extra?: Record<string, string>): Promise<Answer>;
  /** A multipart request as `userId`: `fields` beside one file; `membership` as for `call`. */
  upload(userId: string, path: string, file: { bytes: Buffer; name: string; type: string }, fields?: Record<string, string>, membership?: string): Promise<Answer>;
  close(): Promise<void>;
}

export interface Answer {
  status: number;
  text: string;
  /** The parsed body (null when it is not JSON), shaped by each spec's assertions. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a reply read field by field in the specs
  json: any;
}

export async function startHttpApp(env: Record<string, string> = {}): Promise<HttpApp> {
  const secret = randomBytes(32).toString('hex');
  const settings: Record<string, string> = {
    DATABASE_URL: process.env.INT_RUNTIME_DATABASE_URL ?? '',
    SUPABASE_JWT_SCHEME: 'hs256',
    SUPABASE_JWT_SECRET: secret,
    STORAGE_SWEEP_INTERVAL_SECONDS: '0',
    ...env,
  };
  const before = Object.fromEntries(Object.keys(settings).map((k) => [k, process.env[k]]));
  Object.assign(process.env, settings);
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../../src/app.module');
  const { configureApp } = await import('../../src/app-setup');
  const { JsonLogger } = await import('../../src/observability/json-logger');
  const { RuntimeLimits } = await import('../../src/common/runtime-limits');
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  const quiet = Object.assign(new JsonLogger(), { event: () => undefined });
  configureApp(app, quiet, { requestLogging: false, runtimeLimits: app.get(RuntimeLimits) });
  await app.listen(0, '127.0.0.1');
  const base = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
  const [{ user }] = await app.get(PrismaService).$queryRaw<{ user: string }[]>`SELECT current_user AS "user"`;
  if (user !== 'tonyai_runtime') throw new Error(`the application under test connects as ${user}, not tonyai_runtime`);

  const token = (userId: string) =>
    new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(apiTokenIssuer())
      .setSubject(userId)
      .setAudience('authenticated')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(secret));
  const answer = async (res: Response): Promise<Answer> => {
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON: `json` stays null.
    }
    return { status: res.status, text, json };
  };

  return {
    app,
    base,
    token,
    async call(userId, method, path, body, membership, organisation, extra = {}) {
      const headers: Record<string, string> = { ...extra, authorization: `Bearer ${await token(userId)}` };
      if (membership) headers['x-tonyai-membership'] = membership;
      if (organisation) headers['x-tonyai-organisation'] = organisation;
      if (body !== undefined) headers['content-type'] = 'application/json';
      return answer(await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
    },
    async upload(userId, path, file, fields = {}, membership) {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
      const headers: Record<string, string> = { authorization: `Bearer ${await token(userId)}` };
      if (membership) headers['x-tonyai-membership'] = membership;
      return answer(await fetch(`${base}${path}`, { method: 'POST', headers, body: form }));
    },
    async close() {
      await app.close();
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
