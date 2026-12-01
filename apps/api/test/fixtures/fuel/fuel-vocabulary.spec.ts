import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BULK_MAPPING_KINDS,
  BULK_PERIOD_KINDS,
  BULK_ROW_STATES,
  BULK_SKIP_REASONS,
  FILE_FUELS,
  FUEL_BATCH_SOURCES,
  FUEL_ACCOUNT_STATES,
  FUEL_BATCH_STATUSES,
  FUEL_HOLD_REASONS,
  FUEL_ROW_STATES,
  FUEL_SOURCES,
  FUEL_USAGES,
  IMPORT_SOURCES,
  IMPORT_UPLOAD_STATES,
} from '@tonyai/shared-types';

/**
 * inc28-fuel-bulk: the migration's CHECKs spell each vocabulary out; the
 * contract in `@tonyai/shared-types` is what the API and the web read. A word
 * added to one and not the other would be refused by the database, or never
 * written — so the two are compared here, list by list. phase3 (D9) restates
 * some of them and adds the bulk upload's: each constraint is read from the
 * last migration that adds it.
 */

const MIGRATIONS = join(__dirname, '../../../../../packages/db/prisma/migrations');
const SOURCES = readdirSync(MIGRATIONS)
  .filter((d) => /^\d/.test(d))
  .sort()
  .map((d) => readFileSync(join(MIGRATIONS, d, 'migration.sql'), 'utf8'));

/** The text of the last migration that adds the named constraint. */
function definingMigration(constraint: string): string {
  const found = SOURCES.filter((sql) => sql.includes(`ADD CONSTRAINT "${constraint}"`)).at(-1);
  if (found === undefined) throw new Error(`no constraint ${constraint}`);
  return found;
}

/** The quoted words of `"<column>" IN (…)` inside the named constraint's CHECK. */
function inList(constraint: string, column: string): string[] {
  const MIGRATION = definingMigration(constraint);
  const at = MIGRATION.indexOf(`ADD CONSTRAINT "${constraint}"`);
  const body = MIGRATION.slice(at, MIGRATION.indexOf(';', at));
  const match = new RegExp(`"${column}" IN \\(([^)]*)\\)`).exec(body);
  if (!match) throw new Error(`no IN list for ${column} in ${constraint}`);
  return [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

/** The words of every `"<column>" = '…'` inside the named constraint's CHECK. */
function equalities(constraint: string, column: string): string[] {
  const MIGRATION = definingMigration(constraint);
  const body = MIGRATION.slice(MIGRATION.indexOf(`ADD CONSTRAINT "${constraint}"`)).split(';')[0]!;
  return [...body.matchAll(new RegExp(`"${column}" = '([^']+)'`, 'g'))].map((m) => m[1]!);
}

const sorted = (words: readonly string[]) => [...words].sort();

describe('the migration’s vocabularies are the contract’s', () => {
  it.each([
    ['import_batches_source_check', 'source', IMPORT_SOURCES],
    ['fuel_accounts_source_check', 'source', FUEL_SOURCES],
    ['fuel_accounts_state_check', 'state', FUEL_ACCOUNT_STATES],
    ['fuel_batches_source_check', 'source', FUEL_BATCH_SOURCES],
    ['fuel_batches_usage_check', 'usage', FUEL_USAGES],
    ['fuel_batches_status_check', 'status', FUEL_BATCH_STATUSES],
    ['fuel_rows_source_check', 'source', FUEL_SOURCES],
    ['fuel_rows_usage_check', 'usage', FUEL_USAGES],
    ['fuel_rows_fuel_check', 'fuel', FILE_FUELS],
    ['fuel_rows_state_check', 'state', FUEL_ROW_STATES],
    ['fuel_rows_state_columns_check', 'hold_reason', FUEL_HOLD_REASONS],
    ['import_batches_state_check', 'state', IMPORT_UPLOAD_STATES],
    ['bulk_rows_skip_reason_check', 'skip_reason', BULK_SKIP_REASONS],
  ] as const)('%s: "%s"', (constraint, column, words) => {
    const listed = constraint === 'fuel_accounts_state_check'
      ? equalities(constraint, 'state')
      : inList(constraint, column);
    expect(sorted(listed)).toEqual(sorted(words));
  });

  it.each([
    ['bulk_rows_state_check', 'state', BULK_ROW_STATES],
    ['bulk_rows_period_check', 'period_kind', BULK_PERIOD_KINDS],
    ['bulk_mappings_kind_check', 'kind', BULK_MAPPING_KINDS],
  ] as const)('%s: every "%s" it names, and only those', (constraint, column, words) => {
    const listed = definingMigration(constraint).includes(`"${column}" IN (`) ? inList(constraint, column) : [];
    const named = new Set([...listed, ...equalities(constraint, column)]);
    expect(sorted([...named])).toEqual(sorted(words));
  });

  it('lets a row be withdrawn from every state but withdrawn', () => {
    expect(sorted(inList('fuel_rows_state_check', 'withdrawn_state'))).toEqual(
      sorted(FUEL_ROW_STATES.filter((s) => s !== 'withdrawn')),
    );
  });
});
