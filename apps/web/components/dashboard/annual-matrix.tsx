'use client';
import { useState, useRef } from 'react';
import { useTranslations, useLocale } from 'use-intl';
import { Card } from '@/components/ui/card';
import { useRecordWords } from '@/lib/i18n/hooks';
import { formatNumber } from '@/lib/i18n/number';
import { calendarSpan, fraction } from '@/lib/dashboard-calendar';
import { presentationColumns, headingSpans } from '@/lib/category-presentation';
import {
  dashboardSourceCategories,
  DASHBOARD_OBLIGATION_KINDS,
  type DashboardCell,
  type DashboardSummary,
  type DashboardRow,
  type ReportingContext,
  type TrackingMatrixRow,
} from '@/lib/types';
import { AnnualSheet } from './annual-sheet';

const colors = {
  not_applicable: 'bg-gray-100 text-gray-700',
  missing: 'bg-red-100 text-red-900',
  incomplete: 'bg-amber-100 text-amber-900',
  current: 'bg-annual-current text-emerald-950',
  complete: 'bg-annual-complete text-white',
};
export function AnnualProgressCard({
  summary,
  companies,
  locations,
}: {
  summary: DashboardSummary;
  companies?: number;
  locations: number | null;
}) {
  const t = useTranslations('dashboard'),
    locale = useLocale();
  const c = summary.totals;
  return (
    <Card
      data-testid="annual-progress"
      className="flex flex-row flex-wrap items-center gap-6 rounded-[18px] p-6 shadow-sm"
    >
      <strong className="font-semibold">
        {t('kpi.collection')} · {summary.reportingYear}
      </strong>
      <strong className="text-2xl tabular-nums">
        {c.rate === null ? '—' : formatNumber(c.rate, locale, { style: 'percent', maximumFractionDigits: 1 })}
      </strong>
      <span>
        {t('annual.due')} · {c.due ? fraction(c) : '—'}
      </span>
      <span>
        {t('annual.year')} · {fraction(c, true)}
      </span>
      <span>
        {t('kpi.companies')} · {companies ?? '—'}
      </span>
      <span>
        {t('kpi.locations')} · {locations ?? '—'}
      </span>
    </Card>
  );
}
export function cellFace(
  cell: DashboardCell,
  context: ReportingContext,
  asOf: string,
  state: string,
  period: (m: string) => string,
) {
  const complete = cell.state === 'complete';
  const monthly = dashboardSourceCategories(cell.displayCategory, context).some(
    (c) => DASHBOARD_OBLIGATION_KINDS[c] !== 'company_year',
  );
  const span = monthly && !complete && cell.due ? calendarSpan(context.year, asOf, period) : '';
  return [state, span, fraction(cell, complete)].filter(Boolean).join(' · ');
}
export function TrackingMatrix({
  summary,
  legacy,
  context,
  onCompany,
  refresh,
}: {
  summary: DashboardSummary;
  legacy?: TrackingMatrixRow[];
  context: ReportingContext;
  onCompany: (r: DashboardRow) => void;
  refresh: () => void;
}) {
  const t = useTranslations('dashboard'),
    labels = useTranslations('dataEntry.presentation'),
    words = useRecordWords();
  const [selection, select] = useState<{ row: DashboardRow; cell: DashboardCell }>();
  const selectedRow = summary.rows.find(
    (r) => r.rowKind === selection?.row.rowKind && r.rowId === selection?.row.rowId,
  );
  const selectedCell = selectedRow?.cells.find(
    (c) => c.displayCategory === selection?.cell.displayCategory && c.state !== 'not_applicable',
  );
  if (selection && !selectedCell) select(undefined);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const columns = presentationColumns(
    [
      ...new Set([
        ...summary.rows.flatMap((row) => row.cells.map((c) => c.displayCategory)),
        ...(legacy ?? []).flatMap((r) => r.cells.map((c) => c.category)).filter((c) => c !== 'Fugitive Gas'),
      ]),
    ],
    { ...context, category: context.category === 'Fugitive Gas' ? 'Natural Gas' : context.category },
  );
  const depth = new Map<string, number>();
  return (
    <Card data-testid="annual-table" className="min-w-0 gap-3 overflow-hidden rounded-[18px] py-5 shadow-sm">
      <h2 className="px-6 font-semibold">
        {t('kpi.collection')} · {context.year}
      </h2>
      <p className="px-6 text-sm text-muted-foreground">
        {!summary.rows.length
          ? t('register.empty')
          : !summary.totals.expectedYear
            ? t('annual.empty')
            : t('annual.legend')}
      </p>
      <div className="@container overflow-x-auto">
        <table className="w-full text-center text-xs">
          <thead className="bg-muted text-muted-foreground">
            {[headingSpans(columns, (c) => c.scope), headingSpans(columns, (c) => c.group)].map(
              (spans, i) => (
                <tr key={i}>
                  <th />
                  {spans.map(({ key, count }, j) => (
                    <th className="border-b p-1" key={j} colSpan={count}>
                      {typeof key === 'number' ? labels('scope', { scope: key }) : key && labels(key)}
                    </th>
                  ))}
                  <th />
                </tr>
              ),
            )}
            <tr>
              <th className="@min-[360px]:sticky left-0 min-w-44 bg-muted p-3">{t('matrix.subsidiary')}</th>
              {columns.map(({ key }) => (
                <th className="min-w-40 p-2" key={key}>
                  {key === 'processEmissions' ? labels(key) : words.category(key)}
                </th>
              ))}
              <th>{t('annual.due')}</th>
            </tr>
          </thead>
          <tbody>
            {summary.rows.map((row) => {
              const id = row.rowKind + row.rowId;
              const level = row.parent ? (depth.get(row.parent.rowKind + row.parent.rowId) ?? 0) + 1 : 0;
              depth.set(id, level);
              return (
                <tr data-kind={row.rowKind} key={id} className="border-t">
                  <th
                    className="@min-[360px]:sticky left-0 max-w-52 bg-white p-3 text-left wrap-anywhere"
                    style={{ paddingLeft: 12 + level * 12 }}
                  >
                    {row.rowKind === 'group' ? (
                      <>
                        {row.name} · {t('annual.group')}
                      </>
                    ) : (
                      <button className="text-primary hover:underline" onClick={() => onCompany(row)}>
                        {row.name}
                      </button>
                    )}
                  </th>
                  {columns.map(({ key }) => {
                    const c = row.cells.find((c) => c.displayCategory === key);
                    if (!c && key !== 'processEmissions') return <td key={key}>—</td>;
                    if (!c || c.state === 'not_applicable')
                      return (
                        <td key={key}>
                          <span className={'block rounded-lg p-3 ' + colors.not_applicable}>
                            {t('annual.state.not_applicable')} · —
                          </span>
                        </td>
                      );
                    const face = cellFace(
                      c,
                      context,
                      summary.asOf,
                      t(`annual.state.${c.state}`),
                      words.period,
                    );
                    return (
                      <td className="p-1" key={key}>
                        <button
                          className={
                            'min-h-12 w-full rounded-lg p-2 font-semibold tabular-nums ' + colors[c.state]
                          }
                          aria-label={[
                            row.rowKind === 'group' ? row.name + ' · ' + t('annual.group') : row.name,
                            words.category(key),
                            face,
                            t('annual.year'),
                            fraction(c, true),
                          ].join(' · ')}
                          onClick={(e) => {
                            trigger.current = e.currentTarget;
                            select({ row, cell: c });
                          }}
                        >
                          {face}
                        </button>
                      </td>
                    );
                  })}
                  <td className="min-w-20 tabular-nums">{fraction(row.totals)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selectedRow && selectedCell && (
        <AnnualSheet
          row={selectedRow}
          cell={selectedCell}
          context={context}
          refresh={refresh}
          close={() => {
            select(undefined);
            requestAnimationFrame(() => trigger.current?.focus());
          }}
        />
      )}
    </Card>
  );
}
