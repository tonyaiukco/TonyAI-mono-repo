import type { Category } from './index';

type PresentationNode =
  | { kind: 'leaf'; category: Category }
  | { kind: 'group'; key: 'stationaryCombustion' | 'fugitiveEmissions'; children: readonly Category[] }
  | { kind: 'disabled'; key: 'processEmissions' };

interface PresentationScope {
  scope: 1 | 2 | 3;
  nodes: readonly PresentationNode[];
}

export const CATEGORY_PRESENTATION = [
  { scope: 1, nodes: [
    { kind: 'group', key: 'stationaryCombustion', children: ['Natural Gas', 'Fuel'] },
    { kind: 'leaf', category: 'Mobile Combustion' },
    { kind: 'disabled', key: 'processEmissions' },
    { kind: 'group', key: 'fugitiveEmissions', children: ['Refrigerants', 'Fire Suppression', 'Fugitive Gas'] },
  ] },
  { scope: 2, nodes: [{ kind: 'leaf', category: 'Electricity' }] },
  { scope: 3, nodes: [
    { kind: 'leaf', category: 'Purchased Goods' },
    { kind: 'leaf', category: 'Waste' },
    { kind: 'leaf', category: 'Water' },
    { kind: 'leaf', category: 'Business Travel' },
    { kind: 'leaf', category: 'Commuting' },
    { kind: 'leaf', category: 'Logistics' },
  ] },
] as const satisfies readonly PresentationScope[];

export function projectCategoryPresentation(eligible: readonly Category[]): PresentationScope[] {
  return CATEGORY_PRESENTATION.map(({ scope, nodes }) => ({
    scope,
    nodes: nodes.flatMap<PresentationNode>(node => {
      if (node.kind === 'disabled') return [node];
      if (node.kind === 'leaf') return eligible.includes(node.category) ? [node] : [];
      const children = node.children.filter(category => eligible.includes(category));
      return children.length ? [{ ...node, children }] : [];
    }),
  })).filter(group => group.nodes.length > 0);
}

export function categoryDescriptionLeaves(eligible: readonly Category[]): Category[] {
  return projectCategoryPresentation(eligible).flatMap(({ nodes }) =>
    nodes.flatMap(node => node.kind === 'group' ? node.children : node.kind === 'leaf' ? [node.category] : []),
  );
}
