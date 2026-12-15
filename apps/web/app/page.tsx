'use client';

import { sectorLabel } from '@/lib/vocabulary';
import { Suspense, useCallback, useState, useMemo, useEffect } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { useRouter } from 'next/navigation';
import { Sidebar } from '@/components/dashboard/sidebar';
import { SignOutButton } from '@/components/dashboard/sign-out-button';
import { KPICards } from '@/components/dashboard/kpi-cards';
import { TrackingMatrix, AnnualProgressCard } from '@/components/dashboard/annual-matrix';
import { useDashboardRead } from '@/lib/use-dashboard-read';
import { untilIstanbulMidnight } from '@/lib/dashboard-calendar';
import { useReportingContextStore } from '@/lib/store';
import { DASHBOARD_REFRESH } from '@/lib/dashboard-navigation';
import { AlertsPanel } from '@/components/dashboard/alerts-panel';
import { EmissionsCharts } from '@/components/dashboard/emissions-charts';
import { SubsidiaryDetail } from '@/components/dashboard/subsidiary-detail';
import { selectsScope3Only } from '@/lib/report-coverage-view';
import { ReportingContextBar, ReportingContextInvalid } from '@/components/reporting-context/reporting-context-bar';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Building2,
  CheckCircle2,
  Clock,
  Globe,
  Search,
} from 'lucide-react';
import { api } from '@/lib/api';
import { useAuthStore } from '@/lib/store';
import { useGateAccount } from '@/components/auth/onboarding-gate';
import { companiesInView, viewedCompanyId } from '@/lib/select-company-view';
import { useReportingContext } from '@/lib/use-reporting-context';
import { useStableErrorToast } from '@/lib/i18n/hooks';
import { formatNumber } from '@/lib/i18n/number';
import {
  buildKpiData,
  matrixToSubsidiaries,
  reportingCompanies,
} from '@/lib/dashboard-view';
import { CATEGORY_SCOPE_MAP, mayAuthorRecords } from '@/lib/types';
import type {
  Category,
  DashboardKpi,
  DashboardRow,
} from '@/lib/types';
import { useSignOut } from "@/lib/use-sign-out";

const statusClass: Record<string, string> = {
  active: 'bg-emerald-500/15 text-emerald-600 border-emerald-500/30',
  pending: 'bg-amber-500/15 text-amber-600 border-amber-500/30',
  inactive: 'bg-red-500/15 text-red-600 border-red-500/30',
};

/** `useReportingContext` reads the URL (`useSearchParams`), which Next wants under a Suspense boundary. */
export default function CarbonDashboard() {
  return (
    <Suspense fallback={null}>
      <CarbonDashboardInner />
    </Suspense>
  );
}

function CarbonDashboardInner() {
  const locale = useLocale();
  const otherSector = useTranslations('onboarding')('sectorGroups.suggestions.other');
  const tRoles = useTranslations('users');
  const router = useRouter();
  const signOut = useSignOut();
  const { user, setUser } = useAuthStore();
  // phase3 (design D4): a company other than the root selected — the register
  // and the selection bar offer that company alone.
  const gateAccount = useGateAccount();
  const viewedId = viewedCompanyId(user ?? gateAccount);
  // LP3-02 N1: the one reporting selection, carried in the URL.
  const tContext = useTranslations('reportingContext');
  const tDashboard = useTranslations('dashboard');
  const tSubsidiaryStatus = useTranslations('subsidiaryStatus');
  const tCategory = useTranslations('categories');
  const tCommon = useTranslations('common');
  // Stable: `loadDashboard` is an effect's dependency, and a language switch
  // must not reload the dashboard.
  const showError = useStableErrorToast();
  const contextView = useReportingContext();
  const contextKey = contextView.status === 'ready' ? contextView.key : null;
  const context = useMemo(
    () => (contextView.status === 'ready' ? contextView.context : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [contextKey],
  );

  const membership = useReportingContextStore((state) => state.membership);
  const identity = useMemo(
    () => ({ membership, viewedId, id: user?.id, context }),
    [membership, viewedId, user?.id, context],
  );
  // Counters are scoped by the active session, even though kpi has no parameters.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const counters = useDashboardRead(useCallback(() => api.kpi(), [identity]));
  const register = useDashboardRead(
    useCallback(
      async () => companiesInView(reportingCompanies(await api.listSubsidiaries()), identity.viewedId),
      [identity],
    ),
  );
  const annual = useDashboardRead(
    useCallback(
      async () => (identity.context ? (await api.dashboardCompleteness(identity.context)).data : null),
      [identity],
    ),
  );
  const emissions = useDashboardRead(
    useCallback(async () => {
      if (!identity.context) return null;
      const [summary, matrix] = await Promise.all([
        api.reportingSummary(identity.context),
        api.reportingMatrix(identity.context),
      ]);
      return { summary: summary.data, matrix: matrix.data };
    }, [identity]),
  );
  const kpi = counters.data ?? null;
  const subsidiaries = useMemo(() => register.data ?? [], [register.data]);
  const subsidiariesKnown = !!register.data;
  const loading = !register.source;
  const matrix = emissions.data?.matrix;
  const summary = emissions.data?.summary;
  const [searchQuery, setSearchQuery] = useState('');
  const [selected, setSelected] = useState<{ identity: typeof identity; id: string } | null>(null);
  if (selected && selected.identity !== identity) setSelected(null);
  const company = annual.data?.rows.find((row) => row.rowKind === 'company' && row.rowId === selected?.id);
  const stale = [register, counters, annual, emissions].some((r) => r.error);
  const feedback = (r: { source?: unknown; error?: boolean; load: () => void }) =>
    r.error ? (
      <p role="alert">
        {tDashboard('annual.error')}{' '}
        <button className="underline" onClick={() => r.load()}>
          {tDashboard('annual.retry')}
        </button>
      </p>
    ) : !r.source ? (
      <p role="status">{tCommon('loading')}</p>
    ) : null;
  const { load: loadAnnual } = annual,
    { load: loadRegister } = register,
    { load: loadCounters } = counters,
    { load: loadEmissions } = emissions;
  const loadDashboard = useCallback(
    (silent = false) => {
      loadAnnual(silent);
      loadRegister(silent);
      loadCounters(silent);
      loadEmissions(silent);
    },
    [loadAnnual, loadRegister, loadCounters, loadEmissions],
  );

  useEffect(() => {
    api
      .me()
      .then(setUser)
      .catch(showError);
  }, [setUser, showError]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      timer = setTimeout(() => {
        loadAnnual(true);
        schedule();
      }, untilIstanbulMidnight(new Date()));
    }
    schedule();
    return () => clearTimeout(timer);
  }, [loadAnnual]);

  /**
   * Refresh when the tab comes back into focus (round-1 DASH-1).
   *
   * These figures are computed from data changed on OTHER pages — add a location
   * on Subsidiaries and this page, if it is sitting open in another tab, keeps
   * yesterday's count with nothing to invalidate it. Navigating here already
   * remounts and refetches; this covers the case navigation does not.
   */
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === 'visible') void loadDashboard(true);
    };
    const refresh = () => { void loadDashboard(true); };
    window.addEventListener(DASHBOARD_REFRESH, refresh);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener(DASHBOARD_REFRESH, refresh);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [loadDashboard]);

  const filteredSubsidiaries = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase(locale);
    if (!q) return subsidiaries;
    return subsidiaries.filter((s) =>
      [s.legalName, s.tradingName, s.location, s.sector, s.sector && sectorLabel(s.sector, otherSector), s.geographyCode]
        .filter(Boolean)
        .some((v) => (v as string).toLocaleLowerCase(locale).includes(q)),
    );
  }, [subsidiaries, searchQuery, locale, otherSector]);

  // Live Emissions Overview view models, mapped from the aggregation endpoints.
  const matrixSubsidiaries = useMemo(
    () => (matrix ? matrixToSubsidiaries(matrix) : []),
    [matrix],
  );
  // Scope 1 + 2 is not covered by a Scope 3 selection: the cards and the chart say so, never 0.
  const scope3Only = !!context && selectsScope3Only(context, (c) => CATEGORY_SCOPE_MAP[c as Category]);
  // The card's locations are the selection's: with one subsidiary selected,
  // GET /kpi's total for every accessible subsidiary would sit beside
  // "1 company". Both count every location a subsidiary owns.
  const selectedLocations =
    context?.subsidiaryId !== undefined
      ? (matrix?.rows.reduce((n, row) => n + row.locationCount, 0) ?? null)
      : (kpi?.totalLocations ?? null);
  const emissionsKpiData = useMemo(
    () =>
      summary && matrix
        ? buildKpiData(summary, matrix, selectedLocations)
        : null,
    [summary, matrix, selectedLocations],
  );
  // A scope or category narrows the overview to an extract of the year.
  const filterLabel = context
    ? [
        context.scope !== undefined ? tContext('scopeValue', { scope: context.scope }) : null,
        context.category !== undefined ? tCategory(context.category) : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const selectedRow=matrix?.rows.find(row=>row.subsidiaryId===company?.rowId)??null;
  const handleMatrixSubsidiaryClick=(row:DashboardRow)=>setSelected({identity,id:row.rowId});

  /**
   * An open invoice slot names the location, the month and the category, so the
   * deep link can carry all three. The matrix cell can only offer category +
   * year, which is why Data Entry answers it with "several records exist, pick
   * one" — from the grid there is nothing left to guess.
   */
  const handleSlotClick = ({
    subsidiaryId,
    category,
    locationId,
    month,
  }: {
    subsidiaryId: string;
    category: string;
    locationId: string;
    month: string;
  }) => {
    const params = new URLSearchParams({
      subsidiaryId,
      category,
      // The year the GRID was fetched for, not the module default. Equal today;
      // the first year picker would otherwise send the user to a different year
      // than the one they were looking at.
      year: String(matrix?.reportingYear ?? context?.year),
      locationId,
      period: 'monthly',
      periodValue: month,
    });
    router.push(`/data-entry?${params.toString()}`);
  };

  async function handleLogout() {
    await signOut();
  }

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />

      <main className="ml-[280px] transition-all duration-300">
        {/* Live header */}
        <header className="sticky top-0 z-30 h-16 border-b border-[#D8D8DC] bg-[#EBEBF0]">
          <div className="flex h-16 items-center justify-between px-6">
            <div className="flex items-center gap-4">
              <h1 className="text-2xl font-semibold text-foreground" data-testid="dashboard-title">
                {tDashboard('title')}
              </h1>
              {user && (
                <span className="hidden text-sm font-medium text-[#6E6E73] md:inline">
                  {user.fullName} · {tRoles(`roles.${user.role}`)}
                </span>
              )}
            </div>

            <div className="flex items-center gap-3">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6E6E73]" />
                <Input
                  placeholder={tDashboard('searchPlaceholder')}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="h-9 w-56 rounded-lg border-[#D8D8DC] bg-[#EBEBF0] pl-9 text-sm font-medium text-[#1D1D1F] placeholder:text-[#8E8E93] focus:ring-[#1B5E3B]/40"
                />
              </div>
              <SignOutButton
                onClick={handleLogout}
                size="sm"
                className="h-9 rounded-lg border-[#D8D8DC] bg-[#EBEBF0] font-semibold text-[#1D1D1F] hover:bg-[#E0E0E5]"
              />
            </div>
          </div>
        </header>

        <div className="space-y-6 p-6">
          {/* LIVE: KPI summary from /kpi */}
          {feedback(counters) ?? <LiveKpiStrip kpi={kpi} loading={false} />}

          {/* LIVE: Subsidiary register from /subsidiaries */}
          <Card className="rounded-[18px] border-border bg-white shadow-sm">
            <CardHeader className="flex flex-row items-center justify-between px-6 pb-4 pt-5">
              <CardTitle className="text-lg font-semibold text-foreground">
                {tDashboard('register.title')}
              </CardTitle>
              {/* The badge is a claim. Once background refreshes keep failing
                  it stops being true, and a green "Live data" beside stale
                  figures is worse than no badge at all. */}
              {stale ? (
                <Badge
                  variant="outline"
                  className="gap-1.5 rounded-lg border-amber-500/30 bg-amber-500/10 text-amber-700"
                >
                  <span className="h-2 w-2 rounded-full bg-amber-500" />
                  {tDashboard('stale')}
                </Badge>
              ) : (
                <Badge
                  variant="outline"
                  className="gap-1.5 rounded-lg border-emerald-500/30 bg-emerald-500/10 text-emerald-700"
                >
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  {tDashboard('live')}
                </Badge>
              )}
            </CardHeader>
            <CardContent className="p-0">
              {register.error ? (
                feedback(register)
              ) : loading ? (
                <p className="py-12 text-center text-sm text-muted-foreground">{tCommon('loading')}</p>
              ) : subsidiaries.length === 0 ? (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  {tDashboard('register.empty')}
                </p>
              ) : filteredSubsidiaries.length === 0 ? (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  {tDashboard('register.noMatch', { query: searchQuery })}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow className="border-border bg-secondary hover:bg-transparent">
                      <TableHead className="pl-6">{tDashboard('register.columns.legalName')}</TableHead>
                      <TableHead>{tDashboard('register.columns.tradingName')}</TableHead>
                      <TableHead>{tDashboard('register.columns.location')}</TableHead>
                      <TableHead>{tDashboard('register.columns.geography')}</TableHead>
                      <TableHead>{tDashboard('register.columns.sector')}</TableHead>
                      <TableHead className="pr-6 text-right">
                        {tDashboard('register.columns.status')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredSubsidiaries.map((s) => (
                      <TableRow
                        key={s.id}
                        className="border-border transition-colors duration-150 hover:bg-secondary/50"
                      >
                        <TableCell className="pl-6 font-medium text-foreground">{s.legalName}</TableCell>
                        <TableCell className="text-muted-foreground">{s.tradingName ?? '—'}</TableCell>
                        <TableCell className="text-muted-foreground">{s.location ?? '—'}</TableCell>
                        <TableCell>
                          <Badge
                            variant="outline"
                            className="rounded-lg border-border bg-secondary/50 text-muted-foreground"
                          >
                            {s.geographyCode}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {sectorLabel(s.sector, otherSector)}
                        </TableCell>
                        <TableCell className="pr-6 text-right">
                          <Badge variant="outline" className={statusClass[s.reportingStatus]}>
                            {tSubsidiaryStatus(s.reportingStatus)}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          {/* LIVE: Emissions Overview from /emissions/summary + /emissions/tracking-matrix */}
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold text-foreground">{tDashboard('overview.title')}</h2>
              {/* The badge is a claim. Once background refreshes keep failing
                  it stops being true, and a green "Live data" beside stale
                  figures is worse than no badge at all. */}
              {stale ? (
                <Badge
                  variant="outline"
                  className="gap-1.5 rounded-lg border-amber-500/30 bg-amber-500/10 text-amber-700"
                >
                  <span className="h-2 w-2 rounded-full bg-amber-500" />
                  {tDashboard('stale')}
                </Badge>
              ) : (
                <Badge
                  variant="outline"
                  className="gap-1.5 rounded-lg border-emerald-500/30 bg-emerald-500/10 text-emerald-700"
                >
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  {tDashboard('live')}
                </Badge>
              )}
            </div>
            {contextView.status === 'ready' ? (
              <ReportingContextBar
                context={contextView.context}
                subsidiaries={subsidiariesKnown ? subsidiaries : null}
                onSelect={contextView.select}
              />
            ) : null}

            {contextView.status === 'ready' && filterLabel && (
              <p className="text-sm text-blue-800" data-testid="filtered-view">
                {tContext('filteredView', { filters: filterLabel })}
              </p>
            )}

            {contextView.status === 'invalid' ? (
              <ReportingContextInvalid invalid={contextView.invalid} onReset={contextView.reset} />
            ) : (
              <div className="space-y-6">
                {feedback(emissions) ??
                  (emissionsKpiData && <KPICards data={emissionsKpiData} scope3Only={scope3Only} />)}
                {feedback(annual)}
                {annual.data && context && (
                  <>
                    <AnnualProgressCard
                      summary={annual.data}
                      companies={matrix?.rows.length}
                      locations={selectedLocations}
                    />
                    <TrackingMatrix
                      summary={annual.data}
                      context={context}
                      legacy={matrix?.rows}
                      onCompany={handleMatrixSubsidiaryClick}
                      refresh={loadAnnual}
                    />
                  </>
                )}
                <div className="grid gap-6 lg:grid-cols-3">
                  <div className="lg:col-span-1">
                    <AlertsPanel companyId={context?.subsidiaryId ?? viewedId ?? null} />
                  </div>
                  <div className="lg:col-span-2">
                    {matrix && <EmissionsCharts subsidiaries={matrixSubsidiaries} notCovered={scope3Only} />}
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      {/* Drill-down detail sheet — reads the matrix row, and fetches the
          per-location invoice grid on open (round-1 DASH-3). */}
      <SubsidiaryDetail
        row={selectedRow}
        annualCompany={company}
        scope3Only={scope3Only}
        emissionsStatus={!emissions.source ? 'loading' : emissions.error ? 'error' : 'ready'}
        reportingYear={context?.year ?? null}
        open={!!company}
        onClose={() => setSelected(null)}
        canEnter={mayAuthorRecords(user)}
        onSlotClick={handleSlotClick}
      />
    </div>
  );
}

function LiveKpiStrip({ kpi, loading }: { kpi: DashboardKpi | null; loading: boolean }) {
  const t = useTranslations('dashboard');
  const locale = useLocale();
  const cards = [
    {
      key: 'total',
      title: t('strip.totalSubsidiaries'),
      value: kpi?.totalSubsidiaries ?? 0,
      icon: <Building2 className="h-4 w-4 text-primary" />,
      hint: t('strip.accessible'),
    },
    {
      key: 'active',
      title: t('strip.active'),
      value: kpi?.activeSubsidiaries ?? 0,
      icon: <CheckCircle2 className="h-4 w-4 text-primary" />,
      hint: t('strip.activeHint'),
    },
    {
      key: 'pending',
      title: t('strip.pending'),
      value: kpi?.pendingSubsidiaries ?? 0,
      icon: <Clock className="h-4 w-4 text-primary" />,
      hint: t('strip.pendingHint'),
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
      {cards.map((c) => (
        <Card key={c.key} className="rounded-[18px] border-border bg-white shadow-sm">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {c.title}
            </CardTitle>
            {c.icon}
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold tabular-nums text-foreground">
              {loading ? '—' : formatNumber(c.value, locale)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{c.hint}</p>
          </CardContent>
        </Card>
      ))}

      {/* Geography breakdown */}
      <Card className="rounded-[18px] border-border bg-white shadow-sm">
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            {t('strip.geographies')}
          </CardTitle>
          <Globe className="h-4 w-4 text-primary" />
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="text-3xl font-bold tabular-nums text-foreground">—</div>
          ) : kpi && kpi.geographyBreakdown.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {kpi.geographyBreakdown.map((g) => (
                <Badge
                  key={g.geographyCode}
                  variant="outline"
                  className="rounded-lg border-border bg-secondary/50 font-mono text-muted-foreground"
                >
                  {g.geographyCode}
                  <span className="ml-1 font-semibold text-foreground">{formatNumber(g.count, locale)}</span>
                </Badge>
              ))}
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">{t('strip.noData')}</div>
          )}
          <p className="mt-2 text-xs text-muted-foreground">{t('strip.byRegion')}</p>
        </CardContent>
      </Card>
    </div>
  );
}

