import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Body, type CallHandler, Controller, ForbiddenException, Get, Module, Post, Put, UploadedFile, UseInterceptors } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FileInterceptor, type NestExpressApplication } from '@nestjs/platform-express';
import { tap } from 'rxjs';
import { configureApp } from '../app-setup';
import { AccessChangedError } from '../auth/access-errors';
import { ScopeStandsInterceptor } from '../auth/scope-stands.interceptor';
import { JsonLogger } from '../observability/json-logger';
import { BULK_FILE_MAX_ROWS } from '@tonyai/shared-types';
import { BULK_CHOICES_BODY_MAX_BYTES, RuntimeLimits } from './runtime-limits';
import { connect } from 'node:net';
import { IMPORT_MULTIPART_LIMITS, EVIDENCE_MULTIPART_LIMITS, SHARED_EVIDENCE_MULTIPART_LIMITS, LOGO_MULTIPART_LIMITS } from './multipart-limits';
import { RuntimeAuthGuard, RuntimeUploadWorkInterceptor } from './runtime-request';

/** Slow bearer verifications begun (the stub's `slow-` tokens). */
const slowVerifications = { started: 0 };

/** A gate the probe's parse waits on, so a test can hold one parse open. */
const bulkParse = {
  entered: 0,
  open: Promise.resolve() as Promise<void>,
  wait() { this.entered += 1; return this.open; },
};

@Controller()
class HttpProbe {
  @Post('json') json(@Body() body: unknown) { return body; }
  @Put('inventory-boundaries/:id/subsidiaries/:subsidiaryId') declaration(@Body() body: unknown) {
    return { bytes: JSON.stringify(body).length };
  }
  @Post('inventory-boundaries') boundary(@Body() body: unknown) { return body; }
  @Post('bulk-uploads/:id/:step') bulkStep(@Body() body: unknown) { return { bytes: JSON.stringify(body).length }; }
  @Get('read') read() { return { ok: true }; }
  /** Stands in for a bulk step that parses the stored file: holds its permit until released. */
  @Get('bulk-uploads/:id/columns') async bulkColumns() { await bulkParse.wait(); return { ok: true }; }
  @Get('pool') pool() { throw Object.assign(new Error('pool full'), { code: 'P2024' }); }
  @Post('pool') mutationPool() { throw Object.assign(new Error('uncertain outcome'), { code: 'P2024' }); }
  @Get('snapshot') snapshot() { throw Object.assign(new Error('Unable to start a transaction in the given time.'), { code: 'P2028' }); }
  @Post('snapshot') mutationSnapshot() { throw Object.assign(new Error('Transaction already closed'), { code: 'P2028' }); }
  @Get('reports/pdf') pdf() { return { ok: true }; }
  @Post('bulk-upload/activity-records')
  @UseInterceptors(FileInterceptor('file', { limits: IMPORT_MULTIPART_LIMITS }), RuntimeUploadWorkInterceptor)
  upload(@UploadedFile() file: Express.Multer.File) { return { bytes: file.buffer.length }; }
  @Post('activity-records/probe/evidence')
  @UseInterceptors(FileInterceptor('file', { limits: EVIDENCE_MULTIPART_LIMITS }), RuntimeUploadWorkInterceptor)
  evidence(@UploadedFile() file: Express.Multer.File) { return { bytes: file.buffer.length }; }
  @Post('evidence')
  @UseInterceptors(FileInterceptor('file', { limits: SHARED_EVIDENCE_MULTIPART_LIMITS }), RuntimeUploadWorkInterceptor)
  sharedEvidence(@UploadedFile() file: Express.Multer.File) { return { bytes: file.buffer.length }; }
  @Put('subsidiaries/:id/logo')
  @UseInterceptors(FileInterceptor('file', { limits: LOGO_MULTIPART_LIMITS }), RuntimeUploadWorkInterceptor)
  logo(@UploadedFile() file: Express.Multer.File) { return { bytes: file.buffer.length }; }
}
/** What the scope check meets: the permits held and the lines logged when it runs, and its refusal. */
const scopeCheck = { seen: null as (() => void) | null };
@Module({ controllers: [HttpProbe], providers: [{ provide: ScopeStandsInterceptor, useValue: {
  intercept: (_context: unknown, next: CallHandler) => next.handle().pipe(tap(() => scopeCheck.seen?.())),
} }] })
class ProbeModule {}

const apps: NestExpressApplication[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((a) => a.close())); vi.unstubAllEnvs(); });
const boot = async (env: NodeJS.ProcessEnv = {}, requestLogging = false) => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const app = await NestFactory.create<NestExpressApplication>(ProbeModule, { logger: false });
  apps.push(app);
  const limits = new RuntimeLimits();
  const logger = { event: vi.fn() };
  configureApp(app, logger as unknown as JsonLogger, {
    requestLogging,
    runtimeLimits: limits,
    // The bulk choice routes check the bearer before reading the body: a test token.
    // Asynchronous, as jose's verification is: the body must wait for it.
    // It returns the token's subject: `valid-token` is `verified-user`'s, `token-<sub>` is <sub>'s.
    verifyBearer: async (token) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (token === 'valid-token') return 'verified-user';
      // A slow verification (a JWKS fetch): the caller may be gone when it answers.
      if (token.startsWith('slow-')) {
        slowVerifications.started += 1;
        await new Promise((resolve) => setTimeout(resolve, 300));
        return token.slice('slow-'.length);
      }
      if (token.startsWith('token-')) return token.slice('token-'.length);
      throw new Error('bad token');
    },
  });
  app.useGlobalGuards(new RuntimeAuthGuard({ canActivate: async (ctx) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = ctx.switchToHttp().getRequest().headers['x-test-user'] ?? 'verified-user';
    // A valid token of a disabled account: the guard refuses it, as AuthGuard does.
    if (id === 'disabled') throw new ForbiddenException('Account disabled');
    ctx.switchToHttp().getRequest().user = { id };
    return true;
  } } as never, limits));
  await app.listen(0, '127.0.0.1');
  return { app, limits, logger, url: await app.getUrl() };
};

describe('real HTTP protections without a database', () => {
  it('confirms a read\'s scope within its capacity permit and before its log line (Codex review round 3, F26)', async () => {
    const { url, limits, logger } = await boot({}, true);
    const at: unknown[] = [];
    scopeCheck.seen = () => { at.push(activePermits(limits).get('http'), logger.event.mock.calls.length); throw new AccessChangedError(); };
    try {
      expect((await fetch(`${url}/api/v1/read`)).status).toBe(409);
    } finally {
      scopeCheck.seen = null;
    }
    expect(at).toEqual([1, 0]);
    // One line, of the refusal: never one of an answer that was not given.
    expect(logger.event.mock.calls.map((call) => JSON.stringify(call).includes('409'))).toEqual([true]);
    await waitFor(() => !activePermits(limits).get('http'));
  });
  it('accepts the exact JSON byte budget; refuses over it, malformed JSON and compression with CORS', async () => {
    const { url } = await boot({ BODY_MAX_BYTES: '16' });
    const post = (body: string, extra = {}) => fetch(`${url}/api/v1/json`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...extra }, body,
    });
    expect((await post('{"x":"12345678"}')).status).toBe(201);
    const big = await post('{"x":"123456789"}');
    expect(big.status).toBe(413);
    expect(((await big.json()) as { code: string }).code).toBe('payload_too_large');
    expect(big.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect((await post('{')).status).toBe(400);
    expect((await post('{}', { 'Content-Encoding': 'gzip' })).status).toBe(415);
    expect((await post('{}', { 'Content-Type': 'application/octet-stream' })).status).toBe(415);
  });
  it('admits the dashboard five-read burst with production IP defaults', async () => {
    const { url } = await boot();
    const responses = await Promise.all(Array.from({ length: 5 }, () => fetch(`${url}/api/v1/read`)));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
  });
  it('holds exactly eight slow bodies per IP by default and refuses the ninth', async () => {
    const { url, limits } = await boot();
    expect(limits.config.HTTP_IP_MAX_INFLIGHT).toBe(8);
    const sockets = Array.from({ length: 8 }, () => connect(Number(new URL(url).port), '127.0.0.1', function () {
      this.write('POST /api/v1/json HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
    }));
    try {
      await waitFor(() => activePermits(limits).get('http-ip:127.0.0.1') === 8);
      const refused = await fetch(`${url}/api/v1/read`);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ code: 'rate_limited' });
    } finally { sockets.forEach((socket) => socket.destroy()); }
    await waitFor(() => activePermits(limits).size === 0);
    expect((await fetch(`${url}/api/v1/read`)).status).toBe(200);
  });
  it('a CORS preflight carries the security headers too (pre-g5-security-hardening, Codex review)', async () => {
    const { url } = await boot();
    const preflight = await fetch(`${url}/api/v1/json`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.status).toBeLessThan(300);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect(preflight.headers.get('cross-origin-resource-policy')).toBe('same-site');
    expect(preflight.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('does not let spoofed forwarding change direct-mode IP quotas; exposes Retry-After', async () => {
    const { url } = await boot({ RATE_IP_PER_MINUTE: '1' });
    const get = (ip: string) => fetch(`${url}/api/v1/reports/pdf`, {
      headers: { 'X-Forwarded-For': ip, Origin: 'http://localhost:3000' },
    });
    expect((await get('1.1.1.1')).status).toBe(200);
    const refused = await get('2.2.2.2');
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { code: string }).code).toBe('rate_limited');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(refused.headers.get('access-control-expose-headers')).toContain('Retry-After');
    expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
    // A refusal too carries the resource policy (pre-g5-security-hardening).
    expect(refused.headers.get('cross-origin-resource-policy')).toBe('same-site');
  });
  it('retains every multipart byte while asynchronous authentication runs', async () => {
    const { url } = await boot();
    const body = new FormData(); body.append('file', new Blob(['retained-bytes']), 'probe.csv');
    const response = await fetch(`${url}/api/v1/bulk-upload/activity-records`, { method: 'POST', body });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ bytes: 14 });
  });
});


const rawRequest = (url: string, request: string): Promise<string> => new Promise((resolve, reject) => {
  const socket = connect(Number(new URL(url).port), '127.0.0.1', () => socket.write(request));
  let data = '';
  socket.setTimeout(3_000, () => socket.destroy(new Error('Test socket did not receive a response')));
  socket.on('data', (chunk) => { data += chunk.toString(); });
  socket.on('end', () => { socket.destroy(); resolve(data); });
  socket.on('error', reject);
});

/** Sends `head`, then `body` in 64 KB writes, and answers what came back:
 * the server may refuse and close mid-upload, which the writer then sees as a
 * reset — an answer already received is the result, not a failure. */
const refusedUpload = (url: string, head: string, body: string): Promise<string> => new Promise((resolve, reject) => {
  let data = '';
  const settle = (error?: Error) => (data.startsWith('HTTP/') ? resolve(data) : reject(error ?? new Error('no response')));
  const socket = connect(Number(new URL(url).port), '127.0.0.1', () => {
    socket.write(head);
    for (let i = 0; i < body.length && !socket.destroyed; i += 65_536) socket.write(body.slice(i, i + 65_536));
  });
  socket.setTimeout(5_000, () => socket.destroy(new Error('Test socket did not receive a response')));
  socket.on('data', (chunk) => { data += chunk.toString(); });
  socket.on('close', () => settle());
  socket.on('error', (error) => { socket.destroy(); settle(error); });
});

describe('transport and parser boundaries', () => {
  it('returns coded 431 for excessive headers and 408 for incomplete headers/body', async () => {
    const { url } = await boot({ HTTP_HEADER_BYTES: '256', HTTP_HEADERS_TIMEOUT_MS: '100', HTTP_BODY_TIMEOUT_MS: '200' });
    const large = await rawRequest(url, `GET /api/v1/reports/pdf HTTP/1.1\r\nHost: localhost\r\nX-Large: ${'x'.repeat(256)}\r\n\r\n`);
    expect(large).toContain('431'); expect(large).toContain('bad_request');
    const headers = await rawRequest(url, 'GET /api/v1/reports/pdf HTTP/1.1\r\nHost: localhost\r\n');
    expect(headers).toContain('408'); expect(headers).toContain('bad_request');
    const body = await rawRequest(url, 'POST /api/v1/json HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{');
    expect(body).toContain('408'); expect(body).toContain('bad_request');
  });
  it('bounds chunked bytes and URL-encoded parameter counts, including exact acceptance', async () => {
    const { url } = await boot({ BODY_MAX_BYTES: '16', BODY_MAX_PARAMETERS: '2' });
    const post = (body: string) => fetch(`${url}/api/v1/json`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    expect((await post('a=1&b=2')).status).toBe(201);
    expect((await post('a=1&b=2&c=3')).status).toBe(413);
    const result = await rawRequest(url, 'POST /api/v1/json HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n11\r\n{"x":"123456789"}\r\n0\r\n\r\n');
    expect(result).toContain('413'); expect(result).toContain('payload_too_large');
  });
  it("admits LP3-04's whole-subsidiary PUT up to its own 1 MB whatever the global cap — and nothing else past the global", async () => {
    const { url } = await boot({ BODY_MAX_BYTES: '16' });
    const MB = 1_048_576;
    const json = (bytes: number) => `{"x":"${'a'.repeat(bytes - 8)}"}`;
    const put = (body: string, type = 'application/json') => fetch(`${url}/api/v1/inventory-boundaries/0b1d/subsidiaries/5b00`, {
      method: 'PUT', headers: { 'Content-Type': type }, body,
    });
    const ok = await put(json(MB));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { bytes: number }).bytes).toBe(MB);
    const head = 'PUT /api/v1/inventory-boundaries/0b1d/subsidiaries/5b00 HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n';
    // A declared length past the cap is refused before a byte is read — so
    // only the headers are sent, and the refusal cannot race the upload.
    const declared = await rawRequest(url, `${head}Content-Length: ${MB + 1}\r\n\r\n{}`);
    expect(declared).toMatch(/^HTTP\/1\.1 413/); expect(declared).toContain('payload_too_large');
    // Chunked, with no length to refuse up front: counted as it arrives, and
    // refused the moment it passes the cap — while the rest is still being sent.
    const chunked = await refusedUpload(url, `${head}Transfer-Encoding: chunked\r\n\r\n${(MB + 1).toString(16)}\r\n`, json(MB + 1));
    expect(chunked).toMatch(/^HTTP\/1\.1 413/); expect(chunked).toContain('payload_too_large');
    // Any other body to it keeps the global cap — a form's parser is the global one.
    expect((await put('x=1234567890123456', 'application/x-www-form-urlencoded')).status).toBe(413);
    // The boundary's other routes, and every other, keep the global cap.
    const create = await fetch(`${url}/api/v1/inventory-boundaries`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json(17) });
    expect(create.status).toBe(413);
    const other = await fetch(`${url}/api/v1/json`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json(17) });
    expect(other.status).toBe(413);
  });
  it("admits a bulk upload's values, preview and send bodies past the global cap, up to their own — and nothing else past the global (owner review P2)", async () => {
    const { url } = await boot({ BODY_MAX_BYTES: '16', RATE_READ_PER_MINUTE: '1000', RATE_WRITE_PER_MINUTE: '1000' });
    const ID = '0b1d0000-0000-4000-8000-000000000001';
    // A file of the published size whose every row is another unit number, each answered.
    const usages = Array.from({ length: BULK_FILE_MAX_ROWS }, (_, i) => ({ key: `DEPOUNIT${String(i).padStart(8, '0')}`, usage: 'off_road' }));
    const body = JSON.stringify({ columns: { plate: 2, quantity: 4, period: 5 }, answers: { usages } });
    expect(Buffer.byteLength(body)).toBeGreaterThan(102_400);
    const post = (path: string, payload = body) => fetch(`${url}/api/v1/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' }, body: payload,
    });
    for (const step of ['values', 'preview', 'send']) {
      const ok = await post(`bulk-uploads/${ID}/${step}`);
      expect(ok.status).toBe(201);
      expect(((await ok.json()) as { bytes: number }).bytes).toBe(body.length);
    }
    // A declared length past the bulk cap is refused before a byte is read.
    const head = `POST /api/v1/bulk-uploads/${ID}/values HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAuthorization: Bearer valid-token\r\n`;
    const declared = await rawRequest(url, `${head}Content-Length: ${BULK_CHOICES_BODY_MAX_BYTES + 1}\r\n\r\n{}`);
    expect(declared).toMatch(/^HTTP\/1\.1 413/);
    // The upload's other steps, and every other route, keep the global cap
    // (a small body past it: a large one refused mid-send resets the socket).
    const past = `{"x":"${'a'.repeat(9)}"}`;
    expect((await post(`bulk-uploads/${ID}/packages`, past)).status).toBe(413);
    expect((await post(`bulk-uploads/${ID}/release`, past)).status).toBe(413);
    expect((await post('json', past)).status).toBe(413);
  });
  it('admits a 60,000-row file\'s entity, product and usage answers in one preview or send body (owner review 2, P2)', async () => {
    const { url } = await boot({ BODY_MAX_BYTES: '16', RATE_READ_PER_MINUTE: '1000', RATE_WRITE_PER_MINUTE: '1000' });
    const ID = '0b1d0000-0000-4000-8000-000000000001';
    const entityKey = '0b1d0000-0000-4000-8000-000000000002';
    const n = (i: number) => String(i).padStart(5, '0');
    // Short, distinct values in all three columns, every row asked (the
    // reviewer's sample: 10,020,047 bytes, past the former 8 MiB).
    const answers = (pad: number) => ({
      entities: Array.from({ length: BULK_FILE_MAX_ROWS }, (_, i) => ({ key: `site ${n(i)}`.padEnd(pad, 'x'), answer: 'entity', entityKey })),
      fuels: Array.from({ length: BULK_FILE_MAX_ROWS }, (_, i) => ({ key: `product ${n(i)}`.padEnd(pad, 'x'), answer: 'marine_gas_oil' })),
      usages: Array.from({ length: BULK_FILE_MAX_ROWS }, (_, i) => ({ key: `UNIT${n(i)}`.padEnd(pad, 'x'), usage: 'off_road' })),
    });
    const columns = { entity: 1, plate: 2, fuel: 3, quantity: 4, period: 5 };
    const post = (step: string, payload: string) => fetch(`${url}/api/v1/bulk-uploads/${ID}/${step}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' }, body: payload,
    });
    const short = JSON.stringify({ columns, answers: answers(0) });
    expect(Buffer.byteLength(short)).toBeGreaterThan(8 * 1024 * 1024);
    for (const step of ['preview', 'send']) {
      const ok = await post(step, short);
      expect(ok.status).toBe(201);
      expect(((await ok.json()) as { bytes: number }).bytes).toBe(short.length);
    }
    // The bound the cap is sized for: every answer's key at 48 bytes, the entity
    // answer's 128 bytes of JSON (the others are shorter) — still admitted.
    const bounded = JSON.stringify({ columns, answers: answers(48) });
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(3 * BULK_FILE_MAX_ROWS * 128 + 65_536);
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(BULK_CHOICES_BODY_MAX_BYTES);
    expect((await post('send', bounded)).status).toBe(201);
  }, 30_000);
  it('runs the GET handler for a HEAD (Express), so a HEAD on a parsing bulk route holds the one parse permit (owner review 2, P1)', async () => {
    const { url } = await boot({ RATE_READ_PER_MINUTE: '1000' });
    const ID = '0b1d0000-0000-4000-8000-000000000001';
    let release!: () => void;
    bulkParse.entered = 0;
    bulkParse.open = new Promise<void>((resolve) => { release = resolve; });
    try {
      const head = fetch(`${url}/api/v1/bulk-uploads/${ID}/columns`, { method: 'HEAD', headers: { 'X-Test-User': 'a' } });
      await vi.waitFor(() => expect(bulkParse.entered).toBe(1));
      // The HEAD is inside the GET handler, parsing: another user's GET is
      // refused, never a second parse beside it.
      let answered = false;
      const get = fetch(`${url}/api/v1/bulk-uploads/${ID}/columns`, { headers: { 'X-Test-User': 'b' } })
        .finally(() => { answered = true; });
      await vi.waitFor(() => expect(answered || bulkParse.entered > 1).toBe(true));
      expect(bulkParse.entered).toBe(1);
      release();
      expect((await get).status).toBe(429);
      expect((await head).status).toBe(200);
    } finally {
      release();
      bulkParse.open = Promise.resolve();
    }
  });
  it('verifies the bearer of a bulk choice route before reading its body: no token or a forged one is 401, never a parse (owner decision 2026-12-01)', async () => {
    const { url } = await boot({ RATE_READ_PER_MINUTE: '1000', RATE_WRITE_PER_MINUTE: '1000' });
    const ID = '0b1d0000-0000-4000-8000-000000000001';
    // Malformed JSON: parsed, it would be a 400 — refused first, it is a 401.
    const send = (headers: Record<string, string>) => fetch(`${url}/api/v1/bulk-uploads/${ID}/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{"not json',
    });
    for (const headers of [{}, { Authorization: 'Bearer forged' }, { Authorization: 'Basic abc' }] as Record<string, string>[]) {
      const res = await send(headers);
      expect(res.status).toBe(401);
    }
    // A verified bearer reaches the parser: the malformed body is its 400.
    expect((await send({ Authorization: 'Bearer valid-token' })).status).toBe(400);
    // A declared length past the bulk cap, unauthenticated, is still refused 401 before any read.
    const head = `POST /api/v1/bulk-uploads/${ID}/values HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n`;
    expect(await rawRequest(url, `${head}Content-Length: ${BULK_CHOICES_BODY_MAX_BYTES - 1}\r\n\r\n{}`)).toMatch(/^HTTP\/1\.1 401/);
    // Other routes are unchanged: the guard decides there.
    expect((await fetch(`${url}/api/v1/json`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(201);
  });

  // phase3-follow-ups-group-a, item 24 (design D4): a choice body is read for
  // one request per person and two per replica, decided before it is read.
  describe('choice-body permits', () => {
    const ID = '0b1d0000-0000-4000-8000-000000000001';
    const quotas = { RATE_READ_PER_MINUTE: '1000', RATE_WRITE_PER_MINUTE: '1000', RATE_IP_PER_MINUTE: '1000' };
    /** A choice POST whose body stops after its first byte: its sender is still sending. */
    const midBody = (url: string, sub: string) => connect(Number(new URL(url).port), '127.0.0.1', function () {
      this.write(`POST /api/v1/bulk-uploads/${ID}/values HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAuthorization: Bearer token-${sub}\r\nX-Test-User: ${sub}\r\nContent-Length: 1000\r\n\r\n{`);
    });
    /** Until `n` requests are admitted and their bearers checked (20 ms in the stub): their bodies are being read. */
    const arriving = async (limits: RuntimeLimits, n: number) => {
      await waitFor(() => activePermits(limits).get('http-ip:127.0.0.1') === n);
      await new Promise((r) => setTimeout(r, 150));
    };
    const send = (url: string, sub: string, step = 'preview') => fetch(`${url}/api/v1/bulk-uploads/${ID}/${step}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer token-${sub}`, 'X-Test-User': sub }, body: '{"columns":{}}',
    });

    it('the same person while the first body is still arriving: 429 with Retry-After, the second body never read', async () => {
      const { url, limits } = await boot(quotas);
      const first = midBody(url, 'alice');
      try {
        await arriving(limits, 1);
        const second = await send(url, 'alice');
        expect(second.status).toBe(429);
        expect(second.headers.get('retry-after')).toBe('1');
        expect(await second.json()).toMatchObject({ code: 'rate_limited' });
        expect(activePermits(limits).get('bulk-body:alice')).toBe(1);
        // Another person is read meanwhile.
        expect((await send(url, 'bob')).status).toBe(201);
      } finally { first.destroy(); }
    });

    it('a third person while two bodies are arriving on the replica: 429, never read', async () => {
      const { url, limits } = await boot(quotas);
      const sockets = [midBody(url, 'alice'), midBody(url, 'bob')];
      try {
        await arriving(limits, 2);
        const third = await send(url, 'carol');
        expect(third.status).toBe(429);
        expect(third.headers.get('retry-after')).toBe('1');
        expect(activePermits(limits).get('bulk-body')).toBe(2);
        expect(activePermits(limits).has('bulk-body:carol')).toBe(false);
      } finally { sockets.forEach((socket) => socket.destroy()); }
    });

    it('a request cut off mid-body frees both permits: the same person is then read normally, one step after another', async () => {
      const { url, limits } = await boot(quotas);
      const first = midBody(url, 'alice');
      try {
        await arriving(limits, 1);
        expect(activePermits(limits).get('bulk-body:alice')).toBe(1);
      } finally { first.destroy(); }
      await waitFor(() => activePermits(limits).size === 0);
      for (const step of ['values', 'preview', 'send']) expect((await send(url, 'alice', step)).status).toBe(201);
      await waitFor(() => activePermits(limits).size === 0);
    });

    it('a caller gone while its bearer is still being verified takes no permit, so nothing leaks (security review F3)', async () => {
      const { url, limits } = await boot(quotas);
      const gone = connect(Number(new URL(url).port), '127.0.0.1', function () {
        this.write(`POST /api/v1/bulk-uploads/${ID}/values HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAuthorization: Bearer slow-alice\r\nX-Test-User: alice\r\nContent-Length: 1000\r\n\r\n{`);
      });
      slowVerifications.started = 0;
      await waitFor(() => slowVerifications.started === 1);
      gone.destroy();
      // Past the verification's answer: neither body permit was taken for a request no one waits on.
      await new Promise((r) => setTimeout(r, 450));
      expect(activePermits(limits).size).toBe(0);
      expect((await send(url, 'alice')).status).toBe(201);
    });

    it('a request the guard refuses later (a disabled account) frees both permits', async () => {
      const { url, limits } = await boot(quotas);
      for (let i = 0; i < 3; i++) {
        const refused = await send(url, 'disabled');
        expect(refused.status).toBe(403);
        await waitFor(() => activePermits(limits).size === 0);
      }
      // Neither permit was kept: two people are read at once afterwards.
      const sockets = [midBody(url, 'alice'), midBody(url, 'bob')];
      try {
        await arriving(limits, 2);
        expect(activePermits(limits).get('bulk-body')).toBe(2);
      } finally { sockets.forEach((socket) => socket.destroy()); }
    });
  });
  it.each([
    ['bulk-upload/activity-records', 2 * 1024 * 1024, 4, 16_384],
    ['activity-records/probe/evidence', 10 * 1024 * 1024, 4, 16_384],
    ['evidence', 10 * 1024 * 1024, 2, 65_536],
  ])('uses inclusive real Multer ceilings on %s', async (path, bytes, fields, fieldBytes) => {
    const { url } = await boot({ RATE_IMPORT_PER_MINUTE: '30' });
    const upload = (size: number, count = 0, length = 1, files = 1) => {
      const form = new FormData();
      for (let i = 0; i < files; i++) form.append('file', new Blob([new Uint8Array(size)]), 'probe.csv');
      for (let i = 0; i < count; i++) form.append(`f${i}`, 'x'.repeat(length));
      return fetch(`${url}/api/v1/${path}`, { method: 'POST', body: form });
    };
    const at = await upload(bytes); expect(at.status).toBe(201); expect(await at.json()).toEqual({ bytes });
    expect((await upload(bytes + 1)).status).toBe(413);
    expect((await upload(1, fields)).status).toBe(201);
    expect((await upload(1, fields + 1)).status).toBe(400);
    expect((await upload(1, 1, fieldBytes)).status).toBe(201);
    expect((await upload(1, 1, fieldBytes + 1)).status).toBe(400);
    expect((await upload(1, 0, 1, 2)).status).toBe(400);
  });
  it.each([
    { PROXY_MODE: 'azure', AZURE_INGRESS_ONLY: 'true' },
    { PROXY_MODE: 'cidr', TRUSTED_PROXY_CIDRS: '127.0.0.1/32' },
    { PROXY_MODE: 'cidr', TRUSTED_PROXY_CIDRS: '10.0.0.0/8' },
  ])('ignores caller-supplied leftmost forwarding entries under $PROXY_MODE', async (proxy) => {
    const { url } = await boot({ ...proxy, RATE_IP_PER_MINUTE: '1' });
    const get = (spoof: string) => fetch(`${url}/api/v1/reports/pdf`, { headers: { 'X-Forwarded-For': `${spoof}, 198.51.100.7` } });
    expect((await get('1.1.1.1')).status).toBe(200);
    expect((await get('2.2.2.2')).status).toBe(429);
  });
  it('maps post-authentication read pool refusal but preserves uncertain mutation failures', async () => {
    const { url } = await boot();
    const read = await fetch(`${url}/api/v1/pool`);
    expect(read.status).toBe(429); expect(read.headers.get('retry-after')).toBe('1');
    expect(await read.json()).toMatchObject({ code: 'rate_limited' });
    expect((await fetch(`${url}/api/v1/pool`, { method: 'POST' })).status).toBe(500);
    // A read's snapshot that cannot start (LP4-03's live report) is the same refusal; a write's stays uncertain.
    const snapshot = await fetch(`${url}/api/v1/snapshot`);
    expect(snapshot.status).toBe(429); expect(snapshot.headers.get('retry-after')).toBe('1');
    expect((await fetch(`${url}/api/v1/snapshot`, { method: 'POST' })).status).toBe(500);
  });
  it('refuses excess work before parsing and releases the HTTP permit after a response', async () => {
    const { url, limits } = await boot({ HTTP_MAX_INFLIGHT: '1' });
    const release = limits.acquire('http', 1);
    expect((await fetch(`${url}/api/v1/reports/pdf`)).status).toBe(429);
    release();
    expect((await fetch(`${url}/api/v1/reports/pdf`)).status).toBe(200);
    expect((await fetch(`${url}/api/v1/reports/pdf`)).status).toBe(200);
  });
});

const activePermits = (limits: RuntimeLimits) => (limits as unknown as { active: Map<string, number> }).active;
const waitFor = async (predicate: () => boolean) => {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(predicate()).toBe(true);
};
const partialUpload = (url: string, path: string, user: string, body: string, chunked = false) => {
  const socket = connect(Number(new URL(url).port), '127.0.0.1');
  const response = new Promise<string>((resolve, reject) => {
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString(); });
    socket.on('end', () => resolve(data)); socket.on('error', reject);
  });
  socket.on('connect', () => socket.write(`POST /api/v1/${path} HTTP/1.1\r\nHost: localhost\r\nX-Test-User: ${user}\r\nContent-Type: multipart/form-data; boundary=b\r\n${chunked ? 'Transfer-Encoding: chunked' : 'Content-Length: 10000'}\r\n\r\n${chunked ? Buffer.byteLength(body).toString(16) + '\r\n' + body + '\r\n' : body}`));
  return { socket, response };
};
const fileStart = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n';

describe('slow and refused uploads cannot monopolise settled work', () => {
  it.each(['file', 'preamble', 'epilogue'])('releases chunked over-limit %s uploads and admits another user', async (part) => {
    const { url, limits } = await boot();
    const large = 'x'.repeat(2 * 1024 * 1024 + 65537);
    const body = part === 'preamble' ? large : part === 'file' ? fileStart + large : fileStart + 'x\r\n--b--\r\n' + large;
    const { socket, response } = partialUpload(url, 'bulk-upload/activity-records', 'attacker', body, true);
    try {
      expect(await response).toContain('413');
      await waitFor(() => activePermits(limits).size === 0);
      expect((await fetch(`${url}/api/v1/json`, { method: 'POST', headers: { 'X-Test-User': 'victim' } })).status).toBe(201);
      const form = new FormData(); form.append('file', new Blob(['ok']), 'a.csv');
      expect((await fetch(`${url}/api/v1/bulk-upload/activity-records`, { method: 'POST', headers: { 'X-Test-User': 'victim' }, body: form })).status).toBe(201);
    } finally { socket.destroy(); }
  });
  it('settles a body timer refusal without a 500 log and admits the next upload', async () => {
    const { url, limits, logger } = await boot({ HTTP_HEADERS_TIMEOUT_MS: '100', HTTP_BODY_TIMEOUT_MS: '200' });
    const { socket, response } = partialUpload(url, 'bulk-upload/activity-records', 'slow', fileStart + 'x');
    try {
      expect(await response).toContain('408');
      expect(logger.event.mock.calls.some(([level]) => level === 'error')).toBe(false);
      await waitFor(() => activePermits(limits).size === 0);
      const form = new FormData(); form.append('file', new Blob(['ok']), 'a.csv');
      expect((await fetch(`${url}/api/v1/bulk-upload/activity-records`, { method: 'POST', body: form })).status).toBe(201);
    } finally { socket.destroy(); }
  });
  it('holds only bounded upload slots during reception, with one upload per verified user', async () => {
    const { url, limits } = await boot({ UPLOAD_CONCURRENCY: '3' });
    const first = partialUpload(url, 'bulk-upload/activity-records', 'a', fileStart + 'x');
    const second = partialUpload(url, 'evidence', 'b', fileStart + 'x');
    try {
      await waitFor(() => activePermits(limits).has('upload:b'));
      expect(activePermits(limits).has('http')).toBe(false);
      expect(activePermits(limits).has('mutations')).toBe(false);
      expect(activePermits(limits).has('imports')).toBe(false);
      const form = new FormData(); form.append('file', new Blob(['x']), 'a.csv');
      expect((await fetch(`${url}/api/v1/evidence`, { method: 'POST', headers: { 'X-Test-User': 'a' }, body: form })).status).toBe(429);
      expect((await fetch(`${url}/api/v1/json`, { method: 'POST', headers: { 'X-Test-User': 'c' } })).status).toBe(201);
    } finally { first.socket.destroy(); second.socket.destroy(); }
    await waitFor(() => activePermits(limits).size === 0);
  });
  it('caps one IP before global admission while another IP can work', async () => {
    const { url, limits } = await boot({ PROXY_MODE: 'azure', AZURE_INGRESS_ONLY: 'true', HTTP_IP_MAX_INFLIGHT: '2', HTTP_MAX_INFLIGHT: '1' });
    const sockets = [0, 1].map(() => {
      const socket = connect(Number(new URL(url).port), '127.0.0.1', () => socket.write('POST /api/v1/json HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: 203.0.113.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{'));
      return socket;
    });
    try {
      await waitFor(() => activePermits(limits).get('http-ip:203.0.113.1') === 2);
      expect(activePermits(limits).has('http')).toBe(false);
      expect((await fetch(`${url}/api/v1/json`, { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.1' } })).status).toBe(429);
      expect((await fetch(`${url}/api/v1/json`, { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.2' } })).status).toBe(201);
    } finally { sockets.forEach((s) => s.destroy()); }
    await waitFor(() => activePermits(limits).size === 0);
  });
  it("admits a company logo PUT as multipart, and multipart on another PUT or the logo's POST stays 415 (Phase 3, item 08)", async () => {
    const { url } = await boot();
    const form = () => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(64)], { type: 'image/png' }), 'logo.png'); return f; };
    const id = '11111111-1111-4111-8111-111111111111';
    const put = await fetch(`${url}/api/v1/subsidiaries/${id}/logo`, { method: 'PUT', body: form() });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ bytes: 64 });
    // Refused from the headers alone, so only the headers are sent: a body
    // written after the refusal closed the socket would fail the client (EPIPE).
    const statusOf = (method: string, path: string) => new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(url).port), '127.0.0.1', () => socket.write(
        `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 100\r\n\r\n`,
      ));
      socket.once('data', (chunk) => { resolve(chunk.toString().split('\r\n')[0]); socket.destroy(); });
      socket.once('error', reject);
    });
    expect(await statusOf('POST', `/api/v1/subsidiaries/${id}/logo`)).toMatch(/^HTTP\/1\.1 415/);
    expect(await statusOf('PUT', `/api/v1/inventory-boundaries/b/subsidiaries/${id}`)).toMatch(/^HTTP\/1\.1 415/);
  });
  it("refuses a logo body past twice the product limit before Multer reads it", async () => {
    const { url } = await boot();
    // The declared length alone decides: only the headers are sent.
    const status = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(url).port), '127.0.0.1', () => socket.write(
        `PUT /api/v1/subsidiaries/x/logo HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: ${2 * 1024 * 1024 + 70_000}\r\n\r\n`,
      ));
      socket.once('data', (chunk) => { resolve(chunk.toString().split('\r\n')[0]); socket.destroy(); });
      socket.once('error', reject);
    });
    expect(status).toMatch(/^HTTP\/1\.1 413/);
  });
  it('rejects multipart-like media types with 415', async () => {
    const { url } = await boot();
    expect((await fetch(`${url}/api/v1/bulk-upload/activity-records`, { method: 'POST', headers: { 'Content-Type': 'multipart/form-dataX; boundary=b' }, body: 'x' })).status).toBe(415);
  });
});
