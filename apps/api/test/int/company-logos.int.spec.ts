import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditService } from '../../src/audit/audit.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { COMPANY_LOGOS_BUCKET } from '../../src/storage/buckets';
import type { StorageService } from '../../src/storage/storage.service';
import { StorageIntentsService } from '../../src/storage/storage-intents.service';
import { CompanyLogosService } from '../../src/subsidiaries/company-logos.service';
import { connect, connectOwner, createTenant, type Tenant } from './db';
import { jpegOf, pngOf } from '../logo-fixtures';
import { AccessAdminService } from '../../src/auth/access-admin.service';
import type { CalculationsService } from '../../src/calculations/calculations.service';
import { LocationsService } from '../../src/locations/locations.service';
import { SubsidiariesService } from '../../src/subsidiaries/subsidiaries.service';
import { localStorage, objectExists, removeTenantObjects, sha256 } from './storage';

/**
 * A company's logo against the real database and Storage (Phase 3, Bug Report
 * v5 item 08; supabase-storage): a PNG stored with its row and sha256, a
 * replacement that retires the old object, a removal that leaves nothing, an
 * SVG refused with nothing stored, and another organisation's company
 * answered as unknown — row and bucket both checked.
 */

let runtime: PrismaService;
let observer: PrismaService;
let tenant: Tenant;
let other: Tenant;
let storage: StorageService;

beforeAll(() => {
  runtime = connect(3);
  observer = connect();
});

afterAll(async () => {
  await Promise.all([runtime, observer].map((c) => c.$disconnect()));
});

beforeEach(async () => {
  [tenant, other] = await Promise.all([createTenant(), createTenant()]);
  storage = localStorage();
});

afterEach(async () => {
  for (const t of [tenant, other]) {
    await removeTenantObjects(observer, localStorage(), t);
    await t.cleanup();
  }
});

const service = () => new CompanyLogosService(runtime, new AuditService(runtime), storage, new StorageIntentsService(runtime, storage));

const PNG = pngOf(2048);
const JPEG = jpegOf(512);
const file = (buffer: Buffer, mimetype: string, originalname: string) =>
  ({ buffer, mimetype, originalname, size: buffer.length }) as Express.Multer.File;

const rowOf = (subsidiaryId: string) => observer.subsidiaryLogo.findUnique({ where: { subsidiaryId } });
const auditOf = (subsidiaryId: string) =>
  observer.auditLog.findMany({ where: { entity: 'subsidiary_logo', entityId: subsidiaryId }, orderBy: { createdAt: 'asc' } });

describe('company logos on the real stack', () => {
  it('sets, replaces and removes a logo: one row and one object at a time, one audit row per change', async () => {
    const masterkey = tenant.users.masterkey;
    const set = await service().upload(masterkey, tenant.subsidiaryId, file(PNG, 'image/png', 'Şirket logosu.png'));
    expect(set.url).toMatch(/^https?:\/\//);
    const first = await rowOf(tenant.subsidiaryId);
    expect(first).toMatchObject({ mimeType: 'image/png', sizeBytes: PNG.length, sha256: sha256(PNG), fileName: 'Şirket logosu.png' });
    expect(await objectExists(observer, COMPANY_LOGOS_BUCKET, first!.storagePath)).toBe(true);
    // The signed URL serves the stored bytes.
    expect(Buffer.from(await (await fetch(set.url!)).arrayBuffer()).equals(PNG)).toBe(true);

    await service().upload(masterkey, tenant.subsidiaryId, file(JPEG, 'image/jpeg', 'yeni.jpg'));
    const second = await rowOf(tenant.subsidiaryId);
    expect(second).toMatchObject({ mimeType: 'image/jpeg', sha256: sha256(JPEG) });
    expect(await objectExists(observer, COMPANY_LOGOS_BUCKET, second!.storagePath)).toBe(true);
    expect(await objectExists(observer, COMPANY_LOGOS_BUCKET, first!.storagePath)).toBe(false);

    await service().remove(masterkey, tenant.subsidiaryId);
    expect(await rowOf(tenant.subsidiaryId)).toBeNull();
    expect(await objectExists(observer, COMPANY_LOGOS_BUCKET, second!.storagePath)).toBe(false);
    expect((await service().signedUrl(tenant.users.auditor, tenant.subsidiaryId)).url).toBeNull();

    const rows = await auditOf(tenant.subsidiaryId);
    expect(rows.map((r) => [r.action, r.userId, r.role])).toEqual([
      ['create', masterkey.id, 'masterkey'],
      ['update', masterkey.id, 'masterkey'],
      ['delete', masterkey.id, 'masterkey'],
    ]);
    expect(JSON.stringify(rows.map((r) => r.diff))).not.toContain(first!.storagePath);
  });

  it('refuses an SVG with company_logo_invalid: no row, no object, no audit row', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await expect(
      service().upload(tenant.users.masterkey, tenant.subsidiaryId, file(svg, 'image/svg+xml', 'logo.svg')),
    ).rejects.toMatchObject({ response: { code: 'company_logo_invalid' } });
    expect(await rowOf(tenant.subsidiaryId)).toBeNull();
    expect(await auditOf(tenant.subsidiaryId)).toEqual([]);
    const [{ n }] = await observer.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM storage_catalogue_page(${COMPANY_LOGOS_BUCKET}, ${`${tenant.organisationId}/`}, '', 'infinity', 100)`;
    expect(Number(n)).toBe(0);
  });

  it("another organisation's company answers as unknown for the read, the upload and the removal; its logo is untouched", async () => {
    await service().upload(other.users.masterkey, other.subsidiaryId, file(PNG, 'image/png', 'other.png'));
    const before = await rowOf(other.subsidiaryId);
    for (const call of [
      () => service().signedUrl(tenant.users.masterkey, other.subsidiaryId),
      () => service().upload(tenant.users.masterkey, other.subsidiaryId, file(JPEG, 'image/jpeg', 'x.jpg')),
      () => service().remove(tenant.users.masterkey, other.subsidiaryId),
    ]) {
      await expect(call()).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    }
    expect(await rowOf(other.subsidiaryId)).toEqual(before);
    expect(await objectExists(observer, COMPANY_LOGOS_BUCKET, before!.storagePath)).toBe(true);
  });

  it('deleting a company removes its logo: the row, an audit row, and the object in Storage (review P2)', async () => {
    const owner = connectOwner();
    try {
      const id = (await owner.subsidiary.create({
        data: { organisationId: tenant.organisationId, legalName: 'Int logo company', geographyCode: 'UK' },
      })).id;
      const admin = { ...tenant.users.masterkey, accessibleSubsidiaryIds: [...tenant.users.masterkey.accessibleSubsidiaryIds, id] };
      await service().upload(admin, id, file(PNG, 'image/png', 'logo.png'));
      const row = await rowOf(id);
      expect(await objectExists(observer, COMPANY_LOGOS_BUCKET, row!.storagePath)).toBe(true);

      const audit = new AuditService(runtime);
      const calculations = { coverage: async () => ({ entries: [] }) } as unknown as CalculationsService;
      const subsidiaries = new SubsidiariesService(
        runtime, audit, new LocationsService(runtime, audit, calculations), new AccessAdminService(runtime, audit), calculations,
        new StorageIntentsService(runtime, storage),
      );
      await subsidiaries.remove(admin, id);

      expect(await rowOf(id)).toBeNull();
      expect(await objectExists(observer, COMPANY_LOGOS_BUCKET, row!.storagePath)).toBe(false);
      expect((await auditOf(id)).at(-1)).toMatchObject({ action: 'delete', diff: { after: null, reason: 'company deleted' } });
    } finally {
      await owner.$disconnect();
    }
  });
});
