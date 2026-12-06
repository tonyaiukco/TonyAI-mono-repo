import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMIT_DEFAULTS, configurePool, readRuntimeConfig } from './runtime-config';
import {
  BULK_CHOICES_BODY_MAX_BYTES, CapacityError, INVENTORY_DECLARATION_BODY_MAX_BYTES, jsonBodyLimit, routeGroup, RuntimeLimits, USER_ACCESS_BODY_MAX_BYTES,
} from './runtime-limits';
import { BULK_FILE_MAX_ROWS, CATEGORIES, MOBILE_COMBUSTION_BULK_USAGES, REPORTING_CONTEXT_API_PATHS } from '@tonyai/shared-types';
import { ReplaceUserAccessDto } from '../users/dto/users.dto';
import { FUEL_ANSWERS } from '../bulk-uploads/dto/bulk-upload.dto';
import { WorkDeadline } from './work-deadline';

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('runtime configuration', () => {
  it.each(Object.keys(LIMIT_DEFAULTS))('validates %s rather than silently coercing it', (key) => {
    for (const value of ['', '0', '-1', '1.5', 'NaN', 'Infinity', '1e2', ' 5', '2147483648']) {
      expect(() => readRuntimeConfig({ [key]: value })).toThrow();
    }
    expect(readRuntimeConfig({})[key]).toBe(LIMIT_DEFAULTS[key]);
  });
  it('rejects incompatible budgets and proxy trust', () => {
    for (const env of [
      { HTTP_HEADERS_TIMEOUT_MS: '30001' }, { MUTATION_CONCURRENCY: '5' },
      { MUTATION_USER_CONCURRENCY: '3' }, { REPORT_CONCURRENCY: '4' },
      { PROXY_MODE: 'true' }, { PROXY_MODE: 'azure' }, { PROXY_MODE: 'cidr' },
      { PROXY_MODE: 'cidr', TRUSTED_PROXY_CIDRS: '0.0.0.0/0' },
    ]) expect(() => readRuntimeConfig(env)).toThrow();
  });
  it('accepts the inclusive integer ceiling and enforces upload/grace compatibility', () => {
    expect(readRuntimeConfig({ RATE_MAX_KEYS: '2147483647' }).RATE_MAX_KEYS).toBe(2147483647);
    expect(readRuntimeConfig({ SHUTDOWN_GRACE_MS: '110000' }).SHUTDOWN_GRACE_MS).toBe(110000);
    for (const env of [{ SHUTDOWN_GRACE_MS: '109999' }, { SHUTDOWN_GRACE_MS: '3600001' }, { UPLOAD_USER_CONCURRENCY: '3' }]) {
      expect(() => readRuntimeConfig(env)).toThrow();
    }
  });
  it('sets a bounded pool and refuses conflicting/duplicate URL parameters without leaking credentials', () => {
    const config = readRuntimeConfig({});
    const env = { DATABASE_URL: 'postgresql://runtime:private@db/database' };
    configurePool(config, env);
    const url = new URL(env.DATABASE_URL);
    expect(url.searchParams.get('connection_limit')).toBe('5');
    expect(url.searchParams.get('pool_timeout')).toBe('5');
    const legacy = { DATABASE_URL: 'postgresql://runtime:private@db/database?connection_limit=9&pool_timeout=8&sslmode=require' };
    configurePool(config, legacy);
    expect(new URL(legacy.DATABASE_URL).searchParams.get('connection_limit')).toBe('5');
    expect(new URL(legacy.DATABASE_URL).searchParams.get('pool_timeout')).toBe('5');
    expect(new URL(legacy.DATABASE_URL).searchParams.get('sslmode')).toBe('require');
    for (const query of ['connection_limit=0', 'pool_timeout=0', 'connection_limit=5&connection_limit=5']) {
      expect(() => configurePool(config, { DATABASE_URL: `${env.DATABASE_URL.split('?')[0]}?${query}` })).toThrow(/conflicts/);
    }
  });
});

describe('bounded admission', () => {
  it('admits exactly the concurrency limit; release is idempotent and permits are independent', () => {
    const limits = new RuntimeLimits();
    const release = limits.acquire('pdf', 1);
    expect(() => limits.acquire('pdf', 1)).toThrow(CapacityError);
    const importRelease = limits.acquire('import', 1);
    release(); release();
    const next = limits.acquire('pdf', 1);
    expect(() => limits.acquire('pdf', 1)).toThrow(CapacityError);
    next(); importRelease(); limits.onApplicationShutdown();
  });
  it('uses the full minute, isolates users, and refuses new keys at storage capacity', async () => {
    vi.useFakeTimers();
    vi.stubEnv('RATE_MAX_KEYS', '2');
    const limits = new RuntimeLimits();
    try {
      await limits.quota('user:a', 2); await limits.quota('user:a', 2);
      await expect(limits.quota('user:a', 2)).rejects.toMatchObject({ retryAfter: 60 });
      await limits.quota('user:b', 2);
      await expect(limits.quota('user:c', 2)).rejects.toBeInstanceOf(CapacityError);
      vi.advanceTimersByTime(59_000);
      await expect(limits.quota('user:a', 2)).rejects.toBeInstanceOf(CapacityError);
      vi.advanceTimersByTime(2_000);
      await expect(limits.quota('user:a', 2)).resolves.toBeUndefined();
    } finally { limits.onApplicationShutdown(); }
  });
  it.each([
    ['GET', '/api/v1/reports/pdf', 'EXPORT'], ['HEAD', '/api/v1/REPORTS/pdf/', 'EXPORT'],
    ['POST', '/api/v1/BULK-UPLOAD/activity-records', 'IMPORT'],
    // phase3 D9: the bulk upload's file step takes the import quota and permit;
    // its later steps are writes. The retired fuel file routes are no upload.
    ['POST', '/api/v1/bulk-uploads', 'IMPORT'], ['POST', '/api/v1/BULK-UPLOADS/', 'IMPORT'],
    ['POST', '/api/v1/bulk-uploads/id/send', 'WRITE'],
    ['POST', '/api/v1/fuel-files/preview', 'WRITE'], ['POST', '/api/v1/fuel-files', 'WRITE'],
    ['POST', '/api/v1/import-batches/id/submit', 'SUBMIT'],
    ['POST', '/api/v1/activity-records/bulk-submit', 'SUBMIT'],
    ['POST', '/api/v1/activity-records/id/submit', 'WRITE'],
    ['GET', '/api/v1/reports/meta', 'READ'],
    // LP3-04 PR C (V7): a capture and one retained dataset take the exports'
    // quota and lease; the list is a read.
    ['POST', '/api/v1/report-datasets', 'EXPORT'], ['POST', '/api/v1/REPORT-DATASETS/', 'EXPORT'],
    ['GET', '/api/v1/report-datasets/0b1d0000-0000-4000-8000-000000000001', 'EXPORT'],
    ['HEAD', '/api/v1/report-datasets/ID/', 'EXPORT'],
    ['GET', '/api/v1/report-datasets?year=2026', 'READ'],
    ['POST', '/api/v1/report-datasets/id', 'WRITE'],
    ['GET', '/api/v1/report-datasets/id/extra', 'READ'],
    // LP3-04 PR D: an issuance renders and stores a PDF; a download re-hashes one.
    ['POST', '/api/v1/report-issuances', 'EXPORT'], ['POST', '/api/v1/Report-Issuances/', 'EXPORT'],
    ['GET', '/api/v1/report-issuances/0b1d0000-0000-4000-8000-000000000001/pdf', 'EXPORT'],
    ['HEAD', '/api/v1/report-issuances/ID/PDF/', 'EXPORT'],
    ['GET', '/api/v1/report-issuances/0b1d0000-0000-4000-8000-000000000001', 'READ'],
    ['GET', '/api/v1/report-issuances?year=2026', 'READ'],
    ['POST', '/api/v1/report-issuances/id/pdf', 'WRITE'],
    // LP4-03 K5/K7: the issued workbook and CSV, and the issuance preview, re-read and verify a whole dataset.
    ['GET', '/api/v1/report-issuances/0b1d0000-0000-4000-8000-000000000001/xlsx', 'EXPORT'],
    ['GET', '/api/v1/report-issuances/ID/CSV/', 'EXPORT'],
    ['GET', '/api/v1/report-issuances/id/xls', 'READ'],
    ['GET', '/api/v1/report-datasets/0d5e0000-0000-4000-8000-000000000001/issuance-preview', 'EXPORT'],
    ['POST', '/api/v1/report-datasets/id/issuance-preview', 'WRITE'],
    ['GET', '/api/v1/reports/context/meta?year=2026', 'READ'],
    // Data Entry's live preview only reads; nothing else on its path does.
    ['POST', '/api/v1/calculations/preview', 'READ'], ['POST', '/api/v1/Calculations/PREVIEW/?year=2026', 'READ'],
    ['PUT', '/api/v1/calculations/preview', 'WRITE'], ['PATCH', '/api/v1/calculations/preview', 'WRITE'],
    ['DELETE', '/api/v1/calculations/preview', 'WRITE'], ['POST', '/api/v1/calculations/preview/id', 'WRITE'],
    ['POST', '/api/v1/calculations/previews', 'WRITE'], ['POST', '/api/v1/calculations', 'WRITE'],
  ])('groups %s %s', (method, path, group) => expect(routeGroup(method, path)).toBe(group));
  it.each(['GET', 'HEAD'])('classifies every legacy and context export as EXPORT for %s', (method) => {
    for (const path of [REPORTING_CONTEXT_API_PATHS.pdf, REPORTING_CONTEXT_API_PATHS.excel, REPORTING_CONTEXT_API_PATHS.csv,
      '/reports/pdf', '/reports/excel', '/reports/csv']) {
      expect(routeGroup(method, `/api/v1${path}`)).toBe('EXPORT');
      expect(routeGroup(method, `/api/v1${path.toUpperCase()}/?year=2027`)).toBe('EXPORT');
    }
    expect(routeGroup(method, `/api/v1${REPORTING_CONTEXT_API_PATHS.meta}`)).toBe('READ');
  });
  it("caps LP3-04's whole-subsidiary PUT at its own 1 MB, in code — every other route at the global cap", () => {
    expect(INVENTORY_DECLARATION_BODY_MAX_BYTES).toBe(1_048_576);
    const declaration = '/api/v1/inventory-boundaries/0b1d/subsidiaries/5b00';
    for (const path of [declaration, declaration.toUpperCase(), `${declaration}/`, `${declaration}?x=1`]) {
      expect(jsonBodyLimit('PUT', path, 100)).toBe(1_048_576);
    }
    for (const [method, path] of [
      ['POST', declaration], ['DELETE', declaration], ['GET', declaration],
      ['PUT', '/api/v1/inventory-boundaries/0b1d'], ['POST', '/api/v1/inventory-boundaries'],
      ['POST', '/api/v1/inventory-boundaries/0b1d/confirm'], ['PUT', `${declaration}/extra`],
      ['PUT', '/api/v1/inventory-boundaries//subsidiaries/5b00'], ['PUT', `/x${declaration}`],
      ['PUT', '/api/v1/subsidiaries/5b00'],
    ]) {
      expect(jsonBodyLimit(method, path, 100)).toBe(100);
    }
  });
  it("caps a bulk upload's values, preview and send at their own 24 MiB, sized from three kinds of answers at the file's row limit (owner review 2, P2)", () => {
    // The arithmetic beside the constant: 3 kinds × 60,000 answers × 128 bytes + 64 KiB.
    expect(3 * BULK_FILE_MAX_ROWS * 128 + 65_536).toBe(23_105_536);
    expect(3 * BULK_FILE_MAX_ROWS * 128 + 65_536).toBeLessThanOrEqual(BULK_CHOICES_BODY_MAX_BYTES);
    expect(BULK_CHOICES_BODY_MAX_BYTES).toBe(25_165_824);
    // The framing the arithmetic counts, as JSON writes it: each leaves a key of 48 bytes or more.
    const entity = JSON.stringify({ key: '', answer: 'entity', entityKey: '0b1d0000-0000-4000-8000-000000000001' });
    expect(Buffer.byteLength(`${entity},`)).toBe(80);
    for (const answer of FUEL_ANSWERS) {
      expect(Buffer.byteLength(`${JSON.stringify({ key: '', answer })},`)).toBeLessThanOrEqual(80);
    }
    for (const usage of MOBILE_COMBUSTION_BULK_USAGES) {
      expect(Buffer.byteLength(`${JSON.stringify({ key: '', usage })},`)).toBeLessThanOrEqual(80);
    }
    const id = '0b1d0000-0000-4000-8000-000000000001';
    for (const step of ['values', 'preview', 'send']) {
      for (const path of [`/api/v1/bulk-uploads/${id}/${step}`, `/API/V1/BULK-UPLOADS/${id}/${step.toUpperCase()}/`, `/api/v1/bulk-uploads/${id}/${step}?x=1`]) {
        expect(jsonBodyLimit('POST', path, 100)).toBe(BULK_CHOICES_BODY_MAX_BYTES);
      }
      expect(jsonBodyLimit('PUT', `/api/v1/bulk-uploads/${id}/${step}`, 100)).toBe(100);
    }
    for (const [method, path] of [
      ['POST', '/api/v1/bulk-uploads'], ['PATCH', `/api/v1/bulk-uploads/${id}`], ['POST', `/api/v1/bulk-uploads/${id}/packages`],
      ['POST', `/api/v1/bulk-uploads/${id}/release`], ['POST', `/api/v1/bulk-uploads/${id}/values/extra`], ['POST', `/x/api/v1/bulk-uploads/${id}/values`],
      ['POST', '/api/v1/bulk-uploads//values'],
    ]) {
      expect(jsonBodyLimit(method, path, 100)).toBe(100);
    }
  });
  it("caps a person's access PUT at its own 512 KiB, above the contract's largest body as JSON writes it (PR2 review)", async () => {
    // The largest body the DTO admits: both lists at their row cap, every row
    // naming the most categories the DTO admits, each as long as the longest name.
    const longest = [...CATEGORIES].sort((a, b) => b.length - a.length)[0]!;
    const id = '0b1d0000-0000-4000-8000-000000000001';
    const rows = (n: number) => Array.from({ length: n }, () => ({ subsidiaryId: id, role: 'standard_user', categories: Array(CATEGORIES.length).fill(longest) }));
    const errorsOf = async (body: object) =>
      (await validate(plainToInstance(ReplaceUserAccessDto, body), { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property);
    const largest = { access: rows(500), expectedAccess: rows(500) };
    expect(await errorsOf(largest)).toEqual([]);
    expect(await errorsOf({ access: rows(501), expectedAccess: rows(500) })).toEqual(['access']);
    expect(await errorsOf({ access: rows(500), expectedAccess: rows(501) })).toEqual(['expectedAccess']);
    // The arithmetic beside the constant: 2 lists × 500 rows × 354 bytes + 31 bytes of framing.
    expect(Buffer.byteLength(JSON.stringify(largest))).toBe(2 * 500 * 354 + 31);
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThanOrEqual(USER_ACCESS_BODY_MAX_BYTES);
    expect(USER_ACCESS_BODY_MAX_BYTES).toBe(524_288);
    const id2 = '0b1d0000-0000-4000-8000-000000000002';
    for (const path of [`/api/v1/users/${id2}/access`, `/API/V1/USERS/${id2}/ACCESS/`, `/api/v1/users/${id2}/access?x=1`]) {
      expect(jsonBodyLimit('PUT', path, 100)).toBe(USER_ACCESS_BODY_MAX_BYTES);
    }
    for (const [method, path] of [
      ['POST', `/api/v1/users/${id2}/access`], ['PATCH', `/api/v1/users/${id2}/access`], ['POST', `/api/v1/users/${id2}/access/restore`],
      ['PUT', `/api/v1/users/${id2}/access/extra`], ['PUT', `/api/v1/users/${id2}/central-reporter-grant`], ['PUT', '/api/v1/users//access'],
      ['PUT', `/x/api/v1/users/${id2}/access`],
    ]) {
      expect(jsonBodyLimit(method, path, 100)).toBe(100);
    }
  });
  it('stops new work at the exact monotonic deadline', () => {
    let clock = 10;
    const deadline = new WorkDeadline(60, () => clock);
    clock = 69; expect(deadline.expired).toBe(false);
    clock = 70; expect(deadline.expired).toBe(true);
  });
});
