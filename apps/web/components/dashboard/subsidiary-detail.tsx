'use client';

import { sectorLabel } from '@/lib/vocabulary';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';
import type { Category, DataStatus, TrackingMatrixRow } from '@/lib/types';
import { InvoiceCoverageGrid } from './invoice-coverage-grid';
import { reviewBadge } from '@/lib/completeness-view';
import { useCompletenessCopy, useRecordWords } from '@/lib/i18n/hooks';
import { formatNumber } from '@/lib/i18n/number';
import { formatTimeAgo } from '@/lib/i18n/relative-time';
import { scope12Total, completionRate } from '@/lib/dashboard-view';
import { useLocale, useTranslations } from 'use-intl';
import { Progress } from '@/components/ui/progress';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Building2,
  Factory,
  CheckCircle2,
  AlertCircle,
  XCircle,
  Clock,
  User,
  FileText,
} from 'lucide-react';
import { cn } from '@/lib/utils';

interface SubsidiaryDetailProps {
  emissionsStatus?: "loading" | "error" | "ready";
  scope3Only?: boolean;
  annualCompany?: import("@/lib/types").DashboardRow;
  /** The matrix row, not the mock view model — the invoice grid needs
   *  `trackingGranularity` and the per-cell `coverage`, both of which
   *  `matrixToSubsidiaries` drops. */
  row: TrackingMatrixRow | null;
  /** Null when the matrix was fetched without a year; the invoice rule is
   *  per-year, so the grid is not offered in that case. */
  reportingYear: number | null;
  open: boolean;
  onClose: () => void;
  /** Whether this seat may create activity records at all. */
  canEnter?: boolean;
  /** Route to Data Entry for one open slot (location + month + category). */
  onSlotClick?: (params: {
    subsidiaryId: string;
    category: Category;
    locationId: string;
    month: string;
  }) => void;
}

// TonyAI Premium Status Colors
const STATUS_COLORS = {
  complete: { 
    bg: '#A9D8B8', 
    text: '#2F6B45',
    bgLight: 'bg-[#A9D8B8]/20',
  },
  incomplete: { 
    bg: '#F6DFA1', 
    text: '#8A641C',
    bgLight: 'bg-[#F6DFA1]/20',
  },
  missing: { 
    bg: '#F2B8B5', 
    text: '#8A3D3B',
    bgLight: 'bg-[#F2B8B5]/20',
  },
};

const statusConfig: Record<DataStatus, { 
  icon: React.ElementType; 
  color: string;
  bgClass: string;
}> = {
  complete: { 
    icon: CheckCircle2, 
    color: STATUS_COLORS.complete.text, 
    bgClass: STATUS_COLORS.complete.bgLight,
  },
  incomplete: { 
    icon: AlertCircle, 
    color: STATUS_COLORS.incomplete.text, 
    bgClass: STATUS_COLORS.incomplete.bgLight,
  },
  missing: { 
    icon: XCircle, 
    color: STATUS_COLORS.missing.text, 
    bgClass: STATUS_COLORS.missing.bgLight,
  },
};

export function SubsidiaryDetail({
  annualCompany,
  scope3Only,
  emissionsStatus,
  row,
  reportingYear,
  open,
  onClose,
  canEnter = false,
  onSlotClick,
}: SubsidiaryDetailProps) {
  const otherSector = useTranslations("onboarding")("sectorGroups.suggestions.other");
  const tDashboard = useTranslations("dashboard");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const words = useRecordWords();
  const count = (n: number) => formatNumber(n, locale);
  const completenessCopy = useCompletenessCopy();
  if (annualCompany && reportingYear)
    return (
      <Sheet open={open} onOpenChange={onClose}>
        <SheetContent className="w-full overflow-y-auto bg-white sm:max-w-[450px]">
          <SheetHeader>
            <SheetTitle>{annualCompany.name}</SheetTitle>
            <SheetDescription>
              {tDashboard("overview.title")} · {reportingYear}
            </SheetDescription>
          </SheetHeader>
          <div className="space-y-4 p-5 text-sm">
            {emissionsStatus === "loading" ? (
              <p role="status">{tCommon("loading")}</p>
            ) : emissionsStatus === "error" ? (
              <p role="alert">{tDashboard("overview.loadFailed")}</p>
            ) : scope3Only ? (
              <p className="text-muted-foreground" data-testid="drawer-not-covered">
                {tDashboard("notCovered")}
              </p>
            ) : row ? (
              row.cells.map((c) => (
                <div key={c.category} className="flex justify-between">
                  {words.category(c.category)}
                  <span>{c.tCo2e == null ? "—" : tDashboard("tonnes", { value: count(c.tCo2e) })}</span>
                </div>
              ))
            ) : (
              <p>{tDashboard("strip.noData")}</p>
            )}
            <h3>{tDashboard("drawer.invoiceGrid")}</h3>
            <InvoiceCoverageGrid
              subsidiaryId={annualCompany.rowId}
              subsidiaryName={annualCompany.name}
              reportingYear={reportingYear}
              canEnter={canEnter}
              onSlotClick={(slot) => onSlotClick?.({ ...slot, subsidiaryId: annualCompany.rowId })}
            />
          </div>
        </SheetContent>
      </Sheet>
    );
  if (!row) return null;

  // Null when the row holds no category the reader may see (shown as "—").
  const rate = completionRate(row);
  // Not covered (a Scope 3 selection) reads as a word, never 0 tCO₂e.
  const total = scope12Total(row);
  const totalCalculated = row.cells.filter((c) => c.tCo2e !== null).length;
  const byLocation = row.trackingGranularity === "location";

  const getCompletionColor = (rate: number) => {
    if (rate >= 75) return STATUS_COLORS.complete.text;
    if (rate >= 50) return STATUS_COLORS.incomplete.text;
    return STATUS_COLORS.missing.text;
  };

  return (
    <Sheet open={open} onOpenChange={onClose}>
      <SheetContent className="w-full border-border bg-white sm:max-w-[450px]">
        <SheetHeader className="space-y-4">
          <div className="flex items-start gap-4">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
              <Building2 className="h-6 w-6 text-primary" />
            </div>
            <div className="flex-1">
              <SheetTitle className="text-xl text-foreground">{row.subsidiaryName}</SheetTitle>
              <SheetDescription className="flex items-center gap-2 text-muted-foreground">
                <span>{sectorLabel(row.sector, otherSector)}</span>
                <span>•</span>
                <span>
                  {!byLocation
                    ? tDashboard("drawer.wholeCompany")
                    : row.locationCount === 1
                      ? tDashboard("drawer.perLocationOne", { count: count(1) })
                      : tDashboard("drawer.perLocationMany", { count: count(row.locationCount) })}
                </span>
              </SheetDescription>
            </div>
          </div>
        </SheetHeader>

        <ScrollArea className="mt-6 h-[calc(100vh-180px)] pr-4">
          <div className="space-y-6">
            {/* Overall Progress */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-foreground">{tDashboard("drawer.overall")}</span>
                <span
                  className="text-sm font-semibold tabular-nums"
                  style={rate === null ? undefined : { color: getCompletionColor(rate) }}
                >
                  {rate === null ? "—" : tDashboard("percent", { value: rate })}
                </span>
              </div>
              <Progress value={rate ?? 0} className="h-2.5" />
            </div>

            {/* Quick Stats */}
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-border bg-secondary/50 p-4">
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Factory className="h-4 w-4" />
                  <span className="text-xs">{tDashboard("totalLabel")}</span>
                </div>
                {total === null ? (
                  <p
                    className="mt-1.5 text-lg font-semibold text-muted-foreground"
                    data-testid="drawer-not-covered"
                  >
                    {tDashboard("notCovered")}
                  </p>
                ) : (
                  <p className="mt-1.5 text-lg font-semibold text-foreground tabular-nums">
                    {formatNumber(total, locale, { maximumFractionDigits: 0 })}
                    <span className="ml-1 text-xs font-normal text-muted-foreground font-sans">
                      {tCommon("tco2e")}
                    </span>
                  </p>
                )}
              </div>
              <div className="rounded-xl border border-border bg-secondary/50 p-4">
                <div className="flex items-center gap-2 text-muted-foreground">
                  <CheckCircle2 className="h-4 w-4" />
                  <span className="text-xs">{tDashboard("drawer.calculated")}</span>
                </div>
                <p className="mt-1.5 text-lg font-semibold text-foreground tabular-nums">
                  {count(totalCalculated)}
                  <span className="ml-1 text-xs font-normal text-muted-foreground font-sans">
                    {tDashboard("drawer.ofCategories", { count: count(row.categoryCount) })}
                  </span>
                </p>
              </div>
            </div>

            <Separator className="bg-border" />

            {/* Category Breakdown */}
            <div className="space-y-3">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <FileText className="h-4 w-4" />
                {tDashboard("drawer.categoryStatus")}
              </h3>
              <div className="space-y-2">
                {row.cells.map((cat) => {
                  const config = statusConfig[cat.status];
                  const Icon = config.icon;
                  // Same unit the cell tooltip and the drill-down chose.
                  const awaiting = reviewBadge(
                    {
                      awaitingReviewSlots: cat.coverage?.awaitingReviewSlots,
                      awaitingReviewRecords: cat.awaitingReviewRecords,
                    },
                    completenessCopy,
                  );

                  return (
                    <div
                      key={cat.category}
                      className="flex items-center justify-between rounded-xl border border-border bg-white p-3.5 hover:bg-secondary/30 transition-colors duration-150"
                    >
                      <div className="flex items-center gap-3">
                        <Icon className="h-4 w-4" style={{ color: config.color }} />
                        <div>
                          <p className="text-sm font-medium text-foreground">
                            {words.category(cat.category)}
                          </p>
                          <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            <User className="h-3 w-3" />
                            <span>{row.designatedPerson ?? "—"}</span>
                            {cat.lastUpdate && (
                              <>
                                <span>•</span>
                                <Clock className="h-3 w-3" />
                                <span>{formatTimeAgo(cat.lastUpdate, locale)}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="text-right">
                        {cat.coverage ? (
                          <div>
                            <p className="text-sm font-semibold text-foreground tabular-nums">
                              {count(cat.coverage.covered)}/{count(cat.coverage.required)}
                            </p>
                            <p className="text-[10px] text-muted-foreground">
                              {tDashboard("drawer.invoices")}
                            </p>
                          </div>
                        ) : cat.tCo2e !== null ? (
                          <div>
                            <p className="text-sm font-semibold text-primary tabular-nums">
                              {formatNumber(Math.round(cat.tCo2e), locale)}
                            </p>
                            <p className="text-[10px] text-muted-foreground">{tCommon("tco2e")}</p>
                          </div>
                        ) : (
                          <Badge
                            variant="outline"
                            className={cn("text-[10px] rounded-lg border-0", config.bgClass)}
                            style={{ color: config.color }}
                          >
                            {tDashboard(`drawer.status.${cat.status}`)}
                          </Badge>
                        )}
                        {/* The verdict beside it may read Partial for a
                            category whose data is entirely keyed in — WP19 —
                            and this is the only place in the drawer that can
                            say which of the two it is. */}
                        {awaiting && (
                          <p className="mt-1 text-[10px] font-medium text-[#92400E]">{awaiting}</p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <Separator className="bg-border" />

            {/* Which invoices are in, and which are missing (round-1 DASH-3).
                Only offered for a location-measured subsidiary on a year-scoped
                matrix — the rule is `locations × 12 months` for ONE year, and
                offering a grid the numbers cannot support would be worse than
                offering none. */}
            {byLocation && reportingYear !== null && (
              <div className="space-y-3">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <AlertCircle className="h-4 w-4" style={{ color: STATUS_COLORS.incomplete.text }} />
                  {tDashboard("drawer.invoiceGrid")}
                </h3>
                <InvoiceCoverageGrid
                  subsidiaryId={row.subsidiaryId}
                  subsidiaryName={row.subsidiaryName}
                  reportingYear={reportingYear}
                  canEnter={canEnter}
                  onSlotClick={({ category, locationId, month }) =>
                    onSlotClick?.({
                      subsidiaryId: row.subsidiaryId,
                      category,
                      locationId,
                      month,
                    })
                  }
                />
              </div>
            )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
