// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import type { DashboardCell, DashboardDetails, DashboardRow } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { AnnualSheet } from './annual-sheet';

const router = { push: vi.fn() };
const show = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/i18n/hooks', async (load) => ({
  ...(await load<typeof import('@/lib/i18n/hooks')>()),
  useStableErrorToast: () => show,
}));
vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  api: { dashboardDetails: vi.fn() },
}));

beforeEach(() => {
  show.mockClear();
  router.push.mockClear();
  vi.mocked(api.dashboardDetails).mockReset();
});

it.each(['company', 'group'] as const)(
  'loads the %s selection, retries and keeps server order across tied pages',
  async (rowKind) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.createElement('div'));
    const context = { year: 2026 };
    const totals = { completedDue: 1, due: 6, completedYear: 2, expectedYear: 24, rate: 1 / 6 };
    const cell: DashboardCell = { ...totals, displayCategory: 'Electricity', state: 'incomplete' };
    const row: DashboardRow = { rowKind, rowId: 'A', name: 'North', parent: null, cells: [cell], totals };
    const selector = { rowKind, rowId: 'A', displayCategory: cell.displayCategory };
    const empty: DashboardDetails = {
      ...selector,
      reportingYear: 2026,
      missing: [],
      pending: [],
      nextCursor: null,
    };
    const target = {
      kind: 'location_month',
      period: 'January',
      reportingYear: 2026,
      category: 'Electricity',
      activityType: null,
      subsidiaryId: 'A',
      subsidiaryName: 'North',
      locationId: 'z',
      locationName: 'Zulu',
      entry: 'eligible',
    } as const;
    const read = vi.mocked(api.dashboardDetails);
    let reject!: (error: Error) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const click = async (label: string) =>
      act(async () => {
        const button = Array.from(document.querySelectorAll('button')).find((b) =>
          b.textContent?.includes(label),
        );
        expect(button).toBeDefined();
        button!.click();
      });
    try {
      await act(async () =>
        root.render(
          <IntlProvider locale="en" messages={MESSAGES.en} timeZone="UTC">
            <AnnualSheet row={row} cell={cell} context={context} close={vi.fn()} refresh={vi.fn()} />
          </IntlProvider>,
        ),
      );
      expect(read).toHaveBeenCalledWith(context, { ...selector, cursor: undefined });
      const live = document.querySelector('[aria-live="polite"]')!;
      expect(live.textContent).toContain('…');
      expect(document.body.textContent).toContain('Annual · 2 / 24');
      await act(async () => reject(new Error('offline')));
      expect(show).toHaveBeenCalledTimes(1);
      expect(router.push).not.toHaveBeenCalled();
      if (rowKind === 'company') {
        read.mockResolvedValueOnce({ context, data: empty });
        await click('Retry');
        expect(Array.from(live.querySelectorAll('section'), (s) => s.textContent)).toEqual([
          'Missing periodsNo items',
          'Awaiting approvalNo items',
        ]);
        return;
      }
      read.mockResolvedValueOnce({
        context,
        data: {
          ...empty,
          missing: [{ ...target, reason: 'no_record', requiredInput: 'site_month' }],
          pending: [{ ...target, period: 'April', recordId: 's' }],
          nextCursor: 'next',
        },
      });
      await click('Retry');
      expect(live.textContent).not.toContain('No items');
      expect(live.textContent).toContain('Enter the site and month');
      expect(live.textContent).toContain('April');
      read.mockRejectedValueOnce(new Error('continuation interrupted'));
      await click('Load more');
      expect(read).toHaveBeenLastCalledWith(context, { ...selector, cursor: 'next' });
      expect(show).toHaveBeenCalledTimes(2);
      expect(live.querySelectorAll('li')).toHaveLength(2);
      expect(live.textContent).toContain('April');
      read.mockResolvedValueOnce({
        context,
        data: {
          ...empty,
          missing: [
            { ...target, locationId: 'a', locationName: 'Alpha', reason: 'draft', recordId: 'd' },
            { ...target, period: 'February', reason: 'rejected', recordId: 'r', entry: 'read_only' },
            {
              ...target,
              period: 'March',
              reason: 'evidence_missing',
              recordId: 'u',
              entry: 'reopen_required',
            },
          ],
          pending: [{ ...target, period: 'December', recordId: 'early', reason: 'evidence_missing' }],
        },
      });
      await click('Retry');
      expect(read).toHaveBeenLastCalledWith(context, { ...selector, cursor: 'next' });
      const [missing, pending] = live.querySelectorAll('section');
      expect(Array.from(missing.querySelectorAll('li'), (li) => li.textContent)).toEqual([
        expect.stringMatching(/Zulu.*January.*No record/),
        expect.stringMatching(/Alpha.*January.*Draft/),
        expect.stringMatching(/February.*Rejected.*Read only/),
        expect.stringMatching(/March.*Required evidence missing.*Reopening required/),
      ]);
      expect(Array.from(missing.querySelectorAll('a'), (link) => link.href)).toEqual([
        expect.stringContaining('locationId=z'),
        expect.stringContaining('recordId=d'),
      ]);
      expect(pending.querySelector('a')).toBeNull();
      expect(Array.from(pending.querySelectorAll('li'), (li) => li.textContent)).toEqual([
        expect.stringMatching(/April$/),
        expect.stringMatching(/December.*Evidence missing/),
      ]);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it('ignores a late detail response after the selected company changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const context = { year: 2025 };
  const totals = { completedDue: 0, completedYear: 0, due: 12, expectedYear: 12, rate: 0 };
  const cell: DashboardCell = { ...totals, displayCategory: 'Electricity', state: 'missing' };
  const render = (id: string) =>
    act(async () =>
      root.render(
        <IntlProvider locale="en" messages={MESSAGES.en} timeZone="UTC">
          <AnnualSheet
            row={{ rowKind: 'company', rowId: id, name: id, cells: [cell], parent: null, totals }}
            cell={cell}
            context={context}
            close={vi.fn()}
            refresh={vi.fn()}
          />
        </IntlProvider>,
      ),
    );
  function response(id: string): Awaited<ReturnType<typeof api.dashboardDetails>> {
    return {
      context,
      data: {
        rowKind: 'company',
        rowId: id,
        displayCategory: 'Electricity',
        reportingYear: 2025,
        nextCursor: null,
        pending: [],
        missing: [
          {
            kind: 'location_month',
            period: 'January',
            category: 'Electricity',
            reportingYear: 2025,
            subsidiaryId: id,
            subsidiaryName: id,
            locationId: null,
            locationName: null,
            activityType: null,
            reason: 'no_record',
            entry: 'eligible',
          },
        ],
      },
    };
  }
  let finish!: (result: ReturnType<typeof response>) => void;
  vi.mocked(api.dashboardDetails)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(response('South'));
  try {
    await render('North');
    await render('South');
    const links = () =>
      Array.from(document.querySelectorAll('[role=dialog] a'), (a) => a.getAttribute('href'));
    expect(links()).toEqual([expect.stringContaining('subsidiaryId=South')]);
    await act(async () => finish(response('North')));
    expect(links()).toEqual([expect.stringContaining('subsidiaryId=South')]);
    expect(show).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
