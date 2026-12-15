'use client';

import { useLocale, useTranslations } from 'use-intl';
import { KPIData } from '@/lib/types';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/number';
import { compactTonnes } from '@/lib/dashboard-view';
import { ArrowUpRight, ArrowDownRight } from 'lucide-react';

interface KPICardsProps {
  data: KPIData;
  /** The year the completeness figures describe. They come from the tracking
   *  matrix, which is scoped to one year — and the matrix card below this strip
   *  carries the same title WITH a year, so leaving this one bare puts two
   *  identically-titled blocks on the page, only one of them dated. */
  reportingYear?: number | null;
  /** How many rows are measured by the WP17 invoice rule. The completion
   *  percentage means something different for those, so the card says so. */
  byLocationCount?: number;
  /** A Scope 3-only selection: Scope 1, 2 and the total read "Not covered",
   *  never a 0 the inventory did not measure (LP4-03 K4; `architect` P2). */
  scope3Only?: boolean;
}

interface EmissionsCardProps {
  label: string;
  /** null = not covered by this selection: a word, not a 0. */
  value: number | null;
  /** null = no prior-period data yet; the trend badge shows "—". */
  trend: number | null;
  description: string;
  highlight?: boolean;
  scopeColor?: string;
}

function EmissionsCard({ label, value, trend, description, highlight = false, scopeColor }: EmissionsCardProps) {
  const t = useTranslations('dashboard');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const isPositiveTrend = (trend ?? 0) > 0;
  const TrendIcon = isPositiveTrend ? ArrowUpRight : ArrowDownRight;

  return (
    <div className={cn(
      'rounded-xl border p-5 transition-all duration-200',
      highlight 
        ? 'bg-white border-primary/40 shadow-md' 
        : 'bg-white border-border hover:border-primary/30 hover:shadow-sm'
    )}>
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2">
            {scopeColor && (
              <div className="h-3 w-3 rounded-full" style={{ backgroundColor: scopeColor }} />
            )}
            <p className="text-sm font-semibold text-[#1D1D1F]">{label}</p>
          </div>
          {value === null ? (
            <p className="mt-3 text-2xl font-bold tracking-tight text-[#6E6E73]" data-testid="kpi-not-covered">
              {t('notCovered')}
            </p>
          ) : (
            <div className="flex items-baseline gap-2 mt-3">
              <span className={cn(
                'text-4xl font-bold tabular-nums tracking-tight',
                highlight ? 'text-primary' : 'text-[#1D1D1F]'
              )}>
                {compactTonnes(value, { t, locale })}
              </span>
              <span className="text-sm font-medium text-[#6E6E73]">{tCommon('tco2e')}</span>
            </div>
          )}
          <p className="text-sm text-[#6E6E73] mt-2 font-medium">{description}</p>
        </div>
        {trend === null ? (
          <div
            className="flex items-center gap-1 rounded-full bg-[#F5F5F7] px-3 py-1.5 text-sm font-semibold text-[#8E8E93]"
            title={t('kpi.trendPending')}
          >
            <span>—</span>
          </div>
        ) : (
          <div className={cn(
            'flex items-center gap-1 rounded-full px-3 py-1.5 text-sm font-semibold',
            isPositiveTrend
              ? 'bg-[#FEE2E2] text-[#B91C1C]'
              : 'bg-[#D1F2EB] text-[#1D7A5F]'
          )}>
            <TrendIcon className="h-4 w-4" />
            <span>{t('percent', { value: formatNumber(Math.abs(trend), locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</span>
          </div>
        )}
      </div>
    </div>
  );
}

export function KPICards({ data, scope3Only = false }: KPICardsProps) {
  const t = useTranslations('dashboard');
  return (
    <div className="space-y-5">
      {/* Emissions KPIs - Executive Level */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        <EmissionsCard
          label={t('kpi.scope1')}
          value={scope3Only ? null : data.emissions.scope1}
          trend={data.emissions.scope1Trend}
          description={scope3Only ? t('outsideSelection') : t('kpi.scope1Description')}
          scopeColor="#34C759"
        />
        <EmissionsCard
          label={t('kpi.scope2')}
          value={scope3Only ? null : data.emissions.scope2}
          trend={data.emissions.scope2Trend}
          description={scope3Only ? t('outsideSelection') : t('kpi.scope2Description')}
          scopeColor="#007AFF"
        />
        <EmissionsCard
          label={t('totalLabel')}
          value={scope3Only ? null : data.emissions.total}
          trend={data.emissions.totalTrend}
          description={scope3Only ? t('totalScope3Only') : t('totalDescription')}
          highlight
        />
      </div>
      
    </div>
  );
}
