import { jpegOf, jpegShapeOnly, pngClaiming, pngOf, pngPalette, pngPaletteFiltered, pngShortHeader, pngSized, pngWithBrokenData, withoutJpegSegment } from '../../test/logo-fixtures';
import { BadRequestException, ForbiddenException, Logger, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPANY_LOGO_MAX_BYTES } from '@tonyai/shared-types';
import type { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
import { StorageObjectMissingError, StorageObjectTooLargeError, type StorageService } from '../storage/storage.service';
import type { StorageIntentsService } from '../storage/storage-intents.service';
import { CompanyLogosService, LOGO_URL_TTL_SECONDS } from './company-logos.service';

// The actor re-read under the administrative lock is AccessAdminService's own
// tested helper; here it only has to run inside the transaction.
const lockAndReadActor = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../auth/access-admin.service', () => ({ lockAndReadActor }));

const ORG = 'org-1';
const COMPANY = '11111111-1111-4111-8111-111111111111';
const PNG = pngOf(200 * 1024);
const JPEG = jpegOf();
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const file = (buffer: Buffer, mimetype: string, originalname = 'logo.png'): Express.Multer.File =>
  ({ buffer, mimetype, originalname, size: buffer.length }) as Express.Multer.File;

const user = (role: RequestUser['role'], over: Partial<RequestUser> = {}): RequestUser => ({
  id: 'u-1', email: 'u@t.test', fullName: 'U', role, organisationId: ORG, accessibleSubsidiaryIds: [COMPANY], ...over,
});

function harness(stored: Record<string, unknown> | null = null) {
  // The committed row: what the transaction leaves, read back by the signed URL.
  let current = stored;
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: COMPANY }]),
    subsidiaryLogo: {
      findUnique: vi.fn(async () => current),
      delete: vi.fn(async () => { current = null; return {}; }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { current = data; return data; }),
    },
  };
  const prisma = {
    subsidiary: { findFirst: vi.fn(async () => ({ id: COMPANY, organisationId: ORG })) },
    subsidiaryLogo: { findUnique: vi.fn(async () => current && { storagePath: current.storagePath }) },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const storage = {
    upload: vi.fn(async () => undefined),
    createSignedUrl: vi.fn(async () => 'https://signed.example/logo'),
  };
  const intents = {
    beginUpload: vi.fn(async () => 'intent-1'),
    adoptUpload: vi.fn(async () => undefined),
    abandonUpload: vi.fn(async () => undefined),
    abandonUnadoptedUpload: vi.fn(async () => undefined),
    enqueueDeletes: vi.fn(async () => undefined),
    runNow: vi.fn(async () => undefined),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const service = new CompanyLogosService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    storage as unknown as StorageService,
    intents as unknown as StorageIntentsService,
  );
  return { tx, prisma, storage, intents, audit, service };
}

const STORED = { subsidiaryId: COMPANY, storagePath: `${ORG}/${COMPANY}/old.png`, fileName: 'old.png', mimeType: 'image/png', sizeBytes: 10, sha256: 'a'.repeat(64) };

describe('CompanyLogosService (Phase 3, Bug Report v5 item 08)', () => {
  beforeEach(() => lockAndReadActor.mockClear());

  it('sets a 200 KB PNG: the bytes after their intent, adopted first in the transaction, one `create` audit row without the object key', async () => {
    const h = harness();
    const dto = await h.service.upload(user('masterkey'), COMPANY, file(PNG, 'image/png'));
    expect(dto).toEqual({ url: 'https://signed.example/logo', expiresIn: LOGO_URL_TTL_SECONDS });
    const [[ref]] = h.intents.beginUpload.mock.calls as unknown as [[{ bucket: string; path: string }]];
    expect(ref.bucket).toBe('company-logos');
    expect(ref.path).toMatch(new RegExp(`^${ORG}/${COMPANY}/[0-9a-f-]{36}\\.png$`));
    expect(h.intents.beginUpload.mock.invocationCallOrder[0]).toBeLessThan(h.storage.upload.mock.invocationCallOrder[0]!);
    expect(h.intents.adoptUpload.mock.invocationCallOrder[0]).toBeLessThan(lockAndReadActor.mock.invocationCallOrder[0]!);
    expect(h.tx.subsidiaryLogo.create.mock.calls[0]![0].data).toMatchObject({ subsidiaryId: COMPANY, mimeType: 'image/png', sizeBytes: PNG.length });
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    const entry = (h.audit.record.mock.calls[0] as unknown[])[1] as { action: string; entity: string; diff: unknown };
    expect(entry).toMatchObject({ action: 'create', entity: 'subsidiary_logo', entityId: COMPANY });
    expect(JSON.stringify(entry.diff)).not.toContain(ref.path);
    expect(h.intents.runNow).not.toHaveBeenCalled();
  });

  it('replaces a logo: the old row deleted and its bytes queued for removal in the same transaction, removed after it; one `update` row', async () => {
    const h = harness(STORED);
    await h.service.upload(user('masterkey'), COMPANY, file(JPEG, 'image/jpeg', 'yeni.jpg'));
    expect(h.tx.subsidiaryLogo.delete).toHaveBeenCalledTimes(1);
    expect(h.intents.enqueueDeletes).toHaveBeenCalledWith(h.tx, [{ bucket: 'company-logos', path: STORED.storagePath }], expect.objectContaining({ reason: 'logo.replace' }));
    expect(h.intents.runNow).toHaveBeenCalledWith([{ bucket: 'company-logos', path: STORED.storagePath }]);
    expect(((h.audit.record.mock.calls[0] as unknown[])[1] as { action: string }).action).toBe('update');
  });

  it.each([
    ['an SVG', file(SVG, 'image/svg+xml', 'logo.svg')],
    ['an SVG named and declared as a PNG', file(SVG, 'image/png', 'logo.png')],
    ['a PNG declared as a JPEG', file(PNG, 'image/jpeg')],
    ['an oversize PNG', file(pngOf(COMPANY_LOGO_MAX_BYTES + 1), 'image/png')],
    // Review P2: a file that only begins like an image.
    ['a PNG cut short', file(PNG.subarray(0, PNG.length - 20), 'image/png')],
    ['a PNG signature and padding', file(Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(2048, 7)]), 'image/png')],
    ['a PNG with bytes after IEND', file(Buffer.concat([PNG, Buffer.from('<script>')]), 'image/png')],
    ['a PNG with a corrupted chunk', file(Buffer.from(PNG.map((b, i) => (i === 40 ? b ^ 0xff : b))), 'image/png')],
    ['a JPEG cut short', file(JPEG.subarray(0, JPEG.length - 2), 'image/jpeg')],
    ['a JPEG start and padding', file(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]), 'image/jpeg')],
    ['a JPEG with no frame header', file(withoutJpegSegment(JPEG, 0xc0), 'image/jpeg')],
    // Review P2: whole by its shape, but nothing a decoder can read.
    ['a JPEG with no quantisation table', file(withoutJpegSegment(JPEG, 0xdb), 'image/jpeg')],
    ['a JPEG of markers alone', file(jpegShapeOnly(), 'image/jpeg')],
    ['a PNG whose compressed data is broken', file(pngWithBrokenData(), 'image/png')],
    ['a PNG declaring more pixels than the budget', file(pngClaiming(4096, 1025), 'image/png')],
    // Review P1: the image data inflates past what its header implies — stopped at that bound.
    ['a PNG whose data inflates past its header', file(pngSized(4, 4, { extraRaw: 4096 }), 'image/png')],
    ['an interlaced PNG whose data inflates past its header', file(pngSized(4, 4, { interlaced: true, extraRaw: 4096 }), 'image/png')],
    // Review P2: a malformed header is a refusal, never a 500.
    ['a PNG whose header chunk is empty', file(pngShortHeader(), 'image/png')],
    // Fourth review, P2: a palette image's colours must be readable.
    ['a palette PNG with no palette', file(pngPalette(4, 4, { plte: false }), 'image/png')],
    ['a palette PNG whose palette is not whole entries', file(pngPalette(4, 4, { plteBytes: 10 }), 'image/png')],
    ['a palette PNG with more entries than its depth indexes', file(pngPalette(4, 4, { depth: 2, entries: 5 }), 'image/png')],
    ['a palette PNG whose pixels name a missing entry', file(pngPalette(4, 4, { entries: 4, index: 9 }), 'image/png')],
    ['an interlaced palette PNG whose pixels name a missing entry', file(pngPalette(9, 9, { entries: 2, index: 3, interlaced: true }), 'image/png')],
    // Every filter type unfiltered: raw bytes all small, one pixel past the palette once unfiltered.
    ['a filtered palette PNG with one pixel past its palette', file(pngPaletteFiltered(6, 10, 16, (x, y) => (x === 5 && y === 9 ? 16 : (x + y) % 16)), 'image/png')],
    ['an empty file', file(Buffer.alloc(0), 'image/png')],
    ['no file', undefined],
  ])('refuses %s with company_logo_invalid before anything is stored; the logo it had stays', async (_label, f) => {
    const h = harness(STORED);
    const e = await h.service.upload(user('masterkey'), COMPANY, f).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as BadRequestException).getResponse()).toMatchObject({ code: 'company_logo_invalid' });
    expect(h.intents.beginUpload).not.toHaveBeenCalled();
    expect(h.storage.upload).not.toHaveBeenCalled();
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['a 4,097 x 1 PNG (review P2: no side limit, a pixel budget)', pngSized(4097, 1)],
    ['an interlaced PNG', pngSized(9, 7, { interlaced: true })],
    ['a PNG at the pixel budget', pngSized(2048, 2048)],
    ['a palette PNG', pngPalette(5, 3, { entries: 4, index: 3 })],
    ['a palette PNG using every filter type', pngPaletteFiltered(6, 10, 16, (x, y) => (x * 3 + y * 5) % 16)],
    ['a 2-bit interlaced palette PNG', pngPalette(9, 9, { depth: 2, entries: 4, index: 3, interlaced: true })],
  ])('accepts %s', async (_label, bytes) => {
    const h = harness();
    await h.service.upload(user('masterkey'), COMPANY, file(bytes, 'image/png'));
    expect(h.storage.upload).toHaveBeenCalledTimes(1);
  });

  it('accepts a 4:4:4 JPEG at the pixel budget and under 1 MB (fourth review, P2: both stated limits met)', async () => {
    const bytes = jpegOf(2048);
    expect(bytes.length).toBeLessThan(COMPANY_LOGO_MAX_BYTES);
    const sof = bytes.indexOf(Buffer.from([0xff, 0xc0]));
    expect(bytes[sof + 9]).toBe(3); // three components
    expect([bytes[sof + 11], bytes[sof + 14], bytes[sof + 17]]).toEqual([0x11, 0x11, 0x11]); // 4:4:4
    const h = harness();
    await h.service.upload(user('masterkey'), COMPANY, file(bytes, 'image/jpeg'));
    expect(h.storage.upload).toHaveBeenCalledTimes(1);
  });

  it('says the size and the pixel budget in its refusal', async () => {
    const h = harness();
    const e = await h.service.upload(user('masterkey'), COMPANY, file(pngClaiming(4096, 1025), 'image/png')).catch((err: unknown) => err);
    expect((e as BadRequestException).getResponse()).toMatchObject({ message: expect.stringContaining('4 megapixels') });
  });

  it('accepts a PNG of exactly 1 MiB', async () => {
    const h = harness();
    const exact = pngOf(COMPANY_LOGO_MAX_BYTES);
    expect(exact.length).toBe(COMPANY_LOGO_MAX_BYTES);
    await h.service.upload(user('masterkey'), COMPANY, file(exact, 'image/png'));
    expect(h.storage.upload).toHaveBeenCalledTimes(1);
  });

  it('a logo Storage refuses for its size is payload_too_large (413): no logo row, one error naming the bucket (phase3-follow-ups-group-a, item 18)', async () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const h = harness();
      h.storage.upload.mockRejectedValueOnce(new StorageObjectTooLargeError('company-logos'));
      await expect(h.service.upload(user('masterkey'), COMPANY, file(PNG, 'image/png'))).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(h.intents.abandonUnadoptedUpload).toHaveBeenCalledTimes(1);
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toContain('company-logos');
    } finally { logged.mockRestore(); }
  });

  it('a failed upload abandons the unadopted intent; a failed transaction abandons the adopted one', async () => {
    const failedBytes = harness();
    failedBytes.storage.upload.mockRejectedValueOnce(new Error('storage down'));
    await expect(failedBytes.service.upload(user('masterkey'), COMPANY, file(PNG, 'image/png'))).rejects.toThrow('storage down');
    expect(failedBytes.intents.abandonUnadoptedUpload).toHaveBeenCalledTimes(1);
    expect(failedBytes.prisma.$transaction).not.toHaveBeenCalled();

    const failedRow = harness();
    failedRow.tx.subsidiaryLogo.create.mockRejectedValueOnce(new Error('insert failed'));
    await expect(failedRow.service.upload(user('masterkey'), COMPANY, file(PNG, 'image/png'))).rejects.toThrow('insert failed');
    expect(failedRow.intents.abandonUpload).toHaveBeenCalledWith('intent-1', expect.objectContaining({ bucket: 'company-logos' }), expect.any(Error), expect.anything());
    expect(failedRow.intents.abandonUnadoptedUpload).not.toHaveBeenCalled();
  });

  it.each(['super_admin', 'standard_user', 'auditor'] as const)('a %s may not set or remove a logo: forbidden, nothing read or stored', async (role) => {
    const h = harness(STORED);
    await expect(h.service.upload(user(role), COMPANY, file(PNG, 'image/png'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.service.remove(user(role), COMPANY)).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.prisma.subsidiary.findFirst).not.toHaveBeenCalled();
    expect(h.storage.upload).not.toHaveBeenCalled();
  });

  it('a company of another organisation, or outside the caller\'s reach, answers exactly as one that does not exist — for the read, the upload and the removal', async () => {
    const outside = harness(STORED);
    const stranger = user('masterkey', { accessibleSubsidiaryIds: [] });
    for (const call of [
      () => outside.service.signedUrl(stranger, COMPANY),
      () => outside.service.upload(stranger, COMPANY, file(PNG, 'image/png')),
      () => outside.service.remove(stranger, COMPANY),
    ]) {
      const e = await call().catch((err: unknown) => err);
      expect(e).toBeInstanceOf(NotFoundException);
      expect((e as NotFoundException).getResponse()).toMatchObject({ code: 'subsidiary_not_found' });
    }
    expect(outside.prisma.subsidiary.findFirst).not.toHaveBeenCalled();
    expect(outside.storage.createSignedUrl).not.toHaveBeenCalled();

    const gone = harness(STORED);
    gone.prisma.subsidiary.findFirst.mockResolvedValueOnce(null as never);
    await expect(gone.service.signedUrl(user('auditor'), COMPANY)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('any reader of the company gets a short-lived signed URL; a company with no logo answers null (the screen shows its initials)', async () => {
    const withLogo = harness(STORED);
    expect(await withLogo.service.signedUrl(user('standard_user'), COMPANY)).toEqual({ url: 'https://signed.example/logo', expiresIn: LOGO_URL_TTL_SECONDS });
    expect(withLogo.storage.createSignedUrl).toHaveBeenCalledWith('company-logos', STORED.storagePath, LOGO_URL_TTL_SECONDS);
    expect(await harness(null).service.signedUrl(user('auditor'), COMPANY)).toEqual({ url: null, expiresIn: 0 });
  });

  it('a row whose bytes are gone reads as no logo, never as a broken image', async () => {
    const h = harness(STORED);
    h.storage.createSignedUrl.mockRejectedValueOnce(new StorageObjectMissingError('company-logos', STORED.storagePath));
    expect(await h.service.signedUrl(user('auditor'), COMPANY)).toEqual({ url: null, expiresIn: 0 });
  });

  it('removes a logo: the row, one `delete` audit row and the delete intent in one transaction, the bytes after; removing none writes nothing', async () => {
    const h = harness(STORED);
    await h.service.remove(user('masterkey'), COMPANY);
    expect(h.tx.subsidiaryLogo.delete).toHaveBeenCalledTimes(1);
    expect(((h.audit.record.mock.calls[0] as unknown[])[1] as { action: string }).action).toBe('delete');
    expect(h.intents.enqueueDeletes).toHaveBeenCalledWith(h.tx, [{ bucket: 'company-logos', path: STORED.storagePath }], expect.objectContaining({ reason: 'logo.delete' }));
    expect(h.intents.runNow).toHaveBeenCalledTimes(1);

    const none = harness(null);
    await none.service.remove(user('masterkey'), COMPANY);
    expect(none.audit.record).not.toHaveBeenCalled();
    expect(none.intents.runNow).not.toHaveBeenCalled();
  });
});
