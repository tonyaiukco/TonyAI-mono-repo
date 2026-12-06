import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PrismaService } from '../../src/prisma/prisma.service';

// Materialise exactly the pre-cutover foundation projection for retained
// evidence tests. Its function is private to this fixture connection.
const migration = readFileSync(resolve(__dirname,
  '../../../../packages/db/prisma/migrations/20261205120000_phase3_round2_foundation/migration.sql'), 'utf8');
const signature = 'CREATE FUNCTION "public"."boundary_declaration_refresh"';
const start = migration.indexOf(signature);
const end = migration.indexOf('$fn$;', start);
if (start < 0 || end < 0) throw new Error('Foundation declaration projection is missing');
const projection = migration.slice(start, end + 6)
  .replace(signature, 'CREATE OR REPLACE FUNCTION pg_temp.fixture_declaration_refresh')
  .replace('SECURITY DEFINER', 'SECURITY INVOKER');

export async function inheritDeclaration(owner: PrismaService, org: string, year: number) {
  await owner.$transaction(async tx => {
    await tx.$executeRawUnsafe(projection);
    await tx.$executeRaw`SELECT pg_temp.fixture_declaration_refresh(${org}::uuid, ${year}::integer)`;
  });
}
