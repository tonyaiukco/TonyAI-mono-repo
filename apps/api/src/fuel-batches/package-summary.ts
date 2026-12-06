import { Prisma, type FuelBatch } from '@tonyai/db';
import {
  isCalculated, mobileCombustionBulkTarget, MOBILE_COMBUSTION_BULK_UNIT, PERIOD_VALUES,
  type ActivityCalculationSnapshot, type BulkSkipReason, type FuelPackageSummaryDTO,
  type FuelPackageSummaryLineDTO, type FuelUsage, type ManualFuel,
} from '@tonyai/shared-types';

type Cell = {
  year: number; month: number | null; fuel: ManualFuel; usage: FuelUsage;
  rows: number; litres: string | null; units: number; unitLitres: string | null;
};
type Line = FuelPackageSummaryLineDTO;
const unit = MOBILE_COMBUSTION_BULK_UNIT;
const quantity = (value: string | null) => ({ unit, quantity: value === null ? null : new Prisma.Decimal(value).toFixed() });
const zero = (): Line => ({ rows: 0, litres: quantity('0'), tCo2e: 0 });

export function sumPackageLines(lines: Line[]): Line {
  return lines.reduce<Line>((a, b) => ({
    rows: a.rows === null || b.rows === null ? null : a.rows + b.rows,
    litres: quantity(a.litres.quantity === null || b.litres.quantity === null ? null :
      new Prisma.Decimal(a.litres.quantity).plus(b.litres.quantity).toFixed()),
    tCo2e: a.tCo2e === null || b.tCo2e === null ? null : new Prisma.Decimal(a.tCo2e).plus(b.tCo2e).toNumber(),
  }), zero());
}

export async function readPackageSummary(tx: Prisma.TransactionClient, batch: FuelBatch): Promise<FuelPackageSummaryDTO> {
  const cells = await tx.$queryRaw<Cell[]>`
    WITH source AS (
      SELECT year, month, fields->>'fuel' AS fuel, fields->>'usage' AS usage, quantity,
        fields->>'plate' !~ '^(0[1-9]|[1-7][0-9]|8[01])([A-Z]{1,3})([0-9]{2,5})$' AS equipment
      FROM bulk_rows WHERE fuel_batch_id = ${batch.id}::uuid
    )
    SELECT year, month, fuel, usage, count(*)::int AS rows,
      CASE WHEN count(quantity) = count(*) THEN sum(quantity)::text END AS litres,
      count(*) FILTER (WHERE equipment)::int AS units,
      CASE WHEN count(quantity) FILTER (WHERE equipment) = count(*) FILTER (WHERE equipment)
        THEN coalesce(sum(quantity) FILTER (WHERE equipment), 0)::text END AS "unitLitres"
    FROM source GROUP BY year, month, fuel, usage ORDER BY year, month NULLS FIRST, fuel, usage`;
  const records = await tx.activityRecord.findMany({
    where: { fuelBatchId: batch.id, status: { not: 'voided' } },
    select: { activityValue: true, activityUnit: true, calculation: true, category: true, activityType: true, reportingYear: true, periodValue: true },
  });
  const skips = await tx.$queryRaw<Array<{ reason: BulkSkipReason; rows: number; litres: string | null }>>`
    SELECT skip_reason AS reason, count(*)::int AS rows,
      CASE WHEN count(quantity) = count(*) THEN sum(quantity)::text END AS litres
    FROM bulk_rows WHERE import_batch_id = ${batch.importBatchId}::uuid AND subsidiary_id = ${batch.subsidiaryId}::uuid
      AND location_id IS NOT DISTINCT FROM ${batch.locationId}::uuid AND state = 'skipped'
    GROUP BY skip_reason ORDER BY skip_reason`;
  const location = batch.locationId ? await tx.location.findUniqueOrThrow({ where: { id: batch.locationId }, select: { id: true, name: true } }) : null;
  const periods = new Map<string, FuelPackageSummaryDTO['byPeriodAndFuel'][number]>();
  const usages = new Map<FuelUsage, Line>();
  const unitLines: Line[] = [];
  for (const cell of cells) {
    const period = cell.month === null ? PERIOD_VALUES.annual[0] : PERIOD_VALUES.monthly[cell.month - 1];
    const target = mobileCombustionBulkTarget(cell.fuel, cell.usage);
    const group = records.filter(r => r.reportingYear === cell.year && r.periodValue === period &&
      r.category === target?.category && r.activityType === target.activityType);
    const snapshot = group.length === 1 ? group[0]!.calculation as unknown as ActivityCalculationSnapshot : null;
    const line = { rows: cell.rows, litres: quantity(cell.litres), tCo2e: isCalculated(snapshot) ? snapshot.tCo2e : null };
    const key = [cell.year, cell.month, cell.fuel].join('|');
    periods.set(key, { year: cell.year, month: cell.month, fuel: cell.fuel, ...sumPackageLines([periods.get(key) ?? zero(), line]) });
    usages.set(cell.usage, sumPackageLines([usages.get(cell.usage) ?? zero(), line]));
    unitLines.push({ rows: cell.units, litres: quantity(cell.unitLitres),
      tCo2e: cell.units === 0 ? 0 : cell.units === cell.rows ? line.tCo2e : null });
  }
  const historical = cells.length === 0;
  const total: Line = historical ? {
    rows: null,
    litres: quantity(records.length && records.every(r => r.activityUnit === unit)
      ? records.reduce((litres, r) => litres.plus(r.activityValue), new Prisma.Decimal(0)).toFixed() : null),
    tCo2e: records.length ? sumPackageLines(records.map(r => {
      const snapshot = r.calculation as unknown as ActivityCalculationSnapshot;
      return { ...zero(), tCo2e: isCalculated(snapshot) ? snapshot.tCo2e : null };
    })).tCo2e : null,
  } : sumPackageLines([...usages.values()]);
  const source = sumPackageLines([total, ...skips.filter(s => s.reason !== 'total_row').map(s => ({
    rows: s.rows, litres: quantity(s.litres), tCo2e: null,
  }))]);
  return { fuelBatchId: batch.id, unit, byPeriodAndFuel: [...periods.values()],
    byUsage: [...usages].map(([usage, line]) => ({ usage, ...line })),
    byLocation: location ? [{ locationId: location.id, locationName: location.name, ...total }] : [],
    unitNumberRows: historical ? { rows: null, litres: quantity(null), tCo2e: null } : sumPackageLines(unitLines), notTaken: skips.map(({ reason, rows }) => ({ reason, rows })),
    sourceVersusSent: { source: historical ? quantity(null) : source.litres, sent: batch.status === 'withdrawn' || batch.submissionCount === 0 ? quantity('0') : total.litres }, total };
}
