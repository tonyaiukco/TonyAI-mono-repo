import type { FuelBatch } from '@tonyai/db';
import type { Category, FuelUsage } from '@tonyai/shared-types';

/**
 * The columns a provider batch (`shell`, `petrol_ofisi`, `tanker`) always has
 * and an upload's package (`bulk`, phase3 D9) never has —
 * `fuel_batches_shape_check` holds both in the database.
 */
export type ProviderBatchFields = { fuelAccountId: string; invoiceRef: string; sequence: number; usage: string };

type BatchShape = Pick<FuelBatch, 'id' | 'fuelAccountId' | 'invoiceRef' | 'sequence' | 'usage'>;

/** Whether a batch is a provider batch, so its account, invoice, sequence and usage are set. */
export function isProviderBatch<T extends BatchShape>(batch: T): batch is T & ProviderBatchFields {
  return batch.fuelAccountId !== null && batch.invoiceRef !== null && batch.sequence !== null && batch.usage !== null;
}

/** The category a provider batch's usage files its records under (inc28-fuel-bulk D6). */
export const usageCategory = (usage: FuelUsage): Extract<Category, 'Mobile Combustion' | 'Fuel'> =>
  usage === 'stationary' ? 'Fuel' : 'Mobile Combustion';
