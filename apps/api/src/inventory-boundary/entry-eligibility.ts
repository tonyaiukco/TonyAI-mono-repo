import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@tonyai/db';
import { INVENTORY_CATEGORIES, declarationSelection, REPORTING_PERIODS, type InventoryCategory } from '@tonyai/shared-types';
import { periodsOf } from './boundary-snapshot';
import { errorBody } from '../common/api-error';

export function isDeclaredCategory(category: string): category is InventoryCategory {
  return INVENTORY_CATEGORIES.some(candidate => candidate === category);
}

export function readEntryDeclarations(tx: Pick<Prisma.TransactionClient, 'boundaryDeclaration'>, organisationId: string,
  subsidiaries: string[], years: number[]) {
  const where = { subsidiaryId: { in: subsidiaries }, organisationId };
  return tx.boundaryDeclaration.findMany({
    where: { organisationId, reportingYear: { in: years } },
    select: { reportingYear: true,
      entities: { where, select: { subsidiaryId: true, locationId: true, firstMonth: true, lastMonth: true } },
      policies: { where, select: { subsidiaryId: true, category: true, level: true } },
      cells: { where, select: { subsidiaryId: true, locationId: true, category: true, applicability: true } },
      sources: { where, select: { subsidiaryId: true, locationId: true, mapping: true, category: true,
        applicability: true, activityType: true, reportingPeriod: true } },
    },
  });
}

type Declaration = Awaited<ReturnType<typeof readEntryDeclarations>>[number];
export function categoryIncluded(declaration: Declaration | undefined, subsidiaryId: string, category: string) {
  return !isDeclaredCategory(category) || (!!declaration && declarationSelection(declaration, subsidiaryId, category) === 'included');
}

export async function lockEntryYears(tx: Prisma.TransactionClient, organisationId: string, years: number[]) {
  for (const year of [...new Set(years)].sort((a, b) => a - b)) {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || ${organisationId}::text), ${year}::integer)`;
  }
}

interface EntryTarget {
  category: string;
  activityType: string | null;
  subsidiaryId: string;
  locationId: string | null;
  reportingYear: number;
  reportingPeriod: string;
  periodValue: string;
}

/** Apply the report's named-source claims before its company tick fallback. */
export function recordIncluded(declaration: Declaration | undefined, target: EntryTarget): boolean {
  const { category, subsidiaryId, locationId, activityType, reportingPeriod, periodValue } = target;
  if (!isDeclaredCategory(category)) return true;
  if (!declaration || !categoryIncluded(declaration, subsidiaryId, category)) return false;
  const cadence = REPORTING_PERIODS.find(value => value === reportingPeriod);
  if (!cadence) return false;
  const period = periodsOf(cadence).find(p => p.periodValue === periodValue);
  if (!period) return false;
  const sources = declaration.sources.filter(s => s.subsidiaryId === subsidiaryId && s.category === category && s.mapping === 'mapped');
  const claims = sources.filter(s => s.locationId === locationId && s.activityType === activityType);
  const cells = declaration.cells.filter(c => c.subsidiaryId === subsidiaryId && c.category === category);
  const entity = (site: string | null) => declaration.entities.find(e => e.subsidiaryId === subsidiaryId && e.locationId === site);
  if (claims.length) {
    const months = entity(locationId);
    const level = locationId === null ? 'company' : 'sites';
    return !!months && period.firstMonth <= months.lastMonth && period.lastMonth >= months.firstMonth
      && declaration.policies.some(p => p.subsidiaryId === subsidiaryId && p.category === category && p.level === level)
      && cells.some(c => c.locationId === locationId && c.applicability === 'included')
      && claims.some(s => s.applicability === 'included' && s.reportingPeriod === reportingPeriod);
  }
  const months = entity(null);
  return !!months && period.firstMonth >= months.firstMonth && period.lastMonth <= months.lastMonth
    && cells.some(c => c.locationId === null && c.applicability === 'included')
    && !sources.some(s => s.locationId === null && s.applicability === 'included');
}

export async function checkEntryBoundary(db: Pick<Prisma.TransactionClient, 'boundaryDeclaration'>, org: string | null, target: EntryTarget) {
  if (!isDeclaredCategory(target.category)) return;
  if (org) {
    const [declaration] = await readEntryDeclarations(db, org, [target.subsidiaryId], [target.reportingYear]);
    if (recordIncluded(declaration, target)) return;
  }
  throw new CategoryOutsideBoundaryError();
}

export async function assertEntryBoundary(tx: Prisma.TransactionClient, org: string | null, target: EntryTarget, oldYear?: number) {
  if (org && isDeclaredCategory(target.category)) await lockEntryYears(tx, org, [oldYear ?? target.reportingYear, target.reportingYear]);
  await checkEntryBoundary(tx, org, target);
}

export class CategoryOutsideBoundaryError extends ConflictException {
  constructor() {
    super(errorBody('category_outside_boundary', 'The current declaration does not include this record.'));
  }
}
