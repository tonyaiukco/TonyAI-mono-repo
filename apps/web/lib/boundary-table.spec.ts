import { describe, expect, it } from 'vitest';
import type { FactorCoverageEntry, InventoryBoundarySnapshot, InventoryCategory } from '@/lib/types';
import {
  changedCompanies, cellOffered, rowCategories, tableColumns, tableCompanies, tableSummary, ticksOf, toggleCell, toggleColumn, toggleRow,
  overlayWritten,
} from './boundary-table';

const company = (id: string, over: Partial<{ geographyCode: string; nodeType: string; control: string }> = {}) =>
  ({ id, legalName: id, geographyCode: 'TR', nodeType: 'company', control: 'controlled', ...over }) as never as { id: string; legalName: string; geographyCode: string; nodeType: 'company'; control: 'controlled' };
const coverage: FactorCoverageEntry[] = [
  { geographyCode: 'TR', reportingYear: 2026, statuses: ['authoritative'], categories: ['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion'] },
  { geographyCode: 'UK', reportingYear: 2026, statuses: ['placeholder'], categories: ['Electricity', 'Refrigerants'] },
];

describe('the inventory boundary table (Phase 3, Bug Report v5 item 17)', () => {
  it('rows: companies that hold records — no sector group, no stored associate — by name', () => {
    const rows = tableCompanies([company('Zeta'), company('Grup', { nodeType: 'sector_group' }), company('Katılım', { control: 'associate' }), company('Alfa')], 'tr');
    expect(rows.map((r) => r.id)).toEqual(['Alfa', 'Zeta']);
  });

  it('columns: only categories priced for the year in a row\'s geography; a cell only where its own geography prices it', () => {
    expect(tableColumns([company('a')], coverage, 2026)).toEqual(['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion']);
    expect(tableColumns([company('a'), company('b', { geographyCode: 'UK' })], coverage, 2026))
      .toEqual(['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion', 'Refrigerants']);
    // Fugitive Gas is priced nowhere: no column at all.
    expect(tableColumns([company('a')], coverage, 2026)).not.toContain('Fugitive Gas');
    expect(cellOffered(company('a'), 'Refrigerants', coverage, 2026)).toBe(false);
    expect(tableColumns([company('a')], coverage, 2025)).toEqual([]);
  });

  it('"All" on a column ticks every row that offers it, and clears it when all are ticked', () => {
    const rows = [company('a'), company('b'), company('c', { geographyCode: 'UK' })];
    const start = ticksOf(null, rows);
    const on = toggleColumn(start, 'Natural Gas', rows, coverage, 2026);
    expect(rows.map((r) => on.get(r.id)?.has('Natural Gas'))).toEqual([true, true, false]);
    const off = toggleColumn(on, 'Natural Gas', rows, coverage, 2026);
    expect(rows.every((r) => !off.get(r.id)?.has('Natural Gas'))).toBe(true);
  });

  it('"All" on a row ticks every offered category of the company', () => {
    const rows = [company('a')];
    const on = toggleRow(ticksOf(null, rows), rows[0]!, tableColumns(rows, coverage, 2026), coverage, 2026);
    expect(rowCategories(on, 'a')).toEqual(['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion']);
  });

  it('writes only the companies whose ticks changed', () => {
    const rows = [company('a'), company('b')];
    const stored = ticksOf({ subsidiaryIds: ['a', 'b'], applicability: [{ subsidiaryId: 'a', locationId: null, category: 'Electricity', applicability: 'included', sourceIds: [] }], sources: [] } as unknown as InventoryBoundarySnapshot, rows);
    expect(changedCompanies(stored, stored)).toEqual([]);
    const current = toggleCell(stored, 'b', 'Fuel');
    expect(changedCompanies(stored, current)).toEqual(['b']);
    expect(changedCompanies(stored, toggleCell(current, 'b', 'Fuel'))).toEqual([]);
  });

  it('summarises: ten entities by four categories, and names a company left with no tick', () => {
    const ten = Array.from({ length: 10 }, (_, i) => company(`c${i}`));
    let ticks = ticksOf(null, ten);
    for (const category of ['Electricity', 'Natural Gas', 'Fuel', 'Mobile Combustion'] as const) ticks = toggleColumn(ticks, category, ten, coverage, 2026);
    expect(tableSummary(ticks, ten)).toEqual({ entities: 10, categories: 4, withoutData: [] });
    const konya = company('Enerya Konya');
    expect(tableSummary(ticksOf(null, [konya]), [konya])).toEqual({ entities: 0, categories: 0, withoutData: ['Enerya Konya'] });
  });

  it("after a partial save, a row the save wrote and then changed back is written again (review P1)", () => {
    const empty = new Map<string, ReadonlySet<InventoryCategory>>([['a', new Set()], ['b', new Set()]]);
    // A and B ticked; A's row written, B's write failed; then A's tick is cleared again.
    const written = new Map<string, ReadonlySet<InventoryCategory>>([['a', new Set<InventoryCategory>(['Electricity'])]]);
    const current = new Map<string, ReadonlySet<InventoryCategory>>([['a', new Set()], ['b', new Set<InventoryCategory>(['Electricity'])]]);
    expect(changedCompanies(empty, current)).toEqual(['b']);
    expect(changedCompanies(overlayWritten(empty, written), current)).toEqual(['a', 'b']);
    // Unchanged since the partial save: B alone is left to write.
    const asSaved = new Map<string, ReadonlySet<InventoryCategory>>([['a', new Set<InventoryCategory>(['Electricity'])], ['b', new Set<InventoryCategory>(['Electricity'])]]);
    expect(changedCompanies(overlayWritten(empty, written), asSaved)).toEqual(['b']);
  });
});
