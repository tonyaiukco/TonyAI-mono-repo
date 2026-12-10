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
