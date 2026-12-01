import {
  holdsRecords,
  INVENTORY_CATEGORIES,
  tickedCategories,
  type FactorCoverageEntry,
  type InventoryBoundarySnapshot,
  type InventoryCategory,
  type SubsidiaryDTO,
} from '@/lib/types';

/**
 * The inventory boundary table (Phase 3, Bug Report v5 item 17; design D10):
 * companies that hold records as rows, the categories the engine can calculate
 * as columns, one tick per cell. Pure; the component reads and writes.
 */
export type TableCompany = Pick<SubsidiaryDTO, 'id' | 'legalName' | 'geographyCode' | 'nodeType' | 'control'>;

/** The rows: companies that hold records — never a sector group or a stored associate — by name. */
export function tableCompanies<C extends TableCompany>(nodes: readonly C[], locale: string): C[] {
  return nodes
    .filter((n) => holdsRecords(n))
    .sort((a, b) => a.legalName.localeCompare(b.legalName, locale, { sensitivity: 'base' }));
}

/** What the factor library prices for one geography in the year. */
function pricedFor(coverage: readonly FactorCoverageEntry[], geographyCode: string, year: number): ReadonlySet<string> {
  const entry = coverage.find((e) => e.geographyCode === geographyCode && e.reportingYear === year);
  return new Set(entry?.categories ?? []);
}

/** Whether a company's cell for a category is offered: the library prices it in the company's geography for the year. */
export function cellOffered(company: Pick<TableCompany, 'geographyCode'>, category: InventoryCategory, coverage: readonly FactorCoverageEntry[], year: number): boolean {
  return pricedFor(coverage, company.geographyCode, year).has(category);
}

/** The columns: every category priced, in the year, in the geography of at least one row — a category no row can price appears nowhere. */
export function tableColumns(companies: readonly Pick<TableCompany, 'geographyCode'>[], coverage: readonly FactorCoverageEntry[], year: number): InventoryCategory[] {
  return INVENTORY_CATEGORIES.filter((category) => companies.some((c) => cellOffered(c, category, coverage, year)));
}

export type Ticks = ReadonlyMap<string, ReadonlySet<InventoryCategory>>;

/** The ticks a version holds for the rows; a company the version does not declare starts with none. */
export function ticksOf(boundary: InventoryBoundarySnapshot | null, companies: readonly Pick<TableCompany, 'id'>[]): Ticks {
  return new Map(companies.map((c) => [c.id, new Set(boundary ? tickedCategories(boundary, c.id) ?? [] : [])]));
}

const withCell = (ticks: Ticks, companyId: string, category: InventoryCategory, on: boolean): Map<string, ReadonlySet<InventoryCategory>> => {
  const next = new Map(ticks);
  const row = new Set(next.get(companyId) ?? []);
  if (on) row.add(category);
  else row.delete(category);
  next.set(companyId, row);
  return next;
};

export function toggleCell(ticks: Ticks, companyId: string, category: InventoryCategory): Ticks {
  return withCell(ticks, companyId, category, !(ticks.get(companyId)?.has(category) ?? false));
}

/** "All" on a row: ticks every offered cell of the company, or clears them when every one is ticked. */
export function toggleRow(ticks: Ticks, company: TableCompany, columns: readonly InventoryCategory[], coverage: readonly FactorCoverageEntry[], year: number): Ticks {
  const offered = columns.filter((c) => cellOffered(company, c, coverage, year));
  const all = offered.every((c) => ticks.get(company.id)?.has(c));
  return offered.reduce<Ticks>((t, c) => withCell(t, company.id, c, !all), ticks);
}

/** "All" on a column: ticks the category for every row that offers it, or clears it when every one is ticked. */
export function toggleColumn(ticks: Ticks, category: InventoryCategory, companies: readonly TableCompany[], coverage: readonly FactorCoverageEntry[], year: number): Ticks {
  const rows = companies.filter((c) => cellOffered(c, category, coverage, year));
  const all = rows.every((c) => ticks.get(c.id)?.has(category));
  return rows.reduce<Ticks>((t, c) => withCell(t, c.id, category, !all), ticks);
}

const sameSet = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined) =>
  (a?.size ?? 0) === (b?.size ?? 0) && [...(a ?? [])].every((x) => b?.has(x));

/** The companies whose ticks differ from what is stored: only they are written, so a detailed declaration of an unchanged company survives. */
export function changedCompanies(stored: Ticks, current: Ticks): string[] {
  return [...current.keys()].filter((id) => !sameSet(stored.get(id), current.get(id)));
}

/**
 * What the server holds now: the version's ticks, each row a save has written
 * since overlaid (a save that failed part-way). The rows to write next are the
 * ones that differ from this, not from the version as it was read — a tick
 * changed back after a partial save is then written too (review P1).
 */
export function overlayWritten(stored: Ticks, written: Ticks): Ticks {
  const next = new Map(stored);
  for (const [id, categories] of written) next.set(id, categories);
  return next;
}

/** The one summary line's facts: the companies with a tick, the distinct categories ticked, and the companies with none, by name. */
export function tableSummary(current: Ticks, companies: readonly TableCompany[]): { entities: number; categories: number; withoutData: string[] } {
  const ticked = companies.filter((c) => (current.get(c.id)?.size ?? 0) > 0);
  const categories = new Set(ticked.flatMap((c) => [...(current.get(c.id) ?? [])]));
  return {
    entities: ticked.length,
    categories: categories.size,
    withoutData: companies.filter((c) => (current.get(c.id)?.size ?? 0) === 0).map((c) => c.legalName),
  };
}

/** The categories of a row as a sorted list, the write's input. */
export function rowCategories(ticks: Ticks, companyId: string): InventoryCategory[] {
  return INVENTORY_CATEGORIES.filter((c) => ticks.get(companyId)?.has(c));
}
