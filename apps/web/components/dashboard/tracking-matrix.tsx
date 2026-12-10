'use client';

import { sectorLabel } from '@/lib/vocabulary';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { type TrackingMatrixRow } from '@/lib/types';
import { headingSpans, presentationColumns } from '@/lib/category-presentation';
import { completionRate, matrixColumns } from '@/lib/dashboard-view';
import { StatusCell } from './status-cell';
import type { MatrixCellLinks } from '@/lib/dashboard-view';
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import { ChevronRight } from 'lucide-react';
import { useLocale, useTranslations } from 'use-intl';
import { formatNumber } from '@/lib/i18n/number';
import { useRecordWords } from '@/lib/i18n/hooks';

interface TrackingMatrixProps {
  /**
   * The API's rows, not the mock-era `Subsidiary` view model.
   *
   * `coverage`, `trackingGranularity` and `locationCount` were all dropped by
   * `lib/dashboard-view.ts`, which still maps onto a shape designed before the
   * completeness rule existed. This component is the one that needs them, so
   * it reads the contract directly.
   */
  rows: TrackingMatrixRow[];
  /** The year these cells describe. Null means the caller asked for every year
   *  at once, which makes a completeness cell meaningless — say so rather than
   *  printing a confident status over mixed years. */
  reportingYear: number | null;
  onSubsidiaryClick: (row: TrackingMatrixRow) => void;
  /** A cell is a (subsidiary, category) pair; choosing it opens its summary
   *  with these links (BUG-R2-06). The row name and the chevron stay on
   *  `onSubsidiaryClick`. */
  cellLinks: (row: TrackingMatrixRow, category: string) => MatrixCellLinks | null;
}

function getCompletionColor(rate: number): string {
  if (rate >= 75) return 'text-[#1D7A5F]';
  if (rate >= 50) return 'text-[#92400E]';
  return 'text-[#B91C1C]';
}

export function TrackingMatrix({ rows, reportingYear, onSubsidiaryClick, cellLinks }: TrackingMatrixProps) {
  const otherSector = useTranslations('onboarding')('sectorGroups.suggestions.other');
  const t = useTranslations('dashboard');
  const locale = useLocale();
  const words = useRecordWords();
  const columns = presentationColumns(matrixColumns(rows));
  const labels = useTranslations("dataEntry.presentation");
  const gridTemplate = `200px repeat(${Math.max(columns.length, 1)}, minmax(6rem, 1fr)) 40px`;
  return (
    <Card className="border-[#D2D2D7] bg-white rounded-xl shadow-sm overflow-hidden">
      <CardHeader className="pb-0 pt-5 px-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-[#1D1D1F]">
              {t('kpi.collection')}
              {reportingYear ? (
                <span className="ml-2 text-base font-semibold text-[#6E6E73]">
                  {reportingYear}
                </span>
              ) : null}
            </h2>
            <p className="text-sm font-medium text-[#6E6E73] mt-1">
              {reportingYear ? t('matrix.hint') : t('matrix.allYears')}
            </p>
          </div>
          <div className="flex items-center gap-6">
            <div className="flex items-center gap-2">
              <div className="h-4 w-4 rounded-full bg-[#34C759]" />
              <span className="text-sm font-semibold text-[#1D1D1F]">{t('status.complete')}</span>
            </div>
            <div className="flex items-center gap-2">
              <div className="h-4 w-4 rounded-full bg-[#FF9500]" />
              <span className="text-sm font-semibold text-[#1D1D1F]">{t('status.incomplete')}</span>
            </div>
            <div className="flex items-center gap-2">
              <div className="h-4 w-4 rounded-full bg-[#FF3B30]" />
              <span className="text-sm font-semibold text-[#1D1D1F]">{t('status.missing')}</span>
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0 mt-4">
        <ScrollArea className="w-full">
          <div style={{minWidth: `max(1000px, ${20 + columns.length * 6.5}rem)`}}>
            <div className="grid gap-x-2 px-6 py-2 text-center text-xs font-semibold" style={{gridTemplateColumns: gridTemplate}}>
              <span />
              {headingSpans(columns, c => c.scope).map(span =>
                <span className="border-b" key={span.key} style={{gridColumn: `span ${span.count}`}}>{labels("scope", {scope:span.key})}</span>)}
              <span /><span />
              {headingSpans(columns, c => c.group).map((span, i) =>
                <span key={i} style={{gridColumn: `span ${span.count}`}}>{span.key && labels(span.key)}</span>)}
              <span />
            </div>
            <div
              className="grid gap-2 px-6 py-3 bg-[#F5F5F7] border-y border-[#E5E5EA]"
              style={{ gridTemplateColumns: gridTemplate }}
            >
              <div className="text-xs font-bold text-[#6E6E73] uppercase tracking-wider">
                {t('matrix.subsidiary')}
              </div>
              {columns.map(({key:cat}) => (
                <div 
                  key={cat} 
                  className="break-words text-center text-xs font-semibold text-[#6E6E73]"
                  title={cat === "processEmissions" ? labels(cat) : words.category(cat)}
                >
                  {cat === "processEmissions" ? labels(cat) : words.category(cat)}
                </div>
              ))}
              <div />
            </div>

            {/* Data Rows */}
            <div className="divide-y divide-[#E5E5EA]">
              {rows.map((row) => {
                const byLocation = row.trackingGranularity === 'location';

                return (
                  <div
                    key={row.subsidiaryId}
                    className="grid items-center gap-2 px-6 py-3 transition-colors duration-200 hover:bg-[#F5F5F7] group"
                    style={{ gridTemplateColumns: gridTemplate }}
                  >
                    {/* Subsidiary Info */}
                    <button
                      onClick={() => onSubsidiaryClick(row)}
                      className="flex flex-col items-start text-left pr-3"
                    >
                      <span className="font-bold text-[#1D1D1F] group-hover:text-[#007AFF] transition-colors text-sm">
                        {row.subsidiaryName}
                      </span>
                      <div className="flex items-center gap-2 mt-1">
                        <span className={cn(
                          'text-sm font-bold tabular-nums font-mono',
                          // A row with no category the reader may see is neutral, not 0 %.
                          completionRate(row) === null ? 'text-[#8E8E93]' : getCompletionColor(completionRate(row)!)
                        )}>
                          {formatNumber(row.completeCount, locale)}/{formatNumber(row.categoryCount, locale)}
                        </span>
                        <span className="text-xs font-medium text-[#8E8E93]">
                          {sectorLabel(row.sector, otherSector)}
                        </span>
                      </div>
                      {/* Which rule this row is measured by. Two subsidiaries
                          can show the same fraction and mean different things,
                          and without this the user has no way to tell. */}
                      {byLocation && (
                        <span className="mt-0.5 text-[10px] font-medium text-[#8E8E93]">
                          {row.locationCount === 1
                            ? t('matrix.perLocationOne', { count: formatNumber(1, locale) })
                            : t('matrix.perLocationMany', { count: formatNumber(row.locationCount, locale) })}
                        </span>
                      )}
                    </button>

                    {/* Status Cells */}
                    {/* One cell per column, by category: a category the
                        reader may not see in this company is left blank. */}
                    {columns.map(({key}) => {
                      if (key === "processEmissions") return (
                        <div key={key} className="rounded bg-muted p-1 text-center text-xs text-muted-foreground">
                          <span className="sr-only">{row.subsidiaryName} · {labels(key)} · </span>
                          <span>{labels("outsideBoundary")}</span>
                        </div>
                      );
                      const cell = row.cells.find(item => item.category === key);
                      return cell ? (
                        <StatusCell
                          key={`${row.subsidiaryId}-${cell.category}`}
                          cell={cell}
                          responsible={row.designatedPerson ?? '—'}
                          reportingYear={reportingYear}
                          label={`${row.subsidiaryName} ${words.category(cell.category)}`}
                          links={cellLinks(row, cell.category)}
                          compact
                        />
                      ) : (
                        <div key={`${row.subsidiaryId}-${key}`} aria-hidden />
                      );
                    })}

                    {/* Row Action */}
                    <button
                      onClick={() => onSubsidiaryClick(row)}
                      className="flex items-center justify-center text-[#8E8E93] hover:text-[#007AFF] transition-colors"
                    >
                      <ChevronRight className="h-5 w-5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
      </CardContent>
    </Card>
  );
}
