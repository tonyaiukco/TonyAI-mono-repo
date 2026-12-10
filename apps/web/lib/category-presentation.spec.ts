import { describe, expect, it } from 'vitest';
import { CATEGORIES } from './types';
import { presentationColumns } from './category-presentation';
import { MESSAGES } from '@/messages';

describe.each(['en', 'tr'] as const)('%s category hierarchy', locale => {
  const words = MESSAGES[locale];
  it('projects every stored category once with localized headings in contract order', () => {
    const columns = presentationColumns(CATEGORIES);
    const leaves = columns.flatMap(c => c.key === 'processEmissions' ? [] : [c.key]);
    expect(new Set(leaves).size).toBe(13);
    expect(leaves).toHaveLength(13);
    for (const leaf of leaves) expect(words.categories[leaf]).toBeTruthy();
    expect([...new Set(columns.filter(c => c.scope === 1).map(c => c.group ?? c.key))]).toEqual([
      'stationaryCombustion', 'Mobile Combustion', 'processEmissions', 'fugitiveEmissions',
    ]);
    expect(columns.filter(c => c.scope === 2).map(c => c.key)).toEqual(['Electricity']);
    expect(columns.filter(c => c.scope === 3).map(c => c.key)).toEqual([
      'Purchased Goods', 'Waste', 'Water', 'Business Travel', 'Commuting', 'Logistics',
    ]);
    expect(words.dataEntry.presentation.stationaryCombustion).not.toBe(words.categories.Fuel);
  });
  it('respects empty populations, scope filters and a single eligible child', () => {
    expect(presentationColumns([], {scope: 1})).toEqual([{scope: 1, key: 'processEmissions'}]);
    expect(presentationColumns([], {scope: 2})).toEqual([]);
    expect(presentationColumns(['Fuel', 'Water'], {category: 'Fuel'})).toEqual([
      {scope: 1, group: 'stationaryCombustion', key: 'Fuel'},
    ]);
  });
});
