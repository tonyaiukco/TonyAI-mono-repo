// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { useAuthStore, useReportingContextStore } from '@/lib/store';
import { DASHBOARD_REFRESH } from '@/lib/dashboard-navigation';
import type { AuthUser, DashboardSummary } from '@/lib/types';
import { MESSAGES } from '@/messages';
import CarbonDashboard from './page';

const router = { push: vi.fn() };
const context = { year: 2025 };
const pending = () => new Promise(() => {});
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/use-reporting-context', () => ({
  useReportingContext: () => ({ status: 'ready', key: '2025', context }),
}));
vi.mock('@/lib/use-sign-out', () => ({ useSignOut: () => vi.fn() }));
vi.mock('@/components/auth/onboarding-gate', () => ({ useGateAccount: () => null }));
vi.mock('@/components/dashboard/sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/dashboard/alerts-panel', () => ({ AlertsPanel: () => null }));
vi.mock('@/components/dashboard/subsidiary-detail', () => ({ SubsidiaryDetail: () => null }));
vi.mock('@/components/dashboard/emissions-charts', () => ({ EmissionsCharts: () => null }));
vi.mock('@/components/reporting-context/reporting-context-bar', () => ({ ReportingContextBar: () => null }));
vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  api: {
    me: () => pending(),
    kpi: vi.fn(() => pending()),
    listSubsidiaries: vi.fn(() => pending()),
    reportingMatrix: vi.fn(() => pending()),
    reportingSummary: vi.fn(() => pending()),
    dashboardCompleteness: vi.fn(),
    dashboardDetails: vi.fn(),
  },
}));

function account(id: string, company: string) {
  return {
    id,
    role: 'standard_user',
    selectedMembership: company,
    memberships: [{ key: company, kind: 'company', subsidiaryId: company, role: 'standard_user' }],
  } as AuthUser;
}
it.each(['user', 'membership', 'viewedId'])(
  'discards the open Sheet and late refresh when %s alone changes',
  async (change) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const store = useReportingContextStore.getState();
    const totals = { completedDue: 0, completedYear: 0, due: 12, expectedYear: 12, rate: 0 };
    function answer(name: string): { context: typeof context; data: DashboardSummary } {
      return {
        context,
        data: {
          reportingYear: 2025,
          asOf: '2026-01-01',
          totals,
          unconfirmedLocations: [],
          rows: [
            {
              rowId: 'A',
              rowKind: 'company',
              name,
              parent: null,
              totals,
              cells: [{ ...totals, displayCategory: 'Electricity', state: 'missing' }],
            },
          ],
        },
      };
    }
    vi.clearAllMocks();
    let late!: (value: ReturnType<typeof answer>) => void;
    let current!: typeof late;
    vi.mocked(api.dashboardCompleteness)
      .mockResolvedValueOnce(answer('Original'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            late = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            current = resolve;
          }),
      );
    vi.mocked(api.dashboardDetails).mockResolvedValueOnce({
      context,
      data: {
        rowId: 'A',
        rowKind: 'company',
        displayCategory: 'Electricity',
        reportingYear: 2025,
        pending: [],
        nextCursor: null,
        missing: [
          {
            kind: 'location_month',
            period: 'January',
            category: 'Electricity',
            reportingYear: 2025,
            subsidiaryId: 'A',
            subsidiaryName: 'Original',
            locationId: null,
            locationName: null,
            activityType: null,
            reason: 'no_record',
            entry: 'eligible',
          },
        ],
      },
    });
    try {
      useAuthStore.setState({ user: account('first', 'A'), loaded: true });
      store.selectMembership('first', 'one', 'org');
      await act(async () =>
        root.render(
          <IntlProvider locale="en" messages={MESSAGES.en} timeZone="UTC">
            <CarbonDashboard />
          </IntlProvider>,
        ),
      );
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>('button[aria-label*="Original"][aria-label*="Electricity"]')!
          .click(),
      );
      expect(document.querySelector('[role=dialog] a')).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(new Event(DASHBOARD_REFRESH));
      });
      expect(api.dashboardCompleteness).toHaveBeenCalledTimes(2);
      await act(async () => {
        if (change === 'membership') store.selectMembership('first', 'two', 'org');
        else
          useAuthStore.setState({ user: change === 'user' ? account('second', 'A') : account('first', 'B') });
      });
      expect(document.querySelector('[role=dialog]')).toBeNull();
      expect(host.textContent).not.toContain('Original');
      for (const read of [api.kpi, api.listSubsidiaries, api.reportingSummary, api.reportingMatrix])
        expect(read).toHaveBeenCalledTimes(2);
      await act(async () => current(answer('Current company')));
      await act(async () => late(answer('Stale company')));
      expect(host.textContent).toContain('Current company');
      expect(host.textContent).not.toContain('Stale company');
      expect(document.querySelector('[role=dialog] a')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
