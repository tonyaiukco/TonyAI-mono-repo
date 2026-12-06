import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Response, NextFunction } from 'express';
import { STATUS_CODES, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { toErrorBody } from './api-error';
import { tokenVerifier } from '../auth/token-verifier';
import {
  BULK_CHOICES_BODY_MAX_BYTES, CapacityError, CSP_REPORT_BODY_MAX_BYTES, CSP_REPORT_MEDIA_TYPES, CSP_REPORT_PER_IP_PER_MINUTE, INVENTORY_DECLARATION_BODY_MAX_BYTES, isBulkChoicesPost, isCspReportPost,
  isFuelUpload, isInventoryDeclarationPut, isUserAccessPut, jsonBodyLimit, routeGroup, RuntimeLimits, USER_ACCESS_BODY_MAX_BYTES,
} from './runtime-limits';
import { COMPANY_LOGO_MAX_BYTES, FUEL_UPLOAD_MAX_SIZE_BYTES } from '@tonyai/shared-types';
import { type LimitedRequest, RuntimeRequestInterceptor } from './runtime-request';
import { BULK_CHOICES_BODY_CONCURRENCY, BULK_CHOICES_BODY_USER_CONCURRENCY } from './runtime-config';

/** A request's media type, as admission reads it: no parameters, lowercased. */
const mediaOf = (req: LimitedRequest): string => String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

const refuse = (res: Response, status: number, message: string): void => {
  if (res.headersSent || res.destroyed) return;
  res.setHeader('Connection', 'close');
  res.status(status).json(toErrorBody(status, { message }));
};

/**
 * The headers every API response carries, CORS preflights included: the app
 * registers them before CORS, which answers a preflight itself
 * (`pre-g5-security-hardening`, Codex review).
 */
export const setSecurityHeaders = (res: Response): void => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // The web's CORS fetches are unaffected (CORP governs no-cors loads); another
  // site cannot embed an API answer.
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
};

/** Verifies a bearer token and answers its subject; throws when it is not one this API accepts. */
export type BearerCheck = (token: string) => Promise<string>;

const verifiedSubject: BearerCheck = async (token) => {
  const { sub } = await tokenVerifier.verify(token);
  // `sub` is a required claim of the verifier; never key a permit on nothing.
  if (typeof sub !== 'string' || !sub) throw new Error('Token has no subject');
  return sub;
};

export const configureRuntimeHttp = (
  app: NestExpressApplication,
  limits: RuntimeLimits,
  verifyBearer: BearerCheck = verifiedSubject,
): void => {
  const c = limits.config;
  // Express validates the CIDR list when compiling trust; malformed CIDRs fail boot.
  app.set('trust proxy', c.proxyMode === 'cidr' ? c.trustedProxies : c.proxyMode === 'azure' ? 1 : false);
  app.set('query parser', 'simple');
  app.disable('x-powered-by');
  app.use((req: LimitedRequest, res: Response, next: NextFunction) => {
    if (limits.stopping && req.path !== '/api/v1/health') return refuse(res, 503, 'Server is shutting down.');
    // Probe exemptions are exact, read-only, and do not exempt /health/synthetic.
    if (req.method === 'GET' && /^\/api\/v1\/health(?:\/ready)?\/?$/.test(req.path)) return next();
    const releases: Array<() => void> = [];
    const lease = { executing: false, releases, release: () => { for (const release of releases.splice(0)) release(); } };
    req.runtimeLease = lease;
    res.once('close', () => { if (!lease.executing) lease.release(); });
    res.once('finish', () => { if (!lease.executing) lease.release(); });
    void (async () => {
      try {
        // req.ip follows only the explicitly configured trust boundary. Never
        // read the first forwarded address or trust a caller's user identifier.
        const ip = req.ip ?? req.socket.remoteAddress ?? '';
        if (!isIP(ip)) return refuse(res, 400, 'Invalid client address.');
        releases.push(limits.acquire(`http-ip:${ip}`, c.HTTP_IP_MAX_INFLIGHT));
        // A CSP report spends its own per-address quota, before its body is
        // read, and never the address's budget for the application: a noisy
        // page behind an office's one address must not refuse that office's
        // API calls (`pre-g5-security-hardening` reviews).
        if (isCspReportPost(req.method, req.path)) await limits.quota(`csp-report:ip:${ip}`, CSP_REPORT_PER_IP_PER_MINUTE);
        else await limits.quota(`ip:${ip}`, c.RATE_IP_PER_MINUTE);
        if (res.destroyed) return lease.release();
        const group = routeGroup(req.method, req.path);
        const hasBody = Boolean(req.headers['transfer-encoding']) || Number(req.headers['content-length'] ?? 0) > 0;
        const media = mediaOf(req);
        const multipart = media === 'multipart/form-data';
        req.runtimeMultipart = multipart;
        // A company's logo is PUT to its own path (Phase 3, item 08); every
        // other upload is a POST.
        const logoUpload = req.method === 'PUT' && /^\/api\/v1\/subsidiaries\/[^/]+\/logo\/?$/i.test(req.path);
        const uploadRoute = logoUpload || (req.method === 'POST' && (group === 'IMPORT'
          || /^\/api\/v1\/(evidence|activity-records\/[^/]+\/evidence)\/?$/i.test(req.path)));
        if (multipart && !uploadRoute) return refuse(res, 415, 'Multipart is not supported on this route.');
        const cspReport = isCspReportPost(req.method, req.path);
        // The report receiver takes its own media types and nothing else — not
        // even a form, which every other route admits (Codex review).
        if (hasBody && !multipart && (cspReport
          ? !CSP_REPORT_MEDIA_TYPES.includes(media)
          : !['application/json', 'application/x-www-form-urlencoded'].includes(media))) {
          return refuse(res, 415, 'Unsupported request content type.');
        }
        if (multipart) releases.push(limits.acquire('multipart', c.UPLOAD_CONCURRENCY));
        if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
          return refuse(res, 415, 'Compressed request bodies are not supported.');
        }
        const bytesLimit = multipart
          // The logo's Multer cap is twice the product limit, so an oversized
          // file reaches the service and is refused with its own code.
          ? (logoUpload
            ? 2 * COMPANY_LOGO_MAX_BYTES
            : isFuelUpload(req.method, req.path)
              ? FUEL_UPLOAD_MAX_SIZE_BYTES
              : (group === 'IMPORT' ? 2 : 10) * 1024 * 1024) + 65_536
          : jsonBodyLimit(req.method, req.path, c.BODY_MAX_BYTES);
        const length = req.headers['content-length'];
        if (length && (!/^\d+$/.test(length) || Number(length) > bytesLimit)) {
          return refuse(res, 413, 'Request body is too large.');
        }
        const abortBody = (status: number, message: string) => {
          // Finish the refusal before aborting Multer. A paused stream never
          // settles its interceptor and would retain execution permits forever.
          res.once('close', () => { if (!req.destroyed) req.destroy(); });
          refuse(res, status, message);
          req.pause();
        };
        let bytes = 0;
        const onData = (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > bytesLimit) { abortBody(413, 'Request body is too large.'); }
        };
        const timer = setTimeout(() => abortBody(408, 'Request body reception timed out.'), c.HTTP_BODY_TIMEOUT_MS);
        timer.unref();
        const cleanup = () => { clearTimeout(timer); req.off('data', onData); };
        req.once('end', cleanup);
        res.once('close', cleanup);
        // Keep multipart paused until Multer pipes it after authentication.
        // A counting listener alone would otherwise consume the upload early.
        if (multipart) req.pause();
        req.on('data', onData);
        next();
      } catch (error) {
        lease.release();
        if (error instanceof CapacityError) {
          res.setHeader('Retry-After', error.retryAfter);
          refuse(res, 429, 'Request capacity is exhausted. Try again later.');
        } else next(error);
      }
    })();
  });
  // Register explicitly BEFORE Nest's defaults; its adapter recognizes these
  // parsers and does not install a second set on init. LP3-04's declaration
  // PUT is read first, at its own cap (`jsonBodyLimit`, as admitted above);
  // the global parser then finds that body read and passes it by.
  // The CSP report receiver reads its body as text, at its own cap, and parses
  // it itself: a malformed report must still answer 204, never a parser's 400.
  // The bulk choice routes read up to `BULK_CHOICES_BODY_MAX_BYTES`, far past
  // the global cap, and a body is parsed before the guard runs: so their
  // bearer token is verified BEFORE a byte of the body is read (owner
  // decision 2026-12-01, option B). An anonymous or forged caller is refused
  // 401 and never makes the API buffer or parse that body; the guard verifies the
  // token again and resolves the person as on every route.
  // A verified caller then takes the body permits (phase3-follow-ups-group-a,
  // D4): one body per person (`bulk-body:<sub>`) and two per replica
  // (`bulk-body`), before the body is read; past either it is 429 with
  // `Retry-After` and no byte is read. The releases ride the request's lease,
  // so a close, an abort, a guard refusal or completion frees them.
  app.use((req: LimitedRequest, res: Response, next: NextFunction) => {
    if (!isBulkChoicesPost(req.method, req.path)) return next();
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return refuse(res, 401, 'Missing bearer token');
    // Hold the body while the token is checked: the admission counter's
    // 'data' listener would otherwise let it flow past the parser. Express
    // runs the body parser synchronously within `next()`, so its listeners
    // are in place before the stream is resumed.
    req.pause();
    verifyBearer(header.slice('Bearer '.length)).then(
      (sub) => {
        const lease = req.runtimeLease;
        // Gone (or answered) while the token was checked: its lease is already
        // released, and a permit pushed onto it now might never be. Defence in
        // depth: today the body parser's error on the dead request ends the
        // response and the lease's 'finish' listener would free it anyway.
        if (!lease || res.destroyed || res.writableEnded) return lease?.release();
        try {
          lease.releases.push(limits.acquire(`bulk-body:${sub}`, BULK_CHOICES_BODY_USER_CONCURRENCY));
          lease.releases.push(limits.acquire('bulk-body', BULK_CHOICES_BODY_CONCURRENCY));
        } catch (error) {
          lease.release();
          if (!(error instanceof CapacityError)) return next(error);
          res.setHeader('Retry-After', error.retryAfter);
          return refuse(res, 429, 'Request capacity is exhausted. Try again later.');
        }
        next();
        req.resume();
      },
      () => refuse(res, 401, 'Invalid bearer token'),
    );
  });
  app.useBodyParser('text', {
    limit: CSP_REPORT_BODY_MAX_BYTES,
    inflate: false,
    type: (req: LimitedRequest) => isCspReportPost(req.method, req.path) && CSP_REPORT_MEDIA_TYPES.includes(mediaOf(req)),
  });
  app.useBodyParser('json', {
    limit: INVENTORY_DECLARATION_BODY_MAX_BYTES,
    inflate: false,
    type: (req: LimitedRequest) => isInventoryDeclarationPut(req.method, req.path) && mediaOf(req) === 'application/json',
  });
  // A person's access PUT: the whole company set and the rows the edit was
  // based on, at their own cap (`USER_ACCESS_BODY_MAX_BYTES`, as admitted above).
  app.useBodyParser('json', {
    limit: USER_ACCESS_BODY_MAX_BYTES,
    inflate: false,
    type: (req: LimitedRequest) => isUserAccessPut(req.method, req.path) && mediaOf(req) === 'application/json',
  });
  // A bulk upload's values, preview and send: every choice in one body, at
  // their own cap (`BULK_CHOICES_BODY_MAX_BYTES`, as admitted above).
  app.useBodyParser('json', {
    limit: BULK_CHOICES_BODY_MAX_BYTES,
    inflate: false,
    type: (req: LimitedRequest) => isBulkChoicesPost(req.method, req.path) && mediaOf(req) === 'application/json',
  });
  app.useBodyParser('json', { limit: c.BODY_MAX_BYTES, inflate: false });
  app.useBodyParser('urlencoded', { limit: c.BODY_MAX_BYTES, extended: false, parameterLimit: c.BODY_MAX_PARAMETERS, inflate: false });
  app.useGlobalInterceptors(new RuntimeRequestInterceptor());
  const server = app.getHttpServer() as Server;
  Object.defineProperty(server, 'maxHeaderSize', { value: c.HTTP_HEADER_BYTES });
  // Node otherwise checks header deadlines only every 30 seconds.
  Object.defineProperty(server, 'connectionsCheckingInterval', { value: Math.min(1_000, c.HTTP_HEADERS_TIMEOUT_MS) });
  server.headersTimeout = c.HTTP_HEADERS_TIMEOUT_MS;
  server.requestTimeout = c.HTTP_BODY_TIMEOUT_MS;
  server.keepAliveTimeout = c.HTTP_KEEPALIVE_MS;
  server.once('close', () => limits.onApplicationShutdown());
  // Node's parser refuses headers before Express can produce a body. Supply
  // the same code contract for that transport-level rejection.
  const responses = new WeakMap<object, ServerResponse>();
  server.prependListener('request', (req, res) => responses.set(req.socket, res));
  server.on('clientError', (error: Error & { code?: string }, socket) => {
    if (!socket.writable || responses.get(socket)?.headersSent) return socket.destroy();
    const status = error.code === 'HPE_HEADER_OVERFLOW' ? 431 : error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    const body = JSON.stringify(toErrorBody(status, { message: 'Invalid or incomplete HTTP request.' }));
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
};
