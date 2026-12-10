import { Fragment, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { presentationColumns } from '@/lib/category-presentation';
import type { EmissionsByCategory, ReportingContext } from '@/lib/types';

/** Layout only. The caller supplies the filtered numbers and any leaf action. */
export function CategorySummaryRows({ rows, context, children }: {
  rows: readonly EmissionsByCategory[];
  context: Pick<ReportingContext, 'scope' | 'category'> | null;
  children: (row: EmissionsByCategory) => ReactNode;
}) {
  const labels = useTranslations('dataEntry.presentation');
  if (rows.length === 0) return null;
  const values = new Map(rows.map(row => [row.category, row]));
  const columns = presentationColumns([...values.keys()], context);
  return columns.map(({ scope, group, key }, index) => (
    <Fragment key={key}>
      {columns[index - 1]?.scope !== scope && (
        <tr><th colSpan={5} className="py-2 text-left">{labels('scope', { scope })}</th></tr>
      )}
      {group && columns[index - 1]?.group !== group && (
        <tr><th colSpan={5} className="py-2 text-left font-medium">{labels(group)}</th></tr>
      )}
      {key === 'processEmissions' ? (
        <tr className="text-muted-foreground">
          <td className="py-2">{labels(key)}</td><td /><td className="text-right">—</td><td /><td />
        </tr>
      ) : children(values.get(key)!)}
    </Fragment>
  ));
}
