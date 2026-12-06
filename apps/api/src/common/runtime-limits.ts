import { REPORTING_CONTEXT_API_PATHS } from '@tonyai/shared-types';
import { HttpException, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { errorBody } from './api-error';
import { readRuntimeConfig, type RuntimeConfig } from './runtime-config';

export class CapacityError extends HttpException {
  constructor(readonly retryAfter = 1) {
    super(errorBody('rate_limited', 'Request capacity is exhausted. Try again later.'), 429);
  }
}

const EXPORT_PATHS = new Set([
  ...['pdf', 'excel', 'csv'].map((format) => `/api/v1/reports/${format}`),
  ...[REPORTING_CONTEXT_API_PATHS.pdf, REPORTING_CONTEXT_API_PATHS.excel, REPORTING_CONTEXT_API_PATHS.csv]
    .map((path) => `/api/v1${path}`),
]);

/** LP3-04 PR C (V7): a capture reads up to the report limits in one snapshot,
 * and one retained dataset is served whole (up to `REPORT_MAX_BYTES`) — both
 * take the report exports' quota and their one-at-a-time lease. The list is
 * an ordinary read. */
const REPORT_DATASETS_ROUTE = '/api/v1/report-datasets';
const REPORT_DATASET_ROUTE = /^\/api\/v1\/report-datasets\/[^/]+$/;
/** LP3-04 PR D: an issuance renders a PDF on the one Chromium and stores it;
 * a download re-hashes up to `REPORT_MAX_BYTES` — both take the exports'
 * quota and lease. The list and one issuance's metadata are ordinary reads. */
const REPORT_ISSUANCES_ROUTE = '/api/v1/report-issuances';
const REPORT_ISSUANCE_PDF_ROUTE = /^\/api\/v1\/report-issuances\/[^/]+\/(?:pdf|xlsx|csv)$/;
/** LP4-03: the issued workbook and CSV re-read and re-verify the retained
 * dataset (up to `REPORT_MAX_BYTES`) and write it out, as the PDF download
 * re-hashes its bytes — the exports' quota and lease (above); the issuance
 * preview re-reads and verifies the dataset as an issue does. */
const REPORT_ISSUANCE_PREVIEW_ROUTE = /^\/api\/v1\/report-datasets\/[^/]+\/issuance-preview$/;
/** A POST that only reads: Data Entry's debounced live preview looks up a
 * factor and stores nothing, so it is admitted as a read — the READ quota and
 * no mutation permit. With one, it held the user's single permit
 * (`MUTATION_USER_CONCURRENCY`), and a Save or Submit pressed while it ran was
 * refused 429; it also held one of the API-wide permits every write needs. */
const READ_ONLY_POSTS = new Set(['/api/v1/calculations/preview']);
/** phase3 D9: the bulk upload's values and preview steps re-read the stored file and store nothing. */
const READ_ONLY_POST_ROUTES = [/^\/api\/v1\/bulk-uploads\/[^/]+\/(values|preview)$/];

/** LP4-03: a live report's preview (`GET /reports/meta`, `/reports/context/meta`)
 * reads its counts, Scope 1/2 rows, Scope 3 disclosure and the boundary's
 * coverage in one interactive snapshot — a READ (the preview fires on every
 * selection change) that holds a pool connection for the whole read, so it
 * takes a permit of its own (`runtime-request.ts`): one per user, apart from
 * the exports' lease. */
const REPORT_PREVIEW_PATHS = new Set([
  '/api/v1/reports/meta',
  `/api/v1${REPORTING_CONTEXT_API_PATHS.meta}`,
]);
export const isReportPreview = (method: string, path: string): boolean =>
  ['GET', 'HEAD'].includes(method) && REPORT_PREVIEW_PATHS.has(path.split('?')[0].toLowerCase().replace(/\/+$/, ''));

/**
 * The bulk upload's file step (phase3 D9, the only step that carries a file):
 * it reads a workbook of up to `FUEL_UPLOAD_MAX_SIZE_BYTES`
 * (= `BULK_FILE_MAX_SIZE_BYTES`), so it takes the import group's per-user
 * quota and its concurrency permit, under a body cap of its own. The provider
 * fuel file routes that shared it were retired (phase3 task 9.8).
 */
export const FUEL_UPLOAD_ROUTES: ReadonlySet<string> = new Set([
  '/api/v1/bulk-uploads',
]);
export const isFuelUpload = (method: string, path: string): boolean =>
  method === 'POST' && FUEL_UPLOAD_ROUTES.has(path.split('?')[0].toLowerCase().replace(/\/+$/, ''));

/**
 * phase3 D9 (architect review P1; measured in task 11.1): every later step of
 * a bulk upload re-reads the stored draft — a download of up to
 * `BULK_FILE_MAX_SIZE_BYTES` and a parse (an `.xlsx` unpacked to 128 MiB, an
 * `.xls` child capped at 384 MB) for up to 30 s — although only the file step
 * is in the import group. A 29.6 MB, 44,902 × 57 workbook took the API to
 * 847 MB resident on one step, so two parses side by side would exceed the
 * 1 GiB container. These routes keep their own quota group (READ for the steps
 * that store nothing, WRITE for the send and the sheet change) and share the
 * file step's import permit (`IMPORT_CONCURRENCY`, 1 by default): one parse
 * per replica, file step included, and one per user; a parallel call is
 * refused 429 instead of exhausting the container's memory.
 *
 * A HEAD is a GET here (owner review 2, P1): Express runs a route's GET
 * handler for a HEAD when no HEAD handler is registered, and none is, so a
 * HEAD on a parsing route parses the stored file as its GET does.
 */
export const BULK_READ_USER_CONCURRENCY = 1;
const BULK_FILE_READ_ROUTES: ReadonlyArray<readonly [string, RegExp]> = [
  ['GET', /^\/api\/v1\/bulk-uploads\/[^/]+(?:\/columns)?$/],
  ['PATCH', /^\/api\/v1\/bulk-uploads\/[^/]+$/],
  ['POST', /^\/api\/v1\/bulk-uploads\/[^/]+\/(?:values|preview|send)$/],
];
/** Does this request re-read a stored bulk upload's file — normalised as `routeGroup` normalises? */
export const isBulkFileRead = (method: string, path: string): boolean => {
  const route = path.split('?')[0].toLowerCase().replace(/\/+$/, '');
  const as = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  return BULK_FILE_READ_ROUTES.some(([m, r]) => m === as && r.test(route));
};

export type RouteGroup = 'READ' | 'WRITE' | 'IMPORT' | 'EXPORT' | 'SUBMIT';
export const routeGroup = (method: string, path: string): RouteGroup => {
  const route = path.split('?')[0].toLowerCase().replace(/\/+$/, '');
  if (method === 'POST' && route === '/api/v1/bulk-upload/activity-records') return 'IMPORT';
  if (method === 'POST' && FUEL_UPLOAD_ROUTES.has(route)) return 'IMPORT';
  if (method === 'POST' && (route === '/api/v1/activity-records/bulk-submit'
    || /^\/api\/v1\/import-batches\/[^/]+\/submit$/.test(route))) return 'SUBMIT';
  if (['GET', 'HEAD'].includes(method) && EXPORT_PATHS.has(route)) return 'EXPORT';
  if (['GET', 'HEAD'].includes(method) && /^\/api\/v1\/fuel-batches\/[^/]+\/package-rows\.xlsx$/.test(route)) return 'EXPORT';
  if (method === 'POST' && route === REPORT_DATASETS_ROUTE) return 'EXPORT';
  if (['GET', 'HEAD'].includes(method) && REPORT_DATASET_ROUTE.test(route)) return 'EXPORT';
  if (method === 'POST' && route === REPORT_ISSUANCES_ROUTE) return 'EXPORT';
  if (['GET', 'HEAD'].includes(method) && REPORT_ISSUANCE_PDF_ROUTE.test(route)) return 'EXPORT';
  if (['GET', 'HEAD'].includes(method) && REPORT_ISSUANCE_PREVIEW_ROUTE.test(route)) return 'EXPORT';
  if (method === 'POST' && (READ_ONLY_POSTS.has(route) || READ_ONLY_POST_ROUTES.some((r) => r.test(route)))) return 'READ';
  return ['GET', 'HEAD', 'OPTIONS'].includes(method) ? 'READ' : 'WRITE';
};

/**
 * LP3-04's whole-subsidiary PUT (E1; write-path contract follow-up (4)): one
 * subsidiary's declaration is one body, so its cap is its own — 1 MB, which
 * holds the DTOs' limits (500 sites, 2,000 sources) at ordinary lengths —
 * set here in code, never by an environment value (owner, 2026-10-15). Only
 * `masterkey` writes there, but a JSON body is read and parsed before
 * authentication — so any client can make the API parse up to this much on
 * this one path, bounded by the per-IP in-flight and rate quotas (multipart
 * alone waits for authentication). Every other route keeps `BODY_MAX_BYTES`.
 */
export const INVENTORY_DECLARATION_BODY_MAX_BYTES = 1_048_576;
const INVENTORY_DECLARATION_ROUTE = /^\/api\/v1\/inventory-boundaries\/[^/]+\/subsidiaries\/[^/]+$/;

/** Is this LP3-04's declaration PUT — normalised as `routeGroup` normalises? */
export const isInventoryDeclarationPut = (method: string, path: string): boolean =>
  method === 'PUT' && INVENTORY_DECLARATION_ROUTE.test(path.split('?')[0].toLowerCase().replace(/\/+$/, ''));

/**
 * The web's CSP violation reports (`pre-g5-security-hardening`): public, so
 * any client can post here. Its body cap, media types and per-IP quota are set
 * here in code, never by an environment value, like the declaration's cap: a
 * report is a few hundred bytes, and a browser sends a handful per page.
 */
export const CSP_REPORT_ROUTE = '/api/v1/security/csp-reports';
export const CSP_REPORT_BODY_MAX_BYTES = 16_384;
export const CSP_REPORT_PER_IP_PER_MINUTE = 30;
/** `report-uri` posts `application/csp-report`, the Reporting API `application/reports+json`. */
export const CSP_REPORT_MEDIA_TYPES: readonly string[] = ['application/csp-report', 'application/reports+json', 'application/json'];

/** Is this a post to the CSP report receiver — normalised as `routeGroup` normalises? */
export const isCspReportPost = (method: string, path: string): boolean =>
  method === 'POST' && path.split('?')[0].toLowerCase().replace(/\/+$/, '') === CSP_REPORT_ROUTE;

/**
 * phase3 D9 (owner review P2; owner review 2, P2): a bulk upload's values,
 * preview and send steps carry every choice the screen holds in one JSON body —
 * up to `BULK_FILE_MAX_ROWS` (60,000) answers of each of three kinds (entity,
 * product and usage; the DTO's `ArrayMaxSize` on each), since a file of that
 * many rows can ask that many distinct values in each column. A few thousand
 * already passed the global 100 KiB, and three kinds of short distinct values
 * over 60,000 rows measured 10,020,047 bytes, past a cap sized for one kind.
 * The cap is set here in code, never by an environment value:
 *
 *   3 kinds × 60,000 answers × 128 bytes = 23,040,000 bytes
 *   + the column choice and file values (a few hundred bytes), 64 KiB = 65,536
 *   = 23,105,536 ≤ 24 MiB = 25,165,824
 *
 * 128 bytes holds an entity answer — 80 bytes of JSON framing and entity id,
 * `{"key":"","answer":"entity","entityKey":"<36>"},` — with a 48-byte key; a
 * product answer (at most 37 bytes, `{"key":"","answer":"marine_gas_oil"},`)
 * or a usage answer (30, `{"key":"","usage":"off_road"},`) with a longer one.
 * Keys may reach `BULK_KEY_MAX` (512) code points: a file whose every row asks
 * keys far past 48 bytes in all three columns is past this cap and is answered
 * 413, as any body over its cap is (an open question: answers held on the
 * draft, sent incrementally). The bearer is verified before a byte of the body
 * is read (`runtime-http.ts`), so only a signed-in caller makes the API read
 * this much; that caller then takes a body permit of its own and one of the
 * replica's (`BULK_CHOICES_BODY_USER_CONCURRENCY`, 1, and
 * `BULK_CHOICES_BODY_CONCURRENCY`, 2, in `runtime-config.ts`), so a replica
 * buffers at most 2 × 24 MiB of these bodies and a person one — past either it
 * is 429 before the body is read (phase3-follow-ups-group-a, D4). The
 * stored-file parse that follows takes the replica's one parse permit
 * (`isBulkFileRead`).
 * Every other bulk route keeps `BODY_MAX_BYTES`.
 */
export const BULK_CHOICES_BODY_MAX_BYTES = 24 * 1024 * 1024;
const BULK_CHOICES_ROUTE = /^\/api\/v1\/bulk-uploads\/[^/]+\/(?:values|preview|send)$/;

/** Is this a bulk upload's values, preview or send POST — normalised as `routeGroup` normalises? */
export const isBulkChoicesPost = (method: string, path: string): boolean =>
  method === 'POST' && BULK_CHOICES_ROUTE.test(path.split('?')[0].toLowerCase().replace(/\/+$/, ''));

/**
 * Phase 3 round 2 (PR2 review): `PUT /users/:id/access` carries the person's
 * whole company set, `access`, and the rows the edit was based on,
 * `expectedAccess` — each at most 500 rows (the DTO's `ArrayMaxSize`), each
 * row naming up to `CATEGORIES.length` (13) categories. 200 companies with
 * every category in both lists measured 109,631 bytes, past the global
 * 100 KiB. The cap is set here in code, never by an environment value, from
 * the contract's maximum as JSON writes it — a row of either list at its
 * longest is 354 bytes with its comma (36-byte id, `standard_user`, and
 * 13 categories each as long as the longest name, `Mobile Combustion`, since
 * the DTO caps the count and not repeats):
 *
 *   2 lists × 500 rows × 354 bytes = 354,000
 *   + the object's framing (`{"access":[],"expectedAccess":[]}`), 31 bytes
 *   = 354,031 ≤ 512 KiB = 524,288
 *
 * leaving about 165 KiB for whitespace. A JSON body is read and parsed before
 * authentication, as on the declaration PUT, bounded by the per-IP quotas.
 */
export const USER_ACCESS_BODY_MAX_BYTES = 524_288;
const USER_ACCESS_ROUTE = /^\/api\/v1\/users\/[^/]+\/access$/;

/** Is this a person's access PUT — normalised as `routeGroup` normalises? */
export const isUserAccessPut = (method: string, path: string): boolean =>
  method === 'PUT' && USER_ACCESS_ROUTE.test(path.split('?')[0].toLowerCase().replace(/\/+$/, ''));

/** A non-multipart body's cap on this route. */
export const jsonBodyLimit = (method: string, path: string, global: number): number =>
  isInventoryDeclarationPut(method, path) ? INVENTORY_DECLARATION_BODY_MAX_BYTES
    : isUserAccessPut(method, path) ? USER_ACCESS_BODY_MAX_BYTES
    : isBulkChoicesPost(method, path) ? BULK_CHOICES_BODY_MAX_BYTES
      : isCspReportPost(method, path) ? CSP_REPORT_BODY_MAX_BYTES
        : global;

@Injectable()
export class RuntimeLimits implements OnApplicationShutdown {
  stopping = false;
  readonly config: RuntimeConfig;
  private readonly rates = new ThrottlerStorageService();
  private readonly active = new Map<string, number>();
  constructor() { this.config = readRuntimeConfig(); }

  async quota(key: string, limit: number): Promise<void> {
    // The public storage accessor is used only for admission, never to mutate
    // library counters/timers. A full map cannot evict a still-limited caller.
    if (!this.rates.storage.has(key) && this.rates.storage.size >= this.config.RATE_MAX_KEYS) {
      throw new CapacityError(60);
    }
    const result = await this.rates.increment(key, 60_000, limit, 60_000, 'runtime');
    if (result.isBlocked) throw new CapacityError(Math.max(1, result.timeToBlockExpire));
  }

  acquire(key: string, maximum: number): () => void {
    const count = this.active.get(key) ?? 0;
    if (count >= maximum) throw new CapacityError();
    this.active.set(key, count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.active.get(key) ?? 1) - 1;
      if (next) this.active.set(key, next); else this.active.delete(key);
    };
  }

  async settle(): Promise<void> {
    this.stopping = true;
    const until = Date.now() + this.config.SHUTDOWN_GRACE_MS - 5_000;
    while (this.active.size && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  onApplicationShutdown(): void { this.rates.onApplicationShutdown(); }
}
