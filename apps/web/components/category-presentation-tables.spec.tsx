// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '@/messages';
import type { BoundaryDeclarationDTO, FactorCoverageEntry, TrackingMatrixRow } from '@/lib/types';
import { TrackingMatrix } from './dashboard/tracking-matrix';
import { BoundaryTable } from './inventory-boundary/boundary-table';

const render = (element: ReactNode) => {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(<IntlProvider locale="en" messages={MESSAGES.en} timeZone="UTC">{element}</IntlProvider>);
  return host;
};

it('keeps Process outside the boundary controls and shows the empty state when nothing is offered', () => {
  const declaration: BoundaryDeclarationDTO = {
    organisationId: 'org', reportingYear: 2026, source: null, entities: [], cells: [], policies: [], sources: [], closures: [],
  };
  const boundary = (coverage: FactorCoverageEntry[]) => render(
    <BoundaryTable year={2026} companies={[{id:'a', legalName:'Acme', geographyCode:'TR', nodeType:'company', control:'controlled'}]}
      declaration={declaration} coverage={coverage} mayWrite={() => true} onWritten={vi.fn()} />
  );
  const host = boundary([{geographyCode:'TR', reportingYear:2026, statuses:['authoritative'], categories:['Electricity']}]);
  const headers = Array.from(host.querySelectorAll('thead tr:last-child th'));
  const index = headers.findIndex(th => th.textContent === 'Process emissions');
  expect(index).toBeGreaterThan(0);
  expect(headers[index].querySelector('button')).toBeNull();
  const cell = host.querySelectorAll('tbody td')[index];
  expect(cell.textContent).toBe('—');
  expect(cell.querySelector('button')).toBeNull();
  expect(host.querySelector('[data-testid="boundary-all-column-Electricity"]')).not.toBeNull();
  const empty = boundary([]);
  expect(empty.querySelector('table')).toBeNull();
  expect(empty.textContent).toBe(MESSAGES.en.boundary.table.none.replace('{year}', '2026'));
});

it('renders the dashboard Process cell without an action or a contribution to the denominator', () => {
  const row: TrackingMatrixRow = {
    subsidiaryId:'a', subsidiaryName:'Acme', sector:null, designatedPerson:null, totalTCo2e:0,
    uncalculatedRecordCount:0, completeCount:0, categoryCount:0, trackingGranularity:'subsidiary', locationCount:0, cells:[],
  };
  const links = vi.fn();
  const host = render(<TrackingMatrix rows={[row]} reportingYear={2026} onSubsidiaryClick={vi.fn()} cellLinks={links} />);
  const label = Array.from(host.querySelectorAll('span')).find(span => span.textContent === 'Out of boundary');
  expect(label?.parentElement?.textContent).toContain('Acme · Process emissions');
  expect(label?.closest('button,a')).toBeNull();
  expect(host.textContent).toContain('0/0');
  expect(links).not.toHaveBeenCalled();
});

import { TrackingMatrix as AnnualMatrix, AnnualProgressCard } from './dashboard/annual-matrix';
import type { DashboardRow, DashboardSummary } from '@/lib/types';

it('shows returned group totals, same-ID company and inert Process without legacy progress', () => {
  function row(
    rowKind: DashboardRow['rowKind'],
    rowId: string,
    completedDue: number,
    due: number,
  ): DashboardRow {
    const totals = {
      due,
      completedDue,
      expectedYear: due,
      completedYear: completedDue,
      rate: completedDue / due,
    };
    return {
      rowKind,
      rowId,
      name: rowKind + ' ' + rowId,
      parent: rowKind === 'company' ? { rowKind: 'group', rowId: 'A' } : null,
      totals,
      cells: [
        {
          ...totals,
          displayCategory: 'Electricity',
          state: completedDue === due ? 'complete' : 'incomplete',
        },
      ],
    };
  }
  const rows = [row('group', 'A', 2, 4), row('company', 'A', 1, 1), row('company', 'B', 1, 3)];
  const summary: DashboardSummary = {
    rows,
    totals: rows[0].totals,
    reportingYear: 2025,
    asOf: '2026-02-01',
    unconfirmedLocations: [],
  };
  const card = render(<AnnualProgressCard summary={summary} locations={null} />);
  expect(card.textContent).toContain('50%');
  expect(card.textContent).toContain('2 / 4');
  const host = render(
    <AnnualMatrix context={{ year: 2025 }} summary={summary} onCompany={vi.fn()} refresh={vi.fn()} />,
  );
  expect(host.querySelectorAll('tbody tr')).toHaveLength(3);
  expect(host.querySelector('tbody th button')?.textContent).toBe('company A');
  expect(host.querySelector('tbody tr')?.textContent).toContain('Incomplete · Jan–Dec · 2 / 4');
  expect(host.textContent).toContain('Out of boundary · —');
  expect(host.textContent).not.toContain('0 / 0');
});

it('pairs each Turkish calendar face with the intended colour and annual description', () => {
  for (const [state, completedDue, due, text, color] of [
    ['missing', 0, 130, 'Veri yok · Oca–Eki · 0 / 130', 'bg-red-100'],
    ['incomplete', 1, 130, 'Eksik · Oca–Eki · 1 / 130', 'bg-amber-100'],
    ['current', 130, 130, 'Güncel · Oca–Eki · 130 / 130', 'bg-annual-current'],
    ['complete', 156, 156, 'Tamamlandı · 156 / 156', 'bg-annual-complete'],
  ] as const) {
    const totals = { completedDue, due, completedYear: completedDue, expectedYear: 156, rate: completedDue / due };
    const summary: DashboardSummary = {
      totals, asOf: state === 'complete' ? '2026-01-15' : '2025-12-14', reportingYear: 2025,
      unconfirmedLocations: [],
      rows: [{ rowKind: 'company', rowId: 'x', name: 'Test', parent: null, totals,
        cells: [{ ...totals, displayCategory: 'Electricity', state }] }],
    };
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(
      <IntlProvider locale="tr" messages={MESSAGES.tr} timeZone="UTC">
        <AnnualMatrix context={{ year: 2025 }} summary={summary} onCompany={vi.fn()} refresh={vi.fn()} />
      </IntlProvider>,
    );
    const cell = host.querySelector('td button');
    expect(cell?.textContent).toBe(text);
    expect(cell?.classList.contains(color)).toBe(true);
    expect(cell?.getAttribute('aria-label')).toContain('Yıllık · ' + completedDue + ' / 156');
  }
});

it('requires annual opt-in, a writable row and an explicit Water field, including null', () => {
  const company = { id: 'a', legalName: 'Acme', geographyCode: 'TR', nodeType: 'company', control: 'controlled' } as const;
  const entity = { subsidiaryId: 'a', locationId: null, firstMonth: 1, lastMonth: 12 };
  function table(entities: BoundaryDeclarationDTO['entities'], enabled?: boolean, writable = true) {
    const declaration: BoundaryDeclarationDTO = {
      organisationId: 'org', reportingYear: 2025, source: null, entities,
      cells: [], policies: [], sources: [], closures: [],
    };
    return render(<BoundaryTable year={2025} companies={[company]} declaration={declaration} coverage={[]}
      enableAnnualWater={enabled} mayWrite={() => writable} onWritten={vi.fn()} />);
  }
  const unset = [{ ...entity, waterSelected: null }];
  expect(table(unset).querySelector('select')).toBeNull();
  expect(table(unset, true, false).querySelector('select')).toBeNull();
  for (const rows of [[], [entity]]) {
    const host = table(rows, true);
    expect(host.querySelector('select')).toBeNull();
    expect(host.textContent).toContain(MESSAGES.en.boundary.water.missing);
  }
  expect(table(unset, true).querySelector('select')?.value).toBe('');
});
