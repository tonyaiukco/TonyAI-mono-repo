import { createHash } from 'node:crypto';
import type { Prisma } from '@tonyai/db';
import {
  BULK_NOT_FUEL,
  BULK_OUT_OF_SCOPE,
  BULK_SKIP_ANSWER,
  MOBILE_COMBUSTION_BULK_FUELS,
  MOBILE_COMBUSTION_BULK_USAGES,
  foldBulkHeader,
  type BulkHeaderColumn,
  type FuelUsage,
  type ManualFuel,
} from '@tonyai/shared-types';
import type { SavedEntityAnswer } from './entities';
import { BULK_KEY_MAX, MOBILE_COMBUSTION_COLUMN_FIELDS, type ColumnChoice, type FuelAnswer, type Plan, type SavedChoices } from './plan';

/**
 * The organisation's saved choices for a category (`bulk_mappings`, phase3
 * design D9, D10): read for an upload's columns and values, inserted on send.
 * A send never changes a saved choice — its insert skips a key already saved
 * — so only the saved mappings routes correct one.
 */

/** The field key a fuel name's saved answer is stored under (`bulk_mappings.field_key`). */
export const FUEL_FIELD_KEY = 'fuel';

/**
 * A header sequence's key: the sha256 of the folded headers in column order,
 * each with its column number, so the same headers in another order, or at
 * other columns, are another sequence.
 */
export function headerSequenceHash(columns: readonly BulkHeaderColumn[]): string {
  const sequence = columns.map((c) => [c.index, foldBulkHeader(c.header)]);
  return createHash('sha256').update(JSON.stringify(sequence), 'utf8').digest('hex');
}

/** A stored column set as a choice: only known fields, each a positive column number. */
export function columnSetOf(value: unknown): ColumnChoice | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const out: ColumnChoice = {};
  for (const [field, column] of Object.entries(value)) {
    if (!(MOBILE_COMBUSTION_COLUMN_FIELDS as readonly string[]).includes(field)) return null;
    if (typeof column !== 'number' || !Number.isInteger(column) || column < 1) return null;
    out[field as keyof ColumnChoice] = column;
  }
  return out;
}

const isFuelAnswer = (value: unknown): value is FuelAnswer =>
  value === BULK_NOT_FUEL || value === BULK_SKIP_ANSWER || (MOBILE_COMBUSTION_BULK_FUELS as readonly unknown[]).includes(value);
const isUsage = (value: unknown): value is FuelUsage => (MOBILE_COMBUSTION_BULK_USAGES as readonly unknown[]).includes(value);

export interface LoadedChoices extends SavedChoices {
  columnSets: ReadonlyMap<string, ColumnChoice>;
}

type MappingReader = Pick<Prisma.TransactionClient, 'bulkMapping'>;

export async function loadSavedChoices(client: MappingReader, organisationId: string, category: string): Promise<LoadedChoices> {
  const rows = await client.bulkMapping.findMany({
    where: { organisationId, category },
    select: { kind: true, fieldKey: true, foldedKey: true, value: true, subsidiaryId: true, locationId: true },
  });
  const entities = new Map<string, SavedEntityAnswer>();
  const fuels = new Map<string, FuelAnswer>();
  const usages = new Map<string, FuelUsage>();
  const columnSets = new Map<string, ColumnChoice>();
  for (const row of rows) {
    if (row.kind === 'entity') {
      if (row.subsidiaryId) entities.set(row.foldedKey, { entityKey: row.locationId ?? row.subsidiaryId, subsidiaryId: row.subsidiaryId });
      else if (row.value === BULK_OUT_OF_SCOPE) entities.set(row.foldedKey, BULK_OUT_OF_SCOPE);
    } else if (row.kind === 'value' && row.fieldKey === FUEL_FIELD_KEY && isFuelAnswer(row.value)) {
      fuels.set(row.foldedKey, row.value);
    } else if (row.kind === 'usage' && isUsage(row.value)) {
      usages.set(row.foldedKey, row.value);
    } else if (row.kind === 'column_set') {
      const set = columnSetOf(row.value);
      if (set) columnSets.set(row.foldedKey, set);
    }
  }
  return { entities, fuels, usages, columnSets };
}

/**
 * The choices a send saves: the column set of the header sequence (when none
 * is saved for it), and each answer the user gave to a value that was asked
 * — an entity or out of scope (a "skip" for a name is not saved), a fuel name's
 * fuel, not fuel or skip, a unit number's usage. A road plate's usage changed
 * in the preview is this upload's only. An answer that leaves rows out — out
 * of scope, a fuel's not fuel or skip — is saved only when
 * `savesRowHidingAnswers` (the uploader manages the category's saved choices,
 * `managesSavedChoices`); otherwise it applied to this upload only.
 */
export function choicesToSave(
  plan: Plan,
  input: {
    organisationId: string;
    category: string;
    userId: string;
    headerHash: string;
    columns: ColumnChoice;
    register: { byKey: ReadonlyMap<string, { subsidiaryId: string; locationId: string | null }> };
    savesRowHidingAnswers: boolean;
  },
): Prisma.BulkMappingCreateManyInput[] {
  const base = { organisationId: input.organisationId, category: input.category, savedBy: input.userId };
  // Every key is already bounded (`boundedBulkKey`); counted in code points, as `varchar(512)` counts.
  const fits = (key: string) => [...key].length <= BULK_KEY_MAX;
  const out: Prisma.BulkMappingCreateManyInput[] = [];
  const columnValue: Record<string, number> = {};
  for (const field of MOBILE_COMBUSTION_COLUMN_FIELDS) {
    const column = input.columns[field];
    if (typeof column === 'number') columnValue[field] = column;
  }
  if (Object.keys(columnValue).length > 0) {
    out.push({ ...base, kind: 'column_set', fieldKey: null, foldedKey: input.headerHash, value: columnValue });
  }
  for (const [folded, answer] of plan.applied.entities) {
    if (!fits(folded)) continue;
    if (answer === BULK_OUT_OF_SCOPE) {
      if (!input.savesRowHidingAnswers) continue;
      out.push({ ...base, kind: 'entity', fieldKey: null, foldedKey: folded, value: BULK_OUT_OF_SCOPE });
    } else {
      const entity = input.register.byKey.get(answer.entityKey);
      if (!entity) continue;
      out.push({ ...base, kind: 'entity', fieldKey: null, foldedKey: folded, subsidiaryId: entity.subsidiaryId, locationId: entity.locationId });
    }
  }
  for (const [key, answer] of plan.applied.fuels) {
    if (!fits(key)) continue;
    if (!input.savesRowHidingAnswers && (answer === BULK_NOT_FUEL || answer === BULK_SKIP_ANSWER)) continue;
    out.push({ ...base, kind: 'value', fieldKey: FUEL_FIELD_KEY, foldedKey: key, value: answer as ManualFuel | string });
  }
  for (const [plate, usage] of plan.applied.usages) {
    if (!fits(plate)) continue;
    out.push({ ...base, kind: 'usage', fieldKey: null, foldedKey: plate, value: usage });
  }
  return out;
}
