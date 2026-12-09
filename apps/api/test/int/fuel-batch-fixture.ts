import { createHash, randomUUID } from 'node:crypto';
import type { RequestUser } from '../../src/auth/auth.types';
import { AuditService } from '../../src/audit/audit.service';
import { BulkPackageFormationService } from '../../src/bulk-uploads/package-formation.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { connect, type Tenant } from './db';
import { lifecycleServices } from './services';

/**
 * One formed fuel batch of the tenant's company — an upload's package (phase3
 * design D9) holding one on-road diesel record of 100 L for March 2025 —
 * through the real package formation, from a sent bulk upload staged as the
 * send leaves it (`bulk-package-formation.int.spec.ts` forms its packages
 * so). Answers the batch and its one record. The tenant's company must be in
 * Türkiye.
 */
export async function formedBatchRecord(
  owner: PrismaService,
  tenant: Tenant,
  actor?: RequestUser,
): Promise<{ batchId: string; recordId: string }> {
  // Formation reads beside its transactions: one connection would wait on itself.
  const runtime = connect(3);
  try {
    return await formed(runtime, owner, tenant, actor);
  } finally {
    await runtime.$disconnect();
  }
}

const MC = 'Mobile Combustion';

async function formed(runtime: PrismaService, owner: PrismaService, tenant: Tenant, actor?: RequestUser): Promise<{ batchId: string; recordId: string }> {
  const companies = await owner.subsidiary.findMany({ where: { organisationId: tenant.organisationId }, select: { id: true } });
  const user: RequestUser = actor ?? { ...tenant.users.masterkey, accessibleSubsidiaryIds: companies.map((c) => c.id) };
  const upload = randomUUID();
  await owner.importBatch.create({
    data: {
      id: upload, organisationId: tenant.organisationId, uploadedBy: user.id, subsidiaryIds: [], fileName: 'fixture.xlsx',
      fileFormat: 'xlsx', sizeBytes: 1, sha256: createHash('sha256').update(upload).digest('hex'),
      storagePath: `${tenant.organisationId}/${upload}/source.xlsx`, totalRows: 1, source: 'bulk', state: 'sent', category: MC,
    },
  });
  await owner.bulkRow.create({
    data: {
      organisationId: tenant.organisationId, importBatchId: upload, category: MC, uploadedBy: user.id, rowNumber: 2,
      subsidiaryId: tenant.subsidiaryId, locationId: null, state: 'staged', periodKind: 'monthly', year: 2025, month: 3,
      quantity: '100', fields: { plate: '34RP001', fuel: 'diesel', usage: 'on_road', product: 'MOTORIN' },
      dedupeDigest: createHash('sha256').update(`${upload}|fixture`).digest('hex'),
    },
  });
  const formation = new BulkPackageFormationService(runtime, new AuditService(runtime), lifecycleServices(runtime).records);
  const out = await formation.formPackages(user, upload);
  const batch = await owner.fuelBatch.findFirst({ where: { organisationId: tenant.organisationId, importBatchId: upload } });
  if (!batch) throw new Error(`no package formed: ${JSON.stringify(out)}`);
  const record = await owner.activityRecord.findFirstOrThrow({ where: { fuelBatchId: batch.id } });
  return { batchId: batch.id, recordId: record.id };
}
