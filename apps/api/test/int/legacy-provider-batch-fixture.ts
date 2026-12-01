import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@tonyai/db';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { pricedCalculation, recordInput, type Tenant } from './db';

/**
 * A provider fuel batch as the retired fuel file upload (inc28-fuel-bulk)
 * left it BEFORE phase3 (task 9.8 removed that path; `fuel_accounts`,
 * `fuel_rows` and `fuel_dedupe_keys` are no longer written but stay): a
 * confirmed account mapped to the tenant's company, its import (no file kept,
 * no company named), the batch keyed by account, invoice and sequence, one
 * `assigned` row, and the batch's one record — inserted inside a step that
 * declares the batch for its transaction, as TA029 requires of every writer
 * (`tonyai.fuel_batch_step` = `<batch id>:<transaction id>`), priced by the
 * engine so the lifecycle's recompute finds it current.
 *
 * Written as the OWNER (`DIRECT_URL`): no product path forms one any more.
 * The tenant's company must be in Türkiye with the TR releases loaded.
 * Synthetic values only: no real account, plate or invoice.
 */
export interface LegacyBatch {
  batchId: string;
  recordId: string;
  rowId: string;
  accountId: string;
  importId: string;
}

export interface LegacyBatchOptions {
  source: 'petrol_ofisi' | 'shell';
  /** Petrol Ofisi: the `OZK…` invoice number; Shell: the half-month (`2025-03-2`). */
  invoiceRef: string;
  /** The row's litres, plain decimal text; the record carries the same figure. */
  litres: string;
  /** The day of March 2025 the fill was made (Shell: within the half-month). */
  day: number;
  /** The batch's author and the rows' holder. */
  authorId: string;
}

export async function legacyProviderBatch(owner: PrismaService, tenant: Tenant, options: LegacyBatchOptions): Promise<LegacyBatch> {
  const masterkey = tenant.users.masterkey.id;
  const code = options.source === 'shell' ? `SH-${randomUUID().slice(0, 6)}` : `PO-${randomUUID().slice(0, 6)}`;
  const account = await owner.fuelAccount.create({
    data: {
      organisationId: tenant.organisationId,
      source: options.source,
      code,
      name: `Int legacy fleet ${code}`,
      subsidiaryId: tenant.subsidiaryId,
      state: 'confirmed',
      confirmedBy: masterkey,
      confirmedAt: new Date('2025-04-01T09:00:00Z'),
      createdBy: masterkey,
    },
  });
  const upload = await owner.importBatch.create({
    data: {
      organisationId: tenant.organisationId,
      uploadedBy: options.authorId,
      subsidiaryIds: [],
      fileName: options.source === 'shell' ? 'items.xlsx' : 'SatisListesi.xlsx',
      fileFormat: 'xlsx',
      sizeBytes: 2048,
      sha256: createHash('sha256').update(randomUUID()).digest('hex'),
      status: 'completed',
      totalRows: 1,
      source: options.source,
    },
  });
  const batch = await owner.fuelBatch.create({
    data: {
      organisationId: tenant.organisationId,
      subsidiaryId: tenant.subsidiaryId,
      fuelAccountId: account.id,
      source: options.source,
      invoiceRef: options.invoiceRef,
      sequence: 1,
      usage: 'on_road',
      category: 'Mobile Combustion',
      createdBy: options.authorId,
    },
  });
  const row = await owner.fuelRow.create({
    data: {
      organisationId: tenant.organisationId,
      importBatchId: upload.id,
      holderId: options.authorId,
      source: options.source,
      dedupeDigest: createHash('sha256').update(`${options.source}|${randomUUID()}`).digest('hex'),
      fuelAccountId: account.id,
      rawFuel: 'Motorin Med',
      fuel: 'diesel',
      usage: 'on_road',
      litres: new Prisma.Decimal(options.litres),
      transactionAt: new Date(Date.UTC(2025, 2, options.day, 10, 0)),
      year: 2025,
      month: 3,
      invoiceRef: options.invoiceRef,
      fileRow: 2,
      state: 'assigned',
      fuelBatchId: batch.id,
      subsidiaryId: tenant.subsidiaryId,
    },
  });
  const data = {
    category: 'Mobile Combustion',
    activityType: 'on_road_diesel',
    activityUnit: 'litres',
    activityValue: Number(options.litres),
    reportingYear: 2025,
    periodValue: 'March',
    createdBy: options.authorId,
  } satisfies Partial<Prisma.ActivityRecordUncheckedCreateInput>;
  const calculation = await pricedCalculation(owner, tenant, data);
  const record = await owner.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', ${batch.id}::text || ':' || pg_current_xact_id()::text, true)`;
    return tx.activityRecord.create({ data: recordInput(tenant, { ...data, calculation, fuelBatchId: batch.id }) });
  });
  return { batchId: batch.id, recordId: record.id, rowId: row.id, accountId: account.id, importId: upload.id };
}
