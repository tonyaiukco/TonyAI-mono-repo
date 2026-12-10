import { CATEGORY_PRESENTATION, projectCategoryPresentation, type Category } from '@/lib/types';

type ScopeNode = (typeof CATEGORY_PRESENTATION)[number]['nodes'][number];
export type GroupKey = Extract<ScopeNode, {kind: 'group'}>['key'];
export type PresentationColumn<T extends Category = Category> = {
  scope: number;
  group?: GroupKey;
  key: T | 'processEmissions';
};

/** Each projected leaf occupies one column. Process has no stored category. */
export function presentationColumns<T extends Category>(
  categories: readonly T[],
  filter?: {scope?: number | null; category?: string | null} | null,
): PresentationColumn<T>[] {
  const columns: PresentationColumn<T>[] = [];
  const eligible = new Map<Category, T>(categories.map(category => [category, category]));
  for (const {scope, nodes} of projectCategoryPresentation(categories)) {
    if (filter?.scope && filter.scope !== scope) continue;
    for (const node of nodes) {
      if (node.kind === 'disabled') {
        if (!filter?.category) columns.push({scope, key: node.key});
        continue;
      }
      const children = node.kind === 'group' ? node.children : [node.category];
      for (const child of children) {
        const key = eligible.get(child);
        if (key && (!filter?.category || filter.category === key)) {
          columns.push({scope, key, group: node.kind === 'group' ? node.key : undefined});
        }
      }
    }
  }
  return columns;
}

/** Consecutive columns sharing a scope or a parent span one table heading. */
export function headingSpans<K extends number | GroupKey | undefined>(
  columns: readonly PresentationColumn[],
  heading: (column: PresentationColumn) => K,
) {
  const spans: { key: K; count: number }[] = [];
  for (const column of columns) {
    const key = heading(column);
    const last = spans[spans.length - 1];
    if (last && last.key === key) last.count++;
    else spans.push({key, count: 1});
  }
  return spans;
}
