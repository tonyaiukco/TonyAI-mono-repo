import type { Prisma } from '@tonyai/db';
import type { DeletionTarget } from '@tonyai/shared-types';

/** Match the stored CalculationResult shape. A record with no factor is still protected as activity. */
export async function hasStoredCalculation(tx: Prisma.TransactionClient, target: DeletionTarget) {
  const company = target.kind === 'organisation' ? null : target.subsidiaryId;
  const site = target.kind === 'location' ? target.locationId : null;
  const [row] = await tx.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (SELECT FROM activity_records a JOIN subsidiaries s ON s.id = a.subsidiary_id
      WHERE s.organisation_id = ${target.organisationId}::uuid
        AND (${company}::uuid IS NULL OR a.subsidiary_id = ${company}::uuid OR a.reported_by_subsidiary_id = ${company}::uuid)
        AND (${site}::uuid IS NULL OR a.location_id = ${site}::uuid)
        AND jsonb_typeof(a.calculation->'factorId') = 'string' AND a.calculation->>'factorId' <> ''
        AND jsonb_typeof(a.calculation->'tCo2e') = 'number') AS found`;
  return row!.found;
}
