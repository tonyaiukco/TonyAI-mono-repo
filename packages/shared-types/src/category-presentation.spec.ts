import { describe, expect, it } from 'vitest';
import {
  CATEGORIES, CATEGORY_PRESENTATION, CATEGORY_SCOPE_MAP, categoryDescriptionLeaves,
  expandYearClosure, isCategory, offeredActivityTypes, otherFuelDescriptionOptions,
  projectCategoryPresentation, type InventoryCategory,
} from './index';

describe('category presentation', () => {
  it('groups every stored identifier exactly once in display order', () => {
    const categories = [];
    expect(CATEGORY_PRESENTATION.map(group => group.scope)).toEqual([1, 2, 3]);
    for (const { scope, nodes } of CATEGORY_PRESENTATION) {
      for (const node of nodes) {
        const leaves = node.kind === 'leaf' ? [node.category] : node.kind === 'group' ? node.children : [];
        for (const category of leaves) {
          expect(CATEGORY_SCOPE_MAP[category]).toBe(scope);
          categories.push(category);
        }
      }
    }
    expect(categories.sort()).toEqual([...CATEGORIES].sort());
    expect(CATEGORY_PRESENTATION[0].nodes.map(node => node.kind === 'leaf' ? node.category : node.key))
      .toEqual(['stationaryCombustion', 'Mobile Combustion', 'processEmissions', 'fugitiveEmissions']);
  });
});

it('filters choices and descriptions together and retains the disabled heading', () => {
  const partial = ['Fire Suppression', 'Refrigerants'] as const;
  expect(projectCategoryPresentation(partial)).toEqual([{ scope: 1, nodes: [
    { kind: 'disabled', key: 'processEmissions' },
    { kind: 'group', key: 'fugitiveEmissions', children: ['Refrigerants', 'Fire Suppression'] },
  ] }]);
  expect(categoryDescriptionLeaves(partial)).toEqual(['Refrigerants', 'Fire Suppression']);
  expect(categoryDescriptionLeaves([])).toEqual([]);
  expect(projectCategoryPresentation([])).toEqual([{ scope: 1, nodes: [{ kind: 'disabled', key: 'processEmissions' }] }]);
  expect(projectCategoryPresentation(CATEGORIES)).toEqual(CATEGORY_PRESENTATION);
  expect(categoryDescriptionLeaves(CATEGORIES).sort()).toEqual([...CATEGORIES].sort());
  expect(otherFuelDescriptionOptions('TR')).toEqual(offeredActivityTypes('Fuel', 'TR'));
});

it.each(['stationaryCombustion', 'processEmissions', 'fugitiveEmissions'])('rejects heading %s in inventory input', key => {
  expect(isCategory(key)).toBe(false);
  expect(expandYearClosure({ scope: 'organisation', reportingYear: 2026, exclusions: [
    { reason: 'Outside boundary', pairs: [{ subsidiaryId: 'company', category: key as InventoryCategory }] },
  ] })).toEqual({ ok: false, problems: [{ code: 'category_unknown', group: 0, category: key }] });
});
