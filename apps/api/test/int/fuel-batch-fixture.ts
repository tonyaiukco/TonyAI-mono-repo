import { createHash } from 'node:crypto';
import type { RequestUser } from '../../src/auth/auth.types';
import { AuditService } from '../../src/audit/audit.service';
import { FuelBatchFormationService } from '../../src/fuel-batches/fuel-batch-formation.service';
import { FuelFilesService } from '../../src/fuel-files/fuel-files.service';
import { FuelUploadsService } from '../../src/fuel-files/fuel-uploads.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { row as sheetRow, xlsx } from '../xlsx';
import { connect, type Tenant } from './db';
import { lifecycleServices } from './services';

/**
 * One formed Petrol Ofisi fuel batch of the tenant's company (one on-road
 * diesel fill on 5 March 2025), through the real upload and formation
 * services, as `fuel-batch-lifecycle.int.spec.ts` forms its batches. Answers
 * the batch and its one record. The tenant's company must be in Türkiye.
 */
export async function formedBatchRecord(
  owner: PrismaService,
  tenant: Tenant,
): Promise<{ batchId: string; recordId: string }> {
  // Formation reads beside its transactions: one connection would wait on itself.
  const runtime = connect(3);
  try {
    return await formed(runtime, owner, tenant);
  } finally {
    await runtime.$disconnect();
  }
}

async function formed(runtime: PrismaService, owner: PrismaService, tenant: Tenant): Promise<{ batchId: string; recordId: string }> {
  const companies = await owner.subsidiary.findMany({ where: { organisationId: tenant.organisationId }, select: { id: true } });
  const user: RequestUser = { ...tenant.users.masterkey, accessibleSubsidiaryIds: companies.map((c) => c.id) };
  const code = 'RP-FIXTURE';
  const invoice = 'OZK-RP';
  await runtime.fuelAccount.create({
    data: {
      organisationId: tenant.organisationId, source: 'petrol_ofisi', code, name: code, subsidiaryId: tenant.subsidiaryId,
      state: 'confirmed', confirmedBy: user.id, confirmedAt: new Date(), createdBy: user.id,
    },
  });
  const header = ['Satış ID', 'Filo Kod Adı', 'Filo', 'Tarih', 'Tip', 'Miktar', 'Fatura Numarası'];
  const buffer = xlsx({
    sheetData: [sheetRow(1, header), sheetRow(2, [`${invoice}-1`, code, 'Fleet', '05.03.2025 08:00', 'Motorin', 100, invoice])].join(''),
  });
  const audit = new AuditService(runtime);
  const uploads = new FuelUploadsService(runtime, audit);
  const files = new FuelFilesService(runtime, audit, uploads);
  const formation = new FuelBatchFormationService(runtime, audit, lifecycleServices(runtime).records, uploads);
  const upload = await files.apply(user, { buffer, size: buffer.length, originalname: 'f.xlsx' } as Express.Multer.File, {
    source: 'petrol_ofisi', usage: 'on_road', fileSha256: createHash('sha256').update(buffer).digest('hex'),
  });
  await formation.formBatches(user, upload.id);
  const batch = await owner.fuelBatch.findFirst({ where: { organisationId: tenant.organisationId, invoiceRef: invoice } });
  if (!batch) {
    const rows = await owner.fuelRow.findMany({ where: { importBatchId: upload.id }, select: { state: true, holdReason: true } });
    throw new Error(`no batch formed; the upload's rows: ${JSON.stringify(rows)}`);
  }
  const record = await owner.activityRecord.findFirstOrThrow({ where: { fuelBatchId: batch.id } });
  return { batchId: batch.id, recordId: record.id };
}
