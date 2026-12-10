import { projectCategoryPresentation, type EmissionsByCategory } from '@tonyai/shared-types';
import type { ReportData } from './report-data';
import type { ReportVocabulary } from './report-vocabulary';

type SummaryRow = { kind: 'heading'; label: string } | { kind: 'process'; label: string } | {
  kind: 'leaf'; label: string; value: EmissionsByCategory;
};

export function categorySummaryRows(data: ReportData, words: ReportVocabulary): SummaryRow[] {
  if (data.summary.byCategory.length === 0) return [];
  const values = new Map(data.summary.byCategory.map(row => [row.category, row]));
  const rows: SummaryRow[] = [];
  for (const {scope, nodes} of projectCategoryPresentation([...values.keys()])) {
    if (data.context.scope && data.context.scope !== scope) continue;
    const children: SummaryRow[] = [];
    for (const node of nodes) {
      if (node.kind === 'disabled') {
        if (!data.context.category) children.push({kind: 'process', label: words.text(node.key)});
        continue;
      }
      const leaves = (node.kind === 'group' ? node.children : [node.category])
        .filter(category => !data.context.category || category === data.context.category);
      if (node.kind === 'group' && leaves.length) children.push({kind: 'heading', label: words.text(node.key)});
      for (const category of leaves) {
        const value = values.get(category);
        if (value) children.push({kind: 'leaf', label: words.category(category), value});
      }
    }
    if (children.length) rows.push({kind: 'heading', label: words.text('tileScope', {scope})}, ...children);
  }
  return rows;
}
