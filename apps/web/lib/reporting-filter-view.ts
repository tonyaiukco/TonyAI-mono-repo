import { reportingCompanies } from './dashboard-view';
import { companiesInView } from './select-company-view';

/**
 * The companies the reporting filter offers on Emissions and Reports
 * (phase3-follow-ups-group-a, item 26; design D7), as the dashboard's: with a
 * company selected in the picker (`viewedId`), that company alone; at the root
 * (or for a central reporter, whose `viewedId` is null), every company that
 * holds records. Only the bar's options narrow: the page keeps its whole list,
 * so a link naming another company is still named — and shown unavailable by
 * the bar, with none of its data.
 */
export function reportingFilterOptions<S extends Parameters<typeof reportingCompanies>[0][number] & { id: string }>(
  subsidiaries: readonly S[],
  viewedId: string | null,
): S[] {
  return companiesInView(reportingCompanies(subsidiaries), viewedId);
}
